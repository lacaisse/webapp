// SPDX-License-Identifier: AGPL-3.0-or-later

// Fund Safe (multisig) — chain configuration and outbound URLs. Pure: no
// server-only, no DB, no fetch, so the UI can import it for links too.
//
// The feature manages standard Safe 1.4.1 accounts (SafeL2 singleton, created
// through the canonical SafeProxyFactory) owned N-of-M by per-member La Caisse
// signer keys and/or external addresses. These are NOT CitizenPay 4337
// accounts — CP's module bypasses the threshold. Transactions are
// `execTransaction` calls broadcast by La Caisse's relayer EOA, and proposals
// are mirrored to Safe's queue service so external owners can sign in
// Safe{Wallet}.
//
// Module map (services/safe/*):
//   config.ts        — this file: chain ids, contract addresses, Safe{Wallet} /
//                      Transaction Service / queue service / explorer URLs. Pure.
//   abi.ts           — inline `as const` ABIs (Safe, SafeProxyFactory, ERC-20).
//   safe-tx.ts       — pure helpers: SafeTx building, EIP-712 hash, signature
//                      packing + recovery, owner-management calldata, CREATE2
//                      address prediction. Unit-tested, isomorphic.
//   signer.ts        — LEGACY server-held member keys (FundSigner rows,
//                      encrypted via services/crypto/secret.ts): signs only
//                      on Safes that still list one as a MEMBER owner. Server.
//   passkey-signature.ts — pure: Safe passkey module (v0.2.1) signature
//                      encoding, WebAuthn client-data parsing, DER → (r, s),
//                      the signer contract's CREATE2 inputs. Unit-tested.
//   passkey-webauthn.ts — server: registration / assertion verification of
//                      a member's signing passkey (@simplewebauthn/server).
//   passkey-signers.ts — server: FundPasskeySigner rows (register, replace,
//                      deploy the signer contract through the relayer).
//   migration.ts     — server-key → passkey migration state per Safe and the
//                      retirement sweep of FundSigner ciphertexts.
//   owner-rules.ts   — pure: recovery rules for Safes with team owners.
//   relayer.ts       — chain I/O through the relayer EOA: read Safe state,
//                      deploy a Safe, simulate + broadcast execTransaction.
//   tx-service.ts    — HTTP client (no SDK) of Safe's queue service (mirror)
//                      and Transaction Service (Safe info).
//   proposals.ts     — propose / confirm / execute flows over DB + chain + TS.
//   sync.ts          — reconcile DB with chain + queue service (cron + on view).
//   admin-actions.ts — "use server" actions behind app/(fund)/accounts/safes.
//   schemas.ts       — Zod schemas shared by forms and actions.
//   types.ts         — shared types + SafeError.

import { SafeError, type Address, type Hex } from "@/services/safe/types";

export const GNOSIS_CHAIN_ID = 100;
export const CELO_CHAIN_ID = 42220;
// CELO as an ERC-20: the same balance as the native coin (token duality,
// docs.celo.org/specs/token-duality), so it is never listed as a custom token.
export const CELO_TOKEN_ADDRESS: Address = "0x471EcE3750Da237f93B8E339c536989b8978a438";

type SafeChain = {
  label: "Gnosis" | "Celo";
  nativeSymbol: "xDAI" | "CELO";
  lowGasWei: bigint; // relayer balance below which the UI warns
};

const SAFE_CHAINS: Record<number, SafeChain> = {
  [GNOSIS_CHAIN_ID]: {
    label: "Gnosis",
    nativeSymbol: "xDAI",
    lowGasWei: BigInt("50000000000000000"), // 0.05
  },
  [CELO_CHAIN_ID]: {
    label: "Celo",
    nativeSymbol: "CELO",
    lowGasWei: BigInt("1000000000000000000"), // 1
  },
};

function safeChain(chainId: number): SafeChain {
  const chain = SAFE_CHAINS[chainId];
  if (!chain) {
    throw new SafeError("unsupported_chain", `Unsupported Safe chain ${chainId}`);
  }
  return chain;
}

export function chainLabel(chainId: number): "Gnosis" | "Celo" {
  return safeChain(chainId).label;
}

export function nativeSymbol(chainId: number): "xDAI" | "CELO" {
  return safeChain(chainId).nativeSymbol;
}

export function lowGasWei(chainId: number): bigint {
  return safeChain(chainId).lowGasWei;
}

export type SafeContracts = {
  version: "1.4.1";
  singleton: Address;
  proxyFactory: Address;
  fallbackHandler: Address;
  // keccak256 of SafeProxyFactory.proxyCreationCode(): the code the Safe's
  // address is computed from (safe-address.ts keeps the bytes). Deployment
  // refuses a factory answering anything else.
  proxyCreationCodeHash: Hex;
};

// Canonical Safe 1.4.1 deployments (safe-global/safe-deployments). Verified to
// have code on Gnosis; SafeL2.VERSION() returns "1.4.1". SafeL2 (not Safe)
// because it emits the SafeMultiSigTransaction events the tx-service indexes.
// Celo has the same deployments at the same addresses, which is what lets one
// account have the same address on both chains.
const SAFE_PROXY_CREATION_CODE_HASH = "0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f";
const SAFE_1_4_1: Omit<SafeContracts, "proxyCreationCodeHash"> = {
  version: "1.4.1",
  singleton: "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
  proxyFactory: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
  fallbackHandler: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99",
};

export const SAFE_CONTRACTS_BY_CHAIN: Record<number, SafeContracts> = {
  // keccak256 of SafeProxyFactory.proxyCreationCode(): the same factory
  // bytecode answers the same code on both chains (read from each, pinned).
  [GNOSIS_CHAIN_ID]: { ...SAFE_1_4_1, proxyCreationCodeHash: SAFE_PROXY_CREATION_CODE_HASH },
  [CELO_CHAIN_ID]: { ...SAFE_1_4_1, proxyCreationCodeHash: SAFE_PROXY_CREATION_CODE_HASH },
};

// Canonical MultiSendCallOnly 1.4.1 (safe-global/safe-deployments): the one
// contract a fund Safe may DelegateCall. It runs a batch of plain calls from
// the Safe's own context and reverts on any inner DelegateCall, so it cannot
// touch the Safe's storage — the same batching Safe{Wallet} uses
// (`createTransaction({ onlyCalls: true })`). Has code on Gnosis (410 bytes,
// checked 2026-11-02). safe-tx.ts::assertAllowedOperation refuses operation 1
// to any other address.
export const MULTISEND_CALL_ONLY_BY_CHAIN: Record<number, Address> = {
  [GNOSIS_CHAIN_ID]: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
  [CELO_CHAIN_ID]: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
};

export function multiSendCallOnlyFor(chainId: number): Address {
  const address = MULTISEND_CALL_ONLY_BY_CHAIN[chainId];
  if (!address) {
    throw new SafeError(
      "unsupported_chain",
      `MultiSendCallOnly is not configured for chain ${chainId}`,
    );
  }
  return address;
}

// Safe passkey module v0.2.1 (safe-global/safe-modules, modules/passkey):
// `signerFactory` is the canonical SafeWebAuthnSignerFactory, which derives
// (CREATE2, salt 0) and deploys one SafeWebAuthnSignerProxy per (x, y,
// verifiers). The proxy is the Safe owner; it validates WebAuthn
// (P-256) signatures with the RIP-7212 precompile at 0x…0100 first and the
// Solidity verifier (DaimoP256Verifier / FreshCryptoLib) as fallback. Both
// verified on Gnosis 2026-10-29: factory + fallback have code, the precompile
// answers the spec test vector with 1. Same addresses on Celo (the precompile
// answers 1 there too, checked 2026-12-16).
export type SafePasskeyContracts = {
  moduleVersion: "0.2.1";
  signerFactory: Address;
  p256Precompile: Address; // RIP-7212
  p256Fallback: Address;
};

const SAFE_PASSKEY_0_2_1: SafePasskeyContracts = {
  moduleVersion: "0.2.1",
  signerFactory: "0x1d31F259eE307358a26dFb23EB365939E8641195",
  p256Precompile: "0x0000000000000000000000000000000000000100",
  p256Fallback: "0xc2b78104907F722DABAc4C69f826a522B2754De4",
};

export const SAFE_PASSKEY_CONTRACTS_BY_CHAIN: Record<number, SafePasskeyContracts> = {
  [GNOSIS_CHAIN_ID]: SAFE_PASSKEY_0_2_1,
  [CELO_CHAIN_ID]: SAFE_PASSKEY_0_2_1,
};

export function safePasskeyContractsFor(chainId: number): SafePasskeyContracts {
  const contracts = SAFE_PASSKEY_CONTRACTS_BY_CHAIN[chainId];
  if (!contracts) {
    throw new SafeError(
      "unsupported_chain",
      `Safe passkey contracts are not configured for chain ${chainId}`,
    );
  }
  return contracts;
}

/**
 * The module's `P256.Verifiers` (uint176) for a chain: the precompile's
 * address in the top 16 bits (`>> 160`), the fallback verifier's in the low
 * 160. Part of the signer contract's CREATE2 salt, so it is frozen on the
 * FundPasskeySigner row at registration (`verifiers`) and read back from
 * there, never recomputed, when the address matters.
 */
export function passkeyVerifiersFor(chainId: number): bigint {
  const c = safePasskeyContractsFor(chainId);
  return (BigInt(c.p256Precompile) << BigInt(160)) | BigInt(c.p256Fallback);
}

export function safeContractsFor(chainId: number): SafeContracts {
  const contracts = SAFE_CONTRACTS_BY_CHAIN[chainId];
  if (!contracts) {
    throw new SafeError(
      "unsupported_chain",
      `Safe contracts are not configured for chain ${chainId}`,
    );
  }
  return contracts;
}

// EIP-3770 short names, as used by Safe{Wallet} (`gno:0x…`) and in the
// hosted tx-service path (`/tx-service/gno/api`).
export const SAFE_CHAIN_SHORT_NAMES: Record<number, string> = {
  [GNOSIS_CHAIN_ID]: "gno",
  [CELO_CHAIN_ID]: "celo",
};

function shortNameFor(chainId: number): string {
  const short = SAFE_CHAIN_SHORT_NAMES[chainId];
  if (!short) {
    throw new SafeError(
      "unsupported_chain",
      `No Safe short name for chain ${chainId}`,
    );
  }
  return short;
}

const SAFE_APP_BASE = "https://app.safe.global";

// The URL helpers below also take plain strings: callers usually hold
// addresses / hashes straight from DB columns.

export function safeWalletUrl(chainId: number, address: Address | string): string {
  return `${SAFE_APP_BASE}/home?safe=${shortNameFor(chainId)}:${address}`;
}

export function safeWalletTxUrl(
  chainId: number,
  address: Address | string,
  safeTxHash: Hex | string,
): string {
  const safe = `${shortNameFor(chainId)}:${address}`;
  return `${SAFE_APP_BASE}/transactions/tx?safe=${safe}&id=multisig_${address}_${safeTxHash}`;
}

/**
 * Base URL of the Safe Transaction Service API for `chainId`, ending in
 * `/api` (paths are appended as `/v1/...`, `/v2/...`). `SAFE_TX_SERVICE_URL`
 * (Gnosis) and `SAFE_TX_SERVICE_URL_CELO` (Celo) override it (self-hosted
 * service, tests); otherwise the hosted service at api.safe.global. A service
 * indexes one chain, so neither variable applies to the other. Null when the
 * chain has no Safe short name.
 */
export function txServiceBaseUrl(chainId: number): string | null {
  const override = (
    chainId === GNOSIS_CHAIN_ID
      ? process.env.SAFE_TX_SERVICE_URL
      : chainId === CELO_CHAIN_ID
        ? process.env.SAFE_TX_SERVICE_URL_CELO
        : undefined
  )?.trim();
  if (override) return override.replace(/\/+$/, "");
  const short = SAFE_CHAIN_SHORT_NAMES[chainId];
  if (!short) return null;
  return `https://api.safe.global/tx-service/${short}/api`;
}

/**
 * Base URL of Safe's Queue Service for a chain we mirror, or null. One base
 * serves every chain (the chain id travels in each request); paths are
 * appended as `/api/v1/...`. `SAFE_QUEUE_SERVICE_URL` overrides it (tests,
 * local rigs); otherwise the hosted service at api.safe.global. Null exactly
 * when the chain has no Safe short name, with or without the override.
 */
export function queueServiceBaseUrl(chainId: number): string | null {
  if (!SAFE_CHAIN_SHORT_NAMES[chainId]) return null;
  const override = process.env.SAFE_QUEUE_SERVICE_URL?.trim().replace(/\/+$/, "");
  return override || "https://api.safe.global/queue";
}

const EXPLORER_BASE: Record<number, string> = {
  1: "https://etherscan.io",
  [GNOSIS_CHAIN_ID]: "https://gnosisscan.io",
  [CELO_CHAIN_ID]: "https://celoscan.io",
};

// Unknown chains fall back to blockscan's multi-chain search so a link never
// throws in the UI.
function explorerBase(chainId: number): string {
  return EXPLORER_BASE[chainId] ?? "https://blockscan.com";
}

export function explorerTxUrl(chainId: number, txHash: Hex | string): string {
  return `${explorerBase(chainId)}/tx/${txHash}`;
}

export function explorerAddressUrl(chainId: number, address: Address | string): string {
  return `${explorerBase(chainId)}/address/${address}`;
}
