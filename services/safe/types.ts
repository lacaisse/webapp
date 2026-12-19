// SPDX-License-Identifier: AGPL-3.0-or-later

// Shared types for the fund Safe (multisig) feature. Pure — importable from
// client components, server actions and services alike. Everything that
// touches the chain or the DB lives in the sibling modules (see the header
// of services/safe/config.ts for the module map).

import type { ExtraTokenKey } from "@/services/token/extra-tokens";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

// Safe 1.4.1 `SafeTx` struct (what execTransaction consumes and what the
// EIP-712 `safeTxHash` is computed over). Gas fields are always zero here:
// our relayer pays the gas and asks for no refund.
export type SafeTx = {
  to: Address;
  value: bigint;
  data: Hex;
  // 0 = Call. 1 = DelegateCall, allowed to the chain's MultiSendCallOnly only
  // (a batch of plain calls) — safe-tx.ts::assertAllowedOperation.
  operation: 0 | 1;
  safeTxGas: bigint;
  baseGas: bigint;
  gasPrice: bigint;
  gasToken: Address;
  refundReceiver: Address;
  nonce: bigint;
};

// Human summary stored on FundSafeTransaction.summary (JSON) — the UI renders
// a transaction from this, never by decoding calldata. `*Label` fields are
// resolved at proposal time (member name, account name, external owner
// label) so history stays readable after renames.
export type OwnerHolder = { holderUserId: string | null; holderName: string | null };

// A signer change made on Gnosis alone on an account active on Gnosis and
// Celo, by the team's choice (services/safe/pair-scope.ts GNOSIS_ONLY_SCOPE).
// Written by the server only; verify/check.ts allows it on these four kinds
// on Gnosis. Absent: the usual change (a pair side, or a one-chain account).
export type OwnerChangeScope = "gnosis_only";

export type SafeTxSummary =
  | {
      kind: "TOKEN_TRANSFER";
      amount: string; // human decimal in token units ("12.50")
      recipient: Address;
      recipientLabel: string | null;
      // Which balance moved ("fund", "native", "eure" or a custom token's
      // `custom:<lowercased address>`). Missing on rows written before
      // multi-token transfers: treat as "fund" (and show the fund's symbol).
      token?: "fund" | ExtraTokenKey;
      symbol?: string; // frozen at proposal time ("EURe", "xDAI", "USDC.e", fund symbol)
      // The ERC-20 contract the Safe calls (checksummed), null for the native
      // coin (a plain value transfer). Lets signers see which contract really
      // moves, not just a symbol. Missing on rows written before it existed.
      contract?: Address | null;
    }
  | {
      kind: "ADD_OWNER";
      scope?: OwnerChangeScope;
      owner: Address;
      ownerLabel: string | null;
      threshold: number; // threshold after the change
      // On-chain threshold when the change was proposed (so the UI can show
      // "2 → 1"). Missing on rows written before it existed.
      previousThreshold?: number;
      // Who holds an external wallet (a team member or a typed name), for the
      // rules on one person's keys. Display data like the label.
      holder?: OwnerHolder;
    }
  | {
      kind: "REMOVE_OWNER";
      scope?: OwnerChangeScope;
      owner: Address;
      ownerLabel: string | null;
      threshold: number; // threshold after the change
      previousThreshold?: number; // on-chain threshold at proposal time
    }
  | {
      kind: "SWAP_OWNER";
      scope?: OwnerChangeScope;
      oldOwner: Address;
      oldOwnerLabel: string | null;
      newOwner: Address;
      newOwnerLabel: string | null;
      // Set when the swap moves a member's owner key: from a server-held
      // FundSigner to their passkey signer (`server_key`), or from a lost /
      // replaced passkey to the new one (`replaced_passkey`). Recorded so
      // the Safe's history says what the swap was for.
      migration?: OwnerMigrationReason;
      holder?: OwnerHolder;
    }
  | {
      kind: "CHANGE_THRESHOLD";
      scope?: OwnerChangeScope;
      threshold: number; // new threshold
      previousThreshold?: number; // on-chain threshold at proposal time
    }
  | {
      // One on-chain step of a token conversion (services/convert): a
      // MultiSendCallOnly batch, or a single call. Signers see what moves
      // and every inner call, never calldata.
      kind: "CONVERSION";
      conversionId: string;
      converterId: string; // registry id ("eure-bread")
      step: number; // 1-based: which of the conversion's proposals this is
      steps: number; // how many proposals the conversion takes in all
      label: string; // the leg's step label ("swap", "mint", "burn")
      from: { symbol: string; amount: string }; // the conversion's input
      to: { symbol: string; minAmount: string }; // the minimum it must yield
      // What the step needs beforehand and until when (a CoW order's validTo).
      validUntil?: string; // ISO
      calls: { to: Address; label: string; value?: string }[]; // value in wei when non-zero
    }
  | { kind: "REJECTION"; rejectsNonce: number }
  | {
      // Owner changes on a Celo Safe that bring it to the Gnosis signer set
      // (one MultiSendCallOnly batch).
      kind: "MATCH_OWNERS";
      added: { address: Address; label: string | null }[];
      removed: { address: Address; label: string | null }[];
      threshold: number; // threshold after the change
      previousThreshold: number;
      // "match Celo to Gnosis" on an active Celo Safe (any nonce); absent on
      // the activation's own update (nonce 0 only). verify/check.ts matchOwners.
      purpose?: "match";
    };

// Why an owner row should be swapped for the member's current passkey
// signer (services/safe/migration.ts).
export type OwnerMigrationReason = "server_key" | "replaced_passkey";

export type SafeErrorCode =
  | "config" // env / contracts missing
  | "unsupported_chain"
  | "relayer_not_configured"
  | "relayer_failed" // send / receipt failure before or without a mined tx
  | "tx_reverted" // mined but status 0, or simulation reverted
  | "tx_service" // Safe queue service / Transaction Service HTTP or shape error
  | "not_owner" // the acting signer is not an owner of the Safe
  | "already_signed"
  | "threshold" // not enough signatures to execute
  | "nonce" // stale / conflicting nonce
  | "invalid_signature"
  | "not_found"
  | "queue_full" // open-proposal cap reached (review S9)
  | "holds_value" // archive refused: the Safe still holds funds (review S7)
  | "passkey_missing" // a team owner has no (deployed) signing passkey for this fund
  | "passkey_exists" // the member already has an active signing passkey here
  | "passkey_replaced" // the member's owner on this Safe is a replaced passkey: swap it first
  | "passkey_replace_pending" // a previous replacement still owns a Safe: no new one until swapped
  | "passkey_rate_limited" // too many signing passkeys registered recently
  | "rules_spare_owner" // owner rules: owners must be ≥ threshold + 1 (lost-key recovery)
  | "rules_one_person" // owner rules: one person's keys alone must not meet the threshold
  | "server_key_retired" // LEGACY key no longer signs (migrated / erased)
  | "operation_refused" // DelegateCall to anything but MultiSendCallOnly
  | "invalid_state" // e.g. acting on a non-ACTIVE safe or non-PENDING tx
  | "withdraw_signed" // withdraw refused to an owner: someone besides the proposer signed (withdraw-rule.ts)
  | "celo_off" // the fund has not switched Celo on
  | "celo_limit" // the per-fund cap on Celo accounts or activation sends
  | "chains_differ" // paired change refused: signer sets differ between chains
  | "change_one_chain" // an unpaired signer change on an account now active on both chains: withdraw or reject it
  | "pair_impossible" // a paired signer change cannot be made now (PairImpossibleReason): "Gnosis only" may be chosen
  | "pair_possible" // "Gnosis only" was asked while the pair is possible: propose the pair
  | "match_stale" // a match proposed before the signers changed again: withdraw it and match again
  | "owner_change_open" // a signer change is still open on Gnosis
  | "founding_unknown" // the signer set the address came from can't be found
  | "founders_unavailable" // too few founding signers can still approve
  | "activation_stale" // signers changed on Gnosis since approvals started
  | "relayer_no_gas" // the relayer can't pay for the send
  | "celo_address_taken" // the founding signers already used this address on Celo
  | "celo_unverified" // the Celo address's history or state cannot settle whose Safe it is now: nothing is sent until it can
  | "tx_mismatch" // the stored fields do not decode to what the proposal says (services/safe/verify)
  | "signer_mismatch" // a passkey signer row does not match its derived address / pinned verifiers
  | "owner_key_changed" // a team member's active signing key is not the one the form showed
  | "address_mismatch" // the Safe's address differs from its seal or recorded setup (address-seal.ts)
  | "address_unconfirmed" // Celo: the Gnosis Safe's address is not proven yet; confirm it on its page first
  | "config_drift" // the Safe's singleton / guard / modules / fallback handler are not canonical
  | "owner_refused" // the new owner is not allowed (e.g. a contract or the Safe itself)
  | "recipient_refused" // the recipient is not allowed (e.g. the Safe itself)
  | "replace_below_quorum" // replacing a key would leave a Safe below its threshold: acknowledgement needed
  | "price_refused" // a conversion quote is too far from the reference price, or no price
  | "conversion_open" // a conversion is still in progress on this Safe
  | "signing_moved" // signing happens on the signing host
  | "signing_key_elsewhere" // the key's rpID does not fit where it is used (e.g. a signing-host key while that host is off)
  | "rate_limited"; // too many attempts

export class SafeError extends Error {
  readonly code: SafeErrorCode;
  constructor(code: SafeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SafeError";
    this.code = code;
  }
}

export function isSafeError(e: unknown): e is SafeError {
  return e instanceof SafeError;
}

/**
 * Why a signer change cannot go on Gnosis and Celo together now
 * (docs/safe-celo.md "Paired changes"): the two signer sets differ, Celo
 * cannot be read, or the new signer's contract cannot be created on Celo
 * (relayer out of CELO, send failed). The team may then choose "Gnosis only".
 */
export type PairImpossibleReason = "chains_differ" | "celo_unreadable" | "celo_signer";

export class PairImpossibleError extends SafeError {
  readonly reason: PairImpossibleReason;
  constructor(reason: PairImpossibleReason, message: string, options?: { cause?: unknown }) {
    super("pair_impossible", message, options);
    this.name = "PairImpossibleError";
    this.reason = reason;
  }
}
