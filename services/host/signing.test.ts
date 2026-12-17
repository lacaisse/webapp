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
