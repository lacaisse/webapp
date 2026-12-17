// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./activation-fake-prisma")).activationFake.prisma,
}));

import { activationFake } from "./activation-fake-prisma";
import { serverKeysHeldForCelo } from "./key-hold";
import { retireServerKeys } from "./migration";
import { safeAddressFor } from "./safe-address";
import { sealSafeAddress } from "./address-seal";

// A fresh random sealing key (address-seal.ts).
const SEAL_KEY = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
vi.stubEnv("APP_CRED_KEY", SEAL_KEY);

// Rule d: a founding server key is kept while Celo is on, it founded an
// active unarchived Gnosis Safe of the fund, and that Safe is not active on
// Celo; erased at the next sweep after that. A failure erases nothing.

const db = activationFake.db;
const FUND = "fund-1";
const K1 = "0x00000000000000000000000000000000000000c1"; // founder, swapped away to a passkey
const K2 = "0x00000000000000000000000000000000000000c2"; // never a founder
const PK = "0x00000000000000000000000000000000000000a1";

function seed() {
  activationFake.reset();
  db.fund.push({ id: FUND, celoEnabledAt: new Date() }, { id: "fund-2", celoEnabledAt: new Date() });
  db.fundSafe.push({
    id: "g1", fundId: FUND, chainId: 100, primarySafeId: null, status: "ACTIVE", archivedAt: null,
    // The recorded setup (lc2's columns), proving the address.
    saltNonce: "1", address: safeAddressFor({ chainId: 100, saltNonce: BigInt(1), owners: [K1, PK], threshold: 1 }),
    setupOwners: [K1, PK], setupThreshold: 1,
  });
  seal();
  // K1 was swapped off (migration), K2 retired and unlisted, a key of another fund.
  db.fundSigner.push(
    { id: "s1", fundId: FUND, userId: "u1", address: K1, privateKeyEnc: "enc", retiredAt: new Date(), keyDeletedAt: null },
    { id: "s2", fundId: FUND, userId: "u2", address: K2, privateKeyEnc: "enc", retiredAt: new Date(), keyDeletedAt: null },
    { id: "s3", fundId: "fund-2", userId: "u1", address: K1, privateKeyEnc: "enc", retiredAt: new Date(), keyDeletedAt: null },
  );
  db.fundSafeOwner.push(
    { id: "o1", safeId: "g1", address: K1, kind: "MEMBER", signerId: "s1", removedAt: new Date(), addedAt: new Date(0) },
    { id: "o2", safeId: "g1", address: PK, kind: "PASSKEY", signerId: null, removedAt: null, addedAt: new Date(0) },
  );
}
/** The server's seal over the Gnosis row as it is now (proven). */
function seal() {
  const g = db.fundSafe.find((s) => s.id === "g1")!;
  g.addressSeal = sealSafeAddress(g as never);
}
const enc = (id: string) => db.fundSigner.find((s) => s.id === id)!.privateKeyEnc;

describe("server keys held for Celo", () => {
  beforeEach(seed);

  it("holds a founding key of a Safe not active on Celo, for that fund only", async () => {
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1"]));
    expect(await serverKeysHeldForCelo("fund-2")).toEqual(new Set());
    await retireServerKeys(FUND);
    expect(enc("s1")).toBe("enc");
    expect(enc("s2")).toBeNull(); // not a founder: erased as before
  });

  it("lets it go at the next sweep once the Safe is active on Celo", async () => {
    db.fundSafe.push({ id: "c1", fundId: FUND, chainId: 42220, primarySafeId: "g1", status: "ACTIVATING" });
    await retireServerKeys(FUND);
    expect(enc("s1")).toBe("enc");
    db.fundSafe.find((s) => s.id === "c1")!.status = "ACTIVE";
    await retireServerKeys(FUND);
    expect(enc("s1")).toBeNull();
  });

  it("lets it go when Celo is switched off", async () => {
    db.fund.find((f) => f.id === FUND)!.celoEnabledAt = null;
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set());
  });

  it("keeps holding while the Safe is archived: it can be unarchived and activated later", async () => {
    db.fundSafe.find((s) => s.id === "g1")!.archivedAt = new Date();
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1"]));
    await retireServerKeys(FUND);
    expect(enc("s1")).toBe("enc");
  });

  it("narrows to the founding set only on a proven address with a setup that gives it", async () => {
    db.fundSafeOwner.push({ id: "o3", safeId: "g1", address: K2, kind: "MEMBER", signerId: "s2", removedAt: new Date(), addedAt: new Date() });
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1"]));
  });

  it("a setup that gives the address but no seal narrows nothing: every former owner is held", async () => {
    db.fundSafe.find((s) => s.id === "g1")!.addressSeal = null;
    db.fundSafeOwner.push({ id: "o3", safeId: "g1", address: K2, kind: "MEMBER", signerId: "s2", removedAt: new Date(), addedAt: new Date() });
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1", "s2"]));
    // Nor a seal that cannot be checked (no sealing key): the same.
    seal();
    vi.stubEnv("APP_CRED_KEY", "");
    try {
      expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1", "s2"]));
    } finally {
      vi.stubEnv("APP_CRED_KEY", SEAL_KEY);
    }
  });

  it("with no known founding set, holds every server key that ever owned the Safe", async () => {
    db.fundSafe.find((s) => s.id === "g1")!.setupOwners = [];
    db.fundSafe.find((s) => s.id === "g1")!.setupThreshold = null;
    seal(); // confirmed without a setup: proven, the founders still unknown
    db.fundSafeOwner.push({ id: "o3", safeId: "g1", address: K2, kind: "MEMBER", signerId: "s2", removedAt: new Date(), addedAt: new Date() });
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1", "s2"]));
  });

  it("a recorded setup that does not give the address is not trusted: every former owner is held", async () => {
    db.fundSafe.find((s) => s.id === "g1")!.setupOwners = [PK]; // K1 left out: the address says otherwise
    db.fundSafeOwner.push({ id: "o3", safeId: "g1", address: K2, kind: "MEMBER", signerId: "s2", removedAt: new Date(), addedAt: new Date() });
    expect(await serverKeysHeldForCelo(FUND)).toEqual(new Set(["s1", "s2"]));
  });

  it("a failure while working out the hold erases nothing", async () => {
    activationFake.failOn.add("fund.findUnique");
    await expect(retireServerKeys(FUND)).rejects.toThrow();
    expect(enc("s1")).toBe("enc");
    expect(enc("s2")).toBe("enc");
  });
});
