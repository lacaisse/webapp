// SPDX-License-Identifier: AGPL-3.0-or-later

// Who may withdraw (delete) an open proposal, and with what. Isomorphic: the
// server enforces it (proposals.ts withdrawProposal, admin-actions.ts) and the
// Safe page shows the button by the same rule.
//
// - The proposer may always withdraw their own proposal.
// - An owner of the Safe or a fund OWNER may withdraw someone else's
//   proposal only while nobody but the proposer has signed it. Once someone
//   else signed, a rejection (which needs the threshold) is the way to remove
//   it. The delete itself carries the same condition (`onlyProposerSigned`),
//   so a signature that arrives between the check and the delete wins.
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
  const othersSigned = a.signerUserIds.some((id) => id === null || id !== a.proposerId);
  if (othersSigned) return null;
  if (a.isSafeOwner) return "safe_owner";
  if (a.isFundOwner) return "fund_owner";
  return null;
}

/**
 * The same condition as a Prisma filter on the transaction, for the delete:
 * no signature by anyone else (a signature without a user counts as someone
 * else; without a known proposer, no signature at all).
 */
export function onlyProposerSigned(proposerId: string | null) {
  return proposerId === null
    ? { signatures: { none: {} } }
    : { signatures: { none: { OR: [{ userId: null }, { userId: { not: proposerId } }] } } };
}

export function withdrawNeedsStepUp(right: WithdrawRight): boolean {
  return right !== "proposer";
}
