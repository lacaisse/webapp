// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const alchemy = vi.hoisted(() => ({ getBalances: vi.fn(), getNativeBalances: vi.fn() }));
vi.mock("@/services/alchemy/balances", () => alchemy);
const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/services/db/prisma", () => ({ prisma: { fundDisplayToken: { findMany } } }));

import { getExtraBalances } from "./extra-balances";

const SAFE = "0x1bfa424f82b7e6139b80d96d04c1ead93ac5b07d";
const fund = {
  id: "fund-1",
  tokenChainId: 100,
  showNativeBalance: true,
  showEureBalance: false,
};
const one = [{ address: SAFE, rawBalance: "0xde0b6b3a7640000" }];

beforeEach(() => {
  alchemy.getBalances.mockReset().mockResolvedValue(one);
  alchemy.getNativeBalances.mockReset().mockResolvedValue(one);
  findMany.mockReset().mockResolvedValue([]);
});

describe("getExtraBalances", () => {
  it("reads the fund's token chain by default", async () => {
    const res = await getExtraBalances(fund, [SAFE]);
    expect(alchemy.getNativeBalances).toHaveBeenCalledWith({ chainId: 100, addresses: [SAFE] });
    expect(res.byAddress.get(SAFE)).toEqual([{ key: "native", symbol: "xDAI", amount: "1" }]);
  });

  it("reads the given chain's tokens on that chain", async () => {
    const res = await getExtraBalances(fund, [SAFE], 42220);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { fundId: "fund-1", chainId: 42220 } }),
    );
    expect(alchemy.getNativeBalances).toHaveBeenCalledWith({ chainId: 42220, addresses: [SAFE] });
    expect(res.byAddress.get(SAFE)).toEqual([{ key: "native", symbol: "CELO", amount: "1" }]);
  });
});
