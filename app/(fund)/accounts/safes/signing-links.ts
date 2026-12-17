// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { keySigningUrl, signingHost, signingUrl } from "@/services/host/signing";

import type { SigningLinks } from "./signing-host";

/**
 * What the fund pages need to send people to the signing host: null while
 * `SIGNING_HOST` is off. Plain strings from the server's configuration; the
 * browser appends only a validated transaction id.
 */
export function signingLinksFor(fundId: string): SigningLinks | null {
  const host = signingHost();
  const txBase = signingUrl("/t/");
  const keyUrl = keySigningUrl(fundId);
  if (!host || !txBase || !keyUrl) return null;
  return { host, txBase, keyUrl };
}
