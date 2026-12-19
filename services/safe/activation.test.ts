// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// The Celo activation state machine against an in-memory database and a
// small model of both chains. Chain I/O is faked, but the fake keeps what the
// proofs read: each mined batch's calldata (the real MultiSendCallOnly
// encoding) by its hash, and the Safe's event log (SafeSetup,
// SafeMultiSigTransaction, ABI-encoded as SafeL2 1.4.1 emits them).
// Builders, hashes, CREATE2, the proof checks and signature recovery are the
// real ones.

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Map([["host", "acme.example.test"]]) }));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./activation-fake-prisma")).activationFake.prisma,
}));

const alerts = vi.hoisted(() => ({ sent: [] as { event: string; safeId?: string }[] }));
vi.mock("@/services/safe/alerts", () => ({
  notifySafe: (a: { event: string; safeId?: string }) => alerts.sent.push(a),
}));

vi.hoisted(() => {
  // A fresh random relayer key for this run (never a real one).
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  process.env.SAFE_RELAYER_PRIVATE_KEY = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
});

type MinedTx = { status: "success" | "reverted"; from: Address; to: Address | null; input: Hex };
type Log = { topics: Hex[]; data: Hex; blockNumber: bigint | null; logIndex: number | null; transactionHash: Hex | null };

const chain = vi.hoisted(() => ({
  gnosis: { owners: [] as string[], threshold: 1 },
  celo: { deployed: false, owners: [] as string[], threshold: 0, nonce: 0 },
  celoCode: new Set<string>(), // lower-case addresses with code on Celo (the Safe and signer contracts)
  gnosisCode: new Set<string>(),
  delegated: new Set<string>(), // EIP-7702 wallets (on both chains)
  noGas: false,
  badSignature: false,
  // the relayer's sends
  signed: new Map<string, unknown>(), // hash -> batch, signed locally
  sends: [] as unknown[], // batches the node took
  sendResult: "sent" as "sent" | "refused" | "unclear",
  reachesNode: true, // after an unclear send: did the node get it?
  mineOnSend: true, // mined at once when the node takes it
  revert: false, // a mined batch reverts
  pool: new Set<string>(), // known to the node, not mined
  txs: new Map<string, MinedTx>(), // mined, by hash
  logs: [] as Log[], // the Safe address's event log
  block: BigInt(1000),
  // reads that fail or lie
  historyFails: false,
  historyDrop: 0, // the first N logs are missing from the answer
  historyHide: new Set<string>(), // tx hashes whose logs are missing from the answer
  stateReadFails: false,
  readsFailOnceMined: false, // state reads fail from the moment a batch is mined
  // storage proof (eth_getProof)
  storageDirty: false, // something ran in the Safe since setup (its storage root is not the setup's)
  noProof: false, // the node does not answer eth_getProof
  badFactory: false, // the Celo factory answers other proxy creation code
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
    // lc2's signer check: code at the derived address is the signer contract, or none
    passkeySignerCodeState: vi.fn(async (a: { chainId: number; address: string }) =>
      (a.chainId === 42220 ? chain.celoCode : chain.gnosisCode).has(a.address.toLowerCase()) ? "match" : "absent",
    ),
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
  const outcome = (hash: string) => {
    const t = chain.txs.get(hash.toLowerCase());
    if (t) return t.status;
    return chain.pool.has(hash.toLowerCase()) ? "pending" : "unknown";
  };
  return {
    ...real,
    assertProxyFactoryCode: vi.fn(async () => {
      if (chain.badFactory) throw new SafeErrorForMock("config", "The proxy factory on chain 42220 returns unexpected creation code");
    }),
    readFoundingCalldata: vi.fn(async () => null),
    readActivationChainState: vi.fn(async () => {
      if (chain.stateReadFails) throw new SafeErrorForMock("relayer_failed", "Celo read failed");
      return {
        ...chain.celo,
        owners: chain.celo.owners.map((o) => getAddress(o)),
        config: chain.celo.deployed ? canonicalConfig() : null,
      };
    }),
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
    signActivationBatch: vi.fn(async (b: Batch) => {
      const raw = toHex(`signed-${chain.signed.size + 1}-${Math.random()}`);
      const hash = keccak256(raw);
      chain.signed.set(hash, { b, raw });
      return { raw, hash };
    }),
    sendRawActivation: vi.fn(async (_c: number, raw: Hex) => {
      const hash = keccak256(raw);
      if (chain.sendResult === "refused") return "refused";
      if (chain.sendResult === "sent" || chain.reachesNode) {
        chain.sends.push((chain.signed.get(hash) as { b: Batch }).b);
        chain.pool.add(hash);
        if (chain.mineOnSend) mine(hash);
      }
      return chain.sendResult;
    }),
    broadcastOutcome: vi.fn(async (_c: number, hash: Hex) => outcome(hash)),
    headBlock: vi.fn(async () => chain.block),
    proveFoundingStorage: vi.fn(async (a: { address: string; founding: { owners: string[]; threshold: number } }) => {
      if (chain.noProof) return "unavailable";
      if (!chain.celoCode.has(a.address.toLowerCase())) return "absent";
      const c = chain.celo;
      const asFounded =
        !chain.storageDirty &&
        c.nonce === 0 &&
        c.threshold === a.founding.threshold &&
        c.owners.length === a.founding.owners.length &&
        c.owners.every((o, i) => o.toLowerCase() === a.founding.owners[i].toLowerCase());
      return asFounded ? "fresh" : "used";
    }),
    readBroadcast: vi.fn(async (_c: number, hash: Hex) => {
      const t = chain.txs.get(hash.toLowerCase());
      return { outcome: outcome(hash), tx: t ? { from: t.from, to: t.to, input: t.input } : null };
    }),
    readSafeHistory: vi.fn(async () => {
      if (chain.historyFails) throw new SafeErrorForMock("celo_unverified", "Celo history not readable completely: test");
      return chain.logs.slice(chain.historyDrop).filter((l) => !chain.historyHide.has(String(l.transactionHash)));
    }),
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
  clearCeloVerdictCache,
  deployActivation,
  getActivationView,
  prepareActivationSigning,
  requireCeloSafeOurs,
  resumeStuckActivations,
  setPasskeyLost,
  startActivation,
} from "./activation";
import {
  activationBatchRequest,
  codeKind,
  SAFE_L2_EVENTS,
  type ActivationBatch,
} from "./activation-relayer";
import { contractSignature } from "./passkey-signature";
import { SAFE_ABI } from "./abi";
import { decideSigning } from "@/components/safe-signing/decide";
import { passkeyVerifiersFor, safeContractsFor } from "./config";
import { derivePasskeySignerAddress } from "./signer-address";
import { safeAddressFor, setupGivesAddress } from "./safe-address";
import { safeAddressProof, sealSafeAddress } from "./address-seal";
import { SENTINEL_OWNERS, buildSafeTx, decodeMultiSendCallOnly, safeTxFromRow } from "./safe-tx";
import { SafeError, type SafeTx } from "./types";

type Batch = ActivationBatch;
class SafeErrorForMock extends SafeError {}

const SALT = "123456789";
const FUND = "fund-1";
const OTHER_FUND = "fund-2";
const db = activationFake.db;
const RELAYER = privateKeyToAccount(process.env.SAFE_RELAYER_PRIVATE_KEY as Hex).address;

function canonicalConfig() {
  const c = safeContractsFor(42220);
  return { singleton: c.singleton, fallbackHandler: c.fallbackHandler, guard: zeroAddress as Address, modules: [] };
}

// --- chain model ------------------------------------------------------------

function applyOwnerCalls(state: { owners: string[]; threshold: number }, data: Hex, operation: number) {
  const calls = operation === 1 ? decodeMultiSendCallOnly(data).map((c) => c.data) : [data];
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
    applyOwnerCalls(s, b.exec.tx.data, b.exec.tx.operation);
    s.nonce += 1;
  }
  return { ...s, owners: s.owners.map((o) => getAddress(o)) };
}

let logIndex = 0;
function log(txHash: Hex, eventName: "SafeSetup" | "SafeMultiSigTransaction", args: Record<string, unknown>) {
  const event = SAFE_L2_EVENTS.find((e) => e.name === eventName)!;
  const topics = encodeEventTopics({ abi: [event], eventName, args: args as never } as never) as Hex[];
  const inputs = event.inputs.filter((i) => !("indexed" in i && i.indexed));
  const data = encodeAbiParameters(inputs, inputs.map((i) => args[i.name!]) as never);
  chain.logs.push({ topics, data, blockNumber: chain.block, logIndex: logIndex++, transactionHash: txHash });
}

function setupLog(txHash: Hex, founding: { owners: string[]; threshold: number }) {
  log(txHash, "SafeSetup", {
    initiator: safeContractsFor(42220).proxyFactory,
    owners: founding.owners,
    threshold: BigInt(founding.threshold),
    initializer: zeroAddress,
    fallbackHandler: safeContractsFor(42220).fallbackHandler,
  });
}

function execLog(txHash: Hex, tx: SafeTx, nonce: number, sender: Address, threshold: number) {
  log(txHash, "SafeMultiSigTransaction", {
    to: tx.to, value: tx.value, data: tx.data, operation: tx.operation, safeTxGas: tx.safeTxGas, baseGas: tx.baseGas,
    gasPrice: tx.gasPrice, gasToken: tx.gasToken, refundReceiver: tx.refundReceiver, signatures: "0x",
    additionalInfo: encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [BigInt(nonce), sender, BigInt(threshold)]),
  });
}

/** Mine a broadcast the node holds: our batch, as MultiSendCallOnly runs it. */
function mine(hash: Hex) {
  const lc = hash.toLowerCase();
  const { b } = chain.signed.get(lc) as { b: Batch };
  const request = activationBatchRequest(b)!;
  chain.pool.delete(lc);
  chain.block += BigInt(1);
  let s: ReturnType<typeof endState> | null = null;
  try {
    if (!chain.revert) s = endState(b);
  } catch {
    s = null;
  }
  chain.txs.set(lc, { status: s ? "success" : "reverted", from: RELAYER, to: request.to, input: request.data });
  if (!s) return;
  if (chain.readsFailOnceMined) chain.stateReadFails = true;
  if (b.createProxy) {
    setupLog(hash, b.founding);
    chain.celoCode.add(primaryAddress.toLowerCase());
  }
  if (b.exec) {
    execLog(hash, b.exec.tx, 0, RELAYER, chain.celo.deployed ? chain.celo.threshold : b.founding.threshold);
    chain.storageDirty = true;
  }
  chain.celo = { deployed: true, owners: s.owners, threshold: s.threshold, nonce: s.nonce };
  for (const k of b.signers) chain.celoCode.add(k.address.toLowerCase());
}

const strangerHash = () => keccak256(toHex(`stranger-${Math.random()}`));

/** Anyone creates the founding Safe on Celo (createProxyWithNonce is permissionless). */
function strangerCreates(founding: string[], threshold: number) {
  chain.block += BigInt(1);
  setupLog(strangerHash(), { owners: founding, threshold });
  chain.celo = { deployed: true, owners: [...founding], threshold, nonce: 0 };
  chain.celoCode.add(primaryAddress.toLowerCase());
}

/**
 * A founding quorum executes `tx` at nonce 0 themselves. `after` is the state
 * it leaves (a delegatecall can write anything, the nonce included).
 */
function foundersExecute(tx: SafeTx, after: { owners: string[]; threshold: number; nonce: number }): Hex {
  const hash = strangerHash();
  chain.block += BigInt(1);
  execLog(hash, tx, 0, addr(0xee), chain.celo.threshold);
  chain.storageDirty = true;
  chain.celo = { deployed: true, owners: after.owners.map((o) => getAddress(o)), threshold: after.threshold, nonce: after.nonce };
  return hash;
}

/** The founders' rigged transaction of the review: a delegatecall into helper code that wrote a module and owners. */
const RIGGED = buildSafeTx({ to: getAddress("0x0000000000000000000000000000000000004e1f"), value: BigInt(0), data: "0x8d80ff0a" as Hex, nonce: BigInt(0), operation: 1 });

/** The stored owner update, as the founders could execute it themselves. */
function storedUpdate(): SafeTx {
  return safeTxFromRow(activationTx() as never);
}
function afterUpdate(tx: SafeTx) {
  const s = { owners: [...chain.celo.owners], threshold: chain.celo.threshold };
  applyOwnerCalls(s, tx.data, tx.operation);
  return { ...s, nonce: 1 };
}

// --- fixtures ---------------------------------------------------------------

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const asc = (xs: string[]) => [...xs].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)).map((x) => getAddress(x));

// Passkey signer addresses are derived from the key (lc2's offline check):
// coordinates n and n + 1000, the pinned verifiers.
const VERIFIERS = passkeyVerifiersFor(42220);
const pkCoords = new Map<string, number>();
const pkAddr = (n: number) => {
  const a = derivePasskeySignerAddress({ chainId: 42220, x: BigInt(n), y: BigInt(n + 1000), verifiers: VERIFIERS });
  pkCoords.set(a, n);
  return a;
};

// Users: u1, u2, u3 admins with passkeys P1, P2, P3; u4 an admin with a server key.
const P1 = pkAddr(0xa1), P2 = pkAddr(0xa2), P3 = pkAddr(0xa3), P4 = pkAddr(0xa4);
const keyU4 = generatePrivateKey();
const S4 = privateKeyToAccount(keyU4).address;
let primaryAddress: Address;

// The sealing key of these tests (address-seal.ts): a fresh random one.
const SEAL_KEY = Buffer.from(generatePrivateKey().slice(2), "hex").toString("hex");
vi.stubEnv("APP_CRED_KEY", SEAL_KEY);
vi.stubEnv("APP_CRED_KEY_PREVIOUS", "");

/** The server's seal over a row as it is (address-seal.ts), as lc2 writes it. */
function sealOf(r: { id: string; chainId: number; address: string; setupOwners: string[]; setupThreshold: number | null }) {
  return sealSafeAddress({ ...r, fundId: FUND });
}

function gnosisRow(
  id: string,
  salt: string,
  founding: string[],
  threshold: number,
  storeFounding = true,
  sealed = true,
) {
  const address = safeAddressFor({ chainId: 100, saltNonce: BigInt(salt), owners: founding, threshold });
  const setupOwners = storeFounding ? founding : [];
  const setupThreshold = storeFounding ? threshold : null;
  db.fundSafe.push({
    id, fundId: FUND, name: "Main", chainId: 100, saltNonce: salt, address, threshold,
    status: "ACTIVE", deployTxHash: null, errorMessage: null, configWarning: null, primarySafeId: null,
    setupOwners, setupThreshold,
    addressSeal: sealed ? sealOf({ id, chainId: 100, address, setupOwners, setupThreshold }) : null,
    activationBroadcasts: 0, archivedAt: null, createdAt: new Date(), updatedAt: new Date(),
  });
  return address;
}

function seed(a: { founding: string[]; foundingThreshold: number; storeFounding?: boolean; sealed?: boolean }) {
  activationFake.reset();
  serverKeys.clear();
  serverKeys.set(S4.toLowerCase(), keyU4);
  Object.assign(chain, {
    celo: { deployed: false, owners: [], threshold: 0, nonce: 0 },
    celoCode: new Set<string>(),
    gnosisCode: new Set<string>(),
    delegated: new Set<string>(),
    noGas: false,
    badSignature: false,
    signed: new Map(),
    sends: [],
    sendResult: "sent",
    reachesNode: true,
    mineOnSend: true,
    revert: false,
    pool: new Set<string>(),
    txs: new Map(),
    logs: [],
    historyFails: false,
    historyDrop: 0,
    historyHide: new Set<string>(),
    stateReadFails: false,
    readsFailOnceMined: false,
    storageDirty: false,
    noProof: false,
    badFactory: false,
  });
  clearCeloVerdictCache();
  alerts.sent.length = 0;
  const founding = asc(a.founding);
  primaryAddress = gnosisRow("g1", SALT, founding, a.foundingThreshold, a.storeFounding !== false, a.sealed !== false);
  chain.gnosis = { owners: [...founding], threshold: a.foundingThreshold };
  db.fund.push(
    { id: FUND, domain: "acme.example.test", celoEnabledAt: new Date() },
    { id: OTHER_FUND, domain: "other.example.test", celoEnabledAt: new Date() },
  );
  for (const [i, u] of ["u1", "u2", "u3", "u4", "u5"].entries()) {
    db.user.push({ id: u, name: `User ${i + 1}`, email: `${u}@example.test` });
    db.fundMember.push({ fundId: FUND, userId: u, role: "ADMIN" });
  }
  passkey("pk1", "u1", P1);
  passkey("pk2", "u2", P2);
  passkey("pk3", "u3", P3);
  passkey("pk5", "u5", P4);
  passkey("pk-other", "u1", pkAddr(0xbb), OTHER_FUND);
  db.fundSigner.push({ id: "s4", fundId: FUND, userId: "u4", address: S4, privateKeyEnc: "enc", retiredAt: null });
  const t0 = Date.now() - 100_000;
  for (const [i, o] of founding.entries()) ownerRow(o, new Date(t0 + i));
}

function passkey(id: string, userId: string, address: string, fundId = FUND) {
  const n = pkCoords.get(address) ?? 1; // an address not derived from a key: fails the signer check
  db.fundPasskeySigner.push({
    id, fundId, userId, address, credentialId: `cred-${id}`, publicKeyX: toHex(n), publicKeyY: toHex(n + 1000),
    verifiers: toHex(VERIFIERS, { size: 22 }), rpId: null, counter: 0, backupEligible: false, backupState: false, transports: "internal",
    deployedAt: new Date(), replacedAt: null, lostAt: null, createdAt: new Date(),
  });
}

function ownerRow(address: string, addedAt = new Date(), removedAt: Date | null = null, safeId = "g1") {
  const pk = db.fundPasskeySigner.find((p) => p.address === address && p.fundId === FUND);
  const s = db.fundSigner.find((x) => x.address === address);
  db.fundSafeOwner.push({
    id: `o-${safeId}-${address}-${addedAt.getTime()}`, safeId, address, kind: pk ? "PASSKEY" : s ? "MEMBER" : "EXTERNAL",
    passkeyId: pk?.id ?? null, signerId: s?.id ?? null, label: pk || s ? null : "Outside", addedAt, removedAt,
  });
}

/** Today on Gnosis (in getOwners order). */
function changeGnosis(owners: string[], threshold: number) {
  chain.gnosis = { owners: owners.map((o) => getAddress(o)), threshold };
  for (const o of owners) if (!db.fundSafeOwner.some((r) => r.address === o && r.removedAt == null)) ownerRow(o);
}

const celoRow = () => db.fundSafe.find((s) => s.primarySafeId === "g1");
const primaryRow = () => db.fundSafe.find((s) => s.id === "g1")!;
const activationTx = () => db.fundSafeTransaction.find((t) => t.safeId === celoRow()?.id);
const approve = (userId: string, passkeyId: string, response: unknown = {}) =>
  approveActivationWithPasskey({
    fundId: FUND, safeId: "g1", userId, passkeyId,
    response: { id: `cred-${passkeyId}`, rawId: `cred-${passkeyId}`, ...(response as object) } as never,
    expectedOrigin: "https://x",
  });
const view = (userId = "u1") => getActivationView({ fundId: FUND, safeId: "g1", userId });
const age = () => {
  celoRow()!.updatedAt = new Date(Date.now() - 6 * 60 * 1000);
};
const TAKEN = "celo_address_taken";

/** Founding P1, P2, S4 (2 of 3); today P3 replaced P1. */
function seedChanged() {
  seed({ founding: [P1, P2, S4], foundingThreshold: 2 });
  changeGnosis([P3, P2, S4].map(String), 2);
  db.fundSafeOwner.find((o) => o.address === P1)!.removedAt = new Date();
}
const today = () => asc([P3, P2, S4]);

// ---------------------------------------------------------------------------

describe("one click (signers never changed)", () => {
  beforeEach(() => seed({ founding: [P1, P2, P3], foundingThreshold: 2 }));

  it("creates the row and the Safe with its signer contracts, then ACTIVE with owner rows (P1)", async () => {
    const res = await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(res.oneClick).toBe(true);
    expect(res.deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(1);
    const b = chain.sends[0] as Batch;
    expect(b.createProxy).toBe(true);
    expect(b.exec).toBeNull();
    expect(b.signers.map((s) => s.address)).toEqual(chain.gnosis.owners);
    const row = celoRow()!;
    expect(row).toMatchObject({ status: "ACTIVE", chainId: 42220, address: primaryAddress, configWarning: null });
    expect(row.deployTxHash).toBe([...chain.txs.keys()][0]);
    expect(primaryRow().activationBroadcasts).toBe(1);
    expect(db.fundSafeOwner.filter((o) => o.safeId === row.id).map((o) => o.kind)).toEqual(["PASSKEY", "PASSKEY", "PASSKEY"]);
    expect(activationTx()).toBeUndefined();
  });

  it("a proof that says used while the address has no code at that block is absent: created as usual, no history scan", async () => {
    // A node whose eth_getProof and eth_getCode disagree (e.g. a missing
    // account answered with another code hash): the code decides.
    const { proveFoundingStorage, readSafeHistory } = await import("./activation-relayer");
    vi.mocked(proveFoundingStorage).mockResolvedValueOnce("used");
    vi.mocked(readSafeHistory).mockClear();
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(readSafeHistory).not.toHaveBeenCalled();
    expect(chain.sends).toHaveLength(1);
    expect((chain.sends[0] as Batch).createProxy).toBe(true);
  });

  it("a used proof whose code cannot be read: cannot verify, nothing started or sent", async () => {
    const { proveFoundingStorage, ownerCodeKind } = await import("./activation-relayer");
    vi.mocked(proveFoundingStorage).mockResolvedValueOnce("used");
    vi.mocked(ownerCodeKind).mockRejectedValueOnce(new SafeErrorForMock("relayer_failed", "Code read failed: test"));
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "relayer_failed" });
    expect(celoRow()).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
  });

  it("a later match at nonce 0 on a one-click Safe is not taken for the activation's update", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(celoRow()!.status).toBe("ACTIVE");
    const before = await view();
    // "Match Celo to Gnosis" proposed later: nothing ran on Celo, so nonce 0.
    db.fundSafeTransaction.push({
      id: "match-1", safeId: celoRow()!.id, kind: "MATCH_OWNERS", nonce: 0, status: "PENDING",
      safeTxHash: keccak256(toHex("match-1")), to: primaryAddress, value: "0", data: "0x", operation: 0, txHash: null,
      summary: { kind: "MATCH_OWNERS", added: [], removed: [], threshold: 1, previousThreshold: 2, purpose: "match" },
      createdAt: new Date(),
    });
    // A founder signed the match: not an approval of the activation.
    db.fundSafeSignature.push({
      id: "sig-m", transactionId: "match-1", ownerAddress: P1, signature: "0x01", source: "PASSKEY", passkeyId: "pk1",
      userId: "u1", signedAt: new Date(),
    });
    expect(await view()).toEqual(before);
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
    await expect(cancelActivation({ fundId: FUND, safeId: "g1" })).rejects.toThrow();
    expect(db.fundSafeTransaction.find((t) => t.id === "match-1")).toMatchObject({ status: "PENDING", txHash: null });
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

  it("proxy created by a stranger and nothing run there (P2 fresh): ACTIVE, no send when contracts exist", async () => {
    strangerCreates(chain.gnosis.owners, 2);
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(0);
    expect(celoRow()!.status).toBe("ACTIVE");
  });

  it("finish answers what is true when the row changed under it: gone, or finished by another run (L6)", async () => {
    strangerCreates(chain.gnosis.owners, 2);
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    const real = activationFake.prisma.$transaction;
    // Right before finish's transaction (the second one; the first creates the row): the row goes.
    const spy = vi.spyOn(activationFake.prisma, "$transaction").mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const row = celoRow();
      if (row) db.fundSafe.splice(db.fundSafe.indexOf(row), 1);
      return real(fn);
    });
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({
      outcome: "failed",
      code: "not_found",
    });
    expect(alerts.sent).toEqual([]);
    spy.mockRestore();

    // Another run finished it meanwhile: "active", and no second notice.
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    strangerCreates(chain.gnosis.owners, 2);
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    const spy2 = vi.spyOn(activationFake.prisma, "$transaction").mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const row = celoRow();
      if (row) row.status = "ACTIVE";
      return real(fn);
    });
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(alerts.sent).toEqual([]);
    spy2.mockRestore();
  });

  it("an old proxy made by a stranger whose history cannot be read (M5): one click stays fresh by its storage root", async () => {
    // The logs are asked for (L1) and cannot be read: the founders are
    // today's signers, so one click goes on (freshOrHistory).
    const { readSafeHistory } = await import("./activation-relayer");
    strangerCreates(chain.gnosis.owners, 2);
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    chain.historyFails = true;
    vi.mocked(readSafeHistory).mockClear();
    expect((await view()).blockReason).toBeNull();
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(readSafeHistory).toHaveBeenCalled();
  });

  it("L1: fresh storage is not proof that nothing ran; a foreign execution undone to zero is taken (one click)", async () => {
    // The founders gave e.g. a token allowance and wrote every slot back,
    // the nonce included: the storage root is the founding one again.
    strangerCreates(chain.gnosis.owners, 2);
    foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 0 });
    chain.storageDirty = false;
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    expect((await view()).blockReason).toBe("taken");
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: TAKEN });
    expect(celoRow()).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
  });

  it("L1: our own creation needs no log read; a stranger's proxy does", async () => {
    const { readSafeHistory } = await import("./activation-relayer");
    vi.mocked(readSafeHistory).mockClear();
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(readSafeHistory).not.toHaveBeenCalled();
  });

  it("storage changed with no execution in the logs (e.g. an approved hash): never fresh, cannot verify", async () => {
    strangerCreates(chain.gnosis.owners, 2);
    chain.storageDirty = true;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_unverified" });
    expect(chain.sends).toHaveLength(0);
  });

  it("a used address's verdict is kept a few minutes: the panel does not scan again", async () => {
    const { readSafeHistory } = await import("./activation-relayer");
    strangerCreates(chain.gnosis.owners, 2);
    foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 0 });
    vi.mocked(readSafeHistory).mockClear();
    expect((await view()).blockReason).toBe("taken");
    expect((await view()).blockReason).toBe("taken");
    expect(readSafeHistory).toHaveBeenCalledTimes(1);
  });

  it("rigged, nonce written back to 0 and owners = founding: taken for good, nothing sent", async () => {
    // Founders ran their own transaction first (a delegatecall that hid a
    // module and wrote the nonce back): the state looks untouched, the log does not.
    strangerCreates(chain.gnosis.owners, 2);
    foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 0 });
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    expect((await view()).blockReason).toBe("taken");
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: TAKEN });
    expect(celoRow()).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
  });

  it("taken found after the row exists: ACTIVATING with the code, Try again and Start stay refused", async () => {
    chain.noGas = true;
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    strangerCreates(chain.gnosis.owners, 2);
    foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 0 });
    chain.noGas = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: TAKEN });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: TAKEN });
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: TAKEN });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: TAKEN });
    expect((await view()).blockReason).toBe("taken");
    expect(chain.sends).toHaveLength(0);
  });

  it("no eth_getProof, history unreadable or truncated: cannot verify, never ACTIVE, nothing sent; later it finishes", async () => {
    chain.noProof = true; // the log rule alone
    strangerCreates(chain.gnosis.owners, 2);
    for (const o of chain.gnosis.owners) chain.celoCode.add(o.toLowerCase());
    chain.historyFails = true;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_unverified" });
    expect(celoRow()).toBeUndefined(); // Start read Celo first and could not tell
    chain.historyFails = false;
    chain.historyDrop = 1; // the creation is missing from the answer
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_unverified" });
    chain.historyDrop = 0;
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(0);
  });

  it("no eth_getProof, a history without the first transaction while the state shows one: cannot verify", async () => {
    chain.noProof = true;
    strangerCreates(chain.gnosis.owners, 2);
    const h = foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 1 });
    chain.historyHide.add(h);
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_unverified" });
    expect(chain.sends).toHaveLength(0);
  });
});

describe("collecting approvals", () => {
  beforeEach(() => seedChanged());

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
    expect(asc(chain.celo.owners)).toEqual(today());
    expect(chain.celo.nonce).toBe(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    // one notice, on the Celo row; no executed or owners_changed alert
    expect(alerts.sent).toEqual([{ fundId: FUND, safeId: celoRow()!.id, event: "safe_created" }]);
    const hash = [...chain.txs.keys()][0];
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer", txHash: hash });
  });

  it("two approvals at the same moment lead to one broadcast", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    changeGnosis([P4, P1, P2, P3].map(String), 2);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const results = await Promise.allSettled([approve("u1", "pk1"), approve("u2", "pk2"), approve("u3", "pk3")]);
    expect(chain.sends).toHaveLength(1);
    expect(results.some((r) => r.status === "fulfilled" && r.value.deploy?.outcome === "active")).toBe(true);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(primaryRow().activationBroadcasts).toBe(1);
  });

  it("refuses an approval once Gnosis changed (stale) and sends nothing", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    changeGnosis([P3, P2].map(String), 1);
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "activation_stale" });
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(celoRow()!.errorMessage).toBe("activation_stale");
    const v = await view();
    expect(v.phase).toBe("stale");
    expect(v.sign).toBeNull();
  });

  it("does not send when Gnosis changes after the approvals were collected", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    changeGnosis([P3, P2].map(String), 1);
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" }).catch((e) => e);
    expect(res).toMatchObject({ code: "activation_stale" });
    expect(chain.sends).toHaveLength(0);
  });

  it("Gnosis changing between send and mining: the update the founders approved is what counts", async () => {
    chain.mineOnSend = false;
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "deploying" });
    changeGnosis([P3, P2].map(String), 1);
    mine(celoRow()!.deployTxHash as Hex);
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
    // the chain's owners: the approved update's, not Gnosis now
    expect(asc(db.fundSafeOwner.filter((o) => o.safeId === celoRow()!.id).map((o) => String(o.address)))).toEqual(today());
    expect(chain.sends).toHaveLength(1);
  });

  it("refuses another user's passkey, another fund's passkey and a non-founder's", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await expect(approve("u2", "pk1")).rejects.toMatchObject({ code: "not_found" });
    await expect(approve("u1", "pk-other")).rejects.toMatchObject({ code: "not_found" });
    await expect(approve("u3", "pk3")).rejects.toMatchObject({ code: "not_owner" });
    await expect(
      approveActivationWithPasskey({ fundId: OTHER_FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", response: {} as never, expectedOrigin: "x" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(db.fundSafeSignature).toHaveLength(0);
  });

  it("a founder's replaced passkey still approves: it is the founding owner on Celo", async () => {
    // u1 replaced P1 by a new passkey; the founding set on Celo still has P1.
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.replacedAt = new Date();
    passkey("pk1b", "u1", pkAddr(0xa9));
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect((await view()).sign).toMatchObject({ mode: "passkey", passkeyId: "pk1", replaced: true });
    await expect(approve("u1", "pk1b")).rejects.toMatchObject({ code: "not_owner" });
    await approve("u1", "pk1");
    expect(db.fundSafeSignature).toMatchObject([{ ownerAddress: P1, passkeyId: "pk1" }]);
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "active" });
  });

  it("signed = shown: prepare hands the dialog what it decodes and checks, as the server does", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const prepared = await prepareActivationSigning({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: "https://x" });
    expect(prepared).toMatchObject({
      transactionId: activationTx()!.id,
      kind: "MATCH_OWNERS",
      raw: { chainId: 42220, safeAddress: primaryAddress, nonce: 0 },
      key: { credentialId: "cred-pk1", address: P1, rpId: "acme.example.test" }, // no row rpId, APP_DOMAIN localhost: the fund's host (lc2's dev rule)
      fundDomain: "acme.example.test",
    });
    // the browser's own decision on the same answer
    const shown = { transactionId: prepared.transactionId, raw: prepared.raw, safeTxHash: prepared.safeTxHash, kind: "MATCH_OWNERS", summary: prepared.summary };
    expect(decideSigning({ prepared, shown })).toMatchObject({ ok: true });
    // the view hands the panel the same transaction and summary
    expect((await view()).sign).toMatchObject({ mode: "passkey", transactionId: prepared.transactionId, raw: prepared.raw, summary: prepared.summary });
    // a tampered copy (another added owner) is blocked in the browser
    const evil = { ...prepared.summary, added: [...(prepared.summary as { added: unknown[] }).added, { address: P4, label: null }] };
    expect(decideSigning({ prepared, shown: { ...shown, summary: evil as never } })).toMatchObject({ ok: false, reason: "check" });
    // a key's own rpId is the one used, where it fits the place (signing-core's rule)
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.rpId = "acme.example.test";
    expect((await prepareActivationSigning({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: "https://x" })).key.rpId).toBe("acme.example.test");
    // a key of another rpID cannot be used at this place
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.rpId = "keys.example.test";
    await expect(
      prepareActivationSigning({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: "https://x" }),
    ).rejects.toMatchObject({ code: "signing_key_elsewhere" });
  });

  it("signed = shown: a stored summary that does not match the transaction is refused on the server", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const tx = activationTx()!;
    const good = tx.summary as { added: unknown[]; threshold: number };
    for (const summary of [
      { ...good, threshold: 1 },
      { ...good, added: [] },
      { ...good, added: [...good.added, { address: P4, label: null }] },
      { ...good, kind: "TOKEN_TRANSFER" },
      null,
    ]) {
      tx.summary = summary;
      await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "tx_mismatch" });
      await expect(prepareActivationSigning({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: "https://x" })).rejects.toMatchObject({ code: "tx_mismatch" });
    }
    expect(db.fundSafeSignature).toHaveLength(0);
    tx.summary = good;
    await approve("u1", "pk1");
    expect(db.fundSafeSignature).toHaveLength(1);
  });

  it("refuses a founder's key that fails the signer check, and an assertion by another credential", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const pk1 = db.fundPasskeySigner.find((p) => p.id === "pk1")!;
    pk1.verifiers = "0x03"; // not the pinned verifiers
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "signer_mismatch" });
    pk1.verifiers = toHex(VERIFIERS, { size: 22 });
    pk1.publicKeyX = toHex(0x77); // the address is not derived from this key
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "signer_mismatch" });
    pk1.publicKeyX = toHex(0xa1);
    await expect(approve("u1", "pk1", { id: "cred-pk2", rawId: "cred-pk2" })).rejects.toMatchObject({ code: "invalid_signature" });
    expect(db.fundSafeSignature).toHaveLength(0);
    await approve("u1", "pk1");
    expect(db.fundSafeSignature).toHaveLength(1);
  });

  it("a today's passkey owner that fails the signer check stops the deployment", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    db.fundPasskeySigner.find((p) => p.id === "pk3")!.verifiers = "0x03";
    await expect(approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).resolves.toMatchObject({
      deploy: { outcome: "failed", code: "signer_mismatch" },
    });
    expect(chain.sends).toHaveLength(0);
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
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_no_gas" });
    expect(primaryRow().activationBroadcasts).toBe(0);
    expect(db.fundSafeSignature).toHaveLength(2);
    expect((await view()).phase).toBe("no_gas");
    chain.noGas = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
  });

  it("proxy created by a stranger, nothing run (fresh): the batch leaves out the creation and runs the update", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    strangerCreates(asc([P1, P2, S4]), 2);
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "active" });
    expect((chain.sends[0] as Batch).createProxy).toBe(false);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("rigged, hidden module via nonce 0 with owners = today: taken, not ACTIVE, nothing sent", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(RIGGED, { owners: today(), threshold: 2, nonce: 1 });
    for (const o of [P3, P2]) chain.celoCode.add(o.toLowerCase());
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: TAKEN });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: TAKEN });
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    expect(chain.sends).toHaveLength(0);
    expect((await view()).blockReason).toBe("taken");
    // Cancel and Start again: still taken
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: TAKEN });
  });

  it("L1: changed signers, a stranger's proxy whose execution was undone to a fresh root: taken; unreadable logs keep today's rule", async () => {
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
    chain.storageDirty = false;
    for (const o of [P1, P2, S4]) chain.celoCode.add(o.toLowerCase());
    // Logs readable: taken before any row or send.
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: TAKEN });
    expect(celoRow()).toBeUndefined();

    // Logs not readable: fresh by storage as before; approvals are collected,
    // and once our update is mined finish() reads the logs and finds the
    // earlier execution: taken, never ACTIVE.
    clearCeloVerdictCache();
    chain.historyFails = true;
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toBeNull();
    expect(celoRow()).toMatchObject({ status: "ACTIVATING" });
  });

  it("rigged with the nonce written back to 0 and owners = founding: taken, the update is not sent", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "failed", code: TAKEN });
    expect(chain.sends).toHaveLength(0);
  });

  it("our update executed by someone else: ACTIVE by 'external' with their hash; a signers-only send is not recorded as the update (L4)", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    strangerCreates(asc([P1, P2, S4]), 2);
    const update = storedUpdate();
    const theirs = foundersExecute(update, afterUpdate(update));
    chain.mineOnSend = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "deploying" });
    // only today's missing signer contracts are sent, and that is not the update's transaction
    expect(celoRow()!.deployTxHash).toMatch(/^0x/);
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    mine(celoRow()!.deployTxHash as Hex);
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
    expect(chain.sends[0]).toMatchObject({ createProxy: false, exec: null });
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "external", txHash: theirs });
    expect(celoRow()!.deployTxHash).not.toBe(theirs);
    expect(asc(db.fundSafeOwner.filter((o) => o.safeId === celoRow()!.id).map((o) => String(o.address)))).toEqual(today());
  });

  it("Start reads Celo first: our update already there finishes without approvals, despite founders_unavailable", async () => {
    // the update rebuilt from Gnosis, as the founders executed it themselves
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const update = storedUpdate();
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(update, afterUpdate(update));
    for (const o of [P1, P2, P3]) chain.celoCode.add(o.toLowerCase());
    await setPasskeyLost({ fundId: FUND, userId: "u1", passkeyId: "pk1", lost: true });
    db.fundMember.find((m) => m.userId === "u2")!.role = "VIEWER";
    const res = await startActivation({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(0);
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "external" });
  });

  it("view (L6): our update already on Celo, no row, founders unavailable: ready, and Start finishes it", async () => {
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const update = storedUpdate();
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(update, afterUpdate(update));
    for (const o of [P1, P2, P3]) chain.celoCode.add(o.toLowerCase());
    await setPasskeyLost({ fundId: FUND, userId: "u1", passkeyId: "pk1", lost: true });
    db.fundMember.find((m) => m.userId === "u2")!.role = "VIEWER";
    const v = await view("u4");
    expect(v).toMatchObject({ phase: "ready", blockReason: null });
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "active" });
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

  it("stops at the broadcast cap, kept on the Gnosis row through Cancel and Start again (L1)", async () => {
    chain.revert = true;
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "failed", code: "tx_reverted" });
    for (let i = 0; i < 4; i++) {
      expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: "tx_reverted" });
    }
    expect(chain.sends).toHaveLength(5);
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: "celo_limit" });
    await cancelActivation({ fundId: FUND, safeId: "g1" });
    chain.revert = false;
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "failed", code: "celo_limit" });
    expect(chain.sends).toHaveLength(5);
    expect(primaryRow().activationBroadcasts).toBe(5);
    expect((await view()).blockReason).toBe("limit");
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
    let v = await view();
    expect(v).toMatchObject({ phase: "collecting", oneClick: false, foundingThreshold: 2, approvals: 0, threshold: 2 });
    expect(v.sign).toMatchObject({ mode: "passkey", passkeyId: "pk1", replaced: false, handle: { credentialId: "cred-pk1", rpId: expect.any(String) } });
    expect((await view("u4")).sign).toEqual({ mode: "server_key" });
    expect((await view("u3")).sign).toBeNull();
    await setPasskeyLost({ fundId: FUND, userId: "u1", passkeyId: "pk1", lost: true });
    await expect(setPasskeyLost({ fundId: FUND, userId: "u2", passkeyId: "pk1", lost: true })).rejects.toMatchObject({ code: "not_found" });
    // u2 left the team: with P1 lost only one founder can approve
    db.fundMember.find((m) => m.userId === "u2")!.role = "VIEWER";
    v = await view();
    expect(v.phase).toBe("blocked");
    expect(v.blockReason).toBe("founders");
    expect(v.founders.map((f) => f.state).sort()).toEqual(["left_team", "lost", "ready"]);
  });

  it("start is refused while a signer change is open on Gnosis, and when Celo is off", async () => {
    db.fundSafeTransaction.push({ id: "open", safeId: "g1", kind: "ADD_OWNER", status: "PENDING", nonce: 7, safeTxHash: "0x01" });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "owner_change_open" });
    db.fundSafeTransaction.length = 0;
    db.fund.find((f) => f.id === FUND)!.celoEnabledAt = null;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "celo_off" });
  });
});

describe("one person with two founder keys (R4-4 c)", () => {
  // u1 holds two founding keys (P1 and P4); one of them was replaced. Whatever
  // the founders' order, the key offered is the ready one.
  beforeEach(async () => {
    seed({ founding: [P1, P2, P4], foundingThreshold: 2 });
    changeGnosis([P3, P2, P4].map(String), 2);
    db.fundSafeOwner.find((o) => o.address === P1)!.removedAt = new Date();
    db.fundPasskeySigner.find((p) => p.id === "pk5")!.userId = "u1";
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
  });
  it("the ready key is offered, not the replaced one (either way round)", async () => {
    for (const [replaced, ready] of [["pk1", "pk5"], ["pk5", "pk1"]] as const) {
      for (const p of db.fundPasskeySigner) if (p.userId === "u1") p.replacedAt = p.id === replaced ? new Date() : null;
      expect((await view("u1")).sign).toMatchObject({ mode: "passkey", passkeyId: ready, replaced: false });
    }
  });
});

describe("the per-fund limit", () => {
  it("holds for parallel starts of different Safes (one waits on the fund lock)", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    chain.noGas = true; // the rows only
    gnosisRow("g2", "987654321", asc([P1, P2, P3]), 2);
    for (const o of asc([P1, P2, P3])) ownerRow(o, new Date(Date.now() - 50_000), null, "g2");
    for (let i = 0; i < 9; i++) {
      db.fundSafe.push({ id: `c${i}`, fundId: FUND, chainId: 42220, primarySafeId: `gx${i}`, status: "ACTIVE", address: addr(0xc00 + i) });
    }
    const results = await Promise.allSettled([
      startActivation({ fundId: FUND, safeId: "g1", userId: "u1" }),
      startActivation({ fundId: FUND, safeId: "g2", userId: "u1" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "celo_limit" } });
    expect(db.fundSafe.filter((s) => s.fundId === FUND && s.chainId === 42220)).toHaveLength(10);
    expect(activationFake.lockCalls).toEqual(["celo-safes:fund-1", "celo-safes:fund-1"]);
  });
});

describe("sending and crash recovery", () => {
  beforeEach(async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
  });
  const approveU4 = () => approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });

  it("the hash is on the row and on the update before the raw transaction leaves", async () => {
    const { sendRawActivation } = await import("./activation-relayer");
    vi.mocked(sendRawActivation).mockImplementationOnce(async () => {
      const hash = [...chain.signed.keys()][0];
      expect(celoRow()).toMatchObject({ status: "DEPLOYING", deployTxHash: hash });
      expect(activationTx()).toMatchObject({ status: "EXECUTING", txHash: hash });
      return "unclear";
    });
    chain.reachesNode = false;
    expect((await approveU4()).deploy).toEqual({ outcome: "deploying" });
  });

  it("lost receipt: stays DEPLOYING while the transaction may be mined; the cron finishes once it is", async () => {
    chain.mineOnSend = false;
    const res = await approveU4();
    expect(res.deploy).toEqual({ outcome: "deploying" });
    expect(celoRow()).toMatchObject({ status: "DEPLOYING", deployTxHash: expect.stringMatching(/^0x/) });
    expect(activationTx()!.status).toBe("EXECUTING");
    // Try again at once: nothing happens
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "deploying" });
    // the cron after 5 minutes, still pending: stays
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()!.status).toBe("DEPLOYING");
    mine(celoRow()!.deployTxHash as Hex);
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("lost answer after the send (M1): no second send, Cancel refused, finished once mined", async () => {
    chain.sendResult = "unclear";
    chain.mineOnSend = false; // the node took it
    expect((await approveU4()).deploy).toEqual({ outcome: "deploying" });
    const hash = celoRow()!.deployTxHash as Hex;
    expect(activationTx()).toMatchObject({ status: "EXECUTING", txHash: hash });
    await expect(cancelActivation({ fundId: FUND, safeId: "g1" })).rejects.toMatchObject({ code: "invalid_state" });
    chain.sendResult = "sent";
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "deploying" });
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 }); // still pending
    mine(hash);
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.signed.size).toBe(1);
    expect(chain.sends).toHaveLength(1);
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer", txHash: hash });
  });

  it("lost answer and the node never had it: after the claim ages, released and sent once more", async () => {
    chain.sendResult = "unclear";
    chain.reachesNode = false;
    expect((await approveU4()).deploy).toEqual({ outcome: "deploying" });
    chain.sendResult = "sent";
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.signed.size).toBe(2);
    expect(chain.sends).toHaveLength(1);
    expect(primaryRow().activationBroadcasts).toBe(2);
  });

  it("refused by the node: released at once, the update PENDING again", async () => {
    chain.sendResult = "refused";
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: "relayer_failed" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_failed" });
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    chain.sendResult = "sent";
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
  });

  it("crash after the claim, before signing: the cron sends", async () => {
    chain.noGas = true;
    await approveU4();
    chain.noGas = false;
    celoRow()!.status = "DEPLOYING"; // claimed, then the process died
    expect(chain.sends).toHaveLength(0);
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
  });

  it("mined, then a failed read while finishing (M2): stays DEPLOYING, Cancel refused, the cron finishes", async () => {
    chain.readsFailOnceMined = true;
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: "relayer_failed" });
    expect(celoRow()!.status).toBe("DEPLOYING");
    await expect(cancelActivation({ fundId: FUND, safeId: "g1" })).rejects.toMatchObject({ code: "invalid_state" });
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()!.status).toBe("DEPLOYING"); // not released
    chain.readsFailOnceMined = false;
    chain.stateReadFails = false;
    chain.historyFails = true; // P1 needs no history
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("crash after mining, before the database write: finished from the chain, no second send", async () => {
    chain.mineOnSend = false;
    await approveU4();
    mine(celoRow()!.deployTxHash as Hex);
    age();
    await resumeStuckActivations();
    expect(chain.sends).toHaveLength(1);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(db.fundSafeOwner.filter((o) => o.safeId === celoRow()!.id)).toHaveLength(3);
  });

  it("a failing database write while finishing leaves the row to be finished later", async () => {
    activationFake.failOn.add("fundSafeOwner.create");
    const res = await approveU4();
    expect(res.deploy?.outcome).toBe("failed");
    expect(celoRow()!.status).toBe("DEPLOYING"); // rolled back, claim kept
    activationFake.failOn.clear();
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(1);
  });

  it("reverted on chain: back to ACTIVATING with the error, Try again possible", async () => {
    chain.revert = true;
    const res = await approveU4();
    expect(res.deploy).toEqual({ outcome: "failed", code: "tx_reverted" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "tx_reverted" });
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    chain.revert = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
  });

  it("our update copied and run by someone else without today's new signer contract (M4): released, the contract sent, ACTIVE", async () => {
    chain.mineOnSend = false;
    await approveU4();
    const ours = celoRow()!.deployTxHash as Hex;
    strangerCreates(asc([P1, P2, S4]), 2);
    const update = storedUpdate();
    const theirs = foundersExecute(update, afterUpdate(update));
    // they copied the creation and the signing founder's contract (P1), not P3's: addOwner needs no code
    chain.celoCode.add(P1.toLowerCase());
    mine(ours); // createProxy fails now: reverted
    expect(chain.txs.get(ours)!.status).toBe("reverted");
    chain.mineOnSend = true;
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(chain.sends).toHaveLength(2);
    expect(chain.sends[1]).toMatchObject({ createProxy: false, exec: null });
    expect(new Set((chain.sends[1] as Batch).signers.map((k) => k.address))).toEqual(new Set([P2, P3]));
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "external", txHash: theirs });
  });

  it("refused by the node again and again (M6): nothing was sent, the budget is untouched", async () => {
    chain.sendResult = "refused";
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: "relayer_failed" });
    for (let i = 0; i < 5; i++) {
      expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: "relayer_failed" });
    }
    expect(primaryRow().activationBroadcasts).toBe(0);
    expect(chain.txs.size).toBe(0);
    expect((await view()).blockReason).toBeNull();
    chain.sendResult = "sent";
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "active" });
    expect(primaryRow().activationBroadcasts).toBe(1);
  });

  it("a failure between claim and send gives the attempt back (M6); an unclear send keeps it counted", async () => {
    const { signActivationBatch } = await import("./activation-relayer");
    vi.mocked(signActivationBatch).mockRejectedValueOnce(new SafeErrorForMock("relayer_failed", "not signed"));
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: "relayer_failed" });
    expect(celoRow()!.status).toBe("ACTIVATING");
    expect(primaryRow().activationBroadcasts).toBe(0);
    chain.sendResult = "unclear";
    chain.reachesNode = false;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "deploying" });
    expect(primaryRow().activationBroadcasts).toBe(1);
  });

  it("race (L7): the rig lands after our check and our batch without the creation runs on it: taken, never ours", async () => {
    strangerCreates(asc([P1, P2, S4]), 2);
    chain.mineOnSend = false;
    const { broadcastOutcome } = await import("./activation-relayer");
    vi.mocked(broadcastOutcome).mockImplementationOnce(async (_c: number, h: Hex) => {
      foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
      mine(h);
      return "success";
    });
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: TAKEN });
    expect([...chain.txs.values()].map((t) => t.status)).toEqual(["success"]); // our update ran, after theirs
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: TAKEN });
    expect(activationTx()).toMatchObject({ status: "PENDING" });
  });

  it("race (L7) found by the cron: taken, never ours", async () => {
    strangerCreates(asc([P1, P2, S4]), 2);
    chain.mineOnSend = false;
    expect((await approveU4()).deploy).toEqual({ outcome: "deploying" });
    foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
    mine(celoRow()!.deployTxHash as Hex);
    age();
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: TAKEN });
  });

  it("the rig lands between the attempt's check and the send: the proof before sending refuses, nothing sent, budget back", async () => {
    strangerCreates(asc([P1, P2, S4]), 2);
    const { simulateActivationBatch } = await import("./activation-relayer");
    vi.mocked(simulateActivationBatch).mockImplementationOnce(async (b: Batch) => {
      const end = endState(b);
      foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
      return end;
    });
    expect((await approveU4()).deploy).toEqual({ outcome: "failed", code: "relayer_failed" });
    expect(chain.signed.size).toBe(0);
    expect(primaryRow().activationBroadcasts).toBe(0);
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: TAKEN });
  });
});

describe("founding set", () => {
  it("is found from the owner rows when not stored; a sealed Gnosis row keeps its seal as it is", async () => {
    // Confirmed without a setup (lc2's confirmation): the seal covers no setup.
    seed({ founding: [P1, P2], foundingThreshold: 1, storeFounding: false });
    changeGnosis([P3, P1, P2].map(String), 1);
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    // Not written under the seal: that would make the Gnosis address differ.
    expect(primaryRow()).toMatchObject({ setupOwners: [], setupThreshold: null });
    expect(safeAddressProof(primaryRow() as never)).toBe("proven");
    // The Celo row gets the setup, so its own address is proven by it too.
    expect(celoRow()).toMatchObject({ setupOwners: asc([P1, P2]), setupThreshold: 1, saltNonce: SALT });
    expect(setupGivesAddress(celoRow() as never)).toBe("matches");
  });

  it("a found setup is recorded on a Gnosis row without a seal (then confirmed by lc2's dialog)", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1, storeFounding: false, sealed: false });
    const view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view.blockReason).toBe("unconfirmed");
    expect(primaryRow()).toMatchObject({ setupOwners: asc([P1, P2]), setupThreshold: 1 });
  });

  it("a recorded setup that does not give the address blocks the activation (address_mismatch)", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1 });
    primaryRow().setupOwners = asc([P1, P3]);
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "address_mismatch" });
    const view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    // Only the address problem (L9), not "the original signers could not be found".
    expect(view).toMatchObject({ phase: "blocked", blockReason: "address_differs", error: null, sign: null });
    expect(celoRow()).toBeUndefined();
  });

  it("no setup recorded and none found: founding_unknown", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1, storeFounding: false });
    db.fundSafeOwner.length = 0;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "founding_unknown" });
  });

  it("a Celo factory answering other proxy code is refused before anything is created or sent", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1 });
    chain.badFactory = true;
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "config" });
    expect(celoRow()).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
  });

  it("a foreign or Celo safeId is not found", async () => {
    seed({ founding: [P1, P2], foundingThreshold: 1 });
    await expect(getActivationView({ fundId: OTHER_FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({ code: "not_found" });
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await expect(startActivation({ fundId: FUND, safeId: celoRow()!.id as string, userId: "u1" })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("the address seal (lc2) and Celo", () => {
  const approveU4 = () => approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });

  it("an unconfirmed Gnosis address: Start refuses (address_unconfirmed), no row, nothing sent, the panel says so", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2, sealed: false });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({
      code: "address_unconfirmed",
    });
    expect(celoRow()).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
    const view = await getActivationView({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(view).toMatchObject({ phase: "blocked", blockReason: "unconfirmed", sign: null, error: null });

    // Confirmed on Gnosis (lc2's dialog writes the seal): the activation goes on as before.
    primaryRow().addressSeal = sealOf(primaryRow() as never);
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "active" });
  });

  it("a recorded setup alone proves nothing: a setup that gives the address but no seal is refused", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2, sealed: false });
    expect(setupGivesAddress({ ...primaryRow(), chainId: 100 } as never)).toBe("matches");
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({
      code: "address_unconfirmed",
    });
  });

  it("a seal that does not match (another Safe's, or a rewritten row): address_mismatch", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    primaryRow().addressSeal = sealOf({ ...(primaryRow() as unknown as Parameters<typeof sealOf>[0]), id: "another-safe" });
    await expect(startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).rejects.toMatchObject({
      code: "address_mismatch",
    });
    expect(celoRow()).toBeUndefined();
  });

  it("the seal lost while collecting: approving and sending refused, nothing sent", async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    primaryRow().addressSeal = null;
    await expect(approveU4()).rejects.toMatchObject({ code: "address_unconfirmed" });
    // Enough approvals collected (the send failed for gas), then the seal goes.
    primaryRow().addressSeal = sealOf(primaryRow() as never);
    chain.noGas = true;
    await approveU4();
    chain.noGas = false;
    primaryRow().addressSeal = null;
    expect(await deployActivation({ fundId: FUND, safeId: "g1" })).toEqual({ outcome: "failed", code: "address_unconfirmed" });
    expect(chain.sends).toHaveLength(0);
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "address_unconfirmed" });
    expect(celoRow()!.addressSeal ?? null).toBeNull();
    expect((await getActivationView({ fundId: FUND, safeId: "g1", userId: "u4" })).blockReason).toBe("unconfirmed");
  });

  it("a batch we sent and that is mined is finished even when the Gnosis seal went missing meanwhile", async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    chain.mineOnSend = false;
    expect((await approveU4()).deploy).toEqual({ outcome: "deploying" });
    primaryRow().addressSeal = null;
    age();
    mine(celoRow()!.deployTxHash as Hex);
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(chain.sends).toHaveLength(1);
  });

  it("ACTIVE writes the Celo row's own seal (chain 42220) with the status; none while ACTIVATING", async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING" });
    expect(celoRow()!.addressSeal ?? null).toBeNull();
    expect(safeAddressProof({ ...celoRow(), addressSeal: null } as never)).toBe("unproven");
    await approve("u1", "pk1");
    await approveU4();
    const row = celoRow()!;
    expect(row.status).toBe("ACTIVE");
    expect(row.addressSeal).toMatch(/^v1:/);
    expect(safeAddressProof(row as never)).toBe("proven");
    // The seal covers the chain id and the row: the Gnosis seal never counts for Celo, nor Celo's for Gnosis.
    expect(safeAddressProof({ ...row, addressSeal: primaryRow().addressSeal } as never)).toBe("differs");
    expect(safeAddressProof({ ...primaryRow(), addressSeal: row.addressSeal } as never)).toBe("differs");
    expect(safeAddressProof({ ...row, chainId: 100 } as never)).toBe("differs");
  });

  it("without the sealing key the Celo row is still activated, unproven (as lc2 does on Gnosis)", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    chain.mineOnSend = false;
    expect((await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" })).deploy).toEqual({ outcome: "deploying" });
    vi.stubEnv("APP_CRED_KEY", "");
    try {
      age();
      mine(celoRow()!.deployTxHash as Hex);
      expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 1 });
    } finally {
      vi.stubEnv("APP_CRED_KEY", SEAL_KEY);
    }
    expect(celoRow()).toMatchObject({ status: "ACTIVE", addressSeal: null });
    expect(safeAddressProof(celoRow() as never)).toBe("unproven");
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

describe("the verdict before confirming an unsealed Celo row (L4)", () => {
  it("ours passes; what cannot be verified refuses", async () => {
    seed({ founding: [P1, P2, P3], foundingThreshold: 2 });
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    const id = String(celoRow()!.id);
    celoRow()!.addressSeal = null;
    await expect(requireCeloSafeOurs({ fundId: FUND, celoSafeId: id })).resolves.toBeUndefined();
    await expect(requireCeloSafeOurs({ fundId: OTHER_FUND, celoSafeId: id })).rejects.toMatchObject({ code: "not_found" });
    await expect(requireCeloSafeOurs({ fundId: FUND, celoSafeId: "g1" })).rejects.toMatchObject({ code: "not_found" });

    // A transaction ran there since and our broadcast is not found: without an
    // owner update it may be the team's own, so nobody is blamed.
    const { readBroadcast } = await import("./activation-relayer");
    vi.mocked(readBroadcast).mockResolvedValue({ outcome: "unknown" as never, tx: null });
    try {
      clearCeloVerdictCache();
      foundersExecute(RIGGED, { owners: chain.gnosis.owners, threshold: 2, nonce: 0 });
      chain.storageDirty = false;
      await expect(requireCeloSafeOurs({ fundId: FUND, celoSafeId: id })).rejects.toMatchObject({ code: "celo_unverified" });
      // Logs not readable and storage changed: cannot verify.
      clearCeloVerdictCache();
      chain.storageDirty = true;
      chain.historyFails = true;
      await expect(requireCeloSafeOurs({ fundId: FUND, celoSafeId: id })).rejects.toMatchObject({ code: "celo_unverified" });
    } finally {
      vi.mocked(readBroadcast).mockReset();
    }
  });

  it("with an owner update, a foreign first execution is taken", async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    celoRow()!.status = "ACTIVE";
    strangerCreates(asc([P1, P2, S4]), 2);
    foundersExecute(RIGGED, { owners: asc([P1, P2, S4]), threshold: 2, nonce: 0 });
    clearCeloVerdictCache();
    await expect(
      requireCeloSafeOurs({ fundId: FUND, celoSafeId: String(celoRow()!.id) }),
    ).rejects.toMatchObject({ code: TAKEN });
  });
});

describe("outside owners on Celo", () => {
  it("an outside wallet keeps its Gnosis label and holder on the Celo row (L3)", async () => {
    const E = addr(0xe7);
    seed({ founding: [P1, P2, S4], foundingThreshold: 2 });
    changeGnosis([P1, P2, S4, E].map(String), 2);
    // An older removed row first, then the row listed today (instead of the plain one changeGnosis wrote).
    db.fundSafeOwner.splice(db.fundSafeOwner.findIndex((o) => o.address === E), 1);
    db.fundSafeOwner.push(
      { id: "o-e-old", safeId: "g1", address: E, kind: "EXTERNAL", passkeyId: null, signerId: null, label: "Old label",
        holderUserId: null, holderName: "Someone else", addedAt: new Date(1), removedAt: new Date(2) },
      { id: "o-e", safeId: "g1", address: E, kind: "EXTERNAL", passkeyId: null, signerId: null, label: "Ledger",
        holderUserId: "u5", holderName: null, addedAt: new Date(3), removedAt: null },
    );
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
    expect((await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" })).deploy).toEqual({ outcome: "active" });
    const row = db.fundSafeOwner.find((o) => o.safeId === celoRow()!.id && o.address === E);
    expect(row).toMatchObject({ kind: "EXTERNAL", label: "Ledger", holderUserId: "u5", holderName: null });
  });
});

describe("approvals again after a failed send", () => {
  beforeEach(async () => {
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    await approve("u1", "pk1");
  });
  // P1's stored approval stops being valid (e.g. a passkey signer that no longer answers).
  const spoilP1 = () => {
    db.fundSafeSignature.find((x) => x.ownerAddress === P1)!.signature = contractSignature(P1, "0xbad");
  };

  it("reverted: the update is PENDING again, another founder approves and it goes through", async () => {
    chain.revert = true;
    const res = await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(res.deploy).toEqual({ outcome: "failed", code: "tx_reverted" });
    expect(celoRow()!.status).toBe("ACTIVATING");
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    spoilP1();
    chain.revert = false;
    expect((await view("u2")).sign).toMatchObject({ mode: "passkey", passkeyId: "pk2" });
    expect((await approve("u2", "pk2")).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(2);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(activationTx()).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
  });

  it("vanished: the cron releases row and update together, waits, then another founder's approval sends", async () => {
    chain.mineOnSend = false;
    await approveActivationWithServerKey({ fundId: FUND, safeId: "g1", userId: "u4" });
    expect(activationTx()).toMatchObject({ status: "EXECUTING" });
    spoilP1();
    age();
    chain.pool.clear(); // dropped by the node
    expect(await resumeStuckActivations()).toEqual({ checked: 1, activated: 0 });
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_failed" });
    expect(activationTx()).toMatchObject({ status: "PENDING", txHash: null });
    expect(chain.sends).toHaveLength(1); // only S4 is valid now: waiting, nothing sent
    chain.mineOnSend = true;
    expect((await approve("u2", "pk2")).deploy).toEqual({ outcome: "active" });
    expect(chain.sends).toHaveLength(2);
    expect(activationTx()).toMatchObject({ status: "EXECUTED" });
  });
});

// ---------------------------------------------------------------------------
// The signing host (SIGNING_HOST): `/t/<activation tx>` goes through the
// signing core, which hands the activation to activation.ts with the signing
// origin. Same founder key as the panel, same checks, deploys the same way.
describe("approval on the signing host", () => {
  const SIGN = "http://sign.example.test:3000"; // signingOrigin() outside production
  const FUND_ORIGIN = "http://acme.example.test:3000";
  const hostResponse = (passkeyId: string) => ({
    id: `cred-${passkeyId}`, rawId: `cred-${passkeyId}`, type: "public-key",
    response: { clientDataJSON: "abc", authenticatorData: "abc", signature: "abc" },
  });
  let core: typeof import("./signing-core");
  let verify: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    process.env.APP_DOMAIN = "example.test";
    process.env.SIGNING_HOST = "sign.example.test";
    seedChanged();
    await startActivation({ fundId: FUND, safeId: "g1", userId: "u1" });
    core = await import("./signing-core");
    verify = (await import("./passkey-signers")).verifyPasskeySignerAssertion as unknown as ReturnType<typeof vi.fn>;
    verify.mockClear();
  });
  // Set and restored by hand: vi.unstubAllEnvs would also drop the file's APP_CRED_KEY.
  const saved = { APP_DOMAIN: process.env.APP_DOMAIN, SIGNING_HOST: process.env.SIGNING_HOST };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("prepare: the activation as the panel would sign it, the founder's key, the way back to the Celo view", async () => {
    const txId = String(activationTx()!.id);
    const s = await core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: SIGN });
    expect(s).toMatchObject({
      transactionId: txId,
      kind: "MATCH_OWNERS",
      raw: { chainId: 42220, nonce: 0 },
      key: { credentialId: "cred-pk1", address: P1, rpId: "example.test" }, // an old key (no rpId): the apex
      fundId: FUND,
      safeId: celoRow()!.id,
      backUrl: "http://acme.example.test:3000/accounts/safes/g1?chain=celo",
    });
    expect((await view("u1")).sign).toMatchObject({ mode: "passkey", passkeyId: "pk1", transactionId: txId });
  });

  it("two founders approve there: stored with the signing origin, deployed at the threshold", async () => {
    const txId = String(activationTx()!.id);
    const first = await core.submitSignature({ userId: "u1", transactionId: txId, response: hostResponse("pk1"), expectedOrigin: SIGN });
    expect(first).toEqual({ executed: false, txHash: null, backUrl: "http://acme.example.test:3000/accounts/safes/g1?chain=celo", next: null, notSent: null });
    expect(verify.mock.calls[0][0]).toMatchObject({ expectedOrigin: SIGN, rpID: "example.test", chainId: 42220 });
    expect(db.fundSafeSignature).toMatchObject([{ ownerAddress: P1, passkeyId: "pk1", userId: "u1" }]);
    // the same founder again: nothing left to sign
    await expect(core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: SIGN })).rejects.toMatchObject({ code: "already_signed" });
    const second = await core.submitSignature({ userId: "u2", transactionId: txId, response: hostResponse("pk2"), expectedOrigin: SIGN });
    expect(second.executed).toBe(true);
    expect(celoRow()!.status).toBe("ACTIVE");
    expect(chain.sends).toHaveLength(1);
  });

  it("the last approval stored but the deployment failed: passed on as not sent, for the panel's Try again", async () => {
    const txId = String(activationTx()!.id);
    await core.submitSignature({ userId: "u1", transactionId: txId, response: hostResponse("pk1"), expectedOrigin: SIGN });
    chain.noGas = true;
    const res = await core.submitSignature({ userId: "u2", transactionId: txId, response: hostResponse("pk2"), expectedOrigin: SIGN });
    chain.noGas = false;
    expect(res).toMatchObject({ executed: false, notSent: { reason: "no_gas", activation: true }, backUrl: expect.stringContaining("?chain=celo") });
    expect(db.fundSafeSignature).toHaveLength(2);
    expect(celoRow()).toMatchObject({ status: "ACTIVATING", errorMessage: "relayer_no_gas" });
  });

  it("refused: a fund origin while the host is on, from the panel's own functions too", async () => {
    await expect(approve("u1", "pk1")).rejects.toMatchObject({ code: "signing_moved" });
    await expect(
      approveActivationWithPasskey({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", response: hostResponse("pk1") as never, expectedOrigin: FUND_ORIGIN }),
    ).rejects.toMatchObject({ code: "signing_moved" });
    await expect(
      prepareActivationSigning({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: FUND_ORIGIN }),
    ).rejects.toMatchObject({ code: "signing_moved" });
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(verify).not.toHaveBeenCalled();
  });

  it("refused: a key whose rpID the signing host cannot use", async () => {
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.rpId = "other.example.test";
    const txId = String(activationTx()!.id);
    await expect(core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: SIGN })).rejects.toMatchObject({ code: "signing_key_elsewhere" });
    await expect(
      core.submitSignature({ userId: "u1", transactionId: txId, response: hostResponse("pk1"), expectedOrigin: SIGN }),
    ).rejects.toMatchObject({ code: "signing_key_elsewhere" });
    expect(db.fundSafeSignature).toHaveLength(0);
    // a key registered on the signing host itself is fine
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.rpId = "sign.example.test";
    expect((await core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: SIGN })).key.rpId).toBe("sign.example.test");
  });

  it("refused: not staff of the fund (same answer as a missing transaction), or no founder passkey", async () => {
    const txId = String(activationTx()!.id);
    db.fundMember.find((m) => m.userId === "u2")!.role = "VIEWER";
    for (const userId of ["u2", "nobody"]) {
      await expect(core.prepareSigning({ userId, transactionId: txId, expectedOrigin: SIGN })).rejects.toMatchObject({ code: "not_found" });
      await expect(
        core.submitSignature({ userId, transactionId: txId, response: hostResponse("pk2"), expectedOrigin: SIGN }),
      ).rejects.toMatchObject({ code: "not_found" });
    }
    // u3's key (P3) is not a founder; u4 founds with a server key, which cannot sign here
    for (const userId of ["u3", "u4"]) {
      await expect(core.prepareSigning({ userId, transactionId: txId, expectedOrigin: SIGN })).rejects.toMatchObject({ code: "passkey_missing" });
    }
    // another user's credential is not theirs to send
    await expect(
      core.submitSignature({ userId: "u1", transactionId: txId, response: hostResponse("pk2"), expectedOrigin: SIGN }),
    ).rejects.toMatchObject({ code: "invalid_signature" });
    expect(db.fundSafeSignature).toHaveLength(0);
  });

  it("a replaced founder key is still offered and still approves", async () => {
    db.fundPasskeySigner.find((p) => p.id === "pk1")!.replacedAt = new Date();
    const txId = String(activationTx()!.id);
    expect((await view("u1")).sign).toMatchObject({ passkeyId: "pk1", replaced: true });
    expect((await core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: SIGN })).key.credentialId).toBe("cred-pk1");
    await core.submitSignature({ userId: "u1", transactionId: txId, response: hostResponse("pk1"), expectedOrigin: SIGN });
    expect(db.fundSafeSignature).toHaveLength(1);
  });

  it("host off: the activation is not a signing-core transaction (the panel signs it)", async () => {
    delete process.env.SIGNING_HOST;
    const txId = String(activationTx()!.id);
    // load() is reached and refuses the ACTIVATING Safe
    await expect(core.prepareSigning({ userId: "u1", transactionId: txId, expectedOrigin: FUND_ORIGIN })).rejects.toBeTruthy();
    expect(db.fundSafeSignature).toHaveLength(0);
    // and the panel's own approval works as before
    await approveActivationWithPasskey({ fundId: FUND, safeId: "g1", userId: "u1", passkeyId: "pk1", response: hostResponse("pk1") as never, expectedOrigin: FUND_ORIGIN });
    expect(db.fundSafeSignature).toHaveLength(1);
  });
});
