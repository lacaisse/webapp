// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import { AlertTriangle, Fingerprint, Loader2, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { hasGnosisOnlyScope } from "@/services/safe/pair-scope";
import {
  assertSigningChallenge,
  ceremonyErrorMessage,
  isCeremonyCancelled,
} from "@/services/safe/passkey-client";

import { decideSigning, type PreparedTx, type ShownTx, type SigningDecision } from "./decide";
import { TxFacts } from "./tx-facts";

// The signing dialog: asks the server for the transaction (prepare), decodes
// and hashes it in this browser, stops with a red message when anything does
// not match, and otherwise shows the facts. Only a click on Sign starts the
// WebAuthn ceremony, whose challenge is the hash computed here. Takes the
// prepare and submit functions as props and reads no fund context, so a
// separate signing host can reuse it.

export type SignTxPrepared = { ok: true; key: SigningPasskeyHandle } & PreparedTx;
export type SignTxPrepareResult = { error: string } | SignTxPrepared;
export type SignTxSubmitResult = { error: string } | { ok: true; executed: boolean; txHash: string | null };

export type SignTxOutcome =
  | { kind: "signed"; executed: boolean; txHash: string | null }
  | { kind: "closed" } // closed without signing (also after a refusal)
  | { kind: "error"; error: string }; // the server refused the signature

export type SignTxDialogProps = {
  open: boolean;
  transactionId: string;
  // What the page showed; the dialog stops if the server's answer differs.
  shown: ShownTx;
  prepare: (transactionId: string) => Promise<SignTxPrepareResult>;
  submit: (a: { transactionId: string; response: AuthenticationResponseJSON }) => Promise<SignTxSubmitResult>;
  // Called once per opening, when the dialog is done; the caller closes it.
  onFinished: (outcome: SignTxOutcome) => void;
  // lowercased address → a name typed by a person (shown as such)
  labels?: Record<string, string>;
  threshold?: number | null;
};

type State =
  | { step: "loading" }
  | { step: "error"; error: string }
  | { step: "blocked"; prepared: SignTxPrepared; decision: SigningDecision & { ok: false } }
  | {
      step: "ready";
      prepared: SignTxPrepared;
      decision: SigningDecision & { ok: true };
      signing: boolean;
      error: string | null;
    };

export function SignTxDialog(props: SignTxDialogProps) {
  // The body decides what a close (Escape, outside click, X) means.
  const closeRef = useRef<(() => void) | null>(null);
  // A fresh body per opening: the state of a previous transaction never shows.
  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) closeRef.current?.();
      }}
    >
      {props.open && <SignTxBody key={props.transactionId} {...props} closeRef={closeRef} />}
    </Dialog>
  );
}

function SignTxBody({
  transactionId,
  shown,
  prepare,
  submit,
  onFinished,
  labels,
  threshold,
  closeRef,
}: SignTxDialogProps & { closeRef: { current: (() => void) | null } }) {
  const t = useTranslations("fund.safes.verify");
  const [state, setState] = useState<State>({ step: "loading" });
  const finished = useRef(false);

  const finish = (outcome: SignTxOutcome) => {
    if (finished.current) return;
    finished.current = true;
    onFinished(outcome);
  };

  const signing = state.step === "ready" && state.signing;
  useEffect(() => {
    closeRef.current = () => {
      if (!signing) finish({ kind: "closed" });
    };
    return () => {
      closeRef.current = null;
    };
  });

  useEffect(() => {
    let live = true;
    prepare(transactionId).then(
      (prepared) => {
        if (!live) return;
        if ("error" in prepared) {
          setState({ step: "error", error: prepared.error });
          return;
        }
        const decision = decideSigning({ prepared, shown });
        setState(
          decision.ok
            ? { step: "ready", prepared, decision, signing: false, error: null }
            : { step: "blocked", prepared, decision },
        );
      },
      () => live && setState({ step: "error", error: t("dialog.loadFailed") }),
    );
    return () => {
      live = false;
    };
    // One preparation per opening (the body is keyed by the transaction).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Kept synchronous up to the WebAuthn call: Safari only allows the
  // ceremony inside the click's user gesture (signPrepared calls it first).
  const onSign = () => {
    if (state.step !== "ready" || state.signing) return;
    const { prepared, decision } = state;
    setState({ ...state, signing: true, error: null });
    signPrepared({ prepared, decision, assert: assertSigningChallenge, submit }).then(
      (r) => {
        if (r.kind === "outcome") {
          finish(r.outcome);
          return;
        }
        setState({
          ...state,
          signing: false,
          error: isCeremonyCancelled(r.error) ? null : ceremonyErrorMessage(r.error, t("dialog.ceremonyFailed")),
        });
      },
      () => finish({ kind: "error", error: t("dialog.submitFailed") }),
    );
  };

  const nonce = state.step === "ready" || state.step === "blocked" ? state.prepared.raw.nonce : null;

  return (
    <DialogContent
      className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
      showCloseButton={!signing}
    >
      <DialogHeader>
        <DialogTitle>
          {nonce !== null ? t("dialog.title", { nonce }) : t("dialog.titleLoading")}
        </DialogTitle>
        <DialogDescription>{t("dialog.description")}</DialogDescription>
      </DialogHeader>

      <SignTxView
        state={state}
        labels={labels}
        threshold={threshold}
        onClose={() => finish({ kind: "closed" })}
        onSign={onSign}
      />
    </DialogContent>
  );
}

/**
 * Sign with the challenge the dialog computed (decision.challenge, from the
 * hash recomputed in this browser), never with a hash the server sent. The
 * ceremony is started before the first await, inside the click's gesture.
 */
export async function signPrepared(a: {
  prepared: SignTxPrepared;
  decision: SigningDecision & { ok: true };
  assert: (key: SigningPasskeyHandle, challenge: string) => Promise<AuthenticationResponseJSON>;
  submit: SignTxDialogProps["submit"];
}): Promise<{ kind: "outcome"; outcome: SignTxOutcome } | { kind: "ceremonyFailed"; error: unknown }> {
  const ceremony = a.assert(a.prepared.key, a.decision.challenge);
  let response: AuthenticationResponseJSON;
  try {
    response = await ceremony;
  } catch (error) {
    return { kind: "ceremonyFailed", error };
  }
  const res = await a.submit({ transactionId: a.prepared.transactionId, response });
  return {
    kind: "outcome",
    outcome: "error" in res ? { kind: "error", error: res.error } : { kind: "signed", executed: res.executed, txHash: res.txHash },
  };
}

export type SignTxViewState = State;

/**
 * What the dialog shows in each state, with its buttons. A blocked
 * transaction has no Sign button; only "ready" offers it.
 */
export function SignTxView({
  state,
  labels,
  threshold,
  onClose,
  onSign,
}: {
  state: State;
  labels?: Record<string, string>;
  threshold?: number | null;
  onClose: () => void;
  onSign: () => void;
}) {
  const t = useTranslations("fund.safes.verify");
  const signing = state.step === "ready" && state.signing;
  const currentThreshold =
    state.step === "ready" || state.step === "blocked" ? (state.prepared.currentThreshold ?? threshold ?? null) : null;
  return (
    <>
      {state.step === "loading" && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" />
          {t("dialog.loading")}
        </p>
      )}

      {state.step === "error" && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertDescription className="break-words">{state.error}</AlertDescription>
        </Alert>
      )}

      {state.step === "blocked" && (
        <>
          <Alert variant="destructive" data-testid="sign-blocked">
            <AlertTriangle className="size-4" />
            <AlertTitle>{t("dialog.blockedTitle")}</AlertTitle>
            <AlertDescription className="break-words">
              {t(`dialog.blocked.${state.decision.reason}`, {
                reason: state.decision.mismatch ? t(`reasons.${state.decision.mismatch}`) : "",
              })}
            </AlertDescription>
          </Alert>
          <TxFacts
            raw={state.prepared.raw}
            safeTxHash={state.decision.decoded?.safeTxHash ?? state.prepared.safeTxHash}
            decoded={state.decision.decoded}
            ctx={state.prepared.ctx}
            labels={labels}
            currentThreshold={currentThreshold}
            failed
          />
        </>
      )}

      {state.step === "ready" && (
        <>
          {hasGnosisOnlyScope(state.prepared.summary) && (
            <Alert variant="warning" data-testid="sign-gnosis-only">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t("dialog.gnosisOnlyTitle")}</AlertTitle>
              <AlertDescription>{t("dialog.gnosisOnlyBody")}</AlertDescription>
            </Alert>
          )}
          <TxFacts
            raw={state.prepared.raw}
            safeTxHash={state.decision.hash}
            decoded={state.decision.decoded}
            ctx={state.prepared.ctx}
            labels={labels}
            currentThreshold={currentThreshold}
            technicalOpen
          />
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="mt-px size-3.5 shrink-0 text-success" />
            <span>{t("dialog.checkedHere")}</span>
          </p>
          {labels && Object.keys(labels).length > 0 && (
            <p className="text-xs text-muted-foreground">{t("labelHint")}</p>
          )}
          <p className="text-sm text-muted-foreground">
            {currentThreshold ? t("dialog.finalThreshold", { threshold: currentThreshold }) : t("dialog.final")}
          </p>
          {state.error && (
            <Alert variant="destructive">
              <AlertDescription className="break-words">{state.error}</AlertDescription>
            </Alert>
          )}
        </>
      )}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={signing}>
          {state.step === "ready" ? t("dialog.cancel") : t("dialog.close")}
        </Button>
        {state.step === "ready" && (
          <Button type="button" onClick={onSign} disabled={signing} data-testid="sign-confirm">
            {signing ? <Loader2 className="size-4 animate-spin" /> : <Fingerprint className="size-4" />}
            {t("dialog.sign")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
