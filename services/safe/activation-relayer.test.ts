// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress, type Address, type Hex } from "viem";

// proveFoundingStorage and the creation-block cache, against a mocked node
// answering with real Celo values (eth_getProof on forno at block 85564559).

vi.mock("server-only", () => ({}));

const node = vi.hoisted(() => ({
  getProof: null as null | ((a: { address: string; storageKeys: string[]; blockNumber: bigint }) => Promise<unknown>),
  proofCalls: [] as { address: string; storageKeys: string[]; blockNumber: bigint }[],
  head: BigInt(0),
  created: BigInt(0),
  setupAt: BigInt(0), // block of the SafeSetup log (0: none)
  codeCalls: 0,
  codeBlocks: [] as bigint[],
  codeFails: false,
}));

vi.mock("@/services/safe/relayer", async (importOriginal) => {
  const real = await importOriginal<typeof import("./relayer")>();
  const { encodeEventTopics, encodeAbiParameters, parseAbiItem } = await import("viem");
  // (not imported from activation-relayer: it imports this module)
  const setup = parseAbiItem("event SafeSetup(address indexed initiator, address[] owners, uint256 threshold, address initializer, address fallbackHandler)");
  return {
    ...real,
    publicClientFor: () => ({
      getProof: async (a: { address: string; storageKeys: string[]; blockNumber: bigint }) => {
        node.proofCalls.push(a);
        return node.getProof!(a);
      },
      getBlockNumber: async () => node.head,
      getCode: async (a: { blockNumber: bigint }) => {
        node.codeCalls++;
        node.codeBlocks.push(a.blockNumber);
        if (node.codeFails) throw new Error("getCode failed");
        return a.blockNumber >= node.created ? "0x60" : "0x";
      },
      getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => {
        if (node.setupAt === BigInt(0) || node.setupAt < a.fromBlock || node.setupAt > a.toBlock) return [];
        const e = setup;
        return [{
          topics: encodeEventTopics({ abi: [e], eventName: "SafeSetup", args: { initiator: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67" } }),
          data: encodeAbiParameters(e.inputs.slice(1), [[], BigInt(1), "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000"]),
          blockNumber: node.setupAt, logIndex: 0, transactionHash: `0x${"1".repeat(64)}`,
        }];
      },
    }),
  };
});

import { proveFoundingStorage, readSafeHistory } from "./activation-relayer";
import { EMPTY_CODE_HASH, SAFE_PROXY_RUNTIME_CODE_HASH } from "./storage-root";

const UNUSED = {
  address: getAddress("0x0fb897f2d90a3b9db7630c42ccf877bd13511870"),
  owners: ["0x891214fB2aA8C9453C699fc9509EEfF9E4Fa78DD", "0xa2F6a6AAEF18aA7cAB8E9D7493d96310B4FF3Db7", "0x5905F05C13E6B39d1374736F1d3dD3272483b9cf"] as Address[],
  threshold: 2,
  storageHash: "0xa484a0905a463fd7bb413d43148c876f8bd5a55771107f038885633d16ded3b9" as Hex,
};
const USED = {
  address: getAddress("0xac3092b8470ba8e8a97147911bdd1d1ea7f9cca7"),
  owners: ["0x0DB254712f61ceE38aC57A24E398c75de354AEe4"] as Address[],
  threshold: 1,
  storageHash: "0x4700f552047ca48e1d6c283f84af2bb9a908b166c7a27dd3ed1110ecb8cf3317" as Hex,
};
const BLOCK = BigInt(85564559);

beforeEach(() => {
  node.proofCalls = [];
  node.codeCalls = 0;
  node.codeBlocks = [];
  node.codeFails = false;
});

describe("proveFoundingStorage", () => {
  const prove = (safe: typeof UNUSED, proof: { codeHash: Hex; storageHash: Hex } | Error) => {
    node.getProof = async () => {
      if (proof instanceof Error) throw proof;
      return proof;
    };
    return proveFoundingStorage({ chainId: 42220, address: safe.address, founding: { owners: safe.owners, threshold: safe.threshold }, blockNumber: BLOCK });
  };

  it("an unused real Safe is fresh; the proof is asked at the given block with no storage keys", async () => {
    expect(await prove(UNUSED, { codeHash: SAFE_PROXY_RUNTIME_CODE_HASH, storageHash: UNUSED.storageHash })).toBe("fresh");
    expect(node.proofCalls).toEqual([{ address: UNUSED.address, storageKeys: [], blockNumber: BLOCK }]);
  });
  it("a used real Safe is used", async () => {
    expect(await prove(USED, { codeHash: SAFE_PROXY_RUNTIME_CODE_HASH, storageHash: USED.storageHash })).toBe("used");
  });
  it("the right root behind other code is not fresh", async () => {
    expect(await prove(UNUSED, { codeHash: `0x${"ab".repeat(32)}`, storageHash: UNUSED.storageHash })).toBe("used");
  });
  it("no code is absent; another founding set's root is used", async () => {
    expect(await prove(UNUSED, { codeHash: EMPTY_CODE_HASH, storageHash: UNUSED.storageHash })).toBe("absent");
    expect(await prove({ ...UNUSED, threshold: 3 }, { codeHash: SAFE_PROXY_RUNTIME_CODE_HASH, storageHash: UNUSED.storageHash })).toBe("used");
  });
  // A missing account on geth-style nodes (op-geth, some forno backends):
  // codeHash and storageHash all zero. The code at the same block decides.
  const ZERO = `0x${"0".repeat(64)}` as Hex;
  it("an all-zero proof with no code at that block is absent", async () => {
    node.created = BLOCK + BigInt(1); // no code at BLOCK
    expect(await prove(UNUSED, { codeHash: ZERO, storageHash: ZERO })).toBe("absent");
    expect(node.codeBlocks).toEqual([BLOCK]);
  });
  it("an all-zero proof with code at that block is used, never fresh", async () => {
    node.created = BigInt(0);
    expect(await prove(UNUSED, { codeHash: ZERO, storageHash: ZERO })).toBe("used");
    expect(await prove(UNUSED, { codeHash: ZERO, storageHash: UNUSED.storageHash })).toBe("used");
    expect(node.codeBlocks).toEqual([BLOCK, BLOCK]);
  });
  it("an all-zero proof whose code cannot be read: cannot verify", async () => {
    node.codeFails = true;
    await expect(prove(UNUSED, { codeHash: ZERO, storageHash: ZERO })).rejects.toMatchObject({ code: "relayer_failed" });
  });
  it("a node without eth_getProof: unavailable", async () => {
    expect(await prove(UNUSED, new Error("the method eth_getProof does not exist/is not available"))).toBe("unavailable");
  });
});

describe("readSafeHistory creation block (L8)", () => {
  it("is cached only once the SafeSetup event was found in that block", async () => {
    const a = getAddress("0x00000000000000000000000000000000000c0de1");
    node.head = BigInt(1000);
    node.created = BigInt(700);
    node.setupAt = BigInt(0); // a lagging node: code, but no SafeSetup there
    await readSafeHistory(42220, a);
    const first = node.codeCalls;
    expect(first).toBeGreaterThan(0);
    node.setupAt = BigInt(700);
    expect(await readSafeHistory(42220, a)).toHaveLength(1);
    expect(node.codeCalls).toBeGreaterThan(first); // searched again: not cached
    const second = node.codeCalls;
    await readSafeHistory(42220, a);
    expect(node.codeCalls).toBe(second); // now cached
  });
});
