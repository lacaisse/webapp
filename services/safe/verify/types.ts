// SPDX-License-Identifier: AGPL-3.0-or-later

// Isomorphic check that a stored Safe transaction is what its proposal says
// (server before signing and executing, browser before the ceremony). The
// server and the browser decode the same raw fields with this one module.
// A mismatch or an unknown call blocks Sign and execution; Reject stays possible.
//
// Interface shared with the browser check; rules per kind in check.ts.

import type { JsonCowOrder } from "@/services/convert/cow-order";
import type { Address, Hex } from "@/services/safe/types";

/** The fields that make up the safeTxHash (gas fields are always zero here). */
export type RawSafeTx = {
  chainId: number;
  safeAddress: Address;
  to: Address;
  value: string; // wei, decimal string
  data: Hex;
  operation: 0 | 1;
  nonce: number;
};

export type DecodedCall =
  | { type: "native_transfer"; to: Address; value: string }
  | { type: "erc20_transfer"; token: Address; to: Address; units: string }
  | { type: "erc20_approve"; token: Address; spender: Address; units: string }
  | { type: "add_owner"; owner: Address; threshold: number }
  | { type: "remove_owner"; owner: Address; threshold: number }
  | { type: "swap_owner"; oldOwner: Address; newOwner: Address }
  | { type: "change_threshold"; threshold: number }
  | { type: "reject" } // to = Safe, value 0, no data
  | { type: "cow_presign"; settlement: Address; uid: Hex }
  | { type: "wxdai_withdraw"; units: string }
  | { type: "wxdai_deposit"; value: string }
  | { type: "bread_mint"; receiver: Address; value: string }
  | { type: "bread_burn"; units: string; receiver: Address }
  | { type: "unknown"; to: Address; value: string; data: Hex };

export type DecodedSafeTx = {
  safeTxHash: Hex;
  domainHash: Hex;
  messageHash: Hex;
  batch: boolean; // operation 1 through MultiSendCallOnly
  calls: DecodedCall[];
};

/** What the check needs besides the row: known tokens and the fund's CoW orders. */
export type TxContext = {
  // address null = native. `key` is the transfer token key the summary names
  // ("fund", "native", "eure", "custom:<lowercased address>"); symbol is display only.
  tokens: { address: Address | null; symbol: string; decimals: number; key?: string }[];
  orders: JsonCowOrder[];
  // Tokens whose decimals could not be read now (RPC failure): left out of
  // `tokens`. A failed check of a transaction involving one of them is not a
  // verdict (verify/context-rule.ts). Absent = none.
  unreadable?: { key: string; address: Address }[];
};

export type TxMismatch =
  | "hash"
  | "operation"
  | "unknown_call"
  | "kind"
  | "recipient"
  | "amount"
  | "token"
  | "owner"
  | "threshold"
  | "order";

export type TxCheck =
  | { ok: true; decoded: DecodedSafeTx }
  | { ok: false; reason: TxMismatch; decoded: DecodedSafeTx | null };

// Implementations: decode.ts (strict decoder + hashes) and check.ts (one rule per kind).
export { decodeSafeTx } from "./decode";
export { checkSafeTx } from "./check";
