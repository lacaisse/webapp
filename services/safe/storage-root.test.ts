// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";

import {
  EMPTY_CODE_HASH,
  EMPTY_TRIE_ROOT,
  SAFE_PROXY_RUNTIME_CODE_HASH,
  freshSafeStorage,
  freshSafeStorageRoot,
  storageRoot,
  trieRoot,
} from "./storage-root";

// Known answers, no network: the Ethereum trie test vectors (ethereum/tests
// TrieTests, raw keys) and five real Safe 1.4.1 proxies on Celo read with
// eth_getProof(address, []) on forno.celo.org at block 85564559.

const s = (x: string) => stringToHex(x);

describe("trieRoot (Ethereum trie test vectors)", () => {
  it("empty", () => {
    expect(trieRoot([])).toBe(EMPTY_TRIE_ROOT);
    expect(keccak256("0x")).toBe(EMPTY_CODE_HASH);
  });
  it.each([
    ["dogs", [["doe", "reindeer"], ["dog", "puppy"], ["dogglesworth", "cat"]], "0x8aad789dff2f538bca5d8ea56e8abe10f4c7ba3a5dea95fea4cd6e7c3a1168d3"],
    ["puppy", [["do", "verb"], ["horse", "stallion"], ["doge", "coin"], ["dog", "puppy"]], "0x5991bb8c6514148a29db676a14ac506cd2cd5775ace63c30a4fe457715e9ac84"],
    ["foo", [["foo", "bar"], ["food", "bass"]], "0x17beaa1648bafa633cda809c90c04af50fc8aed3cb40d16efbddee6fdf63c4c3"],
    ["smallValues", [["be", "e"], ["dog", "puppy"], ["bed", "d"]], "0x3f67c7a47520f79faa29255d2d3c084a7a6df0453116ed7232ff10277a8be68b"],
    ["testy", [["test", "test"], ["te", "testy"]], "0x8452568af70d8d140f58d941338542f645fcca50094b20f3c3d8c3df49337928"],
  ] as const)("%s", (_n, pairs, root) => {
    const entries = pairs.map(([k, v]) => [s(k), s(v)] as [Hex, Hex]);
    expect(trieRoot(entries)).toBe(root);
    expect(trieRoot([...entries].reverse())).toBe(root); // order does not matter
  });
  it("hex keys", () => {
    expect(trieRoot([["0x0045", "0x0123456789"], ["0x4500", "0x9876543210"]])).toBe(
      "0x285505fcabe84badc8aa310e2aae17eddc7d120aabec8a476902c8184b3a3503",
    );
  });
  it("refuses a duplicate key", () => {
    expect(() => trieRoot([["0x01", "0x02"], ["0x01", "0x03"]])).toThrow("duplicate key");
  });
  it("zero storage slots are left out", () => {
    expect(storageRoot(new Map([["0x" + "0".repeat(64) as Hex, BigInt(0)]]))).toBe(EMPTY_TRIE_ROOT);
  });
});

const SINGLETON = getAddress("0x29fcB43b46531BcA003ddC8FCB67FFE91900C762");
const HANDLER = getAddress("0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99");

/** Real Celo Safes: owners in setup order (SafeSetup event), storageHash and codeHash from eth_getProof at block 85564559. */
const REAL_CELO_SAFES: {
  address: Address;
  owners: Address[];
  threshold: number;
  nonce: number;
  storageHash: Hex;
  codeHash: Hex;
}[] = [
  {
    address: getAddress("0xb34bacf9662a2ac2b7874a66e22d8b0ecb5dfe33"),
    owners: ["0x0C5ab028280E4E9a238e50A8B6659aEc5A032A6b", "0x73a8766b4aA24d9254230731A409A2f256b3e0E4", "0xd9Db449aa2aa6d5815702D48b952b0E9c18BC51D"],
    threshold: 3, nonce: 0,
    storageHash: "0x92059debb0fa0cc65374f8c0699289a8c48f2c3eae33bc5bcc9f7364d35abdd8",
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  },
  {
    address: getAddress("0x0fb897f2d90a3b9db7630c42ccf877bd13511870"),
    owners: ["0x891214fB2aA8C9453C699fc9509EEfF9E4Fa78DD", "0xa2F6a6AAEF18aA7cAB8E9D7493d96310B4FF3Db7", "0x5905F05C13E6B39d1374736F1d3dD3272483b9cf"],
    threshold: 2, nonce: 0,
    storageHash: "0xa484a0905a463fd7bb413d43148c876f8bd5a55771107f038885633d16ded3b9",
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  },
  {
    address: getAddress("0x8e6eb97a4a2318346508b1eed4c9e73716f47c34"),
    owners: ["0xF3Ad97364bcCC3eA0582Ede58C363888f8C4ec85", "0xe124a98F01A724A027CB10cd4466d8Cc3E2B4520", "0x1D44ef93B1EF7b02bA26d4c12569616C90d69266"],
    threshold: 2, nonce: 0,
    storageHash: "0x9b397c533de50d4a3bbe9603292c18b39042250075360337a80abe1f98b16069",
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  },
  {
    address: getAddress("0xac3092b8470ba8e8a97147911bdd1d1ea7f9cca7"),
    owners: ["0x0DB254712f61ceE38aC57A24E398c75de354AEe4"],
    threshold: 1, nonce: 1,
    storageHash: "0x4700f552047ca48e1d6c283f84af2bb9a908b166c7a27dd3ed1110ecb8cf3317",
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  },
  {
    address: getAddress("0x63887d89b21fd25a341d77f818e2682011c28eb3"),
    owners: ["0x0DB254712f61ceE38aC57A24E398c75de354AEe4"],
    threshold: 1, nonce: 1,
    storageHash: "0x4700f552047ca48e1d6c283f84af2bb9a908b166c7a27dd3ed1110ecb8cf3317",
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  },
];

describe("freshSafeStorageRoot against real Celo Safes", () => {
  it.each(REAL_CELO_SAFES.map((x) => [x.address, x] as const))("%s", (_a, safe) => {
    const root = freshSafeStorageRoot({ singleton: SINGLETON, owners: safe.owners, threshold: safe.threshold, fallbackHandler: HANDLER });
    // unused (nonce 0): exactly the setup's storage; used: never equal
    expect(root === safe.storageHash).toBe(safe.nonce === 0);
    expect(safe.codeHash).toBe(SAFE_PROXY_RUNTIME_CODE_HASH);
  });

  it("the used ones equal the setup's storage with nonce 1 (nothing hidden besides)", () => {
    for (const safe of REAL_CELO_SAFES.filter((x) => x.nonce === 1)) {
      const slots = freshSafeStorage({ singleton: SINGLETON, owners: safe.owners, threshold: safe.threshold, fallbackHandler: HANDLER });
      slots.set(`0x${"5".padStart(64, "0")}`, BigInt(1));
      expect(storageRoot(slots)).toBe(safe.storageHash);
    }
  });

  it("owner order, threshold, handler and a hidden module each change the root", () => {
    const [safe] = REAL_CELO_SAFES;
    const base = { singleton: SINGLETON, owners: safe.owners, threshold: safe.threshold, fallbackHandler: HANDLER };
    expect(freshSafeStorageRoot(base)).toBe(safe.storageHash);
    expect(freshSafeStorageRoot({ ...base, owners: [...safe.owners].reverse() })).not.toBe(safe.storageHash);
    expect(freshSafeStorageRoot({ ...base, threshold: 2 })).not.toBe(safe.storageHash);
    expect(freshSafeStorageRoot({ ...base, fallbackHandler: SINGLETON })).not.toBe(safe.storageHash);
    const hidden = freshSafeStorage(base);
    hidden.set(keccak256(`0x${"ca11".padStart(64, "0")}${"1".padStart(64, "0")}`), BigInt(1));
    expect(storageRoot(hidden)).not.toBe(safe.storageHash);
  });
});
