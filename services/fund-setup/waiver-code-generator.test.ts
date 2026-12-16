// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { generateWaiverCode } from "./waiver-code-generator";
import {
  WAIVER_CODE_ALPHABET,
  WAIVER_CODE_LENGTH,
  formatWaiverCode,
  isWellFormedWaiverCode,
  normaliseWaiverCode,
} from "./waiver-codes";

describe("generateWaiverCode", () => {
  it("is 12 symbols of the alphabet, and not the same twice", () => {
    const a = generateWaiverCode();
    const b = generateWaiverCode();
    expect(a).toHaveLength(WAIVER_CODE_LENGTH);
    for (const ch of a) expect(WAIVER_CODE_ALPHABET).toContain(ch);
    expect(isWellFormedWaiverCode(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("survives the formatted spelling round trip", () => {
    const code = generateWaiverCode();
    expect(normaliseWaiverCode(formatWaiverCode(code))).toBe(code);
  });
});
