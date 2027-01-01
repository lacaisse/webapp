// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import {
  apiAudienceFromEnv,
  insecureLoopbackRedirectAllowed,
  walletClientConfigFromEnv,
} from "./oauth-provider-config";

// better-auth 1.7.30 lets a "web" client use an http: redirect only where
// allowInsecureRedirectUri accepts it. Ours accepts the exact loopback hosts
// outside production and nothing in production.
// services/auth/wallet-oauth.test.ts runs the real authorize flow with the
// wallet's http://localhost redirect on a web client.
describe("insecureLoopbackRedirectAllowed", () => {
  it("accepts the exact loopback hosts outside production", () => {
    for (const u of ["http://localhost:3000/cb", "http://127.0.0.1:8765/cb", "http://[::1]:9000/cb", "http://LOCALHOST/cb"]) {
      expect(insecureLoopbackRedirectAllowed(new URL(u), "development"), u).toBe(true);
      expect(insecureLoopbackRedirectAllowed(new URL(u), "test"), u).toBe(true);
    }
  });

  it("accepts nothing in production", () => {
    expect(insecureLoopbackRedirectAllowed(new URL("http://localhost:3000/cb"), "production")).toBe(false);
    expect(insecureLoopbackRedirectAllowed(new URL("http://127.0.0.1/cb"), "production")).toBe(false);
  });

  it("refuses every other host, and credentials", () => {
    for (const u of [
      "http://127.0.0.2/cb",
      "http://192.168.1.5/cb",
      "http://example.com/cb",
      "http://localhost.example.com/cb",
      "http://127.0.0.1.example.com/cb",
      "http://0.0.0.0/cb",
      "http://user:pw@localhost/cb",
    ]) {
      expect(insecureLoopbackRedirectAllowed(new URL(u), "development"), u).toBe(false);
    }
  });
});

describe("apiAudienceFromEnv", () => {
  const CITIZENPAY_API_AUDIENCE = " https://api.example.com// ";

  it("gives the audience without a wallet client secret", () => {
    const env = { CITIZENPAY_API_AUDIENCE };
    expect(apiAudienceFromEnv(env)).toBe("https://api.example.com");
    expect(walletClientConfigFromEnv(env)).toBeNull();
  });

  it("matches the wallet client's audience when both are set", () => {
    const env = { CITIZENPAY_API_AUDIENCE, WALLET_OAUTH_CLIENT_SECRET: "test" };
    expect(apiAudienceFromEnv(env)).toBe(walletClientConfigFromEnv(env)?.audience);
  });

  it("gives null when the audience is unset or blank", () => {
    expect(apiAudienceFromEnv({})).toBeNull();
    expect(apiAudienceFromEnv({ CITIZENPAY_API_AUDIENCE: "  " })).toBeNull();
  });
});
