/**
 * Shell-contract coverage for scripts/kookr-merge.sh.
 *
 * Zero-check merge eligibility (#2148): on repos with no configured status
 * checks (every PR targeting `main` here), the poll fallback used to spin
 * until KOOKR_MERGE_CHECK_TIMEOUT and exit 3. The fix returns success
 * immediately for a zero-check PR — but ONLY once GitHub confirms
 * mergeStateStatus=CLEAN (or mergeable=MERGEABLE on a gh old enough to omit
 * mergeStateStatus), so a branch-protected repo whose required checks have
 * not yet registered is not merged prematurely.
 *
 * Branch preservation (#3222): paired delivery can still need the source
 * branch after merge. `--preserve-branch` must skip wrapper-owned deletion
 * on both the CLI merge path and the pinned REST fallback, including forks,
 * without skipping review, exact-head pinning, checks, or the post-merge
 * confirmation (CLI: state=MERGED / non-null mergedAt; REST: .merged == true).
 *
 * Never-executed check waiver (#3396): a GitHub Actions billing/quota block
 * "completes" every job as failure in seconds without running the code. That is
 * a non-code blocker, not a failing check. watch_checks reuses the
 * check-verification classifier to tell an EXTERNAL never-executed block from a
 * check that RAN and failed, and waives the former ONLY when the PR records the
 * local gate on the current head (the `local-verified` label AND a local-gate
 * comment with a `local-gate-head-sha:` line equal to the head). executed-red is
 * never waived, and the exact-head independent-review PASS is still required.
 *
 * Acceptance (#2148):
 * - zero checks + CLEAN         → merges immediately, exit 0, no hang
 * - zero checks + BLOCKED→CLEAN → polls, then merges once state settles
 * - zero checks stays BLOCKED   → times out exit 3, never merges
 * - no mergeStateStatus field   → falls back to mergeable (MERGEABLE merges,
 *                                  CONFLICTING never merges; #3813 makes it fail fast)
 * - real checks all green       → merges (existing behavior preserved)
 * - real check failed           → exit 3, never merges (existing behavior)
 *
 * Conflict fail-fast (#3813): a PR GitHub reports as conflicting with its base
 * (mergeable=CONFLICTING / DIRTY) on two consecutive polls exits 3 at once with
 * a rebase instruction instead of polling for up to an hour; UNKNOWN and a
 * single stale CONFLICTING are still polled through. Follow-ups (#3817): the
 * `gh pr checks --watch` fast path is used only once GitHub reports the PR as
 * MERGEABLE, and a conflict read after --watch goes to the poll loop; a single
 * conflict reading defers every other decision (merge, red check, the
 * never-executed waiver) to the next poll.
 *
 * Acceptance (#3222):
 * - CLI and REST paths both pin the exact reviewed commit
 * - preservation omits `--delete-branch` and the source-ref DELETE
 * - REST fallback covers same-repo and fork source branches
 * - default mode still requests deletion
 * - unknown and conflicting options fail before any GitHub request
 */
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  makeStubDir,
  runMerge,
  CLEAN,
  BLOCKED,
  CONFLICTING,
  UNKNOWN,
  PENDING_CONFLICTING,
  REVIEWED_SHA,
  REVIEW_VIEW,
  BRANCH_MODES,
  NE_HEAD,
  BILLING_CHECK_RUNS,
  BILLING_ANNOTATIONS,
  localGateReview,
} from './kookr-merge.test-support.js';

describe('kookr-merge.sh zero-check eligibility (#2148)', () => {
  it('merges immediately when there are no checks and merge state is CLEAN', () => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const { status, stdout, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(stdout).toContain('no status checks reported and merge state is clean');
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not merge on the first look while BLOCKED, then merges once CLEAN', () => {
    // Read 1 (pre-flight) + read 2 (first poll) → BLOCKED (checks still
    // registering), read 3 → CLEAN. The pre-flight consumes the first
    // response, so two BLOCKED reads are needed before one poll iteration
    // observes the not-clean state and logs the wait.
    const dir = makeStubDir({ checksResponses: [BLOCKED, BLOCKED, CLEAN] });
    try {
      const { status, stdout, stderr, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      // Wording-independent proof it did NOT merge on the first (BLOCKED) look:
      // reaching CLEAN required a 3rd read (pre-flight + one waiting poll + the
      // clean poll). A premature merge would have stopped at 1.
      expect(pollCount).toBeGreaterThanOrEqual(3);
      // And the human-facing wait message is emitted.
      expect(stdout + stderr).toContain('no checks yet and merge state not clean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('times out (exit 3) and never merges when merge state stays BLOCKED', () => {
    const dir = makeStubDir({ checksResponses: [BLOCKED] });
    try {
      const { status, stderr, merged } = runMerge(dir, {
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1',
      });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('timed out');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to mergeable=MERGEABLE when mergeStateStatus is absent (old gh)', () => {
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":null,"mergeable":"MERGEABLE"}'],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not merge when mergeStateStatus is absent and mergeable is CONFLICTING', () => {
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":null,"mergeable":"CONFLICTING"}'],
    });
    try {
      const { status, merged } = runMerge(dir, {
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1',
      });
      expect(status).toBe(3);
      expect(merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits through the pre-registration window, then merges once a real check registers and passes', () => {
    // The distinct branch the fix guards: the pre-flight sees zero checks +
    // BLOCKED (checks not registered yet), the loop keeps polling, and once a
    // real check appears and succeeds the poll path (fresh `total`) merges.
    const dir = makeStubDir({
      checksResponses: [
        BLOCKED,
        BLOCKED,
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, stdout, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBeGreaterThanOrEqual(3);
      // It printed the check result, not the zero-check success line.
      expect(stdout).toContain('ci: SUCCESS');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes case: lowercase mergeStateStatus "clean" is still eligible', () => {
    // Guards the ascii_upcase normalization in zero_check_merge_eligible.
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":[],"mergeStateStatus":"clean","mergeable":"mergeable"}'],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when real checks are all green (behavior preserved)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 3 and never merges when a real check failed (behavior preserved)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, stderr, merged } = runMerge(dir);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('ci: FAILURE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a pull request that conflicts with its base fails fast (#3813)', () => {
  // A 5 s interval and a 60 s timeout: failing "in under two poll intervals"
  // is only distinguishable from polling to the timeout with a long interval.
  const slow = {
    KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '5',
    KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '60',
  };

  it('exits 3 within two poll intervals when CONFLICTING is reported twice, naming the base and the rebase step', () => {
    const dir = makeStubDir({ checksResponses: [CONFLICTING], baseRef: 'staging' });
    try {
      const started = Date.now();
      const { status, stderr, merged, pollCount } = runMerge(dir, slow);
      const elapsedMs = Date.now() - started;
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // Load-independent proof: pre-flight + two conflicting polls, then stop.
      expect(pollCount).toBe(3);
      expect(elapsedMs).toBeLessThan(10_000);
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
      expect(stderr).not.toContain('timed out');
      // One clear message: no generic "checks did not pass" line after it.
      expect(stderr).not.toContain('checks did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the same rule while real checks are still pending', () => {
    const dir = makeStubDir({ checksResponses: [PENDING_CONFLICTING], baseRef: 'staging' });
    try {
      const started = Date.now();
      const { status, stderr, merged, pollCount } = runMerge(dir, slow);
      expect(pollCount).toBe(3);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the conflict, not a failed merge, when every check is already green', () => {
    const greenConflicting =
      '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';
    const dir = makeStubDir({ checksResponses: [greenConflicting], baseRef: 'staging' });
    try {
      const { status, stderr, merged, calls } = runMerge(dir);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(calls.some((c) => c.startsWith('pr merge') && !c.includes('--help'))).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges green checks after a single stale conflict reading', () => {
    const green = (state: string, mergeable: string) =>
      `{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"${state}","mergeable":"${mergeable}"}`;
    const dir = makeStubDir({
      checksResponses: [green('UNKNOWN', 'UNKNOWN'), green('DIRTY', 'CONFLICTING'), green('CLEAN', 'MERGEABLE')],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not hand a conflicting PR with checks to gh pr checks --watch', () => {
    // --watch would wait for the checks and never see the conflict; the stub's
    // --watch exits 0, so reaching it would merge.
    const dir = makeStubDir({ checksResponses: [PENDING_CONFLICTING], baseRef: 'staging' });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(calls.some((c) => c.includes('--watch') && !c.includes('--help'))).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when the state is UNKNOWN and then CLEAN', () => {
    const dir = makeStubDir({ checksResponses: [UNKNOWN, UNKNOWN, CLEAN] });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when CONFLICTING is reported once and then CLEAN', () => {
    // Read 1 is the pre-flight; the poll loop sees the conflict once (read 2),
    // then CLEAN (read 3): a stale value right after a retarget.
    const dir = makeStubDir({ checksResponses: [UNKNOWN, CONFLICTING, CLEAN] });
    try {
      const { status, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('needs the conflict on two consecutive polls, not two polls in total', () => {
    const dir = makeStubDir({
      checksResponses: [UNKNOWN, CONFLICTING, UNKNOWN, CONFLICTING, CLEAN],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints a progress line at most once a minute while waiting', () => {
    // A fake `date +%s` that advances 20 s per call, so a few polls span
    // minutes. The wrapper reads the clock twice per poll (about 40 s), so a
    // progress line every poll would mean it ignores the one-minute limit.
    const dir = makeStubDir({
      checksResponses: [BLOCKED, BLOCKED, BLOCKED, BLOCKED, BLOCKED, BLOCKED, CLEAN],
    });
    writeFileSync(
      join(dir, 'date'),
      `#!/usr/bin/env bash
if [ "$*" = "+%s" ]; then
  n=0; [ -f "${dir}/date.count" ] && n=$(cat "${dir}/date.count")
  n=$((n + 1)); printf '%s' "$n" > "${dir}/date.count"
  echo $((1700000000 + n * 20)); exit 0
fi
exec /usr/bin/env -u PATH date "$@"
`,
    );
    chmodSync(join(dir, 'date'), 0o755);
    try {
      const { status, stdout } = runMerge(dir, { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '100000' });
      expect(status).toBe(0);
      const progress = stdout.split('\n').filter((l) => l.includes('still waiting'));
      // Five waiting polls span about 200 s of fake time: at least one progress
      // line, but fewer than one per poll.
      expect(progress.length).toBeGreaterThanOrEqual(1);
      expect(progress.length).toBeLessThan(4);
      expect(progress[0]).toMatch(/still waiting \(\d+s\): no checks yet and merge state not clean/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints the wait reason once instead of once per poll', () => {
    const dir = makeStubDir({ checksResponses: [BLOCKED, BLOCKED, BLOCKED, BLOCKED, CLEAN] });
    try {
      const { status, stdout } = runMerge(dir);
      expect(status).toBe(0);
      expect(stdout.split('no checks yet and merge state not clean').length - 1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each([true, false])('guarded branch policy (modern gh: %s)', (modernGh) => {
  describe.each(BRANCH_MODES)('$name', ({ args, preserve }) => {
    it.each(['owner', 'forker'])('merges the reviewed head with source owner %s', (headOwner) => {
      const dir = makeStubDir({
        checksResponses: [CLEAN],
        reviewJson: REVIEW_VIEW,
        modernGh,
        headOwner,
      });
      try {
        const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, [
          '123', '--repo', 'owner/repo', ...args,
        ]);
        expect(result.status, result.stderr).toBe(0);
        const mergeCalls = result.calls.filter((call) => call.startsWith('pr merge 123'));
        const putCalls = result.calls.filter((call) => call.startsWith('api --method PUT'));
        const deleteCalls = result.calls.filter((call) => call.startsWith('api --method DELETE'));
        if (modernGh) {
          // No --delete-branch on the CLI merge: the branch goes through the API (#3641).
          expect(mergeCalls).toEqual([
            `pr merge 123 --repo owner/repo --squash --match-head-commit ${REVIEWED_SHA}`,
          ]);
          expect(putCalls).toEqual([]);
          expect(result.calls.some((call) => call.includes('--json state,mergedAt'))).toBe(true);
          expect(result.calls.some((call) => /--json merged(?:\s|$)/.test(call))).toBe(false);
        } else {
          expect(mergeCalls).toEqual([]);
          expect(putCalls).toEqual([
            `api --method PUT repos/owner/repo/pulls/123/merge --raw-field sha=${REVIEWED_SHA} --raw-field merge_method=squash`,
          ]);
        }
        // Both paths delete the source ref in the HEAD repo (the fork on a
        // cross-repo PR), and only after the merge call.
        expect(deleteCalls).toEqual(preserve ? [] : [
          `api --method DELETE repos/${headOwner}/repo/git/refs/heads/paired/change`,
        ]);
        if (!preserve) {
          const mergeIndex = result.calls.findIndex(
            (call) => call.startsWith('pr merge 123') || call.startsWith('api --method PUT'),
          );
          const deleteIndex = result.calls.findIndex((call) => call.startsWith('api --method DELETE'));
          expect(deleteIndex).toBeGreaterThan(mergeIndex);
        }
        expect(result.calls.join('\n')).not.toContain('--delete-branch');
        if (preserve) {
          expect(result.stdout).toMatch(/source-branch deletion skipped/i);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(['{"merged":false}', '{}', 'not-json', '{"state":"OPEN","mergedAt":null}'])(
      'rejects an unconfirmed merge: %s',
      (unconfirmed) => {
        const dir = makeStubDir({
          checksResponses: [CLEAN],
          reviewJson: REVIEW_VIEW,
          modernGh,
          mergeResponse: unconfirmed,
          verificationJson: unconfirmed,
        });
        try {
          const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', ...args]);
          expect(result.status).toBe(1);
          expect(result.stderr).toMatch(/did not merge|could not verify/i);
          expect(result.calls.join('\n')).not.toContain('--method DELETE');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it('refuses a merge rejected by GitHub, including a moved head', () => {
      const dir = makeStubDir({
        checksResponses: [CLEAN],
        reviewJson: REVIEW_VIEW,
        modernGh,
        mergeExit: 1,
      });
      try {
        const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', ...args]);
        expect(result.status).toBe(1);
        expect(result.merged).toBe(false);
        expect(result.calls.join('\n')).not.toContain('--method DELETE');
        expect(result.calls.join('\n')).toContain(REVIEWED_SHA);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      {
        name: 'missing independent review',
        reviewJson: { ...REVIEW_VIEW, comments: [] },
        checks: CLEAN,
        status: 4,
      },
      {
        name: 'stale independent review',
        reviewJson: { ...REVIEW_VIEW, commits: [{ oid: 'later-push' }] },
        checks: CLEAN,
        status: 4,
      },
      { name: 'blocked mergeability', reviewJson: REVIEW_VIEW, checks: BLOCKED, status: 3 },
      {
        name: 'failed checks',
        reviewJson: REVIEW_VIEW,
        checks: '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED"}',
        status: 3,
      },
    ])('keeps the gate for $name', ({ reviewJson, checks, status }) => {
      const dir = makeStubDir({ checksResponses: [checks], reviewJson, modernGh });
      try {
        const result = runMerge(dir, {
          KOOKR_MERGE_REQUIRE_REVIEW: '1',
          KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '0',
        }, ['123', ...args]);
        expect(result.status).toBe(status);
        expect(result.merged).toBe(false);
        expect(
          result.calls.some((call) => call.startsWith('pr merge 123') || call.startsWith('api --method')),
        ).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('a conflict seen after the first read still fails fast (#3817)', () => {
  const rollup = (checks: string, state: string, mergeable: string) =>
    `{"statusCheckRollup":[${checks}],"mergeStateStatus":"${state}","mergeable":"${mergeable}"}`;
  const GREEN = '{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}';
  const RUNNING = '{"name":"ci","status":"IN_PROGRESS","conclusion":""}';
  const RED = '{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}';
  const mergeCalls = (calls: string[]) => calls.filter((c) => c.startsWith('pr merge') && !c.includes('--help'));
  const watchCalls = (calls: string[]) => calls.filter((c) => c.includes('--watch') && !c.includes('--help'));

  it('merges when --watch passes and the merge state read after it is clean', () => {
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'BLOCKED', 'MERGEABLE'), rollup(GREEN, 'CLEAN', 'MERGEABLE')],
      watchExit: 0,
    });
    try {
      const { status, merged, calls, pollCount } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(watchCalls(calls)).toHaveLength(1);
      // Pre-flight, then the one read after --watch: no poll loop.
      expect(pollCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with exit 3 when --watch fails, the state after it has no conflict, and no waiver applies', () => {
    const dir = makeStubDir({
      checksResponses: [rollup(RED, 'BLOCKED', 'MERGEABLE')],
      watchExit: 1,
    });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(watchCalls(calls)).toHaveLength(1);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stderr).toContain('gh pr checks --watch reported a check that did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('polls instead of using --watch when GitHub has not computed mergeability yet', () => {
    // --watch ignores mergeability, and the stub's --watch exits 0: reaching it
    // would merge a PR that turns out to conflict.
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'UNKNOWN', 'UNKNOWN'), rollup(RUNNING, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
    });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(watchCalls(calls)).toHaveLength(0);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a conflict that appears while --watch waits, instead of a failed merge', () => {
    // Read 1: pre-flight, mergeable. --watch passes. Then the base moves: every
    // later read is DIRTY.
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'BLOCKED', 'MERGEABLE'), rollup(GREEN, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
    });
    try {
      const { status, stdout, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(watchCalls(calls)).toHaveLength(1);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stdout).toContain('GitHub now reports a conflict with the base branch');
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
      expect(stderr).not.toContain('checks did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges after --watch when the conflict reading was stale', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(RUNNING, 'BLOCKED', 'MERGEABLE'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'CLEAN', 'MERGEABLE'),
      ],
    });
    try {
      const { status, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(watchCalls(calls)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not apply the never-executed waiver on a single conflict reading', () => {
    // Every check "failed" by a billing block and the local gate is recorded, so
    // the waiver would allow the merge, which then fails with exit 1. The
    // conflict is confirmed first instead.
    const dir = makeStubDir({
      checksResponses: [rollup(RED, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, stderr, merged, calls } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stdout).not.toContain('proceeding on the local verification gate');
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the waiver once a single conflict reading clears', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(RED, 'UNKNOWN', 'UNKNOWN'),
        rollup(RED, 'DIRTY', 'CONFLICTING'),
        rollup(RED, 'BLOCKED', 'MERGEABLE'),
      ],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged, pollCount } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBe(3);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says it is confirming a conflict, not that checks are pending, when every check is green', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(GREEN, 'UNKNOWN', 'UNKNOWN'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'CLEAN', 'MERGEABLE'),
      ],
    });
    try {
      const { status, stdout, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('GitHub reports a conflict with the base branch; checking again to confirm');
      expect(stdout).not.toContain('checks pending');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
