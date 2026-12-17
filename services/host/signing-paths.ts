// SPDX-License-Identifier: AGPL-3.0-or-later
// What the signing host serves (services/host/signing.ts). Pure, so proxy.ts
// and its tests share one table.
//
// Public paths and where they go:
//   /                  -> /signing             page
//   /t/<transactionId> -> /signing/t/<id>      page, its server actions
//   /key/<fundId>      -> /signing/key/<id>    page, its server actions
//   /recover           -> /signing/recover     page
//   /auth/exchange     (route, GET)            the login hand-off
//   /auth/logout       (route, GET / POST)
//   /api/auth/get-session                     (GET)  session read
//   /api/auth/passkey/generate-authenticate-options (GET)  step-up by passkey
//   /api/auth/passkey/verify-authentication   (POST) step-up by passkey
// Next's own assets (/_next/static, real files) never reach the proxy.
// Everything else is 404 here: other pages, API routes, webhooks, crons,
// MCP, well-known documents, any other method. The pages live in the route
// group app/(sign-host)/signing/**, and `/signing/...` itself is 404 on
// every host, this one included: only the rewrite reaches it.
//
// Matching is exact on the decoded path: ids are plain [A-Za-z0-9_-], so a
// path with percent-encoding, a backslash, a dot segment or a doubled slash
// is refused rather than normalised. One trailing slash is tolerated.
//
// Server actions: a POST reaches only the pages above that have actions,
// but the action id in it is not checked here. Next 16 runs any action of
// the build: one that the page does not import is handed on internally to a
// page that does, as a new request to the server's own origin, i.e. not to
// this host. Next offers no supported way to limit the ids per host or path
// (`serverActions.allowedOrigins` works per origin), and the internal hand-
// off is marked only by an undocumented header, so a check built on it
// would stop working unnoticed with a Next update. Not done. What holds
// instead: cross-origin action posts are refused by Next, the signing host's
// own actions check the host type, and cookies set by a handed-on action
// (e.g. a login) do not reach this host's browser session.

import { isSigningPathId } from "./signing";

export const SIGNING_ROUTE_PREFIX = "/signing";

export type SigningPathDecision =
  | { kind: "rewrite"; path: string } // a page: serve the internal route
  | { kind: "pass" } // an allowed route handler, served as is
  | { kind: "not_found" };

const NOT_FOUND: SigningPathDecision = { kind: "not_found" };

type Method = string;

const PASS_ROUTES: Record<string, readonly Method[]> = {
  "/auth/exchange": ["GET", "HEAD"],
  "/auth/logout": ["GET", "HEAD", "POST"],
  "/api/auth/get-session": ["GET", "HEAD"],
  "/api/auth/passkey/generate-authenticate-options": ["GET", "HEAD"],
  "/api/auth/passkey/verify-authentication": ["POST"],
};

/**
 * The decision for one request on the signing host. `serverAction` is true
 * when the request carries Next's `next-action` header: POSTs reach a page
 * only as a server action, and only on the pages that have any.
 */
export function signingHostPath(
  method: string,
  pathname: string,
  serverAction: boolean,
): SigningPathDecision {
  const m = method.toUpperCase();
  if (!pathname.startsWith("/") || /[%\\]|\/\/|\/\.\.?(?:\/|$)/.test(pathname)) return NOT_FOUND;
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;

  const pass = PASS_ROUTES[path];
  if (pass) return pass.includes(m) ? { kind: "pass" } : NOT_FOUND;

  const page = signingPage(path);
  if (!page) return NOT_FOUND;
  if (m === "GET" || m === "HEAD") return { kind: "rewrite", path: page.target };
  if (m === "POST" && serverAction && page.actions) return { kind: "rewrite", path: page.target };
  return NOT_FOUND;
}

function signingPage(path: string): { target: string; actions: boolean } | null {
  if (path === "/") return { target: SIGNING_ROUTE_PREFIX, actions: false };
  if (path === "/recover") return { target: `${SIGNING_ROUTE_PREFIX}/recover`, actions: false };
  const m = /^\/(t|key)\/([^/]+)$/.exec(path);
  if (m && isSigningPathId(m[2]!)) {
    return { target: `${SIGNING_ROUTE_PREFIX}/${m[1]}/${m[2]}`, actions: true };
  }
  return null;
}

/**
 * True for a path that names the internal route group, in any spelling a
 * router might resolve to it (percent-encoding, case, doubled slashes).
 * These are 404 on every host; on the signing host only a rewrite reaches
 * them.
 */
export function isInternalSigningPath(pathname: string): boolean {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    // Malformed encoding: judge the raw form.
  }
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return p === SIGNING_ROUTE_PREFIX || p.startsWith(`${SIGNING_ROUTE_PREFIX}/`);
}
