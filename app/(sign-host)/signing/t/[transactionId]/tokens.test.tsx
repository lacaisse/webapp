// SPDX-License-Identifier: AGPL-3.0-or-later
// Token names on the signing host: only tokens pinned in the code (EURe,
// WXDAI, BREAD by chain and contract address, and the native coin) are
// named; every other token gets a neutral mark and its contract below.
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, parseUnits } from "viem";
import { describe, expect, it } from "vitest";

import { pinnedTokenSymbol, TxFacts } from "@/components/safe-signing/tx-facts";
import en from "@/messages/en.json";
import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN } from "@/services/convert/assets";
import { APP_DATA_HASH, erc20ApproveData, orderFromJson, orderUid, setPreSignatureData, type JsonCowOrder } from "@/services/convert/cow-order";
import { erc20TransferData } from "@/services/safe/safe-tx";
import { decodeSafeTx, type DecodedSafeTx, type RawSafeTx, type TxContext } from "@/services/safe/verify/types";

import { SAFE, TOKEN, BOB } from "./test-fixtures";

const EURE = getAddress(EURE_BY_CHAIN[100]!);
const bread = BREAD_CONTRACTS_BY_CHAIN[100]!;
const WXDAI = getAddress(bread.wxdai);
const BREAD = getAddress(bread.bread);
const cow = COW_CONTRACTS_BY_CHAIN[100]!;
const MARK = en.signing.tx.unknownToken;
const NO_CTX: TxContext = { tokens: [], orders: [] };

function render(raw: RawSafeTx, ctx: TxContext, decoded: DecodedSafeTx = decodeSafeTx(raw), pinned = true) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Brussels">
      <TxFacts
        raw={raw}
        safeTxHash={decoded.safeTxHash}
        decoded={decoded}
        ctx={ctx}
        pinnedTokens={pinned ? { unknownText: MARK } : undefined}
      />
    </NextIntlClientProvider>,
  ).replace(/&#x27;/g, "'");
}

const transfer = (token: string, units: bigint): RawSafeTx => ({
  chainId: 100,
  safeAddress: SAFE,
  to: getAddress(token),
  value: "0",
  data: erc20TransferData(BOB, units),
  operation: 0,
  nonce: 1,
});

/** The text right after the mark: the contract address. */
function addressAfterMark(html: string): string | null {
  const i = html.indexOf(MARK);
  if (i < 0) return null;
  return /0x[0-9a-fA-F]{40}/.exec(html.slice(i))?.[0] ?? null;
}

describe("pinnedTokenSymbol", () => {
  it("names the pinned tokens by contract address on their chain only", () => {
    expect(pinnedTokenSymbol(100, EURE)).toBe("EURe");
    expect(pinnedTokenSymbol(100, EURE.toLowerCase())).toBe("EURe");
    expect(pinnedTokenSymbol(100, WXDAI)).toBe("WXDAI");
    expect(pinnedTokenSymbol(100, BREAD)).toBe("BREAD");
    expect(pinnedTokenSymbol(100, TOKEN)).toBeNull();
    expect(pinnedTokenSymbol(1, EURE)).toBeNull();
  });
});

describe("TxFacts with pinned token names", () => {
  it("a pinned token is named from the code, with the human amount", () => {
    const html = render(transfer(EURE, parseUnits("12.5", 18)), NO_CTX);
    expect(html).toContain("12.5 EURe");
    expect(html).not.toContain(MARK);
  });

  it("a context that calls another contract 'EURe' gets the mark, not the name", () => {
    const ctx: TxContext = { tokens: [{ key: "fund", address: TOKEN, symbol: "EURe", decimals: 6 }], orders: [] };
    const html = render(transfer(TOKEN, parseUnits("12.5", 6)), ctx);
    expect(html).not.toContain("EURe");
    expect(html).toContain(MARK);
    expect(html).toContain("12500000 units");
    expect(addressAfterMark(html)).toBe(TOKEN);
  });

  it("a context that gives the real EURe contract another symbol still shows EURe", () => {
    const ctx: TxContext = { tokens: [{ key: "eure", address: EURE, symbol: "FAKE", decimals: 6 }], orders: [] };
    const html = render(transfer(EURE, parseUnits("2", 18)), ctx);
    expect(html).toContain("2 EURe");
    expect(html).not.toContain("FAKE");
  });

  it("approve of an unknown token: the mark and its contract", () => {
    const raw: RawSafeTx = {
      ...transfer(TOKEN, BigInt(1)),
      data: erc20ApproveData(getAddress(cow.vaultRelayer), parseUnits("3", 18)),
    };
    const decoded = decodeSafeTx(raw);
    expect(decoded.calls[0]?.type).toBe("erc20_approve");
    const html = render(raw, { tokens: [{ key: "x", address: TOKEN, symbol: "WXDAI", decimals: 18 }], orders: [] }, decoded);
    expect(html).toContain(MARK);
    expect(html).not.toContain("WXDAI");
    expect(addressAfterMark(html)).toBe(TOKEN);
  });

  it("exchange order: both sides named from the code or marked", () => {
    const order: JsonCowOrder = {
      sellToken: EURE,
      buyToken: TOKEN,
      receiver: SAFE,
      sellAmount: parseUnits("10", 18).toString(),
      buyAmount: parseUnits("9.5", 18).toString(),
      validTo: 1_800_000_000,
      appData: APP_DATA_HASH,
      feeAmount: "0",
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
    };
    const uid = orderUid(100, getAddress(cow.settlement), orderFromJson(order), SAFE);
    const raw: RawSafeTx = {
      chainId: 100,
      safeAddress: SAFE,
      to: getAddress(cow.settlement),
      value: "0",
      data: setPreSignatureData(uid, true),
      operation: 0,
      nonce: 9,
    };
    const ctx: TxContext = {
      tokens: [{ key: "x", address: TOKEN, symbol: "BREAD", decimals: 18 }],
      orders: [order],
    };
    const html = render(raw, ctx);
    expect(html).toContain("10 EURe");
    expect(html).toContain(MARK);
    expect(html).toContain("9.5");
    expect(html).not.toContain("BREAD");
    expect(addressAfterMark(html)).toBe(TOKEN);
  });

  it("wrap, unwrap, mint and burn: names from the code, the native coin from the chain table", () => {
    const raw = transfer(WXDAI, BigInt(1));
    const base = decodeSafeTx(raw);
    const ctx: TxContext = { tokens: [{ key: "native", address: null, symbol: "TYPEDNATIVE", decimals: 18 }], orders: [] };
    const calls = [
      { type: "wxdai_deposit" as const, value: parseUnits("1", 18).toString() },
      { type: "wxdai_withdraw" as const, units: parseUnits("2", 18).toString() },
      { type: "bread_mint" as const, value: parseUnits("3", 18).toString(), receiver: SAFE },
      { type: "bread_burn" as const, units: parseUnits("4", 18).toString(), receiver: SAFE },
    ];
    const html = render(raw, ctx, { ...base, batch: true, calls } as unknown as DecodedSafeTx);
    expect(html).toContain("1 xDAI");
    expect(html).toContain("2 WXDAI");
    expect(html).toContain("3 xDAI");
    expect(html).toContain("4 BREAD");
    expect(html).not.toContain("TYPEDNATIVE");
    expect(html).not.toContain(MARK);
  });

  it("without the prop (fund pages) the context's names are shown as before", () => {
    const ctx: TxContext = { tokens: [{ key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 }], orders: [] };
    const html = render(transfer(TOKEN, parseUnits("12.5", 6)), ctx, undefined, false);
    expect(html).toContain("12.5 CAISSE");
    expect(html).not.toContain(MARK);
  });
});
