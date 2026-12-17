// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";

import { safeAddressFor } from "@/services/safe/safe-address";
import { findSafeSetup } from "@/services/safe/setup-search";

const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"b2".repeat(20)}`);
const C = getAddress(`0x${"c3".repeat(20)}`);
const D = getAddress(`0x${"d4".repeat(20)}`);
const SALT = BigInt("123456789012345678901234567890");

describe("findSafeSetup", () => {
  it("finds the setup among the owner rows, removed owners included", () => {
    // Created with A, B, C at 2; C was later swapped for D.
    const address = safeAddressFor({ chainId: 100, saltNonce: SALT, owners: [A, B, C], threshold: 2 });
    const hit = findSafeSetup({ chainId: 100, address, saltNonce: SALT, candidates: [A, B, D, C], likely: [A, B, D] });
    expect(hit).toEqual({ owners: [A, B, C], threshold: 2 });
  });

  it("returns null when no subset matches, and refuses more than 12 candidates", () => {
    expect(findSafeSetup({ chainId: 100, address: D, saltNonce: SALT, candidates: [A, B, C] })).toBeNull();
    const many = Array.from({ length: 13 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`));
    expect(findSafeSetup({ chainId: 100, address: D, saltNonce: SALT, candidates: many })).toBeNull();
  });

  it("searches 12 candidates within its bound in reasonable time", () => {
    const many = Array.from({ length: 12 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`));
    const started = Date.now();
    expect(findSafeSetup({ chainId: 100, address: D, saltNonce: SALT, candidates: many })).toBeNull();
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
