// SPDX-License-Identifier: AGPL-3.0-or-later
// The signing dialog's states as rendered (static markup: the repo has no DOM
// test environment) and the signing step itself: a blocked transaction offers
// no Sign button, a ready one signs with the challenge computed here.
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";

import fr from "@/messages/fr.json";
import { challengeForHash } from "@/services/safe/passkey-signature";
import { changeThresholdData } from "@/services/safe/safe-tx";
import { decodeSafeTx, type RawSafeTx } from "@/services/safe/verify/types";

import { decideSigning } from "./decide";
import { signPrepared, SignTxView, type SignTxPrepared, type SignTxViewState } from "./sign-tx-dialog";

const SAFE = getAddress("0x5afe00000000000000000000000000000000cafe");
const raw: RawSafeTx = {
  chainId: 100,
  safeAddress: SAFE,
  to: SAFE,
  value: "0",
  data: changeThresholdData(BigInt(1)),
  operation: 0,
  nonce: 7,
};
const hash = decodeSafeTx(raw).safeTxHash;
const prepared: SignTxPrepared = {
  ok: true,
  key: { credentialId: "Y3JlZA", transports: [], address: SAFE, rpId: "lacaisse.eu" },
  transactionId: "t1",
  raw,
  safeTxHash: hash,
  kind: "CHANGE_THRESHOLD",
  summary: { kind: "CHANGE_THRESHOLD", threshold: 1, previousThreshold: 2 },
  ctx: { tokens: [], orders: [] },
  currentThreshold: 2,
};

function render(state: SignTxViewState) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Europe/Brussels">
      <SignTxView state={state} onClose={() => {}} onSign={() => {}} />
    </NextIntlClientProvider>,
  );
}

describe("SignTxView", () => {
  it("ready: shows the facts with the threshold change and a Sign button", () => {
    const decision = decideSigning({ prepared, shown: { transactionId: "t1" } });
    if (!decision.ok) throw new Error("expected ready");
    const html = render({ step: "ready", prepared, decision, signing: false, error: null });
    expect(html).toContain('data-testid="sign-confirm"');
    expect(html).toContain("2 → 1");
    expect(html).toContain("Affaiblit le Safe");
  });

  it("ready: a Gnosis-only change says so above the facts; a usual one does not", () => {
    const marked: SignTxPrepared = { ...prepared, summary: { ...prepared.summary, scope: "gnosis_only" } as never };
    const decision = decideSigning({ prepared: marked, shown: { transactionId: "t1" } });
    if (!decision.ok) throw new Error("expected ready");
    const html = render({ step: "ready", prepared: marked, decision, signing: false, error: null });
    expect(html).toContain('data-testid="sign-gnosis-only"');
    expect(html).toContain("Gnosis seulement");
    const plain = decideSigning({ prepared, shown: { transactionId: "t1" } });
    if (!plain.ok) throw new Error("expected ready");
    expect(render({ step: "ready", prepared, decision: plain, signing: false, error: null })).not.toContain("sign-gnosis-only");
  });

  it("blocked: a red refusal and no Sign button, also right after a proposal", () => {
    const changed = { ...prepared, raw: { ...raw, nonce: 8 } };
    const decision = decideSigning({ prepared: changed, shown: { transactionId: "t1", safeTxHash: hash } });
    if (decision.ok) throw new Error("expected blocked");
    const html = render({ step: "blocked", prepared: changed, decision });
    expect(html).toContain('data-testid="sign-blocked"');
    expect(html).not.toContain('data-testid="sign-confirm"');
  });

  it("loading and error states offer no Sign button", () => {
    expect(render({ step: "loading" })).not.toContain("sign-confirm");
    expect(render({ step: "error", error: "x" })).not.toContain("sign-confirm");
  });
});

describe("signPrepared", () => {
  const decision = decideSigning({ prepared, shown: { transactionId: "t1" } });
  if (!decision.ok) throw new Error("expected ready");
  const response = { id: "Y3JlZA" } as never;

  it("asks the authenticator for the challenge computed here and submits its answer", async () => {
    const assert = vi.fn<(key: unknown, challenge: string) => Promise<never>>(async () => response);
    const submit = vi.fn(async () => ({ ok: true as const, executed: false, txHash: null }));
    const r = await signPrepared({ prepared, decision, assert, submit });
    expect(assert).toHaveBeenCalledWith(prepared.key, challengeForHash(hash as Hex));
    expect(assert.mock.calls[0]![1]).toBe(decision.challenge);
    expect(submit).toHaveBeenCalledWith({ transactionId: "t1", response });
    expect(r).toEqual({ kind: "outcome", outcome: { kind: "signed", executed: false, txHash: null } });
  });

  it("starts the ceremony synchronously (inside the click) and submits nothing when it fails", async () => {
    let started = false;
    const assert = vi.fn(() => {
      started = true;
      return Promise.reject(new Error("NotAllowedError"));
    });
    const submit = vi.fn();
    const p = signPrepared({ prepared, decision, assert, submit });
    expect(started).toBe(true);
    expect(await p).toMatchObject({ kind: "ceremonyFailed" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("passes on the server's refusal", async () => {
    const r = await signPrepared({
      prepared,
      decision,
      assert: async () => response,
      submit: async () => ({ error: "refused" }),
    });
    expect(r).toEqual({ kind: "outcome", outcome: { kind: "error", error: "refused" } });
  });
});
