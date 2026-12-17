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
// A token whose decimals cannot be used is left out of `tokens` (logged once):
// its own answer is odd (revert, no code, out of range) = it is simply not a
// known token; the RPC did not answer = it is listed in `unreadable`, and a
// check involving it is "could not be checked now" (verify/context-rule.ts).
// One odd token never fails the whole context.

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import type { JsonCowOrder } from "@/services/convert/cow-order";
import { ERC20_ABI } from "@/services/safe/abi";
import { publicClientFor } from "@/services/safe/relayer";
import { redactRpcKey } from "@/services/safe/redact";
import { SafeError, type Address } from "@/services/safe/types";
import { MAX_TOKEN_DECIMALS } from "@/services/token/erc20-metadata";
import { EXTRA_TOKENS_BY_CHAIN, customTokenKey } from "@/services/token/extra-tokens";

import { pinnedDecimals } from "./chains";
import type { UnreadableToken } from "./context-rule";
import type { TxContext } from "./types";

type Token = TxContext["tokens"][number];

type DecimalsRead = { ok: true; decimals: number } | { ok: false; transport: boolean };

// Errors that are the token's own answer (a revert, no code, an undecodable
// reply), as opposed to the RPC not answering. Anything else counts as
// transport: "could not be checked now", never a verdict on a transaction.
const TOKEN_ANSWER_ERRORS = new Set([
  "ContractFunctionRevertedError",
  "ContractFunctionZeroDataError",
  "AbiDecodingZeroDataError",
  "AbiDecodingDataSizeTooSmallError",
  "AbiDecodingOffsetOutOfBoundsError",
  "InvalidBytesBooleanError",
  "IntegerOutOfRangeError",
]);

export function isTokenAnswerError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 8; depth++) {
    const name = (cur as { name?: unknown }).name;
    if (typeof name === "string" && TOKEN_ANSWER_ERRORS.has(name)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const logged = new Set<string>();
function logOnce(chainId: number, token: Address, what: string): void {
  const k = `${chainId}:${token}:${what}`;
  if (logged.has(k)) return;
  logged.add(k);
  console.warn("[safe] token left out of the check context", chainId, token, redactRpcKey(what).slice(0, 200));
}

async function onChainDecimals(chainId: number, token: Address): Promise<DecimalsRead> {
  const pinned = pinnedDecimals(chainId, token);
  if (pinned !== null) return { ok: true, decimals: pinned };
  let d: unknown;
  try {
    d = await publicClientFor(chainId).readContract({
      address: token,
      abi: ERC20_ABI,
      functionName: "decimals",
    });
  } catch (e) {
    const transport = !isTokenAnswerError(e);
    logOnce(chainId, token, transport ? `read failed: ${e instanceof Error ? e.message : String(e)}` : "no decimals");
    return { ok: false, transport };
  }
  const n = Number(d);
  if (!Number.isInteger(n) || n < 0 || n > MAX_TOKEN_DECIMALS) {
    logOnce(chainId, token, `decimals ${String(d)}`);
    return { ok: false, transport: false };
  }
  return { ok: true, decimals: n };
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
  const unreadable: UnreadableToken[] = [];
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
  const reads = await Promise.all(wanted.map((w) => onChainDecimals(a.chainId, w.address)));
  wanted.forEach((w, i) => {
    const r = reads[i]!;
    if (r.ok) tokens.push({ ...w, decimals: r.decimals });
    else if (r.transport) unreadable.push({ key: w.key, address: w.address });
    // else: the token's own answer is unusable; left out, so a transfer
    // of it is refused as an unknown token.
  });

  let orders: JsonCowOrder[] = [];
  if (a.conversionId) {
    const conversion = await prisma.fundConversion.findFirst({
      where: { id: a.conversionId, fundId: a.fundId },
      select: { state: true },
    });
    orders = conversion ? ordersFromState(conversion.state) : [];
  }
  return unreadable.length > 0 ? { tokens, orders, unreadable } : { tokens, orders };
}
