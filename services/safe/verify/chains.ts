// SPDX-License-Identifier: AGPL-3.0-or-later

// Per-chain contracts the transaction check knows, by chainId. Isomorphic:
// built only from the existing per-chain tables (services/safe/config.ts,
// services/convert/assets.ts), so a chain added there is picked up here. A
// contract a chain has no entry for is simply not recognised: calls to it
// decode as "unknown" and every check refuses them.

import { getAddress } from "viem";

import {
  BREAD_CONTRACTS_BY_CHAIN,
  COW_CONTRACTS_BY_CHAIN,
  EURE_BY_CHAIN,
} from "@/services/convert/assets";
import { MULTISEND_CALL_ONLY_BY_CHAIN, SAFE_CONTRACTS_BY_CHAIN } from "@/services/safe/config";
import type { Address } from "@/services/safe/types";

export type VerifyChain = {
  chainId: number;
  multiSendCallOnly: Address | null;
  cow: { settlement: Address; vaultRelayer: Address } | null;
  wxdai: Address | null;
  bread: Address | null;
  eure: Address | null;
  // Decimals that never come from stored data: the native coin (key null)
  // and the well-known tokens, by lowercased address.
  pinnedDecimals: Map<string | null, number>;
};

// Every token these chains know is an 18-decimal token (xDAI, CELO, EURe,
// WXDAI, BREAD). A chain with a different native coin or token adds its own value.
const NATIVE_DECIMALS: Record<number, number> = { 100: 18, 42220: 18 };
const KNOWN_TOKEN_DECIMALS = 18;

const cache = new Map<number, VerifyChain | null>();

/** The check's view of a chain, or null when the Safe module does not support it. */
export function verifyChain(chainId: number): VerifyChain | null {
  if (cache.has(chainId)) return cache.get(chainId)!;
  let result: VerifyChain | null = null;
  if (Object.hasOwn(SAFE_CONTRACTS_BY_CHAIN, chainId)) {
    const ms = MULTISEND_CALL_ONLY_BY_CHAIN[chainId];
    const cow = COW_CONTRACTS_BY_CHAIN[chainId];
    const bread = BREAD_CONTRACTS_BY_CHAIN[chainId];
    const eure = EURE_BY_CHAIN[chainId];
    const pinned = new Map<string | null, number>();
    const native = NATIVE_DECIMALS[chainId];
    if (native !== undefined) pinned.set(null, native);
    for (const a of [eure, bread?.wxdai, bread?.bread]) {
      if (a) pinned.set(a.toLowerCase(), KNOWN_TOKEN_DECIMALS);
    }
    result = {
      chainId,
      multiSendCallOnly: ms ? getAddress(ms) : null,
      cow: cow
        ? { settlement: getAddress(cow.settlement), vaultRelayer: getAddress(cow.vaultRelayer) }
        : null,
      wxdai: bread ? getAddress(bread.wxdai) : null,
      bread: bread ? getAddress(bread.bread) : null,
      eure: eure ? getAddress(eure) : null,
      pinnedDecimals: pinned,
    };
  }
  cache.set(chainId, result);
  return result;
}

/** Pinned decimals of a token (null = native coin) on a chain, or null when not pinned. */
export function pinnedDecimals(chainId: number, token: Address | null): number | null {
  const chain = verifyChain(chainId);
  if (!chain) return null;
  return chain.pinnedDecimals.get(token === null ? null : token.toLowerCase()) ?? null;
}
