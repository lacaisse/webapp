// SPDX-License-Identifier: AGPL-3.0-or-later
// CitizenPay client interface. Extracted to its own module so both the
// mock (`client.ts`) and the live HTTP implementation (`live-client.ts`)
// can implement it without an import cycle through the factory.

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
  PaymentRequestState,
  Payout,
  PayoutBurnClaimed,
  PayoutBurnReport,
  PayoutDeduction,
  PayoutDraft,
  PayoutDraftPreview,
  PayoutFeeConfig,
  PayoutFeeConfigEcho,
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
  TreasuryPaymentSettings,
  TreasuryPaymentSettingsUpdate,
  TreasuryStats,
} from "./types";

export interface CitizenPayClient {
  /**
   * Register a physical card with CitizenPay. The fund hands a card with a
   * known NFC serial to a member; we call this to create the corresponding
   * on-chain wallet on CP's side. Returns the wallet `account` we then
   * store on the local Card row.
   */
  registerCard(input: RegisterCardInput): Promise<RegisteredCard>;

  /**
   * Register many physical cards with CitizenPay in one call (bulk import).
   * Returns counts only — CP doesn't echo the created cards' addresses, so
   * the caller hydrates accounts afterwards via `getCitizenPayCard`.
   * `conflicts` = serials CP already knew about (treated as success).
   */
  bulkCreateCards(
    serials: string[],
  ): Promise<{ created: number; conflicts: number }>;

  /**
   * Tell CP to stop accepting charges from this card (member reported lost,
   * suspicious activity, etc.). Idempotent — calling it on an already-
   * blocked card is a no-op.
   */
  blockCard(serialNumber: string): Promise<void>;

  /**
   * The uncollected terminal sales on a merchant's place (pending, cancelled
   * once stale, failed) — what `chargeCardForOrder` can charge, newest
   * first. Empty for a place with nothing open.
   */
  listOpenPlaceOrders(placeId: string): Promise<OpenPlaceOrder[]>;

  /**
   * Charge a card for one of those sales. CP claims the order first so a
   * double submit never pays twice, then settles it as the terminal would
   * have. Throws CitizenPayApiError on refusal: 428 when the card has a PIN
   * and none was sent (resend with `pinHash`), 403 invalid pin / blocked
   * card / badge, 402 insufficient balance, 409 already paid or being
   * charged, 502 outcome unknown (the order is being confirmed — never
   * retry).
   */
  chargeCardForOrder(
    orderId: number,
    input: CardChargeCardInput,
  ): Promise<CardChargeResult>;

  /**
   * Charge a card for a sale the terminal never recorded: CP creates the
   * order on the place as the terminal would have, then charges. Every
   * refusal is applied before the order exists, except a charge that fails
   * after creation (402/500): the error body then names the order
   * (`orderId`, `orderStatus: "pending"`) and the next attempt goes through
   * `chargeCardForOrder`. A retry with the same `idempotencyKey` continues
   * with the order the first attempt created.
   */
  chargeCardOnPlace(
    placeId: string,
    input: CardChargeOnPlaceInput,
  ): Promise<CardChargeResult>;

  /** Reverse of `blockCard`. Idempotent. */
  unblockCard(serialNumber: string): Promise<void>;

  /**
   * Submit a mint to CP. Returns a tx hash we can poll later for
   * confirmation. On v2 the underlying top-up is synchronous, but we keep
   * the PENDING/poll shape so the cron + mock + future-async semantics all
   * line up.
   */
  submitMint(input: SubmitMintInput): Promise<SubmittedOperation>;

  /**
   * Poll CP for the current state of a previously-submitted operation.
   * The polling cron uses this to flip PENDING rows to CONFIRMED / FAILED.
   */
  getOperationStatus(txHash: string): Promise<OperationStatusResult>;

  /**
   * Fetch bank movements CP has detected on the fund's account, since the
   * fund's last-sync watermark. Bank-sync uses this to mirror deposits
   * locally, match them to members, and trigger PAY_AND_GO mints. Backed by
   * the same banking feed as `getBankTransactionPayloadPage` — it pages until
   * it crosses the watermark.
   */
  listBankTransactions(
    input: ListBankTransactionsInput,
  ): Promise<ListBankTransactionsResult>;

  /**
   * One cursor-paginated page of ingest-shaped bank transactions
   * (newest-first), for the manual full-sync. Pass the returned `nextCursor`
   * back to load the next (older) page; a `null` cursor means history is
   * exhausted. Same feed as `listBankTransactions`, but caller-paged so the
   * UI can show progress without one long-running request.
   */
  getBankTransactionPayloadPage(query?: {
    limit?: number;
    cursor?: string;
  }): Promise<BankTransactionPayloadPage>;

  /**
   * List all merchant places connected to this treasury, with their on-chain
   * wallet address when available. Used by the token explorer to enumerate
   * non-card holders (places receive token payments from cards) and by the
   * merchant sync to discover newly-connected places.
   */
  listPlaces(): Promise<ListPlacesResult>;

  /**
   * Disconnect a business from this treasury — CP removes the token from
   * every place under that business. Idempotent: a missing business
   * (already disconnected) is treated as success. The caller is
   * responsible for clearing the local `citizenPayPlaceId` / `businessId`
   * fields on all sibling Merchant rows after this returns.
   */
  disconnectBusiness(businessId: string): Promise<void>;

  /**
   * Mint + send an email invite to a merchant. CP sends the branded
   * email; we just need to persist the returned token so the callback
   * can look it up. Calling again for the same email auto-rejects the
   * previous pending invite on CP's side.
   */
  createMerchantInvite(args: {
    email: string;
    redirectUri?: string;
  }): Promise<CitizenPayInvite>;

  /**
   * Server-side verification of an invite token. Used by the callback
   * route to confirm the status CP put on the redirect query string —
   * those query params are a hint, not proof.
   */
  getMerchantInvite(token: string): Promise<CitizenPayInvite | null>;

  /**
   * Fetch a CitizenPay-hosted profile (display name, avatar) for an
   * on-chain account. Returns null when CP has no profile for the address.
   * Used by the token explorer to label external wallets that aren't a
   * local card/place/minter.
   */
  getProfile(account: string): Promise<CitizenPayProfile | null>;

  /**
   * Batch-fetch CitizenPay-hosted profiles. The returned array is
   * positionally aligned with `accounts` — same length, `null` for misses.
   * Used by the 3-tier address resolver to fill the persisted cache in one
   * round-trip per page render. Caller is responsible for chunking >200
   * accounts (CP's per-request cap).
   */
  getProfiles(accounts: string[]): Promise<Array<CitizenPayProfile | null>>;

  /**
   * Top up a card by serial — mints tokens to the card's CP-managed
   * wallet and returns the on-chain tx hash. The v2 endpoint is
   * synchronous; the returned hash is already confirmed.
   */
  topUpCard(input: CardOperationInput): Promise<CardOperationResult>;

  /**
   * Withdraw from a card by serial — burns tokens from the card's
   * CP-managed wallet and returns the on-chain tx hash. Synchronous on v2.
   */
  withdrawFromCard(input: CardOperationInput): Promise<CardOperationResult>;

  /**
   * List the cards CitizenPay knows about for this treasury. Used by
   * the cards reconciliation view to surface drift against local Card rows.
   * Iterates pagination internally — the call site receives a full list.
   */
  listCitizenPayCards(input?: ListCardsInput): Promise<ListCardsResult>;

  /**
   * Update a card's status on CitizenPay. Used by the sync page to push
   * the locally-authoritative status to CP when the two diverged. Throws
   * `CitizenPayApiError` with status 409 when the api refuses the change —
   * a plain ACTIVE on a card the api PIN-blocked after three wrong PIN
   * entries: that block is the api's and is imported, never overwritten
   * (services/card/pin-block.ts; `unblockCardPin` is the explicit lift).
   */
  setCardStatus(
    serialNumber: string,
    status: "ACTIVE" | "INACTIVE" | "BLOCKED",
  ): Promise<void>;

  /**
   * Lift a PIN block (`pin_blocked_at` on the api): `PATCH {status:"active",
   * unblock:true}`, the explicit unblock the api demands, which also resets
   * the wrong-entry counter and writes the api's `unblocked` event. Throws
   * `CitizenPayApiError` 409 when this treasury is not the card's issuer
   * (an enrolled fund cannot lift the issuer's block).
   */
  unblockCardPin(serialNumber: string): Promise<void>;

  /**
   * The card's refused terminal taps in this treasury's view, newest first
   * (`GET /v2/treasury/cards/{serial}/refusals`), at most `limit` (default
   * 20). Empty when the api does not know the card.
   */
  listCardRefusals(
    serialNumber: string,
    limit?: number,
  ): Promise<CardChargeRefusal[]>;

  /**
   * Set (or clear, with null) the card another card pulls from when its own
   * balance can't cover a charge. Both cards must belong to the treasury;
   * CP rejects self-references and foreign cards with a 400.
   */
  setCardSource(
    serialNumber: string,
    sourceSerial: string | null,
  ): Promise<void>;

  /**
   * Publish the holder's display name for a card (shown on the public card
   * wallet). `null` resets it to CitizenPay's default `Card <serial>`.
   * Throws `CitizenPayApiError` on a non-2xx (404 when the serial doesn't
   * resolve) — callers treat this as best-effort.
   */
  setCardHolderName(serialNumber: string, name: string | null): Promise<void>;

  /**
   * Attach the card to a member login at Citizen Pay (`holderRef` = the La
   * Caisse User id, the wallet JWT's `sub`) or, with null, detach it. An
   * attached card is private on the public wallet and can vote. Only the
   * issuing fund's key may set it. Throws `CitizenPayApiError` on a non-2xx
   * — 404 while the api route is not deployed (services/card/holder-sync.ts
   * tolerates it).
   */
  setCardHolder(serialNumber: string, holderRef: string | null): Promise<void>;

  /**
   * Set (or clear, with null or 0) the weekly cap in cents on what the card
   * may pull from its source. The week runs Monday–Sunday Europe/Brussels.
   * The cap only matters while a source is set.
   */
  setCardSourceLimit(
    serialNumber: string,
    limitCents: number | null,
  ): Promise<void>;

  /**
   * Read a card's source serial, weekly source cap and this week's usage of
   * it (all null when none / card unknown). Narrow read for the card detail
   * page — unlike `getCitizenPayCard` it doesn't trigger the balance
   * side-call.
   */
  getCardSourceInfo(serialNumber: string): Promise<CardSourceInfo>;

  /**
   * Delete a card on CitizenPay by serial — used to clean up CP orphans
   * (cards present on CP but missing from our local DB). The local Card
   * delete flow also calls this to keep the two sides in lockstep.
   * Idempotent: missing cards are treated as already-deleted.
   */
  deleteCard(serialNumber: string): Promise<void>;

  /**
   * Read-only fetch of a single CP card with its on-chain account.
   * Used by the import flow on /cards/sync to pull CP-only cards into
   * the local DB. Returns null when the card doesn't exist on CP.
   */
  getCitizenPayCard(
    serialNumber: string,
  ): Promise<CitizenPayCardDetail | null>;

  /**
   * The connected treasury's slug — the `network` segment of a card's public
   * tap URL (https://tap.citizenpay.xyz/card/<serial>?network=<slug>). Cached
   * on `Fund.citizenPayTreasurySlug` at connect time; this is the live read
   * used to backfill that cache for funds connected before it was stored.
   * Returns null when the treasury has no slug.
   */
  getTreasurySlug(): Promise<string | null>;

  /**
   * Register (or rotate) the treasury events webhook with the api: the url
   * it posts `card.blocked` / `card.unblocked` to and the HMAC secret it
   * signs them with (`PATCH /v2/treasury { eventsWebhookUrl,
   * eventsWebhookSecret }`). See services/citizenpay/events-webhook.ts.
   */
  setTreasuryEventsWebhook(webhook: {
    url: string;
    secret: string;
  }): Promise<void>;

  /**
   * The business that operates the treasury — `issued_by_business_id` of
   * `GET /v2/treasury`. Its Ponto connection is what `getBankingStatus`
   * reports on, and the CP dashboard's banking/billing pages live under it.
   * Cached on `Fund.citizenPayBusinessId` at connect time; this is the live
   * read used to backfill that cache for funds connected before it was stored.
   * Returns null when the treasury reports no business.
   */
  getTreasuryBusinessId(): Promise<string | null>;

  /**
   * Draft payouts: paid/refunded orders not yet attached to a payout,
   * grouped by place. Computed live — calling it never mutates anything.
   * Optional half-open `[from, to)` window narrows the orders considered;
   * omitted means all unassigned orders. Only places with positive net
   * are returned. Drives the Payments → Payouts "Drafts" view.
   */
  listPayoutDrafts(query?: {
    from?: string;
    to?: string;
  }): Promise<PayoutDraft[]>;

  /**
   * Aggregated merchant sales for the treasury: grand total, per-month series
   * and per-place breakdown. Unlike the drafts, it covers every
   * payout-eligible order whether or not it's already settled in a payout.
   * Optional half-open `[from, to)` window on the order's creation time;
   * omitted means all time. Months are UTC ("YYYY-MM", ascending), places by
   * total desc. Money is EUR decimal strings, signed so refunds subtract.
   * Computed live, read-only. Drives the statistics page.
   */
  getStats(query?: { from?: string; to?: string }): Promise<TreasuryStats>;

  /**
   * Live count/total for one place over a required `[from, to)` range —
   * what the create-payout dialog shows before the admin commits. Same
   * shape as a draft row plus the echoed range.
   */
  previewPayoutDraft(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<PayoutDraftPreview>;

  /**
   * Materialise a pending payout from a place + range — atomically claims
   * the matching orders (they drop out of drafts). Throws on no payable
   * orders / bad range (the API returns 400) or a place that isn't ours
   * (403).
   */
  createPayout(args: {
    placeId: string;
    from: string;
    to: string;
  }): Promise<CreatedPayout>;

  /**
   * The exact orders inside a payout, paginated (limit max 50). Drives the
   * order-review + reconciliation step. Each order carries its settlement
   * `txHash` + payer `account`; the page envelope carries the place's
   * `placeAccountAddress` (the mint destination).
   */
  getPayoutOrders(
    payoutId: string,
    query?: { limit?: number; offset?: number },
  ): Promise<PayoutOrdersPage>;

  /**
   * Record a new settlement hash on an order after the dashboard has minted
   * (the no-tx-hash / unsettled case). The server re-runs its confirmation
   * lifecycle against the hash. Only valid while the payout is pending.
   */
  recordOrderTxHash(
    payoutId: string,
    orderId: number,
    txHash: string,
  ): Promise<void>;

  /**
   * Manually add an order to a pending payout — for an amount that exists
   * off-CP (a bank transfer reconciled by hand, a manual adjustment, …).
   * EUR decimal amounts: `fees` is the processor cut withheld at source (0 for
   * a bank transfer), `payoutFee` the platform cut on this order; CP validates
   * `fees + payoutFee ≤ total`. `description` carries the bank-transfer
   * reference when created from a transaction. Returns the created order + the
   * payout's recomputed totals. Only valid while the payout is pending (CP
   * returns 409 otherwise). Backed by `POST /v2/treasury/payouts/{id}/orders`.
   */
  createPayoutOrder(
    payoutId: string,
    input: CreatePayoutOrderInput,
  ): Promise<CreatedPayoutOrder>;

  /**
   * Preview existing unassigned orders that could be pulled into a pending
   * payout — for orders that arrived late or fell outside the original range.
   * `from`/`to` are RFC3339 timestamps windowing the order's creation date.
   * Paginated (limit max 50); the `summary` aggregates the whole window so the
   * UI can show a running total before the operator deselects rows. Backed by
   * `GET /v2/treasury/payouts/{id}/addable-orders`. Throws (400) on a bad range,
   * (409) when the payout isn't pending.
   */
  getAddableOrders(
    payoutId: string,
    query: { from: string; to: string; limit?: number; offset?: number },
  ): Promise<AddableOrdersPage>;

  /**
   * Add the selected existing orders to a pending payout. All-or-nothing: if
   * any id can't be added, CP applies nothing and throws a CitizenPayApiError
   * (status 422) whose `body.rejected` lists each `{ id, reason }`. Returns how
   * many were assigned + the payout's recomputed totals. Backed by
   * `POST /v2/treasury/payouts/{id}/add-orders`. Throws (409) when the payout is
   * no longer pending.
   */
  addOrdersToPayout(
    payoutId: string,
    orderIds: number[],
  ): Promise<AddOrdersResult>;

  /**
   * Archive an order out of a pending payout (unlink + recompute totals).
   * Returns the payout's recomputed totals so the UI can update in place.
   */
  archiveOrder(payoutId: string, orderId: number): Promise<ArchivedPayout>;

  /**
   * Rewrite a pending payout's settlement window. Both fields are optional —
   * an omitted one keeps its stored value — but at least one is required.
   *
   * The window is a label, not a filter: the orders were claimed when the
   * payout was created and stay linked, so widening the period pulls in no new
   * orders (they stay in the next draft) and no total, fee or net moves. Use it
   * when a payout covers a named period — "July" — but was created over the
   * range that happened to contain orders, e.g. 1–28 July. Pending-only, like
   * setManualDeduction. Backed by PATCH /v2/treasury/payouts/{id}.
   */
  updatePayoutPeriod(
    payoutId: string,
    input: { startDate?: string; endDate?: string },
  ): Promise<PayoutPeriod>;

  /**
   * Set a payout's manual deduction (+ comment), recomputing `net`
   * (total − fees − payoutFees − deduction). EUR decimal `amount`; "0" clears
   * it, and CP rejects anything above total − fees − payoutFees. Only
   * valid while the payout isn't complete (CP rejects otherwise). Returns the
   * recomputed totals so the UI can update the header in place. Backed by
   * POST /v2/treasury/payouts/{id}/manual-deduction.
   */
  setManualDeduction(
    payoutId: string,
    input: SetManualDeductionInput,
  ): Promise<PayoutDeduction>;

  /**
   * Clear a payout's manual deduction + comment (resets to 0 / null), with
   * `net` back to total − fees − payoutFees. Same `pending`-only gate as
   * setManualDeduction.
   * Returns the recomputed totals. Backed by DELETE
   * /v2/treasury/payouts/{id}/manual-deduction.
   */
  clearManualDeduction(payoutId: string): Promise<PayoutDeduction>;

  /**
   * The treasury's bank-connection status (Ponto). Read-only — activation
   * runs through the merchant dashboard's OAuth flow, not a treasury API key.
   * Degrades to a "not connected" status rather than throwing.
   */
  getBankingStatus(): Promise<BankingStatus>;

  /**
   * The connected bank account's balance (native decimals, not cents).
   * Throws (422) when there's no connection — callers degrade.
   */
  getBankingBalance(): Promise<BankBalance>;

  /**
   * One cursor-paginated page of bank-account transactions, newest-first.
   * Pass the returned `nextCursor` back to load older pages. Throws (422)
   * when there's no connection.
   */
  getBankingTransactions(query?: {
    limit?: number;
    cursor?: string;
  }): Promise<BankTransactionsPage>;

  /**
   * Merchant payouts awaiting settlement — CP has aggregated the tokens a
   * place collected over a period but the treasury hasn't paid the fiat
   * leg yet. Drives the pending side of the Payments → Payouts view.
   */
  listPendingPayouts(): Promise<Payout[]>;

  /**
   * Payouts whose settlement has run (burnt / complete). Drives the
   * completed side of the Payments → Payouts view.
   */
  listCompletedPayouts(): Promise<Payout[]>;

  /**
   * Full detail for one payout — total / source-withheld fees / platform
   * payout fees / manual deduction (+ comment) / net.
   * Backed by GET /v2/treasury/payouts/{id}. Carries the stored status
   * only (use getPayoutStatus for the live lifecycle). Throws (404) when the
   * id isn't found — callers degrade.
   */
  getPayout(payoutId: string): Promise<Payout>;

  /**
   * Live status of a single payout, plus the Ponto `signingUrl` while it's
   * `payment-pending`. The signing link is only returned when `redirectUrl`
   * is supplied (an https URL Ponto sends the operator to after signing).
   * `psuIp` is the browser user's IP (sent as `PSU-IP-Address`, see
   * services/http/psu-ip.ts); omit it when no person in a browser triggered
   * the read (MCP / agent, cron).
   */
  getPayoutStatus(
    payoutId: string,
    opts?: { redirectUrl?: string; psuIp?: string },
  ): Promise<PayoutStatusDetail>;

  /**
   * Step 1 of settlement: ask CP to create the SEPA payment for this payout.
   * Returns a `signingUrl` the admin opens at their bank to authorise the
   * transfer, or `{ alreadyCreated: true }` when CP already has a live
   * payment (nothing new to sign). `psuIp` as for getPayoutStatus.
   */
  createPayoutPayment(
    payoutId: string,
    args?: { redirectUrl?: string; psuIp?: string },
  ): Promise<CreatePayoutPaymentResult>;

  /**
   * Report the on-chain burn for this payout to CP. The dashboard burns the
   * place's tokens (the payout `net`) with its own minter wallet, then hands
   * CP the resulting tx hash; CP marks the payout `burnt`. CP no longer burns
   * server-side. When `destination` is supplied, CP also sweeps the retained
   * cut (payoutFees + manualDeduction) from the place account to it and returns
   * the transfer hash + amount — the source-withheld `fees` are not part of it,
   * they never entered the place's wallet. Irreversible — confirm with the
   * admin before the burn.
   */
  burnPayout(
    payoutId: string,
    txHash: string,
    destination?: string,
    claimId?: string,
  ): Promise<PayoutBurnReport>;

  /**
   * Take the burn claim BEFORE burning a payout's tokens on chain, so exactly
   * one concurrent attempt can proceed. Pass the returned `claimId` to
   * `burnPayout` (or `releasePayoutBurn` if the burn never went out). Throws
   * CitizenPayApiError 409 when the payout is already burnt / complete or
   * another claim is in flight (`burn already in progress`, body carries
   * `claimedAt`). Backed by POST /v2/treasury/payouts/{id}/burn-claim.
   */
  claimPayoutBurn(payoutId: string): Promise<PayoutBurnClaimed>;

  /**
   * Release a burn claim. With `claimId`, only that claim (409 on mismatch);
   * with `force: true`, whatever external claim is there — only after a human
   * checked the chain that nothing was burned. Idempotent when there's no
   * claim. Backed by DELETE /v2/treasury/payouts/{id}/burn-claim.
   */
  releasePayoutBurn(
    payoutId: string,
    args: { claimId?: string; force?: boolean },
  ): Promise<void>;

  /**
   * Run (or retry) just the fee sweep to `destination` — the standalone,
   * idempotent counterpart to the burn's inline sweep. Use it when a burn's
   * sweep came back pending. Throws CitizenPayApiError on sweep failure (402
   * insufficient, 409 not-burnt/in-progress, 422 config, 503 bundler, 400 bad
   * destination). Backed by POST /v2/treasury/payouts/{id}/fee-transfer.
   */
  feeTransfer(payoutId: string, destination: string): Promise<FeeTransferResult>;

  /**
   * Admin override: mark a payout `complete` without burning tokens or
   * initiating a SEPA payment — for when the treasury settled with the
   * merchant some other way. Pure status flip, allowed from any non-complete
   * status. Backed by `POST /v2/treasury/payouts/{id}/complete`. Confirm with
   * the admin first — it bypasses settlement and can't be undone.
   */
  completePayout(payoutId: string): Promise<void>;

  /**
   * Push the platform fee config to CitizenPay (treasury-level): the rate
   * (`percent`, a decimal-percent string — "2.5" = 2.5%; the live client
   * converts it to integer basis points on the wire) and the cadence at which
   * CP collects it (`collectionFrequency`). Both go in one call because CP
   * takes them in a single PATCH. We are canonical for both values — they're
   * persisted locally first, then synced here. This is the rate behind a
   * payout's `payoutFees`, not the processor commission withheld at source.
   * The fixed fee per order (`fixedFeeCents`) rides in the same PATCH. An api
   * that predates it drops the field without an error, so the call answers
   * CP's echo: the fixed fee only counts as synced when
   * `echo.fixedFeeCents` equals what was sent.
   */
  setPayoutFeeConfig(config: PayoutFeeConfig): Promise<PayoutFeeConfigEcho>;

  /**
   * Businesses exempt from the treasury's fixed fee per order (the
   * percentage still applies). Held by CP only. Backed by
   * `GET /v2/treasury/fee-waivers`; an api that predates the fixed fee
   * answers 404 (`CitizenPayApiError`, status 404) — callers treat that as
   * "not available yet".
   */
  listFeeWaivers(): Promise<FeeWaiver[]>;

  /**
   * Exempt a business from the fixed fee (`PUT /v2/treasury/fee-waivers/{id}`,
   * idempotent). Callers must first check the business belongs to one of the
   * fund's own merchants.
   */
  addFeeWaiver(businessId: string): Promise<void>;

  /** Remove a business's exemption (`DELETE /v2/treasury/fee-waivers/{id}`). */
  removeFeeWaiver(businessId: string): Promise<void>;

  /**
   * Set (or clear, with null) the treasury's top-up URL — what the public
   * card wallet's "Add funds" button opens. Carries a literal `{serial}`
   * placeholder the wallet expands per card. We are canonical: the value is
   * derived from the fund's domain + allocation mode
   * (services/citizenpay/top-up-url.ts) and pushed by
   * services/citizenpay/sync-top-up-url.ts. Backed by PATCH /v2/treasury.
   */
  setTreasuryTopUpUrl(url: string | null): Promise<void>;

  /**
   * The treasury's current top-up URL as CP holds it (null when none). Read
   * before clearing so the sync only ever removes a link La Caisse published
   * itself — a treasury may carry a CP-managed value (e.g. CP's own checkout)
   * that isn't ours to touch. Backed by GET /v2/treasury (`top_up_url`).
   */
  getTreasuryTopUpUrl(): Promise<string | null>;

  /**
   * Mark the treasury a La Caisse fund on Citizen Pay (`PATCH /v2/treasury
   * { kind: "fund" }`, api#260) so the Citizen Wallet lists it; `token` is
   * what a plain currency (Monerium EURe, a business token) stays. We are
   * canonical: every treasury La Caisse holds a key for is one of its
   * caisses, so services/citizenpay/sync-fund-kind.ts only ever sends
   * `fund`. Idempotent on the api.
   */
  setTreasuryKind(kind: TreasuryKind): Promise<void>;

  /**
   * The fund's payment settings as CP holds them (fee account, platform
   * payout fee, instant terminal confirmation cap — citizenpay/api#277 and
   * #278), from `GET /v2/treasury`. A field the answer does not carry is
   * `undefined`: the api does not support it yet. Throws on a failed read.
   */
  getTreasuryPaymentSettings(): Promise<TreasuryPaymentSettings>;

  /**
   * `PATCH /v2/treasury` with exactly the keys present in `update` and
   * nothing else; answers the stored values CP echoes back (same
   * `undefined` = not reported rule). Throws `CitizenPayApiError` on a
   * refusal: 400 (invalid or refused value, or an api that knows none of the
   * fields), 409 (the cap's column is missing on the api). La Caisse is
   * canonical; services/citizenpay/sync-payment-settings.ts decides what to
   * send.
   */
  setTreasuryPaymentSettings(
    update: TreasuryPaymentSettingsUpdate,
  ): Promise<TreasuryPaymentSettings>;

  /**
   * CP's public bank directory (Ponto financial institutions) for one
   * country, in CP's order (most used first). The open-banking top-up page
   * shows the ones with `paymentsEnabled`. Backed by `GET /v2/banks`.
   */
  listBanks(query: { country: string }): Promise<CitizenPayBank[]>;

  /**
   * The browser URL of CP's treasury sign door for a top-up-only payment
   * request: CP creates the Ponto request toward the treasury business's bank
   * account (remittance `cp-<paymentRequestId>`), then redirects to the
   * payer's bank, which redirects back to `redirectUri` with
   * `paymentRequestId=<id>` appended. CP does NOT mint for these requests —
   * the caller credits the card. Backed by
   * `GET /v2/treasury/{id}/payments/request/sign?topUpAmount=…&accountAddress=…`.
   */
  topUpSignUrl(input: TopUpSignUrlInput): string;

  /**
   * CP's stored state of a treasury payment request. Null when CP doesn't
   * know the id (404). Backed by
   * `GET /v2/treasury/{id}/payments/request/{paymentRequestId}`.
   */
  getPaymentRequest(
    treasuryId: string,
    paymentRequestId: number,
  ): Promise<PaymentRequestState | null>;

  /**
   * Terminal top-ups awaiting the issuer: `pending` orders to mint to the card,
   * `reversal_pending` orders to burn back. Only the treasury's own token.
   * Backed by `GET /v2/treasury/topups?state=…`.
   */
  listTopUpOrders(state: TopUpOrderState): Promise<TopUpOrder[]>;

  /**
   * Take the 10-minute claim on an order BEFORE minting / burning, so exactly
   * one attempt moves tokens. Throws CitizenPayApiError 409 `claim in
   * progress` while another claim is live, `already credited` / `not pending`
   * when there is nothing left to do. Backed by
   * `POST /v2/treasury/topups/{orderId}/claim`.
   */
  claimTopUpOrder(orderId: number): Promise<TopUpOrderClaim>;

  /**
   * Report the mint of a `pending` top-up (CP sets `credited` + the hash).
   * 409 `already credited` means a previous report landed — the caller treats
   * it as done; `claim does not match` means the claim expired and must be
   * retaken. Backed by `POST /v2/treasury/topups/{orderId}/credit`.
   */
  creditTopUpOrder(orderId: number, report: TopUpOrderReport): Promise<void>;

  /**
   * Report the burn of a `reversal_pending` top-up (CP sets `reversed`). Same
   * 409 rules as `creditTopUpOrder`. Backed by
   * `POST /v2/treasury/topups/{orderId}/reverse`.
   */
  reverseTopUpOrder(orderId: number, report: TopUpOrderReport): Promise<void>;
}
