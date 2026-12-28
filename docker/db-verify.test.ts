// SPDX-License-Identifier: AGPL-3.0-or-later
import pg from "pg";
import { describe, expect, it } from "vitest";

import {
  checksumSql,
  compareSnapshots,
  describeError,
  diffLists,
  isSameDatabase,
  isUnencryptedRemote,
  parseArgs,
} from "./db-verify.mjs";

const A = "postgres://app:s3cret@a.example.org:5432/one";
const B = "postgresql://app:s3cret@b.example.org:5432/two";

describe("db-verify parseArgs", () => {
  it("takes URLs and environment variables", () => {
    expect(parseArgs(["--source", A, "--target", B])).toEqual({ source: A, target: B, json: false });
    expect(parseArgs(["--json", "--target", "env:NEW", "--source", "env:OLD"], { OLD: A, NEW: ` ${B}\n` })).toEqual({
      source: A,
      target: B,
      json: true,
    });
  });

  it.each([
    ["nothing", []],
    ["one side only", ["--source", A]],
    ["a missing value", ["--source", "--target", B]],
    ["a repeated flag", ["--source", A, "--source", B]],
    ["the same URL twice", ["--source", A, "--target", A]],
    ["an unknown flag", ["--source", A, "--target", B, "--force"]],
    ["a stray URL", ["--source", A, "--target", B, A]],
    ["an unset variable", ["--source", A, "--target", "env:MISSING"]],
    ["a bad variable name", ["--source", A, "--target", "env:not-a-name"]],
    ["another scheme", ["--source", A, "--target", "mysql://app:s3cret@h/db"]],
  ])("refuses %s without quoting a value", (_what, argv) => {
    let message = "";
    try {
      parseArgs(argv, {});
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("s3cret");
  });
});

describe("db-verify isSameDatabase", () => {
  const id = { systemId: "7301", database: "lacaisse", databaseOid: "16385", startedAt: "2026-01-01 00:00:00.123456+00" };

  it("refuses the same database of the same cluster, whatever the role", () => {
    expect(isSameDatabase({ ...id, role: "a" }, { ...id, role: "b" })).toBe(true);
  });

  it("allows another database of the same cluster", () => {
    expect(isSameDatabase(id, { ...id, database: "copy", databaseOid: "16999" })).toBe(false);
  });

  it("allows another cluster, even with the same database name, oid and start time", () => {
    expect(isSameDatabase(id, { ...id, systemId: "7302" })).toBe(false);
  });

  it("falls back to oid and start time when a side has no identifier", () => {
    const blind = { ...id, systemId: null };
    expect(isSameDatabase(blind, blind)).toBe(true);
    expect(isSameDatabase(id, blind)).toBe(true);
    expect(isSameDatabase(id, { ...blind, startedAt: "2026-01-01 00:00:09.5+00" })).toBe(false);
    expect(isSameDatabase(id, { ...blind, databaseOid: "5" })).toBe(false);
  });
});

describe("db-verify isUnencryptedRemote", () => {
  const warns = (url: string) => isUnencryptedRemote(new pg.Client({ connectionString: url }));

  it.each([
    "postgres://u:p@db.example.org/x",
    "postgres://u:p@db.example.org/x?sslmode=disable",
    "postgres://u:p@203.0.113.7:5432/x",
    "postgres://u:p@172.32.0.1/x",
    "postgres://u:p@[2001:db8::1]/x",
  ])("warns for %s", (url) => expect(warns(url)).toBe(true));

  it.each([
    "postgres://u:p@db.example.org/x?sslmode=verify-full",
    "postgres://u:p@db.example.org/x?ssl=true",
    "postgres://u:p@localhost/x",
    "postgres://u:p@127.0.0.1/x?sslmode=disable",
    "postgres://u:p@[::1]/x",
    "postgres://u:p@10.0.0.6/x",
    "postgres://u:p@172.17.0.1/x",
    "postgres://u:p@192.168.1.2/x",
    "postgres://u:p@[fd00::1]/x",
    "postgres:///x?host=/tmp",
  ])("is quiet for %s", (url) => expect(warns(url)).toBe(false));
});

describe("db-verify describeError", () => {
  it("shows a server's message and hides a client-side one", () => {
    const server = Object.assign(new Error('database "x" does not exist'), { severity: "FATAL", code: "3D000" });
    expect(describeError(server)).toBe('database "x" does not exist');
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND s3cret"), { code: "ENOTFOUND" });
    expect(describeError(dns)).toBe("ENOTFOUND");
    expect(describeError(new Error("timeout expired"))).toBe("no answer within 10 s");
    expect(describeError(new Error("Invalid URL s3cret"))).not.toContain("s3cret");
  });
});

describe("db-verify checksumSql", () => {
  it("orders by the key independent of locale, or by the row without a key", () => {
    expect(checksumSql('Odd"Name', ["fundId", "address"])).toContain('public."Odd""Name"');
    expect(checksumSql("T", ["fundId", "address"])).toMatch(
      /ORDER BY \S+"fundId"::text COLLATE "C", \S+"address"::text COLLATE "C"/,
    );
    expect(checksumSql("T", [])).toMatch(/ORDER BY md5\(\S+::text\) COLLATE "C"/);
  });
});

function snap() {
  const table = (rows: string, checksum: string) => ({ owner: "lacaisse", rls: true, forced: false, rows, checksum });
  return {
    role: "lacaisse",
    tableNames: ["Fund", "Member"],
    columns: ["Fund.id #1 text not null", "Member.id #1 text not null"],
    enums: ["Role (OWNER, OPERATOR)"],
    indexes: ["Fund_pkey on Fund unique"],
    constraints: ["Fund_pkey on Fund type p"],
    migrations: ["init checksum abc finished 2026-01-01 00:00:00+00"],
    tables: { Fund: table("3", "f"), Member: table("17", "m") } as Record<string, Record<string, unknown>>,
  };
}

describe("db-verify compareSnapshots", () => {
  it("counts duplicates in lists", () => {
    expect(diffLists(["a", "a", "b"], ["a", "c"])).toEqual({ onlySource: ["a", "b"], onlyTarget: ["c"] });
  });

  it("finds equal snapshots the same, whatever the list order and the source's owner", () => {
    const source = snap();
    source.columns.reverse();
    source.role = "elsewhere";
    source.tables.Fund.owner = "elsewhere";
    source.tables.Fund.rls = false;
    const result = compareSnapshots(source, snap());
    expect(result.differences).toEqual([]);
    expect(result.same).toBe(true);
    expect(result.tables.map((t) => [t.name, t.sourceRows, t.targetRows, t.same])).toEqual([
      ["Fund", "3", "3", true],
      ["Member", "17", "17", true],
    ]);
  });

  it.each([
    ["a missing row", { rows: "16", checksum: "x" }, /Member: row count 17 -> 16/],
    ["a changed row", { checksum: "x" }, /Member: same row count, different content/],
    ["another owner", { owner: "other" }, /Member: target owner is other/],
    ["RLS off", { rls: false }, /Member: .*security off/],
    ["RLS forced", { forced: true }, /Member: .*forces/],
    ["an unreadable table", { rows: null, checksum: null, unreadable: true }, /Member: target role cannot read/],
  ])("reports %s on the target", (_what, change, expected) => {
    const target = snap();
    Object.assign(target.tables.Member, change);
    const result = compareSnapshots(snap(), target);
    expect(result.same).toBe(false);
    expect(result.differences).toHaveLength(1);
    expect(result.differences[0]).toMatch(expected);
    expect(result.tables.map((t) => t.same)).toEqual([true, false]);
  });

  it("reports a table on one side only", () => {
    const target = snap();
    target.tableNames.pop();
    delete target.tables.Member;
    expect(compareSnapshots(snap(), target).differences).toEqual(["table only in source: Member"]);
    expect(compareSnapshots(target, snap()).differences).toEqual(["table only in target: Member"]);
  });

  it.each(["columns", "enums", "indexes", "constraints", "migrations"] as const)("reports a difference in %s", (key) => {
    const target = snap();
    target[key][0] += " changed";
    expect(compareSnapshots(snap(), target).differences).toHaveLength(2);
  });

  it("does not call two empty databases the same", () => {
    const empty = { ...snap(), tableNames: [], columns: [], enums: [], indexes: [], constraints: [], migrations: [], tables: {} };
    expect(compareSnapshots(empty, empty).same).toBe(false);
  });
});
