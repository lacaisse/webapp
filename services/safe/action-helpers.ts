// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import type { getTranslations } from "next-intl/server";
import { refresh, revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { stepUpRequired } from "@/services/auth/step-up";
import { getFundUrl, toRoutableFundHost } from "@/services/fund/host";

import type { ActionError, ProposeActionResult } from "./action-types";
import { signingPasskeyRpId } from "./passkey-rp";
import { actingOwnerKind, type ProposeResult } from "./proposals";
import { isSafeError } from "./types";

// Helpers shared by the Safe server actions (admin-actions.ts) and the
// token-conversion ones (services/convert/admin-actions.ts). Kept out of the
// "use server" files, which may only export async functions — and whose
// exports would otherwise become callable server references.

export type T = Awaited<ReturnType<typeof getTranslations>>;

// SafeError code → `fund.safes.errors.<code>`; anything else is logged and
// reported as `unknown`.
export function errorFor(t: T, e: unknown, context: string): string {
  if (isSafeError(e)) {
    if (
      e.code !== "not_owner" &&
      e.code !== "withdraw_signed" &&
      e.code !== "already_signed" &&
      e.code !== "threshold" &&
      e.code !== "queue_full" &&
      e.code !== "holds_value" &&
      e.code !== "passkey_missing" &&
      e.code !== "passkey_exists" &&
      e.code !== "rules_spare_owner" &&
      e.code !== "rules_one_person"
    ) {
      console.warn(`[safe] ${context}:`, e.code, e.message);
    }
    return t(`fund.safes.errors.${e.code}` as never);
  }
  console.error(`[safe] ${context} failed`, e);
  return t("fund.safes.errors.unknown" as never);
}

// Step-up: actions that move the Safe's money or change who controls it (or
// who may) need more than a session cookie — the acting user must have
// re-entered their password or asserted a login passkey within the last 10
// minutes (services/auth/step-up.ts). Checked after the role and input
// checks, before anything is written; the dialogs understand the code.
export async function requireStepUp(t: T): Promise<ActionError | null> {
  return stepUpRequired(t);
}

// A passkey owner's proposal is stored unsigned: it moves nothing until other
// owners sign it with their own keys, can be withdrawn by the proposer or a
// fund OWNER, counts against the per-proposer cap and is announced to the
// owners by mail. So only legacy server-key proposers (whose proposal is
// signed by the server on the spot) are asked to re-authenticate here. Owner
// changes ask every proposer (requireStepUp).
export async function requireProposerStepUp(
  t: T,
  a: { fundId: string; safeId: string; userId: string },
): Promise<ActionError | null> {
  if ((await actingOwnerKind(a)) === "PASSKEY") return null;
  return requireStepUp(t);
}

export function proposed(res: ProposeResult, t?: T): ProposeActionResult {
  return {
    ok: true,
    transactionId: res.transactionId,
    safeTxHash: res.safeTxHash,
    executed: res.executed,
    txHash: res.txHash,
    awaitingSignature: res.awaitingSignature,
    ...(res.pair ? { pair: res.pair } : {}),
    ...(res.pairFailures
      ? {
          pairFailures: res.pairFailures.map((f) => ({
            safeId: f.safeId,
            chainId: f.chainId,
            transactionId: f.transactionId,
            error: t ? t(`fund.safes.errors.${f.code}` as never) : f.code,
          })),
        }
      : {}),
  };
}

export function revalidateSafe(safeId?: string, pair?: { safeId: string }[]) {
  revalidatePath("/accounts");
  if (safeId) revalidatePath(`/accounts/safes/${safeId}`);
  // The other sides of a pair show the change too.
  for (const side of pair ?? []) {
    if (side.safeId !== safeId) revalidatePath(`/accounts/safes/${side.safeId}`);
  }
  refresh();
}

function appDomain(): string {
  return process.env.APP_DOMAIN ?? "localhost";
}

/**
 * The origin a WebAuthn ceremony on this fund's pages must name: the fund's
 * own URL, built from `Fund.domain` (which the proxy matched against the
 * request host before the action ran), never from the request's Origin
 * header. Production: https://<domain> (custom domains as stored). Dev:
 * http://<sub>.localhost with the port the request came in on when the
 * request host is that same fund host, else PORT (getFundUrl).
 */
export async function fundExpectedOrigin(fundDomain: string): Promise<string> {
  const url = getFundUrl(fundDomain);
  if (process.env.NODE_ENV === "production") return url;
  const host = (await headers()).get("host") ?? "";
  const routable = toRoutableFundHost(fundDomain, appDomain());
  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(host);
  if (m && m[1].toLowerCase() === routable.toLowerCase()) {
    return `http://${routable}${m[2] ? `:${m[2]}` : ""}`;
  }
  return url;
}

/** rpID for a new signing key registered on this fund's pages. */
export function fundSigningRpId(fundDomain: string): string {
  return signingPasskeyRpId(appDomain(), toRoutableFundHost(fundDomain, appDomain()));
}
