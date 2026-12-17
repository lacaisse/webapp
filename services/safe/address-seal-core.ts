// SPDX-License-Identifier: AGPL-3.0-or-later
// The Safe address seal, pure: the key is an argument. Shared by the app
// (services/safe/address-seal.ts, keys from the environment) and the
// APP_CRED_KEY rotation (scripts/lib/app-cred-rotation-db.ts), which holds two
// keys at once.
//
// The seal is an HMAC-SHA256, under a key derived from APP_CRED_KEY with HKDF
// for this one purpose, over a versioned JSON array:
//   ["la-caisse/safe-address-seal", 1, safeId, fundId, chainId,
//    checksummed address, setup owners (ascending, checksummed) | null,
//    setup threshold | null]
// The two last fields are both null when the Safe's original setup is not
// known (an old Safe whose address an owner confirmed), else both set.
// Stored as "v1:<base64>".

import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { getAddress } from "viem";

const SEAL_LABEL = "la-caisse/safe-address-seal";
const SEAL_VERSION = 1;
const HKDF_INFO = "la-caisse:safe-address-seal:v1";
const PREFIX = "v1:";

export type SealedSafe = {
  id: string;
  fundId: string;
  chainId: number;
  address: string;
  setupOwners: readonly string[];
  setupThreshold: number | null;
};

/** The seal key derived from a 32-byte APP_CRED_KEY. */
export function addressSealKey(appCredKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", appCredKey, Buffer.alloc(0), HKDF_INFO, 32));
}

/** The sealed message. Throws on a malformed address or owner. */
export function addressSealMessage(s: SealedSafe): string {
  const hasSetup = s.setupOwners.length > 0 && s.setupThreshold != null;
  const owners = hasSetup
    ? s.setupOwners.map((o) => getAddress(o)).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
    : null;
  return JSON.stringify([
    SEAL_LABEL,
    SEAL_VERSION,
    s.id,
    s.fundId,
    s.chainId,
    getAddress(s.address),
    owners,
    hasSetup ? s.setupThreshold : null,
  ]);
}

function mac(appCredKey: Buffer, s: SealedSafe): Buffer {
  return createHmac("sha256", addressSealKey(appCredKey)).update(addressSealMessage(s), "utf8").digest();
}

export function sealWith(appCredKey: Buffer, s: SealedSafe): string {
  return PREFIX + mac(appCredKey, s).toString("base64");
}

/** Constant-time check of a stored seal; false for anything malformed. */
export function sealMatches(appCredKey: Buffer, s: SealedSafe, seal: string): boolean {
  if (!seal.startsWith(PREFIX)) return false;
  let expected: Buffer;
  try {
    expected = mac(appCredKey, s);
  } catch {
    return false;
  }
  const got = Buffer.from(seal.slice(PREFIX.length), "base64");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** For the key rotation: current / re-sealed under the new key / failed. */
export function rotateSeal(
  seal: string,
  s: SealedSafe,
  keys: { current: Buffer; previous: Buffer },
): { status: "current" } | { status: "migrate"; next: string } | { status: "failed"; reason: string } {
  if (sealMatches(keys.current, s, seal)) return { status: "current" };
  if (!sealMatches(keys.previous, s, seal)) return { status: "failed", reason: "seal matches neither key" };
  return { status: "migrate", next: sealWith(keys.current, s) };
}
