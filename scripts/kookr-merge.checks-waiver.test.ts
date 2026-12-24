// Part of the kookr-merge.sh tests; see kookr-merge.test.ts for the overview.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  makeStubDir,
  runMerge,
  CLEAN,
  REVIEW_VIEW,
  BRANCH_MODES,
  NE_HEAD,
  FAILED_ROLLUP,
  BILLING_CHECK_RUNS,
  BILLING_ANNOTATIONS,
  REAL_FAILURE_CHECK_RUNS,
  REAL_FAILURE_ANNOTATIONS,
  FULL_PAGE1_NEVER_EXECUTED,
  PAGE2_REAL_RED,
  localGateComment,
  independentPassComment,
  localGateReview,
} from './kookr-merge.test-support.js';

describe('never-executed check waiver (#3396)', () => {
  it('merges a never-executed billing failure when local-verified + a head-bound local-gate comment are present', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still exits 3 on an executed-red failure even when the local gate is present', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: REAL_FAILURE_CHECK_RUNS,
      annotationsJson: REAL_FAILURE_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // The classifier's verdict is surfaced for the run log.
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when no local gate is recorded', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview({ labels: [], comments: [] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the local-gate comment is bound to a stale head', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Label present, but the local-gate comment binds an earlier push.
      reviewJson: localGateReview({
        comments: [localGateComment('0000000000000000000000000000000000000000')],
      }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // Refused specifically by the head-binding check on a confirmed
      // never-executed classification — not an accidental classifier error path.
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the head-bound local-gate comment comes from a non-collaborator', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Label present and the comment names the current head, but anyone can comment.
      reviewJson: localGateReview({
        comments: [{ ...localGateComment(NE_HEAD), authorAssociation: 'NONE' }],
      }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the local-verified label is missing', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Head-bound comment present, but the label is absent.
      reviewJson: localGateReview({ labels: [] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honours the started_at=null never-executed signal (no billing annotation)', () => {
    // The classifier's other authoritative never-executed signal: GitHub refused
    // to dispatch the job, so started_at is an explicit null — no annotation.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"check_runs":[{"id":333,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:03Z","output":{"annotations_count":0}}]}',
      annotationsJson: '[]',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats an unavailable classifier as a real failure (fails safe to exit 3)', () => {
    // Even with a never-executed-looking rollup and a valid local gate, an
    // inability to classify must never waive — the documented safe direction.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(
        dir,
        { KOOKR_MERGE_CLASSIFIER: join(dir, 'does-not-exist.mjs') },
        ['123', '--repo', 'owner/repo'],
      );
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('check classifier not found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive when a real red hides beyond page 1 of the check runs', () => {
    // Safety: the waiver may only fire once the classifier has seen EVERY run. A
    // full first page (100 never-executed runs) forces pagination; a real
    // executed-red sits on page 2. The classifier must fetch it, see the red,
    // and refuse — never merge on the truncated first page.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: FULL_PAGE1_NEVER_EXECUTED,
      checkRunsPage2Json: PAGE2_REAL_RED,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the check-run fetch is incomplete (total_count unmet)', () => {
    // Fail closed: page 1 is a short page (so the last page) yet advertises
    // total_count=2, so the classifier saw only 1 of 2 runs. A partial view must
    // NOT be waived — an unseen run could be a real red.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":2,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('incomplete check-runs fetch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the check-run set drifts during pagination (TOCTOU)', () => {
    // Fail closed: the count is met, but re-reading page 1 reveals a run id the
    // scan never collected — the set changed under us and a new run could be a
    // real red. A stable count over a changed set must not be trusted.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      // First pass: one never-executed run, count consistent.
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      // Verify pass sees a different run id (a run arrived after the scan).
      checkRunsVerifyJson:
        '{"total_count":1,"check_runs":[{"id":222,"name":"integration","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the verify pass itself is incomplete (later run appears)', () => {
    // Fail closed even when the FIRST pass looked whole: the verify pass now
    // advertises total_count=2 with only one run in hand, so it too must be held
    // to the completeness bar — a run appeared and we did not see it.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      checkRunsVerifyJson:
        '{"total_count":2,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('incomplete check-runs fetch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when a later-page run flips conclusion mid-scan (success -> failure)', () => {
    // Fail closed on the exact TOCTOU where a page-2 run is updated between the
    // two passes: page 1 and the count are unchanged, but the run's conclusion
    // flips. Comparing full set fingerprints (not just page 1 / the count) must
    // catch it — otherwise the first pass's stale `success` would be classified.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: FULL_PAGE1_NEVER_EXECUTED,
      checkRunsPage2Json:
        '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}',
      checkRunsPage2VerifyJson:
        '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"failure","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when a run\'s started_at flips mid-scan (never-executed -> executed-red)', () => {
    // The verdict-comparison must catch a classification-relevant change even
    // when id, status, and conclusion are identical: the same failing run with
    // started_at null (never-executed) vs a timestamp (executed-red). Comparing
    // hand-picked fields would miss started_at; comparing the verdict does not.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      checkRunsVerifyJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive when the combined commit status is a failure', () => {
    // A red legacy commit status is a real executed failure with no billing
    // concept. Even with a billing-blocked check run and the local gate present,
    // a failed combined status must classify executed-red and refuse — the
    // classifier reads the aggregate `state`, so a failed context on any page
    // (not just the first 100) is caught.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      statusJson: '{"state":"failure","total_count":101,"statuses":[{"state":"success","context":"legacy-ci"}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive a check that ran and failed then was re-run into a billing block', () => {
    // filter=all: a rerun keeps the SHA, so the failed original attempt and the
    // never-executed rerun coexist (distinct ids). The executed-red attempt must
    // win — "ran and failed on this head" is never waived by a later billing rerun.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":2,"check_runs":[' +
        // Original attempt: ran for minutes and failed on the code.
        '{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}},' +
        // Rerun: billing-blocked (never executed).
        '{"id":112,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:04Z","output":{"annotations_count":0}}' +
        ']}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes the --watch fast path through the same waiver', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      watchExit: 1,
      reviewJson: localGateReview(),
    });
    try {
      const { status, merged } = runMerge(dir, { GH_HAS_WATCH: '1' }, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still requires the exact-head independent PASS even with a never-executed waiver', () => {
    // Local gate present and the checks never executed — but no independent
    // review verdict. The review gate (which runs first) must still block.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, merged } = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, [
        '123', '--repo', 'owner/repo',
      ]);
      expect(status).toBe(4);
      expect(merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges the issue scenario: independent PASS + local gate + billing block, pinned to the reviewed head', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      modernGh: true,
      reviewJson: localGateReview({
        commits: [{ oid: 'older-commit' }, { oid: NE_HEAD }],
        comments: [independentPassComment(NE_HEAD), localGateComment(NE_HEAD)],
      }),
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      // Exact-head safety preserved: the merge pins the reviewed head.
      expect(result.calls.some((c) => c.includes(`--match-head-commit ${NE_HEAD}`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('branch option validation before any GitHub request', () => {
  it.each([
    { args: ['123', '--unknown-option'], errors: ['--unknown-option'] },
    { args: ['123', '--preserve-branch', '--delete-branch'], errors: ['--preserve-branch', '--delete-branch'] },
    { args: ['123', '--delete-branch', '--preserve-branch'], errors: ['--preserve-branch', '--delete-branch'] },
    { args: ['123', '--', '--unknown-option'], errors: ['--unknown-option'] },
    { args: ['123', '--preserve-branch', '--', '--delete-branch'], errors: ['--delete-branch'] },
    { args: ['123', '--repo', '--preserve-branch'], errors: ['--repo', '--preserve-branch'] },
    { args: ['123', '--repo='], errors: ['--repo'] },
  ])('rejects $args locally', ({ args, errors }) => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const result = runMerge(dir, {}, args);
      expect(result.status).toBe(2);
      for (const error of errors) expect(result.stderr).toContain(error);
      expect(result.calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI merge confirmation uses gh-supported fields (#3403)', () => {
  it('succeeds when state is MERGED even if mergedAt is null', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"MERGED","mergedAt":null}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.calls.some((call) => call.includes('--json state,mergedAt'))).toBe(true);
      expect(result.calls.some((call) => /--json merged(?:\s|$)/.test(call))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('succeeds when mergedAt is set even if state is not MERGED', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"CLOSED","mergedAt":"2026-10-01T12:00:00Z"}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not treat a successful squash-merge as failure just because gh rejects --json merged', () => {
    // The original bug: gh pr view --json merged exits 1 with "Unknown JSON
    // field", so the wrapper printed "could not verify" after gh pr merge had
    // already succeeded. The stub still rejects --json merged like real gh.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"MERGED","mergedAt":"2026-10-01T12:00:00Z"}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('could not verify');
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI merge confirmation', () => {
  it('reports a failed confirmation request without retrying the merge', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh: true,
      verificationExit: 1,
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--preserve-branch']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('could not verify');
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toHaveLength(1);
      expect(result.calls.join('\n')).not.toContain('--method DELETE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(BRANCH_MODES)('respects $name for an explicitly review-disabled manual merge', ({ args, preserve }) => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const result = runMerge(dir, {}, ['123', ...args]);
      expect(result.status).toBe(0);
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toEqual([
        'pr merge 123 --squash',
      ]);
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual(
        preserve ? [] : ['api --method DELETE repos/owner/repo/git/refs/heads/paired/change'],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
