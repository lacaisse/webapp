// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
vi.mock("@/services/db/prisma", () => ({ prisma: { fund: { findUnique } } }));

const { proxy, config } = await import("./proxy");

const FUND = {
  id: "f1",
  domain: "acme.lacaisse.eu",
  embedAllowedDomains: ["https://partner.example"],
  memberLoginEnabled: true,
};

function req(url: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  const u = new URL(url);
  return new NextRequest(u, {
    method: init.method ?? "GET",
    headers: { host: u.host, ...init.headers },
  });
}

/** Request headers the proxy hands on to the app (NextResponse.next/rewrite). */
function forwarded(res: NextResponse): Record<string, string | null> {
  const names = (res.headers.get("x-middleware-override-headers") ?? "").split(",");
  return Object.fromEntries(
    names.filter(Boolean).map((n) => [n, res.headers.get(`x-middleware-request-${n}`)]),
  );
}

function nonceOf(policy: string | null): string | undefined {
  return policy?.match(/'nonce-([^']+)'/)?.[1];
}

beforeEach(() => {
  vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
  vi.stubEnv("CSP_REPORT_ONLY", "");
  findUnique.mockReset();
  findUnique.mockImplementation(async ({ where }: { where: { domain: string } }) =>
    where.domain === FUND.domain ? FUND : null,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy CSP", () => {
  it("sends one nonce in the request and the response policy", async () => {
    const res = await proxy(req("https://lacaisse.eu/login"));
    const policy = res.headers.get("content-security-policy");
    expect(policy).toMatch(/^script-src 'self' 'nonce-[^']+' 'strict-dynamic'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'$/);
    const nonce = nonceOf(policy);
    expect(nonceOf(forwarded(res)["content-security-policy"])).toBe(nonce);
    expect(res.headers.get("content-security-policy-report-only")).toBeNull();
  });

  it("uses a new nonce per request", async () => {
    const a = await proxy(req("https://lacaisse.eu/"));
    const b = await proxy(req("https://lacaisse.eu/"));
    expect(nonceOf(a.headers.get("content-security-policy"))).not.toBe(
      nonceOf(b.headers.get("content-security-policy")),
    );
  });

  it("ignores a client's nonce and CSP request headers", async () => {
    const res = await proxy(
      req("https://lacaisse.eu/", {
        headers: {
          "x-nonce": "attacker",
          "content-security-policy": "script-src 'nonce-attacker'",
          "content-security-policy-report-only": "script-src 'nonce-attacker'",
        },
      }),
    );
    const fwd = forwarded(res);
    expect(fwd["x-nonce"]).toBeUndefined();
    expect(fwd["content-security-policy-report-only"]).toBeUndefined();
    expect(fwd["content-security-policy"]).not.toContain("attacker");
    expect(res.headers.get("content-security-policy")).not.toContain("attacker");
  });

  it("lets the fund's allowlist frame its widgets only", async () => {
    const embed = await proxy(req("https://acme.lacaisse.eu/embed/merchants/map"));
    expect(embed.headers.get("content-security-policy")).toMatch(
      /'strict-dynamic'.*; frame-ancestors 'self' https:\/\/partner\.example$/,
    );
    const page = await proxy(req("https://acme.lacaisse.eu/dashboard"));
    expect(page.headers.get("content-security-policy")).toMatch(/; frame-ancestors 'self'$/);
  });

  it("covers the ?lang= redirect, platform paths and rewrites", async () => {
    const lang = await proxy(req("https://lacaisse.eu/login?lang=en"));
    expect(lang.status).toBe(307);
    expect(nonceOf(lang.headers.get("content-security-policy"))).toBeTruthy();

    const health = await proxy(req("https://10.0.0.1/api/health"));
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(findUnique).not.toHaveBeenCalled();

    const join = await proxy(req("https://lacaisse.eu/join"));
    expect(join.headers.get("x-middleware-rewrite")).toContain("/start");
    expect(nonceOf(join.headers.get("content-security-policy"))).toBeTruthy();

    const member = await proxy(req("https://acme.lacaisse.eu/login", { method: "POST" }));
    expect(member.headers.get("x-middleware-rewrite")).toContain("/member/login");
    expect(nonceOf(member.headers.get("content-security-policy"))).toBeTruthy();
  });

  it("report-only mode keeps framing enforced and the nonce visible to Next", async () => {
    vi.stubEnv("CSP_REPORT_ONLY", "1");
    const embed = await proxy(req("https://acme.lacaisse.eu/embed/merchants"));
    expect(embed.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'self' https://partner.example",
    );
    const ro = embed.headers.get("content-security-policy-report-only");
    expect(ro).toMatch(/^script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(nonceOf(forwarded(embed)["content-security-policy"])).toBe(nonceOf(ro));

    // Next copies response headers into the request it renders: no enforced
    // CSP here, so the request's nonce survives.
    const page = await proxy(req("https://lacaisse.eu/login", { headers: { "x-frame-options": "x" } }));
    expect(page.headers.get("content-security-policy")).toBeNull();
    expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(nonceOf(page.headers.get("content-security-policy-report-only"))).toBe(
      nonceOf(forwarded(page)["content-security-policy"]),
    );
  });

  it("enforced mode sends no X-Frame-Options", async () => {
    const res = await proxy(req("https://lacaisse.eu/login"));
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});

describe("proxy hosts", () => {
  it("treats sign.<apex> as a reserved host, never a fund", async () => {
    const res = await proxy(req("https://sign.lacaisse.eu/"));
    expect(findUnique).not.toHaveBeenCalled();
    expect(forwarded(res)["x-host-type"]).toBe("apex");
  });

  it("strips inbound fund headers", async () => {
    const res = await proxy(
      req("https://unknown.example/", { headers: { "x-fund-id": "f1", "x-host-type": "fund" } }),
    );
    const fwd = forwarded(res);
    expect(fwd["x-fund-id"]).toBeUndefined();
    expect(fwd["x-host-type"]).toBeUndefined();
  });
});

describe("proxy matcher", () => {
  const matches = (path: string) =>
    unstable_doesMiddlewareMatch({ config, url: `https://lacaisse.eu${path}` });

  it("skips build assets and every real file of public/", () => {
    expect(matches("/_next/static/chunks/a.js")).toBe(false);
    expect(matches("/_next/image?url=%2Flogo.png&w=64&q=75")).toBe(false);
    expect(matches("/favicon.ico")).toBe(false);
    const files = readdirSync(resolve(import.meta.dirname, "public"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(matches(`/${f}`), f).toBe(false);
  });

  it("runs on pages, API and any other image-looking path", () => {
    for (const p of ["/", "/login", "/embed/merchants/map", "/api/auth/session", "/x.png", "/a/logo.png", "/icon.svg", "/_next/data"]) {
      expect(matches(p), p).toBe(true);
    }
  });
});

describe("proxy and the signing host (SIGNING_HOST)", () => {
  const SIGN = "https://sign.lacaisse.eu";
  const HOSTS = {
    apex: "https://lacaisse.eu",
    auth: "https://auth.lacaisse.eu",
    fund: "https://acme.lacaisse.eu",
    reserved: "https://www.lacaisse.eu",
    unknown: "https://nofund.lacaisse.eu",
  };
  const rewriteOf = (res: NextResponse) => res.headers.get("x-middleware-rewrite");
  const passed = (res: NextResponse) => res.headers.get("x-middleware-next") === "1";

  const ALLOWED: [string, string, Record<string, string>, string | null][] = [
    ["GET", "/", {}, "/signing"],
    ["HEAD", "/", {}, "/signing"],
    ["GET", "/t/cmabc123", {}, "/signing/t/cmabc123"],
    ["GET", "/t/cmabc123/", {}, "/signing/t/cmabc123"],
    ["POST", "/t/cmabc123", { "next-action": "abc" }, "/signing/t/cmabc123"],
    ["GET", "/key/f1", {}, "/signing/key/f1"],
    ["POST", "/key/f1", { "next-action": "abc" }, "/signing/key/f1"],
    ["GET", "/recover", {}, "/signing/recover"],
    ["GET", "/auth/exchange?code=x", {}, null],
    ["GET", "/auth/logout", {}, null],
    ["POST", "/auth/logout", {}, null],
    ["GET", "/api/auth/get-session", {}, null],
    ["GET", "/api/auth/passkey/generate-authenticate-options", {}, null],
    ["POST", "/api/auth/passkey/verify-authentication", {}, null],
  ];
  const REFUSED: [string, string, Record<string, string>][] = [
    ["GET", "/dashboard", {}],
    ["GET", "/login", {}],
    ["GET", "/signing", {}],
    ["GET", "/signing/t/cmabc123", {}],
    ["GET", "/api/mcp", {}],
    ["POST", "/api/mcp", {}],
    ["GET", "/api/health", {}],
    ["GET", "/api/internal/hostname-allowed?hostname=x", {}],
    ["POST", "/api/maintenance/reencrypt-app-cred", {}],
    ["GET", "/api/cron/safe-sync", {}],
    ["POST", "/api/citizenpay/events", {}],
    ["POST", "/api/auth/sign-in/email", {}],
    ["POST", "/api/auth/passkey/verify-registration", {}],
    ["GET", "/.well-known/webauthn", {}],
    ["GET", "/.well-known/oauth-protected-resource", {}],
    ["POST", "/t/cmabc123", {}],
    ["POST", "/", { "next-action": "abc" }],
    ["OPTIONS", "/t/cmabc123", {}],
    ["OPTIONS", "/api/auth/passkey/verify-authentication", {}],
    ["PUT", "/key/f1", { "next-action": "abc" }],
    ["GET", "/t/%63mabc", {}],
    ["GET", "/t/../dashboard", {}],
    ["GET", "//t/cmabc", {}],
    ["GET", "/embed/x", {}],
  ];

  describe("on", () => {
    beforeEach(() => vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu"));

    it("serves the allowed paths on the signing host, without a fund lookup", async () => {
      for (const [method, path, headers, target] of ALLOWED) {
        const res = await proxy(req(`${SIGN}${path}`, { method, headers }));
        expect(res.status, `${method} ${path}`).toBe(200);
        if (target) expect(new URL(rewriteOf(res)!).pathname, `${method} ${path}`).toBe(target);
        else expect(passed(res), `${method} ${path}`).toBe(true);
        expect(forwarded(res)["x-host-type"], `${method} ${path}`).toBe("sign");
      }
      expect(findUnique).not.toHaveBeenCalled();
    });

    it("keeps the public path and query for the DAL's return_to", async () => {
      const res = await proxy(req(`${SIGN}/t/cmabc?x=1`));
      expect(forwarded(res)["x-pathname"]).toBe("/t/cmabc");
      expect(forwarded(res)["x-search"]).toBe("?x=1");
      expect(rewriteOf(res)).toContain("/signing/t/cmabc?x=1");
    });

    it("answers 404 to everything else on the signing host", async () => {
      for (const [method, path, headers] of REFUSED) {
        const res = await proxy(req(`${SIGN}${path}`, { method, headers }));
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(rewriteOf(res), `${method} ${path}`).toBeNull();
      }
      expect(findUnique).not.toHaveBeenCalled();
    });

    it("recognises the host in upper case, with a port or a trailing dot", async () => {
      for (const host of ["SIGN.LaCaisse.eu", "sign.lacaisse.eu:443", "sign.lacaisse.eu."]) {
        const ok = await proxy(req(`${SIGN}/t/abc`, { headers: { host } }));
        expect(forwarded(ok)["x-host-type"], host).toBe("sign");
        const nf = await proxy(req(`${SIGN}/dashboard`, { headers: { host } }));
        expect(nf.status, host).toBe(404);
      }
    });

    it("sends the closed policy and the signing headers on every answer", async () => {
      for (const path of ["/t/abc", "/dashboard", "/api/auth/get-session"]) {
        const res = await proxy(req(`${SIGN}${path}`));
        const csp = res.headers.get("content-security-policy")!;
        expect(csp, path).toContain("default-src 'none'");
        expect(csp, path).toContain("frame-ancestors 'none'");
        expect(csp, path).toContain("base-uri 'none'");
        expect(csp, path).toContain("form-action 'self'");
        expect(res.headers.get("x-frame-options"), path).toBe("DENY");
        expect(res.headers.get("cross-origin-opener-policy"), path).toBe("same-origin");
        expect(res.headers.get("referrer-policy"), path).toBe("no-referrer");
        expect(res.headers.get("permissions-policy"), path).toContain("publickey-credentials-get=(self)");
      }
      const page = await proxy(req(`${SIGN}/t/abc`));
      const nonce = nonceOf(page.headers.get("content-security-policy"));
      expect(nonce).toBeTruthy();
      expect(nonceOf(forwarded(page)["content-security-policy"])).toBe(nonce);
    });

    it("report-only keeps framing refused and the nonce visible", async () => {
      vi.stubEnv("CSP_REPORT_ONLY", "1");
      const res = await proxy(req(`${SIGN}/t/abc`));
      expect(res.headers.get("content-security-policy")).toBeNull();
      expect(res.headers.get("content-security-policy-report-only")).toContain("default-src 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(nonceOf(res.headers.get("content-security-policy-report-only"))).toBeTruthy();
    });

    it("does not let a client claim the sign host type elsewhere", async () => {
      const res = await proxy(req(`${HOSTS.fund}/dashboard`, { headers: { "x-host-type": "sign" } }));
      expect(forwarded(res)["x-host-type"]).toBe("fund");
    });

    it("404s the route group on every other host, in any spelling", async () => {
      for (const base of Object.values(HOSTS)) {
        for (const path of ["/signing", "/signing/t/abc", "/Signing/key/f1", "/%73igning/t/abc", "//signing/x"]) {
          const res = await proxy(req(`${base}${path}`));
          expect(res.status, `${base}${path}`).toBe(404);
        }
      }
    });

    it("leaves the other hosts as they were", async () => {
      const apex = await proxy(req(`${HOSTS.apex}/t/abc`));
      expect(rewriteOf(apex)).toBeNull();
      expect(forwarded(apex)["x-host-type"]).toBe("apex");
      const fund = await proxy(req(`${HOSTS.fund}/dashboard`));
      expect(forwarded(fund)["x-host-type"]).toBe("fund");
      expect(fund.headers.get("content-security-policy")).not.toContain("default-src");
      const auth = await proxy(req(`${HOSTS.auth}/login`));
      expect(forwarded(auth)["x-host-type"]).toBe("auth");
      const health = await proxy(req(`${HOSTS.apex}/api/health`));
      expect(health.status).toBe(200);
    });
  });

  describe("off", () => {
    beforeEach(() => vi.stubEnv("SIGNING_HOST", ""));

    it("treats sign.<apex> as a reserved apex-like host, as before", async () => {
      for (const [method, path, headers] of [...ALLOWED, ...REFUSED].filter(([, p]) => !p.includes("signing"))) {
        const res = await proxy(req(`${SIGN}${path}`, { method, headers }));
        expect(forwarded(res)["x-host-type"], `${method} ${path}`).toBe(path.startsWith("/api/health") || path.startsWith("/api/internal") || path.startsWith("/api/maintenance") ? undefined : "apex");
        expect(rewriteOf(res) ?? "", `${method} ${path}`).not.toContain("/signing");
        expect(res.headers.get("content-security-policy") ?? "", `${method} ${path}`).not.toContain("default-src");
      }
    });

    it("still 404s the route group everywhere", async () => {
      for (const base of [SIGN, ...Object.values(HOSTS)]) {
        expect((await proxy(req(`${base}/signing/t/abc`))).status, base).toBe(404);
      }
    });

    it("gives the other hosts the same answers as with it on", async () => {
      for (const base of Object.values(HOSTS)) {
        for (const path of ["/", "/dashboard", "/t/abc", "/api/auth/get-session", "/join"]) {
          const off = await proxy(req(`${base}${path}`));
          vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
          const on = await proxy(req(`${base}${path}`));
          vi.stubEnv("SIGNING_HOST", "");
          expect(on.status, `${base}${path}`).toBe(off.status);
          expect(rewriteOf(on), `${base}${path}`).toBe(rewriteOf(off));
          expect(forwarded(on)["x-host-type"], `${base}${path}`).toBe(forwarded(off)["x-host-type"]);
        }
      }
    });
  });
});
