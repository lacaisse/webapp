// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { Fingerprint, ShieldCheck, Wallet } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useRef } from "react";

import { Badge } from "@/components/ui/badge";

import type { ReviewRow } from "./owner-forms";
import { SafeAddress } from "./safe-address";

// The last look before a Safe is created: every address that gets control of
// it, in full, and who holds each one.
export function CreateReview({
  name,
  rows,
  threshold,
  distinctPeople,
}: {
  name: string;
  rows: ReviewRow[];
  threshold: number;
  distinctPeople: boolean;
}) {
  const t = useTranslations("fund.safes.create.review");
  const format = useFormatter();
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A block body: scrollIntoView may return a promise, which is no clean-up.
    top.current?.scrollIntoView({ block: "nearest" });
  }, []);

  return (
    <div ref={top} className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-medium break-words">{t("title", { name })}</h3>
        <p className="text-xs text-muted-foreground">{t("intro")}</p>
      </div>
      <ul className="divide-y divide-border rounded-lg ring-1 ring-foreground/10">
        {rows.map((row) => (
          <li key={row.id} className="space-y-1 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
              <span className="min-w-0 break-words">{row.kind === "team" ? row.name : row.holder}</span>
              <Badge variant={row.kind === "team" ? "success" : "info"}>
                {row.kind === "team" ? <Fingerprint className="size-3" /> : <Wallet className="size-3" />}
                {t(row.kind === "team" ? "team" : "external")}
              </Badge>
            </div>
            <SafeAddress address={row.address} full className="max-w-full" />
            <p className="text-xs break-words text-muted-foreground">
              {row.kind === "team"
                ? t("registeredOn", {
                    date: format.dateTime(new Date(row.registeredAt), { dateStyle: "medium" }),
                  })
                : row.label
                  ? t("heldByLabel", { name: row.holder, label: row.label })
                  : t("heldBy", { name: row.holder })}
            </p>
          </li>
        ))}
      </ul>
      <p className="text-sm font-medium">
        {t(distinctPeople ? "thresholdPeople" : "thresholdKeys", { threshold, total: rows.length })}
      </p>
      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
        {t("chainCheck")}
      </p>
    </div>
  );
}
