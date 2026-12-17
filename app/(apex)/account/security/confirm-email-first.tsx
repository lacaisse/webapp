// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { MailWarning } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { resendVerificationEmailAction } from "@/services/auth/verification-actions";
import { resendMemberVerificationAction } from "@/services/member/auth-actions";

// Login passkeys need a confirmed email address. This says so and sends the
// confirmation link again: the member one on a fund's member account page.
export function ConfirmEmailFirst({ member = false }: { member?: boolean }) {
  const t = useTranslations("account.passkeys");
  const [pending, startTransition] = useTransition();
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resend = () =>
    startTransition(async () => {
      setError(null);
      const result = member
        ? await resendMemberVerificationAction()
        : await resendVerificationEmailAction();
      if ("error" in result) setError(result.error);
      else setSent(true);
    });

  return (
    <Alert variant="warning">
      <MailWarning className="size-4" />
      <AlertTitle>{t("confirmEmailTitle")}</AlertTitle>
      <AlertDescription>
        <p>{t("confirmEmailDescription")}</p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Button type="button" size="sm" variant="outline" onClick={resend} disabled={pending || sent}>
            {pending ? t("confirmEmailResending") : t("confirmEmailResend")}
          </Button>
          {sent && <span className="text-sm">{t("confirmEmailSent")}</span>}
          {error && <span className="text-sm">{error}</span>}
        </div>
      </AlertDescription>
    </Alert>
  );
}
