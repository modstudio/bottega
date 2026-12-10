#!/bin/bash
# Reclaim old Docker build cache and dangling images, run daily by the platform scheduler.
set -euo pipefail

if [[ "$(uname -s)" == "Darwin" ]]; then
  export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  docker_prune_log_directory="$HOME/Library/Logs/docker-prune"
else
  if [[ -z "${DOCKER_PRUNE_LOG_DIRECTORY:-}" ]]; then
    echo "DOCKER_PRUNE_LOG_DIRECTORY is required on Linux; the systemd unit sets it." >&2
    exit 64
  fi
  docker_prune_log_directory="$DOCKER_PRUNE_LOG_DIRECTORY"
fi

source "$(dirname "${BASH_SOURCE[0]}")/lib-logrotate.sh"
start_dated_log "$docker_prune_log_directory" 30

echo "===== $(date '+%Y-%m-%d %H:%M:%S') : starting ====="

# Docker availability is intentionally a run-time self-skip, not a setup-time condition.
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker prune skipped because Docker was unavailable: no docker command on PATH."
  echo "===== $(date '+%Y-%m-%d %H:%M:%S') : skipped ====="
  exit 0
fi

# Only a daemon that is not running is a skip; any other docker info failure is a fault.
info_status=0
info_output=$(docker info 2>&1) || info_status=$?
if [ "$info_status" -ne 0 ]; then
  if grep -qiE "cannot connect to the docker daemon|is the docker daemon running" <<<"$info_output"; then
    echo "Docker prune skipped because Docker was unavailable: the daemon is not running."
    echo "===== $(date '+%Y-%m-%d %H:%M:%S') : skipped ====="
    exit 0
  fi
  echo "docker info failed with status $info_status:"
  echo "$info_output"
  exit "$info_status"
fi

echo "===== Docker disk usage before prune ====="
docker system df

echo "===== Pruning build cache older than seven days ====="
docker builder prune --force --filter until=168h

echo "===== Pruning dangling images ====="
docker image prune --force

echo "===== Docker disk usage after prune ====="
docker system df

echo "===== $(date '+%Y-%m-%d %H:%M:%S') : done ====="
