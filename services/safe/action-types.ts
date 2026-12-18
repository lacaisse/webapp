// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";

import { REAUTH_REQUIRED } from "@/services/auth/step-up-types";
import type { FundRole } from "@/services/db/generated/enums";
import type { PairSide } from "./paired";
import type { QuorumRisk, SignerCheck } from "./passkey-signers";
import type { SignableTx } from "./signing-core";
import type { SafeTransfersPage } from "./transfers";
import type { PairImpossibleReason } from "./types";

// Result types of the Safe server actions (services/safe/admin-actions.ts).
// Kept out of the "use server" file, which may only export async functions.

// `reauth_required`: the action wants a fresh re-authentication first
// (services/auth/step-up.ts); the dialogs open the re-auth dialog and retry.
// The vocabulary itself lives in services/auth/step-up-types.ts, shared with
// the other step-up consumers (the /token mint/burn actions).
export { REAUTH_REQUIRED, isReauthRequired } from "@/services/auth/step-up-types";
export type ActionError = { error: string; code?: typeof REAUTH_REQUIRED };

// Every result that may carry `reauth_required` includes ActionError.
export type SafeActionResult = ActionError | { ok: true };
// The confirm-address dialog: what the chain says now.
export type SafeOnChainResult =
  | ActionError
  | { ok: true; address: string; chainId: number; owners: string[]; threshold: number };
export type CreateSafeActionResult = ActionError | { ok: true; safeId: string };
// A signer change: the pair can't be made now (which reason), or "Gnosis
// only" was asked while it can (the dialog goes back to the pair).
export type ProposeOwnerChangeActionResult =
  | ProposeActionResult
  | { error: string; code: "pair_impossible"; reason: PairImpossibleReason }
  | { error: string; code: "pair_possible" };
export type ProposeActionResult =
  | ActionError
  | {
      ok: true;
      transactionId: string;
      safeTxHash: string;
      executed: boolean;
      txHash: string | null;
      // The proposer owns the Safe with a passkey: the proposal is stored
      // unsigned and the dialog runs the signing ceremony next.
      awaitingSignature: boolean;
      // A paired change (Gnosis and Celo): every side, Gnosis first; the
      // fields above are the first side's. Each side is signed on its own
      // (one passkey ceremony per side).
      pair?: PairSide[];
      // Reject on a pair: sides that could not be rejected, with the message.
      pairFailures?: PairSideError[];
    };

// A side of a pair an action could not act on (the other sides went ahead).
export type PairSideError = { safeId: string; chainId: number; transactionId: string; error: string };

// While SIGNING_HOST is set, the fund host's signing and key registration
// actions answer this: the browser goes to `signingUrl` (a full-page
// navigation to the signing host) instead.
export type SigningMovedError = { error: string; code: "signing_moved"; signingUrl: string };

export type SignActionResult =
  | ActionError
  | SigningMovedError
  | { ok: true; executed: boolean; txHash: string | null };

// Signing passkey registration (services/safe/passkey-actions.ts).
export type PasskeyRegistrationStartResult =
  | ActionError
  // Replacing would leave these Safes below their threshold: ask again with
  // acknowledgeQuorum: true after showing them.
  | { error: string; code: "replace_below_quorum"; risks: QuorumRisk[] }
  | SigningMovedError
  | { ok: true; challengeId: string; options: PublicKeyCredentialCreationOptionsJSON };
export type QuorumRisksActionResult = { error: string } | { ok: true; risks: QuorumRisk[] };
export type PasskeyRegistrationFinishResult =
  | { error: string }
  | SigningMovedError
  | {
      ok: true;
      address: string;
      deployed: boolean;
      backupEligible: boolean;
      backupState: boolean;
      deployError: string | null;
    };
export type PasskeyDeployResult = ActionError | { ok: true; address: string };

// prepareSigningAction: the transaction as the browser must decode, re-hash
// and show it, and the key to sign with (services/safe/signing-core.ts).
export type PrepareSigningActionResult = { error: string } | SigningMovedError | ({ ok: true } & SignableTx);

// The signing host's actions (services/safe/signing-host-actions.ts).
// `code` names the SafeErrorCode where the page may act on it (e.g.
// `already_signed`, `passkey_missing`, `signing_key_elsewhere`).
export type HostActionError = { error: string; code?: string };
export type HostPrepareSigningResult = HostActionError | ({ ok: true } & SignableTx);
export type HostSignResult =
  | HostActionError
  | {
      ok: true;
      executed: boolean;
      txHash: string | null;
      backUrl: string;
      // A pair: the other network's signing page, when this person can sign it too.
      next?: { url: string; chainId: number } | null;
      // Stored, but sending (or the activation's deployment) failed: not an error.
      notSent?: { reason: "no_gas" | "failed"; activation: boolean } | null;
    };
export type HostKeyStartResult =
  | HostActionError
  | { error: string; code: "replace_below_quorum"; risks: QuorumRisk[] }
  | { ok: true; challengeId: string; options: PublicKeyCredentialCreationOptionsJSON };
export type HostKeyFinishResult =
  | HostActionError
  | {
      ok: true;
      address: string;
      deployed: boolean;
      backupEligible: boolean;
      backupState: boolean;
      deployError: string | null;
    };
export type HostKeyDeployResult = HostActionError | { ok: true; address: string };
export type HostQuorumRisksResult = HostActionError | { ok: true; risks: QuorumRisk[] };

// A team member who could own a Safe, with the signing key a new Safe would
// list for them (listSafeSignerCandidatesAction): the derived address and
// the result of checking the stored row against it, so the forms show the
// address that will become the owner (or why it cannot).
export type SafeSignerCandidate = {
  userId: string;
  name: string | null;
  email: string;
  role: FundRole;
  key: {
    address: string;
    registeredAt: string; // ISO
    check: SignerCheck;
  } | null;
};
export type SafeSignerCandidatesResult = { error: string } | { ok: true; candidates: SafeSignerCandidate[] };

// Who holds each external owner of a Safe (listSafeOwnerHoldersAction): a
// team member (userId set, `name` is theirs) or a typed name.
export type SafeOwnerHolderView = { address: string; userId: string | null; name: string };
export type SafeOwnerHoldersResult = { error: string } | { ok: true; holders: SafeOwnerHolderView[] };

// What the browser needs to run a signing ceremony for the current user.
export type SigningPasskeyHandle = {
  credentialId: string; // base64url
  transports: string[]; // allowCredentials hints
  address: string; // the signer contract (the Safe owner)
  rpId: string;
};
export type WithdrawActionResult =
  | ActionError
  | {
      ok: true;
      mirrored: boolean;
      // A paired change: what happened to each side, Gnosis first, withdrawn
      // whole or not at all. A side that ran is never touched (withdrawn false).
      sides?: WithdrawSide[];
    };
export type WithdrawSide = {
  safeId: string;
  chainId: number;
  transactionId: string;
  withdrawn: boolean;
};
export type SafeTransfersActionResult =
  | { error: string }
  | ({ ok: true } & SafeTransfersPage);
