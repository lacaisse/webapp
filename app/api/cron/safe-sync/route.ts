// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextResponse, type NextRequest } from "next/server";
import { cronGate } from "@/services/cron/guard";
import { resumeStuckActivations } from "@/services/safe/activation";
import { syncAllPendingSafes } from "@/services/safe/sync";

// Vercel cron entry — see vercel.json. Mirrors every fund Safe with open
// transactions (or not synced for an hour) from the chain and the Safe
// Transaction Service: imports Safe{Wallet} confirmations, records external
// executions, supersedes consumed nonces, recovers stuck executions, and
// executes whatever now meets its threshold. Each safe is synced under its
// own fundId (services/safe/sync.ts). Then Celo activations left DEPLOYING
// for more than 5 minutes are settled (services/safe/activation.ts); a
// failure there never fails the sync's answer.

export async function GET(request: NextRequest) {
  const gate = cronGate(request);
  if (gate) return gate;

  const result = await syncAllPendingSafes();
  let celoActivations: { checked: number; activated: number } | { error: string };
  try {
    celoActivations = await resumeStuckActivations();
  } catch (e) {
    console.warn("[safe-sync] Celo activation resume failed", e instanceof Error ? e.name : e);
    celoActivations = { error: "failed" };
  }
  return NextResponse.json({ ...result, celoActivations });
}
