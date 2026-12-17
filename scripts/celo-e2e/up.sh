#!/bin/zsh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Brings the Celo end-to-end rig up: anvil forks of Gnosis and Celo, a scratch
# Postgres cluster, the seed plus five more admins, a relayer key made for this
# run, and `next dev` with the fail-closed interceptor (preload.cjs).
# Everything lives in $E2E_DIR (default /tmp/lc3-e2e); down.sh removes it.
set -euo pipefail

REPO=${0:A:h:h:h}
DIR=${E2E_DIR:-/tmp/lc3-e2e}
FOUNDRY=${E2E_FOUNDRY:?set E2E_FOUNDRY to a folder with anvil and cast}
PG_BIN=${E2E_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
GNOSIS_PORT=${E2E_GNOSIS_PORT:-8645} CELO_PORT=${E2E_CELO_PORT:-8646} PG_PORT=${E2E_PG_PORT:-55460} APP_PORT=${E2E_APP_PORT:-3000}
GNOSIS_FORK=${E2E_GNOSIS_FORK_URL:-https://rpc.gnosischain.com} CELO_FORK=${E2E_CELO_FORK_URL:-https://forno.celo.org}

case ${DIR:A} in /tmp/?*|/private/tmp/?*) ;; *) echo "refusing: E2E_DIR must be a folder under /tmp"; exit 1;; esac
[[ -d $DIR && -n "$(ls -A $DIR)" ]] && { echo "refusing: $DIR is not empty (run down.sh, or pick another E2E_DIR)"; exit 1; }
[[ -e $DIR/env.sh ]] && { echo "already up ($DIR/env.sh); run down.sh first"; exit 1; }
for p in $GNOSIS_PORT $CELO_PORT $PG_PORT $APP_PORT; do
  lsof -iTCP:$p -sTCP:LISTEN >/dev/null && { echo "port $p is busy"; exit 1; }
done
ls $REPO/.env* 2>/dev/null | grep -v '\.env\.example$' && { echo "refusing: an .env file would leak into the app"; exit 1; }
mkdir -p -m 700 $DIR
# down.sh deletes $DIR only when this marker is in it; the scripts check it too.
echo "celo-e2e rig $$ $(date -u +%FT%TZ)" >$DIR/.celo-e2e-rig
cast=$FOUNDRY/cast

# Forks: reads go to the public RPC, every write stays on 127.0.0.1.
$FOUNDRY/anvil --host 127.0.0.1 --port $GNOSIS_PORT --fork-url $GNOSIS_FORK --chain-id 100 >$DIR/anvil-gnosis.log 2>&1 &
echo $! >$DIR/pids
$FOUNDRY/anvil --host 127.0.0.1 --port $CELO_PORT --fork-url $CELO_FORK --chain-id 42220 --celo >$DIR/anvil-celo.log 2>&1 &
echo $! >>$DIR/pids
for p in $GNOSIS_PORT $CELO_PORT; do
  for i in {1..60}; do $cast chain-id -r http://127.0.0.1:$p >/dev/null 2>&1 && break; sleep 1; done
done
forkBlock() { $cast rpc anvil_nodeInfo -r http://127.0.0.1:$1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).forkConfig.forkBlockNumber))'; }

# Database.
LC_ALL=en_US.UTF-8 $PG_BIN/initdb -D $DIR/pg -U ${USER} --auth=trust >$DIR/initdb.log
LC_ALL=en_US.UTF-8 $PG_BIN/pg_ctl -D $DIR/pg -o "-p $PG_PORT -k $DIR" -l $DIR/pg.log start >/dev/null
$PG_BIN/createdb -h 127.0.0.1 -p $PG_PORT -U ${USER} lc3e2e

RELAYER_KEY=$($cast wallet new --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.data??j)[0].private_key)})')
DB="postgres://${USER}@127.0.0.1:$PG_PORT/lc3e2e?sslmode=disable"
cat >$DIR/env.sh <<EOF
export PATH="$PG_BIN:\$PATH"
export DATABASE_URL="$DB" DIRECT_URL="$DB"
export BETTER_AUTH_SECRET=$(openssl rand -hex 32) APP_CRED_KEY=$(openssl rand -hex 32) APP_DOMAIN=localhost
export ALCHEMY_API_KEY=e2e-not-a-key SAFE_RELAYER_PRIVATE_KEY=$RELAYER_KEY CRON_SECRET=$(openssl rand -hex 16) CRON_ALLOW_NONPROD=true
export NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1 NO_UPDATE_NOTIFIER=1 npm_config_update_notifier=false
export E2E_DIR=$DIR E2E_FOUNDRY=$FOUNDRY E2E_APP_PORT=$APP_PORT E2E_PG_PORT=$PG_PORT E2E_FUND_URL=http://alpha.localhost:$APP_PORT
export E2E_GNOSIS_RPC=http://127.0.0.1:$GNOSIS_PORT E2E_CELO_RPC=http://127.0.0.1:$CELO_PORT
export E2E_GNOSIS_FORK_BLOCK=$(forkBlock $GNOSIS_PORT) E2E_CELO_FORK_BLOCK=$(forkBlock $CELO_PORT)
export NODE_OPTIONS="--require $REPO/scripts/celo-e2e/preload.cjs"
EOF
# E2E_SIGNING_HOST=sign.localhost: the app runs with the signing host on (signing-host.mjs).
if [[ -n ${E2E_SIGNING_HOST:-} ]]; then
  [[ $E2E_SIGNING_HOST == *.localhost ]] || { echo "refusing: E2E_SIGNING_HOST must be <name>.localhost"; exit 1; }
  echo "export SIGNING_HOST=$E2E_SIGNING_HOST E2E_SIGN_URL=http://$E2E_SIGNING_HOST:$APP_PORT PORT=$APP_PORT" >>$DIR/env.sh
fi
chmod 600 $DIR/env.sh
source $DIR/env.sh
RELAYER=$($cast wallet address $RELAYER_KEY)
for p in $GNOSIS_PORT $CELO_PORT; do $cast rpc anvil_setBalance $RELAYER 0x56BC75E2D63100000 -r http://127.0.0.1:$p >/dev/null; done

cd $REPO
npx prisma migrate deploy >$DIR/migrate.log 2>&1
SEED_SYNTHETIC_OK=1 SEED_STAFF_PASSWORD=devpassword123 npx tsx scripts/seed-staging.ts >$DIR/seed.log 2>&1
# Five more admins of fund alpha, with the owner's password.
psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
do $$ declare pw text; uid uuid; n int; begin
  select a.password into pw from "Account" a join "User" u on u.id = a."userId"
    where u.email = 'owner.alpha@example.org' and a."providerId" = 'credential';
  for n in 2..6 loop
    insert into "User"(email, name, "globalRole", "createdAt", "updatedAt", "emailVerified")
      values ('admin' || n || '.alpha@example.org', 'Test Admin' || n, 'USER', now(), now(), true) returning id into uid;
    insert into "Account"("userId", "providerId", "accountId", password, "updatedAt") values (uid, 'credential', uid::text, pw, now());
    insert into "FundMember"(id, "userId", "fundId", role, "createdAt", "updatedAt")
      values (gen_random_uuid()::text, uid, 'seed-synthetic-fund-alpha', 'ADMIN', now(), now());
  end loop;
end $$;
SQL

npx next dev -p $APP_PORT >$DIR/dev.log 2>&1 &
echo $! >>$DIR/pids
for i in {1..120}; do curl -s -o /dev/null http://127.0.0.1:$APP_PORT/ && break; sleep 1; done
echo "up: app http://alpha.localhost:$APP_PORT (owner.alpha@example.org / devpassword123), relayer $RELAYER"
echo "next: source $DIR/env.sh && node scripts/celo-e2e/walk.mjs"
