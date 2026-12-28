-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Read-only inventory of a source database before the move (README.md here).
-- One statement, so that an SQL editor shows all of it. It lists what the
-- rehearsal has to assume: version, size, extensions, and what schema public
-- holds beyond the tables, enums, indexes and constraints of the migrations.

WITH ext AS (
  SELECT classid, objid FROM pg_depend WHERE deptype = 'e'
), rel AS (
  SELECT c.* FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace
     AND NOT EXISTS (SELECT 1 FROM ext WHERE classid = 'pg_class'::regclass AND objid = c.oid)
), facts(n, what, name, detail) AS (
  SELECT 1, 'version', current_setting('server_version'), version()
  UNION ALL
  SELECT 2, 'database', current_database()::text,
         format('%s, encoding %s, collation %s, connected as %s', pg_size_pretty(pg_database_size(oid)),
                pg_encoding_to_char(encoding), datcollate, current_user)
    FROM pg_database WHERE datname = current_database()
  UNION ALL
  SELECT 3, 'extension', extname::text, format('%s in schema %s', extversion, extnamespace::regnamespace)
    FROM pg_extension
  UNION ALL
  SELECT 4, 'tables of', pg_get_userbyid(relowner)::text,
         format('%s tables, %s without RLS, %s: %s', count(*), count(*) FILTER (WHERE NOT relrowsecurity),
                pg_size_pretty(sum(pg_total_relation_size(oid))), string_agg(relname, ', ' ORDER BY relname))
    FROM rel WHERE relkind IN ('r', 'p') GROUP BY relowner
  UNION ALL
  (SELECT 5, 'largest table', relname::text, pg_size_pretty(pg_total_relation_size(oid))
     FROM rel WHERE relkind IN ('r', 'p') ORDER BY pg_total_relation_size(oid) DESC LIMIT 5)
  UNION ALL
  SELECT 6, 'enums', count(*)::text, string_agg(typname, ', ' ORDER BY typname)
    FROM pg_type t WHERE typnamespace = 'public'::regnamespace AND typtype = 'e'
     AND NOT EXISTS (SELECT 1 FROM ext WHERE classid = 'pg_type'::regclass AND objid = t.oid)
  UNION ALL
  -- From here on: nothing of the migrations. Each row needs a decision.
  SELECT 7, 'EXTRA relation', relname::text,
         CASE relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence'
                      WHEN 'f' THEN 'foreign table' ELSE relkind::text END
    FROM rel WHERE relkind NOT IN ('r', 'p', 'i', 'I', 't', 'c')
  UNION ALL
  SELECT 7, 'EXTRA type', typname::text, CASE typtype WHEN 'd' THEN 'domain' WHEN 'c' THEN 'composite' ELSE typtype::text END
    FROM pg_type t LEFT JOIN pg_class c ON c.oid = t.typrelid
   WHERE typnamespace = 'public'::regnamespace AND (typtype IN ('d', 'r') OR (typtype = 'c' AND c.relkind = 'c'))
     AND NOT EXISTS (SELECT 1 FROM ext WHERE classid = 'pg_type'::regclass AND objid = t.oid)
  UNION ALL
  SELECT 7, 'EXTRA routine', p.oid::regprocedure::text, 'owner ' || pg_get_userbyid(proowner)
    FROM pg_proc p WHERE pronamespace = 'public'::regnamespace
     AND NOT EXISTS (SELECT 1 FROM ext WHERE classid = 'pg_proc'::regclass AND objid = p.oid)
  UNION ALL
  SELECT 7, 'EXTRA trigger', t.tgname::text, format('on %s calls %s', r.relname, t.tgfoid::regprocedure)
    FROM pg_trigger t JOIN rel r ON r.oid = t.tgrelid WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 7, 'EXTRA policy', p.polname::text, 'on ' || r.relname FROM pg_policy p JOIN rel r ON r.oid = p.polrelid
  UNION ALL
  SELECT 7, 'EXTRA default', format('%s.%s', r.relname, a.attname), format('needs %s, which is outside public', p.oid::regprocedure)
    FROM pg_depend d
    JOIN pg_attrdef x ON x.oid = d.objid
    JOIN rel r ON r.oid = x.adrelid
    JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = x.adnum
    JOIN pg_proc p ON p.oid = d.refobjid
   WHERE d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_proc'::regclass
     AND p.pronamespace <> 'public'::regnamespace
  UNION ALL
  SELECT 7, 'EXTRA foreign key', k.conname::text, format('%s refers to %s', k.conrelid::regclass, k.confrelid::regclass)
    FROM pg_constraint k JOIN rel r ON r.oid = k.conrelid JOIN pg_class f ON f.oid = k.confrelid
   WHERE k.contype = 'f' AND f.relnamespace <> 'public'::regnamespace
  UNION ALL
  SELECT 8, 'publication', pubname::text, count(*) || ' tables of public'
    FROM pg_publication_tables WHERE schemaname = 'public' GROUP BY pubname
  UNION ALL
  SELECT 9, 'grants to', grantee, format('%s on %s relations', string_agg(DISTINCT privilege, ', '), count(DISTINCT oid))
    FROM (SELECT r.oid, a.privilege_type AS privilege,
                 CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END AS grantee
            FROM rel r CROSS JOIN LATERAL aclexplode(r.relacl) a WHERE a.grantee <> r.relowner) g
   GROUP BY grantee
)
SELECT what, name, detail FROM facts ORDER BY n, what, name;
