// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  CheckCircle2,
  Circle,
  Fingerprint,
  Loader2,
  RotateCcw,
  Undo2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import type { ShownTx } from "@/components/safe-signing/decide";
import { LazySignTxDialog } from "@/components/safe-signing/lazy";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { FundSafeTxStatus } from "@/services/db/generated/enums";
import type { PairSideError, WithdrawSide } from "@/services/safe/action-types";
import { retryExecutionAction } from "@/services/safe/admin-actions";
import { chainLabel } from "@/services/safe/config";
import type { SafeTxSummary } from "@/services/safe/types";

import { shortAddress } from "../format";
import { sideAction, sideState, type PairSigner, type SideState } from "../pair-rules";
import { signTxActions } from "../passkey-hooks";
import { SigningHostNote, transactionUrlOf, useSigningLinks } from "../signing-host";

// A paired signer change (Gnosis and Celo): one row per network, each with its
// own button and result. One click, one passkey prompt: Safari allows it only
// inside the click's gesture.

export type PairSignSide = {
  safeId: string;
  transactionId: string;
  chainId: number;
  safeTxHash: string;
  status: FundSafeTxStatus;
  signatures: number | null; // null: not known (just proposed)
  threshold: number | null;
  signedByMe: boolean;
  noGas?: boolean; // PENDING with relayer_no_gas: retried once the relayer is funded
};

export type { PairSigner };

type Local = { signed?: boolean; executed?: boolean; error?: string };

export function PairSign({
  sides,
  signer,
  names,
  hasPasskey,
  canAct,
  ownSide,
  autoOpen,
  intro = true,
  onExecuted,
  onError,
}: {
  sides: PairSignSide[]; // Gnosis first
  signer: PairSigner;
  names: Record<string, string>;
  hasPasskey: boolean;
  canAct: boolean;
  // The side of the card this sits on: what it showed (compared by the signing
  // dialog), whether it may be signed or retried, and the server-key button.
  ownSide?: { transactionId: string; shown: ShownTx; blocked: boolean; serverKeyAction?: ReactNode };
  // Open the signing dialog of this side right away (after proposing).
  autoOpen?: string;
  intro?: boolean; // false where the surrounding dialog already says it
  // A side ran while another is still open: the card may be gone after the
  // refresh, so its owner can carry the rest on elsewhere.
  onExecuted?: (sides: PairSignSide[]) => void;
  onError?: (message: string) => void;
}) {
  const t = useTranslations("fund.safes");
  const format = useFormatter();
  const router = useRouter();
  // Signing host on: each network's Approve is a link to its signing page;
  // nothing is signed here and nothing opens by itself.
  const links = useSigningLinks();
  const [signing, setSigning] = useState<string | null>(links ? null : (autoOpen ?? null));
  const [local, setLocal] = useState<Record<string, Local>>({});
  const [retrying, startRetry] = useTransition();
  const stepUp = useStepUp(hasPasskey);
  const listRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef(false);

  // After one approval, the keyboard lands on the next network's button.
  useEffect(() => {
    if (signing || !focusNext.current) return;
    focusNext.current = false;
    const timer = setTimeout(() => {
      listRef.current?.querySelector<HTMLElement>("[data-pair-action]")?.focus();
    }, 150);
    return () => clearTimeout(timer);
  }, [signing]);

  const states = sides.map((s) =>
    sideState({
      status: s.status,
      signedByMe: s.signedByMe,
      localSigned: local[s.transactionId]?.signed,
      localExecuted: local[s.transactionId]?.executed,
    }),
  );
  const done = sides.filter((_, i) => states[i] === "done");
  const notDone = sides.filter((_, i) => states[i] !== "done" && states[i] !== "replaced");
  const chains = (list: PairSignSide[]) => format.list(list.map((s) => chainLabel(s.chainId)));

  // What the sides look like after `id` got an approval or ran.
  const after = (id: string, change: Local): PairSignSide[] =>
    sides.map((s) => {
      const merged = { ...local[s.transactionId], ...(s.transactionId === id ? change : {}) };
      const added = merged.signed && !s.signedByMe ? 1 : 0;
      return {
        ...s,
        status: merged.executed ? "EXECUTED" : s.status,
        signedByMe: s.signedByMe || Boolean(merged.signed),
        signatures: s.signatures === null ? null : s.signatures + added,
      };
    });

  const record = (id: string, change: Local) => {
    setLocal((l) => ({ ...l, [id]: { ...l[id], ...change } }));
    const next = after(id, change);
    if (change.executed && next.some((s) => s.status !== "EXECUTED" && s.status !== "SUPERSEDED")) {
      onExecuted?.(next);
    }
  };

  const fail = (id: string, message: string) => {
    if (onError) onError(message);
    else setLocal((l) => ({ ...l, [id]: { ...l[id], error: message } }));
  };

  const onRetry = (side: PairSignSide) => {
    setLocal((l) => ({ ...l, [side.transactionId]: { ...l[side.transactionId], error: undefined } }));
    startRetry(async () => {
      const res = await retryExecutionAction({ safeId: side.safeId, transactionId: side.transactionId });
      if (stepUp.check(res, () => onRetry(side))) return;
      if ("error" in res) fail(side.transactionId, res.error);
      else if (res.executed) record(side.transactionId, { executed: true });
      router.refresh();
    });
  };

  const current = sides.find((s) => s.transactionId === signing);
  const actions = current && !links ? signTxActions(current.safeId, links) : null;
  const hostLinks = links !== null && sides.some((s, i) => transactionUrlOf(links, s.transactionId) && sideAction({
    state: states[i]!, canAct, signer, own: ownSide?.transactionId === s.transactionId,
    ownBlocked: Boolean(ownSide?.transactionId === s.transactionId && ownSide.blocked), noGas: s.noGas,
  }) === "approve");

  return (
    <div className="space-y-2" data-testid="pair-sign" ref={listRef}>
      {done.length > 0 && notDone.length > 0 ? (
        <p className="text-sm font-medium" role="status">
          {t("celo.pair.doneWaiting", { done: chains(done), waiting: chains(notDone) })}
        </p>
      ) : (
        intro && notDone.length > 0 && <p className="text-xs text-muted-foreground">{t("celo.pair.step")}</p>
      )}
      <ul className="divide-y divide-border rounded-lg ring-1 ring-border">
        {sides.map((s, i) => {
          const state = states[i]!;
          const chain = chainLabel(s.chainId);
          const own = ownSide?.transactionId === s.transactionId ? ownSide : undefined;
          const action = sideAction({ state, canAct, signer, own: Boolean(own), ownBlocked: Boolean(own?.blocked), noGas: s.noGas && !local[s.transactionId]?.executed });
          const error = local[s.transactionId]?.error;
          return (
            <li key={s.transactionId} className="space-y-1.5 px-3 py-2" data-state={state}>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex min-w-0 flex-1 basis-40 items-start gap-2 text-sm">
                  <StateIcon state={state} />
                  <div className="min-w-0">
                    <div className="font-medium break-words">
                      {state === "done"
                        ? t("celo.pair.doneOn", { chain })
                        : state === "approved"
                          ? t("celo.pair.approvedOn", { chain })
                          : state === "replaced"
                            ? `${chain}: ${t("tx.status.SUPERSEDED")}`
                            : t("celo.pair.waitingOn", { chain })}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {state === "failed" && <span className="mr-2">{t("tx.status.FAILED")}</span>}
                      {state === "executing" && <span className="mr-2">{t("tx.executing")}</span>}
                      {state !== "done" &&
                        state !== "replaced" &&
                        s.signatures !== null &&
                        s.threshold !== null &&
                        t("tx.signatures", { count: s.signatures, total: s.threshold })}
                    </div>
                  </div>
                </div>
                {action === "approve" && links && transactionUrlOf(links, s.transactionId) && (
                  <Button
                    nativeButton={false}
                    size="sm"
                    render={<a href={transactionUrlOf(links, s.transactionId)!} />}
                    data-pair-action
                    data-testid={`pair-approve-${s.chainId}`}
                  >
                    <Fingerprint />
                    {t("celo.pair.approveOn", { chain })}
                  </Button>
                )}
                {action === "approve" && !links && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setSigning(s.transactionId)}
                    data-pair-action
                    data-testid={`pair-approve-${s.chainId}`}
                  >
                    <Fingerprint />
                    {t("celo.pair.approveOn", { chain })}
                  </Button>
                )}
                {action === "approve_server_key" && own?.serverKeyAction}
                {action === "approve_link" && (
                    // A server-held key signs from that network's own card.
                    <Link
                      href={`/accounts/safes/${s.safeId}#pending`}
                      className={buttonVariants({ size: "sm", variant: "outline" })}
                      data-pair-action
                    >
                      <ArrowRight />
                      {t("celo.pair.approveOn", { chain })}
                    </Link>
                )}
                {action === "retry" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onRetry(s)}
                    disabled={retrying}
                    aria-label={`${t("tx.retry")} (${chain})`}
                    data-pair-action
                  >
                    {retrying ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                    {t("tx.retry")}
                  </Button>
                )}
              </div>
              {error && (
                <Alert variant="destructive">
                  <AlertDescription className="break-words">{error}</AlertDescription>
                </Alert>
              )}
            </li>
          );
        })}
      </ul>
      {hostLinks && links && <SigningHostNote links={links} kind="sign" />}
      {current && actions && (
        <LazySignTxDialog
          open
          transactionId={current.transactionId}
          shown={
            ownSide?.transactionId === current.transactionId
              ? ownSide.shown
              : { transactionId: current.transactionId, safeTxHash: current.safeTxHash }
          }
          prepare={actions.prepare}
          submit={actions.submit}
          labels={names}
          threshold={current.threshold}
          onFinished={(outcome) => {
            setSigning(null);
            if (outcome.kind === "closed") return;
            focusNext.current = true;
            if (outcome.kind === "error") fail(current.transactionId, outcome.error);
            else record(current.transactionId, { signed: true, executed: outcome.executed });
            router.refresh();
          }}
        />
      )}
      {stepUp.dialog}
    </div>
  );
}

function StateIcon({ state }: { state: SideState }) {
  const cls = "mt-0.5 size-4 shrink-0";
  switch (state) {
    case "done":
      return <CheckCircle2 className={`${cls} text-success`} aria-hidden="true" />;
    case "approved":
      return <Check className={`${cls} text-success`} aria-hidden="true" />;
    case "executing":
      return <Loader2 className={`${cls} animate-spin`} aria-hidden="true" />;
    case "failed":
      return <AlertTriangle className={`${cls} text-destructive`} aria-hidden="true" />;
    case "replaced":
      return <Ban className={`${cls} text-muted-foreground`} aria-hidden="true" />;
    default:
      return <Circle className={`${cls} text-muted-foreground`} aria-hidden="true" />;
  }
}

// What is left to do, or what happened per network, after a proposal or an
// action on both sides. Hosted by SignTxHost, which outlives the cards and
// rows that the refresh removes.
export type PairReport = {
  sides?: PairSignSide[];
  signer: PairSigner;
  autoOpen?: string;
  failures?: PairSideError[]; // reject: sides that could not be rejected
  withdrawn?: WithdrawSide[];
  mirrored?: boolean;
};

export function PairDialog({
  report,
  names,
  onClose,
}: {
  report: PairReport;
  names: Record<string, string>;
  onClose: () => void;
}) {
  const t = useTranslations("fund.safes");
  const tRoot = useTranslations();
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("celo.pair.badge")}</DialogTitle>
          <DialogDescription>
            {report.withdrawn ? t("celo.pair.withdrawBoth") : t("celo.pair.step")}
          </DialogDescription>
        </DialogHeader>
        {report.sides && report.sides.length > 0 && (
          <PairSign
            sides={report.sides}
            signer={report.signer}
            names={names}
            hasPasskey={false}
            canAct
            autoOpen={report.autoOpen}
            intro={false}
          />
        )}
        {report.failures?.map((f) => (
          <Alert key={f.transactionId} variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertDescription className="break-words">
              {t("celo.pair.notDoneOn", { chain: chainLabel(f.chainId), error: f.error })}
            </AlertDescription>
          </Alert>
        ))}
        {report.withdrawn && (
          <ul className="space-y-2">
            {report.withdrawn.map((w) => {
              const chain = chainLabel(w.chainId);
              return (
                <li key={w.transactionId} className="flex items-start gap-2 text-sm">
                  {w.withdrawn ? (
                    <Undo2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  )}
                  <span className="min-w-0 break-words">
                    {w.withdrawn ? t("celo.pair.withdrawnOn", { chain }) : t("celo.pair.doneOn", { chain })}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {report.mirrored && (
          <Alert variant="warning">
            <AlertDescription>{t("tx.withdrawMirrored")}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {tRoot("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Match Celo to Gnosis": who is added and removed, and the approvals needed. */
export function MatchChanges({
  summary,
  names,
}: {
  summary: SafeTxSummary | null;
  names: Record<string, string>;
}) {
  const t = useTranslations("fund.safes");
  const format = useFormatter();
  if (summary?.kind !== "MATCH_OWNERS") return null;
  const list = (entries: { address: string; label: string | null }[]) =>
    format.list(
      entries.map((e) => names[e.address.toLowerCase()] ?? e.label ?? shortAddress(e.address)),
    );
  return (
    <ul className="text-xs break-words text-muted-foreground">
      {summary.added.length > 0 && <li>{t("celo.tx.added", { names: list(summary.added) })}</li>}
      {summary.removed.length > 0 && <li>{t("celo.tx.removed", { names: list(summary.removed) })}</li>}
      {summary.previousThreshold !== summary.threshold && (
        <li>
          {t("tx.summary.changeThresholdFromTo", {
            from: summary.previousThreshold,
            to: summary.threshold,
          })}
        </li>
      )}
    </ul>
  );
}
