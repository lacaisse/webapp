// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from "node:crypto";

import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  checkAddressSeal,
  requireSafeAddressNotDiffering,
  safeAddressProof,
  sealSafeAddress,
  type ProofRow,
} from "./address-seal";
import { addressSealMessage, rotateSeal, sealMatches, sealWith } from "./address-seal-core";
import { addressOfferedForDeposit, safeAddressFor } from "./safe-address";

const KEY = randomBytes(32);
const OLD = randomBytes(32);
const A = getAddress(`0x${"a1".repeat(20)}`);
const B = getAddress(`0x${"b2".repeat(20)}`);
const C = getAddress(`0x${"c3".repeat(20)}`);
const X = getAddress(`0x${"e5".repeat(20)}`); // someone else's key

function safeRow(over: Partial<ProofRow> = {}): ProofRow {
  const setup = { chainId: 100, saltNonce: BigInt(7), owners: [A, B, C], threshold: 2 };
  const row = {
    id: "safe-1",
    fundId: "fund-1",
    chainId: 100,
    address: safeAddressFor(setup),
    saltNonce: "7",
    setupOwners: [A, B, C],
    setupThreshold: 2,
    addressSeal: null as string | null,
    ...over,
  };
  return row;
}
const sealed = (r: ProofRow): ProofRow => ({ ...r, addressSeal: sealSafeAddress(r) });

beforeEach(() => {
  vi.stubEnv("APP_CRED_KEY", KEY.toString("hex"));
  vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Safe address seal", () => {
  it("a Safe sealed at activation is proven and offered for deposits", () => {
    const row = sealed(safeRow());
    expect(checkAddressSeal(row)).toBe("valid");
    expect(safeAddressProof(row)).toBe("proven");
    expect(addressOfferedForDeposit(safeAddressProof(row))).toBe(true);
  });

  it("a row rewritten consistently (address, salt and setup of another Safe) is red and refused", () => {
    const row = sealed(safeRow());
    // The other Safe: 1-of-1 of someone else, with its own salt. Its setup
    // gives its address, so only the seal tells.
    const foreign = { chainId: 100, saltNonce: BigInt(99), owners: [X], threshold: 1 };
    const rewritten = {
      ...row,
      address: safeAddressFor(foreign),
      saltNonce: "99",
      setupOwners: [X],
      setupThreshold: 1,
    };
    expect(safeAddressProof(rewritten)).toBe("differs");
    expect(() => requireSafeAddressNotDiffering(rewritten)).toThrow(
      expect.objectContaining({ code: "address_mismatch" }),
    );
    // The visible owners rewritten too, setup emptied: still red.
    expect(safeAddressProof({ ...rewritten, setupOwners: [], setupThreshold: null })).toBe("differs");
  });

  it("with the seal removed as well the Safe is amber: shown, not offered for copying, not refused", () => {
    const foreign = { chainId: 100, saltNonce: BigInt(99), owners: [X], threshold: 1 };
    const rewritten = safeRow({
      address: safeAddressFor(foreign),
      saltNonce: "99",
      setupOwners: [X],
      setupThreshold: 1,
      addressSeal: null,
    });
    expect(safeAddressProof(rewritten)).toBe("unproven");
    expect(addressOfferedForDeposit("unproven")).toBe(false);
    expect(() => requireSafeAddressNotDiffering(rewritten)).not.toThrow();
  });

  it("the seal of another Safe copied over is red", () => {
    const mine = safeRow();
    const other = sealed(safeRow({ id: "safe-2" }));
    expect(safeAddressProof({ ...mine, addressSeal: other.addressSeal })).toBe("differs");
    const otherFund = sealed(safeRow({ fundId: "fund-2" }));
    expect(safeAddressProof({ ...mine, addressSeal: otherFund.addressSeal })).toBe("differs");
  });

  it("the chain is part of the seal", () => {
    const row = safeRow();
    const seal = sealWith(KEY, row);
    expect(sealMatches(KEY, row, seal)).toBe(true);
    expect(sealMatches(KEY, { ...row, chainId: 10 }, seal)).toBe(false);
  });

  it("the address cell changed alone is red even before any seal (setup differs)", () => {
    expect(safeAddressProof(safeRow({ address: X }))).toBe("differs");
  });

  it("an address-only seal (old Safe confirmed by an owner) proves that address, and nothing else", () => {
    const old = safeRow({ setupOwners: [], setupThreshold: null });
    const row = sealed(old);
    expect(safeAddressProof(row)).toBe("proven");
    expect(safeAddressProof({ ...row, address: X })).toBe("differs");
    // The two forms never share a message.
    expect(addressSealMessage(old)).not.toBe(addressSealMessage(safeRow()));
    expect(addressSealMessage(old)).toContain("null,null]");
  });

  it("a missing or malformed key makes the address amber, never a crash", () => {
    const row = sealed(safeRow());
    vi.stubEnv("APP_CRED_KEY", "");
    expect(checkAddressSeal(row)).toBe("unavailable");
    expect(safeAddressProof(row)).toBe("unproven");
    vi.stubEnv("APP_CRED_KEY", "not-hex");
    expect(safeAddressProof(row)).toBe("unproven");
    expect(() => sealSafeAddress(safeRow())).toThrow();
  });

  it("a garbled seal is red", () => {
    expect(safeAddressProof({ ...safeRow(), addressSeal: "v1:AAAA" })).toBe("differs");
    expect(safeAddressProof({ ...safeRow(), addressSeal: "garbage" })).toBe("differs");
  });
});

describe("key rotation", () => {
  it("a seal made under the previous key stays valid during the rotation, and rotateSeal re-seals it", () => {
    const row = safeRow();
    const before = sealWith(OLD, row);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", OLD.toString("hex"));
    expect(checkAddressSeal({ ...row, addressSeal: before })).toBe("valid");

    const out = rotateSeal(before, row, { current: KEY, previous: OLD });
    expect(out.status).toBe("migrate");
    const next = (out as { next: string }).next;
    expect(sealMatches(KEY, row, next)).toBe(true);
    expect(rotateSeal(next, row, { current: KEY, previous: OLD })).toEqual({ status: "current" });

    // Once the previous key is dropped, only the re-sealed value is valid.
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");
    expect(checkAddressSeal({ ...row, addressSeal: before })).toBe("invalid");
    expect(checkAddressSeal({ ...row, addressSeal: next })).toBe("valid");
  });

  it("a seal neither key made is reported, not re-sealed", () => {
    const row = safeRow();
    expect(rotateSeal(sealWith(randomBytes(32), row), row, { current: KEY, previous: OLD })).toEqual({
      status: "failed",
      reason: "seal matches neither key",
    });
  });
});

describe("key roles (APP_CRED_KEY_PRIMARY)", () => {
  const PROMOTED = randomBytes(32);

  it("seals with the promoted key and keeps accepting seals of the other", () => {
    const row = safeRow();
    const before = sealed(row);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", PROMOTED.toString("hex"));
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "previous");
    const after = sealed(row);
    expect(sealMatches(PROMOTED, row, after.addressSeal!)).toBe(true);
    expect(sealMatches(KEY, row, after.addressSeal!)).toBe(false);
    expect(checkAddressSeal(after)).toBe("valid");
    expect(checkAddressSeal(before)).toBe("valid");

    // Without the switch, both keys still configured.
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "");
    expect(checkAddressSeal(after)).toBe("valid");
    // The first key alone does not verify it, the promoted one alone does.
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");
    expect(checkAddressSeal(after)).toBe("invalid");
    vi.stubEnv("APP_CRED_KEY", PROMOTED.toString("hex"));
    expect(checkAddressSeal(after)).toBe("valid");
  });

  it("seals with APP_CRED_KEY when the switch does not apply", () => {
    const row = safeRow();
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "previous");
    expect(sealMatches(KEY, row, sealSafeAddress(row))).toBe(true);
    vi.stubEnv("APP_CRED_KEY_PREVIOUS", PROMOTED.toString("hex"));
    vi.stubEnv("APP_CRED_KEY_PRIMARY", "other");
    expect(sealMatches(KEY, row, sealSafeAddress(row))).toBe(true);
  });
});
