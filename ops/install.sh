#!/bin/bash
# Install/refresh the launchd agents by rendering this installation's plist
# templates with absolute paths and (re)bootstrapping them. Idempotent.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [[ -f "$SCRIPT_ROOT/bin/bottega" && -x "$SCRIPT_ROOT/bin/bottega" ]]; then
    exec "$SCRIPT_ROOT/bin/bottega" machine setup apply
  fi
  if PRODUCT_BIN="$(command -v bottega)"; then
    exec "$PRODUCT_BIN" machine setup apply
  fi
  echo "refusing to install macOS launchd agents on this host: missing bottega binary; run bottega machine setup apply" >&2
  exit 1
fi

SCRIPT_CONCERN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_ROOT="$(cd "$SCRIPT_CONCERN/.." && pwd)"
INSTALL_ROOT="$(bun --no-env-file "$SCRIPT_ROOT/shared/install-root.ts" root "$SCRIPT_CONCERN")"
PRODUCT_BIN="$INSTALL_ROOT/bin/$(bun --no-env-file -e 'console.log(require(process.argv[1]).name)' "$INSTALL_ROOT/package.json")"
CONCERN="$INSTALL_ROOT/ops"
STATE_HOME_ENV="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" environment)"
STATE_HOME="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" root)"
RECORD_SYNC_QUEUE="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" orchestrator record-sync-queue)"
RECORD_SYNC_MARKER="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" orchestrator record-sync-marker)"
MODEL_HOST="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get model_host.ssh_alias)"
TUNNEL_LOCAL_PORT="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get model_host.tunnel_local_port)"
TUNNEL_REMOTE_PORT="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get model_host.tunnel_remote_port)"
RECORD_TUNNEL_APP="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get record.tunnel_app)"
RECORD_TUNNEL_LOCAL_PORT="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get record.tunnel_local_port)"
RECORD_TUNNEL_REMOTE_PORT="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get record.tunnel_remote_port)"
FLYCTL="$(command -v flyctl || true)"
# The spare night starts when spare.start_time says; the template's start hour
# and minute are derived from it here so the installed plist follows the same
# source the runner reads, and never carries a literal placeholder into an
# <integer> element that launchd would refuse.
SPARE_START_TIME="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get spare.start_time)"
if [[ ! "$SPARE_START_TIME" =~ ^([0-9]{1,2}):([0-9]{2})$ ]]; then
  echo "refusing to install: spare.start_time is not HH:MM (got '${SPARE_START_TIME}')" >&2
  exit 1
fi
SPARE_START_HOUR=$((10#${BASH_REMATCH[1]}))
SPARE_START_MINUTE=$((10#${BASH_REMATCH[2]}))
if ((SPARE_START_HOUR > 23 || SPARE_START_MINUTE > 59)); then
  echo "refusing to install: spare.start_time is not HH:MM (got '${SPARE_START_TIME}')" >&2
  exit 1
fi
if [[ -f "$INSTALL_ROOT/.git" ]]; then
  GIT_COMMON_DIR="$(git -C "$INSTALL_ROOT" rev-parse --path-format=absolute --git-common-dir)"
  MAIN_CHECKOUT="$(cd "$GIT_COMMON_DIR/.." && pwd)"
  echo "refusing to install launchd agents from linked worktree $INSTALL_ROOT; run $MAIN_CHECKOUT/ops/install.sh from the main checkout $MAIN_CHECKOUT" >&2
  exit 1
fi
AGENTS_DIR="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"
LOAD_WAIT_TRIES=20
LOAD_WAIT_SECONDS=0.25
FAILED_LABELS=()

wait_unloaded() {
  local tries=0
  while launchctl print "gui/$UID_NUM/$1" >/dev/null 2>&1; do
    ((++tries > LOAD_WAIT_TRIES)) && return 0
    sleep "$LOAD_WAIT_SECONDS"
  done
}

bootstrap_with_retry() {
  local tries=0
  until launchctl bootstrap "gui/$UID_NUM" "$1"; do
    ((++tries >= LOAD_WAIT_TRIES)) && return 1
    sleep "$LOAD_WAIT_SECONDS"
  done
}

remove_skipped_agent() {
  local label="$1"
  local reason="$2"
  local target="$AGENTS_DIR/$label.plist"
  local was_present=false

  if launchctl print "gui/$UID_NUM/$label" >/dev/null 2>&1 || [[ -e "$target" || -L "$target" ]]; then
    was_present=true
  fi
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  wait_unloaded "$label"
  rm -f "$target"

  if [[ "$was_present" == true ]]; then
    echo "removed existing agent; skipped: $label ($reason)"
  else
    echo "skipped: $label ($reason)"
  fi
}

mkdir -p "$AGENTS_DIR" "$HOME/Library/Logs/brew-upgrade" "$HOME/Library/Logs/docker-prune" \
  "$HOME/Library/Logs/projects-refresh" \
  "$HOME/Library/Logs/orch-monitor" "$HOME/Library/Logs/orch-load-sample" \
  "$HOME/Library/Logs/orch-fix-defect" \
  "$HOME/Library/Logs/orch-canon-eval" "$HOME/Library/Logs/orch-canon-audit" \
  "$HOME/Library/Logs/orch-canon-mirror" "$HOME/Library/Logs/orch-board-watch" \
  "$HOME/Library/Logs/orch-spare" "$RECORD_SYNC_QUEUE"

remove_skipped_agent "com.user.orch-settings-apply" "retired; settings apply runs at session start"

if [[ -z "${BOTTEGA_HOSTED_URL:-}" ]]; then
  hosted_labels="$(grep -l "__HUB_HOSTED_URL__" "$CONCERN"/launchd/*.plist.template | xargs -n1 basename | sed 's/\.plist\.template$//' | paste -sd ' ' -)"
  echo "warning: BOTTEGA_HOSTED_URL is unset for ${hosted_labels}; set BOTTEGA_HOSTED_URL and rerun ops/install.sh" >&2
fi

for tmpl in "$CONCERN"/launchd/*.plist.template; do
  label="$(basename "$tmpl" .plist.template)"

  skip_reason="$(bun --no-env-file "$INSTALL_ROOT/shared/launch-agent-skip.ts" skip-reason "$label")"
  if [[ -n "$skip_reason" ]]; then
    remove_skipped_agent "$label" "$skip_reason"
    continue
  fi
  if [[ "$label" == "com.user.local-model-tunnel" ]]; then
    mkdir -p "$HOME/Library/Logs/local-model-tunnel"
  fi
  if [[ "$label" == "com.user.record-tunnel" ]]; then
    mkdir -p "$HOME/Library/Logs/record-tunnel"
  fi
  if [[ "$label" == "com.user.orch-record-sync" ]]; then
    mkdir -p "$HOME/Library/Logs/orch-record-sync"
  fi
  target="$AGENTS_DIR/$label.plist"

  # Unload any existing version first (and drop a stale symlink from older installs).
  # bootout returns before launchd has released the label; bootstrapping in that
  # window fails with EIO, so wait until the label is gone.
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  wait_unloaded "$label"
  rm -f "$target"

  # Render template -> real plist with absolute paths for this machine through
  # the same renderer doctor uses to detect installed-definition drift.
  #   __INSTALL_ROOT__ -> the resolved checkout or distribution root,
  #   __BOTTEGA_BIN__ -> this checkout's command-line executable,
  #   __CONCERN__ -> the installed template owner's directory,
  #   __HOME__ -> this user's home,
  #   __MODEL_HOST__ -> the configured SSH alias, tunnel port placeholders,
  #   __SPARE_START_HOUR__/__SPARE_START_MINUTE__ -> the hour and minute parsed
  #     from the spare.start_time configuration value.
  bun --no-env-file "$INSTALL_ROOT/shared/launch-agent-render.ts" "$tmpl" "$target" \
      "__INSTALL_ROOT__" "$INSTALL_ROOT" "__BOTTEGA_BIN__" "$PRODUCT_BIN" \
      "__CONCERN__" "$CONCERN" "__HOME__" "$HOME" \
      "__STATE_HOME_ENV__" "$STATE_HOME_ENV" "__STATE_HOME__" "$STATE_HOME" \
      "__RECORD_SYNC_QUEUE__" "$RECORD_SYNC_QUEUE" \
      "__RECORD_SYNC_MARKER__" "$RECORD_SYNC_MARKER" \
      "__MODEL_HOST__" "$MODEL_HOST" "__TUNNEL_LOCAL_PORT__" "$TUNNEL_LOCAL_PORT" \
      "__TUNNEL_REMOTE_PORT__" "$TUNNEL_REMOTE_PORT" "__FLYCTL__" "$FLYCTL" \
      "__SPARE_START_HOUR__" "$SPARE_START_HOUR" \
      "__SPARE_START_MINUTE__" "$SPARE_START_MINUTE" \
      "__RECORD_TUNNEL_APP__" "$RECORD_TUNNEL_APP" \
      "__RECORD_TUNNEL_LOCAL_PORT__" "$RECORD_TUNNEL_LOCAL_PORT" \
      "__RECORD_TUNNEL_REMOTE_PORT__" "$RECORD_TUNNEL_REMOTE_PORT" \
      "__HUB_HOSTED_URL__" "${BOTTEGA_HOSTED_URL:-}"
  if ! bun --no-env-file "$INSTALL_ROOT/orchestrator/src/setup/environment-name-migration.ts" check-file "$target"; then
    echo "refusing installed plist with a legacy environment name: $target" >&2
    FAILED_LABELS+=("$label")
    continue
  fi

  # Load it. A label that still will not load is reported and the rest continue.
  if bootstrap_with_retry "$target"; then
    echo "installed: $label ($target)"
  else
    echo "FAILED to load: $label ($target); retry with: launchctl bootstrap gui/$UID_NUM $target" >&2
    FAILED_LABELS+=("$label")
  fi
done

echo
echo "Active agents:"
launchctl list | grep -E 'brew-auto-upgrade|docker-prune|projects-morning-refresh|local-model-tunnel|record-tunnel|orch-sweep|orch-monitor|orch-load-sample|orch-fix-defect|orch-canon-eval|orch-canon-audit|orch-canon-mirror|orch-record-sync|orch-board-watch|hub-note-maintenance|orch-spare' \
  || echo "  (none found)"

if ((${#FAILED_LABELS[@]})); then
  echo "not loaded: ${FAILED_LABELS[*]}" >&2
  exit 1
fi
