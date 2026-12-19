// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import {
  activationPhase,
  founderState,
  ownerTransitionCalls,
  sameOwnerSet,
  type ActivationView,
  type FounderState,
  type OwnerSet,
} from "@/services/safe/activation-rule";
import {
  MAX_ACTIVATION_BROADCASTS,
  broadcastOutcome,
  classifyCeloHistory,
  decodeSetupOwners,
  foundingInitializer,
  headBlock,
  prepareActivationSend,
  proveFoundingStorage,
  assertProxyFactoryCode,
  readActivationChainState,
  isOurActivationCalldata,
  ownerCodeKind,
  readBroadcast,
  readFoundingCalldata,
  readSafeHistory,
  sendRawActivation,
  signActivationBatch,
  signersToCreate,
  simulateActivationBatch,
  type ActivationBatch,
  type HistoryVerdict,
  type SignerKey,
} from "@/services/safe/activation-relayer";
import { hasMinFundRole } from "@/services/auth/roles";
import { getFundUrl, toRoutableFundHost } from "@/services/fund/host";
import { notifySafe } from "@/services/safe/alerts";
import { CELO_CHAIN_ID, GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { appDomain, requireKeyPlace } from "@/services/safe/key-place";
import { passkeyRowRpId } from "@/services/safe/passkey-rp";
import { contractSignature, encodeWebAuthnSignature, parseContractSignature } from "@/services/safe/passkey-signature";
import {
  checkPasskeySigner,
  findPasskeySignerById,
  passkeySignerRowMismatch,
  passkeySignerSelect,
  verifyPasskeySignerAssertion,
  type PasskeySignerRow,
} from "@/services/safe/passkey-signers";
import { redactRpcKey } from "@/services/safe/redact";
import { safeAddressProof, sealSafeAddress } from "@/services/safe/address-seal";
import { safeAddressFor, setupGivesAddress, sortSafeOwners } from "@/services/safe/safe-address";
import { findSafeSetup } from "@/services/safe/setup-search";
import {
  describeSafeConfigDrift,
  hasContractCode,
  readSafeState,
  relayerAddress,
  verifyPasskeySignatureForSigner,
} from "@/services/safe/relayer";
import {
  assertAllowedOperation,
  batchCall,
  buildSafeTx,
  packSignatures,
  recoverSafeTxSigner,
  safeTxFromRow,
  safeTxHash,
  sameAddress,
} from "@/services/safe/safe-tx";
import { findFundSigner, signSafeTxWithSigner } from "@/services/safe/signer";
import { SafeError, isSafeError, type Address, type Hex, type SafeTx, type SafeTxSummary } from "@/services/safe/types";
import type { SignableTx } from "@/services/safe/signing-core";
import { checkSafeTx } from "@/services/safe/verify/check";
import type { RawSafeTx, TxContext } from "@/services/safe/verify/types";

// Activating a fund's Gnosis Safe on Celo at the same address (see
// docs/safe-celo.md).
//
// The Celo address is CREATE2 of the founding setup, so only the founding
// signers can put a Safe there. When today's signers are the founding ones
// ("one click") the relayer only creates the proxy. Otherwise the founders
// approve, with their passkey or an existing server key, ONE SafeTx at nonce
// 0 on Celo (MATCH_OWNERS) that turns the founding set into today's set, and
// one relayer batch creates the proxy, the signer contracts and executes it.
//
// State machine of the Celo row (FundSafe with primarySafeId):
//   (none) --start--> ACTIVATING            [admin, step-up; per-fund limit
//        counted under an advisory lock]
//   ACTIVATING --claim--> DEPLOYING         [deployActivation: approve with
//        enough approvals, one-click start, Try again, cron]; compare-and-set
//        on the status, plus one send of the Gnosis row's budget (5, kept
//        across Cancel and Start again)
//   DEPLOYING: signed locally, hash stored, then sent. A clear refusal
//        releases and gives the send back to the budget (nothing left); an
//        unclear answer keeps the claim and the hash decides.
//   DEPLOYING --ours, but a passkey owner's contract missing--> ACTIVATING
//        (the next attempt sends the contract, then finishes)
//   DEPLOYING --mined and proven ours (P1/P2)--> ACTIVE
//   DEPLOYING --reverted / unknown, chain shows nothing of ours--> ACTIVATING
//        with errorMessage, update back to PENDING (same db transaction)
//   any --chain shows someone else's first transaction--> ACTIVATING with
//        celo_address_taken: blocked for good
//   ACTIVATING --cancel--> (deleted)        [admin; refused while DEPLOYING]
// Never FAILED. errorMessage holds a SafeErrorCode only (no RPC text).
//
// Safety: nothing is sent before (1) enough founder signatures are valid
// (checked again on Celo right before), (2) both chains were read again, the
// Celo address proven fresh or absent, and the owner update rebuilt from
// Gnosis gives the stored hash, (3) the batch was simulated and leaves the
// Safe with exactly today's signers. Nothing becomes ACTIVE without proof
// P1 or P2 (see "Deployment" below). A batch sent twice cannot succeed twice:
// the CREATE2 collision or the used nonce 0 reverts the second one as a whole.

const STALE_CLAIM_MS = 5 * 60 * 1000;
const MAX_CELO_SAFES_PER_FUND = 10;
const OWNER_CHANGE_KINDS = ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD", "MATCH_OWNERS"] as const;
const OPEN_TX_STATUSES = ["PENDING", "EXECUTING", "FAILED"] as const;
const TAKEN = "celo_address_taken";

const primarySelect = {
  id: true,
  fundId: true,
  name: true,
  chainId: true,
  address: true,
  saltNonce: true,
  status: true,
  archivedAt: true,
  configWarning: true,
  threshold: true,
  deployTxHash: true,
  setupOwners: true,
  setupThreshold: true,
  addressSeal: true,
  createdAt: true,
  activationBroadcasts: true,
} as const;

type Primary = {
  id: string;
  fundId: string;
  name: string;
  chainId: number;
  address: string;
  saltNonce: string;
  status: string;
  archivedAt: Date | null;
  configWarning: string | null;
  threshold: number;
  deployTxHash: string | null;
  // The setup the address was created with (lc2's record, safe-address.ts).
  setupOwners: string[];
  setupThreshold: number | null;
  addressSeal: string | null; // the server's seal on the address (address-seal.ts)
  createdAt: Date;
  activationBroadcasts: number; // sends spent on this Safe's activation, kept across Cancel
};

const celoSelect = {
  id: true,
  status: true,
  errorMessage: true,
  deployTxHash: true,
  activationBroadcasts: true,
  updatedAt: true,
} as const;

type CeloRow = {
  id: string;
  status: string;
  errorMessage: string | null;
  deployTxHash: string | null;
  activationBroadcasts: number;
  updatedAt: Date;
};

type ActivationTx = {
  id: string;
  safeTxHash: string;
  to: string;
  value: string;
  data: string;
  operation: number;
  nonce: number;
  status: string;
  txHash: string | null;
  summary: unknown;
};

export type DeployOutcome =
  | { outcome: "active" }
  | { outcome: "deploying" } // sent, or someone else holds the claim
  | { outcome: "waiting" } // not enough valid approvals yet
  | { outcome: "failed"; code: string };

// ---------------------------------------------------------------------------
// Loading (always by fund)
// ---------------------------------------------------------------------------

async function loadPrimary(fundId: string, safeId: string): Promise<Primary> {
  const row = await prisma.fundSafe.findFirst({
    where: { id: safeId, fundId, chainId: GNOSIS_CHAIN_ID, primarySafeId: null },
    select: primarySelect,
  });
  if (!row) throw new SafeError("not_found", "Safe not found");
  return row;
}

async function loadCelo(fundId: string, primaryId: string): Promise<CeloRow | null> {
  return prisma.fundSafe.findFirst({
    where: { fundId, primarySafeId: primaryId, chainId: CELO_CHAIN_ID },
    select: celoSelect,
  });
}

/**
 * The activation's own update: MATCH_OWNERS at nonce 0 without a purpose. A
 * later "match Celo to Gnosis" (`purpose: "match"`) can also sit at nonce 0
 * on a Safe activated in one click (nothing ran there); it is not this.
 */
async function loadActivationTx(celoId: string): Promise<ActivationTx | null> {
  const rows = await prisma.fundSafeTransaction.findMany({
    where: { safeId: celoId, kind: "MATCH_OWNERS", nonce: 0 },
    select: {
      id: true,
      safeTxHash: true,
      to: true,
      value: true,
      data: true,
      operation: true,
      nonce: true,
      status: true,
      txHash: true,
      summary: true,
    },
    orderBy: { createdAt: "asc" },
  });
  return rows.find((r) => !isMatch(r.summary)) ?? null;
}

function isMatch(summary: unknown): boolean {
  return (summary as { purpose?: unknown } | null)?.purpose === "match";
}

async function celoEnabled(fundId: string): Promise<boolean> {
  const fund = await prisma.fund.findUnique({ where: { id: fundId }, select: { celoEnabledAt: true } });
  return Boolean(fund?.celoEnabledAt);
}

function assertPrimaryUsable(primary: Primary): void {
  if (primary.status !== "ACTIVE" || primary.archivedAt) {
    throw new SafeError("invalid_state", "The Gnosis Safe is not active");
  }
  if (primary.configWarning) {
    throw new SafeError("invalid_state", "The Gnosis Safe's configuration is not the expected one");
  }
}

async function ownerChangeOpen(primaryId: string): Promise<boolean> {
  const open = await prisma.fundSafeTransaction.count({
    where: { safeId: primaryId, kind: { in: [...OWNER_CHANGE_KINDS] }, status: { in: [...OPEN_TX_STATUSES] } },
  });
  return open > 0;
}

// ---------------------------------------------------------------------------
// Founding set and today's set
// ---------------------------------------------------------------------------

/**
 * The Gnosis Safe's address must be proven by lc2's own rule
 * (address-seal.ts::safeAddressProof: the server's seal, written when La
 * Caisse deployed it or an owner confirmed it, plus the recorded setup):
 * a recorded setup alone proves nothing, someone who can write the database
 * can write both. "differs": address_mismatch (blocked everywhere).
 * "unproven": address_unconfirmed, confirmed once on the Gnosis page. Asked
 * before starting, approving and sending; never before finishing a batch we
 * sent ourselves and that is mined (our own broadcast is the proof).
 */
export function requireGnosisAddressProven(primary: Primary): void {
  const proof = safeAddressProof({ ...primary, chainId: GNOSIS_CHAIN_ID });
  if (proof === "differs") {
    throw new SafeError("address_mismatch", "The Safe's address does not match the setup it was created with");
  }
  if (proof !== "proven") {
    throw new SafeError("address_unconfirmed", "Confirm the Gnosis Safe's address first");
  }
}

/**
 * The owners (ascending) and threshold the Gnosis Safe was created with:
 * lc2's recorded setup (FundSafe.setupOwners / setupThreshold) when it gives
 * the address back; else a search of its owner rows (setup-search.ts), else
 * the calldata of its deployment (a direct createProxyWithNonce on our
 * factory with our singleton). Every source is accepted only if CREATE2 with
 * the pinned proxy code gives the Safe's address (safeAddressFor). This
 * proves the setup, not that the address is ours: that is
 * requireGnosisAddressProven. A found setup is recorded only on a row
 * without a seal (the seal covers the setup: writing one under it would make
 * the address "differ"). A recorded setup that gives another address, or a
 * seal that does not match, is address_mismatch: the Safe is blocked
 * everywhere and never activated. Null when nothing proves a setup.
 */
export async function resolveFounding(primary: Primary): Promise<OwnerSet | null> {
  const row = { ...primary, chainId: GNOSIS_CHAIN_ID };
  if (safeAddressProof(row) === "differs") {
    throw new SafeError("address_mismatch", "The Safe's address does not match the setup it was created with");
  }
  if (setupGivesAddress(row) === "matches") {
    return { owners: sortSafeOwners(primary.setupOwners), threshold: primary.setupThreshold! };
  }

  const saltNonce = BigInt(primary.saltNonce);
  const gives = (set: OwnerSet) =>
    sameAddress(
      safeAddressFor({ chainId: GNOSIS_CHAIN_ID, saltNonce, owners: set.owners, threshold: set.threshold }),
      primary.address,
    );

  let found: OwnerSet | null = null;
  const rows = await prisma.fundSafeOwner.findMany({
    where: { safeId: primary.id, safe: { fundId: primary.fundId } },
    select: { address: true, addedAt: true },
    orderBy: { addedAt: "asc" },
  });
  if (rows.length > 0) {
    // The owners written with the Safe are the likeliest setup.
    const createdBy = primary.createdAt.getTime() + 60 * 60 * 1000;
    const hit = findSafeSetup({
      chainId: GNOSIS_CHAIN_ID,
      address: primary.address,
      saltNonce,
      candidates: rows.map((r) => r.address),
      likely: rows.filter((r) => r.addedAt.getTime() <= createdBy).map((r) => r.address),
    });
    if (hit && gives(hit)) found = hit;
  }

  if (!found && primary.deployTxHash && /^0x[0-9a-fA-F]{64}$/.test(primary.deployTxHash)) {
    const call = await readFoundingCalldata({ chainId: GNOSIS_CHAIN_ID, txHash: primary.deployTxHash as Hex });
    const set = call && call.saltNonce === saltNonce ? decodeSetupOwners(call.initializer) : null;
    // Our batch rebuilds the initializer, so it must come out byte for byte
    // (owners ascending, as La Caisse deploys).
    if (
      set &&
      foundingInitializer(GNOSIS_CHAIN_ID, set).toLowerCase() === call!.initializer.toLowerCase() &&
      gives(set)
    ) {
      found = { owners: sortSafeOwners(set.owners), threshold: set.threshold };
    }
  }

  if (found) {
    try {
      await prisma.fundSafe.updateMany({
        // Not under a seal: it covers the setup, a new one would make the address differ.
        where: { id: primary.id, fundId: primary.fundId, setupThreshold: null, addressSeal: null },
        data: { setupOwners: found.owners, setupThreshold: found.threshold },
      });
    } catch (e) {
      console.warn("[safe-celo] setup not stored", primary.id, messageOf(e));
    }
  }
  return found;
}

/** Today's signers of the Gnosis Safe, read from the chain (getOwners order). */
async function gnosisToday(primary: Primary): Promise<OwnerSet> {
  let state: Awaited<ReturnType<typeof readSafeState>>;
  try {
    state = await readSafeState({ chainId: GNOSIS_CHAIN_ID, safeAddress: getAddress(primary.address) });
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `Gnosis read failed: ${messageOf(e)}`);
  }
  if (!state.deployed) throw new SafeError("invalid_state", "The Gnosis Safe is not deployed");
  return { owners: state.owners, threshold: state.threshold };
}

/** The owner update as a SafeTx at nonce 0 on Celo; null when the sets are equal (one click). */
function intendedTx(primary: Primary, founding: OwnerSet, today: OwnerSet): { safeTx: SafeTx; hash: Hex } | null {
  if (sameOwnerSet(founding, today)) return null;
  const safe = getAddress(primary.address);
  const calls = ownerTransitionCalls({ safe, from: founding, to: today });
  const batch = batchCall(CELO_CHAIN_ID, calls);
  assertAllowedOperation(CELO_CHAIN_ID, batch);
  const safeTx = buildSafeTx({ ...batch, nonce: BigInt(0) });
  return { safeTx, hash: safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress: safe, tx: safeTx }) };
}

/**
 * (4) The transaction to be signed or sent is exactly the intended one: the
 * owner update is rebuilt from Gnosis chain state read now and its hash must
 * equal the stored row's, which must also hash to itself. The stored summary
 * is never trusted. Throws activation_stale otherwise.
 */
export async function assertIntendedActivationTx(a: {
  primary: Primary;
  founding: OwnerSet;
  tx: ActivationTx;
}): Promise<{ safeTx: SafeTx; today: OwnerSet }> {
  const today = await gnosisToday(a.primary);
  const intended = intendedTx(a.primary, a.founding, today);
  const stored = safeTxFromRow(a.tx);
  const storedHash = safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress: getAddress(a.primary.address), tx: stored });
  if (
    !intended ||
    intended.hash.toLowerCase() !== a.tx.safeTxHash.toLowerCase() ||
    storedHash.toLowerCase() !== intended.hash.toLowerCase()
  ) {
    throw new SafeError("activation_stale", "The signers changed on Gnosis since this activation started");
  }
  // Signed = shown: the same decode and per-kind check the browser runs
  // (components/safe-signing) against the summary the panel shows.
  const check = checkSafeTx({
    raw: activationRaw(a.primary, a.tx),
    safeTxHash: a.tx.safeTxHash as Hex,
    kind: "MATCH_OWNERS",
    summary: a.tx.summary as SafeTxSummary, // checked by the MATCH_OWNERS rule, whatever it holds
    ctx: NO_CONTEXT,
  });
  if (!check.ok) {
    throw new SafeError("tx_mismatch", `Activation ${a.tx.id} does not match its summary (${check.reason})`);
  }
  return { safeTx: intended.safeTx, today };
}

const NO_CONTEXT: TxContext = { tokens: [], orders: [] };

/** The stored activation transaction as the browser's dialog decodes it. */
function activationRaw(primary: Primary, tx: ActivationTx): RawSafeTx {
  return {
    chainId: CELO_CHAIN_ID,
    safeAddress: getAddress(primary.address),
    to: getAddress(tx.to),
    value: tx.value,
    data: tx.data.toLowerCase() as Hex,
    operation: tx.operation === 1 ? 1 : 0,
    nonce: tx.nonce,
  };
}

// ---------------------------------------------------------------------------
// Who is who
// ---------------------------------------------------------------------------

type PasskeyWithLost = PasskeySignerRow & { lostAt: Date | null };

type FounderInfo = {
  address: Address;
  kind: "PASSKEY" | "MEMBER" | "EXTERNAL";
  userId: string | null;
  label: string;
  state: FounderState;
  passkey: PasskeyWithLost | null;
  signerId: string | null;
};

type OwnerDirectory = {
  passkeys: PasskeyWithLost[];
  signers: { id: string; userId: string; address: string; privateKeyEnc: string | null }[];
  ownerRows: {
    address: string;
    kind: string;
    label: string | null;
    holderUserId: string | null;
    holderName: string | null;
    signerId: string | null;
    passkeyId: string | null;
    removedAt: Date | null;
  }[];
  admins: Set<string>;
  users: Map<string, { name: string | null; email: string | null }>;
};

async function ownerDirectory(fundId: string, primaryId: string, addresses: string[]): Promise<OwnerDirectory> {
  const [passkeyRows, signers, ownerRows] = await Promise.all([
    prisma.fundPasskeySigner.findMany({
      where: { fundId, address: { in: addresses } },
      select: { ...passkeySignerSelect, lostAt: true },
    }),
    prisma.fundSigner.findMany({
      where: { fundId, address: { in: addresses } },
      select: { id: true, userId: true, address: true, privateKeyEnc: true },
    }),
    prisma.fundSafeOwner.findMany({
      where: { safeId: primaryId },
      select: {
        address: true,
        kind: true,
        label: true,
        holderUserId: true,
        holderName: true,
        signerId: true,
        passkeyId: true,
        removedAt: true,
      },
    }),
  ]);
  const passkeys = passkeyRows.map((r) => ({
    ...r,
    address: getAddress(r.address),
    publicKeyX: r.publicKeyX as Hex,
    publicKeyY: r.publicKeyY as Hex,
    verifiers: r.verifiers as Hex,
  }));
  const userIds = [...new Set([...passkeys.map((p) => p.userId), ...signers.map((s) => s.userId)])];
  const [members, users] = userIds.length
    ? await Promise.all([
        prisma.fundMember.findMany({
          where: { fundId, userId: { in: userIds }, role: { in: ["ADMIN", "OWNER"] } },
          select: { userId: true },
        }),
        prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }),
      ])
    : [[], []];
  return {
    passkeys,
    signers,
    ownerRows,
    admins: new Set(members.map((m) => m.userId)),
    users: new Map(users.map((u) => [u.id, { name: u.name, email: u.email }])),
  };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The Gnosis owner row of an address: the one still listed, else the latest removed one. */
function gnosisOwnerRow(dir: OwnerDirectory, address: string): OwnerDirectory["ownerRows"][number] | null {
  const rows = dir.ownerRows.filter((o) => sameAddress(o.address, address));
  return (
    rows.find((o) => !o.removedAt) ??
    [...rows].sort((x, y) => (y.removedAt?.getTime() ?? 0) - (x.removedAt?.getTime() ?? 0))[0] ??
    null
  );
}

function labelFor(dir: OwnerDirectory, address: string, userId: string | null): string {
  if (userId) {
    const u = dir.users.get(userId);
    const name = u?.name?.trim() || u?.email;
    if (name) return name;
  }
  const row = dir.ownerRows.find((o) => sameAddress(o.address, address) && o.label);
  return row?.label?.trim() || short(getAddress(address));
}

function describeOwner(dir: OwnerDirectory, address: string) {
  const passkey = dir.passkeys.find((p) => sameAddress(p.address, address)) ?? null;
  const signer = passkey ? null : (dir.signers.find((s) => sameAddress(s.address, address)) ?? null);
  const kind: FounderInfo["kind"] = passkey ? "PASSKEY" : signer ? "MEMBER" : "EXTERNAL";
  const userId = passkey?.userId ?? signer?.userId ?? null;
  return { passkey, signer, kind, userId, label: labelFor(dir, address, userId) };
}

function founderInfos(dir: OwnerDirectory, founding: OwnerSet, approved: Set<string>): FounderInfo[] {
  return founding.owners.map((address) => {
    const d = describeOwner(dir, address);
    return {
      address: getAddress(address),
      kind: d.kind,
      userId: d.userId,
      label: d.label,
      passkey: d.passkey,
      signerId: d.signer?.id ?? null,
      state: founderState({
        approved: approved.has(address.toLowerCase()),
        kind: d.kind,
        isAdmin: d.userId ? dir.admins.has(d.userId) : false,
        replaced: Boolean(d.passkey?.replacedAt),
        lost: Boolean(d.passkey?.lostAt),
        keyPresent: Boolean(d.signer?.privateKeyEnc),
      }),
    };
  });
}

const ABLE: FounderState[] = ["approved", "ready", "check"];

/**
 * The founder entry this user approves with, by the one rule the panel and
 * the signing host share: their own founders that may still approve (ready,
 * to check, or marked lost), a ready passkey first, else any of their
 * passkeys (a replaced one included); else their server-held key.
 */
function approvingFounderOf(founders: FounderInfo[], userId: string): { passkey: FounderInfo | null; server: FounderInfo | null } {
  const mine = founders.filter((f) => f.userId === userId && (f.state === "ready" || f.state === "check" || f.state === "lost"));
  const passkey = mine.find((f) => f.passkey && f.state === "ready") ?? mine.find((f) => f.passkey) ?? null;
  const server = mine.find((f) => f.kind === "MEMBER") ?? null;
  return { passkey, server };
}

/** Today's owners: their passkey keys (to create on Celo) and those that would be missing there. */
async function todayOwners(dir: OwnerDirectory, today: OwnerSet) {
  const keys: SignerKey[] = [];
  const list: { address: Address; label: string; missingOnCelo: boolean }[] = [];
  for (const address of today.owners) {
    const d = describeOwner(dir, address);
    let missingOnCelo = false;
    if (d.passkey) {
      keys.push(keyOf(d.passkey));
    } else if (d.kind === "EXTERNAL") {
      // An outside contract owner (a nested Safe…) that has no code on Celo
      // could not sign there. A wallet with an EIP-7702 delegation has code
      // too, but signs with its key on any chain: not a contract here.
      if ((await ownerCodeKind(GNOSIS_CHAIN_ID, getAddress(address))) === "contract") {
        missingOnCelo = (await ownerCodeKind(CELO_CHAIN_ID, getAddress(address))) === "none";
      }
    }
    list.push({ address: getAddress(address), label: d.label, missingOnCelo });
  }
  const missing = list.filter((o) => o.missingOnCelo).length;
  return { keys, list, locked: today.owners.length - missing < today.threshold };
}

/** A passkey owner's signer key, checked offline (verifiers pinned, address derived) for Celo. */
function keyOf(p: PasskeySignerRow): SignerKey {
  const mismatch = passkeySignerRowMismatch(p, CELO_CHAIN_ID);
  if (mismatch) throw new SafeError("signer_mismatch", `Signing key ${p.id} failed validation (${mismatch})`);
  return { address: p.address, x: BigInt(p.publicKeyX), y: BigInt(p.publicKeyY), verifiers: BigInt(p.verifiers) };
}

async function approvedOwners(txId: string | null): Promise<{ ownerAddress: string; signature: string; source: string; passkeyId: string | null }[]> {
  if (!txId) return [];
  return prisma.fundSafeSignature.findMany({
    where: { transactionId: txId },
    select: { ownerAddress: true, signature: true, source: true, passkeyId: true },
    orderBy: { signedAt: "asc" },
  });
}

function matchSummary(dir: OwnerDirectory, founding: OwnerSet, today: OwnerSet): SafeTxSummary {
  const inSet = (s: OwnerSet, a: string) => s.owners.some((o) => sameAddress(o, a));
  const entry = (a: string) => ({ address: getAddress(a), label: describeOwner(dir, a).label });
  return {
    kind: "MATCH_OWNERS",
    added: today.owners.filter((a) => !inSet(founding, a)).map(entry),
    removed: founding.owners.filter((a) => !inSet(today, a)).map(entry),
    threshold: today.threshold,
    previousThreshold: founding.threshold,
  };
}

// ---------------------------------------------------------------------------
// The three swappable steps of an approval
// ---------------------------------------------------------------------------

/**
 * (2) The passkey that may approve: the caller's own, in this fund, whose
 * signer address is a founder. A replaced passkey is allowed here (and only
 * here): it may still be a founder.
 */
export async function findApprovingPasskey(a: {
  fundId: string;
  userId: string;
  passkeyId: string;
  founding: OwnerSet;
}): Promise<PasskeySignerRow> {
  const row = await findPasskeySignerById(a.fundId, a.passkeyId);
  if (!row || row.fundId !== a.fundId || row.userId !== a.userId) {
    throw new SafeError("not_found", "Passkey not found");
  }
  if (!a.founding.owners.some((o) => sameAddress(o, row.address))) {
    throw new SafeError("not_owner", "This passkey is not a founding signer");
  }
  // lc2's signer check, for Celo: verifiers pinned, address derived offline,
  // and code at that address (if any) is the signer contract.
  const check = await checkPasskeySigner(row, CELO_CHAIN_ID);
  if (!check.ok) throw new SafeError("signer_mismatch", `Signing key ${row.id} failed validation (${check.reason})`);
  return row;
}

/** The rpID of a key: its own, else what registration used then (APP_DOMAIN, or in dev the fund's host). */
function keyRpId(row: Pick<PasskeySignerRow, "rpId">, fundDomain: string): string {
  const app = process.env.APP_DOMAIN ?? "localhost";
  return passkeyRowRpId(row.rpId, app, toRoutableFundHost(fundDomain, app));
}

async function fundDomainOf(fundId: string): Promise<string> {
  const fund = await prisma.fund.findUnique({ where: { id: fundId }, select: { domain: true } });
  if (!fund) throw new SafeError("not_found", "Fund not found");
  return fund.domain;
}

/** (1) Verify the WebAuthn assertion over `safeTxHash`; returns the module signature (dynamic part). */
export async function verifyApprovalAssertion(a: {
  row: PasskeySignerRow;
  safeTxHash: Hex;
  response: AuthenticationResponseJSON;
  expectedOrigin: string;
  rpID: string;
}): Promise<Hex> {
  const verified = await verifyPasskeySignerAssertion({ ...a, chainId: CELO_CHAIN_ID });
  return encodeWebAuthnSignature(verified.signature);
}

/**
 * (3) After a passkey approval. Signing never mints a step-up proof (an
 * assertion over a hash proves the key, not a fresh login), so nothing here.
 */
export async function afterPasskeyApproval(a: { userId: string }): Promise<void> {
  void a;
}

// ---------------------------------------------------------------------------
// Start, approve, cancel
// ---------------------------------------------------------------------------

/**
 * Start (or reuse) the activation of a Gnosis Safe on Celo. One click (the
 * signers never changed) goes straight on to the deployment.
 */
export async function startActivation(a: {
  fundId: string;
  safeId: string;
  userId: string;
}): Promise<{ celoSafeId: string; oneClick: boolean; deploy: DeployOutcome | null }> {
  if (!(await celoEnabled(a.fundId))) throw new SafeError("celo_off", "Celo is off for this fund");
  const primary = await loadPrimary(a.fundId, a.safeId);
  assertPrimaryUsable(primary);
  // Before anything is read on Celo, a row created or a send: no row, no send.
  requireGnosisAddressProven(primary);
  let existing = await loadCelo(a.fundId, primary.id);
  if (existing && existing.status !== "ACTIVATING") {
    throw new SafeError("invalid_state", "This Safe is already being activated on Celo");
  }
  if (existing?.errorMessage === TAKEN) throw new SafeError(TAKEN, "Address taken on Celo");
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  await assertSameCeloAddress(primary, founding);
  const today = await gnosisToday(primary);
  const oneClick = sameOwnerSet(founding, today);
  const tx = existing ? await loadActivationTx(existing.id) : null;
  const intended = intendedTx(primary, founding, today);

  // Celo first: our update may already be there (a lost answer, sent by
  // someone else); then it is finished without new approvals.
  const verdict = await celoVerdict({
    primary,
    founding,
    intended: tx ? storedUpdate(primary, tx) : (intended?.safeTx ?? null),
    ourHash: existing?.deployTxHash ?? null,
    updateHash: tx?.txHash ?? null,
  });
  if (verdict.kind === "taken") {
    if (existing) throw await markTaken(existing.id);
    throw new SafeError(TAKEN, "This address on Celo was already used by the founding signers");
  }
  const proven = verdict.kind === "ours";

  const dir = await ownerDirectory(a.fundId, primary.id, [...founding.owners, ...today.owners]);
  if (!proven) {
    if (await ownerChangeOpen(primary.id)) {
      throw new SafeError("owner_change_open", "A signer change is still open on Gnosis");
    }
    const approved = new Set((await approvedOwners(tx?.id ?? null)).map((s) => s.ownerAddress.toLowerCase()));
    const founders = founderInfos(dir, founding, approved);
    if (!oneClick && founders.filter((f) => ABLE.includes(f.state)).length < founding.threshold) {
      throw new SafeError("founders_unavailable", "Too few founding signers can still approve");
    }
    if ((await todayOwners(dir, today)).locked) {
      throw new SafeError("invalid_state", "Some of today's signers cannot exist on Celo");
    }
  }

  if (existing) {
    // Reuse the row: an interrupted one-click start, or a repeated Start.
    if (tx) {
      if (!proven && (!intended || intended.hash.toLowerCase() !== tx.safeTxHash.toLowerCase())) {
        throw new SafeError("activation_stale", "Start again: the signers changed on Gnosis");
      }
    } else if (intended) {
      await createActivationTx(existing.id, intended, matchSummary(dir, founding, today), a.userId);
    }
    await prisma.fundSafe.updateMany({
      where: { id: existing.id, status: "ACTIVATING" },
      data: { errorMessage: null },
    });
  } else {
    try {
      existing = await prisma.$transaction(async (db) => {
        // The per-fund limit holds for parallel starts: they queue on this
        // lock, and the count is read under it.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`celo-safes:${a.fundId}`}))`;
        const count = await db.fundSafe.count({ where: { fundId: a.fundId, chainId: CELO_CHAIN_ID } });
        if (count >= MAX_CELO_SAFES_PER_FUND) throw new SafeError("celo_limit", "Too many accounts on Celo");
        const row = await db.fundSafe.create({
          data: {
            fundId: a.fundId,
            name: primary.name,
            chainId: CELO_CHAIN_ID,
            saltNonce: primary.saltNonce,
            address: getAddress(primary.address),
            // The same setup and salt give the same address on Celo: its own
            // address is then proven too (safe-address.ts, the differs-check).
            setupOwners: founding.owners,
            setupThreshold: founding.threshold,
            threshold: founding.threshold,
            status: "ACTIVATING",
            primarySafeId: primary.id,
            createdById: a.userId,
          },
          select: celoSelect,
        });
        if (intended) {
          await db.fundSafeTransaction.create({
            data: activationTxData(row.id, intended, matchSummary(dir, founding, today), a.userId),
          });
        }
        return row;
      });
    } catch (e) {
      // Started at the same moment by someone else: theirs stands.
      if ((e as { code?: string } | null)?.code === "P2002") {
        const row = await loadCelo(a.fundId, primary.id);
        if (row) return { celoSafeId: row.id, oneClick, deploy: null };
      }
      throw e;
    }
  }
  const deploy = oneClick || proven ? await deployActivation({ fundId: a.fundId, safeId: primary.id }) : null;
  return { celoSafeId: existing.id, oneClick, deploy };
}

function activationTxData(
  safeId: string,
  intended: { safeTx: SafeTx; hash: Hex },
  summary: SafeTxSummary,
  userId: string,
) {
  return {
    safeId,
    nonce: 0,
    kind: "MATCH_OWNERS" as const,
    to: intended.safeTx.to,
    value: intended.safeTx.value.toString(),
    data: intended.safeTx.data,
    operation: intended.safeTx.operation,
    safeTxHash: intended.hash,
    summary,
    proposedById: userId,
  };
}

async function createActivationTx(
  safeId: string,
  intended: { safeTx: SafeTx; hash: Hex },
  summary: SafeTxSummary,
  userId: string,
): Promise<void> {
  try {
    await prisma.fundSafeTransaction.create({ data: activationTxData(safeId, intended, summary, userId) });
  } catch (e) {
    if ((e as { code?: string } | null)?.code !== "P2002") throw e;
  }
}

/**
 * The Celo factory answers the pinned proxy code (as deploySafe requires)
 * and the founding setup, proven on Gnosis, gives the same address on Celo.
 */
async function assertSameCeloAddress(primary: Primary, founding: OwnerSet): Promise<void> {
  await assertProxyFactoryCode(CELO_CHAIN_ID);
  const predicted = safeAddressFor({
    chainId: CELO_CHAIN_ID,
    saltNonce: BigInt(primary.saltNonce),
    owners: founding.owners,
    threshold: founding.threshold,
  });
  if (!sameAddress(predicted, primary.address)) {
    throw new SafeError("founding_unknown", "The founding setup gives another address on Celo");
  }
}

async function loadCollecting(fundId: string, safeId: string) {
  const primary = await loadPrimary(fundId, safeId);
  const row = await loadCelo(fundId, primary.id);
  if (!row) throw new SafeError("not_found", "No activation on Celo");
  if (row.status !== "ACTIVATING") throw new SafeError("invalid_state", "This activation is no longer collecting approvals");
  if (row.errorMessage === TAKEN) throw new SafeError(TAKEN, "Address taken on Celo");
  const tx = await loadActivationTx(row.id);
  if (!tx || tx.status !== "PENDING") throw new SafeError("invalid_state", "Nothing to approve");
  requireGnosisAddressProven(primary);
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  return { primary, row, tx, founding };
}

async function storeApproval(data: {
  transactionId: string;
  ownerAddress: Address;
  signature: Hex;
  source: "PASSKEY" | "LACAISSE";
  passkeyId?: string;
  signerId?: string;
  userId: string;
}): Promise<void> {
  try {
    await prisma.fundSafeSignature.create({ data });
  } catch (e) {
    if ((e as { code?: string } | null)?.code !== "P2002") throw e; // approved already: fine
  }
}

async function noteStale(rowId: string, e: unknown): Promise<void> {
  if (isSafeError(e) && e.code === "activation_stale") {
    await prisma.fundSafe.updateMany({
      where: { id: rowId, status: "ACTIVATING" },
      data: { errorMessage: "activation_stale" },
    });
  }
}

/**
 * A founder approves with a passkey (a replaced one allowed). The assertion's
 * challenge is the stored hash, which is first rebuilt from Gnosis; the
 * signature is then judged on Celo by the signer factory, as the signer
 * contract will. With enough approvals the activation is deployed.
 */
export async function approveActivationWithPasskey(a: {
  fundId: string;
  safeId: string;
  userId: string;
  passkeyId: string;
  response: AuthenticationResponseJSON;
  /**
   * The origin the caller serves, from configuration: the fund host the proxy
   * validated (fundExpectedOrigin) or the signing origin; never the Origin header.
   */
  expectedOrigin: string;
}): Promise<{ deploy: DeployOutcome | null }> {
  const { primary, row, tx, founding } = await loadCollecting(a.fundId, a.safeId);
  const passkey = await findApprovingPasskey({ fundId: a.fundId, userId: a.userId, passkeyId: a.passkeyId, founding });
  const fundDomain = await fundDomainOf(a.fundId);
  // The signing host's rule (key-place.ts): a fund page while it is on is
  // refused, and a key whose rpID does not fit the place.
  requireKeyPlace(passkey.rpId, toRoutableFundHost(fundDomain, appDomain()), a.expectedOrigin);
  if (a.response.id !== passkey.credentialId || a.response.rawId !== passkey.credentialId) {
    throw new SafeError("invalid_signature", "The assertion was made with another key");
  }
  const already = (await approvedOwners(tx.id)).some((s) => sameAddress(s.ownerAddress, passkey.address));
  if (!already) {
    try {
      await assertIntendedActivationTx({ primary, founding, tx });
    } catch (e) {
      await noteStale(row.id, e);
      throw e;
    }
    const dynamicPart = await verifyApprovalAssertion({
      row: passkey,
      safeTxHash: tx.safeTxHash as Hex,
      response: a.response,
      expectedOrigin: a.expectedOrigin,
      rpID: keyRpId(passkey, fundDomain),
    });
    const valid = await verifyPasskeySignatureForSigner({
      chainId: CELO_CHAIN_ID,
      hash: tx.safeTxHash as Hex,
      dynamicPart,
      x: BigInt(passkey.publicKeyX),
      y: BigInt(passkey.publicKeyY),
      verifiers: BigInt(passkey.verifiers),
    });
    if (!valid) throw new SafeError("invalid_signature", "The passkey signature is not valid on Celo");
    await storeApproval({
      transactionId: tx.id,
      ownerAddress: passkey.address,
      signature: contractSignature(passkey.address, dynamicPart),
      source: "PASSKEY",
      passkeyId: passkey.id,
      userId: a.userId,
    });
    // It answered, so it is not lost.
    await prisma.fundPasskeySigner.updateMany({
      where: { id: passkey.id, fundId: a.fundId, userId: a.userId },
      data: { lostAt: null },
    });
    await afterPasskeyApproval({ userId: a.userId });
  }
  return { deploy: await deployIfEnough(a.fundId, primary.id, tx.id, founding) };
}

/**
 * What the shared signing dialog (components/safe-signing) needs to show,
 * re-hash, check and sign the activation with one passkey: the raw stored
 * transaction, its summary, no token context, and the key's handle. Runs the
 * same checks as an approval except the assertion.
 */
export async function prepareActivationSigning(a: {
  fundId: string;
  safeId: string;
  userId: string;
  passkeyId: string;
  /** As for approveActivationWithPasskey: where the ceremony will run. */
  expectedOrigin: string;
}): Promise<SignableTx> {
  const { primary, row, tx, founding } = await loadCollecting(a.fundId, a.safeId);
  const passkey = await findApprovingPasskey({ fundId: a.fundId, userId: a.userId, passkeyId: a.passkeyId, founding });
  const fundDomain = await fundDomainOf(a.fundId);
  requireKeyPlace(passkey.rpId, toRoutableFundHost(fundDomain, appDomain()), a.expectedOrigin);
  if ((await approvedOwners(tx.id)).some((s) => sameAddress(s.ownerAddress, passkey.address))) {
    throw new SafeError("already_signed", "Already approved");
  }
  try {
    await assertIntendedActivationTx({ primary, founding, tx });
  } catch (e) {
    await noteStale(row.id, e);
    throw e;
  }
  return {
    transactionId: tx.id,
    raw: activationRaw(primary, tx),
    safeTxHash: tx.safeTxHash as Hex,
    kind: "MATCH_OWNERS",
    summary: tx.summary as SafeTxSummary, // checked just above
    // The Celo Safe signs its first transaction with the founding threshold.
    currentThreshold: founding.threshold,
    ctx: NO_CONTEXT,
    key: {
      credentialId: passkey.credentialId,
      transports: passkey.transports ? passkey.transports.split(",").filter(Boolean) : [],
      address: getAddress(passkey.address),
      rpId: keyRpId(passkey, fundDomain),
    },
    fundDomain,
    fundId: a.fundId,
    safeId: row.id,
    backUrl: activationBackUrl(fundDomain, primary.id),
  };
}

/** A founder approves with their existing server-held key (step-up is the caller's). */
export async function approveActivationWithServerKey(a: {
  fundId: string;
  safeId: string;
  userId: string;
}): Promise<{ deploy: DeployOutcome | null }> {
  const { primary, row, tx, founding } = await loadCollecting(a.fundId, a.safeId);
  const signer = await findFundSigner(a.fundId, a.userId);
  if (!signer || !founding.owners.some((o) => sameAddress(o, signer.address))) {
    throw new SafeError("not_owner", "You have no founding server key on this Safe");
  }
  const already = (await approvedOwners(tx.id)).some((s) => sameAddress(s.ownerAddress, signer.address));
  if (!already) {
    let safeTx: SafeTx;
    try {
      ({ safeTx } = await assertIntendedActivationTx({ primary, founding, tx }));
    } catch (e) {
      await noteStale(row.id, e);
      throw e;
    }
    const target = { chainId: CELO_CHAIN_ID, safeAddress: getAddress(primary.address), tx: safeTx };
    const signature = await signSafeTxWithSigner(signer, target);
    if (!sameAddress(await recoverSafeTxSigner({ ...target, signature }), signer.address)) {
      throw new SafeError("invalid_signature", "The server key signature does not recover");
    }
    await storeApproval({
      transactionId: tx.id,
      ownerAddress: signer.address,
      signature,
      source: "LACAISSE",
      signerId: signer.id,
      userId: a.userId,
    });
  }
  return { deploy: await deployIfEnough(a.fundId, primary.id, tx.id, founding) };
}

async function deployIfEnough(fundId: string, primaryId: string, txId: string, founding: OwnerSet) {
  const sigs = await approvedOwners(txId);
  const count = founding.owners.filter((o) => sigs.some((s) => sameAddress(s.ownerAddress, o))).length;
  if (count < founding.threshold) return null;
  return deployActivation({ fundId, safeId: primaryId });
}

/** Delete an activation still collecting approvals ("Cancel", first half of "Start again"). */
export async function cancelActivation(a: { fundId: string; safeId: string }): Promise<void> {
  const primary = await loadPrimary(a.fundId, a.safeId);
  const res = await prisma.fundSafe.deleteMany({
    where: { fundId: a.fundId, primarySafeId: primary.id, chainId: CELO_CHAIN_ID, status: "ACTIVATING" },
  });
  if (res.count > 0) return;
  const row = await loadCelo(a.fundId, primary.id);
  if (row) throw new SafeError("invalid_state", "This activation can no longer be cancelled");
}

/** Mark (or unmark) one of the caller's own passkeys as no longer in their hands. */
export async function setPasskeyLost(a: {
  fundId: string;
  userId: string;
  passkeyId: string;
  lost: boolean;
}): Promise<void> {
  const res = await prisma.fundPasskeySigner.updateMany({
    where: { id: a.passkeyId, fundId: a.fundId, userId: a.userId },
    data: { lostAt: a.lost ? new Date() : null },
  });
  if (res.count === 0) throw new SafeError("not_found", "Passkey not found");
}

/** "Try again": the same deployment attempt; a failure is thrown for the caller to show. */
export async function retryActivation(a: { fundId: string; safeId: string }): Promise<DeployOutcome> {
  const primary = await loadPrimary(a.fundId, a.safeId);
  if (!(await loadCelo(a.fundId, primary.id))) throw new SafeError("not_found", "No activation on Celo");
  const res = await deployActivation({ fundId: a.fundId, safeId: primary.id });
  if (res.outcome === "failed") {
    throw new SafeError(isCode(res.code) ? res.code : "relayer_failed", "Activation failed");
  }
  return res;
}

function isCode(code: string): code is SafeError["code"] {
  return /^[a-z_]+$/.test(code) && code !== "unknown";
}

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------
//
// Trust in the Celo address. A founding quorum (people removed since, or
// whoever holds lost or retired founding keys) can create the proxy and run
// its own transaction at nonce 0 first; a delegatecall there can hide a
// module, set any owners and write the nonce back to 0, and no read of the
// Safe's state shows it. So a row becomes ACTIVE, and an owner update is sent
// to an existing proxy, only with a proof (activation-relayer.ts):
//   P1 our own broadcast is mined with success and, read back by its hash, is
//      our batch with createProxyWithNonce of the founding setup (and our
//      update when signers changed);
//   fresh: first and above all by storage root (eth_getProof: the founding
//      setup's exact storage today); checked again right before our update
//      is sent to an existing proxy. The root shows the storage NOW, not
//      that nothing ever ran: a delegatecall can write every slot it touched
//      back to zero (the nonce included), and a zero slot is not in the
//      trie. So on a proxy we did not create ourselves the logs are read
//      too when the node has them (freshOrHistory);
//   P2 the address's complete log history: no execution at all (fresh, only
//      on a node without eth_getProof), or
//      the first execution is exactly our update at nonce 0 (ours, sent by
//      anyone). Anything else is "taken", for good. A history that cannot be
//      read completely is "cannot verify": celo_unverified, nothing changes.

type Verdict =
  | { kind: "absent" }
  | { kind: "fresh" }
  | { kind: "ours"; txHash: Hex; by: "relayer" | "external" }
  | { kind: "taken" };

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** The owner update a row stands for: its stored fields, which must give its stored hash at nonce 0. */
function storedUpdate(primary: Primary, tx: ActivationTx | null): SafeTx | null {
  if (!tx) return null;
  const safeTx = safeTxFromRow(tx);
  const hash = safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress: getAddress(primary.address), tx: safeTx });
  if (tx.nonce !== 0 || hash.toLowerCase() !== tx.safeTxHash.toLowerCase()) {
    throw new SafeError("invalid_state", "The stored owner update does not match its hash");
  }
  return safeTx;
}

// A used address's log verdict, kept a few minutes: "taken" and "ours" never
// change (logs are never removed), so the panel and the cron need not scan
// again. "fresh" is never kept: the storage proof decides it each time.
const HISTORY_CACHE_MS = 5 * 60 * 1000;
const historyCache = new Map<string, { at: number; verdict: HistoryVerdict }>();

/** For tests. */
export function clearCeloVerdictCache(): void {
  historyCache.clear();
}

async function usedAddressHistory(safeAddress: Address, intended: SafeTx | null, blockNumber: bigint): Promise<HistoryVerdict> {
  const key = `${safeAddress.toLowerCase()}:${intended ? safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress, tx: intended }) : "none"}`;
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < HISTORY_CACHE_MS) return hit.verdict;
  const verdict = classifyCeloHistory({
    logs: await readSafeHistory(CELO_CHAIN_ID, safeAddress, { toBlock: blockNumber }),
    intended,
  });
  if (verdict.kind === "taken" || verdict.kind === "ours") historyCache.set(key, { at: Date.now(), verdict });
  return verdict;
}

/**
 * Whose Safe is at the Celo address. All reads refer to one block, the head
 * when it starts:
 *  1. eth_getProof (activation-relayer proveFoundingStorage): no code =
 *     absent (also a "used" or missing proof with no code at that block);
 *     SafeProxy code with exactly the founding setup's storage root is
 *     fresh by storage, then freshOrHistory (the logs, when the proxy is
 *     not our own creation). Any other root is never fresh.
 *  2. Used: P1 (our own broadcast `ourHash`, its calldata read back), then P2
 *     (the logs up to that block: ours or taken; "no execution" with a
 *     changed root cannot be explained: cannot verify).
 *  3. A node without eth_getProof: the log rule alone (absent by getCode,
 *     P1, P2; "fresh" only if the state also shows the founding setup).
 * `updateHash`: where the update was recorded as sent. Throws celo_unverified
 * (history or state cannot settle it) or relayer_failed (a read failed) when
 * the answer cannot be known now (try again later).
 */
async function celoVerdict(a: {
  primary: Primary;
  founding: OwnerSet;
  intended: SafeTx | null;
  ourHash: string | null;
  updateHash: string | null;
}): Promise<Verdict> {
  const safeAddress = getAddress(a.primary.address);
  const blockNumber = await headBlock(CELO_CHAIN_ID);
  const storage = await proveFoundingStorage({ chainId: CELO_CHAIN_ID, address: safeAddress, founding: a.founding, blockNumber });
  if (storage === "absent") return { kind: "absent" };
  if (storage === "fresh") return freshOrHistory(a, safeAddress, blockNumber);
  // "used" with no code at that block (a node whose proof and code disagree)
  // is absent too, not a history scan of an empty address. A failed code read
  // throws: cannot verify.
  if ((await ownerCodeKind(CELO_CHAIN_ID, safeAddress, blockNumber)) === "none") return { kind: "absent" };
  const relayer = relayerAddress();
  if (a.ourHash && HASH_RE.test(a.ourHash) && relayer) {
    const b = await readBroadcast(CELO_CHAIN_ID, a.ourHash as Hex);
    if (
      b.outcome === "success" &&
      b.tx &&
      isOurActivationCalldata({
        chainId: CELO_CHAIN_ID,
        tx: b.tx,
        relayer,
        safeAddress,
        founding: a.founding,
        saltNonce: BigInt(a.primary.saltNonce),
        intended: a.intended,
      })
    ) {
      return { kind: "ours", txHash: a.ourHash as Hex, by: "relayer" };
    }
  }
  const verdict = await usedAddressHistory(safeAddress, a.intended, blockNumber);
  if (verdict.kind === "incomplete") throw new SafeError("celo_unverified", `Celo history incomplete: ${verdict.reason}`);
  if (verdict.kind === "taken") {
    console.warn("[safe-celo] address taken on Celo", a.primary.id, verdict.reason);
    return { kind: "taken" };
  }
  if (verdict.kind === "ours") {
    const mine = [a.ourHash, a.updateHash].some((h) => h && h.toLowerCase() === verdict.txHash.toLowerCase());
    return { kind: "ours", txHash: verdict.txHash, by: mine ? "relayer" : "external" };
  }
  // No execution in the logs.
  if (storage === "used") throw new SafeError("celo_unverified", "Celo storage changed without a logged execution");
  // No proof from this node: the state must agree (founding signers in
  // order, nonce 0), or the history we were given is not the whole story.
  const state = await readActivationChainState(CELO_CHAIN_ID, safeAddress);
  const asFounded =
    state.deployed &&
    state.nonce === 0 &&
    state.threshold === a.founding.threshold &&
    state.owners.length === a.founding.owners.length &&
    state.owners.every((o, i) => sameAddress(o, a.founding.owners[i]));
  if (!asFounded) throw new SafeError("celo_unverified", "Celo history and state disagree");
  return { kind: "fresh" };
}

/**
 * A Safe whose storage root is exactly the founding setup's. The root rules
 * out what is still in its storage: a module, a guard, other owners or
 * threshold, a signed message, and an approved hash (approvedHashes is a
 * mapping in the Safe's storage, slot 8, so a hash still approved is a
 * trie entry and gives another root). It does not show that nothing ever
 * ran: an execution whose writes were all put back to zero, the nonce
 * included, leaves the same root, and what it did elsewhere stays, e.g. an
 * ERC-20 allowance given by the Safe to a spender (held in the token's
 * storage, not the Safe's).
 *
 * So, unless the proxy is our own creation (our broadcast, read back by
 * hash, created it: nothing ran before our batch), the logs are read too,
 * in the one-click case as well: an execution that is not our update is
 * "taken"; ours is "ours"; none is "fresh".
 *
 * Logs that cannot be read (node without the history, or incomplete):
 *  - changed signers: "fresh" as before. Our update then still has to be
 *    sent; finish() decides again from the logs once it is mined, where an
 *    earlier foreign execution is "taken" (classifyCeloHistory);
 *  - one click: "fresh" too, on purpose. The founders ARE today's signers:
 *    an allowance or anything else they could have arranged before, they
 *    can arrange as well once the account is active, so refusing would only
 *    lock out the people who already control the Safe.
 */
async function freshOrHistory(
  a: { primary: Primary; founding: OwnerSet; intended: SafeTx | null; ourHash: string | null; updateHash: string | null },
  safeAddress: Address,
  blockNumber: bigint,
): Promise<Verdict> {
  const relayer = relayerAddress();
  if (a.ourHash && HASH_RE.test(a.ourHash) && relayer) {
    const b = await readBroadcast(CELO_CHAIN_ID, a.ourHash as Hex);
    if (
      b.outcome === "success" &&
      b.tx &&
      isOurActivationCalldata({
        chainId: CELO_CHAIN_ID,
        tx: b.tx,
        relayer,
        safeAddress,
        founding: a.founding,
        saltNonce: BigInt(a.primary.saltNonce),
        intended: a.intended,
      })
    ) {
      // Our batch created it (isOurActivationCalldata requires the creation):
      // nothing ran there before it.
      return { kind: "fresh" };
    }
  }
  let verdict: HistoryVerdict;
  try {
    verdict = await usedAddressHistory(safeAddress, a.intended, blockNumber);
  } catch (e) {
    verdict = { kind: "incomplete", reason: messageOf(e) };
  }
  if (verdict.kind === "taken") {
    console.warn("[safe-celo] fresh storage, but the logs show a foreign execution", a.primary.id, verdict.reason);
    return { kind: "taken" };
  }
  if (verdict.kind === "ours") {
    const mine = [a.ourHash, a.updateHash].some((h) => h && h.toLowerCase() === verdict.txHash.toLowerCase());
    return { kind: "ours", txHash: verdict.txHash, by: mine ? "relayer" : "external" };
  }
  if (verdict.kind === "incomplete") {
    console.info("[safe-celo] fresh by storage; logs not readable, kept fresh", a.primary.id, verdict.reason);
  }
  return { kind: "fresh" };
}

/**
 * "Whose Safe is it" for an ACTIVE Celo row that has no seal (it could not
 * be written at activation, or was removed), before its address is
 * confirmed (address-confirm.ts): the same verdict as the activation. Ours,
 * or fresh without an owner update, passes; taken (with an owner update)
 * throws celo_address_taken; anything that cannot be decided now throws
 * celo_unverified (cannot verify; relayer_failed when a read fails), as the
 * activation does.
 */
export async function requireCeloSafeOurs(a: { fundId: string; celoSafeId: string }): Promise<void> {
  const row = await prisma.fundSafe.findFirst({
    where: { id: a.celoSafeId, fundId: a.fundId, chainId: CELO_CHAIN_ID },
    select: { ...celoSelect, primarySafeId: true },
  });
  if (!row?.primarySafeId) throw new SafeError("not_found", "Safe not found");
  const primary = await loadPrimary(a.fundId, row.primarySafeId);
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  await assertSameCeloAddress(primary, founding);
  const tx = await loadActivationTx(row.id);
  const verdict = await celoVerdict({
    primary,
    founding,
    intended: storedUpdate(primary, tx),
    ourHash: row.deployTxHash,
    updateHash: tx?.txHash ?? null,
  });
  // Without an owner update the logs can't tell a stranger's first execution
  // from the team's own later transactions on this active Safe: cannot verify.
  if (verdict.kind === "taken" && tx) throw new SafeError(TAKEN, "Address taken on Celo");
  if (verdict.kind === "ours" || (verdict.kind === "fresh" && !tx)) return;
  throw new SafeError("celo_unverified", `The Celo Safe cannot be verified (${verdict.kind})`);
}

/** Taken for good: the row stays ACTIVATING with that code, the update back to PENDING. */
async function markTaken(rowId: string): Promise<SafeError> {
  await prisma.$transaction(async (db) => {
    await db.fundSafe.updateMany({
      where: { id: rowId, status: { in: ["ACTIVATING", "DEPLOYING"] } },
      data: { status: "ACTIVATING", errorMessage: TAKEN },
    });
    await db.fundSafeTransaction.updateMany({
      where: { safeId: rowId, kind: "MATCH_OWNERS", status: "EXECUTING" },
      data: { status: "PENDING", txHash: null },
    });
  });
  return new SafeError(TAKEN, "This address on Celo was already used by the founding signers");
}

/**
 * Bring the Celo row forward as far as it can go now. Used by approve, one
 * click, Try again and the cron; safe to run any number of times at once.
 * Never throws: a failure is stored on an ACTIVATING row and returned; a
 * DEPLOYING row keeps its claim until its broadcast is settled.
 */
export async function deployActivation(a: { fundId: string; safeId: string }): Promise<DeployOutcome> {
  let rowId: string | null = null;
  try {
    const primary = await loadPrimary(a.fundId, a.safeId);
    let row = await loadCelo(a.fundId, primary.id);
    if (!row) throw new SafeError("not_found", "No activation on Celo");
    rowId = row.id;
    if (row.status === "ACTIVE") return { outcome: "active" };
    if (row.errorMessage === TAKEN) throw new SafeError(TAKEN, "Address taken on Celo");
    if (row.status === "DEPLOYING") {
      const settled = await settleClaim(primary, row);
      if (settled) return settled;
      row = await loadCelo(a.fundId, primary.id);
      if (!row || row.status !== "ACTIVATING") return { outcome: row?.status === "ACTIVE" ? "active" : "deploying" };
    }
    return await attempt(primary, row);
  } catch (e) {
    const code = isSafeError(e) ? e.code : "unknown";
    console.warn("[safe-celo] activation attempt", a.safeId, code, messageOf(e));
    if (rowId) {
      try {
        await prisma.fundSafe.updateMany({ where: { id: rowId, status: "ACTIVATING" }, data: { errorMessage: code } });
      } catch (w) {
        console.warn("[safe-celo] failure not stored", rowId, messageOf(w));
      }
    }
    return { outcome: "failed", code };
  }
}

async function foundingOf(primary: Primary): Promise<OwnerSet> {
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  await assertSameCeloAddress(primary, founding);
  return founding;
}

/**
 * A DEPLOYING row. Younger than 5 minutes, or its broadcast still known to
 * the node: it stays. Mined with success: finished from DEPLOYING (a failed
 * read leaves it DEPLOYING for the cron). Reverted or unknown: the chain
 * decides (ours: finish; taken: blocked); only when it shows nothing of ours
 * is the claim released. No hash: the claim died before signing, nothing was
 * sent (the hash is stored before the send). Null: released, attempt again.
 */
async function settleClaim(primary: Primary, row: CeloRow): Promise<DeployOutcome | null> {
  if (Date.now() - row.updatedAt.getTime() < STALE_CLAIM_MS) return { outcome: "deploying" };
  let code = "relayer_failed";
  if (row.deployTxHash) {
    const outcome = await broadcastOutcome(CELO_CHAIN_ID, row.deployTxHash as Hex, 0);
    if (outcome === "pending") return { outcome: "deploying" };
    const founding = await foundingOf(primary);
    const tx = await loadActivationTx(row.id);
    if (outcome === "success") return finishOrRelease(primary, row, founding, tx);
    if (outcome === "reverted") code = "tx_reverted";
    const verdict = await celoVerdict({
      primary, founding, intended: storedUpdate(primary, tx), ourHash: row.deployTxHash, updateHash: tx?.txHash ?? null,
    });
    if (verdict.kind === "ours") return finishOrRelease(primary, row, founding, tx);
    if (verdict.kind === "taken") throw await markTaken(row.id);
  }
  // No hash: the claim died before signing, nothing was sent: the attempt
  // goes back to the budget.
  const refund = row.deployTxHash ? null : primary;
  if (!(await release(row.id, code, row.updatedAt, refund))) return { outcome: "deploying" };
  return null;
}

/**
 * Ours on chain. If a passkey owner's signer contract is missing there
 * (someone ran our update without it: addOwner needs no code), finishing
 * would fail for ever: release the claim instead (null), and the next
 * attempt sends the missing contracts and then finishes.
 */
async function finishOrRelease(
  primary: Primary,
  row: CeloRow,
  founding: OwnerSet,
  tx: ActivationTx | null,
): Promise<DeployOutcome | null> {
  if (await ownerContractMissing(primary)) {
    console.warn("[safe-celo] ours on Celo, a signer contract missing: released to create it", primary.id);
    if (!(await release(row.id, null, row.updatedAt))) return { outcome: "deploying" };
    return null;
  }
  return finish(primary, row, founding, tx);
}

async function ownerContractMissing(primary: Primary): Promise<boolean> {
  const state = await readActivationChainState(CELO_CHAIN_ID, getAddress(primary.address));
  if (!state.deployed) return false;
  const dir = await ownerDirectory(primary.fundId, primary.id, state.owners);
  for (const owner of state.owners) {
    if (describeOwner(dir, owner).passkey && !(await hasContractCode(CELO_CHAIN_ID, owner))) return true;
  }
  return false;
}

async function attempt(primary: Primary, row: CeloRow): Promise<DeployOutcome> {
  // Finishing what the chain proves needs no switch; sending does (send()).
  const founding = await foundingOf(primary);
  const safeAddress = getAddress(primary.address);
  const tx = await loadActivationTx(row.id);
  const intended = storedUpdate(primary, tx);
  const verdict = await celoVerdict({
    primary, founding, intended, ourHash: row.deployTxHash, updateHash: tx?.txHash ?? null,
  });
  if (verdict.kind === "taken") throw await markTaken(row.id);

  const today = await gnosisToday(primary);
  const oneClickNow = sameOwnerSet(founding, today);
  const celo = await readActivationChainState(CELO_CHAIN_ID, safeAddress);
  const dir = await ownerDirectory(primary.fundId, primary.id, [...founding.owners, ...today.owners, ...celo.owners]);

  if (verdict.kind === "ours" || (verdict.kind === "fresh" && !tx)) {
    // Proven: our update ran first (its owners are trusted from then on), or
    // a fresh one-click Safe. Only signer contracts may be missing.
    if (verdict.kind === "fresh" && !oneClickNow) {
      throw new SafeError("activation_stale", "The signers changed on Gnosis: start again");
    }
    const keys = celo.owners.flatMap((o) => {
      const p = describeOwner(dir, o).passkey;
      return p ? [keyOf(p)] : [];
    });
    const missing = await signersToCreate(CELO_CHAIN_ID, keys);
    if (missing.length === 0) return finish(primary, row, founding, tx);
    return send(primary, row, tx, today, {
      chainId: CELO_CHAIN_ID, safeAddress, founding, saltNonce: BigInt(primary.saltNonce),
      createProxy: false, signers: missing, exec: null,
    }, { owners: celo.owners, threshold: celo.threshold, nonce: celo.nonce }, false);
  }

  // Absent, or fresh with our update still to run (createProxy left out).
  let exec: ActivationBatch["exec"] = null;
  const keys: SignerKey[] = [];
  if (tx) {
    if (oneClickNow) throw new SafeError("activation_stale", "The signers changed on Gnosis: start again");
    const { safeTx } = await assertIntendedActivationTx({ primary, founding, tx });
    const valid = await validApprovals({ fundId: primary.fundId, tx, safeTx, safeAddress, founding });
    if (valid.length < founding.threshold) return { outcome: "waiting" };
    const chosen = valid.slice(0, founding.threshold);
    for (const v of chosen) if (v.key) keys.push(v.key);
    exec = { tx: safeTx, signatures: packSignatures(chosen.map((v) => ({ owner: v.owner, signature: v.signature }))) };
  } else if (!oneClickNow) {
    throw new SafeError("activation_stale", "The signers changed on Gnosis: start again");
  }
  keys.push(...(await todayOwners(dir, today)).keys);
  const signers = await signersToCreate(CELO_CHAIN_ID, keys);
  return send(primary, row, tx, today, {
    chainId: CELO_CHAIN_ID, safeAddress, founding, saltNonce: BigInt(primary.saltNonce),
    createProxy: verdict.kind === "absent", signers, exec,
  }, { ...today, nonce: exec ? 1 : 0 }, true);
}

/** Founder signatures that are valid now, oldest first; each passkey one with its key. */
async function validApprovals(a: {
  fundId: string;
  tx: ActivationTx;
  safeTx: SafeTx;
  safeAddress: Address;
  founding: OwnerSet;
}): Promise<{ owner: Address; signature: Hex; key: SignerKey | null }[]> {
  const out: { owner: Address; signature: Hex; key: SignerKey | null }[] = [];
  for (const s of await approvedOwners(a.tx.id)) {
    const owner = a.founding.owners.find((o) => sameAddress(o, s.ownerAddress));
    if (!owner || out.some((v) => sameAddress(v.owner, owner))) continue;
    const signature = s.signature as Hex;
    if (s.source === "PASSKEY") {
      const parsed = parseContractSignature(signature);
      const row = s.passkeyId ? await findPasskeySignerById(a.fundId, s.passkeyId) : null;
      if (!parsed || !row || !sameAddress(parsed.owner, owner) || !sameAddress(row.address, owner)) continue;
      const ok = await verifyPasskeySignatureForSigner({
        chainId: CELO_CHAIN_ID,
        hash: a.tx.safeTxHash as Hex,
        dynamicPart: parsed.dynamicPart,
        x: BigInt(row.publicKeyX),
        y: BigInt(row.publicKeyY),
        verifiers: BigInt(row.verifiers),
      });
      if (ok) out.push({ owner, signature, key: keyOf(row) });
    } else if (s.source === "LACAISSE") {
      try {
        const recovered = await recoverSafeTxSigner({ chainId: CELO_CHAIN_ID, safeAddress: a.safeAddress, tx: a.safeTx, signature });
        if (sameAddress(recovered, owner)) out.push({ owner, signature, key: null });
      } catch {
        // not a valid signature: left out
      }
    }
  }
  return out;
}


const NOT_CLAIMED = "not_claimed";

/**
 * Simulate (the Safe must end as `expected`), size the gas and check the
 * balance, claim the row (and one broadcast of the Gnosis row's budget),
 * check Gnosis once more, sign locally, store the hash, then send and wait.
 * After an unclear send error the row stays DEPLOYING and the hash decides.
 */
async function send(
  primary: Primary,
  row: CeloRow,
  tx: ActivationTx | null,
  today: OwnerSet,
  batch: ActivationBatch,
  expected: OwnerSet & { nonce: number },
  checkGnosis: boolean,
): Promise<DeployOutcome> {
  if (!(await celoEnabled(primary.fundId))) throw new SafeError("celo_off", "Celo is off for this fund");
  assertPrimaryUsable(primary);
  requireGnosisAddressProven(primary);
  if (primary.activationBroadcasts >= MAX_ACTIVATION_BROADCASTS) {
    throw new SafeError("celo_limit", "Too many sends for this activation");
  }
  // A Safe created now comes from the factory's code: it must be the pinned one.
  if (batch.createProxy) await assertProxyFactoryCode(CELO_CHAIN_ID);
  const end = await simulateActivationBatch(batch);
  if (!end.deployed || !sameOwnerSet(end, expected) || end.nonce !== expected.nonce) {
    throw new SafeError("invalid_state", "The simulated batch does not give the expected signers");
  }
  const { gas } = await prepareActivationSend(batch);

  // Claim: the budget lives on the Gnosis row, so Cancel and Start again do
  // not reset it.
  try {
    await prisma.$transaction(async (db) => {
      const budget = await db.fundSafe.updateMany({
        where: { id: primary.id, fundId: primary.fundId, activationBroadcasts: { lt: MAX_ACTIVATION_BROADCASTS } },
        data: { activationBroadcasts: { increment: 1 } },
      });
      if (budget.count === 0) throw new SafeError("celo_limit", "Too many sends for this activation");
      const claim = await db.fundSafe.updateMany({
        where: { id: row.id, status: "ACTIVATING" },
        data: { status: "DEPLOYING", activationBroadcasts: { increment: 1 }, errorMessage: null, deployTxHash: null },
      });
      if (claim.count === 0) throw new Error(NOT_CLAIMED);
    });
  } catch (e) {
    if (e instanceof Error && e.message === NOT_CLAIMED) return { outcome: "deploying" };
    throw e;
  }

  let signed: { raw: Hex; hash: Hex };
  try {
    if (!checkGnosis) {
      // signer contracts only: no owner change to check
    } else if (tx) await assertIntendedActivationTx({ primary, founding: batch.founding, tx });
    else if (!sameOwnerSet(await gnosisToday(primary), today)) {
      throw new SafeError("activation_stale", "The signers changed on Gnosis");
    }
    if (!batch.createProxy && batch.exec) {
      // Our update goes to an existing proxy: its storage must still be the
      // founding setup's (a hidden module, a guard or an approved hash still
      // set changes the root; an execution undone to zero does not, which
      // the logs answer in celoVerdict and again in finish()).
      const storage = await proveFoundingStorage({
        chainId: CELO_CHAIN_ID,
        address: batch.safeAddress,
        founding: batch.founding,
        blockNumber: await headBlock(CELO_CHAIN_ID),
      });
      if (storage !== "fresh" && storage !== "unavailable") {
        throw new SafeError("relayer_failed", "The Celo Safe changed before sending");
      }
    }
    signed = await signActivationBatch(batch, gas);
    // The hash goes on the row before anything leaves: whatever happens to
    // the send, the chain can be asked about it.
    await prisma.$transaction(async (db) => {
      const stored = await db.fundSafe.updateMany({
        where: { id: row.id, status: "DEPLOYING" },
        data: { deployTxHash: signed.hash },
      });
      if (stored.count === 0) throw new SafeError("invalid_state", "Claim lost before sending");
      // Only a batch that runs the update is the update's transaction.
      if (tx && batch.exec) {
        await db.fundSafeTransaction.updateMany({
          where: { id: tx.id, status: { in: ["PENDING", "FAILED"] } },
          data: { status: "EXECUTING", txHash: signed.hash },
        });
      }
    });
  } catch (e) {
    // Nothing was sent: the attempt goes back to the budget.
    await release(row.id, isSafeError(e) ? e.code : "relayer_failed", undefined, primary);
    throw e;
  }

  const sent = await sendRawActivation(CELO_CHAIN_ID, signed.raw);
  if (sent === "refused") {
    // Refused, unless the node knows it after all ("already known").
    if ((await broadcastOutcome(CELO_CHAIN_ID, signed.hash, 0)) === "unknown") {
      await release(row.id, "relayer_failed", undefined, primary);
      throw new SafeError("relayer_failed", "The node refused the activation");
    }
  }
  if (sent === "unclear") return { outcome: "deploying" };

  const outcome = await broadcastOutcome(CELO_CHAIN_ID, signed.hash);
  if (outcome === "pending" || outcome === "unknown") return { outcome: "deploying" };
  const fresh = await loadCelo(primary.fundId, primary.id);
  if (!fresh) return { outcome: "deploying" };
  if (outcome === "success") return finish(primary, fresh, batch.founding, tx);
  // Reverted: the chain decides; release only when it shows nothing of ours.
  const verdict = await celoVerdict({
    primary, founding: batch.founding, intended: storedUpdate(primary, tx), ourHash: signed.hash, updateHash: signed.hash,
  });
  if (verdict.kind === "ours") {
    const done = await finishOrRelease(primary, fresh, batch.founding, tx);
    if (done) return done;
    const again = await loadCelo(primary.fundId, primary.id);
    return again?.status === "ACTIVATING" ? attempt(primary, again) : { outcome: "deploying" };
  }
  if (verdict.kind === "taken") throw await markTaken(row.id);
  await release(row.id, "tx_reverted");
  return { outcome: "failed", code: "tx_reverted" };
}

/**
 * DEPLOYING -> ACTIVATING, and in the same database transaction the owner
 * update back to PENDING without a hash, so approvals can be collected again.
 * `updatedAt` makes it a compare-and-set on the claim's age (cron races).
 * `refund`: nothing was sent (refused and unknown by hash, or a failure
 * between claim and send), so the Gnosis row's budget gets the attempt back
 * in the same transaction. An unclear send still counts.
 * False when the row was not DEPLOYING (any more).
 */
async function release(rowId: string, code: string | null, updatedAt?: Date, refund?: Primary | null): Promise<boolean> {
  return prisma.$transaction(async (db) => {
    const res = await db.fundSafe.updateMany({
      where: { id: rowId, status: "DEPLOYING", ...(updatedAt ? { updatedAt } : {}) },
      data: { status: "ACTIVATING", errorMessage: code },
    });
    if (res.count === 0) return false;
    if (refund) {
      // Nothing left the process: give the attempt back to the budget.
      await db.fundSafe.updateMany({
        where: { id: refund.id, fundId: refund.fundId, activationBroadcasts: { gt: 0 } },
        data: { activationBroadcasts: { decrement: 1 } },
      });
    }
    await db.fundSafeTransaction.updateMany({
      where: { safeId: rowId, kind: "MATCH_OWNERS", status: "EXECUTING" },
      data: { status: "PENDING", txHash: null },
    });
    return true;
  });
}

/**
 * Make the row ACTIVE, only with a proof (P1 or P2: ours, or a fresh
 * one-click Safe). Then the chain's owners, threshold and configuration are
 * read and stored in one database transaction with the update EXECUTED and
 * the owner rows. Any failed read throws and leaves the row as it is.
 */
async function finish(primary: Primary, row: CeloRow, founding: OwnerSet, tx: ActivationTx | null): Promise<DeployOutcome> {
  const safeAddress = getAddress(primary.address);
  const verdict = await celoVerdict({
    primary, founding, intended: storedUpdate(primary, tx), ourHash: row.deployTxHash, updateHash: tx?.txHash ?? null,
  });
  if (verdict.kind === "taken") throw await markTaken(row.id);
  if (!(verdict.kind === "ours" || (verdict.kind === "fresh" && !tx))) {
    throw new SafeError("invalid_state", "Nothing proves this Celo Safe is ours yet");
  }
  const state = await readActivationChainState(CELO_CHAIN_ID, safeAddress);
  if (!state.deployed || !state.config) throw new SafeError("relayer_failed", "The Celo Safe could not be read");
  const configWarning = describeSafeConfigDrift(CELO_CHAIN_ID, state.config);
  const dir = await ownerDirectory(primary.fundId, primary.id, state.owners);
  // Every passkey owner must have its contract on Celo, or it could not sign.
  for (const owner of state.owners) {
    const d = describeOwner(dir, owner);
    if (d.passkey && !(await hasContractCode(CELO_CHAIN_ID, owner))) {
      throw new SafeError("invalid_state", "A signer contract is missing on Celo");
    }
  }
  const addressSeal = sealCeloAddress(primary, row, founding);
  const now = new Date();
  const done = await prisma.$transaction(async (db) => {
    const claimed = await db.fundSafe.updateMany({
      where: { id: row.id, status: { in: ["ACTIVATING", "DEPLOYING"] } },
      data: {
        status: "ACTIVE",
        threshold: state.threshold,
        errorMessage: null,
        configWarning,
        lastSyncedAt: now,
        // The seal and the setup it covers are written with ACTIVE, never
        // before: an ACTIVATING row has none and nothing treats it as proven.
        setupOwners: founding.owners,
        setupThreshold: founding.threshold,
        addressSeal,
      },
    });
    if (claimed.count === 0) return false;
    if (tx && verdict.kind === "ours") {
      await db.fundSafeTransaction.updateMany({
        where: { id: tx.id, status: { in: ["PENDING", "EXECUTING", "FAILED"] } },
        data: { status: "EXECUTED", executedAt: now, executedBy: verdict.by, txHash: verdict.txHash, errorMessage: null },
      });
    }
    for (const owner of state.owners) {
      const d = describeOwner(dir, owner);
      // An outside wallet keeps what the Gnosis row says of it: its label and
      // its holder (a team member or a typed name), so that person gets the
      // Celo Safe's mails too. The row still listed on Gnosis first.
      const gnosis = d.kind === "EXTERNAL" ? gnosisOwnerRow(dir, owner) : null;
      await db.fundSafeOwner.create({
        data: {
          safeId: row.id,
          address: getAddress(owner),
          kind: d.kind,
          signerId: d.signer?.id ?? null,
          passkeyId: d.passkey?.id ?? null,
          label: gnosis?.label ?? null,
          holderUserId: gnosis?.holderUserId ?? null,
          holderName: gnosis?.holderName ?? null,
        },
      });
    }
    return true;
  });
  if (done) {
    console.info("[safe-celo] activated", primary.id, row.id);
    // The one notice of an activation: "new Safe" on the Celo row (its mail
    // names the network, owners and threshold; one per row by its ref). The
    // owner update is not announced as an executed transaction or an owner
    // change: it only makes Celo match Gnosis.
    notifySafe({ fundId: primary.fundId, safeId: row.id, event: "safe_created" });
    return { outcome: "active" };
  }
  // The guarded update changed nothing: the row left ACTIVATING / DEPLOYING
  // meanwhile. Answer what it is now: finished by another run, or gone
  // (cancelled, or deleted with Celo switched off).
  const after = await prisma.fundSafe.findFirst({ where: { id: row.id }, select: { status: true } });
  if (after?.status === "ACTIVE") return { outcome: "active" };
  console.warn("[safe-celo] finish found the row changed", row.id, after?.status ?? "gone");
  return { outcome: "failed", code: after ? "invalid_state" : "not_found" };
}

/**
 * The Celo row's seal (address-seal.ts), as lc2 writes one after deploying on
 * Gnosis: what the server itself read back on Celo before finishing (our
 * proxy at this address, created from this setup and salt by the pinned
 * factory code: celoVerdict "ours" / "fresh", assertSameCeloAddress). The
 * seal covers chain 42220 and the Celo row's own id, so a Gnosis seal never
 * counts for it. Null without the sealing key (logged): the row is then
 * "unproven", like a Gnosis Safe in the same case.
 */
function sealCeloAddress(primary: Primary, row: CeloRow, founding: OwnerSet): string | null {
  const sealed = {
    id: row.id,
    fundId: primary.fundId,
    chainId: CELO_CHAIN_ID,
    address: getAddress(primary.address),
    setupOwners: founding.owners,
    setupThreshold: founding.threshold,
  };
  if (setupGivesAddress({ ...sealed, saltNonce: primary.saltNonce }) !== "matches") {
    throw new SafeError("founding_unknown", "The founding setup gives another address on Celo");
  }
  try {
    return sealSafeAddress(sealed);
  } catch (e) {
    console.error("[safe-celo] address not sealed", row.id, messageOf(e));
    return null;
  }
}

/** Cron: DEPLOYING rows older than 5 minutes, each on its own. */
export async function resumeStuckActivations(): Promise<{ checked: number; activated: number }> {
  const rows = await prisma.fundSafe.findMany({
    where: {
      chainId: CELO_CHAIN_ID,
      status: "DEPLOYING",
      primarySafeId: { not: null },
      updatedAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) },
    },
    select: { id: true, fundId: true, primarySafeId: true },
  });
  let activated = 0;
  for (const r of rows) {
    try {
      const res = await deployActivation({ fundId: r.fundId, safeId: r.primarySafeId! });
      if (res.outcome === "active") activated++;
    } catch (e) {
      console.warn("[safe-celo] resume failed", r.id, messageOf(e));
    }
  }
  return { checked: rows.length, activated };
}

// ---------------------------------------------------------------------------
// The panel's view
// ---------------------------------------------------------------------------

/** Everything the activation panel shows for one Gnosis Safe, for one viewer. */
export async function getActivationView(a: { fundId: string; safeId: string; userId: string }): Promise<ActivationView> {
  const primary = await loadPrimary(a.fundId, a.safeId);
  const row = await loadCelo(a.fundId, primary.id);
  const tx = row ? await loadActivationTx(row.id) : null;
  let error: string | null = row?.errorMessage ?? null;

  let founding: OwnerSet | null = null;
  try {
    founding = await resolveFounding(primary);
  } catch (e) {
    console.warn("[safe-celo] founding lookup failed", primary.id, messageOf(e));
    error = error ?? (isSafeError(e) ? e.code : "relayer_failed");
  }
  let today: OwnerSet;
  let chainRead = true;
  try {
    today = await gnosisToday(primary);
  } catch (e) {
    chainRead = false;
    error = error ?? (isSafeError(e) ? e.code : "relayer_failed");
    const owners = await prisma.fundSafeOwner.findMany({
      where: { safeId: primary.id, removedAt: null },
      select: { address: true },
    });
    today = { owners: owners.map((o) => getAddress(o.address)), threshold: primary.threshold };
  }

  const dir = await ownerDirectory(a.fundId, primary.id, [...(founding?.owners ?? []), ...today.owners]);
  const sigs = await approvedOwners(tx?.id ?? null);
  const approved = new Set(sigs.map((s) => s.ownerAddress.toLowerCase()));
  const founders = founding ? founderInfos(dir, founding, approved) : [];
  let todayList: { address: Address; label: string; missingOnCelo: boolean }[];
  let locked = false;
  try {
    const t = await todayOwners(dir, today);
    todayList = t.list;
    locked = t.locked;
  } catch {
    todayList = today.owners.map((o) => ({ address: getAddress(o), label: describeOwner(dir, o).label, missingOnCelo: false }));
  }
  const oneClick = founding ? sameOwnerSet(founding, today) : false;

  let stale = row?.errorMessage === "activation_stale";
  if (founding && chainRead && row?.status === "ACTIVATING") {
    const intended = intendedTx(primary, founding, today);
    if (tx) stale = !intended || intended.hash.toLowerCase() !== tx.safeTxHash.toLowerCase();
    else stale = !oneClick && stale;
  }

  let blockReason: ActivationView["blockReason"] = null;
  const settled = row?.status === "ACTIVE" || row?.status === "DEPLOYING";
  let taken = row?.errorMessage === TAKEN;
  // Our update already ran there (sent by someone else, or a lost answer
  // before a Cancel): Start finishes it without approvals.
  let proven = false;
  if (!taken && !row && founding && chainRead) {
    // Nothing started yet: is the address on Celo already used by others, or
    // already ours? One storage proof; the logs only for a used address.
    // (A row records it once found; a read failure here says nothing.)
    try {
      const v = await celoVerdict({
        primary, founding, intended: intendedTx(primary, founding, today)?.safeTx ?? null, ourHash: null, updateHash: null,
      });
      taken = v.kind === "taken";
      proven = v.kind === "ours";
    } catch (e) {
      console.warn("[safe-celo] Celo check for the view failed", primary.id, messageOf(e));
    }
  }
  // Not proven on Gnosis (no seal): nothing is started, approved or sent
  // (requireGnosisAddressProven); a batch already sent is still finished.
  const gnosisProof = safeAddressProof({ ...primary, chainId: GNOSIS_CHAIN_ID });
  const unconfirmed = gnosisProof === "unproven";
  // The Gnosis address differs from its seal or setup: that is the one
  // problem to show (resolveFounding refused, so "founders unknown" would
  // only repeat it in other words).
  const differs = gnosisProof === "differs";
  if (!settled) {
    const able = founders.filter((f) => ABLE.includes(f.state)).length;
    if (differs) blockReason = "address_differs";
    else if (taken) blockReason = "taken";
    else if (unconfirmed) blockReason = "unconfirmed";
    else if (!founding) blockReason = "founding_unknown";
    else if (primary.status !== "ACTIVE" || primary.archivedAt || primary.configWarning) blockReason = "config";
    else if (!row && !proven && (await ownerChangeOpen(primary.id))) blockReason = "owner_change_open";
    else if (!row && (await prisma.fundSafe.count({ where: { fundId: a.fundId, chainId: CELO_CHAIN_ID } })) >= MAX_CELO_SAFES_PER_FUND) blockReason = "limit";
    else if (primary.activationBroadcasts >= MAX_ACTIVATION_BROADCASTS) blockReason = "limit";
    else if (locked && !proven) blockReason = "owners_missing";
    else if (!oneClick && !proven && able < founding.threshold) blockReason = "founders";
  }

  const status = (row?.status ?? null) as "ACTIVATING" | "DEPLOYING" | "ACTIVE" | null;
  const phase = activationPhase({
    status,
    states: founders.map((f) => f.state),
    threshold: founding?.threshold ?? 1,
    oneClick: oneClick || proven, // proven: nobody needs to approve, Start finishes it
    stale,
    blocked: blockReason !== null,
    noGas: row?.errorMessage === "relayer_no_gas",
    error: Boolean(row?.errorMessage) && row?.errorMessage !== "activation_stale" && row?.errorMessage !== "relayer_no_gas",
  });

  let sign: ActivationView["sign"] = null;
  if (row?.status === "ACTIVATING" && tx?.status === "PENDING" && !stale && !unconfirmed && !differs) {
    const { passkey, server } = approvingFounderOf(founders, a.userId);
    if (passkey?.passkey) {
      sign = {
        mode: "passkey",
        transactionId: tx.id,
        raw: activationRaw(primary, tx),
        safeTxHash: tx.safeTxHash as Hex,
        summary: (tx.summary as SafeTxSummary | null) ?? null,
        passkeyId: passkey.passkey.id,
        handle: {
          credentialId: passkey.passkey.credentialId,
          transports: passkey.passkey.transports ? passkey.passkey.transports.split(",").filter(Boolean) : [],
          address: passkey.passkey.address,
          rpId: keyRpId(passkey.passkey, await fundDomainOf(a.fundId)),
        },
        replaced: Boolean(passkey.passkey.replacedAt),
      };
    } else if (server) {
      sign = { mode: "server_key" };
    }
  }

  return {
    phase,
    safeId: primary.id,
    celoSafeId: row?.id ?? null,
    oneClick,
    founders: founders.map((f) => ({ address: f.address, label: f.label, state: f.state, isMe: f.userId === a.userId })),
    foundingThreshold: founding?.threshold ?? 0,
    approvals: founders.filter((f) => f.state === "approved").length,
    today: todayList,
    threshold: today.threshold,
    blockReason,
    sign,
    error: phase === "active" || blockReason === "unconfirmed" || blockReason === "address_differs" ? null : error,
  };
}

function messageOf(e: unknown): string {
  return redactRpcKey(isSafeError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
}

// ---------------------------------------------------------------------------
// The signing host (SIGNING_HOST, services/host/signing.ts): `/t/<id>` of an
// activation approval. signing-core.ts sends a transaction here when it is
// the activation transaction of an ACTIVATING Celo row; the same functions as
// the panel then run with the signing origin as `expectedOrigin`.

/** The id of a Gnosis Safe's activation transaction on Celo (the fund pages' way to `/t/<id>`); null when none. */
export async function activationTransactionId(fundId: string, safeId: string): Promise<string | null> {
  const row = await loadCelo(fundId, safeId);
  if (!row) return null;
  return (await loadActivationTx(row.id))?.id ?? null;
}

/** The activation this transaction approves: an ACTIVATING Celo row's nonce-0 MATCH_OWNERS; else null. */
export async function activationOfTransaction(transactionId: string): Promise<{ fundId: string; primaryId: string } | null> {
  const tx = await prisma.fundSafeTransaction.findUnique({
    where: { id: transactionId },
    select: { id: true, kind: true, nonce: true, safeId: true },
  });
  if (!tx || tx.kind !== "MATCH_OWNERS" || tx.nonce !== 0) return null;
  const safe = await prisma.fundSafe.findUnique({
    where: { id: tx.safeId },
    select: { id: true, fundId: true, chainId: true, status: true, primarySafeId: true },
  });
  if (!safe || safe.chainId !== CELO_CHAIN_ID || safe.status !== "ACTIVATING" || !safe.primarySafeId) return null;
  // The activation itself, not a later "match" queued on the same row.
  const activation = await loadActivationTx(safe.id);
  if (!activation || activation.id !== tx.id) return null;
  return { fundId: safe.fundId, primaryId: safe.primarySafeId };
}

/**
 * Who approves here: an ADMIN or OWNER of the transaction's fund (else the
 * same not_found as a missing transaction), with the passkey the panel would
 * offer (approvingFounderOf). A server-held key cannot sign on this host.
 */
async function hostApprover(a: { userId: string; transactionId: string }) {
  const target = await activationOfTransaction(a.transactionId);
  if (!target) throw new SafeError("not_found", "Transaction not found");
  const membership = await prisma.fundMember.findFirst({
    where: { userId: a.userId, fundId: target.fundId },
    select: { role: true },
  });
  if (!membership || !hasMinFundRole(membership.role, "ADMIN")) throw new SafeError("not_found", "Transaction not found");
  const { primary, tx, founding } = await loadCollecting(target.fundId, target.primaryId);
  if (tx.id !== a.transactionId) throw new SafeError("not_found", "Transaction not found");
  const dir = await ownerDirectory(target.fundId, primary.id, founding.owners);
  const approved = new Set((await approvedOwners(tx.id)).map((s) => s.ownerAddress.toLowerCase()));
  const founders = founderInfos(dir, founding, approved);
  const mine = founders.filter((f) => f.userId === a.userId);
  const { passkey } = approvingFounderOf(founders, a.userId);
  if (!passkey?.passkey) {
    // Theirs approved already, or no passkey of theirs is a founder.
    if (mine.some((f) => f.state === "approved" && f.passkey)) throw new SafeError("already_signed", "Already approved");
    throw new SafeError("passkey_missing", "None of your signing keys is a founding signer");
  }
  return { fundId: target.fundId, safeId: primary.id, passkeyId: passkey.passkey.id };
}

/** prepareSigning for an activation transaction, on the signing host. */
export async function prepareActivationSigningOnHost(a: {
  userId: string;
  transactionId: string;
  expectedOrigin: string;
}): Promise<SignableTx> {
  const who = await hostApprover(a);
  return prepareActivationSigning({ ...who, userId: a.userId, expectedOrigin: a.expectedOrigin });
}

/**
 * submitSignature for an activation transaction, on the signing host. Enough
 * approvals deploy the activation here as from the panel.
 */
export async function approveActivationOnHost(a: {
  userId: string;
  transactionId: string;
  response: AuthenticationResponseJSON;
  expectedOrigin: string;
}): Promise<{ deploy: DeployOutcome | null; backUrl: string }> {
  const who = await hostApprover(a);
  const res = await approveActivationWithPasskey({ ...who, userId: a.userId, response: a.response, expectedOrigin: a.expectedOrigin });
  const fundDomain = await fundDomainOf(who.fundId);
  return { deploy: res.deploy, backUrl: activationBackUrl(fundDomain, who.safeId) };
}

/** An ACTIVATING row has no page of its own: the Gnosis page's Celo view. */
function activationBackUrl(fundDomain: string, primaryId: string): string {
  return `${getFundUrl(fundDomain)}/accounts/safes/${encodeURIComponent(primaryId)}?chain=celo`;
}
