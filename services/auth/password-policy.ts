// SPDX-License-Identifier: AGPL-3.0-or-later

// Minimum length of every NEW password: Better Auth's reset and change
// (emailAndPassword.minPasswordLength) and the sign-up doors that hash a
// password themselves (apex /join, member sign-up). Sign-in checks no
// length, so accounts with an older, shorter password keep signing in.
// The forms' own constant is PASSWORD_MIN_LENGTH in app/(auth-host)/schemas.ts.
export const MIN_PASSWORD_LENGTH = 12;

/** True when `password` is long enough to be set as a new password. */
export function newPasswordLongEnough(password: string): boolean {
  return password.length >= MIN_PASSWORD_LENGTH;
}
