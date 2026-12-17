// SPDX-License-Identifier: AGPL-3.0-or-later

// Who may withdraw (delete) an open proposal, and with what. Isomorphic: the
// server enforces it (proposals.ts withdrawProposal, admin-actions.ts) and the
// Safe page shows the button by the same rule.
//
// - The proposer may always withdraw their own proposal.
// - An owner of the Safe may withdraw any proposal.
// - A fund OWNER who is not an owner of the Safe may withdraw only while
//   nobody but the proposer has signed it.
// Everyone but the proposer confirms a recent sign-in (step-up) first.

export type WithdrawRight = "proposer" | "safe_owner" | "fund_owner";

export function withdrawRight(a: {
  userId: string;
  proposerId: string | null;
  isSafeOwner: boolean;
  isFundOwner: boolean;
  // The user behind each signature (null: signed outside La Caisse).
  signerUserIds: (string | null)[];
}): WithdrawRight | null {
  if (a.proposerId !== null && a.proposerId === a.userId) return "proposer";
  if (a.isSafeOwner) return "safe_owner";
  const othersSigned = a.signerUserIds.some((id) => id === null || id !== a.proposerId);
  if (a.isFundOwner && !othersSigned) return "fund_owner";
  return null;
}

export function withdrawNeedsStepUp(right: WithdrawRight): boolean {
  return right !== "proposer";
}
