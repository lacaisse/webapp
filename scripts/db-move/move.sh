#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Copies the app's data (schema public, nothing else) from one Postgres into an
# EMPTY database of another:
#
#   bash scripts/db-move/move.sh <source-url> <target-url>
#
# Connect to the source as the role that owns the tables and to the target as
# the app's role: it becomes the owner of everything. The restore is one
# transaction, so a failure leaves the target empty. Check the result with
# scripts/check-db-lockdown.mjs and docker/db-verify.mjs (README.md here).
#
# No URL is printed. Arguments show in the process list: leave the passwords
# out of the URLs and put them in a PGPASSFILE where others can log in.
# PG_BIN = directory of the Postgres 17 client programs (default: from PATH).

set -euo pipefail
umask 077

if [ $# -ne 2 ]; then
  echo "usage: move.sh <source-url> <target-url>" >&2
  exit 2
fi
source_url=$1
target_url=$2
bin=${PG_BIN:+$PG_BIN/}

work=$(mktemp -d "${TMPDIR:-/tmp}/db-move.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# One value from a database. libpq quotes parts of a URL it cannot parse, so
# only messages that come from a connection attempt or the server are shown.
ask() { # label, url, sql
  if ! "${bin}psql" -XAtq -v ON_ERROR_STOP=1 -d "$2" -c "$3" 2>"$work/err"; then
    echo "[move] cannot query the $1 database" >&2
    grep -E '^(psql: error: connection to server|ERROR:)' "$work/err" >&2 || true
    return 1
  fi
}

ask source "$source_url" "SELECT 1" >/dev/null
found=$(ask target "$target_url" "
  SELECT (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace)
       + (SELECT count(*) FROM pg_type WHERE typnamespace = 'public'::regnamespace)
       + (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace)")
if [ "$found" != 0 ]; then
  echo "[move] refused: schema public of the target is not empty ($found objects)" >&2
  exit 1
fi

echo "[move] dump"
start=$SECONDS
"${bin}pg_dump" --schema=public --no-owner --no-acl -Fc --file="$work/public.dump" --dbname="$source_url"
echo "[move] dump took $((SECONDS - start)) s, $(($(wc -c <"$work/public.dump") / 1024)) KiB"

# --schema=public here too: the dump holds `CREATE SCHEMA public`, which every
# new database already has. With the option the contents are restored and the
# schema itself is not.
echo "[move] restore"
start=$SECONDS
"${bin}pg_restore" --schema=public --no-owner --no-acl --single-transaction --exit-on-error \
  --dbname="$target_url" "$work/public.dump"
echo "[move] restore took $((SECONDS - start)) s"
