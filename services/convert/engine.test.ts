// SPDX-License-Identifier: AGPL-3.0-or-later
import { encodeFunctionData, getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The conversion engine end to end against the real Safe core
// (services/safe/proposals.ts on the in-memory Prisma of
// services/safe/test-fake-prisma.ts): quote → start (CoW order posted, first
// proposal) → execution hook → fill polled → continue (second proposal) →
// done. The chain, the CoW orderbook, the relayer, the Safe Transaction
// Service and the signer keys are faked; the legs, the walk, the order math
// and the Safe hashing / batching are real.
vi.mock("server-only", () => ({}));
// The in-memory Prisma plus interactive transactions, with
// pg_advisory_xact_lock as Postgres runs it: one holder per key until its
// transaction ends (`lock.enabled = false` shows what the lock prevents).
const lock = vi.hoisted(() => ({ enabled: true, keys: [] as string[] }));
vi.mock("@/services/db/prisma", async () => {
  const { fake } = await import("@/services/safe/test-fake-prisma");
  const held = new Map<string, Promise<void>>();
  const waiting: (() => void)[] = [];
  const $transaction = async <R,>(fn: (tx: unknown) => Promise<R>): Promise<R> => {
    const releases: (() => void)[] = [];
    const tx = {
      ...fake.prisma,
      $executeRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
        const key = String(values[0]);
        lock.keys.push(key);
        if (!lock.enabled) {
          // No lock: let every transaction reach this point before any goes
          // on, the way two requests on two connections can.
          await new Promise<void>((r) => {
            waiting.push(r);
            if (waiting.length === 2) waiting.splice(0).forEach((w) => w());
          });
          return 1;
        }
        while (held.has(key)) await held.get(key);
        let release = () => {};
        held.set(key, new Promise<void>((r) => (release = () => (held.delete(key), r()))));
        releases.push(release);
        return 1;
      },
    };
    try {
      return await fn(tx);
    } finally {
      releases.forEach((r) => r());
    }
  };
  return { prisma: { ...fake.prisma, $transaction } };
});

const relayer = vi.hoisted(() => ({
  isRelayerConfigured: vi.fn(),
  readSafeState: vi.fn(),
  deploySafe: vi.fn(),
  execSafeTransaction: vi.fn(),
  errorTxHash: vi.fn((e: unknown) => (e as { txHash?: string }).txHash ?? null),
  findSafeExecution: vi.fn(),
  verifyContractSignature: vi.fn(),
  hasContractCode: vi.fn(),
  deployPasskeySigner: vi.fn(),
  predictPasskeySignerAddress: vi.fn(),
  publicClientFor: vi.fn(),
  // Read live before every execution (services/safe/proposals.ts tryExecute).
  readSafeConfig: vi.fn(async () => ({})),
  describeSafeConfigDrift: vi.fn(() => null),
}));
vi.mock("@/services/safe/relayer", () => relayer);

const txService = vi.hoisted(() => ({
  isTxServiceEnabled: vi.fn(),
  proposeTransaction: vi.fn(),
  confirmTransaction: vi.fn(),
  getMultisigTransaction: vi.fn(),
}));
vi.mock("@/services/safe/tx-service", () => txService);

const signer = vi.hoisted(() => ({ findFundSigner: vi.fn(), signSafeTxWithSigner: vi.fn() }));
vi.mock("@/services/safe/signer", () => signer);

const sync = vi.hoisted(() => ({ syncSafe: vi.fn() }));
vi.mock("@/services/safe/sync", () => sync);

const annotate = vi.hoisted(() => ({
  annotateTransaction: vi.fn(),
  ANNOTATION_KINDS: { safeTransfer: "SAFE_TRANSFER", safeConversion: "SAFE_CONVERSION" },
  ANNOTATION_TRIGGERS: { safeTransfer: "SAFE_TRANSFER", safeConversion: "SAFE_CONVERSION" },
}));
vi.mock("@/services/transaction-annotation/annotate", () => annotate);

const cowApi = vi.hoisted(() => ({
  requestQuote: vi.fn(),
  preparedQuoteRequest: vi.fn(),
  preparedOrderRequest: vi.fn(() => ({ method: "POST", url: "https://cow.test/api/v1/orders", headers: {}, body: "{}" })),
  postPreSignOrder: vi.fn(),
  cowApiBaseUrl: vi.fn(() => "https://cow.test"),
}));
vi.mock("@/services/convert/cow-api", () => cowApi);

const chain = vi.hoisted(() => ({
  holderBalance: vi.fn(),
  orderFilledAmount: vi.fn(),
  blockOfTransaction: vi.fn(),
  findSettledTrade: vi.fn(),
  readFeedRound: vi.fn(),
  ORDER_INVALIDATED: BigInt(2) ** BigInt(256) - BigInt(1),
}));
vi.mock("@/services/convert/chain", () => chain);

const displayTokens = vi.hoisted(() => ({ getDisplayTokens: vi.fn() }));
vi.mock("@/services/token/display-tokens", () => displayTokens);

import { MULTISEND_CALL_ONLY_BY_CHAIN } from "@/services/safe/config";
import { withdrawProposal } from "@/services/safe/proposals";
import { decodeMultiSendCallOnly } from "@/services/safe/safe-tx";
import { fake, resetFake } from "@/services/safe/test-fake-prisma";
import type { SafeTxSummary } from "@/services/safe/types";

import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN } from "./assets";
import {
  APP_DATA_HASH,
  erc20ApproveData,
  orderFromJson,
  orderFromQuote,
  orderToJson,
  orderUid,
  setPreSignatureData,
} from "./cow-order";
import {
  ORDER_VALID_FOR_S,
  cancelConversion,
  checkCalls,
  completeStart,
  continueConversion,
  prepareQuote,
  quoteConversion,
  signingRounds,
  startConversion,
} from "./engine";
import { advanceConversions } from "./progress";
import { CONVERTERS, converterById } from "./registry";
import type { Call } from "./types";
import type { Position } from "./walk";

const db = fake.db;
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const A = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const B = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const C = getAddress("0xcccccccccccccccccccccccccccccccccccccccc");
const MSCO = MULTISEND_CALL_ONLY_BY_CHAIN[100];
const EURE = EURE_BY_CHAIN[100];
const { bread: BREAD, wxdai: WXDAI } = BREAD_CONTRACTS_BY_CHAIN[100];
const COW = COW_CONTRACTS_BY_CHAIN[100];
const EXEC_HASH = `0x${"e1".repeat(32)}` as const;
const SETTLE_HASH = `0x${"5e".repeat(32)}` as const;
const NOW = new Date("2026-11-02T12:00:00Z");
const E = (n: string) => BigInt(n) * BigInt("1000000000000000000"); // whole tokens → wei
const IN = E("50"); // 50 EURe
const QUOTED = E("56"); // 56 WXDAI
const MIN = (QUOTED * BigInt(9_950)) / BigInt(10_000); // 55.72 at 0.5 %
const FILLED = E("55") + BigInt("900000000000000000"); // 55.9

const FUND = {
  id: "fund-1",
  tokenChainId: 100,
  tokenAddress: getAddress("0x3333333333333333333333333333333333333333"),
  tokenDecimals: 6,
  tokenSymbol: "CAISSE",
  showNativeBalance: false,
  showEureBalance: true,
};
const DISPLAY = [
  { key: "eure", symbol: "EURe", decimals: 18, address: EURE },
  { key: `custom:${BREAD.toLowerCase()}`, symbol: "BREAD", decimals: 18, address: BREAD },
];

const sigFor = (enc: string) => `0x${enc.slice(-2).repeat(65)}` as `0x${string}`;
let safeId: string;

function seed(opts: { threshold: number; owners: { userId: string; address: string; byte: string }[] }) {
  for (const o of opts.owners) {
    db.user.push({ id: o.userId, name: `User ${o.userId}`, email: `${o.userId}@x.test` });
    db.fundMember.push({ fundId: FUND.id, userId: o.userId, role: "ADMIN" });
    db.fundSigner.push({ id: `signer-${o.userId}`, fundId: FUND.id, userId: o.userId, address: o.address, privateKeyEnc: `enc-${o.byte}` });
  }
  safeId = "safe-1";
  db.fundSafe.push({
    id: safeId,
    fundId: FUND.id,
    name: "Treasury",
    chainId: 100,
    saltNonce: "1",
    address: SAFE,
    threshold: opts.threshold,
    status: "ACTIVE",
    archivedAt: null,
    lastSyncedAt: null,
    configWarning: null,
  });
  for (const o of opts.owners) {
    db.fundSafeOwner.push({ id: `owner-${o.userId}`, safeId, address: o.address, kind: "MEMBER", signerId: `signer-${o.userId}`, label: null, removedAt: null });
  }
  relayer.readSafeState.mockResolvedValue({ deployed: true, owners: opts.owners.map((o) => o.address), threshold: opts.threshold, nonce: 0 });
}

const ONE_OF_ONE = { threshold: 1, owners: [{ userId: "u-a", address: A, byte: "1a" }] };
const TWO_OF_THREE = {
  threshold: 2,
  owners: [
    { userId: "u-a", address: A, byte: "1a" },
    { userId: "u-b", address: B, byte: "1b" },
    { userId: "u-c", address: C, byte: "1c" },
  ],
};

function cowQuote(buyAmount: bigint) {
  return {
    sellAmount: IN - E("0") - BigInt("150000000000000000"),
    feeAmount: BigInt("150000000000000000"),
    buyAmount,
    validTo: Math.floor(NOW.getTime() / 1000) + 1800,
    expiration: new Date(NOW.getTime() + 1800_000),
    id: 7,
  };
}

function summaryOf(i: number) {
  return db.fundSafeTransaction[i].summary as Extract<SafeTxSummary, { kind: "CONVERSION" }>;
}

// A start in both halves: the browser's order post is answered 201 with the
// uid the leg computed (postPreSignOrder is mocked, so any uid does).
const ANSWERED = { status: 201, text: JSON.stringify(`0x${"ab".repeat(56)}`) };
async function startFully(a: Parameters<typeof startConversion>[0]) {
  const out = await startConversion(a);
  if (out.kind === "started") return out.started;
  return completeStart({ fund: a.fund, safeId: a.safeId, userId: a.userId, ticket: out.ticket, relayed: ANSWERED, now: a.now });
}

async function quoteAndStart(converterId: string, amount = "50") {
  const quote = await quoteConversion({ fund: FUND, safeId, converterId, amount, slippageBps: 50, now: NOW });
  const started = await startFully({
    fund: FUND,
    safeId,
    userId: "u-a",
    input: { converterId, amount, minOut: quote.minOut, slippageBps: 50 },
    now: NOW,
  });
  return { quote, started };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_CRED_KEY", "11".repeat(32)); // seals the start ticket
  resetFake();
  relayer.isRelayerConfigured.mockReturnValue(true);
  relayer.execSafeTransaction.mockResolvedValue({ txHash: EXEC_HASH });
  txService.isTxServiceEnabled.mockReturnValue(false);
  signer.signSafeTxWithSigner.mockImplementation(async (s: { privateKeyEnc: string }) => sigFor(s.privateKeyEnc));
  signer.findFundSigner.mockImplementation(
    async (fundId: string, userId: string) => db.fundSigner.find((x) => x.fundId === fundId && x.userId === userId) ?? null,
  );
  sync.syncSafe.mockResolvedValue({ synced: true });
  displayTokens.getDisplayTokens.mockResolvedValue(DISPLAY);
  cowApi.requestQuote.mockResolvedValue(cowQuote(QUOTED));
  cowApi.postPreSignOrder.mockResolvedValue(undefined);
  chain.holderBalance.mockResolvedValue(E("1000"));
  // The chain: nothing filled until a test says so.
  chain.orderFilledAmount.mockResolvedValue(BigInt(0));
  chain.blockOfTransaction.mockResolvedValue(BigInt(1));
  chain.findSettledTrade.mockResolvedValue(null);
  // EUR/USD 1.12, an hour old: 50 EURe are worth 56 WXDAI, the floor 53.2.
  lock.enabled = true;
  lock.keys.length = 0;
  feedAnswers(USD_PER_EUR);
});

const USD_PER_EUR = BigInt(112_000_000);
function feedAnswers(answer: bigint, ageS = 3600, at: Date = NOW) {
  const updatedAt = BigInt(Math.floor(at.getTime() / 1000) - ageS);
  chain.readFeedRound.mockResolvedValue({
    roundId: BigInt(7),
    answer,
    startedAt: updatedAt,
    updatedAt,
    answeredInRound: BigInt(7),
    decimals: 8,
  });
}

// The order filled on chain: the settlement contract took the whole sell
// amount, and its Trade event says what arrived.
function filledOnChain(buyAmount: bigint) {
  chain.orderFilledAmount.mockResolvedValue(IN);
  chain.findSettledTrade.mockResolvedValue({ sellAmount: IN, buyAmount, feeAmount: BigInt(0), txHash: SETTLE_HASH, blockNumber: BigInt(2) });
}

describe("a quote the admin's browser fetches", () => {
  const PREPARED = { method: "POST" as const, url: "https://cow.test/api/v1/quote", headers: {}, body: "{}" };
  const RELAYED = { status: 200, text: '{"quote":{}}' };

  it("prepareQuote is the swap leg's request on the Safe's address and the exact legs' pass-through", async () => {
    seed({ threshold: 1, owners: [{ userId: "u-a", address: "0x00000000000000000000000000000000000000Aa", byte: "aa" }] });
    cowApi.preparedQuoteRequest.mockReturnValue(PREPARED);
    expect(await prepareQuote({ fund: FUND, safeId, converterId: "bread-eure", amount: "50", slippageBps: 50, now: NOW })).toEqual(PREPARED);
    expect(cowApi.preparedQuoteRequest).toHaveBeenCalledWith(
      100,
      expect.objectContaining({ sellToken: WXDAI, buyToken: EURE, owner: getAddress(String(db.fundSafe[0].address)), sellAmountBeforeFee: IN }),
    );
    await expect(prepareQuote({ fund: FUND, safeId, converterId: "eure-bread", amount: "0", slippageBps: 50, now: NOW })).rejects.toMatchObject({ code: "amount" });
  });

  it("the relayed answer reaches the swap leg's quote, on the quote and again on start", async () => {
    seed({ threshold: 1, owners: [{ userId: "u-a", address: "0x00000000000000000000000000000000000000Aa", byte: "aa" }] });
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW, relayed: RELAYED });
    expect(cowApi.requestQuote).toHaveBeenLastCalledWith(100, expect.objectContaining({ sellAmountBeforeFee: IN }), { relayed: RELAYED, now: NOW });
    await startConversion({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { converterId: "eure-bread", amount: "50", minOut: quote.minOut, slippageBps: 50, relayed: RELAYED },
      now: NOW,
    });
    expect(cowApi.requestQuote).toHaveBeenCalledTimes(2);
    expect(cowApi.requestQuote).toHaveBeenLastCalledWith(100, expect.anything(), { relayed: RELAYED, now: NOW });
    // Without one, the leg calls out itself.
    await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    expect(cowApi.requestQuote).toHaveBeenLastCalledWith(100, expect.anything(), { relayed: undefined, now: NOW });
  });
});

describe("the order post the admin's browser carries (start → relay → completeStart)", () => {
  const ORDER_REQ = { method: "POST" as const, url: "https://cow.test/api/v1/orders", headers: {}, body: '{"kind":"sell"}' };
  const input = (minOut: string) => ({ converterId: "eure-bread", amount: "50", minOut, slippageBps: 50 });

  it("stops after the quote with the post to make and a sealed ticket; nothing posted, nothing written", async () => {
    seed(ONE_OF_ONE);
    cowApi.preparedOrderRequest.mockReturnValue(ORDER_REQ);
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    const out = await startConversion({ fund: FUND, safeId, userId: "u-a", input: input(quote.minOut), now: NOW });
    expect(out.kind).toBe("relay");
    if (out.kind !== "relay") throw new Error("unreachable");
    expect(out.request).toEqual(ORDER_REQ);
    expect(cowApi.preparedOrderRequest).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 100, owner: getAddress(String(db.fundSafe[0].address)), order: expect.objectContaining({ sellAmount: IN, buyAmount: MIN }) }),
    );
    expect(out.ticket).toMatch(/^v2:/); // sealed, bound to fund + Safe + admin
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled();
    expect(db.fundConversion).toHaveLength(0);
    expect(db.fundSafeTransaction).toHaveLength(0);

    // The answer comes back: the leg reads it (no call of its own), the row
    // and the proposal follow as a one-shot start would have made them.
    const started = await completeStart({ fund: FUND, safeId, userId: "u-a", ticket: out.ticket, relayed: ANSWERED, now: NOW });
    expect(cowApi.postPreSignOrder).toHaveBeenCalledTimes(1);
    expect(cowApi.postPreSignOrder.mock.calls[0][1]).toEqual(ANSWERED);
    expect(cowApi.postPreSignOrder.mock.calls[0][0]).toMatchObject({ chainId: 100, order: expect.objectContaining({ sellAmount: IN, buyAmount: MIN }) });
    expect(db.fundConversion).toHaveLength(1);
    expect(db.fundConversion[0]).toMatchObject({ id: started.conversionId, status: "FILLING", minOut: MIN.toString(), expectedOut: QUOTED.toString() }); // 1-of-1: the proposal ran at once
    expect(summaryOf(0)).toMatchObject({ kind: "CONVERSION", step: 1, label: "swap" });
    expect(cowApi.requestQuote).toHaveBeenCalledTimes(2); // the quote, the start; none on completion
  });

  it("with no answer (the browser could not post) the server posts itself", async () => {
    seed(ONE_OF_ONE);
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    const out = await startConversion({ fund: FUND, safeId, userId: "u-a", input: input(quote.minOut), now: NOW });
    if (out.kind !== "relay") throw new Error("expected a relay");
    await completeStart({ fund: FUND, safeId, userId: "u-a", ticket: out.ticket, relayed: null, now: NOW });
    expect(cowApi.postPreSignOrder.mock.calls[0][1]).toBeNull();
    expect(db.fundConversion).toHaveLength(1);
  });

  it("refuses a ticket from another admin, an altered one, and one past its five minutes", async () => {
    seed({ threshold: 1, owners: [{ userId: "u-a", address: "0x00000000000000000000000000000000000000Aa", byte: "aa" }] });
    db.fundMember.push({ fundId: FUND.id, userId: "u-b", role: "ADMIN" });
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    const out = await startConversion({ fund: FUND, safeId, userId: "u-a", input: input(quote.minOut), now: NOW });
    if (out.kind !== "relay") throw new Error("expected a relay");
    await expect(completeStart({ fund: FUND, safeId, userId: "u-b", ticket: out.ticket, relayed: ANSWERED, now: NOW })).rejects.toMatchObject({ code: "invalid_state" });
    const altered = out.ticket.slice(0, -4) + (out.ticket.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(completeStart({ fund: FUND, safeId, userId: "u-a", ticket: altered, relayed: ANSWERED, now: NOW })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      completeStart({ fund: FUND, safeId, userId: "u-a", ticket: out.ticket, relayed: ANSWERED, now: new Date(NOW.getTime() + 5 * 60_000 + 1) }),
    ).rejects.toMatchObject({ code: "quote_moved" });
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled();
    expect(db.fundConversion).toHaveLength(0);
  });
});

describe("registry", () => {
  it("EURe → BREAD takes two proposals, BREAD → EURe one", () => {
    expect(CONVERTERS.map((c) => [c.id, signingRounds(c)])).toEqual([
      ["eure-bread", 2],
      ["bread-eure", 1],
    ]);
  });
});

describe("EURe → BREAD on a 1-of-1 Safe", () => {
  it("quote → order posted + batch[approve, presign] executed → FILLING → fill → READY → batch[unwrap, mint] → DONE", async () => {
    seed(ONE_OF_ONE);

    const { quote, started } = await quoteAndStart("eure-bread");
    expect(quote).toMatchObject({
      converterId: "eure-bread",
      from: { symbol: "EURe", amount: "50" },
      to: { symbol: "BREAD", expected: "56", min: "55.72" },
      amountIn: IN.toString(),
      minOut: MIN.toString(),
      rounds: 2,
    });

    // The order: the whole input sold, the accepted minimum, a week's validity.
    expect(cowApi.postPreSignOrder).toHaveBeenCalledTimes(1);
    const posted = cowApi.postPreSignOrder.mock.calls[0][0];
    expect(posted.owner).toBe(SAFE);
    expect(posted.order).toMatchObject({
      sellToken: EURE,
      buyToken: WXDAI,
      receiver: SAFE,
      sellAmount: IN,
      buyAmount: MIN,
      feeAmount: BigInt(0),
      kind: "sell",
      partiallyFillable: false,
      appData: APP_DATA_HASH,
      validTo: Math.floor(NOW.getTime() / 1000) + ORDER_VALID_FOR_S,
    });
    expect(posted.uid).toBe(orderUid(100, COW.settlement, posted.order, SAFE));

    // Proposal 1: a MultiSendCallOnly batch of approve + presign, executed at once.
    expect(started.proposal.executed).toBe(true);
    const tx1 = db.fundSafeTransaction[0];
    expect(tx1).toMatchObject({ kind: "CONVERSION", operation: 1, to: MSCO, status: "EXECUTED", conversionId: started.conversionId });
    const inner1 = decodeMultiSendCallOnly(tx1.data as `0x${string}`);
    expect(inner1.map((c) => [c.to, c.value])).toEqual([
      [EURE, BigInt(0)],
      [COW.settlement, BigInt(0)],
    ]);
    expect(summaryOf(0)).toMatchObject({
      kind: "CONVERSION",
      converterId: "eure-bread",
      step: 1,
      steps: 2,
      label: "swap",
      from: { symbol: "EURe", amount: "50" },
      to: { symbol: "BREAD", minAmount: "55.72" },
      calls: [
        { to: EURE, label: "approve" },
        { to: COW.settlement, label: "presign" },
      ],
    });

    // The execution hook moved the conversion to FILLING.
    const row = () => db.fundConversion.find((c) => c.id === started.conversionId)!;
    expect(row()).toMatchObject({ status: "FILLING", round: 1, amountOut: null, minOut: MIN.toString() });

    // The cron: the order filled; the chain confirms the Trade.
    filledOnChain(FILLED);
    const tick = await advanceConversions(new Date(NOW.getTime() + 60_000));
    expect(tick).toMatchObject({ polled: 1, filled: 1, errors: [] });
    expect(chain.orderFilledAmount).toHaveBeenCalledWith({ chainId: 100, orderUid: posted.uid });
    expect(chain.blockOfTransaction).toHaveBeenCalledWith({ chainId: 100, txHash: EXEC_HASH });
    expect(chain.findSettledTrade).toHaveBeenCalledWith({ chainId: 100, owner: SAFE, orderUid: posted.uid, fromBlock: BigInt(1) });
    expect(row().status).toBe("READY");

    // An owner continues: the mint, sized to the fill, as proposal 2.
    chain.holderBalance.mockResolvedValue(FILLED);
    const second = await continueConversion({ fund: FUND, safeId, userId: "u-a", conversionId: started.conversionId, now: NOW });
    expect(second.executed).toBe(true);
    expect(chain.holderBalance).toHaveBeenLastCalledWith({ chainId: 100, holder: SAFE, token: WXDAI });
    const tx2 = db.fundSafeTransaction[1];
    expect(tx2).toMatchObject({ kind: "CONVERSION", operation: 1, to: MSCO, status: "EXECUTED", conversionId: started.conversionId });
    expect(decodeMultiSendCallOnly(tx2.data as `0x${string}`).map((c) => [c.to, c.value])).toEqual([
      [WXDAI, BigInt(0)],
      [BREAD, FILLED],
    ]);
    expect(summaryOf(1)).toMatchObject({
      step: 2,
      steps: 2,
      label: "mint",
      calls: [
        { to: WXDAI, label: "unwrap" },
        { to: BREAD, label: "mint", value: FILLED.toString() },
      ],
    });
    expect(row()).toMatchObject({ status: "DONE", round: 2, amountOut: FILLED.toString() });
    expect(row().completedAt).toBeInstanceOf(Date);

    // Both executed batches and the fill's settlement are annotated like a
    // transfer from the Safe, in the order they happened.
    expect(annotate.annotateTransaction.mock.calls.map(([c]) => c.txHash)).toEqual([EXEC_HASH, SETTLE_HASH, EXEC_HASH]);
    for (const [call] of annotate.annotateTransaction.mock.calls) {
      expect(call).toMatchObject({ fundId: FUND.id, kind: "SAFE_CONVERSION", trigger: "SAFE_CONVERSION", triggeredByUserId: "u-a" });
    }
  });

  it("refuses to start when the fresh minimum is below what the user accepted, writing nothing", async () => {
    seed(ONE_OF_ONE);
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    cowApi.requestQuote.mockResolvedValue(cowQuote(E("55"))); // the market moved
    await expect(
      startFully({ fund: FUND, safeId, userId: "u-a", input: { converterId: "eure-bread", amount: "50", minOut: quote.minOut, slippageBps: 50 }, now: NOW }),
    ).rejects.toMatchObject({ code: "quote_moved" });
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled();
    expect(db.fundConversion).toHaveLength(0);
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("a slight downtick within the accepted minimum still starts, at that minimum", async () => {
    seed(ONE_OF_ONE);
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    cowApi.requestQuote.mockResolvedValue(cowQuote(E("55") + BigInt("900000000000000000"))); // 55.9 expected, above the 55.72 accepted
    await startFully({ fund: FUND, safeId, userId: "u-a", input: { converterId: "eure-bread", amount: "50", minOut: quote.minOut, slippageBps: 50 }, now: NOW });
    expect(cowApi.postPreSignOrder.mock.calls[0][0].order.buyAmount).toBe(MIN);
    expect(db.fundConversion[0].minOut).toBe(MIN.toString());
  });

  it("posts no less than the accepted minimum when the fresh quote is better", async () => {
    seed(ONE_OF_ONE);
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    cowApi.requestQuote.mockResolvedValue(cowQuote(E("57")));
    await startFully({ fund: FUND, safeId, userId: "u-a", input: { converterId: "eure-bread", amount: "50", minOut: quote.minOut, slippageBps: 50 }, now: NOW });
    const freshMin = (E("57") * BigInt(9_950)) / BigInt(10_000);
    expect(cowApi.postPreSignOrder.mock.calls[0][0].order.buyAmount).toBe(freshMin);
    expect(db.fundConversion[0].minOut).toBe(freshMin.toString());
  });

  it("refuses to start when the Safe does not hold the input", async () => {
    seed(ONE_OF_ONE);
    chain.holderBalance.mockResolvedValue(E("10"));
    await expect(quoteAndStart("eure-bread")).rejects.toMatchObject({ code: "funds_moved" });
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled();
    expect(db.fundConversion).toHaveLength(0);
  });

  it("refuses a pair the fund does not show, and a bad amount", async () => {
    seed(ONE_OF_ONE);
    displayTokens.getDisplayTokens.mockResolvedValue([DISPLAY[0]]); // no BREAD
    await expect(quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW })).rejects.toMatchObject({ code: "no_pair" });
    displayTokens.getDisplayTokens.mockResolvedValue(DISPLAY);
    await expect(quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "0", slippageBps: 50, now: NOW })).rejects.toMatchObject({ code: "amount" });
    await expect(quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "1.0000000000000000001", slippageBps: 50, now: NOW })).rejects.toMatchObject({ code: "amount" });
  });

  it("an order unfilled past its validity ends the conversion EXPIRED; one invalidated on chain, or filled below the minimum, ends it FAILED", async () => {
    seed(ONE_OF_ONE);
    const { started } = await quoteAndStart("eure-bread");
    // Nothing filled, a week and the grace gone by: the contract will not settle it any more.
    const pastValidity = new Date(NOW.getTime() + ORDER_VALID_FOR_S * 1000 + 11 * 60_000);
    await advanceConversions(pastValidity);
    expect(db.fundConversion.find((c) => c.id === started.conversionId)).toMatchObject({ status: "EXPIRED" });

    resetFake();
    seed(ONE_OF_ONE);
    const invalidated = await quoteAndStart("eure-bread");
    chain.orderFilledAmount.mockResolvedValue(chain.ORDER_INVALIDATED);
    expect((await advanceConversions(NOW)).failed).toBe(1);
    expect(db.fundConversion.find((c) => c.id === invalidated.started.conversionId)).toMatchObject({ status: "FAILED" });
    expect(db.fundConversion[0].errorMessage).toMatch(/invalidated/);

    resetFake();
    seed(ONE_OF_ONE);
    const again = await quoteAndStart("eure-bread");
    filledOnChain(E("50"));
    const tick = await advanceConversions(NOW);
    expect(tick.failed).toBe(1);
    expect(db.fundConversion.find((c) => c.id === again.started.conversionId)).toMatchObject({ status: "FAILED" });
    expect(db.fundConversion[0].errorMessage).toMatch(/below the order minimum/);
  });

  it("a pending order is left alone; a fill whose Trade log the RPC has not served yet too", async () => {
    seed(ONE_OF_ONE);
    const { started } = await quoteAndStart("eure-bread");
    expect(await advanceConversions(NOW)).toMatchObject({ polled: 1, filled: 0 });
    expect(chain.findSettledTrade).not.toHaveBeenCalled();
    chain.orderFilledAmount.mockResolvedValue(IN);
    chain.findSettledTrade.mockResolvedValue(null);
    expect(await advanceConversions(NOW)).toMatchObject({ polled: 1, filled: 0 });
    expect(db.fundConversion.find((c) => c.id === started.conversionId)).toMatchObject({ status: "FILLING" });
  });
});

describe("BREAD → EURe on a 1-of-1 Safe", () => {
  it("one batch[burn, wrap, approve, presign] → FILLING → fill → DONE", async () => {
    seed(ONE_OF_ONE);
    const { quote, started } = await quoteAndStart("bread-eure");
    expect(quote).toMatchObject({ from: { symbol: "BREAD", amount: "50" }, to: { symbol: "EURe" }, rounds: 1 });
    expect(chain.holderBalance).toHaveBeenCalledWith({ chainId: 100, holder: SAFE, token: BREAD });

    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({ kind: "CONVERSION", operation: 1, to: MSCO, status: "EXECUTED" });
    expect(decodeMultiSendCallOnly(tx.data as `0x${string}`).map((c) => [c.to, c.value])).toEqual([
      [BREAD, BigInt(0)],
      [WXDAI, IN], // wrap carries the burnt xDAI
      [WXDAI, BigInt(0)], // approve
      [COW.settlement, BigInt(0)], // presign
    ]);
    expect(summaryOf(0)).toMatchObject({ step: 1, steps: 1, calls: [{ label: "burn" }, { label: "wrap" }, { label: "approve" }, { label: "presign" }] });
    const posted = cowApi.postPreSignOrder.mock.calls[0][0];
    expect(posted.order).toMatchObject({ sellToken: WXDAI, buyToken: EURE, sellAmount: IN });

    const row = () => db.fundConversion.find((c) => c.id === started.conversionId)!;
    expect(row().status).toBe("FILLING");
    // Both legs recorded the batch: the burn is done, the swap waits.
    const state = row().state as { legs: { results: { kind: string }[] }[] };
    expect(state.legs.map((l) => l.results.map((r) => r.kind))).toEqual([["calls"], ["api", "calls"]]);

    filledOnChain(FILLED);
    await advanceConversions(NOW);
    expect(row()).toMatchObject({ status: "DONE", amountOut: FILLED.toString() });
  });
});

describe("multisig: a proposal that waits, is withdrawn, or whose hook was missed", () => {
  it("stays PROPOSED while signatures are collected; withdrawing hands it back to READY; READY can be cancelled", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    expect(started.proposal.executed).toBe(false);
    const row = () => db.fundConversion.find((c) => c.id === started.conversionId)!;
    expect(row().status).toBe("PROPOSED");
    expect(db.fundSafeTransaction[0].status).toBe("PENDING");

    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(row().status).toBe("READY");

    // FILLING cannot be cancelled (an order is out); READY can.
    await cancelConversion({ fund: FUND, safeId, conversionId: started.conversionId, now: NOW });
    expect(row()).toMatchObject({ status: "CANCELLED" });
    await expect(cancelConversion({ fund: FUND, safeId, conversionId: started.conversionId })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(continueConversion({ fund: FUND, safeId, userId: "u-a", conversionId: started.conversionId })).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("continuing re-proposes the same batch (the order is still out) and counts the round", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    const res = await continueConversion({ fund: FUND, safeId, userId: "u-b", conversionId: started.conversionId, now: NOW });
    expect(res.executed).toBe(false);
    expect(cowApi.postPreSignOrder).toHaveBeenCalledTimes(1); // not posted again
    expect(db.fundSafeTransaction).toHaveLength(1);
    expect(summaryOf(0)).toMatchObject({ step: 2, label: "swap" });
    expect(db.fundConversion[0]).toMatchObject({ status: "PROPOSED", round: 2 });
  });

  it("refuses to re-propose a batch whose order has run out, ending the conversion EXPIRED", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    const late = new Date(NOW.getTime() + 8 * 86_400_000); // past the week the order is valid
    await expect(
      continueConversion({ fund: FUND, safeId, userId: "u-b", conversionId: started.conversionId, now: late }),
    ).rejects.toMatchObject({ code: "expired" });
    expect(db.fundConversion[0]).toMatchObject({ status: "EXPIRED", completedAt: late });
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(cowApi.postPreSignOrder).toHaveBeenCalledTimes(1);
  });

  it("a mint step proposed after the fill depends on no order: it goes ahead however late, with no validity on its card", async () => {
    seed(ONE_OF_ONE);
    const { started } = await quoteAndStart("eure-bread");
    filledOnChain(FILLED);
    await advanceConversions(new Date(NOW.getTime() + 60_000));
    expect(db.fundConversion[0].status).toBe("READY");

    const late = new Date(NOW.getTime() + 8 * 86_400_000);
    const second = await continueConversion({ fund: FUND, safeId, userId: "u-a", conversionId: started.conversionId, now: late });
    expect(second.executed).toBe(true);
    expect(summaryOf(1)).toMatchObject({ step: 2, label: "mint" });
    expect(summaryOf(1)).not.toHaveProperty("validUntil");
    expect(db.fundConversion[0]).toMatchObject({ status: "DONE", amountOut: FILLED.toString() });
  });

  it("the cron repairs a PROPOSED row whose proposal executed (hook missed) or vanished", async () => {
    seed(ONE_OF_ONE);
    const { started } = await quoteAndStart("eure-bread");
    const row = db.fundConversion.find((c) => c.id === started.conversionId)!;
    expect(row.status).toBe("FILLING");
    // Pretend the hook never ran: back to PROPOSED with the batch unrecorded.
    const state = row.state as { legs: { results: unknown[] }[] };
    state.legs[0].results = state.legs[0].results.filter((r) => (r as { kind: string }).kind === "api");
    Object.assign(row, { status: "PROPOSED", updatedAt: new Date(NOW.getTime() - 10 * 60_000) });
    const tick = await advanceConversions(NOW);
    expect(tick.repaired).toBe(1);
    expect(row.status).toBe("FILLING");

    // And a PROPOSED row with no proposal left at all: READY.
    Object.assign(row, { status: "PROPOSED", round: 2, updatedAt: new Date(NOW.getTime() - 10 * 60_000) });
    await advanceConversions(NOW);
    expect(row.status).toBe("READY");
  });
});

describe("checkCalls", () => {
  const converter = converterById("eure-bread");
  const ERC20_TRANSFER_ABI = [
    {
      type: "function",
      name: "transfer",
      stateMutability: "nonpayable",
      inputs: [
        { name: "to", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [{ name: "", type: "bool" }],
    },
  ] as const;
  const UID = `0x${"ab".repeat(56)}` as const;
  const approve = (to: `0x${string}`, spender: `0x${string}`, amount: bigint): Call => ({ to, value: BigInt(0), data: erc20ApproveData(spender, amount), label: "approve" });
  const presign = (to: `0x${string}`, uid: `0x${string}` = POSTED_UID, on = true): Call => ({
    to,
    value: BigInt(0),
    data: setPreSignatureData(uid, on),
    label: "presign",
  });
  const ORDER = orderToJson(
    orderFromQuote({
      sellToken: EURE,
      buyToken: WXDAI,
      receiver: SAFE,
      quote: { sellAmount: IN, feeAmount: BigInt(0), buyAmount: QUOTED },
      buyAmount: MIN,
      validTo: Math.floor(NOW.getTime() / 1000) + 3600,
    }),
  );
  const POSTED_UID = orderUid(100, COW.settlement, orderFromJson(ORDER), SAFE);
  const check = (calls: Call[], orders = [ORDER]) => {
    const position: Position = { legIndex: 0, appliesTo: [0], amountIn: IN, step: { kind: "calls", label: "swap", calls } };
    return () => checkCalls({ converter, chainId: 100, holder: SAFE, position, orders });
  };
  const refused = expect.objectContaining({ code: "contract_refused" });

  it("passes the swap batch: the exact approval to the vault relayer, then the presign", () => {
    expect(check([approve(EURE, COW.vaultRelayer, IN), presign(COW.settlement)])).not.toThrow();
  });

  it("refuses a pre-signature of anything but an order the conversion posted for the Safe", () => {
    expect(check([approve(EURE, COW.vaultRelayer, IN), presign(COW.settlement, UID)])).toThrow(refused);
    expect(check([approve(EURE, COW.vaultRelayer, IN), presign(COW.settlement)], [])).toThrow(refused);
    expect(check([approve(EURE, COW.vaultRelayer, IN), presign(COW.settlement, POSTED_UID, false)])).toThrow(refused);
    // The same order paying out elsewhere hashes to another uid, and is refused as a posted order too.
    const elsewhere = { ...ORDER, receiver: B };
    const otherUid = orderUid(100, COW.settlement, orderFromJson(elsewhere), SAFE);
    expect(check([presign(COW.settlement, otherUid)], [elsewhere])).toThrow(refused);
  });

  it("refuses a call outside the converter's contracts", () => {
    expect(check([approve(A, COW.vaultRelayer, IN)])).toThrow(refused);
  });

  it("refuses an approval to anyone but the vault relayer, or of any other amount", () => {
    expect(check([approve(EURE, B, IN)])).toThrow(refused);
    expect(check([approve(EURE, COW.vaultRelayer, IN - BigInt(1))])).toThrow(refused);
  });

  it("refuses a function the leg did not list, even on its own contract", () => {
    const transfer: Call = {
      to: EURE,
      value: BigInt(0),
      data: encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [A, IN] }),
      label: "approve",
    };
    expect(check([transfer])).toThrow(refused);
    expect(check([presign(EURE)])).toThrow(refused); // setPreSignature belongs to the settlement
    expect(check([{ to: EURE, value: BigInt(0), data: "0x09", label: "approve" }])).toThrow(refused); // no selector at all
  });
});

describe("the reference price (EUR/USD feed, floor 95 %)", () => {
  // ceil(n / d), as price.ts rounds the floor.
  const ceilDiv = (n: bigint, d: bigint) => (n + d - BigInt(1)) / d;

  it("a quote carries market, floor and minimum in both directions", async () => {
    seed(ONE_OF_ONE);
    const q1 = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    expect(q1.minOut).toBe(MIN.toString());
    expect(q1.price).toMatchObject({
      feed: "EUR/USD",
      rate: "1.12",
      marketOut: E("56").toString(),
      market: "56",
      floorOut: ((E("56") * BigInt(95)) / BigInt(100)).toString(), // 53.2 exactly
      floor: "53.2",
      floorBps: 9500,
      belowFloor: false,
    });
    const q2 = await quoteConversion({ fund: FUND, safeId, converterId: "bread-eure", amount: "50", slippageBps: 50, now: NOW });
    // 50 WXDAI (USD) at 1.12 USD per EUR: 44.6428… EURe, floor rounded up.
    const market = (IN * BigInt(100_000_000)) / USD_PER_EUR;
    const floor = ceilDiv(IN * BigInt(100_000_000) * BigInt(9500), USD_PER_EUR * BigInt(10_000));
    expect(q2.price).toMatchObject({ marketOut: market.toString(), market: "44.64", floorOut: floor.toString(), floor: "42.41" });
    expect(floor * BigInt(10_000) >= market * BigInt(9500)).toBe(true);
  });

  it("refuses a start whose minimum is under the floor, whatever the browser's quote said; nothing posted or written", async () => {
    seed(ONE_OF_ONE);
    // The orderbook (or a relayed answer) quotes 50 EURe at 50 WXDAI: the
    // minimum is 49.75, under the floor of 53.2 at 1.12.
    cowApi.requestQuote.mockResolvedValue(cowQuote(E("50")));
    const quote = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    expect(quote.price.belowFloor).toBe(true);
    await expect(
      startConversion({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { converterId: "eure-bread", amount: "50", minOut: quote.minOut, slippageBps: 50, relayed: { status: 200, text: "{}" } },
        now: NOW,
      }),
    ).rejects.toMatchObject({ name: "SafeError", code: "price_refused" });
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled();
    expect(db.fundConversion).toHaveLength(0);
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("the floor against the order's minimum (55.72): just under it starts, just over it is refused", async () => {
    seed(ONE_OF_ONE);
    cowApi.requestQuote.mockResolvedValue(cowQuote(E("56")));
    feedAnswers(BigInt(117_000_000)); // floor 55.575 < 55.72: starts
    await expect(quoteAndStart("eure-bread")).resolves.toBeDefined();
    resetFake();
    seed(ONE_OF_ONE);
    feedAnswers(BigInt(118_000_000)); // floor 56.05 > 55.72: refused
    await expect(quoteAndStart("eure-bread")).rejects.toMatchObject({ code: "price_refused" });
  });

  it("refuses with no price: an RPC error, a stale round, odd answers", async () => {
    seed(ONE_OF_ONE);
    const quote = () => quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    chain.readFeedRound.mockRejectedValue(new Error("rpc down"));
    await expect(quote()).rejects.toMatchObject({ code: "price_refused" });
    await expect(quoteAndStart("bread-eure")).rejects.toMatchObject({ code: "price_refused" });

    feedAnswers(USD_PER_EUR, 36 * 3600 + 1); // one second past 36 h
    await expect(quote()).rejects.toMatchObject({ code: "price_refused" });
    feedAnswers(USD_PER_EUR, 25 * 3600); // a late heartbeat, e.g. over a weekend
    await expect(quote()).resolves.toMatchObject({ price: { belowFloor: false } });

    for (const answer of [BigInt(0), BigInt(-112_000_000), BigInt(1), BigInt(10) ** BigInt(30)]) {
      feedAnswers(answer);
      await expect(quote()).rejects.toMatchObject({ code: "price_refused" });
    }
    expect(db.fundConversion).toHaveLength(0);
  });

  it("checks again when the browser brings the order post back (the price moved in between)", async () => {
    seed(ONE_OF_ONE);
    const q = await quoteConversion({ fund: FUND, safeId, converterId: "eure-bread", amount: "50", slippageBps: 50, now: NOW });
    const out = await startConversion({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { converterId: "eure-bread", amount: "50", minOut: q.minOut, slippageBps: 50 },
      now: NOW,
    });
    if (out.kind !== "relay") throw new Error("expected a relay");
    feedAnswers(BigInt(120_000_000)); // floor 57 > 55.72
    await expect(
      completeStart({ fund: FUND, safeId, userId: "u-a", ticket: out.ticket, relayed: null, now: NOW }),
    ).rejects.toMatchObject({ code: "price_refused" });
    expect(cowApi.postPreSignOrder).not.toHaveBeenCalled(); // the server did not post it either
    expect(db.fundConversion).toHaveLength(0);
  });
});

describe("each state against the price and the one-open rule", () => {
  const row = () => db.fundConversion[0];

  it("READY awaiting its order: re-proposing is held to today's price; refused, it stays READY", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    expect(row().status).toBe("READY");
    const go = () => continueConversion({ fund: FUND, safeId, userId: "u-b", conversionId: started.conversionId, now: NOW });

    feedAnswers(BigInt(120_000_000));
    await expect(go()).rejects.toMatchObject({ code: "price_refused" });
    chain.readFeedRound.mockRejectedValue(new Error("rpc down"));
    await expect(go()).rejects.toMatchObject({ code: "price_refused" });
    expect(row()).toMatchObject({ status: "READY", round: 1 });
    expect(db.fundSafeTransaction).toHaveLength(0);

    feedAnswers(USD_PER_EUR);
    await expect(go()).resolves.toMatchObject({ executed: false });
    expect(row()).toMatchObject({ status: "PROPOSED", round: 2 });
  });

  it("PROPOSED, FILLING and a READY mint step are not touched by the price: no feed read, nothing breaks", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    expect(row().status).toBe("PROPOSED");
    chain.readFeedRound.mockRejectedValue(new Error("rpc down"));
    chain.readFeedRound.mockClear();
    // The owners sign and it executes: FILLING, then the fill: READY (mint).
    db.fundSafeTransaction[0].status = "EXECUTED";
    db.fundSafeTransaction[0].txHash = EXEC_HASH;
    Object.assign(row(), { updatedAt: new Date(NOW.getTime() - 10 * 60_000) });
    await advanceConversions(NOW);
    expect(row().status).toBe("FILLING");
    filledOnChain(FILLED);
    await advanceConversions(NOW);
    expect(row().status).toBe("READY");
    await continueConversion({ fund: FUND, safeId, userId: "u-a", conversionId: started.conversionId, now: NOW });
    expect(row().status).toBe("PROPOSED");
    expect(chain.readFeedRound).not.toHaveBeenCalled();
  });

  it("refuses a second conversion selling the same token from the Safe; another token or another Safe is free", async () => {
    seed(TWO_OF_THREE);
    await quoteAndStart("eure-bread");
    expect(row().status).toBe("PROPOSED");
    await expect(quoteAndStart("eure-bread")).rejects.toMatchObject({ name: "SafeError", code: "conversion_open" });
    expect(cowApi.postPreSignOrder).toHaveBeenCalledTimes(1); // refused before any order went out
    await expect(quoteAndStart("bread-eure")).resolves.toBeDefined(); // sells BREAD
    expect(db.fundConversion).toHaveLength(2);
  });

  it("every open state holds the slot until it ends; cancelled, expired and done ones do not", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    const again = (now = NOW) =>
      startFully({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { converterId: "eure-bread", amount: "50", minOut: MIN.toString(), slippageBps: 50 },
        now,
      });
    // PROPOSED
    await expect(again()).rejects.toMatchObject({ code: "conversion_open" });
    // READY (withdrawn), order still valid
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    await expect(again()).rejects.toMatchObject({ code: "conversion_open" });
    // CANCELLED
    await cancelConversion({ fund: FUND, safeId, conversionId: started.conversionId, now: NOW });
    const second = await again();
    expect(db.fundConversion.find((c) => c.id === second.conversionId)!.status).toBe("PROPOSED");

    // FILLING holds while its order can fill, and up to the grace after.
    const r = db.fundConversion.find((c) => c.id === second.conversionId)!;
    r.status = "FILLING";
    const validUntil = r.validUntil as Date;
    await expect(again(new Date(validUntil.getTime() + 5 * 60_000))).rejects.toMatchObject({ code: "conversion_open" });
  });

  it("an abandoned conversion does not block for ever: READY or PROPOSED past its order end EXPIRED; FILLING past the grace is left to the cron", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    const first = db.fundConversion.find((c) => c.id === started.conversionId)!;
    const late = new Date((first.validUntil as Date).getTime() + 1000);
    const startAt = async (now: Date) => {
      feedAnswers(USD_PER_EUR, 3600, now);
      cowApi.requestQuote.mockResolvedValue({ ...cowQuote(QUOTED), validTo: Math.floor(now.getTime() / 1000) + 1800 });
      return startFully({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { converterId: "eure-bread", amount: "50", minOut: MIN.toString(), slippageBps: 50 },
        now,
      });
    };
    // PROPOSED, its proposal never signed, its order gone: EXPIRED on the way.
    const second = await startAt(late);
    expect(first).toMatchObject({ status: "EXPIRED", completedAt: late });

    // READY past its order: same.
    const r2 = db.fundConversion.find((c) => c.id === second.conversionId)!;
    r2.status = "READY";
    const later = new Date((r2.validUntil as Date).getTime() + 1000);
    const third = await startAt(later);
    expect(r2.status).toBe("EXPIRED");

    // FILLING past validity + grace: frees the slot, keeps its status (the cron may still record a fill).
    const r3 = db.fundConversion.find((c) => c.id === third.conversionId)!;
    r3.status = "FILLING";
    const muchLater = new Date((r3.validUntil as Date).getTime() + 11 * 60_000);
    await expect(startAt(muchLater)).resolves.toBeDefined();
    expect(r3.status).toBe("FILLING");
  });

  it("two starts at once: the lock lets one through, the other gets conversion_open", async () => {
    seed(TWO_OF_THREE);
    const input = { converterId: "eure-bread", amount: "50", minOut: MIN.toString(), slippageBps: 50 };
    const run = async () => {
      const [a, b] = await Promise.all([
        startConversion({ fund: FUND, safeId, userId: "u-a", input, now: NOW }),
        startConversion({ fund: FUND, safeId, userId: "u-b", input, now: NOW }),
      ]);
      if (a.kind !== "relay" || b.kind !== "relay") throw new Error("expected relays");
      return Promise.allSettled([
        completeStart({ fund: FUND, safeId, userId: "u-a", ticket: a.ticket, relayed: ANSWERED, now: NOW }),
        completeStart({ fund: FUND, safeId, userId: "u-b", ticket: b.ticket, relayed: ANSWERED, now: NOW }),
      ]);
    };
    const settled = await run();
    expect(settled.map((s) => s.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refusal = settled.find((s) => s.status === "rejected") as PromiseRejectedResult;
    expect(refusal.reason).toMatchObject({ code: "conversion_open" });
    expect(db.fundConversion).toHaveLength(1);
    expect(lock.keys).toEqual([`convert-open:${safeId}:${CONVERTERS[0].legs[0].from}`, `convert-open:${safeId}:${CONVERTERS[0].legs[0].from}`]);

    // Without the lock both pass the open check (the second only trips
    // later, on the Safe's duplicate guard): the lock is what holds.
    resetFake();
    seed(TWO_OF_THREE);
    lock.enabled = false;
    const unlocked = await run();
    expect(unlocked.some((s) => s.status === "rejected" && (s.reason as { code?: string }).code === "conversion_open")).toBe(false);
  });

  it("a stored order altered after posting is not pre-signed: wrong receiver or uid", async () => {
    seed(TWO_OF_THREE);
    const { started } = await quoteAndStart("eure-bread");
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: started.proposal.transactionId, userId: "u-a", isFundOwner: false });
    const state = row().state as { legs: { results: { kind: string; ref?: string; data?: { order: Record<string, unknown> } }[] }[] };
    const api = state.legs[0].results.find((r) => r.kind === "api")!;
    const go = () => continueConversion({ fund: FUND, safeId, userId: "u-b", conversionId: started.conversionId, now: NOW });

    const receiver = api.data!.order.receiver;
    api.data!.order.receiver = B;
    await expect(go()).rejects.toMatchObject({ code: "contract_refused" });
    api.data!.order.receiver = receiver;

    const uid = api.ref;
    api.ref = `0x${"cd".repeat(56)}`;
    await expect(go()).rejects.toMatchObject({ code: "contract_refused" });
    api.ref = uid;

    const buy = api.data!.order.buyAmount;
    api.data!.order.buyAmount = "1";
    await expect(go()).rejects.toMatchObject({ code: "contract_refused" });
    api.data!.order.buyAmount = buy;

    expect(row()).toMatchObject({ status: "READY", round: 1 });
    await expect(go()).resolves.toMatchObject({ executed: false });
  });
});
