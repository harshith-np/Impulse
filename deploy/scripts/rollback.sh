#!/usr/bin/env bash
# Puts an environment back on its previous release (the image deployed before the current one).
#   deploy/scripts/rollback.sh <dev|uat|prod>
# This changes the code only. If the release being undone damaged data, also restore the
# pre-deploy backup: deploy/scripts/restore.sh prod deploy/backups/prod/<...>-pre-deploy.dump
set -euo pipefail
cd "$(dirname "$0")/.."   # deploy/

env="${1:?usage: rollback.sh <dev|uat|prod>}"
previous=$(cat "state/$env.previous" 2>/dev/null || true)
current=$(cat "state/$env.current" 2>/dev/null || true)
[[ -n "$previous" ]] || { echo "No previous release recorded for $env." >&2; exit 1; }
echo "Rolling $env back from ${current:-unknown} to $previous"
scripts/deploy.sh "$env" "$previous"
# deploy.sh recorded the old current as previous, so running rollback again undoes the rollback.
