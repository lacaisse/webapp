// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { isAPIError } from "better-auth/api";
import { headers } from "next/headers";
import { getLocale, getTranslations } from "next-intl/server";

import { AttemptLimiter } from "@/services/auth/attempt-limiter";
import { clientIp } from "@/services/http/client-ip";
import { RATE_LIMITED_CODE } from "@/services/auth/auth-guards";
import { auth } from "@/services/auth/better-auth";
import { MIN_PASSWORD_LENGTH, newPasswordLongEnough } from "@/services/auth/password-policy";
import { getCurrentMember } from "@/services/auth/dal";
import { scheduleMemberCardHolderSync } from "@/services/card/holder-sync";
import { prisma } from "@/services/db/prisma";
import { dispatchMemberWelcomeSafe } from "@/services/email/member-welcome";
import { consumeVerificationToken } from "@/services/email/verification";
import { requireCurrentFund } from "@/services/fund/server";
import { getFundUrl } from "@/services/fund/host";
import { sameOriginPath } from "@/services/http/same-origin-path";

import {
  memberEmailExists,
  removeMemberLogin,
  resendMemberVerification,
  signUpMember,
} from "./auth";
import {
  MemberForgotSchema,
  MemberLoginSchema,
  MemberResetSchema,
  MemberSignupInputSchema,
  type MemberForgotInput,
  type MemberLoginInput,
  type MemberResetInput,
} from "./auth-schema";
import type { SignupMemberResult } from "./actions";

// Server actions behind the member pages (app/(fund-member), reached as
// /login, /signup, /forgot, /reset, /account on an opted-in fund host). All
// of them run on the fund host: the session cookie Better Auth writes is
// that host's own (nextCookies on the action response), exactly like the
// staff flow after /auth/exchange. The logic lives in services/member/auth.ts.
//
// Rate limits: server actions bypass Better Auth's endpoint limiter, so the
// public ones carry a per-IP AttemptLimiter (in-memory, per instance —
// best-effort, same as the step-up password check).
//
// Navigation: the actions answer `redirectTo` and the forms do a FULL
// navigation (`window.location.assign`), never `redirect()`. A server-action
// redirect is rendered inside the action response and skips proxy.ts, so
// `/account` would resolve to the apex account route instead of the member
// page the proxy rewrites it to (see MEMBER_PAGE_SEGMENTS in proxy.ts).

export type MemberAuthResult =
  | { error: string }
  | { ok: true; message?: string; redirectTo?: string };

// 5 sign-ups per IP per hour; 10 failed logins per IP per 10 minutes; 5
// reset / verification emails per IP per hour; 30 email look-ups per IP per
// 10 minutes (the sign-up form's link-mode check).
const signupLimiter = new AttemptLimiter(5, 60 * 60_000);
const loginLimiter = new AttemptLimiter(10, 10 * 60_000);
const forgotLimiter = new AttemptLimiter(5, 60 * 60_000);
const emailCheckLimiter = new AttemptLimiter(30, 10 * 60_000);

// Only a path on this fund's own origin comes back from `return_to`
// (services/http/same-origin-path.ts); anything else lands on the account.
function safeReturnPath(raw: string | null | undefined, fundDomain: string): string {
  return sameOriginPath(raw, getFundUrl(fundDomain), "/account");
}

export async function signUpMemberAction(input: unknown): Promise<SignupMemberResult> {
  const t = await getTranslations();
  const fund = await requireCurrentFund();
  if (!fund.memberLoginEnabled) return { error: t("memberLogin.errors.disabled") };

  const parsed = MemberSignupInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path[issue.path.length - 1];
    return {
      error: t(issue.message as never, { min: MIN_PASSWORD_LENGTH } as never),
      field:
        field === "firstName" || field === "lastName" || field === "email"
          ? field
          : undefined,
    };
  }

  if (!newPasswordLongEnough(parsed.data.password)) {
    return { error: t("auth.errors.passwordMin" as never, { min: MIN_PASSWORD_LENGTH } as never) };
  }

  const ip = await clientIp();
  if (!signupLimiter.allowed(ip)) return { error: t("memberLogin.errors.tooMany") };
  signupLimiter.fail(ip);

  const result = await signUpMember(
    fund,
    { ...parsed.data, locale: await getLocale() },
    (key, values) => t(key as never, values as never),
  );
  if (!result.ok) {
    switch (result.error) {
      case "invalid":
        return result.field
          ? { error: result.message ?? t("memberLogin.errors.generic"), field: result.field }
          : { error: result.message ?? t("memberLogin.errors.generic") };
      case "account_exists":
        return { error: t("memberLogin.errors.accountExists"), field: "email" };
      case "membership_has_login":
        return { error: t("memberLogin.errors.membershipHasLogin"), field: "email" };
      case "disabled":
        return { error: t("memberLogin.errors.disabled") };
      default:
        return { error: t("memberLogin.errors.generic") };
    }
  }
  return { ok: true, redirectTo: "/login?notice=check_email" };
}

export async function memberLoginAction(
  input: MemberLoginInput,
  returnTo?: string | null,
): Promise<MemberAuthResult> {
  const t = await getTranslations("memberLogin");
  const fund = await requireCurrentFund();
  if (!fund.memberLoginEnabled) return { error: t("errors.disabled") };

  const parsed = MemberLoginSchema.safeParse(input);
  if (!parsed.success) return { error: t("errors.invalidCredentials") };

  const key = `${await clientIp()}:${parsed.data.email.toLowerCase()}`;
  if (!loginLimiter.allowed(key)) return { error: t("errors.tooMany") };

  try {
    // nextCookies() writes this host's session cookie on the action response.
    await auth.api.signInEmail({
      body: { email: parsed.data.email, password: parsed.data.password },
      headers: await headers(),
    });
  } catch (e) {
    if (!isAPIError(e)) throw e;
    loginLimiter.fail(key);
    // The shared attempt limits (services/auth/auth-guards.ts).
    if (isRateLimited(e)) return { error: t("errors.tooMany") };
    return { error: t("errors.invalidCredentials") };
  }
  loginLimiter.reset(key);
  return { ok: true, redirectTo: safeReturnPath(returnTo, fund.domain) };
}

export async function memberForgotPasswordAction(
  input: MemberForgotInput,
): Promise<MemberAuthResult> {
  const t = await getTranslations("memberLogin");
  const fund = await requireCurrentFund();
  if (!fund.memberLoginEnabled) return { error: t("errors.disabled") };

  const parsed = MemberForgotSchema.safeParse(input);
  if (!parsed.success) return { error: t("errors.emailInvalid") };

  const ip = await clientIp();
  if (!forgotLimiter.allowed(ip)) return { error: t("errors.tooMany") };
  forgotLimiter.fail(ip);

  try {
    // The link comes back to THIS fund host's /reset (a member page), not
    // the staff reset page on the auth host.
    await auth.api.requestPasswordReset({
      body: {
        email: parsed.data.email,
        redirectTo: `${getFundUrl(fund.domain)}/reset`,
      },
      headers: await headers(),
    });
  } catch (e) {
    // Same answer whether or not the address exists; log for ops.
    if (!isAPIError(e)) throw e;
    if (isRateLimited(e)) return { error: t("errors.tooMany") };
    console.error("[member-login] requestPasswordReset error:", e.body);
  }
  return { ok: true, message: t("forgot.checkEmail") };
}

export async function memberResetPasswordAction(
  input: MemberResetInput,
  token: string,
): Promise<MemberAuthResult> {
  const t = await getTranslations();
  const fund = await requireCurrentFund();
  if (!fund.memberLoginEnabled) return { error: t("memberLogin.errors.disabled") };

  const parsed = MemberResetSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: t(issue.message as never, { min: MIN_PASSWORD_LENGTH } as never) };
  }
  if (!token) return { error: t("memberLogin.errors.resetExpired") };
  if (!newPasswordLongEnough(parsed.data.password)) {
    return { error: t("auth.errors.passwordMin" as never, { min: MIN_PASSWORD_LENGTH } as never) };
  }

  try {
    await auth.api.resetPassword({
      body: { newPassword: parsed.data.password, token },
      headers: await headers(),
    });
  } catch (e) {
    if (isAPIError(e)) return { error: t("memberLogin.errors.resetExpired") };
    throw e;
  }
  // The reset revoked every session (revokeSessionsOnPasswordReset) — sign
  // in again with the new password.
  return { ok: true, redirectTo: "/login?notice=password_reset" };
}

/**
 * Whether the address belongs to a member of this fund already — the member
 * sign-up form drops the application questions then (link mode, finding
 * that an existing member was asked a full application it never needed).
 */
export async function memberEmailStatusAction(input: {
  email: string;
}): Promise<{ existing: boolean }> {
  const fund = await requireCurrentFund();
  if (!fund.memberLoginEnabled) return { existing: false };
  const parsed = MemberForgotSchema.safeParse(input);
  if (!parsed.success) return { existing: false };
  const ip = await clientIp();
  if (!emailCheckLimiter.allowed(ip)) return { existing: false };
  emailCheckLimiter.fail(ip);
  return { existing: await memberEmailExists(fund.id, parsed.data.email) };
}

/**
 * The POST that consumes a member-login verification token: the signed-in
 * user must be the one the token was minted for (services/email/
 * verification.ts refuses otherwise). Links the member, attaches their cards
 * and, for a NEW member (not a link), sends the applicant welcome.
 */
export async function confirmMemberVerificationAction(token: string): Promise<MemberAuthResult> {
  const t = await getTranslations();
  const { user, fund } = await getCurrentMember();
  if (!user) return { error: t("memberLogin.errors.sessionExpired") };
  if (typeof token !== "string" || !token) return { error: t("memberLogin.errors.generic") };

  const result = await consumeVerificationToken(token, { sessionUserId: user.id });
  if ("error" in result) {
    // Refresh-safe: a token already consumed just goes on to the account.
    if (result.error === "consumed") return { ok: true, redirectTo: "/account" };
    if (result.error === "login_required") return { error: t("memberLogin.errors.notYourLink") };
    if (result.error === "login_disabled") return { error: t("memberLogin.errors.disabled") };
    return { error: t("memberLogin.errors.linkInvalid") };
  }
  if (result.entity === "member") {
    // An existing member who merely created a login is not a new applicant.
    if (!result.wasLinked) await dispatchMemberWelcomeSafe(fund, result.memberId);
    if (result.linkedUserId) scheduleMemberCardHolderSync(result.memberId);
  }
  return { ok: true, redirectTo: "/account" };
}

/**
 * A fresh verification email. For a signed-in member whose login isn't
 * verified yet (the account page), and — the link-mode recovery — for a
 * signed-in User that is NOT a member here yet but has a pending
 * verification at this fund (the login page's "no membership" state): the
 * first email may never have arrived, and the sign-up refuses the address
 * now that the User exists.
 */
export async function resendMemberVerificationAction(): Promise<MemberAuthResult> {
  const t = await getTranslations();
  const { user, fund, member: linked } = await getCurrentMember();
  if (!user) return { error: t("memberLogin.errors.sessionExpired") };

  if (linked?.emailVerifiedAt && user.emailVerified) {
    return { ok: true, message: t("memberLogin.account.verification.alreadyVerified") };
  }
  let member: { id: string; email: string; firstName: string; userId: string | null } | null = linked;
  if (!member) {
    const pending = await prisma.emailVerification.findFirst({
      where: { userId: user.id, consumedAt: null, member: { fundId: fund.id } },
      orderBy: { createdAt: "desc" },
      select: { member: { select: { id: true, email: true, firstName: true, userId: true } } },
    });
    member = pending?.member ?? null;
  }
  if (!member) return { error: t("memberLogin.errors.notMember") };
  const ip = await clientIp();
  if (!forgotLimiter.allowed(ip)) return { error: t("memberLogin.errors.tooMany") };
  forgotLimiter.fail(ip);
  await resendMemberVerification(fund, member, user, (key, values) =>
    t(key as never, values as never),
  );
  return { ok: true, message: t("memberLogin.account.verification.sent") };
}

export async function removeMemberLoginAction(): Promise<MemberAuthResult> {
  const t = await getTranslations();
  const { user, member } = await getCurrentMember();
  if (!user) return { error: t("memberLogin.errors.sessionExpired") };
  if (!member) return { error: t("memberLogin.errors.notMember") };
  const { userDeleted } = await removeMemberLogin({ memberId: member.id, userId: user.id });
  // Sign this host out (and every other session when the user is gone —
  // its rows cascaded). A surviving staff/other-fund user keeps their other
  // sessions; only this host's cookie is cleared.
  try {
    await auth.api.signOut({ headers: await headers() });
  } catch {
    // already signed out
  }
  return {
    ok: true,
    redirectTo: userDeleted ? "/login?notice=login_removed" : "/login?notice=unlinked",
  };
}

function isRateLimited(e: { body?: unknown; statusCode?: number }): boolean {
  return e.statusCode === 429 || (e.body as { code?: string } | undefined)?.code === RATE_LIMITED_CODE;
}
