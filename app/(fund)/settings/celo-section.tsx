// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Switch } from "@base-ui/react/switch";
import { useTranslations } from "next-intl";
import { useId, useOptimistic, useState, useTransition } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { useStepUp } from "@/components/reauth-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { setCeloEnabledAction } from "@/services/fund/celo-settings-actions";
import type { CustomDisplayToken } from "@/services/token/display-tokens";

import { CeloTokensForm } from "./celo-tokens-form";

// Settings → Token, Gnosis funds only: the Celo switch for the fund's Safe
// accounts and, while it is on, the tokens to show on Celo. Turning it off
// asks first: it cancels the activations still collecting approvals.
export function CeloSection({
  enabled,
  activeCount,
  tokens,
  hasPasskey,
}: {
  enabled: boolean;
  activeCount: number;
  tokens: CustomDisplayToken[];
  hasPasskey: boolean;
}) {
  const t = useTranslations("fund.settings.celo");
  const tCommon = useTranslations("common");
  const titleId = useId();
  const bodyId = useId();
  // Falls back to `enabled` on its own when the action fails.
  const [checked, setChecked] = useOptimistic(enabled);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const save = (next: boolean) => {
    setError(null);
    setSaved(false);
    startTransition(async () => {
      setChecked(next);
      const result = await setCeloEnabledAction({ enabled: next });
      // Turning off asks for a recent sign-in, then runs the same save again.
      if (stepUp.check(result, () => save(next))) return;
      if ("error" in result) {
        setError(result.error);
        return;
      }
      setSaved(true);
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h3 id={titleId} className="text-sm font-medium">
            {t("title")}
          </h3>
          <p id={bodyId} className="text-xs text-muted-foreground">
            {t("body")}
          </p>
        </div>
        <Switch.Root
          checked={checked}
          onCheckedChange={(next) => (next ? save(true) : setConfirming(true))}
          disabled={pending}
          aria-labelledby={titleId}
          aria-describedby={bodyId}
          className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-input p-0.5 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50"
        >
          <Switch.Thumb className="block size-4 rounded-full bg-background shadow-sm transition-transform data-checked:translate-x-4" />
        </Switch.Root>
      </div>

      <p className="text-xs text-muted-foreground">
        {t("activeCount", { count: activeCount })}
        <span role="status">
          {saved && !pending ? ` · ${t("saved")}` : null}
        </span>
      </p>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {(checked || tokens.length > 0) && (
        <CeloTokensForm
          tokens={tokens}
          hasPasskey={hasPasskey}
          canAdd={checked}
        />
      )}

      {stepUp.dialog}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("disableTitle")}</DialogTitle>
            <DialogDescription>{t("disableBody")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              {tCommon("cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                save(false);
              }}
            >
              {t("disable")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
