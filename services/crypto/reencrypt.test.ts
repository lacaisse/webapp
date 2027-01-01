// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptWith, encryptWith } from "@/scripts/lib/app-cred-rotation";
import { sealMatches, sealWith } from "@/services/safe/address-seal-core";

vi.mock("server-only", () => ({}));

// In-memory tables, enough for scanRotation / applyRotation.
const { db, state } = vi.hoisted(() => {
  type Row = Record<string, unknown> & { id: string };
  const state = { fund: [] as Row[], fundSigner: [] as Row[], fundSafe: [] as Row[], writes: 0 };
  const table = (name: "fund" | "fundSigner" | "fundSafe") => ({
    findMany: async () => state[name].map((r) => ({ ...r })),
    updateMany: async ({ where, data }: { where: Row; data: Partial<Row> }) => {
      const rows = state[name].filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      for (const r of rows) Object.assign(r, data);
      state.writes += rows.length;
      return { count: rows.length };
    },
  });
  const db = {
    fund: table("fund"),
    fundSigner: table("fundSigner"),
    fundSafe: table("fundSafe"),
    $transaction: async (fn: (tx: unknown) => Promise<void>) => fn(db),
  };
  return { db, state };
});
vi.mock("@/services/db/prisma", () => ({ prisma: db }));

import { reencryptStatus, reencryptStep } from "./reencrypt";

const A = randomBytes(32);
const B = randomBytes(32);
const OTHER = randomBytes(32);
const AAD = "signer:f0:u0";
const SAFE = {
  id: "safe0",
  fundId: "f0",
  chainId: 100,
  address: "0x4a08Caa09431190b28A795137A323071d83cc2C7",
  setupOwners: ["0x1111222233334444555566667777888899990000"],
  setupThreshold: 1,
};

/** Two fund cells, one signer cell and one seal, all under `key`. */
function seed(key: Buffer) {
  state.fund = [
    {
      id: "f0",
      tokenMinterPrivateKeyEnc: encryptWith(key, "plain-minter", "v1"),
      citizenPayApiKeyEnc: encryptWith(key, "plain-api", "v1"),
      citizenPayEventsSecretEnc: null,
    },
  ];
  state.fundSigner = [
    { id: "s0", fundId: "f0", userId: "u0", privateKeyEnc: encryptWith(key, "plain-signer", "v2", AAD) },
  ];
  state.fundSafe = [{ ...SAFE, addressSeal: sealWith(key, SAFE) }];
  state.writes = 0;
}

function expectAllUnder(key: Buffer) {
  const fund = state.fund[0]!;
  expect(decryptWith(key, fund.tokenMinterPrivateKeyEnc as string)).toBe("plain-minter");
  expect(decryptWith(key, fund.citizenPayApiKeyEnc as string)).toBe("plain-api");
  expect(decryptWith(key, state.fundSigner[0]!.privateKeyEnc as string, AAD)).toBe("plain-signer");
  expect(sealMatches(key, SAFE, state.fundSafe[0]!.addressSeal as string)).toBe(true);
}

/** Everything that must not appear in a result or a log line right now. */
function sensitive(): string[] {
  const cells = [...state.fund, ...state.fundSigner, ...state.fundSafe].flatMap((r) =>
    Object.entries(r)
      .filter(([k, v]) => (k.endsWith("Enc") || k === "addressSeal") && typeof v === "string")
      .map(([, v]) => (v as string).slice(3)),
  );
  const keys = [A, B, OTHER].flatMap((k) => [k.toString("hex"), k.toString("base64")]);
  return [...cells, ...keys, "plain-"];
}

let output: string[];
let seen: string[];

/** Runs `fn`, keeping its result and the cells before and after for the last check. */
async function run<T>(fn: () => Promise<T>): Promise<T> {
  seen.push(...sensitive());
  const result = await fn();
  seen.push(...sensitive());
  output.push(JSON.stringify(result));
  return result;
}

beforeEach(() => {
  output = [];
  seen = [];
  vi.stubEnv("APP_CRED_KEY", A.toString("hex"));
  vi.stubEnv("APP_CRED_KEY_PREVIOUS", B.toString("hex"));
  vi.stubEnv("APP_CRED_KEY_PRIMARY", "previous");
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      output.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // Holds for every test: results and log lines carry no key, cell or seal.
  const text = output.join("\n");
  expect(seen.filter((s) => text.includes(s))).toEqual([]);
});

const zero = { onTarget: 0, remaining: 0, failed: 0, skippedSeals: 0 };

describe("reencryptStep with key roles", () => {
  it("moves cells to the promoted key, then writes nothing, and back without the switch", async () => {
    seed(A);
    const moved = { kind: "ok", done: true, reencrypted: 4, remaining: 0, skippedSeals: 0 };
    expect(await run(() => reencryptStep())).toEqual(moved);
    expectAllUnder(B);
    expect(state.writes).toBe(4);

    expect(await run(() => reencryptStep())).toEqual({ ...moved, reencrypted: 0 });
    expect(state.writes).toBe(4);

    vi.stubEnv("APP_CRED_KEY_PRIMARY", "");
    expect(await run(() => reencryptStep())).toEqual(moved);
    expectAllUnder(A);
  });

  it("finishes a run that stopped half way", async () => {
    seed(A);
    expect(await run(() => reencryptStep(1))).toMatchObject({ done: false, reencrypted: 1, remaining: 3 });
    expect(await run(() => reencryptStatus())).toMatchObject({ onTarget: 1, remaining: 3 });
    expect(await run(() => reencryptStep())).toMatchObject({ done: true, reencrypted: 3 });
    expectAllUnder(B);
  });

  it("writes nothing while a cell opens with neither key", async () => {
    seed(A);
    state.fund[0]!.citizenPayApiKeyEnc = encryptWith(OTHER, "plain-other", "v1");
    expect(await run(() => reencryptStep())).toEqual({ kind: "failed", remaining: 3, failed: 1 });
    expect(state.writes).toBe(0);
  });
});

describe("reencryptStatus", () => {
  it("counts against the target key and writes nothing", async () => {
    seed(A);
    const before = JSON.stringify(state);
    expect(await run(() => reencryptStatus())).toEqual({
      ...zero, target: "APP_CRED_KEY_PREVIOUS", promoted: true, problem: null, remaining: 4,
    });
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "");
    expect(await run(() => reencryptStatus())).toEqual({
      ...zero, target: "APP_CRED_KEY", promoted: false, problem: null, onTarget: 4,
    });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("counts unreadable cells and unknown seals", async () => {
    seed(A);
    state.fund[0]!.citizenPayApiKeyEnc = encryptWith(OTHER, "plain-other", "v1");
    state.fundSafe[0]!.addressSeal = sealWith(OTHER, SAFE);
    expect(await run(() => reencryptStatus())).toMatchObject({
      problem: null, onTarget: 0, remaining: 2, failed: 1, skippedSeals: 1,
    });
  });

  it("works with one key", async () => {
    seed(A);
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "");
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");
    expect(await run(() => reencryptStatus())).toMatchObject({ problem: null, onTarget: 4, remaining: 0 });
  });
});

describe("configuration problems", () => {
  it.each([
    ["primary_value", B.toString("hex"), "other"],
    ["previous_missing", "", "previous"],
    ["previous_malformed", "not-hex", "previous"],
    ["same_key", A.toString("hex"), "previous"],
    ["keys", "not-hex", ""],
  ])("%s: reported by the status, misconfigured for the step", async (problem, previous, primary) => {
    seed(A);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", previous);
    vi.stubEnv("APP_CRED_KEY_PRIMARY", primary);
    expect(await run(() => reencryptStatus())).toEqual({
      ...zero, target: "APP_CRED_KEY", promoted: false, problem,
    });
    expect(await run(() => reencryptStep())).toEqual({ kind: "misconfigured" });
    expect(state.writes).toBe(0);
  });
});
