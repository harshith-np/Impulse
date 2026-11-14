#!/usr/bin/env bash
# Proves a backup can be restored, without touching any environment.
#   deploy/scripts/rehearse-restore.sh [env=prod] [backup.dump]
# With no file, takes a fresh backup first. Restores it into a temporary database, compares row
# counts table by table with the live database, then drops the temporary database.
# Exit status 0 only if every table matches. Run it after any change to the backup setup, and
# regularly (monthly) against prod.
set -euo pipefail
cd "$(dirname "$0")/.."   # deploy/

env="${1:-prod}"
file="${2:-}"
pg=impulse-infra-postgres-1
live="impulse_${env}"
check="impulse_restore_check"

if [[ -z "$file" ]]; then file=$(scripts/backup.sh "$env" rehearsal | tail -1); fi
[[ -f "$file" ]] || file="../$file"
[[ -f "$file" ]] || { echo "Backup file not found." >&2; exit 1; }
echo "Rehearsing restore of $file"

docker exec "$pg" dropdb -U postgres --if-exists --force "$check"
docker exec "$pg" createdb -U postgres "$check"
trap 'docker exec "$pg" dropdb -U postgres --if-exists --force "$check" >/dev/null 2>&1 || true' EXIT
docker exec -i "$pg" pg_restore -U postgres --no-owner --exit-on-error -d "$check" < "$file"

# Superuser connections bypass row-level security, so these counts include every organisation.
counts() {
  docker exec "$pg" psql -U postgres -d "$1" -At -c "
    SELECT string_agg(format('%s=%s', t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', t), false, true, '')))[1]::text), ' ' ORDER BY t)
    FROM unnest(ARRAY['organisations','users','memberships','kv_store','sessions','invitations','audit_log','schema_migrations']) AS t"
}
live_counts=$(counts "$live")
restored_counts=$(counts "$check")
echo "live:     $live_counts"
echo "restored: $restored_counts"
if [[ "$live_counts" == "$restored_counts" ]]; then
  echo "OK: the backup restores completely."
else
  echo "MISMATCH: data changed since the backup was taken, or the restore is incomplete." >&2
  exit 1
fi
