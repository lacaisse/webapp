#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Applies every migration to an empty database, checks the lockdown and checks
# that the result matches prisma/schema.prisma. Runs twice: on a plain Postgres,
# then with the Supabase API roles (anon, authenticated) present.
#
# PG_SERVER_URL: superuser URL of a THROWAWAY server, without a database name,
# e.g. postgresql://postgres:postgres@localhost:5432
set -euo pipefail

: "${PG_SERVER_URL:?set PG_SERVER_URL to a throwaway Postgres server}"

admin() { psql "$PG_SERVER_URL/$1" --no-psqlrc --quiet -v ON_ERROR_STOP=1; }

# The app connects as a plain role that owns its tables, not as a superuser.
admin postgres <<'SQL'
CREATE ROLE app LOGIN PASSWORD 'app';
SQL

app_url() {
  local host="${PG_SERVER_URL#*@}"
  echo "postgresql://app:app@${host}/$1"
}

check() {
  local db="$1" url
  url="$(app_url "$db")"

  DIRECT_URL="$url" DATABASE_URL="$url" npx prisma migrate deploy
  DIRECT_URL="$url" DATABASE_URL="$url" node scripts/check-db-lockdown.mjs

  # The script above fails only when the app itself would lose access. Also
  # require RLS on every table and no privilege for PUBLIC or the API roles.
  admin "$db" <<'SQL'
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'tables without row-level security: %', bad;
  END IF;

  SELECT string_agg(DISTINCT c.relname, ', ') INTO bad
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE n.nspname = 'public'
     AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'PUBLIC or an API role holds privileges on: %', bad;
  END IF;
END $$;
SQL

  DIRECT_URL="$url" DATABASE_URL="$url" npx prisma migrate diff \
    --from-config-datasource --to-schema prisma/schema.prisma --exit-code
}

echo "== plain Postgres"
admin postgres <<'SQL'
CREATE DATABASE plain OWNER app;
SQL
check plain

echo "== with the API roles"
admin postgres <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE DATABASE api_roles OWNER app;
SQL
# As on Supabase: the API roles get every privilege on new objects by default,
# so the migrations have something to take away.
admin api_roles <<'SQL'
ALTER DEFAULT PRIVILEGES FOR ROLE app IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE app IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
SQL
check api_roles

# The database-backed auth tests (session host binding, attempt limits, login
# passkey rules) need a migrated database, so they run here and not in `npm test`.
admin postgres <<'SQL'
CREATE DATABASE auth_db_test OWNER app;
SQL
auth_url="$(app_url auth_db_test)"
DIRECT_URL="$auth_url" DATABASE_URL="$auth_url" npx prisma migrate deploy
AUTH_DB_TEST_URL="$auth_url" npx vitest run services/auth/auth-core.db.test.ts
