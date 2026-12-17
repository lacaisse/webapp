// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Globe,
  Fingerprint,
  KeyRound,
  Loader2,
  RotateCcw,
  Smartphone,
  type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition, type ReactNode } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import { chainName } from "@/components/safe-signing/amounts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  deploySigningPasskeyAction,
  finishSigningPasskeyRegistrationAction,
  replacementQuorumRisksAction,
  startSigningPasskeyRegistrationAction,
} from "@/services/safe/passkey-actions";
import {
  ceremonyErrorMessage,
  createSigningPasskey,
  isCeremonyCancelled,
} from "@/services/safe/passkey-client";
import type { QuorumRisk } from "@/services/safe/passkey-signers";

import { canReplaceKey } from "./owner-forms";
import { SafeAddress } from "./safe-address";
import { followSigningMoved, useSigningLinks } from "./signing-host";

export type RegisteredPasskey = {
  address: string;
  deployed: boolean;
  backupEligible: boolean;
  backupState: boolean;
  deployError: string | null;
};

// The registration ceremony for a member's Safe signing passkey of this
// fund (services/safe/passkey-actions.ts). `replace` registers a successor
// for a lost device. Step-up gated: the start action asks for a fresh
// re-authentication first.
export function SigningPasskeyDialog({
  open,
  onOpenChange,
  replace: replaceProp,
  hasPasskey,
  onRegistered,
  trigger,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  replace: boolean;
  hasPasskey: boolean; // login passkey → the re-auth dialog offers it
  onRegistered?: (passkey: RegisteredPasskey) => void;
  trigger?: ReactNode;
}) {
  const t = useTranslations("fund.safes.passkey");
  const tRoot = useTranslations();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [deploying, startDeploy] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RegisteredPasskey | null>(null);
  // The page refreshes once a first key is registered and then passes
  // `replace`; the result keeps describing what was just done.
  const [doneAsReplace, setDoneAsReplace] = useState(false);
  const replace = result ? doneAsReplace : replaceProp;
  const stepUp = useStepUp(hasPasskey);
  const links = useSigningLinks();
  // Replacing: the Safes that would be short of working keys, and the
  // confirmation that goes with them. Null while they are being read.
  const [risks, setRisks] = useState<QuorumRisk[] | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (!open || !replace) return;
    let stale = false;
    // A failed read shows no warning here; the start action still refuses
    // and sends the Safes.
    replacementQuorumRisksAction()
      .then((res) => !stale && setRisks("error" in res ? [] : res.risks))
      .catch(() => !stale && setRisks([]));
    return () => {
      stale = true;
    };
  }, [open, replace]);

  function reset() {
    setError(null);
    setResult(null);
    setRisks(null);
    setConfirmed(false);
  }

  const onRegister = () => {
    setError(null);
    startTransition(async () => {
      const start = await startSigningPasskeyRegistrationAction({
        replace,
        acknowledgeQuorum: Boolean(replace && risks?.length && confirmed),
      });
      // A page opened before the signing host was switched on.
      if (followSigningMoved(start, links)) return;
      if (stepUp.check(start, onRegister)) return;
      if ("code" in start && start.code === "replace_below_quorum") {
        setRisks(start.risks);
        setConfirmed(false);
        return;
      }
      if ("error" in start) {
        setError(start.error);
        return;
      }
      let response;
      try {
        response = await createSigningPasskey(start.options);
      } catch (e) {
        if (!isCeremonyCancelled(e)) setError(ceremonyErrorMessage(e, t("ceremonyFailed")));
        return;
      }
      const finish = await finishSigningPasskeyRegistrationAction({
        challengeId: start.challengeId,
        response,
      });
      if (followSigningMoved(finish, links)) return;
      if ("error" in finish) {
        setError(finish.error);
        return;
      }
      const registered: RegisteredPasskey = {
        address: finish.address,
        deployed: finish.deployed,
        backupEligible: finish.backupEligible,
        backupState: finish.backupState,
        deployError: finish.deployError,
      };
      setDoneAsReplace(replace);
      setResult(registered);
      onRegistered?.(registered);
      router.refresh();
    });
  };

  const onRetryDeploy = () => {
    setError(null);
    startDeploy(async () => {
      const res = await deploySigningPasskeyAction();
      if (stepUp.check(res, onRetryDeploy)) return;
      if ("error" in res) {
        setError(res.error);
        return;
      }
      setResult((r) => (r ? { ...r, deployed: true, deployError: null } : r));
      router.refresh();
    });
  };

  const busy = pending || deploying || stepUp.pending;
  // Every way out forgets the last attempt, the confirmation included.
  const close = () => {
    onOpenChange(false);
    reset();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) onOpenChange(true);
        else close();
      }}
    >
      {trigger && <DialogTrigger render={<>{trigger}</>} />}
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Fingerprint className="size-4" />
            {replace ? t("replaceTitle") : t("registerTitle")}
          </DialogTitle>
          <DialogDescription>
            {replace ? t("replaceDescription") : t("registerDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {result ? (
            <>
              <Alert>
                <CheckCircle2 className="size-4" />
                <AlertTitle>{t("registeredTitle")}</AlertTitle>
                <AlertDescription className="space-y-1">
                  <p>{t("registeredBody")}</p>
                  <SafeAddress address={result.address} full className="max-w-full" />
                </AlertDescription>
              </Alert>
              {result.backupState ? (
                <p className="text-xs text-muted-foreground">{t("backedUpHint")}</p>
              ) : (
                <Alert variant="warning">
                  <AlertTriangle className="size-4" />
                  <AlertDescription>{t("deviceOnlyHint")}</AlertDescription>
                </Alert>
              )}
              {!result.deployed && (
                <Alert variant="destructive">
                  <AlertTriangle className="size-4" />
                  <AlertTitle>{t("deployFailedTitle")}</AlertTitle>
                  <AlertDescription className="space-y-2">
                    {result.deployError && <p className="break-words font-mono text-xs">{result.deployError}</p>}
                    <Button type="button" size="sm" variant="outline" onClick={onRetryDeploy} disabled={busy}>
                      {deploying ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                      {t("retryDeploy")}
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
            </>
          ) : (
            <ul className="space-y-3 text-sm text-muted-foreground">
              <ExplainPoint icon={Smartphone}>{t("explainOwnKey")}</ExplainPoint>
              <ExplainPoint icon={KeyRound}>{t("explainPerFund")}</ExplainPoint>
              <ExplainPoint icon={Cloud}>{t("explainBackup")}</ExplainPoint>
              <ExplainPoint icon={Globe}>{t("explainWebsite")}</ExplainPoint>
              {replace && <ExplainPoint icon={RotateCcw}>{t("explainReplace")}</ExplainPoint>}
            </ul>
          )}
          {!result && replace && risks && risks.length > 0 && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t("quorumTitle")}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{t("quorumBody")}</p>
                <ul className="list-disc pl-4">
                  {risks.map((r) => (
                    <li key={r.safeId} className="break-words">
                      {t("quorumSafe", {
                        // A Celo account has its Gnosis Safe's name: name the network.
                        name: r.chainId !== undefined && risks.some((x) => x.chainId !== r.chainId) ? `${r.name} (${chainName(r.chainId)})` : r.name,
                        usable: r.usableAfter,
                        threshold: r.threshold,
                      })}
                    </li>
                  ))}
                </ul>
                <p>{t("quorumConsequence")}</p>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="replace-quorum-confirm"
                    checked={confirmed}
                    onCheckedChange={(c) => setConfirmed(c === true)}
                    disabled={busy}
                    className="mt-0.5"
                  />
                  <Label htmlFor="replace-quorum-confirm" className="leading-snug">
                    {t("quorumConfirm")}
                  </Label>
                </div>
              </AlertDescription>
            </Alert>
          )}
          {!result && replace && risks === null && (
            <p className="text-xs text-muted-foreground">{t("quorumLoading")}</p>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          {result ? (
            <Button type="button" onClick={close} disabled={busy}>
              {tRoot("common.close")}
            </Button>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={close} disabled={busy}>
                {tRoot("common.cancel")}
              </Button>
              <Button
                type="button"
                onClick={onRegister}
                disabled={busy || (replace && !canReplaceKey(risks, confirmed))}
              >
                {pending ? <Loader2 className="size-4 animate-spin" /> : <Fingerprint className="size-4" />}
                {pending ? t("waiting") : replace ? t("replaceConfirm") : t("registerConfirm")}
              </Button>
            </>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}

/** A button that opens the registration dialog. */
export function RegisterSigningPasskeyButton({
  replace,
  hasPasskey,
  onRegistered,
  size = "sm",
  variant = "default",
  label,
  newTab = false,
  onOpened,
}: {
  replace: boolean;
  hasPasskey: boolean;
  onRegistered?: (passkey: RegisteredPasskey) => void;
  size?: "xs" | "sm" | "default";
  variant?: "default" | "outline" | "ghost";
  label?: string;
  // Signing host on: open its key page in a new tab instead of leaving this
  // one (a form being filled in); `onOpened` runs when the link is used.
  newTab?: boolean;
  onOpened?: () => void;
}) {
  const t = useTranslations("fund.safes.passkey");
  const [open, setOpen] = useState(false);
  const links = useSigningLinks();
  // Signing host on: the key is registered or replaced there.
  if (links) {
    return (
      <Button
        nativeButton={false}
        size={size}
        variant={variant}
        render={
          <a
            href={links.keyUrl}
            data-testid="key-on-host"
            {...(newTab ? { target: "_blank", rel: "noopener" } : {})}
            onClick={onOpened}
          />
        }
      >
        <Fingerprint className="size-4" />
        {label ?? (replace ? t("replaceTrigger") : t("registerTrigger"))}
      </Button>
    );
  }
  return (
    <>
      <Button type="button" size={size} variant={variant} onClick={() => setOpen(true)}>
        <Fingerprint className="size-4" />
        {label ?? (replace ? t("replaceTrigger") : t("registerTrigger"))}
      </Button>
      <SigningPasskeyDialog
        open={open}
        onOpenChange={setOpen}
        replace={replace}
        hasPasskey={hasPasskey}
        onRegistered={onRegistered}
      />
    </>
  );
}

// One explanation point of the dialog: a small icon that says what the line
// is about (the device holding the key, a dedicated key, cloud sync…) next
// to the text.
function ExplainPoint({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
        <Icon className="size-3.5" aria-hidden="true" />
      </span>
      <span>{children}</span>
    </li>
  );
}
