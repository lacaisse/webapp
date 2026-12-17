// SPDX-License-Identifier: AGPL-3.0-or-later
// Celo on the fund pages with the signing host on and off, as static markup
// (the repo has no DOM test environment): the pair rows and the proposal of a
// pair.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "@/messages/en.json";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/components/reauth-dialog", () => ({
  useStepUp: () => ({ check: () => false, pending: false, dialog: null }),
}));
vi.mock("@/components/safe-signing/lazy", () => ({
  LazySignTxDialog: () => <div data-testid="local-sign-dialog" />,
}));
vi.mock("@/services/safe/admin-actions", () => ({}));
vi.mock("@/services/safe/passkey-actions", () => ({}));
const activationActions = vi.hoisted(() => ({
  prepareActivationSigningAction: vi.fn(),
  approveActivationAction: vi.fn(),
}));
vi.mock("@/services/safe/activation-actions", () => activationActions);

import type { ActivationView } from "@/services/safe/activation-rule";

import { activationSigningCalls, CeloActivation } from "./[id]/celo-activation";
import { PairSign, type PairSignSide } from "./[id]/pair-sign";
import { closePairOnRestore, SignTxHost, useProposeAndSign, type ProposalOutcome } from "./passkey-hooks";
import { SigningLinksProvider, type SigningLinks } from "./signing-host";

const links: SigningLinks = {
  host: "sign.example.org",
  txBase: "https://sign.example.org/t/",
  keyUrl: "https://sign.example.org/key/fund1",
};

function page(node: ReactNode, on: boolean) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <SigningLinksProvider links={on ? links : null}>{node}</SigningLinksProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

const side = (chainId: number, transactionId: string): PairSignSide => ({
  safeId: `s-${chainId}`,
  transactionId,
  chainId,
  safeTxHash: "0x1",
  status: "PENDING",
  signatures: 0,
  threshold: 2,
  signedByMe: false,
});
const sides = [side(100, "txg"), side(42220, "txc")];

describe("pair rows", () => {
  const rows = (autoOpen?: string) => (
    <PairSign sides={sides} signer="passkey" names={{}} hasPasskey canAct autoOpen={autoOpen} />
  );
  it("host on: each network's Approve is a link to its own signing page, with the note", () => {
    const html = page(rows(), true);
    expect(html).toContain('href="https://sign.example.org/t/txg"');
    expect(html).toContain('href="https://sign.example.org/t/txc"');
    expect(html).toContain("Approve on Gnosis");
    expect(html).toContain("Approve on Celo");
    expect(html).toContain("You sign on sign.example.org");
  });
  it("host on: nothing opens by itself after proposing", () => {
    expect(page(rows("txg"), true)).not.toContain("local-sign-dialog");
  });
  it("host off: buttons, and the dialog of the first side opens by itself as before", () => {
    const html = page(rows("txg"), false);
    expect(html).not.toContain("sign.example.org");
    expect(html).toContain('data-testid="pair-approve-100"');
    expect(html).toContain("local-sign-dialog");
    expect(page(rows(), false)).not.toContain("local-sign-dialog");
  });
  it("host on: no link for a side the viewer approved already, nor without a passkey", () => {
    const html = page(
      <PairSign sides={[{ ...sides[0]!, signedByMe: true }, sides[1]!]} signer="passkey" names={{}} hasPasskey canAct />,
      true,
    );
    expect(html).not.toContain("/t/txg");
    expect(html).toContain("/t/txc");
    const none = page(<PairSign sides={sides} signer={null} names={{}} hasPasskey={false} canAct />, true);
    expect(none).not.toContain("/t/tx");
    expect(none).not.toContain("You sign on");
  });
});

describe("proposing a pair", () => {
  const handle = { credentialId: "c", transports: [], address: "0x1", rpId: "example.org" };
  const pairRes = {
    ok: true,
    transactionId: "txg",
    safeTxHash: "0x2",
    awaitingSignature: true,
    executed: false,
    txHash: null,
    pair: [
      { safeId: "g", transactionId: "txg", chainId: 100, safeTxHash: "0x2", executed: false, awaitingSignature: true },
      { safeId: "c", transactionId: "txc", chainId: 42220, safeTxHash: "0x3", executed: false, awaitingSignature: true },
    ],
  } as never;
  const single = { ok: true, transactionId: "txc", safeTxHash: "0x3", awaitingSignature: true, executed: false, txHash: null } as never;
  function finishWith(on: boolean, res: never) {
    let finish!: (r: never) => Promise<ProposalOutcome>;
    function Probe() {
      finish = useProposeAndSign("s1", handle).finish as never;
      return null;
    }
    page(
      <SignTxHost>
        <Probe />
      </SignTxHost>,
      on,
    );
    return finish(res);
  }
  it("host on: the pair dialog takes over (a row per network), no redirect to the first side", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const out = await finishWith(true, pairRes);
    expect(out.paired).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });
  it("host on: a single Celo transaction goes to its signing page", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const out = await finishWith(true, single);
    expect(assign).toHaveBeenCalledWith("https://sign.example.org/t/txc");
    expect(out.signUrl).toBe("https://sign.example.org/t/txc");
  });
  it("host off: the pair dialog as before", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    expect((await finishWith(false, pairRes)).paired).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("Celo activation approval", () => {
  const P1 = "0x1111111111111111111111111111111111111111";
  const view = (replaced = false): ActivationView =>
    ({
      phase: "collecting",
      safeId: "g1",
      celoSafeId: "c1",
      oneClick: false,
      founders: [
        { address: P1, label: "Ann", state: replaced ? "check" : "ready", isMe: true },
        { address: "0x2222222222222222222222222222222222222222", label: "Bob", state: "ready", isMe: false },
      ],
      foundingThreshold: 2,
      approvals: 0,
      today: [],
      threshold: 2,
      blockReason: null,
      sign: {
        mode: "passkey",
        transactionId: "act1",
        raw: { chainId: 42220, safeAddress: P1, to: P1, value: "0", data: "0x", operation: 1, nonce: 0 },
        safeTxHash: "0x1",
        summary: null,
        passkeyId: "pk1",
        handle: { credentialId: "c", transports: [], address: P1, rpId: "example.org" },
        replaced,
      },
      error: null,
    }) as unknown as ActivationView;

  it("host on: Approve is a link to the activation's signing page, with the note", () => {
    const html = page(<CeloActivation view={view()} hasPasskey />, true);
    expect(html).toContain('href="https://sign.example.org/t/act1"');
    expect(html).toContain('data-testid="celo-approve-on-host"');
    expect(html).toContain("You sign on sign.example.org");
    expect(html).not.toContain("local-sign-dialog");
    // a key that answered nothing yet is not offered as lost
    expect(html).not.toContain(en.fund.safes.celo.action.lostPasskey);
  });

  it("host on: an old (replaced) key gets the link and the lost-key offer next to it", () => {
    const html = page(<CeloActivation view={view(true)} hasPasskey />, true);
    expect(html).toContain('href="https://sign.example.org/t/act1"');
    expect(html).toContain(en.fund.safes.celo.action.tryOldPasskey);
    expect(html).toContain(en.fund.safes.celo.action.lostPasskey);
  });

  it("host off: the panel's own button, no link, no early lost offer", () => {
    for (const replaced of [false, true]) {
      const html = page(<CeloActivation view={view(replaced)} hasPasskey />, false);
      expect(html).not.toContain("sign.example.org");
      expect(html).not.toContain("celo-approve-on-host");
      expect(html).not.toContain(en.fund.safes.celo.action.lostPasskey);
      expect(html).toContain(replaced ? en.fund.safes.celo.action.tryOldPasskey : en.fund.safes.celo.action.approve);
    }
  });
});

describe("activation approval from a page opened before the host was on (R4-4 b)", () => {
  beforeEach(() => {
    activationActions.prepareActivationSigningAction.mockReset();
    activationActions.approveActivationAction.mockReset();
  });
  const moved = { error: "moved", code: "signing_moved", signingUrl: "https://sign.example.org/t/act1" };
  for (const on of [false, true]) {
    it(`prepare and submit follow signing_moved to the signing page (links ${on ? "known" : "unknown"})`, async () => {
      const assign = vi.fn();
      vi.stubGlobal("window", { location: { assign } });
      activationActions.prepareActivationSigningAction.mockResolvedValueOnce(moved);
      activationActions.approveActivationAction.mockResolvedValueOnce(moved);
      const calls = activationSigningCalls("g1", "pk1", on ? links : null);
      await calls.prepare();
      expect(assign).toHaveBeenCalledTimes(1);
      expect(await calls.submit({ response: {} as never })).toBe(moved);
      expect(assign).toHaveBeenCalledTimes(2);
      expect(assign).toHaveBeenLastCalledWith("https://sign.example.org/t/act1");
    });
  }
  it("an ordinary answer goes nowhere", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    activationActions.prepareActivationSigningAction.mockResolvedValueOnce({ ok: true });
    activationActions.approveActivationAction.mockResolvedValueOnce({ ok: true, deploy: null });
    const calls = activationSigningCalls("g1", "pk1", null);
    await calls.prepare();
    expect(await calls.submit({ response: {} as never })).toEqual({ ok: true, executed: false, txHash: null });
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("the Celo branch of the account page (R4-4 a)", () => {
  // The page is an async server component with the whole data layer behind
  // it; what matters here is structural: the activation panel of
  // `?chain=celo` sits inside the provider that gives it the signing links.
  it("wraps the activation panel in SigningLinksProvider with the fund's links", () => {
    const src = readFileSync(join(__dirname, "[id]/page.tsx"), "utf8");
    const start = src.indexOf('sp.chain === "celo"');
    expect(start).toBeGreaterThan(0);
    const branch = src.slice(start, src.indexOf("\n  }\n", start));
    const open = branch.indexOf("<SigningLinksProvider links={signingLinksFor(fund.id)}>");
    const panel = branch.indexOf("<CeloPanel ");
    const close = branch.indexOf("</SigningLinksProvider>");
    expect(open).toBeGreaterThan(0);
    expect(panel).toBeGreaterThan(open);
    expect(close).toBeGreaterThan(panel);
  });
});

describe("the pair dialog after Back (R4-5)", () => {
  function fakeWindow() {
    const listeners = new Map<string, (e: Event) => void>();
    return {
      listeners,
      addEventListener: vi.fn((type: string, l: (e: Event) => void) => void listeners.set(type, l)),
      removeEventListener: vi.fn((type: string) => void listeners.delete(type)),
      show: (persisted: boolean) => listeners.get("pageshow")?.({ persisted } as unknown as Event),
    };
  }
  it("host on, dialog open: a page restored from the back/forward cache closes it", () => {
    const w = fakeWindow();
    const close = vi.fn();
    const cleanup = closePairOnRestore(links, true, w as never, close);
    w.show(false); // an ordinary load
    expect(close).not.toHaveBeenCalled();
    w.show(true);
    expect(close).toHaveBeenCalledTimes(1);
    cleanup?.();
    expect(w.listeners.size).toBe(0);
  });
  it("host off, or no dialog: nothing is listened to", () => {
    for (const [l, open] of [[null, true], [links, false], [null, false]] as const) {
      const w = fakeWindow();
      expect(closePairOnRestore(l, open, w as never, vi.fn())).toBeUndefined();
      expect(w.addEventListener).not.toHaveBeenCalled();
    }
  });
});
