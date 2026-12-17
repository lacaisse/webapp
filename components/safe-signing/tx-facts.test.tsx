// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, parseUnits } from "viem";
import { describe, expect, it } from "vitest";

import fr from "@/messages/fr.json";
import { BREAD_CONTRACTS_BY_CHAIN, COW_CONTRACTS_BY_CHAIN, EURE_BY_CHAIN } from "@/services/convert/assets";
import {
  APP_DATA_HASH,
  erc20ApproveData,
  orderFromJson,
  orderUid,
  setPreSignatureData,
  type JsonCowOrder,
} from "@/services/convert/cow-order";
import { erc20TransferData } from "@/services/safe/safe-tx";
import { decodeSafeTx, type RawSafeTx, type TxContext } from "@/services/safe/verify/types";

import { TxFacts, type TxFactsProps } from "./tx-facts";

const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const CTX: TxContext = { tokens: [{ key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 }], orders: [] };

function render(props: TxFactsProps) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Europe/Brussels">
      <TxFacts {...props} />
    </NextIntlClientProvider>,
  );
}

const raw: RawSafeTx = {
  chainId: 100,
  safeAddress: SAFE,
  to: TOKEN,
  value: "0",
  data: erc20TransferData(BOB, parseUnits("12.5", 6)),
  operation: 0,
  nonce: 4,
};
const decoded = decodeSafeTx(raw);

describe("TxFacts", () => {
  it("shows full addresses, human amount with raw units, token contract and hashes", () => {
    const html = render({ raw, safeTxHash: decoded.safeTxHash, decoded, ctx: CTX });
    expect(html).toContain(BOB);
    expect(html).toContain(TOKEN);
    expect(html).toContain(SAFE);
    expect(html).toContain("12.5 CAISSE");
    expect(html).toContain("12500000 unités");
    expect(html).toContain(decoded.safeTxHash);
    expect(html).toContain(decoded.domainHash);
    expect(html).toContain(decoded.messageHash);
    expect(html).toContain("Gnosis (chaîne 100)");
    expect(html).toContain("https://gnosisscan.io/address/" + BOB);
  });

  it("a token the context does not know: raw units and its full address", () => {
    const html = render({ raw, safeTxHash: decoded.safeTxHash, decoded, ctx: { tokens: [], orders: [] } });
    expect(html).toContain("12500000 unités d’un jeton que La Caisse ne connaît pas");
    expect(html).toContain(TOKEN);
  });

  it("labels are marked as names typed in La Caisse and rendered as text", () => {
    const html = render({
      raw,
      safeTxHash: decoded.safeTxHash,
      decoded,
      ctx: CTX,
      labels: { [BOB.toLowerCase()]: "<img src=x onerror=alert(1)>" },
    });
    expect(html).toContain("Nom dans La Caisse : &lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
  });

  it("an unknown recipient is flagged when labels are given", () => {
    const html = render({ raw, safeTxHash: decoded.safeTxHash, decoded, ctx: CTX, labels: {} });
    expect(html).toContain("Adresse inconnue");
  });

  it("unknown calls are shown in red with to, value and data", () => {
    const odd: RawSafeTx = { ...raw, to: BOB, data: "0xdeadbeef", value: "7" };
    const d = decodeSafeTx(odd);
    const html = render({ raw: odd, safeTxHash: d.safeTxHash, decoded: d, ctx: CTX, failed: true });
    expect(html).toContain("Appel inconnu");
    expect(html).toContain("0xdeadbeef");
    expect(html).toContain("bg-destructive/10");
    expect(html).toMatch(/<details[^>]*open/);
  });

  it("a threshold drop is shown as before → after and flagged", () => {
    const d = { ...decoded, calls: [{ type: "change_threshold" as const, threshold: 1 }] };
    const html = render({ raw, safeTxHash: d.safeTxHash, decoded: d, ctx: CTX, currentThreshold: 2 });
    expect(html).toContain("2 → 1");
    expect(html).toContain("Affaiblit le Safe");
  });
});

describe("TxFacts for a CoW pre-signature", () => {
  const cow = COW_CONTRACTS_BY_CHAIN[100]!;
  const bread = BREAD_CONTRACTS_BY_CHAIN[100]!;
  const EURE = getAddress(EURE_BY_CHAIN[100]!);
  const order: JsonCowOrder = {
    sellToken: EURE,
    buyToken: getAddress(bread.bread),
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
  const presign: RawSafeTx = {
    chainId: 100, safeAddress: SAFE, to: getAddress(cow.settlement), value: "0",
    data: setPreSignatureData(uid, true), operation: 0, nonce: 9,
  };
  const d = decodeSafeTx(presign);
  const ctx: TxContext = { tokens: [{ key: "eure", address: EURE, symbol: "EURe", decimals: 18 }], orders: [order] };

  it("shows what the matched order sells, receives at least, to whom and until when", () => {
    const html = render({ raw: presign, safeTxHash: d.safeTxHash, decoded: d, ctx });
    expect(html).toContain("Vend");
    expect(html).toContain("10 EURe");
    expect(html).toContain("Reçoit au moins");
    expect(html).toContain("9.5 BREAD");
    expect(html).toContain("Ce Safe");
    expect(html).toContain("Valable jusqu");
    expect(html).toContain("2027"); // 1 800 000 000 s = 15 Jan 2027
  });

  it("another receiver is shown in full; no matching order is said plainly", () => {
    const other = { ...order, receiver: BOB };
    const uid2 = orderUid(100, getAddress(cow.settlement), orderFromJson(other), SAFE);
    const raw2 = { ...presign, data: setPreSignatureData(uid2, true) };
    const d2 = decodeSafeTx(raw2);
    const html = render({ raw: raw2, safeTxHash: d2.safeTxHash, decoded: d2, ctx: { ...ctx, orders: [other] } });
    expect(html).toContain(BOB);
    expect(html).not.toContain("Ce Safe");
    const none = render({ raw: presign, safeTxHash: d.safeTxHash, decoded: d, ctx: { ...ctx, orders: [] } });
    expect(none).toContain("La Caisse n&#x27;a aucune trace de cet ordre");
  });

  it("WXDAI amounts are human, not raw units only", () => {
    const approve: RawSafeTx = {
      chainId: 100, safeAddress: SAFE, to: getAddress(bread.wxdai), value: "0",
      data: erc20ApproveData(getAddress(cow.vaultRelayer), parseUnits("3", 18)), operation: 0, nonce: 9,
    };
    const da = decodeSafeTx(approve);
    const html = render({ raw: approve, safeTxHash: da.safeTxHash, decoded: da, ctx: { tokens: [], orders: [] } });
    expect(html).toContain("3 WXDAI");
  });
});
