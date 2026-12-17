// SPDX-License-Identifier: AGPL-3.0-or-later

// Web links that people type into the app (fund website, signup return pages,
// logos, legal pages, merchant websites…) are rendered as links, used as image
// sources, put in emails and navigated to. Only absolute http(s) URLs are
// accepted for any of these. Pure module: safe to import from client
// components, server code and zod schemas alike.

import { z } from "zod";

// Any C0 control character, DEL or C1 control character. Browsers silently
// drop some of these while parsing, so a URL that contains one is refused
// outright rather than guessed at.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

// Must literally start with the scheme and two slashes. `new URL` would also
// accept `http:example.com` or `https:/example.com`; those are refused.
const HTTP_PREFIX = /^https?:\/\//i;

/**
 * Returns the normalised form of `value` when it is an absolute http: or
 * https: URL with a host and without embedded credentials, otherwise `null`.
 * Surrounding whitespace is ignored; control characters anywhere else make
 * the value invalid. Anything that is not a string returns `null`.
 */
export function parseHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  if (!HTTP_PREFIX.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;
  return url.href;
}

/** True when {@link parseHttpUrl} accepts `value`. */
export function isHttpUrl(value: unknown): boolean {
  return parseHttpUrl(value) !== null;
}

/**
 * The trimmed value as given when {@link parseHttpUrl} accepts it, otherwise
 * `null`. For storing values received from elsewhere without reformatting
 * them.
 */
export function httpUrlOrNull(value: unknown): string | null {
  return isHttpUrl(value) ? (value as string).trim() : null;
}

/**
 * A place the browser may be sent to: an in-app path (`/x`, not `//x` or
 * `/\x`) is returned as is, anything else must pass {@link parseHttpUrl}.
 * Returns `null` when neither applies.
 */
export function parseNavigationTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.startsWith("/\\") &&
    !CONTROL_CHARS.test(value)
  ) {
    return value;
  }
  return parseHttpUrl(value);
}

/** Error key (messages/*.json) used by the schemas below. */
export const HTTP_URL_INVALID = "settings.errors.urlInvalid";

/**
 * A required http(s) URL. The stored value is the trimmed input as typed;
 * readers still pass it through {@link parseHttpUrl} before using it.
 * `error` is the i18n key reported for an invalid value.
 */
export function httpUrlSchema(error: string = HTTP_URL_INVALID) {
  return z.string().trim().refine(isHttpUrl, { error });
}

/**
 * An optional http(s) URL setting: an http(s) URL, the empty string (cleared
 * field), `null` or absent.
 */
export function optionalHttpUrlSchema(error: string = HTTP_URL_INVALID) {
  return z.union([z.literal(""), httpUrlSchema(error)]).nullable().optional();
}
