// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { assertSigningChallenge, ceremonyErrorMessage, isCeremonyCancelled } from "@/services/safe/passkey-client";
import { prepareHostSigningAction, submitHostSignatureAction } from "@/services/safe/signing-host-actions";

import { useFocusOnChange } from "../../_components/use-focus-on-change";
import { decide, problemFor, signOnHost, type HostTx, type KeyEmails } from "./model";
import { TxView, type TxState } from "./tx-view";

// `/t/<id>` in the browser: decodes and hashes the raw fields here
// (decide.ts), shows them, and signs only the hash computed here. The
// server's answer comes from the page (first load) or from
// prepareHostSigningAction (Try again).

export type TxInitial =
  | { ok: true; tx: HostTx }
  | { ok: false; code?: string; message?: string };

function problemState(
  code: string | undefined,
  message: string | undefined,
  back?: { url: string; domain: string },
): TxState {
  return { kind: "problem", problem: problemFor(code), message, back };
}

export function TxSigning({
  transactionId,
  initial,
  emails,
}: {
  transactionId: string;
  initial: TxInitial;
  emails: KeyEmails;
}) {
  const t = useTranslations("signing.tx");
  const [state, setState] = useState<TxState>(() =>
    initial.ok ? { kind: "checking" } : problemState(initial.code, initial.message),
  );
  const [retrying, startRetry] = useTransition();
  useFocusOnChange(state.kind === "problem" ? `problem:${state.problem}` : state.kind);

  // Decoded and hashed after hydration, in this browser only.
  useEffect(() => {
    if (!initial.ok) return;
    const decided = decide(transactionId, initial.tx);
    queueMicrotask(() => setState(decided));
  }, [initial, transactionId]);

  const back =
    state.kind === "ready" || state.kind === "blocked"
      ? { url: state.tx.backUrl, domain: state.tx.fundDomain }
      : state.kind === "problem"
        ? state.back
        : undefined;

  const onRetry = () => {
    startRetry(async () => {
      try {
        const res = await prepareHostSigningAction({ transactionId });
        if ("ok" in res) setState(decide(transactionId, res));
        else setState(problemState(res.code, res.error, back));
      } catch {
        setState({ kind: "problem", problem: "network", back });
      }
    });
  };

  // Kept synchronous up to the WebAuthn call (signOnHost starts it first).
  const onSign = () => {
    if (state.kind !== "ready" || state.signing) return;
    const ready = state;
    setState({ ...ready, signing: true, notice: null });
    void signOnHost({
      tx: ready.tx,
      challenge: ready.decision.challenge,
      assert: assertSigningChallenge,
      submit: submitHostSignatureAction,
    }).then((out) => {
      const txBack = { url: ready.tx.backUrl, domain: ready.tx.fundDomain };
      if (out.kind === "ceremonyFailed") {
        setState({
          ...ready,
          signing: false,
          notice: isCeremonyCancelled(out.error)
            ? { kind: "cancelled" }
            : { kind: "error", message: ceremonyErrorMessage(out.error, t("ceremonyFailed")) },
        });
        return;
      }
      if (out.kind === "network") {
        setState({ kind: "problem", problem: "network", back: txBack });
        return;
      }
      const res = out.res;
      if ("ok" in res) {
        setState({
          kind: "done",
          executed: res.executed,
          txHash: res.txHash,
          backUrl: res.backUrl,
          fundDomain: ready.tx.fundDomain,
          chainId: ready.tx.raw.chainId,
          next: res.next ?? null,
          notSent: res.notSent ?? null,
        });
        return;
      }
      const problem = problemFor(res.code);
      // An answer that names no state of its own (e.g. a signature the
      // server could not verify) keeps the transaction on screen.
      if (problem === "error") {
        setState({ ...ready, signing: false, notice: { kind: "error", message: res.error } });
        return;
      }
      setState(problemState(res.code, res.error, txBack));
    });
  };

  return <TxView state={state} emails={emails} retrying={retrying} onSign={onSign} onRetry={onRetry} />;
}
