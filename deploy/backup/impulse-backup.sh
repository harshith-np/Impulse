#!/bin/sh
# Runs inside the backup container.
#   impulse-backup schedule               nightly at BACKUP_HOUR (UTC) for every environment
#   impulse-backup once <env|all> [label] one backup now; prints the file path(s)
#
# Dumps are pg_dump custom format, one file per environment per run:
#   /backups/<env>/impulse_<env>-<UTC timestamp>-<label>.dump
# Connects as the postgres superuser: the app roles are subject to row-level security, and a
# dump taken through them would silently contain no application data.
set -eu

ENVIRONMENTS="${BACKUP_ENVIRONMENTS:-dev uat prod}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
HOUR="${BACKUP_HOUR:-2}"
export PGHOST="${PGHOST:-postgres}" PGUSER="${PGUSER:-postgres}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >&2; }

backup_one() {
  env="$1"; label="$2"
  dir="/backups/$env"
  mkdir -p "$dir"
  file="$dir/impulse_${env}-$(date -u +%Y%m%dT%H%M%SZ)-${label}.dump"
  # Write to a temporary name first so a failed dump never looks like a good backup.
  pg_dump --format=custom --no-owner --dbname="impulse_${env}" --file="$file.partial"
  pg_restore --list "$file.partial" >/dev/null   # proves the archive is readable
  mv "$file.partial" "$file"
  log "backed up impulse_${env} -> $file ($(du -h "$file" | cut -f1))"
  echo "$file"
}

prune() {
  # Only scheduled backups expire. Manual and pre-deploy backups are kept until removed by hand.
  find /backups -name '*-nightly.dump' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/pruned /' >&2 || true
  find /backups -name '*.partial' -mmin +60 -delete 2>/dev/null || true
}

offsite() {
  if [ -n "${RCLONE_REMOTE:-}" ]; then
    rclone copy /backups "$RCLONE_REMOTE" --config /config/rclone.conf --include '*.dump'
    log "copied backups to $RCLONE_REMOTE"
  fi
}

run() {
  target="$1"; label="$2"
  if [ "$target" = all ]; then
    for e in $ENVIRONMENTS; do backup_one "$e" "$label"; done
  else
    backup_one "$target" "$label"
  fi
  prune
  offsite
}

case "${1:-schedule}" in
  once)
    run "${2:?usage: impulse-backup once <env|all> [label]}" "${3:-manual}"
    ;;
  schedule)
    log "scheduled backups at ${HOUR}:00 UTC for: $ENVIRONMENTS (keep ${KEEP_DAYS} days)"
    while true; do
      now=$(date -u +%s)
      next=$(date -u -d "$(date -u +%Y-%m-%d) ${HOUR}:00:00" +%s)
      [ "$next" -le "$now" ] && next=$((next + 86400))
      sleep $((next - now))
      run all nightly || log "BACKUP FAILED"
    done
    ;;
  *)
    echo "usage: impulse-backup schedule | once <env|all> [label]" >&2
    exit 2
    ;;
esac
