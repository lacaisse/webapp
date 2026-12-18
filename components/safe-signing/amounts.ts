// SPDX-License-Identifier: AGPL-3.0-or-later

// Display helpers for decoded Safe calls, without viem so the read-only views
// stay light. Amounts are shown as a human value next to the raw units; the
// human value needs the token's decimals, which only come from the context
// the check used (or the chain's native coin). A token the context does not
// know is shown in raw units with its full address.

import type { TxContext } from "@/services/safe/verify/types";

// The native coin of each chain the Safe module supports.
const NATIVE: Record<number, { symbol: string; decimals: number }> = {
  100: { symbol: "xDAI", decimals: 18 },
  42220: { symbol: "CELO", decimals: 18 },
};

const CHAIN_NAMES: Record<number, string> = {
  1: "Ethereum",
  100: "Gnosis",
  42220: "Celo",
};

export function chainName(chainId: number): string {
  return CHAIN_NAMES[chainId] ?? `#${chainId}`;
}

/** Units → decimal string, all digits kept, trailing zeros dropped. */
export function unitsToDecimal(units: string, decimals: number): string {
  if (!/^\d+$/.test(units)) return units;
  if (decimals === 0) return stripLeadingZeros(units);
  const padded = units.padStart(decimals + 1, "0");
  const whole = stripLeadingZeros(padded.slice(0, padded.length - decimals));
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function stripLeadingZeros(s: string): string {
  const t = s.replace(/^0+/, "");
  return t === "" ? "0" : t;
}

export type TokenAmount = {
  units: string;
  // null when the token is not known: only the units can be shown
  human: string | null;
  symbol: string | null;
  // the ERC-20 contract, null for the native coin
  token: string | null;
};

/** An amount of the chain's native coin (value fields). */
export function nativeAmount(chainId: number, ctx: TxContext | null, units: string): TokenAmount {
  const fromCtx = ctx?.tokens.find((t) => t.address === null);
  const native = NATIVE[chainId] ?? (fromCtx ? { symbol: fromCtx.symbol, decimals: fromCtx.decimals } : null);
  return {
    units,
    human: native ? unitsToDecimal(units, native.decimals) : null,
    symbol: native?.symbol ?? null,
    token: null,
  };
}

/** An amount of an ERC-20 token, human only when the context knows the token. */
export function tokenAmount(ctx: TxContext | null, token: string, units: string): TokenAmount {
  const known = ctx?.tokens.find((t) => t.address !== null && t.address.toLowerCase() === token.toLowerCase());
  return {
    units,
    human: known ? unitsToDecimal(units, known.decimals) : null,
    symbol: known ? known.symbol || null : null,
    token,
  };
}

/** A fixed 18-decimal token the chain config pins (WXDAI, BREAD). */
export function pinnedAmount(units: string, symbol: string, token: string | null): TokenAmount {
  return { units, human: unitsToDecimal(units, 18), symbol, token };
}
