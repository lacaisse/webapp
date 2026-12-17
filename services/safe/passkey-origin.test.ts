// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

import { expectedPasskeyOrigin, passkeySignatureOrigin } from "./passkey-origin";
import { encodeWebAuthnSignature } from "./passkey-signature";

const AUTH_DATA = `0x${"ab".repeat(32)}0500000001` as const;
const part = (fields: string, authenticatorData: `0x${string}` = AUTH_DATA) =>
  encodeWebAuthnSignature({ authenticatorData, clientDataFields: fields, r: BigInt(1), s: BigInt(2) });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("passkeySignatureOrigin", () => {
  it("reads the origin as browsers serialise it", () => {
    expect(passkeySignatureOrigin(part(`"origin":"https://acme.lacaisse.eu","crossOrigin":false`))).toBe(
      "https://acme.lacaisse.eu",
    );
    expect(passkeySignatureOrigin(part(`"origin":"https://acme.lacaisse.eu"`))).toBe("https://acme.lacaisse.eu");
    expect(
      passkeySignatureOrigin(
        part(`"origin":"https://acme.lacaisse.eu","crossOrigin":false,"other_keys_can_be_added_here":"x"`),
      ),
    ).toBe("https://acme.lacaisse.eu");
  });

  it("refuses anything else", () => {
    const good = part(`"origin":"https://a.example","crossOrigin":false`);
    for (const bad of [
      "0x",
      "0xabcdef",
      `${good}00`,
      good.slice(0, -2),
      part(`"origin":"https://a.example","crossOrigin":true`),
      part(`"origin":"https://a.example","crossOrigin":false,"topOrigin":"https://b.example"`),
      part(`"origin":"https://a.example","origin":"https://b.example"`),
      part(`"crossOrigin":false,"origin":"https://a.example"`),
      part(`"origin":"https://a.example",`),
      part(`"origin":"https:\\/\\/a.example"`),
      part(`"origin":""`),
      part(""),
      part(`"origin":"https://a.example"`, `0x${"ab".repeat(36)}`),
    ] as `0x${string}`[]) {
      expect(passkeySignatureOrigin(bad), bad.slice(0, 40)).toBeNull();
    }
  });
});

describe("expectedPasskeyOrigin", () => {
  it("is the fund's own origin while the signing host is off, the signing origin while on", () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SIGNING_HOST", "");
    expect(expectedPasskeyOrigin("acme.lacaisse.eu")).toBe("https://acme.lacaisse.eu");
    expect(expectedPasskeyOrigin("funds.acme.example")).toBe("https://funds.acme.example");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    expect(expectedPasskeyOrigin("acme.lacaisse.eu")).toBe("https://sign.lacaisse.eu");
  });
});
