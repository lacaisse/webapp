// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { APIError } from "better-auth/api";
import { clearLimit, hasLiveWindow, hitLimit, markKey } from "./db-limiter";
import { recentAuthCookieName, verifyRecentAuthProof } from "./recent-auth";
import { requestIp } from "./request-ip";

// Rules the Better Auth hooks apply (services/auth/better-auth.ts). Kept here
// so the hook bodies stay short and the numbers sit in one place.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// Password sign-in. Every attempt is counted before the password is checked
// (so parallel guesses cannot slip past a check-then-count gap); a success
// clears the address+account counter and marks that pair as known.
// - address + account: 5 per 10 min. The guessing limit that always applies;
//   only someone sending from the account holder's own network can fill it,
//   and only for 10 minutes at a time.
// - address: 30 per 10 min, account: 50 per hour. Against one address trying
//   many accounts and many addresses trying one account. A pair that signed
//   in successfully in the last 30 days skips both, so a stranger filling
//   them never stops the holder signing in from a place they used before.
//   From a new place the holder waits at most an hour, or uses a passkey or
//   a password reset (a reset marks the address it came from as known).
export const SIGN_IN_LIMITS = {
  pair: { max: 5, windowMs: 10 * MIN },
  ip: { max: 30, windowMs: 10 * MIN },
  email: { max: 50, windowMs: HOUR },
  knownPairMs: 30 * DAY,
} as const;

// Mails sent on request (password reset, verification): 3 per account and
// 20 per address an hour. Over the account limit the answer is the normal
// one and no mail goes out, so the answer never tells whether an account
// exists; over the address limit it is a plain 429.
export const MAIL_LIMITS = {
  email: { max: 3, windowMs: HOUR },
  ip: { max: 20, windowMs: HOUR },
} as const;

// Password re-entry by a signed-in user (step-up, change-password,
// verify-password): 5 per 10 minutes per account, cleared on success.
export const STEP_UP_LIMIT = { max: 5, windowMs: 10 * MIN } as const;

export const RATE_LIMITED_CODE = "RATE_LIMITED";

export function rateLimited(): APIError {
  return new APIError("TOO_MANY_REQUESTS", {
    message: "Too many attempts. Try again later.",
    code: RATE_LIMITED_CODE,
  });
}

const norm = (email: unknown): string | null =>
  typeof email === "string" && email.trim() ? email.trim().toLowerCase() : null;

const keys = {
  pair: (email: string, ip: string) => `signin:pair:${email}|${ip}`,
  ip: (ip: string) => `signin:ip:${ip}`,
  email: (email: string) => `signin:email:${email}`,
  known: (email: string, ip: string) => `signin:known:${email}|${ip}`,
  mailEmail: (kind: string, email: string) => `mail:${kind}:email:${email}`,
  mailIp: (kind: string, ip: string) => `mail:${kind}:ip:${ip}`,
  stepUp: (userId: string) => `stepup:${userId}`,
};

/** Before a password sign-in: throws 429 when a limit is reached. */
export async function limitSignIn(emailRaw: unknown, headers: Headers | null | undefined): Promise<void> {
  const email = norm(emailRaw);
  if (!email) return; // the endpoint refuses it on its own
  const ip = requestIp(headers);
  if (ip) {
    if (await hitLimit(keys.pair(email, ip), SIGN_IN_LIMITS.pair.max, SIGN_IN_LIMITS.pair.windowMs)) {
      throw rateLimited();
    }
    if (await hasLiveWindow(keys.known(email, ip))) return;
    if (await hitLimit(keys.ip(ip), SIGN_IN_LIMITS.ip.max, SIGN_IN_LIMITS.ip.windowMs)) throw rateLimited();
  }
  if (await hitLimit(keys.email(email), SIGN_IN_LIMITS.email.max, SIGN_IN_LIMITS.email.windowMs)) {
    throw rateLimited();
  }
}

/** After a successful password sign-in (or a password reset from `headers`). */
export async function signInSucceeded(emailRaw: unknown, headers: Headers | null | undefined): Promise<void> {
  const email = norm(emailRaw);
  const ip = requestIp(headers);
  if (!email || !ip) return;
  await clearLimit(keys.pair(email, ip));
  await markKey(keys.known(email, ip), SIGN_IN_LIMITS.knownPairMs);
}

/**
 * Before a mail-sending request. "ok" = go on; "silent" = answer as if sent
 * and send nothing; throws 429 when the address is over its limit.
 */
export async function limitMailRequest(
  kind: "reset" | "verify",
  emailRaw: unknown,
  headers: Headers | null | undefined,
): Promise<"ok" | "silent"> {
  const email = norm(emailRaw);
  const ip = requestIp(headers);
  if (ip && (await hitLimit(keys.mailIp(kind, ip), MAIL_LIMITS.ip.max, MAIL_LIMITS.ip.windowMs))) {
    throw rateLimited();
  }
  if (email && (await hitLimit(keys.mailEmail(kind, email), MAIL_LIMITS.email.max, MAIL_LIMITS.email.windowMs))) {
    return "silent";
  }
  return "ok";
}

/** Counts one password re-entry by `userId`; true = over the limit. */
export async function stepUpPasswordLimited(userId: string): Promise<boolean> {
  return hitLimit(keys.stepUp(userId), STEP_UP_LIMIT.max, STEP_UP_LIMIT.windowMs);
}

export async function stepUpPasswordSucceeded(userId: string): Promise<void> {
  await clearLimit(keys.stepUp(userId));
}

/** The value of cookie `name` in a Cookie header, or undefined. */
export function cookieFrom(headers: Headers | null | undefined, name: string): string | undefined {
  const raw = headers?.get("cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return undefined;
}

/**
 * True when the request carries a valid recent-auth proof for this session
 * on this host (the same check as services/auth/step-up.ts hasRecentAuth,
 * from raw headers, for the Better Auth hooks).
 */
export function hasRecentAuthProof(args: {
  headers: Headers | null | undefined;
  secret: string;
  isProd: boolean;
  userId: string;
  sessionToken: string;
}): boolean {
  const value = cookieFrom(args.headers, recentAuthCookieName(args.isProd));
  return (
    verifyRecentAuthProof(value, {
      secret: args.secret,
      userId: args.userId,
      sessionToken: args.sessionToken,
      host: args.headers?.get("host") ?? "",
    }) !== null
  );
}

/**
 * Whether a WebAuthn assertion (the JSON the browser posts) has the user
 * verification flag (bit 2 of the authenticator data flags). Only meaningful
 * once the assertion's signature has been checked, which covers those bytes.
 */
export function assertionHasUserVerification(body: unknown): boolean {
  const data = (body as { response?: { response?: { authenticatorData?: unknown } } } | null)?.response
    ?.response?.authenticatorData;
  if (typeof data !== "string") return false;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(data, "base64url");
  } catch {
    return false;
  }
  if (bytes.length < 37) return false;
  return (bytes[32] & 0x04) !== 0;
}

// Login passkey management: these change how the account can be entered.
export const PASSKEY_MANAGEMENT_PATHS = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
]);

export const STEP_UP_REQUIRED_CODE = "STEP_UP_REQUIRED";
export const EMAIL_NOT_VERIFIED_CODE = "EMAIL_NOT_VERIFIED";
