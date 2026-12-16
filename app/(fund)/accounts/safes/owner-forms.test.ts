// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import type { SafeSignerCandidate } from "@/services/safe/action-types";
import { ownerRuleViolation } from "@/services/safe/owner-rules";

import {
  OTHER_HOLDER,
  canReplaceKey,
  candidateProblem,
  checksummed,
  draftPersonId,
  holderOf,
  ownersAreDistinctPeople,
  percentOfMarket,
  reviewRows,
} from "./owner-forms";

const lower = "0x8ad5a865cc1942b1b2b36c186403f89bff512aa0";
const good = "0x8AD5a865cc1942B1b2b36C186403f89bfF512aA0";

const candidate = (check: NonNullable<SafeSignerCandidate["key"]>["check"] | null): SafeSignerCandidate => ({
  userId: "u1",
  name: "Ann",
  email: "ann@example.org",
  role: "ADMIN",
  key: check ? { address: good, registeredAt: "2026-05-01T10:00:00.000Z", check } : null,
});

describe("holder drafts", () => {
  it("gives a team member, a typed name, or nothing", () => {
    expect(holderOf({ choice: "u1", name: "ignored", acknowledged: false })).toEqual({ userId: "u1" });
    expect(holderOf({ choice: OTHER_HOLDER, name: " Zoé ", acknowledged: false })).toEqual({ name: "Zoé" });
    expect(holderOf({ choice: OTHER_HOLDER, name: "  ", acknowledged: false })).toBeUndefined();
    expect(holderOf({ choice: "", name: "Zoé", acknowledged: false })).toBeUndefined();
  });

  it("counts a wallet held by a passkey owner as that person", () => {
    const personId = draftPersonId({ choice: "u1", name: "", acknowledged: true });
    const owners = [
      { kind: "PASSKEY" as const, personId: "u1" },
      { kind: "PASSKEY" as const, personId: "u2" },
      { kind: "EXTERNAL" as const, personId },
    ];
    expect(ownerRuleViolation(owners, 2)).toBe("rules_one_person");
    expect(ownersAreDistinctPeople(owners)).toBe(false);
    expect(ownersAreDistinctPeople(owners.slice(0, 2))).toBe(true);
  });
});

describe("candidateProblem", () => {
  it("names why a member cannot be chosen", () => {
    expect(candidateProblem(undefined)).toBe("missing");
    expect(candidateProblem(candidate(null))).toBe("missing");
    expect(candidateProblem(candidate({ ok: false, reason: "code" }))).toBe("code");
    expect(candidateProblem(candidate({ ok: true, address: good, deployed: false }))).toBe("notDeployed");
    expect(candidateProblem(candidate({ ok: true, address: good, deployed: true }))).toBeNull();
  });
});

describe("reviewRows", () => {
  it("lists team keys with their date and external wallets with their holder, full addresses", () => {
    const rows = reviewRows({
      memberUserIds: ["u1"],
      candidates: [candidate({ ok: true, address: good, deployed: true })],
      externals: [
        { address: lower, label: "Ledger", holder: { name: "Zoé" } },
        { address: good, label: "", holder: { userId: "u1" } },
      ],
      memberName: () => "Ann",
    });
    expect(rows).toEqual([
      { kind: "team", id: "u1", name: "Ann", address: good, registeredAt: "2026-05-01T10:00:00.000Z" },
      { kind: "external", id: lower, holder: "Zoé", label: "Ledger", address: good },
      { kind: "external", id: good, holder: "Ann", label: "", address: good },
    ]);
  });
});

describe("checksummed", () => {
  it("checksums a valid address and refuses the rest", () => {
    expect(checksummed(` ${lower} `)).toBe(good);
    expect(checksummed("0x1234")).toBeNull();
    expect(checksummed(good.slice(0, -2) + "a0")).toBeNull();
  });
});

describe("canReplaceKey", () => {
  const risk = { safeId: "s", name: "Reserve", threshold: 2, usableAfter: 1 };
  it("waits for the read, and for the confirmation when Safes fall short", () => {
    expect(canReplaceKey(null, true)).toBe(false);
    expect(canReplaceKey([], false)).toBe(true);
    expect(canReplaceKey([risk], false)).toBe(false);
    expect(canReplaceKey([risk], true)).toBe(true);
  });
});

describe("percentOfMarket", () => {
  it("rounds down to one decimal", () => {
    expect(percentOfMarket("9499", "10000")).toBe("94.9");
    expect(percentOfMarket("9950", "10000")).toBe("99.5");
    expect(percentOfMarket("1000000000000000000", "1066310000000000000")).toBe("93.7");
    expect(percentOfMarket("1", "0")).toBeNull();
  });
});
