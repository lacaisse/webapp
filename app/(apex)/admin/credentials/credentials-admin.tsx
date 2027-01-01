// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";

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
import type { ReencryptStatus } from "@/services/crypto/reencrypt";
import type { AppCredKeyName } from "@/services/crypto/key-roles";
import { reencryptRunAction, reencryptStatusAction } from "@/services/crypto/reencrypt-admin-actions";

type Outcome = "done" | "more" | "failed" | "conflict" | "misconfigured";

const COUNTS = ["onTarget", "remaining", "failed", "skippedSeals"] as const;

export function CredentialsAdmin({
  initial,
  target,
  secondKeySet,
  hasPasskey,
  loadError,
}: {
  /** Null when the counts could not be read. */
  initial: ReencryptStatus | null;
  target: AppCredKeyName;
  secondKeySet: boolean;
  hasPasskey: boolean;
  loadError: string | null;
}) {
  const t = useTranslations("admin.credentials");
  const [status, setStatus] = useState(initial);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState(loadError);
  const [pending, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const run = () =>
    startTransition(async () => {
      setOutcome(null);
      setError(null);
      try {
        const res = await reencryptRunAction();
        if (stepUp.check(res, run)) return;
        if ("ok" in res) {
          setStatus(res.status);
          setOutcome(res.outcome);
          return;
        }
        setError(res.error);
        // Some batches may have been written before the error.
        const now = await reencryptStatusAction();
        setStatus("ok" in now ? now.status : null);
      } catch (e) {
        unstable_rethrow(e);
        setStatus(null);
        setError(t("runError"));
      }
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="space-y-1 text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">{t("target")}</dt>
            <dd className="font-mono">{status?.target ?? target}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-mono text-muted-foreground">APP_CRED_KEY_PREVIOUS</dt>
            <dd>{secondKeySet ? t("set") : t("notSet")}</dd>
          </div>
        </dl>

        {status?.problem ? (
          <Alert variant="destructive">
            <AlertDescription>{t(`problem.${status.problem}`)}</AlertDescription>
          </Alert>
        ) : status ? (
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {COUNTS.map((name) => (
              <div key={name} className="rounded-md border p-3">
                <dt className="text-xs text-muted-foreground">{t(`counts.${name}`)}</dt>
                <dd className="text-2xl font-semibold tabular-nums">{status[name]}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {outcome && (
          <Alert variant={outcome === "done" || outcome === "more" ? "default" : "destructive"}>
            <AlertDescription>{t(`outcome.${outcome}`)}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <Button onClick={run} disabled={pending || stepUp.pending || !status || status.problem !== null}>
          {pending && <Loader2 className="size-4 animate-spin" />}
          {pending ? t("running") : t("run")}
        </Button>
        {stepUp.dialog}
      </CardContent>
    </Card>
  );
}
