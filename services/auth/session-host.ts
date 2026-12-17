// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { prisma } from "@/services/db/prisma";

// A session belongs to the host its cookie was issued on (`Session.host`,
// the full Host header, port included, lower case). Cookies are host-only,
// so a browser never sends one host's cookie to another: a session showing
// up on a different host was carried there by hand.
//
// Rows from before the column have host null. They are adopted by the first
// host that presents them, with a conditional write (`host IS NULL`), so a
// legacy cookie can be adopted once: two hosts racing for it get one winner
// and the loser is refused.

export function normalHost(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

/** True when the session may be used on `requestHost`; adopts a legacy row. */
export async function sessionHostAllowed(
  session: { id: string; host?: string | null },
  requestHostRaw: string | null | undefined,
): Promise<boolean> {
  const requestHost = normalHost(requestHostRaw);
  const own = session.host ? normalHost(session.host) : null;
  if (own) return own === requestHost;
  if (!requestHost) return true;
  const { count } = await prisma.session.updateMany({
    where: { id: session.id, host: null },
    data: { host: requestHost },
  });
  if (count === 1) return true;
  const row = await prisma.session.findUnique({ where: { id: session.id }, select: { host: true } });
  return !!row && normalHost(row.host) === requestHost;
}
