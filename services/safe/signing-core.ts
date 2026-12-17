// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Host-neutral signing core: used by the fund pages today and by the signing
// host later. Reads no host or fund header: the fund is the one the
// transaction's Safe belongs to, and both functions check for themselves that
// the user is an ADMIN (or OWNER) of that fund, the Safe is active, the
// transaction is PENDING and its stored fields decode to what the proposal
// says (TxCheck). The signing key is the caller's key the Safe lists as an
// owner (passkeyForSafe: the active one, else a replaced one that still owns
// the Safe), and the assertion must be made with exactly that credential.
// Signing proves possession of the key for this transaction only: it is
// never recorded as a re-authentication (no step-up proof is minted here).

import { getAddress } from "viem";

import { hasMinFundRole } from "@/services/auth/roles";
import type { FundSafeTxKind } from "@/services/db/generated/enums";
import { prisma } from "@/services/db/prisma";
import { toRoutableFundHost } from "@/services/fund/host";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { encodeWebAuthnSignature } from "@/services/safe/passkey-signature";
import { passkeyRowRpId } from "@/services/safe/passkey-rp";
import {
  checkPasskeySigner,
  passkeyForSafe,
  verifyPasskeySignerAssertion,
  type PasskeySignerRow,
} from "@/services/safe/passkey-signers";
import {
  requireMatchCurrent,
  requireNotLoneOwnerChange,
  signTransactionWithPasskey,
} from "@/services/safe/proposals";
import { requireSafeAddressNotDiffering } from "@/services/safe/address-seal";
import { PasskeyAssertionResponseSchema } from "@/services/safe/schemas";
import { SafeError, type Hex, type SafeTxSummary } from "@/services/safe/types";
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
};

type Loaded = SignableTx & { fundId: string; safeId: string; row: PasskeySignerRow };

function appDomain(): string {
  return process.env.APP_DOMAIN ?? "localhost";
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

async function load(a: { userId: string; transactionId: string; fundId?: string }): Promise<Loaded> {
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

  const row = await passkeyForSafe({ fundId, safeId: tx.safe.id, userId: a.userId });
  if (!row) throw new SafeError("passkey_missing", "None of your signing keys owns this Safe");
  const signer = await checkPasskeySigner(row, tx.safe.chainId);
  if (!signer.ok) {
    throw new SafeError("signer_mismatch", `Signing key ${row.id} failed validation (${signer.reason})`);
  }

  if (tx.signatures.some((s) => s.ownerAddress.toLowerCase() === row.address.toLowerCase())) {
    throw new SafeError("already_signed", "Already signed");
  }

  const routableHost = toRoutableFundHost(tx.safe.fund.domain, appDomain());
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
  };
}

/** Everything the browser needs to show, re-hash and sign one transaction. */
export async function prepareSigning(a: {
  userId: string;
  transactionId: string;
  fundId?: string;
}): Promise<SignableTx> {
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
}): Promise<{ executed: boolean; txHash: Hex | null }> {
  const parsed = PasskeyAssertionResponseSchema.safeParse(a.response);
  if (!parsed.success) throw new SafeError("invalid_signature", "Malformed passkey assertion");
  if (!a.expectedOrigin) throw new SafeError("invalid_state", "No expected origin");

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

  const res = await signTransactionWithPasskey({
    fundId: tx.fundId,
    transactionId: tx.transactionId,
    userId: a.userId,
    dynamicPart: encodeWebAuthnSignature(verified.signature),
  });
  return { executed: res.executed, txHash: res.txHash };
}

