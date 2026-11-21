#!/usr/bin/env bash
for session in jcode-mobile-bridge jcode-mobile-app; do
  if tmux has-session -t "$session" 2>/dev/null; then
    echo "$session=RUNNING"
    tmux capture-pane -p -t "$session" -S -15 | tail -n 15
  else
    echo "$session=NOT_RUNNING"
  fi
done
if command -v tailscale >/dev/null 2>&1; then
  tailscale serve status
fi
