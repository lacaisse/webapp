// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { expireLiveTokenKeys, tokenKeysStatus } from "./token-keys";

// On an in-memory stand-in for the two tables.

const NOW = new Date("2027-01-01T12:00:00Z");
const EARLIER = new Date("2026-12-01T00:00:00Z");
const LATER = new Date("2027-02-01T00:00:00Z");

type Key = { id: string; expiresAt: Date | null };
type Where = { OR: [{ expiresAt: null }, { expiresAt: { gt: Date } }] };

function fakeDb(keys: Key[], signingKeyIds: (string | null)[] = []) {
  const match = (where: Where) => {
    const after = where.OR[1].expiresAt.gt;
    return keys.filter((k) => k.expiresAt === null || k.expiresAt > after);
  };
  return {
    jwks: {
      count: async ({ where }: { where: Where }) => match(where).length,
      updateMany: async ({ where, data }: { where: Where; data: Partial<Key> }) => {
        const hit = match(where);
        for (const k of hit) Object.assign(k, data);
        return { count: hit.length };
      },
    },
    oauthResource: {
      count: async () => signingKeyIds.filter((id) => id !== null).length,
    },
  } as unknown as Parameters<typeof tokenKeysStatus>[0];
}

const rows = (): Key[] => [
  { id: "open", expiresAt: null },
  { id: "future", expiresAt: LATER },
  { id: "old", expiresAt: EARLIER },
];

describe("token keys", () => {
  it("counts live keys and pinned resources without writing", async () => {
    const keys = rows();
    expect(await tokenKeysStatus(fakeDb(keys, [null, "open"]), NOW)).toEqual({
      liveKeys: 2,
      pinnedResources: 1,
    });
    expect(keys).toEqual(rows());
  });

  it("expires the live keys only, once", async () => {
    const keys = rows();
    const db = fakeDb(keys);
    expect(await expireLiveTokenKeys(db, NOW)).toBe(2);
    expect(keys.map((k) => k.expiresAt)).toEqual([NOW, NOW, EARLIER]);
    expect(await expireLiveTokenKeys(db, NOW)).toBe(0);
    expect((await tokenKeysStatus(db, NOW)).liveKeys).toBe(0);
  });
});
