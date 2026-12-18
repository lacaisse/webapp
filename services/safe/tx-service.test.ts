// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildSafeTx } from "@/services/safe/safe-tx";
import {
  confirmTransaction,
  getSafeInfo,
  isTxServiceEnabled,
  listPendingTransactions,
  proposeTransaction,
} from "@/services/safe/tx-service";
import { SafeError, type Address, type Hex } from "@/services/safe/types";

const BASE = "https://api.safe.global/tx-service/gno/api";
const QUEUE = "https://api.safe.global/queue";
const ZERO = "0x0000000000000000000000000000000000000000";
const SAFE = "0x8ad5a865cc1942b1b2b36c186403f89bff512aa0" as Address;
const SAFE_CS = "0x8AD5a865cc1942B1b2b36C186403f89bfF512aA0";
const OWNER = "0x964ae5ab627f1d536d5d5796734b7a44ad6531e3" as Address;
const OWNER_CS = "0x964aE5aB627f1d536d5d5796734B7a44AD6531E3";
const HASH = `0x${"ab".repeat(32)}` as Hex;
const SIG = `0x${"cd".repeat(64)}1b` as Hex;

// A transaction as the Queue Service answers it (OpenAPI 0.13.0, live data).
function apiTx(nonce: number, over: Record<string, unknown> = {}) {
  return {
    safeTxHash: `0x${nonce.toString(16).padStart(64, "0")}`,
    chainId: "100",
    safe: SAFE_CS,
    nonce: String(nonce),
    proposer: OWNER_CS,
    proposedVia: "OWNER",
    proposedBy: OWNER_CS,
    to: OWNER_CS,
    value: "0",
    data: null,
    operation: 0,
    safeTxGas: "0",
    baseGas: "0",
    gasPrice: "0",
    gasToken: null,
    refundReceiver: null,
    failed: null,
    notes: null,
    originName: null,
    originUrl: null,
    txHash: null,
    executor: null,
    created: "2026-12-18T10:00:00Z",
    modified: "2026-12-18T10:00:00Z",
    confirmations: [
      {
        owner: OWNER_CS,
        signature: SIG,
        signatureType: "EOA",
        created: "2026-12-18T10:00:00Z",
        modified: "2026-12-18T10:00:00Z",
      },
    ],
    ...over,
  };
}

function page(results: unknown[], count = results.length) {
  return { count, next: null, previous: null, results };
}

type Call = { url: string; init: RequestInit };
let calls: Call[];

function stubFetch(responder: (url: string, init: RequestInit) => Response) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return responder(url, init);
    }),
  );
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function headersOf(c: Call): Record<string, string> {
  return c.init.headers as Record<string, string>;
}

function bodyOf(c: Call): unknown {
  return JSON.parse(c.init.body as string);
}

beforeEach(() => {
  vi.stubEnv("SAFE_TX_SERVICE_URL", "");
  vi.stubEnv("SAFE_QUEUE_SERVICE_URL", "");
  vi.stubEnv("SAFE_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("isTxServiceEnabled", () => {
  it("is on for Gnosis and Celo, off for unknown chains", () => {
    expect(isTxServiceEnabled(100)).toBe(true);
    expect(isTxServiceEnabled(42220)).toBe(true);
    expect(isTxServiceEnabled(31337)).toBe(false);
  });

  it("stays off for unknown chains with SAFE_QUEUE_SERVICE_URL set", () => {
    vi.stubEnv("SAFE_QUEUE_SERVICE_URL", "http://127.0.0.1:4010");
    expect(isTxServiceEnabled(31337)).toBe(false);
  });

  it("honours SAFE_TX_SERVICE_URL for getSafeInfo (trailing slash trimmed)", async () => {
    vi.stubEnv("SAFE_TX_SERVICE_URL", "http://localhost:8000/api/");
    stubFetch(() => new Response("", { status: 404 }));
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(calls[0].url).toBe(`http://localhost:8000/api/v1/safes/${SAFE_CS}/`);
  });

  it("honours SAFE_QUEUE_SERVICE_URL (trimmed) for both chains, not for getSafeInfo", async () => {
    vi.stubEnv("SAFE_QUEUE_SERVICE_URL", "http://127.0.0.1:4010/");
    stubFetch((url) => (url.includes("/queue?") ? json(200, page([])) : new Response("", { status: 404 })));
    await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    await listPendingTransactions({ chainId: 42220, safeAddress: SAFE });
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(calls.map((c) => c.url)).toEqual([
      `http://127.0.0.1:4010/api/v1/multisig-transactions/queue?safes=${SAFE_CS}:100&nonceOrder=asc&limit=100&offset=0`,
      `http://127.0.0.1:4010/api/v1/multisig-transactions/queue?safes=${SAFE_CS}:42220&nonceOrder=asc&limit=100&offset=0`,
      `${BASE}/v1/safes/${SAFE_CS}/`,
    ]);
  });

  it("refuses an unsupported chain without a request", async () => {
    stubFetch(() => json(200, page([])));
    await expect(listPendingTransactions({ chainId: 31337, safeAddress: SAFE })).rejects.toMatchObject({
      code: "unsupported_chain",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("getSafeInfo", () => {
  it("parses the v1 safe info and checksums addresses", async () => {
    stubFetch(() =>
      json(200, {
        address: SAFE,
        nonce: "12",
        threshold: 2,
        owners: [OWNER],
        masterCopy: "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
        modules: [],
        fallbackHandler: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99",
        guard: "0x0000000000000000000000000000000000000000",
        moduleGuard: "0x0000000000000000000000000000000000000000",
        version: "1.4.1+L2",
      }),
    );
    await expect(getSafeInfo({ chainId: 100, safeAddress: SAFE })).resolves.toEqual({
      address: SAFE_CS,
      nonce: 12,
      threshold: 2,
      owners: [OWNER_CS],
      version: "1.4.1+L2",
    });
    expect(calls[0].url).toBe(`${BASE}/v1/safes/${SAFE_CS}/`);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.cache).toBe("no-store");
  });

  it("returns null on 404", async () => {
    stubFetch(() => new Response("", { status: 404 }));
    await expect(getSafeInfo({ chainId: 100, safeAddress: SAFE })).resolves.toBeNull();
  });

  it("throws tx_service on a shape mismatch", async () => {
    stubFetch(() => json(200, { address: SAFE, nonce: "x", threshold: 2, owners: [] }));
    await expect(getSafeInfo({ chainId: 100, safeAddress: SAFE })).rejects.toMatchObject({
      code: "tx_service",
    });
  });
});

describe("auth header", () => {
  it("is absent without SAFE_API_KEY", async () => {
    stubFetch(() => new Response("", { status: 404 }));
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(headersOf(calls[0]).authorization).toBeUndefined();
  });

  it("is a Bearer token with SAFE_API_KEY, on the queue service too", async () => {
    vi.stubEnv("SAFE_API_KEY", "test-key");
    stubFetch(() => json(201, []));
    await confirmTransaction({ chainId: 100, safeTxHash: HASH, signature: SIG });
    expect(calls[0].url).toBe(`${QUEUE}/api/v1/multisig-transactions/${HASH}/signatures`);
    expect(headersOf(calls[0])).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      authorization: "Bearer test-key",
    });
  });

  it("sends a Referer from the apex domain with the key (domain-restricted keys)", async () => {
    vi.stubEnv("SAFE_API_KEY", "test-key");
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    stubFetch(() => new Response("", { status: 404 }));
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(headersOf(calls[0]).referer).toBe("https://lacaisse.eu/");
  });

  it("sends no Referer without a key, nor on localhost", async () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    stubFetch(() => new Response("", { status: 404 }));
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(headersOf(calls[0]).referer).toBeUndefined();
    vi.stubEnv("SAFE_API_KEY", "test-key");
    vi.stubEnv("APP_DOMAIN", "localhost");
    await getSafeInfo({ chainId: 100, safeAddress: SAFE });
    expect(headersOf(calls[calls.length - 1]).referer).toBeUndefined();
  });
});

describe("listPendingTransactions", () => {
  const listUrl = (chainId: number, offset: number) =>
    `${QUEUE}/api/v1/multisig-transactions/queue?safes=${SAFE_CS}:${chainId}&nonceOrder=asc&limit=100&offset=${offset}`;

  it("GETs the queue endpoint and parses a live-shaped result", async () => {
    const executedHash = `0x${"ee".repeat(32)}`;
    stubFetch(() =>
      json(200, page([apiTx(7, { value: "12345678901234567890", txHash: executedHash, failed: false })])),
    );
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(listUrl(100, 0));
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
    expect(list).toEqual([
      {
        safe: SAFE_CS,
        chainId: 100,
        safeTxHash: `0x${(7).toString(16).padStart(64, "0")}`,
        nonce: 7,
        to: OWNER_CS,
        value: "12345678901234567890",
        data: null,
        operation: 0,
        txHash: executedHash,
        executed: true,
        failed: false,
        created: "2026-12-18T10:00:00Z",
        proposer: OWNER_CS,
        confirmations: [
          { owner: OWNER_CS, signature: SIG, signatureType: "EOA", created: "2026-12-18T10:00:00Z" },
        ],
      },
    ]);
  });

  it("reads failed:null and txHash:null as not executed, a null `to` as the zero address", async () => {
    stubFetch(() => json(200, page([apiTx(1, { to: null })])));
    const [tx] = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(tx).toMatchObject({ executed: false, failed: null, txHash: null, to: ZERO });
  });

  it("drops the placeholder signature of an approved hash", async () => {
    const placeholder = `0x${"00".repeat(12)}${OWNER.slice(2)}${"00".repeat(32)}01`;
    stubFetch(() =>
      json(
        200,
        page([
          apiTx(1, {
            confirmations: [
              { owner: OWNER_CS, signature: placeholder, signatureType: "APPROVED_HASH", created: "c", modified: "m" },
            ],
          }),
        ]),
      ),
    );
    const [tx] = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(tx.confirmations).toEqual([
      { owner: OWNER_CS, signature: null, signatureType: "APPROVED_HASH", created: "c" },
    ]);
  });

  it("follows offsets until the last page, capped at 5 pages", async () => {
    stubFetch(() => json(200, page(Array.from({ length: 100 }, (_, i) => apiTx(i)), 10_000)));
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(calls.map((c) => c.url)).toEqual([0, 100, 200, 300, 400].map((o) => listUrl(100, o)));
    expect(list).toHaveLength(500);
  });

  it("stops on a short page", async () => {
    let n = 0;
    stubFetch(() =>
      json(200, page(n++ === 0 ? Array.from({ length: 100 }, (_, i) => apiTx(i)) : [apiTx(100)], 101)),
    );
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(calls.map((c) => c.url)).toEqual([listUrl(100, 0), listUrl(100, 100)]);
    expect(list).toHaveLength(101);
  });

  it("stops when count is reached", async () => {
    stubFetch(() => json(200, page(Array.from({ length: 100 }, (_, i) => apiTx(i)), 100)));
    await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(calls).toHaveLength(1);
  });

  it("returns [] when the Safe does not exist on the chain there", async () => {
    stubFetch(() => json(422, { detail: `Safe ${SAFE_CS} does not exist on the selected chain` }));
    await expect(listPendingTransactions({ chainId: 42220, safeAddress: SAFE })).resolves.toEqual([]);
    expect(calls[0].url).toBe(listUrl(42220, 0));
  });

  it.each([
    [422, { detail: "Queue endpoint requires explicit chain IDs for each safe" }, /HTTP 422: Queue endpoint requires/],
    [503, { detail: "Unable to retrieve chain configuration: x" }, /HTTP 503: Unable to retrieve chain/],
    [429, { error_msg: "Rate limit exceeded" }, /HTTP 429: Rate limit exceeded/],
  ])("throws tx_service on %i", async (status, body, message) => {
    stubFetch(() => json(status, body));
    const e = await listPendingTransactions({ chainId: 100, safeAddress: SAFE }).catch((x) => x);
    expect(e).toBeInstanceOf(SafeError);
    expect(e).toMatchObject({ code: "tx_service" });
    expect(e.message).toMatch(message);
  });

  it("rejects a malformed envelope", async () => {
    stubFetch(() => json(200, { count: 1, results: "nope" }));
    await expect(listPendingTransactions({ chainId: 100, safeAddress: SAFE })).rejects.toMatchObject({
      code: "tx_service",
    });
  });

  it("skips an entry that does not parse, keeps the others and warns with the count only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(() => json(200, page([apiTx(1, { nonce: "0x1" }), apiTx(2), "not an object"])));
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(list.map((t) => t.nonce)).toEqual([2]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[safe] queue service list: entries skipped", SAFE_CS, 100, 2);
    warn.mockRestore();
  });

  it("pages on the raw page length, skipped entries included", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let n = 0;
    stubFetch(() =>
      json(
        200,
        page(
          n++ === 0
            ? [...Array.from({ length: 99 }, (_, i) => apiTx(i)), apiTx(99, { safeTxHash: "nope" })]
            : [apiTx(100)],
          101,
        ),
      ),
    );
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(calls.map((c) => c.url)).toEqual([listUrl(100, 0), listUrl(100, 100)]);
    expect(list).toHaveLength(100);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("still rejects a malformed envelope with good entries", async () => {
    stubFetch(() => json(200, { count: "many", results: [apiTx(1)] }));
    await expect(listPendingTransactions({ chainId: 100, safeAddress: SAFE })).rejects.toMatchObject({
      code: "tx_service",
    });
  });

  it("drops results for another Safe or another chain", async () => {
    const other = "0x1111111111111111111111111111111111111111";
    stubFetch(() =>
      json(200, page([apiTx(1), apiTx(2, { safe: other }), apiTx(3, { chainId: "42220" })])),
    );
    const list = await listPendingTransactions({ chainId: 100, safeAddress: SAFE });
    expect(list.map((t) => t.nonce)).toEqual([1]);
  });
});

describe("proposeTransaction", () => {
  const PROPOSE_URL = `${QUEUE}/api/v1/multisig-transactions`;
  const SIGNATURES_URL = `${QUEUE}/api/v1/multisig-transactions/${HASH}/signatures`;
  const tx = buildSafeTx({
    to: OWNER,
    value: BigInt("1152921504606846976"),
    data: "0x",
    nonce: BigInt(7),
  });
  const propose = (signature: Hex = SIG) =>
    proposeTransaction({
      chainId: 100,
      safeAddress: SAFE,
      tx,
      safeTxHash: HASH,
      signature,
    });

  it("POSTs the queue body: numbers per the service, no hash or sender", async () => {
    stubFetch(() => json(201, apiTx(7, { safeTxHash: HASH })));
    await propose();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(PROPOSE_URL);
    expect(calls[0].init.method).toBe("POST");
    expect(bodyOf(calls[0])).toEqual({
      chainId: 100,
      safe: SAFE_CS,
      to: OWNER_CS,
      value: "1152921504606846976",
      data: null,
      operation: 0,
      safeTxGas: "0",
      baseGas: "0",
      gasPrice: "0",
      gasToken: ZERO,
      refundReceiver: ZERO,
      nonce: 7,
      signatures: [SIG],
      originName: "La Caisse",
    });
  });

  it("keeps calldata and cuts originName to 100 characters", async () => {
    stubFetch(() => json(201, apiTx(7, { safeTxHash: HASH })));
    await proposeTransaction({
      chainId: 42220,
      safeAddress: SAFE,
      tx: buildSafeTx({ to: OWNER, data: "0xa9059cbb", nonce: BigInt(1) }),
      safeTxHash: HASH,
      signature: SIG,
      origin: "x".repeat(150),
    });
    expect(bodyOf(calls[0])).toMatchObject({ chainId: 42220, data: "0xa9059cbb", originName: "x".repeat(100) });
  });

  it("resolves on a 201 with our hash (any case)", async () => {
    stubFetch(() => json(201, apiTx(7, { safeTxHash: HASH.toUpperCase().replace("0X", "0x") })));
    await expect(propose()).resolves.toBeUndefined();
  });

  it.each([
    ["an empty body", () => new Response("", { status: 201 })],
    ["a body that is not JSON", () => new Response("<html>created</html>", { status: 201 })],
    ["JSON without safeTxHash", () => json(201, {})],
  ])("throws tx_service on a 201 with %s, after a single request", async (_what, answer) => {
    stubFetch(answer);
    await expect(propose()).rejects.toMatchObject({ code: "tx_service" });
    expect(calls).toHaveLength(1);
  });

  it("throws on a 201 with another hash", async () => {
    stubFetch(() => json(201, apiTx(7)));
    await expect(propose()).rejects.toThrow(/unexpected transaction hash/);
  });

  it("on 409 adds the same signature in one follow-up POST, resolving on its 201", async () => {
    stubFetch((url) =>
      url === PROPOSE_URL
        ? json(409, { detail: "A transaction with the same safeTxHash already exists" })
        : json(201, []),
    );
    await expect(propose()).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(SIGNATURES_URL);
    expect(calls[1].init.method).toBe("POST");
    expect(bodyOf(calls[1])).toEqual({ signatures: [SIG] });
  });

  it("on 409 resolves when the owner already confirmed (409 again)", async () => {
    stubFetch((url) =>
      url === PROPOSE_URL
        ? json(409, { detail: "A transaction with the same safeTxHash already exists" })
        : json(409, { detail: "An owner already confirmed the transaction" }),
    );
    await expect(propose()).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("on 409 throws when the follow-up is refused", async () => {
    stubFetch((url) =>
      url === PROPOSE_URL
        ? json(409, { detail: "A transaction with the same safeTxHash already exists" })
        : json(422, { detail: "Transaction already executed" }),
    );
    await expect(propose()).rejects.toMatchObject({
      code: "tx_service",
      message: expect.stringMatching(/signatures HTTP 422: Transaction already executed/),
    });
  });

  it("throws on a 422 with the validation messages", async () => {
    stubFetch(() =>
      json(422, { detail: [{ loc: ["body"], msg: "Signer is not an owner", type: "value_error" }] }),
    );
    await expect(propose()).rejects.toMatchObject({
      code: "tx_service",
      message: expect.stringMatching(/HTTP 422: Signer is not an owner$/),
    });
    expect(calls).toHaveLength(1);
  });

  it("throws on a 429 with the rate-limit message", async () => {
    stubFetch(() => json(429, { error_msg: "Too many requests, slow down" }));
    await expect(propose()).rejects.toMatchObject({
      code: "tx_service",
      message: expect.stringMatching(/HTTP 429: Too many requests, slow down/),
    });
  });

  it("refuses a signature over 2048 bytes before any request", async () => {
    stubFetch(() => json(201, apiTx(7, { safeTxHash: HASH })));
    const long = `0x${"ab".repeat(2048)}c` as Hex; // 4099 characters
    expect(long).toHaveLength(4099);
    await expect(propose(long)).rejects.toMatchObject({
      code: "tx_service",
      message: "signature too long for the service",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("confirmTransaction", () => {
  const SIGNATURES_URL = `${QUEUE}/api/v1/multisig-transactions/${HASH}/signatures`;
  const confirm = () => confirmTransaction({ chainId: 100, safeTxHash: HASH, signature: SIG });

  it("POSTs one signature, no trailing slash, resolves on 201", async () => {
    stubFetch(() => json(201, [{ owner: OWNER_CS, signature: SIG, signatureType: "EOA" }]));
    await expect(confirm()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SIGNATURES_URL);
    expect(calls[0].init.method).toBe("POST");
    expect(bodyOf(calls[0])).toEqual({ signatures: [SIG] });
  });

  it("resolves when the owner already confirmed (409)", async () => {
    stubFetch(() => json(409, { detail: "An owner already confirmed the transaction" }));
    await expect(confirm()).resolves.toBeUndefined();
  });

  it.each([
    [404, { detail: "Not found" }],
    [422, { detail: "Transaction already executed" }],
    [500, "Internal Server Error"],
  ])("throws tx_service on %i", async (status, body) => {
    stubFetch(() =>
      typeof body === "string" ? new Response(body, { status }) : json(status, body),
    );
    await expect(confirm()).rejects.toMatchObject({
      code: "tx_service",
      message: expect.stringContaining(`HTTP ${status}`),
    });
  });

  it("refuses a signature over 2048 bytes before any request", async () => {
    stubFetch(() => json(201, []));
    await expect(
      confirmTransaction({ chainId: 100, safeTxHash: HASH, signature: `0x${"ab".repeat(2049)}` as Hex }),
    ).rejects.toMatchObject({ code: "tx_service" });
    expect(calls).toHaveLength(0);
  });
});
