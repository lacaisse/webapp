// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { revalidatePath } from "next/cache";
import { parseUnits } from "viem";

import { getBalances } from "@/services/alchemy/balances";
import { formatTokenAmount } from "@/services/alchemy/format";
import {
  estimateBlockRange,
  listIncomingTransfersInRange,
  listOutgoingTransfersInRange,
  listTransfersForAccount,
  type ListTransfersResult,
} from "@/services/alchemy/transfers";
import { CitizenPayApiError } from "@/services/citizenpay/api";
import { getCitizenPayClient } from "@/services/citizenpay/client";
import type { CitizenPayClient } from "@/services/citizenpay/client-interface";
import type {
  ArchivedPayout,
  Payout,
  PayoutDeduction,
  PayoutBurnClaim,
  PayoutDraft,
  PayoutOrder,
  PayoutPeriod,
  PayoutStatus,
  PayoutStatusDetail,
} from "@/services/citizenpay/types";
import type { Fund } from "@/services/db/generated/client";
import { ANNOTATION_TRIGGERS } from "@/services/transaction-annotation/annotate";
import { resolveOrEnqueueAnnotation } from "@/services/transaction-annotation/pending";
import { burnDirect, mintDirect, type Translate } from "@/services/token-operations/direct";


import { findBurnAttempt } from "./burn-attempt";
import { attemptBurnedNothing } from "./burn-claim-config";
import { resolveReceiptWithLogs, verifyPayoutBurn } from "./burn-verify";
import {
  backingSummary,
  buildBackingReport,
  burnRecordedFrom,
  burnedFromReads,
  decodeTransferLogs,
  evaluateBalance,
  evaluateSharedSettlements,
  sharedSettlementGroups,
  type OrdersRead,
  type PayoutBackingReport,
  type TokenTransfer,
} from "./backing";

export type { PayoutBackingReport } from "./backing";
export { burnOutstandingFrom, burnRecordedFrom, burnedFromReads } from "./backing";
import {
  buildPayoutExportCsv,
  PayoutExportRangeSchema,
  selectPayoutsForExport,
  type PayoutExportFile,
} from "./export";
import {
  buildPayoutOrderExportCsv,
  type PayoutOrderExportEntry,
  type PayoutOrderExportFile,
} from "./order-export";
import { isFeesSettlingMessage, isNothingToSweepMessage } from "./fee-sweep";
import {
  fromCents,
  maxManualDeductionCents,
  payoutSweepAmount,
  payoutWalletOutflow,
  toCents,
} from "./money";
import {
  assignPlaceBurns,
  assignPlaceMints,
  autoMatchRoute,
  initialVerification,
  isAdjustmentLeg,
  matchPayerTransfer,
  type ArchiveOrdersItemResult,
  type AutoMatchResult,
  type MatchTransfer,
} from "./match";
import { resolveOrderReceipts, type TxReceipt } from "./receipts";
import {
  AddOrdersSchema,
  CreatePayoutOrderSchema,
  PayoutRangeSchema,
  SetManualDeductionSchema,
  toRfc3339,
  TX_HASH,
  UpdatePayoutPeriodSchema,
} from "./schemas";

// =============================================================================
// Payout engine — the fund comes in as an argument, never from the request host
// =============================================================================
// Every payout flow lives here so it can be driven from two trust boundaries:
//   - `admin-actions.ts` — dashboard server actions, fund from the host
//     (requireFundRole), UI revalidation and `refresh()` on top;
//   - `services/mcp/payout-tools.ts` — MCP tools, fund from a tool parameter
//     gated by requireFundAccessForUser (services/mcp/authz.ts).
// Both must move money the same way, so neither owns the logic. Callers inject
// a root next-intl translator (`t`), which is why these return ready-to-show
// strings without knowing whose locale they're speaking.

export type PayoutContext = {
  fund: Fund;
  /** Acting user — recorded as the triggering admin on annotations. */
  userId: string;
  t: Translate;
  /**
   * The browser user's IP (services/http/psu-ip.ts), sent to CP as
   * `PSU-IP-Address` on the payout's bank-payment calls (create payment, live
   * status). Set only by the dashboard's server actions; absent for the MCP
   * tools (an agent, no person in a browser), so CP falls back to the caller's
   * address. Never log it, never store it.
   */
  psuIp?: string;
};

const ERR = "fund.payments.settlement.errors";

function err(
  ctx: PayoutContext,
  key: string,
  values?: Record<string, string | number>,
): string {
  return ctx.t(`${ERR}.${key}`, values);
}

function client(ctx: PayoutContext): CitizenPayClient {
  return getCitizenPayClient(ctx.fund);
}

// Options for CP's live payout calls (`getPayoutStatus`, `createPayoutPayment`):
// `opts` plus the browser user's IP when the context carries one. undefined
// when there is nothing to send, as before.
function liveOpts(
  ctx: PayoutContext,
  opts?: { redirectUrl?: string },
): { redirectUrl?: string; psuIp?: string } | undefined {
  if (!ctx.psuIp) return opts;
  return { ...opts, psuIp: ctx.psuIp };
}

// CP's own error strings are admin-facing and usually actionable ("merchant
// not connected", "payout already paid", …) so we surface them directly;
// anything else degrades to a generic translated message with the detail
// logged server-side.
function toMessage(e: unknown, generic: string): string {
  if (e instanceof CitizenPayApiError && e.message) return e.message;
  return generic;
}

// Serialise a value for a log line with CR/LF stripped, so user-provided
// fields (payout id, dates, order ids) can't inject extra log entries
// (CodeQL js/log-injection).
function logSafe(value: unknown): string {
  return JSON.stringify(value).replace(/[\r\n]+/g, " ");
}

// =============================================================================
// Drafts & creation
// =============================================================================

export type ListDraftsResult =
  | { error: string }
  | { ok: true; drafts: PayoutDraft[] };

/**
 * Unsettled orders grouped by place — the amount each merchant is currently
 * owed but hasn't been put into a payout yet. Optional half-open `[from, to)`
 * window narrows the orders considered.
 */
export async function listPayoutDrafts(
  ctx: PayoutContext,
  range?: { from?: string; to?: string },
): Promise<ListDraftsResult> {
  try {
    const drafts = await client(ctx).listPayoutDrafts(
      range?.from || range?.to
        ? {
            ...(range.from ? { from: toRfc3339(range.from) } : {}),
            ...(range.to ? { to: toRfc3339(range.to) } : {}),
          }
        : undefined,
    );
    return { ok: true, drafts };
  } catch (e) {
    console.error("[payout] listPayoutDrafts failed", logSafe(range ?? null), e);
    return { error: toMessage(e, err(ctx, "previewFailed")) };
  }
}

export type PreviewPayoutResult =
  | { error: string }
  | {
      ok: true;
      orderCount: number;
      total: string;
      fees: string;
      net: string;
    };

export async function previewPayoutDraft(
  ctx: PayoutContext,
  input: { placeId: string; from: string; to: string },
): Promise<PreviewPayoutResult> {
  const parsed = PayoutRangeSchema.safeParse(input);
  if (!parsed.success) {
    return { error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.previewFailed`) };
  }

  try {
    const preview = await client(ctx).previewPayoutDraft({
      placeId: parsed.data.placeId,
      from: toRfc3339(parsed.data.from),
      to: toRfc3339(parsed.data.to),
    });
    return {
      ok: true,
      orderCount: preview.orderCount,
      total: preview.total,
      fees: preview.fees,
      net: preview.net,
    };
  } catch (e) {
    console.error("[payout] previewPayoutDraft failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "previewFailed")) };
  }
}

export type CreatePayoutResult =
  | { error: string }
  | { ok: true; payoutId: string; orderCount: number; net: string };

export async function createPayout(
  ctx: PayoutContext,
  input: { placeId: string; from: string; to: string },
): Promise<CreatePayoutResult> {
  const parsed = PayoutRangeSchema.safeParse(input);
  if (!parsed.success) {
    return { error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.createFailed`) };
  }

  try {
    const created = await client(ctx).createPayout({
      placeId: parsed.data.placeId,
      from: toRfc3339(parsed.data.from),
      to: toRfc3339(parsed.data.to),
    });
    revalidatePath("/payments");
    return {
      ok: true,
      payoutId: created.payoutId,
      orderCount: created.orderCount,
      net: created.net,
    };
  } catch (e) {
    console.error("[payout] createPayout failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "createFailed")) };
  }
}

// =============================================================================
// Status & listing
// =============================================================================

export type PayoutStatusResult =
  | { error: string }
  | { ok: true; status: PayoutStatus; detail: PayoutStatusDetail };

/**
 * Live status. Reading it self-heals on CP's side (a signed payout flips to
 * complete and the merchant email goes out), so this is also the "nudge
 * settlement forward" call.
 */
export async function getPayoutStatus(
  ctx: PayoutContext,
  payoutId: string,
  opts?: { redirectUrl?: string },
): Promise<PayoutStatusResult> {
  try {
    const detail = await client(ctx).getPayoutStatus(payoutId, liveOpts(ctx, opts));
    revalidatePath(`/payments/payouts/${payoutId}`);
    return { ok: true, status: detail.status, detail };
  } catch (e) {
    console.error("[payout] getPayoutStatus failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
}

export type PayoutListState = "pending" | "completed" | "all";

export type ListPayoutsResult =
  | { error: string }
  | { ok: true; payouts: Payout[] };

export async function listPayouts(
  ctx: PayoutContext,
  state: PayoutListState,
): Promise<ListPayoutsResult> {
  const c = client(ctx);
  try {
    const [pending, completed] = await Promise.all([
      state === "completed" ? Promise.resolve([]) : c.listPendingPayouts(),
      state === "pending" ? Promise.resolve([]) : c.listCompletedPayouts(),
    ]);
    return { ok: true, payouts: [...pending, ...completed] };
  } catch (e) {
    console.error("[payout] listPayouts failed", logSafe(state), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
}

export type ExportPayoutsResult =
  | { error: string }
  | ({ ok: true } & PayoutExportFile);

/**
 * The accounting export: every payout whose settlement period starts inside the
 * inclusive `[from, to]` day range, as a spreadsheet-ready CSV. All statuses
 * are included — the file's `status` column is what tells "reversé" from "à
 * reverser" (see ./export.ts for the date/status/format reasoning).
 *
 * Driven by the fund-host route handler `app/api/payouts/export`. The fund
 * arrives in `ctx`, never from the request, like every other operation here.
 */
export async function exportPayoutsCsv(
  ctx: PayoutContext,
  input: { from: string; to: string; locale: string },
): Promise<ExportPayoutsResult> {
  const parsed = PayoutExportRangeSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.exportFailed`),
    };
  }

  // Not via listPayouts(ctx, "all"): its failure message is about reading a
  // status, which reads as a non-sequitur to someone who asked for a file.
  const c = client(ctx);
  let payouts: Payout[];
  try {
    payouts = await listAllPayouts(c);
  } catch (e) {
    console.error("[payout] exportPayoutsCsv failed", logSafe(parsed.data), e);
    return { error: toMessage(e, err(ctx, "exportFailed")) };
  }

  return {
    ok: true,
    ...buildPayoutExportCsv({
      payouts,
      range: parsed.data,
      fundDomain: ctx.fund.domain,
      locale: input.locale,
      t: ctx.t,
    }),
  };
}

/** Both lifecycle halves of the payout list, in one array. */
async function listAllPayouts(c: CitizenPayClient): Promise<Payout[]> {
  const [pending, completed] = await Promise.all([
    c.listPendingPayouts(),
    c.listCompletedPayouts(),
  ]);
  return [...pending, ...completed];
}

export type ExportPayoutOrdersResult =
  | { error: string }
  | ({ ok: true } & PayoutOrderExportFile);

// How many payouts' order lists are fetched at once. An admin export of a
// quarter can cover a few hundred payouts and each one is its own paginated
// CitizenPay call, so they can't go out serially; nor can they all go out at
// once, which would hammer the treasury API from a single request. A small
// fixed pool is the middle ground.
const EXPORT_ORDERS_CONCURRENCY = 4;

/**
 * The transaction-level accounting export: one row per order inside every
 * payout the recap ({@link exportPayoutsCsv}) selects for the same range. Same
 * range semantics — the payout is the accounting unit, so its orders are never
 * re-filtered by their own dates (see ./order-export.ts).
 *
 * Fails whole rather than shipping a partial file: an accounting export that
 * silently dropped a merchant's transactions is worse than a retry, so any
 * payout whose orders can't be read — or is so large that the pager truncates
 * it — aborts the download with a translated error.
 *
 * Driven by the fund-host route handler `app/api/payouts/export/orders`. The
 * fund arrives in `ctx`, never from the request.
 */
export async function exportPayoutOrdersCsv(
  ctx: PayoutContext,
  input: { from: string; to: string; locale: string },
): Promise<ExportPayoutOrdersResult> {
  const parsed = PayoutExportRangeSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.exportFailed`),
    };
  }

  const c = client(ctx);
  let selected: Payout[];
  try {
    selected = selectPayoutsForExport(await listAllPayouts(c), parsed.data);
  } catch (e) {
    console.error(
      "[payout] exportPayoutOrdersCsv list failed",
      logSafe(parsed.data),
      e,
    );
    return { error: toMessage(e, err(ctx, "exportFailed")) };
  }

  const entries: PayoutOrderExportEntry[] = new Array(selected.length);
  let failure: { error: string } | null = null;
  let cursor = 0;

  const worker = async () => {
    while (failure === null) {
      const index = cursor++;
      const payout = selected[index];
      if (!payout) return;
      try {
        const loaded = await loadAllPayoutOrders(c, payout.id);
        if (loaded.truncated) {
          console.error(
            "[payout] exportPayoutOrdersCsv truncated",
            logSafe(payout.id),
          );
          failure ??= { error: err(ctx, "exportOrdersTruncated") };
          return;
        }
        entries[index] = { payout, orders: loaded.orders };
      } catch (e) {
        console.error(
          "[payout] exportPayoutOrdersCsv orders failed",
          logSafe(payout.id),
          e,
        );
        failure ??= { error: toMessage(e, err(ctx, "exportOrdersFailed")) };
        return;
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(EXPORT_ORDERS_CONCURRENCY, selected.length) },
      worker,
    ),
  );
  if (failure) return failure;

  return {
    ok: true,
    ...buildPayoutOrderExportCsv({
      entries,
      range: parsed.data,
      fundDomain: ctx.fund.domain,
      locale: input.locale,
      t: ctx.t,
    }),
  };
}

export type PayoutDetailResult =
  | { error: string }
  | {
      ok: true;
      payout: Payout;
      liveStatus: PayoutStatus;
      /** Ponto signing link — only while `payment-pending`. */
      signingUrl: string | null;
      feeTransferPending: boolean;
      feeTransferTxHash: string | null;
      /** In-flight burn claim (a burn started, nothing recorded yet). */
      burnClaim: PayoutBurnClaim | null;
      /** The api's authoritative "burn recorded" (citizenpay/api#275), from
       *  the detail or the status; undefined on an older api. */
      burned: boolean | undefined;
    };

/**
 * Totals + live lifecycle for one payout. `redirectUrl` (an https URL Ponto
 * sends the operator back to after signing) is what makes CP mint the signing
 * link, so pass it whenever the caller wants to surface one.
 */
export async function getPayoutDetail(
  ctx: PayoutContext,
  payoutId: string,
  opts?: { redirectUrl?: string },
): Promise<PayoutDetailResult> {
  const c = client(ctx);
  let payout: Payout;
  try {
    payout = await c.getPayout(payoutId);
  } catch (e) {
    console.error("[payout] getPayout failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "payoutNotFound")) };
  }

  // A status read that fails shouldn't lose the totals we already have — fall
  // back to the stored status the detail endpoint carries.
  let live: PayoutStatusDetail | null = null;
  try {
    live = await c.getPayoutStatus(payoutId, liveOpts(ctx, opts));
  } catch (e) {
    console.warn("[payout] getPayoutStatus (detail) failed", logSafe(payoutId), e);
  }

  return {
    ok: true,
    payout,
    liveStatus: live?.status ?? payout.status,
    signingUrl: live?.signingUrl ?? null,
    feeTransferPending: live?.feeTransferPending ?? payout.feeTransferPending,
    feeTransferTxHash: live?.feeTransferTxHash ?? payout.feeTransferTxHash,
    burnClaim: live ? live.burnClaim : payout.burnClaim,
    burned: burnedFromReads(payout, live),
  };
}

// =============================================================================
// Orders
// =============================================================================

const ORDERS_PAGE_LIMIT = 50; // CP caps the orders endpoint at 50
const MAX_ORDER_PAGES = 40; // safety cap → up to 2000 orders

export type AllPayoutOrders = {
  orders: PayoutOrder[];
  placeAccountAddress: string | null;
  truncated: boolean;
};

/**
 * Every order in a payout, paged to completion. Takes the CP client rather
 * than a context so the page loaders (which key their `cache()` on primitive
 * fund fields) can reuse it. Throws — callers decide how to degrade.
 */
export async function loadAllPayoutOrders(
  c: CitizenPayClient,
  payoutId: string,
): Promise<AllPayoutOrders> {
  const orders: PayoutOrder[] = [];
  let placeAccountAddress: string | null = null;
  let offset = 0;
  let truncated = false;
  for (let i = 0; i < MAX_ORDER_PAGES; i++) {
    const page = await c.getPayoutOrders(payoutId, {
      limit: ORDERS_PAGE_LIMIT,
      offset,
    });
    orders.push(...page.orders);
    placeAccountAddress = page.placeAccountAddress ?? placeAccountAddress;
    offset += page.orders.length;
    if (page.orders.length < ORDERS_PAGE_LIMIT) break;
    if (i === MAX_ORDER_PAGES - 1) truncated = true;
  }
  return { orders, placeAccountAddress, truncated };
}

export type ClassifiedOrder = PayoutOrder & {
  /** "confirmed" once its settlement hash resolves to a mined, non-reverted tx. */
  verification: "confirmed" | "unconfirmed";
};

export type ClassifyOrdersResult =
  | { error: string }
  | {
      ok: true;
      confirmed: ClassifiedOrder[];
      issues: ClassifiedOrder[];
      placeAccountAddress: string | null;
      truncated: boolean;
    };

/**
 * The dashboard's Confirmed / Issues split, server-side. An order is confirmed
 * when its status is settleable on-chain, it carries a settlement hash, and
 * that hash has a successful receipt — or when it is an adjustment leg with no
 * hash (a refund the api booked against a refunded sale: a ledger entry, see
 * initialVerification). Everything else is an issue to fix. Once the payout
 * leaves `pending` the orders are locked in — no verification runs and they
 * all read as confirmed, same as the detail page.
 */
export async function classifyPayoutOrders(
  ctx: PayoutContext,
  payoutId: string,
  opts?: { settled?: boolean },
): Promise<ClassifyOrdersResult> {
  let loaded: AllPayoutOrders;
  try {
    loaded = await loadAllPayoutOrders(client(ctx), payoutId);
  } catch (e) {
    console.error("[payout] loadAllPayoutOrders failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "ordersFailed")) };
  }

  const settled = opts?.settled ?? false;
  const chainId = ctx.fund.tokenChainId;
  const checkable = settled
    ? []
    : loaded.orders.filter((o) => initialVerification(o) === "check");

  let receipts = new Map<string, TxReceipt>();
  if (checkable.length > 0) {
    try {
      receipts = await resolveOrderReceipts({
        chainId,
        hashes: checkable.map((o) => o.txHash as string),
      });
    } catch (e) {
      // A receipt lookup failure means "unverified", not "no orders" — the
      // orders still come back, just all in Issues.
      console.warn("[payout] resolveOrderReceipts failed", logSafe(payoutId), e);
    }
  }

  const confirmed: ClassifiedOrder[] = [];
  const issues: ClassifiedOrder[] = [];
  for (const order of loaded.orders) {
    const kind = initialVerification(order);
    const ok =
      settled ||
      kind === "ledger" ||
      (kind === "check" &&
        receipts.get(order.txHash as string)?.status === "success");
    const classified: ClassifiedOrder = {
      ...order,
      verification: ok ? "confirmed" : "unconfirmed",
    };
    (ok ? confirmed : issues).push(classified);
  }

  return {
    ok: true,
    confirmed,
    issues,
    placeAccountAddress: loaded.placeAccountAddress,
    truncated: loaded.truncated,
  };
}

// =============================================================================
// Order reconciliation — fix unsettled orders, then tell CP
// =============================================================================
// CP does NOT mint/burn. When a pending payout has an order with no settled
// on-chain tx, we fix it with the fund's own minter wallet, reproducing exactly
// what a real payment would have left behind:
//   - payer account     → burn `total` from the payer, then mint `net` to the place;
//   - no payer account  → mint `net` to the place (nothing to burn).
//
// `net` here is the order's WALLET CREDIT — `total − fees`, where `fees` is the
// processor's commission withheld at source. Those tokens are never minted
// because that money never reached us: the payer's `total` includes them, the
// place's credit doesn't, and the difference is the processor's, not ours.
//
// The platform's own cut (`payoutFee`) is deliberately NOT withheld here. It is
// minted into the place's wallet along with the rest of the credit and stays
// there until the payout-level fee sweep moves it to the treasury — so the
// treasury keeps nothing at mint time. See burnPayout below for the other half.
//
// We then POST the resulting mint tx hash back so CP re-runs its confirmation
// lifecycle.

export type FixOrderResult = { error: string } | { ok: true; txHash: string };

export async function fixOrder(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    orderId: number;
    account: string | null; // payer; null ⇒ mint-only
    placeAccount: string | null; // mint destination
    total: string; // EUR decimal — burned from the payer
    net: string; // EUR decimal (total − source-withheld fees) — minted to the place
    // When set, the order is already settled on-chain: skip the burn/mint and
    // just record this operator-supplied hash on the order. No place account or
    // payer balance is needed in this mode.
    txHash?: string | null;
  },
): Promise<FixOrderResult> {
  // Manual reconciliation: record an existing settlement hash without moving
  // any tokens. Re-validate the shape the client checked (don't trust it).
  const manualHash = input.txHash?.trim();
  if (manualHash) {
    if (!TX_HASH.test(manualHash)) return { error: err(ctx, "txHashInvalid") };
    try {
      await client(ctx).recordOrderTxHash(
        input.payoutId,
        input.orderId,
        manualHash,
      );
    } catch (e) {
      // Coerce the request-derived id to a number before logging so it can't
      // carry injected newlines into the log (CodeQL js/log-injection).
      console.error(
        "[payout] recordOrderTxHash (manual) failed",
        Number(input.orderId),
        e,
      );
      return { error: toMessage(e, err(ctx, "recordFailed")) };
    }
    revalidatePath(`/payments/payouts/${input.payoutId}`);
    return { ok: true, txHash: manualHash };
  }

  if (!input.placeAccount) return { error: err(ctx, "noPlaceAccount") };

  const direct = { fund: ctx.fund, userId: ctx.userId, t: ctx.t };

  // Burn the full total from the payer first (when there is one), then credit
  // the place its net. The difference is the processor's commission, which
  // never existed as tokens on our side. A mint failure after a successful burn
  // is surfaced with the hash so the operator can recover.
  if (input.account) {
    const burn = await burnDirect(
      direct,
      { from: input.account, amount: input.total },
      { trigger: ANNOTATION_TRIGGERS.orderSettlementBurn },
    );
    if ("error" in burn) return { error: burn.error };
  }

  const mint = await mintDirect(
    direct,
    { to: input.placeAccount, amount: input.net },
    { trigger: ANNOTATION_TRIGGERS.orderSettlementMint },
  );
  if ("error" in mint) return { error: mint.error };

  // Record the mint hash so CP confirms it. If this fails the funds have
  // already moved — surface the hash so the operator doesn't re-mint.
  try {
    await client(ctx).recordOrderTxHash(
      input.payoutId,
      input.orderId,
      mint.txHash,
    );
  } catch (e) {
    console.error("[payout] recordOrderTxHash failed", Number(input.orderId), e);
    return { error: `${toMessage(e, err(ctx, "recordFailed"))} (tx ${mint.txHash})` };
  }

  revalidatePath(`/payments/payouts/${input.payoutId}`);
  return { ok: true, txHash: mint.txHash };
}

export type ArchiveOrderResult =
  | { error: string }
  | { ok: true; payout: ArchivedPayout };

// Why an order must not be archived, as an error key under ERR, or null when
// it may be. Archiving sets the order `archived` on CP's side and recomputes
// the payout from what is left, so an adjustment leg (refund / correction /
// topup — the subtract side of the payout math) must never go: the payout
// would then pay the merchant for a sale the customer got refunded, and the
// place's balance would no longer cover the burn. Fails closed: an order we
// could not see (the list is capped at MAX_ORDER_PAGES) is not archived either.
type ArchiveBlockers = Map<number, "archiveAdjustmentLeg" | "archiveUnknownOrder">;

async function archiveBlockers(
  c: CitizenPayClient,
  payoutId: string,
  orderIds: number[],
): Promise<ArchiveBlockers> {
  const loaded = await loadAllPayoutOrders(c, payoutId);
  const byId = new Map(loaded.orders.map((o) => [o.id, o]));
  const out: ArchiveBlockers = new Map();
  for (const id of orderIds) {
    const order = byId.get(id);
    if (!order) {
      // Not in the pages we read: let CP answer ("not in payout") unless the
      // list was cut short, in which case we genuinely don't know what it is.
      if (loaded.truncated) out.set(id, "archiveUnknownOrder");
    } else if (isAdjustmentLeg(order.status)) {
      out.set(id, "archiveAdjustmentLeg");
    }
  }
  return out;
}

export async function archiveOrder(
  ctx: PayoutContext,
  input: { payoutId: string; orderId: number },
): Promise<ArchiveOrderResult> {
  try {
    const blocked = (
      await archiveBlockers(client(ctx), input.payoutId, [input.orderId])
    ).get(input.orderId);
    if (blocked) return { error: err(ctx, blocked) };
    const payout = await client(ctx).archiveOrder(input.payoutId, input.orderId);
    revalidatePath(`/payments/payouts/${input.payoutId}`);
    return { ok: true, payout };
  } catch (e) {
    console.error("[payout] archiveOrder failed", Number(input.orderId), e);
    return { error: toMessage(e, err(ctx, "archiveFailed")) };
  }
}

// Archive a batch of orders. Best-effort: every order is attempted and reported
// per-order, one failure never aborts the rest. Revalidates once at the end.
export async function archiveOrders(
  ctx: PayoutContext,
  input: { payoutId: string; orderIds: number[] },
): Promise<ArchiveOrdersItemResult[]> {
  const c = client(ctx);
  const results: ArchiveOrdersItemResult[] = [];
  let blockers: ArchiveBlockers;
  try {
    blockers = await archiveBlockers(c, input.payoutId, input.orderIds);
  } catch (e) {
    // Can't tell a leg from a sale: archive nothing rather than guess.
    console.error("[payout] archiveOrders: order check failed", logSafe(input.payoutId), e);
    const error = toMessage(e, err(ctx, "ordersFailed"));
    return input.orderIds.map((orderId) => ({ orderId, ok: false, error }));
  }
  for (const orderId of input.orderIds) {
    const blocked = blockers.get(orderId);
    if (blocked) {
      results.push({ orderId, ok: false, error: err(ctx, blocked) });
      continue;
    }
    try {
      await c.archiveOrder(input.payoutId, orderId);
      results.push({ orderId, ok: true });
    } catch (e) {
      console.error("[payout] archiveOrders: archive failed", Number(orderId), e);
      results.push({
        orderId,
        ok: false,
        error: toMessage(e, err(ctx, "archiveFailed")),
      });
    }
  }
  revalidatePath(`/payments/payouts/${input.payoutId}`);
  return results;
}

// Auto-match a batch of orders against their payers' on-chain transfers and
// record the settling hash where exactly one matches (amount = order total,
// same UTC calendar day). No tokens are minted or burned — this only records an
// already-existing on-chain hash. Bank-paid orders (no payer account) come back
// "noaccount" and stay in Issues.
export async function autoMatchPayerTransfers(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    orders: {
      orderId: number;
      account: string | null;
      total: string;
      completedAt: string | null;
    }[];
  },
): Promise<AutoMatchResult[]> {
  const { fund } = ctx;

  // No token config → we can't read on-chain transfers at all.
  if (!fund.tokenAddress) {
    return input.orders.map((o) => ({
      orderId: o.orderId,
      status: "unavailable" as const,
    }));
  }
  const tokenAddress = fund.tokenAddress;
  const chainId = fund.tokenChainId;
  const c = client(ctx);

  // Load each distinct payer's transfers at most once — a payer with several
  // orders in the same payout shouldn't trigger a fetch per order.
  const transfersByAccount = new Map<string, MatchTransfer[]>();
  async function loadTransfers(account: string): Promise<MatchTransfer[]> {
    const cached = transfersByAccount.get(account);
    if (cached) return cached;
    const { transfers } = await listTransfersForAccount({
      chainId,
      contractAddress: tokenAddress,
      account,
      pageSize: 100,
    });
    const normalised: MatchTransfer[] = transfers.map((tx) => ({
      hash: tx.hash,
      amount: formatTokenAmount(tx.rawValue, fund.tokenDecimals),
      date: tx.blockTimestamp,
      direction: tx.from.toLowerCase() === account ? "out" : "in",
    }));
    transfersByAccount.set(account, normalised);
    return normalised;
  }

  const results: AutoMatchResult[] = [];
  for (const order of input.orders) {
    if (!order.account) {
      results.push({ orderId: order.orderId, status: "noaccount" });
      continue;
    }
    const account = order.account.toLowerCase();
    try {
      const transfers = await loadTransfers(account);
      const match = matchPayerTransfer(
        { total: order.total, completedAt: order.completedAt },
        transfers,
      );
      if (match.status !== "fixed") {
        results.push({ orderId: order.orderId, status: match.status });
        continue;
      }
      // Exactly one settling transfer — record its hash, same path as the
      // per-order manual fix. Nothing moves on-chain.
      await c.recordOrderTxHash(input.payoutId, order.orderId, match.txHash!);
      results.push({
        orderId: order.orderId,
        status: "fixed",
        txHash: match.txHash,
      });
    } catch (e) {
      console.error(
        "[payout] autoMatchPayerTransfers failed",
        Number(order.orderId),
        e,
      );
      results.push({ orderId: order.orderId, status: "error" });
    }
  }

  revalidatePath(`/payments/payouts/${input.payoutId}`);
  return results;
}

// -----------------------------------------------------------------------------
// Terminal orders — auto-match the place's own mints / burns
// -----------------------------------------------------------------------------
// Terminal orders have no payer account; they settle by minting the order `net`
// to the place. When those mints were submitted through a different bundler our
// bundler can't resolve the recorded UserOp hash, so the order shows unconfirmed
// even though the tokens landed. We find the real transfer on the place account
// (exact amount + nearest timestamp, consumed once) and record its real tx hash
// — which also self-heals verification (a real tx resolves via the chain RPC).

// How close (ms) a mint's block time must be to the order's completion to count
// as its settlement. Orders and mints are matched on the same calendar day; we
// walk the place's transfers back a day past the earliest order to be safe.
const PLACE_MINT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
// Bound the transfer walk so a very active place can't run the plan unbounded.
const PLACE_MINT_MAX_PAGES = 50;
const PLACE_MINT_PAGE_SIZE = 100;

// Diagnostic surfaced to the client so a "nothing matched" run can be inspected
// from the browser console without digging Vercel logs.
export type PlanPlaceMintsDebug = {
  placeAccount: string | null;
  hasTokenConfig: boolean;
  tokenDecimals: number | null;
  orders: number;
  incoming: number;
  matched: number;
  truncated: boolean;
  sampleNets: string[];
  sampleAmounts: { amount: string; date: string | null }[];
};

export type PlanPlaceMintsResult =
  | { status: "unavailable"; debug: PlanPlaceMintsDebug }
  | {
      status: "ok";
      matched: { orderId: number; txHash: string }[];
      unmatched: number[];
      // The transfer walk hit its page cap before covering the whole range, so
      // some orders may be unmatched only because their transfer wasn't loaded.
      truncated: boolean;
      debug: PlanPlaceMintsDebug;
    };

// Shared place-side transfer load for both plans. Resolves the place account
// (CP re-fetch + the caller-supplied fallback), bounds the query to the block
// range covering the orders' days, and walks one direction of the place's
// transfers in that window. `in` gathers mints (paid terminal + `refunded`
// orders); `out` gathers burns (`refund` orders).
async function loadPlaceTransfersForPlan(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    placeAccount?: string | null;
    anchors: (string | null)[];
    direction: "in" | "out";
  },
): Promise<{
  place: string | null;
  hasTokenConfig: boolean;
  transfers: MatchTransfer[];
  truncated: boolean;
}> {
  const { fund } = ctx;
  if (!fund.tokenAddress) {
    return { place: null, hasTokenConfig: false, transfers: [], truncated: false };
  }
  const tokenAddress = fund.tokenAddress;
  const chainId = fund.tokenChainId;
  const c = client(ctx);

  // The place account rides on the orders-page envelope (same read burnPayout /
  // fixOrder use).
  let placeAccount: string | null = null;
  try {
    const page = await c.getPayoutOrders(input.payoutId, { limit: 1 });
    placeAccount = page.placeAccountAddress ?? null;
  } catch (e) {
    console.error("[payout] planPlaceMatches: resolve place failed", e);
  }
  // Fall back to the account the caller already resolved (the per-call read
  // above is occasionally empty). Both originate server-side from CP.
  if (!placeAccount && input.placeAccount) {
    placeAccount = input.placeAccount;
  }
  if (!placeAccount) {
    return { place: null, hasTokenConfig: true, transfers: [], truncated: false };
  }
  const place = placeAccount.toLowerCase();

  const orderTimes = input.anchors
    .map((a) => (a ? Date.parse(a) : NaN))
    .filter((t) => !Number.isNaN(t));
  const minTime = orderTimes.length ? Math.min(...orderTimes) : Date.now();
  const maxTime = orderTimes.length ? Math.max(...orderTimes) : Date.now();

  const transfers: MatchTransfer[] = [];
  let truncated = false;
  try {
    // Cover the full days of the earliest/latest order, with a lookback margin.
    const range = await estimateBlockRange({
      chainId,
      fromMs: minTime - PLACE_MINT_LOOKBACK_MS,
      toMs: maxTime + PLACE_MINT_LOOKBACK_MS,
    });
    if (!range) throw new Error("could not estimate block range");

    let cursor: string | null = null;
    let pages = 0;
    do {
      const { transfers: page, nextPageKey }: ListTransfersResult =
        input.direction === "in"
          ? await listIncomingTransfersInRange({
              chainId,
              contractAddress: tokenAddress,
              toAccount: place,
              fromBlock: range.fromBlock,
              toBlock: range.toBlock,
              pageSize: PLACE_MINT_PAGE_SIZE,
              cursor,
            })
          : await listOutgoingTransfersInRange({
              chainId,
              contractAddress: tokenAddress,
              fromAccount: place,
              fromBlock: range.fromBlock,
              toBlock: range.toBlock,
              pageSize: PLACE_MINT_PAGE_SIZE,
              cursor,
            });
      for (const tx of page) {
        // Prefer Alchemy's decimal `value` (computed with the token's real
        // on-chain decimals) so a mis-cached fund.tokenDecimals can't scale the
        // amount wrong; fall back to formatting the raw value only if absent.
        transfers.push({
          hash: tx.hash,
          amount:
            tx.value != null
              ? String(tx.value)
              : formatTokenAmount(tx.rawValue, fund.tokenDecimals),
          date: tx.blockTimestamp,
          direction: input.direction,
        });
      }
      cursor = nextPageKey;
      pages += 1;
      if (pages >= PLACE_MINT_MAX_PAGES) {
        truncated = cursor != null;
        break;
      }
    } while (cursor != null);
  } catch (e) {
    console.error("[payout] planPlaceMatches: transfer load failed", e);
    // Match on whatever we gathered rather than failing the whole batch.
    truncated = true;
  }

  return { place, hasTokenConfig: true, transfers, truncated };
}

// Terminal (paid, no-payer) and `refunded` orders: match each order's `net`
// against an incoming mint on the place account.
export async function planPlaceMintMatches(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    placeAccount?: string | null;
    orders: {
      orderId: number;
      net: string;
      createdAt: string | null;
      completedAt: string | null;
    }[];
  },
): Promise<PlanPlaceMintsResult> {
  const sampleNets = input.orders.slice(0, 5).map((o) => o.net);

  const load = await loadPlaceTransfersForPlan(ctx, {
    payoutId: input.payoutId,
    placeAccount: input.placeAccount,
    anchors: input.orders.map((o) => o.createdAt ?? o.completedAt),
    direction: "in",
  });
  if (!load.hasTokenConfig || load.place == null) {
    return {
      status: "unavailable",
      debug: {
        placeAccount: load.place,
        hasTokenConfig: load.hasTokenConfig,
        tokenDecimals: ctx.fund.tokenDecimals,
        orders: input.orders.length,
        incoming: 0,
        matched: 0,
        truncated: false,
        sampleNets,
        sampleAmounts: [],
      },
    };
  }

  const { matched, unmatched } = assignPlaceMints(input.orders, load.transfers);
  const debug: PlanPlaceMintsDebug = {
    placeAccount: load.place,
    hasTokenConfig: true,
    tokenDecimals: ctx.fund.tokenDecimals,
    orders: input.orders.length,
    incoming: load.transfers.length,
    matched: matched.length,
    truncated: load.truncated,
    sampleNets,
    sampleAmounts: load.transfers
      .slice(0, 5)
      .map((t) => ({ amount: t.amount, date: t.date })),
  };
  console.log("[payout] planPlaceMint diag", logSafe(debug));
  return { status: "ok", matched, unmatched, truncated: load.truncated, debug };
}

// `refund` orders: match each order's `total` (fees included) against an
// outgoing burn from the place account. Mirror of planPlaceMintMatches,
// walking outgoing transfers instead of incoming.
export async function planPlaceBurnMatches(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    placeAccount?: string | null;
    orders: {
      orderId: number;
      total: string;
      createdAt: string | null;
      completedAt: string | null;
    }[];
  },
): Promise<PlanPlaceMintsResult> {
  const sampleNets = input.orders.slice(0, 5).map((o) => o.total);

  const load = await loadPlaceTransfersForPlan(ctx, {
    payoutId: input.payoutId,
    placeAccount: input.placeAccount,
    anchors: input.orders.map((o) => o.createdAt ?? o.completedAt),
    direction: "out",
  });
  if (!load.hasTokenConfig || load.place == null) {
    return {
      status: "unavailable",
      debug: {
        placeAccount: load.place,
        hasTokenConfig: load.hasTokenConfig,
        tokenDecimals: ctx.fund.tokenDecimals,
        orders: input.orders.length,
        incoming: 0,
        matched: 0,
        truncated: false,
        sampleNets,
        sampleAmounts: [],
      },
    };
  }

  const { matched, unmatched } = assignPlaceBurns(input.orders, load.transfers);
  const debug: PlanPlaceMintsDebug = {
    placeAccount: load.place,
    hasTokenConfig: true,
    tokenDecimals: ctx.fund.tokenDecimals,
    orders: input.orders.length,
    // `incoming` counts the loaded pool regardless of direction (here: burns).
    incoming: load.transfers.length,
    matched: matched.length,
    truncated: load.truncated,
    sampleNets,
    sampleAmounts: load.transfers
      .slice(0, 5)
      .map((t) => ({ amount: t.amount, date: t.date })),
  };
  console.log("[payout] planPlaceBurn diag", logSafe(debug));
  return { status: "ok", matched, unmatched, truncated: load.truncated, debug };
}

// Bulk-record already-resolved (orderId, txHash) pairs. Best-effort, per-order
// results, one revalidate at the end. The hash is re-checked here (don't trust
// the caller) before it hits CP.
export async function recordOrderHashes(
  ctx: PayoutContext,
  input: { payoutId: string; entries: { orderId: number; txHash: string }[] },
): Promise<ArchiveOrdersItemResult[]> {
  const c = client(ctx);
  const results: ArchiveOrdersItemResult[] = [];
  for (const entry of input.entries) {
    const hash = entry.txHash.trim();
    if (!TX_HASH.test(hash)) {
      results.push({
        orderId: entry.orderId,
        ok: false,
        error: err(ctx, "txHashInvalid"),
      });
      continue;
    }
    try {
      await c.recordOrderTxHash(input.payoutId, entry.orderId, hash);
      results.push({ orderId: entry.orderId, ok: true });
    } catch (e) {
      console.error("[payout] recordOrderHashes failed", Number(entry.orderId), e);
      results.push({
        orderId: entry.orderId,
        ok: false,
        error: toMessage(e, err(ctx, "recordFailed")),
      });
    }
  }
  revalidatePath(`/payments/payouts/${input.payoutId}`);
  return results;
}

// -----------------------------------------------------------------------------
// One-shot auto-match over a whole batch
// -----------------------------------------------------------------------------
// The dashboard drives the three matchers from the client so it can render a
// progress bar; a non-interactive caller (MCP) wants one call. Same routing
// (services/payout/match.ts::autoMatchRoute) and the same consume-once place
// plans, run server-side end to end.

export type AutoMatchOrderInput = {
  id: number;
  status: string;
  account: string | null;
  total: string;
  net: string;
  completedAt: string | null;
  createdAt: string | null;
};

export type AutoMatchBatchResult = {
  fixed: { orderId: number; txHash: string }[];
  /** Orders left in Issues, with why: nomatch | ambiguous | error | unavailable | truncated. */
  unresolved: { orderId: number; reason: string }[];
};

export async function autoMatchOrders(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    orders: AutoMatchOrderInput[];
    placeAccount?: string | null;
  },
): Promise<AutoMatchBatchResult> {
  const fixed: { orderId: number; txHash: string }[] = [];
  const unresolved: { orderId: number; reason: string }[] = [];

  const payerOrders = input.orders.filter((o) => autoMatchRoute(o) === "payer");
  const mintOrders = input.orders.filter((o) => autoMatchRoute(o) === "place-mint");
  const burnOrders = input.orders.filter((o) => autoMatchRoute(o) === "place-burn");

  if (payerOrders.length > 0) {
    const results = await autoMatchPayerTransfers(ctx, {
      payoutId: input.payoutId,
      orders: payerOrders.map((o) => ({
        orderId: o.id,
        account: o.account,
        total: o.total,
        completedAt: o.completedAt,
      })),
    });
    for (const r of results) {
      if (r.status === "fixed" && r.txHash) {
        fixed.push({ orderId: r.orderId, txHash: r.txHash });
      } else {
        unresolved.push({ orderId: r.orderId, reason: r.status });
      }
    }
  }

  // Record the pairs a place plan resolved and roll the outcome up. Shared by
  // the mint and burn plans, which only differ in the direction they walk.
  const applyPlan = async (plan: PlanPlaceMintsResult, batch: AutoMatchOrderInput[]) => {
    if (plan.status !== "ok") {
      for (const o of batch) unresolved.push({ orderId: o.id, reason: "unavailable" });
      return;
    }
    // Unmatched: attribute to "truncated" when the walk was capped (their
    // transfer may just not have been loaded), otherwise a genuine no-match.
    for (const orderId of plan.unmatched) {
      unresolved.push({ orderId, reason: plan.truncated ? "truncated" : "nomatch" });
    }
    if (plan.matched.length === 0) return;
    const results = await recordOrderHashes(ctx, {
      payoutId: input.payoutId,
      entries: plan.matched,
    });
    const hashById = new Map(plan.matched.map((m) => [m.orderId, m.txHash]));
    for (const r of results) {
      if (r.ok) {
        fixed.push({ orderId: r.orderId, txHash: hashById.get(r.orderId) ?? "" });
      } else {
        unresolved.push({ orderId: r.orderId, reason: "error" });
      }
    }
  };

  if (mintOrders.length > 0) {
    const plan = await planPlaceMintMatches(ctx, {
      payoutId: input.payoutId,
      placeAccount: input.placeAccount,
      orders: mintOrders.map((o) => ({
        orderId: o.id,
        net: o.net,
        createdAt: o.createdAt,
        completedAt: o.completedAt,
      })),
    });
    await applyPlan(plan, mintOrders);
  }

  if (burnOrders.length > 0) {
    const plan = await planPlaceBurnMatches(ctx, {
      payoutId: input.payoutId,
      placeAccount: input.placeAccount,
      orders: burnOrders.map((o) => ({
        orderId: o.id,
        total: o.total,
        createdAt: o.createdAt,
        completedAt: o.completedAt,
      })),
    });
    await applyPlan(plan, burnOrders);
  }

  return { fixed, unresolved };
}

// =============================================================================
// Manual order creation — add an off-CP amount to a pending payout
// =============================================================================

export type CreatePayoutOrderResult =
  | { error: string }
  // Order created AND its net minted to the place (txHash recorded).
  | { ok: true; order: PayoutOrder; payout: ArchivedPayout; txHash: string }
  // Order created but the automatic mint failed — it lands in "Issues" for a
  // manual Fix. `mintError` explains why so the operator isn't left guessing.
  | { ok: true; order: PayoutOrder; payout: ArchivedPayout; mintError: string };

export async function createPayoutOrder(
  ctx: PayoutContext,
  input: {
    payoutId: string;
    total: string;
    /** Processor commission withheld at source — 0 for a bank transfer. */
    fees: string;
    /** The platform's cut on this order. Defaults to 0 when omitted. */
    payoutFee?: string;
    description: string | null;
  },
): Promise<CreatePayoutOrderResult> {
  const parsed = CreatePayoutOrderSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.createOrderFailed`),
    };
  }

  const c = client(ctx);

  // 1. Create the order (rolls its amount into the payout totals). A failure
  //    here is safe to retry — nothing has been created yet.
  let order: PayoutOrder;
  let payout: ArchivedPayout;
  try {
    ({ order, payout } = await c.createPayoutOrder(parsed.data.payoutId, {
      total: parsed.data.total,
      fees: parsed.data.fees,
      payoutFee: parsed.data.payoutFee,
      description: parsed.data.description?.trim() || null,
    }));
  } catch (e) {
    console.error("[payout] createPayoutOrder failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "createOrderFailed")) };
  }

  // The order now exists. Reconcile it the same way the per-order "Fix" does:
  // mint the net to the place and record the hash. `order.net` is the wallet
  // credit (total − fees), so the platform cut is minted here too and comes
  // back out at the payout's fee sweep — not withheld now.
  // A manual order has no payer account, so this is mint-only (no burn). Past
  // this point we never return a
  // bare { error } — the order is created, so any mint failure comes back as
  // { ok, mintError } to avoid duplicate creates.
  revalidatePath(`/payments/payouts/${parsed.data.payoutId}`);

  let placeAccount: string | null = null;
  try {
    const page = await c.getPayoutOrders(parsed.data.payoutId, {
      limit: 1,
      offset: 0,
    });
    placeAccount = page.placeAccountAddress ?? null;
  } catch (e) {
    console.error("[payout] resolve place account failed", logSafe(input), e);
  }
  if (!placeAccount) {
    return { ok: true, order, payout, mintError: err(ctx, "noPlaceAccount") };
  }

  const mint = await mintDirect(
    { fund: ctx.fund, userId: ctx.userId, t: ctx.t },
    { to: placeAccount, amount: order.net },
    { trigger: ANNOTATION_TRIGGERS.orderSettlementMint },
  );
  if ("error" in mint) {
    return { ok: true, order, payout, mintError: mint.error };
  }

  // Record the mint hash so the order reads as confirmed. If this fails the
  // tokens have already moved — surface the hash so it isn't re-minted.
  try {
    await c.recordOrderTxHash(parsed.data.payoutId, order.id, mint.txHash);
  } catch (e) {
    console.error("[payout] recordOrderTxHash failed", Number(order.id), e);
    return {
      ok: true,
      order,
      payout,
      mintError: `${toMessage(e, err(ctx, "recordFailed"))} (tx ${mint.txHash})`,
    };
  }

  revalidatePath(`/payments/payouts/${parsed.data.payoutId}`);
  return { ok: true, order, payout, txHash: mint.txHash };
}

// =============================================================================
// Adding existing orders
// =============================================================================

export type AddOrdersOutcome =
  | { error: string }
  // 422 — one or more selected orders went stale (cancelled / claimed by
  // another payout). Nothing was added; `rejected` says which and why.
  | { error: string; rejected: { id: number; reason: string }[] }
  | { ok: true; assigned: number; payout: ArchivedPayout };

// Pull the CP-supplied `rejected` list off a 422 body so the caller can show
// which ids failed. Defensive — CP's shape is `{ error, rejected: [{ id, reason }] }`
// but we tolerate a missing/misshapen list rather than throwing while erroring.
function rejectedFromError(e: unknown): { id: number; reason: string }[] {
  if (!(e instanceof CitizenPayApiError) || e.status !== 422) return [];
  const body = e.body;
  if (!body || typeof body !== "object" || !("rejected" in body)) return [];
  const raw = (body as { rejected: unknown }).rejected;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    if (!r || typeof r !== "object") return [];
    const id = (r as { id?: unknown }).id;
    const reason = (r as { reason?: unknown }).reason;
    return typeof id === "number"
      ? [{ id, reason: typeof reason === "string" ? reason : "" }]
      : [];
  });
}

export async function addOrders(
  ctx: PayoutContext,
  input: { payoutId: string; orderIds: number[] },
): Promise<AddOrdersOutcome> {
  const parsed = AddOrdersSchema.safeParse(input);
  if (!parsed.success) {
    return { error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.addOrdersFailed`) };
  }

  try {
    const res = await client(ctx).addOrdersToPayout(
      parsed.data.payoutId,
      parsed.data.orderIds,
    );
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${parsed.data.payoutId}`);
    return { ok: true, assigned: res.assigned, payout: res.payout };
  } catch (e) {
    // 422 is the stale-selection case (all-or-nothing): surface the per-order
    // reasons so the caller can drop them and re-preview.
    const rejected = rejectedFromError(e);
    if (rejected.length > 0) {
      return { error: err(ctx, "addOrdersRejected"), rejected };
    }
    console.error("[payout] addOrders failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "addOrdersFailed")) };
  }
}

// =============================================================================
// Settlement — create the bank payment, the operator signs, burn the tokens
// =============================================================================

export type CreatePayoutPaymentOutcome =
  | {
      error: string;
      /** Set when the refusal is the backing check (see checkPayoutBacking). */
      backing?: PayoutBackingReport;
    }
  | {
      ok: true;
      /** True when CP already had a live payment — no fresh link was minted. */
      alreadyCreated: boolean;
      /** The bank's signing link the operator must open to authorise the SEPA transfer. */
      signingUrl: string | null;
      paymentId: string | null;
      /** The backing check run before creating it (warnings when overridden). */
      backing: PayoutBackingReport;
    };

/**
 * Step 1 of settlement: ask CP to create the SEPA payment. The signing URL is
 * re-read from `/status` afterwards because that read is canonical and survives
 * reloads (the create response only carries it the first time).
 *
 * Guarded by the backing check: when the payout is not provably backed by the
 * place's tokens (orders sharing a settlement hash that credited less than
 * they claim, a wallet short of what settlement removes, or anything we could
 * not read), no bank payment is created unless `allowUnbacked` — an operator
 * who has seen the warnings and agreed. That holds for a payout that already
 * has a payment too (`payment-pending`): this call would hand its signing link
 * back, and CP mints a fresh payment when the stored link went stale. The
 * report rides along either way.
 */
export async function createPayoutPayment(
  ctx: PayoutContext,
  payoutId: string,
  opts?: { redirectUrl?: string; allowUnbacked?: boolean },
): Promise<CreatePayoutPaymentOutcome> {
  const c = client(ctx);
  const cpOpts = liveOpts(
    ctx,
    opts?.redirectUrl !== undefined ? { redirectUrl: opts.redirectUrl } : undefined,
  );

  // No live-status read before the guard: reading `/status` on a payout whose
  // stored link went stale can make CP mint a fresh bank payment. The check
  // loads the payout itself and goes by its stored status.
  const backing = await checkPayoutBacking(ctx, payoutId);
  if (backing.blocking && !opts?.allowUnbacked) {
    console.warn(
      "[payout] pay refused: payout not backed",
      logSafe({ payoutId, warnings: backing.warnings }),
    );
    return {
      error: err(ctx, "payUnbacked", { summary: backingSummary(backing) }),
      backing,
    };
  }

  let created: Awaited<ReturnType<CitizenPayClient["createPayoutPayment"]>>;
  try {
    created = await c.createPayoutPayment(payoutId, cpOpts);
  } catch (e) {
    console.error("[payout] createPayoutPayment failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "payFailed")) };
  }

  let signingUrl = created.alreadyCreated ? null : created.signingUrl;
  try {
    const live = await c.getPayoutStatus(payoutId, cpOpts);
    signingUrl = live.signingUrl ?? signingUrl;
  } catch (e) {
    console.warn("[payout] signing-url re-read failed", logSafe(payoutId), e);
  }

  // The detail page re-reads status (now payment-pending) + signing URL.
  revalidatePath(`/payments/payouts/${payoutId}`);
  return {
    ok: true,
    alreadyCreated: created.alreadyCreated,
    signingUrl,
    paymentId: created.alreadyCreated ? null : created.paymentId,
    backing,
  };
}

// How many shared settlement hashes one backing check reads on chain. Each is
// a receipt read (two when it is a userOp hash); past the cap the remaining
// groups are reported unverified, which blocks like any other doubt.
const MAX_BACKING_HASH_READS = 25;

/**
 * Is this payout backed by the place's tokens? Loads the payout and ALL its
 * orders (unless passed in), groups the orders that share a settlement hash
 * and reads each such tx's Transfer logs to see whether it credited the place
 * what the group claims, and reads the place wallet's balance against what
 * settling removes (skipped once a burn is recorded or the payout is
 * burnt/complete). Verdicts and sentences come from the pure ./backing.ts.
 *
 * Never throws: any read that fails makes its part `unverified`, which is
 * blocking — the caller decides whether an operator may override.
 */
export async function checkPayoutBacking(
  ctx: PayoutContext,
  payoutId: string,
  opts?: { payout?: Payout; orders?: AllPayoutOrders; status?: PayoutStatus },
): Promise<PayoutBackingReport> {
  const { fund } = ctx;
  const c = client(ctx);

  let payout: Payout | null = opts?.payout ?? null;
  if (!payout) {
    try {
      payout = await c.getPayout(payoutId);
    } catch (e) {
      console.warn("[payout] backing: payout read failed", logSafe(payoutId), e);
    }
  }
  const status = opts?.status ?? payout?.status ?? null;

  let loaded: AllPayoutOrders | null = opts?.orders ?? null;
  if (!loaded) {
    try {
      loaded = await loadAllPayoutOrders(c, payoutId);
    } catch (e) {
      console.warn("[payout] backing: orders read failed", logSafe(payoutId), e);
    }
  }
  const ordersRead: OrdersRead = !loaded ? "failed" : loaded.truncated ? "truncated" : "ok";
  const placeAccount = loaded?.placeAccountAddress ?? null;
  const decimals = fund.tokenDecimals ?? null;

  // Shared settlement hashes → their Transfer logs (bounded).
  const groups = sharedSettlementGroups(loaded?.orders ?? []);
  const transfersByHash = new Map<string, TokenTransfer[] | null>();
  if (fund.tokenAddress && placeAccount) {
    const reads = await Promise.all(
      groups.slice(0, MAX_BACKING_HASH_READS).map(
        async (g): Promise<[string, TokenTransfer[] | null]> => {
          try {
            const r = await resolveReceiptWithLogs(fund.tokenChainId, g.txHash);
            return [
              g.txHash,
              r.kind === "receipt"
                ? r.receipt.status === "success"
                  ? decodeTransferLogs(r.receipt.logs)
                  : [] // reverted: it moved nothing
                : r.kind === "notSuccessful"
                  ? []
                  : null, // not found (yet): unverified
            ];
          } catch (e) {
            console.warn(
              "[payout] backing: receipt read failed",
              logSafe({ payoutId, hash: g.txHash }),
              e,
            );
            return [g.txHash, null];
          }
        },
      ),
    );
    for (const [hash, transfers] of reads) transfersByHash.set(hash, transfers);
  }
  const settlements = evaluateSharedSettlements(groups, transfersByHash, {
    token: fund.tokenAddress ?? null,
    placeAccount,
    decimals,
  });

  // Balance — read only when it applies.
  let balance: ReturnType<typeof evaluateBalance>;
  if (!payout) {
    balance = { verdict: "unverified", required: null };
  } else {
    const probe = evaluateBalance({ balanceUnits: null, payout, status, decimals });
    let balanceUnits: bigint | null = null;
    if (probe.verdict !== "notApplicable" && placeAccount && fund.tokenAddress) {
      try {
        const [row] = await getBalances({
          chainId: fund.tokenChainId,
          contractAddress: fund.tokenAddress,
          addresses: [placeAccount],
        });
        if (row) balanceUnits = BigInt(row.rawBalance);
      } catch (e) {
        console.warn("[payout] backing: balance read failed", logSafe(payoutId), e);
      }
    }
    balance =
      probe.verdict === "notApplicable"
        ? probe
        : evaluateBalance({ balanceUnits, payout, status, decimals });
  }

  return buildBackingReport({
    settlements,
    balance,
    ordersRead,
    symbol: fund.tokenSymbol ?? null,
    placeAccount,
    feeAccount: payout ? hasFeeAccount(fund, payout) : Boolean(fund.feeAccountAddress),
  });
}

// Does this payout belong to a fund that collects transaction fees at
// payment time (citizenpay/api#277)? La Caisse's own setting, or the api
// reporting fees collected on the payout (a value set on the api directly).
function hasFeeAccount(
  fund: { feeAccountAddress: string | null },
  payout: { feesCollectedAtPayment?: string | null },
): boolean {
  return Boolean(fund.feeAccountAddress) || toCents(payout.feesCollectedAtPayment ?? "0") > 0;
}

export type BurnPayoutResult =
  | {
      error: string;
      // Set when the error is a DOUBLE burn: this burn was recorded on top of
      // an earlier, different one (CP appended the hash and alerted).
      duplicateBurn?: true;
      txHash?: string;
    }
  | {
      ok: true;
      txHash: string;
      // Sweep outcome. The burn itself succeeded; the sweep of the retained cut
      // (payoutFees + manualDeduction) is decoupled. `feeTransferTxHash` is set when
      // it ran inline; `feeTransferPending` is true when it still needs running
      // (retry via `feeTransfer`), with the reason in `feeTransferError`.
      feeAmount?: string | null;
      feeTransferTxHash?: string | null;
      feeTransferPending?: boolean;
      feeTransferError?: string | null;
      // citizenpay/api#277. `feeSettling`: the sweep waits for transaction
      // fees of this payout still in flight to the fund's fee account (the
      // api's "still settling, retry shortly"): not an error, retry the sweep
      // later (`feeTransfer`); `feeTransferPending` stays true.
      // `nothingToSweep`: every fee was already collected at payment time and
      // there is no deduction, so the sweep had nothing to move: done.
      feeSettling?: boolean;
      nothingToSweep?: boolean;
      // The burn went through and is recorded with CP, but something on our
      // side after it failed (e.g. the token-history bookkeeping). Show it,
      // but it is not a burn failure.
      warning?: string;
    };

// CP's 409 messages on `burn-claim` (plan §4.2). Matched loosely — the
// status code is what says "refused"; the text only picks the explanation.
// "already complete" is told apart: an api predating citizenpay/api#275
// refuses the burn on any complete payout (CP's cron completes one within
// seconds of the bank accepting the transfer), burned or not; a newer one only
// on a complete payout CP itself claimed or burned — see paidNotBurnt.
const CLAIM_COMPLETE = /already complete/i;
const CLAIM_NOT_BURNABLE = /already (burnt|burned)|not pending/i;
const CLAIM_IN_PROGRESS = /burn already in progress/i;
// …and on a forced `DELETE burn-claim`.
const CLAIM_TOO_RECENT = /too recent/i;
const CLAIM_MISMATCH = /does not match/i;

// An RFC3339 instant as a fixed, locale-free UTC label for the error strings
// (the operations layer has no formatter; the payout page renders its own).
function claimTimeLabel(claimedAt: unknown): string {
  if (typeof claimedAt !== "string" || !claimedAt) return "?";
  const d = new Date(claimedAt);
  if (Number.isNaN(d.getTime())) return claimedAt;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Best-effort release of OUR claim (by id) when we know nothing was burned.
// A failure only leaves the claim for an admin to release from the payout
// page — log it, never mask the error the caller is about to return.
async function releaseOwnClaim(
  c: CitizenPayClient,
  payoutId: string,
  claimId: string,
): Promise<void> {
  try {
    await c.releasePayoutBurn(payoutId, { claimId });
  } catch (e) {
    console.error("[payout] releasing burn claim failed", logSafe(payoutId), e);
  }
}

// Is a burn recorded on a complete payout: the api's `burned` when sent,
// else evidence — hashes on the payout, or a fee sweep done / pending on the
// payout or the live status.
function hasBurnEvidence(
  payout: Payout,
  live?: {
    burned?: boolean | null;
    feeTransferTxHash?: string | null;
    feeTransferPending?: boolean;
  },
): boolean {
  return (
    burnRecordedFrom({
      status: "complete",
      burned: burnedFromReads(payout, live),
      burnTxHashes: payout.burnTxHashes,
      feeTransferTxHash: payout.feeTransferTxHash || live?.feeTransferTxHash,
      feeTransferPending: payout.feeTransferPending || live?.feeTransferPending,
    }) === true
  );
}

// The answer when CP refuses the claim on a `complete` payout with no burn
// recorded as far as we can tell ("already complete": an api predating
// citizenpay/api#275, or a payout CP itself claimed): paid at the bank, CP
// refuses both the burn and the fee sweep, and whether it was burned must be
// checked on chain before anyone burns by hand from /token. Gives the
// figures and wallet to check against, best-effort (left out when a read
// fails). A payout with evidence of a burn is just not burnable.
async function paidNotBurnt(
  ctx: PayoutContext,
  c: CitizenPayClient,
  payoutId: string,
  known?: Payout,
  live?: {
    burned?: boolean | null;
    feeTransferTxHash?: string | null;
    feeTransferPending?: boolean;
  },
): Promise<BurnPayoutResult> {
  let payout: Payout | null = known ?? null;
  if (!payout) {
    try {
      payout = await c.getPayout(payoutId);
    } catch (e) {
      console.warn("[payout] paidNotBurnt: payout read failed", logSafe(payoutId), e);
    }
  }
  if (payout && hasBurnEvidence(payout, live)) {
    return { error: err(ctx, "notBurnable") };
  }
  let wallet: string | null = null;
  try {
    wallet = (await c.getPayoutOrders(payoutId, { limit: 1 })).placeAccountAddress ?? null;
  } catch (e) {
    console.warn("[payout] paidNotBurnt: place read failed", logSafe(payoutId), e);
  }
  console.error(
    "[payout] complete with no burn recorded: Citizen Pay refuses the burn",
    logSafe(payoutId),
  );
  if (!payout || !wallet) return { error: err(ctx, "paidNotBurntNoDetail") };
  const symbol = ctx.fund.tokenSymbol ?? "";
  const label = (v: string) => (symbol ? `${v} ${symbol}` : v);
  return {
    error: err(ctx, "paidNotBurnt", {
      net: label(payout.net),
      cut: label(fromCents(toCents(payoutWalletOutflow(payout)) - toCents(payout.net))),
      wallet,
    }),
  };
}

/**
 * Burn step. CP no longer burns server-side — we burn the place's tokens (the
 * payout `net`) with the fund's minter wallet, then report the hash so CP marks
 * the payout `burnt`. IRREVERSIBLE.
 *
 * Burnable while `pending`, `payment-pending` (a bank payment exists but the
 * bank has not accepted it) or `complete` with no burn recorded (paid at the
 * bank; CP's cron completes a payout within seconds of the bank accepting the
 * transfer): CP accepts the claim, the burn report and the sweep in all three
 * (citizenpay/api#275; the payout stays `complete`). Recommended order: pay →
 * operator signs → burn, so the merchant is paid before their tokens are
 * destroyed. A `complete` payout with a burn recorded (`burned`, or evidence
 * on an older api) is not burnable. An api predating #275 refuses the claim
 * on any complete payout with "already complete", which comes back as
 * `paidNotBurnt` (burn by hand from /token after checking on chain).
 *
 * Double-burn guard: before touching the chain we take CP's burn claim, which
 * exactly one concurrent attempt can win (two admins, a double click across
 * tabs, a retry after a timeout all used to read `pending` and burn). The
 * claim is released again only when the burn certainly never left; once it
 * may have been sent, the claim stays and the payout page offers an admin
 * "record the hash" or "release after checking the chain" (see
 * `recordPayoutBurn` / `releasePayoutBurnClaim`).
 */
export async function burnPayout(
  ctx: PayoutContext,
  payoutId: string,
): Promise<BurnPayoutResult> {
  const { fund } = ctx;
  try {
    const c = client(ctx);

    // Cheap early exit with the familiar message; the claim below is the
    // actual guard.
    const live = await c.getPayoutStatus(payoutId, liveOpts(ctx));
    const { status } = live;
    if (status === "burnt") return { error: err(ctx, "notBurnable") };
    let completedPayout: Payout | undefined;
    if (status === "complete") {
      // Paid at the bank. Burn recorded (`burned`, or evidence on an older
      // api)? Then there's nothing to do. If not — certainly not, or unknown —
      // the claim below runs: it is what tells us whether CP takes it.
      try {
        completedPayout = await c.getPayout(payoutId);
      } catch (e) {
        console.error("[payout] burn: complete payout read failed", logSafe(payoutId), e);
        return { error: err(ctx, "payoutNotFound") };
      }
      if (hasBurnEvidence(completedPayout, live)) {
        return { error: err(ctx, "notBurnable") };
      }
    } else if (status !== "pending" && status !== "payment-pending") {
      return { error: err(ctx, "notBurnable") };
    }

    // Claim. Fails CLOSED: if we can't get a claim for any reason — a 409, a
    // network error, a 5xx, or a 404 from an api that predates the route
    // (deploy order is api first, but the webapp may briefly be ahead) — we
    // burn nothing.
    let claimId: string;
    try {
      ({ claimId } = await c.claimPayoutBurn(payoutId));
    } catch (e) {
      if (e instanceof CitizenPayApiError && e.status === 409) {
        if (CLAIM_COMPLETE.test(e.message)) {
          return await paidNotBurnt(ctx, c, payoutId, completedPayout, live);
        }
        if (CLAIM_NOT_BURNABLE.test(e.message)) {
          return { error: err(ctx, "notBurnable") };
        }
        if (CLAIM_IN_PROGRESS.test(e.message)) {
          const body = e.body as { claimedAt?: unknown; source?: unknown } | null;
          // CP's own server-side burn never shows up as a claim on the payout
          // page, so there's nothing for the admin to resolve there.
          if (body?.source === "api") {
            return { error: err(ctx, "burnInProgressByCitizenPay") };
          }
          return {
            error: err(ctx, "burnInProgress", {
              claimedAt: claimTimeLabel(body?.claimedAt),
            }),
          };
        }
      }
      console.error("[payout] burn claim failed", logSafe(payoutId), e);
      return { error: err(ctx, "burnClaimFailed") };
    }

    // Amount = the payout `net` (total − fees − payoutFees − manualDeduction):
    // what the merchant actually keeps, and the same figure the SEPA transfer
    // pays them. Read straight from the detail endpoint — the API computes it.
    //
    // Source = the place's wallet (each order's net was minted there). It rides
    // on the orders-page envelope — one row is enough to read it.
    //
    // Nothing is on chain yet, so any failure here hands the claim back.
    let payout: Payout;
    let placeAccount: string | null;
    try {
      try {
        payout = await c.getPayout(payoutId);
      } catch {
        await releaseOwnClaim(c, payoutId, claimId);
        return { error: err(ctx, "payoutNotFound") };
      }
      const ordersPage = await c.getPayoutOrders(payoutId, { limit: 1 });
      placeAccount = ordersPage.placeAccountAddress;
    } catch (e) {
      console.error("[payout] burn pre-read failed", logSafe(payoutId), e);
      await releaseOwnClaim(c, payoutId, claimId);
      return { error: toMessage(e, err(ctx, "burnFailed")) };
    }
    if (!placeAccount) {
      await releaseOwnClaim(c, payoutId, claimId);
      return { error: err(ctx, "noPlaceAccount") };
    }

    // Preflight: the wallet must hold what settlement removes. A burn of more
    // than the balance reverts on chain (the token's burnFrom underflows), and
    // a wallet that covers the burn but not the sweep leaves the platform's
    // cut stranded behind a 402 — the payout page's balance stat measures the
    // same figure. Refuse with both numbers rather than let the admin find
    // out from a reverted userOp and a burn claim to clean up. Nothing is on
    // chain yet, so the claim goes back.
    const shortfall = await walletShortfall(ctx, placeAccount, payout);
    if (shortfall) {
      await releaseOwnClaim(c, payoutId, claimId);
      // A fund with a fee account: a fee leg of one of the payout's orders
      // may still be on its way (the place's balance then moves within a
      // minute). The refusal stands; the message says to retry shortly.
      const message = err(ctx, "burnInsufficientBalance", shortfall);
      return {
        error: hasFeeAccount(ctx.fund, payout)
          ? `${message} ${err(ctx, "feeMaySettle")}`
          : message,
      };
    }

    // Burn only the `net` on-chain with our minter (records a TokenOperation).
    //
    // The place's wallet holds more than the net: every order was credited
    // `total − fees`, so the platform's cut (`payoutFees`) is sitting in there
    // too, along with anything a manual deduction claws back. That surplus is
    // exactly `payoutFees + manualDeduction`, and CP sweeps it to our minter
    // account when we pass `destination` below — burn takes the merchant's
    // share out of circulation, the sweep moves ours to the treasury.
    //
    // The source-withheld `fees` are in neither figure: the processor kept that
    // money before it reached us, so no token for it was ever minted.
    let burn: Awaited<ReturnType<typeof burnDirect>>;
    try {
      burn = await burnDirect(
        { fund, userId: ctx.userId, t: ctx.t },
        { from: placeAccount, amount: payout.net },
        { trigger: ANNOTATION_TRIGGERS.payoutBurn },
      );
    } catch (e) {
      // Unclassified (e.g. the TokenOperation insert, or bookkeeping after a
      // failure): we can't prove nothing was sent, so the claim stays.
      console.error("[payout] burnDirect threw", logSafe(payoutId), e);
      return { error: err(ctx, "burnMayHaveBeenSent") };
    }
    if ("error" in burn) {
      if (!burn.broadcast) {
        // Certain to have failed before the userop left: free the payout for
        // a clean retry and show the burn's own error, as before.
        await releaseOwnClaim(c, payoutId, claimId);
        return { error: burn.error };
      }
      if (burn.txHash) {
        // The burn CONFIRMED on chain and only our bookkeeping after it
        // failed: the tokens are gone and the hash is known, so record it now
        // rather than leave the claim for a human. Only if that report fails
        // does the claim stay (reportPayoutBurn says so, with the hash).
        console.error(
          "[payout] burn confirmed but bookkeeping failed; reporting anyway",
          logSafe({ payoutId, txHash: burn.txHash }),
          burn.error,
        );
        const reported = await reportPayoutBurn(ctx, c, payoutId, burn.txHash, claimId);
        return "ok" in reported
          ? { ...reported, warning: err(ctx, "burnBookkeepingFailed") }
          : reported;
      }
      // May be on chain. Keep the claim so nobody burns again; an admin
      // resolves it from the payout page after checking the chain — the
      // userop hash is the handle to look it up.
      console.error(
        "[payout] burn may have been sent, keeping claim",
        logSafe({ payoutId, userOpHash: burn.userOpHash ?? null }),
        burn.error,
      );
      const msg = err(ctx, "burnMayHaveBeenSent");
      return { error: burn.userOpHash ? `${msg} (userOp ${burn.userOpHash})` : msg };
    }

    // Report the hash so CP marks the payout burnt. A non-2xx here means the
    // BURN record failed — the tokens are already gone, so keep the claim,
    // surface the hash and do NOT retry the burn (re-running would burn
    // again); the hash can be recorded from the payout page.
    return await reportPayoutBurn(ctx, c, payoutId, burn.txHash, claimId);
  } catch (e) {
    console.error("[payout] burnPayout failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "burnFailed")) };
  }
}

// The live statuses a client burn claim can be held in, so its hash can be
// recorded or the claim released. `complete` since citizenpay/api#275 (a paid
// payout still to burn); a `burnt` payout never shows a claim.
function isBurnableStatus(status: PayoutStatus): boolean {
  return status === "pending" || status === "payment-pending" || status === "complete";
}

// Report a burn's hash to CP and run the post-burn handling. Shared by the
// burn itself and by `recordPayoutBurn` (an interrupted attempt's hash
// recorded by an admin), so both settle the payout identically.
//
// CP marks the payout burnt and, given the minter smart account as
// `destination`, sweeps the retained cut to it. A 2xx means the burn is
// recorded; the sweep is reported in the body and may be pending (retry via
// `feeTransfer`) without being a burn failure.
async function reportPayoutBurn(
  ctx: PayoutContext,
  c: CitizenPayClient,
  payoutId: string,
  txHash: string,
  claimId?: string,
): Promise<BurnPayoutResult> {
  const { fund } = ctx;
  let report;
  try {
    report = await c.burnPayout(
      payoutId,
      txHash,
      fund.tokenMinterSmartAccountAddress ?? undefined,
      claimId,
    );
  } catch (e) {
    console.error("[payout] reporting burn to CP failed", logSafe(payoutId), e);
    // CP's cron completed the payout (the bank accepted the transfer) while
    // the burn was running: the tokens are gone, CP will not record it, and
    // nothing here can make it. Say exactly that — never "retry".
    if (e instanceof CitizenPayApiError && e.status === 409 && CLAIM_COMPLETE.test(e.message)) {
      return { error: err(ctx, "burnReportRefusedComplete", { txHash }), txHash };
    }
    return { error: `${err(ctx, "reportFailed")} (tx ${txHash})` };
  }

  // The burn itself is annotated inside burnDirect (trigger PAYOUT_BURN,
  // acting admin). The fee sweep is CP's own userOp — annotate it here: a
  // userOp's settlement tx hash isn't final until `success` (a retry can
  // change it), so we resolve once now and queue if still pending.
  if (report.feeTransferTxHash) {
    await resolveOrEnqueueAnnotation({
      fundId: fund.id,
      chainId: fund.tokenChainId,
      userOpHash: report.feeTransferTxHash,
      kind: ANNOTATION_TRIGGERS.payoutFee,
      trigger: ANNOTATION_TRIGGERS.payoutFee,
      triggeredByUserId: ctx.userId,
    });
  }

  // CP recorded this hash on top of an EARLIER, different burn: the merchant's
  // tokens were burned twice. CP has raised its own alert; make sure the
  // operator can't miss it either. No revalidation here on purpose: in a
  // server action it re-renders the page at once, which would unmount the
  // dialog showing this error — the dialog refreshes the page when closed.
  if (report.duplicateBurn) {
    console.error("[payout] DUPLICATE BURN reported", logSafe({ payoutId, txHash }));
    return {
      error: err(ctx, "duplicateBurn", { txHash }),
      duplicateBurn: true,
      txHash,
    };
  }

  revalidatePath("/payments");
  revalidatePath(`/payments/payouts/${payoutId}`);
  // citizenpay/api#277: the two sweep answers that are not failures.
  // Nothing left to sweep (every fee collected at payment time, no
  // deduction) is the sweep DONE; "still settling" waits for a fee leg in
  // flight and is retried, the payout staying where it is.
  if (!report.feeTransferPending && isNothingToSweepMessage(report.feeTransferError)) {
    return {
      ok: true,
      txHash,
      feeAmount: report.feeAmount,
      feeTransferTxHash: null,
      feeTransferPending: false,
      feeTransferError: null,
      nothingToSweep: true,
    };
  }
  const feeSettling =
    report.feeTransferPending && isFeesSettlingMessage(report.feeTransferError);
  return {
    ok: true,
    txHash,
    feeAmount: report.feeAmount,
    feeTransferTxHash: report.feeTransferTxHash,
    feeTransferPending: report.feeTransferPending,
    feeTransferError: feeSettling ? err(ctx, "feesSettling") : report.feeTransferError,
    ...(feeSettling ? { feeSettling: true } : {}),
  };
}

/**
 * Record the hash of a burn whose attempt was interrupted after it went on
 * chain (the claim is still in flight, nothing recorded). The admin pastes the
 * hash — a tx hash or the attempt's userop hash — and we VERIFY it on chain
 * before reporting: a successful tx whose logs hold a `Transfer` of the fund's
 * token from this payout's place account to the zero address for exactly the
 * payout `net`. Only then is it reported exactly as the burn would have been
 * (same sweep destination, same post-burn handling). No claimId is needed: CP
 * never refuses a burn report for claim reasons.
 *
 * Not checked: whether the same hash was already recorded on ANOTHER payout of
 * the same place with the same net — nothing local links a burn to a payout.
 */
export async function recordPayoutBurn(
  ctx: PayoutContext,
  input: { payoutId: string; txHash: string },
): Promise<BurnPayoutResult> {
  const { fund } = ctx;
  const hash = input.txHash.trim();
  if (!TX_HASH.test(hash)) return { error: err(ctx, "txHashInvalid") };
  if (!fund.tokenAddress || fund.tokenDecimals == null) {
    return { error: ctx.t("tokenOps.errors.tokenNotConfigured") };
  }

  try {
    const c = client(ctx);
    // Only while a claim is in flight: that's the one state where a burn may
    // exist unrecorded. Re-read it so a stale page can't record a hash on a
    // payout that's already burned (CP would book it as a second burn). A
    // claim can be taken while `payment-pending` or `complete` (unburned) too,
    // so it must stay resolvable there.
    const live = await c.getPayoutStatus(input.payoutId, liveOpts(ctx));
    if (!isBurnableStatus(live.status) || !live.burnClaim) {
      return { error: err(ctx, "noBurnClaim") };
    }

    const payout = await c.getPayout(input.payoutId);
    const { placeAccountAddress } = await c.getPayoutOrders(input.payoutId, {
      limit: 1,
    });
    if (!placeAccountAddress) return { error: err(ctx, "noPlaceAccount") };

    let check;
    try {
      check = await verifyPayoutBurn({
        chainId: fund.tokenChainId,
        hash,
        token: fund.tokenAddress,
        from: placeAccountAddress,
        // Same units burnDirect burned: the decimal net at token decimals.
        amount: parseUnits(payout.net, fund.tokenDecimals),
        decimals: fund.tokenDecimals,
      });
    } catch (e) {
      console.error("[payout] burn verification failed", logSafe(input), e);
      return { error: err(ctx, "burnVerifyFailed") };
    }
    if (!("ok" in check)) {
      switch (check.reason) {
        case "notFound":
          return { error: err(ctx, "burnHashNotFound") };
        case "notSuccessful":
          return { error: err(ctx, "burnHashNotSuccessful") };
        case "notBurn":
          return { error: err(ctx, "burnHashNotBurn") };
        case "wrongAmount":
          return {
            error: err(ctx, "burnHashWrongAmount", {
              found: check.found,
              expected: check.expected,
            }),
          };
      }
    }
    // Report the settlement tx hash, even when the admin pasted a userop hash
    // — it's what a normal burn reports.
    return await reportPayoutBurn(ctx, c, input.payoutId, check.txHash);
  } catch (e) {
    console.error("[payout] recordPayoutBurn failed", logSafe(input.payoutId), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
}

export type ReleaseBurnClaimResult =
  | {
      error: string;
      // The claim on CP is no longer the one the page showed (another attempt
      // took it, or it was released / recorded): re-read the page.
      stale?: true;
    }
  | { ok: true };

/**
 * Release an in-flight burn claim, allowing a new burn. Only for an attempt
 * that never burned anything — releasing after a burn that did go out invites
 * a second one.
 *
 * Pinned: the `claimId` the page was rendered with goes along, so a claim
 * taken by a NEW attempt meanwhile is never released by mistake.
 *
 * Two doors on CP, chosen here by what the chain says about the attempt
 * (re-derived server-side — the page's view is never trusted for this):
 * - the attempt provably burned nothing (`attemptBurnedNothing`: its userOp
 *   reverted, or it never reached the bundler) → release by `claimId` alone,
 *   which CP accepts immediately: there is nothing in flight to wait for;
 * - otherwise → `force: true`, which CP refuses until the claim is 10 minutes
 *   old (a live burn can take a few minutes to reach the chain).
 * CP never releases its own api-side claim and does nothing once the payout
 * is burned.
 */
export async function releasePayoutBurnClaim(
  ctx: PayoutContext,
  payoutId: string,
  claimId?: string | null,
): Promise<ReleaseBurnClaimResult> {
  try {
    const c = client(ctx);
    const proven = claimId ? await attemptProvablyBurnedNothing(ctx, c, payoutId, claimId) : false;
    await c.releasePayoutBurn(payoutId, {
      ...(claimId ? { claimId } : {}),
      ...(proven ? {} : { force: true }),
    });
    console.warn(
      proven
        ? "[payout] burn claim released (attempt proven dead on chain)"
        : "[payout] burn claim force-released",
      logSafe({ payoutId, claimId: claimId ?? null, by: ctx.userId }),
    );
    revalidatePath(`/payments/payouts/${payoutId}`);
    return { ok: true };
  } catch (e) {
    if (e instanceof CitizenPayApiError && e.status === 409) {
      if (CLAIM_TOO_RECENT.test(e.message)) {
        const body = e.body as { releasableAt?: unknown } | null;
        return {
          error: err(ctx, "releaseTooRecent", {
            releasableAt: claimTimeLabel(body?.releasableAt),
          }),
        };
      }
      if (CLAIM_MISMATCH.test(e.message)) {
        return { error: err(ctx, "releaseClaimChanged"), stale: true };
      }
    }
    console.error("[payout] releasePayoutBurnClaim failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "releaseClaimFailed")) };
  }
}

/**
 * What the place's wallet lacks to settle `payout`, for the burn preflight —
 * null when it holds enough. The balance is read live from the chain and
 * compared, in token units, to `payoutWalletOutflow` (net + retained cut).
 *
 * Best-effort on the READ: when the balance can't be read (no Alchemy key, an
 * RPC error, an unsupported chain) the burn goes ahead as it always did — the
 * worst case is the revert the preflight exists to prevent, which costs
 * nothing and is recoverable from the payout page. A read that succeeds and
 * says "too low" is final. Returns the figures the error message shows, in
 * token units with the fund's symbol.
 */
async function walletShortfall(
  ctx: PayoutContext,
  placeAccount: string,
  payout: Payout,
): Promise<Record<string, string> | null> {
  const { fund } = ctx;
  if (!fund.tokenAddress || fund.tokenDecimals == null || fund.tokenChainId == null) {
    return null;
  }
  const required = payoutWalletOutflow(payout);
  let requiredUnits: bigint;
  let balanceUnits: bigint;
  let balance: string;
  try {
    requiredUnits = parseUnits(required, fund.tokenDecimals);
    const [row] = await getBalances({
      chainId: fund.tokenChainId,
      contractAddress: fund.tokenAddress,
      addresses: [placeAccount],
    });
    if (!row) return null;
    balanceUnits = BigInt(row.rawBalance);
    balance = formatTokenAmount(row.rawBalance, fund.tokenDecimals);
  } catch (e) {
    console.warn("[payout] balance preflight unavailable, burning anyway", logSafe(payout.id), e);
    return null;
  }
  if (balanceUnits >= requiredUnits) return null;
  const symbol = fund.tokenSymbol ?? "";
  const label = (v: string) => (symbol ? `${v} ${symbol}` : v);
  return {
    balance: label(balance),
    required: label(required),
    net: label(payout.net),
    cut: label(fromCents(toCents(required) - toCents(payout.net))),
  };
}

/**
 * Whether the attempt behind `claimId` provably burned nothing (see
 * `attemptBurnedNothing`), re-read from CP and the chain right now. False on
 * any doubt — a claim that isn't the one given, a payout no longer pending, a
 * lookup that fails — so the caller falls back to the timed forced release.
 */
async function attemptProvablyBurnedNothing(
  ctx: PayoutContext,
  c: CitizenPayClient,
  payoutId: string,
  claimId: string,
): Promise<boolean> {
  try {
    const live = await c.getPayoutStatus(payoutId, liveOpts(ctx));
    if (!isBurnableStatus(live.status) || live.burnClaim?.claimId !== claimId) return false;
    const [payout, { placeAccountAddress }] = await Promise.all([
      c.getPayout(payoutId),
      c.getPayoutOrders(payoutId, { limit: 1 }),
    ]);
    if (!placeAccountAddress) return false;
    const attempt = await findBurnAttempt({
      fundId: ctx.fund.id,
      chainId: ctx.fund.tokenChainId,
      placeAccount: placeAccountAddress,
      net: payout.net,
      claimedAt: live.burnClaim.claimedAt,
    });
    return attemptBurnedNothing(attempt);
  } catch (e) {
    console.warn("[payout] burn attempt check failed, keeping the timed release", logSafe(payoutId), e);
    return false;
  }
}

export type FeeTransferOutcome =
  | { error: string }
  // citizenpay/api#277, 409 "still settling": a transaction fee of one of the
  // payout's orders is still on its way to the fund's fee account. NOT a
  // failure: the payout stays in its step; retry shortly (the payout page
  // retries on its own with backoff, services/payout/fee-sweep.ts).
  | { settling: true; message: string }
  | {
      ok: true;
      // null with `nothingToTransfer`: there was nothing left to sweep.
      feeTransferTxHash: string | null;
      feeAmount: string | null;
      alreadyTransferred: boolean;
      // citizenpay/api#277, 422 "no fees or manual deduction to transfer":
      // every fee was collected at payment time and there is no deduction.
      // The sweep is DONE, not failed.
      nothingToTransfer?: true;
    };

/**
 * Run (or retry) just the fee sweep for an already-burned payout — the
 * standalone, idempotent counterpart to the burn's inline sweep. Sweeps to the
 * fund's minter account. Idempotent on CP's side, so a retry after a lost
 * response won't double-transfer. Two answers are not errors (see
 * FeeTransferOutcome): "still settling" (retry later) and "nothing to
 * transfer" (done).
 */
export async function feeTransfer(
  ctx: PayoutContext,
  payoutId: string,
): Promise<FeeTransferOutcome> {
  const destination = ctx.fund.tokenMinterSmartAccountAddress;
  if (!destination) return { error: err(ctx, "noFeeDestination") };

  try {
    const res = await client(ctx).feeTransfer(payoutId, destination);
    // CP returns a userOp hash — resolve to the real tx hash now if it's
    // already settled, otherwise queue for the cron.
    await resolveOrEnqueueAnnotation({
      fundId: ctx.fund.id,
      chainId: ctx.fund.tokenChainId,
      userOpHash: res.feeTransferTxHash,
      kind: ANNOTATION_TRIGGERS.payoutFee,
      trigger: ANNOTATION_TRIGGERS.payoutFee,
      triggeredByUserId: ctx.userId,
    });
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${payoutId}`);
    return {
      ok: true,
      feeTransferTxHash: res.feeTransferTxHash,
      feeAmount: res.feeAmount,
      alreadyTransferred: res.alreadyTransferred,
    };
  } catch (e) {
    if (e instanceof CitizenPayApiError && e.status === 409 && isFeesSettlingMessage(e.message)) {
      console.info("[payout] feeTransfer: fees still settling", logSafe(payoutId));
      return { settling: true, message: err(ctx, "feesSettling") };
    }
    if (
      e instanceof CitizenPayApiError &&
      e.status === 422 &&
      isNothingToSweepMessage(e.message) &&
      (await nothingLeftToSweep(ctx, payoutId))
    ) {
      revalidatePath("/payments");
      revalidatePath(`/payments/payouts/${payoutId}`);
      return {
        ok: true,
        feeTransferTxHash: null,
        feeAmount: null,
        alreadyTransferred: false,
        nothingToTransfer: true,
      };
    }
    // CP surfaces sweep failures as HTTP status with a descriptive message
    // (402 insufficient, 409 not-burnt/in-progress, 422 config, 503 bundler).
    // toMessage forwards that message so the operator sees the real reason —
    // except "has not been burned", which on a completed payout can never be
    // fixed by a retry: say why.
    console.error("[payout] feeTransfer failed", logSafe(payoutId), e);
    if (e instanceof CitizenPayApiError && e.status === 409 && /has not been burned/i.test(e.message)) {
      return { error: err(ctx, "feeTransferNotBurned") };
    }
    return { error: toMessage(e, err(ctx, "feeTransferFailed")) };
  }
}

// After a 422 "no fees or manual deduction to transfer": done only if the
// payout, read fresh, agrees there is nothing to sweep — the api no longer
// reports a pending sweep, or its sweep amount is 0. A failed read, or a
// payout that still shows a cut, is not "done" (the 422 is then surfaced as
// an error, as before).
async function nothingLeftToSweep(ctx: PayoutContext, payoutId: string): Promise<boolean> {
  try {
    const fresh = await client(ctx).getPayout(payoutId);
    return fresh.feeTransferPending === false || toCents(payoutSweepAmount(fresh)) === 0;
  } catch (e) {
    console.warn("[payout] feeTransfer: re-read after 422 failed", logSafe(payoutId), e);
    return false;
  }
}

// =============================================================================
// Manual deduction (ledger adjustment)
// =============================================================================

export type SetManualDeductionResult =
  | { error: string }
  | { ok: true; payout: PayoutDeduction };

export type UpdatePayoutPeriodResult =
  | { error: string }
  | { ok: true; period: PayoutPeriod };

/**
 * Relabel a pending payout's settlement window.
 *
 * Purely cosmetic by design: CP claims a payout's orders when it's created and
 * keeps them linked by id, so widening 1–28 July to the full month makes the
 * payout read as "July" without pulling in the orders that landed after the
 * 28th — those stay unassigned and turn up in the next draft. No total, fee,
 * deduction or net moves. Same live-status pending gate as setManualDeduction:
 * once settlement starts the period is on the merchant's report.
 */
export async function updatePayoutPeriod(
  ctx: PayoutContext,
  input: { payoutId: string; from: string; to: string },
): Promise<UpdatePayoutPeriodResult> {
  const parsed = UpdatePayoutPeriodSchema.safeParse(input);
  if (!parsed.success) {
    return { error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.periodFailed`) };
  }

  const c = client(ctx);

  let status;
  try {
    ({ status } = await c.getPayoutStatus(parsed.data.payoutId, liveOpts(ctx)));
  } catch (e) {
    console.error("[payout] period status read failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
  if (status !== "pending") return { error: err(ctx, "periodNotPending") };

  try {
    const period = await c.updatePayoutPeriod(parsed.data.payoutId, {
      startDate: toRfc3339(parsed.data.from),
      endDate: toRfc3339(parsed.data.to),
    });
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${parsed.data.payoutId}`);
    return { ok: true, period };
  } catch (e) {
    console.error("[payout] updatePayoutPeriod failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "periodFailed")) };
  }
}

/**
 * Set/clear a payout's manual deduction (+ comment). A pure ledger adjustment
 * on CP's side — it lowers the `net` the merchant is paid, with no on-chain
 * effect. Only mutable while the payout is pending; we pre-check status (and
 * that the deduction can't drive net negative) for a clear message, but CP is
 * the final authority.
 */
export async function setManualDeduction(
  ctx: PayoutContext,
  input: { payoutId: string; amount: string; comment: string | null },
): Promise<SetManualDeductionResult> {
  const parsed = SetManualDeductionSchema.safeParse(input);
  if (!parsed.success) {
    return { error: ctx.t(parsed.error.issues[0]?.message ?? `${ERR}.deductionFailed`) };
  }

  const c = client(ctx);

  // Need the current totals both to validate the bound and (live status) to
  // confirm the payout is still editable.
  let payout;
  try {
    payout = await c.getPayout(parsed.data.payoutId);
  } catch {
    return { error: err(ctx, "payoutNotFound") };
  }

  let status;
  try {
    ({ status } = await c.getPayoutStatus(parsed.data.payoutId, liveOpts(ctx)));
  } catch (e) {
    console.error("[payout] deduction status read failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
  if (status !== "pending") return { error: err(ctx, "deductionNotPending") };

  // A deduction larger than (total − fees − payoutFees) would drive net
  // negative: both fee figures are already out of the merchant's share before
  // any adjustment. CP enforces the same bound with a 400; we pre-check for a
  // clearer message.
  const maxDeductionCents = maxManualDeductionCents({
    total: payout.totalAmount,
    fees: payout.totalFees,
    payoutFees: payout.totalPayoutFees,
  });
  if (toCents(parsed.data.amount) > maxDeductionCents) {
    return { error: err(ctx, "deductionTooHigh") };
  }

  try {
    const updated = await c.setManualDeduction(parsed.data.payoutId, {
      amount: parsed.data.amount,
      comment: parsed.data.comment?.trim() || null,
    });
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${parsed.data.payoutId}`);
    return { ok: true, payout: updated };
  } catch (e) {
    console.error("[payout] setManualDeduction failed", logSafe(input), e);
    return { error: toMessage(e, err(ctx, "deductionFailed")) };
  }
}

/**
 * Clear the deduction + comment, net back to total − fees − payoutFees. Same
 * pending gate.
 */
export async function clearManualDeduction(
  ctx: PayoutContext,
  payoutId: string,
): Promise<SetManualDeductionResult> {
  const c = client(ctx);

  let status;
  try {
    ({ status } = await c.getPayoutStatus(payoutId, liveOpts(ctx)));
  } catch (e) {
    console.error("[payout] deduction status read failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "statusFailed")) };
  }
  if (status !== "pending") return { error: err(ctx, "deductionNotPending") };

  try {
    const updated = await c.clearManualDeduction(payoutId);
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${payoutId}`);
    return { ok: true, payout: updated };
  } catch (e) {
    console.error("[payout] clearManualDeduction failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "deductionFailed")) };
  }
}

export type CompletePayoutResult = { error: string } | { ok: true };

/**
 * Admin override: mark a payout complete without burning or paying — for when
 * the treasury settled with the merchant another way. Bypasses settlement and
 * can't be undone.
 */
export async function completePayout(
  ctx: PayoutContext,
  payoutId: string,
): Promise<CompletePayoutResult> {
  try {
    await client(ctx).completePayout(payoutId);
    revalidatePath("/payments");
    revalidatePath(`/payments/payouts/${payoutId}`);
    return { ok: true };
  } catch (e) {
    console.error("[payout] completePayout failed", logSafe(payoutId), e);
    return { error: toMessage(e, err(ctx, "completeFailed")) };
  }
}
