// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, keccak256, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { SAFE_CONTRACTS_BY_CHAIN } from "@/services/safe/config";
import {
  addressProofFrom,
  safeAddressFor,
  setupGivesAddress,
  safeProxyCreationCodeFor,
  SAFE_PROXY_CREATION_CODE_1_4_1,
} from "@/services/safe/safe-address";
import { predictSafeAddress } from "@/services/safe/safe-tx";

const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"b2".repeat(20)}`);
const C = getAddress(`0x${"c3".repeat(20)}`);
const D = getAddress(`0x${"d4".repeat(20)}`);
const SALT = BigInt("123456789012345678901234567890");

// A Safe created through the Gnosis factory (ProxyCreation 0x4a08…c2c7,
// tx 0x30d1d1eb…adb2, saltNonce 0): its real setup call, read from the chain.
const KNOWN_PROXY = getAddress("0x4a08caa09431190b28a795137a323071d83cc2c7");
const KNOWN_INITIALIZER = ("0x" +
  "b63e800d0000000000000000000000000000000000000000000000000000000000000100000000000000000000000000" +
  "00000000000000000000000000000000000000010000000000000000000000008ecd4ec46d4d2a6b64fe960b3d64e8b9" +
  "4b2234eb0000000000000000000000000000000000000000000000000000000000000140000000000000000000000000" +
  "a581c4a4db7175302464ff3c06380bc3270b403700000000000000000000000000000000000000000000000000000000" +
  "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000" +
  "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000" +
  "000000010000000000000000000000003848e82b9d65e0abcad8d9a9b88e72a1e0592d34000000000000000000000000" +
  "00000000000000000000000000000000000000648d0dc49f000000000000000000000000000000000000000000000000" +
  "000000000000002000000000000000000000000000000000000000000000000000000000000000010000000000000000" +
  "00000000a581c4a4db7175302464ff3c06380bc3270b4037000000000000000000000000000000000000000000000000" +
  "00000000") as Hex;

describe("proxy creation code", () => {
  it("is pinned by its hash in the config, and the kept bytes have that hash", () => {
    expect(keccak256(SAFE_PROXY_CREATION_CODE_1_4_1)).toBe(
      "0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f",
    );
    expect(SAFE_CONTRACTS_BY_CHAIN[100]!.proxyCreationCodeHash).toBe(keccak256(SAFE_PROXY_CREATION_CODE_1_4_1));
    expect(safeProxyCreationCodeFor(100)).toBe(SAFE_PROXY_CREATION_CODE_1_4_1);
  });

  it("gives the address of a real Safe from its real setup (known answer)", () => {
    const c = SAFE_CONTRACTS_BY_CHAIN[100]!;
    expect(
      predictSafeAddress({
        proxyFactory: c.proxyFactory,
        singleton: c.singleton,
        initializer: KNOWN_INITIALIZER,
        saltNonce: BigInt(0),
        proxyCreationCode: SAFE_PROXY_CREATION_CODE_1_4_1,
      }),
    ).toBe(KNOWN_PROXY);
  });

  it("refuses a chain without a configured Safe build", () => {
    expect(() => safeProxyCreationCodeFor(1)).toThrow();
  });
});

describe("setupGivesAddress", () => {
  const address = safeAddressFor({ chainId: 100, saltNonce: SALT, owners: [B, A, C], threshold: 2 });
  const base = { chainId: 100, address, saltNonce: SALT.toString() };

  it("matches: the recorded setup gives the address, in any owner order", () => {
    expect(setupGivesAddress({ ...base, setupOwners: [A, B, C], setupThreshold: 2 })).toBe("matches");
    expect(setupGivesAddress({ ...base, setupOwners: [C, A, B], setupThreshold: 2 })).toBe("matches");
    expect(setupGivesAddress({ ...base, address: address.toLowerCase(), setupOwners: [A, B, C], setupThreshold: 2 })).toBe("matches");
  });

  it("differs: another owner set, threshold, salt or address, or a malformed record", () => {
    expect(setupGivesAddress({ ...base, setupOwners: [A, B, D], setupThreshold: 2 })).toBe("differs");
    expect(setupGivesAddress({ ...base, setupOwners: [A, B, C], setupThreshold: 1 })).toBe("differs");
    expect(setupGivesAddress({ ...base, saltNonce: "1", setupOwners: [A, B, C], setupThreshold: 2 })).toBe("differs");
    expect(setupGivesAddress({ ...base, address: D, setupOwners: [A, B, C], setupThreshold: 2 })).toBe("differs");
    expect(setupGivesAddress({ ...base, setupOwners: ["0xnot"], setupThreshold: 1 })).toBe("differs");
  });

  it("unknown: nothing recorded", () => {
    expect(setupGivesAddress({ ...base, setupOwners: [], setupThreshold: null })).toBe("unknown");
    expect(setupGivesAddress({ ...base, setupOwners: [A], setupThreshold: null })).toBe("unknown");
  });
});

describe("addressProofFrom", () => {
  it("only a valid seal proves; a wrong seal or a differing setup is red; no seal is amber", () => {
    expect(addressProofFrom("matches", "valid")).toBe("proven");
    expect(addressProofFrom("unknown", "valid")).toBe("proven");
    expect(addressProofFrom("differs", "valid")).toBe("differs");
    expect(addressProofFrom("matches", "invalid")).toBe("differs");
    expect(addressProofFrom("unknown", "invalid")).toBe("differs");
    expect(addressProofFrom("matches", "absent")).toBe("unproven");
    expect(addressProofFrom("unknown", "absent")).toBe("unproven");
    expect(addressProofFrom("differs", "absent")).toBe("differs");
    expect(addressProofFrom("matches", "unavailable")).toBe("unproven");
  });
});
