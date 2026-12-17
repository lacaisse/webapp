// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";

import { requireFundRole } from "@/services/auth/dal";
import { signingHost, signingUrl, transactionSigningUrl } from "@/services/host/signing";

import { errorFor, fundExpectedOrigin, requireStepUp, revalidateSafe } from "./action-helpers";
import type { ActionError, PrepareSigningActionResult, SigningMovedError } from "./action-types";
import {
  activationTransactionId,
  approveActivationWithPasskey,
  approveActivationWithServerKey,
  cancelActivation,
  prepareActivationSigning,
  retryActivation,
  setPasskeyLost,
  startActivation,
} from "./activation";
import { ActivationSafeSchema, ApproveActivationSchema, SetPasskeyLostSchema } from "./activation-schemas";

// Server actions of the Celo activation panel. Each one: translations, role
// (ADMIN, fund from the host), input, step-up for every change,
// then the service, which scopes every query by that fund (a foreign safeId
// or passkeyId is not_found). `safeId` is always the Gnosis Safe's row.
// A deployment that fails after an approval or a one-click start was stored
// is not an action error: the row keeps it and the panel shows the phase.

type Result = { ok: true } | ActionError;

type T = Awaited<ReturnType<typeof getTranslations>>;

/**
 * While the signing host is on, a passkey approval happens only there
 * (`/t/<activation transaction id>`): the two passkey actions answer this
 * before any other work. The activation core refuses a fund origin too.
 */
async function activationSigningMoved(t: T, fundId: string, safeId: unknown): Promise<SigningMovedError | null> {
  if (!signingHost()) return null;
  const txId = typeof safeId === "string" && safeId ? await activationTransactionId(fundId, safeId).catch(() => null) : null;
  return {
    error: t("fund.safes.errors.signing_moved" as never),
    code: "signing_moved",
    signingUrl: (txId ? transactionSigningUrl(txId) : null) ?? signingUrl("/") ?? "",
  };
}

// The passkey ceremony goes through the shared signing dialog
// (components/safe-signing): prepare returns what it decodes and checks, the
// approval verifies the assertion with the key's own rpId and the fund's own
// URL as the expected origin (fundExpectedOrigin), never the Origin header.
// An approval never mints a step-up proof.

/** What the signing dialog needs for one founder's passkey approval. */
export async function prepareActivationSigningAction(input: {
  safeId: string;
  passkeyId: string;
}): Promise<PrepareSigningActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const moved = await activationSigningMoved(t, fund.id, input?.safeId);
  if (moved) return moved;
  const parsed = ActivationSafeSchema.safeParse({ safeId: input?.safeId });
  const passkeyId = typeof input?.passkeyId === "string" ? input.passkeyId : "";
  if (!parsed.success || !passkeyId) return { error: t("fund.safes.errors.not_found" as never) };
  try {
    const prepared = await prepareActivationSigning({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      passkeyId,
      expectedOrigin: await fundExpectedOrigin(fund.domain),
    });
    return { ok: true, ...prepared };
  } catch (e) {
    return { error: errorFor(t, e, "prepare Celo activation signing") };
  }
}

/** Start the activation; for one click also deploys. Step-up. */
export async function startActivationAction(input: { safeId: string }): Promise<Result> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = ActivationSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    await startActivation({ fundId: fund.id, safeId: parsed.data.safeId, userId: user.id });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "start Celo activation") };
  }
}

/** A founder approves with a passkey; the ceremony is its own step-up. */
export async function approveActivationAction(input: {
  safeId: string;
  passkeyId: string;
  response: unknown;
}): Promise<Result | SigningMovedError> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const moved = await activationSigningMoved(t, fund.id, input?.safeId);
  if (moved) return moved;
  const parsed = ApproveActivationSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_signature" as never) };
  try {
    await approveActivationWithPasskey({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      passkeyId: parsed.data.passkeyId,
      response: parsed.data.response as never,
      expectedOrigin: await fundExpectedOrigin(fund.domain),
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "approve Celo activation") };
  }
}

/** A founder approves with their existing server-held key. Step-up. */
export async function approveActivationWithServerKeyAction(input: { safeId: string }): Promise<Result> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = ActivationSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    await approveActivationWithServerKey({ fundId: fund.id, safeId: parsed.data.safeId, userId: user.id });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "approve Celo activation with server key") };
  }
}

/** "Try again": the same deployment attempt (it reads both chains first). Step-up, like other retries. */
export async function retryActivationAction(input: { safeId: string }): Promise<Result> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = ActivationSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    await retryActivation({ fundId: fund.id, safeId: parsed.data.safeId });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "retry Celo activation") };
  }
}

/** Delete an activation still collecting approvals (also the first half of "Start again"). */
export async function cancelActivationAction(input: { safeId: string }): Promise<Result> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = ActivationSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  try {
    await cancelActivation({ fundId: fund.id, safeId: parsed.data.safeId });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "cancel Celo activation") };
  }
}

/** "I no longer have this passkey" (or found it again): own passkeys only. */
export async function setPasskeyLostAction(input: { passkeyId: string; lost: boolean }): Promise<Result> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = SetPasskeyLostSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  try {
    await setPasskeyLost({ fundId: fund.id, userId: user.id, ...parsed.data });
    revalidateSafe();
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "mark passkey lost") };
  }
}
