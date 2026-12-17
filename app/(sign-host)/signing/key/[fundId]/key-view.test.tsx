// SPDX-License-Identifier: AGPL-3.0-or-later
// Every state of `/key/<fundId>`, rendered to static markup.
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import en from "@/messages/en.json";

import { KeyView, type KeyViewState } from "./key-view";
import { keyStatus, replaceModes, shownRisks, type KeyPageContext } from "./model";

const OLD = "0x0ld0000000000000000000000000000000000001".replace("l", "1");
const NEW = "0x4e65770000000000000000000000000000004e65";
const SAFE_A = "0x5afe00000000000000000000000000000000000a";

const base: KeyPageContext = {
  fundId: "f1",
  fundDomain: "fund.example.org",
  host: "sign.example.org",
  activeKey: null,
  backUrl: "https://fund.example.org/accounts",
};
const withKey = (rpId: string, usableHere = true): KeyPageContext => ({
  ...base,
  activeKey: { address: OLD, rpId, usableHere, deployed: true, createdAt: "2026-12-01T10:00:00.000Z" },
});

const idle: KeyViewState = {
  working: false,
  mode: null,
  risks: [],
  confirmed: false,
  notice: null,
  result: null,
  deploying: false,
  deployNotice: null,
};
const noop = () => {};

function render(ctx: KeyPageContext, state: Partial<KeyViewState> = {}, canStart = true) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Brussels">
      <KeyView
        ctx={ctx}
        state={{ ...idle, ...state }}
        canStart={canStart}
        onStart={noop}
        onConfirmedChange={noop}
        onRetryDeploy={noop}
      />
    </NextIntlClientProvider>,
  )
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

const startButton = (html: string) => /<button[^>]*data-testid="key-start"[^>]*>/.exec(html)?.[0] ?? "";

describe("keyStatus", () => {
  it("tells first key, current, old address and unusable apart", () => {
    expect(keyStatus(base)).toBe("none");
    expect(keyStatus(withKey("sign.example.org"))).toBe("current");
    expect(keyStatus(withKey("SIGN.example.org"))).toBe("current");
    expect(keyStatus(withKey("example.org"))).toBe("oldAddress");
    expect(keyStatus(withKey("fund.example.org", false))).toBe("elsewhere");
  });

  it("shows risks by address, never by the Safe's name", () => {
    const shown = shownRisks([{ safeId: "s1", name: "TYPED_SAFE_NAME", address: SAFE_A, threshold: 2, usableAfter: 1 }]);
    expect(JSON.stringify(shown)).not.toContain("TYPED_SAFE_NAME");
    expect(shown[0]).toMatchObject({ address: SAFE_A, usable: 1, threshold: 2 });
  });
});

describe("KeyView", () => {
  it("first key: explains the key, the address it works at and the loss; Create button", () => {
    const html = render(base);
    expect(html).toContain(en.signing.key.titleRegister);
    expect(html).toContain("sign.example.org");
    expect(html).toContain(en.signing.key.loss);
    expect(html).not.toContain(en.signing.key.replaceExplain);
    expect(startButton(html)).toContain("key-start");
    expect(html).toContain(en.signing.key.register);
    expect(html).toContain("https://fund.example.org/accounts");
  });

  it("current key: full address, replace explained, replace is not the main action", () => {
    const html = render(withKey("sign.example.org"));
    expect(html).toContain(en.signing.key.titleReplace);
    expect(html).toContain(OLD);
    expect(html).toContain(en.signing.key.replaceExplain);
    expect(html).toContain(en.signing.key.current.usable);
    expect(html).toContain(en.signing.key.replace);
    expect(html).not.toContain('data-testid="key-old-address"');
  });

  it("key made for the old address: moving is offered, and it says the key keeps working", () => {
    const html = render(withKey("example.org"));
    expect(html).toContain('data-testid="key-old-address"');
    expect(html).toContain(en.signing.key.oldAddress.body.replace("{rpId}", "example.org"));
    expect(html).toContain(en.signing.key.move);
  });

  it("key that cannot sign here: says so", () => {
    const html = render(withKey("fund.example.org", false));
    expect(html).toContain('data-testid="key-elsewhere"');
    expect(html).toContain(en.signing.key.replaceRecommended);
  });

  it("replace: while the Safes are read, the start button is disabled", () => {
    const html = render(withKey("sign.example.org"), { risks: null }, false);
    expect(html).toContain(en.signing.key.quorum.loading);
    expect(startButton(html)).toContain('disabled=""');
  });

  it("replace below quorum: the Safes by address, the consequence and a confirmation", () => {
    const html = render(
      withKey("sign.example.org"),
      { risks: [{ safeId: "s1", name: "TYPED_SAFE_NAME", address: SAFE_A, threshold: 2, usableAfter: 1 }] },
      false,
    );
    expect(html).toContain('data-testid="key-quorum"');
    expect(html).toContain(SAFE_A);
    expect(html).not.toContain("TYPED_SAFE_NAME");
    expect(html).toContain(en.signing.key.quorum.consequence);
    expect(html).toContain(en.signing.key.quorum.confirm);
    expect(startButton(html)).toContain('disabled=""');
  });

  it("working: the button says it waits for the passkey", () => {
    const html = render(base, { working: true });
    expect(html).toContain(en.signing.key.waiting);
    expect(startButton(html)).toContain('aria-busy="true"');
  });

  it("prompt cancelled, error, network: each its own message", () => {
    expect(render(base, { notice: { kind: "cancelled" } })).toContain(en.signing.key.cancelled);
    const err = render(base, { notice: { kind: "error", message: "Too many signing passkeys today." } });
    expect(err).toContain('role="alert"');
    expect(err).toContain("Too many signing passkeys today.");
    expect(render(base, { notice: { kind: "network" } })).toContain(en.signing.common.networkTitle);
  });

  it("registered: the new signer address in full and the way back", () => {
    const html = render(base, {
      result: { address: NEW, deployed: true, deployError: null, backupState: true, mode: null },
    });
    expect(html).toContain(en.signing.key.done.titleRegister);
    expect(html).toContain(NEW);
    expect(html).toContain(en.signing.key.done.backedUp);
    expect(html).not.toContain(en.signing.key.done.replaceNext);
    expect(html).not.toContain('data-testid="key-deploy-failed"');
    expect(html).toContain("Back to fund.example.org");
  });

  it("replaced: says what happens next with the old key", () => {
    const html = render(withKey("sign.example.org"), {
      result: { address: NEW, deployed: true, deployError: null, backupState: false, mode: "lost" },
    });
    expect(html).toContain(en.signing.key.done.titleReplace);
    expect(html).toContain(en.signing.key.done.replaceNext);
    expect(html).toContain(en.signing.key.done.deviceOnly);
  });

  it("deployment failed: the error and a retry", () => {
    const html = render(base, {
      result: { address: NEW, deployed: false, deployError: "relayer down", backupState: true, mode: null },
    });
    expect(html).toContain('data-testid="key-deploy-failed"');
    expect(html).toContain("relayer down");
    expect(html).toContain(en.signing.key.deploy.retry);
  });

  it("shows no fund name and no inline style", () => {
    const html = render(withKey("example.org"), {
      risks: [{ safeId: "s1", name: "TYPED_SAFE_NAME", address: SAFE_A, threshold: 2, usableAfter: 1 }],
    });
    expect(html).not.toContain("TYPED_SAFE_NAME");
    expect(html).not.toMatch(/\sstyle="/);
  });

  const RISK = [{ safeId: "s1", name: "TYPED_SAFE_NAME", address: SAFE_A, threshold: 2, usableAfter: 1 }];

  it("old-address key: move (default) or lost; the move has no alarm text", () => {
    expect(replaceModes("oldAddress")).toEqual(["move", "lost"]);
    expect(replaceModes("current")).toEqual(["lost"]);
    expect(replaceModes("none")).toEqual([]);
    const html = render(withKey("example.org"));
    expect(html).toContain('data-testid="key-modes"');
    expect(/<input[^>]*value="move"[^>]*>/.exec(html)?.[0]).toContain('checked=""');
    expect(html).toContain(en.signing.key.moveExplain);
    expect(html).not.toContain(en.signing.key.replaceExplain);
    expect(html).toContain(en.signing.key.oldAddress.title);
    expect(startButton(html)).toContain("key-start");
    expect(html).toContain(en.signing.key.move);
  });

  it("move with a quorum risk: a calm note and an explicit confirmation, not the warning", () => {
    const html = render(withKey("example.org"), { mode: "move", risks: RISK }, false);
    expect(html).toContain('data-testid="key-move-quorum"');
    expect(html).not.toContain('data-testid="key-quorum"');
    expect(html).not.toContain(en.signing.key.quorum.consequence);
    expect(html).toContain(en.signing.key.moveQuorum.confirm);
    expect(html).toContain(SAFE_A);
    expect(startButton(html)).toContain('disabled=""');
  });

  it("lost chosen: the replacement text and the quorum warning", () => {
    const html = render(withKey("example.org"), { mode: "lost", risks: RISK }, false);
    expect(html).toContain(en.signing.key.replaceExplain);
    expect(html).toContain('data-testid="key-quorum"');
    expect(html).toContain(en.signing.key.quorum.consequence);
  });

  it("current key: only the lost-key replacement, no choice", () => {
    const html = render(withKey("sign.example.org"));
    expect(html).not.toContain('data-testid="key-modes"');
    expect(html).toContain(en.signing.key.replaceExplain);
  });

  it("done after a move: who signs, and that the current key counts until then", () => {
    const html = render(withKey("example.org"), {
      result: { address: NEW, deployed: true, deployError: null, backupState: true, mode: "move" },
    });
    expect(html).toContain(en.signing.key.done.moveNext.replace(/'/g, "'"));
    expect(html).not.toContain(en.signing.key.done.replaceNext);
  });
});


describe("KeyView: an account active on Gnosis and Celo", () => {
  // Both rows share the address: the network tells them apart.
  const both = [
    { safeId: "g1", name: "TYPED_SAFE_NAME", address: SAFE_A, chainId: 100, threshold: 2, usableAfter: 1 },
    { safeId: "c1", name: "TYPED_SAFE_NAME", address: SAFE_A, chainId: 42220, threshold: 2, usableAfter: 1 },
  ];

  it("names each row's network, keyed by row", () => {
    const shown = shownRisks(both);
    expect(shown.map((r) => [r.key, r.network])).toEqual([["g1", "Gnosis"], ["c1", "Celo"]]);
    const html = render(withKey("sign.example.org"), { risks: both }, false);
    expect(html).toContain(`${SAFE_A} (Gnosis)`);
    expect(html).toContain(`${SAFE_A} (Celo)`);
    expect(html).not.toContain("TYPED_SAFE_NAME");
    for (const mode of ["move", "lost"] as const) {
      const moved = render(withKey("example.org"), { mode, risks: both }, false);
      expect(moved).toContain(`${SAFE_A} (Celo)`);
    }
  });

  it("an older answer without a network still renders", () => {
    expect(shownRisks([{ safeId: "s1", name: "x", address: SAFE_A, threshold: 2, usableAfter: 1 }])[0]!.network).toBeNull();
  });
});
