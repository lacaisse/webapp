// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, hexToBytes, parseUnits, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { buildSafeTx, erc20TransferData, safeTxHash } from "@/services/safe/safe-tx";
import type { SafeTxSummary } from "@/services/safe/types";
import type { RawSafeTx, TxContext } from "@/services/safe/verify/types";

import { decideSigning, sameRaw, type PreparedTx } from "./decide";

const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const EVE = getAddress("0xeee0000000000000000000000000000000000eee");
const CTX: TxContext = {
  tokens: [
    { key: "native", address: null, symbol: "xDAI", decimals: 18 },
    { key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 },
  ],
  orders: [],
};

function rawTransfer(to: `0x${string}`, units: bigint, nonce = 3): RawSafeTx {
  return {
    chainId: 100,
    safeAddress: SAFE,
    to: TOKEN,
    value: "0",
    data: erc20TransferData(to, units),
    operation: 0,
    nonce,
  };
}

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

const raw = rawTransfer(BOB, parseUnits("12.5", 6));
const hash = hashOf(raw);
const summary: SafeTxSummary = {
  kind: "TOKEN_TRANSFER",
  amount: "12.5",
  recipient: BOB,
  recipientLabel: "Bakery",
  token: "fund",
  symbol: "CAISSE",
  contract: TOKEN,
};
const prepared: PreparedTx = { transactionId: "tx1", raw, safeTxHash: hash, kind: "TOKEN_TRANSFER", summary, ctx: CTX };
const shown = { transactionId: "tx1", raw, safeTxHash: hash, kind: "TOKEN_TRANSFER", summary };

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("decideSigning", () => {
  it("ok: the challenge is exactly the browser-computed hash, base64url", () => {
    const d = decideSigning({ prepared, shown });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.hash).toBe(hash);
    expect(d.challenge).toBe(base64url(hexToBytes(hash)));
    expect(d.challenge).toHaveLength(43);
    expect(d.decoded.calls).toEqual([{ type: "erc20_transfer", token: TOKEN, to: BOB, units: "12500000" }]);
  });

  it("ok with only the id and hash a proposal returned (checked against the answer's summary)", () => {
    const d = decideSigning({ prepared, shown: { transactionId: "tx1", safeTxHash: hash } });
    expect(d.ok).toBe(true);
  });

  it("the challenge never comes from the server's hash: a different hash blocks", () => {
    const other = hashOf(rawTransfer(EVE, BigInt(1)));
    const d = decideSigning({
      prepared: { ...prepared, safeTxHash: other },
      shown: { transactionId: "tx1" },
    });
    expect(d).toMatchObject({ ok: false, reason: "hash" });
  });

  it("raw fields rewritten with a matching hash but the old summary: check fails", () => {
    const evil = rawTransfer(EVE, parseUnits("12.5", 6));
    const d = decideSigning({
      prepared: { ...prepared, raw: evil, safeTxHash: hashOf(evil) },
      shown: { transactionId: "tx1", summary },
    });
    expect(d).toMatchObject({ ok: false, reason: "check", mismatch: "recipient" });
  });

  it("fields that differ from what the card showed block, even if consistent", () => {
    const evil = rawTransfer(EVE, parseUnits("12.5", 6));
    const d = decideSigning({ prepared: { ...prepared, raw: evil, safeTxHash: hashOf(evil) }, shown });
    expect(d).toMatchObject({ ok: false, reason: "changed" });
    // what the server sends now is still shown, decoded
    expect(d.decoded?.calls[0]).toMatchObject({ type: "erc20_transfer", to: EVE });
  });

  it("another transaction id, hash or kind than the card's blocks", () => {
    expect(decideSigning({ prepared: { ...prepared, transactionId: "tx2" }, shown })).toMatchObject({
      ok: false,
      reason: "changed",
    });
    expect(
      decideSigning({ prepared, shown: { ...shown, safeTxHash: hashOf(rawTransfer(BOB, BigInt(2))) } }),
    ).toMatchObject({ ok: false, reason: "changed" });
    expect(decideSigning({ prepared, shown: { ...shown, kind: "REJECTION" } })).toMatchObject({
      ok: false,
      reason: "changed",
    });
  });

  it("right after a proposal the full check runs against the answer's summary", () => {
    const d = decideSigning({
      prepared: { ...prepared, summary: { ...summary, recipient: EVE } as SafeTxSummary },
      shown: { transactionId: "tx1", safeTxHash: hash },
    });
    expect(d).toMatchObject({ ok: false, reason: "check", mismatch: "recipient" });
  });

  it("an unreadable proposal is refused", () => {
    const d = decideSigning({ prepared: { ...prepared, summary: null }, shown: { transactionId: "tx1" } });
    expect(d).toMatchObject({ ok: false, reason: "check", mismatch: "kind" });
  });

  it("an unknown call is refused when the page showed no summary", () => {
    const unknown: RawSafeTx = { ...raw, to: EVE, data: "0xdeadbeef" };
    const d = decideSigning({
      prepared: { ...prepared, raw: unknown, safeTxHash: hashOf(unknown) },
      shown: { transactionId: "tx1" },
    });
    expect(d).toMatchObject({ ok: false, reason: "check", mismatch: "unknown_call" });
  });

  it("a delegate call that is no batch is refused when the page showed no summary", () => {
    const dc: RawSafeTx = { ...raw, operation: 1 };
    const d = decideSigning({ prepared: { ...prepared, raw: dc, safeTxHash: hashOf(dc) }, shown: { transactionId: "tx1" } });
    expect(d).toMatchObject({ ok: false, reason: "check" });
  });

  it("raw fields that cannot be decoded block as invalid", () => {
    const bad = { ...raw, to: "0x1234" as `0x${string}` };
    expect(decideSigning({ prepared: { ...prepared, raw: bad }, shown: { transactionId: "tx1" } })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });

  it("sameRaw ignores address and data case only", () => {
    expect(sameRaw(raw, { ...raw, to: raw.to.toLowerCase() as never, data: raw.data.toUpperCase().replace("0X", "0x") as never })).toBe(true);
    expect(sameRaw(raw, { ...raw, value: "1" })).toBe(false);
    expect(sameRaw(raw, { ...raw, nonce: 4 })).toBe(false);
  });
});
