// SPDX-License-Identifier: AGPL-3.0-or-later
// Altered transactions against their original proposal: every single-byte
// change of the calldata (three bit patterns per byte), extended or cut
// calldata, another value, operation or target, the calls of another kind,
// and the real call hidden in a batch. Each variant is hashed again (as a
// rewritten row would be), so only the check against kind + summary can
// refuse it — and it must, every time.
import { getAddress, hexToBytes, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN } from "@/services/convert/assets";
import {
  APP_DATA_HASH,
  erc20ApproveData,
  orderToJson,
  orderUid,
  setPreSignatureData,
  type CowOrder,
} from "@/services/convert/cow-order";
import {
  addOwnerWithThresholdData,
  batchCall,
  changeThresholdData,
  encodeMultiSendCallOnly,
  erc20TransferData,
  removeOwnerData,
  swapOwnerData,
} from "@/services/safe/safe-tx";

import { safeTxHashes } from "./decode";
import { checkSafeTx, type RawSafeTx, type TxContext } from "./types";

const CHAIN = 100;
const SAFE = getAddress(`0x${"5a".repeat(20)}`);
const TOKEN = getAddress(`0x${"33".repeat(20)}`);
const BOB = getAddress(`0x${"b0".repeat(20)}`);
const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"a2".repeat(20)}`);
const C = getAddress(`0x${"a3".repeat(20)}`);
const EURE = EURE_BY_CHAIN[CHAIN]!;
const { wxdai } = BREAD_CONTRACTS_BY_CHAIN[CHAIN]!;
const cow = COW_CONTRACTS_BY_CHAIN[CHAIN]!;
const E18 = BigInt(10) ** BigInt(18);

const order: CowOrder = {
  sellToken: EURE,
  buyToken: wxdai,
  receiver: SAFE,
  sellAmount: BigInt(100) * E18,
  buyAmount: BigInt(105) * E18,
  validTo: 1_900_000_000,
  appData: APP_DATA_HASH,
  feeAmount: BigInt(0),
  kind: "sell",
  partiallyFillable: false,
  sellTokenBalance: "erc20",
  buyTokenBalance: "erc20",
} as CowOrder;

const ctx: TxContext = {
  tokens: [
    { key: "native", address: null, symbol: "xDAI", decimals: 18 },
    { key: "eure", address: EURE, symbol: "EURe", decimals: 18 },
    { key: "fund", address: TOKEN, symbol: "T", decimals: 6 },
  ],
  orders: [orderToJson(order)],
};

type Call = { to: Hex; value?: bigint; data: Hex; operation?: 0 | 1 };
type Case = {
  name: string;
  call: Call;
  summary: Record<string, unknown>;
  // Calldata bytes the check deliberately ignores: the `prevOwner` argument
  // of remove / swap owner (a wrong value only makes the Safe revert).
  ignoredBytes?: [number, number];
};

const swapBatch = batchCall(CHAIN, [
  { to: EURE, data: erc20ApproveData(cow.vaultRelayer, order.sellAmount) },
  { to: cow.settlement, data: setPreSignatureData(orderUid(CHAIN, cow.settlement, order, SAFE), true) },
]);

const CASES: Case[] = [
  {
    name: "token transfer",
    call: { to: TOKEN, data: erc20TransferData(BOB, BigInt(12_500_000)) },
    summary: { kind: "TOKEN_TRANSFER", amount: "12.5", recipient: BOB, recipientLabel: null, token: "fund", contract: TOKEN },
  },
  {
    name: "native transfer",
    call: { to: BOB, value: E18, data: "0x" },
    summary: { kind: "TOKEN_TRANSFER", amount: "1", recipient: BOB, recipientLabel: null, token: "native", contract: null },
  },
  {
    name: "add owner",
    call: { to: SAFE, data: addOwnerWithThresholdData(C, BigInt(2)) },
    summary: { kind: "ADD_OWNER", owner: C, ownerLabel: null, threshold: 2 },
  },
  {
    name: "remove owner",
    call: { to: SAFE, data: removeOwnerData([A, B, C], B, BigInt(2)) },
    summary: { kind: "REMOVE_OWNER", owner: B, ownerLabel: null, threshold: 2 },
    ignoredBytes: [16, 36],
  },
  {
    name: "swap owner",
    call: { to: SAFE, data: swapOwnerData([A, B], B, C) },
    summary: { kind: "SWAP_OWNER", oldOwner: B, newOwner: C },
    ignoredBytes: [16, 36],
  },
  {
    name: "change threshold",
    call: { to: SAFE, data: changeThresholdData(BigInt(2)) },
    summary: { kind: "CHANGE_THRESHOLD", threshold: 2 },
  },
  {
    name: "rejection",
    call: { to: SAFE, data: "0x" },
    summary: { kind: "REJECTION", rejectsNonce: 4 },
  },
  {
    name: "conversion swap",
    call: swapBatch,
    summary: {
      kind: "CONVERSION", conversionId: "c", converterId: "eure-bread", step: 1, steps: 2, label: "swap",
      from: { symbol: "EURe", amount: "100" }, to: { symbol: "BREAD", minAmount: "105" },
      calls: [{ to: EURE, label: "approve" }, { to: cow.settlement, label: "presign" }],
    },
  },
];

function rawOf(call: Call): RawSafeTx {
  return {
    chainId: CHAIN,
    safeAddress: SAFE,
    to: call.to,
    value: (call.value ?? BigInt(0)).toString(),
    data: call.data,
    operation: call.operation ?? 0,
    nonce: 4,
  };
}

/** The check as a rewritten row would get it: with its own, recomputed hash. */
function accepted(raw: RawSafeTx, summary: Record<string, unknown>): boolean {
  return checkSafeTx({
    raw,
    safeTxHash: safeTxHashes(raw).safeTxHash,
    kind: summary.kind as never,
    summary: summary as never,
    ctx,
  }).ok;
}

function variantsOf(c: Case, raw: RawSafeTx): [string, RawSafeTx][] {
  const bytes = raw.data === "0x" ? new Uint8Array() : hexToBytes(raw.data);
  const out: [string, RawSafeTx][] = [];
  for (let i = 0; i < bytes.length; i++) {
    if (c.ignoredBytes && i >= c.ignoredBytes[0] && i < c.ignoredBytes[1]) continue;
    for (const flip of [0x01, 0x80, 0xff]) {
      const b = Uint8Array.from(bytes);
      b[i]! ^= flip;
      out.push([`byte ${i} ^ ${flip}`, { ...raw, data: toHex(b) }]);
    }
  }
  for (const tail of ["00", "00".repeat(32), "ff"]) out.push([`+${tail.length / 2} bytes`, { ...raw, data: `${raw.data}${tail}` as Hex }]);
  for (let i = 1; i < Math.min(bytes.length, 40); i++) {
    out.push([`cut ${i} bytes`, { ...raw, data: toHex(bytes.slice(0, bytes.length - i)) }]);
  }
  out.push(["value + 1", { ...raw, value: (BigInt(raw.value) + BigInt(1)).toString() }]);
  out.push(["other operation", { ...raw, operation: raw.operation ? 0 : 1 }]);
  out.push(["other target", { ...raw, to: A }]);
  for (const other of CASES) {
    if (other !== c) out.push([`the calls of "${other.name}"`, { ...rawOf(other.call), nonce: raw.nonce }]);
  }
  // The real call hidden in a batch, alone and next to a second call.
  for (const extra of [[], [{ to: SAFE, data: changeThresholdData(BigInt(1)) }]]) {
    const data = encodeMultiSendCallOnly([{ to: raw.to, value: BigInt(raw.value), data: raw.data }, ...extra]);
    out.push([`in a batch with ${extra.length} more`, { ...raw, to: swapBatch.to, value: "0", operation: 1, data }]);
  }
  return out;
}

describe("altered transactions against their original proposal", () => {
  for (const c of CASES) {
    it(`${c.name}: the original passes, no alteration does`, () => {
      const raw = rawOf(c.call);
      expect(accepted(raw, c.summary)).toBe(true);
      const variants = variantsOf(c, raw);
      expect(variants.length).toBeGreaterThan(5);
      const wronglyAccepted = variants.filter(([, v]) => accepted(v, c.summary)).map(([label]) => label);
      expect(wronglyAccepted).toEqual([]);
    });
  }
});
