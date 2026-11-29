#!/usr/bin/env bash
# PreToolUse hook on Bash (issue #4316, slice U1). Record only: at `git commit`
# and `gh pr create` it runs `wisdom lookup`, so the lookup log
# (<store>/lookups.jsonl) records what the store would have returned at that
# decision point. It injects nothing into the agent's context and never blocks.
# See wisdom-lookup-record.mjs for the rules.
#
# Gates, all checked here before node starts:
#   - a Kookr task (KOOKR_TASK_ID set);
#   - KOOKR_WISDOM_LOOKUP_RECORD_SKIP=1 turns it off;
#   - the task's own session only: Kookr launches every Claude Code task as an
#     interactive session (CLAUDE_CODE_ENTRYPOINT=cli), while a child
#     `claude -p` started from the task's shell inherits KOOKR_TASK_ID but runs
#     with CLAUDE_CODE_ENTRYPOINT=sdk-cli. Anything other than `cli`, including
#     unset, is skipped (fail closed: no record). CLAUDE_CODE_CHILD_SESSION cannot
#     tell them apart, because Claude Code sets it in the hook environment of
#     top-level sessions too.
#
# Exit 0 always, and nothing on stdout or stderr: node's output goes to
# /dev/null, so no permission decision and no additionalContext can be printed
# even by a bug. Fail-open on missing node.
set -u

[ -n "${KOOKR_TASK_ID:-}" ] || exit 0
[ "${KOOKR_WISDOM_LOOKUP_RECORD_SKIP:-}" = "1" ] && exit 0
[ "${CLAUDE_CODE_ENTRYPOINT:-}" = "cli" ] || exit 0

payload=$(cat)

# Cheap prefilter: both decision points contain one of these words.
case "$payload" in
  *commit*|*create*) ;;
  *) exit 0 ;;
esac

command -v node >/dev/null 2>&1 || exit 0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s' "$payload" | node "$SCRIPT_DIR/wisdom-lookup-record.mjs" >/dev/null 2>&1
exit 0
