// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { prisma } from "@/services/db/prisma";
import { getApexUrl } from "@/services/fund/server";
import { toCanonicalFundDomain } from "@/services/fund/host";
import { AUTH_SUBDOMAIN } from "@/services/host/server";
import { signingHost } from "@/services/host/signing";
import { issueExchangeCode } from "./exchange";
import { CUSTOM_DOMAIN_CONFIRM_PAGE } from "./stage-flags";

// Validate a `return_to` URL submitted by the client before we redirect into
// it. Allowed targets: the apex itself, any host registered as `Fund.domain`
// (a free `<sub>.<APP_DOMAIN>` subdomain or a paid custom domain) and, while
// SIGNING_HOST is set, the signing host with its path (`/t/...`, `/key/...`;
// the exchange route keeps only a same-origin path). The auth
// host is never a valid target — it's the source of every redirect, never the
// destination.

export type AllowedReturnTo = { origin: string; host: string; path: string };

/**
 * Validate `return_to` and fall back to the apex when missing or invalid.
 * Returns an absolute URL. Used by every post-login redirect (forms,
 * already-signed-in short-circuits) so the rules live in one place.
 */
export async function resolveReturnTo(
  returnTo: string | null | undefined,
): Promise<string> {
  if (!returnTo) return getApexUrl("/");
  try {
    await assertReturnToAllowed(returnTo);
    return returnTo;
  } catch {
    return getApexUrl("/");
  }
}

export async function assertReturnToAllowed(
  returnTo: string,
): Promise<AllowedReturnTo> {
  const url = new URL(returnTo); // throws on invalid

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("invalid return_to protocol");
  }
  // In production every host we serve is https on the default port; a
  // session must never be handed to a plain-text or odd-port origin.
  if (process.env.NODE_ENV === "production" && (url.protocol !== "https:" || url.port !== "")) {
    throw new Error("return_to must be https on the default port");
  }
  if (url.username || url.password) throw new Error("credentials in return_to");

  const host = url.hostname;
  const apex = process.env.APP_DOMAIN ?? "localhost";

  if (host === `${AUTH_SUBDOMAIN}.${apex}`) {
    throw new Error("auth host is not a valid return target");
  }

  const path = `${url.pathname}${url.search}`;

  if (host === apex) {
    return { origin: url.origin, host, path };
  }

  const sign = signingHost();
  if (sign && host === sign) {
    return { origin: url.origin, host, path };
  }

  const fund = await prisma.fund.findUnique({
    where: { domain: toCanonicalFundDomain(host, apex) },
    select: { id: true },
  });
  if (!fund) throw new Error("unknown return target");

  return { origin: url.origin, host, path };
}

/**
 * Post-auth handoff. Given a freshly authenticated user and an optional
 * `returnTo`, mint a single-use exchange code bound to the resolved target
 * host and return the absolute URL the browser should be redirected to:
 * `<target>/auth/exchange?code=...&return_to=<path>`. The target host's
 * `/auth/exchange` route consumes the code and writes its own session cookie.
 *
 * Falls back to the apex root when `returnTo` is missing or unsafe. This is
 * the single entry point for cross-host handoff — every action that signs
 * a user in on the auth host should go through here, never `redirect(...)`
 * directly to a non-auth origin.
 */
export async function buildPostAuthRedirect(args: {
  userId: string;
  email: string;
  returnTo?: string | null;
  /**
   * The person confirmed the hand-over to a fund's own (non-lacaisse) domain:
   * they submitted a form or pressed a button on a page that named that
   * domain and fund (see `customDomainTarget`). Without it, once the
   * confirmation page exists (stage-flags.ts), such a target falls back to
   * the apex: a link alone must never send a session to a foreign server.
   */
  customDomainConfirmed?: boolean;
}): Promise<string> {
  let target = await resolveTarget(args.returnTo);
  if (CUSTOM_DOMAIN_CONFIRM_PAGE && !args.customDomainConfirmed && isCustomDomain(target.host)) {
    target = apexTarget();
  }
  const code = await issueExchangeCode({
    userId: args.userId,
    email: args.email,
    targetHost: target.host,
  });
  const params = new URLSearchParams({ code });
  if (target.path && target.path !== "/") params.set("return_to", target.path);
  return `${target.origin}/auth/exchange?${params.toString()}`;
}

function apexTarget(): AllowedReturnTo {
  const apexUrl = new URL(getApexUrl("/"));
  return { origin: apexUrl.origin, host: apexUrl.hostname, path: "/" };
}

async function resolveTarget(
  returnTo: string | null | undefined,
): Promise<AllowedReturnTo> {
  if (returnTo) {
    try {
      return await assertReturnToAllowed(returnTo);
    } catch {
      // fall through to apex
    }
  }
  return apexTarget();
}

/** A host that is neither the apex nor one of its subdomains. */
export function isCustomDomain(host: string): boolean {
  const apex = (process.env.APP_DOMAIN ?? "localhost").toLowerCase();
  const h = host.toLowerCase();
  return h !== apex && !h.endsWith(`.${apex}`);
}

/**
 * When `returnTo` is a valid target on a fund's own custom domain (not the
 * apex nor a subdomain of APP_DOMAIN), that host and the fund's name; else
 * null. A login page shows these and asks for a POST before handing a
 * signed-in visitor over (then `buildPostAuthRedirect` with
 * `customDomainConfirmed: true`).
 */
export async function customDomainTarget(
  returnTo?: string | null,
): Promise<{ host: string; fundName: string } | null> {
  if (!returnTo) return null;
  let allowed: AllowedReturnTo;
  try {
    allowed = await assertReturnToAllowed(returnTo);
  } catch {
    return null;
  }
  if (!isCustomDomain(allowed.host)) return null;
  const apex = process.env.APP_DOMAIN ?? "localhost";
  const fund = await prisma.fund.findUnique({
    where: { domain: toCanonicalFundDomain(allowed.host, apex) },
    select: { name: true },
  });
  return fund ? { host: allowed.host, fundName: fund.name } : null;
}
