// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { getAddress, zeroAddress } from "viem";

import {
  ShapeError,
  addr,
  addrOrNull,
  hex,
  hexOrNull,
  int,
  obj,
  shaped as shapedWith,
  str,
  strOrNull,
} from "@/services/http/shape";
import { queueServiceBaseUrl, txServiceBaseUrl } from "@/services/safe/config";
import { SafeError, type Address, type Hex, type SafeTx } from "@/services/safe/types";

// Safe HTTP clients (no SDK). Proposals and confirmations made in La Caisse
// are mirrored to Safe so external owners see and sign them in Safe{Wallet};
// sync reads their signatures back. Module map: services/safe/config.ts.
//
// Two services, two bases (config.ts):
//   Safe Transaction Service, one per chain (txServiceBaseUrl, ends in /api):
//     GET  /v1/safes/{address}/                         SafeInfoResponse (nonce is a string)
//   Safe Queue Service, one for all chains (queueServiceBaseUrl), the
//   pending-transaction queue; every request names the chain:
//     GET  /api/v1/multisig-transactions/queue?safes={address}:{chainId}
//          paginated { count, next, previous, results }, unexecuted only
//     POST /api/v1/multisig-transactions                 propose, 201 | 409 known
//     POST /api/v1/multisig-transactions/{safeTxHash}/signatures
//          add signatures, 201 | 409 owner already confirmed
// Queue Service shapes: OpenAPI 0.13.0. Numbers come as decimal strings;
// errors as {"detail": "text" | [{loc, msg, type}]} or {"error_msg": "text"}.
//
// `SAFE_API_KEY` (optional) is sent as a Bearer token to both; without it the
// hosted services allow a lower unauthenticated rate. 10 s timeout per
// request, no retries (sync retries on its next pass).

const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const ORIGIN_NAME_MAX = 100;
// The Queue Service takes at most 2048 bytes per signature entry.
const MAX_SIGNATURE_HEX_CHARS = 2 + 2 * 2048;

export type TxServiceConfirmation = {
  owner: Address;
  /** Null for an approved hash (the service sends a v=1 placeholder). */
  signature: Hex | null;
  signatureType: string | null;
  created: string;
};

export type TxServiceMultisigTx = {
  safe: Address;
  chainId: number;
  safeTxHash: Hex;
  nonce: number;
  /** The zero address when the service has none. */
  to: Address;
  value: string;
  data: Hex | null;
  operation: number;
  txHash: Hex | null;
  executed: boolean;
  /** True when the execution reverted: the opposite of the old `isSuccessful`. */
  failed: boolean | null;
  created: string;
  proposer: Address | null;
  confirmations: TxServiceConfirmation[];
};

export type TxServiceSafeInfo = {
  address: Address;
  nonce: number;
  threshold: number;
  owners: Address[];
  version: string | null;
};

/** Whether pending transactions of this chain are mirrored to the Queue Service. */
export function isTxServiceEnabled(chainId: number): boolean {
  return queueServiceBaseUrl(chainId) !== null;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

type HttpResult = { status: number; text: string };

async function send(
  base: string | null,
  chainId: number,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  if (!base) {
    throw new SafeError("unsupported_chain", `No Safe service for chain ${chainId}`);
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const apiKey = process.env.SAFE_API_KEY?.trim();
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
    // Safe API keys can be restricted to domains (the dashboard's allowed
    // hosts, e.g. `lacaisse.eu` / `*.lacaisse.eu`); the service enforces that
    // on the Referer host and answers 403 "Your referer host is not allowed"
    // to a server-side call, which carries none. Identify as the apex so a
    // domain-restricted key still works from the server.
    const apex = process.env.APP_DOMAIN?.trim();
    if (apex && apex !== "localhost") headers.referer = `https://${apex}/`;
  }

  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new SafeError("tx_service", `${method} ${path} failed: ${reason}`, { cause: e });
  }
  return { status: res.status, text: await res.text().catch(() => "") };
}

function queue(chainId: number, method: "GET" | "POST", path: string, body?: unknown) {
  return send(queueServiceBaseUrl(chainId), chainId, method, path, body);
}

function ok(r: HttpResult): boolean {
  return r.status >= 200 && r.status < 300;
}

/**
 * The service's own words for an error: `detail` (a string, or a list whose
 * `msg` values are joined), `error_msg` (rate limit), else the raw body.
 */
function errorMessage(r: HttpResult): string {
  let text = r.text;
  try {
    const j: unknown = JSON.parse(r.text);
    if (typeof j === "object" && j !== null && !Array.isArray(j)) {
      const { detail, error_msg } = j as Record<string, unknown>;
      if (typeof detail === "string") text = detail;
      else if (Array.isArray(detail)) {
        const msgs = detail
          .map((d) => (typeof d === "object" && d !== null ? (d as { msg?: unknown }).msg : d))
          .filter((m): m is string => typeof m === "string");
        if (msgs.length > 0) text = msgs.join("; ");
      } else if (typeof error_msg === "string") text = error_msg;
    }
  } catch {
    // not JSON: keep the raw text
  }
  return text.slice(0, 300);
}

function httpError(method: string, path: string, r: HttpResult): SafeError {
  return new SafeError("tx_service", `${method} ${path} HTTP ${r.status}: ${errorMessage(r)}`);
}

function parseJson(method: string, path: string, r: HttpResult): unknown {
  try {
    return JSON.parse(r.text);
  } catch {
    throw new SafeError("tx_service", `${method} ${path}: response is not JSON`);
  }
}

// ---------------------------------------------------------------------------
// Shape parsing (helpers: services/http/shape.ts)
// ---------------------------------------------------------------------------

function parseConfirmation(v: unknown): TxServiceConfirmation {
  const c = obj(v, "confirmation");
  const signatureType = strOrNull(c.signatureType, "confirmation.signatureType");
  const signature = hexOrNull(c.signature, "confirmation.signature");
  return {
    owner: addr(c.owner, "confirmation.owner"),
    signature: signatureType === "APPROVED_HASH" ? null : signature,
    signatureType,
    created: str(c.created, "confirmation.created"),
  };
}

function parseMultisigTx(v: unknown): TxServiceMultisigTx {
  const t = obj(v, "multisig transaction");
  const confirmations = t.confirmations ?? [];
  if (!Array.isArray(confirmations)) throw new ShapeError("confirmations is not an array");
  const value = t.value;
  if (!(typeof value === "string" && /^\d+$/.test(value)) && typeof value !== "number") {
    throw new ShapeError("value is not an integer");
  }
  if (t.failed !== null && t.failed !== undefined && typeof t.failed !== "boolean") {
    throw new ShapeError("failed is not a boolean");
  }
  const txHash = hexOrNull(t.txHash, "txHash");
  return {
    safe: addr(t.safe, "safe"),
    chainId: int(t.chainId, "chainId"),
    safeTxHash: hex(t.safeTxHash, "safeTxHash"),
    nonce: int(t.nonce, "nonce"),
    to: addrOrNull(t.to, "to") ?? zeroAddress,
    value: String(value),
    data: hexOrNull(t.data, "data"),
    operation: int(t.operation, "operation"),
    txHash,
    executed: txHash !== null,
    failed: typeof t.failed === "boolean" ? t.failed : null,
    created: str(t.created, "created"),
    proposer: addrOrNull(t.proposer, "proposer"),
    confirmations: confirmations.map(parseConfirmation),
  };
}

function parseSafeInfo(v: unknown): TxServiceSafeInfo {
  const s = obj(v, "safe info");
  if (!Array.isArray(s.owners)) throw new ShapeError("owners is not an array");
  return {
    address: addr(s.address, "address"),
    nonce: int(s.nonce, "nonce"),
    threshold: int(s.threshold, "threshold"),
    owners: s.owners.map((o, i) => addr(o, `owners[${i}]`)),
    version: strOrNull(s.version, "version"),
  };
}

function shaped<T>(method: string, path: string, parse: () => T): T {
  return shapedWith(
    parse,
    (e) => new SafeError("tx_service", `${method} ${path}: unexpected response (${e.message})`),
  );
}

function assertSignatureSize(signature: Hex): void {
  if (signature.length > MAX_SIGNATURE_HEX_CHARS) {
    throw new SafeError("tx_service", "signature too long for the service");
  }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/** Safe info from the chain's Transaction Service; null when it does not know the Safe. */
export async function getSafeInfo(a: {
  chainId: number;
  safeAddress: Address;
}): Promise<TxServiceSafeInfo | null> {
  const path = `/v1/safes/${getAddress(a.safeAddress)}/`;
  const r = await send(txServiceBaseUrl(a.chainId), a.chainId, "GET", path);
  if (r.status === 404) return null;
  if (!ok(r)) throw httpError("GET", path, r);
  const json = parseJson("GET", path, r);
  return shaped("GET", path, () => parseSafeInfo(json));
}

/**
 * Not-yet-executed txs for the Safe on this chain, nonce ascending, ≤ 500.
 * Empty when the service does not know the Safe yet.
 */
export async function listPendingTransactions(a: {
  chainId: number;
  safeAddress: Address;
}): Promise<TxServiceMultisigTx[]> {
  const safe = getAddress(a.safeAddress);
  const out: TxServiceMultisigTx[] = [];
  let skipped = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    // `next` is ignored: pages are walked by offset.
    const path =
      `/api/v1/multisig-transactions/queue?safes=${safe}:${a.chainId}` +
      `&nonceOrder=asc&limit=${PAGE_SIZE}&offset=${offset}`;
    const r = await queue(a.chainId, "GET", path);
    if (r.status === 422 && /does not exist/i.test(errorMessage(r))) return out;
    if (!ok(r)) throw httpError("GET", path, r);
    const json = parseJson("GET", path, r);
    const { entries, count } = shaped("GET", path, () => {
      const env = obj(json, "page");
      if (!Array.isArray(env.results)) throw new ShapeError("results is not an array");
      return {
        entries: env.results as unknown[],
        count: env.count === null || env.count === undefined ? null : int(env.count, "count"),
      };
    });
    // Each entry on its own: one that does not parse is skipped. Our own
    // transactions are matched by hash and checked against our own fields,
    // so a skipped entry is one sync would not have used.
    for (const entry of entries) {
      let t: TxServiceMultisigTx;
      try {
        t = parseMultisigTx(entry);
      } catch (e) {
        if (!(e instanceof ShapeError)) throw e;
        skipped++;
        continue;
      }
      if (t.chainId === a.chainId && t.safe.toLowerCase() === safe.toLowerCase()) out.push(t);
    }
    if (entries.length < PAGE_SIZE) break;
    if (count !== null && offset + entries.length >= count) break;
  }
  if (skipped > 0) {
    console.warn("[safe] queue service list: entries skipped", safe, a.chainId, skipped);
  }
  return out;
}

/**
 * Propose a tx with the proposer's own signature over `safeTxHash` (the
 * service recomputes the hash and takes the signer from the signature). When
 * the service already has the tx, the signature is added to it instead.
 */
export async function proposeTransaction(a: {
  chainId: number;
  safeAddress: Address;
  tx: SafeTx;
  safeTxHash: Hex;
  signature: Hex;
  origin?: string;
}): Promise<void> {
  assertSignatureSize(a.signature);
  const path = "/api/v1/multisig-transactions";
  const r = await queue(a.chainId, "POST", path, {
    chainId: a.chainId,
    safe: getAddress(a.safeAddress),
    to: getAddress(a.tx.to),
    value: a.tx.value.toString(),
    data: a.tx.data === "0x" ? null : a.tx.data,
    operation: a.tx.operation,
    safeTxGas: a.tx.safeTxGas.toString(),
    baseGas: a.tx.baseGas.toString(),
    gasPrice: a.tx.gasPrice.toString(),
    gasToken: getAddress(a.tx.gasToken),
    refundReceiver: getAddress(a.tx.refundReceiver),
    nonce: Number(a.tx.nonce),
    signatures: [a.signature],
    originName: (a.origin ?? "La Caisse").slice(0, ORIGIN_NAME_MAX),
  });
  if (r.status === 409) {
    // Known already: a repeated proposal adds no signature, so send it on its own.
    await addSignature(a.chainId, a.safeTxHash, a.signature);
    return;
  }
  if (!ok(r)) throw httpError("POST", path, r);
  const json = parseJson("POST", path, r);
  const answered = shaped("POST", path, () => hex(obj(json, "transaction").safeTxHash, "safeTxHash"));
  if (answered.toLowerCase() !== a.safeTxHash.toLowerCase()) {
    throw new SafeError("tx_service", `POST ${path}: unexpected transaction hash ${answered}`);
  }
}

/** Add one owner's signature to a tx the service holds. */
export async function confirmTransaction(a: {
  chainId: number;
  safeTxHash: Hex;
  signature: Hex;
}): Promise<void> {
  assertSignatureSize(a.signature);
  await addSignature(a.chainId, a.safeTxHash, a.signature);
}

// One signature per request, so a 409 ("an owner already confirmed") can
// only be about this signature's owner.
async function addSignature(chainId: number, safeTxHash: Hex, signature: Hex): Promise<void> {
  const path = `/api/v1/multisig-transactions/${safeTxHash}/signatures`;
  const r = await queue(chainId, "POST", path, { signatures: [signature] });
  if (ok(r) || r.status === 409) return;
  throw httpError("POST", path, r);
}
