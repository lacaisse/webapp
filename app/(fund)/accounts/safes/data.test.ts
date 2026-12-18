// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress, parseUnits, type Hex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => ({ getTranslations: vi.fn() }));
vi.mock("@/services/alchemy/balances", () => ({ getBalances: vi.fn() }));
vi.mock("@/services/safe/relayer", () => ({
  isRelayerConfigured: vi.fn(),
  relayerAddress: vi.fn(),
  relayerBalance: vi.fn(),
}));
vi.mock("@/services/safe/transfers", () => ({ loadSafeTransfers: vi.fn() }));
vi.mock("../data", () => ({ getAccountOptions: vi.fn() }));
const prisma = vi.hoisted(() => ({
  fundSafe: { findFirst: vi.fn() },
  fundMember: { findMany: vi.fn(async () => []) },
  fundPasskeySigner: { findMany: vi.fn() },
  fundSigner: { findUnique: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));
const txContextFor = vi.hoisted(() => vi.fn());
vi.mock("@/services/safe/verify/context", () => ({ txContextFor }));

import { buildSafeTx, erc20TransferData, safeTxHash } from "@/services/safe/safe-tx";
import type { TxContext } from "@/services/safe/verify/types";

import { getCurrentOwnerAddresses, getSafe, txCheckView } from "./data";

const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0xf00d00000000000000000000000000000000f00d");
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const EVE = getAddress("0xeee0000000000000000000000000000000000eee");
const CTX: TxContext = {
  tokens: [{ key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 }],
  orders: [],
};

function hashOf(f: { to: string; value: string; data: string; operation: 0 | 1; nonce: number }): Hex {
  return safeTxHash({
    chainId: 100,
    safeAddress: SAFE,
    tx: buildSafeTx({
      to: f.to as Hex,
      value: BigInt(f.value),
      data: f.data as Hex,
      operation: f.operation,
      nonce: BigInt(f.nonce),
    }),
  });
}

let seq = 0;
function row(over: {
  nonce: number;
  status?: string;
  kind?: string;
  to?: string;
  data?: string;
  summary?: unknown;
  errorMessage?: string | null;
  executed?: boolean;
}) {
  const f = {
    to: over.to ?? TOKEN,
    value: "0",
    data: over.data ?? erc20TransferData(BOB, parseUnits("12.5", 6)),
    operation: 0 as const,
    nonce: over.nonce,
  };
  return {
    id: `tx${++seq}`,
    ...f,
    kind: over.kind ?? "TOKEN_TRANSFER",
    status: over.status ?? "PENDING",
    safeTxHash: hashOf(f),
    summary: over.summary ?? {
      kind: "TOKEN_TRANSFER",
      amount: "12.5",
      recipient: BOB,
      recipientLabel: "Bakery",
      token: "fund",
      symbol: "CAISSE",
      contract: TOKEN,
    },
    note: null,
    txHash: null,
    executedAt: over.executed ? new Date() : null,
    executedBy: null,
    errorMessage: over.errorMessage ?? null,
    createdAt: new Date(),
    conversionId: null,
    proposedBy: null,
    signatures: [],
  };
}

function safeWith(transactions: ReturnType<typeof row>[]) {
  return {
    id: "safe1",
    name: "Reserve",
    chainId: 100,
    address: SAFE,
    threshold: 2,
    status: "ACTIVE",
    deployTxHash: null,
    errorMessage: null,
    configWarning: null,
    lastSyncedAt: null,
    owners: [],
    companions: [], // its Celo row (lc3), none here
    transactions,
  };
}

beforeEach(() => {
  seq = 0;
  txContextFor.mockReset();
});

describe("getSafe: the check of each row", () => {
  it("ok, mismatch, a stored refusal a fresh check overrules, and settled", async () => {
    txContextFor.mockResolvedValue(CTX);
    prisma.fundSafe.findFirst.mockResolvedValue(
      safeWith([
        row({ nonce: 5 }),
        // raw fields send to EVE, the summary says BOB
        row({ nonce: 6, data: erc20TransferData(EVE, parseUnits("12.5", 6)) }),
        row({ nonce: 7, errorMessage: "tx_mismatch: recipient" }),
        row({ nonce: 1, status: "EXECUTED", executed: true }),
      ]),
    );
    const safe = await getSafe("fund1", "safe1");
    const byNonce = new Map(safe!.transactions.map((t) => [t.nonce, t]));
    expect(byNonce.get(5)!.check).toMatchObject({ state: "ok" });
    expect(byNonce.get(5)!.ctx).toEqual(CTX);
    expect(byNonce.get(5)!.raw).toMatchObject({ chainId: 100, safeAddress: SAFE, to: TOKEN, nonce: 5 });
    expect(byNonce.get(6)!.check).toMatchObject({ state: "mismatch", reason: "recipient", stored: false });
    // Recorded earlier, but the fields check out now: the fresh check wins.
    expect(byNonce.get(7)!.check).toMatchObject({ state: "ok" });
    expect(byNonce.get(1)!.check.state).toBe("settled");
    expect(byNonce.get(1)!.check.decoded?.calls[0]).toMatchObject({ type: "erc20_transfer", to: BOB });
    expect(byNonce.get(1)!.ctx).toBeNull();
    // one context load for the open rows (same conversion: none)
    expect(txContextFor).toHaveBeenCalledTimes(1);
  });

  it("a stored refusal is shown when no fresh check was possible", async () => {
    txContextFor.mockRejectedValue(new Error("rpc down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    prisma.fundSafe.findFirst.mockResolvedValue(safeWith([row({ nonce: 7, errorMessage: "tx_mismatch: recipient" })]));
    const safe = await getSafe("fund1", "safe1");
    expect(safe!.transactions[0]!.check).toMatchObject({ state: "mismatch", reason: "recipient", stored: true });
    warn.mockRestore();
  });

  it("a token that cannot be read now makes its transfer 'unavailable', not a mismatch", async () => {
    txContextFor.mockResolvedValue({
      tokens: CTX.tokens.filter((t) => t.address !== TOKEN),
      orders: [],
      unreadable: [{ key: "fund", address: TOKEN }],
    });
    prisma.fundSafe.findFirst.mockResolvedValue(safeWith([row({ nonce: 5 })]));
    const safe = await getSafe("fund1", "safe1");
    expect(safe!.transactions[0]!.check.state).toBe("unavailable");
  });

  it("a context that cannot load is 'unavailable', never ok; rejections need none", async () => {
    txContextFor.mockRejectedValue(new Error("rpc down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejection = {
      to: SAFE,
      data: "0x",
      kind: "REJECTION",
      summary: { kind: "REJECTION", rejectsNonce: 5 },
    };
    prisma.fundSafe.findFirst.mockResolvedValue(
      safeWith([row({ nonce: 5 }), row({ nonce: 5, ...rejection })]),
    );
    const safe = await getSafe("fund1", "safe1");
    const transfer = safe!.transactions.find((t) => t.kind === "TOKEN_TRANSFER")!;
    const reject = safe!.transactions.find((t) => t.kind === "REJECTION")!;
    expect(transfer.check.state).toBe("unavailable");
    expect(transfer.check.decoded?.calls[0]?.type).toBe("erc20_transfer");
    expect(transfer.ctx).toBeNull();
    expect(reject.check.state).toBe("ok");
    warn.mockRestore();
  });
});

describe("txCheckView", () => {
  it("an operation that is not 0 or 1 is a mismatch without raw fields", () => {
    expect(
      txCheckView({ raw: null, row: { safeTxHash: "0x", kind: "TOKEN_TRANSFER", summary: {}, errorMessage: null }, open: true, ctx: CTX }),
    ).toEqual({ state: "mismatch", reason: "operation", decoded: null, stored: false });
  });

  it("a stored refusal stands while the context is unavailable", () => {
    expect(
      txCheckView({
        raw: null,
        row: { safeTxHash: "0x", kind: "TOKEN_TRANSFER", summary: {}, errorMessage: "tx_mismatch: amount" },
        open: true,
        ctx: "unavailable",
      }),
    ).toMatchObject({ state: "mismatch", stored: true });
  });
});

describe("getCurrentOwnerAddresses", () => {
  it("lists the active key first, then replaced keys and the legacy key", async () => {
    prisma.fundPasskeySigner.findMany.mockResolvedValue([
      { address: BOB, replacedAt: new Date() },
      { address: EVE, replacedAt: null },
    ]);
    prisma.fundSigner.findUnique.mockResolvedValue({ address: TOKEN });
    expect(await getCurrentOwnerAddresses("fund1", "user1")).toEqual([EVE, BOB, TOKEN]);
    expect(prisma.fundPasskeySigner.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { fundId: "fund1", userId: "user1" } }),
    );
  });

  it("is empty for someone without a key", async () => {
    prisma.fundPasskeySigner.findMany.mockResolvedValue([]);
    prisma.fundSigner.findUnique.mockResolvedValue(null);
    expect(await getCurrentOwnerAddresses("fund1", "user2")).toEqual([]);
  });
});
