// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

// Link settings (branding, legal pages, signup return pages) accept only
// absolute http(s) URLs; anything else is refused before the database write.
vi.mock("server-only", () => ({}));
const { fundUpdate } = vi.hoisted(() => ({ fundUpdate: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/services/auth/dal", () => ({
  requireFundRole: async () => ({ fund: { id: "fund-1" } }),
}));
vi.mock("@/services/db/prisma", () => ({ prisma: { fund: { update: fundUpdate } } }));

import {
  updateBrandingSettingsAction,
  updateLegalSettingsAction,
  updateSignupRedirectsAction,
} from "./settings-actions";

const REFUSED = [
  "javascript:alert(1)",
  " JaVaScRiPt:alert(1)",
  "\njavascript:alert(1)",
  "javascript://x/%0aalert(1)",
  "data:text/html,x",
  "vbscript:x",
  "blob:https://example.org/x",
  "//example.org/x",
  "https://user:pass@example.org/",
];

beforeEach(() => {
  fundUpdate.mockReset();
  fundUpdate.mockResolvedValue({ id: "fund-1" });
});

describe("link settings", () => {
  it.each([
    "memberSignupSuccessUrl",
    "merchantSignupSuccessUrl",
    "memberSignupCancelUrl",
    "memberSignupErrorUrl",
  ] as const)("signup redirects: %s refuses non-http(s) values", async (field) => {
    for (const value of REFUSED) {
      await expect(updateSignupRedirectsAction({ [field]: value })).resolves.toEqual({
        error: "settings.errors.urlInvalid",
      });
    }
    expect(fundUpdate).not.toHaveBeenCalled();
  });

  it.each(["websiteUrl", "logoUrl"] as const)(
    "branding: %s refuses non-http(s) values",
    async (field) => {
      for (const value of REFUSED) {
        await expect(updateBrandingSettingsAction({ [field]: value })).resolves.toEqual({
          error: "settings.errors.urlInvalid",
        });
      }
      expect(fundUpdate).not.toHaveBeenCalled();
    },
  );

  it.each(["termsUrl", "privacyUrl"] as const)(
    "legal: %s refuses non-http(s) values",
    async (field) => {
      for (const value of REFUSED) {
        await expect(updateLegalSettingsAction({ [field]: value })).resolves.toEqual({
          error: "settings.errors.urlInvalid",
        });
      }
      expect(fundUpdate).not.toHaveBeenCalled();
    },
  );

  it("stores valid http(s) URLs trimmed and clears empty ones", async () => {
    await expect(
      updateSignupRedirectsAction({
        memberSignupSuccessUrl: " https://example.org/thanks ",
        merchantSignupSuccessUrl: "http://example.org/merci",
        memberSignupCancelUrl: "",
        memberSignupErrorUrl: null,
      }),
    ).resolves.toEqual({ ok: true });
    expect(fundUpdate).toHaveBeenCalledWith({
      where: { id: "fund-1" },
      data: {
        memberSignupSuccessUrl: "https://example.org/thanks",
        merchantSignupSuccessUrl: "http://example.org/merci",
        memberSignupCancelUrl: null,
        memberSignupErrorUrl: null,
      },
    });
  });
});
