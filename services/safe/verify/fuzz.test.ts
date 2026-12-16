// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, parseUnits, size, slice, concat, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN } from "@/services/convert/assets";
import { erc20ApproveData, orderFromQuote, orderToJson, orderUid, setPreSignatureData } from "@/services/convert/cow-order";
import { breadBurnData, wxdaiDepositData } from "@/services/convert/legs/bread";
import {
  addOwnerWithThresholdData,
  batchCall,
  changeThresholdData,
  erc20TransferData,
  removeOwnerData,
  swapOwnerData,
} from "@/services/safe/safe-tx";

import { checkSafeTx, decodeSafeTx, type RawSafeTx, type TxContext } from "./types";

// Mutates bytes of valid transactions and requires every mutant to be
// refused, or to decode to exactly the same calls (same meaning).

const CHAIN = 100;
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const FUND = getAddress("0xf00d00000000000000000000000000000000f00d");
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const NEW = getAddress("0x4e40000000000000000000000000000000000e40");
const OWNERS = [
  getAddress("0x1000000000000000000000000000000000000001"),
  getAddress("0x2000000000000000000000000000000000000002"),
  getAddress("0x3000000000000000000000000000000000000003"),
];
const EURE = EURE_BY_CHAIN[CHAIN];
const { wxdai: WXDAI, bread: BREAD } = BREAD_CONTRACTS_BY_CHAIN[CHAIN];
const COW = COW_CONTRACTS_BY_CHAIN[CHAIN];
const IN = parseUnits("50", 18);

const order = orderFromQuote({
  sellToken: WXDAI,
  buyToken: EURE,
  receiver: SAFE,
  quote: { sellAmount: IN - BigInt(1000), feeAmount: BigInt(1000), buyAmount: parseUnits("46", 18) },
  buyAmount: parseUnits("45.5", 18),
  validTo: 1_900_000_000,
});
const uid = orderUid(CHAIN, COW.settlement, order, SAFE);

const CTX: TxContext = {
  tokens: [
    { key: "native", address: null, symbol: "xDAI", decimals: 18 },
    { key: "fund", address: FUND, symbol: "CAISSE", decimals: 6 },
  ],
  orders: [orderToJson(order)],
};

type Vector = { name: string; call: { to: Hex; value?: bigint; data?: Hex; operation?: 0 | 1 }; summary: object };

const conversionCalls = [
  { to: BREAD, value: BigInt(0), data: breadBurnData(IN, SAFE) },
  { to: WXDAI, value: IN, data: wxdaiDepositData() },
  { to: WXDAI, value: BigInt(0), data: erc20ApproveData(COW.vaultRelayer, IN) },
  { to: COW.settlement, value: BigInt(0), data: setPreSignatureData(uid, true) },
];

const VECTORS: Vector[] = [
  {
    name: "fund token transfer",
    call: { to: FUND, data: erc20TransferData(BOB, BigInt(12_500_000)) },
    summary: { kind: "TOKEN_TRANSFER", amount: "12.5", recipient: BOB, recipientLabel: null },
  },
  {
    name: "native transfer",
    call: { to: BOB, value: parseUnits("1.5", 18), data: "0x" },
    summary: { kind: "TOKEN_TRANSFER", amount: "1.5", recipient: BOB, recipientLabel: null, token: "native", contract: null },
  },
  {
    name: "add owner",
    call: { to: SAFE, data: addOwnerWithThresholdData(NEW, BigInt(2)) },
    summary: { kind: "ADD_OWNER", owner: NEW, ownerLabel: null, threshold: 2 },
  },
  {
    name: "remove owner",
    call: { to: SAFE, data: removeOwnerData(OWNERS, OWNERS[1], BigInt(1)) },
    summary: { kind: "REMOVE_OWNER", owner: OWNERS[1], ownerLabel: null, threshold: 1 },
  },
  {
    name: "swap owner",
    call: { to: SAFE, data: swapOwnerData(OWNERS, OWNERS[2], NEW) },
    summary: { kind: "SWAP_OWNER", oldOwner: OWNERS[2], oldOwnerLabel: null, newOwner: NEW, newOwnerLabel: null },
  },
  {
    name: "change threshold",
    call: { to: SAFE, data: changeThresholdData(BigInt(2)) },
    summary: { kind: "CHANGE_THRESHOLD", threshold: 2 },
  },
  { name: "rejection", call: { to: SAFE }, summary: { kind: "REJECTION", rejectsNonce: 3 } },
  {
    name: "conversion batch",
    call: batchCall(CHAIN, conversionCalls),
    summary: {
      kind: "CONVERSION",
      conversionId: "c",
      converterId: "bread-eure",
      step: 1,
      steps: 1,
      label: "swap",
      from: { symbol: "BREAD", amount: "50" },
      to: { symbol: "EURe", minAmount: "45.5" },
      calls: conversionCalls.map((c) => ({ to: c.to, label: "x", ...(c.value > BigInt(0) ? { value: c.value.toString() } : {}) })),
    },
  },
];

function rawOf(c: Vector["call"]): RawSafeTx {
  return {
    chainId: CHAIN,
    safeAddress: SAFE,
    to: getAddress(c.to),
    value: (c.value ?? BigInt(0)).toString(),
    data: c.data ?? "0x",
    operation: c.operation ?? 0,
    nonce: 3,
  };
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s >>> 8;
  };
}

function mutate(raw: RawSafeTx, next: () => number): RawSafeTx {
  const r = { ...raw };
  const data = r.data;
  const n = size(data);
  const byte = () => toHex(next() & 0xff, { size: 1 });
  switch (next() % 9) {
    case 0:
    case 1:
    case 2: {
      if (n === 0) return { ...r, data: byte() };
      const i = next() % n;
      return { ...r, data: concat([slice(data, 0, i), byte(), i + 1 < n ? slice(data, i + 1) : "0x"]) };
    }
    case 3: {
      const i = n === 0 ? 0 : next() % (n + 1);
      return { ...r, data: concat([n && i ? slice(data, 0, i) : "0x", byte(), i < n ? slice(data, i) : "0x"]) };
    }
    case 4:
      return n === 0 ? r : { ...r, data: next() % 2 ? slice(data, 0, next() % n) : n > 1 ? slice(data, 1) : "0x" };
    case 5:
      return { ...r, data: concat([data, toHex(next(), { size: 4 })]) };
    case 6: {
      const to = r.to.slice(2);
      const i = next() % 40;
      const nib = (next() % 16).toString(16);
      return { ...r, to: getAddress(`0x${to.slice(0, i)}${nib}${to.slice(i + 1)}`) };
    }
    case 7:
      return { ...r, value: (BigInt(r.value) + BigInt(1 + (next() % 1000))).toString() };
    default:
      return { ...r, operation: r.operation === 0 ? 1 : 0 };
  }
}

describe("random byte mutations of valid transactions", () => {
  for (const v of VECTORS) {
    it(`${v.name}: refused or same meaning`, () => {
      const raw = rawOf(v.call);
      const kind = (v.summary as { kind: string }).kind;
      const run = (r: RawSafeTx) =>
        checkSafeTx({ raw: r, safeTxHash: decodeSafeTx(r).safeTxHash, kind: kind as never, summary: v.summary as never, ctx: CTX });
      const original = run(raw);
      expect(original.ok).toBe(true);
      const next = rng(kind.length * 7919 + v.name.length);
      let accepted = 0;
      for (let i = 0; i < 2000; i++) {
        let m = mutate(raw, next);
        if (next() % 4 === 0) m = mutate(m, next);
        if (JSON.stringify(m) === JSON.stringify(raw)) continue;
        const r = run(m);
        if (r.ok) {
          accepted++;
          expect(r.decoded.calls).toEqual(original.decoded!.calls);
          expect(r.decoded.batch).toBe(original.decoded!.batch);
        }
      }
      // Only meaning-neutral bytes (removeOwner / swapOwner prevOwner) may survive.
      if (!/remove|swap/.test(v.name)) expect(accepted).toBe(0);
    });
  }
});
