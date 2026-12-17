// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Loader2, Send } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { proposeTransferAction } from "@/services/safe/admin-actions";
import { CELO_CHAIN_ID, chainLabel } from "@/services/safe/config";
import { ProposeTransferSchema, type TransferToken } from "@/services/safe/schemas";

import { sameAddress, shortAddress } from "../format";
import { checksummed } from "../owner-forms";
import { useStepUp } from "@/components/reauth-dialog";
import { useProposeAndSign, type ProposalOutcome } from "../passkey-hooks";
import { ProposalResult } from "./proposal-result";

type RecipientOption = {
  address: string;
  label: string;
  kind: "ACCOUNT" | "CARD";
};

// One balance the Safe can send: the fund token (first, the default) or a
// display token the fund shows (xDAI / EURe / a custom ERC-20). `balance` is
// the human amount on the Safe, null when the read failed.
export type TransferTokenOption = {
  key: TransferToken;
  symbol: string | null;
  balance: string | null;
};

const SELECT_CLASS =
  "h-8 w-full rounded-md bg-background px-2 text-sm ring-1 ring-foreground/15 outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Propose sending one of the Safe's balances out — the fund token by default,
// or a display token the fund shows (xDAI / EURe / custom; picker hidden
// when there is none). Pick one of the fund's accounts / staff cards, or paste any address.
// The proposal then collects signatures; it executes as soon as the
// threshold is met.
export function ProposeTransferDialog({
  safeId,
  chainId,
  threshold,
  options,
  tokens,
  hasPasskey,
  me,
}: {
  safeId: string;
  chainId: number;
  threshold: number;
  options: RecipientOption[];
  tokens: TransferTokenOption[];
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null; // the proposer's signing passkey, if any
}) {
  const t = useTranslations("fund.safes.transfer");
  const tRoot = useTranslations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [tokenKey, setTokenKey] = useState<TransferToken>(tokens[0]?.key ?? "fund");
  const [note, setNote] = useState("");
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // A refusal about the recipient, shown on that field.
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [result, setResult] = useState<ProposalOutcome | null>(null);
  const stepUp = useStepUp(hasPasskey);
  const { finish } = useProposeAndSign(safeId, me);

  const picked = options.find((o) => sameAddress(o.address, to.trim()));
  const token = tokens.find((tok) => tok.key === tokenKey) ?? tokens[0];
  const symbol = token?.symbol ?? null;
  const fullRecipient = checksummed(to);
  const changeTo = (v: string) => {
    setTo(v);
    setRecipientError(null);
  };
  const accounts = options.filter((o) => o.kind === "ACCOUNT");
  const cards = options.filter((o) => o.kind === "CARD");

  function onOpenChange(next: boolean) {
    if (pending || stepUp.pending) return;
    setOpen(next);
    if (!next) {
      setTo("");
      setAmount("");
      setTokenKey(tokens[0]?.key ?? "fund");
      setNote("");
      setError(null);
      setRecipientError(null);
      if (result) router.refresh();
      setResult(null);
    }
  }

  const onSubmit = () => {
    setError(null);
    setRecipientError(null);
    const parsed = ProposeTransferSchema.safeParse({
      safeId,
      recipient: to,
      amount,
      token: token?.key ?? "fund",
      recipientLabel: picked?.label,
      note: note.trim() === "" ? undefined : note,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const show = issue.path[0] === "recipient" ? setRecipientError : setError;
      show(tRoot(issue.message as never));
      return;
    }
    startTransition(async () => {
      const res = await proposeTransferAction(parsed.data);
      // Not fresh enough: confirm identity, then the same submit again.
      if (stepUp.check(res, onSubmit)) return;
      // Refresh on errors too: the proposal may exist and be marked FAILED
      // (execution reverted), and should show up in the pending list.
      router.refresh();
      if ("error" in res) {
        // Same request, same locale: the refusal's text identifies it.
        const refusal = res.error === tRoot("fund.safes.errors.recipient_refused");
        (refusal ? setRecipientError : setError)(res.error);
        return;
      }
      // A passkey owner signs their own proposal right away (one more tap).
      const outcome = await finish(res);
      router.refresh();
      setResult(outcome);
    });
  };

  const valid = to.trim() !== "" && amount.trim() !== "" && Number(amount) > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm">
            <Send className="size-4" />
            {t("trigger")}
          </Button>
        }
      />
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {t("title")}
            {chainId === CELO_CHAIN_ID && <Badge variant="info">{chainLabel(chainId)}</Badge>}
          </DialogTitle>
          <DialogDescription>{t("description", { threshold })}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {result ? (
            <ProposalResult
              chainId={chainId}
              executed={result.executed}
              txHash={result.txHash}
              threshold={threshold}
              unsigned={result.unsigned}
              signUrl={result.signUrl}
              error={result.error}
            />
          ) : (
            <>
              <div className="space-y-2">
                <Label htmlFor={`safe-transfer-to-${safeId}`}>{t("recipient")}</Label>
                {options.length > 0 && (
                  <select
                    aria-label={t("pickRecipient")}
                    value={picked?.address ?? ""}
                    onChange={(e) => e.target.value && changeTo(e.target.value)}
                    className={SELECT_CLASS}
                  >
                    <option value="">{t("pickRecipient")}</option>
                    {accounts.length > 0 && (
                      <optgroup label={t("groupAccounts")}>
                        {accounts.map((o) => (
                          <option key={o.address} value={o.address}>
                            {o.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {cards.length > 0 && (
                      <optgroup label={t("groupCards")}>
                        {cards.map((o) => (
                          <option key={o.address} value={o.address}>
                            {o.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                )}
                <Input
                  id={`safe-transfer-to-${safeId}`}
                  value={to}
                  onChange={(e) => changeTo(e.target.value)}
                  aria-invalid={recipientError ? true : undefined}
                  placeholder="0x…"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
                {recipientError && (
                  <p role="alert" className="text-xs text-destructive">
                    {recipientError}
                  </p>
                )}
                {fullRecipient && (
                  <div className="space-y-0.5 rounded-lg bg-muted/40 px-3 py-2">
                    <p className="text-xs text-muted-foreground">
                      {picked ? t("recipientIs", { label: picked.label }) : t("sendsTo")}
                    </p>
                    <p className="font-mono text-xs break-all">{fullRecipient}</p>
                  </div>
                )}
              </div>

              {tokens.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor={`safe-transfer-token-${safeId}`}>{t("token")}</Label>
                  <select
                    id={`safe-transfer-token-${safeId}`}
                    value={token?.key ?? "fund"}
                    onChange={(e) => setTokenKey(e.target.value as TransferToken)}
                    className={SELECT_CLASS}
                  >
                    {tokens.map((tok) => (
                      <option key={tok.key} value={tok.key}>
                        {`${tok.symbol ?? t("token")} · ${tok.balance ?? "—"}${
                          tok.key.startsWith("custom:") ? ` · ${shortAddress(tok.key.slice(7))}` : ""
                        }`}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor={`safe-transfer-amount-${safeId}`}>
                  {t("amount")}
                  {symbol ? ` (${symbol})` : ""}
                </Label>
                <Input
                  id={`safe-transfer-amount-${safeId}`}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="0.00"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`safe-transfer-note-${safeId}`}>{t("note")}</Label>
                <Input
                  id={`safe-transfer-note-${safeId}`}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t("notePlaceholder")}
                  autoComplete="off"
                  maxLength={200}
                />
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          {result ? (
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {tRoot("common.close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => onOpenChange(false)}
                disabled={pending}
              >
                {tRoot("common.cancel")}
              </Button>
              <Button type="button" onClick={onSubmit} disabled={pending || !valid}>
                {pending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Send className="size-4" />
                )}
                {t("confirm")}
              </Button>
            </>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}
