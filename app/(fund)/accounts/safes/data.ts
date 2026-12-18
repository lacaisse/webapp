// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { cache } from "react";
import { getTranslations } from "next-intl/server";

import { getBalances } from "@/services/alchemy/balances";
import { formatTokenAmount } from "@/services/alchemy/format";
import { prisma } from "@/services/db/prisma";
import type {
  FundSafeOwnerKind,
  FundSafeSignatureSource,
  FundSafeStatus,
  FundSafeTxKind,
  FundSafeTxStatus,
} from "@/services/db/generated/enums";
import {
  isRelayerConfigured,
  relayerAddress,
  relayerBalance,
} from "@/services/safe/relayer";
import { CELO_CHAIN_ID } from "@/services/safe/config";
import {
  loadSafeTransfers,
  type SafeTransfersFund,
  type SafeTransfersPage,
} from "@/services/safe/transfers";
import { safeAddressProof, type ProofRow } from "@/services/safe/address-seal";
import type { SafeAddressProof } from "@/services/safe/safe-address";
import type { Address, Hex, SafeTxSummary } from "@/services/safe/types";
import { txContextFor } from "@/services/safe/verify/context";
import { checkNotPossible, EMPTY_TX_CONTEXT, kindNeedsContext } from "@/services/safe/verify/context-rule";
import {
  checkSafeTx,
  decodeSafeTx,
  type DecodedSafeTx,
  type RawSafeTx,
  type TxContext,
  type TxMismatch,
} from "@/services/safe/verify/types";

import { signingHost } from "@/services/host/signing";

import { getAccountOptions } from "../data";
import { isDeployedAddress, parseSummary, shortAddress, TX_MISMATCH_PREFIX } from "./format";

// Loaders for the Safes views. cache()-wrapped so repeat reads in one render
// share a round-trip. Every query is scoped by the fund id the page got from
// requireFundRole() — a safe id from the URL is never trusted on its own.
// Balance / relayer reads degrade instead of failing the page.

// The Celo row of a Gnosis Safe, if one exists (at most one per chain).
export type CeloCompanion = { id: string; status: FundSafeStatus; errorMessage: string | null };

const celoCompanion = {
  where: { chainId: CELO_CHAIN_ID },
  select: { id: true, status: true, errorMessage: true },
} as const;

type TokenContext = {
  tokenAddress: string | null;
  tokenChainId: number | null;
  tokenDecimals: number | null;
};

// Transactions still in play: collecting signatures, being executed, or
// failed and retryable.
const OPEN_STATUSES: FundSafeTxStatus[] = ["PENDING", "EXECUTING", "FAILED"];

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/** The address proof of a Safe row; a pending placeholder proves nothing yet. */
function proofOf(r: ProofRow): SafeAddressProof {
  return isDeployedAddress(r.address) ? safeAddressProof(r) : "unproven";
}

/**
 * The address proof of one Safe of the fund (null when there is none). The
 * Celo page reads its Gnosis Safe's with it: a Celo address is confirmed only
 * after the Gnosis one (services/safe/address-confirm.ts).
 */
export const getAddressProof = cache(async (fundId: string, safeId: string): Promise<SafeAddressProof | null> => {
  const row = await prisma.fundSafe.findFirst({
    where: { id: safeId, fundId },
    select: {
      id: true,
      fundId: true,
      chainId: true,
      address: true,
      saltNonce: true,
      setupOwners: true,
      setupThreshold: true,
      addressSeal: true,
    },
  });
  return row ? proofOf(row) : null;
});

export type SafeListRow = {
  id: string;
  name: string;
  chainId: number;
  address: string;
  threshold: number;
  status: FundSafeStatus;
  errorMessage: string | null;
  ownerCount: number;
  pendingCount: number;
  balance: string | null; // human token units, null when unavailable
  celo: CeloCompanion | null;
  addressProof: SafeAddressProof; // services/safe/safe-address.ts
};

async function balancesFor(
  addresses: string[],
  token: TokenContext,
): Promise<{ byAddress: Map<string, string>; error: boolean }> {
  if (addresses.length === 0 || !token.tokenAddress || token.tokenChainId == null) {
    return { byAddress: new Map(), error: false };
  }
  try {
    const balances = await getBalances({
      chainId: token.tokenChainId,
      contractAddress: token.tokenAddress,
      addresses,
    });
    return {
      byAddress: new Map(
        balances.map((b) => [
          b.address.toLowerCase(),
          formatTokenAmount(b.rawBalance, token.tokenDecimals),
        ]),
      ),
      error: false,
    };
  } catch (e) {
    console.warn("[safes] getBalances failed", e);
    return { byAddress: new Map(), error: true };
  }
}

export const getSafes = cache(
  async (
    fundId: string,
    token: TokenContext,
  ): Promise<{ safes: SafeListRow[]; balancesError: boolean }> => {
    const rows = await prisma.fundSafe.findMany({
      // A Celo row is the same account: it is listed with its Gnosis row.
      where: { fundId, archivedAt: null, primarySafeId: null },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        chainId: true,
        companions: celoCompanion,
        address: true,
        threshold: true,
        status: true,
        errorMessage: true,
        fundId: true,
        saltNonce: true,
        setupOwners: true,
        setupThreshold: true,
        addressSeal: true,
        _count: {
          select: {
            owners: { where: { removedAt: null } },
            transactions: { where: { status: { in: OPEN_STATUSES } } },
          },
        },
      },
    });

    // Only Safes on the token's chain can hold the fund token.
    const sameChain = rows.filter(
      (r) => isDeployedAddress(r.address) && r.chainId === token.tokenChainId,
    );
    const { byAddress, error } = await balancesFor(
      sameChain.map((r) => r.address),
      token,
    );

    return {
      safes: rows.map((r) => ({
        id: r.id,
        name: r.name,
        chainId: r.chainId,
        address: r.address,
        threshold: r.threshold,
        status: r.status,
        errorMessage: r.errorMessage,
        ownerCount: r._count.owners,
        pendingCount: r._count.transactions,
        balance: byAddress.get(r.address.toLowerCase()) ?? null,
        celo: r.companions[0] ?? null,
        addressProof: proofOf(r),
      })),
      balancesError: error,
    };
  },
);

export const getSafeBalance = cache(
  async (
    chainId: number,
    address: string,
    token: TokenContext,
  ): Promise<{ balance: string | null; error: boolean }> => {
    if (chainId !== token.tokenChainId || !isDeployedAddress(address)) {
      return { balance: null, error: false };
    }
    const { byAddress, error } = await balancesFor([address], token);
    return { balance: byAddress.get(address.toLowerCase()) ?? null, error };
  },
);

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export type SafeOwnerView = {
  address: string;
  kind: FundSafeOwnerKind;
  label: string | null; // EXTERNAL owners' operator-given label
  displayName: string; // member name/email, external label, or short address
  userId: string | null;
  email: string | null;
  image: string | null;
  isFormerMember: boolean; // MEMBER / PASSKEY whose user left the fund staff
  // PASSKEY owners: whether the credential is synced to a backup (from the
  // last ceremony's flags); null for the other kinds.
  backedUp: boolean | null;
  backupEligible: boolean | null;
  // PASSKEY owner whose credential the member replaced (lost device): the
  // migration banner offers the swap to the new one.
  passkeyReplaced: boolean;
  // While the signing host is on: a PASSKEY owner whose key was made for
  // another RP ID (before the switch). It still signs; it has the signing
  // host's protection once moved and swapped.
  passkeyOlderKey: boolean;
  addedAt: string;
};

export type SafeSignatureView = {
  ownerAddress: string;
  source: FundSafeSignatureSource;
  signedAt: string;
  userName: string | null; // who clicked Sign (LACAISSE)
  userId: string | null; // the same person's id (null: signed outside La Caisse)
};

export type SafeTxView = {
  id: string;
  nonce: number;
  kind: FundSafeTxKind;
  status: FundSafeTxStatus;
  summary: SafeTxSummary | null;
  note: string | null;
  safeTxHash: string;
  txHash: string | null;
  executedAt: string | null;
  executedBy: string | null; // "relayer" | "external"
  errorMessage: string | null;
  createdAt: string;
  proposedBy: { id: string; name: string } | null;
  signatures: SafeSignatureView[];
  pairId: string | null; // shared with the same change on the other network
  // The fields the safeTxHash commits to (null when the stored operation is
  // not 0 or 1), the context the check used and its result. Open rows are
  // checked; settled rows are only decoded.
  raw: RawSafeTx | null;
  ctx: TxContext | null;
  check: SafeTxCheckView;
};

// The check of one row as the page shows it. `mismatch` with `stored` = the
// server already refused the row (errorMessage `tx_mismatch:`); `unavailable`
// = the context could not be loaded now, which is not a verdict.
export type SafeTxCheckView =
  | { state: "ok"; decoded: DecodedSafeTx }
  | { state: "mismatch"; reason: TxMismatch; decoded: DecodedSafeTx | null; stored: boolean }
  | { state: "unavailable"; decoded: DecodedSafeTx | null }
  | { state: "settled"; decoded: DecodedSafeTx | null };


const MISMATCH_REASONS: readonly TxMismatch[] = [
  "hash", "operation", "unknown_call", "kind", "recipient", "amount", "token", "owner", "threshold", "order",
];

export function rawFromRow(
  chainId: number,
  safeAddress: string,
  row: { to: string; value: string; data: string; operation: number; nonce: number },
): RawSafeTx | null {
  if (row.operation !== 0 && row.operation !== 1) return null;
  return {
    chainId,
    safeAddress: safeAddress as Address,
    to: row.to as Address,
    value: row.value,
    data: row.data as Hex,
    operation: row.operation,
    nonce: row.nonce,
  };
}

function decodeOrNull(raw: RawSafeTx | null): DecodedSafeTx | null {
  if (!raw) return null;
  try {
    return decodeSafeTx(raw);
  } catch {
    return null;
  }
}

/**
 * The check view of one row. `ctx` is the loaded context, or "unavailable"
 * when loading it failed; `open` rows are checked, settled ones only decoded.
 */
export function txCheckView(a: {
  raw: RawSafeTx | null;
  row: { safeTxHash: string; kind: string; summary: unknown; errorMessage: string | null };
  open: boolean;
  ctx: TxContext | "unavailable";
}): SafeTxCheckView {
  const { raw, row } = a;
  if (!a.open) return { state: "settled", decoded: decodeOrNull(raw) };
  const stored = row.errorMessage?.startsWith(TX_MISMATCH_PREFIX)
    ? storedReason(row.errorMessage.slice(TX_MISMATCH_PREFIX.length))
    : null;
  if (!raw) return { state: "mismatch", reason: "operation", decoded: null, stored: stored !== null };
  if (a.ctx === "unavailable") {
    const decoded = decodeOrNull(raw);
    return stored
      ? { state: "mismatch", reason: stored, decoded, stored: true }
      : { state: "unavailable", decoded };
  }
  const check = checkSafeTx({
    raw,
    safeTxHash: row.safeTxHash as Hex,
    kind: row.kind,
    summary: row.summary as SafeTxSummary,
    ctx: a.ctx,
  });
  // A token of this transaction could not be read now: no verdict.
  if (checkNotPossible(check, { raw, summary: row.summary, ctx: a.ctx })) {
    return stored
      ? { state: "mismatch", reason: stored, decoded: check.decoded, stored: true }
      : { state: "unavailable", decoded: check.decoded };
  }
  if (!check.ok) return { state: "mismatch", reason: check.reason, decoded: check.decoded, stored: stored !== null };
  // A fresh check that passes wins over a refusal recorded earlier (the
  // server clears it on its next check); the stored one is only shown when
  // no fresh check was possible (above).
  return { state: "ok", decoded: check.decoded };
}

function storedReason(text: string): TxMismatch {
  const word = text.trim().split(/[\s:,.]/)[0] as TxMismatch;
  return MISMATCH_REASONS.includes(word) ? word : "kind";
}

export type SafeDetail = {
  id: string;
  name: string;
  chainId: number;
  address: string;
  threshold: number;
  status: FundSafeStatus;
  deployTxHash: string | null;
  errorMessage: string | null;
  configWarning: string | null; // non-canonical wiring found by sync (review S6)
  // The address against the setup it was created with: "differs" blocks
  // every action and the address is not offered as a deposit address.
  addressProof: SafeAddressProof;
  lastSyncedAt: string | null;
  primarySafeId: string | null; // set on a Celo row: its Gnosis Safe
  celo: CeloCompanion | null; // set on a Gnosis row that has a Celo row
  owners: SafeOwnerView[]; // current (not removed)
  formerOwners: SafeOwnerView[]; // removed on chain, kept for labels
  transactions: SafeTxView[]; // nonce desc, then createdAt desc
  pending: SafeTxView[]; // open, lowest nonce first (execution order)
  history: SafeTxView[]; // settled, newest first
};

function userDisplayName(u: { name: string | null; email: string }): string {
  return u.name?.trim() || u.email;
}

export const getSafe = cache(
  async (fundId: string, safeId: string): Promise<SafeDetail | null> => {
    const safe = await prisma.fundSafe.findFirst({
      where: { id: safeId, fundId, archivedAt: null },
      include: {
        companions: celoCompanion,
        owners: {
          orderBy: { addedAt: "asc" },
          include: {
            signer: {
              select: {
                userId: true,
                user: { select: { name: true, email: true, image: true } },
              },
            },
            passkey: {
              select: {
                userId: true,
                backupState: true,
                backupEligible: true,
                replacedAt: true,
                rpId: true,
                user: { select: { name: true, email: true, image: true } },
              },
            },
          },
        },
        transactions: {
          orderBy: [{ nonce: "desc" }, { createdAt: "desc" }],
          include: {
            proposedBy: { select: { id: true, name: true, email: true } },
            signatures: {
              orderBy: { signedAt: "asc" },
              include: { user: { select: { name: true, email: true } } },
            },
          },
        },
      },
    });
    if (!safe) return null;

    // Which team owners still belong to the fund staff.
    const memberUserIds = safe.owners
      .map((o) => o.signer?.userId ?? o.passkey?.userId)
      .filter((id): id is string => Boolean(id));
    const stillMembers = new Set(
      memberUserIds.length === 0
        ? []
        : (
            await prisma.fundMember.findMany({
              where: { fundId, userId: { in: memberUserIds } },
              select: { userId: true },
            })
          ).map((m) => m.userId),
    );

    const host = signingHost();
    const owners: SafeOwnerView[] = safe.owners.map((o) => {
      const person = o.kind === "PASSKEY" ? o.passkey : o.signer;
      const user = person?.user ?? null;
      const label = o.label?.trim() || null;
      return {
        address: o.address,
        kind: o.kind,
        label,
        displayName: user
          ? userDisplayName(user)
          : (label ?? shortAddress(o.address)),
        userId: person?.userId ?? null,
        email: user?.email ?? null,
        image: user?.image ?? null,
        isFormerMember:
          o.kind !== "EXTERNAL" && (!person || !stillMembers.has(person.userId)),
        backedUp: o.kind === "PASSKEY" ? (o.passkey?.backupState ?? null) : null,
        backupEligible: o.kind === "PASSKEY" ? (o.passkey?.backupEligible ?? null) : null,
        passkeyReplaced: o.kind === "PASSKEY" && Boolean(o.passkey?.replacedAt),
        passkeyOlderKey: isOlderKey(o.kind, o.passkey ?? null, host),
        addedAt: o.addedAt.toISOString(),
      };
    });

    // A FAILED tx stays "open" (retryable) until something executed at its
    // nonce or later — then it's stale and belongs to history.
    const highestExecuted = safe.transactions.reduce(
      (max, tx) => (tx.status === "EXECUTED" ? Math.max(max, tx.nonce) : max),
      -1,
    );
    const isOpenRow = (tx: { status: FundSafeTxStatus; nonce: number }) =>
      tx.status === "PENDING" ||
      tx.status === "EXECUTING" ||
      (tx.status === "FAILED" && tx.nonce > highestExecuted);

    // One context per conversion (tokens + that conversion's orders); a load
    // that fails makes those rows "unavailable", never ok.
    const contexts = new Map<string, Promise<TxContext | "unavailable">>();
    const contextFor = (kind: string, conversionId: string | null) => {
      if (!kindNeedsContext(kind)) return Promise.resolve(EMPTY_TX_CONTEXT);
      const key = conversionId ?? "";
      let p = contexts.get(key);
      if (!p) {
        p = txContextFor({ fundId, chainId: safe.chainId, conversionId }).catch((e: unknown) => {
          console.warn("[safes] transaction context unavailable", safe.id, e instanceof Error ? e.message : e);
          return "unavailable" as const;
        });
        contexts.set(key, p);
      }
      return p;
    };
    const checked = await Promise.all(
      safe.transactions.map(async (tx) => {
        const raw = rawFromRow(safe.chainId, safe.address, tx);
        const open = isOpenRow(tx);
        const ctx = open ? await contextFor(tx.kind, tx.conversionId) : null;
        return {
          raw,
          ctx: ctx === "unavailable" ? null : ctx,
          check: txCheckView({ raw, row: tx, open, ctx: ctx ?? EMPTY_TX_CONTEXT }),
        };
      }),
    );

    const transactions: SafeTxView[] = safe.transactions.map((tx, i) => ({
      id: tx.id,
      nonce: tx.nonce,
      kind: tx.kind,
      status: tx.status,
      summary: parseSummary(tx.summary),
      note: tx.note,
      safeTxHash: tx.safeTxHash,
      pairId: tx.pairId,
      txHash: tx.txHash,
      executedAt: tx.executedAt?.toISOString() ?? null,
      executedBy: tx.executedBy,
      errorMessage: tx.errorMessage,
      createdAt: tx.createdAt.toISOString(),
      proposedBy: tx.proposedBy
        ? { id: tx.proposedBy.id, name: userDisplayName(tx.proposedBy) }
        : null,
      signatures: tx.signatures.map((s) => ({
        ownerAddress: s.ownerAddress,
        source: s.source,
        signedAt: s.signedAt.toISOString(),
        userName: s.user ? userDisplayName(s.user) : null,
        userId: s.userId ?? null,
      })),
      ...checked[i]!,
    }));
    const isOpen = isOpenRow;

    const pending = transactions
      .filter(isOpen)
      .sort((a, b) => a.nonce - b.nonce || a.createdAt.localeCompare(b.createdAt));
    const history = transactions.filter((tx) => !isOpen(tx));

    return {
      id: safe.id,
      name: safe.name,
      chainId: safe.chainId,
      address: safe.address,
      threshold: safe.threshold,
      status: safe.status,
      deployTxHash: safe.deployTxHash,
      errorMessage: safe.errorMessage,
      configWarning: safe.configWarning,
      addressProof: proofOf(safe),
      lastSyncedAt: safe.lastSyncedAt?.toISOString() ?? null,
      primarySafeId: safe.primarySafeId,
      celo: safe.companions[0] ?? null,
      owners: owners.filter((_, i) => safe.owners[i]!.removedAt == null),
      formerOwners: owners.filter((_, i) => safe.owners[i]!.removedAt != null),
      transactions,
      pending,
      history,
    };
  },
);

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

// The addresses the current user owns Safes with in this fund: the signer
// contracts of their signing passkeys (the active one first; a replaced one
// keeps signing on each Safe that lists it until its swap executes, see
// passkeyForSafe) and, while the migration runs, their legacy server-held
// key. Several may be owners of the same Safe mid-swap.
export const getCurrentOwnerAddresses = cache(
  async (fundId: string, userId: string): Promise<string[]> => {
    const [passkeys, signer] = await Promise.all([
      prisma.fundPasskeySigner.findMany({
        where: { fundId, userId },
        orderBy: { createdAt: "desc" },
        select: { address: true, replacedAt: true },
      }),
      prisma.fundSigner.findUnique({
        where: { fundId_userId: { fundId, userId } },
        select: { address: true },
      }),
    ]);
    const active = passkeys.filter((p) => p.replacedAt === null);
    const replaced = passkeys.filter((p) => p.replacedAt !== null);
    return [...active, ...replaced, ...(signer ? [signer] : [])].map((p) => p.address);
  },
);

// The current user's signing passkey for this fund, as the Safe page needs
// it: what the browser passes to the ceremony, and how the card shows it.
export type SigningPasskeyStatus = {
  id: string;
  address: string;
  credentialId: string;
  transports: string[];
  deployed: boolean;
  backupEligible: boolean;
  backupState: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  // The rpID the key was registered for (null: before it was recorded).
  rpId: string | null;
  // Addresses of this member's replaced passkeys that still own an
  // unarchived Safe of the fund (lost-device swaps pending).
  staleOwnerSafes: { id: string; name: string }[];
};

export const getSigningPasskeyStatus = cache(
  async (fundId: string, userId: string): Promise<SigningPasskeyStatus | null> => {
    const row = await prisma.fundPasskeySigner.findFirst({
      where: { fundId, userId, replacedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        address: true,
        credentialId: true,
        transports: true,
        deployedAt: true,
        backupEligible: true,
        backupState: true,
        createdAt: true,
        lastUsedAt: true,
        rpId: true,
      },
    });
    if (!row) return null;
    const stale = await prisma.fundSafeOwner.findMany({
      where: {
        removedAt: null,
        safe: { fundId, archivedAt: null },
        OR: [
          { passkey: { is: { userId, replacedAt: { not: null } } } },
          { signer: { is: { userId } } },
        ],
      },
      select: { safe: { select: { id: true, name: true, primarySafeId: true } } },
    });
    const seen = new Set<string>();
    const staleOwnerSafes: { id: string; name: string }[] = [];
    for (const s of stale) {
      // A Celo row points to its Gnosis account: one entry per account.
      const id = s.safe.primarySafeId ?? s.safe.id;
      if (seen.has(id)) continue;
      seen.add(id);
      staleOwnerSafes.push({ id, name: s.safe.name });
    }
    return {
      id: row.id,
      address: row.address,
      credentialId: row.credentialId,
      transports: row.transports ? row.transports.split(",") : [],
      deployed: Boolean(row.deployedAt),
      backupEligible: row.backupEligible,
      backupState: row.backupState,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      rpId: row.rpId,
      staleOwnerSafes,
    };
  },
);

// Archived Safes (hidden from the main list, restorable — review S7).
export type ArchivedSafeRow = {
  id: string;
  name: string;
  chainId: number;
  address: string;
  archivedAt: string;
  celo: CeloCompanion | null;
};

export const getArchivedSafes = cache(async (fundId: string): Promise<ArchivedSafeRow[]> => {
  const rows = await prisma.fundSafe.findMany({
    where: { fundId, archivedAt: { not: null }, primarySafeId: null },
    orderBy: { archivedAt: "desc" },
    select: {
      id: true,
      name: true,
      chainId: true,
      address: true,
      archivedAt: true,
      companions: celoCompanion,
    },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    chainId: r.chainId,
    address: r.address,
    archivedAt: r.archivedAt!.toISOString(),
    celo: r.companions[0] ?? null,
  }));
});

export type EligibleMember = {
  userId: string;
  name: string;
  email: string;
  image: string | null;
  signerAddress: string | null; // their legacy server-held key, if one ever existed
  passkeyAddress: string | null; // their active signing passkey's signer contract
  passkeyDeployed: boolean;
};

// Fund staff who may own a Safe: OWNER + ADMIN members — with their passkey.
export const getEligibleMembers = cache(
  async (fundId: string): Promise<EligibleMember[]> => {
    const members = await prisma.fundMember.findMany({
      where: { fundId, role: { in: ["OWNER", "ADMIN"] } },
      orderBy: { createdAt: "asc" },
      select: {
        user: { select: { id: true, name: true, email: true, image: true } },
      },
    });
    const userIds = members.map((m) => m.user.id);
    const [signers, passkeys] =
      userIds.length === 0
        ? [[], []]
        : await Promise.all([
            prisma.fundSigner.findMany({
              where: { fundId, userId: { in: userIds } },
              select: { userId: true, address: true },
            }),
            prisma.fundPasskeySigner.findMany({
              where: { fundId, userId: { in: userIds }, replacedAt: null },
              orderBy: { createdAt: "asc" },
              select: { userId: true, address: true, deployedAt: true },
            }),
          ]);
    const signerByUser = new Map(signers.map((s) => [s.userId, s.address]));
    const passkeyByUser = new Map(passkeys.map((p) => [p.userId, p]));
    return members.map(({ user }) => ({
      userId: user.id,
      name: userDisplayName(user),
      email: user.email,
      image: user.image,
      signerAddress: signerByUser.get(user.id) ?? null,
      passkeyAddress: passkeyByUser.get(user.id)?.address ?? null,
      passkeyDeployed: Boolean(passkeyByUser.get(user.id)?.deployedAt),
    }));
  },
);

// ---------------------------------------------------------------------------
// Transfer recipients
// ---------------------------------------------------------------------------

export type RecipientOption = {
  address: string;
  label: string;
  kind: "ACCOUNT" | "CARD";
};

// The fund's named accounts (as the accounts transfer dialog offers) plus the
// cards of the fund's own staff — a small, bounded set. Any other address can
// still be pasted by hand.
export const getRecipientOptions = cache(
  async (fundId: string): Promise<RecipientOption[]> => {
    const [t, tAccounts] = await Promise.all([
      getTranslations("fund.safes"),
      getTranslations("fund.accounts"),
    ]);

    const accounts = await getAccountOptions(fundId, "");
    const options: RecipientOption[] = accounts.map((a) => ({
      address: a.address,
      label: a.name || tAccounts("defaultName"),
      kind: "ACCOUNT",
    }));

    const staff = await prisma.fundMember.findMany({
      where: { fundId },
      select: { userId: true },
    });
    const staffIds = staff.map((s) => s.userId);
    if (staffIds.length > 0) {
      const cards = await prisma.card.findMany({
        where: {
          fundId,
          account: { not: null },
          status: { not: "BLOCKED" },
          member: { fundId, userId: { in: staffIds } },
        },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: {
          account: true,
          holderName: true,
          serialNumber: true,
          member: { select: { firstName: true, lastName: true } },
        },
      });
      const seen = new Set(options.map((o) => o.address.toLowerCase()));
      for (const c of cards) {
        if (!c.account || seen.has(c.account.toLowerCase())) continue;
        seen.add(c.account.toLowerCase());
        const name =
          c.holderName?.trim() ||
          [c.member?.firstName, c.member?.lastName].filter(Boolean).join(" ").trim() ||
          c.serialNumber;
        options.push({
          address: c.account,
          label: t("transfer.cardLabel", { name }),
          kind: "CARD",
        });
      }
    }
    return options;
  },
);

// ---------------------------------------------------------------------------
// On-chain history (Transactions tab)
// ---------------------------------------------------------------------------

// First page of the Safe's token transfers. Only a deployed Safe on the fund's
// token chain has one; degrades to an empty page with an error flag so the
// page renders without the history.
export const getSafeTransfersFirstPage = cache(
  async (
    fundId: string,
    fund: SafeTransfersFund,
    chainId: number,
    address: string,
  ): Promise<SafeTransfersPage & { error: boolean }> => {
    if (!isDeployedAddress(address)) {
      return { transfers: [], nextCursor: null, error: false };
    }
    try {
      const page = await loadSafeTransfers(fundId, fund, address, null, chainId);
      return { ...page, error: false };
    } catch (e) {
      console.warn("[safes] first transfers page failed", e);
      return { transfers: [], nextCursor: null, error: true };
    }
  },
);

// ---------------------------------------------------------------------------
// Relayer
// ---------------------------------------------------------------------------

export type RelayerStatus = {
  configured: boolean;
  address: string | null;
  balanceWei: string | null;
};

export const getRelayerStatus = cache(
  async (chainId: number): Promise<RelayerStatus> => {
    let configured = false;
    try {
      configured = isRelayerConfigured();
    } catch (e) {
      console.warn("[safes] relayer config check failed", e);
      return { configured: false, address: null, balanceWei: null };
    }
    if (!configured) return { configured, address: null, balanceWei: null };

    let address: string | null = null;
    try {
      address = relayerAddress();
    } catch (e) {
      console.warn("[safes] relayer address failed", e);
    }
    let balanceWei: string | null = null;
    try {
      balanceWei = (await relayerBalance(chainId)).toString();
    } catch (e) {
      console.warn("[safes] relayer balance failed", e);
    }
    return { configured, address, balanceWei };
  },
);

// ---------------------------------------------------------------------------
// Celo routing
// ---------------------------------------------------------------------------

// What the Safe page needs to pick the network before it reads anything else.
export type SafeRoute = {
  id: string;
  name: string;
  chainId: number;
  address: string;
  status: FundSafeStatus;
  primarySafeId: string | null;
  celo: CeloCompanion | null;
};

export const getSafeRoute = cache(
  async (fundId: string, safeId: string): Promise<SafeRoute | null> => {
    const row = await prisma.fundSafe.findFirst({
      where: { id: safeId, fundId, archivedAt: null },
      select: {
        id: true,
        name: true,
        chainId: true,
        address: true,
        status: true,
        primarySafeId: true,
        companions: celoCompanion,
      },
    });
    if (!row) return null;
    const { companions, ...route } = row;
    return { ...route, celo: companions?.[0] ?? null };
  },
);

// Transactions waiting on these Safes. A Celo row's are not part of its Gnosis
// row's own list, so the account list and the archive dialog ask for them.
export async function getOpenTxCounts(
  fundId: string,
  safeIds: string[],
): Promise<Map<string, number>> {
  if (safeIds.length === 0) return new Map();
  const rows = await prisma.fundSafeTransaction.groupBy({
    by: ["safeId"],
    where: { safeId: { in: safeIds }, safe: { fundId }, status: { in: ["PENDING", "EXECUTING"] } },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.safeId, r._count._all]));
}

// Where a Celo transfer can be picked to go: the fund's accounts that are
// active on Celo. Fund-key accounts and cards exist on the token's chain only.
// A row is offered under its account's name only when its address seal proves
// it: an address someone with database access wrote must not appear as
// "Main account".
export async function getCeloRecipientOptions(fundId: string): Promise<RecipientOption[]> {
  const rows = await prisma.fundSafe.findMany({
    where: { fundId, chainId: CELO_CHAIN_ID, status: "ACTIVE", primary: { archivedAt: null } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      fundId: true,
      chainId: true,
      address: true,
      saltNonce: true,
      setupOwners: true,
      setupThreshold: true,
      addressSeal: true,
      primary: { select: { name: true } },
    },
  });
  return rows
    .filter((r) => proofOf(r) === "proven")
    .map((r) => ({
      address: r.address,
      label: r.primary!.name,
      kind: "ACCOUNT",
    }));
}

/**
 * A PASSKEY owner's key made before the signing host (its RP ID is not the
 * signing host), while the signing host is on. Also when it was replaced:
 * it controls the Safe until the owner swap has executed.
 */
export function isOlderKey(
  kind: string,
  passkey: { rpId: string | null } | null,
  host: string | null,
): boolean {
  if (!host || kind !== "PASSKEY" || !passkey) return false;
  return (passkey.rpId ?? "").toLowerCase() !== host.toLowerCase();
}
