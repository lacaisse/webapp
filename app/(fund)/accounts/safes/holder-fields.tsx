// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useId } from "react";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { OTHER_HOLDER, type HolderDraft } from "./owner-forms";

const SELECT_CLASS =
  "h-8 w-full rounded-md bg-background px-2 text-sm ring-1 ring-foreground/15 outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Who holds an external wallet, and the proposer's confirmation that they
// checked the address with that person. Changing the holder clears the
// confirmation; callers clear it too when the address changes.
export function HolderFields({
  value,
  onChange,
  members,
  disabled,
}: {
  value: HolderDraft;
  onChange: (next: HolderDraft) => void;
  members: { userId: string; name: string }[];
  disabled?: boolean;
}) {
  const t = useTranslations("fund.safes.create.holder");
  const id = useId();
  const name =
    value.choice === OTHER_HOLDER
      ? value.name.trim()
      : (members.find((m) => m.userId === value.choice)?.name ?? "");

  return (
    <div className="space-y-2">
      <Label htmlFor={`${id}-holder`}>{t("label")}</Label>
      <select
        id={`${id}-holder`}
        value={value.choice}
        onChange={(e) => onChange({ ...value, choice: e.target.value, acknowledged: false })}
        className={SELECT_CLASS}
        disabled={disabled}
      >
        <option value="">{t("pick")}</option>
        {members.map((m) => (
          <option key={m.userId} value={m.userId}>
            {m.name}
          </option>
        ))}
        <option value={OTHER_HOLDER}>{t("other")}</option>
      </select>
      {value.choice === OTHER_HOLDER && (
        <Input
          aria-label={t("name")}
          value={value.name}
          onChange={(e) => onChange({ ...value, name: e.target.value, acknowledged: false })}
          placeholder={t("name")}
          autoComplete="off"
          maxLength={80}
          disabled={disabled}
        />
      )}
      <div className="flex items-start gap-2">
        <Checkbox
          id={`${id}-ack`}
          checked={value.acknowledged}
          onCheckedChange={(c) => onChange({ ...value, acknowledged: c === true })}
          disabled={disabled}
          className="mt-0.5"
        />
        <Label htmlFor={`${id}-ack`} className="text-xs leading-snug font-normal">
          {name ? t("acknowledge", { name }) : t("acknowledgeNoName")}
        </Label>
      </div>
    </div>
  );
}
