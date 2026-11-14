#!/usr/bin/env bash
# Replaces an environment's database with a backup file.
#   deploy/scripts/restore.sh <dev|uat|prod> <backup.dump> [--yes] [--no-start]
#
# Steps: back up the current database (label pre-restore), stop that environment's app, drop and
# recreate its database, restore the file, start the app and wait for /healthz.
# The file may come from any environment (a prod backup restored into uat is how UAT is seeded).
# --no-start leaves the app stopped, e.g. so seed-uat.sh can sanitise before anyone connects.
set -euo pipefail
cd "$(dirname "$0")/.."   # deploy/

env="${1:?usage: restore.sh <dev|uat|prod> <backup.dump> [--yes] [--no-start]}"
file="${2:?usage: restore.sh <dev|uat|prod> <backup.dump> [--yes] [--no-start]}"
shift 2
yes=false; start=true
for arg in "$@"; do
  case "$arg" in --yes) yes=true ;; --no-start) start=false ;; *) echo "Unknown option $arg" >&2; exit 2 ;; esac
done
case "$env" in dev|uat|prod) ;; *) echo "Unknown environment: $env" >&2; exit 2 ;; esac

# Accept paths relative to the repository root or to deploy/.
[[ -f "$file" ]] || file="../$file"
[[ -f "$file" ]] || { echo "Backup file not found: $1" >&2; exit 1; }

pg=impulse-infra-postgres-1
db="impulse_${env}"
role="impulse_${env}"
docker exec -i "$pg" pg_restore --list < "$file" >/dev/null || { echo "Not a readable backup file: $file" >&2; exit 1; }

if ! $yes || [[ "$env" == prod ]]; then
  echo "This REPLACES every record in the $env database with the contents of:"
  echo "  $file"
  read -r -p "Type the environment name ($env) to continue: " answer
  [[ "$answer" == "$env" ]] || { echo "Cancelled."; exit 1; }
fi

if docker exec "$pg" psql -U postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$db'" | grep -q 1; then
  echo "Backing up the current $env database first..."
  scripts/backup.sh "$env" pre-restore
fi

compose=(docker compose -p "impulse-$env" -f compose.yml --env-file "env/$env.env")
"${compose[@]}" stop app >/dev/null 2>&1 || true

echo "Restoring into $db..."
docker exec "$pg" dropdb -U postgres --if-exists --force "$db"
docker exec "$pg" createdb -U postgres --owner "$role" "$db"
docker exec "$pg" psql -U postgres -q -d "$db" -c "REVOKE ALL ON DATABASE \"$db\" FROM PUBLIC"
# --role makes every restored object owned by this environment's role, whatever the source was.
docker exec -i "$pg" pg_restore -U postgres --no-owner --role="$role" --exit-on-error -d "$db" < "$file"

if $start; then
  "${compose[@]}" up -d --no-build app >/dev/null
  # shellcheck disable=SC1090
  port=$(. "env/$env.env"; echo "$HOST_PORT")
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1; then echo "Restored $env and it is healthy."; exit 0; fi
    sleep 1
  done
  echo "Restored $env, but the app did not become healthy. Check: docker logs impulse-$env-app-1" >&2
  exit 1
fi
echo "Restored $env. The app is stopped (--no-start)."
