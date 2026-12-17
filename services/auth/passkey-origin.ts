// SPDX-License-Identifier: AGPL-3.0-or-later
import { PASSKEY_ERROR_CODES } from "@better-auth/passkey";
import { APIError } from "better-auth/api";
import { servingOrigin, servingRequestFrom, type ServingEnv } from "@/services/host/serving-origin";

// Login passkey ceremonies (the @better-auth/passkey plugin) are accepted only
// with exactly the origin of the host that serves them. Without an `origin`
// option the plugin takes the auth host's origin on every host, plus the
// credential's own when trustedOrigins names it exactly; better-auth.ts lists
// the serving origin there and refuses anything else in hooks.before.

/** The two endpoints that verify a credential, with the error the plugin gives for each. */
export const PASSKEY_CEREMONY_ERRORS = {
  "/passkey/verify-authentication": PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
  "/passkey/verify-registration": PASSKEY_ERROR_CODES.FAILED_TO_VERIFY_REGISTRATION,
} as const;

type CeremonyPath = keyof typeof PASSKEY_CEREMONY_ERRORS;

function isCeremonyPath(path: string): path is CeremonyPath {
  return Object.prototype.hasOwnProperty.call(PASSKEY_CEREMONY_ERRORS, path);
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The origin a WebAuthn credential (the JSON the browser posts to a ceremony
 * endpoint) reports in its clientDataJSON, or null when the body is malformed.
 * Read before the signature is checked: only compare it with an origin the
 * server expects.
 */
export function credentialOrigin(body: unknown): string | null {
  const data = (body as { response?: { response?: { clientDataJSON?: unknown } } } | null)?.response
    ?.response?.clientDataJSON;
  if (typeof data !== "string" || !BASE64URL.test(data)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64url")));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const origin = (parsed as { origin?: unknown }).origin;
  return typeof origin === "string" && origin ? origin : null;
}

/** The serving host's origin for a request's headers (see services/host/serving-origin.ts). */
export function servingOriginOf(headers: Headers | null | undefined, env: ServingEnv): string | null {
  return headers ? servingOrigin(servingRequestFrom(headers), env) : null;
}

/**
 * For a ceremony endpoint: the error to answer with unless the credential's
 * origin is exactly the serving host's. Null for other paths and for a
 * credential that passes.
 */
export function passkeyCeremonyRefusal(
  path: string,
  headers: Headers | null | undefined,
  body: unknown,
  env: ServingEnv,
): APIError | null {
  if (!isCeremonyPath(path)) return null;
  const expected = servingOriginOf(headers, env);
  if (expected && credentialOrigin(body) === expected) return null;
  return APIError.from("BAD_REQUEST", PASSKEY_CEREMONY_ERRORS[path]);
}
