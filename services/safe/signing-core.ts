// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Host-neutral signing core: used by the fund pages today and by the signing
// host later. Reads no host or fund header; both functions check for
// themselves that the user is an ADMIN of the Safe's fund, the Safe is
// active, the transaction is PENDING and its TxCheck is ok.
//
// Interface fixed by plan lc2 (stage 0). Bodies: worker safe-actions.

import type { FundSafeTxKind } from "@/services/db/generated/enums";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import type { Hex } from "@/services/safe/types";
import type { RawSafeTx, TxContext } from "@/services/safe/verify/types";

export type SignableTx = {
  transactionId: string;
  raw: RawSafeTx;
  safeTxHash: Hex;
  kind: FundSafeTxKind;
  ctx: TxContext;
  key: SigningPasskeyHandle; // the handle's rpId comes from the row
  fundDomain: string;
};

export async function prepareSigning(a: { userId: string; transactionId: string }): Promise<SignableTx> {
  void a;
  throw new Error("prepareSigning: not implemented yet");
}

export async function submitSignature(a: {
  userId: string;
  transactionId: string;
  response: unknown;
  expectedOrigin: string;
}): Promise<{ executed: boolean; txHash: Hex | null }> {
  void a;
  throw new Error("submitSignature: not implemented yet");
}
