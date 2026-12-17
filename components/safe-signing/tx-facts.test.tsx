// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, parseUnits } from "viem";
import { describe, expect, it } from "vitest";

import fr from "@/messages/fr.json";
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
