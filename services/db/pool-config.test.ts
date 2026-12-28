// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { poolSettings } from "./pool-config";

const variables = [
  { name: "DATABASE_POOL_MAX", key: "max", min: 1, max: 50 },
  {
    name: "DATABASE_CONNECT_TIMEOUT_MS",
    key: "connectionTimeoutMillis",
    min: 1000,
    max: 60000,
  },
] as const;

describe("poolSettings", () => {
  it("adds no key when nothing is set", () => {
    expect(poolSettings({})).toStrictEqual({});
  });

  it("takes both variables together", () => {
    expect(
      poolSettings({
        DATABASE_POOL_MAX: "10",
        DATABASE_CONNECT_TIMEOUT_MS: "5000",
      }),
    ).toStrictEqual({ max: 10, connectionTimeoutMillis: 5000 });
  });

  describe.each(variables)("$name", ({ name, key, min, max }) => {
    it.each([min, max])("accepts the bound %i", (value) => {
      expect(poolSettings({ [name]: String(value) })).toStrictEqual({
        [key]: value,
      });
    });

    it.each(["", "abc", `${min}.5`, "1e3", "0x10", `-${min}`, ` ${min}`])(
      "ignores the invalid value %j",
      (value) => {
        expect(poolSettings({ [name]: value })).toStrictEqual({});
      },
    );

    it.each([min - 1, max + 1])("ignores the out-of-range value %i", (value) => {
      expect(poolSettings({ [name]: String(value) })).toStrictEqual({});
    });
  });
});
