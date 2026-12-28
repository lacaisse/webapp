// SPDX-License-Identifier: AGPL-3.0-or-later
import { connection, NextResponse, type NextRequest } from "next/server";

import { bearerMatches, containerOnly, cronGate } from "@/services/cron/guard";
import { prisma } from "@/services/db/prisma";
import { classifyHostname } from "@/services/host/hostname-allowed";
import { signingHost } from "@/services/host/signing";

// On-demand TLS permission for the self-hosted platform (docs/container.md):
// the runner asks `GET /api/internal/hostname-allowed?hostname=<fqdn>` with
// the cron bearer before it requests a certificate for a name. 200 = this
// app serves that name, 404 = it does not. The runner treats any other
// answer (401, 503, 5xx, timeout) as no.
//
// Caddy's on-demand TLS `ask` cannot send a header. When HOSTNAME_ASK_TOKEN
// is set (at least 32 characters; anything shorter counts as unset), a
// request without an Authorization header is also accepted with
// `?token=<value>`, and the name may be passed as `?domain=`. A request with
// an Authorization header is judged by the bearer alone. Put only URL-safe
// characters in the token (hex, for instance).
//
// Exists only in the container image (DEPLOY_TARGET=container): anywhere
// else, Vercel included, an empty 404. Then guarded exactly like the cron
// routes (services/cron/guard.ts).
//
// Bodies are empty: the status is the whole answer. One indexed lookup on
// `Fund.domain` (unique), never a listing.

function answer(status: 200 | 400 | 404): NextResponse {
  return new NextResponse(null, { status, headers: { "Cache-Control": "no-store" } });
}

function askToken(): string | null {
  const token = process.env.HOSTNAME_ASK_TOKEN;
  return token && token.length >= 32 ? token : null;
}

// Exactly one `token` parameter equal to the configured one, and no
// Authorization header.
function hasAskToken(request: NextRequest, expected: string): boolean {
  if (request.headers.has("authorization")) return false;
  const given = request.nextUrl.searchParams.getAll("token");
  // The cron guard's constant-time compare, applied to the token.
  return given.length === 1 && bearerMatches(`Bearer ${given[0]}`, expected);
}

export async function GET(request: NextRequest) {
  // Per request, never prerendered: the environment check must run at
  // request time (the build has no DEPLOY_TARGET).
  await connection();
  const missing = containerOnly();
  if (missing) return missing;
  const token = askToken();
  if (!(token && hasAskToken(request, token))) {
    const gate = cronGate(request);
    if (gate) return gate;
  }

  const query = request.nextUrl.searchParams;
  const hostnames = query.getAll("hostname");
  const domains = token ? query.getAll("domain") : [];
  if (hostnames.length > 1 || domains.length > 1) return answer(400);
  const name = hostnames[0] ?? domains[0];
  if (name === undefined) return answer(400);
  if (domains.length === 1 && domains[0] !== name) return answer(400);

  const appDomain = process.env.APP_DOMAIN ?? "localhost";
  const decision = classifyHostname(name, appDomain, signingHost());
  switch (decision.kind) {
    case "invalid":
      return answer(400);
    case "deny":
      return answer(404);
    case "allow":
      return answer(200);
    case "lookup": {
      const fund = await prisma.fund.findUnique({
        where: { domain: decision.domain },
        select: { id: true },
      });
      return answer(fund ? 200 : 404);
    }
  }
}
