// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, Clock, Loader2, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { matchOwnersAction } from "@/services/safe/admin-actions";
import { CELO_CHAIN_ID } from "@/services/safe/config";

import { useProposeAndSign, type ProposalOutcome } from "../passkey-hooks";
import { ProposalResult } from "./proposal-result";

// The signers of an account differ between Gnosis and Celo. Shown on both
// sides; Gnosis is the reference. An open change explains the difference,
// else "Match Celo to Gnosis" proposes one on the Celo Safe.
export function DriftWarning({
  primarySafeId,
  celoSafeId,
  onCelo,
  explained,
  gnosisOnlyOpen = false,
  hasPasskey,
  me,
}: {
  primarySafeId: string;
  celoSafeId: string;
  onCelo: boolean;
  explained: boolean;
  // An open "Gnosis only" change: it will not reach Celo; match once it is done.
  gnosisOnlyOpen?: boolean;
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
}) {
  const t = useTranslations("fund.safes.celo");
  const tRoot = useTranslations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Only kept when something is left to say (the proposer did not sign).
  const [unsigned, setUnsigned] = useState<ProposalOutcome | null>(null);
  const stepUp = useStepUp(hasPasskey);
  // The proposal lives on the Celo Safe, so does its signature.
  const { finish } = useProposeAndSign(celoSafeId, me);

  const onConfirm = () => {
    setError(null);
    startTransition(async () => {
      const res = await matchOwnersAction({ safeId: primarySafeId });
      if (stepUp.check(res, onConfirm)) return;
      router.refresh();
      if ("error" in res) {
        setError(res.error);
        return;
      }
      const outcome = await finish(res);
      router.refresh();
      if (outcome.unsigned) setUnsigned(outcome);
      else setOpen(false);
    });
  };

  const onOpenChange = (next: boolean) => {
    if (pending || stepUp.pending) return;
    setOpen(next);
    if (!next) {
      setError(null);
      setUnsigned(null);
    }
  };

  const celoLink = !onCelo && (
    <Link href={`/accounts/safes/${celoSafeId}`} className={buttonVariants({ size: "sm", variant: "outline" })}>
      {t("action.openOnCelo")}
    </Link>
  );

  return (
    <Alert variant="warning" data-testid="drift-warning">
      <AlertTriangle className="size-4" />
      <AlertTitle>{t("drift.title")}</AlertTitle>
      <AlertDescription className="space-y-2">
        {/* An open change explains the difference: no "match" to ask for. */}
        {!explained && !gnosisOnlyOpen && <p>{t("drift.body")}</p>}
        {!explained && gnosisOnlyOpen && (
          <p className="flex items-start gap-1.5" role="status">
            <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("drift.gnosisOnlyOpen")}</span>
          </p>
        )}
        {explained && (
          <p className="flex items-start gap-1.5" role="status">
            <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("drift.waiting")}</span>
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {!explained && !gnosisOnlyOpen && (
            <Button type="button" size="sm" onClick={() => setOpen(true)}>
              <Users />
              {t("drift.match")}
            </Button>
          )}
          {celoLink}
        </div>
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t("drift.match")}</DialogTitle>
              <DialogDescription>{t("drift.matchConfirm")}</DialogDescription>
            </DialogHeader>
            {unsigned && (
              <ProposalResult
                chainId={CELO_CHAIN_ID}
                executed={false}
                txHash={null}
                threshold={0}
                unsigned
                error={unsigned.error}
              />
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription className="break-words">{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>
                {unsigned ? tRoot("common.close") : tRoot("common.cancel")}
              </Button>
              {!unsigned && (
                <Button type="button" onClick={onConfirm} disabled={pending || stepUp.pending}>
                  {pending ? <Loader2 className="size-4 animate-spin" /> : <Users className="size-4" />}
                  {t("drift.match")}
                </Button>
              )}
            </DialogFooter>
            {stepUp.dialog}
          </DialogContent>
        </Dialog>
      </AlertDescription>
    </Alert>
  );
}
