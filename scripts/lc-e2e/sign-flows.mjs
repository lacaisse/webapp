// SPDX-License-Identifier: AGPL-3.0-or-later
// Flows of the signing host (SIGNING_HOST): modes `sign` (on from the start)
// and `sign-upgrade` (release 1 first, then on, then off again). The existing
// flows (flows.mjs) also run through the signing host in mode `sign`: the
// page objects follow the links the fund pages show (lib/pages.mjs).
//
// Order matters more than timing here: opening a Safe page syncs it (30 s
// debounce) and may execute a transaction, so rows are changed in the database
// only while no page of that Safe is (re)loaded, as in flows.mjs address-differs.

import { request as httpRequest } from "node:http";

import { getAddress, keccak256, parseEther, toHex } from "viem";

import { addAuthenticator, copyCredentials } from "./lib/browser.mjs";
import { dealErc20, erc20TransferData, safeTxHash } from "./lib/chain.mjs";
import { matchesAnyLocale, msg, msgRe, TEXTS as T } from "./lib/pages.mjs";
import { sleep, waitFor } from "./lib/proc.mjs";
import { Blocked, FLOWS, H, WXDAI } from "./flows.mjs";

const { expect, q, lower, randomAddress, activeSigner, waitNonce, fundWxdai, rowAt, checkFacts, proposeTransfer, signChecked, withdrawOpen, proofRow } = H;
const flat = (s) => (s ?? "").replace(/\s+/g, " ").trim();
const byId = (id) => FLOWS.find((f) => f.id === id);

/** The Safe these flows use (created by sign-safe in mode sign, by create in sign-upgrade). */
const S2 = (ctx) => ctx.state.signSafe ?? { safeId: ctx.state.safeId, safeAddress: ctx.state.safeAddress };

/** A request straight to the app (no browser), with the Host header of `host`. */
function appRequest(ctx, { method = "GET", path, host, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "localhost", port: ctx.appPort(), method, path, headers: { host, "x-forwarded-proto": "https", cookie: "locale=en", ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const txIdAt = (ctx, safeId, nonce) =>
  ctx.sql(`SELECT id FROM "FundSafeTransaction" WHERE "safeId" = ${q(safeId)} AND nonce = ${nonce} AND status = 'PENDING' ORDER BY "createdAt" DESC LIMIT 1`);
const sigCount = (ctx, txId, userId) =>
  Number(ctx.sql(`SELECT count(*) FROM "FundSafeSignature" WHERE "transactionId" = ${q(txId)}${userId ? ` AND "userId" = ${q(userId)}` : ""}`));
/** How many assertions the person's virtual authenticator has made (all its credentials). */
const assertions = async (ui) => (await ui.p.credentials()).reduce((n, c) => n + (c.signCount ?? 0), 0);

/** Rewrites a pending row: another recipient, the hash recomputed from the new fields, signatures dropped. */
function tamperRow(ctx, safe, nonce) {
  const row = rowAt(ctx, safe.safeId, safe.safeAddress, nonce, "PENDING");
  expect(row, `no pending row #${nonce}`);
  const data = erc20TransferData(randomAddress(), parseEther("1"));
  const hash = safeTxHash({ chainId: 100, safe: safe.safeAddress, to: WXDAI, value: row.value, data, operation: row.operation, nonce });
  ctx.sql(`DELETE FROM "FundSafeSignature" WHERE "transactionId" = ${q(row.id)}`);
  ctx.sql(`UPDATE "FundSafeTransaction" SET data = ${q(data)}, "safeTxHash" = ${q(hash)} WHERE id = ${q(row.id)}`);
  return row.id;
}

/**
 * A browser context of its own for `email` (fresh cookies, its own authenticator):
 * opens `url`, signs in on the auth host when sent there, returns where it ended.
 */
async function freshVisit(ctx, email, url, { password = ctx.password, expectLogin = true } = {}) {
  const person = await ctx.newPerson(email);
  const page = person.page;
  const seen = [];
  page.on("framenavigated", (f) => f === page.mainFrame() && seen.push(f.url()));
  await page.goto(url);
  await page.waitForLoadState("networkidle").catch(() => {});
  if (expectLogin) {
    await page.waitForURL((u) => u.host === ctx.hosts.auth && u.pathname.includes("/login"), { timeout: 30_000 });
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.getByRole("button", { name: T.signIn }).click();
    await page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60_000 });
    await page.waitForLoadState("networkidle").catch(() => {});
  }
  return { person, page, seen, close: () => person.context.close() };
}

/** Text a page must not show to someone without access: the transaction's details. */
function leaks(text, { recipient, hash, txId }) {
  const t = text.toLowerCase();
  return [recipient && t.includes(recipient.toLowerCase()) && "recipient", hash && t.includes(hash.toLowerCase()) && "safeTxHash", txId && /tx-facts/.test(t) && "facts"].filter(Boolean);
}

/** navigator.credentials.get / create for rpId = `rp` in the page's own context. */
async function webauthnFor(page, rp) {
  return page.evaluate(async (rp) => {
    const out = {};
    try {
      await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), rpId: rp, allowCredentials: [], userVerification: "preferred", timeout: 5000 } });
      out.get = "resolved";
    } catch (e) {
      out.get = e.name;
    }
    try {
      await navigator.credentials.create({
        publicKey: {
          challenge: new Uint8Array(32),
          rp: { id: rp, name: "lc-e2e" },
          user: { id: new Uint8Array(16), name: "lc-e2e", displayName: "lc-e2e" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          timeout: 5000,
        },
      });
      out.create = "resolved";
    } catch (e) {
      out.create = e.name;
    }
    return out;
  }, rp);
}

/** Propose a transfer on S2 by `who`, signing it or not; returns { nonce, txId, to }. */
async function pending(ctx, who, { amount = "0.1", sign = false } = {}) {
  const safe = S2(ctx);
  const to = randomAddress();
  const before = Number(ctx.sql(`SELECT coalesce(max(nonce), -1) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
  const r = await ctx.ui[who].proposeTransfer(safe.safeId, { to, amount, token: "WXDAI", sign });
  const nonce = r.sign?.nonce ?? Number(ctx.sql(`SELECT max(nonce) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
  expect(nonce > before, `no new proposal after "${r.text}"`);
  return { nonce, txId: txIdAt(ctx, safe.safeId, nonce), to, facts: r.sign };
}

/** On the auth host's login form (waits for it): signs in as `email` and waits until the page left /login. */
async function loginHere(ctx, page, email) {
  await page.waitForURL((u) => u.host === ctx.hosts.auth && u.pathname.includes("/login"), { timeout: 30_000 });
  await page.fill("#email", email);
  await page.fill("#password", ctx.password);
  await page.getByRole("button", { name: T.signIn }).click();
  await page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
}

/** Records the main frame's navigations of `page` as "METHOD status url". */
function navHops(page) {
  const hops = [];
  page.on("response", (r) => {
    const req = r.request();
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) hops.push(`${req.method()} ${r.status()} ${r.url()}`);
  });
  return hops;
}

/** The older-key badges on a Safe's Signers tab, in total and on the row naming `who` (a person's name). */
async function olderKeys(ui, safeId, who) {
  await ui.openSafe(safeId, "signers");
  await ui.page.waitForLoadState("networkidle").catch(() => {});
  await sleep(1_000);
  const total = await ui.page.locator(T.olderKey).count();
  const onRow = who ? await ui.page.locator("li, tr").filter({ hasText: who }).filter({ has: ui.page.locator(T.olderKey) }).count() : 0;
  return { total, onRow };
}

const sessionsOf = (ctx, userId) => Number(ctx.sql(`SELECT count(*) FROM "Session" WHERE "userId" = ${q(userId)}`));

/**
 * In `page`: a WebAuthn assertion for the passkey options `opts` (as the server
 * sent them), serialised the way the passkey client posts it.
 */
async function assertionIn(page, opts) {
  return page.evaluate(async (o) => {
    const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
    try {
      const c = await navigator.credentials.get({
        publicKey: {
          challenge: unb64(o.challenge),
          rpId: o.rpId,
          allowCredentials: (o.allowCredentials ?? []).map((x) => ({ ...x, id: unb64(x.id) })),
          userVerification: "required",
          timeout: 10_000,
        },
      });
      return {
        ok: true,
        response: {
          id: c.id,
          rawId: b64(c.rawId),
          type: c.type,
          authenticatorAttachment: c.authenticatorAttachment ?? undefined,
          response: {
            clientDataJSON: b64(c.response.clientDataJSON),
            authenticatorData: b64(c.response.authenticatorData),
            signature: b64(c.response.signature),
            userHandle: c.response.userHandle ? b64(c.response.userHandle) : undefined,
          },
        },
        origin: JSON.parse(new TextDecoder().decode(c.response.clientDataJSON)).origin,
      };
    } catch (e) {
      return { ok: false, error: `${e.name}: ${e.message}` };
    }
  }, opts);
}

/** Same-origin fetch from `page`: { status, body }. */
async function fetchIn(page, path, { method = "GET", body } = {}) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const r = await fetch(path, { method, credentials: "same-origin", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { status: r.status, body: json ?? text.slice(0, 300) };
    },
    { path, method, body },
  );
}

/** Counts `needle` in `text`. */
const occurrences = (text, needle) => (needle ? text.split(needle).length - 1 : 0);

/** A token the signing page does not know (not on its pinned list), shown on the fund pages as a display token. */
const GNO = getAddress("0x9c58bacc331c9aa871afd802db6379a98e80cedb");

const isolationWebauthn = {
  id: "isolation-webauthn",
  title: "a fund page and the auth host cannot use a WebAuthn credential for the signing host (SecurityError)",
  async run(ctx) {
    if (!ctx.sign) throw new Blocked("signing host off");
    const rp = ctx.sign;
    const out = [];
    await ctx.ui.A.accounts();
    const fund = await webauthnFor(ctx.ui.A.page, rp);
    out.push(`fund host: get ${fund.get}, create ${fund.create}`);
    const auth = await freshVisit(ctx, ctx.people.A.email, ctx.urls.auth("/login"), { expectLogin: false });
    try {
      const a = await webauthnFor(auth.page, rp);
      out.push(`auth host: get ${a.get}, create ${a.create}`);
      expect(a.get === "SecurityError" && a.create === "SecurityError", out.join("; "));
    } finally {
      await auth.close();
    }
    expect(fund.get === "SecurityError" && fund.create === "SecurityError", out.join("; "));
    return out.join("; ");
  },
};

// ---------------------------------------------------------------- mode sign

export const SIGN_FLOWS = [
  {
    id: "member-rewrites",
    title: "proxy rewrites work under next start: the fund's member login page and the signing host's start page",
    async run(ctx) {
      // The member page, told apart by its rendered card title (memberLogin.login.title with the fund's name):
      // the raw messages travel to the client on every page, the filled-in title only on this one.
      const fundName = ctx.sql(`SELECT name FROM "Fund" WHERE id = ${q(ctx.fundId)}`);
      const html = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
      const title = html(msg("memberLogin.login.title").replace("{fundName}", fundName));
      const member = { test: (body) => body.includes(`>${title}<`) };
      ctx.sql(`UPDATE "Fund" SET "memberLoginEnabled" = false WHERE id = ${q(ctx.fundId)}`);
      const off = await appRequest(ctx, { path: "/login", host: ctx.hosts.fund });
      ctx.sql(`UPDATE "Fund" SET "memberLoginEnabled" = true WHERE id = ${q(ctx.fundId)}`);
      let on;
      try {
        on = await appRequest(ctx, { path: "/login", host: ctx.hosts.fund });
      } finally {
        ctx.sql(`UPDATE "Fund" SET "memberLoginEnabled" = false WHERE id = ${q(ctx.fundId)}`);
      }
      expect(!member.test(off.body), `member login off: /login (${off.status}) is the member page`);
      expect(on.status === 200 && member.test(on.body), `member login on: /login answered ${on.status}, not the member page: ${on.body.slice(0, 120)}`);
      const home = await appRequest(ctx, { path: "/", host: ctx.hosts.sign });
      expect(home.status === 200 && /signing-host-line/.test(home.body), `signing host /: ${home.status} ${home.body.slice(0, 120)}`);
      return `fund /login: ${off.status} without the member page while member login is off, the member page (rewrite to /member/login) with it on; signing host /: its start page`;
    },
  },
  {
    id: "sign-safe",
    title: "a fresh 2-of-3 Safe (A, B, C, keys on the signing host) for the signing-host flows, funded",
    async run(ctx) {
      for (const w of ["A", "B", "C"]) {
        const row = ctx.sql(`SELECT "rpId" FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "userId" = ${q(ctx.people[w].userId)} AND "replacedAt" IS NULL`);
        expect(row === ctx.sign, `${w}'s active key has rpId ${row}, not the signing host`);
      }
      const r = await ctx.ui.A.createSafe({ name: `E2E sign ${ctx.runTag}`, ownerEmails: ["A", "B", "C"].map((w) => ctx.people[w].email), threshold: 2 });
      ctx.state.signSafe = { safeId: r.id, safeAddress: getAddress(r.address) };
      await fundWxdai(ctx, r.address, parseEther("10"));
      return `${r.address}, 2 of 3, 10 WXDAI; A, B, C keys have rpId ${ctx.sign}`;
    },
  },
  isolationWebauthn,
  {
    id: "signing-host-paths",
    title: "the signing host: 404 for other paths and methods, /signing/* 404 everywhere, documented headers, not frameable",
    async run(ctx) {
      const sign = ctx.sign;
      const fundId = ctx.fundId;
      const id = "abcDEF_123";
      const notFoundOnSign = [
        ["GET", "/accounts"],
        ["GET", "/dashboard"],
        ["GET", "/login"],
        ["GET", "/api/health"],
        ["GET", "/api/health/ready"],
        ["GET", "/api/internal/hostname-allowed?hostname=x"],
        ["POST", "/api/maintenance/reencrypt-app-cred"],
        ["GET", "/api/cron/auth-exchange-cleanup"],
        ["POST", "/api/mcp"],
        ["GET", "/.well-known/webauthn"],
        ["GET", "/.well-known/oauth-protected-resource"],
        ["POST", "/api/auth/sign-in/email"],
        ["GET", "/api/auth/passkey/list-user-passkeys"],
        ["POST", "/api/citizenpay/events"],
        ["OPTIONS", "/"],
        ["POST", `/t/${id}`],
        ["PUT", `/t/${id}`],
        ["DELETE", `/key/${fundId}`],
        ["GET", "/t/a%2e%2e"],
        ["GET", "/t/x/y"],
        ["GET", `/key/${fundId}/x`],
        ["GET", "//accounts"],
        ["GET", "/key/../accounts"],
        ["GET", "/t/a.b"],
        ["GET", "/signing"],
        ["GET", `/signing/t/${id}`],
        ["GET", "/recover/x"],
      ];
      const wrong = [];
      const redirected = [];
      // Next answers a trailing slash or a double slash with a 308 before the proxy runs: followed once, it must end in 404.
      const finalStatus = async (method, path, host, extra = {}) => {
        let r = await appRequest(ctx, { method, path, host, ...extra });
        if ([307, 308].includes(r.status) && r.headers.location) {
          const loc = new URL(r.headers.location, `https://${host}`);
          if (loc.host !== host) return { status: r.status, note: `to ${loc.host}` };
          redirected.push(`${path} → ${loc.pathname}`);
          r = await appRequest(ctx, { method, path: `${loc.pathname}${loc.search}`, host, ...extra });
        }
        return r;
      };
      for (const [method, path] of notFoundOnSign) {
        const r = await finalStatus(method, path, sign, { headers: method === "POST" ? { "content-type": "application/json" } : {}, body: method === "POST" ? "{}" : null });
        if (r.status !== 404) wrong.push(`${method} ${path} → ${r.status}${r.note ? ` ${r.note}` : ""}`);
      }
      for (const host of [ctx.hosts.fund, ctx.hosts.auth, ctx.hosts.apex]) {
        for (const path of ["/signing", `/signing/t/${id}`, `/signing/key/${fundId}`, "/Signing/t/x", "/signing/"]) {
          const r = await finalStatus("GET", path, host);
          if (r.status !== 404) wrong.push(`${host} ${path} → ${r.status}${r.note ? ` ${r.note}` : ""}`);
        }
      }
      expect(!wrong.length, `not 404: ${wrong.join("; ")}`);
      // The documented headers (docs/container.md "Signing host", lib/csp.ts).
      const home = await appRequest(ctx, { path: "/", host: sign });
      const h = home.headers;
      const csp = String(h["content-security-policy"] ?? "");
      const bad = [];
      if (String(h["x-frame-options"]).toUpperCase() !== "DENY") bad.push(`X-Frame-Options ${h["x-frame-options"]}`);
      if (h["cross-origin-opener-policy"] !== "same-origin") bad.push(`COOP ${h["cross-origin-opener-policy"]}`);
      if (h["referrer-policy"] !== "no-referrer") bad.push(`Referrer-Policy ${h["referrer-policy"]}`);
      if (!/default-src 'none'/.test(csp)) bad.push("CSP without default-src 'none'");
      if (!/frame-ancestors 'none'/.test(csp)) bad.push("CSP without frame-ancestors 'none'");
      if (h["x-content-type-options"] !== "nosniff") bad.push(`nosniff ${h["x-content-type-options"]}`);
      if (!/publickey-credentials-get=\(self\)/.test(String(h["permissions-policy"] ?? ""))) bad.push(`Permissions-Policy ${h["permissions-policy"]}`);
      const wk = await appRequest(ctx, { path: "/.well-known/webauthn", host: sign });
      if (wk.status !== 404) bad.push(`/.well-known/webauthn ${wk.status}`);
      expect(!bad.length, `headers: ${bad.join("; ")}`);
      // A fund page cannot frame it.
      const page = ctx.ui.A.page;
      await ctx.ui.A.accounts();
      const before = ctx.ui.A.p.issues.length;
      await page.evaluate((src) => {
        const f = document.createElement("iframe");
        f.id = "lc-e2e-frame";
        f.src = src;
        document.body.appendChild(f);
      }, ctx.urls.sign("/"));
      await sleep(3_000);
      const frame = page.frames().find((f) => f !== page.mainFrame() && (f.url().startsWith(ctx.urls.sign("")) || f.url().startsWith("chrome-error:")));
      const inside = frame ? await frame.locator(T.signingHostLine).count().catch(() => 0) : 0;
      expect(!inside, "the signing host's page rendered inside a fund page's frame");
      await page.evaluate(() => document.getElementById("lc-e2e-frame")?.remove());
      await sleep(1_000);
      // The refusal is reported on the console and as a failed request: expected here, not a finding.
      const signUrl = ctx.urls.sign("/");
      const expected = ctx.ui.A.p.issues
        .splice(before)
        .filter((x) => !/frame|ancestor|X-Frame-Options/i.test(x) && !(x.includes(signUrl) && /ERR_BLOCKED_BY_RESPONSE/.test(x)));
      ctx.ui.A.p.issues.push(...expected);
      const errs = ctx.ui.A.p.errors.splice(0).filter((x) => !(x.includes(signUrl) && /ERR_BLOCKED_BY_RESPONSE/.test(x)));
      ctx.ui.A.p.errors.push(...errs);
      return `${notFoundOnSign.length} paths/methods 404 on ${sign} (after Next's own 308: ${[...new Set(redirected)].join(", ") || "none"}); /signing* 404 on fund, auth and apex hosts; headers as documented (+ nosniff, Permissions-Policy); framed: ${frame ? frame.url().slice(0, 40) : "no frame"}, nothing rendered`;
    },
  },
  {
    id: "return-to",
    title: "return_to the signing host survives the login with its path; a look-alike host is refused",
    async run(ctx) {
      const target = ctx.urls.sign(`/key/${ctx.fundId}`);
      const v = await freshVisit(ctx, ctx.people.B.email, target);
      try {
        const u = new URL(v.page.url());
        expect(u.host === ctx.sign && u.pathname === `/key/${ctx.fundId}`, `after the login: ${v.page.url()}`);
        await v.page.locator(T.keyPage).first().waitFor({ timeout: 30_000 });
      } finally {
        await v.close();
      }
      const notes = [`${target} → login → back on it`];
      for (const evil of [`https://${ctx.sign}.attacker.test/key/${ctx.fundId}`, `https://x${ctx.sign}/key/${ctx.fundId}`, `https://${ctx.sign}@attacker.test/key/x`]) {
        const w = await freshVisit(ctx, ctx.people.B.email, ctx.urls.auth(`/login?return_to=${encodeURIComponent(evil)}`));
        try {
          const evilHost = new URL(evil).host;
          const went = w.seen.filter((x) => {
            try {
              return new URL(x).host === evilHost;
            } catch {
              return false;
            }
          });
          const end = new URL(w.page.url());
          expect(!went.length && end.host !== evilHost && end.host !== ctx.sign, `look-alike ${evil}: went to ${went[0] ?? end.href}`);
          notes.push(`${new URL(evil).host}: refused (ended at ${end.host}${end.pathname})`);
        } finally {
          await w.close();
        }
      }
      return notes.join("; ");
    },
  },
  {
    id: "people",
    title: "not a member, a member below ADMIN and an admin without a key on the Safe: documented answers at /t and /key, no transaction details",
    async run(ctx) {
      const safe = S2(ctx);
      await withdrawOpen({ ...ctx, state: { ...ctx.state, safeId: safe.safeId, safeAddress: safe.safeAddress } });
      const p = await pending(ctx, "A");
      const row = rowAt(ctx, safe.safeId, safe.safeAddress, p.nonce, "PENDING");
      const secret = { recipient: p.to, hash: row.hash, txId: p.txId };
      const notes = [];
      const check = async (who, page, wantT, wantKey) => {
        await page.goto(ctx.urls.sign(`/t/${p.txId}`));
        await page.locator(T.signingProblem).or(page.locator(T.signConfirm)).first().waitFor({ timeout: 60_000 });
        const got = (await page.locator(T.signingProblem).first().getAttribute("data-testid").catch(() => null))?.replace("signing-problem-", "") ?? "ready";
        const text = flat(await page.locator("body").innerText());
        const leaked = leaks(text, secret);
        expect(got === wantT, `${who} at /t: ${got}, expected ${wantT}`);
        expect(!(await page.locator(T.txFacts).count()) && !leaked.length, `${who} at /t sees ${leaked.join(", ") || "the facts"}`);
        await page.goto(ctx.urls.sign(`/key/${ctx.fundId}`));
        await page.locator(T.keyPage).or(page.locator(T.keyNotFound)).first().waitFor({ timeout: 60_000 });
        const key = (await page.locator(T.keyNotFound).count()) ? "not-found" : (await page.locator(T.keyPage).first().getAttribute("data-testid")).replace("key-page-", "");
        expect(key === wantKey, `${who} at /key: ${key}, expected ${wantKey}`);
        notes.push(`${who}: /t ${got}, /key ${key}`);
      };
      for (const who of ["F", "G"]) {
        const v = await freshVisit(ctx, ctx.people[who].email, ctx.urls.sign(`/t/${p.txId}`));
        try {
          await check(who === "F" ? "F (not a member)" : "G (OPERATOR)", v.page, "notFound", "not-found");
        } finally {
          await v.close();
        }
      }
      await check("K (ADMIN, no key)", ctx.ui.K.page, "noKey", "none");
      ctx.state.peopleTx = p;
      return notes.join("; ");
    },
  },
  {
    id: "tamper-sign-host",
    title: "a row changed after /t was opened and before: no signature, nothing executed; a changed seal: address mismatch; an altered server answer: blocked in the browser, the passkey never asked",
    async run(ctx) {
      const safe = S2(ctx);
      const n0 = ctx.chain.read.nonce(safe.safeAddress);
      const p = ctx.state.peopleTx ?? (await pending(ctx, "A"));
      const notes = [];
      // 1. Opened, then changed in the database, then Sign.
      const B = ctx.ui.B;
      await B.page.goto(ctx.urls.sign(`/t/${p.txId}`));
      const f1 = await B.readSignPage();
      expect(f1.state === "ready", `B's /t/${p.txId} is ${f1.state}`);
      const a0 = await assertions(B);
      tamperRow(ctx, safe, p.nonce);
      const r1 = await B.confirmSignPage();
      expect(!r1.ok, `signature accepted on a row changed after opening (${JSON.stringify(r1)})`);
      expect(sigCount(ctx, p.txId) === 0, "a signature was stored on the changed row");
      expect(ctx.chain.read.nonce(safe.safeAddress) === n0, "something executed");
      notes.push(`changed after opening: refused (${r1.problem ?? r1.error.slice(0, 60)}), passkey asked ${(await assertions(B)) - a0}×, nothing stored or executed`);
      // 2. Opened after the change.
      await B.page.goto(ctx.urls.sign(`/t/${p.txId}`));
      const f2 = await B.readSignPage();
      expect(f2.state === "blocked" && !(await B.page.locator(T.signConfirm).count()), `changed before opening: ${f2.state}`);
      notes.push(`changed before opening: ${f2.problem ?? f2.state}, no Sign`);
      await withdrawOpen({ ...ctx, state: { ...ctx.state, safeId: safe.safeId, safeAddress: safe.safeAddress } });
      // 3. The address seal changed: the page says so.
      const p2 = await pending(ctx, "A");
      const seal = proofRow(ctx, safe.safeId).seal;
      ctx.sql(`UPDATE "FundSafe" SET "addressSeal" = ${q(`v1:${Buffer.alloc(32, 9).toString("base64")}`)} WHERE id = ${q(safe.safeId)}`);
      try {
        await B.page.goto(ctx.urls.sign(`/t/${p2.txId}`));
        const f3 = await B.readSignPage();
        expect(f3.state === "problem:addressMismatch", `changed seal: ${f3.state}`);
        expect(!(await B.page.locator(T.signConfirm).count()), "Sign offered with a changed seal");
        notes.push("changed seal: addressMismatch, no Sign");
      } finally {
        ctx.sql(`UPDATE "FundSafe" SET "addressSeal" = ${q(seal)} WHERE id = ${q(safe.safeId)}`);
      }
      // 4. The server's answer altered in the browser: raw fields, hash, summary.
      const row = rowAt(ctx, safe.safeId, safe.safeAddress, p2.nonce, "PENDING");
      const recipLower = p2.to.toLowerCase().slice(2);
      const other = randomAddress();
      const variants = [
        ["raw fields (recipient inside data)", (b) => b.split(recipLower).join(other.toLowerCase().slice(2)), (b) => b.includes(recipLower)],
        ["safeTxHash", (b) => b.split(row.hash.toLowerCase()).join(keccak256(toHex("lc-e2e")).toLowerCase()), (b) => b.includes(row.hash.toLowerCase())],
        ["summary (recipient shown)", (b) => b.split(getAddress(p2.to)).join(getAddress(other)), (b) => b.includes(getAddress(p2.to))],
      ];
      const url = ctx.urls.sign(`/t/${p2.txId}`);
      for (const [name, alter, present] of variants) {
        let changed = false;
        // The original answer is fetched from the app itself (Playwright's own fetch does not use Chrome's proxy).
        await B.page.route(url, async (route) => {
          try {
            const req = route.request();
            const headers = await req.allHeaders();
            delete headers["accept-encoding"];
            for (const k of Object.keys(headers)) if (k.startsWith(":")) delete headers[k];
            const res = await appRequest(ctx, { method: "GET", path: new URL(req.url()).pathname, host: ctx.sign, headers });
            changed = present(res.body);
            const out = { ...res.headers };
            delete out["content-length"];
            delete out["content-encoding"];
            delete out["transfer-encoding"];
            await route.fulfill({ status: res.status, headers: out, body: alter(res.body) });
          } catch (e) {
            await route.abort().catch(() => {});
            changed = `error: ${e.message}`;
          }
        });
        const a1 = await assertions(B);
        try {
          await B.page.goto(url);
          expect(changed === true, `${name}: the server's answer does not contain the value to alter (${changed})`);
          const f = await B.readSignPage();
          expect(f.state === "blocked" && !(await B.page.locator(T.signConfirm).count()), `${name} altered: the page is ${f.state}`);
          expect((await assertions(B)) === a1, `${name} altered: the passkey was asked`);
          notes.push(`${name} altered: blocked, passkey not asked`);
        } finally {
          await B.page.unroute(url);
        }
      }
      expect(sigCount(ctx, p2.txId, ctx.people.B.userId) === 0, "B's signature stored");
      // Untouched again: the same page is signable.
      await B.page.goto(url);
      expect((await B.readSignPage()).state === "ready", "the untouched page is not ready");
      await withdrawOpen({ ...ctx, state: { ...ctx.state, safeId: safe.safeId, safeAddress: safe.safeAddress } });
      return notes.join("; ");
    },
  },
  {
    id: "return-trip",
    title: "after signing, the back link shows the fund page with the fresh state, also through the back/forward cache",
    async run(ctx) {
      const safe = S2(ctx);
      const A = ctx.ui.A;
      const B = ctx.ui.B;
      await A.p.context.addInitScript(() => {
        window.addEventListener("pageshow", (e) => {
          (window.__lcShows ??= []).push(e.persisted);
        });
      });
      // A proposes and signs on /t, the back link: the card shows A's signature, no Sign for A.
      const p = await pending(ctx, "A", { sign: true });
      const u = new URL(A.page.url());
      expect(u.host === ctx.hosts.fund && u.pathname.includes(`/accounts/safes/${safe.safeId}`), `back link led to ${A.page.url()}`);
      const card = A.pendingCard(p.nonce);
      const signLinks = (await card.count()) ? await card.locator(T.signOnHost).count() : 0;
      const pendingText = flat(await A.page.locator("#pending").innerText().catch(() => ""));
      expect(new RegExp(`#${p.nonce}(?!\\d)`).test(pendingText) && signLinks === 0, `fund page after the back link: #${p.nonce} ${signLinks ? "still offers A a Sign" : "not listed"}`);
      // Back to /t (history), B signs elsewhere, forward to the fund page: fresh without a reload.
      // A restore from the back/forward cache fires no load event: wait on the URL itself.
      const onHost = (host) => waitFor(`A on ${host}`, async () => new URL(A.page.url()).host === host, { timeoutMs: 30_000, everyMs: 250 });
      await A.page.goBack({ waitUntil: "commit" });
      await onHost(ctx.sign);
      await signChecked(ctx, "B", p.nonce, {}, safe);
      await waitNonce(ctx, safe.safeAddress, p.nonce + 1);
      // B's own back link: executed, nothing pending for #n.
      const bText = flat(await B.page.locator("#pending").innerText().catch(() => ""));
      expect(!new RegExp(`#${p.nonce}(?!\\d)`).test(bText), `B's fund page after signing still lists #${p.nonce}`);
      await A.page.goForward({ waitUntil: "commit" });
      await onHost(ctx.hosts.fund);
      const shows = await A.page.evaluate(() => window.__lcShows ?? []);
      const fresh = await waitFor(
        "fresh state after forward",
        async () => !new RegExp(`#${p.nonce}(?!\\d)`).test(flat(await A.page.locator("#pending").innerText().catch(() => ""))),
        { timeoutMs: 20_000, everyMs: 500 },
      ).then(() => true, () => false);
      expect(fresh, `forward to the fund page: #${p.nonce} still listed as pending (pageshow persisted: ${JSON.stringify(shows)})`);
      return `A signed #${p.nonce} on /t, the back link showed it signed; B executed it; forward: fresh (${shows.includes(true) ? "restored from the back/forward cache, refreshed on pageshow" : "not from the back/forward cache: reloaded"})`;
    },
  },
  {
    id: "create-form-key-tab",
    title: "create form: the key is registered in a new tab, the typed name stays and the new key can be selected",
    async run(ctx) {
      const K = ctx.ui.K;
      const page = K.page;
      await K.accounts();
      await page.getByRole("button", { name: T.newAccount }).click();
      const kind = page.getByRole("radio", { name: T.safeKind });
      if (await kind.count()) await kind.click();
      const name = `Typed ${ctx.runTag}`;
      await page.fill(T.safeName, name);
      const dialog = page.locator("[role=dialog]").last();
      const box = dialog.locator(`input#safe-member-${ctx.people.K.userId}`).or(dialog.getByRole("checkbox", { name: new RegExp(ctx.people.K.email.replace(/[.]/g, "\\.")) })).first();
      await box.waitFor({ state: "attached", timeout: 30_000 });
      expect(!(await box.isEnabled()), "K, without a key, can already be selected");
      const link = dialog.locator(T.keyOnHost);
      expect(await link.count(), "no key link in the create form");
      expect((await link.first().getAttribute("target")) === "_blank", "the key link does not open a new tab");
      const [popup] = await Promise.all([K.p.context.waitForEvent("page"), link.first().click()]);
      const auth = await addAuthenticator(popup);
      const tab = Object.create(K);
      tab.page = popup;
      const r = await tab.registerOnKeyPage();
      await copyCredentials(auth, K.p.auth);
      await popup.close();
      await page.bringToFront();
      await page.evaluate(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor("K selectable", async () => box.isEnabled(), { timeoutMs: 60_000, everyMs: 500 });
      const kept = await page.inputValue(T.safeName);
      expect(kept === name, `typed name now "${kept}"`);
      await page.keyboard.press("Escape").catch(() => {});
      return `key ${r.address} registered in the new tab (step-up ${r.stepped ? "asked" : "not asked"}); back in the form: name kept, K selectable`;
    },
  },
  {
    id: "session-isolation",
    title: "a fund host session is not valid on the signing host and the other way round; a step-up proof from the fund host does not count there",
    async run(ctx) {
      const A = ctx.ui.A;
      const all = await A.p.context.cookies();
      const notes = [];
      const moveCookies = (from, to) => all.filter((c) => c.domain.replace(/^\./, "") === from).map((c) => ({ ...c, domain: to }));
      // Fund cookies on the signing host, signing-host cookies on the fund host.
      for (const [from, to, url] of [
        [ctx.hosts.fund, ctx.sign, ctx.urls.sign(`/key/${ctx.fundId}`)],
        [ctx.sign, ctx.hosts.fund, ctx.urls.fund("/accounts")],
      ]) {
        const moved = moveCookies(from, to);
        expect(moved.length, `A has no cookies on ${from}`);
        const v = await ctx.newPerson(`${A.p.email} (copied cookies)`);
        try {
          await v.context.addCookies(moved);
          await v.page.goto(url);
          await v.page.waitForLoadState("networkidle").catch(() => {});
          const end = new URL(v.page.url());
          expect(end.host === ctx.hosts.auth && end.pathname.includes("/login"), `${from}'s cookies on ${to}: ${end.href} (not sent to the login)`);
          notes.push(`${from} cookies on ${to}: sent to the login`);
        } finally {
          await v.context.close();
        }
      }
      // A step-up proof minted on the fund host, copied to the signing host: still asked there.
      await A.forgetStepUp();
      const before = activeSigner(ctx, ctx.people.A.email).address;
      const eRole = ctx.sql(`SELECT role FROM "FundMember" WHERE "userId" = ${q(ctx.people.E.userId)} AND "fundId" = ${q(ctx.fundId)}`);
      const role = await A.changeRole(ctx.people.E.email, eRole === "OPERATOR" ? "Admin" : "Operator").catch((e) => ({ error: e.message }));
      const proofs = (await A.p.context.cookies()).filter((c) => T.proofCookie.test(c.name) && c.domain.replace(/^\./, "") === ctx.hosts.fund);
      expect(proofs.length, `no step-up proof on the fund host after the role change (${JSON.stringify(role).slice(0, 120)})`);
      await A.p.context.addCookies(proofs.map((c) => ({ ...c, domain: ctx.sign })));
      await A.page.goto(ctx.urls.sign(`/key/${ctx.fundId}`));
      await A.page.locator(T.keyStart).waitFor({ timeout: 60_000 });
      const box = A.page.locator(T.keyQuorumCheck);
      await sleep(2_000);
      if (await box.count()) await box.check();
      await waitFor("replace enabled", () => A.page.locator(T.keyStart).isEnabled(), { timeoutMs: 20_000, everyMs: 300 });
      await A.page.locator(T.keyStart).click();
      const asked = await A.page.locator(T.reauthPassword).waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
      await A.page.keyboard.press("Escape").catch(() => {});
      await sleep(1_000);
      const after = activeSigner(ctx, ctx.people.A.email).address;
      expect(asked, "the fund host's step-up proof was accepted on the signing host");
      expect(after === before, `A's key changed (${before} → ${after})`);
      notes.push("fund host step-up proof copied to the signing host: step-up asked again, cancelled, key unchanged");
      await A.accounts();
      return notes.join("; ");
    },
  },
  {
    id: "step-up-sign-to-fund",
    title: "a step-up proof made on the signing host does not count on the fund host",
    async run(ctx) {
      const A = ctx.ui.A;
      const page = A.page;
      await A.forgetStepUp();
      const before = activeSigner(ctx, ctx.people.A.email).address;
      await page.goto(ctx.urls.sign(`/key/${ctx.fundId}`));
      await page.locator(T.keyStart).waitFor({ timeout: 60_000 });
      // Only the step-up is wanted: the key prompt that follows is cancelled, as a person would.
      await page.evaluate(() => {
        navigator.credentials.create = () => Promise.reject(new DOMException("cancelled by the test", "NotAllowedError"));
      });
      await sleep(2_000);
      if (await page.locator(T.keyQuorumCheck).count()) await page.locator(T.keyQuorumCheck).check();
      await waitFor("key start enabled", () => page.locator(T.keyStart).isEnabled(), { timeoutMs: 20_000, everyMs: 300 });
      await page.locator(T.keyStart).click();
      const asked = await A.answerStepUp(10_000);
      expect(asked, "no step-up on the signing host");
      await page.locator('[data-testid="key-cancelled"]').or(page.locator(T.keyError)).first().waitFor({ timeout: 30_000 });
      expect(activeSigner(ctx, ctx.people.A.email).address === before, "A's key changed");
      const cookies = await A.p.context.cookies();
      const signProof = cookies.filter((c) => T.proofCookie.test(c.name) && c.domain.replace(/^\./, "") === ctx.sign);
      const fundProof = cookies.filter((c) => T.proofCookie.test(c.name) && c.domain.replace(/^\./, "") === ctx.hosts.fund);
      expect(signProof.length === 1 && fundProof.length === 0, `proof cookies: signing host ${signProof.length}, fund host ${fundProof.length}`);
      await A.p.context.addCookies(signProof.map((c) => ({ ...c, domain: ctx.hosts.fund })));
      // A gated action on the fund host: a role change asks again.
      const eRole = () => ctx.sql(`SELECT role FROM "FundMember" WHERE "userId" = ${q(ctx.people.E.userId)} AND "fundId" = ${q(ctx.fundId)}`);
      const role0 = eRole();
      await page.goto(ctx.urls.fund("/team"));
      const row = page.locator("li, tr").filter({ hasText: ctx.people.E.email }).filter({ has: page.getByLabel(T.roleSelect) }).last();
      await row.getByLabel(T.roleSelect).selectOption({ label: role0 === "OPERATOR" ? "Admin" : "Operator" });
      const askedAgain = await page.locator(T.reauthPassword).waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(1_500);
      expect(askedAgain, "the signing host's step-up proof was accepted on the fund host");
      expect(eRole() === role0, `E's role changed without a step-up on the fund host (${role0} → ${eRole()})`);
      await A.forgetStepUp();
      await A.accounts();
      return "proof made on the signing host (password step-up on /key, key prompt cancelled, key unchanged), copied to the fund host: role change asked for step-up again, cancelled, role unchanged";
    },
  },
  {
    id: "owner-marks",
    title: "/t: a new owner outside the team gets the unknown mark and the compare hint",
    async run(ctx) {
      const safe = S2(ctx);
      const external = randomAddress();
      const r = await ctx.ui.A.proposeAddOwner(safe.safeId, { external: { address: external, label: "E2E outside", holder: { name: "E2E Holder" } } });
      const f = r.sign;
      expect(f?.onHost, `the proposal did not lead to /t (${JSON.stringify(r).slice(0, 200)})`);
      expect(f.facts.toLowerCase().includes(external.toLowerCase()), "the new owner's address is not on /t");
      expect(f.marks.unknownAddress >= 1 && f.marks.compareHints >= 1, `new outside owner: marks ${JSON.stringify(f.marks)}`);
      expect(!msgRe("signing.tx.memberLabel").test(f.facts), "an outside address is labelled as a team member");
      await withdrawOpen({ ...ctx, state: { ...ctx.state, safeId: safe.safeId, safeAddress: safe.safeAddress } });
      return `add owner ${external.slice(0, 10)}…: unknown mark ×${f.marks.unknownAddress}, compare hint ×${f.marks.compareHints}, no team-member label; withdrawn`;
    },
  },
  {
    id: "token-marks",
    title: "/t: a pinned token by its symbol; a token not on the page's list with the 'not known' mark and its contract address",
    async run(ctx) {
      const safe = S2(ctx);
      const A = ctx.ui.A;
      const sfx = { ...ctx, state: { ...ctx.state, safeId: safe.safeId, safeAddress: safe.safeAddress } };
      // Pinned: WXDAI.
      const p = await pending(ctx, "A");
      await A.page.goto(ctx.urls.sign(`/t/${p.txId}`));
      const f1 = await A.readSignPage();
      expect(f1.marks.unknownTokens === 0, `WXDAI marked as unknown: ${f1.marks.unknownTokenText}`);
      expect(/\bWXDAI\b/.test(f1.facts), "WXDAI transfer without its symbol");
      await withdrawOpen(sfx);
      // Not pinned: a display token of the fund with a typed symbol the page must not show.
      const typed = "E2EGNOX";
      ctx.sql(`INSERT INTO "FundDisplayToken" (id, "fundId", address, symbol, name, decimals) VALUES ('e2e-gno', ${q(ctx.fundId)}, ${q(GNO)}, ${q(typed)}, 'E2E typed name', 18) ON CONFLICT DO NOTHING`);
      ctx.extraTokens.push(GNO);
      await dealErc20(ctx.chain.url, GNO, safe.safeAddress, parseEther("2"));
      const to = randomAddress();
      const r = await A.proposeTransfer(safe.safeId, { to, amount: "0.5", token: typed, sign: false });
      const nonce = Number(ctx.sql(`SELECT max(nonce) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
      const txId = txIdAt(ctx, safe.safeId, nonce);
      await A.page.goto(ctx.urls.sign(`/t/${txId}`));
      const f2 = await A.readSignPage();
      const notes = [`pinned: WXDAI shown, no mark`];
      try {
        expect(f2.marks.unknownTokens === 1, `unknown token: marks ${JSON.stringify(f2.marks)} (proposal: ${flat(r.text).slice(0, 120)})`);
        expect(msgRe("signing.tx.unknownToken").test(f2.marks.unknownTokenText), `no "not known" mark: ${f2.marks.unknownTokenText}`);
        expect(f2.marks.unknownTokenText.toLowerCase().includes(GNO.toLowerCase()), `the contract address is not next to the mark: ${f2.marks.unknownTokenText}`);
        expect(!f2.text.includes(typed) && !f2.text.includes("E2E typed name"), "the typed symbol or name reached the signing page");
        notes.push(`not pinned (${GNO.slice(0, 10)}…): "not known" mark with the contract address, typed symbol not shown, state ${f2.state}`);
      } finally {
        await withdrawOpen(sfx);
      }
      return notes.join("; ");
    },
  },
  {
    id: "sign-out",
    title: "sign-out link on /t and /key: to the login, back on the same page as another admin, old sessions gone; the posted form ends on a GET page",
    async run(ctx) {
      const p = await pending(ctx, "A");
      const K = { ...ctx.people.K, ui: ctx.ui.K };
      const D = { ...ctx.people.D, ui: ctx.ui.D };
      const tUrl = ctx.urls.sign(`/t/${p.txId}`);
      const kUrl = ctx.urls.sign(`/key/${ctx.fundId}`);
      const v = await freshVisit(ctx, K.email, tUrl);
      const page = v.page;
      const hops = navHops(page);
      const notes = [];
      const same = (a, b) => {
        const x = new URL(a);
        const y = new URL(b);
        return x.host === y.host && x.pathname === y.pathname;
      };
      try {
        const out = async (url, from, to) => {
          if (!same(page.url(), url)) await page.goto(url);
          await page.locator(T.signedInAs).waitFor({ timeout: 30_000 });
          const line = flat(await page.locator(T.signedInAs).innerText());
          expect(line.includes(from.email), `${url}: signed-in line "${line}" does not name ${from.email}`);
          const href = await page.locator(T.signOutLink).getAttribute("href");
          expect(href === `/auth/logout?return_to=${encodeURIComponent(url)}`, `sign-out link ${href}`);
          const h0 = hops.length;
          await page.locator(T.signOutLink).click();
          await page.waitForURL((u) => u.host === ctx.hosts.auth && u.pathname.includes("/login"), { timeout: 30_000 });
          await page.waitForLoadState("networkidle").catch(() => {});
          const way = hops.slice(h0);
          expect(way.length && way.every((h) => !/^\S+ [45]\d\d /.test(h)), `on the way out: ${way.join(" → ")}`);
          expect(sessionsOf(ctx, from.userId) === 0, `${from.email} still has sessions`);
          // Old session gone on the fund host too.
          await from.ui.page.goto(ctx.urls.fund("/accounts"));
          await from.ui.page.waitForLoadState("networkidle").catch(() => {});
          const fundEnd = new URL(from.ui.page.url());
          expect(fundEnd.host === ctx.hosts.auth && fundEnd.pathname.includes("/login"), `${from.email}'s fund page after the sign-out: ${fundEnd.href}`);
          await loginHere(ctx, page, to.email);
          await page.waitForURL((u) => same(u.href, url), { timeout: 30_000 });
          await page.locator(T.signedInAs).waitFor({ timeout: 30_000 });
          const line2 = flat(await page.locator(T.signedInAs).innerText());
          expect(line2.includes(to.email) && !line2.includes(from.email), `back on ${url}: signed-in line "${line2}"`);
          notes.push(`${new URL(url).pathname.split("/")[1]}: ${way.map((h) => h.split(" ").slice(0, 2).join(" ")).join(" → ")} → login → back as the other admin; old sessions gone (fund host too)`);
        };
        await out(tUrl, K, D);
        await out(kUrl, D, K);
        // The posted form (apex home, signed in): 303, then a page opened with GET.
        await page.goto(ctx.urls.auth(`/login?return_to=${encodeURIComponent(ctx.urls.apex("/"))}`));
        await page.waitForLoadState("networkidle").catch(() => {});
        if (new URL(page.url()).host === ctx.hosts.auth) await loginHere(ctx, page, K.email);
        await page.waitForURL((u) => u.host === ctx.hosts.apex, { timeout: 30_000 });
        const form = page.locator('form[action="/auth/logout"][method="post"]');
        await form.first().waitFor({ timeout: 30_000 });
        const h0 = hops.length;
        await form.first().locator('button[type="submit"]').click();
        await waitFor("posted sign-out done", async () => hops.slice(h0).some((h) => h.startsWith("GET ")), { timeoutMs: 30_000, everyMs: 300 });
        await page.waitForLoadState("networkidle").catch(() => {});
        const way = hops.slice(h0);
        const last = way[way.length - 1] ?? "";
        expect(/^POST 303 /.test(way[0] ?? "") && /^GET 200 /.test(last), `posted sign-out: ${way.join(" → ")}`);
        expect(sessionsOf(ctx, K.userId) === 0, "K still has sessions after the posted sign-out");
        notes.push(`posted form on the apex home: ${way.map((h) => h.split(" ").slice(0, 2).join(" ")).join(" → ")} (${new URL(last.split(" ")[2]).pathname})`);
        const issues = [...v.person.issues];
        expect(!issues.length, `CSP violations or page errors: ${issues.join("; ").slice(0, 300)}`);
      } finally {
        await v.close();
        // Both admins were signed out everywhere: back in for the flows after this one.
        await K.ui.login();
        await D.ui.login();
      }
      await withdrawOpen({ ...ctx, state: { ...ctx.state, ...S2(ctx) } });
      return notes.join("; ");
    },
  },
];

// ---------------------------------------------------------------- mode sign-upgrade

export const SIGN_UPGRADE_OFF = [
  byId("keys"),
  byId("create"),
  byId("fund"),
  {
    id: "carry-pending",
    title: "release 1: keys have the apex as rpId; A proposes a transfer and signs it (1 of 2); B and C leave pages open",
    async run(ctx) {
      const rp = ctx.sql(`SELECT string_agg(DISTINCT "rpId", ',') FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "replacedAt" IS NULL`);
      expect(rp === ctx.hosts.apex, `keys registered with rpId ${rp}, expected the apex ${ctx.hosts.apex}`);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.5", token: "WXDAI" });
      ctx.state.carried = { nonce, to, txId: txIdAt(ctx, ctx.state.safeId, nonce) };
      expect(sigCount(ctx, ctx.state.carried.txId) === 1, "not exactly one signature");
      // Pages loaded before the switch (used by the stale-action flows).
      await ctx.ui.B.openSafe(ctx.state.safeId);
      await ctx.ui.C.accounts();
      return `rpId ${rp}; #${nonce} signed by A; B's Safe page and C's accounts page stay open`;
    },
  },
  {
    id: "older-key-off",
    title: "flag off: no older-key badge on the Signers tab",
    async run(ctx) {
      const r = await olderKeys(ctx.ui.A, ctx.state.safeId);
      expect(r.total === 0, `${r.total} older-key badges with the signing host off`);
      return "Signers tab: no older-key badge";
    },
  },
];

export const SIGN_UPGRADE_ON = [
  {
    id: "stale-sign-moved",
    title: "B's page from before the switch: Sign gives signing_moved and leads to /t; nothing stored; B's old key (rpId = apex) signs there",
    async run(ctx) {
      const { nonce, to, txId } = ctx.state.carried ?? {};
      if (!txId) throw new Blocked("nothing carried over");
      const B = ctx.ui.B;
      const page = B.page;
      // No reload: the card and its Sign button are the release-1 ones.
      const card = B.pendingCard(nonce);
      const open = card.locator(T.signOpen).or(card.getByRole("button", { name: T.sign })).first();
      await open.click();
      const end = Date.now() + 60_000;
      while (Date.now() < end && !B.onSignHost(/^\/t\//)) {
        const btn = page.locator("[role=dialog]").locator(T.signConfirm);
        if (await btn.count().catch(() => 0)) await btn.click().catch(() => {});
        await sleep(500);
      }
      expect(B.onSignHost(new RegExp(`^/t/${txId}$`)), `B's stale page went to ${page.url()}, not the signing page of the transaction`);
      expect(sigCount(ctx, txId, ctx.people.B.userId) === 0, "B's signature stored from the fund host");
      const r = await B.signHere({ verify: (f) => checkFacts(ctx, f, { ...H.S(ctx), amount: "0.5 WXDAI", recipient: to }) });
      expect(r.ok, `B could not sign with the old key on /t: ${r.error}`);
      await waitNonce(ctx, ctx.state.safeAddress, nonce + 1);
      const rp = ctx.sql(`SELECT "rpId" FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "userId" = ${q(ctx.people.B.userId)} AND "replacedAt" IS NULL`);
      return `stale Sign → ${ctx.sign}/t/${txId}, nothing stored on the way; B's key (rpId ${rp}) signed there, #${nonce} executed`;
    },
  },
  isolationWebauthn,
  {
    id: "older-key-on",
    title: "flag on: the Signers tab marks the release 1 keys as older keys",
    async run(ctx) {
      const r = await olderKeys(ctx.ui.A, ctx.state.safeId, ctx.people.C.name);
      expect(r.total === 3 && r.onRow === 1, `older-key badges: ${r.total} (C's row: ${r.onRow}), expected 3 (A, B, C)`);
      return "older-key badge on A, B and C (rpId = apex)";
    },
  },
  {
    id: "move-note",
    title: "the key card recommends moving a key whose rpId the signing host can use",
    async run(ctx) {
      const A = ctx.ui.A;
      await A.accounts();
      const note = A.page.locator(T.moveKeyNote);
      await note.waitFor({ timeout: 30_000 });
      const text = flat(await note.innerText());
      expect(matchesAnyLocale("fund.safes.signingHost.moveKeyHint", text), `move note: "${text}"`);
      expect(!matchesAnyLocale("fund.safes.signingHost.moveKeyBlocked", text), `move note says the key is blocked: "${text}"`);
      const href = await note.locator("a").first().getAttribute("href");
      expect(href === ctx.urls.sign(`/key/${ctx.fundId}`), `move link ${href}`);
      return `"works" note with a link to ${href}`;
    },
  },
  {
    id: "stale-register-moved",
    title: "C's page from before the switch: replacing the key gives signing_moved and leads to /key; nothing stored; C moves the key there",
    async run(ctx) {
      const C = ctx.ui.C;
      const page = C.page;
      const old = activeSigner(ctx, ctx.people.C.email).address;
      const rows = () => Number(ctx.sql(`SELECT count(*) FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "userId" = ${q(ctx.people.C.userId)}`));
      const n0 = rows();
      await page.getByRole("button", { name: T.replaceKey }).first().click();
      const dialog = page.locator("[role=dialog]").last();
      await dialog.getByText(T.replaceChecking).waitFor({ state: "hidden", timeout: 30_000 }).catch(() => {});
      const ack = dialog.locator(T.replaceQuorumAck);
      if (await ack.count()) await ack.click();
      await dialog.getByRole("button", { name: T.replaceConfirm }).click();
      await C.answerStepUp(5_000);
      await C.waitSignHost(/^\/key\//, 60_000).catch(() => {});
      expect(C.onSignHost(new RegExp(`^/key/${ctx.fundId}$`)), `C's stale page went to ${page.url()}`);
      expect(rows() === n0, "a signer row was written from the fund host");
      await page.locator('[data-testid="key-page-oldAddress"]').waitFor({ timeout: 30_000 });
      // The two choices for an older key: "move" by default. With B below ADMIN for a moment, the change
      // would leave the Safe short of keys, so both notes show: the calm one for "move", the warning for "lost".
      const defaultMove = await page.locator(T.keyModeMove).isChecked();
      expect(defaultMove && !(await page.locator(T.keyModeLost).isChecked()), "the move choice is not the default");
      const choice = {};
      ctx.sql(`UPDATE "FundMember" SET role = 'OPERATOR' WHERE "userId" = ${q(ctx.people.B.userId)} AND "fundId" = ${q(ctx.fundId)}`);
      try {
        await page.reload();
        await page.locator(T.keyMoveQuorum).waitFor({ timeout: 30_000 });
        choice.moveNote = msgRe("signing.key.moveQuorum.title").test(flat(await page.locator(T.keyMoveQuorum).innerText()));
        choice.moveWarning = (await page.locator(T.keyQuorum).count()) > 0;
        await page.locator(T.keyQuorumCheck).check();
        await page.locator(T.keyModeLost).check();
        await page.locator(T.keyQuorum).waitFor({ timeout: 10_000 });
        choice.lostWarning = msgRe("signing.key.quorum.title").test(flat(await page.locator(T.keyQuorum).innerText()));
        choice.cleared = !(await page.locator(T.keyQuorumCheck).isChecked());
        choice.startBlocked = !(await page.locator(T.keyStart).isEnabled());
        await page.locator(T.keyModeMove).check();
      } finally {
        ctx.sql(`UPDATE "FundMember" SET role = 'ADMIN' WHERE "userId" = ${q(ctx.people.B.userId)} AND "fundId" = ${q(ctx.fundId)}`);
      }
      expect(choice.moveNote && !choice.moveWarning, `move choice: ${JSON.stringify(choice)}`);
      expect(choice.lostWarning && choice.cleared && choice.startBlocked, `lost choice: ${JSON.stringify(choice)}`);
      await page.reload();
      await page.locator('[data-testid="key-page-oldAddress"]').waitFor({ timeout: 30_000 });
      const r = await C.registerOnKeyPage({ replace: true, mode: "move" });
      expect(r.modes.defaultMove && r.modes.used === "move", `key modes: ${JSON.stringify(r.modes)}`);
      const fresh = activeSigner(ctx, ctx.people.C.email).address;
      const rp = ctx.sql(`SELECT "rpId" FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "userId" = ${q(ctx.people.C.userId)} AND "replacedAt" IS NULL`);
      expect(fresh !== old && rp === ctx.sign, `after the move: ${fresh} with rpId ${rp}`);
      ctx.state.replaced = { old, fresh };
      return `stale replace → ${ctx.sign}/key/${ctx.fundId}, nothing written on the way; key page said "old address"; "move" by default (calm note), "lost" shows the warning and clears the box; moved with "move": ${old} → ${fresh} (rpId ${rp})${r.quorumAck ? ", quorum acknowledged" : ""}`;
    },
  },
  {
    id: "move-swap",
    title: "the owner swap of C's old key for the moved one, proposed by A and signed by B on the signing host",
    async run(ctx) {
      const { old, fresh } = ctx.state.replaced ?? {};
      if (!fresh) throw new Blocked("no moved key");
      const safe = ctx.state.safeAddress;
      const n = ctx.chain.read.nonce(safe);
      const r = await ctx.ui.A.proposeSwapFromBanner(ctx.state.safeId, ctx.people.C.name);
      // /t names both keys: the new one as C's, the removed one as C's replaced key; no unknown mark.
      const f = r.sign;
      const plain = msg("signing.tx.memberLabel").replace("{email}", ctx.people.C.email);
      const replacedLabel = msg("signing.tx.memberLabelReplaced").replace("{email}", ctx.people.C.email);
      const nReplaced = occurrences(f.facts, replacedLabel);
      const nPlain = occurrences(f.facts, plain) - nReplaced;
      expect(nPlain >= 1 && nReplaced >= 1 && f.marks.unknownAddress === 0, `swap on /t: member label ×${nPlain}, replaced label ×${nReplaced}, marks ${JSON.stringify(f.marks)}`);
      await signChecked(ctx, "B", n);
      await waitNonce(ctx, safe, n + 1);
      const owners = lower(ctx.chain.read.owners(safe));
      expect(owners.includes(fresh.toLowerCase()) && !owners.includes(old.toLowerCase()), `owners on chain: ${owners}`);
      ctx.state.swapped = true;
      return `#${n}: ${old} → ${fresh} on chain; /t named the new key as C's and the old one as C's replaced key, no unknown mark`;
    },
  },
  {
    id: "older-key-after-swap",
    title: "after the swap, C's moved key has no older-key badge; A's and B's still have one",
    async run(ctx) {
      if (!ctx.state.swapped) throw new Blocked("the swap of C's key did not execute");
      const r = await olderKeys(ctx.ui.A, ctx.state.safeId, ctx.people.C.name);
      expect(r.total === 2 && r.onRow === 0, `older-key badges after the swap: ${r.total} (C's row: ${r.onRow})`);
      return "badges: A and B only";
    },
  },
  {
    id: "moved-key-signs",
    title: "the moved key signs on the signing host",
    async run(ctx) {
      if (!ctx.state.swapped) throw new Blocked("the swap of C's key did not execute");
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.2", token: "WXDAI" });
      await signChecked(ctx, "C", nonce, { amount: "0.2 WXDAI", recipient: to });
      await waitNonce(ctx, ctx.state.safeAddress, nonce + 1);
      const used = ctx.sql(`SELECT p.address FROM "FundSafeSignature" g JOIN "FundSafeTransaction" t ON t.id = g."transactionId" JOIN "FundPasskeySigner" p ON p.id = g."passkeyId" WHERE t."safeId" = ${q(ctx.state.safeId)} AND t.nonce = ${nonce} AND g."userId" = ${q(ctx.people.C.userId)}`);
      expect(used && getAddress(used) === getAddress(ctx.state.replaced.fresh), `C's signature came from ${used}`);
      return `#${nonce} signed by A and C (moved key), executed`;
    },
  },
];

SIGN_UPGRADE_ON.push({
  id: "passkey-step-up",
  title: "a login passkey (added on the apex account page) confirms the step-up on /key; an assertion made on the auth host is refused by the signing host",
  async run(ctx) {
    const K = ctx.ui.K;
    const page = K.page;
    const notes = [];
    // A login passkey, added where it is offered: the apex account page.
    const keys = () => Number(ctx.sql(`SELECT count(*) FROM "Passkey" WHERE "userId" = ${q(ctx.people.K.userId)}`));
    const k0 = keys();
    await page.goto(ctx.urls.apex("/account/security"));
    await page.waitForLoadState("networkidle").catch(() => {});
    if (new URL(page.url()).host === ctx.hosts.auth) await loginHere(ctx, page, ctx.people.K.email);
    await page.getByRole("button", { name: msgRe("account.passkeys.addButton", { exact: true }) }).click();
    const dialog = page.locator("[role=dialog]").last();
    await dialog.locator("#passkey-name").fill("E2E login key");
    await dialog.getByRole("button", { name: msgRe("account.passkeys.registerSubmit", { exact: true }) }).click();
    const steppedAdd = await K.answerStepUp(10_000);
    await waitFor("login passkey stored", async () => keys() > k0, { timeoutMs: 30_000, everyMs: 500 });
    notes.push(`login passkey added on ${ctx.hosts.apex}/account/security${steppedAdd ? " (step-up asked)" : ""}`);
    // The step-up on /key answered with that passkey; K's signing key is registered.
    await K.forgetStepUp();
    await page.goto(ctx.urls.sign(`/key/${ctx.fundId}`));
    await page.waitForLoadState("networkidle").catch(() => {});
    if (new URL(page.url()).host === ctx.hosts.auth) await loginHere(ctx, page, ctx.people.K.email);
    const before = K.passkeyStepUps ?? 0;
    const r = await K.registerOnKeyPage({ stepUpWith: "passkey" });
    expect(r.stepped && (K.passkeyStepUps ?? 0) === before + 1, "the step-up on /key was not answered with the login passkey (no passkey button in the dialog?)");
    const signer = ctx.sql(`SELECT "rpId" FROM "FundPasskeySigner" WHERE "fundId" = ${q(ctx.fundId)} AND "userId" = ${q(ctx.people.K.userId)} AND "replacedAt" IS NULL`);
    expect(signer === ctx.sign, `K's signing key: rpId ${signer}`);
    notes.push(`step-up on /key confirmed with the login passkey; K's signing key ${r.address} registered (rpId ${signer})`);
    // An assertion made on the auth host, sent to the signing host: refused, no proof, no session.
    await page.goto(ctx.urls.sign(`/key/${ctx.fundId}`));
    await page.locator(T.keyPage).first().waitFor({ timeout: 30_000 });
    await K.forgetStepUp();
    const other = await ctx.newPerson(`${ctx.people.K.email} (auth host tab)`);
    try {
      await copyCredentials(K.p.auth, other.auth);
      await other.page.goto(ctx.urls.auth("/login"));
      await other.page.waitForLoadState("networkidle").catch(() => {});
      expect(new URL(other.page.url()).host === ctx.hosts.auth, `auth host page: ${other.page.url()}`);
      const opts = await fetchIn(page, "/api/auth/passkey/generate-authenticate-options");
      expect(opts.status === 200 && opts.body?.challenge, `options on the signing host: ${opts.status} ${JSON.stringify(opts.body).slice(0, 120)}`);
      const a = await assertionIn(other.page, opts.body);
      expect(a.ok && a.origin === ctx.urls.auth(""), `assertion on the auth host: ${a.error ?? a.origin}`);
      const s0 = sessionsOf(ctx, ctx.people.K.userId);
      const res = await fetchIn(page, "/api/auth/passkey/verify-authentication", { method: "POST", body: { response: a.response } });
      const proofs = (await K.p.context.cookies()).filter((c) => T.proofCookie.test(c.name));
      expect(res.status >= 400, `the auth host's assertion was accepted by the signing host (${res.status})`);
      expect(!proofs.length && sessionsOf(ctx, ctx.people.K.userId) === s0, `after the refused assertion: proof cookies ${proofs.length}, sessions ${s0} → ${sessionsOf(ctx, ctx.people.K.userId)}`);
      notes.push(`assertion from ${ctx.hosts.auth} posted to ${ctx.sign}: ${res.status}, no proof, no session`);
      // Control: the same request with an assertion made on the signing host itself is accepted.
      const opts2 = await fetchIn(page, "/api/auth/passkey/generate-authenticate-options");
      const b = await assertionIn(page, opts2.body);
      const ok = await fetchIn(page, "/api/auth/passkey/verify-authentication", { method: "POST", body: { response: b.response } });
      expect(b.ok && ok.status === 200, `control on the signing host: ${b.error ?? ""} ${ok.status} ${JSON.stringify(ok.body).slice(0, 120)}`);
      notes.push(`control (assertion made on ${ctx.sign}): ${ok.status}`);
    } finally {
      await other.context.close();
      await K.forgetStepUp();
      await K.accounts();
    }
    return notes.join("; ");
  },
});

export const SIGN_UPGRADE_OFF_AGAIN = [
  {
    id: "off-again",
    title: "switched off again: the key made on the signing host gets the clear refusal, the others sign on the fund host",
    async run(ctx) {
      if (!ctx.state.replaced) throw new Blocked("no key made on the signing host");
      // Until the swap executes, C's replaced key is still an owner and signs anywhere, as documented.
      if (!ctx.state.swapped) throw new Blocked("the swap of C's key did not execute");
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.1", token: "WXDAI" });
      const txId = txIdAt(ctx, ctx.state.safeId, nonce);
      const r = await ctx.ui.C.signPending(ctx.state.safeId, nonce);
      expect(r.error, "C's key from the signing host signed on the fund host");
      expect(matchesAnyLocale("fund.safes.errors.signing_key_elsewhere", r.error), `C's refusal: ${r.error.slice(0, 200)}`);
      expect(sigCount(ctx, txId, ctx.people.C.userId) === 0, "C's signature stored");
      await signChecked(ctx, "B", nonce, { amount: "0.1 WXDAI", recipient: to });
      await waitNonce(ctx, ctx.state.safeAddress, nonce + 1);
      expect(ctx.chain.read.tokenBalance(WXDAI, to) === parseEther("0.1"), "recipient not paid");
      const badges = await olderKeys(ctx.ui.A, ctx.state.safeId);
      expect(badges.total === 0, `${badges.total} older-key badges with the signing host off again`);
      return `no older-key badge; C (key with rpId ${ctx.hosts.sign}): refused with signing_key_elsewhere, nothing stored; A and B (rpId ${ctx.hosts.apex}) signed #${nonce} on the fund host, executed`;
    },
  },
];

