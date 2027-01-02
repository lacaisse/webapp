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

  it.each(["A\r\nB", "A\tB", "A\u0000B", "A\u007f\u0085B", "  A \u001b  B\n"])(
    "turns control characters into single spaces: %j",
    (name) => {
      expect(formatSender(name, ADDRESS)).toBe(`A B <${ADDRESS}>`);
    },
  );

  it.each(["", "   ", "\r\n\u0000"])("is the bare address without a name: %j", (name) => {
    expect(formatSender(name, ADDRESS)).toBe(ADDRESS);
  });
});
