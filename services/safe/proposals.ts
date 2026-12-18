// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { randomUUID } from "node:crypto";

import { formatUnits, getAddress, parseUnits } from "viem";

import type { Prisma } from "@/services/db/generated/client";
import type { FundSafeTxKind } from "@/services/db/generated/enums";
import { prisma } from "@/services/db/prisma";
import {
  customTokenAddress,
  enabledExtraTokens,
  isCustomTokenKey,
} from "@/services/token/extra-tokens";
import {
  ANNOTATION_KINDS,
  ANNOTATION_TRIGGERS,
  annotateTransaction,
} from "@/services/transaction-annotation/annotate";

import {
  deploySafe,
  describeSafeConfigDrift,
  errorTxHash,
  execSafeTransaction,
  findSafeExecution,
  isRelayerConfigured,
  publicClientFor,
  readSafeConfig,
  readSafeState,
  relayerAddress,
  verifyContractSignature,
} from "./relayer";
import { SAFE_ABI } from "./abi";
import { notifySafe } from "./alerts";
import type { PairSide, PairSideFailure } from "./paired";
import { ownerTransitionCalls, sameOwnerSet, type OwnerSet } from "./activation-rule";
import { CELO_CHAIN_ID, CELO_TOKEN_ADDRESS } from "./config";
import { safeHoldsValue } from "./holdings";
import { checkOwnerChange, externalPersonId, ownerRuleViolation, type RuleOwner } from "./owner-rules";
import { contractSignature } from "./passkey-signature";
import {
  activePasskeySignersByUser,
  ensurePasskeySignerDeployed,
  findPasskeySignerById,
  passkeyForSafe,
  passkeySignerRowMismatch,
  type PasskeySignerRow,
} from "./passkey-signers";
import { requireSafeAddressNotDiffering, safeAddressProof, sealSafeAddress } from "./address-seal";
import { txContextFor } from "./verify/context";
import { onlyProposerSigned, withdrawNeedsStepUp, withdrawRight, type WithdrawRight } from "./withdraw-rule";
import { checkNotPossible, EMPTY_TX_CONTEXT, kindNeedsContext } from "./verify/context-rule";
import { checkSafeTx, type RawSafeTx, type TxCheck, type TxContext, type TxMismatch } from "./verify/types";
import { onConversionProposalGone, onConversionTxExecuted } from "@/services/convert/progress";

import {
  addOwnerWithThresholdData,
  assertAllowedOperation,
  batchCall,
  buildSafeTx,
  changeThresholdData,
  erc20TransferData,
  lc,
  packSignatures,
  randomSaltNonce,
  removeOwnerData,
  safeTxFromRow,
  safeTxHash,
  sameAddress,
  swapOwnerData,
  type SafeCall,
} from "./safe-tx";
import type {
  CreateSafeInput,
  ExternalOwnerHolder,
  ProposeOwnerChangeInput,
  ProposeTransferInput,
  TransferToken,
} from "./schemas";
import { redactRpcKey } from "./redact";
import { GNOSIS_ONLY_SCOPE, hasGnosisOnlyScope, isLoneOwnerChange, LONE_CHANGE_ERROR_PREFIX } from "./pair-scope";
import { findFundSigner, signSafeTxWithSigner, type SignerRow } from "./signer";
import { syncSafe } from "./sync";
import { confirmTransaction, isTxServiceEnabled, proposeTransaction } from "./tx-service";
import {
  SafeError,
  isSafeError,
  PairImpossibleError,
  type OwnerChangeScope,
  type Address,
  type Hex,
  type OwnerMigrationReason,
  type SafeErrorCode,
  type SafeTx,
  type SafeTxSummary,
} from "./types";

// Fund-parameterised core of the Safe (multisig) manager: create / deploy a
// Safe, propose transactions, collect La Caisse signatures, execute through
// the relayer once the threshold is met. Team members own their Safe key as
// a passkey (PASSKEY owners: the member's signer contract, passkey-signers.ts)
// — a passkey owner's proposal is stored unsigned and the browser's
// WebAuthn assertion is turned into a contract signature right after
// (`signTransactionWithPasskey`); a legacy server-held key (MEMBER owner,
// signer.ts) still signs server-side on the Safes that list it, until the
// migration (migration.ts) swapped it out. New Safes and new team owners
// are passkeys only. No auth here — callers pass the
// fund from the host (services/safe/admin-actions.ts via requireFundRole, or
// the cron via the safe row it iterates). Every read of a safe / transaction
// is scoped by that fund: `fundSafe.findFirst({ id, fundId })`, transactions
// through `safe: { fundId }`. No revalidatePath here (cron-safe); the actions
// layer revalidates.
//
// Tx-service calls (Safe{Wallet} mirror) are best-effort everywhere: a
// failure never fails a proposal / signature, but it is kept on the row
// (`errorMessage`, prefix `tx_service:`) so the card says the external
// owners can't see it yet; sync's re-propose clears it.
//
// Every stored transaction is checked against its proposal (services/safe/
// verify: the raw fields decode to exactly what kind + summary say, and hash
// to safeTxHash) before it is created, before any signature is stored, and
// after the EXECUTING claim on the re-read row, on exactly the fields then
// sent. A row that fails is blocked (no signature, no execution, the reason
// on errorMessage as `tx_mismatch: <reason>`); rejecting or withdrawing it
// stays possible, so it cannot hold up the nonces behind it. A check that
// cannot run (RPC down) never executes: the row stays PENDING.

export type ProposeResult = {
  transactionId: string;
  safeTxHash: Hex;
  executed: boolean;
  txHash: Hex | null;
  // True when the proposer is a passkey owner: the proposal carries no
  // signature yet and the browser must run the signing ceremony next.
  awaitingSignature: boolean;
  // A paired change (a Safe active on Gnosis and Celo): every side, Gnosis
  // first. The top-level fields are the first side's. Absent for a single
  // proposal.
  pair?: PairSide[];
  // Reject on a pair: the sides that could not be rejected (the others were).
  pairFailures?: PairSideFailure[];
};

export type TryExecuteReason =
  | "threshold"
  | "relayer_not_configured"
  | "not_pending"
  | "config" // configuration drift (FundSafe.configWarning, read live before sending) — see sync.ts
  | "mismatch" // the row does not decode to its proposal (errorMessage `tx_mismatch: <reason>`)
  | "unavailable" // the pre-send checks could not run (RPC failure): stays PENDING, retried later
  | "stale" // a "match Celo to Gnosis" that Gnosis has moved past (errorMessage `match_stale: …`)
  | "pair_required" // an unpaired signer change on an account active on Gnosis and Celo (errorMessage `change_one_chain: …`)
  // Queued behind an earlier nonce (or the nonce is already consumed on
  // chain — sync settles that). Not in the original contract; it saves a
  // guaranteed-revert relayer tx.
  | "nonce";

const ADMIN_ROLES = ["ADMIN", "OWNER"] as const;

// The fund columns the token paths need (fund token + display tokens).
export type TransferFund = {
  id: string;
  tokenChainId: number;
  tokenAddress: string | null;
  tokenDecimals: number | null;
  tokenSymbol: string | null;
  showNativeBalance: boolean;
  showEureBalance: boolean;
};
const OWNER_CHANGE_KINDS: FundSafeTxKind[] = [
  "ADD_OWNER",
  "REMOVE_OWNER",
  "SWAP_OWNER",
  "CHANGE_THRESHOLD",
  "MATCH_OWNERS",
];
// A DEPLOYING row older than this is considered crashed and may be retried.
const STALE_DEPLOYING_MS = 5 * 60 * 1000;
// Every creation deploys a Safe on the relayer's gas.
export const MAX_SAFE_CREATIONS_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SENTINEL_ADDRESS = "0x0000000000000000000000000000000000000001";

// errorMessage prefixes the pages read (with MIRROR_ERROR_PREFIX below).
export const MISMATCH_ERROR_PREFIX = "tx_mismatch:";
export const UNAVAILABLE_ERROR_PREFIX = "check_unavailable:";

// Open-proposal caps (review S9): one owner can't queue unlimited
// transactions that each need a full-threshold rejection to clear.
export const MAX_OPEN_PROPOSALS_PER_SAFE = 20;
export const MAX_OPEN_PROPOSALS_PER_PROPOSER = 5;

/**
 * The lowest nonce ≥ the chain nonce that no open transaction uses, so a
 * withdrawn or superseded slot is reused instead of pushing every new
 * proposal behind the highest open one. Pure (review S9).
 */
export function lowestFreeNonce(chainNonce: number, openNonces: Iterable<number>): number {
  const used = new Set(openNonces);
  let n = chainNonce;
  while (used.has(n)) n++;
  return n;
}

// Canonical owner order for deployment (ascending address). Deterministic so
// a retry with the stored saltNonce predicts the same CREATE2 address and
// deploySafe's idempotency catches a deployment that did land.
function sortAddresses(addresses: Address[]): Address[] {
  return [...addresses].sort((x, y) => (lc(x) < lc(y) ? -1 : lc(x) > lc(y) ? 1 : 0));
}

function errorMessageOf(e: unknown): string {
  if (isSafeError(e)) return redactRpcKey(`${e.code}: ${e.message}`);
  return redactRpcKey(e instanceof Error ? e.message : String(e));
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === "P2002";
}

function userLabel(u: { name: string | null; email: string } | null | undefined): string | null {
  if (!u) return null;
  return u.name?.trim() || u.email || null;
}

// Fund staff eligible to own a Safe with their passkey: ADMIN or OWNER of THIS fund.
async function requireAdminMembers(fundId: string, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  const rows = await prisma.fundMember.findMany({
    where: { fundId, userId: { in: userIds }, role: { in: [...ADMIN_ROLES] } },
    select: { userId: true },
  });
  const found = new Set(rows.map((r) => r.userId));
  const missing = userIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new SafeError("invalid_state", "Owner is not an admin of this fund");
  }
}

// Recovery rules (owner-rules.ts) for any Safe with team owners. A new Safe
// must comply; a change to an existing Safe must not move it further from
// the rules (a legacy 1-of-1 may still swap its server key for a passkey,
// add an owner, or raise its threshold — anything that repairs it).
function ruleError(violation: NonNullable<ReturnType<typeof ownerRuleViolation>>): SafeError {
  return new SafeError(
    violation,
    violation === "rules_spare_owner"
      ? "Keep at least one owner more than the threshold"
      : "One person's keys alone must not meet the threshold",
  );
}

function requireOwnerRules(owners: RuleOwner[], threshold: number): void {
  const violation = ownerRuleViolation(owners, threshold);
  if (violation) throw ruleError(violation);
}

function requireOwnerChangeRules(
  before: { owners: RuleOwner[]; threshold: number },
  after: { owners: RuleOwner[]; threshold: number },
): void {
  const check = checkOwnerChange(before, after);
  if (!check.ok) throw ruleError(check.violation);
}

// ---------------------------------------------------------------------------
// Checks shared by creation, owner changes, signing and execution
// ---------------------------------------------------------------------------

/**
 * The context a kind's check needs (verify/context-rule.ts: owner changes and
 * rejections need none). Throws when it cannot be loaded (e.g. the fund is gone).
 */
async function contextFor(
  fundId: string,
  chainId: number,
  kind: string,
  conversionId: string | null,
): Promise<TxContext> {
  if (!kindNeedsContext(kind)) return EMPTY_TX_CONTEXT;
  return txContextFor({ fundId, chainId, conversionId });
}

type CheckedFields = {
  to: string;
  value: string;
  data: string;
  operation: number;
  nonce: number;
  safeTxHash: string;
  kind: string;
  summary: unknown;
};

/**
 * checkSafeTx on a row's stored fields. Throws relayer_failed (never a
 * mismatch) when the check involves a token the context could not read now.
 */
function checkFields(chainId: number, safeAddress: Address, row: CheckedFields, ctx: TxContext): TxCheck {
  if (row.operation !== 0 && row.operation !== 1) return { ok: false, reason: "operation", decoded: null };
  const raw: RawSafeTx = {
    chainId,
    safeAddress,
    to: row.to as Address,
    value: row.value,
    data: row.data as Hex,
    operation: row.operation,
    nonce: row.nonce,
  };
  const check = checkSafeTx({
    raw,
    safeTxHash: row.safeTxHash as Hex,
    kind: row.kind as FundSafeTxKind,
    summary: row.summary as SafeTxSummary,
    ctx,
  });
  // A token of this transaction could not be read now: no verdict either way.
  if (checkNotPossible(check, { raw, summary: row.summary, ctx })) {
    throw new SafeError("relayer_failed", "A token of this transaction could not be read now; try again later");
  }
  return check;
}

function mismatchError(reason: TxMismatch): SafeError {
  return new SafeError("tx_mismatch", `The transaction does not match its proposal (${reason})`);
}

type AccountCode = "none" | "delegated" | "contract";

// What sits at an address: nothing (an EOA or an address nobody uses yet),
// an EIP-7702 delegation (an EOA: code 0xef0100 ‖ 20-byte address), or a
// contract. An RPC failure is relayer_failed, never a "none".
async function accountCode(chainId: number, address: Address): Promise<AccountCode> {
  let code: Hex | undefined;
  try {
    code = await publicClientFor(chainId).getCode({ address });
  } catch (e) {
    throw new SafeError("relayer_failed", `Code read failed: ${errorMessageOf(e)}`);
  }
  if (!code || code === "0x") return "none";
  if (/^0xef0100[0-9a-fA-F]{40}$/.test(code)) return "delegated";
  return "contract";
}

/**
 * An external (wallet) owner the app may list: not the zero or sentinel
 * address, not the Safe itself, not the relayer, not a La Caisse Safe
 * (deployed or not), and no contract code at the address (a Safe, a signer
 * contract, any smart account). EIP-7702 delegated EOAs are wallets and
 * pass. Only new owners are checked; existing ones are never re-judged.
 */
async function requireAllowedExternalOwner(a: {
  chainId: number;
  address: Address;
  safeAddress: Address | null;
}): Promise<void> {
  const refuse = (message: string) => new SafeError("owner_refused", message);
  if (sameAddress(a.address, ZERO_ADDRESS) || sameAddress(a.address, SENTINEL_ADDRESS)) {
    throw refuse("This address cannot be an owner");
  }
  if (a.safeAddress && sameAddress(a.address, a.safeAddress)) {
    throw refuse("A Safe cannot be its own owner");
  }
  const relayer = relayerAddress();
  if (relayer && sameAddress(a.address, relayer)) {
    throw refuse("The relayer cannot be an owner");
  }
  const knownSafe = await prisma.fundSafe.findFirst({
    where: { address: { in: [getAddress(a.address), lc(a.address)] } },
    select: { id: true },
  });
  if (knownSafe) {
    throw refuse("A Safe cannot be an owner of another Safe: add the people who own it instead");
  }
  if ((await accountCode(a.chainId, a.address)) === "contract") {
    throw refuse("This address is a contract (for example a Safe or a smart account): only wallet addresses can be owners");
  }
}

// The holder columns for an external owner: a team member of this fund, or
// a typed name. Missing (forms that do not send it yet) = not recorded.
async function holderColumns(
  fundId: string,
  holder: ExternalOwnerHolder | undefined,
): Promise<{ holderUserId: string | null; holderName: string | null }> {
  if (!holder) return { holderUserId: null, holderName: null };
  if ("userId" in holder) {
    const member = await prisma.fundMember.findMany({
      where: { fundId, userId: holder.userId },
      select: { userId: true },
    });
    if (member.length === 0) throw new SafeError("invalid_state", "The holder is not a member of this fund");
    return { holderUserId: holder.userId, holderName: null };
  }
  const name = holder.name.trim();
  return { holderUserId: null, holderName: name || null };
}

// ---------------------------------------------------------------------------
// Safe lifecycle
// ---------------------------------------------------------------------------

// Deployment model: the FundSafe row is created FIRST (status DEPLOYING,
// address placeholder `pending:<saltNonce>`, owner rows written) so a crash
// mid-deployment leaves a row the UI can show and retry. deploySafe then
// predicts + deploys; on success the row flips to ACTIVE with the real
// address, on failure to FAILED with the error. Worker A's relayer does not
// expose prediction on its own, hence the placeholder; `retrySafeDeployment`
// re-runs deploySafe with the stored saltNonce + owner set + threshold (owners
// sorted canonically, so the CREATE2 address is stable across retries) and
// fills the address in. When deployment fails this function still throws (the
// row is kept as FAILED) so the caller can surface the error.
export async function createSafe(a: {
  fund: { id: string; tokenChainId: number };
  userId: string;
  input: CreateSafeInput;
}): Promise<{ safeId: string }> {
  const { fund, input } = a;

  const memberUserIds = [...input.memberUserIds];
  if (new Set(memberUserIds).size !== memberUserIds.length) {
    throw new SafeError("invalid_state", "Duplicate owner");
  }
  await requireAdminMembers(fund.id, memberUserIds);

  if (!isRelayerConfigured()) {
    throw new SafeError("relayer_not_configured", "Safe relayer is not configured");
  }
  const recent = await prisma.fundSafe.count({
    // New accounts only: a Celo row is an account that exists already (it has
    // its own limits, activation.ts).
    where: { fundId: fund.id, primarySafeId: null, createdAt: { gt: new Date(Date.now() - DAY_MS) } },
  });
  if (recent >= MAX_SAFE_CREATIONS_PER_DAY) {
    throw new SafeError("rate_limited", "Too many Safes created today: try again tomorrow");
  }

  // Team owners are their passkey signer contracts — never a server-held
  // key. Every selected member must have registered one for this fund; the
  // row is validated against its key (signer_mismatch) and the proxy must be
  // on chain before the Safe lists it.
  const passkeyOwners: { address: Address; passkeyId: string; userId: string }[] = [];
  const passkeys = await activePasskeySignersByUser(fund.id, memberUserIds);
  for (const userId of memberUserIds) {
    const row = passkeys.get(userId);
    if (!row) {
      throw new SafeError("passkey_missing", "A team owner has no signing passkey for this fund");
    }
    requireReviewedKey(row.address, input.memberSignerAddresses?.[userId]);
    const deployed = await ensurePasskeySignerDeployed(row, fund.tokenChainId);
    passkeyOwners.push({ address: deployed.address, passkeyId: deployed.id, userId });
  }

  const externalOwners: {
    address: Address;
    label: string | null;
    holderUserId: string | null;
    holderName: string | null;
  }[] = [];
  for (const ext of input.externalOwners) {
    let address: Address;
    try {
      address = getAddress(ext.address);
    } catch {
      throw new SafeError("invalid_state", "Invalid owner address");
    }
    await requireAllowedExternalOwner({ chainId: fund.tokenChainId, address, safeAddress: null });
    externalOwners.push({
      address,
      label: ext.label?.trim() || null,
      ...(await holderColumns(fund.id, ext.holder)),
    });
  }

  const all = [...passkeyOwners.map((o) => o.address), ...externalOwners.map((o) => o.address)];
  if (new Set(all.map(lc)).size !== all.length) {
    throw new SafeError("invalid_state", "Duplicate owner");
  }
  if (all.length === 0 || input.threshold < 1 || input.threshold > all.length) {
    throw new SafeError("invalid_state", "Threshold must be between 1 and the number of owners");
  }
  requireOwnerRules(
    [
      ...passkeyOwners.map((o): RuleOwner => ({ kind: "PASSKEY", personId: o.userId })),
      ...externalOwners.map((o): RuleOwner => ({ kind: "EXTERNAL", personId: externalPersonId(o) })),
    ],
    input.threshold,
  );

  const saltNonce = randomSaltNonce();
  const safe = await prisma.fundSafe.create({
    data: {
      fundId: fund.id,
      name: input.name,
      chainId: fund.tokenChainId,
      saltNonce: saltNonce.toString(),
      address: `pending:${saltNonce.toString()}`,
      threshold: input.threshold,
      // The setup the address is proven from (safe-address.ts).
      setupOwners: sortAddresses(all),
      setupThreshold: input.threshold,
      status: "DEPLOYING",
      createdById: a.userId,
      owners: {
        create: [
          ...passkeyOwners.map((o) => ({
            address: o.address,
            kind: "PASSKEY" as const,
            passkeyId: o.passkeyId,
            label: null,
          })),
          ...externalOwners.map((o) => ({
            address: o.address,
            kind: "EXTERNAL" as const,
            label: o.label,
            holderUserId: o.holderUserId,
            holderName: o.holderName,
          })),
        ],
      },
    },
    select: { id: true },
  });

  // What was chosen, from the request: the deployed Safe must have exactly this.
  await deployAndActivate({
    fundId: fund.id,
    safeId: safe.id,
    chainId: fund.tokenChainId,
    owners: sortAddresses(all),
    threshold: input.threshold,
    saltNonce,
    actorUserId: a.userId,
  });
  return { safeId: safe.id };
}

// Deploy, then read owners and threshold back from the chain: ACTIVE only when
// they are exactly `owners` / `threshold`, else FAILED with the difference.
async function deployAndActivate(a: {
  fundId: string;
  safeId: string;
  chainId: number;
  owners: Address[];
  threshold: number;
  saltNonce: bigint;
  actorUserId?: string;
}): Promise<void> {
  const fail = async (message: string, sent: Hex | null) => {
    await prisma.fundSafe.update({
      where: { id: a.safeId },
      data: {
        status: "FAILED",
        errorMessage: redactRpcKey(message).slice(0, 400),
        ...(sent ? { deployTxHash: sent } : {}),
      },
    });
  };

  let address: Address;
  let txHash: Hex;
  try {
    ({ address, txHash } = await deploySafe({
      chainId: a.chainId,
      owners: a.owners,
      threshold: a.threshold,
      saltNonce: a.saltNonce,
    }));
    address = getAddress(address);
  } catch (e) {
    console.error("[safe] deployment failed", a.safeId, errorMessageOf(e));
    // Keep the broadcast hash (receipt timeout) so the attempt stays traceable.
    await fail(errorMessageOf(e), errorTxHash(e));
    throw e;
  }
  // "0x" = already deployed by an earlier attempt (nothing sent now).
  const sent = txHash && txHash !== "0x" ? txHash : null;

  let state: Awaited<ReturnType<typeof readSafeState>>;
  try {
    state = await readSafeState({ chainId: a.chainId, safeAddress: address });
  } catch (e) {
    console.error("[safe] post-deployment read failed", a.safeId, errorMessageOf(e));
    await fail(`Deployed at ${address}, but its owners could not be read back: ${errorMessageOf(e)}`, sent);
    throw new SafeError("relayer_failed", "The Safe's owners could not be read back after deployment", { cause: e });
  }
  const difference = setupDifference(state, a.owners, a.threshold);
  if (difference) {
    console.error("[safe] deployed Safe differs from the chosen setup", a.safeId, address, difference);
    await fail(`The Safe at ${address} ${difference}; it was not activated. Create a new Safe.`, sent);
    throw new SafeError("invalid_state", `The deployed Safe ${difference}`);
  }

  // The server's seal over what was just deployed and read back
  // (address-seal.ts). Without a key the Safe stays unsealed: the page then
  // asks to compare its address.
  let addressSeal: string | null = null;
  try {
    addressSeal = sealSafeAddress({
      id: a.safeId,
      fundId: a.fundId,
      chainId: a.chainId,
      address,
      setupOwners: a.owners,
      setupThreshold: a.threshold,
    });
  } catch (e) {
    console.error("[safe] address not sealed", a.safeId, errorMessageOf(e));
  }

  await prisma.fundSafe.update({
    where: { id: a.safeId },
    data: {
      status: "ACTIVE",
      address,
      // Exactly the setup just deployed and read back.
      setupOwners: a.owners,
      setupThreshold: a.threshold,
      addressSeal,
      deployTxHash: sent ?? undefined,
      errorMessage: null,
      lastSyncedAt: new Date(),
    },
  });
  notifySafe({ fundId: a.fundId, safeId: a.safeId, actorUserId: a.actorUserId, event: "safe_created" });
}

/** How the chain's owners / threshold differ from the chosen ones (null = identical). */
function setupDifference(
  state: { deployed: boolean; owners: Address[]; threshold: number },
  owners: Address[],
  threshold: number,
): string | null {
  if (!state.deployed) return "has no code on chain";
  const want = new Set(owners.map(lc));
  const have = new Set(state.owners.map(lc));
  const sameOwners = want.size === have.size && state.owners.length === owners.length && [...want].every((o) => have.has(o));
  if (!sameOwners) {
    return `has owners ${state.owners.join(", ")} instead of ${owners.join(", ")}`;
  }
  if (state.threshold !== threshold) return `has threshold ${state.threshold} instead of ${threshold}`;
  return null;
}

/**
 * Deploy a FAILED (or crashed DEPLOYING) Safe again. Every creation check is
 * repeated on the stored owner rows first: the members are still ADMIN+, each
 * PASSKEY row is still that member's active key and matches its derived
 * address (deployed if need be), each external owner is still allowed, the
 * holders are still members and the owner rules hold. A key that changed
 * since setup refuses the retry (passkey_replaced): create a new Safe. The
 * deployment then must yield exactly the stored owner addresses and threshold
 * (the rows are the only record of the choice; they were just re-validated).
 * When `userId` is given it must be one of the Safe's team owners or its creator.
 */
export async function retrySafeDeployment(a: { fundId: string; safeId: string; userId?: string }): Promise<void> {
  if (!isRelayerConfigured()) {
    throw new SafeError("relayer_not_configured", "Safe relayer is not configured");
  }
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId, archivedAt: null },
    include: ownerInclude,
  });
  if (!safe) throw new SafeError("not_found", "Safe not found");
  const retryable =
    safe.status === "FAILED" ||
    (safe.status === "DEPLOYING" && safe.updatedAt.getTime() < Date.now() - STALE_DEPLOYING_MS);
  if (!retryable) throw new SafeError("invalid_state", "Safe is not awaiting deployment");
  if (a.userId) {
    const ownerUsers = safe.owners.map((o) => o.passkey?.userId ?? o.holderUserId ?? null);
    if (safe.createdById !== a.userId && !ownerUsers.includes(a.userId)) {
      throw new SafeError("not_owner", "Only the Safe's creator or one of its owners can retry");
    }
  }
  const { owners, threshold } = await revalidateStoredSetup(a.fundId, safe);

  // Guarded claim: FAILED, or a DEPLOYING row that has been stuck long enough
  // to be a crashed attempt. A concurrent retry gets count 0.
  const claim = await prisma.fundSafe.updateMany({
    where: {
      id: a.safeId,
      fundId: a.fundId,
      archivedAt: null,
      // A Celo row is never deployed from here: today's owners would give
      // another address. Activation has its own path.
      primarySafeId: null,
      OR: [
        { status: "FAILED" },
        { status: "DEPLOYING", updatedAt: { lt: new Date(Date.now() - STALE_DEPLOYING_MS) } },
      ],
    },
    data: { status: "DEPLOYING", errorMessage: null },
  });
  if (claim.count === 0) throw new SafeError("invalid_state", "Safe is not awaiting deployment");

  await deployAndActivate({
    fundId: a.fundId,
    safeId: safe.id,
    chainId: safe.chainId,
    owners: sortAddresses(owners),
    threshold,
    saltNonce: BigInt(safe.saltNonce),
    actorUserId: a.userId,
  });
}

async function revalidateStoredSetup(
  fundId: string,
  safe: LoadedSafe,
): Promise<{ owners: Address[]; threshold: number }> {
  const owners: Address[] = [];
  const rules: RuleOwner[] = [];
  const changed = () =>
    new SafeError("passkey_replaced", "An owner's signing key changed since this Safe was set up: create a new Safe");
  for (const o of safe.owners) {
    const address = getAddress(o.address);
    if (o.kind === "PASSKEY") {
      const row = o.passkey;
      if (!row || row.fundId !== fundId || row.replacedAt || !sameAddress(row.address, address)) throw changed();
      await requireAdminMembers(fundId, [row.userId]);
      const active = (await activePasskeySignersByUser(fundId, [row.userId])).get(row.userId);
      if (!active || active.id !== row.id) throw changed();
      const deployed = await ensurePasskeySignerDeployed(active, safe.chainId);
      if (!sameAddress(deployed.address, address)) throw changed();
      rules.push({ kind: "PASSKEY", personId: row.userId });
    } else if (o.kind === "EXTERNAL") {
      await requireAllowedExternalOwner({ chainId: safe.chainId, address, safeAddress: null });
      if (o.holderUserId) await holderColumns(fundId, { userId: o.holderUserId });
      rules.push({ kind: "EXTERNAL", personId: externalPersonId(o) });
    } else {
      // New Safes never list a server-held key.
      throw new SafeError("invalid_state", "This Safe lists a server-held key: create a new Safe");
    }
    owners.push(address);
  }
  if (new Set(owners.map(lc)).size !== owners.length) throw new SafeError("invalid_state", "Duplicate owner");
  if (owners.length === 0 || safe.threshold < 1 || safe.threshold > owners.length) {
    throw new SafeError("invalid_state", "Threshold must be between 1 and the number of owners");
  }
  requireOwnerRules(rules, safe.threshold);
  return { owners, threshold: safe.threshold };
}

// Review S7: renaming or archiving a Safe is for someone who answers for it
// — a current owner (their signer is on it) or a fund OWNER — not any ADMIN.
export async function requireSafeSteward(a: {
  fundId: string;
  safeId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<void> {
  if (a.isFundOwner) return;
  const owner = await prisma.fundSafeOwner.findFirst({
    where: {
      safeId: a.safeId,
      removedAt: null,
      safe: { fundId: a.fundId },
      OR: [
        { passkey: { is: { userId: a.userId } } },
        { signer: { is: { userId: a.userId } } },
      ],
    },
    select: { id: true },
  });
  if (!owner) throw new SafeError("not_owner", "Only an owner of this Safe or a fund owner can do this");
}

// A Gnosis Safe and its Celo Safe are one account: rename, archive and
// unarchive act on the Gnosis row (a Celo row's id is resolved to it for a
// rename; archive and unarchive refuse it) and carry the Celo row along.
export async function renameSafe(a: {
  fundId: string;
  safeId: string;
  name: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<void> {
  const found = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId, archivedAt: null },
    select: { id: true, primarySafeId: true },
  });
  if (!found) throw new SafeError("not_found", "Safe not found");
  const safeId = found.primarySafeId ?? found.id;
  if (found.primarySafeId) {
    const primary = await prisma.fundSafe.findFirst({
      where: { id: safeId, fundId: a.fundId, archivedAt: null },
      select: { id: true },
    });
    if (!primary) throw new SafeError("not_found", "Safe not found");
  }
  await requireSafeSteward({ ...a, safeId });
  await prisma.fundSafe.updateMany({
    where: { id: safeId, fundId: a.fundId, archivedAt: null },
    data: { name: a.name },
  });
  await prisma.fundSafe.updateMany({
    where: { primarySafeId: safeId, fundId: a.fundId },
    data: { name: a.name },
  });
}

/**
 * Archive hides the Safe from La Caisse; the Safe stays on chain. Team
 * members can no longer sign from here, so (review S7) it is refused while
 * transactions are open and — unless the external owners alone can reach the
 * threshold — while the Safe still holds value: archiving a team-only Safe
 * with a balance would strand that balance. Reversible with
 * `unarchiveSafe`.
 *
 * With a Celo row: the same checks there (open transactions, CELO and the
 * fund's Celo tokens read on Celo; a failed read refuses), then both rows are
 * archived together. A row still activating is deleted (its approvals with
 * it; the activation can start again after unarchiving), and archiving is
 * refused while the Celo Safe is being deployed. A Celo row is never
 * archived alone.
 */
export async function archiveSafe(a: {
  fund: TransferFund;
  safeId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<void> {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fund.id, archivedAt: null },
    select: {
      id: true,
      chainId: true,
      address: true,
      threshold: true,
      status: true,
      primarySafeId: true,
      owners: { where: { removedAt: null }, select: { kind: true } },
    },
  });
  if (!safe) throw new SafeError("not_found", "Safe not found");
  if (safe.primarySafeId) {
    throw new SafeError("invalid_state", "A Celo Safe is archived with its Gnosis Safe");
  }
  await requireSafeSteward({ fundId: a.fund.id, safeId: safe.id, userId: a.userId, isFundOwner: a.isFundOwner });
  const companions = await prisma.fundSafe.findMany({
    where: { fundId: a.fund.id, primarySafeId: safe.id },
    select: { id: true, chainId: true, address: true, status: true, archivedAt: true },
  });
  if (companions.some((c) => c.status === "DEPLOYING")) {
    throw new SafeError("invalid_state", "The Celo Safe is being created");
  }
  const kept = companions.filter((c) => c.status !== "ACTIVATING");
  const gone = companions.filter((c) => c.status === "ACTIVATING");
  const open = await prisma.fundSafeTransaction.count({
    where: {
      safeId: { in: [safe.id, ...kept.map((c) => c.id)] },
      safe: { fundId: a.fund.id },
      status: { in: ["PENDING", "EXECUTING"] },
    },
  });
  if (open > 0) {
    throw new SafeError("invalid_state", "Safe has pending transactions");
  }
  const externals = safe.owners.filter((o) => o.kind === "EXTERNAL").length;
  const membersNeeded = externals < safe.threshold;
  if (membersNeeded) {
    // The Gnosis Safe when active; every Celo row, active or not (CELO sent
    // to the address before activation counts too).
    const reads = [
      ...(safe.status === "ACTIVE" ? [{ chainId: safe.chainId, address: safe.address }] : []),
      ...companions.map((c) => ({ chainId: c.chainId, address: c.address })),
    ];
    for (const read of reads) {
      const holds = await safeHoldsValue(a.fund, read);
      if (holds === null) {
        throw new SafeError("relayer_failed", "Could not read the Safe's balances");
      }
      if (holds) throw new SafeError("holds_value", "Safe still holds funds that only team members can move");
    }
  }
  const now = new Date();
  await prisma.$transaction(async (db) => {
    if (gone.length > 0) {
      await db.fundSafe.deleteMany({
        where: { id: { in: gone.map((c) => c.id) }, fundId: a.fund.id, status: "ACTIVATING" },
      });
    }
    if (kept.length > 0) {
      await db.fundSafe.updateMany({
        where: { id: { in: kept.map((c) => c.id) }, fundId: a.fund.id, archivedAt: null },
        data: { archivedAt: now },
      });
    }
    await db.fundSafe.updateMany({
      where: { id: safe.id, fundId: a.fund.id, archivedAt: null },
      data: { archivedAt: now },
    });
  });
}

export async function unarchiveSafe(a: {
  fundId: string;
  safeId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<void> {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId, archivedAt: { not: null } },
    select: { id: true, primarySafeId: true },
  });
  if (!safe) throw new SafeError("not_found", "Safe not found");
  if (safe.primarySafeId) {
    throw new SafeError("invalid_state", "A Celo Safe is unarchived with its Gnosis Safe");
  }
  await requireSafeSteward(a);
  // Force a sync on the next view: owners / threshold may have moved while
  // it was out of sight.
  await prisma.fundSafe.updateMany({
    where: { id: safe.id, fundId: a.fundId },
    data: { archivedAt: null, lastSyncedAt: null },
  });
  await prisma.fundSafe.updateMany({
    where: { primarySafeId: safe.id, fundId: a.fundId, archivedAt: { not: null } },
    data: { archivedAt: null, lastSyncedAt: null },
  });
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

const ownerInclude = {
  owners: {
    where: { removedAt: null },
    include: {
      signer: { include: { user: { select: { name: true, email: true } } } },
      passkey: { include: { user: { select: { name: true, email: true } } } },
    },
  },
} satisfies Prisma.FundSafeInclude;

export type LoadedSafe = Prisma.FundSafeGetPayload<{ include: typeof ownerInclude }>;

/** The Safe with its current owners — what a proposal needs; one read per action. */
export async function loadActiveSafe(fundId: string, safeId: string): Promise<LoadedSafe> {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: safeId, fundId, archivedAt: null },
    include: ownerInclude,
  });
  if (!safe) throw new SafeError("not_found", "Safe not found");
  if (safe.status !== "ACTIVE") throw new SafeError("invalid_state", "Safe is not active");
  return safe;
}

// How the acting user owns this Safe: through their passkey signer contract
// (PASSKEY owner row of theirs), or through a legacy server-held key still
// listed as a MEMBER owner. Never creates anything: proposing / signing is
// for existing owners only. A member who is both (mid-migration) acts with
// the passkey. The active passkey first; else a replaced one the Safe still
// lists (it keeps signing until the swap that moves it executes), the same
// choice as passkeyForSafe.
type ActingOwner =
  | { kind: "PASSKEY"; address: Address; passkeyId: string }
  | { kind: "MEMBER"; address: Address; signer: SignerRow };

type OwnerRowLike = {
  address: string;
  kind: "MEMBER" | "EXTERNAL" | "PASSKEY";
  passkeyId?: string | null;
  passkey?: { userId: string; replacedAt: Date | null; address?: string; createdAt?: Date } | null;
};

async function requireActingOwner(
  fundId: string,
  userId: string,
  owners: OwnerRowLike[],
): Promise<ActingOwner> {
  const mine = owners.filter(
    (o) =>
      o.kind === "PASSKEY" &&
      o.passkeyId &&
      o.passkey?.userId === userId &&
      (o.passkey.address === undefined || sameAddress(o.passkey.address, o.address)),
  );
  const newest = [...mine].sort(
    (x, y) => (y.passkey?.createdAt?.getTime() ?? 0) - (x.passkey?.createdAt?.getTime() ?? 0),
  );
  const pick = mine.find((o) => !o.passkey?.replacedAt) ?? newest[0];
  if (pick) {
    return { kind: "PASSKEY", address: getAddress(pick.address), passkeyId: pick.passkeyId! };
  }
  const signer = await findFundSigner(fundId, userId);
  if (signer && owners.some((o) => o.kind === "MEMBER" && sameAddress(o.address, signer.address))) {
    return { kind: "MEMBER", address: signer.address, signer };
  }
  throw new SafeError("not_owner", "You are not an owner of this Safe");
}

/**
 * How `userId` would act on this Safe: with a passkey (active, or a replaced
 * one the Safe still lists), a legacy server key, or not at all (null). For
 * the actions, which skip the pre-proposal step-up for passkey owners.
 */
export async function actingOwnerKind(a: {
  fundId: string;
  safeId: string;
  userId: string;
}): Promise<"PASSKEY" | "MEMBER" | null> {
  const safe = await prisma.fundSafe.findFirst({
    where: { id: a.safeId, fundId: a.fundId, archivedAt: null },
    include: ownerInclude,
  });
  if (!safe) return null;
  try {
    return (await requireActingOwner(a.fundId, a.userId, safe.owners)).kind;
  } catch {
    return null;
  }
}

function ownerLabel(safe: LoadedSafe, address: string): string | null {
  const o = safe.owners.find((x) => sameAddress(x.address, address));
  if (!o) return null;
  if (o.kind === "MEMBER") return userLabel(o.signer?.user);
  if (o.kind === "PASSKEY") return userLabel(o.passkey?.user);
  return o.label;
}

// Who is behind an owner row, for the recovery rules.
function ruleOwnerOf(o: {
  kind: "MEMBER" | "EXTERNAL" | "PASSKEY";
  signer?: { userId: string } | null;
  passkey?: { userId: string } | null;
  holderUserId?: string | null;
  holderName?: string | null;
}): RuleOwner {
  if (o.kind === "EXTERNAL") return { kind: "EXTERNAL", personId: externalPersonId(o) };
  return { kind: o.kind, personId: o.signer?.userId ?? o.passkey?.userId ?? null };
}

// Whether La Caisse publishes proposals / signatures to the public Safe
// Transaction Service. The tx-service is only needed when someone signs
// outside La Caisse (an EXTERNAL owner in Safe{Wallet}). For a team-only Safe
// it buys nothing and costs a lot: publishing partial signature sets lets
// anyone collect a full set and execute the tx themselves, bypassing La
// Caisse's own gates (sync, nonce ordering, bookkeeping). Same rule as
// `serviceOn` in sync.ts. `owners` are the current (removedAt null) rows.
function shouldMirror(chainId: number, owners: { kind: string }[]): boolean {
  return isTxServiceEnabled(chainId) && owners.some((o) => o.kind === "EXTERNAL");
}

// A FAILED row that gathered signatures keeps its nonce: it can still be
// retried or rejected, and a new proposal at that nonce would race it.
async function nextNonce(safe: { id: string; chainId: number; address: string }): Promise<number> {
  const state = await readSafeState({ chainId: safe.chainId, safeAddress: safe.address as Address });
  const open = await prisma.fundSafeTransaction.findMany({
    where: { safeId: safe.id, status: { in: ["PENDING", "EXECUTING", "FAILED"] } },
    include: { signatures: { select: { id: true } } },
  });
  return lowestFreeNonce(
    state.nonce,
    open.filter((t) => t.status !== "FAILED" || t.signatures.length > 0).map((t) => t.nonce),
  );
}

// Review S9: a bounded queue per Safe and per proposer. Rejections are
// exempt — they are how a queue gets cleared.
async function requireQueueRoom(safeId: string, userId: string): Promise<void> {
  const open = await prisma.fundSafeTransaction.findMany({
    where: { safeId, status: { in: ["PENDING", "EXECUTING", "FAILED"] }, kind: { not: "REJECTION" } },
    select: { proposedById: true },
  });
  if (open.length >= MAX_OPEN_PROPOSALS_PER_SAFE) {
    throw new SafeError("queue_full", "This Safe has too many open transactions");
  }
  if (open.filter((t) => t.proposedById === userId).length >= MAX_OPEN_PROPOSALS_PER_PROPOSER) {
    throw new SafeError("queue_full", "You have too many open proposals on this Safe");
  }
}

type ProposeArgs = {
  fundId: string;
  safe: LoadedSafe;
  userId: string;
  kind: FundSafeTxKind;
  // `operation` 1 only for a MultiSendCallOnly batch (safe-tx.ts batchCall).
  call: { to: Address; value?: bigint; data: Hex; operation?: 0 | 1 };
  summary: SafeTxSummary;
  note?: string | null;
  nonce?: number; // REJECTION: the target's nonce
  conversionId?: string; // CONVERSION: the FundConversion this is a step of
  // Made by the server only: the rejections of one pair share a new id, so
  // their cards show both networks (a paired change gets its id in proposePair).
  pairId?: string;
};

// A proposal checked, hashed and (server key) signed, not written yet.
type PreparedProposal = {
  args: ProposeArgs;
  acting: ActingOwner;
  safeAddress: Address;
  tx: SafeTx;
  nonce: number;
  hash: Hex;
  signature: Hex | null;
};

// The client a proposal is written with: the shared one, or a database
// transaction's (a pair is written in one).
type TxWriter = Pick<typeof prisma, "fundSafeTransaction">;

async function propose(a: ProposeArgs): Promise<ProposeResult> {
  const prepared = await prepareProposal(a);
  const created = await insertProposal(prepared, prisma, a.pairId ?? null);
  return finishProposal(prepared, created);
}

// (1) Every check, the hash and the server-key signature; nothing written.
async function prepareProposal(a: ProposeArgs): Promise<PreparedProposal> {
  const { safe } = a;
  requireSafeAddressNotDiffering(safe);
  const acting = await requireActingOwner(a.fundId, a.userId, safe.owners);
  const safeAddress = getAddress(safe.address);
  if (a.kind !== "REJECTION") await requireQueueRoom(safe.id, a.userId);

  const nonce = a.nonce ?? (await nextNonce(safe));
  const tx = buildSafeTx({
    to: a.call.to,
    value: a.call.value ?? BigInt(0),
    data: a.call.data,
    nonce: BigInt(nonce),
    operation: a.call.operation ?? 0,
  });
  assertAllowedOperation(safe.chainId, tx);
  const hash = safeTxHash({ chainId: safe.chainId, safeAddress, tx });
  // The row about to be written must decode to its own summary.
  const ctx = await contextFor(a.fundId, safe.chainId, a.kind, a.conversionId ?? null);
  const check = checkFields(
    safe.chainId,
    safeAddress,
    {
      to: tx.to,
      value: tx.value.toString(),
      data: tx.data,
      operation: tx.operation,
      nonce,
      safeTxHash: hash,
      kind: a.kind,
      summary: a.summary,
    },
    ctx,
  );
  if (!check.ok) throw mismatchError(check.reason);
  // A legacy server key signs right here. A passkey owner's signature is a
  // WebAuthn ceremony in the browser: the row is stored without it and
  // `signTransactionWithPasskey` adds it next (the proposal is a plain
  // unsigned Safe proposal until then — withdrawable, visible to all).
  const signature =
    acting.kind === "MEMBER"
      ? await signSafeTxWithSigner(acting.signer, { chainId: safe.chainId, safeAddress, tx })
      : null;
  return { args: a, acting, safeAddress, tx, nonce, hash, signature };
}

// (2) The row, with the proposer's signature in the same write.
async function insertProposal(
  p: PreparedProposal,
  db: TxWriter,
  pairId: string | null,
): Promise<{ id: string }> {
  const { args: a, acting, tx, signature } = p;
  try {
    return await db.fundSafeTransaction.create({
      data: {
        safeId: a.safe.id,
        nonce: p.nonce,
        kind: a.kind,
        to: tx.to,
        value: tx.value.toString(),
        data: tx.data,
        operation: tx.operation,
        conversionId: a.conversionId ?? null,
        safeTxHash: p.hash,
        summary: a.summary as Prisma.InputJsonValue,
        note: a.note?.trim() || null,
        proposedById: a.userId,
        ...(pairId ? { pairId } : {}),
        // Nested create: the transaction and the proposer's signature are
        // written atomically.
        ...(signature && acting.kind === "MEMBER"
          ? {
              signatures: {
                create: {
                  ownerAddress: acting.address,
                  signature,
                  source: "LACAISSE" as const,
                  signerId: acting.signer.id,
                  userId: a.userId,
                },
              },
            }
          : {}),
      },
      select: { id: true },
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new SafeError("invalid_state", "An identical transaction is already proposed", { cause: e });
    }
    throw e;
  }
}

// (3) Announce, mirror, and execute when the proposer's signature is enough.
async function finishProposal(p: PreparedProposal, created: { id: string }): Promise<ProposeResult> {
  const { args: a, acting, safeAddress, tx, hash, signature } = p;
  const { safe } = a;
  notifySafe({
    fundId: a.fundId,
    safeId: safe.id,
    actorUserId: a.userId,
    event: "proposed",
    transactionId: created.id,
  });

  if (!signature) {
    // Mirrored to the Transaction Service with the first signature instead
    // (the service wants the proposer's signature with the proposal).
    return {
      transactionId: created.id,
      safeTxHash: hash,
      executed: false,
      txHash: null,
      awaitingSignature: true,
    };
  }

  const mirror = shouldMirror(safe.chainId, safe.owners);
  if (mirror) {
    try {
      await proposeTransaction({
        chainId: safe.chainId,
        safeAddress,
        tx,
        safeTxHash: hash,
        sender: acting.address,
        signature,
        origin: "La Caisse",
      });
    } catch (e) {
      await noteMirrorFailure(a.fundId, created.id, e);
    }
  }

  const exec = await tryExecute({ fundId: a.fundId, transactionId: created.id });
  return {
    transactionId: created.id,
    safeTxHash: hash,
    executed: exec.executed,
    txHash: exec.txHash,
    awaitingSignature: false,
  };
}

/**
 * A paired change: every side prepared (all checks, hashes, server-key
 * signatures) first, then all rows written in ONE database transaction with
 * a shared pairId, and only then announced and executed side by side. If a
 * side cannot be prepared or written, no row exists and nothing executes.
 * An execution error of one side does not stop the other side's finish; the
 * first such error is rethrown after both (the rows stay, as for a single
 * proposal).
 */
async function proposePair(sides: ProposeArgs[]): Promise<ProposeResult> {
  const prepared: PreparedProposal[] = [];
  for (const side of sides) prepared.push(await prepareProposal(side));
  const pairId = randomUUID();
  const created = await prisma.$transaction(async (db) => {
    const rows: { id: string }[] = [];
    for (const p of prepared) rows.push(await insertProposal(p, db, pairId));
    return rows;
  });
  const results: ProposeResult[] = [];
  let firstError: unknown = null;
  for (const [i, p] of prepared.entries()) {
    try {
      results.push(await finishProposal(p, created[i]));
    } catch (e) {
      firstError ??= e;
      results.push({
        transactionId: created[i].id,
        safeTxHash: p.hash,
        executed: false,
        txHash: null,
        awaitingSignature: p.signature === null,
      });
    }
  }
  if (firstError) throw firstError;
  return {
    ...results[0],
    pair: results.map((r, i) => ({
      safeId: prepared[i].args.safe.id,
      transactionId: r.transactionId,
      chainId: prepared[i].args.safe.chainId,
      safeTxHash: r.safeTxHash,
      executed: r.executed,
      awaitingSignature: r.awaitingSignature,
    })),
  };
}

// What a transfer moves and how: the fund token (an ERC-20 transfer on
// Fund.tokenAddress), or one of the display tokens the fund shows next to it
// (services/token/extra-tokens.ts) — an ERC-20 for EURe and for a custom
// token the fund registered (FundDisplayToken, key `custom:<address>`), a
// plain value transfer for the chain's native coin. Refused unless the fund
// enabled / registered it.
type ResolvedTransferToken = {
  token: TransferToken;
  symbol: string | null;
  decimals: number;
  maxFractionDigits: number;
  contract: Address | null; // null = native coin
};

async function resolveTransferToken(
  fund: TransferFund,
  token: TransferToken,
  // The Safe's chain: built-ins and custom tokens are looked up on it (the
  // same address on two chains is two tokens, with their own decimals).
  chainId: number,
): Promise<ResolvedTransferToken> {
  if (token === "fund") {
    // The fund token lives on its own chain only.
    if (chainId !== fund.tokenChainId) {
      throw new SafeError("unsupported_chain", "The fund token is not on this Safe's chain");
    }
    if (!fund.tokenAddress || fund.tokenDecimals == null) {
      throw new SafeError("config", "Fund token is not configured");
    }
    return {
      token,
      symbol: fund.tokenSymbol?.trim() || null,
      decimals: fund.tokenDecimals,
      // TokenOperation.amount is Decimal(12,2): refuse precision we can't record.
      maxFractionDigits: Math.min(2, fund.tokenDecimals),
      contract: getAddress(fund.tokenAddress),
    };
  }
  if (isCustomTokenKey(token)) {
    // Must be one of THIS fund's registered tokens (stored checksummed).
    const row = await prisma.fundDisplayToken.findFirst({
      where: { fundId: fund.id, chainId, address: getAddress(customTokenAddress(token)) },
      select: { address: true, symbol: true, decimals: true },
    });
    if (!row) throw new SafeError("invalid_state", "Token not enabled");
    return {
      token,
      symbol: row.symbol,
      decimals: row.decimals,
      maxFractionDigits: row.decimals,
      contract: getAddress(row.address),
    };
  }
  const extra = enabledExtraTokens({ ...fund, tokenChainId: chainId }).find((tok) => tok.key === token);
  if (!extra) throw new SafeError("invalid_state", "Token not enabled");
  return {
    token,
    symbol: extra.symbol,
    decimals: extra.decimals,
    maxFractionDigits: extra.decimals,
    contract: extra.address ? getAddress(extra.address) : null,
  };
}

export async function proposeTokenTransfer(a: {
  fund: TransferFund;
  safeId: string;
  userId: string;
  input: ProposeTransferInput;
}): Promise<ProposeResult> {
  const { fund, input } = a;
  const safe = await loadActiveSafe(fund.id, a.safeId);
  // The fund token's chain, or a Celo Safe of one of the fund's accounts
  // (CELO and the fund's Celo tokens; never the fund token: refused by
  // resolveTransferToken). Nothing else.
  const celoSide = safe.chainId === CELO_CHAIN_ID && Boolean(safe.primarySafeId);
  const tok = await resolveTransferToken(fund, input.token ?? "fund", celoSide ? safe.chainId : fund.tokenChainId);
  if (safe.chainId !== fund.tokenChainId && !celoSide) {
    throw new SafeError("unsupported_chain", "Safe and fund token are on different chains");
  }

  const fraction = input.amount.split(".")[1] ?? "";
  if (fraction.length > tok.maxFractionDigits) {
    throw new SafeError("invalid_state", "Amount has too many decimals");
  }
  let units: bigint;
  try {
    units = parseUnits(input.amount, tok.decimals);
  } catch (e) {
    throw new SafeError("invalid_state", "Invalid amount", { cause: e });
  }
  if (units <= BigInt(0)) throw new SafeError("invalid_state", "Invalid amount");

  const recipient = getAddress(input.recipient);
  if (
    sameAddress(recipient, ZERO_ADDRESS) ||
    sameAddress(recipient, safe.address) ||
    (tok.contract && sameAddress(recipient, tok.contract)) ||
    (fund.tokenAddress && sameAddress(recipient, fund.tokenAddress)) ||
    // CELO's ERC-20 face: native CELO sent there would be lost.
    (safe.chainId === CELO_CHAIN_ID && sameAddress(recipient, CELO_TOKEN_ADDRESS))
  ) {
    throw new SafeError("recipient_refused", "This address cannot receive a transfer from the Safe");
  }
  return propose({
    fundId: fund.id,
    safe,
    userId: a.userId,
    kind: "TOKEN_TRANSFER",
    call: tok.contract
      ? { to: tok.contract, data: erc20TransferData(recipient, units) }
      : // Native coin: the Safe sends `value` straight to the recipient.
        { to: recipient, value: units, data: "0x" },
    summary: {
      kind: "TOKEN_TRANSFER",
      amount: formatUnits(units, tok.decimals),
      recipient,
      recipientLabel: input.recipientLabel?.trim() || null,
      token: tok.token,
      ...(tok.symbol ? { symbol: tok.symbol } : {}),
      contract: tok.contract,
    },
    note: input.note,
  });
}

/**
 * One on-chain step of a token conversion (services/convert/engine.ts): the
 * leg's calls as one Safe transaction — a MultiSendCallOnly batch when there
 * are several (operation 1, allowed to that contract only). The engine has
 * already loaded the Safe (loadActiveSafe) and checked every call against
 * the converter's contracts; the summary tells signers what moves and lists
 * the inner calls.
 */
export async function proposeConversionStep(a: {
  fund: { id: string; tokenChainId: number };
  safe: LoadedSafe;
  userId: string;
  conversionId: string;
  calls: SafeCall[];
  summary: Extract<SafeTxSummary, { kind: "CONVERSION" }>;
}): Promise<ProposeResult> {
  const { safe } = a;
  if (safe.chainId !== a.fund.tokenChainId) {
    throw new SafeError("unsupported_chain", "Safe and fund token are on different chains");
  }
  return propose({
    fundId: a.fund.id,
    safe,
    userId: a.userId,
    kind: "CONVERSION",
    call: batchCall(safe.chainId, a.calls),
    summary: a.summary,
    conversionId: a.conversionId,
  });
}

// Resolve the "new owner" of an ADD / SWAP: a fund member (ADMIN/OWNER) —
// their active passkey signer contract, validated against its key and
// deployed if need be; never a server-held key — or an allowed external
// wallet address with a label and (optionally, until the forms send it) its
// holder.
/**
 * The member's active signing key must be the one the form showed: a key
 * replaced between review and submit is refused (owner_key_changed), so no
 * address enters a Safe unseen.
 */
function requireReviewedKey(active: string, reviewed: string | undefined): void {
  if (!reviewed || active.toLowerCase() !== reviewed.toLowerCase()) {
    throw new SafeError("owner_key_changed", "A team member's signing key is not the one reviewed");
  }
}

async function resolveNewOwner(
  fundId: string,
  chainId: number,
  safeAddress: Address,
  v: { memberUserId?: string; memberSignerAddress?: string; address?: string; label?: string; holder?: ExternalOwnerHolder },
): Promise<{
  address: Address;
  label: string | null;
  rule: RuleOwner;
  passkey: PasskeySignerRow | null;
  holder: { holderUserId: string | null; holderName: string | null } | null;
}> {
  if (v.memberUserId) {
    await requireAdminMembers(fundId, [v.memberUserId]);
    const row = (await activePasskeySignersByUser(fundId, [v.memberUserId])).get(v.memberUserId);
    if (!row) {
      throw new SafeError("passkey_missing", "This member has no signing passkey for this fund");
    }
    requireReviewedKey(row.address, v.memberSignerAddress);
    const passkey = await ensurePasskeySignerDeployed(row, chainId);
    const user = await prisma.user.findUnique({
      where: { id: v.memberUserId },
      select: { name: true, email: true },
    });
    return {
      address: passkey.address,
      label: userLabel(user),
      rule: { kind: "PASSKEY", personId: v.memberUserId },
      passkey,
      holder: null,
    };
  }
  if (!v.address) throw new SafeError("invalid_state", "New owner is required");
  const address = getAddress(v.address);
  await requireAllowedExternalOwner({ chainId, address, safeAddress });
  const holder = await holderColumns(fundId, v.holder);
  return {
    address,
    label: v.label?.trim() || null,
    rule: { kind: "EXTERNAL", personId: externalPersonId(holder) },
    passkey: null,
    holder: holder.holderUserId || holder.holderName ? holder : null,
  };
}

// The holder travels on the ADD / SWAP summary until sync writes the owner
// row after execution (refreshOwners). Display data like the labels.
type SummaryHolder = { holderUserId: string | null; holderName: string | null };
function withHolder(summary: SafeTxSummary, holder: SummaryHolder | null): SafeTxSummary {
  return holder ? ({ ...summary, holder } as SafeTxSummary) : summary;
}

/**
 * The rows of one account: the Gnosis Safe and, when it is ACTIVE on Celo
 * too, its Celo Safe, from either row's id. Both scoped to the fund; the
 * row acted on must be active and unarchived (loadActiveSafe). A Celo row
 * still activating does not count: the Gnosis Safe changes alone then (the
 * activation goes stale and is started again).
 */
async function loadAccount(
  fundId: string,
  safeId: string,
): Promise<{ primary: LoadedSafe; celo: LoadedSafe | null }> {
  const acted = await loadActiveSafe(fundId, safeId);
  if (acted.primarySafeId) {
    const primary = await prisma.fundSafe.findFirst({
      where: { id: acted.primarySafeId, fundId, archivedAt: null },
      include: ownerInclude,
    });
    if (!primary || primary.status !== "ACTIVE") throw new SafeError("invalid_state", "The Gnosis Safe is not active");
    return { primary, celo: acted };
  }
  const companion = await prisma.fundSafe.findFirst({
    where: { fundId, primarySafeId: acted.id, chainId: CELO_CHAIN_ID, status: "ACTIVE" },
    include: ownerInclude,
  });
  if (companion?.archivedAt) throw new SafeError("invalid_state", "The Celo Safe is archived");
  return { primary: acted, celo: companion ?? null };
}

function ownerSetOf(state: { owners: string[]; threshold: number }): OwnerSet {
  return { owners: state.owners.map((o) => getAddress(o)), threshold: state.threshold };
}

/**
 * A signer change. On a Safe active on Gnosis and Celo (either row's id) it
 * is a pair: the signer sets are read on both chains right now and must be
 * equal; the change is judged once, by the owner rules on the Gnosis set (the
 * Celo set is the same, so it cannot pass on one chain and fail on the
 * other); a new owner is checked on each chain (passkey signer contract,
 * external wallet); each side's calldata follows its own chain's owner order;
 * both rows are written together (proposePair). Otherwise a single proposal,
 * as before.
 *
 * When the pair is impossible it answers PairImpossibleError with the reason:
 * the sets differ (`chains_differ`), Celo cannot be read (`celo_unreadable`)
 * or the new signer's contract cannot be created on Celo (`celo_signer`).
 * The team may then send the same input with `gnosisOnly: true`: checked
 * again here, accepted only while one of those holds (else `pair_possible`),
 * only from the Gnosis row, after the same owner rules and reviewed-address
 * check; it writes one Gnosis row whose summary carries `scope:
 * "gnosis_only"`. Celo keeps its signers until it is matched to Gnosis.
 */
export async function proposeOwnerChange(a: {
  fund: { id: string; tokenChainId: number };
  safeId: string;
  userId: string;
  input: ProposeOwnerChangeInput;
}): Promise<ProposeResult> {
  const { fund, input } = a;
  const change = input.change;
  const { primary: safe, celo } = await loadAccount(fund.id, a.safeId);
  // "Gnosis only" is a choice made on the Gnosis Safe, never from Celo's row.
  if (input.gnosisOnly && safe.id !== a.safeId) {
    throw new SafeError("invalid_state", "A Gnosis-only change is proposed from the Gnosis Safe");
  }
  const safeAddress = getAddress(safe.address);
  // Owner-list calldata (prevOwner) needs the on-chain getOwners() order.
  const state = await readSafeState({ chainId: safe.chainId, safeAddress });
  let celoState: Awaited<ReturnType<typeof readSafeState>> | null = null;
  // Why the pair cannot be made now; decided after the change itself passed
  // the owner rules, so the choice is only offered for a valid change.
  let pairBlock: PairImpossibleError | null = null;
  if (celo) {
    try {
      celoState = await readSafeState({ chainId: celo.chainId, safeAddress: getAddress(celo.address) });
    } catch (e) {
      pairBlock = new PairImpossibleError("celo_unreadable", "Celo's signers could not be read", { cause: e });
    }
    if (celoState && (!celoState.deployed || !sameOwnerSet(ownerSetOf(state), ownerSetOf(celoState)))) {
      pairBlock = new PairImpossibleError("chains_differ", "The signers differ between Gnosis and Celo");
    }
  }
  const chainOwners = state.owners.map((o) => getAddress(o));
  const isOwner = (addr: string) => chainOwners.some((o) => sameAddress(o, addr));
  // The owner set as the chain has it, with the person behind each row we
  // know (an address La Caisse never recorded counts as external).
  const ruleOwnerAt = (addr: Address): RuleOwner => {
    const row = safe.owners.find((o) => sameAddress(o.address, addr));
    return row ? ruleOwnerOf(row) : { kind: "EXTERNAL", personId: null };
  };
  const currentRules = chainOwners.map(ruleOwnerAt);
  const before = { owners: currentRules, threshold: state.threshold };

  // What the change is, decided once (on Gnosis); `build` turns it into one
  // side's call and summary from that side's owner order.
  let build: (side: LoadedSafe, owners: Address[]) => { kind: FundSafeTxKind; data: Hex; summary: SafeTxSummary };
  let newOwner: Awaited<ReturnType<typeof resolveNewOwner>> | null = null;
  const labelOf = (side: LoadedSafe, addr: Address) => ownerLabel(side, addr) ?? ownerLabel(safe, addr);

  switch (change.kind) {
    case "ADD_OWNER": {
      const owner = await resolveNewOwner(fund.id, safe.chainId, safeAddress, change);
      if (isOwner(owner.address)) throw new SafeError("invalid_state", "Already an owner");
      if (change.threshold < 1 || change.threshold > chainOwners.length + 1) {
        throw new SafeError("invalid_state", "Invalid threshold");
      }
      requireOwnerChangeRules(before, { owners: [...currentRules, owner.rule], threshold: change.threshold });
      newOwner = owner;
      build = () => ({
        kind: "ADD_OWNER",
        data: addOwnerWithThresholdData(owner.address, BigInt(change.threshold)),
        summary: withHolder(
          {
            kind: "ADD_OWNER",
            owner: owner.address,
            ownerLabel: owner.label,
            threshold: change.threshold,
            previousThreshold: state.threshold,
          },
          owner.holder,
        ),
      });
      break;
    }
    case "REMOVE_OWNER": {
      const owner = getAddress(change.address);
      if (!isOwner(owner)) throw new SafeError("invalid_state", "Not an owner");
      if (chainOwners.length <= 1) throw new SafeError("invalid_state", "Cannot remove the last owner");
      if (change.threshold < 1 || change.threshold > chainOwners.length - 1) {
        throw new SafeError("invalid_state", "Invalid threshold");
      }
      requireOwnerChangeRules(before, {
        owners: chainOwners.filter((o) => !sameAddress(o, owner)).map(ruleOwnerAt),
        threshold: change.threshold,
      });
      build = (side, owners) => ({
        kind: "REMOVE_OWNER",
        data: removeOwnerData(owners, owner, BigInt(change.threshold)),
        summary: {
          kind: "REMOVE_OWNER",
          owner,
          ownerLabel: labelOf(side, owner),
          threshold: change.threshold,
          previousThreshold: state.threshold,
        },
      });
      break;
    }
    case "SWAP_OWNER": {
      const oldOwner = getAddress(change.oldOwner);
      if (!isOwner(oldOwner)) throw new SafeError("invalid_state", "Not an owner");
      const next = await resolveNewOwner(fund.id, safe.chainId, safeAddress, change);
      if (isOwner(next.address)) throw new SafeError("invalid_state", "Already an owner");
      requireOwnerChangeRules(before, {
        owners: chainOwners.map((o) => (sameAddress(o, oldOwner) ? next.rule : ruleOwnerAt(o))),
        threshold: state.threshold,
      });
      newOwner = next;
      const migration = migrationReasonFor(safe, oldOwner, next);
      build = (side, owners) => ({
        kind: "SWAP_OWNER",
        data: swapOwnerData(owners, oldOwner, next.address),
        summary: withHolder(
          {
            kind: "SWAP_OWNER",
            oldOwner,
            oldOwnerLabel: labelOf(side, oldOwner),
            newOwner: next.address,
            newOwnerLabel: next.label,
            ...(migration ? { migration } : {}),
          },
          next.holder,
        ),
      });
      break;
    }
    case "CHANGE_THRESHOLD": {
      if (change.threshold < 1 || change.threshold > chainOwners.length) {
        throw new SafeError("invalid_state", "Invalid threshold");
      }
      if (change.threshold === state.threshold) {
        throw new SafeError("invalid_state", "Threshold unchanged");
      }
      requireOwnerChangeRules(before, { owners: currentRules, threshold: change.threshold });
      build = () => ({
        kind: "CHANGE_THRESHOLD",
        data: changeThresholdData(BigInt(change.threshold)),
        summary: { kind: "CHANGE_THRESHOLD", threshold: change.threshold, previousThreshold: state.threshold },
      });
      break;
    }
  }

  const sideArgs = (side: LoadedSafe, owners: Address[], scope?: OwnerChangeScope): ProposeArgs => {
    const built = build(side, owners);
    return {
      fundId: fund.id,
      safe: side,
      userId: a.userId,
      kind: built.kind,
      call: { to: getAddress(side.address), data: built.data },
      summary: scope ? ({ ...built.summary, scope } as SafeTxSummary) : built.summary,
      note: input.note,
    };
  };
  // One chain: no pair to make (the flag changes nothing, and marks nothing).
  if (!celo) return propose(sideArgs(safe, chainOwners));

  // The new owner must be usable on Celo too: the member's passkey signer
  // contract checked (and created when missing) there, an external wallet
  // checked against Celo's code. A contract the relayer cannot create now
  // makes the pair impossible; any other refusal stays a refusal.
  if (!pairBlock && newOwner) {
    try {
      await requireNewOwnerOn(celo, newOwner);
    } catch (e) {
      if (!newOwner.passkey || !celoSendFailure(e)) throw e;
      pairBlock = new PairImpossibleError("celo_signer", "The signing key's contract cannot be created on Celo now", {
        cause: e,
      });
    }
  }

  if (!input.gnosisOnly) {
    if (pairBlock || !celoState) throw pairBlock ?? new PairImpossibleError("celo_unreadable", "Celo was not read");
    return proposePair([sideArgs(safe, chainOwners), sideArgs(celo, celoState.owners.map((o) => getAddress(o)))]);
  }
  // Gnosis only, chosen by the team: accepted only while the pair is
  // impossible, checked again now (the flag alone proves nothing).
  if (!pairBlock) {
    throw new SafeError("pair_possible", "The change can be made on Gnosis and Celo together now");
  }
  console.warn("[safe] signer change on Gnosis only", safe.id, pairBlock.reason);
  return propose(sideArgs(safe, chainOwners, GNOSIS_ONLY_SCOPE));
}

// A relayer that cannot send on Celo now (no CELO, not configured, send or
// receipt failed, reverted): what makes a new signer's contract impossible
// to create there for the moment. A key that fails validation is not one.
function celoSendFailure(e: unknown): boolean {
  return (
    e instanceof SafeError &&
    (e.code === "relayer_no_gas" ||
      e.code === "relayer_failed" ||
      e.code === "relayer_not_configured" ||
      e.code === "tx_reverted")
  );
}

async function requireNewOwnerOn(
  side: LoadedSafe,
  owner: Awaited<ReturnType<typeof resolveNewOwner>>,
): Promise<void> {
  if (owner.passkey) {
    const deployed = await ensurePasskeySignerDeployed(owner.passkey, side.chainId);
    if (!sameAddress(deployed.address, owner.address)) {
      throw new SafeError("signer_mismatch", "The signing key's address differs between chains");
    }
    return;
  }
  await requireAllowedExternalOwner({
    chainId: side.chainId,
    address: owner.address,
    safeAddress: getAddress(side.address),
  });
}

// A swap that moves a member's owner key to their passkey: the old owner is
// their server-held key, or their replaced (lost) passkey, and the new one
// is their active passkey signer. Recorded on the summary for the history.
function migrationReasonFor(
  safe: LoadedSafe,
  oldOwner: Address,
  next: { passkey: PasskeySignerRow | null },
): OwnerMigrationReason | null {
  if (!next.passkey) return null;
  const old = safe.owners.find((o) => sameAddress(o.address, oldOwner));
  if (!old) return null;
  if (old.kind === "MEMBER" && old.signer?.userId === next.passkey.userId) return "server_key";
  if (old.kind === "PASSKEY" && old.passkey?.userId === next.passkey.userId && old.passkey.replacedAt) {
    return "replaced_passkey";
  }
  return null;
}

// Standard Safe rejection: an empty self-call at the target's nonce. Once it
// executes the nonce is consumed and the target can never run. A side of a
// pair: every side still open is rejected (rejectPair).
export async function proposeRejection(a: {
  fund: { id: string; tokenChainId: number };
  safeId: string;
  userId: string;
  transactionId: string;
}): Promise<ProposeResult> {
  const safe = await loadActiveSafe(a.fund.id, a.safeId);
  const target = await prisma.fundSafeTransaction.findFirst({
    where: { id: a.transactionId, safeId: safe.id, safe: { fundId: a.fund.id } },
    select: { id: true, nonce: true, kind: true, status: true, pairId: true },
  });
  if (!target) throw new SafeError("not_found", "Transaction not found");
  if (target.pairId) return rejectPair({ fundId: a.fund.id, userId: a.userId, pairId: target.pairId });
  return rejectOne({ fundId: a.fund.id, userId: a.userId, safe, target });
}

async function rejectOne(a: {
  fundId: string;
  userId: string;
  safe: LoadedSafe;
  target: { id: string; nonce: number; kind: FundSafeTxKind; status: string };
  pairId?: string; // the rejections of one pair share it
}): Promise<ProposeResult> {
  const { safe, target } = a;
  if (target.kind === "REJECTION") throw new SafeError("invalid_state", "Cannot reject a rejection");
  if (target.status !== "PENDING" && target.status !== "FAILED") {
    throw new SafeError("invalid_state", "Transaction is not pending");
  }
  const existing = await prisma.fundSafeTransaction.count({
    where: {
      safeId: safe.id,
      kind: "REJECTION",
      nonce: target.nonce,
      status: { in: ["PENDING", "EXECUTING"] },
    },
  });
  if (existing > 0) throw new SafeError("invalid_state", "A rejection is already pending");

  const state = await readSafeState({ chainId: safe.chainId, safeAddress: getAddress(safe.address) });
  if (state.nonce > target.nonce) throw new SafeError("nonce", "Nonce already used on chain");

  return propose({
    fundId: a.fundId,
    safe,
    userId: a.userId,
    kind: "REJECTION",
    call: { to: getAddress(safe.address), value: BigInt(0), data: "0x" },
    summary: { kind: "REJECTION", rejectsNonce: target.nonce },
    nonce: target.nonce,
    pairId: a.pairId,
  });
}

// The rows of a pair, Gnosis first, each with its Safe; only the fund's.
async function loadPairSides(fundId: string, pairId: string) {
  const rows = await prisma.fundSafeTransaction.findMany({
    where: { pairId, safe: { fundId } },
    include: { signatures: { select: { userId: true } } },
  });
  const sides = [];
  for (const row of rows) {
    const safe = await prisma.fundSafe.findFirst({
      where: { id: row.safeId, fundId },
      include: ownerInclude,
    });
    if (safe) sides.push({ row, safe });
  }
  // Gnosis (the primary row) first.
  return sides.sort((x, y) => Number(Boolean(x.safe.primarySafeId)) - Number(Boolean(y.safe.primarySafeId)));
}

function codeOf(e: unknown): SafeErrorCode {
  return isSafeError(e) ? e.code : "invalid_state";
}

/**
 * Reject every side of a pair that is still open (PENDING or FAILED), each
 * on its own chain. An executed or superseded side is left alone; a side
 * being executed cannot be rejected and is reported. A side that fails does
 * not undo the others: the result lists the rejections made (`pair`) and
 * the sides that failed (`pairFailures`). Throws only when nothing could be
 * rejected.
 */
async function rejectPair(a: { fundId: string; userId: string; pairId: string }): Promise<ProposeResult> {
  const sides = await loadPairSides(a.fundId, a.pairId);
  // One new id for the rejections of this call (never the target's): their
  // cards then show both networks, and withdrawing one withdraws both.
  const rejectionPairId = randomUUID();
  const made: { side: (typeof sides)[number]; res: ProposeResult }[] = [];
  const failures: PairSideFailure[] = [];
  let firstError: unknown = null;
  for (const side of sides) {
    const { row, safe } = side;
    if (row.status === "EXECUTED" || row.status === "SUPERSEDED") continue;
    try {
      if (safe.status !== "ACTIVE" || safe.archivedAt) throw new SafeError("invalid_state", "Safe is not active");
      made.push({ side, res: await rejectOne({ fundId: a.fundId, userId: a.userId, safe, target: row, pairId: rejectionPairId }) });
    } catch (e) {
      firstError ??= e;
      failures.push({ safeId: safe.id, chainId: safe.chainId, transactionId: row.id, code: codeOf(e) });
    }
  }
  if (made.length === 0) throw firstError ?? new SafeError("invalid_state", "Transaction is not pending");
  return {
    ...made[0].res,
    pair: made.map(({ side, res }) => ({
      safeId: side.safe.id,
      transactionId: res.transactionId,
      chainId: side.safe.chainId,
      safeTxHash: res.safeTxHash,
      executed: res.executed,
      awaitingSignature: res.awaitingSignature,
    })),
    ...(failures.length > 0 ? { pairFailures: failures } : {}),
  };
}

/**
 * Withdraw an open proposal: the row and its signatures are deleted and the
 * nonce becomes free again (nothing was executed; the Safe never saw it).
 * Who may: withdraw-rule.ts (the proposer always; an owner of the Safe or a
 * fund OWNER only while nobody but the proposer signed), checked after the
 * row is locked and again in the delete; the caller asks for step-up first
 * when the rule says so (withdrawNeedsStepUpFor). Only PENDING / FAILED rows
 * — an EXECUTING one may be on chain. For a Safe with external owners the
 * proposal was also mirrored to the Transaction Service, where it stays
 * visible; Safe{Wallet} can still gather signatures for it there, so the
 * dialog says so and the rejection flow remains the way to kill a nonce for
 * good (review S9). A side of a pair: every side still open is withdrawn
 * under the rule applied to that side (its Safe's owners, its signatures,
 * its own row lock), each reported in `sides`; an executed side is never
 * touched.
 */
export async function withdrawProposal(a: {
  fundId: string;
  safeId: string;
  transactionId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<WithdrawResult> {
  const { safe, tx } = await loadWithdrawTarget(a);
  if (tx.pairId) return withdrawPair({ ...a, pairId: tx.pairId });
  await withdrawOne({ ...a, safe, transactionId: tx.id });
  return { mirrored: shouldMirror(safe.chainId, safe.owners) };
}

/**
 * The acting user's right to withdraw this proposal (services/safe/
 * withdraw-rule.ts); throws not_owner when they have none. A side of a pair:
 * the right on this side.
 */
export async function withdrawRightFor(a: {
  fundId: string;
  safeId: string;
  transactionId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<WithdrawRight> {
  const { safe, tx } = await loadWithdrawTarget(a);
  return requireWithdrawRight({ ...a, safe, tx });
}

/**
 * Whether withdrawing needs a recent sign-in first. A pair is withdrawn whole
 * or not at all: every side still open must allow it (else this throws that
 * side's refusal, before any sign-in is asked), and the sign-in is asked once
 * when any of them needs it. A single proposal without any right throws.
 */
export async function withdrawNeedsStepUpFor(a: {
  fundId: string;
  safeId: string;
  transactionId: string;
  userId: string;
  isFundOwner: boolean;
}): Promise<boolean> {
  const { safe, tx } = await loadWithdrawTarget(a);
  if (!tx.pairId) return withdrawNeedsStepUp(await requireWithdrawRight({ ...a, safe, tx }));
  let any = false;
  for (const side of await loadPairSides(a.fundId, tx.pairId)) {
    if (side.row.status === "EXECUTED" || side.row.status === "SUPERSEDED") continue;
    if (side.row.status === "EXECUTING") {
      throw new SafeError("invalid_state", "One side is being sent: it cannot be withdrawn now");
    }
    if (withdrawNeedsStepUp(await requireWithdrawRight({ ...a, safe: side.safe, tx: side.row }))) any = true;
  }
  return any;
}

async function loadWithdrawTarget(a: { fundId: string; safeId: string; transactionId: string }) {
  const safe = await loadActiveSafe(a.fundId, a.safeId);
  const tx = await prisma.fundSafeTransaction.findFirst({
    where: { id: a.transactionId, safeId: safe.id, safe: { fundId: a.fundId } },
    include: { signatures: { select: { userId: true } } },
  });
  if (!tx) throw new SafeError("not_found", "Transaction not found");
  return { safe, tx };
}

type WithdrawSafe = { id: string; chainId: number; owners: OwnerRowLike[] };
type WithdrawTx = {
  id: string;
  status: string;
  proposedById: string | null;
  signatures: { userId: string | null }[];
};

async function actsAsSafeOwner(fundId: string, userId: string, safe: WithdrawSafe): Promise<boolean> {
  return requireActingOwner(fundId, userId, safe.owners).then(
    () => true,
    () => false,
  );
}

function ruleOn(
  a: { userId: string; isFundOwner: boolean },
  isSafeOwner: boolean,
  tx: WithdrawTx,
): WithdrawRight | null {
  return withdrawRight({
    userId: a.userId,
    proposerId: tx.proposedById,
    isSafeOwner,
    isFundOwner: a.isFundOwner,
    signerUserIds: tx.signatures.map((s) => s.userId ?? null),
  });
}

/** One row and its Safe, for withdraw-rule.ts: that Safe's owners, that row's signatures. */
type WithdrawSide = {
  fundId: string;
  userId: string;
  isFundOwner: boolean;
  safe: WithdrawSafe;
  tx: WithdrawTx;
};

function requireOpen(tx: { status: string }) {
  if (tx.status !== "PENDING" && tx.status !== "FAILED") {
    throw new SafeError("invalid_state", "Transaction cannot be withdrawn in its current state");
  }
}

function requireRight(right: WithdrawRight | null, mayBeforeSigned = false): WithdrawRight {
  if (!right && mayBeforeSigned) {
    // An owner or fund OWNER refused only because someone else signed.
    throw new SafeError("withdraw_signed", "Someone besides the proposer signed it: only the proposer can withdraw it");
  }
  if (!right) {
    throw new SafeError(
      "not_owner",
      "Only the proposer, or an owner of the Safe or a fund owner before anyone else signed, can withdraw it",
    );
  }
  return right;
}

async function requireWithdrawRight(a: WithdrawSide): Promise<WithdrawRight> {
  requireOpen(a.tx);
  const isSafeOwner = await actsAsSafeOwner(a.fundId, a.userId, a.safe);
  return requireRight(ruleOn(a, isSafeOwner, a.tx), isSafeOwner || a.isFundOwner);
}

async function withdrawOne(a: {
  fundId: string;
  userId: string;
  isFundOwner: boolean;
  safe: WithdrawSafe;
  transactionId: string;
}): Promise<void> {
  // One short transaction. The row lock comes first: a signature being
  // stored holds a FOR KEY SHARE lock on this row (its foreign key) until it
  // commits, so the lock waits for it and the rule below then sees it; a
  // signature stored after the lock waits for this transaction, and fails
  // once the row is gone. Signatures are stored in their own single-statement
  // transactions, which take no other lock this one waits for. Everything
  // else (who owns the Safe) is read before it opens, so it needs no second
  // connection.
  const isSafeOwner = await actsAsSafeOwner(a.fundId, a.userId, a.safe);
  const tx = await prisma.$transaction(
    async (db) => {
      await db.$queryRaw`SELECT id FROM "FundSafeTransaction" WHERE id = ${a.transactionId} FOR UPDATE`;
      const tx = await db.fundSafeTransaction.findFirst({
        where: { id: a.transactionId, safeId: a.safe.id, safe: { fundId: a.fundId } },
        include: { signatures: { select: { userId: true } } },
      });
      if (!tx) throw new SafeError("not_found", "Transaction not found");
      requireOpen(tx);
      const right = requireRight(ruleOn(a, isSafeOwner, tx), isSafeOwner || a.isFundOwner);
      const res = await db.fundSafeTransaction.deleteMany({
        where: {
          id: tx.id,
          safe: { fundId: a.fundId },
          status: { in: ["PENDING", "FAILED"] },
          // Not the proposer: the same condition again, in the delete itself.
          ...(right === "proposer" ? {} : onlyProposerSigned(tx.proposedById)),
        },
      });
      if (res.count === 0) throw new SafeError("invalid_state", "Transaction already changed");
      return tx;
    },
    { maxWait: 5_000, timeout: 10_000 },
  );
  // A conversion step withdrawn: the conversion waits to be proposed again
  // (or cancelled). Best effort — the conversions cron repairs a miss.
  if (tx.kind === "CONVERSION" && tx.conversionId) {
    try {
      await onConversionProposalGone({ fundId: a.fundId, conversionId: tx.conversionId });
    } catch (e) {
      console.error("[safe] conversion hand-back failed", tx.conversionId, errorMessageOf(e));
    }
  }
}

/**
 * A pair is withdrawn whole or not at all: every side still open (PENDING or
 * FAILED) must be one the user may withdraw, else nothing changes and the
 * first refusal is thrown (withdraw_signed, not_owner). Sides that ran or were
 * replaced do not count and are left alone; a side being sent (EXECUTING)
 * refuses the whole. Who owns each Safe is read first; then one transaction
 * locks every row of the pair in id order (the same order for every caller),
 * reads each side's signatures after its lock, checks every side and deletes
 * all of them, each delete carrying its condition again. A signature stored
 * meanwhile either commits before the lock (seen by the check) or waits and
 * fails once the row is gone, so it cannot leave one side open.
 */
async function withdrawPair(a: {
  fundId: string;
  userId: string;
  isFundOwner: boolean;
  pairId: string;
}): Promise<WithdrawResult> {
  const sides = await loadPairSides(a.fundId, a.pairId);
  const owns = new Map<string, boolean>();
  for (const { safe } of sides) owns.set(safe.id, await actsAsSafeOwner(a.fundId, a.userId, safe));
  const withdrawn = await prisma.$transaction(
    async (db) => {
      for (const id of sides.map((s) => s.row.id).sort()) {
        await db.$queryRaw`SELECT id FROM "FundSafeTransaction" WHERE id = ${id} FOR UPDATE`;
      }
      const open: { id: string; right: WithdrawRight; proposedById: string | null }[] = [];
      for (const { row, safe } of sides) {
        const now = await db.fundSafeTransaction.findFirst({
          where: { id: row.id, safeId: safe.id, safe: { fundId: a.fundId } },
          include: { signatures: { select: { userId: true } } },
        });
        if (!now || now.status === "EXECUTED" || now.status === "SUPERSEDED") continue;
        if (now.status === "EXECUTING") {
          throw new SafeError("invalid_state", "One side is being sent: it cannot be withdrawn now");
        }
        requireOpen(now);
        const isSafeOwner = owns.get(safe.id) ?? false;
        open.push({
          id: now.id,
          right: requireRight(ruleOn(a, isSafeOwner, now), isSafeOwner || a.isFundOwner),
          proposedById: now.proposedById,
        });
      }
      if (open.length === 0) {
        throw new SafeError("invalid_state", "Transaction cannot be withdrawn in its current state");
      }
      for (const side of open) {
        const res = await db.fundSafeTransaction.deleteMany({
          where: {
            id: side.id,
            safe: { fundId: a.fundId },
            status: { in: ["PENDING", "FAILED"] },
            ...(side.right === "proposer" ? {} : onlyProposerSigned(side.proposedById)),
          },
        });
        if (res.count === 0) throw new SafeError("invalid_state", "Transaction already changed");
      }
      return new Set(open.map((x) => x.id));
    },
    { maxWait: 5_000, timeout: 10_000 },
  );
  return {
    mirrored: sides.some(({ row, safe }) => withdrawn.has(row.id) && shouldMirror(safe.chainId, safe.owners)),
    sides: sides.map(({ row, safe }) => ({
      safeId: safe.id,
      chainId: safe.chainId,
      transactionId: row.id,
      withdrawn: withdrawn.has(row.id),
    })),
  };
}

export type WithdrawResult = {
  mirrored: boolean;
  // A paired change: each side, Gnosis first (withdrawn false: a side that
  // ran or was replaced, left alone). Withdrawn whole or not at all.
  sides?: { safeId: string; chainId: number; transactionId: string; withdrawn: boolean }[];
};

// errorMessage of a "match Celo to Gnosis" that no longer brings Celo to
// Gnosis's signers (Gnosis changed since): refused at sign and execute time.
export const MATCH_STALE_ERROR_PREFIX = "match_stale:";

/** An open (pending, executing or failed) signer change marked gnosis_only on this Gnosis Safe. */
async function gnosisOnlyChangeOpen(fundId: string, primarySafeId: string): Promise<boolean> {
  const rows = await prisma.fundSafeTransaction.findMany({
    where: {
      safeId: primarySafeId,
      safe: { fundId },
      pairId: null,
      kind: { in: ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD"] },
      status: { in: ["PENDING", "EXECUTING", "FAILED"] },
    },
    select: { summary: true },
  });
  return rows.some((r) => hasGnosisOnlyScope(r.summary));
}

/**
 * "Match Celo to Gnosis": one MATCH_OWNERS proposal on the active Celo Safe
 * of the Gnosis Safe `safeId` (either row's id), bringing Celo's signers and
 * threshold to Gnosis's as read on chain now. Signed by Celo's current
 * signers. Refused when the sets are already equal or a pair / match is open.
 */
export async function proposeMatchOwners(a: {
  fund: { id: string; tokenChainId: number };
  safeId: string;
  userId: string;
}): Promise<ProposeResult> {
  const { primary, celo } = await loadAccount(a.fund.id, a.safeId);
  if (!celo) throw new SafeError("unsupported_chain", "This account is not active on Celo");
  const open = ["PENDING", "EXECUTING", "FAILED"] as const;
  const openPairs = await prisma.fundSafeTransaction.count({
    where: { safeId: { in: [primary.id, celo.id] }, safe: { fundId: a.fund.id }, pairId: { not: null }, status: { in: [...open] } },
  });
  const openMatches = await prisma.fundSafeTransaction.count({
    where: { safeId: celo.id, safe: { fundId: a.fund.id }, kind: "MATCH_OWNERS", status: { in: [...open] } },
  });
  if (openPairs > 0 || openMatches > 0) {
    throw new SafeError("owner_change_open", "A signer change on both chains is still open");
  }
  // An open "Gnosis only" change too: a match built now would bring Celo to
  // the set before it, and go stale the moment it runs (matchStaleReason
  // would then refuse it, after Celo's signers spent their approvals). Match
  // once it is done, withdrawn or rejected.
  if (await gnosisOnlyChangeOpen(a.fund.id, primary.id)) {
    throw new SafeError("owner_change_open", "A signer change on Gnosis only is still open");
  }

  const celoAddress = getAddress(celo.address);
  const [gnosisState, celoState] = await Promise.all([
    readSafeState({ chainId: primary.chainId, safeAddress: getAddress(primary.address) }),
    readSafeState({ chainId: celo.chainId, safeAddress: celoAddress }),
  ]);
  if (!gnosisState.deployed || !celoState.deployed) throw new SafeError("invalid_state", "Safe is not deployed");
  const from = ownerSetOf(celoState); // getOwners() order: the calldata needs it
  const to = ownerSetOf(gnosisState);
  if (sameOwnerSet(from, to)) throw new SafeError("invalid_state", "The signers are already the same on both chains");
  const added = to.owners.filter((o) => !from.owners.some((x) => sameAddress(x, o)));
  const removed = from.owners.filter((o) => !to.owners.some((x) => sameAddress(x, o)));

  // Missing signer contracts first: a passkey owner gets its signer contract
  // on Celo now (same address, derived from the key). An external owner that
  // is a contract on Gnosis with no code on Celo could not sign there; it may
  // be listed only while the others still reach the threshold.
  let missing = 0;
  for (const owner of added) {
    const row = primary.owners.find((o) => sameAddress(o.address, owner));
    const key = row?.kind === "PASSKEY" && row.passkeyId ? await findPasskeySignerById(a.fund.id, row.passkeyId) : null;
    if (key) {
      const deployed = await ensurePasskeySignerDeployed(key, CELO_CHAIN_ID);
      if (!sameAddress(deployed.address, owner)) {
        throw new SafeError("signer_mismatch", "The signing key's address differs between chains");
      }
    } else if (row?.kind !== "MEMBER") {
      const [onGnosis, onCelo] = await Promise.all([
        accountCode(primary.chainId, owner),
        accountCode(CELO_CHAIN_ID, owner),
      ]);
      if (onGnosis === "contract" && onCelo === "none") missing++;
    }
  }
  if (to.owners.length - missing < to.threshold) {
    throw new SafeError("owner_refused", "Owners without a contract on Celo would leave the Celo Safe below its threshold");
  }

  const calls = ownerTransitionCalls({ safe: celoAddress, from, to });
  const labelOf = (addr: Address) => ownerLabel(primary, addr) ?? ownerLabel(celo, addr);
  const summary: SafeTxSummary = {
    kind: "MATCH_OWNERS",
    added: added.map((address) => ({ address, label: labelOf(address) })),
    removed: removed.map((address) => ({ address, label: labelOf(address) })),
    threshold: to.threshold,
    previousThreshold: from.threshold,
    // Not the activation: the MATCH_OWNERS rule (verify/check.ts) allows any
    // nonce only with this mark; the activation stays at nonce 0.
    purpose: "match",
  };
  return propose({
    fundId: a.fund.id,
    safe: celo,
    userId: a.userId,
    kind: "MATCH_OWNERS",
    call: batchCall(CELO_CHAIN_ID, calls),
    summary,
  });
}

/**
 * Why a "match Celo to Gnosis" no longer does what it says, or null when it
 * still does: its net effect (the summary, which the check ties to the
 * calldata) applied to Celo's signers now must give exactly Gnosis's signers
 * and threshold now. Only for a match on an active Celo row (the activation's
 * own update lives on an activating row and is checked by activation.ts).
 * Throws when a chain read fails.
 */
async function matchStaleReason(
  fundId: string,
  safe: { chainId: number; address: string; primarySafeId: string | null },
  row: { kind: string; summary: unknown },
): Promise<string | null> {
  if (row.kind !== "MATCH_OWNERS" || !safe.primarySafeId) return null;
  const primary = await prisma.fundSafe.findFirst({
    where: { id: safe.primarySafeId, fundId },
    select: { chainId: true, address: true },
  });
  if (!primary) return "the Gnosis Safe is gone";
  const [gnosisState, celoState] = await Promise.all([
    readSafeState({ chainId: primary.chainId, safeAddress: getAddress(primary.address) }),
    readSafeState({ chainId: safe.chainId, safeAddress: getAddress(safe.address) }),
  ]);
  const s = row.summary as { added?: { address: string }[]; removed?: { address: string }[]; threshold?: number };
  const added = (s.added ?? []).map((e) => getAddress(e.address));
  const removed = (s.removed ?? []).map((e) => getAddress(e.address));
  const onCelo = (addr: string) => celoState.owners.some((o) => sameAddress(o, addr));
  if (removed.some((r) => !onCelo(r)) || added.some((x) => onCelo(x))) return "Celo's signers changed since";
  const after: OwnerSet = {
    owners: [...celoState.owners.filter((o) => !removed.some((r) => sameAddress(r, o))), ...added].map((o) =>
      getAddress(o),
    ),
    threshold: Number(s.threshold),
  };
  return sameOwnerSet(after, ownerSetOf(gnosisState)) ? null : "Gnosis's signers changed since";
}

/** Refuse to sign a stale match (the row is marked so the card says why). */
export async function requireMatchCurrent(
  fundId: string,
  tx: { id: string; kind: string; summary: unknown; safe: { chainId: number; address: string; primarySafeId: string | null } },
): Promise<void> {
  const reason = await matchStaleReason(fundId, tx.safe, tx);
  if (!reason) return;
  await prisma.fundSafeTransaction.updateMany({
    where: { id: tx.id, safe: { fundId }, status: "PENDING" },
    data: { errorMessage: `${MATCH_STALE_ERROR_PREFIX} ${reason}` },
  });
  throw new SafeError("match_stale", `This match no longer brings Celo to Gnosis's signers (${reason})`);
}

/**
 * Why an owner change may not be signed or executed alone (pair-scope.ts
 * isLoneOwnerChange, the rule the card applies too): not part of a pair, on
 * a Safe whose account is now active on both chains, and not marked
 * gnosis_only on the Gnosis row. Null when it may go ahead. One database
 * count, no chain read.
 */
async function loneOwnerChangeReason(
  fundId: string,
  safe: { id: string; primarySafeId: string | null },
  row: { kind: FundSafeTxKind; pairId?: string | null; summary?: unknown },
): Promise<string | null> {
  const lone = (accountOnBothChains: boolean) =>
    isLoneOwnerChange({
      kind: row.kind,
      pairId: row.pairId,
      summary: row.summary,
      onGnosisRow: safe.primarySafeId === null,
      accountOnBothChains,
    });
  if (!lone(true)) return null;
  const other = await prisma.fundSafe.count({
    where: safe.primarySafeId
      ? { id: safe.primarySafeId, fundId, status: "ACTIVE" }
      : { primarySafeId: safe.id, fundId, chainId: CELO_CHAIN_ID, status: "ACTIVE" },
  });
  return lone(other > 0) ? "proposed for Gnosis only before the account was active on Celo" : null;
}

/**
 * Refuse to sign (or prepare the signing of) a lone change; the row is
 * marked `change_one_chain:` so the card offers only Withdraw / Reject.
 */
export async function requireNotLoneOwnerChange(
  fundId: string,
  tx: {
    id: string;
    kind: FundSafeTxKind;
    pairId?: string | null;
    summary?: unknown;
    safe: { id: string; primarySafeId: string | null };
  },
): Promise<void> {
  const reason = await loneOwnerChangeReason(fundId, tx.safe, tx);
  if (!reason) return;
  await prisma.fundSafeTransaction.updateMany({
    where: { id: tx.id, safe: { fundId }, status: "PENDING" },
    data: { errorMessage: `${LONE_CHANGE_ERROR_PREFIX} ${reason}` },
  });
  throw new SafeError("change_one_chain", `This signer change is on one chain only (${reason})`);
}

// ---------------------------------------------------------------------------
// Signing + execution
// ---------------------------------------------------------------------------

type SignableTx = NonNullable<Awaited<ReturnType<typeof loadSignableTx>>>;

async function loadSignableTx(fundId: string, transactionId: string) {
  const tx = await prisma.fundSafeTransaction.findFirst({
    where: { id: transactionId, safe: { fundId } },
    include: {
      signatures: { select: { ownerAddress: true } },
      safe: { include: ownerInclude },
    },
  });
  if (!tx) throw new SafeError("not_found", "Transaction not found");
  if (tx.status !== "PENDING") throw new SafeError("invalid_state", "Transaction is not pending");
  if (tx.safe.status !== "ACTIVE" || tx.safe.archivedAt) {
    throw new SafeError("invalid_state", "Safe is not active");
  }
  requireSafeAddressNotDiffering(tx.safe);
  return tx;
}

// The SafeTx of a stored row, checked against the operation rule and against
// its proposal (hash, kind, summary: services/safe/verify), so a row altered
// underneath us is never signed. Throws tx_mismatch; a context that cannot
// be loaded throws too (no signature without a check).
async function checkedSafeTx(fundId: string, tx: SignableTx) {
  const safeAddress = getAddress(tx.safe.address);
  const safeTx = safeTxFromRow(tx);
  assertAllowedOperation(tx.safe.chainId, safeTx);
  const ctx = await contextFor(fundId, tx.safe.chainId, tx.kind, tx.conversionId);
  const check = checkFields(tx.safe.chainId, safeAddress, tx, ctx);
  if (!check.ok) throw mismatchError(check.reason);
  // A mismatch recorded by an earlier check no longer holds.
  if (tx.errorMessage?.startsWith(MISMATCH_ERROR_PREFIX)) await clearStoredMismatch(fundId, tx.id);
  return { safeAddress, safeTx };
}

/**
 * Drop a recorded `tx_mismatch:` once a later check of the same row passes
 * (e.g. a token that was missing from the context is back). Only that prefix
 * is cleared, and only on a PENDING row. Never throws.
 */
export async function clearStoredMismatch(fundId: string, transactionId: string): Promise<void> {
  try {
    await prisma.fundSafeTransaction.updateMany({
      where: {
        id: transactionId,
        safe: { fundId },
        status: "PENDING",
        errorMessage: { startsWith: MISMATCH_ERROR_PREFIX },
      },
      data: { errorMessage: null },
    });
  } catch (err) {
    console.warn("[safe] could not clear a recorded mismatch", transactionId, errorMessageOf(err));
  }
}

/**
 * Sign with the acting user's LEGACY server-held key (MEMBER owner). A
 * passkey owner is refused here: their signature is a browser ceremony
 * (`signTransactionWithPasskey`).
 */
export async function signTransaction(a: {
  fundId: string;
  transactionId: string;
  userId: string;
}): Promise<{ executed: boolean; txHash: Hex | null }> {
  const tx = await loadSignableTx(a.fundId, a.transactionId);
  const acting = await requireActingOwner(a.fundId, a.userId, tx.safe.owners);
  if (acting.kind !== "MEMBER") {
    throw new SafeError("invalid_state", "This owner signs with a passkey");
  }
  if (tx.signatures.some((s) => sameAddress(s.ownerAddress, acting.address))) {
    throw new SafeError("already_signed", "Already signed");
  }
  const { safeAddress, safeTx } = await checkedSafeTx(a.fundId, tx);
  await requireMatchCurrent(a.fundId, tx);
  await requireNotLoneOwnerChange(a.fundId, tx);
  const signature = await signSafeTxWithSigner(acting.signer, {
    chainId: tx.safe.chainId,
    safeAddress,
    tx: safeTx,
  });
  return storeSignatureAndExecute({
    fundId: a.fundId,
    tx,
    safeTx,
    owner: acting.address,
    signature,
    row: { source: "LACAISSE", signerId: acting.signer.id, userId: a.userId },
  });
}

/**
 * Sign as a PASSKEY owner with the signer contract's signature bytes
 * (`dynamicPart`: the module's abi-encoded WebAuthn signature, already
 * checked against the member's credential by the caller — the credential of
 * the key passkeyForSafe names). The key is the caller's key this Safe lists
 * (passkeyForSafe: the active one, else a replaced one that still owns the
 * Safe), re-validated against its derived address. Refused unless the
 * transaction is PENDING on an active Safe and passes its check
 * (tx_mismatch); the contract itself is asked whether it accepts the
 * signature — the same EIP-1271 call the Safe makes — before it is stored.
 */
export async function signTransactionWithPasskey(a: {
  fundId: string;
  transactionId: string;
  userId: string;
  dynamicPart: Hex;
}): Promise<{ executed: boolean; txHash: Hex | null; ownerAddress: Address }> {
  const tx = await loadSignableTx(a.fundId, a.transactionId);
  const key = await passkeyForSafe({ fundId: a.fundId, safeId: tx.safeId, userId: a.userId });
  if (!key) {
    const acting = await requireActingOwner(a.fundId, a.userId, tx.safe.owners);
    if (acting.kind === "MEMBER") {
      throw new SafeError("invalid_state", "This owner signs with a server-held key");
    }
    throw new SafeError("not_owner", "You are not an owner of this Safe");
  }
  const mismatch = passkeySignerRowMismatch(key, tx.safe.chainId);
  if (mismatch) {
    throw new SafeError("signer_mismatch", `Signing key ${key.id} failed validation (${mismatch})`);
  }
  const owner = getAddress(key.address);
  if (tx.signatures.some((s) => sameAddress(s.ownerAddress, owner))) {
    throw new SafeError("already_signed", "Already signed");
  }
  const { safeTx } = await checkedSafeTx(a.fundId, tx);
  await requireMatchCurrent(a.fundId, tx);
  await requireNotLoneOwnerChange(a.fundId, tx);
  const accepted = await verifyContractSignature({
    chainId: tx.safe.chainId,
    owner,
    hash: tx.safeTxHash as Hex,
    signature: a.dynamicPart,
  });
  if (!accepted) {
    throw new SafeError("invalid_signature", "The signer contract rejected the passkey signature");
  }
  const res = await storeSignatureAndExecute({
    fundId: a.fundId,
    tx,
    safeTx,
    owner,
    signature: contractSignature(owner, a.dynamicPart),
    row: { source: "PASSKEY", passkeyId: key.id, userId: a.userId },
  });
  return { ...res, ownerAddress: owner };
}

// Store a signature, mirror it to the Transaction Service (the proposal
// itself when this is its first signature), then try to execute.
async function storeSignatureAndExecute(a: {
  fundId: string;
  tx: SignableTx;
  safeTx: ReturnType<typeof safeTxFromRow>;
  owner: Address;
  signature: Hex;
  row:
    | { source: "LACAISSE"; signerId: string; userId: string }
    | { source: "PASSKEY"; passkeyId: string; userId: string };
}): Promise<{ executed: boolean; txHash: Hex | null }> {
  const { tx } = a;
  try {
    await prisma.fundSafeSignature.create({
      data: {
        transactionId: tx.id,
        ownerAddress: a.owner,
        signature: a.signature,
        ...a.row,
      },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new SafeError("already_signed", "Already signed", { cause: e });
    throw e;
  }
  notifySafe({
    fundId: a.fundId,
    safeId: tx.safeId,
    actorUserId: a.row.userId,
    event: "signed",
    transactionId: tx.id,
  });

  const mirror = shouldMirror(tx.safe.chainId, tx.safe.owners);
  if (mirror) {
    try {
      if (tx.signatures.length === 0) {
        await proposeTransaction({
          chainId: tx.safe.chainId,
          safeAddress: getAddress(tx.safe.address),
          tx: a.safeTx,
          safeTxHash: tx.safeTxHash as Hex,
          sender: a.owner,
          signature: a.signature,
          origin: "La Caisse",
        });
      } else {
        await confirmTransaction({
          chainId: tx.safe.chainId,
          safeTxHash: tx.safeTxHash as Hex,
          signature: a.signature,
        });
      }
      await clearMirrorFailure(a.fundId, tx.id);
    } catch (e) {
      await noteMirrorFailure(a.fundId, tx.id, e);
    }
  }

  const exec = await tryExecute({ fundId: a.fundId, transactionId: tx.id });
  return { executed: exec.executed, txHash: exec.txHash };
}

/**
 * The stored row checked against its proposal (services/safe/verify), for
 * sync before it mirrors or imports anything. Throws when the context cannot
 * be loaded (the caller decides later).
 */
export async function checkStoredTransaction(
  fundId: string,
  safe: { chainId: number; address: string },
  row: CheckedFields & { conversionId: string | null },
): Promise<TxCheck> {
  const ctx = await contextFor(fundId, safe.chainId, row.kind, row.conversionId);
  return checkFields(safe.chainId, getAddress(safe.address), row, ctx);
}

export const MIRROR_ERROR_PREFIX = "tx_service:";

/** Keep a Transaction Service failure on the (still PENDING) row. Never throws. */
export async function noteMirrorFailure(fundId: string, transactionId: string, e: unknown): Promise<void> {
  const message = `${MIRROR_ERROR_PREFIX} ${errorMessageOf(e).replace(/^tx_service: /, "")}`.slice(0, 400);
  console.warn("[safe] tx-service mirror failed", transactionId, message);
  try {
    await prisma.fundSafeTransaction.updateMany({
      where: { id: transactionId, safe: { fundId }, status: "PENDING" },
      data: { errorMessage: message },
    });
  } catch (err) {
    console.warn("[safe] could not record mirror failure", transactionId, errorMessageOf(err));
  }
}

/** Drop a recorded mirror failure once the service has the transaction. */
export async function clearMirrorFailure(fundId: string, transactionId: string): Promise<void> {
  try {
    await prisma.fundSafeTransaction.updateMany({
      where: { id: transactionId, safe: { fundId }, errorMessage: { startsWith: MIRROR_ERROR_PREFIX } },
      data: { errorMessage: null },
    });
  } catch (err) {
    console.warn("[safe] could not clear mirror failure", transactionId, errorMessageOf(err));
  }
}

// Gas × 1.2 (as the relayer sends it) × price × 1.5, a margin for a rising gas price.
const GAS_BUFFER_NUM = BigInt(12);
const GAS_BUFFER_DEN = BigInt(10);
const COST_MARGIN_NUM = BigInt(3);
const COST_MARGIN_DEN = BigInt(2);

/**
 * On Celo, the relayer must hold gas × price × 1.5 for this execTransaction,
 * else relayer_no_gas and nothing is sent (the row stays PENDING with its
 * signatures; "Try again" works once the relayer is funded). An estimate
 * that fails is left to execSafeTransaction, which simulates first and
 * reports the revert. Gnosis: no check, as before.
 */
async function requireRelayerGas(chainId: number, safeAddress: Address, tx: SafeTx, signatures: Hex): Promise<void> {
  if (chainId !== CELO_CHAIN_ID) return;
  const from = relayerAddress();
  if (!from) return;
  const client = publicClientFor(chainId);
  let estimate: bigint;
  let gasPrice: bigint;
  let balance: bigint;
  try {
    [estimate, gasPrice, balance] = await Promise.all([
      client.estimateContractGas({
        address: safeAddress,
        abi: SAFE_ABI,
        functionName: "execTransaction",
        args: [
          tx.to,
          tx.value,
          tx.data,
          tx.operation,
          tx.safeTxGas,
          tx.baseGas,
          tx.gasPrice,
          tx.gasToken,
          tx.refundReceiver,
          signatures,
        ],
        account: from,
      }),
      client.getGasPrice(),
      client.getBalance({ address: from }),
    ]);
  } catch (e) {
    console.warn("[safe] relayer gas check skipped", errorMessageOf(e));
    return;
  }
  const gas = (estimate * GAS_BUFFER_NUM) / GAS_BUFFER_DEN;
  const cost = (gas * gasPrice * COST_MARGIN_NUM) / COST_MARGIN_DEN;
  if (balance < cost) {
    throw new SafeError("relayer_no_gas", `Relayer holds ${balance} wei, needs ${cost}`);
  }
}

// Execute when the threshold is met. Returns a reason (not an error) for the
// "not yet" outcomes. After the guarded EXECUTING claim the row is read again
// and everything that decides the send is checked on that copy: the Safe's
// wiring read live (readSafeConfig), the row against its proposal
// (checkSafeTx), its signatures against the chain's owners — and exactly
// those fields are sent. A failed check hands the row back to PENDING with
// the reason (`mismatch`, `config`); a check that could not run (RPC) hands
// it back too (`unavailable`) and the next sync tries again. When the relayer
// tx fails the row is marked FAILED (signatures kept, retryable) and the
// SafeError is rethrown so the caller can surface it. After a success it
// refreshes owners/threshold (owner changes) and tries the next nonce;
// `fromSync` skips both because syncSafe does them itself (owners refreshed
// at the end, transactions walked in nonce order).
export async function tryExecute(a: {
  fundId: string;
  transactionId: string;
  fromSync?: boolean;
}): Promise<{ executed: boolean; txHash: Hex | null; reason: TryExecuteReason | null }> {
  const tx = await prisma.fundSafeTransaction.findFirst({
    where: { id: a.transactionId, safe: { fundId: a.fundId } },
    include: {
      signatures: true,
      safe: { include: { owners: { where: { removedAt: null } } } },
    },
  });
  if (!tx) throw new SafeError("not_found", "Transaction not found");
  if (tx.status !== "PENDING") return { executed: false, txHash: null, reason: "not_pending" };

  const { safe } = tx;
  // Never execute a DelegateCall to anything but MultiSendCallOnly, whatever
  // signatures the row has gathered (sync imports Safe{Wallet} confirmations).
  assertAllowedOperation(safe.chainId, tx);
  const safeAddress = getAddress(safe.address);
  // Readiness comes from the chain, not the owner / threshold cache: a
  // threshold or owner changed in Safe{Wallet} must not stall or revert us.
  const state = await readSafeState({ chainId: safe.chainId, safeAddress });
  const owners = new Set(
    (state.deployed ? state.owners : safe.owners.map((o) => o.address)).map(lc),
  );
  const threshold = state.deployed ? state.threshold : safe.threshold;
  const validOf = (sigs: typeof tx.signatures) => sigs.filter((s) => owners.has(lc(s.ownerAddress)));
  if (threshold < 1 || validOf(tx.signatures).length < threshold) {
    return { executed: false, txHash: null, reason: "threshold" };
  }
  if (!isRelayerConfigured()) {
    return { executed: false, txHash: null, reason: "relayer_not_configured" };
  }
  if (state.nonce !== tx.nonce) return { executed: false, txHash: null, reason: "nonce" };
  // A Safe whose configuration drifted from canonical 1.4.1 (a module, a
  // guard, another singleton — review S6) is shown, never driven: the
  // relayer stops executing until sync sees it clean again.
  if (safe.configWarning) return { executed: false, txHash: null, reason: "config" };
  // A Safe whose address differs from its seal or setup is never driven.
  if (safeAddressProof(safe) === "differs") return { executed: false, txHash: null, reason: "config" };

  const claim = await prisma.fundSafeTransaction.updateMany({
    where: { id: tx.id, safe: { fundId: a.fundId }, status: "PENDING" },
    data: { status: "EXECUTING", errorMessage: null },
  });
  if (claim.count === 0) return { executed: false, txHash: null, reason: "not_pending" };

  const release = async (errorMessage: string | null) => {
    await prisma.fundSafeTransaction.updateMany({
      where: { id: tx.id, safe: { fundId: a.fundId }, status: "EXECUTING" },
      data: { status: "PENDING", errorMessage: errorMessage?.slice(0, 400) ?? null },
    });
  };

  // The row as it is now, under our claim: what gets checked is what gets sent.
  const row = await prisma.fundSafeTransaction.findFirst({
    where: { id: tx.id, safe: { fundId: a.fundId } },
    include: { signatures: true },
  });
  if (!row || row.status !== "EXECUTING") return { executed: false, txHash: null, reason: "not_pending" };

  let ctx: TxContext;
  let check: TxCheck;
  try {
    assertAllowedOperation(safe.chainId, row);
  } catch (e) {
    await release(`${MISMATCH_ERROR_PREFIX} operation`);
    throw e;
  }
  try {
    const drift = describeSafeConfigDrift(safe.chainId, await readSafeConfig({ chainId: safe.chainId, safeAddress }));
    if (drift) {
      await prisma.fundSafe.updateMany({ where: { id: safe.id, fundId: a.fundId }, data: { configWarning: drift } });
      notifySafe({ fundId: a.fundId, safeId: safe.id, event: "config_drift", warning: drift });
      await release(null);
      return { executed: false, txHash: null, reason: "config" };
    }
    ctx = await contextFor(a.fundId, safe.chainId, row.kind, row.conversionId);
    check = checkFields(safe.chainId, safeAddress, row, ctx);
  } catch (e) {
    console.warn("[safe] pre-send checks unavailable", tx.id, errorMessageOf(e));
    await release(`${UNAVAILABLE_ERROR_PREFIX} ${errorMessageOf(e)}`);
    return { executed: false, txHash: null, reason: "unavailable" };
  }
  if (!check.ok) {
    console.warn("[safe] transaction does not match its proposal, not executed", tx.id, check.reason);
    await release(`${MISMATCH_ERROR_PREFIX} ${check.reason}`);
    return { executed: false, txHash: null, reason: "mismatch" };
  }
  // A match is executed only while it still brings Celo to Gnosis's signers;
  // a lone owner change never once the account is active on both chains.
  let stale: string | null;
  let lone: string | null;
  try {
    lone = await loneOwnerChangeReason(a.fundId, safe, row);
    stale = await matchStaleReason(a.fundId, safe, row);
  } catch (e) {
    await release(`${UNAVAILABLE_ERROR_PREFIX} ${errorMessageOf(e)}`);
    return { executed: false, txHash: null, reason: "unavailable" };
  }
  if (lone) {
    console.warn("[safe] one-chain signer change on a two-chain account, not executed", tx.id);
    await release(`${LONE_CHANGE_ERROR_PREFIX} ${lone}`);
    return { executed: false, txHash: null, reason: "pair_required" };
  }
  if (stale) {
    console.warn("[safe] stale match, not executed", tx.id, stale);
    await release(`${MATCH_STALE_ERROR_PREFIX} ${stale}`);
    return { executed: false, txHash: null, reason: "stale" };
  }
  const valid = validOf(row.signatures);
  if (valid.length < threshold) {
    await release(null);
    return { executed: false, txHash: null, reason: "threshold" };
  }

  // Exactly `threshold` signatures, in ascending owner order (packSignatures
  // sorts; we pick the first `threshold` of that same order).
  const chosen = [...valid]
    .sort((x, y) => (lc(x.ownerAddress) < lc(y.ownerAddress) ? -1 : 1))
    .slice(0, threshold);

  const signatures = packSignatures(
    chosen.map((s) => ({ owner: getAddress(s.ownerAddress), signature: s.signature as Hex })),
  );
  // Celo: the relayer must hold enough CELO for this execution (the same
  // rule and answer as the activation). Gnosis keeps its behaviour.
  try {
    await requireRelayerGas(safe.chainId, safeAddress, safeTxFromRow(row), signatures);
  } catch (e) {
    await release(errorMessageOf(e));
    throw e;
  }

  let txHash: Hex;
  try {
    ({ txHash } = await execSafeTransaction({
      chainId: safe.chainId,
      safeAddress,
      tx: safeTxFromRow(row),
      signatures,
      // Persist the broadcast hash before the receipt wait (review S15): a
      // timeout or crash then still leaves the hash on the EXECUTING row.
      onBroadcast: async (sent) => {
        await prisma.fundSafeTransaction.updateMany({
          where: { id: tx.id, safe: { fundId: a.fundId }, status: "EXECUTING" },
          data: { txHash: sent },
        });
      },
    }));
  } catch (e) {
    console.error("[safe] execution failed", tx.id, errorMessageOf(e));
    const sent = errorTxHash(e);
    // Nothing reached the chain (relayer nonce race, RPC hiccup, estimate
    // failure): the proposal is still perfectly executable, so hand it back
    // to PENDING for the next attempt instead of parking it as FAILED.
    const transient = !sent && isSafeError(e) && e.code === "relayer_failed";
    await prisma.fundSafeTransaction.updateMany({
      where: { id: tx.id, safe: { fundId: a.fundId }, status: "EXECUTING" },
      data: transient
        ? { status: "PENDING", errorMessage: errorMessageOf(e) }
        : { status: "FAILED", errorMessage: errorMessageOf(e), txHash: sent ?? null },
    });
    throw e;
  }

  // The tx is on chain: bookkeeping failures are logged, never turned into
  // FAILED (sync re-detects the execution through the tx-service).
  try {
    await recordExecuted({
      fundId: a.fundId,
      transactionId: tx.id,
      txHash,
      executedBy: "relayer",
      executedAt: new Date(),
    });
  } catch (e) {
    console.error("[safe] executed but bookkeeping failed", tx.id, txHash, errorMessageOf(e));
  }

  if (a.fromSync) return { executed: true, txHash, reason: null };

  if (OWNER_CHANGE_KINDS.includes(tx.kind)) {
    try {
      await syncSafe({ fundId: a.fundId, safeId: safe.id, force: true, source: "app" });
    } catch (e) {
      console.warn("[safe] post-execution sync failed", safe.id, errorMessageOf(e));
    }
  }

  // The next nonce may have been waiting on this one.
  const next = await prisma.fundSafeTransaction.findFirst({
    where: { safeId: safe.id, safe: { fundId: a.fundId }, status: "PENDING", nonce: tx.nonce + 1 },
    select: { id: true },
  });
  if (next) {
    try {
      await tryExecute({ fundId: a.fundId, transactionId: next.id });
    } catch (e) {
      console.warn("[safe] follow-up execution failed", next.id, errorMessageOf(e));
    }
  }

  return { executed: true, txHash, reason: null };
}

/**
 * Hand a FAILED transaction back for another attempt. Its signatures are
 * kept and its nonce stays reserved (nextNonce); rejecting it stays possible.
 * When `userId` is given it must be an owner of the Safe (passkey, a replaced
 * passkey the Safe still lists, or a legacy server key); the actions pass it.
 * The attempt runs every pre-send check again (tryExecute).
 */
export async function retryExecution(a: {
  fundId: string;
  transactionId: string;
  userId?: string;
}): Promise<{ executed: boolean; txHash: Hex | null }> {
  const tx = await prisma.fundSafeTransaction.findFirst({
    where: { id: a.transactionId, safe: { fundId: a.fundId } },
    include: { safe: { include: ownerInclude } },
  });
  if (!tx) throw new SafeError("not_found", "Transaction not found");
  if (a.userId) await requireActingOwner(a.fundId, a.userId, tx.safe.owners);
  // A Celo row the relayer could not pay for stays PENDING with its
  // signatures (requireRelayerGas): once funded, it is tried again here too.
  const noGas = tx.status === "PENDING" && (tx.errorMessage ?? "").startsWith("relayer_no_gas:");
  if (tx.status !== "FAILED" && !noGas) throw new SafeError("invalid_state", "Transaction has not failed");
  const safeAddress = getAddress(tx.safe.address);
  const state = await readSafeState({ chainId: tx.safe.chainId, safeAddress });
  if (state.nonce > tx.nonce) {
    // The nonce moved on. Maybe by this very transaction (a mined relayer tx
    // whose receipt or bookkeeping was lost): the Safe's own execution event
    // settles it without the Transaction Service.
    const seen = await findSafeExecution({
      chainId: tx.safe.chainId,
      safeAddress,
      safeTxHash: tx.safeTxHash as Hex,
    });
    if (seen?.success) {
      await recordExecuted({
        fundId: a.fundId,
        transactionId: tx.id,
        txHash: seen.txHash,
        executedBy: tx.txHash && sameAddress(tx.txHash, seen.txHash) ? "relayer" : "external",
        executedAt: new Date(),
      });
      return { executed: true, txHash: seen.txHash };
    }
    throw new SafeError("nonce", "Nonce already used on chain");
  }

  // The previous attempt's hash is kept (review S15): if that tx is still
  // in the mempool and mines after all, sync matches it; a new broadcast
  // overwrites it.
  if (!noGas) {
    const reset = await prisma.fundSafeTransaction.updateMany({
      where: { id: tx.id, safe: { fundId: a.fundId }, status: "FAILED" },
      data: { status: "PENDING", errorMessage: null },
    });
    if (reset.count === 0) throw new SafeError("invalid_state", "Transaction has not failed");
  }

  const exec = await tryExecute({ fundId: a.fundId, transactionId: tx.id });
  return { executed: exec.executed, txHash: exec.txHash };
}

// ---------------------------------------------------------------------------
// Execution bookkeeping (shared with sync.ts)
// ---------------------------------------------------------------------------

// Mark a transaction EXECUTED (by our relayer or seen executed externally),
// supersede the other open transactions at the same nonce, and for a
// fund-token TOKEN_TRANSFER record the TokenOperation + annotation (xDAI /
// EURe: the annotation only); a CONVERSION step gets the annotation and
// moves its conversion on. Idempotent: a row that is already EXECUTED is
// left alone.
export async function recordExecuted(a: {
  fundId: string;
  transactionId: string;
  txHash: Hex | null;
  executedBy: "relayer" | "external";
  executedAt: Date;
}): Promise<{ recorded: boolean }> {
  const tx = await prisma.fundSafeTransaction.findFirst({
    where: { id: a.transactionId, safe: { fundId: a.fundId } },
    select: {
      id: true,
      safeId: true,
      nonce: true,
      kind: true,
      summary: true,
      note: true,
      proposedById: true,
      tokenOperationId: true,
      conversionId: true,
    },
  });
  if (!tx) throw new SafeError("not_found", "Transaction not found");

  const res = await prisma.fundSafeTransaction.updateMany({
    where: {
      id: tx.id,
      safe: { fundId: a.fundId },
      status: { in: ["PENDING", "EXECUTING", "FAILED", "SUPERSEDED"] },
    },
    data: {
      status: "EXECUTED",
      txHash: a.txHash,
      executedAt: a.executedAt,
      executedBy: a.executedBy,
      errorMessage: null,
    },
  });
  if (res.count === 0) return { recorded: false };
  notifySafe({ fundId: a.fundId, safeId: tx.safeId, event: "executed", transactionId: tx.id });

  await prisma.fundSafeTransaction.updateMany({
    where: {
      safeId: tx.safeId,
      safe: { fundId: a.fundId },
      nonce: tx.nonce,
      id: { not: tx.id },
      status: { in: ["PENDING", "FAILED"] },
    },
    data: { status: "SUPERSEDED" },
  });

  const summary = tx.summary as SafeTxSummary | null;
  if (tx.kind === "CONVERSION" && tx.conversionId) {
    // The batch's token movements show in the Safe's history with the same
    // trigger column as a transfer. Never throws.
    if (a.txHash) {
      await annotateTransaction({
        fundId: a.fundId,
        txHash: a.txHash,
        kind: ANNOTATION_KINDS.safeConversion,
        note: tx.note,
        trigger: ANNOTATION_TRIGGERS.safeConversion,
        triggeredByUserId: tx.proposedById,
      });
    }
    // The conversion moves on (an order is out → FILLING, a next step →
    // READY, or DONE). Best effort: the conversions cron repairs a miss.
    try {
      await onConversionTxExecuted({ fundId: a.fundId, conversionId: tx.conversionId, txHash: a.txHash });
    } catch (e) {
      console.error("[safe] conversion advance failed", tx.conversionId, errorMessageOf(e));
    }
    return { recorded: true };
  }
  if (tx.kind === "TOKEN_TRANSFER" && summary?.kind === "TOKEN_TRANSFER") {
    // TokenOperation is the fund-token ledger: xDAI / EURe / custom-token
    // transfers out of a Safe only get the annotation. A summary without `token` predates
    // multi-token transfers and moved the fund token.
    const fundToken = (summary.token ?? "fund") === "fund";
    if (fundToken && tx.tokenOperationId) return { recorded: true };
    if (fundToken) {
      try {
        const op = await prisma.tokenOperation.create({
          data: {
            fundId: a.fundId,
            type: "TRANSFER",
            account: summary.recipient,
            amount: summary.amount,
            status: "CONFIRMED",
            txHash: a.txHash,
            confirmedAt: a.executedAt,
          },
          select: { id: true },
        });
        await prisma.fundSafeTransaction.update({
          where: { id: tx.id },
          data: { tokenOperationId: op.id },
        });
      } catch (e) {
        console.error("[safe] TokenOperation record failed", tx.id, errorMessageOf(e));
      }
    }
    // We hold the mined tx hash (not a userOp hash), so annotate directly
    // rather than via resolveOrEnqueueAnnotation. Never throws.
    if (a.txHash) {
      await annotateTransaction({
        fundId: a.fundId,
        txHash: a.txHash,
        kind: ANNOTATION_KINDS.safeTransfer,
        note: tx.note,
        trigger: ANNOTATION_TRIGGERS.safeTransfer,
        triggeredByUserId: tx.proposedById,
      });
    }
  }
  return { recorded: true };
}

export function isOwnerChangeKind(kind: FundSafeTxKind): boolean {
  return OWNER_CHANGE_KINDS.includes(kind);
}
