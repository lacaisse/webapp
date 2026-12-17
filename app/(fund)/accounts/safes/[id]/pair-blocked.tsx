// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { PairImpossibleReason } from "@/services/safe/types";

// A signer change on an account active on Gnosis and Celo that cannot go on
// both networks now: why, what helps (match first, try later), and the
// choice to make it on Gnosis only, with what that leaves on Celo. The server
// checks again that the pair is impossible before it accepts the choice.
export function PairBlockedNotice({
  reason,
  pending,
  onGnosisOnly,
}: {
  reason: PairImpossibleReason;
  pending: boolean;
  onGnosisOnly: () => void;
}) {
  const t = useTranslations("fund.safes.celo.gnosisOnly");
  return (
    <Alert variant="warning" data-testid={`pair-blocked-${reason}`}>
      <AlertTriangle className="size-4" />
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{t(`reason.${reason}`)}</p>
        <p>{t(`help.${reason}`)}</p>
        <p className="font-medium text-foreground">{t("consequence")}</p>
        <Button type="button" size="sm" variant="outline" onClick={onGnosisOnly} disabled={pending}>
          {pending && <Loader2 className="size-4 animate-spin" />}
          {t("action")}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
