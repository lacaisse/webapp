// SPDX-License-Identifier: AGPL-3.0-or-later
import { encodeFunctionData, getAddress, parseUnits, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The CoW leg's network helpers: never reached by the builders used here.
vi.mock("@/services/convert/cow-api", () => ({
  postPreSignOrder: vi.fn(),
  preparedOrderRequest: () => ({ method: "POST", url: "https://cow.test/orders", headers: {}, body: "{}" }),
  preparedQuoteRequest: vi.fn(),
  requestQuote: vi.fn(),
}));
vi.mock("@/services/convert/chain", () => ({
  ORDER_INVALIDATED: BigInt(-1),
  blockOfTransaction: vi.fn(),
  findSettledTrade: vi.fn(),
  orderFilledAmount: vi.fn(),
}));

import { formatAmount } from "@/services/convert/amounts";
import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN, GNOSIS_ASSETS } from "@/services/convert/assets";
import * as cowOrderHelpers from "@/services/convert/cow-order";
import type { JsonCowOrder } from "@/services/convert/cow-order";
import { breadBurn, breadMint } from "@/services/convert/legs/bread";
import { cowLeg } from "@/services/convert/legs/cow";
import { legQuoteToJson, type Converter, type ConversionState, type StepResult } from "@/services/convert/types";
import { walk } from "@/services/convert/walk";
import { SAFE_ABI } from "@/services/safe/abi";
import { ownerTransitionCalls } from "@/services/safe/activation-rule";
import {
  addOwnerWithThresholdData,
  batchCall,
  buildSafeTx,
  changeThresholdData,
  erc20TransferData,
  removeOwnerData,
  safeTxHash,
  swapOwnerData,
} from "@/services/safe/safe-tx";
import type { Address, SafeTxSummary } from "@/services/safe/types";

import { checkSafeTx, decodeSafeTx, type RawSafeTx, type TxContext } from "./types";

// Small local encoders for tampered copies.
const erc20Approve = cowOrderHelpers.erc20ApproveData;
const BREAD_MINT_ABI = [
  { type: "function", name: "mint", stateMutability: "payable", inputs: [{ name: "receiver", type: "address" }], outputs: [] },
] as const;
const BREAD_BURN_ABI = [
  {
    type: "function", name: "burn", stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }, { name: "receiver", type: "address" }], outputs: [],
  },
] as const;

const CHAIN = 100;
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const OTHER_SAFE = getAddress("0x5afe00000000000000000000000000000000beef");
const FUND_TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
const CUSTOM = getAddress("0xc0570000000000000000000000000000000000c0");
const EURE = EURE_BY_CHAIN[CHAIN];
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const EVE = getAddress("0xeee0000000000000000000000000000000000eee");
const OWNERS = [
  getAddress("0x1000000000000000000000000000000000000001"),
  getAddress("0x2000000000000000000000000000000000000002"),
  getAddress("0x3000000000000000000000000000000000000003"),
];
const NONCE = 7;

const CTX: TxContext = {
  tokens: [
    { key: "native", address: null, symbol: "xDAI", decimals: 18 },
    { key: "eure", address: EURE, symbol: "EURe", decimals: 18 },
    { key: "fund", address: FUND_TOKEN, symbol: "CAISSE", decimals: 6 },
    { key: `custom:${CUSTOM.toLowerCase()}`, address: CUSTOM, symbol: "USDC.e", decimals: 6 },
  ],
  orders: [],
};

type Call = { to: Address; value?: bigint; data?: Hex; operation?: 0 | 1 };

function rawOf(call: Call, over: Partial<RawSafeTx> = {}): RawSafeTx {
  const tx = buildSafeTx({ ...call, nonce: BigInt(over.nonce ?? NONCE) });
  return {
    chainId: CHAIN,
    safeAddress: SAFE,
    to: tx.to,
    value: tx.value.toString(),
    data: tx.data,
    operation: tx.operation,
    nonce: NONCE,
    ...over,
  };
}

/** The hash the server stored: safe-tx.ts over the same fields. */
function hashOf(raw: RawSafeTx): Hex {
  return safeTxHash({
    chainId: raw.chainId,
    safeAddress: raw.safeAddress,
    tx: buildSafeTx({
      to: raw.to,
      value: BigInt(raw.value),
      data: raw.data,
      operation: raw.operation,
      nonce: BigInt(raw.nonce),
    }),
  });
}

function check(raw: RawSafeTx, summary: unknown, kind?: string, ctx: TxContext = CTX, hash?: Hex) {
  const s = summary as SafeTxSummary;
  return checkSafeTx({
    raw,
    safeTxHash: hash ?? hashOf(raw),
    kind: (kind ?? (s as { kind: string }).kind) as never,
    summary: s,
    ctx,
  });
}

const expectOk = (r: ReturnType<typeof check>) => expect(r).toMatchObject({ ok: true });
const expectNo = (r: ReturnType<typeof check>, reason: string) => expect(r).toMatchObject({ ok: false, reason });

// ---------------------------------------------------------------------------

describe("TOKEN_TRANSFER", () => {
  const units = parseUnits("12.5", 6);
  const raw = rawOf({ to: FUND_TOKEN, data: erc20TransferData(BOB, units) });
  const summary = {
    kind: "TOKEN_TRANSFER",
    amount: "12.5",
    recipient: BOB,
    recipientLabel: "Bakery",
    token: "fund",
    symbol: "CAISSE",
    contract: FUND_TOKEN,
  };

  it("passes the fund token, as proposeTokenTransfer builds it", () => {
    const r = check(raw, summary);
    expectOk(r);
    expect(r.decoded?.calls).toEqual([{ type: "erc20_transfer", token: FUND_TOKEN, to: BOB, units: "12500000" }]);
  });

  it("passes a row written before token / symbol / contract existed (= fund token)", () => {
    expectOk(check(raw, { kind: "TOKEN_TRANSFER", amount: "12.5", recipient: BOB, recipientLabel: null }));
  });

  it("passes lower-case addresses in the summary and trailing zeros", () => {
    expectOk(check(raw, { ...summary, recipient: BOB.toLowerCase(), contract: FUND_TOKEN.toLowerCase(), amount: "12.50" }));
  });

  it("passes native xDAI, EURe and a custom token", () => {
    const v = parseUnits("0.25", 18);
    expectOk(
      check(rawOf({ to: BOB, value: v, data: "0x" }), {
        kind: "TOKEN_TRANSFER", amount: "0.25", recipient: BOB, recipientLabel: null, token: "native", contract: null,
      }),
    );
    expectOk(
      check(rawOf({ to: EURE, data: erc20TransferData(BOB, v) }), {
        kind: "TOKEN_TRANSFER", amount: "0.25", recipient: BOB, recipientLabel: null, token: "eure", contract: EURE,
      }),
    );
    expectOk(
      check(rawOf({ to: CUSTOM, data: erc20TransferData(BOB, BigInt(250000)) }), {
        kind: "TOKEN_TRANSFER", amount: "0.25", recipient: BOB, recipientLabel: null,
        token: `custom:${CUSTOM.toLowerCase()}`, symbol: "ANY", contract: CUSTOM,
      }),
    );
  });

  it("refuses another recipient, amount, token or contract in the summary", () => {
    expectNo(check(raw, { ...summary, recipient: EVE }), "recipient");
    expectNo(check(raw, { ...summary, amount: "125" }), "amount");
    expectNo(check(raw, { ...summary, amount: "12.500001" }), "amount");
    expectNo(check(raw, { ...summary, token: "eure" }), "token");
    expectNo(check(raw, { ...summary, token: "native" }), "token");
    expectNo(check(raw, { ...summary, contract: EURE }), "token");
    expectNo(check(raw, { ...summary, contract: null }), "token");
  });

  it("refuses odd amount formats", () => {
    for (const amount of ["12.5 ", " 12.5", "+12.5", "-12.5", "1.25e1", "12,5", "012.5", "12.", ".5", "0x0c", "", "12.5000000", 12.5, null]) {
      expectNo(check(raw, { ...summary, amount }), "amount");
    }
  });

  it("refuses a token the fund does not know and wrong pinned decimals", () => {
    const stranger = getAddress("0xdead00000000000000000000000000000000dead");
    expectNo(check(rawOf({ to: stranger, data: erc20TransferData(BOB, units) }), { ...summary, contract: stranger }), "token");
    const lying: TxContext = { ...CTX, tokens: CTX.tokens.map((t) => (t.key === "eure" ? { ...t, decimals: 6 } : t)) };
    const r = rawOf({ to: EURE, data: erc20TransferData(BOB, units) });
    expectNo(check(r, { ...summary, token: "eure", contract: EURE }, undefined, lying), "token");
  });

  it("reads the amount with the context's decimals, not the summary's", () => {
    // A tampered context could not be detected without on-chain decimals; the summary text cannot change it.
    expectNo(check(raw, { ...summary, amount: "0.0000000000125" }), "amount");
  });

  it("refuses the Safe itself or zero as recipient, and zero amounts", () => {
    expectNo(check(rawOf({ to: FUND_TOKEN, data: erc20TransferData(SAFE, units) }), { ...summary, recipient: SAFE }), "recipient");
    const zero = "0x0000000000000000000000000000000000000000";
    expectNo(check(rawOf({ to: FUND_TOKEN, data: erc20TransferData(zero, units) }), { ...summary, recipient: zero }), "recipient");
    expectNo(check(rawOf({ to: FUND_TOKEN, data: erc20TransferData(BOB, BigInt(0)) }), { ...summary, amount: "0" }), "amount");
  });

  it("refuses an owner change, a module, a value or extra bytes under the transfer text", () => {
    expectNo(check(rawOf({ to: SAFE, data: swapOwnerData(OWNERS, OWNERS[0], EVE) }), summary), "kind");
    const enableModule = encodeFunctionData({
      abi: [{ type: "function", name: "enableModule", inputs: [{ name: "m", type: "address" }], outputs: [], stateMutability: "nonpayable" }],
      args: [EVE],
    });
    expectNo(check(rawOf({ to: SAFE, data: enableModule }), summary), "unknown_call");
    expectNo(check(rawOf({ to: FUND_TOKEN, value: BigInt(1), data: erc20TransferData(BOB, units) }), summary), "unknown_call");
    expectNo(check(rawOf({ to: FUND_TOKEN, data: `${erc20TransferData(BOB, units)}00` }), summary), "unknown_call");
    expectNo(check(rawOf({ to: FUND_TOKEN, data: erc20TransferData(BOB, units), operation: 1 }), summary), "operation");
  });

  it("refuses an extra batch call next to the transfer", () => {
    const b = batchCall(CHAIN, [
      { to: FUND_TOKEN, data: erc20TransferData(BOB, units) },
      { to: FUND_TOKEN, data: erc20TransferData(EVE, units) },
    ]);
    const r = check(rawOf(b), summary);
    expectNo(r, "kind");
    expect(r.decoded?.batch).toBe(true);
  });

  it("refuses a hash of another chain, Safe, nonce or of other gas fields", () => {
    const h = hashOf(raw);
    expectNo(check({ ...raw, chainId: 1 }, summary, undefined, CTX, h), "hash");
    expectNo(check({ ...raw, safeAddress: OTHER_SAFE }, summary, undefined, CTX, h), "hash");
    expectNo(check({ ...raw, nonce: NONCE + 1 }, summary, undefined, CTX, h), "hash");
    const gas = safeTxHash({
      chainId: CHAIN,
      safeAddress: SAFE,
      tx: { ...buildSafeTx({ to: raw.to, data: raw.data, nonce: BigInt(NONCE) }), safeTxGas: BigInt(1) },
    });
    expectNo(check(raw, summary, undefined, CTX, gas), "hash");
    expectNo(check(raw, summary, undefined, CTX, "0x" as Hex), "hash");
  });
});

describe("owner changes", () => {
  it("ADD_OWNER", () => {
    const raw = rawOf({ to: SAFE, data: addOwnerWithThresholdData(EVE, BigInt(2)) });
    const s = { kind: "ADD_OWNER", owner: EVE, ownerLabel: "Eve", threshold: 2, previousThreshold: 2 };
    expectOk(check(raw, s));
    expectOk(check(raw, { kind: "ADD_OWNER", owner: EVE, ownerLabel: null, threshold: 2 }));
    expectNo(check(raw, { ...s, owner: BOB }), "owner");
    expectNo(check(raw, { ...s, threshold: 1 }), "threshold");
    expectNo(check(raw, { ...s, threshold: "2" }), "threshold");
    expectNo(check(raw, s, "REMOVE_OWNER"), "kind");
    const self = rawOf({ to: SAFE, data: addOwnerWithThresholdData(SAFE, BigInt(2)) });
    expectNo(check(self, { ...s, owner: SAFE }), "owner");
    // Owner functions only on the Safe itself.
    expectNo(check(rawOf({ to: OTHER_SAFE, data: addOwnerWithThresholdData(EVE, BigInt(2)) }), s), "unknown_call");
    expectNo(check(rawOf({ to: SAFE, value: BigInt(1), data: addOwnerWithThresholdData(EVE, BigInt(2)) }), s), "unknown_call");
  });

  it("REMOVE_OWNER, whatever prevOwner says", () => {
    const raw = rawOf({ to: SAFE, data: removeOwnerData(OWNERS, OWNERS[1], BigInt(1)) });
    const s = { kind: "REMOVE_OWNER", owner: OWNERS[1], ownerLabel: null, threshold: 1 };
    expectOk(check(raw, s));
    expectNo(check(raw, { ...s, owner: OWNERS[2] }), "owner");
    expectNo(check(raw, { ...s, threshold: 2 }), "threshold");
    // A wrong prevOwner only makes the Safe revert (GS205): same meaning.
    const wrongPrev = encodeFunctionData({ abi: SAFE_ABI, functionName: "removeOwner", args: [OWNERS[2], OWNERS[1], BigInt(1)] });
    expectOk(check(rawOf({ to: SAFE, data: wrongPrev }), s));
  });

  it("SWAP_OWNER", () => {
    const raw = rawOf({ to: SAFE, data: swapOwnerData(OWNERS, OWNERS[2], EVE) });
    const s = { kind: "SWAP_OWNER", oldOwner: OWNERS[2], oldOwnerLabel: "A", newOwner: EVE, newOwnerLabel: "B", migration: "server_key" };
    expectOk(check(raw, s));
    expectNo(check(raw, { ...s, newOwner: BOB }), "owner");
    expectNo(check(raw, { ...s, oldOwner: OWNERS[0] }), "owner");
    expectNo(check(raw, { ...s, migration: "other" }), "kind");
  });

  it("CHANGE_THRESHOLD", () => {
    const raw = rawOf({ to: SAFE, data: changeThresholdData(BigInt(3)) });
    expectOk(check(raw, { kind: "CHANGE_THRESHOLD", threshold: 3, previousThreshold: 2 }));
    expectNo(check(raw, { kind: "CHANGE_THRESHOLD", threshold: 2 }), "threshold");
    expectNo(check(rawOf({ to: SAFE, data: changeThresholdData(BigInt(2) ** BigInt(200)) }), { kind: "CHANGE_THRESHOLD", threshold: 3 }), "unknown_call");
  });
});

describe("MATCH_OWNERS (Celo activation, nonce 0)", () => {
  const CELO = 42220;
  const [A, B, C] = OWNERS;
  const D = BOB;
  const E = getAddress("0x5000000000000000000000000000000000000005");
  const entry = (address: Address, label: string | null = null) => ({ address, label });
  // Real builders, as activation.ts makes the update.
  function update(from: { owners: Address[]; threshold: number }, to: { owners: Address[]; threshold: number }, chainId = CELO) {
    const batch = batchCall(chainId, ownerTransitionCalls({ safe: SAFE, from, to }));
    return rawOf(batch, { chainId, nonce: 0 });
  }
  const founding = { owners: [A, B, C], threshold: 2 };
  const swapOne = update(founding, { owners: [A, B, D], threshold: 2 });
  const swapSummary = { kind: "MATCH_OWNERS", added: [entry(D, "Dana")], removed: [entry(C)], threshold: 2, previousThreshold: 2 };
  const many = update(founding, { owners: [D, E, A], threshold: 3 });
  const manySummary = {
    kind: "MATCH_OWNERS", added: [entry(D), entry(E)], removed: [entry(B), entry(C)], threshold: 3, previousThreshold: 2,
  };

  it("reads nothing from the context: the same answer with none, a full one, or an unreadable token", () => {
    const empty: TxContext = { tokens: [], orders: [] };
    const odd: TxContext = { ...CTX, unreadable: [{ key: "fund", address: A }] };
    for (const ctx of [empty, CTX, odd]) {
      expectOk(check(swapOne, swapSummary, undefined, ctx));
      expectOk(check(many, manySummary, undefined, ctx));
      expect(check(many, { ...manySummary, threshold: 2 }, undefined, ctx)).toMatchObject({ ok: false, reason: "threshold" });
    }
  });

  it("accepts one owner call, and a MultiSendCallOnly batch of owner calls on the Safe, on Celo and on Gnosis", () => {
    expect(swapOne.operation).toBe(0);
    expectOk(check(swapOne, swapSummary));
    expect(many.operation).toBe(1);
    expectOk(check(many, manySummary));
    expectOk(check(update(founding, { owners: [D, E, A], threshold: 3 }, CHAIN), manySummary));
    // threshold only
    expectOk(check(update(founding, { owners: [A, B, C], threshold: 3 }), { ...swapSummary, added: [], removed: [], threshold: 3 }));
    // the order of the listed owners does not matter
    expectOk(check(many, { ...manySummary, added: [entry(E), entry(D)] }));
  });

  it("refuses a summary that does not say what the calls do", () => {
    expectNo(check(many, { ...manySummary, added: [entry(D)] }), "owner");
    expectNo(check(many, { ...manySummary, added: [entry(D), entry(E), entry(EVE)] }), "owner");
    expectNo(check(many, { ...manySummary, removed: [entry(C)] }), "owner");
    expectNo(check(many, { ...manySummary, removed: [entry(B), entry(C), entry(A)] }), "owner");
    expectNo(check(many, { ...manySummary, added: [entry(D), entry(D), entry(E)] }), "owner");
    expectNo(check(many, { ...manySummary, threshold: 2 }), "threshold");
    expectNo(check(many, { ...manySummary, threshold: 0 }), "threshold");
    expectNo(check(swapOne, { ...swapSummary, threshold: 3 }), "threshold");
    expectNo(check(swapOne, { ...swapSummary, added: [{ address: D, label: 5 }] }), "owner");
    expectNo(check(swapOne, { ...swapSummary, added: [{ address: "0x12", label: null }] }), "owner");
    expectNo(check(swapOne, { ...swapSummary, added: "D" }), "owner");
    expectNo(check(swapOne, swapSummary, "ADD_OWNER"), "kind");
  });

  it("refuses tampered copies: other calls, another Safe, another nonce, chain or operation", () => {
    // a token transfer slipped into the batch
    const withTransfer = rawOf(
      batchCall(CELO, [...ownerTransitionCalls({ safe: SAFE, from: founding, to: { owners: [A, B, D], threshold: 2 } }),
        { to: FUND_TOKEN, data: erc20TransferData(EVE, BigInt(1)) }]),
      { chainId: CELO, nonce: 0 },
    );
    expectNo(check(withTransfer, swapSummary), "kind");
    // an owner call aimed at another Safe is not an owner call of this one
    const other = rawOf(batchCall(CELO, [
      { to: SAFE, data: swapOwnerData([A, B, C], C, D) },
      { to: OTHER_SAFE, data: addOwnerWithThresholdData(EVE, BigInt(2)) },
    ]), { chainId: CELO, nonce: 0 });
    expectNo(check(other, swapSummary), "unknown_call");
    // the Safe itself, the sentinel or zero as an owner
    expectNo(check(rawOf({ to: SAFE, data: addOwnerWithThresholdData(SAFE, BigInt(2)) }, { chainId: CELO, nonce: 0 }),
      { ...swapSummary, added: [entry(SAFE)], removed: [] }), "owner");
    // not nonce 0
    expectNo(check(rawOf({ to: swapOne.to, data: swapOne.data }, { chainId: CELO, nonce: 1 }), swapSummary), "kind");
    // the single call as a delegatecall
    expectNo(check({ ...swapOne, operation: 1 }, swapSummary), "operation");
    // a stored hash for another chain or Safe
    expectNo(check(swapOne, swapSummary, undefined, CTX, hashOf({ ...swapOne, chainId: CHAIN })), "hash");
    expectNo(check(swapOne, swapSummary, undefined, CTX, hashOf({ ...swapOne, safeAddress: OTHER_SAFE })), "hash");
    // removing then adding back an owner is no change, so it is not "added"
    const back = rawOf(batchCall(CELO, [
      { to: SAFE, data: removeOwnerData([A, B, C], B, BigInt(2)) },
      { to: SAFE, data: addOwnerWithThresholdData(B, BigInt(2)) },
    ]), { chainId: CELO, nonce: 0 });
    expectNo(check(back, { ...swapSummary, added: [entry(B)], removed: [entry(B)] }), "owner");
    expectOk(check(back, { ...swapSummary, added: [], removed: [] }));
    // a swap to the same owner
    expectNo(check(rawOf({ to: SAFE, data: swapOwnerData([A, B, C], B, B) }, { chainId: CELO, nonce: 0 }),
      { ...swapSummary, added: [], removed: [] }), "owner");
  });

  it("a later match (purpose \"match\") may take any nonce; the activation stays at nonce 0", () => {
    const at = (nonce: number) => rawOf({ to: swapOne.to, data: swapOne.data }, { chainId: CELO, nonce });
    const match = { ...swapSummary, purpose: "match" };
    expectOk(check(at(0), match));
    expectOk(check(at(7), match));
    expectOk(check(update(founding, { owners: [D, E, A], threshold: 3 }), { ...manySummary, purpose: "match" }));
    // Without the mark it is the activation: nonce 0 only, whatever else matches.
    expectNo(check(at(7), swapSummary), "kind");
    expectNo(check(at(7), { ...swapSummary, purpose: null }), "kind");
    expectNo(check(at(7), { ...swapSummary, purpose: "activation" }), "kind");
    expectNo(check(at(0), { ...swapSummary, purpose: "anything" }), "kind");
    // The mark changes nothing else: a match must still say what the calls do.
    expectNo(check(at(7), { ...match, threshold: 3 }), "threshold");
    expectNo(check(at(7), { ...match, removed: [] }), "owner");
  });
});

describe("REJECTION", () => {
  const raw = rawOf({ to: SAFE });
  it("is an empty self-call at the rejected nonce", () => {
    expectOk(check(raw, { kind: "REJECTION", rejectsNonce: NONCE }));
    expectNo(check(raw, { kind: "REJECTION", rejectsNonce: NONCE + 1 }), "kind");
    expectNo(check(rawOf({ to: SAFE, value: BigInt(1) }), { kind: "REJECTION", rejectsNonce: NONCE }), "kind");
    expectNo(check(rawOf({ to: BOB }), { kind: "REJECTION", rejectsNonce: NONCE }), "kind");
  });
});

describe("the gnosis_only mark (a signer change the team made on Gnosis alone)", () => {
  const scope = { scope: "gnosis_only" };
  it("is allowed on the four owner change kinds on Gnosis, and changes nothing else", () => {
    const add = rawOf({ to: SAFE, data: addOwnerWithThresholdData(EVE, BigInt(2)) });
    const addS = { kind: "ADD_OWNER", owner: EVE, ownerLabel: "Eve", threshold: 2 };
    expectOk(check(add, { ...addS, ...scope }));
    expectNo(check(add, { ...addS, ...scope, owner: BOB }), "owner");
    const remove = rawOf({ to: SAFE, data: removeOwnerData(OWNERS, OWNERS[1], BigInt(1)) });
    expectOk(check(remove, { kind: "REMOVE_OWNER", owner: OWNERS[1], ownerLabel: null, threshold: 1, ...scope }));
    const swap = rawOf({ to: SAFE, data: swapOwnerData(OWNERS, OWNERS[2], EVE) });
    expectOk(check(swap, { kind: "SWAP_OWNER", oldOwner: OWNERS[2], oldOwnerLabel: null, newOwner: EVE, newOwnerLabel: null, ...scope }));
    const thr = rawOf({ to: SAFE, data: changeThresholdData(BigInt(3)) });
    expectOk(check(thr, { kind: "CHANGE_THRESHOLD", threshold: 3, ...scope }));
    expectNo(check(thr, { kind: "CHANGE_THRESHOLD", threshold: 2, ...scope }), "threshold");
  });

  it("is refused on Celo, with another value, and on every other kind", () => {
    const thrS = { kind: "CHANGE_THRESHOLD", threshold: 3 };
    const celo = rawOf({ to: SAFE, data: changeThresholdData(BigInt(3)) }, { chainId: 42220 });
    expectOk(check(celo, thrS));
    expectNo(check(celo, { ...thrS, ...scope }), "kind");
    const thr = rawOf({ to: SAFE, data: changeThresholdData(BigInt(3)) });
    expectNo(check(thr, { ...thrS, scope: "both" }), "kind");
    expectNo(check(thr, { ...thrS, scope: null }), "kind");
    // A transfer, a rejection and a match carrying it are mismatches.
    const units = parseUnits("12.5", 6);
    const transfer = {
      kind: "TOKEN_TRANSFER", amount: "12.5", recipient: BOB, recipientLabel: null, token: "fund", symbol: "CAISSE", contract: FUND_TOKEN,
    };
    const tRaw = rawOf({ to: FUND_TOKEN, data: erc20TransferData(BOB, units) });
    expectOk(check(tRaw, transfer));
    expectNo(check(tRaw, { ...transfer, ...scope }), "kind");
    expectNo(check(rawOf({ to: SAFE }), { kind: "REJECTION", rejectsNonce: NONCE, ...scope }), "kind");
    const match = rawOf({ to: SAFE, data: swapOwnerData(OWNERS, OWNERS[2], EVE) });
    const matchS = {
      kind: "MATCH_OWNERS", added: [{ address: EVE, label: null }], removed: [{ address: OWNERS[2], label: null }],
      threshold: 2, previousThreshold: 2, purpose: "match",
    };
    expectOk(check(match, matchS));
    expectNo(check(match, { ...matchS, ...scope }), "kind");
  });
});

describe("unknown kinds and malformed input fail closed, without throwing", () => {
  const raw = rawOf({ to: SAFE });
  it("an unknown kind (e.g. one added later) has no rule", () => {
    expectNo(check(raw, { kind: "SOME_LATER_KIND", rejectsNonce: NONCE }), "kind");
    expectNo(check(raw, { kind: "MATCH_OWNERS", rejectsNonce: NONCE }), "kind"); // known, but not this shape
    expectNo(check(raw, { kind: "toString" }), "kind");
    expectNo(check(raw, { kind: "__proto__" }), "kind");
  });
  it("a malformed summary, context or raw row", () => {
    for (const s of [null, undefined, 1, "REJECTION", [], { kind: "REJECTION" }]) {
      expectNo(check(raw, s, "REJECTION"), "kind");
    }
    expect(check(raw, { kind: "REJECTION", rejectsNonce: NONCE }, undefined, null as never)).toMatchObject({ ok: false });
    for (const bad of [
      { value: "1e3" }, { value: "-1" }, { value: "01" }, { value: (BigInt(2) ** BigInt(256)).toString() },
      { data: "0x0" }, { data: "zz" }, { to: "0x12" }, { safeAddress: "" }, { operation: 2 }, { nonce: -1 }, { nonce: 1.5 }, { chainId: 0 },
    ]) {
      const r = check({ ...raw, ...bad } as RawSafeTx, { kind: "REJECTION", rejectsNonce: NONCE }, undefined, CTX, hashOf(raw));
      expect(r).toEqual({ ok: false, reason: "hash", decoded: null });
    }
    expect(() => decodeSafeTx({ ...raw, value: "x" })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Conversions, built with the real legs and the walk.

const COW = COW_CONTRACTS_BY_CHAIN[CHAIN];
const { wxdai: WXDAI, bread: BREAD } = BREAD_CONTRACTS_BY_CHAIN[CHAIN];
const NOW = new Date("2026-12-16T12:00:00Z");
const IN = BigInt("50123456789000000000"); // 50.123456789 in
const QUOTE = { sellAmount: "50100000000000000000", feeAmount: "23456789000000000", buyAmount: "56000000000000000000" };
const MIN = BigInt("55720000000000000000");
const FILLED = BigInt("55900000000000000000");

const EURE_BREAD: Converter = { id: "eure-bread", legs: [cowLeg(GNOSIS_ASSETS.EURE, GNOSIS_ASSETS.WXDAI), breadMint] };
const BREAD_EURE: Converter = { id: "bread-eure", legs: [breadBurn, cowLeg(GNOSIS_ASSETS.WXDAI, GNOSIS_ASSETS.EURE)] };

function freshState(converter: Converter): ConversionState {
  return {
    legs: converter.legs.map((leg) =>
      ({
        quote: legQuoteToJson({
          amountIn: IN,
          amountOut: leg.exact ? IN : BigInt(QUOTE.buyAmount),
          minAmountOut: leg.exact ? IN : MIN,
          validUntil: new Date(NOW.getTime() + 3600_000),
          ...(leg.exact ? {} : { data: { ...QUOTE, quoteId: 1 } }),
        }),
        results: [] as StepResult[],
      }),
    ),
  };
}

function at(converter: Converter, state: ConversionState) {
  const w = walk({ converter, chainId: CHAIN, holder: SAFE, amountIn: IN, state, now: NOW });
  if (w.done) throw new Error("done");
  return w.position;
}

/** Post the CoW order the way the engine does (apiRequest), record it, return the order. */
function postOrder(converter: Converter, state: ConversionState): JsonCowOrder {
  const pos = at(converter, state);
  expect(pos.step.kind).toBe("api");
  const leg = converter.legs[pos.legIndex];
  const { pending } = leg.apiRequest!({
    chainId: CHAIN, holder: SAFE, amountIn: pos.amountIn,
    quote: { ...freshQuote(state, pos.legIndex) }, results: [], now: NOW,
  });
  const p = pending as { uid: Hex; order: JsonCowOrder };
  state.legs[pos.legIndex].results.push({ kind: "api", ref: p.uid, data: { order: p.order } });
  return p.order;
}

function freshQuote(state: ConversionState, i: number) {
  const j = state.legs[i].quote;
  return {
    amountIn: BigInt(j.amountIn), amountOut: BigInt(j.amountOut), minAmountOut: BigInt(j.minAmountOut),
    validUntil: new Date(j.validUntil), data: j.data,
  };
}

function conversionTx(converter: Converter, state: ConversionState, minOut = MIN) {
  const pos = at(converter, state);
  if (pos.step.kind !== "calls") throw new Error("not a calls step");
  const raw = rawOf(batchCall(CHAIN, pos.step.calls));
  // As engine.ts summaryFor writes it.
  const summary = {
    kind: "CONVERSION",
    conversionId: "conv1",
    converterId: converter.id,
    step: 1,
    steps: 2,
    label: pos.step.label,
    from: { symbol: "EURe", amount: formatAmount(IN, 18) },
    to: { symbol: "BREAD", minAmount: formatAmount(minOut, 18) },
    validUntil: new Date(NOW.getTime() + 3600_000).toISOString(),
    calls: pos.step.calls.map((c) => ({ to: c.to, label: c.label, ...(c.value > BigInt(0) ? { value: c.value.toString() } : {}) })),
  };
  return { raw, summary, pos };
}

describe("CONVERSION eure-bread", () => {
  const state = freshState(EURE_BREAD);
  const order = postOrder(EURE_BREAD, state);
  const ctx: TxContext = { ...CTX, orders: [order] };
  const { raw, summary, pos } = conversionTx(EURE_BREAD, state);

  it("passes the swap batch [approve, presign] and decodes it", () => {
    const r = check(raw, summary, undefined, ctx);
    expectOk(r);
    expect(r.decoded?.batch).toBe(true);
    expect(r.decoded?.calls.map((c) => c.type)).toEqual(["erc20_approve", "cow_presign"]);
  });

  it("passes a summary without the optional validUntil", () => {
    const { validUntil: _, ...old } = summary;
    void _;
    expectOk(check(raw, old, undefined, ctx));
  });

  it("refuses a changed uid, another receiver, owner or app data in the order", () => {
    // The batch pre-signs another uid than the stored order's.
    expectNo(check(raw, summary, undefined, { ...ctx, orders: [{ ...order, buyAmount: "1" }] }), "order");
    expectNo(check(raw, summary, undefined, { ...ctx, orders: [] }), "order");
    // An order to another receiver, consistently hashed and pre-signed.
    for (const [bad, reason] of [
      [{ ...order, receiver: EVE }, "recipient"],
      [{ ...order, appData: `0x${"11".repeat(32)}` }, "order"],
      [{ ...order, buyAmount: "1000" }, "amount"],
      [{ ...order, sellAmount: (BigInt(order.sellAmount) + BigInt(1)).toString() }, "amount"],
      [{ ...order, buyToken: EURE }, "order"],
    ] as const) {
      const { orderFromJson, orderUid, setPreSignatureData } = cowOrderHelpers;
      const uid = orderUid(CHAIN, COW.settlement, orderFromJson(bad as JsonCowOrder), SAFE);
      const calls = pos.step.kind === "calls" ? pos.step.calls.slice() : [];
      calls[1] = { ...calls[1], data: setPreSignatureData(uid, true) };
      const r2 = rawOf(batchCall(CHAIN, calls));
      expectNo(check(r2, summary, undefined, { ...ctx, orders: [bad as JsonCowOrder] }), reason);
    }
  });

  it("refuses an approval to another spender or of another amount", () => {
    if (pos.step.kind !== "calls") throw new Error();
    const c = pos.step.calls;
    expectNo(check(rawOf(batchCall(CHAIN, [{ ...c[0], data: erc20Approve(EVE, IN) }, c[1]])), summary, undefined, ctx), "recipient");
    expectNo(check(rawOf(batchCall(CHAIN, [{ ...c[0], data: erc20Approve(COW.vaultRelayer, IN * BigInt(2)) }, c[1]])), summary, undefined, ctx), "amount");
  });

  it("refuses reordered, extra or missing batch calls and a summary listing other calls", () => {
    if (pos.step.kind !== "calls") throw new Error();
    const c = pos.step.calls;
    expectNo(check(rawOf(batchCall(CHAIN, [c[1], c[0]])), { ...summary, calls: [summary.calls[1], summary.calls[0]] }, undefined, ctx), "kind");
    const extra = { to: FUND_TOKEN, value: BigInt(0), data: erc20TransferData(EVE, BigInt(1)), label: "x" };
    expectNo(check(rawOf(batchCall(CHAIN, [...c, extra])), { ...summary, calls: [...summary.calls, { to: FUND_TOKEN, label: "x" }] }, undefined, ctx), "kind");
    expectNo(check(rawOf(batchCall(CHAIN, [c[0]])), { ...summary, calls: [summary.calls[0]] }, undefined, ctx), "kind");
    expectNo(check(raw, { ...summary, calls: [summary.calls[0], { to: EVE, label: "presign" }] }, undefined, ctx), "kind");
    expectNo(check(raw, { ...summary, calls: [{ ...summary.calls[0], value: "5" }, summary.calls[1]] }, undefined, ctx), "amount");
  });

  it("refuses other amounts in the summary and another converter", () => {
    expectNo(check(raw, { ...summary, from: { symbol: "EURe", amount: "5.12" } }, undefined, ctx), "amount");
    expectNo(check(raw, { ...summary, from: { symbol: "EURe", amount: "50.123" } }, undefined, ctx), "amount");
    expectNo(check(raw, { ...summary, to: { symbol: "BREAD", minAmount: "60" } }, undefined, ctx), "amount");
    expectNo(check(raw, { ...summary, converterId: "bread-eure" }, undefined, ctx), "kind");
    expectNo(check(raw, { ...summary, converterId: "nope" }, undefined, ctx), "kind");
    expectNo(check(raw, { ...summary, converterId: "__proto__" }, undefined, ctx), "kind");
  });

  it("passes the mint batch [withdraw, mint] sized to the fill, and refuses another receiver", () => {
    state.legs[0].results.push({ kind: "calls", txHash: "0x1" });
    state.legs[0].results.push({ kind: "wait", amountOut: FILLED.toString(), txHash: "0x2" });
    const mint = conversionTx(EURE_BREAD, state);
    expectOk(check(mint.raw, mint.summary, undefined, ctx));
    if (mint.pos.step.kind !== "calls") throw new Error();
    const c = mint.pos.step.calls;
    const toEve = { ...c[1], data: encodeFunctionData({ abi: BREAD_MINT_ABI, functionName: "mint", args: [EVE] }) };
    expectNo(check(rawOf(batchCall(CHAIN, [c[0], toEve])), mint.summary, undefined, ctx), "recipient");
    const less = { ...c[1], value: c[1].value - BigInt(1) };
    expectNo(check(rawOf(batchCall(CHAIN, [c[0], less])), { ...mint.summary, calls: mint.summary.calls.map((x, i) => (i === 1 ? { ...x, value: less.value.toString() } : x)) }, undefined, ctx), "amount");
    // A fill below the shown minimum.
    expectNo(check(mint.raw, { ...mint.summary, to: { symbol: "BREAD", minAmount: "56" } }, undefined, ctx), "amount");
  });
});

describe("CONVERSION bread-eure", () => {
  it("passes [burn, wrap, approve, presign] and refuses each tampered field", () => {
    const state = freshState(BREAD_EURE);
    const order = postOrder(BREAD_EURE, state);
    const ctx: TxContext = { ...CTX, orders: [order] };
    const { raw, summary, pos } = conversionTx(BREAD_EURE, state);
    const r = check(raw, summary, undefined, ctx);
    expectOk(r);
    expect(r.decoded?.calls.map((c) => c.type)).toEqual(["bread_burn", "wxdai_deposit", "erc20_approve", "cow_presign"]);
    if (pos.step.kind !== "calls") throw new Error();
    const c = pos.step.calls;
    const burnToEve = { ...c[0], data: encodeFunctionData({ abi: BREAD_BURN_ABI, functionName: "burn", args: [IN, EVE] }) };
    expectNo(check(rawOf(batchCall(CHAIN, [burnToEve, c[1], c[2], c[3]])), summary, undefined, ctx), "recipient");
    const lessWrap = { ...c[1], value: IN - BigInt(1) };
    const s2 = { ...summary, calls: summary.calls.map((x, i) => (i === 1 ? { ...x, value: lessWrap.value.toString() } : x)) };
    expectNo(check(rawOf(batchCall(CHAIN, [c[0], lessWrap, c[2], c[3]])), s2, undefined, ctx), "amount");
    expect(WXDAI).toBeTruthy();
    expect(BREAD).toBeTruthy();
  });
});

