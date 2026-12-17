// SPDX-License-Identifier: AGPL-3.0-or-later
import { toRoutableFundHost } from "@/services/fund/host";
import { signingHost } from "./signing";

// The origin of the host that serves a request, as the browser shows it on
// that host (and as WebAuthn records it in a credential's clientDataJSON).
// Computed from what proxy.ts classified (`x-host-type`, `x-fund-domain`,
// both stripped from client requests) and from configuration, never from the
// Origin header, a credential or `x-forwarded-host`. The Host header only
// narrows: when it does not name the host the classification stands for (a
// reserved infra name such as `www.`, which proxy.ts files under the apex),
// there is no serving origin.
//
// No headers object; the environment is read only for the signing host's name
// (signingHost). The passkey ceremony check
// (services/auth/better-auth.ts) and its trusted origins use it.

export type ServingRequest = {
  /** `x-host-type` as set by proxy.ts. */
  hostType: string | null | undefined;
  /** `x-fund-domain` as set by proxy.ts (the stored `Fund.domain`). */
  fundDomain: string | null | undefined;
  /** The request's Host header. */
  host: string | null | undefined;
};

export type ServingEnv = {
  /** APP_DOMAIN. */
  appDomain: string;
  /** NODE_ENV === "production": https on the default port. */
  isProd: boolean;
  /** PORT outside production (default 3000). */
  port: string;
};

/** Host header -> lower-case name without port or trailing dot. */
function hostName(host: string | null | undefined): string {
  const raw = (host ?? "").trim().toLowerCase();
  if (raw.startsWith("[")) return raw;
  const name = raw.split(":")[0] ?? "";
  return name.endsWith(".") ? name.slice(0, -1) : name;
}

function originOf(name: string, env: ServingEnv): string {
  return env.isProd ? `https://${name}` : `http://${name}:${env.port}`;
}

/** The exact origin of the serving host, or null when there is none. */
export function servingOrigin(req: ServingRequest, env: ServingEnv): string | null {
  const appDomain = env.appDomain.trim().toLowerCase();
  if (!appDomain) return null;
  let name: string | null;
  switch (req.hostType) {
    case "auth":
      name = `auth.${appDomain}`;
      break;
    case "apex":
      name = appDomain;
      break;
    case "fund": {
      const domain = req.fundDomain?.trim().toLowerCase();
      name = domain ? toRoutableFundHost(domain, appDomain) : null;
      break;
    }
    case "sign":
      name = signingHost();
      break;
    default:
      name = null;
  }
  if (!name || hostName(req.host) !== name) return null;
  return originOf(name, env);
}

/** The proxy-set fields of a request's headers. */
export function servingRequestFrom(headers: Headers | null | undefined): ServingRequest {
  return {
    hostType: headers?.get("x-host-type"),
    fundDomain: headers?.get("x-fund-domain"),
    host: headers?.get("host"),
  };
}
