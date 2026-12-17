// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

import { servingOrigin, servingRequestFrom, type ServingEnv } from "./serving-origin";

const PROD: ServingEnv = { appDomain: "lacaisse.eu", isProd: true, port: "3000" };
const DEV: ServingEnv = { appDomain: "localhost", isProd: false, port: "3000" };
const TEST_APEX: ServingEnv = { appDomain: "lacaisse.test", isProd: true, port: "3000" };

describe("servingOrigin in production", () => {
  it.each([
    [{ hostType: "auth", fundDomain: null, host: "auth.lacaisse.eu" }, "https://auth.lacaisse.eu"],
    [{ hostType: "apex", fundDomain: null, host: "lacaisse.eu" }, "https://lacaisse.eu"],
    [{ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.eu" }, "https://acme.lacaisse.eu"],
    // A custom domain is its own origin (proxy.ts matched it against Fund.domain).
    [{ hostType: "fund", fundDomain: "caisse.example.org", host: "caisse.example.org" }, "https://caisse.example.org"],
    // Port and case of the Host header do not matter, only its name.
    [{ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "ACME.lacaisse.eu:443" }, "https://acme.lacaisse.eu"],
    [{ hostType: "apex", fundDomain: null, host: "lacaisse.eu." }, "https://lacaisse.eu"],
  ])("%o -> %s", (req, origin) => {
    expect(servingOrigin(req, PROD)).toBe(origin);
  });

  it("has no origin without a classification or for an unknown type", () => {
    expect(servingOrigin({ hostType: null, fundDomain: null, host: "lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: undefined, fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "sign", fundDomain: null, host: "sign.lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "FUND", fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.eu" }, PROD)).toBeNull();
  });

  it("is the signing host's only while that host is on", () => {
    const req = { hostType: "sign", fundDomain: null, host: "sign.lacaisse.eu" };
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("SIGNING_HOST", "");
    expect(servingOrigin(req, PROD)).toBeNull();
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    expect(servingOrigin(req, PROD)).toBe("https://sign.lacaisse.eu");
    expect(servingOrigin({ ...req, host: "auth.lacaisse.eu" }, PROD)).toBeNull();
    vi.unstubAllEnvs();
  });

  it("has no origin for a fund host without its domain", () => {
    expect(servingOrigin({ hostType: "fund", fundDomain: "", host: "acme.lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "fund", fundDomain: null, host: "acme.lacaisse.eu" }, PROD)).toBeNull();
  });

  it("has no origin when the Host header names another host than the classification", () => {
    // Reserved infra names are filed under the apex by proxy.ts.
    expect(servingOrigin({ hostType: "apex", fundDomain: null, host: "www.lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "apex", fundDomain: null, host: "" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "apex", fundDomain: null, host: null }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "auth", fundDomain: null, host: "lacaisse.eu" }, PROD)).toBeNull();
    expect(servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "beta.lacaisse.eu" }, PROD)).toBeNull();
    expect(
      servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.eu.evil.example" }, PROD),
    ).toBeNull();
  });

  it("has no origin without an apex", () => {
    expect(servingOrigin({ hostType: "apex", fundDomain: null, host: "" }, { ...PROD, appDomain: " " })).toBeNull();
  });
});

describe("servingOrigin outside production", () => {
  it("uses http and the port, and maps a fund to its routable host", () => {
    expect(servingOrigin({ hostType: "auth", fundDomain: null, host: "auth.localhost:3000" }, DEV)).toBe(
      "http://auth.localhost:3000",
    );
    expect(servingOrigin({ hostType: "apex", fundDomain: null, host: "localhost:3000" }, DEV)).toBe(
      "http://localhost:3000",
    );
    expect(servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.localhost:3000" }, DEV)).toBe(
      "http://acme.localhost:3000",
    );
    expect(
      servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.localhost" }, { ...DEV, port: "4000" }),
    ).toBe("http://acme.localhost:4000");
  });

  it("maps a stored fund domain onto another apex", () => {
    expect(
      servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.test" }, TEST_APEX),
    ).toBe("https://acme.lacaisse.test");
    // The stored name itself is not this deployment's host.
    expect(
      servingOrigin({ hostType: "fund", fundDomain: "acme.lacaisse.eu", host: "acme.lacaisse.eu" }, TEST_APEX),
    ).toBeNull();
  });
});

describe("servingRequestFrom", () => {
  it("reads the proxy's headers and the Host header, nothing else", () => {
    const headers = new Headers({
      host: "acme.lacaisse.eu",
      "x-host-type": "fund",
      "x-fund-domain": "acme.lacaisse.eu",
      origin: "https://beta.lacaisse.eu",
      "x-forwarded-host": "beta.lacaisse.eu",
    });
    expect(servingRequestFrom(headers)).toEqual({
      hostType: "fund",
      fundDomain: "acme.lacaisse.eu",
      host: "acme.lacaisse.eu",
    });
    expect(servingOrigin(servingRequestFrom(headers), PROD)).toBe("https://acme.lacaisse.eu");
  });
});
