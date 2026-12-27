---
name: Architecture Health Check
description: Comprehensive multi-agent audit of codebase structural health — smells, dependencies, interfaces, and drift/reductive health across one or more source roots
parameters:
  - name: srcRoot
    description: Single source root directory (legacy override; leave blank to auto-detect existing directories among src, lib, app, sim, viewer, tools, packages). Overridden by srcRoots when set.
    required: false
    default: ""
  - name: srcRoots
    description: Comma-separated source roots to scan (e.g., src,sim,viewer,tools). Precedence is non-empty srcRoots > non-empty srcRoot > auto-detect.
    required: false
    default: ""
  - name: excludeGlobs
    description: Comma-separated directory names or glob patterns to exclude from scanning and change counts
    required: false
    default: "node_modules,dist,build,__pycache__,.venv,.git,vendor"
  - name: layeringRules
    description: How layers in this codebase are expected to depend on each other (free text; e.g., "core → adapters → server → frontend, with no upward imports")
    required: false
    default: ""
    type: textarea
  - name: reportPath
    description: Where to write the unified findings report. Leave blank to write a dated snapshot under $KOOKR_DIR/playbook-state/architecture-health-check/<repo-slug>/runs/<YYYYMMDD-HHMM>.md (keeping the last 10 runs).
    required: false
    default: ""
  - name: issueLabel
    description: GitHub label to apply to created structural/architecture issues (will be created if missing). Corrective bug findings (`changeShape: corrective`) use `bug` instead so labels match issue type.
    required: false
    default: architecture
  - name: issueAssignee
    description: GitHub username to assign new issues to (leave blank to skip assignment)
    required: false
    default: ""
  - name: maxIssues
    description: Maximum number of GitHub issues to create from the top findings. This is a cap, not a target — creating fewer is fine (and expected) when fewer findings clear the quality bar. Choose "Report only" to skip issue creation entirely.
    required: false
    default: "5"
    type: select
    options:
      - label: "Report only — don't create issues"
        value: "0"
      - label: "Up to 3 (focused)"
        value: "3"
      - label: "Up to 5 (recommended)"
        value: "5"
      - label: "Up to 8 (thorough)"
        value: "8"
  - name: maxRefactorPerWindow
    description: Value-density governor (#1846) — max refactor-class / cosmetic-consolidation issues this run may file in the current 24h window. Sub-threshold "share tinyHelper" findings are declined and logged instead.
    required: false
    default: "4"
  - name: minDriftScoreDelta
    description: Value-density governor (#1846) — minimum drift-score improvement a cosmetic consolidation must claim to clear the bar (when a numeric delta is available). Findings without a score that match cosmetic title patterns are declined.
    required: false
    default: "1.0"
  - name: force
    description: Bypass Phase 0 unchanged-code and WIP-cap short-circuits and force a full audit
    required: false
    default: "false"
    type: select
    options:
      - label: "Respect short-circuit and WIP cap (recommended)"
        value: "false"
      - label: "Force full audit"
        value: "true"
  - name: wipCap
    description: Skip auditing and stop the chain when at least this many open AHC-marked issues exist
    required: false
    default: "5"
  - name: minChangedFiles
    description: Minimum changed non-test files under resolved roots since lastAuditedCommit before running a new audit
    required: false
    default: "3"
  - name: minChangedLines
    description: Minimum added+deleted non-test lines under resolved roots since lastAuditedCommit before running a new audit
    required: false
    default: "100"
  - name: maxNoChangeStreak
    description: Consecutive unchanged-code short-circuits before calling guarded kookr chain stop (must stay <= 3 = CHAIN_RUNAWAY_STREAK)
    required: false
    default: "2"
checklist:
  - Resolved and validated source roots, report path, and Phase 0 short-circuit guards
  - Ran architecture smell scan on all resolved source roots (Phase 1A)
  - Ran dependency graph analysis for layering violations and cross-root cycles (Phase 1B)
  - Ran module interface audit for leaky/wide/mixed-level exports (Phase 1C)
  - Ran architecture drift & reductive health check (Phase 1D)
  - Produced unified findings report with cross-agent correlations and same-run batching
  - Prioritized findings by impact and effort
  - Classified large dependency-bearing structural findings for RFC-first routing
  - Created GitHub issues for the top findings, capped at the selected maximum (or skipped when set to Report only), and updated state.json only on clean completion
---

## Objective

Run a comprehensive architecture health check on the codebase. This is a multi-perspective structural audit that combines four analysis passes across all resolved source roots into one prioritized action plan, guarded by minimal persistent state and chain-safe short-circuits.

## Context

- **Source roots**: `srcRoots={{srcRoots}}`, legacy `srcRoot={{srcRoot}}` (empty = auto-detect existing directories among `src`, `lib`, `app`, `sim`, `viewer`, `tools`, `packages`), `excludeGlobs={{excludeGlobs}}`. Precedence: non-empty `srcRoots` > non-empty `srcRoot` > auto-detect.
- **Layering expectations** (if specified): `{{layeringRules}}` — if this is empty, derive layers from the directory structure across the resolved roots and document the inferred rules at the top of the report.
- **Report destination**: `{{reportPath}}` (empty = dated snapshot `$KOOKR_DIR/playbook-state/architecture-health-check/$REPO_SLUG/runs/<YYYYMMDD-HHMM>.md`, keeping the last 10 runs).
- **Short-circuit controls**: `force={{force}}`, `wipCap={{wipCap}}`, `minChangedFiles={{minChangedFiles}}`, `minChangedLines={{minChangedLines}}`, `maxNoChangeStreak={{maxNoChangeStreak}}` (must stay `<= 3` = `CHAIN_RUNAWAY_STREAK`).
- **Available subagents (kookr-toolkit)**: `architecture-smell-scanner`, `dependency-graph-analyzer`, `module-interface-auditor`, `architecture-drift-detector`. Invoke them in parallel where the work is independent.

## Phase 0 — Resolve Roots, Report Path, State & Short-Circuit Guards

Before running Phase 1, resolve repository identity, state path, report path, safe multi-root list, and evaluate short-circuit guards (unless `force` is `"true"`). Use portable POSIX / bash-3.2 / `python3` helpers (no `readlink -f`, `mapfile`, `${var,,}`, or GNU `sed -i`).

```bash
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)
if [ -n "$REPO" ]; then
  REPO_SLUG=$(printf '%s' "$REPO" | tr '/.' '-')
else
  REPO_SLUG=$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" | tr '/.' '-')
fi
# Match resolveKookrDataDir(env): trim whitespace, parse decimal port in 1..65535,
# use ~/.kookr on default (4800)/unset/invalid port, ~/.kookr-<port> otherwise.
KOOKR_DIR="$HOME/.kookr"
KOOKR_PORT_TRIMMED=$(printf '%s' "${KOOKR_PORT:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
case "$KOOKR_PORT_TRIMMED" in
  ''|*[!0-9]*) ;;
  *)
    KOOKR_PORT_NUM=$((10#$KOOKR_PORT_TRIMMED))
    if [ "$KOOKR_PORT_NUM" -ge 1 ] && [ "$KOOKR_PORT_NUM" -le 65535 ] && [ "$KOOKR_PORT_NUM" -ne 4800 ]; then
      KOOKR_DIR="$HOME/.kookr-${KOOKR_PORT_NUM}"
    fi
    ;;
esac

STATE_DIR="$KOOKR_DIR/playbook-state/architecture-health-check/$REPO_SLUG"
STATE_FILE="$STATE_DIR/state.json"
RUNS_DIR="$STATE_DIR/runs"
REPORT_PATH_PARAM='{{reportPath}}'
if [ -z "$REPORT_PATH_PARAM" ]; then
  mkdir -p "$RUNS_DIR"
  REPORT_PATH="$RUNS_DIR/$(date -u +%Y%m%d-%H%M).md"
  REPORT_PATH_IS_DATED=1
else
  REPORT_PATH="$REPORT_PATH_PARAM"
  REPORT_PATH_IS_DATED=0
fi

FORCE='{{force}}'
WIP_CAP='{{wipCap}}'
MIN_CHANGED_FILES='{{minChangedFiles}}'
MIN_CHANGED_LINES='{{minChangedLines}}'
MAX_NO_CHANGE_STREAK='{{maxNoChangeStreak}}'
case "$WIP_CAP" in ''|*[!0-9]*) WIP_CAP=5 ;; esac
case "$MIN_CHANGED_FILES" in ''|*[!0-9]*) MIN_CHANGED_FILES=3 ;; esac
case "$MIN_CHANGED_LINES" in ''|*[!0-9]*) MIN_CHANGED_LINES=100 ;; esac
case "$MAX_NO_CHANGE_STREAK" in ''|*[!0-9]*) MAX_NO_CHANGE_STREAK=2 ;; esac
if [ "$MAX_NO_CHANGE_STREAK" -gt 3 ]; then
  echo "architecture-health-check: clamping maxNoChangeStreak=$MAX_NO_CHANGE_STREAK to 3 (CHAIN_RUNAWAY_STREAK)"
  MAX_NO_CHANGE_STREAK=3
fi

# Resolve repo-relative roots via realpath containment (reject .. and symlink escapes),
# deduplicate/sort canonically, and count non-excluded source files.
ROOTS_JSON=$(python3 - "$(git rev-parse --show-toplevel)" '{{srcRoots}}' '{{srcRoot}}' '{{excludeGlobs}}' <<'PY'
import fnmatch, json, os, sys
from pathlib import Path

repo_root = os.path.realpath(sys.argv[1])
raw_roots_multi, raw_root_single, raw_excludes = sys.argv[2], sys.argv[3], sys.argv[4]
excludes = [p.strip() for p in raw_excludes.split(',') if p.strip()]
auto_candidates = ['src', 'lib', 'app', 'sim', 'viewer', 'tools', 'packages']

def split_csv(val):
    out = []
    for p in val.split(','):
        raw = p.strip()
        if not raw:
            continue
        out.append(raw.rstrip('/') or '/')
    return out

if split_csv(raw_roots_multi):
    candidates = split_csv(raw_roots_multi)
elif split_csv(raw_root_single):
    candidates = split_csv(raw_root_single)
else:
    candidates = [d for d in auto_candidates if os.path.isdir(os.path.join(repo_root, d))]

resolved = []
rejected = []
for cand in candidates:
    if os.path.isabs(cand) or '..' in Path(cand).parts:
        rejected.append((cand, 'absolute or .. segment'))
        continue
    full = os.path.join(repo_root, cand)
    if not os.path.isdir(full):
        rejected.append((cand, 'not a directory'))
        continue
    real = os.path.realpath(full)
    try:
        common = os.path.commonpath([repo_root, real])
    except ValueError:
        common = ''
    if common != repo_root:
        rejected.append((cand, 'escapes repository root via symlink'))
        continue
    rel = os.path.relpath(real, repo_root)
    resolved.append('.' if rel == '.' else rel.replace(os.sep, '/'))

resolved = sorted(set(resolved))

def is_excluded(rel_path):
    parts = rel_path.split('/')
    for pat in excludes:
        norm = pat.strip().rstrip('/')
        if not norm:
            continue
        if any(fnmatch.fnmatch(part, norm) for part in parts):
            return True
        if fnmatch.fnmatch(rel_path, norm) or fnmatch.fnmatch(rel_path, norm + '/*'):
            return True
    return False

file_counts = {}
for root in resolved:
    count = 0
    base = os.path.join(repo_root, root)
    for dirpath, dirnames, filenames in os.walk(base):
        rel_dir = os.path.relpath(dirpath, repo_root).replace(os.sep, '/')
        dirnames[:] = [
            d for d in dirnames
            if not is_excluded(d if rel_dir == '.' else f'{rel_dir}/{d}')
        ]
        for fn in filenames:
            rel_file = fn if rel_dir == '.' else f'{rel_dir}/{fn}'
            if not is_excluded(rel_file):
                count += 1
    file_counts[root] = count

print(json.dumps({
    'roots': resolved,
    'rejected': rejected,
    'fileCounts': file_counts,
    'totalFiles': sum(file_counts.values()),
}))
PY
)
echo "resolved-roots: $ROOTS_JSON"
mkdir -p "$STATE_DIR"
ROOTS_TMP="$STATE_DIR/.current-roots.$$.tmp"
printf '%s\n' "$ROOTS_JSON" > "$ROOTS_TMP" && mv "$ROOTS_TMP" "$STATE_DIR/.current-roots.json"
TOTAL_FILES=$(printf '%s' "$ROOTS_JSON" | jq -r '.totalFiles // 0')
case "$TOTAL_FILES" in ''|*[!0-9]*) TOTAL_FILES=0 ;; esac
RESOLVED_ROOTS=$(printf '%s' "$ROOTS_JSON" | jq -r '.roots[]?')
ROOTS=()
while IFS= read -r _r; do
  [ -n "$_r" ] && ROOTS+=("$_r")
done <<EOF
$RESOLVED_ROOTS
EOF

if [ "${#ROOTS[@]}" -eq 0 ] || [ "$TOTAL_FILES" -eq 0 ]; then
  mkdir -p "$(dirname "$REPORT_PATH")"
  printf '# Architecture Health Check — Skipped (No Scannable Sources)\n\nResolved roots: `%s`\nTotal non-excluded files: `%s`\n\nNo FP001 ratio math was run (division-by-zero guard). `lastAuditedCommit` was not advanced.\n' \
    "$ROOTS_JSON" "$TOTAL_FILES" > "$REPORT_PATH"
  if [ "$REPORT_PATH_IS_DATED" -eq 1 ]; then
    python3 - "$RUNS_DIR" 10 <<'PY'
import os, sys
runs_dir, keep = sys.argv[1], int(sys.argv[2])
files = sorted(f for f in os.listdir(runs_dir) if f.endswith('.md'))
for old in files[:-keep]:
    try: os.unlink(os.path.join(runs_dir, old))
    except OSError: pass
PY
  fi
  echo "architecture-health-check: 0 matched roots or 0 non-excluded files; exiting cleanly without advancing lastAuditedCommit"
  if [ -n "${KOOKR_TASK_ID:-}" ]; then
    kookr chain stop --reason "No scannable source files found under resolved roots" || true
  fi
  exit 0
fi
```

### `state.json` schema and atomic persistence

Store minimal per-repo state at `$KOOKR_DIR/playbook-state/architecture-health-check/$REPO_SLUG/state.json`:

```json
{
  "version": 1,
  "repo": "owner/repo",
  "roots": ["sim", "src", "tools", "viewer"],
  "lastAuditedCommit": "<40-char git SHA>",
  "lastRunAt": "2026-12-27T20:00:00Z",
  "noChangeStreak": 0,
  "reconsideredKeys": {}
}
```

Always write `state.json` atomically via a sibling temp file + `rename(2)` (`os.replace`). Do **not** store `driftScore`, `recentlyFiledPaths`, or `findings` in `state.json`. Prune `reconsideredKeys` entries older than 14 days whenever updating state.

### Short-circuit checks (skip when `force == "true"`)

Evaluate in this exact order before Phase 1:

1. **Unchanged-code check (first):**
   - Worktree must be clean (`git status --porcelain` empty).
   - `state.json` exists with `version == 1`, `sorted(currentRoots) == sorted(state.roots)`, and non-empty `lastAuditedCommit`.
   - `git merge-base --is-ancestor "$LAST_SHA" HEAD` succeeds. On failure (shallow clone, rebase, force-push, or missing SHA), log a warning and **fail open** to the full scan.
   - Count changed **non-test, non-excluded** files (`git diff --name-only "$LAST_SHA..HEAD" -- "${ROOTS[@]}"`) and total added+deleted **non-test, non-excluded** lines (`git diff --numstat "$LAST_SHA..HEAD" -- "${ROOTS[@]}"`, ignoring binary `-` lines).
   - If `changedFiles < minChangedFiles` **AND** `changedLines < minChangedLines`:
     - Increment `noChangeStreak` by `1`, update `lastRunAt`, write `state.json` atomically while **preserving `lastAuditedCommit`**.
     - Write a short skipped report at `$REPORT_PATH` (and prune `$RUNS_DIR` to the last 10 snapshots if using the default dated path).
     - If `noChangeStreak >= maxNoChangeStreak`, call guarded `kookr chain stop`:
       ```bash
       if [ -n "${KOOKR_TASK_ID:-}" ]; then
         kookr chain stop --reason "No qualifying code changes for ${NEW_STREAK} consecutive runs" || true
       fi
       ```
       (tolerating exit `2` when `$KOOKR_TASK_ID` is unset and exit `4` / non-chain HTTP 409).
     - Exit cleanly (skip Phases 1–3).
2. **WIP-cap check (second):**
   - Query open issues carrying the `<!-- kookr-ahc-finding -->` marker (excluding pull requests):
     ```bash
     if OPEN_AHC_RAW=$(gh api --paginate \
       --jq '.[] | select((.pull_request|not) and ((.body // "") | contains("<!-- kookr-ahc-finding -->"))) | .number' \
       "repos/$REPO/issues?state=open&per_page=100" 2>/dev/null); then
       OPEN_AHC_COUNT=$(printf '%s\n' "$OPEN_AHC_RAW" | awk 'NF{c++} END{print c+0}')
     else
       OPEN_AHC_COUNT=""
     fi
     ```
   - **Fail open** to the full scan if `gh` fails (never fall back to `label:bug` + `label:architecture`). Note: pre-marker open issues start counted as `0` until closed or replaced.
   - If `OPEN_AHC_COUNT` is a non-negative integer and `OPEN_AHC_COUNT >= wipCap`:
     - Write a short skipped report at `$REPORT_PATH` (do **not** advance `lastAuditedCommit`).
     - Because chains cannot sleep until backlog drains, call guarded `kookr chain stop` (avoiding 3× `< 2 min` false `runaway` endings):
       ```bash
       if [ -n "${KOOKR_TASK_ID:-}" ]; then
         kookr chain stop --reason "WIP cap reached (${OPEN_AHC_COUNT}/${WIP_CAP} open AHC issues); re-run after backlog drains" || true
       fi
       ```
     - Exit cleanly (skip Phases 1–3).

```bash
# Execute Phase 0 short-circuit checks when FORCE != "true"
if [ "$FORCE" != "true" ]; then
  DIRTY_WT=$(git status --porcelain 2>/dev/null || echo "dirty")
  STATE_META=$(python3 - "$STATE_FILE" "$ROOTS_JSON" <<'PY'
import json, os, re, sys
state_path, roots_json = sys.argv[1], json.loads(sys.argv[2])
cur_roots = sorted(roots_json['roots'])
if not os.path.isfile(state_path):
    print(json.dumps({'usable': False, 'reason': 'no state.json'}))
    raise SystemExit(0)
try:
    with open(state_path, encoding='utf-8') as f:
        st = json.load(f)
except Exception as exc:
    print(json.dumps({'usable': False, 'reason': f'unreadable state.json: {exc}'}))
    raise SystemExit(0)
last_sha = st.get('lastAuditedCommit')
if not isinstance(st, dict) or st.get('version') != 1:
    print(json.dumps({'usable': False, 'reason': 'unsupported state version'}))
elif sorted(st.get('roots') or []) != cur_roots:
    print(json.dumps({'usable': False, 'reason': 'root set changed'}))
elif not isinstance(last_sha, str) or not re.fullmatch(r'[0-9a-fA-F]{40}', last_sha):
    print(json.dumps({'usable': False, 'reason': 'missing or invalid lastAuditedCommit'}))
else:
    print(json.dumps({
        'usable': True,
        'lastSha': last_sha,
        'noChangeStreak': int(st.get('noChangeStreak') or 0),
    }))
PY
)
  STATE_USABLE=$(printf '%s' "$STATE_META" | jq -r '.usable // false')
  LAST_SHA=$(printf '%s' "$STATE_META" | jq -r '.lastSha // empty')
  PREV_STREAK=$(printf '%s' "$STATE_META" | jq -r '.noChangeStreak // 0')
  case "$PREV_STREAK" in ''|*[!0-9]*) PREV_STREAK=0 ;; esac

  if [ -z "$DIRTY_WT" ] && [ "$STATE_USABLE" = "true" ] && [ -n "$LAST_SHA" ]; then
    if git merge-base --is-ancestor "$LAST_SHA" HEAD 2>/dev/null; then
      if DIFF_STATS=$(python3 - '{{excludeGlobs}}' "$LAST_SHA" "${ROOTS[@]}" <<'PY'
import fnmatch, json, re, subprocess, sys
excludes = [p.strip().rstrip('/') for p in sys.argv[1].split(',') if p.strip()]
last_sha, roots = sys.argv[2], sys.argv[3:]
test_dir_names = {'tests', '__tests__', '__fixtures__', 'fixtures'}
test_file_re = re.compile(r'(\.(test|spec)\.[^.]+$|^test_.*\.py$|_test\.(go|rs|py)$)')

def skip(path):
    parts = path.split('/')
    if any(p in test_dir_names for p in parts[:-1]):
        return True
    if test_file_re.search(parts[-1]):
        return True
    for pat in excludes:
        if any(fnmatch.fnmatch(p, pat) for p in parts):
            return True
        if fnmatch.fnmatch(path, pat) or fnmatch.fnmatch(path, pat + '/*'):
            return True
    return False

try:
    name_out = subprocess.check_output(
        ['git', '-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', f'{last_sha}..HEAD', '--', *roots],
        text=True,
    )
    num_out = subprocess.check_output(
        ['git', '-c', 'core.quotepath=false', 'diff', '--no-renames', '--numstat', f'{last_sha}..HEAD', '--', *roots],
        text=True,
    )
except Exception as exc:
    sys.stderr.write(f'architecture-health-check: git diff failed: {exc}\n')
    raise SystemExit(1)

files = [ln.strip() for ln in name_out.splitlines() if ln.strip() and not skip(ln.strip())]
lines = 0
for ln in num_out.splitlines():
    parts = ln.split('\t', 2)
    if len(parts) != 3:
        continue
    a, d, p = parts
    if a == '-' or d == '-' or skip(p.strip()):
        continue
    lines += int(a) + int(d)
print(json.dumps({'changedFiles': len(files), 'changedLines': lines}))
PY
); then
        CHANGED_FILES=$(printf '%s' "$DIFF_STATS" | jq -r '.changedFiles // empty')
        CHANGED_LINES=$(printf '%s' "$DIFF_STATS" | jq -r '.changedLines // empty')
      else
        echo "architecture-health-check: warning — diff calculation failed; failing open and proceeding to WIP check"
        CHANGED_FILES=""
        CHANGED_LINES=""
      fi
      case "$CHANGED_FILES:$CHANGED_LINES" in
        ''|:*|*:*[!0-9]*|*[!0-9]*:*)
          if [ -n "$CHANGED_FILES" ] || [ -n "$CHANGED_LINES" ]; then
            echo "architecture-health-check: warning — invalid diff stats; failing open and proceeding to WIP check"
          fi
          ;;
        *)
          if [ "$CHANGED_FILES" -lt "$MIN_CHANGED_FILES" ] && [ "$CHANGED_LINES" -lt "$MIN_CHANGED_LINES" ]; then
            NEW_STREAK=$((PREV_STREAK + 1))
            python3 - "$STATE_FILE" "$NEW_STREAK" <<'PY'
import datetime, json, os, sys, tempfile
state_path, new_streak = sys.argv[1], int(sys.argv[2])
state_dir = os.path.dirname(state_path)
os.makedirs(state_dir, exist_ok=True)
now = datetime.datetime.now(datetime.timezone.utc)
cutoff = now - datetime.timedelta(days=14)
with open(state_path, encoding='utf-8') as f:
    st = json.load(f)
pruned = {}
for k, v in (st.get('reconsideredKeys') or {}).items():
    if not isinstance(v, str):
        continue
    try:
        dt = datetime.datetime.fromisoformat(v.replace('Z', '+00:00'))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        if dt >= cutoff:
            pruned[k] = v
    except ValueError:
        pass
st['reconsideredKeys'] = pruned
st['noChangeStreak'] = new_streak
st['lastRunAt'] = now.strftime('%Y-%m-%dT%H:%M:%SZ')
fd, tmp = tempfile.mkstemp(prefix='.state.', suffix='.tmp', dir=state_dir)
try:
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(st, f, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, state_path)
except Exception:
    try: os.unlink(tmp)
    except OSError: pass
    raise
PY
            mkdir -p "$(dirname "$REPORT_PATH")"
            printf '# Architecture Health Check — Skipped (Unchanged Code)\n\nSince `%s`: %s changed non-test file(s) (min %s), %s changed line(s) (min %s).\n`noChangeStreak`: %s / %s. `lastAuditedCommit` preserved.\n' \
              "$LAST_SHA" "$CHANGED_FILES" "$MIN_CHANGED_FILES" "$CHANGED_LINES" "$MIN_CHANGED_LINES" "$NEW_STREAK" "$MAX_NO_CHANGE_STREAK" > "$REPORT_PATH"
            if [ "$REPORT_PATH_IS_DATED" -eq 1 ]; then
              python3 - "$RUNS_DIR" 10 <<'PY'
import os, sys
runs_dir, keep = sys.argv[1], int(sys.argv[2])
files = sorted(f for f in os.listdir(runs_dir) if f.endswith('.md'))
for old in files[:-keep]:
    try: os.unlink(os.path.join(runs_dir, old))
    except OSError: pass
PY
            fi
            if [ "$NEW_STREAK" -ge "$MAX_NO_CHANGE_STREAK" ] && [ -n "${KOOKR_TASK_ID:-}" ]; then
              kookr chain stop --reason "No qualifying code changes for ${NEW_STREAK} consecutive runs" || true
            fi
            exit 0
          fi
          ;;
      esac
    else
      echo "architecture-health-check: warning — lastAuditedCommit=$LAST_SHA is not an ancestor of HEAD (shallow clone/rebase/force-push); failing open and proceeding to WIP check"
    fi
  elif [ "$STATE_USABLE" != "true" ]; then
    echo "architecture-health-check: state check skipped ($(printf '%s' "$STATE_META" | jq -r '.reason')); proceeding to WIP check"
  else
    echo "architecture-health-check: worktree is dirty; proceeding to WIP check"
  fi

  if [ -n "$REPO" ]; then
    if OPEN_AHC_RAW=$(gh api --paginate \
      --jq '.[] | select((.pull_request|not) and ((.body // "") | contains("<!-- kookr-ahc-finding -->"))) | .number' \
      "repos/$REPO/issues?state=open&per_page=100" 2>/dev/null); then
      OPEN_AHC_COUNT=$(printf '%s\n' "$OPEN_AHC_RAW" | awk 'NF{c++} END{print c+0}')
    else
      OPEN_AHC_COUNT=""
    fi
    case "$OPEN_AHC_COUNT" in
      ''|*[!0-9]*)
        echo "architecture-health-check: warning — open AHC issue query failed; failing open to full scan"
        ;;
      *)
        if [ "$OPEN_AHC_COUNT" -ge "$WIP_CAP" ]; then
          mkdir -p "$(dirname "$REPORT_PATH")"
          printf '# Architecture Health Check — Skipped (WIP Cap Reached)\n\nOpen AHC-marked issues: %s / %s. `lastAuditedCommit` preserved.\nRe-run after backlog drains.\n' \
            "$OPEN_AHC_COUNT" "$WIP_CAP" > "$REPORT_PATH"
          if [ "$REPORT_PATH_IS_DATED" -eq 1 ]; then
            python3 - "$RUNS_DIR" 10 <<'PY'
import os, sys
runs_dir, keep = sys.argv[1], int(sys.argv[2])
files = sorted(f for f in os.listdir(runs_dir) if f.endswith('.md'))
for old in files[:-keep]:
    try: os.unlink(os.path.join(runs_dir, old))
    except OSError: pass
PY
          fi
          if [ -n "${KOOKR_TASK_ID:-}" ]; then
            kookr chain stop --reason "WIP cap reached (${OPEN_AHC_COUNT}/${WIP_CAP} open AHC issues); re-run after backlog drains" || true
          fi
          exit 0
        fi
        ;;
    esac
  fi
fi
```

## Phase 1 — Run All Four Analyses

Run the following four analyses in parallel where subagents are available, otherwise sequentially, across **all resolved `srcRoots`** (excluding `excludeGlobs`).

> **Cross-harness fallback:** If the active harness does not expose named plugin subagent types (e.g., Antigravity's built-in `research` subagent or Codex workers), inline the checklists from `plugin/agents/*.md` and the `architecture-drift-signals` skill into the worker prompts rather than inventing ad-hoc prompts.

### 1A. Architecture Smell Scan (`architecture-smell-scanner`)
Analyze all non-excluded source files across all resolved `srcRoots` for:
- God modules (too many responsibilities, too many exports, too long)
- Scattered features (one concern spread across many files with no clear owner)
- Ambiguous ownership (overlapping responsibilities between modules)
- Feature envy (module reaching into another's internals)
- Inappropriate intimacy (bilateral dependencies, shared internal types)

### 1B. Dependency Graph Analysis (`dependency-graph-analyzer`)
Parse all imports across **all resolved `srcRoots`** (exclude test files and `excludeGlobs`) and check:
- Layering violations against the rules above (or the inferred layout if no rules supplied), including **cross-root** boundary violations across every pair of resolved roots
- Circular dependencies (direct A↔B and transitive A→B→C→A), including **cross-root cycles**
- God modules by fan-in (>10 importers) and fan-out (>8 imports)
- Hub modules (high fan-in AND fan-out — fragile)
- Structural metrics: **per-root FP001** (skip ratio math if a root has 0 files) and **cross-root FP002 / FP006**

### 1C. Module Interface Audit (`module-interface-auditor`)
For each source module across all resolved `srcRoots`, evaluate its public API:
- Export count (flag > 10 non-type exports)
- Abstraction level consistency (mixing high-level and low-level exports)
- Leaky abstractions (implementation details in public types)
- Consumer utilization (do consumers use most of what's exported?) and dead exports / unused parameters

### 1D. Architecture Drift & Reductive Health (`architecture-drift-detector`)
Run in parallel with 1A/1B/1C across **all resolved `srcRoots`**:
- **Doc-vs-code drift:** check `docs/system-models/`, `docs/rfc-*.md` (stale `In Progress` RFCs), and `AGENTS.md` / `CLAUDE.md` against actual modules and contracts
- **Local static-gate gaps:** missing local lint/typecheck ratchets, broad `per-file-ignores`, or unchecked roots — **never propose re-enabling disabled GitHub Actions**
- **Dead surface & reductive health:** unreferenced modules, dead exports, and unused kwargs/ignored parameters (keep reductive findings that remove features, alter defaults, or narrow support in the report watch-list for human approval rather than auto-filing plain issues)
- Cross-check **per-root FP001** and **cross-root FP002 / FP006** drift signals alongside cross-root boundaries and cycles

## Phase 2 — Correlate and Prioritize

Cross-reference findings across all four analyses (1A–1D). Look for reinforcing signals:
- A god module (smell scan) that's also a hub module (dependency graph) with a wide interface (interface audit) = critical hotspot
- A scattered feature (smell scan) whose files have circular dependencies (dependency graph) = compounding problem
- A leaky abstraction (interface audit) that causes layering violations (dependency graph) = boundary failure
- A dead/unreferenced surface or doc-vs-code drift (1D) co-located with an oversized module (1A/1B) = high-leverage reduction candidate

### Same-Run Finding Batching

- Within a single AHC run, batch findings that share the **same module or root cause** into **one** issue instead of filing multiple micro-issues.
- Strictly preserve **label homogeneity** (#4620): **never** mix `changeShape: corrective` (`bug`) and `structural` / `additive` (`{{issueLabel}}`) findings in the same batched issue.
- This is distinct from `#4621`/`#4623` multi-issue *child-task* bundling (which groups separate existing issues into one delivery PR).
- Do **not** apply cross-issue file-path hard-dedupe: on monoliths, suppressing every new issue that touches an already-referenced file hides unrelated real defects.

If caller supplied an explicit `{{reportPath}}` that already exists, archive it with a timestamp suffix before writing the new one. When `{{reportPath}}` is blank, write to `$REPORT_PATH` under `$RUNS_DIR` and prune older `*.md` snapshots keeping the last `10`.

Produce a **unified findings report** at `$REPORT_PATH` with:
1. Executive summary (3-5 sentences), including scanned `srcRoots`, `excludeGlobs`, per-root FP001, and cross-root FP002/FP006
2. Top findings ranked by impact × fixability (after same-run batching)
3. Per-finding detail: what's wrong, evidence from which analysis (1A–1D), refactoring direction, `changeShape` (`additive` | `corrective` | `structural` | `reductive`, matching `repository-idea-scout.md`), `size`, `implementationReadiness`, a stable `findingKey`, and an `orderedPhases` list when phased delivery is warranted
4. Positive findings: what's well-structured and should be preserved

## Large-Refactor Threshold

Route a finding through the RFC-first flow only when every condition is true:

1. It is a behavior-preserving `structural` architecture refactor, not a
   reductive capability change, policy decision, or speculative rewrite.
2. Its classified size is `large` and its implementation readiness is
   `needs-design`.
3. Safe delivery requires at least two ordered, dependency-bearing phases. P1
   has no predecessor; every later phase depends only on its adjacent
   predecessor reaching `main`.
4. The combined analysis supplies verified evidence and a testable outcome for
   every phase.

Set the finding's route to `rfc-first` only when all four hold. Otherwise leave
the route `plain-issue` (or keep the finding in the report when it does not meet
the issue quality bar). This threshold changes orchestration, not severity.

For each `rfc-first` finding, use the agent's file-write tool to create a
temporary `rfc-handoff.md` containing the six Architecture Refactor RFC inputs:
repository, stable finding key, title, verified evidence, ordered phase plan,
and this report as the source reference. Use the canonical headings and labels
from `architecture-refactor-rfc.md`: `Repository`, `Finding key`, `Finding
title`, `Source reference`, `Verified evidence and affected boundaries`, and
`Ordered phase plan`. Treat evidence as prose to re-check; never place it in
shell argv. Derive
`findingKey` from the normalized title plus the first 12 hex characters of a
SHA-256 over the canonical title and sorted affected paths, validate it against
`^[a-z0-9][a-z0-9-]{2,80}$`, and reuse it for the same finding across retries.

## Phase 3 — Create Issues

If `{{maxIssues}}` is `0`, skip this phase entirely: deliver the report only, note in the summary that issue creation was disabled by the run parameter, and **do not** advance `lastAuditedCommit`.

Otherwise, resolve the drain-coupled emission budget first (issue #1607), then file at most the allowed count. **Fail closed** if the plan cannot be resolved — do not file without a budget. Track `STATE_CLEAN=1` and flip it to `0` on any `gh`, `dedupe`, `value-density`, or unrecorded `ALLOWED == 0` deferral failure so `lastAuditedCommit` only advances after a completely clean Phase 2 + Phase 3.

```bash
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner) \
  || { echo "architecture-health-check: cannot resolve repo; skipping issue creation"; exit 0; }
REPO_SLUG=$(printf '%s' "$REPO" | tr '/.' '-')
# Match resolveKookrDataDir(env): trim whitespace, parse decimal port in 1..65535,
# use ~/.kookr on default (4800)/unset/invalid port, ~/.kookr-<port> otherwise.
KOOKR_DIR="$HOME/.kookr"
KOOKR_PORT_TRIMMED=$(printf '%s' "${KOOKR_PORT:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
case "$KOOKR_PORT_TRIMMED" in
  ''|*[!0-9]*) ;;
  *)
    KOOKR_PORT_NUM=$((10#$KOOKR_PORT_TRIMMED))
    if [ "$KOOKR_PORT_NUM" -ge 1 ] && [ "$KOOKR_PORT_NUM" -le 65535 ] && [ "$KOOKR_PORT_NUM" -ne 4800 ]; then
      KOOKR_DIR="$HOME/.kookr-${KOOKR_PORT_NUM}"
    fi
    ;;
esac
STATE_DIR="$KOOKR_DIR/playbook-state/architecture-health-check/$REPO_SLUG"
STATE_FILE="$STATE_DIR/state.json"
STATE_CLEAN=1
RECONSIDERED_TMP=$(mktemp "${TMPDIR:-/tmp}/kookr-ahc-reconsidered.XXXXXX")
EMISSION_PLAN=$(kookr emission plan --repo "$REPO" --requested "{{maxIssues}}" --json) \
  || { echo "architecture-health-check: emission plan failed; refusing to file issues"; exit 0; }
ALLOWED=$(printf '%s' "$EMISSION_PLAN" | jq -r '.plan.allowedBudget // empty')
case "$ALLOWED" in
  ''|*[!0-9]*) echo "architecture-health-check: invalid allowedBudget; refusing to file"; exit 0 ;;
esac
OPEN_BACKLOG=$(printf '%s' "$EMISSION_PLAN" | jq -r '.plan.openBacklogCount // empty')
OPEN_BACKLOG_ARGS=()
case "$OPEN_BACKLOG" in ''|*[!0-9]*) ;; *) OPEN_BACKLOG_ARGS=(--open-backlog "$OPEN_BACKLOG") ;; esac
echo "emission-budget: $EMISSION_PLAN"
# Persist netBacklogDelta7d for the daily reflection signal set (stable path).
mkdir -p "$KOOKR_DIR/playbook-state/emission-metrics"
kookr emission metrics --repo "$REPO" --json \
  | tee "$KOOKR_DIR/playbook-state/emission-metrics/${REPO_SLUG}.json" \
  || true
# Value-density composition snapshot (#1846) — refactor share + value-advancing
# count for the next reflection. Best-effort; never blocks filing. Also seeds
# the window's refactor-class admit counter so two same-day runs share one cap.
mkdir -p "$KOOKR_DIR/playbook-state/value-density/composition"
COMPOSITION_JSON=$(kookr value-density composition --repo "$REPO" --include-open-issues --kookr-dir "$KOOKR_DIR" --json \
  | tee "$KOOKR_DIR/playbook-state/value-density/composition/${REPO_SLUG}-latest.json") \
  || COMPOSITION_JSON=""
FILED=0
# Seed from merged-PR + open AHC issues in the window (composition), not 0, so
# the per-window cap is real across multiple architecture-health-check fires.
REFACTOR_FILED=$(printf '%s' "$COMPOSITION_JSON" | jq -r '.seedCounts.ahcWindowCount // .seedCounts.refactorCount // .report.refactorCount // 0' 2>/dev/null || echo 0)
case "$REFACTOR_FILED" in ''|*[!0-9]*) REFACTOR_FILED=0 ;; esac
MAX_REFACTOR='{{maxRefactorPerWindow}}'
MIN_DRIFT='{{minDriftScoreDelta}}'
case "$MAX_REFACTOR" in ''|*[!0-9]*) MAX_REFACTOR=4 ;; esac
```

### Scoped `deferred-ideas/` Resurfacing (when `ALLOWED > 0`)

When `ALLOWED > 0`, inspect `$KOOKR_DIR/playbook-state/deferred-ideas/${REPO_SLUG}.jsonl` and surface eligible rows ahead of fresh low-value discoveries. Filter strictly to rows matching **all** of:
- `source == "architecture-health-check"` (the log is shared with other playbooks)
- `reasonCode != "deferred_depth_cap"`
- `deferredAt` within the **14-day TTL**
- key (`findingKey` if present, else normalized title) absent from `state.reconsideredKeys` (pruned past 14 days)

Before resurfacing a row, verify it does not match any existing open **or** closed issue (`gh issue list --repo "$REPO" --state all`, or `gh api --paginate "repos/$REPO/issues?state=all&per_page=100"`, checking `findingKey` and title) **and** pass `kookr emission dedupe --repo "$REPO" --title "$ROW_TITLE" --kookr-dir "$KOOKR_DIR" --json`. If either query fails, skip that row (never file blind) and set `STATE_CLEAN=0`. Record every re-evaluated row's key with the current ISO UTC timestamp in `reconsideredKeys` (pruning entries older than 14 days) so rows are not re-evaluated on every run.

```bash
DEFERRED_LOG="$KOOKR_DIR/playbook-state/deferred-ideas/${REPO_SLUG}.jsonl"
RESURFACE_JSON="[]"
if [ "$ALLOWED" -gt 0 ] && [ -f "$DEFERRED_LOG" ]; then
  if ! RESURFACE_JSON=$(python3 - "$DEFERRED_LOG" "$STATE_FILE" <<'PY'
import datetime, json, os, re, sys
log_path, state_path = sys.argv[1], sys.argv[2]
now = datetime.datetime.now(datetime.timezone.utc)
cutoff = now - datetime.timedelta(days=14)

def norm_title(s):
    s = re.sub(r'^(?:repository idea:\s*)', '', s.strip().lower())
    s = re.sub(r'^(?:feat|fix|refactor|docs|test|chore|perf|ops|arch|ci|build|style|revert)(?:\([^)]+\))?!?:\s*', '', s)
    return re.sub(r'\s+', ' ', re.sub(r'[^a-z0-9\s]+', ' ', s)).strip()

def parse_ts(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        dt = datetime.datetime.fromisoformat(s.replace('Z', '+00:00'))
        return dt if dt.tzinfo else dt.replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        return None

reconsidered = {}
if os.path.isfile(state_path):
    try:
        with open(state_path, encoding='utf-8') as f:
            st = json.load(f)
        if isinstance(st, dict):
            for k, v in (st.get('reconsideredKeys') or {}).items():
                dt = parse_ts(v)
                if dt and dt >= cutoff:
                    reconsidered[k] = v
    except Exception:
        pass

eligible = {}
with open(log_path, encoding='utf-8') as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(row, dict):
            continue
        source = row.get('source')
        if not isinstance(source, str) or source != 'architecture-health-check':
            continue
        reason_code = row.get('reasonCode')
        if isinstance(reason_code, str) and reason_code == 'deferred_depth_cap':
            continue
        dt = parse_ts(row.get('deferredAt'))
        if not dt or dt < cutoff:
            continue
        raw_title = row.get('title')
        raw_fkey = row.get('findingKey')
        if not isinstance(raw_title, str):
            continue
        title = raw_title.strip()
        fkey = raw_fkey.strip() if isinstance(raw_fkey, str) else ''
        key = fkey or norm_title(title)
        if not key or not title or key in reconsidered:
            continue
        eligible[key] = {'key': key, 'title': title, 'findingKey': fkey}

print(json.dumps(list(eligible.values())))
PY
); then
    echo "architecture-health-check: warning — deferred-ideas resurfacing parser failed; skipping resurfacing"
    RESURFACE_JSON="[]"
    STATE_CLEAN=0
  fi
fi
```

Check each entry in `RESURFACE_JSON` against `gh issue list --repo "$REPO" --state all --limit 1000 --json number,title,body` (prefer `gh api --paginate` when the repo may exceed 1000 issues) and `kookr emission dedupe`. For every resurfaced row evaluated (whether re-filed, skipped as a duplicate, or re-declined), append its `key` to `"$RECONSIDERED_TMP"` (`printf '%s\n' "$ROW_KEY" >> "$RECONSIDERED_TMP"`) so `reconsideredKeys` suppresses re-evaluation for 14 days even when a re-decline logs a fresh `declined_value_density` row (avoid refreshing `deferredAt` on re-decline). On any query failure, skip the row and set `STATE_CLEAN=0`.

For the top actionable findings (eligible resurfaced rows first, then fresh batched findings) — **at most `min({{maxIssues}}, $ALLOWED)`** — create GitHub issues in the current repo (never file `changeShape: reductive` findings as plain issues; keep them in the report watch-list as proposals requiring human approval):
- Title: `fix(<scope>): [brief description]` for `changeShape: corrective` findings; `arch: [brief description of the smell/violation]` for `structural` or `additive` findings
- Body: evidence, impact, suggested approach, the 2-line anti-churn implementation contract, and the required provenance footer on every filed issue (both `fix(<scope>):` and `arch:`):
  ```markdown
  **Implementation contract:** Run the repository's lint/typecheck gate before opening a PR. Prefer deleting dead code or fixing the root cause over adding local `getattr` / `try` / fallback guards.

  Source: architecture-health-check (findingKey: <findingKey>)
  <!-- kookr-ahc-finding -->
  ```
- Label (`ISSUE_LABELS`): `bug` for `changeShape: corrective` findings; `{{issueLabel}}` for `structural` or `additive` findings so every filed issue carries a label matching its shape (create the label if it doesn't exist)
- Assignee: `{{issueAssignee}}` (skip assignment if this is empty)

Before each `gh issue create`, run the emission budget gate, the mandatory logged dedupe check (before value-density admit so open duplicates never pollute decline telemetry), and the **value-density governor** (#1846):

```bash
FINDING_KEY_ARGS=()
if [ -n "${FINDING_KEY:-}" ]; then
  FINDING_KEY_ARGS=(--finding-key "$FINDING_KEY")
fi

if [ "$FILED" -ge "$ALLOWED" ]; then
  kookr emission defer --repo "$REPO" --title "$ISSUE_TITLE" \
    --source architecture-health-check --kookr-dir "$KOOKR_DIR" \
    --reason-code deferred_budget \
    --allowed-budget "$ALLOWED" \
    ${OPEN_BACKLOG_ARGS[@]+"${OPEN_BACKLOG_ARGS[@]}"} \
    ${FINDING_KEY_ARGS[@]+"${FINDING_KEY_ARGS[@]}"} \
    --reason "over emission budget (allowed=$ALLOWED)" \
    || STATE_CLEAN=0
  continue  # keep in report watch-list; do not file
fi

DEDUPE_JSON=$(kookr emission dedupe --repo "$REPO" --title "$ISSUE_TITLE" --kookr-dir "$KOOKR_DIR" --json 2>/tmp/kookr-dedupe-$$.log) \
  || { rm -f "/tmp/kookr-dedupe-$$.log"; echo "dedupe failed; skipping $ISSUE_TITLE"; STATE_CLEAN=0; continue; }
cat /tmp/kookr-dedupe-$$.log 2>/dev/null || true
rm -f "/tmp/kookr-dedupe-$$.log"
IS_DUP=$(printf '%s' "$DEDUPE_JSON" | jq -r '.isDuplicate')
if [ "$IS_DUP" = "true" ]; then
  echo "dedupe hit for $ISSUE_TITLE — update existing issue instead of creating"
  # Prefer updating/commenting on .match.url; never create a twin.
  continue
fi

# Value-density governor (#1846): cap cosmetic-refactor emission and AHC
# non-product-metric findings; require a drift-score-delta for one-helper
# consolidations; log declines for reflection.
# Optional: set DRIFT_SCORE_DELTA from the finding when the detector reports one.
DRIFT_ARGS=()
if [ -n "${DRIFT_SCORE_DELTA:-}" ]; then
  DRIFT_ARGS=(--drift-score-delta "$DRIFT_SCORE_DELTA")
fi
ADMIT_JSON=$(kookr value-density admit \
  --repo "$REPO" \
  --title "$ISSUE_TITLE" \
  --labels "$ISSUE_LABELS" \
  --source architecture-health-check \
  --refactor-count "$REFACTOR_FILED" \
  --max-refactor "$MAX_REFACTOR" \
  --min-drift-delta "$MIN_DRIFT" \
  ${DRIFT_ARGS[@]+"${DRIFT_ARGS[@]}"} \
  --json) \
  || { echo "value-density admit failed; skipping $ISSUE_TITLE"; STATE_CLEAN=0; continue; }
ADMIT_ACTION=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.action // empty')
ADMIT_REASON=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.reason // empty')
ADMIT_CODE=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.reasonCode // empty')
ADMIT_REFACTOR=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.classification.refactorClass // false')
ADMIT_CLASS=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.classification.workClass // empty')
ADMIT_PM=$(printf '%s' "$ADMIT_JSON" | jq -r '.verdict.classification.productMetricBlocking // false')
if [ "$ADMIT_ACTION" = "decline" ]; then
  echo "value-density decline: $ISSUE_TITLE ($ADMIT_CODE) — $ADMIT_REASON"
  kookr value-density decline --repo "$REPO" --title "$ISSUE_TITLE" \
    --labels "$ISSUE_LABELS" \
    --source architecture-health-check \
    --kookr-dir "$KOOKR_DIR" \
    --reason-code "$ADMIT_CODE" \
    --reason "$ADMIT_REASON" \
    --json >/dev/null || STATE_CLEAN=0
  kookr emission defer --repo "$REPO" --title "$ISSUE_TITLE" \
    --source architecture-health-check \
    --kookr-dir "$KOOKR_DIR" \
    --reason-code declined_value_density \
    --allowed-budget "$ALLOWED" \
    ${OPEN_BACKLOG_ARGS[@]+"${OPEN_BACKLOG_ARGS[@]}"} \
    ${FINDING_KEY_ARGS[@]+"${FINDING_KEY_ARGS[@]}"} \
    --reason "value-density: $ADMIT_CODE — $ADMIT_REASON" \
    || STATE_CLEAN=0
  continue  # keep in report watch-list; do not file
fi

# RFC-first routing gate. Phase 2 writes FINDING_ROUTE, FINDING_KEY, and an
# RFC_HANDOFF_FILE containing the verified evidence + ordered phase plan. The
# bundled playbook is parsed on the trusted server path; generated finding
# prose never appears in shell argv or grants delivery policy.
if [ "${FINDING_ROUTE:-plain-issue}" = "rfc-first" ]; then
  if ! printf '%s' "$FINDING_KEY" | grep -Eq '^[a-z0-9][a-z0-9-]{2,80}$'; then
    echo "architecture-health-check: invalid RFC-first finding key for $ISSUE_TITLE"
    STATE_CLEAN=0
    continue
  fi
  if [ ! -s "$RFC_HANDOFF_FILE" ]; then
    echo "architecture-health-check: missing RFC-first handoff for $ISSUE_TITLE"
    STATE_CLEAN=0
    continue
  fi
  RFC_SPAWN_JSON=$(kookr spawn -C "$(pwd)" \
    --prompt-file "$RFC_HANDOFF_FILE" \
    --playbook architecture-refactor-rfc.md --playbook-scope plugin \
    --idempotency-key "architecture-refactor-rfc:${REPO_SLUG}:${FINDING_KEY}" \
    --unattended --json) \
    || { echo "architecture-health-check: RFC-first launch ambiguous; stop and inspect idempotency state before retry"; exit 0; }
  RFC_TASK_ID=$(printf '%s' "$RFC_SPAWN_JSON" | jq -r '.details.taskId // .task.id // .taskId // empty')
  if [ -z "$RFC_TASK_ID" ]; then
    echo "architecture-health-check: RFC-first launch returned no task id; refusing to record success"
    exit 0
  fi
  if ! curl -fsS --max-time 5 \
    "${KOOKR_API_BASE_URL:-http://127.0.0.1:4800}/api/tasks/$RFC_TASK_ID" \
    | jq -e --arg taskId "$RFC_TASK_ID" '.taskId == $taskId' >/dev/null; then
    echo "architecture-health-check: RFC-first task could not be authoritatively re-read; stopping"
    exit 0
  fi
  # Record rfcTaskId beside this finding in $REPORT_PATH (or its structured
  # sidecar) before advancing FILED. A retry reuses the exact idempotency key.
  FILED=$((FILED + 1))
  if [ "$ADMIT_PM" != "true" ] && { [ "$ADMIT_REFACTOR" = "true" ] || [ "$ADMIT_CLASS" = "fix" ]; }; then
    REFACTOR_FILED=$((REFACTOR_FILED + 1))
  fi
  continue
fi

# Findings below the large-refactor threshold preserve the existing plain issue
# path and continue to the same gh issue create operation as before.

# ... gh issue create ...
ASSIGNEE_ARGS=()
if [ -n '{{issueAssignee}}' ]; then
  ASSIGNEE_ARGS=(--assignee '{{issueAssignee}}')
fi
gh issue create --repo "$REPO" --title "$ISSUE_TITLE" --body-file "$ISSUE_BODY_FILE" \
  --label "$ISSUE_LABELS" \
  ${ASSIGNEE_ARGS[@]+"${ASSIGNEE_ARGS[@]}"} \
  || { echo "architecture-health-check: gh issue create failed for $ISSUE_TITLE"; STATE_CLEAN=0; continue; }
FILED=$((FILED + 1))
if [ "$ADMIT_PM" != "true" ] && { [ "$ADMIT_REFACTOR" = "true" ] || [ "$ADMIT_CLASS" = "fix" ]; }; then
  REFACTOR_FILED=$((REFACTOR_FILED + 1))
fi
```

When a finding is selected but over the emission budget **or** declined by the value-density governor, defer it instead of filing (see the branches above). If `ALLOWED == 0` and any candidate was not durably recorded via `kookr emission defer`, leave `STATE_CLEAN=0` so `lastAuditedCommit` does not advance. Declined cosmetic consolidations land in `$KOOKR_DIR/playbook-state/value-density/declined/` (`~/.kookr` on default port 4800 / unset, `~/.kookr-<port>` otherwise) so the next reflection can observe them.

### Commit Checkpoint (`state.json`)

Advance `lastAuditedCommit` and reset `noChangeStreak = 0` **only** when `STATE_CLEAN=1` (Phase 2 and Phase 3 finished cleanly with zero `gh`, `dedupe`, or unrecorded `ALLOWED == 0` failures) **and** `maxIssues != 0`. Always prune and merge newly evaluated `reconsideredKeys` from `$RECONSIDERED_TMP` even when `STATE_CLEAN=0` (preserving prior `lastAuditedCommit`, `roots`, and `noChangeStreak`). Write atomically via a sibling temp file + `os.replace`:

```bash
STATE_CLEAN="${STATE_CLEAN:-0}"
HEAD_SHA=$(git rev-parse HEAD)
ROOTS_SOURCE="${ROOTS_JSON:-}"
if [ -z "$ROOTS_SOURCE" ] && [ -f "$STATE_DIR/.current-roots.json" ]; then
  ROOTS_SOURCE=$(cat "$STATE_DIR/.current-roots.json")
fi
if [ '{{maxIssues}}' != '0' ] && [ "$STATE_CLEAN" -eq 1 ] && [ -z "$ROOTS_SOURCE" ]; then
  echo "architecture-health-check: missing resolved roots metadata; preserving prior lastAuditedCommit"
  STATE_CLEAN=0
fi
python3 - "$STATE_FILE" "$REPO" "$ROOTS_SOURCE" "$HEAD_SHA" "$STATE_CLEAN" '{{maxIssues}}' "${RECONSIDERED_TMP:-}" <<'PY'
import datetime, json, os, sys, tempfile
state_path, repo, roots_raw, head_sha, state_clean, max_issues, recons_path = (
    sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] == '1', sys.argv[6], sys.argv[7]
)
now = datetime.datetime.now(datetime.timezone.utc)
now_iso = now.strftime('%Y-%m-%dT%H:%M:%SZ')
cutoff = now - datetime.timedelta(days=14)
state_dir = os.path.dirname(state_path)
os.makedirs(state_dir, exist_ok=True)

prev = {}
if os.path.isfile(state_path):
    try:
        with open(state_path, encoding='utf-8') as f:
            loaded = json.load(f)
        if isinstance(loaded, dict):
            prev = loaded
    except Exception:
        prev = {}

reconsidered = {}
for k, v in (prev.get('reconsideredKeys') or {}).items():
    if not isinstance(v, str):
        continue
    try:
        dt = datetime.datetime.fromisoformat(v.replace('Z', '+00:00'))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        if dt >= cutoff:
            reconsidered[k] = v
    except ValueError:
        pass

new_keys = []
if recons_path and os.path.isfile(recons_path):
    with open(recons_path, encoding='utf-8') as f:
        new_keys = [ln.strip() for ln in f if ln.strip()]
for k in new_keys:
    reconsidered[k] = now_iso

advance = state_clean and max_issues != '0'
if advance:
    roots_data = json.loads(roots_raw)
    state = {
        'version': 1,
        'repo': repo,
        'roots': sorted(roots_data['roots']),
        'lastAuditedCommit': head_sha,
        'lastRunAt': now_iso,
        'noChangeStreak': 0,
        'reconsideredKeys': reconsidered,
    }
elif new_keys or prev:
    state = {
        'version': 1,
        'repo': prev.get('repo') or repo,
        'roots': prev.get('roots') or [],
        'lastAuditedCommit': prev.get('lastAuditedCommit') or '',
        'lastRunAt': prev.get('lastRunAt') or now_iso,
        'noChangeStreak': int(prev.get('noChangeStreak') or 0),
        'reconsideredKeys': reconsidered,
    }
else:
    raise SystemExit(0)

fd, tmp = tempfile.mkstemp(prefix='.state.', suffix='.tmp', dir=state_dir)
try:
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(state, f, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, state_path)
except Exception:
    try: os.unlink(tmp)
    except OSError: pass
    raise
PY
rm -f "${RECONSIDERED_TMP:-}"
if [ "$STATE_CLEAN" -ne 1 ] || [ '{{maxIssues}}' = '0' ]; then
  echo "architecture-health-check: preserving prior lastAuditedCommit (STATE_CLEAN=$STATE_CLEAN, maxIssues={{maxIssues}})"
fi
```

`{{maxIssues}}` is a ceiling, not a quota. The emission budget is a second, drain-coupled ceiling. The value-density governor is a third ceiling specifically for refactor-class / cosmetic consolidations. Create fewer if fewer findings clear the bar — never split, pad, or promote a minor/watch-list finding just to reach the number. Any findings above either cap stay in the report's watch-list section (and, when over budget or declined, in the deferred-ideas / value-density decline logs).

Skip creating plain issues for:
- `changeShape: reductive` findings (feature removal, changed defaults, narrowed support) — keep them in the report watch-list as proposals requiring human approval, matching `repository-idea-scout.md`
- Minor findings (cosmetic naming, low-severity smells)
- Sub-threshold cosmetic consolidations declined by `kookr value-density admit` (#1846)
- Findings that are intentional V1 trade-offs (documented in ADRs)
- Findings that would require major rewrites without clear payoff. A verified,
  behavior-preserving large refactor with a concrete ordered phase plan instead
  follows the RFC-first routing gate above.

## Idempotency

- Before creating issues, run `kookr emission dedupe` (logged) and search existing open issues for both `arch:` and `fix(` prefixes (and the `bug` / `{{issueLabel}}` labels) to avoid duplicates
- If caller supplied an explicit `{{reportPath}}` that already exists, archive it with a timestamp suffix before writing the new one (dated default reports under `$RUNS_DIR` never collide and are pruned to the last 10 runs)
- If duplicate issues exist, update them with new evidence instead of creating new ones
- Never file past the drain-coupled emission budget; defer over-budget candidates with `--reason-code deferred_budget`
- Never file a refactor-class / cosmetic consolidation the value-density governor declined; log it via `kookr value-density decline` and defer with `--reason-code declined_value_density`
- Use one stable `architecture-refactor-rfc:<repoSlug>:<findingKey>` launch key; after a timeout, inspect task/idempotency state before retrying and never mint a second key

## Anti-Patterns

- Don't file massive refactoring plans as plain implementation issues. Route a
  finding that clears the exact large-refactor threshold through
  `architecture-refactor-rfc.md`; otherwise each issue remains focused and
  independently shippable.
- Don't suppress new issues merely because an open issue already touches the same file path (use same-run batching instead).
- Don't mix `changeShape: corrective` (`bug`) and `structural` (`{{issueLabel}}`) findings inside one batched issue.
- Don't flag V1 simplicity decisions as smells unless they've become actively harmful.
- Don't create issues for things that are better fixed as drive-by improvements in other PRs.
- Don't file issues when open backlog is over the emission threshold without consulting `kookr emission plan`.
- Don't advance `lastAuditedCommit` on `maxIssues == 0`, partial `gh`/`dedupe` failures, unrecorded `ALLOWED == 0` deferrals, or zero matched source files.
- Don't flood the window with one-helper-per-PR consolidations ("share X", "extract shared Y") — the value-density governor (#1846) will decline them; prefer product-metric-blocking work when surplus capacity remains.
