// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the setup an older Safe was created with, searched among its
// owner rows. Used by the Celo activation (activation.ts), which needs the
// founding owners and threshold to deploy the same address on Celo. A hit is
// a CREATE2 preimage of the address, so it is proof of the setup; it is NOT
// proof that the address is the Safe La Caisse deployed or an owner
// confirmed: that is the server's seal (address-seal.ts).

import { getAddress } from "viem";
import { safeAddressFor, sortSafeOwners } from "@/services/safe/safe-address";
import type { Address } from "@/services/safe/types";

// Bounds of the search.
export const SETUP_SEARCH_MAX_CANDIDATES = 12;
export const SETUP_SEARCH_MAX_TRIES = 30_000;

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
  let tries = 0;
  const attempt = (owners: Address[]): { owners: Address[]; threshold: number } | null => {
    for (let t = 1; t <= owners.length && tries < SETUP_SEARCH_MAX_TRIES; t++) {
      tries++;
      const got = safeAddressFor({ chainId: a.chainId, saltNonce: salt, owners, threshold: t });
      if (got.toLowerCase() === target) return { owners: sortSafeOwners(owners), threshold: t };
    }
    return null;
  };

  const likely = [...new Set((a.likely ?? []).map((c) => getAddress(c)))].filter((c) => candidates.includes(c));
  if (likely.length > 0) {
    const hit = attempt(likely);
    if (hit) return hit;
  }
  const n = candidates.length;
  const masks = Array.from({ length: (1 << n) - 1 }, (_, i) => i + 1).sort(
    (x, y) => popcount(y) - popcount(x) || x - y,
  );
  for (const mask of masks) {
    if (tries >= SETUP_SEARCH_MAX_TRIES) return null;
    const hit = attempt(candidates.filter((_, i) => mask & (1 << i)));
    if (hit) return hit;
  }
  return null;
}

function popcount(x: number): number {
  let c = 0;
  for (let v = x; v; v &= v - 1) c++;
  return c;
}
