// SPDX-License-Identifier: AGPL-3.0-or-later

// Which TxContext a transaction's check needs, and when a failed check is
// not a verdict. Isomorphic: the server paths (proposals, signing, sync) and
// the Safe page all use this one rule.
//
// - Owner changes and rejections read nothing from the context: they never
//   load it, so a token the context cannot read does not hold them up.
//   Every other kind, including a kind added later, gets the full context.
// - A token whose decimals could not be read for a transport reason (RPC
//   down) is listed in `ctx.unreadable`. A check that fails while the
//   transaction involves such a token says nothing about the transaction:
//   it is "could not be checked now", never a recorded mismatch.

import type { Address } from "@/services/safe/types";

import type { RawSafeTx, TxCheck, TxContext } from "./types";

const NO_CONTEXT_KINDS: ReadonlySet<string> = new Set([
  "REJECTION",
  "ADD_OWNER",
  "REMOVE_OWNER",
  "SWAP_OWNER",
  "CHANGE_THRESHOLD",
  // The Celo activation's update and "match Celo to Gnosis": owner calls
  // only; its rule (check.ts matchOwners) reads no token or order.
  "MATCH_OWNERS",
]);

export const EMPTY_TX_CONTEXT: TxContext = { tokens: [], orders: [] };

/** False only for the kinds whose check never reads the context. */
export function kindNeedsContext(kind: string): boolean {
  return !NO_CONTEXT_KINDS.has(kind);
}

/**
 * True when the transaction involves a token the context could not read now:
 * the summary names its key, or its address appears as a call target or in
 * the calldata (an ERC-20 call, a batch's inner call, an approval).
 */
export function touchesUnreadableToken(a: {
  raw: Pick<RawSafeTx, "to" | "data"> | null;
  summary: unknown;
  ctx: TxContext;
}): boolean {
  const unreadable = a.ctx.unreadable ?? [];
  if (unreadable.length === 0) return false;
  const summaryToken = tokenKeyOf(a.summary);
  const to = a.raw?.to?.toLowerCase() ?? "";
  const data = a.raw?.data?.toLowerCase() ?? "";
  return unreadable.some((u) => {
    if (summaryToken !== null && summaryToken === u.key) return true;
    const addr = u.address.toLowerCase();
    return to === addr || data.includes(addr.slice(2));
  });
}

/** A failed check caused by an unreadable token, not by the transaction. */
export function checkNotPossible(
  check: TxCheck,
  a: { raw: Pick<RawSafeTx, "to" | "data"> | null; summary: unknown; ctx: TxContext },
): boolean {
  return !check.ok && touchesUnreadableToken(a);
}

function tokenKeyOf(summary: unknown): string | null {
  if (!summary || typeof summary !== "object") return null;
  const s = summary as { kind?: unknown; token?: unknown };
  if (s.kind !== "TOKEN_TRANSFER") return null;
  // Rows from before multi-token transfers name no token: the fund token.
  return typeof s.token === "string" ? s.token : "fund";
}

export type UnreadableToken = { key: string; address: Address };
