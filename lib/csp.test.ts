// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { createNonce, cspHeaders, cspReportOnly, framePolicy, scriptPolicy, securityHeaders } from "./csp";

const base = { nonce: "abc", dev: false, profile: "app" as const, frameAncestors: ["'self'"] };

describe("createNonce", () => {
  it("is 128 bits of base64, different each time", () => {
    const a = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createNonce()).not.toBe(a);
  });
});

describe("scriptPolicy", () => {
  it("trusts the nonce and what it loads", () => {
    expect(scriptPolicy(base)).toBe(
      "script-src 'self' 'nonce-abc' 'strict-dynamic'; object-src 'none'; base-uri 'self'",
    );
  });

  it("allows eval only in dev", () => {
    expect(scriptPolicy(base)).not.toContain("unsafe-eval");
    expect(scriptPolicy({ ...base, dev: true })).toContain("'strict-dynamic' 'unsafe-eval'");
  });

  it("has no unsafe-inline and no limits beyond scripts", () => {
    const policy = scriptPolicy(base);
    expect(policy).not.toContain("unsafe-inline");
    for (const d of ["img-src", "connect-src", "style-src", "form-action", "default-src"]) {
      expect(policy).not.toContain(d);
    }
  });
});

describe("framePolicy", () => {
  it("lists the given sources for the app profile", () => {
    expect(framePolicy({ profile: "app", frameAncestors: ["'self'", "https://a.example"] })).toBe(
      "frame-ancestors 'self' https://a.example",
    );
  });

  it("never lets the signing profile be framed", () => {
    expect(framePolicy({ profile: "signing", frameAncestors: ["'self'", "*.example"] })).toBe(
      "frame-ancestors 'none'",
    );
  });

  it("falls back to none on an empty list", () => {
    expect(framePolicy({ profile: "app", frameAncestors: [] })).toBe("frame-ancestors 'none'");
  });
});

describe("cspHeaders", () => {
  it("enforces scripts and framing in one header", () => {
    const h = cspHeaders({ ...base, reportOnly: false });
    expect(h.response).toEqual({
      "Content-Security-Policy": `${scriptPolicy(base)}; frame-ancestors 'self'`,
    });
    expect(h.request).toContain("'nonce-abc'");
  });

  it("report-only frames by X-Frame-Options and enforces no CSP on plain pages", () => {
    const h = cspHeaders({ ...base, reportOnly: true });
    expect(h.response).toEqual({
      "Content-Security-Policy-Report-Only": scriptPolicy(base),
      "X-Frame-Options": "SAMEORIGIN",
    });
    expect(h.request).toContain("'nonce-abc'");
    const signing = cspHeaders({ ...base, profile: "signing", reportOnly: true });
    expect(signing.response["X-Frame-Options"]).toBe("DENY");
    expect(signing.response["Content-Security-Policy"]).toBeUndefined();
  });

  it("report-only keeps an embed allowlist enforced", () => {
    const h = cspHeaders({ ...base, frameAncestors: ["'self'", "https://a.example"], reportOnly: true });
    expect(h.response).toEqual({
      "Content-Security-Policy": "frame-ancestors 'self' https://a.example",
      "Content-Security-Policy-Report-Only": scriptPolicy(base),
    });
  });
});

describe("cspReportOnly", () => {
  it("reads CSP_REPORT_ONLY", () => {
    expect(cspReportOnly({})).toBe(false);
    expect(cspReportOnly({ CSP_REPORT_ONLY: "0" })).toBe(false);
    expect(cspReportOnly({ CSP_REPORT_ONLY: "1" })).toBe(true);
    expect(cspReportOnly({ CSP_REPORT_ONLY: "true" })).toBe(true);
  });
});

describe("securityHeaders", () => {
  const names = (env: string | undefined) => securityHeaders(env).map((h) => h.key);

  it("sends HSTS in production only, without subdomains", () => {
    expect(names("development")).not.toContain("Strict-Transport-Security");
    const hsts = securityHeaders("production").find((h) => h.key === "Strict-Transport-Security");
    expect(hsts?.value).toBe("max-age=63072000");
  });

  it("always sends the others", () => {
    expect(names("development")).toEqual([
      "X-Content-Type-Options",
      "Referrer-Policy",
      "Permissions-Policy",
    ]);
  });
});

describe("the signing profile", () => {
  const NONCE = "bm9uY2Vub25jZW5vbmNlMQ==";

  it("closes everything not named", async () => {
    const { signingPolicy } = await import("./csp");
    const p = signingPolicy({ nonce: NONCE, dev: false });
    expect(p).toBe(
      [
        "default-src 'none'",
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'`,
        "style-src 'self'",
        "font-src 'self'",
        "connect-src 'self'",
        "img-src 'self' data:",
        "manifest-src 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "object-src 'none'",
      ].join("; "),
    );
    expect(p).not.toContain("unsafe");
    expect(signingPolicy({ nonce: NONCE, dev: true })).toContain("'unsafe-eval'");
  });

  it("is enforced with X-Frame-Options DENY", () => {
    const h = cspHeaders({ nonce: NONCE, dev: false, profile: "signing", frameAncestors: ["https://x.example"], reportOnly: false });
    expect(h.response["Content-Security-Policy"]).toContain("default-src 'none'");
    expect(h.response["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(h.response["Content-Security-Policy"]).not.toContain("x.example");
    expect(h.response["X-Frame-Options"]).toBe("DENY");
    expect(h.request).toContain(`'nonce-${NONCE}'`);
  });

  it("report-only never loosens framing", () => {
    const h = cspHeaders({ nonce: NONCE, dev: false, profile: "signing", frameAncestors: [], reportOnly: true });
    expect(h.response["Content-Security-Policy"]).toBeUndefined();
    expect(h.response["Content-Security-Policy-Report-Only"]).toContain(`'nonce-${NONCE}'`);
    expect(h.response["X-Frame-Options"]).toBe("DENY");
  });

  it("sends COOP, no referrer, and passkeys for itself only", async () => {
    const { signingHostHeaders } = await import("./csp");
    const h = signingHostHeaders();
    expect(h["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(h["Referrer-Policy"]).toBe("no-referrer");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Permissions-Policy"]).toContain("publickey-credentials-get=(self)");
    expect(h["Permissions-Policy"]).toContain("publickey-credentials-create=(self)");
  });
});
