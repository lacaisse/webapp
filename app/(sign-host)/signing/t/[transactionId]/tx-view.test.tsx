// SPDX-License-Identifier: AGPL-3.0-or-later
// Every state of `/t/<id>`, rendered to static markup (the repo has no DOM
// test environment): what is shown, which buttons exist, and that nothing a
// fund's admins could have typed reaches the page.
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import en from "@/messages/en.json";

import { decide, type KeyEmails, type Problem } from "./model";
import { addOwnerTx, BOB, hashOf, KEY_ADDR, SAFE, TOKEN, transferTx, TYPED } from "./test-fixtures";
import { TxView, type TxState } from "./tx-view";

const noop = () => {};

function render(state: TxState, emails: KeyEmails = {}) {
  return unescape(renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Brussels">
      <TxView state={state} emails={emails} onSign={noop} onRetry={noop} />
    </NextIntlClientProvider>,
  ));
}

// Text as written in the messages (the markup escapes quotes).
function unescape(html: string) {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

const hasSign = (html: string) => html.includes('data-testid="sign-confirm"');

function expectNoTypedText(html: string) {
  for (const s of Object.values(TYPED)) expect(html).not.toContain(s);
}

describe("TxView", () => {
  it("checking: says the browser is checking, no Sign button", () => {
    const html = render({ kind: "checking" });
    expect(html).toContain(en.signing.tx.checking);
    expect(hasSign(html)).toBe(false);
  });

  it("ready: every fact from the raw fields, the browser's hash and a Sign button", () => {
    const state = decide("tx1", transferTx);
    expect(state.kind).toBe("ready");
    const html = render(state);
    expect(html).toContain("Sign transaction #7");
    expect(html).toContain("fund.example.org");
    expect(html).toContain(BOB);
    expect(html).toContain(TOKEN);
    expect(html).toContain(SAFE);
    expect(html).toContain("12.5");
    expect(html).toContain("12500000");
    expect(html).toContain(transferTx.safeTxHash);
    expect(html).toContain("Gnosis");
    expect(hasSign(html)).toBe(true);
    expect(html).toContain(transferTx.backUrl);
    expectNoTypedText(html);
  });

  it("ready: no admin-typed text anywhere, also for an owner change with labels in the proposal", () => {
    const state = decide("tx2", addOwnerTx);
    expect(state.kind).toBe("ready");
    const html = render(state, { [KEY_ADDR.toLowerCase()]: { email: "member@example.org", replaced: false } });
    expectNoTypedText(html);
    // the member's own email next to the address derived from their key
    expect(html).toContain("member@example.org");
    expect(html).toContain(KEY_ADDR);
    expect(html).toContain(en.signing.tx.emailHint);
  });

  it("ready, signing: the button is busy", () => {
    const state = decide("tx1", transferTx);
    if (state.kind !== "ready") throw new Error();
    const html = render({ ...state, signing: true });
    expect(html).toContain(en.signing.tx.signing);
    expect(html).toMatch(/data-testid="sign-confirm"[^>]*disabled=""|disabled=""[^>]*data-testid="sign-confirm"/);
  });

  it("ready, prompt cancelled: says nothing was signed, Sign stays", () => {
    const state = decide("tx1", transferTx);
    if (state.kind !== "ready") throw new Error();
    const html = render({ ...state, notice: { kind: "cancelled" } });
    expect(html).toContain(en.signing.tx.cancelled);
    expect(hasSign(html)).toBe(true);
  });

  it("ready, ceremony error: shown as an alert, Sign stays", () => {
    const state = decide("tx1", transferTx);
    if (state.kind !== "ready") throw new Error();
    const html = render({ ...state, notice: { kind: "error", message: "The passkey did not sign." } });
    expect(html).toContain('role="alert"');
    expect(hasSign(html)).toBe(true);
  });

  it("blocked (browser check): the reason, the facts, no Sign button", () => {
    const state = decide("tx1", { ...transferTx, safeTxHash: addOwnerTx.safeTxHash });
    expect(state.kind).toBe("blocked");
    const html = render(state);
    expect(html).toContain('role="alert"');
    expect(html).toContain(en.fund.safes.verify.dialog.blockedTitle);
    expect(html).toContain(en.fund.safes.verify.dialog.blocked.hash);
    expect(html).toContain(BOB);
    expect(hasSign(html)).toBe(false);
    expectNoTypedText(html);
  });

  it("blocked (calls differ from the proposal): names the reason", () => {
    const state = decide("tx1", { ...transferTx, summary: { ...transferTx.summary!, recipient: TOKEN } as never });
    const html = render(state);
    expect(html).toContain(en.fund.safes.verify.reasons.recipient);
    expect(hasSign(html)).toBe(false);
  });

  it("signed and waiting for others", () => {
    const html = render({
      kind: "done",
      executed: false,
      txHash: null,
      backUrl: transferTx.backUrl,
      fundDomain: "fund.example.org",
      chainId: 100,
    });
    expect(html).toContain('role="status"');
    expect(html).toContain(en.signing.tx.signed.title);
    expect(html).toContain("Back to fund.example.org");
    expect(hasSign(html)).toBe(false);
  });

  it("executed, with the network transaction hash", () => {
    const txHash = `0x${"ab".repeat(32)}`;
    const html = render({
      kind: "done",
      executed: true,
      txHash,
      backUrl: transferTx.backUrl,
      fundDomain: "fund.example.org",
      chainId: 100,
    });
    expect(html).toContain(en.signing.tx.executed.title);
    expect(html).toContain(txHash);
    expect(html).toContain("gnosisscan.io/tx/");
    expect(html).toContain(transferTx.backUrl);
  });

  const problems: [Problem, string, boolean][] = [
    ["notFound", en.signing.tx.states.notFound.title, false],
    ["alreadySigned", en.signing.tx.states.alreadySigned.title, false],
    ["notPending", en.signing.tx.states.notPending.title, false],
    ["noKey", en.signing.tx.states.noKey.title, false],
    ["keyElsewhere", en.signing.tx.states.keyElsewhere.title, false],
    ["addressMismatch", en.signing.tx.states.addressMismatch.title, false],
    ["keyInvalid", en.signing.tx.states.keyInvalid.title, false],
    ["unavailable", en.signing.tx.states.unavailable.title, true],
    ["serverBlocked", en.signing.tx.blocked.title, false],
    ["network", en.signing.common.networkTitle, true],
    ["error", en.signing.common.errorTitle, true],
  ];
  it.each(problems)("problem %s: its own heading, no Sign button, retry=%s", (problem, title, retry) => {
    const html = render({ kind: "problem", problem, message: "Server text." });
    expect(html).toContain(title);
    expect(hasSign(html)).toBe(false);
    expect(html.includes(en.signing.common.retry)).toBe(retry);
    expect(html).toContain(en.signing.common.backGeneric);
  });

  it("errors are announced (role=alert); already signed is not an error", () => {
    expect(render({ kind: "problem", problem: "notFound" })).toContain('role="alert"');
    expect(render({ kind: "problem", problem: "network" })).toContain('role="alert"');
    expect(render({ kind: "problem", problem: "alreadySigned" })).not.toContain('role="alert"');
  });

  it("a problem after the transaction was shown keeps the way back", () => {
    const html = render({
      kind: "problem",
      problem: "network",
      back: { url: transferTx.backUrl, domain: "fund.example.org" },
    });
    expect(html).toContain(transferTx.backUrl);
    expect(html).not.toContain(en.signing.common.backGeneric);
  });

  it("not found and no access give the same answer (one state for both codes)", () => {
    // signing-core answers not_found for both; the page has one text for it.
    const html = render({ kind: "problem", problem: "notFound" });
    expect(html).toContain(en.signing.tx.states.notFound.body);
  });

  it("no inline style attribute (the signing host's CSP forbids them)", () => {
    const ready = decide("tx1", transferTx);
    for (const s of [ready, decide("tx1", { ...transferTx, safeTxHash: addOwnerTx.safeTxHash })]) {
      expect(render(s)).not.toMatch(/\sstyle="/);
    }
  });
});

describe("done: the other side of a Gnosis + Celo pair", () => {
  const done = (over: Partial<Extract<TxState, { kind: "done" }>> = {}): TxState => ({
    kind: "done",
    executed: false,
    txHash: null,
    backUrl: transferTx.backUrl,
    fundDomain: "fund.example.org",
    chainId: 100,
    ...over,
  });

  it("links to the Celo side when the server named one", () => {
    const html = render(done({ next: { url: "https://sign.example.org/t/tx2", chainId: 42220 } }));
    expect(html).toContain('data-testid="signing-next-side"');
    expect(html).toContain(en.signing.tx.next.celo);
    expect(html).toContain(en.signing.tx.next.body);
    expect(html).toContain('href="https://sign.example.org/t/tx2"');
  });

  it("names Gnosis for the Gnosis side, also after an execution", () => {
    const html = render(done({ executed: true, chainId: 42220, next: { url: "https://sign.example.org/t/tx1", chainId: 100 } }));
    expect(html).toContain(en.signing.tx.next.gnosis);
    expect(html).toContain('href="https://sign.example.org/t/tx1"');
  });

  it("shows nothing without a next side, or for a link that is not a signing page", () => {
    expect(render(done())).not.toContain("signing-next-side");
    expect(render(done({ next: null }))).not.toContain("signing-next-side");
    for (const url of ["javascript:alert(1)", "https://sign.example.org/key/f1", "https://sign.example.org/t/tx2?x=1", "/t/tx2", "https://u:p@sign.example.org/t/tx2"]) {
      expect(render(done({ next: { url, chainId: 42220 } })), url).not.toContain("signing-next-side");
    }
  });
});

describe("Celo on the signing page", () => {
  const celoRaw = { ...transferTx.raw, chainId: 42220, to: BOB, value: "1500000000000000000", data: "0x" as const };
  const celoSend = {
    ...transferTx,
    raw: celoRaw,
    safeTxHash: hashOf(celoRaw),
    summary: { kind: "TOKEN_TRANSFER" as const, amount: "1.5", recipient: BOB, recipientLabel: TYPED.label, token: "native" as const, symbol: "CELO", contract: null },
    ctx: { tokens: [{ key: "native", address: null, symbol: TYPED.symbol, decimals: 18 }], orders: [] },
  };

  it("a CELO send: the network named Celo (42220), CELO as the coin, the Celo explorer", () => {
    const state = decide("tx1", celoSend);
    expect(state.kind).toBe("ready");
    const html = render(state);
    expect(html).toContain("Celo");
    expect(html).toContain("42220");
    expect(html).toContain("1.5 CELO");
    expect(html).toContain("celoscan.io/address/");
    expect(html).not.toContain("gnosisscan.io");
    expect(html).not.toContain("xDAI");
    expectNoTypedText(html);
  });

  it("an executed Celo transaction links to the Celo explorer", () => {
    const txHash = `0x${"cd".repeat(32)}`;
    const html = render({ kind: "done", executed: true, txHash, backUrl: transferTx.backUrl, fundDomain: "fund.example.org", chainId: 42220 });
    expect(html).toContain(`celoscan.io/tx/${txHash}`);
  });

  it("a Gnosis-only owner change carries the fixed warning, never typed text", () => {
    const tx = { ...addOwnerTx, summary: { ...addOwnerTx.summary, scope: "gnosis_only" } as never };
    const state = decide("tx2", tx);
    expect(state.kind).toBe("ready");
    const html = render(state);
    expect(html).toContain('data-testid="signing-gnosis-only"');
    expect(html).toContain(en.fund.safes.verify.dialog.gnosisOnlyTitle);
    expect(html).toContain(en.fund.safes.verify.dialog.gnosisOnlyBody);
    expect(render(decide("tx2", addOwnerTx))).not.toContain("signing-gnosis-only");
    expectNoTypedText(html);
  });

  it("a Celo match or activation names itself with a fixed sentence", () => {
    const ready = decide("tx2", addOwnerTx);
    if (ready.kind !== "ready") throw new Error("fixture");
    const match = { ...ready, tx: { ...ready.tx, kind: "MATCH_OWNERS" as const, raw: { ...ready.tx.raw, chainId: 42220 } } };
    expect(render(match)).toContain(en.fund.safes.celo.tx.matchOwners);
    expect(render(ready)).not.toContain(en.fund.safes.celo.tx.matchOwners);
    // only a match names itself so: another Celo owner change does not (R4-4 e)
    const celoAdd = { ...ready, tx: { ...ready.tx, raw: { ...ready.tx.raw, chainId: 42220 } } };
    expect(render(celoAdd)).not.toContain("signing-celo-match");
    expect(render(celoAdd)).not.toContain(en.fund.safes.celo.tx.matchOwners);
  });
});

describe("done: stored but not sent (R4-1, R4-2)", () => {
  const base = { kind: "done" as const, executed: false, txHash: null, backUrl: transferTx.backUrl, fundDomain: "fund.example.org", chainId: 42220 };

  it("a signature stored whose sending failed: not an error, the reason, the way back, the other side", () => {
    const html = render({ ...base, notSent: { reason: "no_gas", activation: false }, next: { url: "https://sign.example.org/t/tx1", chainId: 100 } });
    expect(html).toContain('data-testid="signing-not-sent"');
    expect(html).toContain(en.signing.tx.notSent.title);
    expect(html).toContain(en.signing.tx.notSent.noGas);
    expect(html).toContain("fund.example.org");
    expect(html).toContain(en.signing.tx.next.gnosis);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(en.signing.tx.signed.body);
    expect(render({ ...base, notSent: { reason: "failed", activation: false } })).not.toContain(en.signing.tx.notSent.noGas);
  });

  it("an activation whose deployment failed: its own text, pointing to Try again on the fund page", () => {
    const html = render({ ...base, notSent: { reason: "failed", activation: true } });
    expect(html).toContain(en.signing.tx.notSent.activationTitle);
    expect(html).toContain(en.signing.tx.notSent.activationBody);
    expect(html).toContain("Try again");
    expect(html).not.toContain(en.signing.tx.signed.body);
  });
});
