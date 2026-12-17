// SPDX-License-Identifier: AGPL-3.0-or-later
// `/key/<fundId>` names the signed-in account in every state.
import { isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

const load = vi.hoisted(() => ({ run: async (): Promise<unknown> => null }));
vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));
vi.mock("./key-registration", () => ({ KeyRegistration: () => null }));
vi.mock("@/services/auth/dal", () => ({ requireUser: async () => ({ id: "u1", email: "me@example.org" }) }));
vi.mock("@/services/auth/passkeys", () => ({ userHasPasskey: async () => false }));
vi.mock("@/services/host/signing", () => ({
  isSigningPathId: () => true,
  signingHost: () => "sign.example.org",
  signingUrl: (p: string) => `https://sign.example.org${p}`,
}));
vi.mock("@/services/safe/signing-core", () => ({ keyRegistrationContext: () => load.run() }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));

import { SafeError } from "@/services/safe/types";

import SigningKeyPage from "./page";

function accountLine(node: unknown): ReactElement | null {
  if (Array.isArray(node)) return node.map(accountLine).find(Boolean) ?? null;
  if (!isValidElement(node)) return null;
  if ("email" in (node.props as object)) return node;
  return accountLine((node.props as { children?: unknown }).children);
}

describe("SigningKeyPage", () => {
  it.each([
    ["ready", async () => ({ fundId: "f1", fundDomain: "fund.example.org", host: "sign.example.org", activeKey: null, backUrl: "https://fund.example.org/accounts" })],
    ["not found", async () => { throw new SafeError("not_found", "not found"); }],
    ["failed", async () => { throw new Error("down"); }],
  ])("shows who is signed in: %s", async (_, run) => {
    load.run = run;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const tree = await SigningKeyPage({ params: Promise.resolve({ fundId: "f1" }) });
    log.mockRestore();
    expect(accountLine(tree)?.props).toEqual({ email: "me@example.org", returnTo: "https://sign.example.org/key/f1" });
  });
});
