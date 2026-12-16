// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The real Better Auth instance (services/auth/better-auth.ts) on a real
// Postgres with every migration applied. Runs only when AUTH_DB_TEST_URL
// names a scratch database (CI has none):
//
//   AUTH_DB_TEST_URL=postgres://…/scratch npx vitest run services/auth/auth-core.db.test.ts
//
// The database is written to freely: never point this at a real one.

const DB_URL = process.env.AUTH_DB_TEST_URL;

const env = vi.hoisted(() => {
  if (process.env.AUTH_DB_TEST_URL) {
    process.env.DATABASE_URL = process.env.AUTH_DB_TEST_URL;
    process.env.BETTER_AUTH_SECRET = "auth-core-test-secret-0123456789abcdef";
    process.env.APP_DOMAIN = "localhost";
    process.env.PORT = "3000";
  }
  return {};
});
void env;

vi.mock("server-only", () => ({}));
const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string }[] }));
vi.mock("@/services/email/resend", () => ({
  sendEmail: async (m: { to: string; subject: string; text: string }) => {
    mail.sent.push(m);
  },
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async (ns?: string) => (key: string, values?: Record<string, unknown>) =>
    `${ns ? `${ns}.` : ""}${key} ${JSON.stringify(values ?? {})}`,
  getLocale: async () => "en",
}));
const req = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => req.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock("@/services/member/wallet-client", () => ({ ensureWalletOauthClient: async () => undefined }));
const flags = vi.hoisted(() => ({ verify: false, custom: false }));
vi.mock("@/services/auth/stage-flags", () => ({
  get VERIFY_ACCOUNT_PAGE() {
    return flags.verify;
  },
  get CUSTOM_DOMAIN_CONFIRM_PAGE() {
    return flags.custom;
  },
}));

const ORIGIN_A = "http://acme.localhost:3000";
const HOST_A = "acme.localhost:3000";
const HOST_B = "other.localhost:3000";
const IP = "203.0.113.9";

describe.skipIf(!DB_URL)("auth core on Postgres", () => {
  let auth: typeof import("./better-auth").auth;
  let prisma: typeof import("@/services/db/prisma").prisma;
  let secret: string;
  const run = Date.now().toString(36);
  let n = 0;
  const email = (tag: string) => `${tag}-${run}-${++n}@example.org`;

  beforeAll(async () => {
    ({ auth } = await import("./better-auth"));
    ({ prisma } = await import("@/services/db/prisma"));
    secret = (await auth.$context).secret;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function makeUser(address: string, password: string, verified: boolean) {
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email: address, name: "t", emailVerified: verified },
      { method: "email-password" },
    );
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await ctx.password.hash(password),
    });
    return user;
  }

  function call(path: string, init: { method?: string; host?: string; cookie?: string; ip?: string; body?: unknown }) {
    const host = init.host ?? HOST_A;
    const h = new Headers({ host, origin: `http://${host}`, "x-forwarded-for": init.ip ?? IP });
    if (init.cookie) h.set("cookie", init.cookie);
    if (init.body !== undefined) h.set("content-type", "application/json");
    return new Request(`http://${host}/api/auth${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: h,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  async function signIn(address: string, password: string, opts: { host?: string; ip?: string } = {}) {
    return auth.handler(call("/sign-in/email", { ...opts, body: { email: address, password } }));
  }

  async function sessionFor(address: string, password: string, host = HOST_A) {
    const res = await signIn(address, password, { host });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    const token = decodeURIComponent(cookie.split("=")[1]).split(".")[0];
    return { cookie, token };
  }

  async function proofCookie(userId: string, sessionToken: string, host = HOST_A) {
    const { buildRecentAuthCookie } = await import("./recent-auth");
    const c = buildRecentAuthCookie({ userId, sessionToken, host, method: "password" }, secret, false);
    return `${c.name}=${encodeURIComponent(c.value)}`;
  }

  it("signs in with a password shorter than the new minimum and binds the session to the host", async () => {
    const address = email("short");
    await makeUser(address, "eight888", true);
    const { token } = await sessionFor(address, "eight888");
    const row = await prisma.session.findUnique({ where: { token } });
    expect(row?.host).toBe(HOST_A);
  });

  it("a session alone cannot add, rename or delete a login passkey; proof and verified email can", async () => {
    const address = email("pk");
    const user = await makeUser(address, "correct horse battery", false);
    const { cookie, token } = await sessionFor(address, "correct horse battery");

    // Unverified: told first, even with a proof (so the page asks for the
    // email before asking to re-authenticate).
    const proof = await proofCookie(user.id, token);
    let res = await auth.handler(call("/passkey/generate-register-options", { cookie: `${cookie}; ${proof}` }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("EMAIL_NOT_VERIFIED");

    await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    res = await auth.handler(call("/passkey/generate-register-options", { cookie }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("STEP_UP_REQUIRED");
    res = await auth.handler(call("/passkey/generate-register-options", { cookie: `${cookie}; ${proof}` }));
    expect(res.status).toBe(200);
    expect((await res.json()).challenge).toBeTruthy();

    // A proof minted for another host does not count here.
    const otherHostProof = await proofCookie(user.id, token, HOST_B);
    res = await auth.handler(call("/passkey/generate-register-options", { cookie: `${cookie}; ${otherHostProof}` }));
    expect(res.status).toBe(403);

    const pk = await prisma.passkey.create({
      data: {
        userId: user.id,
        name: "old",
        publicKey: "pk",
        credentialID: `cred-${run}`,
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: "internal",
      },
    });
    res = await auth.handler(call("/passkey/update-passkey", { cookie, body: { id: pk.id, name: "x" } }));
    expect(res.status).toBe(403);
    res = await auth.handler(call("/passkey/delete-passkey", { cookie, body: { id: pk.id } }));
    expect(res.status).toBe(403);
    expect(await prisma.passkey.count({ where: { id: pk.id } })).toBe(1);

    mail.sent.length = 0;
    res = await auth.handler(call("/passkey/delete-passkey", { cookie: `${cookie}; ${proof}`, body: { id: pk.id } }));
    expect(res.status).toBe(200);
    expect(await prisma.passkey.count({ where: { id: pk.id } })).toBe(0);
    expect(mail.sent.map((m) => [m.to, m.subject])).toEqual([[address, "auth.security.emails.passkeyRemoved.subject {}"]]);
  });

  it("a session of host A is refused on host B, by the catch-all route and by the DAL", async () => {
    const address = email("host");
    await makeUser(address, "correct horse battery", true);
    const { cookie } = await sessionFor(address, "correct horse battery");
    const route = await import("@/app/api/auth/[...all]/route");

    let res = await route.GET(call("/get-session", { cookie }));
    expect(res.status).toBe(200);
    expect((await res.json())?.user?.email).toBe(address);
    res = await route.GET(call("/get-session", { cookie, host: HOST_B }));
    expect(res.status).toBe(401);
    res = await route.POST(call("/sign-out", { cookie, host: HOST_B, body: {} }));
    expect(res.status).toBe(401);

    const { getCurrentSession } = await import("./dal");
    req.headers = new Headers({ host: HOST_B, cookie });
    expect(await getCurrentSession()).toBeNull();
    req.headers = new Headers({ host: HOST_A, cookie });
    expect((await getCurrentSession())?.user.email).toBe(address);
  });

  it("a legacy session is adopted by exactly one host, and keeps working there", async () => {
    const address = email("legacy");
    await makeUser(address, "correct horse battery", true);
    const { cookie, token } = await sessionFor(address, "correct horse battery");
    const row = await prisma.session.update({ where: { token }, data: { host: null } });
    const { sessionHostAllowed } = await import("./session-host");

    const results = await Promise.all([
      sessionHostAllowed({ id: row.id, host: null }, HOST_A),
      sessionHostAllowed({ id: row.id, host: null }, HOST_B),
      sessionHostAllowed({ id: row.id, host: null }, HOST_A),
    ]);
    const winner = (await prisma.session.findUnique({ where: { token } }))?.host;
    expect([HOST_A, HOST_B]).toContain(winner);
    expect(results).toEqual([winner === HOST_A, winner === HOST_B, winner === HOST_A]);

    // Through the route: null again, first use on A adopts A; B is refused.
    await prisma.session.update({ where: { token }, data: { host: null } });
    const route = await import("@/app/api/auth/[...all]/route");
    expect((await route.GET(call("/get-session", { cookie }))).status).toBe(200);
    expect((await prisma.session.findUnique({ where: { token } }))?.host).toBe(HOST_A);
    expect((await route.GET(call("/get-session", { cookie, host: HOST_B }))).status).toBe(401);
  });

  it("the exchange binds its new session to the host it ran on", async () => {
    const address = email("exch");
    const user = await makeUser(address, "correct horse battery", true);
    const { issueExchangeCode } = await import("./exchange");
    const code = await issueExchangeCode({ userId: user.id, email: address, targetHost: "acme.localhost" });
    req.headers = new Headers({ host: HOST_A, "x-host-type": "fund" });
    const { GET } = await import("@/app/auth/exchange/route");
    const { NextRequest } = await import("next/server");
    const res = await GET(
      new NextRequest(`${ORIGIN_A}/auth/exchange?code=${code}`, { headers: { host: HOST_A } }),
    );
    expect(res.status).toBe(307);
    const cookie = cookieOf(res);
    const token = decodeURIComponent(cookie.split("=")[1]).split(".")[0];
    expect((await prisma.session.findUnique({ where: { token } }))?.host).toBe(HOST_A);
  });

  it("limits password sign-in; a known address keeps signing in while the account limit is full", async () => {
    const address = email("lim");
    await makeUser(address, "correct horse battery", true);
    for (let i = 0; i < 5; i++) {
      expect((await signIn(address, "wrong password!", { ip: "198.51.100.1" })).status).toBe(401);
    }
    // Sixth try from that address: refused before the password is looked at.
    const limited = await signIn(address, "correct horse battery", { ip: "198.51.100.1" });
    expect(limited.status).toBe(429);
    expect((await limited.json()).code).toBe("RATE_LIMITED");
    // Same answer for an address with no account.
    for (let i = 0; i < 5; i++) await signIn(`nobody-${run}@example.org`, "x", { ip: "198.51.100.1" });
    expect((await signIn(`nobody-${run}@example.org`, "x", { ip: "198.51.100.1" })).status).toBe(429);

    // Known pair: signs in from 198.51.100.2 once.
    expect((await signIn(address, "correct horse battery", { ip: "198.51.100.2" })).status).toBe(200);
    // Someone fills the account's hourly limit from elsewhere.
    const { countHit } = await import("./db-limiter");
    for (let i = 0; i < 60; i++) await countHit(`signin:email:${address}`, 60 * 60_000);
    expect((await signIn(address, "correct horse battery", { ip: "198.51.100.3" })).status).toBe(429);
    expect((await signIn(address, "correct horse battery", { ip: "198.51.100.2" })).status).toBe(200);
  });

  it("limits reset mails per account without changing the answer", async () => {
    const address = email("reset");
    await makeUser(address, "correct horse battery", true);
    mail.sent.length = 0;
    const bodies: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await auth.handler(
        call("/request-password-reset", { ip: `192.0.2.${i}`, body: { email: address, redirectTo: "/reset" } }),
      );
      expect(res.status).toBe(200);
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(mail.sent.filter((m) => m.to === address)).toHaveLength(3);
  });

  it("a reset removes passkeys and OAuth grants, verifies the email, needs 12 characters, sends a notice", async () => {
    const address = email("rp");
    const user = await makeUser(address, "eight888", false);
    await prisma.passkey.create({
      data: {
        userId: user.id, name: "x", publicKey: "pk", credentialID: `rp-${run}`, counter: 0,
        deviceType: "singleDevice", backedUp: false,
      },
    });
    mail.sent.length = 0;
    await auth.handler(call("/request-password-reset", { ip: "192.0.2.50", body: { email: address, redirectTo: "/reset" } }));
    const link = mail.sent.find((m) => m.to === address)?.text ?? "";
    const token = /reset-password\/([A-Za-z0-9_-]+)/.exec(link)?.[1] ?? /token=([A-Za-z0-9_-]+)/.exec(link)?.[1];
    expect(token).toBeTruthy();

    let res = await auth.handler(call("/reset-password", { body: { token, newPassword: "eleven11111" } }));
    expect(res.status).toBe(400);
    res = await auth.handler(call("/reset-password", { body: { token, newPassword: "twelve-chars!" } }));
    expect(res.status).toBe(200);
    expect(await prisma.passkey.count({ where: { userId: user.id } })).toBe(0);
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.emailVerified).toBe(true);
    expect(mail.sent.some((m) => m.to === address && m.subject.startsWith("auth.security.emails.passwordReset"))).toBe(true);
    expect((await signIn(address, "twelve-chars!", { ip: "192.0.2.50" })).status).toBe(200);
  });

  it("step-up password checks share one per-account limit", async () => {
    const address = email("su");
    await makeUser(address, "correct horse battery", true);
    const { cookie } = await sessionFor(address, "correct horse battery");
    for (let i = 0; i < 5; i++) {
      const r = await auth.handler(call("/verify-password", { cookie, body: { password: "nope" } }));
      expect(r.status).toBe(400);
    }
    const r = await auth.handler(call("/verify-password", { cookie, body: { password: "correct horse battery" } }));
    expect(r.status).toBe(429);
  });

  it("verification links: GET still verifies until the page exists, then only the POST does", async () => {
    const address = email("ver");
    const user = await makeUser(address, "correct horse battery", false);
    const tokenFor = async () => {
      mail.sent.length = 0;
      await auth.api.sendVerificationEmail({ body: { email: address } });
      const text = mail.sent.find((m) => m.to === address)?.text ?? "";
      return /token=([^&"\s]+)/.exec(text)?.[1] ?? "";
    };

    flags.verify = true;
    let token = await tokenFor();
    expect(mail.sent[0].text).toContain("/verify-account?token=");
    const res = await auth.handler(call(`/verify-email?token=${token}&callbackURL=%2F`, { host: "auth.localhost:3000" }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^http:\/\/auth\.localhost:3000\/verify-account\?token=/);
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.emailVerified).toBe(false);

    const { verifyAccountAction } = await import("./verify-account-actions");
    expect(await verifyAccountAction({ token: "garbage" })).toHaveProperty("error");
    expect(await verifyAccountAction({ token })).toMatchObject({ ok: true });
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.emailVerified).toBe(true);

    flags.verify = false;
    await prisma.user.update({ where: { id: user.id }, data: { emailVerified: false } });
    token = await tokenFor();
    expect(mail.sent[0].text).toContain("/api/auth/verify-email?token=");
    await auth.handler(call(`/verify-email?token=${token}`, { host: "auth.localhost:3000" }));
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.emailVerified).toBe(true);
  });

  it("custom domain targets need a confirmation once the page exists", async () => {
    const { buildPostAuthRedirect, customDomainTarget } = await import("./redirects");
    const fund = await prisma.fund.create({ data: { name: `Custom ${run}`, domain: `funds-${run}.example.com` } });
    const target = `http://${fund.domain}/dashboard`;
    expect(await customDomainTarget(target)).toEqual({ host: fund.domain, fundName: fund.name });
    expect(await customDomainTarget("http://localhost/")).toBeNull();
    const user = await makeUser(email("cd"), "correct horse battery", true);
    flags.custom = true;
    expect(await buildPostAuthRedirect({ userId: user.id, email: user.email, returnTo: target })).toMatch(
      /^http:\/\/localhost(:\d+)?\/auth\/exchange/,
    );
    expect(
      await buildPostAuthRedirect({ userId: user.id, email: user.email, returnTo: target, customDomainConfirmed: true }),
    ).toMatch(new RegExp(`^http://${fund.domain.replace(/\./g, "\\.")}/auth/exchange`));
    flags.custom = false;
    expect(await buildPostAuthRedirect({ userId: user.id, email: user.email, returnTo: target })).toMatch(
      new RegExp(`^http://${fund.domain.replace(/\./g, "\\.")}/auth/exchange`),
    );
  });

  it("the attempt counter is exact across two processes", async () => {
    const key = `xproc-${run}`;
    const out = join(tmpdir(), `lc2-limiter-${run}`);
    const worker = (i: number) =>
      new Promise<void>((resolve, reject) => {
        const p = spawn(
          process.execPath,
          [join(process.cwd(), "node_modules/vitest/vitest.mjs"), "run", "services/auth/db-limiter.worker.test.ts"],
          {
            cwd: process.cwd(),
            env: { ...process.env, LIMITER_WORKER_KEY: key, LIMITER_WORKER_OUT: `${out}-${i}.json` },
            stdio: "ignore",
          },
        );
        p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${i} exit ${code}`))));
      });
    await Promise.all([worker(1), worker(2)]);
    const counts = [1, 2].flatMap((i) => JSON.parse(readFileSync(`${out}-${i}.json`, "utf8")) as number[]);
    [1, 2].forEach((i) => rmSync(`${out}-${i}.json`));
    expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
  }, 120_000);
});
