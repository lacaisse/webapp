// SPDX-License-Identifier: AGPL-3.0-or-later
// The signing host's key functions in the core: deployKeySigner (deploy
// retry), startKeyRegistration (acknowledgeQuorum only when given) and the
// Safe address on a replacement's quorum risks.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  fund: { findUnique: vi.fn() },
  fundMember: { findUnique: vi.fn(), findMany: vi.fn() },
  fundSafe: { findMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db }));
const host = vi.hoisted(() => ({ value: "sign.example.org" as string | null }));
vi.mock("@/services/host/signing", () => ({
  signingHost: () => host.value,
  signingOrigin: () => (host.value ? `https://${host.value}` : null),
}));
const signers = vi.hoisted(() => ({ findActive: vi.fn(), ensureDeployed: vi.fn(), begin: vi.fn() }));
vi.mock("@/services/safe/passkey-signers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/safe/passkey-signers")>()),
  findActivePasskeySigner: signers.findActive,
  ensurePasskeySignerDeployed: signers.ensureDeployed,
  beginSigningPasskeyRegistration: signers.begin,
}));
vi.mock("@/services/safe/proposals", () => ({ signTransactionWithPasskey: vi.fn() }));
vi.mock("@/services/safe/relayer", () => ({ isRelayerConfigured: () => true }));

import { quorumRisksFor, replacementQuorumRisks } from "@/services/safe/passkey-signers";
import { deployKeySigner, startKeyRegistration } from "@/services/safe/signing-core";
import { SafeError } from "@/services/safe/types";

const FUND = { id: "f1", name: "Fund", domain: "fund.example.org", tokenChainId: 100 };
const ROW = { id: "k1", address: "0x00000000000000000000000000000000000000a1" };

beforeEach(() => {
  vi.clearAllMocks();
  host.value = "sign.example.org";
  db.fund.findUnique.mockResolvedValue(FUND);
  db.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  signers.findActive.mockResolvedValue(ROW);
  signers.ensureDeployed.mockResolvedValue({ ...ROW, deployedAt: new Date() });
  signers.begin.mockResolvedValue({ challengeId: "c1", options: {} });
  db.user.findUnique.mockResolvedValue({ id: "u1", email: "u1@example.org" });
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof SafeError ? e.code : `other: ${String(e)}`;
  }
}

describe("deployKeySigner", () => {
  it("deploys the caller's active key on the fund's chain", async () => {
    await expect(deployKeySigner({ userId: "u1", fundId: "f1" })).resolves.toEqual({ address: ROW.address });
    expect(signers.findActive).toHaveBeenCalledWith("f1", "u1");
    expect(signers.ensureDeployed).toHaveBeenCalledWith(ROW, 100);
  });

  it("refuses while the signing host is off", async () => {
    host.value = null;
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("invalid_state");
    expect(signers.ensureDeployed).not.toHaveBeenCalled();
  });

  it("answers not_found for a non-member, a viewer and a missing fund alike", async () => {
    db.fundMember.findUnique.mockResolvedValueOnce(null);
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("not_found");
    db.fundMember.findUnique.mockResolvedValueOnce({ role: "VIEWER" });
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("not_found");
    db.fund.findUnique.mockResolvedValueOnce(null);
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("not_found");
    expect(signers.ensureDeployed).not.toHaveBeenCalled();
  });

  it("answers passkey_missing without an active key", async () => {
    signers.findActive.mockResolvedValueOnce(null);
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("passkey_missing");
  });

  it("passes a failed deployment on", async () => {
    signers.ensureDeployed.mockRejectedValueOnce(new SafeError("relayer_failed", "down"));
    expect(await code(deployKeySigner({ userId: "u1", fundId: "f1" }))).toBe("relayer_failed");
  });
});

describe("quorum risks carry the Safe's address", () => {
  it("quorumRisksFor copies the address", () => {
    const risks = quorumRisksFor(
      [{ id: "s1", name: "Name", address: "0x5afe", threshold: 2, owners: [{ kind: "PASSKEY", userId: "u1", replaced: false }] }],
      "u1",
      new Set(["u1"]),
    );
    expect(risks).toEqual([{ safeId: "s1", name: "Name", address: "0x5afe", threshold: 2, usableAfter: 0 }]);
  });

  it("replacementQuorumRisks reads it from the Safe row", async () => {
    db.fundSafe.findMany.mockResolvedValue([
      {
        id: "s1",
        name: "Name",
        address: "0x00000000000000000000000000000000000005af",
        threshold: 2,
        owners: [{ kind: "PASSKEY", signer: null, passkey: { userId: "u1", replacedAt: null } }],
      },
    ]);
    db.fundMember.findMany.mockResolvedValue([{ userId: "u1" }]);
    const risks = await replacementQuorumRisks({ fundId: "f1", userId: "u1" });
    expect(risks[0]?.address).toBe("0x00000000000000000000000000000000000005af");
    expect(db.fundSafe.findMany.mock.calls[0]?.[0]?.select?.address).toBe(true);
  });
});

describe("startKeyRegistration", () => {
  const ack = () => signers.begin.mock.calls.at(-1)?.[0]?.acknowledgeQuorum;

  it("passes acknowledgeQuorum on only when it was given as true", async () => {
    await startKeyRegistration({ userId: "u1", fundId: "f1", replace: true });
    expect(ack()).toBe(false);
    await startKeyRegistration({ userId: "u1", fundId: "f1", replace: true, acknowledgeQuorum: false });
    expect(ack()).toBe(false);
    await startKeyRegistration({ userId: "u1", fundId: "f1", replace: true, acknowledgeQuorum: "yes" as never });
    expect(ack()).toBe(false);
    await startKeyRegistration({ userId: "u1", fundId: "f1", replace: true, acknowledgeQuorum: true });
    expect(ack()).toBe(true);
  });

  it("registers for the signing host, and only while it is on", async () => {
    await startKeyRegistration({ userId: "u1", fundId: "f1", replace: false });
    expect(signers.begin.mock.calls.at(-1)?.[0]).toMatchObject({ rpID: "sign.example.org", replace: false });
    host.value = null;
    expect(await code(startKeyRegistration({ userId: "u1", fundId: "f1", replace: false }))).toBe("invalid_state");
  });
});
