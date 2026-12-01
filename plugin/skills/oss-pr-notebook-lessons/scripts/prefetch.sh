#!/bin/bash
# Keeps dumps for queued repositories a few repositories ahead of the batches, and exits only when
# every queued repository has a dump or is recorded as failed. A one-shot prefetch stalls once its
# first group is consumed, so this loops; start it in the background once per run.
# usage: prefetch.sh --run-dir <dir> [--ahead 12] [--filter '<qualifiers>'] [--prs 200]
set -u
RUN=""; AHEAD=12; FILTER='is:pr is:closed comments:>2 sort:updated-desc'; PRS=200
while [ $# -gt 0 ]; do
  case "$1" in
    --run-dir) RUN="$2"; shift 2 ;;
    --ahead) AHEAD="$2"; shift 2 ;;
    --filter) FILTER="$2"; shift 2 ;;
    --prs) PRS="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$RUN" ] || { echo "--run-dir is required" >&2; exit 2; }
RUN="${RUN/#\~/$HOME}"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$RUN/dumps"; touch "$RUN/prefetch-failed.txt"

# Prints "<ready-unprocessed-count>" on the first line, then the queued repos still missing a dump.
state() {
  python3 - "$RUN" <<'PY'
import json, os, glob, sys
run = sys.argv[1]
prog = json.load(open(os.path.join(run, 'progress.json')))
have = set(); 
for f in glob.glob(os.path.join(run, 'dumps', '*.meta.json')):
    m = json.load(open(f)); have.add(m['repo'].lower()); have.add((m.get('requested') or m['repo']).lower())
failed = {l.split('\t')[0].lower() for l in open(os.path.join(run, 'prefetch-failed.txt')) if l.strip()}
done = {k.lower() for k in prog.get('processed', {})}
queue = prog.get('queue', [])
ready = sum(1 for r in queue if r.lower() in have and r.lower() not in done)
print(ready)
for r in queue:
    if r.lower() not in have and r.lower() not in failed and r.lower() not in done:
        print(r)
PY
}

while true; do
  out="$(state)" || { echo "cannot read $RUN/progress.json yet; retrying" >&2; sleep 15; continue; }
  ready="$(echo "$out" | head -1)"
  missing="$(echo "$out" | tail -n +2)"
  [ -n "$missing" ] || break
  want=$((AHEAD - ready))
  if [ "$want" -le 0 ]; then sleep 30; continue; fi
  echo "$missing" | head -"$want" | xargs -P 3 -I{} sh -c \
    'python3 "$0/fetch_prs.py" "$1" "$2" --out "$3/dumps" --filter "$4" >> "$3/prefetch.log" 2>&1 || printf "%s\tfetch_prs failed\n" "$1" >> "$3/prefetch-failed.txt"' "$HERE" {} "$PRS" "$RUN" "$FILTER"
done
echo "prefetch finished"
