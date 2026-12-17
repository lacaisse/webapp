// SPDX-License-Identifier: AGPL-3.0-or-later

// The WebAuthn relying-party id of a Safe signing passkey. In production it
// is the apex (`lacaisse.eu`), like the login passkey plugin, so a credential
// registered on `acme.lacaisse.eu` is valid on every host of the fund. In dev
// the apex is `localhost`, which browsers refuse as an RP id for a
// `<sub>.localhost` origin ("The RP ID is invalid for this domain"), so the
// request host itself is used there — a signing passkey is per fund anyway,
// and the Safe pages live on the fund host. Pure: the server action and the
// page that hands the id to the browser both call it.
export function signingPasskeyRpId(appDomain: string, requestHost: string): string {
  if (appDomain !== "localhost") return appDomain;
  const host = requestHost.split(":")[0] ?? "";
  return host || "localhost";
}

/**
 * The rpID a stored signing key is verified against: the one recorded at
 * registration, else (rows from before it was recorded, `rpId` null) what
 * `signingPasskeyRpId` gave then, which is APP_DOMAIN in production.
 */
export function passkeyRowRpId(rowRpId: string | null, appDomain: string, requestHost: string): string {
  return rowRpId ?? signingPasskeyRpId(appDomain, requestHost);
}

/**
 * Whether `rpId` may be recorded for a new signing key: the apex or a host
 * below it (a signing host), and in dev any `*.localhost`.
 */
export function isAllowedSigningRpId(rpId: string, appDomain: string): boolean {
  const id = rpId.toLowerCase();
  if (!id || id !== rpId || id.includes(":") || id.includes("/")) return false;
  if (id === appDomain || id.endsWith(`.${appDomain}`)) return true;
  return appDomain === "localhost" && id.endsWith(".localhost");
}

// ---------------------------------------------------------------------------
// The signing host (services/host/signing.ts). While SIGNING_HOST is set, new
// keys are registered for it and the app accepts signatures only there: old
// keys too, whose rpID (the apex) is valid on that subdomain. This is the
// app's rule; the browser enforces it only for keys registered for the
// signing host (see services/host/signing.ts). Without it, everything
// stays on the fund hosts, and a key recorded for a signing host cannot be
// used anywhere until the host is back: it gets a clear refusal.
// ---------------------------------------------------------------------------

/** The rpID a newly registered signing key gets. */
export function newSigningKeyRpId(a: {
  appDomain: string;
  /** The fund's routable host (dev: `<sub>.localhost`). */
  fundHost: string;
  signingHost: string | null;
}): string {
  return a.signingHost ?? signingPasskeyRpId(a.appDomain, a.fundHost);
}

/** True when a credential scoped to `rpId` can be used on `host` (the host itself or below it). */
export function rpIdCoversHost(rpId: string, host: string): boolean {
  const id = rpId.toLowerCase();
  const h = host.toLowerCase();
  return !!id && (h === id || h.endsWith(`.${id}`));
}

/**
 * Whether a stored key may sign or be used at the place the caller serves.
 *  - "ok"
 *  - "signing_moved": the signing host is on and the caller is not it
 *  - "elsewhere": the key's rpID does not fit the place (a key of the
 *    signing host while it is off, or a key the signing host cannot use)
 */
export type SigningKeyPlace = "ok" | "signing_moved" | "elsewhere";

export function signingKeyPlace(a: {
  rowRpId: string | null;
  appDomain: string;
  fundHost: string;
  signingHost: string | null;
  /** The caller serves the signing host (its expected origin is the signing origin). */
  onSigningHost: boolean;
}): SigningKeyPlace {
  const rpId = passkeyRowRpId(a.rowRpId, a.appDomain, a.fundHost);
  if (a.signingHost) {
    if (!a.onSigningHost) return "signing_moved";
    return rpIdCoversHost(rpId, a.signingHost) ? "ok" : "elsewhere";
  }
  if (a.onSigningHost) return "elsewhere";
  return rpId === signingPasskeyRpId(a.appDomain, a.fundHost) ? "ok" : "elsewhere";
}
