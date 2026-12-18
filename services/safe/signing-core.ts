// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Host-neutral signing core: used by the fund pages and by the signing host
// (services/host/signing.ts). Reads no host or fund header: the fund is the one the
// transaction's Safe belongs to, and both functions check for themselves that
// the user is an ADMIN (or OWNER) of that fund, the Safe is active, the
// transaction is PENDING and its stored fields decode to what the proposal
// says (TxCheck). The signing key is the caller's key the Safe lists as an
// owner (passkeyForSafe: the active one, else a replaced one that still owns
// the Safe), and the assertion must be made with exactly that credential.
// Signing proves possession of the key for this transaction only: it is
// never recorded as a re-authentication (no step-up proof is minted here).
//
// Where: the caller names the origin it serves (`expectedOrigin`, from
// configuration, never from the request). While SIGNING_HOST is set, only
// the signing origin is accepted (else `signing_moved`, with the way there
// from services/host/signing.ts), for old keys too; a key whose rpID does
// not fit the place is refused with `signing_key_elsewhere`
// (passkey-rp.ts::signingKeyPlace).
//
// A Celo activation approval (the nonce-0 MATCH_OWNERS of an ACTIVATING Celo
// row, which load() refuses as not active) is signed on the signing host
// through activation.ts (prepareActivationSigningOnHost /
// approveActivationOnHost): membership, founder passkey, key place and the
// activation's own checks, with the same expected origin.
//
// The signing host's key page uses the registration functions at the end:
// they take the fund explicitly and check the membership themselves.

import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { getAddress } from "viem";

import { hasMinFundRole } from "@/services/auth/roles";
import type { FundSafeTxKind } from "@/services/db/generated/enums";
import { prisma } from "@/services/db/prisma";
import { getFundUrl, toRoutableFundHost } from "@/services/fund/host";
import { signingHost, signingOrigin, transactionSigningUrl } from "@/services/host/signing";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { encodeWebAuthnSignature } from "@/services/safe/passkey-signature";
import { passkeyRowRpId, signingKeyPlace } from "@/services/safe/passkey-rp";
import {
  beginSigningPasskeyRegistration,
  checkPasskeySigner,
  ensurePasskeySignerDeployed,
  findActivePasskeySigner,
  finishSigningPasskeyRegistration,
  passkeyForSafe,
  replacementQuorumRisks,
  verifyPasskeySignerAssertion,
  type PasskeySignerRow,
  type QuorumRisk,
} from "@/services/safe/passkey-signers";
import {
  requireMatchCurrent,
  requireNotLoneOwnerChange,
  signTransactionWithPasskey,
} from "@/services/safe/proposals";
import { requireSafeAddressNotDiffering } from "@/services/safe/address-seal";
import { appDomain, onSigningHost, requireKeyPlace } from "@/services/safe/key-place";
import { getPairs } from "@/services/safe/paired";
import {
  activationOfTransaction,
  approveActivationOnHost,
  prepareActivationSigningOnHost,
} from "@/services/safe/activation";
import { FinishPasskeyRegistrationSchema, PasskeyAssertionResponseSchema } from "@/services/safe/schemas";
import { SafeError, isSafeError, type Hex, type SafeTxSummary } from "@/services/safe/types";
import { checkSafeTx } from "@/services/safe/verify/check";
import { txContextFor } from "@/services/safe/verify/context";
import { checkNotPossible, EMPTY_TX_CONTEXT, kindNeedsContext } from "@/services/safe/verify/context-rule";
import type { RawSafeTx, TxContext } from "@/services/safe/verify/types";

export type SignableTx = {
  transactionId: string;
  raw: RawSafeTx;
  safeTxHash: Hex;
  kind: FundSafeTxKind;
  summary: SafeTxSummary; // what the proposal says, for the browser's own check
  ctx: TxContext;
  currentThreshold: number; // the Safe's threshold now (cached from chain by sync)
  key: SigningPasskeyHandle; // the handle's rpId comes from the row
  fundDomain: string;
  fundId: string;
  safeId: string;
  /** The way back: the Safe's page on the fund's own host, built from Fund.domain. */
  backUrl: string;
};

type Loaded = SignableTx & { row: PasskeySignerRow; pairId: string | null };

/**
 * The origin a signing-host caller passes as `expectedOrigin`, from
 * configuration; null while SIGNING_HOST is unset.
 */
export function signingHostOrigin(): string | null {
  return signingOrigin();
}

/** The Safe's page on the fund's own host (the way back from the signing host). */
export function fundSafeUrl(fundDomain: string, safeId: string): string {
  return `${getFundUrl(fundDomain)}/accounts/safes/${encodeURIComponent(safeId)}`;
}

/** The row's fields as a RawSafeTx; null when a field cannot be one. */
function rawOf(tx: {
  to: string;
  value: string;
  data: string;
  operation: number;
  nonce: number;
  safe: { chainId: number; address: string };
}): RawSafeTx | null {
  try {
    if (tx.operation !== 0 && tx.operation !== 1) return null;
    if (!/^0x([0-9a-fA-F]{2})*$/.test(tx.data)) return null;
    return {
      chainId: tx.safe.chainId,
      safeAddress: getAddress(tx.safe.address),
      to: getAddress(tx.to),
      value: tx.value,
      data: tx.data.toLowerCase() as Hex,
      operation: tx.operation,
      nonce: tx.nonce,
    };
  } catch {
    return null;
  }
}

async function load(a: {
  userId: string;
  transactionId: string;
  expectedOrigin: string;
  fundId?: string;
}): Promise<Loaded> {
  if (!a.expectedOrigin) throw new SafeError("invalid_state", "No expected origin");
  const tx = await prisma.fundSafeTransaction.findUnique({
    where: { id: a.transactionId },
    select: {
      id: true,
      kind: true,
      status: true,
      to: true,
      value: true,
      data: true,
      operation: true,
      nonce: true,
      safeTxHash: true,
      summary: true,
      conversionId: true,
      pairId: true,
      signatures: { select: { ownerAddress: true } },
      safe: {
        select: {
          id: true,
          fundId: true,
          chainId: true,
          address: true,
          status: true,
          archivedAt: true,
          threshold: true,
          saltNonce: true,
          setupOwners: true,
          setupThreshold: true,
          primarySafeId: true,
          addressSeal: true,
          fund: { select: { domain: true } },
        },
      },
    },
  });
  // `fundId`, when the caller knows one (a fund host), only narrows the scope.
  if (!tx || (a.fundId !== undefined && a.fundId !== tx.safe.fundId)) {
    throw new SafeError("not_found", "Transaction not found");
  }
  const fundId = tx.safe.fundId;

  // The caller must be staff of the fund the transaction belongs to, ADMIN or
  // above. Same answer as a missing transaction: ids of other funds stay opaque.
  const membership = await prisma.fundMember.findUnique({
    where: { userId_fundId: { userId: a.userId, fundId } },
    select: { role: true },
  });
  if (!membership || !hasMinFundRole(membership.role, "ADMIN")) {
    throw new SafeError("not_found", "Transaction not found");
  }

  if (tx.status !== "PENDING") throw new SafeError("invalid_state", "Transaction is not pending");
  if (tx.safe.status !== "ACTIVE" || tx.safe.archivedAt) {
    throw new SafeError("invalid_state", "Safe is not active");
  }
  requireSafeAddressNotDiffering(tx.safe);

  const raw = rawOf(tx);
  if (!raw) throw new SafeError("tx_mismatch", "Stored transaction fields are malformed");
  // Owner changes and rejections need no context (verify/context-rule.ts):
  // a token that cannot be read never holds them up.
  const ctx = kindNeedsContext(tx.kind)
    ? await txContextFor({ fundId, chainId: tx.safe.chainId, conversionId: tx.conversionId })
    : EMPTY_TX_CONTEXT;
  const check = checkSafeTx({
    raw,
    safeTxHash: tx.safeTxHash as Hex,
    kind: tx.kind,
    summary: tx.summary as unknown as SafeTxSummary,
    ctx,
  });
  if (checkNotPossible(check, { raw, summary: tx.summary, ctx })) {
    throw new SafeError("relayer_failed", "A token of this transaction could not be read now; try again later");
  }
  if (!check.ok) {
    throw new SafeError("tx_mismatch", `Transaction ${tx.id} does not match its proposal (${check.reason})`);
  }
  // What signTransactionWithPasskey refuses after the ceremony, refused
  // before it: a match Gnosis has moved past, a lone change on a paired account.
  await requireMatchCurrent(fundId, tx);
  await requireNotLoneOwnerChange(fundId, tx);

  const routableHost = toRoutableFundHost(tx.safe.fund.domain, appDomain());
  const row = await passkeyForSafe({ fundId, safeId: tx.safe.id, userId: a.userId });
  if (!row) throw new SafeError("passkey_missing", "None of your signing keys owns this Safe");
  requireKeyPlace(row.rpId, routableHost, a.expectedOrigin);
  const signer = await checkPasskeySigner(row, tx.safe.chainId);
  if (!signer.ok) {
    throw new SafeError("signer_mismatch", `Signing key ${row.id} failed validation (${signer.reason})`);
  }

  if (tx.signatures.some((s) => s.ownerAddress.toLowerCase() === row.address.toLowerCase())) {
    throw new SafeError("already_signed", "Already signed");
  }

  return {
    fundId,
    safeId: tx.safe.id,
    row,
    transactionId: tx.id,
    raw,
    safeTxHash: tx.safeTxHash as Hex,
    kind: tx.kind,
    summary: tx.summary as unknown as SafeTxSummary,
    ctx,
    currentThreshold: tx.safe.threshold,
    key: {
      credentialId: row.credentialId,
      transports: row.transports ? row.transports.split(",").filter(Boolean) : [],
      address: row.address,
      // Rows from before rpId was recorded: what registration used then
      // (APP_DOMAIN, or in dev the fund's own host).
      rpId: passkeyRowRpId(row.rpId, appDomain(), routableHost),
    },
    fundDomain: tx.safe.fund.domain,
    backUrl: fundSafeUrl(tx.safe.fund.domain, tx.safe.id),
    pairId: tx.pairId ?? null,
  };
}

/** The other network's side of a pair, still to be signed by the same person on the signing host. */
export type NextPairSide = { url: string; chainId: number };

/**
 * After a side of a pair was signed on the signing host: another side of the
 * same pair that is still PENDING and that this user may sign now with their
 * passkey, as a same-origin link. Decided by load() itself (membership, Safe
 * active, the user's own passkey owner, key place, already signed, the
 * transaction's check), so a side someone could not sign is never named.
 * Null on a fund host, for a single transaction, or when nothing is left.
 */
async function nextPairSide(a: {
  userId: string;
  fundId: string;
  transactionId: string;
  pairId: string | null;
  expectedOrigin: string;
}): Promise<NextPairSide | null> {
  if (!a.pairId || !onSigningHost(a.expectedOrigin)) return null;
  const sides = (await getPairs(a.fundId, [a.pairId], a.userId)).get(a.pairId) ?? [];
  for (const side of sides) {
    if (side.transactionId === a.transactionId || side.status !== "PENDING" || side.iSigned) continue;
    try {
      await load({ userId: a.userId, transactionId: side.transactionId, expectedOrigin: a.expectedOrigin, fundId: a.fundId });
    } catch {
      continue;
    }
    const url = transactionSigningUrl(side.transactionId);
    if (url) return { url, chainId: side.chainId };
  }
  return null;
}

/**
 * Everything the browser needs to show, re-hash and sign one transaction.
 * `expectedOrigin` is the origin the caller serves (fundExpectedOrigin on a
 * fund host, signingHostOrigin() on the signing host); `fundId` only narrows
 * the scope when the caller has one.
 */
export async function prepareSigning(a: {
  userId: string;
  transactionId: string;
  expectedOrigin: string;
  fundId?: string;
}): Promise<SignableTx> {
  // A Celo activation approval (signing host only): its own checks, same rules.
  if (onSigningHost(a.expectedOrigin) && (await activationOfTransaction(a.transactionId))) {
    return prepareActivationSigningOnHost(a);
  }
  const t = await load(a);
  return {
    transactionId: t.transactionId,
    raw: t.raw,
    safeTxHash: t.safeTxHash,
    kind: t.kind,
    summary: t.summary,
    ctx: t.ctx,
    currentThreshold: t.currentThreshold,
    key: t.key,
    fundDomain: t.fundDomain,
    fundId: t.fundId,
    safeId: t.safeId,
    backUrl: t.backUrl,
  };
}

/**
 * Verify the browser's assertion over the transaction's hash with the key
 * prepareSigning named, then store the signature (and execute when it
 * completes the threshold). `expectedOrigin` is decided by the caller from
 * the host it serves, never from the request's Origin header.
 */
export async function submitSignature(a: {
  userId: string;
  transactionId: string;
  response: unknown;
  expectedOrigin: string;
  fundId?: string;
}): Promise<SubmitResult> {
  const parsed = PasskeyAssertionResponseSchema.safeParse(a.response);
  if (!parsed.success) throw new SafeError("invalid_signature", "Malformed passkey assertion");

  if (onSigningHost(a.expectedOrigin) && (await activationOfTransaction(a.transactionId))) {
    const res = await approveActivationOnHost({
      userId: a.userId,
      transactionId: a.transactionId,
      response: parsed.data as unknown as AuthenticationResponseJSON,
      expectedOrigin: a.expectedOrigin,
    });
    // Enough approvals deployed it (or it is being sent): as from the panel.
    const executed = res.deploy?.outcome === "active" || res.deploy?.outcome === "deploying";
    // The approval is stored but the deployment it started failed: say so
    // (the panel behind backUrl has "Try again").
    const notSent: NotSent | null =
      res.deploy?.outcome === "failed" ? { reason: notSentReason(res.deploy.code), activation: true } : null;
    return { executed, txHash: null, backUrl: res.backUrl, next: null, notSent };
  }

  const tx = await load(a);
  if (parsed.data.id !== tx.row.credentialId || parsed.data.rawId !== tx.row.credentialId) {
    throw new SafeError("invalid_signature", "The assertion was made with another key");
  }

  const verified = await verifyPasskeySignerAssertion({
    row: tx.row,
    safeTxHash: tx.safeTxHash,
    response: parsed.data,
    expectedOrigin: a.expectedOrigin,
    rpID: tx.key.rpId,
    chainId: tx.raw.chainId,
  });

  let res: { executed: boolean; txHash: Hex | null };
  let notSent: NotSent | null = null;
  try {
    res = await signTransactionWithPasskey({
      fundId: tx.fundId,
      transactionId: tx.transactionId,
      userId: a.userId,
      dynamicPart: encodeWebAuthnSignature(verified.signature),
    });
  } catch (e) {
    // On the signing host only: the signature may be stored and only the
    // sending after it failed (no gas, the relayer). Then this is a stored
    // signature, not an error. Every refusal before the store stays an error,
    // and the fund pages answer as before.
    if (!onSigningHost(a.expectedOrigin) || !(await signatureStored(tx.transactionId, tx.row))) throw e;
    res = { executed: false, txHash: null };
    notSent = { reason: notSentReason(isSafeError(e) ? e.code : null), activation: false };
  }
  // A pair: the other network's side, when this person can sign it too.
  const next = await nextPairSide({
    userId: a.userId,
    fundId: tx.fundId,
    transactionId: tx.transactionId,
    pairId: tx.pairId,
    expectedOrigin: a.expectedOrigin,
  }).catch(() => null);
  return { executed: res.executed, txHash: res.txHash, backUrl: tx.backUrl, next, notSent };
}

/**
 * Signed but not sent: `reason` "no_gas" when the relayer lacks the network's
 * coin, else "failed"; `activation` for a Celo activation's deployment.
 */
export type NotSent = { reason: "no_gas" | "failed"; activation: boolean };

export type SubmitResult = {
  executed: boolean;
  txHash: Hex | null;
  backUrl: string;
  next: NextPairSide | null;
  notSent?: NotSent | null;
};

function notSentReason(code: string | null | undefined): NotSent["reason"] {
  return code === "relayer_no_gas" ? "no_gas" : "failed";
}

/** This key's signature on the transaction is in the database (load() found none before). */
async function signatureStored(transactionId: string, row: PasskeySignerRow): Promise<boolean> {
  try {
    const found = await prisma.fundSafeSignature.findFirst({
      where: { transactionId, passkeyId: row.id, ownerAddress: { equals: row.address, mode: "insensitive" } },
      select: { id: true },
    });
    return found !== null;
  } catch {
    return false;
  }
}


// ---------------------------------------------------------------------------
// Signing key registration on the signing host (`/key/<fundId>`)
// ---------------------------------------------------------------------------

export type SigningKeyView = {
  id: string;
  address: string;
  rpId: string; // what it is verified against (the row's, else the old default)
  usableHere: boolean; // false: the signing host cannot use it, it needs replacing
  deployed: boolean;
  createdAt: string; // ISO
};

export type KeyRegistrationContext = {
  fundId: string;
  fundName: string;
  fundDomain: string;
  chainId: number;
  /** The rpID a key registered now gets: the signing host. */
  rpId: string;
  /** The caller's active key for this fund, if any (then only a replacement is possible). */
  activeKey: SigningKeyView | null;
  /** The fund's Safe list on its own host (the way back). */
  backUrl: string;
};

/** The fund, if the user is its ADMIN or OWNER; the same answer as a missing fund otherwise. */
async function requireFundAdmin(userId: string, fundId: string) {
  const fund = await prisma.fund.findUnique({
    where: { id: fundId },
    select: { id: true, name: true, domain: true, tokenChainId: true },
  });
  if (!fund) throw new SafeError("not_found", "Fund not found");
  const membership = await prisma.fundMember.findUnique({
    where: { userId_fundId: { userId, fundId } },
    select: { role: true },
  });
  if (!membership || !hasMinFundRole(membership.role, "ADMIN")) {
    throw new SafeError("not_found", "Fund not found");
  }
  return fund;
}

/** Registration happens only on the signing host, and only while it is set. */
function requireSigningHost(): { host: string; origin: string } {
  const host = signingHost();
  const origin = signingOrigin();
  if (!host || !origin) throw new SafeError("invalid_state", "The signing host is not configured");
  return { host, origin };
}

/** What the key page shows before it starts: the fund, the key a new one would replace. */
export async function keyRegistrationContext(a: { userId: string; fundId: string }): Promise<KeyRegistrationContext> {
  const { host } = requireSigningHost();
  const fund = await requireFundAdmin(a.userId, a.fundId);
  const active = await findActivePasskeySigner(fund.id, a.userId);
  const fundHost = toRoutableFundHost(fund.domain, appDomain());
  return {
    fundId: fund.id,
    fundName: fund.name,
    fundDomain: fund.domain,
    chainId: fund.tokenChainId,
    rpId: host,
    activeKey: active
      ? {
          id: active.id,
          address: active.address,
          rpId: passkeyRowRpId(active.rpId, appDomain(), fundHost),
          usableHere:
            signingKeyPlace({
              rowRpId: active.rpId,
              appDomain: appDomain(),
              fundHost,
              signingHost: host,
              onSigningHost: true,
            }) === "ok",
          deployed: active.deployedAt !== null,
          createdAt: active.createdAt.toISOString(),
        }
      : null,
    backUrl: `${getFundUrl(fund.domain)}/accounts`,
  };
}

/**
 * Start registering (or replacing) the user's signing key for `fundId` on the
 * signing host: rpID = the signing host. The caller (a server action) asks
 * for step-up first. Replacing while a Safe would drop below its threshold
 * needs `acknowledgeQuorum` (else `replace_below_quorum`, see
 * keyReplacementRisks).
 */
export async function startKeyRegistration(a: {
  userId: string;
  fundId: string;
  replace: boolean;
  acknowledgeQuorum?: boolean;
}): Promise<Awaited<ReturnType<typeof beginSigningPasskeyRegistration>>> {
  const { host } = requireSigningHost();
  const fund = await requireFundAdmin(a.userId, a.fundId);
  const user = await prisma.user.findUnique({ where: { id: a.userId }, select: { id: true, email: true } });
  if (!user) throw new SafeError("not_found", "Fund not found");
  return beginSigningPasskeyRegistration({
    fund: { id: fund.id, name: fund.name },
    user,
    rpID: host,
    replace: a.replace,
    acknowledgeQuorum: a.acknowledgeQuorum === true,
  });
}

/** Verify the attestation against the signing origin and store the key (then deploy its signer). */
export async function finishKeyRegistration(a: {
  userId: string;
  fundId: string;
  challengeId: string;
  response: unknown;
}): Promise<{ address: string; deployed: boolean; backupEligible: boolean; backupState: boolean; deployError: string | null }> {
  const { host, origin } = requireSigningHost();
  const fund = await requireFundAdmin(a.userId, a.fundId);
  const parsed = FinishPasskeyRegistrationSchema.safeParse({ challengeId: a.challengeId, response: a.response });
  if (!parsed.success) throw new SafeError("invalid_signature", "Malformed registration response");
  const res = await finishSigningPasskeyRegistration({
    fundId: fund.id,
    userId: a.userId,
    chainId: fund.tokenChainId,
    challengeId: parsed.data.challengeId,
    response: parsed.data.response,
    expectedOrigin: origin,
    rpID: host,
  });
  return {
    address: res.row.address,
    deployed: res.deployed,
    backupEligible: res.row.backupEligible,
    backupState: res.row.backupState,
    deployError: res.deployError,
  };
}

/** The Safes a replacement of the user's key for `fundId` would leave below their threshold. */
export async function keyReplacementRisks(a: { userId: string; fundId: string }): Promise<QuorumRisk[]> {
  const fund = await requireFundAdmin(a.userId, a.fundId);
  return replacementQuorumRisks({ fundId: fund.id, userId: a.userId });
}

/** Deploy (or re-check) the signer contract of the user's active key for `fundId` (after a failed deployment). */
export async function deployKeySigner(a: { userId: string; fundId: string }): Promise<{ address: string }> {
  requireSigningHost();
  const fund = await requireFundAdmin(a.userId, a.fundId);
  const row = await findActivePasskeySigner(fund.id, a.userId);
  if (!row) throw new SafeError("passkey_missing", "No signing key for this fund");
  const deployed = await ensurePasskeySignerDeployed(row, fund.tokenChainId);
  return { address: deployed.address };
}
