// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Confirming an old Safe's address (address-confirm.ts) against an in-memory
// Prisma; chain reads and alerts are faked.
vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./test-fake-prisma")).fake.prisma,
}));

const relayer = vi.hoisted(() => ({
  readSafeState: vi.fn(),
  readSafeConfig: vi.fn(),
  describeSafeConfigDrift: vi.fn<() => string | null>(() => null),
}));
vi.mock("./relayer", () => relayer);
const alerts = vi.hoisted(() => ({ notifySafe: vi.fn() }));
vi.mock("./alerts", () => alerts);
// The activation's verdict (activation.ts, tested there): passes unless a test says otherwise.
const activation = vi.hoisted(() => ({ requireCeloSafeOurs: vi.fn(async () => {}) }));
vi.mock("./activation", () => activation);
vi.mock("./proposals", async () => {
  const { SafeError } = await import("./types");
  return {
    // The real rule (an owner of the Safe or a fund OWNER) is proposals.ts's.
    requireSafeSteward: vi.fn(async (a: { userId: string; isFundOwner: boolean }) => {
      if (!a.isFundOwner && a.userId !== "u-owner") throw new SafeError("not_owner", "no");
    }),
  };
});

import { confirmSafeAddress, readSafeForConfirm } from "./address-confirm";
import { safeAddressProof, type ProofRow } from "./address-seal";
import { safeAddressFor, sortSafeOwners } from "./safe-address";
import { fake, resetFake } from "./test-fake-prisma";

const db = fake.db;
const FUND_ID = "fund-1";
const SAFE_ID = "safe-1";
const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"b2".repeat(20)}`);
const C = getAddress(`0x${"c3".repeat(20)}`);
const OLD_ADDRESS = getAddress(`0x${"5a".repeat(20)}`);
const who = { fundId: FUND_ID, safeId: SAFE_ID, userId: "u-owner", isFundOwner: false };
const row = () => db.fundSafe.find((s) => s.id === SAFE_ID)! as unknown as ProofRow;

beforeEach(() => {
  vi.clearAllMocks();
  resetFake();
  vi.stubEnv("APP_CRED_KEY", "cd".repeat(32));
  vi.spyOn(console, "info").mockImplementation(() => {});
  relayer.readSafeState.mockResolvedValue({ deployed: true, owners: [A, B, C], threshold: 2, nonce: 3 });
  relayer.readSafeConfig.mockResolvedValue({});
  relayer.describeSafeConfigDrift.mockReturnValue(null);
  db.fundSafe.push({
    id: SAFE_ID,
    fundId: FUND_ID,
    name: "Reserve",
    chainId: 100,
    saltNonce: "1",
    address: OLD_ADDRESS,
    threshold: 2,
    status: "ACTIVE",
    archivedAt: null,
    setupOwners: [],
    setupThreshold: null,
    addressSeal: null,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("confirming an old Safe's address", () => {
  it("shows the address and the owners and threshold read from the chain", async () => {
    expect(await readSafeForConfirm(who)).toEqual({ address: OLD_ADDRESS, chainId: 100, owners: [A, B, C], threshold: 2 });
  });

  it("seals address and ids (setup unknown): the Safe becomes proven, the owners get the mail", async () => {
    expect(safeAddressProof(row())).toBe("unproven");
    await confirmSafeAddress({ ...who, address: OLD_ADDRESS });
    expect(row().addressSeal).toMatch(/^v1:/);
    expect(safeAddressProof(row())).toBe("proven");
    expect(alerts.notifySafe).toHaveBeenCalledWith(
      expect.objectContaining({ event: "config_drift", topic: "address_confirmed", actorUserId: "u-owner" }),
    );
    // A second confirmation is refused: the seal is there.
    await expect(confirmSafeAddress({ ...who, address: OLD_ADDRESS })).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("keeps a recorded setup that gives the address inside the seal", async () => {
    const address = safeAddressFor({ chainId: 100, saltNonce: BigInt(1), owners: [A, B, C], threshold: 2 });
    Object.assign(row(), { address, setupOwners: sortSafeOwners([A, B, C]), setupThreshold: 2 });
    await confirmSafeAddress({ ...who, address });
    expect(row().setupThreshold).toBe(2);
    expect(safeAddressProof(row())).toBe("proven");
    // The setup changed afterwards no longer passes.
    expect(safeAddressProof({ ...row(), setupThreshold: 1 })).toBe("differs");
  });

  it("refuses a configuration drift, a Safe not on chain, another address and a non-owner; writes nothing", async () => {
    relayer.describeSafeConfigDrift.mockReturnValue("guard: 0x1234");
    await expect(confirmSafeAddress({ ...who, address: OLD_ADDRESS })).rejects.toMatchObject({ code: "config_drift" });
    relayer.describeSafeConfigDrift.mockReturnValue(null);

    relayer.readSafeState.mockResolvedValueOnce({ deployed: false, owners: [], threshold: 0, nonce: 0 });
    await expect(confirmSafeAddress({ ...who, address: OLD_ADDRESS })).rejects.toMatchObject({ code: "invalid_state" });

    await expect(confirmSafeAddress({ ...who, address: A })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      confirmSafeAddress({ ...who, userId: "u-other", address: OLD_ADDRESS }),
    ).rejects.toMatchObject({ code: "not_owner" });
    expect(row().addressSeal).toBeNull();
    expect(alerts.notifySafe).not.toHaveBeenCalled();
  });

  it("a fund OWNER may confirm; a Safe whose setup gives another address may not be confirmed", async () => {
    Object.assign(row(), { setupOwners: sortSafeOwners([A, B]), setupThreshold: 1 });
    await expect(
      confirmSafeAddress({ ...who, userId: "u-fund-owner", isFundOwner: true, address: OLD_ADDRESS }),
    ).rejects.toMatchObject({ code: "address_mismatch" });
    Object.assign(row(), { setupOwners: [], setupThreshold: null });
    await confirmSafeAddress({ ...who, userId: "u-fund-owner", isFundOwner: true, address: OLD_ADDRESS });
    expect(safeAddressProof(row())).toBe("proven");
  });

  it.each([
    ["the address", { address: getAddress(`0x${"6b".repeat(20)}`) }],
    ["the seal", { addressSeal: "v1:written-meanwhile" }],
    ["the setup threshold", { setupThreshold: 2 }],
  ])("refuses when %s changes during the chain read, and seals nothing", async (_what, change) => {
    const before = { ...row() };
    relayer.readSafeConfig.mockImplementationOnce(async () => {
      Object.assign(row(), change);
      return {};
    });
    await expect(confirmSafeAddress({ ...who, address: OLD_ADDRESS })).rejects.toMatchObject({ code: "invalid_state" });
    expect(row().addressSeal ?? null).toBe((change as { addressSeal?: string }).addressSeal ?? before.addressSeal);
    expect(alerts.notifySafe).not.toHaveBeenCalled();
  });

  it("without a key nothing is sealed and the Safe stays amber", async () => {
    vi.stubEnv("APP_CRED_KEY", "");
    await expect(confirmSafeAddress({ ...who, address: OLD_ADDRESS })).rejects.toThrow();
    expect(row().addressSeal).toBeNull();
    expect(safeAddressProof(row())).toBe("unproven");
  });
});

describe("confirming a Celo Safe's address (lc3)", () => {
  const CELO_ID = "safe-celo";
  const celoWho = { ...who, safeId: CELO_ID };
  const celo = () => db.fundSafe.find((s) => s.id === CELO_ID)! as unknown as ProofRow;

  beforeEach(() => {
    Object.assign(row(), { primarySafeId: null });
    db.fundSafe.push({
      id: CELO_ID, fundId: FUND_ID, name: "Reserve", chainId: 42220, saltNonce: "1", address: OLD_ADDRESS, threshold: 2,
      status: "ACTIVE", archivedAt: null, setupOwners: [], setupThreshold: null, addressSeal: null, primarySafeId: SAFE_ID,
    });
  });

  it("asks for the Gnosis address first (address_unconfirmed); writes nothing", async () => {
    await expect(readSafeForConfirm(celoWho)).rejects.toMatchObject({ code: "address_unconfirmed" });
    await expect(confirmSafeAddress({ ...celoWho, address: OLD_ADDRESS })).rejects.toMatchObject({
      code: "address_unconfirmed",
    });
    expect(celo().addressSeal).toBeNull();
  });

  it("once Gnosis is confirmed: read and sealed on Celo, a seal of its own", async () => {
    await confirmSafeAddress({ ...who, address: OLD_ADDRESS });
    await confirmSafeAddress({ ...celoWho, address: OLD_ADDRESS });
    expect(relayer.readSafeState).toHaveBeenLastCalledWith({ chainId: 42220, safeAddress: OLD_ADDRESS });
    expect(relayer.readSafeConfig).toHaveBeenLastCalledWith({ chainId: 42220, safeAddress: OLD_ADDRESS });
    expect(safeAddressProof(celo())).toBe("proven");
    expect(celo().addressSeal).not.toBe(row().addressSeal);
    // Gnosis's seal on the Celo row is no proof there.
    expect(safeAddressProof({ ...celo(), addressSeal: row().addressSeal })).toBe("differs");
  });

  it("runs the activation's verdict first: taken or cannot verify refuses, nothing sealed (L4)", async () => {
    await confirmSafeAddress({ ...who, address: OLD_ADDRESS });
    expect(activation.requireCeloSafeOurs).not.toHaveBeenCalled(); // not for a Gnosis row
    const { SafeError } = await import("./types");
    for (const code of ["celo_address_taken", "celo_unverified", "relayer_failed"] as const) {
      activation.requireCeloSafeOurs.mockRejectedValueOnce(new SafeError(code, "no"));
      await expect(confirmSafeAddress({ ...celoWho, address: OLD_ADDRESS })).rejects.toMatchObject({ code });
      expect(celo().addressSeal).toBeNull();
    }
    expect(activation.requireCeloSafeOurs).toHaveBeenCalledWith({ fundId: FUND_ID, celoSafeId: CELO_ID });
    await confirmSafeAddress({ ...celoWho, address: OLD_ADDRESS });
    expect(safeAddressProof(celo())).toBe("proven");
  });

  it("a Celo row at another address than its Gnosis Safe is refused (address_mismatch)", async () => {
    await confirmSafeAddress({ ...who, address: OLD_ADDRESS });
    const other = getAddress(`0x${"6b".repeat(20)}`);
    Object.assign(celo(), { address: other });
    await expect(confirmSafeAddress({ ...celoWho, address: other })).rejects.toMatchObject({ code: "address_mismatch" });
    expect(celo().addressSeal).toBeNull();
  });
});
