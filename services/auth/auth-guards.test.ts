// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));

import { assertionHasUserVerification, cookieFrom } from "./auth-guards";
import { requestIp } from "./request-ip";

function assertion(flags: number): unknown {
  const data = Buffer.alloc(37);
  data[32] = flags;
  return { response: { response: { authenticatorData: data.toString("base64url") } } };
}

describe("assertionHasUserVerification", () => {
  it("reads the UV bit of the authenticator data", () => {
    expect(assertionHasUserVerification(assertion(0x05))).toBe(true); // UP + UV
    expect(assertionHasUserVerification(assertion(0x01))).toBe(false); // UP only
    expect(assertionHasUserVerification(assertion(0x45))).toBe(true);
  });
  it("is false for anything malformed", () => {
    expect(assertionHasUserVerification(null)).toBe(false);
    expect(assertionHasUserVerification({ response: { response: { authenticatorData: "AAAA" } } })).toBe(false);
    expect(assertionHasUserVerification({ response: { response: { authenticatorData: 5 } } })).toBe(false);
  });
});

describe("requestIp", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes the last X-Forwarded-For entry, the one the edge wrote", () => {
    expect(requestIp(new Headers({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(requestIp(new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.7" }))).toBe("203.0.113.7");
  });
  it("ignores X-Real-IP outside Vercel (the container edge passes a client's through)", () => {
    vi.stubEnv("VERCEL", "");
    expect(requestIp(new Headers({ "x-real-ip": "1.2.3.4" }))).toBeNull();
    vi.stubEnv("VERCEL", "1");
    expect(requestIp(new Headers({ "x-real-ip": "203.0.113.8" }))).toBe("203.0.113.8");
    expect(requestIp(new Headers({ "x-real-ip": "1.1.1.1", "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
  });
  it("is null without a usable header", () => {
    expect(requestIp(null)).toBeNull();
    expect(requestIp(new Headers())).toBeNull();
    expect(requestIp(new Headers({ "x-forwarded-for": " , " }))).toBeNull();
  });
});

describe("cookieFrom", () => {
  it("finds one cookie by exact name", () => {
    const h = new Headers({ cookie: "a=1; la-caisse.reauth=x%2By; b=2" });
    expect(cookieFrom(h, "la-caisse.reauth")).toBe("x+y");
    expect(cookieFrom(h, "reauth")).toBeUndefined();
    expect(cookieFrom(new Headers(), "a")).toBeUndefined();
  });
});
