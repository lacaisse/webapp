// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";

import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { beforeAll, describe, expect, it } from "vitest";

import type { ServingEnv } from "@/services/host/serving-origin";

import { credentialOrigin, passkeyCeremonyRefusal, servingOriginOf } from "./passkey-origin";

const ENV: ServingEnv = { appDomain: "lacaisse.eu", isProd: true, port: "3000" };
const AUTH = "https://auth.lacaisse.eu";
const APEX = "https://lacaisse.eu";
const ACME = "https://acme.lacaisse.eu";
const BETA = "https://beta.lacaisse.eu";

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const clientData = (origin: unknown, extra: Record<string, unknown> = {}) =>
  b64url(JSON.stringify({ type: "webauthn.get", challenge: "x", origin, ...extra }));
const body = (clientDataJSON: unknown) => ({ response: { response: { clientDataJSON } } });

/** The headers proxy.ts hands on for a host. */
function hostHeaders(origin: string): Record<string, string> {
  const host = new URL(origin).host;
  if (origin === AUTH) return { host, "x-host-type": "auth" };
  if (origin === APEX) return { host, "x-host-type": "apex" };
  return { host, "x-host-type": "fund", "x-fund-domain": host };
}

describe("credentialOrigin", () => {
  it("reads the origin of the clientDataJSON", () => {
    expect(credentialOrigin(body(clientData(ACME)))).toBe(ACME);
  });
  it.each([
    ["no body", null],
    ["no response", {}],
    ["not a string", body(42)],
    ["empty", body("")],
    ["not base64url", body("eyJ+b3JpZ2luIjoi/")],
    ["standard base64 padding", body(`${b64url(JSON.stringify({ origin: ACME }))}=`)],
    ["not JSON", body(b64url("origin=https://acme.lacaisse.eu"))],
    ["a JSON array", body(b64url(JSON.stringify([ACME])))],
    ["a JSON string", body(b64url(JSON.stringify(ACME)))],
    ["origin not a string", body(clientData(["https://acme.lacaisse.eu"]))],
    ["origin empty", body(clientData(""))],
    ["no origin", body(b64url(JSON.stringify({ type: "webauthn.get" })))],
    ["invalid UTF-8", body(b64url(Buffer.from([0x7b, 0xff, 0xfe, 0x7d])))],
  ])("is null for %s", (_, input) => {
    expect(credentialOrigin(input)).toBeNull();
  });
});

describe("passkeyCeremonyRefusal", () => {
  const AUTHN = "/passkey/verify-authentication";
  const REG = "/passkey/verify-registration";
  const refusal = (path: string, serving: string, credential: unknown) =>
    passkeyCeremonyRefusal(path, new Headers(hostHeaders(serving)), body(credential), ENV);

  it("lets a credential through on the host it was made on", () => {
    for (const origin of [AUTH, APEX, ACME]) {
      expect(refusal(AUTHN, origin, clientData(origin))).toBeNull();
      expect(refusal(REG, origin, clientData(origin))).toBeNull();
    }
  });

  it.each([
    ["a sibling fund's", ACME, BETA],
    ["the auth host's on a fund host", ACME, AUTH],
    ["the apex's on a fund host", ACME, APEX],
    ["the auth host's on the apex", APEX, AUTH],
    ["a fund's on the auth host", AUTH, ACME],
    ["a look-alike suffix", ACME, "https://acme.lacaisse.eu.evil.example"],
    ["a look-alike name", ACME, "https://acme-lacaisse.eu"],
    ["http instead of https", ACME, "http://acme.lacaisse.eu"],
    ["an explicit port", ACME, "https://acme.lacaisse.eu:443"],
    ["a trailing slash", ACME, "https://acme.lacaisse.eu/"],
    ["upper case", ACME, "https://ACME.lacaisse.eu"],
  ])("refuses %s origin", (_, serving, credential) => {
    const authn = refusal(AUTHN, serving, clientData(credential));
    expect(authn?.statusCode).toBe(400);
    expect(authn?.body?.code).toBe("AUTHENTICATION_FAILED");
    expect(authn?.body?.message).toBe("Authentication failed");
    expect(refusal(REG, serving, clientData(credential))?.body?.code).toBe("FAILED_TO_VERIFY_REGISTRATION");
  });

  it("refuses malformed credentials", () => {
    expect(passkeyCeremonyRefusal(AUTHN, new Headers(hostHeaders(ACME)), {}, ENV)?.statusCode).toBe(400);
    expect(passkeyCeremonyRefusal(AUTHN, new Headers(hostHeaders(ACME)), undefined, ENV)?.statusCode).toBe(400);
    expect(passkeyCeremonyRefusal(REG, new Headers(hostHeaders(ACME)), body("%%%"), ENV)?.statusCode).toBe(400);
  });

  it("refuses when the serving host is not known", () => {
    const credential = body(clientData(ACME));
    expect(passkeyCeremonyRefusal(AUTHN, null, credential, ENV)?.statusCode).toBe(400);
    expect(passkeyCeremonyRefusal(AUTHN, new Headers({ host: "acme.lacaisse.eu" }), credential, ENV)?.statusCode).toBe(400);
    // A client's own Origin or x-forwarded-host decides nothing.
    const spoofed = new Headers({ host: "www.lacaisse.eu", "x-host-type": "apex", origin: APEX, "x-forwarded-host": "lacaisse.eu" });
    expect(passkeyCeremonyRefusal(AUTHN, spoofed, body(clientData(APEX)), ENV)?.statusCode).toBe(400);
  });

  it("leaves other paths alone", () => {
    for (const path of ["/passkey/generate-authenticate-options", "/sign-in/email", "/passkey/delete-passkey", "__proto__", "toString"]) {
      expect(passkeyCeremonyRefusal(path, null, null, ENV)).toBeNull();
    }
  });
});

// The real plugin with the same wiring as better-auth.ts (serving origin in
// trustedOrigins, the refusal in hooks.before), on the memory adapter, with a
// software P-256 authenticator.
describe("verify-authentication on the real passkey plugin", () => {
  const credentialID = b64url(Buffer.from(randomUUID()));
  let privateKey: KeyObject;

  function makeAuth(fixed: boolean) {
    const db: Record<string, unknown[]> = { user: [], session: [], account: [], verification: [], passkey: [] };
    const auth = betterAuth({
      baseURL: AUTH,
      secret: "test-better-auth-secret-at-least-32-chars-long",
      database: memoryAdapter(db),
      trustedOrigins: async (request) => {
        const origins = [APEX, "https://*.lacaisse.eu"];
        const serving = fixed ? servingOriginOf(request?.headers, ENV) : null;
        if (serving) origins.push(serving);
        return origins;
      },
      hooks: fixed
        ? {
            before: createAuthMiddleware(async (ctx) => {
              const refusal = passkeyCeremonyRefusal(ctx.path, ctx.headers, ctx.body, ENV);
              if (refusal) throw refusal;
            }),
          }
        : undefined,
      plugins: [passkey({ rpName: "Test", rpID: "lacaisse.eu" })],
    });
    return { auth, db };
  }

  beforeAll(() => {
    ({ privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }));
  });

  async function seed(db: Record<string, unknown[]>) {
    const jwk = privateKey.export({ format: "jwk" }) as { x: string; y: string };
    const x = Buffer.from(jwk.x, "base64url");
    const y = Buffer.from(jwk.y, "base64url");
    // COSE EC2 key {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
    const cose = Buffer.concat([
      Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x,
      Buffer.from([0x22, 0x58, 0x20]), y,
    ]);
    const userId = randomUUID();
    const now = new Date();
    db.user.push({ id: userId, email: "holder@example.org", name: "Holder", emailVerified: true, createdAt: now, updatedAt: now });
    db.passkey.push({
      id: randomUUID(), name: "key", publicKey: cose.toString("base64"), userId, credentialID,
      counter: 0, deviceType: "singleDevice", backedUp: false, transports: "internal", createdAt: now,
    });
  }

  /** Runs options + verify on `serving` with a credential made on `madeOn`. */
  async function ceremony(auth: ReturnType<typeof makeAuth>["auth"], serving: string, madeOn: string, counter: number) {
    const headers = hostHeaders(serving);
    const options = await auth.handler(
      new Request(`${serving}/api/auth/passkey/generate-authenticate-options`, { headers }),
    );
    expect(options.status).toBe(200);
    const { challenge } = (await options.json()) as { challenge: string };
    const cookie = options.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: madeOn, crossOrigin: false }));
    const counterBytes = Buffer.alloc(4);
    counterBytes.writeUInt32BE(counter);
    const authenticatorData = Buffer.concat([
      createHash("sha256").update("lacaisse.eu").digest(),
      Buffer.from([0x05]),
      counterBytes,
    ]);
    const signature = sign(
      "sha256",
      Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]),
      privateKey,
    );
    const res = await auth.handler(
      new Request(`${serving}/api/auth/passkey/verify-authentication`, {
        method: "POST",
        headers: { ...headers, origin: serving, cookie, "content-type": "application/json" },
        body: JSON.stringify({
          response: {
            id: credentialID,
            rawId: credentialID,
            type: "public-key",
            clientExtensionResults: {},
            response: {
              clientDataJSON: b64url(clientDataJSON),
              authenticatorData: b64url(authenticatorData),
              signature: b64url(signature),
            },
          },
        }),
      }),
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as { code?: string } | null };
  }

  it("refuses a fund host's own credential without the serving origin (the plugin's own rule)", async () => {
    const { auth, db } = makeAuth(false);
    await seed(db);
    expect((await ceremony(auth, ACME, ACME, 1)).status).toBe(400);
    // ...and takes the auth host's credential there.
    expect((await ceremony(auth, ACME, AUTH, 2)).status).toBe(200);
  });

  it("accepts each host's own credential with the fix", async () => {
    const { auth, db } = makeAuth(true);
    await seed(db);
    let counter = 1;
    for (const origin of [ACME, APEX, AUTH]) {
      expect(await ceremony(auth, origin, origin, counter++)).toMatchObject({ status: 200 });
    }
  });

  it("refuses another host's credential with the fix", async () => {
    const { auth, db } = makeAuth(true);
    await seed(db);
    let counter = 1;
    for (const [serving, madeOn] of [[ACME, BETA], [ACME, AUTH], [ACME, APEX], [APEX, AUTH], [AUTH, ACME]] as const) {
      expect(await ceremony(auth, serving, madeOn, counter++)).toEqual({
        status: 400,
        body: expect.objectContaining({ code: "AUTHENTICATION_FAILED", message: "Authentication failed" }),
      });
    }
    expect(db.session).toHaveLength(0);
  });
});
