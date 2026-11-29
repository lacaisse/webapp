// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";

// The browser user's IP address, for the CitizenPay api's `PSU-IP-Address`
// header on payout bank-payment calls (services/citizenpay/api.ts): the
// open-banking provider wants the address of the person triggering the
// payment, and the api otherwise only sees this server's address.
//
// Read from `X-Forwarded-For` only: it is the one header both of our edges set
// themselves. Vercel overwrites it with the client's address (a value the
// client sent is not forwarded), and the container edge must replace it with
// the TCP peer's address (docs/container.md, "Client address"). `X-Real-IP` is
// not used: the container edge (Caddy) passes a client-sent one through.
//
// Unlike clientIp() (a rate-limit key, where anything goes), this value is
// sent on: it must be exactly one syntactically valid address, or nothing.
// Never log it, never store it.
export async function psuIpAddress(): Promise<string | undefined> {
  const h = await headers();
  return singleIpAddress(h.get("x-forwarded-for"));
}

// One IPv4 or IPv6 address from a header value, port and IPv6 zone stripped.
// undefined for anything else: empty, a list ("a, b"), a hostname, garbage.
export function singleIpAddress(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  let v = raw.trim();
  if (v.length === 0 || v.length > 64 || /[\s,]/.test(v)) return undefined;

  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(v);
  if (bracketed) {
    v = bracketed[1];
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(v)) {
    v = v.slice(0, v.lastIndexOf(":"));
  }

  const zone = v.indexOf("%");
  if (zone !== -1) v = v.slice(0, zone);

  return isIP(v) === 0 ? undefined : v;
}
