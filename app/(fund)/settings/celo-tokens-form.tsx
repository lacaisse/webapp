// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Loader2, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useOptimistic, useState, useTransition } from "react";

import { CopyButton } from "@/components/copy-button";
import { useStepUp } from "@/components/reauth-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  addCeloTokenAction,
  removeCeloTokenAction,
} from "@/services/fund/celo-settings-actions";
import type { CustomDisplayToken } from "@/services/token/display-tokens";

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

// The fund's custom tokens on Celo, shown in the Celo section while it is on.
// Same look and behaviour as custom-tokens-form.tsx, whose field texts and
// remove confirmation it reuses.
export function CeloTokensForm({
  tokens,
  hasPasskey,
  canAdd = true,
}: {
  tokens: CustomDisplayToken[];
  hasPasskey: boolean;
  // False while Celo is off: the list stays so tokens can still be removed.
  canAdd?: boolean;
}) {
  const t = useTranslations("fund.settings.token.customTokens");
  const tCelo = useTranslations("fund.settings.celo");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [adding, startAdding] = useTransition();
  const stepUp = useStepUp(hasPasskey);
  const [optimistic, hide] = useOptimistic(tokens, (rows, id: string) =>
    rows.filter((row) => row.id !== id),
  );

  const add = (value: string) => {
    startAdding(async () => {
      const result = await addCeloTokenAction({ address: value });
      // Asked for a recent sign-in: runs the same add again once confirmed.
      if (stepUp.check(result, () => add(value))) return;
      if ("error" in result) {
        setError(result.error);
        return;
      }
      setAddress("");
    });
  };

  const onAdd = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const value = address.trim();
    if (!value) return;
    add(value);
  };

  return (
    <div className="space-y-4">
      <h4 className="text-sm font-medium">{tCelo("tokensTitle")}</h4>

      {optimistic.length === 0 ? (
        <p className="text-xs text-muted-foreground">{tCelo("tokensEmpty")}</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {optimistic.map((tok) => (
            <li key={tok.id} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <span className="font-medium">{tok.symbol}</span>
                  <span className="truncate text-muted-foreground">
                    {tok.name}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-0.5">
                    <span className="font-mono" title={tok.address}>
                      {shortAddress(tok.address)}
                    </span>
                    <CopyButton value={tok.address} />
                  </span>
                  <span>{t("decimals", { decimals: tok.decimals })}</span>
                </div>
              </div>
              <RemoveTokenButton
                token={tok}
                hasPasskey={hasPasskey}
                onRemoved={hide}
                onError={setError}
              />
            </li>
          ))}
        </ul>
      )}

      {canAdd && (
        <form onSubmit={onAdd} className="space-y-2">
          <Label htmlFor="celo-token-address">{t("address")}</Label>
          <div className="flex gap-2">
            <Input
              id="celo-token-address"
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
                setError(null);
              }}
              placeholder={t("addressPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-xs"
              disabled={adding}
            />
            <Button type="submit" disabled={adding || address.trim() === ""}>
              {adding ? <Loader2 className="animate-spin" /> : <Plus />}
              {adding ? t("adding") : tCelo("addToken")}
            </Button>
          </div>
        </form>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {stepUp.dialog}
    </div>
  );
}

function RemoveTokenButton({
  token,
  hasPasskey,
  onRemoved,
  onError,
}: {
  token: CustomDisplayToken;
  hasPasskey: boolean;
  onRemoved: (id: string) => void;
  onError: (message: string | null) => void;
}) {
  const t = useTranslations("fund.settings.token.customTokens");
  const tCommon = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const onConfirm = () => {
    onError(null);
    startTransition(async () => {
      onRemoved(token.id);
      const result = await removeCeloTokenAction({ tokenId: token.id });
      // Asked for a recent sign-in: the dialog stays open and retries.
      if (stepUp.check(result, onConfirm)) return;
      setOpen(false);
      if ("error" in result) onError(result.error);
    });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("remove")}
            title={t("remove")}
          >
            <Trash2 className="text-muted-foreground" />
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("remove")}</DialogTitle>
          <DialogDescription>
            {t("confirmRemove", { symbol: token.symbol })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => setOpen(false)}
            disabled={pending}
          >
            {tCommon("cancel")}
          </Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={pending || stepUp.pending}
          >
            {t("remove")}
          </Button>
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}
