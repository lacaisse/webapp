// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { randomBytes } from "node:crypto";

import { decryptWith, encryptWith } from "@/scripts/lib/app-cred-rotation";
import { sealMatches, sealWith } from "@/services/safe/address-seal-core";

// An in-memory stand-in for the two tables, enough for scanRotation /
// applyRotation (findMany with the not-null filters, conditioned
// updateMany, an interactive transaction).
vi.mock("server-only", () => ({}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: vi.fn(async () => undefined),
}));
const { db } = vi.hoisted(() => {
  type FundRow = Record<string, string | null> & { id: string };
  type SignerRow = { id: string; fundId: string; userId: string; privateKeyEnc: string | null };
  type SafeRow = {
    id: string;
    fundId: string;
    chainId: number;
    address: string;
    setupOwners: string[];
    setupThreshold: number | null;
    addressSeal: string | null;
  };
  const state = { funds: [] as FundRow[], signers: [] as SignerRow[], safes: [] as SafeRow[] };
  const COLS = ["tokenMinterPrivateKeyEnc", "citizenPayApiKeyEnc", "citizenPayEventsSecretEnc"];
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const db = {
    state,
    fund: {
      findMany: async () =>
        state.funds.filter((f) => COLS.some((c) => f[c] != null)).map((f) => ({ ...f })),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, string> }) => {
        const rows = state.funds.filter((f) => matches(f, where));
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
    },
    fundSigner: {
      findMany: async () =>
        state.signers.filter((s) => s.privateKeyEnc != null).map((s) => ({ ...s })),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, string> }) => {
        const rows = state.signers.filter((s) => matches(s, where));
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
    },
    fundSafe: {
      findMany: async () => state.safes.filter((s) => s.addressSeal != null).map((s) => ({ ...s })),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, string> }) => {
        const rows = state.safes.filter((s) => matches(s, where));
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<void>) => {
      const snapshot = JSON.stringify(state);
      try {
        await fn(db);
      } catch (e) {
        const back = JSON.parse(snapshot);
        state.funds = back.funds;
        state.signers = back.signers;
        state.safes = back.safes;
        throw e;
      }
    },
  };
  return { db };
});
vi.mock("@/services/db/prisma", () => ({ prisma: db }));

import { REENCRYPT_BATCH_SIZE } from "@/services/crypto/reencrypt";
import { POST } from "./route";

const OLD = randomBytes(32);
const NEW = randomBytes(32);

const req = (auth: string | null = "Bearer test-cron-secret") =>
  new NextRequest("http://10.0.0.3:3000/api/maintenance/reencrypt-app-cred", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

function seed(funds: number, signers: number, key: Buffer) {
  db.state.funds = Array.from({ length: funds }, (_, i) => ({
    id: `f${String(i).padStart(3, "0")}`,
    tokenMinterPrivateKeyEnc: encryptWith(key, `minter-${i}`, "v1"),
    citizenPayApiKeyEnc: i % 2 === 0 ? encryptWith(key, `api-${i}`, "v1") : null,
    citizenPayEventsSecretEnc: null,
  }));
  db.state.safes = [];
  db.state.signers = Array.from({ length: signers }, (_, i) => ({
    id: `s${i}`,
    fundId: "f000",
    userId: `u${i}`,
    privateKeyEnc: encryptWith(key, `signer-${i}`, "v2", `signer:f000:u${i}`),
  }));
}

beforeEach(() => {
  vi.stubEnv("DEPLOY_TARGET", "container");
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  vi.stubEnv("APP_CRED_KEY", NEW.toString("hex"));
  vi.stubEnv("APP_CRED_KEY_PREVIOUS", OLD.toString("hex"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const SAFE = {
  id: "safe1",
  fundId: "f000",
  chainId: 100,
  address: "0x4a08Caa09431190b28A795137A323071d83cc2C7",
  setupOwners: ["0x1111222233334444555566667777888899990000"],
  setupThreshold: 1,
};

describe("POST /api/maintenance/reencrypt-app-cred", () => {
  it("re-seals Safe address seals under the new key", async () => {
    seed(1, 0, OLD);
    db.state.safes = [{ ...SAFE, addressSeal: sealWith(OLD, SAFE) }];
    const res = await POST(req());
    expect(await res.json()).toEqual({ done: true, reencrypted: 3, remaining: 0, skippedSeals: 0 });
    expect(sealMatches(NEW, SAFE, db.state.safes[0]!.addressSeal!)).toBe(true);
    expect(sealMatches(OLD, SAFE, db.state.safes[0]!.addressSeal!)).toBe(false);
  });

  it("leaves a seal neither key made untouched, rotates the rest and counts it", async () => {
    seed(2, 1, OLD);
    const stray = sealWith(randomBytes(32), { ...SAFE, id: "safe2" });
    db.state.safes = [
      { ...SAFE, addressSeal: sealWith(OLD, SAFE) },
      { ...SAFE, id: "safe2", addressSeal: stray },
    ];
    const warn = vi.mocked(console.warn);
    const res = await POST(req());
    expect(res.status).toBe(200);
    // 2 minter keys + 1 api key + 1 signer + 1 seal.
    expect(await res.json()).toEqual({ done: true, reencrypted: 5, remaining: 0, skippedSeals: 1 });
    expect(db.state.safes[1]!.addressSeal).toBe(stray);
    expect(sealMatches(NEW, SAFE, db.state.safes[0]!.addressSeal!)).toBe(true);
    expect(decryptWith(NEW, db.state.signers[0]!.privateKeyEnc!, "signer:f000:u0")).toBe("signer-0");
    // Logged by row id, never the seal itself.
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("id=safe2");
    expect(logged).not.toContain(stray);
    expect(logged).not.toContain(stray.slice(3, 20));
    // Later calls are no-ops that keep reporting it.
    expect(await (await POST(req())).json()).toEqual({ done: true, reencrypted: 0, remaining: 0, skippedSeals: 1 });
  });

  it("a stray seal does not hide an unreadable cell: still 409, nothing written", async () => {
    seed(1, 0, OLD);
    db.state.funds[0]!.citizenPayApiKeyEnc = encryptWith(randomBytes(32), "x", "v1");
    db.state.safes = [{ ...SAFE, addressSeal: sealWith(randomBytes(32), SAFE) }];
    const before = JSON.stringify(db.state);
    expect((await POST(req())).status).toBe(409);
    expect(JSON.stringify(db.state)).toBe(before);
  });

  it("walks to done in bounded batches, then is a no-op", async () => {
    seed(60, 3, OLD); // 60 minters + 30 api keys + 3 signers = 93 cells
    const answers = [];
    for (let i = 0; i < 5; i++) {
      const res = await POST(req());
      expect(res.status).toBe(200);
      const body = await res.json();
      answers.push(body);
      if (body.done) break;
    }
    expect(answers).toEqual([
      { done: false, reencrypted: REENCRYPT_BATCH_SIZE, remaining: 93 - REENCRYPT_BATCH_SIZE, skippedSeals: 0 },
      { done: true, reencrypted: 93 - REENCRYPT_BATCH_SIZE, remaining: 0, skippedSeals: 0 },
    ]);
    // Every cell now opens with the new key, same plaintext, same binding.
    expect(decryptWith(NEW, db.state.funds[7]!.tokenMinterPrivateKeyEnc!)).toBe("minter-7");
    expect(decryptWith(NEW, db.state.signers[2]!.privateKeyEnc!, "signer:f000:u2")).toBe("signer-2");

    const again = await POST(req());
    expect(await again.json()).toEqual({ done: true, reencrypted: 0, remaining: 0, skippedSeals: 0 });
  });

  it("done at once without a previous key when everything is current", async () => {
    seed(2, 1, NEW);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");
    expect(await (await POST(req())).json()).toEqual({ done: true, reencrypted: 0, remaining: 0, skippedSeals: 0 });
  });

  it("409 and nothing written when a cell opens with neither key", async () => {
    seed(3, 0, OLD);
    db.state.funds[1]!.tokenMinterPrivateKeyEnc = encryptWith(randomBytes(32), "x", "v1");
    const before = JSON.stringify(db.state);
    const res = await POST(req());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ done: false, reencrypted: 0, failed: 1 });
    expect(JSON.stringify(db.state)).toBe(before);
  });

  it("500 on a malformed key", async () => {
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", "not-hex");
    expect((await POST(req())).status).toBe(500);
  });

  it("follows APP_CRED_KEY_PRIMARY: cells move to APP_CRED_KEY_PREVIOUS", async () => {
    seed(1, 1, NEW);
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "previous");
    expect(await (await POST(req())).json()).toEqual({ done: true, reencrypted: 3, remaining: 0, skippedSeals: 0 });
    expect(decryptWith(OLD, db.state.funds[0]!.tokenMinterPrivateKeyEnc!)).toBe("minter-0");
    expect(decryptWith(OLD, db.state.signers[0]!.privateKeyEnc!, "signer:f000:u0")).toBe("signer-0");
  });

  it("500 and nothing written when APP_CRED_KEY_PRIMARY does not apply", async () => {
    seed(1, 1, OLD);
    const before = JSON.stringify(db.state);
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "other");
    expect((await POST(req())).status).toBe(500);
    expect(JSON.stringify(db.state)).toBe(before);
  });

  it("401 without the bearer", async () => {
    seed(1, 0, OLD);
    expect((await POST(req(null))).status).toBe(401);
    expect(decryptWith(OLD, db.state.funds[0]!.tokenMinterPrivateKeyEnc!)).toBe("minter-0");
  });

  it.each([
    ["unset", {}],
    ["Vercel production", { VERCEL_ENV: "production" }],
    ["Vercel preview", { VERCEL_ENV: "preview" }],
  ])("empty 404 and nothing written without DEPLOY_TARGET=container (%s)", async (_, vars) => {
    seed(2, 0, OLD);
    const before = JSON.stringify(db.state);
    vi.stubEnv("DEPLOY_TARGET", "");
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v as string);
    const res = await POST(req());
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
    expect(JSON.stringify(db.state)).toBe(before);
  });
});
