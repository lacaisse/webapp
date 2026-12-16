// SPDX-License-Identifier: AGPL-3.0-or-later

// The signing host (`SIGNING_HOST`, e.g. sign.lacaisse.eu): off until the
// variable is set. Accepted only as a lower-case host name directly or
// further below APP_DOMAIN, without port or path; anything else = off.

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

export function signingHost(): string | null {
  const host = process.env.SIGNING_HOST?.trim().toLowerCase();
  const apex = (process.env.APP_DOMAIN ?? "localhost").trim().toLowerCase();
  if (!host || !apex) return null;
  if (!HOSTNAME.test(host) || host.length > 253) return null;
  if (!host.endsWith(`.${apex}`)) return null;
  return host;
}

/** Absolute URL of `path` (starting with one "/") on the signing host, or null when it is off. */
export function signingUrl(path: string): string | null {
  const host = signingHost();
  if (!host) return null;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  const isProd = process.env.NODE_ENV === "production";
  const origin = isProd ? `https://${host}` : `http://${host}:${process.env.PORT ?? 3000}`;
  return `${origin}${path}`;
}
