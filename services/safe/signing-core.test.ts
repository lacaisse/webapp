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
import { prepareSigning, submitSignature } from "@/services/safe/signing-core";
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

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return "accepted";
}

describe("prepareSigning", () => {
  it("returns the raw fields, the context and the key the Safe lists", async () => {
    const s = await prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN });
    expect(s.raw).toEqual(RAW);
    expect(s.summary).toEqual({ kind: "REJECTION", rejectsNonce: NONCE });
    expect(s.safeTxHash).toBe(HASH);
    expect(s.kind).toBe("REJECTION");
    expect(s.fundDomain).toBe("acme.lacaisse.eu");
    expect(s.key).toEqual({
      credentialId: "Y3JlZC0x",
      transports: ["internal", "hybrid"],
      address: key.address,
      rpId: RP_ID,
    });
    expect(db.prisma.fundSafeOwner.findMany.mock.calls[0][0].where).toMatchObject({
      safeId: "safe1",
      safe: { fundId: "fund1" },
      passkey: { is: { fundId: "fund1", userId: "user1" } },
    });
  });

  it("refuses a stale match or a lone signer change up front: no key handle, so no challenge", async () => {
    const { SafeError } = await import("@/services/safe/types");
    proposals.requireMatchCurrent.mockRejectedValueOnce(new SafeError("match_stale", "Gnosis's signers changed since"));
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("match_stale");
    proposals.requireNotLoneOwnerChange.mockRejectedValueOnce(new SafeError("change_one_chain", "one chain only"));
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("change_one_chain");
    // Both get the loaded row (kind, summary, pairId, the Safe with primarySafeId).
    expect(proposals.requireMatchCurrent).toHaveBeenCalledWith("fund1", expect.objectContaining({ id: "tx1" }));
    expect(proposals.requireNotLoneOwnerChange).toHaveBeenCalledWith("fund1", expect.objectContaining({ id: "tx1" }));
    // The submit path refuses the same way before any assertion is verified.
    proposals.requireMatchCurrent.mockRejectedValueOnce(new SafeError("match_stale", "x"));
    expect(await refusal(submitSignature({ userId: "user1", transactionId: "tx1", expectedOrigin: "https://acme.lacaisse.eu", response: assertion(key) }))).toBe("match_stale");
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
    expect(db.prisma.fundPasskeySigner.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a settled transaction", async () => {
    for (const status of ["EXECUTED", "EXECUTING", "FAILED"]) {
      db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ status }));
      expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("invalid_state");
    }
  });

  it("refuses a transaction on an archived or inactive Safe", async () => {
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(
      txRow({ safe: { ...txRow().safe, archivedAt: new Date() } }),
    );
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("invalid_state");
  });

  it("refuses a transaction whose fields do not match the proposal", async () => {
    // Summary says another nonce.
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(
      txRow({ summary: { kind: "REJECTION", rejectsNonce: NONCE + 1 } }),
    );
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("tx_mismatch");
    // Fields changed, stored hash kept.
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ value: "1" }));
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("tx_mismatch");
    // Kind changed.
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ kind: "TOKEN_TRANSFER" }));
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("tx_mismatch");
    // Malformed data.
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ data: "0xz" }));
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("tx_mismatch");
  });

  it("refuses a transaction of another fund than the caller's scope", async () => {
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN, fundId: "fund2" }))).toBe(
      "not_found",
    );
  });

  it("refuses a caller who is not ADMIN or OWNER of the transaction's fund", async () => {
    db.prisma.fundMember.findUnique.mockResolvedValue(null);
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("not_found");
    db.prisma.fundMember.findUnique.mockResolvedValue({ role: "OPERATOR" });
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("not_found");
    db.prisma.fundMember.findUnique.mockResolvedValue({ role: "OWNER" });
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("accepted");
    expect(db.prisma.fundMember.findUnique).toHaveBeenLastCalledWith({
      where: { userId_fundId: { userId: "user1", fundId: "fund1" } },
      select: { role: true },
    });
  });

  it("refuses when the Safe lists none of the caller's keys (foreign Safe)", async () => {
    db.prisma.fundSafeOwner.findMany.mockResolvedValue([]);
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("passkey_missing");
  });

  it("refuses a key row that does not derive to its address", async () => {
    const other = newKey();
    db.prisma.fundSafeOwner.findMany.mockResolvedValue([
      { address: key.address, passkey: signerRow(key, { publicKeyX: other.x }) },
    ]);
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("signer_mismatch");
  });

  it("refuses when the caller already signed", async () => {
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(
      txRow({ signatures: [{ ownerAddress: key.address.toLowerCase() }] }),
    );
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe("already_signed");
  });
});

describe("submitSignature", () => {
  const base = { userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN };

  it("stores a valid signature for the transaction's own fund", async () => {
    const res = await submitSignature({ ...base, response: assertion(key) });
    expect(res).toEqual({ executed: false, txHash: null, backUrl: "http://acme.lacaisse.eu:3000/accounts/safes/safe1", next: null, notSent: null });
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
    const call = proposals.signTransactionWithPasskey.mock.calls[0] as unknown as [
      { fundId: string; transactionId: string; userId: string; dynamicPart: Hex },
    ];
    expect(call[0]).toMatchObject({ fundId: "fund1", transactionId: "tx1", userId: "user1" });
    expect(call[0].dynamicPart).toMatch(/^0x[0-9a-f]+$/);
  });

  it("lets an old key that still owns the Safe sign", async () => {
    const newer = newKey();
    db.prisma.fundSafeOwner.findMany.mockResolvedValue([
      { address: key.address, passkey: signerRow(key, { replacedAt: new Date("2026-12-10") }) },
    ]);
    // The new key exists but this Safe does not list it yet.
    void newer;
    await submitSignature({ ...base, response: assertion(key) });
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
  });

  it("compares the credential id and rawId with the key's, even when the signature verifies", async () => {
    // The right key signed: only the ids say another credential.
    expect(await refusal(submitSignature({ ...base, response: assertion(key, { credentialId: "b3RoZXI" }) }))).toBe(
      "invalid_signature",
    );
    expect(
      await refusal(submitSignature({ ...base, response: { ...assertion(key), rawId: "b3RoZXI" } })),
    ).toBe("invalid_signature");
    expect(await refusal(submitSignature({ ...base, response: { ...assertion(key), id: "b3RoZXI" } }))).toBe(
      "invalid_signature",
    );
    expect(db.prisma.fundPasskeySigner.updateMany).not.toHaveBeenCalled();
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });

  it("refuses an assertion made with another credential", async () => {
    const other = newKey();
    expect(await refusal(submitSignature({ ...base, response: assertion(other, { credentialId: "b3RoZXI" }) }))).toBe(
      "invalid_signature",
    );
    // Same id, other key: the signature does not verify.
    expect(await refusal(submitSignature({ ...base, response: assertion(other) }))).toBe("invalid_signature");
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });

  it("refuses a wrong origin, rpID or challenge", async () => {
    expect(
      await refusal(submitSignature({ ...base, response: assertion(key, { origin: "https://evil.example" }) })),
    ).toBe("invalid_signature");
    expect(await refusal(submitSignature({ ...base, response: assertion(key, { rpId: "evil.example" }) }))).toBe(
      "invalid_signature",
    );
    expect(
      await refusal(submitSignature({ ...base, response: assertion(key, { hash: `0x${"11".repeat(32)}` }) })),
    ).toBe("invalid_signature");
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });

  it("refuses settled, mismatching, foreign and non-admin cases before verifying", async () => {
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ status: "EXECUTED" }));
    expect(await refusal(submitSignature({ ...base, response: assertion(key) }))).toBe("invalid_state");
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ value: "5" }));
    expect(await refusal(submitSignature({ ...base, response: assertion(key) }))).toBe("tx_mismatch");
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow());
    expect(await refusal(submitSignature({ ...base, fundId: "fund2", response: assertion(key) }))).toBe("not_found");
    db.prisma.fundMember.findUnique.mockResolvedValue({ role: "VIEWER" });
    expect(await refusal(submitSignature({ ...base, response: assertion(key) }))).toBe("not_found");
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
    expect(db.prisma.fundPasskeySigner.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a malformed response", async () => {
    expect(await refusal(submitSignature({ ...base, response: { id: "x" } }))).toBe("invalid_signature");
  });

  it("mints no step-up proof and reads no header or cookie", async () => {
    await submitSignature({ ...base, response: assertion(key) });
    await prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN });
    expect(stepUp.issueRecentAuthProof).not.toHaveBeenCalled();
    expect(nextHeaders.cookies).not.toHaveBeenCalled();
    expect(nextHeaders.headers).not.toHaveBeenCalled();
  });
});

describe("the signing host (SIGNING_HOST)", () => {
  const SIGN_ORIGIN = "https://sign.lacaisse.eu";
  const onSign = { userId: "user1", transactionId: "tx1", expectedOrigin: SIGN_ORIGIN };

  beforeEach(() => {
    vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
    vi.stubEnv("NODE_ENV", "production");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function ownerKey(rpId: string | null) {
    db.prisma.fundSafeOwner.findMany.mockResolvedValue([{ address: key.address, passkey: signerRow(key, { rpId }) }]);
  }

  it("on: the fund host's origin gets signing_moved, for old and new keys", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    for (const rpId of [null, "lacaisse.eu", "sign.lacaisse.eu"]) {
      ownerKey(rpId);
      expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe(
        "signing_moved",
      );
      expect(await refusal(submitSignature({ ...onSign, expectedOrigin: ORIGIN, response: assertion(key) }))).toBe(
        "signing_moved",
      );
    }
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });

  it("on: an old key (rpID null = the apex) signs on the signing host, with no fund context", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    ownerKey(null);
    const s = await prepareSigning(onSign);
    expect(s.key.rpId).toBe("lacaisse.eu");
    expect(s.fundId).toBe("fund1");
    expect(s.safeId).toBe("safe1");
    expect(s.backUrl).toBe("https://acme.lacaisse.eu/accounts/safes/safe1");
    const res = await submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: "lacaisse.eu" }) });
    expect(res.backUrl).toBe("https://acme.lacaisse.eu/accounts/safes/safe1");
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
  });

  it("on: a new key (rpID = the signing host) signs there", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    ownerKey("sign.lacaisse.eu");
    expect((await prepareSigning(onSign)).key.rpId).toBe("sign.lacaisse.eu");
    await submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: "sign.lacaisse.eu" }) });
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
  });

  it("on: an assertion made on another origin or for another rpID is refused", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    ownerKey("sign.lacaisse.eu");
    expect(
      await refusal(submitSignature({ ...onSign, response: assertion(key, { origin: ORIGIN, rpId: "sign.lacaisse.eu" }) })),
    ).toBe("invalid_signature");
    expect(
      await refusal(submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: "lacaisse.eu" }) })),
    ).toBe("invalid_signature");
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });

  it("on: a key the signing host cannot use is refused with signing_key_elsewhere", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    ownerKey("other.lacaisse.eu");
    expect(await refusal(prepareSigning(onSign))).toBe("signing_key_elsewhere");
  });

  it("on: membership of the transaction's fund is checked there too", async () => {
    vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
    ownerKey(null);
    for (const [role, want] of [[null, "not_found"], ["OPERATOR", "not_found"], ["VIEWER", "not_found"], ["ADMIN", "accepted"], ["OWNER", "accepted"]] as const) {
      db.prisma.fundMember.findUnique.mockResolvedValue(role ? { role } : null);
      expect(await refusal(prepareSigning(onSign)), String(role)).toBe(want);
      if (want === "not_found") {
        expect(
          await refusal(submitSignature({ ...onSign, response: assertion(key, { origin: SIGN_ORIGIN, rpId: "lacaisse.eu" }) })),
        ).toBe("not_found");
      }
    }
    db.prisma.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ status: "EXECUTED" }));
    expect(await refusal(prepareSigning(onSign))).toBe("invalid_state");
    db.prisma.fundSafeTransaction.findUnique.mockResolvedValue(txRow({ value: "5" }));
    expect(await refusal(prepareSigning(onSign))).toBe("tx_mismatch");
  });

  it("off: a key recorded for the signing host gets a clear refusal", async () => {
    vi.stubEnv("SIGNING_HOST", "");
    ownerKey("sign.lacaisse.eu");
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe(
      "signing_key_elsewhere",
    );
    expect(await refusal(submitSignature({ ...onSign, expectedOrigin: ORIGIN, response: assertion(key) }))).toBe(
      "signing_key_elsewhere",
    );
    ownerKey(null);
    expect(await refusal(prepareSigning({ userId: "user1", transactionId: "tx1", expectedOrigin: ORIGIN }))).toBe(
      "accepted",
    );
  });
});
