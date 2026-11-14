#!/usr/bin/env bash
# Refreshes UAT with a sanitised copy of production.
#   deploy/scripts/seed-uat.sh [--yes]
# Takes a fresh prod backup, restores it into UAT with the app stopped, strips personal data
# (src/sanitise.ts), then starts UAT. Set SANITISE_TESTER_PASSWORD to let testers sign in as
# user-1@example.test, user-2@example.test, ... with their original roles.
set -euo pipefail
cd "$(dirname "$0")/.."   # deploy/

file=$(scripts/backup.sh prod uat-seed | tail -1)
scripts/restore.sh uat "$file" --no-start "$@"

echo "Removing personal data..."
compose=(docker compose -p impulse-uat -f compose.yml --env-file env/uat.env)
"${compose[@]}" run --rm --no-deps -e SANITISE_TESTER_PASSWORD="${SANITISE_TESTER_PASSWORD:-}" app node dist/scripts/sanitise.js
"${compose[@]}" up -d --no-build app >/dev/null
echo "UAT now holds a sanitised copy of prod from $file."
