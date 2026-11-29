// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { decryptSecret } from "@/services/crypto/secret";
import {
  fromCents,
  orderWalletCredit,
  payoutNet,
  suggestPayoutFee,
  toCents,
} from "@/services/payout/money";
import { FORCED_RELEASE_MIN_AGE_MS } from "@/services/payout/burn-claim-config";

import { CitizenPayApiError } from "./api";
import type { CitizenPayClient } from "./client-interface";
import { LiveCitizenPayClient } from "./live-client";
import type {
  AddableOrdersPage,
  AddOrdersResult,
  ArchivedPayout,
  BankBalance,
  BankingStatus,
  BankTransactionPayloadPage,
  BankTransactionsPage,
  CardChargeCardInput,
  CardChargeOnPlaceInput,
  CardChargeRefusal,
  CardChargeResult,
  CardOperationInput,
  CardOperationResult,
  CitizenPayBank,
  CardPinEvent,
  CardSourceInfo,
  CitizenPayCardDetail,
  CitizenPayInvite,
  CitizenPayProfile,
  CreatedPayout,
  CreatedPayoutOrder,
  CreatePayoutOrderInput,
  CreatePayoutPaymentResult,
  FeeTransferResult,
  FeeWaiver,
  ListBankTransactionsInput,
  ListBankTransactionsResult,
  ListCardsInput,
  ListCardsResult,
  ListPlacesResult,
  OpenPlaceOrder,
  OperationStatusResult,
  OrderStatsBucket,
  PaymentRequestState,
  Payout,
  PayoutBurnClaim,
  PayoutBurnClaimed,
  PayoutBurnReport,
  PayoutDeduction,
  PayoutDraft,
  PayoutDraftPreview,
  PayoutFeeConfig,
  PayoutFeeConfigEcho,
  TreasuryPaymentSettings,
  TreasuryPaymentSettingsUpdate,
  PayoutOrder,
  PayoutOrdersPage,
  PayoutPeriod,
  PayoutStatus,
  PayoutStatusDetail,
  RegisterCardInput,
  RegisteredCard,
  SetManualDeductionInput,
  SubmitMintInput,
  SubmittedOperation,
  TopUpOrder,
  TopUpOrderClaim,
  TopUpOrderReport,
  TopUpOrderState,
  TopUpSignUrlInput,
  TreasuryKind,
  TreasuryStats,
} from "./types";

// Re-export the interface so existing imports `from "@/services/citizenpay/client"`
// continue to resolve.
export type { CitizenPayClient } from "./client-interface";

// Minimum fund shape callers must `select` from Prisma. Keeping the column
// names exactly as on the model so call sites can pass `{ ...fund }` without
// renaming.
export type FundCredentials = {
  id: string;
  citizenPayApiKeyId: string | null;
  citizenPayApiKeyEnc: string | null;
};

// =============================================================================
// Mock implementation
// =============================================================================

// Mock treasury payment requests (open-banking top-up). The mock "bank" signs
// instantly: topUpSignUrl records a signed request and sends the browser
// straight back to the redirectUri. Kept on globalThis so dev HMR and the
// per-call client instances share it.
const mockPaymentRequests: Map<number, PaymentRequestState> = ((
  globalThis as { __cpMockPaymentRequests?: Map<number, PaymentRequestState> }
).__cpMockPaymentRequests ??= new Map());

const MOCK_BANKS: CitizenPayBank[] = [
  { id: "mock-belfius", name: "Belfius", country: "BE", logoUrl: null, paymentsEnabled: true, requiresDebtorIban: false },
  { id: "mock-bnp", name: "BNP Paribas Fortis", country: "BE", logoUrl: null, paymentsEnabled: true, requiresDebtorIban: false },
  { id: "mock-ing", name: "ING", country: "BE", logoUrl: null, paymentsEnabled: true, requiresDebtorIban: false },
  { id: "mock-kbc", name: "KBC", country: "BE", logoUrl: null, paymentsEnabled: true, requiresDebtorIban: false },
  { id: "mock-crelan", name: "Crelan", country: "BE", logoUrl: null, paymentsEnabled: true, requiresDebtorIban: true },
];

// Mock uncollected terminal sales, per place, for the admin charge-on-card
// dialog: every place starts with two open sales; charging one flips it to
// paid (it drops out of the list), a manual charge adds a paid one. The
// serial drives the refusals so each branch of the dialog can be exercised
// in dev — see mockChargeRefusal. Kept on globalThis like the payment
// requests so HMR and per-call clients share it.
type MockOpenOrder = OpenPlaceOrder & { placeId: string; paid: boolean; key: string | null };
const mockOpenOrders: Map<number, MockOpenOrder> = ((
  globalThis as { __cpMockOpenOrders?: Map<number, MockOpenOrder> }
).__cpMockOpenOrders ??= new Map());
const mockSeededPlaces: Set<string> = ((
  globalThis as { __cpMockSeededPlaces?: Set<string> }
).__cpMockSeededPlaces ??= new Set());
// On globalThis too: a module-level counter restarts at the base on every
// dev reload and would hand out ids the map already holds.
const mockOrderIds: { next: number } = ((
  globalThis as { __cpMockOrderIds?: { next: number } }
).__cpMockOrderIds ??= { next: 90_000 });

// Mock PIN blocks (api PR P): a serial ending in `PINBLOCKED` reads as blocked
// by Citizen Pay after three wrong PIN entries — `getCitizenPayCard` answers
// status BLOCKED with `pinBlockedAt`, the last PIN events and a few refused
// taps — until `unblockCardPin` lifts it in this process (then ACTIVE with an
// `unblocked` event). A plain `setCardStatus(ACTIVE)` on it is the api's 409;
// a fund block (BLOCKED) supersedes the PIN block, as on the api. Drives the
// local bench of the events webhook, the card-page banner and the Unblock
// button. On globalThis like the rest of the mock state.
type MockPinCard = {
  pinBlocked: boolean;
  status: "ACTIVE" | "INACTIVE" | "BLOCKED";
  events: CardPinEvent[];
};
const mockPinCards: Map<string, MockPinCard> = ((
  globalThis as { __cpMockPinCards?: Map<string, MockPinCard> }
).__cpMockPinCards ??= new Map());
const MOCK_PIN_PLACE_ID = "mock-place-pin";
const MOCK_PIN_BLOCKED_AT = "2026-11-03T09:12:00.000Z";

function mockPinCard(serial: string): MockPinCard | null {
  if (!/PINBLOCKED$/i.test(serial)) return null;
  const key = serial.toUpperCase();
  let card = mockPinCards.get(key);
  if (!card) {
    card = {
      pinBlocked: true,
      status: "BLOCKED",
      events: [
        {
          action: "blocked",
          by: "system",
          byRef: null,
          placeId: MOCK_PIN_PLACE_ID,
          terminalId: "mock-terminal-1",
          at: MOCK_PIN_BLOCKED_AT,
        },
      ],
    };
    mockPinCards.set(key, card);
  }
  return card;
}

function mockSeedOpenOrders(placeId: string): void {
  if (mockSeededPlaces.has(placeId)) return;
  mockSeededPlaces.add(placeId);
  const now = Date.now();
  const seed: Array<Pick<MockOpenOrder, "totalCents" | "status" | "description" | "terminalName"> & { ageMs: number }> = [
    { totalCents: 1250, status: "cancelled", description: null, terminalName: "Bar", ageMs: 3 * 3_600_000 },
    { totalCents: 480, status: "failed", description: "Coffee", terminalName: "Counter", ageMs: 40 * 60_000 },
  ];
  for (const o of seed) {
    const id = ++mockOrderIds.next;
    mockOpenOrders.set(id, {
      id,
      placeId,
      createdAt: new Date(now - o.ageMs).toISOString(),
      totalCents: o.totalCents,
      status: o.status,
      description: o.description,
      terminalName: o.terminalName,
      paid: false,
      key: null,
    });
  }
}

// The mock card's answer, by serial suffix (case-insensitive): "…PIN" has a
// PIN (428 until a pin_hash is sent), "…BAD" refuses every PIN, "…POOR"
// cannot cover the amount, "…BLOCKED" is blocked, "…LOST" is a lost badge.
// Anything else pays.
function mockChargeRefusal(serial: string, pinHash: string | null): { status: number; error: string } | null {
  const s = serial.toUpperCase();
  if (s.endsWith("BLOCKED")) return { status: 403, error: "card is blocked" };
  if (s.endsWith("LOST")) return { status: 403, error: "badge lost" };
  if (s.endsWith("PIN") && !pinHash) return { status: 428, error: "card pin required" };
  if (s.endsWith("BAD")) return { status: pinHash ? 403 : 428, error: pinHash ? "invalid card pin" : "card pin required" };
  if (s.endsWith("POOR")) return { status: 402, error: "insufficient card balance" };
  return null;
}

class MockCitizenPayClient implements CitizenPayClient {
  constructor(private readonly fundId: string) {}

  private log(method: string, details: Record<string, unknown>): void {
    console.log(`[citizenpay:mock] ${method}`, details);
  }

  async registerCard(input: RegisterCardInput): Promise<RegisteredCard> {
    this.log("registerCard", input);
    return {
      serialNumber: input.serialNumber,
      // 0x + 40 hex chars — looks like an ETH address. Real CP probably
      // returns something similar.
      account: `0x${randomBytes(20).toString("hex")}`,
      // INACTIVE until CP confirms terminal-readiness (separate signal).
      status: "INACTIVE",
    };
  }

  async bulkCreateCards(
    serials: string[],
  ): Promise<{ created: number; conflicts: number }> {
    this.log("bulkCreateCards", { count: serials.length });
    return { created: serials.length, conflicts: 0 };
  }

  async blockCard(serialNumber: string): Promise<void> {
    this.log("blockCard", { serialNumber });
  }

  async unblockCard(serialNumber: string): Promise<void> {
    this.log("unblockCard", { serialNumber });
  }

  async submitMint(input: SubmitMintInput): Promise<SubmittedOperation> {
    this.log("submitMint", input);
    return {
      txHash: `0x${randomBytes(32).toString("hex")}`,
      status: "PENDING",
    };
  }

  async getOperationStatus(txHash: string): Promise<OperationStatusResult> {
    this.log("getOperationStatus", { txHash });
    return { txHash, status: "CONFIRMED" };
  }

  async listBankTransactions(
    input: ListBankTransactionsInput,
  ): Promise<ListBankTransactionsResult> {
    this.log("listBankTransactions", input);
    return { transactions: [] };
  }

  async listPlaces(): Promise<ListPlacesResult> {
    this.log("listPlaces", {});
    return { places: [] };
  }

  async disconnectBusiness(businessId: string): Promise<void> {
    this.log("disconnectBusiness", { businessId });
  }

  async createMerchantInvite(args: {
    email: string;
    redirectUri?: string;
  }): Promise<CitizenPayInvite> {
    this.log("createMerchantInvite", args);
    const token = randomBytes(24).toString("hex");
    return {
      token,
      inviteUrl: `https://my.citizenpay.xyz/treasury-invites/${token}`,
      email: args.email,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      status: "pending",
      emailSent: true,
      emailSentAt: new Date().toISOString(),
      acceptedBusinessId: null,
    };
  }

  async getMerchantInvite(token: string): Promise<CitizenPayInvite | null> {
    this.log("getMerchantInvite", { token });
    // Mock can't know what state a token "should" be in. Return null —
    // dev flow never hits the callback against the mock client anyway.
    return null;
  }

  async getProfile(account: string): Promise<CitizenPayProfile | null> {
    this.log("getProfile", { account });
    return null;
  }

  async getProfiles(
    accounts: string[],
  ): Promise<Array<CitizenPayProfile | null>> {
    this.log("getProfiles", { count: accounts.length });
    return accounts.map(() => null);
  }

  async topUpCard(input: CardOperationInput): Promise<CardOperationResult> {
    this.log("topUpCard", input);
    return { txHash: `0x${randomBytes(32).toString("hex")}` };
  }

  async withdrawFromCard(
    input: CardOperationInput,
  ): Promise<CardOperationResult> {
    this.log("withdrawFromCard", input);
    return { txHash: `0x${randomBytes(32).toString("hex")}` };
  }

  async listOpenPlaceOrders(placeId: string): Promise<OpenPlaceOrder[]> {
    this.log("listOpenPlaceOrders", { placeId });
    mockSeedOpenOrders(placeId);
    return [...mockOpenOrders.values()]
      .filter((o) => o.placeId === placeId && !o.paid)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ id, createdAt, totalCents, status, description, terminalName }) => ({
        id, createdAt, totalCents, status, description, terminalName,
      }));
  }

  async chargeCardForOrder(
    orderId: number,
    input: CardChargeCardInput,
  ): Promise<CardChargeResult> {
    this.log("chargeCardForOrder", { orderId, serial: input.serialNumber, pin: input.pinHash !== null });
    const order = mockOpenOrders.get(orderId);
    if (!order) throw new CitizenPayApiError("order not found", 404, { error: "order not found" });
    if (order.paid) {
      throw new CitizenPayApiError("order already paid", 409, { error: "order already paid", orderId, orderStatus: "paid" });
    }
    const refusal = mockChargeRefusal(input.serialNumber, input.pinHash);
    if (refusal) throw new CitizenPayApiError(refusal.error, refusal.status, { error: refusal.error });
    order.paid = true;
    order.status = "paid";
    return { orderId, txHash: `0x${randomBytes(32).toString("hex")}`, status: "paid", settled: true, existing: false };
  }

  async chargeCardOnPlace(
    placeId: string,
    input: CardChargeOnPlaceInput,
  ): Promise<CardChargeResult> {
    this.log("chargeCardOnPlace", { placeId, serial: input.serialNumber, amountCents: input.amountCents, pin: input.pinHash !== null, key: input.idempotencyKey });
    mockSeedOpenOrders(placeId);
    // A key already used on this place continues with its order, as live.
    const existing = [...mockOpenOrders.values()].find((o) => o.placeId === placeId && o.key === input.idempotencyKey);
    if (existing?.paid) {
      return { orderId: existing.id, txHash: `0x${"ee".repeat(32)}`, status: "paid", settled: true, existing: true };
    }
    const refusal = mockChargeRefusal(input.serialNumber, input.pinHash);
    // Before the order exists: PIN, blocked, badge. Nothing is created.
    if (refusal && refusal.status !== 402) {
      throw new CitizenPayApiError(refusal.error, refusal.status, { error: refusal.error });
    }
    const order: MockOpenOrder = existing ?? {
      id: ++mockOrderIds.next,
      placeId,
      createdAt: new Date().toISOString(),
      totalCents: input.amountCents,
      status: "pending",
      description: input.description,
      terminalName: null,
      paid: false,
      key: input.idempotencyKey,
    };
    mockOpenOrders.set(order.id, order);
    if (refusal) {
      // Created, then the card could not cover it: the order stays pending
      // and the body names it with the route to retry it.
      throw new CitizenPayApiError(refusal.error, refusal.status, {
        error: refusal.error,
        orderId: order.id,
        orderStatus: "pending",
        retry: `/v2/treasury/orders/${order.id}/charge-card`,
      });
    }
    order.paid = true;
    order.status = "paid";
    return { orderId: order.id, txHash: `0x${randomBytes(32).toString("hex")}`, status: "paid", settled: true, existing: false };
  }

  async listCitizenPayCards(
    input: ListCardsInput = {},
  ): Promise<ListCardsResult> {
    this.log("listCitizenPayCards", input);
    return {
      cards: [],
      pagination: { page: 1, limit: input.limit ?? 100, total: 0, totalPages: 0 },
    };
  }

  async setCardStatus(
    serialNumber: string,
    status: "ACTIVE" | "INACTIVE" | "BLOCKED",
  ): Promise<void> {
    this.log("setCardStatus", { serialNumber, status });
    const pin = mockPinCard(serialNumber);
    if (!pin) return;
    if (pin.pinBlocked && status === "ACTIVE") {
      throw new CitizenPayApiError("card is blocked after wrong PIN entries; unblock explicitly", 409, {
        error: "card is blocked after wrong PIN entries; unblock explicitly",
      });
    }
    pin.status = status;
    // The issuer's block supersedes the PIN block, as on the api.
    if (status === "BLOCKED") pin.pinBlocked = false;
  }

  async unblockCardPin(serialNumber: string): Promise<void> {
    this.log("unblockCardPin", { serialNumber });
    const pin = mockPinCard(serialNumber);
    if (!pin) return;
    pin.pinBlocked = false;
    pin.status = "ACTIVE";
    pin.events.unshift({
      action: "unblocked",
      by: "treasury",
      byRef: this.fundId,
      placeId: null,
      terminalId: null,
      at: new Date().toISOString(),
    });
  }

  async listCardRefusals(serialNumber: string, limit = 20): Promise<CardChargeRefusal[]> {
    this.log("listCardRefusals", { serialNumber, limit });
    if (!mockPinCard(serialNumber)) return [];
    const base = Date.parse(MOCK_PIN_BLOCKED_AT);
    const refusal = (reason: string, minutesBefore: number, amountCents: number): CardChargeRefusal => ({
      placeId: MOCK_PIN_PLACE_ID,
      orderId: null,
      reason,
      amountCents,
      spentCents: null,
      limitCents: null,
      createdAt: new Date(base - minutesBefore * 60_000).toISOString(),
    });
    return [
      refusal("pin_blocked", 0, 450),
      refusal("pin_invalid", 1, 450),
      refusal("pin_invalid", 2, 450),
    ].slice(0, limit);
  }

  async setCardSource(
    serialNumber: string,
    sourceSerial: string | null,
  ): Promise<void> {
    this.log("setCardSource", { serialNumber, sourceSerial });
    if (sourceSerial === null) mockCardSources.delete(serialNumber);
    else mockCardSources.set(serialNumber, sourceSerial);
  }

  async setCardHolderName(
    serialNumber: string,
    name: string | null,
  ): Promise<void> {
    // Never log the name itself — only whether this is a set or a reset.
    this.log("setCardHolderName", { serialNumber, reset: name === null });
  }

  async setCardHolder(
    serialNumber: string,
    holderRef: string | null,
  ): Promise<void> {
    // The holder ref is a user id — fine to log; it is not personal data.
    this.log("setCardHolder", { serialNumber, holderRef });
    if (holderRef === null) mockCardHolders.delete(serialNumber);
    else mockCardHolders.set(serialNumber, holderRef);
  }

  async setCardSourceLimit(
    serialNumber: string,
    limitCents: number | null,
  ): Promise<void> {
    this.log("setCardSourceLimit", { serialNumber, limitCents });
    if (!limitCents) mockCardSourceLimits.delete(serialNumber);
    else mockCardSourceLimits.set(serialNumber, limitCents);
  }

  async getCardSourceInfo(serialNumber: string): Promise<CardSourceInfo> {
    this.log("getCardSourceInfo", { serialNumber });
    const limit = mockCardSourceLimits.get(serialNumber) ?? null;
    // A fixed €7 "spent this week" (capped at the limit) so the usage line
    // has something to show on the local bench.
    const spent = limit === null ? 0 : Math.min(limit, 700);
    return {
      sourceSerial: mockCardSources.get(serialNumber) ?? null,
      weeklyLimit: limit,
      allowance:
        limit === null
          ? null
          : {
              limit,
              spent,
              remaining: limit - spent,
              resetsAt: nextBrusselsMonday(new Date()),
            },
    };
  }

  async deleteCard(serialNumber: string): Promise<void> {
    this.log("deleteCard", { serialNumber });
  }

  async getCitizenPayCard(
    serialNumber: string,
  ): Promise<CitizenPayCardDetail | null> {
    this.log("getCitizenPayCard", { serialNumber });
    const pin = mockPinCard(serialNumber);
    if (!pin) return null;
    return {
      serialNumber,
      status: pin.status,
      owner: null,
      sourceSerial: mockCardSources.get(serialNumber) ?? null,
      pinBlockedAt: pin.pinBlocked ? MOCK_PIN_BLOCKED_AT : null,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActivity: MOCK_PIN_BLOCKED_AT,
      account: `0x${createHash("sha256").update(serialNumber.toUpperCase()).digest("hex").slice(0, 40)}`,
      pinFailedAttempts: pin.pinBlocked ? 3 : 0,
      pinBlockCount: 1,
      pinEvents: pin.events.slice(0, 3),
    };
  }

  async getTreasurySlug(): Promise<string | null> {
    this.log("getTreasurySlug", {});
    return "mock-network";
  }

  async setTreasuryEventsWebhook(webhook: { url: string; secret: string }): Promise<void> {
    // Never log the secret — only that one was set.
    this.log("setTreasuryEventsWebhook", { url: webhook.url, secretSet: webhook.secret.length > 0 });
  }

  async getTreasuryBusinessId(): Promise<string | null> {
    this.log("getTreasuryBusinessId", {});
    return "mock-business-1";
  }

  async listPayoutDrafts(
    query: { from?: string; to?: string } = {},
  ): Promise<PayoutDraft[]> {
    this.log("listPayoutDrafts", query);
    // Two connectors side by side, so dev exercises both fee shapes: the
    // grocer takes card payments (a processor withheld 10.00 at source), the
    // bakery is bank-paid (nothing withheld). Both owe the platform cut, which
    // IS in their wallet until the sweep. `net` is derived, never hand-typed —
    // that's what keeps the fixtures honest.
    return [
      draft({
        businessId: "mock-business-1",
        placeId: "mock-place-1",
        placeName: "Mock Grocer",
        orderCount: 42,
        total: "510.00",
        fees: "10.00",
        payoutFees: "12.50",
      }),
      draft({
        businessId: "mock-business-2",
        placeId: "mock-place-2",
        placeName: "Mock Bakery",
        orderCount: 7,
        total: "84.00",
        fees: "0.00",
        payoutFees: "2.10",
      }),
    ];
  }

  async getStats(
    query: { from?: string; to?: string } = {},
  ): Promise<TreasuryStats> {
    this.log("getStats", query);
    return mockTreasuryStats(query, new Date());
  }

  async previewPayoutDraft(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<PayoutDraftPreview> {
    this.log("previewPayoutDraft", args);
    return {
      ...draft({
        businessId: "mock-business-1",
        placeId: args.placeId,
        placeName: "Mock Grocer",
        orderCount: 18,
        total: "204.00",
        fees: "4.00",
        payoutFees: "5.00",
      }),
      from: args.from,
      to: args.to,
    };
  }

  async createPayout(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<CreatedPayout> {
    this.log("createPayout", args);
    // Same figures the preview above just showed the operator.
    const total = "204.00";
    const fees = "4.00";
    const payoutFees = "5.00";
    return {
      payoutId: `mock-payout-${randomBytes(4).toString("hex")}`,
      status: "pending",
      orderCount: 18,
      total,
      fees,
      payoutFees,
      net: payoutNet({ total, fees, payoutFees }),
      startDate: args.from,
      endDate: args.to,
    };
  }

  async getPayoutOrders(
    payoutId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PayoutOrdersPage> {
    this.log("getPayoutOrders", { payoutId, ...query });
    // `net` is the wallet credit (total − fees), NOT total − fees − payoutFee:
    // the platform cut was minted with the credit and only leaves at the
    // payout-level sweep. Order 44790 came through a processor (1.42 withheld
    // at source); the other two didn't, so their whole total hit the wallet.
    // `processor` mirrors that split the way CP does: named on the orders a
    // provider handled, null on the in-app ones.
    const orders: PayoutOrder[] = [
      {
        id: 44790,
        total: "28.32",
        fees: "1.42",
        payoutFee: "0.71",
        net: orderWalletCredit({ total: "28.32", fees: "1.42" }),
        due: "26.90",
        status: "paid",
        type: "web",
        processor: "viva",
        description: "Weekly grocery order",
        items: [
          { name: "Apples", quantity: 3, price: 450 },
          { name: "Bread", quantity: 1, price: 280 },
        ],
        // Settled: has a hash and a payer account.
        txHash: `0x${randomBytes(32).toString("hex")}`,
        account: `0x${randomBytes(20).toString("hex")}`,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
      {
        id: 44791,
        total: "12.00",
        fees: "0.00",
        payoutFee: "0.30",
        net: orderWalletCredit({ total: "12.00", fees: "0.00" }),
        due: "12.00",
        status: "paid",
        type: "pos",
        // Paid in-app from a card balance: no third party touched the money.
        processor: null,
        description: null,
        items: [],
        // Unsettled with a payer account → burn+mint fix branch.
        txHash: null,
        account: `0x${randomBytes(20).toString("hex")}`,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
      {
        id: 44792,
        total: "5.50",
        fees: "0.00",
        payoutFee: "0.14",
        net: orderWalletCredit({ total: "5.50", fees: "0.00" }),
        due: "5.50",
        status: "paid",
        type: "pos",
        // Bank-settled: the open-banking provider moved the money and withheld
        // nothing, hence fees 0 and no payer wallet below.
        processor: "ponto",
        description: null,
        items: [],
        // Unsettled with no payer account → mint-only fix branch.
        txHash: null,
        account: null,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
    ];
    return {
      orders,
      total: orders.length,
      limit: query.limit ?? 50,
      offset: query.offset ?? 0,
      placeAccountAddress: `0x${randomBytes(20).toString("hex")}`,
    };
  }

  async recordOrderTxHash(
    payoutId: string,
    orderId: number,
    txHash: string,
  ): Promise<void> {
    this.log("recordOrderTxHash", { payoutId, orderId, txHash });
  }

  async createPayoutOrder(
    payoutId: string,
    input: CreatePayoutOrderInput,
  ): Promise<CreatedPayoutOrder> {
    this.log("createPayoutOrder", { payoutId, ...input });
    // Normalise the operator's raw input to 2dp, the way CP echoes it back.
    const total = fromCents(toCents(input.total));
    const fees = fromCents(toCents(input.fees));
    const payoutFee = fromCents(toCents(input.payoutFee));
    // The order credits the place `total − fees`; the payout's net is what's
    // left after the platform cut comes back out at the sweep.
    const credit = orderWalletCredit({ total, fees });
    return {
      order: {
        id: parseInt(randomBytes(4).toString("hex"), 16),
        total,
        fees,
        payoutFee,
        net: credit,
        due: credit,
        status: "paid",
        type: "manual",
        // Typed in by an operator — no processor was involved.
        processor: null,
        description: input.description,
        items: [],
        // Manual orders have no on-chain settlement yet → reconcile branch.
        txHash: null,
        account: null,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
      payout: {
        payoutId,
        total,
        fees,
        payoutFees: payoutFee,
        net: payoutNet({ total, fees, payoutFees: payoutFee }),
      },
    };
  }

  async getAddableOrders(
    payoutId: string,
    query: { from: string; to: string; limit?: number; offset?: number },
  ): Promise<AddableOrdersPage> {
    this.log("getAddableOrders", { payoutId, ...query });
    // A couple of existing, unassigned orders that fell outside the payout's
    // original window. Amounts are EUR decimal strings like the live client.
    const orders: PayoutOrder[] = [
      {
        id: 45210,
        total: "18.99",
        fees: "0.95",
        payoutFee: "0.47",
        net: orderWalletCredit({ total: "18.99", fees: "0.95" }),
        due: "18.04",
        status: "paid",
        type: "web",
        processor: "stripe",
        description: "Late-arriving order",
        items: [],
        txHash: `0x${randomBytes(32).toString("hex")}`,
        account: `0x${randomBytes(20).toString("hex")}`,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
      {
        id: 45211,
        total: "7.50",
        fees: "0.38",
        payoutFee: "0.19",
        net: orderWalletCredit({ total: "7.50", fees: "0.38" }),
        due: "7.12",
        status: "paid",
        type: "pos",
        processor: "viva",
        description: null,
        items: [],
        txHash: `0x${randomBytes(32).toString("hex")}`,
        account: `0x${randomBytes(20).toString("hex")}`,
        completedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
    ];
    return {
      orders,
      summary: {
        orderCount: orders.length,
        total: "26.49",
        fees: "1.33",
        payoutFees: "0.66",
        net: payoutNet({ total: "26.49", fees: "1.33", payoutFees: "0.66" }),
      },
      total: orders.length,
      limit: query.limit ?? 50,
      offset: query.offset ?? 0,
    };
  }

  async addOrdersToPayout(
    payoutId: string,
    orderIds: number[],
  ): Promise<AddOrdersResult> {
    this.log("addOrdersToPayout", { payoutId, orderIds });
    return {
      assigned: orderIds.length,
      payout: recomputed(payoutId, "126.49", "3.33", "3.16"),
    };
  }

  async archiveOrder(
    payoutId: string,
    orderId: number,
  ): Promise<ArchivedPayout> {
    this.log("archiveOrder", { payoutId, orderId });
    return recomputed(payoutId, "100.00", "2.00", "2.50");
  }

  async getBankingStatus(): Promise<BankingStatus> {
    this.log("getBankingStatus", {});
    return {
      connected: true,
      status: "active",
      accountReference: "BE68 5390 0754 7034",
      accountName: "Mock Treasury Account",
      onboardingComplete: true,
      paymentInitiationEnabled: true,
      paymentInitiationRequested: false,
      paymentRequestsEnabled: true,
      ready: true,
    };
  }

  async getBankingBalance(): Promise<BankBalance> {
    this.log("getBankingBalance", {});
    return {
      accountId: "mock-account-1",
      reference: "BE68 5390 0754 7034",
      currency: "EUR",
      availableBalance: 12345.67,
      currentBalance: 12345.67,
    };
  }

  async getBankingTransactions(
    query: { limit?: number; cursor?: string } = {},
  ): Promise<BankTransactionsPage> {
    this.log("getBankingTransactions", query);
    if (query.cursor) return { transactions: [], nextCursor: null };
    return {
      transactions: [
        {
          id: "mock-tx-1",
          amount: -28.32,
          currency: "EUR",
          executionDate: "2026-05-27",
          valueDate: "2026-05-27",
          counterpartName: "BEES Coop",
          counterpartReference: "BE71 0961 2345 6769",
          remittanceInformation: "cp-order-44790",
          remittanceInformationType: "structured",
          description: "Merchant payout",
          createdAt: new Date().toISOString(),
        },
        {
          id: "mock-tx-2",
          amount: 500,
          currency: "EUR",
          executionDate: "2026-05-26",
          valueDate: "2026-05-26",
          counterpartName: "Jane Member",
          counterpartReference: null,
          remittanceInformation: "Top-up",
          remittanceInformationType: "unstructured",
          description: "Incoming transfer",
          createdAt: new Date().toISOString(),
        },
        {
          // Bank-transfer-paid order (no on-chain payer account). The
          // structured reference `cp-order-{orderId}` lets the Fix dialog
          // surface this as the backing transfer for mock order 44792.
          id: "mock-tx-3",
          amount: 5.5,
          currency: "EUR",
          executionDate: "2026-05-25",
          valueDate: "2026-05-25",
          counterpartName: "Marie Dupont",
          counterpartReference: null,
          remittanceInformation: "cp-order-44792",
          remittanceInformationType: "structured",
          description: "Order payment",
          createdAt: new Date().toISOString(),
        },
      ],
      nextCursor: null,
    };
  }

  async getBankTransactionPayloadPage(
    query: { limit?: number; cursor?: string } = {},
  ): Promise<BankTransactionPayloadPage> {
    this.log("getBankTransactionPayloadPage", query);
    // Reuse the same fixtures as the Bank page, adapted to the ingest shape so
    // the manual full-sync surfaces something to ingest in dev.
    const { transactions, nextCursor } = await this.getBankingTransactions(query);
    return {
      fetched: transactions.length,
      transactions: transactions.map((tx) => ({
        externalId: tx.id,
        direction: tx.amount < 0 ? "OUTGOING" : "INCOMING",
        amount: Math.abs(tx.amount).toFixed(2),
        currency: tx.currency,
        occurredAt:
          tx.executionDate ?? tx.valueDate ?? tx.createdAt ?? "2026-01-01",
        counterpartName: tx.counterpartName,
        counterpartIban: tx.counterpartReference,
        counterpartReference: null,
        remittanceInfo: tx.remittanceInformation,
        rawData: tx,
      })),
      nextCursor,
    };
  }

  async listPendingPayouts(): Promise<Payout[]> {
    this.log("listPendingPayouts", {});
    // Drop any the operator manually marked complete this session so dev
    // mirrors the real lists moving the payout pending → completed.
    return MOCK_PENDING_PAYOUTS.filter(
      (p) => !completedMockPayouts.has(p.id),
    ).map((p) => mockPayout(p.id, p.status, p.amount));
  }

  async listCompletedPayouts(): Promise<Payout[]> {
    this.log("listCompletedPayouts", {});
    const manuallyCompleted = MOCK_PENDING_PAYOUTS.filter((p) =>
      completedMockPayouts.has(p.id),
    ).map((p) => mockPayout(p.id, "complete", p.amount));
    return [
      ...manuallyCompleted,
      {
        ...mockPayout("mock-payout-0", "complete", "320.00"),
        burnTxHashes: [`0x${randomBytes(32).toString("hex")}`],
      },
    ];
  }

  async getPayout(payoutId: string): Promise<Payout> {
    this.log("getPayout", { payoutId });
    const base = this.mockPayoutDetail(payoutId);
    return {
      ...base,
      burnTxHashes: mockBurnHashes.get(payoutId) ?? base.burnTxHashes,
      burnClaim: mockBurnClaim(payoutId),
      burned: mockLegacyBurnRules ? undefined : mockIsBurned(payoutId),
    };
  }

  private mockPayoutDetail(payoutId: string): Payout {
    if (completedMockPayouts.has(payoutId)) {
      return mockPayout(payoutId, "complete", "150.00");
    }
    const fixture = MOCK_PENDING_PAYOUTS.find((p) => p.id === payoutId);
    if (fixture) return mockPayout(fixture.id, fixture.status, fixture.amount);
    if (payoutId === "mock-payout-0") {
      return {
        ...mockPayout("mock-payout-0", "complete", "320.00"),
        burnTxHashes: [`0x${randomBytes(32).toString("hex")}`],
      };
    }
    // Unknown id — synthesize a plausible pending payout so the detail page
    // still renders in dev.
    return mockPayout(payoutId, "pending", "150.00");
  }

  // Echoes the merged window the way CP does: an omitted field keeps the
  // payout's stored value. No totals in the reply — moving the dates never
  // moves money (the orders stay linked by id, not by date).
  async updatePayoutPeriod(
    payoutId: string,
    input: { startDate?: string; endDate?: string },
  ): Promise<PayoutPeriod> {
    this.log("updatePayoutPeriod", { payoutId, ...input });
    const base = await this.getPayout(payoutId);
    return {
      payoutId,
      startDate: input.startDate ?? base.startDate,
      endDate: input.endDate ?? base.endDate,
    };
  }

  async setManualDeduction(
    payoutId: string,
    input: SetManualDeductionInput,
  ): Promise<PayoutDeduction> {
    this.log("setManualDeduction", { payoutId, ...input });
    const base = await this.getPayout(payoutId);
    return mockDeduction(base, fromCents(toCents(input.amount)), input.comment);
  }

  async clearManualDeduction(payoutId: string): Promise<PayoutDeduction> {
    this.log("clearManualDeduction", { payoutId });
    return mockDeduction(await this.getPayout(payoutId), "0.00", null);
  }

  async getPayoutStatus(
    payoutId: string,
    opts: { redirectUrl?: string; psuIp?: string } = {},
  ): Promise<PayoutStatusDetail> {
    // Never log the user's IP: only the redirect URL goes in.
    this.log("getPayoutStatus", { payoutId, redirectUrl: opts.redirectUrl });
    const base = {
      feeTransferPending: false,
      feeTransferTxHash: null,
      burnClaim: mockBurnClaim(payoutId),
      burned: mockLegacyBurnRules ? undefined : mockIsBurned(payoutId),
    };
    // A manual "mark complete" wins over the fixture's lifecycle stage, then
    // a burn reported this session.
    if (completedMockPayouts.has(payoutId)) {
      return { status: "complete", signingUrl: null, ...base };
    }
    if (mockBurnHashes.has(payoutId)) {
      return { status: "burnt", signingUrl: null, ...base };
    }
    // Map the mock payouts so dev sees each lifecycle stage (and the signing
    // QR for the payment-pending one).
    if (payoutId === "mock-payout-2") {
      return {
        status: "payment-pending",
        signingUrl: "https://myponto.com/sign/mock-payout-2",
        ...base,
      };
    }
    if (payoutId === "mock-payout-0") {
      return { status: "complete", signingUrl: null, ...base };
    }
    return { status: "pending", signingUrl: null, ...base };
  }

  async createPayoutPayment(
    payoutId: string,
    args: { redirectUrl?: string; psuIp?: string } = {},
  ): Promise<CreatePayoutPaymentResult> {
    // Never log the user's IP: only the redirect URL goes in.
    this.log("createPayoutPayment", { payoutId, redirectUrl: args.redirectUrl });
    const paymentId = randomBytes(8).toString("hex");
    return {
      alreadyCreated: false,
      paymentId,
      signingUrl: `https://my.citizenpay.xyz/sign/${paymentId}`,
    };
  }

  async burnPayout(
    payoutId: string,
    txHash: string,
    destination?: string,
    claimId?: string,
  ): Promise<PayoutBurnReport> {
    this.log("burnPayout", { payoutId, txHash, destination, claimId });
    // As live: a completed payout takes a report only while no burn is
    // recorded (or the same hash again); an older api takes none at all.
    if (completedMockPayouts.has(payoutId)) {
      const recorded = mockBurnHashes.get(payoutId) ?? [];
      const same = recorded.some((h) => h.toLowerCase() === txHash.toLowerCase());
      if (mockLegacyBurnRules || (recorded.length > 0 && !same)) {
        throw new CitizenPayApiError("payout is already complete", 409, {
          error: "payout is already complete",
        });
      }
    }
    // Recording the burn closes whatever claim was in flight and marks the
    // payout burnt, as CP does. Same hash again is idempotent; a different
    // one is appended and flagged as a double burn.
    mockBurnClaims.delete(payoutId);
    const hashes = mockBurnHashes.get(payoutId) ?? [];
    const known = hashes.some((h) => h.toLowerCase() === txHash.toLowerCase());
    const duplicateBurn = hashes.length > 0 && !known;
    if (!known) mockBurnHashes.set(payoutId, [...hashes, txHash]);
    // Mock: the sweep "succeeds" inline when a destination is supplied.
    return {
      feeAmount: null,
      feeTransferTxHash: destination
        ? `0x${randomBytes(32).toString("hex")}`
        : null,
      feeTransferPending: false,
      feeTransferError: null,
      duplicateBurn,
    };
  }

  // Mirrors CP's claim rules closely enough for dev: one claim per payout,
  // 409s shaped like the real ones so the burn flow's error paths render.
  async claimPayoutBurn(payoutId: string): Promise<PayoutBurnClaimed> {
    this.log("claimPayoutBurn", { payoutId });
    const refuse = (error: string): never => {
      throw new CitizenPayApiError(error, 409, { error });
    };
    const { status } = await this.getPayoutStatus(payoutId);
    // An older api answers "already complete" on any complete payout first.
    if (mockLegacyBurnRules && status === "complete") {
      refuse("payout is already complete");
    }
    if (mockIsBurned(payoutId)) refuse("payout is already burnt");
    const existing = mockBurnClaims.get(payoutId);
    if (existing) {
      throw new CitizenPayApiError("burn already in progress", 409, {
        error: "burn already in progress",
        claimedAt: existing.claimedAt,
        source: "external",
      });
    }
    // Live accepts a claim while the stored status is pending, which covers
    // the live `payment-pending` (a payment exists, not yet accepted), or
    // complete with no burn recorded.
    if (status !== "pending" && status !== "payment-pending" && status !== "complete") {
      refuse("payout is not pending");
    }
    const claim = {
      claimId: randomBytes(16).toString("hex"),
      claimedAt: new Date().toISOString(),
    };
    mockBurnClaims.set(payoutId, claim);
    return claim;
  }

  async releasePayoutBurn(
    payoutId: string,
    args: { claimId?: string; force?: boolean },
  ): Promise<void> {
    this.log("releasePayoutBurn", { payoutId, ...args });
    const existing = mockBurnClaims.get(payoutId);
    if (!existing) return;
    if (args.claimId && existing.claimId !== args.claimId) {
      throw new CitizenPayApiError("burn claim does not match", 409, {
        error: "burn claim does not match",
      });
    }
    if (args.force) {
      const releasableAt =
        Date.parse(existing.claimedAt) + FORCED_RELEASE_MIN_AGE_MS;
      if (Date.now() < releasableAt) {
        throw new CitizenPayApiError("burn claim is too recent", 409, {
          error: "burn claim is too recent",
          claimedAt: existing.claimedAt,
          releasableAt: new Date(releasableAt).toISOString(),
        });
      }
    }
    mockBurnClaims.delete(payoutId);
  }

  async feeTransfer(
    payoutId: string,
    destination: string,
  ): Promise<FeeTransferResult> {
    this.log("feeTransfer", { payoutId, destination });
    // As live: the sweep needs a recorded burn.
    if ((await this.getPayout(payoutId)).burnTxHashes.length === 0) {
      throw new CitizenPayApiError("payout has not been burned", 409, {
        error: "payout has not been burned",
      });
    }
    return {
      feeAmount: null,
      feeTransferTxHash: `0x${randomBytes(32).toString("hex")}`,
      alreadyTransferred: false,
    };
  }

  async completePayout(payoutId: string): Promise<void> {
    this.log("completePayout", { payoutId });
    completedMockPayouts.add(payoutId);
  }

  async setPayoutFeeConfig(config: PayoutFeeConfig): Promise<PayoutFeeConfigEcho> {
    this.log("setPayoutFeeConfig", {
      percent: config.percent,
      collectionFrequency: config.collectionFrequency,
      fixedFeeCents: config.fixedFeeCents,
    });
    // The mock is an up-to-date api: it stores and echoes the fixed fee.
    return { fixedFeeCents: config.fixedFeeCents };
  }

  async listFeeWaivers(): Promise<FeeWaiver[]> {
    this.log("listFeeWaivers", { fundId: this.fundId });
    return [...(mockFeeWaivers.get(this.fundId)?.values() ?? [])];
  }

  async addFeeWaiver(businessId: string): Promise<void> {
    this.log("addFeeWaiver", { fundId: this.fundId, businessId });
    let waivers = mockFeeWaivers.get(this.fundId);
    if (!waivers) {
      waivers = new Map();
      mockFeeWaivers.set(this.fundId, waivers);
    }
    // Idempotent like the api: a second PUT keeps the first row.
    if (!waivers.has(businessId)) {
      waivers.set(businessId, {
        businessId,
        // The mock has no business directory; La Caisse shows its own
        // merchant names next to it anyway.
        businessName: "",
        createdAt: new Date().toISOString(),
      });
    }
  }

  async removeFeeWaiver(businessId: string): Promise<void> {
    this.log("removeFeeWaiver", { fundId: this.fundId, businessId });
    mockFeeWaivers.get(this.fundId)?.delete(businessId);
  }

  async setTreasuryTopUpUrl(url: string | null): Promise<void> {
    this.log("setTreasuryTopUpUrl", { fundId: this.fundId, url });
    mockTreasuryTopUpUrls.set(this.fundId, url);
  }

  async getTreasuryTopUpUrl(): Promise<string | null> {
    this.log("getTreasuryTopUpUrl", { fundId: this.fundId });
    return mockTreasuryTopUpUrls.get(this.fundId) ?? null;
  }

  async setTreasuryKind(kind: TreasuryKind): Promise<void> {
    this.log("setTreasuryKind", { fundId: this.fundId, kind });
    mockTreasuryKinds.set(this.fundId, kind);
  }

  // The mock is an up-to-date api (#277 + #278): it stores the payment
  // settings per fund and echoes them, the cap's default being EUR 50.
  async getTreasuryPaymentSettings(): Promise<TreasuryPaymentSettings> {
    this.log("getTreasuryPaymentSettings", { fundId: this.fundId });
    return mockPaymentSettingsView(this.fundId);
  }

  async setTreasuryPaymentSettings(
    update: TreasuryPaymentSettingsUpdate,
  ): Promise<TreasuryPaymentSettings> {
    this.log("setTreasuryPaymentSettings", { fundId: this.fundId, ...update });
    const current = mockPaymentSettings.get(this.fundId) ?? {};
    mockPaymentSettings.set(this.fundId, {
      ...current,
      ...(update.feeAccountAddress !== undefined && {
        feeAccountAddress: update.feeAccountAddress,
      }),
      ...(update.payoutFeePercentageBps !== undefined && {
        payoutFeePercentageBps: update.payoutFeePercentageBps,
      }),
      ...(update.earlyPaidMaxCents !== undefined && {
        earlyPaidMaxCents: update.earlyPaidMaxCents,
      }),
    });
    return mockPaymentSettingsView(this.fundId);
  }

  async listBanks(query: { country: string }): Promise<CitizenPayBank[]> {
    this.log("listBanks", query);
    return MOCK_BANKS.filter((b) => b.country === query.country);
  }

  topUpSignUrl(input: TopUpSignUrlInput): string {
    // Never log the payer IBAN.
    this.log("topUpSignUrl", { ...input, iban: input.iban ? "[redacted]" : undefined });
    const id = 100_000 + mockPaymentRequests.size + 1;
    mockPaymentRequests.set(id, {
      paymentRequestId: id,
      treasuryId: input.treasuryId,
      status: "signed",
      amountCents: input.amountCents,
      account: input.accountAddress,
      orderId: null,
    });
    const url = new URL(input.redirectUri);
    url.searchParams.set("paymentRequestId", String(id));
    return url.toString();
  }

  async getPaymentRequest(
    treasuryId: string,
    paymentRequestId: number,
  ): Promise<PaymentRequestState | null> {
    this.log("getPaymentRequest", { treasuryId, paymentRequestId });
    return mockPaymentRequests.get(paymentRequestId) ?? null;
  }

  async listTopUpOrders(state: TopUpOrderState): Promise<TopUpOrder[]> {
    this.log("listTopUpOrders", { state });
    return [...mockTopUpOrders.values()]
      .filter((r) => r.state === state)
      .map((r) => ({
        ...r.order,
        state,
        claimedAt: liveClaim(r) ? r.claim!.claimedAt : null,
      }));
  }

  async claimTopUpOrder(orderId: number): Promise<TopUpOrderClaim> {
    this.log("claimTopUpOrder", { orderId });
    const row = mockTopUpOrders.get(orderId);
    if (!row) throw new CitizenPayApiError("topup not found", 404, { error: "topup not found" });
    if (row.state === "credited") refuseTopUp("already credited");
    if (row.state !== "pending" && row.state !== "reversal_pending") refuseTopUp("not pending");
    if (liveClaim(row)) {
      throw new CitizenPayApiError("claim in progress", 409, {
        error: "claim in progress",
        claimedAt: row.claim!.claimedAt.toISOString(),
      });
    }
    const now = new Date();
    row.claim = {
      claimId: randomBytes(16).toString("hex"),
      claimedAt: now,
      expiresAt: new Date(now.getTime() + MOCK_TOPUP_CLAIM_TTL_MS),
    };
    return { claimId: row.claim.claimId, expiresAt: row.claim.expiresAt };
  }

  async creditTopUpOrder(orderId: number, report: TopUpOrderReport): Promise<void> {
    this.log("creditTopUpOrder", { orderId, ...report });
    const row = mockTopUpOrders.get(orderId);
    if (!row) throw new CitizenPayApiError("topup not found", 404, { error: "topup not found" });
    if (row.state === "credited") refuseTopUp("already credited");
    if (row.state !== "pending") refuseTopUp("not pending");
    if (!liveClaim(row) || row.claim!.claimId !== report.claimId) refuseTopUp("claim does not match");
    row.state = "credited";
    row.txHash = report.txHash;
    row.claim = null;
  }

  async reverseTopUpOrder(orderId: number, report: TopUpOrderReport): Promise<void> {
    this.log("reverseTopUpOrder", { orderId, ...report });
    const row = mockTopUpOrders.get(orderId);
    if (!row) throw new CitizenPayApiError("topup not found", 404, { error: "topup not found" });
    if (row.state !== "reversal_pending") refuseTopUp("not pending");
    if (!liveClaim(row) || row.claim!.claimId !== report.claimId) refuseTopUp("claim does not match");
    row.state = "reversed";
    row.txHash = report.txHash;
    row.claim = null;
  }
}

// Mock terminal top-ups (top-up by payment). Nothing seeds them in dev — the
// pos flow lives on Citizen Pay's side — so the cron finds an empty list unless
// a test (or a dev script) calls seedMockTopUpOrder. State mirrors CP's order
// columns: pending → credited → reversal_pending → reversed, plus the
// 10-minute claim that gates every transition. Kept on globalThis like the
// other mock state.
export const MOCK_TOPUP_CLAIM_TTL_MS = 10 * 60 * 1000;

type MockTopUpState = TopUpOrderState | "credited" | "reversed";
type MockTopUpRow = {
  order: Omit<TopUpOrder, "state" | "claimedAt">;
  state: MockTopUpState;
  claim: { claimId: string; claimedAt: Date; expiresAt: Date } | null;
  txHash: string | null;
};
const mockTopUpOrders: Map<number, MockTopUpRow> = ((
  globalThis as { __cpMockTopUpOrders?: Map<number, MockTopUpRow> }
).__cpMockTopUpOrders ??= new Map());

function liveClaim(row: MockTopUpRow): boolean {
  return !!row.claim && row.claim.expiresAt.getTime() > Date.now();
}

function refuseTopUp(error: string): never {
  throw new CitizenPayApiError(error, 409, { error });
}

/** Dev / test seam: register a settled terminal top-up the mock will list. */
export function seedMockTopUpOrder(input: {
  orderId: number;
  // A card (serial) or an account top-up (account; serial "").
  serial?: string;
  account?: string | null;
  cardAddress: string;
  amountCents: number;
  token?: string;
  placeId?: string | null;
  placeName?: string | null;
  paidAt?: Date | null;
  state?: MockTopUpState;
}): void {
  mockTopUpOrders.set(input.orderId, {
    order: {
      orderId: input.orderId,
      serial: input.serial ?? "",
      account: input.account ?? null,
      cardAddress: input.cardAddress,
      amountCents: input.amountCents,
      token: input.token ?? "0xmock-token",
      placeId: input.placeId ?? null,
      placeName: input.placeName ?? null,
      paidAt: input.paidAt ?? new Date(),
    },
    state: input.state ?? "pending",
    claim: null,
    txHash: null,
  });
}

/** Test seam: the mock's view of one order (state, live claim, reported hash). */
export function getMockTopUpOrder(
  orderId: number,
): { state: MockTopUpState; claimed: boolean; txHash: string | null } | null {
  const row = mockTopUpOrders.get(orderId);
  if (!row) return null;
  return { state: row.state, claimed: liveClaim(row), txHash: row.txHash };
}

// Top-up URLs pushed per fund this session (same process lifetime as the other
// mock state). Read back with getMockTreasuryTopUpUrl in tests.
const mockTreasuryTopUpUrls = new Map<string, string | null>();

// Fixed-fee waivers per fund (fundId → businessId → waiver), same process
// lifetime as the other mock state.
const mockFeeWaivers = new Map<string, Map<string, FeeWaiver>>();

/**
 * The last top-up URL the mock client recorded for a fund: `undefined` when
 * nothing was pushed, `null` when it was cleared. Test/dev helper only — the
 * live client has no local state.
 */
export function getMockTreasuryTopUpUrl(
  fundId: string,
): string | null | undefined {
  return mockTreasuryTopUpUrls.get(fundId);
}

// Treasury kinds pushed per fund this session (services/citizenpay/
// sync-fund-kind.ts). Read back with getMockTreasuryKind in tests.
const mockTreasuryKinds = new Map<string, TreasuryKind>();

// Payment settings per fund (fundId → stored values), same process lifetime.
const mockPaymentSettings = new Map<string, TreasuryPaymentSettingsUpdate>();
const MOCK_EARLY_PAID_DEFAULT_CENTS = 5000;

function mockPaymentSettingsView(fundId: string): TreasuryPaymentSettings {
  const s = mockPaymentSettings.get(fundId) ?? {};
  const cap = s.earlyPaidMaxCents ?? null;
  return {
    feeAccountAddress: s.feeAccountAddress ?? null,
    payoutFeePercentageBps: s.payoutFeePercentageBps ?? 0,
    earlyPaidMaxCents: cap,
    earlyPaidMaxCentsEffective: cap ?? MOCK_EARLY_PAID_DEFAULT_CENTS,
  };
}

/**
 * The last kind the mock client recorded for a fund: `undefined` when nothing
 * was pushed. Test/dev helper only — the live client has no local state.
 */
export function getMockTreasuryKind(fundId: string): TreasuryKind | undefined {
  return mockTreasuryKinds.get(fundId);
}

// The pending fixtures, lifted to module scope so `completePayout` can move one
// to the completed list. `completedMockPayouts` persists across requests within
// the dev server process (the factory builds a fresh client per call) and
// resets on restart — good enough for dev.
const MOCK_PENDING_PAYOUTS: {
  id: string;
  status: PayoutStatus;
  amount: string;
}[] = [
  { id: "mock-payout-1", status: "pending", amount: "150.00" },
  { id: "mock-payout-2", status: "payment-pending", amount: "42.50" },
];
const completedMockPayouts = new Set<string>();

// Burn claims taken and burns reported this session (same lifetime as
// completedMockPayouts). A forced release waits out the same 10 minutes CP
// enforces.
const mockBurnClaims = new Map<string, PayoutBurnClaimed>();
const mockBurnHashes = new Map<string, string[]>();

// The mock behaves as an api with citizenpay/api#275 (reports `burned`;
// a complete payout with no burn takes the claim, the report and the sweep and
// stays complete). `setMockLegacyBurnRules(true)` turns it back into an api
// predating it: no `burned`, and "payout is already complete" on any claim or
// report on a complete payout. Tests only; same lifetime as the maps above.
let mockLegacyBurnRules = false;
export function setMockLegacyBurnRules(on: boolean): void {
  mockLegacyBurnRules = on;
}

// Is a burn recorded on a mock payout: one reported this session, or the
// burned fixture.
function mockIsBurned(payoutId: string): boolean {
  return mockBurnHashes.has(payoutId) || payoutId === "mock-payout-0";
}

function mockBurnClaim(payoutId: string): PayoutBurnClaim | null {
  const claim = mockBurnClaims.get(payoutId);
  return claim
    ? { claimId: claim.claimId, claimedAt: claim.claimedAt, source: "external" }
    : null;
}

// Card → source-card assignments made this session, so the card detail page
// round-trips set/fetch in dev. Module-level: the factory hands out a fresh
// MockCitizenPayClient per call.
const mockCardSources = new Map<string, string>();
// Card → weekly source cap (cents), same lifetime as mockCardSources.
const mockCardSourceLimits = new Map<string, number>();
// Serial → holder ref (La Caisse user id) the mock treasury considers
// attached. Lets the local bench observe PUT/DELETE holder calls.
export const mockCardHolders: Map<string, string> = ((
  globalThis as { __cpMockCardHolders?: Map<string, string> }
).__cpMockCardHolders ??= new Map());

// Next Monday 00:00 Europe/Brussels — where CP's weekly source cap resets.
function nextBrusselsMonday(now: Date): Date {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Brussels",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  });
  const part = (d: Date, type: Intl.DateTimeFormatPartTypes) =>
    fmt.formatToParts(d).find((p) => p.type === type)?.value ?? "";
  const dow = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(
    part(now, "weekday"),
  );
  const midnightUtc = Date.UTC(
    Number(part(now, "year")),
    Number(part(now, "month")) - 1,
    Number(part(now, "day")) + (7 - dow),
  );
  // Brussels is UTC+1 (CET) or UTC+2 (CEST): pick the offset that lands on 00h.
  const cet = new Date(midnightUtc - 3_600_000);
  return part(cet, "hour") === "0" || part(cet, "hour") === "00"
    ? cet
    : new Date(midnightUtc - 7_200_000);
}

// Every mock money fixture derives `net` from its parts rather than carrying a
// fourth hand-typed number, so dev mode can't drift from
// `net = total − fees − payoutFees` the way a stale literal would.

// A draft row, with `net` derived from the split.
function draft(d: {
  businessId: string;
  placeId: string;
  placeName: string;
  orderCount: number;
  total: string;
  fees: string;
  payoutFees: string;
}): PayoutDraft {
  return {
    ...d,
    placeImage: null,
    net: payoutNet({ total: d.total, fees: d.fees, payoutFees: d.payoutFees }),
  };
}

// The totals block the contents-changing endpoints echo back.
function recomputed(
  payoutId: string,
  total: string,
  fees: string,
  payoutFees: string,
): ArchivedPayout {
  return {
    payoutId,
    total,
    fees,
    payoutFees,
    net: payoutNet({ total, fees, payoutFees }),
  };
}

// ---- Statistics fixture --------------------------------------------------
// Six months of sales ending at the current UTC month, one refund in the
// middle. Each month is split across the same places as the drafts fixture
// (plus a third) at a fixed share, so the statistics page can join them to
// local merchants. Everything is integer cents until the very end and every
// total is summed from the buckets below it — never hand-typed — so the
// months, the places and the grand total always agree.

type CentsBucket = {
  count: number;
  refundCount: number;
  total: number;
  fees: number;
  payoutFees: number;
};

// Oldest first; the last row is the current month.
const MOCK_STATS_MONTHS: CentsBucket[] = [
  { count: 38, refundCount: 0, total: 41_250, fees: 620, payoutFees: 1_030 },
  { count: 44, refundCount: 0, total: 47_800, fees: 710, payoutFees: 1_195 },
  { count: 51, refundCount: 0, total: 55_340, fees: 830, payoutFees: 1_385 },
  // One refunded sale (−24.50) nets out of this month's total.
  { count: 47, refundCount: 1, total: 49_660, fees: 745, payoutFees: 1_240 },
  { count: 56, refundCount: 0, total: 61_120, fees: 915, payoutFees: 1_530 },
  { count: 19, refundCount: 0, total: 20_480, fees: 305, payoutFees: 510 },
];

const MOCK_STATS_PLACES: {
  placeId: string;
  placeName: string;
  businessId: string;
  share: number; // percent of every month; shares sum to 100
}[] = [
  { placeId: "mock-place-1", placeName: "Mock Grocer", businessId: "mock-business-1", share: 50 },
  { placeId: "mock-place-2", placeName: "Mock Bakery", businessId: "mock-business-2", share: 30 },
  { placeId: "mock-place-3", placeName: "Mock Café", businessId: "mock-business-3", share: 20 },
];

const CENTS_FIELDS = ["count", "refundCount", "total", "fees", "payoutFees"] as const;

function emptyCents(): CentsBucket {
  return { count: 0, refundCount: 0, total: 0, fees: 0, payoutFees: 0 };
}

function addCents(a: CentsBucket, b: CentsBucket): CentsBucket {
  const out = emptyCents();
  for (const k of CENTS_FIELDS) out[k] = a[k] + b[k];
  return out;
}

// Split one month across the places: each place takes its rounded-down
// share, the last place takes the remainder so the parts add back exactly.
function splitCents(month: CentsBucket): CentsBucket[] {
  const parts = MOCK_STATS_PLACES.map(() => emptyCents());
  for (const k of CENTS_FIELDS) {
    let left = month[k];
    MOCK_STATS_PLACES.forEach((p, i) => {
      const last = i === MOCK_STATS_PLACES.length - 1;
      const v = last ? left : Math.floor((month[k] * p.share) / 100);
      parts[i][k] = v;
      left -= v;
    });
  }
  return parts;
}

function statsBucket(c: CentsBucket): OrderStatsBucket {
  return {
    count: c.count,
    refundCount: c.refundCount,
    total: fromCents(c.total),
    fees: fromCents(c.fees),
    payoutFees: fromCents(c.payoutFees),
    net: fromCents(c.total - c.fees - c.payoutFees),
  };
}

function mockTreasuryStats(
  query: { from?: string; to?: string },
  now: Date,
): TreasuryStats {
  const from = query.from ? new Date(query.from).getTime() : -Infinity;
  const to = query.to ? new Date(query.to).getTime() : Infinity;
  const n = MOCK_STATS_MONTHS.length;
  // Keep a month when it overlaps [from, to) at all, so a window inside one
  // month — or a local-midnight window from a TZ west of UTC, which starts a
  // few hours after the 1st — still shows that month. The fixture has no
  // per-day detail, so an overlapping month counts in full.
  const months = MOCK_STATS_MONTHS.map((cents, i) => {
    const offset = now.getUTCMonth() - (n - 1 - i);
    const start = new Date(Date.UTC(now.getUTCFullYear(), offset, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), offset + 1, 1));
    return { start, end, cents };
  }).filter(({ start, end }) => start.getTime() < to && end.getTime() > from);

  const placeCents = MOCK_STATS_PLACES.map(() => emptyCents());
  let orders = emptyCents();
  for (const { cents } of months) {
    orders = addCents(orders, cents);
    splitCents(cents).forEach((part, i) => {
      placeCents[i] = addCents(placeCents[i], part);
    });
  }

  return {
    from: query.from ?? null,
    to: query.to ?? null,
    orders: statsBucket(orders),
    months: months.map(({ start, cents }) => ({
      ...statsBucket(cents),
      month: start.toISOString().slice(0, 7),
    })),
    // Like the api: places with no orders in the window are absent, the rest
    // by total desc.
    places: MOCK_STATS_PLACES.map((p, i) => ({ p, cents: placeCents[i] }))
      .filter(({ cents }) => cents.count + cents.refundCount > 0)
      .sort((a, b) => b.cents.total - a.cents.total)
      .map(({ p, cents }) => ({
        ...statsBucket(cents),
        placeId: p.placeId,
        placeName: p.placeName,
        placeImage: null,
        businessId: p.businessId,
      })),
  };
}

// Recomputed money after a deduction change — net drops by the deduction on
// top of both fee figures.
function mockDeduction(
  base: Payout,
  amount: string,
  comment: string | null,
): PayoutDeduction {
  return {
    payoutId: base.id,
    total: base.totalAmount,
    fees: base.totalFees,
    payoutFees: base.totalPayoutFees,
    manualDeduction: amount,
    manualDeductionComment: comment,
    net: payoutNet({
      total: base.totalAmount,
      fees: base.totalFees,
      payoutFees: base.totalPayoutFees,
      manualDeduction: amount,
    }),
  };
}

// Plausible dev payout. The place id is arbitrary — the mock `listPlaces`
// returns no places, so the settlement view falls back to showing the raw
// place id when it can't resolve a local Merchant. `amount` is the GROSS
// total; the fees below are what the fee split takes off it, so the header
// stats and the place-balance check have something non-zero to render.
function mockPayout(id: string, status: PayoutStatus, amount: string): Payout {
  const end = new Date();
  const start = new Date(end.getTime() - 14 * 24 * 60 * 60 * 1000);
  // A processor withheld 1% at source; the platform charges 2.5% at payout.
  const totalFees = suggestPayoutFee(amount, "1");
  const totalPayoutFees = suggestPayoutFee(amount, "2.5");
  return {
    id,
    businessId: "mock-business-1",
    placeId: "mock-place-1",
    businessName: "Mock Grocer",
    placeName: "Mock Grocer",
    placeImage: null,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    totalAmount: amount,
    totalFees,
    totalPayoutFees,
    manualDeduction: "0.00",
    manualDeductionComment: null,
    net: payoutNet({
      total: amount,
      fees: totalFees,
      payoutFees: totalPayoutFees,
    }),
    status,
    burnTxHashes: [],
    feeTransferPending: false,
    feeTransferTxHash: null,
    burnClaim: null,
    pontoPaymentId: null,
    pontoPaymentStatus: null,
    emailRecipient: null,
    emailSentAt: null,
    createdAt: start.toISOString(),
    updatedAt: end.toISOString(),
  };
}

// =============================================================================
// Factory
// =============================================================================

let warnedNoBaseUrl = false;

/**
 * Returns a CitizenPay client scoped to the given fund.
 *
 * Mode is decided by `CITIZENPAY_API_BASE_URL`:
 *   - **Unset**  → dev mode: an in-process mock that logs every call and
 *                  returns plausible data. Fund creds are ignored.
 *   - **Set**    → live mode: the fund **must** have both
 *                  `citizenPayApiKeyId` and `citizenPayApiKeyEnc` populated.
 *                  Missing creds throws — there's no silent fallback to the
 *                  mock once we're in live mode.
 *
 * The encrypted secret is decrypted with `CITIZENPAY_CRED_KEY` via
 * `services/citizenpay/crypto.ts`. Decrypt failures are fatal.
 *
 * No caching: clients are cheap to construct, and each call already has a
 * fund in scope.
 */
export function getCitizenPayClient(fund: FundCredentials): CitizenPayClient {
  const baseUrl = process.env.CITIZENPAY_API_BASE_URL;
  if (!baseUrl) {
    if (!warnedNoBaseUrl) {
      console.log(
        "[citizenpay] CITIZENPAY_API_BASE_URL not set — using mock client for all funds",
      );
      warnedNoBaseUrl = true;
    }
    return new MockCitizenPayClient(fund.id);
  }

  if (!fund.citizenPayApiKeyId || !fund.citizenPayApiKeyEnc) {
    throw new Error(
      `[citizenpay] fund ${fund.id} is missing API credentials — set citizenPayApiKeyId + citizenPayApiKeyEnc (see scripts/encrypt-cp-secret.mjs)`,
    );
  }

  const apiKey = decryptSecret(fund.citizenPayApiKeyEnc);
  return new LiveCitizenPayClient(
    {
      baseUrl,
      apiKeyId: fund.citizenPayApiKeyId,
      apiKey,
    },
    fund.id,
  );
}
