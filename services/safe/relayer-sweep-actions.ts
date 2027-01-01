// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { z } from "zod";

import { requireAdmin } from "@/services/auth/dal";
import { stepUpRequired } from "@/services/auth/step-up";
import type { ReauthRequiredError } from "@/services/auth/step-up-types";
import { getHostType } from "@/services/host/server";

import { sweepChain, sweepPreview, type SweepPreview, type SweepResult } from "./relayer-sweep";

// Platform admin actions around ./relayer-sweep.ts: what would be sent, and
// one send per call, on the apex host only. Errors of the sweep itself are fixed codes.

const RunSchema = z.object({
  chainId: z.number(),
  expectedFrom: z.string(),
  expectedTo: z.string(),
});

export async function relayerSweepPreviewAction(): Promise<
  SweepPreview | { error: string; code?: "reauth_required" }
> {
  await requireAdmin();
  try {
    return await sweepPreview();
  } catch {
    console.error("[relayer-sweep] preview failed");
    return { error: "unreadable" };
  }
}

export async function relayerSweepRunAction(a: {
  chainId: number;
  expectedFrom: string;
  expectedTo: string;
}): Promise<SweepResult | { ok: false; code: "invalid_request" } | ReauthRequiredError> {
  await requireAdmin();
  if ((await getHostType()) !== "apex") return { ok: false, code: "invalid_request" };
  const parsed = RunSchema.safeParse(a);
  if (!parsed.success) return { ok: false, code: "invalid_request" };

  const stepUp = await stepUpRequired(await getTranslations());
  if (stepUp) return stepUp;

  return sweepChain(parsed.data);
}
