// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { Prisma } from "@/services/db/generated/client";
import { prisma } from "@/services/db/prisma";
import {
  submitOperationMint,
  type OperationMintFund,
} from "@/services/token-operations/fund-mint";
import { resolveOrEnqueueAnnotation } from "@/services/transaction-annotation/pending";

// Single-deposit tier allocation: mint a member's tier `allocationAmount` for
// one bank deposit. Shared by the PAY_AND_GO ingest path and manual
// attribution so both produce identical TokenOperation history (MINT + source
// link to the deposit). FIXED_PERIOD does NOT use this — it batch-mints at
// period close.
//
// Returns true if a mint was created (op row exists, regardless of whether the
// mint was accepted — a failed submit leaves the op PENDING with no
// txHash for the mint-retry cron). Returns false when there's nothing to mint (no
// tier, no target account, or the deposit is below the tier minimum).

// The fund mints from its own minter Safe (services/token-operations/
// fund-mint.ts).
export type AllocationFund = OperationMintFund;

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

  // Op + source link in one transaction; the mint is submitted outside (HTTP latency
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

  const outcome = await submitOperationMint(args.fund, {
    id: op.id,
    account: args.account,
    amount: tier.allocationAmount,
  });
  if (outcome.kind === "not-submitted") {
    // Op stays PENDING with no hash: the mint-retry cron resubmits it.
    console.error("[allocate] mint not submitted", op.id, outcome.error);
  } else if (outcome.kind === "unknown") {
    // Hash recorded; the operation-status cron settles it. Never resubmitted.
    console.error("[allocate] mint outcome unknown", op.id, outcome.error);
  } else {
    // The userop hash is not the settlement tx the transfer history is keyed
    // by — resolve via the bundler (or queue for the annotation-resolve cron).
    try {
      await resolveOrEnqueueAnnotation({
        fundId: args.fund.id,
        chainId: args.fund.tokenChainId,
        userOpHash: outcome.userOpHash,
        kind: args.trigger,
        trigger: args.trigger,
        triggeredByUserId: args.triggeredByUserId ?? null,
      });
    } catch (e) {
      console.error("[allocate] annotation failed", op.id, e);
    }
  }

  return true;
}
