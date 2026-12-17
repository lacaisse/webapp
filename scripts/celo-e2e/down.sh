#!/bin/zsh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Stops what up.sh started and deletes $E2E_DIR (cluster, logs, throwaway keys).
set -u
REPO=${0:A:h:h:h}
DIR=${E2E_DIR:-/tmp/lc3-e2e}
PG_BIN=${E2E_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
[[ -f $DIR/pids ]] && while read pid; do pkill -P $pid 2>/dev/null; kill $pid 2>/dev/null; done <$DIR/pids
[[ -n ${E2E_APP_PORT:-} ]] && lsof -tiTCP:$E2E_APP_PORT -sTCP:LISTEN | xargs kill 2>/dev/null
[[ -d $DIR/pg ]] && $PG_BIN/pg_ctl -D $DIR/pg stop -m fast >/dev/null
rm -rf $DIR
echo "down"
# next dev rewrites AGENTS.md: look at the diff, then restore it yourself.
git -C $REPO status --short AGENTS.md
