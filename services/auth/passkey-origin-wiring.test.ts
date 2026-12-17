// SPDX-License-Identifier: AGPL-3.0-or-later
// The app's own `auth` (better-auth.ts) uses the passkey origin rules:
// passkey-origin.test.ts proves the rules on an instance of its own, this
// file that they are wired into the real one. No database is reached.
import { beforeAll, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  process.env.APP_DOMAIN = "localhost";
  process.env.SIGNING_HOST = "sign.localhost";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-at-least-32-chars-long";
  return { port: process.env.PORT ?? "3000" };
});
vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));
vi.mock("@/services/email/resend", () => ({ sendEmail: async () => undefined }));

import { auth } from "./better-auth";

const origin = (name: string) => `http://${name}:${env.port}`;
const HOSTS = [
  { type: "auth", name: "auth.localhost" },
  { type: "apex", name: "localhost" },
  { type: "sign", name: "sign.localhost" },
] as const;

const headersOf = (h: (typeof HOSTS)[number]) =>
  new Headers({ host: `${h.name}:${env.port}`, "x-host-type": h.type });
const credential = (madeOn: string) => ({
  response: {
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: "x", origin: madeOn })).toString("base64url"),
    },
  },
});

type Before = (ctx: unknown) => Promise<unknown>;
let before: Before;
let trusted: (request: Request) => Promise<string[]>;

beforeAll(() => {
  before = auth.options.hooks.before as unknown as Before;
  trusted = auth.options.trustedOrigins as unknown as typeof trusted;
});

/** The status the app's before-hook refuses with, or null when it lets the request through. */
async function refusal(path: string, host: (typeof HOSTS)[number], madeOn: string): Promise<number | null> {
  try {
    await before({ path, method: "POST", headers: headersOf(host), body: credential(madeOn), context: {} });
    return null;
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1;
  }
}

describe("better-auth.ts and passkey ceremonies", () => {
  it.each(["/passkey/verify-authentication", "/passkey/verify-registration"])(
    "%s: only a credential made on the serving host passes",
    async (path) => {
      for (const serving of HOSTS) {
        for (const made of HOSTS) {
          expect(await refusal(path, serving, origin(made.name)), `${made.name} on ${serving.name}`).toBe(
            made === serving ? null : 400,
          );
        }
      }
    },
  );

  it("lists the serving host's exact origin for the plugin", async () => {
    for (const h of HOSTS) {
      const list = await trusted(new Request(`${origin(h.name)}/api/auth/x`, { headers: headersOf(h) }));
      expect(list).toContain(origin(h.name));
    }
  });
});
