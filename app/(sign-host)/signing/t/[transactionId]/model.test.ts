// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import { describe, expect, it, vi } from "vitest";

import { challengeForHash } from "@/services/safe/passkey-signature";

import { canRetry, decide, displayContext, emailLabels, emailsInTx, problemFor, signOnHost } from "./model";
import { addOwnerTx, BOB, KEY_ADDR, transferTx, TYPED } from "./test-fixtures";

const RESPONSE = { id: "cred-1", rawId: "cred-1" } as unknown as AuthenticationResponseJSON;

describe("problemFor", () => {
  it.each([
    ["not_found", "notFound"],
    ["already_signed", "alreadySigned"],
    ["invalid_state", "notPending"],
    ["passkey_missing", "noKey"],
    ["signing_key_elsewhere", "keyElsewhere"],
    ["address_mismatch", "addressMismatch"],
    ["signer_mismatch", "keyInvalid"],
    ["relayer_failed", "unavailable"],
    ["tx_mismatch", "serverBlocked"],
    ["unauthenticated", "error"],
    [undefined, "error"],
  ])("%s -> %s", (code, problem) => {
    expect(problemFor(code)).toBe(problem);
  });

  it("offers a retry only where another answer is possible", () => {
    expect(canRetry("network")).toBe(true);
    expect(canRetry("unavailable")).toBe(true);
    expect(canRetry("notFound")).toBe(false);
    expect(canRetry("alreadySigned")).toBe(false);
    expect(canRetry("serverBlocked")).toBe(false);
  });
});

describe("decide (the browser's check)", () => {
  it("is ready for a transaction whose fields hash to the server's hash", () => {
    const s = decide("tx1", transferTx);
    expect(s.kind).toBe("ready");
    if (s.kind !== "ready") return;
    expect(s.decision.challenge).toBe(challengeForHash(transferTx.safeTxHash as `0x${string}`));
  });

  it("blocks when the server's hash is not the hash of the fields", () => {
    const s = decide("tx1", { ...transferTx, safeTxHash: addOwnerTx.safeTxHash });
    expect(s.kind).toBe("blocked");
    if (s.kind === "blocked") expect(s.decision.reason).toBe("hash");
  });

  it("blocks when the calls do not match the proposal", () => {
    const s = decide("tx1", { ...transferTx, summary: { ...transferTx.summary!, amount: "1" } as never });
    expect(s.kind).toBe("blocked");
    if (s.kind === "blocked") expect(s.decision.reason).toBe("check");
  });

  it("blocks an answer for another transaction than the one in the address", () => {
    const s = decide("other", transferTx);
    expect(s.kind).toBe("blocked");
    if (s.kind === "blocked") expect(s.decision.reason).toBe("changed");
  });
});

describe("displayContext", () => {
  it("drops token symbols (typed by admins) but keeps decimals and the native coin", () => {
    const shown = displayContext(transferTx.ctx);
    expect(JSON.stringify(shown)).not.toContain(TYPED.symbol);
    expect(shown.tokens.find((t) => t.address !== null)?.decimals).toBe(6);
    expect(shown.tokens.find((t) => t.address === null)?.symbol).toBe("xDAI");
  });
});

describe("emailsInTx and emailLabels", () => {
  const member = { email: "member@example.org", replaced: false };
  const bob = { email: "bob@example.org", replaced: true };
  const emails = { [KEY_ADDR.toLowerCase()]: member, [BOB.toLowerCase()]: bob };
  const text = (e: { email: string; replaced: boolean }) => (e.replaced ? `${e.email} (replaced)` : e.email);

  it("keeps only addresses that occur in the transaction (what the server sends)", () => {
    expect(emailsInTx(addOwnerTx.raw, emails)).toEqual({ [KEY_ADDR.toLowerCase()]: member });
    expect(emailsInTx(transferTx.raw, emails)).toEqual({ [BOB.toLowerCase()]: bob });
  });

  it("words the labels, a replaced key as such", () => {
    expect(emailLabels(addOwnerTx.raw, emails, text)).toEqual({ [KEY_ADDR.toLowerCase()]: "member@example.org" });
    expect(emailLabels(transferTx.raw, emails, text)).toEqual({ [BOB.toLowerCase()]: "bob@example.org (replaced)" });
  });

  it("is empty when no address occurs", () => {
    expect(emailLabels(transferTx.raw, { [KEY_ADDR.toLowerCase()]: member }, text)).toEqual({});
  });
});

describe("signOnHost", () => {
  it("signs the challenge computed in the browser and starts the ceremony before any await", async () => {
    const order: string[] = [];
    const assert = vi.fn((_key, challenge: string) => {
      order.push(`assert:${challenge}`);
      return Promise.resolve(RESPONSE);
    });
    const submit = vi.fn(async () => {
      order.push("submit");
      return { ok: true as const, executed: false, txHash: null, backUrl: transferTx.backUrl };
    });
    const ready = decide("tx1", transferTx);
    if (ready.kind !== "ready") throw new Error("not ready");
    const p = signOnHost({ tx: transferTx, challenge: ready.decision.challenge, assert, submit });
    expect(order).toEqual([`assert:${ready.decision.challenge}`]);
    const out = await p;
    expect(out).toEqual({ kind: "result", res: { ok: true, executed: false, txHash: null, backUrl: transferTx.backUrl } });
    expect(assert).toHaveBeenCalledWith(transferTx.key, ready.decision.challenge);
    expect(submit).toHaveBeenCalledWith({ transactionId: "tx1", response: RESPONSE });
  });

  it("reports a closed prompt without submitting", async () => {
    const err = Object.assign(new Error("closed"), { name: "NotAllowedError" });
    const submit = vi.fn();
    const out = await signOnHost({ tx: transferTx, challenge: "c", assert: () => Promise.reject(err), submit });
    expect(out).toEqual({ kind: "ceremonyFailed", error: err });
    expect(submit).not.toHaveBeenCalled();
  });

  it("reports a network failure when the submission does not come back", async () => {
    const out = await signOnHost({
      tx: transferTx,
      challenge: "c",
      assert: () => Promise.resolve(RESPONSE),
      submit: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    expect(out).toEqual({ kind: "network" });
  });
});
