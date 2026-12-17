// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from "react";
import { Clock, Fuel, Info } from "lucide-react";
import { headers } from "next/headers";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { shortAddress } from "@/services/alchemy/format";
import { requireFundRole, requireUser } from "@/services/auth/dal";
import { requireCurrentFund } from "@/services/fund/server";
import {
  CELO_CHAIN_ID,
  chainLabel,
  explorerAddressUrl,
  nativeSymbol,
  safeWalletUrl,
} from "@/services/safe/config";
import { signingHost } from "@/services/host/signing";
import { passkeyRowRpId, rpIdCoversHost } from "@/services/safe/passkey-rp";
import { getDisplayTokens } from "@/services/token/display-tokens";
import type { ExtraToken } from "@/services/token/extra-tokens";

import { CreateAccountDialog } from "./create-account-dialog";
import { getTokenAccounts } from "./data";
import { ExtraBalanceLines, extraLinesFor } from "./extra-balance-lines";
import { getExtraBalances, type ExtraBalances } from "./extra-balances";
import { userHasPasskey } from "@/services/auth/passkeys";

import {
  getArchivedSafes,
  getEligibleMembers,
  getOpenTxCounts,
  getRelayerStatus,
  getSafes,
  getSigningPasskeyStatus,
} from "./safes/data";
import { SigningKeyCard, type MoveKey } from "./safes/signing-key-card";
import { SigningLinksProvider } from "./safes/signing-host";
import { signingLinksFor } from "./safes/signing-links";
import { celoListTextKey, formatNative, isDeployedAddress, thresholdLabel } from "./safes/format";
import { RetryDeployButton } from "./safes/retry-deploy-button";
import { SafeAddress, SafeListAddress } from "./safes/safe-address";
import { SafeStatusBadge } from "./safes/status-badge";
import { UnarchiveButton } from "./safes/unarchive-button";
import { AccountsTableSkeleton } from "./skeleton";

// Safe actions invoked from this route (create, retry deployment) broadcast a
// transaction and wait for its receipt (relayer.ts, up to 90 s); give them
// room on Vercel.
export const maxDuration = 120;

// Safes default to Gnosis; the fund token's chain wins when it's known.
const DEFAULT_CHAIN_ID = 100;

// Synchronous shell: the header (with its create CTA) and the balance table
// (Alchemy-backed, slow) each stream behind their own <Suspense>.
export default async function AccountsPage() {
  await requireFundRole("ADMIN");
  return (
    <div className="space-y-6">
      <Suspense fallback={<AccountsHeaderFallback />}>
        <AccountsHeader />
      </Suspense>
      <Suspense fallback={<AccountsTableSkeleton />}>
        <AccountsTable />
      </Suspense>
    </div>
  );
}

async function AccountsHeader() {
  const t = await getTranslations("fund.accounts");
  const [user, fund] = await Promise.all([requireUser(), requireCurrentFund()]);
  const chainId = fund.tokenChainId ?? DEFAULT_CHAIN_ID;
  const relayer = await getRelayerStatus(chainId);
  // The same address pays on Celo. Read on its own (streams in below).
  const celoOn = fund.celoEnabledAt !== null && chainId !== CELO_CHAIN_ID;

  // A fund-key account is derived from the minter EOA + CP's Safe factory;
  // a Safe needs the fund token (it holds it) and the platform relayer.
  const canCreateAccount = Boolean(
    fund.tokenMinterEoaAddress && fund.citizenPayAccountFactoryAddress,
  );
  const canCreateSafe = Boolean(fund.tokenAddress) && relayer.configured;
  const [members, signingPasskey, hasPasskey] = await Promise.all([
    canCreateSafe ? getEligibleMembers(fund.id) : Promise.resolve([]),
    canCreateSafe ? getSigningPasskeyStatus(fund.id, user.id) : Promise.resolve(null),
    userHasPasskey(user.id),
  ]);

  // Signing host on: a key registered for another rpID is recommended to move.
  const host = signingHost();
  let moveKey: MoveKey = "none";
  if (host && signingPasskey) {
    const rpId = passkeyRowRpId(
      signingPasskey.rpId,
      process.env.APP_DOMAIN ?? "localhost",
      (await headers()).get("host") ?? "",
    );
    if (rpId !== host) moveKey = rpIdCoversHost(rpId, host) ? "works" : "blocked";
  }

  return (
    <SigningLinksProvider links={signingLinksFor(fund.id)}>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-heading text-2xl font-medium">{t("title")}</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            {t("description")}
          </p>
          <p className="max-w-2xl text-sm text-muted-foreground">
            {t("reservesHint")}
          </p>
        </div>
        <CreateAccountDialog
          canCreateAccount={canCreateAccount}
          canCreateSafe={canCreateSafe}
          members={members.map((m) => ({
            userId: m.userId,
            name: m.name,
            email: m.email,
            image: m.image,
            passkeyAddress: m.passkeyAddress,
            passkeyDeployed: m.passkeyDeployed,
          }))}
          currentUserId={user.id}
          hasPasskey={hasPasskey}
        />
      </header>

      {!canCreateAccount && !canCreateSafe && (
        <Alert>
          <Info className="size-4" />
          <AlertDescription>{t("notConnected")}</AlertDescription>
        </Alert>
      )}

      {canCreateSafe && relayer.address && (
        // The relayer EOA pays the network fees of Safes. Closed by default,
        // so nobody takes its address for a place to send the fund's money.
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">
            <Fuel className="mr-2 inline size-4" />
            {t("relayer.summary", {
              balance: relayer.balanceWei ? formatNative(relayer.balanceWei) : "—",
            })}
            {celoOn && (
              <Suspense fallback={<span className="animate-pulse"> · …</span>}>
                <CeloRelayerBalance />
              </Suspense>
            )}
          </summary>
          <div className="mt-2 space-y-1 pl-6">
            <p>{t("relayer.notDeposit")}</p>
            <SafeAddress
              address={relayer.address}
              href={explorerAddressUrl(chainId, relayer.address)}
              linkLabel={t("relayer.explorer")}
            />
          </div>
        </details>
      )}

      {canCreateSafe && <SigningKeyCard status={signingPasskey} hasPasskey={hasPasskey} moveKey={moveKey} />}
    </SigningLinksProvider>
  );
}

async function CeloRelayerBalance() {
  const { balanceWei } = await getRelayerStatus(CELO_CHAIN_ID);
  return (
    <span className="whitespace-nowrap">
      {" · "}
      {balanceWei ? formatNative(balanceWei) : "—"} {nativeSymbol(CELO_CHAIN_ID)}
    </span>
  );
}

async function AccountsTable() {
  const t = await getTranslations("fund.accounts");
  const tSafes = await getTranslations("fund.safes");
  const fund = await requireCurrentFund();

  const token = {
    tokenAddress: fund.tokenAddress,
    tokenChainId: fund.tokenChainId,
    tokenDecimals: fund.tokenDecimals,
  };
  const [{ accounts, balancesError }, { safes, balancesError: safesBalancesError }, archived] =
    await Promise.all([
      getTokenAccounts(fund.id, token),
      getSafes(fund.id, token),
      getArchivedSafes(fund.id),
    ]);

  // xDAI / EURe / custom-token lines the fund opted into (Settings → Token):
  // one read for every row. Safes on another chain can't hold them.
  const sameChainSafes = safes.filter((s) => s.chainId === fund.tokenChainId);
  const [extraTokens, extra] = await Promise.all([
    getDisplayTokens(fund),
    getExtraBalances(fund, [
      ...accounts.map((a) => a.address),
      ...sameChainSafes.map((s) => s.address),
    ]),
  ]);

  // Accounts also active on Celo (same address): their Celo balances stream in
  // on their own. None, no Celo read.
  const celoSafes = safes.filter((s) => s.celo?.status === "ACTIVE");
  const celoPending = await getOpenTxCounts(
    fund.id,
    celoSafes.map((s) => s.celo!.id),
  );
  const celoBalances =
    celoSafes.length > 0
      ? Promise.all([
          getDisplayTokens(fund, CELO_CHAIN_ID),
          getExtraBalances(
            fund,
            celoSafes.map((s) => s.address),
            CELO_CHAIN_ID,
          ),
        ])
      : null;

  const formatBalance = (balance: string | null) =>
    balance == null
      ? "—"
      : `${balance}${fund.tokenSymbol ? ` ${fund.tokenSymbol}` : ""}`;

  return (
    <>
      {(balancesError || safesBalancesError) && (
        <Alert variant="warning">
          <AlertDescription>{t("balancesError")}</AlertDescription>
        </Alert>
      )}

      {accounts.length === 0 && safes.length === 0 ? (
        <div className="rounded-lg border border-border py-12 text-center text-sm text-muted-foreground">
          {t("empty")}
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("table.name")}</TableHead>
              <TableHead>{t("table.address")}</TableHead>
              <TableHead>{t("table.security")}</TableHead>
              <TableHead className="text-right">{t("table.balance")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {accounts.map((a) => (
              <TableRow key={a.id}>
                <TableCell>
                  <Link
                    href={`/accounts/${a.id}`}
                    className="font-medium hover:underline"
                  >
                    {a.name || t("defaultName")}
                  </Link>
                  {a.saltNonce === 0 && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t("defaultBadge")}
                    </span>
                  )}
                  {a.kind === "SOURCE" && (
                    <span className="ml-2 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                      {t("sourceBadge")}
                    </span>
                  )}
                  {a.kind === "SOURCE" && a.serial && (
                    <div className="font-mono text-xs text-muted-foreground">
                      {a.serial}
                    </div>
                  )}
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">
                  {shortAddress(a.address)}
                </TableCell>
                <TableCell className="min-w-52 text-muted-foreground">
                  {t("security.fundKey")}
                  <div className="text-xs">{t("security.fundKeyUse")}</div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatBalance(a.balance)}
                  <ExtraBalanceLines
                    lines={extraLinesFor(a.address, extraTokens, extra)}
                  />
                </TableCell>
              </TableRow>
            ))}
            {safes.map((s) => (
              <TableRow key={s.id}>
                <TableCell>
                  <Link
                    href={`/accounts/safes/${s.id}`}
                    className="font-medium hover:underline"
                  >
                    {s.name}
                  </Link>
                  {s.celo && (
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {s.celo.status === "ACTIVE" ? (
                        <Link href={`/accounts/safes/${s.celo.id}`} className="hover:underline">
                          <Badge variant="info">{chainLabel(CELO_CHAIN_ID)}</Badge>
                        </Link>
                      ) : (
                        <Link
                          href={`/accounts/safes/${s.id}?chain=celo`}
                          className="inline-flex flex-wrap items-center gap-1.5 hover:underline"
                        >
                          <Badge variant="outline">
                            <Clock />
                            {chainLabel(CELO_CHAIN_ID)}
                          </Badge>
                          <span className="text-xs text-muted-foreground">
                            {tSafes(celoListTextKey(s.celo) as never)}
                          </span>
                        </Link>
                      )}
                      {(celoPending.get(s.celo.id) ?? 0) > 0 && s.celo.status === "ACTIVE" && (
                        <Badge variant="warning">
                          {tSafes("table.pendingCount", { count: celoPending.get(s.celo.id)! })}
                        </Badge>
                      )}
                    </div>
                  )}
                </TableCell>
                <TableCell>
                  {isDeployedAddress(s.address) && s.status === "ACTIVE" ? (
                    <SafeListAddress
                      address={s.address}
                      proof={s.addressProof}
                      href={safeWalletUrl(s.chainId, s.address)}
                      linkLabel={tSafes("openInSafeWallet")}
                    />
                  ) : (
                    // Not deployed yet: the address column holds a placeholder.
                    <SafeStatusBadge status={s.status} />
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tabular-nums">
                      {t("security.safe", {
                        threshold: thresholdLabel(s.threshold, s.ownerCount, tSafes),
                        m: s.ownerCount,
                      })}
                    </span>
                    {s.pendingCount > 0 && (
                      <Badge variant="warning">
                        {tSafes("table.pendingCount", { count: s.pendingCount })}
                      </Badge>
                    )}
                    {s.status === "FAILED" && <RetryDeployButton safeId={s.id} />}
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatBalance(s.balance)}
                  <ExtraBalanceLines
                    lines={extraLinesFor(
                      s.address,
                      extraTokens,
                      extra,
                      s.chainId === fund.tokenChainId,
                    )}
                  />
                  {celoBalances && s.celo?.status === "ACTIVE" && (
                    <Suspense fallback={<Skeleton className="mt-1 ml-auto h-4 w-20" />}>
                      <CeloBalanceLines address={s.address} balances={celoBalances} />
                    </Suspense>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {archived.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-heading text-lg font-medium">{tSafes("archived.title")}</h2>
          <p className="text-sm text-muted-foreground">{tSafes("archived.description")}</p>
          <ul className="divide-y divide-border rounded-md border border-border">
            {archived.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {s.name}
                    {s.celo?.status === "ACTIVE" && (
                      <Badge variant="info">{chainLabel(CELO_CHAIN_ID)}</Badge>
                    )}
                  </div>
                  {isDeployedAddress(s.address) && (
                    <SafeAddress
                      address={s.address}
                      href={safeWalletUrl(s.chainId, s.address)}
                      linkLabel={tSafes("openInSafeWallet")}
                    />
                  )}
                </div>
                <UnarchiveButton safeId={s.id} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

async function CeloBalanceLines({
  address,
  balances,
}: {
  address: string;
  balances: Promise<[ExtraToken[], ExtraBalances]>;
}) {
  const [tokens, extra] = await balances;
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      <div className="font-medium">{chainLabel(CELO_CHAIN_ID)}</div>
      <ExtraBalanceLines lines={extraLinesFor(address, tokens, extra)} />
    </div>
  );
}

function AccountsHeaderFallback() {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="space-y-1">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-4 w-72" />
      </div>
      <Skeleton className="h-9 w-32" />
    </header>
  );
}
