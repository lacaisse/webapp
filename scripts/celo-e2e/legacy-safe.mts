// SPDX-License-Identifier: AGPL-3.0-or-later
// A Safe as created before today's owner rules (e.g. 2-of-2 by two
// passkeys): deployed by the app's own deploySafe, rows as createSafe writes
// them, but without the recorded setup (older rows have none).
// Usage: tsx legacy-safe.mts <name> <threshold> <email>...
import "./lib/rig-guard.mjs";

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";
import { deploySafe, readSafeState } from "@/services/safe/relayer";
import { randomSaltNonce } from "@/services/safe/safe-tx";

const [name, threshold, ...emails] = process.argv.slice(2);
const fundId = process.env.E2E_FUND_ID ?? "seed-synthetic-fund-alpha";
const signers = [];
for (const email of emails) {
  const s = await prisma.fundPasskeySigner.findFirstOrThrow({
    where: { fundId, replacedAt: null, user: { email } },
    select: { id: true, address: true, userId: true },
  });
  signers.push(s);
}
const owners = signers.map((s) => getAddress(s.address)).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
const saltNonce = randomSaltNonce();
const { address, txHash } = await deploySafe({ chainId: 100, owners, threshold: Number(threshold), saltNonce });
const state = await readSafeState({ chainId: 100, safeAddress: address });
const creator = await prisma.user.findFirstOrThrow({ where: { email: emails[0] } });
const safe = await prisma.fundSafe.create({
  data: {
    fundId,
    name,
    chainId: 100,
    saltNonce: saltNonce.toString(),
    address: getAddress(address),
    threshold: Number(threshold),
    status: "ACTIVE",
    deployTxHash: txHash,
    createdById: creator.id,
    lastSyncedAt: new Date(),
    owners: { create: signers.map((s) => ({ address: getAddress(s.address), kind: "PASSKEY" as const, passkeyId: s.id, label: null })) },
  },
  select: { id: true },
});
console.log(JSON.stringify({ safeId: safe.id, address, txHash, owners: state.owners, threshold: state.threshold }));
await prisma.$disconnect();
