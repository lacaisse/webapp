// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// The Safe address seal with the server's keys (APP_CRED_KEY, and
// APP_CRED_KEY_PREVIOUS during a rotation; which of them seals:
// services/crypto/key-roles.ts). The seal itself is
// ./address-seal-core.ts; how it combines with the recorded setup is
// ./safe-address.ts (addressProofFrom).
//
// A seal is written only from what the server itself established: at
// activation (the deployed address, owners and threshold read back from
// chain) or when an owner of the Safe or a fund OWNER confirms the address.
// It never comes from the database alone, so a row rewritten in the
// database (address and setup together) no longer passes.

import { appCredKeyRoles } from "@/services/crypto/key-roles";

import { SafeError } from "./types";
import { sealMatches, sealWith, type SealedSafe } from "./address-seal-core";
import { addressProofFrom, setupGivesAddress, type SafeAddressProof } from "./safe-address";

export type SealCheck = "valid" | "invalid" | "absent" | "unavailable";

function keyFrom(name: string): Buffer | null {
  const hex = process.env[name];
  if (!hex) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`[safe-seal] ${name} must be 64 hex characters`);
  return Buffer.from(hex, "hex");
}

/** The seal for this Safe under the primary key. Throws when the key is missing. */
export function sealSafeAddress(s: SealedSafe): string {
  const { primary } = appCredKeyRoles();
  const key = keyFrom(primary);
  if (!key) throw new Error(`[safe-seal] ${primary} is not set`);
  return sealWith(key, s);
}

let loggedUnavailable = false;

/** Checks a stored seal; never throws. A missing key gives "unavailable". */
export function checkAddressSeal(s: SealedSafe & { addressSeal: string | null }): SealCheck {
  if (!s.addressSeal) return "absent";
  let current: Buffer | null;
  let previous: Buffer | null;
  try {
    const { primary, secondary } = appCredKeyRoles();
    current = keyFrom(primary);
    previous = keyFrom(secondary);
  } catch (e) {
    current = null;
    previous = null;
    if (!loggedUnavailable) console.error((e as Error).message);
  }
  if (!current) {
    if (!loggedUnavailable) console.error("[safe-seal] no usable APP_CRED_KEY: Safe addresses cannot be confirmed");
    loggedUnavailable = true;
    return "unavailable";
  }
  if (sealMatches(current, s, s.addressSeal)) return "valid";
  if (previous && !previous.equals(current) && sealMatches(previous, s, s.addressSeal)) return "valid";
  return "invalid";
}

export type ProofRow = SealedSafe & { saltNonce: string; addressSeal: string | null };

/** proven / differs / unproven for a Safe row (see safe-address.ts). */
export function safeAddressProof(row: ProofRow): SafeAddressProof {
  return addressProofFrom(setupGivesAddress(row), checkAddressSeal(row));
}

/**
 * Refuses (address_mismatch) a Safe whose address differs: nothing is
 * proposed, signed or executed on it. An unproven address is not refused;
 * the page asks to compare it.
 */
export function requireSafeAddressNotDiffering(row: ProofRow): void {
  if (safeAddressProof(row) === "differs") {
    throw new SafeError("address_mismatch", "The Safe's address does not match what was recorded for it");
  }
}
