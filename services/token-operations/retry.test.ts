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
  fundId: string;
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
        return true;
      }),
    ),
    update: vi.fn(async () => ({})),
  },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

// The mint goes through the fund's own minter Safe (./fund-mint), never
// Citizen Pay's REST top-up; sendOpMint owns the claim and the failure rules
// (fund-mint.test.ts).
const mint = vi.hoisted(() => ({ sendOpMint: vi.fn() }));
vi.mock("./fund-mint", () => mint);

import { retryPendingMints } from "./retry";

const fundId = "fund-1";

beforeEach(() => {
  vi.clearAllMocks();
  ops.length = 0;
  mint.sendOpMint.mockResolvedValue({ kind: "submitted", userOpHash: "0xretried" });
});

describe("retryPendingMints", () => {
  it("skips a card top-up's in-flight mint, claimed or fresh ops, and retries the others", async () => {
    ops.push(
      { id: "op-topup", type: "MINT", status: "PENDING", txHash: null, account: "0xa", amount: "12.50", cardTopUpId: "topup-1", fundId },
      { id: "op-tier", type: "MINT", status: "PENDING", txHash: null, account: "0xb", amount: "40.00", cardTopUpId: null, fundId },
    );
    const stats = await retryPendingMints();

    const where = prisma.tokenOperation.findMany.mock.calls[0][0].where;
    expect(where).toEqual(
      expect.objectContaining({
        cardTopUp: { is: null },
        userOpHash: null,
        submittedAt: { lt: expect.any(Date) },
      }),
    );
    expect(stats).toEqual({ attempted: 1, submitted: 1, failed: 0 });
    expect(mint.sendOpMint).toHaveBeenCalledTimes(1);
    expect(mint.sendOpMint).toHaveBeenCalledWith(
      { id: "op-tier", fundId: "fund-1", account: "0xb", amount: "40.00" },
      "submit",
    );
  });

  it("counts a send another worker holds as nothing, and a failed one as failed", async () => {
    ops.push(
      { id: "op-a", type: "MINT", status: "PENDING", txHash: null, account: "0xb", amount: "40.00", cardTopUpId: null, fundId },
      { id: "op-b", type: "MINT", status: "PENDING", txHash: null, account: "0xc", amount: "40.00", cardTopUpId: null, fundId },
    );
    mint.sendOpMint
      .mockResolvedValueOnce({ kind: "skipped" })
      .mockResolvedValueOnce({ kind: "not_sent", error: new Error("sponsor unreachable") });
    const stats = await retryPendingMints();
    expect(stats).toEqual({ attempted: 2, submitted: 0, failed: 1 });
  });
});
