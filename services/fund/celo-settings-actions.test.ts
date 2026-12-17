// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// The Celo switch and the Celo token list: ADMIN-gated, host-fund scoped,
// contract read stubbed, over a small in-memory database.
vi.mock("server-only", () => ({}));
const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
const { requireFundRole } = vi.hoisted(() => ({ requireFundRole: vi.fn() }));
vi.mock("@/services/auth/dal", () => ({ requireFundRole }));
const step = vi.hoisted(() => ({ stepUpRequired: vi.fn() }));
vi.mock("@/services/auth/step-up", () => step);

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({
  funds: [] as Row[],
  safes: [] as Row[],
  tokens: [] as Row[],
}));
vi.mock("@/services/db/prisma", () => {
  const match = (row: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const remove = (rows: Row[], where: Row) => {
    const gone = rows.filter((r) => match(r, where));
    gone.forEach((r) => rows.splice(rows.indexOf(r), 1));
    return { count: gone.length };
  };
  return {
    prisma: {
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
      fund: {
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          const rows = store.funds.filter((r) => match(r, where));
          rows.forEach((r) => Object.assign(r, data));
          return { count: rows.length };
        },
      },
      fundSafe: {
        deleteMany: async ({ where }: { where: Row }) => remove(store.safes, where),
      },
      fundDisplayToken: {
        findMany: async ({ where }: { where: Row }) => store.tokens.filter((r) => match(r, where)),
        create: async ({ data }: { data: Row }) => {
          const row = { id: `dt-${store.tokens.length + 1}`, ...data };
          store.tokens.push(row);
          return row;
        },
        deleteMany: async ({ where }: { where: Row }) => remove(store.tokens, where),
      },
    },
  };
});
const meta = vi.hoisted(() => ({ readErc20Metadata: vi.fn() }));
vi.mock("@/services/token/erc20-metadata", async (orig) => ({
  ...(await orig<typeof import("@/services/token/erc20-metadata")>()),
  readErc20Metadata: meta.readErc20Metadata,
}));

import { prisma } from "@/services/db/prisma";

import {
  addCeloTokenAction,
  removeCeloTokenAction,
  setCeloEnabledAction,
} from "./celo-settings-actions";

const USDC = "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0";
const CELO = "0x471EcE3750Da237f93B8E339c536989b8978a438";
const K = "fund.settings.token.customTokens.errors.";

const fundRow = () => store.funds[0]!;
const safe = (id: string, over: Row) => ({
  id,
  fundId: "fund-1",
  chainId: 42220,
  status: "ACTIVATING",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  step.stepUpRequired.mockResolvedValue(null);
  store.funds.splice(0, Infinity, { id: "fund-1", celoEnabledAt: null });
  store.safes.length = 0;
  store.tokens.length = 0;
  requireFundRole.mockImplementation(async () => ({
    fund: { ...fundRow(), tokenChainId: 100, tokenSymbol: "CAI" },
  }));
  meta.readErc20Metadata.mockResolvedValue({
    address: USDC,
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
  });
});

describe("setCeloEnabledAction", () => {
  it("turns Celo on once: the second time changes nothing", async () => {
    expect(await setCeloEnabledAction({ enabled: true })).toEqual({ ok: true });
    expect(requireFundRole).toHaveBeenCalledWith("ADMIN");
    const first = fundRow().celoEnabledAt;
    expect(first).toBeInstanceOf(Date);
    await setCeloEnabledAction({ enabled: true });
    expect(fundRow().celoEnabledAt).toBe(first);
    expect(revalidatePath).toHaveBeenCalledWith("/accounts", "layout");
  });

  it("off drops only this fund's collecting Celo rows, in one transaction", async () => {
    fundRow().celoEnabledAt = new Date();
    store.safes.push(
      safe("collecting", {}),
      safe("active", { status: "ACTIVE" }),
      safe("deploying", { status: "DEPLOYING" }),
      safe("gnosis", { chainId: 100 }),
      safe("other-fund", { fundId: "fund-2" }),
    );
    expect(await setCeloEnabledAction({ enabled: false })).toEqual({ ok: true });
    expect(fundRow().celoEnabledAt).toBeNull();
    expect(store.safes.map((s) => s.id)).toEqual(["active", "deploying", "gnosis", "other-fund"]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("off asks for a recent sign-in first and changes nothing without it", async () => {
    const reauth = { error: "auth.errors.reauthRequired", code: "reauth_required" };
    fundRow().celoEnabledAt = new Date();
    store.safes.push(safe("collecting", {}));
    step.stepUpRequired.mockResolvedValue(reauth);
    expect(await setCeloEnabledAction({ enabled: false })).toEqual(reauth);
    expect(fundRow().celoEnabledAt).toBeInstanceOf(Date);
    expect(store.safes).toHaveLength(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("on needs no recent sign-in", async () => {
    step.stepUpRequired.mockResolvedValue({ error: "x", code: "reauth_required" });
    expect(await setCeloEnabledAction({ enabled: true })).toEqual({ ok: true });
    expect(step.stepUpRequired).not.toHaveBeenCalled();
  });

  it("refuses a value that is not a boolean", async () => {
    const res = await setCeloEnabledAction({ enabled: "no" as never });
    expect(res).toHaveProperty("error");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("Celo tokens", () => {
  beforeEach(() => {
    fundRow().celoEnabledAt = new Date();
  });

  it("reads the contract on Celo and keeps the same address of another chain", async () => {
    store.tokens.push({ id: "gno", fundId: "fund-1", chainId: 100, address: USDC });
    const res = await addCeloTokenAction({ address: USDC.toLowerCase() });
    expect(res).toMatchObject({ ok: true, token: { symbol: "USDC" } });
    expect(meta.readErc20Metadata).toHaveBeenCalledWith(42220, USDC);
    expect(store.tokens.map((t) => t.chainId)).toEqual([100, 42220]);

    expect(await addCeloTokenAction({ address: USDC })).toEqual({ error: `${K}duplicate` });
  });

  it("refuses the CELO contract, whatever the case", async () => {
    for (const address of [CELO, CELO.toLowerCase()]) {
      expect(await addCeloTokenAction({ address })).toEqual({
        error: "fund.settings.celo.nativeRefused",
      });
    }
    expect(store.tokens).toEqual([]);
  });

  it("refuses a symbol that reads like CELO or the fund token", async () => {
    for (const symbol of ["CELO", "CAI"]) {
      meta.readErc20Metadata.mockResolvedValueOnce({
        address: USDC,
        symbol,
        name: symbol,
        decimals: 18,
      });
      expect(await addCeloTokenAction({ address: USDC })).toEqual({
        error: `${K}symbolCollides`,
      });
    }
  });

  it("allows at most 10, counted on Celo only", async () => {
    for (let i = 0; i < 10; i++) {
      store.tokens.push({ id: `g${i}`, fundId: "fund-1", chainId: 100, address: `0x${i}` });
    }
    expect(await addCeloTokenAction({ address: USDC })).toMatchObject({ ok: true });
    for (let i = 0; i < 9; i++) {
      store.tokens.push({ id: `c${i}`, fundId: "fund-1", chainId: 42220, address: `0x${i}` });
    }
    expect(await addCeloTokenAction({ address: `0x${"11".repeat(20)}` })).toEqual({
      error: `${K}tooMany`,
    });
  });

  it("adds nothing while Celo is off", async () => {
    fundRow().celoEnabledAt = null;
    expect(await addCeloTokenAction({ address: USDC })).toEqual({
      error: "fund.safes.errors.celo_off",
    });
    expect(meta.readErc20Metadata).not.toHaveBeenCalled();
  });

  it("removes only this fund's Celo tokens", async () => {
    store.tokens.push(
      { id: "mine", fundId: "fund-1", chainId: 42220 },
      { id: "gnosis", fundId: "fund-1", chainId: 100 },
      { id: "theirs", fundId: "fund-2", chainId: 42220 },
    );
    for (const tokenId of ["gnosis", "theirs"]) {
      expect(await removeCeloTokenAction({ tokenId })).toEqual({ error: `${K}notFound` });
    }
    expect(await removeCeloTokenAction({ tokenId: "mine" })).toEqual({ ok: true });
    expect(store.tokens.map((t) => t.id)).toEqual(["gnosis", "theirs"]);
  });
});

describe("the Celo settings actions ask for the ADMIN role", () => {
  it("each one, so a lowered role fails here", async () => {
    fundRow().celoEnabledAt = new Date();
    const calls: Array<() => Promise<unknown>> = [
      () => setCeloEnabledAction({ enabled: true }),
      () => setCeloEnabledAction({ enabled: false }),
      () => addCeloTokenAction({ address: USDC }),
      () => removeCeloTokenAction({ tokenId: "dt-1" }),
    ];
    for (const call of calls) {
      requireFundRole.mockClear();
      await call();
      expect(requireFundRole).toHaveBeenCalledTimes(1);
      expect(requireFundRole).toHaveBeenCalledWith("ADMIN");
    }
  });
});

describe("Celo token step-up", () => {
  const reauth = { error: "auth.errors.reauthRequired", code: "reauth_required" };

  beforeEach(() => {
    fundRow().celoEnabledAt = new Date();
    step.stepUpRequired.mockResolvedValue(reauth);
  });

  it("adding asks for a recent sign-in after the checks, before writing", async () => {
    expect(await addCeloTokenAction({ address: USDC })).toEqual(reauth);
    expect(meta.readErc20Metadata).toHaveBeenCalled();
    expect(store.tokens).toHaveLength(0);
    // A refused input never gets as far as the step-up.
    step.stepUpRequired.mockClear();
    await addCeloTokenAction({ address: "0x1234" });
    expect(step.stepUpRequired).not.toHaveBeenCalled();
  });

  it("removing asks for a recent sign-in before deleting", async () => {
    store.tokens.push({ id: "dt-1", fundId: "fund-1", chainId: 42220, address: USDC });
    expect(await removeCeloTokenAction({ tokenId: "dt-1" })).toEqual(reauth);
    expect(store.tokens).toHaveLength(1);
    step.stepUpRequired.mockResolvedValue(null);
    expect(await removeCeloTokenAction({ tokenId: "dt-1" })).toEqual({ ok: true });
    expect(store.tokens).toHaveLength(0);
  });
});
