// SPDX-License-Identifier: AGPL-3.0-or-later
// The database side of an account, for pairs.mjs: its Safe rows by name and
// their transactions, newest first. Usage: tsx rows.mts <safe name>
import "./lib/rig-guard.mjs";

import { prisma } from "@/services/db/prisma";

const [name] = process.argv.slice(2);
const fundId = process.env.E2E_FUND_ID ?? "seed-synthetic-fund-alpha";
const safes = await prisma.fundSafe.findMany({
  where: { fundId, name, archivedAt: null },
  select: { id: true, chainId: true, status: true, address: true, primarySafeId: true },
});
const rows = await prisma.fundSafeTransaction.findMany({
  where: { safeId: { in: safes.map((s) => s.id) } },
  orderBy: [{ createdAt: "desc" }],
  select: {
    id: true,
    nonce: true,
    kind: true,
    status: true,
    pairId: true,
    errorMessage: true,
    summary: true,
    safe: { select: { chainId: true } },
    signatures: { select: { ownerAddress: true } },
  },
});
console.log(
  JSON.stringify({
    gnosis: safes.find((s) => s.chainId === 100) ?? null,
    celo: safes.find((s) => s.chainId === 42220) ?? null,
    rows: rows.map((r) => ({
      id: r.id,
      chainId: r.safe.chainId,
      nonce: r.nonce,
      kind: r.kind,
      status: r.status,
      pairId: r.pairId,
      errorMessage: r.errorMessage,
      scope: (r.summary as { scope?: string } | null)?.scope ?? null,
      signers: r.signatures.map((s) => s.ownerAddress.toLowerCase()),
    })),
  }),
);
await prisma.$disconnect();
