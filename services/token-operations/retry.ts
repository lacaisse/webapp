// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { prisma } from "@/services/db/prisma";

import { OPERATION_MINT_FUND_SELECT, submitOperationMint } from "./fund-mint";

// Resubmission for TokenOperation rows that never got a txHash. These end
// up in this state when the initial mint submission failed before anything
// reached the bundler (network blip, transient outage, etc.). The mint goes
// from the fund's own minter Safe (fund-mint.ts). An op whose submission MAY
// have reached the bundler carries the attempt's hash, so it is never picked
// up here. The status-polling cron skips them
// because it can only poll ops that *have* a txHash, so without this retry
// they'd sit PENDING forever.
//
// Scope: MINT operations only, and never a card top-up's (see the where).
// BURN/TRANSFER follow different rules — we don't auto-retry them. Failed (status=FAILED) ops are also out of scope:
// those got a verdict from CP and need admin attention.

const BATCH_SIZE = 50;

// Only ops older than this: a fresh PENDING op with no hash is usually one an
// allocation run created a moment ago and is about to submit itself — taking
// it here too would mint twice.
const MIN_AGE_MS = 15 * 60_000;

export type RetryStats = {
  attempted: number;
  submitted: number;
  failed: number;
};

export async function retryPendingMints(): Promise<RetryStats> {
  const ops = await prisma.tokenOperation.findMany({
    where: {
      type: "MINT",
      status: "PENDING",
      txHash: null,
      // An open-banking card top-up's mint is owned by its own flow
      // (services/card-topup/settle.ts): its op sits PENDING with no txHash
      // while mintToken waits, and re-submitting it here would mint twice.
      cardTopUp: { is: null },
      submittedAt: { lt: new Date(Date.now() - MIN_AGE_MS) },
    },
    orderBy: { submittedAt: "asc" },
    take: BATCH_SIZE,
    select: {
      id: true,
      account: true,
      amount: true,
      fund: { select: OPERATION_MINT_FUND_SELECT },
    },
  });

  let submitted = 0;
  let failed = 0;

  for (const op of ops) {
    const outcome = await submitOperationMint(op.fund, op);
    if (outcome.kind === "submitted") {
      submitted++;
    } else {
      // not-submitted: left PENDING with no hash, next tick tries again (no
      // backoff for v1; add `lastAttemptedAt` + `attemptCount` columns when
      // we need bounded retries). unknown: the hash is now on the op, so the
      // operation-status cron settles it and this cron never takes it again.
      console.error("[mint-retry] submit failed", op.id, outcome);
      failed++;
    }
  }

  return { attempted: ops.length, submitted, failed };
}
