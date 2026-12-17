// SPDX-License-Identifier: AGPL-3.0-or-later
// Where sign-out sends the browser, and with which method.
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/services/auth/better-auth", () => ({ auth: { api: { signOut: async () => ({}) } } }));
vi.mock("@/services/auth/dal", () => ({ getCurrentUser: async () => null }));
vi.mock("@/services/fund/server", () => ({ getApexUrl: (p: string) => `https://example.org${p}` }));
vi.mock("@/services/auth/redirects", () => ({
  assertReturnToAllowed: async (u: string) => {
    if (!u.startsWith("https://sign.example.org/")) throw new Error("not allowed");
  },
}));

import { GET, POST } from "./route";

const request = (method: string, returnTo?: string) =>
  new NextRequest(
    `https://sign.example.org/auth/logout${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ""}`,
    { method },
  );

describe("/auth/logout", () => {
  it("answers a POST with 303, so the target is opened with GET", async () => {
    const r = await POST(request("POST", "https://sign.example.org/t/abc"));
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("https://sign.example.org/t/abc");
  });

  it("answers a GET with a redirect to the same place", async () => {
    const r = await GET(request("GET", "https://sign.example.org/t/abc"));
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe("https://sign.example.org/t/abc");
  });

  it("goes to the apex for a target that is not allowed, or none", async () => {
    for (const to of ["https://elsewhere.example/", undefined]) {
      const r = await GET(request("GET", to));
      expect(r.headers.get("location")).toBe("https://example.org/");
    }
  });
});
