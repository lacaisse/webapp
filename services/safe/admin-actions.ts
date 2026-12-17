// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";

import { requireFundRole } from "@/services/auth/dal";
import { prisma } from "@/services/db/prisma";
import { getDisplayTokens } from "@/services/token/display-tokens";

import {
  errorFor,
  proposed,
  requireProposerStepUp,
  requireStepUp,
  revalidateSafe,
} from "./action-helpers";
import type {
  CreateSafeActionResult,
  SafeOwnerHoldersResult,
  ProposeActionResult,
  ProposeOwnerChangeActionResult,
  SafeActionResult,
  SafeOnChainResult,
  SafeSignerCandidatesResult,
  SafeTransfersActionResult,
  SignActionResult,
  WithdrawActionResult,
} from "./action-types";
import { CELO_CHAIN_ID } from "./config";
import { activePasskeySignersByUser, checkPasskeySigner } from "./passkey-signers";
import {
  archiveSafe,
  createSafe,
  proposeMatchOwners,
  proposeOwnerChange,
  proposeRejection,
  proposeTokenTransfer,
  renameSafe,
  retryExecution,
  retrySafeDeployment,
  signTransaction,
  unarchiveSafe,
  withdrawNeedsStepUpFor,
  withdrawProposal,
} from "./proposals";
import {
  CreateSafeSchema,
  ProposeOwnerChangeSchema,
  ProposeTransferSchema,
  RenameSafeSchema,
  SafeIdSchema,
  SafeTxIdSchema,
  type CreateSafeInput,
  type ProposeOwnerChangeInput,
  type ProposeTransferInput,
} from "./schemas";
import { confirmSafeAddress, readSafeForConfirm } from "./address-confirm";
import { syncSafe } from "./sync";
import { isSafeError, PairImpossibleError } from "./types";
import { loadSafeTransfers } from "./transfers";

// Thin, ADMIN-gated wrappers over the fund-parameterised core in
// proposals.ts / sync.ts. The fund always comes from the host
// (requireFundRole), never from input; ids in input are re-scoped to it by
// the core. Result types live in ./action-types ("use server" files may only
// export async functions).

// errorFor / requireStepUp / requireProposerStepUp / proposed / revalidateSafe
// live in ./action-helpers (shared with services/convert/admin-actions.ts).

export async function createSafeAction(input: CreateSafeInput): Promise<CreateSafeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = CreateSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  // Creating a Safe decides who controls it.
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const { safeId } = await createSafe({ fund, userId: user.id, input: parsed.data });
    revalidateSafe(safeId);
    return { ok: true, safeId };
  } catch (e) {
    // A failed deployment leaves a FAILED row (retryable) — show it.
    revalidateSafe();
    return { error: errorFor(t, e, "create") };
  }
}

export async function retrySafeDeploymentAction(input: {
  safeId: string;
}): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  // The retry deploys the owners stored at creation (re-checked by the core).
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    await retrySafeDeployment({ fundId: fund.id, safeId: parsed.data.safeId, userId: user.id });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "retry deployment") };
  }
}

export async function renameSafeAction(input: {
  safeId: string;
  name: string;
}): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");

  const parsed = RenameSafeSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  try {
    await renameSafe({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      name: parsed.data.name,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "rename") };
  }
}

// Archiving hides the Safe from the team and lets legacy server keys that
// only it still listed be erased (retireServerKeys), so it is gated like
// the actions that change control. Unarchiving only shows it again.
export async function archiveSafeAction(input: { safeId: string }): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    await archiveSafe({
      fund,
      safeId: parsed.data.safeId,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
    });
    // No refresh(): the client navigates away from the archived detail page
    // (refreshing it would 404); the list is revalidated.
    revalidatePath("/accounts");
    revalidatePath(`/accounts/safes/${parsed.data.safeId}`);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "archive") };
  }
}

export async function unarchiveSafeAction(input: { safeId: string }): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  try {
    await unarchiveSafe({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "unarchive") };
  }
}

// Confirming the address of a Safe without a seal (address-confirm.ts): an
// owner of the Safe or a fund OWNER, after a recent sign-in.
export async function readSafeForConfirmAction(input: { safeId: string }): Promise<SafeOnChainResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");
  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };
  try {
    const live = await readSafeForConfirm({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
    });
    return { ok: true, ...live };
  } catch (e) {
    return { error: errorFor(t, e, "confirm address (read)") };
  }
}

export async function confirmSafeAddressAction(input: {
  safeId: string;
  address: string;
}): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");
  const parsed = SafeIdSchema.safeParse({ safeId: input.safeId });
  if (!parsed.success || typeof input.address !== "string") {
    return { error: t("fund.safes.errors.not_found" as never) };
  }
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;
  try {
    await confirmSafeAddress({
      fundId: fund.id,
      safeId: parsed.data.safeId,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
      address: input.address,
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "confirm address") };
  }
}

// Withdrawing deletes a proposal nobody executed. The proposer may always;
// an owner of the Safe, or a fund OWNER while nobody else signed, after a
// recent sign-in (services/safe/withdraw-rule.ts).
export async function withdrawProposalAction(input: {
  safeId: string;
  transactionId: string;
}): Promise<WithdrawActionResult> {
  const t = await getTranslations();
  const { fund, user, membership } = await requireFundRole("ADMIN");

  const parsed = SafeTxIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  try {
    const who = {
      fundId: fund.id,
      safeId: parsed.data.safeId,
      transactionId: parsed.data.transactionId,
      userId: user.id,
      isFundOwner: membership.role === "OWNER",
    };
    // Asked once, before anything is withdrawn: for a pair, when any side
    // still open needs it.
    if (await withdrawNeedsStepUpFor(who)) {
      const stepUp = await requireStepUp(t);
      if (stepUp) return stepUp;
    }
    const res = await withdrawProposal(who);
    revalidateSafe(parsed.data.safeId, res.sides);
    return {
      ok: true,
      mirrored: res.mirrored,
      ...(res.sides
        ? {
            sides: res.sides.map(({ code, ...side }) => ({
              ...side,
              error: code ? t(`fund.safes.errors.${code}` as never) : null,
            })),
          }
        : {}),
    };
  } catch (e) {
    return { error: errorFor(t, e, "withdraw") };
  }
}

export async function proposeTransferAction(
  input: ProposeTransferInput,
): Promise<ProposeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = ProposeTransferSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };
  const { token } = parsed.data;
  // The Safe's own chain decides what it can send (a Celo Safe: CELO and the
  // fund's Celo tokens, never the fund token). The core checks it again.
  const safe = await prisma.fundSafe.findFirst({
    where: { id: parsed.data.safeId, fundId: fund.id, archivedAt: null },
    select: { chainId: true },
  });
  if (!safe) return { error: t("fund.safes.errors.not_found" as never) };
  if (token === "fund" && safe.chainId !== fund.tokenChainId) {
    return { error: t("fund.safes.errors.unsupported_chain" as never) };
  }
  if (token === "fund") {
    // TokenOperation.amount is Decimal(12,2) (fund-token ledger only).
    if ((parsed.data.amount.split(".")[1] ?? "").length > 2) {
      return { error: t("fund.safes.errors.amountInvalid" as never) };
    }
  } else if (!(await getDisplayTokens(fund, safe.chainId)).some((tok) => tok.key === token)) {
    // Built-ins the fund toggled on, or one of its registered custom tokens
    // (the core re-checks the latter against FundDisplayToken).
    return { error: t("fund.safes.errors.tokenNotEnabled" as never) };
  }

  const stepUp = await requireProposerStepUp(t, { fundId: fund.id, safeId: parsed.data.safeId, userId: user.id });
  if (stepUp) return stepUp;

  try {
    const res = await proposeTokenTransfer({
      fund,
      safeId: parsed.data.safeId,
      userId: user.id,
      input: parsed.data,
    });
    revalidateSafe(parsed.data.safeId);
    return proposed(res);
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "propose transfer") };
  }
}

export async function proposeOwnerChangeAction(
  input: ProposeOwnerChangeInput,
): Promise<ProposeOwnerChangeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = ProposeOwnerChangeSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  // Owners and threshold decide who controls the Safe: every proposer, a
  // passkey owner too, re-authenticates.
  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const res = await proposeOwnerChange({
      fund,
      safeId: parsed.data.safeId,
      userId: user.id,
      input: parsed.data,
    });
    revalidateSafe(parsed.data.safeId, res.pair);
    return proposed(res, t);
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    const error = errorFor(t, e, "propose owner change");
    // The dialog offers "Gnosis only" for these, and goes back to the pair.
    if (e instanceof PairImpossibleError) return { error, code: "pair_impossible", reason: e.reason };
    if (isSafeError(e) && e.code === "pair_possible") return { error, code: "pair_possible" };
    return { error };
  }
}

export async function proposeRejectionAction(input: {
  safeId: string;
  transactionId: string;
}): Promise<ProposeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = SafeTxIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  const stepUp = await requireProposerStepUp(t, { fundId: fund.id, safeId: parsed.data.safeId, userId: user.id });
  if (stepUp) return stepUp;

  try {
    const res = await proposeRejection({
      fund,
      safeId: parsed.data.safeId,
      userId: user.id,
      transactionId: parsed.data.transactionId,
    });
    revalidateSafe(parsed.data.safeId, res.pair);
    return proposed(res, t);
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "propose rejection") };
  }
}

export async function signTransactionAction(input: {
  safeId: string;
  transactionId: string;
}): Promise<SignActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = SafeTxIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const res = await signTransaction({
      fundId: fund.id,
      transactionId: parsed.data.transactionId,
      userId: user.id,
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true, executed: res.executed, txHash: res.txHash };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "sign") };
  }
}

export async function retryExecutionAction(input: {
  safeId: string;
  transactionId: string;
}): Promise<SignActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = SafeTxIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const res = await retryExecution({
      fundId: fund.id,
      transactionId: parsed.data.transactionId,
      userId: user.id,
    });
    revalidateSafe(parsed.data.safeId);
    return { ok: true, executed: res.executed, txHash: res.txHash };
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "retry execution") };
  }
}

export async function syncSafeAction(input: { safeId: string }): Promise<SafeActionResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  try {
    await syncSafe({ fundId: fund.id, safeId: parsed.data.safeId, force: true });
    revalidateSafe(parsed.data.safeId);
    return { ok: true };
  } catch (e) {
    return { error: errorFor(t, e, "sync") };
  }
}

// "Match Celo to Gnosis": one proposal on the Celo Safe that brings its
// signers to Gnosis's (drift). `safeId` is either row of the account. It
// changes who controls the Celo Safe, so step-up as for owner changes.
export async function matchOwnersAction(input: { safeId: string }): Promise<ProposeActionResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };

  const stepUp = await requireStepUp(t);
  if (stepUp) return stepUp;

  try {
    const res = await proposeMatchOwners({ fund, safeId: parsed.data.safeId, userId: user.id });
    revalidateSafe(parsed.data.safeId, res.pair);
    return proposed(res, t);
  } catch (e) {
    revalidateSafe(parsed.data.safeId);
    return { error: errorFor(t, e, "match owners") };
  }
}

// Load-more for the Safe page's on-chain history (Transactions tab). The Safe
// is re-scoped to the host fund; a Safe off the fund's token chain, or not yet
// deployed, has no history to page through.
export async function getSafeTransfersAction(input: {
  safeId: string;
  cursor?: string | null;
}): Promise<SafeTransfersActionResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");

  const parsed = SafeIdSchema.safeParse({ safeId: input.safeId });
  if (!parsed.success) return { error: t(parsed.error.issues[0].message as never) };
  const cursor = typeof input.cursor === "string" ? input.cursor : null;

  const safe = await prisma.fundSafe.findFirst({
    where: { id: parsed.data.safeId, fundId: fund.id },
    select: { address: true, chainId: true, primarySafeId: true },
  });
  if (!safe) return { error: t("fund.safes.errors.not_found" as never) };
  // The fund token's chain, or the Celo Safe of one of the fund's accounts.
  const celoSide = safe.chainId === CELO_CHAIN_ID && Boolean(safe.primarySafeId);
  if (safe.chainId !== fund.tokenChainId && !celoSide) {
    return { ok: true, transfers: [], nextCursor: null };
  }

  try {
    const page = await loadSafeTransfers(fund.id, fund, safe.address, cursor, safe.chainId);
    return { ok: true, ...page };
  } catch (e) {
    console.error("[safe] transfers failed", parsed.data.safeId, e);
    return { error: t("fund.accounts.errors.transfersFailed" as never) };
  }
}

// The team members who could own a new Safe (ADMIN and OWNER) with the
// signing key it would list for each: the address and the result of
// checking the stored row against the address derived from its key (and,
// over RPC, the code at that address), for the create and add-owner forms.
export async function listSafeSignerCandidatesAction(): Promise<SafeSignerCandidatesResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  try {
    const members = await prisma.fundMember.findMany({
      where: { fundId: fund.id, role: { in: ["ADMIN", "OWNER"] } },
      select: { userId: true, role: true, user: { select: { name: true, email: true } } },
      orderBy: { createdAt: "asc" },
    });
    const keys = await activePasskeySignersByUser(
      fund.id,
      members.map((m) => m.userId),
    );
    const candidates = await Promise.all(
      members.map(async (m) => {
        const row = keys.get(m.userId);
        return {
          userId: m.userId,
          name: m.user.name,
          email: m.user.email,
          role: m.role,
          key: row
            ? {
                address: row.address,
                registeredAt: row.createdAt.toISOString(),
                check: await checkPasskeySigner(row, fund.tokenChainId),
              }
            : null,
        };
      }),
    );
    return { ok: true, candidates };
  } catch (e) {
    return { error: errorFor(t, e, "signer candidates") };
  }
}

export async function listSafeOwnerHoldersAction(input: { safeId: string }): Promise<SafeOwnerHoldersResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = SafeIdSchema.safeParse(input);
  if (!parsed.success) return { error: t("fund.safes.errors.not_found" as never) };
  try {
    const owners = await prisma.fundSafeOwner.findMany({
      where: { removedAt: null, kind: "EXTERNAL", safe: { id: parsed.data.safeId, fundId: fund.id } },
      select: { address: true, holderName: true, holder: { select: { id: true, name: true, email: true } } },
    });
    const holders = owners.flatMap((o) => {
      const name = o.holder ? o.holder.name?.trim() || o.holder.email : o.holderName?.trim();
      return name ? [{ address: o.address, userId: o.holder?.id ?? null, name }] : [];
    });
    return { ok: true, holders };
  } catch (e) {
    return { error: errorFor(t, e, "owner holders") };
  }
}
