// SPDX-License-Identifier: AGPL-3.0-or-later
"use server";

import { getTranslations } from "next-intl/server";
import { revalidatePath } from "next/cache";
import { getAddress, isAddress } from "viem";
import { symbolCollides } from "@/services/token/symbol";
import { z } from "zod";

import { requireFundRole } from "@/services/auth/dal";
import { stepUpRequired } from "@/services/auth/step-up";
import type { REAUTH_REQUIRED } from "@/services/auth/step-up-types";
import { scheduleFundCardHolderSync } from "@/services/card/holder-sync";
import { getCitizenPayClient } from "@/services/citizenpay/client";
import { scheduleTreasuryKindSync } from "@/services/citizenpay/sync-fund-kind";
import {
  SYNCED_COLUMN,
  isDefaultValue,
  remoteValue,
  type PaymentSettingField,
  type PaymentSettingValue,
} from "@/services/citizenpay/payment-settings-rules";
import {
  applyPaymentSetting,
  type ApplyPaymentSettingOutcome,
} from "@/services/citizenpay/sync-payment-settings";
import { scheduleTreasuryTopUpUrlSync } from "@/services/citizenpay/sync-top-up-url";
import {
  ensureMinterRoles,
  type EnsureMinterRolesResult,
} from "@/services/citizenpay/token-roles";
import { optionalHttpUrlSchema } from "@/lib/http-url";
import { prisma } from "@/services/db/prisma";
import { isSupportedLocale } from "@/services/i18n/config";
import { Erc20MetadataError, MAX_TOKEN_DECIMALS, readErc20Metadata } from "@/services/token/erc20-metadata";
import { EXTRA_TOKENS_BY_CHAIN } from "@/services/token/extra-tokens";

import { euroToCents, payoutFixedFeeField } from "./fee-schema";
import {
  adoptRemotePaymentSetting,
  loadFeeAccountOptions,
  localPaymentSetting,
  recordPaymentSettingOutcome,
} from "./payment-settings";
import {
  earlyPaidField,
  earlyPaidToCents,
  feeAccountField,
  parseFeeAccount,
  percentToBps,
  platformFeeField,
  sameAddress,
} from "./payment-settings-schema";

export type SettingsResult = { ok: true } | { error: string };

// --- Onboarding toggles --------------------------------------------------

export type UpdateOnboardingSettingsInput = {
  requireMemberEmailVerification?: boolean;
  requireMerchantEmailVerification?: boolean;
  // Member login (plan "Bread card-holder voting"): the per-fund opt-in for
  // the member sign-up / login / account pages and the card attachments.
  memberLoginEnabled?: boolean;
};

export async function updateOnboardingSettingsAction(
  input: UpdateOnboardingSettingsInput,
): Promise<SettingsResult> {
  const { fund } = await requireFundRole("ADMIN");

  const data: UpdateOnboardingSettingsInput = {};
  if (typeof input.requireMemberEmailVerification === "boolean") {
    data.requireMemberEmailVerification = input.requireMemberEmailVerification;
  }
  if (typeof input.requireMerchantEmailVerification === "boolean") {
    data.requireMerchantEmailVerification =
      input.requireMerchantEmailVerification;
  }
  if (typeof input.memberLoginEnabled === "boolean") {
    data.memberLoginEnabled = input.memberLoginEnabled;
  }

  if (Object.keys(data).length === 0) return { ok: true };

  await prisma.fund.update({ where: { id: fund.id }, data });
  // The flag is itself an attachment transition for every card of the fund
  // (on: attach the verified logins, off: detach them all) — push it to
  // Citizen Pay off the response path (services/card/holder-sync.ts).
  if (
    typeof data.memberLoginEnabled === "boolean" &&
    data.memberLoginEnabled !== fund.memberLoginEnabled
  ) {
    scheduleFundCardHolderSync(fund.id);
  }
  revalidatePath("/settings");
  return { ok: true };
}

// --- Email pause ----------------------------------------------------------

// Pause/resume the member-facing NOTIFICATION emails: payment confirmation
// (bank-sync ingest), allocation confirmation + referral bonus
// (operation-status cron), member activated and member invited (admin
// actions). While paused those sends are skipped, not queued — resuming
// never emails retroactively. Signup-flow emails (verification, welcome)
// stay functional regardless — the member is actively signing up and needs
// them — and password emails are auth-level (Better Auth's sendResetPassword
// callback → services/email/resend.ts), outside this flag entirely. Merchant
// and team emails are unaffected.
export async function setConfirmationEmailsPausedAction(input: {
  paused: boolean;
}): Promise<SettingsResult> {
  const { fund } = await requireFundRole("ADMIN");

  await prisma.fund.update({
    where: { id: fund.id },
    data: {
      confirmationEmailsPausedAt: input.paused
        ? (fund.confirmationEmailsPausedAt ?? new Date())
        : null,
    },
  });

  revalidatePath("/settings");
  return { ok: true };
}

// --- Member sender address -----------------------------------------------
// Custom From for member-facing transactional emails. Stored as a bare
// address; the display name is the fund name at send time. Blank clears it
// (falls back to the platform EMAIL_FROM). Merchant/team and Better Auth
// (e.g. password reset) emails are unaffected.

const MemberSenderSchema = z.object({
  senderEmail: z
    .string()
    .email({ error: "settings.errors.emailInvalid" })
    .or(z.literal(""))
    .nullable()
    .optional(),
});

export async function updateMemberSenderEmailAction(
  input: z.infer<typeof MemberSenderSchema>,
): Promise<SettingsResult> {
  return runUpdate(MemberSenderSchema, normaliseBlanks(input), "/settings");
}

// --- General -------------------------------------------------------------

const GeneralSchema = z.object({
  name: z.string().min(2, { error: "settings.errors.nameMin" }),
  // Optional full / legal name. Blank is stored as null (falls back to `name`).
  // Transformed here rather than via normaliseBlanks so the required `name`
  // field keeps its own validation message.
  fullName: z
    .string()
    .max(200, { error: "settings.errors.nameTooLong" })
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null)),
  defaultLocale: z
    .string()
    .refine((v) => isSupportedLocale(v), {
      error: "settings.errors.localeUnsupported",
    }),
  timezone: z.string().min(1, { error: "settings.errors.timezoneRequired" }),
  allocationMode: z.enum(["FIXED_PERIOD", "PAY_AND_GO", "DISABLED"]),
  // Day-of-month for FIXED_PERIOD cutoffs. 31 = last day of every month.
  allocationCutoffDay: z.coerce
    .number({ error: "settings.errors.cutoffDayInvalid" })
    .int({ error: "settings.errors.cutoffDayInvalid" })
    .min(1, { error: "settings.errors.cutoffDayInvalid" })
    .max(31, { error: "settings.errors.cutoffDayInvalid" }),
});

export async function updateGeneralSettingsAction(
  input: z.infer<typeof GeneralSchema>,
): Promise<SettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = GeneralSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }
  const updated = await prisma.fund.update({
    where: { id: fund.id },
    data: parsed.data,
  });
  // allocationMode decides whether the public card wallet shows an "Add
  // funds" button (PAY_AND_GO → the fund's /pay/{serial} page). Pushed on
  // every save so re-saving also repairs a treasury that drifted; runs after
  // the response and never fails the save.
  scheduleTreasuryTopUpUrlSync(updated);
  // Same deferral for the treasury kind (`fund`, what the Citizen Wallet
  // lists — services/citizenpay/sync-fund-kind.ts): re-saving repairs a
  // treasury the api still holds as a plain token.
  scheduleTreasuryKindSync(updated);
  revalidatePath("/settings");
  return { ok: true };
}

// --- Branding ------------------------------------------------------------

const BrandingSchema = z.object({
  logoUrl: optionalHttpUrlSchema(),
  primaryColor: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}$/, { error: "settings.errors.colorInvalid" })
    .or(z.literal(""))
    .nullable()
    .optional(),
  websiteUrl: optionalHttpUrlSchema(),
});

export async function updateBrandingSettingsAction(
  input: z.infer<typeof BrandingSchema>,
): Promise<SettingsResult> {
  return runUpdate(BrandingSchema, normaliseBlanks(input), "/settings");
}

// Token settings are NOT editable here — token info comes from the
// connected CitizenPay treasury (see services/citizenpay/sync.ts) and
// fills `Fund.token*` columns. The settings UI surfaces them read-only.

// --- Legal ---------------------------------------------------------------

const LegalSchema = z.object({
  termsUrl: optionalHttpUrlSchema(),
  privacyUrl: optionalHttpUrlSchema(),
});

export async function updateLegalSettingsAction(
  input: z.infer<typeof LegalSchema>,
): Promise<SettingsResult> {
  return runUpdate(LegalSchema, normaliseBlanks(input), "/settings");
}

// --- Signup redirects ----------------------------------------------------

// Where a signup flow hands the visitor back to the fund's own website. These
// are admin config on purpose: the public /join form never takes a redirect
// target from the query string, which would make it an open redirect anyone
// could point at a phishing page.
const SignupRedirectsSchema = z.object({
  memberSignupSuccessUrl: optionalHttpUrlSchema(),
  merchantSignupSuccessUrl: optionalHttpUrlSchema(),
  memberSignupCancelUrl: optionalHttpUrlSchema(),
  memberSignupErrorUrl: optionalHttpUrlSchema(),
});

export async function updateSignupRedirectsAction(
  input: z.infer<typeof SignupRedirectsSchema>,
): Promise<SettingsResult> {
  return runUpdate(SignupRedirectsSchema, normaliseBlanks(input), "/settings");
}

// --- Citizen Pay ---------------------------------------------------------
// Manual treasury_id entry. The matching API key is minted via the redirect
// flow in /api/citizenpay/connect — see services/citizenpay/connect.ts.

const CitizenPaySchema = z.object({
  citizenPayFundId: z.string().or(z.literal("")).nullable().optional(),
});

export async function updateCitizenPaySettingsAction(
  input: z.infer<typeof CitizenPaySchema>,
): Promise<SettingsResult> {
  return runUpdate(CitizenPaySchema, normaliseBlanks(input), "/settings");
}

// --- Balance display (Settings → Token) ---------------------------------
// Which balances besides the fund token the Accounts pages show (xDAI, EURe —
// registry in services/token/extra-tokens.ts).

const BalanceDisplaySchema = z.object({
  showNativeBalance: z.boolean(),
  showEureBalance: z.boolean(),
});

export async function updateBalanceDisplayAction(
  input: z.infer<typeof BalanceDisplaySchema>,
): Promise<SettingsResult> {
  const result = await runUpdate(BalanceDisplaySchema, input, "/settings");
  // The list and both detail pages under /accounts read the flags.
  if ("ok" in result) revalidatePath("/accounts", "layout");
  return result;
}

// --- Custom display tokens (Settings → Token) ---------------------------
// Any other ERC-20 on the fund's token chain, shown like xDAI / EURe on the
// Accounts pages (FundDisplayToken; services/token/display-tokens.ts). The
// admin gives the address; symbol / name / decimals come from the contract.

const CUSTOM_TOKENS_MAX = 10;

const AddDisplayTokenSchema = z.object({
  address: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{40}$/, {
      error: "fund.settings.token.customTokens.errors.addressInvalid",
    })
    // Strict EIP-55: a mixed-case paste with a wrong checksum is a typo, not
    // "the same address" (review S17).
    .refine((v: string): boolean => isAddress(v, { strict: true }), {
      error: "fund.settings.token.customTokens.errors.addressChecksum",
    }),
});

const RemoveDisplayTokenSchema = z.object({ id: z.string().min(1) });

export type AddDisplayTokenResult =
  | { ok: true; token: { id: string; address: string; symbol: string; name: string; decimals: number } }
  | { error: string; code?: typeof REAUTH_REQUIRED };

export async function addDisplayTokenAction(
  input: z.infer<typeof AddDisplayTokenSchema>,
): Promise<AddDisplayTokenResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = AddDisplayTokenSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }
  const address = getAddress(parsed.data.address);
  const same = (other: string | null | undefined) =>
    !!other && other.toLowerCase() === address.toLowerCase();

  const builtIns = EXTRA_TOKENS_BY_CHAIN[fund.tokenChainId] ?? [];
  if (same(fund.tokenAddress) || builtIns.some((tok) => same(tok.address))) {
    return { error: t("fund.settings.token.customTokens.errors.alreadyShown") };
  }
  const existing = await prisma.fundDisplayToken.findMany({
    where: { fundId: fund.id, chainId: fund.tokenChainId },
    select: { address: true },
  });
  if (existing.some((row) => same(row.address))) {
    return { error: t("fund.settings.token.customTokens.errors.duplicate") };
  }
  if (existing.length >= CUSTOM_TOKENS_MAX) {
    return {
      error: t("fund.settings.token.customTokens.errors.tooMany", { max: CUSTOM_TOKENS_MAX }),
    };
  }

  let meta;
  try {
    meta = await readErc20Metadata(fund.tokenChainId, address);
  } catch (e) {
    if (e instanceof Erc20MetadataError && e.code === "not_erc20") {
      return { error: t("fund.settings.token.customTokens.errors.notErc20") };
    }
    if (e instanceof Erc20MetadataError && e.code === "too_many_decimals") {
      return {
        error: t("fund.settings.token.customTokens.errors.tooManyDecimals", { max: MAX_TOKEN_DECIMALS }),
      };
    }
    console.error("[settings] custom token metadata read failed", fund.id, address, e);
    return { error: t("fund.settings.token.customTokens.errors.readFailed") };
  }
  // A second "EURe" (or a token named like the fund token) would give the
  // accounts pages two identical lines and the Safe signers an ambiguous
  // summary (review S8): the symbol must not collide with what is shown.
  if (symbolCollides(meta.symbol, [fund.tokenSymbol, ...builtIns.map((tok) => tok.symbol)])) {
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
        chainId: fund.tokenChainId,
        address: meta.address,
        symbol: meta.symbol,
        name: meta.name,
        decimals: meta.decimals,
      },
      select: { id: true, address: true, symbol: true, name: true, decimals: true },
    });
    revalidatePath("/settings");
    // The list and both detail pages under /accounts read the token list.
    revalidatePath("/accounts", "layout");
    return { ok: true, token };
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") {
      return { error: t("fund.settings.token.customTokens.errors.duplicate") };
    }
    throw e;
  }
}

export async function removeDisplayTokenAction(
  input: z.infer<typeof RemoveDisplayTokenSchema>,
): Promise<SettingsResult | { error: string; code: typeof REAUTH_REQUIRED }> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = RemoveDisplayTokenSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t("fund.settings.token.customTokens.errors.notFound") };
  }
  const stepUp = await stepUpRequired(t);
  if (stepUp) return stepUp;
  // Scoped by the host fund: an id from another fund deletes nothing.
  const res = await prisma.fundDisplayToken.deleteMany({
    where: { id: parsed.data.id, fundId: fund.id, chainId: fund.tokenChainId },
  });
  if (res.count === 0) {
    return { error: t("fund.settings.token.customTokens.errors.notFound") };
  }
  revalidatePath("/settings");
  revalidatePath("/accounts", "layout");
  return { ok: true };
}

// --- Referrals -----------------------------------------------------------

const ReferralSchema = z.object({
  referralBonusAmount: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, { error: "settings.errors.amountInvalid" })
    .or(z.literal(""))
    .nullable()
    .optional(),
});

export async function updateReferralSettingsAction(
  input: z.infer<typeof ReferralSchema>,
): Promise<SettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = ReferralSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }
  const raw = parsed.data.referralBonusAmount;
  await prisma.fund.update({
    where: { id: fund.id },
    data: {
      referralBonusAmount: raw && raw !== "" ? raw : null,
    },
  });
  revalidatePath("/settings");
  revalidatePath("/referrals");
  return { ok: true };
}

// --- Payout fee ----------------------------------------------------------
// Per-fund platform fee on merchant payments: the rate, the cadence at which
// CitizenPay collects it (per payment, or once at month end — the collection
// itself runs CP-side, we only mirror the choice) and a fixed fee per order
// (integer cents). We are canonical for all three: persist locally first (the
// DB may lead CP), then push them together in one PATCH. A failed push — or a
// response that doesn't echo the fixed fee we sent, which is how an api that
// predates the field answers — leaves `payoutFeeSynced = false` and returns
// a warning so the admin can retry by saving again.
//
// When to push: whenever there is a rate OR a non-zero fixed fee, and also
// when the fixed fee was non-zero and is being cleared, so the 0 reaches CP.
// Without a local rate the PATCH carries the fixed fee alone (no rate, no
// cadence), so a rate CP holds is never reset to 0 from here. With no rate and no
// fixed fee before or after, nothing is pushed (the cadence stays stored
// locally and rides along with the next push), exactly as before.

export type FeeSettingsResult =
  | { ok: true; warning?: string }
  | { error: string };

const PayoutFeeSchema = z.object({
  payoutFeePercentage: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, { error: "settings.errors.feeInvalid" })
    .refine((v) => Number(v) <= 100, { error: "settings.errors.feeTooHigh" })
    .or(z.literal(""))
    .nullable()
    .optional(),
  // Optional: callers that don't send it keep whatever the fund already has
  // (so an older client can't silently reset a fund to per-payment).
  feeCollectionFrequency: z.enum(["PER_PAYMENT", "MONTHLY"]).optional(),
  // Euros as typed ("0.10"); "" / null = none. Optional for the same reason
  // as the cadence: not sent = keep the stored value.
  payoutFixedFee: payoutFixedFeeField,
});

export async function updatePayoutFeeAction(
  input: z.input<typeof PayoutFeeSchema>,
): Promise<FeeSettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = PayoutFeeSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }

  const raw = parsed.data.payoutFeePercentage;
  const value = raw && raw !== "" ? raw : null;
  const frequency = parsed.data.feeCollectionFrequency ?? fund.feeCollectionFrequency;
  const previousFixedCents = fund.payoutFixedFeeCents;
  const rawFixed = parsed.data.payoutFixedFee;
  const fixedFeeCents =
    rawFixed === undefined
      ? previousFixedCents
      : rawFixed
        ? euroToCents(rawFixed)
        : 0;

  const mustPush = value !== null || fixedFeeCents > 0 || previousFixedCents > 0;

  // DB-first: the local values are authoritative even if the CP push fails.
  // Mark unsynced up front; flip to synced only once CP confirms them.
  await prisma.fund.update({
    where: { id: fund.id },
    data: {
      payoutFeePercentage: value,
      feeCollectionFrequency: frequency,
      payoutFixedFeeCents: fixedFeeCents,
      payoutFeeSynced: !mustPush,
    },
  });

  if (!mustPush) {
    revalidatePath("/settings");
    return { ok: true };
  }

  try {
    const client = getCitizenPayClient(fund);
    const echo = await client.setPayoutFeeConfig({
      percent: value,
      collectionFrequency: frequency,
      fixedFeeCents,
    });
    // Synced only when CP stored the fixed fee we sent. An api that
    // predates the field echoes nothing (null): fine for a 0 — it can't
    // charge a fixed fee at all — but a non-zero fee did not land.
    const landed =
      echo.fixedFeeCents === fixedFeeCents ||
      (echo.fixedFeeCents === null && fixedFeeCents === 0);
    if (!landed) {
      console.warn("[settings] payout fixed fee not echoed by CP", fund.id, {
        sent: fixedFeeCents,
        echoed: echo.fixedFeeCents,
      });
      revalidatePath("/settings");
      return { ok: true, warning: t("fund.settings.fees.syncFailed") };
    }
    await prisma.fund.update({
      where: { id: fund.id },
      data: { payoutFeeSynced: true },
    });
  } catch (e) {
    console.error("[settings] payout fee CP sync failed", fund.id, e);
    revalidatePath("/settings");
    return { ok: true, warning: t("fund.settings.fees.syncFailed") };
  }

  revalidatePath("/settings");
  return { ok: true };
}

// --- Payment settings (fee account, payout fee, terminal cap) -------------
// Three money settings applied on Citizen Pay one by one (citizenpay/api#277,
// #278; services/citizenpay/sync-payment-settings.ts). They go to Citizen Pay
// ONLY from an explicit action on their own tab — the form's save
// (updatePaymentSettingsAction), "Apply La Caisse's value" / "Apply now"
// (applyPaymentSettingAction) or "Use Citizen Pay's value"
// (adoptPaymentSettingAction) — never from another save or a connect, and
// every change of what CP applies is recorded (FundPaymentSettingEvent: who,
// when, what). A save always converges CP to the value shown, even when it
// equals La Caisse's stored value (CP may hold another one, set elsewhere).
// Nothing fails the save: an api that does not know a setting yet gives a
// notice and the value waits for "Apply now"; a refusal puts the control
// back on the value CP still applies and shows the api's message.

export type PaymentSettingsResult =
  | {
      ok: true;
      notice?: string;
      warning?: string;
      // After a refusal: the value Citizen Pay still applies, which the
      // control goes back to (and which is now stored).
      revertedTo?: { field: PaymentSettingField; value: PaymentSettingValue };
    }
  | { error: string };

const PaymentSettingsSchema = z.object({
  feeAccount: feeAccountField.optional(),
  platformPayoutFee: platformFeeField.optional(),
  earlyPaid: earlyPaidField.optional(),
});

const PAYMENT_FIELD = z.enum(["feeAccountAddress", "platformPayoutFeeBps", "earlyPaidMaxCents"]);

type Translator = Awaited<ReturnType<typeof getTranslations>>;

function isConnected(fund: { citizenPayApiKeyId: string | null; citizenPayApiKeyEnc: string | null }) {
  return Boolean(fund.citizenPayApiKeyId && fund.citizenPayApiKeyEnc);
}

// Turn the per-setting outcomes into one answer for the form.
function paymentSettingsAnswer(
  t: Translator,
  results: { field: PaymentSettingField; wanted: PaymentSettingValue; outcome: ApplyPaymentSettingOutcome }[],
): PaymentSettingsResult {
  const refused = results.find((r) => r.outcome.kind === "refused");
  if (refused && refused.outcome.kind === "refused") {
    return {
      ok: true,
      warning: t("fund.settings.paymentSync.refused", { message: refused.outcome.message }),
      revertedTo: { field: refused.field, value: refused.outcome.confirmed },
    };
  }
  if (results.some((r) => r.outcome.kind === "failed")) {
    return { ok: true, warning: t("fund.settings.paymentSync.failed") };
  }
  if (results.some((r) => r.outcome.kind === "notSupported" && !isDefaultValue(r.field, r.wanted))) {
    return { ok: true, notice: t("fund.settings.paymentSync.notYetSupported") };
  }
  return { ok: true };
}

// Apply each setting on CP (concurrently: the save is bounded by the slowest,
// about 15 s — see sync-payment-settings.ts) and record each outcome.
async function applyAndRecord(
  fund: { id: string; citizenPayApiKeyId: string | null; citizenPayApiKeyEnc: string | null },
  userId: string,
  wanted: { field: PaymentSettingField; wanted: PaymentSettingValue }[],
) {
  const client = getCitizenPayClient(fund);
  return Promise.all(
    wanted.map(async (w) => {
      const outcome = await applyPaymentSetting(client, w.field, w.wanted, { fundId: fund.id });
      await recordPaymentSettingOutcome(fund.id, w.field, w.wanted, outcome, userId);
      return { ...w, outcome };
    }),
  );
}

export async function updatePaymentSettingsAction(
  input: z.input<typeof PaymentSettingsSchema>,
): Promise<PaymentSettingsResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const parsed = PaymentSettingsSchema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }
  const { feeAccount, platformPayoutFee, earlyPaid } = parsed.data;

  const wanted: { field: PaymentSettingField; wanted: PaymentSettingValue }[] = [];
  if (feeAccount !== undefined) {
    const address = parseFeeAccount(feeAccount);
    // One of the fund's OWN accounts only, re-derived here from the fund's
    // rows — never trust the option list the browser had. The stored value
    // itself passes (an account archived since stays until changed).
    if (address !== null && !sameAddress(address, fund.feeAccountAddress)) {
      const options = await loadFeeAccountOptions(fund, "");
      if (!options.some((o) => sameAddress(o.address, address))) {
        return { error: t("settings.errors.feeAccountNotOwn") };
      }
    }
    wanted.push({
      field: "feeAccountAddress",
      // Keep the stored spelling when it is the same account.
      wanted: sameAddress(address, fund.feeAccountAddress) ? fund.feeAccountAddress : address,
    });
  }
  if (platformPayoutFee !== undefined) {
    wanted.push({ field: "platformPayoutFeeBps", wanted: percentToBps(platformPayoutFee) });
  }
  if (earlyPaid !== undefined) {
    wanted.push({ field: "earlyPaidMaxCents", wanted: earlyPaidToCents(earlyPaid) });
  }
  if (wanted.length === 0) return { ok: true };

  const connected = isConnected(fund);
  // Stored first, pending until CP confirms it. Not connected: a default is
  // simply in force; anything else waits for a connect and "Apply now".
  const data: Record<string, unknown> = {};
  for (const w of wanted) {
    data[w.field] = w.wanted;
    data[SYNCED_COLUMN[w.field]] = !connected && isDefaultValue(w.field, w.wanted);
  }
  await prisma.fund.update({ where: { id: fund.id }, data });

  if (!connected) {
    revalidatePath("/settings");
    return wanted.some((w) => !isDefaultValue(w.field, w.wanted))
      ? { ok: true, notice: t("fund.settings.paymentSync.notConnected") }
      : { ok: true };
  }

  const results = await applyAndRecord(fund, user.id, wanted);
  revalidatePath("/settings");
  return paymentSettingsAnswer(t, results);
}

// "Apply La Caisse's value" / "Apply now": push the stored value of one
// setting to CP, on an explicit click on its own tab.
export async function applyPaymentSettingAction(input: {
  field: PaymentSettingField;
}): Promise<PaymentSettingsResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const field = PAYMENT_FIELD.safeParse(input.field);
  if (!field.success) return { error: t("fund.settings.paymentSync.failed") };
  if (!isConnected(fund)) return { ok: true, notice: t("fund.settings.paymentSync.notConnected") };
  const results = await applyAndRecord(fund, user.id, [
    { field: field.data, wanted: localPaymentSetting(fund, field.data) },
  ]);
  revalidatePath("/settings");
  return paymentSettingsAnswer(t, results);
}

// "Use Citizen Pay's value": take the value CP applies now as La Caisse's
// own (read fresh, never from the browser), recorded as "adopted".
export async function adoptPaymentSettingAction(input: {
  field: PaymentSettingField;
}): Promise<PaymentSettingsResult> {
  const t = await getTranslations();
  const { fund, user } = await requireFundRole("ADMIN");
  const field = PAYMENT_FIELD.safeParse(input.field);
  if (!field.success || !isConnected(fund)) {
    return { error: t("fund.settings.paymentSync.failed") };
  }
  let value: PaymentSettingValue | undefined;
  try {
    value = remoteValue(
      await getCitizenPayClient(fund).getTreasuryPaymentSettings(),
      field.data,
    );
  } catch (e) {
    console.warn("[settings] payment settings read failed", fund.id, e);
    return { error: t("fund.settings.paymentSync.unreadable") };
  }
  if (value === undefined) return { error: t("fund.settings.paymentSync.notYetSupported") };
  await adoptRemotePaymentSetting(fund.id, field.data, value, user.id);
  revalidatePath("/settings");
  return { ok: true };
}

// --- Token minter role ----------------------------------------------------
// The Token tab's "Grant minter role" button: ask Citizen Pay to grant the
// fund's minter Safe MINTER_ROLE + BURNER_ROLE on the treasury's token (the
// same call `consumeConnect` makes after a key pickup). Awaited here — the
// admin is waiting for the outcome — and never throws; the status is
// rendered by the button. ADMIN+, like the rest of settings.

export async function grantMinterRoleAction(): Promise<EnsureMinterRolesResult> {
  const { fund } = await requireFundRole("ADMIN");
  const result = await ensureMinterRoles({ fundId: fund.id });
  revalidatePath("/settings");
  return result;
}

// --- Helpers -------------------------------------------------------------

async function runUpdate<T extends z.ZodType>(
  schema: T,
  input: unknown,
  pathToRevalidate: string,
): Promise<SettingsResult> {
  const t = await getTranslations();
  const { fund } = await requireFundRole("ADMIN");
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { error: t(parsed.error.issues[0].message as never) };
  }
  await prisma.fund.update({ where: { id: fund.id }, data: parsed.data });
  revalidatePath(pathToRevalidate);
  return { ok: true };
}

// Convert empty strings to nulls so optional URL/text fields can be cleared.
function normaliseBlanks<T extends Record<string, unknown>>(input: T): T {
  const result = { ...input };
  for (const key of Object.keys(result)) {
    const k = key as keyof T;
    if (result[k] === "") {
      (result as Record<string, unknown>)[key] = null;
    }
  }
  return result;
}

