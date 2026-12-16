// SPDX-License-Identifier: AGPL-3.0-or-later

// The client address for the attempt limits, from headers only the edge can
// have set:
// - Vercel overwrites X-Forwarded-For with the client's address and does not
//   pass on one the client sent; X-Real-IP is documented as identical to it
//   (vercel.com/docs/headers/request-headers).
// - The container edge (Caddy without trusted_proxies, docs/container.md
//   "Client address") replaces X-Forwarded-For with the TCP peer, but passes
//   a client-sent X-Real-IP through unchanged.
// So the LAST X-Forwarded-For entry is the one the nearest edge wrote on both
// platforms (on both it is the only entry); X-Real-IP is read only on Vercel
// and only when X-Forwarded-For is absent. Nothing usable = null: the caller
// then skips the per-address limits and keeps the per-account ones, rather
// than putting every such request in one shared bucket.

export function requestIp(h: Headers | null | undefined): string | null {
  if (!h) return null;
  const forwarded = h.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last.length <= 64) return last.toLowerCase();
  }
  if (process.env.VERCEL) {
    const real = h.get("x-real-ip")?.trim();
    if (real && real.length <= 64 && !real.includes(",")) return real.toLowerCase();
  }
  return null;
}
