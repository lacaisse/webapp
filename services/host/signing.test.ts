// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

import { signingHost, signingUrl } from "./signing";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("signingHost", () => {
  it("is off without SIGNING_HOST", () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", "");
    expect(signingHost()).toBeNull();
    expect(signingUrl("/x")).toBeNull();
  });

  it("accepts a host below APP_DOMAIN, in lower case", () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", " Sign.LaCaisse.eu ");
    expect(signingHost()).toBe("sign.lacaisse.eu");
  });

  it("refuses the apex itself, other domains, ports and look-alikes", () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    for (const v of ["lacaisse.eu", "sign.example.com", "sign.lacaisse.eu:443", "signlacaisse.eu", "sign.lacaisse.eu.", "https://sign.lacaisse.eu"]) {
      vi.stubEnv("SIGNING_HOST", v);
      expect(signingHost(), v).toBeNull();
    }
  });
});

describe("signingUrl", () => {
  it("builds an https URL in production and refuses paths that leave the host", () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    expect(signingUrl("/tx/abc")).toBe("https://sign.lacaisse.eu/tx/abc");
    expect(signingUrl("//evil.example/x")).toBeNull();
    expect(signingUrl("tx/abc")).toBeNull();
    expect(signingUrl("/\\evil.example")).toBeNull();
  });

  it("uses http and the dev port outside production", () => {
    vi.stubEnv("APP_DOMAIN", "localhost");
    vi.stubEnv("SIGNING_HOST", "sign.localhost");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PORT", "3001");
    expect(signingUrl("/")).toBe("http://sign.localhost:3001/");
  });
});

describe("signing host helpers", () => {
  it("refuses the auth host and reserved names as the signing host", async () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    for (const v of ["auth.lacaisse.eu", "www.lacaisse.eu", "api.lacaisse.eu", "admin.lacaisse.eu", "app.lacaisse.eu"]) {
      vi.stubEnv("SIGNING_HOST", v);
      expect(signingHost(), v).toBeNull();
    }
  });

  it("matches a Host header in any case, with a port or a trailing dot", async () => {
    const { isSigningHostHeader, bareHostName } = await import("./signing");
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    for (const h of ["sign.lacaisse.eu", "SIGN.LaCaisse.eu", "sign.lacaisse.eu:443", "sign.lacaisse.eu.", "Sign.lacaisse.eu.:8443"]) {
      expect(isSigningHostHeader(h), h).toBe(true);
    }
    for (const h of ["lacaisse.eu", "acme.lacaisse.eu", "sign.lacaisse.eu.evil.example", "xsign.lacaisse.eu", "", null]) {
      expect(isSigningHostHeader(h), String(h)).toBe(false);
    }
    expect(bareHostName("[::1]:3000")).toBe("[::1]:3000");
    vi.stubEnv("SIGNING_HOST", "");
    expect(isSigningHostHeader("sign.lacaisse.eu")).toBe(false);
  });

  it("builds the origin and the page URLs from configuration", async () => {
    const { signingOrigin, transactionSigningUrl, keySigningUrl } = await import("./signing");
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    expect(signingOrigin()).toBe("https://sign.lacaisse.eu");
    expect(transactionSigningUrl("cmabc")).toBe("https://sign.lacaisse.eu/t/cmabc");
    expect(keySigningUrl("0b6f1c2e-1111")).toBe("https://sign.lacaisse.eu/key/0b6f1c2e-1111");
    expect(transactionSigningUrl("../x")).toBeNull();
    expect(keySigningUrl("a/b")).toBeNull();
    vi.stubEnv("SIGNING_HOST", "");
    expect(signingOrigin()).toBeNull();
    expect(transactionSigningUrl("cmabc")).toBeNull();
  });
});
