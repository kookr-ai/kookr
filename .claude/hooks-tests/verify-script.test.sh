#!/usr/bin/env bash
# Regression test (#1369): `pnpm verify` runs every lane the `.hooks/pre-push`
# gate runs, in the same relative order.
#
# The previous version of this test diffed verify.sh against a HARDCODED
# lane heredoc, so it passed straight through the drift it was supposed to
# catch (four CI lanes were missing from verify.sh). This version derives the
# expected lanes from the real `.hooks/pre-push` source, so adding a lane to
# the pre-push gate without adding it to verify.sh fails here.

set -euo pipefail

# A plain verify is the subject below; a parent train-mode run (the integration
# train runs this suite inside its own verify) must not leak its mode in.
unset KOOKR_VERIFY_FLAKY_RERUN KOOKR_VITEST_TEST_TIMEOUT_MS

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
VERIFY_SCRIPT="$REPO_ROOT/scripts/verify.sh"
PREPUSH="$REPO_ROOT/.hooks/pre-push"

for f in "$VERIFY_SCRIPT" "$PREPUSH"; do
  if [ ! -f "$f" ]; then
    printf 'FAIL: required file not found at %s\n' "$f" >&2
    exit 1
  fi
done

TMPDIR=$(mktemp -d -t verify-script.XXXXXX)
cleanup() {
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

# Inside a train verify this names the train's own report file, which the
# nested verify.sh runs below must not overwrite (issue #3995).
unset KOOKR_VERIFY_REPORT_FILE

# Stub `pnpm` so running verify.sh just logs each lane instead of executing it.
mkdir -p "$TMPDIR/bin"
cat > "$TMPDIR/bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PNPM_LOG"
if [ "$*" = "${PNPM_FAIL_LANE:-}" ]; then exit 42; fi
exit 0
PNPM
chmod +x "$TMPDIR/bin/pnpm"

PNPM_LOG="$TMPDIR/pnpm.log" PATH="$TMPDIR/bin:$PATH" bash "$VERIFY_SCRIPT" >/dev/null

# verify.sh lanes, in execution order (the stub logs the full arg string; the
# first token is the pnpm script name).
awk '{print $1}' "$TMPDIR/pnpm.log" > "$TMPDIR/verify-lanes"

# pre-push lanes, in source order. Parse idiom-agnostically: ANY `pnpm
# <script>` invocation (not just the current `if ! pnpm <script>; then` form),
# so rewording a gate to `pnpm x || { … }` does not silently drop it from the
# required set. Drop comment lines and the non-lane `install`/`exec`/`run`
# tokens, then dedup preserving first-seen order.
grep -vE '^[[:space:]]*#' "$PREPUSH" \
  | grep -oE 'pnpm (run )?[a-z][a-z0-9:._-]*' \
  | sed -E 's/^pnpm (run )?//' \
  | grep -vxE 'install|exec|run' \
  | awk '!seen[$0]++' \
  > "$TMPDIR/prepush-lanes"

if [ ! -s "$TMPDIR/prepush-lanes" ]; then
  printf 'FAIL: parsed zero lanes from %s — parser or hook layout changed\n' "$PREPUSH" >&2
  exit 1
fi

# Assert every pre-push lane appears in verify.sh as an in-order subsequence,
# so both membership and relative order are enforced.
missing=()
last_line=0
while IFS= read -r lane; do
  [ -z "$lane" ] && continue
  match_line=$(awk -v want="$lane" -v after="$last_line" \
    'NR > after && $0 == want { print NR; exit }' "$TMPDIR/verify-lanes")
  if [ -z "$match_line" ]; then
    missing+=("$lane")
  else
    last_line="$match_line"
  fi
done < "$TMPDIR/prepush-lanes"

if [ "${#missing[@]}" -gt 0 ]; then
  printf 'FAIL: pre-push lanes missing from verify.sh (or out of order):\n' >&2
  printf '  - %s\n' "${missing[@]}" >&2
  printf '%s\n' '--- pre-push lanes (expected subsequence) ---' >&2
  cat "$TMPDIR/prepush-lanes" >&2
  printf '%s\n' '--- verify.sh lanes (actual order) ---' >&2
  cat "$TMPDIR/verify-lanes" >&2
  exit 1
fi

printf 'PASS: verify.sh runs every pre-push lane, in order\n'

# `pnpm exec` lanes are skipped by the script-name parser above, so pin the
# relay and scripts no-emit type-checks explicitly in both files (#4643).
for exec_lane in \
  'exec tsc -p tsconfig.relay.json --noEmit --incremental false' \
  'exec tsc -p tsconfig.scripts.json --noEmit'; do
  if ! grep -Fxq "$exec_lane" "$TMPDIR/pnpm.log"; then
    printf 'FAIL: verify.sh did not run pnpm %s\n' "$exec_lane" >&2
    exit 1
  fi
  if ! grep -Fq "pnpm $exec_lane" "$PREPUSH"; then
    printf 'FAIL: %s does not run pnpm %s\n' "$PREPUSH" "$exec_lane" >&2
    exit 1
  fi
done
printf 'PASS: verify.sh and pre-push both run relay and scripts no-emit type-checks\n'

# A required gate failure must stop verification and preserve its exit status.
status=0
PNPM_LOG="$TMPDIR/failure.log" PNPM_FAIL_LANE=check:faa-gate PATH="$TMPDIR/bin:$PATH" \
  bash "$VERIFY_SCRIPT" >/dev/null || status=$?
if [ "$status" -ne 42 ]; then
  printf 'FAIL: verify.sh did not propagate the FAA gate failure (status=%s)\n' "$status" >&2
  exit 1
fi
if [ "$(tail -n 1 "$TMPDIR/failure.log")" != check:faa-gate ]; then
  printf 'FAIL: verify.sh continued running lanes after the FAA gate failed\n' >&2
  exit 1
fi
printf 'PASS: verify.sh stops on the FAA gate failure\n'

# --- Self-contained integration lane (#3170) --------------------------------
# The unit suite no longer includes the seven self-contained integration
# files. Local verify must run `pnpm test:integration` (and must not run the
# opt-in live-provider sibling). A failure there must stop the script.
if ! grep -Fxq 'test:integration' "$TMPDIR/verify-lanes"; then
  printf 'FAIL: verify.sh does not run pnpm test:integration\n' >&2
  printf '%s\n' '--- verify.sh lanes ---' >&2
  cat "$TMPDIR/verify-lanes" >&2
  exit 1
fi
if grep -Fxq 'test:integration:live' "$TMPDIR/verify-lanes"; then
  printf 'FAIL: verify.sh must not run the opt-in live integration lane\n' >&2
  exit 1
fi
printf 'PASS: verify.sh runs the self-contained integration lane (not live)\n'

status=0
PNPM_LOG="$TMPDIR/integration-failure.log" PNPM_FAIL_LANE=test:integration PATH="$TMPDIR/bin:$PATH" \
  bash "$VERIFY_SCRIPT" >/dev/null || status=$?
if [ "$status" -ne 42 ]; then
  printf 'FAIL: verify.sh did not propagate the integration lane failure (status=%s)\n' "$status" >&2
  exit 1
fi
if [ "$(tail -n 1 "$TMPDIR/integration-failure.log")" != test:integration ]; then
  printf 'FAIL: verify.sh continued running lanes after test:integration failed\n' >&2
  exit 1
fi
printf 'PASS: verify.sh stops on the integration lane failure\n'

# --- Train mode (#3794) -------------------------------------------------------
# KOOKR_VERIFY_FLAKY_RERUN=1 (the integration train) runs independent lanes at
# the same time. It must still run exactly the lanes a plain verify runs, give
# tests the longer train timeout, and fail on any lane's failure.
cat > "$TMPDIR/bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PNPM_LOG"
if [ "$1" = "test" ]; then
  printf '%s\n' "${KOOKR_VITEST_TEST_TIMEOUT_MS:-unset}" > "$PNPM_LOG.timeout"
  sleep 1
  printf 'test-done\n' >> "$PNPM_LOG"
fi
if [ "$*" = "${PNPM_FAIL_LANE:-}" ]; then echo "lane-output-of-$*"; exit 42; fi
exit 0
PNPM
chmod +x "$TMPDIR/bin/pnpm"

PNPM_LOG="$TMPDIR/train.log" KOOKR_VERIFY_FLAKY_RERUN=1 PATH="$TMPDIR/bin:$PATH" \
  bash "$VERIFY_SCRIPT" >/dev/null
if ! diff <(awk '$1 != "test-done" {print $1}' "$TMPDIR/train.log" | sort) <(sort "$TMPDIR/verify-lanes") >/dev/null; then
  printf 'FAIL: train-mode verify does not run the same lanes as a plain verify\n' >&2
  diff <(awk '$1 != "test-done" {print $1}' "$TMPDIR/train.log" | sort) <(sort "$TMPDIR/verify-lanes") >&2 || true
  exit 1
fi
# The root Vitest global teardown reaps every test relay and dtach master on the
# host, so test:integration and test:smoke must start after the unit suite ends.
done_line=$(grep -nx 'test-done' "$TMPDIR/train.log" | cut -d: -f1)
for lane in test:integration test:smoke; do
  lane_line=$(grep -nx "$lane" "$TMPDIR/train.log" | cut -d: -f1)
  if [ -z "$done_line" ] || [ -z "$lane_line" ] || [ "$lane_line" -lt "$done_line" ]; then
    printf 'FAIL: train-mode verify started %s before the unit suite finished\n' "$lane" >&2
    exit 1
  fi
done
if [ "$(cat "$TMPDIR/train.log.timeout")" != 60000 ]; then
  printf 'FAIL: train-mode verify did not give the unit suite the 60 s test timeout\n' >&2
  exit 1
fi
printf 'PASS: train-mode verify runs the same lanes, with the train timeout, integration and smoke after the unit suite\n'

status=0
out=$(PNPM_LOG="$TMPDIR/train-failure.log" PNPM_FAIL_LANE=test:hooks KOOKR_VERIFY_FLAKY_RERUN=1 \
  PATH="$TMPDIR/bin:$PATH" bash "$VERIFY_SCRIPT" 2>&1) || status=$?
if [ "$status" -ne 42 ]; then
  printf 'FAIL: train-mode verify did not propagate a concurrent lane failure (status=%s)\n' "$status" >&2
  exit 1
fi
if grep -Fxq 'test:integration' "$TMPDIR/train-failure.log"; then
  printf 'FAIL: train-mode verify went on to later lanes after a concurrent lane failed\n' >&2
  exit 1
fi
if ! grep -Fxq '[hooks_lane] lane-output-of-test:hooks' <<<"$out"; then
  printf 'FAIL: train-mode verify did not stream the lane output with its lane prefix\n' >&2
  exit 1
fi
if ! grep -Fxq 'lane-output-of-test:hooks' <<<"$(tail -n 3 <<<"$out")"; then
  printf 'FAIL: train-mode verify did not print the failing lane output last\n' >&2
  printf '%s\n' "$out" | tail -n 10 >&2
  exit 1
fi
printf 'PASS: train-mode verify fails on a concurrent lane failure and prints it last\n'

# A static lane failing mid-list stops the static lanes after it (train mode).
status=0
PNPM_LOG="$TMPDIR/train-static.log" PNPM_FAIL_LANE=check:cycles KOOKR_VERIFY_FLAKY_RERUN=1 \
  PATH="$TMPDIR/bin:$PATH" bash "$VERIFY_SCRIPT" >/dev/null 2>&1 || status=$?
if [ "$status" -ne 42 ]; then
  printf 'FAIL: train-mode verify did not propagate a static lane failure (status=%s)\n' "$status" >&2
  exit 1
fi
if grep -Fxq 'validate:skills' "$TMPDIR/train-static.log" || grep -Fxq 'test:integration' "$TMPDIR/train-static.log"; then
  printf 'FAIL: train-mode verify kept running static or later lanes after check:cycles failed\n' >&2
  exit 1
fi
# build:server writes dist/, which spawned tests load: it must finish first.
if [ "$(head -n 1 "$TMPDIR/train.log")" != build:server ]; then
  printf 'FAIL: train-mode verify did not run build:server before the concurrent lanes\n' >&2
  exit 1
fi
printf 'PASS: train-mode verify stops the static lanes on a failure, build:server first\n'
