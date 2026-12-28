-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Makes an empty database look like a Supabase project as far as moving the
-- app's data is concerned. Only scripts/db-move/rehearse.sh runs it, as the
-- superuser of a throwaway cluster, BEFORE the app's migrations: roles are
-- cluster-wide and carry the real names, because the migrations look for them.
--
-- `lc10_src_owner` stands in for Supabase's `postgres`: no superuser, but
-- BYPASSRLS, and the owner of the app's tables. rehearse.sh gives it a password.

\set ON_ERROR_STOP on

CREATE ROLE anon NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
CREATE ROLE authenticator NOLOGIN NOINHERIT;
CREATE ROLE supabase_admin NOLOGIN SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS;
CREATE ROLE lc10_src_owner LOGIN CREATEDB CREATEROLE REPLICATION BYPASSRLS;
GRANT anon, authenticated, service_role TO authenticator;
GRANT anon, authenticated, service_role TO lc10_src_owner;

SELECT format('GRANT ALL ON DATABASE %I TO lc10_src_owner', current_database()) \gexec

-- Schemas next to public. The app's role may look into them but owns nothing.
CREATE SCHEMA extensions AUTHORIZATION supabase_admin;
CREATE SCHEMA auth AUTHORIZATION supabase_admin;
CREATE SCHEMA storage AUTHORIZATION supabase_admin;
GRANT USAGE ON SCHEMA extensions, auth, storage TO anon, authenticated, service_role, lc10_src_owner;

CREATE EXTENSION pgcrypto SCHEMA extensions;
CREATE EXTENSION "uuid-ossp" SCHEMA extensions;

SET ROLE supabase_admin;
CREATE TABLE extensions.standin (id int PRIMARY KEY, note text);
CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(), name text);
ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
INSERT INTO extensions.standin VALUES (1, 'must not be moved');
INSERT INTO auth.users (email) VALUES ('must-not-be-moved@example.org');
INSERT INTO storage.objects (name) VALUES ('must not be moved');
RESET ROLE;

-- Schema public: open to the API roles, now and for everything created later.
GRANT ALL ON SCHEMA public TO lc10_src_owner;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE lc10_src_owner IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE lc10_src_owner IN SCHEMA public
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE lc10_src_owner IN SCHEMA public
  GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;

-- rehearse.sh adds one of the app's tables to it after the migrations.
CREATE PUBLICATION supabase_realtime;
ALTER PUBLICATION supabase_realtime OWNER TO lc10_src_owner;
