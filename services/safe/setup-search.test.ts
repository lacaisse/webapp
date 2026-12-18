// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, hexToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as safeAddress from "@/services/safe/safe-address";
import { safeAddressDeriver, safeAddressFor, sortSafeOwners } from "@/services/safe/safe-address";
import { findSafeSetup, forgetSetupSearchMisses } from "@/services/safe/setup-search";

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

  it("searches 12 candidates to its bound well within a second (a miss blocks the server while it runs)", () => {
    forgetSetupSearchMisses();
    const many = Array.from({ length: 12 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`));
    const started = performance.now();
    expect(findSafeSetup({ chainId: 100, address: D, saltNonce: SALT, candidates: many })).toBeNull();
    const ms = performance.now() - started;
    // About 0.3 s on an idle Mac; the bound leaves room for a busy CI runner
    // and still fails if the search goes back to the slow derivation (~1.5 s idle, 5 s busy).
    expect(ms).toBeLessThan(4_000);
  }, 30_000);
});

describe("safeAddressDeriver (the search's fast derivation)", () => {
  const rand = () => getAddress(privateKeyToAccount(generatePrivateKey()).address);
  it("equals safeAddressFor over varied owner sets, thresholds, salts and both chains", () => {
    const salts = [BigInt(0), BigInt(1), SALT, BigInt(2) ** BigInt(255) + BigInt(7), BigInt(2) ** BigInt(256) - BigInt(1)];
    let compared = 0;
    for (const chainId of [100, 42220]) {
      for (const saltNonce of salts) {
        const derive = safeAddressDeriver({ chainId, saltNonce });
        for (const n of [1, 2, 3, 5, 8, 12]) {
          const owners = sortSafeOwners(Array.from({ length: n }, rand));
          for (const threshold of new Set([1, Math.ceil(n / 2), n])) {
            const want = safeAddressFor({ chainId, saltNonce, owners, threshold }).toLowerCase();
            expect(derive(owners.map((o) => hexToBytes(o)), threshold), `${chainId} ${saltNonce} ${n}/${threshold}`).toBe(want);
            compared++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it("refuses a negative salt, as the full derivation does", () => {
    expect(() => safeAddressDeriver({ chainId: 100, saltNonce: BigInt(-1) })).toThrow();
  });
});

describe("findSafeSetup: same answers, a hit confirmed, a miss remembered", () => {
  beforeEach(() => {
    forgetSetupSearchMisses();
    vi.restoreAllMocks();
  });

  it("finds every subset and threshold of 6 candidates, as the full derivation says", () => {
    const six = [A, B, C, D, getAddress(`0x${"e5".repeat(20)}`), getAddress(`0x${"f6".repeat(20)}`)];
    for (const [owners, threshold] of [[[A], 1], [[B, D], 2], [[A, C, six[4]!], 2], [six, 4], [[six[5]!, A], 1]] as const) {
      const address = safeAddressFor({ chainId: 42220, saltNonce: SALT, owners, threshold });
      expect(findSafeSetup({ chainId: 42220, address, saltNonce: SALT, candidates: six })).toEqual({ owners: sortSafeOwners(owners), threshold });
    }
  });

  it("confirms a hit with safeAddressFor before it counts", () => {
    const address = safeAddressFor({ chainId: 100, saltNonce: SALT, owners: [A, B], threshold: 1 });
    const full = vi.spyOn(safeAddress, "safeAddressFor");
    expect(findSafeSetup({ chainId: 100, address, saltNonce: SALT, candidates: [A, B, C] })).toEqual({ owners: [A, B], threshold: 1 });
    expect(full).toHaveBeenCalledTimes(1);
  });

  it("remembers a miss for exactly the same inputs only", () => {
    const derive = vi.spyOn(safeAddress, "safeAddressDeriver");
    const miss = { chainId: 100, address: D, saltNonce: SALT, candidates: [A, B, C] };
    expect(findSafeSetup(miss)).toBeNull();
    expect(findSafeSetup(miss)).toBeNull();
    expect(derive).toHaveBeenCalledTimes(1); // the second answer comes from memory
    // Another owner row, salt, chain or address is searched again (and can hit).
    const address = safeAddressFor({ chainId: 100, saltNonce: SALT, owners: [A, D], threshold: 2 });
    expect(findSafeSetup({ ...miss, address, candidates: [A, B, C, D] })).toEqual({ owners: [A, D], threshold: 2 });
    expect(findSafeSetup({ ...miss, saltNonce: SALT + BigInt(1) })).toBeNull();
  });
});
