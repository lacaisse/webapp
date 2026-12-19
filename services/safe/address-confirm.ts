// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Confirming the address of a Safe that has no seal (created before the seal
// existed, or whose seal was removed): an owner of the Safe or a fund OWNER
// compares the address in Safe{Wallet} from a hardware wallet, then confirms
// it here. The server re-reads owners, threshold and configuration from the
// chain, refuses a drifted configuration and writes the seal
// (address-seal.ts) over the row as it is: with the recorded setup when one
// gives the address, else over address and ids alone.
//
// A Celo row (lc3, docs/safe-celo.md) has the same address as its Gnosis
// Safe. It is confirmed the same way, on its own chain, but only once the
// Gnosis row is proven, only at that same address, and only after the
// activation's own "whose Safe is it" verdict (activation.ts,
// requireCeloSafeOurs); otherwise address_unconfirmed sends the person to
// the Gnosis page first.

import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";

import { requireCeloSafeOurs } from "./activation";
import { safeAddressProof, sealSafeAddress } from "./address-seal";
import { notifySafe } from "./alerts";
import { requireSafeSteward } from "./proposals";
import { describeSafeConfigDrift, readSafeConfig, readSafeState } from "./relayer";
import { setupGivesAddress } from "./safe-address";
import { SafeError, type Address } from "./types";

type Who = { fundId: string; safeId: string; userId: string; isFundOwner: boolean };

async function loadUnsealed(a: Who) {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId, archivedAt: null },
    select: {
      id: true,
      fundId: true,
      chainId: true,
      address: true,
      status: true,
      saltNonce: true,
      setupOwners: true,
      setupThreshold: true,
      addressSeal: true,
      primarySafeId: true,
    },
  });
  if (!safe) throw new SafeError("not_found", "Safe not found");
  await requireSafeSteward(a);
  if (safe.status !== "ACTIVE") throw new SafeError("invalid_state", "Safe is not active");
  if (safe.addressSeal) throw new SafeError("invalid_state", "This Safe's address is already confirmed");
  if (setupGivesAddress(safe) === "differs") {
    throw new SafeError("address_mismatch", "The Safe's address does not match its recorded setup");
  }
  if (safe.primarySafeId) await requirePrimaryProven(a.fundId, safe.primarySafeId, safe.address);
  return safe;
}

/** A Celo row: its Gnosis Safe proven first, at the same address. */
async function requirePrimaryProven(fundId: string, primarySafeId: string, address: string): Promise<void> {
  const primary = await prisma.fundSafe.findFirst({
    where: { id: primarySafeId, fundId, primarySafeId: null },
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
  if (!primary) throw new SafeError("not_found", "Safe not found");
  const proof = safeAddressProof(primary);
  if (proof === "differs") {
    throw new SafeError("address_mismatch", "The Gnosis Safe's address does not match its seal or recorded setup");
  }
  if (proof !== "proven") throw new SafeError("address_unconfirmed", "Confirm the Gnosis Safe's address first");
  if (primary.address.toLowerCase() !== address.toLowerCase()) {
    throw new SafeError("address_mismatch", "The Celo Safe's address is not the Gnosis Safe's");
  }
}

/** Address, owners and threshold read live from the chain, for the dialog. */
export async function readSafeForConfirm(
  a: Who,
): Promise<{ address: Address; chainId: number; owners: Address[]; threshold: number }> {
  const safe = await loadUnsealed(a);
  const address = getAddress(safe.address);
  const state = await readSafeState({ chainId: safe.chainId, safeAddress: address });
  if (!state.deployed) throw new SafeError("invalid_state", "No Safe at this address on chain");
  return { address, chainId: safe.chainId, owners: state.owners, threshold: state.threshold };
}

/**
 * Writes the seal once the person confirmed `address` (the one the dialog
 * showed). Refuses a configuration drift, a Safe that is not on chain and a
 * row changed since the dialog opened.
 */
export async function confirmSafeAddress(a: Who & { address: string }): Promise<void> {
  const safe = await loadUnsealed(a);
  const address = getAddress(safe.address);
  if (address.toLowerCase() !== a.address.toLowerCase()) {
    throw new SafeError("invalid_state", "The Safe's address changed; open the dialog again");
  }
  const state = await readSafeState({ chainId: safe.chainId, safeAddress: address });
  if (!state.deployed) throw new SafeError("invalid_state", "No Safe at this address on chain");
  // A Celo row: whose Safe it is, by the activation's own verdict (taken:
  // celo_address_taken; cannot verify: celo_unverified, or relayer_failed
  // when a read fails), before any seal.
  if (safe.primarySafeId) await requireCeloSafeOurs({ fundId: a.fundId, celoSafeId: safe.id });
  const config = await readSafeConfig({ chainId: safe.chainId, safeAddress: address });
  const drift = describeSafeConfigDrift(safe.chainId, config);
  if (drift) throw new SafeError("config_drift", drift);

  const known = setupGivesAddress(safe) === "matches";
  const addressSeal = sealSafeAddress({
    id: safe.id,
    fundId: safe.fundId,
    chainId: safe.chainId,
    address,
    setupOwners: known ? safe.setupOwners : [],
    setupThreshold: known ? safe.setupThreshold : null,
  });
  const done = await prisma.fundSafe.updateMany({
    where: {
      id: safe.id,
      fundId: a.fundId,
      addressSeal: null,
      address: safe.address,
      setupThreshold: safe.setupThreshold,
    },
    data: known ? { addressSeal } : { addressSeal, setupOwners: [], setupThreshold: null },
  });
  if (done.count !== 1) throw new SafeError("invalid_state", "The Safe changed meanwhile; open the dialog again");

  console.info("[safe] address confirmed", { safeId: safe.id, userId: a.userId });
  notifySafe({
    fundId: a.fundId,
    safeId: safe.id,
    actorUserId: a.userId,
    event: "config_drift",
    topic: "address_confirmed",
    warning: "",
    ref: `${safe.id}.address-confirmed.${addressSeal.slice(3, 19)}`,
  });
}
