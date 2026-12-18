// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from "react";
import { getTranslations } from "next-intl/server";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, resolveActiveTab } from "@/components/ui/tabs";
import { prisma } from "@/services/db/prisma";
import { requireFundRole } from "@/services/auth/dal";
import { userHasPasskey } from "@/services/auth/passkeys";
import { getFundUrl, requireCurrentFund } from "@/services/fund/server";
import { eventsWebhookUrlFor } from "@/services/citizenpay/events-webhook-url";
import { parseVisibleIf } from "@/services/onboarding/visibility";
import { alchemyNetwork } from "@/services/alchemy/client";
import { listCustomDisplayTokens } from "@/services/token/display-tokens";
import { CELO_CHAIN_ID, GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { loadFeeWaiverState } from "@/services/fund/fee-waivers";
import {
  loadFeeAccountOptions,
  loadRemotePaymentSettings,
} from "@/services/fund/payment-settings";
import { EARLY_PAID_DEFAULT_CENTS } from "@/services/fund/payment-settings-schema";
import { viewPaymentSetting } from "@/services/citizenpay/payment-settings-rules";
import type { Fund } from "@/services/db/generated/client";
import { EXTRA_TOKENS_BY_CHAIN } from "@/services/token/extra-tokens";
import {
  OnboardingFields,
  type FieldRow,
  type StepOption,
} from "./onboarding-fields";
import { OnboardingSettings } from "./onboarding-settings";
import { OnboardingSteps, type StepRow } from "./onboarding-steps";
import {
  SignupLinkReference,
  type PrefillParam,
} from "./signup-link-reference";
import { EmailsTab } from "./emails-tab";
import { DocumentsTab } from "./documents-tab";
import { EmbedsTab } from "./embeds-tab";
import { CitizenPayConnect } from "./citizenpay-connect";
import { EventsWebhookSection } from "./events-webhook";
import { SubscriptionTab } from "./subscription-tab";
import { TokenInfo } from "./token-info";
import { BalanceDisplayForm } from "./balance-display-form";
import { CustomTokensForm } from "./custom-tokens-form";
import { CeloSection } from "./celo-section";
import { FeeWaiversForm } from "./fee-waivers-form";
import {
  EarlyPaidForm,
  FeeAccountForm,
  PayoutFeeForm,
} from "./payment-settings-forms";
import {
  BrandingForm,
  CitizenPayForm,
  FeeForm,
  GeneralForm,
  LegalForm,
  SignupRedirectsForm,
} from "./settings-forms";

const TABS = [
  { value: "general" },
  { value: "branding" },
  { value: "emails" },
  { value: "documents" },
  { value: "token" },
  { value: "onboarding" },
  { value: "terms" },
  { value: "citizenpay" },
  { value: "subscription" },
  { value: "fees" },
  { value: "embeds" },
] as const;

// ADMIN-only. The guard awaits at the top (the (fund) layout only requires
// OPERATOR), so the page suspends to the group skeleton until authorized
// rather than leaking any tab content to a non-admin.
export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; connect?: string }>;
}) {
  await requireFundRole("ADMIN");
  return (
    <>
      <Suspense fallback={<SettingsHeaderSkeleton />}>
        <SettingsHeader />
      </Suspense>
      <Suspense fallback={<SettingsTabsSkeleton />}>
        <SettingsContent searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function SettingsHeader() {
  const t = await getTranslations("fund.settings");
  return (
    <header className="space-y-1">
      <h1 className="font-heading text-2xl font-medium">{t("title")}</h1>
      <p className="text-sm text-muted-foreground">{t("description")}</p>
    </header>
  );
}

// The Citizen Pay events webhook block (Settings → Citizen Pay): registration
// state from the fund row plus the last delivery received.
async function EventsWebhookSettings({
  fund,
}: {
  fund: {
    id: string;
    domain: string;
    connected: boolean;
    registeredAt: Date | null;
    error: string | null;
  };
}) {
  const last = await prisma.citizenPayEvent.findFirst({
    where: { fundId: fund.id },
    orderBy: { receivedAt: "desc" },
    select: {
      type: true,
      serial: true,
      receivedAt: true,
      outcome: true,
      detail: true,
    },
  });
  return (
    <EventsWebhookSection
      status={{
        connected: fund.connected,
        url: eventsWebhookUrlFor(fund),
        registeredAt: fund.registeredAt?.toISOString() ?? null,
        error: fund.error,
        lastDelivery: last
          ? {
              type: last.type,
              serial: last.serial,
              receivedAt: last.receivedAt.toISOString(),
              outcome: last.outcome,
              detail: last.detail,
            }
          : null,
      }}
    />
  );
}

// Businesses exempt from the fixed fee (Settings → Fees): read from Citizen
// Pay, with the fund's merchants as names and candidates.
async function FeeWaiversSection({
  fund,
}: {
  fund: {
    id: string;
    citizenPayFundId: string | null;
    citizenPayApiKeyId: string | null;
    citizenPayApiKeyEnc: string | null;
  };
}) {
  const state = await loadFeeWaiverState(fund);
  return <FeeWaiversForm state={state} />;
}

function FeeWaiversSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton className="h-4 w-56" />
      <Skeleton className="h-3 w-80 max-w-full" />
      <Skeleton className="h-10 w-full" />
    </div>
  );
}

// Payment settings applied on Citizen Pay on their own (fee account, payout
// fee, terminal confirmation limit; services/citizenpay/sync-payment-settings).
// Whenever the fund is connected, the tab reads what Citizen Pay applies
// right now (`GET /v2/treasury`) and each form says how that compares with
// La Caisse's value (payment-settings-rules.ts::viewPaymentSetting). A failed
// read does not block the page: the form says the live value is unknown.

// Settings → Fees: the fee account (where transaction fees go at payment
// time) and the payout fee (the platform fee, charged at payout only).
async function FeePaymentSettingsSection({ fund }: { fund: Fund }) {
  const t = await getTranslations("fund");
  const [options, remote] = await Promise.all([
    loadFeeAccountOptions(fund, t("accounts.defaultName")),
    loadRemotePaymentSettings(fund),
  ]);
  return (
    <div className="space-y-6">
      <FeeAccountForm
        // Remount on a stored-value change (adopt / revert), so the control
        // shows it.
        key={`fee-${fund.feeAccountAddress ?? "none"}`}
        options={options}
        current={fund.feeAccountAddress}
        sweepDestination={fund.tokenMinterSmartAccountAddress}
        view={viewPaymentSetting("feeAccountAddress", fund.feeAccountAddress, remote)}
      />
      <div className="border-t border-border pt-6">
        <PayoutFeeForm
          key={`payout-${fund.platformPayoutFeeBps}`}
          bps={fund.platformPayoutFeeBps}
          view={viewPaymentSetting("platformPayoutFeeBps", fund.platformPayoutFeeBps, remote)}
        />
      </div>
    </div>
  );
}

// Settings → Citizen Pay → Terminals: the instant confirmation limit, with
// the limit Citizen Pay reports in force.
async function TerminalSettingsSection({ fund }: { fund: Fund }) {
  const remote = await loadRemotePaymentSettings(fund);
  const live = remote && remote !== "error" ? remote : null;
  return (
    <EarlyPaidForm
      key={`cap-${fund.earlyPaidMaxCents ?? "default"}`}
      cents={fund.earlyPaidMaxCents}
      effectiveCents={live?.earlyPaidMaxCentsEffective}
      defaultCents={
        // The api's default: what it reports in force while its own value is
        // the default, else the documented one.
        live?.earlyPaidMaxCents === null &&
        typeof live.earlyPaidMaxCentsEffective === "number"
          ? live.earlyPaidMaxCentsEffective
          : EARLY_PAID_DEFAULT_CENTS
      }
      view={viewPaymentSetting("earlyPaidMaxCents", fund.earlyPaidMaxCents, remote)}
    />
  );
}

// The fund's registered custom display tokens (Settings → Token).
async function CustomTokensSection({ fundId, chainId }: { fundId: string; chainId: number }) {
  const { user } = await requireFundRole("ADMIN");
  const [tokens, hasPasskey] = await Promise.all([
    listCustomDisplayTokens(fundId, chainId),
    userHasPasskey(user.id),
  ]);
  return <CustomTokensForm tokens={tokens} hasPasskey={hasPasskey} />;
}

// Celo for the fund's Safe accounts (Settings → Token).
async function CeloSettingsSection({ fundId, enabled }: { fundId: string; enabled: boolean }) {
  const { user } = await requireFundRole("ADMIN");
  const [activeCount, tokens, hasPasskey] = await Promise.all([
    prisma.fundSafe.count({
      where: { fundId, chainId: CELO_CHAIN_ID, status: "ACTIVE", archivedAt: null },
    }),
    listCustomDisplayTokens(fundId, CELO_CHAIN_ID),
    userHasPasskey(user.id),
  ]);
  return (
    <CeloSection
      enabled={enabled}
      activeCount={activeCount}
      tokens={tokens}
      hasPasskey={hasPasskey}
    />
  );
}

function SettingsHeaderSkeleton() {
  return (
    <div className="space-y-1">
      <Skeleton className="h-7 w-40" />
      <Skeleton className="h-4 w-80 max-w-full" />
    </div>
  );
}

function SettingsTabsSkeleton() {
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {Array.from({ length: 11 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-20" />
        ))}
      </div>
      <Skeleton className="h-64 w-full" />
    </>
  );
}

async function SettingsContent({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; connect?: string }>;
}) {
  const t = await getTranslations("fund.settings");
  const fund = await requireCurrentFund();
  const sp = await searchParams;
  const active = resolveActiveTab(sp.tab, TABS);

  // Serialize Decimal → string so we can pass into a client component.
  const fundForForms = {
    name: fund.name,
    fullName: fund.fullName,
    defaultLocale: fund.defaultLocale,
    timezone: fund.timezone,
    allocationMode: fund.allocationMode,
    allocationCutoffDay: fund.allocationCutoffDay,
    logoUrl: fund.logoUrl,
    primaryColor: fund.primaryColor,
    websiteUrl: fund.websiteUrl,
    termsUrl: fund.termsUrl,
    privacyUrl: fund.privacyUrl,
    citizenPayFundId: fund.citizenPayFundId,
    referralBonusAmount: fund.referralBonusAmount?.toString() ?? null,
    payoutFeePercentage: fund.payoutFeePercentage?.toString() ?? null,
    payoutFeeSynced: fund.payoutFeeSynced,
    feeCollectionFrequency: fund.feeCollectionFrequency,
    payoutFixedFeeCents: fund.payoutFixedFeeCents,
    memberSignupSuccessUrl: fund.memberSignupSuccessUrl,
    merchantSignupSuccessUrl: fund.merchantSignupSuccessUrl,
    memberSignupCancelUrl: fund.memberSignupCancelUrl,
    memberSignupErrorUrl: fund.memberSignupErrorUrl,
  };

  return (
    <>
      <Tabs
        active={active}
        items={TABS.map((tab) => ({
          value: tab.value,
          label: t(`tabs.${tab.value}`),
        }))}
      />

      {active === "general" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("general.title")}</CardTitle>
            <CardDescription>{t("general.description")}</CardDescription>
          </CardHeader>
          <CardContent className="pb-4">
            <GeneralForm fund={fundForForms} />
          </CardContent>
        </Card>
      )}

      {active === "emails" && (
        <EmailsTab
          fund={{
            id: fund.id,
            defaultLocale: fund.defaultLocale,
            senderEmail: fund.senderEmail,
          }}
          initialPaused={fund.confirmationEmailsPausedAt !== null}
        />
      )}

      {active === "documents" && (
        <DocumentsTab
          fund={{ id: fund.id, defaultLocale: fund.defaultLocale }}
        />
      )}

      {active === "branding" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("branding.title")}</CardTitle>
            <CardDescription>{t("branding.description")}</CardDescription>
          </CardHeader>
          <CardContent className="pb-4">
            <BrandingForm fund={fundForForms} />
          </CardContent>
        </Card>
      )}

      {active === "token" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("token.title")}</CardTitle>
            <CardDescription>{t("token.description")}</CardDescription>
          </CardHeader>
          <CardContent className="pb-4">
            <TokenInfo
              fundId={fund.id}
              token={{
                address: fund.tokenAddress,
                chainId: fund.tokenChainId,
                decimals: fund.tokenDecimals,
                name: fund.tokenName,
                symbol: fund.tokenSymbol,
                logoUrl: fund.tokenLogoUrl,
              }}
              minter={{
                eoaAddress: fund.tokenMinterEoaAddress,
                smartAccountAddress: fund.tokenMinterSmartAccountAddress,
                mintEnabledAt: fund.tokenMintEnabledAt,
              }}
              connected={Boolean(
                fund.citizenPayFundId && fund.citizenPayApiKeyId,
              )}
              topUpRun={{
                at: fund.topUpOrdersRunAt,
                minted: fund.topUpOrdersRunMinted,
                reversed: fund.topUpOrdersRunReversed,
                failed: fund.topUpOrdersRunFailed,
                error: fund.topUpOrdersRunError,
              }}
            />
            {/* Only chains with a known native coin + EURe offer the toggle;
                custom tokens need an RPC for the chain to read the contract. */}
            {((EXTRA_TOKENS_BY_CHAIN[fund.tokenChainId]?.length ?? 0) > 0 ||
              alchemyNetwork(fund.tokenChainId) != null) && (
              <div className="mt-6 space-y-6 border-t border-border pt-6">
                {(EXTRA_TOKENS_BY_CHAIN[fund.tokenChainId]?.length ?? 0) > 0 && (
                  <BalanceDisplayForm
                    initial={{
                      showNativeBalance: fund.showNativeBalance,
                      showEureBalance: fund.showEureBalance,
                    }}
                  />
                )}
                {alchemyNetwork(fund.tokenChainId) != null && (
                  <Suspense fallback={<Skeleton className="h-32 w-full" />}>
                    <CustomTokensSection fundId={fund.id} chainId={fund.tokenChainId} />
                  </Suspense>
                )}
              </div>
            )}
            {/* Celo goes alongside Gnosis only. */}
            {fund.tokenChainId === GNOSIS_CHAIN_ID && (
              <div className="mt-6 border-t border-border pt-6">
                <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                  <CeloSettingsSection fundId={fund.id} enabled={fund.celoEnabledAt !== null} />
                </Suspense>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {active === "onboarding" && (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <OnboardingTab
            fundId={fund.id}
            fundDomain={fund.domain}
            requireMemberEmailVerification={fund.requireMemberEmailVerification}
            requireMerchantEmailVerification={
              fund.requireMerchantEmailVerification
            }
            memberLoginEnabled={fund.memberLoginEnabled}
            fundForForms={fundForForms}
          />
        </Suspense>
      )}

      {active === "terms" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("terms.title")}</CardTitle>
            <CardDescription>{t("terms.description")}</CardDescription>
          </CardHeader>
          <CardContent className="pb-4">
            <LegalForm fund={fundForForms} />
          </CardContent>
        </Card>
      )}

      {active === "citizenpay" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("citizenpay.title")}</CardTitle>
            <CardDescription>{t("citizenpay.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6 pb-4">
            <CitizenPayConnect
              status={{
                treasuryId: fund.citizenPayFundId,
                apiKeyId: fund.citizenPayApiKeyId,
                apiKeyUpdatedAt:
                  fund.citizenPayApiKeyUpdatedAt?.toISOString() ?? null,
                flash: sp.connect ?? null,
              }}
            >
              <CitizenPayForm fund={fundForForms} />
            </CitizenPayConnect>
            <Suspense fallback={<Skeleton className="h-32 w-full" />}>
              <EventsWebhookSettings
                fund={{
                  id: fund.id,
                  domain: fund.domain,
                  connected: Boolean(
                    fund.citizenPayFundId && fund.citizenPayApiKeyId,
                  ),
                  registeredAt: fund.citizenPayEventsWebhookRegisteredAt,
                  error: fund.citizenPayEventsWebhookError,
                }}
              />
            </Suspense>
          </CardContent>
        </Card>
      )}

      {/* The terminals' behaviour is a Citizen Pay setting of the fund (its
          terminals are Citizen Pay's); La Caisse has no terminals page. */}
      {active === "citizenpay" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("terminals.title")}</CardTitle>
            <CardDescription>{t("terminals.description")}</CardDescription>
          </CardHeader>
          <CardContent className="pb-4">
            <Suspense fallback={<Skeleton className="h-32 w-full" />}>
              <TerminalSettingsSection fund={fund} />
            </Suspense>
          </CardContent>
        </Card>
      )}

      {active === "subscription" && (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <SubscriptionTab
            fund={{
              id: fund.id,
              name: fund.name,
              fullName: fund.fullName,
              domain: fund.domain,
              citizenPayApiKeyId: fund.citizenPayApiKeyId,
              citizenPayApiKeyEnc: fund.citizenPayApiKeyEnc,
              citizenPayBusinessId: fund.citizenPayBusinessId,
              subscriptionAcceptedAt: fund.subscriptionAcceptedAt,
              subscriptionWaivedAt: fund.subscriptionWaivedAt,
              subscriptionWaiverReason: fund.subscriptionWaiverReason,
              billingLegalName: fund.billingLegalName,
              billingEmail: fund.billingEmail,
              billingAddress: fund.billingAddress,
              billingVatNumber: fund.billingVatNumber,
            }}
          />
        </Suspense>
      )}

      {active === "embeds" && (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <EmbedsTab
            fund={{
              id: fund.id,
              name: fund.name,
              domain: fund.domain,
              embedAllowedDomains: fund.embedAllowedDomains,
            }}
          />
        </Suspense>
      )}

      {active === "fees" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("fees.title")}</CardTitle>
            <CardDescription>{t("fees.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6 pb-4">
            {/* Transaction fees: charged to the merchant on each payment. */}
            <div className="space-y-1">
              <h3 className="text-sm font-medium">{t("fees.transactionTitle")}</h3>
              <p className="text-xs text-muted-foreground">
                {t("fees.transactionDescription")}
              </p>
            </div>
            <FeeForm fund={fundForForms} />
            <div className="border-t border-border pt-6">
              <Suspense fallback={<FeeWaiversSkeleton />}>
                <FeeWaiversSection
                  fund={{
                    id: fund.id,
                    citizenPayFundId: fund.citizenPayFundId,
                    citizenPayApiKeyId: fund.citizenPayApiKeyId,
                    citizenPayApiKeyEnc: fund.citizenPayApiKeyEnc,
                  }}
                />
              </Suspense>
            </div>
            <div className="border-t border-border pt-6">
              <Suspense fallback={<FeeWaiversSkeleton />}>
                <FeePaymentSettingsSection fund={fund} />
              </Suspense>
            </div>
          </CardContent>
        </Card>
      )}
    </>
  );
}

async function OnboardingTab({
  fundId,
  fundDomain,
  requireMemberEmailVerification,
  requireMerchantEmailVerification,
  memberLoginEnabled,
  fundForForms,
}: {
  fundId: string;
  fundDomain: string;
  requireMemberEmailVerification: boolean;
  requireMerchantEmailVerification: boolean;
  memberLoginEnabled: boolean;
  fundForForms: React.ComponentProps<typeof SignupRedirectsForm>["fund"];
}) {
  const t = await getTranslations("fund.settings");
  const tSignup = await getTranslations("members.signup");

  const [allFields, allSteps] = await Promise.all([
    prisma.onboardingField.findMany({
      where: { fundId },
      orderBy: [{ archivedAt: "asc" }, { position: "asc" }],
    }),
    prisma.onboardingStep.findMany({
      where: { fundId },
      orderBy: [{ archivedAt: "asc" }, { position: "asc" }],
    }),
  ]);

  const rowsFor = (target: "MEMBER" | "MERCHANT"): FieldRow[] =>
    allFields
      .filter((f) => f.target === target)
      .map((f) => {
        const config = (f.config as { options?: FieldRow["options"] } | null) ??
          null;
        return {
          id: f.id,
          key: f.key,
          type: f.type,
          label: f.label,
          helpText: f.helpText,
          required: f.required,
          position: f.position,
          stepId: f.stepId,
          builtinKey: f.builtinKey,
          options: config?.options ?? [],
          visibleIf: parseVisibleIf(f.visibleIf),
          archivedAt: f.archivedAt,
        };
      });

  const stepRowsFor = (target: "MEMBER" | "MERCHANT"): StepRow[] =>
    allSteps
      .filter((s) => s.target === target)
      .map((s) => ({
        id: s.id,
        title: s.title,
        description: s.description,
        position: s.position,
        archivedAt: s.archivedAt,
        fieldCount: allFields.filter(
          (f) => f.stepId === s.id && f.archivedAt === null,
        ).length,
      }));

  // Only active steps can be assigned — see StepOption.
  const stepOptionsFor = (target: "MEMBER" | "MERCHANT"): StepOption[] =>
    allSteps
      .filter((s) => s.target === target && s.archivedAt === null)
      .map((s) => ({ id: s.id, title: s.title }));

  // The prefill contract for the fund's own website: the built-in inputs
  // plus every active member field, addressed by its key.
  const prefillParams: PrefillParam[] = [
    { name: "firstName", label: tSignup("firstName"), format: null },
    { name: "lastName", label: tSignup("lastName"), format: null },
    { name: "email", label: tSignup("email"), format: null },
    ...allFields
      .filter((f) => f.target === "MEMBER" && f.archivedAt === null)
      .map((f) => ({
        name: f.key,
        label: f.label,
        format: formatHintFor(f.type, f.config),
      })),
  ];

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>{t("onboarding.title")}</CardTitle>
          <CardDescription>{t("onboarding.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6 pb-4">
          <OnboardingSettings
            initialRequireMemberEmailVerification={
              requireMemberEmailVerification
            }
            initialRequireMerchantEmailVerification={
              requireMerchantEmailVerification
            }
            initialMemberLoginEnabled={memberLoginEnabled}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("onboarding.redirects.title")}</CardTitle>
          <CardDescription>
            {t("onboarding.redirects.description")}
          </CardDescription>
        </CardHeader>
        <CardContent className="pb-4">
          <SignupRedirectsForm fund={fundForForms} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("onboarding.integration.title")}</CardTitle>
          <CardDescription>
            {t("onboarding.integration.description")}
          </CardDescription>
        </CardHeader>
        <CardContent className="pb-4">
          <SignupLinkReference
            joinUrl={`${getFundUrl(fundDomain)}/join`}
            params={prefillParams}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("onboarding.stepsTitle")}</CardTitle>
          <CardDescription>{t("onboarding.stepsDescription")}</CardDescription>
        </CardHeader>
        {/* Member-only for now: the merchant form still renders as a single
            page, so a merchant steps manager here would be a control that
            silently does nothing. OnboardingStep carries `target` already, so
            wiring /join-merchant up later needs no schema change. */}
        <CardContent className="pb-4">
          <OnboardingSteps target="MEMBER" steps={stepRowsFor("MEMBER")} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("onboarding.fieldsTitle")}</CardTitle>
          <CardDescription>{t("onboarding.fieldsDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-8 pb-4">
          <OnboardingFields
            target="MEMBER"
            fields={rowsFor("MEMBER")}
            steps={stepOptionsFor("MEMBER")}
          />
          <OnboardingFields
            target="MERCHANT"
            fields={rowsFor("MERCHANT")}
            steps={stepOptionsFor("MERCHANT")}
          />
        </CardContent>
      </Card>
    </div>
  );
}

// What values the param accepts, for the integration table. SELECT-likes list
// their option values since those are the only strings prefill will honour
// (see services/member/prefill.ts).
function formatHintFor(type: string, config: unknown): string | null {
  const options =
    (config as { options?: { value: string }[] } | null)?.options ?? [];
  switch (type) {
    case "SELECT":
      return options.map((o) => o.value).join(" | ") || null;
    case "MULTISELECT":
      return options.length
        ? `${options.map((o) => o.value).join(",")} (comma-separated)`
        : null;
    case "CHECKBOX":
      return "true | false";
    case "DATE":
      return "YYYY-MM-DD";
    case "NUMBER":
      return "123";
    default:
      return null;
  }
}
