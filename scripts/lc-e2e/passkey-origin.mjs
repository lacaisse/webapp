#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Login passkeys on every host type, in Chrome with a virtual authenticator,
// against the built app (`next build` + `next start`) and a scratch Postgres.
// A flow of its own, separate from run.mjs (no chain needed). Usage:
//
//   node scripts/lc-e2e/passkey-origin.mjs [--code this|<rev>]... [--headed] [--keep] [--mail lettermint|resend]
//
// Each `--code` is built and checked in turn (default: this checkout). `this`
// is this checkout, anything else a git revision exported under the cache
// folder. Expectations: `--expect fixed|plugin` per code, default `fixed`
// for this checkout and `plugin` (the plugin's own origin rule, before the
// serving-origin check) for a revision, e.g.
//
//   node scripts/lc-e2e/passkey-origin.mjs --code origin/main --code this
//
// The apex is `lacaisse.test`: browsers refuse an rpId of "localhost" for
// `*.localhost` pages. Chrome reaches every host through the harness's front
// proxy (throwaway certificate, https on the default port like production);
// `alpha.lacaisse.test` and `beta.lacaisse.test` are the seeded funds
// `alpha.lacaisse.eu` and `beta.lacaisse.eu` (services/fund/host.ts maps them).
//
// Exit code: 0 = every check as expected, 1 = a check differs, 2 = harness error.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { assertNoEnvFiles, buildApp, codeAt, migrate, seed, startApp } from "./lib/app.mjs";
import { launchChrome, newPerson } from "./lib/browser.mjs";
import { mailEnv, makeCerts, startEgressTrap, startFrontProxy, startMailSink } from "./lib/mocks.mjs";
import { TEXTS as T, msg } from "./lib/pages.mjs";
import { startPostgres } from "./lib/postgres.mjs";
import { cleanupAll, freePort, log, onCleanup, removeOnCleanup } from "./lib/proc.mjs";

const REPO = resolve(fileURLToPath(import.meta.url), "../../..");
const ROOT = "/tmp/lc-e2e-passkey-origin";
const APEX = "lacaisse.test";
const AUTH = `auth.${APEX}`;
const ALPHA = `alpha.${APEX}`;
const BETA = `beta.${APEX}`;
const HOSTS = [APEX, AUTH, ALPHA, BETA];
const OWNER = "owner.alpha@example.org";
const url = (host, path = "/") => `https://${host}${path}`;

function parseArgs(argv) {
  const a = { codes: [], expects: [], headed: false, keep: false, mail: "lettermint" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--code") a.codes.push(argv[++i]);
    else if (k === "--expect") a.expects.push(argv[++i]);
    else if (k === "--headed") a.headed = true;
    else if (k === "--keep") a.keep = true;
    else if (k === "--mail") a.mail = argv[++i];
    else throw new Error(`unknown option ${k}`);
  }
  if (!a.codes.length) a.codes.push("this");
  return a;
}

// --- in-page ceremonies (what services/auth/client.ts does, step by step) ---

/** GET the assertion options on the page's host: the challenge cookie lands there. */
const authOptions = (page) =>
  page.evaluate(async () => {
    const r = await fetch("/api/auth/passkey/generate-authenticate-options", { credentials: "include" });
    return { status: r.status, options: r.ok ? await r.json() : null };
  });

/** An assertion made by the authenticator on the page's host, for `options` (from any host). */
const assertion = (page, options) =>
  page.evaluate(async (options) => {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON({ ...options, allowCredentials: [] });
    const cred = await navigator.credentials.get({ publicKey });
    return cred.toJSON();
  }, options);

/** POST a credential to an endpoint on the page's host; returns the status and error code. */
const post = (page, path, body) =>
  page.evaluate(
    async ({ path, body }) => {
      const r = await fetch(path, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => null);
      return { status: r.status, code: j?.code ?? null };
    },
    { path, body },
  );

/** Confirm with a passkey: options and POST on `serving`, the credential made on `madeOn`. */
async function confirmAcross(page, serving, madeOn) {
  await page.goto(url(serving, "/api/health"));
  const opts = await authOptions(page);
  if (opts.status !== 200) return { status: opts.status, code: "options" };
  if (madeOn !== serving) await page.goto(url(madeOn, "/api/health"));
  const cred = await assertion(page, opts.options);
  if (madeOn !== serving) await page.goto(url(serving, "/api/health"));
  return post(page, "/api/auth/passkey/verify-authentication", { response: cred });
}

/** Add a login passkey on the page's host (needs a session and a step-up proof there). */
async function registerHere(page) {
  return page.evaluate(async () => {
    const r = await fetch("/api/auth/passkey/generate-register-options", { credentials: "include" });
    if (!r.ok) return { status: r.status, code: "options" };
    const options = await r.json();
    // The authenticator already holds this user's apex credential: no exclusion
    // list, so it makes a second one (the server does not look at it).
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON({ ...options, excludeCredentials: [] });
    const cred = await navigator.credentials.create({ publicKey });
    const v = await fetch("/api/auth/passkey/verify-registration", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: cred.toJSON(), name: "fund host key" }),
    });
    const j = await v.json().catch(() => null);
    return { status: v.status, code: j?.code ?? null };
  });
}

// --- UI steps ---

async function login(page, password) {
  await page.goto(url(AUTH, `/login?return_to=${encodeURIComponent(url(ALPHA, "/team"))}`));
  await page.fill("#email", OWNER);
  await page.fill("#password", password);
  await page.getByRole("button", { name: T.signIn }).click();
  await page.waitForURL((u) => u.hostname === ALPHA && !u.pathname.includes("/login"), { timeout: 60_000 });
}

/** Through the auth host's hand-off to a session on the apex, then add a passkey on /account/security. */
async function addApexPasskey(page, password) {
  await page.goto(url(AUTH, `/login?return_to=${encodeURIComponent(url(APEX, "/account/security"))}`));
  await page.waitForURL((u) => u.hostname === APEX && u.pathname === "/account/security", { timeout: 60_000 });
  const done = page.waitForResponse((r) => r.url().endsWith("/api/auth/passkey/verify-registration"), { timeout: 60_000 });
  await page.getByRole("button", { name: msg("account.passkeys.addButton") }).first().click();
  await page.getByRole("button", { name: msg("account.passkeys.registerSubmit") }).click();
  const pw = page.locator(T.reauthPassword);
  await pw.waitFor({ state: "visible", timeout: 20_000 });
  await pw.fill(password);
  await page.getByRole("button", { name: T.reauthConfirm }).click();
  const res = await done;
  return { status: res.status(), code: (await res.json().catch(() => null))?.code ?? null };
}

/** Team page on the fund host: invite an admin, answer the step-up with "Use passkey" (then the password if that fails). */
async function reauthDialogOnFund(page, password) {
  await page.goto(url(ALPHA, "/team"));
  await page.getByRole("button", { name: T.invite }).click();
  const dialog = page.locator("[role=dialog]").last();
  await dialog.locator(T.inviteEmail).fill(`e2e.passkey.${randomBytes(3).toString("hex")}@example.org`);
  await dialog.locator(T.inviteRole).selectOption({ label: "Admin" });
  await dialog.getByRole("button", { name: T.sendInvite }).click();
  const pw = page.locator(T.reauthPassword);
  await pw.waitFor({ state: "visible", timeout: 20_000 });
  const verified = page.waitForResponse((r) => r.url().endsWith("/api/auth/passkey/verify-authentication"), { timeout: 60_000 });
  await page.getByRole("button", { name: msg("auth.reauth.passkeyButton") }).click();
  const res = await verified;
  const out = { status: res.status(), code: (await res.json().catch(() => null))?.code ?? null };
  await page.waitForTimeout(1_500);
  if (await pw.isVisible().catch(() => false)) {
    // The passkey was refused: the password gives this session its step-up proof instead.
    await pw.fill(password);
    await page.getByRole("button", { name: T.reauthConfirm }).click();
    await pw.waitFor({ state: "hidden", timeout: 30_000 });
    out.thenPassword = true;
  }
  return out;
}

// --- checks ---

const OK = 200;
const NO = 400;
/** [id, description, expected status with the serving-origin check, with the plugin's own rule]. */
const CHECKS = [
  ["apex-register", "add a login passkey on the apex (UI, /account/security)", OK, OK],
  ["auth-own", "confirm on the auth host with its own credential", OK, OK],
  ["apex-own", "confirm on the apex with its own credential", OK, OK],
  ["fund-reauth", "re-auth dialog on a fund host, 'Use passkey' (UI)", OK, NO],
  ["fund-own", "confirm on a fund host with its own credential", OK, NO],
  ["fund-register", "add a login passkey on a fund host", OK, NO],
  ["fund-from-sibling", "a sibling fund's credential on a fund host", NO, NO],
  ["fund-from-auth", "the auth host's credential on a fund host", NO, OK],
  ["fund-from-apex", "the apex's credential on a fund host", NO, OK],
  ["apex-from-auth", "the auth host's credential on the apex", NO, OK],
  ["auth-from-fund", "a fund's credential on the auth host", NO, NO],
];

async function runChecks(browser, egress, password) {
  const person = await newPerson(browser, { email: OWNER, hosts: HOSTS, egress, allowHosts: HOSTS });
  const { page } = person;
  const got = {};
  const step = async (id, fn) => {
    try {
      got[id] = await fn();
    } catch (e) {
      got[id] = { status: "error", code: String(e?.message ?? e).split("\n")[0].slice(0, 160) };
    }
    log(id, JSON.stringify(got[id]));
  };
  await login(page, password);
  await step("apex-register", () => addApexPasskey(page, password));
  await step("auth-own", () => confirmAcross(page, AUTH, AUTH));
  await step("apex-own", () => confirmAcross(page, APEX, APEX));
  await step("fund-reauth", () => reauthDialogOnFund(page, password));
  await step("fund-own", () => confirmAcross(page, ALPHA, ALPHA));
  // The session on the fund host now has a step-up proof (passkey or password above).
  await step("fund-register", async () => {
    await page.goto(url(ALPHA, "/api/health"));
    return registerHere(page);
  });
  await step("fund-from-sibling", () => confirmAcross(page, ALPHA, BETA));
  await step("fund-from-auth", () => confirmAcross(page, ALPHA, AUTH));
  await step("fund-from-apex", () => confirmAcross(page, ALPHA, APEX));
  await step("apex-from-auth", () => confirmAcross(page, APEX, AUTH));
  await step("auth-from-fund", () => confirmAcross(page, AUTH, ALPHA));
  await person.context.close();
  return got;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  mkdirSync(join(ROOT, "cache"), { recursive: true });
  mkdirSync(join(ROOT, "reports"), { recursive: true });
  const runDir = mkdtempSync(join(ROOT, "run-"));
  if (!args.keep) removeOnCleanup("run folder", runDir);
  log("run folder", runDir);
  assertNoEnvFiles(REPO);

  const nodeBin = process.execPath.replace(/\/node$/, "");
  const pg = await startPostgres(runDir, "lc_passkey");
  const mail = await startMailSink();
  const trap = await startEgressTrap();
  const appPort = await freePort();
  const env = {
    PATH: `${nodeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    NEXT_TELEMETRY_DISABLED: "1",
    CHECKPOINT_DISABLE: "1",
    APP_DOMAIN: APEX,
    NEXT_PUBLIC_APP_DOMAIN: APEX,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    APP_CRED_KEY: randomBytes(32).toString("hex"),
    DATABASE_URL: pg.url,
    DIRECT_URL: pg.url,
    ...mailEnv(mail.url, args.mail),
    CRON_SECRET: randomBytes(16).toString("hex"),
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: trap.url,
    HTTP_PROXY: trap.url,
    NO_PROXY: "localhost,127.0.0.1",
  };
  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  migrate(REPO, env, join(runDir, "migrate.log"));
  seed(REPO, env, runDir, password);

  const front = await startFrontProxy({
    certs: makeCerts(runDir, HOSTS),
    target: () => ({ port: appPort }),
    attempts: trap.attempts,
    // The app listens on "localhost" (lib/app.mjs: next start -H localhost).
    extra: Object.fromEntries(HOSTS.map((h) => [h, `http://localhost:${appPort}`])),
  });
  const browser = await launchChrome({ headed: args.headed, proxyUrl: front.url });
  onCleanup("chrome", () => browser.close());

  const runs = [];
  for (const [i, code] of args.codes.entries()) {
    const expect = args.expects[i] ?? (code === "this" ? "fixed" : "plugin");
    const dir =
      code === "this"
        ? (buildApp(REPO, env, join(runDir, "build-this.log")), REPO)
        : codeAt(REPO, join(ROOT, "cache"), code, env, { build: true }).dir;
    // A clean slate for each code: no passkeys, no sessions.
    pg.psql(`DELETE FROM "Passkey"; DELETE FROM "Session"; DELETE FROM "Verification";`);
    const app = await startApp(`app-${i}`, dir, { ...env, NODE_ENV: "production" }, runDir, appPort);
    let got;
    try {
      got = await runChecks(browser, trap.attempts, password);
    } finally {
      await app.stop();
    }
    runs.push({ code, expect, got });
  }

  let failed = false;
  const lines = [`# Login passkeys by host (apex ${APEX})`, ""];
  for (const { code, expect, got } of runs) {
    lines.push(`## ${code} (expected: ${expect === "fixed" ? "serving-origin check" : "plugin's own rule"})`, "");
    lines.push("| check | expected | got | |", "|---|---|---|---|");
    for (const [id, what, fixed, plugin] of CHECKS) {
      const want = expect === "fixed" ? fixed : plugin;
      const g = got[id] ?? { status: "not run" };
      const ok = g.status === want;
      if (!ok) failed = true;
      const extra = [g.code, g.thenPassword ? "then password" : null].filter(Boolean).join(", ");
      lines.push(`| ${what} | ${want} | ${g.status}${extra ? ` (${extra})` : ""} | ${ok ? "ok" : "DIFFERS"} |`);
    }
    lines.push("");
  }
  const egress = [...trap.attempts.entries()].map(([h, n]) => `${h} ×${n}`).join(", ");
  lines.push(`Refused egress: ${egress || "none"}`);
  const report = lines.join("\n");
  const file = join(ROOT, "reports", `passkey-origin-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, `${report}\n`);
  console.log(`\n${report}\n`);
  log("report:", file);
  return failed ? 1 : 0;
}

let code = 2;
try {
  code = await main();
} catch (e) {
  console.error(`harness error: ${e?.stack ?? e}`);
  code = 2;
} finally {
  await cleanupAll();
}
process.exit(code);
