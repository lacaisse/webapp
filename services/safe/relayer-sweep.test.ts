// SPDX-License-Identifier: AGPL-3.0-or-later
// The relayer sweep against a mocked node and database. Signing is real, so
// the assertions read the raw transaction that would be broadcast.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestError, RpcRequestError, keccak256, parseEther, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

vi.mock("server-only", () => ({}));

const KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const FROM = privateKeyToAccount(KEY).address;
const TO = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const GWEI = BigInt(1_000_000_000);

const db = vi.hoisted(() => ({ counts: {} as Record<string, number>, calls: 0, fails: false }));
vi.mock("@/services/db/prisma", () => {
  const model = (name: string) => ({
    count: async (a: { where: { status: string | { in: string[] } } }) => {
      db.calls++;
      if (db.fails) throw new Error("db");
      const s = a.where.status;
      const statuses = typeof s === "string" ? [s] : s.in;
      return statuses.reduce((n, x) => n + (db.counts[`${name}.${x}`] ?? 0), 0);
    },
  });
  return {
    prisma: {
      fundSafe: model("safe"),
      fundSafeTransaction: model("tx"),
      fundConversion: model("conversion"),
    },
  };
});

const node = vi.hoisted(() => ({
  balance: BigInt(0),
  gasPrice: BigInt(0),
  code: undefined as string | undefined,
  latest: 7,
  pending: 7,
  readFails: null as number | null,
  clients: 0,
  sent: [] as { chainId: number; raw: string }[],
  sendError: null as unknown,
  receipt: null as null | ((hash: string) => unknown),
}));
vi.mock("@/services/safe/relayer", async (importOriginal) => {
  const real = await importOriginal<typeof import("./relayer")>();
  const { createWalletClient, custom, parseTransaction } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { celo, gnosis } = await import("viem/chains");
  return {
    relayerAddress: real.relayerAddress,
    publicClientFor: (chainId: number) => {
      node.clients++;
      return {
        getBalance: async () => {
          if (node.readFails === chainId) throw new Error("https://rpc.example/v2/abcdefghijkl");
          return node.balance;
        },
        getGasPrice: async () => node.gasPrice,
        getCode: async () => node.code,
        getTransactionCount: async (a: { blockTag: string }) =>
          a.blockTag === "pending" ? node.pending : node.latest,
        sendRawTransaction: async (a: { serializedTransaction: `0x${string}` }) => {
          node.sent.push({ chainId, raw: a.serializedTransaction });
          if (node.sendError) throw node.sendError;
          const tx = parseTransaction(a.serializedTransaction as `0x02${string}`);
          node.balance -= (tx.value ?? BigInt(0)) + tx.gas! * tx.maxFeePerGas!;
          node.latest++;
          node.pending++;
        },
      };
    },
    walletClientFor: (chainId: number) =>
      createWalletClient({
        account: privateKeyToAccount(process.env.SAFE_RELAYER_PRIVATE_KEY as `0x${string}`),
        chain: chainId === 100 ? gnosis : celo,
        transport: custom({
          request: async ({ method }: { method: string }) => {
            if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
            throw new Error(`unexpected ${method}`);
          },
        }),
      }),
    waitForReceipt: async (_c: unknown, hash: string) =>
      node.receipt ? node.receipt(hash) : { status: "success", transactionHash: hash },
  };
});

import { sweepChain, sweepPreview } from "@/services/safe/relayer-sweep";

const run = (chainId = 100, over: Partial<{ expectedFrom: string; expectedTo: string }> = {}) =>
  sweepChain({ chainId, expectedFrom: FROM, expectedTo: TO, ...over });

const logged: string[] = [];

beforeEach(() => {
  vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", KEY);
  vi.stubEnv("SAFE_RELAYER_SWEEP_TO", TO);
  Object.assign(db, { counts: {}, calls: 0, fails: false });
  Object.assign(node, {
    balance: parseEther("2"),
    gasPrice: GWEI,
    code: undefined,
    latest: 7,
    pending: 7,
    readFails: null,
    clients: 0,
    sent: [],
    sendError: null,
    receipt: null,
  });
  logged.length = 0;
  for (const m of ["info", "warn", "error", "log"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("without SAFE_RELAYER_SWEEP_TO", () => {
  it.each([undefined, "", "  "])("is not configured and reads nothing (%j)", async (value) => {
    vi.stubEnv("SAFE_RELAYER_SWEEP_TO", value);
    expect(await sweepPreview()).toEqual({ configured: false });
    expect(await run()).toEqual({ ok: false, code: "not_configured" });
    expect([db.calls, node.clients, node.sent.length]).toEqual([0, 0, 0]);
  });
});

describe("the destination", () => {
  it.each([
    ["lower case", TO.toLowerCase(), "to_malformed"],
    ["bad checksum", TO.replace("C5", "c5"), "to_malformed"],
    ["zero", `0x${"0".repeat(40)}`, "to_malformed"],
    ["not an address", KEY, "to_malformed"],
    ["the relayer", FROM, "to_is_relayer"],
  ])("refuses %s", async (_name, value, problem) => {
    vi.stubEnv("SAFE_RELAYER_SWEEP_TO", value);
    const preview = await sweepPreview();
    expect(preview).toMatchObject({ configured: true, problem, chains: [] });
    if (problem === "to_malformed") expect(preview).toMatchObject({ to: null });
    expect(await run(100, { expectedTo: value })).toEqual({ ok: false, code: problem });
    expect([node.clients, node.sent.length]).toEqual([0, 0]);
  });

  it("refuses an address with code", async () => {
    node.code = "0xef0100";
    expect(await sweepPreview()).toMatchObject({ problem: null, chains: [{ blocked: "to_has_code" }, { blocked: "to_has_code" }] });
    expect(await run()).toEqual({ ok: false, code: "to_has_code" });
    expect(node.sent).toEqual([]);
  });

  it("names a missing relayer key", async () => {
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", "");
    expect(await sweepPreview()).toMatchObject({ problem: "no_relayer", from: null, to: TO, chains: [] });
    expect(await run()).toEqual({ ok: false, code: "no_relayer" });
  });
});

describe("amounts", () => {
  const fee = BigInt(21_000) * BigInt(2) * GWEI;
  const amounts = (reserve: bigint) => ({
    balanceWei: String(parseEther("2")),
    feeWei: String(fee),
    reserveWei: String(reserve),
    sendWei: String(parseEther("2") - fee - reserve),
    blocked: null,
  });

  it("previews both chains and sends nothing", async () => {
    expect(await sweepPreview()).toEqual({
      configured: true,
      problem: null,
      from: FROM,
      to: TO,
      chains: [
        { chainId: 100, ...amounts(BigInt(0)) },
        { chainId: 42220, ...amounts(parseEther("0.01")) },
      ],
      inFlight: { deploying: 0, executing: 0, conversions: 0 },
      waiting: { activating: 0, pendingTx: 0 },
    });
    expect(node.sent).toEqual([]);
  });

  it.each([
    [100, BigInt(0)],
    [42220, parseEther("0.01")],
  ])("signs exactly the planned transfer on chain %i, once", async (chainId, reserve) => {
    const send = parseEther("2") - fee - reserve;
    const res = await run(chainId);
    expect(node.sent).toHaveLength(1);
    expect(node.sent[0].chainId).toBe(chainId);
    const raw = node.sent[0].raw as `0x02${string}`;
    const tx = parseTransaction(raw);
    expect(tx).toMatchObject({
      type: "eip1559",
      chainId,
      value: send,
      gas: BigInt(21_000),
      maxFeePerGas: BigInt(2) * GWEI,
      maxPriorityFeePerGas: BigInt(2) * GWEI,
      nonce: 7,
    });
    expect(tx.to?.toLowerCase()).toBe(TO.toLowerCase());
    expect(tx.data).toBeUndefined();
    expect(res).toEqual({ ok: true, txHash: keccak256(raw), sentWei: String(send) });
    expect(node.balance).toBe(reserve);
    expect(logged).toEqual([`[relayer-sweep] sent chain ${chainId} tx ${keccak256(raw)} amount ${send}`]);

    // A second run finds nothing worth sending.
    expect(await run(chainId)).toEqual({ ok: false, code: "too_little" });
    expect(node.sent).toHaveLength(1);
  });

  it("sends the balance of the moment, not the previewed one", async () => {
    await sweepPreview();
    node.balance = parseEther("1");
    expect(await run()).toMatchObject({ ok: true, sentWei: String(parseEther("1") - fee) });
  });

  it("stops below 0.001", async () => {
    node.balance = fee + parseEther("0.001") - BigInt(1);
    expect(await sweepPreview()).toMatchObject({ chains: [{ sendWei: "0", blocked: "too_little" }, { sendWei: "0", blocked: "too_little" }] });
    expect(await run()).toEqual({ ok: false, code: "too_little" });
    node.balance += BigInt(1);
    expect(await run()).toMatchObject({ ok: true, sentWei: String(parseEther("0.001")) });
  });
});

describe("the fee ceiling", () => {
  // 21000 * 2 * price reaches 0.05 between these two prices.
  const below = BigInt("1190476190476");
  const above = below + BigInt(1);
  const feeOf = (price: bigint) => BigInt(42_000) * price;

  it.each([
    [100, 0, BigInt(0)],
    [42220, 1, parseEther("0.01")],
  ])("chain %i sends just below it and refuses just above", async (chainId, index, reserve) => {
    expect(feeOf(below) < parseEther("0.05") && feeOf(above) > parseEther("0.05")).toBe(true);

    node.gasPrice = above;
    const high = await sweepPreview();
    expect(high.configured && high.chains[index]).toEqual({
      chainId,
      balanceWei: String(parseEther("2")),
      feeWei: String(feeOf(above)),
      reserveWei: String(reserve),
      sendWei: "0",
      blocked: "fee_high",
    });
    expect(await run(chainId)).toEqual({ ok: false, code: "fee_high" });
    expect(node.sent).toEqual([]);
    expect(logged).toEqual([]);

    node.gasPrice = below;
    const send = String(parseEther("2") - feeOf(below) - reserve);
    const fine = await sweepPreview();
    expect(fine.configured && fine.chains[index]).toMatchObject({ sendWei: send, blocked: null });
    expect(await run(chainId)).toMatchObject({ ok: true, sentWei: send });
    expect(node.sent).toHaveLength(1);
  });

  it("comes after code and a pending nonce, before too little", async () => {
    Object.assign(node, { gasPrice: above, balance: BigInt(0), pending: 8, code: "0x60" });
    expect(await run()).toEqual({ ok: false, code: "to_has_code" });
    node.code = undefined;
    expect(await run()).toEqual({ ok: false, code: "pending_nonce" });
    node.pending = 7;
    expect(await run()).toEqual({ ok: false, code: "fee_high" });
    node.gasPrice = below;
    expect(await run()).toEqual({ ok: false, code: "too_little" });
  });
});

describe("refusals before sending", () => {
  it.each([
    ["safe.DEPLOYING", { deploying: 1, executing: 0, conversions: 0 }],
    ["tx.EXECUTING", { deploying: 0, executing: 1, conversions: 0 }],
    ["conversion.PROPOSED", { deploying: 0, executing: 0, conversions: 1 }],
    ["conversion.READY", { deploying: 0, executing: 0, conversions: 1 }],
    ["conversion.FILLING", { deploying: 0, executing: 0, conversions: 1 }],
  ])("%s is in flight", async (key, inFlight) => {
    db.counts = { [key]: 1 };
    expect(await sweepPreview()).toMatchObject({ inFlight });
    expect(await run()).toEqual({ ok: false, code: "in_flight" });
    expect(node.sent).toEqual([]);
  });

  it("only mentions what waits for people", async () => {
    db.counts = { "safe.ACTIVATING": 2, "tx.PENDING": 3 };
    expect(await sweepPreview()).toMatchObject({ waiting: { activating: 2, pendingTx: 3 } });
    expect(await run()).toMatchObject({ ok: true });
  });

  it("a pending nonce", async () => {
    node.pending = 8;
    expect(await sweepPreview()).toMatchObject({ chains: [{ blocked: "pending_nonce" }, { blocked: "pending_nonce" }] });
    expect(await run()).toEqual({ ok: false, code: "pending_nonce" });
    expect(node.sent).toEqual([]);
  });

  it("other addresses than the computed ones, and other chains", async () => {
    expect(await run(100, { expectedFrom: TO })).toEqual({ ok: false, code: "address_changed" });
    expect(await run(100, { expectedTo: FROM })).toEqual({ ok: false, code: "address_changed" });
    expect(await run(1)).toEqual({ ok: false, code: "unsupported_chain" });
    expect([node.clients, node.sent.length]).toEqual([0, 0]);
  });

  it("what cannot be read, per chain, without the node's message", async () => {
    node.readFails = 42220;
    const preview = await sweepPreview();
    expect(preview).toMatchObject({ chains: [{ blocked: null }, { blocked: "unreadable", sendWei: "0" }] });
    expect(JSON.stringify(preview)).not.toContain("rpc.example");
    expect(await run(42220)).toEqual({ ok: false, code: "unreadable" });
    node.readFails = null;
    node.gasPrice = BigInt(0);
    expect(await run()).toEqual({ ok: false, code: "unreadable" });
    db.fails = true;
    expect(await run()).toEqual({ ok: false, code: "unreadable" });
    expect(node.sent).toEqual([]);
  });
});

describe("after signing", () => {
  const lastHash = () => keccak256(node.sent[node.sent.length - 1].raw as Hex);
  const url = "https://rpc.example/v2/abcdefghijkl";
  const rpcError = (message: string) =>
    new RpcRequestError({ body: {}, url, error: { code: -32000, message } });

  it.each([
    ["insufficient funds for gas * price + value", "insufficient_funds"],
    ["nonce too low", "send_refused"],
    ["unknown transaction type", "send_refused"],
  ])("the node answers %j", async (message, code) => {
    node.sendError = rpcError(message);
    expect(await run()).toEqual({ ok: false, code });
    expect(node.sent).toHaveLength(1);
    expect(logged.join()).not.toMatch(/rpc\.example|abcdefghijkl/);
    expect(logged.join()).not.toContain(KEY.slice(2));
  });

  it.each(["already known", "Known transaction: 0x1"])("the node has it already (%j): the receipt decides", async (message) => {
    node.sendError = rpcError(message);
    expect(await run()).toMatchObject({ ok: true, txHash: lastHash() });
    node.receipt = () => {
      throw new Error(url);
    };
    expect(await run()).toEqual({ ok: false, code: "no_receipt", txHash: lastHash() });
    expect(logged.join()).not.toMatch(/send_refused|rpc\.example/);
  });

  it("no answer: the receipt decides", async () => {
    node.sendError = new HttpRequestError({ url, details: "timeout" });
    expect(await run()).toMatchObject({ ok: true, txHash: keccak256(node.sent[0].raw as Hex) });
    node.balance = parseEther("2");
    node.receipt = () => {
      throw new Error(url);
    };
    expect(await run()).toEqual({ ok: false, code: "no_receipt", txHash: lastHash() });
    expect(logged.join()).not.toContain("rpc.example");
  });

  it("a reverted or replaced transaction is not a success", async () => {
    node.receipt = (hash) => ({ status: "reverted", transactionHash: hash });
    expect(await run()).toEqual({ ok: false, code: "reverted", txHash: lastHash() });
    node.balance = parseEther("2");
    node.receipt = () => ({ status: "success", transactionHash: `0x${"1".repeat(64)}` });
    expect(await run()).toEqual({ ok: false, code: "replaced", txHash: lastHash() });
  });
});
