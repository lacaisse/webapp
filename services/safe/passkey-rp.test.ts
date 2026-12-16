// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { isAllowedSigningRpId, passkeyRowRpId, signingPasskeyRpId } from "./passkey-rp";

describe("signingPasskeyRpId", () => {
  it("is the apex in production, whatever host the request came in on", () => {
    expect(signingPasskeyRpId("lacaisse.eu", "acme.lacaisse.eu")).toBe("lacaisse.eu");
    expect(signingPasskeyRpId("lacaisse.eu", "funds.acme.com")).toBe("lacaisse.eu");
  });

  it("is the request host (without port) when the apex is localhost", () => {
    expect(signingPasskeyRpId("localhost", "caisse-test.localhost:3031")).toBe("caisse-test.localhost");
    expect(signingPasskeyRpId("localhost", "")).toBe("localhost");
  });
});

describe("passkeyRowRpId", () => {
  it("uses the rpID recorded on the row", () => {
    expect(passkeyRowRpId("sign.lacaisse.eu", "lacaisse.eu", "acme.lacaisse.eu")).toBe("sign.lacaisse.eu");
  });

  it("falls back to the apex for rows without one (production)", () => {
    expect(passkeyRowRpId(null, "lacaisse.eu", "acme.lacaisse.eu")).toBe("lacaisse.eu");
    expect(passkeyRowRpId(null, "lacaisse.eu", "sign.lacaisse.eu")).toBe("lacaisse.eu");
  });

  it("falls back to the request host in dev, as at registration", () => {
    expect(passkeyRowRpId(null, "localhost", "caisse-test.localhost:3031")).toBe("caisse-test.localhost");
  });
});

describe("isAllowedSigningRpId", () => {
  it("accepts the apex and hosts below it", () => {
    expect(isAllowedSigningRpId("lacaisse.eu", "lacaisse.eu")).toBe(true);
    expect(isAllowedSigningRpId("sign.lacaisse.eu", "lacaisse.eu")).toBe(true);
    expect(isAllowedSigningRpId("caisse-test.localhost", "localhost")).toBe(true);
  });

  it("refuses other domains and malformed ids", () => {
    expect(isAllowedSigningRpId("funds.acme.com", "lacaisse.eu")).toBe(false);
    expect(isAllowedSigningRpId("evillacaisse.eu", "lacaisse.eu")).toBe(false);
    expect(isAllowedSigningRpId("Lacaisse.eu", "lacaisse.eu")).toBe(false);
    expect(isAllowedSigningRpId("lacaisse.eu:443", "lacaisse.eu")).toBe(false);
    expect(isAllowedSigningRpId("", "lacaisse.eu")).toBe(false);
    expect(isAllowedSigningRpId("caisse-test.localhost", "lacaisse.eu")).toBe(false);
  });
});
