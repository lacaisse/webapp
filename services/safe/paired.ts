// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { getAddress } from "viem";

import type { FundSafeTxStatus } from "@/services/db/generated/enums";
import { prisma } from "@/services/db/prisma";

import { sameOwnerSet } from "./activation-rule";
import { CELO_CHAIN_ID } from "./config";
import { hasGnosisOnlyScope } from "./pair-scope";
import { readSafeState } from "./relayer";
import type { Hex, SafeErrorCode } from "./types";

// Paired signer changes: a Safe active on Gnosis and on Celo at the same
// address changes its signers on both chains together. Each change is two
// ordinary owner-change transactions, one per chain, written in one database
// transaction with a shared `pairId` (never taken from the client) before
// either can execute; from then on each chain runs on its own (signatures,
// execution, retry, sync). This module reads pairs for the pages; the writes
// live in proposals.ts (proposeOwnerChange, proposeRejection,
// withdrawProposal, proposeMatchOwners).

/** One side of a pair as a proposal returns it. Gnosis first. */
export type PairSide = {
  safeId: string;
  transactionId: string;
  chainId: number;
  safeTxHash: Hex;
  executed: boolean;
  awaitingSignature: boolean;
};

/** A side an action on the whole pair could not act on (reject / withdraw); the others went ahead. */
export type PairSideFailure = {
  safeId: string;
  chainId: number;
  transactionId: string;
  code: SafeErrorCode;
};

/** One side of a pair for the pending cards. Gnosis first. */
export type PairSideView = {
  safeId: string;
  transactionId: string;
  chainId: number;
  safeTxHash: Hex;
  status: FundSafeTxStatus;
  signatures: number; // signatures stored (not all may count on chain)
  threshold: number; // the Safe's cached threshold
  iSigned: boolean; // the viewer (viewerUserId) signed this side
  noGas: boolean; // left PENDING because the relayer could not pay (relayer_no_gas:)
  signerUserIds: (string | null)[]; // who signed this side (withdraw-rule.ts on each side)
};

/** Signer sets of a Gnosis Safe and its active Celo Safe, read on chain. */
export type Drift = {
  differs: boolean;
  // An open pair or an open "match Celo to Gnosis" accounts for the difference.
  explainedByOpenPair: boolean;
  // An open signer change marked "Gnosis only": it widens the difference; match after it.
  gnosisOnlyOpen: boolean;
};

/**
 * The sides of each pair, by pairId, for the fund's own Safes only. Ids that
 * are not pairs of this fund are left out of the map. `viewerUserId` fills
 * `iSigned`.
 */
export async function getPairs(
  fundId: string,
  pairIds: string[],
  viewerUserId?: string,
): Promise<Map<string, PairSideView[]>> {
  const out = new Map<string, PairSideView[]>();
  const ids = [...new Set(pairIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return out;
  const rows = await prisma.fundSafeTransaction.findMany({
    where: { pairId: { in: ids }, safe: { fundId } },
    include: {
      signatures: { select: { userId: true } },
      safe: { select: { id: true, chainId: true, threshold: true, primarySafeId: true } },
    },
    orderBy: [{ createdAt: "asc" }],
  });
  for (const row of rows) {
    if (!row.pairId) continue;
    const list = out.get(row.pairId) ?? [];
    list.push({
      safeId: row.safe.id,
      transactionId: row.id,
      chainId: row.safe.chainId,
      safeTxHash: row.safeTxHash as Hex,
      status: row.status,
      signatures: row.signatures.length,
      threshold: row.safe.threshold,
      iSigned: Boolean(viewerUserId) && row.signatures.some((s) => s.userId === viewerUserId),
      signerUserIds: row.signatures.map((s) => s.userId ?? null),
      noGas: row.status === "PENDING" && (row.errorMessage ?? "").startsWith("relayer_no_gas:"),
    });
    out.set(row.pairId, list);
  }
  // Gnosis (the primary row) first.
  const isCompanion = new Map(rows.map((r) => [r.id, Boolean(r.safe.primarySafeId)]));
  for (const list of out.values()) {
    list.sort((x, y) => Number(isCompanion.get(x.transactionId)) - Number(isCompanion.get(y.transactionId)));
  }
  return out;
}

const OPEN = ["PENDING", "EXECUTING", "FAILED"] as const;

/**
 * Whether the Gnosis Safe `primarySafeId` and its ACTIVE Celo Safe have
 * different signers on chain. Null when there is no active Celo Safe, or a
 * chain read failed. `explainedByOpenPair`: a pair with a side still open
 * (one side may have run already) or an open match accounts for it; the
 * page then shows "waiting" instead of offering a match.
 */
export async function getDrift(fundId: string, primarySafeId: string): Promise<Drift | null> {
  const primary = await prisma.fundSafe.findFirst({
    where: { id: primarySafeId, fundId, primarySafeId: null },
    select: { id: true, chainId: true, address: true },
  });
  if (!primary) return null;
  const celo = await prisma.fundSafe.findFirst({
    where: { fundId, primarySafeId: primary.id, chainId: CELO_CHAIN_ID, status: "ACTIVE" },
    select: { id: true, chainId: true, address: true },
  });
  if (!celo) return null;
  let differs: boolean;
  try {
    const [g, c] = await Promise.all([
      readSafeState({ chainId: primary.chainId, safeAddress: getAddress(primary.address) }),
      readSafeState({ chainId: celo.chainId, safeAddress: getAddress(celo.address) }),
    ]);
    differs = !sameOwnerSet(
      { owners: g.owners.map((o) => getAddress(o)), threshold: g.threshold },
      { owners: c.owners.map((o) => getAddress(o)), threshold: c.threshold },
    );
  } catch (e) {
    console.warn("[safe] drift read failed", primary.id, e instanceof Error ? e.message : e);
    return null;
  }
  if (!differs) return { differs: false, explainedByOpenPair: false, gnosisOnlyOpen: false };
  const openPairs = await prisma.fundSafeTransaction.count({
    where: { safeId: { in: [primary.id, celo.id] }, safe: { fundId }, pairId: { not: null }, status: { in: [...OPEN] } },
  });
  const openMatches = await prisma.fundSafeTransaction.count({
    where: { safeId: celo.id, safe: { fundId }, kind: "MATCH_OWNERS", status: { in: [...OPEN] } },
  });
  // A "Gnosis only" change explains nothing: it will never reach Celo. It
  // is reported on its own, so the warning says to match once it is done.
  const loneRows = await prisma.fundSafeTransaction.findMany({
    where: {
      safeId: primary.id,
      safe: { fundId },
      pairId: null,
      kind: { in: ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD"] },
      status: { in: [...OPEN] },
    },
    select: { summary: true },
  });
  return {
    differs: true,
    explainedByOpenPair: openPairs > 0 || openMatches > 0,
    gnosisOnlyOpen: loneRows.some((r) => hasGnosisOnlyScope(r.summary)),
  };
}
