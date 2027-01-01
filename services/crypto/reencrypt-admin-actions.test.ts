// SPDX-License-Identifier: AGPL-3.0-or-later
// The re-encryption actions: platform admin only, step-up before a run, at
// most five batches per run, and the step's outcome passed on.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
const requireAdmin = vi.hoisted(() => vi.fn());
vi.mock("@/services/auth/dal", () => ({ requireAdmin }));
const stepUp = vi.hoisted(() => vi.fn());
vi.mock("@/services/auth/step-up", () => ({ stepUpRequired: stepUp }));
const core = vi.hoisted(() => ({ reencryptStatus: vi.fn(), reencryptStep: vi.fn() }));
vi.mock("@/services/crypto/reencrypt", () => core);

import { reencryptRunAction, reencryptStatusAction } from "@/services/crypto/reencrypt-admin-actions";

const status = {
  target: "APP_CRED_KEY",
  promoted: false,
  problem: null,
  onTarget: 3,
  remaining: 0,
  failed: 0,
  skippedSeals: 0,
};
const more = { kind: "ok", done: false, reencrypted: 50, remaining: 1, skippedSeals: 0 };
const done = { kind: "ok", done: true, reencrypted: 1, remaining: 0, skippedSeals: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  requireAdmin.mockResolvedValue({ id: "u1" });
  stepUp.mockResolvedValue(null);
  core.reencryptStatus.mockResolvedValue(status);
  core.reencryptStep.mockResolvedValue(done);
});

describe("not a platform admin", () => {
  it.each([reencryptStatusAction, reencryptRunAction])("%o redirects and reads nothing", async (action) => {
    requireAdmin.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(action()).rejects.toThrow("NEXT_REDIRECT");
    expect(core.reencryptStatus).not.toHaveBeenCalled();
    expect(core.reencryptStep).not.toHaveBeenCalled();
  });
});

describe("reencryptStatusAction", () => {
  it("answers the status without step-up", async () => {
    await expect(reencryptStatusAction()).resolves.toEqual({ ok: true, status });
    expect(stepUp).not.toHaveBeenCalled();
    expect(core.reencryptStep).not.toHaveBeenCalled();
  });

  it("answers a sentence when the status cannot be read", async () => {
    core.reencryptStatus.mockRejectedValue(new Error("db"));
    await expect(reencryptStatusAction()).resolves.toEqual({ error: "unreadable" });
  });
});

describe("reencryptRunAction", () => {
  it("asks for step-up and moves nothing", async () => {
    stepUp.mockResolvedValue({ error: "again", code: "reauth_required" });
    await expect(reencryptRunAction()).resolves.toEqual({ error: "again", code: "reauth_required" });
    expect(core.reencryptStep).not.toHaveBeenCalled();
  });

  it("calls the step until done", async () => {
    core.reencryptStep.mockResolvedValueOnce(more).mockResolvedValueOnce(more);
    await expect(reencryptRunAction()).resolves.toEqual({ ok: true, outcome: "done", status });
    expect(core.reencryptStep).toHaveBeenCalledTimes(3);
  });

  it("stops after five steps", async () => {
    core.reencryptStep.mockResolvedValue(more);
    await expect(reencryptRunAction()).resolves.toMatchObject({ outcome: "more" });
    expect(core.reencryptStep).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["failed", { kind: "failed", remaining: 2, failed: 1 }],
    ["conflict", { kind: "conflict", remaining: 2 }],
    ["misconfigured", { kind: "misconfigured" }],
  ])("passes %s through and stops", async (outcome, step) => {
    core.reencryptStep.mockResolvedValue(step);
    await expect(reencryptRunAction()).resolves.toMatchObject({ ok: true, outcome });
    expect(core.reencryptStep).toHaveBeenCalledOnce();
  });

  it("answers a sentence when a step throws", async () => {
    core.reencryptStep.mockRejectedValue(new Error("db"));
    await expect(reencryptRunAction()).resolves.toEqual({ error: "admin.credentials.runError" });
  });
});
