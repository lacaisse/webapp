// SPDX-License-Identifier: AGPL-3.0-or-later
import { connection, NextResponse, type NextRequest } from "next/server";

import { containerOnly, cronGate } from "@/services/cron/guard";
import { prisma } from "@/services/db/prisma";
import { classifyHostname } from "@/services/host/hostname-allowed";
import { signingHost } from "@/services/host/signing";

// On-demand TLS permission for the self-hosted platform (docs/container.md):
// the runner asks `GET /api/internal/hostname-allowed?hostname=<fqdn>` with
// the cron bearer before it requests a certificate for a name. 200 = this
// app serves that name, 404 = it does not. The runner treats any other
// answer (401, 503, 5xx, timeout) as no.
//
// With HOSTNAME_ASK_LOCAL=1 the name may also be passed as `?domain=` (the
// form Caddy's on-demand TLS `ask` uses, which cannot send a header), and a
// request carrying none of Authorization, X-Forwarded-For and
// X-Forwarded-Host is answered without the bearer. Every other request needs
// the bearer as above.
// The Next.js server adds X-Forwarded-For and X-Forwarded-Host to requests
// that lack them, so behind `next start` or `server.js` every request
// carries both and needs the bearer.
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

function isLocalAsk(request: NextRequest): boolean {
  return (
    !request.headers.has("authorization") &&
    !request.headers.has("x-forwarded-for") &&
    !request.headers.has("x-forwarded-host")
  );
}

export async function GET(request: NextRequest) {
  // Per request, never prerendered: the environment check must run at
  // request time (the build has no DEPLOY_TARGET).
  await connection();
  const missing = containerOnly();
  if (missing) return missing;
  const askLocal = process.env.HOSTNAME_ASK_LOCAL === "1";
  if (!(askLocal && isLocalAsk(request))) {
    const gate = cronGate(request);
    if (gate) return gate;
  }

  const query = request.nextUrl.searchParams;
  const hostnames = query.getAll("hostname");
  const domains = askLocal ? query.getAll("domain") : [];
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
