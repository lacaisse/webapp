// SPDX-License-Identifier: AGPL-3.0-or-later
// Optional `pg` pool settings, for a long-lived process connected straight to
// Postgres (no pooler in front). Unset leaves `pg`'s own defaults.

export type PoolSettings = {
  max?: number;
  connectionTimeoutMillis?: number;
};

/** A plain decimal integer within [min, max], else undefined. */
function intInRange(
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= min && value <= max ? value : undefined;
}

/**
 * `DATABASE_POOL_MAX` (1-50) and `DATABASE_CONNECT_TIMEOUT_MS` (1000-60000)
 * as `pg` pool keys. An unset or invalid variable adds no key at all.
 */
export function poolSettings(
  env: Record<string, string | undefined>,
): PoolSettings {
  const settings: PoolSettings = {};
  const max = intInRange(env.DATABASE_POOL_MAX, 1, 50);
  if (max !== undefined) settings.max = max;
  const timeout = intInRange(env.DATABASE_CONNECT_TIMEOUT_MS, 1000, 60000);
  if (timeout !== undefined) settings.connectionTimeoutMillis = timeout;
  return settings;
}
