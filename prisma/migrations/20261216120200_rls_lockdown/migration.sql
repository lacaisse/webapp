-- Database lockdown (2026-12-16): row-level security on the app's tables and
-- no table, sequence or function privileges for PUBLIC or the Supabase API
-- roles (anon, authenticated). The app reaches the database only through
-- Prisma as the role that owns the tables; that role keeps full access
-- (RLS is enabled, not forced, and has no policies), so nothing changes for
-- the app, before or after this deploy.
--
-- Only objects in schema public that the migrating role owns (or whose owner
-- it inherits from, unless it is a superuser) are touched; objects owned by
-- other roles and objects that belong to an extension are skipped, so the
-- migration also runs on a plain Postgres without the Supabase roles and on a
-- Supabase project with objects of its own in public.
--
-- If the runtime role (DATABASE_URL) is NOT the owner of the tables, it reads
-- them through grants. RLS without policies would then hide every row from it,
-- so a table on which a role other than the owner, a BYPASSRLS role, a
-- superuser or the API roles holds a grant is left without RLS (a WARNING
-- names it). Such a role also loses nothing here: only PUBLIC and the API
-- roles are revoked. `node scripts/check-db-lockdown.mjs` reports the runtime
-- role, the owners and every table without RLS; run it before and after.
--
-- Nothing the app uses is a function in schema public (no CREATE FUNCTION in
-- any migration, no extension installed by them); gen_random_uuid() is
-- pg_catalog's built-in and extension functions are skipped, so column
-- defaults keep working for every role.
--
-- Idempotent. With the 5 s lock timeout a busy table makes the migration fail
-- as a whole (it runs in one transaction): mark it rolled back
-- (`prisma migrate resolve --rolled-back 20261216120200_rls_lockdown`) and
-- deploy again.
--
-- Tables created by later migrations do not get RLS by themselves:
-- `npm run guard` (rule new-table-rls) requires each such migration to enable
-- it on the tables it creates.

SET lock_timeout = '5s';

DO $$
DECLARE
  me       oid     := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  me_super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
  api      text;
  holders  text;
  r        record;
BEGIN
  SELECT string_agg(quote_ident(rolname), ', ' ORDER BY rolname) INTO api
    FROM pg_roles WHERE rolname IN ('anon', 'authenticated');

  -- Tables, views, materialized views, foreign tables and sequences.
  FOR r IN
    SELECT c.oid, c.oid::regclass AS rel, c.relkind, c.relowner, c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND (c.relowner = me OR (NOT me_super AND pg_has_role(me, c.relowner, 'USAGE')))
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.oid
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC', r.rel);
      IF api IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %s', r.rel, api);
      END IF;
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.rel);
      IF api IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE %s FROM %s', r.rel, api);
      END IF;
    END IF;

    IF r.relkind IN ('r', 'p') AND NOT r.relrowsecurity THEN
      SELECT string_agg(DISTINCT quote_ident(g.rolname), ', ') INTO holders
        FROM pg_class c2
        CROSS JOIN LATERAL aclexplode(COALESCE(c2.relacl, acldefault('r', c2.relowner))) a
        JOIN pg_roles g ON g.oid = a.grantee
       WHERE c2.oid = r.oid
         AND NOT g.rolsuper AND NOT g.rolbypassrls
         AND NOT pg_has_role(g.oid, r.relowner, 'USAGE')
         AND g.rolname NOT IN ('anon', 'authenticated');
      IF holders IS NOT NULL THEN
        RAISE WARNING 'RLS not enabled on %: % reads it through a grant', r.rel, holders;
      ELSE
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.rel);
      END IF;
    END IF;
  END LOOP;

  -- Functions, procedures and aggregates (EXECUTE is granted to PUBLIC by default).
  FOR r IN
    SELECT p.oid::regprocedure AS fn
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND (p.proowner = me OR (NOT me_super AND pg_has_role(me, p.proowner, 'USAGE')))
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', r.fn);
    IF api IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON ROUTINE %s FROM %s', r.fn, api);
    END IF;
  END LOOP;

  -- Objects this role creates later.
  EXECUTE 'ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC';
  IF api IS NOT NULL THEN
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %s', api);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %s', api);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %s', api);
  END IF;
END $$;
