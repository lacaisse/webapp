// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the address of a passkey signer proxy, computed offline
// (CREATE2 by SafeWebAuthnSignerFactory, salt 0) from the public key and the
// P-256 verifiers, so neither the server nor the browser trusts a stored or
// RPC-returned address. No server-only, no DB, no fetch.
//
// The factory address comes from the per-chain config (config.ts
// SAFE_PASSKEY_CONTRACTS_BY_CHAIN). The proxy's creation code and the signer
// singleton are properties of the factory build, so they are looked up by the
// factory's address: a chain that uses the same factory (same address, same
// bytecode, as Safe deploys it deterministically) needs no entry here.

import { concat, encodeAbiParameters, getAddress, getCreate2Address, keccak256, pad } from "viem";

import { safePasskeyContractsFor } from "@/services/safe/config";
import { SafeError, type Address, type Hex } from "@/services/safe/types";

export type PasskeySignerFactoryBuild = {
  /** SafeWebAuthnSignerFactory.SINGLETON() */
  singleton: Address;
  /** type(SafeWebAuthnSignerProxy).creationCode, without constructor arguments */
  proxyCreationCode: Hex;
};

// Safe passkey module v0.2.1, SafeWebAuthnSignerFactory. The creation code is
// cut from the factory's runtime code (437 bytes from byte 1653); its keccak is
// pinned in signer-address.test.ts together with known answers of getSigner.
const PROXY_CREATION_CODE_V0_2_1 = ("0x" +
    "610100346100ad57601f6101b538819003918201601f19168301916001600160401b038311848410176100b257808492" +
    "6080946040528339810103126100ad578051906001600160a01b03821682036100ad5760208101516040820151606090" +
    "920151926001600160b01b03841684036100ad5760805260a05260c05260e05260405160ec90816100c9823960805181" +
    "6082015260a05181604d015260c051816027015260e0518160010152f35b600080fd5b634e487b7160e01b6000526041" +
    "60045260246000fdfe7f000000000000000000000000000000000000000000000000000000000000000060b63601527f" +
    "000000000000000000000000000000000000000000000000000000000000000060a03601527f00000000000000000000" +
    "0000000000000000000000000000000000000000000036608001523660006080376000806056360160807f0000000000" +
    "0000000000000000000000000000000000000000000000000000005af43d600060803e60b1573d6080fd5b3d6080f3fe" +
    "a26469706673582212201660515548d15702d720bbc046b457ca85e941a4559ab9f9518488e4c82e5ee964736f6c6343" +
    "00081a0033") as Hex;

export const PASSKEY_SIGNER_FACTORY_BUILDS: Record<string, PasskeySignerFactoryBuild> = {
  // lower-case factory address
  "0x1d31f259ee307358a26dfb23eb365939e8641195": {
    singleton: "0x4E27b51350e6c2083EE19011120F50DAfEc5CA50",
    proxyCreationCode: PROXY_CREATION_CODE_V0_2_1,
  },
};

const UINT176_MAX = (BigInt(1) << BigInt(176)) - BigInt(1);
const UINT256_MAX = (BigInt(1) << BigInt(256)) - BigInt(1);

/** The factory and its build for a chain. Throws unsupported_chain when the chain or factory is unknown. */
export function passkeySignerFactoryFor(chainId: number): { factory: Address } & PasskeySignerFactoryBuild {
  const { signerFactory } = safePasskeyContractsFor(chainId);
  const build = PASSKEY_SIGNER_FACTORY_BUILDS[signerFactory.toLowerCase()];
  if (!build) {
    throw new SafeError(
      "unsupported_chain",
      `No known passkey signer factory build for ${signerFactory} (chain ${chainId})`,
    );
  }
  return { factory: getAddress(signerFactory), ...build };
}

/**
 * The proxy's init code for (x, y, verifiers): creation code followed by
 * abi.encode(singleton, x, y, verifiers). Running it (an eth_call without
 * `to`) yields the runtime code a correct proxy at the derived address has.
 */
export function passkeySignerInitCode(a: { chainId: number; x: bigint; y: bigint; verifiers: bigint }): Hex {
  if (a.x < BigInt(0) || a.x > UINT256_MAX || a.y < BigInt(0) || a.y > UINT256_MAX) {
    throw new Error("Passkey public key coordinate out of range");
  }
  if (a.verifiers < BigInt(0) || a.verifiers > UINT176_MAX) {
    throw new Error("Passkey verifiers out of range");
  }
  const { singleton, proxyCreationCode } = passkeySignerFactoryFor(a.chainId);
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint176" }],
    [singleton, a.x, a.y, a.verifiers],
  );
  return concat([proxyCreationCode, args]);
}

export function derivePasskeySignerAddress(a: {
  chainId: number;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Address {
  const { factory } = passkeySignerFactoryFor(a.chainId);
  return getCreate2Address({
    from: factory,
    salt: pad("0x00", { size: 32 }),
    bytecodeHash: keccak256(passkeySignerInitCode(a)),
  });
}
