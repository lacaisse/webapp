// SPDX-License-Identifier: AGPL-3.0-or-later
// The app under test: code checkout (this repository, or an older commit
// exported under the cache folder in /tmp), Prisma migrate + synthetic
// seed, `next build` and `next start` on a free port.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { freePort, log, run, start, waitFor } from "./proc.mjs";

/** An exported, installed and built copy of `commit` (cached by commit). */
export function codeAt(repoDir, cacheDir, commit, env, { build }) {
  const sha = run("git", ["rev-parse", "--short=12", commit], { cwd: repoDir }).out.trim();
  const dir = join(cacheDir, `code-${sha}`);
  if (!existsSync(join(dir, ".lc-e2e-installed"))) {
    log(`exporting ${commit} (${sha}) to ${dir} and installing its dependencies (a few minutes, once)`);
    mkdirSync(dir, { recursive: true });
    run("sh", ["-c", `git -C "${repoDir}" archive ${sha} | tar -x -C "${dir}"`]);
    // The install needs the registry: no egress trap for npm.
    const installEnv = { ...env };
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "NODE_USE_ENV_PROXY", "NO_PROXY"]) delete installEnv[k];
    run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, env: installEnv, logFile: join(cacheDir, `npm-ci-${sha}.log`) });
    writeFileSync(join(dir, ".lc-e2e-installed"), sha);
  }
  if (build && !existsSync(join(dir, ".lc-e2e-built"))) {
    buildApp(dir, env, join(cacheDir, `build-${sha}.log`));
    writeFileSync(join(dir, ".lc-e2e-built"), sha);
  }
  return { dir, sha };
}

/** Refuse a checkout that carries its own .env files: Next and dotenv would load them. */
export function assertNoEnvFiles(dir) {
  const found = readdirSync(dir).filter((f) => /^\.env(\..+)?$/.test(f) && f !== ".env.example");
  if (found.length) throw new Error(`refusing to run: ${dir} has ${found.join(", ")} (Next would load it); move it away first`);
}

export function buildApp(dir, env, logFile) {
  log("next build in", dir, "(log:", logFile, ")");
  const t = Date.now();
  // next refuses an occasional build with a notice and passes on a retry.
  try {
    run("npm", ["run", "build"], { cwd: dir, env, logFile });
  } catch (e) {
    log("build failed once, retrying:", String(e.message).slice(-300));
    run("npm", ["run", "build"], { cwd: dir, env, logFile });
  }
  log(`built in ${Math.round((Date.now() - t) / 1000)} s`);
}

export function prismaGenerate(dir, env, logFile) {
  run("npx", ["prisma", "generate"], { cwd: dir, env, logFile });
}

export function migrate(dir, env, logFile) {
  run("npx", ["prisma", "migrate", "deploy"], { cwd: dir, env, logFile });
  log("migrations applied from", dir);
}

/** The repository's synthetic seed (scripts/seed-staging.ts), bundled the way the Dockerfile does. */
export function seed(dir, env, runDir, staffPassword) {
  const out = join(runDir, `seed-${Date.now()}.mjs`);
  run(
    "npx",
    [
      "esbuild",
      "scripts/seed-staging.ts",
      "--bundle",
      "--platform=node",
      "--format=esm",
      `--outfile=${out}`,
      "--external:pg-native",
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      "--log-level=warning",
    ],
    { cwd: dir, env },
  );
  run("node", [out], { cwd: dir, env: { ...env, SEED_SYNTHETIC_OK: "1", SEED_STAFF_PASSWORD: staffPassword }, logFile: join(runDir, "seed.log") });
  log("seeded");
}

export async function startApp(name, dir, env, runDir, fixedPort) {
  const port = fixedPort ?? (await freePort());
  const logFile = join(runDir, `${name}.log`);
  // "-H localhost": loopback only, and the name Next compares proxy.ts rewrites
  // against (request.url says localhost). With "-H 127.0.0.1" Next 16.4.6 takes
  // every rewrite (signing host, member pages) for an external one and answers 404.
  const proc = start(name, "npx", ["next", "start", "-p", String(port), "-H", "localhost"], { cwd: dir, env, logFile });
  const base = `http://localhost:${port}`;
  await waitFor(
    `${name} on ${port}`,
    async () => {
      if (!proc.isRunning()) throw new Error(`${name} exited, see ${logFile}`);
      const r = await fetch(`http://localhost:${port}/api/health`).catch(() => null);
      return r !== null;
    },
    { timeoutMs: 120_000, everyMs: 500 },
  );
  log(name, "listening on", base);
  return { port, logFile, proc, stop: proc.stop };
}
