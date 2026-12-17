// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { CheckCheck, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { confirmSafeAddressAction, readSafeForConfirmAction } from "@/services/safe/admin-actions";

type Live = { address: string; chainId: number; owners: string[]; threshold: number };

// "I compared this address" on a Safe without a seal: shows the address and
// the owners and threshold read from the chain now, asks for a tick and a
// recent sign-in, then the server seals the address (address-confirm.ts).
export function ConfirmAddressDialog({
  safeId,
  hasPasskey,
  names,
}: {
  safeId: string;
  hasPasskey: boolean;
  names: Record<string, string>;
}) {
  const t = useTranslations("fund.safes.detail.confirmAddress");
  const tRoot = useTranslations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState<Live | null>(null);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const [pending, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const load = () => {
    setError(null);
    setLive(null);
    startLoading(async () => {
      const res = await readSafeForConfirmAction({ safeId });
      if ("error" in res) setError(res.error);
      else setLive(res);
    });
  };

  const onConfirm = () => {
    if (!live) return;
    setError(null);
    startTransition(async () => {
      const res = await confirmSafeAddressAction({ safeId, address: live.address });
      if (stepUp.check(res, onConfirm)) return;
      if ("error" in res) {
        setError(res.error);
        return;
      }
      setOpen(false);
      router.refresh();
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(n) => {
        if (pending) return;
        setOpen(n);
        setChecked(false);
        if (n) load();
      }}
    >
      <DialogTrigger
        render={
          <Button type="button" size="sm" variant="outline" data-testid="confirm-address-open">
            <CheckCheck />
            {t("open")}
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {loading && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" />
            {t("reading")}
          </p>
        )}
        {live && (
          <div className="space-y-3 text-sm">
            <div>
              <div className="text-xs text-muted-foreground">{t("address")}</div>
              <div className="font-mono text-sm break-all" data-testid="confirm-address-value">
                {live.address}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">
                {t("ownersOnChain", { threshold: live.threshold, count: live.owners.length })}
              </div>
              <ul className="mt-1 space-y-1">
                {live.owners.map((o) => (
                  <li key={o} className="text-xs">
                    <span className="font-mono break-all">{o}</span>
                    {names[o.toLowerCase()] && (
                      <span className="block text-muted-foreground italic">{names[o.toLowerCase()]}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex items-start gap-2">
              <Checkbox
                id="confirm-address-check"
                checked={checked}
                onCheckedChange={(c) => setChecked(c === true)}
                className="mt-0.5"
              />
              <Label htmlFor="confirm-address-check" className="text-sm font-normal">
                {t("check")}
              </Label>
            </div>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
            {tRoot("common.cancel")}
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            disabled={!live || !checked || pending || stepUp.pending}
            data-testid="confirm-address-submit"
          >
            {pending ? <Loader2 className="size-4 animate-spin" /> : <CheckCheck className="size-4" />}
            {t("confirm")}
          </Button>
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}
