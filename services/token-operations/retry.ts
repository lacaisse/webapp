// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { prisma } from "@/services/db/prisma";

import { sendOpMint } from "./fund-mint";

// Resubmission for TokenOperation rows that never got a txHash. These end
// up in this state when the initial mint submission sent nothing (bundler or
// sponsor unreachable, fund minter not configured yet, …). The status-polling
// cron skips them because it can only poll ops that *have* a txHash, so
// without this retry they'd sit PENDING forever. The mint goes through the
// fund's own minter Safe (./fund-mint.ts), like every member mint.
//
// Scope: MINT operations only, and never a card top-up's (see the where).
// BURN/TRANSFER follow different rules — we don't auto-retry them. Failed (status=FAILED) ops are also out of scope:
// those got a verdict from CP and need admin attention.

const BATCH_SIZE = 50;
const RETRY_MIN_AGE_MS = 2 * 60 * 1000;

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
      // Not claimed by a sender: a `sending:` marker means a send is in
      // flight, or its outcome could not be recorded — never resend those
      // (fund-mint.ts::sendOpMint).
      userOpHash: null,
      // Leave fresh ops to the flow that created them (it may still be
      // sending); the claim below is the real guard against a double send.
      submittedAt: { lt: new Date(Date.now() - RETRY_MIN_AGE_MS) },
      // An open-banking card top-up's mint is owned by its own flow
      // (services/card-topup/settle.ts): its op sits PENDING with no txHash
      // while mintToken waits, and re-submitting it here would mint twice.
      cardTopUp: { is: null },
    },
    orderBy: { submittedAt: "asc" },
    take: BATCH_SIZE,
    select: {
      id: true,
      account: true,
      amount: true,
      fundId: true,
    },
  });

  let submitted = 0;
  let failed = 0;

  for (const op of ops) {
    const sent = await sendOpMint(
      { id: op.id, fundId: op.fundId, account: op.account, amount: op.amount },
      "submit",
    );
    if (sent.kind === "skipped") continue; // another sender holds it
    if (sent.kind === "submitted") {
      submitted++;
    } else {
      // kept (may still land: the status cron resolves it), not_sent (claim
      // released: next tick tries again), unrecorded (logged loudly).
      console.error("[mint-retry] submit failed", sent.kind, op.id, "error" in sent ? sent.error : "");
      failed++;
    }
  }

  return { attempted: ops.length, submitted, failed };
}
