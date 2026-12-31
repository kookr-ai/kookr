#!/usr/bin/env bash
# nb-backup.sh — push your Agent Notebook history to a remote, on a schedule.
#
# WHAT IT DOES
#   If NB_DIR is a git repo (set up per docs/harness-setup.md#git-versioning),
#   this (1) commits any straggler changes that the per-change wrapper missed,
#   then (2) PUSHES to the configured remote. Designed for cron/Task Scheduler
#   (run it daily) and for manual invocation. Idempotent: a no-op when there is
#   nothing new to commit and nothing unpushed. Before committing it also ensures
#   NB_DIR/.gitignore covers this script's own logs/locks, so a store set up
#   without the git-versioning recipe doesn't commit its own churning log.
#
#   Why push even when nothing was committed this run? If you use the per-change
#   wrapper (nb-git-wrapper.mjs), commits accumulate locally between runs; this
#   job's real job is to get them off the machine.
#
# USAGE
#   NB_DIR=~/.agent-notebook/notebooks ./nb-backup.sh
#   # cron, daily at 03:10:
#   10 3 * * * NB_DIR=$HOME/.agent-notebook/notebooks /path/to/nb-backup.sh \
#                >> $HOME/.agent-notebook/notebooks/.nb-backup.cron.log 2>&1
#
# PORTABILITY
#   Bash + git only. Runs on Linux, macOS, WSL, and Git Bash on Windows. It
#   avoids GNU-only flags (uses `wc -c`, not stat's byte-size flag) and runs
#   WITHOUT the single-instance lock where `flock` is absent (macOS) rather than
#   wedging. On native Windows without Git Bash, schedule `git -C <dir> push`
#   directly — see docs/harness-setup.md#windows.
#
# ENV
#   NB_DIR                   notebook repo (default ~/.agent-notebook/notebooks).
#                            A project's own notebook (~/.agent-notebook/projects/<name>/,
#                            `nb place`) is not covered: run this once per folder with
#                            NB_DIR set to it.
#   NB_BACKUP_PUSH_TIMEOUT   seconds (or any `timeout` duration, e.g. 5m) to cap
#                            the push so a hung credential/askpass prompt can't
#                            hold the lock forever; "0" disables the cap. Needs
#                            `timeout` (GNU/coreutils); default 300. An
#                            unrecognised value (e.g. "5min") is rejected with a
#                            logged config error and falls back to the default,
#                            so a typo can't turn every run into a push failure.
#   NB_BACKUP_GIT_LOCK_WAIT  seconds to wait for .nb-git.lock before skipping
#                            the straggler commit (default 12).
#   NB_BACKUP_DIGEST         "0" disables writing the plain-English 24h postcard
#                            $NB_DIR/.nb-digest.txt after backup (default enabled).
#   NB_BACKUP_LOCK           explicit lock file path override (default uses
#                            ${XDG_RUNTIME_DIR:-$NB_DIR}/.nb-backup.lock).
#   NB_BACKUP_PRINT_DIGEST   "1" prints the postcard to stdout even on healthy
#                            non-TTY cron runs (default off).
# LOGS
#   $NB_DIR/.nb-backup.log  (rotated at ~1 MB)
#   $NB_DIR/.nb-backup.status  (one-line TSV receipt of last commit/push outcome)
#   $NB_DIR/.nb-digest.txt     (plain-English 24h postcard, gitignored)
# GIT LOCK
#   The straggler `git add`/`git commit` runs under $NB_DIR/.nb-git.lock — the
#   same mkdir-dir lock nb-git-wrapper.mjs (withGitLock) takes around its commit
#   — so a backup commit can't collide with a live wrapper commit on
#   .git/index.lock. Waits up to 12 s; reclaims a lock older than 95 s (crashed
#   holder), mirroring the wrapper. If the lock stays held, the commit is skipped
#   this run (stragglers are picked up next run); the push still happens.
# LOCK
#   ${XDG_RUNTIME_DIR:-$NB_DIR}/.nb-backup.lock  (prevents overlapping runs where
#   flock exists). User-scoped on purpose: a fixed world-writable /tmp path lets
#   any other user on a shared host squat or symlink-attack it (CWE-377).

set -uo pipefail

# Scrub inherited GIT_* vars that pin git to another repo/worktree/index
# (mirrors NESTED_GIT_ENV_VARS in examples/nb-git-wrapper.mjs, issue #652).
unset GIT_ALTERNATE_OBJECT_DIRECTORIES \
    GIT_CEILING_DIRECTORIES \
    GIT_COMMON_DIR \
    GIT_CONFIG \
    GIT_CONFIG_COUNT \
    GIT_CONFIG_PARAMETERS \
    GIT_DIR \
    GIT_GLOB_PATHSPECS \
    GIT_ICASE_PATHSPECS \
    GIT_INDEX_FILE \
    GIT_LITERAL_PATHSPECS \
    GIT_NOGLOB_PATHSPECS \
    GIT_OBJECT_DIRECTORY \
    GIT_PREFIX \
    GIT_WORK_TREE

# A leading `~` / `~/` in NB_DIR is expanded here, exactly like the package does (issue #334):
# a value set where no shell expands it (settings.json env, systemd, cron) would otherwise
# create a literal `~` directory in the current project. `~user/...` is left alone.
case "${NB_DIR:-}" in
  "~") NB_DIR="$HOME" ;;
  "~/"*) NB_DIR="$HOME/${NB_DIR#\~/}" ;;
esac
NB_DIR="${NB_DIR:-${HOME}/.kookr/notebooks}"

if [ ! -e "${NB_DIR}/.git" ]; then
    echo "nb-backup: ${NB_DIR} is not a git repo — nothing to back up." >&2
    echo "           Set it up once:  (cd \"${NB_DIR}\" && git init && git remote add origin <url>)" >&2
    exit 0
fi

# Canonicalize NB_DIR before constructing LOG_FILE/LOCK_FILE/GIT_LOCK so a
# relative NB_DIR still resolves cleanly after `cd "$NB_DIR"` (issue #651).
NB_DIR="$(CDPATH='' cd -- "$NB_DIR" && pwd)" || {
    echo "nb-backup: cannot access ${NB_DIR}" >&2
    exit 1
}

LOG_FILE="${NB_DIR}/.nb-backup.log"
STATUS_FILE="${NB_DIR}/.nb-backup.status"
STATUS_ENABLED=0
STATUS_WRITTEN=0
COMMIT_FAILED=0
PUSH_FAILED=0
STATUS_COMMIT_RC=0
STATUS_PUSH_RC=0
# Keep the lock in a user-owned, non-shared location so it can't collide with or
# be squatted/symlink-attacked by another user on a multi-user host (CWE-377).
# Prefer the per-user runtime dir (0700, private); else the user-owned NB_DIR,
# where `.nb-backup.*` is already gitignored by the recipe so the lock never gets
# committed. Both avoid the old fixed world-writable /tmp path. Fall back to
# NB_DIR too when XDG_RUNTIME_DIR is set but not a writable directory — otherwise
# `exec 9>` below would fail and the run would silently skip itself.
LOCK_DIR="${XDG_RUNTIME_DIR:-${NB_DIR}}"
[ -d "$LOCK_DIR" ] && [ -w "$LOCK_DIR" ] || LOCK_DIR="${NB_DIR}"
LOCK_FILE="${NB_BACKUP_LOCK:-${LOCK_DIR}/.nb-backup.lock}"
TIMESTAMP="$(date -Iseconds 2>/dev/null || date)"
DATESTAMP="$(date -I 2>/dev/null || date +%Y-%m-%d)"

check_log_file() {
    if [ -L "$LOG_FILE" ] || { [ -e "$LOG_FILE" ] && [ ! -f "$LOG_FILE" ]; }; then
        echo "nb-backup: refusing to write log ${LOG_FILE} (symlink or non-regular file)" >&2
        exit 1
    fi
}
check_log_file

log() {
    if [ -L "$LOG_FILE" ] || { [ -e "$LOG_FILE" ] && [ ! -f "$LOG_FILE" ]; }; then
        echo "nb-backup: refusing to write log ${LOG_FILE} (symlink or non-regular file)" >&2
        return 1
    fi
    printf "[%s] %s\n" "$TIMESTAMP" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

# Ignore patterns for this script's OWN transient files — kept in sync with the
# git-versioning recipe (docs/harness-setup.md#git-versioning). They cover the
# backup/cron log, status receipt, and NB_DIR-fallback lock (.nb-backup.*), the
# nightly postcard (.nb-digest.txt), the CLI usage log and lock, temp files, and
# retrospective dotfiles.
GITIGNORE_PATTERNS=('.nb-usage.log*' '.nb.lock' '*.tmp' '.retro-*' '.nb-backup.*' '.nb-digest.txt')

# Seed (or top up) NB_DIR's .gitignore so the straggler `git add -A` below never
# sweeps this script's own LOG_FILE — which lives in NB_DIR — or the usage log,
# locks, temp, and retro dotfiles into history. Without it, a store set up
# WITHOUT the git-versioning recipe (hence no .gitignore) commits .nb-backup.log
# on every run: the log line the PREVIOUS run just wrote. The job would then
# never be the idempotent no-op its header promises and would endlessly churn
# "nb-backup <date>" commits carrying only its own log. We append only the
# patterns not already present, so a user's custom .gitignore is preserved, and
# the whole thing is best-effort — a write failure must never abort the backup.
ensure_gitignore() {
    local gi='.gitignore' pat
    local -a missing=()
    if [ -L "$gi" ]; then
        log "skipping .gitignore update: .gitignore is a symlink"
        return 0
    fi
    if [ -e "$gi" ] && [ ! -f "$gi" ]; then
        log "skipping .gitignore update: .gitignore is not a regular file"
        return 0
    fi
    for pat in "${GITIGNORE_PATTERNS[@]}"; do
        if [ ! -f "$gi" ] || ! tr -d '\r' < "$gi" | grep -qxF -- "$pat" 2>/dev/null; then
            missing+=("$pat")
        fi
    done
    [ "${#missing[@]}" -eq 0 ] && return 0
    if [ ! -e "$gi" ] && [ ! -L "$gi" ]; then
        if ( set -C; printf '%s\n' "${missing[@]}" > "$gi" ) 2>>"$LOG_FILE"; then
            log "seeded .gitignore pattern(s): ${missing[*]}"
        fi
        return 0
    fi
    # Re-check right before appending so a symlink is never followed.
    if [ -L "$gi" ] || [ ! -f "$gi" ]; then
        log "skipping .gitignore update: .gitignore is not a regular file"
        return 0
    fi
    # If the file exists and its last line lacks a trailing newline, our first
    # appended pattern would glue onto it — add the separator first.
    if [ -s "$gi" ] && [ -n "$(tail -c1 "$gi" 2>/dev/null)" ]; then
        printf '\n' >> "$gi" 2>>"$LOG_FILE" || true
    fi
    if printf '%s\n' "${missing[@]}" >> "$gi" 2>>"$LOG_FILE"; then
        log "seeded .gitignore pattern(s): ${missing[*]}"
    fi
}

check_lock_file() {
    if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; }; then
        log "cannot open lock file ${LOCK_FILE} (symlink or non-regular file)"
        echo "nb-backup: refusing to open lock file ${LOCK_FILE} (symlink or non-regular file)" >&2
        exit 1
    fi
}

# Single-instance lock (non-blocking). `flock` is util-linux-only; where it is
# absent, run WITHOUT the lock rather than treating a missing command as locked.
LOCK_FD9_PREOPENED=0
if [ "${_BACKUP_LOCK_FD9:-}" = "1" ]; then
    unset _BACKUP_LOCK_FD9
    LOCK_FD9_PREOPENED=1
fi
if command -v flock >/dev/null 2>&1; then
    if [ "$LOCK_FD9_PREOPENED" -eq 0 ]; then
        check_lock_file
        # Prefer opening LOCK_FILE with O_NOFOLLOW via python3 and re-execing
        # with fd 9 inherited so a dangling symlink swapped after check_lock_file
        # fails at the syscall boundary instead of creating a target via O_CREAT
        # (#719). Keep the pure-bash guard as fallback where python3 or
        # O_NOFOLLOW is unavailable.
        SCRIPT_SELF="${BASH_SOURCE[0]:-}"
        if [ -n "$SCRIPT_SELF" ] && [ -f "$SCRIPT_SELF" ] && [ -r "$SCRIPT_SELF" ] \
            && command -v python3 >/dev/null 2>&1 \
            && python3 -I -c 'import os; raise SystemExit(0 if hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_NONBLOCK") else 1)' 2>/dev/null; then
            BASH_BIN="$(command -v "${BASH:-bash}" 2>/dev/null || command -v bash 2>/dev/null || echo /bin/bash)"
            exec python3 -I -c '
import errno, os, stat, sys
script_path, bash_bin, lock_path, log_path, timestamp = sys.argv[1:6]
rest = sys.argv[6:]
def write_log(msg):
    try:
        lfd = os.open(log_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    except OSError:
        return
    try:
        if stat.S_ISREG(os.fstat(lfd).st_mode):
            os.write(lfd, ("[%s] %s\n" % (timestamp, msg)).encode("utf-8", "replace"))
    except OSError:
        pass
    finally:
        try:
            os.close(lfd)
        except OSError:
            pass
def fail(msg, stderr_msg):
    write_log(msg)
    sys.stderr.write(stderr_msg + "\n")
    sys.exit(1)
try:
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
except OSError as exc:
    refuse = {errno.ELOOP, errno.EISDIR, errno.ENXIO, errno.EOPNOTSUPP}
    for name in ("EMLINK", "EFTYPE"):
        val = getattr(errno, name, None)
        if val is not None:
            refuse.add(val)
    if exc.errno in refuse:
        fail(
            "cannot open lock file %s (symlink or non-regular file)" % lock_path,
            "nb-backup: refusing to open lock file %s (symlink or non-regular file)" % lock_path,
        )
    fail("cannot open lock file %s" % lock_path, "nb-backup: cannot open lock file %s" % lock_path)
try:
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        fail(
            "cannot open lock file %s (symlink or non-regular file)" % lock_path,
            "nb-backup: refusing to open lock file %s (symlink or non-regular file)" % lock_path,
        )
    if fd != 9:
        os.dup2(fd, 9)
        os.close(fd)
    os.set_inheritable(9, True)
except OSError:
    try:
        os.close(fd)
    except OSError:
        pass
    fail("cannot open lock file %s" % lock_path, "nb-backup: cannot open lock file %s" % lock_path)
os.environ["_BACKUP_LOCK_FD9"] = "1"
try:
    os.execv(bash_bin, [bash_bin, "--", script_path] + rest)
except OSError:
    try:
        os.close(9)
    except OSError:
        pass
    fail("cannot open lock file %s" % lock_path, "nb-backup: cannot open lock file %s" % lock_path)
' "$SCRIPT_SELF" "$BASH_BIN" "$LOCK_FILE" "$LOG_FILE" "$TIMESTAMP" ${1+"$@"}
        fi
        # Pure-bash fallback when python3 or O_NOFOLLOW is unavailable.
        # Open O_RDWR (no O_TRUNC) so a check-then-open symlink/FIFO race cannot
        # truncate a target file or block forever, then re-verify path and fd (#704).
        if [ ! -e "$LOCK_FILE" ] && [ ! -L "$LOCK_FILE" ]; then
            ( set -C; : > "$LOCK_FILE" ) 2>/dev/null || true
            check_lock_file
        fi
        if ! exec 9<>"$LOCK_FILE"; then
            log "cannot open lock file ${LOCK_FILE}"
            echo "nb-backup: cannot open lock file ${LOCK_FILE}" >&2
            exit 1
        fi
    elif [ -d /dev/fd ] && [ ! -e /dev/fd/9 ]; then
        log "cannot open lock file ${LOCK_FILE}"
        echo "nb-backup: cannot open lock file ${LOCK_FILE}" >&2
        exit 1
    fi
    if [ -L "$LOCK_FILE" ] || { [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; } || { [ -e /dev/fd/9 ] && [ ! -f /dev/fd/9 ]; }; then
        exec 9>&-
        log "cannot open lock file ${LOCK_FILE} (symlink or non-regular file)"
        echo "nb-backup: refusing to open lock file ${LOCK_FILE} (symlink or non-regular file)" >&2
        exit 1
    fi
    if ! flock -n 9; then
        log "another nb-backup run is in progress; skipping"
        exit 0
    fi
fi

# Rotate the log only while holding the single-instance lock so an overlapping
# run that exits on flock never rotates the active run's log (#687).
check_log_file
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 1048576 ]; then
    mv "$LOG_FILE" "${LOG_FILE}.1" 2>/dev/null || true
fi

cd "$NB_DIR" || { log "cd failed: $NB_DIR"; exit 1; }
STATUS_ENABLED=1

# Take the git-wrapper's `.nb-git.lock` (an atomic mkdir-dir lock) so our
# add/commit never runs concurrently with a wrapper commit — the two otherwise
# share one repo but only each other's private locks, and could collide on
# .git/index.lock (issue #305). Constants and stale-reclaim mirror withGitLock in
# nb-git-wrapper.mjs: wait ~12 s; a lock older than 95 s is a crashed holder's
# (strictly above the worst-case sum of all timed git calls inside the lock).
GIT_LOCK="${NB_DIR}/.nb-git.lock"
GIT_LOCK_WAIT_S="${NB_BACKUP_GIT_LOCK_WAIT:-12}"
case "$GIT_LOCK_WAIT_S" in ''|*[!0-9]*) GIT_LOCK_WAIT_S=12 ;; esac
GIT_LOCK_STALE_S=95
GIT_LOCK_HELD=0
GIT_LOCK_OWNER=""
GIT_LOCK_FAIL=""       # why acquire_git_lock gave up: "busy" | "unwritable"
GIT_LOCK_ELAPSED=0     # seconds actually spent waiting, for the "busy" message
GIT_OP_TIMEOUT=15      # per-op timeout for git add/diff/commit (3×15s = 45s)
GIT_META_TIMEOUT=5     # per-op timeout for metadata git reads (ls-files/rev-parse/config/reset)

HAS_TIMEOUT=0
if command -v timeout >/dev/null 2>&1 && timeout 1 true >/dev/null 2>&1; then
    HAS_TIMEOUT=1
fi

run_git_timed() {
    if [ "$HAS_TIMEOUT" -eq 1 ]; then
        timeout "$GIT_OP_TIMEOUT" git "$@"
    else
        git "$@"
    fi
}

run_git_meta() {
    if [ "$HAS_TIMEOUT" -eq 1 ]; then
        timeout "$GIT_META_TIMEOUT" git "$@"
    else
        git "$@"
    fi
}

rand_hex() {
    local h=""
    if [ -r /dev/urandom ]; then
        h="$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \t\n\r')"
    fi
    if [ -z "$h" ]; then
        h="$(printf '%04x%04x%04x%04x' "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM")"
    fi
    printf '%s\n' "$h"
}

is_real_dir() { [ ! -L "$1" ] && [ -d "$1" ]; }
is_real_file() { [ ! -L "$1" ] && [ -f "$1" ]; }

if stat --version >/dev/null 2>&1 || stat -c %Y / >/dev/null 2>&1; then # portability-ok: detects GNU vs BSD stat
    STAT_FLAVOR="gnu"
else
    STAT_FLAVOR="bsd"
fi
lock_mtime() {
    local v=""
    if [ "$STAT_FLAVOR" = "gnu" ]; then
        v="$(stat -c %Y "$1" 2>/dev/null)" || return 1 # portability-ok: gated on STAT_FLAVOR=gnu
    else
        v="$(stat -f %m "$1" 2>/dev/null)" || return 1
    fi
    case "$v" in ''|*[!0-9]*) return 1 ;; *) printf '%s\n' "$v" ;; esac
}
lock_id() {
    local v=""
    if [ "$STAT_FLAVOR" = "gnu" ]; then
        v="$(stat -c '%d:%i' "$1" 2>/dev/null)" || return 1 # portability-ok: gated on STAT_FLAVOR=gnu
    else
        v="$(stat -f '%d:%i' "$1" 2>/dev/null)" || return 1
    fi
    case "$v" in ''|*[!0-9:]*) return 1 ;; *:*) printf '%s\n' "$v" ;; *) return 1 ;; esac
}
lock_birthtime() {
    local b=""
    if [ "$STAT_FLAVOR" = "gnu" ]; then
        b="$(stat -c %W "$1" 2>/dev/null)" || true # portability-ok: gated on STAT_FLAVOR=gnu
    else
        b="$(stat -f %B "$1" 2>/dev/null)" || true
    fi
    case "$b" in ''|0|-*|*[!0-9]*) printf '0\n' ;; *) printf '%s\n' "$b" ;; esac
}

read_lock_owner() {
    local owner="$1/owner" val=""
    is_real_file "$owner" || return 1
    { IFS= read -r val < "$owner"; } 2>/dev/null || [ -n "$val" ] || return 1
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    [ -n "$val" ] || return 1
    printf '%s\n' "$val"
}

# Write `<lock>/owner` exclusively (noclobber = O_CREAT|O_EXCL, no symlink follow).
# Returns: 0 = ok, 1 = lock vanished or foreign owner present (do NOT hold),
#          2 = ENOSPC/EDQUOT on a real ownerless lock dir (caller tracks empty-owner fallback),
#          3 = other write error (do NOT hold; caller rmdirs only while owner is absent).
write_lock_owner() {
    local lock="$1" token="$2" owner="$1/owner" err=""
    is_real_dir "$lock" || return 1
    if err="$( ( LC_ALL=C; export LC_ALL; set -C; printf '%s' "$token" > "$owner" ) 2>&1 )"; then
        return 0
    fi
    if ! is_real_dir "$lock" || [ -e "$owner" ] || [ -L "$owner" ]; then
        return 1
    fi
    case "$err" in
        *"No space left on device"*|*"Disk quota exceeded"*|*ENOSPC*|*EDQUOT*) return 2 ;;
    esac
    return 3
}

remove_lock_dir() {
    local lock="$1"
    rm -f "${lock}/owner" 2>/dev/null || true
    rmdir "${lock}/reap" 2>/dev/null || true
    rmdir "$lock" 2>/dev/null || true
}

# Release `.nb-git.lock` only if it is still a real directory carrying our own
# `owner` token (issue #624). Serializes on `<lock>/reap` with stale stealers.
release_git_lock() {
    if [ "$GIT_LOCK_HELD" -ne 1 ]; then
        return 0
    fi
    GIT_LOCK_HELD=0
    local token="$GIT_LOCK_OWNER"
    GIT_LOCK_OWNER=""
    if [ -z "$token" ]; then
        # Parity with nb-git-wrapper.mjs (#660, #687): never remove a lock bearing
        # an owner file, and use rmdir (never rm -f owner) so a racing owner survives.
        if is_real_dir "$GIT_LOCK" && [ ! -e "${GIT_LOCK}/owner" ] && [ ! -L "${GIT_LOCK}/owner" ]; then
            rmdir "${GIT_LOCK}/reap" 2>/dev/null || true
            rmdir "$GIT_LOCK" 2>/dev/null || true
        fi
        return 0
    fi
    local reap="${GIT_LOCK}/reap" have_mutex=0 cant_reap=0 absent=0 i=0 cur=""
    while [ "$i" -lt 20 ]; do
        if mkdir "$reap" 2>/dev/null; then
            have_mutex=1
            break
        fi
        if ! is_real_dir "$GIT_LOCK"; then
            return 0
        fi
        if [ ! -e "$reap" ] && [ ! -L "$reap" ]; then
            absent=$((absent + 1))
            if [ "$absent" -ge 3 ]; then
                cant_reap=1
                break
            fi
        else
            absent=0
        fi
        sleep 0.02 2>/dev/null || sleep 1
        i=$((i + 1))
    done
    if [ "$have_mutex" -ne 1 ] && [ "$cant_reap" -ne 1 ]; then
        return 0
    fi
    if is_real_dir "$GIT_LOCK"; then
        cur="$(read_lock_owner "$GIT_LOCK" || true)"
        if [ "$cur" = "$token" ]; then
            remove_lock_dir "$GIT_LOCK"
            have_mutex=0
        fi
    fi
    if [ "$have_mutex" -eq 1 ]; then
        rmdir "$reap" 2>/dev/null || true
    fi
}
count_dirty_files() {
    local count=""
    # GIT_OPTIONAL_LOCKS=0 prevents `git status` from grabbing `.git/index.lock`
    # while running outside `.nb-git.lock` (avoids racing concurrent nb commits).
    count="$(GIT_OPTIONAL_LOCKS=0 run_git_meta status --porcelain 2>/dev/null | wc -l | tr -d '[:space:]')" || true
    case "$count" in ''|*[!0-9]*) count=0 ;; esac
    printf '%s\n' "$count"
}

write_backup_status() {
    local commit_rc="${1:-0}" push_rc="${2:-0}" dirty=0 tmp="" status_ts=""
    if [ -L "$STATUS_FILE" ] || { [ -e "$STATUS_FILE" ] && [ ! -f "$STATUS_FILE" ]; }; then
        log "skipping status receipt: ${STATUS_FILE} is a symlink or non-regular file"
        STATUS_WRITTEN=1
        return 0
    fi
    [[ "$commit_rc" =~ ^-?[0-9]+$ ]] || commit_rc=1
    [[ "$push_rc" =~ ^-?[0-9]+$ ]] || push_rc=1
    status_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '%s' "$TIMESTAMP")"
    dirty="$(count_dirty_files)"
    tmp="$(mktemp "${NB_DIR}/.nb-backup.status.tmp.XXXXXX" 2>/dev/null || true)"
    if [ -z "$tmp" ]; then
        STATUS_WRITTEN=1
        return 0
    fi
    if printf '%s\tcommit_rc=%s\tpush_rc=%s\tdirty=%s\n' "$status_ts" "$commit_rc" "$push_rc" "$dirty" > "$tmp" 2>/dev/null; then
        if [ -L "$STATUS_FILE" ] || { [ -e "$STATUS_FILE" ] && [ ! -f "$STATUS_FILE" ]; }; then
            rm -f "$tmp" 2>/dev/null || true
            log "skipping status receipt: ${STATUS_FILE} is a symlink or non-regular file"
        elif ! mv -f "$tmp" "$STATUS_FILE" 2>/dev/null; then
            rm -f "$tmp" 2>/dev/null || true
        fi
    else
        rm -f "$tmp" 2>/dev/null || true
    fi
    STATUS_WRITTEN=1
}

write_digest() {
    local backup_ok="${1:-1}"
    local digest_opt="${NB_BACKUP_DIGEST:-1}"
    digest_opt="$(printf '%s' "$digest_opt" | tr '[:upper:]' '[:lower:]')"
    case "$digest_opt" in
        0|false|no|off) return 0 ;;
    esac
    if ! command -v node >/dev/null 2>&1; then
        log "digest skipped: node not found"
        return 0
    fi
    local digest_js
    digest_js='
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const [nbDir, datestamp, backupOkArg] = process.argv.slice(1);
const backupOk = backupOkArg === "1";
const digestPath = path.join(nbDir, ".nb-digest.txt");
const DAY_MS = 24 * 60 * 60 * 1000;
const cutoff = Date.now() - DAY_MS;
const MAX_SHELF_BYTES = 2 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;

function stripControls(s) {
  return String(s ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupKey(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function entryId(text) {
  return crypto.createHash("sha1").update(dedupKey(text)).digest("hex").slice(0, 6);
}

function readRegularSafe(file, maxBytes) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const truncated = st.size > maxBytes;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return null;
    const toRead = Math.min(fst.size, maxBytes);
    const start = fst.size > maxBytes ? fst.size - maxBytes : 0;
    const buf = Buffer.alloc(toRead);
    let got = 0;
    while (got < toRead) {
      const n = fs.readSync(fd, buf, got, toRead - got, start + got);
      if (n === 0) break;
      got += n;
    }
    let text = buf.toString("utf-8", 0, got);
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    return { text, truncated, ino: String(fst.ino), dev: String(fst.dev) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function clip(s, max = 72) {
  const cps = [...s];
  return cps.length > max ? cps.slice(0, max - 1).join("") + "…" : s;
}

// 1. Load current entries from *.md shelves (non-recursive, no symlinks).
const entries = new Map();
try {
  for (const d of fs.readdirSync(nbDir, { withFileTypes: true })) {
    if (!d.name.endsWith(".md") || d.name.startsWith(".")) continue;
    const shelf = d.name.slice(0, -3);
    const data = readRegularSafe(path.join(nbDir, d.name), MAX_SHELF_BYTES);
    if (!data) continue;
    const raw = data.text.charCodeAt(0) === 0xfeff ? data.text.slice(1) : data.text;
    let inMeta = true;
    for (const line of raw.split(/\r?\n/)) {
      if (inMeta && /^#[ \t]*[A-Za-z][A-Za-z0-9_-]*:/.test(line)) continue;
      inMeta = false;
      if (line.trim() === "") continue;
      const tab = line.indexOf("\t");
      const score = tab === -1 ? 0 : (Number.parseInt(line.slice(0, tab), 10) || 0);
      const rawText = tab === -1 ? line : line.slice(tab + 1);
      const clean = stripControls(rawText);
      if (!clean) continue;
      const id = entryId(rawText);
      entries.set(id, { id, shelf: stripControls(shelf), score, text: clean });
    }
  }
} catch {}

// 2. Read .nb-usage.log (and .1 if distinct inode).
const live = readRegularSafe(path.join(nbDir, ".nb-usage.log"), MAX_LOG_BYTES);
const prev = readRegularSafe(path.join(nbDir, ".nb-usage.log.1"), MAX_LOG_BYTES);
const logMissing = !live && !prev;
let logTruncated = Boolean((live && live.truncated) || (prev && prev.truncated));
const chunks = [];
if (prev && (!live || prev.ino !== live.ino || prev.dev !== live.dev)) chunks.push(prev.text);
if (live) chunks.push(live.text);

let totalRows = 0;
let oldestTs = Infinity;
let addedCount = 0;
let upVotes = 0;
let downVotes = 0;
let nearDupCount = 0;
const addedIds = new Set();
const downIds = new Set();

for (const chunk of chunks) {
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    totalRows++;
    const cols = line.split("\t");
    const ts = cols[0] || "";
    const command = cols[2] || "";
    const entriesRaw = cols[6] || "";
    const outcome = cols[7] || "";
    const collided = cols[8] || "";
    const note = cols[11] || "";
    const ms = Date.parse(ts);
    if (Number.isNaN(ms)) continue;
    if (ms < oldestTs) oldestTs = ms;
    if (ms < cutoff) continue;

    const ids = entriesRaw ? entriesRaw.split(",").filter(Boolean) : [];
    if (command === "add" && outcome === "accepted") {
      addedCount++;
      for (const id of ids) addedIds.add(id);
    }
    if (outcome === "up") upVotes++;
    if (outcome === "down") {
      downVotes++;
      for (const id of ids) downIds.add(id);
    }
    if (collided !== "" || outcome === "dedup-blocked" || outcome === "move-blocked" || /resembles/i.test(note)) {
      nearDupCount++;
    }
  }
}

const ringShort = !logMissing && (logTruncated || (totalRows >= 5000 && oldestTs > cutoff));
const totalVotes = upVotes + downVotes;

// Line 1: activity summary
let line1;
if (logMissing) {
  line1 = "1. Activity (24h): usage log missing — no lesson or vote counts available.";
} else {
  const shortNote = ringShort ? " (usage log ring may be incomplete)" : "";
  line1 = `1. Activity (24h): ${addedCount} added, ${totalVotes} votes (${upVotes} up, ${downVotes} down)${shortNote}.`;
}

// Line 2: up to 3 top newly helpful lessons (added in window, current score >= 2)
const newlyHelpful = [];
for (const id of addedIds) {
  const e = entries.get(id);
  if (e && e.score >= 2) newlyHelpful.push(e);
}
newlyHelpful.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
const top3 = newlyHelpful.slice(0, 3);
const line2 = top3.length
  ? "2. Newly helpful: " + top3.map((e) => `[+${e.score}] ${e.shelf}: ${clip(e.text)}`).join(" | ")
  : "2. Newly helpful: none yet.";

// Line 3: downvoted lessons in window
const downItems = [];
for (const id of downIds) {
  const safeId = stripControls(id).slice(0, 12);
  const e = entries.get(id);
  downItems.push(e ? `[${safeId}] ${e.shelf}: ${clip(e.text)}` : `[${safeId}] (evicted/moved)`);
}
const line3 = downItems.length
  ? "3. Downvoted: " + downItems.join(" | ")
  : "3. Downvoted: none.";

// Line 4: near-duplicates count
const line4 = `4. Near-duplicates flagged: ${nearDupCount}.`;

// Line 5: backup status
const line5 = backupOk
  ? "5. Backup: OK"
  : "5. Backup: INCOMPLETE — see .nb-backup.log";

const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(datestamp) ? datestamp : new Date().toISOString().slice(0, 10);
const postcard = [
  `What your AI learned (${safeDate}):`,
  line1,
  line2,
  line3,
  line4,
  line5,
].join("\n") + "\n";

// Write atomically without following symlinks.
try {
  const existing = fs.lstatSync(digestPath);
  if (!existing.isFile()) process.exit(0);
} catch (err) {
  if (!err || err.code !== "ENOENT") process.exit(0);
}
const tmpPath = path.join(nbDir, `.nb-digest.txt.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
try {
  fs.writeFileSync(tmpPath, postcard, { encoding: "utf-8", flag: "wx", mode: 0o600 });
  try {
    const existing = fs.lstatSync(digestPath);
    if (!existing.isFile()) {
      fs.unlinkSync(tmpPath);
      process.exit(0);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      fs.unlinkSync(tmpPath);
      process.exit(0);
    }
  }
  fs.renameSync(tmpPath, digestPath);
} catch {
  try { fs.unlinkSync(tmpPath); } catch {}
}

if (process.env.NB_BACKUP_PRINT_DIGEST === "1" || (downItems.length > 0 && process.stdout.isTTY)) {
  process.stdout.write(postcard);
}
'
    if [ "$HAS_TIMEOUT" -eq 1 ]; then
        timeout 10 node -e "$digest_js" "$NB_DIR" "$DATESTAMP" "$backup_ok" 2>>"$LOG_FILE" || true
    else
        node -e "$digest_js" "$NB_DIR" "$DATESTAMP" "$backup_ok" 2>>"$LOG_FILE" || true
    fi
}

on_exit() {
    local rc=$?
    release_git_lock
    if [ "$STATUS_ENABLED" -eq 1 ] && [ "$STATUS_WRITTEN" -eq 0 ]; then
        if [ "$rc" -ne 0 ] && [ "$STATUS_COMMIT_RC" -eq 0 ] && [ "$STATUS_PUSH_RC" -eq 0 ]; then
            STATUS_COMMIT_RC="$rc"
        fi
        write_backup_status "$STATUS_COMMIT_RC" "$STATUS_PUSH_RC"
    fi
}
trap on_exit EXIT

# Reclaim a stale `.nb-git.lock` using the same owner-token + `reap`-mutex
# protocol as nb-git-wrapper.mjs and src/notebook.ts (issue #624).
try_steal_stale_git_lock() {
    local lock="$1"
    local observed="" mt="" now="" pre_id="" pre_birth=""
    local reap="${lock}/reap" rm_mt=""
    local cur="" mt2="" id2="" birth2="" aside=""
    observed="$(read_lock_owner "$lock" || true)"
    is_real_dir "$lock" || return 1
    now="$(date +%s)"
    if [ -n "$observed" ]; then
        is_real_file "${lock}/owner" || return 1
        mt="$(lock_mtime "${lock}/owner")"
    else
        mt="$(lock_mtime "$lock")"
    fi
    if [ -z "$mt" ] || [ $((now - mt)) -le "$GIT_LOCK_STALE_S" ]; then
        return 1
    fi
    pre_id="$(lock_id "$lock")"
    pre_birth="$(lock_birthtime "$lock")"
    if ! mkdir "$reap" 2>/dev/null; then
        # Clear an abandoned `reap` left by a crashed stealer/releaser.
        if is_real_dir "$reap"; then
            rm_mt="$(lock_mtime "$reap")"
            if [ -n "$rm_mt" ] && [ $(( $(date +%s) - rm_mt )) -gt "$GIT_LOCK_STALE_S" ]; then
                rmdir "$reap" 2>/dev/null || true
            fi
        fi
        return 1
    fi
    if ! is_real_dir "$lock"; then
        rmdir "$reap" 2>/dev/null || true
        return 1
    fi
    cur="$(read_lock_owner "$lock" || true)"
    if [ "$cur" != "$observed" ]; then
        rmdir "$reap" 2>/dev/null || true
        return 1
    fi
    if [ -n "$observed" ]; then
        if ! is_real_file "${lock}/owner"; then
            rmdir "$reap" 2>/dev/null || true
            return 1
        fi
        mt2="$(lock_mtime "${lock}/owner")"
        if [ -z "$mt2" ] || [ $(( $(date +%s) - mt2 )) -le "$GIT_LOCK_STALE_S" ]; then
            rmdir "$reap" 2>/dev/null || true
            return 1
        fi
    else
        # Ownerless: mkdir(reap) bumped lock mtime, so confirm same dir identity
        # (dev:ino + birthtime equality), still ownerless above, and re-prove age
        # via birthtime (fail safe when birthtime is 0/unsupported; parity with #620, issue #660).
        id2="$(lock_id "$lock" || true)"
        birth2="$(lock_birthtime "$lock")"
        if [ -z "$pre_id" ] || [ "$id2" != "$pre_id" ]; then
            rmdir "$reap" 2>/dev/null || true
            return 1
        fi
        if [ "$pre_birth" -gt 0 ] && [ "$birth2" -gt 0 ] && [ "$birth2" -ne "$pre_birth" ]; then
            rmdir "$reap" 2>/dev/null || true
            return 1
        fi
        if [ "$birth2" -le 0 ] || [ $(( $(date +%s) - birth2 )) -le "$GIT_LOCK_STALE_S" ]; then
            rmdir "$reap" 2>/dev/null || true
            return 1
        fi
    fi
    aside="${lock}.stale.$$.$(rand_hex)"
    if [ ! -e "$aside" ] && [ ! -L "$aside" ] && mv "$lock" "$aside" 2>/dev/null; then
        rm -rf "$aside"
        return 0
    fi
    rmdir "$reap" 2>/dev/null || true
    return 1
}

acquire_git_lock() {
    local waited=0 absent=0 start token wrc
    start="$(date +%s)"
    while :; do
        if mkdir "$GIT_LOCK" 2>/dev/null; then
            token="$$.$(rand_hex)"
            wrc=0
            write_lock_owner "$GIT_LOCK" "$token" || wrc=$?
            if [ "$wrc" -eq 0 ]; then
                GIT_LOCK_OWNER="$token"
                GIT_LOCK_HELD=1
                return 0
            elif [ "$wrc" -eq 2 ]; then
                if is_real_dir "$GIT_LOCK" && [ ! -e "${GIT_LOCK}/owner" ] && [ ! -L "${GIT_LOCK}/owner" ]; then
                    GIT_LOCK_OWNER=""
                    GIT_LOCK_HELD=1
                    return 0
                fi
            elif [ "$wrc" -eq 3 ]; then
                # Remove the freshly created ownerless lock dir only while `owner` is absent
                # so it cannot linger forever on filesystems without birthtime (issue #697).
                if is_real_dir "$GIT_LOCK" && [ ! -e "${GIT_LOCK}/owner" ] && [ ! -L "${GIT_LOCK}/owner" ]; then
                    rmdir "$GIT_LOCK" 2>/dev/null || true
                fi
                GIT_LOCK_FAIL=unwritable
                return 1
            fi
            if [ "$waited" -ge $((GIT_LOCK_WAIT_S * 5)) ]; then
                GIT_LOCK_FAIL=busy
                GIT_LOCK_ELAPSED=$(( $(date +%s) - start ))
                return 1
            fi
            waited=$((waited + 1))
            continue
        fi
        # Symlink or non-directory at GIT_LOCK: never follow, steal, or remove.
        if [ -L "$GIT_LOCK" ] || { [ -e "$GIT_LOCK" ] && [ ! -d "$GIT_LOCK" ]; }; then
            absent=0
        elif [ ! -e "$GIT_LOCK" ]; then
            # mkdir failed but the lock directory is absent. Either the holder
            # released it between our mkdir and this check (a real race — just retry,
            # issue #371), or the store is unwritable and waiting won't help.
            absent=$((absent + 1))
            if [ "$absent" -ge 3 ]; then
                GIT_LOCK_FAIL=unwritable
                return 1
            fi
            sleep 0.05 2>/dev/null || true
            continue
        else
            absent=0
            try_steal_stale_git_lock "$GIT_LOCK" || true
        fi
        if [ "$waited" -ge $((GIT_LOCK_WAIT_S * 5)) ]; then
            GIT_LOCK_FAIL=busy
            GIT_LOCK_ELAPSED=$(( $(date +%s) - start ))
            return 1
        fi
        sleep 0.2 2>/dev/null || sleep 1
        waited=$((waited + 1))
    done
}

# Never stage, commit or push a store that is mid-merge/rebase or holds
# unmerged paths: `git add -A` would mark conflicted files resolved, the
# commit would conclude the merge, and the push would publish conflict
# markers to every other clone (issue #399). Leave everything for a human.
in_progress_reason() {
    local unmerged="" lsrc=0 gp gpath="" grc=0
    unmerged="$(run_git_meta ls-files -u 2>/dev/null)" || lsrc=$?
    if [ "$lsrc" -eq 124 ]; then
        return 2
    fi
    if [ -n "$unmerged" ]; then
        printf '%s\n' "unmerged paths"
        return 0
    fi
    for gp in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
        grc=0
        gpath="$(run_git_meta rev-parse --git-path "$gp" 2>/dev/null)" || grc=$?
        if [ "$grc" -eq 124 ]; then
            return 2
        fi
        [ "$grc" -eq 0 ] || continue
        if [ -n "$gpath" ] && [ -e "$gpath" ]; then
            printf '%s\n' "$gp present"
            return 0
        fi
    done
    return 1
}

# Check before locking too, so a busy/unwritable lock cannot fall through to push.
INP_RC=0
INPROGRESS="$(in_progress_reason)" || INP_RC=$?
if [ "$INP_RC" -eq 0 ]; then
    STATUS_COMMIT_RC=1
    log "MERGE IN PROGRESS (${INPROGRESS}) — resolve it, then rerun; commit and push skipped"
    exit 1
elif [ "$INP_RC" -eq 2 ]; then
    STATUS_COMMIT_RC=124
    log "IN-PROGRESS CHECK TIMED OUT after ${GIT_META_TIMEOUT}s — commit and push skipped"
    exit 1
fi

# 1) Commit any straggler changes (per-change auto-commit may be off). Seed/top
#    up `.gitignore` INSIDE `.nb-git.lock` so we never race with nb-git-wrapper's
#    locked ensureGitignore (issue #624), and so `git add -A` can't sweep the
#    backup log back into history (issue #274).
if acquire_git_lock; then
    INP_RC=0
    INPROGRESS="$(in_progress_reason)" || INP_RC=$?
    if [ "$INP_RC" -eq 0 ]; then
        STATUS_COMMIT_RC=1
        log "MERGE IN PROGRESS (${INPROGRESS}) — resolve it, then rerun; commit and push skipped"
        release_git_lock
        exit 1
    elif [ "$INP_RC" -eq 2 ]; then
        STATUS_COMMIT_RC=124
        log "IN-PROGRESS CHECK TIMED OUT after ${GIT_META_TIMEOUT}s — commit and push skipped"
        release_git_lock
        exit 1
    fi
    check_log_file
    ensure_gitignore
    ADD_RC=0
    # Exclude the transient git lock dir/owner file (and any stale-steal debris)
    # so holding `.nb-git.lock` during `git add -A` never commits `.nb-git.lock/owner`
    # or breaks idempotency on stores whose `.gitignore` predates issue #624.
    run_git_timed add -A -- . ':(exclude).nb-git.lock' ':(exclude).nb-git.lock.stale.*' 2>>"$LOG_FILE" || ADD_RC=$?
    if [ "$ADD_RC" -eq 124 ]; then
        run_git_meta reset -q 2>>"$LOG_FILE" || true
        COMMIT_FAILED=1
        STATUS_COMMIT_RC="$ADD_RC"
        log "ADD TIMED OUT after ${GIT_OP_TIMEOUT}s — commit and push skipped"
        release_git_lock
        exit 1
    elif [ "$ADD_RC" -ne 0 ]; then
        run_git_meta reset -q 2>>"$LOG_FILE" || true
        COMMIT_FAILED=1
        STATUS_COMMIT_RC="$ADD_RC"
        log "ADD FAILED — see log; commit and push skipped"
        release_git_lock
        exit 1
    fi
    DIFF_RC=0
    run_git_timed diff --cached --quiet 2>>"$LOG_FILE" || DIFF_RC=$?
    if [ "$DIFF_RC" -ne 0 ] && [ "$DIFF_RC" -ne 1 ]; then
        run_git_meta reset -q 2>>"$LOG_FILE" || true
        COMMIT_FAILED=1
        STATUS_COMMIT_RC="$DIFF_RC"
        log "DIFF FAILED (exit ${DIFF_RC}) — see log; commit and push skipped"
        release_git_lock
        exit 1
    fi
    if [ "$DIFF_RC" -eq 1 ]; then
        COMMIT_RC=0
        run_git_timed commit --quiet -m "nb-backup ${DATESTAMP}" 2>>"$LOG_FILE" || COMMIT_RC=$?
        if [ "$COMMIT_RC" -eq 0 ]; then
            log "committed straggler changes"
        elif [ "$COMMIT_RC" -eq 124 ]; then
            run_git_meta reset -q 2>>"$LOG_FILE" || true
            COMMIT_FAILED=1
            STATUS_COMMIT_RC=124
            log "COMMIT TIMED OUT after ${GIT_OP_TIMEOUT}s — push skipped"
            release_git_lock
            exit 1
        elif [ -z "$(run_git_meta config user.email 2>/dev/null)" ] || [ -z "$(run_git_meta config user.name 2>/dev/null)" ]; then
            run_git_meta reset -q 2>>"$LOG_FILE" || true
            COMMIT_FAILED=1
            STATUS_COMMIT_RC="$COMMIT_RC"
            # The quick-start versioning setup is `git init` only
            # (docs/harness-setup.md#git-versioning) and never sets a commit
            # identity. On a host with no global user.email/user.name — common in
            # CI images and containers — every commit fails with git's "Please
            # tell me who you are", which swallowed into a bare COMMIT FAILED makes
            # versioning look configured while it silently records nothing (issue
            # #308). Map that specific cause to one actionable line so the operator
            # knows the fix, instead of a cause-less failure.
            log "COMMIT FAILED: no git identity — set user.email and user.name to enable versioning, e.g. git -C \"${NB_DIR}\" config user.email you@example.com && git -C \"${NB_DIR}\" config user.name \"Your Name\""
        else
            run_git_meta reset -q 2>>"$LOG_FILE" || true
            COMMIT_FAILED=1
            STATUS_COMMIT_RC="$COMMIT_RC"
            log "COMMIT FAILED — see log"
        fi
    fi
    release_git_lock
elif [ "$GIT_LOCK_FAIL" = unwritable ]; then
    COMMIT_FAILED=1
    STATUS_COMMIT_RC=1
    log "cannot create git lock ${GIT_LOCK} (notebooks directory not writable?); skipping straggler commit"
else
    COMMIT_FAILED=1
    STATUS_COMMIT_RC=1
    log "git lock ${GIT_LOCK} busy after ${GIT_LOCK_ELAPSED}s; skipping straggler commit (will retry next run)"
fi

# 2) Push. No --force; a rejected push means someone pushed out of band — log
#    and bail so a human resolves it, rather than clobbering remote history.
REMOTES="$(git remote 2>/dev/null)"
# Resolve BRANCH after Step 1 commits using full symbolic-ref (stripped of
# refs/heads/) so an unborn branch yields its real name (#650) and a tag sharing
# the branch name cannot turn it into `heads/<branch>` (#687).
if FULL_REF="$(git symbolic-ref --quiet HEAD 2>/dev/null)" && [ -n "$FULL_REF" ]; then
    case "$FULL_REF" in
        refs/heads/*) BRANCH="${FULL_REF#refs/heads/}" ;;
        *) BRANCH="HEAD" ;;
    esac
else
    BRANCH="HEAD"
fi
# Follow git's push-remote precedence: branch.<branch>.pushRemote, remote.pushDefault,
# branch.<branch>.remote, then `origin`, else the sole remote (#660, #687).
# Check CFG_REMOTE before the empty-REMOTES early return so a URL or path in
# pushRemote/pushDefault still pushes with zero named remotes (#718).
CFG_REMOTE=""
if [ "$BRANCH" != "HEAD" ]; then
    CFG_REMOTE="$(git config --get "branch.${BRANCH}.pushRemote" 2>/dev/null || true)"
fi
[ -n "$CFG_REMOTE" ] || CFG_REMOTE="$(git config --get remote.pushDefault 2>/dev/null || true)"
if [ -z "$CFG_REMOTE" ] && [ "$BRANCH" != "HEAD" ]; then
    CFG_REMOTE="$(git config --get "branch.${BRANCH}.remote" 2>/dev/null || true)"
fi
if [ -z "$CFG_REMOTE" ] && [ -z "$REMOTES" ]; then
    if [ "$COMMIT_FAILED" -eq 1 ]; then
        log "BACKUP INCOMPLETE — commit failed (no git remote configured)"
        write_backup_status "$STATUS_COMMIT_RC" "$STATUS_PUSH_RC"
        write_digest 0
        exit 1
    fi
    log "no git remote configured — commits retained locally, nothing pushed"
    write_backup_status "$STATUS_COMMIT_RC" "$STATUS_PUSH_RC"
    write_digest 1
    exit 0
fi
if [ "$BRANCH" = "HEAD" ]; then
    PUSH_FAILED=1
    STATUS_PUSH_RC=1
    log "DETACHED HEAD — refusing to push HEAD; check out a branch and rerun"
    exit 1
fi
if [ -n "$CFG_REMOTE" ]; then
    REMOTE="$CFG_REMOTE"
elif git remote get-url origin >/dev/null 2>&1; then
    REMOTE="origin"
elif [ "$(printf '%s\n' "$REMOTES" | wc -l | tr -d ' ')" -eq 1 ]; then
    REMOTE="$REMOTES"
else
    PUSH_FAILED=1
    STATUS_PUSH_RC=1
    log "no origin or tracking remote configured for ${BRANCH} — commits retained locally, nothing pushed"
    exit 1
fi

# Fail fast instead of hanging forever on a credential/askpass prompt. This job
# runs unattended (cron) while holding the single-instance lock (fd 9) for its
# whole life, so a push that blocks waiting for an expired credential, an SSH
# passphrase, or an unknown-host confirmation would never release the lock —
# wedging EVERY later run with "another nb-backup run is in progress; skipping"
# and silently disabling the off-the-machine backup this script exists to give.
# Make git/ssh error out (so the run logs, releases the lock, and retries next
# time) rather than wait for input that never comes in a non-interactive job:
#   - GIT_TERMINAL_PROMPT=0 stops git prompting on the terminal for HTTPS creds.
#   - For SSH remotes, BatchMode=yes turns passphrase/password/host-key prompts
#     into an immediate error and ConnectTimeout bounds a stalled TCP connect.
#     Only set GIT_SSH_COMMAND when the user has not, so a custom ssh wrapper wins.
export GIT_TERMINAL_PROMPT=0
if [ -z "${GIT_SSH_COMMAND:-}" ]; then
    export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=30"
fi

# Backstop ceiling on the push for any other way it could stall (a half-open
# connection, a hung credential helper). GNU `timeout` runs the push in its own
# process group and kills the whole group on expiry, so even a lingering
# transport child can't keep holding the lock. `timeout` is GNU/coreutils —
# absent on stock macOS, and on some Git Bash PATHs shadowed by Windows'
# System32 `timeout.exe`, which can't wrap a command — so use it only when it both
# exists AND actually runs a command (`timeout 1 true`); otherwise push unwrapped
# rather than wedge where it is missing. NB_BACKUP_PUSH_TIMEOUT overrides the
# default ("0" disables the wrapper, "5m" for a long haul).
PUSH_TIMEOUT="${NB_BACKUP_PUSH_TIMEOUT:-300}"
# Validate the duration BEFORE handing it to `timeout`. A malformed interval
# (e.g. "5min", "abc") makes `timeout "$PUSH_TIMEOUT" git push` exit 125
# ("invalid time interval") — a failure the push step below logs as the generic
# "PUSH FAILED — will retry next run" on EVERY run, indistinguishable from a real
# transient push error, so one typo silently disables the off-machine backup
# forever (issue #311). Accept the `timeout` DURATION grammar the header
# documents: a number (integer or decimal) with an optional s/m/h/d unit — e.g.
# 300, 5m, 1.5, 0.5s ("0" is valid and disables the wrapper via the guard below).
# On anything else, log a DISTINCT config error — so the operator can tell a typo
# from a genuine push failure — and fall back to the 300 s default so the backup
# keeps running instead of wedging. The pattern lives in a variable because an
# unquoted `[[ =~ ]]` regex with `(...)` is the portable form across bash 3.2+.
PUSH_TIMEOUT_RE='^[0-9]+(\.[0-9]+)?[smhd]?$'
if [[ ! "$PUSH_TIMEOUT" =~ $PUSH_TIMEOUT_RE ]]; then
    log "CONFIG ERROR: NB_BACKUP_PUSH_TIMEOUT='${PUSH_TIMEOUT}' is not a valid timeout duration (expected e.g. 300 or 5m); falling back to 300"
    PUSH_TIMEOUT=300
fi
check_log_file
if [ "$PUSH_TIMEOUT" != "0" ] && [ "$HAS_TIMEOUT" -eq 1 ]; then
    push() { timeout "$PUSH_TIMEOUT" git push --quiet -- "$REMOTE" "refs/heads/${BRANCH}"; }
else
    push() { git push --quiet -- "$REMOTE" "refs/heads/${BRANCH}"; }
fi

PUSH_RC=0
push 2>>"$LOG_FILE" || PUSH_RC=$?
if [ "$PUSH_RC" -ne 0 ]; then
    PUSH_FAILED=1
    STATUS_PUSH_RC="$PUSH_RC"
fi

if [ "$COMMIT_FAILED" -eq 0 ] && [ "$PUSH_FAILED" -eq 0 ]; then
    log "pushed ${BRANCH} OK"
    EXIT_RC=0
    DIGEST_OK=1
elif [ "$COMMIT_FAILED" -eq 1 ] && [ "$PUSH_FAILED" -eq 0 ]; then
    log "BACKUP INCOMPLETE — commit failed (prior commits pushed)"
    EXIT_RC=1
    DIGEST_OK=0
elif [ "$COMMIT_FAILED" -eq 1 ] && [ "$PUSH_FAILED" -eq 1 ]; then
    log "BACKUP INCOMPLETE — commit failed and push failed"
    EXIT_RC=1
    DIGEST_OK=0
else
    log "PUSH FAILED — local commits retained, will retry next run"
    EXIT_RC=1
    DIGEST_OK=0
fi

write_backup_status "$STATUS_COMMIT_RC" "$STATUS_PUSH_RC"
write_digest "$DIGEST_OK"
exit "$EXIT_RC"
