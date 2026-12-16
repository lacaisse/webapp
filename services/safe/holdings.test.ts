// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const alchemy = vi.hoisted(() => ({ getBalances: vi.fn(), getNativeBalances: vi.fn() }));
vi.mock("@/services/alchemy/balances", () => alchemy);
const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/services/db/prisma", () => ({ prisma: { fundDisplayToken: { findMany } } }));

import { safeHoldsValue } from "./holdings";
import type { TransferFund } from "./proposals";

const SAFE = "0x1bfa424F82B7e6139b80D96D04C1eaD93Ac5B07d";
const TOKEN = "0x5815E61eF72c9E6107b5c5A05FD121F334f7a7f1";
const USDC = "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0";

const fund = (id: string) =>
  ({
    id,
    tokenChainId: 100,
    tokenAddress: TOKEN,
    showNativeBalance: false,
    showEureBalance: false,
  }) as TransferFund;

const zero = [{ address: SAFE, rawBalance: "0x0" }];
const some = [{ address: SAFE, rawBalance: "0x1" }];

beforeEach(() => {
  alchemy.getBalances.mockReset().mockResolvedValue(zero);
  alchemy.getNativeBalances.mockReset().mockResolvedValue(zero);
  findMany.mockReset().mockResolvedValue([]);
});

describe("safeHoldsValue", () => {
  it("reads the fund token on the fund's chain", async () => {
    alchemy.getBalances.mockResolvedValue(some);
    expect(await safeHoldsValue(fund("a"), { chainId: 100, address: SAFE })).toBe(true);
    expect(alchemy.getBalances).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 100, contractAddress: TOKEN }),
    );
    expect(alchemy.getNativeBalances).not.toHaveBeenCalled();
  });

  it("reads CELO and the Celo tokens on Celo, never the fund token", async () => {
    findMany.mockResolvedValue([{ address: USDC, symbol: "USDC", decimals: 6 }]);
    expect(await safeHoldsValue(fund("b"), { chainId: 42220, address: SAFE })).toBe(false);
    expect(alchemy.getNativeBalances).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 42220 }),
    );
    expect(alchemy.getBalances).toHaveBeenCalledTimes(1);
    expect(alchemy.getBalances).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 42220, contractAddress: USDC }),
    );

    alchemy.getNativeBalances.mockResolvedValue(some);
    expect(await safeHoldsValue(fund("b2"), { chainId: 42220, address: SAFE })).toBe(true);
  });

  it("answers null (unknown) when a read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    alchemy.getNativeBalances.mockRejectedValue(new Error("502"));
    expect(await safeHoldsValue(fund("c"), { chainId: 42220, address: SAFE })).toBeNull();
  });
});
