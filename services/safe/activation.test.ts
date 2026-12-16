// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// The Celo activation state machine against an in-memory database and a
// small model of both chains. Chain I/O is faked; builders, hashes, CREATE2
// and signature recovery are the real ones.

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Map([["host", "acme.example.test"]]) }));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./activation-fake-prisma")).activationFake.prisma,
}));

const chain = vi.hoisted(() => ({
  gnosis: { owners: [] as string[], threshold: 1 },
  celo: { deployed: false, owners: [] as string[], threshold: 0, nonce: 0 },
  celoCode: new Set<string>(),
  gnosisCode: new Set<string>(),
  delegated: new Set<string>(), // EIP-7702 wallets (on both chains)
  outcome: "success" as "success" | "reverted" | "pending" | "unknown",
  noGas: false,
  sends: [] as unknown[],
  badSignature: false,
  mineOnSend: true,
}));

vi.mock("@/services/safe/relayer", async (importOriginal) => {
  const real = await importOriginal<typeof import("./relayer")>();
  return {
    ...real,
    readSafeState: vi.fn(async (a: { chainId: number }) => {
      if (a.chainId === 100) return { deployed: true, owners: chain.gnosis.owners.map((o) => getAddress(o)), threshold: chain.gnosis.threshold, nonce: 7 };
      return { ...chain.celo, owners: chain.celo.owners.map((o) => getAddress(o)) };
    }),
    hasContractCode: vi.fn(async (chainId: number, address: string) =>
      (chainId === 42220 ? chain.celoCode : chain.gnosisCode).has(address.toLowerCase()),
    ),
    verifyPasskeySignatureForSigner: vi.fn(async (a: { dynamicPart: Hex }) => !chain.badSignature && a.dynamicPart !== "0xbad"),
  };
});

vi.mock("@/services/safe/passkey-signers", async (importOriginal) => {
  const real = await importOriginal<typeof import("./passkey-signers")>();
  return {
    ...real,
    verifyPasskeySignerAssertion: vi.fn(async (a: { response: { fail?: boolean } }) => {
      if (a.response?.fail) throw new SafeErrorForMock("invalid_signature", "assertion refused");
      return {
        signature: { authenticatorData: "0x01", clientDataFields: '"origin":"x"', r: BigInt(1), s: BigInt(2) },
        backupEligible: false,
        backupState: false,
        counter: 1,
      };
    }),
  };
});

const serverKeys = vi.hoisted(() => new Map<string, `0x${string}`>()); // address (lc) -> private key
vi.mock("@/services/safe/signer", async () => {
  const { privateKeyToAccount: toAccount } = await import("viem/accounts");
  const { safeTxTypedData } = await import("./safe-tx");
  const { activationFake } = await import("./activation-fake-prisma");
  return {
    findFundSigner: async (fundId: string, userId: string) =>
      activationFake.db.fundSigner.find((s) => s.fundId === fundId && s.userId === userId) ?? null,
    signSafeTxWithSigner: async (signer: { address: string; privateKeyEnc: string | null }, a: Parameters<typeof safeTxTypedData>[0]) => {
      if (!signer.privateKeyEnc) throw new Error("retired");
      return toAccount(serverKeys.get(signer.address.toLowerCase())!).signTypedData(safeTxTypedData(a));
    },
  };
});

vi.mock("@/services/safe/activation-relayer", async (importOriginal) => {
  const real = await importOriginal<typeof import("./activation-relayer")>();
  return {
    ...real,
    proxyCreationCode: vi.fn(async () => CODE),
    readFoundingCalldata: vi.fn(async () => null),
    readActivationChainState: vi.fn(async () => ({
      ...chain.celo,
      owners: chain.celo.owners.map((o) => getAddress(o)),
      config: chain.celo.deployed ? canonicalConfig() : null,
    })),
    signersToCreate: vi.fn(async (_c: number, keys: { address: string }[]) => {
      const seen = new Set<string>();
      return keys.filter((k) => {
        const lc = k.address.toLowerCase();
        if (seen.has(lc) || chain.celoCode.has(lc)) return false;
        seen.add(lc);
        return true;
      });
    }),
    simulateActivationBatch: vi.fn(async (b: Batch) => endState(b)),
    prepareActivationSend: vi.fn(async () => {
      if (chain.noGas) throw new SafeErrorForMock("relayer_no_gas", "no gas");
      return { gas: BigInt(800_000), gasPrice: BigInt(1), cost: BigInt(1) };
    }),
    sendActivationBatch: vi.fn(async (b: Batch) => {
      chain.sends.push(b);
      const hash = `0x${chain.sends.length.toString(16).padStart(64, "0")}` as Hex;
      if (chain.mineOnSend && chain.outcome === "success") mine(b);
      return hash;
    }),
    broadcastOutcome: vi.fn(async () => chain.outcome),
    ownerCodeKind: vi.fn(async (chainId: number, address: string) => {
      const lc = address.toLowerCase();
      if (chain.delegated.has(lc)) return "delegated";
      return (chainId === 42220 ? chain.celoCode : chain.gnosisCode).has(lc) ? "contract" : "none";
    }),
  };
});

import { activationFake } from "./activation-fake-prisma";
import {
  approveActivationWithPasskey,
  approveActivationWithServerKey,
  cancelActivation,
  deployActivation,
  getActivationView,
  resumeStuckActivations,
  setPasskeyLost,
  startActivation,
} from "./activation";
import { codeKind, predictFoundingAddress, type ActivationBatch } from "./activation-relayer";
import { contractSignature } from "./passkey-signature";
import { SAFE_ABI } from "./abi";
import { safeContractsFor } from "./config";
import { SENTINEL_OWNERS, decodeMultiSendCallOnly } from "./safe-tx";
import { SafeError } from "./types";

type Batch = ActivationBatch;
class SafeErrorForMock extends SafeError {}

const CODE = "0x6080604052348015600f57600080fd5b50" as Hex;
const SALT = "123456789";
const FUND = "fund-1";
const OTHER_FUND = "fund-2";
const db = activationFake.db;

function canonicalConfig() {
  const c = safeContractsFor(42220);
  return { singleton: c.singleton, fallbackHandler: c.fallbackHandler, guard: "0x0000000000000000000000000000000000000000" as Address, modules: [] };
}

// --- chain model ------------------------------------------------------------

function applyOwnerCalls(state: { owners: string[]; threshold: number }, data: Hex, to: string, operation: number) {
  const calls = operation === 1 ? decodeMultiSendCallOnly(data).map((c) => c.data) : [data];
  void to;
  for (const call of calls) {
    const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: call });
    const list = state.owners;
    const prevOf = (o: string) => {
      const i = list.findIndex((x) => x.toLowerCase() === o.toLowerCase());
      if (i < 0) throw new Error("GS205");
      return i === 0 ? SENTINEL_OWNERS : list[i - 1];
    };
    if (functionName === "swapOwner") {
      const [prev, oldOwner, newOwner] = args as [string, string, string];
      if (prevOf(oldOwner).toLowerCase() !== prev.toLowerCase()) throw new Error("GS205");
      list[list.findIndex((x) => x.toLowerCase() === oldOwner.toLowerCase())] = newOwner;
    } else if (functionName === "addOwnerWithThreshold") {
      const [owner, t] = args as [string, bigint];
      list.unshift(owner);
      state.threshold = Number(t);
    } else if (functionName === "removeOwner") {
      const [prev, owner, t] = args as [string, string, bigint];
      if (prevOf(owner).toLowerCase() !== prev.toLowerCase()) throw new Error("GS205");
      list.splice(list.findIndex((x) => x.toLowerCase() === owner.toLowerCase()), 1);
      state.threshold = Number(t);
    } else if (functionName === "changeThreshold") {
      state.threshold = Number((args as [bigint])[0]);
    } else throw new Error(`unexpected ${functionName}`);
  }
}

function endState(b: Batch) {
  let s = { ...chain.celo, owners: [...chain.celo.owners] };
  if (b.createProxy) {
    if (s.deployed) throw new SafeErrorForMock("tx_reverted", "Create2 call failed");
    s = { deployed: true, owners: [...b.founding.owners], threshold: b.founding.threshold, nonce: 0 };
  }
  if (!s.deployed) throw new SafeErrorForMock("tx_reverted", "no Safe");
  if (b.exec) {
    if (s.nonce !== 0) throw new SafeErrorForMock("tx_reverted", "GS026");
    // at least one 65-byte static part per required signer
    if ((b.exec.signatures.length - 2) / 2 < 65 * s.threshold) throw new SafeErrorForMock("tx_reverted", "GS020");
    applyOwnerCalls(s, b.exec.tx.data, b.exec.tx.to, b.exec.tx.operation);
    s.nonce += 1;
  }
  return { ...s, owners: s.owners.map((o) => getAddress(o)) };
}

function mine(b: Batch) {
  const s = endState(b);
  chain.celo = { deployed: true, owners: s.owners, threshold: s.threshold, nonce: s.nonce };
  for (const k of b.signers) chain.celoCode.add(k.address.toLowerCase());
}

// --- fixtures ---------------------------------------------------------------

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const asc = (xs: string[]) => [...xs].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)).map((x) => getAddress(x));

// Users: u1, u2, u3 admins with passkeys P1, P2, P3; u4 an admin with a server key.
const P1 = addr(0xa1), P2 = addr(0xa2), P3 = addr(0xa3), P4 = addr(0xa4);
const keyU4 = generatePrivateKey();
const S4 = privateKeyToAccount(keyU4).address;
let primaryAddress: Address;

function seed(a: { founding: string[]; foundingThreshold: number; storeFounding?: boolean }) {
  activationFake.reset();
  serverKeys.clear();
  serverKeys.set(S4.toLowerCase(), keyU4);
  Object.assign(chain, {
    celo: { deployed: false, owners: [], threshold: 0, nonce: 0 },
    celoCode: new Set<string>(),
    gnosisCode: new Set<string>(),
    delegated: new Set<string>(),
    outcome: "success",
    noGas: false,
    sends: [],
    badSignature: false,
    mineOnSend: true,
  });
  const founding = asc(a.founding);
  primaryAddress = predictFoundingAddress({
    chainId: 100,
    founding: { owners: founding, threshold: a.foundingThreshold },
    saltNonce: BigInt(SALT),
    proxyCreationCode: CODE,
  });
  chain.gnosis = { owners: [...founding], threshold: a.foundingThreshold };
  db.fund.push({ id: FUND, celoEnabledAt: new Date() }, { id: OTHER_FUND, celoEnabledAt: new Date() });
  for (const [i, u] of ["u1", "u2", "u3", "u4", "u5"].entries()) {
    db.user.push({ id: u, name: `User ${i + 1}`, email: `${u}@example.test` });
    db.fundMember.push({ fundId: FUND, userId: u, role: "ADMIN" });
  }
  const passkey = (id: string, userId: string, address: string, fundId = FUND) =>
    db.fundPasskeySigner.push({
      id, fundId, userId, address, credentialId: `cred-${id}`, publicKeyX: "0x01", publicKeyY: "0x02",
      verifiers: "0x03", counter: 0, backupEligible: false, backupState: false, transports: "internal",
      deployedAt: new Date(), replacedAt: null, lostAt: null, createdAt: new Date(),
    });
  passkey("pk1", "u1", P1);
  passkey("pk2", "u2", P2);
  passkey("pk3", "u3", P3);
  passkey("pk5", "u5", P4);
  passkey("pk-other", "u1", addr(0xbb), OTHER_FUND);
  db.fundSigner.push({ id: "s4", fundId: FUND, userId: "u4", address: S4, privateKeyEnc: "enc", retiredAt: null });
  db.fundSafe.push({
    id: "g1", fundId: FUND, name: "Main", chainId: 100, saltNonce: SALT, address: primaryAddress, threshold: a.foundingThreshold,
    status: "ACTIVE", deployTxHash: null, errorMessage: null, configWarning: null, primarySafeId: null,
    foundingOwners: a.storeFounding === false ? [] : founding, foundingThreshold: a.storeFounding === false ? null : a.foundingThreshold,
    activationBroadcasts: 0, archivedAt: null, createdAt: new Date(), updatedAt: new Date(),
  });
  const t0 = Date.now() - 100_000;
  for (const [i, o] of founding.entries()) ownerRow(o, new Date(t0 + i));
}

function ownerRow(address: string, addedAt = new Date(), removedAt: Date | null = null) {
  const pk = db.fundPasskeySigner.find((p) => p.address === address && p.fundId === FUND);
  const s = db.fundSigner.find((x) => x.address === address);
  db.fundSafeOwner.push({
    id: `o-${address}-${addedAt.getTime()}`, safeId: "g1", address, kind: pk ? "PASSKEY" : s ? "MEMBER" : "EXTERNAL",
    passkeyId: pk?.id ?? null, signerId: s?.id ?? null, label: pk || s ? null : "Outside", addedAt, removedAt,
  });
}

/** Today on Gnosis: P3 swapped in for P1 (in getOwners order). */
function changeGnosis(owners: string[], threshold: number) {
  chain.gnosis = { owners: owners.map((o) => getAddress(o)), threshold };
  for (const o of owners) if (!db.fundSafeOwner.some((r) => r.address === o && r.removedAt == null)) ownerRow(o);
}

const celoRow = () => db.fundSafe.find((s) => s.primarySafeId === "g1");
const activationTx = () => db.fundSafeTransaction.find((t) => t.safeId === celoRow()?.id);
const approve = (userId: string, passkeyId: string, response: unknown = {}) =>
  approveActivationWithPasskey({
    fundId: FUND, safeId: "g1", userId, passkeyId, response: response as never, expectedOrigin: "https://x", rpID: "x",
  });

// ---------------------------------------------------------------------------

describe("one click (signers never changed)", () => {
  beforeEach(() => seed({ founding: [P1, P2, P3], foundingThreshold: 2 }));

  it("creates the row and the Safe with its signer contracts, then ACTIVE with owner rows", async () => {
    const res = await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(res.oneClick).toBe(true);
    expect(res.deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(1);
    const b = chain.sends[0] as Batch;
    expect(b.createProxy).toBe(true);
    expect(b.exec).toBeNull();
    expect(b.signers.map((s) => s.address)).toEqual(chain.gnosis.owners);
    const row = celoRow()!;
    expect(row).toMatchObject({ status: "ACTIVE", chainId: 42220, address: primaryAddress, activationBroadcasts: 1, configWarning: null });
    expect(db.fundSafeOwner.filter((o) => o.safeId === row.id).map((o) => o.kind)).toEqual(["PASSKEY", "PASSKEY", "PASSKEY"]);
    expect(activationTx()).toBeUndefined();
  });

  it("reuses a row left ACTIVATING by an interrupted start instead of a second one", async () => {
    chain.noGas = true;
    const first = await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(first.deploy).toEqual({ outcome: "failed", code: "relayer_no_gas" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_no_gas" });
    chain.noGas = false;
    const again = await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(again.celoSafeId).toBe(first.celoSafeId);
    expect(db.fundSafe.filter((s) => s.primarySafeId === "g1")).toHaveLength(1);
    expect(celoRow()!.status).toBe("ACTIVE");
  });

  it("finishes without sending when the Safe is already there with today's signers and contracts", async () => {
    chain.celo = { deployed: true, owners: [...chain.gnosis.owners], threshold: 2, nonce: 0 };
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(chain.sends).toHaveLength(0);
    expect(celoRow()!.status).toBe("ACTIVE");
  });
});

describe("collecting approvals", () => {
  beforeEach(() => {
    seed({ founding: [P1, P2, S4], foundingThreshold: 2 });
    // Since then P3 replaced P1 and the threshold is still 2.
    changeGnosis([P3, P2, S4].map(String), 2);
    db.fundSafeOwner.find((o) => o.address === P1)!.removedAt = new Date();
  });

  it("stores the owner update rebuilt from Gnosis, deploys at the threshold with exactly that many signatures", async () => {
    const res = await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(res.oneClick).toBe(false);
    expect(res.deploy).toBeNull();
    const tx = activationTx()!;
    expect(tx).toMatchObject({ kind: "MATCH_OWNERS", nonce: 0, status: "PENDING" });
    expect(tx.summary).toMatchObject({ kind: "MATCH_OWNERS", threshold: 2, previousThreshold: 2 });

    const first = await approve("u1", "pk1");
    expect(first.deploy).toBeNull();
    expect(chain.sends).toHaveLength(0);
    // a repeated approval is a success and changes nothing
    await approve("u1", "pk1");
    expect(db.fundSafeSignature).toHaveLength(1);

    const second = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(second.deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(1);
    const b = chain.sends[0] as Batch;
    expect(b.createProxy).toBe(true);
    // the signing founder's contract and today's passkey owners
    expect(new Set(b.signers.map((s) => s.address))).toEqual(new Set([P1, P3, P2]));
    expect(chain.celo.owners.map((o) => o.toLowerCase()).sort()).toEqual([P3, P2, S4].map((o) => o.toLowerCase()).sort());
    expect(chain.celo.nonce).toBe(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("two approvals at the same moment lead to one broadcast", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    changeGnosis([P4, P1, P2, P3].map(String), 2);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const results = await Promise.allSettled([approve("u1", "pk1"), approve("u2", "pk2"), approve("u3", "pk3")]);
    expect(chain.sends).toHaveLength(1);
    expect(results.some((r) => r.status === "fulfilled" && r.value.deploy?.outcome === "active")).toBe(true);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(celoRow()!.activationBroadcasts).toBe(1);
  });

  it("refuses an approval once Gnosis changed (stale) and sends nothing", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    changeGnosis([P3, P2].map(String), 1);
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "activation_stale" });
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(celoRow()!.errorMessage).toBe("activation_stale");
    const view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view.phase).toBe("stale");
    expect(view.sign).toBeNull();
  });

  it("does not send when Gnosis changes after the approvals were collected", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    changeGnosis([P3, P2].map(String), 1);
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" }).catch((e) => e);
    expect(res).toMatchObject({ code: "activation_stale" });
    expect(chain.sends).toHaveLength(0);
  });

  it("refuses another user's passkey, another fund's passkey and a non-founder's", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await expect(approve("u2", "pk1")).rejects.toMatchObject({ code: "not_found" });
    await expect(approve("u1", "pk-other")).rejects.toMatchObject({ code: "not_found" });
    await expect(approve("u3", "pk3")).rejects.toMatchObject({ code: "not_owner" });
    await expect(
      approveActivationWithPasskey({ fundId: OTHER_FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", response: {} as never, expectedOrigin: "x", rpID: "x" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(db.fundSafeSignature).toHaveLength(0);
  });

  it("refuses a signature the factory does not accept on Celo", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    chain.badSignature = true;
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "invalid_signature" });
    await expect(approve("u1", "pk1", { fail: true })).rejects.toMatchObject({ code: "invalid_signature" });
    expect(db.fundSafeSignature).toHaveLength(0);
  });

  it("leaves out a stored signature that is no longer valid and waits", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    chain.badSignature = true;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "waiting" });
    expect(chain.sends).toHaveLength(0);
  });

  it("no gas: approvals kept, nothing sent, Try again works after funding", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    chain.noGas = true;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "relayer_no_gas" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_no_gas", activationBroadcasts: 0 });
    expect(db.fundSafeSignature).toHaveLength(2);
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" })).phase).toBe("no_gas");
    chain.noGas = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
  });

  it("front-run: the founding Safe already on Celo, the batch leaves out its creation", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    const founding = asc([P1, P2, S4]);
    chain.celo = { deployed: true, owners: founding, threshold: 2, nonce: 0 };
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect((chain.sends[0] as Batch).createProxy).toBe(false);
    expect(celoRow()!.status).toBe("ACTIVE");
  });

  it("someone already ran a transaction there: ACTIVE with the chain's signers, update superseded", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    chain.celo = { deployed: true, owners: [P1, P2], threshold: 1, nonce: 1 };
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
    // only the missing signer contracts of the chain's signers were sent
    expect(chain.sends).toHaveLength(1);
    expect(chain.sends[0]).toMatchObject({ createProxy: false, exec: null });
    expect((chain.sends[0] as Batch).signers.map((k) => k.address)).toEqual([P1, P2]);
    expect(activationTx()!.status).toBe("SUPERSEDED");
    expect(db.fundSafeOwner.filter((o) => o.safeId === celoRow()!.id).map((o) => o.address)).toEqual([P1, P2]);
  });

  it("refuses to send when the simulated end state is not today's signers", async () => {
    const { simulateActivationBatch } = await import("./activation-relayer");
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    vi.mocked(simulateActivationBatch).mockResolvedValueOnce({ deployed: true, owners: [P1], threshold: 1, nonce: 1 });
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "invalid_state" });
    expect(chain.sends).toHaveLength(0);
    expect(celoRow()!.status).toBe("ACTIVATING");
  });

  it("stops at the broadcast cap", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    celoRow()!.activationBroadcasts = 5;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "celo_limit" });
    expect(chain.sends).toHaveLength(0);
  });

  it("cancel deletes the attempt with its approvals; refused while deploying", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    expect(celoRow()).toBeUndefined();
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(db.fundSafeSignature).toHaveLength(0);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    celoRow()!.status = "DEPLOYING";
    await expect(cancelActivation({ fundId: FUND, safeId: "g1" })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(cancelActivation({ fundId: OTHER_FUND, safeId: "g1" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("the view: collecting, who may sign, then blocked when a founder marks the passkey lost", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    let view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view).toMatchObject({ phase: "collecting", oneClick: false, foundingThreshold: 2, approvals: 0, threshold: 2 });
    expect(view.sign).toMatchObject({ mode: "passkey", passkeyId: "pk1", replaced: false, handle: { credentialId: "cred-pk1", rpId: expect.any(String) } });
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u4" })).sign).toEqual({ mode: "server_key" });
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u3" })).sign).toBeNull();
    await setPasskeyLost({ fundId: FUND, userId: "u1", passkeyId: "pk1", lost: true });
    await expect(setPasskeyLost({ fundId: FUND, userId: "u2", passkeyId: "pk1", lost: true })).rejects.toMatchObject({ code: "not_found" });
    // u2 left the team: with P1 lost only one founder can approve
    db.fundMember.find((m) => m.userId === "u2")!.role = "VIEWER";
    view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view.phase).toBe("blocked");
    expect(view.blockReason).toBe("founders");
    expect(view.founders.map((f) => f.state).sort()).toEqual(["left_team", "lost", "ready"]);
  });

  it("start is refused while a signer change is open on Gnosis, and when Celo is off", async () => {
    db.fundSafeTransaction.push({ id: "open", safeId: "g1", kind: "ADD_OWNER", status: "PENDING", nonce: 7, safeTxHash: "0x01" });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "owner_change_open" });
    db.fundSafeTransaction.length = 0;
    db.fund.find((f) => f.id === FUND)!.celoEnabledAt = null;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_off" });
  });
});

describe("crash recovery", () => {
  beforeEach(async () => {
    seed({ founding: [P1, P2, S4], foundingThreshold: 2 });
    changeGnosis([P3, P2, S4].map(String), 2);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
  });
  const age = () => {
    celoRow()!.updatedAt = new Date(Date.now() - 6 * 60 * 1000);
  };

  it("lost receipt: stays DEPLOYING while the transaction may be mined; the cron finishes once it is", async () => {
    chain.outcome = "pending";
    chain.mineOnSend = false;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "deploying" });
    expect(celoRow()).toMatchObject({ status: "DEPLOYING", deployTxHash: expect.stringMatching(/^0x/) });
    expect(activationTx()!.status).toBe("EXECUTING");
    // Try again at once: nothing happens
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "deploying" });
    // the cron after 5 minutes, still pending: stays
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()!.status).toBe("DEPLOYING");
    // then mined
    mine(chain.sends[0] as Batch);
    chain.outcome = "success";
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("dropped transaction: the cron goes back and sends again (once)", async () => {
    chain.outcome = "pending";
    chain.mineOnSend = false;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    age();
    chain.outcome = "unknown";
    chain.mineOnSend = true;
    // Unknown to the node: released, and the same attempt sends again.
    chain.outcome = "success";
    vi.mocked((await import("./activation-relayer")).broadcastOutcome).mockResolvedValueOnce("unknown");
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(2);
    expect(celoRow()).toMatchObject({ status: "ACTIVE", activationBroadcasts: 2 });
  });

  it("crash after the claim, before the send: the cron sends", async () => {
    chain.noGas = true;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    chain.noGas = false;
    celoRow()!.status = "DEPLOYING"; // claimed, then the process died
    expect(chain.sends).toHaveLength(0);
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
  });

  it("crash after mining, before the database write: finished from the chain, no second send", async () => {
    chain.outcome = "pending";
    chain.mineOnSend = false;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    mine(chain.sends[0] as Batch);
    chain.outcome = "success";
    age();
    await resumeStuckActivations();
    expect(chain.sends).toHaveLength(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(db.fundSafeOwner.filter((o) => o.safeId === celoRow()!.id)).toHaveLength(3);
  });

  it("a failing database write while finishing leaves the row to be finished later", async () => {
    activationFake.failOn.add("fundSafeOwner.create");
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy?.outcome).toBe("failed");
    expect(celoRow()!.status).toBe("DEPLOYING"); // rolled back, claim kept
    activationFake.failOn.clear();
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
  });

  it("reverted on chain: back to ACTIVATING with the error, Try again possible", async () => {
    chain.outcome = "reverted";
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "tx_reverted" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "tx_reverted" });
    expect(activationTx()!.status).toBe("PENDING");
    chain.outcome = "success";
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
  });
});

describe("founding set", () => {
  it("is found from the owner rows when not stored, and stored", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1, storeFounding: false });
    changeGnosis([P3, P1, P2].map(String), 1);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(db.fundSafe.find((s) => s.id === "g1")!.foundingOwners).toEqual(asc([P1, P2]));
  });

  it("a stored set that does not give the address is not used", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1 });
    db.fundSafe.find((s) => s.id === "g1")!.foundingOwners = asc([P1, P3]);
    db.fundSafeOwner.length = 0;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "founding_unknown" });
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" })).blockReason).toBe("founding_unknown");
  });

  it("a foreign or Celo safeId is not found", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1 });
    await expect(getActivationView({ fundId: OTHER_FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "not_found" });
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await expect(startActivation({ fundId: FUND, safeId: celoRow()!.id as string, userId: "u1" })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("outside owners with code", () => {
  const D = addr(0xd1); // a wallet with an EIP-7702 delegation

  it("codeKind: a 23-byte 0xef0100 delegation is a wallet, other code a contract", () => {
    expect(codeKind("0x")).toBe("none");
    expect(codeKind(undefined)).toBe("none");
    expect(codeKind(`0xef0100${"ab".repeat(20)}`)).toBe("delegated");
    expect(codeKind(`0xEF0100${"AB".repeat(20)}`)).toBe("delegated");
    expect(codeKind(`0xef0100${"ab".repeat(21)}`)).toBe("contract");
    expect(codeKind("0x6080604052")).toBe("contract");
  });

  it("a delegated wallet among today's signers gives no warning and does not block", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    changeGnosis([D, P1, P2, P3].map(String), 4);
    chain.delegated.add(D.toLowerCase());
    let view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view.today.find((o) => o.address === D)).toMatchObject({ missingOnCelo: false });
    expect(view.blockReason).toBeNull();
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).resolves.toMatchObject({ oneClick: false });

    // a real contract without code on Celo is flagged, and with threshold 4 of 4 it locks the Safe
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    chain.delegated.clear();
    chain.gnosisCode.add(D.toLowerCase());
    view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view.today.find((o) => o.address === D)).toMatchObject({ missingOnCelo: true });
    expect(view.blockReason).toBe("owners_missing");
  });
});

describe("approvals again after a failed send", () => {
  beforeEach(async () => {
    seed({ founding: [P1, P2, S4], foundingThreshold: 2 });
    changeGnosis([P3, P2, S4].map(String), 2);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
  });
  // P1's stored approval stops being valid (e.g. a passkey signer that no longer answers).
  const spoilP1 = () => {
    db.fundSafeSignature.find((x) => x.ownerAddress === P1)!.signature = contractSignature(P1, "0xbad");
  };

  it("reverted: the update is PENDING again, another founder approves and it goes through", async () => {
    chain.outcome = "reverted";
    chain.mineOnSend = false;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "tx_reverted" });
    expect(celoRow()!.status).toBe("ACTIVATING");
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    spoilP1();
    chain.outcome = "success";
    chain.mineOnSend = true;
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u2" })).sign).toMatchObject({ mode: "passkey", passkeyId: "pk2" });
    expect((await approve("u2", "pk2")).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(2);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("vanished: the cron releases row and update together, waits, then another founder's approval sends", async () => {
    chain.outcome = "pending";
    chain.mineOnSend = false;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(activationTx()).toMatchObject({ status: "EXECUTING" });
    spoilP1();
    celoRow()!.updatedAt = new Date(Date.now() - 6 * 60 * 1000);
    chain.outcome = "unknown";
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_failed" });
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    expect(chain.sends).toHaveLength(1); // only S4 is valid now: waiting, nothing sent
    chain.outcome = "success";
    chain.mineOnSend = true;
    expect((await approve("u2", "pk2")).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(2);
    expect(activationTx()).toMatchObject({ status: "EXECUTED" });
  });

  it("mined but finished late: released and then EXECUTED, not left PENDING", async () => {
    chain.outcome = "pending";
    chain.mineOnSend = false;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    mine(chain.sends[0] as Batch);
    chain.outcome = "success";
    celoRow()!.updatedAt = new Date(Date.now() - 6 * 60 * 1000);
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer", txHash: expect.stringMatching(/^0x/) });
  });
});
