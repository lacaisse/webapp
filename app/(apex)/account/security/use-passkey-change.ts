// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { useStepUp } from "@/components/reauth-dialog";
import { REAUTH_REQUIRED } from "@/services/auth/step-up-types";

type ClientResult = {
  error?: { code?: string; message?: string; status?: number } | null;
} | null | undefined;

// Adding or deleting a login passkey goes through Better Auth's endpoints,
// which ask for a confirmed email and a recent re-authentication (codes from
// services/auth/auth-guards.ts, a server module). On the latter this opens
// the step-up dialog and runs the change once more.
export function usePasskeyChange(hasPasskey: boolean) {
  const t = useTranslations("auth");
  const stepUp = useStepUp(hasPasskey);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [needsEmail, setNeedsEmail] = useState(false);

  const attempt = (
    change: () => Promise<ClientResult>,
    onDone: () => void,
    retried: boolean,
  ) => {
    setError(null);
    setNeedsEmail(false);
    startTransition(async () => {
      const failed = (await change())?.error;
      if (!failed) return onDone();
      if (failed.code === "EMAIL_NOT_VERIFIED") return setNeedsEmail(true);
      if (failed.code === "STEP_UP_REQUIRED") {
        if (retried) return setError(t("security.errors.stepUpRequired"));
        stepUp.check({ error: "", code: REAUTH_REQUIRED }, () => attempt(change, onDone, true));
        return;
      }
      if (failed.status === 429) return setError(t("security.errors.rateLimited"));
      setError(failed.message ?? t("errors.passkeyVerifyFailed"));
    });
  };

  const reset = () => {
    setError(null);
    setNeedsEmail(false);
  };

  return {
    run: (change: () => Promise<ClientResult>, onDone: () => void) => attempt(change, onDone, false),
    pending: pending || stepUp.pending,
    error,
    needsEmail,
    reset,
    dialog: stepUp.dialog,
  };
}
