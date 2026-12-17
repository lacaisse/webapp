// SPDX-License-Identifier: AGPL-3.0-or-later
// return_to rules for the signing host (redirects.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("@/services/db/prisma", () => ({ prisma: { fund: { findUnique } } }));
const issueExchangeCode = vi.hoisted(() => vi.fn(async () => "CODE"));
vi.mock("./exchange", () => ({ issueExchangeCode }));
vi.mock("@/services/fund/server", () => ({ getApexUrl: (p = "/") => `https://lacaisse.eu${p}` }));

import { assertReturnToAllowed, buildPostAuthRedirect, resolveReturnTo } from "./redirects";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
  findUnique.mockImplementation(async ({ where }: { where: { domain: string } }) =>
    where.domain === "acme.lacaisse.eu" ? { id: "f1", name: "Acme" } : null,
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the signing host as return_to", () => {
  it("is allowed with its path while SIGNING_HOST is set", async () => {
    expect(await assertReturnToAllowed("https://sign.lacaisse.eu/t/cmabc")).toEqual({
      origin: "https://sign.lacaisse.eu",
      host: "sign.lacaisse.eu",
      path: "/t/cmabc",
    });
    expect((await assertReturnToAllowed("https://SIGN.LaCaisse.eu/key/f1?replace=1")).path).toBe("/key/f1?replace=1");
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("hands the session over through the exchange on that host, path kept", async () => {
    const url = await buildPostAuthRedirect({ userId: "u1", email: "a@example.org", returnTo: "https://sign.lacaisse.eu/t/cmabc" });
    expect(url).toBe("https://sign.lacaisse.eu/auth/exchange?code=CODE&return_to=%2Ft%2Fcmabc");
    expect(issueExchangeCode).toHaveBeenCalledWith({ userId: "u1", email: "a@example.org", targetHost: "sign.lacaisse.eu" });
  });

  it("is refused while SIGNING_HOST is unset", async () => {
    vi.stubEnv("SIGNING_HOST", "");
    await expect(assertReturnToAllowed("https://sign.lacaisse.eu/t/cmabc")).rejects.toThrow();
    expect(await resolveReturnTo("https://sign.lacaisse.eu/t/cmabc")).toBe("https://lacaisse.eu/");
  });

  it("is never an open redirect", async () => {
    for (const u of [
      "https://sign.lacaisse.eu.evil.example/t/x",
      "https://evil.example/t/x?h=sign.lacaisse.eu",
      "https://sign.lacaisse.eu@evil.example/t/x",
      "https://user:pw@sign.lacaisse.eu/t/x",
      "http://sign.lacaisse.eu/t/x",
      "https://sign.lacaisse.eu:8443/t/x",
      "javascript:alert(1)//sign.lacaisse.eu",
      "//sign.lacaisse.eu/t/x",
      "https://xsign.lacaisse.eu/t/x",
    ]) {
      await expect(assertReturnToAllowed(u), u).rejects.toThrow();
    }
  });

  it("leaves the other targets as they were", async () => {
    expect((await assertReturnToAllowed("https://lacaisse.eu/x")).host).toBe("lacaisse.eu");
    expect((await assertReturnToAllowed("https://acme.lacaisse.eu/accounts")).host).toBe("acme.lacaisse.eu");
    await expect(assertReturnToAllowed("https://auth.lacaisse.eu/login")).rejects.toThrow();
  });
});
