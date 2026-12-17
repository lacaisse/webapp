// SPDX-License-Identifier: AGPL-3.0-or-later
// A Safe created by the app's createSafe service (as the "New account" form
// does). Usage: tsx create-safe.mts <name> <threshold> <emails,comma> [externalAddress,...]
// The fund's earlier Safe rows are dated back a day first: the rig makes more
// than the 5 a day the app allows (Celo rows count too).
import "./lib/rig-guard.mjs";

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import { createSafe } from "@/services/safe/proposals";

const [name, threshold, emails, externals = ""] = process.argv.slice(2);
const fund = await prisma.fund.findUniqueOrThrow({ where: { id: process.env.E2E_FUND_ID ?? "seed-synthetic-fund-alpha" } });
await prisma.$executeRaw`UPDATE "FundSafe" SET "createdAt" = "createdAt" - interval '1 day' WHERE "fundId" = ${fund.id}`;
const users = await prisma.user.findMany({ where: { email: { in: emails.split(",") } }, select: { id: true, email: true } });
const signers = await prisma.fundPasskeySigner.findMany({
  where: { fundId: fund.id, replacedAt: null, userId: { in: users.map((u) => u.id) } },
  select: { userId: true, address: true },
});
const { safeId } = await createSafe({
  fund,
  userId: users.find((u) => u.email === emails.split(",")[0])!.id,
  input: {
    name,
    threshold: Number(threshold),
    memberUserIds: users.map((u) => u.id),
    memberSignerAddresses: Object.fromEntries(signers.map((s) => [s.userId, getAddress(s.address)])),
    externalOwners: externals ? externals.split(",").map((address, i) => ({ address, label: `Outside wallet ${i + 1}`, holder: { kind: "name", name: `Outside person ${i + 1}` } })) : [],
  } as never,
});
const row = await prisma.fundSafe.findUniqueOrThrow({ where: { id: safeId }, select: { address: true, status: true } });
console.log(JSON.stringify({ safeId, ...row }));
await prisma.$disconnect();
