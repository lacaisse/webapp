// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeEventTopics,
  getAddress,
  hexToBigInt,
  InsufficientFundsError,
  http,
  keccak256,
  parseEventLogs,
  toHex,
  type Chain,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { celo, gnosis } from "viem/chains";

import { alchemyNetwork, localChainRpcUrl } from "@/services/alchemy/client";
import {
  ERC1271_ABI,
  ERC1271_MAGIC_VALUE,
  SAFE_ABI,
  SAFE_PROXY_FACTORY_ABI,
  SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
} from "@/services/safe/abi";
import { CELO_CHAIN_ID, safeContractsFor, safePasskeyContractsFor } from "@/services/safe/config";
import { redactRpcKey } from "@/services/safe/redact";
import { safeProxyCreationCodeFor } from "@/services/safe/safe-address";
import { predictSafeAddress, safeSetupData } from "@/services/safe/safe-tx";
import { derivePasskeySignerAddress, passkeySignerInitCode } from "@/services/safe/signer-address";
import { SafeError, isSafeError, type Address, type Hex, type SafeTx } from "@/services/safe/types";

// Chain I/O for the Safe feature, through La Caisse's relayer EOA
// (`SAFE_RELAYER_PRIVATE_KEY`, funded with xDAI on Gnosis
// and CELO on Celo). The relayer deploys Safes
// and broadcasts fully-signed `execTransaction` calls; it is never a Safe
// owner, so it can't move funds on its own — it only pays gas.
// RPC is Alchemy (`ALCHEMY_API_KEY`), same endpoint as services/alchemy.
// Module map: services/safe/config.ts.
//
// Errors are SafeError. When a tx was broadcast, the error carries its hash
// as a `txHash` property — read it with `errorTxHash(e)` to persist it.
//
// Nonces: viem fetches the relayer's pending nonce per send. Two sends racing
// (the cron and an operator action at the same moment) can collide on a nonce;
// the loser fails with relayer_failed before broadcast and is retried by the
// caller. Acceptable for v1's volume; a per-relayer lock would fix it.

const CHAIN_BY_ID: Record<number, Chain> = {
  100: gnosis,
  42220: celo,
};

const RECEIPT_TIMEOUT_MS = 90_000;
// execTransaction with safeTxGas 0 forwards (almost) all remaining gas to the
// inner call, so a bare estimate can be marginal under the 63/64 rule.
const GAS_BUFFER_NUM = BigInt(12);
const GAS_BUFFER_DEN = BigInt(10);
// Hard ceiling on the gas the relayer will attach to one execTransaction. A
// Safe transfer or owner change needs well under 300k; a Safe whose inner
// call wants millions of gas is draining the shared relayer, not paying a
// bill (review S11). Exported for the tests.
export const EXEC_GAS_CAP = BigInt(1_500_000);

// Revert reasons of Safe 1.4.1 (GSxxx codes) worth explaining to operators.
const SAFE_REVERT_REASONS: Record<string, string> = {
  GS001: "threshold not set",
  GS010: "not enough gas to execute the Safe transaction",
  GS013: "the transaction's inner call failed",
  GS020: "signatures data too short",
  GS021: "invalid contract signature location",
  GS022: "invalid contract signature location",
  GS023: "invalid contract signature location",
  GS024: "invalid contract signature",
  GS025: "hash not approved",
  GS026: "invalid owner provided (signer not an owner, or signatures out of order)",
  GS031: "method can only be called from this contract",
};

export type SafeErrorWithTxHash = SafeError & { txHash?: Hex };

function withTxHash(err: SafeError, txHash: Hex): SafeErrorWithTxHash {
  return Object.assign(err, { txHash });
}

/** The broadcast tx hash attached to a relayer error, if one was sent. */
export function errorTxHash(e: unknown): Hex | null {
  if (typeof e !== "object" || e === null) return null;
  const h = (e as { txHash?: unknown }).txHash;
  return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h as Hex) : null;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function relayerKey(): Hex | null {
  const raw = process.env.SAFE_RELAYER_PRIVATE_KEY?.trim();
  if (!raw) return null;
  const hex = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return `0x${hex}`;
}

export function isRelayerConfigured(): boolean {
  return relayerKey() !== null;
}

export function relayerAddress(): Address | null {
  const key = relayerKey();
  return key ? privateKeyToAccount(key).address : null;
}

function requireRelayerAccount(): PrivateKeyAccount {
  const key = relayerKey();
  if (!key) {
    throw new SafeError(
      "relayer_not_configured",
      "SAFE_RELAYER_PRIVATE_KEY is not set (or is not a 32-byte hex key)",
    );
  }
  return privateKeyToAccount(key);
}

function chainFor(chainId: number): Chain {
  const chain = CHAIN_BY_ID[chainId];
  if (!chain) {
    throw new SafeError("unsupported_chain", `No chain config for chainId ${chainId}`);
  }
  return chain;
}

function rpcUrl(chainId: number): string {
  const network = alchemyNetwork(chainId);
  if (!network) {
    throw new SafeError("unsupported_chain", `No Alchemy network for chainId ${chainId}`);
  }
  let local: string | null;
  try {
    local = localChainRpcUrl(chainId);
  } catch (e) {
    throw new SafeError("config", (e as Error).message);
  }
  if (local) return local;
  const key = process.env.ALCHEMY_API_KEY;
  if (!key) throw new SafeError("config", "ALCHEMY_API_KEY is not set");
  return `https://${network}.g.alchemy.com/v2/${key}`;
}

export function publicClientFor(chainId: number): PublicClient {
  return createPublicClient({ chain: chainFor(chainId), transport: http(rpcUrl(chainId)) });
}

export function walletClientFor(chainId: number) {
  return createWalletClient({
    account: requireRelayerAccount(),
    chain: chainFor(chainId),
    transport: http(rpcUrl(chainId)),
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Relayer native balance (xDAI, CELO) in wei. */
export async function relayerBalance(chainId: number): Promise<bigint> {
  const account = requireRelayerAccount();
  return publicClientFor(chainId).getBalance({ address: account.address });
}

async function hasCode(client: PublicClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return !!code && code !== "0x";
}

export async function readSafeState(a: {
  chainId: number;
  safeAddress: Address;
}): Promise<{ deployed: boolean; owners: Address[]; threshold: number; nonce: number }> {
  const client = publicClientFor(a.chainId);
  const address = getAddress(a.safeAddress);
  if (!(await hasCode(client, address))) {
    return { deployed: false, owners: [], threshold: 0, nonce: 0 };
  }
  const [owners, threshold, nonce] = await Promise.all([
    client.readContract({ address, abi: SAFE_ABI, functionName: "getOwners" }),
    client.readContract({ address, abi: SAFE_ABI, functionName: "getThreshold" }),
    client.readContract({ address, abi: SAFE_ABI, functionName: "nonce" }),
  ]);
  return {
    deployed: true,
    owners: owners.map((o) => getAddress(o)),
    threshold: Number(threshold),
    nonce: Number(nonce),
  };
}

// Safe 1.4.1 storage slots (Safe.sol / GuardManager.sol / FallbackManager.sol):
//   slot 0                    singleton (the implementation the proxy delegates to)
//   keccak256("guard_manager.guard.address")
//   keccak256("fallback_manager.handler.address")
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const FALLBACK_HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
const MODULES_PAGE = BigInt(10);

export type SafeConfig = {
  singleton: Address;
  fallbackHandler: Address;
  guard: Address;
  modules: Address[];
};

function addressFromSlot(word: Hex): Address {
  return getAddress(`0x${word.slice(-40)}`);
}

/**
 * What the Safe is wired to besides owners and threshold: its singleton,
 * fallback handler, guard and enabled modules. A module can execute without
 * any signature (CitizenPay's CommunityModule does), a guard can block or
 * filter executions, a swapped singleton is a different contract altogether
 * — none of which `getOwners()` shows. Sync compares this to the canonical
 * 1.4.1 setup (review S6).
 */
export async function readSafeConfig(a: {
  chainId: number;
  safeAddress: Address;
}): Promise<SafeConfig> {
  const client = publicClientFor(a.chainId);
  const address = getAddress(a.safeAddress);
  const [singletonWord, guardWord, handlerWord, modulesPage] = await Promise.all([
    client.getStorageAt({ address, slot: "0x0" }),
    client.getStorageAt({ address, slot: GUARD_SLOT }),
    client.getStorageAt({ address, slot: FALLBACK_HANDLER_SLOT }),
    client.readContract({
      address,
      abi: SAFE_ABI,
      functionName: "getModulesPaginated",
      args: [SENTINEL_MODULES, MODULES_PAGE],
    }),
  ]);
  const word = (w: Hex | undefined): Hex => (w && w !== "0x" ? w : (`0x${"0".repeat(64)}` as Hex));
  return {
    singleton: addressFromSlot(word(singletonWord)),
    guard: addressFromSlot(word(guardWord)),
    fallbackHandler: addressFromSlot(word(handlerWord)),
    modules: modulesPage[0].map((m) => getAddress(m)),
  };
}

/**
 * Human list of what differs from a canonical Safe 1.4.1 with no module and
 * no guard, or null when everything is as deployed. Pure.
 */
export function describeSafeConfigDrift(chainId: number, config: SafeConfig): string | null {
  const canonical = safeContractsFor(chainId);
  const drift: string[] = [];
  if (!sameAddress(config.singleton, canonical.singleton)) {
    drift.push(`singleton ${config.singleton} (expected ${canonical.singleton})`);
  }
  if (!sameAddress(config.guard, ZERO)) drift.push(`guard ${config.guard}`);
  if (config.modules.length > 0) drift.push(`module(s) ${config.modules.join(", ")}`);
  if (!sameAddress(config.fallbackHandler, canonical.fallbackHandler)) {
    drift.push(`fallback handler ${config.fallbackHandler} (expected ${canonical.fallbackHandler})`);
  }
  return drift.length === 0 ? null : drift.join("; ");
}

const ZERO: Address = "0x0000000000000000000000000000000000000000";
const SENTINEL_MODULES: Address = "0x0000000000000000000000000000000000000001";
const sameAddress = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();

// How far back findSafeExecution scans for the Safe's execution events.
// Gnosis mines ~17k blocks a day, Celo 86,400 (one a second); the cron
// reconciles every 2 minutes, so a week (Gnosis) and three and a half days
// (Celo, 30 requests at most) cover any realistic gap. Alchemy caps an eth_getLogs call at 10 000
// blocks (-32600 "You can make eth_getLogs requests with up to a 10000 block
// range"), so the window is walked in chunks of that size, newest first: the
// execution we are looking for is almost always in the latest chunk.
const EXECUTION_LOOKBACK_BLOCKS = BigInt(120_000);
const CELO_EXECUTION_LOOKBACK_BLOCKS = BigInt(300_000);
export const EXECUTION_SCAN_CHUNK_BLOCKS = BigInt(10_000);

/**
 * Chain-only answer to "did this SafeTx execute?": the Safe emits
 * ExecutionSuccess / ExecutionFailure with the safeTxHash as indexed topic.
 * Independent of the Transaction Service, so a lost receipt or bookkeeping
 * failure can be reconciled from the chain alone. Null when no event is
 * found in the lookback window. One eth_getLogs call per chunk carries both
 * events (two topic-0 alternatives, the hash as topic 1).
 */
export async function findSafeExecution(a: {
  chainId: number;
  safeAddress: Address;
  safeTxHash: Hex;
}): Promise<{ txHash: Hex; success: boolean; blockNumber: bigint } | null> {
  const client = publicClientFor(a.chainId);
  const address = getAddress(a.safeAddress);
  const latest = await client.getBlockNumber();
  const lookback = a.chainId === CELO_CHAIN_ID ? CELO_EXECUTION_LOOKBACK_BLOCKS : EXECUTION_LOOKBACK_BLOCKS;
  const floor = latest >= lookback ? latest - lookback + BigInt(1) : BigInt(0);
  const [successTopic, hashTopic] = encodeEventTopics({
    abi: SAFE_ABI,
    eventName: "ExecutionSuccess",
    args: { txHash: a.safeTxHash },
  });
  const [failureTopic] = encodeEventTopics({ abi: SAFE_ABI, eventName: "ExecutionFailure" });
  if (!successTopic || !failureTopic || !hashTopic) {
    throw new SafeError("config", "Execution events missing from SAFE_ABI");
  }

  let toBlock = latest;
  while (toBlock >= floor) {
    const span = EXECUTION_SCAN_CHUNK_BLOCKS - BigInt(1);
    const fromBlock = toBlock - span > floor ? toBlock - span : floor;
    const logs = await client.request({
      method: "eth_getLogs",
      params: [
        {
          address,
          topics: [[successTopic, failureTopic], hashTopic],
          fromBlock: toHex(fromBlock),
          toBlock: toHex(toBlock),
        },
      ],
    });
    const found = logs
      .filter((l) => l.blockNumber !== null && l.transactionHash !== null)
      .map((l) => ({
        txHash: l.transactionHash as Hex,
        success: l.topics[0] === successTopic,
        blockNumber: hexToBigInt(l.blockNumber as Hex),
      }))
      .sort((x, y) => (x.blockNumber < y.blockNumber ? -1 : x.blockNumber > y.blockNumber ? 1 : 0));
    if (found[0]) return found[0];
    if (fromBlock === BigInt(0)) break;
    toBlock = fromBlock - BigInt(1);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------

/**
 * Deploy a Safe 1.4.1 proxy (SafeL2 singleton, CompatibilityFallbackHandler)
 * via SafeProxyFactory.createProxyWithNonce. Idempotent for a crash after the
 * deployment mined: if the predicted address already has code, it returns it
 * with txHash "0x" and sends nothing. (If a previous send is still pending,
 * a re-run sends a second create that reverts on the CREATE2 collision —
 * tx_reverted, harmless; the next sync sees the Safe deployed.)
 */
export async function deploySafe(a: {
  chainId: number;
  owners: Address[];
  threshold: number;
  saltNonce: bigint;
}): Promise<{ address: Address; txHash: Hex }> {
  if (a.owners.length === 0 || a.threshold < 1 || a.threshold > a.owners.length) {
    throw new SafeError(
      "invalid_state",
      `Invalid Safe setup: ${a.threshold}-of-${a.owners.length}`,
    );
  }
  const contracts = safeContractsFor(a.chainId);
  const client = publicClientFor(a.chainId);
  const wallet = walletClientFor(a.chainId);

  const initializer = safeSetupData({
    owners: a.owners,
    threshold: BigInt(a.threshold),
    fallbackHandler: contracts.fallbackHandler,
  });
  // The address is computed from the creation code kept in the repo (pinned
  // by hash in config.ts); a factory answering other code is refused.
  const proxyCreationCode = safeProxyCreationCodeFor(a.chainId);
  let liveCode: Hex;
  try {
    liveCode = await client.readContract({
      address: contracts.proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "proxyCreationCode",
    });
  } catch (e) {
    throw new SafeError("relayer_failed", `Proxy creation code not read: ${shortMessage(e)}`, { cause: e });
  }
  if (keccak256(liveCode) !== keccak256(proxyCreationCode)) {
    throw new SafeError("config", `The proxy factory on chain ${a.chainId} returns unexpected creation code`);
  }
  const predicted = predictSafeAddress({
    proxyFactory: contracts.proxyFactory,
    singleton: contracts.singleton,
    initializer,
    saltNonce: a.saltNonce,
    proxyCreationCode,
  });
  if (await hasCode(client, predicted)) {
    return { address: predicted, txHash: "0x" };
  }

  let txHash: Hex;
  try {
    txHash = await wallet.writeContract({
      address: contracts.proxyFactory,
      abi: SAFE_PROXY_FACTORY_ABI,
      functionName: "createProxyWithNonce",
      args: [contracts.singleton, initializer, a.saltNonce],
    });
  } catch (e) {
    throw new SafeError("relayer_failed", `Safe deployment not sent: ${shortMessage(e)}`, {
      cause: e,
    });
  }

  const receipt = await waitForReceipt(client, txHash, "Safe deployment");
  if (receipt.status !== "success") {
    throw withTxHash(
      new SafeError("tx_reverted", `Safe deployment reverted (tx ${txHash})`),
      txHash,
    );
  }
  const created = parseEventLogs({
    abi: SAFE_PROXY_FACTORY_ABI,
    eventName: "ProxyCreation",
    logs: receipt.logs.filter(
      (l) => l.address.toLowerCase() === contracts.proxyFactory.toLowerCase(),
    ),
  });
  const proxy = created[0]?.args.proxy;
  if (!proxy || getAddress(proxy) !== predicted) {
    throw withTxHash(
      new SafeError(
        "relayer_failed",
        `ProxyCreation ${proxy ?? "missing"} does not match predicted ${predicted} (tx ${txHash})`,
      ),
      txHash,
    );
  }
  return { address: predicted, txHash };
}

// ---------------------------------------------------------------------------
// Passkey signer contracts (Safe passkey module v0.2.1)
// ---------------------------------------------------------------------------

/**
 * Whether `address` has code on chain (a deployed signer proxy, a Safe…).
 * An RPC failure is a relayer_failed error, never a "no".
 */
export async function hasContractCode(chainId: number, address: Address): Promise<boolean> {
  const code = await rpcRead("Code read", () =>
    publicClientFor(chainId).getCode({ address: getAddress(address) }),
  );
  return !!code && code !== "0x";
}

/**
 * The address SafeWebAuthnSignerFactory.createSigner deploys the proxy for
 * (x, y, verifiers) to: CREATE2 with salt 0, computed offline
 * (signer-address.ts), no RPC.
 */
export async function predictPasskeySignerAddress(a: {
  chainId: number;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Promise<Address> {
  return derivePasskeySignerAddress(a);
}

export type PasskeySignerCodeState = "absent" | "match" | "mismatch";

/**
 * What sits at a passkey signer's derived address: nothing, exactly the
 * runtime code the proxy's init code produces for (x, y, verifiers) (an
 * `eth_call` without `to` runs the init code and returns it), or anything
 * else. RPC failures throw relayer_failed.
 */
export async function passkeySignerCodeState(a: {
  chainId: number;
  address: Address;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Promise<PasskeySignerCodeState> {
  const client = publicClientFor(a.chainId);
  const code = await rpcRead("Code read", () => client.getCode({ address: getAddress(a.address) }));
  if (!code || code === "0x") return "absent";
  const initCode = passkeySignerInitCode(a);
  const expected = await rpcRead("Signer code simulation", async () => (await client.call({ data: initCode })).data);
  if (!expected || expected === "0x") {
    throw new SafeError("relayer_failed", "Signer code simulation returned no code");
  }
  return code.toLowerCase() === expected.toLowerCase() ? "match" : "mismatch";
}

/**
 * Deploy the member's signer proxy through the relayer. Idempotent: when
 * the derived address already holds the expected code nothing is sent
 * (txHash "0x"). Before anything is sent the factory must agree with the
 * offline address; after, the address must hold exactly the expected code,
 * else signer_mismatch. The proxy must exist before a Safe lists it as an
 * owner: a Safe deploys fine with a code-less owner address, but the first
 * signature would then fail GS024 (no contract to call).
 */
export async function deployPasskeySigner(a: {
  chainId: number;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Promise<{ address: Address; txHash: Hex }> {
  const { signerFactory } = safePasskeyContractsFor(a.chainId);
  const client = publicClientFor(a.chainId);
  const address = derivePasskeySignerAddress(a);
  const key = { chainId: a.chainId, address, x: a.x, y: a.y, verifiers: a.verifiers };

  const before = await passkeySignerCodeState(key);
  if (before === "match") return { address, txHash: "0x" };
  if (before === "mismatch") {
    throw new SafeError("signer_mismatch", `Unexpected code at signer address ${address}`);
  }
  const fromFactory = await rpcRead("Signer address read", () =>
    client.readContract({
      address: signerFactory,
      abi: SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
      functionName: "getSigner",
      args: [a.x, a.y, a.verifiers],
    }),
  );
  if (getAddress(fromFactory) !== address) {
    throw new SafeError(
      "signer_mismatch",
      `Signer factory answers ${getAddress(fromFactory)}, derived address is ${address}`,
    );
  }

  const wallet = walletClientFor(a.chainId);
  let txHash: Hex;
  try {
    txHash = await wallet.writeContract({
      address: signerFactory,
      abi: SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
      functionName: "createSigner",
      args: [a.x, a.y, a.verifiers],
    });
  } catch (e) {
    // On Celo the relayer pays in CELO: say so (relayer_no_gas), as the
    // execution path does, instead of "try again in a moment".
    const noFunds = e instanceof BaseError && Boolean(e.walk((x) => x instanceof InsufficientFundsError));
    throw new SafeError(
      noFunds && a.chainId === CELO_CHAIN_ID ? "relayer_no_gas" : "relayer_failed",
      `Signer deployment not sent: ${shortMessage(e)}`,
      { cause: e },
    );
  }
  const receipt = await waitForReceipt(client, txHash, "Signer deployment");
  if (receipt.status !== "success") {
    throw withTxHash(new SafeError("tx_reverted", `Signer deployment reverted (tx ${txHash})`), txHash);
  }
  let after: PasskeySignerCodeState;
  try {
    after = await passkeySignerCodeState(key);
  } catch (e) {
    throw isSafeError(e) ? withTxHash(e, txHash) : e;
  }
  if (after === "absent") {
    throw withTxHash(
      new SafeError("relayer_failed", `Signer deployment mined but ${address} has no code (tx ${txHash})`),
      txHash,
    );
  }
  if (after === "mismatch") {
    throw withTxHash(
      new SafeError("signer_mismatch", `Signer deployment mined but ${address} holds other code (tx ${txHash})`),
      txHash,
    );
  }
  return { address, txHash };
}

/** Run an RPC read; a failure becomes relayer_failed with the RPC key redacted. */
async function rpcRead<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `${what} failed: ${redactRpcKey(shortMessage(e))}`, { cause: e });
  }
}

/**
 * EIP-1271 check of a contract owner's signature over `hash`, the way the
 * Safe will judge it: `isValidSignature(bytes32, bytes)` on the owner must
 * answer the magic value. `signature` is the dynamic part alone (for a
 * passkey owner, the module's abi-encoded WebAuthn signature). False on a
 * wrong answer or a revert (a malformed blob makes the proxy revert);
 * relayer_failed only when the RPC itself fails.
 */
export async function verifyContractSignature(a: {
  chainId: number;
  owner: Address;
  hash: Hex;
  signature: Hex;
}): Promise<boolean> {
  const client = publicClientFor(a.chainId);
  try {
    const magic = await client.readContract({
      address: getAddress(a.owner),
      abi: ERC1271_ABI,
      functionName: "isValidSignature",
      args: [a.hash, a.signature],
    });
    return magic.toLowerCase() === ERC1271_MAGIC_VALUE;
  } catch (e) {
    if (isRevert(e)) return false;
    if (e instanceof BaseError && /returned no data/i.test(e.shortMessage)) return false;
    throw new SafeError("relayer_failed", `Signature check failed: ${shortMessage(e)}`, {
      cause: e,
    });
  }
}

/**
 * The same check before the signer's proxy exists: the signer factory's
 * `isValidSignatureForSigner` judges `dynamicPart` against (x, y, verifiers)
 * as the proxy at that address would. False on a wrong answer or a revert;
 * relayer_failed when the RPC fails (or the factory is not there).
 */
export async function verifyPasskeySignatureForSigner(a: {
  chainId: number;
  hash: Hex;
  dynamicPart: Hex;
  x: bigint;
  y: bigint;
  verifiers: bigint;
}): Promise<boolean> {
  const { signerFactory } = safePasskeyContractsFor(a.chainId);
  const client = publicClientFor(a.chainId);
  try {
    const magic = await client.readContract({
      address: signerFactory,
      abi: SAFE_WEBAUTHN_SIGNER_FACTORY_ABI,
      functionName: "isValidSignatureForSigner",
      args: [a.hash, a.dynamicPart, a.x, a.y, a.verifiers],
    });
    return magic.toLowerCase() === ERC1271_MAGIC_VALUE;
  } catch (e) {
    if (isRevert(e)) return false;
    throw new SafeError("relayer_failed", `Signature check failed: ${shortMessage(e)}`, {
      cause: e,
    });
  }
}

// ---------------------------------------------------------------------------
// execTransaction
// ---------------------------------------------------------------------------

function execArgs(tx: SafeTx, signatures: Hex) {
  return [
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
  ] as const;
}

/**
 * Dry-run execTransaction from the relayer. Throws SafeError("tx_reverted",
 * "<GSxxx>: <explanation>") when the Safe would revert (bad/missing
 * signatures, inner call failure, …); relayer_failed for RPC trouble.
 */
export async function simulateSafeTransaction(a: {
  chainId: number;
  safeAddress: Address;
  tx: SafeTx;
  signatures: Hex;
}): Promise<void> {
  const account = requireRelayerAccount();
  const client = publicClientFor(a.chainId);
  let ok: boolean;
  try {
    const { result } = await client.simulateContract({
      account: account.address,
      address: getAddress(a.safeAddress),
      abi: SAFE_ABI,
      functionName: "execTransaction",
      args: execArgs(a.tx, a.signatures),
    });
    ok = result;
  } catch (e) {
    throw mapSimulationError(e);
  }
  // Only reachable with a non-zero safeTxGas/gasPrice; ours are always zero
  // (the Safe reverts GS013 instead), kept as a guard.
  if (!ok) throw new SafeError("tx_reverted", "Safe transaction inner call failed");
}

/**
 * Simulate, then broadcast execTransaction from the relayer and wait for the
 * receipt (90 s). The Safe emits ExecutionFailure and returns normally when
 * the inner call fails with a non-zero safeTxGas; that is treated as a revert
 * too. Every error after broadcast carries the tx hash (`errorTxHash`). A
 * receipt timeout is relayer_failed — the tx may still mine, so reconcile via
 * sync rather than resending blindly.
 */
export async function execSafeTransaction(a: {
  chainId: number;
  safeAddress: Address;
  tx: SafeTx;
  signatures: Hex;
  // Called as soon as the tx is broadcast, before the receipt wait, so the
  // caller can persist the hash (a receipt timeout or crash must not lose
  // it — review S15). Errors from it are logged, never fatal.
  onBroadcast?: (txHash: Hex) => Promise<void>;
}): Promise<{ txHash: Hex }> {
  await simulateSafeTransaction(a);

  const client = publicClientFor(a.chainId);
  const wallet = walletClientFor(a.chainId);
  const safeAddress = getAddress(a.safeAddress);
  const request = {
    address: safeAddress,
    abi: SAFE_ABI,
    functionName: "execTransaction" as const,
    args: execArgs(a.tx, a.signatures),
  };

  let txHash: Hex;
  try {
    const estimate = await client.estimateContractGas({
      ...request,
      account: wallet.account,
    });
    const gas = (estimate * GAS_BUFFER_NUM) / GAS_BUFFER_DEN;
    if (gas > EXEC_GAS_CAP) {
      throw new SafeError(
        "invalid_state",
        `execTransaction needs ${gas} gas, above the relayer's cap of ${EXEC_GAS_CAP}`,
      );
    }
    txHash = await wallet.writeContract({ ...request, gas });
  } catch (e) {
    if (isSafeError(e)) throw e;
    throw new SafeError("relayer_failed", `execTransaction not sent: ${shortMessage(e)}`, {
      cause: e,
    });
  }

  if (a.onBroadcast) {
    try {
      await a.onBroadcast(txHash);
    } catch (e) {
      console.warn("[safe] onBroadcast failed", txHash, shortMessage(e));
    }
  }

  const receipt = await waitForReceipt(client, txHash, "execTransaction");
  if (receipt.status !== "success") {
    throw withTxHash(
      new SafeError("tx_reverted", `execTransaction reverted (tx ${txHash})`),
      txHash,
    );
  }
  const failures = parseEventLogs({
    abi: SAFE_ABI,
    eventName: "ExecutionFailure",
    logs: receipt.logs.filter((l) => l.address.toLowerCase() === safeAddress.toLowerCase()),
  });
  if (failures.length > 0) {
    throw withTxHash(
      new SafeError("tx_reverted", `inner call failed (ExecutionFailure, tx ${txHash})`),
      txHash,
    );
  }
  return { txHash };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

export async function waitForReceipt(
  client: PublicClient,
  txHash: Hex,
  what: string,
): Promise<TransactionReceipt> {
  try {
    return await client.waitForTransactionReceipt({ hash: txHash, timeout: RECEIPT_TIMEOUT_MS });
  } catch (e) {
    throw withTxHash(
      new SafeError(
        "relayer_failed",
        `${what} sent (tx ${txHash}) but no receipt yet: ${shortMessage(e)}`,
        { cause: e },
      ),
      txHash,
    );
  }
}

function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk((err) => err instanceof ContractFunctionRevertedError)) return true;
  return /revert/i.test(e.shortMessage);
}

function shortMessage(e: unknown): string {
  if (e instanceof BaseError) return e.shortMessage;
  return e instanceof Error ? e.message : String(e);
}

/** Map a viem simulate error to a SafeError, decoding Safe's GSxxx reason. */
export function mapSimulationError(e: unknown): SafeError {
  if (e instanceof BaseError) {
    const reverted = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const reason = reverted.reason ?? reverted.data?.errorName ?? null;
      const explained = reason && SAFE_REVERT_REASONS[reason];
      const message = reason
        ? explained
          ? `${reason}: ${explained}`
          : reason
        : "execTransaction would revert";
      return new SafeError("tx_reverted", message, { cause: e });
    }
  }
  return new SafeError("relayer_failed", `Simulation failed: ${shortMessage(e)}`, { cause: e });
}
