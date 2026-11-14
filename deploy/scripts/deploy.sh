#!/usr/bin/env bash
# Deploys an image to one environment, and rolls back by itself if it does not become healthy.
#   deploy/scripts/deploy.sh <dev|uat|prod> <image> [--expect-build <sha>]
#
# <image> is a full reference such as ghcr.io/owner/impulse:sha-1a2b3c4 or impulse:local.
# Steps:
#   1. prod only: back up the database (label pre-deploy); abort if that fails
#   2. pull the image (unless it already exists locally)
#   3. start the app on it; the app applies any new database migrations at startup
#   4. wait for /healthz (and, with --expect-build, for it to report that build)
#   5. healthy: record it as the current release. Not healthy: redeploy the previous release
#      and exit non-zero.
# Releases are recorded in deploy/state/<env>.current and <env>.previous (not in git).
#
# Database migrations are forward-only, so every release must keep working with the schema of
# the next one (add first, remove a release later). That is what makes an image rollback safe.
set -euo pipefail
cd "$(dirname "$0")/.."   # deploy/

env="${1:?usage: deploy.sh <dev|uat|prod> <image> [--expect-build <sha>]}"
image="${2:?usage: deploy.sh <dev|uat|prod> <image> [--expect-build <sha>]}"
shift 2
expect_build=""
while [[ $# -gt 0 ]]; do
  case "$1" in --expect-build) expect_build="${2:?}"; shift 2 ;; *) echo "Unknown option $1" >&2; exit 2 ;; esac
done
case "$env" in dev|uat|prod) ;; *) echo "Unknown environment: $env" >&2; exit 2 ;; esac
[[ -f "env/$env.env" ]] || { echo "Missing deploy/env/$env.env on this host." >&2; exit 1; }

mkdir -p state
current=$(cat "state/$env.current" 2>/dev/null || true)
# shellcheck disable=SC1090
port=$(. "env/$env.env"; echo "$HOST_PORT")

log() { echo "[deploy $env] $*"; }

start() { IMAGE="$1" docker compose -p "impulse-$env" -f compose.yml --env-file "env/$env.env" up -d --no-build app >/dev/null; }

healthy() {
  local want="$1" body
  for _ in $(seq 1 60); do
    body=$(curl -fsS "http://127.0.0.1:${port}/healthz" 2>/dev/null || true)
    if [[ "$body" == *'"ok":true'* ]] && { [[ -z "$want" ]] || [[ "$body" == *"\"build\":\"$want\""* ]]; }; then
      log "healthy: $body"
      return 0
    fi
    sleep 1
  done
  return 1
}

if [[ "$env" == prod ]]; then
  log "backing up the database before deploying"
  scripts/backup.sh prod pre-deploy
fi

if ! docker image inspect "$image" >/dev/null 2>&1; then
  log "pulling $image"
  docker pull -q "$image"
fi

log "starting $image (was: ${current:-none})"
start "$image"
if healthy "$expect_build"; then
  if [[ "$current" != "$image" ]]; then
    [[ -n "$current" ]] && echo "$current" > "state/$env.previous"
    echo "$image" > "state/$env.current"
  fi
  log "deployed $image"
  exit 0
fi

log "NOT HEALTHY. Last log lines:"
docker logs --tail 30 "impulse-$env-app-1" 2>&1 | sed 's/^/    /' || true
if [[ -n "$current" && "$current" != "$image" ]]; then
  log "rolling back to $current"
  start "$current"
  if healthy ""; then log "rolled back to $current"; else log "ROLLBACK ALSO UNHEALTHY: intervene by hand"; fi
else
  log "no previous release recorded, nothing to roll back to"
fi
exit 1
