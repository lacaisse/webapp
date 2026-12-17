#!/bin/zsh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Stops what up.sh started (the processes in $E2E_DIR/pids, nothing else) and
# deletes $E2E_DIR (cluster, logs, throwaway keys), but only a folder under /tmp
# that holds the rig's own marker file (written by up.sh).
set -u
REPO=${0:A:h:h:h}
DIR=${E2E_DIR:-/tmp/lc3-e2e}
PG_BIN=${E2E_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
case ${DIR:A} in /tmp/?*|/private/tmp/?*) ;; *) echo "refusing: $DIR is not a folder under /tmp"; exit 1;; esac
[[ -f $DIR/.celo-e2e-rig ]] || { echo "refusing: $DIR has no rig marker (.celo-e2e-rig), nothing stopped or deleted"; exit 1; }
[[ -f $DIR/pids ]] && while read pid; do pkill -P $pid 2>/dev/null; kill $pid 2>/dev/null; done <$DIR/pids
[[ -d $DIR/pg ]] && $PG_BIN/pg_ctl -D $DIR/pg stop -m fast >/dev/null
rm -rf $DIR
echo "down"
# next dev rewrites AGENTS.md: look at the diff, then restore it yourself.
git -C $REPO status --short AGENTS.md
