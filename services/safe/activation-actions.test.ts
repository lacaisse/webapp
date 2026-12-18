// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The actions take the fund from the session (never from input), ask for a
// step-up where it is due, and validate input before anything runs.

vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("next/cache", () => ({ refresh: vi.fn(), revalidatePath: vi.fn() }));
// The Origin header says something else: it is never the expected origin.
vi.mock("next/headers", () => ({
  headers: async () => new Map([["host", "acme.example.test"], ["origin", "https://evil.example"]]),
}));
const recent = vi.hoisted(() => ({ ok: false }));
vi.mock("@/services/auth/step-up", () => ({
  hasRecentAuth: async () => recent.ok,
  stepUpRequired: async () => (recent.ok ? null : { error: "auth.errors.reauthRequired", code: "reauth_required" }),
}));
vi.mock("@/services/auth/dal", () => ({
  requireFundRole: vi.fn(async () => ({ user: { id: "u1" }, fund: { id: "fund-1", domain: "acme.example.test" }, membership: { role: "ADMIN" } })),
}));
vi.mock("./proposals", () => ({ actingOwnerKind: vi.fn() }));
const service = vi.hoisted(() => ({
  startActivation: vi.fn(async () => ({})),
  activationTransactionId: vi.fn(async () => "act1"),
  approveActivationWithPasskey: vi.fn(async () => ({})),
  prepareActivationSigning: vi.fn(async () => ({ transactionId: "t1" })),
  approveActivationWithServerKey: vi.fn(async () => ({})),
  cancelActivation: vi.fn(async () => {}),
  retryActivation: vi.fn(async () => ({})),
  setPasskeyLost: vi.fn(async () => {}),
}));
vi.mock("./activation", () => service);

import { requireFundRole } from "@/services/auth/dal";
import {
  approveActivationAction,
  approveActivationWithServerKeyAction,
  cancelActivationAction,
  prepareActivationSigningAction,
  retryActivationAction,
  setPasskeyLostAction,
  startActivationAction,
} from "./activation-actions";
import { SafeError } from "./types";

const response = {
  id: "abc", rawId: "abc", type: "public-key",
  response: { clientDataJSON: "abc", authenticatorData: "abc", signature: "abc" },
};

describe("activation actions", () => {
  beforeEach(() => {
    recent.ok = false;
    vi.clearAllMocks();
  });

  it("start, server-key approval and retry need a recent re-authentication", async () => {
    for (const action of [startActivationAction, approveActivationWithServerKeyAction, retryActivationAction]) {
      expect(await action({ safeId: "g1" })).toEqual({ error: "auth.errors.reauthRequired", code: "reauth_required" });
    }
    expect(service.startActivation).not.toHaveBeenCalled();
    expect(service.approveActivationWithServerKey).not.toHaveBeenCalled();
    expect(service.retryActivation).not.toHaveBeenCalled();
    recent.ok = true;
    expect(await startActivationAction({ safeId: "g1" })).toEqual({ ok: true });
    expect(service.startActivation).toHaveBeenCalledWith({ fundId: "fund-1", safeId: "g1", userId: "u1" });
  });

  it("prepare for the signing dialog: fund and user from the session, no step-up", async () => {
    expect(await prepareActivationSigningAction({ safeId: "g1", passkeyId: "pk1" })).toEqual({ ok: true, transactionId: "t1" });
    expect(service.prepareActivationSigning).toHaveBeenCalledWith({ fundId: "fund-1", safeId: "g1", userId: "u1", passkeyId: "pk1", expectedOrigin: "http://acme.example.test" });
    expect(await prepareActivationSigningAction({ safeId: "g1", passkeyId: "" })).toEqual({ error: "fund.safes.errors.not_found" });
  });

  it("the passkey approval is its own step-up; fund and user from the session, origin from the fund's host", async () => {
    expect(await approveActivationAction({ safeId: "g1", passkeyId: "pk1", response })).toEqual({ ok: true });
    expect(requireFundRole).toHaveBeenCalledWith("ADMIN");
    expect(service.approveActivationWithPasskey).toHaveBeenCalledWith(
      expect.objectContaining({ fundId: "fund-1", userId: "u1", passkeyId: "pk1", safeId: "g1", expectedOrigin: "http://acme.example.test" }),
    );
  });

  it("every action asks for the ADMIN role, so a lowered role fails here", async () => {
    recent.ok = true;
    const calls: Array<() => Promise<unknown>> = [
      () => prepareActivationSigningAction({ safeId: "g1", passkeyId: "pk1" }),
      () => startActivationAction({ safeId: "g1" }),
      () => approveActivationAction({ safeId: "g1", passkeyId: "pk1", response }),
      () => approveActivationWithServerKeyAction({ safeId: "g1" }),
      () => retryActivationAction({ safeId: "g1" }),
      () => cancelActivationAction({ safeId: "g1" }),
      () => setPasskeyLostAction({ passkeyId: "pk1", lost: true }),
    ];
    for (const call of calls) {
      vi.mocked(requireFundRole).mockClear();
      await call();
      expect(requireFundRole).toHaveBeenCalledTimes(1);
      expect(requireFundRole).toHaveBeenCalledWith("ADMIN");
    }
  });

  it("bad input runs nothing; service errors become translated texts", async () => {
    expect(await approveActivationAction({ safeId: "g1", passkeyId: "pk1", response: { nope: 1 } })).toEqual({
      error: "fund.safes.errors.invalid_signature",
    });
    expect(service.approveActivationWithPasskey).not.toHaveBeenCalled();
    service.cancelActivation.mockRejectedValueOnce(new SafeError("not_found", "x"));
    expect(await cancelActivationAction({ safeId: "elsewhere" })).toEqual({ error: "fund.safes.errors.not_found" });
    expect(await setPasskeyLostAction({ passkeyId: "pk1", lost: true })).toEqual({ ok: true });
    expect(service.setPasskeyLost).toHaveBeenCalledWith({ fundId: "fund-1", userId: "u1", passkeyId: "pk1", lost: true });
  });

  describe("signing host on (SIGNING_HOST)", () => {
    beforeEach(() => {
      vi.stubEnv("APP_DOMAIN", "example.test");
      vi.stubEnv("SIGNING_HOST", "sign.example.test");
    });
    afterEach(() => vi.unstubAllEnvs());

    it("the two passkey actions answer signing_moved to /t/<activation tx> before any other work", async () => {
      const moved = { error: "fund.safes.errors.signing_moved", code: "signing_moved", signingUrl: "http://sign.example.test:3000/t/act1" };
      expect(await prepareActivationSigningAction({ safeId: "g1", passkeyId: "pk1" })).toEqual(moved);
      expect(await approveActivationAction({ safeId: "g1", passkeyId: "pk1", response })).toEqual(moved);
      expect(service.activationTransactionId).toHaveBeenCalledWith("fund-1", "g1");
      expect(service.prepareActivationSigning).not.toHaveBeenCalled();
      expect(service.approveActivationWithPasskey).not.toHaveBeenCalled();
    });

    it("without an activation transaction the answer still moves (to the host's root)", async () => {
      service.activationTransactionId.mockResolvedValueOnce(null as never);
      expect(await approveActivationAction({ safeId: "g1", passkeyId: "pk1", response })).toMatchObject({
        code: "signing_moved",
        signingUrl: "http://sign.example.test:3000/",
      });
      expect(service.approveActivationWithPasskey).not.toHaveBeenCalled();
    });

    it("the server-key approval, start and the lost mark stay on the fund page", async () => {
      recent.ok = true;
      expect(await approveActivationWithServerKeyAction({ safeId: "g1" })).toEqual({ ok: true });
      expect(await setPasskeyLostAction({ passkeyId: "pk1", lost: true })).toEqual({ ok: true });
    });
  });
});
