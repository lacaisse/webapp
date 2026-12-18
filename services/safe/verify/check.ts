// SPDX-License-Identifier: AGPL-3.0-or-later

// Does a stored Safe transaction do exactly what its proposal says? Isomorphic
// (viem only): the server runs it before signing and executing, the browser
// before the passkey ceremony. Fails closed: each kind has one rule, a kind
// without a rule, a summary that is not well formed, a call that is not
// recognised exactly or any field that differs gives ok: false — never an
// exception (checkSafeTx catches everything).
//
// What the summary may NOT decide: token decimals (pinned per chain or read
// on chain into ctx by context.ts), token symbols and labels (display only:
// show them next to the contract address and the decoded call). Addresses are
// compared case-insensitively; amounts as bigints, never as numbers.
//
// Adding a kind: one entry in RULES below.

import { formatUnits, getAddress } from "viem";

import {
  APP_DATA_HASH,
  ORDER_UID_BYTES,
  orderUid,
  type CowOrder,
  type JsonCowOrder,
} from "@/services/convert/cow-order";
import { GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { GNOSIS_ONLY_KINDS, GNOSIS_ONLY_SCOPE } from "@/services/safe/pair-scope";
import type { Address, Hex, SafeTxSummary } from "@/services/safe/types";

import { pinnedDecimals, verifyChain, type VerifyChain } from "./chains";
import { decodeSafeTx, isStrictAddress, parseUint256 } from "./decode";
import type { DecodedCall, DecodedSafeTx, RawSafeTx, TxCheck, TxContext, TxMismatch } from "./types";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SENTINEL_OWNERS = "0x0000000000000000000000000000000000000001";
// Conversion summaries show amounts truncated to this many fraction digits
// (services/convert/amounts.ts DISPLAY_FRACTION_DIGITS).
export const CONVERSION_SHOWN_FRACTION_DIGITS = 2;

type Ctx = {
  raw: RawSafeTx;
  safe: Address;
  chain: VerifyChain;
  decoded: DecodedSafeTx;
  summary: Record<string, unknown>;
  ctx: TxContext;
};
type Rule = (c: Ctx) => TxMismatch | null;

const sameAddr = (a: unknown, b: unknown): boolean =>
  isStrictAddress(a) && isStrictAddress(b) && a.toLowerCase() === b.toLowerCase();

/** A non-negative decimal written plainly ("12", "12.5", "0.25"), with at most `maxFraction` fraction digits. */
export function parseDecimalAmount(s: unknown, decimals: number, maxFraction = decimals): bigint | null {
  if (typeof s !== "string" || s.length > 100) return null;
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > maxFraction || frac.length > decimals) return null;
  return BigInt(m[1] + frac.padEnd(decimals, "0"));
}

function only<T extends DecodedCall["type"]>(c: Ctx, type: T): Extract<DecodedCall, { type: T }> | null {
  if (c.decoded.batch || c.decoded.calls.length !== 1 || c.raw.operation !== 0) return null;
  const call = c.decoded.calls[0];
  return call.type === type ? (call as Extract<DecodedCall, { type: T }>) : null;
}

/** An address the Safe can never usefully have as an owner. */
function badOwner(c: Ctx, a: Address): boolean {
  return sameAddr(a, ZERO_ADDRESS) || sameAddr(a, SENTINEL_OWNERS) || sameAddr(a, c.safe);
}

function isThreshold(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}

// ---------------------------------------------------------------------------
// Token transfer
// ---------------------------------------------------------------------------

/** The ctx entry for a token contract (null = native coin), matched by address. */
function ctxToken(ctx: TxContext, address: Address | null) {
  return ctx.tokens.find((t) =>
    address === null ? t.address === null : t.address !== null && sameAddr(t.address, address),
  );
}

const tokenTransfer: Rule = (c) => {
  if (c.decoded.batch || c.decoded.calls.length !== 1 || c.raw.operation !== 0) return "kind";
  const call = c.decoded.calls[0];
  let token: Address | null;
  let recipient: Address;
  let units: bigint;
  if (call.type === "native_transfer") {
    token = null;
    recipient = call.to;
    units = BigInt(call.value);
  } else if (call.type === "erc20_transfer") {
    token = call.token;
    recipient = call.to;
    units = BigInt(call.units);
  } else {
    return "kind";
  }
  const s = c.summary;

  // Token: a token the fund knows, with decimals that are not the summary's.
  const known = ctxToken(c.ctx, token);
  if (!known) return "token";
  const pinned = pinnedDecimals(c.chain.chainId, token);
  if (pinned !== null && known.decimals !== pinned) return "token";
  const decimals = pinned ?? known.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) return "token";
  if (s.contract !== undefined) {
    if (s.contract === null ? token !== null : token === null || !sameAddr(s.contract, token)) return "token";
  }
  // Rows written before multi-token transfers have no key: they moved the fund token.
  const key = s.token === undefined ? "fund" : s.token;
  if (typeof key !== "string") return "token";
  const keyed = c.ctx.tokens.find((t) => t.key === key);
  if (!keyed || (keyed.address === null ? token !== null : token === null || !sameAddr(keyed.address, token))) {
    return "token";
  }
  if (s.symbol !== undefined && typeof s.symbol !== "string") return "token";

  // Recipient: the one named, never the Safe itself or the zero address.
  if (!sameAddr(s.recipient, recipient)) return "recipient";
  if (sameAddr(recipient, c.safe) || sameAddr(recipient, ZERO_ADDRESS)) return "recipient";
  if (s.recipientLabel !== null && s.recipientLabel !== undefined && typeof s.recipientLabel !== "string") {
    return "recipient";
  }

  // Amount: the summary's decimal, read with the token's real decimals.
  const shown = parseDecimalAmount(s.amount, decimals);
  if (shown === null || shown !== units || units <= BigInt(0)) return "amount";
  return null;
};

// ---------------------------------------------------------------------------
// Owners
// ---------------------------------------------------------------------------
// removeOwner / swapOwner also carry `prevOwner`, the owner before the target
// in the Safe's linked list. It is not shown and not compared: OwnerManager
// requires owners[prevOwner] == owner and reverts otherwise (GS205), so a
// wrong value can only make the whole execTransaction revert — it can never
// remove or swap an owner other than the decoded one. A revert with gasPrice
// 0 undoes the nonce increment too, so the slot is not consumed. The decoder
// still requires it to be a cleanly encoded address.

const addOwner: Rule = (c) => {
  const call = only(c, "add_owner");
  if (!call) return "kind";
  if (!sameAddr(c.summary.owner, call.owner) || badOwner(c, call.owner)) return "owner";
  if (!isThreshold(c.summary.threshold) || c.summary.threshold !== call.threshold) return "threshold";
  return null;
};

const removeOwner: Rule = (c) => {
  const call = only(c, "remove_owner");
  if (!call) return "kind";
  if (!sameAddr(c.summary.owner, call.owner) || badOwner(c, call.owner)) return "owner";
  if (!isThreshold(c.summary.threshold) || c.summary.threshold !== call.threshold) return "threshold";
  return null;
};

const swapOwner: Rule = (c) => {
  const call = only(c, "swap_owner");
  if (!call) return "kind";
  if (!sameAddr(c.summary.oldOwner, call.oldOwner) || badOwner(c, call.oldOwner)) return "owner";
  if (!sameAddr(c.summary.newOwner, call.newOwner) || badOwner(c, call.newOwner)) return "owner";
  if (sameAddr(call.oldOwner, call.newOwner)) return "owner";
  if (c.summary.migration !== undefined && c.summary.migration !== "server_key" && c.summary.migration !== "replaced_passkey") {
    return "kind";
  }
  return null;
};

const changeThreshold: Rule = (c) => {
  const call = only(c, "change_threshold");
  if (!call) return "kind";
  if (!isThreshold(c.summary.threshold) || c.summary.threshold !== call.threshold) return "threshold";
  return null;
};

const rejection: Rule = (c) => {
  if (!only(c, "reject")) return "kind";
  if (c.summary.rejectsNonce !== c.raw.nonce) return "kind";
  return null;
};

// ---------------------------------------------------------------------------
// MATCH_OWNERS: the Celo activation's one update at nonce 0 (services/safe/
// activation.ts), which brings the founding signers to today's set, or a
// later "match Celo to Gnosis" (summary `purpose: "match"`, any nonce). One
// shape only: one owner call on the Safe (operation 0), or a MultiSendCallOnly
// batch of owner calls on the Safe and nothing else. Its net effect must be
// exactly the summary: the owners added, the owners removed (an address both
// added and removed, or listed twice, is refused) and the threshold after it.
// `previousThreshold` is display only (the starting set is not in the row).

function ownerEntries(v: unknown): Address[] | null {
  if (!Array.isArray(v) || v.length > 64) return null;
  const out: Address[] = [];
  for (const e of v) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return null;
    const entry = e as Record<string, unknown>;
    if (!isStrictAddress(entry.address)) return null;
    if (entry.label !== null && entry.label !== undefined && typeof entry.label !== "string") return null;
    out.push(getAddress(entry.address));
  }
  return out;
}

const matchOwners: Rule = (c) => {
  // Two uses. The activation's update (no `purpose`) is at nonce 0 only, so
  // its signatures can never run later on the live Safe. "Match Celo to
  // Gnosis" on an active Celo Safe (`purpose: "match"`, services/safe/
  // proposals.ts proposeMatchOwners) takes the Safe's next nonce; the server
  // also refuses it once Gnosis has moved on (stale).
  const purpose = c.summary.purpose;
  if (purpose !== undefined && purpose !== "match") return "kind";
  if (purpose !== "match" && c.raw.nonce !== 0) return "kind";
  const calls = c.decoded.calls;
  if (calls.length === 0) return "kind";
  if (calls.length > 1 ? !c.decoded.batch : c.decoded.batch || c.raw.operation !== 0) return "operation";
  const s = c.summary;
  const added = ownerEntries(s.added);
  const removed = ownerEntries(s.removed);
  if (!added || !removed) return "owner";
  if (!isThreshold(s.threshold)) return "threshold";
  if (s.previousThreshold !== undefined && !isThreshold(s.previousThreshold)) return "threshold";

  // Net effect of the calls, in order.
  const netAdded = new Map<string, Address>();
  const netRemoved = new Map<string, Address>();
  let threshold: number | null = null;
  const add = (a: Address): boolean => {
    if (badOwner(c, a)) return false;
    const k = a.toLowerCase();
    if (netRemoved.has(k)) netRemoved.delete(k);
    else if (netAdded.has(k)) return false;
    else netAdded.set(k, a);
    return true;
  };
  const remove = (a: Address): boolean => {
    if (badOwner(c, a)) return false;
    const k = a.toLowerCase();
    if (netAdded.has(k)) netAdded.delete(k);
    else if (netRemoved.has(k)) return false;
    else netRemoved.set(k, a);
    return true;
  };
  for (const call of calls) {
    switch (call.type) {
      case "add_owner":
        if (!add(call.owner)) return "owner";
        threshold = call.threshold;
        break;
      case "remove_owner":
        if (!remove(call.owner)) return "owner";
        threshold = call.threshold;
        break;
      case "swap_owner":
        if (sameAddr(call.oldOwner, call.newOwner) || !remove(call.oldOwner) || !add(call.newOwner)) return "owner";
        break;
      case "change_threshold":
        threshold = call.threshold;
        break;
      default:
        return "kind";
    }
  }
  const sameSet = (list: Address[], net: Map<string, Address>) =>
    new Set(list.map((a) => a.toLowerCase())).size === list.length &&
    list.length === net.size &&
    list.every((a) => net.has(a.toLowerCase()));
  if (!sameSet(added, netAdded) || !sameSet(removed, netRemoved)) return "owner";
  const after = threshold ?? (isThreshold(s.previousThreshold) ? s.previousThreshold : null);
  if (after === null || after !== s.threshold) return "threshold";
  return null;
};

// ---------------------------------------------------------------------------
// Conversion steps
// ---------------------------------------------------------------------------
// The registered converters (services/convert/registry.ts) and the batches
// their steps produce, in order:
//   eure-bread  [approve(EURe → vault relayer, A), setPreSignature(uid)]
//               [WXDAI.withdraw(X), BREAD.mint(Safe) with value X]
//   bread-eure  [BREAD.burn(A, Safe), WXDAI.deposit() with value A,
//                approve(WXDAI → vault relayer, A), setPreSignature(uid)]
// The CoW order is hashed again from ctx.orders: its uid must be the one
// pre-signed, owner and receiver the Safe, sellAmount the approval, a
// fee-less fill-or-kill sell order with our app data, buyAmount at least
// the summary's minimum.

const DECIMALS_18 = 18;

function parseOrder(j: unknown): CowOrder | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Partial<Record<keyof JsonCowOrder, unknown>>;
  if (!isStrictAddress(o.sellToken) || !isStrictAddress(o.buyToken) || !isStrictAddress(o.receiver)) return null;
  const sellAmount = parseUint256(o.sellAmount);
  const buyAmount = parseUint256(o.buyAmount);
  const feeAmount = parseUint256(o.feeAmount);
  if (sellAmount === null || buyAmount === null || feeAmount === null) return null;
  if (typeof o.validTo !== "number" || !Number.isInteger(o.validTo) || o.validTo < 0 || o.validTo > 0xffffffff) {
    return null;
  }
  if (typeof o.appData !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.appData)) return null;
  if (o.kind !== "sell" || o.partiallyFillable !== false) return null;
  if (o.sellTokenBalance !== "erc20" || o.buyTokenBalance !== "erc20") return null;
  return {
    sellToken: getAddress(o.sellToken),
    buyToken: getAddress(o.buyToken),
    receiver: getAddress(o.receiver),
    sellAmount,
    buyAmount,
    validTo: o.validTo,
    appData: o.appData as Hex,
    feeAmount,
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
  };
}

/**
 * The CoW order among `orders` whose uid (hashed again here) is `uid`, for a
 * Safe on a chain; null when none matches. For display: the check itself
 * runs checkCowPair.
 */
export function matchedCowOrder(a: {
  chainId: number;
  safe: Address;
  uid: string;
  orders: readonly unknown[];
}): CowOrder | null {
  const cow = verifyChain(a.chainId)?.cow;
  if (!cow || a.uid.length !== 2 + ORDER_UID_BYTES * 2) return null;
  for (const j of a.orders) {
    const o = parseOrder(j);
    if (o && orderUid(a.chainId, cow.settlement, o, a.safe).toLowerCase() === a.uid.toLowerCase()) return o;
  }
  return null;
}

function conversionAmounts(c: Ctx): { from: bigint; minOut: bigint } | null {
  const from = c.summary.from as Record<string, unknown> | undefined;
  const to = c.summary.to as Record<string, unknown> | undefined;
  if (!from || typeof from !== "object" || !to || typeof to !== "object") return null;
  if (typeof from.symbol !== "string" || typeof to.symbol !== "string") return null;
  const a = parseDecimalAmount(from.amount, DECIMALS_18, CONVERSION_SHOWN_FRACTION_DIGITS);
  const m = parseDecimalAmount(to.minAmount, DECIMALS_18, CONVERSION_SHOWN_FRACTION_DIGITS);
  if (a === null || m === null) return null;
  return { from: a, minOut: m };
}

/** `shown` is `actual` truncated to the digits conversion summaries show. */
function shownMatches(shown: bigint, actual: bigint): boolean {
  const step = BigInt(10) ** BigInt(DECIMALS_18 - CONVERSION_SHOWN_FRACTION_DIGITS);
  return shown <= actual && actual - shown < step;
}

/** approve(sell → vault relayer, A) + setPreSignature(uid of a ctx order), checked against the summary. */
function checkCowPair(
  c: Ctx,
  approve: DecodedCall,
  presign: DecodedCall,
  sellToken: Address,
  buyToken: Address,
  amounts: { from: bigint; minOut: bigint },
): TxMismatch | null {
  const cow = c.chain.cow;
  if (!cow) return "kind";
  if (approve.type !== "erc20_approve" || presign.type !== "cow_presign") return "kind";
  if (!sameAddr(approve.token, sellToken)) return "token";
  if (!sameAddr(approve.spender, cow.vaultRelayer)) return "recipient";
  if (!sameAddr(presign.settlement, cow.settlement)) return "order";
  const approved = BigInt(approve.units);
  if (approved <= BigInt(0) || !shownMatches(amounts.from, approved)) return "amount";
  if (!Array.isArray(c.ctx.orders) || presign.uid.length !== 2 + ORDER_UID_BYTES * 2) return "order";
  let order: CowOrder | null = null;
  for (const j of c.ctx.orders) {
    const o = parseOrder(j);
    if (!o) continue;
    if (orderUid(c.chain.chainId, cow.settlement, o, c.safe).toLowerCase() === presign.uid.toLowerCase()) {
      order = o;
      break;
    }
  }
  if (!order) return "order";
  if (!sameAddr(order.receiver, c.safe)) return "recipient";
  if (!sameAddr(order.sellToken, sellToken) || !sameAddr(order.buyToken, buyToken)) return "order";
  if (order.feeAmount !== BigInt(0) || order.appData.toLowerCase() !== APP_DATA_HASH.toLowerCase()) return "order";
  if (order.sellAmount !== approved) return "amount";
  if (order.buyAmount <= BigInt(0) || order.buyAmount < amounts.minOut) return "amount";
  return null;
}

type Shape = { types: DecodedCall["type"][]; check: (c: Ctx, calls: DecodedCall[]) => TxMismatch | null };

function convertersFor(chain: VerifyChain): Record<string, Shape[]> {
  const { eure, wxdai, bread, cow } = chain;
  if (!eure || !wxdai || !bread || !cow) return {};
  return {
    "eure-bread": [
      {
        types: ["erc20_approve", "cow_presign"],
        check: (c, [approve, presign]) => {
          const amounts = conversionAmounts(c);
          if (!amounts) return "amount";
          return checkCowPair(c, approve, presign, eure, wxdai, amounts);
        },
      },
      {
        types: ["wxdai_withdraw", "bread_mint"],
        check: (c, [withdraw, mint]) => {
          if (withdraw.type !== "wxdai_withdraw" || mint.type !== "bread_mint") return "kind";
          const amounts = conversionAmounts(c);
          if (!amounts) return "amount";
          const x = BigInt(withdraw.units);
          if (BigInt(mint.value) !== x || x <= BigInt(0)) return "amount";
          if (!sameAddr(mint.receiver, c.safe)) return "recipient";
          // X is what the swap delivered, at least its minimum (1:1 mint).
          if (x < amounts.minOut) return "amount";
          return null;
        },
      },
    ],
    "bread-eure": [
      {
        types: ["bread_burn", "wxdai_deposit", "erc20_approve", "cow_presign"],
        check: (c, [burn, deposit, approve, presign]) => {
          if (burn.type !== "bread_burn" || deposit.type !== "wxdai_deposit") return "kind";
          const amounts = conversionAmounts(c);
          if (!amounts) return "amount";
          const a = BigInt(burn.units);
          if (!sameAddr(burn.receiver, c.safe)) return "recipient";
          if (BigInt(deposit.value) !== a || a <= BigInt(0)) return "amount";
          if (approve.type !== "erc20_approve" || BigInt(approve.units) !== a) return "amount";
          return checkCowPair(c, approve, presign, wxdai, eure, amounts);
        },
      },
    ],
  };
}

function callTarget(call: DecodedCall, c: Ctx): { to: Address; value: bigint } | null {
  const ch = c.chain;
  switch (call.type) {
    case "native_transfer":
      return { to: call.to, value: BigInt(call.value) };
    case "erc20_transfer":
    case "erc20_approve":
      return { to: call.token, value: BigInt(0) };
    case "cow_presign":
      return { to: call.settlement, value: BigInt(0) };
    case "wxdai_withdraw":
      return ch.wxdai ? { to: ch.wxdai, value: BigInt(0) } : null;
    case "wxdai_deposit":
      return ch.wxdai ? { to: ch.wxdai, value: BigInt(call.value) } : null;
    case "bread_mint":
      return ch.bread ? { to: ch.bread, value: BigInt(call.value) } : null;
    case "bread_burn":
      return ch.bread ? { to: ch.bread, value: BigInt(0) } : null;
    case "unknown":
      return { to: call.to, value: BigInt(call.value) };
    default:
      return { to: c.safe, value: BigInt(0) };
  }
}

const conversion: Rule = (c) => {
  const s = c.summary;
  if (typeof s.converterId !== "string" || typeof s.conversionId !== "string") return "kind";
  const shapes = Object.hasOwn(convertersFor(c.chain), s.converterId)
    ? convertersFor(c.chain)[s.converterId]
    : null;
  if (!shapes) return "kind";
  const calls = c.decoded.calls;
  // One call goes as is (operation 0), more only as a MultiSendCallOnly batch.
  if (calls.length > 1 ? !c.decoded.batch : c.decoded.batch || c.raw.operation !== 0) return "operation";
  const shape = shapes.find(
    (sh) => sh.types.length === calls.length && sh.types.every((t, i) => calls[i].type === t),
  );
  if (!shape) return "kind";
  // The listed calls are the real ones, in order (labels are display only).
  if (!Array.isArray(s.calls) || s.calls.length !== calls.length) return "kind";
  for (let i = 0; i < calls.length; i++) {
    const listed = s.calls[i] as Record<string, unknown> | null;
    const real = callTarget(calls[i], c);
    if (!listed || typeof listed !== "object" || !real) return "kind";
    if (!sameAddr(listed.to, real.to)) return "kind";
    const value = listed.value === undefined ? BigInt(0) : parseUint256(listed.value);
    if (value === null || value !== real.value) return "amount";
  }
  return shape.check(c, calls);
};

// ---------------------------------------------------------------------------

const RULES: Record<string, Rule> = {
  TOKEN_TRANSFER: tokenTransfer,
  ADD_OWNER: addOwner,
  REMOVE_OWNER: removeOwner,
  SWAP_OWNER: swapOwner,
  CHANGE_THRESHOLD: changeThreshold,
  REJECTION: rejection,
  CONVERSION: conversion,
  MATCH_OWNERS: matchOwners,
};

/** Rule names, for tests and documentation. */
export const CHECKED_KINDS: readonly string[] = Object.keys(RULES);

export function checkSafeTx(a: {
  raw: RawSafeTx;
  safeTxHash: Hex;
  kind: string;
  summary: SafeTxSummary;
  ctx: TxContext;
}): TxCheck {
  let decoded: DecodedSafeTx;
  try {
    decoded = decodeSafeTx(a.raw);
  } catch {
    return { ok: false, reason: "hash", decoded: null };
  }
  try {
    if (typeof a.safeTxHash !== "string" || a.safeTxHash.toLowerCase() !== decoded.safeTxHash.toLowerCase()) {
      return { ok: false, reason: "hash", decoded };
    }
    if (a.raw.operation === 1 && !decoded.batch) return { ok: false, reason: "operation", decoded };
    if (decoded.calls.some((call) => call.type === "unknown")) return { ok: false, reason: "unknown_call", decoded };
    const chain = verifyChain(a.raw.chainId);
    if (!chain) return { ok: false, reason: "kind", decoded };
    const summary = a.summary as unknown;
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) return { ok: false, reason: "kind", decoded };
    const s = summary as Record<string, unknown>;
    if (typeof a.kind !== "string" || s.kind !== a.kind || !Object.hasOwn(RULES, a.kind)) {
      return { ok: false, reason: "kind", decoded };
    }
    // The "Gnosis only" mark (services/safe/pair-scope.ts): a signer change the
    // team chose to make on Gnosis alone. Allowed on the four owner change
    // kinds on Gnosis and nowhere else. It only lets proposals.ts sign and
    // execute an unpaired change on a two-chain account; it skips no rule
    // here. A database writer adding it to another row gets a mismatch; adding
    // it to a lone owner change on Gnosis still needs Gnosis's own signers,
    // who see the change labelled "Gnosis only" before they sign.
    if (Object.hasOwn(s, "scope")) {
      if (s.scope !== GNOSIS_ONLY_SCOPE || !GNOSIS_ONLY_KINDS.includes(a.kind) || a.raw.chainId !== GNOSIS_CHAIN_ID) {
        return { ok: false, reason: "kind", decoded };
      }
    }
    const ctx = a.ctx;
    if (!ctx || typeof ctx !== "object" || !Array.isArray(ctx.tokens) || !Array.isArray(ctx.orders)) {
      return { ok: false, reason: "token", decoded };
    }
    const reason = RULES[a.kind]({
      raw: a.raw,
      safe: getAddress(a.raw.safeAddress),
      chain,
      decoded,
      summary: s,
      ctx,
    });
    return reason ? { ok: false, reason, decoded } : { ok: true, decoded };
  } catch {
    return { ok: false, reason: "kind", decoded };
  }
}

/** Display helper: a decoded token amount with the token's real decimals (null when the token is unknown). */
export function formatTokenUnits(ctx: TxContext, chainId: number, token: Address | null, units: string): string | null {
  const known = ctxToken(ctx, token);
  const decimals = pinnedDecimals(chainId, token) ?? known?.decimals;
  if (decimals === undefined || !known) return null;
  return formatUnits(BigInt(units), decimals);
}
