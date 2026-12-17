// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const prisma = vi.hoisted(() => ({
  fundSafe: { findFirst: vi.fn() },
  fundMember: { findMany: vi.fn(async () => [{ userId: "u1" }, { userId: "u2" }]) },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));

import { getSafe, isOlderKey } from "./data";

describe("isOlderKey (the Signers tab's 'older key' mark)", () => {
  const host = "sign.example.org";
  it("marks a PASSKEY owner whose key was made for another RP ID, while the host is on", () => {
    expect(isOlderKey("PASSKEY", { rpId: "example.org" }, host)).toBe(true);
    expect(isOlderKey("PASSKEY", { rpId: null }, host)).toBe(true);
  });
  it("keeps the mark on a replaced key, which is an owner until the swap has executed", () => {
    const replaced = { rpId: "example.org", replacedAt: new Date() };
    expect(isOlderKey("PASSKEY", replaced, host)).toBe(true);
  });
  it("not a key of the signing host, another kind, or with the host off", () => {
    expect(isOlderKey("PASSKEY", { rpId: "sign.example.org" }, host)).toBe(false);
    expect(isOlderKey("EXTERNAL", null, host)).toBe(false);
    expect(isOlderKey("PASSKEY", { rpId: "example.org" }, null)).toBe(false);
  });
});

describe("the Celo view's Signers tab", () => {
  afterEach(() => vi.unstubAllEnvs());
  const person = (userId: string) => ({ name: userId, email: `${userId}@example.org`, image: null });
  const owner = (address: string, userId: string, rpId: string | null) => ({
    address,
    kind: "PASSKEY",
    label: null,
    addedAt: new Date("2026-12-01"),
    removedAt: null,
    signer: null,
    passkey: { userId, backupState: true, backupEligible: true, replacedAt: null, rpId, user: person(userId) },
  });

  it("an ACTIVE Celo row's passkey owners carry the older-key mark like Gnosis rows", async () => {
    vi.stubEnv("APP_DOMAIN", "example.org");
    vi.stubEnv("SIGNING_HOST", "sign.example.org");
    prisma.fundSafe.findFirst.mockResolvedValue({
      id: "c1",
      fundId: "f1",
      name: "Reserve",
      chainId: 42220,
      address: "0x5afe00000000000000000000000000000000cafe",
      threshold: 2,
      status: "ACTIVE",
      deployTxHash: null,
      errorMessage: null,
      configWarning: null,
      lastSyncedAt: null,
      primarySafeId: "g1",
      saltNonce: null,
      setupOwners: [],
      setupThreshold: null,
      addressSeal: null,
      companions: [],
      owners: [
        owner("0x1111111111111111111111111111111111111111", "u1", null),
        owner("0x2222222222222222222222222222222222222222", "u2", "sign.example.org"),
      ],
      transactions: [],
    });
    const safe = await getSafe("f1", "c1");
    expect(safe?.chainId).toBe(42220);
    expect(safe?.owners.map((o) => o.passkeyOlderKey)).toEqual([true, false]);
  });
});
