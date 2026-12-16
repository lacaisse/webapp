// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";

import {
  SAFE_ABI,
  SAFE_PROXY_FACTORY_ABI,
  SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
} from "@/services/safe/abi";
import type { OwnerSet } from "@/services/safe/activation-rule";
import {
  multiSendCallOnlyFor,
  safeContractsFor,
  safePasskeyContractsFor,
} from "@/services/safe/config";
import { redactRpcKey } from "@/services/safe/redact";
import {
  hasContractCode,
  mapSimulationError,
  predictPasskeySignerAddress,
  publicClientFor,
  readSafeConfig,
  readSafeState,
  relayerAddress,
  walletClientFor,
  type SafeConfig,
} from "@/services/safe/relayer";
import {
  encodeMultiSendCallOnly,
  predictSafeAddress,
  safeSetupData,
  sameAddress,
  type SafeCall,
} from "@/services/safe/safe-tx";
import { SafeError, isSafeError, type SafeTx } from "@/services/safe/types";

// Chain I/O of a Celo activation (activation.ts drives it). The batch is not
// a SafeTx: the relayer EOA calls MultiSendCallOnly.multiSend directly with
// plain calls — createProxyWithNonce (the founding setup), createSigner for
// the passkey signer contracts the Safe needs, and execTransaction of the
// owner update signed by the founders. Any failing call reverts the whole
// batch, so a batch sent twice can only succeed once: the second hits the
// CREATE2 collision or nonce 0 already used.
//
// Never logs or throws an RPC URL: messages go through redactRpcKey.

/** Highest gas an activation batch may use (measured 674k for 3 owners, 1.28M for 8). */
export const ACTIVATION_GAS_CAP = BigInt(3_000_000);
/** Relayer sends one activation may spend in all (plan decision i). */
export const MAX_ACTIVATION_BROADCASTS = 5;
const GAS_BUFFER_NUM = BigInt(12);
const GAS_BUFFER_DEN = BigInt(10);
// Balance must cover gas × price × 1.5 (plan decision h).
const COST_MARGIN_NUM = BigInt(3);
const COST_MARGIN_DEN = BigInt(2);
const RECEIPT_WAIT_MS = 90_000;

// Multicall3 (same address on every EVM chain): used to read the Safe's state
// as it would be right after the batch, in one eth_call.
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3_ABI = parseAbi([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
]);

export type SignerKey = { address: Address; x: bigint; y: bigint; verifiers: bigint };

export type ActivationBatch = {
  chainId: number;
  safeAddress: Address;
  founding: OwnerSet; // owners in the initializer's order
  saltNonce: bigint;
  createProxy: boolean;
  signers: SignerKey[]; // createSigner calls, in this order
  exec: { tx: SafeTx; signatures: Hex } | null;
};

export type SafeEndState = { deployed: boolean; owners: Address[]; threshold: number; nonce: number };

function message(e: unknown): string {
  const raw = e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e);
  return redactRpcKey(raw);
}

// ---------------------------------------------------------------------------
// Builders (pure)
// ---------------------------------------------------------------------------

/** The founding Safe's setup initializer (owners in the given order). */
export function foundingInitializer(chainId: number, founding: OwnerSet): Hex {
  return safeSetupData({
    owners: founding.owners,
    threshold: BigInt(founding.threshold),
    fallbackHandler: safeContractsFor(chainId).fallbackHandler,
  });
}

/** Where createProxyWithNonce puts a Safe with this setup on `chainId`. */
export function predictFoundingAddress(a: {
  chainId: number;
  founding: OwnerSet;
  saltNonce: bigint;
  proxyCreationCode: Hex;
}): Address {
  const contracts = safeContractsFor(a.chainId);
  return predictSafeAddress({
    proxyFactory: contracts.proxyFactory,
    singleton: contracts.singleton,
    initializer: foundingInitializer(a.chainId, a.founding),
    saltNonce: a.saltNonce,
    proxyCreationCode: a.proxyCreationCode,
  });
}

export function execTransactionData(tx: SafeTx, signatures: Hex): Hex {
  return encodeFunctionData({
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
  });
}

/** The plain calls of the batch, in order. Empty when nothing is left to do. */
export function activationBatchCalls(b: ActivationBatch): SafeCall[] {
  const contracts = safeContractsFor(b.chainId);
  const { signerFactory } = safePasskeyContractsFor(b.chainId);
  const calls: SafeCall[] = [];
  if (b.createProxy) {
    calls.push({
      to: contracts.proxyFactory,
      data: encodeFunctionData({
        abi: SAFE_PROXY_FACTORY_ABI,
        functionName: "createProxyWithNonce",
        args: [contracts.singleton, foundingInitializer(b.chainId, b.founding), b.saltNonce],
      }),
    });
  }
  const seen = new Set<string>();
  for (const s of b.signers) {
    if (seen.has(s.address.toLowerCase())) continue;
    seen.add(s.address.toLowerCase());
    calls.push({
      to: signerFactory,
      data: encodeFunctionData({
        abi: SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
        functionName: "createSigner",
        args: [s.x, s.y, s.verifiers],
      }),
    });
  }
  if (b.exec) {
    calls.push({ to: getAddress(b.safeAddress), data: execTransactionData(b.exec.tx, b.exec.signatures) });
  }
  return calls;
}

/** The relayer transaction: `multiSend` on the chain's MultiSendCallOnly. */
export function activationBatchRequest(b: ActivationBatch): { to: Address; data: Hex } | null {
  const calls = activationBatchCalls(b);
  if (calls.length === 0) return null;
  return { to: multiSendCallOnlyFor(b.chainId), data: encodeMultiSendCallOnly(calls) };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const creationCodeCache = new Map<number, Hex>();

/** SafeProxyFactory.proxyCreationCode() on `chainId` (cached per process). */
export async function proxyCreationCode(chainId: number): Promise<Hex> {
  const cached = creationCodeCache.get(chainId);
  if (cached) return cached;
  try {
    const code = await publicClientFor(chainId).readContract({
      address: safeContractsFor(chainId).proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "proxyCreationCode",
    });
    creationCodeCache.set(chainId, code);
    return code;
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `proxyCreationCode read failed: ${message(e)}`);
  }
}

/** Owners, threshold, nonce and wiring of the Safe at `address` (config null when not deployed). */
export async function readActivationChainState(
  chainId: number,
  address: Address,
): Promise<SafeEndState & { config: SafeConfig | null }> {
  try {
    const state = await readSafeState({ chainId, safeAddress: address });
    if (!state.deployed) return { ...state, config: null };
    const config = await readSafeConfig({ chainId, safeAddress: address });
    return { ...state, config };
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `Safe state read failed: ${message(e)}`);
  }
}

/**
 * The keys among `keys` whose signer contract is not on `chainId` yet. Each
 * key's address is checked against the factory's own prediction first: a
 * mismatch would create a contract nobody lists, so it refuses.
 */
export async function signersToCreate(chainId: number, keys: SignerKey[]): Promise<SignerKey[]> {
  const out: SignerKey[] = [];
  const seen = new Set<string>();
  for (const k of keys) {
    if (seen.has(k.address.toLowerCase())) continue;
    seen.add(k.address.toLowerCase());
    let predicted: Address;
    let code: boolean;
    try {
      predicted = await predictPasskeySignerAddress({ chainId, x: k.x, y: k.y, verifiers: k.verifiers });
      code = await hasContractCode(chainId, k.address);
    } catch (e) {
      if (isSafeError(e)) throw e;
      throw new SafeError("relayer_failed", `Signer read failed: ${message(e)}`);
    }
    if (!sameAddress(predicted, k.address)) {
      throw new SafeError("invalid_state", `Signer key does not give ${k.address} on chain ${chainId}`);
    }
    if (!code) out.push(k);
  }
  return out;
}

export type CodeKind = "none" | "delegated" | "contract";

/**
 * What the code at an address says about it. An EIP-7702 delegation
 * (exactly 23 bytes: 0xef0100 ‖ address) is an ordinary wallet that signs
 * with its key, on any chain: "delegated", not a contract.
 */
export function codeKind(code: Hex | undefined | null): CodeKind {
  if (!code || code === "0x") return "none";
  if (code.length === 2 + 23 * 2 && code.toLowerCase().startsWith("0xef0100")) return "delegated";
  return "contract";
}

/** The code kind of `address` on `chainId`, read from the chain. */
export async function ownerCodeKind(chainId: number, address: Address): Promise<CodeKind> {
  try {
    return codeKind(await publicClientFor(chainId).getCode({ address: getAddress(address) }));
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `Code read failed: ${message(e)}`);
  }
}

/** The deployment transaction of a Gnosis Safe, if it was a direct createProxyWithNonce on our factory. */
export async function readFoundingCalldata(a: {
  chainId: number;
  txHash: Hex;
}): Promise<{ singleton: Address; initializer: Hex; saltNonce: bigint } | null> {
  const contracts = safeContractsFor(a.chainId);
  let tx: { to: Address | null; input: Hex } | null;
  try {
    tx = await publicClientFor(a.chainId).getTransaction({ hash: a.txHash });
  } catch {
    return null;
  }
  if (!tx?.to || !sameAddress(tx.to, contracts.proxyFactory)) return null;
  try {
    const decoded = decodeFunctionData({ abi: SAFE_PROXY_FACTORY_ABI, data: tx.input });
    if (decoded.functionName !== "createProxyWithNonce") return null;
    const [singleton, initializer, saltNonce] = decoded.args as readonly [Address, Hex, bigint];
    if (!sameAddress(singleton, contracts.singleton)) return null;
    return { singleton: getAddress(singleton), initializer, saltNonce };
  } catch {
    return null;
  }
}

/** Owners and threshold of a `setup` initializer, or null if it is not one. */
export function decodeSetupOwners(initializer: Hex): OwnerSet | null {
  try {
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: initializer });
    if (decoded.functionName !== "setup") return null;
    const [owners, threshold] = decoded.args as unknown as [readonly Address[], bigint];
    return { owners: owners.map((o) => getAddress(o)), threshold: Number(threshold) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Simulation and send
// ---------------------------------------------------------------------------

function relayerFrom(): Address {
  const from = relayerAddress();
  if (!from) throw new SafeError("relayer_not_configured", "Safe relayer is not configured");
  return from;
}

/**
 * Run the batch by eth_call from the relayer (a revert throws tx_reverted
 * with Safe's reason), then once more through Multicall3 followed by reads of
 * the Safe, which gives its owners, threshold and nonce as they would be
 * after the batch. Nothing is sent.
 */
export async function simulateActivationBatch(b: ActivationBatch): Promise<SafeEndState> {
  const request = activationBatchRequest(b);
  if (!request) throw new SafeError("invalid_state", "Nothing to send");
  const client = publicClientFor(b.chainId);
  const from = relayerFrom();
  try {
    await client.call({ account: from, to: request.to, data: request.data });
  } catch (e) {
    throw simulationError(e);
  }

  const safe = getAddress(b.safeAddress);
  const read = (functionName: "getOwners" | "getThreshold" | "nonce") => ({
    target: safe,
    allowFailure: true,
    callData: encodeFunctionData({ abi: SAFE_ABI, functionName }),
  });
  let results: readonly { success: boolean; returnData: Hex }[];
  try {
    const { data } = await client.call({
      account: from,
      to: MULTICALL3,
      data: encodeFunctionData({
        abi: MULTICALL3_ABI,
        functionName: "aggregate3",
        args: [
          [
            { target: request.to, allowFailure: true, callData: request.data },
            read("getOwners"),
            read("getThreshold"),
            read("nonce"),
          ],
        ],
      }),
    });
    if (!data) throw new Error("empty result");
    results = decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", data });
  } catch (e) {
    throw new SafeError("relayer_failed", `Simulation read failed: ${message(e)}`);
  }
  const [batch, owners, threshold, nonce] = results;
  if (!batch.success) throw new SafeError("tx_reverted", "The activation batch would revert");
  if (!owners.success || owners.returnData === "0x") {
    return { deployed: false, owners: [], threshold: 0, nonce: 0 };
  }
  return {
    deployed: true,
    owners: (
      decodeFunctionResult({ abi: SAFE_ABI, functionName: "getOwners", data: owners.returnData }) as readonly Address[]
    ).map((o) => getAddress(o)),
    threshold: Number(
      decodeFunctionResult({ abi: SAFE_ABI, functionName: "getThreshold", data: threshold.returnData }),
    ),
    nonce: Number(decodeFunctionResult({ abi: SAFE_ABI, functionName: "nonce", data: nonce.returnData })),
  };
}

// A plain eth_call that reverts is a CallExecutionError, not a contract
// revert: read Safe's GSxxx reason from the revert data when there is one.
function simulationError(e: unknown): SafeError {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => (x as Error).name === "ExecutionRevertedError" || x instanceof ContractFunctionRevertedError);
    const data = (e.walk((x) => typeof (x as { data?: unknown }).data === "string") as { data?: Hex } | null)?.data;
    if (reverted || data) {
      let reason = "";
      if (data && data.length > 2) {
        try {
          reason = decodeErrorResult({ abi: ERROR_STRING_ABI, data }).args[0] as string;
        } catch {
          // custom or empty revert data
        }
      }
      return new SafeError("tx_reverted", reason ? `The activation batch would revert: ${reason}` : "The activation batch would revert");
    }
  }
  const mapped = mapSimulationError(e);
  return new SafeError(mapped.code, redactRpcKey(mapped.message));
}

const ERROR_STRING_ABI = [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }] as const;

/**
 * Gas for the batch (estimate × 1.2, at most ACTIVATION_GAS_CAP) and a
 * balance check: the relayer must hold gas × price × 1.5, else
 * relayer_no_gas. Nothing is sent.
 */
export async function prepareActivationSend(
  b: ActivationBatch,
): Promise<{ gas: bigint; gasPrice: bigint; cost: bigint }> {
  const request = activationBatchRequest(b);
  if (!request) throw new SafeError("invalid_state", "Nothing to send");
  const client = publicClientFor(b.chainId);
  const from = relayerFrom();
  let estimate: bigint;
  let gasPrice: bigint;
  let balance: bigint;
  try {
    [estimate, gasPrice, balance] = await Promise.all([
      client.estimateGas({ account: from, to: request.to, data: request.data }),
      client.getGasPrice(),
      client.getBalance({ address: from }),
    ]);
  } catch (e) {
    if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) {
      throw new SafeError("tx_reverted", "The activation batch would revert");
    }
    throw new SafeError("relayer_failed", `Gas estimate failed: ${message(e)}`);
  }
  const gas = (estimate * GAS_BUFFER_NUM) / GAS_BUFFER_DEN;
  if (gas > ACTIVATION_GAS_CAP) {
    throw new SafeError("invalid_state", `Activation needs ${gas} gas, above the cap of ${ACTIVATION_GAS_CAP}`);
  }
  const cost = (gas * gasPrice * COST_MARGIN_NUM) / COST_MARGIN_DEN;
  if (balance < cost) {
    throw new SafeError("relayer_no_gas", `Relayer holds ${balance} wei, needs ${cost}`);
  }
  return { gas, gasPrice, cost };
}

/**
 * Broadcast the batch. Returns its hash once the node accepted it; throws
 * relayer_failed when it was not sent (it may still have reached a node if
 * the answer was lost: the next attempt reads the chain first).
 */
export async function sendActivationBatch(b: ActivationBatch, gas: bigint): Promise<Hex> {
  const request = activationBatchRequest(b);
  if (!request) throw new SafeError("invalid_state", "Nothing to send");
  try {
    const wallet = walletClientFor(b.chainId);
    return await wallet.sendTransaction({
      account: wallet.account,
      chain: wallet.chain,
      to: request.to,
      data: request.data,
      gas,
    });
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `Activation not sent: ${message(e)}`);
  }
}

export type BroadcastOutcome = "success" | "reverted" | "pending" | "unknown";

/**
 * What became of a broadcast: mined (success / reverted), still known to the
 * node (pending), or unknown to it. `waitMs` 0 looks once without waiting.
 */
export async function broadcastOutcome(
  chainId: number,
  txHash: Hex,
  waitMs = RECEIPT_WAIT_MS,
): Promise<BroadcastOutcome> {
  const client = publicClientFor(chainId);
  try {
    const receipt =
      waitMs > 0
        ? await client.waitForTransactionReceipt({ hash: txHash, timeout: waitMs })
        : await client.getTransactionReceipt({ hash: txHash });
    return receipt.status === "success" ? "success" : "reverted";
  } catch (e) {
    // Not mined (yet) is answered below; any other failure (network, node
    // trouble) says nothing, so the transaction counts as possibly pending.
    if (!isNamed(e, ["TransactionReceiptNotFoundError", "WaitForTransactionReceiptTimeoutError"])) {
      return "pending";
    }
  }
  try {
    const tx = await client.getTransaction({ hash: txHash });
    return tx ? "pending" : "unknown";
  } catch (e) {
    return isNamed(e, ["TransactionNotFoundError"]) ? "unknown" : "pending";
  }
}

function isNamed(e: unknown, names: string[]): boolean {
  if (!(e instanceof BaseError)) return false;
  return Boolean(e.walk((x) => names.includes((x as Error).name)));
}
