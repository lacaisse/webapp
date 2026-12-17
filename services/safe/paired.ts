// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import type { FundSafeTxStatus } from "@/services/db/generated/enums";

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
};

/** Signer sets of a Gnosis Safe and its active Celo Safe, read on chain. */
export type Drift = {
  differs: boolean;
  // An open pair or an open "match Celo to Gnosis" accounts for the difference.
  explainedByOpenPair: boolean;
};

/**
 * The sides of each pair, by pairId, for the fund's own Safes only. Ids that
 * are not pairs of this fund are left out of the map.
 */
export async function getPairs(
  fundId: string,
  pairIds: string[],
  viewerUserId?: string,
): Promise<Map<string, PairSideView[]>> {
  void fundId;
  void pairIds;
  void viewerUserId;
  throw new Error("not implemented");
}

/**
 * Whether the Gnosis Safe `primarySafeId` and its ACTIVE Celo Safe have
 * different signers on chain. Null when there is no active Celo Safe, or a
 * chain read failed.
 */
export async function getDrift(fundId: string, primarySafeId: string): Promise<Drift | null> {
  void fundId;
  void primarySafeId;
  throw new Error("not implemented");
}
