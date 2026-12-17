// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { ShownTx } from "@/components/safe-signing/decide";
import { LazySignTxDialog } from "@/components/safe-signing/lazy";
import type { SignTxOutcome } from "@/components/safe-signing/sign-tx-dialog";
import type { ProposeActionResult, SigningPasskeyHandle } from "@/services/safe/action-types";
import {
  prepareSigningAction,
  signTransactionWithPasskeyAction,
} from "@/services/safe/passkey-actions";

import { followSigningMoved, transactionUrlOf, useSigningLinks, type SigningLinks } from "./signing-host";

// Client glue for signing with the member's passkey. Every signature goes
// through the signing dialog (components/safe-signing): the browser decodes
// and hashes the raw fields itself and signs only the hash it computed.

export type SignRequest = {
  safeId: string;
  transactionId: string;
  shown: ShownTx;
  threshold?: number | null;
};

type HostApi = { request: (r: SignRequest) => Promise<SignTxOutcome> };
const SignTxHostContext = createContext<HostApi | null>(null);

/** The fund-page bindings of the signing dialog: the actions of this host. */
export function signTxActions(safeId: string, links: SigningLinks | null = null) {
  // A page opened before the signing host was switched on: the action says so
  // and the browser goes there (the dialog's own text shows meanwhile).
  const moved = <T,>(res: T): T => {
    followSigningMoved(res, links);
    return res;
  };
  return {
    prepare: (transactionId: string) => prepareSigningAction({ transactionId }).then(moved),
    submit: (a: { transactionId: string; response: unknown }) =>
      signTransactionWithPasskeyAction({ safeId, transactionId: a.transactionId, response: a.response }).then(moved),
  };
}

/**
 * Hosts the signing dialog for the dialogs below it that propose and then
 * sign (useProposeAndSign), so they need not render it themselves.
 */
export function SignTxHost({
  labels,
  children,
}: {
  labels?: Record<string, string>;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState<(SignRequest & { resolve: (o: SignTxOutcome) => void }) | null>(null);
  const currentRef = useRef(current);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  const request = useCallback(
    (r: SignRequest) =>
      new Promise<SignTxOutcome>((resolve) => {
        // A request still open is closed first (never two at once).
        currentRef.current?.resolve({ kind: "closed" });
        setCurrent({ ...r, resolve });
      }),
    [],
  );
  const api = useMemo<HostApi>(() => ({ request }), [request]);

  const links = useSigningLinks();
  const actions = current ? signTxActions(current.safeId, links) : null;
  return (
    <SignTxHostContext.Provider value={api}>
      {children}
      {current && actions && (
        <LazySignTxDialog
          open
          transactionId={current.transactionId}
          shown={current.shown}
          threshold={current.threshold ?? null}
          labels={labels}
          prepare={actions.prepare}
          submit={actions.submit}
          onFinished={(outcome) => {
            current.resolve(outcome);
            setCurrent(null);
          }}
        />
      )}
    </SignTxHostContext.Provider>
  );
}

// What a propose dialog shows once the proposal exists: executed right
// away, waiting for the others, or — a passkey proposer who closed the
// signing dialog — proposed but not yet signed by them.
export type ProposalOutcome = {
  transactionId: string;
  executed: boolean;
  txHash: string | null;
  // The proposer's own signature is still missing (dialog closed / refused);
  // `error` carries why when it failed.
  unsigned: boolean;
  error: string | null;
  // The signing host page of the transaction, set when it is on: the person
  // was sent there and this is the way back to it if that did not happen.
  signUrl: string | null;
};

/**
 * Finish a proposal: when the action says the proposer must sign with their
 * passkey, open the signing dialog right away so one flow proposes AND signs.
 * A closed dialog leaves a valid unsigned proposal the member can sign from
 * the pending list.
 */
export function useProposeAndSign(safeId: string, handle: SigningPasskeyHandle | null) {
  const t = useTranslations("fund.safes.passkey");
  const host = useContext(SignTxHostContext);
  const links = useSigningLinks();

  const finish = useCallback(
    async (res: Extract<ProposeActionResult, { ok: true }>): Promise<ProposalOutcome> => {
      const done = (executed: boolean, txHash: string | null): ProposalOutcome => ({
        transactionId: res.transactionId,
        executed,
        txHash,
        unsigned: false,
        error: null,
        signUrl: null,
      });
      const unsigned = (error: string | null): ProposalOutcome => ({
        transactionId: res.transactionId,
        executed: false,
        txHash: null,
        unsigned: true,
        error,
        signUrl: null,
      });
      if (!res.awaitingSignature) return done(res.executed, res.txHash);
      if (!handle) return unsigned(t("noHandle"));
      // Signing host on: the proposal exists, the signature is made there.
      const signUrl = transactionUrlOf(links, res.transactionId);
      if (signUrl) {
        window.location.assign(signUrl);
        return { ...unsigned(null), signUrl };
      }
      if (!host) return unsigned(null);
      const outcome = await host.request({
        safeId,
        transactionId: res.transactionId,
        shown: { transactionId: res.transactionId, safeTxHash: res.safeTxHash },
      });
      if (outcome.kind === "signed") return done(outcome.executed, outcome.txHash);
      return unsigned(outcome.kind === "error" ? outcome.error : null);
    },
    [handle, host, links, safeId, t],
  );

  return { finish };
}
