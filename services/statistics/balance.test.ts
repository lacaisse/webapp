// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import {
  NO_TIER,
  buildBalanceTable,
  classifyOperation,
  type BalanceDeposit,
  type BalanceOperation,
  type BalanceTier,
} from "./balance";

const utc = (y: number, m: number, d: number, h = 12) =>
  new Date(Date.UTC(y, m - 1, d, h));

const TIERS: BalanceTier[] = [
  { id: "tier_high", name: "High", allocationAmountCents: 22500 },
  { id: "tier_mid_b", name: "Middle B", allocationAmountCents: 15000 },
  { id: "tier_mid_a", name: "Middle A", allocationAmountCents: 15000 },
  { id: "tier_low", name: "Low", allocationAmountCents: 7500 },
];

function deposit(over: Partial<BalanceDeposit> = {}): BalanceDeposit {
  return {
    occurredAt: utc(2026, 3, 10),
    amountCents: 10000,
    memberId: "member_1",
    memberTierId: "tier_low",
    isCardTopUp: false,
    triggered: null,
    ...over,
  };
}

// An automatic allocation unless told otherwise.
function op(over: Partial<BalanceOperation> = {}): BalanceOperation {
  return {
    confirmedAt: utc(2026, 3, 10),
    type: "MINT",
    amountCents: 7500,
    memberId: "member_1",
    memberTierId: "tier_low",
    tierId: "tier_low",
    hasSource: true,
    hasPeriod: false,
    isCardTopUp: false,
    isReferral: false,
    isTerminalTopUp: false,
    trigger: "BANK_SYNC",
    ...over,
  };
}

const unlinked = { hasSource: false, hasPeriod: false };
const nonMember = { memberId: null, memberTierId: null, tierId: null };

function build(
  deposits: BalanceDeposit[],
  operations: BalanceOperation[] = [],
  tiers = TIERS,
) {
  const table = buildBalanceTable({ deposits, operations, tiers });
  return { ...table, total: table.rows[table.rows.length - 1] };
}

const cell = (contributionsCents: number, allocationsCents: number) => ({
  contributionsCents,
  allocationsCents,
  balanceCents: contributionsCents - allocationsCents,
});

describe("classifyOperation", () => {
  it.each<[string, Partial<BalanceOperation>, string]>([
    ["mint linked to a deposit", {}, "allocation"],
    [
      "mint of a period without deposits",
      { hasSource: false, hasPeriod: true, trigger: "ALLOCATION_RUN" },
      "allocation",
    ],
    [
      "manual mint attached to a deposit later",
      { trigger: "ADMIN_MANUAL_MINT" },
      "allocation",
    ],
    ["old mint with a tier only", { ...unlinked, trigger: null }, "allocation"],
    [
      "allocation run mint with a tier only",
      { ...unlinked, trigger: "ALLOCATION_RUN" },
      "allocation",
    ],
    [
      "open-banking top-up mint",
      { isCardTopUp: true, tierId: null, trigger: "CARD_TOPUP" },
      "topUp",
    ],
    [
      "referral reward",
      { ...unlinked, isReferral: true, tierId: null, trigger: "REFERRAL_REWARD" },
      "reward",
    ],
    // Admin credits snapshot the member's tier: that alone is no allocation.
    [
      "manual mint to a member with a tier",
      { ...unlinked, trigger: "ADMIN_MANUAL_MINT" },
      "manual",
    ],
    [
      "manual card credit",
      { ...unlinked, trigger: "CARD_TOPUP" },
      "manual",
    ],
    [
      "manual card debit",
      { ...unlinked, type: "BURN", trigger: "CARD_WITHDRAWAL" },
      "manual",
    ],
    [
      "direct mint",
      { ...unlinked, ...nonMember, trigger: "ADMIN_DIRECT_MINT" },
      "manual",
    ],
    [
      "direct burn",
      { ...unlinked, ...nonMember, type: "BURN", trigger: "ADMIN_DIRECT_BURN" },
      "manual",
    ],
    [
      "member mint without tier or trigger",
      { ...unlinked, tierId: null, trigger: null },
      "manual",
    ],
    [
      "member burn without trigger",
      { ...unlinked, type: "BURN", trigger: null },
      "manual",
    ],
    [
      "burn without member or trigger",
      { ...unlinked, ...nonMember, type: "BURN", trigger: null },
      "ignored",
    ],
    [
      "mint without member or trigger",
      { ...unlinked, ...nonMember, trigger: null },
      "ignored",
    ],
    [
      "payout burn",
      { ...unlinked, ...nonMember, type: "BURN", trigger: "PAYOUT_BURN" },
      "ignored",
    ],
    [
      "order settlement mint",
      { ...unlinked, ...nonMember, trigger: "ORDER_SETTLEMENT_MINT" },
      "ignored",
    ],
    [
      "order settlement burn",
      { ...unlinked, type: "BURN", trigger: "ORDER_SETTLEMENT_BURN" },
      "ignored",
    ],
    [
      "card transfer, credited side",
      { ...unlinked, trigger: "CARD_TRANSFER" },
      "ignored",
    ],
    [
      "card transfer, debited side",
      { ...unlinked, type: "BURN", trigger: "CARD_TRANSFER" },
      "ignored",
    ],
    [
      "terminal top-up",
      { ...unlinked, type: "TOPUP", isTerminalTopUp: true, trigger: "TERMINAL_TOPUP" },
      "ignored",
    ],
    [
      "terminal top-up reversal",
      { ...unlinked, type: "TOPUP_REVERSAL", isTerminalTopUp: true, trigger: null },
      "ignored",
    ],
  ])("%s", (_name, over, expected) => {
    expect(classifyOperation(op(over))).toBe(expected);
  });
});

describe("tier and amount of a contribution", () => {
  it("follows the allocation it triggered, not the member's tier today", () => {
    const { total } = build([
      deposit({
        memberTierId: "tier_high",
        triggered: { tierId: "tier_low", amountCents: 7500 },
      }),
    ]);
    expect(total.tiers).toEqual({ tier_low: cell(10000, 0) });
    expect(total.groups).toEqual({ "7500": cell(10000, 0) });
  });

  it("falls back to the member's tier and its current amount", () => {
    const { total } = build([deposit({ memberTierId: "tier_high" })]);
    expect(total.tiers).toEqual({ tier_high: cell(10000, 0) });
    expect(total.groups).toEqual({ "22500": cell(10000, 0) });
  });

  it("goes to the no-tier group when there is no tier at all", () => {
    const { total, groups, details } = build(
      [deposit(), deposit({ memberTierId: null })],
      [op({ tierId: null, memberTierId: null, amountCents: 4000 })],
    );
    expect(total.tiers[NO_TIER]).toEqual(cell(10000, 4000));
    expect(groups).toEqual([
      { key: "7500", amountCents: 7500, tierIds: ["tier_low"] },
      { key: NO_TIER, amountCents: null, tierIds: [] },
    ]);
    expect(details.map((d) => d.tierId)).toEqual(["tier_low", NO_TIER]);
  });
});

describe("amount groups", () => {
  it("sums tiers with the same amount and keeps them apart per tier", () => {
    const { total, groups, tiers, details } = build(
      [
        deposit({ memberTierId: "tier_mid_a", amountCents: 12000 }),
        deposit({ memberTierId: "tier_mid_b", amountCents: 20000 }),
        deposit({ memberTierId: "tier_low", amountCents: 5000 }),
      ],
      [
        op({ tierId: "tier_mid_a", amountCents: 15000 }),
        op({ tierId: "tier_mid_b", amountCents: 15000 }),
      ],
    );
    expect(total.groups["15000"]).toEqual(cell(32000, 30000));
    expect(total.tiers.tier_mid_a).toEqual(cell(12000, 15000));
    expect(total.tiers.tier_mid_b).toEqual(cell(20000, 15000));
    expect(groups).toEqual([
      { key: "7500", amountCents: 7500, tierIds: ["tier_low"] },
      {
        key: "15000",
        amountCents: 15000,
        tierIds: ["tier_mid_a", "tier_mid_b"],
      },
    ]);
    // Only the tiers that appear, by amount then name.
    expect(tiers.map((t) => t.id)).toEqual([
      "tier_low",
      "tier_mid_a",
      "tier_mid_b",
    ]);
    expect(details.map((d) => [d.groupKey, d.tierId])).toEqual([
      ["7500", "tier_low"],
      ["15000", "tier_mid_a"],
      ["15000", "tier_mid_b"],
    ]);
  });

  it("groups an allocation by what was credited, not the tier's amount now", () => {
    const { total, groups, details } = build(
      [deposit({ triggered: { tierId: "tier_low", amountCents: 6000 } })],
      [op({ amountCents: 6000 }), op({ amountCents: 7500 })],
    );
    expect(total.groups).toEqual({
      "6000": cell(10000, 6000),
      "7500": cell(0, 7500),
    });
    // The edited tier is listed under both amounts, without counting twice.
    expect(groups.map((g) => g.tierIds)).toEqual([["tier_low"], ["tier_low"]]);
    expect(details).toEqual([
      { groupKey: "6000", tierId: "tier_low", cell: cell(10000, 6000) },
      { groupKey: "7500", tierId: "tier_low", cell: cell(0, 7500) },
    ]);
  });
});

describe("others", () => {
  it("nets an open-banking deposit and its mint to zero", () => {
    const { total, groups } = build(
      [deposit({ isCardTopUp: true, amountCents: 2500 })],
      [op({ isCardTopUp: true, tierId: null, amountCents: 2500 })],
    );
    expect(groups).toEqual([]);
    expect(total).toMatchObject({
      topUpsCents: 0,
      globalExclCents: 0,
      globalInclCents: 0,
    });
  });

  it("counts a top-up deposit without a member as a top-up, not a donation", () => {
    const { total } = build([
      deposit({ isCardTopUp: true, memberId: null, amountCents: 2500 }),
    ]);
    expect(total).toMatchObject({ topUpsCents: 2500, unmatchedCents: 0 });
  });

  it("subtracts rewards and manual credits, adds manual debits back", () => {
    const { total } = build(
      [],
      [
        op({ ...unlinked, isReferral: true, tierId: null, amountCents: 1000 }),
        op({ ...unlinked, trigger: "ADMIN_MANUAL_MINT", amountCents: 500 }),
        op({
          ...unlinked,
          type: "BURN",
          trigger: "ADMIN_DIRECT_BURN",
          amountCents: 200,
        }),
      ],
    );
    expect(total).toMatchObject({
      rewardsCents: -1000,
      manualCents: -300,
      globalExclCents: -1300,
      globalInclCents: -1300,
      groups: {},
    });
  });

  it("counts unmatched transfers only in the balance including donations", () => {
    const { total } = build(
      [
        deposit(),
        deposit({ memberId: null, memberTierId: null, amountCents: 50000 }),
      ],
      [op()],
    );
    expect(total).toMatchObject({
      unmatchedCents: 50000,
      globalExclCents: 2500,
      globalInclCents: 52500,
    });
  });

  it("makes no row for a month with nothing but ignored operations", () => {
    const { rows } = build(
      [],
      [op({ ...unlinked, type: "TOPUP", isTerminalTopUp: true })],
    );
    expect(rows).toEqual([]);
  });
});

describe("rows", () => {
  const deposits = [
    deposit({ occurredAt: utc(2027, 1, 5), amountCents: 700 }),
    deposit({ occurredAt: utc(2026, 12, 31, 23), amountCents: 300 }),
    deposit({ occurredAt: utc(2026, 2, 1, 0), amountCents: 100 }),
    deposit({ occurredAt: utc(2026, 2, 9), amountCents: 50, memberId: null }),
    deposit({ occurredAt: utc(2026, 11, 3), amountCents: 40, isCardTopUp: true }),
  ];
  const operations = [
    op({ confirmedAt: utc(2026, 12, 1), amountCents: 7500 }),
    op({ confirmedAt: utc(2027, 1, 1, 0), amountCents: 7500 }),
    op({
      ...unlinked,
      confirmedAt: utc(2026, 2, 2),
      trigger: "CARD_TOPUP",
      amountCents: 30,
    }),
  ];

  it("lists months ascending, each year's subtotal after them, then the total", () => {
    const { rows } = build(deposits, operations);
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ["month", "2026-02"],
      ["month", "2026-11"],
      ["month", "2026-12"],
      ["year", "2026"],
      ["month", "2027-01"],
      ["year", "2027"],
      ["total", "total"],
    ]);
  });

  it("makes each year the sum of its months, and the total the sum of the years", () => {
    const { rows, total } = build(deposits, operations);
    const fields = [
      "unmatchedCents",
      "topUpsCents",
      "rewardsCents",
      "manualCents",
      "globalExclCents",
      "globalInclCents",
    ] as const;
    const flat = (r: (typeof rows)[number]) => [
      ...fields.map((f) => r[f]),
      r.groups["7500"]?.contributionsCents ?? 0,
      r.groups["7500"]?.allocationsCents ?? 0,
      r.groups["7500"]?.balanceCents ?? 0,
    ];
    const sum = (rs: typeof rows) =>
      rs.map(flat).reduce((a, b) => a.map((v, i) => v + b[i]));
    for (const year of ["2026", "2027"]) {
      const months = rows.filter(
        (r) => r.kind === "month" && r.key.startsWith(year),
      );
      expect(flat(rows.find((r) => r.key === year)!)).toEqual(sum(months));
    }
    expect(flat(total)).toEqual(sum(rows.filter((r) => r.kind === "year")));
  });

  it("accounts for every incoming transfer exactly once", () => {
    const { total } = build(deposits);
    const contributed = Object.values(total.groups).reduce(
      (n, c) => n + c.contributionsCents,
      0,
    );
    expect(contributed + total.topUpsCents + total.unmatchedCents).toBe(
      deposits.reduce((n, d) => n + d.amountCents, 0),
    );
  });

  it("does not drift where float addition would (0.10 + 0.20)", () => {
    const { total } = build([
      deposit({ amountCents: 10 }),
      deposit({ amountCents: 20 }),
    ]);
    expect(total.globalExclCents).toBe(30);
  });

  it("has no rows without data", () => {
    expect(buildBalanceTable({ deposits: [], operations: [], tiers: TIERS })).toEqual(
      { groups: [], tiers: [], details: [], rows: [] },
    );
  });
});
