// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { prisma } from "@/services/db/prisma";
import { CELO_CHAIN_ID, GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { safeAddressProof } from "@/services/safe/address-seal";
import { setupGivesAddress } from "@/services/safe/safe-address";

// Server-held founding keys kept for a Celo activation (the founders must still sign the update).
// retireServerKeys (migration.ts) erases a legacy key once no Safe lists it;
// a founding key of a Gnosis Safe is still needed to approve that Safe's
// activation on Celo at the same address, so it is held back while:
//   - the fund has Celo switched on,
//   - the key's address founded an ACTIVE Gnosis Safe of the fund (archived
//     ones included: an archived Safe can be unarchived and then activated,
//     and an erased founding key could never sign its activation again),
//   - and that Safe is not ACTIVE on Celo yet.
// Once one of these stops holding, the next sync erases it as before. The
// founding set narrows the hold only when it is certain: the address proven
// by the server's seal (address-seal.ts, "proven") AND a recorded setup that
// gives that address back. Anything less (no seal, no key to check it, a seal
// or setup that differs, no setup recorded) holds every server key that was
// ever one of the Safe's owners: a wrong narrowing would erase a key for
// good, a wider hold only keeps one longer. Any failure here throws, and the
// caller then erases nothing.

/** Ids of this fund's FundSigner rows whose key must not be erased now. */
export async function serverKeysHeldForCelo(fundId: string): Promise<Set<string>> {
  const held = new Set<string>();
  const primaries = await prisma.fundSafe.findMany({
    where: { fundId, chainId: GNOSIS_CHAIN_ID, primarySafeId: null, status: "ACTIVE" },
    select: {
      id: true,
      fundId: true,
      chainId: true,
      address: true,
      saltNonce: true,
      setupOwners: true,
      setupThreshold: true,
      addressSeal: true,
    },
  });
  if (primaries.length === 0) return held;
  const fund = await prisma.fund.findUnique({ where: { id: fundId }, select: { celoEnabledAt: true } });
  if (!fund) throw new Error(`fund ${fundId} not found`);
  if (!fund.celoEnabledAt) return held;
  const activeOnCelo = await prisma.fundSafe.findMany({
    where: { fundId, chainId: CELO_CHAIN_ID, status: "ACTIVE", primarySafeId: { in: primaries.map((p) => p.id) } },
    select: { primarySafeId: true },
  });
  const done = new Set(activeOnCelo.map((c) => c.primarySafeId));
  const waiting = primaries.filter((p) => !done.has(p.id));
  if (waiting.length === 0) return held;

  const addresses = new Set<string>();
  // The recorded setup counts only on a sealed, proven address it gives back;
  // otherwise every key that ever owned the Safe is held.
  const proven = (p: (typeof waiting)[number]) =>
    safeAddressProof(p) === "proven" && setupGivesAddress(p) === "matches";
  const unknown = waiting.filter((p) => !proven(p)).map((p) => p.id);
  for (const p of waiting) if (proven(p)) for (const a of p.setupOwners) addresses.add(a.toLowerCase());
  if (unknown.length > 0) {
    const everOwners = await prisma.fundSafeOwner.findMany({
      where: { safeId: { in: unknown } },
      select: { address: true, signerId: true },
    });
    for (const o of everOwners) {
      addresses.add(o.address.toLowerCase());
      if (o.signerId) held.add(o.signerId);
    }
  }
  if (addresses.size === 0) return held;
  const signers = await prisma.fundSigner.findMany({
    where: { fundId },
    select: { id: true, address: true },
  });
  for (const s of signers) if (addresses.has(s.address.toLowerCase())) held.add(s.id);
  return held;
}

/** Whether this signer's key is held for a Celo activation. Throws when that cannot be worked out. */
export async function serverKeyHeldForCelo(fundId: string, signerId: string): Promise<boolean> {
  return (await serverKeysHeldForCelo(fundId)).has(signerId);
}
