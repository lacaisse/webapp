// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { getTranslations } from "next-intl/server";
import { prisma } from "@/services/db/prisma";
import { sendEmail } from "@/services/email/resend";
import { mcpResourceForOrigin } from "@/services/mcp/resource";
import {
  clientIdFromTokenRequest,
  oauthProviderOptions,
  resourceAllowedForClient,
  walletClientConfigFromEnv,
} from "@/services/auth/oauth-provider-config";
import {
  EMAIL_NOT_VERIFIED_CODE,
  PASSKEY_MANAGEMENT_PATHS,
  STEP_UP_REQUIRED_CODE,
  assertionHasUserVerification,
  hasRecentAuthProof,
  limitMailRequest,
  limitSignIn,
  rateLimited,
  signInSucceeded,
  stepUpPasswordLimited,
  stepUpPasswordSucceeded,
} from "@/services/auth/auth-guards";
import { buildRecentAuthCookie } from "@/services/auth/recent-auth";
import { MIN_PASSWORD_LENGTH } from "@/services/auth/password-policy";
import { sendSecurityNotice } from "@/services/auth/security-emails";
import { normalHost } from "@/services/auth/session-host";
import { passkeyCeremonyRefusal, servingOriginOf } from "@/services/auth/passkey-origin";
import type { ServingEnv } from "@/services/host/serving-origin";
import { VERIFY_ACCOUNT_PAGE } from "@/services/auth/stage-flags";
import { ensureWalletOauthClient } from "@/services/member/wallet-client";

// Better Auth replaces Supabase Auth as the identity layer. Postgres stays —
// Supabase is only the host; queries still go through Prisma. Each host gets
// its OWN session cookie (no crossSubDomainCookies). After auth on
// `auth.<APP_DOMAIN>`, the user is redirected to a target host via a single-
// use exchange code (`services/auth/exchange.ts` + `app/auth/exchange/`),
// which mints a fresh session and writes the cookie on that host. This is
// the Google-style handoff — works the same for free funds, paid custom
// domains, and users who disable third-party cookies in the browser.

const APP_DOMAIN = process.env.APP_DOMAIN ?? "localhost";
const isProd = process.env.NODE_ENV === "production";

// Auth host URL — the canonical origin Better Auth signs cookies for. Must
// match what proxy.ts classifies as host=auth. Used to compose reset-password
// / verify email links and as the trusted-origin baseline.
const AUTH_HOST = isProd
  ? `https://auth.${APP_DOMAIN}`
  : `http://auth.${APP_DOMAIN}:${process.env.PORT ?? 3000}`;

// The auth handler is mounted at /api/auth on EVERY host (apex, auth, fund
// subdomains, paid custom domains). Server actions (`auth.api.*`, e.g.
// login/signup) carry no Origin header so they skip Better Auth's CSRF origin
// check — but browser-driven flows like the passkey ceremony POST to the
// current origin and DO get checked. trustedOrigins defaults to only the
// baseURL (the auth host), so a passkey registration on `localhost:3000` (or
// `acme.lacaisse.eu`) is rejected with "Invalid origin". List every host we
// serve. Patterns: `*.<APP_DOMAIN>` covers the auth host + all free fund
// subdomains; the apex needs its own entry (the wildcard requires a label).
const APP_SCHEME = isProd ? "https" : "http";
const PORT_SUFFIX = isProd ? "" : `:${process.env.PORT ?? 3000}`;
const APEX_ORIGIN = `${APP_SCHEME}://${APP_DOMAIN}${PORT_SUFFIX}`;
const WILDCARD_ORIGIN = `${APP_SCHEME}://*.${APP_DOMAIN}${PORT_SUFFIX}`;

// What the serving host's origin is computed from (services/host/serving-origin.ts).
const SERVING_ENV: ServingEnv = {
  appDomain: APP_DOMAIN,
  isProd,
  port: process.env.PORT ?? "3000",
};

// The MCP server as an OAuth protected resource. The plugin wants ONE
// canonical resource: that's the apex's `/api/mcp`, seeded into OauthResource
// at boot. Fund hosts (`https://<fund-domain>/api/mcp`) are resources too —
// registered on first discovery by services/mcp/auth.ts, which is also where
// tokens are verified per host. `enforcePerClientResources` is therefore off:
// any registered client may target any enabled resource row.
const MCP_RESOURCE = mcpResourceForOrigin(APEX_ORIGIN);

// Whether a session needs a verified email (Better Auth's
// `requireEmailVerification`). Exported for the invite rule, which is moot
// once this is on.
export const REQUIRE_EMAIL_VERIFICATION = false;


// Password endpoints whose guesses go through the per-account step-up limit.
const PASSWORD_CHECK_PATHS = new Set(["/verify-password", "/change-password"]);

/** Request headers of a hook or callback, also for server-side calls. */
async function requestHeaders(request?: Request | null): Promise<Headers | null> {
  if (request?.headers) return request.headers;
  try {
    const { headers } = await import("next/headers");
    return new Headers(await headers());
  } catch {
    return null; // outside a Next request (scripts, tests)
  }
}

export const auth = betterAuth({
  baseURL: AUTH_HOST,
  database: prismaAdapter(prisma, { provider: "postgresql" }),

  // The jwt plugin's bare `/token` endpoint would mint session-backed JWTs
  // outside OAuth; the provider's `/oauth2/token` is the only token door.
  disabledPaths: ["/token"],

  // Merged with the default (baseURL) list. A function so paid custom domains —
  // which aren't subdomains of APP_DOMAIN and so escape the wildcard — can be
  // trusted per-request: proxy.ts already validated the host against
  // `Fund.domain` and stamped a (spoof-proof) `x-fund-domain` header, so if the
  // request rode in on a custom domain we trust exactly that origin.
  // The serving host's exact origin is listed too: the passkey plugin takes
  // the credential's origin only when this list names it exactly (a wildcard
  // does not count). It is always covered by the entries above already, so
  // the CSRF check admits nothing new.
  trustedOrigins: async (request) => {
    const origins = [APEX_ORIGIN, WILDCARD_ORIGIN];
    const serving = servingOriginOf(request?.headers, SERVING_ENV);
    if (serving) origins.push(serving);
    const fundDomain = request?.headers.get("x-fund-domain");
    if (
      fundDomain &&
      fundDomain !== APP_DOMAIN &&
      !fundDomain.endsWith(`.${APP_DOMAIN}`)
    ) {
      origins.push(`${APP_SCHEME}://${fundDomain}${PORT_SUFFIX}`);
    }
    return origins;
  },

  advanced: {
    // UUIDs at the app layer — keeps User.id @db.Uuid and all existing
    // userId FK columns (FundMember, Member, Merchant.reviewerId, etc.)
    // untouched. crypto.randomUUID() is invoked on every insert.
    database: { generateId: "uuid" },

    // Default cookie attributes — host-only (no Domain), SameSite=Lax. Each
    // host owns its session cookie; cross-host handoff goes through
    // /auth/exchange. Don't add crossSubDomainCookies here: it would break
    // the handoff flow and revive the third-party-cookie problem.
  },

  // The verification email itself exists (below) — the apex /join door sends
  // one to the account it creates, and the dashboard can resend it — but a
  // session does not yet NEED a verified email: `requireEmailVerification`
  // stays off. It is also read by the invite rule in
  // services/fund-team/invite-rules.ts; keep REQUIRE_EMAIL_VERIFICATION
  // above in step when flipping it.
  emailVerification: {
    // `url` is `${AUTH_HOST}/api/auth/verify-email?token=…&callbackURL=…`:
    // the route marks the account verified and sends the browser on to the
    // callback (origin-checked against trustedOrigins). Same lazy i18n as
    // the reset email.
    sendVerificationEmail: async ({ user, url: endpointUrl }) => {
      // With the confirmation page live, the mail links to it: opening the
      // link shows a button, and only pressing it (a POST) verifies.
      const url = VERIFY_ACCOUNT_PAGE ? verifyAccountUrl(endpointUrl) : endpointUrl;
      const t = await getTranslations("auth.emails.verifyEmail");
      const text = t("text", { email: user.email, url });
      await sendEmail({
        to: user.email,
        subject: t("subject"),
        text,
        html: `<p>${text.replace(/\n/g, "</p><p>")}</p>`,
      });
    },
    // A day, like the member-login verification: long enough to find the
    // email the next morning.
    expiresIn: 24 * 60 * 60,
  },

  emailAndPassword: {
    enabled: true,
    // Today's flows sign the user in immediately after account creation.
    requireEmailVerification: REQUIRE_EMAIL_VERIFICATION,
    minPasswordLength: MIN_PASSWORD_LENGTH,
    // The public `/api/auth/sign-up/email` is closed on every host (review
    // S5: anyone could register a colleague's address ahead of their invite
    // and share the account). Accounts are created only by the sign-up
    // server action, bound to a live invite for that exact email
    // (services/auth/signup.ts). Sign-in is unaffected, and so is the MCP
    // OAuth login resume, which rides on sign-in.
    disableSignUp: true,
    // A password reset signs the user out everywhere: the reset is the
    // recovery path for a compromised or pre-registered account, and an
    // attacker's live sessions must not outlive it.
    revokeSessionsOnPasswordReset: true,
    // The reset link reached the inbox, so the resetting user controls the
    // email: mark it verified (that is what the invite rule asks of an
    // account that predates its invite). A reset is also how someone takes
    // an account back, so everything else that opens it goes too: every
    // login passkey (its holder may be the person being evicted; signing
    // keys of Safes are separate rows and stay), every OAuth grant and token
    // (the card wallet and MCP clients sign in again), on top of the
    // sessions Better Auth already revoked. The holder gets a notice, and
    // the address the reset came from counts as known for sign-in limits.
    onPasswordReset: async ({ user }, request) => {
      const [passkeys] = await prisma.$transaction([
        prisma.passkey.deleteMany({ where: { userId: user.id } }),
        prisma.oauthAccessToken.deleteMany({ where: { userId: user.id } }),
        prisma.oauthRefreshToken.deleteMany({ where: { userId: user.id } }),
        prisma.oauthConsent.deleteMany({ where: { userId: user.id } }),
        prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } }),
      ]);
      await signInSucceeded(user.email, await requestHeaders(request));
      await sendSecurityNotice(user.email, "passwordReset", { passkeys: passkeys.count });
    },

    sendResetPassword: async ({ user, url }) => {
      // url is `${AUTH_HOST}/reset-password?token=…` (callbackURL passed
      // by the forgot-password action). i18n key + lazy import keep this
      // module free of next-intl context surprises.
      const t = await getTranslations("auth.emails.resetPassword");
      const text = t("text", { url });
      await sendEmail({
        to: user.email,
        subject: t("subject"),
        text,
        html: `<p>${text.replace(/\n/g, "</p><p>")}</p>`,
      });
    },
  },

  // The host a session was issued for (services/auth/session-host.ts). Not
  // writable through any endpoint (input: false); set when the row is made.
  session: {
    additionalFields: {
      host: { type: "string", required: false, input: false },
    },
  },

  databaseHooks: {
    session: {
      create: {
        // Every session Better Auth creates inside a request (password,
        // passkey, change-password) is bound to that request's Host. The
        // exchange route passes its host explicitly; a session made with
        // neither stays null and is adopted on first use.
        before: async (session, ctx) => {
          if (typeof session.host === "string" && session.host) return;
          const host = normalHost(ctx?.headers?.get("host") ?? ctx?.request?.headers.get("host"));
          if (!host) return;
          return { data: { ...session, host } };
        },
      },
    },
  },

  hooks: {
    // Better Auth runs these for HTTP requests to /api/auth/* on every host
    // and for server-side `auth.api.*` calls alike (`ctx.request` is set
    // only for the former).
    before: createAuthMiddleware(async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;

      // A passkey ceremony counts only on the host it was made for: the
      // origin in the credential must be exactly the serving host's. The
      // plugin would also take the auth host's origin on every host.
      const refusal = passkeyCeremonyRefusal(ctx.path, ctx.headers, ctx.body, SERVING_ENV);
      if (refusal) throw refusal;

      // Password sign-in on any host, from the forms or straight at
      // /api/auth: attempt limits before the password is checked.
      if (ctx.path === "/sign-in/email") {
        await limitSignIn(body.email, ctx.headers);
        return;
      }

      // Mails sent on request. Over the per-account limit: the normal
      // answer, nothing sent.
      if (ctx.path === "/request-password-reset" || ctx.path === "/send-verification-email") {
        const kind = ctx.path === "/request-password-reset" ? "reset" : "verify";
        if ((await limitMailRequest(kind, body.email, ctx.headers)) === "silent") {
          return ctx.json(
            kind === "reset"
              ? { status: true, message: "If this email exists in our system, check your email for the reset link" }
              : { status: true },
          );
        }
        return;
      }

      // Password checks by a signed-in user: the per-account step-up limit.
      if (PASSWORD_CHECK_PATHS.has(ctx.path)) {
        const session = await getSessionFromCtx(ctx);
        if (session && (await stepUpPasswordLimited(session.user.id))) throw rateLimited();
        return;
      }

      // Adding, renaming or deleting a login passkey changes how the account
      // is entered: it needs a recent re-authentication on this host and
      // session (password or an existing passkey) and a verified email.
      if (PASSKEY_MANAGEMENT_PATHS.has(ctx.path)) {
        const session = await getSessionFromCtx(ctx);
        if (!session) return; // the endpoint answers 401 itself
        if (!session.user.emailVerified) {
          throw new APIError("FORBIDDEN", {
            message: "Confirm your email address first.",
            code: EMAIL_NOT_VERIFIED_CODE,
          });
        }
        const proven = hasRecentAuthProof({
          headers: ctx.headers,
          secret: ctx.context.secret,
          isProd,
          userId: session.user.id,
          sessionToken: session.session.token,
        });
        if (!proven) {
          throw new APIError("FORBIDDEN", {
            message: "Confirm it's you first.",
            code: STEP_UP_REQUIRED_CODE,
          });
        }
        return;
      }

      // A browser opening the link of a verification mail (also mails sent
      // before the confirmation page existed) gets that page; only the
      // page's POST, a server-side `auth.api.verifyEmail` without `request`,
      // verifies.
      if (ctx.path === "/verify-email") {
        if (VERIFY_ACCOUNT_PAGE && ctx.request) {
          const query = (ctx.query ?? {}) as Record<string, unknown>;
          const params = new URLSearchParams();
          if (typeof query.token === "string") params.set("token", query.token);
          if (typeof query.callbackURL === "string") params.set("callbackURL", query.callbackURL);
          throw ctx.redirect(`${AUTH_HOST}/verify-account?${params.toString()}`);
        }
        return;
      }

      if (ctx.path !== "/oauth2/authorize" && ctx.path !== "/oauth2/token") return;
      // The card wallet's OAuth client is a static row written from the
      // environment (services/member/wallet-client.ts). Make sure it exists —
      // once per process — before the provider looks it up, so a fresh deploy
      // or a rotated secret needs no migration step.
      await ensureWalletOauthClient();
      // The api audience is the wallet's alone (see resourceAllowedForClient):
      // refused before the provider looks at the request. The token endpoint
      // is covered for a refresh or exchange that names the api outright;
      // a code only ever carries resources the authorize step allowed.
      const audience = walletClientConfigFromEnv()?.audience;
      const query = (ctx.query ?? {}) as Record<string, unknown>;
      const clientId =
        ctx.path === "/oauth2/authorize"
          ? ((query.client_id ?? body.client_id) as string | undefined)
          : clientIdFromTokenRequest(body, ctx.request?.headers.get("authorization"));
      const resource = ctx.path === "/oauth2/authorize" ? (query.resource ?? body.resource) : body.resource;
      if (!resourceAllowedForClient(clientId, resource, audience)) {
        throw new APIError("BAD_REQUEST", {
          error: "invalid_target",
          error_description: "this resource is reserved for the Citizen Pay wallet client",
        });
      }
    }),

    after: createAuthMiddleware(async (ctx) => {
      const failed = isAPIError(ctx.context.returned);

      if (ctx.path === "/sign-in/email") {
        if (ctx.context.newSession) {
          await signInSucceeded((ctx.body as { email?: unknown } | undefined)?.email, ctx.headers);
        }
        return;
      }

      if (PASSWORD_CHECK_PATHS.has(ctx.path)) {
        if (failed) return;
        const session = ctx.context.newSession ?? (await getSessionFromCtx(ctx));
        if (session) await stepUpPasswordSucceeded(session.user.id);
        return;
      }

      if (ctx.path === "/passkey/verify-registration" || ctx.path === "/passkey/delete-passkey") {
        if (failed) return;
        const session = await getSessionFromCtx(ctx);
        if (session) {
          await sendSecurityNotice(
            session.user.email,
            ctx.path === "/passkey/verify-registration" ? "passkeyAdded" : "passkeyRemoved",
          );
        }
        return;
      }

      // Step-up by passkey (review S4). The plugin's assertion endpoint
      // creates a new session for the passkey's user on this host; when it
      // did, and the authenticator verified the user (PIN, biometrics: the
      // UV flag in the signed authenticator data, which the plugin does not
      // require on its own), also record that authentication as a step-up
      // proof bound to that new session — the Safe actions check it
      // (services/auth/step-up.ts). A user who re-asserts their own passkey
      // keeps working as themselves with a fresh proof; the password path
      // has its own action.
      if (ctx.path !== "/passkey/verify-authentication") return;
      const fresh = ctx.context.newSession;
      if (!fresh) return;
      if (!assertionHasUserVerification(ctx.body)) return;
      const cookie = buildRecentAuthCookie(
        {
          userId: fresh.user.id,
          sessionToken: fresh.session.token,
          host: ctx.headers?.get("host") ?? "",
          method: "passkey",
        },
        ctx.context.secret,
        isProd,
      );
      ctx.setCookie(cookie.name, cookie.value, cookie.attributes);
    }),
  },

  plugins: [
    // Signs the OAuth access tokens (and serves /api/auth/jwks, which the
    // MCP route verifies against). Required by @better-auth/mcp. The header
    // option stops it from also stamping a JWT on every session response.
    jwt({ disableSettingJwtHeader: true }),

    // OAuth 2.1 authorization server — @better-auth/mcp on top of the OAuth
    // provider plugin — for two kinds of clients. MCP agents operating the
    // dashboard through /api/mcp self-register via dynamic client
    // registration (the open, unauthenticated kind: MCP clients have no
    // credentials before they register), PKCE is mandatory for them, and
    // the user authorizes on THIS host: the plugin sends the browser to
    // /login with a signed copy of the authorize query, the login action
    // hands it back as `oauth_query` (see app/(auth-host)/actions.ts), then
    // /consent asks for the grant; their tokens stay short-lived (1 h access,
    // 1 day refresh through the per-resource TTL). The Citizen Pay card
    // wallet is a static first-party client that logs fund MEMBERS in
    // (consent skipped, 15 min access tokens bound to the api's audience,
    // 30 day rotating refresh tokens) — services/auth/oauth-provider-config.ts
    // holds the options and the token contract, services/member/wallet-
    // client.ts the registration.
    mcp(oauthProviderOptions({ mcpResource: MCP_RESOURCE })),
    passkey({
      rpName: "La Caisse",
      // rpID = apex, so a passkey registered on acme.lacaisse.eu works
      // across every fund subdomain. In dev this is "localhost".
      rpID: APP_DOMAIN,
      // origin omitted: the plugin takes the auth host's origin, plus the
      // credential's when trustedOrigins names it exactly. hooks.before
      // narrows that to the serving host's origin alone.
    }),
    nextCookies(), // must be last — auto-sets cookies on Server Action responses
  ],
});

export type Session = typeof auth.$Infer.Session;

/** The confirmation page for a verification link Better Auth built. */
export function verifyAccountUrl(endpointUrl: string): string {
  const from = new URL(endpointUrl);
  const to = new URL("/verify-account", AUTH_HOST);
  const token = from.searchParams.get("token");
  const callbackURL = from.searchParams.get("callbackURL");
  if (token) to.searchParams.set("token", token);
  if (callbackURL) to.searchParams.set("callbackURL", callbackURL);
  return to.toString();
}
