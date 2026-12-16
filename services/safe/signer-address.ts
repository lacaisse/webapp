// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic: the address of a passkey signer proxy, computed offline
// (CREATE2 by SafeWebAuthnSignerFactory, salt 0) from the public key and the
// P-256 verifiers, so neither the server nor the browser trusts a stored or
// RPC-returned address.
//
// Interface fixed by plan lc2 (stage 0). Body: worker signer-keys.

import type { Address } from "@/services/safe/types";

export function derivePasskeySignerAddress(a: {
  chainId: number;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Address {
  void a;
  throw new Error("derivePasskeySignerAddress: not implemented yet");
}
