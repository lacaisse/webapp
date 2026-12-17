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

describe("signing host keys", () => {
  it("a new key gets the signing host as rpID when it is on", async () => {
    const { newSigningKeyRpId } = await import("./passkey-rp");
    expect(newSigningKeyRpId({ appDomain: "lacaisse.eu", fundHost: "acme.lacaisse.eu", signingHost: "sign.lacaisse.eu" })).toBe(
      "sign.lacaisse.eu",
    );
    expect(newSigningKeyRpId({ appDomain: "lacaisse.eu", fundHost: "acme.lacaisse.eu", signingHost: null })).toBe("lacaisse.eu");
    expect(newSigningKeyRpId({ appDomain: "localhost", fundHost: "acme.localhost", signingHost: null })).toBe("acme.localhost");
  });

  it("rpIdCoversHost: the host itself or below it", async () => {
    const { rpIdCoversHost } = await import("./passkey-rp");
    expect(rpIdCoversHost("lacaisse.eu", "sign.lacaisse.eu")).toBe(true);
    expect(rpIdCoversHost("sign.lacaisse.eu", "sign.lacaisse.eu")).toBe(true);
    expect(rpIdCoversHost("sign.lacaisse.eu", "acme.lacaisse.eu")).toBe(false);
    expect(rpIdCoversHost("lacaisse.eu", "evillacaisse.eu")).toBe(false);
    expect(rpIdCoversHost("", "x")).toBe(false);
  });

  it("signingKeyPlace: on, only the signing host, old and new keys alike", async () => {
    const { signingKeyPlace } = await import("./passkey-rp");
    const on = { appDomain: "lacaisse.eu", fundHost: "acme.lacaisse.eu", signingHost: "sign.lacaisse.eu" };
    for (const rowRpId of [null, "lacaisse.eu", "sign.lacaisse.eu"]) {
      expect(signingKeyPlace({ ...on, rowRpId, onSigningHost: true }), String(rowRpId)).toBe("ok");
      expect(signingKeyPlace({ ...on, rowRpId, onSigningHost: false }), String(rowRpId)).toBe("signing_moved");
    }
    expect(signingKeyPlace({ ...on, rowRpId: "other.lacaisse.eu", onSigningHost: true })).toBe("elsewhere");
    // Dev: an old key is scoped to its fund host, which the signing host is not below.
    expect(
      signingKeyPlace({ appDomain: "localhost", fundHost: "acme.localhost", signingHost: "sign.localhost", rowRpId: null, onSigningHost: true }),
    ).toBe("elsewhere");
  });

  it("signingKeyPlace: off, as before, but a signing-host key is refused clearly", async () => {
    const { signingKeyPlace } = await import("./passkey-rp");
    const off = { appDomain: "lacaisse.eu", fundHost: "acme.lacaisse.eu", signingHost: null, onSigningHost: false };
    expect(signingKeyPlace({ ...off, rowRpId: null })).toBe("ok");
    expect(signingKeyPlace({ ...off, rowRpId: "lacaisse.eu" })).toBe("ok");
    expect(signingKeyPlace({ ...off, rowRpId: "sign.lacaisse.eu" })).toBe("elsewhere");
    expect(
      signingKeyPlace({ appDomain: "localhost", fundHost: "acme.localhost", signingHost: null, onSigningHost: false, rowRpId: "acme.localhost" }),
    ).toBe("ok");
  });
});
