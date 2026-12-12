// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { TRANSFER_TOPIC, type TxReceiptWithLogs } from "@/services/token/userop";

import {
  receiptHasMint,
  resolveOperation,
  UNKNOWN_HASH_GIVE_UP_MS,
  type ResolveDeps,
} from "./resolve";

// A mint is only CONFIRMED when the fund token logged Transfer(0x0 → account,
// amount): a bundle can mine with status 1 while the Safe's module call minted
// nothing (the minter Safe lost MINTER_ROLE), which the old status cron took
// as success.

const TOKEN = "0x601D2Dc12bE367d1653d803827875c2Bcaeb4A20";
const TO = "0xD006df450b27ee3cDa6EaDa2c41B5E80F2f08874";
const ZERO = "0x" + "0".repeat(64);
const topic = (a: string) => "0x" + a.toLowerCase().slice(2).padStart(64, "0");
const amountHex = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");

function receipt(over: Partial<TxReceiptWithLogs> = {}): TxReceiptWithLogs {
  return {
    transactionHash: "0xmined",
    status: "success",
    logs: [
      {
        address: TOKEN.toLowerCase(),
        topics: [TRANSFER_TOPIC, ZERO, topic(TO)],
        data: amountHex(BigInt(150000000)),
      },
    ],
    ...over,
  };
}

const input = {
  chainId: 100,
  hash: "0xuserop",
  type: "MINT",
  token: TOKEN,
  account: TO,
  amountUnits: BigInt(150000000),
};

function deps(over: Partial<ResolveDeps>): ResolveDeps {
  return {
    resolveUserOp: vi.fn(async () => ({ status: "success" as const, txHash: "0xmined" as `0x${string}` })),
    receipt: vi.fn(async () => receipt()),
    ...over,
  };
}

describe("receiptHasMint", () => {
  it("finds the Transfer from 0x0 to the account for the exact amount", () => {
    expect(receiptHasMint(receipt(), TOKEN, TO, BigInt(150000000))).toBe(true);
  });
  it("rejects another amount, another recipient, another token, or a plain transfer", () => {
    expect(receiptHasMint(receipt(), TOKEN, TO, BigInt(75000000))).toBe(false);
    expect(receiptHasMint(receipt(), TOKEN, "0x0000000000000000000000000000000000000001", BigInt(150000000))).toBe(false);
    expect(receiptHasMint(receipt(), "0x5815E61eF72c9E6107b5c5A05FD121F334f7a7f1", TO, BigInt(150000000))).toBe(false);
    const transfer = receipt({
      logs: [{ address: TOKEN, topics: [TRANSFER_TOPIC, topic(TOKEN), topic(TO)], data: amountHex(BigInt(150000000)) }],
    });
    expect(receiptHasMint(transfer, TOKEN, TO, BigInt(150000000))).toBe(false);
  });
});

describe("resolveOperation", () => {
  it("confirms a mint whose mined tx carries the Transfer, with the mined hash", async () => {
    await expect(resolveOperation(input, deps({}))).resolves.toEqual({ kind: "confirmed", txHash: "0xmined" });
  });

  it("fails a mint that mined with status 1 but minted nothing (minter role missing)", async () => {
    const out = await resolveOperation(input, deps({ receipt: vi.fn(async () => receipt({ logs: [] })) }));
    expect(out.kind).toBe("failed");
    if (out.kind === "failed") expect(out.message).toMatch(/minted nothing/);
  });

  it("fails a reverted tx and a reverted / timed out userop", async () => {
    expect((await resolveOperation(input, deps({ receipt: vi.fn(async () => receipt({ status: "reverted" })) }))).kind).toBe("failed");
    expect((await resolveOperation(input, deps({ resolveUserOp: vi.fn(async () => ({ status: "reverted" as const, txHash: null })) }))).kind).toBe("failed");
    expect((await resolveOperation(input, deps({ resolveUserOp: vi.fn(async () => ({ status: "timeout" as const, txHash: null })) }))).kind).toBe("failed");
  });

  it("stays pending while the bundler has not settled, and never times out by itself", async () => {
    const out = await resolveOperation(
      input,
      deps({
        resolveUserOp: vi.fn(async () => ({ status: "submitted" as const, txHash: null })),
      }),
    );
    expect(out).toEqual({ kind: "pending" });
  });

  it("reads an unknown hash as a mined tx (a row that already holds the settlement hash)", async () => {
    const r = vi.fn(async () => receipt({ transactionHash: "0xuserop" }));
    const out = await resolveOperation(
      input,
      deps({ resolveUserOp: vi.fn(async () => ({ status: "pending" as const, txHash: null })), receipt: r }),
    );
    expect(r).toHaveBeenCalledWith({ chainId: 100, txHash: "0xuserop" });
    expect(out).toEqual({ kind: "confirmed", txHash: "0xuserop" });
  });

  it("stays pending when the node does not show the mined tx yet", async () => {
    expect(await resolveOperation(input, deps({ receipt: vi.fn(async () => null) }))).toEqual({ kind: "pending" });
  });

  it("judges a timed out userop by the tx it names: a mined mint is confirmed, not failed", async () => {
    const out = await resolveOperation(
      input,
      deps({ resolveUserOp: vi.fn(async () => ({ status: "timeout" as const, txHash: "0xmined" as `0x${string}` })) }),
    );
    expect(out).toEqual({ kind: "confirmed", txHash: "0xmined" });
  });

  it("gives up on a hash the bundler never knew, only after UNKNOWN_HASH_GIVE_UP_MS", async () => {
    const unknown = deps({
      resolveUserOp: vi.fn(async () => ({ status: "pending" as const, txHash: null })),
      receipt: vi.fn(async () => null),
    });
    const now = new Date("2026-12-12T12:00:00Z");
    const young = await resolveOperation({ ...input, submittedAt: new Date(now.getTime() - 60_000), now }, unknown);
    expect(young).toEqual({ kind: "pending" });
    const old = await resolveOperation(
      { ...input, submittedAt: new Date(now.getTime() - UNKNOWN_HASH_GIVE_UP_MS - 1), now },
      unknown,
    );
    expect(old.kind).toBe("failed");
    // A known-but-unsettled userop never times out by itself.
    const submitted = await resolveOperation(
      { ...input, submittedAt: new Date(0), now },
      deps({ resolveUserOp: vi.fn(async () => ({ status: "submitted" as const, txHash: null })) }),
    );
    expect(submitted).toEqual({ kind: "pending" });
  });

  it("confirms a burn or transfer on a successful receipt alone", async () => {
    const out = await resolveOperation({ ...input, type: "BURN" }, deps({ receipt: vi.fn(async () => receipt({ logs: [] })) }));
    expect(out).toEqual({ kind: "confirmed", txHash: "0xmined" });
  });
});
