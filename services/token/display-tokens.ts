// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { cache } from "react";
import { getAddress } from "viem";

import { prisma } from "@/services/db/prisma";

import {
  customTokenKey,
  enabledExtraTokens,
  type BalanceDisplaySettings,
  type ExtraToken,
} from "./extra-tokens";

// Every balance a fund shows next to its fund token on the Accounts pages:
// the built-in extra tokens it toggled on (xDAI / EURe, registry order), then
// the custom ERC-20s it registered (FundDisplayToken, oldest first). One list
// feeds the balance lines, the Safe history and the Safe transfer picker.
// Lists are per chain: the fund's token chain unless a Safe lives on another
// one (Celo).

export type DisplayTokensFund = BalanceDisplaySettings & { id: string };

// Cached on primitives so callers passing different fund objects (the host
// fund, a `display` subset) still share one query per request.
const loadDisplayTokens = cache(
  async (
    fundId: string,
    chainId: number,
    showNativeBalance: boolean,
    showEureBalance: boolean,
  ): Promise<ExtraToken[]> => {
    const builtIns = enabledExtraTokens({
      tokenChainId: chainId,
      showNativeBalance,
      showEureBalance,
    });
    const rows = await prisma.fundDisplayToken.findMany({
      where: { fundId, chainId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { address: true, symbol: true, decimals: true },
    });
    return [
      ...builtIns,
      ...rows.map(
        (r): ExtraToken => ({
          key: customTokenKey(r.address),
          symbol: r.symbol,
          decimals: r.decimals,
          address: getAddress(r.address),
        }),
      ),
    ];
  },
);

/**
 * The fund's display tokens on one chain: enabled built-ins first, then its
 * custom tokens of that chain.
 */
export function getDisplayTokens(
  fund: DisplayTokensFund,
  chainId: number = fund.tokenChainId,
): Promise<ExtraToken[]> {
  return loadDisplayTokens(
    fund.id,
    chainId,
    fund.showNativeBalance,
    fund.showEureBalance,
  );
}

export type CustomDisplayToken = {
  id: string;
  address: string; // checksummed
  symbol: string;
  name: string;
  decimals: number;
};

/**
 * The fund's registered custom tokens, oldest first (Settings → Token): those
 * of one chain, or all of them when no chain is given.
 */
export async function listCustomDisplayTokens(
  fundId: string,
  chainId?: number,
): Promise<CustomDisplayToken[]> {
  return prisma.fundDisplayToken.findMany({
    where: { fundId, chainId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, address: true, symbol: true, name: true, decimals: true },
  });
}
