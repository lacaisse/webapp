// SPDX-License-Identifier: AGPL-3.0-or-later
// Drift and "match Celo to Gnosis" through the services (the page does not
// show the warning yet). Usage: tsx drift-match.mts <gnosisSafeId> <email> [--propose]
import "./lib/rig-guard.mjs";

import { prisma } from "@/services/db/prisma";
import { getDrift } from "@/services/safe/paired";
import { proposeMatchOwners } from "@/services/safe/proposals";

const [safeId, email] = process.argv.slice(2);
const fund = await prisma.fund.findUniqueOrThrow({ where: { id: "seed-synthetic-fund-alpha" } });
const user = await prisma.user.findFirstOrThrow({ where: { email } });
console.log("drift", JSON.stringify(await getDrift(fund.id, safeId)));
if (process.argv.includes("--propose")) {
  const celo = await prisma.fundSafe.findFirstOrThrow({ where: { primarySafeId: safeId, chainId: 42220 } });
  try {
    const res = await proposeMatchOwners({ fund, safeId: celo.id, userId: user.id });
    console.log("proposed", JSON.stringify(res, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  } catch (e) {
    console.log("refused", (e as Error).message);
  }
  console.log("drift after", JSON.stringify(await getDrift(fund.id, safeId)));
}
await prisma.$disconnect();
