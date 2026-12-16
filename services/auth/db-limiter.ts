// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { createHash } from "node:crypto";
import { prisma } from "@/services/db/prisma";

// Fixed-window attempt counter in Postgres (table AuthAttempt), shared by
// every instance. One statement per hit: the insert-or-increment runs under
// the row lock of the primary key, so concurrent hits on any number of
// instances each see a distinct count. Times come from the database clock
// (UTC, the columns are `timestamp without time zone` like every Prisma
// DateTime), so instance clocks do not matter.
//
// The key is stored as its sha256, never as given (it holds addresses).
//
// Failure mode: a database error counts as "not over" and is logged. The
// limiter guards password and mail endpoints whose own work needs the same
// database, so an outage fails them anyway; what failing open avoids is a
// lock-out of everyone when only this table is unreachable (migrations are
// applied by hand, so the code can be live before the table is).

export function limiterKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Counts one attempt for `key`; true = over the limit (`max` per `windowMs`). */
export async function hitLimit(key: string, max: number, windowMs: number): Promise<boolean> {
  try {
    return (await countHit(key, windowMs)) > max;
  } catch (e) {
    console.error("[auth] attempt limiter unavailable, allowing:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** The new count for `key` after one more attempt in its current window. */
export async function countHit(key: string, windowMs: number): Promise<number> {
  const ms = Math.max(1, Math.floor(windowMs));
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "AuthAttempt" ("key", "windowStart", "count", "expiresAt")
    VALUES (
      ${limiterKeyHash(key)},
      now() AT TIME ZONE 'UTC',
      1,
      (now() AT TIME ZONE 'UTC') + make_interval(secs => ${ms}::double precision / 1000)
    )
    ON CONFLICT ("key") DO UPDATE SET
      "windowStart" = CASE WHEN "AuthAttempt"."expiresAt" <= now() AT TIME ZONE 'UTC'
        THEN EXCLUDED."windowStart" ELSE "AuthAttempt"."windowStart" END,
      "count" = CASE WHEN "AuthAttempt"."expiresAt" <= now() AT TIME ZONE 'UTC'
        THEN 1 ELSE "AuthAttempt"."count" + 1 END,
      "expiresAt" = CASE WHEN "AuthAttempt"."expiresAt" <= now() AT TIME ZONE 'UTC'
        THEN EXCLUDED."expiresAt" ELSE "AuthAttempt"."expiresAt" END
    RETURNING "count"`;
  return Number(rows[0]?.count ?? 0);
}

/** True while `key` has a live window (any count). Errors read as false. */
export async function hasLiveWindow(key: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM "AuthAttempt"
      WHERE "key" = ${limiterKeyHash(key)} AND "expiresAt" > now() AT TIME ZONE 'UTC'`;
    return rows.length > 0;
  } catch (e) {
    console.error("[auth] attempt limiter unavailable:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Sets `key` to a fresh window of `windowMs` (a marker, count 1). */
export async function markKey(key: string, windowMs: number): Promise<void> {
  const ms = Math.max(1, Math.floor(windowMs));
  try {
    await prisma.$executeRaw`
      INSERT INTO "AuthAttempt" ("key", "windowStart", "count", "expiresAt")
      VALUES (
        ${limiterKeyHash(key)},
        now() AT TIME ZONE 'UTC',
        1,
        (now() AT TIME ZONE 'UTC') + make_interval(secs => ${ms}::double precision / 1000)
      )
      ON CONFLICT ("key") DO UPDATE SET
        "windowStart" = EXCLUDED."windowStart", "count" = 1, "expiresAt" = EXCLUDED."expiresAt"`;
  } catch (e) {
    console.error("[auth] attempt limiter unavailable:", e instanceof Error ? e.message : e);
  }
}

export async function clearLimit(key: string): Promise<void> {
  try {
    await prisma.authAttempt.deleteMany({ where: { key: limiterKeyHash(key) } });
  } catch (e) {
    console.error("[auth] attempt limiter unavailable:", e instanceof Error ? e.message : e);
  }
}
