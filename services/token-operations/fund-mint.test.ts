// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// sendOpMint is the one door for member mints from the fund's own minter
// Safe. What must never happen: an op minted twice (a retry after a send that
// may have reached the bundler, or after a failed bookkeeping write), or an op
// freed for a second mint while its first one can still land.

vi.mock("server-only", () => ({}));

const prisma = vi.hoisted(() => ({
  fund: { findUnique: vi.fn() },
  tokenOperation: { updateMany: vi.fn(), update: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

const userop = vi.hoisted(() => ({
  submitMintToken: vi.fn(),
  mintToken: vi.fn(),
  failedBeforeSubmit: vi.fn((e: unknown) => (e as { before?: boolean })?.before === true),
  rejectedByBundler: vi.fn((e: unknown) => (e as { rejected?: boolean })?.rejected === true),
  attemptedUserOpHash: vi.fn((e: unknown) => (e as { hash?: string })?.hash ?? null),
}));
vi.mock("@/services/token/userop", async (orig) => ({
  ...(await orig<typeof import("@/services/token/userop")>()),
  ...userop,
}));

const resolve = vi.hoisted(() => ({ resolveOperation: vi.fn() }));
vi.mock("./resolve", () => resolve);

import { hashToKeepAfterFailure, MintNotVerifiedError, sendOpMint } from "./fund-mint";

const FUND = {
  id: "fund-1",
  tokenAddress: "0x601d2dc12be367d1653d803827875c2bcaeb4a20",
  tokenChainId: 100,
  tokenDecimals: 6,
  tokenMinterPrivateKeyEnc: "v1:x",
  tokenMinterEoaAddress: "0xa11124802e3cBA49844Bc5764eCa3E9498A8FD5c",
  tokenMinterSmartAccountAddress: "0x332684e9119E88B5E9F9604398CBC3C3c0B38952",
  tokenMintEnabledAt: new Date(),
  citizenPayEntrypointAddress: "0x7079253c0358eF9Fd87E16488299Ef6e06F403B6",
  citizenPayAccountFactoryAddress: "0x7cC54D54bBFc65d1f0af7ACee5e4042654AF8185",
  citizenPayPaymasterAddress: "0xf99c16c8Ee63658aC7Db432b206B368e78a724E9",
  citizenPayPaymasterType: "cw-safe",
};
const OP = {
  id: "op-1",
  fundId: "fund-1",
  account: "0xd006df450b27ee3cda6eada2c41b5e80f2f08874",
  amount: "150",
};

beforeEach(() => {
  vi.clearAllMocks();
  prisma.fund.findUnique.mockResolvedValue(FUND);
  prisma.tokenOperation.updateMany.mockResolvedValue({ count: 1 });
  prisma.tokenOperation.update.mockResolvedValue({});
  userop.submitMintToken.mockResolvedValue({ userOpHash: "0xuserop" });
});

const lastUpdateData = () =>
  prisma.tokenOperation.update.mock.calls.at(-1)?.[0]?.data as Record<string, unknown>;

describe("sendOpMint", () => {
  it("claims the op first, mints the right units to the right account, and stores the userOp hash", async () => {
    const r = await sendOpMint(OP, "submit");
    expect(prisma.tokenOperation.updateMany).toHaveBeenCalledWith({
      where: { id: "op-1", status: "PENDING", txHash: null, userOpHash: null },
      data: { userOpHash: "sending:op-1" },
    });
    expect(userop.submitMintToken).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "0xd006Df450B27eE3cDA6eADa2C41B5E80F2F08874",
        amount: BigInt(150000000),
      }),
    );
    expect(r).toEqual({ kind: "submitted", userOpHash: "0xuserop" });
    expect(lastUpdateData()).toEqual({ txHash: "0xuserop", userOpHash: "0xuserop" });
  });

  it("does nothing when another sender holds the op", async () => {
    prisma.tokenOperation.updateMany.mockResolvedValue({ count: 0 });
    expect(await sendOpMint(OP, "submit")).toEqual({ kind: "skipped" });
    expect(userop.submitMintToken).not.toHaveBeenCalled();
  });

  it("keeps the attempted hash when the send may have reached the bundler (never resent)", async () => {
    userop.submitMintToken.mockRejectedValue({ hash: "0xmaybe" });
    const r = await sendOpMint(OP, "submit");
    expect(r.kind).toBe("kept");
    expect(lastUpdateData()).toEqual({ txHash: "0xmaybe", userOpHash: "0xmaybe" });
  });

  it("releases the claim when nothing was sent, or FAILs it on request", async () => {
    userop.submitMintToken.mockRejectedValue({ before: true });
    expect((await sendOpMint(OP, "submit")).kind).toBe("not_sent");
    expect(lastUpdateData()).toEqual({ userOpHash: null });

    userop.submitMintToken.mockRejectedValue({ rejected: true, hash: "0xrefused" });
    expect((await sendOpMint(OP, "submit", { failOnNotSent: true })).kind).toBe("not_sent");
    expect(lastUpdateData()).toEqual(
      expect.objectContaining({ status: "FAILED", userOpHash: null }),
    );
  });

  it("keeps the claim when the hash can't be recorded after a successful send", async () => {
    vi.useFakeTimers();
    prisma.tokenOperation.update.mockRejectedValue(new Error("pool timeout"));
    const p = sendOpMint(OP, "submit");
    await vi.runAllTimersAsync();
    const r = await p;
    vi.useRealTimers();
    expect(r).toEqual({ kind: "unrecorded", userOpHash: "0xuserop" });
    // Three tries to write the hash; never a write that clears the claim.
    expect(prisma.tokenOperation.update).toHaveBeenCalledTimes(3);
    for (const c of prisma.tokenOperation.update.mock.calls) {
      expect(c[0].data).not.toEqual({ userOpHash: null });
    }
  });

  it("confirm mode: CONFIRMED with the mined tx once the Transfer is verified", async () => {
    userop.mintToken.mockResolvedValue({ txHash: "0xmined", userOpHash: "0xuserop" });
    resolve.resolveOperation.mockResolvedValue({ kind: "confirmed", txHash: "0xmined" });
    const r = await sendOpMint(OP, "confirm");
    expect(r).toEqual({ kind: "confirmed", txHash: "0xmined", userOpHash: "0xuserop" });
    expect(lastUpdateData()).toEqual(
      expect.objectContaining({ status: "CONFIRMED", txHash: "0xmined", userOpHash: "0xuserop" }),
    );
  });

  it("confirm mode: a mined tx that minted nothing is FAILED", async () => {
    userop.mintToken.mockResolvedValue({ txHash: "0xmined", userOpHash: "0xuserop" });
    resolve.resolveOperation.mockResolvedValue({ kind: "failed", message: "minted nothing", txHash: "0xmined" });
    const r = await sendOpMint(OP, "confirm");
    expect(r.kind).toBe("no_mint");
    expect(lastUpdateData()).toEqual(expect.objectContaining({ status: "FAILED", txHash: "0xmined" }));
  });

  it("confirm mode: a mined tx that can't be read back yet keeps the hash for the status cron", async () => {
    userop.mintToken.mockResolvedValue({ txHash: "0xmined", userOpHash: "0xuserop" });
    resolve.resolveOperation.mockResolvedValue({ kind: "pending" });
    const r = await sendOpMint(OP, "confirm", { failOnNotSent: true });
    expect(r.kind).toBe("kept");
    expect(lastUpdateData()).toEqual({ txHash: "0xuserop", userOpHash: "0xuserop" });
  });
});

describe("hashToKeepAfterFailure", () => {
  it("keeps only what may still land", () => {
    expect(hashToKeepAfterFailure({ hash: "0xh" })).toBe("0xh");
    expect(hashToKeepAfterFailure({ before: true, hash: "0xh" })).toBeNull();
    expect(hashToKeepAfterFailure({ rejected: true, hash: "0xh" })).toBeNull();
    expect(hashToKeepAfterFailure(new MintNotVerifiedError("x", null, "0xu", "0xt"))).toBe("0xu");
    expect(hashToKeepAfterFailure(new MintNotVerifiedError("x", false, "0xu", "0xt"))).toBeNull();
  });
});
