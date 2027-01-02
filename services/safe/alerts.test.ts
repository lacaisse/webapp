// SPDX-License-Identifier: AGPL-3.0-or-later
// The real sender, template and message files; only the database, the email sender,
// after() and the transaction decoder are replaced.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createTranslator } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const h = vi.hoisted(() => ({
  emails: [] as Record<string, unknown>[],
  sent: [] as { to: string; subject: string; text: string; html: string }[],
  pending: [] as Promise<unknown>[],
  inRequest: true,
  failFor: "",
  txStatus: "PENDING",
  statusReads: 0,
  // Statuses answered by successive reads, before falling back to txStatus.
  statuses: [] as string[],
  signatures: 1,
  check: (() => ({})) as () => unknown,
}));

const HASH = `0x${"ab".repeat(32)}`;
const SAFE = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({
  after: (run: () => Promise<unknown>) => {
    if (!h.inRequest) throw new Error("`after` was called outside a request scope");
    h.pending.push(Promise.resolve().then(run));
  },
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async ({ locale, namespace }: { locale: string; namespace: string }) => {
    const messages = (await import(`../../messages/${locale}.json`)).default;
    return createTranslator({
      locale,
      namespace: namespace as never,
      messages,
      onError: (e) => {
        throw e;
      },
    });
  },
}));
vi.mock("@/services/email/send", () => ({
  sendEmail: async (m: (typeof h.sent)[number]) => {
    if (m.to === h.failFor) throw new Error("provider down");
    h.sent.push(m);
    return { id: `re_${h.sent.length}` };
  },
}));
vi.mock("@/services/safe/verify/context", () => ({
  txContextFor: async () => ({
    tokens: [{ address: TOKEN, symbol: "EURx", decimals: 6 }],
    orders: [],
  }),
}));
vi.mock("@/services/safe/verify/types", () => ({ checkSafeTx: () => h.check() }));

let locale = "en";
vi.mock("@/services/db/prisma", () => {
  const users: Row = {
    boss: { name: "Olive Boss", email: "Boss@example.org" },
    signer: { name: "Sam Signer", email: "sam@example.org" },
    other: { name: "Ada Admin", email: "ada@example.org" },
  };
  const members = [
    { userId: "boss", role: "OWNER" },
    { userId: "signer", role: "ADMIN" },
    { userId: "other", role: "ADMIN" },
  ];
  return {
    prisma: {
      fund: {
        findUnique: async () => ({
          name: "Acme Fund",
          domain: "acme.localhost",
          primaryColor: null,
          logoUrl: null,
          timezone: "Europe/Brussels",
        }),
      },
      fundMember: {
        findMany: async ({ where }: Row) =>
          members
            .filter((m) => m.role === "OWNER" || where.OR[1].userId.in.includes(m.userId))
            .map((m) => ({ user: users[m.userId] })),
      },
      user: { findUnique: async ({ where }: Row) => users[where.id] ?? null },
      fundPasskeySigner: { findFirst: async () => ({ userId: "signer" }) },
      fundSafe: {
        findFirst: async () => ({
          id: "safe1",
          name: "Treasury http://evil.example\n\nhttps://evil.example/x",
          address: SAFE,
          chainId: 100,
          threshold: 2,
        }),
      },
      fundSafeOwner: {
        findMany: async () => [
          {
            address: OWNER,
            label: null,
            holderName: null,
            holderUserId: null,
            removedAt: null,
            passkey: { userId: "signer", user: users.signer },
            signer: null,
          },
        ],
      },
      fundSafeTransaction: {
        findFirst: async () => ({
          safeId: "safe1",
          kind: "TOKEN_TRANSFER",
          nonce: 4,
          to: TOKEN,
          value: "0",
          data: "0x",
          operation: 0,
          safeTxHash: HASH,
          summary: { kind: "TOKEN_TRANSFER", amount: "999999", recipientLabel: "STORED" },
          status: (h.statusReads++, h.statuses.shift() ?? h.txStatus),
          txHash: `0x${"cd".repeat(32)}`,
          conversionId: null,
          safe: { address: SAFE, chainId: 100 },
        }),
      },
      fundSafeSignature: { count: async () => h.signatures },
      email: {
        create: async ({ data }: Row) => {
          if (h.emails.some((e) => e.idempotencyKey === data.idempotencyKey)) {
            throw Object.assign(new Error("unique"), { code: "P2002" });
          }
          const row = { ...data, id: `e${h.emails.length}`, status: "QUEUED" };
          h.emails.push(row);
          return row;
        },
        findFirst: async ({ where }: Row) =>
          h.emails.findLast(
            (e) =>
              e.toEmail === where.toEmail &&
              String(e.idempotencyKey).startsWith(where.idempotencyKey.startsWith),
          ) ?? null,
        findUnique: async () => ({ memberId: null, member: null, fund: { defaultLocale: locale } }),
        update: async ({ where, data }: Row) =>
          Object.assign(h.emails.find((e) => e.id === where.id)!, data),
      },
    },
  };
});

import { notifySafe, plainText, type SafeAlert } from "./alerts";

async function send(a: SafeAlert) {
  h.sent.length = 0;
  notifySafe(a);
  if (h.inRequest) await Promise.all(h.pending.splice(0));
  else await new Promise((r) => setTimeout(r, 200));
  return h.sent.map((m) => m.to).sort();
}

// Whether a fund-host path resolves to a page.tsx under app/(fund).
function hasPage(path: string): boolean {
  let dir = join(import.meta.dirname, "../../app/(fund)");
  for (const segment of path.split("/").filter(Boolean)) {
    const next = existsSync(join(dir, segment))
      ? segment
      : readdirSync(dir).find((name) => /^\[[^.\]]+\]$/.test(name));
    if (!next) return false;
    dir = join(dir, next);
  }
  return existsSync(join(dir, "page.tsx"));
}

const base = { fundId: "f1", safeId: "safe1", actorUserId: "signer" };
const EVENTS: SafeAlert[] = [
  { ...base, event: "safe_created" },
  { ...base, event: "proposed", transactionId: "t1" },
  { ...base, event: "signed", transactionId: "t1" },
  { ...base, event: "executed", transactionId: "t1" },
  { ...base, event: "owners_changed", owners: [OWNER], threshold: 1, source: "app", ref: "t1" },
  { fundId: "f1", actorUserId: "signer", event: "key_registered", signerId: "k1" },
  { fundId: "f1", event: "key_replaced", signerId: "k2" },
  { fundId: "f1", safeId: "safe1", event: "config_drift", warning: `module(s) ${TO}` },
  {
    fundId: "f1", safeId: "safe1", event: "config_drift", topic: "address_unconfirmed", warning: "",
    ref: `safe1.address-unconfirmed.${SAFE.toLowerCase()}`,
  },
  {
    ...base, safeId: "safe1", event: "config_drift", topic: "address_confirmed", warning: "",
    ref: "safe1.address-confirmed.x",
  },
];
const confirmed = () => ({
  ok: true,
  decoded: { calls: [{ type: "erc20_transfer", token: TOKEN, to: TO, units: "12500000" }] },
});

beforeEach(() => {
  h.emails.length = 0;
  h.sent.length = 0;
  h.inRequest = true;
  h.failFor = "";
  h.txStatus = "PENDING";
  h.statusReads = 0;
  h.statuses = [];
  h.signatures = 1;
  h.check = confirmed;
  locale = "en";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("notifySafe", () => {
  it("tells the fund owners and the Safe's team owners, once", async () => {
    const event = EVENTS[1]!;
    expect(await send(event)).toEqual(["boss@example.org", "sam@example.org"]);
    expect(h.emails.map((e) => e.idempotencyKey)).toEqual([
      "SAFE_ALERT:proposed:t1:to:boss@example.org",
      "SAFE_ALERT:proposed:t1:to:sam@example.org",
    ]);
    expect(await send(event)).toEqual([]);
  });

  it("states the decoded transaction, not the stored summary", async () => {
    await send(EVENTS[1]!);
    const { text } = h.sent[0]!;
    expect(text).toContain(`Send 12.5 EURx to ${TO}`);
    expect(text).not.toMatch(/999999|STORED|could not be confirmed/);
  });

  it.each([
    ["mismatch", () => ({ ok: false, reason: "amount", decoded: null })],
    [
      "decoder error",
      () => {
        throw new Error("not implemented yet");
      },
    ],
  ])("shows raw fields on a %s", async (_name, check) => {
    h.check = check as () => unknown;
    await send(EVENTS[1]!);
    const { text } = h.sent[0]!;
    expect(text).toContain("could not be confirmed");
    expect(text).toContain(`Sent to (raw address, can be a contract): ${TOKEN}`);
    expect(text).toContain("Raw value (wei): 0");
    expect(text).toContain(`safeTxHash: ${HASH}`);
    expect(text).not.toMatch(/999999|STORED|EURx/);
  });

  it("sends one mail per signature, and none when it executes at once", async () => {
    const signed = EVENTS[2]!;
    expect(await send(signed)).toHaveLength(2);
    expect(await send(signed)).toHaveLength(0);
    h.signatures = 2;
    expect(await send(signed)).toHaveLength(2);
    h.signatures = 3;
    h.txStatus = "EXECUTED";
    expect(await send(signed)).toHaveLength(0);
  });

  describe("a signature while the transaction executes", () => {
    const signed = () => notifySafe(EVENTS[2]!);
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["FAILED", 2],
      ["PENDING", 2],
      ["EXECUTED", 0],
    ])("waits for the outcome: %s sends %i", async (outcome, mails) => {
      h.statuses = ["EXECUTING", "EXECUTING"];
      h.txStatus = outcome;
      signed();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(h.sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(h.pending.splice(0));
      expect(h.sent).toHaveLength(mails);
      expect(h.statusReads).toBe(3);
    });

    it("sends after 20 s when it is still executing", async () => {
      h.txStatus = "EXECUTING";
      signed();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(h.sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(h.pending.splice(0));
      expect(h.sent).toHaveLength(2);
      expect(h.statusReads).toBe(5); // the first read and four re-reads
    });

    it("does not wait outside a request scope", async () => {
      h.inRequest = false;
      h.txStatus = "EXECUTING";
      signed();
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      expect(h.statusReads).toBe(1);
    });
  });

  it("links every event to a page that exists", async () => {
    for (const event of EVENTS) {
      h.emails.length = 0;
      await send(event);
      const link = h.sent[0]!.text.match(/http:\/\/acme\.localhost:3000(\/\S*)/)?.[1];
      expect(link && hasPage(link), `${event.event}: ${link}`).toBe(true);
    }
    expect(hasPage("/accounts/safes")).toBe(false);
  });

  it("announces each new owner state once, whoever reports it", async () => {
    const change = (threshold: number, source: "app" | "sync", ref: string) =>
      send({ ...base, event: "owners_changed", owners: [OWNER], threshold, source, ref });
    expect(await change(1, "app", "t1")).toHaveLength(2);
    expect(await change(1, "sync", "s9")).toHaveLength(0);
    expect(await change(2, "app", "t2")).toHaveLength(2);
    expect(await change(1, "app", "t3")).toHaveLength(2);
  });

  it("sends key events to the fund owners and the holder", async () => {
    expect(await send(EVENTS[6]!)).toEqual(["boss@example.org", "sam@example.org"]);
    expect(h.sent[0]!.text).toContain("Key holder: Sam Signer");
    expect(h.emails[0]!.idempotencyKey).toBe("SAFE_ALERT:key_replaced:k2:to:boss@example.org");
  });

  it("asks once per Safe and address to compare an unconfirmed address, naming it", async () => {
    const ask = EVENTS.find((e) => e.event === "config_drift" && e.topic === "address_unconfirmed")!;
    const first = await send(ask);
    expect(first.length).toBeGreaterThan(0);
    const mail = h.sent[0]!;
    expect(mail.subject).toMatch(/is not confirmed/);
    expect(mail.text).toContain(`${SAFE}. Nobody should deposit to it until an owner has compared it.`);
    expect(mail.text).not.toMatch(/created before|does not mean anything is wrong|differs from the expected one/);
    // No Safe{Wallet} link built from the address being questioned.
    expect(mail.text).not.toContain("app.safe.global");
    // Any later sync: the same ref, so no second mail.
    expect(await send(ask)).toEqual([]);
    for (const e of h.emails) {
      expect(String(e.idempotencyKey).startsWith(
        `SAFE_ALERT:config_drift:safe1.address-unconfirmed.${SAFE.toLowerCase()}:to:`,
      )).toBe(true);
    }
    // Another address is another ref: a new mail.
    expect(await send({ ...ask, ref: "safe1.address-unconfirmed.0xother" } as SafeAlert)).toEqual(first);
  });

  it("works without a request scope and never throws", async () => {
    h.inRequest = false;
    expect(() => notifySafe(EVENTS[0]!)).not.toThrow();
    await new Promise((r) => setTimeout(r, 300));
    expect(h.sent).toHaveLength(2);
  });

  it("goes on when one send fails", async () => {
    h.failFor = "boss@example.org";
    expect(await send(EVENTS[0]!)).toEqual(["sam@example.org"]);
    expect(h.emails[0]).toMatchObject({ status: "FAILED", errorMessage: "provider down" });
  });

  it("keeps typed text on one line and unlinked", async () => {
    expect(plainText("a\n\nhttps://evil.example/x me@x.org")).not.toMatch(
      /\n|:\/\/|evil\.example|@/,
    );
    expect(plainText("Caisse 2.0")).toBe("Caisse 2.0");
    await send(EVENTS[0]!);
    expect(h.sent[0]!.html).not.toMatch(/href="[^"]*evil/);
    expect(h.sent[0]!.text).not.toContain("://evil");
    expect(h.sent[0]!.html).toContain('href="http://acme.localhost:3000/accounts/safes/safe1"');
  });

  it.each(["en", "fr", "nl", "es"])("renders every event in %s", async (lang) => {
    locale = lang;
    let out = "";
    for (const event of EVENTS) {
      h.emails.length = 0;
      expect((await send(event)).length).toBeGreaterThan(0);
      const m = h.sent[0]!;
      expect(m.text).not.toMatch(/safeAlert\.|\{[a-zA-Z]+\}(?<!\{Wallet\})/);
      out += `===== ${event.event}\nSubject: ${m.subject}\n\n${m.text}\n\n`;
    }
    h.check = () => ({ ok: false, reason: "hash", decoded: null });
    h.emails.length = 0;
    await send(EVENTS[1]!);
    out += `===== proposed, unconfirmed\n${h.sent[0]!.text}\n`;
    if (process.env.ALERTS_DUMP) writeFileSync(`${process.env.ALERTS_DUMP}-${lang}.txt`, out);
  });
});
