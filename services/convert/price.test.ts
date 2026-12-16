// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { GNOSIS_ASSETS, PRICE_FEED_BY_CHAIN, erc20Asset, type PriceFeedConfig } from "./assets";
import { breadBurn, breadMint } from "./legs/bread";
import { floorOut, marketOut, priceConfig, priceFromRound, swapPrice, requireAboveFloor, type FeedRound } from "./price";
import type { Converter } from "./types";

// The reference price rules (decision 13), pure: round checks, value and
// floor in both directions, integer rounding in the Safe's favour.

const CFG = PRICE_FEED_BY_CHAIN[100];
const NOW = new Date("2026-12-16T12:00:00Z");
const NOW_S = BigInt(NOW.getTime() / 1000);
const E18 = BigInt(10) ** BigInt(18);
const round = (o: Partial<FeedRound> = {}): FeedRound => ({
  roundId: BigInt("36893488147419104311"),
  answer: BigInt(106_631_000), // 1.06631, the feed's answer on 2026-12-16
  startedAt: NOW_S - BigInt(600),
  updatedAt: NOW_S - BigInt(600),
  answeredInRound: BigInt("36893488147419104311"),
  decimals: 8,
  ...o,
});
const refused = expect.objectContaining({ name: "SafeError", code: "price_refused" });
const EUR_TO_USD = { from: GNOSIS_ASSETS.EURE, to: GNOSIS_ASSETS.WXDAI };
const USD_TO_EUR = { from: GNOSIS_ASSETS.WXDAI, to: GNOSIS_ASSETS.EURE };

describe("the Gnosis set-up", () => {
  it("is the Chainlink EUR / USD proxy with 8 decimals, a 36 h age limit, EURe as EUR and WXDAI as USD", () => {
    expect(CFG).toMatchObject({ feed: "0xab70BCB260073d036d1660201e9d5405F5829b7a", decimals: 8, maxAgeS: 129_600 });
    expect(CFG.assets[GNOSIS_ASSETS.EURE]).toEqual({ currency: "EUR", decimals: 18 });
    expect(CFG.assets[GNOSIS_ASSETS.WXDAI]).toEqual({ currency: "USD", decimals: 18 });
    expect(CFG.assets[GNOSIS_ASSETS.BREAD]).toBeUndefined();
  });

  it("refuses a chain with no feed", () => {
    expect(() => priceConfig(42220)).toThrow(refused);
    expect(priceConfig(100)).toBe(CFG);
  });
});

describe("priceFromRound", () => {
  it("takes a fresh, sane round", () => {
    expect(priceFromRound(round(), CFG, NOW)).toEqual({
      answer: BigInt(106_631_000),
      decimals: 8,
      updatedAt: new Date((Number(NOW_S) - 600) * 1000),
      roundId: BigInt("36893488147419104311"),
    });
  });

  it("refuses a zero, negative or implausible answer", () => {
    for (const answer of [BigInt(0), BigInt(-1), BigInt(-106_631_000), BigInt(49_999_999), BigInt(200_000_001)]) {
      expect(() => priceFromRound(round({ answer }), CFG, NOW)).toThrow(refused);
    }
    expect(() => priceFromRound(round({ answer: BigInt(50_000_000) }), CFG, NOW)).not.toThrow();
    expect(() => priceFromRound(round({ answer: BigInt(200_000_000) }), CFG, NOW)).not.toThrow();
  });

  it("refuses other decimals than configured", () => {
    expect(() => priceFromRound(round({ decimals: 18 }), CFG, NOW)).toThrow(refused);
  });

  it("refuses an incomplete or carried-over round", () => {
    expect(() => priceFromRound(round({ roundId: BigInt(0), answeredInRound: BigInt(0) }), CFG, NOW)).toThrow(refused);
    expect(() => priceFromRound(round({ answeredInRound: BigInt(5) }), CFG, NOW)).toThrow(refused);
    expect(() => priceFromRound(round({ updatedAt: BigInt(0) }), CFG, NOW)).toThrow(refused);
    expect(() => priceFromRound(round({ startedAt: BigInt(0) }), CFG, NOW)).toThrow(refused);
  });

  it("takes a round up to 36 h old, refuses one second more; a weekend's 24 h heartbeat passes", () => {
    const aged = (s: number) => round({ updatedAt: NOW_S - BigInt(s), startedAt: NOW_S - BigInt(s) });
    expect(() => priceFromRound(aged(24 * 3600 + 60), CFG, NOW)).not.toThrow();
    expect(() => priceFromRound(aged(36 * 3600), CFG, NOW)).not.toThrow();
    expect(() => priceFromRound(aged(36 * 3600 + 1), CFG, NOW)).toThrow(refused);
    expect(() => priceFromRound(aged(4 * 86_400), CFG, NOW)).toThrow(refused);
  });

  it("tolerates five minutes of clock skew, not a round from the future", () => {
    expect(() => priceFromRound(round({ updatedAt: NOW_S + BigInt(300) }), CFG, NOW)).not.toThrow();
    expect(() => priceFromRound(round({ updatedAt: NOW_S + BigInt(301) }), CFG, NOW)).toThrow(refused);
  });
});

describe("market value and floor", () => {
  const price = priceFromRound(round(), CFG, NOW); // 1.06631 USD per EUR

  it("EURe → WXDAI: 100 EURe are worth 106.631 WXDAI, the floor is 95 % of it", () => {
    const a = { ...EUR_TO_USD, amountIn: BigInt(100) * E18 };
    expect(marketOut(CFG, price, a)).toBe(BigInt("106631000000000000000"));
    expect(floorOut(CFG, price, a)).toBe(BigInt("101299450000000000000"));
  });

  it("WXDAI → EURe: 100 WXDAI are worth 93.78135… EURe; the market rounds down, the floor up", () => {
    const a = { ...USD_TO_EUR, amountIn: BigInt(100) * E18 };
    const num = BigInt(100) * E18 * BigInt(100_000_000);
    const den = BigInt(106_631_000);
    expect(marketOut(CFG, price, a)).toBe(num / den);
    const floor = floorOut(CFG, price, a);
    // The least integer with floor / value ≥ 95 %.
    expect(floor * den * BigInt(10_000) >= num * BigInt(9_500)).toBe(true);
    expect((floor - BigInt(1)) * den * BigInt(10_000) < num * BigInt(9_500)).toBe(true);
  });

  it("rounds a dust amount's floor up, never to zero", () => {
    expect(floorOut(CFG, price, { ...EUR_TO_USD, amountIn: BigInt(1) })).toBe(BigInt(2)); // 1.013 → 2
    expect(floorOut(CFG, price, { ...USD_TO_EUR, amountIn: BigInt(1) })).toBe(BigInt(1)); // 0.89 → 1
    expect(marketOut(CFG, price, { ...USD_TO_EUR, amountIn: BigInt(1) })).toBe(BigInt(0));
  });

  it("corrects for token decimals (a 6-decimal euro token)", () => {
    const eur6 = erc20Asset(100, "0x1111111111111111111111111111111111111111");
    const cfg: PriceFeedConfig = { ...CFG, assets: { ...CFG.assets, [eur6]: { currency: "EUR", decimals: 6 } } };
    const a = { from: eur6, to: GNOSIS_ASSETS.WXDAI, amountIn: BigInt(100_000_000) }; // 100.000000
    expect(marketOut(cfg, price, a)).toBe(BigInt("106631000000000000000"));
    expect(marketOut(cfg, price, { from: GNOSIS_ASSETS.WXDAI, to: eur6, amountIn: BigInt(100) * E18 })).toBe(BigInt(93_781_358));
  });

  it("is exact on huge amounts (no float)", () => {
    const a = { ...EUR_TO_USD, amountIn: BigInt(10) ** BigInt(40) };
    expect(marketOut(CFG, price, a)).toBe((BigInt(10) ** BigInt(40) * BigInt(106_631_000)) / BigInt(100_000_000));
  });

  it("refuses an asset it has no price for, and a zero amount", () => {
    expect(() => marketOut(CFG, price, { from: GNOSIS_ASSETS.BREAD, to: GNOSIS_ASSETS.EURE, amountIn: E18 })).toThrow(refused);
    expect(() => floorOut(CFG, price, { ...EUR_TO_USD, amountIn: BigInt(0) })).toThrow(refused);
  });
});

describe("swapPrice / requireAboveFloor on a converter", () => {
  const price = priceFromRound(round(), CFG, NOW);
  const swap = { id: "swap", from: GNOSIS_ASSETS.WXDAI, to: GNOSIS_ASSETS.EURE, exact: false } as unknown as Converter["legs"][number];
  const breadEure: Converter = { id: "bread-eure", legs: [breadBurn, swap] };
  const eureBread: Converter = {
    id: "eure-bread",
    legs: [{ ...swap, from: GNOSIS_ASSETS.EURE, to: GNOSIS_ASSETS.WXDAI }, breadMint],
  };
  const IN = BigInt(100) * E18;
  const legs = (min: bigint, i: number) =>
    [0, 1].map((j) => ({ amountIn: IN, minAmountOut: j === i ? min : IN }));

  it("prices the swap leg wherever it sits", () => {
    const floor = floorOut(CFG, price, { ...USD_TO_EUR, amountIn: IN });
    expect(swapPrice(breadEure, CFG, price, legs(floor, 1))).toMatchObject({ legIndex: 1, floorOut: floor, belowFloor: false });
    expect(swapPrice(eureBread, CFG, price, legs(BigInt("101299450000000000000"), 0))).toMatchObject({
      legIndex: 0,
      marketOut: BigInt("106631000000000000000"),
      belowFloor: false,
    });
  });

  it("refuses one unit under the floor, takes the floor itself", () => {
    const floor = floorOut(CFG, price, { ...EUR_TO_USD, amountIn: IN });
    expect(() => requireAboveFloor(eureBread, CFG, price, legs(floor, 0))).not.toThrow();
    expect(() => requireAboveFloor(eureBread, CFG, price, legs(floor - BigInt(1), 0))).toThrow(refused);
  });
});
