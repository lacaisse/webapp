// SPDX-License-Identifier: AGPL-3.0-or-later
// The fund's balance per month and year: contributions received minus
// allocations distributed, split by allocation amount. Pure (no I/O), so the
// loader in ./balance-data.ts stays thin and this file carries the tests.
//
// Everything is in integer cents. Money in counts positive and tokens out
// negative, so every balance reads "in minus out".
//
// Only CONFIRMED token operations may be passed in: the loader filters PENDING
// and FAILED ones out, nothing here can tell them apart.

import { monthKey } from "./aggregate";

export type BalanceTier = {
  id: string;
  name: string;
  allocationAmountCents: number;
};

// An INCOMING bank row.
export type BalanceDeposit = {
  occurredAt: Date;
  amountCents: number;
  memberId: string | null;
  memberTierId: string | null;
  // The deposit pays an open-banking card top-up.
  isCardTopUp: boolean;
  // The allocation this deposit led to, if any.
  triggered: { tierId: string | null; amountCents: number } | null;
};

// A CONFIRMED token operation.
export type BalanceOperation = {
  confirmedAt: Date;
  type: "MINT" | "BURN" | "TOPUP" | "TOPUP_REVERSAL";
  amountCents: number; // always positive, `type` gives the direction
  memberId: string | null;
  memberTierId: string | null;
  tierId: string | null; // the member's tier when the operation was made
  hasSource: boolean;
  hasPeriod: boolean;
  isCardTopUp: boolean;
  isReferral: boolean;
  isTerminalTopUp: boolean;
  trigger: string | null; // TransactionAnnotation.trigger
};

export type BalanceCell = {
  contributionsCents: number;
  allocationsCents: number;
  balanceCents: number;
};

export type BalanceRow = {
  key: string; // "2026-03" for a month, "2026" for a year, "total"
  kind: "month" | "year" | "total";
  groups: Record<string, BalanceCell>; // by BalanceGroup.key
  tiers: Record<string, BalanceCell>; // by tier id, or NO_TIER
  unmatchedCents: number;
  topUpsCents: number;
  rewardsCents: number;
  manualCents: number;
  globalExclCents: number;
  globalInclCents: number;
};

export type BalanceGroup = {
  key: string; // the allocation amount in cents, or NO_TIER
  amountCents: number | null;
  tierIds: string[];
};

// One tier within one amount group, over the whole input. A tier whose amount
// was edited has one line per amount, so the lines of a group always add up to
// that group's total.
export type BalanceDetail = {
  groupKey: string;
  tierId: string; // or NO_TIER
  cell: BalanceCell;
};

export type BalanceTable = {
  groups: BalanceGroup[]; // ascending amount, NO_TIER last
  tiers: BalanceTier[]; // those that appear, by amount then name
  details: BalanceDetail[]; // in the order of `groups`, then `tiers`
  rows: BalanceRow[]; // months ascending, each year after its months, then total
};

export const NO_TIER = "none";

// An admin credited or debited tokens by hand. CARD_TOPUP is also the trigger
// of open-banking top-ups; those are recognised by their relation first.
const MANUAL_TRIGGERS = new Set([
  "ADMIN_MANUAL_MINT",
  "ADMIN_DIRECT_MINT",
  "ADMIN_DIRECT_BURN",
  "CARD_TOPUP",
  "CARD_WITHDRAWAL",
]);

const ALLOCATION_TRIGGERS = new Set([
  "BANK_SYNC",
  "PERIOD_CLOSE",
  "MANUAL_ATTRIBUTION",
  "ALLOCATION_RUN",
]);

export function classifyOperation(
  op: BalanceOperation,
): "allocation" | "topUp" | "reward" | "manual" | "ignored" {
  // Paid at a terminal: 1 € paid is 1 € credited, and the euro side is not one
  // of the fund's bank rows. Neutral, so it is left out.
  if (op.isTerminalTopUp || op.type === "TOPUP" || op.type === "TOPUP_REVERSAL") {
    return "ignored";
  }
  if (op.type === "MINT") {
    if (op.isCardTopUp) return "topUp";
    if (op.isReferral) return "reward";
    // A credit tied to a deposit or an allocation period is an allocation,
    // also when an admin made it by hand and attached it to the deposit later.
    if (op.memberId && (op.hasSource || op.hasPeriod)) return "allocation";
    // The tier alone proves nothing once a trigger says otherwise: manual
    // credits and card-to-card transfers snapshot the member's tier too.
    if (
      op.memberId &&
      op.tierId &&
      (op.trigger === null || ALLOCATION_TRIGGERS.has(op.trigger))
    ) {
      return "allocation";
    }
  }
  if (op.trigger !== null) {
    // Anything else (payout burns, order settlements, card and account
    // transfers…) only moves tokens around or happens after the allocation.
    return MANUAL_TRIGGERS.has(op.trigger) ? "manual" : "ignored";
  }
  // Rows older than the audit trail have no trigger; a member's one was made
  // by an admin on that member's card.
  return op.memberId ? "manual" : "ignored";
}

function emptyCell(): BalanceCell {
  return { contributionsCents: 0, allocationsCents: 0, balanceCents: 0 };
}

function emptyRow(key: string, kind: BalanceRow["kind"]): BalanceRow {
  return {
    key,
    kind,
    groups: {},
    tiers: {},
    unmatchedCents: 0,
    topUpsCents: 0,
    rewardsCents: 0,
    manualCents: 0,
    globalExclCents: 0,
    globalInclCents: 0,
  };
}

// One counted movement, already placed.
type Entry =
  | {
      to: "contribution" | "allocation";
      groupKey: string;
      tierId: string;
      cents: number; // positive; `to` gives the direction
    }
  | { to: "unmatched" | "topUps" | "rewards" | "manual"; cents: number }; // signed

function addToCell(
  cells: Record<string, BalanceCell>,
  key: string,
  to: "contribution" | "allocation",
  cents: number,
) {
  const cell = (cells[key] ??= emptyCell());
  if (to === "contribution") {
    cell.contributionsCents += cents;
    cell.balanceCents += cents;
  } else {
    cell.allocationsCents += cents;
    cell.balanceCents -= cents;
  }
}

function addToRow(row: BalanceRow, e: Entry) {
  switch (e.to) {
    case "contribution":
    case "allocation": {
      addToCell(row.groups, e.groupKey, e.to, e.cents);
      addToCell(row.tiers, e.tierId, e.to, e.cents);
      const signed = e.to === "contribution" ? e.cents : -e.cents;
      row.globalExclCents += signed;
      row.globalInclCents += signed;
      return;
    }
    // The only part the two global balances disagree on.
    case "unmatched":
      row.unmatchedCents += e.cents;
      row.globalInclCents += e.cents;
      return;
    case "topUps":
      row.topUpsCents += e.cents;
      break;
    case "rewards":
      row.rewardsCents += e.cents;
      break;
    case "manual":
      row.manualCents += e.cents;
      break;
  }
  row.globalExclCents += e.cents;
  row.globalInclCents += e.cents;
}

export function buildBalanceTable(input: {
  deposits: BalanceDeposit[];
  operations: BalanceOperation[];
  tiers: BalanceTier[];
}): BalanceTable {
  const tierById = new Map(input.tiers.map((t) => [t.id, t]));

  // `amountCents` null = the tier's current amount.
  const place = (tierId: string | null, amountCents: number | null) => {
    const tier = tierId ? tierById.get(tierId) : undefined;
    return tier
      ? {
          groupKey: String(amountCents ?? tier.allocationAmountCents),
          tierId: tier.id,
        }
      : { groupKey: NO_TIER, tierId: NO_TIER };
  };

  const depositEntry = (d: BalanceDeposit): Entry => {
    const cents = d.amountCents;
    if (d.isCardTopUp) return { to: "topUps", cents };
    if (!d.memberId) return { to: "unmatched", cents };
    return {
      to: "contribution",
      cents,
      ...place(
        d.triggered?.tierId ?? d.memberTierId,
        d.triggered?.amountCents ?? null,
      ),
    };
  };

  const operationEntry = (op: BalanceOperation): Entry | null => {
    const cents = op.amountCents;
    switch (classifyOperation(op)) {
      case "allocation":
        // Grouped by what was credited, not by the tier's amount today.
        return {
          to: "allocation",
          cents,
          ...place(op.tierId ?? op.memberTierId, cents),
        };
      case "topUp":
        return { to: "topUps", cents: -cents };
      case "reward":
        return { to: "rewards", cents: -cents };
      case "manual":
        return { to: "manual", cents: op.type === "BURN" ? cents : -cents };
      case "ignored":
        return null;
    }
  };

  const months = new Map<string, BalanceRow>();
  const years = new Map<string, BalanceRow>();
  const total = emptyRow("total", "total");
  const cellsByGroup = new Map<string, Record<string, BalanceCell>>();

  const add = (at: Date, entry: Entry) => {
    const month = monthKey(at);
    const year = month.slice(0, 4);
    let monthRow = months.get(month);
    if (!monthRow) months.set(month, (monthRow = emptyRow(month, "month")));
    let yearRow = years.get(year);
    if (!yearRow) years.set(year, (yearRow = emptyRow(year, "year")));
    for (const row of [monthRow, yearRow, total]) addToRow(row, entry);

    if (entry.to === "contribution" || entry.to === "allocation") {
      let cells = cellsByGroup.get(entry.groupKey);
      if (!cells) cellsByGroup.set(entry.groupKey, (cells = {}));
      addToCell(cells, entry.tierId, entry.to, entry.cents);
    }
  };

  for (const d of input.deposits) add(d.occurredAt, depositEntry(d));
  for (const op of input.operations) {
    const entry = operationEntry(op);
    if (entry) add(op.confirmedAt, entry);
  }

  const tiers = input.tiers
    .filter((t) => total.tiers[t.id])
    .sort(
      (a, b) =>
        a.allocationAmountCents - b.allocationAmountCents ||
        a.name.localeCompare(b.name),
    );

  const groups: BalanceGroup[] = [...cellsByGroup.entries()]
    .map(([key, cells]) => ({
      key,
      amountCents: key === NO_TIER ? null : Number(key),
      tierIds: tiers.filter((t) => cells[t.id]).map((t) => t.id),
    }))
    .sort((a, b) => (a.amountCents ?? Infinity) - (b.amountCents ?? Infinity));

  const details = groups.flatMap((g) => {
    const cells = cellsByGroup.get(g.key) ?? {};
    const ids = g.key === NO_TIER ? [NO_TIER] : g.tierIds;
    return ids.map((tierId) => ({
      groupKey: g.key,
      tierId,
      cell: cells[tierId],
    }));
  });

  const rows: BalanceRow[] = [];
  for (const year of [...years.keys()].sort()) {
    for (const month of [...months.keys()].sort()) {
      if (month.startsWith(`${year}-`)) rows.push(months.get(month)!);
    }
    rows.push(years.get(year)!);
  }
  if (rows.length > 0) rows.push(total);

  return { groups, tiers, details, rows };
}
