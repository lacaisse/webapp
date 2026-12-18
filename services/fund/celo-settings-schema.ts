// SPDX-License-Identifier: AGPL-3.0-or-later
import { isAddress } from "viem";
import { z } from "zod";

import type { REAUTH_REQUIRED } from "@/services/auth/step-up-types";

// Input of the Celo switch and the Celo token list (Settings → Token),
// shared by the forms and services/fund/celo-settings-actions.ts. Messages
// are i18n keys.

export const CeloEnabledSchema = z.object({ enabled: z.boolean() });

export const AddCeloTokenSchema = z.object({
  address: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{40}$/, {
      error: "fund.settings.token.customTokens.errors.addressInvalid",
    })
    // Strict EIP-55, as for the token chain's custom tokens (review S17).
    .refine((v: string): boolean => isAddress(v, { strict: true }), {
      error: "fund.settings.token.customTokens.errors.addressChecksum",
    }),
});

export const RemoveCeloTokenSchema = z.object({ tokenId: z.string().min(1) });

export type CeloSettingsResult = { ok: true } | { error: string; code?: typeof REAUTH_REQUIRED };

export type AddCeloTokenResult =
  | { ok: true; token: { id: string; address: string; symbol: string; name: string; decimals: number } }
  | { error: string; code?: typeof REAUTH_REQUIRED };
