// SPDX-License-Identifier: AGPL-3.0-or-later
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Proposal / signature / execution flow of services/safe/proposals.ts against
// an in-memory Prisma (test-fake-prisma.ts). Chain (relayer), Safe Tx Service
// and signer keys are faked; safe-tx.ts (hashing, packing, calldata) is real.
vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", async () => ({
  prisma: (await import("./test-fake-prisma")).fake.prisma,
}));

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
// Code at an address (external owner checks): none unless a test sets it.
const chainCode = vi.hoisted(() => new Map<string, string>());

const alerts = vi.hoisted(() => ({ notifySafe: vi.fn() }));
vi.mock("@/services/safe/alerts", () => alerts);

// The check's context: the chain-100 built-ins, the fund token (6 decimals
// on chain) and the fund's registered custom tokens (decimals as stored).
const context = vi.hoisted(() => ({ txContextFor: vi.fn() }));
vi.mock("@/services/safe/verify/context", () => context);

const txService = vi.hoisted(() => ({
  isTxServiceEnabled: vi.fn(),
  proposeTransaction: vi.fn(),
  confirmTransaction: vi.fn(),
}));
vi.mock("@/services/safe/tx-service", () => txService);

const signer = vi.hoisted(() => ({
  findFundSigner: vi.fn(),
  signSafeTxWithSigner: vi.fn(),
}));
vi.mock("@/services/safe/signer", () => signer);

const sync = vi.hoisted(() => ({ syncSafe: vi.fn() }));
vi.mock("@/services/safe/sync", () => sync);

const annotate = vi.hoisted(() => ({
  annotateTransaction: vi.fn(),
  ANNOTATION_KINDS: { safeTransfer: "SAFE_TRANSFER" },
  ANNOTATION_TRIGGERS: { safeTransfer: "SAFE_TRANSFER" },
}));
vi.mock("@/services/transaction-annotation/annotate", () => annotate);

import { MULTISEND_CALL_ONLY_BY_CHAIN, passkeyVerifiersFor } from "./config";
import { parseContractSignature } from "./passkey-signature";
import { erc20TransferData, safeTxFromRow, safeTxHash, swapOwnerData } from "./safe-tx";
import { derivePasskeySignerAddress } from "./signer-address";
import { checkAddressSeal } from "./address-seal";
import { fake, resetFake } from "./test-fake-prisma";
import {
  MAX_OPEN_PROPOSALS_PER_PROPOSER,
  MAX_OPEN_PROPOSALS_PER_SAFE,
  MAX_SAFE_CREATIONS_PER_DAY,
  createSafe,
  isOwnerChangeKind,
  lowestFreeNonce,
  proposeOwnerChange,
  proposeRejection,
  proposeTokenTransfer,
  retryExecution,
  retrySafeDeployment,
  signTransaction,
  signTransactionWithPasskey,
  tryExecute,
  withdrawProposal,
  withdrawRightFor,
} from "./proposals";
import { SafeError } from "./types";

const db = fake.db;
const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const TOKEN = getAddress("0x3333333333333333333333333333333333333333");
const RECIPIENT = getAddress("0x9999999999999999999999999999999999999999");
const A = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const B = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const C = getAddress("0xcccccccccccccccccccccccccccccccccccccccc");
const D = getAddress("0xdddddddddddddddddddddddddddddddddddddddd");
const EXEC_HASH = `0x${"e1".repeat(32)}` as const;
const EURE = getAddress("0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430"); // extra-tokens.ts, chain 100
const USDCE = getAddress("0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0"); // a custom display token
const FUND = {
  id: "fund-1",
  tokenChainId: 100,
  tokenAddress: TOKEN,
  tokenDecimals: 6,
  tokenSymbol: "CAISSE",
  showNativeBalance: true,
  showEureBalance: true,
};

// 65-byte signature, distinct per key.
const sigFor = (enc: string) => `0x${enc.slice(-2).repeat(65)}` as `0x${string}`;

let safeId: string;

// A member's signing passkey row (deployed) for the fake.
const PK_X = { a: `0x${"a1".repeat(32)}`, b: `0x${"a2".repeat(32)}`, c: `0x${"a4".repeat(32)}` } as const;
const PK_Y = `0x${"02".repeat(32)}`;
function signerAddressFor(x: string) {
  return derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(PK_Y), verifiers: passkeyVerifiersFor(100) });
}
function keyXFor(address: string): string {
  return Object.values(PK_X).find((x) => signerAddressFor(x) === getAddress(address)) ?? `0x${"01".repeat(32)}`;
}

function passkeyRow(userId: string, address: string, over: Record<string, unknown> = {}) {
  return {
    id: `pk-${userId}`,
    fundId: FUND.id,
    userId,
    address,
    credentialId: `cred-${userId}`,
    publicKeyX: keyXFor(address),
    publicKeyY: PK_Y,
    verifiers: "0x0100c2b78104907f722dabac4c69f826a522b2754de4",
    rpId: null,
    counter: 0,
    backupEligible: true,
    backupState: true,
    transports: "internal",
    deployedAt: new Date(),
    replacedAt: null,
    createdAt: new Date(),
    ...over,
  };
}

function seed(opts: {
  threshold: number;
  owners: { userId: string; address: string; byte: string }[];
  // Owners that sign outside La Caisse (Safe{Wallet}): owner rows only, no signer.
  external?: { address: string; label: string }[];
  // Owners that sign with their passkey (PASSKEY rows + FundPasskeySigner).
  passkeys?: { userId: string; address: string }[];
  chainNonce?: number;
}) {
  for (const p of opts.passkeys ?? []) {
    db.user.push({ id: p.userId, name: `User ${p.userId}`, email: `${p.userId}@x.test` });
    db.fundMember.push({ fundId: FUND.id, userId: p.userId, role: "ADMIN" });
    db.fundPasskeySigner.push(passkeyRow(p.userId, p.address));
  }
  for (const o of opts.owners) {
    db.user.push({ id: o.userId, name: `User ${o.userId}`, email: `${o.userId}@x.test` });
    db.fundMember.push({ fundId: FUND.id, userId: o.userId, role: "ADMIN" });
    db.fundSigner.push({
      id: `signer-${o.userId}`,
      fundId: FUND.id,
      userId: o.userId,
      address: o.address,
      privateKeyEnc: `enc-${o.byte}`,
    });
  }
  safeId = "safe-1";
  db.fundSafe.push({
    id: safeId,
    fundId: FUND.id,
    name: "Treasury",
    chainId: 100,
    saltNonce: "1",
    address: SAFE,
    threshold: opts.threshold,
    status: "ACTIVE",
    archivedAt: null,
    lastSyncedAt: null,
  });
  for (const o of opts.owners) {
    db.fundSafeOwner.push({
      id: `owner-${o.userId}`,
      safeId,
      address: o.address,
      kind: "MEMBER",
      signerId: `signer-${o.userId}`,
      label: null,
      removedAt: null,
    });
  }
  for (const [i, o] of (opts.external ?? []).entries()) {
    db.fundSafeOwner.push({
      id: `owner-ext-${i}`,
      safeId,
      address: o.address,
      kind: "EXTERNAL",
      signerId: null,
      label: o.label,
      removedAt: null,
    });
  }
  for (const p of opts.passkeys ?? []) {
    db.fundSafeOwner.push({
      id: `owner-pk-${p.userId}`,
      safeId,
      address: p.address,
      kind: "PASSKEY",
      signerId: null,
      passkeyId: `pk-${p.userId}`,
      label: null,
      removedAt: null,
    });
  }
  relayer.readSafeState.mockResolvedValue({
    deployed: true,
    owners: [
      ...opts.owners.map((o) => o.address),
      ...(opts.external ?? []).map((o) => o.address),
      ...(opts.passkeys ?? []).map((p) => p.address),
    ],
    threshold: opts.threshold,
    nonce: opts.chainNonce ?? 0,
  });
}

const OWNERS_3 = [
  { userId: "u-a", address: A, byte: "1a" },
  { userId: "u-b", address: B, byte: "1b" },
  { userId: "u-c", address: C, byte: "1c" },
];

function transfer(userId: string, amount = "12.5") {
  return proposeTokenTransfer({
    fund: FUND,
    safeId,
    userId,
    input: { safeId, recipient: RECIPIENT, amount, recipientLabel: "Bakery" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFake();
  relayer.isRelayerConfigured.mockReturnValue(true);
  relayer.execSafeTransaction.mockResolvedValue({ txHash: EXEC_HASH });
  txService.isTxServiceEnabled.mockReturnValue(false);
  signer.signSafeTxWithSigner.mockImplementation(async (s: { privateKeyEnc: string }) => sigFor(s.privateKeyEnc));
  signer.findFundSigner.mockImplementation(
    async (fundId: string, userId: string) =>
      db.fundSigner.find((x) => x.fundId === fundId && x.userId === userId) ?? null,
  );
  relayer.hasContractCode.mockResolvedValue(true);
  relayer.passkeySignerCodeState.mockResolvedValue("match");
  relayer.verifyContractSignature.mockResolvedValue(true);
  relayer.deploySafe.mockImplementation(async (d: { owners: string[]; threshold: number }) => {
    // The deployed Safe reads back exactly what was deployed (seed() overrides).
    relayer.readSafeState.mockResolvedValue({ deployed: true, owners: d.owners, threshold: d.threshold, nonce: 0 });
    return { address: SAFE, txHash: EXEC_HASH };
  });
  sync.syncSafe.mockResolvedValue({ synced: true });
  chainCode.clear();
  relayer.publicClientFor.mockImplementation(() => ({
    getCode: async ({ address }: { address: string }) => chainCode.get(address.toLowerCase()) ?? "0x",
  }));
  relayer.readSafeConfig.mockResolvedValue({});
  relayer.describeSafeConfigDrift.mockReturnValue(null);
  relayer.relayerAddress.mockReturnValue(getAddress("0x7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a"));
  context.txContextFor.mockImplementation(async () => ({
    tokens: [
      { key: "native", address: null, symbol: "xDAI", decimals: 18 },
      { key: "eure", address: EURE, symbol: "EURe", decimals: 18 },
      { key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 6 },
      ...db.fundDisplayToken.map((t) => ({
        key: `custom:${String(t.address).toLowerCase()}`,
        address: getAddress(String(t.address)),
        symbol: String(t.symbol),
        decimals: Number(t.decimals),
      })),
    ],
    orders: [],
  }));
});

// Passkey owners: PA / PB / PC are the members' signer contracts.
// Derived from the key in passkeyRow, as passkey-signers.ts checks.
const PA = signerAddressFor(PK_X.a);
const PB = signerAddressFor(PK_X.b);
const PC = signerAddressFor(PK_X.c);
const DYN = "0xabcdef" as const; // a stand-in for the module's WebAuthn signature bytes

// The signer address a form showed for a member: their active key now.
const keyOf = (userId: string) =>
  db.fundPasskeySigner.find((p) => p.userId === userId && !p.replacedAt)?.address as string | undefined;
const reviewed = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, keyOf(id) ?? ""]));

const external = (address: string, label: string) =>
  ({ address, label, holder: { name: `Holder of ${label}` }, acknowledged: true }) as const;

describe("passkey owners", () => {
  it("createSafe refuses a member without a signing passkey and never creates a server key", async () => {
    db.user.push({ id: "u-a", name: "A", email: "a@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-a", role: "ADMIN" });
    await expect(
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "Reserve", memberUserIds: ["u-a"], memberSignerAddresses: reviewed(["u-a"]), externalOwners: [external(D, "HW"), external(C, "HW2")], threshold: 2 },
      }),
    ).rejects.toMatchObject({ code: "passkey_missing" });
    expect(db.fundSigner).toHaveLength(0);
    expect(db.fundSafe).toHaveLength(0);
    expect(relayer.deploySafe).not.toHaveBeenCalled();
  });

  it("createSafe refuses when a member's active key is not the one reviewed", async () => {
    for (const [userId, address] of [["u-a", PA], ["u-b", PB], ["u-c", PC]] as const) {
      db.user.push({ id: userId, name: userId, email: `${userId}@x.test` });
      db.fundMember.push({ fundId: FUND.id, userId, role: "ADMIN" });
      db.fundPasskeySigner.push(passkeyRow(userId, address));
    }
    const members = ["u-a", "u-b", "u-c"];
    const stale: Record<string, string>[] = [{ ...reviewed(members), "u-c": PA }, { "u-a": PA, "u-b": PB }];
    for (const memberSignerAddresses of stale) {
      await expect(
        createSafe({
          fund: FUND,
          userId: "u-a",
          input: { name: "Reserve", memberUserIds: members, memberSignerAddresses, externalOwners: [], threshold: 2 },
        }),
      ).rejects.toMatchObject({ code: "owner_key_changed" });
    }
    expect(db.fundSafe).toHaveLength(0);
    expect(relayer.deploySafe).not.toHaveBeenCalled();
  });

  it("createSafe lists the members' signer contracts as PASSKEY owners (deployed first)", async () => {
    vi.stubEnv("APP_CRED_KEY", "ef".repeat(32));
    for (const [userId, address] of [["u-a", PA], ["u-b", PB], ["u-c", PC]] as const) {
      db.user.push({ id: userId, name: userId, email: `${userId}@x.test` });
      db.fundMember.push({ fundId: FUND.id, userId, role: "ADMIN" });
      db.fundPasskeySigner.push(passkeyRow(userId, address, userId === "u-c" ? { deployedAt: null } : {}));
    }
    // u-c's signer contract is not on chain yet.
    relayer.passkeySignerCodeState.mockImplementation(async ({ address }: { address: string }) =>
      address === PC ? "absent" : "match",
    );
    relayer.deployPasskeySigner.mockResolvedValue({ address: PC, txHash: EXEC_HASH });
    const { safeId: id } = await createSafe({
      fund: FUND,
      userId: "u-a",
      input: { name: "Reserve", memberUserIds: ["u-a", "u-b", "u-c"], memberSignerAddresses: reviewed(["u-a", "u-b", "u-c"]), externalOwners: [], threshold: 2 },
    });
    const owners = db.fundSafeOwner.filter((o) => o.safeId === id);
    expect(owners.map((o) => [o.kind, o.passkeyId, o.signerId])).toEqual([
      ["PASSKEY", "pk-u-a", null],
      ["PASSKEY", "pk-u-b", null],
      ["PASSKEY", "pk-u-c", null],
    ]);
    // The undeployed proxy was deployed through the relayer before setup.
    expect(relayer.deployPasskeySigner).toHaveBeenCalledTimes(1);
    expect(db.fundPasskeySigner.find((p) => p.id === "pk-u-c")!.deployedAt).toBeTruthy();
    expect(relayer.deploySafe.mock.calls[0][0]).toMatchObject({
      owners: [PA, PB, PC].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1)),
      threshold: 2,
    });
    expect(db.fundSigner).toHaveLength(0);
    // The setup the address is proven from is recorded, in deployment order.
    const row = db.fundSafe.find((x) => x.id === id)!;
    expect(row.setupOwners).toEqual(relayer.deploySafe.mock.calls[0][0].owners);
    expect(row.setupThreshold).toBe(2);
    // ...and sealed by the server (address-seal.ts).
    expect(row.addressSeal).toMatch(/^v1:/);
    expect(checkAddressSeal(row as unknown as Parameters<typeof checkAddressSeal>[0])).toBe("valid");
    vi.unstubAllEnvs();
  });

  it("createSafe enforces the recovery rules", async () => {
    for (const [userId, address] of [["u-a", PA], ["u-b", PB]] as const) {
      db.user.push({ id: userId, name: userId, email: `${userId}@x.test` });
      db.fundMember.push({ fundId: FUND.id, userId, role: "ADMIN" });
      db.fundPasskeySigner.push(passkeyRow(userId, address));
    }
    const input = (threshold: number, externalOwners: ReturnType<typeof external>[] = []) => ({
      fund: FUND,
      userId: "u-a",
      input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners, threshold },
    });
    await expect(createSafe(input(2))).rejects.toMatchObject({ code: "rules_spare_owner" });
    await expect(createSafe(input(1))).rejects.toMatchObject({ code: "rules_one_person" });
    // 2-of-3 with an external spare passes.
    await expect(createSafe(input(2, [external(D, "HW")]))).resolves.toMatchObject({ safeId: expect.any(String) });
    expect(db.fundSafe).toHaveLength(1);
  });

  it("a passkey owner's proposal is stored unsigned, then signed with a contract signature", async () => {
    seed({ threshold: 2, owners: [OWNERS_3[0]], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }] });
    const res = await transfer("u-p");
    expect(res).toMatchObject({ awaitingSignature: true, executed: false, txHash: null });
    expect(db.fundSafeSignature).toHaveLength(0);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(signer.signSafeTxWithSigner).not.toHaveBeenCalled();

    // The browser's ceremony comes back as the module signature bytes.
    const signed = await signTransactionWithPasskey({
      fundId: FUND.id,
      transactionId: res.transactionId,
      userId: "u-p",
      dynamicPart: DYN,
    });
    expect(signed).toMatchObject({ executed: false, ownerAddress: PA });
    expect(relayer.verifyContractSignature).toHaveBeenCalledWith({
      chainId: 100,
      owner: PA,
      hash: res.safeTxHash,
      signature: DYN,
    });
    const row = db.fundSafeSignature[0]!;
    expect(row).toMatchObject({ ownerAddress: PA, source: "PASSKEY", passkeyId: "pk-u-p", userId: "u-p" });
    expect(parseContractSignature(row.signature as `0x${string}`)).toEqual({ owner: PA, dynamicPart: DYN });

    // The legacy member's second signature meets 2-of-3: a mixed set is packed.
    const second = await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-a" });
    expect(second.executed).toBe(true);
    const packed = relayer.execSafeTransaction.mock.calls[0][0].signatures as string;
    // Owner order: PA (0x1111…) < A (0xaaaa…): the contract part comes first.
    expect(packed.slice(2, 66)).toBe(`${"0".repeat(24)}${PA.slice(2).toLowerCase()}`);
    expect(BigInt(`0x${packed.slice(66, 130)}`)).toBe(BigInt(130)); // dynamic part after 2 × 65
    expect(packed.slice(130, 132)).toBe("00");
    expect(packed.slice(132, 262)).toBe(sigFor("enc-1a").slice(2));
    expect(packed.slice(262)).toBe(`${"0".repeat(62)}03${DYN.slice(2)}`);
  });

  it("refuses a passkey signature the owner contract rejects, and crossed paths", async () => {
    seed({ threshold: 2, owners: [OWNERS_3[0]], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }] });
    const res = await transfer("u-a"); // legacy proposer signs server-side
    expect(res.awaitingSignature).toBe(false);
    relayer.verifyContractSignature.mockResolvedValueOnce(false);
    await expect(
      signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-p", dynamicPart: DYN }),
    ).rejects.toMatchObject({ code: "invalid_signature" });
    expect(db.fundSafeSignature).toHaveLength(1);
    // A passkey owner can't use the server-key path, nor a legacy owner the passkey one.
    await expect(signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-p" })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-a", dynamicPart: DYN }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    // Someone with neither is not an owner.
    await expect(
      signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-z", dynamicPart: DYN }),
    ).rejects.toMatchObject({ code: "not_owner" });
  });

  it("refuses a signer change on a Celo companion whose Gnosis Safe is not active (never one chain alone)", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    db.fundSafe.find((s) => s.id === safeId)!.primarySafeId = "gnosis-row";
    await expect(
      proposeOwnerChange({ fund: FUND, safeId, userId: "u-a", input: { safeId, change: { kind: "CHANGE_THRESHOLD", threshold: 1 } } }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("adding a team owner needs their passkey; a server-key → passkey swap is recorded as a migration", async () => {
    seed({ threshold: 2, owners: OWNERS_3, passkeys: [] });
    // u-d has no passkey
    db.user.push({ id: "u-d", name: "D", email: "d@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-d", role: "ADMIN" });
    await expect(
      proposeOwnerChange({ fund: FUND, safeId, userId: "u-a", input: { safeId, change: { kind: "ADD_OWNER", threshold: 2, memberUserId: "u-d", memberSignerAddress: keyOf("u-d") } } }),
    ).rejects.toMatchObject({ code: "passkey_missing" });
    expect(db.fundSigner.find((s) => s.userId === "u-d")).toBeUndefined();

    // u-a registered a passkey: swapping their server key for it is the migration.
    db.fundPasskeySigner.push(passkeyRow("u-a", PA));
    // A form that showed another key (replaced since) is refused.
    await expect(
      proposeOwnerChange({
        fund: FUND,
        safeId,
        userId: "u-b",
        input: { safeId, change: { kind: "SWAP_OWNER", oldOwner: A, memberUserId: "u-a", memberSignerAddress: PB } },
      }),
    ).rejects.toMatchObject({ code: "owner_key_changed" });
    const res = await proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-b",
      input: { safeId, change: { kind: "SWAP_OWNER", oldOwner: A, memberUserId: "u-a", memberSignerAddress: keyOf("u-a") } },
    });
    const tx = db.fundSafeTransaction.find((t) => t.id === res.transactionId)!;
    expect(tx.summary).toMatchObject({ kind: "SWAP_OWNER", oldOwner: A, newOwner: PA, migration: "server_key", newOwnerLabel: "User u-a" });
    // Proposed by the legacy key of u-b; u-a's own server key may co-sign.
    expect(db.fundSafeSignature.map((s) => s.ownerAddress)).toEqual([B]);
  });

  it("a legacy Safe that already breaks the rules can still migrate, add an owner or raise its threshold", async () => {
    // 1-of-1 server key: the worst legacy shape.
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    db.fundPasskeySigner.push(passkeyRow("u-a", PA));
    const change = (c: Record<string, unknown>) =>
      proposeOwnerChange({ fund: FUND, safeId, userId: "u-a", input: { safeId, change: c as never } });
    // Swap the server key for the passkey (the migration itself).
    const swap = await change({ kind: "SWAP_OWNER", oldOwner: A, memberUserId: "u-a", memberSignerAddress: keyOf("u-a") });
    expect(db.fundSafeTransaction.find((t) => t.id === swap.transactionId)!.summary).toMatchObject({ migration: "server_key" });
    // Add an external owner, keeping 1 or going to 2: both closer to the rules.
    await expect(change({ kind: "ADD_OWNER", threshold: 1, address: D, label: "HW" })).resolves.toBeTruthy();
    await expect(change({ kind: "ADD_OWNER", threshold: 2, address: C, label: "HW2" })).resolves.toBeTruthy();

    // 2-of-2 member + external may swap its member key too…
    resetFake();
    relayer.isRelayerConfigured.mockReturnValue(true);
    seed({ threshold: 2, owners: [OWNERS_3[0]], external: [external(D, "HW")] });
    db.fundPasskeySigner.push(passkeyRow("u-a", PA));
    await expect(change({ kind: "SWAP_OWNER", oldOwner: A, memberUserId: "u-a", memberSignerAddress: keyOf("u-a") })).resolves.toBeTruthy();
    // …but not drop to 1-of-2, which lets one person act alone.
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 1 })).rejects.toMatchObject({ code: "rules_one_person" });
  });

  it("a replaced passkey keeps signing while the Safe still lists it; the new one once the swap executed", async () => {
    seed({ threshold: 2, owners: [OWNERS_3[0]], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }] });
    const res = await transfer("u-a");
    // u-p replaced their passkey: the owner row still points at the old one.
    db.fundPasskeySigner.find((p) => p.id === "pk-u-p")!.replacedAt = new Date();
    db.fundPasskeySigner.push(passkeyRow("u-p", PC, { id: "pk-u-p-2", credentialId: "cred-u-p-2" }));
    const old = await signTransactionWithPasskey({
      fundId: FUND.id,
      transactionId: res.transactionId,
      userId: "u-p",
      dynamicPart: DYN,
    });
    expect(old.ownerAddress).toBe(PA);
    expect(db.fundSafeSignature.at(-1)).toMatchObject({ ownerAddress: PA, passkeyId: "pk-u-p", source: "PASSKEY" });
    // …and may propose with it too.
    await expect(transfer("u-p", "1")).resolves.toMatchObject({ awaitingSignature: true });
    // Once the swap put the new signer on the Safe, the new row is the one that signs.
    db.fundSafeSignature.length = 0;
    db.fundSafeTransaction.forEach((t) => (t.status = "PENDING"));
    db.fundSafeOwner.push({ id: "owner-pk-u-p-2", safeId, address: PC, kind: "PASSKEY", signerId: null, passkeyId: "pk-u-p-2", label: null, removedAt: null });
    relayer.readSafeState.mockResolvedValue({ deployed: true, owners: [A, PA, PB, PC], threshold: 2, nonce: 0 });
    const signed = await signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-p", dynamicPart: DYN });
    expect(signed.ownerAddress).toBe(PC);
  });

  it("keeps a Transaction Service failure on the row and clears it once mirrored", async () => {
    seed({ threshold: 2, owners: OWNERS_3, external: [external(D, "HW")] });
    txService.isTxServiceEnabled.mockReturnValue(true);
    txService.proposeTransaction.mockRejectedValueOnce(new SafeError("tx_service", "HTTP 503"));
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction.find((t) => t.id === res.transactionId)!;
    expect(row.status).toBe("PENDING");
    expect(String(row.errorMessage)).toMatch(/^tx_service: /);
    // The next signature confirms on the service: the note goes away.
    txService.confirmTransaction.mockResolvedValueOnce(undefined);
    await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
    expect(row.errorMessage).toBeNull();
  });

  it("owner changes respect the recovery rules", async () => {
    seed({ threshold: 2, owners: [], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }, { userId: "u-r", address: PC }] });
    const change = (c: Record<string, unknown>) =>
      proposeOwnerChange({ fund: FUND, safeId, userId: "u-p", input: { safeId, change: c as never } });
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 3 })).rejects.toMatchObject({ code: "rules_spare_owner" });
    await expect(change({ kind: "CHANGE_THRESHOLD", threshold: 1 })).rejects.toMatchObject({ code: "rules_one_person" });
    await expect(change({ kind: "REMOVE_OWNER", address: PC, threshold: 2 })).rejects.toMatchObject({ code: "rules_spare_owner" });
    // Adding an external owner and keeping 2 is fine (stored unsigned: passkey proposer).
    await expect(change({ kind: "ADD_OWNER", threshold: 2, address: D, label: "HW" })).resolves.toMatchObject({ awaitingSignature: true });
  });
});

describe("proposeTokenTransfer", () => {
  it("executes immediately on a 1-of-1 Safe and records the TokenOperation", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });

    const res = await transfer("u-a");

    expect(res).toMatchObject({ executed: true, txHash: EXEC_HASH });
    expect(relayer.execSafeTransaction).toHaveBeenCalledTimes(1);
    expect(relayer.execSafeTransaction.mock.calls[0][0].signatures).toBe(sigFor("enc-1a"));

    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({
      status: "EXECUTED",
      executedBy: "relayer",
      txHash: EXEC_HASH,
      kind: "TOKEN_TRANSFER",
      to: TOKEN,
      nonce: 0,
    });
    expect(tx.summary).toEqual({
      kind: "TOKEN_TRANSFER",
      amount: "12.5",
      recipient: RECIPIENT,
      recipientLabel: "Bakery",
      token: "fund",
      symbol: "CAISSE",
      contract: TOKEN,
    });
    expect(db.tokenOperation).toHaveLength(1);
    expect(db.tokenOperation[0]).toMatchObject({
      fundId: FUND.id,
      type: "TRANSFER",
      account: RECIPIENT,
      amount: "12.5",
      status: "CONFIRMED",
      txHash: EXEC_HASH,
    });
    expect(tx.tokenOperationId).toBe(db.tokenOperation[0].id);
    expect(annotate.annotateTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ fundId: FUND.id, txHash: EXEC_HASH, trigger: "SAFE_TRANSFER", triggeredByUserId: "u-a" }),
    );
  });

  it("refuses more than 2 decimals on the fund token (TokenOperation is Decimal(12,2))", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    await expect(transfer("u-a", "1.234")).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("records a pre-multi-token summary (no `token`) as a fund-token transfer", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const proposed = await transfer("u-a", "3");
    const row = db.fundSafeTransaction[0];
    // Simulate a row written before the change.
    row.summary = { kind: "TOKEN_TRANSFER", amount: "3", recipient: RECIPIENT, recipientLabel: null };

    await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-b" });

    expect(row.status).toBe("EXECUTED");
    expect(db.tokenOperation).toHaveLength(1);
    expect(db.tokenOperation[0]).toMatchObject({ amount: "3", account: RECIPIENT });
  });

  it("native (xDAI): a plain value transfer to the recipient, annotated but no TokenOperation", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });

    const res = await proposeTokenTransfer({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, recipient: RECIPIENT, amount: "0.123456789", token: "native", note: "gas" },
    });

    expect(res).toMatchObject({ executed: true, txHash: EXEC_HASH });
    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({
      status: "EXECUTED",
      kind: "TOKEN_TRANSFER",
      to: RECIPIENT,
      value: "123456789000000000",
      data: "0x",
      operation: 0,
    });
    const sent = relayer.execSafeTransaction.mock.calls[0][0].tx;
    expect(sent).toMatchObject({ to: RECIPIENT, value: BigInt("123456789000000000"), data: "0x", operation: 0 });
    expect(tx.summary).toEqual({
      kind: "TOKEN_TRANSFER",
      amount: "0.123456789",
      recipient: RECIPIENT,
      recipientLabel: null,
      token: "native",
      symbol: "xDAI",
      contract: null,
    });
    expect(db.tokenOperation).toHaveLength(0);
    expect(tx.tokenOperationId).toBeNull();
    expect(annotate.annotateTransaction).toHaveBeenCalledTimes(1);
    expect(annotate.annotateTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ fundId: FUND.id, txHash: EXEC_HASH, kind: "SAFE_TRANSFER", note: "gas" }),
    );
  });

  it("EURe: an ERC-20 transfer on the EURe contract in 18-decimal units", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });

    await proposeTokenTransfer({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, recipient: RECIPIENT, amount: "0.75", token: "eure" },
    });

    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({ status: "PENDING", to: EURE, value: "0" });
    // transfer(address,uint256): selector + padded recipient + padded amount.
    const units = BigInt("750000000000000000");
    expect(tx.data).toBe(
      `0xa9059cbb${RECIPIENT.slice(2).toLowerCase().padStart(64, "0")}${units.toString(16).padStart(64, "0")}`,
    );
    expect(tx.summary).toMatchObject({ token: "eure", symbol: "EURe", amount: "0.75", contract: EURE });

    await signTransaction({ fundId: FUND.id, transactionId: tx.id as string, userId: "u-b" });
    expect(tx.status).toBe("EXECUTED");
    expect(db.tokenOperation).toHaveLength(0);
    expect(annotate.annotateTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses an extra token the fund has not enabled", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    for (const [token, fund] of [
      ["native", { ...FUND, showNativeBalance: false }],
      ["eure", { ...FUND, showEureBalance: false }],
      ["eure", { ...FUND, tokenChainId: 1 }], // no registry entry for the chain
    ] as const) {
      await expect(
        proposeTokenTransfer({
          fund,
          safeId,
          userId: "u-a",
          input: { safeId, recipient: RECIPIENT, amount: "1", token },
        }),
      ).rejects.toMatchObject({ code: "invalid_state", message: "Token not enabled" });
    }
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("custom token: an ERC-20 transfer on the registered address in its own decimals, no TokenOperation", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    db.fundDisplayToken.push({
      id: "dt-1",
      fundId: FUND.id,
      chainId: 100,
      address: USDCE,
      symbol: "USDC.e",
      name: "Bridged USDC",
      decimals: 6,
    });
    const key = `custom:${USDCE.toLowerCase()}` as const;

    const res = await proposeTokenTransfer({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, recipient: RECIPIENT, amount: "2.345678", token: key },
    });

    expect(res).toMatchObject({ executed: true, txHash: EXEC_HASH });
    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({ status: "EXECUTED", kind: "TOKEN_TRANSFER", to: USDCE, value: "0" });
    const units = BigInt(2_345_678);
    expect(tx.data).toBe(
      `0xa9059cbb${RECIPIENT.slice(2).toLowerCase().padStart(64, "0")}${units.toString(16).padStart(64, "0")}`,
    );
    expect(tx.summary).toEqual({
      kind: "TOKEN_TRANSFER",
      amount: "2.345678",
      recipient: RECIPIENT,
      recipientLabel: null,
      token: key,
      symbol: "USDC.e",
      contract: USDCE,
    });
    expect(db.tokenOperation).toHaveLength(0);
    expect(tx.tokenOperationId).toBeNull();
    expect(annotate.annotateTransaction).toHaveBeenCalledTimes(1);

    // More precision than the token has is refused.
    await expect(
      proposeTokenTransfer({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { safeId, recipient: RECIPIENT, amount: "0.0000001", token: key },
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("refuses a custom token the fund has not registered (incl. another fund's)", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    db.fundDisplayToken.push({
      id: "dt-other",
      fundId: "fund-2",
      chainId: 100,
      address: USDCE,
      symbol: "USDC.e",
      name: "Bridged USDC",
      decimals: 6,
    });
    await expect(
      proposeTokenTransfer({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { safeId, recipient: RECIPIENT, amount: "1", token: `custom:${USDCE.toLowerCase()}` },
      }),
    ).rejects.toMatchObject({ code: "invalid_state", message: "Token not enabled" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("allows up to 18 decimals on an extra token", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    await proposeTokenTransfer({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, recipient: RECIPIENT, amount: "0.000000000000000001", token: "native" },
    });
    expect(db.fundSafeTransaction[0].value).toBe("1");
    await expect(
      proposeTokenTransfer({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { safeId, recipient: RECIPIENT, amount: "0.0000000000000000001", token: "native" },
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("2-of-3: stays PENDING after the proposal, executes on the second signature", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });

    const proposed = await transfer("u-c");
    expect(proposed).toMatchObject({ executed: false, txHash: null });
    expect(db.fundSafeTransaction[0].status).toBe("PENDING");
    expect(db.fundSafeSignature).toHaveLength(1);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();

    const signed = await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-a" });
    expect(signed).toEqual({ executed: true, txHash: EXEC_HASH });
    // Packed in ascending owner order: A before C.
    const packed = relayer.execSafeTransaction.mock.calls[0][0].signatures as string;
    expect(packed).toBe(`${sigFor("enc-1a")}${sigFor("enc-1c").slice(2)}`);
    expect(db.fundSafeTransaction[0].status).toBe("EXECUTED");
    expect(db.fundSafeSignature).toHaveLength(2);
  });

  it("queues the next proposal at the next nonce", async () => {
    seed({ threshold: 2, owners: OWNERS_3, chainNonce: 4 });
    await transfer("u-a", "1");
    await transfer("u-a", "2");
    expect(db.fundSafeTransaction.map((t) => t.nonce)).toEqual([4, 5]);
  });

  it("refuses a non-owner (no signer, or a signer that is not an owner)", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    db.fundSigner.push({ id: "signer-d", fundId: FUND.id, userId: "u-d", address: D, privateKeyEnc: "enc-1d" });

    await expect(transfer("u-d")).rejects.toMatchObject({ code: "not_owner" });
    await expect(transfer("u-nobody")).rejects.toMatchObject({ code: "not_owner" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("does not see another fund's Safe", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    await expect(
      proposeTokenTransfer({
        fund: { ...FUND, id: "fund-2" },
        safeId,
        userId: "u-a",
        input: { safeId, recipient: RECIPIENT, amount: "1" },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("tx-service failures do not fail propose or sign", async () => {
    // An EXTERNAL owner makes the Safe mirror to the tx-service at all.
    seed({ threshold: 2, owners: OWNERS_3, external: [{ address: D, label: "Auditor" }] });
    txService.isTxServiceEnabled.mockReturnValue(true);
    txService.proposeTransaction.mockRejectedValue(new SafeError("tx_service", "down"));
    txService.confirmTransaction.mockRejectedValue(new SafeError("tx_service", "down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const proposed = await transfer("u-a");
    const signed = await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-b" });

    expect(txService.proposeTransaction).toHaveBeenCalledTimes(1);
    expect(txService.confirmTransaction).toHaveBeenCalledTimes(1);
    expect(signed.executed).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not mirror to the tx-service when all owners are MEMBER", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    txService.isTxServiceEnabled.mockReturnValue(true);

    const proposed = await transfer("u-a");
    const signed = await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-b" });

    expect(signed.executed).toBe(true);
    expect(txService.proposeTransaction).not.toHaveBeenCalled();
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
  });

  it("mirrors when an EXTERNAL owner exists", async () => {
    seed({ threshold: 3, owners: OWNERS_3, external: [{ address: D, label: "Auditor" }] });
    txService.isTxServiceEnabled.mockReturnValue(true);
    txService.proposeTransaction.mockResolvedValue(undefined);
    txService.confirmTransaction.mockResolvedValue(undefined);

    const proposed = await transfer("u-a");
    expect(txService.proposeTransaction).toHaveBeenCalledTimes(1);
    expect(txService.proposeTransaction.mock.calls[0][0]).toMatchObject({
      chainId: 100,
      safeAddress: SAFE,
      safeTxHash: proposed.safeTxHash,
      signature: sigFor("enc-1a"),
    });
    expect(txService.proposeTransaction.mock.calls[0][0]).not.toHaveProperty("sender");

    await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-b" });
    expect(txService.confirmTransaction).toHaveBeenCalledTimes(1);
    expect(txService.confirmTransaction.mock.calls[0][0]).toMatchObject({
      chainId: 100,
      safeTxHash: proposed.safeTxHash,
      signature: sigFor("enc-1b"),
    });
  });

  it("does not mirror when the tx-service is off for the chain, even with an EXTERNAL owner", async () => {
    seed({ threshold: 2, owners: OWNERS_3, external: [{ address: D, label: "Auditor" }] });

    const proposed = await transfer("u-a");
    await signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-b" });

    expect(txService.proposeTransaction).not.toHaveBeenCalled();
    expect(txService.confirmTransaction).not.toHaveBeenCalled();
  });

  it("marks FAILED with the error on a revert, keeping signatures (retryable)", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    const revert = Object.assign(new SafeError("tx_reverted", "GS013"), { txHash: EXEC_HASH });
    relayer.execSafeTransaction.mockRejectedValueOnce(revert);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(transfer("u-a")).rejects.toMatchObject({ code: "tx_reverted" });

    const tx = db.fundSafeTransaction[0];
    expect(tx).toMatchObject({ status: "FAILED", errorMessage: "tx_reverted: GS013", txHash: EXEC_HASH });
    expect(db.fundSafeSignature).toHaveLength(1);
    expect(db.tokenOperation).toHaveLength(0);

    // Retry flips it back and executes.
    const retried = await retryExecution({ fundId: FUND.id, transactionId: tx.id as string });
    expect(retried).toEqual({ executed: true, txHash: EXEC_HASH });
    expect(tx.status).toBe("EXECUTED");
    err.mockRestore();
  });
});

describe("tryExecute failure handling", () => {
  it("hands a pre-broadcast relayer failure back to PENDING (nothing reached the chain)", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    relayer.execSafeTransaction.mockRejectedValueOnce(
      new SafeError("relayer_failed", "execTransaction not sent: nonce too low"),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(transfer("u-a")).rejects.toMatchObject({ code: "relayer_failed" });

    const tx = db.fundSafeTransaction[0];
    expect(tx.status).toBe("PENDING");
    expect(db.fundSafeSignature).toHaveLength(1);

    // The next attempt (cron / page sync) executes it without human help.
    relayer.execSafeTransaction.mockResolvedValueOnce({ txHash: EXEC_HASH });
    const res = await tryExecute({ fundId: FUND.id, transactionId: tx.id as string });
    expect(res.executed).toBe(true);
    err.mockRestore();
  });

  it("judges readiness from the chain's threshold, not the cached one", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    // Threshold lowered to 1 in Safe{Wallet}; the DB still says 2.
    relayer.readSafeState.mockResolvedValue({
      deployed: true,
      owners: OWNERS_3.map((o) => o.address),
      threshold: 1,
      nonce: 0,
    });

    const res = await transfer("u-a");

    expect(res.executed).toBe(true);
  });

  it("retryExecution reconciles a FAILED tx that did mine when the nonce moved on", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    const revert = Object.assign(new SafeError("relayer_failed", "no receipt yet"), { txHash: EXEC_HASH });
    relayer.execSafeTransaction.mockRejectedValueOnce(revert);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(transfer("u-a")).rejects.toMatchObject({ code: "relayer_failed" });
    const tx = db.fundSafeTransaction[0];
    expect(tx.status).toBe("FAILED");

    relayer.readSafeState.mockResolvedValue({ deployed: true, owners: [OWNERS_3[0].address], threshold: 1, nonce: 1 });
    relayer.findSafeExecution.mockResolvedValue({ txHash: EXEC_HASH, success: true, blockNumber: BigInt(1) });

    const retried = await retryExecution({ fundId: FUND.id, transactionId: tx.id as string });
    expect(retried).toEqual({ executed: true, txHash: EXEC_HASH });
    expect(tx).toMatchObject({ status: "EXECUTED", executedBy: "relayer" });
    expect(db.tokenOperation).toHaveLength(1);
    err.mockRestore();
  });
});

describe("signTransaction", () => {
  it("refuses a second signature by the same owner", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const proposed = await transfer("u-a");
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: proposed.transactionId, userId: "u-a" }),
    ).rejects.toMatchObject({ code: "already_signed" });
    expect(db.fundSafeSignature).toHaveLength(1);
  });
});

describe("tryExecute", () => {
  it("does not execute when the guarded claim loses the race", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    relayer.isRelayerConfigured.mockReturnValue(false);
    const proposed = await transfer("u-a");
    expect(db.fundSafeTransaction[0].status).toBe("PENDING");

    relayer.isRelayerConfigured.mockReturnValue(true);
    const spy = vi
      .spyOn(fake.prisma.fundSafeTransaction, "updateMany")
      .mockResolvedValueOnce({ count: 0 });
    const res = await tryExecute({ fundId: FUND.id, transactionId: proposed.transactionId });

    expect(res).toEqual({ executed: false, txHash: null, reason: "not_pending" });
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("waits for an earlier nonce", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    relayer.isRelayerConfigured.mockReturnValue(false);
    await transfer("u-a", "1");
    const second = await transfer("u-a", "2");
    relayer.isRelayerConfigured.mockReturnValue(true);

    const res = await tryExecute({ fundId: FUND.id, transactionId: second.transactionId });
    expect(res.reason).toBe("nonce");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });
});

describe("rejections and owner changes", () => {
  it("a rejection reuses the target nonce and supersedes it once executed", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const target = await transfer("u-a");
    const rejection = await proposeRejection({ fund: FUND, safeId, userId: "u-a", transactionId: target.transactionId });

    const row = db.fundSafeTransaction.find((t) => t.id === rejection.transactionId)!;
    expect(row).toMatchObject({ kind: "REJECTION", nonce: 0, to: SAFE, data: "0x", value: "0" });
    expect(row.summary).toEqual({ kind: "REJECTION", rejectsNonce: 0 });

    await signTransaction({ fundId: FUND.id, transactionId: rejection.transactionId, userId: "u-b" });
    expect(row.status).toBe("EXECUTED");
    expect(db.fundSafeTransaction.find((t) => t.id === target.transactionId)!.status).toBe("SUPERSEDED");
  });

  it("an executed owner change refreshes owners through sync", async () => {
    // 2-of-3 team keys (the smallest set the recovery rules allow).
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, change: { kind: "ADD_OWNER", address: D, label: "Auditor", threshold: 2 } },
    });
    expect(res.executed).toBe(false);
    const signed = await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
    expect(signed.executed).toBe(true);
    const row = db.fundSafeTransaction[0];
    expect(row).toMatchObject({ kind: "ADD_OWNER", to: SAFE });
    expect(row.summary).toEqual({
      kind: "ADD_OWNER",
      owner: D,
      ownerLabel: "Auditor",
      threshold: 2,
      previousThreshold: 2,
    });
    expect(sync.syncSafe).toHaveBeenCalledWith({ fundId: FUND.id, safeId, force: true, source: "app" });
  });

  it("owner / threshold summaries carry the on-chain threshold at proposal time", async () => {
    // 2-of-4: three team keys + a hardware wallet, so a removal stays within the rules.
    seed({ threshold: 2, owners: OWNERS_3, external: [external(D, "HW")] });
    const E = getAddress("0x5555555555555555555555555555555555555555");

    const add = await proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, change: { kind: "ADD_OWNER", address: E, label: "Auditor", threshold: 3 } },
    });
    const addRow = db.fundSafeTransaction.find((t) => t.id === add.transactionId)!;
    expect(addRow.summary).toMatchObject({ kind: "ADD_OWNER", threshold: 3, previousThreshold: 2 });

    const remove = await proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, change: { kind: "REMOVE_OWNER", address: C, threshold: 2 } },
    });
    const removeRow = db.fundSafeTransaction.find((t) => t.id === remove.transactionId)!;
    expect(removeRow.summary).toMatchObject({ kind: "REMOVE_OWNER", owner: C, threshold: 2, previousThreshold: 2 });

    const change = await proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, change: { kind: "CHANGE_THRESHOLD", threshold: 3 } },
    });
    const changeRow = db.fundSafeTransaction.find((t) => t.id === change.transactionId)!;
    expect(changeRow.summary).toEqual({ kind: "CHANGE_THRESHOLD", threshold: 3, previousThreshold: 2 });
  });
});

describe("lowestFreeNonce (S9)", () => {
  it("takes the chain nonce when free, else the first gap above it", () => {
    expect(lowestFreeNonce(4, [])).toBe(4);
    expect(lowestFreeNonce(4, [4, 5])).toBe(6);
    expect(lowestFreeNonce(4, [5, 6])).toBe(4);
    expect(lowestFreeNonce(4, [4, 6])).toBe(5);
    expect(lowestFreeNonce(4, [1, 2])).toBe(4); // stale rows below the chain nonce don't count
  });
});

describe("proposal queue (S9)", () => {
  it("reuses a withdrawn slot instead of stacking behind the highest open nonce", async () => {
    seed({ threshold: 2, owners: OWNERS_3, chainNonce: 4 });
    const first = await transfer("u-a", "1");
    const second = await transfer("u-b", "2");
    expect(db.fundSafeTransaction.map((t) => t.nonce)).toEqual([4, 5]);

    await withdrawProposal({
      fundId: FUND.id,
      safeId,
      transactionId: first.transactionId,
      userId: "u-a",
      isFundOwner: false,
    });
    expect(db.fundSafeTransaction.map((t) => t.id)).toEqual([second.transactionId]);
    expect(db.fundSafeSignature.every((s) => s.transactionId === second.transactionId)).toBe(true);

    const third = await transfer("u-c", "3");
    expect(db.fundSafeTransaction.find((t) => t.id === third.transactionId)!.nonce).toBe(4);
  });

  it("withdraw: the proposer always; a Safe owner or a fund OWNER only while nobody else signed; only open rows", async () => {
    seed({ threshold: 3, owners: OWNERS_3 });
    // u-z is an admin of the fund but no owner of the Safe.
    db.user.push({ id: "u-z", name: "Z", email: "z@x.test" });
    db.fundMember.push({ fundId: FUND.id, userId: "u-z", role: "ADMIN" });
    const w = (transactionId: string, userId: string, isFundOwner: boolean) =>
      withdrawProposal({ fundId: FUND.id, safeId, transactionId, userId, isFundOwner });
    const right = (transactionId: string, userId: string, isFundOwner: boolean) =>
      withdrawRightFor({ fundId: FUND.id, safeId, transactionId, userId, isFundOwner });

    const first = await transfer("u-a");
    await expect(w(first.transactionId, "u-z", false)).rejects.toMatchObject({ code: "not_owner" });
    // Only the proposer's own signature so far: a fund OWNER or a Safe owner may.
    await expect(right(first.transactionId, "u-z", true)).resolves.toBe("fund_owner");
    await expect(right(first.transactionId, "u-c", false)).resolves.toBe("safe_owner");
    await expect(w(first.transactionId, "u-z", true)).resolves.toEqual({ mirrored: false });

    // Once another owner signed, neither a fund OWNER nor a Safe owner may;
    // the proposer still may (others use a rejection).
    const second = await transfer("u-a", "2");
    await signTransaction({ fundId: FUND.id, transactionId: second.transactionId, userId: "u-b" });
    await expect(w(second.transactionId, "u-z", true)).rejects.toMatchObject({ code: "withdraw_signed" });
    await expect(w(second.transactionId, "u-c", false)).rejects.toMatchObject({ code: "withdraw_signed" });
    await expect(w(second.transactionId, "u-b", true)).rejects.toMatchObject({ code: "withdraw_signed" });
    await expect(right(second.transactionId, "u-a", false)).resolves.toBe("proposer");
    await expect(w(second.transactionId, "u-a", false)).resolves.toEqual({ mirrored: false });

    const gone = await transfer("u-a", "3");
    db.fundSafeTransaction.find((t) => t.id === gone.transactionId)!.status = "EXECUTED";
    await expect(w(gone.transactionId, "u-a", false)).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("withdraw: locks the row before it reads the signatures, inside one transaction", async () => {
    seed({ threshold: 3, owners: OWNERS_3 });
    const res = await transfer("u-a");
    db.rawQuery.length = 0;
    const order: string[] = [];
    const tr = vi.spyOn(fake.prisma, "$transaction");
    const q = vi.spyOn(fake.prisma, "$queryRaw").mockImplementation(async (s: TemplateStringsArray, ...v: unknown[]) => {
      order.push("lock");
      db.rawQuery.push({ sql: s.join("?"), values: v });
      return [];
    });
    const read = fake.prisma.fundSafeTransaction.findFirst;
    const r = vi.spyOn(fake.prisma.fundSafeTransaction, "findFirst").mockImplementation(async (args) => {
      order.push("read");
      return read(args);
    });
    await withdrawProposal({ fundId: FUND.id, safeId, transactionId: res.transactionId, userId: "u-c", isFundOwner: false });
    expect(tr).toHaveBeenCalledTimes(1);
    // lc3: one read before the transaction opens finds whether it is a side
    // of a pair; the rule is applied only to what is read after the lock.
    expect(order).toEqual(["read", "lock", "read"]);
    expect(db.rawQuery).toEqual([
      { sql: 'SELECT id FROM "FundSafeTransaction" WHERE id = ? FOR UPDATE', values: [res.transactionId] },
    ]);
    [tr, q, r].forEach((s) => s.mockRestore());
  });

  it("withdraw: a signature arriving between the check and the delete wins", async () => {
    seed({ threshold: 3, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const del = fake.prisma.fundSafeTransaction.deleteMany;
    const spy = vi.spyOn(fake.prisma.fundSafeTransaction, "deleteMany").mockImplementationOnce(async (args) => {
      // u-b signs right after the rule was checked.
      db.fundSafeSignature.push({
        id: "sig-late", transactionId: res.transactionId, ownerAddress: B, signature: sigFor("1b"),
        source: "LACAISSE", userId: "u-b",
      });
      return del(args);
    });
    await expect(
      withdrawProposal({ fundId: FUND.id, safeId, transactionId: res.transactionId, userId: "u-c", isFundOwner: false }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.fundSafeTransaction.some((t) => t.id === res.transactionId)).toBe(true);
    spy.mockRestore();
    // The proposer is not held by others' signatures.
    await expect(
      withdrawProposal({ fundId: FUND.id, safeId, transactionId: res.transactionId, userId: "u-a", isFundOwner: false }),
    ).resolves.toEqual({ mirrored: false });
  });

  it("caps open proposals per proposer and per Safe; rejections are exempt", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    for (let i = 0; i < MAX_OPEN_PROPOSALS_PER_PROPOSER; i++) await transfer("u-a", `${i + 1}`);
    await expect(transfer("u-a")).rejects.toMatchObject({ code: "queue_full" });
    // Another proposer still can, up to the Safe-wide cap.
    const target = await transfer("u-b");
    await expect(
      proposeRejection({ fund: FUND, safeId, userId: "u-a", transactionId: target.transactionId }),
    ).resolves.toBeTruthy();

    // Fill the Safe-wide cap with a third proposer's rows (FAILED rows count too).
    const total = () => db.fundSafeTransaction.filter((t) => t.kind !== "REJECTION").length;
    for (let i = total(); i < MAX_OPEN_PROPOSALS_PER_SAFE; i++) {
      db.fundSafeTransaction.push({
        id: `filler-${i}`,
        safeId,
        nonce: 100 + i,
        kind: "TOKEN_TRANSFER",
        status: i % 2 ? "FAILED" : "PENDING",
        proposedById: "u-c",
        safeTxHash: `0x${String(i).padStart(64, "f")}`,
      });
    }
    await expect(transfer("u-b")).rejects.toMatchObject({ code: "queue_full" });
  });
});

describe("execution bookkeeping (S6, S15)", () => {
  it("persists the broadcast hash before the receipt and keeps it on retry", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    const sent = `0x${"5e".repeat(32)}` as const;
    relayer.execSafeTransaction.mockImplementation(
      async (a: { onBroadcast?: (h: string) => Promise<void> }) => {
        await a.onBroadcast?.(sent);
        const row = db.fundSafeTransaction[0]!;
        expect(row.status).toBe("EXECUTING");
        expect(row.txHash).toBe(sent);
        throw Object.assign(new SafeError("relayer_failed", "no receipt yet"), { txHash: sent });
      },
    );
    await expect(transfer("u-a")).rejects.toMatchObject({ code: "relayer_failed" });
    const row = db.fundSafeTransaction[0]!;
    expect(row.status).toBe("FAILED");
    expect(row.txHash).toBe(sent);

    // Retry: the nonce is still open on chain; the old hash is not wiped.
    relayer.execSafeTransaction.mockRejectedValue(new SafeError("relayer_failed", "rpc"));
    await expect(retryExecution({ fundId: FUND.id, transactionId: row.id as string })).rejects.toBeTruthy();
    expect(row.txHash).toBe(sent);
  });

  it("does not execute while the Safe's configuration has drifted", async () => {
    seed({ threshold: 1, owners: [OWNERS_3[0]] });
    db.fundSafe[0]!.configWarning = "module(s) 0x2222222222222222222222222222222222222222";
    const res = await transfer("u-a");
    expect(res.executed).toBe(false);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(db.fundSafeTransaction[0]!.status).toBe("PENDING");
  });
});

describe("operation rule (DelegateCall)", () => {
  // A stored row is trusted only as far as its hash and its operation: a row
  // rewritten into a DelegateCall to anything but MultiSendCallOnly — even
  // with a consistent hash — is neither signed nor executed.
  function tamper(to: string, operation: 0 | 1) {
    const row = db.fundSafeTransaction[0];
    row.to = to;
    row.operation = operation;
    row.safeTxHash = safeTxHash({
      chainId: 100,
      safeAddress: SAFE,
      tx: safeTxFromRow(row as Parameters<typeof safeTxFromRow>[0]),
    });
    return row;
  }

  it("signing refuses a row turned into a DelegateCall to an arbitrary contract", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = tamper(RECIPIENT, 1);
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" }),
    ).rejects.toMatchObject({ code: "operation_refused" });
    expect(row.status).toBe("PENDING");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("execution refuses it too, whatever signatures the row gathered", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = tamper(RECIPIENT, 1);
    db.fundSafeSignature.push({
      id: "sig-tampered",
      transactionId: row.id,
      ownerAddress: B,
      signature: sigFor("1b"),
      source: "LACAISSE",
      signerId: "signer-u-b",
      userId: "u-b",
    });
    await expect(tryExecute({ fundId: FUND.id, transactionId: res.transactionId })).rejects.toMatchObject({
      code: "operation_refused",
    });
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(row.status).toBe("PENDING");
  });

  it("a DelegateCall to MultiSendCallOnly passes the operation rule but not a check against another summary", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    tamper(MULTISEND_CALL_ONLY_BY_CHAIN[100], 1);
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" }),
    ).rejects.toMatchObject({ code: "tx_mismatch" });
    expect(db.fundSafeSignature).toHaveLength(1); // the proposer's only
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Checks against the proposal, signer keys, owners and recipients (plan lc2)
// ---------------------------------------------------------------------------

const E = getAddress("0xe0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0");
const RELAYER = getAddress("0x7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a");
const alertEvents = (event: string) => alerts.notifySafe.mock.calls.filter(([a]) => a.event === event).map(([a]) => a);

// Rewrite a stored row's fields and recompute a consistent hash (the summary stays).
function rewrite(row: Record<string, unknown>, fields: Record<string, unknown>) {
  Object.assign(row, fields);
  row.safeTxHash = safeTxHash({
    chainId: 100,
    safeAddress: SAFE,
    tx: safeTxFromRow(row as Parameters<typeof safeTxFromRow>[0]),
  });
  return row;
}

// The chain's nonce follows the relayer's executions.
function liveChain(owners: string[], threshold: number) {
  let nonce = 0;
  relayer.readSafeState.mockImplementation(async () => ({ deployed: true, owners, threshold, nonce }));
  relayer.execSafeTransaction.mockImplementation(async () => {
    nonce++;
    return { txHash: EXEC_HASH };
  });
}

function addMemberPasskey(userId: string, address: string, over: Record<string, unknown> = {}) {
  db.user.push({ id: userId, name: userId, email: `${userId}@x.test` });
  db.fundMember.push({ fundId: FUND.id, userId, role: "ADMIN" });
  db.fundPasskeySigner.push(passkeyRow(userId, address, over));
}

describe("a row that does not match its proposal (H1)", () => {
  it("rewritten to swapOwner with a matching hash and the old summary: no signature, no execution, a visible reason", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    liveChain([A, B, C], 2);
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction.find((t) => t.id === res.transactionId)!;
    rewrite(row, { to: SAFE, value: "0", data: swapOwnerData([A, B, C], A, E), operation: 0 });

    await expect(
      signTransaction({ fundId: FUND.id, transactionId: row.id as string, userId: "u-b" }),
    ).rejects.toMatchObject({ code: "tx_mismatch" });
    expect(db.fundSafeSignature.filter((x) => x.transactionId === row.id)).toHaveLength(1); // the proposer's only
    expect(signer.signSafeTxWithSigner).toHaveBeenCalledTimes(1);

    // Even with a full set of signatures, it is never sent.
    db.fundSafeSignature.push({ id: "sig-forged", transactionId: row.id, ownerAddress: B, signature: sigFor("1b"), source: "LACAISSE" });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: row.id as string });
    expect(exec).toMatchObject({ executed: false, reason: "mismatch" });
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(row.status).toBe("PENDING");
    expect(row.errorMessage).toMatch(/^tx_mismatch: /);
    expect(alertEvents("executed")).toHaveLength(0);
  });

  it("a passkey owner cannot sign it either", async () => {
    seed({ threshold: 2, owners: [OWNERS_3[0]], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }] });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    rewrite(row, { to: SAFE, data: swapOwnerData([A, PA, PB], A, E) });
    await expect(
      signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-p", dynamicPart: DYN }),
    ).rejects.toMatchObject({ code: "tx_mismatch" });
    expect(relayer.verifyContractSignature).not.toHaveBeenCalled();
    expect(db.fundSafeSignature).toHaveLength(1);
  });

  it("does not brick the Safe: it can be rejected, the queue behind it continues, or it can be withdrawn", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    liveChain([A, B, C], 2);
    const blocked = await transfer("u-a");
    const row = db.fundSafeTransaction.find((t) => t.id === blocked.transactionId)!;
    rewrite(row, { data: erc20TransferData(E, BigInt(12_500_000)) }); // another recipient
    const behind = await transfer("u-b", "3");
    expect(db.fundSafeTransaction.find((t) => t.id === behind.transactionId)!.nonce).toBe(1);

    const rejection = await proposeRejection({ fund: FUND, safeId, userId: "u-a", transactionId: blocked.transactionId });
    expect(db.fundSafeTransaction.find((t) => t.id === rejection.transactionId)!.nonce).toBe(0);
    const signed = await signTransaction({ fundId: FUND.id, transactionId: rejection.transactionId, userId: "u-c" });
    expect(signed.executed).toBe(true);
    expect(row.status).toBe("SUPERSEDED");
    // The transfer at nonce 1 now runs on its second signature.
    const next = await signTransaction({ fundId: FUND.id, transactionId: behind.transactionId, userId: "u-c" });
    expect(next.executed).toBe(true);
    expect(relayer.execSafeTransaction).toHaveBeenCalledTimes(2);
    expect(relayer.execSafeTransaction.mock.calls[1][0].tx.to).toBe(TOKEN);

    // Withdrawing a blocked row works too.
    const other = await transfer("u-a", "4");
    rewrite(db.fundSafeTransaction.find((t) => t.id === other.transactionId)!, { data: erc20TransferData(E, BigInt(1)) });
    await expect(
      withdrawProposal({ fundId: FUND.id, safeId, transactionId: other.transactionId, userId: "u-a", isFundOwner: false }),
    ).resolves.toBeTruthy();
    expect(db.fundSafeTransaction.some((t) => t.id === other.transactionId)).toBe(false);
  });

  it("is checked again after the EXECUTING claim, on the fields then sent", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    db.fundSafeSignature.push({ id: "sig-b", transactionId: row.id, ownerAddress: B, signature: sigFor("1b"), source: "LACAISSE" });
    // The row changes between the readiness read and the send.
    relayer.readSafeState.mockImplementation(async () => {
      rewrite(row, { data: erc20TransferData(E, BigInt(12_500_000)) });
      return { deployed: true, owners: [A, B, C], threshold: 2, nonce: 0 };
    });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: res.transactionId });
    expect(exec.reason).toBe("mismatch");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(row.status).toBe("PENDING");
  });

  it("refuses to create a proposal whose fields do not decode to its summary", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    // On chain the fund token has 18 decimals, not the 6 the fund row caches.
    context.txContextFor.mockResolvedValue({ tokens: [{ key: "fund", address: TOKEN, symbol: "CAISSE", decimals: 18 }], orders: [] });
    await expect(transfer("u-a")).rejects.toMatchObject({ code: "tx_mismatch" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    expect(signer.signSafeTxWithSigner).not.toHaveBeenCalled();
    expect(alertEvents("proposed")).toHaveLength(0);
  });

  it("never executes when the check cannot run (RPC down): stays PENDING, no key in the stored text", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    context.txContextFor.mockRejectedValue(
      new SafeError("relayer_failed", "Decimals read failed: https://gnosis-mainnet.g.alchemy.com/v2/SECRETKEY123 timed out"),
    );
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" }),
    ).rejects.toMatchObject({ code: "relayer_failed" });
    expect(db.fundSafeSignature).toHaveLength(1);
    db.fundSafeSignature.push({ id: "sig-b", transactionId: row.id, ownerAddress: B, signature: sigFor("1b"), source: "LACAISSE" });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: res.transactionId });
    expect(exec.reason).toBe("unavailable");
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(row.status).toBe("PENDING");
    expect(row.errorMessage).toMatch(/^check_unavailable: /);
    expect(row.errorMessage).not.toContain("SECRETKEY123");
  });

  it("a token unreadable now (RPC) blocks its transfer as temporary, never as a stored mismatch", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    // The fund token's decimals cannot be read now: it is left out of tokens.
    context.txContextFor.mockResolvedValue({ tokens: [], orders: [], unreadable: [{ key: "fund", address: TOKEN }] });
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" }),
    ).rejects.toMatchObject({ code: "relayer_failed" });
    db.fundSafeSignature.push({ id: "sig-b", transactionId: row.id, ownerAddress: B, signature: sigFor("1b"), source: "LACAISSE" });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: res.transactionId });
    expect(exec.reason).toBe("unavailable");
    expect(row.status).toBe("PENDING");
    expect(row.errorMessage).toMatch(/^check_unavailable: /);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("a passing check before signing clears a mismatch recorded earlier", async () => {
    seed({ threshold: 3, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    row.errorMessage = "tx_mismatch: token";
    await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
    expect(row.errorMessage).toBeNull();
    expect(row.status).toBe("PENDING");
  });

  it("refuses proposing, signing and executing on a Safe whose address differs from its setup", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    const row = db.fundSafeTransaction[0];
    db.fundSafeSignature.push({ id: "sig-b", transactionId: row.id, ownerAddress: B, signature: sigFor("1b"), source: "LACAISSE" });
    // A recorded setup that gives another address than the stored one.
    Object.assign(db.fundSafe[0], { setupOwners: [A, B, C], setupThreshold: 2 });
    await expect(transfer("u-a", "2")).rejects.toMatchObject({ code: "address_mismatch" });
    await expect(
      signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-c" }),
    ).rejects.toMatchObject({ code: "address_mismatch" });
    const exec = await tryExecute({ fundId: FUND.id, transactionId: res.transactionId });
    expect(exec.executed).toBe(false);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
  });

  it("reads the Safe's wiring live before sending and stops on drift", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    relayer.describeSafeConfigDrift.mockReturnValue("guard set");
    const exec = await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
    expect(exec.executed).toBe(false);
    expect(relayer.execSafeTransaction).not.toHaveBeenCalled();
    expect(db.fundSafe[0].configWarning).toBe("guard set");
    expect(db.fundSafeTransaction[0].status).toBe("PENDING");
    expect(alertEvents("config_drift")).toEqual([expect.objectContaining({ warning: "guard set" })]);
  });
});

describe("signer keys (H2)", () => {
  const FOREIGN = { publicKeyX: PK_X.b }; // a key whose derived address is PB, on a row that says PA

  it("createSafe refuses a member whose key row names a foreign address: nothing created or deployed", async () => {
    addMemberPasskey("u-a", PA, FOREIGN);
    addMemberPasskey("u-c", PC);
    await expect(
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "R", memberUserIds: ["u-a", "u-c"], memberSignerAddresses: reviewed(["u-a", "u-c"]), externalOwners: [external(D, "HW")], threshold: 2 },
      }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
    expect(db.fundSafe).toHaveLength(0);
    expect(relayer.deploySafe).not.toHaveBeenCalled();
    expect(relayer.deployPasskeySigner).not.toHaveBeenCalled();
  });

  it("an owner change refuses it: no proposal", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    addMemberPasskey("u-d", PA, FOREIGN);
    await expect(
      proposeOwnerChange({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { safeId, change: { kind: "ADD_OWNER", memberUserId: "u-d", memberSignerAddress: keyOf("u-d"), threshold: 2 } },
      }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
    expect(db.fundSafeTransaction).toHaveLength(0);
  });

  it("signing refuses a listed key whose row does not match its address", async () => {
    seed({ threshold: 2, owners: [OWNERS_3[0]], passkeys: [{ userId: "u-p", address: PA }, { userId: "u-q", address: PB }] });
    const res = await transfer("u-a");
    db.fundPasskeySigner.find((p) => p.id === "pk-u-p")!.publicKeyX = PK_X.c;
    await expect(
      signTransactionWithPasskey({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-p", dynamicPart: DYN }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
    expect(db.fundSafeSignature).toHaveLength(1);
  });

  async function failedSafe() {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    relayer.deploySafe.mockRejectedValueOnce(new SafeError("relayer_failed", "boom"));
    await expect(
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners: [external(D, "HW")], threshold: 2 },
      }),
    ).rejects.toMatchObject({ code: "relayer_failed" });
    const safe = db.fundSafe[0];
    expect(safe.status).toBe("FAILED");
    return safe;
  }

  it("a retry refuses a key row that no longer matches: no deployment, still FAILED", async () => {
    const safe = await failedSafe();
    db.fundPasskeySigner.find((p) => p.id === "pk-u-b")!.publicKeyX = PK_X.c;
    await expect(retrySafeDeployment({ fundId: FUND.id, safeId: safe.id as string })).rejects.toMatchObject({
      code: "signer_mismatch",
    });
    expect(relayer.deploySafe).toHaveBeenCalledTimes(1);
    expect(safe.status).toBe("FAILED");
  });

  it("a retry refuses when an owner's key was replaced since setup: create a new Safe", async () => {
    const safe = await failedSafe();
    db.fundPasskeySigner.find((p) => p.id === "pk-u-b")!.replacedAt = new Date();
    db.fundPasskeySigner.push(passkeyRow("u-b", PC, { id: "pk-u-b-2" }));
    await expect(retrySafeDeployment({ fundId: FUND.id, safeId: safe.id as string })).rejects.toMatchObject({
      code: "passkey_replaced",
    });
    expect(relayer.deploySafe).toHaveBeenCalledTimes(1);
  });

  it("a retry with unchanged keys deploys the stored owners and activates once they read back", async () => {
    const safe = await failedSafe();
    await expect(
      retrySafeDeployment({ fundId: FUND.id, safeId: safe.id as string, userId: "u-z" }),
    ).rejects.toMatchObject({ code: "not_owner" });
    await retrySafeDeployment({ fundId: FUND.id, safeId: safe.id as string, userId: "u-b" });
    expect(safe.status).toBe("ACTIVE");
    expect(relayer.deploySafe.mock.calls[1][0].owners).toEqual(relayer.deploySafe.mock.calls[0][0].owners);
    expect(alertEvents("safe_created")).toHaveLength(1);
  });
});

describe("deployment read-back", () => {
  it("activates only when the chain has the chosen owners and threshold", async () => {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    relayer.deploySafe.mockImplementation(async (d: { owners: string[] }) => {
      relayer.readSafeState.mockResolvedValue({ deployed: true, owners: d.owners, threshold: 1, nonce: 0 });
      return { address: SAFE, txHash: EXEC_HASH };
    });
    await expect(
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners: [external(D, "HW")], threshold: 2 },
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.fundSafe[0].status).toBe("FAILED");
    expect(db.fundSafe[0].errorMessage).toContain("threshold 1 instead of 2");
    expect(alertEvents("safe_created")).toHaveLength(0);
  });

  it("limits Safe creations per fund per day", async () => {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    for (let i = 0; i < MAX_SAFE_CREATIONS_PER_DAY; i++) {
      db.fundSafe.push({ id: `old-${i}`, fundId: FUND.id, address: `pending:${i}`, status: "FAILED", createdAt: new Date() });
    }
    await expect(
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners: [external(D, "HW")], threshold: 2 },
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(relayer.deploySafe).not.toHaveBeenCalled();
  });

  it("does not count accounts activated on Celo towards that limit", async () => {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    for (let i = 0; i < MAX_SAFE_CREATIONS_PER_DAY; i++) {
      db.fundSafe.push({ id: `celo-${i}`, fundId: FUND.id, chainId: 42220, primarySafeId: `g-${i}`, address: `0x${i}`, status: "ACTIVE", createdAt: new Date() });
    }
    const refused = await createSafe({
      fund: FUND,
      userId: "u-a",
      input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners: [external(D, "HW")], threshold: 2 },
    }).then(() => null, (e: { code?: string }) => e.code);
    expect(refused).not.toBe("rate_limited");
    expect(relayer.deploySafe).toHaveBeenCalled();
  });
});

describe("owners and recipients that are refused", () => {
  const addExternal = (address: string) =>
    proposeOwnerChange({
      fund: FUND,
      safeId,
      userId: "u-a",
      input: { safeId, change: { kind: "ADD_OWNER", address, label: "W", threshold: 2 } },
    });

  it("refuses zero, the Safe, the relayer, a La Caisse Safe and contracts; allows EIP-7702 accounts", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    db.fundSafe.push({ id: "safe-other", fundId: "fund-2", address: E, status: "ACTIVE", chainId: 100 });
    for (const address of ["0x0000000000000000000000000000000000000000", SAFE, RELAYER, E]) {
      await expect(addExternal(getAddress(address))).rejects.toMatchObject({ code: "owner_refused" });
    }
    chainCode.set(D.toLowerCase(), "0x608060405234801561001057600080fd5b50");
    await expect(addExternal(D)).rejects.toMatchObject({ code: "owner_refused" });
    expect(db.fundSafeTransaction).toHaveLength(0);
    // A delegated EOA (EIP-7702) is a wallet.
    chainCode.set(D.toLowerCase(), `0xef0100${"ab".repeat(20)}`);
    await expect(addExternal(D)).resolves.toMatchObject({ transactionId: expect.any(String) });
  });

  it("does not re-judge existing owners (a contract owner already on the Safe stays usable)", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    chainCode.set(C.toLowerCase(), "0x6080");
    await expect(
      proposeOwnerChange({
        fund: FUND,
        safeId,
        userId: "u-a",
        input: { safeId, change: { kind: "REMOVE_OWNER", address: C, threshold: 1 } },
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^rules_/) });
    await expect(transfer("u-a")).resolves.toBeTruthy();
  });

  it("createSafe refuses a contract or the relayer as external owner", async () => {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    const create = (address: string) =>
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: { name: "R", memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]), externalOwners: [external(address, "HW")], threshold: 2 },
      });
    await expect(create(RELAYER)).rejects.toMatchObject({ code: "owner_refused" });
    chainCode.set(D.toLowerCase(), "0x6080");
    await expect(create(D)).rejects.toMatchObject({ code: "owner_refused" });
    expect(db.fundSafe).toHaveLength(0);
  });

  it("refuses the zero address, the Safe and the token as transfer recipient", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    for (const recipient of ["0x0000000000000000000000000000000000000000", SAFE, TOKEN]) {
      await expect(
        proposeTokenTransfer({ fund: FUND, safeId, userId: "u-a", input: { safeId, recipient, amount: "1" } }),
      ).rejects.toMatchObject({ code: "recipient_refused" });
    }
    expect(db.fundSafeTransaction).toHaveLength(0);
  });
});

describe("holders of external wallets", () => {
  it("are stored, and a wallet held by a team owner counts as that person", async () => {
    addMemberPasskey("u-a", PA);
    addMemberPasskey("u-b", PB);
    const create = (holder: { userId: string } | { name: string }) =>
      createSafe({
        fund: FUND,
        userId: "u-a",
        input: {
          name: "R",
          memberUserIds: ["u-a", "u-b"], memberSignerAddresses: reviewed(["u-a", "u-b"]),
          externalOwners: [{ address: D, label: "HW", holder, acknowledged: true }],
          threshold: 2,
        },
      });
    // u-a's passkey plus a hardware wallet u-a holds: u-a alone meets 2 of 3.
    await expect(create({ userId: "u-a" })).rejects.toMatchObject({ code: "rules_one_person" });
    await expect(create({ userId: "u-nobody" })).rejects.toMatchObject({ code: "invalid_state" });
    await create({ name: "Notary Dupont" });
    expect(db.fundSafeOwner.find((o) => o.address === D)).toMatchObject({ holderName: "Notary Dupont", holderUserId: null });
  });
});

describe("FAILED rows and retries", () => {
  it("a FAILED row with signatures keeps its nonce; only an owner may retry it", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    db.fundSafeTransaction[0].status = "FAILED";
    const next = await transfer("u-b", "2");
    expect(db.fundSafeTransaction.find((t) => t.id === next.transactionId)!.nonce).toBe(1);
    await expect(
      retryExecution({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-z" }),
    ).rejects.toMatchObject({ code: "not_owner" });
    // It can be rejected.
    await expect(
      proposeRejection({ fund: FUND, safeId, userId: "u-c", transactionId: res.transactionId }),
    ).resolves.toMatchObject({ transactionId: expect.any(String) });
  });
});

describe("alerts", () => {
  it("one per event, after the write: proposed, signed, executed", async () => {
    seed({ threshold: 2, owners: OWNERS_3 });
    const res = await transfer("u-a");
    expect(alertEvents("proposed")).toEqual([expect.objectContaining({ transactionId: res.transactionId })]);
    await signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-b" });
    expect(alertEvents("signed")).toEqual([expect.objectContaining({ transactionId: res.transactionId, actorUserId: "u-b" })]);
    expect(alertEvents("executed")).toEqual([expect.objectContaining({ transactionId: res.transactionId })]);
    await expect(signTransaction({ fundId: FUND.id, transactionId: res.transactionId, userId: "u-c" })).rejects.toBeTruthy();
    expect(alertEvents("signed")).toHaveLength(1);
    expect(alertEvents("executed")).toHaveLength(1);
  });
});

describe("retrySafeDeployment", () => {
  const failed = (over: Record<string, unknown>) => ({
    fundId: FUND.id,
    name: "R",
    chainId: 100,
    saltNonce: "7",
    address: SAFE,
    threshold: 1,
    status: "FAILED",
    archivedAt: null,
    ...over,
  });

  it("redeploys a failed Gnosis Safe", async () => {
    db.fundSafe.push(failed({ id: "g", primarySafeId: null }));
    db.fundSafeOwner.push({ id: "o", safeId: "g", address: A, kind: "EXTERNAL", removedAt: null });
    await retrySafeDeployment({ fundId: FUND.id, safeId: "g" });
    expect(relayer.deploySafe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["failed", { status: "FAILED" }],
    ["stale deploying", { status: "DEPLOYING", updatedAt: new Date(0) }],
  ])("never claims a %s Celo row (today's owners give another address)", async (_, over) => {
    db.fundSafe.push(failed({ id: "c", chainId: 42220, primarySafeId: "g", ...over }));
    await expect(retrySafeDeployment({ fundId: FUND.id, safeId: "c" })).rejects.toMatchObject({
      code: "invalid_state",
    });
    expect(relayer.deploySafe).not.toHaveBeenCalled();
    expect(db.fundSafe[0]!.status).toBe(over.status);
  });
});

describe("isOwnerChangeKind", () => {
  it("counts a match of the Celo signers as an owner change", () => {
    expect(isOwnerChangeKind("MATCH_OWNERS")).toBe(true);
    expect(isOwnerChangeKind("TOKEN_TRANSFER")).toBe(false);
  });
});
