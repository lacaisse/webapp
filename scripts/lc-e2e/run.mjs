#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Local end-to-end run of the Safe feature on an anvil fork of Gnosis.
// Nothing is sent to a live chain or service and no real key is used: see
// scripts/lc-e2e/README.md. Usage:
//
//   node scripts/lc-e2e/run.mjs [--mode new|upgrade|old-smoke|sign|sign-upgrade|all] [--only a,b] [--headed]
//                               [--skip-build] [--old-commit <rev>] [--fork-url <url>]
//                               [--fork-block <n>] [--keep] [--mail lettermint|resend]
//
// Exit code: 0 = every flow passed or is not possible yet, 1 = a flow failed,
// 2 = the harness itself could not run.

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

const statSafe = (f) => {
  try {
    return statSync(f).size;
  } catch {
    return 0;
  }
};
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { assertNoEnvFiles, buildApp, codeAt, migrate, prismaGenerate, seed, startApp } from "./lib/app.mjs";
import { launchChrome, newPerson } from "./lib/browser.mjs";
import { chainReads, FORK_URL_DEFAULT, rpc, startAnvil, startRpcProxy } from "./lib/chain.mjs";
import { startCowApi } from "./lib/cow.mjs";
import { mailEnv, makeCerts, startEgressTrap, startFrontProxy, startMailSink, startTxService } from "./lib/mocks.mjs";
import { Ui } from "./lib/pages.mjs";
import { startPostgres } from "./lib/postgres.mjs";
import { cleanupAll, log, onCleanup, removeOnCleanup } from "./lib/proc.mjs";
import { Blocked, FLOWS, OLD_SMOKE, OLD_SMOKE_FLOWS, POST_UPGRADE, PRE_UPGRADE, UPGRADE_FLOWS, WXDAI } from "./flows.mjs";
import { SIGN_FLOWS, SIGN_UPGRADE_OFF, SIGN_UPGRADE_OFF_AGAIN, SIGN_UPGRADE_ON } from "./sign-flows.mjs";

const REPO = resolve(fileURLToPath(import.meta.url), "../../..");
const ROOT = "/tmp/lc-e2e";
const BREAD = "0xa555d5344f6FB6c65da19e403Cb4c1eC4a1a5Ee3";
// Fund.domain is always the canonical <sub>.lacaisse.eu; the app serves it at <sub>.<APP_DOMAIN> (services/fund/host.ts).
const FUND_DOMAIN = "alpha.lacaisse.eu";
const COW_HOST = "api.cow.fi";
const MODES = ["all", "new", "upgrade", "old-smoke", "sign", "sign-upgrade"];
/** The hosts under an apex: the fund, the auth host and the signing host. */
const hostsFor = (apex) => ({ apex, fund: `alpha.${apex}`, auth: `auth.${apex}`, sign: `sign.${apex}` });

function parseArgs(argv) {
  const a = { mode: "new", only: null, headed: false, skipBuild: false, oldCommit: "e41b53c", forkUrl: FORK_URL_DEFAULT, forkBlock: null, keep: false, mail: "lettermint" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--mode") a.mode = v();
    else if (k === "--only") a.only = v().split(",");
    else if (k === "--headed") a.headed = true;
    else if (k === "--skip-build") a.skipBuild = true;
    else if (k === "--old-commit") a.oldCommit = v();
    else if (k === "--fork-url") a.forkUrl = v();
    else if (k === "--fork-block") a.forkBlock = Number(v());
    else if (k === "--keep") a.keep = true;
    else if (k === "--mail") a.mail = v();
    else throw new Error(`unknown option ${k}`);
  }
  if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
  return a;
}

const isLocalUrl = (u) => {
  try {
    const h = new URL(u).hostname;
    return h === "127.0.0.1" || h === "localhost";
  } catch {
    return false;
  }
};

/**
 * The refusal: every endpoint the app is given must be on this machine, the
 * database must be the scratch cluster, the relayer key must be the one this
 * run generated (and unused on the fork). Throws before anything starts.
 */
async function assertSafeEnv(env, { pgPort, relayerKey, anvilUrl }) {
  const problems = [];
  for (const k of ["LOCAL_CHAIN_RPC_URL", "SAFE_TX_SERVICE_URL", "SAFE_QUEUE_SERVICE_URL", "LETTERMINT_BASE_URL", "RESEND_BASE_URL", "HTTPS_PROXY", "HTTP_PROXY"]) {
    if (!isLocalUrl(env[k])) problems.push(`${k} is not local: ${env[k]}`);
  }
  for (const k of ["DATABASE_URL", "DIRECT_URL"]) {
    const u = new URL(env[k]);
    if (u.hostname !== "127.0.0.1" || Number(u.port) !== pgPort) problems.push(`${k} is not the scratch database`);
  }
  if (env.SAFE_RELAYER_PRIVATE_KEY !== relayerKey) problems.push("SAFE_RELAYER_PRIVATE_KEY is not the harness's throwaway key");
  for (const k of ["CITIZENPAY_API_BASE_URL", "CITIZENPAY_BUNDLER_URL", "SAFE_API_KEY", "DATABASE_CA_CERT"]) {
    if (env[k]) problems.push(`${k} must be unset`);
  }
  if (!isLocalUrl(anvilUrl)) problems.push("anvil is not local");
  const relayer = privateKeyToAccount(relayerKey).address;
  const nonce = parseInt(await rpc(anvilUrl, "eth_getTransactionCount", [relayer, "latest"]), 16);
  if (nonce !== 0) problems.push(`the relayer ${relayer} has a history on the fork (nonce ${nonce}): not a fresh key`);
  if (problems.length) throw new Error(`refusing to start:\n - ${problems.join("\n - ")}`);
}

/** Fund rows the flows need on top of the synthetic seed. */
function seedExtra(sql, people) {
  const fundId = sql(`SELECT id FROM "Fund" WHERE domain = '${FUND_DOMAIN}'`);
  if (!fundId) throw new Error(`the seed did not create ${FUND_DOMAIN}`);
  sql(`UPDATE "Fund" SET "tokenAddress" = '${WXDAI}', "tokenDecimals" = 18, "tokenSymbol" = 'WXDAI', "tokenChainId" = 100,
       "showNativeBalance" = true, "showEureBalance" = true WHERE id = '${fundId}'`);
  sql(`INSERT INTO "FundDisplayToken" (id, "fundId", address, symbol, name, decimals)
       VALUES ('e2e-bread', '${fundId}', '${BREAD}', 'BREAD', 'Breadchain Crowdstaking', 18) ON CONFLICT DO NOTHING`);
  const ucols = sql(`SELECT string_agg(quote_ident(column_name), ',') FROM information_schema.columns WHERE table_name = 'User' AND column_name NOT IN ('id','email','name')`);
  const acols = sql(`SELECT string_agg(quote_ident(column_name), ',') FROM information_schema.columns WHERE table_name = 'Account' AND column_name NOT IN ('id','accountId','userId')`);
  const template = people.A.email;
  for (const p of Object.values(people)) {
    if (!sql(`SELECT id FROM "User" WHERE email = '${p.email}'`)) {
      sql(`INSERT INTO "User" (id, email, name, ${ucols}) SELECT gen_random_uuid(), '${p.email}', '${p.name}', ${ucols} FROM "User" WHERE email = '${template}'`);
      const uid = sql(`SELECT id FROM "User" WHERE email = '${p.email}'`);
      sql(`INSERT INTO "Account" (id, "accountId", "userId", ${acols}) SELECT gen_random_uuid(), '${uid}', '${uid}', ${acols}
           FROM "Account" WHERE "userId" = (SELECT id FROM "User" WHERE email = '${template}') AND "providerId" = 'credential'`);
    }
    const uid = sql(`SELECT id FROM "User" WHERE email = '${p.email}'`);
    p.userId = uid;
    sql(`UPDATE "User" SET name = '${p.name}' WHERE id = '${uid}'`);
    const role = p.role;
    if (!role) continue; // not a member of the fund
    if (sql(`SELECT id FROM "FundMember" WHERE "userId" = '${uid}' AND "fundId" = '${fundId}'`)) {
      sql(`UPDATE "FundMember" SET role = '${role}' WHERE "userId" = '${uid}' AND "fundId" = '${fundId}'`);
    } else {
      sql(`INSERT INTO "FundMember" (id, "userId", "fundId", role, "updatedAt") VALUES (md5(random()::text), '${uid}', '${fundId}', '${role}', now())`);
    }
  }
  return fundId;
}

async function runFlows(ctx, flows, results, only) {
  for (const f of flows) {
    if (only && !only.includes(f.id)) continue;
    const t = Date.now();
    log(`▶ ${f.id}: ${f.title}`);
    for (const ui of Object.values(ctx.ui)) ui.p.issues.splice(0);
    const logStart = ctx.appLog ? statSafe(ctx.appLog) : 0;
    let status;
    let note;
    try {
      note = (await f.run(ctx)) ?? "";
      status = "pass";
    } catch (e) {
      if (e instanceof Blocked) {
        status = "not yet possible";
        note = e.message;
      } else {
        status = "fail";
        note = `${String(e?.message ?? e).split("\n")[0].slice(0, 400)} [during ${Ui.last}]`;
        for (const [who, ui] of Object.entries(ctx.ui)) {
          const file = join(ctx.runDir, `fail-${ctx.phase}-${f.id}-${who}.png`);
          await ui.page.screenshot({ path: file, fullPage: true }).catch(() => {});
        }
        note += ` (screenshots: ${ROOT}/reports/fail-${ctx.phase}-${f.id}-*.png)`;
        const errs = Object.entries(ctx.ui).flatMap(([who, ui]) => ui.p.errors.splice(0).map((x) => `${who}: ${x}`));
        if (errs.length) note += ` browser errors: ${errs.slice(0, 3).join("; ")}`;
      }
    }
    // No CSP violation and no uncaught page error in any flow.
    const issues = Object.entries(ctx.ui).flatMap(([who, ui]) => ui.p.issues.splice(0).map((x) => `${who}: ${x}`));
    if (issues.length) {
      if (status !== "fail") note = `${issues.length} CSP violation(s) / page error(s): ${issues.slice(0, 3).join(" | ")} — flow itself: ${status}: ${note}`;
      else note += ` | also ${issues.length} CSP/page error(s): ${issues.slice(0, 2).join(" | ")}`;
      status = "fail";
    }
    if (status === "fail" && ctx.appLog) {
      const lines = readFileSync(ctx.appLog, "utf8").slice(logStart).split("\n").filter((l) => /error|fail|refus|mismatch|warn/i.test(l));
      if (lines.length) note += ` | server log: ${lines.slice(0, 3).map((l) => l.slice(0, 240)).join(" / ")}`;
    }
    const secs = Math.round((Date.now() - t) / 1000);
    results.push({ phase: ctx.phase, id: f.id, title: f.title, status, note, secs });
    log(`  ${status.toUpperCase()} (${secs} s): ${note}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  mkdirSync(join(ROOT, "cache"), { recursive: true });
  const runDir = mkdtempSync(join(ROOT, `run-${args.mode}-`));
  // Registered first, so it runs last (after the database and the app stopped).
  if (!args.keep) removeOnCleanup("run folder", runDir);
  log("run folder", runDir);

  const nodeBin = process.execPath.replace(/\/node$/, "");
  const baseEnv = {
    PATH: `${nodeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    NEXT_TELEMETRY_DISABLED: "1",
    CHECKPOINT_DISABLE: "1",
  };
  for (const k of ["DATABASE_URL", "SAFE_RELAYER_PRIVATE_KEY", "ALCHEMY_API_KEY", "LETTERMINT_API_TOKEN", "RESEND_API_KEY", "LOCAL_CHAIN_RPC_URL"]) {
    if (process.env[k]) log(`note: ${k} from your shell is ignored (the harness builds its own environment)`);
  }
  assertNoEnvFiles(REPO);

  // Infrastructure.
  const pg = await startPostgres(runDir, "lc_e2e");
  const anvil = await startAnvil(runDir, { forkUrl: args.forkUrl, forkBlock: args.forkBlock });
  // Tokens a flow adds (sign-flows token-marks) are answered by the RPC proxy too.
  const extraTokens = [];
  const proxy = await startRpcProxy(anvil.url, { knownTokens: () => [WXDAI, BREAD, ...extraTokens] });
  const tx = await startTxService();
  const mail = await startMailSink();
  const alchemyHost = "gnosis-mainnet.g.alchemy.com";
  const cow = await startCowApi(anvil.url);
  const certs = makeCerts(runDir, [alchemyHost, COW_HOST]);
  const trap = await startEgressTrap({ intercept: { [alchemyHost]: proxy.url, [COW_HOST]: cow.url }, certs });
  const relayerKey = generatePrivateKey();
  const relayer = privateKeyToAccount(relayerKey).address;

  // sign-upgrade runs under an apex with a dot, so the old keys' rpId (the apex) is
  // checked against the signing host the way it is in production (lacaisse.eu / sign.lacaisse.eu).
  const H = hostsFor(args.mode === "sign-upgrade" ? "lacaisse.test" : "localhost");
  const signMode = args.mode.startsWith("sign");
  const appEnv = {
    ...baseEnv,
    NODE_ENV: "production",
    APP_DOMAIN: H.apex,
    NEXT_PUBLIC_APP_DOMAIN: H.apex,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    APP_CRED_KEY: randomBytes(32).toString("hex"),
    DATABASE_URL: pg.url,
    DIRECT_URL: pg.url,
    SAFE_RELAYER_PRIVATE_KEY: relayerKey,
    LOCAL_CHAIN_RPC_URL: proxy.url,
    LOCAL_CHAIN_ID: "100",
    // Only the old code uses it: its RPC URL is fixed to Alchemy, the trap answers it from the fork.
    ALCHEMY_API_KEY: "lc-e2e-not-a-key",
    SAFE_TX_SERVICE_URL: tx.url,
    SAFE_QUEUE_SERVICE_URL: tx.queueUrl,
    ...mailEnv(mail.url, args.mail),
    CRON_SECRET: randomBytes(16).toString("hex"),
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: trap.url,
    HTTP_PROXY: trap.url,
    NO_PROXY: `localhost,.localhost,127.0.0.1${H.apex === "localhost" ? "" : `,${H.apex},.${H.apex}`}`,
    NODE_EXTRA_CA_CERTS: certs.caFile,
  };
  await assertSafeEnv(appEnv, { pgPort: pg.port, relayerKey, anvilUrl: anvil.url });
  log("environment checked: local RPC, scratch database, throwaway relayer", relayer);
  await rpc(anvil.url, "anvil_setBalance", [relayer, "0x" + (10n ** 20n).toString(16)]);

  const buildEnv = { ...appEnv, NODE_ENV: undefined };
  delete buildEnv.NODE_ENV;
  const newCode = REPO;
  const oldCode = !["upgrade", "old-smoke"].includes(args.mode) ? null : codeAt(REPO, join(ROOT, "cache"), args.oldCommit, buildEnv, { build: true });
  if (oldCode) assertNoEnvFiles(oldCode.dir);
  if (args.skipBuild) prismaGenerate(newCode, buildEnv, join(runDir, "prisma.log"));
  else buildApp(newCode, buildEnv, join(runDir, "build.log"));

  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  const people = {
    A: { email: "owner.alpha@example.org", name: "Test Owner alpha", role: "OWNER" },
    B: { email: "operator.alpha@example.org", name: "Test Operator alpha", role: "ADMIN" },
    C: { email: "e2e.c.alpha@example.org", name: "E2E Person C", role: "ADMIN" },
    D: { email: "e2e.d.alpha@example.org", name: "E2E Person D", role: "ADMIN" },
    // E never signs in: the role-change step-up flow changes E's role.
    E: { email: "e2e.e.alpha@example.org", name: "E2E Person E", role: "VIEWER", noLogin: true },
  };
  if (signMode) {
    // The signing host's answers to other people: not a member, a member below ADMIN, an admin without a key.
    Object.assign(people, {
      F: { email: "e2e.f.outsider@example.org", name: "E2E Person F", role: null, noLogin: true },
      G: { email: "e2e.g.alpha@example.org", name: "E2E Person G", role: "OPERATOR", noLogin: true },
      K: { email: "e2e.k.alpha@example.org", name: "E2E Person K", role: "ADMIN" },
    });
  }

  // Schema + seed: from the old code in `upgrade`, else from the new code.
  const schemaCode = args.mode === "upgrade" ? oldCode.dir : newCode;
  migrate(schemaCode, buildEnv, join(runDir, "migrate.log"));
  seed(schemaCode, buildEnv, runDir, password);
  const fundId = seedExtra(pg.psql, people);

  const appTarget = { port: 0 };
  const frontCerts = makeCerts(runDir, [H.apex, H.auth, H.fund, H.sign, COW_HOST]);
  const front = await startFrontProxy({
    certs: frontCerts,
    target: () => appTarget,
    attempts: trap.attempts,
    extra: { [COW_HOST]: cow.url },
    apex: H.apex,
  });
  const browser = await launchChrome({ headed: args.headed, proxyUrl: front.url, spki: [frontCerts.spki], bfcache: signMode });
  onCleanup("chrome", () => browser.close());
  const results = [];
  const ctx = {
    runDir,
    runTag: new Date().toISOString().slice(0, 16),
    phase: args.mode,
    people,
    fundId,
    sql: pg.psql,
    chain: { url: anvil.url, cast: anvil.cast, read: chainReads(anvil.cast) },
    mocks: { tx, mail, cow },
    state: { stepUps: [] },
    extraTokens,
    ui: {},
    hosts: H,
    // The signing host while it is switched on (set per phase), else null.
    sign: null,
    password,
    browser,
    newPerson: (email) => newPerson(browser, { email, hosts: [H.fund, H.auth, H.apex, H.sign], egress: trap.attempts, allowHosts: [COW_HOST], apex: H.apex }),
    appPort: () => appTarget.port,
    urls: { fund: (p) => `https://${H.fund}${p}`, auth: (p) => `https://${H.auth}${p}`, sign: (p) => `https://${H.sign}${p}`, apex: (p) => `https://${H.apex}${p}` },
  };

  const login = async (port) => {
    appTarget.port = port;
    const urls = ctx.urls;
    for (const [who, p] of Object.entries(people)) {
      if (p.noLogin) continue;
      if (!ctx.ui[who]) {
        const person = await ctx.newPerson(p.email);
        ctx.ui[who] = new Ui(person, urls, password);
        await ctx.ui[who].login();
      } else {
        ctx.ui[who].urls = urls;
      }
    }
  };

  const signEnv = { ...appEnv, SIGNING_HOST: H.sign };
  const setSign = (on) => {
    ctx.sign = on ? H.sign : null;
    for (const ui of Object.values(ctx.ui)) ui.signHost = ctx.sign;
  };
  if (args.mode === "sign") {
    // The signing host on from the start, fresh database.
    const app = await startApp("app-sign", newCode, signEnv, runDir);
    ctx.appLog = app.logFile;
    ctx.phase = "sign";
    await login(app.port);
    setSign(true);
    await runFlows(ctx, [...FLOWS, ...SIGN_FLOWS], results, args.only);
  } else if (args.mode === "sign-upgrade") {
    // Release 1 behaviour first (no SIGNING_HOST), then the same database with it, then off again.
    const off = await startApp("app-sign-off", newCode, appEnv, runDir);
    ctx.appLog = off.logFile;
    ctx.phase = "sign-off";
    await login(off.port);
    setSign(false);
    await runFlows(ctx, SIGN_UPGRADE_OFF, results, args.only);
    const port = off.port;
    await off.stop();
    const on = await startApp("app-sign-on", newCode, signEnv, runDir, port);
    appTarget.port = on.port;
    ctx.appLog = on.logFile;
    ctx.phase = "sign-on";
    setSign(true);
    await runFlows(ctx, SIGN_UPGRADE_ON, results, args.only);
    await on.stop();
    const again = await startApp("app-sign-off-again", newCode, appEnv, runDir, port);
    appTarget.port = again.port;
    ctx.appLog = again.logFile;
    ctx.phase = "sign-off-again";
    setSign(false);
    await runFlows(ctx, SIGN_UPGRADE_OFF_AGAIN, results, args.only);
  } else if (args.mode === "new") {
    const app = await startApp("app-new", newCode, appEnv, runDir);
    ctx.appLog = app.logFile;
    await login(app.port);
    await runFlows(ctx, FLOWS, results, args.only);
  } else if (args.mode === "old-smoke") {
    const app = await startApp("app-old", oldCode.dir, appEnv, runDir);
    ctx.appLog = app.logFile;
    ctx.phase = "old-on-new-schema";
    await login(app.port);
    await runFlows(ctx, [...FLOWS.filter((f) => OLD_SMOKE.includes(f.id)), ...OLD_SMOKE_FLOWS], results, args.only);
  } else {
    // upgrade: old code fills the database, then the new code takes over on the same port.
    const old = await startApp("app-old", oldCode.dir, appEnv, runDir);
    ctx.appLog = old.logFile;
    ctx.phase = "old";
    await login(old.port);
    await runFlows(ctx, [...FLOWS.filter((f) => PRE_UPGRADE.includes(f.id)), ...UPGRADE_FLOWS], results, null);
    await old.stop();
    migrate(newCode, buildEnv, join(runDir, "migrate.log"));
    log("migrated to the new schema");
    const app = await startApp("app-new", newCode, appEnv, runDir);
    appTarget.port = app.port;
    ctx.appLog = app.logFile;
    ctx.phase = "upgraded";
    await runFlows(ctx, [...POST_UPGRADE, ...FLOWS], results, args.only);
  }

  // Report.
  const secs = Math.round((Date.now() - t0) / 1000);
  // chrome: = the browser's own traffic, browser: = requests from the pages, the rest = the app's server.
  const egress = [...trap.attempts].map(([h, n]) => `${h} ×${n}`);
  const rows = results.map((r) => `| ${r.phase} | ${r.id} | ${r.status} | ${r.secs} s | ${r.note.replace(/\|/g, "/")} |`);
  const md = [
    `# lc-e2e ${args.mode} — ${new Date().toISOString()}`,
    "",
    `Run time ${secs} s. Code ${newCode}${oldCode ? `, old ${oldCode.sha}` : ""}. Fork block ${anvil.block}. Relayer ${relayer} (throwaway).`,
    "",
    "| phase | flow | result | time | note |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    `Egress refused or answered locally: ${egress.join(", ") || "none"}`,
    `RPC methods: ${Object.entries(proxy.stats).map(([m, n]) => `${m} ×${n}`).join(", ")}`,
    `Transaction service calls: ${tx.calls.length}; mails in the sink: ${mail.mails.length}`,
    `Transaction service routes: ${Object.entries(tx.calls.reduce((m, c) => { const k = c.replace(/0x[0-9a-fA-F]{40,64}/g, "<hex>"); m[k] = (m[k] ?? 0) + 1; return m; }, {})).map(([k, n]) => `${k} ×${n}`).join(", ") || "none"}`,
    "",
  ].join("\n");
  const reportDir = join(ROOT, "reports");
  mkdirSync(reportDir, { recursive: true });
  const reportFile = process.env.LC_E2E_REPORT || join(reportDir, `${args.mode}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(reportFile, md);
  // Screenshots survive the run folder.
  for (const f of readdirSync(runDir).filter((f) => f.endsWith(".png"))) copyFileSync(join(runDir, f), join(reportDir, f));
  // The app logs go along when something failed.
  if (results.some((r) => r.status === "fail")) {
    for (const f of readdirSync(runDir).filter((f) => /^app-.*\.log$/.test(f))) copyFileSync(join(runDir, f), reportFile.replace(/\.md$/, `-${f}`));
  }
  if (args.keep) log("kept", runDir);
  console.log(`\n${md}`);
  log("report:", reportFile);
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

/** `--mode all`: the five modes one after the other, each on fresh infrastructure; one report. */
async function all() {
  const { spawnSync } = await import("node:child_process");
  const { readFileSync, rmSync } = await import("node:fs");
  const argv = process.argv.slice(2);
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--mode") i++;
    else rest.push(argv[i]);
  }
  const t0 = Date.now();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(join(ROOT, "reports"), { recursive: true });
  const parts = [];
  let worst = 0;
  for (const [i, mode] of ["new", "upgrade", "old-smoke", "sign", "sign-upgrade"].entries()) {
    const file = join(ROOT, "reports", `all-${stamp}-${mode}.md`);
    const extra = i > 0 && !rest.includes("--skip-build") ? ["--skip-build"] : [];
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--mode", mode, ...rest, ...extra], {
      stdio: "inherit",
      env: { ...process.env, LC_E2E_REPORT: file },
    });
    const code = r.status ?? 2;
    worst = Math.max(worst, code);
    let body = `# ${mode}: harness error (exit ${code}), see the output above\n`;
    try {
      body = readFileSync(file, "utf8");
      rmSync(file);
    } catch {
      // no report: the harness stopped early
    }
    parts.push(body);
  }
  const file = join(ROOT, "reports", `all-${stamp}.md`);
  writeFileSync(file, `Total run time ${Math.round((Date.now() - t0) / 1000)} s, exit ${worst}\n\n${parts.join("\n")}`);
  log("combined report:", file);
  return worst;
}

// A stray rejection (e.g. in a route handler) must not skip the clean-up below.
process.on("unhandledRejection", (e) => console.error(`unhandled rejection (ignored): ${e?.stack ?? e}`));

let code = 2;
try {
  code = process.argv.includes("all") && process.argv[process.argv.indexOf("all") - 1] === "--mode" ? await all() : await main();
} catch (e) {
  console.error(`harness error: ${e?.stack ?? e}`);
  code = 2;
} finally {
  await cleanupAll();
}
process.exit(code);
