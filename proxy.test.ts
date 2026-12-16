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
