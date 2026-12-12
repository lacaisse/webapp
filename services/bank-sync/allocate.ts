// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { Prisma } from "@/services/db/generated/client";
import { prisma } from "@/services/db/prisma";
import { annotatableHash, sendOpMint } from "@/services/token-operations/fund-mint";
import { resolveOrEnqueueAnnotation } from "@/services/transaction-annotation/pending";

// Single-deposit tier allocation: mint a member's tier `allocationAmount` for
// one bank deposit. Shared by the PAY_AND_GO ingest path and manual
// attribution so both produce identical TokenOperation history (MINT + source
// link to the deposit). FIXED_PERIOD does NOT use this — it batch-mints at
// period close.
//
// The mint goes through the fund's own minter Safe
// (services/token-operations/fund-mint.ts), not Citizen Pay's REST top-up.
//
// Returns true if a mint was created (op row exists, regardless of whether the
// submission succeeded — a submit that sent nothing leaves the op PENDING with
// no txHash for the mint-retry cron). Returns false when there's nothing to mint (no
// tier, no target account, or the deposit is below the tier minimum).

export type AllocationFund = {
  id: string;
  citizenPayFundId: string;
  citizenPayApiKeyId: string | null;
  citizenPayApiKeyEnc: string | null;
  // For resolving the mint's userOp hash to its settlement tx (annotation).
  tokenChainId: number;
};

export async function mintTierAllocation(args: {
  fund: AllocationFund;
  bankTransactionId: string;
  memberId: string;
  tierId: string | null;
  account: string | null;
  depositAmount: string;
  // Annotation audit fields. `trigger` is also used as the annotation kind.
  trigger: string;
  triggeredByUserId?: string | null;
}): Promise<boolean> {
  if (!args.tierId) return false; // no tier → no auto-mint
  if (!args.account) return false; // no target card account

  const tier = await prisma.allocationTier.findUnique({
    where: { id: args.tierId },
    select: {
      minContribution: true,
      allocationAmount: true,
    },
  });
  if (!tier) return false;

  const deposit = new Prisma.Decimal(args.depositAmount);
  // Only a deposit below the tier minimum is excluded. Paying MORE than the
  // tier maximum is a good thing — it still earns the allocation.
  if (deposit.lt(tier.minContribution)) {
    return false; // below minimum — admin reviews
  }

  // Op + source link in one transaction; CP submission outside (HTTP latency
  // shouldn't hold a DB lock).
  const op = await prisma.$transaction(async (tx) => {
    const created = await tx.tokenOperation.create({
      data: {
        fundId: args.fund.id,
        type: "MINT",
        memberId: args.memberId,
        account: args.account!,
        amount: tier.allocationAmount,
        tierId: args.tierId,
        status: "PENDING",
      },
    });
    await tx.tokenOperationSource.create({
      data: {
        bankTransactionId: args.bankTransactionId,
        tokenOperationId: created.id,
      },
    });
    return created;
  });

  // Claim, send and record through the one door (fund-mint.ts::sendOpMint);
  // a send that sent nothing leaves the op for the mint-retry cron.
  const sent = await sendOpMint(
    { id: op.id, fundId: args.fund.id, account: args.account, amount: tier.allocationAmount },
    "submit",
  );
  const userOpHash = annotatableHash(sent);
  if (sent.kind !== "submitted") {
    console.error("[allocate] mint", sent.kind, op.id, "error" in sent ? sent.error : "");
  }
  if (!userOpHash) return true;

  // The submit returns a userOp hash, not the settlement tx hash the transfer
  // history is keyed by — resolve via the bundler (or queue for the
  // annotation-resolve cron) so the annotation is visible. Best-effort.
  try {
    await resolveOrEnqueueAnnotation({
      fundId: args.fund.id,
      chainId: args.fund.tokenChainId,
      userOpHash,
      kind: args.trigger,
      trigger: args.trigger,
      triggeredByUserId: args.triggeredByUserId ?? null,
    });
  } catch (e) {
    console.error("[allocate] annotation failed", op.id, e);
  }

  return true;
}
