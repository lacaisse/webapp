// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, Fingerprint, Loader2, RotateCcw } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import type { QuorumRisk } from "@/services/safe/passkey-signers";

import { BackLink, STATE_HEADING_ID, StatePanel } from "../../_components/state-panel";
import { keyStatus, shownRisks, type KeyPageContext } from "./model";

// What `/key/<fundId>` shows. Pure: key-registration.tsx holds the state and
// runs the actions. Shows the fund's domain and addresses only.

export type KeyNotice = null | { kind: "cancelled" } | { kind: "error"; message: string } | { kind: "network" };

export type KeyResult = {
  address: string;
  deployed: boolean;
  deployError: string | null;
  backupState: boolean;
  replaced: boolean;
};

export type KeyViewState = {
  working: boolean;
  // Replacing: the Safes a replacement leaves short (null while read).
  risks: QuorumRisk[] | null;
  confirmed: boolean;
  notice: KeyNotice;
  result: KeyResult | null;
  deploying: boolean;
  deployNotice: KeyNotice;
};

export function KeyView({
  ctx,
  state,
  canStart,
  onStart,
  onConfirmedChange,
  onRetryDeploy,
}: {
  ctx: KeyPageContext;
  state: KeyViewState;
  canStart: boolean;
  onStart: () => void;
  onConfirmedChange: (confirmed: boolean) => void;
  onRetryDeploy: () => void;
}) {
  const t = useTranslations("signing");
  const tk = useTranslations("signing.key");
  const format = useFormatter();
  const status = keyStatus(ctx);
  const replace = status !== "none";
  const back = <BackLink href={ctx.backUrl} label={t("common.back", { domain: ctx.fundDomain })} />;

  if (state.result) {
    const r = state.result;
    return (
      <div className="space-y-4">
        <StatePanel
          tone="success"
          title={r.replaced ? tk("done.titleReplace") : tk("done.titleRegister")}
          testId="key-done"
        >
          <p>{tk("done.address")}</p>
          <Address value={r.address} />
          {r.replaced && <p>{tk("done.replaceNext")}</p>}
          <p className="text-muted-foreground">{r.backupState ? tk("done.backedUp") : tk("done.deviceOnly")}</p>
        </StatePanel>
        {!r.deployed && (
          <DeployFailed
            error={r.deployError}
            deploying={state.deploying}
            notice={state.deployNotice}
            onRetry={onRetryDeploy}
          />
        )}
        {back}
      </div>
    );
  }

  const risks = state.risks ? shownRisks(state.risks) : null;
  const startLabel =
    status === "none" ? tk("register") : status === "current" ? tk("replace") : tk("replaceRecommended");

  return (
    <section className="space-y-5" data-testid={`key-${status}`}>
      <header className="space-y-1">
        <h1
          id={STATE_HEADING_ID}
          tabIndex={-1}
          className="font-display text-2xl font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {replace ? tk("titleReplace") : tk("titleRegister")}
        </h1>
        <p className="text-sm break-all">
          {t.rich("common.from", {
            domain: ctx.fundDomain,
            b: (c) => <strong className="font-mono font-semibold">{c}</strong>,
          })}
        </p>
      </header>

      <div className="space-y-2 text-sm">
        <p>{tk("intro", { domain: ctx.fundDomain })}</p>
        <p>
          {tk.rich("onlyHere", {
            host: ctx.host,
            b: (c) => <strong className="font-mono">{c}</strong>,
          })}
        </p>
        {replace && <p>{tk("replaceExplain")}</p>}
        <p className="font-medium">{tk("loss")}</p>
      </div>

      {ctx.activeKey && (
        <div className="space-y-2 rounded-xl border bg-card p-3 text-sm" data-testid="key-current">
          <h2 className="font-medium">{tk("current.title")}</h2>
          <dl className="space-y-1">
            <dt className="text-xs text-muted-foreground">{tk("current.address")}</dt>
            <dd>
              <Address value={ctx.activeKey.address} />
            </dd>
          </dl>
          <p className="text-xs text-muted-foreground">
            {tk("current.registered", { date: format.dateTime(new Date(ctx.activeKey.createdAt), { dateStyle: "long" }) })}
          </p>
          {!ctx.activeKey.deployed && <p className="text-xs text-warning">{tk("current.notDeployed")}</p>}
          {status === "current" && <p className="text-muted-foreground">{tk("current.usable")}</p>}
        </div>
      )}

      {status === "oldAddress" && (
        <Alert variant="warning" data-testid="key-old-address">
          <AlertTriangle className="size-4" />
          <AlertTitle>{tk("oldAddress.title")}</AlertTitle>
          <AlertDescription>{tk("oldAddress.body", { rpId: ctx.activeKey!.rpId })}</AlertDescription>
        </Alert>
      )}
      {status === "elsewhere" && (
        <Alert variant="destructive" data-testid="key-elsewhere">
          <AlertTriangle className="size-4" />
          <AlertTitle>{tk("elsewhere.title")}</AlertTitle>
          <AlertDescription>{tk("elsewhere.body", { rpId: ctx.activeKey!.rpId })}</AlertDescription>
        </Alert>
      )}

      {replace && risks === null && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {tk("quorum.loading")}
        </p>
      )}
      {replace && risks && risks.length > 0 && (
        <Alert variant="warning" data-testid="key-quorum">
          <AlertTriangle className="size-4" />
          <AlertTitle>{tk("quorum.title")}</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{tk("quorum.body")}</p>
            <ul className="list-disc space-y-1 pl-4">
              {risks.map((r) => (
                <li key={r.key} className="break-all">
                  {tk.rich("quorum.safe", {
                    address: r.address,
                    usable: r.usable,
                    threshold: r.threshold,
                    b: (c) => <span className="font-mono">{c}</span>,
                  })}
                </li>
              ))}
            </ul>
            <p>{tk("quorum.consequence")}</p>
            <div className="flex items-start gap-2 pt-1">
              {/* A native checkbox: Base UI's renders an inline style attribute,
                  which this host's CSP refuses in server-rendered HTML. */}
              <input
                type="checkbox"
                id="replace-quorum-confirm"
                checked={state.confirmed}
                onChange={(e) => onConfirmedChange(e.target.checked)}
                disabled={state.working}
                className="mt-0.5 size-4 shrink-0 accent-primary"
              />
              <Label htmlFor="replace-quorum-confirm" className="leading-snug text-foreground">
                {tk("quorum.confirm")}
              </Label>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <Notice notice={state.notice} cancelledText={tk("cancelled")} />

      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:justify-start">
        <Button
          type="button"
          size="lg"
          variant={status === "current" ? "outline" : "default"}
          className="w-full sm:w-auto"
          onClick={onStart}
          disabled={state.working || !canStart}
          aria-busy={state.working || undefined}
          data-testid="key-start"
        >
          {state.working ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Fingerprint aria-hidden="true" />}
          {state.working ? tk("waiting") : startLabel}
        </Button>
        {back}
      </div>
    </section>
  );
}

function Notice({ notice, cancelledText }: { notice: KeyNotice; cancelledText: string }) {
  const t = useTranslations("signing.common");
  if (!notice) return null;
  if (notice.kind === "cancelled") {
    return (
      <p className="rounded-lg border bg-muted/40 p-3 text-sm" role="status" data-testid="key-cancelled">
        {cancelledText}
      </p>
    );
  }
  return (
    <Alert variant="destructive" data-testid={notice.kind === "network" ? "key-network" : "key-error"}>
      <AlertTriangle className="size-4" />
      {notice.kind === "network" && <AlertTitle>{t("networkTitle")}</AlertTitle>}
      <AlertDescription className="break-words">
        {notice.kind === "network" ? t("networkBody") : notice.message}
      </AlertDescription>
    </Alert>
  );
}

function DeployFailed({
  error,
  deploying,
  notice,
  onRetry,
}: {
  error: string | null;
  deploying: boolean;
  notice: KeyNotice;
  onRetry: () => void;
}) {
  const tk = useTranslations("signing.key");
  return (
    <div className="space-y-3" data-testid="key-deploy-failed">
      <Alert variant="destructive">
        <AlertTriangle className="size-4" />
        <AlertTitle>{tk("deploy.failedTitle")}</AlertTitle>
        {error && (
          <AlertDescription>
            <p className="font-mono text-xs break-words">{error}</p>
          </AlertDescription>
        )}
      </Alert>
      <Notice notice={notice} cancelledText="" />
      <Button type="button" size="lg" className="w-full sm:w-auto" onClick={onRetry} disabled={deploying}>
        {deploying ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RotateCcw aria-hidden="true" />}
        {deploying ? tk("deploy.deploying") : tk("deploy.retry")}
      </Button>
    </div>
  );
}

function Address({ value }: { value: string }) {
  return (
    <span className="flex min-w-0 items-start gap-0.5">
      <span className="min-w-0 font-mono text-sm break-all" data-testid="key-address">
        {value}
      </span>
      <CopyButton value={value} />
    </span>
  );
}
