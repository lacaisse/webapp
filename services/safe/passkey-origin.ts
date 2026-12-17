// SPDX-License-Identifier: AGPL-3.0-or-later

// Where a passkey signature was made, read from the signature itself: the
// signer contract gets `clientDataFields` (passkey-signature.ts), the part of
// the browser's clientDataJSON after the challenge, which starts with the
// page's origin. Used by sync.ts to judge confirmations of PASSKEY owners
// imported from the Safe Transaction Service.
//
// Strict: the dynamic part must be exactly the canonical ABI encoding of
// (bytes, string, uint256, uint256), the fields must start with "origin" as
// browsers serialise them (WebAuthn's fixed order: origin, then
// crossOrigin), be one valid JSON object without a repeated origin, and the
// ceremony must not have run in a cross-origin frame.

import { getFundUrl } from "@/services/fund/host";
import { signingOrigin } from "@/services/host/signing";
import { decodeWebAuthnSignature, encodeWebAuthnSignature } from "@/services/safe/passkey-signature";
import type { Hex } from "@/services/safe/types";

const FIELDS = /^"origin":"([^"\\]+)"(?:,"crossOrigin":(true|false))?(?:,[\s\S]*)?$/;

/** The origin a passkey module signature (the contract signature's dynamic part) was made on; null if malformed. */
export function passkeySignatureOrigin(dynamicPart: Hex): string | null {
  let fields: string;
  try {
    const sig = decodeWebAuthnSignature(dynamicPart);
    if (encodeWebAuthnSignature(sig).toLowerCase() !== dynamicPart.toLowerCase()) return null;
    if ((sig.authenticatorData.length - 2) / 2 < 37) return null;
    fields = sig.clientDataFields;
  } catch {
    return null;
  }
  const m = FIELDS.exec(fields);
  if (!m || m[2] === "true") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(`{${fields}}`);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  // A second "origin" key would win in JSON.parse: both readings must agree.
  if (o.origin !== m[1] || o.crossOrigin === true || "topOrigin" in o) return null;
  return m[1]!;
}

/**
 * The origin a fund's passkey signatures are expected from now: the signing
 * host's while SIGNING_HOST is set, else the fund's own (from Fund.domain).
 */
export function expectedPasskeyOrigin(fundDomain: string): string {
  return signingOrigin() ?? getFundUrl(fundDomain);
}
