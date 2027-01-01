// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";

import { sealMatches, sealWith } from "../../services/safe/address-seal-core";
import { decryptWith, encryptWith } from "./app-cred-rotation";
import { applyRotation, scanRotation, verifyWithKey } from "./app-cred-rotation-db";

// The library the CLI (scripts/rotate-app-cred-key.ts) runs, on an in-memory
// stand-in for the three tables.

const OLD = randomBytes(32);
const NEW = randomBytes(32);
const KEYS = { current: NEW, previous: OLD };

const SAFE = {
  fundId: "f1",
  chainId: 100,
  address: "0x4a08Caa09431190b28A795137A323071d83cc2C7",
  setupOwners: ["0x1111222233334444555566667777888899990000"],
  setupThreshold: 1,
};

type Row = Record<string, unknown> & { id: string };
function fakeDb(state: { funds: Row[]; signers: Row[]; safes: Row[] }) {
  const table = (rows: () => Row[], col: string[]) => ({
    findMany: async () => rows().filter((r) => col.some((c) => r[c] != null)).map((r) => ({ ...r })),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows().filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
  });
  const db = {
    fund: table(() => state.funds, ["tokenMinterPrivateKeyEnc", "citizenPayApiKeyEnc", "citizenPayEventsSecretEnc"]),
    fundSigner: table(() => state.signers, ["privateKeyEnc"]),
    fundSafe: table(() => state.safes, ["addressSeal"]),
    $transaction: async (fn: (tx: unknown) => Promise<void>) => fn(db),
  };
  return db as unknown as Parameters<typeof scanRotation>[0];
}

describe("scanRotation / applyRotation", () => {
  it("lists a seal neither key made apart, untouched, and rotates everything else", async () => {
    const stray = sealWith(randomBytes(32), { ...SAFE, id: "safe2" });
    const state = {
      funds: [{ id: "f1", tokenMinterPrivateKeyEnc: encryptWith(OLD, "minter", "v1"), citizenPayApiKeyEnc: null, citizenPayEventsSecretEnc: null }],
      signers: [{ id: "s1", fundId: "f1", userId: "u1", privateKeyEnc: encryptWith(OLD, "key", "v2", "signer:f1:u1") }],
      safes: [
        { ...SAFE, id: "safe1", addressSeal: sealWith(OLD, { ...SAFE, id: "safe1" }) },
        { ...SAFE, id: "safe2", addressSeal: stray },
      ],
    };
    const db = fakeDb(state);
    const scan = await scanRotation(db, KEYS);
    expect(scan.failures).toEqual([]);
    expect(scan.skippedSeals).toEqual([
      { table: "FundSafe", id: "safe2", column: "addressSeal", reason: expect.any(String) },
    ]);
    expect(scan.skippedSeals[0]!.reason).not.toContain(stray);
    // Not a failure in the per-column counts either (the CLI refuses on those).
    expect(scan.counts.get("FundSafe.addressSeal")).toMatchObject({ migrated: 1, failed: 0 });
    expect(scan.planned.map((p) => p.id)).toEqual(["f1", "s1", "safe1"]);

    await applyRotation(db, scan.planned);
    expect(state.safes[1]!.addressSeal).toBe(stray);
    expect(sealMatches(NEW, { ...SAFE, id: "safe1" }, state.safes[0]!.addressSeal as string)).toBe(true);
    expect(decryptWith(NEW, state.funds[0]!.tokenMinterPrivateKeyEnc as string)).toBe("minter");
    expect(decryptWith(NEW, state.signers[0]!.privateKeyEnc as string, "signer:f1:u1")).toBe("key");

    const again = await scanRotation(db, KEYS);
    expect(again.planned).toEqual([]);
    expect(again.skippedSeals.map((s) => s.id)).toEqual(["safe2"]);
  });

  it("re-seals a Celo row (lc3) like its Gnosis row: each under its own chain id", async () => {
    const gnosis = { ...SAFE, id: "g1" };
    const celo = { ...SAFE, id: "c1", chainId: 42220 };
    const state = {
      funds: [] as Row[],
      signers: [] as Row[],
      safes: [
        { ...gnosis, primarySafeId: null, addressSeal: sealWith(OLD, gnosis) },
        { ...celo, primarySafeId: "g1", addressSeal: sealWith(OLD, celo) },
      ],
    };
    const db = fakeDb(state);
    const scan = await scanRotation(db, KEYS);
    expect(scan.skippedSeals).toEqual([]);
    expect(scan.planned.map((p) => p.id).sort()).toEqual(["c1", "g1"]);
    await applyRotation(db, scan.planned);
    const [g, c] = [state.safes[0]!.addressSeal as string, state.safes[1]!.addressSeal as string];
    expect(sealMatches(NEW, celo, c)).toBe(true);
    expect(sealMatches(NEW, gnosis, g)).toBe(true);
    // The chain id stays inside: the Celo seal never stands for chain 100.
    expect(sealMatches(NEW, { ...celo, chainId: 100 }, c)).toBe(false);
    expect((await scanRotation(db, KEYS)).planned).toEqual([]);
  });

  it("an encrypted cell neither key opens is still a failure", async () => {
    const state = {
      funds: [{ id: "f1", tokenMinterPrivateKeyEnc: encryptWith(randomBytes(32), "x", "v1"), citizenPayApiKeyEnc: null, citizenPayEventsSecretEnc: null }],
      signers: [],
      safes: [],
    };
    const scan = await scanRotation(fakeDb(state), KEYS);
    expect(scan.failures.map((f) => `${f.table}.${f.column} ${f.id}`)).toEqual(["Fund.tokenMinterPrivateKeyEnc f1"]);
    expect(scan.skippedSeals).toEqual([]);
  });
});

describe("verifyWithKey", () => {
  const state = (key: Buffer) => ({
    funds: [{ id: "f1", tokenMinterPrivateKeyEnc: encryptWith(key, "minter", "v1"), citizenPayApiKeyEnc: null, citizenPayEventsSecretEnc: null }],
    signers: [{ id: "s1", fundId: "f1", userId: "u1", privateKeyEnc: encryptWith(key, "key", "v2", "signer:f1:u1") }],
    safes: [{ ...SAFE, id: "safe1", addressSeal: sealWith(key, { ...SAFE, id: "safe1" }) }],
  });

  it("counts every cell and seal the key opens, and writes nothing", async () => {
    const rows = state(NEW);
    const before = structuredClone(rows);
    expect(await verifyWithKey(fakeDb(rows), NEW)).toEqual({ opened: 3, failures: [] });
    expect(rows).toEqual(before);
  });

  it("reports cells and seals of another key as failed, by row id", async () => {
    const rows = state(OLD);
    const before = structuredClone(rows);
    const result = await verifyWithKey(fakeDb(rows), NEW);
    expect(result.opened).toBe(0);
    expect(result.failures.map((f) => `${f.table}.${f.column} ${f.id}`)).toEqual([
      "Fund.tokenMinterPrivateKeyEnc f1",
      "FundSigner.privateKeyEnc s1",
      "FundSafe.addressSeal safe1",
    ]);
    expect(rows).toEqual(before);
  });
});
