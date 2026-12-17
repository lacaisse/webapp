// SPDX-License-Identifier: AGPL-3.0-or-later
// Child processes and cleanup for the local end-to-end harness: every
// process and temporary directory is registered here and torn down in
// reverse order on exit, error or Ctrl-C.

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { createServer } from "node:net";

const cleanups = [];
let cleaning = null;

export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Register a teardown step; steps run last-in first-out. */
export function onCleanup(name, fn) {
  cleanups.push({ name, fn });
}

export async function cleanupAll() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    while (cleanups.length) {
      const { name, fn } = cleanups.pop();
      try {
        await fn();
      } catch (e) {
        log(`cleanup ${name} failed:`, String(e?.message ?? e).slice(0, 200));
      }
    }
  })();
  return cleaning;
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log(`${sig}: cleaning up`);
    cleanupAll().finally(() => process.exit(130));
  });
}

/** A free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Run to completion; throws with the tail of the output on a non-zero exit. */
export function run(cmd, args, { env, cwd, logFile, allowFail = false } = {}) {
  const r = spawnSync(cmd, args, { env, cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (logFile) createWriteStream(logFile, { flags: "a" }).end(`$ ${cmd} ${args.join(" ")}\n${out}\n`);
  if ((r.status !== 0 || r.error) && !allowFail) {
    throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} failed (${r.status ?? r.error}): ${out.slice(-1500)}`);
  }
  return { status: r.status, out };
}

/**
 * Start a long-running process with its output in `logFile`; it is killed
 * (process group, TERM then KILL) at cleanup.
 */
export function start(name, cmd, args, { env, cwd, logFile }) {
  const out = createWriteStream(logFile, { flags: "a" });
  const child = spawn(cmd, args, { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  let exited = false;
  child.on("exit", (code, signal) => {
    exited = true;
    out.write(`\n[${name} exited ${code ?? signal}]\n`);
  });
  const stop = async () => {
    if (exited) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 50 && !exited; i++) await sleep(100);
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  };
  onCleanup(name, stop);
  return { child, isRunning: () => !exited, stop };
}

export function removeOnCleanup(name, dir) {
  onCleanup(name, () => rmSync(dir, { recursive: true, force: true }));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `probe` until it returns a truthy value or `timeoutMs` passes. */
export async function waitFor(what, probe, { timeoutMs = 60_000, everyMs = 300 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last.message ?? last).slice(0, 200)}` : ""}`);
}
