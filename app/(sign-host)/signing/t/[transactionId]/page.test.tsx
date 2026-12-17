// SPDX-License-Identifier: AGPL-3.0-or-later
// The page hands the browser only the emails of addresses that occur in
// the transaction, never the whole fund's.
import { isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { addOwnerTx, BOB, KEY_ADDR } from "./test-fixtures";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));
vi.mock("./tx-signing", () => ({ TxSigning: () => null }));
vi.mock("@/services/auth/dal", () => ({ requireUser: async () => ({ id: "u1", email: "me@example.org" }) }));
vi.mock("@/services/host/signing", () => ({
  isSigningPathId: () => true,
  signingUrl: (p: string) => `https://sign.example.org${p}`,
}));
vi.mock("@/services/safe/signing-core", () => ({
  signingHostOrigin: () => "https://sign.example.org",
  prepareSigning: async () => ({ ...addOwnerTx, fundId: "f1", safeId: "s1" }),
}));
vi.mock("./key-emails", () => ({
  keyEmailsFor: async () => ({
    [KEY_ADDR.toLowerCase()]: { email: "member@example.org", replaced: false },
    [BOB.toLowerCase()]: { email: "bob@example.org", replaced: false },
  }),
}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));

import SignTransactionPage from "./page";

function find(node: unknown, pred: (e: ReactElement) => boolean): ReactElement | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find(n, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (pred(node)) return node;
  return find((node.props as { children?: unknown }).children, pred);
}

describe("SignTransactionPage", () => {
  it("passes only the emails of addresses in this transaction", async () => {
    const tree = await SignTransactionPage({ params: Promise.resolve({ transactionId: "tx2" }) });
    const signing = find(tree, (e) => "emails" in (e.props as object));
    expect(signing).not.toBeNull();
    expect((signing!.props as { emails: unknown }).emails).toEqual({
      [KEY_ADDR.toLowerCase()]: { email: "member@example.org", replaced: false },
    });
  });

  it("names the signed-in account, with a way back to this page after signing out", async () => {
    const tree = await SignTransactionPage({ params: Promise.resolve({ transactionId: "tx2" }) });
    const line = find(tree, (e) => "email" in (e.props as object));
    expect(line?.props).toEqual({ email: "me@example.org", returnTo: "https://sign.example.org/t/tx2" });
  });
});
