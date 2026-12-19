#!/usr/bin/env bash
# Regression tests for scripts/install-hooks.sh settings registration.
#
# The installer must not print "settings registered" / "Done." and exit 0 when
# it registered nothing (a settings.json that jq rejects, or an empty one).
# Every run uses a scratch HOME under one mktemp directory, so the real
# ~/.claude is never touched.
#
# Run: bash .claude/hooks-tests/install-hooks.test.sh
# Or:  pnpm test:hooks

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
INSTALLER="$REPO_ROOT/scripts/install-hooks.sh"

PASS=0
FAIL=0
FAILED_CASES=()

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/install-hooks-test.XXXXXX")
trap 'rm -rf "$ROOT"' EXIT

ok()  { PASS=$((PASS + 1)); printf '  [OK]   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); FAILED_CASES+=("$1"); printf '  [FAIL] %s\n' "$1"; }
check() {  # check <description> <command...>
  local desc="$1"
  shift
  if "$@"; then ok "$desc"; else bad "$desc"; fi
}

# new_home <name> — fresh scratch HOME with an empty ~/.claude.
new_home() {
  mkdir -p "$ROOT/$1/.claude"
  printf '%s' "$ROOT/$1"
}

# run_installer <home> <args...> — sets RC and OUT; never aborts the test.
run_installer() {
  local home="$1"
  shift
  RC=0
  OUT=$(HOME="$home" bash "$INSTALLER" "$@" 2>&1 </dev/null) || RC=$?
}

no_match() { ! grep -q "$1" <<<"$OUT"; }
has_match() { grep -q "$1" <<<"$OUT"; }
no_temp_left() { [ -z "$(find "$1/.claude" -maxdepth 1 -name 'settings.json.*' -print)" ]; }
# True only when the filter prints "true" (jq -e exits 0 on empty input in 1.6).
jq_ok() { [ "$(jq -r "$@" 2>/dev/null)" = true ]; }
total_entries() { jq '[.hooks[] | length] | add' "$1"; }

printf '== install-hooks.sh ==\n'

# (a) invalid JSON on install: loud failure, file untouched, no temp left over.
H=$(new_home invalid)
S="$H/.claude/settings.json"
printf '{\n  // comment\n  "hooks": {},\n}\n' > "$S"
cp "$S" "$ROOT/invalid.orig"
run_installer "$H"
check "a1: invalid JSON, install exits non-zero" [ "$RC" -ne 0 ]
check "a2: invalid JSON, no 'settings registered' line" no_match 'settings registered'
check "a3: invalid JSON, no 'Done.' line" no_match '^Done\.'
check "a4: invalid JSON, message names the settings file" has_match "$S"
check "a5: invalid JSON, settings bytes unchanged" cmp -s "$S" "$ROOT/invalid.orig"
check "a6: invalid JSON, no temp file left next to settings" no_temp_left "$H"

# (b) 0-byte settings are seeded like a missing file.
H=$(new_home empty)
S="$H/.claude/settings.json"
: > "$S"
run_installer "$H"
check "b1: 0-byte settings, install exits 0" [ "$RC" -eq 0 ]
check "b2: 0-byte settings, result is valid JSON" jq_ok 'type == "object"' "$S"
check "b3: 0-byte settings, hooks registered" \
  jq_ok '(.hooks.PreToolUse | length) > 0 and (.hooks.UserPromptSubmit | length) > 0' "$S"
check "b4: 0-byte settings, no temp file left" no_temp_left "$H"

# (b'') a blank but non-empty settings file makes jq print nothing and exit 0:
# that must fail loudly too, not replace the file with an empty one.
H=$(new_home blank)
S="$H/.claude/settings.json"
printf '\n' > "$S"
cp "$S" "$ROOT/blank.orig"
run_installer "$H"
check "b6: blank settings, install exits non-zero" [ "$RC" -ne 0 ]
check "b7: blank settings, no 'settings registered' line" no_match 'settings registered'
check "b8: blank settings, bytes unchanged" cmp -s "$S" "$ROOT/blank.orig"
check "b9: blank settings, no temp file left" no_temp_left "$H"

# (b') missing settings file is seeded too.
H=$(new_home missing)
S="$H/.claude/settings.json"
run_installer "$H"
check "b5: missing settings, install exits 0 and registers hooks" \
  jq_ok '(.hooks.PreToolUse | length) > 0' "$S"

# (c) a normal run registers; a second run adds no duplicates.
H=$(new_home normal)
S="$H/.claude/settings.json"
printf '{"theme":"dark","hooks":{"Stop":[{"hooks":[{"type":"command","command":"keep-me"}]}]}}\n' > "$S"
run_installer "$H"
check "c1: first run exits 0" [ "$RC" -eq 0 ]
check "c2: first run prints 'settings registered'" has_match 'settings registered'
check "c3: unrelated settings preserved" \
  jq_ok '.theme == "dark" and .hooks.Stop[0].hooks[0].command == "keep-me"' "$S"
first_total=$(total_entries "$S")
run_installer "$H"
check "c4: second run exits 0" [ "$RC" -eq 0 ]
check "c5: second run adds no duplicates" [ "$(total_entries "$S")" = "$first_total" ]

# (d) --uninstall on invalid JSON also fails loudly and leaves the file alone.
H=$(new_home invalid-uninstall)
S="$H/.claude/settings.json"
printf '{"hooks": {"PreToolUse": [,]}}\n' > "$S"
cp "$S" "$ROOT/invalid-uninstall.orig"
run_installer "$H" --uninstall
check "d1: uninstall on invalid JSON exits non-zero" [ "$RC" -ne 0 ]
check "d2: uninstall on invalid JSON, no 'settings unregistered' line" no_match 'settings unregistered'
check "d3: uninstall on invalid JSON, no 'Done.' line" no_match '^Done\.'
check "d4: uninstall on invalid JSON, bytes unchanged" cmp -s "$S" "$ROOT/invalid-uninstall.orig"
check "d5: uninstall on invalid JSON, no temp file left" no_temp_left "$H"

# (d') a normal uninstall removes what install added.
H=$(new_home roundtrip)
S="$H/.claude/settings.json"
run_installer "$H"
run_installer "$H" --uninstall
check "d6: uninstall exits 0" [ "$RC" -eq 0 ]
check "d7: uninstall leaves no registered hook" [ "$(total_entries "$S")" = "0" ]

# (d'') uninstall with a 0-byte settings file has nothing to unregister.
H=$(new_home empty-uninstall)
S="$H/.claude/settings.json"
: > "$S"
run_installer "$H" --uninstall
check "d8: uninstall on 0-byte settings exits 0" [ "$RC" -eq 0 ]
check "d9: uninstall on 0-byte settings, no 'Could not update' line" no_match 'Could not update'

# (e) a symlinked settings file stays a symlink and the target gets the hooks.
H=$(new_home symlink)
mkdir -p "$H/dotfiles"
printf '{"hooks":{}}\n' > "$H/dotfiles/settings.json"
ln -s "../dotfiles/settings.json" "$H/.claude/settings.json"
run_installer "$H"
check "e1: symlinked settings, install exits 0" [ "$RC" -eq 0 ]
check "e2: settings.json is still a symlink" [ -L "$H/.claude/settings.json" ]
check "e3: link target holds the hooks" \
  jq_ok '(.hooks.PreToolUse | length) > 0' "$H/dotfiles/settings.json"
check "e4: no temp file left next to the target" \
  [ -z "$(find "$H/dotfiles" -maxdepth 1 -name 'settings.json.*' -print)" ]

run_installer "$H" --uninstall
check "e5: uninstall on symlinked settings exits 0" [ "$RC" -eq 0 ]
check "e6: settings.json is still a symlink after uninstall" [ -L "$H/.claude/settings.json" ]
check "e7: link target has no registered hook after uninstall" \
  [ "$(total_entries "$H/dotfiles/settings.json")" = "0" ]

# (f) the temp file is created next to the settings file, not in the system
# temp directory: an unusable TMPDIR must not matter.
H=$(new_home tmpdir)
S="$H/.claude/settings.json"
RC=0
OUT=$(HOME="$H" TMPDIR="$ROOT/no-such-tmpdir" bash "$INSTALLER" 2>&1 </dev/null) || RC=$?
check "f1: unusable TMPDIR, install exits 0" [ "$RC" -eq 0 ]
check "f2: unusable TMPDIR, hooks registered" jq_ok '(.hooks.PreToolUse | length) > 0' "$S"

printf '\nResults: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failed cases:\n'
  for c in "${FAILED_CASES[@]}"; do printf '  - %s\n' "$c"; done
  exit 1
fi
