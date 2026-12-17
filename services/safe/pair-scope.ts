// SPDX-License-Identifier: AGPL-3.0-or-later

// Pure rules shared by the server (proposals.ts) and the pending-transaction
// card: when a signer change on an account active on Gnosis and Celo may go
// on one chain only. No database, no chain read, no React: the card applies
// the very rule the server applies, on its first render.

/** Row error prefix of a lone change (tryExecute and the sign / prepare refusal write it). */
export const LONE_CHANGE_ERROR_PREFIX = "change_one_chain:";

/**
 * Summary mark of a signer change the team chose to make on Gnosis only
 * (Celo behind or unreachable, docs/safe-celo.md "Paired changes"). The
 * server writes it after checking that a pair was impossible; the signing
 * dialog and the card show it as "Gnosis only".
 */
export const GNOSIS_ONLY_SCOPE = "gnosis_only";

/** The kinds that may carry the mark (verify/check.ts refuses it elsewhere). */
export const GNOSIS_ONLY_KINDS: readonly string[] = ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD"];

/** Owner changes other than a match (the one Celo-only change, by design). */
const PAIRED_KINDS = GNOSIS_ONLY_KINDS;

/** The summary carries the gnosis_only mark (whatever its kind: the check judges that). */
export function hasGnosisOnlyScope(summary: unknown): boolean {
  return (
    !!summary &&
    typeof summary === "object" &&
    !Array.isArray(summary) &&
    (summary as Record<string, unknown>).scope === GNOSIS_ONLY_SCOPE
  );
}

/**
 * A signer change that is not part of a pair, on a Safe whose account is
 * active on both chains (e.g. proposed on Gnosis while Celo was still
 * activating): run alone it would set the chains apart, so it is neither
 * signed nor executed; withdraw or reject it and propose it again.
 *
 * Not lone: a pair side, a match, any other kind, a Safe whose account is on
 * one chain, and a Gnosis row marked gnosis_only (the team chose it, the
 * signers see it labelled; verify/check.ts limits the mark to the owner
 * change kinds on Gnosis). The mark is honoured on the Gnosis row only: a
 * Celo row carrying it is still lone (and refused by the check anyway).
 */
export function isLoneOwnerChange(a: {
  kind: string;
  pairId: string | null | undefined;
  summary: unknown;
  onGnosisRow: boolean;
  accountOnBothChains: boolean;
}): boolean {
  if (!a.accountOnBothChains || a.pairId || !PAIRED_KINDS.includes(a.kind)) return false;
  if (a.onGnosisRow && hasGnosisOnlyScope(a.summary)) return false;
  return true;
}
