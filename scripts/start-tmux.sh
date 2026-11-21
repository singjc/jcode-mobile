#!/usr/bin/env bash
# Start/keep local JCode bridge and JCode Mobile sessions; safe to re-run.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JCODE_CMD="${JCODE_BIN:-$(command -v jcode 2>/dev/null)}"
if ! command -v tmux >/dev/null 2>&1; then
  echo 'BLOCKED: tmux is not installed'
elif [ -z "$JCODE_CMD" ] || [ ! -x "$JCODE_CMD" ]; then
  echo 'BLOCKED: jcode executable not found. Add it to PATH or set JCODE_BIN to its absolute path.'
elif [ ! -d "$ROOT/node_modules/@1jehuang/jcode-sdk" ]; then
  echo "BLOCKED: dependencies missing. Run npm install in $ROOT"
else
  if tmux has-session -t jcode-mobile-bridge 2>/dev/null; then
    echo 'JCODE_BRIDGE=ALREADY_RUNNING_IN_TMUX'
  else
    tmux new-session -d -s jcode-mobile-bridge "\"$JCODE_CMD\" api-bridge"
    echo 'JCODE_BRIDGE=START_ATTEMPTED'
  fi
  if tmux has-session -t jcode-mobile-app 2>/dev/null; then
    echo 'JCODE_MOBILE=ALREADY_RUNNING_IN_TMUX'
  else
    tmux new-session -d -s jcode-mobile-app "cd \"$ROOT\" && npm start"
    echo 'JCODE_MOBILE=START_ATTEMPTED'
  fi
  echo '===== Check sessions ====='
  tmux list-sessions 2>/dev/null | grep '^jcode-mobile-' || true
  echo '===== Open locally ====='
  echo 'http://127.0.0.1:4173'
  echo '===== Tailnet HTTPS ====='
  echo 'tailscale serve --bg 4173'
  echo 'tailscale serve status'
  echo '===== Access password ====='
  echo 'cat "$HOME/.config/jcode-mobile/password"'
fi
