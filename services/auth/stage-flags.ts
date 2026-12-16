// SPDX-License-Identifier: AGPL-3.0-or-later

// Switches for behaviour that needs a page of the auth host which ships in a
// later change (plan lc2, worker auth-pages). Each stays false until that
// page exists, so no link or redirect leads to a missing page; the change
// that adds the page sets it to true in the same commit.

/**
 * `/verify-account?token=…&callbackURL=…` on the auth host exists and its
 * button calls `verifyAccountAction`. When true, verification emails link
 * there, and a browser GET of `/api/auth/verify-email` is redirected there
 * instead of verifying (so a link scanner opening the mail verifies nothing).
 */
export const VERIFY_ACCOUNT_PAGE = false;

/**
 * The login page asks a signed-in visitor to confirm a hand-over to a fund's
 * custom domain (`customDomainTarget`) and the actions pass
 * `customDomainConfirmed: true`. When true, `buildPostAuthRedirect` without
 * that confirmation sends a custom-domain target to the apex instead.
 */
export const CUSTOM_DOMAIN_CONFIRM_PAGE = false;
