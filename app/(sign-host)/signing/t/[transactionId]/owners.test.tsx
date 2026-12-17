// SPDX-License-Identifier: AGPL-3.0-or-later
// New owners on /t/<id>: an address not derived from a team member's key is
// marked "Unknown address" (also with no email at all), every new owner
// gets the "compare by phone or in person" sentence, and payment
// recipients keep no mark.
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";

import en from "@/messages/en.json";
import { swapOwnerData } from "@/services/safe/safe-tx";

import { decide, type HostTx, type KeyEmails } from "./model";
import { addOwnerTx, hashOf, KEY_ADDR, SAFE, transferTx } from "./test-fixtures";
import { TxView, type TxState } from "./tx-view";

const UNKNOWN = en.fund.safes.verify.unknownAddress;
const HINT = en.signing.tx.compareOwner;
const OUTSIDER = getAddress("0x0123456789012345678901234567890123456789");
const OLD = getAddress("0x00000000000000000000000000000000000000a1");

function render(state: TxState, emails: KeyEmails = {}) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Brussels">
      <TxView state={state} emails={emails} onSign={() => {}} onRetry={() => {}} />
    </NextIntlClientProvider>,
  ).replace(/&#x27;/g, "'");
}
const count = (html: string, s: string) => html.split(s).length - 1;
const member = (email: string, replaced = false) => ({ email, replaced });

function swapTx(newOwner: `0x${string}`): HostTx {
  const raw = { ...addOwnerTx.raw, data: swapOwnerData([OLD, KEY_ADDR], OLD, newOwner), nonce: 9 };
  return {
    ...addOwnerTx,
    transactionId: "tx3",
    raw,
    safeTxHash: hashOf(raw),
    kind: "SWAP_OWNER",
    summary: { kind: "SWAP_OWNER", oldOwner: OLD, oldOwnerLabel: null, newOwner, newOwnerLabel: null },
  };
}

describe("ADD_OWNER", () => {
  it("an owner nobody in the team holds: marked, with no email at all", () => {
    const tx = { ...addOwnerTx };
    const html = render(decide("tx2", tx), {});
    expect(count(html, UNKNOWN)).toBe(1);
    expect(html).toContain(HINT);
  });

  it("another member's email does not hide the mark", () => {
    const html = render(decide("tx2", addOwnerTx), { [OUTSIDER.toLowerCase()]: member("other@example.org") });
    expect(html).toContain(UNKNOWN);
  });

  it("a member's own key: their email, no mark, still the compare sentence", () => {
    const html = render(decide("tx2", addOwnerTx), { [KEY_ADDR.toLowerCase()]: member("member@example.org") });
    expect(html).not.toContain(UNKNOWN);
    expect(html).toContain("Team member: member@example.org");
    expect(html).toContain(HINT);
  });

  it("a replaced key is said so", () => {
    const html = render(decide("tx2", addOwnerTx), { [KEY_ADDR.toLowerCase()]: member("member@example.org", true) });
    expect(html).toContain("Team member: member@example.org (replaced key)");
  });
});

describe("SWAP_OWNER", () => {
  it("the new owner is marked when unknown; the removed one is not", () => {
    const state = decide("tx3", swapTx(OUTSIDER));
    expect(state.kind).toBe("ready");
    const html = render(state, { [OLD.toLowerCase()]: member("old@example.org") });
    expect(count(html, UNKNOWN)).toBe(1);
    expect(count(html, HINT)).toBe(1);
    expect(html).toContain("Team member: old@example.org");
  });

  it("a new owner from a member's key: no mark", () => {
    const html = render(decide("tx3", swapTx(KEY_ADDR)), { [KEY_ADDR.toLowerCase()]: member("member@example.org") });
    expect(html).not.toContain(UNKNOWN);
    expect(html).toContain(HINT);
  });
});

describe("owner calls inside a batch", () => {
  it("each new owner is marked and has the compare sentence", () => {
    const ready = decide("tx2", addOwnerTx);
    if (ready.kind !== "ready") throw new Error("not ready");
    const calls = [
      { type: "add_owner" as const, owner: OUTSIDER, threshold: 2 },
      { type: "swap_owner" as const, prevOwner: SAFE, oldOwner: OLD, newOwner: KEY_ADDR },
    ];
    const state: TxState = { ...ready, decision: { ...ready.decision, decoded: { ...ready.decision.decoded, batch: true, calls } as never } };
    const html = render(state, { [KEY_ADDR.toLowerCase()]: member("member@example.org") });
    expect(count(html, UNKNOWN)).toBe(1);
    expect(count(html, HINT)).toBe(2);
  });
});

describe("payments keep no mark", () => {
  it("an ordinary recipient is not marked, with or without emails", () => {
    expect(render(decide("tx1", transferTx), {})).not.toContain(UNKNOWN);
    expect(render(decide("tx1", transferTx), { [KEY_ADDR.toLowerCase()]: member("m@example.org") })).not.toContain(UNKNOWN);
    expect(render(decide("tx1", transferTx), {})).not.toContain(HINT);
  });
});
