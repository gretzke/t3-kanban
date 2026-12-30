#!/bin/bash
# Builds and installs the board, or updates an existing installation. The data stays.
set -euo pipefail

LABEL="io.github.t3-kanban"
REPO="$(cd "$(dirname "$0")" && pwd -P)"
HOME_FOLDER="${KANBAN_HOME:-$HOME/.kanban}"
AGENTS_FOLDER="${KANBAN_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
PLIST="$AGENTS_FOLDER/$LABEL.plist"
SKIP_LAUNCHCTL="${KANBAN_SKIP_LAUNCHCTL:-}"
NODE_FLAG="--disable-warning=ExperimentalWarning"
SERVICE="gui/$(id -u)/$LABEL"
LOGINS=()
PROBLEMS=()
DATA_FOLDERS=(backups bin logs media previews run standing)
# What an update replaces. The new version waits next to it as .new, and the old one stays as .old until
# the new server answers.
REPLACED=("$HOME_FOLDER/app" "$HOME_FOLDER/runtime" "$HOME_FOLDER/bin/kanban" "$HOME_FOLDER/config.json" "$PLIST")
# Exists from the first replacement until the new server answered or the old version is back. So the next
# run knows whether an .old file is the last working version or a leftover.
UPDATE_MARKER="$HOME_FOLDER/update-running"
IS_REPLACING=""
HAS_OLD_VERSION=""
# Version of the database before the update. The marker keeps it for the run after an interrupted update.
DATABASE_VERSION=""

usage() {
  cat <<'TEXT'
Usage: ./install.sh [--allow-login LOGIN]...

Builds the board, installs it to ~/.kanban and starts it at each login. It asks no questions.
Run it again to update the installation. The data and the config stay.

  --allow-login LOGIN  Allow this Tailscale login to use the board from other devices
  --help               Show this help

Environment variables:
  KANBAN_HOME               Data folder. Default: ~/.kanban
  KANBAN_BIN_DIR            Folder for the kanban command. Default: a folder on the PATH
  KANBAN_LAUNCH_AGENTS_DIR  Default: ~/Library/LaunchAgents
  KANBAN_SKIP_LAUNCHCTL=1   Write the LaunchAgent, but do not load it
  KANBAN_STOP_WAIT          Seconds to wait until the running server stops. Default: 30
TEXT
}

stop_with() {
  echo "Error: $1" >&2
  exit 1
}

read_arguments() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --help) usage; exit 0 ;;
      --allow-login)
        [ $# -ge 2 ] && [ -n "$2" ] || stop_with "--allow-login needs a login"
        LOGINS+=("$2")
        shift 2
        ;;
      *) stop_with "Unknown option $1. Run ./install.sh --help." ;;
    esac
  done
}

missing() {
  PROBLEMS+=("$1")
}

# Finds all problems before the first change, so that one more run is enough.
check_requirements() {
  [ "$(uname)" = "Darwin" ] || missing "macOS: this script works only on a Mac."
  check_node
  if is_absolute KANBAN_HOME "$HOME_FOLDER"; then
    check_write_access "$HOME_FOLDER" "Set KANBAN_HOME to another folder."
    check_subfolders
  fi
  if is_absolute KANBAN_BIN_DIR "$BIN_FOLDER"; then
    check_write_access "$BIN_FOLDER" "Set KANBAN_BIN_DIR to another folder on your PATH."
    check_bin_link
  fi
  if is_absolute KANBAN_LAUNCH_AGENTS_DIR "$AGENTS_FOLDER"; then
    check_write_access "$AGENTS_FOLDER" "Make it your folder: sudo chown $(id -un) \"$AGENTS_FOLDER\""
  fi
  check_write_access "$REPO" "Clone the repository into a folder of your user."
  check_t3
  [ ${#PROBLEMS[@]} -gt 0 ] || return 0
  {
    echo "Error: The installation cannot start. Nothing was changed. Correct this and run the script again:"
    printf -- '- %s\n' "${PROBLEMS[@]}"
  } >&2
  exit 1
}

check_node() {
  local how="Install it from https://nodejs.org or with: brew install node"
  if ! command -v node >/dev/null; then
    missing "Node.js 22.18 or newer: node is not on the PATH. $how"
  elif ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null; then
    missing "Node.js 22.18 or newer: this is $(node --version 2>/dev/null || echo unknown). $how"
  fi
  command -v npm >/dev/null || missing "npm: it is not on the PATH. It comes with Node.js. $how"
}

# The script changes its folder, so a relative path would name two different folders.
is_absolute() {
  [[ "$2" != /* ]] || return 0
  missing "$1: set it to an absolute path. It is $2."
  return 1
}

check_subfolders() {
  local name
  [ -d "$HOME_FOLDER" ] || return 0
  for name in app runtime "${DATA_FOLDERS[@]}"; do
    check_write_access "$HOME_FOLDER/$name" "Move it to another place."
  done
}

# Looks at the folder, or at the nearest parent that exists. A broken link exists too.
check_write_access() {
  local folder="$1"
  while [ ! -e "$folder" ] && [ ! -L "$folder" ] && [ "$folder" != / ]; do
    folder="$(dirname "$folder")"
  done
  if [ ! -d "$folder" ]; then
    missing "Write access to $1: $folder is not a folder. $2"
  elif [ ! -w "$folder" ] || [ ! -x "$folder" ]; then
    missing "Write access to $1: you cannot write to $folder. $2"
  fi
}

# The board also starts without T3 Code, so this is only a warning.
check_t3() {
  local command=""
  if [ -f "$HOME_FOLDER/config.json" ] && command -v node >/dev/null; then
    command="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).t3Command ?? ""' "$HOME_FOLDER/config.json" 2>/dev/null || true)"
  fi
  command="${command:-~/.t3/bin/t3}"
  case "$command" in \~/*) command="$HOME/${command#\~/}" ;; esac
  [ -x "$command" ] ||
    echo "Warning: The t3 command is not in $command. Install T3 Code, or set \"t3Command\" in $HOME_FOLDER/config.json after the installation. Without it the board sends no messages." >&2
}

# Agents run without the interactive setup of the shell, so only the PATH of a login shell counts.
choose_bin_folder() {
  if [ -n "${KANBAN_BIN_DIR:-}" ]; then
    BIN_FOLDER="$KANBAN_BIN_DIR"
    return
  fi
  local login_path folder
  login_path="$(/bin/zsh -lc 'printf %s "$PATH"' 2>/dev/null || true)"
  for folder in "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
    if [ -d "$folder" ] && [ -w "$folder" ] && [[ ":$login_path:" == *":$folder:"* ]]; then
      BIN_FOLDER="$folder"
      return
    fi
  done
  BIN_FOLDER="$HOME/.local/bin"
  NEEDS_PATH=1
}

check_bin_link() {
  local link="$BIN_FOLDER/kanban"
  if [ -e "$link" ] || [ -L "$link" ]; then
    [ "$(readlink "$link" || true)" = "$HOME_FOLDER/bin/kanban" ] ||
      missing "The kanban command: $link exists and does not belong to this installation. Remove it, or set KANBAN_BIN_DIR."
  fi
}

find_tailscale() {
  TAILSCALE="$(command -v tailscale || true)"
  if [ -z "$TAILSCALE" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
    TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
  TAILSCALE_STATUS=""
  if [ -n "$TAILSCALE" ]; then
    TAILSCALE_STATUS="$("$TAILSCALE" status --json 2>/dev/null || true)"
  fi
}

create_folders() {
  mkdir -p "$HOME_FOLDER"
  chmod 700 "$HOME_FOLDER"
  local folder
  for folder in "${DATA_FOLDERS[@]}"; do
    mkdir -p "$HOME_FOLDER/$folder"
    chmod 700 "$HOME_FOLDER/$folder"
  done
  mkdir -p "$BIN_FOLDER" "$AGENTS_FOLDER"
}

finish_last_update() {
  if [ -e "$UPDATE_MARKER" ]; then
    DATABASE_VERSION="$(cat "$UPDATE_MARKER")"
    stop_or_exit
    put_back_old_files
  else
    remove_old_files
  fi
}

runs_kanban() {
  env -i "$1" -e 'require("node:sqlite")' >/dev/null 2>&1
}

# A version manager can delete the folder of its node, so the installation has its own copy.
stage_runtime() {
  local source candidate
  source="$(node -p 'process.execPath')"
  rm -rf "${HOME_FOLDER:?}/runtime.new"
  mkdir "$HOME_FOLDER/runtime.new"
  cp "$source" "$HOME_FOLDER/runtime.new/node"
  chmod 755 "$HOME_FOLDER/runtime.new/node"
  runs_kanban "$HOME_FOLDER/runtime.new/node" && return
  # The node of Homebrew needs its libraries, so a copy does not run.
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$source"; do
    if [ -x "$candidate" ] && runs_kanban "$candidate"; then
      printf '#!/bin/sh\nexec %s "$@"\n' "$(shell_quote "$candidate")" >"$HOME_FOLDER/runtime.new/node"
      return
    fi
  done
  stop_with "No Node.js binary runs outside of this shell."
}

stage_app() {
  rm -rf "${HOME_FOLDER:?}/app.new"
  mkdir "$HOME_FOLDER/app.new"
  cp -R "$REPO/dist" "$REPO/package.json" "$HOME_FOLDER/app.new/"
  if [ -d "$REPO/skills" ]; then
    cp -R "$REPO/skills" "$HOME_FOLDER/app.new/"
  fi
}

# Prints localPort, tailnetPort, publicUrl, whether logins are allowed, and the login of this Mac.
stage_config() {
  rm -f "${HOME_FOLDER:?}/config.json.new"
  TAILSCALE_STATUS="$TAILSCALE_STATUS" node "$NODE_FLAG" "$REPO/scripts/install-config.ts" \
    "$HOME_FOLDER/config.json" "$HOME_FOLDER/config.json.new" ${LOGINS[@]+"${LOGINS[@]}"}
}

check_config() {
  KANBAN_HOME="$HOME_FOLDER" "$HOME_FOLDER/runtime.new/node" "$NODE_FLAG" \
    "$HOME_FOLDER/app.new/dist/server.mjs" --check-config "$HOME_FOLDER/config.json.new" ||
    stop_with "Correct $HOME_FOLDER/config.json and run this script again. The installed version did not change."
}

stop_service() {
  [ -z "$SKIP_LAUNCHCTL" ] || return 0
  launchctl print "$SERVICE" >/dev/null 2>&1 || return 0
  launchctl bootout "$SERVICE" 2>/dev/null || true
  local deadline=$(($(date +%s) + ${KANBAN_STOP_WAIT:-30}))
  while launchctl print "$SERVICE" >/dev/null 2>&1; do
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 0.2
  done
}

stop_or_exit() {
  stop_service || stop_with "The running kanban server did not stop in time. The installed version did not change. The server can be off now. Run ./install.sh again to start it."
}

database_version() {
  [ -f "$HOME_FOLDER/kanban.db" ] || return 0
  node "$NODE_FLAG" -p 'new (require("node:sqlite").DatabaseSync)(process.argv[1]).prepare("PRAGMA user_version").get().user_version' \
    "$HOME_FOLDER/kanban.db" 2>/dev/null || true
}

replace_old_version() {
  DATABASE_VERSION="${DATABASE_VERSION:-$(database_version)}"
  echo "$DATABASE_VERSION" >"$UPDATE_MARKER"
  local path
  for path in "${REPLACED[@]}"; do
    if [ -e "$path" ]; then
      mv "$path" "$path.old"
    fi
    mv "$path.new" "$path"
  done
}

put_back_old_files() {
  local path
  for path in "${REPLACED[@]}"; do
    if [ -e "$path.old" ]; then
      rm -rf "${path:?}"
      mv "$path.old" "$path"
    fi
  done
  rm -f "${UPDATE_MARKER:?}"
}

remove_old_files() {
  local path
  for path in "${REPLACED[@]}"; do
    rm -rf "${path:?}.old"
  done
}

# Runs at the end of the script. After a failed update the old version starts again.
restore_old_version() {
  [ -n "$IS_REPLACING" ] || return 0
  set +e
  if ! stop_service; then
    echo "The update failed. The new server did not stop in time, so the old version could not be put back. Run ./install.sh again to repair the installation." >&2
    return
  fi
  put_back_old_files
  [ -n "$HAS_OLD_VERSION" ] || return 0
  if start_service; then
    echo "The update failed. The old version runs again." >&2
  else
    echo "The update failed, and the old version did not start." >&2
    explain_new_database
  fi
}

# The old version refuses a database that the new version changed.
explain_new_database() {
  local file backup="" database
  [ -n "$DATABASE_VERSION" ] && [ "$(database_version)" != "$DATABASE_VERSION" ] || return 0
  for file in "$HOME_FOLDER/backups/kanban-v$DATABASE_VERSION-"*.db; do
    [ ! -f "$file" ] || backup="$file"
  done
  [ -n "$backup" ] || return 0
  database="$(shell_quote "$HOME_FOLDER/kanban.db")"
  {
    echo "The new version changed the database, and the old version cannot read it. The newest backup is $backup."
    echo "Copy it over kanban.db. The old version then starts within 10 seconds:"
    echo "   rm -f $database-wal $database-shm && cp $(shell_quote "$backup") $database"
  } >&2
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

stage_command() {
  cat >"$HOME_FOLDER/bin/kanban.new" <<TEXT
#!/bin/sh
export KANBAN_HOME=$(shell_quote "$HOME_FOLDER")
exec "\$KANBAN_HOME/runtime/node" $NODE_FLAG "\$KANBAN_HOME/app/dist/cli.mjs" "\$@"
TEXT
  chmod 755 "$HOME_FOLDER/bin/kanban.new"
}

xml() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

stage_plist() {
  local home
  home="$(xml "$HOME_FOLDER")"
  cat >"$PLIST.new" <<TEXT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$home/runtime/node</string>
    <string>$NODE_FLAG</string>
    <string>$home/app/dist/server.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KANBAN_HOME</key>
    <string>$home</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$home/logs/launchd.log</string>
  <key>StandardErrorPath</key>
  <string>$home/logs/launchd.log</string>
</dict>
</plist>
TEXT
}

start_service() {
  [ -z "$SKIP_LAUNCHCTL" ] || return 0
  [ -e "$PLIST" ] || return 1
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || return 1
  local deadline=$(($(date +%s) + 15))
  until "$HOME_FOLDER/bin/kanban" projects >/dev/null 2>&1; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      tail -n 20 "$HOME_FOLDER/logs/launchd.log" >&2 || true
      echo "The kanban server did not start." >&2
      return 1
    fi
    sleep 0.5
  done
}

print_next_steps() {
  local step=1
  echo
  echo "Open on this Mac: http://127.0.0.1:$LOCAL_PORT"
  echo
  echo "To use the board on your other devices:"
  if [ "$HAS_LOGINS" = "no" ]; then
    echo "$step. Allow your Tailscale login:"
    echo "   ./install.sh --allow-login ${DETECTED_LOGIN:-you@example.com}"
    step=$((step + 1))
  fi
  echo "$step. Share the board in your tailnet:"
  echo "   ${TAILSCALE:-tailscale} serve --bg --https=8443 http://127.0.0.1:$TAILNET_PORT"
  step=$((step + 1))
  if [ -n "$PUBLIC_URL" ]; then
    echo "$step. Open $PUBLIC_URL on your phone."
  else
    echo "$step. Set \"publicUrl\" in $HOME_FOLDER/config.json to https://<name of this Mac>.<tailnet>.ts.net:8443, then run the restart command."
  fi
  echo
  echo "Config: $HOME_FOLDER/config.json"
  echo "After a change: launchctl kickstart -k $SERVICE"
  if [ -n "${NEEDS_PATH:-}" ]; then
    echo
    echo "Add this line to ~/.zprofile, so that agents find the kanban command:"
    echo "   export PATH=\"\$HOME/.local/bin:\$PATH\""
  fi
  if [ -f "$HOME_FOLDER/app/skills/kanban/SKILL.md" ]; then
    echo
    echo "Give the skills to your agents:"
    for skill in kanban orchestrator; do
      echo "   ln -s \"$HOME_FOLDER/app/skills/$skill\" ~/.claude/skills/$skill"
      echo "   ln -s \"$HOME_FOLDER/app/skills/$skill\" ~/.codex/skills/$skill"
    done
  fi
}

read_arguments "$@"
choose_bin_folder
check_requirements
find_tailscale

cd "$REPO"
npm ci
npm run build

create_folders
finish_last_update
stage_runtime
stage_app
stage_command
stage_plist
SETTINGS="$(stage_config)"
{
  read -r LOCAL_PORT
  read -r TAILNET_PORT
  read -r PUBLIC_URL
  read -r HAS_LOGINS
  read -r DETECTED_LOGIN
} <<<"$SETTINGS" || true
check_config

if [ -e "$HOME_FOLDER/app" ]; then
  HAS_OLD_VERSION=1
fi
stop_or_exit
trap restore_old_version EXIT
IS_REPLACING=1
replace_old_version
start_service
rm -f "${UPDATE_MARKER:?}"
IS_REPLACING=""
remove_old_files
ln -sfn "$HOME_FOLDER/bin/kanban" "$BIN_FOLDER/kanban"
print_next_steps
