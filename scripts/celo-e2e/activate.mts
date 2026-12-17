// SPDX-License-Identifier: AGPL-3.0-or-later
// Drives the activation service without the browser (the trouble cases).
// Usage: tsx activate.mts <start|retry|resume|cancel|view|row> <gnosisSafeId> [email]
import "./lib/rig-guard.mjs";

import { prisma } from "@/services/db/prisma";
import {
  cancelActivation,
  getActivationView,
  resumeStuckActivations,
  retryActivation,
  startActivation,
} from "@/services/safe/activation";

const [cmd, safeId, email = "owner.alpha@example.org"] = process.argv.slice(2);
const fundId = process.env.E2E_FUND_ID ?? "seed-synthetic-fund-alpha";
const user = await prisma.user.findFirstOrThrow({ where: { email } });
const show = (label: string, v: unknown) => console.log(label, JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
try {
  if (cmd === "start") show("start", await startActivation({ fundId, safeId, userId: user.id }));
  if (cmd === "retry") show("retry", await retryActivation({ fundId, safeId }));
  if (cmd === "resume") show("resume", await resumeStuckActivations());
  if (cmd === "cancel") show("cancel", await cancelActivation({ fundId, safeId }));
  if (cmd === "view") {
    const v = await getActivationView({ fundId, safeId, userId: user.id });
    show("view", { phase: v.phase, oneClick: v.oneClick, blockReason: v.blockReason, error: v.error, approvals: v.approvals });
  }
} catch (e) {
  show("threw", { name: (e as Error).name, code: (e as { code?: string }).code, message: (e as Error).message });
}
const rows = await prisma.fundSafe.findMany({
  where: { OR: [{ id: safeId }, { primarySafeId: safeId }] },
  select: { chainId: true, status: true, errorMessage: true, deployTxHash: true, activationBroadcasts: true, updatedAt: true },
});
show("rows", rows);
await prisma.$disconnect();
