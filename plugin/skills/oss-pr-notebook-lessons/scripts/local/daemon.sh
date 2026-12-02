#!/usr/bin/env bash
# Background queue loop for the local-lesson pipeline. Start and stop strictly by PID file (never pkill by name).
#   BASE_URL=http://127.0.0.1:18000/v1 MODEL=inkling-2-mini [DEADLINE=+8h] daemon.sh start [-- extra run_repo.py args]
#   daemon.sh stop | status
# State (queue.txt, STOP, staged-registry.json, daemon.pid, daemon.log, dumps/, cache/) lives in $LOCAL_LESSONS_STATE,
# default ~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local. Lessons go to $LOCAL_LESSONS_DIR, default ~/.kookr/local-lessons.
# The loop also stops by itself when <state>/STOP exists, at DEADLINE, or when the queue is empty.
# It needs a model server that is already running: this script never starts one.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="${LOCAL_LESSONS_STATE:-$HOME/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local}"
export LOCAL_LESSONS_STATE="$STATE"
PIDFILE="$STATE/daemon.pid"
LOG="$STATE/daemon.log"
alive() { [ -f "$PIDFILE" ] && pid="$(cat "$PIDFILE")" && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -q queue_loop.py; }
case "${1:-status}" in
  start)
    if alive; then echo "already running (pid $(cat "$PIDFILE"))"; exit 0; fi
    : "${BASE_URL:?set BASE_URL (OpenAI-compatible /v1 endpoint of the local model)}"; : "${MODEL:?set MODEL}"
    [ -s "$STATE/queue.txt" ] || { echo "no queue: write $STATE/queue.txt first (build_queue.py)"; exit 2; }
    shift; [ "${1:-}" = "--" ] && shift
    mkdir -p "$STATE"; rm -f "$STATE/STOP"
    args=(--base-url "$BASE_URL" --model "$MODEL")
    [ -n "${DEADLINE:-}" ] && args+=(--deadline "$DEADLINE")
    # "--" keeps argparse from reading run_repo.py options as options of queue_loop.py
    [ "$#" -gt 0 ] && args+=(-- "$@")
    DETACH=""; command -v setsid >/dev/null 2>&1 && DETACH=setsid   # setsid is absent on macOS
    nohup $DETACH python3 "$HERE/queue_loop.py" "${args[@]}" >> "$LOG" 2>&1 &
    echo $! > "$PIDFILE"; sleep 1
    if alive; then echo "started pid $(cat "$PIDFILE"), log $LOG"; else echo "failed to start, see $LOG"; rm -f "$PIDFILE"; exit 1; fi ;;
  stop)
    if ! alive; then echo "not running"; rm -f "$PIDFILE"; exit 0; fi
    pid="$(cat "$PIDFILE")"; kill -TERM "$pid"
    for _ in $(seq 1 90); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    if kill -0 "$pid" 2>/dev/null; then echo "still running after 90 s (pid $pid); try again or kill -KILL $pid"; exit 1; fi
    rm -f "$PIDFILE"; echo "stopped" ;;
  status)
    if alive; then echo "running (pid $(cat "$PIDFILE"))"; else echo "not running"; fi
    python3 - "$STATE" <<'PY'
import json, sys, pathlib
h = pathlib.Path(sys.argv[1])
try:
    d = json.loads((h / "staged-registry.json").read_text()); print(f"staged repos: {len(d['staged'])}, failed/skipped: {len(d['failed'])}")
except Exception:
    print("staged registry: empty")
try:
    q = [l for l in (h / "queue.txt").read_text().split() if l]; print(f"queue: {len(q)} repos")
except OSError:
    print("queue: none")
PY
    tail -n 5 "$LOG" 2>/dev/null || true ;;
  *) echo "usage: daemon.sh start|stop|status"; exit 2 ;;
esac
