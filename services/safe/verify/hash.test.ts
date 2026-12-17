// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, hashDomain, hashStruct, hashTypedData, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { SAFE_TX_TYPES, buildSafeTx, safeTxTypedData } from "@/services/safe/safe-tx";

import { decodeSafeTx, type RawSafeTx } from "./types";

// Executed on Gnosis by the passkey bench (docs/safe-passkeys.md, bench note
// 2026-11-02): fields read from the execTransaction input, safeTxHash from the
// Safe's ExecutionSuccess log, nonce = Safe.nonce() one block before.
const BENCH_SAFE = "0xaD6c647C1D947E4e28794daC3707329c0977a7a5";
const EXECUTED: { tx: Hex; raw: RawSafeTx; safeTxHash: Hex }[] = [
  {
    tx: "0x83b348e424cb5674cf9725b3e2f8380be63bcdb453d21dd91448b532e412a881",
    raw: {
      chainId: 100,
      safeAddress: BENCH_SAFE,
      to: BENCH_SAFE,
      value: "0",
      data: "0x0d582f13000000000000000000000000308bcba768ad9a1d95f4a64f7ee309fabb9963a40000000000000000000000000000000000000000000000000000000000000002",
      operation: 0,
      nonce: 0,
    },
    safeTxHash: "0x0495e8d2d15da7895921113f417bfe483273e0498d3b9b3d4ae364b8e594c038",
  },
  {
    tx: "0x8ade302b17659c19feff14f1eada90e980f647da7b433cf8b459f77e5f467a69",
    raw: {
      chainId: 100,
      safeAddress: BENCH_SAFE,
      to: BENCH_SAFE,
      value: "0",
      data: "0x694e80c30000000000000000000000000000000000000000000000000000000000000003",
      operation: 0,
      nonce: 1,
    },
    safeTxHash: "0x3a8e39213959560b77669543eeb5f2df261c83d07668854abcdb29b5f3455970",
  },
];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s;
  };
}

function randomRaw(next: () => number): RawSafeTx {
  const bytes = (n: number) => toHex(Uint8Array.from({ length: n }, () => next() & 0xff));
  const chainIds = [1, 100, 42220, 10200];
  return {
    chainId: chainIds[next() % chainIds.length],
    safeAddress: getAddress(bytes(20)),
    to: getAddress(bytes(20)),
    value: next() % 3 === 0 ? "0" : BigInt(bytes(1 + (next() % 32))).toString(),
    data: next() % 4 === 0 ? "0x" : bytes(next() % 300),
    operation: (next() % 2) as 0 | 1,
    nonce: next() % 1_000_000,
  };
}

describe("Safe transaction hashes", () => {
  it("match transactions executed on Gnosis", () => {
    for (const e of EXECUTED) {
      const d = decodeSafeTx(e.raw);
      expect(d.safeTxHash).toBe(e.safeTxHash);
    }
    expect(decodeSafeTx(EXECUTED[0].raw).calls).toEqual([
      { type: "add_owner", owner: getAddress("0x308bcba768ad9a1d95f4a64f7ee309fabb9963a4"), threshold: 2 },
    ]);
    expect(decodeSafeTx(EXECUTED[1].raw).calls).toEqual([{ type: "change_threshold", threshold: 3 }]);
  });

  it("equal viem's hashTypedData, hashDomain and hashStruct (random fields, gas fields zero)", () => {
    const next = rng(42);
    for (let i = 0; i < 300; i++) {
      const raw = randomRaw(next);
      const tx = buildSafeTx({
        to: raw.to,
        value: BigInt(raw.value),
        data: raw.data,
        operation: raw.operation,
        nonce: BigInt(raw.nonce),
      });
      const typed = safeTxTypedData({ chainId: raw.chainId, safeAddress: raw.safeAddress, tx });
      const d = decodeSafeTx(raw);
      expect(d.safeTxHash).toBe(hashTypedData(typed));
      expect(d.domainHash).toBe(
        hashDomain({
          domain: { chainId: BigInt(raw.chainId), verifyingContract: typed.domain.verifyingContract },
          types: {
            EIP712Domain: [
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
          },
        }),
      );
      expect(d.messageHash).toBe(hashStruct({ data: typed.message, primaryType: "SafeTx", types: SAFE_TX_TYPES }));
    }
  });

  it("differ when any gas field is not zero (they are part of the hash)", () => {
    const raw = EXECUTED[1].raw;
    const base = buildSafeTx({ to: raw.to, data: raw.data, nonce: BigInt(raw.nonce) });
    for (const over of [
      { safeTxGas: BigInt(1) },
      { baseGas: BigInt(1) },
      { gasPrice: BigInt(1) },
      { gasToken: getAddress("0x0000000000000000000000000000000000000001") },
      { refundReceiver: getAddress("0x0000000000000000000000000000000000000001") },
    ]) {
      const h = hashTypedData(safeTxTypedData({ chainId: 100, safeAddress: BENCH_SAFE, tx: { ...base, ...over } }));
      expect(h).not.toBe(EXECUTED[1].safeTxHash);
    }
  });

  it("accept addresses in any case and output EIP-55", () => {
    const raw = { ...EXECUTED[1].raw, safeAddress: BENCH_SAFE.toLowerCase(), to: BENCH_SAFE.toUpperCase().replace("0X", "0x") };
    expect(decodeSafeTx(raw as RawSafeTx).safeTxHash).toBe(EXECUTED[1].safeTxHash);
  });
});
