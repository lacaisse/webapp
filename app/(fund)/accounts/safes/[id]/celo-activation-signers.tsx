// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CircleDashed,
  CircleHelp,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ActivationView, FounderState } from "@/services/safe/activation-rule";

import { shortAddress } from "../format";

// The two short lists of the Celo activation panel: who signed the account
// into existence (they approve the activation) and who signs today (they are
// the signers once it is active). Every state is an icon AND words.

const FOUNDER_STATES: Record<FounderState, { key: string; icon: LucideIcon; tone: string }> = {
  approved: { key: "approved", icon: CheckCircle2, tone: "text-success" },
  ready: { key: "ready", icon: CircleDashed, tone: "text-info" },
  check: { key: "check", icon: CircleHelp, tone: "text-warning" },
  lost: { key: "lost", icon: Ban, tone: "text-destructive" },
  left_team: { key: "leftTeam", icon: Ban, tone: "text-destructive" },
  key_deleted: { key: "keyDeleted", icon: Ban, tone: "text-destructive" },
  external: { key: "external", icon: Ban, tone: "text-destructive" },
};

function SignerName({ label, address, isMe }: { label: string; address: string; isMe?: boolean }) {
  const tSafes = useTranslations("fund.safes");
  const short = shortAddress(address);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="min-w-0 font-medium break-all">{label}</span>
      {isMe && <Badge variant="outline">{tSafes("you")}</Badge>}
      {label !== short && (
        <span className="font-mono text-xs text-muted-foreground" title={address}>
          {short}
        </span>
      )}
    </div>
  );
}

export function FounderList({
  founders,
  needed,
}: {
  founders: ActivationView["founders"];
  needed: number;
}) {
  const t = useTranslations("fund.safes.celo");
  return (
    <section className="space-y-1">
      <h3 className="font-medium">{t("panel.foundersTitle")}</h3>
      <p className="text-muted-foreground">
        {t("panel.foundersNeeded", { count: needed, total: founders.length })}
      </p>
      <ul className="divide-y divide-border" aria-live="polite">
        {founders.map((f) => {
          const state = FOUNDER_STATES[f.state];
          const Icon = state.icon;
          return (
            <li key={f.address} className="space-y-0.5 py-2">
              <SignerName label={f.label} address={f.address} isMe={f.isMe} />
              <p className="flex items-start gap-1.5">
                <Icon className={cn("mt-0.5 size-4 shrink-0", state.tone)} aria-hidden />
                <span>{t(`founder.${state.key}` as never)}</span>
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function TodayList({
  today,
  threshold,
}: {
  today: ActivationView["today"];
  threshold: number;
}) {
  const t = useTranslations("fund.safes.celo");
  return (
    <section className="space-y-1">
      <h3 className="font-medium">{t("panel.todayTitle")}</h3>
      <p className="text-muted-foreground">
        {t("panel.todayThreshold", { threshold, total: today.length })}
      </p>
      <ul className="divide-y divide-border">
        {today.map((o) => (
          <li key={o.address} className="space-y-0.5 py-2">
            <SignerName label={o.label} address={o.address} />
            {o.missingOnCelo && (
              <p className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
                <span>{t("missingOnCelo")}</span>
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
