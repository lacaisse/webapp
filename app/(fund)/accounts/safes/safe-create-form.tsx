// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { AlertTriangle, CheckCircle2, Fingerprint, ListChecks, Loader2, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { useStepUp } from "@/components/reauth-dialog";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { SafeSignerCandidate } from "@/services/safe/action-types";
import { createSafeAction, listSafeSignerCandidatesAction } from "@/services/safe/admin-actions";
import { ownerRuleViolation, type OwnerRuleViolation, type RuleOwner } from "@/services/safe/owner-rules";
import { ADDRESS, CreateSafeSchema, type CreateSafeInput } from "@/services/safe/schemas";

import { CreateReview } from "./create-review";
import { clampThreshold, serverCanSignAlone } from "./format";
import { HolderFields } from "./holder-fields";
import { OwnerAvatar } from "./owner-avatar";
import {
  EMPTY_HOLDER,
  candidateProblem,
  checksummed,
  draftPersonId,
  holderOf,
  ownersAreDistinctPeople,
  reviewRows,
  type CandidateProblem,
  type HolderDraft,
} from "./owner-forms";
import { useSigningLinks } from "./signing-host";
import { RegisterSigningPasskeyButton } from "./signing-passkey-dialog";
import { ThresholdStepper } from "./threshold-stepper";

export type SafeMemberOption = {
  userId: string;
  name: string;
  email: string;
  image: string | null;
  // The member's signing passkey for this fund (the Safe owner address);
  // a member without one cannot be an owner yet.
  passkeyAddress: string | null;
  passkeyDeployed: boolean;
};

type ExternalRow = { key: number; address: string; label: string; holder: HolderDraft };

// Majority by default (1 of 1, 2 of 2, 2 of 3, 3 of 4…) until the admin
// touches the stepper.
const majority = (total: number) => Math.max(1, Math.floor(total / 2) + 1);

// The "several signatures" body of the create-account dialog: name, owners
// (team members + external addresses), threshold, and its own footer. It owns
// its state (the parent remounts it to reset) except the name, which the
// dialog keeps so it survives switching the security choice.
export function SafeCreateForm({
  name,
  onNameChange,
  members: initialMembers,
  currentUserId,
  hasPasskey,
  onCancel,
  onCreated,
  onPendingChange,
}: {
  name: string;
  onNameChange: (name: string) => void;
  members: SafeMemberOption[];
  currentUserId: string;
  hasPasskey: boolean; // login passkey → step-up dialog offers it
  onCancel: () => void;
  onCreated: (safeId: string) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations("fund.safes.create");
  const tSafes = useTranslations("fund.safes");
  const tPasskey = useTranslations("fund.safes.passkey");
  const tHost = useTranslations("fund.safes.signingHost");
  const tRoot = useTranslations();

  // Local copy so a passkey the current user registers inline shows up
  // (and gets selected) without waiting for the page to re-render.
  const [members, setMembers] = useState(initialMembers);
  // Each member's signing key, checked by the server: only a key that passes
  // can be chosen. Null while it is being read.
  const [candidates, setCandidates] = useState<SafeSignerCandidate[] | null>(null);
  const [candidatesError, setCandidatesError] = useState(false);
  const [loadKey, setLoadKey] = useState(0);
  useEffect(() => {
    let stale = false;
    listSafeSignerCandidatesAction()
      .then((res) => {
        if (stale) return;
        if ("error" in res) setCandidatesError(true);
        else setCandidates(res.candidates);
      })
      .catch(() => !stale && setCandidatesError(true));
    return () => {
      stale = true;
    };
  }, [loadKey]);
  const signingLinks = useSigningLinks();
  const [keyTabOpened, setKeyTabOpened] = useState(false);
  const reloadCandidates = () => {
    setCandidates(null);
    setCandidatesError(false);
    setLoadKey((k) => k + 1);
  };
  const problemOf = (userId: string): CandidateProblem | null =>
    candidateProblem(candidates?.find((c) => c.userId === userId));
  const canOwn = (m: SafeMemberOption) => candidates !== null && problemOf(m.userId) === null;

  const [selected, setSelected] = useState<Set<string>>(() => {
    const self = members.find((m) => m.userId === currentUserId);
    return new Set(self?.passkeyAddress && self.passkeyDeployed ? [currentUserId] : []);
  });
  // Signing host on: the key is registered on its page, opened in a new tab
  // so nothing typed here is lost. When this window gets focus again the keys
  // are read once more and the new key shows up like an inline one did.
  useEffect(() => {
    if (!keyTabOpened) return;
    let stale = false;
    const onBack = () => {
      if (document.visibilityState !== "visible") return;
      listSafeSignerCandidatesAction()
        .then((res) => {
          if (stale || "error" in res) return;
          setCandidates(res.candidates);
          const mine = res.candidates.find((c) => c.userId === currentUserId)?.key;
          if (!mine) return;
          const deployed = mine.check.ok && mine.check.deployed;
          setMembers((prev) =>
            prev.map((x) =>
              x.userId === currentUserId ? { ...x, passkeyAddress: mine.address, passkeyDeployed: deployed } : x,
            ),
          );
          if (deployed) setSelected((prev) => new Set(prev).add(currentUserId));
          setKeyTabOpened(false);
        })
        .catch(() => undefined);
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);
    return () => {
      stale = true;
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
    };
  }, [keyTabOpened, currentUserId]);
  const [externals, setExternals] = useState<ExternalRow[]>([]);
  const [nextKey, setNextKey] = useState(1);
  const [threshold, setThreshold] = useState<number | null>(null); // null = auto
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // The validated input under review; null while the form is being filled.
  const [review, setReview] = useState<CreateSafeInput | null>(null);
  const stepUp = useStepUp(hasPasskey);
  const busy = pending || stepUp.pending;

  useEffect(() => {
    onPendingChange?.(busy);
  }, [busy, onPendingChange]);

  // Rows the admin started filling in count as owners; blank rows are ignored.
  const filledExternals = externals.filter(
    (r) => r.address.trim() !== "" || r.label.trim() !== "" || r.holder.choice !== "",
  );
  const selectedIds = members.filter((m) => selected.has(m.userId) && canOwn(m)).map((m) => m.userId);
  const total = selectedIds.length + filledExternals.length;
  const effectiveThreshold = clampThreshold(threshold ?? majority(total), total);
  // Recovery rules (services/safe/owner-rules.ts): checked here for
  // immediate feedback, again by the server.
  const ruleOwners: RuleOwner[] = [
    ...selectedIds.map((userId): RuleOwner => ({ kind: "PASSKEY", personId: userId })),
    ...filledExternals.map((r): RuleOwner => ({ kind: "EXTERNAL", personId: draftPersonId(r.holder) })),
  ];
  const violation = total > 0 ? ownerRuleViolation(ruleOwners, effectiveThreshold) : null;

  function toggleMember(userId: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(userId);
      else next.delete(userId);
      return next;
    });
  }

  function addExternal() {
    setExternals((prev) => [...prev, { key: nextKey, address: "", label: "", holder: EMPTY_HOLDER }]);
    setNextKey((k) => k + 1);
  }

  function updateExternal(key: number, patch: Partial<ExternalRow>) {
    setExternals((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function removeExternal(key: number) {
    setExternals((prev) => prev.filter((r) => r.key !== key));
  }

  const onReview = () => {
    setError(null);
    const addresses = filledExternals.map((r) => r.address.trim().toLowerCase());
    if (new Set(addresses).size !== addresses.length) {
      setError(tRoot("fund.safes.errors.duplicateOwner"));
      return;
    }
    const parsed = CreateSafeSchema.safeParse({
      name,
      memberUserIds: selectedIds,
      // The keys this review shows: the server refuses if one changed since.
      memberSignerAddresses: Object.fromEntries(
        selectedIds.flatMap((id) => {
          const key = candidates?.find((c) => c.userId === id)?.key;
          return key ? [[id, key.address]] : [];
        }),
      ),
      externalOwners: filledExternals.map((r) => ({
        address: r.address,
        label: r.label,
        holder: holderOf(r.holder),
        acknowledged: r.holder.acknowledged || undefined,
      })),
      threshold: effectiveThreshold,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const message = tRoot(issue.message as never);
      setError(
        issue.path[0] === "externalOwners"
          ? t("externalError", { index: Number(issue.path[1]) + 1, error: message })
          : message,
      );
      return;
    }
    setReview(parsed.data);
  };

  const create = (input: CreateSafeInput) => {
    setError(null);
    startTransition(async () => {
      const result = await createSafeAction(input);
      // Not fresh enough: confirm identity, then create the same Safe.
      if (stepUp.check(result, () => create(input))) return;
      if ("error" in result) {
        setError(result.error);
        return;
      }
      onCreated(result.safeId);
    });
  };

  const memberName = (userId: string) => members.find((m) => m.userId === userId)?.name ?? "";

  if (review) {
    return (
      <>
        <div className="space-y-4">
          <CreateReview
            name={review.name}
            rows={reviewRows({
              memberUserIds: review.memberUserIds,
              candidates: candidates ?? [],
              externals: review.externalOwners,
              memberName,
            })}
            threshold={review.threshold}
            distinctPeople={ownersAreDistinctPeople(ruleOwners)}
          />
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setError(null);
              setReview(null);
            }}
            disabled={busy}
          >
            {t("review.back")}
          </Button>
          <Button type="button" onClick={() => create(review)} disabled={busy}>
            {pending ? <Loader2 className="size-4 animate-spin" /> : <CheckCircle2 className="size-4" />}
            {t("confirm")}
          </Button>
        </DialogFooter>
        {stepUp.dialog}
      </>
    );
  }

  return (
    <>
      <div className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="safe-name">{t("name")}</Label>
          <Input
            id="safe-name"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t("namePlaceholder")}
            autoComplete="off"
            maxLength={60}
          />
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{t("teamOwners")}</legend>
          <p className="text-xs text-muted-foreground">{t("teamOwnersHint")}</p>
          {members.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noMembers")}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg ring-1 ring-foreground/10">
              {members.map((m) => {
                const id = `safe-member-${m.userId}`;
                const ready = canOwn(m);
                const problem = candidates === null ? null : problemOf(m.userId);
                const isMe = m.userId === currentUserId;
                return (
                  <li key={m.userId} className="flex items-center gap-3 px-3 py-2">
                    <Checkbox
                      id={id}
                      checked={ready && selected.has(m.userId)}
                      disabled={!ready}
                      onCheckedChange={(c) => toggleMember(m.userId, c === true)}
                    />
                    <OwnerAvatar name={m.name} image={m.image} className="size-7" />
                    <Label
                      htmlFor={id}
                      className="flex min-w-0 flex-1 flex-col items-start gap-0 font-normal"
                    >
                      <span className="flex items-center gap-1.5 text-sm">
                        {m.name}
                        {isMe && <Badge variant="outline">{tSafes("you")}</Badge>}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {m.email}
                      </span>
                      <span
                        className={cn(
                          "flex items-start gap-1 text-xs",
                          problem === null || problem === "missing" || problem === "notDeployed"
                            ? "text-muted-foreground"
                            : "text-destructive",
                        )}
                      >
                        <Fingerprint className="mt-0.5 size-3 shrink-0" />
                        {candidates === null
                          ? t("candidatesLoading")
                          : problem === null
                            ? tPasskey("memberReady")
                            : problem === "missing"
                              ? tPasskey("memberMissing")
                              : problem === "notDeployed"
                                ? tPasskey("memberNotDeployed")
                                : t(`check.${problem}`)}
                      </span>
                    </Label>
                    {isMe && !m.passkeyAddress && (
                      <RegisterSigningPasskeyButton
                        replace={false}
                        hasPasskey={hasPasskey}
                        size="xs"
                        variant="outline"
                        newTab
                        onOpened={() => setKeyTabOpened(true)}
                        onRegistered={(pk) => {
                          setMembers((prev) =>
                            prev.map((x) =>
                              x.userId === currentUserId
                                ? { ...x, passkeyAddress: pk.address, passkeyDeployed: pk.deployed }
                                : x,
                            ),
                          );
                          if (pk.deployed) toggleMember(currentUserId, true);
                          reloadCandidates();
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {signingLinks && members.some((m) => m.userId === currentUserId && !m.passkeyAddress) && (
            <p className="text-xs text-muted-foreground" data-testid="key-tab-hint">
              {tHost(keyTabOpened ? "keyTabOpened" : "keyTabHint", { host: signingLinks.host })}
            </p>
          )}
          {candidatesError && (
            <Alert variant="destructive">
              <AlertDescription className="space-y-2">
                <p>{t("candidatesFailed")}</p>
                <Button type="button" size="xs" variant="outline" onClick={reloadCandidates}>
                  {t("retry")}
                </Button>
              </AlertDescription>
            </Alert>
          )}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{t("externalOwners")}</legend>
          <p className="text-xs text-muted-foreground">{t("externalOwnersHint")}</p>
          {externals.map((r, i) => {
            const invalid =
              r.address.trim() !== "" && !ADDRESS.safeParse(r.address).success;
            const full = checksummed(r.address);
            return (
              <div key={r.key} className="space-y-2 rounded-lg p-2 ring-1 ring-foreground/10">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1 space-y-2">
                    <Input
                      aria-label={t("externalAddress", { index: i + 1 })}
                      value={r.address}
                      // Another address: the holder has to be confirmed again.
                      onChange={(e) =>
                        updateExternal(r.key, {
                          address: e.target.value,
                          holder: { ...r.holder, acknowledged: false },
                        })
                      }
                      placeholder="0x…"
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={invalid || undefined}
                      className="font-mono text-xs"
                    />
                    {full && <p className="font-mono text-xs break-all text-muted-foreground">{full}</p>}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("removeExternal")}
                    onClick={() => removeExternal(r.key)}
                  >
                    <Trash2 />
                  </Button>
                </div>
                <Input
                  aria-label={t("externalLabel", { index: i + 1 })}
                  value={r.label}
                  onChange={(e) => updateExternal(r.key, { label: e.target.value })}
                  placeholder={t("externalLabelPlaceholder")}
                  autoComplete="off"
                  maxLength={60}
                />
                <HolderFields
                  value={r.holder}
                  onChange={(holder) => updateExternal(r.key, { holder })}
                  members={members}
                />
              </div>
            );
          })}
          <Button type="button" variant="outline" size="xs" onClick={addExternal}>
            <Plus />
            {t("addExternal")}
          </Button>
        </fieldset>

        {total > 0 && (
          <ThresholdStepper
            id="safe-threshold"
            value={effectiveThreshold}
            total={total}
            onChange={setThreshold}
          />
        )}

        {total > 0 && <RecoveryRulesNote violation={violation} teamOwners={selectedIds.length} />}

        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
          {t("deployHint")}
        </p>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {tRoot("common.cancel")}
        </Button>
        <Button
          type="button"
          onClick={onReview}
          disabled={
            name.trim() === "" ||
            total === 0 ||
            violation !== null ||
            (selected.size > 0 && candidates === null)
          }
        >
          <ListChecks className="size-4" />
          {t("review.open")}
        </Button>
      </DialogFooter>
    </>
  );
}

// The recovery rules for Safes with team owners (owner-rules.ts), as the
// dialogs explain them: a violation blocks the submit with its reason, a
// passing set with team owners gets the reminder of why the rules exist.
export function RecoveryRulesNote({
  violation,
  teamOwners,
}: {
  violation: OwnerRuleViolation | null;
  teamOwners: number;
}) {
  const t = useTranslations("fund.safes.rules");
  if (violation) {
    return (
      <Alert variant="warning">
        <AlertTriangle className="size-4" />
        <AlertDescription>{t(violation)}</AlertDescription>
      </Alert>
    );
  }
  if (teamOwners === 0) return null;
  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground">
      <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
      {t("why")}
    </p>
  );
}

// Who really controls the Safe at this threshold (review S3): LEGACY team
// keys (server-held, MEMBER owners) sit with La Caisse, so a threshold those
// keys alone can meet is not independent of the server. Only shown while a
// Safe still has such owners (the migration removes them).
export function CustodyNote({
  threshold,
  memberOwners,
}: {
  threshold: number;
  memberOwners: number;
}) {
  const t = useTranslations("fund.safes.custody");
  const shared = serverCanSignAlone(threshold, memberOwners);
  return (
    <Alert variant={shared ? "warning" : "default"}>
      <AlertDescription>
        {shared
          ? t("shared", { threshold, members: memberOwners })
          : t("independent")}
      </AlertDescription>
    </Alert>
  );
}
