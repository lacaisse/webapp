// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";

import { getCurrentUser } from "@/services/auth/dal";
import { getHostType } from "@/services/host/server";

import { errorFor, requireStepUp } from "./action-helpers";
import type {
  HostKeyFinishResult,
  HostKeyStartResult,
  HostKeyDeployResult,
  HostPrepareSigningResult,
  HostQuorumRisksResult,
  HostSignResult,
} from "./action-types";
import {
  deployKeySigner,
  finishKeyRegistration,
  keyReplacementRisks,
  prepareSigning,
  signingHostOrigin,
  startKeyRegistration,
  submitSignature,
} from "./signing-core";
import { isSafeError } from "./types";

// Server actions of the signing host's pages (app/(sign-host)/signing/**):
// `/t/<transactionId>` signs one transaction, `/key/<fundId>` registers or
// replaces the user's signing key for a fund. They work only on the signing
// host (x-host-type "sign", set by proxy.ts while SIGNING_HOST is set), with
// the session of that host. The fund comes from the transaction or the
// explicit fundId, never from a header; the core checks the ADMIN / OWNER
// membership, the Safe, the address proof and the transaction itself. The
// WebAuthn origin is the configured signing origin (signing-core.ts::
// signingHostOrigin), never the request's.

type T = Awaited<ReturnType<typeof getTranslations>>;
type Caller = { userId: string; origin: string };

/** The signed-in user on the signing host, or the error to answer. */
async function caller(t: T): Promise<Caller | { error: string; code: string }> {
  const origin = signingHostOrigin();
  if (!origin || (await getHostType()) !== "sign") {
    return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  }
  const user = await getCurrentUser();
  if (!user) return { error: t("auth.errors.reauthRequired" as never), code: "unauthenticated" };
  return { userId: user.id, origin };
}

function failure(t: T, e: unknown, context: string): { error: string; code?: string } {
  return { error: errorFor(t, e, context), ...(isSafeError(e) ? { code: e.code } : {}) };
}

function id(v: unknown): string {
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : "";
}

/** The transaction as the browser must decode, re-hash and show it, and the key to sign with. */
export async function prepareHostSigningAction(input: { transactionId: string }): Promise<HostPrepareSigningResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const transactionId = id(input?.transactionId);
  if (!transactionId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  try {
    return { ok: true, ...(await prepareSigning({ userId: c.userId, transactionId, expectedOrigin: c.origin })) };
  } catch (e) {
    return failure(t, e, "signing host prepare");
  }
}

/**
 * Verify the assertion over the transaction's hash and store the signature
 * (executing when it completes the threshold). Not a re-authentication.
 */
export async function submitHostSignatureAction(input: {
  transactionId: string;
  response: unknown;
}): Promise<HostSignResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const transactionId = id(input?.transactionId);
  if (!transactionId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  try {
    const res = await submitSignature({
      userId: c.userId,
      transactionId,
      response: input?.response,
      expectedOrigin: c.origin,
    });
    return { ok: true, executed: res.executed, txHash: res.txHash, backUrl: res.backUrl, next: res.next, notSent: res.notSent ?? null };
  } catch (e) {
    return failure(t, e, "signing host sign");
  }
}

/**
 * Start registering (`replace: false`) or replacing (`replace: true`) the
 * user's signing key for `fundId`. Step-up first (`reauth_required`: the page
 * runs the re-auth dialog on this host and retries). A replacement that
 * leaves a Safe below its threshold answers `replace_below_quorum` with the
 * Safes; ask again with `acknowledgeQuorum: true` after showing them.
 */
export async function startHostKeyRegistrationAction(input: {
  fundId: string;
  replace?: boolean;
  acknowledgeQuorum?: boolean;
}): Promise<HostKeyStartResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const fundId = id(input?.fundId);
  if (!fundId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    const { challengeId, options } = await startKeyRegistration({
      userId: c.userId,
      fundId,
      replace: input?.replace === true,
      acknowledgeQuorum: input?.acknowledgeQuorum === true,
    });
    return { ok: true, challengeId, options };
  } catch (e) {
    if (isSafeError(e) && e.code === "replace_below_quorum") {
      const risks = await keyReplacementRisks({ userId: c.userId, fundId }).catch(() => []);
      return { error: errorFor(t, e, "signing host key start"), code: "replace_below_quorum", risks };
    }
    return failure(t, e, "signing host key start");
  }
}

// No step-up here: the challenge comes only from the start action (which
// asked for it), is single-use, short-lived and bound to this user and fund.
export async function finishHostKeyRegistrationAction(input: {
  fundId: string;
  challengeId: string;
  response: unknown;
}): Promise<HostKeyFinishResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const fundId = id(input?.fundId);
  if (!fundId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  try {
    const res = await finishKeyRegistration({
      userId: c.userId,
      fundId,
      challengeId: typeof input?.challengeId === "string" ? input.challengeId : "",
      response: input?.response,
    });
    return { ok: true, ...res };
  } catch (e) {
    return failure(t, e, "signing host key finish");
  }
}

/** The Safes a replacement would leave below their threshold (for the warning before starting). */
export async function hostKeyReplacementRisksAction(input: { fundId: string }): Promise<HostQuorumRisksResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const fundId = id(input?.fundId);
  if (!fundId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  try {
    return { ok: true, risks: await keyReplacementRisks({ userId: c.userId, fundId }) };
  } catch (e) {
    return failure(t, e, "signing host key risks");
  }
}

/** Deploy the signer contract of the user's key for `fundId` again, after a failed deployment. */
export async function deployHostSigningKeyAction(input: { fundId: string }): Promise<HostKeyDeployResult> {
  const t = await getTranslations();
  const c = await caller(t);
  if ("error" in c) return c;
  const fundId = id(input?.fundId);
  if (!fundId) return { error: t("fund.safes.errors.not_found" as never), code: "not_found" };
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    return { ok: true, ...(await deployKeySigner({ userId: c.userId, fundId })) };
  } catch (e) {
    return failure(t, e, "signing host key deploy");
  }
}
