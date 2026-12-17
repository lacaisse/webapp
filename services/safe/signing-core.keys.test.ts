// SPDX-License-Identifier: AGPL-3.0-or-later
// Signing key registration on the signing host (signing-core.ts): the fund
// is explicit, membership is checked here, rpID and origin come from config.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  prisma: {
    fund: { findUnique: vi.fn() },
    fundMember: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
  },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db.prisma }));

const signers = vi.hoisted(() => ({
  beginSigningPasskeyRegistration: vi.fn(async () => ({ challengeId: "c".repeat(32), options: {} })),
  finishSigningPasskeyRegistration: vi.fn(async () => ({
    row: { address: "0x1", backupEligible: true, backupState: false },
    deployed: true,
    deployError: null,
  })),
  findActivePasskeySigner: vi.fn(async () => null),
  replacementQuorumRisks: vi.fn(async () => []),
  checkPasskeySigner: vi.fn(),
  passkeyForSafe: vi.fn(),
  verifyPasskeySignerAssertion: vi.fn(),
}));
vi.mock("@/services/safe/passkey-signers", () => signers);
vi.mock("@/services/safe/proposals", () => ({ signTransactionWithPasskey: vi.fn() }));
vi.mock("@/services/safe/verify/context", () => ({ txContextFor: vi.fn() }));
const nextHeaders = vi.hoisted(() => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/headers", () => nextHeaders);

import {
  finishKeyRegistration,
  keyRegistrationContext,
  keyReplacementRisks,
  startKeyRegistration,
} from "@/services/safe/signing-core";

const FUND = { id: "fund1", name: "Acme", domain: "acme.lacaisse.eu", tokenChainId: 100 };
const REG = {
  id: "Y3JlZC0x",
  rawId: "Y3JlZC0x",
  type: "public-key",
  response: { clientDataJSON: "e30", attestationObject: "o2M" },
  clientExtensionResults: {},
};

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return "accepted";
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_DOMAIN", "lacaisse.eu");
  vi.stubEnv("SIGNING_HOST", "sign.lacaisse.eu");
  vi.stubEnv("NODE_ENV", "production");
  db.prisma.fund.findUnique.mockResolvedValue(FUND);
  db.prisma.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  db.prisma.user.findUnique.mockResolvedValue({ id: "user1", email: "a@example.org" });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("key registration on the signing host", () => {
  it("start: rpID is the signing host, the fund the one named", async () => {
    await startKeyRegistration({ userId: "user1", fundId: "fund1", replace: true, acknowledgeQuorum: true });
    expect(signers.beginSigningPasskeyRegistration).toHaveBeenCalledWith({
      fund: { id: "fund1", name: "Acme" },
      user: { id: "user1", email: "a@example.org" },
      rpID: "sign.lacaisse.eu",
      replace: true,
      acknowledgeQuorum: true,
    });
    expect(db.prisma.fundMember.findUnique).toHaveBeenCalledWith({
      where: { userId_fundId: { userId: "user1", fundId: "fund1" } },
      select: { role: true },
    });
    expect(nextHeaders.headers).not.toHaveBeenCalled();
  });

  it("finish: origin and rpID come from configuration", async () => {
    const res = await finishKeyRegistration({ userId: "user1", fundId: "fund1", challengeId: "a".repeat(32), response: REG });
    expect(res).toEqual({ address: "0x1", deployed: true, backupEligible: true, backupState: false, deployError: null });
    expect(signers.finishSigningPasskeyRegistration).toHaveBeenCalledWith(
      expect.objectContaining({
        fundId: "fund1",
        userId: "user1",
        chainId: 100,
        expectedOrigin: "https://sign.lacaisse.eu",
        rpID: "sign.lacaisse.eu",
      }),
    );
  });

  it("both refuse a non-member, an OPERATOR or VIEWER, and an unknown fund the same way", async () => {
    for (const m of [null, { role: "OPERATOR" }, { role: "VIEWER" }]) {
      db.prisma.fundMember.findUnique.mockResolvedValue(m);
      expect(await refusal(startKeyRegistration({ userId: "user1", fundId: "fund1", replace: false }))).toBe("not_found");
      expect(
        await refusal(finishKeyRegistration({ userId: "user1", fundId: "fund1", challengeId: "a".repeat(32), response: REG })),
      ).toBe("not_found");
      expect(await refusal(keyRegistrationContext({ userId: "user1", fundId: "fund1" }))).toBe("not_found");
      expect(await refusal(keyReplacementRisks({ userId: "user1", fundId: "fund1" }))).toBe("not_found");
    }
    db.prisma.fundMember.findUnique.mockResolvedValue({ role: "OWNER" });
    db.prisma.fund.findUnique.mockResolvedValue(null);
    expect(await refusal(startKeyRegistration({ userId: "user1", fundId: "nope", replace: false }))).toBe("not_found");
    expect(signers.beginSigningPasskeyRegistration).not.toHaveBeenCalled();
    expect(signers.finishSigningPasskeyRegistration).not.toHaveBeenCalled();
  });

  it("finish refuses a malformed response before consuming anything", async () => {
    expect(
      await refusal(finishKeyRegistration({ userId: "user1", fundId: "fund1", challengeId: "x", response: REG })),
    ).toBe("invalid_signature");
    expect(signers.finishSigningPasskeyRegistration).not.toHaveBeenCalled();
  });

  it("works only while SIGNING_HOST is set", async () => {
    vi.stubEnv("SIGNING_HOST", "");
    expect(await refusal(startKeyRegistration({ userId: "user1", fundId: "fund1", replace: false }))).toBe("invalid_state");
    expect(
      await refusal(finishKeyRegistration({ userId: "user1", fundId: "fund1", challengeId: "a".repeat(32), response: REG })),
    ).toBe("invalid_state");
    expect(await refusal(keyRegistrationContext({ userId: "user1", fundId: "fund1" }))).toBe("invalid_state");
  });

  it("context: names the active key and whether the signing host can use it", async () => {
    const row = (rpId: string | null) => ({
      id: "pk1",
      address: "0xabc",
      rpId,
      deployedAt: new Date(),
      createdAt: new Date("2026-12-01T00:00:00Z"),
    });
    signers.findActivePasskeySigner.mockResolvedValueOnce(row(null) as never);
    let c = await keyRegistrationContext({ userId: "user1", fundId: "fund1" });
    expect(c).toMatchObject({
      fundId: "fund1",
      fundName: "Acme",
      fundDomain: "acme.lacaisse.eu",
      rpId: "sign.lacaisse.eu",
      backUrl: "https://acme.lacaisse.eu/accounts",
      activeKey: { rpId: "lacaisse.eu", usableHere: true, deployed: true },
    });
    signers.findActivePasskeySigner.mockResolvedValueOnce(row("other.lacaisse.eu") as never);
    c = await keyRegistrationContext({ userId: "user1", fundId: "fund1" });
    expect(c.activeKey?.usableHere).toBe(false);
    c = await keyRegistrationContext({ userId: "user1", fundId: "fund1" });
    expect(c.activeKey).toBeNull();
  });
});
