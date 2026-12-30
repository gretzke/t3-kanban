#!/bin/bash
# Removes the installed board. The config, the database, the media, the backups and the logs stay.
set -euo pipefail

LABEL="io.github.t3-kanban"
HOME_FOLDER="${KANBAN_HOME:-$HOME/.kanban}"
AGENTS_FOLDER="${KANBAN_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
SERVICE="gui/$(id -u)/$LABEL"

for folder in "$HOME_FOLDER" "$AGENTS_FOLDER" "${KANBAN_BIN_DIR:-/}"; do
  if [[ "$folder" != /* ]]; then
    echo "Error: KANBAN_HOME, KANBAN_BIN_DIR and KANBAN_LAUNCH_AGENTS_DIR must be absolute paths. Nothing was removed. This one is relative: $folder" >&2
    exit 1
  fi
done

if [ -z "${KANBAN_SKIP_LAUNCHCTL:-}" ] && launchctl print "$SERVICE" >/dev/null 2>&1; then
  launchctl bootout "$SERVICE" 2>/dev/null || true
  deadline=$(($(date +%s) + ${KANBAN_STOP_WAIT:-30}))
  while launchctl print "$SERVICE" >/dev/null 2>&1; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "Error: The kanban server did not stop in time. Nothing was removed. The server can be off now. Run ./install.sh again to start it." >&2
      exit 1
    fi
    sleep 0.2
  done
fi
rm -f "${AGENTS_FOLDER:?}/${LABEL:?}.plist"

for folder in "${KANBAN_BIN_DIR:-$HOME/.local/bin}" "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
  if [ "$(readlink "$folder/kanban" || true)" = "$HOME_FOLDER/bin/kanban" ]; then
    rm -f "${folder:?}/kanban"
  fi
done

rm -rf "${HOME_FOLDER:?}/app" "${HOME_FOLDER:?}/bin" "${HOME_FOLDER:?}/runtime" "${HOME_FOLDER:?}/run" \
  "${HOME_FOLDER:?}/standing"

echo "Removed the board. Your data is still in $HOME_FOLDER"
