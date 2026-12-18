// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PairImpossibleError, SafeError } from "./types";

// The Safe, passkey and team server actions: the expected origin of a
// ceremony comes from the fund's domain (never the Origin header), signing
// sets no cookie, and the actions that change control answer
// reauth_required before writing anything.
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));

const reqHeaders = vi.hoisted(() => ({ value: new Headers() }));
const cookieJar = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => reqHeaders.value,
  cookies: async () => cookieJar,
}));

// The real check refuses a lower role (it redirects); here it throws.
const roleCheck = vi.hoisted(() =>
  vi.fn(async (min: string) => {
    const rank: Record<string, number> = { VIEWER: 0, OPERATOR: 1, ADMIN: 2, OWNER: 3 };
    if (rank[ctx.membership.role] < rank[min]) throw new Error("forbidden");
    return ctx;
  }),
);
const ctx = vi.hoisted(() => ({
  fund: { id: "fund1", name: "Acme", domain: "acme.lacaisse.eu", tokenChainId: 100 },
  user: { id: "user1", email: "a@example.org" },
  membership: { role: "ADMIN" as string },
}));
vi.mock("@/services/auth/dal", () => ({
  requireFundRole: roleCheck,
  requireUser: async () => ctx.user,
  getCurrentSession: vi.fn(),
}));

const REAUTH = { error: "auth.errors.reauthRequired", code: "reauth_required" as const };
const stepUp = vi.hoisted(() => ({
  stepUpRequired: vi.fn(),
  hasRecentAuth: vi.fn(),
  issueRecentAuthProof: vi.fn(),
}));
vi.mock("@/services/auth/step-up", () => stepUp);
vi.mock("@/services/auth/better-auth", () => ({ REQUIRE_EMAIL_VERIFICATION: false }));

const core = vi.hoisted(() => ({ prepareSigning: vi.fn(), submitSignature: vi.fn() }));
vi.mock("./signing-core", () => core);

const signers = vi.hoisted(() => ({
  beginSigningPasskeyRegistration: vi.fn(),
  ensurePasskeySignerDeployed: vi.fn(),
  findActivePasskeySigner: vi.fn(),
  finishSigningPasskeyRegistration: vi.fn(),
  replacementQuorumRisks: vi.fn(),
  activePasskeySignersByUser: vi.fn(),
  checkPasskeySigner: vi.fn(),
}));
vi.mock("./passkey-signers", () => signers);

const proposals = vi.hoisted(() => ({
  actingOwnerKind: vi.fn(),
  archiveSafe: vi.fn(),
  createSafe: vi.fn(),
  proposeMatchOwners: vi.fn(),
  proposeOwnerChange: vi.fn(),
  proposeRejection: vi.fn(),
  proposeTokenTransfer: vi.fn(),
  renameSafe: vi.fn(),
  retryExecution: vi.fn(),
  retrySafeDeployment: vi.fn(),
  signTransaction: vi.fn(),
  unarchiveSafe: vi.fn(),
  withdrawProposal: vi.fn(),
  withdrawRightFor: vi.fn(),
}));
// The action asks withdrawNeedsStepUpFor (a pair: any open side); for a
// single proposal that is withdraw-rule.ts on withdrawRightFor's answer.
const pairStepUp = vi.hoisted(() => ({ value: null as boolean | null }));
vi.mock("./proposals", async () => {
  const { withdrawNeedsStepUp } = await import("./withdraw-rule");
  return {
    ...proposals,
    withdrawNeedsStepUpFor: async (a: unknown) =>
      pairStepUp.value ?? withdrawNeedsStepUp(await proposals.withdrawRightFor(a)),
  };
});
vi.mock("./sync", () => ({ syncSafe: vi.fn() }));
const confirm = vi.hoisted(() => ({ confirmSafeAddress: vi.fn(), readSafeForConfirm: vi.fn() }));
vi.mock("./address-confirm", () => confirm);
vi.mock("./transfers", () => ({ loadSafeTransfers: vi.fn() }));
vi.mock("@/services/token/display-tokens", () => ({ getDisplayTokens: vi.fn(async () => []) }));
vi.mock("./schemas", async (orig) => {
  const real = await orig<typeof import("./schemas")>();
  return { ...real, CreateSafeSchema: { safeParse: (d: unknown) => ({ success: true, data: d }) } };
});

const prisma = vi.hoisted(() => ({
  fundMember: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn(), update: vi.fn(), delete: vi.fn() },
  fundInvite: { deleteMany: vi.fn(), upsert: vi.fn() },
  email: { create: vi.fn() },
  $transaction: vi.fn(),
  fundSafe: { findFirst: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma }));
vi.mock("@/services/email/transactional", () => ({ sendFundInvited: vi.fn() }));
vi.mock("@/services/safe/guardrails", () => ({ safesBlockedByLosingMember: vi.fn(async () => []) }));
vi.mock("@/services/fund/server", () => ({ getFundUrl: (d: string) => `https://${d}`, requireCurrentFund: vi.fn() }));

import {
  changeFundMemberRoleAction,
  inviteFundMemberAction,
  removeFundMemberAction,
  revokeFundInviteAction,
} from "@/services/fund-team/admin-actions";
import {
  archiveSafeAction,
  confirmSafeAddressAction,
  createSafeAction,
  listSafeSignerCandidatesAction,
  matchOwnersAction,
  proposeOwnerChangeAction,
  proposeTransferAction,
  retryExecutionAction,
  retrySafeDeploymentAction,
  unarchiveSafeAction,
  withdrawProposalAction,
} from "./admin-actions";
import {
  deploySigningPasskeyAction,
  finishSigningPasskeyRegistrationAction,
  prepareSigningAction,
  signTransactionWithPasskeyAction,
  startSigningPasskeyRegistrationAction,
} from "./passkey-actions";

const ASSERTION = {
  id: "Y3JlZC0x",
  rawId: "Y3JlZC0x",
  type: "public-key",
  response: { clientDataJSON: "e30", authenticatorData: "AAAA", signature: "AAAA" },
  clientExtensionResults: {},
};
const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  pairStepUp.value = null;
  process.env = { ...savedEnv, APP_DOMAIN: "lacaisse.eu", NODE_ENV: "production" };
  reqHeaders.value = new Headers({ host: "acme.lacaisse.eu", origin: "https://evil.example" });
  ctx.membership.role = "ADMIN";
  stepUp.stepUpRequired.mockResolvedValue(null);
  core.submitSignature.mockResolvedValue({ executed: false, txHash: null });
});

describe("signing actions", () => {
  it("passes the fund's own origin and scope to the core, not the Origin header", async () => {
    const res = await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    expect(res).toEqual({ ok: true, executed: false, txHash: null });
    expect(core.submitSignature).toHaveBeenCalledWith({
      userId: "user1",
      transactionId: "tx1",
      response: expect.objectContaining({ id: "Y3JlZC0x" }),
      expectedOrigin: "https://acme.lacaisse.eu",
      fundId: "fund1",
    });
  });

  it("uses the request's port in dev only when the host is the fund's own", async () => {
    process.env = { ...process.env, APP_DOMAIN: "localhost", NODE_ENV: "development", PORT: "3000" };
    reqHeaders.value = new Headers({ host: "acme.localhost:3456", origin: "http://evil.localhost:3456" });
    await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    expect(core.submitSignature.mock.calls[0][0].expectedOrigin).toBe("http://acme.localhost:3456");
    reqHeaders.value = new Headers({ host: "other.localhost:3456" });
    await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    expect(core.submitSignature.mock.calls[1][0].expectedOrigin).toBe("http://acme.localhost:3000");
  });

  it("keeps a custom domain as stored", async () => {
    ctx.fund.domain = "funds.acme.example";
    try {
      await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
      expect(core.submitSignature.mock.calls[0][0].expectedOrigin).toBe("https://funds.acme.example");
    } finally {
      ctx.fund.domain = "acme.lacaisse.eu";
    }
  });

  it("sets no cookie and mints no proof, whatever the outcome", async () => {
    await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    core.submitSignature.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "invalid_signature" }));
    await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    expect(cookieJar.set).not.toHaveBeenCalled();
    expect(stepUp.issueRecentAuthProof).not.toHaveBeenCalled();
    expect(stepUp.stepUpRequired).not.toHaveBeenCalled();
  });

  it("prepareSigningAction scopes the core to the host's fund", async () => {
    core.prepareSigning.mockResolvedValue({ transactionId: "tx1" });
    expect(await prepareSigningAction({ transactionId: "tx1" })).toEqual({ ok: true, transactionId: "tx1" });
    expect(core.prepareSigning).toHaveBeenCalledWith({
      userId: "user1",
      transactionId: "tx1",
      fundId: "fund1",
      expectedOrigin: "https://acme.lacaisse.eu",
    });
  });
});

describe("signing host on (SIGNING_HOST)", () => {
  beforeEach(() => {
    process.env.SIGNING_HOST = "sign.lacaisse.eu";
  });

  const moved = (url: string) => ({
    error: "fund.safes.errors.signing_moved",
    code: "signing_moved",
    signingUrl: url,
  });

  it("the fund host's signing actions answer signing_moved with the transaction's page there", async () => {
    expect(await prepareSigningAction({ transactionId: "tx1" })).toEqual(moved("https://sign.lacaisse.eu/t/tx1"));
    expect(
      await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION }),
    ).toEqual(moved("https://sign.lacaisse.eu/t/tx1"));
    expect(core.prepareSigning).not.toHaveBeenCalled();
    expect(core.submitSignature).not.toHaveBeenCalled();
  });

  it("registration and replacement answer signing_moved with the fund's key page there", async () => {
    expect(await startSigningPasskeyRegistrationAction({ replace: true })).toEqual(
      moved("https://sign.lacaisse.eu/key/fund1"),
    );
    expect(
      await finishSigningPasskeyRegistrationAction({ challengeId: "a".repeat(32), response: ASSERTION }),
    ).toEqual(moved("https://sign.lacaisse.eu/key/fund1"));
    expect(signers.beginSigningPasskeyRegistration).not.toHaveBeenCalled();
    expect(signers.finishSigningPasskeyRegistration).not.toHaveBeenCalled();
    expect(stepUp.stepUpRequired).not.toHaveBeenCalled();
  });

  it("off: a signing_moved from the core is an ordinary error", async () => {
    process.env.SIGNING_HOST = "";
    core.submitSignature.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "signing_moved" }));
    const res = await signTransactionWithPasskeyAction({ safeId: "safe1", transactionId: "tx1", response: ASSERTION });
    // Off: an unexpected code is an ordinary error.
    expect(res).not.toHaveProperty("signingUrl");
  });
});

describe("step-up before writes", () => {
  beforeEach(() => stepUp.stepUpRequired.mockResolvedValue(REAUTH));

  it("Safe actions that change control answer reauth_required and call nothing", async () => {
    expect(await createSafeAction({} as never)).toEqual(REAUTH);
    expect(await retrySafeDeploymentAction({ safeId: "safe1" })).toEqual(REAUTH);
    expect(await archiveSafeAction({ safeId: "safe1" })).toEqual(REAUTH);
    expect(await deploySigningPasskeyAction()).toEqual(REAUTH);
    expect(await startSigningPasskeyRegistrationAction({ replace: true })).toEqual(REAUTH);
    expect(proposals.createSafe).not.toHaveBeenCalled();
    expect(proposals.retrySafeDeployment).not.toHaveBeenCalled();
    expect(proposals.archiveSafe).not.toHaveBeenCalled();
    expect(signers.ensurePasskeySignerDeployed).not.toHaveBeenCalled();
    expect(signers.findActivePasskeySigner).not.toHaveBeenCalled();
    expect(signers.beginSigningPasskeyRegistration).not.toHaveBeenCalled();
  });

  it("confirming a Safe's address answers reauth_required and seals nothing", async () => {
    const input = { safeId: "safe1", address: "0x1111111111111111111111111111111111111111" };
    expect(await confirmSafeAddressAction(input)).toEqual(REAUTH);
    expect(confirm.confirmSafeAddress).not.toHaveBeenCalled();
    // With a recent sign-in it goes through, as the acting user.
    stepUp.stepUpRequired.mockResolvedValue(null);
    expect(await confirmSafeAddressAction(input)).toEqual({ ok: true });
    expect(confirm.confirmSafeAddress).toHaveBeenCalledWith(
      expect.objectContaining({ fundId: "fund1", safeId: "safe1", userId: "user1", address: input.address }),
    );
  });

  it("an owner change asks a passkey proposer too", async () => {
    proposals.actingOwnerKind.mockResolvedValue("PASSKEY");
    const input = { safeId: "safe1", change: { kind: "CHANGE_THRESHOLD", threshold: 2 } } as const;
    expect(await proposeOwnerChangeAction(input)).toEqual(REAUTH);
    expect(proposals.proposeOwnerChange).not.toHaveBeenCalled();
  });

  it("the retries name the acting user, so the core can require an owner", async () => {
    stepUp.stepUpRequired.mockResolvedValue(null);
    proposals.retryExecution.mockResolvedValue({ executed: false, txHash: null });
    await retrySafeDeploymentAction({ safeId: "safe1" });
    await retryExecutionAction({ safeId: "safe1", transactionId: "tx1" });
    expect(proposals.retrySafeDeployment).toHaveBeenCalledWith({ fundId: "fund1", safeId: "safe1", userId: "user1" });
    expect(proposals.retryExecution).toHaveBeenCalledWith({ fundId: "fund1", transactionId: "tx1", userId: "user1" });
  });

  it("input errors come before step-up", async () => {
    const res = await retrySafeDeploymentAction({ safeId: "" });
    expect(res).not.toEqual(REAUTH);
    expect(stepUp.stepUpRequired).not.toHaveBeenCalled();
  });

  it("actions that grant nothing need none", async () => {
    proposals.unarchiveSafe.mockResolvedValue(undefined);
    proposals.withdrawProposal.mockResolvedValue({ mirrored: false });
    // The proposer withdrawing their own proposal.
    proposals.withdrawRightFor.mockResolvedValue("proposer");
    signers.finishSigningPasskeyRegistration.mockResolvedValue({
      row: { address: "0x1", backupEligible: true, backupState: true },
      deployed: true,
      deployError: null,
    });
    expect(await unarchiveSafeAction({ safeId: "safe1" })).toEqual({ ok: true });
    expect(await withdrawProposalAction({ safeId: "safe1", transactionId: "tx1" })).toEqual({ ok: true, mirrored: false });
    expect(
      await finishSigningPasskeyRegistrationAction({ challengeId: "0".repeat(32), response: { bad: true } }),
    ).toHaveProperty("error");
    prisma.fundInvite.deleteMany.mockResolvedValue({ count: 1 });
    expect(await revokeFundInviteAction({ inviteId: "inv1" })).toEqual({ ok: true });
  });

  it("withdrawing someone else's proposal needs step-up; the proposer's own does not", async () => {
    stepUp.stepUpRequired.mockResolvedValue(REAUTH);
    proposals.withdrawProposal.mockResolvedValue({ mirrored: false });
    for (const right of ["safe_owner", "fund_owner"]) {
      proposals.withdrawRightFor.mockResolvedValue(right);
      expect(await withdrawProposalAction({ safeId: "safe1", transactionId: "tx1" })).toEqual(REAUTH);
    }
    expect(proposals.withdrawProposal).not.toHaveBeenCalled();
    proposals.withdrawRightFor.mockResolvedValue("proposer");
    expect(await withdrawProposalAction({ safeId: "safe1", transactionId: "tx1" })).toEqual({ ok: true, mirrored: false });
  });

  it("a pair: step-up first when any open side needs it, before anything is withdrawn", async () => {
    stepUp.stepUpRequired.mockResolvedValue(REAUTH);
    pairStepUp.value = true; // e.g. proposer on Gnosis, only a Safe owner on Celo
    expect(await withdrawProposalAction({ safeId: "safe1", transactionId: "tx1" })).toEqual(REAUTH);
    expect(proposals.withdrawProposal).not.toHaveBeenCalled();
    stepUp.stepUpRequired.mockResolvedValue(null);
    proposals.withdrawProposal.mockResolvedValue({
      mirrored: false,
      sides: [
        { safeId: "safe1", chainId: 100, transactionId: "tx1", withdrawn: true },
        { safeId: "safe2", chainId: 42220, transactionId: "tx2", withdrawn: true },
      ],
    });
    const res = await withdrawProposalAction({ safeId: "safe1", transactionId: "tx1" });
    expect(res).toMatchObject({ ok: true, sides: [{ withdrawn: true }, { withdrawn: true }] });
  });

  it("replacing below quorum returns the Safes to show", async () => {
    stepUp.stepUpRequired.mockResolvedValue(null);
    const { SafeError } = await import("./types");
    signers.beginSigningPasskeyRegistration.mockRejectedValue(new SafeError("replace_below_quorum", "x"));
    signers.replacementQuorumRisks.mockResolvedValue([{ safeId: "s1", name: "Main", threshold: 2, usableAfter: 1 }]);
    const res = await startSigningPasskeyRegistrationAction({ replace: true });
    expect(res).toMatchObject({ code: "replace_below_quorum", risks: [{ safeId: "s1" }] });
    await startSigningPasskeyRegistrationAction({ replace: true, acknowledgeQuorum: true });
    expect(signers.beginSigningPasskeyRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ acknowledgeQuorum: true, rpID: "lacaisse.eu", replace: true }),
    );
  });

  it("team: inviting ADMIN/OWNER, role changes and removals need step-up; OPERATOR invites do not", async () => {
    prisma.fundMember.findFirst.mockResolvedValue(null);
    expect(await inviteFundMemberAction({ email: "b@example.org", role: "ADMIN" })).toEqual(REAUTH);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    prisma.$transaction.mockResolvedValue({ invite: { id: "i1", token: "t" }, emailId: "e1" });
    expect(await inviteFundMemberAction({ email: "b@example.org", role: "OPERATOR" })).toEqual({ ok: true });

    prisma.fundMember.findFirst.mockResolvedValue({ id: "m2", role: "ADMIN", userId: "user2" });
    expect(await changeFundMemberRoleAction({ membershipId: "m2", role: "OPERATOR" })).toEqual(REAUTH);
    expect(await removeFundMemberAction({ membershipId: "m2" })).toEqual(REAUTH);
    expect(prisma.fundMember.update).not.toHaveBeenCalled();
    expect(prisma.fundMember.delete).not.toHaveBeenCalled();
  });

  it("team: an ADMIN can neither touch an OWNER nor grant OWNER (checked before step-up)", async () => {
    prisma.fundMember.findFirst.mockResolvedValue({ id: "m3", role: "OWNER", userId: "user3" });
    expect(await changeFundMemberRoleAction({ membershipId: "m3", role: "ADMIN" })).toEqual({
      error: "team.errors.cannotModifyOwner",
    });
    expect(await removeFundMemberAction({ membershipId: "m3" })).toEqual({ error: "team.errors.cannotModifyOwner" });
    prisma.fundMember.findFirst.mockResolvedValue({ id: "m2", role: "ADMIN", userId: "user2" });
    expect(await changeFundMemberRoleAction({ membershipId: "m2", role: "OWNER" })).toEqual({
      error: "team.errors.cannotGrantOwner",
    });
    expect(await inviteFundMemberAction({ email: "c@example.org", role: "OWNER" })).toMatchObject({
      error: "team.errors.cannotGrantOwner",
    });
    expect(stepUp.stepUpRequired).not.toHaveBeenCalled();
  });
});

describe("listSafeSignerCandidatesAction", () => {
  it("returns each candidate's key address and its check", async () => {
    prisma.fundMember.findMany.mockResolvedValue([
      { userId: "user1", role: "OWNER", user: { name: "A", email: "a@example.org" } },
      { userId: "user2", role: "ADMIN", user: { name: null, email: "b@example.org" } },
    ]);
    signers.activePasskeySignersByUser.mockResolvedValue(
      new Map([["user1", { address: "0xAbc", createdAt: new Date("2026-12-01T00:00:00Z") }]]),
    );
    signers.checkPasskeySigner.mockResolvedValue({ ok: false, reason: "address" });
    const res = await listSafeSignerCandidatesAction();
    expect(res).toEqual({
      ok: true,
      candidates: [
        {
          userId: "user1",
          name: "A",
          email: "a@example.org",
          role: "OWNER",
          key: { address: "0xAbc", registeredAt: "2026-12-01T00:00:00.000Z", check: { ok: false, reason: "address" } },
        },
        { userId: "user2", name: null, email: "b@example.org", role: "ADMIN", key: null },
      ],
    });
  });
});

describe("Celo pairs in the actions (lc3)", () => {
  it("matchOwnersAction: step-up first, then the core with the host's fund", async () => {
    stepUp.stepUpRequired.mockResolvedValue(REAUTH);
    roleCheck.mockClear();
    expect(await matchOwnersAction({ safeId: "safe1" })).toEqual(REAUTH);
    expect(roleCheck).toHaveBeenCalledWith("ADMIN");
    expect(proposals.proposeMatchOwners).not.toHaveBeenCalled();
    stepUp.stepUpRequired.mockResolvedValue(null);
    proposals.proposeMatchOwners.mockResolvedValue({
      transactionId: "t1", safeTxHash: "0x01", executed: false, txHash: null, awaitingSignature: true,
    });
    expect(await matchOwnersAction({ safeId: "safe1", pairId: "x" } as never)).toMatchObject({ ok: true, transactionId: "t1" });
    expect(proposals.proposeMatchOwners).toHaveBeenCalledWith({ fund: ctx.fund, safeId: "safe1", userId: "user1" });
  });

  it("an owner change returns every side; a reject reports the sides it could not reject", async () => {
    stepUp.stepUpRequired.mockResolvedValue(null);
    const pair = [
      { safeId: "g", transactionId: "t1", chainId: 100, safeTxHash: "0x01", executed: false, awaitingSignature: true },
      { safeId: "c", transactionId: "t2", chainId: 42220, safeTxHash: "0x02", executed: false, awaitingSignature: true },
    ];
    proposals.proposeOwnerChange.mockResolvedValue({ ...pair[0], txHash: null, pair });
    const res = await proposeOwnerChangeAction({ safeId: "g", change: { kind: "CHANGE_THRESHOLD", threshold: 2 } } as never);
    expect(res).toMatchObject({ ok: true, transactionId: "t1", pair });
    // pairId is not an input: the core gets the parsed input only.
    expect(proposals.proposeOwnerChange.mock.calls[0][0].input).not.toHaveProperty("pairId");
  });

  it("Gnosis only: same role and step-up; the core gets the flag and answers which pair problem", async () => {
    const input = { safeId: "g", change: { kind: "CHANGE_THRESHOLD", threshold: 2 }, gnosisOnly: true } as const;
    // Missing step-up: nothing proposed.
    stepUp.stepUpRequired.mockResolvedValue(REAUTH);
    expect(await proposeOwnerChangeAction(input)).toEqual(REAUTH);
    expect(proposals.proposeOwnerChange).not.toHaveBeenCalled();
    // A role below ADMIN: refused before anything.
    stepUp.stepUpRequired.mockResolvedValue(null);
    ctx.membership.role = "OPERATOR";
    await expect(proposeOwnerChangeAction(input)).rejects.toThrow("forbidden");
    expect(proposals.proposeOwnerChange).not.toHaveBeenCalled();
    ctx.membership.role = "ADMIN";
    // Only `true` is a flag.
    expect(await proposeOwnerChangeAction({ ...input, gnosisOnly: "yes" } as never)).toHaveProperty("error");
    expect(proposals.proposeOwnerChange).not.toHaveBeenCalled();
    // The pair is impossible: the reason travels to the dialog.
    for (const reason of ["chains_differ", "celo_unreadable", "celo_signer"] as const) {
      proposals.proposeOwnerChange.mockRejectedValueOnce(new PairImpossibleError(reason, "no pair"));
      expect(await proposeOwnerChangeAction({ safeId: "g", change: input.change })).toEqual({
        error: "fund.safes.errors.pair_impossible",
        code: "pair_impossible",
        reason,
      });
    }
    // The pair became possible: back to the pair.
    proposals.proposeOwnerChange.mockRejectedValueOnce(new SafeError("pair_possible", "pair now"));
    expect(await proposeOwnerChangeAction(input)).toEqual({ error: "fund.safes.errors.pair_possible", code: "pair_possible" });
    expect(proposals.proposeOwnerChange.mock.calls.at(-1)![0].input).toMatchObject({ gnosisOnly: true });
    // Any other refusal is a plain error.
    proposals.proposeOwnerChange.mockRejectedValueOnce(new SafeError("rules_spare_owner", "rules"));
    expect(await proposeOwnerChangeAction(input)).toEqual({ error: "fund.safes.errors.rules_spare_owner" });
  });

  it("withdraw reports each side; a pair refused whole is one error", async () => {
    const sides = [
      { safeId: "g", chainId: 100, transactionId: "t1", withdrawn: false },
      { safeId: "c", chainId: 42220, transactionId: "t2", withdrawn: true },
    ];
    proposals.withdrawProposal.mockResolvedValue({ mirrored: false, sides });
    expect(await withdrawProposalAction({ safeId: "g", transactionId: "t1" })).toEqual({ ok: true, mirrored: false, sides });
    const { SafeError } = await import("./types");
    proposals.withdrawProposal.mockRejectedValue(new SafeError("withdraw_signed", "x"));
    expect(await withdrawProposalAction({ safeId: "g", transactionId: "t1" })).toEqual({
      error: "fund.safes.errors.withdraw_signed",
    });
  });

  it("a send from a Celo Safe: the fund token is refused before anything; the Safe is the host fund's", async () => {
    stepUp.stepUpRequired.mockResolvedValue(null);
    prisma.fundSafe.findFirst.mockResolvedValue({ chainId: 42220 });
    const input = { safeId: "c", recipient: "0x9999999999999999999999999999999999999999", amount: "1" };
    expect(await proposeTransferAction({ ...input, token: "fund" } as never)).toEqual({
      error: "fund.safes.errors.unsupported_chain",
    });
    expect(prisma.fundSafe.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "c", fundId: "fund1" }) }),
    );
    prisma.fundSafe.findFirst.mockResolvedValue(null);
    expect(await proposeTransferAction({ ...input, token: "native" } as never)).toEqual({ error: "fund.safes.errors.not_found" });
    expect(proposals.proposeTokenTransfer).not.toHaveBeenCalled();
  });
});
