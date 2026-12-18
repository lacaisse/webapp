// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { revalidatePath } from "next/cache";
import { getAddress } from "viem";
import type { z } from "zod";

import { requireFundRole } from "@/services/auth/dal";
import { stepUpRequired } from "@/services/auth/step-up";
import { prisma } from "@/services/db/prisma";
import { CELO_CHAIN_ID, CELO_TOKEN_ADDRESS } from "@/services/safe/config";
import { Erc20MetadataError, readErc20Metadata } from "@/services/token/erc20-metadata";
import { EXTRA_TOKENS_BY_CHAIN } from "@/services/token/extra-tokens";
import { symbolCollides } from "@/services/token/symbol";

import {
  AddCeloTokenSchema,
  CeloEnabledSchema,
  RemoveCeloTokenSchema,
  type AddCeloTokenResult,
  type CeloSettingsResult,
} from "./celo-settings-schema";

// Celo for the fund's Safe accounts (Settings → Token): the switch, and the
// fund's custom tokens on Celo (FundDisplayToken rows with chainId 42220).

const CELO_TOKENS_MAX = 10;

function revalidate(): void {
  revalidatePath("/settings");
  // The list and the Safe pages under /accounts read the flag and the tokens.
  revalidatePath("/accounts", "layout");
}

/**
 * Turns Celo on or off for the host fund. Off also drops the activations
 * still collecting approvals; an account already active on Celo, or being
 * deployed there, stays. Turning it off needs a recent sign-in (it ends the
 * hold on old server keys, which the next sync erases); turning it on does not.
 */
export async function setCeloEnabledAction(
  input: z.infer<typeof CeloEnabledSchema>,
): Promise<CeloSettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = CeloEnabledSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.invalid_state") };

  if (parsed.data.enabled) {
    // Conditional, so turning it on twice keeps the first date.
    await prisma.fund.updateMany({
      where: { id: fund.id, celoEnabledAt: null },
      data: { celoEnabledAt: new Date() },
    });
  } else {
    const stepUp = await stepUpRequired(t);
    if (stepUp) return stepUp;
    await prisma.$transaction([
      prisma.fund.updateMany({ where: { id: fund.id }, data: { celoEnabledAt: null } }),
      prisma.fundSafe.deleteMany({
        where: { fundId: fund.id, chainId: CELO_CHAIN_ID, status: "ACTIVATING" },
      }),
    ]);
  }
  revalidate();
  return { ok: true };
}

export async function addCeloTokenAction(
  input: z.infer<typeof AddCeloTokenSchema>,
): Promise<AddCeloTokenResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = AddCeloTokenSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };
  if (!fund.celoEnabledAt) return { error: t("fund.safes.errors.celo_off") };

  const address = getAddress(parsed.data.address);
  const same = (other: string) => other.toLowerCase() === address.toLowerCase();
  // The same balance as native CELO: it would show twice.
  if (same(CELO_TOKEN_ADDRESS)) return { error: t("fund.settings.celo.nativeRefused") };

  const existing = await prisma.fundDisplayToken.findMany({
    where: { fundId: fund.id, chainId: CELO_CHAIN_ID },
    select: { address: true },
  });
  if (existing.some((row) => same(row.address))) {
    return { error: t("fund.settings.token.customTokens.errors.duplicate") };
  }
  if (existing.length >= CELO_TOKENS_MAX) {
    return {
      error: t("fund.settings.token.customTokens.errors.tooMany", { max: CELO_TOKENS_MAX }),
    };
  }

  let meta;
  try {
    meta = await readErc20Metadata(CELO_CHAIN_ID, address);
  } catch (e) {
    if (e instanceof Erc20MetadataError && e.code === "not_erc20") {
      return { error: t("fund.settings.token.customTokens.errors.notErc20") };
    }
    console.error("[settings] Celo token metadata read failed", fund.id, address, e);
    return { error: t("fund.settings.token.customTokens.errors.readFailed") };
  }
  // No second "CELO", and nothing that reads like the fund token in a signer's
  // summary (review S8).
  const builtInSymbols = (EXTRA_TOKENS_BY_CHAIN[CELO_CHAIN_ID] ?? []).map((tok) => tok.symbol);
  if (symbolCollides(meta.symbol, [fund.tokenSymbol, ...builtInSymbols])) {
    return {
      error: t("fund.settings.token.customTokens.errors.symbolCollides", { symbol: meta.symbol }),
    };
  }

  // The token list feeds the Safe checks: a change needs a recent sign-in.
  const stepUp = await stepUpRequired(t);
  if (stepUp) return stepUp;

  try {
    const token = await prisma.fundDisplayToken.create({
      data: {
        fundId: fund.id,
        chainId: CELO_CHAIN_ID,
        address: meta.address,
        symbol: meta.symbol,
        name: meta.name,
        decimals: meta.decimals,
      },
      select: { id: true, address: true, symbol: true, name: true, decimals: true },
    });
    revalidate();
    return { ok: true, token };
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") {
      return { error: t("fund.settings.token.customTokens.errors.duplicate") };
    }
    throw e;
  }
}

// Allowed while Celo is off too: it only removes a line from the lists.
export async function removeCeloTokenAction(
  input: z.infer<typeof RemoveCeloTokenSchema>,
): Promise<CeloSettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = RemoveCeloTokenSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t("fund.settings.token.customTokens.errors.notFound") };
  }
  const stepUp = await stepUpRequired(t);
  if (stepUp) return stepUp;
  // Scoped by the host fund and the chain: any other id deletes nothing.
  const res = await prisma.fundDisplayToken.deleteMany({
    where: { id: parsed.data.tokenId, fundId: fund.id, chainId: CELO_CHAIN_ID },
  });
  if (res.count === 0) {
    return { error: t("fund.settings.token.customTokens.errors.notFound") };
  }
  revalidate();
  return { ok: true };
}
