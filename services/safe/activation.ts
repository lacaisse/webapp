// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { headers } from "next/headers";
import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import {
  activationPhase,
  findFoundingSet,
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
  ownerCodeKind,
  decodeSetupOwners,
  foundingInitializer,
  predictFoundingAddress,
  prepareActivationSend,
  proxyCreationCode,
  readActivationChainState,
  readFoundingCalldata,
  sendActivationBatch,
  signersToCreate,
  simulateActivationBatch,
  type ActivationBatch,
  type SignerKey,
} from "@/services/safe/activation-relayer";
import { CELO_CHAIN_ID, GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { signingPasskeyRpId } from "@/services/safe/passkey-rp";
import { contractSignature, encodeWebAuthnSignature, parseContractSignature } from "@/services/safe/passkey-signature";
import {
  findPasskeySignerById,
  passkeySignerSelect,
  verifyPasskeySignerAssertion,
  type PasskeySignerRow,
} from "@/services/safe/passkey-signers";
import { redactRpcKey } from "@/services/safe/redact";
import {
  describeSafeConfigDrift,
  hasContractCode,
  readSafeState,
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

// Activating a fund's Gnosis Safe on Celo at the same address (plan
// docs/plans/celo-safes.md, "Piece celo-activation").
//
// The Celo address is CREATE2 of the founding setup, so only the founding
// signers can put a Safe there. When today's signers are the founding ones
// ("one click") the relayer only creates the proxy. Otherwise the founders
// approve, with their passkey or an existing server key, ONE SafeTx at nonce
// 0 on Celo (MATCH_OWNERS) that turns the founding set into today's set, and
// one relayer batch creates the proxy, the signer contracts and executes it.
//
// State machine of the Celo row (FundSafe with primarySafeId):
//   (none) --start--> ACTIVATING            [admin, step-up]
//   ACTIVATING --claim--> DEPLOYING         [deployActivation: approve with
//        enough approvals, one-click start, Try again, cron]; compare-and-set
//        on the status, at most MAX_ACTIVATION_BROADCASTS sends
//   DEPLOYING --mined, chain checked--> ACTIVE
//   DEPLOYING --not sent / reverted--> ACTIVATING with errorMessage
//   DEPLOYING (older than 5 min, tx not pending) --cron / Try again-->
//        ACTIVATING, then the same attempt again (it reads the chain first)
//   ACTIVATING --cancel--> (deleted)        [admin]
// Never FAILED. errorMessage holds a SafeErrorCode only (no RPC text).
//
// Safety: nothing is sent before (1) enough founder signatures are valid
// (checked again on Celo right before), (2) both chains were read again and
// the owner update rebuilt from Gnosis gives the stored hash, (3) the batch
// was simulated and leaves the Safe with exactly today's signers. A batch
// sent twice cannot succeed twice: the CREATE2 collision or the used nonce 0
// reverts the second one as a whole.

const STALE_CLAIM_MS = 5 * 60 * 1000;
const MAX_CELO_SAFES_PER_FUND = 10;
const OWNER_CHANGE_KINDS = ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD", "MATCH_OWNERS"] as const;
const OPEN_TX_STATUSES = ["PENDING", "EXECUTING", "FAILED"] as const;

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
  foundingOwners: true,
  foundingThreshold: true,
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
  foundingOwners: string[];
  foundingThreshold: number | null;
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

async function loadActivationTx(celoId: string): Promise<ActivationTx | null> {
  return prisma.fundSafeTransaction.findFirst({
    where: { safeId: celoId, kind: "MATCH_OWNERS", nonce: 0 },
    select: { id: true, safeTxHash: true, to: true, value: true, data: true, operation: true, nonce: true, status: true },
  });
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
 * The owners (in the setup's order) and threshold the Gnosis Safe was created
 * with: the stored set, else a search of its owner rows, else the calldata of
 * its deployment (a direct createProxyWithNonce on our factory with our
 * singleton). Whatever the source, it is accepted only if CREATE2 with it
 * gives the Safe's address. Null when nothing does.
 */
export async function resolveFounding(primary: Primary): Promise<OwnerSet | null> {
  const code = await proxyCreationCode(GNOSIS_CHAIN_ID);
  const saltNonce = BigInt(primary.saltNonce);
  const predict = (s: OwnerSet) =>
    predictFoundingAddress({ chainId: GNOSIS_CHAIN_ID, founding: s, saltNonce, proxyCreationCode: code });
  const gives = (s: OwnerSet) => sameAddress(predict(s), primary.address);

  if (primary.foundingOwners.length > 0 && primary.foundingThreshold) {
    const stored = { owners: primary.foundingOwners.map((o) => getAddress(o)), threshold: primary.foundingThreshold };
    if (gives(stored)) return stored;
    console.warn("[safe-celo] stored founding set does not give the address", primary.id);
  }

  let found: OwnerSet | null = null;
  const rows = await prisma.fundSafeOwner.findMany({
    where: { safeId: primary.id },
    select: { address: true, addedAt: true },
  });
  if (rows.length > 0) {
    const candidate = findFoundingSet({ rows, address: getAddress(primary.address), predict });
    if (candidate && gives(candidate)) found = candidate;
  }

  if (!found && primary.deployTxHash && /^0x[0-9a-fA-F]{64}$/.test(primary.deployTxHash)) {
    const call = await readFoundingCalldata({ chainId: GNOSIS_CHAIN_ID, txHash: primary.deployTxHash as Hex });
    const set = call && call.saltNonce === saltNonce ? decodeSetupOwners(call.initializer) : null;
    // Our batch rebuilds the initializer, so it must come out byte for byte.
    if (
      set &&
      foundingInitializer(GNOSIS_CHAIN_ID, set).toLowerCase() === call!.initializer.toLowerCase() &&
      gives(set)
    ) {
      found = set;
    }
  }

  if (found) {
    try {
      await prisma.fundSafe.updateMany({
        where: { id: primary.id, fundId: primary.fundId },
        data: { foundingOwners: found.owners, foundingThreshold: found.threshold },
      });
    } catch (e) {
      console.warn("[safe-celo] founding set not stored", primary.id, messageOf(e));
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
  return { safeTx: intended.safeTx, today };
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
  ownerRows: { address: string; kind: string; label: string | null; signerId: string | null; passkeyId: string | null; removedAt: Date | null }[];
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
      select: { address: true, kind: true, label: true, signerId: true, passkeyId: true, removedAt: true },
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

function keyOf(p: PasskeySignerRow): SignerKey {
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
  return row;
}

/** (1) Verify the WebAuthn assertion over `safeTxHash`; returns the module signature (dynamic part). */
export async function verifyApprovalAssertion(a: {
  row: PasskeySignerRow;
  safeTxHash: Hex;
  response: AuthenticationResponseJSON;
  expectedOrigin: string | string[];
  rpID: string;
}): Promise<Hex> {
  const verified = await verifyPasskeySignerAssertion(a);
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
  if (await ownerChangeOpen(primary.id)) {
    throw new SafeError("owner_change_open", "A signer change is still open on Gnosis");
  }
  let existing = await loadCelo(a.fundId, primary.id);
  if (existing && existing.status !== "ACTIVATING") {
    throw new SafeError("invalid_state", "This Safe is already being activated on Celo");
  }
  if (!existing) {
    const count = await prisma.fundSafe.count({ where: { fundId: a.fundId, chainId: CELO_CHAIN_ID } });
    if (count >= MAX_CELO_SAFES_PER_FUND) throw new SafeError("celo_limit", "Too many accounts on Celo");
  }
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  await assertSameCeloAddress(primary, founding);
  const today = await gnosisToday(primary);
  const oneClick = sameOwnerSet(founding, today);

  const dir = await ownerDirectory(a.fundId, primary.id, [...founding.owners, ...today.owners]);
  const tx = existing ? await loadActivationTx(existing.id) : null;
  const approved = new Set((await approvedOwners(tx?.id ?? null)).map((s) => s.ownerAddress.toLowerCase()));
  const founders = founderInfos(dir, founding, approved);
  if (!oneClick && founders.filter((f) => ABLE.includes(f.state)).length < founding.threshold) {
    throw new SafeError("founders_unavailable", "Too few founding signers can still approve");
  }
  if ((await todayOwners(dir, today)).locked) {
    throw new SafeError("invalid_state", "Some of today's signers cannot exist on Celo");
  }
  const intended = intendedTx(primary, founding, today);

  if (existing) {
    // Reuse the row: an interrupted one-click start, or a repeated Start.
    if (tx) {
      if (!intended || intended.hash.toLowerCase() !== tx.safeTxHash.toLowerCase()) {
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
        const row = await db.fundSafe.create({
          data: {
            fundId: a.fundId,
            name: primary.name,
            chainId: CELO_CHAIN_ID,
            saltNonce: primary.saltNonce,
            address: getAddress(primary.address),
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
  const deploy = oneClick ? await deployActivation({ fundId: a.fundId, safeId: primary.id }) : null;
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

/** The Celo factory must give the same address for the founding setup. */
async function assertSameCeloAddress(primary: Primary, founding: OwnerSet): Promise<void> {
  const predicted = predictFoundingAddress({
    chainId: CELO_CHAIN_ID,
    founding,
    saltNonce: BigInt(primary.saltNonce),
    proxyCreationCode: await proxyCreationCode(CELO_CHAIN_ID),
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
  const tx = await loadActivationTx(row.id);
  if (!tx || tx.status !== "PENDING") throw new SafeError("invalid_state", "Nothing to approve");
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
  expectedOrigin: string | string[];
  rpID: string;
}): Promise<{ deploy: DeployOutcome | null }> {
  const { primary, row, tx, founding } = await loadCollecting(a.fundId, a.safeId);
  const passkey = await findApprovingPasskey({ fundId: a.fundId, userId: a.userId, passkeyId: a.passkeyId, founding });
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
      rpID: a.rpID,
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

/**
 * Bring the Celo row forward as far as it can go now. Used by approve, one
 * click, Try again and the cron; safe to run any number of times at once.
 * Never throws: a failure is stored on the row (status ACTIVATING) and
 * returned.
 */
export async function deployActivation(a: { fundId: string; safeId: string }): Promise<DeployOutcome> {
  let rowId: string | null = null;
  try {
    const primary = await loadPrimary(a.fundId, a.safeId);
    let row = await loadCelo(a.fundId, primary.id);
    if (!row) throw new SafeError("not_found", "No activation on Celo");
    rowId = row.id;
    if (row.status === "ACTIVE") return { outcome: "active" };
    let minedHash: Hex | null = null;
    if (row.status === "DEPLOYING") {
      const settled = await settleClaim(row);
      if (settled.outcome) return settled.outcome;
      minedHash = settled.minedHash;
      row = await loadCelo(a.fundId, primary.id);
      if (!row || row.status !== "ACTIVATING") return { outcome: row?.status === "ACTIVE" ? "active" : "deploying" };
    }
    return await attempt(primary, row, minedHash);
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

/**
 * A DEPLOYING row: younger than 5 minutes, or its transaction still known to
 * the node, it stays (someone is on it). Otherwise it goes back to ACTIVATING
 * and the attempt runs again; it reads the chain first, so a transaction that
 * did get mined is found there.
 */
async function settleClaim(row: CeloRow): Promise<{ outcome: DeployOutcome | null; minedHash: Hex | null }> {
  if (Date.now() - row.updatedAt.getTime() < STALE_CLAIM_MS) return { outcome: { outcome: "deploying" }, minedHash: null };
  let minedHash: Hex | null = null;
  let code = "relayer_failed";
  if (row.deployTxHash) {
    const outcome = await broadcastOutcome(CELO_CHAIN_ID, row.deployTxHash as Hex, 0);
    if (outcome === "pending") return { outcome: { outcome: "deploying" }, minedHash: null };
    if (outcome === "success") minedHash = row.deployTxHash as Hex;
    if (outcome === "reverted") code = "tx_reverted";
  }
  // A mined batch is finished by the attempt that follows (EXECUTED there).
  if (!(await release(row.id, minedHash ? null : code, row.updatedAt))) {
    return { outcome: { outcome: "deploying" }, minedHash: null };
  }
  return { outcome: null, minedHash };
}

async function attempt(primary: Primary, row: CeloRow, minedHash: Hex | null): Promise<DeployOutcome> {
  // Finishing what the chain already shows needs no switch; sending does
  // (checked in send()).
  const founding = await resolveFounding(primary);
  if (!founding) throw new SafeError("founding_unknown", "The founding signers cannot be found");
  await assertSameCeloAddress(primary, founding);
  const safeAddress = getAddress(primary.address);
  const tx = await loadActivationTx(row.id);

  // 1. Celo as it is now.
  const celo = await readActivationChainState(CELO_CHAIN_ID, safeAddress);
  // 2. Gnosis as it is now.
  const today = await gnosisToday(primary);
  const dir = await ownerDirectory(primary.fundId, primary.id, [...founding.owners, ...today.owners, ...celo.owners]);
  const { keys: todayKeys } = await todayOwners(dir, today);

  if (celo.deployed && (sameOwnerSet(celo, today) || celo.nonce > 0)) {
    // Already at today's signers (our earlier send, or one click done), or
    // someone ran a transaction there with the founders' keys (it stands, the
    // drift warning shows it): only signer contracts may be missing.
    const keys = celo.owners.flatMap((o) => {
      const p = describeOwner(dir, o).passkey;
      return p ? [keyOf(p)] : [];
    });
    const missing = await signersToCreate(CELO_CHAIN_ID, keys);
    if (missing.length === 0) return finish(primary, row, tx, minedHash);
    return send(primary, row, tx, today, {
      chainId: CELO_CHAIN_ID, safeAddress, founding, saltNonce: BigInt(primary.saltNonce),
      createProxy: false, signers: missing, exec: null,
    }, { owners: celo.owners, threshold: celo.threshold, nonce: celo.nonce }, false);
  }
  if (celo.deployed) {
    const sameOrder =
      celo.threshold === founding.threshold &&
      celo.owners.length === founding.owners.length &&
      celo.owners.every((o, i) => sameAddress(o, founding.owners[i]));
    if (!sameOrder) throw new SafeError("invalid_state", "The Celo Safe holds an unexpected signer set at nonce 0");
  }

  const oneClickNow = sameOwnerSet(founding, today);
  let exec: ActivationBatch["exec"] = null;
  const keys: SignerKey[] = [];
  if (!oneClickNow) {
    if (!tx) throw new SafeError("activation_stale", "The signers changed on Gnosis: start again");
    const { safeTx } = await assertIntendedActivationTx({ primary, founding, tx });
    const valid = await validApprovals({ fundId: primary.fundId, tx, safeTx, safeAddress, founding });
    if (valid.length < founding.threshold) return { outcome: "waiting" };
    const chosen = valid.slice(0, founding.threshold);
    for (const v of chosen) if (v.key) keys.push(v.key);
    exec = { tx: safeTx, signatures: packSignatures(chosen.map((v) => ({ owner: v.owner, signature: v.signature }))) };
  } else if (tx) {
    // The row holds an owner update but the sets are equal again.
    throw new SafeError("activation_stale", "The signers changed on Gnosis: start again");
  }
  keys.push(...todayKeys);
  const signers = await signersToCreate(CELO_CHAIN_ID, keys);
  return send(primary, row, tx, today, {
    chainId: CELO_CHAIN_ID, safeAddress, founding, saltNonce: BigInt(primary.saltNonce),
    createProxy: !celo.deployed, signers, exec,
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

/**
 * Simulate (the Safe must end with today's signers), size the gas and check
 * the balance, claim the row, check Gnosis once more, then send and wait.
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
  if (row.activationBroadcasts >= MAX_ACTIVATION_BROADCASTS) {
    throw new SafeError("celo_limit", "Too many sends for this activation");
  }
  const end = await simulateActivationBatch(batch);
  if (!end.deployed || !sameOwnerSet(end, expected) || end.nonce !== expected.nonce) {
    throw new SafeError("invalid_state", "The simulated batch does not give today's signers");
  }
  const { gas } = await prepareActivationSend(batch);

  const claim = await prisma.fundSafe.updateMany({
    where: {
      id: row.id,
      status: "ACTIVATING",
      activationBroadcasts: { lt: MAX_ACTIVATION_BROADCASTS },
    },
    data: { status: "DEPLOYING", activationBroadcasts: { increment: 1 }, errorMessage: null, deployTxHash: null },
  });
  if (claim.count === 0) return { outcome: "deploying" };

  let txHash: Hex;
  try {
    // Gnosis read once more right before the send.
    const founding = batch.founding;
    if (!checkGnosis) {
      // signer contracts only: no owner change to check
    } else if (tx) await assertIntendedActivationTx({ primary, founding, tx });
    else if (!sameOwnerSet(await gnosisToday(primary), today)) {
      throw new SafeError("activation_stale", "The signers changed on Gnosis");
    }
    txHash = await sendActivationBatch(batch, gas);
  } catch (e) {
    await release(row.id, isSafeError(e) ? e.code : "relayer_failed");
    throw e;
  }

  try {
    await prisma.fundSafe.updateMany({ where: { id: row.id, status: "DEPLOYING" }, data: { deployTxHash: txHash } });
    if (tx) {
      await prisma.fundSafeTransaction.updateMany({
        where: { id: tx.id, status: { in: ["PENDING", "FAILED"] } },
        data: { status: "EXECUTING", txHash },
      });
    }
  } catch (e) {
    // The chain read of the next attempt finds the result anyway.
    console.warn("[safe-celo] broadcast hash not stored", row.id, txHash, messageOf(e));
  }

  const outcome = await broadcastOutcome(CELO_CHAIN_ID, txHash);
  if (outcome === "pending" || outcome === "unknown") return { outcome: "deploying" };
  const fresh = await loadCelo(primary.fundId, primary.id);
  if (!fresh) return { outcome: "deploying" };
  if (outcome === "success") return finish(primary, fresh, tx, txHash);
  // Reverted: maybe someone else got there first. The chain decides.
  const state = await readActivationChainState(CELO_CHAIN_ID, batch.safeAddress);
  if (state.deployed && (sameOwnerSet(state, today) || state.nonce > 0)) return finish(primary, fresh, tx, null);
  await release(row.id, "tx_reverted");
  return { outcome: "failed", code: "tx_reverted" };
}

/**
 * DEPLOYING -> ACTIVATING, and in the same database transaction the owner
 * update back to PENDING without a hash, so approvals can be collected again.
 * `updatedAt` makes it a compare-and-set on the claim's age (cron races).
 * False when the row was not DEPLOYING (any more).
 */
async function release(rowId: string, code: string | null, updatedAt?: Date): Promise<boolean> {
  return prisma.$transaction(async (db) => {
    const res = await db.fundSafe.updateMany({
      where: { id: rowId, status: "DEPLOYING", ...(updatedAt ? { updatedAt } : {}) },
      data: { status: "ACTIVATING", errorMessage: code },
    });
    if (res.count === 0) return false;
    await db.fundSafeTransaction.updateMany({
      where: { safeId: rowId, kind: "MATCH_OWNERS", status: "EXECUTING" },
      data: { status: "PENDING", txHash: null },
    });
    return true;
  });
}

/**
 * Read the Celo Safe and, if it is what it should be, make the row ACTIVE in
 * one database transaction: the update EXECUTED, owner rows for the chain's
 * owners, threshold and configuration warning from the chain.
 */
async function finish(primary: Primary, row: CeloRow, tx: ActivationTx | null, txHash: Hex | null): Promise<DeployOutcome> {
  const safeAddress = getAddress(primary.address);
  const state = await readActivationChainState(CELO_CHAIN_ID, safeAddress);
  if (!state.deployed || !state.config) throw new SafeError("invalid_state", "The Celo Safe is not there");
  const today = await gnosisToday(primary);
  const matches = sameOwnerSet(state, today);
  if (!matches && state.nonce === 0) throw new SafeError("invalid_state", "The Celo Safe does not have today's signers");
  if (matches && state.nonce !== (tx ? 1 : 0) && tx) {
    // Today's signers but not by our update at nonce 0: someone else's way.
    console.warn("[safe-celo] Celo Safe at today's signers with nonce", state.nonce, row.id);
  }
  const configWarning = describeSafeConfigDrift(CELO_CHAIN_ID, state.config);
  const dir = await ownerDirectory(primary.fundId, primary.id, state.owners);
  // Every passkey owner must have its contract on Celo, or it could not sign.
  for (const owner of state.owners) {
    const d = describeOwner(dir, owner);
    if (d.passkey && !(await hasContractCode(CELO_CHAIN_ID, owner))) {
      throw new SafeError("invalid_state", "A signer contract is missing on Celo");
    }
  }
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
        ...(txHash ? { deployTxHash: txHash } : {}),
      },
    });
    if (claimed.count === 0) return false;
    if (tx) {
      await db.fundSafeTransaction.updateMany({
        where: { id: tx.id, status: { in: ["PENDING", "EXECUTING", "FAILED"] } },
        data: matches && state.nonce >= 1
          ? { status: "EXECUTED", executedAt: now, executedBy: txHash ? "relayer" : "external", txHash: txHash ?? undefined, errorMessage: null }
          : { status: "SUPERSEDED" },
      });
    }
    for (const owner of state.owners) {
      const d = describeOwner(dir, owner);
      const label = d.kind === "EXTERNAL"
        ? (dir.ownerRows.find((o) => sameAddress(o.address, owner) && o.label)?.label ?? null)
        : null;
      await db.fundSafeOwner.create({
        data: {
          safeId: row.id,
          address: getAddress(owner),
          kind: d.kind,
          signerId: d.signer?.id ?? null,
          passkeyId: d.passkey?.id ?? null,
          label,
        },
      });
    }
    return true;
  });
  if (done) console.info("[safe-celo] activated", primary.id, row.id);
  return { outcome: "active" };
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

/** The rpID the browser must use for a signing passkey (lc2 moves this onto the key row). */
async function handleRpId(): Promise<string> {
  let host = "";
  try {
    host = (await headers()).get("host") ?? "";
  } catch {
    // outside a request
  }
  return signingPasskeyRpId(process.env.APP_DOMAIN ?? "localhost", host);
}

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
    error = error ?? "relayer_failed";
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
  if (!settled) {
    const able = founders.filter((f) => ABLE.includes(f.state)).length;
    if (!founding) blockReason = "founding_unknown";
    else if (primary.status !== "ACTIVE" || primary.archivedAt || primary.configWarning) blockReason = "config";
    else if (!row && (await ownerChangeOpen(primary.id))) blockReason = "owner_change_open";
    else if (!row && (await prisma.fundSafe.count({ where: { fundId: a.fundId, chainId: CELO_CHAIN_ID } })) >= MAX_CELO_SAFES_PER_FUND) blockReason = "limit";
    else if (locked) blockReason = "owners_missing";
    else if (!oneClick && able < founding.threshold) blockReason = "founders";
  }

  const status = (row?.status ?? null) as "ACTIVATING" | "DEPLOYING" | "ACTIVE" | null;
  const phase = activationPhase({
    status,
    states: founders.map((f) => f.state),
    threshold: founding?.threshold ?? 1,
    oneClick,
    stale,
    blocked: blockReason !== null,
    noGas: row?.errorMessage === "relayer_no_gas",
    error: Boolean(row?.errorMessage) && row?.errorMessage !== "activation_stale" && row?.errorMessage !== "relayer_no_gas",
  });

  let sign: ActivationView["sign"] = null;
  if (row?.status === "ACTIVATING" && tx?.status === "PENDING" && !stale) {
    const mine = founders.filter((f) => f.userId === a.userId && (f.state === "ready" || f.state === "check" || f.state === "lost"));
    const passkey = mine.find((f) => f.passkey && f.state === "ready") ?? mine.find((f) => f.passkey);
    const server = mine.find((f) => f.kind === "MEMBER");
    if (passkey?.passkey) {
      sign = {
        mode: "passkey",
        safeTxHash: tx.safeTxHash as Hex,
        passkeyId: passkey.passkey.id,
        handle: {
          credentialId: passkey.passkey.credentialId,
          transports: passkey.passkey.transports ? passkey.passkey.transports.split(",").filter(Boolean) : [],
          address: passkey.passkey.address,
          rpId: await handleRpId(),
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
    error: phase === "active" ? null : error,
  };
}

function messageOf(e: unknown): string {
  return redactRpcKey(isSafeError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
}
