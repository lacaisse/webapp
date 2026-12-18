// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import type { SafeTxSummary } from "@/services/safe/types";

import { celoListTextKey, isLowGas, parseSummary, summaryLine, thresholdChange } from "./format";

const MATCH: SafeTxSummary = {
  kind: "MATCH_OWNERS",
  added: [],
  removed: [],
  threshold: 1,
  previousThreshold: 2,
};
const t = (key: string) => key;

describe("MATCH_OWNERS summary", () => {
  it("is parsed, described and reports its threshold change", () => {
    expect(parseSummary(MATCH)).toEqual(MATCH);
    expect(summaryLine(MATCH, t, null)).toBe("celo.tx.matchOwners");
    expect(summaryLine(null, t, null, { kind: "MATCH_OWNERS" })).toBe("tx.kinds.MATCH_OWNERS");
    expect(thresholdChange(MATCH)).toEqual({ kind: "MATCH_OWNERS", from: 2, to: 1 });
  });
});

describe("isLowGas", () => {
  const half = "500000000000000000"; // 0.5

  it("warns below 0.05 xDAI on Gnosis (the default) and below 1 CELO on Celo", () => {
    expect(isLowGas(half)).toBe(false);
    expect(isLowGas("49999999999999999")).toBe(true);
    expect(isLowGas(half, 42220)).toBe(true);
    expect(isLowGas(null, 42220)).toBe(false);
  });
});

describe("celoListTextKey", () => {
  it("tells being created, waiting, taken and not started apart", () => {
    expect(celoListTextKey({ status: "DEPLOYING", errorMessage: null })).toBe("celo.phase.deploying.title");
    expect(celoListTextKey({ status: "ACTIVATING", errorMessage: null })).toBe("celo.phase.collecting.title");
    expect(celoListTextKey({ status: "ACTIVATING", errorMessage: "celo_address_taken" })).toBe("celo.listTaken");
    expect(celoListTextKey({ status: "FAILED", errorMessage: null })).toBe("celo.phase.ready.title");
  });
});
