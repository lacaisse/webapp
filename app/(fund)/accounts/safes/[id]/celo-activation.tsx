// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  ArrowRight,
  Ban,
  CheckCircle2,
  Circle,
  Clock,
  Fingerprint,
  Fuel,
  Loader2,
  PenLine,
  RefreshCw,
  RotateCcw,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { unstable_rethrow, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition, type ReactNode } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import type { ShownTx } from "@/components/safe-signing/decide";
import { LazySignTxDialog } from "@/components/safe-signing/lazy";
import type { SignTxOutcome } from "@/components/safe-signing/sign-tx-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  approveActivationAction,
  approveActivationWithServerKeyAction,
  cancelActivationAction,
  prepareActivationSigningAction,
  retryActivationAction,
  setPasskeyLostAction,
  startActivationAction,
} from "@/services/safe/activation-actions";
import type { ActivationPhase, ActivationView } from "@/services/safe/activation-rule";

import {
  followSigningMoved,
  SigningHostNote,
  type SigningLinks,
  transactionUrlOf,
  useSigningLinks,
} from "../signing-host";
import { FounderList, TodayList } from "./celo-activation-signers";

// The panel that activates a Gnosis Safe on Celo at the same address. The
// server decides everything (`view`, from getActivationView): this shows the
// phase, offers what the viewer can do now, and refreshes after each action —
// an action can succeed and the deployment still fail, which only the next
// view says.

type PasskeySign = Extract<NonNullable<ActivationView["sign"]>, { mode: "passkey" }>;

// The passkey approval goes through the shared signing dialog: it decodes the
// owner update, recomputes the hash on Celo, runs the MATCH_OWNERS check
// against the summary this panel shows, and signs only the hash it computed.
function shownOf(sign: PasskeySign): ShownTx {
  return {
    transactionId: sign.transactionId,
    raw: sign.raw,
    safeTxHash: sign.safeTxHash,
    kind: "MATCH_OWNERS",
    summary: sign.summary,
  };
}

/**
 * The signing dialog's two calls for an activation approval. A page opened
 * before the signing host was switched on gets `signing_moved` from either
 * call: the browser goes to the signing page it names.
 */
export function activationSigningCalls(safeId: string, passkeyId: string, links: SigningLinks | null) {
  return {
    prepare: async () => {
      const res = await prepareActivationSigningAction({ safeId, passkeyId });
      followSigningMoved(res, links);
      return res;
    },
    submit: async ({ response }: { response: Parameters<typeof approveActivationAction>[0]["response"] }) => {
      const res = await approveActivationAction({ safeId, passkeyId, response });
      followSigningMoved(res, links);
      // The deployment, if any, shows in the next view.
      return "error" in res ? res : { ok: true as const, executed: false, txHash: null };
    },
  };
}

const PHASES: Record<ActivationPhase, { key: string; icon: LucideIcon; tone: string }> = {
  ready: { key: "ready", icon: Circle, tone: "text-muted-foreground" },
  collecting: { key: "collecting", icon: Clock, tone: "text-info" },
  stale: { key: "stale", icon: RefreshCw, tone: "text-warning" },
  blocked: { key: "blocked", icon: Ban, tone: "text-destructive" },
  deploying: { key: "deploying", icon: Loader2, tone: "text-info animate-spin motion-reduce:animate-none" },
  failed: { key: "failed", icon: XCircle, tone: "text-destructive" },
  no_gas: { key: "noGas", icon: Fuel, tone: "text-warning" },
  active: { key: "active", icon: CheckCircle2, tone: "text-success" },
};

const BLOCK_KEYS: Record<NonNullable<ActivationView["blockReason"]>, string> = {
  founders: "founders",
  founding_unknown: "foundingUnknown",
  owners_missing: "ownersMissing",
  config: "config",
  owner_change_open: "ownerChangeOpen",
  limit: "limit",
  taken: "taken",
  unconfirmed: "unconfirmed",
  address_differs: "addressDiffers",
};

// Error codes whose text only repeats what the phase already says.
const SAID_BY_PHASE: Partial<Record<ActivationPhase, string>> = {
  stale: "activation_stale",
  no_gas: "relayer_no_gas",
};

const POLL_FAST_MS = 4_000;
const POLL_SLOW_MS = 15_000;
const POLL_SLOW_AFTER_MS = 60_000;

// While the account is being created, reload the view: only when the page is
// visible, less often after a minute.
function useRefreshWhile(active: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      const delay = Date.now() - startedAt < POLL_SLOW_AFTER_MS ? POLL_FAST_MS : POLL_SLOW_MS;
      timer = setTimeout(() => {
        router.refresh();
        schedule();
      }, delay);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") router.refresh();
      schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, router]);
}

type ActionName = "start" | "approve" | "retry" | "startAgain" | "cancel" | "lost" | "found";
type ActionResult = { ok: true } | { error: string; code?: string };

const BUTTON_CLASS = "h-auto min-h-9 w-full py-1.5 whitespace-normal sm:w-auto";

export function CeloActivation({ view, hasPasskey }: { view: ActivationView; hasPasskey: boolean }) {
  const t = useTranslations("fund.safes.celo");
  const tErrors = useTranslations("fund.safes.errors");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const stepUp = useStepUp(hasPasskey);
  const [pending, startTransition] = useTransition();
  const [running, setRunning] = useState<ActionName | null>(null);
  const [sendingLast, setSendingLast] = useState(false); // this action may create the account
  const [actionError, setActionError] = useState<string | null>(null);
  const [failedPasskeyId, setFailedPasskeyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"cancel" | "startAgain" | null>(null);
  const [signing, setSigning] = useState<PasskeySign | null>(null); // the dialog is open
  // While the signing host is on, a passkey approval is signed there
  // (/t/<activation transaction>), never here.
  const links = useSigningLinks();

  const { phase, safeId, oneClick, sign } = view;
  const busy = pending || stepUp.pending;

  useRefreshWhile(phase === "deploying");

  function run(name: ActionName, work: () => Promise<void>) {
    setActionError(null);
    setRunning(name);
    setSendingLast(false);
    startTransition(async () => {
      try {
        await work();
      } catch (e) {
        unstable_rethrow(e);
        setActionError(tErrors("unknown"));
      }
      // Errors too: an approval may be stored and only the deployment failed.
      startTransition(() => router.refresh());
    });
  }

  function report(res: ActionResult) {
    if ("error" in res) setActionError(res.error);
  }

  // Actions behind the step-up: ask for it, then run the same one again.
  function withStepUp(
    name: ActionName,
    action: () => Promise<ActionResult>,
    mayDeploy: boolean,
  ) {
    run(name, async () => {
      setSendingLast(mayDeploy);
      const res = await action();
      setSendingLast(false);
      if (stepUp.check(res, () => withStepUp(name, action, mayDeploy))) return;
      report(res);
    });
  }

  const lastApproval = view.approvals + 1 >= view.foundingThreshold;
  const start = () => startActivationAction({ safeId });

  function approve() {
    if (!sign) return;
    if (sign.mode === "server_key") {
      withStepUp("approve", () => approveActivationWithServerKeyAction({ safeId }), lastApproval);
      return;
    }
    setActionError(null);
    setSigning(sign);
  }

  function signed(outcome: SignTxOutcome) {
    const was = signing;
    setSigning(null);
    // An old key that did not sign may be lost: offer to say so.
    if (was?.replaced && outcome.kind !== "signed") setFailedPasskeyId(was.passkeyId);
    if (outcome.kind === "error") setActionError(outcome.error);
    // Errors too: an approval may be stored and only the deployment failed.
    startTransition(() => router.refresh());
  }

  // lowercased address → the name the panel shows, for the dialog's owner calls
  // (names only: a label that is just the address is left to the dialog)
  const labels = Object.fromEntries(
    [...view.founders, ...view.today]
      .filter((o) => !o.label.toLowerCase().startsWith("0x"))
      .map((o) => [o.address.toLowerCase(), o.label] as const),
  );

  function setLost(lost: boolean) {
    if (sign?.mode !== "passkey") return;
    run(lost ? "lost" : "found", async () => {
      report(await setPasskeyLostAction({ passkeyId: sign.passkeyId, lost }));
      setFailedPasskeyId(null);
    });
  }

  function cancel() {
    run("cancel", async () => report(await cancelActivationAction({ safeId })));
  }

  function startAgain() {
    run("startAgain", async () => {
      const cancelled = await cancelActivationAction({ safeId });
      if ("error" in cancelled) return report(cancelled);
      setSendingLast(oneClick);
      const res = await start();
      setSendingLast(false);
      if (stepUp.check(res, () => withStepUp("startAgain", start, oneClick))) return;
      report(res);
    });
  }

  // Deleting approvals is confirmed first; an attempt without any is not.
  const askOr = (what: "cancel" | "startAgain", now: () => void) => () => {
    if (view.approvals > 0) setConfirming(what);
    else now();
  };

  // The founder the viewer's passkey stands for.
  const me =
    sign?.mode === "passkey"
      ? view.founders.find((f) => f.address.toLowerCase() === sign.handle.address.toLowerCase())
      : undefined;

  const open = phase === "collecting" || phase === "failed" || phase === "no_gas" || phase === "ready";
  const needsApprovals = !oneClick && view.celoSafeId !== null && view.approvals < view.foundingThreshold;
  const canApprove = open && needsApprovals && sign !== null && me?.state !== "lost";
  const hostUrl = sign?.mode === "passkey" ? transactionUrlOf(links, sign.transactionId) : null;

  const actionButton = (
    name: ActionName,
    label: string,
    Icon: LucideIcon,
    onClick: () => void,
    variant: "default" | "outline" | "ghost" = "default",
  ): ReactNode => (
    <Button type="button" size="lg" variant={variant} className={BUTTON_CLASS} onClick={onClick} disabled={busy}>
      {pending && running === name ? (
        <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />
      ) : (
        <Icon aria-hidden />
      )}
      {label}
    </Button>
  );

  let main: ReactNode = null;
  if (phase === "stale") {
    main = actionButton("startAgain", t("action.startAgain"), RotateCcw, askOr("startAgain", startAgain));
  } else if (phase === "ready") {
    main = actionButton(
      "start",
      oneClick ? t("action.activate") : t("action.start"),
      ArrowRight,
      () => withStepUp("start", start, oneClick),
    );
  } else if (open && needsApprovals) {
    if (canApprove && hostUrl && sign?.mode === "passkey") {
      main = (
        <Button
          nativeButton={false}
          size="lg"
          className={BUTTON_CLASS}
          render={<a href={hostUrl} />}
          data-testid="celo-approve-on-host"
        >
          <Fingerprint aria-hidden />
          {sign.replaced ? t("action.tryOldPasskey") : t("action.approve")}
        </Button>
      );
    } else if (canApprove) {
      const passkey = sign?.mode === "passkey";
      main = actionButton(
        "approve",
        passkey && sign.replaced ? t("action.tryOldPasskey") : t("action.approve"),
        passkey ? Fingerprint : PenLine,
        approve,
      );
    }
  } else if (open) {
    main = actionButton("retry", t("action.retry"), RotateCcw, () =>
      withStepUp("retry", () => retryActivationAction({ safeId }), true),
    );
  }

  let lostButton: ReactNode = null;
  if (me?.state === "lost" && phase !== "active" && phase !== "deploying") {
    lostButton = actionButton("found", t("action.foundPasskey"), RotateCcw, () => setLost(false), "outline");
  } else if (
    canApprove &&
    me?.state === "check" &&
    sign?.mode === "passkey" &&
    // After a ceremony that failed here; with the signing host on the ceremony
    // runs there, so an old key gets the offer next to the link.
    (failedPasskeyId === sign.passkeyId || (hostUrl !== null && sign.replaced))
  ) {
    lostButton = actionButton("lost", t("action.lostPasskey"), Ban, () => setLost(true), "outline");
  }

  const cancelButton =
    view.celoSafeId !== null && (open || phase === "stale")
      ? actionButton("cancel", t("action.cancel"), XCircle, askOr("cancel", cancel), "ghost")
      : null;

  // While an action that may create the account runs, the page still holds the
  // old view: say what is happening.
  const shown: ActivationPhase = pending && sendingLast ? "deploying" : phase;
  const status = PHASES[shown];
  const StatusIcon = status.icon;
  const body =
    shown === "blocked" && view.blockReason
      ? t(`block.${BLOCK_KEYS[view.blockReason]}` as never)
      : t(`phase.${status.key}.body` as never);

  let viewError: string | null = null;
  if (view.error && phase !== "active" && !pending && view.error !== SAID_BY_PHASE[phase]) {
    const code = view.error as never;
    viewError = tErrors.has(code) ? tErrors(code) : t("phase.failed.body");
  }
  const errors = [...new Set([actionError, viewError])].filter(
    (e): e is string => e !== null && e !== body,
  );

  const statusBlock = (
    <div role="status" aria-live="polite" aria-atomic="true" className="flex items-start gap-2">
      <StatusIcon className={cn("mt-0.5 size-5 shrink-0", status.tone)} aria-hidden />
      <div className="space-y-0.5">
        <p className="font-medium">{t(`phase.${status.key}.title` as never)}</p>
        <p className="text-muted-foreground">{body}</p>
      </div>
    </div>
  );

  if (phase === "active") {
    return (
      <Card>
        <CardContent className="space-y-3">
          {statusBlock}
          {view.celoSafeId && (
            <Link href={`/accounts/safes/${view.celoSafeId}`} className={buttonVariants({ variant: "outline", size: "lg" })}>
              {t("action.openOnCelo")}
              <ArrowRight aria-hidden />
            </Link>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("panel.title")}</CardTitle>
        <CardDescription>
          {t("panel.intro")} {t("panel.sameAddress")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {statusBlock}

        {shown === "blocked" && view.blockReason === "unconfirmed" && (
          // The confirmation is lc2's dialog, in the address notice of the Gnosis page.
          <Link
            href={`/accounts/safes/${safeId}#address-unproven`}
            className={buttonVariants({ variant: "outline", size: "lg" })}
            data-testid="celo-confirm-gnosis-first"
          >
            {t("action.confirmOnGnosis")}
            <ArrowRight aria-hidden />
          </Link>
        )}

        <Alert role="note" className="border-warning bg-warning/10 *:[svg]:text-warning">
          <AlertTriangle aria-hidden />
          <AlertDescription className="text-pretty text-foreground">{t("panel.doNotSendYet")}</AlertDescription>
        </Alert>

        {errors.map((message) => (
          <Alert key={message} variant="destructive">
            <XCircle aria-hidden />
            <AlertDescription className="break-words">{message}</AlertDescription>
          </Alert>
        ))}

        {oneClick && phase !== "blocked" && phase !== "deploying" && <p>{t("panel.unchanged")}</p>}

        {(main || lostButton || cancelButton) && (
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            {main}
            {lostButton}
            {cancelButton}
          </div>
        )}
        {main && hostUrl && links && <SigningHostNote links={links} kind="sign" />}

        <div className="grid gap-4 border-t pt-4 md:grid-cols-2 md:gap-6">
          {/* With unchanged signers nobody has to approve. */}
          {!oneClick && view.founders.length > 0 && (
            <FounderList founders={view.founders} needed={view.foundingThreshold} />
          )}
          <TodayList today={view.today} threshold={view.threshold} />
        </div>
      </CardContent>

      <Dialog open={confirming !== null} onOpenChange={(next) => !next && setConfirming(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirming === "startAgain" ? t("action.startAgain") : t("action.cancel")}
            </DialogTitle>
            <DialogDescription>
              {confirming === "startAgain" ? t("action.startAgainConfirm") : t("action.cancelConfirm")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirming(null)}>
              {tCommon("back")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const what = confirming;
                setConfirming(null);
                if (what === "startAgain") startAgain();
                else cancel();
              }}
            >
              {confirming === "startAgain" ? t("action.startAgain") : t("action.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {signing && (
        <LazySignTxDialog
          open
          transactionId={signing.transactionId}
          shown={shownOf(signing)}
          threshold={view.foundingThreshold}
          labels={labels}
          {...activationSigningCalls(safeId, signing.passkeyId, links)}
          onFinished={signed}
        />
      )}
      {stepUp.dialog}
    </Card>
  );
}
