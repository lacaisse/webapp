// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { headers } from "next/headers";

import { requireFundRole } from "@/services/auth/dal";

import { errorFor, requireStepUp, revalidateSafe } from "./action-helpers";
import type { ActionError } from "./action-types";
import {
  approveActivationWithPasskey,
  approveActivationWithServerKey,
  cancelActivation,
  retryActivation,
  setPasskeyLost,
  startActivation,
} from "./activation";
import { ActivationSafeSchema, ApproveActivationSchema, SetPasskeyLostSchema } from "./activation-schemas";
import { signingPasskeyRpId } from "./passkey-rp";

// Server actions of the Celo activation panel. Each one: translations, role
// (ADMIN, fund from the host), input, step-up where the plan asks for it,
// then the service, which scopes every query by that fund (a foreign safeId
// or passkeyId is not_found). `safeId` is always the Gnosis Safe's row.
// A deployment that fails after an approval or a one-click start was stored
// is not an action error: the row keeps it and the panel shows the phase.

type Result = { ok: true } | ActionError;

const isProd = process.env.NODE_ENV === "production";

async function rpID(): Promise<string> {
  const h = await headers();
  return signingPasskeyRpId(process.env.APP_DOMAIN ?? "localhost", h.get("host") ?? "");
}

async function expectedOrigin(): Promise<string> {
  const h = await headers();
  const origin = h.get("origin");
  if (origin) return origin;
  const proto = h.get("x-forwarded-proto") ?? (isProd ? "https" : "http");
  return `${proto}://${h.get("host") ?? ""}`;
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
}): Promise<Result> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = ApproveActivationSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_signature" as never) };
  try {
    await approveActivationWithPasskey({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      passkeyId: parsed.data.passkeyId,
      response: parsed.data.response as never,
      expectedOrigin: await expectedOrigin(),
      rpID: await rpID(),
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
