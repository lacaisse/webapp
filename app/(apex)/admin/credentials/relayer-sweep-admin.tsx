// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Loader2, Send } from "lucide-react";
import { useTranslations } from "next-intl";
import { unstable_rethrow, useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { formatEther } from "viem";

import { formatNative } from "@/app/(fund)/accounts/safes/format";
import { SafeAddress } from "@/app/(fund)/accounts/safes/safe-address";
import { useStepUp } from "@/components/reauth-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  chainLabel,
  explorerAddressUrl,
  explorerTxUrl,
  nativeSymbol,
} from "@/services/safe/config";
import type { SweepChain, SweepPreview } from "@/services/safe/relayer-sweep";
import { relayerSweepRunAction } from "@/services/safe/relayer-sweep-actions";

// The codes of a run that have their own sentence; any other one is "unknown".
const RUN_CODES = [
  "not_configured",
  "to_malformed",
  "to_is_relayer",
  "no_relayer",
  "unsupported_chain",
  "address_changed",
  "in_flight",
  "too_little",
  "pending_nonce",
  "to_has_code",
  "fee_high",
  "unreadable",
  "invalid_request",
  "sign_failed",
  "insufficient_funds",
  "send_refused",
  "no_receipt",
  "reverted",
  "replaced",
] as const;

type Configured = Extract<SweepPreview, { configured: true }>;

/** What one send of this page ended with, per chain. */
type Result =
  | { ok: true; txHash: string; sentWei: string }
  | { ok: false; message: string; txHash?: string };

type Request = { chainId: SweepChain["chainId"]; from: string; to: string; sendWei: string };

export function RelayerSweepAdmin({
  preview,
  hasPasskey,
}: {
  preview: Configured;
  hasPasskey: boolean;
}) {
  const t = useTranslations("admin.credentials.sweep");
  const router = useRouter();
  const [confirm, setConfirm] = useState<Request | null>(null);
  const [results, setResults] = useState<Partial<Record<number, Result>>>({});
  const [sending, setSending] = useState<number | null>(null);
  const [, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const { from, to, chains, inFlight, waiting, problem } = preview;
  const busy = sending !== null || stepUp.pending;
  const moving = inFlight.deploying + inFlight.executing + inFlight.conversions > 0;

  const setResult = (chainId: number, result: Result | undefined) =>
    setResults((all) => ({ ...all, [chainId]: result }));

  const send = (request: Request) => {
    setSending(request.chainId);
    setResult(request.chainId, undefined);
    startTransition(async () => {
      try {
        const res = await relayerSweepRunAction({
          chainId: request.chainId,
          expectedFrom: request.from,
          expectedTo: request.to,
        });
        setConfirm(null);
        if (stepUp.check(res, () => send(request))) return;
        if ("ok" in res && res.ok) {
          setResult(request.chainId, res);
        } else if ("ok" in res) {
          const code = RUN_CODES.find((c) => c === res.code) ?? "unknown";
          setResult(request.chainId, {
            ok: false,
            message: t(`code.${code}`),
            txHash: "txHash" in res ? res.txHash : undefined,
          });
        }
        router.refresh();
      } catch (e) {
        unstable_rethrow(e);
        setConfirm(null);
        setResult(request.chainId, { ok: false, message: t("lost") });
      } finally {
        setSending(null);
      }
    });
  };

  const amount = (wei: string, chainId: number) => `${formatNative(wei)} ${nativeSymbol(chainId)}`;

  const address = (value: string | null) =>
    value ? (
      // The links of the two chains differ: one per chain, on one address.
      <span className="inline-flex flex-wrap items-center gap-x-2">
        <SafeAddress address={value} full />
        {chains.map((c) => (
          <a
            key={c.chainId}
            href={explorerAddressUrl(c.chainId, value)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs underline"
          >
            {chainLabel(c.chainId)}
          </a>
        ))}
      </span>
    ) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {problem ? (
          <Alert variant="destructive">
            <AlertDescription>{t(`problem.${problem}`)}</AlertDescription>
          </Alert>
        ) : (
          <>
            <dl className="space-y-2 text-sm">
              <div>
                <dt className="text-muted-foreground">{t("from")}</dt>
                <dd>{address(from)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t("to")}</dt>
                <dd>{address(to)}</dd>
              </div>
            </dl>

            {moving && (
              <Alert variant="warning">
                <AlertDescription>{t("inFlight", inFlight)}</AlertDescription>
              </Alert>
            )}
            {waiting.activating + waiting.pendingTx > 0 && (
              <Alert>
                <AlertDescription>{t("waiting", waiting)}</AlertDescription>
              </Alert>
            )}

            {chains.map((chain) => {
              const unreadable = chain.blocked === "unreadable";
              const result = results[chain.chainId];
              return (
                <section key={chain.chainId} className="space-y-3 rounded-md border p-3">
                  <h3 className="text-sm font-medium">{chainLabel(chain.chainId)}</h3>
                  {!unreadable && (
                    <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3">
                      <div>
                        <dt className="text-muted-foreground">{t("balance")}</dt>
                        <dd className="tabular-nums">{amount(chain.balanceWei, chain.chainId)}</dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{t("fee")}</dt>
                        {/* In full: a fee is too small for four decimals. */}
                        <dd className="tabular-nums">
                          {formatEther(BigInt(chain.feeWei))} {nativeSymbol(chain.chainId)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{t("amount")}</dt>
                        <dd className="tabular-nums">{amount(chain.sendWei, chain.chainId)}</dd>
                      </div>
                    </dl>
                  )}
                  {chain.blocked && (
                    <p className="text-sm text-muted-foreground">{t(`blocked.${chain.blocked}`)}</p>
                  )}
                  {result && (
                    <Alert variant={result.ok ? "default" : "destructive"}>
                      <AlertDescription>
                        <p>
                          {result.ok
                            ? t("sent", { amount: amount(result.sentWei, chain.chainId) })
                            : result.message}
                        </p>
                        {result.txHash && (
                          <a
                            href={explorerTxUrl(chain.chainId, result.txHash)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-xs break-all underline"
                          >
                            {result.txHash}
                          </a>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}
                  <Button
                    size="sm"
                    disabled={busy || moving || chain.blocked !== null || !from || !to}
                    onClick={() =>
                      from &&
                      to &&
                      setConfirm({ chainId: chain.chainId, from, to, sendWei: chain.sendWei })
                    }
                  >
                    {sending === chain.chainId ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Send className="size-4" />
                    )}
                    {sending === chain.chainId ? t("sending") : t("send")}
                  </Button>
                </section>
              );
            })}
          </>
        )}
        {stepUp.dialog}
      </CardContent>

      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && sending === null) setConfirm(null);
        }}
      >
        {confirm && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("confirm.title", { chain: chainLabel(confirm.chainId) })}</DialogTitle>
              <DialogDescription>{t("confirm.description")}</DialogDescription>
            </DialogHeader>
            <dl className="space-y-2 text-sm">
              <div>
                <dt className="text-muted-foreground">{t("to")}</dt>
                <dd className="font-mono text-xs break-all">{confirm.to}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t("amount")}</dt>
                <dd className="tabular-nums">{amount(confirm.sendWei, confirm.chainId)}</dd>
              </div>
            </dl>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirm(null)} disabled={sending !== null}>
                {t("confirm.cancel")}
              </Button>
              <Button onClick={() => send(confirm)} disabled={sending !== null}>
                {sending !== null && <Loader2 className="size-4 animate-spin" />}
                {sending !== null ? t("sending") : t("send")}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Card>
  );
}
