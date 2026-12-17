// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the Safe's address proven from its own setup, offline.
//
// SafeProxyFactory.createProxyWithNonce deploys at CREATE2(factory,
// keccak(keccak(setup call) ‖ saltNonce), keccak(proxy creation code ‖
// singleton)). Recomputing it with OUR canonical setup call (the owners in
// deployment order, the threshold, no module setup call, the canonical
// fallback handler, no refund) proves the address belongs to a Safe created
// with exactly those owners and nothing else in its setup. No RPC: the proxy
// creation code is kept here and pinned by its hash per chain (config.ts).

import { getAddress, keccak256 } from "viem";

import { safeContractsFor } from "@/services/safe/config";
import { predictSafeAddress, safeSetupData } from "@/services/safe/safe-tx";
import { SafeError, type Address, type Hex } from "@/services/safe/types";

// SafeProxyFactory 1.4.1 `proxyCreationCode()` (type(SafeProxy).creationCode),
// 486 bytes, read from the canonical factory on Gnosis. Run with the SafeL2
// singleton it gives the runtime code of the Safes that factory created
// (checked against one on chain, 2026-12-17).
export const SAFE_PROXY_CREATION_CODE_1_4_1 = ("0x" +
  "608060405234801561001057600080fd5b506040516101e63803806101e6833981810160405260208110156100335760" +
  "0080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ff" +
  "ffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000" +
  "000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191" +
  "505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff0219169083" +
  "73ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ff" +
  "ffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000" +
  "000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e600081" +
  "14156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a" +
  "82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e2061646472657373207072" +
  "6f7669646564") as Hex;

const CREATION_CODES: Hex[] = [SAFE_PROXY_CREATION_CODE_1_4_1];

/** The proxy creation code for a chain: the kept bytes whose hash the config pins. */
export function safeProxyCreationCodeFor(chainId: number): Hex {
  const pinned = safeContractsFor(chainId).proxyCreationCodeHash.toLowerCase();
  const code = CREATION_CODES.find((c) => codeHash(c) === pinned);
  if (!code) throw new SafeError("config", `No proxy creation code with hash ${pinned} (chain ${chainId})`);
  return code;
}

const hashes = new Map<Hex, Hex>();
function codeHash(code: Hex): Hex {
  let h = hashes.get(code);
  if (!h) hashes.set(code, (h = keccak256(code)));
  return h;
}

/** Deployment order of the owners: ascending address (as proposals.ts deploys). */
export function sortSafeOwners(addresses: readonly string[]): Address[] {
  const lc = (s: string) => s.toLowerCase();
  return addresses
    .map((a) => getAddress(a))
    .sort((x, y) => (lc(x) < lc(y) ? -1 : lc(x) > lc(y) ? 1 : 0));
}

/** The address a Safe created by La Caisse with this setup has. */
export function safeAddressFor(a: {
  chainId: number;
  saltNonce: bigint;
  owners: readonly string[];
  threshold: number;
}): Address {
  const contracts = safeContractsFor(a.chainId);
  return predictSafeAddress({
    proxyFactory: contracts.proxyFactory,
    singleton: contracts.singleton,
    initializer: safeSetupData({
      owners: sortSafeOwners(a.owners),
      threshold: BigInt(a.threshold),
      fallbackHandler: contracts.fallbackHandler,
    }),
    saltNonce: a.saltNonce,
    proxyCreationCode: safeProxyCreationCodeFor(a.chainId),
  });
}

export type SafeAddressProof = "proven" | "differs" | "unproven";

/**
 * "proven": the recorded setup produces this address. "differs": a setup is
 * recorded and produces another address (or cannot be read). "unproven": no
 * setup recorded.
 */
export function proveSafeAddress(a: {
  chainId: number;
  address: string;
  saltNonce: string | bigint;
  setupOwners: readonly string[];
  setupThreshold: number | null;
}): SafeAddressProof {
  if (!a.setupOwners?.length || a.setupThreshold == null) return "unproven";
  try {
    const expected = safeAddressFor({
      chainId: a.chainId,
      saltNonce: BigInt(a.saltNonce),
      owners: a.setupOwners,
      threshold: a.setupThreshold,
    });
    return expected.toLowerCase() === a.address.toLowerCase() ? "proven" : "differs";
  } catch {
    return "differs";
  }
}

// Bounds of the search for Safes created before the setup was recorded.
export const SETUP_SEARCH_MAX_CANDIDATES = 12;
export const SETUP_SEARCH_MAX_TRIES = 30_000;

/**
 * The setup of a Safe created before it was recorded: subsets of the candidate
 * owners (the Safe's owner rows, removed ones included) with every threshold,
 * `likely` (the owners present at creation) first, then larger sets first.
 * Null when nothing matches within the bounds. A hit is a CREATE2 preimage,
 * so it is proof in itself and may be stored.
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

/**
 * Refuses (address_mismatch) a Safe whose recorded setup gives another
 * address: nothing is proposed, signed or executed on it. An unproven
 * address (nothing recorded) is not refused; the page asks to compare it.
 */
export function requireSafeAddressNotDiffering(safe: {
  chainId: number;
  address: string;
  saltNonce: string;
  setupOwners: readonly string[];
  setupThreshold: number | null;
}): void {
  if (proveSafeAddress(safe) === "differs") {
    throw new SafeError("address_mismatch", "The Safe's address does not match the setup it was created with");
  }
}
