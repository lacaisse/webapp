// SPDX-License-Identifier: AGPL-3.0-or-later
import { encodeAbiParameters, getAddress, keccak256, toRlp, type Address, type Hex } from "viem";

// Storage root of a Safe that nothing has run in since its setup.
//
// An account's storage is a secure Merkle Patricia trie: key keccak256(slot),
// value RLP(the slot's value without leading zero bytes); zero slots are not
// in it. eth_getProof returns its root (storageHash). A Safe 1.4.1 proxy
// right after setup(owners, threshold, to = 0, data = "", fallbackHandler,
// paymentToken = 0, payment = 0, paymentReceiver = 0) holds exactly:
//   slot 0            singleton (SafeProxy's masterCopy)
//   modules[0x1]      0x1 (the empty module list's sentinel)
//   owners[0x1]       owners[0], owners[i] -> owners[i + 1], owners[last] -> 0x1
//   slot 3            owner count
//   slot 4            threshold
//   FALLBACK slot     fallback handler
// (mappings modules and owners are at slots 1 and 2; nonce at slot 5 stays 0;
// no guard, no signedMessages, no approvedHashes at slot 8). Whatever is
// still in storage and differs from that, a hidden module, a guard, an
// approved hash still set, other owners or another threshold, gives another
// root. It shows the storage NOW, not its past: a zero slot is not in the
// trie, so an execution that wrote all its slots back to zero (the nonce
// included) leaves the same root, and what it did outside the Safe's
// storage (an ERC-20 allowance, held by the token) is not in it at all. The
// caller reads the logs for that (activation.ts, freshOrHistory).

export const EMPTY_TRIE_ROOT: Hex = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";
export const EMPTY_CODE_HASH: Hex = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
/** keccak256 of SafeProxy 1.4.1's runtime code (171 bytes, the same for every proxy of the factory). */
export const SAFE_PROXY_RUNTIME_CODE_HASH: Hex = "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c";

const SENTINEL: Address = "0x0000000000000000000000000000000000000001";
// keccak256("fallback_manager.handler.address")
const FALLBACK_HANDLER_SLOT: Hex = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";

type Nibbles = number[];
type Node = Hex | Node[];

function nibbles(bytes: Hex): Nibbles {
  return [...bytes.slice(2).toLowerCase()].map((c) => parseInt(c, 16));
}

/** Hex-prefix encoding of a key part (yellow paper appendix C). */
function hexPrefix(path: Nibbles, leaf: boolean): Hex {
  const odd = path.length % 2 === 1;
  const flag = (leaf ? 2 : 0) + (odd ? 1 : 0);
  const all = odd ? [flag, ...path] : [flag, 0, ...path];
  return `0x${all.map((n) => n.toString(16)).join("")}`;
}

/** A child as its parent holds it: the node itself when its RLP is under 32 bytes, else its hash. */
function reference(node: Node): Node {
  const rlp = toRlp(node as never);
  return (rlp.length - 2) / 2 < 32 ? node : keccak256(rlp);
}

function build(items: [Nibbles, Hex][]): Node {
  if (items.length === 1) return [hexPrefix(items[0][0], true), items[0][1]];
  const shortest = Math.min(...items.map(([k]) => k.length));
  let p = 0;
  while (p < shortest && items.every(([k]) => k[p] === items[0][0][p])) p++;
  if (p > 0) {
    return [hexPrefix(items[0][0].slice(0, p), false), reference(build(items.map(([k, v]) => [k.slice(p), v])))];
  }
  const branch: Node[] = [];
  for (let n = 0; n < 16; n++) {
    const below = items.filter(([k]) => k.length > 0 && k[0] === n).map(([k, v]) => [k.slice(1), v] as [Nibbles, Hex]);
    branch.push(below.length > 0 ? reference(build(below)) : "0x");
  }
  const here = items.filter(([k]) => k.length === 0);
  if (here.length > 1) throw new Error("duplicate key");
  branch.push(here.length === 1 ? here[0][1] : "0x");
  return branch;
}

/** Root of a Merkle Patricia trie over raw keys and values (empty values are absent). */
export function trieRoot(entries: [key: Hex, value: Hex][]): Hex {
  const items = entries.filter(([, v]) => v !== "0x").map(([k, v]) => [nibbles(k), v] as [Nibbles, Hex]);
  const keys = new Set(items.map(([k]) => k.join(",")));
  if (keys.size !== items.length) throw new Error("duplicate key");
  if (items.length === 0) return EMPTY_TRIE_ROOT;
  return keccak256(toRlp(build(items) as never));
}

function minimalBytes(value: bigint): Hex {
  if (value === BigInt(0)) return "0x";
  const h = value.toString(16);
  return `0x${h.length % 2 ? "0" : ""}${h}`;
}

/** Storage root from slot -> value (32-byte slots, values as numbers). */
export function storageRoot(slots: Map<Hex, bigint>): Hex {
  return trieRoot(
    [...slots.entries()]
      .filter(([, v]) => v !== BigInt(0))
      .map(([slot, v]) => [keccak256(slot), toRlp(minimalBytes(v))] as [Hex, Hex]),
  );
}

const word = (n: bigint | number): Hex => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const mapSlot = (key: Address, slot: number): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [key, BigInt(slot)]));

/** The storage of a Safe right after setup with `owners` (in setup order), nothing else run. */
export function freshSafeStorage(a: {
  singleton: Address;
  owners: readonly Address[];
  threshold: number;
  fallbackHandler: Address;
}): Map<Hex, bigint> {
  const slots = new Map<Hex, bigint>();
  slots.set(word(0), BigInt(getAddress(a.singleton)));
  slots.set(mapSlot(SENTINEL, 1), BigInt(SENTINEL));
  let prev = SENTINEL;
  for (const owner of a.owners) {
    slots.set(mapSlot(prev, 2), BigInt(getAddress(owner)));
    prev = getAddress(owner);
  }
  slots.set(mapSlot(prev, 2), BigInt(SENTINEL));
  slots.set(word(3), BigInt(a.owners.length));
  slots.set(word(4), BigInt(a.threshold));
  slots.set(FALLBACK_HANDLER_SLOT, BigInt(getAddress(a.fallbackHandler)));
  return slots;
}

export function freshSafeStorageRoot(a: Parameters<typeof freshSafeStorage>[0]): Hex {
  return storageRoot(freshSafeStorage(a));
}
