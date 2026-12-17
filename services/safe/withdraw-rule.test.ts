// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { withdrawNeedsStepUp, withdrawRight } from "./withdraw-rule";

const base = { userId: "me", proposerId: "p", isSafeOwner: false, isFundOwner: false, signerUserIds: [] as (string | null)[] };

describe("withdrawRight", () => {
  it("the proposer always, without step-up", () => {
    const r = withdrawRight({ ...base, proposerId: "me", signerUserIds: ["me", "x", null] });
    expect(r).toBe("proposer");
    expect(withdrawNeedsStepUp(r!)).toBe(false);
  });

  it("an owner of the Safe always, with step-up", () => {
    const r = withdrawRight({ ...base, isSafeOwner: true, signerUserIds: ["p", "x"] });
    expect(r).toBe("safe_owner");
    expect(withdrawNeedsStepUp(r!)).toBe(true);
  });

  it("a fund OWNER only while nobody but the proposer signed", () => {
    expect(withdrawRight({ ...base, isFundOwner: true })).toBe("fund_owner");
    expect(withdrawRight({ ...base, isFundOwner: true, signerUserIds: ["p"] })).toBe("fund_owner");
    expect(withdrawRight({ ...base, isFundOwner: true, signerUserIds: ["p", "x"] })).toBeNull();
    // A signature made outside La Caisse counts as someone else's.
    expect(withdrawRight({ ...base, isFundOwner: true, signerUserIds: [null] })).toBeNull();
    // A proposal without a recorded proposer: any signature is someone else's.
    expect(withdrawRight({ ...base, proposerId: null, isFundOwner: true, signerUserIds: ["p"] })).toBeNull();
    expect(withdrawNeedsStepUp("fund_owner")).toBe(true);
  });

  it("anyone else: no", () => {
    expect(withdrawRight(base)).toBeNull();
  });
});
