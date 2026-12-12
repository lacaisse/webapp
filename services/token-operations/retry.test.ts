// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// retryPendingMints must never pick an open-banking card top-up's mint: that
// op sits PENDING with no txHash while mintToken waits (or after a killed
// function), and re-submitting it would credit the card twice. The top-up's
// own sweep (services/card-topup/settle.ts) owns its retries.

vi.mock("server-only", () => ({}));

type Op = {
  id: string;
  type: string;
  status: string;
  txHash: string | null;
  account: string;
  amount: string;
  cardTopUpId: string | null;
  submittedAt: Date;
  fund: { id: string; tokenDecimals: number };
};
const ops = vi.hoisted(() => [] as Op[]);

const prisma = vi.hoisted(() => ({
  tokenOperation: {
    // Evaluate the where the way Postgres would for the fields it uses.
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      ops.filter((op) => {
        if (where.type !== undefined && op.type !== where.type) return false;
        if (where.status !== undefined && op.status !== where.status) return false;
        if ("txHash" in where && where.txHash === null && op.txHash !== null) return false;
        const topUp = where.cardTopUp as { is: null } | undefined;
        if (topUp && topUp.is === null && op.cardTopUpId !== null) return false;
        const age = where.submittedAt as { lt: Date } | undefined;
        if (age && !(op.submittedAt < age.lt)) return false;
        return true;
      }),
    ),
    update: vi.fn(async () => ({})),
  },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

// The retry mints from the fund's own minter Safe (fund-mint.ts), never
// through Citizen Pay's top-up endpoint.
const userop = vi.hoisted(() => ({ submitMintToken: vi.fn() }));
vi.mock("@/services/token/userop", () => ({
  submitMintToken: userop.submitMintToken,
  attemptedUserOpHash: () => null,
  failedBeforeSubmit: () => true,
  UserOpError: class extends Error {},
}));

import { retryPendingMints } from "./retry";

const fund = { id: "fund-1", tokenDecimals: 6 };
const old = new Date(Date.now() - 60 * 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  ops.length = 0;
  userop.submitMintToken.mockResolvedValue({ userOpHash: "0xretried" });
});

describe("retryPendingMints", () => {
  it("skips a card top-up's in-flight mint and retries the others", async () => {
    ops.push(
      { id: "op-topup", type: "MINT", status: "PENDING", txHash: null, account: "0xa", amount: "12.50", cardTopUpId: "topup-1", submittedAt: old, fund },
      { id: "op-tier", type: "MINT", status: "PENDING", txHash: null, account: "0xb", amount: "40.00", cardTopUpId: null, submittedAt: old, fund },
    );
    const stats = await retryPendingMints();

    expect(prisma.tokenOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ cardTopUp: { is: null } }),
      }),
    );
    expect(stats).toEqual({ attempted: 1, submitted: 1, failed: 0 });
    expect(userop.submitMintToken).toHaveBeenCalledTimes(1);
    expect(userop.submitMintToken).toHaveBeenCalledWith(
      expect.objectContaining({ to: "0xb", amount: BigInt(40_000_000) }),
    );
    expect(prisma.tokenOperation.update).toHaveBeenCalledWith({
      where: { id: "op-tier" },
      data: { txHash: "0xretried", userOpHash: "0xretried" },
    });
  });

  it("leaves a fresh op to the run that created it", async () => {
    ops.push({
      id: "op-fresh", type: "MINT", status: "PENDING", txHash: null, account: "0xc",
      amount: "10.00", cardTopUpId: null, submittedAt: new Date(), fund,
    });
    const stats = await retryPendingMints();
    expect(stats).toEqual({ attempted: 0, submitted: 0, failed: 0 });
    expect(userop.submitMintToken).not.toHaveBeenCalled();
  });
});
