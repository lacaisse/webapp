// SPDX-License-Identifier: AGPL-3.0-or-later

// The browser's own decision before a signing ceremony, as a pure function so
// it can be tested on its own. The raw fields come from the server; the hash,
// the decoded calls and the check are recomputed here, and the challenge is
// built from the hash computed here, never from the one the server sent.

import { challengeForHash } from "@/services/safe/passkey-signature";
import type { Hex, SafeTxSummary } from "@/services/safe/types";
import {
  checkSafeTx,
  decodeSafeTx,
  type DecodedSafeTx,
  type RawSafeTx,
  type TxContext,
  type TxMismatch,
} from "@/services/safe/verify/types";

/** What the server hands over for signing (prepareSigning). */
export type PreparedTx = {
  transactionId: string;
  raw: RawSafeTx;
  safeTxHash: string;
  kind: string;
  // What the proposal says; null (unreadable) is refused.
  summary: SafeTxSummary | null;
  ctx: TxContext;
  // The Safe's threshold now (FundSafe.threshold, kept in step with the chain
  // by sync): shows "2 → 1" for an owner change. Absent from older answers.
  currentThreshold?: number | null;
};

/**
 * What the page showed the person before they opened the dialog. Every field
 * is optional: a dialog opened right after a proposal only knows the id and
 * the hash the proposal returned; the proposal's summary then comes from the
 * prepared answer.
 */
export type ShownTx = {
  transactionId: string;
  raw?: RawSafeTx | null;
  safeTxHash?: string | null;
  kind?: string | null;
  // The proposal's summary as the page showed it (preferred over the answer's).
  summary?: SafeTxSummary | null;
};

export type BlockReason =
  | "changed" // the server's answer is not the transaction the page showed
  | "invalid" // the raw fields cannot be decoded at all
  | "hash" // the hash computed here is not the hash the server sent
  | "check"; // the calls do not match the proposal (or are unknown)

export type SigningDecision =
  | { ok: true; decoded: DecodedSafeTx; hash: Hex; challenge: string }
  | { ok: false; reason: BlockReason; mismatch: TxMismatch | null; decoded: DecodedSafeTx | null };

const lower = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : s);

/** The fields that make up the hash, compared one by one (addresses and data in any case). */
export function sameRaw(a: RawSafeTx, b: RawSafeTx): boolean {
  return (
    a.chainId === b.chainId &&
    lower(a.safeAddress) === lower(b.safeAddress) &&
    lower(a.to) === lower(b.to) &&
    a.value === b.value &&
    lower(a.data) === lower(b.data) &&
    a.operation === b.operation &&
    a.nonce === b.nonce
  );
}

export function decideSigning(a: { prepared: PreparedTx; shown: ShownTx }): SigningDecision {
  const { prepared, shown } = a;
  const block = (
    reason: BlockReason,
    decoded: DecodedSafeTx | null = null,
    mismatch: TxMismatch | null = null,
  ): SigningDecision => ({ ok: false, reason, mismatch, decoded });

  // Decoded first so that even a refusal shows what the server sent.
  let decodedOrNull: DecodedSafeTx | null;
  try {
    decodedOrNull = decodeSafeTx(prepared.raw);
  } catch {
    decodedOrNull = null;
  }

  const changed =
    prepared.transactionId !== shown.transactionId ||
    (shown.raw && !sameRaw(shown.raw, prepared.raw)) ||
    (shown.safeTxHash && lower(shown.safeTxHash) !== lower(prepared.safeTxHash)) ||
    (shown.kind && shown.kind !== prepared.kind);
  if (changed) return block("changed", decodedOrNull);
  if (!decodedOrNull) return block("invalid");
  const decoded = decodedOrNull;
  if (lower(decoded.safeTxHash) !== lower(prepared.safeTxHash)) return block("hash", decoded, "hash");

  // Against what the page showed when it knew it, else against the proposal
  // as the server describes it: the full per-kind check runs either way.
  const summary = shown.summary ?? prepared.summary;
  if (!summary) return block("check", decoded, "kind");
  const check = checkSafeTx({
    raw: prepared.raw,
    safeTxHash: decoded.safeTxHash,
    kind: prepared.kind,
    summary,
    ctx: prepared.ctx,
  });
  if (!check.ok) return block("check", check.decoded ?? decoded, check.reason);

  return { ok: true, decoded, hash: decoded.safeTxHash, challenge: challengeForHash(decoded.safeTxHash) };
}
