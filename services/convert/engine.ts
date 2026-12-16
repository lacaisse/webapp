// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { decodeFunctionData, getAddress, parseUnits } from "viem";

import { decryptSecret, encryptSecret } from "@/services/crypto/secret";
import { prisma } from "@/services/db/prisma";
import {
  loadActiveSafe as loadSafeWithOwners,
  proposeConversionStep,
  type ProposeResult,
} from "@/services/safe/proposals";
import { SafeError, type SafeTxSummary } from "@/services/safe/types";
import type { DisplayTokensFund } from "@/services/token/display-tokens";
import type { ExtraToken } from "@/services/token/extra-tokens";

import { formatAmount, percentOf } from "./amounts";
import { COW_CONTRACTS_BY_CHAIN, assetAddress } from "./assets";
import { holderBalance, readFeedRound } from "./chain";
import {
  ERC20_APPROVE_ABI,
  ERC20_APPROVE_SELECTOR,
  GPV2_SETTLEMENT_ABI,
  SET_PRE_SIGNATURE_SELECTOR,
  orderFromJson,
  orderUid,
  type JsonCowOrder,
} from "./cow-order";
import { ORDER_EXPIRY_GRACE_S } from "./legs/cow";
import {
  PRICE_FLOOR_BPS,
  priceConfig,
  priceFromRound,
  requireAboveFloor,
  swapPrice,
  type FeedRound,
  type ReferencePrice,
  type SwapPrice,
} from "./price";
import { runApiSteps, stateOf, walkRow, type ConversionRow } from "./progress";
import { converterById, offeredPairs, type OfferedPair } from "./registry";
import {
  ConvertError,
  legQuoteFromJson,
  legQuoteToJson,
  type Address,
  type AssetId,
  type Call,
  type ConversionState,
  type Converter,
  type Hex,
  type LegQuote,
  type PreparedHttp,
  type QuoteRequest,
  type RelayedHttp,
} from "./types";
import { converterContracts, legContext, prepareChainQuote, quoteChain, walk, type Position, type Walk } from "./walk";

// Quote / start / continue / cancel — the parts of a conversion that create
// Safe proposals (through proposals.ts proposeConversionStep). What happens
// after a proposal executes lives in progress.ts. Module map:
// services/convert/assets.ts.

// A CoW pre-sign order has no maximum validity; a week leaves room for the
// owners' signatures without an order hanging around for ever.
export const ORDER_VALID_FOR_S = 7 * 24 * 3600;

export type ConvertFund = DisplayTokensFund;

async function pairFor(fund: ConvertFund, converterId: string): Promise<OfferedPair> {
  const pair = (await offeredPairs(fund)).find((p) => p.converter.id === converterId);
  if (!pair) throw new ConvertError("no_pair", `Converter ${converterId} is not offered to this fund`);
  return pair;
}

// The Safe as the proposal needs it (owners included), read once per action
// and handed to proposeConversionStep. A SafeError (not found, not active)
// reaches the action as any Safe error does.
async function loadActiveSafe(fund: ConvertFund, safeId: string) {
  const safe = await loadSafeWithOwners(fund.id, safeId);
  if (safe.chainId !== fund.tokenChainId) {
    throw new ConvertError("config", "Safe and fund token are on different chains");
  }
  return { safe, chainId: safe.chainId, address: getAddress(safe.address) };
}

// A quote proposes nothing: the holder's chain and address, without the owners.
async function quoteHolder(fund: ConvertFund, safeId: string) {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: safeId, fundId: fund.id, archivedAt: null },
    select: { chainId: true, address: true, status: true },
  });
  if (!safe) throw new ConvertError("not_found", "Safe not found");
  if (safe.status !== "ACTIVE") throw new ConvertError("invalid_state", "Safe is not active");
  if (safe.chainId !== fund.tokenChainId) {
    throw new ConvertError("config", "Safe and fund token are on different chains");
  }
  return { chainId: safe.chainId, address: getAddress(safe.address) };
}

function parseAmount(amount: string, token: ExtraToken): bigint {
  const fraction = amount.split(".")[1] ?? "";
  if (fraction.length > token.decimals) throw new ConvertError("amount", "Amount has too many decimals");
  let units: bigint;
  try {
    units = parseUnits(amount, token.decimals);
  } catch (e) {
    throw new ConvertError("amount", "Invalid amount", { cause: e });
  }
  if (units <= BigInt(0)) throw new ConvertError("amount", "Amount must be positive");
  return units;
}

/** How many Safe proposals a converter takes: one per swap, plus one for a trailing exact leg. */
export function signingRounds(converter: Converter): number {
  let rounds = 0;
  let pendingExact = false;
  for (const leg of converter.legs) {
    if (leg.exact) pendingExact = true;
    else {
      rounds++;
      pendingExact = false;
    }
  }
  return rounds + (pendingExact ? 1 : 0);
}

export type ConversionQuote = {
  converterId: string;
  from: { symbol: string; decimals: number; amount: string }; // human amounts
  to: { symbol: string; decimals: number; expected: string; min: string };
  amountIn: string; // raw units
  expectedOut: string;
  minOut: string;
  slippageBps: number;
  // What the conversion costs, paid inside the price: the swap's network fee
  // as a share of the input ("0.06"), and as a human amount of the input
  // token. Null when a converter's fee is not expressible in its input.
  cost: { feePercent: string; fee: string } | null;
  rate: string; // output per 1 input at the expected price, 4 decimals, from the raw units
  rounds: number; // Safe proposals the conversion takes
  validUntil: string; // ISO: the order's validTo
  // The reference price the minimum is held to (decision 13), for the dialog.
  price: ConversionPrice;
};

// What the input is worth in the output token at the chain's EUR/USD feed,
// and the least a start accepts (floorBps of it). belowFloor: `minOut` is
// under the floor, so a start would be refused.
export type ConversionPrice = {
  feed: "EUR/USD";
  rate: string; // USD per 1 EUR, as the feed answered (up to 5 decimals)
  updatedAt: string; // ISO: the feed round's time
  marketOut: string; // raw units of the output token
  market: string; // human, cut to 2 decimals
  floorOut: string; // raw units, rounded up
  floor: string; // human, cut to 2 decimals (the raw floor may sit a hair above)
  floorBps: number; // 9500 = 95 %
  belowFloor: boolean;
};

function priceView(p: SwapPrice, ref: ReferencePrice, to: { decimals: number }): ConversionPrice {
  return {
    feed: "EUR/USD",
    rate: formatAmount(ref.answer, ref.decimals, 5),
    updatedAt: ref.updatedAt.toISOString(),
    marketOut: p.marketOut.toString(),
    market: formatAmount(p.marketOut, to.decimals),
    floorOut: p.floorOut.toString(),
    floor: formatAmount(p.floorOut, to.decimals),
    floorBps: PRICE_FLOOR_BPS,
    belowFloor: p.belowFloor,
  };
}

// The chain's reference price, read now and checked (price.ts). No price —
// an RPC error, a stale, odd or missing feed — refuses with price_refused.
async function readReferencePrice(chainId: number, now: Date) {
  const cfg = priceConfig(chainId);
  let round: FeedRound;
  try {
    round = await readFeedRound({ chainId, feed: cfg.feed });
  } catch (e) {
    throw new SafeError("price_refused", "The reference price could not be read", { cause: e });
  }
  return { cfg, price: priceFromRound(round, cfg, now) };
}

type QuoteArgs = {
  fund: ConvertFund;
  safeId: string;
  converterId: string;
  amount: string;
  slippageBps: number;
  now?: Date;
};

// What a quote is about, resolved once for prepareQuote and quoteConversion
// alike: the pair the fund is offered, the Safe as holder, the amount in
// raw units, and the request the legs are asked with.
async function quoteContext(a: QuoteArgs) {
  const pair = await pairFor(a.fund, a.converterId);
  const { chainId, address } = await quoteHolder(a.fund, a.safeId);
  const units = parseAmount(a.amount, pair.from);
  const request: QuoteRequest = {
    chainId,
    holder: address,
    amountIn: units,
    slippageBps: a.slippageBps,
    validFor: ORDER_VALID_FOR_S,
    now: a.now ?? new Date(),
  };
  return { pair, units, request };
}

/**
 * The outside request a quote makes, for the admin's browser to make it
 * (browser-quote.ts): the orderbook rate-limits per IP, and the browser's
 * address is not the server's shared one. Null: the quote calls nothing out.
 */
export async function prepareQuote(a: QuoteArgs): Promise<PreparedHttp | null> {
  const { pair, request } = await quoteContext(a);
  return prepareChainQuote(pair.converter, request);
}

export async function quoteConversion(a: QuoteArgs & { relayed?: RelayedHttp }): Promise<ConversionQuote> {
  const { pair, units, request } = await quoteContext(a);
  const q = await quoteChain(pair.converter, { ...request, relayed: a.relayed });
  const ref = await readReferencePrice(request.chainId, request.now);
  const swap = swapPrice(pair.converter, ref.cfg, ref.price, q.legs);
  return {
    converterId: pair.converter.id,
    from: { symbol: pair.from.symbol, decimals: pair.from.decimals, amount: formatAmount(units, pair.from.decimals) },
    to: {
      symbol: pair.to.symbol,
      decimals: pair.to.decimals,
      expected: formatAmount(q.expectedOut, pair.to.decimals),
      min: formatAmount(q.minOut, pair.to.decimals),
    },
    amountIn: units.toString(),
    expectedOut: q.expectedOut.toString(),
    minOut: q.minOut.toString(),
    slippageBps: a.slippageBps,
    cost:
      q.fee === null
        ? null
        : { feePercent: percentOf(q.fee, units), fee: formatAmount(q.fee, pair.from.decimals) },
    // expectedOut / amountIn, kept in the output token's fixed point.
    rate: formatAmount(
      (q.expectedOut * BigInt(10) ** BigInt(pair.from.decimals)) / units,
      pair.to.decimals,
      4,
    ),
    rounds: signingRounds(pair.converter),
    validUntil: q.validUntil.toISOString(),
    price: priceView(swap, ref.price, pair.to),
  };
}

/** The CoW orders a conversion's state records as posted (its api results). */
export function postedOrders(state: ConversionState): JsonCowOrder[] {
  const orders: JsonCowOrder[] = [];
  for (const leg of state.legs) {
    for (const r of leg.results) {
      const order = r.kind === "api" ? (r.data as { order?: JsonCowOrder } | undefined)?.order : undefined;
      if (order && typeof order === "object") orders.push(order);
    }
  }
  return orders;
}

// Every call of a step must target one of the converter's contracts with a
// function that leg listed for it, an ERC-20 approval may only be the exact
// sell amount to CoW's vault relayer, and a pre-signature may only switch on
// an order this conversion posted (`orders`, from its state), hashed again
// here, paying out to the holder. A leg could never do otherwise today; this
// keeps a future leg, and the stored row, honest.
export function checkCalls(a: {
  converter: Converter;
  chainId: number;
  holder: Address;
  position: Position;
  orders: JsonCowOrder[];
}): void {
  const allowed = converterContracts(a.converter, a.chainId);
  const cow = COW_CONTRACTS_BY_CHAIN[a.chainId];
  if (a.position.step.kind !== "calls") throw new ConvertError("invalid_state", "Not a calls step");
  for (const call of a.position.step.calls) {
    const selectors = allowed.get(getAddress(call.to));
    if (!selectors) {
      throw new ConvertError("contract_refused", `Call to ${call.to} is outside the converter's contracts`);
    }
    const selector = call.data.slice(0, 10).toLowerCase();
    if (call.data.length < 10 || !selectors.has(selector)) {
      throw new ConvertError("contract_refused", `Call to ${call.to} is not a function the converter may call (${selector})`);
    }
    if (selector === ERC20_APPROVE_SELECTOR) {
      const { args } = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: call.data });
      const [spender, amount] = args as readonly [Address, bigint];
      if (!cow || getAddress(spender) !== getAddress(cow.vaultRelayer)) {
        throw new ConvertError("contract_refused", `Approval to ${spender} is not the CoW vault relayer`);
      }
      if (amount !== a.position.amountIn) {
        throw new ConvertError("contract_refused", `Approval of ${amount} is not the step's input ${a.position.amountIn}`);
      }
    }
    if (selector === SET_PRE_SIGNATURE_SELECTOR) {
      const { args } = decodeFunctionData({ abi: GPV2_SETTLEMENT_ABI, data: call.data });
      const [uid, signed] = args as readonly [Hex, boolean];
      if (!cow || getAddress(call.to) !== getAddress(cow.settlement)) {
        throw new ConvertError("contract_refused", `Pre-signature on ${call.to} is not the CoW settlement`);
      }
      if (signed !== true) throw new ConvertError("contract_refused", "Pre-signature does not switch the order on");
      const holder = getAddress(a.holder);
      const posted = a.orders.some((j) => {
        try {
          const o = orderFromJson(j);
          return (
            getAddress(o.receiver) === holder &&
            orderUid(a.chainId, cow.settlement, o, holder).toLowerCase() === uid.toLowerCase()
          );
        } catch {
          return false;
        }
      });
      if (!posted) {
        throw new ConvertError("contract_refused", `Pre-signature of ${uid} is not an order this conversion posted`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// One open conversion per sell token and Safe
// ---------------------------------------------------------------------------
// Two open conversions selling the same token from one Safe would approve
// the vault relayer over each other, so one of them could not fill. Open =
// PROPOSED, READY or FILLING, except what can no longer fill: a PROPOSED or
// READY row whose pending order ran out is moved to EXPIRED on the way (its
// pre-signature would switch on an order the settlement refuses), and a
// FILLING row past its order's validity plus the grace is left to the cron
// (it may still record a fill) but holds nothing. The check runs before the
// order is posted, and again under a per-(Safe, token) advisory lock in the
// transaction that writes the row, so two starts at once cannot both pass.

const OPEN_STATUSES = ["PROPOSED", "READY", "FILLING"] as const;

type ConversionDb = { fundConversion: Pick<typeof prisma.fundConversion, "findMany" | "updateMany"> };

const openLockKey = (safeId: string, fromAsset: string) => `convert-open:${safeId}:${fromAsset}`;

async function holdsSlot(db: ConversionDb, row: ConversionRow, now: Date): Promise<boolean> {
  if (row.status === "FILLING") {
    return !row.validUntil || now.getTime() <= row.validUntil.getTime() + ORDER_EXPIRY_GRACE_S * 1000;
  }
  let pendingOrderLegs: number[];
  let state: ConversionState;
  try {
    state = stateOf(row);
    const w = walkRow(row, state, now);
    if (w.done) return true;
    const converter = converterById(row.converterId);
    pendingOrderLegs = w.position.appliesTo.filter((i) => !converter.legs[i].exact);
  } catch {
    return true; // a row the walk cannot read is not guessed about: cancel or repair it
  }
  const expired = pendingOrderLegs.some((i) => new Date(state.legs[i].quote.validUntil) <= now);
  if (!expired) return true;
  await db.fundConversion.updateMany({
    where: { id: row.id, fundId: row.fundId, status: row.status },
    data: { status: "EXPIRED", completedAt: now },
  });
  return false;
}

/** Refuse (conversion_open) while another conversion still sells `fromAsset` from this Safe. */
export async function assertNoOpenConversion(
  db: ConversionDb,
  a: { fundId: string; safeId: string; fromAsset: AssetId; now: Date },
): Promise<void> {
  const rows = await db.fundConversion.findMany({
    where: { fundId: a.fundId, safeId: a.safeId, fromAsset: a.fromAsset, status: { in: [...OPEN_STATUSES] } },
  });
  for (const row of rows) {
    if (await holdsSlot(db, row, a.now)) {
      throw new SafeError("conversion_open", `Conversion ${row.id} (${row.status}) still sells ${a.fromAsset} from this Safe`);
    }
  }
}

function summaryFor(a: {
  conversionId: string;
  converter: Converter;
  step: number;
  position: Position;
  from: { symbol: string; decimals: number; amountIn: bigint };
  to: { symbol: string; decimals: number; minOut: bigint };
  validUntil: Date | null;
}): Extract<SafeTxSummary, { kind: "CONVERSION" }> {
  if (a.position.step.kind !== "calls") throw new ConvertError("invalid_state", "Not a calls step");
  return {
    kind: "CONVERSION",
    conversionId: a.conversionId,
    converterId: a.converter.id,
    step: a.step,
    steps: signingRounds(a.converter),
    label: a.position.step.label,
    from: { symbol: a.from.symbol, amount: formatAmount(a.from.amountIn, a.from.decimals) },
    to: { symbol: a.to.symbol, minAmount: formatAmount(a.to.minOut, a.to.decimals) },
    ...(a.validUntil ? { validUntil: a.validUntil.toISOString() } : {}),
    calls: a.position.step.calls.map((c: Call) => ({
      to: c.to,
      label: c.label,
      ...(c.value > BigInt(0) ? { value: c.value.toString() } : {}),
    })),
  };
}

// The holder must still hold the step's input (the conversion's input for
// the first step; the WXDAI a fill left behind for a mint).
async function requireHolderBalance(a: {
  chainId: number;
  holder: Address;
  asset: AssetId;
  amountIn: bigint;
}): Promise<void> {
  const balance = await holderBalance({ chainId: a.chainId, holder: a.holder, token: assetAddress(a.asset) });
  if (balance < a.amountIn) {
    throw new ConvertError("funds_moved", `Holder has ${balance} of ${a.asset}, the step needs ${a.amountIn}`);
  }
}

export type StartConversionInput = {
  converterId: string;
  amount: string; // human decimal
  minOut: string; // raw units the user accepted (from the quote they saw)
  slippageBps: number;
  relayed?: RelayedHttp; // the fresh quote, as the browser fetched it (prepareQuote)
};

export type Started = { conversionId: string; proposal: ProposeResult };

// Starting a conversion stops half-way when its first api step (the CoW
// order post) is one the holder's browser should make (browser-relay.ts):
// the browser gets the exact request and a sealed ticket, and brings both
// the answer and the ticket back to completeStart.
export type StartOutcome =
  | { kind: "started"; started: Started }
  | { kind: "relay"; request: PreparedHttp; ticket: string };

// What completeStart needs to carry on from: the quote the start was
// checked against (as the leg state), the api step waiting on its answer,
// and the row's figures. Sealed (AES-GCM, services/crypto/secret.ts) and
// bound to the fund, Safe and admin, so it is opaque to the browser that
// carries it, cannot be altered, and cannot be presented elsewhere.
type StartTicket = {
  v: 1;
  fundId: string;
  safeId: string;
  userId: string;
  converterId: string;
  amountIn: string;
  expectedOut: string;
  minOut: string;
  slippageBps: number;
  validUntil: string; // ISO
  state: ConversionState; // leg quotes, no results yet
  pending: { legIndex: number; data: unknown }; // Leg.apiRequest's pending
  exp: number; // unix ms
};
// A posted order waits a week for its pre-signature; the browser's trip to
// the orderbook takes seconds. Long enough for a slow network, short enough
// that a forgotten tab does not start on last week's quote.
const START_TICKET_TTL_MS = 5 * 60 * 1000;

const ticketAad = (fundId: string, safeId: string, userId: string) => `convert-start:${fundId}:${safeId}:${userId}`;

function sealTicket(t: StartTicket): string {
  return encryptSecret(JSON.stringify(t), ticketAad(t.fundId, t.safeId, t.userId));
}

function openTicket(sealed: string, fundId: string, safeId: string, userId: string, now: Date): StartTicket {
  let json: string;
  try {
    json = decryptSecret(sealed, ticketAad(fundId, safeId, userId));
  } catch (e) {
    throw new ConvertError("invalid_state", "Start ticket is not for this Safe", { cause: e });
  }
  const t = JSON.parse(json) as Partial<StartTicket>;
  if (
    t.v !== 1 ||
    t.fundId !== fundId ||
    t.safeId !== safeId ||
    t.userId !== userId ||
    typeof t.converterId !== "string" ||
    typeof t.amountIn !== "string" ||
    !/^\d+$/.test(t.amountIn) ||
    typeof t.expectedOut !== "string" ||
    !/^\d+$/.test(t.expectedOut) ||
    typeof t.minOut !== "string" ||
    !/^\d+$/.test(t.minOut) ||
    typeof t.slippageBps !== "number" ||
    typeof t.validUntil !== "string" ||
    !t.state ||
    !Array.isArray(t.state.legs) ||
    !t.pending ||
    typeof t.pending.legIndex !== "number" ||
    typeof t.exp !== "number"
  ) {
    throw new ConvertError("invalid_state", "Start ticket is malformed");
  }
  if (t.exp <= now.getTime()) throw new ConvertError("quote_moved", "Start ticket expired; quote again");
  return t as StartTicket;
}

/**
 * Start a conversion: re-quote, refuse if the market moved below what the
 * user accepted or the Safe does not hold the input, then post the CoW
 * order and make the first Safe proposal (proposeFirstStep). When the swap
 * leg can hand the order post to the holder's browser, the start stops
 * there with a `relay` outcome and completeStart finishes it. Nothing is
 * written before the order is posted; the row is removed if the proposal
 * cannot be made (the posted order is never pre-signed, so it can never
 * fill).
 */
export async function startConversion(a: {
  fund: ConvertFund;
  safeId: string;
  userId: string;
  input: StartConversionInput;
  now?: Date;
}): Promise<StartOutcome> {
  const now = a.now ?? new Date();
  const pair = await pairFor(a.fund, a.input.converterId);
  const { converter } = pair;
  const { safe, chainId, address } = await loadActiveSafe(a.fund, a.safeId);
  const amountIn = parseAmount(a.input.amount, pair.from);
  if (!/^\d+$/.test(a.input.minOut)) throw new ConvertError("amount", "Bad minimum");
  const userMin = BigInt(a.input.minOut);
  // Early, before anything goes out; proposeFirstStep checks again under the lock.
  await assertNoOpenConversion(prisma, { fundId: a.fund.id, safeId: a.safeId, fromAsset: converter.legs[0].from, now });

  const fresh = await quoteChain(converter, {
    chainId,
    holder: address,
    amountIn,
    slippageBps: a.input.slippageBps,
    validFor: ORDER_VALID_FOR_S,
    now,
    relayed: a.input.relayed,
  });
  // The admin accepted a minimum; the order is posted at that minimum as
  // long as the market is still at or above it. Quotes jitter by hundredths
  // of a percent between the quote and the click, so comparing the two
  // minimums instead would refuse every slight downtick.
  if (fresh.expectedOut < userMin) {
    throw new ConvertError("quote_moved", `Fresh expected ${fresh.expectedOut} is below the accepted minimum ${userMin}`);
  }
  // The minimum the user accepted is the minimum posted: the registry
  // guarantees one swap leg, so the overall minimum IS that leg's minimum.
  const legs: LegQuote[] = fresh.legs.map((q, i) =>
    converter.legs[i].exact ? q : { ...q, minAmountOut: q.minAmountOut > userMin ? q.minAmountOut : userMin },
  );
  const minOut = fresh.minOut > userMin ? fresh.minOut : userMin;
  // The floor (decision 13) on the minimum the order will carry, from the
  // server's own reading of the feed, whatever quote the browser relayed.
  const ref = await readReferencePrice(chainId, now);
  requireAboveFloor(converter, ref.cfg, ref.price, legs);

  // Before the order is posted: a refusal must not leave an order behind.
  // The first batch's input is the conversion's (exact legs pass it through).
  await requireHolderBalance({ chainId, holder: address, asset: converter.legs[0].from, amountIn });

  const state: ConversionState = { legs: legs.map((q) => ({ quote: legQuoteToJson(q), results: [] })) };
  const figures = {
    amountIn,
    expectedOut: fresh.expectedOut,
    minOut,
    slippageBps: a.input.slippageBps,
    validUntil: fresh.validUntil,
  };

  // An api step the browser can make: hand it over, with everything needed
  // to carry on sealed into a ticket.
  const first = walk({ converter, chainId, holder: address, amountIn, state, now });
  if (!first.done && first.position.step.kind === "api") {
    const leg = converter.legs[first.position.legIndex];
    if (leg.apiRequest) {
      const { request, pending } = leg.apiRequest(
        legContext({ chainId, holder: address, amountIn: first.position.amountIn, state, legIndex: first.position.legIndex, now }),
      );
      const ticket: StartTicket = {
        v: 1,
        fundId: a.fund.id,
        safeId: a.safeId,
        userId: a.userId,
        converterId: converter.id,
        amountIn: amountIn.toString(),
        expectedOut: figures.expectedOut.toString(),
        minOut: minOut.toString(),
        slippageBps: figures.slippageBps,
        validUntil: figures.validUntil.toISOString(),
        state,
        pending: { legIndex: first.position.legIndex, data: pending },
        exp: now.getTime() + START_TICKET_TTL_MS,
      };
      return { kind: "relay", request, ticket: sealTicket(ticket) };
    }
  }

  const w = await runApiSteps({ converterId: converter.id, chainId, holder: address, amountIn, state, now });
  const started = await proposeFirstStep({ fund: a.fund, userId: a.userId, pair, safe, chainId, address, state, w, ...figures, now });
  return { kind: "started", started };
}

/**
 * Finish a start the browser carried the order post for: read the answer
 * into the api step (or post from the server when the browser could not),
 * then make the first Safe proposal as startConversion would have.
 */
export async function completeStart(a: {
  fund: ConvertFund;
  safeId: string;
  userId: string;
  ticket: string;
  relayed: RelayedHttp | null;
  now?: Date;
}): Promise<Started> {
  const now = a.now ?? new Date();
  const t = openTicket(a.ticket, a.fund.id, a.safeId, a.userId, now);
  const pair = await pairFor(a.fund, t.converterId);
  const { converter } = pair;
  const { safe, chainId, address } = await loadActiveSafe(a.fund, a.safeId);
  const amountIn = BigInt(t.amountIn);
  const state = t.state;

  const first = walk({ converter, chainId, holder: address, amountIn, state, now });
  if (first.done || first.position.step.kind !== "api" || first.position.legIndex !== t.pending.legIndex) {
    throw new ConvertError("invalid_state", "Start ticket is not at its api step");
  }
  const leg = converter.legs[first.position.legIndex];
  if (!leg.apiResult) throw new ConvertError("invalid_state", `Leg ${leg.id} cannot take a relayed answer`);
  // The price may have moved in the minutes the ticket lived: checked again
  // before the order is taken as posted (or the server posts it).
  const ref = await readReferencePrice(chainId, now);
  requireAboveFloor(converter, ref.cfg, ref.price, state.legs.map((l) => legQuoteFromJson(l.quote)));
  const result = await leg.apiResult(
    legContext({ chainId, holder: address, amountIn: first.position.amountIn, state, legIndex: first.position.legIndex, now }),
    t.pending.data,
    a.relayed,
  );
  for (const i of first.position.appliesTo) state.legs[i].results.push(result);
  const w = await runApiSteps({ converterId: converter.id, chainId, holder: address, amountIn, state, now });

  // Checked at the start too; the Safe must still hold the input now that a
  // proposal is about to ask for it.
  await requireHolderBalance({ chainId, holder: address, asset: converter.legs[0].from, amountIn });
  return proposeFirstStep({
    fund: a.fund,
    userId: a.userId,
    pair,
    safe,
    chainId,
    address,
    state,
    w,
    amountIn,
    expectedOut: BigInt(t.expectedOut),
    minOut: BigInt(t.minOut),
    slippageBps: t.slippageBps,
    validUntil: new Date(t.validUntil),
    now,
  });
}

// The order is on the orderbook: create the row and its first Safe
// proposal. The row is removed if the proposal cannot be made.
async function proposeFirstStep(a: {
  fund: ConvertFund;
  userId: string;
  pair: OfferedPair;
  safe: Awaited<ReturnType<typeof loadActiveSafe>>["safe"];
  chainId: number;
  address: Address;
  state: ConversionState;
  w: Walk;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  slippageBps: number;
  validUntil: Date;
  now: Date;
}): Promise<Started> {
  const { converter } = a.pair;
  const { w, chainId } = a;
  if (w.done || w.position.step.kind !== "calls") {
    throw new ConvertError("invalid_state", "Conversion does not start with an on-chain step");
  }
  checkCalls({ converter, chainId, holder: a.address, position: w.position, orders: postedOrders(a.state) });

  // The open check and the write under one lock per (Safe, sell token).
  const fromAsset = converter.legs[0].from;
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${openLockKey(a.safe.id, fromAsset)}, 0))`;
    await assertNoOpenConversion(tx, { fundId: a.fund.id, safeId: a.safe.id, fromAsset, now: a.now });
    return tx.fundConversion.create({
      data: {
        fundId: a.fund.id,
        holderKind: "SAFE",
        safeId: a.safe.id,
        holderAddress: a.address,
        converterId: converter.id,
        fromAsset,
        toAsset: converter.legs[converter.legs.length - 1].to,
        amountIn: a.amountIn.toString(),
        expectedOut: a.expectedOut.toString(),
        minOut: a.minOut.toString(),
        slippageBps: a.slippageBps,
        status: "PROPOSED",
        round: 1,
        state: a.state as never,
        validUntil: a.validUntil,
        createdById: a.userId,
      },
      select: { id: true },
    });
  });
  try {
    const proposal = await proposeConversionStep({
      fund: { id: a.fund.id, tokenChainId: a.fund.tokenChainId },
      safe: a.safe,
      userId: a.userId,
      conversionId: row.id,
      calls: w.position.step.calls,
      summary: summaryFor({
        conversionId: row.id,
        converter,
        step: 1,
        position: w.position,
        from: { symbol: a.pair.from.symbol, decimals: a.pair.from.decimals, amountIn: a.amountIn },
        to: { symbol: a.pair.to.symbol, decimals: a.pair.to.decimals, minOut: a.minOut },
        validUntil: a.validUntil,
      }),
    });
    return { conversionId: row.id, proposal };
  } catch (e) {
    await prisma.fundConversion.delete({ where: { id: row.id } }).catch(() => undefined);
    throw e;
  }
}

/** Propose the next on-chain step of a READY conversion (an owner's click). */
export async function continueConversion(a: {
  fund: ConvertFund;
  safeId: string;
  userId: string;
  conversionId: string;
  now?: Date;
}): Promise<ProposeResult> {
  const now = a.now ?? new Date();
  const row = await prisma.fundConversion.findFirst({
    where: { id: a.conversionId, fundId: a.fund.id, safeId: a.safeId },
  });
  if (!row) throw new ConvertError("not_found", "Conversion not found");
  if (row.status !== "READY") throw new ConvertError("invalid_state", `Conversion is ${row.status}`);
  const pair = await pairFor(a.fund, row.converterId);
  const { converter } = pair;
  const { safe, chainId, address } = await loadActiveSafe(a.fund, a.safeId);
  const state = stateOf(row);
  const w = walkRow(row, state, now);
  if (w.done || w.position.step.kind !== "calls") {
    throw new ConvertError("invalid_state", "Conversion has no on-chain step to propose");
  }
  // A swap leg sits in appliesTo only while its presign is pending: the step
  // then hangs on an order the orderbook may have expired since (a first
  // proposal withdrawn late). A later mint depends on no order.
  const awaitsOrder = w.position.appliesTo.some((i) => !converter.legs[i].exact);
  const orderExpired = w.position.appliesTo.some(
    (i) => !converter.legs[i].exact && new Date(state.legs[i].quote.validUntil) <= now,
  );
  if (orderExpired) {
    await prisma.fundConversion.updateMany({
      where: { id: row.id, fundId: a.fund.id, status: "READY" },
      data: { status: "EXPIRED", completedAt: now },
    });
    throw new ConvertError("expired", "The order behind this step has expired");
  }
  checkCalls({ converter, chainId, holder: address, position: w.position, orders: postedOrders(state) });
  // Re-proposing a pre-signature: the order is out but not signed, so it is
  // held to today's price. Refused, the row stays READY (cancel, start anew).
  if (awaitsOrder) {
    const ref = await readReferencePrice(chainId, now);
    requireAboveFloor(converter, ref.cfg, ref.price, state.legs.map((l) => legQuoteFromJson(l.quote)));
  }
  try {
    await requireHolderBalance({
      chainId,
      holder: address,
      asset: converter.legs[w.position.appliesTo[0]].from,
      amountIn: w.position.amountIn,
    });
  } catch (e) {
    if (e instanceof ConvertError && e.code === "funds_moved") {
      await prisma.fundConversion.updateMany({
        where: { id: row.id, status: "READY" },
        data: { status: "FAILED", errorMessage: e.message, completedAt: now },
      });
    }
    throw e;
  }

  const claim = await prisma.fundConversion.updateMany({
    where: { id: row.id, fundId: a.fund.id, status: "READY" },
    data: { status: "PROPOSED", round: row.round + 1 },
  });
  if (claim.count === 0) throw new ConvertError("invalid_state", "Conversion already changed");
  try {
    return await proposeConversionStep({
      fund: { id: a.fund.id, tokenChainId: a.fund.tokenChainId },
      safe,
      userId: a.userId,
      conversionId: row.id,
      calls: w.position.step.calls,
      summary: summaryFor({
        conversionId: row.id,
        converter,
        step: row.round + 1,
        position: w.position,
        from: { symbol: pair.from.symbol, decimals: pair.from.decimals, amountIn: BigInt(row.amountIn) },
        to: { symbol: pair.to.symbol, decimals: pair.to.decimals, minOut: BigInt(row.minOut) },
        validUntil: awaitsOrder ? row.validUntil : null,
      }),
    });
  } catch (e) {
    await prisma.fundConversion.updateMany({
      where: { id: row.id, status: "PROPOSED", round: row.round + 1 },
      data: { status: "READY", round: row.round },
    });
    throw e;
  }
}

/** Cancel a conversion that waits for an owner (READY): nothing is in flight. */
export async function cancelConversion(a: {
  fund: ConvertFund;
  safeId: string;
  conversionId: string;
  now?: Date;
}): Promise<void> {
  const res = await prisma.fundConversion.updateMany({
    where: { id: a.conversionId, fundId: a.fund.id, safeId: a.safeId, status: "READY" },
    data: { status: "CANCELLED", completedAt: a.now ?? new Date() },
  });
  if (res.count === 0) {
    throw new ConvertError("invalid_state", "Only a conversion waiting for a proposal can be cancelled");
  }
}

export { converterById };
