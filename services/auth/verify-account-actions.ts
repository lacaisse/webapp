// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { auth } from "./better-auth";
import { resolveReturnTo } from "./redirects";

// The button of the auth host's /verify-account page (plan lc2, auth-pages):
// a POST, so a mail scanner that opens the link verifies nothing. This is
// the one door that verifies an email from a link: a browser GET of
// /api/auth/verify-email is sent to the page (better-auth.ts, once
// VERIFY_ACCOUNT_PAGE is on). Called without `request`, which is how the
// hook tells it apart from that GET. No session is needed: the token alone
// says which account, as in the mail.

export type VerifyAccountResult = { ok: true; redirectTo: string } | { error: string };

export async function verifyAccountAction(input: {
  token: string;
  callbackURL?: string | null;
}): Promise<VerifyAccountResult> {
  const t = await getTranslations("auth.security.errors");
  const token = typeof input?.token === "string" ? input.token.trim() : "";
  if (!token || token.length > 4096) return { error: t("verifyInvalid") };
  try {
    // No callbackURL here: with one the endpoint answers by redirect.
    await auth.api.verifyEmail({ query: { token } });
  } catch {
    return { error: t("verifyInvalid") };
  }
  // Same allow-list as every post-login target (apex or a fund's domain).
  const callback = typeof input?.callbackURL === "string" ? input.callbackURL : null;
  return { ok: true, redirectTo: await resolveReturnTo(callback) };
}
