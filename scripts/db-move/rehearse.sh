#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Rehearses the data move on this machine, start to end (README.md here):
#
#   bash scripts/db-move/rehearse.sh
#
# Creates two throwaway Postgres 17 clusters under $HOME/lc10-scratch on free
# ports of 127.0.0.1: a source shaped like Supabase and a plain target without
# any Supabase role. Runs move.sh from one to the other and checks the result.
# Both clusters are stopped and deleted at the end, also after a failure.
# Needs `npm ci` and the Postgres 17 programs (PG_BIN, else pg_config --bindir).

set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."

export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
unset PGHOST PGHOSTADDR PGPORT PGUSER PGPASSWORD PGPASSFILE PGDATABASE PGSERVICE PGOPTIONS PGSSLMODE PGSSLROOTCERT NODE_OPTIONS
# Set, so that no .env file of this checkout supplies a value.
export DATABASE_CA_CERT='' SEED_STAFF_PASSWORD='' SEED_ADMIN_PASSWORD=''

PG_BIN=${PG_BIN:-$(pg_config --bindir)}
export PG_BIN
for program in initdb pg_ctl psql pg_dump pg_restore; do
  case $("$PG_BIN/$program" --version) in
    *' 17.'*) ;;
    *) echo "$program in $PG_BIN is not version 17; set PG_BIN" >&2; exit 2 ;;
  esac
done
for file in node_modules/.bin/prisma node_modules/.bin/esbuild; do
  [ -x "$file" ] || { echo "$file is missing: run npm ci" >&2; exit 2; }
done

scratch=$HOME/lc10-scratch
mkdir -p "$scratch"
work=$(mktemp -d "$scratch/db-move.XXXXXX")
export TMPDIR=$work # the dump of move.sh lands here too
mkdir "$work/logs"

remove_clusters() {
  local name failed=0
  for name in source target; do
    if [ -f "$work/$name/postmaster.pid" ]; then
      "$PG_BIN/pg_ctl" -D "$work/$name" -m immediate -w stop >/dev/null || failed=1
    fi
  done
  # Keep the files of a server that would not stop: they are needed to find it.
  if [ $failed = 1 ]; then
    echo "a cluster did not stop: see $work" >&2
    return 1
  fi
  rm -rf "$work"
  rmdir "$scratch" 2>/dev/null || true
}
trap 'remove_clusters' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

password=$(openssl rand -hex 16)
printf '%s\n' "$password" >"$work/pw"

table=''
row() { table="$table$(printf '%-5s %4ss  %s' "$1" "$2" "$3")"$'\n'; }

# Runs a function in a subshell with its output in a log; stops at a failure.
step() { # title, function, args...
  local title=$1 log start=$SECONDS rc
  shift
  log="$work/logs/$(printf '%s' "$title" | tr -cs 'A-Za-z0-9' '-').log"
  echo "... $title"
  set +e
  (set -e; "$@") >"$log" 2>&1
  rc=$?
  set -e
  if [ $rc = 0 ]; then
    row ok $((SECONDS - start)) "$title"
    return
  fi
  row FAIL $((SECONDS - start)) "$title"
  echo "FAILED (exit $rc): $title. End of its output:" >&2
  tail -n 40 "$log" >&2
  printf '\n%s' "$table"
  exit 1
}

expect_exit() { # wanted code, command...
  local wanted=$1 rc=0
  shift
  "$@" || rc=$?
  [ $rc = "$wanted" ] || { echo "exit $rc, expected $wanted"; return 1; }
}

free_port() {
  local port
  while :; do
    port=$((20000 + RANDOM % 20000))
    lsof -nP -iTCP:$port -sTCP:LISTEN >/dev/null 2>&1 || { echo $port; return; }
  done
}

# The target gets another locale than the source, as a real one may have.
create_cluster() { # name, initdb options...
  local name=$1 attempt port
  shift
  "$PG_BIN/initdb" -D "$work/$name" -U admin --pwfile="$work/pw" -A scram-sha-256 -E UTF8 --no-sync "$@"
  cat >>"$work/$name/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
fsync = off
CONF
  for attempt in 1 2 3 4 5; do # another process may take the port first
    port=$(free_port)
    if "$PG_BIN/pg_ctl" -D "$work/$name" -l "$work/logs/server-$name.log" -o "-p $port" -w start; then
      echo "$port" >"$work/$name.port"
      return
    fi
  done
  return 1
}

create_clusters() {
  create_cluster source --locale=en_US.UTF-8 &
  local first=$!
  create_cluster target --locale-provider=builtin --locale=C.UTF-8
  wait $first
}

sql() { "$PG_BIN/psql" -XAtq -v ON_ERROR_STOP=1 -d "$@"; }

prepare_databases() {
  sql "$source_admin/postgres" -c 'CREATE DATABASE app'
  sql "$source_admin/app" -f scripts/db-move/standin.sql -c "ALTER ROLE lc10_src_owner PASSWORD '$password'"
  sql "$target_admin/postgres" -c "CREATE ROLE lacaisse LOGIN PASSWORD '$password'" \
    -c "CREATE ROLE other" -c 'CREATE DATABASE lacaisse OWNER lacaisse'
}

migrate() { DATABASE_URL=$1 DIRECT_URL=$1 node_modules/.bin/prisma migrate deploy; }

# The seed is bundled the way the image does it.
seed() {
  local bundle="$work/seed.mjs"
  node_modules/.bin/esbuild scripts/seed-staging.ts --bundle --platform=node --format=esm \
    --target=node22 --outfile="$bundle" --external:pg-native --log-level=warning \
    --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
  SEED_SYNTHETIC_OK=1 APP_CRED_KEY=$(openssl rand -hex 32) DATABASE_URL=$source_url DIRECT_URL=$source_url node "$bundle"
  sql "$source_url" -f scripts/db-move/awkward-rows.sql \
    -c 'ALTER PUBLICATION supabase_realtime ADD TABLE "Fund"'
}

inventory() {
  local out
  out=$(sql "$source_url" -f scripts/db-move/inventory.sql)
  echo "$out"
  grep -q '^version|17' <<<"$out"
  grep -qF 'tables of|lc10_src_owner|' <<<"$out"
  ! grep -q '^EXTRA' <<<"$out"
}

lockdown() { # url, API roles expected
  local out
  out=$(DATABASE_URL=$1 DIRECT_URL=$1 node scripts/check-db-lockdown.mjs) || { echo "$out"; return 1; }
  echo "$out"
  grep -qF 'without RLS (0): -' <<<"$out"
  grep -qF "API roles present: $2" <<<"$out"
  grep -qF 'privileges of PUBLIC / API roles: none' <<<"$out"
}

only_public() {
  local extra
  extra=$(sql "$target_admin/lacaisse" -c "
    SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema')
    UNION ALL SELECT 'extension ' || extname FROM pg_extension WHERE extname <> 'plpgsql'
    UNION ALL SELECT 'publication ' || pubname FROM pg_publication
    UNION ALL SELECT 'role ' || rolname FROM pg_roles WHERE rolname !~ '^pg_' AND rolname NOT IN ('admin', 'lacaisse', 'other')")
  [ -z "$extra" ] || { echo "$extra"; return 1; }
}

verify() { SOURCE=$source_url TARGET=$1 node docker/db-verify.mjs --source env:SOURCE --target env:TARGET; }

# A copy of the target with one change: db-verify must exit 1 and name it.
catches() { # copy name, expected text, sql
  local copy=$1 out
  sql "$target_admin/postgres" -c "CREATE DATABASE $copy TEMPLATE lacaisse OWNER lacaisse"
  sql "$target_admin/$copy" -c "$3"
  out=$(expect_exit 1 verify "$target_login/$copy") || { echo "$out"; return 1; }
  echo "$out"
  grep -qF "$2" <<<"$out"
  grep -qF '1 difference(s)' <<<"$out"
}

# One database under two URLs: exit 2, by the cluster's identifier and, where
# the role may not read that, by the server's start time.
refuses_same_database() {
  local out grant
  for grant in 'REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC' \
    'GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC'; do
    sql "$target_admin/lacaisse" -c "$grant"
    out=$(SOURCE="$target_url?application_name=x" TARGET=$target_url expect_exit 2 \
      node docker/db-verify.mjs --source env:SOURCE --target env:TARGET 2>&1) || { echo "$out"; return 1; }
    echo "$out"
    grep -qF 'are the same database' <<<"$out"
  done
}

refuses_filled_target() {
  local out
  out=$(expect_exit 1 bash scripts/db-move/move.sh "$source_url" "$target_url" 2>&1) || { echo "$out"; return 1; }
  echo "$out"
  grep -qF 'is not empty' <<<"$out"
}

nothing_pending() {
  local out
  out=$(migrate "$target_url" 2>&1) || { echo "$out"; return 1; }
  echo "$out"
  grep -qF 'No pending migrations to apply' <<<"$out"
}

no_password_in_logs() { ! grep -rlF "$password" "$work/logs"; }

step 'create two throwaway clusters' create_clusters
source_port=$(cat "$work/source.port")
target_port=$(cat "$work/target.port")
source_admin="postgresql://admin:$password@127.0.0.1:$source_port"
target_admin="postgresql://admin:$password@127.0.0.1:$target_port"
source_url="postgresql://lc10_src_owner:$password@127.0.0.1:$source_port/app"
target_login="postgresql://lacaisse:$password@127.0.0.1:$target_port"
target_url="$target_login/lacaisse"

step 'source: Supabase stand-in; target: empty database' prepare_databases
step 'source: prisma migrate deploy' migrate "$source_url"
step 'source: seed and awkward rows' seed
step 'source: lockdown check' lockdown "$source_url" 'anon, authenticated'
step 'source: inventory query finds nothing extra' inventory
step 'move.sh: dump and restore' bash scripts/db-move/move.sh "$source_url" "$target_url"
cat "$work/logs/move-sh-dump-and-restore.log"
step 'target: lockdown check, no API role' lockdown "$target_url" none
step 'target: nothing outside schema public came along' only_public
step 'db-verify: source and target the same' verify "$target_url"
tail -n 1 "$work/logs/db-verify-source-and-target-the-same.log"
step 'db-verify catches a changed row' catches changed 'table Merchant: same row count, different content' \
  "UPDATE \"Merchant\" SET latitude = 0 WHERE id = 'rehearsal-1'"
step 'db-verify catches a missing row' catches missing 'table Merchant: row count' \
  "DELETE FROM \"Merchant\" WHERE id = 'rehearsal-4'"
step 'db-verify catches a wrong owner' catches owner 'table Merchant: target owner is other' \
  'GRANT other TO lacaisse; ALTER TABLE "Merchant" OWNER TO other'
step 'db-verify refuses one database under two URLs' refuses_same_database
step 'move.sh refuses a target that is not empty' refuses_filled_target
step 'target: prisma migrate deploy has nothing to do' nothing_pending
step 'no password in any output' no_password_in_logs

trap - EXIT
start=$SECONDS
if remove_clusters; then row ok $((SECONDS - start)) 'clusters stopped and deleted'
else row FAIL $((SECONDS - start)) 'clusters stopped and deleted'; fi
printf '\n%s' "$table"
case $table in *FAIL*) exit 1 ;; esac
echo "All steps passed in $SECONDS s."
