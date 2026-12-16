// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";

// The secondary part of a Safe transaction card: how the proposal was
// described in La Caisse (the summary line with its names, and the note).
// These are words people typed, not what the signature commits to: the
// decoded facts above them are (components/safe-signing/tx-facts.tsx).
export function TxDetails({
  line,
  note,
  safeWalletTxHref,
}: {
  line: string;
  note: string | null;
  safeWalletTxHref: string | null;
}) {
  const t = useTranslations("fund.safes.verify");
  const tSafes = useTranslations("fund.safes");
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p className="break-words">
        <span>{t("described")}</span> <span className="text-foreground/80">{line}</span>
      </p>
      {note && <p className="break-words italic">“{note}”</p>}
      <p>{t("labelHint")}</p>
      {safeWalletTxHref && (
        <a
          href={safeWalletTxHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 font-medium underline underline-offset-3 hover:text-foreground"
        >
          {tSafes("openInSafeWallet")}
          <ExternalLink className="size-3" />
        </a>
      )}
    </div>
  );
}
