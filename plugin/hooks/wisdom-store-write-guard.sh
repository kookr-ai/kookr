#!/usr/bin/env bash
# PreToolUse guard on Edit|Write|MultiEdit|NotebookEdit and Bash (issue #4316,
# slice M2b). In a Kookr task, denies a direct write inside the private wisdom
# store, so the only writer left is `wisdom apply <entry-file> --approval
# <approval.json>`, which requires an approval record. Reading the store stays
# allowed. See wisdom-store-write-guard.mjs for the rules.
#
# The store is KOOKR_WISDOM_DIR, else WISDOM_DIR, else ~/.kookr/wisdom, the
# precedence of bin/wisdom.js.
#
# hooks.json registers it twice: without an argument for the edit tools (always
# checked in node, because the target path may reach the store through a
# symlink), and with `--bash` for Bash, where a cheap prefilter skips every
# command whose event does not mention the store's name.
#
# Exit 0 always; a denial is JSON on stdout. Off outside a Kookr task
# (KOOKR_TASK_ID unset) and with KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP=1. Fails
# open: a missing node allows the call, and node logs its own crashes to
# ~/.kookr/hook-errors.log.
set -u

[ -n "${KOOKR_TASK_ID:-}" ] || exit 0
[ "${KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP:-}" = "1" ] && exit 0

payload=$(cat)

if [ "${1:-}" = "--bash" ]; then
  # Run node only when the event names the store: the word `wisdom`, or the
  # last path component of the configured store and of its real path. The
  # event's `cwd` is part of the payload, so a session inside the store passes.
  store=""
  for candidate in "${KOOKR_WISDOM_DIR:-}" "${WISDOM_DIR:-}"; do
    case "$candidate" in
      *[![:space:]]*) store=$candidate; break ;;
    esac
  done
  [ -n "$store" ] || store="$HOME/.kookr/wisdom"
  case "$store" in
    "~") store=$HOME ;;
    "~/"*) store="$HOME/${store#"~/"}" ;;
  esac
  real=$(cd -P -- "$store" 2>/dev/null && pwd -P) || real=""
  hit=0
  case "$payload" in
    *wisdom*) hit=1 ;;
  esac
  if [ "$hit" = 0 ]; then
    for name in "$store" "$real"; do
      name=${name%/}
      name=${name##*/}
      [ -n "$name" ] || continue
      case "$payload" in
        *"$name"*) hit=1; break ;;
      esac
    done
  fi
  [ "$hit" = 1 ] || exit 0
fi

command -v node >/dev/null 2>&1 || exit 0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s' "$payload" | node "$SCRIPT_DIR/wisdom-store-write-guard.mjs"
exit 0
