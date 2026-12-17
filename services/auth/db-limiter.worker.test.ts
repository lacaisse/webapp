// SPDX-License-Identifier: AGPL-3.0-or-later
import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// One of the two processes of the cross-process check in
// auth-core.db.test.ts; does nothing unless that test started it.

const KEY = process.env.LIMITER_WORKER_KEY;
const OUT = process.env.LIMITER_WORKER_OUT;

vi.hoisted(() => {
  if (process.env.LIMITER_WORKER_KEY) process.env.DATABASE_URL = process.env.AUTH_DB_TEST_URL;
});
vi.mock("server-only", () => ({}));

describe.skipIf(!KEY || !OUT || !process.env.AUTH_DB_TEST_URL)("attempt counter worker", () => {
  it("counts 40 hits on the shared key, 10 at a time", async () => {
    const { countHit } = await import("./db-limiter");
    const counts: number[] = [];
    for (let round = 0; round < 4; round++) {
      counts.push(...(await Promise.all(Array.from({ length: 10 }, () => countHit(KEY!, 60_000)))));
    }
    writeFileSync(OUT!, JSON.stringify(counts));
    expect(counts).toHaveLength(40);
  });
});
