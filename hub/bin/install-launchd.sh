#!/usr/bin/env bash
# Install or refresh hub's collector agent.
#
# The collector runs whether or not a dashboard is open. Before this, `hub
# serve` was the only thing collecting, so the data was fresh exactly as long
# as someone had the page up — and stale by however long it had been closed.
#
# Safe to run repeatedly: bootout then bootstrap is the documented way to
# replace a definition, and `|| true` covers the first install when there is
# nothing loaded to remove.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  if [[ -f "$SCRIPT_ROOT/bin/bottega" && -x "$SCRIPT_ROOT/bin/bottega" ]]; then
    exec "$SCRIPT_ROOT/bin/bottega" machine setup apply
  fi
  if PRODUCT_BIN="$(command -v bottega)"; then
    exec "$PRODUCT_BIN" machine setup apply
  fi
  echo "refusing to install macOS launchd agents on this host: missing bottega binary; run bottega machine setup apply" >&2
  exit 1
fi

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALL_ROOT="$(bun --no-env-file "$SCRIPT_ROOT/shared/install-root.ts" root "$SCRIPT_ROOT/hub")"
CONCERN="$INSTALL_ROOT/hub"
STATE_HOME_ENV="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" environment)"
STATE_HOME="$(bun --no-env-file "$INSTALL_ROOT/shared/state-directory.ts" root)"
BOTTEGA_HUB_PORT="$(bun --no-env-file "$INSTALL_ROOT/shared/machine-config.ts" get hub.port)"
AGENTS_DIR="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"

mkdir -p "$AGENTS_DIR" "$HOME/Library/Logs/hub"

# bootout is ASYNCHRONOUS. Bootstrapping straight after it races the old job's
# shutdown and fails with "Input/output error 5" — which, with set -e, aborted
# this script having already unloaded the collector and not yet reinstalled it.
# So: wait for the label to actually go, bounded, then bootstrap.
unload() {
  launchctl bootout "gui/$UID_NUM/$1" 2>/dev/null || true
  for _ in $(seq 1 40); do
    launchctl print "gui/$UID_NUM/$1" >/dev/null 2>&1 || return 0
    sleep 0.25
  done
  echo "  warning: $1 did not unload within 10s" >&2
}

failed=0
for tmpl in "$CONCERN"/launchd/*.plist.template; do
  LABEL="$(basename "$tmpl" .plist.template)"
  TARGET="$AGENTS_DIR/$LABEL.plist"
  unload "$LABEL"
  # Render the resolved checkout or distribution root and its hub assets through
  # the same renderer doctor uses to detect installed-definition drift.
  bun --no-env-file "$INSTALL_ROOT/shared/launch-agent-render.ts" "$tmpl" "$TARGET" \
      "__INSTALL_ROOT__" "$INSTALL_ROOT" \
      "__BOTTEGA_BIN__" "$INSTALL_ROOT/bin/bottega" \
      "__CONCERN__" "$CONCERN" "__HOME__" "$HOME" \
      "__STATE_HOME_ENV__" "$STATE_HOME_ENV" "__STATE_HOME__" "$STATE_HOME" \
      "__HUB_PORT__" "$BOTTEGA_HUB_PORT" \
      "__HUB_HOSTED_URL__" "${BOTTEGA_HOSTED_URL:-}"
  if ! bun --no-env-file "$INSTALL_ROOT/orchestrator/src/setup/environment-name-migration.ts" check-file "$TARGET"; then
    echo "refusing installed plist with a legacy environment name: $TARGET" >&2
    failed=1
    continue
  fi
  # One job failing must not leave the others uninstalled, which is exactly what
  # happened the first time this ran.
  if launchctl bootstrap "gui/$UID_NUM" "$TARGET" 2>/dev/null; then
    echo "installed $LABEL"
  else
    echo "FAILED to bootstrap $LABEL" >&2
    failed=1
  fi
done

# The obsolete report job has been failing with EX_CONFIG on every run
# since the move, pointing at a directory that holds nothing but a logs folder,
# and hub now does its work.
if launchctl print "gui/$UID_NUM/com.user.work-report" >/dev/null 2>&1; then
  unload com.user.work-report
  rm -f "$AGENTS_DIR/com.user.work-report.plist"
  echo "removed com.user.work-report (superseded; it had been failing EX_CONFIG)"
fi

echo "  logs: $HOME/Library/Logs/hub/"
for LABEL in com.user.hub-collect com.user.hub-serve; do
  launchctl print "gui/$UID_NUM/$LABEL" 2>/dev/null \
    | grep -E "^\sstate = " | sed "s#^#  $LABEL #" || echo "  $LABEL NOT LOADED"
done
exit $failed
