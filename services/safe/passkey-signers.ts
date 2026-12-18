// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { randomBytes } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { getAddress, toHex } from "viem";

import type { Prisma } from "@/services/db/generated/client";
import { prisma } from "@/services/db/prisma";
import { notifySafe } from "@/services/safe/alerts";
import { GNOSIS_CHAIN_ID, passkeyVerifiersFor } from "@/services/safe/config";
import { replacementRefusal } from "@/services/safe/migration-state";
import { isAllowedSigningRpId, passkeyRowRpId } from "@/services/safe/passkey-rp";
import { challengeForHash } from "@/services/safe/passkey-signature";
import {
  signingPasskeyRegistrationOptions,
  verifySigningAssertion,
  verifySigningRegistration,
  type VerifiedSigningAssertion,
} from "@/services/safe/passkey-webauthn";
import { redactRpcKey } from "@/services/safe/redact";
import {
  deployPasskeySigner,
  isRelayerConfigured,
  passkeySignerCodeState,
} from "@/services/safe/relayer";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";
import { SafeError, isSafeError, type Address, type Hex } from "@/services/safe/types";

// A member's Safe signing passkey per fund (FundPasskeySigner rows). The
// registration ceremony: the server mints a single-use challenge, the
// browser creates a dedicated WebAuthn credential, the server verifies the
// attestation (passkey-webauthn.ts), derives the signer contract address
// from (x, y, verifiers) through the factory (relayer.ts) and has the
// relayer deploy the proxy. No private key exists anywhere but on the
// member's authenticator. Module map: services/safe/config.ts.
//
// One ACTIVE row (replacedAt null) per (fund, user). `replace` registers a
// successor for a lost or compromised device: the old row is marked
// replaced, and every Safe that still lists its address shows the migration
// banner (migration.ts) until a swapOwner moved it to the new address. The
// old key keeps signing on those Safes until then (passkeyForSafe).
//
// A row is only trusted when its address is the one derived offline from
// (x, y, verifiers) (signer-address.ts) and its verifiers are the chain's
// configured ones; at the address there must be nothing yet or exactly the
// proxy's runtime code (checkPasskeySigner). Anything else is
// signer_mismatch, on every path that deploys, lists or signs with the key.
//
// Registration is serialised per (fund, user) with a transaction-scoped
// advisory lock, and the finish re-checks inside it what the start checked
// (the active row the challenge was minted against, pending swaps, quorum),
// so two finishes or a finish racing a replacement can neither leave two
// active rows nor none.

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_PREFIX = "safe-signing-passkey:";
// Every registration deploys a signer contract on the relayer's gas, so a
// replacement is refused while a previous one still owns a Safe (its swap is
// pending) and beyond a few registrations a day (migration-state.ts
// replacementRefusal).
export const MAX_REGISTRATIONS_PER_DAY = 3;

type Db = Prisma.TransactionClient;

export const passkeySignerSelect = {
  id: true,
  fundId: true,
  userId: true,
  address: true,
  credentialId: true,
  publicKeyX: true,
  publicKeyY: true,
  verifiers: true,
  counter: true,
  backupEligible: true,
  backupState: true,
  transports: true,
  deployedAt: true,
  replacedAt: true,
  rpId: true,
  createdAt: true,
} as const;

export type PasskeySignerRow = {
  id: string;
  fundId: string;
  userId: string;
  address: Address;
  credentialId: string;
  publicKeyX: Hex;
  publicKeyY: Hex;
  verifiers: Hex;
  counter: number;
  backupEligible: boolean;
  backupState: boolean;
  transports: string | null;
  deployedAt: Date | null;
  replacedAt: Date | null;
  /** WebAuthn rpID the key was registered for; null = before it was recorded (APP_DOMAIN). */
  rpId: string | null;
  createdAt: Date;
};

type RawRow = Omit<PasskeySignerRow, "address" | "publicKeyX" | "publicKeyY" | "verifiers"> & {
  address: string;
  publicKeyX: string;
  publicKeyY: string;
  verifiers: string;
};

// Never throws: a row with a malformed address is kept as stored, so pages
// still render it; checkPasskeySigner then refuses it.
function toRow(r: RawRow): PasskeySignerRow {
  let address: Address;
  try {
    address = getAddress(r.address);
  } catch {
    address = r.address as Address;
  }
  return {
    ...r,
    address,
    publicKeyX: r.publicKeyX as Hex,
    publicKeyY: r.publicKeyY as Hex,
    verifiers: r.verifiers as Hex,
  };
}

/** The member's current (not replaced) signing passkey for this fund. */
export async function findActivePasskeySigner(
  fundId: string,
  userId: string,
): Promise<PasskeySignerRow | null> {
  const row = await prisma.fundPasskeySigner.findFirst({
    where: { fundId, userId, replacedAt: null },
    orderBy: { createdAt: "desc" },
    select: passkeySignerSelect,
  });
  return row ? toRow(row) : null;
}

export async function findPasskeySignerById(
  fundId: string,
  id: string,
): Promise<PasskeySignerRow | null> {
  const row = await prisma.fundPasskeySigner.findFirst({
    where: { id, fundId },
    select: passkeySignerSelect,
  });
  return row ? toRow(row) : null;
}

/** Active signing passkeys of several members, keyed by user id. */
export async function activePasskeySignersByUser(
  fundId: string,
  userIds: string[],
): Promise<Map<string, PasskeySignerRow>> {
  if (userIds.length === 0) return new Map();
  const rows = await prisma.fundPasskeySigner.findMany({
    where: { fundId, userId: { in: userIds }, replacedAt: null },
    orderBy: { createdAt: "asc" },
    select: passkeySignerSelect,
  });
  const out = new Map<string, PasskeySignerRow>();
  for (const r of rows) out.set(r.userId, toRow(r)); // latest wins
  return out;
}

// ---------------------------------------------------------------------------
// Validation of a row
// ---------------------------------------------------------------------------

export type SignerCheck =
  | { ok: true; address: Address; deployed: boolean }
  | { ok: false; reason: "address" | "verifiers" | "code" };

/**
 * The offline half of checkPasskeySigner, no RPC, never throws: "verifiers"
 * when the row's verifiers are not the chain's configured ones (or the chain
 * has none), "address" when the row's address is not the one derived from
 * (x, y, verifiers) or the key is malformed, null when both hold.
 */
export function passkeySignerRowMismatch(
  row: Pick<PasskeySignerRow, "address" | "publicKeyX" | "publicKeyY" | "verifiers">,
  chainId: number,
): "address" | "verifiers" | null {
  let verifiers: bigint;
  try {
    verifiers = BigInt(row.verifiers);
    if (verifiers !== passkeyVerifiersFor(chainId)) return "verifiers";
  } catch {
    return "verifiers";
  }
  try {
    const derived = derivePasskeySignerAddress({
      chainId,
      x: hexCoordinate(row.publicKeyX),
      y: hexCoordinate(row.publicKeyY),
      verifiers,
    });
    return derived === row.address ? null : "address";
  } catch {
    return "address";
  }
}

function hexCoordinate(v: string): bigint {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error("malformed coordinate");
  return BigInt(v);
}

/**
 * The row's address against the one derived offline, its verifiers against
 * config, and the code on chain: none yet (deployed false) or exactly the
 * runtime code the proxy's init code yields. A failed RPC call throws
 * (relayer_failed), it is never an ok.
 */
export async function checkPasskeySigner(row: PasskeySignerRow, chainId: number): Promise<SignerCheck> {
  const mismatch = passkeySignerRowMismatch(row, chainId);
  if (mismatch) return { ok: false, reason: mismatch };
  const state = await passkeySignerCodeState({
    chainId,
    address: row.address,
    x: BigInt(row.publicKeyX),
    y: BigInt(row.publicKeyY),
    verifiers: BigInt(row.verifiers),
  });
  if (state === "mismatch") return { ok: false, reason: "code" };
  return { ok: true, address: row.address, deployed: state === "match" };
}

function signerMismatch(row: PasskeySignerRow, reason: string): SafeError {
  return new SafeError("signer_mismatch", `Signing key ${row.id} failed validation (${reason})`);
}

/**
 * Make sure the signer proxy exists on chain (deploying it through the
 * relayer when it does not) and record that on the row. Always validates the
 * row first (checkPasskeySigner), whatever `deployedAt` says; a row that
 * fails is signer_mismatch. Called at registration and again before a Safe
 * lists the address as an owner.
 */
export async function ensurePasskeySignerDeployed(
  row: PasskeySignerRow,
  chainId: number,
): Promise<PasskeySignerRow> {
  // `deployedAt` / `deployTxHash` describe Gnosis only; on another chain the
  // chain itself is the record.
  const gnosis = chainId === GNOSIS_CHAIN_ID;
  const check = await checkPasskeySigner(row, chainId);
  if (!check.ok) throw signerMismatch(row, check.reason);
  if (check.deployed) {
    if (row.deployedAt || !gnosis) return row;
    return toRow(
      await prisma.fundPasskeySigner.update({
        where: { id: row.id },
        data: { deployedAt: new Date() },
        select: passkeySignerSelect,
      }),
    );
  }
  if (!isRelayerConfigured()) {
    throw new SafeError("relayer_not_configured", "Safe relayer is not configured");
  }
  const { address, txHash } = await deployPasskeySigner({
    chainId,
    x: BigInt(row.publicKeyX),
    y: BigInt(row.publicKeyY),
    verifiers: BigInt(row.verifiers),
  });
  if (getAddress(address) !== row.address) {
    throw signerMismatch(row, `deployed at ${address}`);
  }
  if (!gnosis) return row;
  const updated = await prisma.fundPasskeySigner.update({
    where: { id: row.id },
    data: {
      deployedAt: new Date(),
      ...(txHash !== "0x" ? { deployTxHash: txHash } : {}),
    },
    select: passkeySignerSelect,
  });
  return toRow(updated);
}

/**
 * The caller's key that the Safe lists as a current owner: the active one
 * first, else the newest replaced one (it keeps signing until its swap
 * executes). Null when the Safe lists none of the caller's keys. The row is
 * returned as stored; signing with it re-validates it.
 */
export async function passkeyForSafe(a: {
  fundId: string;
  safeId: string;
  userId: string;
}): Promise<PasskeySignerRow | null> {
  const owners = await prisma.fundSafeOwner.findMany({
    where: {
      safeId: a.safeId,
      removedAt: null,
      kind: "PASSKEY",
      safe: { fundId: a.fundId },
      passkey: { is: { fundId: a.fundId, userId: a.userId } },
    },
    select: { address: true, passkey: { select: passkeySignerSelect } },
  });
  const rows = owners
    .filter((o) => o.passkey && o.passkey.address.toLowerCase() === o.address.toLowerCase())
    .map((o) => toRow(o.passkey!));
  if (rows.length === 0) return null;
  const active = rows.find((r) => r.replacedAt === null);
  if (active) return active;
  return rows.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0] ?? null;
}

// ---------------------------------------------------------------------------
// Replacement and quorum
// ---------------------------------------------------------------------------

// `address`: the Safe's address, for pages that show no names (the signing host).
// `chainId`: its network; a Celo row has the Gnosis Safe's name and address.
export type QuorumRisk = {
  safeId: string;
  name: string;
  address?: string;
  chainId?: number;
  threshold: number;
  usableAfter: number;
};

export type QuorumSafeShape = {
  id: string;
  name: string;
  address?: string;
  chainId?: number;
  threshold: number;
  owners: {
    kind: "MEMBER" | "PASSKEY" | "EXTERNAL";
    /** The member behind a MEMBER or PASSKEY owner. */
    userId: string | null;
    /** PASSKEY owners: whether that key was itself replaced already. */
    replaced: boolean;
  }[];
};

/**
 * Pure: the Safes where the owners still usable once `userId`'s signing key
 * is treated as lost fall below the threshold. Usable: external owners,
 * other members' keys while they are ADMIN or OWNER (signing needs it) and
 * not replaced, and the member's own legacy server key. The member's passkey
 * owners do not count: a replacement is for a lost or compromised key, and
 * the swap to the new key needs `threshold` signatures of the others.
 */
export function quorumRisksFor(
  safes: QuorumSafeShape[],
  userId: string,
  signingUserIds: Set<string>,
): QuorumRisk[] {
  const out: QuorumRisk[] = [];
  for (const s of safes) {
    let usable = 0;
    for (const o of s.owners) {
      if (o.kind === "EXTERNAL") usable += 1;
      else if (o.kind === "MEMBER") {
        if (o.userId && (o.userId === userId || signingUserIds.has(o.userId))) usable += 1;
      } else if (o.userId && o.userId !== userId && !o.replaced && signingUserIds.has(o.userId)) {
        usable += 1;
      }
    }
    if (usable < s.threshold) {
      out.push({
        safeId: s.id,
        name: s.name,
        ...(s.address ? { address: s.address } : {}),
        ...(s.chainId !== undefined ? { chainId: s.chainId } : {}),
        threshold: s.threshold,
        usableAfter: usable,
      });
    }
  }
  return out;
}

async function quorumRisksIn(db: Db, fundId: string, userId: string): Promise<QuorumRisk[]> {
  const safes = await db.fundSafe.findMany({
    where: {
      fundId,
      archivedAt: null,
      status: "ACTIVE",
      owners: { some: { removedAt: null, passkey: { is: { fundId, userId } } } },
    },
    select: {
      id: true,
      name: true,
      address: true,
      chainId: true,
      threshold: true,
      owners: {
        where: { removedAt: null },
        select: {
          kind: true,
          signer: { select: { userId: true } },
          passkey: { select: { userId: true, replacedAt: true } },
        },
      },
    },
  });
  if (safes.length === 0) return [];
  const signers = await db.fundMember.findMany({
    where: { fundId, role: { in: ["ADMIN", "OWNER"] } },
    select: { userId: true },
  });
  return quorumRisksFor(
    safes.map((s) => ({
      id: s.id,
      name: s.name,
      address: s.address,
      chainId: s.chainId,
      threshold: s.threshold,
      owners: s.owners.map((o) => ({
        kind: o.kind,
        userId: o.signer?.userId ?? o.passkey?.userId ?? null,
        replaced: !!o.passkey?.replacedAt,
      })),
    })),
    userId,
    new Set(signers.map((m) => m.userId)),
  );
}

/** Safes that would have fewer usable keys than their threshold if the user replaced their key now. */
export async function replacementQuorumRisks(a: { fundId: string; userId: string }): Promise<QuorumRisk[]> {
  return quorumRisksIn(prisma, a.fundId, a.userId);
}

// Refuse a replacement that would pile up: a previous replacement still
// owning an unarchived Safe (swap pending), or too many registrations today.
async function assertReplacementAllowed(db: Db, fundId: string, userId: string): Promise<void> {
  const pendingSwaps = await db.fundSafeOwner.count({
    where: {
      removedAt: null,
      safe: { fundId, archivedAt: null },
      passkey: { is: { fundId, userId, replacedAt: { not: null } } },
    },
  });
  const recent = await db.fundPasskeySigner.count({
    where: { fundId, userId, createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
  });
  const refusal = replacementRefusal(pendingSwaps, recent, MAX_REGISTRATIONS_PER_DAY);
  if (refusal === "passkey_replace_pending") {
    throw new SafeError(refusal, "A previous passkey of yours still owns a Safe: finish its swap first");
  }
  if (refusal === "passkey_rate_limited") {
    throw new SafeError(refusal, "Too many signing passkeys registered today");
  }
}

async function assertQuorumAcknowledged(
  db: Db,
  fundId: string,
  userId: string,
  acknowledged: boolean,
): Promise<void> {
  if (acknowledged) return;
  const risks = await quorumRisksIn(db, fundId, userId);
  if (risks.length > 0) {
    throw new SafeError(
      "replace_below_quorum",
      `Replacing this key leaves ${risks.map((r) => r.name).join(", ")} below its threshold`,
    );
  }
}

// ---------------------------------------------------------------------------
// Registration ceremony
// ---------------------------------------------------------------------------

type ChallengeRecord = {
  challenge: string; // base64url
  fundId: string;
  userId: string;
  replace: boolean;
  /** The active row this registration replaces (null for a first key). */
  replacesId?: string | null;
  acknowledgeQuorum?: boolean;
  rpId?: string;
};

function appDomain(): string {
  return process.env.APP_DOMAIN ?? "localhost";
}

export async function beginSigningPasskeyRegistration(a: {
  fund: { id: string; name: string };
  user: { id: string; email: string };
  rpID: string;
  replace: boolean;
  /** Replace even when a Safe would be left below its threshold (replacementQuorumRisks). */
  acknowledgeQuorum?: boolean;
}): Promise<{ challengeId: string; options: ReturnType<typeof signingPasskeyRegistrationOptions> }> {
  if (!isAllowedSigningRpId(a.rpID, appDomain())) {
    throw new SafeError("invalid_state", "Signing keys cannot be registered for this host");
  }
  const active = await findActivePasskeySigner(a.fund.id, a.user.id);
  if (active && !a.replace) {
    throw new SafeError("passkey_exists", "You already have a signing passkey for this fund");
  }
  // Nothing to replace: a plain first registration.
  const replace = a.replace && !!active;
  if (replace) {
    await assertReplacementAllowed(prisma, a.fund.id, a.user.id);
    await assertQuorumAcknowledged(prisma, a.fund.id, a.user.id, a.acknowledgeQuorum === true);
  }
  const challenge = randomBytes(32);
  const challengeId = toHex(randomBytes(16)).slice(2);
  const record: ChallengeRecord = {
    challenge: Buffer.from(challenge).toString("base64url"),
    fundId: a.fund.id,
    userId: a.user.id,
    replace,
    replacesId: active?.id ?? null,
    acknowledgeQuorum: a.acknowledgeQuorum === true,
    rpId: a.rpID,
  };
  await prisma.verification.create({
    data: {
      identifier: `${CHALLENGE_PREFIX}${challengeId}`,
      value: JSON.stringify(record),
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
  // Nothing is excluded: the user handle is new for every registration, so a
  // replacement on the device that still holds the old key adds a second
  // credential next to it and the old one keeps signing until its swap.
  const options = signingPasskeyRegistrationOptions({
    rpID: a.rpID,
    fundId: a.fund.id,
    fundName: a.fund.name,
    userId: a.user.id,
    email: a.user.email,
    challenge,
    challengeId,
    now: new Date(),
    excludeCredentialIds: [],
  });
  return { challengeId, options };
}

async function consumeChallenge(challengeId: string): Promise<ChallengeRecord> {
  if (!/^[0-9a-f]{32}$/.test(challengeId)) {
    throw new SafeError("invalid_state", "Unknown registration challenge");
  }
  const identifier = `${CHALLENGE_PREFIX}${challengeId}`;
  const row = await prisma.verification.findFirst({
    where: { identifier },
    select: { id: true, value: true, expiresAt: true },
  });
  if (!row) throw new SafeError("invalid_state", "Unknown registration challenge");
  // Single use: whoever deletes the row owns it.
  const gone = await prisma.verification.deleteMany({ where: { id: row.id, identifier } });
  if (gone.count === 0) throw new SafeError("invalid_state", "Registration challenge already used");
  if (row.expiresAt.getTime() < Date.now()) {
    throw new SafeError("invalid_state", "Registration challenge expired");
  }
  let record: ChallengeRecord;
  try {
    record = JSON.parse(row.value) as ChallengeRecord;
  } catch {
    throw new SafeError("invalid_state", "Registration challenge is corrupt");
  }
  return record;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "P2002";
}

/**
 * Verify the browser's registration response, derive the signer contract
 * address offline, store the row and deploy the proxy. The row is written
 * before the deployment so a relayer hiccup leaves a retryable row
 * (deployedAt null): `ensurePasskeySignerDeployed` finishes it on next use.
 *
 * The write runs under a per-(fund, user) advisory lock and re-checks that
 * the active rows are exactly what the challenge was minted against: no
 * second first key, no replacement of a key that another finish replaced
 * meanwhile. The old row is marked replaced in the same transaction that
 * creates the new one, so there is always exactly one active row.
 */
export async function finishSigningPasskeyRegistration(a: {
  fundId: string;
  userId: string;
  chainId: number;
  challengeId: string;
  response: RegistrationResponseJSON;
  expectedOrigin: string | string[];
  rpID: string;
}): Promise<{ row: PasskeySignerRow; deployed: boolean; deployError: string | null }> {
  const record = await consumeChallenge(a.challengeId);
  if (record.fundId !== a.fundId || record.userId !== a.userId) {
    throw new SafeError("invalid_state", "Registration challenge belongs to someone else");
  }
  const rpId = record.rpId ?? a.rpID;
  if (!isAllowedSigningRpId(rpId, appDomain())) {
    throw new SafeError("invalid_state", "Signing keys cannot be registered for this host");
  }
  const verified = await verifySigningRegistration({
    response: a.response,
    expectedChallenge: record.challenge,
    expectedOrigin: a.expectedOrigin,
    rpID: rpId,
  });

  const verifiers = passkeyVerifiersFor(a.chainId);
  const address = derivePasskeySignerAddress({
    chainId: a.chainId,
    x: BigInt(verified.x),
    y: BigInt(verified.y),
    verifiers,
  });

  const now = new Date();
  let created: RawRow;
  try {
    created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`safe-signer:${a.fundId}:${a.userId}`}, 0))`;
      const active = await tx.fundPasskeySigner.findMany({
        where: { fundId: a.fundId, userId: a.userId, replacedAt: null },
        select: { id: true },
      });
      if (!record.replace) {
        if (active.length > 0) {
          throw new SafeError("passkey_exists", "You already have a signing passkey for this fund");
        }
      } else {
        const expected = record.replacesId ?? null;
        if (active.length !== 1 || active[0]!.id !== expected) {
          throw new SafeError("invalid_state", "Your signing passkey changed meanwhile: start again");
        }
        await assertReplacementAllowed(tx, a.fundId, a.userId);
        await assertQuorumAcknowledged(tx, a.fundId, a.userId, record.acknowledgeQuorum === true);
        const closed = await tx.fundPasskeySigner.updateMany({
          where: { id: expected, replacedAt: null },
          data: { replacedAt: now },
        });
        if (closed.count !== 1) {
          throw new SafeError("invalid_state", "Your signing passkey changed meanwhile: start again");
        }
      }
      return tx.fundPasskeySigner.create({
        data: {
          fundId: a.fundId,
          userId: a.userId,
          address,
          credentialId: verified.credentialId,
          publicKeyX: verified.x,
          publicKeyY: verified.y,
          verifiers: toHex(verifiers, { size: 22 }),
          backupEligible: verified.backupEligible,
          backupState: verified.backupState,
          transports: verified.transports,
          aaguid: verified.aaguid,
          rpId,
        },
        select: passkeySignerSelect,
      });
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new SafeError("passkey_exists", "This passkey is already registered");
    }
    throw e;
  }

  let row = toRow(created);
  notifySafe({
    fundId: a.fundId,
    actorUserId: a.userId,
    event: record.replace ? "key_replaced" : "key_registered",
    signerId: row.id,
  });
  try {
    row = await ensurePasskeySignerDeployed(row, a.chainId);
    return { row, deployed: true, deployError: null };
  } catch (e) {
    const message = redactRpcKey(
      isSafeError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e),
    );
    console.error("[safe] passkey signer deployment failed", row.id, message);
    return { row, deployed: false, deployError: message };
  }
}

// ---------------------------------------------------------------------------
// Signing ceremony (server side)
// ---------------------------------------------------------------------------

/** The challenge a signing ceremony for `safeTxHash` must carry. */
export function signingChallenge(safeTxHash: Hex): string {
  return challengeForHash(safeTxHash);
}

/**
 * Verify a member's assertion over a safeTxHash against their row (origin,
 * rpID, user verification, P-256 signature) and record the ceremony's
 * counter and backup flags. Returns the module signature parts.
 *
 * The row must pass the offline check (derived address, pinned verifiers)
 * on the fund's chain, else signer_mismatch. The rpID is the row's own;
 * `rpID` only stands in for rows registered before it was recorded (null),
 * and defaults to what registration used then (passkey-rp.ts).
 */
export async function verifyPasskeySignerAssertion(a: {
  row: PasskeySignerRow;
  safeTxHash: Hex;
  response: AuthenticationResponseJSON;
  expectedOrigin: string | string[];
  /** Fallback rpID for rows without one. */
  rpID?: string;
  /** The fund's chain; read from the fund when omitted. */
  chainId?: number;
}): Promise<VerifiedSigningAssertion> {
  const chainId = a.chainId ?? (await fundChainId(a.row.fundId));
  const mismatch = passkeySignerRowMismatch(a.row, chainId);
  if (mismatch) throw signerMismatch(a.row, mismatch);
  const verified = await verifySigningAssertion({
    response: a.response,
    safeTxHash: a.safeTxHash,
    expectedOrigin: a.expectedOrigin,
    rpID: a.row.rpId ?? a.rpID ?? passkeyRowRpId(null, appDomain(), ""),
    credential: {
      id: a.row.credentialId,
      x: a.row.publicKeyX,
      y: a.row.publicKeyY,
      counter: a.row.counter,
      transports: a.row.transports,
    },
  });
  try {
    await prisma.fundPasskeySigner.updateMany({
      where: { id: a.row.id, fundId: a.row.fundId },
      data: {
        counter: verified.counter,
        backupEligible: verified.backupEligible,
        backupState: verified.backupState,
        lastUsedAt: new Date(),
      },
    });
  } catch (e) {
    console.warn("[safe] passkey ceremony bookkeeping failed", a.row.id, e);
  }
  return verified;
}

async function fundChainId(fundId: string): Promise<number> {
  const fund = await prisma.fund.findUnique({ where: { id: fundId }, select: { tokenChainId: true } });
  if (!fund) throw new SafeError("not_found", "Fund not found");
  return fund.tokenChainId;
}
