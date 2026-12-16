// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextResponse, type NextRequest } from "next/server";
import { cronGate } from "@/services/cron/guard";
import { prisma } from "@/services/db/prisma";

// Vercel cron entry — see vercel.json. Sweeps expired short-lived rows so
// their tables don't grow unbounded. Each row already becomes unusable
// once `expiresAt` passes (consume paths check `expiresAt > now`); the
// sweep just reclaims storage. We keep a 1-day grace period in case we
// ever want to audit recent expirations.
//
// Covered tables:
//   - AuthExchange (cross-host login handoff)
//   - CitizenPayConnectAttempt (CP treasury-connect handoff)
//   - OauthRefreshToken / OauthAccessToken / OauthClientAssertion (the MCP
//     OAuth provider keeps every rotated refresh token and never prunes;
//     deleting a refresh row cascades to the access-token rows it minted)
//   - AuthAttempt (attempt limits, services/auth/db-limiter.ts): a row past
//     its window counts for nothing, so it goes without the grace period
//
// Vercel injects `Authorization: Bearer ${CRON_SECRET}` on cron-triggered
// requests. We reject anything else so the endpoint isn't a free
// "delete things" button on the public internet.

const GRACE_MS = 24 * 60 * 60 * 1000;

export async function GET(request: NextRequest) {
  const gate = cronGate(request);
  if (gate) return gate;

  const cutoff = new Date(Date.now() - GRACE_MS);
  const [
    authExchange,
    citizenPayConnect,
    oauthRefreshToken,
    oauthAccessToken,
    oauthClientAssertion,
    authAttempt,
  ] = await Promise.all([
    prisma.authExchange.deleteMany({ where: { expiresAt: { lt: cutoff } } }),
    prisma.citizenPayConnectAttempt.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
    prisma.oauthRefreshToken.deleteMany({
      where: { OR: [{ expiresAt: { lt: cutoff } }, { revoked: { lt: cutoff } }] },
    }),
    prisma.oauthAccessToken.deleteMany({
      where: { OR: [{ expiresAt: { lt: cutoff } }, { revoked: { lt: cutoff } }] },
    }),
    prisma.oauthClientAssertion.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
    prisma.authAttempt.deleteMany({ where: { expiresAt: { lt: new Date() } } }),
  ]);
  return NextResponse.json({
    authExchange: authExchange.count,
    citizenPayConnect: citizenPayConnect.count,
    oauthRefreshToken: oauthRefreshToken.count,
    oauthAccessToken: oauthAccessToken.count,
    oauthClientAssertion: oauthClientAssertion.count,
    authAttempt: authAttempt.count,
  });
}
