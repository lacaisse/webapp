// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Loads the TxContext (known tokens, the conversion's CoW orders) that
// checkSafeTx needs for one transaction.
//
// Interface fixed by plan lc2 (stage 0). Body: worker verify-core.

import type { TxContext } from "./types";

export async function txContextFor(a: {
  fundId: string;
  chainId: number;
  conversionId: string | null;
}): Promise<TxContext> {
  void a;
  throw new Error("txContextFor: not implemented yet");
}
