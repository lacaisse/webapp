// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { signingHost, signingOrigin } from "@/services/host/signing";
import { signingKeyPlace } from "@/services/safe/passkey-rp";
import { SafeError } from "@/services/safe/types";

// Where a stored signing key may be used, for every passkey signature the
// server verifies (signing-core.ts for Safe transactions, activation.ts for a
// Celo activation approval). The rule itself is passkey-rp.ts::signingKeyPlace;
// this is its configuration and its refusal codes.

export function appDomain(): string {
  return process.env.APP_DOMAIN ?? "localhost";
}

/** Where the caller serves, as passkey-rp.ts::signingKeyPlace needs it. */
export function onSigningHost(expectedOrigin: string): boolean {
  const origin = signingOrigin();
  return !!origin && expectedOrigin === origin;
}

/**
 * Refuse a key that may not be used at the caller's place: `signing_moved`
 * while the signing host is on and the caller is a fund host, else
 * `signing_key_elsewhere` for a key whose rpID does not fit.
 */
export function requireKeyPlace(rowRpId: string | null, fundHost: string, expectedOrigin: string): void {
  const place = signingKeyPlace({
    rowRpId,
    appDomain: appDomain(),
    fundHost,
    signingHost: signingHost(),
    onSigningHost: onSigningHost(expectedOrigin),
  });
  if (place === "signing_moved") throw new SafeError("signing_moved", "Signing happens on the signing host");
  if (place === "elsewhere") {
    throw new SafeError("signing_key_elsewhere", "This signing key cannot be used at this address");
  }
}
