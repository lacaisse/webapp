// SPDX-License-Identifier: AGPL-3.0-or-later
// Print the address of the relayer, the account that pays gas, from
// SAFE_RELAYER_PRIVATE_KEY. One line: the address, never the key.
//
//   SAFE_RELAYER_PRIVATE_KEY=… npx tsx scripts/relayer-address.ts
//
// The key is read as services/safe/relayer.ts reads it (that module is
// `server-only` and won't load here).

import "dotenv/config";

import { privateKeyToAccount } from "viem/accounts";

function addressFromEnv(): string | null {
  const raw = process.env.SAFE_RELAYER_PRIVATE_KEY?.trim() ?? "";
  const hex = raw.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  try {
    return privateKeyToAccount(`0x${hex}`).address;
  } catch {
    // 64 hex characters outside the curve's range. The library's message is
    // not printed.
    return null;
  }
}

const address = addressFromEnv();
if (address) {
  console.log(address);
} else {
  console.error("SAFE_RELAYER_PRIVATE_KEY is not set or is not a valid private key.");
  process.exitCode = 1;
}
