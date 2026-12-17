// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Loads the TxContext (known tokens, the conversion's CoW orders) that
// checkSafeTx needs for one transaction.
//
// Tokens: the native coin and the chain's built-in tokens with pinned
// decimals (verify/chains.ts), the fund token and the fund's registered
// custom tokens with their decimals READ ON CHAIN (never the cached
// Fund.tokenDecimals or FundDisplayToken.decimals). A built-in is listed
// whether or not the fund shows it today: a transfer proposed while it was
// shown stays checkable. Symbols are display data from the database.
// Orders: every CoW order the conversion recorded as posted; checkSafeTx
// hashes each again, so a stored order only counts when it IS the uid.
// Throws (SafeError) when a decimals read fails: no context, no signing.

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import type { JsonCowOrder } from "@/services/convert/cow-order";
import { ERC20_ABI } from "@/services/safe/abi";
import { publicClientFor } from "@/services/safe/relayer";
import { SafeError, type Address } from "@/services/safe/types";
import { EXTRA_TOKENS_BY_CHAIN, customTokenKey } from "@/services/token/extra-tokens";

import { pinnedDecimals } from "./chains";
import type { TxContext } from "./types";

type Token = TxContext["tokens"][number];

async function onChainDecimals(chainId: number, token: Address): Promise<number> {
  const pinned = pinnedDecimals(chainId, token);
  if (pinned !== null) return pinned;
  try {
    const d = await publicClientFor(chainId).readContract({
      address: token,
      abi: ERC20_ABI,
      functionName: "decimals",
    });
    const n = Number(d);
    if (!Number.isInteger(n) || n < 0 || n > 77) throw new Error(`decimals ${String(d)}`);
    return n;
  } catch (e) {
    throw new SafeError("relayer_failed", `Could not read the decimals of ${token}`, { cause: e });
  }
}

/** The CoW orders a conversion's state records as posted (api results). */
export function ordersFromState(state: unknown): JsonCowOrder[] {
  const legs = (state as { legs?: unknown } | null)?.legs;
  if (!Array.isArray(legs)) return [];
  const orders: JsonCowOrder[] = [];
  for (const leg of legs) {
    const results = (leg as { results?: unknown } | null)?.results;
    if (!Array.isArray(results)) continue;
    for (const r of results) {
      const rec = r as { kind?: unknown; data?: { order?: unknown } } | null;
      if (rec?.kind === "api" && rec.data?.order && typeof rec.data.order === "object") {
        orders.push(rec.data.order as JsonCowOrder);
      }
    }
  }
  return orders;
}

export async function txContextFor(a: {
  fundId: string;
  chainId: number;
  conversionId: string | null;
}): Promise<TxContext> {
  const fund = await prisma.fund.findUnique({
    where: { id: a.fundId },
    select: { tokenAddress: true, tokenSymbol: true, tokenChainId: true },
  });
  if (!fund) throw new SafeError("not_found", "Fund not found");

  const tokens: Token[] = [];
  for (const t of EXTRA_TOKENS_BY_CHAIN[a.chainId] ?? []) {
    const decimals = pinnedDecimals(a.chainId, t.address);
    if (decimals === null) continue; // not pinned for this chain: not a known token
    tokens.push({ key: t.key, address: t.address ? getAddress(t.address) : null, symbol: t.symbol, decimals });
  }

  // The fund token lives on the fund's token chain; custom tokens are kept
  // per chain (FundDisplayToken.chainId), so a Celo Safe has its own.
  const custom = await prisma.fundDisplayToken.findMany({
    where: { fundId: a.fundId, chainId: a.chainId },
    select: { address: true, symbol: true },
    orderBy: { createdAt: "asc" },
  });
  const wanted: { key: string; address: Address; symbol: string }[] = [];
  if (fund.tokenAddress && fund.tokenChainId === a.chainId) {
    wanted.push({ key: "fund", address: getAddress(fund.tokenAddress), symbol: fund.tokenSymbol?.trim() || "" });
  }
  for (const row of custom) {
    wanted.push({ key: customTokenKey(row.address), address: getAddress(row.address), symbol: row.symbol });
  }
  const decimals = await Promise.all(wanted.map((w) => onChainDecimals(a.chainId, w.address)));
  wanted.forEach((w, i) => tokens.push({ ...w, decimals: decimals[i] }));

  let orders: JsonCowOrder[] = [];
  if (a.conversionId) {
    const conversion = await prisma.fundConversion.findFirst({
      where: { id: a.conversionId, fundId: a.fundId },
      select: { state: true },
    });
    orders = conversion ? ordersFromState(conversion.state) : [];
  }
  return { tokens, orders };
}
