// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import {
  BaseError,
  ContractFunctionRevertedError,
  RpcRequestError,
  decodeAbiParameters,
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiItem,
  toEventSelector,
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
import { safeProxyCreationCodeFor, sortSafeOwners } from "@/services/safe/safe-address";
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
  decodeMultiSendCallOnly,
  encodeMultiSendCallOnly,
  safeSetupData,
  sameAddress,
  type SafeCall,
} from "@/services/safe/safe-tx";
import {
  EMPTY_CODE_HASH,
  SAFE_PROXY_RUNTIME_CODE_HASH,
  freshSafeStorageRoot,
} from "@/services/safe/storage-root";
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
/** Relayer sends one activation may spend in all (bounds the gas a failing activation can burn). */
export const MAX_ACTIVATION_BROADCASTS = 5;
const GAS_BUFFER_NUM = BigInt(12);
const GAS_BUFFER_DEN = BigInt(10);
// Balance must cover gas × price × 1.5 (a margin for a price rise).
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

/**
 * The founding Safe's setup initializer, owners ascending: the order La Caisse
 * deploys with and safe-address.ts proves (safeAddressFor).
 */
export function foundingInitializer(chainId: number, founding: OwnerSet): Hex {
  return safeSetupData({
    owners: sortSafeOwners(founding.owners),
    threshold: BigInt(founding.threshold),
    fallbackHandler: safeContractsFor(chainId).fallbackHandler,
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

const factoryCodeChecked = new Set<number>();

/**
 * The proxy factory on `chainId` answers the creation code pinned in
 * config.ts (safe-address.ts keeps the bytes), as deploySafe requires: the
 * address of a Safe it creates is then the one safeAddressFor computes. A
 * factory answering other code is refused (config). Remembered per process
 * once it matched.
 */
export async function assertProxyFactoryCode(chainId: number): Promise<void> {
  if (factoryCodeChecked.has(chainId)) return;
  let live: Hex;
  try {
    live = await publicClientFor(chainId).readContract({
      address: safeContractsFor(chainId).proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "proxyCreationCode",
    });
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `proxyCreationCode read failed: ${message(e)}`);
  }
  if (keccak256(live) !== keccak256(safeProxyCreationCodeFor(chainId))) {
    throw new SafeError("config", `The proxy factory on chain ${chainId} returns unexpected creation code`);
  }
  factoryCodeChecked.add(chainId);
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
export async function ownerCodeKind(chainId: number, address: Address, blockNumber?: bigint): Promise<CodeKind> {
  try {
    return codeKind(await publicClientFor(chainId).getCode({ address: getAddress(address), ...(blockNumber !== undefined ? { blockNumber } : {}) }));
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
 * Sign the batch locally with the relayer key. Nothing leaves the process:
 * the caller stores `hash` (keccak256 of the raw transaction, what the chain
 * will know it by) before anything is sent.
 */
export async function signActivationBatch(b: ActivationBatch, gas: bigint): Promise<{ raw: Hex; hash: Hex }> {
  const request = activationBatchRequest(b);
  if (!request) throw new SafeError("invalid_state", "Nothing to send");
  try {
    const wallet = walletClientFor(b.chainId);
    const prepared = await wallet.prepareTransactionRequest({
      account: wallet.account,
      chain: wallet.chain,
      to: request.to,
      data: request.data,
      gas,
    });
    const raw = await wallet.signTransaction(prepared as never);
    return { raw, hash: keccak256(raw) };
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `Activation not signed: ${message(e)}`);
  }
}

/**
 * Hand a signed transaction to the node. "refused": the node answered with
 * an error (it may still know the hash, e.g. "already known": the caller
 * asks by hash before deciding). "unclear": no answer (timeout, connection):
 * it may have been taken.
 */
export async function sendRawActivation(chainId: number, raw: Hex): Promise<"sent" | "refused" | "unclear"> {
  try {
    await publicClientFor(chainId).sendRawTransaction({ serializedTransaction: raw });
    return "sent";
  } catch (e) {
    const answered = e instanceof BaseError && Boolean(e.walk((x) => x instanceof RpcRequestError));
    console.warn("[safe-celo] raw send", answered ? "refused" : "unclear", message(e));
    return answered ? "refused" : "unclear";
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

// ---------------------------------------------------------------------------
// Whose Safe is it? (proofs P1 and P2)
// ---------------------------------------------------------------------------
//
// A founding quorum can create the proxy and run its own transaction at nonce
// 0 before us. A delegatecall there can write anything into the Safe's
// storage: a module that getModulesPaginated does not list, any owners, the
// nonce back to 0. No read of the Safe's state can tell. Two things can:
//  P1  our own broadcast, mined with success, whose calldata (read back from
//      the chain by its hash) is our batch with createProxyWithNonce of the
//      founding setup: the creation succeeding proves nothing was there, and
//      the update in the same transaction is then the first one.
//  P2  the address's log history. The proxy is created with our initializer
//      (CREATE2 commits to it: no setup delegatecall, no module, canonical
//      handler), so until a first execution it runs genuine SafeL2 1.4.1 code,
//      and SafeL2.execTransaction emits SafeMultiSigTransaction BEFORE it runs
//      the inner call. Logs cannot be removed, so the first one is authentic
//      whatever ran later. Modules (logged too) need a first execution to be
//      enabled. No execution log: fresh. First one at nonce 0 with exactly our
//      update's fields: ours (with safeTxGas 0 a failing inner call reverts the
//      whole transaction, log included). Anything else: taken.

export const SAFE_L2_EVENTS = [
  parseAbiItem("event SafeSetup(address indexed initiator, address[] owners, uint256 threshold, address initializer, address fallbackHandler)"),
  parseAbiItem("event SafeMultiSigTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures, bytes additionalInfo)"),
  parseAbiItem("event SafeReceived(address indexed sender, uint256 value)"),
  parseAbiItem("event ApproveHash(bytes32 indexed approvedHash, address indexed owner)"),
] as const;
const [SAFE_SETUP, SAFE_MULTISIG_TX, SAFE_RECEIVED, APPROVE_HASH] = SAFE_L2_EVENTS.map((e) => toEventSelector(e));
// Emitted by genuine code without running anything in the Safe's context.
const HARMLESS = new Set([SAFE_RECEIVED, APPROVE_HASH].map((t) => t.toLowerCase()));

export type HistoryLog = {
  topics: readonly Hex[];
  data: Hex;
  blockNumber: bigint | null;
  logIndex: number | null;
  transactionHash: Hex | null;
};

export type HistoryVerdict =
  | { kind: "fresh" }
  | { kind: "ours"; txHash: Hex }
  | { kind: "taken"; reason: string }
  | { kind: "incomplete"; reason: string };

function sameSafeTxFields(a: SafeTx, b: SafeTx): boolean {
  return (
    sameAddress(a.to, b.to) &&
    a.value === b.value &&
    a.data.toLowerCase() === b.data.toLowerCase() &&
    a.operation === b.operation &&
    a.safeTxGas === b.safeTxGas &&
    a.baseGas === b.baseGas &&
    a.gasPrice === b.gasPrice &&
    sameAddress(a.gasToken, b.gasToken) &&
    sameAddress(a.refundReceiver, b.refundReceiver)
  );
}

/**
 * P2 on a complete log history of the Safe's address (any order; sorted
 * here). `intended` is our owner update, null for one click (then any
 * execution means taken). The history must contain the creation
 * (SafeSetup), or it is incomplete.
 *
 * Known limitation (L5, not handled on purpose): only the CURRENT update
 * counts as ours. If an earlier update's signatures became public (our batch
 * reverted on chain), the signers then changed and someone ran that older
 * update first, the address shows as taken for good, although no foreign
 * code ran. Accepting older updates would widen what we trust for a very
 * unlikely way of being blocked.
 */
export function classifyCeloHistory(a: { logs: HistoryLog[]; intended: SafeTx | null }): HistoryVerdict {
  if (a.logs.some((l) => l.blockNumber === null || l.logIndex === null)) {
    return { kind: "incomplete", reason: "pending logs" };
  }
  const logs = [...a.logs].sort((x, y) =>
    x.blockNumber! === y.blockNumber! ? x.logIndex! - y.logIndex! : x.blockNumber! < y.blockNumber! ? -1 : 1,
  );
  const start = logs.findIndex((l) => l.topics[0]?.toLowerCase() === SAFE_SETUP.toLowerCase());
  if (start < 0) return { kind: "incomplete", reason: "the creation is not in the history" };
  for (const log of logs.slice(start + 1)) {
    const topic = log.topics[0]?.toLowerCase() ?? "";
    if (HARMLESS.has(topic)) continue;
    if (topic !== SAFE_MULTISIG_TX.toLowerCase()) return { kind: "taken", reason: `first event ${topic.slice(0, 10)}` };
    try {
      const { args } = decodeEventLog({ abi: [SAFE_L2_EVENTS[1]], topics: log.topics as [Hex, ...Hex[]], data: log.data });
      const [nonce] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "address" }, { type: "uint256" }],
        args.additionalInfo,
      );
      const executed: SafeTx = {
        to: getAddress(args.to),
        value: args.value,
        data: args.data,
        operation: args.operation === 1 ? 1 : 0,
        safeTxGas: args.safeTxGas,
        baseGas: args.baseGas,
        gasPrice: args.gasPrice,
        gasToken: getAddress(args.gasToken),
        refundReceiver: getAddress(args.refundReceiver),
        nonce,
      };
      if (args.operation > 1) return { kind: "taken", reason: "unknown operation" };
      if (a.intended && nonce === BigInt(0) && sameSafeTxFields(executed, a.intended) && log.transactionHash) {
        return { kind: "ours", txHash: log.transactionHash };
      }
      return { kind: "taken", reason: "the first transaction is not ours" };
    } catch {
      return { kind: "taken", reason: "unreadable first transaction" };
    }
  }
  return { kind: "fresh" };
}

/**
 * P1: `tx` is our activation batch: from our relayer to MultiSendCallOnly,
 * with createProxyWithNonce of the founding setup and, when signers changed,
 * execTransaction of exactly our update after it.
 */
export function isOurActivationCalldata(a: {
  chainId: number;
  tx: { from: Address; to: Address | null; input: Hex };
  relayer: Address;
  safeAddress: Address;
  founding: OwnerSet;
  saltNonce: bigint;
  intended: SafeTx | null;
}): boolean {
  if (!a.tx.to || !sameAddress(a.tx.to, multiSendCallOnlyFor(a.chainId)) || !sameAddress(a.tx.from, a.relayer)) {
    return false;
  }
  let calls: ReturnType<typeof decodeMultiSendCallOnly>;
  try {
    calls = decodeMultiSendCallOnly(a.tx.input);
  } catch {
    return false;
  }
  if (calls.some((c) => c.operation !== 0 || c.value !== BigInt(0))) return false;
  const contracts = safeContractsFor(a.chainId);
  const create = encodeFunctionData({
    abi: SAFE_PROXY_FACTORY_ABI,
    functionName: "createProxyWithNonce",
    args: [contracts.singleton, foundingInitializer(a.chainId, a.founding), a.saltNonce],
  }).toLowerCase();
  const createAt = calls.findIndex((c) => sameAddress(c.to, contracts.proxyFactory) && c.data.toLowerCase() === create);
  if (createAt < 0) return false;
  if (!a.intended) return true;
  return calls.slice(createAt + 1).some((c) => {
    if (!sameAddress(c.to, a.safeAddress)) return false;
    try {
      const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: c.data });
      if (functionName !== "execTransaction") return false;
      const [to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver] = args;
      return sameSafeTxFields(
        { to, value, data, operation: operation === 1 ? 1 : 0, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce: BigInt(0) },
        a.intended!,
      ) && operation <= 1;
    } catch {
      return false;
    }
  });
}

/** A broadcast as the chain has it: outcome, and the transaction when it is known. */
export async function readBroadcast(
  chainId: number,
  txHash: Hex,
): Promise<{ outcome: BroadcastOutcome; tx: { from: Address; to: Address | null; input: Hex } | null }> {
  const outcome = await broadcastOutcome(chainId, txHash, 0);
  if (outcome !== "success" && outcome !== "reverted") return { outcome, tx: null };
  try {
    const tx = await publicClientFor(chainId).getTransaction({ hash: txHash });
    return { outcome, tx: { from: getAddress(tx.from), to: tx.to ? getAddress(tx.to) : null, input: tx.input } };
  } catch (e) {
    throw new SafeError("relayer_failed", `Broadcast read failed: ${message(e)}`);
  }
}

// Log reading. Ranges an RPC refuses are split; the whole history is read or
// none of it counts.
const MAX_LOG_REQUESTS = 400;
// Kept only once the SafeSetup event was found in that block (a lagging node
// or a reorg could give a block that is too late).
const creationBlocks = new Map<string, bigint>();

/** The first block at whose end `address` has code (binary search on historical getCode); null if that cannot be read. */
async function creationBlock(chainId: number, address: Address, head: bigint): Promise<bigint | null> {
  const cached = creationBlocks.get(`${chainId}:${address.toLowerCase()}`);
  if (cached !== undefined) return cached;
  const client = publicClientFor(chainId);
  let lo = BigInt(0);
  let hi = head;
  try {
    while (lo < hi) {
      const mid = (lo + hi) / BigInt(2);
      const code = await client.getCode({ address, blockNumber: mid });
      if (code && code !== "0x") hi = mid;
      else lo = mid + BigInt(1);
    }
  } catch {
    return null;
  }
  return lo;
}

/** The head block of `chainId`: every read of one decision refers to it. */
export async function headBlock(chainId: number): Promise<bigint> {
  try {
    return await publicClientFor(chainId).getBlockNumber();
  } catch (e) {
    throw new SafeError("relayer_failed", `Block number read failed: ${message(e)}`);
  }
}

export type StorageProof = "absent" | "fresh" | "used" | "unavailable";

/** The codeHash (and storageHash) geth-style nodes give in eth_getProof for an account that does not exist. */
const ZERO_HASH = `0x${"0".repeat(64)}`;

/**
 * "fresh" by storage root: one eth_getProof(address, []) at `blockNumber`.
 * The account must hold SafeProxy 1.4.1's runtime code and its storageHash
 * must be the root of exactly the founding setup's storage (storage-root.ts),
 * which a hidden module, a guard, an approved hash still set or other owners
 * would change. It is the storage now, not a proof that nothing ever ran: an
 * execution undone to zero slots, the nonce included, gives the same root
 * (the caller reads the logs for that). No code: "absent" (codeHash
 * keccak(""), or all-zero for a missing account once eth_getCode at that
 * block shows no code). Code, but another root or code: "used" (never
 * fresh; the logs decide between ours and taken).
 * "unavailable": the node does not answer eth_getProof (the caller falls
 * back to the log rule).
 */
export async function proveFoundingStorage(a: {
  chainId: number;
  address: Address;
  founding: OwnerSet;
  blockNumber: bigint;
}): Promise<StorageProof> {
  let proof: { codeHash: Hex; storageHash: Hex };
  try {
    proof = await publicClientFor(a.chainId).getProof({ address: getAddress(a.address), storageKeys: [], blockNumber: a.blockNumber });
  } catch (e) {
    console.warn("[safe-celo] eth_getProof not answered, using the log rule", message(e));
    return "unavailable";
  }
  const codeHash = proof.codeHash.toLowerCase();
  if (codeHash === EMPTY_CODE_HASH) return "absent";
  // A missing account: geth-style nodes answer an all-zero codeHash (and
  // storageHash) instead of keccak(""). The code at the same block decides;
  // a failed read throws relayer_failed (cannot verify), never "fresh".
  if (codeHash === ZERO_HASH) {
    return (await ownerCodeKind(a.chainId, a.address, a.blockNumber)) === "none" ? "absent" : "used";
  }
  if (codeHash !== SAFE_PROXY_RUNTIME_CODE_HASH) return "used";
  const c = safeContractsFor(a.chainId);
  const fresh = freshSafeStorageRoot({
    singleton: c.singleton,
    owners: a.founding.owners,
    threshold: a.founding.threshold,
    fallbackHandler: c.fallbackHandler,
  });
  return proof.storageHash.toLowerCase() === fresh.toLowerCase() ? "fresh" : "used";
}

export async function readSafeHistory(
  chainId: number,
  address: Address,
  range: { toBlock?: bigint; fromBlock?: bigint } = {},
): Promise<HistoryLog[]> {
  const client = publicClientFor(chainId);
  const safe = getAddress(address);
  let requests = 0;
  const incomplete = (why: string) => new SafeError("celo_unverified", `Celo history not readable completely: ${why}`);
  try {
    const head = range.toBlock ?? (await client.getBlockNumber());
    const from = range.fromBlock ?? (await creationBlock(chainId, safe, head)) ?? BigInt(0);
    const out: HistoryLog[] = [];
    const queue: [bigint, bigint][] = [[from, head]];
    while (queue.length > 0) {
      const [lo, hi] = queue.shift()!;
      if (++requests > MAX_LOG_REQUESTS) throw incomplete("too many requests");
      try {
        const logs = await client.getLogs({ address: safe, fromBlock: lo, toBlock: hi });
        for (const l of logs) {
          out.push({ topics: l.topics, data: l.data, blockNumber: l.blockNumber, logIndex: l.logIndex, transactionHash: l.transactionHash });
        }
      } catch (e) {
        if (lo === hi) throw incomplete(message(e));
        const hint = /max block range (\d+)/i.exec(message(e) + " " + (e instanceof BaseError ? (e.details ?? "") : ""));
        const size = hint ? BigInt(hint[1]) : (hi - lo + BigInt(1)) / BigInt(2);
        if (size <= BigInt(0)) throw incomplete(message(e));
        const parts: [bigint, bigint][] = [];
        for (let b = lo; b <= hi; b += size) parts.push([b, b + size - BigInt(1) > hi ? hi : b + size - BigInt(1)]);
        if (requests + parts.length > MAX_LOG_REQUESTS) throw incomplete("range too large for this node");
        queue.unshift(...parts);
      }
    }
    if (range.fromBlock === undefined && from > BigInt(0)) {
      const setupAt = out.some((l) => l.blockNumber === from && l.topics[0]?.toLowerCase() === SAFE_SETUP.toLowerCase());
      if (setupAt) creationBlocks.set(`${chainId}:${safe.toLowerCase()}`, from);
    }
    return out;
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw incomplete(message(e));
  }
}
