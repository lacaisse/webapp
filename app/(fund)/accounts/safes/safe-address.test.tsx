// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import fr from "@/messages/fr.json";
import type { SafeAddressProof } from "@/services/safe/safe-address";

import { SafeListAddress } from "./safe-address";

const ADDRESS = "0x7a5E5AFE00000000000000000000000000C0FFEe";
const copyLabel = fr.common.copy.label;

function render(proof: SafeAddressProof) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Europe/Brussels">
      <SafeListAddress address={ADDRESS} proof={proof} />
    </NextIntlClientProvider>,
  );
}

describe("SafeListAddress (accounts list)", () => {
  it("offers the copy button only for a proven address", () => {
    expect(render("proven")).toContain(`aria-label="${copyLabel}"`);
    for (const proof of ["unproven", "differs"] as const) {
      const html = render(proof);
      expect(html).toContain("0x7a5E");
      expect(html).not.toContain(`aria-label="${copyLabel}"`);
    }
  });
});
