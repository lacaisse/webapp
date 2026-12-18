// SPDX-License-Identifier: AGPL-3.0-or-later
// submitSignature's own comparison of the assertion's credential id with the
// key the Safe lists, with the WebAuthn verification mocked away (the
// verifier and the library compare ids too; this pins the core's check).
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  prisma: {
    fundSafeTransaction: { findUnique: vi.fn() },
    fundMember: { findUnique: vi.fn() },
  },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db.prisma }));

const signers = vi.hoisted(() => ({
  beginSigningPasskeyRegistration: vi.fn(),
  finishSigningPasskeyRegistration: vi.fn(),
  findActivePasskeySigner: vi.fn(),
  replacementQuorumRisks: vi.fn(),
  checkPasskeySigner: vi.fn(),
  passkeyForSafe: vi.fn(),
  verifyPasskeySignerAssertion: vi.fn(),
}));
vi.mock("@/services/safe/passkey-signers", () => signers);
const proposals = vi.hoisted(() => ({
  signTransactionWithPasskey: vi.fn(),
  requireMatchCurrent: vi.fn(async () => {}),
  requireNotLoneOwnerChange: vi.fn(async () => {}),
}));
vi.mock("@/services/safe/proposals", () => proposals);
vi.mock("@/services/safe/verify/context", () => ({ txContextFor: vi.fn() }));
vi.mock("@/services/safe/address-seal", () => ({ requireSafeAddressNotDiffering: vi.fn() }));

import { GNOSIS_CHAIN_ID } from "@/services/safe/config";
import { submitSignature } from "@/services/safe/signing-core";
import { safeTxHashes } from "@/services/safe/verify/decode";

const SAFE = getAddress(`0x${"ab".repeat(20)}`);
const SIGNER = getAddress(`0x${"cd".repeat(20)}`);
const RAW = { chainId: GNOSIS_CHAIN_ID, safeAddress: SAFE, to: SAFE, value: "0", data: "0x" as const, operation: 0 as const, nonce: 3 };
const HASH = safeTxHashes(RAW).safeTxHash;
const CRED = "Y3JlZC0x";

function response(id: string, rawId: string) {
  return {
    id,
    rawId,
    type: "public-key",
    response: { clientDataJSON: "e30", authenticatorData: "AAAA", signature: "AAAA" },
    clientExtensionResults: {},
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
  db.prisma.fundSafeTransaction.findUnique.mockResolvedValue({
    id: "tx1",
    kind: "REJECTION",
    status: "PENDING",
    to: SAFE,
    value: "0",
    data: "0x",
    operation: 0,
    nonce: 3,
    safeTxHash: HASH,
    summary: { kind: "REJECTION", rejectsNonce: 3 },
    conversionId: null,
    signatures: [],
    safe: { id: "safe1", fundId: "fund1", chainId: GNOSIS_CHAIN_ID, address: SAFE, status: "ACTIVE", archivedAt: null, threshold: 2, fund: { domain: "acme.lacaisse.eu" } },
  });
  db.prisma.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  signers.passkeyForSafe.mockResolvedValue({ id: "pk1", fundId: "fund1", credentialId: CRED, address: SIGNER, transports: null, rpId: null });
  signers.checkPasskeySigner.mockResolvedValue({ ok: true, address: SIGNER, deployed: true });
  signers.verifyPasskeySignerAssertion.mockResolvedValue({
    signature: { authenticatorData: `0x${"00".repeat(37)}`, clientDataFields: `"origin":"x"`, r: BigInt(1), s: BigInt(2) },
  });
  proposals.signTransactionWithPasskey.mockResolvedValue({ executed: false, txHash: null });
});

describe("submitSignature and the credential id", () => {
  const base = { userId: "u1", transactionId: "tx1", expectedOrigin: "https://acme.lacaisse.eu" };

  it("goes on to verification when id and rawId are the key's", async () => {
    await submitSignature({ ...base, response: response(CRED, CRED) });
    expect(signers.verifyPasskeySignerAssertion).toHaveBeenCalledTimes(1);
    expect(proposals.signTransactionWithPasskey).toHaveBeenCalledTimes(1);
  });

  it("refuses before verifying when id or rawId names another credential", async () => {
    for (const [id, rawId] of [["b3RoZXI", "b3RoZXI"], ["b3RoZXI", CRED], [CRED, "b3RoZXI"]]) {
      await expect(submitSignature({ ...base, response: response(id, rawId) }), `${id}/${rawId}`).rejects.toMatchObject({
        code: "invalid_signature",
      });
    }
    expect(signers.verifyPasskeySignerAssertion).not.toHaveBeenCalled();
    expect(proposals.signTransactionWithPasskey).not.toHaveBeenCalled();
  });
});
