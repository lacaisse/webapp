// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, ExternalLink, Fingerprint, Loader2, RotateCcw, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { SigningDecision } from "@/components/safe-signing/decide";
import { TxFacts } from "@/components/safe-signing/tx-facts";
import { CELO_CHAIN_ID, explorerTxUrl } from "@/services/safe/config";
import { hasGnosisOnlyScope } from "@/services/safe/pair-scope";

import { BackLink, STATE_HEADING_ID, StatePanel } from "../../_components/state-panel";
import { canRetry, displayContext, emailLabels, type HostTx, type KeyEmails, type Problem } from "./model";

// What `/t/<id>` shows in each state. Pure: the container (tx-signing.tsx)
// holds the state and the actions. Only the decoded raw fields, the fund's
// domain and members' emails next to their own key's address are shown;
// never the proposal's notes, labels, names or the fund's name.

export type TxState =
  | { kind: "checking" }
  | {
      kind: "ready";
      tx: HostTx;
      decision: SigningDecision & { ok: true };
      signing: boolean;
      notice: null | { kind: "cancelled" } | { kind: "error"; message: string };
    }
  | { kind: "blocked"; tx: HostTx; decision: SigningDecision & { ok: false } }
  | {
      kind: "done";
      executed: boolean;
      txHash: string | null;
      backUrl: string;
      fundDomain: string;
      chainId: number;
      // A pair: the other network's signing page (server-decided, same origin).
      next?: { url: string; chainId: number } | null;
      // Stored, but not sent: the relayer failed or lacked the coin, or the
      // activation's deployment failed. The fund page has Retry / Try again.
      notSent?: { reason: "no_gas" | "failed"; activation: boolean } | null;
    }
  | { kind: "problem"; problem: Problem; message?: string; back?: { url: string; domain: string } };

export function TxView({
  state,
  emails,
  retrying = false,
  onSign,
  onRetry,
}: {
  state: TxState;
  emails: KeyEmails;
  retrying?: boolean;
  onSign: () => void;
  onRetry: () => void;
}) {
  const t = useTranslations("signing");
  const tv = useTranslations("fund.safes.verify");
  const tc = useTranslations("fund.safes.celo");
  const memberLabel = (e: { email: string; replaced: boolean }) =>
    e.replaced ? t("tx.memberLabelReplaced", { email: e.email }) : t("tx.memberLabel", { email: e.email });
  const ownerCheck = { compareHint: t("tx.compareOwner"), labelText: (label: string) => label };

  switch (state.kind) {
    case "checking":
      return (
        <section className="space-y-3">
          <h1 id={STATE_HEADING_ID} tabIndex={-1} className="font-display text-2xl font-semibold outline-none">
            {t("tx.titleLoading")}
          </h1>
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {t("tx.checking")}
          </p>
        </section>
      );

    case "ready": {
      const { tx, decision, signing, notice } = state;
      const labels = emailLabels(tx.raw, emails, memberLabel);
      const threshold = tx.currentThreshold ?? null;
      return (
        <section className="space-y-4" data-testid="signing-ready">
          <header className="space-y-1">
            <h1
              id={STATE_HEADING_ID}
              tabIndex={-1}
              className="font-display text-2xl font-semibold outline-none"
            >
              {t("tx.title", { nonce: tx.raw.nonce })}
            </h1>
            <p className="text-sm break-all">
              {t.rich("common.from", {
                domain: tx.fundDomain,
                b: (c) => <strong className="font-mono font-semibold">{c}</strong>,
              })}
            </p>
          </header>
          <p className="text-sm text-muted-foreground">{t("tx.intro")}</p>
          {/* Fixed sentences only (no typed text on this host). */}
          {tx.kind === "MATCH_OWNERS" && tx.raw.chainId === CELO_CHAIN_ID && (
            <p className="text-sm font-medium" data-testid="signing-celo-match">
              {tc("tx.matchOwners")}
            </p>
          )}
          {hasGnosisOnlyScope(tx.summary) && (
            <Alert variant="warning" data-testid="signing-gnosis-only">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertTitle>{tv("dialog.gnosisOnlyTitle")}</AlertTitle>
              <AlertDescription>{tv("dialog.gnosisOnlyBody")}</AlertDescription>
            </Alert>
          )}
          <TxFacts
            raw={tx.raw}
            safeTxHash={decision.hash}
            decoded={decision.decoded}
            ctx={displayContext(tx.ctx)}
            pinnedTokens={{ unknownText: t("tx.unknownToken") }}
            ownerCheck={ownerCheck}
            labels={labels}
            currentThreshold={threshold}
            technicalOpen
            className="rounded-xl border bg-card p-3"
          />
          {Object.keys(labels).length > 0 && <p className="text-xs text-muted-foreground">{t("tx.emailHint")}</p>}
          <p className="flex items-start gap-1.5 text-sm">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
            <span>{tv("dialog.checkedHere")}</span>
          </p>
          <p className="text-sm text-muted-foreground">
            {threshold ? tv("dialog.finalThreshold", { threshold }) : tv("dialog.final")}
          </p>
          {notice?.kind === "cancelled" && (
            <p className="rounded-lg border bg-muted/40 p-3 text-sm" role="status" data-testid="signing-cancelled">
              {t("tx.cancelled")}
            </p>
          )}
          {notice?.kind === "error" && (
            <Alert variant="destructive">
              <AlertDescription className="break-words">{notice.message}</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-col gap-2 sm:flex-row-reverse sm:justify-start">
            <Button
              type="button"
              size="lg"
              className="w-full sm:w-auto"
              onClick={onSign}
              disabled={signing}
              aria-busy={signing || undefined}
              data-testid="sign-confirm"
            >
              {signing ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Fingerprint aria-hidden="true" />
              )}
              {signing ? t("tx.signing") : tv("dialog.sign")}
            </Button>
            <BackLink href={tx.backUrl} label={t("common.back", { domain: tx.fundDomain })} />
          </div>
        </section>
      );
    }

    case "blocked": {
      const { tx, decision } = state;
      return (
        <div className="space-y-4" data-testid="sign-blocked">
          <StatePanel tone="error" title={tv("dialog.blockedTitle")}>
            <p className="break-words">
              {tv(`dialog.blocked.${decision.reason}`, {
                reason: decision.mismatch ? tv(`reasons.${decision.mismatch}`) : "",
              })}
            </p>
            <p className="break-all">
              {t.rich("common.from", {
                domain: tx.fundDomain,
                b: (c) => <strong className="font-mono font-semibold">{c}</strong>,
              })}
            </p>
          </StatePanel>
          <TxFacts
            raw={tx.raw}
            safeTxHash={decision.decoded?.safeTxHash ?? tx.safeTxHash}
            decoded={decision.decoded}
            ctx={displayContext(tx.ctx)}
            pinnedTokens={{ unknownText: t("tx.unknownToken") }}
            ownerCheck={ownerCheck}
            labels={emailLabels(tx.raw, emails, memberLabel)}
            currentThreshold={tx.currentThreshold ?? null}
            failed
            className="rounded-xl border bg-card p-3"
          />
          <BackLink href={tx.backUrl} label={t("common.back", { domain: tx.fundDomain })} />
        </div>
      );
    }

    case "done": {
      const back = <BackLink href={state.backUrl} label={t("common.back", { domain: state.fundDomain })} />;
      const next = state.next && isSameOriginSigningPath(state.next.url) ? (
        <p className="space-y-1" data-testid="signing-next-side">
          <span className="block">{t("tx.next.body")}</span>
          <a href={state.next.url} className="font-medium underline underline-offset-2">
            {state.next.chainId === CELO_CHAIN_ID ? t("tx.next.celo") : t("tx.next.gnosis")}
          </a>
        </p>
      ) : null;
      if (state.notSent) {
        const n = state.notSent;
        return (
          <StatePanel tone="warning" title={n.activation ? t("tx.notSent.activationTitle") : t("tx.notSent.title")} actions={back} testId="signing-not-sent">
            <p>{n.activation ? t("tx.notSent.activationBody") : t("tx.notSent.body")}</p>
            {n.reason === "no_gas" && <p>{t("tx.notSent.noGas")}</p>}
            <p>{n.activation ? t("tx.notSent.activationRetry", { domain: state.fundDomain }) : t("tx.notSent.retry", { domain: state.fundDomain })}</p>
            {next}
          </StatePanel>
        );
      }
      if (!state.executed) {
        return (
          <StatePanel tone="success" title={t("tx.signed.title")} actions={back} testId="signing-signed">
            <p>{t("tx.signed.body")}</p>
            {next}
          </StatePanel>
        );
      }
      return (
        <StatePanel tone="success" title={t("tx.executed.title")} actions={back} testId="signing-executed">
          <p>{t("tx.executed.body")}</p>
          {state.txHash ? (
            <p className="space-y-1">
              <span className="block text-muted-foreground">{t("tx.executed.txHash")}</span>
              <a
                href={explorerTxUrl(state.chainId, state.txHash)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex max-w-full items-start gap-1 font-mono text-xs break-all underline underline-offset-2"
                data-testid="signing-tx-hash"
              >
                {state.txHash}
                <ExternalLink className="mt-0.5 size-3 shrink-0" aria-label={tv("viewOnExplorer")} />
              </a>
            </p>
          ) : (
            <p className="text-muted-foreground">{t("tx.executed.pending")}</p>
          )}
          {next}
        </StatePanel>
      );
    }

    case "problem":
      return <ProblemView state={state} retrying={retrying} onRetry={onRetry} />;
  }
}

function ProblemView({
  state,
  retrying,
  onRetry,
}: {
  state: Extract<TxState, { kind: "problem" }>;
  retrying: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations("signing");
  const { problem, message, back } = state;
  const text =
    problem === "network"
      ? { title: t("common.networkTitle"), body: t("common.networkBody") }
      : problem === "error"
        ? { title: t("common.errorTitle"), body: message ?? "" }
        : problem === "serverBlocked"
          ? { title: t("tx.blocked.title"), body: t("tx.blocked.server") }
          : { title: t(`tx.states.${problem}.title`), body: t(`tx.states.${problem}.body`) };
  const tone = problem === "alreadySigned" || problem === "notPending" ? "info" : "error";
  return (
    <StatePanel
      tone={tone}
      title={text.title}
      testId={`signing-problem-${problem}`}
      actions={
        <>
          {canRetry(problem) && (
            <Button type="button" size="lg" onClick={onRetry} disabled={retrying} className="w-full sm:w-auto">
              {retrying ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RotateCcw aria-hidden="true" />}
              {t("common.retry")}
            </Button>
          )}
          {back && <BackLink href={back.url} label={t("common.back", { domain: back.domain })} />}
        </>
      }
    >
      {text.body && <p className="break-words">{text.body}</p>}
      {!back && <p className="text-muted-foreground">{t("common.backGeneric")}</p>}
    </StatePanel>
  );
}

/** The next side's link: only a /t/<id> page of this very origin (the server builds it). */
export function isSameOriginSigningPath(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (typeof window !== "undefined" && u.origin !== window.location.origin) return false;
  return !u.username && !u.password && !u.search && !u.hash && /^\/t\/[A-Za-z0-9_-]{1,64}$/.test(u.pathname);
}
