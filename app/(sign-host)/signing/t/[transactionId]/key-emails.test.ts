// SPDX-License-Identifier: AGPL-3.0-or-later
// key-emails.ts: an email only next to an address derived from that
// member's own key, only for keys of current members, replaced keys marked.
import { toHex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({ fundPasskeySigner: { findMany: vi.fn() } }));
vi.mock("@/services/db/prisma", () => ({ prisma: db }));

import { passkeyVerifiersFor } from "@/services/safe/config";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";

import { keyEmailsFor } from "./key-emails";

const V = passkeyVerifiersFor(100);
function key(seed: string) {
  const x = `0x${seed.repeat(32)}`;
  const y = `0x${"02".repeat(32)}`;
  const address = derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(y), verifiers: V });
  return { address, publicKeyX: x, publicKeyY: y, verifiers: toHex(V, { size: 22 }) };
}

beforeEach(() => vi.clearAllMocks());

describe("keyEmailsFor", () => {
  it("keeps keys whose address is derived from the key, marks replaced ones", async () => {
    const a = key("a1");
    const b = key("b2");
    db.fundPasskeySigner.findMany.mockResolvedValue([
      { ...a, replacedAt: null, user: { email: "a@example.org" } },
      { ...b, replacedAt: new Date(), user: { email: "b@example.org" } },
    ]);
    expect(await keyEmailsFor("f1", 100)).toEqual({
      [a.address.toLowerCase()]: { email: "a@example.org", replaced: false },
      [b.address.toLowerCase()]: { email: "b@example.org", replaced: true },
    });
  });

  it("drops a row whose stored address is not derived from its key", async () => {
    const a = key("a1");
    const other = key("c3");
    db.fundPasskeySigner.findMany.mockResolvedValue([
      { ...a, address: other.address, replacedAt: null, user: { email: "a@example.org" } },
    ]);
    expect(await keyEmailsFor("f1", 100)).toEqual({});
  });

  it("asks only for keys of this fund whose user is still a member of it", async () => {
    db.fundPasskeySigner.findMany.mockResolvedValue([]);
    await keyEmailsFor("f1", 100);
    expect(db.fundPasskeySigner.findMany.mock.calls[0]?.[0]?.where).toEqual({
      fundId: "f1",
      user: { memberships: { some: { fundId: "f1" } } },
    });
  });
});
