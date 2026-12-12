// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import {
  concatHex,
  createPublicClient,
  encodeFunctionData,
  http,
  isAddress,
  toHex,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  arbitrum,
  base,
  gnosis,
  mainnet,
  optimism,
  polygon,
} from "viem/chains";

import { decryptSecret } from "@/services/crypto/secret";
import { checkMinterRole } from "@/services/token/permissions";

// ERC-4337 UserOperation builder + submitter for CitizenPay's Safe-account
// bundler. Used by mint/burn flows to push gasless transactions through
// CP's paymaster.
//
// The Safe smart account is reached via execTransactionFromModule — every
// userop wraps the inner ERC20 call (mint / burnFrom / transfer) inside a
// Safe module call. The minter EOA owns the Safe (counterfactually deployed
// on first userop) and signs the userOpHash with personal_sign (EIP-191).
//
// CP's bundler URL is structured `/v1/{chainId}/rpc/{pm_address}` — the
// paymaster contract address is bound into the URL path (NOT the request
// body) and the chain id is also a path segment. The bundler exposes
// two custom JSON-RPC methods we hit directly:
//   - pm_ooSponsorUserOperation  → returns the userop with gas+fees+paymasterAndData filled
//   - eth_sendUserOperation      → returns the on-chain tx hash (not the userOpHash)
// Smart-account existence is checked via `GET /v1/{chainId}/accounts/{sender}/exists`
// on the same host (no separate node service).
//
// Salt nonce for SafeAccountFactory.createAccount is hard-coded to 0 to
// match services/token/smart-account.ts — one Safe per minter EOA.

// =============================================================================
// Config
// =============================================================================

const SALT_NONCE = BigInt(0);
const SAFE_OP_CALL = 0; // enum Enum.Operation: 0 = Call, 1 = DelegateCall
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

// Bundler-poll cadence for awaiting a userop. `eth_sendUserOperation`
// returns immediately with the userop hash and queues async on-chain
// submission, so we poll `pm_getUserOpTxHash` until the bundler reports
// a terminal state. Gnosis block time is ~5s, so a 1s interval gives a
// reasonable balance between latency and bundler load. The total budget
// covers two block confirmations plus margin.
const USEROP_POLL_INTERVAL_MS = 1_000;
const USEROP_POLL_TIMEOUT_MS = 60_000;

const CHAIN_BY_ID: Record<number, Chain> = {
  1: mainnet,
  10: optimism,
  100: gnosis,
  137: polygon,
  8453: base,
  42161: arbitrum,
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new UserOpError("config", `${name} is not configured`);
  return v;
}

// =============================================================================
// ABIs
// =============================================================================

const ENTRYPOINT_ABI = [
  {
    type: "function",
    name: "getUserOpHash",
    stateMutability: "view",
    inputs: [
      {
        name: "userOp",
        type: "tuple",
        components: [
          { name: "sender", type: "address" },
          { name: "nonce", type: "uint256" },
          { name: "initCode", type: "bytes" },
          { name: "callData", type: "bytes" },
          { name: "callGasLimit", type: "uint256" },
          { name: "verificationGasLimit", type: "uint256" },
          { name: "preVerificationGas", type: "uint256" },
          { name: "maxFeePerGas", type: "uint256" },
          { name: "maxPriorityFeePerGas", type: "uint256" },
          { name: "paymasterAndData", type: "bytes" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    outputs: [{ type: "bytes32" }],
  },
] as const;

const FACTORY_ABI = [
  {
    type: "function",
    name: "createAccount",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_owner", type: "address" },
      { name: "_nonce", type: "uint256" },
    ],
    outputs: [{ type: "address" }],
  },
] as const;

const SAFE_ABI = [
  {
    type: "function",
    name: "execTransactionFromModule",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

const ERC20_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "burnFrom",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "hasRole",
    stateMutability: "view",
    inputs: [
      { name: "role", type: "bytes32" },
      { name: "account", type: "address" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "MINTER_ROLE",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "bytes32" }],
  },
  {
    type: "function",
    name: "BURNER_ROLE",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "bytes32" }],
  },
] as const;

// =============================================================================
// Types
// =============================================================================

export type UserOp = {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymasterAndData: Hex;
  signature: Hex;
};

export type JsonUserOp = {
  sender: Address;
  nonce: Hex;
  initCode: Hex;
  callData: Hex;
  callGasLimit: Hex;
  verificationGasLimit: Hex;
  preVerificationGas: Hex;
  maxFeePerGas: Hex;
  maxPriorityFeePerGas: Hex;
  paymasterAndData: Hex;
  signature: Hex;
};

export type FundMinterContext = {
  id: string;
  tokenAddress: string | null;
  tokenChainId: number;
  tokenMinterPrivateKeyEnc: string | null;
  tokenMinterEoaAddress: string | null;
  tokenMinterSmartAccountAddress: string | null;
  // CP-provided 4337 stack identity. Required for mint/burn — without it
  // we'd be guessing entrypoint/factory/paymaster addresses. Populated by
  // services/citizenpay/sync.ts on every (re)connect.
  citizenPayEntrypointAddress: string | null;
  citizenPayAccountFactoryAddress: string | null;
  citizenPayPaymasterAddress: string | null;
  citizenPayPaymasterType: string | null;
  // When we last verified `hasRole(MINTER_ROLE, smartAccount)` on chain. Null
  // (or absent, for callers that don't load the column) means "never": the
  // mint path then checks the role itself before submitting anything.
  tokenMintEnabledAt?: Date | null;
};

export class UserOpError extends Error {
  // The settlement tx hash, when the failure is a tx that DID land on chain
  // (receipt status 0x0). Callers store it on the FAILED row so the revert
  // can be looked up; absent for everything that never reached a block.
  public readonly txHash?: Hex;

  constructor(
    public readonly code:
      | "config"
      | "fund_not_provisioned"
      | "no_token"
      | "unsupported_chain"
      | "sponsor_failed"
      | "submit_failed"
      | "tx_failed"
      | "missing_role",
    message: string,
    details: { txHash?: Hex } = {},
  ) {
    super(message);
    this.name = "UserOpError";
    if (details.txHash) this.txHash = details.txHash;
  }
}

// -----------------------------------------------------------------------------
// Which side of the bundler hand-off did a failure happen on?
// -----------------------------------------------------------------------------
// An error's `code` can't answer that: `submit_failed` is raised by a sponsor
// HTTP error (nothing sent), by `eth_sendUserOperation` itself (maybe sent) and
// by the post-submit status poll (sent), and the burn path may replace the
// error with a role check's. Callers that must not repeat an on-chain action
// (the payout burn claim) need to know whether a retry could double it, so
// `runUserOp` tags every error raised BEFORE `eth_sendUserOperation` is called
// — config, decrypt, existence check, sponsoring, signing. Anything untagged
// (the submit call, the poll, a thrown non-object) may have reached the
// bundler. The tag is a symbol property: the thrown value, its type and its
// message are unchanged for every existing caller.
const FAILED_BEFORE_SUBMIT = Symbol("userop.failedBeforeSubmit");

function markFailedBeforeSubmit(e: unknown): unknown {
  if (e !== null && typeof e === "object") {
    try {
      Object.defineProperty(e, FAILED_BEFORE_SUBMIT, { value: true });
    } catch {
      // Frozen / exotic error object: leave it untagged, which reads as
      // "may have been submitted" — the safe default.
    }
  }
  return e;
}

// Set on the error when the bundler answered eth_sendUserOperation with a
// JSON-RPC error (it refused the op; nothing was queued). Symbol property,
// error otherwise untouched.
const REJECTED_BY_BUNDLER = Symbol("userop.rejectedByBundler");

function markRejectedByBundler(e: unknown): void {
  if (e !== null && typeof e === "object") {
    try {
      Object.defineProperty(e, REJECTED_BY_BUNDLER, { value: true });
    } catch {
      // Frozen error: treated as "may have been sent", the safe side.
    }
  }
}

/** True when the bundler explicitly refused the userop (nothing queued). */
export function rejectedByBundler(e: unknown): boolean {
  return (
    e !== null &&
    typeof e === "object" &&
    (e as Record<symbol, unknown>)[REJECTED_BY_BUNDLER] === true
  );
}

// The userop hash of an attempt that got as far as `eth_sendUserOperation`,
// carried on its error the same way (symbol property, error otherwise
// untouched).
const ATTEMPTED_USEROP_HASH = Symbol("userop.attemptedHash");

function attachUserOpHash(e: unknown, userOpHash: Hex): unknown {
  if (e !== null && typeof e === "object") {
    try {
      Object.defineProperty(e, ATTEMPTED_USEROP_HASH, { value: userOpHash });
    } catch {
      // Frozen error: the hash is lost, nothing else changes.
    }
  }
  return e;
}

/**
 * The userop hash of the attempt that raised `e`, when it failed at or after
 * `eth_sendUserOperation` — the handle to check that attempt on the bundler
 * (`getUserOpTx`). Null for errors raised before submit or not seen here.
 */
export function attemptedUserOpHash(e: unknown): Hex | null {
  if (e === null || typeof e !== "object") return null;
  const v = (e as Record<symbol, unknown>)[ATTEMPTED_USEROP_HASH];
  return typeof v === "string" ? (v as Hex) : null;
}

/**
 * True only when `e` is certain to have been raised before the userop was
 * handed to the bundler (`eth_sendUserOperation`), i.e. nothing can be on its
 * way on chain. False means "may have been submitted" — including for errors
 * this module never saw.
 */
export function failedBeforeSubmit(e: unknown): boolean {
  return (
    e !== null &&
    typeof e === "object" &&
    (e as Record<symbol, unknown>)[FAILED_BEFORE_SUBMIT] === true
  );
}

// =============================================================================
// JSON serialisation (bundler RPC)
// =============================================================================

// Hex-encode a uint without a leading zero nibble. Matches the ethers
// reference `toBeHex(v).replace("0x0", "0x")`:
//   0   → "0x0"     (single digit — JSON-RPC QUANTITY requires ≥1 digit)
//   1   → "0x1"
//   15  → "0xf"
//   16  → "0x10"
//   256 → "0x100"
// Earlier we returned "0x" for zero; CP's bundler rejects that with a
// 502 because "0x" is valid DATA but invalid QUANTITY per the JSON-RPC
// spec. Six zero-quantity fields per pre-sponsor userop made the upstream
// hang and Cloudflare reported "Application failed to respond".
function toQuantity(v: bigint): Hex {
  if (v === BigInt(0)) return "0x0";
  return ("0x" + v.toString(16)) as Hex;
}

export function userOpToJson(op: UserOp): JsonUserOp {
  return {
    sender: op.sender,
    nonce: toQuantity(op.nonce),
    initCode: op.initCode,
    callData: op.callData,
    callGasLimit: toQuantity(op.callGasLimit),
    verificationGasLimit: toQuantity(op.verificationGasLimit),
    preVerificationGas: toQuantity(op.preVerificationGas),
    maxFeePerGas: toQuantity(op.maxFeePerGas),
    maxPriorityFeePerGas: toQuantity(op.maxPriorityFeePerGas),
    paymasterAndData: op.paymasterAndData,
    signature: op.signature,
  };
}

export function userOpFromJson(json: JsonUserOp): UserOp {
  const q = (h: Hex): bigint => (h === "0x" ? BigInt(0) : BigInt(h));
  return {
    sender: json.sender,
    nonce: q(json.nonce),
    initCode: json.initCode,
    callData: json.callData,
    callGasLimit: q(json.callGasLimit),
    verificationGasLimit: q(json.verificationGasLimit),
    preVerificationGas: q(json.preVerificationGas),
    maxFeePerGas: q(json.maxFeePerGas),
    maxPriorityFeePerGas: q(json.maxPriorityFeePerGas),
    paymasterAndData: json.paymasterAndData,
    signature: json.signature,
  };
}

// =============================================================================
// Calldata builders (Safe variants)
// =============================================================================

/** Wrap any inner call so it executes from the Safe via the module call. */
export function executeSafeCallData(
  to: Address,
  value: bigint,
  data: Hex,
): Hex {
  return encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransactionFromModule",
    args: [to, value, data, SAFE_OP_CALL],
  });
}

export function safeMintCallData(
  token: Address,
  to: Address,
  amount: bigint,
): Hex {
  const inner = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "mint",
    args: [to, amount],
  });
  return executeSafeCallData(token, BigInt(0), inner);
}

export function safeBurnFromCallData(
  token: Address,
  from: Address,
  amount: bigint,
): Hex {
  const inner = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "burnFrom",
    args: [from, amount],
  });
  return executeSafeCallData(token, BigInt(0), inner);
}

export function safeTransferCallData(
  token: Address,
  to: Address,
  amount: bigint,
): Hex {
  const inner = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "transfer",
    args: [to, amount],
  });
  return executeSafeCallData(token, BigInt(0), inner);
}

// =============================================================================
// initCode (lazy SA deployment)
// =============================================================================

function initCodeFor(
  factory: Address,
  owner: Address,
  saltNonce: bigint = SALT_NONCE,
): Hex {
  const createCall = encodeFunctionData({
    abi: FACTORY_ABI,
    functionName: "createAccount",
    args: [owner, saltNonce],
  });
  return concatHex([factory, createCall]);
}

async function senderAccountExists(
  client: PublicClient,
  chainId: number,
  sender: Address,
): Promise<boolean> {
  // Primary: bundler's `/v1/{chainId}/accounts/{sender}/exists` — 200 OK
  // means deployed, 404 means not yet. Falls back to `eth_getCode` if the
  // bundler is unreachable / misconfigured, so existence detection still
  // works in tests where only the chain RPC is wired.
  const bundlerRoot = process.env.CITIZENPAY_BUNDLER_URL;
  if (bundlerRoot) {
    try {
      const res = await fetch(
        `${bundlerRoot.replace(/\/$/, "")}/v1/${chainId}/accounts/${sender}/exists`,
        { signal: AbortSignal.timeout(5_000) },
      );
      if (res.status === 200) return true;
      if (res.status === 404) return false;
    } catch {
      // Fall through to on-chain check.
    }
  }
  const code = await client.getCode({ address: sender });
  return code != null && code !== "0x";
}

// =============================================================================
// RPC clients
// =============================================================================

function publicClientFor(chainId: number): PublicClient {
  const chain = CHAIN_BY_ID[chainId];
  if (!chain) {
    throw new UserOpError(
      "unsupported_chain",
      `No chain config for chainId ${chainId}`,
    );
  }
  // The bundler URL is itself a full JSON-RPC node (it already answers
  // eth_getTransactionReceipt / eth_call here). Use its chain-scoped read
  // endpoint for the plain chain reads in the userop flow — getUserOpHash,
  // the account-existence fallback, and post-failure role checks — so the
  // whole mint/burn/transfer submission path depends only on the bundler.
  // Alchemy stays reserved for the enhanced balance/transfer APIs that power
  // the holders + history views (it doesn't touch this path).
  return createPublicClient({
    chain,
    transport: http(bundlerReadRpcUrl(chainId)),
  });
}

type RpcResponse<T> = { result?: T; error?: { code: number; message: string } };

function bundlerRoot(): string {
  return requireEnv("CITIZENPAY_BUNDLER_URL").replace(/\/$/, "");
}

// Sponsor/submit methods are scoped to a paymaster (it's bound into the URL).
function bundlerRpcUrl(chainId: number, paymaster: string): string {
  return `${bundlerRoot()}/v1/${chainId}/rpc/${paymaster}`;
}

// Plain chain reads (eth_*) don't need a paymaster — the node answers them at
// the chain-scoped endpoint.
function bundlerReadRpcUrl(chainId: number): string {
  return `${bundlerRoot()}/v1/${chainId}/rpc`;
}

async function bundlerRpcAt<T>(
  url: string,
  method: string,
  params: unknown[],
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new UserOpError(
      "submit_failed",
      `Bundler ${method} HTTP ${res.status}: ${await res.text().catch(() => "")}`,
    );
  }
  const body = (await res.json()) as RpcResponse<T>;
  if (body.error) {
    const err = new UserOpError(
      method === "pm_ooSponsorUserOperation" ? "sponsor_failed" : "submit_failed",
      `Bundler ${method}: ${body.error.message}`,
    );
    // A JSON-RPC error answer to eth_sendUserOperation is a definite "no":
    // the bundler did not take the op, so nothing can land from it.
    if (method === "eth_sendUserOperation") markRejectedByBundler(err);
    throw err;
  }
  if (body.result === undefined) {
    throw new UserOpError(
      "submit_failed",
      `Bundler ${method} returned no result`,
    );
  }
  return body.result;
}

async function bundlerRpc<T>(
  chainId: number,
  paymaster: string,
  method: string,
  params: unknown[],
): Promise<T> {
  return bundlerRpcAt<T>(bundlerRpcUrl(chainId, paymaster), method, params);
}

// =============================================================================
// UserOp flow
// =============================================================================

async function prepareUserOp(args: {
  client: PublicClient;
  chainId: number;
  owner: Address;
  sender: Address;
  factory: Address;
  saltNonce?: bigint;
  callData: Hex;
}): Promise<UserOp> {
  const deployed = await senderAccountExists(
    args.client,
    args.chainId,
    args.sender,
  );
  const initCode: Hex = deployed
    ? "0x"
    : initCodeFor(args.factory, args.owner, args.saltNonce ?? SALT_NONCE);
  return {
    sender: args.sender,
    nonce: BigInt(0),
    initCode,
    callData: args.callData,
    callGasLimit: BigInt(0),
    verificationGasLimit: BigInt(0),
    preVerificationGas: BigInt(0),
    maxFeePerGas: BigInt(0),
    maxPriorityFeePerGas: BigInt(0),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

async function paymasterSignUserOp(args: {
  chainId: number;
  entrypoint: string;
  paymaster: string;
  paymasterType: string;
  op: UserOp;
}): Promise<UserOp> {
  const result = await bundlerRpc<[JsonUserOp]>(
    args.chainId,
    args.paymaster,
    "pm_ooSponsorUserOperation",
    [userOpToJson(args.op), args.entrypoint, { type: args.paymasterType }, 1],
  );
  const [sponsored] = result;
  if (!sponsored) {
    throw new UserOpError(
      "sponsor_failed",
      "pm_ooSponsorUserOperation returned an empty result",
    );
  }
  return userOpFromJson(sponsored);
}

async function signUserOp(args: {
  client: PublicClient;
  entrypoint: Address;
  op: UserOp;
  privateKey: Hex;
}): Promise<{ op: UserOp; hash: Hex }> {
  const hash = (await args.client.readContract({
    address: args.entrypoint,
    abi: ENTRYPOINT_ABI,
    functionName: "getUserOpHash",
    args: [args.op],
  })) as Hex;

  // EIP-191 personal_sign over the raw hash bytes (NOT EIP-712).
  const account = privateKeyToAccount(args.privateKey);
  const signature = await account.signMessage({ message: { raw: hash } });
  return { op: { ...args.op, signature }, hash };
}

async function submitUserOp(args: {
  chainId: number;
  paymaster: string;
  entrypoint: string;
  op: UserOp;
  userOpData?: unknown;
  extraData?: unknown;
}): Promise<Hex> {
  const params: unknown[] = [userOpToJson(args.op), args.entrypoint];
  if (args.userOpData !== undefined) params.push(args.userOpData);
  if (args.extraData !== undefined) params.push(args.extraData);
  return await bundlerRpc<Hex>(
    args.chainId,
    args.paymaster,
    "eth_sendUserOperation",
    params,
  );
}

type UserOpStatus = {
  user_op_hash: Hex;
  tx_hash: Hex | null;
  status: "pending" | "submitted" | "success" | "reverted" | "timeout";
};

/**
 * Poll `pm_getUserOpTxHash` on the bundler until the userop reaches a
 * terminal state, then return the on-chain tx hash. The bundler stores
 * the userop in `pending`, broadcasts it (→ `submitted`, `tx_hash` set),
 * and resolves to `success` once the receipt confirms — or `reverted` /
 * `timeout` if it doesn't.
 *
 * We poll the bundler instead of `eth_getTransactionReceipt` because the
 * tx hash isn't known until the bundler broadcasts; passing the userop
 * hash to a normal chain RPC just spins until that RPC's own timeout.
 *
 * The bundler's `success` is NOT taken at its word: its status reflects
 * "a receipt exists", and a bundle whose inner call reverted (e.g. the Safe
 * lacks MINTER_ROLE — "Must have minter role to mint") still has a receipt,
 * with status 0x0. So once the bundler names the tx we read the real receipt
 * from the node and fail on 0x0 (`tx_failed`, carrying the tx hash), inside
 * the same time budget.
 */
async function awaitUserOpSuccess(args: {
  chainId: number;
  paymaster: string;
  userOpHash: Hex;
}): Promise<Hex> {
  const deadline = Date.now() + USEROP_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = await bundlerRpc<UserOpStatus>(
      args.chainId,
      args.paymaster,
      "pm_getUserOpTxHash",
      [args.userOpHash],
    );
    if (status.status === "success") {
      if (!status.tx_hash) {
        throw new UserOpError(
          "tx_failed",
          `UserOp ${args.userOpHash} reported success without a tx hash`,
        );
      }
      await assertTxSucceeded({
        chainId: args.chainId,
        userOpHash: args.userOpHash,
        txHash: status.tx_hash,
        deadline,
      });
      return status.tx_hash;
    }
    if (status.status === "reverted" || status.status === "timeout") {
      throw new UserOpError(
        "tx_failed",
        `UserOp ${args.userOpHash} status=${status.status}` +
          (status.tx_hash ? ` (tx ${status.tx_hash})` : ""),
      );
    }
    await new Promise((r) => setTimeout(r, USEROP_POLL_INTERVAL_MS));
  }
  throw new UserOpError(
    "tx_failed",
    `UserOp ${args.userOpHash} did not confirm within ${USEROP_POLL_TIMEOUT_MS}ms`,
  );
}

type EthReceipt = { status?: string; blockNumber?: string } | null;

/**
 * Read the receipt of the tx the bundler reported as settled and throw
 * `tx_failed` (with the tx hash) when its status is 0x0. The node can lag
 * the bundler by a moment, so an unknown hash / unreachable node is retried
 * until `deadline`; a tx we cannot verify by then is also a failure — a
 * mint is only CONFIRMED on a receipt we have seen succeed.
 */
async function assertTxSucceeded(args: {
  chainId: number;
  userOpHash: Hex;
  txHash: Hex;
  deadline: number;
}): Promise<void> {
  for (;;) {
    const receipt = await getBundlerTxReceipt({
      chainId: args.chainId,
      txHash: args.txHash,
    });
    if (receipt) {
      if (receipt.status === "reverted") {
        throw new UserOpError(
          "tx_failed",
          `UserOp ${args.userOpHash} tx ${args.txHash} reverted on chain (receipt status 0x0)`,
          { txHash: args.txHash },
        );
      }
      return;
    }
    if (Date.now() >= args.deadline) {
      throw new UserOpError(
        "tx_failed",
        `UserOp ${args.userOpHash} tx ${args.txHash}: no receipt within ${USEROP_POLL_TIMEOUT_MS}ms`,
        { txHash: args.txHash },
      );
    }
    await new Promise((r) => setTimeout(r, USEROP_POLL_INTERVAL_MS));
  }
}

/**
 * Fetch a plain on-chain receipt via the bundler URL (which is a full
 * JSON-RPC node — `eth_getTransactionReceipt` is supported there, and even
 * resolves userOp hashes to their settlement tx). This is a chain read, so
 * it hits the chain-scoped endpoint and needs no paymaster. Returns null
 * when the tx isn't mined / isn't known to the node, and never throws.
 */
export type UserOpResolution = {
  txHash: Hex | null;
  status: "pending" | "submitted" | "success" | "reverted" | "timeout";
};

/**
 * Resolve a userOp hash to its settlement tx hash + status via the bundler's
 * REST endpoint `GET /v1/{chainId}/userop/{hash}/tx`. A single non-blocking
 * poll — used by the annotation-resolve queue (services/transaction-annotation)
 * to turn the userOp hashes CP returns into the real on-chain tx hashes that
 * history is keyed by. A 404 (hash not yet known to the bundler) is reported as
 * `pending` so the caller retries; other transport errors throw.
 */
export async function getUserOpTx(
  chainId: number,
  userOpHash: string,
): Promise<UserOpResolution> {
  const res = await fetch(
    `${bundlerRoot()}/v1/${chainId}/userop/${userOpHash}/tx`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (res.status === 404) return { txHash: null, status: "pending" };
  if (!res.ok) {
    throw new UserOpError(
      "submit_failed",
      `Bundler userop/tx HTTP ${res.status}`,
    );
  }
  // The bundler wraps the payload in an envelope:
  //   { response_type: "object", object: { status, tx_hash, user_op_hash } }
  // Read from `object`, tolerating a flat shape in case a deployment returns it
  // un-wrapped. Reading the top level directly leaves status/txHash undefined,
  // so a settled userOp is never recognised as `success` and its annotation
  // churns until the attempt cap drops it (see processPendingAnnotations).
  const body = (await res.json()) as {
    object?: { tx_hash?: string | null; status?: UserOpResolution["status"] };
    tx_hash?: string | null;
    status?: UserOpResolution["status"];
  };
  const payload = body.object ?? body;
  return {
    txHash: (payload.tx_hash as Hex) ?? null,
    status: payload.status ?? "pending",
  };
}

export async function getBundlerTxReceipt(args: {
  chainId: number;
  txHash: string;
}): Promise<{ status: "success" | "reverted"; blockNumber: number | null } | null> {
  try {
    const r = await bundlerRpcAt<EthReceipt>(
      bundlerReadRpcUrl(args.chainId),
      "eth_getTransactionReceipt",
      [args.txHash],
    );
    if (!r) return null; // not mined / unknown to the node
    return {
      status: r.status === "0x1" ? "success" : "reverted",
      blockNumber: r.blockNumber ? Number.parseInt(r.blockNumber, 16) : null,
    };
  } catch (e) {
    console.warn("[receipts] eth_getTransactionReceipt failed", {
      hash: args.txHash,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

export type ReceiptLog = { address: string; topics: string[]; data: string };

export type TxReceiptWithLogs = {
  transactionHash: string;
  status: "success" | "reverted";
  logs: ReceiptLog[];
};

/**
 * A full receipt (with logs) via the bundler's chain RPC — `null` when the
 * node doesn't know the hash (not mined, or not a tx hash). Unlike
 * `getBundlerTxReceipt` this THROWS on transport errors: a caller verifying a
 * burn must not read "unreachable" as "not found".
 */
export async function getTxReceiptWithLogs(args: {
  chainId: number;
  txHash: string;
}): Promise<TxReceiptWithLogs | null> {
  const r = await bundlerRpcAt<{
    transactionHash?: string;
    status?: string;
    logs?: { address?: string; topics?: string[]; data?: string }[];
  } | null>(bundlerReadRpcUrl(args.chainId), "eth_getTransactionReceipt", [
    args.txHash,
  ]);
  if (!r) return null;
  return {
    transactionHash: r.transactionHash ?? args.txHash,
    status: r.status === "0x1" ? "success" : "reverted",
    logs: (r.logs ?? []).map((l) => ({
      address: l.address ?? "",
      topics: l.topics ?? [],
      data: l.data ?? "0x",
    })),
  };
}

// =============================================================================
// Public API
// =============================================================================

type FundContext = {
  fund: FundMinterContext;
  privateKey: Hex;
  owner: Address;
  sender: Address;
  token: Address;
  factory: Address;
  entrypoint: Address;
  paymaster: Address;
  paymasterType: string;
  client: PublicClient;
};

function loadFundContext(fund: FundMinterContext): FundContext {
  if (
    !fund.tokenMinterPrivateKeyEnc ||
    !fund.tokenMinterEoaAddress ||
    !fund.tokenMinterSmartAccountAddress
  ) {
    throw new UserOpError(
      "fund_not_provisioned",
      `Fund ${fund.id} has no minter wallet provisioned`,
    );
  }
  if (!fund.tokenAddress || !isAddress(fund.tokenAddress)) {
    throw new UserOpError(
      "no_token",
      `Fund ${fund.id} has no token address configured`,
    );
  }
  if (
    !fund.citizenPayEntrypointAddress ||
    !fund.citizenPayAccountFactoryAddress ||
    !fund.citizenPayPaymasterAddress ||
    !fund.citizenPayPaymasterType
  ) {
    throw new UserOpError(
      "fund_not_provisioned",
      `Fund ${fund.id} is missing 4337 stack identity — reconnect to Citizen Pay`,
    );
  }
  const privateKey = decryptSecret(fund.tokenMinterPrivateKeyEnc) as Hex;
  return {
    fund,
    privateKey,
    owner: fund.tokenMinterEoaAddress as Address,
    sender: fund.tokenMinterSmartAccountAddress as Address,
    token: fund.tokenAddress as Address,
    factory: fund.citizenPayAccountFactoryAddress as Address,
    entrypoint: fund.citizenPayEntrypointAddress as Address,
    paymaster: fund.citizenPayPaymasterAddress as Address,
    paymasterType: fund.citizenPayPaymasterType,
    client: publicClientFor(fund.tokenChainId),
  };
}

async function runUserOp(
  ctx: FundContext,
  callData: Hex,
  opts: {
    // Override the UserOp sender / salt to act from a non-minter account
    // (a named fund account). Defaults to the minter's own salt-0 Safe.
    sender?: Address;
    saltNonce?: bigint;
    userOpData?: unknown;
    extraData?: unknown;
    // `false`: return as soon as the bundler accepted the userop (`txHash`
    // null) instead of polling it to a terminal state. The caller then owns
    // the resolution of `userOpHash` to the settlement tx (`getUserOpTx`).
    awaitConfirmation?: boolean;
  } = {},
): Promise<{ txHash: Hex | null; userOpHash: Hex }> {
  const chainId = ctx.fund.tokenChainId;
  // Everything up to the signed userop is local or a read/sponsor call that
  // cannot put anything on chain — tag its failures (see failedBeforeSubmit).
  let signed: UserOp;
  let signedHash: Hex;
  try {
    const prepared = await prepareUserOp({
      client: ctx.client,
      chainId,
      owner: ctx.owner,
      sender: opts.sender ?? ctx.sender,
      factory: ctx.factory,
      saltNonce: opts.saltNonce ?? SALT_NONCE,
      callData,
    });
    const sponsored = await paymasterSignUserOp({
      chainId,
      entrypoint: ctx.entrypoint,
      paymaster: ctx.paymaster,
      paymasterType: ctx.paymasterType,
      op: prepared,
    });
    ({ op: signed, hash: signedHash } = await signUserOp({
      client: ctx.client,
      entrypoint: ctx.entrypoint,
      op: sponsored,
      privateKey: ctx.privateKey,
    }));
  } catch (e) {
    throw markFailedBeforeSubmit(e);
  }
  // From here on the userop may have reached the bundler: a failed or timed
  // out `eth_sendUserOperation` can still have been accepted, so its errors
  // (and the poll's) stay untagged.
  //
  // `eth_sendUserOperation` returns the userop hash (the engine queues
  // on-chain submission asynchronously). We then poll the bundler for
  // the actual tx hash + terminal status.
  //
  // Every failure from here carries the userop hash we signed (the
  // EntryPoint's `getUserOpHash`, i.e. the hash the bundler answers with), so
  // an operator can look the attempt up on the bundler / chain.
  try {
    const userOpHash = await submitUserOp({
      chainId,
      paymaster: ctx.paymaster,
      entrypoint: ctx.entrypoint,
      op: signed,
      userOpData: opts.userOpData,
      extraData: opts.extraData,
    });
    if (opts.awaitConfirmation === false) return { txHash: null, userOpHash };
    const txHash = await awaitUserOpSuccess({
      chainId,
      paymaster: ctx.paymaster,
      userOpHash,
    });
    return { txHash, userOpHash };
  } catch (e) {
    throw attachUserOpHash(e, signedHash);
  }
}

// `runUserOp` with the confirmation wait — the contract every existing caller
// relies on (`txHash` is the settlement hash).
async function runUserOpConfirmed(
  ctx: FundContext,
  callData: Hex,
  opts: Parameters<typeof runUserOp>[2] = {},
): Promise<{ txHash: Hex; userOpHash: Hex }> {
  return confirmed(
    await runUserOp(ctx, callData, { ...opts, awaitConfirmation: true }),
  );
}

/**
 * Generic Safe-account call. Wrap `data` in `execTransactionFromModule` and
 * push it through the bundler. Use this for arbitrary contract calls; the
 * mint/burn helpers below are thin wrappers over it.
 */
export async function call(args: {
  fund: FundMinterContext;
  to: Address;
  value?: bigint;
  data: Hex;
  userOpData?: unknown;
  extraData?: unknown;
}): Promise<{ txHash: Hex; userOpHash: Hex }> {
  const ctx = loadFundContext(args.fund);
  const callData = executeSafeCallData(
    args.to,
    args.value ?? BigInt(0),
    args.data,
  );
  return await runUserOpConfirmed(ctx, callData, {
    userOpData: args.userOpData,
    extraData: args.extraData,
  });
}

type MintArgs = {
  fund: FundMinterContext;
  to: Address;
  amount: bigint;
  userOpData?: unknown;
  extraData?: unknown;
};

async function mintUserOp(
  args: MintArgs,
  awaitConfirmation: boolean,
): Promise<{ txHash: Hex | null; userOpHash: Hex }> {
  let ctx: FundContext;
  let callData: Hex;
  try {
    ctx = loadFundContext(args.fund);
    callData = safeMintCallData(ctx.token, args.to, args.amount);
    // A fund whose MINTER_ROLE was never verified on chain does not get to
    // submit: the bundle would land and revert ("Must have minter role to
    // mint"), and the sponsor would pay for nothing. Nothing has been sent
    // at this point, so the refusal is tagged failed-before-submit.
    if (!args.fund.tokenMintEnabledAt) await requireMinterRole(ctx);
  } catch (e) {
    throw markFailedBeforeSubmit(e);
  }
  try {
    return await runUserOp(ctx, callData, {
      userOpData: args.userOpData,
      extraData: args.extraData,
      awaitConfirmation,
    });
  } catch (e) {
    if (e instanceof UserOpError && e.code === "submit_failed") {
      await assertMinterRole(ctx);
    }
    throw e;
  }
}

type BurnArgs = {
  fund: FundMinterContext;
  from: Address;
  amount: bigint;
  userOpData?: unknown;
  extraData?: unknown;
};

async function burnUserOp(
  args: BurnArgs,
  awaitConfirmation: boolean,
): Promise<{ txHash: Hex | null; userOpHash: Hex }> {
  let ctx: FundContext;
  let callData: Hex;
  try {
    ctx = loadFundContext(args.fund);
    callData = safeBurnFromCallData(ctx.token, args.from, args.amount);
  } catch (e) {
    throw markFailedBeforeSubmit(e);
  }
  try {
    return await runUserOp(ctx, callData, {
      userOpData: args.userOpData,
      extraData: args.extraData,
      awaitConfirmation,
    });
  } catch (e) {
    if (e instanceof UserOpError && e.code === "submit_failed") {
      try {
        await assertBurnerRole(ctx);
      } catch (roleError) {
        // The role diagnosis replaces the original error; carry over whether
        // that original failed before submit (and the attempt's userop hash),
        // or the caller would lose them.
        const hash = attemptedUserOpHash(e);
        if (hash) attachUserOpHash(roleError, hash);
        throw failedBeforeSubmit(e)
          ? markFailedBeforeSubmit(roleError)
          : roleError;
      }
    }
    throw e;
  }
}

function confirmed(r: {
  txHash: Hex | null;
  userOpHash: Hex;
}): { txHash: Hex; userOpHash: Hex } {
  if (!r.txHash) {
    throw new UserOpError("tx_failed", `UserOp ${r.userOpHash} has no tx hash`);
  }
  return { txHash: r.txHash, userOpHash: r.userOpHash };
}

/** Mint, polling the bundler until the userop settled: `txHash` is the settlement tx. */
export async function mintToken(
  args: MintArgs,
): Promise<{ txHash: Hex; userOpHash: Hex }> {
  return confirmed(await mintUserOp(args, true));
}

/**
 * Mint, returning as soon as the bundler accepted the userop. Acceptance is
 * the success — settlement normally follows within seconds — and the caller
 * owns the resolution of `userOpHash` to the mined tx (`getUserOpTx`, as the
 * annotation queue and the reconcile action do). A throw means the bundler
 * did not take the op (or the call to it failed: `attemptedUserOpHash` then
 * carries the signed hash to check).
 */
export async function submitMintToken(
  args: MintArgs,
): Promise<{ userOpHash: Hex }> {
  const { userOpHash } = await mintUserOp(args, false);
  return { userOpHash };
}

/** Burn from `from`, polling the bundler until the userop settled. */
export async function burnFromToken(
  args: BurnArgs,
): Promise<{ txHash: Hex; userOpHash: Hex }> {
  return confirmed(await burnUserOp(args, true));
}

/** Burn, returning once the bundler accepted the userop — see `submitMintToken`. */
export async function submitBurnFromToken(
  args: BurnArgs,
): Promise<{ userOpHash: Hex }> {
  const { userOpHash } = await burnUserOp(args, false);
  return { userOpHash };
}

/**
 * Transfer the fund token FROM one of the fund's named accounts (a Safe
 * derived from the minter EOA at `saltNonce`) to `to`. The minter EOA owns
 * every such Safe, so the same key signs the userop; the account is lazily
 * deployed via the salt-specific initCode on its first outbound op. This is a
 * plain ERC20 `transfer` — no mint/burn role required. `sender` is the
 * account's cached counterfactual address (FundTokenAccount.address).
 */
export async function transferFromAccount(args: {
  fund: FundMinterContext;
  saltNonce: bigint;
  sender: Address;
  to: Address;
  amount: bigint;
  userOpData?: unknown;
  extraData?: unknown;
}): Promise<{ txHash: Hex; userOpHash: Hex }> {
  const ctx = loadFundContext(args.fund);
  const callData = safeTransferCallData(ctx.token, args.to, args.amount);
  return await runUserOpConfirmed(ctx, callData, {
    sender: args.sender,
    saltNonce: args.saltNonce,
    userOpData: args.userOpData,
    extraData: args.extraData,
  });
}

/**
 * Convenience for the ERC20 token Transfer event topic — call sites passing
 * `userOpData` for analytics use this so the bundler can index by topic.
 */
export const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;

// =============================================================================
// Role checks
// =============================================================================

/**
 * Pre-submit gate: `hasRole(MINTER_ROLE, sender)` through the shared
 * read-only check in services/token/permissions.ts. Only a definite
 * "missing-role" refuses; an RPC failure ("unknown") lets the mint go ahead
 * — the receipt check after settlement still catches a revert.
 */
async function requireMinterRole(ctx: FundContext): Promise<void> {
  const status = await checkMinterRole({
    tokenAddress: ctx.token,
    chainId: ctx.fund.tokenChainId,
    account: ctx.sender,
  });
  if (status === "missing-role") {
    throw new UserOpError(
      "missing_role",
      `Smart account ${ctx.sender} is missing MINTER_ROLE on ${ctx.token}`,
    );
  }
  if (status === "unknown") {
    console.warn("[userop] minter role check inconclusive, submitting anyway", {
      fund: ctx.fund.id,
      sender: ctx.sender,
      token: ctx.token,
    });
  }
}

// Post-failure diagnostics: turn a bundler refusal into a role error when the
// account lacks the role the call needs.

async function assertMinterRole(ctx: FundContext): Promise<void> {
  const role = (await ctx.client.readContract({
    address: ctx.token,
    abi: ERC20_ABI,
    functionName: "MINTER_ROLE",
  })) as Hex;
  const has = (await ctx.client.readContract({
    address: ctx.token,
    abi: ERC20_ABI,
    functionName: "hasRole",
    args: [role, ctx.sender],
  })) as boolean;
  if (!has) {
    throw new UserOpError(
      "missing_role",
      `Smart account ${ctx.sender} is missing MINTER_ROLE on ${ctx.token}`,
    );
  }
}

async function assertBurnerRole(ctx: FundContext): Promise<void> {
  const role = (await ctx.client.readContract({
    address: ctx.token,
    abi: ERC20_ABI,
    functionName: "BURNER_ROLE",
  })) as Hex;
  const has = (await ctx.client.readContract({
    address: ctx.token,
    abi: ERC20_ABI,
    functionName: "hasRole",
    args: [role, ctx.sender],
  })) as boolean;
  if (!has) {
    throw new UserOpError(
      "missing_role",
      `Smart account ${ctx.sender} is missing BURNER_ROLE on ${ctx.token}`,
    );
  }
}

// Re-export the hex helper for tests / debugging.
export const __test = { toQuantity };
