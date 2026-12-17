// SPDX-License-Identifier: AGPL-3.0-or-later
// The signing host's key actions: the signing host only, a session, a
// valid fund id, step-up before any work, then the core's answer.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
const hostType = vi.hoisted(() => ({ value: "sign" }));
vi.mock("@/services/host/server", () => ({ getHostType: async () => hostType.value }));
const user = vi.hoisted(() => ({ value: { id: "u1" } as { id: string } | null }));
vi.mock("@/services/auth/dal", () => ({ getCurrentUser: async () => user.value }));
const stepUp = vi.hoisted(() => vi.fn());
vi.mock("@/services/safe/action-helpers", () => ({
  requireStepUp: stepUp,
  errorFor: (_t: unknown, e: { code?: string }) => `error:${e.code ?? "unknown"}`,
}));
const core = vi.hoisted(() => ({
  deployKeySigner: vi.fn(),
  startKeyRegistration: vi.fn(),
  keyReplacementRisks: vi.fn(),
  origin: "https://sign.example.org" as string | null,
}));
vi.mock("@/services/safe/signing-core", () => ({
  deployKeySigner: core.deployKeySigner,
  signingHostOrigin: () => core.origin,
  prepareSigning: vi.fn(),
  submitSignature: vi.fn(),
  startKeyRegistration: core.startKeyRegistration,
  finishKeyRegistration: vi.fn(),
  keyReplacementRisks: core.keyReplacementRisks,
}));

import { deployHostSigningKeyAction, startHostKeyRegistrationAction } from "@/services/safe/signing-host-actions";
import { SafeError } from "@/services/safe/types";

beforeEach(() => {
  vi.clearAllMocks();
  hostType.value = "sign";
  user.value = { id: "u1" };
  core.origin = "https://sign.example.org";
  stepUp.mockResolvedValue(null);
  core.deployKeySigner.mockResolvedValue({ address: "0xabc" });
  core.startKeyRegistration.mockResolvedValue({ challengeId: "c1", options: { challenge: "x" } });
  core.keyReplacementRisks.mockResolvedValue([]);
});

describe("deployHostSigningKeyAction", () => {
  it("deploys after step-up and answers the address", async () => {
    await expect(deployHostSigningKeyAction({ fundId: "f1" })).resolves.toEqual({ ok: true, address: "0xabc" });
    expect(stepUp).toHaveBeenCalledOnce();
    expect(core.deployKeySigner).toHaveBeenCalledWith({ userId: "u1", fundId: "f1" });
  });

  it("asks for step-up first and does nothing else", async () => {
    stepUp.mockResolvedValueOnce({ error: "again", code: "reauth_required" });
    await expect(deployHostSigningKeyAction({ fundId: "f1" })).resolves.toEqual({ error: "again", code: "reauth_required" });
    expect(core.deployKeySigner).not.toHaveBeenCalled();
  });

  it("is not_found off the signing host or with the host off", async () => {
    hostType.value = "fund";
    expect(await deployHostSigningKeyAction({ fundId: "f1" })).toMatchObject({ code: "not_found" });
    hostType.value = "sign";
    core.origin = null;
    expect(await deployHostSigningKeyAction({ fundId: "f1" })).toMatchObject({ code: "not_found" });
    expect(stepUp).not.toHaveBeenCalled();
    expect(core.deployKeySigner).not.toHaveBeenCalled();
  });

  it("is unauthenticated without a session", async () => {
    user.value = null;
    expect(await deployHostSigningKeyAction({ fundId: "f1" })).toMatchObject({ code: "unauthenticated" });
    expect(core.deployKeySigner).not.toHaveBeenCalled();
  });

  it("refuses a malformed fund id before step-up", async () => {
    expect(await deployHostSigningKeyAction({ fundId: "../x" })).toMatchObject({ code: "not_found" });
    expect(stepUp).not.toHaveBeenCalled();
  });

  it("passes the core's refusal on with its code (membership, no key, failed deployment)", async () => {
    for (const c of ["not_found", "passkey_missing", "relayer_failed"] as const) {
      core.deployKeySigner.mockRejectedValueOnce(new SafeError(c, "x"));
      expect(await deployHostSigningKeyAction({ fundId: "f1" })).toEqual({ error: `error:${c}`, code: c });
    }
  });
});

describe("startHostKeyRegistrationAction", () => {
  it("asks for step-up before starting a registration", async () => {
    stepUp.mockResolvedValueOnce({ error: "again", code: "reauth_required" });
    await expect(startHostKeyRegistrationAction({ fundId: "f1", replace: true })).resolves.toEqual({
      error: "again",
      code: "reauth_required",
    });
    expect(core.startKeyRegistration).not.toHaveBeenCalled();
  });

  it("starts after step-up, acknowledging the quorum only when asked to", async () => {
    await expect(startHostKeyRegistrationAction({ fundId: "f1", replace: true })).resolves.toMatchObject({
      ok: true,
      challengeId: "c1",
    });
    expect(stepUp).toHaveBeenCalledOnce();
    expect(core.startKeyRegistration).toHaveBeenLastCalledWith({
      userId: "u1",
      fundId: "f1",
      replace: true,
      acknowledgeQuorum: false,
    });
    await startHostKeyRegistrationAction({ fundId: "f1", replace: true, acknowledgeQuorum: true });
    expect(core.startKeyRegistration).toHaveBeenLastCalledWith(expect.objectContaining({ acknowledgeQuorum: true }));
  });

  it("answers replace_below_quorum with the Safes", async () => {
    core.startKeyRegistration.mockRejectedValueOnce(new SafeError("replace_below_quorum", "x"));
    core.keyReplacementRisks.mockResolvedValueOnce([{ safeId: "s1", name: "n", address: "0x5a", threshold: 2, usableAfter: 1 }]);
    expect(await startHostKeyRegistrationAction({ fundId: "f1", replace: true })).toMatchObject({
      code: "replace_below_quorum",
      risks: [{ safeId: "s1", address: "0x5a" }],
    });
  });

  it("is not_found off the signing host, before step-up", async () => {
    hostType.value = "fund";
    expect(await startHostKeyRegistrationAction({ fundId: "f1" })).toMatchObject({ code: "not_found" });
    expect(stepUp).not.toHaveBeenCalled();
  });
});
