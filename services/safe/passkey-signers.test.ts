// SPDX-License-Identifier: AGPL-3.0-or-later
import { toHex, type Hex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    fundPasskeySigner: { findMany: vi.fn(), updateMany: vi.fn(), create: vi.fn(), count: vi.fn() },
    fundSafeOwner: { count: vi.fn(), findMany: vi.fn() },
    fundSafe: { findMany: vi.fn() },
    fundMember: { findMany: vi.fn() },
  };
  return {
    tx,
    prisma: {
      ...tx,
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      verification: { create: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
      fundPasskeySigner: { ...tx.fundPasskeySigner, findFirst: vi.fn(), update: vi.fn() },
      fund: { findUnique: vi.fn() },
    },
  };
});
vi.mock("@/services/db/prisma", () => ({ prisma: db.prisma }));

const webauthn = vi.hoisted(() => ({
  signingPasskeyRegistrationOptions: vi.fn(() => ({})),
  verifySigningRegistration: vi.fn(),
  verifySigningAssertion: vi.fn(),
}));
vi.mock("@/services/safe/passkey-webauthn", () => webauthn);

const relayer = vi.hoisted(() => ({
  passkeySignerCodeState: vi.fn(),
  deployPasskeySigner: vi.fn(),
  isRelayerConfigured: vi.fn(() => true),
}));
vi.mock("@/services/safe/relayer", () => relayer);

const alerts = vi.hoisted(() => ({ notifySafe: vi.fn() }));
vi.mock("@/services/safe/alerts", () => alerts);

import { GNOSIS_CHAIN_ID, passkeyVerifiersFor } from "@/services/safe/config";
import {
  checkPasskeySigner,
  ensurePasskeySignerDeployed,
  finishSigningPasskeyRegistration,
  passkeySignerRowMismatch,
  quorumRisksFor,
  replacementQuorumRisks,
  verifyPasskeySignerAssertion,
  type PasskeySignerRow,
} from "@/services/safe/passkey-signers";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";

const VERIFIERS = passkeyVerifiersFor(GNOSIS_CHAIN_ID);
const VERIFIERS_HEX = toHex(VERIFIERS, { size: 22 });
const X = `0x${"01".repeat(32)}` as Hex;
const Y = `0x${"02".repeat(32)}` as Hex;
const ADDRESS = derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, x: BigInt(X), y: BigInt(Y), verifiers: VERIFIERS });

function row(over: Partial<PasskeySignerRow> = {}): PasskeySignerRow {
  return {
    id: "pk1",
    fundId: "fund1",
    userId: "user1",
    address: ADDRESS,
    credentialId: "cred1",
    publicKeyX: X,
    publicKeyY: Y,
    verifiers: VERIFIERS_HEX,
    counter: 0,
    backupEligible: true,
    backupState: true,
    transports: null,
    deployedAt: new Date(),
    replacedAt: null,
    rpId: null,
    createdAt: new Date(),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
});

describe("passkeySignerRowMismatch", () => {
  it("accepts a row whose address derives from its key and pinned verifiers", () => {
    expect(passkeySignerRowMismatch(row(), GNOSIS_CHAIN_ID)).toBeNull();
  });

  it("names what is wrong without throwing", () => {
    expect(passkeySignerRowMismatch(row({ publicKeyY: X }), GNOSIS_CHAIN_ID)).toBe("address");
    expect(
      passkeySignerRowMismatch(row({ address: "0x0000000000000000000000000000000000000001" }), GNOSIS_CHAIN_ID),
    ).toBe("address");
    expect(passkeySignerRowMismatch(row({ publicKeyX: "0xnothex" as Hex }), GNOSIS_CHAIN_ID)).toBe("address");
    expect(passkeySignerRowMismatch(row({ verifiers: "0x01" }), GNOSIS_CHAIN_ID)).toBe("verifiers");
    expect(passkeySignerRowMismatch(row({ verifiers: "garbage" as Hex }), GNOSIS_CHAIN_ID)).toBe("verifiers");
    expect(passkeySignerRowMismatch(row(), 1)).toBe("verifiers");
  });
});

describe("checkPasskeySigner", () => {
  it("does not ask the chain about a row that fails offline", async () => {
    expect(await checkPasskeySigner(row({ publicKeyY: X }), GNOSIS_CHAIN_ID)).toEqual({ ok: false, reason: "address" });
    expect(relayer.passkeySignerCodeState).not.toHaveBeenCalled();
  });

  it("maps the code on chain", async () => {
    relayer.passkeySignerCodeState.mockResolvedValueOnce("absent");
    expect(await checkPasskeySigner(row(), GNOSIS_CHAIN_ID)).toEqual({ ok: true, address: ADDRESS, deployed: false });
    relayer.passkeySignerCodeState.mockResolvedValueOnce("match");
    expect(await checkPasskeySigner(row(), GNOSIS_CHAIN_ID)).toEqual({ ok: true, address: ADDRESS, deployed: true });
    relayer.passkeySignerCodeState.mockResolvedValueOnce("mismatch");
    expect(await checkPasskeySigner(row(), GNOSIS_CHAIN_ID)).toEqual({ ok: false, reason: "code" });
  });

  it("lets a failed RPC call fail", async () => {
    relayer.passkeySignerCodeState.mockRejectedValueOnce(new Error("rpc down"));
    await expect(checkPasskeySigner(row(), GNOSIS_CHAIN_ID)).rejects.toThrow("rpc down");
  });
});

describe("ensurePasskeySignerDeployed", () => {
  it("checks even a row marked deployed, and refuses a mismatch", async () => {
    relayer.passkeySignerCodeState.mockResolvedValueOnce("mismatch");
    await expect(ensurePasskeySignerDeployed(row(), GNOSIS_CHAIN_ID)).rejects.toMatchObject({
      code: "signer_mismatch",
    });
    await expect(ensurePasskeySignerDeployed(row({ publicKeyY: X }), GNOSIS_CHAIN_ID)).rejects.toMatchObject({
      code: "signer_mismatch",
    });
    expect(relayer.deployPasskeySigner).not.toHaveBeenCalled();
  });

  it("returns a deployed, matching row without sending anything", async () => {
    relayer.passkeySignerCodeState.mockResolvedValueOnce("match");
    const r = row();
    expect(await ensurePasskeySignerDeployed(r, GNOSIS_CHAIN_ID)).toBe(r);
    expect(relayer.deployPasskeySigner).not.toHaveBeenCalled();
  });
});

describe("ensurePasskeySignerDeployed on Celo", () => {
  // The same key on Celo: `deployedAt` / `deployTxHash` describe Gnosis only,
  // the chain itself is the record there.
  const CELO = 42220;
  const celoRow = (deployedAt: Date | null) => {
    const verifiers = passkeyVerifiersFor(CELO);
    return row({
      deployedAt,
      verifiers: toHex(verifiers, { size: 22 }),
      address: derivePasskeySignerAddress({ chainId: CELO, x: BigInt(X), y: BigInt(Y), verifiers }),
    });
  };

  it.each([null, new Date()])("deploys a missing signer without touching the row (%s)", async (at) => {
    relayer.passkeySignerCodeState.mockResolvedValueOnce("absent");
    const input = celoRow(at);
    relayer.deployPasskeySigner.mockResolvedValueOnce({ address: input.address, txHash: `0x${"11".repeat(32)}` });
    await expect(ensurePasskeySignerDeployed(input, CELO)).resolves.toBe(input);
    expect(relayer.deployPasskeySigner).toHaveBeenCalledWith(expect.objectContaining({ chainId: CELO }));
    expect(db.prisma.fundPasskeySigner.update).not.toHaveBeenCalled();
  });

  it("sends nothing and writes nothing when the signer already has code", async () => {
    relayer.passkeySignerCodeState.mockResolvedValueOnce("match");
    const input = celoRow(null);
    await expect(ensurePasskeySignerDeployed(input, CELO)).resolves.toBe(input);
    expect(relayer.deployPasskeySigner).not.toHaveBeenCalled();
    expect(db.prisma.fundPasskeySigner.update).not.toHaveBeenCalled();
  });
});

describe("verifyPasskeySignerAssertion", () => {
  it("refuses a row whose address does not derive from its key", async () => {
    await expect(
      verifyPasskeySignerAssertion({
        row: row({ publicKeyY: X }),
        safeTxHash: `0x${"aa".repeat(32)}`,
        response: {} as never,
        expectedOrigin: "https://acme.lacaisse.eu",
        rpID: "lacaisse.eu",
        chainId: GNOSIS_CHAIN_ID,
      }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
    expect(webauthn.verifySigningAssertion).not.toHaveBeenCalled();
  });

  it("verifies against the row's rpID, the caller's only for rows without one", async () => {
    webauthn.verifySigningAssertion.mockResolvedValue({ signature: {}, backupEligible: true, backupState: true, counter: 1 });
    db.prisma.fundPasskeySigner.updateMany.mockResolvedValue({ count: 1 });
    db.prisma.fund.findUnique.mockResolvedValue({ tokenChainId: GNOSIS_CHAIN_ID });
    const base = { safeTxHash: `0x${"aa".repeat(32)}` as Hex, response: {} as never, expectedOrigin: "https://x" };
    await verifyPasskeySignerAssertion({ ...base, row: row({ rpId: "sign.lacaisse.eu" }), rpID: "lacaisse.eu" });
    expect(webauthn.verifySigningAssertion.mock.calls[0]![0].rpID).toBe("sign.lacaisse.eu");
    await verifyPasskeySignerAssertion({ ...base, row: row(), rpID: "lacaisse.eu" });
    expect(webauthn.verifySigningAssertion.mock.calls[1]![0].rpID).toBe("lacaisse.eu");
    await verifyPasskeySignerAssertion({ ...base, row: row() });
    expect(webauthn.verifySigningAssertion.mock.calls[2]![0].rpID).toBe("lacaisse.eu");
    expect(db.prisma.fund.findUnique).toHaveBeenCalled();
  });
});

describe("quorumRisksFor", () => {
  const admins = new Set(["user1", "user2", "user3"]);
  it("does not count the member's own passkey, replaced keys or non-admins", () => {
    const risks = quorumRisksFor(
      [
        {
          id: "s1",
          name: "Reserve",
          threshold: 2,
          owners: [
            { kind: "PASSKEY", userId: "user1", replaced: false },
            { kind: "PASSKEY", userId: "user2", replaced: false },
            { kind: "PASSKEY", userId: "user3", replaced: false },
          ],
        },
        {
          id: "s2",
          name: "Ops",
          threshold: 2,
          owners: [
            { kind: "PASSKEY", userId: "user1", replaced: false },
            { kind: "PASSKEY", userId: "user2", replaced: true },
            { kind: "PASSKEY", userId: "user4", replaced: false },
            { kind: "EXTERNAL", userId: null, replaced: false },
          ],
        },
        {
          id: "s3",
          name: "Legacy",
          threshold: 2,
          owners: [
            { kind: "PASSKEY", userId: "user1", replaced: false },
            { kind: "MEMBER", userId: "user1", replaced: false },
            { kind: "EXTERNAL", userId: null, replaced: false },
          ],
        },
      ],
      "user1",
      admins,
    );
    expect(risks).toEqual([{ safeId: "s2", name: "Ops", threshold: 2, usableAfter: 1 }]);
  });
});

describe("quorumRisksFor: Gnosis and Celo rows of one account", () => {
  it("lists each network's row with its chainId (same name and address on both)", () => {
    const owners = [
      { kind: "PASSKEY" as const, userId: "user1", replaced: false },
      { kind: "PASSKEY" as const, userId: "user2", replaced: false },
    ];
    const row = (id: string, chainId: number) => ({ id, name: "Reserve", address: "0xabc", chainId, threshold: 2, owners });
    const risks = quorumRisksFor([row("g1", 100), row("c1", 42220)], "user1", new Set(["user1", "user2"]));
    expect(risks).toEqual([
      { safeId: "g1", name: "Reserve", address: "0xabc", chainId: 100, threshold: 2, usableAfter: 1 },
      { safeId: "c1", name: "Reserve", address: "0xabc", chainId: 42220, threshold: 2, usableAfter: 1 },
    ]);
  });
});

describe("replacementQuorumRisks: the rows read from the database keep their network (R4-4 d)", () => {
  it("selects chainId and passes it on for each row", async () => {
    const owners = [
      { kind: "PASSKEY", signer: null, passkey: { userId: "user1", replacedAt: null } },
      { kind: "PASSKEY", signer: null, passkey: { userId: "user2", replacedAt: null } },
    ];
    const row = (id: string, chainId: number) => ({ id, name: "Reserve", address: "0xabc", chainId, threshold: 2, owners });
    db.prisma.fundSafe.findMany.mockResolvedValueOnce([row("g1", 100), row("c1", 42220)]);
    db.prisma.fundMember.findMany.mockResolvedValueOnce([{ userId: "user1" }, { userId: "user2" }]);
    const risks = await replacementQuorumRisks({ fundId: "f1", userId: "user1" });
    expect(risks.map((r) => [r.safeId, r.chainId])).toEqual([
      ["g1", 100],
      ["c1", 42220],
    ]);
    expect(db.prisma.fundSafe.findMany.mock.calls.at(-1)![0]).toMatchObject({ select: { chainId: true } });
  });
});

describe("finishSigningPasskeyRegistration", () => {
  const CHALLENGE_ID = "0123456789abcdef0123456789abcdef";

  function challenge(record: Record<string, unknown>) {
    db.prisma.verification.findFirst.mockResolvedValue({
      id: "v1",
      value: JSON.stringify({ challenge: "c", fundId: "fund1", userId: "user1", rpId: "lacaisse.eu", ...record }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    db.prisma.verification.deleteMany.mockResolvedValue({ count: 1 });
  }

  function finish() {
    return finishSigningPasskeyRegistration({
      fundId: "fund1",
      userId: "user1",
      chainId: GNOSIS_CHAIN_ID,
      challengeId: CHALLENGE_ID,
      response: {} as never,
      expectedOrigin: "https://acme.lacaisse.eu",
      rpID: "lacaisse.eu",
    });
  }

  beforeEach(() => {
    webauthn.verifySigningRegistration.mockResolvedValue({
      credentialId: "cred2",
      x: X,
      y: Y,
      backupEligible: true,
      backupState: true,
      transports: null,
      aaguid: null,
    });
    db.tx.fundPasskeySigner.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...row({ id: "pk2", deployedAt: null }),
      ...data,
    }));
    db.tx.fundSafeOwner.count.mockResolvedValue(0);
    db.tx.fundPasskeySigner.count.mockResolvedValue(0);
    db.tx.fundSafe.findMany.mockResolvedValue([]);
    db.tx.fundMember.findMany.mockResolvedValue([]);
    relayer.passkeySignerCodeState.mockResolvedValue("match");
    db.prisma.fundPasskeySigner.update.mockImplementation(async () => row({ id: "pk2" }));
  });

  it("stores a first key under the lock with its rpID and derived address", async () => {
    challenge({ replace: false, replacesId: null });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([]);
    const res = await finish();
    expect(res.deployed).toBe(true);
    expect(db.tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.tx.$executeRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      db.tx.fundPasskeySigner.findMany.mock.invocationCallOrder[0]!,
    );
    const data = db.tx.fundPasskeySigner.create.mock.calls[0]![0].data;
    expect(data.address).toBe(ADDRESS);
    expect(data.rpId).toBe("lacaisse.eu");
    expect(alerts.notifySafe).toHaveBeenCalledWith(
      expect.objectContaining({ event: "key_registered", signerId: "pk2", fundId: "fund1" }),
    );
  });

  it("refuses a second first key (two finishes at once)", async () => {
    challenge({ replace: false, replacesId: null });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([{ id: "pk1" }]);
    await expect(finish()).rejects.toMatchObject({ code: "passkey_exists" });
    expect(db.tx.fundPasskeySigner.create).not.toHaveBeenCalled();
  });

  it("replaces exactly the key the challenge was minted against", async () => {
    challenge({ replace: true, replacesId: "pk1", acknowledgeQuorum: false });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([{ id: "pk1" }]);
    db.tx.fundPasskeySigner.updateMany.mockResolvedValue({ count: 1 });
    await finish();
    expect(db.tx.fundPasskeySigner.updateMany).toHaveBeenCalledWith({
      where: { id: "pk1", replacedAt: null },
      data: { replacedAt: expect.any(Date) },
    });
    expect(db.tx.fundPasskeySigner.create).toHaveBeenCalledTimes(1);
    expect(alerts.notifySafe).toHaveBeenCalledWith(expect.objectContaining({ event: "key_replaced" }));
  });

  it("refuses when the active key changed meanwhile", async () => {
    challenge({ replace: true, replacesId: "pk1" });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([{ id: "pk9" }]);
    await expect(finish()).rejects.toMatchObject({ code: "invalid_state" });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([]);
    challenge({ replace: true, replacesId: "pk1" });
    await expect(finish()).rejects.toMatchObject({ code: "invalid_state" });
    expect(db.tx.fundPasskeySigner.create).not.toHaveBeenCalled();
  });

  it("re-checks pending swaps and quorum inside the lock", async () => {
    challenge({ replace: true, replacesId: "pk1" });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([{ id: "pk1" }]);
    db.tx.fundSafeOwner.count.mockResolvedValue(1);
    await expect(finish()).rejects.toMatchObject({ code: "passkey_replace_pending" });

    db.tx.fundSafeOwner.count.mockResolvedValue(0);
    db.tx.fundSafe.findMany.mockResolvedValue([
      {
        id: "s1",
        name: "Reserve",
        threshold: 2,
        owners: [
          { kind: "PASSKEY", signer: null, passkey: { userId: "user1", replacedAt: null } },
          { kind: "EXTERNAL", signer: null, passkey: null },
        ],
      },
    ]);
    challenge({ replace: true, replacesId: "pk1", acknowledgeQuorum: false });
    await expect(finish()).rejects.toMatchObject({ code: "replace_below_quorum" });
    challenge({ replace: true, replacesId: "pk1", acknowledgeQuorum: true });
    db.tx.fundPasskeySigner.updateMany.mockResolvedValue({ count: 1 });
    await expect(finish()).resolves.toMatchObject({ deployed: true });
  });

  it("refuses an rpID outside the app domain", async () => {
    challenge({ replace: false, rpId: "evil.example" });
    await expect(finish()).rejects.toMatchObject({ code: "invalid_state" });
    expect(webauthn.verifySigningRegistration).not.toHaveBeenCalled();
  });

  it("keeps the row and reports a redacted error when deployment fails", async () => {
    challenge({ replace: false });
    db.tx.fundPasskeySigner.findMany.mockResolvedValue([]);
    relayer.passkeySignerCodeState.mockRejectedValue(new Error("https://x.g.alchemy.com/v2/secretkey123 down"));
    const res = await finish();
    expect(res.deployed).toBe(false);
    expect(res.deployError).not.toContain("secretkey123");
  });
});
