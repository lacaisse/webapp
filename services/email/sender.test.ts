// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { formatSender } from "./sender";

const ADDRESS = "hello@fund.example";

describe("formatSender", () => {
  it.each(["Zinne", "Caisse d'entraide", "Été à Liège & co", "Fonds - Gent!"])(
    "leaves a name without special characters as it is: %s",
    (name) => {
      expect(formatSender(name, ADDRESS)).toBe(`${name} <${ADDRESS}>`);
    },
  );

  it.each([..."()<>[]:;@,."])("quotes a name holding %s", (char) => {
    expect(formatSender(`A${char}B`, ADDRESS)).toBe(`"A${char}B" <${ADDRESS}>`);
  });

  it("escapes quotes and backslashes inside the quotes", () => {
    expect(formatSender('The "Big" \\ Fund', ADDRESS)).toBe(
      `"The \\"Big\\" \\\\ Fund" <${ADDRESS}>`,
    );
  });

  it("keeps the value on one line", () => {
    expect(formatSender("A\r\nB", ADDRESS)).toBe(`A B <${ADDRESS}>`);
  });
});
