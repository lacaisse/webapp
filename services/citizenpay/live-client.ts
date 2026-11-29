// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { Prisma } from "@/services/db/generated/client";
import { prisma } from "@/services/db/prisma";

import {
  banking as apiBanking,
  banks as apiBanks,
  businesses as apiBusinesses,
  cards as apiCards,
  feeWaivers as apiFeeWaivers,
  PAYMENT_SETTINGS_TIMEOUT_MS,
  fixedFeeCentsFromWire,
  invites as apiInvites,
  payments as apiPayments,
  orders as apiOrders,
  payouts as apiPayouts,
  places as apiPlaces,
  profiles as apiProfiles,
  topups as apiTopups,
  treasury as apiTreasury,
  PROFILES_BATCH_MAX,
  TOP_UP_URL_TIMEOUT_MS,
  type CitizenPayApiCredentials,
  CitizenPayApiError,
  type InviteWire,
  type PaginatedCards,
  type CardChargeRefusalWire,
  type CardPinEventWire,
  type ManualDeductionWire,
  type PayoutDraftWire,
  type PayoutBurnClaimWire,
  type PayoutDetailWire,
  type PayoutListPageWire,
  type PayoutListWire,
  type PayoutOrderWire,
  type RecomputedPayoutWire,
  type BankTransactionWire,
  type CardAllowanceWire,
  type CardChargeResultWire,
  type FeeCollectionFrequencyWire,
  type FeeWaiverListWire,
  type TreasuryPaymentSettingsWire,
  type OpenOrderWire,
  type TopUpOrderWire,
  type OrderStatsBucketWire,
} from "./api";
import type { CitizenPayClient } from "./client-interface";
import type {
  AddableOrdersPage,
  AddOrdersResult,
  ArchivedPayout,
  BankBalance,
  BankingStatus,
  BankTransactionPayload,
  BankTransactionPayloadPage,
  BankTransactionsPage,
  CardChargeCardInput,
  CardChargeOnPlaceInput,
  CardChargeRefusal,
  CardChargeResult,
  CardOperationInput,
  CardOperationResult,
  CardStatus,
  CitizenPayBank,
  CardAllowance,
  CardPinEvent,
  CardSourceInfo,
  CitizenPayCard,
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

// Adapts the OpenAPI-shaped low-level api.ts to the high-level interface the
// rest of the app already uses (registerCard, blockCard, submitMint, …).
//
// Conversions:
//   - Decimal "1.50" EUR  ↔  integer cents (150)
//   - 'active'/'inactive'/'blocked'  ↔  'ACTIVE'/'INACTIVE'/'BLOCKED'
//   - submitMint takes a wallet address; the real API takes a card serial.
//     We look up the serial via Prisma (Card.account is @unique).
//
// Gaps vs. the OpenAPI spec (intentional — see AGENTS.md "Framework gotchas
// → CitizenPay"):
//   - `getOperationStatus`: top-up/charge/withdraw are synchronous in the
//     v2 API. We return CONFIRMED for any txHash the polling cron passes in.
//   - `listBankTransactions` (bank-sync cron) is served by the same
//     `/v2/treasury/banking/transactions` feed the Bank page reads. It's
//     cursor-paginated newest-first, so we page backwards until we cross the
//     `since` watermark (or exhaust history on the initial full load) and
//     adapt the wire shape (signed amount → direction + magnitude) to the
//     ingest payload.

function toCents(decimal: string | Prisma.Decimal): number {
  const d = decimal instanceof Prisma.Decimal ? decimal : new Prisma.Decimal(decimal);
  // Round to 2dp first to avoid floating-point hex from a previously-stored
  // value like "1.234999..." sneaking through.
  return d.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}

function centsToDecimal(cents: number | null | undefined): string {
  // Live payout rows occasionally omit a numeric field (e.g. total_fees /
  // manual_deduction on older completed payouts, or `payoutFees` on any payout
  // that predates the fee split). Treat anything non-finite as 0 rather than
  // throwing a DecimalError mid-render — this IS the COALESCE-to-0 the fee
  // contract asks for.
  const n = typeof cents === "number" && Number.isFinite(cents) ? cents : 0;
  return new Prisma.Decimal(n).div(100).toFixed(2);
}

// Adapt a banking-feed transaction (signed amount, Ponto field names) to the
// ingest payload (direction + magnitude). `counterpartReference` from the feed
// is the counterpart's IBAN, so it maps to `counterpartIban` (where the member
// matcher expects it) rather than `counterpartReference`. The member payment
// reference travels in the structured remittance info.
function payloadFromBankingWire(
  tx: BankTransactionWire,
  occurredAt: string,
): BankTransactionPayload {
  return {
    externalId: tx.id,
    direction: tx.amount < 0 ? "OUTGOING" : "INCOMING",
    amount: new Prisma.Decimal(tx.amount).abs().toFixed(2),
    currency: tx.currency || "EUR",
    occurredAt,
    counterpartName: tx.counterpartName ?? null,
    counterpartIban: tx.counterpartReference ?? null,
    counterpartReference: null,
    remittanceInfo: tx.remittanceInformation ?? null,
    rawData: tx,
  };
}

function payoutFromListWire(w: PayoutListWire): Payout {
  return {
    id: w.payoutId,
    businessId: w.businessId,
    placeId: w.placeId,
    businessName: w.businessName ?? null,
    placeName: w.placeName ?? null,
    placeImage: w.placeImage || null,
    startDate: w.startDate,
    endDate: w.endDate,
    totalAmount: centsToDecimal(w.total),
    totalFees: centsToDecimal(w.fees),
    totalPayoutFees: centsToDecimal(w.payoutFees),
    manualDeduction: centsToDecimal(w.manualDeduction),
    manualDeductionComment: null,
    net: centsToDecimal(w.net),
    // citizenpay/api#277; omitted when 0 and on an older api.
    feesCollectedAtPayment: centsToDecimal(w.feesCollectedAtPayment),
    status: w.status,
    // Burn hashes / ponto id / emails aren't in the list shape — they live
    // on the order/status endpoints. Surface what the list gives us.
    burnTxHashes: [],
    feeTransferPending: w.feeTransferPending ?? false,
    feeTransferTxHash: w.feeTransferTxHash ?? null,
    // Only the detail endpoint carries the claim — see payoutFromDetailWire.
    burnClaim: null,
    pontoPaymentId: null,
    pontoPaymentStatus: w.pontoPaymentStatus ?? null,
    emailRecipient: null,
    emailSentAt: null,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

// Detail wire = list-row shape + the manual-deduction comment. Reuse the list
// normaliser and layer the extra field on top.
function payoutFromDetailWire(w: PayoutDetailWire): Payout {
  return {
    ...payoutFromListWire(w),
    manualDeductionComment: w.manualDeductionComment ?? null,
    burnClaim: burnClaimFromWire(w.burnClaim),
    // citizenpay/api#275; absent on an older api (then [] / undefined).
    burnTxHashes: burnTxHashesFromWire(w.burnTxHashes),
    burned: burnedFromWire(w.burned),
  };
}

// `burned` is only meaningful as a real boolean; anything else = not sent.
export function burnedFromWire(w: unknown): boolean | undefined {
  return typeof w === "boolean" ? w : undefined;
}

export function burnTxHashesFromWire(w: unknown): string[] {
  if (!Array.isArray(w)) return [];
  return w.filter((h): h is string => typeof h === "string" && h !== "");
}

// In-flight burn claim. Absent (older api) and null both mean "none"; a claim
// without a timestamp or id is still a claim, so keep it rather than hide it.
export function burnClaimFromWire(
  w: PayoutBurnClaimWire | null | undefined,
): PayoutBurnClaim | null {
  if (!w) return null;
  return {
    claimId: typeof w.claimId === "string" && w.claimId ? w.claimId : null,
    claimedAt: w.claimedAt ?? "",
    source: "external",
  };
}

// The totals block echoed by every endpoint that changes a payout's contents
// (archive / create-order / add-orders) — cents → decimal, `payoutFees`
// coalesced to 0 for payouts predating the fee split.
function recomputedFromWire(p: RecomputedPayoutWire): ArchivedPayout {
  return {
    payoutId: p.payoutId,
    total: centsToDecimal(p.total),
    fees: centsToDecimal(p.fees),
    payoutFees: centsToDecimal(p.payoutFees),
    net: centsToDecimal(p.net),
  };
}

// Recomputed totals returned by set/clear manual-deduction — cents → decimal.
function deductionFromWire(p: ManualDeductionWire["payout"]): PayoutDeduction {
  return {
    payoutId: p.payoutId,
    total: centsToDecimal(p.total),
    fees: centsToDecimal(p.fees),
    payoutFees: centsToDecimal(p.payoutFees),
    manualDeduction: centsToDecimal(p.manualDeduction),
    manualDeductionComment: p.manualDeductionComment ?? null,
    net: centsToDecimal(p.net),
  };
}

function draftFromWire(w: PayoutDraftWire): PayoutDraft {
  return {
    businessId: w.businessId,
    placeId: w.placeId,
    placeName: w.placeName,
    placeImage: w.placeImage || null,
    orderCount: w.orderCount,
    total: centsToDecimal(w.total),
    fees: centsToDecimal(w.fees),
    payoutFees: centsToDecimal(w.payoutFees),
    net: centsToDecimal(w.net),
  };
}

function statsBucketFromWire(w: OrderStatsBucketWire): OrderStatsBucket {
  return {
    count: w.count ?? 0,
    refundCount: w.refundCount ?? 0,
    total: centsToDecimal(w.total),
    fees: centsToDecimal(w.fees),
    payoutFees: centsToDecimal(w.payoutFees),
    net: centsToDecimal(w.net),
  };
}

// CP documents the processor as already-lowercase (`viva`, `ponto`, …), but we
// normalise anyway so a stray "Viva " can't travel downstream as a second,
// unmapped value. Missing field, null and "" all collapse to null — an API
// deployment without the field is indistinguishable from a non-processor
// order, and both mean "no named source of funds".
function processorFromWire(v: string | null | undefined): string | null {
  return typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null;
}

function payoutOrderFromWire(w: PayoutOrderWire): PayoutOrder {
  const totalC = typeof w.total === "number" ? w.total : 0;
  const feesC = typeof w.fees === "number" ? w.fees : 0;
  return {
    id: w.id,
    total: centsToDecimal(totalC),
    fees: centsToDecimal(feesC),
    payoutFee: centsToDecimal(w.payoutFee),
    // The order's wallet credit: total − fees, computed from cents (the wire
    // `due` is unreliable). NOT total − fees − payoutFee: the platform cut was
    // minted along with the credit and only leaves at the payout-level sweep.
    net: centsToDecimal(totalC - feesC),
    due: centsToDecimal(w.due),
    status: w.status,
    type: w.type,
    processor: processorFromWire(w.processor),
    description: w.description ?? null,
    items: Array.isArray(w.items) ? w.items : [],
    txHash: w.txHash ?? w.tx_hash ?? null,
    account: w.account || null,
    completedAt: w.completed_at ?? w.date ?? null,
    createdAt: w.created_at ?? null,
  };
}

function statusFromWire(s: "active" | "inactive" | "blocked"): CardStatus {
  if (s === "active") return "ACTIVE";
  if (s === "blocked") return "BLOCKED";
  return "INACTIVE";
}

function openOrderFromWire(w: OpenOrderWire): OpenPlaceOrder {
  return {
    id: w.id,
    createdAt: w.date,
    totalCents: w.total,
    status: w.status,
    description: w.description ?? null,
    terminalName: w.terminalName ?? null,
  };
}

function cardChargeFromWire(w: CardChargeResultWire): CardChargeResult {
  return {
    orderId: w.orderId,
    txHash: w.txHash,
    status: w.status,
    // Missing reads as settled: only an explicit false means CP could not
    // finish the bookkeeping.
    settled: w.settled !== false,
    existing: w.existing === true,
  };
}

function cardFromWire(w: {
  serial: string;
  status: "active" | "inactive" | "blocked";
  owner?: string | null;
  source_serial?: string | null;
  pin_blocked_at?: string | null;
  created_at: string;
  last_activity?: string | null;
}): CitizenPayCard {
  return {
    serialNumber: w.serial,
    status: statusFromWire(w.status),
    owner: w.owner ?? null,
    // CP omits the field (or sends "") when no source is set.
    sourceSerial: w.source_serial || null,
    // Missing (an api before PR P) or empty = not PIN-blocked.
    pinBlockedAt: w.pin_blocked_at || null,
    createdAt: w.created_at,
    lastActivity: w.last_activity ?? null,
  };
}

const PIN_EVENT_ACTIONS = new Set(["blocked", "unblocked", "pin_set"]);
const PIN_EVENT_BY = new Set(["system", "treasury", "member"]);

// The last few `card_pin_events` on the single-card read. An entry whose
// action or author this build does not know is dropped rather than shown
// with a label it has no words for.
function pinEventsFromWire(
  events: CardPinEventWire[] | null | undefined,
): CardPinEvent[] {
  if (!events) return [];
  const out: CardPinEvent[] = [];
  for (const e of events) {
    if (!PIN_EVENT_ACTIONS.has(e.action) || !PIN_EVENT_BY.has(e.by)) continue;
    if (typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) continue;
    out.push({
      action: e.action as CardPinEvent["action"],
      by: e.by as CardPinEvent["by"],
      byRef: e.by_ref ?? null,
      placeId: e.place_id ?? null,
      terminalId: e.terminal_id ?? null,
      at: e.at,
    });
  }
  return out;
}

function refusalFromWire(w: CardChargeRefusalWire): CardChargeRefusal {
  return {
    placeId: w.place_id,
    orderId: w.order_id ?? null,
    reason: w.reason,
    amountCents: w.amount,
    spentCents: w.spent ?? null,
    limitCents: w.limit ?? null,
    createdAt: w.created_at,
  };
}

// `allowance` on GET /v2/treasury/cards/{serial}: null when no cap is set,
// missing entirely on CP deploys that predate it. A malformed one (no usable
// `resets_at`, non-numeric amounts) reads as null rather than throwing — the
// card page shows the cap without the usage line.
export function cardAllowanceFromWire(
  w: CardAllowanceWire | null | undefined,
): CardAllowance | null {
  if (!w) return null;
  const resetsAt = new Date(w.resets_at);
  if (
    Number.isNaN(resetsAt.getTime()) ||
    !Number.isFinite(w.limit) ||
    !Number.isFinite(w.spent) ||
    !Number.isFinite(w.remaining)
  ) {
    return null;
  }
  return { limit: w.limit, spent: w.spent, remaining: w.remaining, resetsAt };
}

function inviteFromWire(w: InviteWire): CitizenPayInvite {
  return {
    token: w.token,
    inviteUrl: w.invite_url,
    email: w.email,
    expiresAt: w.expires_at,
    status: w.status,
    emailSent: w.email_sent,
    emailSentAt: w.email_sent_at ?? null,
    acceptedBusinessId: w.accepted_business_id ?? null,
  };
}

// Prisma `FeeCollectionFrequency` → CP wire spelling. Exhaustive by type, so
// adding a value to the enum breaks the build here rather than silently
// pushing an unknown cadence.
const FEE_FREQUENCY_WIRE: Record<
  PayoutFeeConfig["collectionFrequency"],
  FeeCollectionFrequencyWire
> = {
  PER_PAYMENT: "per_payment",
  MONTHLY: "monthly",
};

// `GET /v2/treasury/fee-waivers` → FeeWaiver[]. A bare array is the contract;
// an object wrapping it is accepted. Rows without a business id are dropped.
export function feeWaiversFromWire(wire: FeeWaiverListWire): FeeWaiver[] {
  const rows = Array.isArray(wire)
    ? wire
    : wire && typeof wire === "object"
      ? (wire.waivers ?? wire.items ?? wire.data ?? [])
      : [];
  if (!Array.isArray(rows)) return [];
  const out: FeeWaiver[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const businessId = (row.businessId ?? row.business_id ?? "").trim();
    if (!businessId) continue;
    out.push({
      businessId,
      businessName: (row.businessName ?? row.business_name ?? "").trim(),
      createdAt: row.createdAt ?? row.created_at ?? null,
    });
  }
  return out;
}

// GET / PATCH /v2/treasury → the payment settings (citizenpay/api#277, #278).
// A key the answer does not carry stays undefined (= not supported by this
// api); a key carried with an unusable value is treated the same way, so a
// garbled answer can never confirm a sync.
export function paymentSettingsFromWire(
  wire: TreasuryPaymentSettingsWire | null | undefined,
): TreasuryPaymentSettings {
  const out: TreasuryPaymentSettings = {};
  if (!wire || typeof wire !== "object") return out;
  const isCount = (v: unknown): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0;
  if ("feeAccountAddress" in wire) {
    const v = wire.feeAccountAddress;
    if (v === null) out.feeAccountAddress = null;
    else if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) {
      out.feeAccountAddress = v;
    }
  }
  if ("payoutFeePercentageBps" in wire && isCount(wire.payoutFeePercentageBps)) {
    out.payoutFeePercentageBps = wire.payoutFeePercentageBps;
  }
  if ("earlyPaidMaxCents" in wire) {
    const v = wire.earlyPaidMaxCents;
    if (v === null || isCount(v)) out.earlyPaidMaxCents = v;
  }
  if ("earlyPaidMaxCentsEffective" in wire) {
    const v = wire.earlyPaidMaxCentsEffective;
    if (v === null || isCount(v)) out.earlyPaidMaxCentsEffective = v;
  }
  return out;
}

export class LiveCitizenPayClient implements CitizenPayClient {
  // `fundId` scopes the Prisma lookups this client does on its own (submitMint's
  // account → serial resolution): Card.account is unique per fund, not
  // globally. Optional so the HTTP-level tests can build a bare client;
  // getCitizenPayClient always passes it.
  constructor(
    private readonly creds: CitizenPayApiCredentials,
    private readonly fundId?: string,
  ) {}

  async registerCard(input: RegisterCardInput): Promise<RegisteredCard> {
    // Two-step: create the card, then read its balance to pick up the
    // on-chain address. The spec's Card schema doesn't include the address
    // on create; balance is where it lives.
    const card = await apiCards.create(this.creds, input.serialNumber);
    let account = "";
    try {
      const bal = await apiCards.balance(this.creds, input.serialNumber);
      account = bal.address;
    } catch (e) {
      // Don't block card creation if balance lookup hiccups. Caller already
      // tolerates account=null. Surfaced as empty so the @unique constraint
      // doesn't get a fake value; caller will keep it null.
      console.warn("[citizenpay] balance lookup after create failed", e);
    }
    return {
      serialNumber: card.serial,
      // Lowercased so it matches the on-chain hex everywhere downstream
      // (Card.account, address-profile cache, transfer labels).
      account: account.toLowerCase(),
      status: statusFromWire(card.status),
    };
  }

  async bulkCreateCards(
    serials: string[],
  ): Promise<{ created: number; conflicts: number }> {
    return apiCards.bulkCreate(this.creds, serials);
  }

  async blockCard(serialNumber: string): Promise<void> {
    try {
      await apiCards.update(this.creds, serialNumber, { status: "blocked" });
    } catch (e) {
      // Idempotency: if CP rejects because it's already in the target state,
      // treat as success. The spec doesn't promise idempotent semantics,
      // so we tolerate 4xx with a status-already-set body.
      if (e instanceof CitizenPayApiError && e.status === 409) return;
      throw e;
    }
  }

  async unblockCard(serialNumber: string): Promise<void> {
    try {
      await apiCards.update(this.creds, serialNumber, { status: "active" });
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 409) return;
      throw e;
    }
  }

  async submitMint(input: SubmitMintInput): Promise<SubmittedOperation> {
    // The OpenAPI top-up endpoint identifies the card by serial, but our
    // internal call sites carry the on-chain account. Resolve via Prisma,
    // scoped to this client's fund (the same account can belong to rows in
    // several funds when a card is enrolled cross-fund — same serial anyway).
    const card = await prisma.card.findFirst({
      where: {
        ...(this.fundId ? { fundId: this.fundId } : {}),
        account: input.toAccount,
      },
      select: { serialNumber: true },
    });
    if (!card) {
      throw new Error(
        `[citizenpay] submitMint: no Card row for account ${input.toAccount}`,
      );
    }

    const result = await apiCards.topUp(
      this.creds,
      card.serialNumber,
      toCents(input.amount),
    );
    return { txHash: result.txHash, status: "PENDING" };
  }

  async getOperationStatus(txHash: string): Promise<OperationStatusResult> {
    // Top-up/charge/withdraw are synchronous on CitizenPay v2 — the
    // returned txHash is already on-chain by the time we see it. There's no
    // poll endpoint. Return CONFIRMED so the status-polling cron flips the
    // row on the next tick.
    return { txHash, status: "CONFIRMED" };
  }

  async getBankTransactionPayloadPage(
    query: { limit?: number; cursor?: string } = {},
  ): Promise<BankTransactionPayloadPage> {
    // One page of `/v2/treasury/banking/transactions` (the same feed the Bank
    // page reads), adapted to the ingest payload shape. Newest-first; pass the
    // returned cursor back for older pages.
    const w = await apiBanking.transactions(this.creds, {
      limit: query.limit ?? 100,
      cursor: query.cursor,
    });
    const raw = w.transactions ?? [];
    const transactions: BankTransactionPayload[] = [];
    for (const tx of raw) {
      const occurredAt = tx.executionDate ?? tx.valueDate ?? tx.createdAt;
      // Can't place it in time → can't store a sane occurredAt. Skip rather
      // than guess.
      if (!occurredAt) continue;
      transactions.push(payloadFromBankingWire(tx, occurredAt));
    }
    // CP's handler returns a Go zero-value `""` (never null) at end of
    // history — normalise to null so callers' done checks work.
    return { transactions, nextCursor: w.nextCursor || null, fetched: raw.length };
  }

  async listBankTransactions(
    input: ListBankTransactionsInput,
  ): Promise<ListBankTransactionsResult> {
    // Cron path: page the banking feed (newest-first) and stop as soon as we
    // cross the `since` watermark. With no `since` (first sync) we page until
    // history is exhausted. The ingest upsert is idempotent on
    // (fundId, externalId), so incidental overlap on the boundary is harmless.
    const PAGE_SIZE = 100;
    // Runaway guard for the first full sync. 200 pages × 100 = 20k rows; we
    // log if we hit it so a silently-truncated history is visible.
    const MAX_PAGES = 200;
    const sinceMs = input.since ? Date.parse(input.since) : null;

    const out: BankTransactionPayload[] = [];
    let cursor: string | undefined;
    let reachedWatermark = false;
    let page = 0;
    for (; page < MAX_PAGES; page++) {
      const { transactions, nextCursor, fetched } =
        await this.getBankTransactionPayloadPage({ limit: PAGE_SIZE, cursor });
      for (const tx of transactions) {
        if (sinceMs !== null && Date.parse(tx.occurredAt) <= sinceMs) {
          reachedWatermark = true;
          break;
        }
        out.push(tx);
      }
      // Stop on the watermark, an empty raw page (nothing left even if a stale
      // cursor lingers), or an absent next cursor.
      if (reachedWatermark || fetched === 0 || !nextCursor) break;
      cursor = nextCursor;
    }

    if (page >= MAX_PAGES && !reachedWatermark) {
      console.warn(
        "[citizenpay] listBankTransactions hit MAX_PAGES — older transactions may be unsynced",
        { fundCitizenPayId: input.fundCitizenPayId, maxPages: MAX_PAGES },
      );
    }

    return { transactions: out };
  }

  async listPlaces(): Promise<ListPlacesResult> {
    const { places } = await apiPlaces.list(this.creds);
    return {
      places: places.map((p) => ({
        id: p.id,
        businessId: p.business_id ?? null,
        name: p.name,
        // Lowercase to match the convention used by Card.account and the
        // address-profile cache. CP normalises on its side too.
        account: p.account_address ? p.account_address.toLowerCase() : null,
        balanceCents: typeof p.balance === "number" ? p.balance : null,
        address: p.address ?? null,
        city: p.city ?? null,
        country: p.country ?? null,
        postalCode: p.zip_code ?? null,
        latitude: typeof p.latitude === "number" ? p.latitude : null,
        longitude: typeof p.longitude === "number" ? p.longitude : null,
      })),
    };
  }

  async disconnectBusiness(businessId: string): Promise<void> {
    try {
      await apiBusinesses.disconnect(this.creds, businessId);
    } catch (e) {
      // Idempotent — a 404 means CP no longer associates this business
      // with the treasury (admin double-clicked, race with another tab,
      // CP-side cleanup, etc.). Treat as success and let the caller go
      // ahead and clear the local rows.
      if (e instanceof CitizenPayApiError && e.status === 404) return;
      throw e;
    }
  }

  async createMerchantInvite(args: {
    email: string;
    redirectUri?: string;
  }): Promise<CitizenPayInvite> {
    const wire = await apiInvites.create(this.creds, args);
    return inviteFromWire(wire);
  }

  async getMerchantInvite(token: string): Promise<CitizenPayInvite | null> {
    try {
      const wire = await apiInvites.get(this.creds, token);
      return inviteFromWire(wire);
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) return null;
      throw e;
    }
  }

  async topUpCard(input: CardOperationInput): Promise<CardOperationResult> {
    const result = await apiCards.topUp(
      this.creds,
      input.serialNumber,
      toCents(input.amount),
    );
    return { txHash: result.txHash };
  }

  async withdrawFromCard(
    input: CardOperationInput,
  ): Promise<CardOperationResult> {
    const result = await apiCards.withdraw(
      this.creds,
      input.serialNumber,
      toCents(input.amount),
    );
    return { txHash: result.txHash };
  }

  async listOpenPlaceOrders(placeId: string): Promise<OpenPlaceOrder[]> {
    // One page is plenty: a place with 50+ uncollected sales is a terminal
    // problem, not a dialog's.
    const res = await apiPlaces.openOrders(this.creds, placeId, { limit: 50 });
    return (res.orders ?? []).map(openOrderFromWire);
  }

  async chargeCardForOrder(
    orderId: number,
    input: CardChargeCardInput,
  ): Promise<CardChargeResult> {
    const res = await apiOrders.chargeCard(this.creds, orderId, {
      serial: input.serialNumber,
      ...(input.pinHash ? { pin_hash: input.pinHash } : {}),
    });
    return cardChargeFromWire(res);
  }

  async chargeCardOnPlace(
    placeId: string,
    input: CardChargeOnPlaceInput,
  ): Promise<CardChargeResult> {
    const res = await apiPlaces.chargeCard(this.creds, placeId, {
      serial: input.serialNumber,
      amount: input.amountCents,
      ...(input.description ? { description: input.description } : {}),
      ...(input.pinHash ? { pin_hash: input.pinHash } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return cardChargeFromWire(res);
  }

  async listCitizenPayCards(
    input: ListCardsInput = {},
  ): Promise<ListCardsResult> {
    // Iterate pages until exhausted. CP caps `limit` at 100; default to
    // the max so we minimise round-trips against treasuries with many
    // cards. Caller-supplied `page`/`limit` skip the loop and return a
    // single page (used by the future paginated UI; today's reconcile
    // view wants everything).
    //
    // CP returns `cards: null` (not an empty array) when the treasury
    // has no cards — and the `pagination` block can be missing entirely
    // on small / empty responses. Normalise both before consuming.
    const limit = Math.min(input.limit ?? 100, 100);
    const normalisePagination = (
      p: PaginatedCards["pagination"],
      pageFallback: number,
    ): {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    } => ({
      page: p?.page ?? pageFallback,
      limit: p?.limit ?? limit,
      total: p?.total ?? 0,
      totalPages: p?.totalPages ?? 0,
    });

    if (input.page !== undefined) {
      const res = await apiCards.list(this.creds, { page: input.page, limit });
      const cards = res.cards ?? [];
      return {
        cards: cards.map(cardFromWire),
        pagination: normalisePagination(res.pagination, input.page),
      };
    }

    const all: CitizenPayCard[] = [];
    let page = 1;
    let totalPages = 1;
    let total = 0;
    while (page <= totalPages) {
      const res = await apiCards.list(this.creds, { page, limit });
      const cards = res.cards ?? [];
      all.push(...cards.map(cardFromWire));
      const pagination = normalisePagination(res.pagination, page);
      total = pagination.total;
      totalPages = pagination.totalPages;
      page += 1;
      // Safety: if CP ever returns inconsistent pagination, cap at 50
      // pages (5000 cards at limit=100). Real treasuries are far smaller.
      if (page > 50) break;
    }
    return {
      cards: all,
      pagination: { page: 1, limit, total, totalPages },
    };
  }

  async setCardStatus(
    serialNumber: string,
    status: "ACTIVE" | "INACTIVE" | "BLOCKED",
  ): Promise<void> {
    const wire =
      status === "ACTIVE" ? "active" : status === "BLOCKED" ? "blocked" : "inactive";
    // A 409 is the api refusing a plain ACTIVE on a PIN-blocked card (PR P)
    // and reaches the caller as a CitizenPayApiError: the sync and the status
    // action import the block instead of retrying (services/card/pin-block.ts).
    await apiCards.update(this.creds, serialNumber, { status: wire });
  }

  async unblockCardPin(serialNumber: string): Promise<void> {
    await apiCards.update(this.creds, serialNumber, {
      status: "active",
      unblock: true,
    });
  }

  async listCardRefusals(
    serialNumber: string,
    limit = 20,
  ): Promise<CardChargeRefusal[]> {
    let res;
    try {
      res = await apiCards.refusals(this.creds, serialNumber, { limit });
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) return [];
      throw e;
    }
    return (res.refusals ?? []).map(refusalFromWire);
  }

  async setCardSource(
    serialNumber: string,
    sourceSerial: string | null,
  ): Promise<void> {
    // Empty string is CP's "clear the source" sentinel on the PATCH.
    await apiCards.update(this.creds, serialNumber, {
      source_serial: sourceSerial ?? "",
    });
  }

  async setCardHolderName(
    serialNumber: string,
    name: string | null,
  ): Promise<void> {
    await apiCards.setHolderName(this.creds, serialNumber, name);
  }

  async setCardHolder(
    serialNumber: string,
    holderRef: string | null,
  ): Promise<void> {
    if (holderRef === null) {
      await apiCards.clearHolder(this.creds, serialNumber);
    } else {
      await apiCards.setHolder(this.creds, serialNumber, holderRef);
    }
  }

  async setCardSourceLimit(
    serialNumber: string,
    limitCents: number | null,
  ): Promise<void> {
    // `0` is CP's "clear the cap" sentinel on the PATCH.
    await apiCards.update(this.creds, serialNumber, {
      source_weekly_limit: limitCents ?? 0,
    });
  }

  async getCardSourceInfo(serialNumber: string): Promise<CardSourceInfo> {
    let res;
    try {
      res = await apiCards.get(this.creds, serialNumber);
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) {
        return { sourceSerial: null, weeklyLimit: null, allowance: null };
      }
      throw e;
    }
    const limit = res.card.source_weekly_limit;
    return {
      // CP omits the field (or sends "") when no source is set.
      sourceSerial: res.card.source_serial || null,
      // 0 is the "no cap" sentinel on the write side; read it the same way.
      weeklyLimit: typeof limit === "number" && limit > 0 ? limit : null,
      allowance: cardAllowanceFromWire(res.allowance),
    };
  }

  async getCitizenPayCard(
    serialNumber: string,
  ): Promise<CitizenPayCardDetail | null> {
    let cardWire;
    try {
      const res = await apiCards.get(this.creds, serialNumber);
      cardWire = res.card;
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) return null;
      throw e;
    }
    let account: string | null = null;
    try {
      const bal = await apiCards.balance(this.creds, serialNumber);
      // Lowercase to match the convention used by Card.account writers.
      account = bal.address ? bal.address.toLowerCase() : null;
    } catch (e) {
      // Balance lookup failure shouldn't block the read — the row is
      // already created, just won't have an on-chain link until the
      // next sync.
      console.warn(
        "[citizenpay] balance lookup during getCitizenPayCard failed",
        e,
      );
    }
    return {
      ...cardFromWire(cardWire),
      account,
      pinFailedAttempts: cardWire.pin_failed_attempts ?? null,
      pinBlockCount: cardWire.pin_block_count ?? null,
      pinEvents: pinEventsFromWire(cardWire.pin_events),
    };
  }

  async getTreasurySlug(): Promise<string | null> {
    const wire = await apiTreasury.get(this.creds);
    return wire.slug ?? null;
  }

  async setTreasuryEventsWebhook(webhook: {
    url: string;
    secret: string;
  }): Promise<void> {
    await apiTreasury.setEventsWebhook(this.creds, webhook);
  }

  async getTreasuryBusinessId(): Promise<string | null> {
    const wire = await apiTreasury.get(this.creds);
    const id = wire.issued_by_business_id?.trim();
    return id ? id : null;
  }

  async deleteCard(serialNumber: string): Promise<void> {
    try {
      await apiCards.delete(this.creds, serialNumber);
    } catch (e) {
      // Treat 404 as already-deleted so the action is idempotent — useful
      // when the admin clicks "remove from CP" after a previous click
      // already succeeded but the page wasn't refreshed.
      if (e instanceof CitizenPayApiError && e.status === 404) return;
      throw e;
    }
  }

  async getProfile(account: string): Promise<CitizenPayProfile | null> {
    try {
      const wire = await apiProfiles.get(this.creds, account);
      return wireToProfile(wire);
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) return null;
      throw e;
    }
  }

  async getProfiles(
    accounts: string[],
  ): Promise<Array<CitizenPayProfile | null>> {
    if (accounts.length === 0) return [];
    // Chunk to CP's per-request cap. Concurrency is fine here — each chunk
    // is an independent POST against the same endpoint.
    const chunks: string[][] = [];
    for (let i = 0; i < accounts.length; i += PROFILES_BATCH_MAX) {
      chunks.push(accounts.slice(i, i + PROFILES_BATCH_MAX));
    }
    const responses = await Promise.all(
      chunks.map((chunk) => apiProfiles.getMany(this.creds, chunk)),
    );
    return responses.flatMap((r) =>
      r.profiles.map((wire) => (wire ? wireToProfile(wire) : null)),
    );
  }

  async listPayoutDrafts(
    query: { from?: string; to?: string } = {},
  ): Promise<PayoutDraft[]> {
    const { drafts } = await apiPayouts.listDrafts(this.creds, query);
    return (drafts ?? []).map(draftFromWire);
  }

  async getStats(
    query: { from?: string; to?: string } = {},
  ): Promise<TreasuryStats> {
    const w = await apiTreasury.stats(this.creds, query);
    // CP always sends arrays (empty on an empty treasury); `?? []` only
    // guards against a regression to Go nil slices.
    return {
      from: w.from ?? null,
      to: w.to ?? null,
      orders: statsBucketFromWire(w.orders),
      months: (w.months ?? []).map((m) => ({
        ...statsBucketFromWire(m),
        month: m.month,
      })),
      places: (w.places ?? []).map((p) => ({
        ...statsBucketFromWire(p),
        placeId: p.placeId,
        placeName: p.placeName,
        placeImage: p.placeImage || null,
        businessId: p.businessId || null,
      })),
    };
  }

  async previewPayoutDraft(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<PayoutDraftPreview> {
    const w = await apiPayouts.previewDraft(this.creds, args);
    return { ...draftFromWire(w), from: w.from, to: w.to };
  }

  async createPayout(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<CreatedPayout> {
    const w = await apiPayouts.create(this.creds, args);
    return {
      payoutId: w.payoutId,
      status: w.status,
      orderCount: w.orderCount,
      total: centsToDecimal(w.total),
      fees: centsToDecimal(w.fees),
      payoutFees: centsToDecimal(w.payoutFees),
      net: centsToDecimal(w.net),
      startDate: w.startDate,
      endDate: w.endDate,
    };
  }

  async updatePayoutPeriod(
    payoutId: string,
    input: { startDate?: string; endDate?: string },
  ): Promise<PayoutPeriod> {
    const { payout } = await apiPayouts.updatePeriod(this.creds, payoutId, input);
    return {
      payoutId: payout.payoutId,
      startDate: payout.startDate,
      endDate: payout.endDate,
    };
  }

  async getPayoutOrders(
    payoutId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PayoutOrdersPage> {
    const res = await apiPayouts.orders(this.creds, payoutId, query);
    const orders = (res.orders ?? []).map(payoutOrderFromWire);
    return {
      orders,
      total: res.total ?? orders.length,
      limit: res.limit,
      offset: res.offset,
      placeAccountAddress: res.placeAccountAddress
        ? res.placeAccountAddress.toLowerCase()
        : null,
    };
  }

  async recordOrderTxHash(
    payoutId: string,
    orderId: number,
    txHash: string,
  ): Promise<void> {
    await apiPayouts.setOrderTxHash(this.creds, payoutId, orderId, txHash);
  }

  async createPayoutOrder(
    payoutId: string,
    input: CreatePayoutOrderInput,
  ): Promise<CreatedPayoutOrder> {
    const res = await apiPayouts.createOrder(this.creds, payoutId, {
      total: toCents(input.total),
      fees: toCents(input.fees),
      payoutFee: toCents(input.payoutFee),
      description: input.description,
    });
    return {
      order: payoutOrderFromWire(res.order),
      payout: recomputedFromWire(res.payout),
    };
  }

  async getAddableOrders(
    payoutId: string,
    query: { from: string; to: string; limit?: number; offset?: number },
  ): Promise<AddableOrdersPage> {
    const res = await apiPayouts.addableOrders(this.creds, payoutId, query);
    const orders = (res.orders ?? []).map(payoutOrderFromWire);
    return {
      orders,
      summary: {
        orderCount: res.summary.orderCount,
        total: centsToDecimal(res.summary.total),
        fees: centsToDecimal(res.summary.fees),
        payoutFees: centsToDecimal(res.summary.payoutFees),
        net: centsToDecimal(res.summary.net),
      },
      total: res.total,
      limit: res.limit,
      offset: res.offset,
    };
  }

  async addOrdersToPayout(
    payoutId: string,
    orderIds: number[],
  ): Promise<AddOrdersResult> {
    const res = await apiPayouts.addOrders(this.creds, payoutId, { orderIds });
    return {
      assigned: res.assigned,
      payout: recomputedFromWire(res.payout),
    };
  }

  async archiveOrder(
    payoutId: string,
    orderId: number,
  ): Promise<ArchivedPayout> {
    const { payout } = await apiPayouts.archiveOrder(
      this.creds,
      payoutId,
      orderId,
    );
    return recomputedFromWire(payout);
  }

  async setManualDeduction(
    payoutId: string,
    input: SetManualDeductionInput,
  ): Promise<PayoutDeduction> {
    const { payout } = await apiPayouts.setManualDeduction(this.creds, payoutId, {
      manualDeduction: toCents(input.amount),
      comment: input.comment,
    });
    return deductionFromWire(payout);
  }

  async clearManualDeduction(payoutId: string): Promise<PayoutDeduction> {
    const { payout } = await apiPayouts.clearManualDeduction(this.creds, payoutId);
    return deductionFromWire(payout);
  }

  async getBankingStatus(): Promise<BankingStatus> {
    const w = await apiBanking.status(this.creds);
    return {
      connected: Boolean(w.connected),
      status: w.status || "not_connected",
      accountReference: w.accountReference ?? null,
      accountName: w.accountName ?? null,
      onboardingComplete: Boolean(w.onboardingComplete),
      paymentInitiationEnabled: Boolean(w.paymentInitiationEnabled),
      paymentInitiationRequested: Boolean(w.paymentInitiationRequested),
      paymentRequestsEnabled: Boolean(w.paymentRequestsEnabled),
      ready: Boolean(w.ready),
    };
  }

  async getBankingBalance(): Promise<BankBalance> {
    const w = await apiBanking.balance(this.creds);
    return {
      accountId: w.accountId,
      reference: w.reference ?? null,
      currency: w.currency || "EUR",
      availableBalance:
        typeof w.availableBalance === "number" ? w.availableBalance : null,
      currentBalance:
        typeof w.currentBalance === "number" ? w.currentBalance : null,
    };
  }

  async getBankingTransactions(
    query: { limit?: number; cursor?: string } = {},
  ): Promise<BankTransactionsPage> {
    const w = await apiBanking.transactions(this.creds, query);
    return {
      transactions: (w.transactions ?? []).map((tx) => ({
        id: tx.id,
        amount: typeof tx.amount === "number" ? tx.amount : 0,
        currency: tx.currency || "EUR",
        executionDate: tx.executionDate ?? null,
        valueDate: tx.valueDate ?? null,
        counterpartName: tx.counterpartName ?? null,
        counterpartReference: tx.counterpartReference ?? null,
        remittanceInformation: tx.remittanceInformation ?? null,
        remittanceInformationType: tx.remittanceInformationType ?? null,
        description: tx.description ?? null,
        createdAt: tx.createdAt ?? null,
      })),
      nextCursor: w.nextCursor ?? null,
    };
  }

  async listPendingPayouts(): Promise<Payout[]> {
    return this.collectPayouts((query) =>
      apiPayouts.listPending(this.creds, query),
    );
  }

  async listCompletedPayouts(): Promise<Payout[]> {
    return this.collectPayouts((query) =>
      apiPayouts.listCompleted(this.creds, query),
    );
  }

  async getPayout(payoutId: string): Promise<Payout> {
    return payoutFromDetailWire(await apiPayouts.get(this.creds, payoutId));
  }

  // The list endpoints are paginated (`{ payouts, total, limit, offset }`).
  // Page through to the full set so the views don't silently truncate;
  // advance by the actual rows returned (the server may cap the page size
  // below what we request), with a hard stop as a runaway guard.
  private async collectPayouts(
    fetchPage: (query: { limit: number; offset: number }) => Promise<PayoutListPageWire>,
  ): Promise<Payout[]> {
    const LIMIT = 100;
    const all: PayoutListWire[] = [];
    let offset = 0;
    for (let i = 0; i < 100; i++) {
      const page = await fetchPage({ limit: LIMIT, offset });
      const rows = page.payouts ?? [];
      all.push(...rows);
      const total = page.total ?? all.length;
      offset += rows.length;
      if (rows.length === 0 || all.length >= total) break;
    }
    return all.map(payoutFromListWire);
  }

  async getPayoutStatus(
    payoutId: string,
    opts: { redirectUrl?: string; psuIp?: string } = {},
  ): Promise<PayoutStatusDetail> {
    const res = await apiPayouts.status(
      this.creds,
      payoutId,
      { redirectUrl: opts.redirectUrl },
      opts.psuIp,
    );
    return {
      status: res.status,
      signingUrl: res.signingUrl ?? null,
      feeTransferPending: res.feeTransferPending ?? false,
      feeTransferTxHash: res.feeTransferTxHash ?? null,
      burnClaim: burnClaimFromWire(res.burnClaim),
      burned: burnedFromWire(res.burned),
    };
  }

  async createPayoutPayment(
    payoutId: string,
    args: { redirectUrl?: string; psuIp?: string } = {},
  ): Promise<CreatePayoutPaymentResult> {
    const res = await apiPayouts.createPayment(
      this.creds,
      payoutId,
      { redirectUrl: args.redirectUrl },
      args.psuIp,
    );
    if (res.alreadyCreated) return { alreadyCreated: true };
    return {
      alreadyCreated: false,
      paymentId: res.paymentId,
      signingUrl: res.signingUrl,
    };
  }

  async burnPayout(
    payoutId: string,
    txHash: string,
    destination?: string,
    claimId?: string,
  ): Promise<PayoutBurnReport> {
    const res = await apiPayouts.burn(
      this.creds,
      payoutId,
      txHash,
      destination,
      claimId,
    );
    return {
      feeAmount: res.feeAmount != null ? centsToDecimal(res.feeAmount) : null,
      feeTransferTxHash: res.feeTransferTxHash ?? null,
      feeTransferPending: res.feeTransferPending ?? false,
      feeTransferError: res.feeTransferError ?? null,
      duplicateBurn: res.duplicateBurn === true,
    };
  }

  async claimPayoutBurn(payoutId: string): Promise<PayoutBurnClaimed> {
    const res = await apiPayouts.burnClaim(this.creds, payoutId);
    // A 2xx without a claim id would let the caller burn unguarded — treat it
    // as a failed claim (the caller fails closed on any throw).
    if (!res || typeof res.claimId !== "string" || !res.claimId) {
      throw new Error("burn-claim returned no claimId");
    }
    return { claimId: res.claimId, claimedAt: res.claimedAt ?? "" };
  }

  async releasePayoutBurn(
    payoutId: string,
    args: { claimId?: string; force?: boolean },
  ): Promise<void> {
    await apiPayouts.releaseBurnClaim(this.creds, payoutId, args);
  }

  async feeTransfer(
    payoutId: string,
    destination: string,
  ): Promise<FeeTransferResult> {
    const res = await apiPayouts.feeTransfer(this.creds, payoutId, destination);
    return {
      feeAmount: res.feeAmount != null ? centsToDecimal(res.feeAmount) : null,
      feeTransferTxHash: res.feeTransferTxHash,
      alreadyTransferred: res.alreadyTransferred ?? false,
    };
  }

  async completePayout(payoutId: string): Promise<void> {
    await apiPayouts.complete(this.creds, payoutId);
  }

  async setPayoutFeeConfig(config: PayoutFeeConfig): Promise<PayoutFeeConfigEcho> {
    // Decimal percent → integer basis points (2.5% → 250). The local column
    // caps at 2 decimals, so the result is always integral; round anyway to
    // shed any float dust from the multiply.
    // No local rate: send the fixed fee alone so CP keeps its own rate.
    const res = await apiTreasury.updateFee(
      this.creds,
      config.percent === null
        ? { fixedFeeCents: config.fixedFeeCents }
        : {
            feePercentageBps: Math.round(Number(config.percent) * 100),
            feeCollectionFrequency: FEE_FREQUENCY_WIRE[config.collectionFrequency],
            fixedFeeCents: config.fixedFeeCents,
          },
    );
    return { fixedFeeCents: fixedFeeCentsFromWire(res) };
  }

  async listFeeWaivers(): Promise<FeeWaiver[]> {
    return feeWaiversFromWire(await apiFeeWaivers.list(this.creds));
  }

  async addFeeWaiver(businessId: string): Promise<void> {
    await apiFeeWaivers.add(this.creds, businessId);
  }

  async removeFeeWaiver(businessId: string): Promise<void> {
    await apiFeeWaivers.remove(this.creds, businessId);
  }

  async setTreasuryTopUpUrl(url: string | null): Promise<void> {
    await apiTreasury.setTopUpUrl(this.creds, url);
  }

  async getTreasuryTopUpUrl(): Promise<string | null> {
    const wire = await apiTreasury.get(this.creds, {
      timeoutMs: TOP_UP_URL_TIMEOUT_MS,
    });
    return wire.top_up_url ?? wire.topUpUrl ?? null;
  }

  async setTreasuryKind(kind: TreasuryKind): Promise<void> {
    await apiTreasury.setKind(this.creds, kind);
  }

  async getTreasuryPaymentSettings(): Promise<TreasuryPaymentSettings> {
    return paymentSettingsFromWire(
      await apiTreasury.get(this.creds, { timeoutMs: PAYMENT_SETTINGS_TIMEOUT_MS }),
    );
  }

  async setTreasuryPaymentSettings(
    update: TreasuryPaymentSettingsUpdate,
  ): Promise<TreasuryPaymentSettings> {
    const body: Record<string, unknown> = {};
    if (update.feeAccountAddress !== undefined) body.feeAccountAddress = update.feeAccountAddress;
    if (update.payoutFeePercentageBps !== undefined) {
      body.payoutFeePercentageBps = update.payoutFeePercentageBps;
    }
    if (update.earlyPaidMaxCents !== undefined) body.earlyPaidMaxCents = update.earlyPaidMaxCents;
    if (Object.keys(body).length === 0) {
      throw new Error("setTreasuryPaymentSettings: nothing to send");
    }
    return paymentSettingsFromWire(await apiTreasury.updatePaymentSettings(this.creds, body));
  }

  async listBanks(query: { country: string }): Promise<CitizenPayBank[]> {
    const res = await apiBanks.list(this.creds, {
      country: query.country,
      limit: 100,
    });
    return (res.banks ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      country: b.country,
      logoUrl: b.logo || null,
      paymentsEnabled: b.paymentsEnabled,
      requiresDebtorIban: b.paymentDebtorAccountReferenceRequired ?? false,
    }));
  }

  topUpSignUrl(input: TopUpSignUrlInput): string {
    // Top-up only: no orderId, no `amount` (that would create a place order
    // and need a slug) — CP's sign door reads `topUpAmount` + `accountAddress`.
    return apiPayments.signUrl(this.creds, input.treasuryId, {
      bankId: input.bankId,
      redirectUri: input.redirectUri,
      topUpAmount: input.amountCents,
      accountAddress: input.accountAddress,
      iban: input.iban || undefined,
    });
  }

  async getPaymentRequest(
    treasuryId: string,
    paymentRequestId: number,
  ): Promise<PaymentRequestState | null> {
    try {
      const w = await apiPayments.getRequest(
        this.creds,
        treasuryId,
        paymentRequestId,
      );
      return {
        paymentRequestId: w.paymentRequestId,
        treasuryId: w.treasuryId ?? null,
        status: w.status,
        amountCents: w.amount,
        account: w.account ?? null,
        orderId: w.orderId ?? null,
      };
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 404) return null;
      throw e;
    }
  }

  async listTopUpOrders(state: TopUpOrderState): Promise<TopUpOrder[]> {
    const w = await apiTopups.list(this.creds, state);
    return (w.topups ?? []).map(topUpOrderFromWire);
  }

  async claimTopUpOrder(orderId: number): Promise<TopUpOrderClaim> {
    const res = await apiTopups.claim(this.creds, orderId);
    // A 2xx without a claim id would let the mint run unguarded — fail closed.
    if (!res || typeof res.claimId !== "string" || !res.claimId) {
      throw new Error("topup claim returned no claimId");
    }
    return { claimId: res.claimId, expiresAt: parseDate(res.expiresAt) };
  }

  async creditTopUpOrder(
    orderId: number,
    report: TopUpOrderReport,
  ): Promise<void> {
    await apiTopups.credit(this.creds, orderId, report);
  }

  async reverseTopUpOrder(
    orderId: number,
    report: TopUpOrderReport,
  ): Promise<void> {
    await apiTopups.reverse(this.creds, orderId, report);
  }
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Wire → internal top-up order. Exported for the request-shape tests. Order
// ids and amounts are numbers on the wire; a string (older api) is coerced so
// the local idempotency key (TokenOperation.topUpOrderId, an Int) stays one
// value per order.
export function topUpOrderFromWire(w: TopUpOrderWire): TopUpOrder {
  return {
    orderId: Number(w.orderId),
    serial: w.serial ?? "",
    account: w.account ?? null,
    cardAddress: w.cardAddress,
    amountCents: Number(w.amount),
    token: w.token,
    placeId: w.placeId == null ? null : String(w.placeId),
    placeName: w.placeName ?? null,
    paidAt: parseDate(w.paidAt),
    state: w.state as TopUpOrder["state"],
    claimedAt: parseDate(w.claimedAt),
  };
}

function wireToProfile(wire: {
  account: string;
  name: string;
  username: string;
  description: string;
  image: string;
  image_medium: string;
  image_small: string;
  parent?: string;
}): CitizenPayProfile {
  return {
    account: wire.account,
    name: wire.name,
    username: wire.username,
    description: wire.description,
    image: wire.image || null,
    imageMedium: wire.image_medium || null,
    imageSmall: wire.image_small || null,
    parent: wire.parent ?? null,
  };
}
