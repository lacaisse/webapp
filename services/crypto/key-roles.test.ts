// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { appCredKeyRoles, type KeyRolesProblem } from "./key-roles";

const A = randomBytes(32).toString("hex");
const B = randomBytes(32).toString("hex");

const defaults = (problem: KeyRolesProblem) => ({
  primary: "APP_CRED_KEY",
  secondary: "APP_CRED_KEY_PREVIOUS",
  promoted: false,
  problem,
});
const PROMOTED = {
  primary: "APP_CRED_KEY_PREVIOUS",
  secondary: "APP_CRED_KEY",
  promoted: true,
  problem: null,
};

afterEach(() => vi.unstubAllEnvs());

describe("appCredKeyRoles", () => {
  it.each([undefined, "", "  ", "current", " current\n"])("default roles for %j", (primary) => {
    const env = { APP_CRED_KEY: A, APP_CRED_KEY_PREVIOUS: B, APP_CRED_KEY_PRIMARY: primary };
    expect(appCredKeyRoles(env)).toEqual(defaults(null));
  });

  it("does not look at the keys without the switch", () => {
    expect(appCredKeyRoles({})).toEqual(defaults(null));
    expect(appCredKeyRoles({ APP_CRED_KEY: "x", APP_CRED_KEY_PREVIOUS: "y" })).toEqual(defaults(null));
  });

  it.each(["previous", " previous\n"])("promotes APP_CRED_KEY_PREVIOUS for %j", (primary) => {
    const env = { APP_CRED_KEY: A, APP_CRED_KEY_PREVIOUS: B, APP_CRED_KEY_PRIMARY: primary };
    expect(appCredKeyRoles(env)).toEqual(PROMOTED);
  });

  it.each<[KeyRolesProblem, string | undefined, string]>([
    ["primary_value", B, "PREVIOUS"],
    ["primary_value", B, "APP_CRED_KEY_PREVIOUS"],
    ["previous_missing", undefined, "previous"],
    ["previous_missing", "", "previous"],
    ["previous_malformed", "not-hex", "previous"],
    ["previous_malformed", `${B}\n`, "previous"],
    ["previous_malformed", B.slice(2), "previous"],
    ["same_key", A, "previous"],
    ["same_key", A.toUpperCase(), "previous"],
  ])("default roles with the problem %s", (problem, previous, primary) => {
    const env = { APP_CRED_KEY: A, APP_CRED_KEY_PREVIOUS: previous, APP_CRED_KEY_PRIMARY: primary };
    expect(appCredKeyRoles(env)).toEqual(defaults(problem));
  });

  it("reads process.env on every call", () => {
    vi.stubEnv("APP_CRED_KEY", A);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", B);
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "");
    expect(appCredKeyRoles()).toEqual(defaults(null));
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "previous");
    expect(appCredKeyRoles()).toEqual(PROMOTED);
  });
});
