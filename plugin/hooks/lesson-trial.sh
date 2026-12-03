#!/usr/bin/env bash
# Notebook-lesson trial (UserPromptSubmit, PostToolUse, PostToolUseFailure).
# Inert unless a Kookr task session (KOOKR_TASK_ID) runs while the operator has
# written ~/.kookr/lesson-trial/config.json with "enabled": true; a file named
# OFF in that directory stops it at once. See lesson-trial.mjs and README.md.
#
# Never blocks: exit 0 always, and any failure prints nothing.
set -u

[ -n "${KOOKR_TASK_ID:-}" ] || exit 0
dir="${KOOKR_LESSON_TRIAL_DIR:-${HOME:-}/.kookr/lesson-trial}"
[ -f "$dir/config.json" ] || exit 0
[ -e "$dir/OFF" ] && exit 0
command -v node >/dev/null 2>&1 || exit 0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$SCRIPT_DIR/lesson-trial.mjs" 2>/dev/null
exit 0
