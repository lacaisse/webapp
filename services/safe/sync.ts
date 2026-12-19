// SPDX-License-Identifier: AGPL-3.0-or-later
import { onConversionProposalGone } from "@/services/convert/progress";
import "server-only";

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";

import { notifySafe } from "./alerts";
import { retireServerKeys } from "./migration";
import { expectedPasskeyOrigin, passkeySignatureOrigin } from "./passkey-origin";
import { parseContractSignature } from "./passkey-signature";
import {
  MIRROR_ERROR_PREFIX,
  MISMATCH_ERROR_PREFIX,
  checkStoredTransaction,
  clearMirrorFailure,
  clearStoredMismatch,
  isOwnerChangeKind,
  noteMirrorFailure,
  recordExecuted,
  tryExecute,
} from "./proposals";
import { redactRpcKey } from "./redact";
import { checkAddressSeal } from "./address-seal";
import { addressProofFrom, setupGivesAddress } from "./safe-address";
import {
  describeSafeConfigDrift,
  findSafeExecution,
  readSafeConfig,
  readSafeState,
  verifyContractSignature,
} from "./relayer";
import { lc, recoverSafeTxSigner, safeTxFromRow, sameAddress } from "./safe-tx";
import {
  confirmTransaction,
  isTxServiceEnabled,
  listPendingTransactions,
  proposeTransaction,
  type TxServiceMultisigTx,
} from "./tx-service";
import { isSafeError, type Address, type Hex, type SafeTxSummary } from "./types";

// Mirror a fund Safe's chain + Safe queue service state into the DB:
// owners / threshold, confirmations made in Safe{Wallet}, transactions
// executed outside La Caisse, nonces consumed by another transaction. Then
// execute whatever now meets its threshold. Scoped like proposals.ts: the
// safe is loaded by (id, fundId) and every transaction through it.
//
// Transactions proposed in Safe{Wallet} by external owners are NOT imported:
// La Caisse stores, shows and executes only the rows it proposed itself. Such
// a transaction can only run from Safe{Wallet} (never by our relayer); when
// it does, the rows it displaced at its nonce turn SUPERSEDED with "nonce
// consumed by a transaction La Caisse did not record". What sync does import
// are Safe{Wallet} confirmations of OUR rows, and only for rows that pass
// their check (services/safe/verify); execution checks again regardless.

const MIN_SYNC_INTERVAL_MS = 30 * 1000;
// A Safe has at most a handful of owners; a hostile or buggy queue service answer
// with thousands of confirmations must not burn CPU on signature recovery
// (review S20).
const MAX_CONFIRMATIONS_PER_TX = 50;
const STALE_EXECUTING_MS = 10 * 60 * 1000;
const IDLE_RESYNC_MS = 60 * 60 * 1000;

function messageOf(e: unknown): string {
  if (isSafeError(e)) return redactRpcKey(`${e.code}: ${e.message}`);
  return redactRpcKey(e instanceof Error ? e.message : String(e));
}

type SyncResult = { synced: boolean; executed: number; errors: number };

/**
 * The Safe's address against its seal and recorded setup (address-seal.ts).
 * "differs" is reported as configuration drift (pages, proposals, signing and
 * execution refuse it on their own). A Safe without a seal gets one mail, ever,
 * asking its owners to confirm the address.
 */
async function checkSafeAddress(
  fundId: string,
  safe: {
    id: string;
    fundId: string;
    chainId: number;
    address: string;
    saltNonce: string;
    setupOwners: string[];
    setupThreshold: number | null;
    addressSeal: string | null;
  },
): Promise<void> {
  try {
    const seal = checkAddressSeal(safe);
    const proof = addressProofFrom(setupGivesAddress(safe), seal);
    if (proof === "differs") {
      console.warn("[safe-sync] address does not match its seal or recorded setup", safe.id);
      notifySafe({ fundId, safeId: safe.id, event: "config_drift", warning: ADDRESS_DRIFT_WARNING });
    } else if (seal === "absent") {
      notifySafe({
        fundId,
        safeId: safe.id,
        event: "config_drift",
        topic: "address_unconfirmed",
        warning: "",
        // The address is part of the key: a changed address is a new mail.
        ref: `${safe.id}.address-unconfirmed.${safe.address.toLowerCase()}`,
      });
    }
  } catch (e) {
    console.warn("[safe-sync] address check failed", safe.id, messageOf(e));
  }
}

const ADDRESS_DRIFT_WARNING = "address: the Safe's address does not match what La Caisse recorded for it";

export async function syncSafe(a: {
  fundId: string;
  safeId: string;
  force?: boolean;
  // Who changed the owners when this pass finds them changed: "app" when the
  // caller just executed an owner change, else whatever happened on chain.
  source?: "app" | "sync";
}): Promise<SyncResult> {
  const idle: SyncResult = { synced: false, executed: 0, errors: 0 };
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId },
    select: {
      id: true,
      fundId: true,
      chainId: true,
      address: true,
      status: true,
      lastSyncedAt: true,
      configWarning: true,
      saltNonce: true,
      setupOwners: true,
      setupThreshold: true,
      addressSeal: true,
    },
  });
  if (!safe || safe.status !== "ACTIVE") return idle;
  if (
    !a.force &&
    safe.lastSyncedAt &&
    Date.now() - safe.lastSyncedAt.getTime() < MIN_SYNC_INTERVAL_MS
  ) {
    return idle;
  }

  const safeAddress = getAddress(safe.address);
  let state: Awaited<ReturnType<typeof readSafeState>>;
  try {
    state = await readSafeState({ chainId: safe.chainId, safeAddress });
    if (!state.deployed) throw new Error("Safe is not deployed on chain");
  } catch (e) {
    console.warn("[safe-sync] chain read failed", safe.id, messageOf(e));
    await prisma.fundSafe.updateMany({
      where: { id: safe.id, fundId: a.fundId },
      data: { errorMessage: `sync: ${messageOf(e)}` },
    });
    return { ...idle, errors: 1 };
  }

  // (0) the address against the setup it was created with (safe-address.ts).
  await checkSafeAddress(a.fundId, safe);

  // (1) owners + threshold
  await refreshOwners({
    fundId: a.fundId,
    safeId: safe.id,
    owners: state.owners,
    threshold: state.threshold,
    source: a.source ?? "sync",
  });

  // (1b) wiring: modules / guard / singleton / fallback handler (review S6).
  // Anything non-canonical is recorded on the Safe and stops the relayer
  // (tryExecute refuses while configWarning is set); a read failure leaves
  // the previous verdict in place and is reported like any sync problem.
  let configWarning: string | null | undefined;
  try {
    const config = await readSafeConfig({ chainId: safe.chainId, safeAddress });
    configWarning = describeSafeConfigDrift(safe.chainId, config);
    if (configWarning !== safe.configWarning) {
      if (configWarning) console.warn("[safe-sync] configuration drift", safe.id, configWarning);
      await prisma.fundSafe.updateMany({
        where: { id: safe.id, fundId: a.fundId },
        data: { configWarning },
      });
      if (configWarning) {
        notifySafe({ fundId: a.fundId, safeId: safe.id, event: "config_drift", warning: configWarning });
      }
    }
  } catch (e) {
    console.warn("[safe-sync] config read failed", safe.id, messageOf(e));
  }
  const owners = await prisma.fundSafeOwner.findMany({
    where: { safeId: safe.id, removedAt: null, safe: { fundId: a.fundId } },
    select: { address: true },
  });
  const ownerSet = new Set(owners.map((o) => lc(o.address)));

  // Safe's queue service only matters when an owner signs outside La
  // Caisse: with team-only owners nothing external can ever arrive, so we
  // don't spend the API quota on it.
  const ownerRows = await prisma.fundSafeOwner.findMany({
    where: { safeId: safe.id, removedAt: null, safe: { fundId: a.fundId } },
    select: { kind: true, address: true },
  });
  const hasExternal = ownerRows.some((o) => o.kind === "EXTERNAL");
  const passkeyOwners = new Set(ownerRows.filter((o) => o.kind === "PASSKEY").map((o) => lc(o.address)));
  // The origin our members' passkey signatures must carry now (see 2a below);
  // read once, only if a passkey confirmation shows up.
  let passkeyOrigin: string | null | undefined;
  const expectedOrigin = async (): Promise<string | null> => {
    if (passkeyOrigin === undefined) {
      const fund = await prisma.fund.findUnique({ where: { id: a.fundId }, select: { domain: true } });
      passkeyOrigin = typeof fund?.domain === "string" && fund.domain ? expectedPasskeyOrigin(fund.domain) : null;
    }
    return passkeyOrigin;
  };
  const serviceOn = hasExternal && isTxServiceEnabled(safe.chainId);
  let errors = 0;
  let executed = 0;
  let ownersChanged = false;
  // What went wrong this pass, kept on the Safe (step 5) so the page can say
  // the sync is lagging instead of silently showing stale rows.
  const problems: string[] = [];
  if (configWarning === undefined) problems.push("configuration check failed");

  const txs = await prisma.fundSafeTransaction.findMany({
    where: {
      safeId: safe.id,
      safe: { fundId: a.fundId },
      status: { in: ["PENDING", "EXECUTING", "FAILED"] },
    },
    include: {
      signatures: { select: { ownerAddress: true, signature: true, source: true } },
    },
    orderBy: [{ nonce: "asc" }, { createdAt: "asc" }],
  });

  // One read for the whole Safe: its open proposals on Safe's queue service,
  // by hash. When it fails, the mirror steps (2a-2c) wait for the next pass.
  let remoteByHash = new Map<string, TxServiceMultisigTx>();
  let listFailed = false;
  if (serviceOn && txs.some((t) => t.status === "PENDING")) {
    try {
      const list = await listPendingTransactions({ chainId: safe.chainId, safeAddress });
      remoteByHash = new Map(list.map((r) => [lc(r.safeTxHash), r]));
    } catch (e) {
      listFailed = true;
      console.warn("[safe-sync] queue service list failed", safe.id, messageOf(e));
    }
  }

  const stillPending: { id: string; kind: (typeof txs)[number]["kind"] }[] = [];

  for (const tx of txs) {
    // (2) The nonce moved past this transaction. Either it executed (ours
    // with lost bookkeeping, or an owner ran it from Safe{Wallet}) or another
    // transaction consumed the nonce. The Safe's own ExecutionSuccess /
    // ExecutionFailure event, indexed by safeTxHash, tells which — no
    // Safe service needed.
    if (state.nonce > tx.nonce) {
      let seen: Awaited<ReturnType<typeof findSafeExecution>> = null;
      try {
        seen = await findSafeExecution({
          chainId: safe.chainId,
          safeAddress,
          safeTxHash: tx.safeTxHash as Hex,
        });
      } catch (e) {
        errors++;
        problems.push(`execution lookup failed (${tx.id}): ${messageOf(e)}`);
        console.warn("[safe-sync] execution lookup failed", tx.id, messageOf(e));
        continue; // decide next time rather than supersede on a blind spot
      }
      if (seen?.success) {
        try {
          const res = await recordExecuted({
            fundId: a.fundId,
            transactionId: tx.id,
            txHash: seen.txHash,
            executedBy: tx.txHash && sameAddress(tx.txHash, seen.txHash) ? "relayer" : "external",
            executedAt: new Date(),
          });
          if (res.recorded) {
            executed++;
            if (isOwnerChangeKind(tx.kind)) ownersChanged = true;
          }
        } catch (e) {
          errors++;
          problems.push(`record execution failed (${tx.id}): ${messageOf(e)}`);
          console.error("[safe-sync] record execution failed", tx.id, messageOf(e));
        }
        continue;
      }
      // Not this transaction. SUPERSEDED either way, but say whether we know
      // what took the slot: a sibling row we recorded as executed, or a
      // transaction La Caisse never saw (older than the execution lookback,
      // or run entirely in Safe{Wallet}) — review S12.
      const sibling = seen
        ? null
        : await prisma.fundSafeTransaction.findFirst({
            where: { safeId: safe.id, safe: { fundId: a.fundId }, nonce: tx.nonce, status: "EXECUTED" },
            select: { id: true },
          });
      await prisma.fundSafeTransaction.updateMany({
        where: { id: tx.id, safe: { fundId: a.fundId }, status: { in: ["PENDING", "EXECUTING", "FAILED"] } },
        data: seen
          ? {
              // The Safe consumed the nonce but the inner call reverted.
              status: "FAILED",
              txHash: seen.txHash,
              errorMessage: "tx_reverted: executed on chain but the call failed",
            }
          : {
              status: "SUPERSEDED",
              errorMessage: sibling
                ? null
                : "nonce consumed by a transaction La Caisse did not record",
            },
      });
      // A conversion step that lost its slot or reverted: the conversion
      // waits to be proposed again (services/convert/progress.ts).
      if (tx.kind === "CONVERSION" && tx.conversionId) {
        try {
          await onConversionProposalGone({ fundId: a.fundId, conversionId: tx.conversionId });
        } catch (e) {
          errors++;
          problems.push(`conversion hand-back failed (${tx.conversionId}): ${messageOf(e)}`);
        }
      }
      continue;
    }

    if (tx.status === "FAILED") continue;

    if (tx.status === "EXECUTING") {
      // Crash recovery: a relayer attempt that never resolved and whose nonce
      // is still open on chain, i.e. nothing mined.
      if (Date.now() - tx.updatedAt.getTime() > STALE_EXECUTING_MS) {
        await prisma.fundSafeTransaction.updateMany({
          where: { id: tx.id, safe: { fundId: a.fundId }, status: "EXECUTING" },
          data: { status: "FAILED", errorMessage: "execution timed out" },
        });
      }
      continue;
    }

    // A row that does not decode to its proposal is neither published nor
    // fed with Safe{Wallet} confirmations (tryExecute refuses it anyway); a
    // check that cannot run now is retried next pass.
    // A row carrying a recorded mismatch is checked again in any case, so a
    // refusal that no longer holds is cleared.
    let checked = true;
    if (serviceOn || tx.errorMessage?.startsWith(MISMATCH_ERROR_PREFIX)) {
      try {
        const check = await checkStoredTransaction(a.fundId, safe, tx);
        if (!check.ok) {
          checked = false;
          await prisma.fundSafeTransaction.updateMany({
            where: { id: tx.id, safe: { fundId: a.fundId }, status: "PENDING" },
            data: { errorMessage: `${MISMATCH_ERROR_PREFIX} ${check.reason}` },
          });
        } else if (tx.errorMessage?.startsWith(MISMATCH_ERROR_PREFIX)) {
          // A mismatch recorded earlier that this check no longer finds.
          await clearStoredMismatch(a.fundId, tx.id);
          tx.errorMessage = null;
        }
      } catch (e) {
        checked = false;
        errors++;
        problems.push(`check unavailable (${tx.id}): ${messageOf(e)}`);
      }
    }

    if (serviceOn && checked && !listFailed) {
      const remote = remoteByHash.get(lc(tx.safeTxHash));
      const safeTx = safeTxFromRow(tx);
      // Signatures made in La Caisse: server keys and passkeys.
      const local = tx.signatures.filter((s) => s.source === "LACAISSE" || s.source === "PASSKEY");
      if (!remote) {
        // (2c) Never reached the queue service (proposed before the Safe was
        // indexed, or an outage): mirror it now with the signatures we hold,
        // so external owners can see and sign it.
        const [first, ...rest] = local;
        if (first) {
          try {
            await proposeTransaction({
              chainId: safe.chainId,
              safeAddress,
              tx: safeTx,
              safeTxHash: tx.safeTxHash as Hex,
              signature: first.signature as Hex,
            });
            for (const s of rest) {
              await confirmTransaction({
                chainId: safe.chainId,
                safeTxHash: tx.safeTxHash as Hex,
                signature: s.signature as Hex,
              });
            }
            await clearMirrorFailure(a.fundId, tx.id);
          } catch (e) {
            await noteMirrorFailure(a.fundId, tx.id, e);
          }
        }
      } else {
        // (2b) Our signatures the service does not have yet (a confirmation
        // that failed earlier): send them again.
        const remoteOwners = new Set((remote.confirmations ?? []).map((c) => lc(c.owner)));
        const missing = local.filter((s) => !remoteOwners.has(lc(s.ownerAddress)));
        if (missing.length > 0) {
          try {
            for (const s of missing) {
              await confirmTransaction({
                chainId: safe.chainId,
                safeTxHash: tx.safeTxHash as Hex,
                signature: s.signature as Hex,
              });
            }
            await clearMirrorFailure(a.fundId, tx.id);
          } catch (e) {
            await noteMirrorFailure(a.fundId, tx.id, e);
          }
        } else if (tx.errorMessage?.startsWith(MIRROR_ERROR_PREFIX)) {
          // The service holds the transaction with all our signatures: a
          // mirror notice recorded on an earlier attempt no longer applies.
          await clearMirrorFailure(a.fundId, tx.id);
        }

        // (2a) import Safe{Wallet} confirmations we don't have yet.
        const have = new Set(tx.signatures.map((s) => lc(s.ownerAddress)));
        for (const c of (remote.confirmations ?? []).slice(0, MAX_CONFIRMATIONS_PER_TX)) {
          // Approved hashes carry no signature at all.
          if (!c.signature) continue;
          const signature = c.signature;
          let owner: Address;
          try {
            owner = getAddress(c.owner);
          } catch {
            continue;
          }
          if (have.has(lc(owner)) || !ownerSet.has(lc(owner))) continue;
          // A contract owner's signature (a passkey signer, a nested Safe…)
          // is judged by the owner contract itself, as the Safe will; an
          // ECDSA one must recover to its owner.
          const contract = parseContractSignature(signature);
          if (contract) {
            if (lc(contract.owner) !== lc(owner)) {
              console.warn("[safe-sync] contract confirmation names another owner, skipped", tx.id, owner);
              continue;
            }
            // A member's passkey (PASSKEY owner): our own signatures are
            // stored here before they are mirrored, so one we do not have came
            // from elsewhere. Take it only if it was made on the origin this
            // fund signs on now (the signing host while SIGNING_HOST is set,
            // else the fund's own host); otherwise skip it and let the person
            // sign in the app. Signatures we stored ourselves, before or after
            // a switch of SIGNING_HOST, are kept as they are: the app checked
            // their origin when they were made, and they are never imported.
            // This only keeps such a confirmation out of La Caisse's table and
            // its executions: it does not stop anyone from submitting enough
            // signatures to the Safe on chain directly, since the signer
            // contract checks neither origin nor RP ID. External owners (EOA
            // or contract) are judged as before.
            if (passkeyOwners.has(lc(owner))) {
              const want = await expectedOrigin();
              const got = passkeySignatureOrigin(contract.dynamicPart);
              if (!want || got !== want) {
                console.warn(
                  "[safe-sync] passkey confirmation not made on the expected origin, skipped",
                  tx.id,
                  owner,
                );
                continue;
              }
            }
            let accepted = false;
            try {
              accepted = await verifyContractSignature({
                chainId: safe.chainId,
                owner,
                hash: tx.safeTxHash as Hex,
                signature: contract.dynamicPart,
              });
            } catch (e) {
              console.warn("[safe-sync] contract confirmation check failed", tx.id, owner, messageOf(e));
              continue;
            }
            if (!accepted) {
              console.warn("[safe-sync] contract confirmation rejected by the owner, skipped", tx.id, owner);
              continue;
            }
          } else {
            let recovered: Address;
            try {
              recovered = await recoverSafeTxSigner({
                chainId: safe.chainId,
                safeAddress,
                tx: safeTx,
                signature,
              });
            } catch (e) {
              console.warn("[safe-sync] unrecoverable confirmation skipped", tx.id, owner, messageOf(e));
              continue;
            }
            if (lc(recovered) !== lc(owner)) {
              console.warn("[safe-sync] confirmation signer mismatch skipped", tx.id, owner);
              continue;
            }
          }
          try {
            await prisma.fundSafeSignature.create({
              data: {
                transactionId: tx.id,
                ownerAddress: owner,
                signature,
                source: "SAFE_WALLET",
              },
            });
            have.add(lc(owner));
          } catch (e) {
            if ((e as { code?: string }).code !== "P2002") {
              errors++;
              problems.push(`confirmation import failed (${tx.id}): ${messageOf(e)}`);
              console.error("[safe-sync] confirmation import failed", tx.id, messageOf(e));
            }
          }
        }
      }
    }

    stillPending.push({ id: tx.id, kind: tx.kind });
  }

  // (4) execute what now meets its threshold, lowest nonce first.
  for (const tx of stillPending) {
    try {
      const res = await tryExecute({ fundId: a.fundId, transactionId: tx.id, fromSync: true });
      if (res.executed) {
        executed++;
        if (isOwnerChangeKind(tx.kind)) ownersChanged = true;
      }
    } catch (e) {
      errors++;
      problems.push(`execution failed (${tx.id}): ${messageOf(e)}`);
      console.warn("[safe-sync] execution failed", tx.id, messageOf(e));
    }
  }

  if (ownersChanged) {
    try {
      const after = await readSafeState({ chainId: safe.chainId, safeAddress });
      await refreshOwners({
        fundId: a.fundId,
        safeId: safe.id,
        owners: after.owners,
        threshold: after.threshold,
        source: "app",
      });
    } catch (e) {
      console.warn("[safe-sync] post-execution owner refresh failed", safe.id, messageOf(e));
    }
  }

  // (4b) Legacy server keys that a migration swap moved off this (or any)
  // Safe of the fund get retired, and erased once no unarchived Safe lists
  // them (migration.ts). Never fails the sync.
  try {
    await retireServerKeys(a.fundId);
  } catch (e) {
    console.warn("[safe-sync] server-key retirement sweep failed", a.fundId, messageOf(e));
  }

  // (5) A pass that hit errors leaves a note on the Safe (the chain-read
  // failure above does the same); a clean pass clears it.
  await prisma.fundSafe.updateMany({
    where: { id: safe.id, fundId: a.fundId },
    data: { lastSyncedAt: new Date(), errorMessage: syncErrorMessage(problems) },
  });
  return { synced: true, executed, errors };
}

function syncErrorMessage(problems: string[]): string | null {
  const [first, ...rest] = problems;
  if (!first) return null;
  const more = rest.length > 0 ? ` (+${rest.length} more)` : "";
  return `sync: ${first}`.slice(0, 400) + more;
}

// Upsert the owner cache from getOwners(): new chain owners become PASSKEY
// rows when a member's passkey signer of this fund holds the address, MEMBER
// rows when a legacy FundSigner does (else EXTERNAL, label and holder taken
// from the executed ADD/SWAP proposal when there is one); owners gone from
// chain get removedAt, returning ones have it cleared. Any change of the
// owner set or threshold is announced (owners_changed) once written.
async function refreshOwners(a: {
  fundId: string;
  safeId: string;
  owners: Address[];
  threshold: number;
  source: "app" | "sync";
}): Promise<void> {
  const chainOwners = a.owners.map((o) => getAddress(o));
  const chainSet = new Set(chainOwners.map(lc));

  const before = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId },
    select: { threshold: true },
  });
  await prisma.fundSafe.updateMany({
    where: { id: a.safeId, fundId: a.fundId },
    data: { threshold: a.threshold },
  });
  let changed = before !== null && before.threshold !== a.threshold;

  const rows = await prisma.fundSafeOwner.findMany({
    where: { safeId: a.safeId, safe: { fundId: a.fundId } },
    select: { id: true, address: true, removedAt: true },
  });
  const byAddress = new Map(rows.map((r) => [lc(r.address), r]));

  type Holder = { holderUserId: string | null; holderName: string | null };
  let labels: Map<string, string> | null = null;
  let holders: Map<string, Holder> | null = null;
  const holderOf = (v: unknown): Holder | null => {
    const h = (v as { holder?: Partial<Holder> } | null)?.holder;
    if (!h || typeof h !== "object") return null;
    const holderUserId = typeof h.holderUserId === "string" ? h.holderUserId : null;
    const holderName = typeof h.holderName === "string" ? h.holderName : null;
    return holderUserId || holderName ? { holderUserId, holderName } : null;
  };
  const labelFor = async (address: Address): Promise<string | null> => {
    if (!labels) {
      labels = new Map();
      holders = new Map();
      const recent = await prisma.fundSafeTransaction.findMany({
        where: {
          safeId: a.safeId,
          safe: { fundId: a.fundId },
          status: "EXECUTED",
          kind: { in: ["ADD_OWNER", "SWAP_OWNER", "MATCH_OWNERS"] },
        },
        orderBy: { executedAt: "asc" },
        select: { summary: true },
        take: 100,
      });
      for (const r of recent) {
        const s = r.summary as SafeTxSummary | null;
        if (s?.kind === "ADD_OWNER" && s.ownerLabel) labels.set(lc(s.owner), s.ownerLabel);
        if (s?.kind === "SWAP_OWNER" && s.newOwnerLabel) labels.set(lc(s.newOwner), s.newOwnerLabel);
        // A match (Celo brought to Gnosis's signers) labels what it added.
        if (s?.kind === "MATCH_OWNERS") {
          for (const e of Array.isArray(s.added) ? s.added : []) {
            if (e?.label && typeof e.address === "string") labels.set(lc(e.address), e.label);
          }
        }
        const holder = holderOf(s);
        if (holder && s?.kind === "ADD_OWNER") holders.set(lc(s.owner), holder);
        if (holder && s?.kind === "SWAP_OWNER") holders.set(lc(s.newOwner), holder);
      }
      // A Celo Safe lists the same people as its Gnosis Safe: an external
      // owner without a label or holder of its own takes the Gnosis row's.
      const self = await prisma.fundSafe.findFirst({
        where: { id: a.safeId, fundId: a.fundId },
        select: { primarySafeId: true },
      });
      if (self?.primarySafeId) {
        const twins = await prisma.fundSafeOwner.findMany({
          where: { safeId: self.primarySafeId, kind: "EXTERNAL", safe: { fundId: a.fundId } },
          select: { address: true, label: true, holderUserId: true, holderName: true },
        });
        for (const o of twins) {
          if (o.label && !labels.has(lc(o.address))) labels.set(lc(o.address), o.label);
          if ((o.holderUserId || o.holderName) && !holders.has(lc(o.address))) {
            holders.set(lc(o.address), { holderUserId: o.holderUserId ?? null, holderName: o.holderName ?? null });
          }
        }
      }
    }
    return labels.get(lc(address)) ?? null;
  };
  const holderFor = async (address: Address): Promise<Holder> => {
    await labelFor(address);
    return holders?.get(lc(address)) ?? { holderUserId: null, holderName: null };
  };

  for (const owner of chainOwners) {
    const row = byAddress.get(lc(owner));
    if (row) {
      if (row.removedAt) {
        await prisma.fundSafeOwner.update({ where: { id: row.id }, data: { removedAt: null } });
        changed = true;
      }
      continue;
    }
    changed = true;
    const passkey = await prisma.fundPasskeySigner.findUnique({
      where: { fundId_address: { fundId: a.fundId, address: owner } },
      select: { id: true },
    });
    const signer = passkey
      ? null
      : await prisma.fundSigner.findUnique({
          where: { fundId_address: { fundId: a.fundId, address: owner } },
          select: { id: true },
        });
    await prisma.fundSafeOwner.upsert({
      where: { safeId_address: { safeId: a.safeId, address: owner } },
      create: passkey
        ? { safeId: a.safeId, address: owner, kind: "PASSKEY", passkeyId: passkey.id }
        : signer
          ? { safeId: a.safeId, address: owner, kind: "MEMBER", signerId: signer.id }
          : {
              safeId: a.safeId,
              address: owner,
              kind: "EXTERNAL",
              label: await labelFor(owner),
              ...(await holderFor(owner)),
            },
      update: { removedAt: null },
    });
  }

  const gone = rows.filter((r) => !r.removedAt && !chainSet.has(lc(r.address))).map((r) => r.id);
  if (gone.length > 0) {
    await prisma.fundSafeOwner.updateMany({
      where: { id: { in: gone }, safeId: a.safeId },
      data: { removedAt: new Date() },
    });
    changed = true;
  }
  if (changed) {
    notifySafe({
      fundId: a.fundId,
      safeId: a.safeId,
      event: "owners_changed",
      owners: chainOwners,
      threshold: a.threshold,
      source: a.source,
      ref: a.source,
    });
  }
}

// Cron: every ACTIVE safe with open transactions, or not synced for an hour.
// Each safe is synced under its own fundId.
export async function syncAllPendingSafes(): Promise<{
  safes: number;
  executed: number;
  errors: number;
}> {
  const safes = await prisma.fundSafe.findMany({
    where: {
      status: "ACTIVE",
      archivedAt: null,
      OR: [
        { transactions: { some: { status: { in: ["PENDING", "EXECUTING"] } } } },
        { lastSyncedAt: null },
        { lastSyncedAt: { lt: new Date(Date.now() - IDLE_RESYNC_MS) } },
      ],
    },
    select: { id: true, fundId: true },
    orderBy: { lastSyncedAt: { sort: "asc", nulls: "first" } },
    take: 100,
  });

  let synced = 0;
  let executed = 0;
  let errors = 0;
  for (const s of safes) {
    try {
      const res = await syncSafe({ fundId: s.fundId, safeId: s.id });
      if (res.synced) synced++;
      executed += res.executed;
      errors += res.errors;
    } catch (e) {
      errors++;
      console.error("[safe-sync] safe sync failed", s.id, messageOf(e));
    }
  }
  return { safes: synced, executed, errors };
}
