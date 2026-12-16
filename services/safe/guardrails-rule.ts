// SPDX-License-Identifier: AGPL-3.0-or-later

// Pure part of services/safe/guardrails.ts (unit-tested).

export type SafeSignerShape = {
  id: string;
  name: string;
  threshold: number;
  // MEMBER (legacy server key) and PASSKEY owners belong to a person;
  // EXTERNAL owners sign in Safe{Wallet}. `replaced`: a PASSKEY owner whose
  // key was replaced (it still signs until its swap executes, but a lost
  // device is why keys get replaced, so it is not counted on).
  owners: { kind: "MEMBER" | "EXTERNAL" | "PASSKEY"; userId: string | null; replaced?: boolean }[];
};

/**
 * Safes that could no longer reach their threshold if `leavingUserId` lost
 * ADMIN access: reachable signers are the other team owners (server key or
 * passkey) whose user is still ADMIN+ (`adminUserIds`) plus every EXTERNAL
 * owner. A replaced passkey is never counted as reachable.
 */
export function blockingSafes(
  safes: SafeSignerShape[],
  leavingUserId: string,
  adminUserIds: Set<string>,
): { id: string; name: string }[] {
  return safes
    .filter((s) => {
      const reachable = s.owners.filter(
        (o) =>
          o.kind === "EXTERNAL" ||
          (!o.replaced &&
            o.userId !== null &&
            o.userId !== leavingUserId &&
            adminUserIds.has(o.userId)),
      ).length;
      return reachable < s.threshold;
    })
    .map(({ id, name }) => ({ id, name }));
}
