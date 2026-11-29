// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.headers }));

import { psuIpAddress, singleIpAddress } from "./psu-ip";

describe("singleIpAddress", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["  203.0.113.7  ", "203.0.113.7"],
    ["203.0.113.7:51234", "203.0.113.7"],
    ["2001:db8::1", "2001:db8::1"],
    ["[2001:db8::1]", "2001:db8::1"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["fe80::1%eth0", "fe80::1"],
    ["[fe80::1%25en0]:8080", "fe80::1"],
    ["::ffff:203.0.113.7", "::ffff:203.0.113.7"],
  ])("accepts %j as %j", (raw, ip) => {
    expect(singleIpAddress(raw)).toBe(ip);
  });

  it.each([
    [null],
    [undefined],
    [""],
    ["   "],
    ["203.0.113.7, 10.0.0.1"],
    ["203.0.113.7,10.0.0.1"],
    ["203.0.113.7 10.0.0.1"],
    ["unknown"],
    ["example.com"],
    ["999.0.113.7"],
    ["203.0.113"],
    ["203.0.113.7:"],
    ["2001:db8::1:443:"],
    ["[203.0.113.7"],
    ["1".repeat(80)],
  ])("rejects %j", (raw) => {
    expect(singleIpAddress(raw)).toBeUndefined();
  });
});

describe("psuIpAddress", () => {
  beforeEach(() => {
    incoming.headers = new Headers();
  });

  it("reads the platform-set X-Forwarded-For", async () => {
    incoming.headers.set("x-forwarded-for", "198.51.100.4");
    await expect(psuIpAddress()).resolves.toBe("198.51.100.4");
  });

  it("sends nothing for a list (the platform replaces the header with one address)", async () => {
    incoming.headers.set("x-forwarded-for", "198.51.100.4, 10.0.0.1");
    await expect(psuIpAddress()).resolves.toBeUndefined();
  });

  it("ignores X-Real-IP (a client can send one through the container edge)", async () => {
    incoming.headers.set("x-real-ip", "198.51.100.4");
    await expect(psuIpAddress()).resolves.toBeUndefined();
  });

  it("is undefined with no forwarded address", async () => {
    await expect(psuIpAddress()).resolves.toBeUndefined();
  });
});
