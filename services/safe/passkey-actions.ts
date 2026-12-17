// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { refresh, revalidatePath } from "next/cache";

import { requireFundRole } from "@/services/auth/dal";
import { keySigningUrl, signingHost, signingUrl, transactionSigningUrl } from "@/services/host/signing";

import { errorFor, fundExpectedOrigin, fundSigningRpId, requireStepUp } from "./action-helpers";
import type {
  PasskeyDeployResult,
  PasskeyRegistrationFinishResult,
  PasskeyRegistrationStartResult,
  PrepareSigningActionResult,
  QuorumRisksActionResult,
  SignActionResult,
  SigningMovedError,
} from "./action-types";
import {
  beginSigningPasskeyRegistration,
  ensurePasskeySignerDeployed,
  findActivePasskeySigner,
  finishSigningPasskeyRegistration,
  replacementQuorumRisks,
} from "./passkey-signers";
import { FinishPasskeyRegistrationSchema, SignWithPasskeySchema, StartPasskeyRegistrationSchema } from "./schemas";
import { prepareSigning, submitSignature } from "./signing-core";
import { isSafeError } from "./types";

// Server actions of the two passkey ceremonies on the fund's pages (ADMIN-
// gated like the other Safe actions; the fund comes from the host).
// Registration: start mints a challenge (step-up first: a new key becomes a
// Safe owner later), finish verifies the attestation and stores the
// FundPasskeySigner row. Signing: thin wrappers over the host-neutral core
// (signing-core.ts), which loads the transaction, checks role, state and
// content itself and never records the ceremony as a re-authentication. The
// expected origin is the fund's own URL (fundExpectedOrigin), not the
// request's Origin header.
//
// While SIGNING_HOST is set, registration and signing happen only on the
// signing host (services/safe/signing-host-actions.ts): these actions then
// answer `signing_moved` with the URL to go to, before any other work.

type T = Awaited<ReturnType<typeof getTranslations>>;

/** The `signing_moved` answer while the signing host is on, else null. */
function signingMoved(t: T, url: string | null): SigningMovedError | null {
  if (!signingHost()) return null;
  return {
    error: t("fund.safes.errors.signing_moved" as never),
    code: "signing_moved",
    signingUrl: url ?? signingUrl("/") ?? "",
  };
}

function isSigningMoved(e: unknown): boolean {
  return isSafeError(e) && e.code === "signing_moved";
}

/**
 * Start registering (or replacing) the current user's signing passkey.
 * Replacing while a Safe would drop below its threshold needs
 * `acknowledgeQuorum: true`; without it the answer carries the Safes.
 */
export async function startSigningPasskeyRegistrationAction(input: {
  replace?: boolean;
  acknowledgeQuorum?: boolean;
}): Promise<PasskeyRegistrationStartResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const moved = signingMoved(t, keySigningUrl(fund.id));
  if (moved) return moved;
  const parsed = StartPasskeyRegistrationSchema.safeParse({ replace: input?.replace ?? false });
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_state" as never) };
  const acknowledgeQuorum = input?.acknowledgeQuorum === true;

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const { challengeId, options } = await beginSigningPasskeyRegistration({
      fund: { id: fund.id, name: fund.name },
      user: { id: user.id, email: user.email },
      rpID: fundSigningRpId(fund.domain),
      replace: parsed.data.replace,
      acknowledgeQuorum,
    });
    return { ok: true, challengeId, options };
  } catch (e) {
    if (isSafeError(e) && e.code === "replace_below_quorum") {
      const risks = await replacementQuorumRisks({ fundId: fund.id, userId: user.id }).catch(() => []);
      return { error: errorFor(t, e, "passkey registration start"), code: "replace_below_quorum", risks };
    }
    return { error: errorFor(t, e, "passkey registration start") };
  }
}

/**
 * The Safes a replacement of the current user's key would leave below their
 * threshold until the swaps execute (for the replace dialog's warning).
 */
export async function replacementQuorumRisksAction(): Promise<QuorumRisksActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  try {
    return { ok: true, risks: await replacementQuorumRisks({ fundId: fund.id, userId: user.id }) };
  } catch (e) {
    return { error: errorFor(t, e, "replacement quorum risks") };
  }
}

// No step-up here: the challenge comes only from the start action (which
// asked for it), is single-use, short-lived and bound to this user and fund.
export async function finishSigningPasskeyRegistrationAction(input: {
  challengeId: string;
  response: unknown;
}): Promise<PasskeyRegistrationFinishResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const moved = signingMoved(t, keySigningUrl(fund.id));
  if (moved) return moved;
  const parsed = FinishPasskeyRegistrationSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_signature" as never) };

  try {
    const res = await finishSigningPasskeyRegistration({
      fundId: fund.id,
      userId: user.id,
      chainId: fund.tokenChainId,
      challengeId: parsed.data.challengeId,
      response: parsed.data.response,
      expectedOrigin: await fundExpectedOrigin(fund.domain),
      rpID: fundSigningRpId(fund.domain),
    });
    revalidatePath("/accounts");
    refresh();
    return {
      ok: true,
      address: res.row.address,
      deployed: res.deployed,
      backupEligible: res.row.backupEligible,
      backupState: res.row.backupState,
      deployError: res.deployError,
    };
  } catch (e) {
    return { error: errorFor(t, e, "passkey registration finish") };
  }
}

/** Deploy (or re-check) the current user's signer contract for this fund. */
export async function deploySigningPasskeyAction(): Promise<PasskeyDeployResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const row = await findActivePasskeySigner(fund.id, user.id);
    if (!row) return { error: t("fund.safes.errors.passkey_missing" as never) };
    const deployed = await ensurePasskeySignerDeployed(row, fund.tokenChainId);
    revalidatePath("/accounts");
    refresh();
    return { ok: true, address: deployed.address };
  } catch (e) {
    return { error: errorFor(t, e, "passkey signer deploy") };
  }
}

/**
 * What the browser needs to show, re-hash and sign a pending transaction:
 * the raw fields, the context to decode them, and the key to use. The core
 * re-checks everything; the host's fund only scopes the id here.
 */
export async function prepareSigningAction(input: { transactionId: string }): Promise<PrepareSigningActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const transactionId = typeof input?.transactionId === "string" ? input.transactionId : "";
  if (!transactionId) return { error: t("fund.safes.errors.not_found" as never) };
  const moved = signingMoved(t, transactionSigningUrl(transactionId));
  if (moved) return moved;
  try {
    const signable = await prepareSigning({
      userId: user.id,
      transactionId,
      fundId: fund.id,
      expectedOrigin: await fundExpectedOrigin(fund.domain),
    });
    return { ok: true, ...signable };
  } catch (e) {
    const late = isSigningMoved(e) ? signingMoved(t, transactionSigningUrl(transactionId)) : null;
    return late ?? { error: errorFor(t, e, "prepare signing") };
  }
}

/**
 * Sign a pending transaction with the current user's signing passkey (the
 * assertion's challenge is the safeTxHash). Not a re-authentication: no
 * step-up proof results from it.
 */
export async function signTransactionWithPasskeyAction(input: {
  safeId: string;
  transactionId: string;
  response: unknown;
}): Promise<SignActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = SignWithPasskeySchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_signature" as never) };
  const { safeId, transactionId, response } = parsed.data;
  const moved = signingMoved(t, transactionSigningUrl(transactionId));
  if (moved) return moved;

  try {
    // fundId scopes the id to the host's fund; the core still finds the
    // fund from the transaction and checks the role there itself.
    const res = await submitSignature({
      userId: user.id,
      transactionId,
      response,
      expectedOrigin: await fundExpectedOrigin(fund.domain),
      fundId: fund.id,
    });
    revalidatePath("/accounts");
    revalidatePath(`/accounts/safes/${safeId}`);
    refresh();
    return { ok: true, executed: res.executed, txHash: res.txHash };
  } catch (e) {
    revalidatePath(`/accounts/safes/${safeId}`);
    refresh();
    const late = isSigningMoved(e) ? signingMoved(t, transactionSigningUrl(transactionId)) : null;
    return late ?? { error: errorFor(t, e, "sign with passkey") };
  }
}
