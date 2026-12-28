// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { cache } from "react";

import { prisma } from "@/services/db/prisma";

import { toCents } from "./aggregate";
import {
  buildBalanceTable,
  type BalanceOperation,
  type BalanceTable,
} from "./balance";

// Loader for the Statistics page's balance table. Same conventions as
// ./data.ts: `cache()` with primitive args, half-open `[from, to)` window, a
// null end is unbounded. The rules live in ./balance.ts.

const BALANCE_TYPES = ["MINT", "BURN", "TOPUP", "TOPUP_REVERSAL"] as const;

// Keeps the `IN (…)` list of one annotation query well under Postgres' limit
// on bound parameters.
const HASH_CHUNK = 5000;

function within(fromIso: string | null, toIso: string | null) {
  return {
    ...(fromIso ? { gte: new Date(fromIso) } : {}),
    ...(toIso ? { lt: new Date(toIso) } : {}),
  };
}

// txHash (lowercase) → what triggered the operation. Unlike the history views'
// getAnnotations this lets a query error through: without the triggers the
// figures would be wrong, not just less detailed.
async function getTriggers(
  fundId: string,
  txHashes: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < txHashes.length; i += HASH_CHUNK) {
    const rows = await prisma.transactionAnnotation.findMany({
      where: { fundId, txHash: { in: txHashes.slice(i, i + HASH_CHUNK) } },
      select: { txHash: true, trigger: true },
    });
    for (const r of rows) out.set(r.txHash, r.trigger);
  }
  return out;
}

export const getBalanceTable = cache(
  async (
    fundId: string,
    fromIso: string | null,
    toIso: string | null,
  ): Promise<BalanceTable> => {
    const [deposits, operations, tiers] = await Promise.all([
      prisma.bankTransaction.findMany({
        where: {
          fundId,
          direction: "INCOMING",
          occurredAt: within(fromIso, toIso),
        },
        select: {
          amount: true,
          occurredAt: true,
          memberId: true,
          matchMethod: true,
          cardTopUp: { select: { id: true } },
          member: { select: { tierId: true } },
          // What the deposit led to, whenever that was: not limited to the
          // window. The oldest one that did not fail counts.
          operationSources: {
            where: {
              tokenOperation: {
                type: "MINT",
                status: { not: "FAILED" },
                cardTopUp: { is: null },
                referral: { is: null },
              },
            },
            orderBy: { createdAt: "asc" },
            take: 1,
            select: { tokenOperation: { select: { amount: true, tierId: true } } },
          },
        },
      }),
      prisma.tokenOperation.findMany({
        where: {
          fundId,
          status: "CONFIRMED",
          type: { in: [...BALANCE_TYPES] },
          // An unbounded window still needs a date to file the row under.
          confirmedAt: { not: null, ...within(fromIso, toIso) },
        },
        select: {
          type: true,
          amount: true,
          confirmedAt: true,
          memberId: true,
          tierId: true,
          txHash: true,
          allocationPeriodId: true,
          topUpOrderId: true,
          member: { select: { tierId: true } },
          cardTopUp: { select: { id: true } },
          referral: { select: { id: true } },
          sources: {
            select: { bankTransaction: { select: { matchMethod: true } } },
          },
        },
      }),
      // Archived tiers included: past rows still need their names.
      prisma.allocationTier.findMany({
        where: { fundId },
        select: { id: true, name: true, allocationAmount: true },
      }),
    ]);

    const triggers = await getTriggers(
      fundId,
      operations.flatMap((op) => (op.txHash ? [op.txHash.toLowerCase()] : [])),
    );

    return buildBalanceTable({
      tiers: tiers.map((t) => ({
        id: t.id,
        name: t.name,
        allocationAmountCents: toCents(t.allocationAmount),
      })),
      deposits: deposits.map((d) => {
        const op = d.operationSources[0]?.tokenOperation;
        return {
          occurredAt: d.occurredAt,
          amountCents: toCents(d.amount),
          memberId: d.memberId,
          memberTierId: d.member?.tierId ?? null,
          isCardTopUp: d.matchMethod === "CARD_TOPUP" || d.cardTopUp !== null,
          triggered: op
            ? { tierId: op.tierId, amountCents: toCents(op.amount) }
            : null,
        };
      }),
      operations: operations.flatMap((op) => {
        if (!op.confirmedAt) return [];
        return [
          {
            confirmedAt: op.confirmedAt,
            type: op.type as BalanceOperation["type"],
            amountCents: toCents(op.amount),
            memberId: op.memberId,
            memberTierId: op.member?.tierId ?? null,
            tierId: op.tierId,
            hasSource: op.sources.length > 0,
            hasPeriod: op.allocationPeriodId !== null,
            // The top-up row goes away with its card; the deposit still tells.
            isCardTopUp:
              op.cardTopUp !== null ||
              op.sources.some(
                (s) => s.bankTransaction.matchMethod === "CARD_TOPUP",
              ),
            isReferral: op.referral !== null,
            isTerminalTopUp: op.topUpOrderId !== null,
            trigger: op.txHash
              ? (triggers.get(op.txHash.toLowerCase()) ?? null)
              : null,
          },
        ];
      }),
    });
  },
);
