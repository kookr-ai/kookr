#!/bin/bash
# Keeps dumps for queued repositories a few repositories ahead of the batches, and exits only when
# every queued repository has a dump or is recorded as failed. A one-shot prefetch stalls once its
# first group is consumed, so this loops; start it in the background once per run.
#
# GitHub's GraphQL budget is 5,000 points per hour, shared by every `gh` process of the account, and one
# dump of 200 PRs costs about 45-190 points. Before each repository this script reads the remaining
# budget and, when it is under --rate-floor, sleeps until the reset instead of failing. A repository whose
# fetch stopped on a rate limit (exit status 75) is not recorded as failed and is retried on the next pass;
# only a permanent failure (repository not found, no qualifying PRs) goes to prefetch-failed.txt.
# usage: prefetch.sh --run-dir <dir> [--ahead 12] [--filter '<qualifiers>'] [--prs 200] [--rate-floor 300]
set -u
RUN=""; AHEAD=12; FLOOR=300; FILTER='is:pr is:closed comments:>2 sort:updated-desc'; PRS=200
while [ $# -gt 0 ]; do
  case "$1" in
    --run-dir) RUN="$2"; shift 2 ;;
    --ahead) AHEAD="$2"; shift 2 ;;
    --filter) FILTER="$2"; shift 2 ;;
    --prs) PRS="$2"; shift 2 ;;
    --rate-floor) FLOOR="$2"; shift 2 ;;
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

# Sleeps until the GraphQL budget is back above the floor. Uses only epoch seconds (`date +%s`), which
# works on both GNU and BSD date. If the budget cannot be read, it returns and lets the fetch decide.
wait_for_budget() {
  local info remaining reset now secs
  while true; do
    info="$(gh api rate_limit --jq '.resources.graphql | "\(.remaining) \(.reset)"' 2>/dev/null)" || return 0
    remaining="${info%% *}"; reset="${info##* }"
    case "$remaining$reset" in ''|*[!0-9]*) return 0 ;; esac
    [ "$remaining" -ge "$FLOOR" ] && return 0
    now="$(date +%s)"
    secs=$((reset - now + 5))
    [ "$secs" -lt 5 ] && secs=5
    echo "graphql budget $remaining is under the floor $FLOOR; sleeping ${secs}s until the reset" >&2
    sleep "$secs"
  done
}

# Fetches one repository. Exit status 75 means rate limited: leave it for a later pass.
fetch_one() {
  python3 "$HERE/fetch_prs.py" "$1" "$PRS" --out "$RUN/dumps" --filter "$FILTER" >> "$RUN/prefetch.log" 2>&1
  local rc=$?
  if [ "$rc" -eq 75 ]; then
    echo "$1: rate limited, will retry on a later pass" >> "$RUN/prefetch.log"
    touch "$RUN/.rate-limited"
  elif [ "$rc" -ne 0 ]; then
    printf "%s\tfetch_prs failed (exit %s)\n" "$1" "$rc" >> "$RUN/prefetch-failed.txt"
  fi
  return 0
}

while true; do
  out="$(state)" || { echo "cannot read $RUN/progress.json yet; retrying" >&2; sleep 15; continue; }
  ready="$(echo "$out" | head -1)"
  missing="$(echo "$out" | tail -n +2)"
  [ -n "$missing" ] || break
  want=$((AHEAD - ready))
  if [ "$want" -le 0 ]; then sleep 30; continue; fi
  running=0
  for repo in $(echo "$missing" | head -n "$want"); do
    wait_for_budget
    fetch_one "$repo" &
    running=$((running + 1))
    if [ "$running" -ge 3 ]; then wait; running=0; fi
  done
  wait
  # A pass that left repositories undumped (rate limited) must not spin: the budget check above sleeps
  # when the budget is low, and this pause covers a limit that the GraphQL reading did not predict.
  if [ -f "$RUN/.rate-limited" ]; then rm -f "$RUN/.rate-limited"; sleep 20; fi
done
echo "prefetch finished"
