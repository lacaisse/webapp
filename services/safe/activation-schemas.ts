// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";

import { PasskeyAssertionResponseSchema } from "./schemas";

// Inputs of the Celo activation actions (activation-actions.ts). `safeId` is
// always the Gnosis Safe's row; the Celo row is found from it, by fund.

const Id = z.string().min(1).max(64);

export const ActivationSafeSchema = z.object({ safeId: Id });

export const ApproveActivationSchema = z.object({
  safeId: Id,
  passkeyId: Id,
  response: PasskeyAssertionResponseSchema,
});

export const SetPasskeyLostSchema = z.object({ passkeyId: Id, lost: z.boolean() });
