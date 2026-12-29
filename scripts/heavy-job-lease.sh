#!/usr/bin/env bash
# heavy-job-lease.sh — portable host-wide semaphore for heavy gates and GPU jobs (#4617).
#
# Uses POSIX-atomic `mkdir` lock directories (no GNU-only `flock`, bash 3.2 safe
# for macOS and Linux) so at most `KOOKR_HEAVY_JOB_SLOTS` (default: 1) heavy
# jobs run at the same time across all worktrees and tasks on this host.
#
# Modes:
#   1. Standalone wrapper:
#        bash scripts/heavy-job-lease.sh [--label <name>] [--] <cmd> [args...]
#      Acquires a slot (waiting with stderr progress messages naming the current
#      holder), runs `<cmd>` with `KOOKR_HEAVY_JOB_LEASE_HELD=1`, and releases
#      the slot on exit/interrupt/termination.
#   2. Sourced helper (used by `.hooks/pre-push` and `scripts/kookr-merge.sh`):
#        source scripts/heavy-job-lease.sh
#        heavy_job_lease_acquire "pre-push (<branch>)"
#        trap 'heavy_job_lease_release' EXIT INT TERM
#
# Environment variables (documented in docs/reference/environment-variables.md):
#   KOOKR_HEAVY_JOB_SLOTS                 Max concurrent holders (default: 1; 0 disables)
#   KOOKR_HEAVY_JOB_LEASE_DIR             Shared lock dir (default: ~/.kookr/locks/heavy-job)
#   KOOKR_HEAVY_JOB_LEASE_POLL_SECONDS    Poll interval in whole seconds (default: 2)
#   KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS Max wait in seconds (default: 0 = wait forever)
#   KOOKR_HEAVY_JOB_LEASE_LABEL           Default holder label recorded in owner metadata
#   KOOKR_HEAVY_JOB_LEASE_HELD            Set to 1 inside a leased command (re-entrancy guard)

HEAVY_JOB_LEASE_SLOT_DIR=""
HEAVY_JOB_LEASE_EMPTY_SECS=""
HEAVY_JOB_LEASE_META_EMPTY_SECS=""
HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS=""
HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS=15

_heavy_job_pos_int() {
  local raw="$1" fallback="$2"
  case "$raw" in
    ''|*[!0-9]*) printf '%s' "$fallback" ;;
    *)
      if [ "$raw" -ge 1 ]; then printf '%s' "$raw"; else printf '%s' "$fallback"; fi
      ;;
  esac
}

_heavy_job_nonneg_int() {
  local raw="$1" fallback="$2"
  case "$raw" in
    ''|*[!0-9]*) printf '%s' "$fallback" ;;
    *) printf '%s' "$raw" ;;
  esac
}

_heavy_job_lease_dir() {
  if [ -n "${KOOKR_HEAVY_JOB_LEASE_DIR:-}" ]; then
    printf '%s' "$KOOKR_HEAVY_JOB_LEASE_DIR"
  else
    printf '%s' "${HOME:-/tmp}/.kookr/locks/heavy-job"
  fi
}

_heavy_job_read_field() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  sed -n "s/^${key}=//p" "$file" 2>/dev/null | head -n 1
}

_heavy_job_pid_alive() {
  local pid="$1"
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$pid" 2>/dev/null
}

_heavy_job_write_owner() {
  local slot="$1" label="$2" now tmp
  now="$(date +%s)"
  tmp="$slot/owner.tmp.$$"
  {
    printf 'pid=%s\n' "$$"
    printf 'started=%s\n' "$now"
    printf 'started_iso=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'label=%s\n' "$label"
    printf 'task=%s\n' "${KOOKR_TASK_ID:-}"
  } > "$tmp" 2>/dev/null || return 1
  mv -f "$tmp" "$slot/owner" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null || true
    return 1
  }
}

_heavy_job_rm_lockdir() {
  local dir="$1"
  rm -f "$dir/owner" "$dir"/owner.tmp.* 2>/dev/null || true
  rmdir "$dir" 2>/dev/null || true
}

_heavy_job_dir_mtime() {
  local dir="$1" mtime=""
  case "$(uname -s 2>/dev/null || true)" in
    Darwin|FreeBSD|OpenBSD|NetBSD)
      mtime="$(stat -f %m "$dir" 2>/dev/null || true)"
      ;;
    *)
      mtime="$(stat -c %Y "$dir" 2>/dev/null || true)" # portability-ok
      ;;
  esac
  case "$mtime" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf '%s' "$mtime"
}

# Return 0 when lockdir $1 is stale: either its owner PID is dead, or it has no
# owner PID and has persisted for at least HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS.
# Uses portable directory mtime when available; otherwise increments the named
# per-waiter counter variable ($3) by poll ($2).
_heavy_job_lockdir_stale() {
  local dir="$1" poll="$2" counter_var="$3" pid mtime now age prev
  pid="$(_heavy_job_read_field "$dir/owner" pid)"
  if [ -n "$pid" ]; then
    eval "$counter_var=\"\""
    ! _heavy_job_pid_alive "$pid"
    return $?
  fi
  if mtime="$(_heavy_job_dir_mtime "$dir")"; then
    now="$(date +%s)"
    age=$((now - mtime))
    [ "$age" -ge "$HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS" ]
    return $?
  fi
  eval "prev=\"\${$counter_var:-0}\""
  if [ "$prev" -ge "$HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS" ]; then
    eval "$counter_var=\"\""
    return 0
  fi
  eval "$counter_var=\"$((prev + poll))\""
  return 1
}

_heavy_job_acquire_meta_lock() {
  local base="$1" poll="$2" meta="$base/meta.lock" reclaim="$base/meta.reclaim.lock" stale=""
  if mkdir "$meta" 2>/dev/null; then
    HEAVY_JOB_LEASE_META_EMPTY_SECS=""
    HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS=""
    _heavy_job_write_owner "$meta" "reclaim" || true
    return 0
  fi
  [ -d "$meta" ] || {
    mkdir "$meta" 2>/dev/null || return 1
    HEAVY_JOB_LEASE_META_EMPTY_SECS=""
    HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS=""
    _heavy_job_write_owner "$meta" "reclaim" || true
    return 0
  }
  _heavy_job_lockdir_stale "$meta" "$poll" HEAVY_JOB_LEASE_META_EMPTY_SECS || return 1

  # Serialize stale meta.lock reclamation behind an atomic token directory so
  # two waiters seeing the same dead or ownerless meta.lock cannot both remove
  # the winner's newly acquired meta.lock (#4659).
  if ! mkdir "$reclaim" 2>/dev/null; then
    if [ -d "$reclaim" ] && _heavy_job_lockdir_stale "$reclaim" "$poll" HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS; then
      stale="$base/meta.reclaim.stale.$$"
      if mv "$reclaim" "$stale" 2>/dev/null; then
        _heavy_job_rm_lockdir "$stale"
      fi
      mkdir "$reclaim" 2>/dev/null || return 1
    else
      return 1
    fi
  fi
  HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS=""
  _heavy_job_write_owner "$reclaim" "meta-reclaim" || true

  # Re-verify under the reclaim token before moving meta.lock aside.
  if [ -d "$meta" ]; then
    if ! _heavy_job_lockdir_stale "$meta" "$poll" HEAVY_JOB_LEASE_META_EMPTY_SECS; then
      _heavy_job_rm_lockdir "$reclaim"
      return 1
    fi
    stale="$base/meta.stale.$$"
    if mv "$meta" "$stale" 2>/dev/null; then
      _heavy_job_rm_lockdir "$stale"
    else
      _heavy_job_rm_lockdir "$reclaim"
      return 1
    fi
  fi

  if mkdir "$meta" 2>/dev/null; then
    HEAVY_JOB_LEASE_META_EMPTY_SECS=""
    _heavy_job_write_owner "$meta" "reclaim" || true
    _heavy_job_rm_lockdir "$reclaim"
    return 0
  fi
  _heavy_job_rm_lockdir "$reclaim"
  return 1
}

_heavy_job_holder_summary() {
  local base="$1" slots="$2" i=1 slot owner pid label started_iso part out=""
  while [ "$i" -le "$slots" ]; do
    slot="$base/slot-$i.lock"
    if [ -d "$slot" ]; then
      owner="$slot/owner"
      pid="$(_heavy_job_read_field "$owner" pid)"
      label="$(_heavy_job_read_field "$owner" label)"
      started_iso="$(_heavy_job_read_field "$owner" started_iso)"
      part="slot-$i: ${label:-unknown}"
      [ -n "$pid" ] && part="$part (pid $pid" || part="$part (pid ?"
      [ -n "$started_iso" ] && part="$part, since $started_iso)" || part="$part)"
      if [ -n "$out" ]; then out="$out; $part"; else out="$part"; fi
    fi
    i=$((i + 1))
  done
  [ -n "$out" ] && printf '%s' "$out" || printf 'unknown holder'
}

_heavy_job_reclaim_stale() {
  local base="$1" slots="$2" poll="$3" meta="$base/meta.lock" i=1 slot owner pid
  _heavy_job_acquire_meta_lock "$base" "$poll" || return 0

  local saw_empty=0
  while [ "$i" -le "$slots" ]; do
    slot="$base/slot-$i.lock"
    if [ -d "$slot" ]; then
      owner="$slot/owner"
      if [ -f "$owner" ]; then
        pid="$(_heavy_job_read_field "$owner" pid)"
        if [ -n "$pid" ] && ! _heavy_job_pid_alive "$pid"; then
          printf '[heavy-job-lease] reclaiming stale slot-%s from dead pid %s\n' "$i" "$pid" >&2
          _heavy_job_rm_lockdir "$slot"
        fi
      else
        saw_empty=1
        # An empty lock dir may belong to a winner that has not finished writing
        # its owner file yet. Only reclaim after an empty slot persists for 15s.
        if [ "${HEAVY_JOB_LEASE_EMPTY_SECS:-0}" -ge "$HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS" ]; then
          printf '[heavy-job-lease] reclaiming ownerless stale slot-%s\n' "$i" >&2
          _heavy_job_rm_lockdir "$slot"
        fi
      fi
    fi
    i=$((i + 1))
  done
  if [ "$saw_empty" -eq 1 ]; then
    local prev="${HEAVY_JOB_LEASE_EMPTY_SECS:-0}"
    if [ "$prev" -ge "$HEAVY_JOB_LEASE_EMPTY_GRACE_SECONDS" ]; then
      HEAVY_JOB_LEASE_EMPTY_SECS=""
    else
      HEAVY_JOB_LEASE_EMPTY_SECS=$((prev + poll))
    fi
  else
    HEAVY_JOB_LEASE_EMPTY_SECS=""
  fi

  _heavy_job_rm_lockdir "$meta"
}

heavy_job_lease_release() {
  if [ -n "${HEAVY_JOB_LEASE_SLOT_DIR:-}" ]; then
    if [ -d "$HEAVY_JOB_LEASE_SLOT_DIR" ]; then
      local owner_pid
      owner_pid="$(_heavy_job_read_field "$HEAVY_JOB_LEASE_SLOT_DIR/owner" pid)"
      if [ -z "$owner_pid" ] || [ "$owner_pid" = "$$" ]; then
        _heavy_job_rm_lockdir "$HEAVY_JOB_LEASE_SLOT_DIR"
      fi
    fi
    HEAVY_JOB_LEASE_SLOT_DIR=""
    unset KOOKR_HEAVY_JOB_LEASE_HELD
  fi
}

heavy_job_lease_acquire() {
  local label="${1:-${KOOKR_HEAVY_JOB_LEASE_LABEL:-heavy-job}}"
  if [ "${KOOKR_HEAVY_JOB_LEASE_HELD:-}" = "1" ]; then
    return 0
  fi

  local raw_slots="${KOOKR_HEAVY_JOB_SLOTS:-1}"
  if [ "$raw_slots" = "0" ]; then
    return 0
  fi

  local slots poll timeout base start now elapsed waited=0 last_log=0 i slot
  slots="$(_heavy_job_pos_int "$raw_slots" 1)"
  poll="$(_heavy_job_pos_int "${KOOKR_HEAVY_JOB_LEASE_POLL_SECONDS:-2}" 2)"
  timeout="$(_heavy_job_nonneg_int "${KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS:-0}" 0)"
  base="$(_heavy_job_lease_dir)"
  mkdir -p "$base" 2>/dev/null || {
    printf '[heavy-job-lease] warning: cannot create %s; proceeding without lease\n' "$base" >&2
    return 0
  }

  start="$(date +%s)"
  HEAVY_JOB_LEASE_EMPTY_SECS=""
  HEAVY_JOB_LEASE_META_EMPTY_SECS=""
  HEAVY_JOB_LEASE_RECLAIM_EMPTY_SECS=""
  while :; do
    i=1
    while [ "$i" -le "$slots" ]; do
      slot="$base/slot-$i.lock"
      if mkdir "$slot" 2>/dev/null; then
        if ! _heavy_job_write_owner "$slot" "$label"; then
          _heavy_job_rm_lockdir "$slot"
          return 1
        fi
        HEAVY_JOB_LEASE_SLOT_DIR="$slot"
        export KOOKR_HEAVY_JOB_LEASE_HELD=1
        if [ "$waited" -eq 1 ]; then
          elapsed=$(( $(date +%s) - start ))
          printf '[heavy-job-lease] acquired slot-%s for %s after waiting %ss\n' "$i" "$label" "$elapsed" >&2
        fi
        return 0
      fi
      i=$((i + 1))
    done

    _heavy_job_reclaim_stale "$base" "$slots" "$poll"

    now="$(date +%s)"
    elapsed=$((now - start))
    if [ "$timeout" -gt 0 ] && [ "$elapsed" -ge "$timeout" ]; then
      printf '[heavy-job-lease] timed out after %ss waiting for slot for %s (held by %s)\n' \
        "$elapsed" "$label" "$(_heavy_job_holder_summary "$base" "$slots")" >&2
      return 75
    fi

    if [ "$waited" -eq 0 ] || [ $((now - last_log)) -ge 30 ]; then
      if [ "$waited" -eq 0 ]; then
        printf '[heavy-job-lease] waiting for slot for %s (0/%s free; held by %s)\n' \
          "$label" "$slots" "$(_heavy_job_holder_summary "$base" "$slots")" >&2
      else
        printf '[heavy-job-lease] still waiting (%ss) for slot for %s (held by %s)\n' \
          "$elapsed" "$label" "$(_heavy_job_holder_summary "$base" "$slots")" >&2
      fi
      waited=1
      last_log="$now"
    fi

    sleep "$poll"
  done
}

heavy_job_lease_main() {
  local label="${KOOKR_HEAVY_JOB_LEASE_LABEL:-heavy-job}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --label)
        [ "$#" -ge 2 ] || { echo "heavy-job-lease: --label requires a value" >&2; return 2; }
        label="$2"
        shift 2
        ;;
      --label=*)
        label="${1#--label=}"
        shift
        ;;
      --)
        shift
        break
        ;;
      -h|--help)
        echo "Usage: heavy-job-lease.sh [--label <name>] [--] <command> [args...]"
        return 0
        ;;
      *)
        break
        ;;
    esac
  done

  if [ "$#" -eq 0 ]; then
    echo "heavy-job-lease: missing command" >&2
    echo "Usage: heavy-job-lease.sh [--label <name>] [--] <command> [args...]" >&2
    return 2
  fi

  local rc=0
  heavy_job_lease_acquire "$label" || return $?
  trap 'heavy_job_lease_release' EXIT
  trap 'heavy_job_lease_release; exit 130' INT
  trap 'heavy_job_lease_release; exit 143' TERM

  "$@" || rc=$?
  heavy_job_lease_release
  trap - EXIT INT TERM
  return "$rc"
}

if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  heavy_job_lease_main "$@"
fi
