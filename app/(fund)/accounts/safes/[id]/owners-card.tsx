// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Fingerprint,
  Info,
  Loader2,
  Repeat,
  SlidersHorizontal,
  UserMinus,
  UserPlus,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { FundSafeOwnerKind } from "@/services/db/generated/enums";
import type { SafeOwnerHolderView, SigningPasskeyHandle } from "@/services/safe/action-types";
import type { PairImpossibleReason } from "@/services/safe/types";
import { listSafeOwnerHoldersAction, proposeOwnerChangeAction } from "@/services/safe/admin-actions";
import {
  checkOwnerChange,
  externalPersonId,
  ownerRuleViolation,
  type RuleOwner,
} from "@/services/safe/owner-rules";
import {
  ProposeOwnerChangeSchema,
  type OwnerChangeInput,
} from "@/services/safe/schemas";

import { clampThreshold, sameAddress, thresholdLabel } from "../format";
import { OwnerAvatar } from "../owner-avatar";
import { useStepUp } from "@/components/reauth-dialog";
import { useProposeAndSign, type ProposalOutcome } from "../passkey-hooks";
import { SafeAddress } from "../safe-address";
import { ThresholdStepper } from "../threshold-stepper";
import { CustodyNote, RecoveryRulesNote } from "../safe-create-form";
import {
  NewOwnerFields,
  emptyNewOwner,
  newOwnerChange,
  newOwnerReady,
  newOwnerRule,
  type NewOwner,
} from "./new-owner-fields";
import { PairBlockedNotice } from "./pair-blocked";
import { ProposalResult } from "./proposal-result";

export type OwnerRow = {
  address: string;
  kind: FundSafeOwnerKind;
  label: string | null;
  displayName: string;
  userId: string | null;
  email: string | null;
  image: string | null;
  isFormerMember: boolean;
  backedUp: boolean | null; // PASSKEY: synced to a backup (last ceremony's flags)
  passkeyReplaced: boolean; // PASSKEY: credential replaced, swap pending
  olderKey?: boolean; // PASSKEY: made before the signing host (only while it is on)
};

export type MemberOption = {
  userId: string;
  name: string;
  email: string;
  signerAddress: string | null; // legacy server key, if any
  passkeyAddress: string | null;
  passkeyDeployed: boolean;
};

type Shared = {
  safeId: string;
  chainId: number;
  threshold: number;
  owners: OwnerRow[];
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null; // the viewer's signing passkey
};

// Who holds each external owner, by lower-cased address.
type Holders = Map<string, SafeOwnerHolderView>;

// The recovery rules see each owner as who holds its key.
function ruleOwnerOf(o: OwnerRow, holders: Holders): RuleOwner {
  if (o.kind !== "EXTERNAL") return { kind: o.kind, personId: o.userId };
  const holder = holders.get(o.address.toLowerCase());
  return {
    kind: "EXTERNAL",
    personId: holder
      ? externalPersonId(holder.userId ? { holderUserId: holder.userId } : { holderName: holder.name })
      : null,
  };
}
const legacyCount = (owners: OwnerRow[]) => owners.filter((o) => o.kind === "MEMBER").length;

// The Safe's current owners and the owner-set changes. Every change is
// itself a Safe transaction: it shows up in "Pending" and needs the CURRENT
// threshold of signatures before it takes effect.
export function OwnersCard({
  safeId,
  chainId,
  threshold,
  owners,
  hasPasskey,
  me,
  members,
  currentUserId,
  canPropose,
}: Shared & {
  members: MemberOption[];
  currentUserId: string;
  canPropose: boolean;
}) {
  const t = useTranslations("fund.safes.owners");
  const tSafes = useTranslations("fund.safes");
  const tPasskey = useTranslations("fund.safes.passkey");
  const tSigningHost = useTranslations("fund.safes.signingHost");
  // Who holds the external wallets (not part of the page's owner rows). Null
  // until read: an owner without one shows as "not recorded" only after that.
  const [holders, setHolders] = useState<Holders | null>(null);
  const externalKey = owners
    .filter((o) => o.kind === "EXTERNAL")
    .map((o) => o.address)
    .join(",");
  useEffect(() => {
    if (!externalKey) return;
    let stale = false;
    listSafeOwnerHoldersAction({ safeId })
      .then((res) => {
        if (stale || "error" in res) return;
        setHolders(new Map(res.holders.map((h) => [h.address.toLowerCase(), h])));
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [safeId, externalKey]);
  const known: Holders = holders ?? new Map();
  const shared = { safeId, chainId, threshold, owners, hasPasskey, me };

  // Staff not yet owning this Safe (by user, or by either of their addresses).
  const addable = members.filter(
    (m) =>
      !owners.some(
        (o) =>
          (o.userId && o.userId === m.userId) ||
          sameAddress(o.address, m.signerAddress) ||
          sameAddress(o.address, m.passkeyAddress),
      ),
  );

  return (
    <Card>
      {/* A phone stacks the actions under the title; beside it from `sm` up. */}
      <CardHeader className="max-sm:flex max-sm:flex-col">
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>
          {t("description", {
            threshold: thresholdLabel(threshold, owners.length, tSafes),
          })}
        </CardDescription>
        {canPropose && (
          <CardAction className="flex flex-wrap gap-2">
            <ChangeThresholdDialog {...shared} holders={known} />
            <AddOwnerDialog {...shared} holders={known} options={addable} members={members} />
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {owners.map((o) => {
            const external = o.kind === "EXTERNAL";
            const holder = external ? known.get(o.address.toLowerCase()) : undefined;
            // A label only names an external wallet; the holder comes first.
            const title = external ? (holder?.name ?? t("externalTitle")) : o.displayName;
            const isYou = Boolean(o.userId && o.userId === currentUserId);
            return (
              <li
                key={o.address}
                className="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0"
              >
                <OwnerAvatar name={title} image={o.image} external={external} />
                <div className="min-w-0 flex-1 basis-40 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    <span className="min-w-0 break-words">{title}</span>
                    {isYou && <Badge variant="outline">{tSafes("you")}</Badge>}
                    <Badge variant={external ? "info" : o.kind === "PASSKEY" ? "success" : "warning"}>
                      {o.kind === "PASSKEY" && <Fingerprint className="size-3" />}
                      {t(`kind.${o.kind}`)}
                    </Badge>
                    {o.kind === "PASSKEY" && o.backedUp !== null && (
                      <Badge variant={o.backedUp ? "default" : "warning"}>
                        {o.backedUp ? (
                          <CheckCircle2 className="size-3" />
                        ) : (
                          <AlertTriangle className="size-3" />
                        )}
                        {o.backedUp ? tPasskey("backedUp") : tPasskey("deviceOnly")}
                      </Badge>
                    )}
                    {o.kind === "PASSKEY" && o.olderKey && (
                      <Badge variant="outline" title={tSigningHost("olderKeyHint")} data-testid="older-key">
                        {tSigningHost("olderKey")}
                      </Badge>
                    )}
                  </div>
                  <SafeAddress address={o.address} full className="max-w-full" />
                  {!external && o.email && (
                    <p className="text-xs break-all text-muted-foreground">{o.email}</p>
                  )}
                  {external && (
                    <p className="text-xs break-words text-muted-foreground">
                      {[
                        holder ? t("heldBy", { name: holder.name }) : holders && t("holderUnknown"),
                        o.label && t("labelIs", { label: o.label }),
                        t("externalHint"),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                  {o.kind === "MEMBER" && (
                    <p className="flex items-start gap-1 text-xs text-warning">
                      <Info className="mt-0.5 size-3 shrink-0" />
                      {t("serverKeyHint")}
                    </p>
                  )}
                  {o.kind === "PASSKEY" && o.passkeyReplaced && (
                    <p className="flex items-start gap-1 text-xs text-warning">
                      <Info className="mt-0.5 size-3 shrink-0" />
                      {t("replacedPasskeyHint")}
                    </p>
                  )}
                  {o.kind === "PASSKEY" && o.backedUp === false && !o.passkeyReplaced && (
                    <p className="text-xs text-muted-foreground">{tPasskey("deviceOnlyOwnerHint")}</p>
                  )}
                  {o.isFormerMember && (
                    <p className="flex items-start gap-1 text-xs text-warning">
                      <Info className="mt-0.5 size-3 shrink-0" />
                      {t("formerMember")}
                    </p>
                  )}
                </div>
                {canPropose && (
                  <div className="ml-auto flex gap-1">
                    <SwapOwnerDialog
                      {...shared}
                      holders={known}
                      owner={o}
                      title={title}
                      members={members}
                    />
                    {owners.length > 1 && (
                      <RemoveOwnerDialog {...shared} holders={known} owner={o} title={title} isYou={isYou} />
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

// One propose-owner-change round trip, shared by the three dialogs. A
// passkey owner's proposal is followed by their signing ceremony.
function useOwnerChange(
  safeId: string,
  hasPasskey: boolean,
  me: SigningPasskeyHandle | null,
  onPaired: () => void, // the change is on two networks: close this dialog
) {
  const tRoot = useTranslations();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProposalOutcome | null>(null);
  const stepUp = useStepUp(hasPasskey);
  const { finish } = useProposeAndSign(safeId, me);

  // The pair is impossible now: why, and the change that was refused (what
  // "Change on Gnosis only" sends again, flagged).
  const [pairBlocked, setPairBlocked] = useState<{ reason: PairImpossibleReason; change: OwnerChangeInput } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);

  function submit(change: OwnerChangeInput, gnosisOnly?: true) {
    setError(null);
    setNotice(null);
    const parsed = ProposeOwnerChangeSchema.safeParse({ safeId, change, ...(gnosisOnly ? { gnosisOnly } : {}) });
    if (!parsed.success) {
      setError(tRoot(parsed.error.issues[0]!.message as never));
      return;
    }
    startTransition(async () => {
      const res = await proposeOwnerChangeAction(parsed.data);
      // Not fresh enough: confirm identity, then the same change again.
      if (stepUp.check(res, () => submit(change, gnosisOnly))) return;
      // Refresh on errors too: the proposal may exist and be marked FAILED.
      router.refresh();
      if ("error" in res) {
        if (res.code === "pair_impossible") {
          setPairBlocked({ reason: res.reason, change });
          return;
        }
        setPairBlocked(null);
        // Celo can follow again: back to the pair, said as a notice.
        if (res.code === "pair_possible") setNotice(res.error);
        else setError(res.error);
        return;
      }
      setPairBlocked(null);
      const outcome = await finish(res);
      router.refresh();
      if (outcome.paired) onPaired();
      else setResult(outcome);
    });
  }

  function submitGnosisOnly() {
    if (pairBlocked) submit(pairBlocked.change, true);
  }

  function reset() {
    setError(null);
    setNotice(null);
    setResult(null);
    setPairBlocked(null);
  }

  return {
    pending: pending || stepUp.pending,
    error,
    notice,
    result,
    pairBlocked: pairBlocked?.reason ?? null,
    submit,
    submitGnosisOnly,
    reset,
    stepUp,
  };
}

// Footer + body pieces every owner dialog shares.
function ChangeDialogBody({
  chainId,
  threshold,
  flow,
  children,
}: {
  chainId: number;
  threshold: number;
  flow: ReturnType<typeof useOwnerChange>;
  children: React.ReactNode;
}) {
  const t = useTranslations("fund.safes.ownerChange");
  if (flow.result) {
    return (
      <ProposalResult
        chainId={chainId}
        executed={flow.result.executed}
        txHash={flow.result.txHash}
        threshold={threshold}
        unsigned={flow.result.unsigned}
        signUrl={flow.result.signUrl}
        error={flow.result.error}
      />
    );
  }
  return (
    <div className="space-y-4">
      {/* The warning is about the change as it was sent: frozen while it shows. */}
      <fieldset disabled={flow.pairBlocked !== null} className="min-w-0 space-y-4">
        {children}
      </fieldset>
      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        {t("needsSignatures", { threshold })}
      </p>
      {flow.pairBlocked && (
        <PairBlockedNotice reason={flow.pairBlocked} pending={flow.pending} onGnosisOnly={flow.submitGnosisOnly} />
      )}
      {flow.notice && (
        <Alert>
          <Info className="size-4" />
          <AlertDescription>{flow.notice}</AlertDescription>
        </Alert>
      )}
      {flow.error && (
        <Alert variant="destructive">
          <AlertDescription>{flow.error}</AlertDescription>
        </Alert>
      )}
      {flow.stepUp.dialog}
    </div>
  );
}

function ChangeDialogFooter({
  flow,
  onClose,
  onSubmit,
  disabled,
  confirmLabel,
  destructive,
}: {
  flow: ReturnType<typeof useOwnerChange>;
  onClose: () => void;
  onSubmit: () => void;
  disabled?: boolean;
  confirmLabel: string;
  destructive?: boolean;
}) {
  const tRoot = useTranslations();
  return (
    <DialogFooter>
      {flow.result ? (
        <Button type="button" variant="ghost" onClick={onClose}>
          {tRoot("common.close")}
        </Button>
      ) : (
        <>
          <Button type="button" variant="ghost" onClick={onClose} disabled={flow.pending}>
            {tRoot("common.cancel")}
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "default"}
            onClick={onSubmit}
            disabled={flow.pending || disabled}
          >
            {flow.pending && <Loader2 className="size-4 animate-spin" />}
            {confirmLabel}
          </Button>
        </>
      )}
    </DialogFooter>
  );
}

function AddOwnerDialog({
  safeId,
  chainId,
  threshold,
  owners,
  hasPasskey,
  me,
  holders,
  options,
  members,
}: Shared & { holders: Holders; options: MemberOption[]; members: MemberOption[] }) {
  const t = useTranslations("fund.safes.ownerChange");
  const [open, setOpen] = useState(false);
  const initialMode = () => (options.length > 0 ? ("member" as const) : ("external" as const));
  const [value, setValue] = useState<NewOwner>(() => emptyNewOwner(initialMode()));
  const [newThreshold, setNewThreshold] = useState(threshold);
  const total = owners.length + 1;
  const flow = useOwnerChange(safeId, hasPasskey, me, () => {
    setOpen(false);
    setValue(emptyNewOwner(initialMode()));
    setNewThreshold(threshold);
  });

  function onOpenChange(next: boolean) {
    if (flow.pending) return;
    setOpen(next);
    if (!next) {
      setValue(emptyNewOwner(initialMode()));
      setNewThreshold(threshold);
      flow.reset();
    }
  }

  const rule = newOwnerRule(value);
  const violation = rule
    ? ownerRuleViolation(
        [...owners.map((o) => ruleOwnerOf(o, holders)), rule],
        clampThreshold(newThreshold, total),
      )
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline">
            <UserPlus className="size-4" />
            {t("addTrigger")}
          </Button>
        }
      />
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("addTitle")}</DialogTitle>
          <DialogDescription>{t("addDescription")}</DialogDescription>
        </DialogHeader>
        <ChangeDialogBody chainId={chainId} threshold={threshold} flow={flow}>
          <NewOwnerFields
            value={value}
            onChange={setValue}
            options={options}
            members={members}
            disabled={flow.pending}
          />
          <ThresholdStepper
            id={`add-owner-threshold-${safeId}`}
            value={newThreshold}
            total={total}
            onChange={setNewThreshold}
            disabled={flow.pending}
          />
          <RecoveryRulesNote violation={violation} teamOwners={legacyCount(owners) + owners.filter((o) => o.kind === "PASSKEY").length + (value.mode === "member" ? 1 : 0)} />
          {legacyCount(owners) > 0 && (
            <CustodyNote threshold={clampThreshold(newThreshold, total)} memberOwners={legacyCount(owners)} />
          )}
        </ChangeDialogBody>
        <ChangeDialogFooter
          flow={flow}
          onClose={() => onOpenChange(false)}
          onSubmit={() =>
            flow.submit({
              kind: "ADD_OWNER",
              threshold: clampThreshold(newThreshold, total),
              ...newOwnerChange(value),
            })
          }
          disabled={!newOwnerReady(value) || violation !== null}
          confirmLabel={t("addConfirm")}
        />
      </DialogContent>
    </Dialog>
  );
}

// Replace one owner with another, in one Safe transaction.
function SwapOwnerDialog({
  safeId,
  chainId,
  threshold,
  owners,
  hasPasskey,
  me,
  holders,
  owner,
  title,
  members,
}: Shared & { holders: Holders; owner: OwnerRow; title: string; members: MemberOption[] }) {
  const t = useTranslations("fund.safes.owners.swap");
  const [open, setOpen] = useState(false);
  const rest = owners.filter((o) => !sameAddress(o.address, owner.address));
  // Members who are not owners once this one is gone (never the same key again).
  const options = members.filter(
    (m) =>
      !sameAddress(owner.address, m.passkeyAddress) &&
      !rest.some(
        (o) =>
          (o.userId && o.userId === m.userId) ||
          sameAddress(o.address, m.signerAddress) ||
          sameAddress(o.address, m.passkeyAddress),
      ),
  );
  const initialMode = () => (options.length > 0 ? ("member" as const) : ("external" as const));
  const [value, setValue] = useState<NewOwner>(() => emptyNewOwner(initialMode()));
  const flow = useOwnerChange(safeId, hasPasskey, me, () => {
    setOpen(false);
    setValue(emptyNewOwner(initialMode()));
  });

  function onOpenChange(next: boolean) {
    if (flow.pending) return;
    setOpen(next);
    if (!next) {
      setValue(emptyNewOwner(initialMode()));
      flow.reset();
    }
  }

  // As the server judges it: a Safe that already breaks the rules may still
  // be changed when the change makes nothing worse.
  const rule = newOwnerRule(value);
  const check = rule
    ? checkOwnerChange(
        { owners: owners.map((o) => ruleOwnerOf(o, holders)), threshold },
        { owners: [...rest.map((o) => ruleOwnerOf(o, holders)), rule], threshold },
      )
    : null;
  const violation = check && !check.ok ? check.violation : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm" variant="ghost">
            <Repeat className="size-4" />
            {t("trigger")}
          </Button>
        }
      />
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="pr-6 break-words">{t("title", { owner: title })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <ChangeDialogBody chainId={chainId} threshold={threshold} flow={flow}>
          <div className="space-y-1 rounded-lg bg-muted/40 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t("current")}</p>
            <p className="font-mono text-xs break-all">{owner.address}</p>
          </div>
          <NewOwnerFields
            value={value}
            onChange={setValue}
            options={options}
            members={members}
            disabled={flow.pending}
          />
          <RecoveryRulesNote
            violation={violation}
            teamOwners={rest.filter((o) => o.kind !== "EXTERNAL").length + (value.mode === "member" ? 1 : 0)}
          />
        </ChangeDialogBody>
        <ChangeDialogFooter
          flow={flow}
          onClose={() => onOpenChange(false)}
          onSubmit={() =>
            flow.submit({ kind: "SWAP_OWNER", oldOwner: owner.address, ...newOwnerChange(value) })
          }
          disabled={!newOwnerReady(value) || violation !== null}
          confirmLabel={t("confirm")}
        />
      </DialogContent>
    </Dialog>
  );
}

function RemoveOwnerDialog({
  safeId,
  chainId,
  threshold,
  owners,
  hasPasskey,
  me,
  owner,
  title,
  isYou,
  holders,
}: Shared & { owner: OwnerRow; title: string; isYou: boolean; holders: Holders }) {
  const t = useTranslations("fund.safes.ownerChange");
  const remaining = owners.length - 1;
  const initial = clampThreshold(threshold, remaining);
  const [open, setOpen] = useState(false);
  const [newThreshold, setNewThreshold] = useState(initial);
  const mustDrop = threshold > remaining;
  const rest = owners.filter((o) => !sameAddress(o.address, owner.address));
  const violation = ownerRuleViolation(
    rest.map((o) => ruleOwnerOf(o, holders)),
    clampThreshold(newThreshold, remaining),
  );
  const flow = useOwnerChange(safeId, hasPasskey, me, () => {
    setOpen(false);
    setNewThreshold(initial);
  });

  function onOpenChange(next: boolean) {
    if (flow.pending) return;
    setOpen(next);
    if (!next) {
      setNewThreshold(initial);
      flow.reset();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
          >
            <UserMinus className="size-4" />
            {t("removeTrigger")}
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-6 break-words">{t("removeTitle", { owner: title })}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t("removeDescription", { address: owner.address })}
          </DialogDescription>
        </DialogHeader>
        <ChangeDialogBody chainId={chainId} threshold={threshold} flow={flow}>
          {mustDrop && (
            <Alert variant="warning">
              <AlertDescription>
                {t("thresholdMustDrop", { threshold: remaining, remaining })}
              </AlertDescription>
            </Alert>
          )}
          {isYou && (
            <Alert variant="warning">
              <AlertDescription>{t("removeSelf")}</AlertDescription>
            </Alert>
          )}
          <ThresholdStepper
            id={`remove-owner-threshold-${safeId}-${owner.address}`}
            value={newThreshold}
            total={remaining}
            onChange={setNewThreshold}
            disabled={flow.pending}
          />
          <RecoveryRulesNote violation={violation} teamOwners={rest.filter((o) => o.kind !== "EXTERNAL").length} />
          {legacyCount(rest) > 0 && (
            <CustodyNote threshold={clampThreshold(newThreshold, remaining)} memberOwners={legacyCount(rest)} />
          )}
        </ChangeDialogBody>
        <ChangeDialogFooter
          flow={flow}
          onClose={() => onOpenChange(false)}
          onSubmit={() =>
            flow.submit({
              kind: "REMOVE_OWNER",
              address: owner.address,
              threshold: clampThreshold(newThreshold, remaining),
            })
          }
          disabled={violation !== null}
          confirmLabel={t("removeConfirm")}
          destructive
        />
      </DialogContent>
    </Dialog>
  );
}

function ChangeThresholdDialog({
  safeId,
  chainId,
  threshold,
  owners,
  hasPasskey,
  me,
  holders,
}: Shared & { holders: Holders }) {
  const t = useTranslations("fund.safes.ownerChange");
  const [open, setOpen] = useState(false);
  const [newThreshold, setNewThreshold] = useState(threshold);
  const value = clampThreshold(newThreshold, owners.length);
  const violation = ownerRuleViolation(owners.map((o) => ruleOwnerOf(o, holders)), value);
  const flow = useOwnerChange(safeId, hasPasskey, me, () => {
    setOpen(false);
    setNewThreshold(threshold);
  });

  function onOpenChange(next: boolean) {
    if (flow.pending) return;
    setOpen(next);
    if (!next) {
      setNewThreshold(threshold);
      flow.reset();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline">
            <SlidersHorizontal className="size-4" />
            {t("thresholdTrigger")}
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("thresholdTitle")}</DialogTitle>
          <DialogDescription>{t("thresholdDescription")}</DialogDescription>
        </DialogHeader>
        <ChangeDialogBody chainId={chainId} threshold={threshold} flow={flow}>
          <ThresholdStepper
            id={`change-threshold-${safeId}`}
            value={value}
            total={owners.length}
            onChange={setNewThreshold}
            disabled={flow.pending}
          />
          <RecoveryRulesNote violation={violation} teamOwners={owners.filter((o) => o.kind !== "EXTERNAL").length} />
          {legacyCount(owners) > 0 && (
            <CustodyNote threshold={value} memberOwners={legacyCount(owners)} />
          )}
        </ChangeDialogBody>
        <ChangeDialogFooter
          flow={flow}
          onClose={() => onOpenChange(false)}
          onSubmit={() => flow.submit({ kind: "CHANGE_THRESHOLD", threshold: value })}
          disabled={value === threshold || violation !== null}
          confirmLabel={t("thresholdConfirm")}
        />
      </DialogContent>
    </Dialog>
  );
}
