// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";

import { requireAdmin } from "@/services/auth/dal";
import { stepUpRequired } from "@/services/auth/step-up";

import { reencryptStatus, reencryptStep, type ReencryptStatus } from "./reencrypt";

// Platform admin actions around ./reencrypt.ts: how many stored values are on
// which key, and moving them to the primary one. Answers carry counts only.

/** Batches of one run; what is left after them takes another run. */
const MAX_STEPS = 5;

type Outcome = "done" | "more" | "failed" | "conflict" | "misconfigured";

export async function reencryptStatusAction(): Promise<
  { ok: true; status: ReencryptStatus } | { error: string }
> {
  await requireAdmin();
  try {
    return { ok: true, status: await reencryptStatus() };
  } catch {
    console.error("[reencrypt] status failed");
    const t = await getTranslations("admin.credentials");
    return { error: t("unreadable") };
  }
}

export async function reencryptRunAction(): Promise<
  | { ok: true; outcome: Outcome; status: ReencryptStatus }
  | { error: string; code?: "reauth_required" }
> {
  await requireAdmin();
  const t = await getTranslations();
  const stepUp = await stepUpRequired(t);
  if (stepUp) return stepUp;

  try {
    let outcome: Outcome = "more";
    for (let i = 0; i < MAX_STEPS && outcome === "more"; i++) {
      const step = await reencryptStep();
      if (step.kind !== "ok") outcome = step.kind;
      else if (step.done) outcome = "done";
    }
    return { ok: true, outcome, status: await reencryptStatus() };
  } catch {
    console.error("[reencrypt] run failed");
    return { error: t("admin.credentials.runError") };
  }
}
