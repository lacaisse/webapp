// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Fingerprint } from "lucide-react";
import { useTranslations } from "next-intl";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { passkey } from "@/services/auth/client";
import { ConfirmEmailFirst } from "./(apex)/account/security/confirm-email-first";
import { usePasskeyChange } from "./(apex)/account/security/use-passkey-change";

// Shown once, right after sign-up, when the apex picker is reached with
// `?welcome=passkey` and the user has no passkeys yet (both checked
// server-side before this renders). Auto-opens and offers a one-tap passkey
// registration. Dismissing — or finishing — strips the query param so a
// refresh doesn't reopen it. An account whose email is not confirmed yet is
// told to do that first: the server takes no passkey before it.
export function PasskeySuggestion({ emailVerified }: { emailVerified: boolean }) {
  const t = useTranslations("account.suggestPasskey");
  const tPasskeys = useTranslations("account.passkeys");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [open, setOpen] = useState(true);
  const change = usePasskeyChange(false);
  const { pending, error } = change;

  const clearParam = () => {
    const params = new URLSearchParams(searchParams);
    params.delete("welcome");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  };

  const dismiss = () => {
    setOpen(false);
    clearParam();
  };

  const onAccept = () =>
    change.run(
      () => passkey.addPasskey(),
      () => {
        setOpen(false);
        clearParam();
        router.refresh();
      },
    );

  const waitForEmail = !emailVerified || change.needsEmail;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {waitForEmail && <ConfirmEmailFirst />}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={dismiss} disabled={pending}>
            {waitForEmail ? tPasskeys("confirmEmailLater") : t("dismiss")}
          </Button>
          {!waitForEmail && (
            <Button onClick={onAccept} disabled={pending}>
              <Fingerprint className="size-4" />
              {pending ? t("accepting") : t("accept")}
            </Button>
          )}
        </DialogFooter>
        {change.dialog}
      </DialogContent>
    </Dialog>
  );
}
