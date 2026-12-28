// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: vi.fn(async () => undefined),
}));
const { prisma } = vi.hoisted(() => ({
  prisma: { fund: { findUnique: vi.fn() } },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

import { GET } from "./route";

const FUNDS = new Set(["alpha.lacaisse.eu", "caisse.example.org"]);

const req = (query: string, auth: string | null = "Bearer test-cron-secret") =>
  new NextRequest(`http://10.0.0.3:3000/api/internal/hostname-allowed${query}`, {
    headers: auth ? { authorization: auth } : {},
  });

beforeEach(() => {
  vi.stubEnv("DEPLOY_TARGET", "container");
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  vi.stubEnv("APP_DOMAIN", "staging.lacaisse.eu");
  prisma.fund.findUnique.mockReset().mockImplementation(async ({ where }) =>
    FUNDS.has(where.domain) ? { id: "f" } : null,
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/internal/hostname-allowed", () => {
  it.each([
    ["staging.lacaisse.eu", 200],
    ["auth.staging.lacaisse.eu", 200],
    ["alpha.staging.lacaisse.eu", 200],
    ["caisse.example.org", 200],
    ["nope.staging.lacaisse.eu", 404],
    ["other.example.org", 404],
    ["www.staging.lacaisse.eu", 404],
    ["alpha.lacaisse.eu", 404],
  ])("%s → %i", async (hostname, status) => {
    const res = await GET(req(`?hostname=${hostname}`));
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("");
  });

  it("does one unique lookup on the canonical domain for a fund subdomain", async () => {
    await GET(req("?hostname=alpha.staging.lacaisse.eu"));
    expect(prisma.fund.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.fund.findUnique).toHaveBeenCalledWith({
      where: { domain: "alpha.lacaisse.eu" },
      select: { id: true },
    });
  });

  it("never touches the database for the apex, the auth host or a denied name", async () => {
    for (const h of ["staging.lacaisse.eu", "auth.staging.lacaisse.eu", "www.staging.lacaisse.eu"]) {
      await GET(req(`?hostname=${h}`));
    }
    expect(prisma.fund.findUnique).not.toHaveBeenCalled();
  });

  it.each(["", "?hostname=", "?hostname=ALPHA.staging.lacaisse.eu", "?hostname=a&hostname=b"])(
    "400 on bad input %j",
    async (query) => {
      const res = await GET(req(query));
      expect(res.status).toBe(400);
      expect(prisma.fund.findUnique).not.toHaveBeenCalled();
    },
  );

  it("401 without the bearer or with a wrong one", async () => {
    expect((await GET(req("?hostname=staging.lacaisse.eu", null))).status).toBe(401);
    expect((await GET(req("?hostname=staging.lacaisse.eu", "Bearer nope"))).status).toBe(401);
  });

  describe("with HOSTNAME_ASK_TOKEN set", () => {
    const TOKEN = "0123456789abcdef".repeat(2);
    const ask = (query: string) => `?token=${TOKEN}&${query}`;

    beforeEach(() => {
      vi.stubEnv("HOSTNAME_ASK_TOKEN", TOKEN);
    });

    it.each(["hostname", "domain"])("answers ?%s= with the token and no bearer", async (param) => {
      const ok = await GET(req(ask(`${param}=alpha.staging.lacaisse.eu`), null));
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("");
      const no = await GET(req(ask(`${param}=nope.staging.lacaisse.eu`), null));
      expect(no.status).toBe(404);
      expect(await no.text()).toBe("");
    });

    it("accepts the token when no CRON_SECRET is configured", async () => {
      vi.stubEnv("CRON_SECRET", "");
      expect((await GET(req(ask("domain=staging.lacaisse.eu"), null))).status).toBe(200);
      expect((await GET(req(ask("domain=other.example.org"), null))).status).toBe(404);
      expect((await GET(req("?domain=staging.lacaisse.eu", null))).status).toBe(503);
    });

    it.each([
      ["no", ""],
      ["a wrong", `token=${"f".repeat(32)}&`],
      ["a shortened", `token=${TOKEN.slice(1)}&`],
      ["an empty", "token=&"],
      ["a repeated", `token=${TOKEN}&token=${TOKEN}&`],
    ])("401 with %s token", async (_, token) => {
      const res = await GET(req(`?${token}domain=staging.lacaisse.eu`, null));
      expect(res.status).toBe(401);
      expect(prisma.fund.findUnique).not.toHaveBeenCalled();
    });

    it("401 when the variable is shorter than 32 characters, even if the token matches", async () => {
      const short = TOKEN.slice(1);
      vi.stubEnv("HOSTNAME_ASK_TOKEN", short);
      const query = `?token=${short}&hostname=staging.lacaisse.eu`;
      expect((await GET(req(query, null))).status).toBe(401);
    });

    it.each(["Bearer nope", "Basic abc"])("401 with the token and Authorization %j", async (auth) => {
      expect((await GET(req(ask("domain=staging.lacaisse.eu"), auth))).status).toBe(401);
    });

    it("200 with the bearer, with or without the token", async () => {
      expect((await GET(req(ask("domain=staging.lacaisse.eu")))).status).toBe(200);
      expect((await GET(req("?domain=caisse.example.org"))).status).toBe(200);
    });

    it.each([
      "",
      "domain=",
      "domain=ALPHA.staging.lacaisse.eu",
      "domain=a.example.org&domain=a.example.org",
      "hostname=a.example.org&hostname=a.example.org&domain=a.example.org",
      "hostname=staging.lacaisse.eu&domain=caisse.example.org",
      "hostname=&domain=caisse.example.org",
    ])("400 on bad input %j", async (query) => {
      expect((await GET(req(ask(query), null))).status).toBe(400);
      expect(prisma.fund.findUnique).not.toHaveBeenCalled();
    });

    it("answers when both names are equal", async () => {
      const query = "hostname=caisse.example.org&domain=caisse.example.org";
      expect((await GET(req(ask(query), null))).status).toBe(200);
    });

    it("empty 404 outside the container image", async () => {
      vi.stubEnv("DEPLOY_TARGET", "");
      const res = await GET(req(ask("domain=staging.lacaisse.eu"), null));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    });
  });

  it("ignores ?token= and ?domain= when HOSTNAME_ASK_TOKEN is unset", async () => {
    const token = `token=${"0".repeat(32)}`;
    expect((await GET(req(`?${token}&hostname=staging.lacaisse.eu`, null))).status).toBe(401);
    expect((await GET(req("?domain=staging.lacaisse.eu"))).status).toBe(400);
    const extra = "?hostname=staging.lacaisse.eu&domain=other.example.org";
    expect((await GET(req(extra))).status).toBe(200);
  });

  it("503 when no secret is configured", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await GET(req("?hostname=staging.lacaisse.eu"))).status).toBe(503);
  });

  it.each([
    ["unset", {}],
    ["Vercel production", { VERCEL_ENV: "production" }],
    ["Vercel preview", { VERCEL_ENV: "preview" }],
    ["CRON_ALLOW_NONPROD", { CRON_ALLOW_NONPROD: "true" }],
  ])("empty 404 without DEPLOY_TARGET=container (%s), even with the bearer", async (_, vars) => {
    vi.stubEnv("DEPLOY_TARGET", "");
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v as string);
    const res = await GET(req("?hostname=staging.lacaisse.eu"));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
    expect(prisma.fund.findUnique).not.toHaveBeenCalled();
  });
});
