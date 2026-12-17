// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the setup an older Safe was created with, searched among its
// owner rows. Used by the Celo activation (activation.ts), which needs the
// founding owners and threshold to deploy the same address on Celo. A hit is
// a CREATE2 preimage of the address, so it is proof of the setup; it is NOT
// proof that the address is the Safe La Caisse deployed or an owner
// confirmed: that is the server's seal (address-seal.ts).

import { getAddress, hexToBytes } from "viem";
import { safeAddressDeriver, safeAddressFor, sortSafeOwners } from "@/services/safe/safe-address";
import type { Address } from "@/services/safe/types";

// Bounds of the search.
export const SETUP_SEARCH_MAX_CANDIDATES = 12;
export const SETUP_SEARCH_MAX_TRIES = 30_000;

// A miss is searched again by every activation view of that Safe (a hit is
// stored on the row by activation.ts::resolveFounding, a miss is not). The
// answer depends only on the inputs, so the last misses are kept in memory,
// keyed by all of them: a new owner row, salt or address is a new key.
const MISSES = new Map<string, true>();
const MAX_MISSES = 256;

function missKey(chainId: number, address: string, salt: bigint, candidates: readonly Address[], likely: readonly Address[]): string {
  const lc = (xs: readonly string[]) => xs.map((x) => x.toLowerCase()).join(",");
  return `${chainId}|${address.toLowerCase()}|${salt}|${lc(candidates)}|${lc(likely)}`;
}

function rememberMiss(key: string): null {
  if (MISSES.size >= MAX_MISSES) MISSES.delete(MISSES.keys().next().value!);
  MISSES.set(key, true);
  return null;
}

/** Test hook: forget the remembered misses. */
export function forgetSetupSearchMisses(): void {
  MISSES.clear();
}

/**
 * Subsets of the candidate owners (the Safe's owner rows, removed ones
 * included) with every threshold, `likely` (the owners present at creation)
 * first, then larger sets first. Null when nothing matches within the bounds.
 */
export function findSafeSetup(a: {
  chainId: number;
  address: string;
  saltNonce: string | bigint;
  candidates: readonly string[];
  likely?: readonly string[];
}): { owners: Address[]; threshold: number } | null {
  let candidates: Address[];
  let salt: bigint;
  try {
    candidates = [...new Set(a.candidates.map((c) => getAddress(c)))];
    salt = BigInt(a.saltNonce);
  } catch {
    return null;
  }
  if (candidates.length === 0 || candidates.length > SETUP_SEARCH_MAX_CANDIDATES) return null;
  const target = a.address.toLowerCase();
  const likely = [...new Set((a.likely ?? []).map((c) => getAddress(c)))].filter((c) => candidates.includes(c));
  // The order of the inputs is part of the key: it sets the order of tries.
  const key = missKey(a.chainId, target, salt, candidates, likely);
  if (MISSES.has(key)) return null;
  // Everything that is the same for every try is computed once: the chain's
  // contracts and code hash (in the deriver), each owner's bytes and its place
  // in the deployment order. The order of tries and the bounds are unchanged.
  const derive = safeAddressDeriver({ chainId: a.chainId, saltNonce: salt });
  const bytes = new Map<Address, Uint8Array>();
  const rank = new Map<Address, number>();
  sortSafeOwners(candidates).forEach((c, i) => {
    bytes.set(c, hexToBytes(c));
    rank.set(c, i);
  });
  let tries = 0;
  const attempt = (owners: Address[]): { owners: Address[]; threshold: number } | null => {
    // sortSafeOwners' order, from the ranks.
    const sorted = [...owners].sort((x, y) => rank.get(x)! - rank.get(y)!);
    const sortedBytes = sorted.map((o) => bytes.get(o)!);
    for (let t = 1; t <= owners.length && tries < SETUP_SEARCH_MAX_TRIES; t++) {
      tries++;
      if (derive(sortedBytes, t) !== target) continue;
      // A hit is confirmed by the full derivation before it counts.
      if (safeAddressFor({ chainId: a.chainId, saltNonce: salt, owners: sorted, threshold: t }).toLowerCase() === target) {
        return { owners: sorted, threshold: t };
      }
    }
    return null;
  };

  if (likely.length > 0) {
    const hit = attempt(likely);
    if (hit) return hit;
  }
  const n = candidates.length;
  const masks = Array.from({ length: (1 << n) - 1 }, (_, i) => i + 1).sort(
    (x, y) => popcount(y) - popcount(x) || x - y,
  );
  for (const mask of masks) {
    if (tries >= SETUP_SEARCH_MAX_TRIES) return rememberMiss(key);
    const hit = attempt(candidates.filter((_, i) => mask & (1 << i)));
    if (hit) return hit;
  }
  return rememberMiss(key);
}

function popcount(x: number): number {
  let c = 0;
  for (let v = x; v; v &= v - 1) c++;
  return c;
}
