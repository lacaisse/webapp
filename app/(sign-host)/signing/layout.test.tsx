// SPDX-License-Identifier: AGPL-3.0-or-later
// The signing pages' layout serves only on the signing host (x-host-type
// "sign"): the second line behind proxy.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hostType = vi.hoisted(() => ({ value: "sign" as string }));
vi.mock("@/services/host/server", () => ({ getHostType: async () => hostType.value }));
vi.mock("@/services/host/signing", () => ({ signingHost: () => "sign.example.org" }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => Object.assign((k: string) => k, { rich: (k: string) => k }),
  getLocale: async () => "en",
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

import SigningLayout from "./layout";

beforeEach(() => {
  hostType.value = "sign";
});

describe("SigningLayout", () => {
  it("renders on the signing host", async () => {
    await expect(SigningLayout({ children: "child" })).resolves.toBeTruthy();
  });

  it.each(["fund", "apex", "auth", "custom"])("is not found on a %s host", async (h) => {
    hostType.value = h;
    await expect(SigningLayout({ children: "child" })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
