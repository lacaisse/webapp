// SPDX-License-Identifier: AGPL-3.0-or-later

// Pure rules for activating a Gnosis Safe on Celo: who founded it, who can
// still approve, what the panel shows, and the owner changes that bring the
// founding set up to today's set. No env, no fetch, no server-only: the
// client imports it too (tests: activation-rule.test.ts).

import { getAddress, zeroAddress, type Address, type Hex } from "viem";

import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import {
  SENTINEL_OWNERS,
  addOwnerWithThresholdData,
  changeThresholdData,
  removeOwnerData,
  swapOwnerData,
  type SafeCall,
} from "@/services/safe/safe-tx";
import { SafeError, type SafeTxSummary } from "@/services/safe/types";
import type { RawSafeTx } from "@/services/safe/verify/types";

export type OwnerSet = { owners: Address[]; threshold: number };

// The founding search tries every prefix with every threshold (210 CREATE2
// computations at 20 rows).
const MAX_FOUNDING_ROWS = 20;

const lc = (a: string) => a.toLowerCase();

function compareAddresses(x: string, y: string): number {
  return lc(x) < lc(y) ? -1 : lc(x) > lc(y) ? 1 : 0;
}

/** Same signers and threshold; order and case ignored. */
export function sameOwnerSet(a: OwnerSet, b: OwnerSet): boolean {
  if (a.threshold !== b.threshold || a.owners.length !== b.owners.length) return false;
  const left = [...a.owners].sort(compareAddresses);
  const right = [...b.owners].sort(compareAddresses);
  return left.every((owner, i) => lc(owner) === lc(right[i]));
}

/**
 * The owners and threshold the Safe at `address` was created with, searched
 * among the oldest owner rows (removed ones included). `predict` receives the
 * owners ascending and checksummed and returns the CREATE2 address. Null when
 * nothing gives `address`, or there are too many rows to search.
 */
export function findFoundingSet(a: {
  rows: { address: string; addedAt: Date }[];
  address: Address;
  predict: (s: OwnerSet) => Address;
}): OwnerSet | null {
  if (a.rows.length > MAX_FOUNDING_ROWS) return null;
  const sorted = [...a.rows].sort(
    (x, y) => x.addedAt.getTime() - y.addedAt.getTime() || compareAddresses(x.address, y.address),
  );
  // A signer removed and added again may have two rows; it counts once.
  const candidates = [...new Set(sorted.map((row) => getAddress(row.address)))];
  for (let k = 1; k <= candidates.length; k++) {
    const owners = candidates.slice(0, k).sort(compareAddresses);
    for (let threshold = 1; threshold <= k; threshold++) {
      if (lc(a.predict({ owners: [...owners], threshold })) === lc(a.address)) {
        return { owners, threshold };
      }
    }
  }
  return null;
}

// What Safe 1.4.1 itself would refuse, so a bad input fails here and not on chain.
function checkedOwners(safe: Address, set: OwnerSet): Address[] {
  const owners = set.owners.map((o) => getAddress(o));
  const forbidden = [zeroAddress, SENTINEL_OWNERS, safe].map(lc);
  if (owners.some((o) => forbidden.includes(lc(o)))) {
    throw new SafeError("invalid_state", "This address cannot be a signer of the Safe");
  }
  if (new Set(owners).size !== owners.length) {
    throw new SafeError("invalid_state", "A signer is listed twice");
  }
  if (!Number.isInteger(set.threshold) || set.threshold < 1 || set.threshold > owners.length) {
    throw new SafeError("invalid_state", "Invalid threshold");
  }
  return owners;
}

/**
 * The calls on `safe` that turn `from` into `to`, to be run in order in one
 * batch. `from.owners` must be in getOwners() order; the order of `to.owners`
 * does not matter. Empty when the two sets are equal.
 */
export function ownerTransitionCalls(a: { safe: Address; from: OwnerSet; to: OwnerSet }): SafeCall[] {
  const safe = getAddress(a.safe);
  // Local copy of the on-chain linked list, kept in step with every call: the
  // previous-owner argument of the next call depends on it.
  const list = checkedOwners(safe, a.from);
  const target = checkedOwners(safe, a.to);
  const removed = list.filter((o) => !target.includes(o)).sort(compareAddresses);
  const added = target.filter((o) => !list.includes(o)).sort(compareAddresses);

  const calls: SafeCall[] = [];
  const call = (data: Hex) => calls.push({ to: safe, value: BigInt(0), data });
  let threshold = a.from.threshold;

  const swaps = Math.min(removed.length, added.length);
  for (let i = 0; i < swaps; i++) {
    call(swapOwnerData(list, removed[i], added[i]));
    list[list.indexOf(removed[i])] = added[i];
  }
  for (const owner of added.slice(swaps)) {
    call(addOwnerWithThresholdData(owner, BigInt(threshold)));
    list.unshift(owner); // a new owner goes to the head
  }
  for (const owner of removed.slice(swaps)) {
    threshold = Math.min(threshold, list.length - 1);
    call(removeOwnerData(list, owner, BigInt(threshold)));
    list.splice(list.indexOf(owner), 1);
  }
  if (threshold !== a.to.threshold) call(changeThresholdData(BigInt(a.to.threshold)));
  return calls;
}

/** Where a founding signer stands. The last four cannot approve. */
export type FounderState =
  | "approved"
  | "ready"
  | "check"
  | "lost"
  | "left_team"
  | "key_deleted"
  | "external";

export function founderState(a: {
  approved: boolean;
  kind: "PASSKEY" | "MEMBER" | "EXTERNAL";
  isAdmin: boolean;
  replaced: boolean;
  lost: boolean;
  keyPresent: boolean;
}): FounderState {
  // A stored approval still counts whatever happened to the signer since.
  if (a.approved) return "approved";
  if (a.kind === "EXTERNAL") return "external";
  // A key that is gone is named before "left the team": adding the person
  // back would not bring it back.
  if (a.kind === "MEMBER" && !a.keyPresent) return "key_deleted";
  if (a.kind === "PASSKEY" && a.lost) return "lost";
  if (!a.isAdmin) return "left_team";
  if (a.kind === "PASSKEY" && a.replaced) return "check";
  return "ready";
}

export type ActivationPhase =
  | "ready"
  | "collecting"
  | "stale"
  | "blocked"
  | "deploying"
  | "failed"
  | "no_gas"
  | "active";

export type ActivationView = {
  phase: ActivationPhase;
  safeId: string;
  celoSafeId: string | null;
  oneClick: boolean; // signers never changed
  founders: { address: Address; label: string; state: FounderState; isMe: boolean }[];
  foundingThreshold: number;
  approvals: number;
  today: { address: Address; label: string; missingOnCelo: boolean }[];
  threshold: number;
  blockReason:
    | "founders"
    | "founding_unknown"
    | "owners_missing"
    | "config"
    | "owner_change_open"
    | "limit"
    | "taken" // the founding signers already used the address on Celo: never trusted
    | null;
  // What the viewer can do now.
  sign:
    | {
        mode: "passkey";
        // What the shared signing dialog re-hashes and checks (MATCH_OWNERS).
        transactionId: string;
        raw: RawSafeTx;
        safeTxHash: Hex;
        summary: SafeTxSummary | null;
        passkeyId: string;
        handle: SigningPasskeyHandle;
        replaced: boolean;
      }
    | { mode: "server_key" }
    | null;
  error: string | null;
};

/**
 * `status` is the Celo row's (null: no row yet); `states` and `threshold` are
 * the founding signers' and the founding threshold. Too few founders who can
 * approve blocks, except in one click, which needs no approval.
 */
export function activationPhase(a: {
  status: "ACTIVATING" | "DEPLOYING" | "ACTIVE" | null;
  states: FounderState[];
  threshold: number;
  oneClick: boolean;
  stale: boolean;
  blocked: boolean;
  noGas: boolean;
  error: boolean;
}): ActivationPhase {
  if (a.status === "ACTIVE") return "active";
  if (a.status === "DEPLOYING") return "deploying";
  const able = a.states.filter((s) => s === "approved" || s === "ready" || s === "check").length;
  if (a.blocked || (!a.oneClick && able < a.threshold)) return "blocked";
  if (a.stale) return "stale";
  if (a.noGas) return "no_gas";
  if (a.error) return "failed";
  // One click waits for nobody: a row left by an interrupted start is simply
  // ready to be started again.
  if (a.status === "ACTIVATING" && !a.oneClick) return "collecting";
  return "ready";
}
