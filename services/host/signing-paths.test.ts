// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { isInternalSigningPath, signingHostPath } from "./signing-paths";

const rw = (path: string) => ({ kind: "rewrite", path });
const PASS = { kind: "pass" };
const NF = { kind: "not_found" };

describe("signingHostPath", () => {
  it("rewrites the pages for GET and HEAD", () => {
    for (const m of ["GET", "HEAD", "get"]) {
      expect(signingHostPath(m, "/", false)).toEqual(rw("/signing"));
      expect(signingHostPath(m, "/t/cmabc123", false)).toEqual(rw("/signing/t/cmabc123"));
      expect(signingHostPath(m, "/key/0b6f1c2e-1111-4222-8333-944445555666", false)).toEqual(
        rw("/signing/key/0b6f1c2e-1111-4222-8333-944445555666"),
      );
      expect(signingHostPath(m, "/recover", false)).toEqual(rw("/signing/recover"));
    }
  });

  it("tolerates one trailing slash", () => {
    expect(signingHostPath("GET", "/t/abc/", false)).toEqual(rw("/signing/t/abc"));
    expect(signingHostPath("GET", "/recover/", false)).toEqual(rw("/signing/recover"));
    expect(signingHostPath("GET", "/t/abc//", false)).toEqual(NF);
  });

  it("lets server actions post only to the pages that have them", () => {
    expect(signingHostPath("POST", "/t/abc", true)).toEqual(rw("/signing/t/abc"));
    expect(signingHostPath("POST", "/key/f1", true)).toEqual(rw("/signing/key/f1"));
    expect(signingHostPath("POST", "/t/abc", false)).toEqual(NF);
    expect(signingHostPath("POST", "/", true)).toEqual(NF);
    expect(signingHostPath("POST", "/recover", true)).toEqual(NF);
  });

  it("refuses other methods on pages", () => {
    for (const m of ["OPTIONS", "PUT", "DELETE", "PATCH", "TRACE"]) {
      expect(signingHostPath(m, "/t/abc", true), m).toEqual(NF);
      expect(signingHostPath(m, "/", false), m).toEqual(NF);
    }
  });

  it("passes the hand-off, logout and the step-up endpoints with their methods only", () => {
    expect(signingHostPath("GET", "/auth/exchange", false)).toEqual(PASS);
    expect(signingHostPath("POST", "/auth/exchange", false)).toEqual(NF);
    expect(signingHostPath("GET", "/auth/logout", false)).toEqual(PASS);
    expect(signingHostPath("POST", "/auth/logout", false)).toEqual(PASS);
    expect(signingHostPath("GET", "/api/auth/get-session", false)).toEqual(PASS);
    expect(signingHostPath("GET", "/api/auth/passkey/generate-authenticate-options", false)).toEqual(PASS);
    expect(signingHostPath("POST", "/api/auth/passkey/verify-authentication", false)).toEqual(PASS);
    expect(signingHostPath("GET", "/api/auth/passkey/verify-authentication", false)).toEqual(NF);
    expect(signingHostPath("OPTIONS", "/api/auth/passkey/verify-authentication", false)).toEqual(NF);
  });

  it("refuses everything else", () => {
    const refused = [
      "/login", "/dashboard", "/accounts", "/accounts/safes/s1", "/t", "/t/", "/key", "/t/a/b", "/key/f1/x",
      "/signing", "/signing/t/abc", "/api/mcp", "/api/health", "/api/health/ready", "/api/internal/hostname-allowed",
      "/api/maintenance/reencrypt-app-cred", "/api/cron/safe-sync", "/api/citizenpay/events", "/api/auth/sign-in/email",
      "/api/auth/passkey/generate-register-options", "/api/auth/passkey/verify-registration", "/api/auth/sign-up/email",
      "/api/auth/oauth2/authorize", "/.well-known/webauthn", "/.well-known/oauth-protected-resource", "/embed/x",
      "/member/login", "/join", "/T/abc", "/Recover", "/robots.txt", "/sitemap.xml", "/manifest.webmanifest",
    ];
    for (const p of refused) expect(signingHostPath("GET", p, false), p).toEqual(NF);
  });

  it("refuses encoded, dotted, doubled or odd paths and ids", () => {
    const refused = [
      "/t/%61bc", "/%74/abc", "/t/abc%2F..", "/t/..", "/t/./abc", "/t/abc/..", "//t/abc", "/t//abc", "/t\\abc",
      "/t/a.b", "/t/a b", "/t/" + "a".repeat(65), "t/abc", "", "/key/%2e%2e",
    ];
    for (const p of refused) expect(signingHostPath("GET", p, false), p).toEqual(NF);
  });
});

describe("isInternalSigningPath", () => {
  it("catches the route group in any spelling", () => {
    for (const p of ["/signing", "/signing/", "/signing/t/x", "/Signing/t/x", "/%73igning/t", "//signing/x", "/SIGNING", "/signing%2Fx"]) {
      expect(isInternalSigningPath(p), p).toBe(true);
    }
  });
  it("leaves other paths alone", () => {
    for (const p of ["/", "/sign", "/signings", "/signingx", "/t/signing", "/accounts/signing", "/%E0%A4%A"]) {
      expect(isInternalSigningPath(p), p).toBe(false);
    }
  });
});
