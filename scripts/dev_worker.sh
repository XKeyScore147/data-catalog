#!/usr/bin/env bash
# DEVELOPMENT ONLY: run a worker without systemd.  scripts/dev_worker.sh start|stop|kill|restart|status [id]
# 'stop' = SIGTERM (graceful: requeue at next chunk) · 'kill' = SIGKILL (simulated crash)
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ID="${2:-dev-worker-1}"; PIDF="/tmp/data-catalog-$ID.pid"; LOG="${LOG:-/data/logs/$ID.log}"
mkdir -p "$(dirname "$LOG")"
running() { [[ -f "$PIDF" ]] && kill -0 "$(cat "$PIDF")" 2>/dev/null && [[ "$(ps -o stat= -p "$(cat "$PIDF")" 2>/dev/null)" != Z* ]]; }
case "${1:-status}" in
  start) running && { echo "already running"; exit 0; }
         cd "$APP_DIR/worker"
         nohup env PYTHONPATH="$APP_DIR/worker" ${PYTHON_BIN:-python3} -m catalog_worker.main --id "$ID" >>"$LOG" 2>&1 &
         echo $! > "$PIDF"; echo "started $ID pid $(cat "$PIDF") log $LOG" ;;
  stop) running && kill -TERM "$(cat "$PIDF")" && for _ in $(seq 1 60); do running || break; sleep 0.5; done; echo stopped ;;
  kill) running && kill -KILL "$(cat "$PIDF")" && for _ in $(seq 1 50); do running || break; sleep 0.1; done; echo killed ;;
  restart) "$0" stop "$ID"; "$0" start "$ID" ;;
  status) running && echo "running pid $(cat "$PIDF")" || echo "not running" ;;
esac
