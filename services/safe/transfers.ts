// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { isAddress } from "viem";

import { formatTokenAmount } from "@/services/alchemy/format";
import {
  listTransfersForAccount,
  type AlchemyTransfer,
} from "@/services/alchemy/transfers";
import type {
  AccountTransfer,
  AccountTransfersPage,
} from "@/services/token-account/transfers";
import { getDisplayTokens } from "@/services/token/display-tokens";
import { getAnnotations } from "@/services/transaction-annotation/annotate";

import { CELO_CHAIN_ID, CELO_TOKEN_ADDRESS } from "./config";

// A Safe's on-chain history, the way a holder reads an account: every move of
// the fund token in or out of the Safe, plus xDAI / EURe when the fund shows
// those balances (Settings → Token). A Safe on another chain lists that
// chain's display tokens instead (Celo: CELO and the fund's Celo tokens). Same
// row shape and block cursor as a named account's history (services/token-account/transfers.ts), so the
// accounts TransfersTable renders it; each row also carries its own symbol,
// since one page mixes assets.

export type SafeTransfer = AccountTransfer & { symbol: string | null };

export type SafeTransfersPage = AccountTransfersPage & {
  transfers: SafeTransfer[];
};

const PAGE_SIZE = 25;

// Fund row subset the loader needs.
export type SafeTransfersFund = {
  tokenChainId: number | null;
  tokenAddress: string | null;
  tokenDecimals: number | null;
  tokenSymbol: string | null;
  showNativeBalance: boolean;
  showEureBalance: boolean;
};

type AssetInfo = { symbol: string | null; decimals: number | null };

/**
 * One page of the Safe's transfers on its chain: the display tokens of that
 * chain (built-ins and custom, getDisplayTokens), plus the fund token when it
 * is the fund's token chain. An undeployed Safe (its address is a `pending:`
 * placeholder) or a fund with nothing to read yields an empty page. Throws on
 * RPC failure — callers degrade.
 */
export async function loadSafeTransfers(
  fundId: string,
  fund: SafeTransfersFund,
  safeAddress: string,
  cursor: string | null,
  // The Safe's chain.
  chainId: number | null = fund.tokenChainId,
): Promise<SafeTransfersPage> {
  const empty: SafeTransfersPage = { transfers: [], nextCursor: null };
  if (chainId == null || !isAddress(safeAddress, { strict: false })) return empty;

  const extras = await getDisplayTokens(
    {
      id: fundId,
      tokenChainId: fund.tokenChainId ?? chainId,
      showNativeBalance: fund.showNativeBalance,
      showEureBalance: fund.showEureBalance,
    },
    chainId,
  );

  // lowercased contract → symbol / decimals; native under its own entry.
  const byContract = new Map<string, AssetInfo>();
  if (fund.tokenAddress && chainId === fund.tokenChainId) {
    byContract.set(fund.tokenAddress.toLowerCase(), {
      symbol: fund.tokenSymbol,
      decimals: fund.tokenDecimals,
    });
  }
  // CELO moved through its ERC-20 face (transfer() on the token contract)
  // shows up under the contract, not as a native row: read both.
  const celoContract =
    chainId === CELO_CHAIN_ID ? CELO_TOKEN_ADDRESS.toLowerCase() : null;
  if (celoContract) byContract.set(celoContract, { symbol: "CELO", decimals: 18 });
  let native: AssetInfo | null = null;
  for (const tok of extras) {
    const info = { symbol: tok.symbol, decimals: tok.decimals };
    // The fund token keeps its own entry if a custom token ever duplicates it.
    if (tok.address) {
      const contract = tok.address.toLowerCase();
      if (!byContract.has(contract)) byContract.set(contract, info);
    } else {
      native = info;
    }
  }
  if (byContract.size === 0 && !native) return empty;

  const res = await listTransfersForAccount({
    chainId,
    contractAddresses: [...byContract.keys()],
    includeNative: native != null,
    account: safeAddress,
    pageSize: PAGE_SIZE,
    cursor,
  });

  const annotations = await getAnnotations(
    fundId,
    res.transfers.map((tr) => tr.hash),
  );

  const self = safeAddress.toLowerCase();
  // Every execTransaction the relayer sends is a zero-value native call to
  // the Safe, which Alchemy reports as an "external" transfer of 0 xDAI. That
  // is plumbing, not money moving, so native rows with no value are dropped.
  const nonZero = res.transfers.filter(
    (tr) => !(tr.contractAddress == null && isZeroHex(tr.rawValue)),
  );
  const moved = celoContract ? dropCeloMirrors(nonZero, celoContract) : nonZero;
  const transfers: SafeTransfer[] = moved.map((tr) => {
    const from = tr.from.toLowerCase();
    const to = tr.to.toLowerCase();
    const direction =
      from === self && to === self ? "self" : from === self ? "out" : "in";
    // Known asset first; otherwise whatever Alchemy says it is.
    const known =
      tr.contractAddress == null ? native : byContract.get(tr.contractAddress);
    const symbol = known?.symbol ?? tr.asset;
    const decimals = known?.decimals ?? tr.decimals;
    return {
      uniqueId: tr.uniqueId,
      hash: tr.hash,
      from: tr.from,
      to: tr.to,
      value: formatTokenAmount(tr.rawValue, decimals),
      direction,
      timestamp: tr.blockTimestamp,
      annotation: annotations.get(tr.hash.toLowerCase()) ?? null,
      symbol,
    };
  });

  return { transfers, nextCursor: res.nextPageKey };
}

// The same CELO move can be reported twice, as a native row and as a transfer
// of the token contract: keep the native one. Each native row cancels at most
// one mirror, so two equal payments in one transaction both stay.
function dropCeloMirrors(
  transfers: AlchemyTransfer[],
  celoContract: string,
): AlchemyTransfer[] {
  const key = (tr: AlchemyTransfer) =>
    [tr.hash, tr.from, tr.to, BigInt(tr.rawValue)].join("|").toLowerCase();
  const natives = new Map<string, number>();
  for (const tr of transfers) {
    if (tr.contractAddress != null) continue;
    natives.set(key(tr), (natives.get(key(tr)) ?? 0) + 1);
  }
  return transfers.filter((tr) => {
    if (tr.contractAddress !== celoContract) return true;
    const left = natives.get(key(tr)) ?? 0;
    if (left === 0) return true;
    natives.set(key(tr), left - 1);
    return false;
  });
}

function isZeroHex(hex: string): boolean {
  try {
    return BigInt(hex) === BigInt(0);
  } catch {
    return false;
  }
}
