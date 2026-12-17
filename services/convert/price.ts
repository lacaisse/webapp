// SPDX-License-Identifier: AGPL-3.0-or-later

import { SafeError } from "@/services/safe/types";

import { PRICE_FEED_BY_CHAIN, type PriceFeedConfig } from "./assets";
import type { AssetId, Converter, LegQuote } from "./types";

// The reference price a swap's minimum is held to (decision 13): a swap may
// not accept less than PRICE_FLOOR_BPS of what its input is worth at the
// chain's EUR/USD feed, whatever quote the orderbook or the browser brought.
// Pure: the round is read by chain.ts readFeedRound; everything here is
// integer arithmetic, rounded so the Safe never accepts less (the floor
// rounds up). Module map: services/convert/assets.ts.

export const PRICE_FLOOR_BPS = 9_500;
const BPS = BigInt(10_000);
// A round stamped this far ahead of the server clock is still taken (clock
// skew); further ahead is a broken feed.
const FUTURE_SKEW_S = 300;

/** One Chainlink round as latestRoundData() returns it, with the feed's decimals(). */
export type FeedRound = {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
  decimals: number;
};

/** A round that passed every check: `answer` USD per 1 EUR, in `decimals`. */
export type ReferencePrice = { answer: bigint; decimals: number; updatedAt: Date; roundId: bigint };

function refuse(message: string): never {
  throw new SafeError("price_refused", message);
}

/** The chain's price set-up; a chain without one cannot price a swap, so it refuses. */
export function priceConfig(chainId: number): PriceFeedConfig {
  const cfg = PRICE_FEED_BY_CHAIN[chainId];
  if (!cfg) refuse(`No reference price for chain ${chainId}`);
  return cfg;
}

/** Check a round and take its answer, or refuse (price_refused). */
export function priceFromRound(round: FeedRound, cfg: PriceFeedConfig, now: Date): ReferencePrice {
  if (round.decimals !== cfg.decimals) refuse(`Feed has ${round.decimals} decimals, expected ${cfg.decimals}`);
  if (round.answer <= BigInt(0)) refuse(`Feed answered ${round.answer}`);
  if (round.answer < cfg.minAnswer || round.answer > cfg.maxAnswer) {
    refuse(`Feed answer ${round.answer} is outside ${cfg.minAnswer}..${cfg.maxAnswer}`);
  }
  if (round.roundId <= BigInt(0)) refuse("Feed round has no id");
  if (round.answeredInRound < round.roundId) refuse("Feed answer carried over from an earlier round");
  if (round.updatedAt <= BigInt(0) || round.startedAt <= BigInt(0)) refuse("Feed round is not complete");
  const nowS = BigInt(Math.floor(now.getTime() / 1000));
  if (round.updatedAt > nowS + BigInt(FUTURE_SKEW_S)) refuse(`Feed round is dated ${round.updatedAt}, after now ${nowS}`);
  if (nowS - round.updatedAt > BigInt(cfg.maxAgeS)) {
    refuse(`Feed round is ${nowS - round.updatedAt} s old (limit ${cfg.maxAgeS} s)`);
  }
  return {
    answer: round.answer,
    decimals: round.decimals,
    updatedAt: new Date(Number(round.updatedAt) * 1000),
    roundId: round.roundId,
  };
}

// amountIn of `from` is worth amountIn · pIn / pOut of `to`, prices in USD
// with the feed's decimals (EUR = answer, USD = 10^decimals), corrected for
// the two tokens' decimals. Kept as a fraction so each result rounds once.
function valueFraction(
  cfg: PriceFeedConfig,
  price: ReferencePrice,
  a: { from: AssetId; to: AssetId; amountIn: bigint },
): { num: bigint; den: bigint } {
  const assets = cfg.assets as Record<string, { currency: "EUR" | "USD"; decimals: number } | undefined>;
  const from = assets[a.from];
  const to = assets[a.to];
  if (!from || !to) refuse(`No reference price for ${a.from} → ${a.to}`);
  if (a.amountIn <= BigInt(0)) refuse("Nothing to price");
  const usd = BigInt(10) ** BigInt(price.decimals);
  const unit = (c: "EUR" | "USD") => (c === "EUR" ? price.answer : usd);
  return {
    num: a.amountIn * unit(from.currency) * BigInt(10) ** BigInt(to.decimals),
    den: unit(to.currency) * BigInt(10) ** BigInt(from.decimals),
  };
}

/** What amountIn of `from` is worth in `to` at the reference price (rounded down). */
export function marketOut(
  cfg: PriceFeedConfig,
  price: ReferencePrice,
  a: { from: AssetId; to: AssetId; amountIn: bigint },
): bigint {
  const { num, den } = valueFraction(cfg, price, a);
  return num / den;
}

/** The least a swap of amountIn may accept: PRICE_FLOOR_BPS of its value, rounded up. */
export function floorOut(
  cfg: PriceFeedConfig,
  price: ReferencePrice,
  a: { from: AssetId; to: AssetId; amountIn: bigint },
): bigint {
  const { num, den } = valueFraction(cfg, price, a);
  const n = num * BigInt(PRICE_FLOOR_BPS);
  const d = den * BPS;
  return (n + d - BigInt(1)) / d;
}

export type SwapPrice = {
  legIndex: number;
  marketOut: bigint; // the swap's output at the reference price
  floorOut: bigint; // the least it may accept
  minOut: bigint; // the minimum the order carries
  belowFloor: boolean;
};

/**
 * The converter's swap leg priced against the reference: its input and the
 * minimum its quote carries (slippage applied, raised to what the admin
 * accepted). The exact legs around it are 1:1 (walk.ts assertConverter
 * allows one swap), so the swap's figures are the conversion's.
 */
export function swapPrice(
  converter: Converter,
  cfg: PriceFeedConfig,
  price: ReferencePrice,
  legs: Pick<LegQuote, "amountIn" | "minAmountOut">[],
): SwapPrice {
  const legIndex = converter.legs.findIndex((l) => !l.exact);
  const leg = converter.legs[legIndex];
  const q = legs[legIndex];
  if (!leg || !q) refuse(`Converter ${converter.id} has no priced swap`);
  const a = { from: leg.from, to: leg.to, amountIn: q.amountIn };
  const floor = floorOut(cfg, price, a);
  return {
    legIndex,
    marketOut: marketOut(cfg, price, a),
    floorOut: floor,
    minOut: q.minAmountOut,
    belowFloor: q.minAmountOut < floor,
  };
}

/** swapPrice, refusing (price_refused) a minimum below the floor. */
export function requireAboveFloor(
  converter: Converter,
  cfg: PriceFeedConfig,
  price: ReferencePrice,
  legs: Pick<LegQuote, "amountIn" | "minAmountOut">[],
): SwapPrice {
  const p = swapPrice(converter, cfg, price, legs);
  if (p.belowFloor) {
    refuse(`Minimum ${p.minOut} is below the floor ${p.floorOut} (market ${p.marketOut}, ${PRICE_FLOOR_BPS} bps)`);
  }
  return p;
}
