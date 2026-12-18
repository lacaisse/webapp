// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// services/safe/sync.ts against an in-memory Prisma (test-fake-prisma.ts),
// with the real proposals.ts for execution / bookkeeping. Chain reads, the
// Safe queue service and signature recovery are faked.
vi.mock("server-only", () => ({}));
// No Celo activation holds a key here (key-hold.ts has its own tests).
vi.mock("@/services/safe/key-hold", () => ({ serverKeyHeldForCelo: async () => false }));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./test-fake-prisma")).fake.prisma,
}));

const relayer = vi.hoisted(() => ({
  isRelayerConfigured: vi.fn(),
  readSafeState: vi.fn(),
  deploySafe: vi.fn(),
  execSafeTransaction: vi.fn(),
  errorTxHash: vi.fn(() => null),
  findSafeExecution: vi.fn(),
  readSafeConfig: vi.fn(),
  describeSafeConfigDrift: vi.fn<() => string | null>(() => null),
  verifyContractSignature: vi.fn(),
  hasContractCode: vi.fn(),
}));
vi.mock("@/services/safe/relayer", () => relayer);

const txService = vi.hoisted(() => ({
  isTxServiceEnabled: vi.fn(),
  proposeTransaction: vi.fn(),
  confirmTransaction: vi.fn(),
  listPendingTransactions: vi.fn(),
}));
vi.mock("@/services/safe/tx-service", () => txService);

vi.mock("@/services/safe/signer", () => ({
  findFundSigner: vi.fn(),
  signSafeTxWithSigner: vi.fn(),
}));

const recoverSafeTxSigner = vi.hoisted(() => vi.fn());
vi.mock("@/services/safe/safe-tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./safe-tx")>()),
  recoverSafeTxSigner,
}));

const alerts = vi.hoisted(() => ({ notifySafe: vi.fn() }));
vi.mock("@/services/safe/alerts", () => alerts);
vi.mock("@/services/safe/verify/context", () => ({
  txContextFor: vi.fn(async () => ({ tokens: [], orders: [] })),
}));
// The rows here carry stand-in hashes: the check passes unless a test says
// otherwise (proposals.test.ts runs the real one).
const verify = vi.hoisted(() => ({
  checkSafeTx: vi.fn((): { ok: boolean; reason?: string; decoded: null } => ({ ok: true, decoded: null })),
}));
vi.mock("@/services/safe/verify/types", () => verify);

vi.mock("@/services/transaction-annotation/annotate", () => ({
  annotateTransaction: vi.fn(),
  ANNOTATION_KINDS: { safeTransfer: "SAFE_TRANSFER" },
  ANNOTATION_TRIGGERS: { safeTransfer: "SAFE_TRANSFER" },
}));

import { sealWith, type SealedSafe } from "./address-seal-core";
import { contractSignature, encodeWebAuthnSignature } from "./passkey-signature";
import { safeAddressFor, sortSafeOwners } from "./safe-address";
import { fake, resetFake } from "./test-fake-prisma";
import { getPairs } from "./paired";
import { syncSafe } from "./sync";
import type { TxServiceMultisigTx } from "./tx-service";
import type { Address, Hex } from "./types";

const db = fake.db;
const FUND_ID = "fund-1";
const SAFE_ID = "safe-1";
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0x3333333333333333333333333333333333333333");
const RECIPIENT = getAddress("0x9999999999999999999999999999999999999999");
const A = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"); // member
const X = getAddress("0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"); // external
const Y = getAddress("0x7777777777777777777777777777777777777777");
const P = getAddress("0x1111111111111111111111111111111111111111"); // a member's passkey signer
const EXEC_HASH = `0x${"e1".repeat(32)}`;
const EXT_HASH = `0x${"e2".repeat(32)}`;
const sig = (b: string) => `0x${b.repeat(65)}`;

// A pending transaction as listPendingTransactions returns it.
function remoteTx(
  hash: string,
  confirmations: { owner: string; signature: string; signatureType?: string }[],
): TxServiceMultisigTx {
  return {
    safe: SAFE,
    chainId: 100,
    safeTxHash: hash as Hex,
    nonce: 0,
    to: A,
    value: "0",
    data: null,
    operation: 0,
    txHash: null,
    executed: false,
    failed: null,
    created: "",
    proposer: null,
    confirmations: confirmations.map((c) => ({
      owner: c.owner as Address,
      signature: c.signature as Hex,
      signatureType: c.signatureType ?? "EOA",
      created: "",
    })),
  };
}

function chain(owners: string[], threshold: number, nonce: number) {
  relayer.readSafeState.mockResolvedValue({ deployed: true, owners, threshold, nonce });
}

function addTx(over: Record<string, unknown> = {}) {
  const row = {
    id: `tx-${db.fundSafeTransaction.length + 1}`,
    safeId: SAFE_ID,
    nonce: 0,
    kind: "TOKEN_TRANSFER",
    to: TOKEN,
    value: "0",
    data: "0x",
    operation: 0,
    safeTxHash: `0x${String(db.fundSafeTransaction.length + 1).padStart(64, "0")}`,
    summary: { kind: "TOKEN_TRANSFER", amount: "5", recipient: RECIPIENT, recipientLabel: null },
    note: null,
    status: "PENDING",
    proposedById: "u-a",
    txHash: null,
    executedAt: null,
    executedBy: null,
    errorMessage: null,
    tokenOperationId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
  db.fundSafeTransaction.push(row);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFake();
  relayer.isRelayerConfigured.mockReturnValue(true);
  relayer.execSafeTransaction.mockResolvedValue({ txHash: EXEC_HASH });
  txService.isTxServiceEnabled.mockReturnValue(true);
  txService.listPendingTransactions.mockResolvedValue([]);
  relayer.findSafeExecution.mockResolvedValue(null);
  relayer.readSafeConfig.mockResolvedValue({});
  relayer.describeSafeConfigDrift.mockReturnValue(null);
  verify.checkSafeTx.mockReturnValue({ ok: true, decoded: null });

  db.fundSigner.push({ id: "signer-a", fundId: FUND_ID, userId: "u-a", address: A, privateKeyEnc: "enc" });
  db.fundSafe.push({
    id: SAFE_ID,
    fundId: FUND_ID,
    name: "Treasury",
    chainId: 100,
    saltNonce: "1",
    address: SAFE,
    threshold: 2,
    status: "ACTIVE",
    archivedAt: null,
    lastSyncedAt: null,
    errorMessage: null,
  });
  db.fundSafeOwner.push(
    { id: "o-a", safeId: SAFE_ID, address: A, kind: "MEMBER", signerId: "signer-a", label: null, removedAt: null },
    { id: "o-x", safeId: SAFE_ID, address: X, kind: "EXTERNAL", signerId: null, label: "Bank", removedAt: null },
  );
  chain([A, X], 2, 0);
});

function passkeyOf(userId: string, address: string, over: Record<string, unknown> = {}) {
  return {
    id: `pk-${userId}`,
    fundId: FUND_ID,
    userId,
    address,
    credentialId: `cred-${userId}`,
    publicKeyX: "0x01",
    publicKeyY: "0x02",
    verifiers: "0x0100",
    counter: 0,
    backupEligible: true,
    backupState: true,
    transports: null,
    deployedAt: new Date(),
    replacedAt: null,
    createdAt: new Date(),
    ...over,
  };
}

/** A passkey module signature (the contract signature's dynamic part) made on `origin`. */
function webauthnPart(origin: string, fields?: string): `0x${string}` {
  return encodeWebAuthnSignature({
    authenticatorData: `0x${"ab".repeat(32)}0500000001`,
    clientDataFields: fields ?? `"origin":"${origin}","crossOrigin":false`,
    r: BigInt(1),
    s: BigInt(2),
  });
}

describe("passkey owners in sync", () => {
  it("adds a chain owner held by a member's passkey signer as PASSKEY", async () => {
    db.fundPasskeySigner.push(passkeyOf("u-p", P));
    chain([A, X, P], 2, 0);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const row = db.fundSafeOwner.find((o) => o.address === P);
    expect(row).toMatchObject({ kind: "PASSKEY", passkeyId: "pk-u-p", signerId: null, removedAt: null });
  });

  it("imports a contract-signature confirmation only when the owner contract accepts it", async () => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SIGNING_HOST", "");
    db.fund.push({ id: FUND_ID, domain: "acme.lacaisse.eu" });
    db.fundPasskeySigner.push(passkeyOf("u-p", P));
    db.fundSafeOwner.push({ id: "o-p", safeId: SAFE_ID, address: P, kind: "PASSKEY", signerId: null, passkeyId: "pk-u-p", label: null, removedAt: null });
    chain([A, X, P], 3, 0);
    const tx = addTx({ safeTxHash: EXT_HASH });
    const dyn = webauthnPart("https://acme.lacaisse.eu");
    const sig = contractSignature(P, dyn);
    txService.listPendingTransactions.mockResolvedValue([
      remoteTx(EXT_HASH, [{ owner: P, signature: sig, signatureType: "CONTRACT_SIGNATURE" }]),
    ]);
    relayer.verifyContractSignature.mockResolvedValueOnce(false);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafeSignature.filter((s) => s.transactionId === tx.id)).toHaveLength(0);
    expect(relayer.verifyContractSignature).toHaveBeenCalledWith({ chainId: 100, owner: P, hash: EXT_HASH, signature: dyn });
    expect(recoverSafeTxSigner).not.toHaveBeenCalled();

    relayer.verifyContractSignature.mockResolvedValueOnce(true);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const stored = db.fundSafeSignature.find((s) => s.transactionId === tx.id);
    expect(stored).toMatchObject({ ownerAddress: P, source: "SAFE_WALLET", signature: sig });
    vi.unstubAllEnvs();
  });

  it("retires a legacy key once its migration swap executed, and erases it once no Safe at all lists it", async () => {
    db.fundPasskeySigner.push(passkeyOf("u-a", P));
    addTx({
      kind: "SWAP_OWNER",
      status: "EXECUTED",
      nonce: 0,
      summary: { kind: "SWAP_OWNER", oldOwner: A, oldOwnerLabel: null, newOwner: P, newOwnerLabel: null, migration: "server_key" },
    });
    // An ARCHIVED Safe still lists A (it could be unarchived): retired, ciphertext kept.
    db.fundSafe.push({ ...db.fundSafe[0]!, id: "safe-2", address: Y, archivedAt: new Date() });
    db.fundSafeOwner.push({ id: "o-a2", safeId: "safe-2", address: A, kind: "MEMBER", signerId: "signer-a", label: null, removedAt: null });
    chain([P, X], 2, 1);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const signer = db.fundSigner.find((s) => s.id === "signer-a")!;
    expect(signer.retiredAt).toBeInstanceOf(Date);
    expect(signer.privateKeyEnc).toBe("enc");
    expect(db.fundSafeOwner.find((o) => o.id === "o-a")!.removedAt).toBeInstanceOf(Date);

    // A key that never migrated is never erased, even when nothing lists it.
    db.fundSigner.push({ id: "signer-z", fundId: FUND_ID, userId: "u-z", address: Y, privateKeyEnc: "enc-z", retiredAt: null });

    // The other Safe dropped A on chain: nothing lists A any more → erased.
    db.fundSafeOwner.find((o) => o.id === "o-a2")!.removedAt = new Date();
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(signer.privateKeyEnc).toBeNull();
    expect(signer.keyDeletedAt).toBeInstanceOf(Date);
    expect(db.fundSigner.find((s) => s.id === "signer-z")!.privateKeyEnc).toBe("enc-z");
  });
});

describe("syncSafe", () => {
  it("imports a verified Safe{Wallet} confirmation and executes at threshold", async () => {
    const tx = addTx();
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });
    txService.listPendingTransactions.mockResolvedValue([
      remoteTx(tx.safeTxHash, [{ owner: X.toLowerCase(), signature: sig("2b") }]),
    ]);
    recoverSafeTxSigner.mockResolvedValue(X);

    const res = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(res).toMatchObject({ synced: true, executed: 1, errors: 0 });
    expect(txService.listPendingTransactions).toHaveBeenCalledTimes(1);
    const imported = db.fundSafeSignature.find((s) => s.ownerAddress === X);
    expect(imported).toMatchObject({ source: "SAFE_WALLET", signature: sig("2b") });
    expect(relayer.execSafeTransaction).toHaveBeenCalledTimes(1);
    expect(tx).toMatchObject({ status: "EXECUTED", executedBy: "relayer", txHash: EXEC_HASH });
    expect(db.fundSafe[0].lastSyncedAt).toBeInstanceOf(Date);
  });

  it("skips a confirmation whose signature does not recover to its owner", async () => {
    const tx = addTx();
    txService.listPendingTransactions.mockResolvedValue([
      remoteTx(tx.safeTxHash, [{ owner: X, signature: sig("2b") }]),
    ]);
    recoverSafeTxSigner.mockResolvedValue(Y);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(db.fundSafeSignature).toHaveLength(0);
    expect(tx.status).toBe("PENDING");
    warn.mockRestore();
  });

  it("marks a transaction executed outside La Caisse as EXECUTED external (from the Safe's event)", async () => {
    const tx = addTx();
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue({ txHash: EXT_HASH, success: true, blockNumber: BigInt(1) });

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(relayer.findSafeExecution).toHaveBeenCalledWith(
      expect.objectContaining({ safeTxHash: tx.safeTxHash }),
    );
    expect(tx).toMatchObject({ status: "EXECUTED", executedBy: "external", txHash: EXT_HASH });
    expect(tx.executedAt).toBeInstanceOf(Date);
    expect(db.tokenOperation).toHaveLength(1);
    expect(db.tokenOperation[0]).toMatchObject({ type: "TRANSFER", amount: "5", txHash: EXT_HASH });
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("supersedes PENDING and FAILED transactions whose nonce was consumed by another tx", async () => {
    const pending = addTx({ nonce: 0 });
    const failed = addTx({ nonce: 0, status: "FAILED", errorMessage: "relayer_failed: boom" });
    chain([A, X], 2, 1);

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(pending.status).toBe("SUPERSEDED");
    expect(failed.status).toBe("SUPERSEDED");
  });

  it("recovers a FAILED relayer execution that did mine (lost bookkeeping)", async () => {
    const tx = addTx({ nonce: 0, status: "FAILED", txHash: EXEC_HASH, errorMessage: "execution timed out" });
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue({ txHash: EXEC_HASH, success: true, blockNumber: BigInt(1) });

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(tx).toMatchObject({ status: "EXECUTED", executedBy: "relayer", txHash: EXEC_HASH });
    expect(db.tokenOperation).toHaveLength(1);
  });

  it("re-proposes to the queue service a PENDING tx the service does not know", async () => {
    const tx = addTx();
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(txService.proposeTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ safeTxHash: tx.safeTxHash, signature: sig("1a") }),
    );
    expect(txService.proposeTransaction.mock.calls[0][0]).not.toHaveProperty("sender");
  });

  it("skips the mirror for the pass when the queue list fails, and runs the rest", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tx = addTx();
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });
    txService.listPendingTransactions.mockRejectedValue(new Error("HTTP 429: rate limited"));

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(txService.listPendingTransactions).toHaveBeenCalledTimes(1);
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
    expect(tx.errorMessage ?? null).toBeNull();
    expect(warn).toHaveBeenCalledWith("[safe-sync] queue service list failed", SAFE_ID, expect.stringContaining("429"));
    // The rest of the pass still ran: the safe was marked synced.
    expect(db.fundSafe.find((s) => s.id === SAFE_ID)?.lastSyncedAt).toBeInstanceOf(Date);
    warn.mockRestore();
  });

  it("never touches the Transaction Service for a Safe with team-only owners", async () => {
    db.fundSafeOwner.splice(1, 1); // drop the external owner
    chain([A], 1, 0);
    addTx();
    relayer.isRelayerConfigured.mockReturnValue(false);

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(txService.listPendingTransactions).not.toHaveBeenCalled();
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
  });

  it("fails a stuck EXECUTING transaction after 10 minutes", async () => {
    const tx = addTx({ status: "EXECUTING", updatedAt: new Date(Date.now() - 11 * 60 * 1000) });

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(tx).toMatchObject({ status: "FAILED", errorMessage: "execution timed out" });
  });

  it("adds an owner that appeared on chain as EXTERNAL and updates the threshold", async () => {
    chain([A, X, Y], 3, 0);

    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    const added = db.fundSafeOwner.find((o) => o.address === Y);
    expect(added).toMatchObject({ kind: "EXTERNAL", label: null, removedAt: null });
    expect(db.fundSafe[0].threshold).toBe(3);
  });

  it("marks an owner gone from chain as removed, and restores it when it returns", async () => {
    chain([A], 1, 0);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const x = db.fundSafeOwner.find((o) => o.address === X)!;
    expect(x.removedAt).toBeInstanceOf(Date);
    expect(db.fundSafeOwner.find((o) => o.address === A)!.removedAt).toBeNull();

    chain([A, X], 1, 0);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(x.removedAt).toBeNull();
  });

  it("skips a recent sync unless forced, and never syncs another fund's Safe", async () => {
    db.fundSafe[0].lastSyncedAt = new Date();
    expect(await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID })).toMatchObject({ synced: false });
    expect(await syncSafe({ fundId: "fund-2", safeId: SAFE_ID, force: true })).toMatchObject({ synced: false });
    expect(relayer.readSafeState).not.toHaveBeenCalled();
  });

  it("keeps a PENDING tx and notes the problem on the safe when the execution lookup fails", async () => {
    const tx = addTx();
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockRejectedValue(new Error("eth_getLogs: block range too wide"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(res).toMatchObject({ synced: true, executed: 0, errors: 1 });
    expect(tx.status).toBe("PENDING");
    expect(db.fundSafe[0].errorMessage).toBe(
      `sync: execution lookup failed (${tx.id}): eth_getLogs: block range too wide`,
    );
    expect(db.fundSafe[0].lastSyncedAt).toBeInstanceOf(Date);

    // The next clean pass clears the note.
    relayer.findSafeExecution.mockResolvedValue({ txHash: EXT_HASH, success: true, blockNumber: BigInt(1) });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(tx.status).toBe("EXECUTED");
    expect(db.fundSafe[0].errorMessage).toBeNull();
    warn.mockRestore();
  });

  it("stores the error on the safe when the chain read fails", async () => {
    relayer.readSafeState.mockRejectedValue(new Error("rpc down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });

    expect(res.synced).toBe(false);
    expect(db.fundSafe[0].errorMessage).toBe("sync: rpc down");
    warn.mockRestore();
  });
});

describe("syncSafe configuration drift (S6)", () => {
  it("records non-canonical wiring on the Safe and stops executing until it clears", async () => {
    // Fully signed at threshold 1 — would execute on a clean Safe.
    const tx = addTx({ nonce: 1 });
    db.fundSafeSignature.push({
      id: "sig-a",
      transactionId: tx.id,
      ownerAddress: A,
      signature: sig("1a"),
      source: "LACAISSE",
    });
    chain([A, X], 1, 1);
    relayer.describeSafeConfigDrift.mockReturnValue("module(s) 0x2222222222222222222222222222222222222222");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(first.executed).toBe(0);
    expect(db.fundSafe[0].configWarning).toContain("module(s) 0x2222");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(tx.status).toBe("PENDING");

    // Drift fixed in Safe{Wallet}: the next pass clears the warning and runs it.
    relayer.describeSafeConfigDrift.mockReturnValue(null);
    const second = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafe[0].configWarning).toBeNull();
    expect(second.executed).toBe(1);
    expect(tx.status).toBe("EXECUTED");
    warn.mockRestore();
  });

  it("keeps the previous verdict and notes the problem when the config read fails", async () => {
    chain([A, X], 2, 1);
    db.fundSafe[0].configWarning = "guard 0x1111111111111111111111111111111111111111";
    relayer.readSafeConfig.mockRejectedValue(new Error("rpc down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafe[0].configWarning).toBe("guard 0x1111111111111111111111111111111111111111");
    expect(db.fundSafe[0].errorMessage).toBe("sync: configuration check failed");
    warn.mockRestore();
  });
});

describe("syncSafe superseded annotation (S12)", () => {
  it("says when the nonce went to a transaction La Caisse never recorded", async () => {
    const tx = addTx({ nonce: 0 });
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue(null);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(tx.status).toBe("SUPERSEDED");
    expect(tx.errorMessage).toContain("did not record");
  });

  it("stays silent when a sibling row at that nonce executed", async () => {
    const tx = addTx({ nonce: 0 });
    addTx({ nonce: 0, status: "EXECUTED", kind: "REJECTION" });
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue(null);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(tx.status).toBe("SUPERSEDED");
    expect(tx.errorMessage).toBeNull();
  });
});

describe("sync and the check against the proposal (plan lc2)", () => {
  const remoteOf = remoteTx;

  it("mirrors passkey signatures too", async () => {
    const tx = addTx();
    db.fundSafeSignature.push({ id: "s-p", transactionId: tx.id, ownerAddress: P, signature: sig("3c"), source: "PASSKEY" });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(txService.proposeTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ safeTxHash: tx.safeTxHash, signature: sig("3c") }),
    );
    expect(txService.proposeTransaction.mock.calls[0][0]).not.toHaveProperty("sender");
  });

  it("clears a mirror notice once the service holds the transaction with all our signatures", async () => {
    const tx = addTx({ errorMessage: "tx_service: POST /api/v1/multisig-transactions: response is not JSON" });
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });
    txService.listPendingTransactions.mockResolvedValue([remoteOf(tx.safeTxHash, [{ owner: A.toLowerCase(), signature: sig("1a") }])]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
    expect(tx).toMatchObject({ status: "PENDING", errorMessage: null });
  });

  it("leaves an error that is not a mirror notice alone when the service holds everything", async () => {
    const tx = addTx({ errorMessage: "relayer_no_gas: top up the relayer" });
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });
    txService.listPendingTransactions.mockResolvedValue([remoteOf(tx.safeTxHash, [{ owner: A.toLowerCase(), signature: sig("1a") }])]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
    expect(tx).toMatchObject({ status: "PENDING", errorMessage: "relayer_no_gas: top up the relayer" });
  });

  it("sends again our confirmations the service does not have", async () => {
    const tx = addTx();
    db.fundSafeSignature.push(
      { id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" },
      { id: "s-p", transactionId: tx.id, ownerAddress: P, signature: sig("3c"), source: "PASSKEY" },
    );
    txService.listPendingTransactions.mockResolvedValue([remoteOf(tx.safeTxHash, [{ owner: A.toLowerCase(), signature: sig("1a") }])]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(txService.confirmTransaction).toHaveBeenCalledTimes(1);
    expect(txService.confirmTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ safeTxHash: tx.safeTxHash, signature: sig("3c") }),
    );
  });

  it("clears a recorded mismatch once the check passes again, with or without the service", async () => {
    for (const serviceOn of [true, false]) {
      txService.isTxServiceEnabled.mockReturnValue(serviceOn);
      const tx = addTx({ errorMessage: "tx_mismatch: token" });
      verify.checkSafeTx.mockReturnValue({ ok: true, decoded: null });
      await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
      expect(tx.errorMessage).toBeNull();
      db.fundSafeTransaction.length = 0;
    }
  });

  it("leaves a recorded mismatch when the check cannot run now", async () => {
    const tx = addTx({ errorMessage: "tx_mismatch: token" });
    verify.checkSafeTx.mockImplementation(() => {
      throw new Error("rpc down");
    });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(tx.errorMessage).toBe("tx_mismatch: token");
  });

  it("neither publishes nor feeds a row that fails its check, and does not execute it", async () => {
    const tx = addTx();
    db.fundSafeSignature.push({ id: "s-a", transactionId: tx.id, ownerAddress: A, signature: sig("1a"), source: "LACAISSE" });
    verify.checkSafeTx.mockReturnValue({ ok: false, reason: "recipient", decoded: null });
    txService.listPendingTransactions.mockResolvedValue([
      remoteOf(tx.safeTxHash, [{ owner: X.toLowerCase(), signature: sig("2b") }]),
    ]);
    recoverSafeTxSigner.mockResolvedValue(X);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafeSignature.some((s) => s.ownerAddress === X)).toBe(false);
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(tx).toMatchObject({ status: "PENDING", errorMessage: "tx_mismatch: recipient" });

    // Not mirrored when the service lacks it either.
    txService.listPendingTransactions.mockResolvedValue([]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
  });

  it("does not import transactions proposed in Safe{Wallet} only", async () => {
    txService.listPendingTransactions.mockResolvedValue([remoteOf(`0x${"ab".repeat(32)}`, [])]);
    addTx();
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafeTransaction).toHaveLength(1);
  });

  it("announces an owner change seen on chain once, and config drift", async () => {
    chain([A, X, Y], 2, 0);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const changed = alerts.notifySafe.mock.calls.filter(([a]) => a.event === "owners_changed").map(([a]) => a);
    expect(changed).toEqual([expect.objectContaining({ source: "sync", threshold: 2, owners: [A, X, Y] })]);

    relayer.describeSafeConfigDrift.mockReturnValue("module enabled");
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const drift = alerts.notifySafe.mock.calls.filter(([a]) => a.event === "config_drift" && !a.topic);
    expect(drift).toHaveLength(1);
  });

  it("keeps an external owner's holder from the executed proposal", async () => {
    addTx({
      status: "EXECUTED",
      kind: "ADD_OWNER",
      executedAt: new Date(),
      summary: { kind: "ADD_OWNER", owner: Y, ownerLabel: "Ledger", threshold: 2, holder: { holderUserId: null, holderName: "Ana" } },
    });
    chain([A, X, Y], 2, 1);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafeOwner.find((o) => o.address === Y)).toMatchObject({ kind: "EXTERNAL", label: "Ledger", holderName: "Ana" });
  });
});

describe("sync and paired changes (lc3)", () => {
  const CELO_ID = "safe-celo";
  const D = getAddress("0xdddddddddddddddddddddddddddddddddddddddd");

  // A pair: an owner change on the Gnosis Safe (SAFE_ID) and on its Celo Safe.
  function pair() {
    db.fundSafe.push({
      id: CELO_ID, fundId: FUND_ID, name: "Treasury", chainId: 42220, saltNonce: "1", address: SAFE, threshold: 2,
      status: "ACTIVE", primarySafeId: SAFE_ID, archivedAt: null, lastSyncedAt: null, errorMessage: null,
    });
    db.fundSafeOwner.push(
      { id: "c-a", safeId: CELO_ID, address: A, kind: "MEMBER", signerId: "signer-a", label: null, removedAt: null },
      { id: "c-x", safeId: CELO_ID, address: X, kind: "EXTERNAL", signerId: null, label: "Bank", removedAt: null },
    );
    const summary = { kind: "CHANGE_THRESHOLD", threshold: 1, previousThreshold: 2 };
    const g = addTx({ kind: "CHANGE_THRESHOLD", summary, pairId: "pair-1" });
    const c = addTx({ safeId: CELO_ID, kind: "CHANGE_THRESHOLD", summary, pairId: "pair-1" });
    return { g, c };
  }

  it("one side superseded outside La Caisse: the other side is untouched and the pair shows both", async () => {
    const { g, c } = pair();
    chain([A, X], 2, 1); // Gnosis's nonce consumed by a transaction La Caisse never saw
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(g.status).toBe("SUPERSEDED");
    expect(c.status).toBe("PENDING");
    const sides = (await getPairs(FUND_ID, ["pair-1"])).get("pair-1")!;
    expect(sides.map((s) => [s.safeId, s.status])).toEqual([
      [SAFE_ID, "SUPERSEDED"],
      [CELO_ID, "PENDING"],
    ]);
  });

  it("one side executed outside La Caisse, or reverted: recorded on that side only", async () => {
    const { g, c } = pair();
    chain([A, X], 1, 1);
    relayer.findSafeExecution.mockResolvedValue({ success: true, txHash: EXT_HASH });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(g).toMatchObject({ status: "EXECUTED", executedBy: "external" });
    expect(c.status).toBe("PENDING");
    expect((await getPairs(FUND_ID, ["pair-1"])).get("pair-1")!.map((s) => s.status)).toEqual(["EXECUTED", "PENDING"]);

    // The Celo side reverts on chain: FAILED there, Gnosis stays executed.
    chain([A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue({ success: false, txHash: EXT_HASH });
    await syncSafe({ fundId: FUND_ID, safeId: CELO_ID, force: true });
    expect(c.status).toBe("FAILED");
    expect(g.status).toBe("EXECUTED");
    expect((await getPairs(FUND_ID, ["pair-1"])).get("pair-1")!.map((s) => s.status)).toEqual(["EXECUTED", "FAILED"]);
  });

  it("a match run on Celo outside La Caisse: the added wallet takes the Gnosis row's label and holder", async () => {
    pair();
    db.fundSafeTransaction.length = 0;
    db.fundSafeOwner.push({
      id: "o-d", safeId: SAFE_ID, address: D, kind: "EXTERNAL", signerId: null, label: "Dana (Gnosis)", holderUserId: null,
      holderName: "Dana", removedAt: null,
    });
    const m = addTx({
      safeId: CELO_ID,
      kind: "MATCH_OWNERS",
      summary: { kind: "MATCH_OWNERS", added: [{ address: D, label: "Dana's wallet" }], removed: [], threshold: 2, purpose: "match" },
    });
    chain([D, A, X], 2, 1);
    relayer.findSafeExecution.mockResolvedValue({ success: true, txHash: EXT_HASH });
    await syncSafe({ fundId: FUND_ID, safeId: CELO_ID, force: true });
    expect(m.status).toBe("EXECUTED");
    const row = db.fundSafeOwner.find((o) => o.safeId === CELO_ID && o.address === D);
    // The owner list is refreshed before the execution is recorded: the Gnosis row names it.
    expect(row).toMatchObject({ kind: "EXTERNAL", label: "Dana (Gnosis)", holderName: "Dana", removedAt: null });
  });

  it("an executed match labels the wallet it added when the Gnosis row has no label", async () => {
    pair();
    db.fundSafeTransaction.length = 0;
    db.fundSafeOwner.push({
      id: "o-d", safeId: SAFE_ID, address: D, kind: "EXTERNAL", signerId: null, label: null, holderUserId: null,
      holderName: "Dana", removedAt: null,
    });
    addTx({
      safeId: CELO_ID,
      kind: "MATCH_OWNERS",
      status: "EXECUTED",
      executedAt: new Date(),
      summary: { kind: "MATCH_OWNERS", added: [{ address: D, label: "Dana's wallet" }], removed: [], threshold: 2, purpose: "match" },
    });
    chain([D, A, X], 2, 1);
    await syncSafe({ fundId: FUND_ID, safeId: CELO_ID, force: true });
    const row = db.fundSafeOwner.find((o) => o.safeId === CELO_ID && o.address === D);
    expect(row).toMatchObject({ kind: "EXTERNAL", label: "Dana's wallet", holderName: "Dana", removedAt: null });
  });
});

describe("sync checks the Safe's address against its seal (R2-1)", () => {
  const SALT = "77";
  const KEY = "ab".repeat(32);
  const created = safeAddressFor({ chainId: 100, saltNonce: BigInt(SALT), owners: [A, X, Y], threshold: 2 });
  const safeRow = () => db.fundSafe.find((s) => s.id === SAFE_ID)!;
  const addressMails = () =>
    alerts.notifySafe.mock.calls.map(([a]) => a).filter((a) => a.event === "config_drift");

  function asCreated(over: Record<string, unknown> = {}) {
    Object.assign(safeRow(), {
      address: created,
      saltNonce: SALT,
      setupOwners: sortSafeOwners([A, X, Y]),
      setupThreshold: 2,
      addressSeal: null,
      ...over,
    });
  }
  const seal = () => sealWith(Buffer.from(KEY, "hex"), { ...safeRow(), fundId: FUND_ID } as unknown as SealedSafe);

  beforeEach(() => vi.stubEnv("APP_CRED_KEY", KEY));
  afterEach(() => vi.unstubAllEnvs());

  it("a sealed Safe whose setup gives its address sends nothing", async () => {
    asCreated();
    safeRow().addressSeal = seal();
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(addressMails()).toEqual([]);
  });

  it("a Safe without a seal asks once per Safe to confirm the address; nothing is searched or stored", async () => {
    asCreated({ setupOwners: [], setupThreshold: null });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    const mails = addressMails();
    // The same ref each time: alerts.ts keeps one mail per ref and recipient.
    expect(mails).toHaveLength(2);
    const ref = `${SAFE_ID}.address-unconfirmed.${created.toLowerCase()}`;
    expect(new Set(mails.map((m) => (m as { ref?: string }).ref))).toEqual(new Set([ref]));
    expect(mails[0]).toMatchObject({ topic: "address_unconfirmed", warning: "" });
    expect(safeRow().setupOwners).toEqual([]);
    expect(safeRow().addressSeal).toBeNull();
  });

  it("an unconfirmed Safe whose address changes asks again, under a new ref", async () => {
    asCreated({ setupOwners: [], setupThreshold: null });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    safeRow().address = getAddress("0x00000000000000000000000000000000000abcde");
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(addressMails().map((m) => (m as { ref?: string }).ref)).toEqual([
      `${SAFE_ID}.address-unconfirmed.${created.toLowerCase()}`,
      `${SAFE_ID}.address-unconfirmed.0x00000000000000000000000000000000000abcde`,
    ]);
  });

  it("a Celo row (lc3) is checked the same way, under its own chain id: Gnosis's seal there differs", async () => {
    asCreated();
    safeRow().addressSeal = seal();
    const celo = {
      ...safeRow(), id: "safe-celo", chainId: 42220, primarySafeId: SAFE_ID, status: "ACTIVE",
      lastSyncedAt: null, setupOwners: [], setupThreshold: null, addressSeal: null as string | null,
    };
    db.fundSafe.push(celo);
    await syncSafe({ fundId: FUND_ID, safeId: "safe-celo", force: true });
    expect(addressMails()).toMatchObject([{ safeId: "safe-celo", topic: "address_unconfirmed" }]);
    alerts.notifySafe.mockClear();
    celo.addressSeal = safeRow().addressSeal as string;
    await syncSafe({ fundId: FUND_ID, safeId: "safe-celo", force: true });
    expect(addressMails()).toMatchObject([{ safeId: "safe-celo", warning: expect.stringContaining("address") }]);
  });

  it("a wrong seal is reported like an address that differs", async () => {
    asCreated();
    safeRow().addressSeal = sealWith(Buffer.alloc(32, 1), { ...safeRow(), fundId: FUND_ID } as unknown as SealedSafe);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(addressMails()).toEqual([
      expect.objectContaining({ warning: expect.stringMatching(/^address:/) }),
    ]);
    expect(addressMails()[0]).not.toHaveProperty("topic");
  });

  it("reports an address that differs from its recorded setup", async () => {
    asCreated({ address: SAFE });
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(alerts.notifySafe).toHaveBeenCalledWith(
      expect.objectContaining({ event: "config_drift", warning: expect.stringMatching(/^address:/) }),
    );
  });
});

describe("sync and the origin of imported passkey confirmations", () => {
  const PK = getAddress("0x2222222222222222222222222222222222222222");

  beforeEach(() => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SIGNING_HOST", "");
    db.fund.push({ id: FUND_ID, domain: "acme.lacaisse.eu" });
    db.fundPasskeySigner.push(passkeyOf("u-p", PK));
    db.fundSafeOwner.push({ id: "o-p", safeId: SAFE_ID, address: PK, kind: "PASSKEY", signerId: null, passkeyId: "pk-u-p", label: null, removedAt: null });
    chain([A, X, PK], 3, 0);
    relayer.verifyContractSignature.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function importOne(owner: string, dynamicPart: `0x${string}`) {
    const tx = addTx({ safeTxHash: EXT_HASH });
    txService.listPendingTransactions.mockResolvedValue([
      remoteTx(EXT_HASH, [
        { owner, signature: contractSignature(owner as `0x${string}`, dynamicPart), signatureType: "CONTRACT_SIGNATURE" },
      ]),
    ]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    return db.fundSafeSignature.filter((s) => s.transactionId === tx.id);
  }

  it("off: imports one made on the fund's own origin", async () => {
    expect(await importOne(PK, webauthnPart("https://acme.lacaisse.eu"))).toHaveLength(1);
  });

  it("skips one made on another fund's host, the auth host, the apex or the signing host while it is off", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const origin of [
      "https://other.lacaisse.eu",
      "https://auth.lacaisse.eu",
      "https://lacaisse.eu",
      "https://sign.lacaisse.eu",
      "http://acme.lacaisse.eu",
      "https://acme.lacaisse.eu:8443",
    ]) {
      resetTxs();
      expect(await importOne(PK, webauthnPart(origin)), origin).toHaveLength(0);
    }
    expect(relayer.verifyContractSignature).not.toHaveBeenCalled();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("not made on the expected origin"))).toBe(true);
    // Ids only in the log line: no origin, no signature.
    expect(warn.mock.calls.flat().join(" ")).not.toContain("other.lacaisse.eu");
  });

  it("skips malformed signatures without failing the sync", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = webauthnPart("https://acme.lacaisse.eu");
    const bad: `0x${string}`[] = [
      "0xabcdef",
      `${good}00`, // trailing bytes
      webauthnPart("", `"origin":"https://acme.lacaisse.eu","crossOrigin":true`),
      webauthnPart("", `"origin":"https://acme.lacaisse.eu","crossOrigin":false,"origin":"https://evil.example"`),
      webauthnPart("", `"crossOrigin":false,"origin":"https://acme.lacaisse.eu"`),
      webauthnPart("", `"origin":"https://acme.lacaisse.eu","crossOrigin":false,"topOrigin":"https://evil.example"`),
      webauthnPart("", `"origin":"https://acme.lacaisse.eu",`),
    ];
    for (const d of bad) {
      resetTxs();
      expect(await importOne(PK, d), d.slice(0, 20)).toHaveLength(0);
    }
    const res = await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(res.errors).toBe(0);
  });

  it("on: takes only the signing host's origin", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await importOne(PK, webauthnPart("https://acme.lacaisse.eu"))).toHaveLength(0);
    resetTxs();
    expect(await importOne(PK, webauthnPart("https://sign.lacaisse.eu"))).toHaveLength(1);
  });

  it("keeps a passkey signature we stored before a switch, and imports nothing over it", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    const tx = addTx({ safeTxHash: EXT_HASH });
    const ours = contractSignature(PK, webauthnPart("https://acme.lacaisse.eu"));
    db.fundSafeSignature.push({ id: "s-ours", transactionId: tx.id, ownerAddress: PK, signature: ours, source: "LACAISSE" });
    txService.listPendingTransactions.mockResolvedValue([
      remoteTx(EXT_HASH, [{ owner: PK, signature: ours, signatureType: "CONTRACT_SIGNATURE" }]),
    ]);
    await syncSafe({ fundId: FUND_ID, safeId: SAFE_ID, force: true });
    expect(db.fundSafeSignature.filter((s) => s.transactionId === tx.id)).toEqual([
      expect.objectContaining({ id: "s-ours", signature: ours }),
    ]);
  });

  it("leaves external owners as they were: a contract owner is judged by its contract only", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    const rows = await importOne(X, "0xabcdef");
    expect(rows).toHaveLength(1);
    expect(relayer.verifyContractSignature).toHaveBeenCalledWith({ chainId: 100, owner: X, hash: EXT_HASH, signature: "0xabcdef" });
  });

  describe("a Celo row (lc3)", () => {
    // The same account on Celo: its own row, chain 42220, the Gnosis Safe's
    // address and owners; the fund, so the expected origin, is the same.
    function asCelo(status: "ACTIVE" | "ACTIVATING") {
      const row = db.fundSafe.find((r) => r.id === SAFE_ID)!;
      Object.assign(row, { chainId: 42220, primarySafeId: "g-primary", status });
    }

    it("ACTIVE, host off: imports one made on the fund's own origin, skips the signing host's, checks on Celo", async () => {
      asCelo("ACTIVE");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await importOne(PK, webauthnPart("https://acme.lacaisse.eu"))).toHaveLength(1);
      expect(relayer.verifyContractSignature).toHaveBeenCalledWith(expect.objectContaining({ chainId: 42220, owner: PK }));
      expect(relayer.readSafeState).toHaveBeenCalledWith(expect.objectContaining({ chainId: 42220 }));
      resetTxs();
      expect(await importOne(PK, webauthnPart("https://sign.lacaisse.eu"))).toHaveLength(0);
    });

    it("ACTIVE, host on: only the signing host's origin", async () => {
      asCelo("ACTIVE");
      vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await importOne(PK, webauthnPart("https://acme.lacaisse.eu"))).toHaveLength(0);
      resetTxs();
      expect(await importOne(PK, webauthnPart("https://sign.lacaisse.eu"))).toHaveLength(1);
    });

    it("ACTIVATING: sync does not run at all, so nothing is imported (approvals come only from the app)", async () => {
      asCelo("ACTIVATING");
      for (const host of ["", "sign.lacaisse.eu"]) {
        vi.stubEnv("SIGNING_HOST", host);
        resetTxs();
        expect(await importOne(PK, webauthnPart("https://sign.lacaisse.eu"))).toHaveLength(0);
      }
      expect(relayer.readSafeState).not.toHaveBeenCalled();
      expect(txService.listPendingTransactions).not.toHaveBeenCalled();
    });
  });

  function resetTxs() {
    db.fundSafeTransaction.length = 0;
    db.fundSafeSignature.length = 0;
  }
});
