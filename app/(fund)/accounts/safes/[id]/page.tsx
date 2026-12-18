// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Fuel,
  Info,
  Loader2,
  Pencil,
  Repeat,
  Send,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { getTranslations } from "next-intl/server";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, resolveActiveTab } from "@/components/ui/tabs";
import { requireFundRole } from "@/services/auth/dal";
import { userHasPasskey } from "@/services/auth/passkeys";
import { listSafeConversions } from "@/services/convert/data";
import { pollSafeConversions } from "@/services/convert/progress";
import { offeredPairs } from "@/services/convert/registry";
import type { SigningPasskeyHandle } from "@/services/safe/action-types";
import { getActivationView } from "@/services/safe/activation";
import { getDrift, getPairs, type Drift } from "@/services/safe/paired";
import { safeMigrationRows } from "@/services/safe/migration";
import { signingPasskeyRpId } from "@/services/safe/passkey-rp";
import { syncSafe } from "@/services/safe/sync";
import {
  CELO_CHAIN_ID,
  GNOSIS_CHAIN_ID,
  chainLabel,
  explorerAddressUrl,
  explorerTxUrl,
  nativeSymbol,
  safeWalletTxUrl,
  safeWalletUrl,
} from "@/services/safe/config";
import type { SafeTransfersFund } from "@/services/safe/transfers";
import { getDisplayTokens, type DisplayTokensFund } from "@/services/token/display-tokens";
import type { ExtraToken } from "@/services/token/extra-tokens";

import { getAccountOptions } from "../../data";
import { ExtraBalanceLines, extraLinesFor } from "../../extra-balance-lines";
import { getExtraBalances, type ExtraBalances } from "../../extra-balances";
import { TransfersTableSkeleton } from "../../skeleton";
import {
  getCeloRecipientOptions,
  getCurrentOwnerAddresses,
  getEligibleMembers,
  getOpenTxCounts,
  getRecipientOptions,
  getRelayerStatus,
  getSafe,
  getSafeBalance,
  getAddressProof,
  getSafeRoute,
  getSafeTransfersFirstPage,
  getSigningPasskeyStatus,
  type SafeDetail,
  type SafeRoute,
} from "../data";
import { addressOfferedForDeposit } from "@/services/safe/safe-address";
import { formatNative, isDeployedAddress, isLowGas, thresholdLabel } from "../format";
import { SignTxHost } from "../passkey-hooks";
import { SigningLinksProvider } from "../signing-host";
import { signingLinksFor } from "../signing-links";
import { RetryDeployButton } from "../retry-deploy-button";
import { SafeAddress } from "../safe-address";
import { SafeDetailSkeleton, SafeTxListSkeleton } from "../skeleton";
import { SafeStatusBadge } from "../status-badge";
import { CeloActivation } from "./celo-activation";
import { ChainSwitch } from "./chain-switch";
import { ConfirmAddressDialog } from "./confirm-address-dialog";
import { ConversionsCard } from "./conversions-card";
import { ConvertDialog, type ConvertPairOption } from "./convert-dialog";
import { DriftWarning } from "./drift-warning";
import { HistoryList } from "./history-list";
import { MigrationBanner } from "./migration-banner";
import { OwnersCard } from "./owners-card";
import { PendingTxCard, type ViewerOwner } from "./pending-tx-card";
import { SafeManage } from "./safe-manage";
import { SafeTransfersTable } from "./safe-transfers-table";
import { SyncButton } from "./sync-button";
import { ProposeTransferDialog, type TransferTokenOption } from "./transfer-dialog";

// Server actions invoked from this route broadcast a Safe transaction and wait
// for its receipt (relayer.ts, up to 90 s); give them room on Vercel.
export const maxDuration = 120;

// A Safe is an account first: the page leads with its on-chain history
// (`?tab=transactions`, the default); owners, threshold and past proposals sit
// under `?tab=signers`. Open proposals stay above the tabs — they need action.
const TABS = [{ value: "transactions" }, { value: "signers" }] as const;

// A Safe activated on Celo is two rows at one address. The network is in the
// URL: the Gnosis row is /accounts/safes/<id>; Celo is /accounts/safes/<celoId>
// once active, else /accounts/safes/<id>?chain=celo with the activation panel.
type SearchParams = Promise<{ tab?: string | string[]; chain?: string | string[] }>;

// Synchronous shell so the route paints its skeleton instantly; the Safe
// (params-dependent, uncached) streams in behind <Suspense>.
export default function SafeDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  return (
    <Suspense fallback={<SafeDetailSkeleton />}>
      <SafeDetailView params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function SafeDetailView({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const { user, fund, membership } = await requireFundRole("ADMIN");
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  const activeTab = resolveActiveTab(sp.tab, TABS);
  const [t, tAccounts] = await Promise.all([
    getTranslations("fund.safes"),
    getTranslations("fund.accounts"),
  ]);

  const route = await getSafeRoute(fund.id, id);
  if (!route) notFound();
  // Set on a Celo page: the Gnosis row, where the account is named and archived.
  let primary: SafeRoute | null = null;
  if (route.primarySafeId) {
    primary = await getSafeRoute(fund.id, route.primarySafeId);
    if (!primary) notFound(); // archived with its account
    if (route.status !== "ACTIVE") redirect(`/accounts/safes/${primary.id}?chain=celo`);
  }
  const account = primary ?? route;
  // A fund without Celo sees no switch and triggers no Celo read.
  const showSwitch =
    primary !== null ||
    (route.chainId === GNOSIS_CHAIN_ID &&
      (route.celo !== null || (fund.celoEnabledAt !== null && route.status === "ACTIVE")));
  const celoRow = primary ? route : route.celo;
  const chainSwitch = showSwitch ? (
    <ChainSwitch
      safeId={account.id}
      celoSafeId={celoRow?.status === "ACTIVE" ? celoRow.id : null}
      current={primary || sp.chain === "celo" ? "celo" : "gnosis"}
      tab={activeTab === "signers" ? activeTab : null}
    />
  ) : null;

  if (showSwitch && !primary && sp.chain === "celo") {
    if (route.celo?.status === "ACTIVE") redirect(`/accounts/safes/${route.celo.id}`);
    return (
      <div className="space-y-6">
        <BackLink label={t("detail.back")} />
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1 className="font-heading text-2xl font-medium">{route.name}</h1>
            <Badge variant="info">{chainLabel(CELO_CHAIN_ID)}</Badge>
          </div>
          <ManageOnGnosis safeId={route.id} />
        </header>
        {chainSwitch}
        {/* The activation panel links its passkey approval to the signing host when it is on. */}
        <SigningLinksProvider links={signingLinksFor(fund.id)}>
          <Suspense fallback={<Skeleton className="h-80 w-full" />}>
            <CeloPanel fundId={fund.id} safeId={route.id} userId={user.id} />
          </Suspense>
        </SigningLinksProvider>
      </div>
    );
  }

  // Pull owners / threshold / Safe{Wallet} confirmations before rendering
  // (30 s debounce inside syncSafe; never fails the page).
  await syncQuietly(fund.id, id);
  // The account's other network is synced after the response: nobody waits.
  const otherId = primary ? primary.id : route.celo?.status === "ACTIVE" ? route.celo.id : null;
  if (otherId) after(() => syncQuietly(fund.id, otherId));

  const safe = await getSafe(fund.id, id);
  if (!safe) notFound();
  const isCelo = primary !== null;
  const name = primary?.name ?? safe.name;
  // The fund token lives on the token's chain only, never on a Celo page.
  const tokenSymbol = isCelo ? null : fund.tokenSymbol;

  const [
    ownerAddresses,
    signingPasskey,
    members,
    recipients,
    relayer,
    fundAccounts,
    hasPasskey,
    migrationRows,
    celoRecipients,
    celoOpen,
  ] = await Promise.all([
    getCurrentOwnerAddresses(fund.id, user.id),
    getSigningPasskeyStatus(fund.id, user.id),
    getEligibleMembers(fund.id),
    getRecipientOptions(fund.id),
    getRelayerStatus(safe.chainId),
    getAccountOptions(fund.id, ""),
    userHasPasskey(user.id),
    isCelo ? [] : safeMigrationRows({ fundId: fund.id, safeId: id, currentUserId: user.id }),
    isCelo ? getCeloRecipientOptions(fund.id) : null,
    getOpenTxCounts(fund.id, !isCelo && otherId ? [otherId] : []),
  ]);
  // What the browser needs to sign with the viewer's passkey (null without
  // one; a legacy MEMBER owner then signs server-side).
  const passkeyHandle: SigningPasskeyHandle | null = signingPasskey
    ? {
        credentialId: signingPasskey.credentialId,
        transports: signingPasskey.transports,
        address: signingPasskey.address,
        rpId: signingPasskeyRpId(
          process.env.APP_DOMAIN ?? "localhost",
          (await headers()).get("host") ?? "",
        ),
      }
    : null;
  const viewer: ViewerOwner = { addresses: ownerAddresses, passkey: passkeyHandle };
  const viewerIsOwner = safe.owners.some((o) =>
    ownerAddresses.some((a) => a.toLowerCase() === o.address.toLowerCase()),
  );

  const token = {
    tokenAddress: fund.tokenAddress,
    tokenChainId: fund.tokenChainId,
    tokenDecimals: fund.tokenDecimals,
  };
  const display: DisplayTokensFund = {
    id: fund.id,
    tokenChainId: fund.tokenChainId,
    showNativeBalance: fund.showNativeBalance,
    showEureBalance: fund.showEureBalance,
  };
  // xDAI / EURe / custom tokens the fund opted into, for a Safe on the fund's
  // chain; CELO and the fund's Celo tokens on a Celo Safe.
  const sameChain = !isCelo && safe.chainId === fund.tokenChainId;
  const hasTokens = sameChain || isCelo;
  const extraTokens = hasTokens ? await getDisplayTokens(display, safe.chainId) : [];
  // One Alchemy round-trip for the balance card and the transfer dialog's
  // token picker; both await it inside their own <Suspense>.
  const balances: Promise<SafeBalances> = Promise.all([
    getSafeBalance(safe.chainId, safe.address, token),
    getExtraBalances(display, hasTokens ? [safe.address] : [], safe.chainId),
  ]).then(([main, extra]) => ({ main, extra }));
  // A Safe whose address differs from its seal or setup is shown, never
  // driven: no proposing, signing or execution from this page. Only a proven
  // (sealed) address is offered for copying and deposits.
  const addressDiffers = safe.addressProof === "differs";
  const addressProven = addressOfferedForDeposit(safe.addressProof);
  const canConfirmAddress =
    membership.role === "OWNER" || safe.owners.some((o) => o.userId === user.id);
  const active = safe.status === "ACTIVE" && !addressDiffers;
  // A Celo page: whether its Gnosis Safe's address is proven (confirmed first).
  const primaryProof =
    primary && safe.addressProof === "unproven" ? await getAddressProof(fund.id, primary.id) : null;
  // Token conversions (services/convert): the pairs this fund is offered
  // (both ends among its display tokens) and this Safe's conversions.
  const [pairs, conversions] = await Promise.all([
    active && sameChain ? offeredPairs(display) : [],
    isCelo ? [] : listSafeConversions(display, safe.id),
  ]);
  // A conversion waiting for its CoW order is worth a fill check on view
  // (PolledConversions below); the rest only changes through the cron.
  const filling = conversions.some((c) => c.status === "FILLING");
  const conversionsCard = {
    safeId: safe.id,
    chainId: safe.chainId,
    threshold: safe.threshold,
    canAct: active && !safe.configWarning,
    hasPasskey,
    me: passkeyHandle,
  };
  // Before deployment the address column holds a `pending:` placeholder.
  const deployed = isDeployedAddress(safe.address);
  const ownersTotal = safe.owners.length;

  // Address → name for summaries and signer lists: owners (current and
  // former) first, then members' La Caisse signer keys (a proposed new owner
  // is usually one), then the fund's accounts / staff cards. An address
  // missing here is flagged "unknown" on open proposals.
  const names: Record<string, string> = {};
  for (const r of recipients) names[r.address.toLowerCase()] = r.label;
  for (const m of members) {
    if (m.signerAddress) names[m.signerAddress.toLowerCase()] = m.name;
    if (m.passkeyAddress) names[m.passkeyAddress.toLowerCase()] = m.name;
  }
  for (const o of [...safe.formerOwners, ...safe.owners]) {
    // An owner nobody named shows as its short address: no name to give.
    if (o.userId || o.label) names[o.address.toLowerCase()] = o.displayName;
  }

  // Counterparty names for the on-chain history: the fund's accounts, the
  // Safe's owners (current and former), and the Safe itself.
  const transferNames: Record<string, string> = {};
  for (const a of fundAccounts) {
    transferNames[a.address.toLowerCase()] = a.name || tAccounts("defaultName");
  }
  for (const o of [...safe.formerOwners, ...safe.owners]) {
    transferNames[o.address.toLowerCase()] = o.displayName;
  }
  if (deployed) transferNames[safe.address.toLowerCase()] = name;

  // Open changes made on both networks: the other side of each.
  const pairIds = safe.pending.flatMap((tx) => (tx.pairId ? [tx.pairId] : []));
  const txPairs = pairIds.length > 0 ? await getPairs(fund.id, pairIds, user.id) : null;
  // Only an account active on both networks can have different signers.
  const celoSafeId = isCelo ? safe.id : route.celo?.status === "ACTIVE" ? route.celo.id : null;

  // Nonces that already have a competing rejection in flight.
  const rejectedNonces = new Set(
    safe.pending.filter((tx) => tx.kind === "REJECTION").map((tx) => tx.nonce),
  );

  // The Safe executes strictly in nonce order: the lowest open nonce is next
  // in line, everything above it waits for it.
  const nextNonce = safe.pending.length > 0 ? safe.pending[0]!.nonce : null;

  // Proposals are mirrored to the Safe Transaction Service only when an
  // external owner may sign there (services/safe/proposals.ts shouldMirror),
  // so the Safe{Wallet} transaction link only resolves for those Safes.
  const hasExternalOwner = safe.owners.some((o) => o.kind === "EXTERNAL");
  const ownerRows = safe.owners.map((o) => ({
    address: o.address,
    kind: o.kind,
    label: o.label,
    displayName: o.displayName,
    userId: o.userId,
    email: o.email,
    image: o.image,
    isFormerMember: o.isFormerMember,
    backedUp: o.backedUp,
    passkeyReplaced: o.passkeyReplaced,
    olderKey: o.passkeyOlderKey,
  }));

  return (
    <SigningLinksProvider links={signingLinksFor(fund.id)}>
    <SignTxHost labels={names}>
    <div className="space-y-6">
      <BackLink label={t("detail.back")} />

      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-heading text-2xl font-medium">{name}</h1>
            {showSwitch && <Badge variant="info">{chainLabel(safe.chainId)}</Badge>}
            <SafeStatusBadge status={safe.status} />
            <Badge variant="outline">
              {t("detail.thresholdChip", {
                threshold: thresholdLabel(safe.threshold, ownersTotal, t),
              })}
            </Badge>
          </div>
          {deployed && (
            <div className="flex flex-wrap items-center gap-3">
              <SafeAddress
                address={safe.address}
                href={isCelo ? explorerAddressUrl(safe.chainId, safe.address) : undefined}
                linkLabel={isCelo ? t("tx.details.viewOnExplorer") : undefined}
                full
                copyable={addressProven}
              />
              {safe.status !== "DEPLOYING" && (
                <a
                  href={safeWalletUrl(safe.chainId, safe.address)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  {t("openInSafeWallet")}
                  <ExternalLink className="size-3" />
                </a>
              )}
            </div>
          )}
        </div>
        {primary ? (
          <ManageOnGnosis safeId={primary.id} />
        ) : (
          <SafeManage
            safeId={safe.id}
            name={safe.name}
            openCount={safe.pending.length + (otherId ? (celoOpen.get(otherId) ?? 0) : 0)}
          />
        )}
      </header>

      {chainSwitch}

      {safe.status === "DEPLOYING" && (
        <Alert>
          <Loader2 className="size-4 animate-spin" />
          <AlertDescription>
            {t("detail.deploying")}
            {safe.deployTxHash && (
              <a
                href={explorerTxUrl(safe.chainId, safe.deployTxHash)}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-1 font-mono text-xs"
              >
                {safe.deployTxHash.slice(0, 10)}…
              </a>
            )}
          </AlertDescription>
        </Alert>
      )}
      {safe.status === "FAILED" && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>{t("detail.deployFailed")}</AlertTitle>
          <AlertDescription className="space-y-2">
            {safe.errorMessage && <p className="break-words">{safe.errorMessage}</p>}
            <RetryDeployButton safeId={safe.id} />
          </AlertDescription>
        </Alert>
      )}
      {safe.configWarning && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>{t("detail.configWarningTitle")}</AlertTitle>
          <AlertDescription className="break-words">
            {t("detail.configWarningBody", { drift: safe.configWarning })}
          </AlertDescription>
        </Alert>
      )}
      {active && celoSafeId && (
        // Read on chain: it streams in, the page does not wait for it.
        <Suspense fallback={null}>
          <DriftSlot
            fundId={fund.id}
            primarySafeId={account.id}
            celoSafeId={celoSafeId}
            onCelo={isCelo}
            hasPasskey={hasPasskey}
            me={passkeyHandle}
          />
        </Suspense>
      )}
      {active && migrationRows.length > 0 && (
        <MigrationBanner
          safeId={safe.id}
          rows={migrationRows}
          threshold={safe.threshold}
          canPropose={viewerIsOwner}
          hasPasskey={hasPasskey}
          me={passkeyHandle}
        />
      )}
      {safe.status === "ACTIVE" && safe.errorMessage && (
        <Alert variant="warning">
          <AlertTriangle className="size-4" />
          <AlertTitle>{t("detail.syncProblem")}</AlertTitle>
          <AlertDescription className="break-words font-mono text-xs">
            {safe.errorMessage}
          </AlertDescription>
        </Alert>
      )}
      {!relayer.configured && (
        <Alert variant="warning">
          <Info className="size-4" />
          <AlertDescription>{t("relayerMissing")}</AlertDescription>
        </Alert>
      )}

      {isCelo && (
        <Suspense fallback={null}>
          <BalanceAlert balances={balances} />
        </Suspense>
      )}

      {deployed && addressDiffers && (
        <Alert variant="destructive" data-testid="address-differs">
          <AlertTriangle className="size-4" />
          <AlertTitle>{t("detail.addressDiffersTitle")}</AlertTitle>
          <AlertDescription>{t("detail.addressDiffersBody")}</AlertDescription>
        </Alert>
      )}
      {deployed && safe.status === "ACTIVE" && safe.addressProof === "unproven" && (
        <Alert variant="warning" id="address-unproven" data-testid="address-unproven">
          <AlertTriangle className="size-4" />
          <AlertTitle>{t("detail.addressUnprovenTitle")}</AlertTitle>
          <AlertDescription>
            <p>{t("detail.addressUnproven")}</p>
            {canConfirmAddress && primary && primaryProof !== "proven" ? (
              // A Celo row: its Gnosis Safe is confirmed first (address-confirm.ts).
              <p className="mt-2" data-testid="address-confirm-gnosis-first">
                {t("detail.addressConfirmGnosisFirst")}{" "}
                <Link href={`/accounts/safes/${primary.id}`} className="underline underline-offset-4">
                  {t("detail.addressOpenGnosis")}
                </Link>
              </p>
            ) : canConfirmAddress ? (
              <div className="mt-2">
                <ConfirmAddressDialog safeId={safe.id} hasPasskey={hasPasskey} names={names} />
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      )}
      {deployed && safe.status === "ACTIVE" && addressProven && (
        <DepositCheckNote
          chainId={safe.chainId}
          address={safe.address}
          threshold={safe.threshold}
          owners={safe.owners}
          hasExternalOwner={hasExternalOwner}
        />
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-border p-3">
          <div className="text-xs text-muted-foreground">{t("detail.balance")}</div>
          <div className="mt-1 text-lg font-medium tabular-nums">
            <Suspense fallback={<Skeleton className="h-6 w-24" />}>
              {isCelo ? (
                <CeloBalance address={safe.address} balances={balances} tokens={extraTokens} />
              ) : (
                <SafeBalance
                  address={safe.address}
                  balances={balances}
                  symbol={fund.tokenSymbol}
                  extraTokens={extraTokens}
                  sameChain={sameChain}
                />
              )}
            </Suspense>
          </div>
        </div>
        <div className="rounded-lg border border-border p-3">
          <div className="text-xs text-muted-foreground">{t("detail.threshold")}</div>
          <div className="mt-1 text-lg font-medium tabular-nums">
            {thresholdLabel(safe.threshold, ownersTotal, t)}
          </div>
          <div className="text-xs text-muted-foreground">
            {t("detail.thresholdHint", { threshold: safe.threshold })}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          {active && (isCelo || fund.tokenAddress) && (
            <Suspense
              fallback={
                <Button size="sm" disabled>
                  <Send className="size-4" />
                  {t("transfer.trigger")}
                </Button>
              }
            >
              <ProposeTransferSlot
                safeId={safe.id}
                chainId={safe.chainId}
                threshold={safe.threshold}
                options={(celoRecipients ?? recipients).filter(
                  (r) => r.address.toLowerCase() !== safe.address.toLowerCase(),
                )}
                address={safe.address}
                balances={balances}
                fundToken={isCelo ? null : { symbol: fund.tokenSymbol }}
                extraTokens={extraTokens}
                hasPasskey={hasPasskey}
                me={passkeyHandle}
              />
            </Suspense>
          )}
          {active && pairs.length > 0 && (
            <Suspense
              fallback={
                <Button size="sm" variant="outline" disabled>
                  <Repeat className="size-4" />
                  {t("conversion.trigger")}
                </Button>
              }
            >
              <ConvertSlot
                safeId={safe.id}
                chainId={safe.chainId}
                threshold={safe.threshold}
                pairs={pairs.map((p) => ({
                  converterId: p.converter.id,
                  fromKey: p.from.key,
                  fromSymbol: p.from.symbol,
                  toSymbol: p.to.symbol,
                }))}
                address={safe.address}
                balances={balances}
                hasPasskey={hasPasskey}
                me={passkeyHandle}
              />
            </Suspense>
          )}
        </div>
      </div>

      {filling ? (
        <Suspense fallback={<ConversionsCard {...conversionsCard} conversions={conversions} />}>
          <PolledConversions fundId={fund.id} display={display} {...conversionsCard} />
        </Suspense>
      ) : (
        conversions.length > 0 && <ConversionsCard {...conversionsCard} conversions={conversions} />
      )}

      {safe.pending.length > 0 && (
        <section id="pending" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-heading text-lg font-medium">
              {t("detail.pendingTitle")}
              <span className="ml-2 text-sm text-muted-foreground tabular-nums">
                {safe.pending.length}
              </span>
            </h2>
            {deployed && safe.status !== "DEPLOYING" && <SyncButton safeId={safe.id} />}
          </div>
          <div className="space-y-3">
            {safe.pending.map((tx) => (
              <PendingTxCard
                nextNonce={nextNonce}
                key={tx.id}
                pair={tx.pairId ? txPairs?.get(tx.pairId) : undefined}
                safeId={safe.id}
                chainId={safe.chainId}
                tx={tx}
                owners={ownerRows}
                threshold={safe.threshold}
                viewer={viewer}
                tokenSymbol={tokenSymbol}
                names={names}
                safeWalletTxHref={
                  deployed && hasExternalOwner
                    ? safeWalletTxUrl(safe.chainId, safe.address, tx.safeTxHash)
                    : null
                }
                canAct={active}
                rejectionProposed={tx.kind !== "REJECTION" && rejectedNonces.has(tx.nonce)}
                hasPasskey={hasPasskey}
                currentUserId={user.id}
                isFundOwner={membership.role === "OWNER"}
                configBlocked={Boolean(safe.configWarning) || addressDiffers}
                accountOnBothChains={celoSafeId !== null}
              />
            ))}
          </div>
        </section>
      )}

      <Tabs
        active={activeTab}
        items={TABS.map((tab) => ({
          value: tab.value,
          label: t(`tabs.${tab.value}`),
        }))}
      />

      {activeTab === "transactions" && (
        <section className="space-y-3">
          <Suspense fallback={<TransfersTableSkeleton />}>
            <SafeTransfersSection
              fundId={fund.id}
              fund={{
                tokenChainId: fund.tokenChainId,
                tokenAddress: fund.tokenAddress,
                tokenDecimals: fund.tokenDecimals,
                tokenSymbol,
                showNativeBalance: fund.showNativeBalance,
                showEureBalance: fund.showEureBalance,
              }}
              safeId={safe.id}
              chainId={safe.chainId}
              address={safe.address}
              accountNames={transferNames}
            />
          </Suspense>
        </section>
      )}

      {activeTab === "signers" && (
        <>
          <OwnersCard
            safeId={safe.id}
            chainId={safe.chainId}
            threshold={safe.threshold}
            owners={ownerRows}
            members={members.map((m) => ({
              userId: m.userId,
              name: m.name,
              email: m.email,
              signerAddress: m.signerAddress,
              passkeyAddress: m.passkeyAddress,
              passkeyDeployed: m.passkeyDeployed,
            }))}
            currentUserId={user.id}
            // Signers are changed from the Gnosis side only.
            canPropose={active && !isCelo}
            hasPasskey={hasPasskey}
            me={passkeyHandle}
          />

          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-heading text-lg font-medium">{t("history.title")}</h2>
              {/* With proposals open the sync sits on that section, above. */}
              {safe.pending.length === 0 && deployed && safe.status !== "DEPLOYING" && (
                <SyncButton safeId={safe.id} />
              )}
            </div>
            <Suspense fallback={<SafeTxListSkeleton />}>
              <HistoryList
                chainId={safe.chainId}
                history={safe.history}
                tokenSymbol={tokenSymbol}
                names={names}
              />
            </Suspense>
          </section>

          {relayer.configured && isLowGas(relayer.balanceWei, safe.chainId) && (
            <Alert variant="warning">
              <Fuel className="size-4" />
              <AlertTitle>{t("relayer.lowGas")}</AlertTitle>
              <AlertDescription>
                {t("relayer.lowGasBody", {
                  balance: formatNative(relayer.balanceWei!),
                  symbol: nativeSymbol(safe.chainId),
                })}
                {relayer.address && (
                  <a
                    href={explorerAddressUrl(safe.chainId, relayer.address)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ml-1 font-mono text-xs"
                  >
                    {relayer.address}
                  </a>
                )}
              </AlertDescription>
            </Alert>
          )}
        </>
      )}
    </div>
    </SignTxHost>
    </SigningLinksProvider>
  );
}

// The warning when Gnosis and Celo have different signers. A failed read
// shows nothing.
async function DriftSlot({
  fundId,
  primarySafeId,
  ...rest
}: {
  fundId: string;
  primarySafeId: string;
  celoSafeId: string;
  onCelo: boolean;
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
}) {
  let drift: Drift | null = null;
  try {
    drift = await getDrift(fundId, primarySafeId);
  } catch (e) {
    console.warn("[safes] drift read failed", e instanceof Error ? e.name : "unknown");
  }
  if (!drift?.differs) return null;
  return (
    <DriftWarning
      {...rest}
      primarySafeId={primarySafeId}
      explained={drift.explainedByOpenPair}
      gnosisOnlyOpen={drift.gnosisOnlyOpen}
    />
  );
}

async function syncQuietly(fundId: string, safeId: string) {
  try {
    await syncSafe({ fundId, safeId });
  } catch (e) {
    console.warn("[safes] page sync failed", safeId, e);
  }
}

function BackLink({ label }: { label: string }) {
  return (
    <div>
      <Link
        href="/accounts"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        {label}
      </Link>
    </div>
  );
}

// A Celo page has no rename or archive of its own: the account has one name.
async function ManageOnGnosis({ safeId }: { safeId: string }) {
  const t = await getTranslations("fund.safes");
  return (
    <Link
      href={`/accounts/safes/${safeId}`}
      className={buttonVariants({ variant: "outline", size: "sm" })}
    >
      <Pencil className="size-4" />
      {t("celo.panel.manageOnGnosis")}
      <ArrowRight className="size-4" />
    </Link>
  );
}

// The activation panel reads both chains: it streams in on its own.
async function CeloPanel({
  fundId,
  safeId,
  userId,
}: {
  fundId: string;
  safeId: string;
  userId: string;
}) {
  const [view, hasPasskey] = await Promise.all([
    getActivationView({ fundId, safeId, userId }),
    userHasPasskey(userId),
  ]);
  return <CeloActivation key={view.safeId} view={view} hasPasskey={hasPasskey} />;
}

async function BalanceAlert({ balances }: { balances: Promise<SafeBalances> }) {
  const t = await getTranslations("fund.safes");
  const { extra } = await balances;
  if (!extra.error) return null;
  return (
    <Alert variant="warning">
      <AlertDescription>{t("balancesError")}</AlertDescription>
    </Alert>
  );
}

// CELO and the fund's Celo tokens: there is no fund token to lead with.
async function CeloBalance({
  address,
  balances,
  tokens,
}: {
  address: string;
  balances: Promise<SafeBalances>;
  tokens: ExtraToken[];
}) {
  const { extra } = await balances;
  return (
    <ExtraBalanceLines
      lines={extraLinesFor(address, tokens, extra)}
      className="text-lg text-foreground"
    />
  );
}

// Before anyone deposits: what to check outside La Caisse, and where. The
// owners are listed with their full addresses; the names next to them were
// typed in La Caisse and prove nothing.
async function DepositCheckNote({
  chainId,
  address,
  threshold,
  owners,
  hasExternalOwner,
}: {
  chainId: number;
  address: string;
  threshold: number;
  owners: SafeDetail["owners"];
  hasExternalOwner: boolean;
}) {
  const t = await getTranslations("fund.safes.verify.page");
  const tSafes = await getTranslations("fund.safes");
  return (
    <section
      className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm"
      data-testid="deposit-check"
    >
      <h2 className="flex items-center gap-1.5 font-medium">
        <ShieldCheck className="size-4 text-muted-foreground" />
        {t("title")}
      </h2>
      <p className="text-muted-foreground">{t("body")}</p>
      <a
        href={safeWalletUrl(chainId, address)}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-3 hover:text-foreground"
      >
        {t("openSafeWallet")}
        <ExternalLink className="size-3" />
      </a>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground select-none">
          {t("ownersSummary", { count: owners.length, threshold })}
        </summary>
        <ul className="mt-1.5 space-y-1.5">
          {owners.map((o) => (
            <li key={o.address} className="min-w-0">
              <SafeAddress
                address={o.address}
                href={explorerAddressUrl(chainId, o.address)}
                linkLabel={tSafes("tx.details.viewOnExplorer")}
                full
                className="max-w-full min-w-0 items-start"
              />
              {(o.userId || o.label) && (
                <span className="block text-muted-foreground italic">
                  {t("ownerName", { name: o.displayName })}
                </span>
              )}
            </li>
          ))}
        </ul>
      </details>
      <p className="text-xs text-muted-foreground">
        {hasExternalOwner ? t("hashExternal") : t("hashNoExternal")}
      </p>
      {hasExternalOwner && <p className="text-xs text-muted-foreground">{t("externalOnly")}</p>}
    </section>
  );
}

// The on-chain history is an Alchemy round-trip (several assets) — stream it
// in its own boundary so the header, balance and open proposals paint first.
async function SafeTransfersSection({
  fundId,
  fund,
  safeId,
  chainId,
  address,
  accountNames,
}: {
  fundId: string;
  fund: SafeTransfersFund;
  safeId: string;
  chainId: number;
  address: string;
  accountNames: Record<string, string>;
}) {
  const t = await getTranslations("fund.accounts");
  const first = await getSafeTransfersFirstPage(fundId, fund, chainId, address);
  return (
    <>
      {first.error && (
        <Alert variant="warning">
          <AlertDescription>{t("transfers.loadError")}</AlertDescription>
        </Alert>
      )}
      <SafeTransfersTable
        safeId={safeId}
        initial={first.transfers}
        initialCursor={first.nextCursor}
        symbol={fund.tokenSymbol}
        accountNames={accountNames}
      />
    </>
  );
}

type SafeBalances = {
  main: { balance: string | null; error: boolean };
  extra: ExtraBalances;
};

// The token balance is an Alchemy round-trip — stream it on its own so the
// signatures (the important part) paint first.
async function SafeBalance({
  address,
  balances,
  symbol,
  extraTokens,
  sameChain,
}: {
  address: string;
  balances: Promise<SafeBalances>;
  symbol: string | null;
  extraTokens: ExtraToken[];
  sameChain: boolean;
}) {
  const t = await getTranslations("fund.safes");
  const {
    main: { balance, error },
    extra,
  } = await balances;
  const lines = extraLinesFor(address, extraTokens, extra, sameChain);
  return (
    <>
      {balance == null ? (
        <span title={error ? t("balancesError") : undefined} className="text-muted-foreground">
          —
        </span>
      ) : (
        `${balance}${symbol ? ` ${symbol}` : ""}`
      )}
      <ExtraBalanceLines lines={lines} className="mt-1 font-normal" />
    </>
  );
}

// "Propose transfer" waits for the balances so its token picker can show
// what each one holds ("EURe · 0.75"): the fund token first, then each extra
// token the fund enabled.
async function ProposeTransferSlot({
  address,
  balances,
  fundToken,
  extraTokens,
  ...dialog
}: {
  safeId: string;
  chainId: number;
  threshold: number;
  options: { address: string; label: string; kind: "ACCOUNT" | "CARD" }[];
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
  address: string;
  balances: Promise<SafeBalances>;
  fundToken: { symbol: string | null } | null; // null on a Celo Safe
  extraTokens: ExtraToken[];
}) {
  const { main, extra } = await balances;
  const held = extra.byAddress.get(address.toLowerCase());
  const tokens: TransferTokenOption[] = [
    ...(fundToken
      ? [{ key: "fund" as const, symbol: fundToken.symbol, balance: main.balance }]
      : []),
    ...extraTokens.map((tok) => ({
      key: tok.key,
      symbol: tok.symbol,
      balance: held?.find((b) => b.key === tok.key)?.amount ?? null,
    })),
  ];
  return <ProposeTransferDialog {...dialog} tokens={tokens} />;
}

// "Convert" waits for the balances too, so the dialog can say what the Safe
// holds of the token being converted.
async function ConvertSlot({
  address,
  balances,
  pairs,
  ...dialog
}: {
  safeId: string;
  chainId: number;
  threshold: number;
  pairs: { converterId: string; fromKey: string; fromSymbol: string; toSymbol: string }[];
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
  address: string;
  balances: Promise<SafeBalances>;
}) {
  const { extra } = await balances;
  const held = extra.byAddress.get(address.toLowerCase());
  const options: ConvertPairOption[] = pairs.map((p) => ({
    converterId: p.converterId,
    from: { symbol: p.fromSymbol, balance: held?.find((b) => b.key === p.fromKey)?.amount ?? null },
    to: { symbol: p.toSymbol },
  }));
  return <ConvertDialog {...dialog} pairs={options} />;
}

// A FILLING conversion is checked against the CoW orderbook on view rather
// than on the cron's next tick; that round-trip (10 s worst case) streams in
// behind the rows already known, so a slow orderbook never holds the page.
async function PolledConversions({
  fundId,
  display,
  ...card
}: {
  fundId: string;
  display: DisplayTokensFund;
  safeId: string;
  chainId: number;
  threshold: number;
  canAct: boolean;
  hasPasskey: boolean;
  me: SigningPasskeyHandle | null;
}) {
  await pollSafeConversions(fundId, card.safeId);
  const conversions = await listSafeConversions(display, card.safeId);
  return <ConversionsCard {...card} conversions={conversions} />;
}
