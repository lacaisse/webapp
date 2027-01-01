// SPDX-License-Identifier: AGPL-3.0-or-later
// Token signing keys (the `Jwks` table): the database side of
// scripts/renew-token-keys.ts. Better Auth stores each private key encrypted
// under BETTER_AUTH_SECRET, so a deployment with a new secret cannot sign with
// the existing rows. Expiring them makes the library create a new key at the
// next signing; expired public keys stay published for its grace period.
// A key is live when the library would still sign with it: no expiry, or one
// that has not passed (better-auth/dist/plugins/jwt/sign.mjs).
//
// The client is a parameter: services/db/prisma.ts is `server-only`.

import type { PrismaClient } from "../../services/db/generated/client";

type TokenKeysDb = Pick<PrismaClient, "jwks" | "oauthResource">;

const live = (now: Date) => ({ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });

export type TokenKeysStatus = {
  /** `Jwks` rows that can still sign. */
  liveKeys: number;
  /** `OauthResource` rows that name one signing key of their own. */
  pinnedResources: number;
};

/** Counts only. Writes nothing. */
export async function tokenKeysStatus(db: TokenKeysDb, now = new Date()): Promise<TokenKeysStatus> {
  return {
    liveKeys: await db.jwks.count({ where: live(now) }),
    pinnedResources: await db.oauthResource.count({ where: { signingKeyId: { not: null } } }),
  };
}

/** Expire every live key as of `now`; returns how many. A second run finds none. */
export async function expireLiveTokenKeys(db: TokenKeysDb, now = new Date()): Promise<number> {
  const { count } = await db.jwks.updateMany({ where: live(now), data: { expiresAt: now } });
  return count;
}
