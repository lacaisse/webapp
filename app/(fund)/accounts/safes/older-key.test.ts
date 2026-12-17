// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));

import { isOlderKey } from "./data";

describe("isOlderKey (the Signers tab's 'older key' mark)", () => {
  const host = "sign.example.org";
  it("marks a PASSKEY owner whose key was made for another RP ID, while the host is on", () => {
    expect(isOlderKey("PASSKEY", { rpId: "example.org", replacedAt: null }, host)).toBe(true);
    expect(isOlderKey("PASSKEY", { rpId: null, replacedAt: null }, host)).toBe(true);
  });
  it("not a key of the signing host, a replaced key, another kind, or with the host off", () => {
    expect(isOlderKey("PASSKEY", { rpId: "sign.example.org", replacedAt: null }, host)).toBe(false);
    expect(isOlderKey("PASSKEY", { rpId: "example.org", replacedAt: new Date() }, host)).toBe(false);
    expect(isOlderKey("EXTERNAL", null, host)).toBe(false);
    expect(isOlderKey("PASSKEY", { rpId: "example.org", replacedAt: null }, null)).toBe(false);
  });
});
