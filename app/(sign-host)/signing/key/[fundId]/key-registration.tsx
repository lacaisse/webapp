// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { useStepUp } from "@/components/reauth-dialog";
import { createSigningPasskey, ceremonyErrorMessage, isCeremonyCancelled } from "@/services/safe/passkey-client";
import {
  deployHostSigningKeyAction,
  finishHostKeyRegistrationAction,
  hostKeyReplacementRisksAction,
  startHostKeyRegistrationAction,
} from "@/services/safe/signing-host-actions";
import type { QuorumRisk } from "@/services/safe/passkey-signers";

import { canReplaceKey } from "@/app/(fund)/accounts/safes/owner-forms";

import { useFocusOnChange } from "../../_components/use-focus-on-change";
import { keyStatus, replaceModes, type KeyPageContext, type ReplaceMode } from "./model";
import { KeyView, type KeyNotice, type KeyResult } from "./key-view";

// `/key/<fundId>` in the browser: register a first signing key or replace
// the active one. Step-up runs here (the re-auth dialog: password through a
// server action on this page, passkey through the two allowed
// /api/auth/passkey/* endpoints). Replacing first shows the Safes it would
// leave short and needs a confirmation for them.
export function KeyRegistration({ ctx, hasPasskey }: { ctx: KeyPageContext; hasPasskey: boolean }) {
  const tk = useTranslations("signing.key");
  const status = keyStatus(ctx);
  const replace = status !== "none";
  const [mode, setMode] = useState<ReplaceMode | null>(replaceModes(status)[0] ?? null);
  const stepUp = useStepUp(hasPasskey);
  const [working, startWork] = useTransition();
  const [deploying, startDeploy] = useTransition();
  const [risks, setRisks] = useState<QuorumRisk[] | null>(replace ? null : []);
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState<KeyNotice>(null);
  const [deployNotice, setDeployNotice] = useState<KeyNotice>(null);
  const [result, setResult] = useState<KeyResult | null>(null);
  useFocusOnChange(result ? "done" : "form");

  useEffect(() => {
    if (!replace) return;
    let stale = false;
    // A failed read shows no warning; the start action still refuses and
    // sends the Safes.
    hostKeyReplacementRisksAction({ fundId: ctx.fundId })
      .then((res) => !stale && setRisks("ok" in res ? res.risks : []))
      .catch(() => !stale && setRisks([]));
    return () => {
      stale = true;
    };
  }, [replace, ctx.fundId]);

  const onStart = () => {
    setNotice(null);
    startWork(async () => {
      try {
        const start = await startHostKeyRegistrationAction({
          fundId: ctx.fundId,
          replace,
          acknowledgeQuorum: Boolean(replace && risks?.length && confirmed),
        });
        if (stepUp.check(start, onStart)) return;
        if ("code" in start && start.code === "replace_below_quorum" && "risks" in start) {
          setRisks(start.risks);
          setConfirmed(false);
          return;
        }
        if (!("ok" in start)) {
          setNotice({ kind: "error", message: start.error });
          return;
        }
        let response;
        try {
          response = await createSigningPasskey(start.options);
        } catch (e) {
          setNotice(
            isCeremonyCancelled(e)
              ? { kind: "cancelled" }
              : { kind: "error", message: ceremonyErrorMessage(e, tk("ceremonyFailed")) },
          );
          return;
        }
        const finish = await finishHostKeyRegistrationAction({
          fundId: ctx.fundId,
          challengeId: start.challengeId,
          response,
        });
        if (!("ok" in finish)) {
          setNotice({ kind: "error", message: finish.error });
          return;
        }
        setResult({
          address: finish.address,
          deployed: finish.deployed,
          deployError: finish.deployError,
          backupState: finish.backupState,
          mode: replace ? mode : null,
        });
      } catch {
        setNotice({ kind: "network" });
      }
    });
  };

  const onRetryDeploy = () => {
    setDeployNotice(null);
    startDeploy(async () => {
      try {
        const res = await deployHostSigningKeyAction({ fundId: ctx.fundId });
        if (stepUp.check(res, onRetryDeploy)) return;
        if (!("ok" in res)) {
          setDeployNotice({ kind: "error", message: res.error });
          return;
        }
        setResult((r) => (r ? { ...r, deployed: true, deployError: null } : r));
      } catch {
        setDeployNotice({ kind: "network" });
      }
    });
  };

  const busy = working || stepUp.pending;
  return (
    <>
      <KeyView
        ctx={ctx}
        state={{ working: busy, mode, risks, confirmed, notice, result, deploying: deploying || stepUp.pending, deployNotice }}
        canStart={!replace || canReplaceKey(risks, confirmed)}
        onStart={onStart}
        onConfirmedChange={setConfirmed}
        onModeChange={(m) => {
          // A confirmation given for one choice does not carry over.
          setMode(m);
          setConfirmed(false);
          setNotice(null);
        }}
        onRetryDeploy={onRetryDeploy}
      />
      {stepUp.dialog}
    </>
  );
}
