// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Low-level HTTP wrapper for the CitizenPay Treasury API (v2).
//
// One method per documented endpoint. Types mirror the wire format exactly
// — amounts are integer cents, status is lowercase, dates are ISO strings.
// Higher-level adapters in `live-client.ts` do conversions to our internal
// shapes.
//
// Spec: https://api2.citizenpay.xyz/v2/treasury/docs (openapi.yaml)
//
// Auth: `x-api-key-id` (Ethereum address) + `x-api-key` (secret). Per the
// spec, treasury identity is implicit in the API key — there's no fund-id
// in card/payout endpoints. Payment-request endpoints take an `{id}` path
// segment that's the treasury id.

export type CitizenPayApiCredentials = {
  baseUrl: string; // e.g. "https://api2.citizenpay.xyz"
  apiKeyId: string;
  apiKey: string;
};

export class CitizenPayApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = "CitizenPayApiError";
  }
}

// =============================================================================
// Wire types (1:1 with OpenAPI schemas)
// =============================================================================

export type CardWire = {
  serial: string;
  project?: string;
  owner?: string | null;
  pin?: string | null;
  status: "active" | "inactive" | "blocked";
  // Serial of the card this card pulls from when its own balance can't cover
  // a charge ("source card"). Omitted when no source is set.
  source_serial?: string | null;
  // Weekly cap (cents, Monday–Sunday Europe/Brussels) on what this card may
  // pull from its source. Null/omitted when no cap is set.
  source_weekly_limit?: number | null;
  last_activity?: string | null;
  limits?: Record<string, unknown> | null;
  notes?: string | null;
  // PIN block after three wrong entries (api PR P). `pin_blocked_at` set =
  // blocked by the api; the counter and the block count ride along, and the
  // single-card read carries the last few `card_pin_events`. All missing on
  // an api that predates them.
  pin_blocked_at?: string | null;
  pin_failed_attempts?: number | null;
  pin_block_count?: number | null;
  pin_events?: CardPinEventWire[] | null;
  created_at: string;
  updated_at: string;
};

export type CardPinEventWire = {
  action: string; // blocked | unblocked | pin_set
  by: string; // system | treasury | member
  by_ref?: string | null;
  place_id?: string | null;
  terminal_id?: string | null;
  at: string;
};

// One row of `card_charge_refusals` (migration 162) as
// GET /v2/treasury/cards/{serial}/refusals lists them, newest first.
export type CardChargeRefusalWire = {
  place_id: string;
  order_id: number | null;
  reason: string;
  amount: number; // cents
  spent: number | null;
  limit: number | null;
  created_at: string;
};

// CP returns `cards: null` (not `[]`) when the treasury has no cards, and
// can omit `pagination` entirely on empty responses. The optional/nullable
// shape here forces callers to normalise — see live-client.ts.
// This week's usage of a card's source cap, on `GET /v2/treasury/cards/{serial}`.
// Amounts in cents; `resets_at` is RFC3339 (next Monday 00:00 Europe/Brussels).
export type CardAllowanceWire = {
  limit: number;
  spent: number;
  remaining: number;
  resets_at: string;
};

export type PaginatedCards = {
  cards: CardWire[] | null;
  pagination?: { page: number; limit: number; total: number; totalPages: number };
};

export type CardBalance = {
  address: string;
  balance: number; // cents
};

export type ChargeResult = { success: boolean; txHash: string };
export type TopUpResult = { success: boolean; txHash: string };
export type WithdrawResult = { success: boolean; txHash: string };

export type PlaceWire = {
  id: string;
  // CitizenPay groups places under a business. The treasury sees every
  // place individually here but the "disconnect" action is business-level
  // — so we want business_id on the wire to drive both grouping and the
  // disconnect call. Optional for the case where CP hasn't backfilled the
  // id on older rows; live-client treats missing as null.
  business_id?: string | null;
  name: string;
  slug: string;
  image?: string | null;
  account_address?: string | null;
  balance: number; // cents
  // Location data added to /v2/treasury/places. All fields are optional —
  // places can exist without a postal address (online-only, pop-up, etc.).
  address?: string | null;
  city?: string | null;
  country?: string | null;
  zip_code?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

export type OrderWire = {
  id: number;
  date: string;
  total: number;
  fees: number;
  due: number;
  [k: string]: unknown;
};

export type PaginatedOrders = {
  orders: OrderWire[];
  total: number;
  limit: number;
  offset: number;
};

// =============================================================================
// FEE SEMANTICS — `fees` vs `payoutFees`
// =============================================================================
// Every payout-shaped payload below carries TWO fee figures, and conflating
// them is the bug this split exists to prevent:
//
//   • `fees` — SOURCE-WITHHELD fees: the processor's commission (Viva, Stripe)
//     taken before the money ever reached us. The place's wallet was credited
//     `total − fees`, so these tokens were never minted and are never swept.
//   • `payoutFees` — PLATFORM fees charged at payout time (our own %, plus the
//     Ponto/CP method fee). They WERE minted into the place's wallet and stay
//     there until the fee sweep moves them to the treasury.
//
//   net = total − fees − payoutFees − manualDeduction
//
// `net` is computed server-side and is both the burn amount and the SEPA
// amount. The sweep (`burn` with a destination, or `fee-transfer`) moves
// `payoutFees + manualDeduction` — never `fees`.
//
// Payouts created before the split may omit `payoutFees` or send 0; the
// normalisers in live-client.ts COALESCE to 0.

// A payout as returned by the LIST endpoints (`/payouts/pending` and
// `/payouts/completed`). camelCase + integer cents, with `net` precomputed
// and the place/business labels denormalised. The list only ever carries
// the STORED status (`pending` | `complete`) — the live lifecycle (`burnt`,
// `payment-pending`) comes from `/status`. Burn tx hashes / ponto payment
// id / emails are NOT in the list shape.
//
// ⚠️ TWO fee fields, two different meanings (see FEE SEMANTICS below).
export type PayoutListWire = {
  payoutId: string;
  businessId: string;
  placeId: string;
  businessName?: string | null;
  placeName?: string | null;
  placeImage?: string | null;
  status: "pending" | "complete";
  total?: number | null; // cents
  fees?: number | null; // cents — withheld at source, never in the wallet
  payoutFees?: number | null; // cents — platform cut, swept from the wallet
  manualDeduction?: number | null; // cents
  net?: number | null; // cents — what the merchant is paid
  // Part of `payoutFees` already sent to the fund's fee account at payment
  // time (citizenpay/api#277). Present only when non-zero; fee-transfer
  // sweeps payoutFees + manualDeduction − this.
  feesCollectedAtPayment?: number | null;
  tokens?: string[];
  pontoPaymentStatus?: string | null;
  // Outstanding-sweep flags: `feeTransferPending` is true on a burned payout
  // whose retained cut hasn't been swept yet; `feeTransferTxHash` is the proof
  // once it has.
  feeTransferPending?: boolean;
  feeTransferTxHash?: string | null;
  startDate: string;
  endDate: string;
  createdAt: string;
  updatedAt: string;
};

// The list endpoints are paginated: `{ payouts, total, limit, offset }`.
// `payouts` is null when the page is empty.
export type PayoutListPageWire = {
  payouts: PayoutListWire[] | null;
  total?: number;
  limit?: number;
  offset?: number;
};

// Single-payout detail (`GET /v2/treasury/payouts/{id}`). Same shape as a list
// row plus the manual-deduction comment.
export type PayoutDetailWire = PayoutListWire & {
  manualDeductionComment?: string | null;
  // Set only while a burn claim is in flight (taken, nothing recorded yet) —
  // see `burnClaim` below. Absent on an api that predates the claim.
  burnClaim?: PayoutBurnClaimWire | null;
  // Is a burn recorded (citizenpay/api#275) — authoritative: `status` says
  // `complete` both for a burned payout and for one paid at the bank but never
  // burned. Absent on an older api. `burnTxHashes` can be `[]` while `burned`
  // is true (a legacy non-array record): decide on `burned`, never on the list.
  burned?: boolean;
  burnTxHashes?: string[];
};

// An in-flight burn claim, as `/payouts/{id}` and `/payouts/{id}/status`
// report it — only ever a treasury-key client's claim (`source` "external");
// CP's own server-side burn is not shown here.
export type PayoutBurnClaimWire = {
  claimId?: string;
  claimedAt: string; // RFC3339
  source: "external";
};

// A draft payout: a computed summary of paid/refunded orders for one place
// that don't yet belong to a payout. Not stored — recomputed on every read.
// camelCase + integer cents on the wire. `net = total − fees − payoutFees`.
export type PayoutDraftWire = {
  businessId: string;
  placeId: string;
  placeName: string;
  placeImage?: string | null;
  orderCount: number;
  total: number; // cents
  fees: number; // cents — withheld at source
  payoutFees?: number | null; // cents — platform cut charged at payout
  net: number; // cents
};

// Single-place preview (the same shape as a draft row, echoing the range).
export type PayoutDraftPreviewWire = PayoutDraftWire & {
  from: string;
  to: string;
};

// 201 response from POST /v2/treasury/payouts.
export type CreatedPayoutWire = {
  payoutId: string;
  status: "pending";
  orderCount: number;
  total: number; // cents
  fees: number; // cents — withheld at source
  payoutFees?: number | null; // cents — platform cut charged at payout
  net: number; // cents
  startDate: string;
  endDate: string;
};

// An order inside a payout (snake_case; `completed_at`, not `date`).
// `fees` was withheld at source, so the wallet credit for this order is
// `total − fees`; `payoutFee` is this order's share of the platform cut,
// which sits in the wallet until the payout-level sweep.
export type PayoutOrderWire = {
  id: number;
  total: number; // cents
  fees: number; // cents — withheld at source
  payoutFee?: number | null; // cents — platform cut on this order
  due: number; // cents (total - fees)
  status: string; // paid | refund | refunded | correction | …
  type: string; // web | pos | terminal | …
  // Payment processor that handled the money, lowercase and verbatim from CP's
  // processor_tx table (`viva`, `ponto`, `stripe`, …). Absent/null when no
  // processor was involved (app and manual orders), and absent entirely on API
  // deployments older than the field — every reader must tolerate both.
  processor?: string | null;
  description?: string | null; // omitted when null
  items?: unknown[] | null; // raw line-items array
  // The orders endpoint has used both `completed_at` and a plain `date`
  // across CP revisions — accept either.
  completed_at?: string | null;
  date?: string | null;
  created_at?: string | null;
  // Settlement hash (userOp resolved via the bundler, or a plain tx). CP has
  // used both `txHash` and `tx_hash` across revisions — accept either.
  txHash?: string | null;
  tx_hash?: string | null;
  account?: string | null; // payer account; empty ⇒ "no account" fix branch
  [k: string]: unknown;
};

export type PaginatedPayoutOrders = {
  orders: PayoutOrderWire[];
  total?: number;
  limit: number;
  offset: number;
  // The place's on-chain wallet — the mint destination when reconciling an
  // unsettled order. Returned once in the envelope, not per order.
  placeAccountAddress?: string | null;
};

// Response of POST /payouts/{id}/orders/{orderId}/archive — the recomputed
// payout totals so the dashboard can update without a refetch.
export type ArchiveOrderWire = {
  success: boolean;
  payout: RecomputedPayoutWire;
};

// The totals block every "we changed the payout's contents" endpoint echoes
// back (archive / create-order / add-orders). Same fee split as everywhere
// else: `net = total − fees − payoutFees` (a deduction, when set, is folded in
// by the manual-deduction endpoints, which return their own shape).
export type RecomputedPayoutWire = {
  payoutId: string;
  total: number; // cents
  fees: number; // cents — withheld at source
  payoutFees?: number | null; // cents — platform cut charged at payout
  net: number; // cents
};

// Response of POST /payouts/{id}/orders (201) — the manually-created order
// plus the payout's recomputed totals (same recompute shape as archive).
export type CreatePayoutOrderWire = {
  success: boolean;
  order: PayoutOrderWire;
  payout: RecomputedPayoutWire;
};

// Response of GET /payouts/{id}/addable-orders — existing unassigned orders
// eligible to be pulled into the pending payout, paginated, plus a `summary`
// aggregating the WHOLE window (integer cents). `orders` is null on an empty
// page. Each order reuses the payout-order wire shape (carries `date`, not
// `completed_at`, on this endpoint — handled by `payoutOrderFromWire`).
export type AddableOrdersWire = {
  orders: PayoutOrderWire[] | null;
  summary: {
    orderCount: number;
    total: number; // cents
    fees: number; // cents — withheld at source
    payoutFees?: number | null; // cents — platform cut charged at payout
    net: number; // cents
  };
  total: number;
  limit: number;
  offset: number;
};

// Response of POST /payouts/{id}/add-orders (200) — how many orders were
// assigned plus the payout's recomputed totals (archive-style recompute).
// A 422 (one or more ineligible) throws CitizenPayApiError with a body of
// `{ error, rejected: [{ id, reason }] }` — nothing is added.
export type AddOrdersWire = {
  success: boolean;
  assigned: number;
  payout: RecomputedPayoutWire;
};

// Response of PATCH /payouts/{id} — the stored period after the update. No
// money figures: rewriting the window never moves a total (see updatePeriod).
export type PayoutPeriodWire = {
  success: boolean;
  payout: {
    payoutId: string;
    startDate: string; // RFC3339
    endDate: string; // RFC3339
  };
};

// Response of POST /payouts/{id}/manual-deduction — the recomputed totals,
// here also carrying the deduction + its comment
// (net = total − fees − payoutFees − deduction). The server rejects a
// deduction above `total − fees − payoutFees` with a 400.
export type ManualDeductionWire = {
  success: boolean;
  payout: {
    payoutId: string;
    total: number; // cents
    fees: number; // cents — withheld at source
    payoutFees?: number | null; // cents — platform cut charged at payout
    manualDeduction: number; // cents
    manualDeductionComment: string | null;
    net: number; // cents
  };
};

export type PaymentRequestCreated = {
  success: boolean;
  paymentRequestId: number;
  signingUri: string;
  amount: number;
  accountAddress: string;
};

// `status` is CP's stored state. Its payment-request cron moves a treasury
// request to "signed" once Ponto reports it signed + closed, and to
// "cancelled" when Ponto no longer knows it or it sat unsigned past CP's
// 15-minute expiry; the handler itself can also answer "expired".
export type PaymentRequestStatus = {
  success: boolean;
  paymentRequestId: number;
  status: "pending" | "signed" | "expired" | "cancelled";
  // The treasury the request belongs to. Added by CP api#224 (which also
  // 404s a request read under another treasury's path); absent before it.
  treasuryId?: string | null;
  signed: boolean;
  expired: boolean;
  amount: number;
  orderId: number | null;
  account: string | null;
  signingUri: string | null;
};

// =============================================================================
// Request helper
// =============================================================================

async function request<T>(
  creds: CitizenPayApiCredentials,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  options: {
    query?: Record<string, string | number | undefined | null>;
    body?: unknown;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const url = new URL(path, creds.baseUrl);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 15_000,
  );

  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: {
        "x-api-key-id": creds.apiKeyId,
        "x-api-key": creds.apiKey,
        ...(options.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        accept: "application/json",
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  // Drain the body once — needed for both error reporting and the success
  // path. Treat empty bodies (204, DELETE) as null.
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const fallback = `CitizenPay ${method} ${path} → ${res.status}`;
    let errMsg = fallback;
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const e = (parsed as { error: unknown }).error;
      if (typeof e === "string" && e.length > 0) errMsg = e;
    }
    throw new CitizenPayApiError(errMsg, res.status, parsed);
  }

  return parsed as T;
}

// The browser user's address for the payout bank-payment calls below
// (`/payouts/{id}/payment` and `/payouts/{id}/status`): the open-banking
// provider wants the IP of the person triggering the payment, and the api
// would otherwise only see this server's. Callers pass the already validated
// value from services/http/psu-ip.ts, or nothing when no person in a browser
// triggered the call (MCP / agent, cron, webhook) — the api then falls back to
// the caller's address. An api that does not know the header ignores it.
function psuIpHeaders(psuIp: string | undefined): Record<string, string> | undefined {
  return psuIp ? { "PSU-IP-Address": psuIp } : undefined;
}

// =============================================================================
// Treasury (self)
// =============================================================================
// **TODO** — guessed shape. CP hasn't documented `GET /v2/treasury` (or
// whatever the actual self-info endpoint is) yet. When confirming:
//   - Replace the path below with the documented one.
//   - Adjust `TreasuryWire` to match the real response (flat vs. nested
//     `token: { ... }` shape; field name `chain` vs `chain_id`; etc.).
//   - `syncTokenInfo` in services/citizenpay/sync.ts normalises whichever
//     shape this returns — update both together.

export type TreasuryWire = {
  // Flat shape — what the existing POST /v2/admin/treasuries body uses
  // (chain: "polygon", token_address, name, symbol, decimals, logo). The
  // reader also accepts a nested `token: { ... }` shape in case CP wraps
  // it.
  id?: string;
  business_id?: string;
  // Business that issued (operates) the treasury — CP's
  // `treasuries.issued_by_business_id`. Its banking connection is the one
  // `GET /v2/treasury/banking/status` reports on, and the CP dashboard's
  // banking/billing pages live under this id.
  issued_by_business_id?: string | null;
  name?: string;
  // Treasury slug — the `network` query param of a card's public tap URL.
  slug?: string;
  symbol?: string;
  decimals?: number;
  // `chain` is the chains row's chain_prefix ("100" for Gnosis treasuries
  // registered through Flow 1, "Gnosis" for older rows); `chain_id` is the
  // numeric EVM chain id CP answers next to it. Prefer chain_id.
  chain?: string;
  chain_id?: number;
  token_address?: string;
  logo?: string;
  token?: {
    address?: string;
    chain?: string;
    chain_id?: number;
    decimals?: number;
    name?: string;
    symbol?: string;
    logo?: string;
  };
  // 4337 stack identity returned by CP per treasury. We cache these on
  // Fund so services/token/userop.ts doesn't need any env-var indirection
  // for entrypoint/factory/paymaster.
  entrypoint_address?: string;
  account_factory_address?: string;
  paymaster_address?: string;
  paymaster_type?: string;
  // Platform fee CP holds for this treasury — an echo of what we set via
  // PATCH /v2/treasury (see treasury.updateFee). Unlike the token fields,
  // the fee is canonical on OUR side; we read it back only to confirm the
  // sync landed (and to seed an initial value). Integer basis points
  // preferred (what we send); `fee_percentage` decimal accepted as a
  // fallback until CP confirms the field name.
  fee_percentage_bps?: number;
  fee_percentage?: number;
  // Echo of the fee *collection cadence* we set in the same PATCH — one of
  // the `FeeCollectionFrequencyWire` values. Same tolerant-reader deal as
  // the rate: snake_case preferred, camelCase accepted, both optional until
  // CP confirms the contract.
  fee_collection_frequency?: string;
  feeCollectionFrequency?: string;
  // Fixed fee per order in integer euro cents, set in the same PATCH as the
  // rate. camelCase is the contract; snake_case accepted like the fields
  // above. Absent on an api that predates the fixed fee — which also
  // silently drops it from a PATCH body, so its absence in the PATCH echo
  // means "not stored".
  fixedFeeCents?: number | null;
  fixed_fee_cents?: number | null;
  // The wallet's "Add funds" link (api#221), `{serial}` placeholder intact —
  // whatever is set right now, which may be a value CP manages itself (e.g.
  // its own checkout) rather than one we published. snake_case is what CP
  // answers; camelCase accepted like the fee fields.
  top_up_url?: string | null;
  topUpUrl?: string | null;
  // Fund vs token (api#260, docs/card-freeze.md "Fund vs token"): `fund` = a
  // La Caisse caisse that issues cards — what the Citizen Wallet lists —
  // `token` = only a currency places may accept (the api default). We are
  // canonical for our own funds: every connected fund is pushed as `fund`
  // (services/citizenpay/sync-fund-kind.ts); read back only to report.
  kind?: TreasuryKindWire;
  // Payment settings (TreasuryPaymentSettingsWire below): absent on an api
  // that predates citizenpay/api#277 (fee account, platform payout fee) or
  // #278 (instant terminal confirmation cap).
  feeAccountAddress?: string | null;
  payoutFeePercentageBps?: number | null;
  earlyPaidMaxCents?: number | null;
  earlyPaidMaxCentsEffective?: number | null;
};

// The payment settings of citizenpay/api#277 (fee account, platform payout
// fee) and #278 (instant terminal confirmation cap) on GET / PATCH
// /v2/treasury, camelCase only. Absent on an api that predates them.
export type TreasuryPaymentSettingsWire = Pick<
  TreasuryWire,
  | "feeAccountAddress"
  | "payoutFeePercentageBps"
  | "earlyPaidMaxCents"
  | "earlyPaidMaxCentsEffective"
>;

// Budget for the payment-settings sync (its GET + PATCHes). A settings save
// waits for it, so it stays short.
export const PAYMENT_SETTINGS_TIMEOUT_MS = 5_000;

// The fixed fee per order CP says it stored (PATCH echo or GET): a
// non-negative integer, else null ("CP said nothing" — an api that predates
// the field). camelCase is the contract, snake_case tolerated.
export function fixedFeeCentsFromWire(
  wire: Pick<TreasuryWire, "fixedFeeCents" | "fixed_fee_cents"> | null | undefined,
): number | null {
  if (!wire || typeof wire !== "object") return null;
  const raw = wire.fixedFeeCents ?? wire.fixed_fee_cents;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

// Wire spelling of the fee collection cadence. Maps 1:1 to the Prisma
// `FeeCollectionFrequency` enum (PER_PAYMENT / MONTHLY); the live client owns
// the conversion.
export type FeeCollectionFrequencyWire = "per_payment" | "monthly";

// Budget for the best-effort top-up URL sync (its GET + PATCH /v2/treasury).
export const TOP_UP_URL_TIMEOUT_MS = 3_000;

// Wire spelling of `treasuries.kind`. PATCH never takes null (400).
export type TreasuryKindWire = "fund" | "token";
// Budget for the best-effort kind sync (one PATCH /v2/treasury), off the
// response path like the top-up URL.
export const TREASURY_KIND_TIMEOUT_MS = 3_000;
// Budget for registering the events webhook (PATCH /v2/treasury) — off the
// response path too, but a settings button waits for it.
export const EVENTS_WEBHOOK_TIMEOUT_MS = 5_000;

// Token roles of one account on the treasury's token, as
// `GET /v2/treasury/token/roles?account=` answers them. `admin_account` is
// the Safe CP grants from; `can_grant` is false when that Safe isn't the
// token's admin (a token CP didn't deploy). `burner` means "may burnFrom":
// the token's BURNER_ROLE when `separate_burner_role`, otherwise the
// MINTER_ROLE (the default implementation gates burnFrom by it).
export type TokenRoleWire = "minter" | "burner";

export type TreasuryTokenRolesWire = {
  account: string;
  admin_account: string;
  can_grant: boolean;
  minter: boolean;
  burner: boolean;
  separate_burner_role: boolean;
};

// `POST /v2/treasury/token/roles` echoes the roles read back after the grant,
// plus what it granted and the UserOps it sent — both empty when the account
// already held everything (the route is idempotent).
export type GrantTreasuryTokenRolesWire = TreasuryTokenRolesWire & {
  granted: string[];
  user_op_hashes: string[];
};

// The grant bundles a UserOp and waits for its receipt (CP bounds that at
// 3 minutes); give it well past the default 15 s without matching CP's own
// bound — a timeout here doesn't mean the grant failed, only that we stopped
// waiting.
export const TOKEN_ROLES_GRANT_TIMEOUT_MS = 120_000;

// Aggregated merchant sales for the treasury (`GET /v2/treasury/stats`):
// every payout-eligible order, settled into a payout or not, bucketed by
// creation time. Integer cents, signed — refund / correction rows subtract,
// and so does a topup row, which lowers `total` without being counted in
// either count. `net = total − fees − payoutFees`.
export type OrderStatsBucketWire = {
  count: number; // sales: paid / refunded rows only (not topups)
  refundCount: number; // refund / correction rows
  total: number; // cents
  fees: number; // cents — withheld at source
  payoutFees: number; // cents — platform cut
  net: number; // cents
};

export type TreasuryStatsWire = {
  from: string | null; // RFC3339, echoes the query (null = unbounded)
  to: string | null;
  orders: OrderStatsBucketWire;
  // Ascending by `month` ("YYYY-MM", UTC). Always an array (empty on an
  // empty treasury); typed nullable only so the client stays defensive.
  months: (OrderStatsBucketWire & { month: string })[] | null;
  // By total desc. `placeImage` may be "". Always an array, as `months`.
  places:
    | (OrderStatsBucketWire & {
        placeId: string;
        placeName: string;
        placeImage?: string | null;
        businessId?: string | null;
      })[]
    | null;
};

export const treasury = {
  get(
    creds: CitizenPayApiCredentials,
    opts: { timeoutMs?: number } = {},
  ): Promise<TreasuryWire> {
    return request(creds, "GET", "/v2/treasury", { timeoutMs: opts.timeoutMs });
  },
  // Set the platform fee on merchant payments: the rate in integer basis
  // points (250 = 2.5%) and the cadence at which CP collects it
  // ("per_payment" on every payment, "monthly" once at month end). Both
  // travel in one PATCH so a fund's fee config lands atomically.
  // Treasury-level (per fund); per-business overrides are future work.
  // This is the rate behind a payout's `payoutFees` — the cut CP charges at
  // settlement, not the processor commission withheld at source.
  //
  // `fixedFeeCents` (integer 0–1000) is the fixed fee per order, in the same
  // PATCH. The api decodes leniently, so one that predates the field answers
  // 2xx and drops it: the response (the stored treasury) is returned so the
  // caller can confirm `fixedFeeCents` was echoed.
  // Rate and cadence are optional together: omitted (no keys in the body),
  // CP keeps the ones it holds and only the fixed fee changes.
  updateFee(
    creds: CitizenPayApiCredentials,
    fee: {
      feePercentageBps?: number;
      feeCollectionFrequency?: FeeCollectionFrequencyWire;
      fixedFeeCents: number;
    },
  ): Promise<TreasuryWire | null> {
    const body: Record<string, unknown> = {};
    if (fee.feePercentageBps !== undefined) body.feePercentageBps = fee.feePercentageBps;
    if (fee.feeCollectionFrequency !== undefined) {
      body.feeCollectionFrequency = fee.feeCollectionFrequency;
    }
    body.fixedFeeCents = fee.fixedFeeCents;
    return request(creds, "PATCH", "/v2/treasury", { body });
  },
  // Sales statistics over an optional half-open `[from, to)` window (RFC3339,
  // on the order's creation time): grand total, per-month series and
  // per-place breakdown. Read-only, computed on every call.
  stats(
    creds: CitizenPayApiCredentials,
    query: { from?: string; to?: string } = {},
  ): Promise<TreasuryStatsWire> {
    return request(creds, "GET", "/v2/treasury/stats", { query });
  },
  // Set (or clear, with null) the treasury's top-up URL — the link behind the
  // public card wallet's "Add funds" button (tap.citizenpay.eu). The literal
  // `{serial}` placeholder is expanded by the wallet with the card's serial,
  // e.g. "https://acme.lacaisse.eu/pay/{serial}". Same PATCH as updateFee;
  // CP echoes the treasury (incl. `topUpUrl`), which we don't need. Short
  // timeout: it's a best-effort convenience sync and must not hold a request.
  setTopUpUrl(
    creds: CitizenPayApiCredentials,
    topUpUrl: string | null,
  ): Promise<unknown> {
    return request(creds, "PATCH", "/v2/treasury", {
      body: { topUpUrl },
      timeoutMs: TOP_UP_URL_TIMEOUT_MS,
    });
  },
  // Register (or rotate) the treasury events webhook: where the api posts
  // `card.blocked` / `card.unblocked` and the HMAC secret it signs them with
  // (api PR P; receiver at app/api/citizenpay/events). Same PATCH as the fee
  // and the top-up URL, camelCase like them. The api accepts https only, no
  // credentials in the url, host = the La Caisse apex or the fund's domain.
  setEventsWebhook(
    creds: CitizenPayApiCredentials,
    webhook: { url: string; secret: string },
  ): Promise<unknown> {
    return request(creds, "PATCH", "/v2/treasury", {
      body: { eventsWebhookUrl: webhook.url, eventsWebhookSecret: webhook.secret },
      timeoutMs: EVENTS_WEBHOOK_TIMEOUT_MS,
    });
  },
  // Mark the treasury a `fund` (a La Caisse caisse that issues cards, listed
  // by the Citizen Wallet) or a plain `token` (api#260). Same PATCH as the
  // fee, the top-up URL and the webhook. La Caisse only ever sends `fund`:
  // every treasury it holds a key for is one of its caisses. An api that
  // predates the field answers 400 (none of the fields it knows is present).
  setKind(
    creds: CitizenPayApiCredentials,
    kind: TreasuryKindWire,
  ): Promise<unknown> {
    return request(creds, "PATCH", "/v2/treasury", {
      body: { kind },
      timeoutMs: TREASURY_KIND_TIMEOUT_MS,
    });
  },
  // The payment settings alone (TreasuryPaymentSettingsWire), body = only the
  // keys the caller set. An api without any of them answers 400 ("… is
  // required") — callers only send a field the GET reported. #278 answers
  // 409 "earlyPaidMaxCents is not available yet" while its column is
  // missing; #277 answers 400 for a refused fee account (the zero address, a
  // place's account, the fund's own machinery). The response echoes the
  // stored values.
  updatePaymentSettings(
    creds: CitizenPayApiCredentials,
    body: Record<string, unknown>,
  ): Promise<TreasuryWire> {
    return request(creds, "PATCH", "/v2/treasury", {
      body,
      timeoutMs: PAYMENT_SETTINGS_TIMEOUT_MS,
    });
  },
  // Read `account`'s minter/burner roles on the treasury's token, on chain.
  getTokenRoles(
    creds: CitizenPayApiCredentials,
    account: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<TreasuryTokenRolesWire> {
    return request(creds, "GET", "/v2/treasury/token/roles", {
      query: { account },
      timeoutMs: opts.timeoutMs,
    });
  },
  // Grant `account` the missing roles on the treasury's token, from CP's
  // admin Safe. Idempotent. Errors: 409 CP isn't admin of this token (it was
  // deployed by hand), 422 virtual chain / no issuing business, 429 daily
  // cap, 502 chain failure, 404 on an api that predates the route.
  grantTokenRoles(
    creds: CitizenPayApiCredentials,
    body: { account: string; roles: TokenRoleWire[] },
    opts: { timeoutMs?: number } = {},
  ): Promise<GrantTreasuryTokenRolesWire> {
    return request(creds, "POST", "/v2/treasury/token/roles", {
      body: { account: body.account, roles: body.roles },
      timeoutMs: opts.timeoutMs ?? TOKEN_ROLES_GRANT_TIMEOUT_MS,
    });
  },
};

// =============================================================================
// Fee waivers (businesses exempt from the treasury's fixed fee per order)
// =============================================================================

// One waiver as `GET /v2/treasury/fee-waivers` lists it. The contract is a
// bare JSON array; an object wrapping it (`{ waivers | items | data: [...] }`)
// is accepted too, like other tolerant readers here.
export type FeeWaiverWire = {
  businessId?: string;
  business_id?: string;
  businessName?: string | null;
  business_name?: string | null;
  createdAt?: string | null;
  created_at?: string | null;
};

export type FeeWaiverListWire =
  | FeeWaiverWire[]
  | {
      waivers?: FeeWaiverWire[] | null;
      items?: FeeWaiverWire[] | null;
      data?: FeeWaiverWire[] | null;
    }
  | null;

export const feeWaivers = {
  // An api that predates the fixed fee answers 404 on all three.
  list(creds: CitizenPayApiCredentials): Promise<FeeWaiverListWire> {
    return request(creds, "GET", "/v2/treasury/fee-waivers");
  },
  // Idempotent: waiving an already-waived business is a 2xx. The api refuses
  // a business that has no place accepting the treasury's token.
  add(creds: CitizenPayApiCredentials, businessId: string): Promise<unknown> {
    return request(
      creds,
      "PUT",
      `/v2/treasury/fee-waivers/${encodeURIComponent(businessId)}`,
    );
  },
  remove(creds: CitizenPayApiCredentials, businessId: string): Promise<unknown> {
    return request(
      creds,
      "DELETE",
      `/v2/treasury/fee-waivers/${encodeURIComponent(businessId)}`,
    );
  },
};

// =============================================================================
// Profiles
// =============================================================================
// Wire shape is snake_case; the adapter in live-client.ts normalises to
// camelCase before returning to call sites.

export type ProfileWire = {
  account: string;
  description: string;
  image: string;
  image_medium: string;
  image_small: string;
  name: string;
  username: string;
  parent?: string;
};

// Batch endpoint response. `profiles` is positionally aligned with the
// request `accounts` array — same length, `null` for misses. We don't try
// to look up by `account` field; index-pairing is the documented contract.
// Max 200 accounts per request — caller is responsible for chunking.
export type BatchProfilesResponse = {
  profiles: Array<ProfileWire | null>;
};

export const PROFILES_BATCH_MAX = 200;

export const profiles = {
  // CP keys profiles by the raw address bytes — case-insensitive on their
  // side. We lowercase the path segment so the cache key the call site uses
  // matches what Alchemy returns (`from`/`to` are already lowercase) and what
  // the local AddressDirectory uses internally.
  get(creds: CitizenPayApiCredentials, account: string): Promise<ProfileWire> {
    return request(
      creds,
      "GET",
      `/v2/treasury/profiles/${encodeURIComponent(account.toLowerCase())}`,
    );
  },

  // Batch fetch — up to PROFILES_BATCH_MAX accounts per call. CP normalises
  // to lowercase server-side; we still lowercase outbound so the response
  // pairs cleanly with the call site's already-lowercased cache keys.
  // Duplicates in `accounts` are allowed — CP returns the same hit/miss at
  // each position.
  getMany(
    creds: CitizenPayApiCredentials,
    accounts: string[],
  ): Promise<BatchProfilesResponse> {
    return request(creds, "POST", "/v2/treasury/profiles", {
      body: { accounts: accounts.map((a) => a.toLowerCase()) },
    });
  },
};

// =============================================================================
// Cards
// =============================================================================

export const cards = {
  list(
    creds: CitizenPayApiCredentials,
    query: { page?: number; limit?: number; serial?: string } = {},
  ): Promise<PaginatedCards> {
    return request(creds, "GET", "/v2/treasury/cards", { query });
  },
  create(
    creds: CitizenPayApiCredentials,
    serial: string,
  ): Promise<CardWire> {
    return request(creds, "POST", "/v2/treasury/cards", { body: { serial } });
  },
  bulkCreate(
    creds: CitizenPayApiCredentials,
    serials: string[],
  ): Promise<{ created: number; conflicts: number }> {
    return request(creds, "POST", "/v2/treasury/cards/bulk", {
      body: { serials },
    });
  },
  bulkDelete(
    creds: CitizenPayApiCredentials,
    serials: string[],
  ): Promise<{ deleted: number }> {
    return request(creds, "DELETE", "/v2/treasury/cards/bulk", {
      body: { serials },
    });
  },
  // `allowance` is non-null only when a weekly source cap is set, and is
  // missing entirely on older CP deploys — callers read missing as null.
  get(
    creds: CitizenPayApiCredentials,
    serial: string,
  ): Promise<{ card: CardWire; allowance?: CardAllowanceWire | null }> {
    return request(creds, "GET", `/v2/treasury/cards/${encodeURIComponent(serial)}`);
  },
  delete(creds: CitizenPayApiCredentials, serial: string): Promise<void> {
    return request(creds, "DELETE", `/v2/treasury/cards/${encodeURIComponent(serial)}`);
  },
  // PATCH accepts `status`, `source_serial` (empty string clears the source)
  // and/or `source_weekly_limit` (cents, `0` clears the cap) — any subset in
  // one call; an omitted field is left unchanged. `status: "active"` on a
  // PIN-blocked card (`pin_blocked_at` set) is a 409 unless `unblock: true`
  // travels with it — the explicit unblock, which also clears the counter
  // and writes the api's `unblocked` event (api PR P).
  update(
    creds: CitizenPayApiCredentials,
    serial: string,
    body: {
      status?: "active" | "inactive" | "blocked";
      unblock?: boolean;
      source_serial?: string;
      source_weekly_limit?: number;
    },
  ): Promise<{
    status?: string;
    source_serial?: string;
    source_weekly_limit?: number | null;
  }> {
    return request(creds, "PATCH", `/v2/treasury/cards/${encodeURIComponent(serial)}`, {
      body,
    });
  },
  // The card's refused taps in this treasury's view, newest first. `limit`
  // defaults to 50 on the api, at most 200. 404 when the treasury has no
  // relationship to the serial; a blocked card still answers.
  refusals(
    creds: CitizenPayApiCredentials,
    serial: string,
    query: { limit?: number } = {},
  ): Promise<{ refusals: CardChargeRefusalWire[] | null }> {
    return request(
      creds,
      "GET",
      `/v2/treasury/cards/${encodeURIComponent(serial)}/refusals`,
      { query },
    );
  },
  // PUT /cards/{serial}/profile — the display name CP keeps for the card's
  // on-chain account (`account_profiles`), shown on the public card wallet.
  // `null` / "" resets it to CP's default `Card <serial>`. 404 when the serial
  // doesn't resolve for the treasury's token. Short default timeout: this is
  // display-only, best-effort traffic and must never hold a worker for long.
  setHolderName(
    creds: CitizenPayApiCredentials,
    serial: string,
    name: string | null,
    opts: { timeoutMs?: number } = {},
  ): Promise<{ account: string; name: string }> {
    return request(
      creds,
      "PUT",
      `/v2/treasury/cards/${encodeURIComponent(serial)}/profile`,
      { body: { name }, timeoutMs: opts.timeoutMs ?? 3_000 },
    );
  },
  // PUT /cards/{serial}/holder — attach the card to a member login
  // (plan "Bread card-holder voting", api PR A): `holder_ref` is the La Caisse
  // User id (the wallet JWT's `sub`), and an attached card is private on the
  // public wallet. Treasury-scoped by `cards.project`, so only the issuing
  // fund's key can set it. 404 while the api route is not deployed —
  // services/card/holder-sync.ts treats that as "not yet", never as an error.
  // Short timeout: best-effort traffic off the request path.
  setHolder(
    creds: CitizenPayApiCredentials,
    serial: string,
    holderRef: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return request(
      creds,
      "PUT",
      `/v2/treasury/cards/${encodeURIComponent(serial)}/holder`,
      { body: { holder_ref: holderRef }, timeoutMs: opts.timeoutMs ?? 5_000 },
    );
  },
  // DELETE /cards/{serial}/holder — detach (the card is public again).
  clearHolder(
    creds: CitizenPayApiCredentials,
    serial: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return request(
      creds,
      "DELETE",
      `/v2/treasury/cards/${encodeURIComponent(serial)}/holder`,
      { timeoutMs: opts.timeoutMs ?? 5_000 },
    );
  },
  balance(
    creds: CitizenPayApiCredentials,
    serial: string,
  ): Promise<CardBalance> {
    return request(creds, "GET", `/v2/treasury/cards/${encodeURIComponent(serial)}/balance`);
  },
  topUp(
    creds: CitizenPayApiCredentials,
    serial: string,
    amountCents: number,
  ): Promise<TopUpResult> {
    return request(creds, "POST", `/v2/treasury/cards/${encodeURIComponent(serial)}/top-up`, {
      body: { amount: amountCents },
    });
  },
  charge(
    creds: CitizenPayApiCredentials,
    serial: string,
    args: { amountCents: number; placeId: string },
  ): Promise<ChargeResult> {
    return request(creds, "POST", `/v2/treasury/cards/${encodeURIComponent(serial)}/charge`, {
      body: { amount: args.amountCents, placeId: args.placeId },
    });
  },
  withdraw(
    creds: CitizenPayApiCredentials,
    serial: string,
    amountCents: number,
  ): Promise<WithdrawResult> {
    return request(creds, "POST", `/v2/treasury/cards/${encodeURIComponent(serial)}/withdraw`, {
      body: { amount: amountCents },
    });
  },
  // GET /cards/{serial}/tap is a 302 to a browser-facing UI — not useful from
  // server code. We surface only the URL the admin can hand to a holder.
  tapUrl(creds: CitizenPayApiCredentials, serial: string): string {
    return new URL(
      `/v2/treasury/cards/${encodeURIComponent(serial)}/tap`,
      creds.baseUrl,
    ).toString();
  },
};

// =============================================================================
// Places
// =============================================================================

export const places = {
  list(creds: CitizenPayApiCredentials): Promise<{ places: PlaceWire[] }> {
    return request(creds, "GET", "/v2/treasury/places");
  },
  orders(
    creds: CitizenPayApiCredentials,
    placeId: string,
    query: { limit?: number; offset?: number; from?: string; to?: string } = {},
  ): Promise<PaginatedOrders> {
    return request(
      creds,
      "GET",
      `/v2/treasury/places/${encodeURIComponent(placeId)}/orders`,
      { query },
    );
  },
  // GET …/places/{id}/orders?open=true — the place's uncollected terminal
  // sales (pending, cancelled once stale, failed), newest first: what
  // `orders.chargeCard` can charge a card for.
  openOrders(
    creds: CitizenPayApiCredentials,
    placeId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PaginatedOpenOrders> {
    return request(
      creds,
      "GET",
      `/v2/treasury/places/${encodeURIComponent(placeId)}/orders`,
      { query: { ...query, open: "true" } },
    );
  },
  // POST …/places/{id}/charge-card — a sale the terminal never recorded:
  // CP creates the order on the place as the terminal would have, then
  // charges the card for it. Refusals come back as CitizenPayApiError with
  // the statuses documented on the api (428 = the card has a PIN, resend
  // with `pin_hash`; 402 = nothing sent, the created order is named in the
  // body with the route to retry it; 502 = outcome unknown, never retry).
  // The 30 s timeout covers the on-chain submission.
  chargeCard(
    creds: CitizenPayApiCredentials,
    placeId: string,
    body: {
      serial: string;
      amount: number; // cents
      description?: string;
      pin_hash?: string;
      idempotencyKey?: string;
    },
  ): Promise<CardChargeResultWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/places/${encodeURIComponent(placeId)}/charge-card`,
      { body, timeoutMs: 30_000 },
    );
  },
};

// Uncollected terminal sale, as GET …/places/{id}/orders?open=true lists it.
export type OpenOrderWire = {
  id: number;
  date: string;
  total: number; // cents — what the card pays
  fees: number;
  payoutFee: number;
  due: number;
  status: "pending" | "cancelled" | "failed" | string;
  type: string;
  description?: string | null;
  terminalId?: string | null;
  terminalName?: string | null;
};

export type PaginatedOpenOrders = {
  orders: OpenOrderWire[] | null;
  total: number;
  limit: number;
  offset: number;
};

// Both charge-card routes' 200.
export type CardChargeResultWire = {
  success: boolean;
  orderId: number;
  txHash: string;
  // The order's status: "paid" when fully settled. `settled: false` means
  // the funds moved but CP could not finish the bookkeeping (alerted on
  // their side, reconciled by hand) — the card has paid, never retry.
  status: string;
  settled: boolean;
  // Place route only: the idempotency key's order was already paid by an
  // earlier attempt; this is that charge, not a new one.
  existing?: boolean;
};

// =============================================================================
// Orders (treasury-wide, by id)
// =============================================================================

export const orders = {
  // POST /v2/treasury/orders/{orderId}/charge-card — pay an uncollected
  // terminal sale (one of `places.openOrders`) with a card; CP claims the
  // order before any money moves, so a double submit can never pay twice.
  // Same refusal statuses as `places.chargeCard`.
  chargeCard(
    creds: CitizenPayApiCredentials,
    orderId: number,
    body: { serial: string; pin_hash?: string },
  ): Promise<CardChargeResultWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/orders/${encodeURIComponent(String(orderId))}/charge-card`,
      { body, timeoutMs: 30_000 },
    );
  },
};

// =============================================================================
// Invites (treasury → merchant business connection)
// =============================================================================
// Email-keyed invites. The treasury mints + sends, the recipient picks
// (or creates) a business on the CP dashboard. CP appends the outcome to
// our `redirect_uri` as `?token=…&status=…&treasury_id=…&business_id=…`.
// Spec: docs/TREASURY_DASHBOARD_CONNECTIONS.md.

export type InviteStatus = "pending" | "accepted" | "rejected" | "expired";

export type InviteWire = {
  token: string;
  invite_url: string;
  email: string;
  treasury_id: string;
  expires_at: string; // ISO 8601
  status: InviteStatus;
  email_sent: boolean;
  email_sent_at?: string | null;
  // Set once the recipient picks a business and accepts. Null while
  // status is pending/rejected/expired.
  accepted_business_id?: string | null;
};

export const invites = {
  // Mint + email an invite. Calling for a `(treasury, email)` pair that
  // already has a pending invite auto-rejects the previous one — the old
  // link becomes inert. Allowlist: `redirect_uri` host must match an
  // entry in CP's `TREASURY_REGISTER_ALLOWED_DOMAINS`; 403 otherwise.
  create(
    creds: CitizenPayApiCredentials,
    args: { email: string; redirectUri?: string },
  ): Promise<InviteWire> {
    return request(creds, "POST", "/v2/treasury/invites", {
      body: {
        email: args.email,
        ...(args.redirectUri ? { redirect_uri: args.redirectUri } : {}),
      },
    });
  },
  // Server-side verification of an invite's status. Called by the
  // callback route after CP's browser redirect — the query-string status
  // is a hint, not proof.
  get(creds: CitizenPayApiCredentials, token: string): Promise<InviteWire> {
    return request(
      creds,
      "GET",
      `/v2/treasury/invites/${encodeURIComponent(token)}`,
    );
  },
};

// =============================================================================
// Businesses
// =============================================================================
// Treasury-scoped business operations. The connect side (mint an invite,
// have the business owner accept on their dashboard) is documented in
// docs/TREASURY_BUSINESS_INVITE.md — only disconnect is currently wired
// here because that's the only side the treasury dashboard drives.

export const businesses = {
  // Drop the treasury → business connection. CP strips this treasury's
  // token from `businesses.tokens`, every `places.tokens` under it, and
  // every `items.tokens` (excluding the NULL "all tokens allowed" case).
  // No business-side UI is shown — the connection just disappears from
  // the business's token list.
  disconnect(
    creds: CitizenPayApiCredentials,
    businessId: string,
  ): Promise<void> {
    return request(
      creds,
      "DELETE",
      `/v2/treasury/businesses/${encodeURIComponent(businessId)}`,
    );
  },
};

// =============================================================================
// Payouts
// =============================================================================

export const payouts = {
  // List drafts — paid/refunded orders with no payout, grouped by place.
  // Optional `from`/`to` (RFC3339) narrow the window; no range = all
  // unassigned orders. Only places with positive net are returned.
  listDrafts(
    creds: CitizenPayApiCredentials,
    query: { from?: string; to?: string } = {},
  ): Promise<{ drafts: PayoutDraftWire[] | null }> {
    return request(creds, "GET", "/v2/treasury/payouts/drafts", { query });
  },
  // Preview one place over a (required) half-open [from, to) range. Returns
  // a single object (no `drafts` wrapper). 400 if from >= to.
  previewDraft(
    creds: CitizenPayApiCredentials,
    args: { placeId: string; from: string; to: string },
  ): Promise<PayoutDraftPreviewWire> {
    return request(creds, "GET", "/v2/treasury/payouts/drafts", {
      query: { placeId: args.placeId, from: args.from, to: args.to },
    });
  },
  // Materialise a pending payout — atomically claims the matching orders.
  create(
    creds: CitizenPayApiCredentials,
    body: { placeId: string; from: string; to: string },
  ): Promise<CreatedPayoutWire> {
    return request(creds, "POST", "/v2/treasury/payouts", {
      body,
      timeoutMs: 30_000,
    });
  },
  // Paginated. `payouts` is null on an empty page; callers normalise and
  // page through via limit/offset.
  listPending(
    creds: CitizenPayApiCredentials,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PayoutListPageWire> {
    return request(creds, "GET", "/v2/treasury/payouts/pending", { query });
  },
  listCompleted(
    creds: CitizenPayApiCredentials,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PayoutListPageWire> {
    return request(creds, "GET", "/v2/treasury/payouts/completed", { query });
  },
  // Single-payout detail. Carries the stored status (`pending` | `complete`)
  // like the list rows — the live lifecycle (`burnt` / `payment-pending`)
  // still comes from `status` below. 404 when the id isn't found.
  get(
    creds: CitizenPayApiCredentials,
    payoutId: string,
  ): Promise<PayoutDetailWire> {
    return request(
      creds,
      "GET",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}`,
    );
  },
  // Rewrite a pending payout's settlement window. Both fields are optional —
  // an omitted one keeps its stored value — but at least one is required and
  // the result must stay half-open. The window is a label, not a filter: CP
  // claimed the orders at creation and keeps them linked, so moving the dates
  // shifts no money and pulls in no orders. 409 when the payout isn't pending.
  updatePeriod(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    body: { startDate?: string; endDate?: string },
  ): Promise<PayoutPeriodWire> {
    return request(
      creds,
      "PATCH",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}`,
      { body, timeoutMs: 30_000 },
    );
  },
  // Live lifecycle status (unlike the list endpoints, which only ever
  // return the stored pending/complete). `signingUrl` is included only when
  // status is `payment-pending` AND a `redirectUrl` is supplied (Ponto needs
  // a post-sign redirect — https only — to mint the signing link).
  status(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    query: { redirectUrl?: string } = {},
    psuIp?: string,
  ): Promise<{
    status: "pending" | "burnt" | "payment-pending" | "complete";
    signingUrl?: string | null;
    feeTransferPending?: boolean;
    feeTransferTxHash?: string | null;
    burnClaim?: PayoutBurnClaimWire | null;
    // See PayoutDetailWire (citizenpay/api#275; absent on an older api).
    burned?: boolean;
    burnTxHashes?: string[];
  }> {
    return request(
      creds,
      "GET",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/status`,
      { query, headers: psuIpHeaders(psuIp) },
    );
  },
  createPayment(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    args: { redirectUrl?: string } = {},
    psuIp?: string,
  ): Promise<
    | { success: true; paymentId: string; signingUrl: string; alreadyCreated?: false }
    | { success: true; alreadyCreated: true }
  > {
    return request(creds, "POST", `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/payment`, {
      body: args,
      timeoutMs: 30_000,
      headers: psuIpHeaders(psuIp),
    });
  },
  // CP no longer burns server-side: the dashboard burns the place's tokens
  // (the payout `net`) with its own minter, then reports the resulting on-chain
  // hash here. CP records it and flips the payout to `burnt`. When a
  // `destination` is supplied, CP also *attempts* to sweep the platform's
  // retained cut (`payoutFees + manualDeduction`) to that address. Note the
  // source-withheld `fees` are NOT part of the sweep — they never entered the
  // place's wallet.
  //
  // ⚠️ This endpoint now returns 200 as soon as the BURN is recorded — even if
  // the sweep fails. A non-2xx means the burn itself failed. On 200 you MUST
  // read the body: `feeTransferPending: true` (+ `feeTransferError`) means the
  // sweep didn't run and needs a retry via `feeTransfer` below.
  //
  // `claimId` (optional) names the burn claim this report closes (see
  // `burnClaim`). A report is never refused for claim reasons — the tokens are
  // already gone. Reporting the SAME hash again is idempotent; a DIFFERENT
  // hash on an already-burned payout is appended and answered with
  // `duplicateBurn: true` (CP raises a red alert).
  burn(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    txHash: string,
    destination?: string,
    claimId?: string,
  ): Promise<{
    success: boolean;
    txHash?: string;
    feeAmount?: number | null; // cents
    feeTransferTxHash?: string | null;
    feeTransferPending?: boolean;
    feeTransferError?: string | null;
    duplicateBurn?: boolean;
  }> {
    return request(creds, "POST", `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/burn`, {
      body: {
        txHash,
        ...(destination ? { destination } : {}),
        ...(claimId ? { claimId } : {}),
      },
      timeoutMs: 30_000,
    });
  },
  // Take the burn claim BEFORE burning on chain ourselves, so two concurrent
  // attempts can't both burn: one atomic UPDATE on CP's side, exactly one
  // caller gets a `claimId`. 409s (CitizenPayApiError):
  //   - `payout is already burnt` / `payout is already complete`;
  //   - `payout is not pending` (e.g. payment-pending);
  //   - `burn already in progress` with `{ error, claimedAt, source }` in the
  //     body — another claim holds the payout; `source` "api" means CP itself
  //     is burning it.
  burnClaim(
    creds: CitizenPayApiCredentials,
    payoutId: string,
  ): Promise<{ claimId: string; claimedAt: string }> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/burn-claim`,
      { timeoutMs: 30_000 },
    );
  },
  // Release a burn claim (204, empty body). Idempotent when there's no claim
  // or the payout is already burned.
  //   - `claimId` alone: immediate release of exactly that claim (409 `burn
  //     claim does not match` otherwise) — the burn's own pre-broadcast path.
  //   - `force: true`: for an attempt that was interrupted, after a human
  //     checked the chain. Refused with 409 `burn claim is too recent`
  //     (`{error, claimedAt, releasableAt}`) until the claim is 10 minutes
  //     old; with a `claimId` as well it must still match (pinned release).
  // Never releases CP's own api-side claim.
  releaseBurnClaim(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    args: { claimId?: string; force?: boolean } = {},
  ): Promise<null> {
    return request(
      creds,
      "DELETE",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/burn-claim`,
      {
        query: {
          claimId: args.claimId,
          force: args.force ? "true" : undefined,
        },
        timeoutMs: 30_000,
      },
    );
  },
  // Standalone, idempotent sweep of the retained cut (`payoutFees +
  // manualDeduction`) to `destination`. Run it
  // to retry a burn whose sweep failed, or to sweep later. Unlike `burn`, this
  // DOES surface sweep failures as HTTP status (402 insufficient, 409 not-burnt
  // / in-progress, 422 config, 503 bundler, 400 bad destination) — they throw
  // CitizenPayApiError. Idempotent: once swept, returns the hash with
  // `alreadyTransferred: true`.
  feeTransfer(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    destination: string,
  ): Promise<{
    success: boolean;
    feeAmount?: number | null; // cents
    feeTransferTxHash: string;
    alreadyTransferred?: boolean;
  }> {
    return request(creds, "POST", `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/fee-transfer`, {
      body: { destination },
      timeoutMs: 30_000,
    });
  },
  // Admin override: mark a payout `complete` without burning tokens or
  // initiating a SEPA payment (the treasury settled with the merchant another
  // way). Pure status flip, allowed from any non-complete status. 409 when the
  // payout is already complete.
  complete(
    creds: CitizenPayApiCredentials,
    payoutId: string,
  ): Promise<{ success: boolean; status?: string }> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/complete`,
      { timeoutMs: 30_000 },
    );
  },
  orders(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<PaginatedPayoutOrders> {
    return request(
      creds,
      "GET",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/orders`,
      { query },
    );
  },
  // Record a new tx hash on an order after the dashboard mints. The server
  // re-runs its confirmation lifecycle against this hash.
  setOrderTxHash(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    orderId: number,
    txHash: string,
  ): Promise<{ success: boolean }> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/orders/${encodeURIComponent(String(orderId))}/tx-hash`,
      { body: { txHash }, timeoutMs: 30_000 },
    );
  },
  // Manually add an order to a pending payout — for amounts that exist
  // off-CP (a bank transfer reconciled by hand, a manual adjustment, …).
  // Integer cents on the wire like every other money field. `fees` is the
  // source-withheld processor commission (0 for a bank transfer) and the
  // optional `payoutFee` is the platform cut on this order (default 0); the
  // server validates `fees + payoutFee ≤ total`. The order is created payable
  // (status=paid, type=manual) with no on-chain settlement yet; the response
  // carries the archive-style totals recompute. 400 on a bad amount, 409 when
  // the payout isn't pending.
  createOrder(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    body: {
      total: number;
      fees: number;
      payoutFee?: number;
      description?: string | null;
    },
  ): Promise<CreatePayoutOrderWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/orders`,
      { body, timeoutMs: 30_000 },
    );
  },
  // Preview existing unassigned orders that could be added to a pending payout,
  // over a required RFC3339 `[from, to]` window on the order's creation date.
  // Paginated (limit max 50); `summary` aggregates the whole window. 400 on a
  // missing/invalid range, 409 when the payout isn't pending.
  addableOrders(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    query: { from: string; to: string; limit?: number; offset?: number },
  ): Promise<AddableOrdersWire> {
    return request(
      creds,
      "GET",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/addable-orders`,
      { query },
    );
  },
  // Add the selected existing orders to a pending payout. All-or-nothing: if any
  // id can't be added the whole call fails 422 (nothing applied) with a body of
  // `{ error, rejected: [{ id, reason }] }`. Returns the recomputed totals on
  // success. 409 when the payout is no longer pending.
  addOrders(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    body: { orderIds: number[] },
  ): Promise<AddOrdersWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/add-orders`,
      { body, timeoutMs: 30_000 },
    );
  },
  // Set the manual deduction (cents) + comment on a payout, recomputing net.
  // Only valid while the payout is still `pending` (CP rejects otherwise).
  setManualDeduction(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    body: { manualDeduction: number; comment?: string | null },
  ): Promise<ManualDeductionWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/manual-deduction`,
      { body, timeoutMs: 30_000 },
    );
  },
  // Clear a payout's manual deduction + comment (resets to 0 / null), with net
  // back to total − fees − payoutFees. Same `pending`-only gate as setting it.
  clearManualDeduction(
    creds: CitizenPayApiCredentials,
    payoutId: string,
  ): Promise<ManualDeductionWire> {
    return request(
      creds,
      "DELETE",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/manual-deduction`,
      { timeoutMs: 30_000 },
    );
  },
  // Archive an order out of the payout (unlink + recompute totals).
  archiveOrder(
    creds: CitizenPayApiCredentials,
    payoutId: string,
    orderId: number,
  ): Promise<ArchiveOrderWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/payouts/${encodeURIComponent(payoutId)}/orders/${encodeURIComponent(String(orderId))}/archive`,
      { timeoutMs: 30_000 },
    );
  },
};

// =============================================================================
// Payments (treasury-scoped, public)
// =============================================================================

export const payments = {
  createRequest(
    creds: CitizenPayApiCredentials,
    treasuryId: string,
    args: {
      amountCents: number;
      accountAddress?: string;
      iban?: string;
      redirectUri?: string;
      orderId?: number | null;
    },
  ): Promise<PaymentRequestCreated> {
    return request(
      creds,
      "POST",
      `/v2/treasury/${encodeURIComponent(treasuryId)}/payments/request`,
      {
        body: {
          amount: args.amountCents,
          accountAddress: args.accountAddress,
          iban: args.iban,
          redirectUri: args.redirectUri,
          orderId: args.orderId ?? null,
        },
      },
    );
  },
  getRequest(
    creds: CitizenPayApiCredentials,
    treasuryId: string,
    paymentRequestId: number,
  ): Promise<PaymentRequestStatus> {
    return request(
      creds,
      "GET",
      `/v2/treasury/${encodeURIComponent(treasuryId)}/payments/request/${paymentRequestId}`,
    );
  },
  // GET /{id}/payments/request/sign is a browser redirect — emit the URL.
  signUrl(
    creds: CitizenPayApiCredentials,
    treasuryId: string,
    query: {
      bankId: string;
      redirectUri: string;
      slug?: string;
      accountAddress?: string;
      iban?: string;
      description?: string;
      amount?: number;
      topUpAmount?: number;
      orderId?: number;
    },
  ): string {
    const url = new URL(
      `/v2/treasury/${encodeURIComponent(treasuryId)}/payments/request/sign`,
      creds.baseUrl,
    );
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    return url.toString();
  },
};

// =============================================================================
// Banks (public directory of Ponto financial institutions)
// =============================================================================

// One bank a payer can be sent to. `paymentsEnabled` = Ponto can initiate a
// payment there; `paymentDebtorAccountReferenceRequired` = the bank wants the
// payer's IBAN up front (passed as `iban` on the sign door).
export type BankWire = {
  id: string;
  name: string;
  country: string;
  logo?: string | null;
  paymentsEnabled: boolean;
  paymentDebtorAccountReferenceRequired?: boolean;
};

export type BankListWire = {
  banks: BankWire[] | null;
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

export const banks = {
  // GET /v2/banks — public; ordered by CP (popularity first). limit max 100.
  list(
    creds: CitizenPayApiCredentials,
    query: { country?: string; limit?: number; page?: number } = {},
  ): Promise<BankListWire> {
    return request(creds, "GET", "/v2/banks", { query });
  },
};

// =============================================================================
// Banking (Ponto connection status)
// =============================================================================

// Whether the treasury's bank connection is active and payment initiation is
// enabled. Degrades to `{ connected:false, status:"not_connected", … }` when
// there's no business/connection yet — never errors — so the dashboard can
// render a "connect bank" step.
export type BankingStatusWire = {
  connected: boolean;
  status: string; // "active" | "not_connected" | …
  accountReference?: string | null;
  accountName?: string | null;
  onboardingComplete?: boolean;
  paymentInitiationEnabled?: boolean;
  paymentInitiationRequested?: boolean;
  paymentRequestsEnabled?: boolean;
  ready?: boolean;
};

// Account balance. Native signed decimals in the account currency (NOT
// cents) — this is external bank data, passed through as-is. Balances are
// nullable (Ponto sometimes omits them).
export type BankingBalanceWire = {
  accountId: string;
  reference?: string | null;
  currency: string;
  availableBalance?: number | null;
  currentBalance?: number | null;
};

// A bank-account transaction (Ponto). `amount < 0` = debit (money out),
// `> 0` = credit. Native decimals in `currency`.
export type BankTransactionWire = {
  id: string;
  amount: number;
  currency: string;
  executionDate?: string | null;
  valueDate?: string | null;
  counterpartName?: string | null;
  counterpartReference?: string | null;
  remittanceInformation?: string | null;
  remittanceInformationType?: string | null;
  description?: string | null;
  createdAt?: string | null;
};

// Cursor-paginated, newest-first. Pass `nextCursor` back as `?cursor=` for
// older pages; null/absent `nextCursor` means no more.
export type BankTransactionsWire = {
  transactions: BankTransactionWire[] | null;
  nextCursor?: string | null;
  limit?: number;
};

export const banking = {
  status(creds: CitizenPayApiCredentials): Promise<BankingStatusWire> {
    return request(creds, "GET", "/v2/treasury/banking/status");
  },
  balance(creds: CitizenPayApiCredentials): Promise<BankingBalanceWire> {
    return request(creds, "GET", "/v2/treasury/banking/balance");
  },
  transactions(
    creds: CitizenPayApiCredentials,
    query: { limit?: number; cursor?: string } = {},
  ): Promise<BankTransactionsWire> {
    return request(creds, "GET", "/v2/treasury/banking/transactions", {
      query,
    });
  },
};

// =============================================================================
// Terminal top-ups (top-up by payment, issuer-mints variant)
// =============================================================================
// A pay-pos terminal in `topup` mode sells a "Card top-up <serial>" order the
// member pays by Viva or QR. On a real chain Citizen Pay does not mint: the
// settled order stays `pending` here until the treasury partner mints it to
// the card and reports the hash (app/api/cron/topups). Orders are scoped to
// the treasury of the API key. `amount` is integer cents of the order total
// (the processor commission is the issuer's cost, not the member's).

export type TopUpOrderStateWire =
  | "pending" // paid, not yet credited on chain
  | "credited"
  | "failed"
  | "reversal_pending" // credited, then refunded / reversed — burn due
  | "reversed";

export type TopUpOrderWire = {
  orderId: number;
  // The card the top-up loads; "" for an account top-up (the Citizen Pay
  // app loading its own account, api migration 176), which carries
  // `account` instead.
  serial: string;
  account?: string | null;
  // The mint / burn target, nothing to derive on our side: the card's
  // account under the treasury's card instance, or the account itself.
  cardAddress: string;
  amount: number; // cents
  token: string; // token contract address
  placeId?: string | number | null;
  placeName?: string | null;
  paidAt?: string | null; // RFC3339
  state: TopUpOrderStateWire;
  // Set while a claim is live (10 minutes); null / absent otherwise.
  claimedAt?: string | null;
};

export type TopUpOrdersWire = { topups: TopUpOrderWire[] | null };

// 10-minute claim, like the payout burn-claim: exactly one caller gets a
// `claimId`; a second claim while one is live is 409 "claim in progress".
export type TopUpClaimWire = { claimId: string; expiresAt: string };

export type TopUpReportWire = { claimId: string; txHash: string };

export const topups = {
  list(
    creds: CitizenPayApiCredentials,
    state: "pending" | "reversal_pending",
  ): Promise<TopUpOrdersWire> {
    return request(creds, "GET", "/v2/treasury/topups", { query: { state } });
  },
  // 409 texts: `claim in progress`, `already credited`, `not pending`.
  claim(
    creds: CitizenPayApiCredentials,
    orderId: number,
  ): Promise<TopUpClaimWire> {
    return request(
      creds,
      "POST",
      `/v2/treasury/topups/${encodeURIComponent(String(orderId))}/claim`,
      { timeoutMs: 30_000 },
    );
  },
  // Report the mint: sets `topup_state = credited` + the hash. 409 texts:
  // `already credited`, `not pending`, `claim does not match`.
  credit(
    creds: CitizenPayApiCredentials,
    orderId: number,
    body: TopUpReportWire,
  ): Promise<unknown> {
    return request(
      creds,
      "POST",
      `/v2/treasury/topups/${encodeURIComponent(String(orderId))}/credit`,
      { body, timeoutMs: 30_000 },
    );
  },
  // Report the burn of a refunded top-up: sets `topup_state = reversed`.
  // Same 409 texts as `credit`.
  reverse(
    creds: CitizenPayApiCredentials,
    orderId: number,
    body: TopUpReportWire,
  ): Promise<unknown> {
    return request(
      creds,
      "POST",
      `/v2/treasury/topups/${encodeURIComponent(String(orderId))}/reverse`,
      { body, timeoutMs: 30_000 },
    );
  },
};
