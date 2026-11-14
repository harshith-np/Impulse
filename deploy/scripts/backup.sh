#!/usr/bin/env bash
# Takes a backup now. Prints the path of each backup file (inside deploy/backups on the host).
#   deploy/scripts/backup.sh <dev|uat|prod|all> [label]
# Labels: "manual" (default), "pre-deploy", "pre-restore", ... Only "nightly" backups expire.
set -euo pipefail
target="${1:?usage: backup.sh <dev|uat|prod|all> [label]}"
label="${2:-manual}"
case "$target" in dev|uat|prod|all) ;; *) echo "Unknown environment: $target" >&2; exit 2 ;; esac
[[ "$label" =~ ^[a-z0-9-]+$ ]] || { echo "Label may only contain a-z, 0-9 and -" >&2; exit 2; }

container=impulse-infra-backup-1
docker inspect "$container" >/dev/null 2>&1 || { echo "Backup service is not running. Start the shared stack (compose.infra.yml) first." >&2; exit 1; }
# Paths come back as /backups/...; report them relative to the repository.
docker exec "$container" impulse-backup once "$target" "$label" | sed 's#^/backups/#deploy/backups/#'
