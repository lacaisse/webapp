// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// The Safe loaders' handling of the second (Celo) row of an account.
vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
const db = vi.hoisted(() => ({
  fundSafe: { findMany: vi.fn(), findFirst: vi.fn() },
  fundPasskeySigner: { findFirst: vi.fn() },
  fundSafeOwner: { findMany: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db }));
vi.mock("@/services/alchemy/balances", () => ({ getBalances: vi.fn(async () => []) }));
vi.mock("@/services/safe/relayer", () => ({
  isRelayerConfigured: () => false,
  relayerAddress: vi.fn(),
  relayerBalance: vi.fn(),
}));
const { loadSafeTransfers } = vi.hoisted(() => ({ loadSafeTransfers: vi.fn() }));
vi.mock("@/services/safe/transfers", () => ({ loadSafeTransfers }));
vi.mock("../data", () => ({ getAccountOptions: vi.fn() }));

import type { SafeTransfersFund } from "@/services/safe/transfers";

import { sealSafeAddress } from "@/services/safe/address-seal";

import {
  getArchivedSafes,
  getCeloRecipientOptions,
  getSafe,
  getSafes,
  getSafeTransfersFirstPage,
  getSigningPasskeyStatus,
} from "./data";

const ADDRESS = "0x1bfa424F82B7e6139b80D96D04C1eaD93Ac5B07d";
const token = { tokenAddress: null, tokenChainId: 100, tokenDecimals: 6 };
const celo = { id: "celo-1", status: "ACTIVE", errorMessage: null };
const COMPANIONS = { where: { chainId: 42220 }, select: { id: true, status: true, errorMessage: true } };

const row = (over: object) => ({
  id: "safe-1",
  name: "Treasury",
  chainId: 100,
  address: ADDRESS,
  threshold: 2,
  status: "ACTIVE",
  errorMessage: null,
  companions: [],
  _count: { owners: 3, transactions: 0 },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the Safe list", () => {
  it("lists one row per account, with its Celo row beside it", async () => {
    db.fundSafe.findMany.mockResolvedValue([row({ companions: [celo] }), row({ id: "safe-2" })]);
    const { safes } = await getSafes("fund-list", token);
    expect(db.fundSafe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { fundId: "fund-list", archivedAt: null, primarySafeId: null },
        select: expect.objectContaining({ companions: COMPANIONS }),
      }),
    );
    expect(safes.map((s) => [s.id, s.celo])).toEqual([
      ["safe-1", celo],
      ["safe-2", null],
    ]);
  });

  it("does the same for archived accounts", async () => {
    db.fundSafe.findMany.mockResolvedValue([row({ archivedAt: new Date(0), companions: [celo] })]);
    const [archived] = await getArchivedSafes("fund-archived");
    expect(db.fundSafe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { fundId: "fund-archived", archivedAt: { not: null }, primarySafeId: null },
      }),
    );
    expect(archived).toMatchObject({ chainId: 100, celo });
  });
});

describe("getSafe", () => {
  const detail = (over: object) => ({
    ...row({}),
    owners: [],
    transactions: [],
    deployTxHash: null,
    configWarning: null,
    lastSyncedAt: null,
    primarySafeId: null,
    ...over,
  });

  it("names the Celo row from the Gnosis side", async () => {
    db.fundSafe.findFirst.mockResolvedValue(detail({ companions: [celo] }));
    expect(await getSafe("fund-a", "safe-1")).toMatchObject({ primarySafeId: null, celo });
    expect(db.fundSafe.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "safe-1", fundId: "fund-a", archivedAt: null },
        include: expect.objectContaining({ companions: COMPANIONS }),
      }),
    );
  });

  it("names the Gnosis row from the Celo side", async () => {
    db.fundSafe.findFirst.mockResolvedValue(detail({ chainId: 42220, primarySafeId: "safe-1" }));
    expect(await getSafe("fund-b", "celo-1")).toMatchObject({
      chainId: 42220,
      primarySafeId: "safe-1",
      celo: null,
    });
  });
});

describe("getSafeTransfersFirstPage", () => {
  const fund = { tokenChainId: 100 } as SafeTransfersFund;

  it("loads the Safe's own chain", async () => {
    loadSafeTransfers.mockResolvedValue({ transfers: [], nextCursor: null });
    await getSafeTransfersFirstPage("fund-t", fund, 42220, ADDRESS);
    expect(loadSafeTransfers).toHaveBeenLastCalledWith("fund-t", fund, ADDRESS, null, 42220);
    await getSafeTransfersFirstPage("fund-t", fund, 100, ADDRESS);
    expect(loadSafeTransfers).toHaveBeenLastCalledWith("fund-t", fund, ADDRESS, null, 100);
  });
});

describe("getSigningPasskeyStatus", () => {
  it("names an account once when both its rows hold a replaced passkey", async () => {
    db.fundPasskeySigner.findFirst.mockResolvedValue({
      id: "pk",
      transports: null,
      createdAt: new Date(0),
      lastUsedAt: null,
    });
    db.fundSafeOwner.findMany.mockResolvedValue([
      { safe: { id: "celo-1", name: "Treasury", primarySafeId: "safe-1" } },
      { safe: { id: "safe-1", name: "Treasury", primarySafeId: null } },
      { safe: { id: "celo-2", name: "Drifted", primarySafeId: "safe-2" } },
    ]);
    const status = await getSigningPasskeyStatus("fund-p", "user-1");
    expect(status?.staleOwnerSafes).toEqual([
      { id: "safe-1", name: "Treasury" },
      { id: "safe-2", name: "Drifted" },
    ]);
  });
});

describe("getCeloRecipientOptions: only sealed addresses are offered", () => {
  const sealed = (over: object = {}) => {
    const base = {
      id: "celo-1",
      fundId: "fund-1",
      chainId: 42220,
      address: ADDRESS,
      saltNonce: "1",
      setupOwners: [] as string[],
      setupThreshold: null,
      primary: { name: "Main account" },
    };
    return { ...base, addressSeal: sealSafeAddress(base), ...over };
  };

  beforeEach(() => {
    vi.stubEnv("APP_CRED_KEY", "cd".repeat(32));
  });

  it("offers a row whose seal proves its address", async () => {
    db.fundSafe.findMany.mockResolvedValue([sealed()]);
    expect(await getCeloRecipientOptions("fund-1")).toEqual([
      { address: ADDRESS, label: "Main account", kind: "ACCOUNT" },
    ]);
  });

  it("leaves out a row whose address was changed after sealing", async () => {
    const other = "0x2222222222222222222222222222222222222222";
    db.fundSafe.findMany.mockResolvedValue([sealed({ address: other })]);
    expect(await getCeloRecipientOptions("fund-1")).toEqual([]);
  });

  it("leaves out a row without a seal", async () => {
    db.fundSafe.findMany.mockResolvedValue([sealed({ addressSeal: null })]);
    expect(await getCeloRecipientOptions("fund-1")).toEqual([]);
  });
});
