// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Loader2, Repeat } from "lucide-react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  completeConversionStartAction,
  prepareQuoteAction,
  quoteConversionAction,
  startConversionAction,
} from "@/services/convert/admin-actions";
import { relayRequest } from "@/services/convert/browser-relay";
import type { ConversionQuote } from "@/services/convert/engine";
import { DEFAULT_SLIPPAGE_BPS, QuoteConversionSchema } from "@/services/convert/schemas";
import type { PreparedHttp, RelayedHttp } from "@/services/convert/types";
import type { ProposeActionResult, SigningPasskeyHandle } from "@/services/safe/action-types";

import { useStepUp } from "@/components/reauth-dialog";
import { percentOfMarket } from "../owner-forms";
import { useProposeAndSign, type ProposalOutcome } from "../passkey-hooks";
import { ProposalResult } from "./proposal-result";

// One conversion the fund is offered on this Safe (services/convert/registry
// offeredPairs): the converter and the two display tokens it joins.
export type ConvertPairOption = {
  converterId: string;
  from: { symbol: string; balance: string | null }; // balance: human amount on the Safe
  to: { symbol: string };
};

// A quote the browser fetched is reused on the step-up retry while this
// young: the orderbook honours it for two minutes, and the admin should not
// pay a second quote for confirming who they are.
const RELAY_REUSE_MS = 60_000;

const SELECT_CLASS =
  "h-8 w-full rounded-md bg-background px-2 text-sm ring-1 ring-foreground/15 outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Swap one of the Safe's balances for another (EURe ↔ BREAD) through a CoW
// order the Safe pre-signs. Quote first — expected, minimum, how many Safe
// transactions — then propose: the first transaction collects signatures
// like a transfer; the engine takes it from there (services/convert).
//
// The orderbook calls are made from THIS browser: the server prepares the
// request, the browser fetches it, the server parses the answer
// (services/convert/browser-relay.ts says why). Propose fetches a fresh
// quote the same way, then carries the order post too: the start action
// hands back the post and a sealed ticket, the browser posts, and the
// complete action makes the proposal from the ticket and the answer.
export function ConvertDialog({
  safeId,
  chainId,
  threshold,
  pairs,
  hasPasskey,
  me,
}: {
  safeId: string;
  chainId: number;
  threshold: number;
  pairs: ConvertPairOption[];
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
}) {
  const t = useTranslations("fund.safes.conversion");
  const tRoot = useTranslations();
  const format = useFormatter();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [converterId, setConverterId] = useState(pairs[0]?.converterId ?? "");
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<ConversionQuote | null>(null);
  // The quote request as the server prepared it, kept for the fresh quote at
  // propose time; null when the quote calls nothing outside.
  const [prepared, setPrepared] = useState<PreparedHttp | null>(null);
  const [quoting, startQuoting] = useTransition();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProposalOutcome | null>(null);
  const stepUp = useStepUp(hasPasskey);
  const { finish } = useProposeAndSign(safeId, me);

  const pair = pairs.find((p) => p.converterId === converterId) ?? pairs[0];

  function reset() {
    setConverterId(pairs[0]?.converterId ?? "");
    setAmount("");
    setQuote(null);
    setPrepared(null);
    setError(null);
  }

  function onOpenChange(next: boolean) {
    if (pending || quoting || stepUp.pending) return;
    setOpen(next);
    if (!next) {
      reset();
      if (result) router.refresh();
      setResult(null);
    }
  }

  // Any change to what is converted invalidates the quote and its request.
  const onAmount = (v: string) => {
    setAmount(v);
    setQuote(null);
    setPrepared(null);
  };
  const onPair = (v: string) => {
    setConverterId(v);
    setQuote(null);
    setPrepared(null);
  };

  const parsedInput = () =>
    QuoteConversionSchema.safeParse({
      safeId,
      converterId: pair?.converterId,
      amount,
      slippageBps: DEFAULT_SLIPPAGE_BPS,
    });

  const onQuote = () => {
    setError(null);
    const parsed = parsedInput();
    if (!parsed.success) {
      setError(tRoot(parsed.error.issues[0]!.message as never));
      return;
    }
    startQuoting(async () => {
      const prep = await prepareQuoteAction(parsed.data);
      if ("error" in prep) {
        setError(prep.error);
        return;
      }
      // A browser that cannot reach the orderbook sends no answer: the
      // server then calls out itself.
      const relayed = prep.request ? await relayRequest(prep.request) : null;
      const res = await quoteConversionAction({ ...parsed.data, ...(relayed ? { relayed } : {}) });
      if ("error" in res) {
        setError(res.error);
        return;
      }
      setPrepared(prep.request);
      setQuote(res.quote);
    });
  };

  type Fetched = { relayed: RelayedHttp; at: number };
  const onSubmit = (reuse: Fetched | null = null) => {
    if (!quote) return;
    setError(null);
    startTransition(async () => {
      let fetched: Fetched | null = reuse && Date.now() - reuse.at < RELAY_REUSE_MS ? reuse : null;
      if (!fetched && prepared) {
        const relayed = await relayRequest(prepared);
        if (relayed) fetched = { relayed, at: Date.now() };
      }
      const res = await startConversionAction({
        safeId,
        converterId: quote.converterId,
        amount,
        minOut: quote.minOut,
        slippageBps: quote.slippageBps,
        ...(fetched ? { relayed: fetched.relayed } : {}),
      });
      // Not fresh enough: confirm identity, then the same submit again, on
      // the same quote.
      if (stepUp.check(res, () => onSubmit(fetched))) return;
      if ("error" in res) {
        router.refresh();
        setError(res.error);
        setQuote(null); // the market may have moved: quote again
        return;
      }
      let done: ProposeActionResult;
      if ("relay" in res) {
        // The order post, from this browser; the server reads the answer
        // and makes the proposal (or posts itself when the browser could not).
        const answer = await relayRequest(res.relay.request);
        done = await completeConversionStartAction({
          safeId,
          ticket: res.relay.ticket,
          ...(answer ? { relayed: answer } : {}),
        });
        if (stepUp.check(done, () => onSubmit(fetched))) return;
      } else {
        done = res;
      }
      router.refresh();
      if ("error" in done) {
        setError(done.error);
        setQuote(null); // the market may have moved: quote again
        return;
      }
      // A passkey owner signs their own proposal right away (one more tap).
      const outcome = await finish(done);
      router.refresh();
      setResult(outcome);
    });
  };

  // The minimum against the reference market price; under the floor the
  // server refuses the start.
  const belowFloor = quote?.price.belowFloor ?? false;
  const minimumOfMarket = quote ? percentOfMarket(quote.minOut, quote.price.marketOut) : null;

  const validAmount = amount.trim() !== "" && Number(amount) > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline">
            <Repeat className="size-4" />
            {t("trigger")}
          </Button>
        }
      />
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description", { threshold })}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {result ? (
            <ProposalResult
              chainId={chainId}
              executed={result.executed}
              txHash={result.txHash}
              threshold={threshold}
              unsigned={result.unsigned}
              signUrl={result.signUrl}
              error={result.error}
            />
          ) : (
            <>
              {pairs.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor={`safe-convert-pair-${safeId}`}>{t("pair")}</Label>
                  <select
                    id={`safe-convert-pair-${safeId}`}
                    value={pair?.converterId ?? ""}
                    onChange={(e) => onPair(e.target.value)}
                    className={SELECT_CLASS}
                    disabled={pending || quoting}
                  >
                    {pairs.map((p) => (
                      <option key={p.converterId} value={p.converterId}>
                        {t("pairOption", { from: p.from.symbol, to: p.to.symbol })}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor={`safe-convert-amount-${safeId}`}>
                  {t("amount")}
                  {pair ? ` (${pair.from.symbol})` : ""}
                </Label>
                <Input
                  id={`safe-convert-amount-${safeId}`}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => onAmount(e.target.value)}
                  placeholder="0.00"
                  disabled={pending || quoting}
                />
                {pair?.from.balance != null && (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t("balance", { balance: pair.from.balance, symbol: pair.from.symbol })}
                  </p>
                )}
              </div>

              {quote ? (
                <div className="space-y-1.5 rounded-lg bg-muted/40 px-3 py-2 text-sm">
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                    <dt className="text-muted-foreground">{t("quote.expected")}</dt>
                    <dd className="font-medium tabular-nums">{`${quote.to.expected} ${quote.to.symbol}`}</dd>
                    <dt className="text-muted-foreground">
                      {t("quote.minimum", { slippage: `${quote.slippageBps / 100} %` })}
                    </dt>
                    <dd className="font-medium tabular-nums">{`${quote.to.min} ${quote.to.symbol}`}</dd>
                    <dt className="text-muted-foreground">{t("quote.market")}</dt>
                    <dd className="tabular-nums">{`${quote.price.market} ${quote.to.symbol}`}</dd>
                    {minimumOfMarket && (
                      <>
                        <dt className="text-muted-foreground">{t("quote.ofMarket")}</dt>
                        <dd
                          className={`font-medium tabular-nums ${belowFloor ? "text-destructive" : ""}`}
                        >{`${minimumOfMarket} %`}</dd>
                      </>
                    )}
                    <dt className="text-muted-foreground">{t("quote.rate")}</dt>
                    <dd className="tabular-nums">{`1 ${quote.from.symbol} ≈ ${quote.rate} ${quote.to.symbol}`}</dd>
                  </dl>
                  {quote.cost && (
                    <p className="text-xs text-muted-foreground">
                      {quote.cost.feePercent === "0"
                        ? t("quote.costTiny")
                        : t("quote.cost", { percent: quote.cost.feePercent })}
                      {quote.cost.fee !== "0" &&
                        t("quote.costAmount", { amount: quote.cost.fee, symbol: quote.from.symbol })}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {t("quote.priceAsOf", {
                      rate: quote.price.rate,
                      date: format.dateTime(new Date(quote.price.updatedAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                  </p>
                  <p className="text-xs text-muted-foreground">{t("quote.validity")}</p>
                  <p className="text-xs text-muted-foreground">
                    {quote.rounds > 1 ? t("quote.roundsTwo") : t("quote.roundsOne")}
                  </p>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={onQuote}
                  disabled={quoting || pending || !validAmount || !pair}
                >
                  {quoting ? <Loader2 className="size-4 animate-spin" /> : <Repeat className="size-4" />}
                  {t("getQuote")}
                </Button>
              )}

              {belowFloor && (
                <Alert variant="destructive">
                  <AlertDescription>
                    {t("quote.belowFloor", { floor: quote!.price.floorBps / 100 })}
                  </AlertDescription>
                </Alert>
              )}

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          {result ? (
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {tRoot("common.close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => onOpenChange(false)}
                disabled={pending || quoting}
              >
                {tRoot("common.cancel")}
              </Button>
              {quote && (
                <Button type="button" variant="ghost" onClick={onQuote} disabled={pending || quoting}>
                  {t("requote")}
                </Button>
              )}
              <Button type="button" onClick={() => onSubmit()} disabled={pending || quoting || !quote || belowFloor}>
                {pending ? <Loader2 className="size-4 animate-spin" /> : <Repeat className="size-4" />}
                {t("confirm")}
              </Button>
            </>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}
