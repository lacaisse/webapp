// SPDX-License-Identifier: AGPL-3.0-or-later
// The fund pages with the signing host on and off, as static markup (the repo
// has no DOM test environment): buttons, links and the redirect after a proposal.
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import en from "@/messages/en.json";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));

vi.mock("@/components/reauth-dialog", () => ({
  useStepUp: () => ({ check: () => false, pending: false, dialog: null }),
}));
vi.mock("@/services/safe/admin-actions", () => ({}));
vi.mock("@/services/safe/passkey-actions", () => ({}));

import { PasskeySignButton } from "./[id]/pending-tx-card";
import { ProposalResult } from "./[id]/proposal-result";
import { useProposeAndSign, type ProposalOutcome } from "./passkey-hooks";
import { followSigningMoved, SigningLinksProvider, transactionUrlOf, type SigningLinks } from "./signing-host";
import { SigningKeyCard } from "./signing-key-card";
import { RegisterSigningPasskeyButton } from "./signing-passkey-dialog";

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

const tx = { id: "tx1", raw: {}, safeTxHash: "0x1", kind: "TRANSFER", summary: {} } as never;
const status = {
  id: "k",
  address: "0x5afe00000000000000000000000000000000cafe",
  credentialId: "c",
  transports: [],
  deployed: true,
  backupEligible: true,
  backupState: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: null,
  rpId: "example.org",
  staleOwnerSafes: [],
};

describe("signing a pending transaction", () => {
  const sign = <PasskeySignButton safeId="s1" tx={tx} threshold={2} names={{}} onError={() => undefined} />;
  it("is a same-tab link to the signing host when it is on", () => {
    const html = page(sign, true);
    expect(html).toContain('href="https://sign.example.org/t/tx1"');
    expect(html).toContain("You sign on sign.example.org");
    expect(html).not.toContain('target="_blank"');
    expect(html).not.toContain('data-testid="sign-open"');
  });
  it("is the in-page button when it is off", () => {
    const html = page(sign, false);
    expect(html).toContain('data-testid="sign-open"');
    expect(html).not.toContain("sign.example.org");
  });
});

describe("registering a key", () => {
  const button = <RegisterSigningPasskeyButton replace={false} hasPasskey={false} />;
  it("links to the key page when on, in a new tab when asked", () => {
    expect(page(button, true)).toContain('href="https://sign.example.org/key/fund1"');
    expect(page(button, true)).not.toContain("_blank");
    const tab = page(<RegisterSigningPasskeyButton replace={false} hasPasskey={false} newTab />, true);
    expect(tab).toContain('target="_blank"');
    expect(tab).toContain('rel="noopener"');
  });
  it("opens the dialog as before when off", () => {
    const html = page(button, false);
    expect(html).not.toContain("<a ");
    expect(html).toContain("<button");
  });
});

describe("key card", () => {
  const card = (moveKey: "none" | "works" | "blocked") => (
    <SigningKeyCard status={status} hasPasskey={false} moveKey={moveKey} />
  );
  it("recommends moving an old key that still works", () => {
    const html = page(card("works"), true);
    expect(html).toContain("Move this key to sign.example.org");
    expect(html).toContain('href="https://sign.example.org/key/fund1"');
    expect(html).toContain("keeps working");
    expect(html).toContain("owner change is executed on each Safe");
  });
  it("says so when the old key cannot be used there", () => {
    expect(page(card("blocked"), true)).toContain("cannot be used there");
  });
  it("shows no note when off or when the key is already there", () => {
    expect(page(card("works"), false)).not.toContain("move-key-note");
    expect(page(card("none"), true)).not.toContain("move-key-note");
  });
});

describe("proposal result", () => {
  it("links to the signing page of an unsigned proposal", () => {
    const html = page(
      <ProposalResult chainId={100} executed={false} txHash={null} threshold={2} unsigned signUrl="https://sign.example.org/t/tx1" />,
      true,
    );
    expect(html).toContain('href="https://sign.example.org/t/tx1"');
    expect(html).toContain("Sign on sign.example.org");
  });
  it("shows no link without one", () => {
    expect(page(<ProposalResult chainId={100} executed={false} txHash={null} threshold={2} unsigned />, false)).not.toContain("<a ");
  });
});

describe("propose and sign", () => {
  const handle = { credentialId: "c", transports: [], address: "0x1", rpId: "example.org" };
  const res = { ok: true, transactionId: "tx9", safeTxHash: "0x2", awaitingSignature: true, executed: false, txHash: null } as never;
  function finishWith(on: boolean, h: typeof handle | null) {
    let finish!: (r: never) => Promise<ProposalOutcome>;
    function Probe() {
      finish = useProposeAndSign("s1", h).finish as never;
      return null;
    }
    page(<Probe />, on);
    return finish(res);
  }
  it("goes to the signing host after the proposal when it is on", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const out = await finishWith(true, handle);
    expect(assign).toHaveBeenCalledWith("https://sign.example.org/t/tx9");
    expect(out).toMatchObject({ unsigned: true, signUrl: "https://sign.example.org/t/tx9", transactionId: "tx9" });
  });
  it("does not navigate when it is off", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const out = await finishWith(false, handle);
    expect(assign).not.toHaveBeenCalled();
    expect(out.signUrl).toBeNull();
  });
  it("does not navigate without a passkey handle (legacy owners sign on the fund page)", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    await finishWith(true, null);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("signing_moved", () => {
  const moved = (signingUrl: unknown) => ({ error: "x", code: "signing_moved", signingUrl });
  it("navigates to the page the server names", () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    expect(followSigningMoved(moved("https://sign.example.org/t/abc"))).toBe(true);
    expect(followSigningMoved(moved("https://sign.example.org/key/f_1"), links)).toBe(true);
    expect(assign).toHaveBeenCalledTimes(2);
  });
  it("refuses anything that is not a plain signing path", () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    for (const u of [
      "javascript:alert(1)",
      "https://sign.example.org/other",
      "https://sign.example.org/t/a/b",
      "https://sign.example.org/t/a?x=1",
      "https://u:p@sign.example.org/t/a",
      "//evil.test/t/a",
      "https://evil.test/t/a",
      42,
    ]) {
      expect(followSigningMoved(moved(u), links)).toBe(false);
    }
    expect(followSigningMoved({ error: "x", code: "other", signingUrl: "https://sign.example.org/t/a" })).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });
  it("builds a transaction url only for plain ids", () => {
    expect(transactionUrlOf(links, "tx1")).toBe("https://sign.example.org/t/tx1");
    expect(transactionUrlOf(links, "a/b")).toBeNull();
    expect(transactionUrlOf(null, "tx1")).toBeNull();
  });
});
