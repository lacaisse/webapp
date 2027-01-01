#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Build the container image and run it the way the self-hosted runner does,
# against a throwaway Postgres 17 on a private Docker network, then print one
# line per check.
#
#   bash scripts/container-check.sh              build, check, clean up
#   IMAGE=<tag> bash scripts/container-check.sh  check an image already built
#
# Needs Docker, curl, openssl and perl. It talks to no remote service (the
# build and the first pull of postgres:17 aside) and removes its containers,
# network and files on the way out; the image stays. Exit 0 = every check
# passed.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN_ID="lc10-check-$$"
NET="$RUN_ID"
PG="$RUN_ID-postgres"
BLUE="$RUN_ID-blue"
GREEN="$RUN_ID-green"
ONEOFF="$RUN_ID-oneoff"
SCRATCH_ROOT="$HOME/lc10-scratch"
SCRATCH="$SCRATCH_ROOT/$RUN_ID"
ENV_FILE="$SCRATCH/app.env"
APEX="staging.lacaisse.eu"

# The runner's run flags (the network is this script's addition, to reach the
# stand-in database).
RUNNER_FLAGS=(
  --network "$NET"
  --env-file "$ENV_FILE"
  --read-only
  --tmpfs /tmp:size=256m
  --cap-drop ALL
  --security-opt no-new-privileges
  --memory 1g
  --pids-limit 512
)

ROWS=()
FAILED=0
FINISHED=0

row() { # <pass|FAIL|info> <check> <detail>
  ROWS+=("$(printf '%-5s %-46s %s' "$1" "$2" "$3")")
  if [ "$1" = FAIL ]; then FAILED=1; fi
  printf '  %-5s %s: %s\n' "$1" "$2" "$3"
}

expect() { # <check> <wanted> <got>
  if [ "$2" = "$3" ]; then row pass "$1" "$3"; else row FAIL "$1" "$3, expected $2"; fi
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ "$FINISHED" != 1 ]; then
    FAILED=1
    for c in "$BLUE" "$GREEN"; do
      if docker inspect "$c" >/dev/null 2>&1; then
        echo "--- last log lines of $c" >&2
        docker logs --tail 30 "$c" >&2 || true
      fi
    done
  fi
  docker rm -f -v "$BLUE" "$GREEN" "$ONEOFF" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$SCRATCH"
  rmdir "$SCRATCH_ROOT" 2>/dev/null || true
  if [ ${#ROWS[@]} -gt 0 ]; then
    printf '\n%-5s %-46s %s\n' "" "CHECK" "RESULT"
    printf '%s\n' "${ROWS[@]}"
  fi
  if [ "$FINISHED" != 1 ]; then
    echo "container check stopped before the end" >&2
    [ "$status" != 0 ] || status=1
  else
    status=$FAILED
    if [ "$FAILED" = 0 ]; then echo "container check passed"; else echo "container check FAILED" >&2; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

now() { perl -MTime::HiRes=time -e 'printf "%.2f", time'; }
since() { perl -MTime::HiRes=time -e 'printf "%.1f s", time - $ARGV[0]' "$1"; }

# A one-off container of the image, under the runner's flags. Extra `docker
# run` options go before `--`, the command after it. Sets OUT and STATUS.
oneoff() {
  local opts=()
  while [ "$1" != "--" ]; do
    opts+=("$1")
    shift
  done
  shift
  STATUS=0
  OUT=$(docker run --rm --name "$ONEOFF" "${RUNNER_FLAGS[@]}" ${opts[@]+"${opts[@]}"} "$IMAGE" "$@" 2>&1) || STATUS=$?
}

# A one-off that must exit 0; its output is shown when it does not.
step() { # <check> <detail when it passes> [docker options] -- <command>
  local check=$1 detail=$2 start
  shift 2
  start=$(now)
  oneoff "$@"
  if [ "$STATUS" = 0 ]; then
    row pass "$check" "exit 0, $(since "$start")${detail:+, $detail}"
  else
    echo "$OUT" >&2
    row FAIL "$check" "exit $STATUS"
  fi
}

psql_app() {
  docker exec "$PG" psql -U lacaisse -d lacaisse -h 127.0.0.1 -tAc "$1"
}

status_of() { # curl arguments -> the HTTP status, 000 when nothing answers
  curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" || true
}

start_server() { # <name>; sets BASE_URL_OF to http://127.0.0.1:<port>
  docker run -d --name "$1" --restart unless-stopped -p 127.0.0.1::3000 "${RUNNER_FLAGS[@]}" "$IMAGE" >/dev/null
  BASE_URL_OF="http://$(docker port "$1" 3000/tcp | head -n 1)"
}

# 200 on both health paths within 90 s, asked every 2 s like the runner does.
wait_healthy() { # <colour> <base url>
  local start live=000 ready=000
  start=$(now)
  for _ in $(seq 1 45); do
    live=$(status_of "$2/api/health")
    ready=$(status_of "$2/api/health/ready")
    if [ "$live" = 200 ] && [ "$ready" = 200 ]; then
      row pass "$1: /api/health and /api/health/ready" "200 and 200 after $(since "$start")"
      return 0
    fi
    sleep 2
  done
  row FAIL "$1: /api/health and /api/health/ready" "$live and $ready after 90 s"
  return 1
}

# A server's output must not hold a failed write to Next's image cache or an
# unhandled rejection.
log_clean() { # <colour> <container>
  local log bad
  log=$(docker logs "$2" 2>&1)
  bad=$(grep -E 'ENOENT|EROFS|EACCES|ENOSPC|unhandledRejection|Failed to write image' <<<"$log") || true
  if [ -z "$bad" ]; then
    row pass "$1: no cache error in the output" "none"
  else
    head -n 5 <<<"$bad" >&2
    row FAIL "$1: no cache error in the output" "$(wc -l <<<"$bad" | tr -d ' ') lines"
  fi
}

# --- image -------------------------------------------------------------------

if [ -z "${IMAGE:-}" ]; then
  IMAGE=lacaisse-container-check
  echo "building $IMAGE"
  if docker buildx version >/dev/null 2>&1; then
    docker build -t "$IMAGE" "$ROOT"
  else
    DOCKER_BUILDKIT=0 docker build -t "$IMAGE" "$ROOT"
  fi
fi
# `.Size` is the compressed content or the unpacked layers depending on the
# Docker image store, so the file system is measured as well.
BYTES=$(docker image inspect --format '{{.Size}}' "$IMAGE")
FS_KB=$(docker run --rm --network none -u 0 --entrypoint du "$IMAGE" -sxk / 2>/dev/null | cut -f1) || FS_KB=0
row info "image size" "$((FS_KB * 1024 / 1000000)) MB of files (docker reports $((BYTES / 1000000)) MB)"

# --- database and environment ------------------------------------------------

mkdir -p "$SCRATCH"
chmod 700 "$SCRATCH"
DB_PASSWORD=$(openssl rand -hex 16)
CRON_SECRET=$(openssl rand -hex 32)
ASK_TOKEN=$(openssl rand -hex 32)

docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" --network-alias db \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" postgres:17 >/dev/null
for _ in $(seq 1 60); do
  # Over TCP: the server that initialises the cluster only listens on a socket.
  if docker exec "$PG" pg_isready -q -h 127.0.0.1; then break; fi
  sleep 1
done
# One database and one owner role without superuser rights, as on the runner.
docker exec -i "$PG" psql -q -v ON_ERROR_STOP=1 -U postgres -h 127.0.0.1 >/dev/null <<SQL
CREATE ROLE lacaisse LOGIN PASSWORD '$DB_PASSWORD';
CREATE DATABASE lacaisse OWNER lacaisse;
CREATE DATABASE lacaisse_empty OWNER lacaisse;
SQL

DB_URL="postgresql://lacaisse:$DB_PASSWORD@db:5432/lacaisse"
cat >"$ENV_FILE" <<ENV
DATABASE_URL=$DB_URL
DIRECT_URL=$DB_URL
APP_DOMAIN=$APEX
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
APP_CRED_KEY=$(openssl rand -hex 32)
CRON_SECRET=$CRON_SECRET
HOSTNAME_ASK_TOKEN=$ASK_TOKEN
SEED_SYNTHETIC_OK=1
ENV

# --- release command and maintenance scripts ----------------------------------

step "release --check --seed (empty database)" "" -- node release/release.mjs --check --seed
MIGRATIONS=$(psql_app 'select count(*) from _prisma_migrations where finished_at is not null')
FILES=$(find "$ROOT/prisma/migrations" -name migration.sql | wc -l | tr -d ' ')
expect "migrations applied" "$FILES" "$MIGRATIONS"

step "release --check (again)" "" -- node release/release.mjs --check
case "$OUT" in
  *"No pending migrations"*) row pass "second release changes nothing" "no pending migrations" ;;
  *) row FAIL "second release changes nothing" "migrate did not say so" ;;
esac

step "scripts/rotate-app-cred-key (dry run)" "" \
  -e APP_CRED_KEY_PREVIOUS="$(openssl rand -hex 32)" -- node release/scripts/rotate-app-cred-key.mjs
step "scripts/rotate-app-cred-key --verify" "" -- node release/scripts/rotate-app-cred-key.mjs --verify
# The seed wrote encrypted cells, so another key must be refused, with row ids.
oneoff -e APP_CRED_KEY="$(openssl rand -hex 32)" -- node release/scripts/rotate-app-cred-key.mjs --verify
BAD_ROWS=$(grep -c ' id=' <<<"$OUT") || true
expect "--verify with another key" "exit 1, rows listed" \
  "exit $STATUS, $([ "$BAD_ROWS" -gt 0 ] && echo rows listed || echo no rows)"
step "scripts/renew-token-keys (dry run)" "" -- node release/scripts/renew-token-keys.mjs
step "scripts/renew-token-keys --apply" "" -- node release/scripts/renew-token-keys.mjs --apply
RELAYER_KEY=$(openssl rand -hex 32)
step "scripts/relayer-address" "" -e SAFE_RELAYER_PRIVATE_KEY="$RELAYER_KEY" \
  -- node release/scripts/relayer-address.mjs
if grep -Eqx '0x[0-9a-fA-F]{40}' <<<"$OUT"; then
  row pass "relayer-address output" "one address"
else
  row FAIL "relayer-address output" "not a single address"
fi
oneoff -- node release/scripts/relayer-address.mjs
expect "relayer-address without a key" 1 "$STATUS"
step "scripts/waive-subscription (list)" "" -- node release/scripts/waive-subscription.mjs
step "scripts/register-wallet-client" "" \
  -e WALLET_OAUTH_CLIENT_SECRET="$(openssl rand -hex 32)" -e CITIZENPAY_API_AUDIENCE=https://api.example.test \
  -- node release/scripts/register-wallet-client.mjs
step "scripts/sync-card-holders (dry run)" "" -- node release/scripts/sync-card-holders.mjs
# Against an empty database: both are read, and every table is reported missing
# (exit 1 alone could also be a crash).
TABLES=$(psql_app "select count(*) from pg_tables where schemaname = 'public'")
oneoff -e VERIFY_TARGET="${DB_URL}_empty" \
  -- node release/db-verify.mjs --source env:DATABASE_URL --target env:VERIFY_TARGET
MISSING=$(grep -c 'table only in source: ' <<<"$OUT") || true
expect "db-verify against an empty database" "exit 1, $TABLES of $TABLES tables missing" \
  "exit $STATUS, $MISSING of $TABLES tables missing"

# --- server --------------------------------------------------------------------

start_server "$BLUE"
BLUE_URL=$BASE_URL_OF
wait_healthy blue "$BLUE_URL"

ASK="$BLUE_URL/api/internal/hostname-allowed"
expect "ask: token, apex" 200 "$(status_of "$ASK?token=$ASK_TOKEN&domain=$APEX")"
expect "ask: token, www.<apex>" 404 "$(status_of "$ASK?token=$ASK_TOKEN&domain=www.$APEX")"
# A seeded fund is stored as <sub>.lacaisse.eu and served under this apex.
SUB=$(psql_app "select split_part(domain, '.', 1) from \"Fund\" where domain like '%.lacaisse.eu' order by domain limit 1")
if [ -n "$SUB" ]; then
  expect "ask: token, a seeded fund's host" 200 "$(status_of "$ASK?token=$ASK_TOKEN&domain=$SUB.$APEX")"
else
  row FAIL "ask: token, a seeded fund's host" "the seed left no fund"
fi
expect "ask: no token" 401 "$(status_of "$ASK?domain=$APEX")"
expect "ask: wrong token" 401 "$(status_of "$ASK?token=$(openssl rand -hex 32)&domain=$APEX")"

CRON_URL="$BLUE_URL/api/cron/auth-exchange-cleanup"
CRON_STATUS=$(status_of -H "Host: $APEX" -H "Authorization: Bearer $CRON_SECRET" "$CRON_URL")
case "$CRON_STATUS" in
  2??) row pass "cron with the bearer" "$CRON_STATUS" ;;
  *) row FAIL "cron with the bearer" "$CRON_STATUS, expected 2xx" ;;
esac
expect "cron without the bearer" 401 "$(status_of -H "Host: $APEX" "$CRON_URL")"

# --- optimized images ------------------------------------------------------------

# Status, type and cache state of the logo as the pages request it. The first
# answer is made on request, the second must come from the file under /tmp (the
# root file system is read-only).
optimized_image() {
  curl -s -o /dev/null -m 20 -H 'Accept: image/webp' \
    -w '%{http_code} %{content_type} %header{x-nextjs-cache}' \
    "$BLUE_URL/_next/image?url=%2Flogo.png&w=96&q=75" || true
}
expect "optimized image, first request" "200 image/webp MISS" "$(optimized_image)"
# The file is written after the answer is sent.
CACHED=0
for _ in $(seq 1 20); do
  CACHED=$(docker exec "$BLUE" sh -c 'find /tmp/images -type f -name "*.webp" 2>/dev/null | wc -l' | tr -d ' ') || CACHED=0
  if [ "$CACHED" != 0 ]; then break; fi
  sleep 0.5
done
expect "optimized image: files under /tmp/images" 1 "$CACHED"
expect "optimized image, second request" "200 image/webp HIT" "$(optimized_image)"

# --- two colours, idle memory, stop ---------------------------------------------

start_server "$GREEN"
GREEN_URL=$BASE_URL_OF
wait_healthy green "$GREEN_URL"
expect "blue still ready next to green" 200 "$(status_of "$BLUE_URL/api/health/ready")"

sleep 15
for c in "$BLUE" "$GREEN"; do
  row info "memory at idle, ${c##*-} (limit 1g)" "$(docker stats --no-stream --format '{{.MemUsage}}' "$c" | cut -d/ -f1 | tr -d ' ')"
done

START=$(now)
docker stop -t 10 "$BLUE" >/dev/null
TOOK=$(since "$START")
CODE=$(docker inspect --format '{{.State.ExitCode}}' "$BLUE")
# 143 = ended by SIGTERM after draining, 0 = the same; 137 = killed at 10 s.
case "$CODE" in
  0 | 143) row pass "docker stop -t 10" "exit $CODE in $TOOK" ;;
  *) row FAIL "docker stop -t 10" "exit $CODE in $TOOK, expected 0 or 143" ;;
esac
expect "green still ready after blue stopped" 200 "$(status_of "$GREEN_URL/api/health/ready")"
expect "no restarts (blue, green)" "0 0" \
  "$(docker inspect --format '{{.RestartCount}}' "$BLUE") $(docker inspect --format '{{.RestartCount}}' "$GREEN")"
log_clean blue "$BLUE"
log_clean green "$GREEN"

FINISHED=1
