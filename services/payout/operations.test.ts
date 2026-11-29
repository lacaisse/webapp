// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseUnits } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CitizenPayApiError } from "@/services/citizenpay/api";
import type { Payout } from "@/services/citizenpay/types";

// Harness: operations.ts is the money engine, so its burn path is tested with
// every boundary swapped out — the CitizenPay client (a fake implementing just
// the calls the burn makes), the on-chain `burnDirect`, and the annotation /
// cache side effects. Nothing here reaches a database, the network or a chain.
// `server-only` can't be resolved under vitest; a virtual mock stands in.
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));

const cp = vi.hoisted(() => ({
  getPayoutStatus: vi.fn(),
  claimPayoutBurn: vi.fn(),
  releasePayoutBurn: vi.fn(),
  getPayout: vi.fn(),
  getPayoutOrders: vi.fn(),
  burnPayout: vi.fn(),
  archiveOrder: vi.fn(),
  createPayoutPayment: vi.fn(),
  feeTransfer: vi.fn(),
}));
vi.mock("@/services/citizenpay/client", () => ({
  getCitizenPayClient: () => cp,
}));

const burnDirect = vi.hoisted(() => vi.fn());
vi.mock("@/services/token-operations/direct", () => ({
  burnDirect,
  mintDirect: vi.fn(),
}));

const resolveOrEnqueueAnnotation = vi.hoisted(() => vi.fn());
vi.mock("@/services/transaction-annotation/pending", () => ({
  resolveOrEnqueueAnnotation,
}));
vi.mock("@/services/transaction-annotation/annotate", () => ({
  ANNOTATION_TRIGGERS: {
    payoutBurn: "PAYOUT_BURN",
    payoutFee: "PAYOUT_FEE",
    orderSettlementMint: "ORDER_SETTLEMENT_MINT",
    orderSettlementBurn: "ORDER_SETTLEMENT_BURN",
  },
}));
vi.mock("@/services/alchemy/transfers", () => ({}));
const getBalances = vi.hoisted(() => vi.fn());
vi.mock("@/services/alchemy/balances", () => ({ getBalances }));
const verifyPayoutBurn = vi.hoisted(() => vi.fn());
const resolveReceiptWithLogs = vi.hoisted(() => vi.fn());
vi.mock("./burn-verify", () => ({ verifyPayoutBurn, resolveReceiptWithLogs }));
const findBurnAttempt = vi.hoisted(() => vi.fn());
vi.mock("./burn-attempt", () => ({ findBurnAttempt }));
vi.mock("./receipts", () => ({ resolveOrderReceipts: vi.fn() }));

import {
  archiveOrder,
  archiveOrders,
  burnPayout,
  checkPayoutBacking,
  classifyPayoutOrders,
  createPayoutPayment,
  feeTransfer,
  getPayoutStatus,
  recordPayoutBurn,
  releasePayoutBurnClaim,
  type PayoutContext,
} from "./operations";
import { resolveOrderReceipts } from "./receipts";
import type { PayoutOrder } from "@/services/citizenpay/types";

const PAYOUT = "payout-1";
const CLAIM = { claimId: "claim-1", claimedAt: "2026-10-05T09:30:00Z" };
const PLACE = "0x1111111111111111111111111111111111111111";
const MINTER = "0x2222222222222222222222222222222222222222";
const TX = `0x${"ab".repeat(32)}`;

// Translator that shows the key plus any interpolated values, so assertions
// can check which message was chosen and what it was filled with.
const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key} ${JSON.stringify(values)}` : key;

const TOKEN = "0x3333333333333333333333333333333333333333";
const ctx = {
  fund: {
    id: "fund-1",
    tokenChainId: 100,
    tokenMinterSmartAccountAddress: MINTER,
    tokenAddress: TOKEN,
    tokenDecimals: 6,
    tokenSymbol: "EUR",
  },
  userId: "user-1",
  t,
} as unknown as PayoutContext;

const E = "fund.payments.settlement.errors";

// A 6-decimal token amount as the hex balance Alchemy returns.
const units = (decimal: string) => `0x${parseUnits(decimal, 6).toString(16)}`;

function report(over: Record<string, unknown> = {}) {
  return {
    feeAmount: "1.25",
    feeTransferTxHash: "0xfee",
    feeTransferPending: false,
    feeTransferError: null,
    duplicateBurn: false,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  cp.getPayoutStatus.mockResolvedValue({ status: "pending", burnClaim: null });
  cp.claimPayoutBurn.mockResolvedValue(CLAIM);
  cp.releasePayoutBurn.mockResolvedValue(undefined);
  // Orders credited the wallet total − fees = 50.00; the burn takes the net
  // (48.75) and the sweep the retained cut (1.25).
  cp.getPayout.mockResolvedValue({
    id: PAYOUT,
    net: "48.75",
    totalAmount: "52.00",
    totalFees: "2.00",
    totalPayoutFees: "1.25",
    manualDeduction: "0.00",
  } as Payout);
  cp.getPayoutOrders.mockResolvedValue({ placeAccountAddress: PLACE });
  cp.burnPayout.mockResolvedValue(report());
  getBalances.mockResolvedValue([{ address: PLACE.toLowerCase(), rawBalance: units("50.00") }]);
  burnDirect.mockResolvedValue({ ok: true, txHash: TX, userOpHash: "0xuserop" });
});

describe("burnPayout — claim before burning", () => {
  it("claims, burns, and reports the hash with the claim id", async () => {
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({ ok: true, txHash: TX, feeTransferTxHash: "0xfee" });
    expect(cp.claimPayoutBurn).toHaveBeenCalledWith(PAYOUT);
    // The claim is taken BEFORE anything touches the chain.
    expect(cp.claimPayoutBurn.mock.invocationCallOrder[0]).toBeLessThan(
      burnDirect.mock.invocationCallOrder[0],
    );
    expect(burnDirect).toHaveBeenCalledWith(
      expect.anything(),
      { from: PLACE, amount: "48.75" },
      { trigger: "PAYOUT_BURN" },
    );
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, CLAIM.claimId);
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
    expect(resolveOrEnqueueAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({ userOpHash: "0xfee", kind: "PAYOUT_FEE" }),
    );
  });

  it("burns nothing when the payout isn't pending", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "burnt", burnClaim: null });
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it.each(["payout is already burnt", "payout is not pending"])(
    "maps claim 409 %j to not-burnable and burns nothing",
    async (message) => {
      cp.claimPayoutBurn.mockRejectedValueOnce(
        new CitizenPayApiError(message, 409, { error: message }),
      );
      expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
      expect(burnDirect).not.toHaveBeenCalled();
      expect(cp.burnPayout).not.toHaveBeenCalled();
    },
  );

  it("says another attempt is in progress (with its start time) on a held claim", async () => {
    cp.claimPayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("burn already in progress", 409, {
        error: "burn already in progress",
        claimedAt: "2026-10-05T09:30:12Z",
        source: "external",
      }),
    );
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toEqual({
      error: `${E}.burnInProgress ${JSON.stringify({ claimedAt: "2026-10-05 09:30 UTC" })}`,
    });
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("says Citizen Pay itself is burning when the held claim is CP's own", async () => {
    cp.claimPayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("burn already in progress", 409, {
        error: "burn already in progress",
        claimedAt: "2026-10-05T09:30:12Z",
        source: "api",
      }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.burnInProgressByCitizenPay`,
    });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  // Fail closed: no claim, no burn — whatever the reason (including an api
  // that predates the claim route and answers 404).
  it.each([
    ["a network error", new TypeError("fetch failed")],
    ["a 5xx", new CitizenPayApiError("internal error", 500, null)],
    ["a 404 from an older api", new CitizenPayApiError("not found", 404, null)],
    ["an unknown 409", new CitizenPayApiError("something else", 409, null)],
  ])("burns nothing when the claim fails with %s", async (_label, error) => {
    cp.claimPayoutBurn.mockRejectedValueOnce(error);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.burnClaimFailed` });
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("releases the claim when the payout can't be read", async () => {
    cp.getPayout.mockRejectedValueOnce(new Error("404"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.payoutNotFound` });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("refuses, releasing the claim, when the wallet holds less than settlement removes", async () => {
    // The screenshot case: 194 in the wallet, a 195 burn would revert.
    cp.getPayout.mockResolvedValueOnce({
      id: PAYOUT,
      net: "195.00",
      totalAmount: "195.00",
      totalFees: "0.00",
      totalPayoutFees: "0.00",
      manualDeduction: "0.00",
    } as Payout);
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("194") }]);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.burnInsufficientBalance ${JSON.stringify({
        balance: "194 EUR",
        required: "195.00 EUR",
        net: "195.00 EUR",
        cut: "0.00 EUR",
      })}`,
    });
    expect(getBalances).toHaveBeenCalledWith({
      chainId: 100,
      contractAddress: TOKEN,
      addresses: [PLACE],
    });
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
  });

  it("refuses too when the wallet covers the burn but not the sweep", async () => {
    // 49.00 ≥ net 48.75, but < the 50.00 settlement removes: the sweep would 402.
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("49.00") }]);
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({ error: expect.stringContaining(`${E}.burnInsufficientBalance`) });
    expect(res).toMatchObject({
      error: expect.stringContaining(JSON.stringify({
        balance: "49 EUR",
        required: "50.00 EUR",
        net: "48.75 EUR",
        cut: "1.25 EUR",
      })),
    });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("burns when the wallet holds exactly what settlement removes", async () => {
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("50.00") }]);
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
    expect(burnDirect).toHaveBeenCalled();
  });

  it("burns anyway when the balance can't be read (preflight is best-effort)", async () => {
    getBalances.mockRejectedValueOnce(new Error("ALCHEMY_API_KEY is not set"));
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
    expect(burnDirect).toHaveBeenCalled();
  });

  it("releases the claim when the place has no account", async () => {
    cp.getPayoutOrders.mockResolvedValueOnce({ placeAccountAddress: null });
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.noPlaceAccount` });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
  });

  it("releases the claim (by id) when the orders read throws", async () => {
    cp.getPayoutOrders.mockRejectedValueOnce(new Error("timeout"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.burnFailed` });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("still returns the read error when the release itself fails", async () => {
    cp.getPayoutOrders.mockRejectedValueOnce(new Error("timeout"));
    cp.releasePayoutBurn.mockRejectedValueOnce(new Error("down"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.burnFailed` });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("releases the claim when the burn failed before it was sent", async () => {
    burnDirect.mockResolvedValueOnce({
      error: "tokenOps.errors.submitFailed",
      broadcast: false,
    });
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: "tokenOps.errors.submitFailed",
    });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("keeps the claim when the burn may have been sent", async () => {
    burnDirect.mockResolvedValueOnce({
      error: "tokenOps.errors.submitFailed",
      broadcast: true,
    });
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.burnMayHaveBeenSent` });
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("names the attempted userOp hash when the burn may have been sent", async () => {
    const userOp = `0x${"cd".repeat(32)}`;
    burnDirect.mockResolvedValueOnce({
      error: "tokenOps.errors.submitFailed",
      broadcast: true,
      userOpHash: userOp,
    });
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.burnMayHaveBeenSent (userOp ${userOp})`,
    });
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  // The burn confirmed and only our bookkeeping failed: the hash is known, so
  // it's reported right away instead of left for a human.
  it("reports a confirmed burn whose bookkeeping failed, as a success with a warning", async () => {
    burnDirect.mockResolvedValueOnce({
      error: "tokenOps.errors.submitFailed",
      broadcast: true,
      txHash: TX,
      userOpHash: "0xuserop",
    });
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({
      ok: true,
      txHash: TX,
      warning: `${E}.burnBookkeepingFailed`,
    });
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, CLAIM.claimId);
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("keeps the claim when reporting that confirmed burn fails", async () => {
    burnDirect.mockResolvedValueOnce({
      error: "tokenOps.errors.submitFailed",
      broadcast: true,
      txHash: TX,
    });
    cp.burnPayout.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.reportFailed (tx ${TX})`,
    });
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("keeps the claim when burnDirect throws (unclassified)", async () => {
    burnDirect.mockRejectedValueOnce(new Error("db down"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.burnMayHaveBeenSent` });
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("keeps the claim and surfaces the hash when the report fails", async () => {
    cp.burnPayout.mockRejectedValueOnce(new CitizenPayApiError("bad gateway", 502, null));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.reportFailed (tx ${TX})`,
    });
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("surfaces a duplicate burn as an error naming the hash", async () => {
    cp.burnPayout.mockResolvedValueOnce(report({ duplicateBurn: true }));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.duplicateBurn ${JSON.stringify({ txHash: TX })}`,
      duplicateBurn: true,
      txHash: TX,
    });
  });
});

describe("recordPayoutBurn", () => {
  beforeEach(() => {
    cp.getPayoutStatus.mockResolvedValue({
      status: "pending",
      burnClaim: { claimId: CLAIM.claimId, claimedAt: CLAIM.claimedAt, source: "external" },
    });
    verifyPayoutBurn.mockResolvedValue({ ok: true, txHash: TX });
  });

  it("verifies on chain, then reports like a burn (minter destination, no claim id)", async () => {
    const res = await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: ` ${TX} ` });
    expect(res).toMatchObject({ ok: true, txHash: TX });
    expect(verifyPayoutBurn).toHaveBeenCalledWith({
      chainId: 100,
      hash: TX,
      token: TOKEN,
      from: PLACE,
      // net 48.75 at 6 decimals — the units burnDirect burns.
      amount: BigInt(48_750_000),
      decimals: 6,
    });
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, undefined);
    expect(resolveOrEnqueueAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({ userOpHash: "0xfee" }),
    );
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
  });

  it("reports the settlement tx hash when a userOp hash was pasted", async () => {
    const userOp = `0x${"cd".repeat(32)}`;
    await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: userOp });
    expect(verifyPayoutBurn).toHaveBeenCalledWith(expect.objectContaining({ hash: userOp }));
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, undefined);
  });

  it.each([
    [{ reason: "notFound" }, `${E}.burnHashNotFound`],
    [{ reason: "notSuccessful" }, `${E}.burnHashNotSuccessful`],
    [{ reason: "notBurn" }, `${E}.burnHashNotBurn`],
    [
      { reason: "wrongAmount", found: "40", expected: "48.75" },
      `${E}.burnHashWrongAmount ${JSON.stringify({ found: "40", expected: "48.75" })}`,
    ],
  ])("refuses %j without reporting", async (check, message) => {
    verifyPayoutBurn.mockResolvedValueOnce(check);
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toEqual({
      error: message,
    });
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("refuses when the chain can't be read", async () => {
    verifyPayoutBurn.mockRejectedValueOnce(new Error("bundler down"));
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toEqual({
      error: `${E}.burnVerifyFailed`,
    });
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("rejects a malformed hash without calling CP", async () => {
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: "0x123" })).toEqual({
      error: `${E}.txHashInvalid`,
    });
    expect(cp.getPayoutStatus).not.toHaveBeenCalled();
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("refuses when no claim is in flight (stale page)", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "burnt", burnClaim: null });
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toEqual({
      error: `${E}.noBurnClaim`,
    });
    expect(verifyPayoutBurn).not.toHaveBeenCalled();
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("surfaces a duplicate burn", async () => {
    cp.burnPayout.mockResolvedValueOnce(report({ duplicateBurn: true }));
    const res = await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX });
    expect(res).toMatchObject({ duplicateBurn: true, txHash: TX });
  });
});

describe("releasePayoutBurnClaim", () => {
  beforeEach(() => {
    cp.getPayoutStatus.mockResolvedValue({ status: "pending", burnClaim: CLAIM });
    findBurnAttempt.mockResolvedValue({ kind: "none" });
  });

  it("force-releases, pinned to the claim the page showed, when nothing proves the attempt dead", async () => {
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({ ok: true });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, {
      claimId: CLAIM.claimId,
      force: true,
    });
  });

  it("releases by claim id alone — no timed force — when the attempt's userOp reverted", async () => {
    findBurnAttempt.mockResolvedValue({
      kind: "sent",
      userOpHash: "0xuserop",
      txHash: TX,
      status: "reverted",
    });
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({ ok: true });
    expect(findBurnAttempt).toHaveBeenCalledWith({
      fundId: "fund-1",
      chainId: 100,
      placeAccount: PLACE,
      net: "48.75",
      claimedAt: CLAIM.claimedAt,
    });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
  });

  it("releases immediately too when the attempt never reached the bundler", async () => {
    findBurnAttempt.mockResolvedValue({ kind: "notSent" });
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({ ok: true });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { claimId: CLAIM.claimId });
  });

  it.each([
    ["still running", { kind: "running", startedAt: CLAIM.claimedAt }],
    ["pending at the bundler", { kind: "sent", userOpHash: "0x1", txHash: null, status: "pending" }],
    ["timed out", { kind: "sent", userOpHash: "0x1", txHash: null, status: "timeout" }],
    ["unknown", { kind: "sent", userOpHash: "0x1", txHash: null, status: "unknown" }],
    ["confirmed", { kind: "sent", userOpHash: "0x1", txHash: TX, status: "success" }],
  ])("keeps the timed force when the attempt is %s", async (_label, attempt) => {
    findBurnAttempt.mockResolvedValue(attempt);
    await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId);
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, {
      claimId: CLAIM.claimId,
      force: true,
    });
  });

  it("keeps the timed force when the live claim isn't the one the page showed", async () => {
    findBurnAttempt.mockResolvedValue({ kind: "notSent" });
    cp.getPayoutStatus.mockResolvedValue({
      status: "pending",
      burnClaim: { claimId: "claim-2", claimedAt: CLAIM.claimedAt },
    });
    await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId);
    expect(findBurnAttempt).not.toHaveBeenCalled();
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, {
      claimId: CLAIM.claimId,
      force: true,
    });
  });

  it("keeps the timed force when the proof lookup itself fails", async () => {
    findBurnAttempt.mockRejectedValue(new Error("rpc down"));
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({ ok: true });
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, {
      claimId: CLAIM.claimId,
      force: true,
    });
  });

  it("never takes the immediate door without a pinned claim id", async () => {
    findBurnAttempt.mockResolvedValue({ kind: "notSent" });
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, null)).toEqual({ ok: true });
    expect(findBurnAttempt).not.toHaveBeenCalled();
    expect(cp.releasePayoutBurn).toHaveBeenCalledWith(PAYOUT, { force: true });
  });

  it("explains when the claim is too recent to force-release", async () => {
    cp.releasePayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("burn claim is too recent", 409, {
        error: "burn claim is too recent",
        claimedAt: "2026-10-05T09:30:00Z",
        releasableAt: "2026-10-05T09:40:00Z",
      }),
    );
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({
      error: `${E}.releaseTooRecent ${JSON.stringify({ releasableAt: "2026-10-05 09:40 UTC" })}`,
    });
  });

  it("flags a claim that changed since the page loaded", async () => {
    cp.releasePayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("burn claim does not match", 409, null),
    );
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({
      error: `${E}.releaseClaimChanged`,
      stale: true,
    });
  });

  it("returns CP's message on any other failure", async () => {
    cp.releasePayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("internal error", 500, null),
    );
    expect(await releasePayoutBurnClaim(ctx, PAYOUT, CLAIM.claimId)).toEqual({
      error: "internal error",
    });
  });
});


// ---------------------------------------------------------------------------
// Confirmed / Issues split and the archive guard
// ---------------------------------------------------------------------------
// A payout's refund / correction / topup legs are the subtract side of CP's
// payout math. The api books a refund leg with no hash of its own, so until
// this split learned to keep them, every refund leg sat in Issues and the only
// button left was Archive — which drops the −total and silently overpays
// (Tricoterie, 2026-10-27: a €1 refund leg archived, the payout said 195, the
// place held 194).

const SALE_TX = `0x${"11".repeat(32)}`;
const BAD_TX = `0x${"22".repeat(32)}`;

function order(over: Partial<PayoutOrder> & { id: number; status: string }): PayoutOrder {
  return {
    txHash: null,
    account: null,
    total: "10.00",
    net: "10.00",
    fees: "0.00",
    completedAt: "2026-10-23T06:46:40Z",
    createdAt: "2026-10-23T06:46:40Z",
    description: null,
    items: [],
    ...over,
  } as unknown as PayoutOrder;
}

const SALE = order({ id: 1, status: "paid", txHash: SALE_TX, account: "0xpayer" });
const REFUNDED_SALE = order({ id: 2, status: "refunded", txHash: SALE_TX, total: "1.00", net: "1.00" });
const REFUND_LEG = order({ id: 3, status: "refund", total: "1.00", net: "1.00" });
const CORRECTION_LEG = order({ id: 4, status: "correction" });
const SALE_NO_HASH = order({ id: 5, status: "paid" });
const LEG_BAD_HASH = order({ id: 6, status: "refund", txHash: BAD_TX });

function pageOf(orders: PayoutOrder[]) {
  cp.getPayoutOrders.mockResolvedValue({ orders, placeAccountAddress: PLACE });
}

describe("classifyPayoutOrders — adjustment legs", () => {
  beforeEach(() => {
    vi.mocked(resolveOrderReceipts).mockResolvedValue(
      new Map([
        [SALE_TX, { txHash: SALE_TX, status: "success", blockNumber: 1 }],
        [BAD_TX, { txHash: BAD_TX, status: "reverted", blockNumber: 2 }],
      ]),
    );
  });

  it("keeps a hashless refund / correction leg confirmed instead of filing it under Issues", async () => {
    pageOf([SALE, REFUNDED_SALE, REFUND_LEG, CORRECTION_LEG, SALE_NO_HASH, LEG_BAD_HASH]);
    const res = await classifyPayoutOrders(ctx, PAYOUT);
    if (!("ok" in res)) throw new Error(res.error);
    expect(res.confirmed.map((o) => o.id)).toEqual([1, 2, 3, 4]);
    expect(res.issues.map((o) => o.id)).toEqual([5, 6]);
    // Only the hashes are looked up: the legs without one cost no receipt call.
    expect(vi.mocked(resolveOrderReceipts)).toHaveBeenCalledWith({
      chainId: 100,
      hashes: [SALE_TX, SALE_TX, BAD_TX],
    });
  });

  it("still files a sale without a hash under Issues", async () => {
    pageOf([SALE_NO_HASH]);
    const res = await classifyPayoutOrders(ctx, PAYOUT);
    if (!("ok" in res)) throw new Error(res.error);
    expect(res.issues.map((o) => o.id)).toEqual([5]);
    expect(vi.mocked(resolveOrderReceipts)).not.toHaveBeenCalled();
  });
});

describe("archiveOrders — never an adjustment leg", () => {
  beforeEach(() => {
    cp.archiveOrder.mockResolvedValue({ id: PAYOUT });
  });

  it("archives the sales and refuses the legs, per order", async () => {
    pageOf([SALE_NO_HASH, REFUND_LEG, CORRECTION_LEG]);
    const res = await archiveOrders(ctx, { payoutId: PAYOUT, orderIds: [5, 3, 4] });
    expect(res).toEqual([
      { orderId: 5, ok: true },
      { orderId: 3, ok: false, error: `${E}.archiveAdjustmentLeg` },
      { orderId: 4, ok: false, error: `${E}.archiveAdjustmentLeg` },
    ]);
    expect(cp.archiveOrder).toHaveBeenCalledTimes(1);
    expect(cp.archiveOrder).toHaveBeenCalledWith(PAYOUT, 5);
  });

  it("refuses a single leg before touching CP", async () => {
    pageOf([REFUND_LEG]);
    const res = await archiveOrder(ctx, { payoutId: PAYOUT, orderId: 3 });
    expect(res).toEqual({ error: `${E}.archiveAdjustmentLeg` });
    expect(cp.archiveOrder).not.toHaveBeenCalled();
  });

  it("archives nothing when the orders cannot be read", async () => {
    cp.getPayoutOrders.mockRejectedValue(new Error("cp down"));
    const res = await archiveOrders(ctx, { payoutId: PAYOUT, orderIds: [5] });
    expect(res).toEqual([{ orderId: 5, ok: false, error: `${E}.ordersFailed` }]);
    expect(cp.archiveOrder).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Burn while payment-pending; a completed payout with no burn (2026-11-13)
// ---------------------------------------------------------------------------
// Citizen Pay accepts the claim + burn report while a payment exists but the
// bank hasn't accepted it (`payment-pending`), and marks the payout complete
// within seconds once it has — refusing burn and sweep from then on.

describe("burnPayout — payment-pending and complete", () => {
  it("takes the claim and burns while payment-pending", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "payment-pending", burnClaim: null });
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({ ok: true, txHash: TX });
    expect(cp.claimPayoutBurn).toHaveBeenCalledWith(PAYOUT);
    expect(burnDirect).toHaveBeenCalled();
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, CLAIM.claimId);
  });

  it("refuses a complete payout with a burn recorded, taking no claim", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null });
    cp.getPayout.mockResolvedValue({ id: PAYOUT, net: "48.75", burnTxHashes: [TX] } as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("refuses a complete payout whose fee sweep ran (evidence of a burn; the live client has no hashes)", async () => {
    cp.getPayoutStatus.mockResolvedValue({
      status: "complete",
      burnClaim: null,
      feeTransferTxHash: "0xsweep",
      feeTransferPending: false,
    });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      burnTxHashes: [],
      feeTransferTxHash: null,
      feeTransferPending: false,
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
  });

  it("refuses a complete payout with a sweep still pending on the payout row", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      burnTxHashes: [],
      feeTransferPending: true,
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
  });

  it("still tries the claim on a complete payout with no burn; CP's 'already complete' → paidNotBurnt", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      burnTxHashes: [],
    } as unknown as Payout);
    cp.claimPayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("payout is already complete", 409, { error: "payout is already complete" }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.paidNotBurnt ${JSON.stringify({ net: "48.75 EUR", cut: "1.25 EUR", wallet: PLACE })}`,
    });
    expect(cp.claimPayoutBurn).toHaveBeenCalledWith(PAYOUT);
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });

  it("paidNotBurnt without the figures when the place can't be read", async () => {
    cp.claimPayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("payout is already complete", 409, null),
    );
    cp.getPayoutOrders.mockRejectedValueOnce(new Error("down"));
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.paidNotBurntNoDetail` });
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("burns on a complete payout with no burn if CP takes the claim (forward-compatible)", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      burnTxHashes: [],
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, CLAIM.claimId);
  });

  it("burns a complete payout the api reports `burned: false` (api#275), stays on the claim path", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null, burned: false });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      burnTxHashes: [],
      burned: false,
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
    expect(cp.claimPayoutBurn).toHaveBeenCalledWith(PAYOUT);
    expect(burnDirect).toHaveBeenCalledTimes(1);
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, CLAIM.claimId);
  });

  it("refuses a complete payout the api reports `burned: true` with no hashes, taking no claim", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null, burned: true });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      burnTxHashes: [],
      burned: true,
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toEqual({ error: `${E}.notBurnable` });
    expect(cp.claimPayoutBurn).not.toHaveBeenCalled();
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("`burned: false` outweighs a stale sweep flag (authoritative)", async () => {
    cp.getPayoutStatus.mockResolvedValue({
      status: "complete",
      burnClaim: null,
      burned: false,
      feeTransferPending: true,
    });
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      burnTxHashes: [],
    } as unknown as Payout);
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
  });

  it("a concurrent second attempt (claim held) is still refused and burns nothing", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "payment-pending", burnClaim: null });
    cp.claimPayoutBurn.mockRejectedValueOnce(
      new CitizenPayApiError("burn already in progress", 409, {
        error: "burn already in progress",
        claimedAt: "2026-10-05T09:30:12Z",
        source: "external",
      }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({
      error: expect.stringContaining(`${E}.burnInProgress`),
    });
    expect(burnDirect).not.toHaveBeenCalled();
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });

  it("names the hash when CP refuses the report because the bank completed the payout meanwhile", async () => {
    cp.burnPayout.mockRejectedValueOnce(
      new CitizenPayApiError("payout is already complete", 409, { error: "payout is already complete" }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      error: `${E}.burnReportRefusedComplete ${JSON.stringify({ txHash: TX })}`,
      txHash: TX,
    });
    expect(burnDirect).toHaveBeenCalledTimes(1);
    expect(cp.releasePayoutBurn).not.toHaveBeenCalled();
  });
});

describe("recordPayoutBurn — payment-pending", () => {
  it("accepts a claim taken while payment-pending", async () => {
    cp.getPayoutStatus.mockResolvedValue({
      status: "payment-pending",
      burnClaim: { claimId: CLAIM.claimId, claimedAt: CLAIM.claimedAt, source: "external" },
    });
    verifyPayoutBurn.mockResolvedValue({ ok: true, txHash: TX });
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toMatchObject({
      ok: true,
      txHash: TX,
    });
    expect(cp.burnPayout).toHaveBeenCalledWith(PAYOUT, TX, MINTER, undefined);
  });

  it("accepts a claim held on a complete payout (api#275: paid, burn still owed)", async () => {
    cp.getPayoutStatus.mockResolvedValue({
      status: "complete",
      burned: false,
      burnClaim: { claimId: CLAIM.claimId, claimedAt: CLAIM.claimedAt, source: "external" },
    });
    verifyPayoutBurn.mockResolvedValue({ ok: true, txHash: TX });
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toMatchObject({
      ok: true,
      txHash: TX,
    });
  });

  it("refuses on a complete payout with no claim", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "complete", burnClaim: null });
    expect(await recordPayoutBurn(ctx, { payoutId: PAYOUT, txHash: TX })).toEqual({
      error: `${E}.noBurnClaim`,
    });
    expect(cp.burnPayout).not.toHaveBeenCalled();
  });
});

describe("feeTransfer", () => {
  it("explains a 409 'has not been burned' instead of forwarding it", async () => {
    cp.feeTransfer.mockRejectedValueOnce(
      new CitizenPayApiError("payout has not been burned", 409, null),
    );
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({ error: `${E}.feeTransferNotBurned` });
  });

  it("still forwards other Citizen Pay errors", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError("insufficient balance", 402, null));
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({ error: "insufficient balance" });
  });
});

// ---------------------------------------------------------------------------
// Backing check before the bank payment
// ---------------------------------------------------------------------------

describe("createPayoutPayment — backing check", () => {
  const DUP = `0x${"d4".repeat(32)}`;
  const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
  const topic = (a: string) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
  const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const mintLog = (to: string, amount: string) => ({
    address: TOKEN,
    topics: [TRANSFER, topic(`0x${"0".repeat(40)}`), topic(to)],
    data: word(parseUnits(amount, 6)),
  });

  beforeEach(() => {
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "18.75",
      totalAmount: "20.00",
      totalFees: "0.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      burnTxHashes: [],
    } as unknown as Payout);
    // Two orders, one hash; the tx minted only one of them to the place.
    pageOf([
      order({ id: 1, status: "paid", txHash: DUP }),
      order({ id: 2, status: "paid", txHash: DUP }),
    ]);
    resolveReceiptWithLogs.mockResolvedValue({
      kind: "receipt",
      receipt: { transactionHash: DUP, status: "success", logs: [mintLog(PLACE, "10.00")] },
    });
    getBalances.mockResolvedValue([{ address: PLACE.toLowerCase(), rawBalance: units("20.00") }]);
    cp.createPayoutPayment.mockResolvedValue({
      alreadyCreated: false,
      paymentId: "pay-1",
      signingUrl: "https://bank/sign",
    });
  });

  it("refuses a blocking report on a payout that already has a payment", async () => {
    cp.getPayoutStatus.mockResolvedValue({ status: "payment-pending", burnClaim: null });
    const res = await createPayoutPayment(ctx, PAYOUT, { redirectUrl: "https://x/payout-signed" });
    expect(res).toMatchObject({ backing: { blocking: true } });
    expect(cp.createPayoutPayment).not.toHaveBeenCalled();
    // No /status read before the guard (it can mint a fresh bank payment).
    expect(cp.getPayoutStatus).not.toHaveBeenCalled();
  });

  it("refuses a blocking report and creates no bank payment", async () => {
    const res = await createPayoutPayment(ctx, PAYOUT, { redirectUrl: "https://x/payout-signed" });
    expect(res).toMatchObject({
      error: expect.stringContaining(`${E}.payUnbacked`),
      backing: { blocking: true },
    });
    expect(res).toMatchObject({ error: expect.stringContaining("Orders 1, 2 share settlement tx") });
    expect(cp.createPayoutPayment).not.toHaveBeenCalled();
  });

  it("creates it anyway with allowUnbacked, returning the warnings", async () => {
    const res = await createPayoutPayment(ctx, PAYOUT, {
      redirectUrl: "https://x/payout-signed",
      allowUnbacked: true,
    });
    expect(res).toMatchObject({ ok: true, paymentId: "pay-1", backing: { blocking: true } });
    // The engine's own flag never reaches Citizen Pay.
    expect(cp.createPayoutPayment).toHaveBeenCalledWith(PAYOUT, {
      redirectUrl: "https://x/payout-signed",
    });
  });

  it("creates it when the report is clean", async () => {
    resolveReceiptWithLogs.mockResolvedValue({
      kind: "receipt",
      receipt: {
        transactionHash: DUP,
        status: "success",
        logs: [mintLog(PLACE, "10.00"), mintLog(PLACE, "10.00")],
      },
    });
    const res = await createPayoutPayment(ctx, PAYOUT, { redirectUrl: "https://x/payout-signed" });
    expect(res).toMatchObject({ ok: true, backing: { blocking: false, warnings: [] } });
    expect(cp.createPayoutPayment).toHaveBeenCalledTimes(1);
    // Status is read only once, after the payment exists, with the redirect URL.
    expect(cp.getPayoutStatus).toHaveBeenCalledTimes(1);
    expect(cp.getPayoutStatus).toHaveBeenCalledWith(PAYOUT, { redirectUrl: "https://x/payout-signed" });
    expect(cp.createPayoutPayment.mock.invocationCallOrder[0]).toBeLessThan(
      cp.getPayoutStatus.mock.invocationCallOrder[0],
    );
  });

  it("forwards the browser user's IP to the payment and the status re-read", async () => {
    resolveReceiptWithLogs.mockResolvedValue({
      kind: "receipt",
      receipt: {
        transactionHash: DUP,
        status: "success",
        logs: [mintLog(PLACE, "10.00"), mintLog(PLACE, "10.00")],
      },
    });
    const withIp = { ...ctx, psuIp: "203.0.113.7" } as PayoutContext;
    await createPayoutPayment(withIp, PAYOUT, { redirectUrl: "https://x/payout-signed" });
    const sent = { redirectUrl: "https://x/payout-signed", psuIp: "203.0.113.7" };
    expect(cp.createPayoutPayment).toHaveBeenCalledWith(PAYOUT, sent);
    expect(cp.getPayoutStatus).toHaveBeenCalledWith(PAYOUT, sent);
  });

  it("counts a shared tx as covered at total − fees − payoutFee (historical mints)", async () => {
    // 55.50 (payoutFee 0.94) + 40.00 (payoutFee 0.88) minted 54.56 + 39.12.
    pageOf([
      order({ id: 1, status: "paid", txHash: DUP, total: "55.50", payoutFee: "0.94" }),
      order({ id: 2, status: "paid", txHash: DUP, total: "40.00", payoutFee: "0.88" }),
    ]);
    resolveReceiptWithLogs.mockResolvedValue({
      kind: "receipt",
      receipt: {
        transactionHash: DUP,
        status: "success",
        logs: [mintLog(PLACE, "54.56"), mintLog(PLACE, "39.12")],
      },
    });
    const report = await checkPayoutBacking(ctx, PAYOUT, { status: "burnt" });
    expect(report.settlements[0]).toMatchObject({
      verdict: "covered",
      required: "95.50",
      minimum: "93.68",
      found: "93.68",
    });
    expect(report.blocking).toBe(false);
  });

  it("treats an unreadable balance as blocking", async () => {
    pageOf([order({ id: 1, status: "paid", txHash: DUP })]);
    getBalances.mockRejectedValue(new Error("ALCHEMY_API_KEY is not set"));
    const res = await createPayoutPayment(ctx, PAYOUT);
    expect(res).toMatchObject({
      backing: { blocking: true, balance: { verdict: "unverified" } },
    });
    expect(cp.createPayoutPayment).not.toHaveBeenCalled();
  });

  it("treats an unreadable settlement tx as blocking (unverified, never a throw)", async () => {
    resolveReceiptWithLogs.mockRejectedValue(new Error("bundler down"));
    const report = await checkPayoutBacking(ctx, PAYOUT);
    expect(report.blocking).toBe(true);
    expect(report.duplicates[0]).toMatchObject({ orderIds: [1, 2], verdict: "unverified" });
  });

  it("skips the balance once a burn is recorded", async () => {
    pageOf([order({ id: 1, status: "paid", txHash: DUP })]);
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      totalAmount: "20.00",
      totalFees: "0.00",
      burnTxHashes: [TX],
    } as unknown as Payout);
    const report = await checkPayoutBacking(ctx, PAYOUT, { status: "burnt" });
    expect(report).toMatchObject({ blocking: false, balance: { verdict: "notApplicable" } });
    expect(getBalances).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Transaction fees collected at payment time (citizenpay/api#277)
// ---------------------------------------------------------------------------

describe("fees collected at payment (api#277)", () => {
  const SETTLING = "transaction fees of this payout are still settling, retry shortly";
  const NOTHING = "payout has no fees or manual deduction to transfer";

  it("feeTransfer: a 409 'still settling' is not an error — settling, retry later", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError(SETTLING, 409, null));
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({
      settling: true,
      message: `${E}.feesSettling`,
    });
    expect(resolveOrEnqueueAnnotation).not.toHaveBeenCalled();
  });

  it("feeTransfer: a 422 'no fees or manual deduction' is done once the re-read payout agrees", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError(NOTHING, 422, null));
    cp.getPayout.mockResolvedValueOnce({
      id: PAYOUT,
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feesCollectedAtPayment: "1.25",
      feeTransferPending: true,
    } as Payout);
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({
      ok: true,
      feeTransferTxHash: null,
      feeAmount: null,
      alreadyTransferred: false,
      nothingToTransfer: true,
    });
  });

  it("feeTransfer: the 422 is an error when the re-read payout still has a cut to sweep (W5)", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError(NOTHING, 422, null));
    cp.getPayout.mockResolvedValueOnce({
      id: PAYOUT,
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feeTransferPending: true,
    } as Payout);
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({ error: NOTHING });
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError(NOTHING, 422, null));
    cp.getPayout.mockRejectedValueOnce(new Error("down"));
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({ error: NOTHING });
  });

  it("feeTransfer: done when the re-read payout reports no pending sweep", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError(NOTHING, 422, null));
    cp.getPayout.mockResolvedValueOnce({
      id: PAYOUT,
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feeTransferPending: false,
    } as Payout);
    expect(await feeTransfer(ctx, PAYOUT)).toMatchObject({ ok: true, nothingToTransfer: true });
  });

  it("feeTransfer: any other 422 is still an error", async () => {
    cp.feeTransfer.mockRejectedValueOnce(new CitizenPayApiError("destination not allowed", 422, null));
    expect(await feeTransfer(ctx, PAYOUT)).toEqual({ error: "destination not allowed" });
  });

  it("burn: feeTransferPending false + 'no fees' error = nothing to sweep, not a failure", async () => {
    cp.burnPayout.mockResolvedValueOnce(
      report({ feeTransferTxHash: null, feeAmount: null, feeTransferPending: false, feeTransferError: NOTHING }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toEqual({
      ok: true,
      txHash: TX,
      feeAmount: null,
      feeTransferTxHash: null,
      feeTransferPending: false,
      feeTransferError: null,
      nothingToSweep: true,
    });
  });

  it("burn: a sweep that is still settling stays pending, flagged settling", async () => {
    cp.burnPayout.mockResolvedValueOnce(
      report({ feeTransferTxHash: null, feeAmount: null, feeTransferPending: true, feeTransferError: SETTLING }),
    );
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({
      ok: true,
      feeTransferPending: true,
      feeSettling: true,
      feeTransferError: `${E}.feesSettling`,
    });
  });

  it("burn: an ordinary sweep failure is not mistaken for either", async () => {
    cp.burnPayout.mockResolvedValueOnce(
      report({ feeTransferTxHash: null, feeTransferPending: true, feeTransferError: "bundler unavailable" }),
    );
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({ ok: true, feeTransferPending: true, feeTransferError: "bundler unavailable" });
    expect(res).not.toHaveProperty("feeSettling");
    expect(res).not.toHaveProperty("nothingToSweep");
  });

  it("burn preflight: the wallet no longer holds fees collected at payment", async () => {
    // total 52, processor 2, fund fees 1.25 of which 1.25 left at payment:
    // the wallet holds 48.75 = the net, and that is enough.
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feesCollectedAtPayment: "1.25",
    } as Payout);
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("48.75") }]);
    expect(await burnPayout(ctx, PAYOUT)).toMatchObject({ ok: true, txHash: TX });
  });

  it("burn preflight: still refuses a wallet short after subtracting them, saying a fee may be settling (W4)", async () => {
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feesCollectedAtPayment: "0.25",
    } as Payout);
    // Needs 50.00 − 0.25 = 49.75; holds 49.00.
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("49.00") }]);
    const res = await burnPayout(ctx, PAYOUT);
    expect(res).toMatchObject({ error: expect.stringContaining(`${E}.burnInsufficientBalance`) });
    expect((res as { error: string }).error).toContain(`${E}.feeMaySettle`);
    expect((res as { error: string }).error).toContain('"required":"49.75 EUR"');
    expect(burnDirect).not.toHaveBeenCalled();
  });

  it("burn preflight: an inflated feesCollectedAtPayment never lowers the requirement below net + deduction (W3)", async () => {
    cp.getPayout.mockResolvedValue({
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feesCollectedAtPayment: "40.00",
    } as Payout);
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("10.00") }]);
    const res = await burnPayout(ctx, PAYOUT);
    expect((res as { error: string }).error).toContain('"required":"48.75 EUR"');
  });

  it("checkPayoutBacking counts fees collected at payment, and says a fee may be settling when short", async () => {
    const payout = {
      id: PAYOUT,
      net: "48.75",
      totalAmount: "52.00",
      totalFees: "2.00",
      totalPayoutFees: "1.25",
      manualDeduction: "0.00",
      feesCollectedAtPayment: "1.25",
      burnTxHashes: [],
    } as unknown as Payout;
    const orders = { orders: [], placeAccountAddress: PLACE, truncated: false };
    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("48.75") }]);
    const enough = await checkPayoutBacking(ctx, PAYOUT, { payout, orders, status: "pending" });
    expect(enough.balance).toMatchObject({ verdict: "ok", required: "48.75" });

    getBalances.mockResolvedValueOnce([{ address: PLACE.toLowerCase(), rawBalance: units("40.00") }]);
    const short = await checkPayoutBacking(ctx, PAYOUT, { payout, orders, status: "pending" });
    expect(short.blocking).toBe(true);
    expect(short.warnings.join(" ")).toMatch(/may still be settling/);
  });
});

describe("getPayoutStatus (PSU-IP-Address)", () => {
  it("passes ctx.psuIp to CP's live status", async () => {
    await getPayoutStatus({ ...ctx, psuIp: "2001:db8::1" } as PayoutContext, PAYOUT);
    expect(cp.getPayoutStatus).toHaveBeenCalledWith(PAYOUT, { psuIp: "2001:db8::1" });
  });

  it("sends no IP without one in the context (MCP / agent)", async () => {
    await getPayoutStatus(ctx, PAYOUT, { redirectUrl: "https://x/payout-signed" });
    expect(cp.getPayoutStatus).toHaveBeenCalledWith(PAYOUT, { redirectUrl: "https://x/payout-signed" });
  });
});
