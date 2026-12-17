// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, generateKeyPairSync, sign as ecSign } from "node:crypto";
import { getAddress, toHex, type Hex } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  prisma: {
    fundSafeTransaction: { findUnique: vi.fn() },
    fundMember: { findUnique: vi.fn() },
    fundSafeOwner: { findMany: vi.fn() },
    fundPasskeySigner: { updateMany: vi.fn() },
    fundSafeSignature: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db.prisma }));

const relayer = vi.hoisted(() => ({
  passkeySignerCodeState: vi.fn(async () => "match"),
  deployPasskeySigner: vi.fn(),
  isRelayerConfigured: vi.fn(() => true),
}));
vi.mock("@/services/safe/relayer", () => relayer);
vi.mock("@/services/safe/alerts", () => ({ notifySafe: vi.fn() }));

const proposals = vi.hoisted(() => ({
  signTransactionWithPasskey: vi.fn(async () => ({ executed: false, txHash: null, ownerAddress: "0x" })),
  requireMatchCurrent: vi.fn(async () => {}),
  requireNotLoneOwnerChange: vi.fn(async () => {}),
}));
vi.mock("@/services/safe/proposals", () => proposals);

const paired = vi.hoisted(() => ({ getPairs: vi.fn() }));
vi.mock("@/services/safe/paired", () => paired);

vi.mock("@/services/safe/verify/context", () => ({
  txContextFor: vi.fn(async () => ({ tokens: [], orders: [] })),
}));

// Anything that would mint a step-up proof or touch cookies must stay unused.
const stepUp = vi.hoisted(() => ({ issueRecentAuthProof: vi.fn(), hasRecentAuth: vi.fn(), stepUpRequired: vi.fn() }));
vi.mock("@/services/auth/step-up", () => stepUp);
const nextHeaders = vi.hoisted(() => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/headers", () => nextHeaders);

import { GNOSIS_CHAIN_ID, passkeyVerifiersFor } from "@/services/safe/config";
import { signingChallenge } from "@/services/safe/passkey-signers";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";
import { submitSignature } from "@/services/safe/signing-core";
import { SafeError } from "@/services/safe/types";
import { safeTxHashes } from "@/services/safe/verify/decode";
import type { RawSafeTx } from "@/services/safe/verify/types";

const ORIGIN = "https://acme.lacaisse.eu";
const RP_ID = "lacaisse.eu";
const SAFE = getAddress(`0x${"ab".repeat(20)}`);
const VERIFIERS = passkeyVerifiersFor(GNOSIS_CHAIN_ID);

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = `0x${Buffer.from(jwk.x!, "base64url").toString("hex")}` as Hex;
  const y = `0x${Buffer.from(jwk.y!, "base64url").toString("hex")}` as Hex;
  const address = derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, x: BigInt(x), y: BigInt(y), verifiers: VERIFIERS });
  return { privateKey, x, y, address };
}
type Key = ReturnType<typeof newKey>;

function signerRow(key: Key, over: Record<string, unknown> = {}) {
  return {
    id: "pk1",
    fundId: "fund1",
    userId: "user1",
    address: key.address,
    credentialId: "Y3JlZC0x",
    publicKeyX: key.x,
    publicKeyY: key.y,
    verifiers: toHex(VERIFIERS, { size: 22 }),
    counter: 0,
    backupEligible: true,
    backupState: true,
    transports: "internal,hybrid",
    deployedAt: new Date(),
    replacedAt: null,
    rpId: null,
    createdAt: new Date("2026-12-01"),
    ...over,
  };
}

const NONCE = 7;
const RAW: RawSafeTx = {
  chainId: GNOSIS_CHAIN_ID,
  safeAddress: SAFE,
  to: SAFE,
  value: "0",
  data: "0x",
  operation: 0,
  nonce: NONCE,
};
const HASH = safeTxHashes(RAW).safeTxHash;

function txRow(over: Record<string, unknown> = {}) {
  return {
    id: "tx1",
    kind: "REJECTION",
    status: "PENDING",
    to: SAFE,
    value: "0",
    data: "0x",
    operation: 0,
    nonce: NONCE,
    safeTxHash: HASH,
    summary: { kind: "REJECTION", rejectsNonce: NONCE },
    conversionId: null,
    signatures: [],
    safe: {
      id: "safe1",
      fundId: "fund1",
      chainId: GNOSIS_CHAIN_ID,
      address: SAFE,
      status: "ACTIVE",
      archivedAt: null,
      fund: { domain: "acme.lacaisse.eu" },
    },
    ...over,
  };
}

/** A WebAuthn assertion as a browser would send it (UP + UV set). */
function assertion(key: Key, a: { credentialId?: string; origin?: string; hash?: Hex; rpId?: string } = {}) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: signingChallenge(a.hash ?? HASH),
      origin: a.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );
  const authData = Buffer.concat([
    createHash("sha256").update(a.rpId ?? RP_ID).digest(),
    Buffer.from([0x05]),
    Buffer.from([0, 0, 0, 0]),
  ]);
  const signature = ecSign("sha256", Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]), key.privateKey);
  const id = a.credentialId ?? "Y3JlZC0x";
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    },
    clientExtensionResults: {},
  };
}

let key: Key;
const savedDomain = process.env.APP_DOMAIN;

beforeAll(() => {
  process.env.APP_DOMAIN = "lacaisse.eu";
});
afterAll(() => {
  process.env.APP_DOMAIN = savedDomain;
});

beforeEach(() => {
  vi.clearAllMocks();
  key = newKey();
  db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow());
  db.prisma.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  db.prisma.fundSafeOwner.findMany.mockResolvedValue([{ address: key.address, passkey: signerRow(key) }]);
  db.prisma.fundPasskeySigner.updateMany.mockResolvedValue({ count: 1 });
  relayer.passkeySignerCodeState.mockResolvedValue("match");
});

// Part (b): after one side of a Gnosis + Celo pair is signed on the signing
// host, the other side is offered only when this same person could sign it now.
const SIGN_ORIGIN = "https://sign.lacaisse.eu";
const onSign = { userId: "user1", transactionId: "tx1", expectedOrigin: SIGN_ORIGIN };

function side(over: Record<string, unknown> = {}) {
  return { safeId: "safe2", transactionId: "tx2", chainId: 42220, status: "PENDING", iSigned: false, ...over };
}
function pairRows(other: Record<string, unknown> = {}) {
  db.prisma.fundSafeTransaction.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === "tx1"
      ? txRow({ pairId: "pair1" })
      : where.id === "tx2"
        ? txRow({ id: "tx2", pairId: "pair1", safe: { ...txRow().safe, id: "safe2" }, ...other })
        : null,
  );
}

describe("submitSignature: the other side of a pair (signing host)", () => {
  beforeEach(() => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    paired.getPairs.mockResolvedValue(new Map([["pair1", [side({ transactionId: "tx1", safeId: "safe1", chainId: 100 }), side()]]]));
    pairRows();
  });
  afterEach(() => vi.unstubAllEnvs());

  const sign = () => submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: RP_ID }) });

  it("offers the Celo side, as a signing-host link, to the owner who can sign it", async () => {
    const res = await sign();
    expect(res.next).toEqual({ url: "https://sign.lacaisse.eu/t/tx2", chainId: 42220 });
    expect(paired.getPairs).toHaveBeenCalledWith("fund1", ["pair1"], "user1");
    // The other side went through the same gate: its own owners query, for this user.
    const ownerQueries = db.prisma.fundSafeOwner.findMany.mock.calls.map((c) => c[0].where);
    expect(ownerQueries.at(-1)).toMatchObject({ safeId: "safe2", passkey: { is: { userId: "user1" } } });
  });

  it("is not offered to someone with no passkey owner on the other side", async () => {
    db.prisma.fundSafeOwner.findMany.mockImplementation(async ({ where }: { where: { safeId: string } }) =>
      where.safeId === "safe1" ? [{ address: key.address, passkey: signerRow(key) }] : [],
    );
    const res = await sign();
    expect(res.next).toBeNull();
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
  });

  it("is not offered when the other side is already signed by this person, or not open", async () => {
    for (const other of [side({ iSigned: true }), side({ status: "EXECUTED" }), side({ status: "REJECTED" })]) {
      paired.getPairs.mockResolvedValue(new Map([["pair1", [side({ transactionId: "tx1" }), other]]]));
      expect((await sign()).next).toBeNull();
    }
    // Signed on chain already (a signature row with this owner): load refuses it, no link.
    paired.getPairs.mockResolvedValue(new Map([["pair1", [side({ transactionId: "tx1" }), side()]]]));
    pairRows({ signatures: [{ ownerAddress: key.address }] });
    expect((await sign()).next).toBeNull();
  });

  it("is not offered when the other side's Safe is not active or the member lost the role", async () => {
    pairRows({ safe: { ...txRow().safe, id: "safe2", status: "ACTIVATING" } });
    expect((await sign()).next).toBeNull();
    pairRows();
    db.prisma.fundMember.findUnique.mockResolvedValueOnce({ role: "ADMIN" }).mockResolvedValue({ role: "OPERATOR" });
    expect((await sign()).next).toBeNull();
  });

  it("a single transaction gets no link, and a failing pair lookup never fails the signature", async () => {
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow());
    expect((await sign()).next).toBeNull();
    expect(paired.getPairs).not.toHaveBeenCalled();
    pairRows();
    paired.getPairs.mockRejectedValue(new Error("db down"));
    const res = await sign();
    expect(res.next).toBeNull();
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(2);
  });

  it("host off: a signature on the fund page never looks for the other side", async () => {
    vi.stubEnv("SIGNING_HOST", "");
    const res = await submitSignature({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN, response: assertion(key) });
    expect(res.next).toBeNull();
    expect(paired.getPairs).not.toHaveBeenCalled();
  });
});

// R4-1: the signature is stored, then sending fails (no gas, relayer down).
describe("submitSignature: stored but not sent", () => {
  const sendFails = (code: string) =>
    proposals.signTransactionWithPasskey.mockRejectedValueOnce(new SafeError(code as never, code));

  beforeEach(() => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    paired.getPairs.mockResolvedValue(new Map([["pair1", [side({ transactionId: "tx1", safeId: "safe1", chainId: 100 }), side()]]]));
    pairRows();
  });
  afterEach(() => vi.unstubAllEnvs());
  const sign = () => submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: RP_ID }) });

  it("signing host: answers signed, not sent, with the reason, and still offers the other side", async () => {
    db.prisma.fundSafeSignature.findFirst.mockResolvedValue({ id: "sig1" } as never);
    sendFails("relayer_no_gas");
    expect(await sign()).toMatchObject({
      executed: false,
      txHash: null,
      notSent: { reason: "no_gas", activation: false },
      next: { url: "https://sign.lacaisse.eu/t/tx2", chainId: 42220 },
    });
    expect((db.prisma.fundSafeSignature.findFirst.mock.calls[0] as unknown[])[0]).toMatchObject({ where: { transactionId: "tx1", passkeyId: "pk1" } });
    sendFails("relayer_failed");
    expect((await sign()).notSent).toEqual({ reason: "failed", activation: false });
  });

  it("a refusal before the signature is stored stays an error", async () => {
    db.prisma.fundSafeSignature.findFirst.mockResolvedValue(null);
    sendFails("invalid_signature");
    await expect(sign()).rejects.toMatchObject({ code: "invalid_signature" });
    expect(paired.getPairs).not.toHaveBeenCalled();
    // A failing lookup is not taken as stored either.
    db.prisma.fundSafeSignature.findFirst.mockRejectedValue(new Error("db down"));
    sendFails("relayer_no_gas");
    await expect(sign()).rejects.toMatchObject({ code: "relayer_no_gas" });
  });

  it("the fund host (signing host off) answers as before: the error", async () => {
    vi.stubEnv("SIGNING_HOST", "");
    db.prisma.fundSafeSignature.findFirst.mockResolvedValue({ id: "sig1" } as never);
    sendFails("relayer_no_gas");
    await expect(
      submitSignature({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN, response: assertion(key) }),
    ).rejects.toMatchObject({ code: "relayer_no_gas" });
    expect(db.prisma.fundSafeSignature.findFirst).not.toHaveBeenCalled();
  });
});
