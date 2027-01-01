// SPDX-License-Identifier: AGPL-3.0-or-later
// Which of the two configured keys writes. `APP_CRED_KEY` and
// `APP_CRED_KEY_PREVIOUS` hold the key values; `APP_CRED_KEY_PRIMARY` (not
// secret) names the one that encrypts, seals and signs:
//
//   unset, empty or `current`  APP_CRED_KEY (default)
//   `previous`                 APP_CRED_KEY_PREVIOUS
//
// Reading tries the primary key, then the secondary, so values written under
// either stay readable. `previous` takes effect only when
// APP_CRED_KEY_PREVIOUS is well formed and differs from APP_CRED_KEY; in every
// other case the default roles apply and `problem` says why.
//
// Pure: returns variable names, never values; throws and logs nothing.

export type AppCredKeyName = "APP_CRED_KEY" | "APP_CRED_KEY_PREVIOUS";

export type KeyRolesProblem =
  | null
  | "primary_value"
  | "previous_missing"
  | "previous_malformed"
  | "same_key";

export type KeyRoles = {
  primary: AppCredKeyName;
  secondary: AppCredKeyName;
  promoted: boolean;
  problem: KeyRolesProblem;
};

function defaultRoles(problem: KeyRolesProblem): KeyRoles {
  return {
    primary: "APP_CRED_KEY",
    secondary: "APP_CRED_KEY_PREVIOUS",
    promoted: false,
    problem,
  };
}

export function appCredKeyRoles(
  env: Record<string, string | undefined> = process.env,
): KeyRoles {
  const choice = (env.APP_CRED_KEY_PRIMARY ?? "").trim();
  if (choice === "" || choice === "current") return defaultRoles(null);
  if (choice !== "previous") return defaultRoles("primary_value");

  const previous = env.APP_CRED_KEY_PREVIOUS;
  if (!previous) return defaultRoles("previous_missing");
  if (!/^[0-9a-fA-F]{64}$/.test(previous)) return defaultRoles("previous_malformed");
  // Hex: the same bytes may be written in either case.
  if (previous.toLowerCase() === env.APP_CRED_KEY?.toLowerCase()) return defaultRoles("same_key");

  return {
    primary: "APP_CRED_KEY_PREVIOUS",
    secondary: "APP_CRED_KEY",
    promoted: true,
    problem: null,
  };
}
