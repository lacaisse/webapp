// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useId } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { RuleOwner } from "@/services/safe/owner-rules";

import { HolderFields } from "../holder-fields";
import { EMPTY_HOLDER, checksummed, draftPersonId, holderOf, type HolderDraft } from "../owner-forms";
import type { MemberOption } from "./owners-card";

// The incoming owner of an add or a swap: a team member's passkey, or an
// external wallet with its holder.
export type NewOwner = {
  mode: "member" | "external";
  memberUserId: string;
  // The picked member's signer address as shown here; sent with the user id.
  memberSignerAddress: string;
  address: string;
  label: string;
  holder: HolderDraft;
};

export const emptyNewOwner = (mode: NewOwner["mode"]): NewOwner => ({
  mode,
  memberUserId: "",
  memberSignerAddress: "",
  address: "",
  label: "",
  holder: EMPTY_HOLDER,
});

/** The owner fields of the ADD_OWNER / SWAP_OWNER change. */
export function newOwnerChange(v: NewOwner) {
  if (v.mode === "member") return { memberUserId: v.memberUserId, memberSignerAddress: v.memberSignerAddress };
  return {
    address: v.address,
    label: v.label.trim() === "" ? undefined : v.label,
    holder: holderOf(v.holder),
    acknowledged: v.holder.acknowledged ? (true as const) : undefined,
  };
}

export function newOwnerReady(v: NewOwner): boolean {
  if (v.mode === "member") return v.memberUserId !== "" && v.memberSignerAddress !== "";
  return v.address.trim() !== "" && holderOf(v.holder) !== undefined && v.holder.acknowledged;
}

/** How the owner rules count the incoming owner (null = nothing chosen yet). */
export function newOwnerRule(v: NewOwner): RuleOwner | null {
  if (v.mode === "member") return v.memberUserId ? { kind: "PASSKEY", personId: v.memberUserId } : null;
  return v.address.trim() !== "" ? { kind: "EXTERNAL", personId: draftPersonId(v.holder) } : null;
}

const SELECT_CLASS =
  "h-8 w-full rounded-md bg-background px-2 text-sm ring-1 ring-foreground/15 outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function NewOwnerFields({
  value,
  onChange,
  options,
  members,
  disabled,
}: {
  value: NewOwner;
  onChange: (next: NewOwner) => void;
  options: MemberOption[]; // team members who can become an owner
  members: MemberOption[]; // everyone who can be named as a holder
  disabled?: boolean;
}) {
  const t = useTranslations("fund.safes.ownerChange");
  const tPasskey = useTranslations("fund.safes.passkey");
  const id = useId();
  const picked = options.find((m) => m.userId === value.memberUserId);
  const full = checksummed(value.address);

  return (
    <>
      <div role="radiogroup" aria-label={t("modeMember")} className="inline-flex rounded-lg bg-muted p-0.5">
        {(["member", "external"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={value.mode === m}
            disabled={disabled || (m === "member" && options.length === 0)}
            onClick={() => onChange({ ...value, mode: m })}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50",
              value.mode === m
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t(m === "member" ? "modeMember" : "modeExternal")}
          </button>
        ))}
      </div>

      {value.mode === "member" ? (
        <div className="space-y-2">
          <Label htmlFor={`${id}-member`}>{t("member")}</Label>
          <select
            id={`${id}-member`}
            value={value.memberUserId}
            onChange={(e) =>
              onChange({
                ...value,
                memberUserId: e.target.value,
                memberSignerAddress: options.find((m) => m.userId === e.target.value)?.passkeyAddress ?? "",
              })
            }
            className={SELECT_CLASS}
            disabled={disabled}
          >
            <option value="">{t("pickMember")}</option>
            {options.map((m) => {
              const ok = Boolean(m.passkeyAddress) && m.passkeyDeployed;
              return (
                <option key={m.userId} value={m.userId} disabled={!ok}>
                  {m.name === m.email ? m.email : `${m.name} (${m.email})`}
                  {ok ? "" : ` — ${tPasskey("memberMissing")}`}
                </option>
              );
            })}
          </select>
          {picked?.passkeyAddress && (
            <p className="font-mono text-xs break-all">{picked.passkeyAddress}</p>
          )}
          <p className="text-xs text-muted-foreground">{t("memberHint")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          <Label htmlFor={`${id}-address`}>{t("address")}</Label>
          <Input
            id={`${id}-address`}
            value={value.address}
            // Another address: the holder has to be confirmed again.
            onChange={(e) =>
              onChange({
                ...value,
                address: e.target.value,
                holder: { ...value.holder, acknowledged: false },
              })
            }
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
            disabled={disabled}
          />
          {full && <p className="font-mono text-xs break-all">{full}</p>}
          <Label htmlFor={`${id}-label`}>{t("label")}</Label>
          <Input
            id={`${id}-label`}
            value={value.label}
            onChange={(e) => onChange({ ...value, label: e.target.value })}
            placeholder={t("labelPlaceholder")}
            autoComplete="off"
            maxLength={60}
            disabled={disabled}
          />
          <HolderFields
            value={value.holder}
            onChange={(holder) => onChange({ ...value, holder })}
            members={members}
            disabled={disabled}
          />
          <p className="text-xs text-muted-foreground">{t("externalHint")}</p>
        </div>
      )}
    </>
  );
}
