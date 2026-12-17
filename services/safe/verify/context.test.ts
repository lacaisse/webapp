// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const FUND_TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
const CUSTOM = getAddress("0xc0570000000000000000000000000000000000c0");
const EURE = getAddress("0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430");

const db = vi.hoisted(() => ({
  fund: { findUnique: vi.fn() },
  fundDisplayToken: { findMany: vi.fn() },
  fundConversion: { findFirst: vi.fn() },
}));
const readContract = vi.hoisted(() => vi.fn());
vi.mock("@/services/db/prisma", () => ({ prisma: db }));
vi.mock("@/services/safe/relayer", () => ({ publicClientFor: () => ({ readContract }) }));

import { ordersFromState, txContextFor } from "./context";

beforeEach(() => {
  vi.clearAllMocks();
  db.fund.findUnique.mockResolvedValue({ tokenAddress: FUND_TOKEN.toLowerCase(), tokenSymbol: "CAISSE", tokenChainId: 100 });
  db.fundDisplayToken.findMany.mockResolvedValue([
    { address: CUSTOM, symbol: "USDC.e" },
    { address: EURE, symbol: "EURe" },
  ]);
  readContract.mockImplementation(async ({ address }: { address: string }) => (address === FUND_TOKEN ? 6 : 8));
});

describe("txContextFor", () => {
  it("lists built-ins with pinned decimals and reads the others on chain", async () => {
    const ctx = await txContextFor({ fundId: "f", chainId: 100, conversionId: null });
    expect(ctx.tokens).toEqual([
      { key: "native", address: null, symbol: "xDAI", decimals: 18 },
      { key: "eure", address: EURE, symbol: "EURe", decimals: 18 },
      { key: "fund", address: FUND_TOKEN, symbol: "CAISSE", decimals: 6 },
      { key: `custom:${CUSTOM.toLowerCase()}`, address: CUSTOM, symbol: "USDC.e", decimals: 8 },
      { key: `custom:${EURE.toLowerCase()}`, address: EURE, symbol: "EURe", decimals: 18 },
    ]);
    // Pinned tokens are never read; stored decimals are never selected.
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(db.fundDisplayToken.findMany.mock.calls)).not.toContain("decimals");
    expect(ctx.orders).toEqual([]);
  });

  it("fails closed when a decimals read fails or is out of range", async () => {
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(txContextFor({ fundId: "f", chainId: 100, conversionId: null })).rejects.toMatchObject({
      code: "relayer_failed",
    });
    readContract.mockResolvedValue(200);
    await expect(txContextFor({ fundId: "f", chainId: 100, conversionId: null })).rejects.toThrow();
  });

  it("leaves out the fund's tokens on another chain, and takes the conversion's posted orders", async () => {
    const order = { sellToken: EURE };
    db.fundConversion.findFirst.mockResolvedValue({
      state: { legs: [{ quote: {}, results: [{ kind: "api", ref: "0x", data: { order } }, { kind: "calls" }] }, { results: null }] },
    });
    db.fundDisplayToken.findMany.mockResolvedValueOnce([]); // none kept for Celo
    const ctx = await txContextFor({ fundId: "f", chainId: 42220, conversionId: "c" });
    // only the native coin (CELO, pinned 18 decimals): no fund token from chain 100
    expect(ctx.tokens).toEqual([expect.objectContaining({ key: "native", address: null, decimals: 18 })]);
    expect(db.fundDisplayToken.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { fundId: "f", chainId: 42220 } }));
    expect(ctx.orders).toEqual([order]);
    expect(db.fundConversion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "c", fundId: "f" } }),
    );
  });

  it("ordersFromState ignores malformed state", () => {
    expect(ordersFromState(null)).toEqual([]);
    expect(ordersFromState({ legs: "x" })).toEqual([]);
    expect(ordersFromState({ legs: [null, { results: [null, { kind: "api" }] }] })).toEqual([]);
  });
});
