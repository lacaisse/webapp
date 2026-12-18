// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import {
  AlertTriangle,
  Ban,
  Check,
  Circle,
  Fingerprint,
  Info,
  Undo2,
  Loader2,
  PenLine,
  RotateCcw,
  Wallet,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useFormatter, useNow, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { decideSigning } from "@/components/safe-signing/decide";
import { LazySignTxDialog } from "@/components/safe-signing/lazy";
import { TxFacts } from "@/components/safe-signing/tx-facts";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { CELO_CHAIN_ID, chainLabel } from "@/services/safe/config";
import type { PairSideView } from "@/services/safe/paired";
import {
  proposeRejectionAction,
  retryExecutionAction,
  signTransactionAction,
  withdrawProposalAction,
} from "@/services/safe/admin-actions";
import { withdrawRight } from "@/services/safe/withdraw-rule";

import type { SafeTxView } from "../data";
import {
  CHECK_UNAVAILABLE_PREFIX,
  TX_SERVICE_PREFIX,
  conversionExpired,
  sameAddress,
  shortAddress,
  summaryLine,
} from "../format";
import { useStepUp } from "@/components/reauth-dialog";
import { signTxActions, usePairReport, useProposeAndSign } from "../passkey-hooks";
import {
  hasGnosisOnlyScope,
  isLoneOwnerChange,
  refusesApproval,
  rowErrorKind,
  wholePairWithdrawRight,
  type PairSigner,
  type RowErrorKind,
} from "../pair-rules";
import { SigningHostNote, transactionUrlOf, useSigningLinks } from "../signing-host";
import type { OwnerRow } from "./owners-card";

// How the viewer owns Safes in this fund: the addresses that are theirs
// (passkey signer contract and/or legacy server key) and the passkey handle
// for the signing ceremony.
export type ViewerOwner = {
  addresses: string[];
  passkey: SigningPasskeyHandle | null;
};
import { MatchChanges, PairSign, type PairSignSide } from "./pair-sign";
import { TxDetails } from "./tx-details";
import { TxKindIcon } from "./tx-kind-icon";

// One open Safe transaction: what it does, who proposed it, and — the point
// of the whole page — one chip per current owner saying whether they signed,
// when and where.
export function PendingTxCard({
  safeId,
  chainId,
  tx,
  owners,
  threshold,
  viewer,
  tokenSymbol,
  names,
  safeWalletTxHref,
  canAct,
  rejectionProposed,
  nextNonce,
  hasPasskey,
  currentUserId,
  isFundOwner,
  configBlocked,
  pair,
  accountOnBothChains = false,
}: {
  nextNonce: number | null; // lowest open nonce — the one the Safe runs next
  hasPasskey: boolean;
  currentUserId: string;
  isFundOwner: boolean; // fund OWNER role: may withdraw while nobody else signed
  configBlocked: boolean; // configuration drift or a differing address: nothing executes
  safeId: string;
  chainId: number; // the Safe's chain (the facts read it from tx.raw)
  tx: SafeTxView;
  owners: OwnerRow[];
  threshold: number;
  viewer: ViewerOwner;
  tokenSymbol: string | null;
  names: Record<string, string>;
  safeWalletTxHref: string | null;
  canAct: boolean;
  rejectionProposed: boolean;
  pair?: PairSideView[]; // a change on Gnosis and Celo: both sides
  // The account is active on Gnosis and Celo (no chain read: the rows' status).
  accountOnBothChains?: boolean;
}) {
  const t = useTranslations("fund.safes");
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const router = useRouter();
  const [retrying, startRetry] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const stepUp = useStepUp(hasPasskey);
  const showPair = usePairReport();

  const signatureFor = (address: string) =>
    tx.signatures.find((s) => sameAddress(s.ownerAddress, address));
  const signedOwners = owners.filter((o) => signatureFor(o.address));
  const missing = owners.filter((o) => !signatureFor(o.address));
  const signedCount = signedOwners.length;

  // The owner row the viewer signs as: their passkey first, else their
  // legacy server key (both may be owners mid-migration). A replaced passkey
  // the Safe still lists signs too: the server hands over that key.
  const mine = owners.filter((o) => viewer.addresses.some((a) => sameAddress(a, o.address)));
  const me = mine.find((o) => !signatureFor(o.address)) ?? mine[0];
  // A row that does not match its proposal is never signed or retried.
  const blocked = tx.check.state === "mismatch";
  // A stale match or a lone change on a two-network account is only withdrawn
  // or rejected; never approved or retried.
  // A lone change is known before anyone tried to sign it (the server's own
  // rule, services/safe/pair-scope.ts): nothing stored on the row yet.
  const lone =
    tx.status === "PENDING" &&
    isLoneOwnerChange({
      kind: tx.kind,
      pairId: tx.pairId,
      summary: tx.summary,
      onGnosisRow: chainId !== CELO_CHAIN_ID,
      accountOnBothChains,
    });
  const rowError = rowErrorKind(tx.errorMessage) ?? (lone ? "change_one_chain" : null);
  const noApprove = refusesApproval(rowError);
  const canSign =
    canAct && !blocked && !noApprove && tx.status === "PENDING" && Boolean(me) && !signatureFor(me!.address);
  // Withdraw deletes a proposal nobody ran (services/safe/withdraw-rule.ts):
  // the proposer always; an owner of the Safe or a fund OWNER only while
  // nobody but the proposer signed. The server decides again. A paired
  // change is withdrawn whole or not at all: the button shows only when every
  // side still open allows it (each side's own signatures; paired changes
  // start from equal signer sets, so owning this Safe means owning the
  // other). Sides that ran or were replaced do not count; Reject stays.
  const withdrawOn = (status: string, signerUserIds: (string | null)[]) =>
    canAct && (status === "PENDING" || status === "FAILED")
      ? withdrawRight({
          userId: currentUserId,
          proposerId: tx.proposedBy?.id ?? null,
          isSafeOwner: mine.length > 0,
          isFundOwner,
          signerUserIds,
        })
      : null;
  const withdrawAs =
    pair && pair.length > 1
      ? wholePairWithdrawRight(
          pair.map((s) =>
            s.transactionId === tx.id
              ? { status: tx.status, right: withdrawOn(tx.status, tx.signatures.map((x) => x.userId)) }
              : { status: s.status, right: withdrawOn(s.status, s.signerUserIds) },
          ),
        )
      : withdrawOn(tx.status, tx.signatures.map((s) => s.userId));
  const canWithdraw = withdrawAs !== null;
  const canReject =
    canAct &&
    tx.kind !== "REJECTION" &&
    !rejectionProposed &&
    (tx.status === "PENDING" || tx.status === "FAILED");
  const waitingExternalOnly =
    tx.status === "PENDING" &&
    signedCount < threshold &&
    missing.length > 0 &&
    missing.every((o) => o.kind === "EXTERNAL");

  const line = summaryLine(tx.summary, t, tokenSymbol, { names, kind: tx.kind });
  const decoded = tx.check.decoded;
  // What the signature commits to, decoded from the raw fields on the server
  // for this view (the signing dialog decodes again in the browser).
  const facts = tx.raw ? (
    <TxFacts
      raw={tx.raw}
      safeTxHash={tx.safeTxHash}
      decoded={decoded}
      ctx={tx.ctx}
      labels={names}
      failed={blocked}
      currentThreshold={threshold}
    />
  ) : null;
  // A paired change. This card's side is taken from the card itself; paired
  // changes start from equal signer sets, so the viewer's way of signing here
  // holds on the other network too.
  const signer: PairSigner = !me ? null : me.kind === "PASSKEY" ? "passkey" : "server_key";
  const sides: PairSignSide[] | null =
    pair && pair.length > 1
      ? pair.map((s) =>
          s.transactionId === tx.id
            ? { ...s, status: tx.status, signatures: signedCount, threshold,
                signedByMe: Boolean(me && signatureFor(me.address)),
                noGas: tx.status === "PENDING" && rowError === "relayer_no_gas" }
            : { ...s, signedByMe: s.iSigned },
        )
      : null;
  const oneSideDone = Boolean(sides?.some((s) => s.status === "EXECUTED"));
  const relative = (iso: string) => format.relativeTime(new Date(iso), now);
  const absolute = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" });

  const onRetry = () => {
    setError(null);
    startRetry(async () => {
      const res = await retryExecutionAction({ safeId, transactionId: tx.id });
      if (stepUp.check(res, onRetry)) return;
      if ("error" in res) setError(res.error);
      router.refresh();
    });
  };

  return (
    <Card size="sm">
      <CardContent className="space-y-3">
        <div className="flex items-start gap-3">
          <TxKindIcon kind={tx.kind} />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium break-words">
                {t.has(`tx.kinds.${tx.kind}`) ? t(`tx.kinds.${tx.kind}` as never) : t("tx.kinds.UNKNOWN")}
              </span>
              {sides && <Badge variant="info">{t("celo.pair.badge")}</Badge>}
              {hasGnosisOnlyScope(tx.summary) && (
                <Badge variant="warning" data-testid="gnosis-only-badge">
                  {t("celo.gnosisOnly.badge")}
                </Badge>
              )}
              <span className="font-mono text-xs text-muted-foreground">
                {t("tx.nonce", { nonce: tx.nonce })}
              </span>
              {nextNonce != null && tx.nonce === nextNonce ? (
                <Badge variant="info">{t("tx.nextInLine")}</Badge>
              ) : nextNonce != null ? (
                <span className="text-xs text-muted-foreground">
                  {t("tx.waitsFor", { nonce: nextNonce })}
                </span>
              ) : null}
              {tx.status === "FAILED" && (
                <Badge variant="destructive">{t("tx.status.FAILED")}</Badge>
              )}
              {rejectionProposed && tx.kind !== "REJECTION" && (
                <Badge variant="warning">{t("tx.rejectionProposed")}</Badge>
              )}
              {conversionExpired(tx.summary, now) && (
                <Badge variant="destructive">{t("tx.details.orderExpired")}</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {tx.proposedBy
                ? t("tx.proposedBy", { name: tx.proposedBy.name })
                : t("tx.proposedExternally")}
              {" · "}
              <time
                dateTime={tx.createdAt}
                title={absolute(tx.createdAt)}
                suppressHydrationWarning
              >
                {relative(tx.createdAt)}
              </time>
            </p>
          </div>
        </div>

        <CheckBlock tx={tx} lone={lone} />
        {facts}
        <TxDetails line={line} note={tx.note} safeWalletTxHref={safeWalletTxHref} />
        <MatchChanges summary={tx.summary} names={names} />

        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">
            {t("tx.signatures", { count: signedCount, total: threshold })}
          </div>
          <ul className="flex flex-wrap gap-1.5">
            {owners.map((o) => {
              const sig = signatureFor(o.address);
              const isMe = Boolean(me && sameAddress(me.address, o.address));
              const name = isMe ? t("tx.youName", { name: o.displayName }) : o.displayName;
              if (!sig) {
                return (
                  <li
                    key={o.address}
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground ring-1 ring-border"
                    title={`${t("tx.notSigned")} · ${o.address}`}
                  >
                    <Circle className="size-3" />
                    {name}
                    <span className="font-mono">{shortAddress(o.address)}</span>
                  </li>
                );
              }
              const SourceIcon =
                sig.source === "SAFE_WALLET" ? Wallet : sig.source === "PASSKEY" ? Fingerprint : PenLine;
              return (
                <li
                  key={o.address}
                  className="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2.5 py-1 text-xs text-success ring-1 ring-success/25"
                  title={`${t("tx.signedAt", { date: absolute(sig.signedAt) })} · ${o.address}`}
                >
                  <Check className="size-3" />
                  <span className="font-medium">{name}</span>
                  <span className="font-mono text-success/80">{shortAddress(o.address)}</span>
                  {o.isFormerMember && (
                    <span className="text-warning" title={t("tx.formerMember")}>
                      <Info className="size-3" />
                    </span>
                  )}
                  <time
                    dateTime={sig.signedAt}
                    className="text-success/80"
                    suppressHydrationWarning
                  >
                    {relative(sig.signedAt)}
                  </time>
                  <span className="inline-flex items-center gap-0.5 text-success/80">
                    <SourceIcon className="size-3" />
                    {t(`tx.source.${sig.source}`)}
                  </span>
                </li>
              );
            })}
          </ul>
          {waitingExternalOnly && (
            <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              {t("tx.waitingExternal", {
                names: format.list(
                  missing.map((o) => o.displayName),
                  { type: "disjunction" },
                ),
              })}
            </p>
          )}
        </div>

        {tx.status === "FAILED" && tx.errorMessage && !blocked && !rowError && (
          <Alert variant="destructive">
            <AlertDescription className="break-words">{tx.errorMessage}</AlertDescription>
          </Alert>
        )}
        {tx.status === "PENDING" && tx.errorMessage?.startsWith(TX_SERVICE_PREFIX) && (
          <Alert variant="warning">
            <AlertDescription className="break-words">
              {t("tx.mirrorFailed", { error: tx.errorMessage.slice(TX_SERVICE_PREFIX.length).trim() })}
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {sides && (
          <PairSign
            sides={sides}
            signer={signer}
            names={names}
            hasPasskey={hasPasskey}
            canAct={canAct}
            ownSide={{
              transactionId: tx.id,
              shown: {
                transactionId: tx.id,
                raw: tx.raw,
                safeTxHash: tx.safeTxHash,
                kind: tx.kind,
                summary: tx.summary,
              },
              blocked: blocked || noApprove,
              serverKeyAction: (
                <ServerKeySignDialog
                  safeId={safeId}
                  tx={tx}
                  threshold={threshold}
                  names={names}
                  onError={setError}
                  hasPasskey={hasPasskey}
                  label={t("celo.pair.approveOn", { chain: chainLabel(tx.raw?.chainId ?? chainId) })}
                />
              ),
            }}
            onExecuted={(next) => showPair?.({ sides: next, signer })}
          />
        )}

        <div className="flex flex-wrap items-center gap-2">
          {tx.status === "EXECUTING" && (
            <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {t("tx.executing")}
            </span>
          )}
          {!sides && canSign && me && me.kind === "PASSKEY" && (
            <PasskeySignButton
              safeId={safeId}
              tx={tx}
              threshold={threshold}
              names={names}
              onError={setError}
            />
          )}
          {!sides && canSign && me && me.kind !== "PASSKEY" && (
            // A legacy owner signs with the server-held key (step-up gated),
            // after the same facts, decoded in this browser.
            <ServerKeySignDialog
              safeId={safeId}
              tx={tx}
              threshold={threshold}
              names={names}
              onError={setError}
              hasPasskey={hasPasskey}
            />
          )}
          {!sides && canAct && !blocked && !noApprove &&
            (tx.status === "FAILED" || (tx.status === "PENDING" && rowError === "relayer_no_gas")) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onRetry}
              disabled={retrying}
            >
              {retrying ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              {t("tx.retry")}
            </Button>
          )}
          {(canReject || rejectOpen) && (
            // Kept while open: proposing the rejection refreshes this card
            // (canReject turns false) while the dialog still has to say how
            // the signing ended.
            <RejectDialog
              open={rejectOpen}
              onOpenChange={setRejectOpen}
              safeId={safeId}
              tx={tx}
              threshold={threshold}
              line={line}
              hasPasskey={hasPasskey}
              passkey={me?.kind === "PASSKEY" ? viewer.passkey : null}
              paired={Boolean(sides)}
              oneSideDone={oneSideDone}
            />
          )}
          {canWithdraw && (
            <WithdrawDialog
              safeId={safeId}
              tx={tx}
              line={line}
              paired={Boolean(sides)}
              oneSideDone={oneSideDone}
              hasPasskey={hasPasskey}
            />
          )}
          {configBlocked && tx.status === "PENDING" && (
            <span className="text-xs text-destructive">{t("tx.configBlocked")}</span>
          )}
          {!sides && !canSign && me && tx.status === "PENDING" && signatureFor(me.address) && (
            <span className="text-xs text-muted-foreground">
              {t("tx.youSigned")}
            </span>
          )}
        </div>
        {stepUp.dialog}
      </CardContent>
    </Card>
  );
}

// What the check of this row says, above the facts: a red block when the
// raw fields do not match the proposal (only Reject / Withdraw remain), a
// note when it could not be checked now.
function CheckBlock({ tx, lone }: { tx: SafeTxView; lone: boolean }) {
  const t = useTranslations("fund.safes.verify");
  if (tx.check.state === "mismatch") {
    return (
      <Alert variant="destructive" data-testid="tx-mismatch">
        <AlertTriangle className="size-4" />
        <AlertTitle>{t("mismatchTitle")}</AlertTitle>
        <AlertDescription className="break-words">
          {t("mismatchBody", { reason: t(`reasons.${tx.check.reason}`) })}
        </AlertDescription>
      </Alert>
    );
  }
  if (tx.check.state === "unavailable") {
    return (
      <Alert variant="warning">
        <Info className="size-4" />
        <AlertTitle>{t("unavailableTitle")}</AlertTitle>
        <AlertDescription>{t("unavailableBody")}</AlertDescription>
      </Alert>
    );
  }
  if (tx.status === "PENDING" && tx.errorMessage?.startsWith(CHECK_UNAVAILABLE_PREFIX)) {
    return (
      <Alert variant="warning">
        <Info className="size-4" />
        <AlertDescription>{t("retryLater")}</AlertDescription>
      </Alert>
    );
  }
  const stored = tx.status === "PENDING" || tx.status === "FAILED" ? rowErrorKind(tx.errorMessage) : null;
  const kind = stored ?? (lone ? "change_one_chain" : null);
  if (kind) return <RowErrorBlock kind={kind} />;
  return null;
}

// What the service stored on the row (stale match, lone change, empty relayer),
// in words: never the raw prefix.
function RowErrorBlock({ kind }: { kind: RowErrorKind }) {
  const t = useTranslations("fund.safes.errors");
  return (
    <Alert variant="warning" data-testid={`row-error-${kind}`}>
      <AlertTriangle className="size-4" />
      <AlertDescription>{t(kind)}</AlertDescription>
    </Alert>
  );
}

// Signing is final (a signature can't be withdrawn, only outvoted by a
// rejection). A passkey owner signs in the signing dialog: the browser asks
// the server for the transaction, decodes and hashes it itself, compares it
// with what this card shows and signs only the hash it computed.
export function PasskeySignButton({
  safeId,
  tx,
  threshold,
  names,
  onError,
}: {
  safeId: string;
  tx: SafeTxView;
  threshold: number;
  names: Record<string, string>;
  // Errors are shown on the card: after the refresh the user may no longer
  // be able to sign (signature stored, execution failed).
  onError: (message: string) => void;
}) {
  const t = useTranslations("fund.safes.tx");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const links = useSigningLinks();
  const actions = signTxActions(safeId, links);
  // Signing host on: Sign is a plain link (same tab) to the signing page.
  const hostUrl = transactionUrlOf(links, tx.id);
  if (links && hostUrl) {
    return (
      <>
        <Button
          nativeButton={false}
          size="sm"
          render={<a href={hostUrl} data-testid="sign-on-host" />}
        >
          <Fingerprint />
          {t("sign")}
        </Button>
        <SigningHostNote links={links} kind="sign" />
      </>
    );
  }
  return (
    <>
      <Button type="button" size="sm" onClick={() => setOpen(true)} data-testid="sign-open">
        <Fingerprint />
        {t("sign")}
      </Button>
      {open && (
        <LazySignTxDialog
          open
          transactionId={tx.id}
          shown={{
            transactionId: tx.id,
            raw: tx.raw,
            safeTxHash: tx.safeTxHash,
            kind: tx.kind,
            summary: tx.summary,
          }}
          prepare={actions.prepare}
          submit={actions.submit}
          labels={names}
          threshold={threshold}
          onFinished={(outcome) => {
            setOpen(false);
            if (outcome.kind === "closed") return;
            if (outcome.kind === "error") onError(outcome.error);
            router.refresh();
          }}
        />
      )}
    </>
  );
}

// A legacy owner (server-held key): the same facts, decoded and checked in
// this browser from the card's own raw fields, then the step-up gated action.
function ServerKeySignDialog({
  safeId,
  tx,
  threshold,
  names,
  onError,
  hasPasskey,
  label,
}: {
  safeId: string;
  tx: SafeTxView;
  threshold: number;
  names: Record<string, string>;
  hasPasskey: boolean;
  onError: (message: string) => void;
  label?: string; // on a paired change the button names the network
}) {
  const t = useTranslations("fund.safes.tx");
  const tv = useTranslations("fund.safes.verify");
  const tRoot = useTranslations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const stepUp = useStepUp(hasPasskey);

  const decision = useMemo(
    () =>
      open && tx.raw && tx.ctx
        ? decideSigning({
            prepared: {
              transactionId: tx.id,
              raw: tx.raw,
              safeTxHash: tx.safeTxHash,
              kind: tx.kind,
              summary: tx.summary,
              ctx: tx.ctx,
            },
            shown: { transactionId: tx.id, summary: tx.summary },
          })
        : null,
    [open, tx],
  );

  const onConfirm = () => {
    startTransition(async () => {
      const res = await signTransactionAction({ safeId, transactionId: tx.id });
      // Not fresh enough: confirm identity, then sign again.
      if (stepUp.check(res, onConfirm)) return;
      if ("error" in res) onError(res.error);
      // Refresh on errors too: the signature may be stored and the execution
      // marked FAILED with its reason.
      router.refresh();
      setOpen(false);
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(n) => {
        if (pending || stepUp.pending) return;
        setOpen(n);
      }}
    >
      <DialogTrigger
        render={
          <Button type="button" size="sm" data-pair-action={label ? true : undefined}>
            <PenLine />
            {label ?? t("sign")}
          </Button>
        }
      />
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("signTitle", { nonce: tx.nonce })}</DialogTitle>
          <DialogDescription>{tv("dialog.description")}</DialogDescription>
        </DialogHeader>
        {!decision || !tx.raw ? (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertDescription>{tv("dialog.blocked.invalid")}</AlertDescription>
          </Alert>
        ) : (
          <>
            {!decision.ok && (
              <Alert variant="destructive">
                <AlertTriangle className="size-4" />
                <AlertTitle>{tv("dialog.blockedTitle")}</AlertTitle>
                <AlertDescription className="break-words">
                  {tv(`dialog.blocked.${decision.reason}`, {
                    reason: decision.mismatch ? tv(`reasons.${decision.mismatch}`) : "",
                  })}
                </AlertDescription>
              </Alert>
            )}
            <TxFacts
              raw={tx.raw}
              safeTxHash={decision.decoded?.safeTxHash ?? tx.safeTxHash}
              decoded={decision.decoded}
              ctx={tx.ctx}
              labels={names}
              failed={!decision.ok}
              technicalOpen
              currentThreshold={threshold}
            />
            {decision.ok && (
              <p className="text-sm text-muted-foreground">{t("signDescription", { threshold })}</p>
            )}
          </>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
            {tRoot("common.cancel")}
          </Button>
          {decision?.ok && (
            <Button type="button" onClick={onConfirm} disabled={pending}>
              {pending ? <Loader2 className="size-4 animate-spin" /> : <PenLine className="size-4" />}
              {t("signConfirm")}
            </Button>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}

function RejectDialog({
  open,
  onOpenChange: setOpen,
  safeId,
  tx,
  threshold,
  line,
  hasPasskey,
  passkey,
  paired,
  oneSideDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  safeId: string;
  tx: SafeTxView;
  threshold: number;
  line: string;
  hasPasskey: boolean;
  passkey: SigningPasskeyHandle | null;
  paired: boolean;
  oneSideDone: boolean;
}) {
  const t = useTranslations("fund.safes.tx");
  const tPair = useTranslations("fund.safes.celo.pair");
  const tRoot = useTranslations();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // The rejection exists but the proposer closed the signing dialog.
  const [unsigned, setUnsigned] = useState(false);
  const [signUrl, setSignUrl] = useState<string | null>(null);
  const links = useSigningLinks();
  const tHost = useTranslations("fund.safes.signingHost");
  const tv = useTranslations("fund.safes.verify");
  const stepUp = useStepUp(hasPasskey);
  const { finish } = useProposeAndSign(safeId, passkey);

  const onConfirm = () => {
    setError(null);
    startTransition(async () => {
      const res = await proposeRejectionAction({ safeId, transactionId: tx.id });
      if (stepUp.check(res, onConfirm)) return;
      if ("error" in res) {
        router.refresh();
        setError(res.error);
        return;
      }
      // A passkey proposer signs the rejection right away.
      const outcome = await finish(res);
      router.refresh();
      if (outcome.paired) {
        setOpen(false);
        return;
      }
      if (outcome.error) {
        setError(outcome.error);
        return;
      }
      if (outcome.unsigned) {
        setUnsigned(true);
        setSignUrl(outcome.signUrl);
        return;
      }
      setOpen(false);
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(n) => {
        if (pending || stepUp.pending) return;
        setOpen(n);
        if (!n) {
          setError(null);
          setUnsigned(false);
          setSignUrl(null);
        }
      }}
    >
      <DialogTrigger
        render={
          <Button type="button" size="sm" variant="ghost">
            <Ban />
            {t("reject")}
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("rejectTitle", { nonce: tx.nonce })}</DialogTitle>
          <DialogDescription>{line}</DialogDescription>
        </DialogHeader>
        {paired && oneSideDone && !unsigned && <OneSideDone />}
        {unsigned ? (
          <Alert variant="warning">
            <AlertDescription>
              {tv("closedUnsigned")}
              {signUrl && links && (
                <a href={signUrl} className="mt-1 block text-xs underline underline-offset-2" data-testid="sign-on-host-link">
                  {tHost("signLink", { host: links.host })}
                </a>
              )}
            </AlertDescription>
          </Alert>
        ) : (
          <p className="text-sm text-muted-foreground">
            {paired ? tPair("rejectBoth") : t("rejectDescription", { nonce: tx.nonce, threshold })}
          </p>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setOpen(false)}
            disabled={pending}
          >
            {unsigned ? tRoot("common.close") : tRoot("common.cancel")}
          </Button>
          {!unsigned && (
          <Button
            type="button"
            variant="destructive"
            onClick={onConfirm}
            disabled={pending}
          >
            {pending ? <Loader2 className="size-4 animate-spin" /> : <Ban className="size-4" />}
            {t("rejectConfirm")}
          </Button>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}

// Delete an open proposal (review S9). Not a Safe transaction: nothing is
// signed or executed, the nonce is simply free again. Anyone but the
// proposer confirms a recent sign-in first (the action asks).
function WithdrawDialog({
  safeId,
  tx,
  line,
  paired,
  oneSideDone,
  hasPasskey,
}: {
  safeId: string;
  tx: SafeTxView;
  line: string;
  paired: boolean;
  oneSideDone: boolean;
  hasPasskey: boolean;
}) {
  const t = useTranslations("fund.safes.tx");
  const tPair = useTranslations("fund.safes.celo.pair");
  const showPair = usePairReport();
  const tRoot = useTranslations();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [mirrored, setMirrored] = useState(false);
  const stepUp = useStepUp(hasPasskey);

  const onConfirm = () => {
    setError(null);
    startTransition(async () => {
      const res = await withdrawProposalAction({ safeId, transactionId: tx.id });
      if (stepUp.check(res, onConfirm)) return;
      if ("error" in res) {
        setError(res.error);
        return;
      }
      // Both networks, mirrored to Safe{Wallet}: told per network by the host
      // (this card goes away with the refresh).
      if (showPair && res.sides && res.mirrored) {
        setOpen(false);
        showPair({ withdrawn: res.sides, mirrored: res.mirrored, signer: null });
        router.refresh();
        return;
      }
      if (res.mirrored) {
        setMirrored(true);
        return;
      }
      setOpen(false);
      router.refresh();
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(n) => {
        if (pending) return;
        setOpen(n);
        if (!n) {
          setError(null);
          if (mirrored) router.refresh();
          setMirrored(false);
        }
      }}
    >
      <DialogTrigger
        render={
          <Button type="button" size="sm" variant="ghost">
            <Undo2 />
            {t("withdraw")}
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("withdrawTitle", { nonce: tx.nonce })}</DialogTitle>
          <DialogDescription>{line}</DialogDescription>
        </DialogHeader>
        {mirrored ? (
          <Alert variant="warning">
            <AlertDescription>{t("withdrawMirrored")}</AlertDescription>
          </Alert>
        ) : (
          <p className="text-sm text-muted-foreground">
            {paired ? tPair("withdrawBoth") : t("withdrawDescription")}
          </p>
        )}
        {paired && oneSideDone && !mirrored && <OneSideDone />}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          {mirrored ? (
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              {tRoot("common.close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setOpen(false)}
                disabled={pending}
              >
                {tRoot("common.cancel")}
              </Button>
              <Button type="button" onClick={onConfirm} disabled={pending || stepUp.pending}>
                {pending ? <Loader2 className="size-4 animate-spin" /> : <Undo2 className="size-4" />}
                {t("withdrawConfirm")}
              </Button>
            </>
          )}
        </DialogFooter>
        {stepUp.dialog}
      </DialogContent>
    </Dialog>
  );
}

// Stopping a change that already ran on the other network leaves them unequal.
function OneSideDone() {
  const t = useTranslations("fund.safes.celo.pair");
  return (
    <Alert variant="warning">
      <AlertTriangle className="size-4" />
      <AlertDescription>{t("withdrawOneWarning")}</AlertDescription>
    </Alert>
  );
}
