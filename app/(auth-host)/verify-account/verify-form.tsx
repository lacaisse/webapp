// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition, type FormEvent } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { verifyAccountAction } from "@/services/auth/verify-account-actions";
import { resendVerificationByEmailAction } from "../actions";

export function VerifyAccountForm({
  token,
  callbackURL,
}: {
  token: string;
  callbackURL?: string;
}) {
  const t = useTranslations("auth.confirm");
  const tErr = useTranslations("auth.security.errors");
  const [error, setError] = useState<string | null>(token ? null : tErr("verifyInvalid"));
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const confirm = () =>
    startTransition(async () => {
      const result = await verifyAccountAction({ token, callbackURL });
      if ("error" in result) {
        setError(result.error);
        return;
      }
      window.location.assign(result.redirectTo);
    });

  const resend = (e: FormEvent) => {
    e.preventDefault();
    setSent(null);
    setResendError(null);
    startTransition(async () => {
      const result = await resendVerificationByEmailAction({ email }, callbackURL);
      if ("error" in result) setResendError(result.error);
      else setSent(result.message ?? null);
    });
  };

  if (!error) {
    return (
      <Button type="button" className="w-full" onClick={confirm} disabled={pending}>
        {pending ? t("verifying") : t("verifyButton")}
      </Button>
    );
  }

  return (
    <div className="space-y-4">
      <Alert variant="destructive">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
      <form onSubmit={resend} className="space-y-3">
        <p className="text-sm text-muted-foreground">{t("resendIntro")}</p>
        <div className="space-y-2">
          <Label htmlFor="resend-email">{t("resendEmail")}</Label>
          <Input
            id="resend-email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        {resendError && (
          <Alert variant="destructive">
            <AlertDescription>{resendError}</AlertDescription>
          </Alert>
        )}
        {sent && (
          <Alert>
            <AlertDescription>{sent}</AlertDescription>
          </Alert>
        )}
        <Button type="submit" variant="outline" className="w-full" disabled={pending}>
          {pending ? t("resending") : t("resendButton")}
        </Button>
      </form>
    </div>
  );
}
