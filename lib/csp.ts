// SPDX-License-Identifier: AGPL-3.0-or-later
// Content-Security-Policy for every page, built per request by proxy.ts.
//
// Scripts: a fresh nonce per request plus 'strict-dynamic'. Next reads the
// nonce from the request's Content-Security-Policy header and puts it on every
// script it renders; scripts those load are trusted through 'strict-dynamic'.
// 'self' only matters to browsers without 'strict-dynamic' (they ignore the
// nonce-less rest). This needs a request-bound root layout (app/layout.tsx):
// a prerendered shell cannot carry a per-request nonce.
//
// Deliberately absent: img-src, connect-src, style-src, font-src, form-action.
// Fund logos come from anywhere, map tiles from OpenStreetMap, the browser
// relays CoW orders, React and the email previews use inline styles, OAuth
// consent and payment forms post to other origins. None of those limits would
// stop a script, which is what this policy is for.

export type CspProfile = "app" | "signing";

export type CspOptions = {
  nonce: string;
  /** "signing" (stage 4, the signing host) is never framed by anyone. */
  profile: CspProfile;
  /** `next dev` evaluates code (React refresh, source maps). */
  dev: boolean;
  /**
   * Who may frame the page, as CSP sources. Ignored for "signing".
   * Callers pass pre-validated host-sources (services/embed/schema.ts).
   */
  frameAncestors: readonly string[];
};

/** 128 random bits, base64. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/** The script part: the same in the request header (Next reads the nonce
 *  there) and in the response, enforced or report-only. */
export function scriptPolicy({ nonce, dev }: Pick<CspOptions, "nonce" | "dev">): string {
  const script = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"];
  if (dev) script.push("'unsafe-eval'");
  return [`script-src ${script.join(" ")}`, "object-src 'none'", "base-uri 'self'"].join("; ");
}

/** frame-ancestors is ignored in a report-only policy, so it always goes in
 *  the enforced header. */
export function framePolicy({ profile, frameAncestors }: Pick<CspOptions, "profile" | "frameAncestors">): string {
  const sources = profile === "signing" ? ["'none'"] : frameAncestors.length ? frameAncestors : ["'none'"];
  return `frame-ancestors ${sources.join(" ")}`;
}

export const CSP_RESPONSE_HEADERS = [
  "Content-Security-Policy",
  "Content-Security-Policy-Report-Only",
  "X-Frame-Options",
] as const;

export type CspHeaders = {
  /** Value for the request's Content-Security-Policy header (nonce source). */
  request: string;
  /** Response headers to set; the other CSP_RESPONSE_HEADERS must be removed. */
  response: Partial<Record<(typeof CSP_RESPONSE_HEADERS)[number], string>>;
};

/**
 * Headers for one request. `reportOnly` (CSP_REPORT_ONLY=1) moves the script
 * policy to the report-only header: a way back without a rebuild if the
 * enforced policy blocks something in production. Framing stays enforced.
 *
 * Next copies every header the proxy sets on the response into the request it
 * renders, and takes the nonce from an enforced Content-Security-Policy before
 * a report-only one. So in report-only mode an enforced header without the
 * nonce would hide it and every script would be reported. Hence: framing by
 * X-Frame-Options where that can say it ('self' / 'none'); only an embed
 * allowlist keeps an enforced frame-ancestors, and on those pages scripts are
 * reported (never blocked).
 */
export function cspHeaders(options: CspOptions & { reportOnly: boolean }): CspHeaders {
  const script = scriptPolicy(options);
  const frame = framePolicy(options);
  const request = `${script}; ${frame}`;
  if (!options.reportOnly) return { request, response: { "Content-Security-Policy": request } };
  const xfo =
    frame === "frame-ancestors 'self'" ? "SAMEORIGIN" : frame === "frame-ancestors 'none'" ? "DENY" : null;
  return {
    request,
    response: xfo
      ? { "Content-Security-Policy-Report-Only": script, "X-Frame-Options": xfo }
      : { "Content-Security-Policy": frame, "Content-Security-Policy-Report-Only": script },
  };
}

/** Read at request time, so a restart with the variable is enough. */
export function cspReportOnly(env: Record<string, string | undefined> = process.env): boolean {
  return env.CSP_REPORT_ONLY === "1" || env.CSP_REPORT_ONLY === "true";
}

// HSTS only in production builds (a dev server on http://localhost must not
// pin anything). Two years, without includeSubDomains or preload: custom
// fund domains and other names under them are not ours to decide.
export function securityHeaders(nodeEnv: string | undefined): { key: string; value: string }[] {
  return [
    ...(nodeEnv === "production"
      ? [{ key: "Strict-Transport-Security", value: "max-age=63072000" }]
      : []),
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value:
        "camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
    },
  ];
}
