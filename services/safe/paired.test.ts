// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Paired signer changes (a Safe active on Gnosis and Celo), Celo sends, the
// "match Celo to Gnosis" proposal and the account-wide rename / archive, in
// services/safe/proposals.ts + paired.ts against the in-memory Prisma. The
// chain (per chain id), the Transaction Service and signer keys are faked;
// hashing, calldata and services/safe/verify are real.
vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./test-fake-prisma")).fake.prisma,
}));

type ChainState = { deployed: boolean; owners: string[]; threshold: number; nonce: number };
const states = vi.hoisted(() => new Map<number, ChainState>());
const code = vi.hoisted(() => new Map<string, string>()); // `${chainId}:${address lower}` → code
const gas = vi.hoisted(() => ({ estimate: BigInt(100_000), price: BigInt(1), balance: BigInt(10) ** BigInt(18) }));

const relayer = vi.hoisted(() => ({
  isRelayerConfigured: vi.fn(),
  readSafeState: vi.fn(),
  deploySafe: vi.fn(),
  execSafeTransaction: vi.fn(),
  errorTxHash: vi.fn((e: unknown) => (e as { txHash?: string }).txHash ?? null),
  findSafeExecution: vi.fn(),
  verifyContractSignature: vi.fn(),
  hasContractCode: vi.fn(),
  deployPasskeySigner: vi.fn(),
  predictPasskeySignerAddress: vi.fn(),
  passkeySignerCodeState: vi.fn(),
  publicClientFor: vi.fn(),
  readSafeConfig: vi.fn(),
  describeSafeConfigDrift: vi.fn(),
  relayerAddress: vi.fn(),
}));
vi.mock("@/services/safe/relayer", () => relayer);

const alerts = vi.hoisted(() => ({ notifySafe: vi.fn() }));
vi.mock("@/services/safe/alerts", () => alerts);

const context = vi.hoisted(() => ({ txContextFor: vi.fn() }));
vi.mock("@/services/safe/verify/context", () => context);

const holdings = vi.hoisted(() => ({ safeHoldsValue: vi.fn() }));
vi.mock("@/services/safe/holdings", () => holdings);

vi.mock("@/services/safe/tx-service", () => ({
  isTxServiceEnabled: vi.fn(() => false),
  proposeTransaction: vi.fn(),
  confirmTransaction: vi.fn(),
}));

const signer = vi.hoisted(() => ({ findFundSigner: vi.fn(), signSafeTxWithSigner: vi.fn() }));
vi.mock("@/services/safe/signer", () => signer);

const sync = vi.hoisted(() => ({ syncSafe: vi.fn() }));
vi.mock("@/services/safe/sync", () => sync);

vi.mock("@/services/transaction-annotation/annotate", () => ({
  annotateTransaction: vi.fn(),
  ANNOTATION_KINDS: { safeTransfer: "SAFE_TRANSFER" },
  ANNOTATION_TRIGGERS: { safeTransfer: "SAFE_TRANSFER" },
}));

import { CELO_CHAIN_ID, CELO_TOKEN_ADDRESS, passkeyVerifiersFor } from "./config";
import { getDrift, getPairs } from "./paired";
import {
  MATCH_STALE_ERROR_PREFIX,
  archiveSafe,
  proposeConversionStep,
  proposeMatchOwners,
  proposeOwnerChange,
  proposeRejection,
  proposeTokenTransfer,
  renameSafe,
  retryExecution,
  signTransaction,
  tryExecute,
  unarchiveSafe,
  withdrawNeedsStepUpFor,
  withdrawProposal,
} from "./proposals";
import {
  addOwnerWithThresholdData,
  changeThresholdData,
  removeOwnerData,
  safeTxHash,
  buildSafeTx,
} from "./safe-tx";
import { derivePasskeySignerAddress } from "./signer-address";
import { fake, resetFake } from "./test-fake-prisma";
import { SafeError, type SafeTxSummary } from "./types";
import { checkSafeTx } from "./verify/check";

const db = fake.db;
const G = "safe-g"; // the Gnosis row
const C = "safe-c"; // its Celo row
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0x3333333333333333333333333333333333333333");
const RECIPIENT = getAddress("0x9999999999999999999999999999999999999999");
const A = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const B = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const Cc = getAddress("0xcccccccccccccccccccccccccccccccccccccccc");
const D = getAddress("0xdddddddddddddddddddddddddddddddddddddddd");
const E = getAddress("0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
const USDC = getAddress("0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0");
const EXEC_HASH = `0x${"e1".repeat(32)}` as const;
const FUND = {
  id: "fund-1",
  tokenChainId: 100,
  tokenAddress: TOKEN,
  tokenDecimals: 6,
  tokenSymbol: "CAISSE",
  showNativeBalance: true,
  showEureBalance: true,
};
const PEOPLE = [
  { userId: "u-a", address: A },
  { userId: "u-b", address: B },
  { userId: "u-c", address: Cc },
  { userId: "u-e", address: E },
];
const ALL = [A, B, Cc, E];
const sigFor = (enc: string) => `0x${enc.slice(-2).repeat(65)}` as `0x${string}`;

function setChain(chainId: number, owners: string[], threshold: number, nonce = 0) {
  states.set(chainId, { deployed: true, owners, threshold, nonce });
}

function safeRow(id: string, chainId: number, over: Record<string, unknown> = {}) {
  return {
    id,
    fundId: FUND.id,
    name: "Treasury",
    chainId,
    saltNonce: "1",
    address: SAFE,
    threshold: 2,
    status: "ACTIVE",
    primarySafeId: null,
    archivedAt: null,
    lastSyncedAt: null,
    configWarning: null,
    ...over,
  };
}

// Three people with server keys own the Safe on both chains. `celoOrder` is
// Celo's getOwners() order (it may differ from Gnosis's).
function seedPair(opts: {
  threshold?: number;
  celoOrder?: string[];
  celoStatus?: string;
  gnosisNonce?: number;
  celoNonce?: number;
} = {}) {
  const threshold = opts.threshold ?? 2;
  for (const p of PEOPLE) {
    db.user.push({ id: p.userId, name: `User ${p.userId}`, email: `${p.userId}@x.test` });
    db.fundMember.push({ fundId: FUND.id, userId: p.userId, role: "ADMIN" });
    db.fundSigner.push({ id: `signer-${p.userId}`, fundId: FUND.id, userId: p.userId, address: p.address, privateKeyEnc: `enc-${p.userId.slice(-1)}1` });
  }
  db.fundSafe.push(safeRow(G, 100, { threshold }));
  db.fundSafe.push(safeRow(C, CELO_CHAIN_ID, { threshold, primarySafeId: G, status: opts.celoStatus ?? "ACTIVE" }));
  for (const id of [G, C]) {
    for (const p of PEOPLE) {
      db.fundSafeOwner.push({
        id: `owner-${id}-${p.userId}`,
        safeId: id,
        address: p.address,
        kind: "MEMBER",
        signerId: `signer-${p.userId}`,
        passkeyId: null,
        label: null,
        removedAt: null,
      });
    }
  }
  setChain(100, PEOPLE.map((p) => p.address), threshold, opts.gnosisNonce ?? 0);
  setChain(CELO_CHAIN_ID, opts.celoOrder ?? PEOPLE.map((p) => p.address), threshold, opts.celoNonce ?? 0);
}

const change = (c: Record<string, unknown>, safeId = G, userId = "u-a") =>
  proposeOwnerChange({ fund: FUND, safeId, userId, input: { safeId, change: c } as never });

const rowsOf = (safeId: string) => db.fundSafeTransaction.filter((t) => t.safeId === safeId);

// The real check on a stored row, with the context of the row's own chain.
async function checkRow(row: Record<string, unknown>, chainId: number) {
  const ctx = await context.txContextFor({ fundId: FUND.id, chainId, conversionId: null });
  return checkSafeTx({
    raw: {
      chainId,
      safeAddress: SAFE,
      to: row.to as `0x${string}`,
      value: String(row.value),
      data: row.data as `0x${string}`,
      operation: row.operation as 0 | 1,
      nonce: row.nonce as number,
    },
    safeTxHash: row.safeTxHash as `0x${string}`,
    kind: row.kind as string,
    summary: row.summary as SafeTxSummary,
    ctx,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFake();
  states.clear();
  code.clear();
  gas.estimate = BigInt(100_000);
  gas.price = BigInt(1);
  gas.balance = BigInt(10) ** BigInt(18);
  relayer.readSafeState.mockImplementation(async ({ chainId }: { chainId: number }) => {
    const s = states.get(chainId);
    if (!s) return { deployed: false, owners: [], threshold: 0, nonce: 0 };
    return { ...s, owners: [...s.owners] };
  });
  relayer.isRelayerConfigured.mockReturnValue(true);
  relayer.execSafeTransaction.mockResolvedValue({ txHash: EXEC_HASH });
  relayer.findSafeExecution.mockResolvedValue(null);
  relayer.verifyContractSignature.mockResolvedValue(true);
  relayer.hasContractCode.mockResolvedValue(true);
  relayer.passkeySignerCodeState.mockResolvedValue("match");
  relayer.readSafeConfig.mockResolvedValue({});
  relayer.describeSafeConfigDrift.mockReturnValue(null);
  relayer.relayerAddress.mockReturnValue(getAddress("0x7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a"));
  relayer.publicClientFor.mockImplementation((chainId: number) => ({
    getCode: async ({ address }: { address: string }) => code.get(`${chainId}:${address.toLowerCase()}`) ?? "0x",
    estimateContractGas: async () => gas.estimate,
    getGasPrice: async () => gas.price,
    getBalance: async () => gas.balance,
  }));
  signer.signSafeTxWithSigner.mockImplementation(async (s: { privateKeyEnc: string }) => sigFor(s.privateKeyEnc));
  signer.findFundSigner.mockImplementation(
    async (fundId: string, userId: string) => db.fundSigner.find((x) => x.fundId === fundId && x.userId === userId) ?? null,
  );
  sync.syncSafe.mockResolvedValue({ synced: true });
  holdings.safeHoldsValue.mockResolvedValue(false);
  context.txContextFor.mockImplementation(async ({ chainId }: { chainId: number }) => ({
    tokens: [
      chainId === CELO_CHAIN_ID
        ? { key: "native", address: null, symbol: "CELO", decimals: 18 }
        : { key: "native", address: null, symbol: "xDAI", decimals: 18 },
      ...(chainId === 100 ? [{ key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 }] : []),
      ...db.fundDisplayToken
        .filter((t) => t.chainId === chainId)
        .map((t) => ({
          key: `custom:${String(t.address).toLowerCase()}`,
          address: getAddress(String(t.address)),
          symbol: String(t.symbol),
          decimals: Number(t.decimals),
        })),
    ],
    orders: [],
  }));
});

describe("paired signer changes", () => {
  it("writes both sides with one pairId, Gnosis first, each built and checked on its own chain", async () => {
    // Celo lists the same owners in another order: the calldata differs.
    seedPair({ celoOrder: [Cc, A, B, E], gnosisNonce: 4, celoNonce: 1 });
    const res = await change({ kind: "REMOVE_OWNER", address: A, threshold: 2 });

    expect(res.pair).toHaveLength(2);
    expect(res.pair!.map((s) => s.chainId)).toEqual([100, CELO_CHAIN_ID]);
    expect(res.transactionId).toBe(res.pair![0].transactionId);
    const [g] = rowsOf(G);
    const [c] = rowsOf(C);
    expect(g.pairId).toBeTruthy();
    expect(c.pairId).toBe(g.pairId);
    expect(g.nonce).toBe(4);
    expect(c.nonce).toBe(1);
    expect(g.data).toBe(removeOwnerData(ALL, A, BigInt(2)));
    expect(c.data).toBe(removeOwnerData([Cc, A, B, E], A, BigInt(2)));
    expect(g.data).not.toBe(c.data);
    expect(g.safeTxHash).not.toBe(c.safeTxHash);
    // Each side passes the browser's check with its own chain; not the other's.
    expect((await checkRow(g, 100)).ok).toBe(true);
    expect((await checkRow(c, CELO_CHAIN_ID)).ok).toBe(true);
    expect((await checkRow(c, 100)).ok).toBe(false);
    // One alert per side.
    expect(alerts.notifySafe.mock.calls.filter(([x]) => x.event === "proposed").map(([x]) => x.safeId)).toEqual([G, C]);
  });

  it("from the Celo row's id too; a pairId sent by the client is ignored", async () => {
    seedPair();
    const res = await proposeOwnerChange({
      fund: FUND,
      safeId: C,
      userId: "u-b",
      input: { safeId: C, pairId: "client-pair", change: { kind: "CHANGE_THRESHOLD", threshold: 3 } } as never,
    });
    expect(res.pair!.map((s) => s.safeId)).toEqual([G, C]);
    expect(db.fundSafeTransaction.map((t) => t.pairId)).not.toContain("client-pair");
  });

  it("threshold 1 with a server key: nothing executes before both rows exist", async () => {
    seedPair({ threshold: 1 });
    relayer.execSafeTransaction.mockImplementation(async () => {
      // Both sides are written before the first execution.
      expect(rowsOf(G)).toHaveLength(1);
      expect(rowsOf(C)).toHaveLength(1);
      return { txHash: EXEC_HASH };
    });
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 2 });
    expect(relayer.execSafeTransaction).toHaveBeenCalledTimes(2);
    expect(res.pair!.every((s) => s.executed)).toBe(true);
    expect(relayer.execSafeTransaction.mock.calls.map(([x]) => x.chainId)).toEqual([100, CELO_CHAIN_ID]);
  });

  it("threshold 1: when the second row cannot be written, neither exists and nothing executes", async () => {
    seedPair({ threshold: 1 });
    // A row already holds the Celo side's hash: its insert fails.
    const celoTx = buildSafeTx({ to: SAFE, data: changeThresholdData(BigInt(2)), nonce: BigInt(0) });
    db.fundSafeTransaction.push({
      id: "other",
      safeId: "elsewhere",
      safeTxHash: safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress: SAFE, tx: celoTx }),
      status: "EXECUTED",
      nonce: 0,
    });
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 2 })).rejects.toMatchObject({ code: "invalid_state" });
    expect(rowsOf(G)).toHaveLength(0);
    expect(rowsOf(C)).toHaveLength(0);
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("threshold 1: when the Celo side cannot be prepared, nothing is written or executed", async () => {
    seedPair({ threshold: 1 });
    // u-a's key is not an owner row on Celo.
    db.fundSafeOwner = db.fundSafeOwner.filter((o) => !(o.safeId === C && o.address === A));
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 2 })).rejects.toMatchObject({ code: "not_owner" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("refuses as pair_impossible (chains_differ) when the chains list different signers (read on chain, not the database)", async () => {
    seedPair();
    setChain(CELO_CHAIN_ID, [A, B, D], 2);
    const differ = { code: "pair_impossible", reason: "chains_differ" };
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject(differ);
    setChain(CELO_CHAIN_ID, ALL, 3); // same owners, other threshold
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject(differ);
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("a new change is refused after half a pair ran (the chains then differ)", async () => {
    seedPair();
    await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    // The Gnosis side executed, Celo's did not.
    rowsOf(G)[0].status = "EXECUTED";
    setChain(100, ALL, 3, 1);
    await expect(change({ kind: "REMOVE_OWNER", address: Cc, threshold: 2 })).rejects.toMatchObject({
      code: "pair_impossible",
      reason: "chains_differ",
    });
    expect(db.fundSafeTransaction).toHaveLength(2);
  });

  it("judges the change once, by the owner rules on the Gnosis set", async () => {
    seedPair();
    // Celo's rows say nothing about who is behind the owners: only Gnosis's count.
    for (const o of db.fundSafeOwner.filter((x) => x.safeId === C)) Object.assign(o, { kind: "EXTERNAL", signerId: null });
    // 4-of-4: no spare owner → refused for both chains.
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 4 })).rejects.toMatchObject({
      code: "rules_spare_owner",
    });
    expect(db.fundSafeTransaction).toHaveLength(0);
    // Gnosis's rows say the owners are four people: threshold 3 passes on both.
    for (const o of db.fundSafeOwner.filter((x) => x.safeId === C)) Object.assign(o, { kind: "MEMBER", signerId: `signer-${PEOPLE.find((p) => p.address === o.address)!.userId}` });
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    expect(res.pair).toHaveLength(2);
  });

  it("a new passkey owner gets its signer contract checked on each chain", async () => {
    seedPair();
    const x = `0x${"a1".repeat(32)}`;
    const y = `0x${"02".repeat(32)}`;
    const pk = derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(y), verifiers: passkeyVerifiersFor(100) });
    db.user.push({ id: "u-d", name: "User u-d", email: "d@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-d", role: "ADMIN" });
    db.fundPasskeySigner.push({
      id: "pk-d", fundId: FUND.id, userId: "u-d", address: pk, credentialId: "cred-d", publicKeyX: x, publicKeyY: y,
      verifiers: "0x0100c2b78104907f722dabac4c69f826a522b2754de4", rpId: null, counter: 0, backupEligible: true,
      backupState: true, transports: "internal", deployedAt: new Date(), replacedAt: null, createdAt: new Date(),
    });
    const res = await change({ kind: "ADD_OWNER", memberUserId: "u-d", memberSignerAddress: pk, threshold: 2 });
    expect(res.pair).toHaveLength(2);
    const chains = relayer.passkeySignerCodeState.mock.calls.map(([a]) => a.chainId);
    expect(chains).toContain(100);
    expect(chains).toContain(CELO_CHAIN_ID);
    expect(rowsOf(G)[0].data).toBe(addOwnerWithThresholdData(pk, BigInt(2)));
    expect(rowsOf(C)[0].data).toBe(addOwnerWithThresholdData(pk, BigInt(2)));
  });

  it("a new external owner is checked against each chain's code", async () => {
    seedPair();
    code.set(`${CELO_CHAIN_ID}:${D.toLowerCase()}`, "0x6080");
    await expect(
      change({ kind: "ADD_OWNER", address: D, label: "Ledger", holder: { name: "Dana" }, acknowledged: true, threshold: 2 }),
    ).rejects.toMatchObject({ code: "owner_refused" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("while the Celo row is activating (or deploying), a Gnosis change stays a single proposal", async () => {
    for (const status of ["ACTIVATING", "DEPLOYING"]) {
      resetFake();
      seedPair({ celoStatus: status });
      const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
      expect(res.pair).toBeUndefined();
      expect(rowsOf(G)).toHaveLength(1);
      expect(rowsOf(G)[0].pairId).toBeUndefined();
      expect(rowsOf(C)).toHaveLength(0);
      // The Celo row alone cannot be changed.
      await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 }, C)).rejects.toMatchObject({ code: "invalid_state" });
    }
  });

  it("a lone change proposed while Celo was activating is neither signed nor executed once Celo is active", async () => {
    seedPair({ celoStatus: "ACTIVATING" });
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    db.fundSafe.find((s) => s.id === C)!.status = "ACTIVE";
    await expect(signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" })).rejects.toMatchObject({
      code: "change_one_chain",
    });
    // The refusal marks the row, so the card says why before anyone retries.
    expect(String(rowsOf(G)[0].errorMessage)).toMatch(/^change_one_chain:/);
    rowsOf(G)[0].errorMessage = null;
    db.fundSafeSignature.push({ id: "sig-b", transactionId: res.transactionId, ownerAddress: B, signature: sigFor("b1"), source: "LACAISSE" });
    expect(await tryExecute({ fundId: FUND.id, transactionId: res.transactionId })).toMatchObject({
      executed: false,
      reason: "pair_required",
    });
    expect(rowsOf(G)[0]).toMatchObject({ status: "PENDING" });
    expect(String(rowsOf(G)[0].errorMessage)).toMatch(/^change_one_chain:/);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    // Withdrawing it stays possible.
    await withdrawProposal({ fundId: FUND.id, safeId: G, transactionId: res.transactionId, userId: "u-a", isFundOwner: false });
    expect(rowsOf(G)).toHaveLength(0);
  });

  it("an ACTIVE Celo row gets lc2's address check: a seal that does not match blocks proposing and signing (address_mismatch)", async () => {
    vi.stubEnv("APP_CRED_KEY", "5e".repeat(32));
    try {
      seedPair();
      const celo = db.fundSafe.find((x) => x.id === C)!;
      const { sealSafeAddress } = await import("./address-seal");
      // Gnosis's seal copied onto the Celo row: it covers another chain and id.
      const gnosis = db.fundSafe.find((x) => x.id === G)!;
      Object.assign(gnosis, { setupOwners: [], setupThreshold: null });
      Object.assign(celo, { setupOwners: [], setupThreshold: null });
      gnosis.addressSeal = sealSafeAddress({ ...(gnosis as unknown as Parameters<typeof sealSafeAddress>[0]), setupOwners: [], setupThreshold: null });
      celo.addressSeal = gnosis.addressSeal;
      await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject({ code: "address_mismatch" });
      expect(db.fundSafeTransaction).toHaveLength(0);

      // Its own seal: the pair goes; then the seal is rewritten, and signing the Celo side stops.
      celo.addressSeal = sealSafeAddress({ ...(celo as unknown as Parameters<typeof sealSafeAddress>[0]), setupOwners: [], setupThreshold: null });
      await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
      const c = rowsOf(C)[0];
      celo.addressSeal = gnosis.addressSeal;
      await expect(signTransaction({ fundId: FUND.id, transactionId: String(c.id), userId: "u-b" })).rejects.toMatchObject({
        code: "address_mismatch",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("cross-fund ids are not found", async () => {
    seedPair();
    db.fundSafe.push(safeRow("foreign", 100, { fundId: "fund-2" }));
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 }, "foreign")).rejects.toMatchObject({ code: "not_found" });
    await expect(
      proposeOwnerChange({ fund: { ...FUND, id: "fund-2" }, safeId: G, userId: "u-a", input: { safeId: G, change: { kind: "CHANGE_THRESHOLD", threshold: 3 } } }),
    ).rejects.toMatchObject({ code: "not_found" });
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    const pairId = String(rowsOf(G)[0].pairId);
    expect((await getPairs("fund-2", [pairId])).size).toBe(0);
    await expect(
      proposeRejection({ fund: { ...FUND, id: "fund-2" }, safeId: G, userId: "u-a", transactionId: res.transactionId }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      withdrawProposal({ fundId: "fund-2", safeId: G, transactionId: res.transactionId, userId: "u-a", isFundOwner: true }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(proposeMatchOwners({ fund: { ...FUND, id: "fund-2" }, safeId: C, userId: "u-a" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("getPairs: both sides, Gnosis first, with status, signatures and the viewer's own", async () => {
    seedPair();
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 }, C, "u-b");
    const pairId = String(rowsOf(G)[0].pairId);
    const pairs = await getPairs(FUND.id, [pairId, "unknown"], "u-b");
    expect([...pairs.keys()]).toEqual([pairId]);
    const sides = pairs.get(pairId)!;
    expect(sides.map((s) => [s.safeId, s.chainId, s.status, s.signatures, s.iSigned])).toEqual([
      [G, 100, "PENDING", 1, true],
      [C, CELO_CHAIN_ID, "PENDING", 1, true],
    ]);
    expect(sides[0].transactionId).toBe(res.transactionId);
    expect((await getPairs(FUND.id, [pairId], "u-a")).get(pairId)!.every((s) => !s.iSigned)).toBe(true);
  });
});

describe("reject, withdraw and retry on a pair", () => {
  async function openPair() {
    seedPair();
    const res = await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    return { g: rowsOf(G)[0], c: rowsOf(C)[0], res };
  }

  it("rejects every open side, each at its own nonce", async () => {
    const { g } = await openPair();
    const res = await proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: String(g.id) });
    expect(res.pair!.map((s) => s.chainId)).toEqual([100, CELO_CHAIN_ID]);
    expect(res.pairFailures).toBeUndefined();
    const rejections = db.fundSafeTransaction.filter((t) => t.kind === "REJECTION");
    expect(rejections.map((t) => t.safeId)).toEqual([G, C]);
    expect(rejections.every((t) => (t.summary as { rejectsNonce: number }).rejectsNonce === 0)).toBe(true);
  });

  it("gives the rejections of one pair one new shared pairId, never the target's", async () => {
    const { g } = await openPair();
    await proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: String(g.id) });
    const rejections = db.fundSafeTransaction.filter((t) => t.kind === "REJECTION");
    expect(rejections).toHaveLength(2);
    const id = rejections[0].pairId;
    expect(typeof id).toBe("string");
    expect(rejections[1].pairId).toBe(id);
    expect(id).not.toBe(g.pairId);
    // getPairs shows both rejections as a pair.
    const pair = (await getPairs(FUND.id, [String(id)], "u-b")).get(String(id))!;
    expect(pair.map((s) => s.chainId)).toEqual([100, CELO_CHAIN_ID]);
  });

  it("a rejection of a single transaction has no pairId", async () => {
    seedPair();
    const sent = await proposeTokenTransfer({ fund: FUND, safeId: G, userId: "u-a", input: { safeId: G, recipient: RECIPIENT, amount: "1", token: "native" } });
    await proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: sent.transactionId });
    expect(db.fundSafeTransaction.filter((t) => t.kind === "REJECTION").map((t) => t.pairId ?? null)).toEqual([null]);
  });

  it("withdrawing one rejection of a pair withdraws both, and leaves the change", async () => {
    const { g } = await openPair();
    await proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: String(g.id) });
    const rej = db.fundSafeTransaction.find((t) => t.kind === "REJECTION" && t.safeId === G)!;
    const res = await withdrawProposal({ fundId: FUND.id, safeId: G, transactionId: String(rej.id), userId: "u-b", isFundOwner: false });
    expect(res.sides!.map((s) => s.withdrawn)).toEqual([true, true]);
    expect(db.fundSafeTransaction.filter((t) => t.kind === "REJECTION")).toHaveLength(0);
    expect(db.fundSafeTransaction).toHaveLength(2);
  });

  it("leaves an executed side alone and rejects the other", async () => {
    const { g, c } = await openPair();
    g.status = "EXECUTED";
    const res = await proposeRejection({ fund: FUND, safeId: C, userId: "u-b", transactionId: String(c.id) });
    expect(res.pair!.map((s) => s.safeId)).toEqual([C]);
    expect(db.fundSafeTransaction.filter((t) => t.kind === "REJECTION").map((t) => t.safeId)).toEqual([C]);
    expect(g.status).toBe("EXECUTED");
  });

  it("reports a side that cannot be rejected and keeps the other's rejection", async () => {
    const { g } = await openPair();
    // Celo's nonce already moved past its side.
    setChain(CELO_CHAIN_ID, ALL, 2, 5);
    const res = await proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: String(g.id) });
    expect(res.pair!.map((s) => s.safeId)).toEqual([G]);
    // One-sided: the rejection may keep its id; getPairs then returns one side.
    const lone = db.fundSafeTransaction.find((t) => t.kind === "REJECTION")!;
    expect((await getPairs(FUND.id, [String(lone.pairId)], "u-b")).get(String(lone.pairId))).toHaveLength(1);
    expect(res.pairFailures).toEqual([
      expect.objectContaining({ safeId: C, chainId: CELO_CHAIN_ID, code: "nonce" }),
    ]);
    // Asked again: Gnosis already has its rejection, Celo still cannot: nothing to do.
    await expect(
      proposeRejection({ fund: FUND, safeId: G, userId: "u-b", transactionId: String(g.id) }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("withdraws every open side", async () => {
    const { g } = await openPair();
    const res = await withdrawProposal({ fundId: FUND.id, safeId: G, transactionId: String(g.id), userId: "u-a", isFundOwner: false });
    expect(res.sides!.map((s) => [s.safeId, s.withdrawn])).toEqual([
      [G, true],
      [C, true],
    ]);
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("withdraw never touches an executed side; a side being sent refuses the whole", async () => {
    const { g, c } = await openPair();
    g.status = "EXECUTED";
    const res = await withdrawProposal({ fundId: FUND.id, safeId: C, transactionId: String(c.id), userId: "u-a", isFundOwner: false });
    expect(res.sides!.map((s) => [s.safeId, s.withdrawn])).toEqual([
      [G, false],
      [C, true],
    ]);
    expect(rowsOf(G)).toHaveLength(1);

    resetFake();
    const again = await openPair();
    again.c.status = "EXECUTING";
    const who = { fundId: FUND.id, safeId: G, transactionId: String(again.g.id), userId: "u-a", isFundOwner: false };
    await expect(withdrawNeedsStepUpFor(who)).rejects.toMatchObject({ code: "invalid_state" });
    await expect(withdrawProposal(who)).rejects.toMatchObject({ code: "invalid_state" });
    expect(rowsOf(G)).toHaveLength(1);
    expect(rowsOf(C)).toHaveLength(1);
  });

  it("withdraw-rule.ts per side: proposer without step-up, a Safe owner with it, nobody else", async () => {
    const who = (userId: string, isFundOwner = false) => ({ fundId: FUND.id, safeId: G, userId, isFundOwner });
    let { g } = await openPair();
    // The proposer: no step-up.
    expect(await withdrawNeedsStepUpFor({ ...who("u-a"), transactionId: String(g.id) })).toBe(false);
    // An owner of the Safe (on both sides): step-up, then both go.
    expect(await withdrawNeedsStepUpFor({ ...who("u-b"), transactionId: String(g.id) })).toBe(true);
    const res = await withdrawProposal({ ...who("u-b"), transactionId: String(g.id) });
    expect(res.sides!.map((s) => s.withdrawn)).toEqual([true, true]);

    // Someone who is neither proposer, owner nor fund owner: nothing goes.
    resetFake();
    ({ g } = await openPair());
    db.user.push({ id: "u-x", name: "User u-x", email: "x@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-x", role: "ADMIN" });
    await expect(withdrawProposal({ ...who("u-x"), transactionId: String(g.id) })).rejects.toMatchObject({ code: "not_owner" });
    expect(db.fundSafeTransaction).toHaveLength(2);
  });

  it("a Safe owner after someone else signed one side: nothing goes, every row locked first in a fixed order", async () => {
    const { g, c } = await openPair();
    // u-c signed the Celo side: from then on only the proposer withdraws the pair.
    db.fundSafeSignature.push({ id: "sig-c-c", transactionId: c.id, ownerAddress: Cc, signature: sigFor("c1"), source: "LACAISSE", userId: "u-c" });
    const who = { fundId: FUND.id, safeId: G, transactionId: String(g.id), userId: "u-b", isFundOwner: false };
    // Refused before any sign-in is asked.
    await expect(withdrawNeedsStepUpFor(who)).rejects.toMatchObject({ code: "withdraw_signed" });
    const locks: unknown[][] = [];
    const raw = fake.prisma.$queryRaw;
    const q = vi.spyOn(fake.prisma, "$queryRaw").mockImplementation(async (sql: TemplateStringsArray, ...v: unknown[]) => {
      expect(sql.join("?")).toBe('SELECT id FROM "FundSafeTransaction" WHERE id = ? FOR UPDATE');
      locks.push(v);
      return raw(sql, ...v);
    });
    await expect(withdrawProposal(who)).rejects.toMatchObject({ code: "withdraw_signed" });
    q.mockRestore();
    expect(rowsOf(G)).toHaveLength(1);
    expect(rowsOf(C)).toHaveLength(1);
    // Both rows locked, in id order, before any side is checked.
    expect(locks).toEqual([String(g.id), String(c.id)].sort().map((id) => [id]));
    // The proposer withdraws the whole pair, without step-up.
    const proposer = { ...who, safeId: C, transactionId: String(c.id), userId: "u-a" };
    expect(await withdrawNeedsStepUpFor(proposer)).toBe(false);
    await withdrawProposal(proposer);
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("a signature arriving on one side between the check and the delete keeps both sides", async () => {
    const { g, c } = await openPair();
    const del = fake.prisma.fundSafeTransaction.deleteMany;
    const spy = vi.spyOn(fake.prisma.fundSafeTransaction, "deleteMany").mockImplementation(async (args) => {
      const id = (args as { where: { id: string } }).where.id;
      if (id === c.id && !db.fundSafeSignature.some((x) => x.id === "sig-late")) {
        db.fundSafeSignature.push({ id: "sig-late", transactionId: c.id, ownerAddress: Cc, signature: sigFor("c1"), source: "LACAISSE", userId: "u-c" });
      }
      return del(args);
    });
    await expect(
      withdrawProposal({ fundId: FUND.id, safeId: G, transactionId: String(g.id), userId: "u-b", isFundOwner: false }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    spy.mockRestore();
    // The transaction is rolled back: the Gnosis side deleted first is back.
    expect(rowsOf(G)).toHaveLength(1);
    expect(rowsOf(C)).toHaveLength(1);
  });

  it("a fund owner who owns no Safe: refused whole once someone else signed a side", async () => {
    const { g, c } = await openPair();
    db.user.push({ id: "u-o", name: "User u-o", email: "o@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-o", role: "OWNER" });
    const who = { fundId: FUND.id, safeId: G, transactionId: String(g.id), userId: "u-o", isFundOwner: true };
    // Nobody else signed yet: step-up, then both go.
    expect(await withdrawNeedsStepUpFor(who)).toBe(true);
    resetFake();
    const again = await openPair();
    db.user.push({ id: "u-o", name: "User u-o", email: "o@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-o", role: "OWNER" });
    // u-b signed the Gnosis side only.
    db.fundSafeSignature.push({ id: "sig-b-g", transactionId: again.g.id, ownerAddress: B, signature: sigFor("b1"), source: "LACAISSE", userId: "u-b" });
    const who2 = { ...who, transactionId: String(again.g.id) };
    await expect(withdrawNeedsStepUpFor(who2)).rejects.toMatchObject({ code: "withdraw_signed" });
    await expect(withdrawProposal(who2)).rejects.toMatchObject({ code: "withdraw_signed" });
    expect(rowsOf(G)).toHaveLength(1);
    expect(rowsOf(C)).toHaveLength(1);
    void c;
  });

  it("retry works per side", async () => {
    const { g, c } = await openPair();
    // Both sides collect u-b's signature; the Celo send fails once.
    relayer.execSafeTransaction.mockImplementation(async ({ chainId }: { chainId: number }) => {
      if (chainId === CELO_CHAIN_ID) throw Object.assign(new Error("reverted"), { txHash: `0x${"cd".repeat(32)}` });
      return { txHash: EXEC_HASH };
    });
    setChain(100, ALL, 2);
    await signTransaction({ fundId: FUND.id, transactionId: String(g.id), userId: "u-b" });
    await expect(signTransaction({ fundId: FUND.id, transactionId: String(c.id), userId: "u-b" })).rejects.toThrow();
    expect(g.status).toBe("EXECUTED");
    expect(c.status).toBe("FAILED");
    relayer.execSafeTransaction.mockResolvedValue({ txHash: EXEC_HASH });
    const res = await retryExecution({ fundId: FUND.id, transactionId: String(c.id), userId: "u-a" });
    expect(res.executed).toBe(true);
    expect(c.status).toBe("EXECUTED");
  });

  it("a tampered side is refused by the check before any signature", async () => {
    const { c } = await openPair();
    c.data = changeThresholdData(BigInt(1)); // the summary still says 3
    await expect(signTransaction({ fundId: FUND.id, transactionId: String(c.id), userId: "u-b" })).rejects.toMatchObject({
      code: "tx_mismatch",
    });
    expect(db.fundSafeSignature.filter((s) => s.transactionId === c.id)).toHaveLength(1);
  });

  it("an activating Celo row: sign, withdraw, reject and retry are refused", async () => {
    seedPair({ celoStatus: "ACTIVATING" });
    db.fundSafeTransaction.push({
      id: "act", safeId: C, nonce: 0, kind: "MATCH_OWNERS", to: SAFE, value: "0", data: "0x", operation: 0,
      safeTxHash: `0x${"ab".repeat(32)}`, summary: { kind: "MATCH_OWNERS", added: [], removed: [], threshold: 2 },
      status: "PENDING", proposedById: "u-a", createdAt: new Date(), updatedAt: new Date(),
    });
    await expect(signTransaction({ fundId: FUND.id, transactionId: "act", userId: "u-a" })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      withdrawProposal({ fundId: FUND.id, safeId: C, transactionId: "act", userId: "u-a", isFundOwner: true }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    await expect(proposeRejection({ fund: FUND, safeId: C, userId: "u-a", transactionId: "act" })).rejects.toMatchObject({
      code: "invalid_state",
    });
    await expect(retryExecution({ fundId: FUND.id, transactionId: "act", userId: "u-a" })).rejects.toMatchObject({
      code: "invalid_state",
    });
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });
});

describe("match Celo to Gnosis", () => {
  // Gnosis added D after the activation; Celo is at nonce 3.
  function drifted() {
    seedPair({ celoNonce: 3 });
    db.fundSafeOwner.push({
      id: "owner-g-d", safeId: G, address: D, kind: "EXTERNAL", signerId: null, passkeyId: null, label: "Dana's wallet",
      removedAt: null,
    });
    setChain(100, [D, A, B, Cc, E], 2, 7);
  }

  it("brings Celo to Gnosis's signers at Celo's next nonce, and passes the check", async () => {
    drifted();
    const res = await proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" });
    expect(res.pair).toBeUndefined();
    const [row] = rowsOf(C);
    expect(row.kind).toBe("MATCH_OWNERS");
    expect(row.nonce).toBe(3);
    expect(row.pairId).toBeUndefined();
    expect(row.summary).toMatchObject({
      kind: "MATCH_OWNERS",
      added: [{ address: D, label: "Dana's wallet" }],
      removed: [],
      threshold: 2,
      purpose: "match",
    });
    expect(row.data).toBe(addOwnerWithThresholdData(D, BigInt(2)));
    expect((await checkRow(row, CELO_CHAIN_ID)).ok).toBe(true);
    // Without the mark the same row is an activation, which only nonce 0 may be.
    const activationLike = { ...row, summary: { ...(row.summary as object), purpose: undefined } };
    expect(await checkRow(activationLike, CELO_CHAIN_ID)).toMatchObject({ ok: false, reason: "kind" });
    expect(await checkRow({ ...row, summary: { ...(row.summary as object), purpose: "other" } }, CELO_CHAIN_ID)).toMatchObject({
      ok: false,
      reason: "kind",
    });
  });

  it("is refused when the sets are equal, a pair or a match is open, or the account is not active on Celo", async () => {
    seedPair();
    await expect(proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" })).rejects.toMatchObject({ code: "invalid_state" });
    await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    setChain(100, ALL, 3, 1);
    await expect(proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" })).rejects.toMatchObject({
      code: "owner_change_open",
    });
    resetFake();
    drifted();
    await proposeMatchOwners({ fund: FUND, safeId: C, userId: "u-a" });
    await expect(proposeMatchOwners({ fund: FUND, safeId: C, userId: "u-a" })).rejects.toMatchObject({
      code: "owner_change_open",
    });
    resetFake();
    seedPair({ celoStatus: "ACTIVATING" });
    await expect(proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" })).rejects.toMatchObject({
      code: "unsupported_chain",
    });
  });

  it("a stale match (Gnosis changed again) is refused at sign time and never executed", async () => {
    drifted();
    const res = await proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" });
    // Gnosis moves on: D is swapped for another wallet.
    setChain(100, [A, B, Cc, getAddress("0x4444444444444444444444444444444444444444")], 2, 8);
    await expect(signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" })).rejects.toMatchObject({
      code: "match_stale",
    });
    const [row] = rowsOf(C);
    expect(String(row.errorMessage)).toMatch(new RegExp(`^${MATCH_STALE_ERROR_PREFIX}`));
    expect(db.fundSafeSignature.filter((s) => s.transactionId === row.id)).toHaveLength(1);

    // Signatures gathered elsewhere (e.g. imported by sync): execution refuses.
    db.fundSafeSignature.push({ id: "sig-b", transactionId: row.id, ownerAddress: B, signature: sigFor("b1"), source: "LACAISSE" });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: res.transactionId });
    expect(exec).toMatchObject({ executed: false, reason: "stale" });
    expect(row.status).toBe("PENDING");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();

    // Gnosis back to what the match targets: it runs.
    setChain(100, [D, A, B, Cc, E], 2, 9);
    expect(await tryExecute({ fundId: FUND.id, transactionId: res.transactionId })).toMatchObject({ executed: true });
  });

  it("creates a missing passkey signer contract on Celo first", async () => {
    seedPair({ celoNonce: 2 });
    const x = `0x${"a2".repeat(32)}`;
    const y = `0x${"02".repeat(32)}`;
    const pk = derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(y), verifiers: passkeyVerifiersFor(100) });
    db.user.push({ id: "u-d", name: "User u-d", email: "d@x.test" });
    db.fundPasskeySigner.push({
      id: "pk-d", fundId: FUND.id, userId: "u-d", address: pk, credentialId: "cred-d", publicKeyX: x, publicKeyY: y,
      verifiers: "0x0100c2b78104907f722dabac4c69f826a522b2754de4", rpId: null, counter: 0, backupEligible: true,
      backupState: true, transports: "internal", deployedAt: new Date(), replacedAt: null, createdAt: new Date(),
    });
    db.fundSafeOwner.push({ id: "owner-g-pk", safeId: G, address: pk, kind: "PASSKEY", signerId: null, passkeyId: "pk-d", label: null, removedAt: null });
    setChain(100, [pk, A, B, Cc, E], 2, 5);
    relayer.passkeySignerCodeState.mockResolvedValue("absent");
    relayer.deployPasskeySigner.mockResolvedValue({ address: pk, txHash: EXEC_HASH });
    await proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" });
    expect(relayer.deployPasskeySigner).toHaveBeenCalledWith(expect.objectContaining({ chainId: CELO_CHAIN_ID }));
    expect(rowsOf(C)[0].summary).toMatchObject({ added: [{ address: pk, label: "User u-d" }] });
  });

  it("getDrift: differs, and whether an open pair or match explains it", async () => {
    drifted();
    expect(await getDrift(FUND.id, G)).toEqual({ differs: true, explainedByOpenPair: false, gnosisOnlyOpen: false });
    await proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" });
    expect(await getDrift(FUND.id, G)).toEqual({ differs: true, explainedByOpenPair: true, gnosisOnlyOpen: false });
    expect(await getDrift("fund-2", G)).toBeNull();
    expect(await getDrift(FUND.id, C)).toBeNull(); // a Celo id is not a primary
    setChain(100, ALL, 2);
    expect(await getDrift(FUND.id, G)).toEqual({ differs: false, explainedByOpenPair: false, gnosisOnlyOpen: false });
  });
});

describe("Gnosis only, when Celo is behind or unreachable", () => {
  const only = (c: Record<string, unknown>, safeId = G, userId = "u-a") =>
    proposeOwnerChange({ fund: FUND, safeId, userId, input: { safeId, change: c, gnosisOnly: true } as never });

  // A member with a passkey signer whose contract is missing on Celo.
  function passkeyMember() {
    const x = `0x${"a1".repeat(32)}`;
    const y = `0x${"02".repeat(32)}`;
    const pk = derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(y), verifiers: passkeyVerifiersFor(100) });
    db.user.push({ id: "u-d", name: "User u-d", email: "d@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-d", role: "ADMIN" });
    db.fundPasskeySigner.push({
      id: "pk-d", fundId: FUND.id, userId: "u-d", address: pk, credentialId: "cred-d", publicKeyX: x, publicKeyY: y,
      verifiers: "0x0100c2b78104907f722dabac4c69f826a522b2754de4", rpId: null, counter: 0, backupEligible: true,
      backupState: true, transports: "internal", deployedAt: new Date(), replacedAt: null, createdAt: new Date(),
    });
    relayer.passkeySignerCodeState.mockImplementation(async ({ chainId }: { chainId: number }) =>
      chainId === CELO_CHAIN_ID ? "absent" : "match",
    );
    return pk;
  }

  it("(a) chains differ: refused as the pair, accepted as one marked Gnosis row", async () => {
    seedPair();
    setChain(CELO_CHAIN_ID, [A, B, D], 2);
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject({
      code: "pair_impossible",
      reason: "chains_differ",
    });
    const res = await only({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    expect(res.pair).toBeUndefined();
    expect(rowsOf(C)).toHaveLength(0);
    expect(rowsOf(G)).toHaveLength(1);
    expect(rowsOf(G)[0].kind).toBe("CHANGE_THRESHOLD");
    expect(rowsOf(G)[0].pairId ?? null).toBeNull();
    expect(rowsOf(G)[0].summary).toMatchObject({ kind: "CHANGE_THRESHOLD", threshold: 3, scope: "gnosis_only" });
    expect((await checkRow(rowsOf(G)[0], 100)).ok).toBe(true);
  });

  it("(b) Celo cannot be read: refused as the pair, accepted as Gnosis only", async () => {
    seedPair();
    const read = relayer.readSafeState.getMockImplementation()!;
    relayer.readSafeState.mockImplementation(async (a: { chainId: number }) => {
      if (a.chainId === CELO_CHAIN_ID) throw new SafeError("relayer_failed", "rpc down");
      return read(a);
    });
    await expect(change({ kind: "REMOVE_OWNER", address: Cc, threshold: 2 })).rejects.toMatchObject({
      code: "pair_impossible",
      reason: "celo_unreadable",
    });
    expect(db.fundSafeTransaction).toHaveLength(0);
    await only({ kind: "REMOVE_OWNER", address: Cc, threshold: 2 });
    expect(rowsOf(G)[0].summary).toMatchObject({ kind: "REMOVE_OWNER", owner: Cc, scope: "gnosis_only" });
    expect(rowsOf(C)).toHaveLength(0);
  });

  it("(c) the new signer's contract cannot be created on Celo: refused as the pair, accepted as Gnosis only", async () => {
    seedPair();
    const pk = passkeyMember();
    relayer.deployPasskeySigner.mockRejectedValue(new SafeError("relayer_no_gas", "no CELO"));
    const input = { kind: "ADD_OWNER", memberUserId: "u-d", memberSignerAddress: pk, threshold: 2 };
    await expect(change(input)).rejects.toMatchObject({ code: "pair_impossible", reason: "celo_signer" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    relayer.deployPasskeySigner.mockRejectedValue(new SafeError("relayer_failed", "send failed"));
    await only(input);
    expect(rowsOf(G)[0].summary).toMatchObject({ kind: "ADD_OWNER", owner: pk, scope: "gnosis_only" });
    expect(rowsOf(C)).toHaveLength(0);
  });

  it("(c) only a send failure counts: a key failing validation, or a refused external owner, stays a refusal", async () => {
    seedPair();
    const pk = passkeyMember();
    relayer.deployPasskeySigner.mockResolvedValue({ address: D, txHash: EXEC_HASH }); // not the key's address
    const input = { kind: "ADD_OWNER", memberUserId: "u-d", memberSignerAddress: pk, threshold: 2 };
    await expect(change(input)).rejects.toMatchObject({ code: "signer_mismatch" });
    await expect(only(input)).rejects.toMatchObject({ code: "signer_mismatch" });
    code.set(`${CELO_CHAIN_ID}:${D.toLowerCase()}`, "0x6080");
    const ext = { kind: "ADD_OWNER", address: D, label: "Ledger", holder: { name: "Dana" }, acknowledged: true, threshold: 2 };
    await expect(only(ext)).rejects.toMatchObject({ code: "owner_refused" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("the flag while the pair is possible: refused with pair_possible, nothing written", async () => {
    seedPair();
    await expect(only({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject({ code: "pair_possible" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    // And the pair still goes through.
    expect((await change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).pair).toHaveLength(2);
  });

  it("the flag from the Celo row is refused", async () => {
    seedPair();
    setChain(CELO_CHAIN_ID, [A, B, D], 2);
    await expect(only({ kind: "CHANGE_THRESHOLD", threshold: 3 }, C)).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("on a one-chain account the flag changes nothing and marks nothing", async () => {
    seedPair({ celoStatus: "ACTIVATING" });
    await only({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    expect(rowsOf(G)[0].summary).not.toHaveProperty("scope");
  });

  it("the owner rules, the reviewed address and the signer check apply as before", async () => {
    seedPair();
    setChain(CELO_CHAIN_ID, [A, B, D], 2);
    await expect(only({ kind: "CHANGE_THRESHOLD", threshold: 4 })).rejects.toMatchObject({ code: "rules_spare_owner" });
    await expect(only({ kind: "CHANGE_THRESHOLD", threshold: 3 }, G, "u-x")).rejects.toMatchObject({ code: "not_owner" });
    const pk = passkeyMember();
    await expect(
      only({ kind: "ADD_OWNER", memberUserId: "u-d", memberSignerAddress: D, threshold: 2 }),
    ).rejects.toMatchObject({ code: "owner_key_changed" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(pk).toBeTruthy();
  });

  it("is signed and executed, also once Celo is readable and equal again", async () => {
    for (const equalAgain of [false, true]) {
      resetFake();
      seedPair();
      setChain(CELO_CHAIN_ID, [A, B, D], 2);
      const res = await only({ kind: "CHANGE_THRESHOLD", threshold: 3 });
      if (equalAgain) setChain(CELO_CHAIN_ID, ALL, 2);
      const signed = await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
      expect(signed.executed).toBe(true);
      expect(rowsOf(G)[0].errorMessage ?? null).toBeNull();
      expect(relayer.execSafeTransaction).toHaveBeenCalled();
      relayer.execSafeTransaction.mockClear();
    }
  });

  it("an open pair whose Gnosis half ran and whose Celo half is stuck does not block it", async () => {
    seedPair();
    await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    rowsOf(G)[0].status = "EXECUTED";
    setChain(100, ALL, 3, 1);
    const res = await only({ kind: "REMOVE_OWNER", address: Cc, threshold: 2 });
    expect(rowsOf(G).find((r) => r.id === res.transactionId)!.summary).toMatchObject({ scope: "gnosis_only" });
  });

  it("an open Gnosis-only change: the drift says so (not explained by a pair) and the match waits for it", async () => {
    seedPair();
    setChain(CELO_CHAIN_ID, [A, B, D], 2);
    const res = await only({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    expect(await getDrift(FUND.id, G)).toEqual({ differs: true, explainedByOpenPair: false, gnosisOnlyOpen: true });
    await expect(proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" })).rejects.toMatchObject({
      code: "owner_change_open",
    });
    await withdrawProposal({ fundId: FUND.id, safeId: G, transactionId: res.transactionId, userId: "u-a", isFundOwner: false });
    expect(await getDrift(FUND.id, G)).toEqual({ differs: true, explainedByOpenPair: false, gnosisOnlyOpen: false });
    await proposeMatchOwners({ fund: FUND, safeId: G, userId: "u-a" });
    expect(rowsOf(C)).toHaveLength(1);
  });

  it("the mark does not make a Celo row or a match signable alone", async () => {
    seedPair();
    // A database writer adds the mark to rows it should not be on.
    await change({ kind: "CHANGE_THRESHOLD", threshold: 3 });
    const celoSide = rowsOf(C)[0];
    celoSide.pairId = null;
    celoSide.summary = { ...(celoSide.summary as object), scope: "gnosis_only" };
    expect((await checkRow(celoSide, CELO_CHAIN_ID)).ok).toBe(false);
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: String(celoSide.id), userId: "u-b" }),
    ).rejects.toMatchObject({ code: "tx_mismatch" });
  });
});

describe("Celo sends", () => {
  const send = (token: string, amount = "1.5", recipient: string = RECIPIENT) =>
    proposeTokenTransfer({ fund: FUND, safeId: C, userId: "u-a", input: { safeId: C, recipient, amount, token } as never });

  it("CELO: a plain value transfer, checked with Celo's context", async () => {
    seedPair();
    await send("native");
    const [row] = rowsOf(C);
    expect(row).toMatchObject({ to: RECIPIENT, value: "1500000000000000000", data: "0x" });
    expect(row.summary).toMatchObject({ token: "native", symbol: "CELO", contract: null });
    expect((await checkRow(row, CELO_CHAIN_ID)).ok).toBe(true);
  });

  it("a Celo token in its Celo decimals, though the same address is registered on Gnosis with others", async () => {
    seedPair();
    db.fundDisplayToken.push({ id: "dt-g", fundId: FUND.id, chainId: 100, address: USDC, symbol: "USDC.e", name: "g", decimals: 6 });
    db.fundDisplayToken.push({ id: "dt-c", fundId: FUND.id, chainId: CELO_CHAIN_ID, address: USDC, symbol: "cUSD", name: "c", decimals: 18 });
    await send(`custom:${USDC.toLowerCase()}`, "2");
    const [row] = rowsOf(C);
    expect(row.to).toBe(USDC);
    expect(row.summary).toMatchObject({ symbol: "cUSD", amount: "2" });
    expect(String(row.data)).toContain((BigInt(2) * BigInt(10) ** BigInt(18)).toString(16));
    expect((await checkRow(row, CELO_CHAIN_ID)).ok).toBe(true);
  });

  it("refuses a Gnosis-only token, the fund token and CELO's token contract as recipient", async () => {
    seedPair();
    db.fundDisplayToken.push({ id: "dt-g", fundId: FUND.id, chainId: 100, address: USDC, symbol: "USDC.e", name: "g", decimals: 6 });
    await expect(send(`custom:${USDC.toLowerCase()}`)).rejects.toMatchObject({ message: "Token not enabled" });
    await expect(send("fund")).rejects.toMatchObject({ code: "unsupported_chain" });
    await expect(send("eure")).rejects.toMatchObject({ message: "Token not enabled" });
    await expect(send("native", "1", CELO_TOKEN_ADDRESS)).rejects.toMatchObject({ code: "recipient_refused" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("executes without a token operation row", async () => {
    seedPair({ threshold: 1 });
    const res = await send("native");
    expect(res.executed).toBe(true);
    expect(db.tokenOperation).toHaveLength(0);
  });

  it("relayer_no_gas before sending when the relayer's CELO is short; the row keeps its signatures", async () => {
    seedPair({ threshold: 1 });
    gas.balance = BigInt(1000);
    gas.price = BigInt(25_000_000_000);
    await expect(send("native")).rejects.toMatchObject({ code: "relayer_no_gas" });
    const [row] = rowsOf(C);
    expect(row.status).toBe("PENDING");
    expect(String(row.errorMessage)).toMatch(/^relayer_no_gas:/);
    expect(db.fundSafeSignature).toHaveLength(1);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    // Funded: retry through a fresh attempt.
    gas.balance = BigInt(10) ** BigInt(18);
    expect(await tryExecute({ fundId: FUND.id, transactionId: String(row.id) })).toMatchObject({ executed: true });
  });

  it("relayer_no_gas: the row is retried by an owner once the relayer is funded", async () => {
    seedPair({ threshold: 1 });
    gas.balance = BigInt(1000);
    gas.price = BigInt(25_000_000_000);
    await expect(send("native")).rejects.toMatchObject({ code: "relayer_no_gas" });
    const [row] = rowsOf(C);
    await expect(retryExecution({ fundId: FUND.id, transactionId: String(row.id), userId: "u-a" })).rejects.toMatchObject({
      code: "relayer_no_gas",
    });
    expect(row.status).toBe("PENDING");
    gas.balance = BigInt(10) ** BigInt(18);
    expect(await retryExecution({ fundId: FUND.id, transactionId: String(row.id), userId: "u-a" })).toMatchObject({
      executed: true,
    });
    expect(row.status).toBe("EXECUTED");
  });

  it("retry still refuses a PENDING row with another error", async () => {
    seedPair({ threshold: 1 });
    gas.balance = BigInt(1000);
    gas.price = BigInt(25_000_000_000);
    await expect(send("native")).rejects.toMatchObject({ code: "relayer_no_gas" });
    const [row] = rowsOf(C);
    row.errorMessage = "check_unavailable: rpc down";
    await expect(retryExecution({ fundId: FUND.id, transactionId: String(row.id), userId: "u-a" })).rejects.toMatchObject({
      code: "invalid_state",
    });
  });

  it("Gnosis executions read no relayer balance (unchanged)", async () => {
    seedPair({ threshold: 1 });
    const getBalance = vi.fn();
    relayer.publicClientFor.mockImplementation(() => ({ getCode: async () => "0x", getBalance }));
    await proposeTokenTransfer({ fund: FUND, safeId: G, userId: "u-a", input: { safeId: G, recipient: RECIPIENT, amount: "1", token: "native" } });
    expect(getBalance).not.toHaveBeenCalled();
    expect(relayer.execSafeTransaction).toHaveBeenCalledTimes(1);
  });

  it("conversions refuse a Celo row", async () => {
    seedPair();
    const celo = { ...db.fundSafe.find((s) => s.id === C)!, owners: [] } as never;
    await expect(
      proposeConversionStep({ fund: FUND, safe: celo, userId: "u-a", conversionId: "conv", calls: [], summary: {} as never }),
    ).rejects.toMatchObject({ code: "unsupported_chain" });
  });
});

describe("rename, archive and unarchive cover both rows", () => {
  const name = (id: string) => db.fundSafe.find((s) => s.id === id)?.name;
  const archived = (id: string) => db.fundSafe.find((s) => s.id === id)?.archivedAt;

  it("renames both, from either id", async () => {
    seedPair();
    await renameSafe({ fundId: FUND.id, safeId: C, name: "Main", userId: "u-a", isFundOwner: false });
    expect([name(G), name(C)]).toEqual(["Main", "Main"]);
    await renameSafe({ fundId: FUND.id, safeId: G, name: "Other", userId: "u-a", isFundOwner: false });
    expect([name(G), name(C)]).toEqual(["Other", "Other"]);
  });

  it("archives and unarchives both; a Celo row never alone", async () => {
    seedPair();
    await expect(archiveSafe({ fund: FUND, safeId: C, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "invalid_state",
    });
    await archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: false });
    expect(archived(G)).toBeInstanceOf(Date);
    expect(archived(C)).toBeInstanceOf(Date);
    // Holdings read on each chain.
    expect(holdings.safeHoldsValue.mock.calls.map(([, s]) => s.chainId)).toEqual([100, CELO_CHAIN_ID]);
    await expect(unarchiveSafe({ fundId: FUND.id, safeId: C, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "invalid_state",
    });
    await unarchiveSafe({ fundId: FUND.id, safeId: G, userId: "u-a", isFundOwner: false });
    expect([archived(G), archived(C)]).toEqual([null, null]);
  });

  it("refuses while Celo holds value, a Celo read fails, or Celo has open transactions", async () => {
    seedPair();
    holdings.safeHoldsValue.mockImplementation(async (_f: unknown, s: { chainId: number }) => s.chainId === CELO_CHAIN_ID);
    await expect(archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "holds_value",
    });
    holdings.safeHoldsValue.mockImplementation(async (_f: unknown, s: { chainId: number }) =>
      s.chainId === CELO_CHAIN_ID ? null : false,
    );
    await expect(archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "relayer_failed",
    });
    holdings.safeHoldsValue.mockResolvedValue(false);
    await proposeTokenTransfer({ fund: FUND, safeId: C, userId: "u-a", input: { safeId: C, recipient: RECIPIENT, amount: "1", token: "native" } });
    await expect(archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "invalid_state",
    });
    expect([archived(G), archived(C)]).toEqual([null, null]);
  });

  it("deletes an activating row; refused while deploying", async () => {
    seedPair({ celoStatus: "DEPLOYING" });
    await expect(archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: true })).rejects.toMatchObject({
      code: "invalid_state",
    });
    db.fundSafe.find((s) => s.id === C)!.status = "ACTIVATING";
    db.fundSafeTransaction.push({ id: "act", safeId: C, nonce: 0, kind: "MATCH_OWNERS", status: "PENDING", safeTxHash: "0x01" });
    await archiveSafe({ fund: FUND, safeId: G, userId: "u-a", isFundOwner: true });
    expect(db.fundSafe.map((s) => s.id)).toEqual([G]);
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(archived(G)).toBeInstanceOf(Date);
  });
});

