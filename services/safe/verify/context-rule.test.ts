// SPDX-License-Identifier: AGPL-3.0-or-later
import { encodeFunctionData, erc20Abi, getAddress } from "viem";
import { describe, expect, it } from "vitest";

import { checkNotPossible, kindNeedsContext, touchesUnreadableToken } from "./context-rule";
import type { TxContext } from "./types";

const TOKEN = getAddress(`0x${"77".repeat(20)}`);
const OTHER = getAddress(`0x${"33".repeat(20)}`);
const SAFE = getAddress(`0x${"ab".repeat(20)}`);
const ctx: TxContext = { tokens: [], orders: [], unreadable: [{ key: "fund", address: TOKEN }] };

describe("kindNeedsContext", () => {
  it("skips only owner changes and rejections; any other kind, known or not, needs it", () => {
    for (const k of ["REJECTION", "ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD", "MATCH_OWNERS"]) {
      expect(kindNeedsContext(k)).toBe(false);
    }
    for (const k of ["TOKEN_TRANSFER", "CONVERSION", "SOMETHING_NEW", ""]) expect(kindNeedsContext(k)).toBe(true);
  });
});

describe("touchesUnreadableToken", () => {
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SAFE, BigInt(1)] });
  it("matches the summary's token key, the call target or an address inside the calldata", () => {
    expect(touchesUnreadableToken({ raw: { to: SAFE, data: "0x" }, summary: { kind: "TOKEN_TRANSFER" }, ctx })).toBe(true);
    expect(touchesUnreadableToken({ raw: { to: TOKEN, data: approve }, summary: { kind: "CONVERSION" }, ctx })).toBe(true);
    const inner = `0x8d80ff0a${TOKEN.slice(2).toLowerCase()}` as const;
    expect(touchesUnreadableToken({ raw: { to: SAFE, data: inner }, summary: { kind: "CONVERSION" }, ctx })).toBe(true);
  });
  it("is false for other tokens and when nothing is unreadable", () => {
    const s = { kind: "TOKEN_TRANSFER", token: "eure" };
    expect(touchesUnreadableToken({ raw: { to: OTHER, data: approve }, summary: s, ctx })).toBe(false);
    expect(touchesUnreadableToken({ raw: { to: TOKEN, data: "0x" }, summary: s, ctx: { tokens: [], orders: [] } })).toBe(false);
  });
  it("only turns a FAILED check into 'not possible'", () => {
    const a = { raw: { to: TOKEN, data: "0x" as const }, summary: {}, ctx };
    expect(checkNotPossible({ ok: false, reason: "token", decoded: null }, a)).toBe(true);
    expect(checkNotPossible({ ok: true, decoded: { safeTxHash: "0x", domainHash: "0x", messageHash: "0x", batch: false, calls: [] } }, a)).toBe(false);
  });
});
