// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { getAddress, parseUnits, type Address, type Hex } from "viem";

import { fundCanMint } from "@/services/card-topup/readiness";
import { Prisma } from "@/services/db/generated/client";
import { prisma } from "@/services/db/prisma";
import {
  attemptedUserOpHash,
  failedBeforeSubmit,
  mintToken,
  rejectedByBundler,
  submitMintToken,
  UserOpError,
  type FundMinterContext,
} from "@/services/token/userop";

import { resolveOperation } from "./resolve";

// Every mint La Caisse makes for a member (FIXED_PERIOD allocation, PAY_AND_GO
// allocation, referral reward, manual mint to a member, the mint retry) goes
// through the fund's OWN minter Safe (`Fund.tokenMinterSmartAccountAddress`,
// the only account that should hold MINTER_ROLE for the fund's token), as the
// top-up flows already did. These used to call Citizen Pay's REST
// `POST /v2/treasury/cards/{serial}/top-up`, which made Citizen Pay mint with
// ITS faucet Safe: the fund's token had to keep Citizen Pay's faucet as a
// minter, and a faucet without the role "minted" nothing while the op still
// read CONFIRMED (getOperationStatus answered CONFIRMED for any hash).
//
// `sendOpMint` is the one door, and it never mints an op twice:
//  1. CLAIM the op before sending: a conditional write sets `userOpHash` to a
//     `sending:` marker where `txHash` and `userOpHash` are both null. A
//     concurrent sender (the retry cron, a second run) finds no row to claim
//     and skips.
//  2. Send. Only the send's outcome decides what the op says next:
//     - accepted → `txHash` = `userOpHash` = the userOp hash (the status cron
//       verifies the Transfer on chain and confirms);
//     - may have reached the bundler (ambiguous transport failure) → keep the
//       attempted hash the same way, for the status cron;
//     - certainly not sent (failed before submit, or the bundler refused it) →
//       release the claim, so the retry cron may send it again;
//     - mined and verifiably minted nothing → FAILED.
//  3. Recording the outcome is retried; if it still fails the claim marker
//     stays, so nothing ever sends that op again on its own. That row needs a
//     human (it is logged loudly): better a missing credit than a double one.

export const FUND_MINT_SELECT = {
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
} as const satisfies Prisma.FundSelect;

export type FundMintFund = FundMinterContext & { tokenDecimals: number | null };

export async function loadFundMinter(fundId: string): Promise<FundMintFund> {
  const fund = await prisma.fund.findUnique({
    where: { id: fundId },
    select: FUND_MINT_SELECT,
  });
  if (!fund) {
    throw new UserOpError("fund_not_provisioned", `fund ${fundId} not found`);
  }
  return fund;
}

function mintArgs(
  fund: FundMintFund,
  to: string,
  amount: Prisma.Decimal | string,
): { to: Address; amount: bigint } {
  if (!fundCanMint(fund) || fund.tokenDecimals == null) {
    throw new UserOpError(
      "fund_not_provisioned",
      `fund ${fund.id} cannot mint: token or minter not configured (Settings → Token)`,
    );
  }
  return {
    to: getAddress(to),
    amount: parseUnits(amount.toString(), fund.tokenDecimals),
  };
}

/** Amount in token units for verification; null when the fund has no decimals. */
export function amountUnits(
  fund: { tokenDecimals: number | null },
  amount: Prisma.Decimal | string,
): bigint | null {
  if (fund.tokenDecimals == null) return null;
  try {
    return parseUnits(amount.toString(), fund.tokenDecimals);
  } catch {
    return null;
  }
}

/**
 * Raised by the "confirm" mode once the mint is mined: either it minted
 * nothing (`landed: false`) or the receipt could not be read back yet
 * (`landed: null`, the op keeps the userOp hash for the status cron).
 */
export class MintNotVerifiedError extends Error {
  constructor(
    message: string,
    public readonly landed: false | null,
    public readonly userOpHash: Hex,
    public readonly txHash: string | null,
  ) {
    super(message);
    this.name = "MintNotVerifiedError";
  }
}

async function mintAndConfirm(
  fund: FundMintFund,
  args: { to: Address; amount: bigint },
): Promise<{ txHash: string; userOpHash: Hex }> {
  const { txHash, userOpHash } = await mintToken({ fund, ...args });
  const verdict = await resolveOperation({
    chainId: fund.tokenChainId,
    hash: txHash,
    type: "MINT",
    token: fund.tokenAddress,
    account: args.to,
    amountUnits: args.amount,
  });
  if (verdict.kind === "confirmed") return { txHash: verdict.txHash, userOpHash };
  if (verdict.kind === "failed") {
    throw new MintNotVerifiedError(verdict.message, false, userOpHash, verdict.txHash ?? txHash);
  }
  throw new MintNotVerifiedError(
    `mint tx ${txHash} could not be verified yet`,
    null,
    userOpHash,
    txHash,
  );
}

/**
 * After a failed send: the userOp hash to keep on the op when the userop MAY
 * have reached the bundler or landed unverified, or null when nothing was
 * sent (failed before submit, or the bundler explicitly refused it) or the
 * mint verifiably minted nothing. Pure.
 */
export function hashToKeepAfterFailure(e: unknown): Hex | null {
  if (e instanceof MintNotVerifiedError) return e.landed === null ? e.userOpHash : null;
  if (failedBeforeSubmit(e) || rejectedByBundler(e)) return null;
  return attemptedUserOpHash(e);
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === "P2002";
}

/**
 * Mark an op CONFIRMED with its mined tx. Two userops of one bundle settle in
 * the same tx and `TokenOperation.txHash` is unique: the second keeps its
 * userOp hash as `txHash` (still CONFIRMED), as services/topup-orders does.
 */
export async function markOpConfirmed(
  opId: string,
  minedTx: string,
  userOpHash: string | null,
): Promise<void> {
  try {
    await prisma.tokenOperation.update({
      where: { id: opId },
      data: {
        status: "CONFIRMED",
        txHash: minedTx,
        ...(userOpHash ? { userOpHash } : {}),
        confirmedAt: new Date(),
      },
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    await prisma.tokenOperation.update({
      where: { id: opId },
      data: {
        status: "CONFIRMED",
        ...(userOpHash ? { userOpHash } : {}),
        confirmedAt: new Date(),
      },
    });
    console.warn("[token-ops] mined tx shared with another op", { opId, minedTx });
  }
}

/** The claim marker stored in `userOpHash` while an op is being sent. */
export function sendingMarker(opId: string): string {
  return `sending:${opId}`;
}

async function recordWithRetry(
  what: string,
  opId: string,
  write: () => Promise<unknown>,
): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await write();
      return true;
    } catch (e) {
      console.error(`[token-ops] ${what} failed (attempt ${attempt}/3)`, opId, e);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  console.error(
    `[token-ops] MINT ${opId}: ${what} could not be recorded. The op keeps its "sending" claim and will not be sent again automatically — check it on chain (token page → reconcile).`,
  );
  return false;
}

export type SendOpMintResult =
  // Another sender holds the op (or it already has a hash): nothing done.
  | { kind: "skipped" }
  // The bundler accepted the mint ("submit" mode); the status cron confirms.
  | { kind: "submitted"; userOpHash: Hex }
  // Mined and verified ("confirm" mode); the op is CONFIRMED.
  | { kind: "confirmed"; txHash: string; userOpHash: Hex }
  // The send failed ambiguously or could not be verified yet: the op keeps
  // the hash for the status cron. It may still land — never resend.
  | { kind: "kept"; userOpHash: Hex; error: unknown }
  // Certainly not sent: the claim is released (the retry cron may resend),
  // or the op was FAILED when `failOnNotSent` asked for it.
  | { kind: "not_sent"; error: unknown }
  // Mined but minted nothing: the op is FAILED.
  | { kind: "no_mint"; error: unknown }
  // The outcome could not be written; the op keeps its claim (see header).
  | { kind: "unrecorded"; userOpHash: Hex | null; error?: unknown };

/**
 * Mint an existing PENDING op (MINT of `amount` to `account`) from the fund's
 * own minter Safe, with the claim protocol in the header.
 *  - mode "submit": return once the bundler accepted the userop.
 *  - mode "confirm": wait for the settlement and verify the Transfer; the op
 *    ends CONFIRMED on success.
 * `failOnNotSent` marks the op FAILED (instead of releasing it for the retry
 * cron) when nothing was sent — the in-line allocation, which shows the error
 * and lets the admin try again.
 */
export async function sendOpMint(
  op: { id: string; fundId: string; account: string; amount: Prisma.Decimal | string },
  mode: "submit" | "confirm",
  opts: { failOnNotSent?: boolean } = {},
): Promise<SendOpMintResult> {
  const claimed = await prisma.tokenOperation.updateMany({
    where: { id: op.id, status: "PENDING", txHash: null, userOpHash: null },
    data: { userOpHash: sendingMarker(op.id) },
  });
  if (claimed.count !== 1) return { kind: "skipped" };

  let userOpHash: Hex;
  let minedTx: string | null = null;
  try {
    const fund = await loadFundMinter(op.fundId);
    const args = mintArgs(fund, op.account, op.amount);
    if (mode === "confirm") {
      ({ txHash: minedTx, userOpHash } = await mintAndConfirm(fund, args));
    } else {
      ({ userOpHash } = await submitMintToken({ fund, ...args }));
    }
  } catch (e) {
    if (e instanceof MintNotVerifiedError && e.landed === false) {
      const failedTx = e.txHash;
      const ok = await recordWithRetry("FAILED (minted nothing)", op.id, () =>
        prisma.tokenOperation.update({
          where: { id: op.id },
          data: {
            status: "FAILED",
            txHash: failedTx,
            userOpHash: e.userOpHash,
            errorMessage: e.message,
          },
        }),
      );
      return ok
        ? { kind: "no_mint", error: e }
        : { kind: "unrecorded", userOpHash: e.userOpHash, error: e };
    }
    const keep = hashToKeepAfterFailure(e);
    if (keep) {
      const ok = await recordWithRetry("attempted hash", op.id, () =>
        prisma.tokenOperation.update({
          where: { id: op.id },
          data: { txHash: keep, userOpHash: keep },
        }),
      );
      return ok
        ? { kind: "kept", userOpHash: keep, error: e }
        : { kind: "unrecorded", userOpHash: keep, error: e };
    }
    // Certainly not sent.
    const ok = await recordWithRetry("release after a send that sent nothing", op.id, () =>
      prisma.tokenOperation.update({
        where: { id: op.id },
        data: opts.failOnNotSent
          ? { status: "FAILED", userOpHash: null, errorMessage: String(e) }
          : { userOpHash: null },
      }),
    );
    return ok ? { kind: "not_sent", error: e } : { kind: "unrecorded", userOpHash: null, error: e };
  }

  if (minedTx) {
    const tx = minedTx;
    const ok = await recordWithRetry("confirmation", op.id, () =>
      markOpConfirmed(op.id, tx, userOpHash),
    );
    return ok ? { kind: "confirmed", txHash: tx, userOpHash } : { kind: "unrecorded", userOpHash };
  }
  const ok = await recordWithRetry("userOp hash", op.id, () =>
    prisma.tokenOperation.update({
      where: { id: op.id },
      data: { txHash: userOpHash, userOpHash },
    }),
  );
  return ok ? { kind: "submitted", userOpHash } : { kind: "unrecorded", userOpHash };
}

/** The userOp hash to annotate after `sendOpMint`, when there is one. */
export function annotatableHash(r: SendOpMintResult): Hex | null {
  if (r.kind === "submitted" || r.kind === "confirmed" || r.kind === "kept") return r.userOpHash;
  if (r.kind === "unrecorded") return r.userOpHash;
  return null;
}
