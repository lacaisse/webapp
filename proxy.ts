// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/services/db/prisma";
import { toCanonicalFundDomain } from "@/services/fund/host";
import { isPlatformPath } from "@/services/host/platform-paths";
import {
  LOCALE_COOKIE,
  LOCALE_COOKIE_OPTIONS,
  langParamRedirect,
} from "@/services/i18n/lang-param";
import {
  CSP_RESPONSE_HEADERS,
  cspHeaders,
  cspReportOnly,
  createNonce,
  scriptPolicy,
  signingHostHeaders,
  signingPolicy,
} from "@/lib/csp";
import { isSigningHostHeader } from "@/services/host/signing";
import { isInternalSigningPath, signingHostPath } from "@/services/host/signing-paths";

// Next 16 renamed `middleware.ts` to `proxy.ts` (function `proxy`).
// Two responsibilities:
//   1. Classify the request host into one of: `auth` (centralized login on
//      `auth.<APP_DOMAIN>`), `apex` (the apex itself or reserved infra
//      subdomains), or `fund` (a Fund.domain match — subdomain or custom
//      domain). Forwarded as `x-host-type`.
//   2. For `fund` hosts, forward `x-fund-id` / `x-fund-domain` so app code
//      doesn't re-parse Host. Read via services/fund/server.ts.
//   3. Emit the Content-Security-Policy (lib/csp.ts): a per-request script
//      nonce, and `frame-ancestors` — for the fund's embeddable widgets
//      (`/embed/*`) from the allowlist the same fund lookup already returns.
//   4. The signing host (`SIGNING_HOST`, services/host/signing.ts), when
//      set: host type `sign`, only the paths in services/host/signing-
//      paths.ts (rewritten to the `/signing/*` route group), everything
//      else 404, and a closed CSP. `/signing/*` is 404 on every host.
//   5. Turn a `?lang=<locale>` on a GET/HEAD into the `locale` cookie plus a
//      redirect to the same URL without it (services/i18n/lang-param.ts).
//
// Session refresh is NOT done here — Better Auth uses DB-backed sessions
// looked up on-demand by services/auth/dal.ts#getCurrentUser; the
// nextCookies() plugin handles cookie writes on Server Action responses.
//
// There is no "slug" concept — the host IS the fund identity. Free funds
// happen to live on `<sub>.lacaisse.eu`, paid funds on their own domain.
// Both are stored verbatim in `Fund.domain`.

const AUTH_SUBDOMAIN = "auth";
// Hosts that are NEVER funds — reserved infra subdomains. Treated as apex
// for routing purposes (app code can still 404 on a per-route basis).
// Keep in step with services/fund/schema.ts (names a fund may not take).
const RESERVED_HOSTS = new Set(["www", "api", "admin", "app", "sign"]);

// Member login pages (app/(fund-member), plan "Bread card-holder voting").
// On a fund host that opted in (`Fund.memberLoginEnabled`) these public
// paths are the MEMBER pages: `/login`, `/signup`, `/forgot`, `/reset`,
// `/account`. The same paths exist for other hosts (`(auth-host)/login`, the
// apex `/account`), and Next refuses two route groups resolving to one URL,
// so the member pages live under `/member/*` and the proxy rewrites to them
// — the browser keeps the short URL. A fund with the flag off gets today's
// behaviour on these paths (404 / apex bounce), so flipping it on is the
// only thing that makes member pages appear.
const MEMBER_PAGE_SEGMENTS = new Set(["login", "signup", "forgot", "reset", "account"]);
const MEMBER_PAGE_PREFIX = "/member";

// The apex `/join` — "Start your fund" (app/(apex)/start, services/fund-
// setup/join.ts): anyone creates their account and their fund in one go, an
// invite code optional. The path is the member sign-up's on fund
// hosts (app/(fund-public)/join) and Next refuses two route groups resolving
// to one URL, so the page lives at `/start` and the proxy rewrites `/join`
// there on the apex only — the browser keeps the short URL, like the member
// pages. Every method: the page's server actions POST to the public path.
const APEX_JOIN_PATH = "/join";
const APEX_JOIN_PAGE = "/start";

function memberPageRewrite(pathname: string): string | null {
  const [, first] = pathname.split("/");
  if (!first || !MEMBER_PAGE_SEGMENTS.has(first)) return null;
  return `${MEMBER_PAGE_PREFIX}${pathname}`;
}

export async function proxy(request: NextRequest) {
  // Always strip inbound proxy-controlled headers — clients must never spoof
  // host classification or fund context.
  request.headers.delete("x-fund-domain");
  request.headers.delete("x-fund-id");
  request.headers.delete("x-host-type");
  request.headers.delete("x-pathname");
  request.headers.delete("x-search");
  // Next takes the script nonce from the request's CSP header: never let a
  // client choose it.
  request.headers.delete("x-nonce");
  request.headers.delete("content-security-policy");
  request.headers.delete("content-security-policy-report-only");

  // One nonce per request (lib/csp.ts). The request copy feeds Next's nonce
  // lookup; the response gets the full policy in `withCsp`, and Next copies
  // the response's headers into the request it renders too, which is why
  // `cspHeaders` keeps the nonce in whatever enforced CSP it sends.
  const nonce = createNonce();
  const dev = process.env.NODE_ENV === "development";
  request.headers.set("content-security-policy", scriptPolicy({ nonce, dev }));
  const withCsp = (response: NextResponse, frameAncestors: string[] = ["'self'"]) => {
    const headers = cspHeaders({
      nonce,
      dev,
      profile: "app",
      frameAncestors,
      reportOnly: cspReportOnly(),
    }).response;
    for (const name of CSP_RESPONSE_HEADERS) response.headers.delete(name);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  };

  // Forward the request path so DAL helpers (requireUser) can build a
  // return_to without re-parsing the URL.
  request.headers.set("x-pathname", request.nextUrl.pathname);
  if (request.nextUrl.search) {
    request.headers.set("x-search", request.nextUrl.search);
  }

  // The signing host serves its few paths and nothing else, platform paths
  // included; it is decided before anything else and needs no database.
  if (isSigningHostHeader(request.headers.get("host"))) {
    return signingHostResponse(request, nonce, dev);
  }

  // The signing pages' route group is reachable only through the signing
  // host's rewrite, never by its own name.
  if (isInternalSigningPath(request.nextUrl.pathname)) {
    return withCsp(notFound());
  }

  // Platform endpoints (docs/container.md): liveness / readiness and the
  // routes the self-hosted runner calls with the cron bearer. They don't
  // depend on the host, and the platform may call them with any Host (the
  // container's address, the apex): skip the host classification so they
  // never wait on, or fail with, the fund lookup — `/api/health` must answer
  // without the database. No `?lang=` redirect either.
  if (isPlatformPath(request.nextUrl.pathname)) {
    return withCsp(NextResponse.next({ request }));
  }

  // `?lang=` from another origin (the Citizen Pay wallet's "Add funds" link):
  // persist it as the `locale` cookie and redirect to the same URL without
  // it, so the choice is one-shot and the cookie stays the single source of
  // truth. Keeping the param in the URL and letting it win over the cookie
  // would make the in-page LocaleSwitcher (sets the cookie, revalidates the
  // same URL) look broken. GET/HEAD only — server actions POST and must reach
  // the app untouched. Any host type; before the fund lookup so it costs no
  // DB round-trip. Unsupported values fall through to the normal flow.
  if (request.method === "GET" || request.method === "HEAD") {
    const langRedirect = langParamRedirect(new URL(request.nextUrl.href));
    if (langRedirect) {
      const redirect = NextResponse.redirect(langRedirect.target, 307);
      redirect.cookies.set(
        LOCALE_COOKIE,
        langRedirect.locale,
        LOCALE_COOKIE_OPTIONS,
      );
      return withCsp(redirect);
    }
  }

  const baseDomain = process.env.APP_DOMAIN ?? "localhost";
  const host = (request.headers.get("host") ?? "").split(":")[0];

  let hostType: "auth" | "apex" | "fund" | undefined;
  // Domains allowed to frame this fund's widgets. Stays empty for non-fund
  // hosts, which have no widgets to frame.
  let embedAllowedDomains: string[] = [];
  // Whether this fund host serves the member login pages (see above).
  let memberLoginEnabled = false;

  if (!host || host === baseDomain) {
    hostType = "apex";
  } else if (host === `${AUTH_SUBDOMAIN}.${baseDomain}`) {
    hostType = "auth";
  } else if (
    host.endsWith(`.${baseDomain}`) &&
    RESERVED_HOSTS.has(host.slice(0, -(baseDomain.length + 1)))
  ) {
    // Reserved infra subdomain (`www.lacaisse.eu`, etc.) — not a fund. Treat
    // as apex so it doesn't accidentally get the auth/fund handling.
    hostType = "apex";
  } else {
    // Translate dev hosts (`acme.localhost`) back to the canonical
    // production form (`acme.lacaisse.eu`) before looking up the Fund —
    // `Fund.domain` always stores the canonical hostname. Custom domains
    // pass through unchanged.
    const lookupHost = toCanonicalFundDomain(host, baseDomain);
    const fund = await prisma.fund.findUnique({
      where: { domain: lookupHost },
      // `embedAllowedDomains` rides along on the lookup we already do — a
      // scalar column, so no join and no extra round-trip on the hot path.
      select: {
        id: true,
        domain: true,
        embedAllowedDomains: true,
        memberLoginEnabled: true,
      },
    });
    if (fund) {
      request.headers.set("x-fund-id", fund.id);
      request.headers.set("x-fund-domain", fund.domain);
      embedAllowedDomains = fund.embedAllowedDomains;
      memberLoginEnabled = fund.memberLoginEnabled;
      hostType = "fund";
    }
    // Unknown host → no hostType set; downstream helpers default to apex/404.
  }

  if (hostType) {
    request.headers.set("x-host-type", hostType);
  }

  // Internal rewrites, URL unchanged: the member pages on an opted-in fund
  // host, the invite-code door on the apex — everywhere else these paths keep
  // their existing meaning. The forwarded headers (fund, x-pathname = the
  // public path) ride along.
  const rewritePath =
    hostType === "fund" && memberLoginEnabled
      ? memberPageRewrite(request.nextUrl.pathname)
      : hostType === "apex" && request.nextUrl.pathname === APEX_JOIN_PATH
        ? APEX_JOIN_PAGE
        : null;
  const response = rewritePath
    ? NextResponse.rewrite(
        new URL(`${rewritePath}${request.nextUrl.search}`, request.url),
        { request },
      )
    : NextResponse.next({ request });

  // Embeddable widgets (services/embed): the fund's allowlist decides which
  // sites may frame them, and the browser is what enforces it. `'self'` is
  // always included so the settings page can preview a widget on the fund's
  // own host — same-origin framing grants nothing an admin doesn't already
  // have. External sites stay locked out until the allowlist names them.
  //
  // Joining the stored values is safe because they are pre-validated CSP
  // host-sources (services/embed/schema.ts): no whitespace, `;` or quote can
  // be stored, so no entry can terminate this directive or add another. If
  // that grammar is ever widened, revisit this line.
  const path = request.nextUrl.pathname;
  if (hostType === "fund" && (path === "/embed" || path.startsWith("/embed/"))) {
    return withCsp(response, ["'self'", ...embedAllowedDomains]);
  }
  // Everything that is NOT a widget must not be framable by anyone else.
  // The app sent no anti-framing header at all before this, which left the
  // dashboard open to clickjacking: an attacker could load it invisibly over
  // their own page and have an admin click through a destructive action
  // without seeing it. `'self'` still permits our own same-origin frames.
  //
  // Note this only governs framing — it does not affect direct navigation to
  // any page, including /embed/* opened top-level.
  return withCsp(response);
}

function notFound(): NextResponse {
  return new NextResponse("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/** One request on the signing host (see services/host/signing-paths.ts). */
function signingHostResponse(request: NextRequest, nonce: string, dev: boolean): NextResponse {
  const policy = cspHeaders({ nonce, dev, profile: "signing", frameAncestors: [], reportOnly: cspReportOnly() });
  request.headers.set("content-security-policy", signingPolicy({ nonce, dev }));
  const finish = (response: NextResponse) => {
    for (const name of CSP_RESPONSE_HEADERS) response.headers.delete(name);
    for (const [name, value] of Object.entries({ ...signingHostHeaders(), ...policy.response })) {
      response.headers.set(name, value);
    }
    return response;
  };

  const decision = signingHostPath(
    request.method,
    request.nextUrl.pathname,
    request.headers.has("next-action"),
  );
  if (decision.kind === "not_found") return finish(notFound());

  request.headers.set("x-host-type", "sign");
  if (decision.kind === "pass") return finish(NextResponse.next({ request }));

  if (request.method === "GET" || request.method === "HEAD") {
    const langRedirect = langParamRedirect(new URL(request.nextUrl.href));
    if (langRedirect) {
      const redirect = NextResponse.redirect(langRedirect.target, 307);
      redirect.cookies.set(LOCALE_COOKIE, langRedirect.locale, LOCALE_COOKIE_OPTIONS);
      return finish(redirect);
    }
  }
  return finish(
    NextResponse.rewrite(new URL(`${decision.path}${request.nextUrl.search}`, request.url), { request }),
  );
}

// Everything but build assets and real static files (public/ and the
// app/favicon.ico metadata file; proxy.test.ts keeps this list in step with
// public/): any route — a page, an API route, an image route — must get the
// x-fund-* stripping and the CSP above.
export const config = {
  matcher: [
    "/((?!_next/static/|_next/image|favicon\\.ico$|(?:file|globe|next|vercel|window)\\.svg$|logo\\.(?:jpg|png)$).*)",
  ],
};
