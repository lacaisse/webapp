// SPDX-License-Identifier: AGPL-3.0-or-later

// Pure rules of the pair screens: what a row's stored error means for the
// reader, the state of one network's side of a paired change, and which button
// that side offers. No React here, so they are unit-tested.

import type { FundSafeTxStatus } from "@/services/db/generated/enums";
import { LONE_CHANGE_ERROR_PREFIX } from "@/services/safe/pair-scope";
import type { WithdrawRight } from "@/services/safe/withdraw-rule";

export { hasGnosisOnlyScope, isLoneOwnerChange } from "@/services/safe/pair-scope";

/** Errors the service stores on a row (errorMessage) that have a text of their own. */
export type RowErrorKind = "match_stale" | "chains_differ" | "change_one_chain" | "relayer_no_gas";

/**
 * Which of those a row's errorMessage is: the service writes the code as a
 * prefix (`match_stale: …`, proposals.ts).
 */
export function rowErrorKind(message: string | null | undefined): RowErrorKind | null {
  const m = message?.trim();
  if (!m) return null;
  if (m.startsWith("match_stale:")) return "match_stale";
  if (m.startsWith(LONE_CHANGE_ERROR_PREFIX)) return "change_one_chain";
  // Rows marked before the lone change had its own code.
  if (m.startsWith("chains_differ:")) return "chains_differ";
  if (m.startsWith("relayer_no_gas:")) return "relayer_no_gas";
  return null;
}

/** A stale match or a lone change can only be withdrawn or rejected, never approved. */
export function refusesApproval(kind: RowErrorKind | null): boolean {
  return kind === "match_stale" || kind === "chains_differ" || kind === "change_one_chain";
}

/** How the viewer approves; null when they can't. */
export type PairSigner = "passkey" | "server_key" | null;

export type SideState = "done" | "approved" | "open" | "executing" | "failed" | "replaced";

export function sideState(a: {
  status: FundSafeTxStatus;
  signedByMe: boolean;
  localSigned?: boolean;
  localExecuted?: boolean;
}): SideState {
  if (a.localExecuted || a.status === "EXECUTED") return "done";
  if (a.status === "SUPERSEDED") return "replaced";
  if (a.status === "EXECUTING") return "executing";
  if (a.status === "FAILED") return "failed";
  return a.localSigned || a.signedByMe ? "approved" : "open";
}

/**
 * The button of one side: approve with the passkey, approve with a server key
 * (the card's own side, in its dialog) or by a link to the other network's
 * card, or retry a failed execution. `ownBlocked`: this card's side may not be
 * signed or retried (mismatch, stale match, lone change). `noGas`: the side
 * has its signatures but the relayer could not pay; it is retried.
 */
export type SideAction = "approve" | "approve_server_key" | "approve_link" | "retry" | null;

export function sideAction(a: {
  state: SideState;
  canAct: boolean;
  signer: PairSigner;
  own: boolean; // the side of the card this sits on
  ownBlocked: boolean;
  noGas?: boolean;
}): SideAction {
  if (!a.canAct || (a.own && a.ownBlocked)) return null;
  if (a.state === "failed") return "retry";
  if (a.noGas && (a.state === "open" || a.state === "approved")) return "retry";
  if (a.state !== "open") return null;
  if (a.signer === "passkey") return "approve";
  if (a.signer === "server_key") return a.own ? "approve_server_key" : "approve_link";
  return null;
}

/**
 * A pair is withdrawn whole or not at all (proposals.ts withdrawPair): the
 * viewer's right when every side still open (PENDING / FAILED) allows it,
 * else null. Sides that ran or were replaced do not count; a side being sent
 * (EXECUTING) refuses the whole. The server decides again.
 */
export function wholePairWithdrawRight(
  sides: { status: FundSafeTxStatus | string; right: WithdrawRight | null }[],
): WithdrawRight | null {
  let first: WithdrawRight | null = null;
  let open = 0;
  for (const s of sides) {
    if (s.status === "EXECUTED" || s.status === "SUPERSEDED") continue;
    if (s.status !== "PENDING" && s.status !== "FAILED") return null;
    if (!s.right) return null;
    open++;
    first ??= s.right;
  }
  return open > 0 ? first : null;
}
