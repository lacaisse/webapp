// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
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

import type { PairReport } from "./[id]/pair-sign";
import { followSigningMoved, transactionUrlOf, useSigningLinks, type SigningLinks } from "./signing-host";

// Loaded when first shown (it imports signTxActions from here).
const PairDialog = dynamic(() => import("./[id]/pair-sign").then((m) => m.PairDialog), { ssr: false });

// Client glue for signing with the member's passkey. Every signature goes
// through the signing dialog (components/safe-signing): the browser decodes
// and hashes the raw fields itself and signs only the hash it computed.

export type SignRequest = {
  safeId: string;
  transactionId: string;
  shown: ShownTx;
  threshold?: number | null;
};

type HostApi = {
  request: (r: SignRequest) => Promise<SignTxOutcome>;
  showPair: (report: PairReport) => void;
};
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
 * Calls `restored` when the page comes back from the back/forward cache
 * (`pageshow` with `persisted`). Returns the cleanup.
 */
export function onPageRestored(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  restored: () => void,
): () => void {
  const listener = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) restored();
  };
  target.addEventListener("pageshow", listener);
  return () => target.removeEventListener("pageshow", listener);
}

/**
 * The pair dialog's watch for Back: only while the signing host is on and the
 * dialog is open (with the host off nothing is listened to).
 */
export function closePairOnRestore(
  links: SigningLinks | null,
  pairOpen: boolean,
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  close: () => void,
): (() => void) | undefined {
  if (!links || !pairOpen) return undefined;
  return onPageRestored(target, close);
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
  // A paired change: what is left, per network. `key` gives each report a
  // fresh dialog.
  const [pair, setPair] = useState<{ report: PairReport; key: number } | null>(null);
  const showPair = useCallback(
    (report: PairReport) => setPair((p) => ({ report, key: (p?.key ?? 0) + 1 })),
    [],
  );
  const router = useRouter();
  const api = useMemo<HostApi>(() => ({ request, showPair }), [request, showPair]);

  const links = useSigningLinks();
  const actions = current ? signTxActions(current.safeId, links) : null;
  // With the signing host on, the pair's rows link away; Back brings the
  // page out of the back/forward cache with the dialog as it was, though a
  // side may be signed now. Close it and read the page again.
  const pairOpen = pair !== null;
  useEffect(
    () =>
      closePairOnRestore(links, pairOpen, window, () => {
        setPair(null);
        router.refresh();
      }),
    [links, pairOpen, router],
  );
  return (
    <SignTxHostContext.Provider value={api}>
      {children}
      {pair && (
        <PairDialog
          key={pair.key}
          report={pair.report}
          names={labels ?? {}}
          onClose={() => {
            setPair(null);
            router.refresh();
          }}
        />
      )}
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
  // A paired change: the host's dialog took over (one row per network), so the
  // caller just closes its own.
  paired?: boolean;
};

/** Show what happened, or is left, per network (null outside a SignTxHost). */
export function usePairReport() {
  return useContext(SignTxHostContext)?.showPair ?? null;
}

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
      // A pair: one row per network, also with the signing host on (each row
      // then links to its own signing page; nothing opens by itself).
      if (host && (res.pair || res.pairFailures?.length) && (!res.awaitingSignature || handle || links)) {
        const sides = res.pair ?? [];
        host.showPair({
          sides: sides.map((s) => ({
            safeId: s.safeId,
            transactionId: s.transactionId,
            chainId: s.chainId,
            safeTxHash: s.safeTxHash,
            status: s.executed ? "EXECUTED" : "PENDING",
            signatures: null,
            threshold: null,
            // A proposer is an owner: not awaiting means their key signed.
            signedByMe: !s.awaitingSignature,
          })),
          signer: res.awaitingSignature ? "passkey" : "server_key",
          autoOpen: sides.find((s) => s.awaitingSignature && !s.executed)?.transactionId,
          failures: res.pairFailures,
        });
        return { ...done(false, null), paired: true };
      }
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
