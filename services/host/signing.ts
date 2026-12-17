// SPDX-License-Identifier: AGPL-3.0-or-later

// The signing host (`SIGNING_HOST`, e.g. sign.lacaisse.eu): off until the
// variable is set. Accepted only as a lower-case host name directly or
// further below APP_DOMAIN, without port or path, and never the auth host or
// a reserved infra name; anything else = off.
//
// When it is on, new Safe signing passkeys are registered for it (rpId =
// this host) and the app accepts signatures and registrations only from it:
// the WebAuthn origin the server expects comes from here (`signingOrigin`),
// never from a request. proxy.ts serves only the signing pages on it
// (services/host/signing-paths.ts). Only a key registered for this host is
// bound to it by the browser; an older key (rpId = the apex) can still be
// asked for by any page under the apex, and the signer contract checks
// neither origin nor rpId, so such a key is out of reach of other hosts only
// once it is replaced and the owner swap has executed.

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
// Hosts that already mean something else (proxy.ts, hostname-allowed.ts).
const TAKEN_LABELS = new Set(["auth", "www", "api", "admin", "app"]);

export function signingHost(): string | null {
  const host = process.env.SIGNING_HOST?.trim().toLowerCase();
  const apex = (process.env.APP_DOMAIN ?? "localhost").trim().toLowerCase();
  if (!host || !apex) return null;
  if (!HOSTNAME.test(host) || host.length > 253) return null;
  if (!host.endsWith(`.${apex}`)) return null;
  if (TAKEN_LABELS.has(host.slice(0, -(apex.length + 1)))) return null;
  return host;
}

/** A Host header (any case, optional port, optional trailing dot) as a bare lower-case name. */
export function bareHostName(hostHeader: string | null | undefined): string {
  const raw = (hostHeader ?? "").trim().toLowerCase();
  // An IPv6 literal has no signing host in it; keep it whole.
  const name = raw.startsWith("[") ? raw : raw.split(":")[0]!;
  return name.endsWith(".") ? name.slice(0, -1) : name;
}

/** True when the signing host is on and `hostHeader` names it. */
export function isSigningHostHeader(hostHeader: string | null | undefined): boolean {
  const host = signingHost();
  return !!host && bareHostName(hostHeader) === host;
}

/**
 * The signing host's origin, as the browser shows it (and as WebAuthn
 * records it in clientDataJSON): https on the default port in production,
 * http with PORT (default 3000) otherwise. Null when the host is off.
 */
export function signingOrigin(): string | null {
  const host = signingHost();
  if (!host) return null;
  if (process.env.NODE_ENV === "production") return `https://${host}`;
  return `http://${host}:${process.env.PORT ?? 3000}`;
}

/** Absolute URL of `path` (starting with one "/") on the signing host, or null when it is off. */
export function signingUrl(path: string): string | null {
  const origin = signingOrigin();
  if (!origin) return null;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  return `${origin}${path}`;
}

// Ids in signing host paths: the cuid / uuid shapes the app stores. Nothing
// that needs encoding, so a path is either exactly this or refused.
const PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSigningPathId(id: string): boolean {
  return PATH_ID.test(id);
}

/** Where a pending transaction is signed: `<signing origin>/t/<transactionId>`; null when off. */
export function transactionSigningUrl(transactionId: string): string | null {
  return isSigningPathId(transactionId) ? signingUrl(`/t/${transactionId}`) : null;
}

/** Where a fund's signing key is registered or replaced: `<signing origin>/key/<fundId>`; null when off. */
export function keySigningUrl(fundId: string): string | null {
  return isSigningPathId(fundId) ? signingUrl(`/key/${fundId}`) : null;
}
