// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";

import type { SafeSignerCandidate } from "@/services/safe/action-types";
import type { QuorumRisk } from "@/services/safe/passkey-signers";
import { externalPersonId, type RuleOwner } from "@/services/safe/owner-rules";
import { ADDRESS, type ExternalOwnerHolder } from "@/services/safe/schemas";

// Pure logic behind the Safe forms: who holds an external wallet, what the
// review step lists, the warnings before a key replacement and a conversion.

/** The holder choice "someone else": a typed name instead of a team member. */
export const OTHER_HOLDER = "__other";

export type HolderDraft = {
  choice: string; // "" (not chosen) | a team member's userId | OTHER_HOLDER
  name: string; // used with OTHER_HOLDER
  acknowledged: boolean;
};

export const EMPTY_HOLDER: HolderDraft = { choice: "", name: "", acknowledged: false };

export function holderOf(draft: HolderDraft): ExternalOwnerHolder | undefined {
  if (draft.choice === "") return undefined;
  if (draft.choice !== OTHER_HOLDER) return { userId: draft.choice };
  const name = draft.name.trim();
  return name ? { name } : undefined;
}

/** The person behind a drafted external owner, as the owner rules count them. */
export function draftPersonId(draft: HolderDraft): string | null {
  const holder = holderOf(draft);
  if (!holder) return null;
  return "userId" in holder
    ? externalPersonId({ holderUserId: holder.userId })
    : externalPersonId({ holderName: holder.name });
}

/** The checksummed form of a typed address, or null while it is not a valid one. */
export function checksummed(address: string): string | null {
  const parsed = ADDRESS.safeParse(address);
  return parsed.success ? getAddress(parsed.data) : null;
}

export type CandidateProblem = "missing" | "notDeployed" | "address" | "verifiers" | "code";

/** Why a team member cannot own a new Safe (null = they can). */
export function candidateProblem(candidate: SafeSignerCandidate | undefined): CandidateProblem | null {
  const key = candidate?.key;
  if (!key) return "missing";
  if (!key.check.ok) return key.check.reason;
  return key.check.deployed ? null : "notDeployed";
}

export type ReviewRow =
  | { kind: "team"; id: string; name: string; address: string; registeredAt: string }
  | { kind: "external"; id: string; holder: string; label: string; address: string };

export function reviewRows(a: {
  memberUserIds: string[];
  candidates: SafeSignerCandidate[];
  externals: { address: string; label: string; holder: ExternalOwnerHolder }[];
  memberName: (userId: string) => string;
}): ReviewRow[] {
  const team = a.memberUserIds.flatMap((userId): ReviewRow[] => {
    const key = a.candidates.find((c) => c.userId === userId)?.key;
    if (!key) return [];
    return [{ kind: "team", id: userId, name: a.memberName(userId), address: key.address, registeredAt: key.registeredAt }];
  });
  const external = a.externals.map(
    (e): ReviewRow => ({
      kind: "external",
      id: e.address,
      holder: "userId" in e.holder ? a.memberName(e.holder.userId) : e.holder.name,
      label: e.label,
      address: checksummed(e.address) ?? e.address,
    }),
  );
  return [...team, ...external];
}

/** True when every owner belongs to a different person ("2 of 3 people"). */
export function ownersAreDistinctPeople(owners: RuleOwner[]): boolean {
  const known = owners.flatMap((o) => (o.personId === null ? [] : [o.personId]));
  return new Set(known).size === known.length;
}

/**
 * A replacement that leaves Safes short needs an explicit confirmation.
 * `risks` null = still being read.
 */
export function canReplaceKey(risks: QuorumRisk[] | null, confirmed: boolean): boolean {
  if (risks === null) return false;
  return risks.length === 0 || confirmed;
}

/**
 * The minimum received as a share of the market value, in percent with one
 * decimal, rounded down (null when there is no market value). Raw units.
 */
export function percentOfMarket(minOut: string, marketOut: string): string | null {
  const market = BigInt(marketOut);
  if (market <= BigInt(0)) return null;
  const permille = (BigInt(minOut) * BigInt(1000)) / market;
  return `${permille / BigInt(10)}.${permille % BigInt(10)}`;
}
