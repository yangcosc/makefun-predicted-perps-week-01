#!/usr/bin/env bash
# Start the Northstar Perps Momentum live bot (foreground; watchdog.sh
# launches it under nohup). Environment comes from the runtime env file
# kept outside the repo (mode 600, written by the coordinator):
#   CT_API_KEY, RACE_COMMIT8, optional STATE_DIR / POLL_INTERVAL_SEC / DRY_RUN
# Never commit keys. Race window ends 2027-01-02T23:48:00Z; the bot itself
# flattens 20min before and exits after, and this launcher refuses to start
# past the deadline so a stray restart cannot trade out of window.
set -euo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-perps-runtime}"
ENV_FILE="$RUNTIME_DIR/env"
DEADLINE_EPOCH="$(date -u -d '2027-01-02T23:48:00Z' +%s)"

if (( $(date +%s) >= DEADLINE_EPOCH )); then
  echo "run-bot: race window over (2027-01-02T23:48:00Z), not starting" >&2
  exit 0
fi
if [[ ! -f "$ENV_FILE" ]]; then
  echo "run-bot: missing env file $ENV_FILE (needs CT_API_KEY and RACE_COMMIT8)" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${CT_API_KEY:?run-bot: CT_API_KEY not set in $ENV_FILE}"
: "${RACE_COMMIT8:?run-bot: RACE_COMMIT8 not set in $ENV_FILE}"
export STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"

cd "$ENTRY_DIR"
exec node node/bot.mjs >>"$RUNTIME_DIR/logs/bot-stdout.log" 2>&1
