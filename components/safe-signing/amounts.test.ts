// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { chainName, nativeAmount, tokenAmount, unitsToDecimal } from "./amounts";

describe("amounts", () => {
  it("formats units with every digit kept", () => {
    expect(unitsToDecimal("12500000", 6)).toBe("12.5");
    expect(unitsToDecimal("1", 18)).toBe("0.000000000000000001");
    expect(unitsToDecimal("0", 18)).toBe("0");
    expect(unitsToDecimal("123456789012345678901234567890", 18)).toBe("123456789012.34567890123456789");
    expect(unitsToDecimal("42", 0)).toBe("42");
  });

  it("an unknown token keeps raw units only", () => {
    const a = tokenAmount({ tokens: [], orders: [] }, "0xf00d00000000000000000000000000000000f00d", "5");
    expect(a).toEqual({ units: "5", human: null, symbol: null, token: "0xf00d00000000000000000000000000000000f00d" });
  });

  it("a known token by address, any case", () => {
    const ctx = { tokens: [{ address: "0xF00D00000000000000000000000000000000F00D" as const, symbol: "CAISSE", decimals: 6 }], orders: [] };
    expect(tokenAmount(ctx, "0xf00d00000000000000000000000000000000f00d", "1500000").human).toBe("1.5");
  });

  it("native amounts and the name on Celo", () => {
    expect(nativeAmount(42220, null, "1500000000000000000")).toMatchObject({ human: "1.5", symbol: "CELO" });
    expect(chainName(42220)).toBe("Celo");
  });

  it("native amounts on Gnosis use 18 decimals", () => {
    expect(nativeAmount(100, null, "250000000000000000")).toMatchObject({ human: "0.25", symbol: "xDAI" });
  });
});
