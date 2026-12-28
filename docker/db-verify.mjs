// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Read-only comparison of two copies of the app's database, schema public
// only. Run it after moving the data (scripts/db-move/README.md):
//
//   node db-verify.mjs --source <url|env:NAME> --target <url|env:NAME> [--json]
//
// `env:NAME` takes the URL from the environment variable NAME, which keeps it
// out of the process list. Compared: tables, columns (order, type, NOT NULL,
// has a default), enum labels, indexes and constraints (by name and kind),
// `_prisma_migrations`, and for every table the row count and a checksum over
// all rows. On the target also: the connected role owns every table, and
// row-level security is enabled but not forced (the owner keeps full access).
//
// Exit 0 = the same, 1 = differences, 2 = bad arguments, or a database that
// cannot be reached or read. It writes nothing (READ ONLY transactions) and
// prints no URL. Both sides must be idle to compare equal: each is read in one
// snapshot, but the two snapshots are not taken at the same instant.
//
// TLS follows the URLs (`sslmode=verify-full&sslrootcert=<file>`);
// DATABASE_CA_CERT is not used, because the two servers have different CAs.
//
// Plain JS on `pg` alone: it also runs from release/ in the runtime image.

import { fileURLToPath } from "node:url";
import pg from "pg";

const USAGE = "usage: node db-verify.mjs --source <url|env:NAME> --target <url|env:NAME> [--json]";

export class UsageError extends Error {}

/** `{ source, target, json }`; throws UsageError, never quoting a value (it may be a URL). */
export function parseArgs(argv, env = {}) {
  const out = { source: null, target: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      out.json = true;
    } else if (arg === "--source" || arg === "--target") {
      const key = arg.slice(2);
      if (out[key] !== null) throw new UsageError(`${arg} is given twice`);
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      out[key] = resolveUrl(arg, value, env);
    } else {
      throw new UsageError(`unknown argument at position ${i + 1}`);
    }
  }
  if (!out.source || !out.target) throw new UsageError("--source and --target are both required");
  if (out.source === out.target) throw new UsageError("--source and --target are the same URL");
  return out;
}

function resolveUrl(arg, value, env) {
  let url = value;
  if (value.startsWith("env:")) {
    const name = value.slice(4);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`${arg}: not a variable name after env:`);
    url = env[name]?.trim();
    if (!url) throw new UsageError(`${arg}: the variable ${name} is not set`);
  }
  if (!/^postgres(ql)?:\/\//.test(url)) throw new UsageError(`${arg} is not a postgres:// URL`);
  return url;
}

/** Entries of `a` that `b` lacks, and the reverse; duplicates count. */
export function diffLists(a, b) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  const onlySource = [];
  for (const x of a) {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    else onlySource.push(x);
  }
  const onlyTarget = [...left].flatMap(([x, n]) => Array(n).fill(x));
  return { onlySource, onlyTarget };
}

/** The lists of a snapshot that must be equal, with their labels. */
const LISTS = [
  ["tableNames", "table"],
  ["columns", "column"],
  ["enums", "enum"],
  ["indexes", "index"],
  ["constraints", "constraint"],
  ["migrations", "migration"],
];

/**
 * Compare two snapshots (see `snapshot`). Returns one entry per table found on
 * either side, plus every difference as a line of text.
 */
export function compareSnapshots(source, target) {
  const differences = [];
  for (const [key, label] of LISTS) {
    const { onlySource, onlyTarget } = diffLists(source[key], target[key]);
    for (const x of onlySource) differences.push(`${label} only in source: ${x}`);
    for (const x of onlyTarget) differences.push(`${label} only in target: ${x}`);
  }

  const names = [...new Set([...source.tableNames, ...target.tableNames])].sort();
  const tables = names.map((name) => {
    const s = source.tables[name] ?? null;
    const t = target.tables[name] ?? null;
    const problems = [];
    if (!s) problems.push("not in source");
    else if (!t) problems.push("not in target");
    else {
      if (t.unreadable) problems.push("target role cannot read it");
      else if (s.rows !== t.rows) problems.push(`row count ${s.rows} -> ${t.rows}`);
      else if (s.checksum !== t.checksum) problems.push("same row count, different content");
    }
    if (t) {
      if (t.owner !== target.role) problems.push(`target owner is ${t.owner}, connected as ${target.role}`);
      if (!t.rls) problems.push("target has row-level security off");
      if (t.forced) problems.push("target forces row-level security on the owner");
    }
    if (s && t) for (const p of problems) differences.push(`table ${name}: ${p}`);
    else if (t) for (const p of problems.slice(1)) differences.push(`table ${name}: ${p}`);
    return { name, sourceRows: s?.rows ?? null, targetRows: t?.rows ?? null, same: problems.length === 0, problems };
  });
  // Two empty databases are equal but prove nothing.
  if (names.length === 0) differences.push("no table in schema public on either side");
  return { same: differences.length === 0, tables, differences };
}

const notExtensionMember = (catalog, oid) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d
                WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

const Q = {
  tables: `
    SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
           c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
           ARRAY(SELECT a.attname::text
                   FROM pg_index i
                   CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, pos)
                   JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                  WHERE i.indrelid = c.oid AND i.indisprimary
                  ORDER BY k.pos) AS pk
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
       AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY c.relname`,
  // Numbered without the gaps dropped columns leave: those do not survive a dump.
  columns: `
    SELECT format('%s.%s #%s %s%s%s', c.relname, a.attname,
                  row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum),
                  format_type(a.atttypid, a.atttypmod),
                  CASE WHEN a.attnotnull THEN ' not null' ELSE '' END,
                  CASE WHEN a.atthasdef THEN ' default' ELSE '' END) AS v
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
       AND a.attnum > 0 AND NOT a.attisdropped
       AND ${notExtensionMember("pg_class", "c.oid")}`,
  enums: `
    SELECT format('%s (%s)', t.typname, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder)) AS v
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE t.typnamespace = 'public'::regnamespace
       AND ${notExtensionMember("pg_type", "t.oid")}
     GROUP BY t.oid, t.typname`,
  indexes: `
    SELECT format('%s on %s%s%s', i.relname, c.relname,
                  CASE WHEN x.indisunique THEN ' unique' ELSE '' END,
                  CASE WHEN x.indisvalid THEN '' ELSE ' invalid' END) AS v
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class c ON c.oid = x.indrelid
     WHERE c.relnamespace = 'public'::regnamespace
       AND ${notExtensionMember("pg_class", "c.oid")}`,
  constraints: `
    SELECT format('%s on %s type %s%s', k.conname, c.relname, k.contype,
                  CASE WHEN k.convalidated THEN '' ELSE ' not validated' END) AS v
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
     WHERE c.relnamespace = 'public'::regnamespace
       AND ${notExtensionMember("pg_class", "c.oid")}`,
  hasMigrations: `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS yes`,
  migrations: `
    SELECT format('%s checksum %s finished %s', migration_name, checksum,
                  COALESCE(finished_at::text, 'never')) AS v
      FROM public._prisma_migrations`,
};

/**
 * Row count and checksum of one table: md5 over the md5 of every row's text,
 * in primary-key order. The key is ordered as text under the "C" collation, so
 * databases with different locales agree; without a key the row hash orders.
 */
export function checksumSql(name, pk) {
  const row = pg.escapeIdentifier("__db_verify_row");
  const order = pk.length
    ? pk.map((c) => `${row}.${pg.escapeIdentifier(c)}::text COLLATE "C"`).join(", ")
    : `md5(${row}::text) COLLATE "C"`;
  return `SELECT count(*)::text AS rows,
                 md5(COALESCE(string_agg(md5(${row}::text), '' ORDER BY ${order}), '')) AS checksum
            FROM public.${pg.escapeIdentifier(name)} AS ${row}`;
}

// How a value prints depends on these, and they can differ per server or role.
// row_security = off turns silently hidden rows into an error.
const SESSION = `
  SET LOCAL TimeZone = 'UTC';
  SET LOCAL DateStyle = 'ISO, YMD';
  SET LOCAL IntervalStyle = 'postgres';
  SET LOCAL extra_float_digits = 1;
  SET LOCAL bytea_output = 'hex';
  SET LOCAL search_path = pg_catalog;
  SET LOCAL row_security = off;
  SET LOCAL statement_timeout = 0;
  SET LOCAL idle_in_transaction_session_timeout = 0`;

const INSUFFICIENT_PRIVILEGE = "42501";

async function snapshot(client) {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query(SESSION);
  const list = async (sql) => (await client.query(sql)).rows.map((r) => r.v);
  const role = (await client.query("SELECT current_user AS role")).rows[0].role;
  const found = (await client.query(Q.tables)).rows;
  const out = {
    role,
    tableNames: found.map((t) => t.name),
    columns: await list(Q.columns),
    enums: await list(Q.enums),
    indexes: await list(Q.indexes),
    constraints: await list(Q.constraints),
    migrations: [],
    tables: {},
  };
  const attempt = async (fn) => {
    await client.query("SAVEPOINT t");
    try {
      return await fn();
    } catch (e) {
      if (e.code !== INSUFFICIENT_PRIVILEGE) throw e;
      await client.query("ROLLBACK TO SAVEPOINT t");
      return null;
    }
  };
  if ((await client.query(Q.hasMigrations)).rows[0].yes) {
    out.migrations = (await attempt(() => list(Q.migrations))) ?? [];
  }
  for (const t of found) {
    const sum = await attempt(async () => (await client.query(checksumSql(t.name, t.pk))).rows[0]);
    out.tables[t.name] = {
      owner: t.owner,
      rls: t.rls,
      forced: t.forced,
      ...(sum ?? { rows: null, checksum: null, unreadable: true }),
    };
  }
  await client.query("ROLLBACK");
  return out;
}

/** The server's own message, or only an error code: a client-side message can quote the URL. */
export function describeError(e) {
  if (e?.severity && e?.message) return e.message;
  return e?.code ? String(e.code) : "connection failed (malformed URL, TLS or network)";
}

async function read(label, url) {
  let client;
  try {
    client = new pg.Client({ connectionString: url, application_name: "db-verify" });
    // A dropped connection also rejects the running query; without a listener it would crash.
    client.on("error", () => {});
    await client.connect();
    return await snapshot(client);
  } catch (e) {
    throw new Error(`${label}: ${describeError(e)}`);
  } finally {
    await client?.end().catch(() => {});
  }
}

function print({ same, tables, differences }) {
  for (const t of tables) {
    const rows = t.targetRows ?? t.sourceRows ?? "?";
    console.log(`${t.same ? "same" : "DIFF"}  ${t.name}  ${rows} rows${t.same ? "" : `  (${t.problems.join("; ")})`}`);
  }
  if (same) {
    const total = tables.reduce((n, t) => n + Number(t.targetRows), 0);
    console.log(`\nThe same: ${tables.length} tables, ${total} rows.`);
  } else {
    console.log(`\n${differences.length} difference(s):`);
    for (const d of differences) console.log(`  ${d}`);
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), process.env);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    return 2;
  }
  const [source, target] = await Promise.allSettled([
    read("source", args.source),
    read("target", args.target),
  ]);
  const failed = [source, target].filter((r) => r.status === "rejected");
  if (failed.length) {
    for (const f of failed) console.error(`cannot read ${f.reason.message}`);
    return 2;
  }
  const hidden = Object.entries(source.value.tables).filter(([, t]) => t.unreadable);
  if (hidden.length) {
    console.error(`cannot read source: its role may not read ${hidden.map(([n]) => n).join(", ")}`);
    return 2;
  }
  const result = compareSnapshots(source.value, target.value);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else print(result);
  return result.same ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => {
    process.exitCode = code;
  });
}
