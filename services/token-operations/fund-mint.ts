// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { parseUnits } from "viem";

import { prisma } from "@/services/db/prisma";
import {
  attemptedUserOpHash,
  failedBeforeSubmit,
  submitMintToken,
  UserOpError,
  type FundMinterContext,
} from "@/services/token/userop";

// Mint a recorded TokenOperation from the fund's OWN minter Safe.
//
// Allocations (period runs, PAY_AND_GO deposits), manual member mints, the
// referral reward and the mint-retry cron used to hand the mint to Citizen
// Pay (`cp.submitMint` → POST /v2/treasury/cards/{serial}/top-up), which
// minted from the API's faucet Safe. A fund's token should only be minted by
// the fund itself, so every one of those paths now goes through here: the
// fund's minter Safe signs a paymaster-sponsored userop through the bundler
// (services/token/userop.ts), the same path top-ups and payouts already use.
//
// This only SUBMITS. Acceptance by the bundler is not settlement: the hash
// recorded on the op is the userop hash, and the operation-status cron
// resolves it against the bundler (settled → CONFIRMED with the mined tx,
// reverted → FAILED). Nothing here marks an op CONFIRMED.
//
// Outcomes, for the caller to decide what the op's status becomes:
//   - `submitted`: the bundler took the userop. Hashes recorded.
//   - `unknown`: the send failed after the signed userop was handed over, so
//     it may still land. Hashes recorded (so the retry cron, which only picks
//     ops with no hash, never re-submits it) — the status cron decides.
//     Callers must NOT mark such an op FAILED: that would free the member for
//     a second mint while the first may still settle.
//   - `not-submitted`: certain nothing reached the bundler (validation,
//     missing config, role check, signing, sponsoring). Nothing recorded on
//     the op; safe to retry or to mark FAILED.

export type OperationMintFund = FundMinterContext & {
  tokenDecimals: number | null;
};

// The Fund columns `submitOperationMint` needs, for callers that load the
// fund with a Prisma `select`.
export const OPERATION_MINT_FUND_SELECT = {
  id: true,
  tokenAddress: true,
  tokenChainId: true,
  tokenDecimals: true,
  tokenMinterPrivateKeyEnc: true,
  tokenMinterEoaAddress: true,
  tokenMinterSmartAccountAddress: true,
  tokenMintEnabledAt: true,
  citizenPayEntrypointAddress: true,
  citizenPayAccountFactoryAddress: true,
  citizenPayPaymasterAddress: true,
  citizenPayPaymasterType: true,
} as const;

export type OperationMintOutcome =
  | { kind: "submitted"; userOpHash: string }
  | { kind: "unknown"; userOpHash: string; error: string }
  | { kind: "not-submitted"; error: string };

export type SubmitMintDeps = {
  submitMint: typeof submitMintToken;
};

const defaultDeps: SubmitMintDeps = { submitMint: submitMintToken };

function errorText(e: unknown): string {
  return e instanceof UserOpError ? `${e.code}: ${e.message}` : String(e);
}

export async function submitOperationMint(
  fund: OperationMintFund,
  op: { id: string; account: string; amount: { toString(): string } },
  deps: SubmitMintDeps = defaultDeps,
): Promise<OperationMintOutcome> {
  if (fund.tokenDecimals == null) {
    return { kind: "not-submitted", error: "no_token: token decimals unknown" };
  }
  let units: bigint;
  try {
    units = parseUnits(op.amount.toString(), fund.tokenDecimals);
  } catch (e) {
    return { kind: "not-submitted", error: `amount_invalid: ${String(e)}` };
  }

  let userOpHash: string;
  try {
    ({ userOpHash } = await deps.submitMint({
      fund,
      to: op.account as `0x${string}`,
      amount: units,
    }));
  } catch (e) {
    const attempted = attemptedUserOpHash(e);
    const error = errorText(e);
    if (failedBeforeSubmit(e) || !attempted) {
      return { kind: "not-submitted", error };
    }
    await prisma.tokenOperation.update({
      where: { id: op.id },
      data: {
        txHash: attempted,
        userOpHash: attempted,
        errorMessage: `${error} [userOp ${attempted}]`,
      },
    });
    return { kind: "unknown", userOpHash: attempted, error };
  }

  // Accepted. Bookkeeping only from here: a failure to record must not read
  // as a failed mint (the caller would mark it FAILED and mint again).
  // Two tries: an op left without its hash is one the retry cron would
  // submit a second time.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await prisma.tokenOperation.update({
        where: { id: op.id },
        data: { txHash: userOpHash, userOpHash },
      });
      break;
    } catch (e) {
      console.error("[fund-mint] userop accepted but hash not recorded", {
        opId: op.id,
        userOpHash,
        attempt,
        error: e,
      });
    }
  }
  return { kind: "submitted", userOpHash };
}
