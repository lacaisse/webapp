// SPDX-License-Identifier: AGPL-3.0-or-later

// Switches for behaviour that depends on a page of the auth host. Both pages
// exist; the flags stay so the behaviour can be turned off in one place.

/**
 * `/verify-account?token=…&callbackURL=…` on the auth host exists and its
 * button calls `verifyAccountAction`. When true, verification emails link
 * there, and a browser GET of `/api/auth/verify-email` is redirected there
 * instead of verifying (so a link scanner opening the mail verifies nothing).
 */
export const VERIFY_ACCOUNT_PAGE = true;

/**
 * The login page asks a signed-in visitor to confirm a hand-over to a fund's
 * custom domain (`customDomainTarget`) and the actions pass
 * `customDomainConfirmed: true`. When true, `buildPostAuthRedirect` without
 * that confirmation sends a custom-domain target to the apex instead.
 */
export const CUSTOM_DOMAIN_CONFIRM_PAGE = true;
