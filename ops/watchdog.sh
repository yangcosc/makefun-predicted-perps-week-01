#!/usr/bin/env bash
# Watchdog loop for the perps bot (systemd user bus is unavailable here, so
# this runs under nohup): every 10 minutes check the bot process is alive
# and its patrol log is fresh; restart via run-bot.sh if not. Exits on its
# own after the race deadline 2027-01-02T23:48:00Z.
#
#   nohup ops/watchdog.sh >> ~/workspace/makefun/predicted-perps-runtime/logs/watchdog.log 2>&1 &
#   ops/watchdog.sh --once    # single check (cron-style use)
set -uo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-perps-runtime}"
STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
PID_FILE="$STATE_DIR/bot.pid"
LOG_FILE="$STATE_DIR/bot.log"
STALE_SEC="${WATCHDOG_STALE_SEC:-900}"   # bot patrols every 300s; 15min = wedged
INTERVAL_SEC="${WATCHDOG_INTERVAL_SEC:-600}"
DEADLINE_EPOCH="$(date -u -d '2027-01-02T23:48:00Z' +%s)"

check_once() {
  local alive=0 fresh=0 pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
  fi
  if [[ -f "$LOG_FILE" ]]; then
    local now mtime
    now="$(date +%s)"; mtime="$(stat -c %Y "$LOG_FILE" 2>/dev/null || echo 0)"
    if (( now - mtime < STALE_SEC )); then fresh=1; fi
  fi
  if (( alive == 1 && fresh == 1 )); then
    echo "[$(date -u +%FT%TZ)] watchdog: bot healthy (pid ${pid:-?}, log fresh)"
    return 0
  fi
  echo "[$(date -u +%FT%TZ)] watchdog: bot unhealthy (alive=$alive fresh=$fresh); restarting" >&2
  if (( alive == 1 )); then
    kill "$pid" 2>/dev/null || true
    sleep 2
    kill -9 "$pid" 2>/dev/null || true
  fi
  mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"
  nohup "$ENTRY_DIR/ops/run-bot.sh" >/dev/null 2>&1 &
  echo "[$(date -u +%FT%TZ)] watchdog: restarted via run-bot.sh (launcher pid $!)"
}

if [[ "${1:-}" == "--once" ]]; then
  if (( $(date +%s) >= DEADLINE_EPOCH )); then
    echo "watchdog: race window over, not restarting"
    exit 0
  fi
  check_once
  exit 0
fi

echo "[$(date -u +%FT%TZ)] watchdog loop starting (interval ${INTERVAL_SEC}s, deadline 2027-01-02T23:48:00Z)"
while (( $(date +%s) < DEADLINE_EPOCH )); do
  check_once
  # Sleep in short slices so the loop still exits promptly at the deadline.
  slept=0
  while (( slept < INTERVAL_SEC )) && (( $(date +%s) < DEADLINE_EPOCH )); do
    sleep 30
    slept=$((slept + 30))
  done
done
echo "[$(date -u +%FT%TZ)] watchdog: race window over, exiting (bot stops itself at the deadline)"
