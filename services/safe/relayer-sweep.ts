// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import {
  BaseError,
  RpcRequestError,
  getAddress,
  isAddress,
  keccak256,
  parseEther,
  zeroAddress,
  type Hex,
} from "viem";

import { prisma } from "@/services/db/prisma";
import { publicClientFor, relayerAddress, waitForReceipt, walletClientFor } from "@/services/safe/relayer";
import type { Address } from "@/services/safe/types";

// Sends the relayer's native balance (xDAI on Gnosis, CELO on Celo) to the
// address in SAFE_RELAYER_SWEEP_TO, for a move to another relayer key. Inert
// while that variable is unset: nothing is read. The destination comes from
// the variable only, never from a caller; a caller repeats the two addresses
// it was shown and a difference refuses the run.
//
// The nonce is pinned to the latest mined one, so two runs at the same moment
// cannot both be mined. Answers carry fixed codes only.

const SWEEP_CHAIN_IDS = [100, 42220] as const;
type SweepChainId = (typeof SWEEP_CHAIN_IDS)[number];

const TRANSFER_GAS = BigInt(21_000);
const GAS_PRICE_FACTOR = BigInt(2);
const ZERO = BigInt(0);
/** Less than this is not worth a transaction; also what stops a second run. */
const MIN_SEND_WEI = parseEther("0.001");
/** A fee above this is not paid: the gas price is out of the ordinary. */
const MAX_FEE_WEI = parseEther("0.05");
// Left behind on Celo: room for a data fee charged besides gas.
const RESERVE_WEI: Record<SweepChainId, bigint> = { 100: ZERO, 42220: parseEther("0.01") };

export type SweepChain = {
  chainId: SweepChainId;
  balanceWei: string;
  feeWei: string;
  reserveWei: string;
  /** "0" when the fee is too high, too little is left or the chain is unreadable. */
  sendWei: string;
  blocked: null | "too_little" | "fee_high" | "pending_nonce" | "to_has_code" | "unreadable";
};

export type SweepPreview =
  | { configured: false }
  | {
      configured: true;
      problem: null | "to_malformed" | "to_is_relayer" | "no_relayer";
      from: string | null;
      /** Null when the variable is not a checksummed address. */
      to: string | null;
      /** Empty when there is a problem. */
      chains: SweepChain[];
      inFlight: { deploying: number; executing: number; conversions: number };
      waiting: { activating: number; pendingTx: number };
    };

export type SweepCode =
  | "not_configured"
  | "to_malformed"
  | "to_is_relayer"
  | "no_relayer"
  | "unsupported_chain"
  | "address_changed"
  | "in_flight"
  | NonNullable<SweepChain["blocked"]>
  // Not signed, or the node answered with an error.
  | "sign_failed"
  | "insufficient_funds"
  | "send_refused"
  // Sent, or possibly sent: the answer carries the hash.
  | "no_receipt"
  | "reverted"
  | "replaced";

export type SweepResult =
  | { ok: true; txHash: string; sentWei: string }
  /** txHash: the signed transaction, with "no_receipt", "reverted" and "replaced" only. */
  | { ok: false; code: SweepCode; txHash?: string };

type Route =
  | { problem: null; from: Address; to: Address }
  | { problem: "to_malformed" | "to_is_relayer" | "no_relayer"; from: Address | null; to: Address | null };

/** The two addresses, or null while the variable is unset. */
function sweepRoute(): Route | null {
  const raw = process.env.SAFE_RELAYER_SWEEP_TO?.trim();
  if (!raw) return null;
  const from = relayerAddress();
  // isAddress accepts an all-lower-case address even when strict.
  if (!isAddress(raw, { strict: true }) || getAddress(raw) !== raw || raw === zeroAddress) {
    return { problem: "to_malformed", from, to: null };
  }
  if (!from) return { problem: "no_relayer", from, to: raw };
  if (getAddress(from) === raw) return { problem: "to_is_relayer", from, to: raw };
  return { problem: null, from, to: raw };
}

async function readInFlight() {
  const [deploying, executing, conversions] = await Promise.all([
    prisma.fundSafe.count({ where: { status: "DEPLOYING" } }),
    prisma.fundSafeTransaction.count({ where: { status: "EXECUTING" } }),
    prisma.fundConversion.count({ where: { status: { in: ["PROPOSED", "READY", "FILLING"] } } }),
  ]);
  return { deploying, executing, conversions };
}

async function readWaiting() {
  const [activating, pendingTx] = await Promise.all([
    prisma.fundSafe.count({ where: { status: "ACTIVATING" } }),
    prisma.fundSafeTransaction.count({ where: { status: "PENDING" } }),
  ]);
  return { activating, pendingTx };
}

type ChainPlan = {
  balance: bigint;
  feePerGas: bigint;
  fee: bigint;
  send: bigint;
  nonce: number;
  blocked: Exclude<SweepChain["blocked"], "unreadable">;
};

/** Amounts and refusals on one chain as of now; null when it cannot be read. */
async function planChain(chainId: SweepChainId, from: Address, to: Address): Promise<ChainPlan | null> {
  try {
    const client = publicClientFor(chainId);
    const [code, gasPrice, nonce, pendingNonce] = await Promise.all([
      client.getCode({ address: to }),
      client.getGasPrice(),
      client.getTransactionCount({ address: from, blockTag: "latest" }),
      client.getTransactionCount({ address: from, blockTag: "pending" }),
    ]);
    if (gasPrice <= ZERO) return null;
    // Last, so that nothing but signing follows it.
    const balance = await client.getBalance({ address: from });

    // Equal max and priority fees: the price paid is exactly feePerGas.
    const feePerGas = GAS_PRICE_FACTOR * gasPrice;
    const fee = TRANSFER_GAS * feePerGas;
    const rest = balance - fee - RESERVE_WEI[chainId];
    const feeHigh = fee > MAX_FEE_WEI;
    const tooLittle = rest < MIN_SEND_WEI;
    const blocked =
      code && code !== "0x"
        ? "to_has_code"
        : pendingNonce !== nonce
          ? "pending_nonce"
          : feeHigh
            ? "fee_high"
            : tooLittle
              ? "too_little"
              : null;
    return { balance, feePerGas, fee, send: feeHigh || tooLittle ? ZERO : rest, nonce, blocked };
  } catch {
    return null;
  }
}

async function previewChain(chainId: SweepChainId, from: Address, to: Address): Promise<SweepChain> {
  const plan = await planChain(chainId, from, to);
  return {
    chainId,
    balanceWei: String(plan?.balance ?? 0),
    feeWei: String(plan?.fee ?? 0),
    reserveWei: String(RESERVE_WEI[chainId]),
    sendWei: String(plan?.send ?? 0),
    blocked: plan ? plan.blocked : "unreadable",
  };
}

/** What a run would do on each chain. Reads only. */
export async function sweepPreview(): Promise<SweepPreview> {
  const route = sweepRoute();
  if (!route) return { configured: false };
  const [inFlight, waiting, chains] = await Promise.all([
    readInFlight(),
    readWaiting(),
    route.problem === null
      ? Promise.all(SWEEP_CHAIN_IDS.map((id) => previewChain(id, route.from, route.to)))
      : [],
  ]);
  return { configured: true, problem: route.problem, from: route.from, to: route.to, chains, inFlight, waiting };
}

/**
 * Send the balance of one chain, after reading everything again. `ok` only
 * once the transaction is mined. After "no_receipt" the transaction may still
 * be mined: look its hash up before another run.
 */
export async function sweepChain(a: {
  chainId: number;
  expectedFrom: string;
  expectedTo: string;
}): Promise<SweepResult> {
  const route = sweepRoute();
  if (!route) return { ok: false, code: "not_configured" };
  if (route.problem !== null) return { ok: false, code: route.problem };
  const { from, to } = route;
  const chainId = SWEEP_CHAIN_IDS.find((id) => id === a.chainId);
  if (!chainId) return { ok: false, code: "unsupported_chain" };
  if (a.expectedFrom !== from || a.expectedTo !== to) return { ok: false, code: "address_changed" };

  try {
    const { deploying, executing, conversions } = await readInFlight();
    if (deploying > 0 || executing > 0 || conversions > 0) return { ok: false, code: "in_flight" };
  } catch {
    return { ok: false, code: "unreadable" };
  }

  const plan = await planChain(chainId, from, to);
  if (!plan) return { ok: false, code: "unreadable" };
  if (plan.blocked) return { ok: false, code: plan.blocked };

  // Signed here rather than by sendTransaction: the hash is known even when
  // the node's answer is lost.
  let raw: Hex;
  try {
    const wallet = walletClientFor(chainId);
    if (wallet.account.address !== from) return { ok: false, code: "address_changed" };
    raw = await wallet.signTransaction({
      account: wallet.account,
      chain: wallet.chain,
      type: "eip1559",
      to,
      value: plan.send,
      gas: TRANSFER_GAS,
      maxFeePerGas: plan.feePerGas,
      maxPriorityFeePerGas: plan.feePerGas,
      nonce: plan.nonce,
    });
  } catch {
    return { ok: false, code: "sign_failed" };
  }
  const txHash = keccak256(raw);
  const line = `chain ${chainId} tx ${txHash} amount ${plan.send}`;

  const client = publicClientFor(chainId);
  try {
    await client.sendRawTransaction({ serializedTransaction: raw });
  } catch (e) {
    const answer = e instanceof BaseError ? e.walk((x) => x instanceof RpcRequestError) : null;
    // "already known": the node has this transaction from an earlier attempt.
    if (answer instanceof RpcRequestError && !/already known|\bknown transaction/i.test(answer.details)) {
      const code = /insufficient funds/i.test(answer.details) ? "insufficient_funds" : "send_refused";
      console.warn(`[relayer-sweep] ${code} ${line}`);
      return { ok: false, code };
    }
    // No answer, or known already: the node may have it, so the receipt decides.
  }
  console.info(`[relayer-sweep] sent ${line}`);

  let receipt: Awaited<ReturnType<typeof waitForReceipt>>;
  try {
    receipt = await waitForReceipt(client, txHash, "sweep");
  } catch {
    return { ok: false, code: "no_receipt", txHash };
  }
  // The wait also ends when another transaction took the nonce.
  if (receipt.transactionHash !== txHash) return { ok: false, code: "replaced", txHash };
  if (receipt.status !== "success") return { ok: false, code: "reverted", txHash };
  return { ok: true, txHash, sentWei: String(plan.send) };
}
