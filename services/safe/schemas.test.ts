// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import {
  ADDRESS,
  ExternalOwnerSchema,
  CreateSafeSchema,
  ProposeOwnerChangeSchema,
  ProposeTransferSchema,
  RenameSafeSchema,
  stripInvisible,
} from "./schemas";

const confirmed = { holder: { name: "Ann" }, acknowledged: true } as const;

const base = {
  safeId: "safe-1",
  recipient: "0x9999999999999999999999999999999999999999",
  amount: "1",
};

describe("ProposeTransferSchema.token", () => {
  it("defaults to the fund token", () => {
    expect(ProposeTransferSchema.parse(base).token).toBe("fund");
  });

  it("accepts the built-ins and a lowercase custom:<address> key", () => {
    for (const token of [
      "fund",
      "native",
      "eure",
      "custom:0x2a22f9c3b484c3629090feed35f17ff8f88f76f0",
    ]) {
      expect(ProposeTransferSchema.parse({ ...base, token }).token).toBe(token);
    }
  });

  it("refuses anything else", () => {
    for (const token of [
      "usdc",
      "custom:0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", // not lowercased
      "custom:0x1234",
      "custom:",
    ]) {
      const res = ProposeTransferSchema.safeParse({ ...base, token });
      expect(res.success).toBe(false);
      expect(res.error?.issues[0]?.message).toBe("fund.safes.errors.tokenNotEnabled");
    }
  });
});

describe("invisible / bidi characters in proposer text", () => {
  const RLO = "\u202E"; // right-to-left override
  const ZWSP = "\u200B"; // zero-width space

  it("stripInvisible removes format characters and trims", () => {
    expect(stripInvisible(` ${ZWSP}Ba${RLO}kery\u2066\u00AD${ZWSP} `)).toBe("Bakery");
    expect(stripInvisible("Café — Zinne")).toBe("Café — Zinne");
  });

  it("labels and notes come out clean", () => {
    const transfer = ProposeTransferSchema.parse({
      ...base,
      recipientLabel: `${RLO}yrekaB${ZWSP}`,
      note: ` rent${ZWSP} `,
    });
    expect(transfer.recipientLabel).toBe("yrekaB");
    expect(transfer.note).toBe("rent");
    expect(
      ExternalOwnerSchema.parse({ ...confirmed, address: base.recipient, label: `Audi${ZWSP}tor${RLO}` }).label,
    ).toBe("Auditor");
    const owner = ProposeOwnerChangeSchema.parse({
      safeId: "safe-1",
      change: { kind: "ADD_OWNER", ...confirmed, address: base.recipient, label: `${RLO}Ext`, threshold: 1 },
      note: `${ZWSP}why`,
    });
    expect(owner.note).toBe("why");
    expect(owner.change.kind === "ADD_OWNER" && owner.change.label).toBe("Ext");
  });

  it("measures max length after stripping, and a name of only invisibles is empty", () => {
    // 60 visible characters padded with invisibles: accepted (and cleaned).
    const padded = `${RLO.repeat(10)}${"a".repeat(60)}${ZWSP.repeat(10)}`;
    expect(RenameSafeSchema.parse({ safeId: "s", name: padded }).name).toBe("a".repeat(60));
    expect(ExternalOwnerSchema.parse({ ...confirmed, address: base.recipient, label: padded }).label).toHaveLength(60);
    // 61 visible characters: refused with the usual key.
    const long = RenameSafeSchema.safeParse({ safeId: "s", name: `${"a".repeat(61)}${ZWSP}` });
    expect(long.error?.issues[0]?.message).toBe("fund.safes.errors.nameTooLong");
    const empty = RenameSafeSchema.safeParse({ safeId: "s", name: `${RLO}${ZWSP} ` });
    expect(empty.error?.issues[0]?.message).toBe("fund.safes.errors.nameRequired");
  });
});

describe("ADDRESS checksum (EIP-55)", () => {
  const lower = "0x8ad5a865cc1942b1b2b36c186403f89bff512aa0";
  const good = "0x8AD5a865cc1942B1b2b36C186403f89bfF512aA0";
  const bad = "0x8AD5a865cc1942B1b2b36C186403f89bfF512aa0"; // last 'A' lowered

  it("accepts lowercase and a correct mixed-case checksum", () => {
    expect(ADDRESS.safeParse(lower).success).toBe(true);
    expect(ADDRESS.safeParse(good).success).toBe(true);
    expect(ADDRESS.safeParse(` ${good} `).success).toBe(true);
  });

  it("refuses a mixed-case address with a wrong checksum", () => {
    const res = ADDRESS.safeParse(bad);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues[0]!.message).toBe("fund.safes.errors.addressChecksum");
    }
  });
});

describe("external owner holder", () => {
  const address = "0x9999999999999999999999999999999999999999";
  const owner = { address, label: "Treasurer" };
  const ok = { ...owner, holder: { name: "Ann" }, acknowledged: true };
  const firstMessage = (r: { error?: { issues: { message: string }[] } }) => r.error?.issues[0]?.message;

  it("takes a team member or a cleaned name", () => {
    expect(ExternalOwnerSchema.parse({ ...ok, holder: { userId: "u1" } }).holder).toEqual({ userId: "u1" });
    expect(ExternalOwnerSchema.parse({ ...ok, holder: { name: " Ann\u202E " } }).holder).toEqual({ name: "Ann" });
  });

  it("requires a holder", () => {
    for (const holder of [undefined, { name: "\u200B" }, {}, { userId: "u1", name: "Ann" }]) {
      const res = ExternalOwnerSchema.safeParse({ ...ok, holder });
      expect(res.success).toBe(false);
      expect(firstMessage(res)).toBe("fund.safes.errors.holderRequired");
    }
  });

  it("bounds the holder name", () => {
    expect(ExternalOwnerSchema.safeParse({ ...ok, holder: { name: "x".repeat(80) } }).success).toBe(true);
    const long = ExternalOwnerSchema.safeParse({ ...ok, holder: { name: "x".repeat(81) } });
    expect(firstMessage(long)).toBe("fund.safes.errors.holderNameTooLong");
  });

  it("requires the acknowledgement", () => {
    for (const acknowledged of [undefined, false]) {
      const res = ExternalOwnerSchema.safeParse({ ...ok, acknowledged });
      expect(firstMessage(res)).toBe("fund.safes.errors.acknowledgeRequired");
    }
  });

  it("applies the same rules to external ADD and SWAP owner changes", () => {
    for (const kind of ["ADD_OWNER", "SWAP_OWNER"] as const) {
      const change = { kind, oldOwner: address, threshold: 2, address };
      const parse = (extra: object) =>
        ProposeOwnerChangeSchema.safeParse({ safeId: "s", change: { ...change, ...extra } });
      expect(firstMessage(parse({ acknowledged: true }))).toBe("fund.safes.errors.holderRequired");
      expect(firstMessage(parse({ holder: { userId: "u2" } }))).toBe("fund.safes.errors.acknowledgeRequired");
      expect(parse({ holder: { userId: "u2" }, acknowledged: true }).success).toBe(true);
    }
  });

  it("asks no holder of a team member owner, but the signer address the form showed", () => {
    const KEY = "0x1d31F259eE307358a26dFb23EB365939E8641195";
    for (const kind of ["ADD_OWNER", "SWAP_OWNER"] as const) {
      const base = kind === "ADD_OWNER" ? { kind, threshold: 2 } : { kind, oldOwner: KEY };
      const ok = ProposeOwnerChangeSchema.safeParse({
        safeId: "s",
        change: { ...base, memberUserId: "u1", memberSignerAddress: KEY },
      });
      expect(ok.success).toBe(true);
      const missing = ProposeOwnerChangeSchema.safeParse({ safeId: "s", change: { ...base, memberUserId: "u1" } });
      expect(firstMessage(missing)).toBe("fund.safes.errors.passkey_missing");
    }
  });

  it("create: every team owner comes with the signer address the review showed", () => {
    const KEY = "0x1d31F259eE307358a26dFb23EB365939E8641195";
    const base = { name: "R", memberUserIds: ["u1", "u2"], externalOwners: [], threshold: 1 };
    expect(CreateSafeSchema.safeParse({ ...base, memberSignerAddresses: { u1: KEY, u2: KEY } }).success).toBe(true);
    expect(firstMessage(CreateSafeSchema.safeParse({ ...base, memberSignerAddresses: { u1: KEY } }))).toBe(
      "fund.safes.errors.passkey_missing",
    );
  });
});
