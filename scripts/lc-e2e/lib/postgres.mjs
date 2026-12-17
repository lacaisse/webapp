// SPDX-License-Identifier: AGPL-3.0-or-later
// A scratch Postgres cluster under the run directory (never an existing
// server): initdb, start on a free 127.0.0.1 port, one database, stopped
// and deleted at cleanup.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { freePort, log, onCleanup, run, waitFor } from "./proc.mjs";

export function findPgBin() {
  const fromEnv = process.env.LC_E2E_PG_BIN;
  if (fromEnv) return fromEnv;
  const base = "/opt/homebrew/opt";
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^postgresql(@\d+)?$/.test(d)).sort().reverse() : [];
  for (const d of dirs) if (existsSync(join(base, d, "bin", "initdb"))) return join(base, d, "bin");
  throw new Error("no Postgres binaries found: set LC_E2E_PG_BIN to the folder holding initdb and pg_ctl");
}

export async function startPostgres(runDir, dbName) {
  const bin = findPgBin();
  const data = join(runDir, "pg");
  const port = await freePort();
  const logFile = join(runDir, "postgres.log");
  // The postmaster refuses to start without a valid locale in the environment.
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  run(join(bin, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-locale"], { logFile, env });
  run(
    join(bin, "pg_ctl"),
    ["-D", data, "-l", logFile, "-w", "-o", `-p ${port} -k ${runDir} -c listen_addresses=127.0.0.1 -c fsync=off`, "start"],
    { logFile, env },
  );
  onCleanup("postgres", () => {
    run(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], { allowFail: true, logFile, env });
  });
  const url = (db) => `postgresql://postgres@127.0.0.1:${port}/${db}?sslmode=disable`;
  await waitFor("postgres", () => run(join(bin, "pg_isready"), ["-h", "127.0.0.1", "-p", String(port)], { allowFail: true }).status === 0);
  run(join(bin, "createdb"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", dbName], { logFile });
  log("postgres on", port, "database", dbName);
  return {
    port,
    url: url(dbName),
    psql: (sql) =>
      run(join(bin, "psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", dbName, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql]).out.trim(),
  };
}
