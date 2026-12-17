// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Read-only check of the database lockdown (migration 20261216120200_rls_lockdown).
//
//   node scripts/check-db-lockdown.mjs        # DATABASE_URL and DIRECT_URL from env / .env
//
// For each URL (the same one once when both are equal) it prints the role it
// connects as, whether that role is a superuser or bypasses RLS, who owns the
// tables in schema public, the tables without row-level security, tables with
// FORCE row-level security, and every privilege the Supabase API roles (anon,
// authenticated) or PUBLIC still hold there. It changes nothing.
//
// Why the runtime role matters: the tables have RLS enabled and no policies.
// The role that owns a table (or inherits from its owner) and a role with
// BYPASSRLS read and write as before; any other role sees no rows. So the
// runtime role (DATABASE_URL) must own the tables or bypass RLS. The app's
// tables are those owned by the owner of `_prisma_migrations`. Exit code 1
// when the runtime role does neither for some app table, with the list:
//   - tables WITH RLS it reaches only through grants: the app sees them empty;
//   - tables WITHOUT RLS it reaches through grants: the app works, but the
//     migration skipped them on purpose (lockdown incomplete).
// The fix in both cases is to run the app as the owning role, or to make the
// runtime role a member of it (GRANT <owner> TO <runtime role>, with INHERIT).
// Exit 2 when a database cannot be reached.
//
// DATABASE_CA_CERT (a PEM) makes the connection TLS-verified against that CA,
// like services/db/tls.ts.

import "dotenv/config";
import pg from "pg";

const TLS_URL_PARAMS = ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey", "sslpassword", "sslaccept", "sslnegotiation", "uselibpqcompat"];

function clientConfig(url) {
  const raw = process.env.DATABASE_CA_CERT;
  if (!raw) return { connectionString: url };
  const ca = raw.includes("\n") ? raw : raw.replace(/\\n/g, "\n");
  const u = new URL(url);
  for (const p of TLS_URL_PARAMS) u.searchParams.delete(p);
  return { connectionString: u.toString(), ssl: { ca, rejectUnauthorized: true } };
}

function redact(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    u.search = "";
    return u.toString();
  } catch {
    return "(unparsable URL)";
  }
}

const Q = {
  me: `SELECT current_user AS role, r.rolsuper AS super, r.rolbypassrls AS bypass, current_database() AS db
         FROM pg_roles r WHERE r.rolname = current_user`,
  // Every table in public (no extension members), with what the current role can do on it.
  tables: `
    SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls,
           c.relforcerowsecurity AS forced,
           pg_has_role(current_user, c.relowner, 'USAGE') AS owns,
           has_table_privilege(c.oid, 'SELECT') AS can_select
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relname`,
  // Privileges of anon / authenticated / PUBLIC on relations and routines in public.
  grants: `
    SELECT 'relation' AS kind, c.relname AS name, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
           string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS privileges
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) a
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
     GROUP BY 1, 2, 3
    UNION ALL
    SELECT 'routine', p.oid::regprocedure::text, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
           string_agg(a.privilege_type, ',')
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
     WHERE n.nspname = 'public'
       AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
       AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
     GROUP BY 1, 2, 3
     ORDER BY 1, 2, 3`,
  apiRoles: `SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') ORDER BY 1`,
};

function list(names, max = 12) {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} … (+${names.length - max})`;
}

async function inspect(label, url) {
  const client = new pg.Client(clientConfig(url));
  try {
    await client.connect();
  } catch (e) {
    console.error(`\n[${label}] ${redact(url)}\n  cannot connect: ${e.message}`);
    return { unreachable: true };
  }
  try {
    const me = (await client.query(Q.me)).rows[0];
    const tables = (await client.query(Q.tables)).rows;
    const grants = (await client.query(Q.grants)).rows;
    const apiRoles = (await client.query(Q.apiRoles)).rows.map((r) => r.rolname);

    console.log(`\n[${label}] ${redact(url)}`);
    console.log(`  role ${me.role} on ${me.db}: superuser=${me.super} bypassrls=${me.bypass}`);
    const owners = new Map();
    for (const t of tables) owners.set(t.owner, (owners.get(t.owner) ?? 0) + 1);
    console.log(`  tables in public: ${tables.length}, owners: ${[...owners].map(([o, n]) => `${o} (${n})`).join(", ") || "-"}`);
    console.log(`  API roles present: ${apiRoles.join(", ") || "none"}`);

    const noRls = tables.filter((t) => !t.rls).map((t) => t.name);
    console.log(`  without RLS (${noRls.length}): ${list(noRls) || "-"}`);
    const forced = tables.filter((t) => t.forced).map((t) => t.name);
    if (forced.length) console.log(`  FORCE RLS (${forced.length}, applies to the owner too): ${list(forced)}`);
    if (grants.length) {
      console.log(`  privileges of PUBLIC / API roles (${grants.length}):`);
      for (const g of grants.slice(0, 30)) console.log(`    ${g.kind} ${g.name}: ${g.grantee} ${g.privileges}`);
      if (grants.length > 30) console.log(`    … (+${grants.length - 30})`);
    } else {
      console.log("  privileges of PUBLIC / API roles: none");
    }

    // The app's tables: those owned by the owner of Prisma's migration table.
    // Tables of other owners in public (e.g. a Supabase feature's) are only listed above.
    const appOwner = tables.find((t) => t.name === "_prisma_migrations")?.owner ?? null;
    const appTables = appOwner ? tables.filter((t) => t.owner === appOwner) : tables;
    if (appOwner) console.log(`  app tables (owner of _prisma_migrations): ${appTables.length}, owner ${appOwner}`);
    const bypass = me.super || me.bypass;
    // App tables the role reaches through grants only (not owner, no bypass).
    const notOwned = bypass ? [] : appTables.filter((t) => !t.owns);
    const blind = notOwned.filter((t) => t.rls || t.forced).map((t) => t.name);
    const viaGrants = notOwned.filter((t) => !t.rls).map((t) => t.name);
    const forcedOwn = appTables.filter((t) => t.forced && t.owns && !bypass).map((t) => t.name);
    return { me, blind, viaGrants, forcedOwn, tables: tables.length };
  } finally {
    await client.end();
  }
}

const runtime = process.env.DATABASE_URL;
const direct = process.env.DIRECT_URL;
if (!runtime && !direct) {
  console.error("Set DATABASE_URL (runtime) and/or DIRECT_URL (migrations).");
  process.exit(2);
}

let exit = 0;
const runtimeResult = runtime ? await inspect("DATABASE_URL, runtime", runtime) : null;
const directResult =
  direct && direct !== runtime ? await inspect("DIRECT_URL, migrations", direct) : null;

if (runtimeResult?.unreachable || directResult?.unreachable) exit = 2;

if (runtimeResult && !runtimeResult.unreachable) {
  const { me, blind, viaGrants, forcedOwn } = runtimeResult;
  if (blind.length || forcedOwn.length) {
    exit = 1;
    console.error(
      `\n✗ runtime role ${me.role} neither owns nor bypasses RLS on ${blind.length + forcedOwn.length} table(s) with RLS: ` +
        `the app cannot use them (no rows visible, or no privilege at all). ${list([...blind, ...forcedOwn])}`,
    );
  }
  if (viaGrants.length) {
    exit = 1;
    console.error(
      `\n✗ runtime role ${me.role} is not the owner of ${viaGrants.length} table(s) and reaches them through grants; ` +
        `they were left without RLS. Run the app as the owner (or a member of it). ${list(viaGrants)}`,
    );
  }
  if (exit === 0) console.log(`\n✓ runtime role ${me.role} owns every app table or bypasses RLS`);
}
if (directResult && !directResult.unreachable && runtimeResult && !runtimeResult.unreachable &&
    directResult.me.role !== runtimeResult.me.role) {
  console.log(`\nnote: migrations run as ${directResult.me.role}, the app as ${runtimeResult.me.role}`);
}
if (!runtime) console.log("\nnote: DATABASE_URL is not set; the runtime role was not checked");

process.exit(exit);
