// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the Safe's address recomputed from its own setup, offline. On
// its own this proves only that the row is consistent; the server's seal
// (address-seal.ts) is what ties the row to what La Caisse deployed or an
// owner confirmed.
//
// SafeProxyFactory.createProxyWithNonce deploys at CREATE2(factory,
// keccak(keccak(setup call) ‖ saltNonce), keccak(proxy creation code ‖
// singleton)). Recomputing it with OUR canonical setup call (the owners in
// deployment order, the threshold, no module setup call, the canonical
// fallback handler, no refund) proves the address belongs to a Safe created
// with exactly those owners and nothing else in its setup. No RPC: the proxy
// creation code is kept here and pinned by its hash per chain (config.ts).

import { keccak_256 } from "@noble/hashes/sha3.js";
import { encodeAbiParameters, getAddress, hexToBytes, keccak256, toFunctionSelector } from "viem";

import { safeContractsFor } from "@/services/safe/config";
import { predictSafeAddress, safeSetupData } from "@/services/safe/safe-tx";
import { SafeError, type Address, type Hex } from "@/services/safe/types";

// SafeProxyFactory 1.4.1 `proxyCreationCode()` (type(SafeProxy).creationCode),
// 486 bytes, read from the canonical factory on Gnosis. Run with the SafeL2
// singleton it gives the runtime code of the Safes that factory created
// (checked against one on chain, 2026-12-17).
export const SAFE_PROXY_CREATION_CODE_1_4_1 = ("0x" +
  "608060405234801561001057600080fd5b506040516101e63803806101e6833981810160405260208110156100335760" +
  "0080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ff" +
  "ffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000" +
  "000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191" +
  "505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff0219169083" +
  "73ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ff" +
  "ffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000" +
  "000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e600081" +
  "14156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a" +
  "82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e2061646472657373207072" +
  "6f7669646564") as Hex;

const CREATION_CODES: Hex[] = [SAFE_PROXY_CREATION_CODE_1_4_1];

/** The proxy creation code for a chain: the kept bytes whose hash the config pins. */
export function safeProxyCreationCodeFor(chainId: number): Hex {
  const pinned = safeContractsFor(chainId).proxyCreationCodeHash.toLowerCase();
  const code = CREATION_CODES.find((c) => codeHash(c) === pinned);
  if (!code) throw new SafeError("config", `No proxy creation code with hash ${pinned} (chain ${chainId})`);
  return code;
}

const hashes = new Map<Hex, Hex>();
function codeHash(code: Hex): Hex {
  let h = hashes.get(code);
  if (!h) hashes.set(code, (h = keccak256(code)));
  return h;
}

/** Deployment order of the owners: ascending address (as proposals.ts deploys). */
export function sortSafeOwners(addresses: readonly string[]): Address[] {
  const lc = (s: string) => s.toLowerCase();
  return addresses
    .map((a) => getAddress(a))
    .sort((x, y) => (lc(x) < lc(y) ? -1 : lc(x) > lc(y) ? 1 : 0));
}

/** The address a Safe created by La Caisse with this setup has. */
export function safeAddressFor(a: {
  chainId: number;
  saltNonce: bigint;
  owners: readonly string[];
  threshold: number;
}): Address {
  const contracts = safeContractsFor(a.chainId);
  return predictSafeAddress({
    proxyFactory: contracts.proxyFactory,
    singleton: contracts.singleton,
    initializer: safeSetupData({
      owners: sortSafeOwners(a.owners),
      threshold: BigInt(a.threshold),
      fallbackHandler: contracts.fallbackHandler,
    }),
    saltNonce: a.saltNonce,
    proxyCreationCode: safeProxyCreationCodeFor(a.chainId),
  });
}

/**
 * safeAddressFor for many setups of one chain and salt nonce (the setup
 * search): what does not depend on the owners or threshold is computed once,
 * each call builds the setup calldata in place and hashes three times. Takes
 * the owners as 20-byte arrays (hexToBytes), already sorted as safeAddressFor
 * sorts them (sortSafeOwners), and returns the lower-case address. Equal to
 * safeAddressFor (setup-search.test.ts).
 */
export function safeAddressDeriver(a: { chainId: number; saltNonce: bigint }): (sortedOwners: readonly Uint8Array[], threshold: number) => string {
  const contracts = safeContractsFor(a.chainId);
  const bytecodeHash = hexToBytes(
    keccak256(`${safeProxyCreationCodeFor(a.chainId)}${encodeAbiParameters([{ type: "address" }], [getAddress(contracts.singleton)]).slice(2)}`),
  );
  const factory = hexToBytes(getAddress(contracts.proxyFactory));
  const fallback = hexToBytes(getAddress(contracts.fallbackHandler));
  const saltWord = hexToBytes(`0x${a.saltNonce.toString(16).padStart(64, "0")}`);
  if (a.saltNonce < BigInt(0) || saltWord.length !== 32) throw new SafeError("config", "Salt nonce out of range");
  const selector = hexToBytes(SETUP_SELECTOR);
  // setup(address[] owners, uint256 threshold, address to, bytes data,
  //       address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)
  // = selector, 8 head words, then owners (length + words), then data (length 0).
  const saltBuf = new Uint8Array(64);
  saltBuf.set(saltWord, 32);
  const create2 = new Uint8Array(85);
  create2[0] = 0xff;
  create2.set(factory, 1);
  create2.set(bytecodeHash, 53);
  return (owners, threshold) => {
    const n = owners.length;
    const buf = new Uint8Array(4 + 32 * 8 + 32 + 32 * n + 32);
    buf.set(selector, 0);
    word(buf, 4, 0x100); // owners at 8 words
    word(buf, 4 + 32, threshold);
    word(buf, 4 + 32 * 3, 0x100 + 32 + 32 * n); // data after the owners
    buf.set(fallback, 4 + 32 * 4 + 12);
    word(buf, 4 + 32 * 8, n);
    for (let i = 0; i < n; i++) {
      const o = owners[i]!;
      if (o.length !== 20) throw new SafeError("config", "An owner is not 20 bytes");
      buf.set(o, 4 + 32 * 9 + 32 * i + 12);
    }
    // keccak_256 directly: viem's keccak256 goes through an older, slower copy.
    saltBuf.set(keccak_256(buf), 0);
    create2.set(keccak_256(saltBuf), 21);
    const h = keccak_256(create2);
    let out = "0x";
    for (let i = 12; i < 32; i++) out += HEX[h[i]!];
    return out;
  };
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

const SETUP_SELECTOR = toFunctionSelector(
  "setup(address[],uint256,address,bytes,address,address,uint256,address)",
);

function word(buf: Uint8Array, at: number, value: number): void {
  let v = value;
  for (let i = 31; i >= 0 && v > 0; i--) {
    buf[at + i] = v & 0xff;
    v = Math.floor(v / 256);
  }
}

export type SafeAddressProof = "proven" | "differs" | "unproven";

/**
 * Whether the recorded setup gives this address back: "matches", "differs"
 * (another address, or a malformed record) or "unknown" (nothing recorded).
 */
export function setupGivesAddress(a: {
  chainId: number;
  address: string;
  saltNonce: string | bigint;
  setupOwners: readonly string[];
  setupThreshold: number | null;
}): "matches" | "differs" | "unknown" {
  if (!a.setupOwners?.length || a.setupThreshold == null) return "unknown";
  try {
    const expected = safeAddressFor({
      chainId: a.chainId,
      saltNonce: BigInt(a.saltNonce),
      owners: a.setupOwners,
      threshold: a.setupThreshold,
    });
    return expected.toLowerCase() === a.address.toLowerCase() ? "matches" : "differs";
  } catch {
    return "differs";
  }
}

/**
 * The address verdict from the setup and the server's seal
 * (services/safe/address-seal.ts):
 *   - "differs": the setup gives another address, or a seal is stored and
 *     does not match the row (rewritten, or copied from another Safe);
 *   - "proven": a valid seal (and a setup that gives the address, when one
 *     is recorded);
 *   - "unproven": no seal (Safes from before the seal, or a removed one), or
 *     the key to check it is missing. The page asks to compare the address.
 */
export function addressProofFrom(
  setup: "matches" | "differs" | "unknown",
  seal: "valid" | "invalid" | "absent" | "unavailable",
): SafeAddressProof {
  if (setup === "differs" || seal === "invalid") return "differs";
  if (seal === "valid") return "proven";
  return "unproven";
}

/** Only a proven address is offered for copying and with the deposit note. */
export function addressOfferedForDeposit(proof: SafeAddressProof): boolean {
  return proof === "proven";
}
