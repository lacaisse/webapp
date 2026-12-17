// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, ExternalLink, HelpCircle } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { BREAD_CONTRACTS_BY_CHAIN } from "@/services/convert/assets";
import { explorerAddressUrl } from "@/services/safe/config";
import { verifyChain } from "@/services/safe/verify/chains";
import { matchedCowOrder } from "@/services/safe/verify/check";
import type { DecodedCall, DecodedSafeTx, RawSafeTx, TxContext } from "@/services/safe/verify/types";

import {
  chainName,
  nativeAmount,
  pinnedAmount,
  tokenAmount,
  unitsToDecimal,
  type TokenAmount,
} from "./amounts";

// What a Safe transaction really does, from its raw fields only: each decoded
// call in plain words with full addresses, then the Safe, the network, the
// number, the three hashes and the raw fields. Names next to addresses come
// from `labels` (typed by people, shown as such). Reads no fund context and
// takes no server action, so another host can render it too.

export type TxFactsProps = {
  raw: RawSafeTx;
  // The hash to show: the one computed in the browser when signing, the
  // stored one elsewhere. Domain and message hash come with a decoded tx.
  safeTxHash: string;
  decoded: DecodedSafeTx | null;
  ctx: TxContext | null;
  // lowercased address → a name a person gave it in La Caisse
  labels?: Record<string, string>;
  // the check failed: unknown calls and the raw fields are shown open, in red
  failed?: boolean;
  // hashes and raw fields shown open (the signing dialog), else folded
  technicalOpen?: boolean;
  // the Safe's threshold today, to show "2 → 1" and flag a weaker Safe
  currentThreshold?: number | null;
  // Token names only from this code (the signing host): EURe, WXDAI, BREAD
  // matched by chain and contract address, and the native coin. Any other
  // token gets `unknownText` next to its amount and its contract address
  // right below, never a symbol from the context. Absent: names as before.
  pinnedTokens?: { unknownText: string };
  // The signing host: a new owner (added or swapped in) is marked unknown
  // unless `labels` names it, also when `labels` is empty or absent, and
  // gets `compareHint` below it; payment recipients are not marked.
  // `labelText` words the labels (else "Name in La Caisse: …"). Absent: as before.
  ownerCheck?: { compareHint: string; labelText?: (label: string) => string };
  className?: string;
};

/** The symbol of a token pinned in this code for the chain, by contract address only. */
export function pinnedTokenSymbol(chainId: number, token: string): string | null {
  const chain = verifyChain(chainId);
  if (!chain) return null;
  const t = token.toLowerCase();
  if (chain.eure && t === chain.eure.toLowerCase()) return "EURe";
  if (chain.wxdai && t === chain.wxdai.toLowerCase()) return "WXDAI";
  if (chain.bread && t === chain.bread.toLowerCase()) return "BREAD";
  return null;
}

export function TxFacts({
  raw,
  safeTxHash,
  decoded,
  ctx,
  labels,
  failed = false,
  technicalOpen = false,
  currentThreshold = null,
  pinnedTokens,
  ownerCheck,
  className,
}: TxFactsProps) {
  const t = useTranslations("fund.safes.verify");
  const chainId = raw.chainId;

  // `flag`: an address money ("recipient") or control ("owner") goes to;
  // with labels given, one nobody in La Caisse named is marked. With
  // `ownerCheck`, only new owners are marked, labels or not.
  const address = (value: string, opts?: { label?: boolean; flag?: "recipient" | "owner" }) => {
    const label = opts?.label === false ? null : (labels?.[value.toLowerCase()] ?? null);
    const marked = ownerCheck ? opts?.flag === "owner" && !label : Boolean(opts?.flag && labels && !label);
    return (
      <FullAddress
        value={value}
        href={explorerAddressUrl(chainId, value)}
        linkLabel={t("viewOnExplorer")}
        label={label}
        labelText={ownerCheck?.labelText ?? ((name) => t("label", { name }))}
        unknownText={marked ? t("unknownAddress") : null}
        note={ownerCheck && opts?.flag === "owner" ? ownerCheck.compareHint : null}
      />
    );
  };
  const threshold = (n: number) => (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="font-medium tabular-nums">
        {currentThreshold !== null && currentThreshold !== n ? `${currentThreshold} → ${n}` : n}
      </span>
      {currentThreshold !== null && n < currentThreshold && (
        <Badge variant="destructive">
          <AlertTriangle />
          {t("weakens")}
        </Badge>
      )}
    </span>
  );

  const amount = (a: TokenAmount & { unknownToken?: boolean }) =>
    pinnedTokens && a.unknownToken ? (
      <UnknownTokenAmount value={a} t={t} text={pinnedTokens.unknownText} address={address} />
    ) : (
      <Amount value={a} t={t} />
    );

  const calls = decoded?.calls ?? [];
  const rawTechnical = (
    <Technical
      raw={raw}
      safeTxHash={safeTxHash}
      decoded={decoded}
      open={technicalOpen || failed}
      failed={failed}
    />
  );

  return (
    <div className={cn("min-w-0 space-y-2 text-xs", className)} data-testid="tx-facts">
      {decoded?.batch && (
        <p className="text-muted-foreground">{t("batch", { count: calls.length })}</p>
      )}
      {decoded === null && (
        <p className="font-medium text-destructive">{t("notDecoded")}</p>
      )}
      <ol className="space-y-2">
        {calls.map((call, i) => (
          <li
            key={i}
            className={cn(
              "min-w-0 space-y-1 rounded-md px-2.5 py-2 ring-1",
              call.type === "unknown"
                ? "bg-destructive/10 ring-destructive/40"
                : "bg-muted/40 ring-foreground/10",
            )}
          >
            <CallFacts
              call={call}
              index={calls.length > 1 ? i + 1 : null}
              raw={raw}
              ctx={ctx}
              address={address}
              amount={amount}
              threshold={threshold}
              pinnedOnly={!!pinnedTokens}
            />
          </li>
        ))}
      </ol>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
        <Row label={t("safe")}>{address(raw.safeAddress, { label: false })}</Row>
        <Row label={t("chain")}>
          <span className="tabular-nums">{t("chainValue", { name: chainName(chainId), id: chainId })}</span>
        </Row>
        <Row label={t("nonce")}>
          <span className="font-mono tabular-nums">{raw.nonce}</span>
        </Row>
      </dl>
      {rawTechnical}
    </div>
  );
}

type T = ReturnType<typeof useTranslations<"fund.safes.verify">>;

function CallFacts({
  call,
  index,
  raw,
  ctx,
  address,
  amount,
  threshold,
  pinnedOnly,
}: {
  call: DecodedCall;
  index: number | null;
  raw: RawSafeTx;
  ctx: TxContext | null;
  address: (value: string, opts?: { label?: boolean; flag?: "recipient" | "owner" }) => ReactNode;
  amount: (a: TokenAmount & { unknownToken?: boolean }) => ReactNode;
  threshold: (n: number) => ReactNode;
  pinnedOnly: boolean;
}) {
  const t = useTranslations("fund.safes.verify");
  const format = useFormatter();
  const chainId = raw.chainId;
  // The decoder only recognises these calls at the chain's configured
  // contracts, so the configured address is the one called.
  const bread = Object.hasOwn(BREAD_CONTRACTS_BY_CHAIN, chainId) ? BREAD_CONTRACTS_BY_CHAIN[chainId] : null;
  // An ERC-20 amount: from the context, else the chain's pinned 18-decimal
  // tokens (WXDAI, BREAD), else raw units.
  const erc20 = (token: string, units: string): TokenAmount & { unknownToken?: boolean } => {
    if (pinnedOnly) {
      // Names only from this code; decimals of other tokens come from the
      // chain through the context, their symbol never does.
      const symbol = pinnedTokenSymbol(chainId, token);
      const decimals = symbol ? verifyChain(chainId)?.pinnedDecimals.get(token.toLowerCase()) : undefined;
      if (symbol && decimals !== undefined) {
        return { units, human: unitsToDecimal(units, decimals), symbol, token };
      }
      return { ...tokenAmount(ctx, token, units), symbol: null, unknownToken: true };
    }
    const a = tokenAmount(ctx, token, units);
    if (a.human !== null || !bread) return a;
    if (token.toLowerCase() === bread.wxdai.toLowerCase()) return pinnedAmount(units, "WXDAI", token);
    if (token.toLowerCase() === bread.bread.toLowerCase()) return pinnedAmount(units, "BREAD", token);
    return a;
  };
  // The native coin's name comes from the chain table in amounts.ts; the
  // context's (stored) one only when names may come from data.
  const nativeCtx = pinnedOnly ? null : ctx;
  // A token row next to the amount, unless the amount already shows the
  // contract (an unknown token under pinned names).
  const tokenRow = (a: { unknownToken?: boolean }, token: string): [string, ReactNode][] =>
    pinnedOnly && a.unknownToken ? [] : [[t("fields.token"), address(token)]];
  const isSafe = (a: string) => a.toLowerCase() === raw.safeAddress.toLowerCase();
  const contract = (a: string | undefined): [string, ReactNode][] => (a ? [[t("fields.contract"), address(a)]] : []);
  const head = (text: ReactNode, danger = false) => (
    <p className={cn("text-sm font-medium break-words", danger && "text-destructive")}>
      {index !== null && <span className="mr-1 tabular-nums text-muted-foreground">{index}.</span>}
      {danger && <AlertTriangle className="mr-1 inline size-3.5 align-[-2px]" />}
      {text}
    </p>
  );
  const fields = (rows: [string, ReactNode][]) => (
    <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
      {rows.map(([label, value]) => (
        <Row key={label} label={label}>
          {value}
        </Row>
      ))}
    </dl>
  );

  switch (call.type) {
    case "native_transfer": {
      const a = nativeAmount(chainId, nativeCtx, call.value);
      return (
        <>
          {head(t("calls.send"))}
          {fields([
            [t("fields.amount"), amount(a)],
            [t("fields.recipient"), address(call.to, { flag: "recipient" })],
          ])}
        </>
      );
    }
    case "erc20_transfer": {
      const a = erc20(call.token, call.units);
      return (
        <>
          {head(t("calls.send"))}
          {fields([
            [t("fields.amount"), amount(a)],
            ...tokenRow(a, call.token),
            [t("fields.recipient"), address(call.to, { flag: "recipient" })],
          ])}
        </>
      );
    }
    case "erc20_approve": {
      const a = erc20(call.token, call.units);
      return (
        <>
          {head(t("calls.approve"))}
          {fields([
            [t("fields.amount"), amount(a)],
            ...tokenRow(a, call.token),
            [t("fields.spender"), address(call.spender)],
          ])}
        </>
      );
    }
    case "add_owner":
      return (
        <>
          {head(t("calls.addOwner"))}
          {fields([
            [t("fields.newOwner"), address(call.owner, { flag: "owner" })],
            [t("fields.threshold"), threshold(call.threshold)],
          ])}
        </>
      );
    case "remove_owner":
      return (
        <>
          {head(t("calls.removeOwner"))}
          {fields([
            [t("fields.removedOwner"), address(call.owner)],
            [t("fields.threshold"), threshold(call.threshold)],
          ])}
        </>
      );
    case "swap_owner":
      return (
        <>
          {head(t("calls.swapOwner"))}
          {fields([
            [t("fields.removedOwner"), address(call.oldOwner)],
            [t("fields.newOwner"), address(call.newOwner, { flag: "owner" })],
          ])}
        </>
      );
    case "change_threshold":
      return (
        <>
          {head(t("calls.changeThreshold"))}
          {fields([[t("fields.threshold"), threshold(call.threshold)]])}
        </>
      );
    case "reject":
      return head(t("calls.reject", { nonce: raw.nonce }));
    case "cow_presign": {
      // The order this uid hashes from, among the conversion's recorded
      // orders: what the swap pays at least, to whom, and until when.
      const order = matchedCowOrder({ chainId, safe: raw.safeAddress, uid: call.uid, orders: ctx?.orders ?? [] });
      const orderRows: [string, ReactNode][] = order
        ? [
            [t("fields.sold"), amount(erc20(order.sellToken, order.sellAmount.toString()))],
            [t("fields.minReceived"), amount(erc20(order.buyToken, order.buyAmount.toString()))],
            [
              t("fields.orderReceiver"),
              isSafe(order.receiver) ? (
                <span key="r" className="font-medium">
                  {t("thisSafe")}
                </span>
              ) : (
                address(order.receiver, { flag: "recipient" })
              ),
            ],
            [
              t("fields.expires"),
              format.dateTime(new Date(order.validTo * 1000), { dateStyle: "medium", timeStyle: "short" }),
            ],
          ]
        : ctx
          ? [[t("fields.orderDetails"), <span key="n" className="font-medium text-warning">{t("orderUnknown")}</span>]]
          : []; // settled rows carry no context: nothing to match against
      return (
        <>
          {head(t("calls.cowPresign"))}
          {fields([
            ...orderRows,
            [t("fields.order"), <Mono key="o" value={call.uid} />],
            [t("fields.settlement"), address(call.settlement)],
          ])}
        </>
      );
    }
    case "wxdai_withdraw":
      return (
        <>
          {head(t("calls.unwrap"))}
          {fields([[t("fields.amount"), amount(pinnedAmount(call.units, "WXDAI", bread?.wxdai ?? null))], ...contract(bread?.wxdai)])}
        </>
      );
    case "wxdai_deposit":
      return (
        <>
          {head(t("calls.wrap"))}
          {fields([[t("fields.amount"), amount(nativeAmount(chainId, nativeCtx, call.value))], ...contract(bread?.wxdai)])}
        </>
      );
    case "bread_mint":
      return (
        <>
          {head(t("calls.mintBread"))}
          {fields([
            [t("fields.amount"), amount(nativeAmount(chainId, nativeCtx, call.value))],
            [t("fields.receiver"), address(call.receiver)],
            ...contract(bread?.bread),
          ])}
        </>
      );
    case "bread_burn":
      return (
        <>
          {head(t("calls.burnBread"))}
          {fields([
            [t("fields.amount"), amount(pinnedAmount(call.units, "BREAD", null))],
            [t("fields.receiver"), address(call.receiver)],
            ...contract(bread?.bread),
          ])}
        </>
      );
    case "unknown":
    default: {
      const c = call as Extract<DecodedCall, { type: "unknown" }>;
      return (
        <>
          {head(t("calls.unknown"), true)}
          {fields([
            [t("fields.to"), address(c.to)],
            [t("fields.value"), <Mono key="v" value={c.value} />],
            [t("fields.data"), <Data key="d" value={c.data} />],
          ])}
        </>
      );
    }
  }
}

function Technical({
  raw,
  safeTxHash,
  decoded,
  open,
  failed,
}: {
  raw: RawSafeTx;
  safeTxHash: string;
  decoded: DecodedSafeTx | null;
  open: boolean;
  failed: boolean;
}) {
  const t = useTranslations("fund.safes.verify");
  return (
    <details
      open={open}
      className={cn(
        "group rounded-md px-2.5 py-1.5 ring-1",
        failed ? "bg-destructive/5 ring-destructive/40" : "ring-foreground/10",
      )}
    >
      <summary className="cursor-pointer text-muted-foreground select-none">{t("technical")}</summary>
      <dl className="mt-1.5 grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
        <Row label={t("safeTxHash")}>
          <Mono value={safeTxHash} copy />
        </Row>
        {decoded && (
          <>
            <Row label={t("domainHash")}>
              <Mono value={decoded.domainHash} copy />
            </Row>
            <Row label={t("messageHash")}>
              <Mono value={decoded.messageHash} copy />
            </Row>
          </>
        )}
        <Row label={t("fields.to")}>
          <Mono value={raw.to} copy />
        </Row>
        <Row label={t("fields.value")}>
          <Mono value={raw.value} copy />
        </Row>
        <Row label={t("fields.data")}>
          <Data value={raw.data} />
        </Row>
        <Row label={t("fields.operation")}>
          <span className="font-mono">
            {raw.operation === 1 ? t("operationBatch") : t("operationCall")}
          </span>
        </Row>
      </dl>
    </details>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Mono({ value, copy = false }: { value: string; copy?: boolean }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-start gap-0.5">
      <span className="min-w-0 font-mono break-all">{value}</span>
      {copy && <CopyButton value={value} />}
    </span>
  );
}

function Data({ value }: { value: string }) {
  return (
    <span className="flex min-w-0 items-start gap-0.5">
      <span className="block max-h-28 min-w-0 flex-1 overflow-y-auto rounded bg-muted/60 px-1.5 py-1 font-mono break-all">
        {value}
      </span>
      <CopyButton value={value} />
    </span>
  );
}

function FullAddress({
  value,
  href,
  linkLabel,
  label,
  labelText,
  unknownText,
  note = null,
}: {
  value: string;
  href: string;
  linkLabel: string;
  label: string | null;
  labelText: (name: string) => string;
  unknownText: string | null;
  note?: string | null;
}) {
  return (
    <span className="block min-w-0">
      <span className="flex min-w-0 items-start gap-0.5">
        <span className="min-w-0 font-mono break-all text-foreground">{value}</span>
        <CopyButton value={value} />
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={linkLabel}
          title={linkLabel}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ExternalLink className="size-3" />
        </a>
      </span>
      {label && <span className="block break-words text-muted-foreground italic">{labelText(label)}</span>}
      {unknownText && (
        <Badge variant="warning" className="mt-0.5">
          <AlertTriangle />
          {unknownText}
        </Badge>
      )}
      {note && <span className="mt-0.5 block text-muted-foreground" data-testid="owner-compare-hint">{note}</span>}
    </span>
  );
}

function Amount({ value, t }: { value: TokenAmount; t: T }) {
  if (value.human === null) {
    return (
      <span className="font-medium text-warning">{t("unknownTokenUnits", { units: value.units })}</span>
    );
  }
  return (
    <span className="block min-w-0">
      <span className="text-sm font-medium tabular-nums">
        {value.symbol ? `${value.human} ${value.symbol}` : value.human}
      </span>
      <span className="block font-mono break-all text-muted-foreground">
        {t("rawUnits", { units: value.units })}
      </span>
    </span>
  );
}

/** An amount of a token this code does not name (pinned names only): units, the mark, the contract. */
function UnknownTokenAmount({
  value,
  t,
  text,
  address,
}: {
  value: TokenAmount;
  t: T;
  text: string;
  address: (value: string) => ReactNode;
}) {
  return (
    <span className="block min-w-0" data-testid="unknown-token">
      {value.human !== null && <span className="text-sm font-medium tabular-nums">{value.human}</span>}
      <span className="block font-mono break-all text-muted-foreground">{t("rawUnits", { units: value.units })}</span>
      <span className="mt-1 flex items-start gap-1 rounded-md bg-muted px-1.5 py-1 font-medium text-foreground">
        <HelpCircle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
      {value.token && <span className="mt-0.5 block">{address(value.token)}</span>}
    </span>
  );
}
