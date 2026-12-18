// SPDX-License-Identifier: AGPL-3.0-or-later
// Imported FIRST by every rig script that touches the database or sends:
// `import "./lib/rig-guard.mjs";`. Imports run in order, so this stops the
// process before any later import can connect. A shell with real settings
// (a real DATABASE_URL, a real relayer key) must never reach those scripts.
// It passes only inside the rig: the marker file up.sh writes into the rig's
// own directory under /tmp, a local database on the rig's port, and the
// fail-closed preload (preload.cjs) active.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { sep } from "node:path";

const fail = (why: string): never => {
  console.error(`celo-e2e: refusing to run outside the rig (${why}). Source $E2E_DIR/env.sh from up.sh first.`);
  process.exit(2);
};

const dir = process.env.E2E_DIR;
if (!dir) fail("E2E_DIR is not set");
let real = "";
try {
  real = realpathSync(dir!);
} catch {
  fail("E2E_DIR does not exist");
}
if (!real.startsWith(`/private/tmp${sep}`) && !real.startsWith(`/tmp${sep}`)) fail("E2E_DIR is not under /tmp");
const marker = `${real}/.celo-e2e-rig`;
if (!existsSync(marker) || !readFileSync(marker, "utf8").startsWith("celo-e2e rig")) fail("no rig marker in E2E_DIR");

let url: URL | null = null;
try {
  url = new URL(process.env.DATABASE_URL ?? "");
} catch {
  fail("DATABASE_URL is not a URL");
}
const port = process.env.E2E_PG_PORT;
if (!port || !/^(127\.0\.0\.1|localhost)$/.test(url!.hostname) || url!.port !== port) {
  fail("DATABASE_URL is not the rig's local database");
}
if (!(globalThis as { __CELO_E2E_PRELOAD__?: boolean }).__CELO_E2E_PRELOAD__) fail("the rig's preload is not active");
