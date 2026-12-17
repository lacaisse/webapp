// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixtures for the signing page's tests (not a route, not imported by the app).

import { getAddress, parseUnits, type Hex } from "viem";

import { addOwnerWithThresholdData, buildSafeTx, erc20TransferData, safeTxHash } from "@/services/safe/safe-tx";
import type { RawSafeTx, TxContext } from "@/services/safe/verify/types";

import type { HostTx } from "./model";

export const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
export const TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
export const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
export const KEY_ADDR = getAddress("0x4b65790000000000000000000000000000004b65");

// Text a fund's admins could have typed: none of it may appear on the page.
export const TYPED = {
  label: "TYPED_RECIPIENT_LABEL",
  symbol: "TYPEDSYM",
  ownerLabel: "TYPED_OWNER_LABEL",
} as const;

export const CTX: TxContext = {
  tokens: [
    { key: "native", address: null, symbol: "xDAI", decimals: 18 },
    { key: "fund", address: TOKEN, symbol: TYPED.symbol, decimals: 6 },
  ],
  orders: [],
};

export function hashOf(raw: RawSafeTx): Hex {
  return safeTxHash({
    chainId: raw.chainId,
    safeAddress: raw.safeAddress,
    tx: buildSafeTx({
      to: raw.to,
      value: BigInt(raw.value),
      data: raw.data,
      operation: raw.operation,
      nonce: BigInt(raw.nonce),
    }),
  });
}

const transferRaw: RawSafeTx = {
  chainId: 100,
  safeAddress: SAFE,
  to: TOKEN,
  value: "0",
  data: erc20TransferData(BOB, parseUnits("12.5", 6)),
  operation: 0,
  nonce: 7,
};

const key = { credentialId: "cred-1", transports: ["internal"], address: KEY_ADDR, rpId: "sign.example.org" };

export const transferTx: HostTx = {
  transactionId: "tx1",
  raw: transferRaw,
  safeTxHash: hashOf(transferRaw),
  kind: "TOKEN_TRANSFER",
  summary: {
    kind: "TOKEN_TRANSFER",
    amount: "12.5",
    recipient: BOB,
    recipientLabel: TYPED.label,
    token: "fund",
    symbol: TYPED.symbol,
    contract: TOKEN,
  },
  ctx: CTX,
  currentThreshold: 2,
  key,
  fundDomain: "fund.example.org",
  backUrl: "https://fund.example.org/accounts/safes/s1",
};

const ownerRaw: RawSafeTx = {
  chainId: 100,
  safeAddress: SAFE,
  to: SAFE,
  value: "0",
  data: addOwnerWithThresholdData(KEY_ADDR, BigInt(2)),
  operation: 0,
  nonce: 8,
};

export const addOwnerTx: HostTx = {
  ...transferTx,
  transactionId: "tx2",
  raw: ownerRaw,
  safeTxHash: hashOf(ownerRaw),
  kind: "ADD_OWNER",
  summary: { kind: "ADD_OWNER", owner: KEY_ADDR, ownerLabel: TYPED.ownerLabel, threshold: 2, previousThreshold: 2 },
  ctx: { tokens: [], orders: [] },
};
