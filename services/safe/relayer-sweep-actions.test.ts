// SPDX-License-Identifier: AGPL-3.0-or-later
// The sweep's admin actions: role first, step-up before a run, then the
// core's answer unchanged.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
const requireAdmin = vi.hoisted(() => vi.fn());
vi.mock("@/services/auth/dal", () => ({ requireAdmin }));
const hostType = vi.hoisted(() => ({ value: "apex" }));
vi.mock("@/services/host/server", () => ({ getHostType: async () => hostType.value }));
const stepUp = vi.hoisted(() => vi.fn());
vi.mock("@/services/auth/step-up", () => ({ stepUpRequired: stepUp }));
const core = vi.hoisted(() => ({ sweepPreview: vi.fn(), sweepChain: vi.fn() }));
vi.mock("./relayer-sweep", () => core);

import { relayerSweepPreviewAction, relayerSweepRunAction } from "@/services/safe/relayer-sweep-actions";

const input = { chainId: 100, expectedFrom: "0xa", expectedTo: "0xb" };

beforeEach(() => {
  vi.resetAllMocks();
  hostType.value = "apex";
  requireAdmin.mockResolvedValue({ id: "u1" });
  stepUp.mockResolvedValue(null);
});

describe("not a platform admin", () => {
  it("reaches neither the preview nor a run", async () => {
    requireAdmin.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(relayerSweepPreviewAction()).rejects.toThrow("NEXT_REDIRECT");
    await expect(relayerSweepRunAction(input)).rejects.toThrow("NEXT_REDIRECT");
    expect(stepUp).not.toHaveBeenCalled();
    expect(core.sweepPreview).not.toHaveBeenCalled();
    expect(core.sweepChain).not.toHaveBeenCalled();
  });
});

describe("relayerSweepPreviewAction", () => {
  it("passes the preview through without step-up", async () => {
    core.sweepPreview.mockResolvedValue({ configured: false });
    expect(await relayerSweepPreviewAction()).toEqual({ configured: false });
    expect(stepUp).not.toHaveBeenCalled();
  });

  it("answers a fixed code when it fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    core.sweepPreview.mockRejectedValue(new Error("details"));
    expect(await relayerSweepPreviewAction()).toEqual({ error: "unreadable" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("details");
  });
});

describe("relayerSweepRunAction", () => {
  it("asks for step-up before anything is sent", async () => {
    stepUp.mockResolvedValue({ error: "again", code: "reauth_required" });
    expect(await relayerSweepRunAction(input)).toEqual({ error: "again", code: "reauth_required" });
    expect(core.sweepChain).not.toHaveBeenCalled();
  });

  it("passes only the three fields on, and the answer back", async () => {
    for (const answer of [
      { ok: true, txHash: "0x1", sentWei: "5" },
      { ok: false, code: "not_configured" },
      { ok: false, code: "no_receipt", txHash: "0x1" },
      { ok: false, code: "reverted", txHash: "0x1" },
      { ok: false, code: "replaced", txHash: "0x1" },
    ]) {
      core.sweepChain.mockResolvedValueOnce(answer);
      expect(await relayerSweepRunAction({ ...input, to: "0xc" } as typeof input)).toEqual(answer);
      expect(core.sweepChain).toHaveBeenLastCalledWith(input);
    }
  });

  it.each(["fund", "auth", "sign"])("refuses the %s host before step-up", async (host) => {
    hostType.value = host;
    expect(await relayerSweepRunAction(input)).toEqual({ ok: false, code: "invalid_request" });
    expect(requireAdmin).toHaveBeenCalledOnce();
    expect(stepUp).not.toHaveBeenCalled();
    expect(core.sweepChain).not.toHaveBeenCalled();
  });

  it("refuses a malformed request", async () => {
    for (const bad of [undefined, null, {}, { ...input, chainId: "100" }, { ...input, expectedTo: null }]) {
      expect(await relayerSweepRunAction(bad as never)).toEqual({ ok: false, code: "invalid_request" });
    }
    expect(core.sweepChain).not.toHaveBeenCalled();
  });
});
