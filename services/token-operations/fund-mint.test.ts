// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// submitOperationMint decides what an op may become after a submit. The rule
// that matters: a submit that MAY have reached the bundler keeps its hash on
// the op (so the retry cron never mints it a second time) and is reported as
// `unknown`, never as a plain failure.

vi.mock("server-only", () => ({}));

const prisma = vi.hoisted(() => ({
  tokenOperation: { update: vi.fn(async () => ({})) },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

const userop = vi.hoisted(() => {
  class UserOpError extends Error {
    constructor(
      public code: string,
      message: string,
      public preSubmit = false,
      public hash: string | null = null,
    ) {
      super(message);
    }
  }
  return {
    UserOpError,
    attemptedUserOpHash: (e: unknown) =>
      e instanceof UserOpError ? e.hash : null,
    failedBeforeSubmit: (e: unknown) =>
      e instanceof UserOpError ? e.preSubmit : false,
  };
});
vi.mock("@/services/token/userop", () => ({
  UserOpError: userop.UserOpError,
  attemptedUserOpHash: userop.attemptedUserOpHash,
  failedBeforeSubmit: userop.failedBeforeSubmit,
  submitMintToken: vi.fn(),
}));

import { submitOperationMint, type OperationMintFund } from "./fund-mint";

const fund = { id: "fund-1", tokenDecimals: 6 } as unknown as OperationMintFund;
const op = { id: "op-1", account: "0xcard", amount: "150.00" };

beforeEach(() => vi.clearAllMocks());

describe("submitOperationMint", () => {
  it("submits from the fund's minter and records the userop hash", async () => {
    const submitMint = vi.fn(async () => ({ userOpHash: "0xop" as `0x${string}` }));
    const out = await submitOperationMint(fund, op, { submitMint });
    expect(out).toEqual({ kind: "submitted", userOpHash: "0xop" });
    expect(submitMint).toHaveBeenCalledWith({
      fund,
      to: "0xcard",
      amount: BigInt(150_000_000),
    });
    expect(prisma.tokenOperation.update).toHaveBeenCalledWith({
      where: { id: "op-1" },
      data: { txHash: "0xop", userOpHash: "0xop" },
    });
  });

  it("reports not-submitted and writes nothing when nothing reached the bundler", async () => {
    const submitMint = vi.fn(async () => {
      throw new userop.UserOpError("missing_role", "no role", true);
    });
    const out = await submitOperationMint(fund, op, { submitMint });
    expect(out.kind).toBe("not-submitted");
    expect(prisma.tokenOperation.update).not.toHaveBeenCalled();
  });

  it("keeps the attempted hash when the send may have been accepted", async () => {
    const submitMint = vi.fn(async () => {
      throw new userop.UserOpError("submit_failed", "timeout", false, "0xmaybe");
    });
    const out = await submitOperationMint(fund, op, { submitMint });
    expect(out).toMatchObject({ kind: "unknown", userOpHash: "0xmaybe" });
    expect(prisma.tokenOperation.update).toHaveBeenCalledWith({
      where: { id: "op-1" },
      data: expect.objectContaining({ txHash: "0xmaybe", userOpHash: "0xmaybe" }),
    });
  });

  it("refuses a fund whose token decimals are unknown", async () => {
    const submitMint = vi.fn();
    const out = await submitOperationMint(
      { ...fund, tokenDecimals: null },
      op,
      { submitMint },
    );
    expect(out.kind).toBe("not-submitted");
    expect(submitMint).not.toHaveBeenCalled();
  });
});
