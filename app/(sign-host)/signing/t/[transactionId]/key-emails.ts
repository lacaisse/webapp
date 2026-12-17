// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { prisma } from "@/services/db/prisma";
import { passkeySignerRowMismatch } from "@/services/safe/passkey-signers";

import type { KeyEmails } from "./model";

/**
 * The fund's signing keys whose stored address is the one derived from the
 * key itself (passkeySignerRowMismatch), each with its member's email. Only
 * keys of members still in the fund; replaced keys included (they may still
 * own a Safe, and are marked as such). An email is the member's own account
 * address, never a name someone typed.
 */
export async function keyEmailsFor(fundId: string, chainId: number): Promise<KeyEmails> {
  const rows = await prisma.fundPasskeySigner.findMany({
    where: { fundId, user: { memberships: { some: { fundId } } } },
    select: {
      address: true,
      publicKeyX: true,
      publicKeyY: true,
      verifiers: true,
      replacedAt: true,
      user: { select: { email: true } },
    },
  });
  const out: KeyEmails = {};
  for (const r of rows) {
    if (!r.user.email) continue;
    if (passkeySignerRowMismatch({ ...r, address: r.address as `0x${string}` } as never, chainId) !== null) continue;
    out[r.address.toLowerCase()] = { email: r.user.email, replaced: r.replacedAt !== null };
  }
  return out;
}
