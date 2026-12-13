import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  advisoryFailureReason,
  classifyCheckRuns,
  classifyRun,
  neverExecutedReason,
  workflowRunPassedForJob,
  NEVER_EXECUTED_ANNOTATION_PATTERN,
  EXIT_CODES,
  CLASSIFICATIONS,
} from './check-verification.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(scriptsDir, 'fixtures', 'check-verification');
const CLASSIFIER = join(scriptsDir, 'check-verification.mjs');
const KOOKR_BIN = join(scriptsDir, '..', 'bin', 'kookr.js');

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixturesDir, name), 'utf8'));
}

describe('classifyCheckRuns — recorded gh JSON fixtures', () => {
  it('classifies the real 2026-07-30 lucy #1843 billing outage as never-executed', () => {
    const result = classifyCheckRuns(loadFixture('lucy-1843-billing-failed.check-runs.json'));
    expect(result.classification).toBe(CLASSIFICATIONS.NEVER_EXECUTED);
    expect(result.mergeSafe).toBe(false);
    expect(result.counts.neverExecuted).toBe(3);
    expect(result.counts.executedRed).toBe(0);
    // Every billing-blocked run is caught by its annotation, including the one
    // that "ran" for 10s where a pure duration heuristic would have failed.
    expect(result.runs.every((r) => r.verdict === 'never-executed')).toBe(true);
    expect(result.runs.every((r) => r.reason === 'billing-annotation')).toBe(true);
  });

  it('classifies the real lucy #1844 billing outage as never-executed', () => {
    const result = classifyCheckRuns(loadFixture('lucy-1844-billing-failed.check-runs.json'));
    expect(result.classification).toBe(CLASSIFICATIONS.NEVER_EXECUTED);
    expect(result.counts.neverExecuted).toBe(3);
  });

  it('classifies a genuine executed test failure as executed-red (never merge)', () => {
    const result = classifyCheckRuns(loadFixture('kookr-genuine-executed-failure.check-runs.json'));
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.mergeSafe).toBe(false);
    expect(result.counts.executedRed).toBe(1);
    const macos = result.runs.find((r) => r.name === 'macos');
    expect(macos?.verdict).toBe('executed-red');
    // The green siblings and the skipped `portability` run are all non-blocking
    // (2 success + 1 stt-tests success + 1 skipped = 4).
    expect(result.counts.passed).toBe(4);
  });

  it('classifies an all-green run as executed-green (safe to merge)', () => {
    const result = classifyCheckRuns(loadFixture('lucy-green.check-runs.json'));
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.mergeSafe).toBe(true);
    expect(result.counts.passed).toBe(3);
  });
});

describe('classifyCheckRuns — structural edge cases', () => {
  it('reports none-required when the head SHA has no check runs', () => {
    const result = classifyCheckRuns({ total_count: 0, check_runs: [] });
    expect(result.classification).toBe(CLASSIFICATIONS.NONE_REQUIRED);
    expect(result.mergeSafe).toBe(true);
  });

  it('accepts a bare check-runs array as well as the API envelope', () => {
    const bare = (loadFixture('lucy-green.check-runs.json') as { check_runs: unknown[] }).check_runs;
    expect(classifyCheckRuns(bare).classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
  });

  it('treats a still-running check as pending, outranking never-executed', () => {
    const result = classifyCheckRuns([
      { name: 'billing', status: 'completed', conclusion: 'failure', started_at: null },
      { name: 'slow', status: 'in_progress', conclusion: null },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.PENDING);
  });

  it('lets a real red outrank a pending sibling (executedRed checked before pending)', () => {
    const result = classifyCheckRuns([
      { name: 'slow', status: 'in_progress', conclusion: null },
      {
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-07-30T10:00:00Z',
        completed_at: '2026-07-30T10:02:00Z',
        annotations: [{ message: 'AssertionError: expected 1 to be 2' }],
      },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('classifies a lone null-started_at failure as never-executed end-to-end', () => {
    const result = classifyCheckRuns([
      { name: 'undispatched', status: 'completed', conclusion: 'failure', started_at: null },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.NEVER_EXECUTED);
    expect(result.runs[0].reason).toBe('no-start');
  });

  it('keeps a failure that merely omits started_at as executed-red (not no-start)', () => {
    // A converted commit status / third-party check reports a real failure with
    // no started_at field at all — absent must not be waived like explicit null.
    const result = classifyCheckRuns([
      { name: 'legacy-status', status: 'completed', conclusion: 'failure', annotations: [] },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('lets a real red outrank a never-executed sibling', () => {
    const result = classifyCheckRuns([
      {
        name: 'billing',
        status: 'completed',
        conclusion: 'failure',
        annotations: [{ message: 'The job was not started because recent account payments have failed' }],
      },
      {
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-07-30T10:00:00Z',
        completed_at: '2026-07-30T10:02:00Z',
        annotations: [{ message: 'AssertionError: expected 1 to be 2' }],
      },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('treats cancelled/stale as unresolved rather than red or green', () => {
    const result = classifyCheckRuns([
      { name: 'ok', status: 'completed', conclusion: 'success' },
      { name: 'aborted', status: 'completed', conclusion: 'cancelled' },
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.PENDING);
  });
});

describe('classifyRun — verdict details', () => {
  it('marks a fast failure with zero steps as never-executed', () => {
    const run = {
      name: 'quick',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-07-30T10:00:00Z',
      completed_at: '2026-07-30T10:00:05Z',
      steps: [],
    };
    const { verdict, reason } = classifyRun(run);
    expect(verdict).toBe('never-executed');
    expect(reason).toBe('no-steps-fast');
  });

  it('keeps a zero-steps but SLOW failure as executed-red (duration guard)', () => {
    // The no-steps-fast heuristic is a conjunction: zero steps AND < 15s. A
    // genuine failure that recorded zero steps but ran long must stay red.
    const run = {
      name: 'slow-zero-steps',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-07-30T10:00:00Z',
      completed_at: '2026-07-30T10:00:40Z',
      steps: [],
    };
    expect(classifyRun(run).verdict).toBe('executed-red');
  });

  it('keeps a startup_failure as executed-red even with a null started_at', () => {
    // A workflow that failed to start up is a real defect, not a billing waiver.
    const run = { name: 'bad-yaml', status: 'completed', conclusion: 'startup_failure', started_at: null };
    expect(classifyRun(run).verdict).toBe('executed-red');
    expect(neverExecutedReason(run)).toBeNull();
  });

  it('keeps a fast genuine failure (steps ran) as executed-red', () => {
    const run = {
      name: 'quick-real',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-07-30T10:00:00Z',
      completed_at: '2026-07-30T10:00:05Z',
      steps: [{ name: 'run tests', conclusion: 'failure' }],
      annotations: [{ message: 'Error: 1 test failed' }],
    };
    expect(classifyRun(run).verdict).toBe('executed-red');
  });

  it('does not misread an absent-steps fast failure as never-executed', () => {
    // No `steps` array at all → the zero-steps heuristic must not fire.
    const run = {
      name: 'no-steps-info',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-07-30T10:00:00Z',
      completed_at: '2026-07-30T10:00:03Z',
    };
    expect(classifyRun(run).verdict).toBe('executed-red');
  });

  it('marks a null started_at failure as never-executed', () => {
    expect(neverExecutedReason({ conclusion: 'failure', started_at: null })).toBe('no-start');
  });
});

describe('NEVER_EXECUTED_ANNOTATION_PATTERN', () => {
  it('matches the real billing annotation message', () => {
    expect(
      NEVER_EXECUTED_ANNOTATION_PATTERN.test(
        "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings",
      ),
    ).toBe(true);
  });

  it('does not match a genuine assertion failure message', () => {
    expect(
      NEVER_EXECUTED_ANNOTATION_PATTERN.test("AssertionError: expected undefined to be 'skipped_unsafe'"),
    ).toBe(false);
  });
});

describe('EXIT_CODES', () => {
  it('maps each classification to its merge-gating exit code', () => {
    expect(EXIT_CODES['executed-green']).toBe(0);
    expect(EXIT_CODES['none-required']).toBe(0);
    expect(EXIT_CODES['never-executed']).toBe(10);
    expect(EXIT_CODES['executed-red']).toBe(20);
    expect(EXIT_CODES.pending).toBe(30);
  });
});

// Several attempts of one check on the head SHA (issue #3643). Ids grow with
// creation, so the higher id is the re-run. These runs carry no Actions job
// data (no github-actions slug, no /job/ details_url), so only ids and timing
// decide; Actions jobs also need run_attempt (see the next describe).
describe('classifyCheckRuns — re-runs of the same check', () => {
  const suite = { id: 500 };
  const app = { id: 9426 };
  const failedOnCode = {
    id: 101,
    name: 'unit',
    app,
    check_suite: suite,
    status: 'completed',
    conclusion: 'failure',
    started_at: '2026-11-10T10:00:00Z',
    completed_at: '2026-11-10T10:03:00Z',
    annotations: [{ message: 'AssertionError: expected 1 to be 2' }],
  };
  const passedRerun = {
    id: 102,
    name: 'unit',
    app,
    check_suite: suite,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-10T11:00:00Z',
    completed_at: '2026-11-10T11:03:00Z',
  };
  const billingBlockedRerun = {
    id: 102,
    name: 'unit',
    app,
    check_suite: suite,
    status: 'completed',
    conclusion: 'failure',
    started_at: null,
    completed_at: '2026-11-10T11:00:04Z',
  };
  const runningRerun = {
    id: 102,
    name: 'unit',
    app,
    check_suite: suite,
    status: 'in_progress',
    conclusion: null,
    started_at: '2026-11-10T11:00:00Z',
    completed_at: null,
  };

  it('classifies a stale failure followed by a successful re-run as green', () => {
    const result = classifyCheckRuns({ check_runs: [failedOnCode, passedRerun] });
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.mergeSafe).toBe(true);
    expect(result.runs).toHaveLength(1);
    expect(result.counts.superseded).toBe(1);
  });

  it('decides by creation order (id), not by the order the API lists the runs', () => {
    // The API lists newest first; the earlier failure comes second here.
    expect(classifyCheckRuns([passedRerun, failedOnCode]).classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    // And a failing re-run after a pass is red, whichever order they arrive in.
    const passedFirst = { ...passedRerun, id: 101 };
    const failedLater = { ...failedOnCode, id: 102 };
    expect(classifyCheckRuns([failedLater, passedFirst]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(classifyCheckRuns([passedFirst, failedLater]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('waits on a re-run that is still running', () => {
    expect(classifyCheckRuns([failedOnCode, runningRerun]).classification).toBe(CLASSIFICATIONS.PENDING);
  });

  it('keeps a check that ran and failed red when its re-run never executed', () => {
    const result = classifyCheckRuns([billingBlockedRerun, failedOnCode]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.mergeSafe).toBe(false);
  });

  it('classifies a never-executed attempt followed by a successful re-run as green', () => {
    const blockedFirst = { ...billingBlockedRerun, id: 101, completed_at: '2026-11-10T10:00:04Z' };
    expect(classifyCheckRuns([blockedFirst, passedRerun]).classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
  });

  it('keeps a failure red when a later same-named job overlapped it (sibling, not a re-run)', () => {
    // Two jobs of one workflow run sharing a name: the pass started before the
    // failure finished, so it cannot be a re-run of it.
    const sibling = { ...passedRerun, started_at: '2026-11-10T10:00:00Z', completed_at: '2026-11-10T10:01:00Z' };
    const result = classifyCheckRuns([failedOnCode, sibling]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.superseded).toBe(0);
    // And the hidden red is not turned into a waivable never-executed either.
    const billingElsewhere = { ...billingBlockedRerun, id: 300, name: 'lint', completed_at: '2026-11-10T10:00:04Z' };
    expect(classifyCheckRuns([failedOnCode, sibling, billingElsewhere]).classification).toBe(
      CLASSIFICATIONS.EXECUTED_RED,
    );
  });

  it('keeps a failure red when its re-run was skipped or neutral', () => {
    for (const conclusion of ['skipped', 'neutral']) {
      const rerun = { ...passedRerun, conclusion };
      expect(classifyCheckRuns([failedOnCode, rerun]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    }
  });

  it('does not let a later pass hide a same-named job that is still running', () => {
    const stillRunning = { ...runningRerun, id: 101 };
    const laterPass = { ...passedRerun, id: 102 };
    expect(classifyCheckRuns([stillRunning, laterPass]).classification).toBe(CLASSIFICATIONS.PENDING);
  });

  it('does not let a green in one workflow hide a red of the same name in another', () => {
    const otherWorkflowPass = { ...passedRerun, check_suite: { id: 501 } };
    const result = classifyCheckRuns([failedOnCode, otherWorkflowPass]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.superseded).toBe(0);
  });

  it('never merges runs that have no name', () => {
    const unnamedRed = { ...failedOnCode, name: undefined };
    const unnamedGreen = { ...passedRerun, name: undefined };
    expect(classifyCheckRuns([unnamedRed, unnamedGreen]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });
});

// GitHub Actions jobs (#4029): a later same-named job that started after the
// failure finished is either a re-run (a later attempt of the workflow run) or
// a sibling job of the same attempt (a matrix with a fixed name and
// max-parallel: 1, or jobs chained with needs:). Only run_attempt tells them
// apart; the timing is identical.
describe('classifyCheckRuns — re-runs of a GitHub Actions job', () => {
  const actions = { id: 15368, slug: 'github-actions' };
  const job = (id: number, attempt: number | undefined, conclusion: string, startedAt: string, completedAt: string) => ({
    id,
    name: 'unit',
    app: actions,
    check_suite: { id: 500 },
    details_url: `https://github.com/o/r/actions/runs/77/job/${id}`,
    ...(attempt === undefined ? {} : { run_attempt: attempt }),
    status: 'completed',
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
  });
  const failed = job(101, 1, 'failure', '2026-11-10T10:00:00Z', '2026-11-10T10:03:00Z');

  it('retires a failure when the pass belongs to a later attempt of the workflow run', () => {
    const rerun = job(102, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    const result = classifyCheckRuns([rerun, failed]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.counts.superseded).toBe(1);
  });

  it('keeps a failure red when a same-named job of the same attempt passed after it', () => {
    const sibling = job(102, 1, 'success', '2026-11-10T10:04:00Z', '2026-11-10T10:07:00Z');
    const result = classifyCheckRuns([failed, sibling]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.superseded).toBe(0);
  });

  it('keeps a failure red when either attempt is unknown', () => {
    const unknownLater = job(102, undefined, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    expect(classifyCheckRuns([failed, unknownLater]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    const unknownEarlier = { ...failed, run_attempt: undefined };
    const rerun = job(102, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    expect(classifyCheckRuns([unknownEarlier, rerun]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('treats a run as an Actions job by its github-actions slug alone (no attempts: stays red)', () => {
    const noUrl = (run: ReturnType<typeof job>) => ({ ...run, details_url: undefined, run_attempt: undefined });
    const rerun = job(102, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    expect(classifyCheckRuns([noUrl(failed), noUrl(rerun)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('needs attempts when only one of the two runs is an Actions job', () => {
    // Same app and suite as the Actions job, so both land in one group; only the job markers are missing.
    const plain = (run: ReturnType<typeof job>) => ({ ...run, app: { id: 15368 }, details_url: undefined, run_attempt: undefined });
    const rerun = job(102, undefined, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    expect(classifyCheckRuns([plain(failed), rerun]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    const plainRerun = plain(job(102, undefined, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z'));
    expect(classifyCheckRuns([{ ...failed, run_attempt: undefined }, plainRerun]).classification).toBe(
      CLASSIFICATIONS.EXECUTED_RED,
    );
  });

  it('treats a run as an Actions job by its details_url alone (no attempts: stays red)', () => {
    const noSlug = (run: ReturnType<typeof job>) => ({ ...run, app: { id: 15368 }, run_attempt: undefined });
    const rerun = job(102, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    expect(classifyCheckRuns([noSlug(failed), noSlug(rerun)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });
});

// Same-named jobs of one attempt (#4029): GitHub gives them no identity of
// their own, so a later pass retires a failure only when its attempt re-ran at
// least as many same-named jobs as the failed attempt held.
describe('classifyCheckRuns — same-named jobs across attempts', () => {
  const actions = { id: 15368, slug: 'github-actions' };
  const leg = (id: number, attempt: number | undefined, conclusion: string, startedAt: string, completedAt: string) => ({
    id,
    name: 'test',
    app: actions,
    check_suite: { id: 500 },
    details_url: `https://github.com/o/r/actions/runs/77/job/${id}`,
    ...(attempt === undefined ? {} : { run_attempt: attempt }),
    status: 'completed',
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
  });
  // Attempt 1 of a fixed-name matrix run one leg at a time: leg X fails, leg Y passes.
  const legX1 = leg(101, 1, 'failure', '2026-11-10T10:00:00Z', '2026-11-10T10:03:00Z');
  const legY1 = leg(102, 1, 'success', '2026-11-10T10:04:00Z', '2026-11-10T10:07:00Z');

  it('keeps leg X red when only leg Y was re-run and passed', () => {
    const legY2 = leg(201, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    const result = classifyCheckRuns([legX1, legY1, legY2]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.superseded).toBe(1); // only legY1, a pass, drops out
  });

  it('is green when every leg was re-run and passed', () => {
    const legX2 = leg(201, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    const legY2 = leg(202, 2, 'success', '2026-11-10T11:04:00Z', '2026-11-10T11:07:00Z');
    expect(classifyCheckRuns([legX1, legY1, legX2, legY2]).classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
  });

  it('stays red when a full re-run fails one leg again', () => {
    const legX2 = leg(201, 2, 'failure', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    const legY2 = leg(202, 2, 'success', '2026-11-10T11:04:00Z', '2026-11-10T11:07:00Z');
    expect(classifyCheckRuns([legX1, legY1, legX2, legY2]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('retires nothing when any job of the check has an unknown attempt', () => {
    // Without legY1's attempt, attempt 1 would look like it held one job only.
    const legY2 = leg(201, 2, 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z');
    const result = classifyCheckRuns([legX1, { ...legY1, run_attempt: undefined }, legY2]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });
});

// A workflow that runs again as a new workflow run for the same push or pull
// request (#4029). Recorded shape: kookr-ai/kookr 54fba034's "Anti-drift
// checklist" failed in run 30568807476 (suite 82886998210) and passed in run
// 30569267543 (suite 82888413930) after the PR body was edited.
describe('classifyCheckRuns — a later workflow run of the same workflow', () => {
  const actions = { id: 15368, slug: 'github-actions' };
  type WorkflowRun = { workflow_id?: number; event?: string; head_branch?: string; pull_requests?: unknown[] };
  const prRun: WorkflowRun = {
    workflow_id: 306297989,
    event: 'pull_request',
    head_branch: 'feat',
    pull_requests: [{ number: 1704, base: { ref: 'main' } }],
  };
  const job = (
    id: number,
    runId: number,
    suite: number,
    conclusion: string,
    startedAt: string,
    completedAt: string,
    workflowRun: WorkflowRun | null = prRun,
    attempt = 1,
  ) => ({
    id,
    name: 'Anti-drift checklist',
    app: actions,
    check_suite: { id: suite },
    details_url: `https://github.com/kookr-ai/kookr/actions/runs/${runId}/job/${id}`,
    run_attempt: attempt,
    ...(workflowRun ? { workflow_run: { id: runId, ...workflowRun } } : {}),
    status: 'completed',
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
  });
  const failed = (wr: WorkflowRun | null = prRun) =>
    job(90959964028, 30568807476, 82886998210, 'failure', '2026-07-30T18:04:37Z', '2026-07-30T18:04:52Z', wr);
  const passed = (wr: WorkflowRun | null = prRun) =>
    job(90961527996, 30569267543, 82888413930, 'success', '2026-07-30T18:10:52Z', '2026-07-30T18:11:09Z', wr);

  it('retires the failure when the same workflow passed later for the same pull request', () => {
    const result = classifyCheckRuns([passed(), failed()]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.counts.superseded).toBe(1);
  });

  it('retires the failure when the same workflow passed later for the same branch push', () => {
    const push = { workflow_id: 306297989, event: 'push', head_branch: 'feat', pull_requests: [] };
    expect(classifyCheckRuns([failed(push), passed(push)]).classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
  });

  it('keeps the failure red when the workflow run is unknown (each suite is its own check)', () => {
    expect(classifyCheckRuns([failed(null), passed(null)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(classifyCheckRuns([failed(), passed(null)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('keeps runs of different workflows, events, branches or pull requests apart', () => {
    const variants: WorkflowRun[] = [
      { ...prRun, workflow_id: 1 },
      { ...prRun, event: 'push' },
      { ...prRun, pull_requests: [{ number: 1705, base: { ref: 'main' } }] },
      { ...prRun, pull_requests: [{ number: 1704, base: { ref: 'staging' } }] },
    ];
    for (const variant of variants) {
      expect(classifyCheckRuns([failed(), passed(variant)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    }
    const push = (branch: string) => ({ workflow_id: 306297989, event: 'push', head_branch: branch, pull_requests: [] });
    expect(classifyCheckRuns([failed(push('main')), passed(push('other'))]).classification).toBe(
      CLASSIFICATIONS.EXECUTED_RED,
    );
  });

  it('does not join runs whose identity is ambiguous', () => {
    const variants: WorkflowRun[] = [
      // dynamic runs (Dependabot, CodeQL) share one workflow id and event yet check different things
      { workflow_id: 272896356, event: 'dynamic', head_branch: 'main', pull_requests: [] },
      { ...prRun, event: 'workflow_dispatch' },
      { ...prRun, pull_requests: [] }, // a fork's run lists no pull request
      {
        ...prRun,
        pull_requests: [
          { number: 1704, base: { ref: 'main' } },
          { number: 1705, base: { ref: 'staging' } },
        ],
      },
      { ...prRun, workflow_id: undefined },
      { workflow_id: 306297989, event: 'push', pull_requests: [] }, // no branch
    ];
    for (const variant of variants) {
      expect(classifyCheckRuns([failed(variant), passed(variant)]).classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    }
  });

  it('does not let a re-run of an older workflow run retire a newer run\'s failure', () => {
    // Run 100 failed, run 200 failed later, then run 100 was re-run (attempt 2) and passed.
    const oldFail = job(1, 100, 500, 'failure', '2026-11-10T10:00:00Z', '2026-11-10T10:01:00Z');
    const newFail = job(2, 200, 600, 'failure', '2026-11-10T10:10:00Z', '2026-11-10T10:11:00Z');
    const oldRerunPass = job(3, 100, 500, 'success', '2026-11-10T10:20:00Z', '2026-11-10T10:21:00Z', prRun, 2);
    const result = classifyCheckRuns([oldFail, newFail, oldRerunPass]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.superseded).toBe(1); // oldFail is retired by its own re-run; newFail is not
  });
});

// `kookr check-verification` (issue #3643): the same classifier, reachable from
// any repository.
describe('kookr check-verification', () => {
  function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
    return spawnSync(process.execPath, [file, ...args], { cwd, env, encoding: 'utf8' });
  }

  it('returns the same exit codes as the script, from a cwd outside the kookr repo', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-check-verification-'));
    try {
      const pendingFile = join(elsewhere, 'pending.json');
      writeFileSync(pendingFile, JSON.stringify([{ name: 'unit', status: 'in_progress', conclusion: null }]));
      const cases: Array<[string, number]> = [
        [join(fixturesDir, 'lucy-green.check-runs.json'), 0],
        [join(fixturesDir, 'lucy-1843-billing-failed.check-runs.json'), 10],
        [join(fixturesDir, 'kookr-genuine-executed-failure.check-runs.json'), 20],
        [pendingFile, 30],
      ];
      for (const [file, code] of cases) {
        const viaKookr = run(KOOKR_BIN, ['check-verification', '--from-file', file], elsewhere);
        const viaScript = run(CLASSIFIER, ['--from-file', file], elsewhere);
        expect(viaKookr.status).toBe(code);
        expect(viaScript.status).toBe(code);
        expect(viaKookr.stdout).toBe(viaScript.stdout);
      }
      expect(run(KOOKR_BIN, ['check-verification', '--bogus'], elsewhere).status).toBe(1);
      expect(run(KOOKR_BIN, ['check-verification', '--help'], elsewhere).status).toBe(0);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('without --repo, resolves the PR against the caller\'s repository', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-check-verification-'));
    try {
      const stubDir = join(elsewhere, 'bin');
      spawnSync('mkdir', [stubDir]);
      const runs = {
        total_count: 2,
        check_runs: [
          { id: 2, name: 'unit', status: 'completed', conclusion: 'success', started_at: '2026-11-10T11:00:00Z', completed_at: '2026-11-10T11:03:00Z', output: { annotations_count: 0 } },
          { id: 1, name: 'unit', status: 'completed', conclusion: 'failure', started_at: '2026-11-10T10:00:00Z', completed_at: '2026-11-10T10:03:00Z', output: { annotations_count: 0 } },
        ],
      };
      writeFileSync(join(elsewhere, 'runs.json'), JSON.stringify(runs));
      // A gh stub that logs its cwd and serves the classifier's reads.
      writeFileSync(
        join(stubDir, 'gh'),
        `#!/bin/sh
printf '%s\\n' "$PWD" >> "${elsewhere}/cwd.log"
case "$*" in
  "repo view"*) echo caller/repo ;;
  "api repos/caller/repo/pulls/7 "*) echo 0123456789abcdef0123456789abcdef01234567 ;;
  *check-runs*) cat "${elsewhere}/runs.json" ;;
  *"/status") echo '{"state":"pending","total_count":0,"statuses":[]}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
      );
      chmodSync(join(stubDir, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
      const result = run(KOOKR_BIN, ['check-verification', '7'], elsewhere, env);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('caller/repo #7');
      expect(result.stdout).toContain('EXECUTED-GREEN');
      const cwds = new Set(readFileSync(join(elsewhere, 'cwd.log'), 'utf8').trim().split('\n'));
      expect([...cwds]).toEqual([realpathSync(elsewhere)]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

// The live path reads each Actions job's run_attempt from the jobs API, which
// the check-runs API does not carry (#4029).
describe('check-verification — Actions attempts from the jobs API', () => {
  // Returns the exit code and the job ids the classifier looked up.
  function classifyWithStub(
    attempts: Record<string, string>,
    runIds: number[] = [102, 101],
  ): { status: number | null; jobLookups: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-check-attempts-'));
    try {
      const stubDir = join(dir, 'bin');
      spawnSync('mkdir', [stubDir]);
      const run = (id: number, conclusion: string, startedAt: string, completedAt: string) => ({
        id,
        name: 'unit',
        app: { id: 15368, slug: 'github-actions' },
        check_suite: { id: 500 },
        details_url: `https://github.com/caller/repo/actions/runs/77/job/${id}`,
        status: 'completed',
        conclusion,
        started_at: startedAt,
        completed_at: completedAt,
        output: { annotations_count: 0 },
      });
      writeFileSync(
        join(dir, 'runs.json'),
        JSON.stringify({
          total_count: runIds.length,
          check_runs: [
            run(102, 'success', '2026-11-10T10:04:00Z', '2026-11-10T10:07:00Z'),
            run(101, 'failure', '2026-11-10T10:00:00Z', '2026-11-10T10:03:00Z'),
          ].filter((r) => runIds.includes(r.id)),
        }),
      );
      const jobArms = Object.entries(attempts)
        .map(([id, body]) => `  "api repos/caller/repo/actions/jobs/${id}") echo '${body}' ;;`)
        .join('\n');
      writeFileSync(
        join(stubDir, 'gh'),
        `#!/bin/sh
case "$*" in
  *actions/jobs/*) printf '%s\\n' "\${*##*/}" >> "${dir}/jobs.log" ;;
esac
case "$*" in
  *check-runs*) cat "${dir}/runs.json" ;;
  *"/status") echo '{"state":"pending","total_count":0,"statuses":[]}' ;;
${jobArms}
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
      );
      chmodSync(join(stubDir, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
      const result = spawnSync(process.execPath, [CLASSIFIER, '--sha', 'abc123', '--repo', 'caller/repo'], { cwd: dir, env, encoding: 'utf8' });
      const log = join(dir, 'jobs.log');
      const jobLookups = existsSync(log) ? [...new Set(readFileSync(log, 'utf8').trim().split('\n'))].sort() : [];
      return { status: result.status, jobLookups };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('is green when the pass is a later attempt', () => {
    expect(classifyWithStub({ '101': '{"run_attempt":1}', '102': '{"run_attempt":2}' })).toEqual({
      status: EXIT_CODES['executed-green'],
      jobLookups: ['101', '102'],
    });
  });

  it('stays red when both jobs belong to the same attempt', () => {
    expect(classifyWithStub({ '101': '{"run_attempt":1}', '102': '{"run_attempt":1}' })).toEqual({
      status: EXIT_CODES['executed-red'],
      jobLookups: ['101', '102'],
    });
  });

  it('stays red when the jobs API cannot be read', () => {
    expect(classifyWithStub({ '101': '{"run_attempt":1}' })).toEqual({
      status: EXIT_CODES['executed-red'],
      jobLookups: ['101', '102'],
    });
  });

  it('does not look up the attempt of a check that ran once', () => {
    expect(classifyWithStub({}, [101])).toEqual({ status: EXIT_CODES['executed-red'], jobLookups: [] });
  });
});

// The CLI fills in the workflow run behind a check that appears in several
// suites, so a later run of the same workflow can retire a stale failure (#4029).
describe('check-verification — workflow runs from the Actions runs API', () => {
  const prRun = (id: number, suite: number) =>
    JSON.stringify({
      id,
      check_suite_id: suite,
      workflow_id: 306297989,
      event: 'pull_request',
      head_branch: 'feat',
      pull_requests: [{ number: 1704, base: { ref: 'main' } }],
    });
  // Returns the exit code and the workflow runs the classifier looked up.
  function classifyWithStub(runs: Record<string, string>, suites: [number, number] = [500, 600]) {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-check-wfruns-'));
    try {
      const stubDir = join(dir, 'bin');
      spawnSync('mkdir', [stubDir]);
      const run = (id: number, runId: number, suite: number, conclusion: string, startedAt: string, completedAt: string) => ({
        id,
        name: 'unit',
        app: { id: 15368, slug: 'github-actions' },
        check_suite: { id: suite },
        details_url: `https://github.com/caller/repo/actions/runs/${runId}/job/${id}`,
        status: 'completed',
        conclusion,
        started_at: startedAt,
        completed_at: completedAt,
        output: { annotations_count: 0 },
      });
      writeFileSync(
        join(dir, 'runs.json'),
        JSON.stringify({
          total_count: 2,
          check_runs: [
            // One suite is one workflow run, so a single suite means a single run id.
            run(202, suites[0] === suites[1] ? 100 : 200, suites[1], 'success', '2026-11-10T11:00:00Z', '2026-11-10T11:03:00Z'),
            run(101, 100, suites[0], 'failure', '2026-11-10T10:00:00Z', '2026-11-10T10:03:00Z'),
          ],
        }),
      );
      const runArms = Object.entries(runs)
        .map(([id, body]) => `  "api repos/caller/repo/actions/runs/${id}") echo '${body}' ;;`)
        .join('\n');
      writeFileSync(
        join(stubDir, 'gh'),
        `#!/bin/sh
case "$*" in
  *actions/runs/*) printf '%s\\n' "\${*##*/}" >> "${dir}/runs.log" ;;
esac
case "$*" in
  *check-runs*) cat "${dir}/runs.json" ;;
  *"/status") echo '{"state":"pending","total_count":0,"statuses":[]}' ;;
  "api repos/caller/repo/actions/jobs/"*) echo '{"run_attempt":1}' ;;
${runArms}
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
      );
      chmodSync(join(stubDir, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
      const result = spawnSync(process.execPath, [CLASSIFIER, '--sha', 'abc123', '--repo', 'caller/repo'], { cwd: dir, env, encoding: 'utf8' });
      const log = join(dir, 'runs.log');
      const runLookups = existsSync(log) ? [...new Set(readFileSync(log, 'utf8').trim().split('\n'))].sort() : [];
      return { status: result.status, runLookups };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('is green when the same workflow passed in a later run for the same pull request', () => {
    expect(classifyWithStub({ '100': prRun(100, 500), '200': prRun(200, 600) })).toEqual({
      status: EXIT_CODES['executed-green'],
      runLookups: ['100', '200'],
    });
  });

  it('stays red when a workflow run cannot be read', () => {
    expect(classifyWithStub({ '100': prRun(100, 500) })).toEqual({
      status: EXIT_CODES['executed-red'],
      runLookups: ['100', '200'],
    });
  });

  it('stays red when the workflow run belongs to another check suite', () => {
    expect(classifyWithStub({ '100': prRun(100, 500), '200': prRun(200, 999) }).status).toBe(
      EXIT_CODES['executed-red'],
    );
  });

  it('does not look up workflow runs when a single-suite failure is already retired by a later attempt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-check-wfruns-retired-'));
    try {
      const stubDir = join(dir, 'bin');
      spawnSync('mkdir', [stubDir]);
      writeFileSync(
        join(dir, 'runs.json'),
        JSON.stringify({
          total_count: 2,
          check_runs: [
            {
              id: 202,
              name: 'unit',
              app: { id: 15368, slug: 'github-actions' },
              check_suite: { id: 500 },
              details_url: 'https://github.com/caller/repo/actions/runs/100/job/202',
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-11-10T11:00:00Z',
              completed_at: '2026-11-10T11:03:00Z',
              output: { annotations_count: 0 },
            },
            {
              id: 101,
              name: 'unit',
              app: { id: 15368, slug: 'github-actions' },
              check_suite: { id: 500 },
              details_url: 'https://github.com/caller/repo/actions/runs/100/job/101',
              status: 'completed',
              conclusion: 'failure',
              started_at: '2026-11-10T10:00:00Z',
              completed_at: '2026-11-10T10:03:00Z',
              output: { annotations_count: 0 },
            },
          ],
        }),
      );
      writeFileSync(
        join(stubDir, 'gh'),
        `#!/bin/sh
case "$*" in
  *actions/runs/*) printf '%s\\n' "\${*##*/}" >> "${dir}/runs.log" ;;
esac
case "$*" in
  *check-runs*) cat "${dir}/runs.json" ;;
  *"/status") echo '{"state":"pending","total_count":0,"statuses":[]}' ;;
  "api repos/caller/repo/actions/jobs/101") echo '{"run_attempt":1}' ;;
  "api repos/caller/repo/actions/jobs/202") echo '{"run_attempt":2}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
      );
      chmodSync(join(stubDir, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
      const result = spawnSync(process.execPath, [CLASSIFIER, '--sha', 'abc123', '--repo', 'caller/repo'], { cwd: dir, env, encoding: 'utf8' });
      const log = join(dir, 'runs.log');
      const runLookups = existsSync(log) ? [...new Set(readFileSync(log, 'utf8').trim().split('\n'))].sort() : [];
      expect(result.status).toBe(EXIT_CODES['executed-green']);
      expect(runLookups).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up the single-suite workflow run for an unresolved failing Actions job and stays red if unreadable', () => {
    // Same suite and same attempt (1): failure 101 is unresolved, so the CLI
    // checks actions/runs/100 to see whether the workflow concluded success
    // (continue-on-error); when unreadable, it fails closed as executed-red.
    expect(classifyWithStub({}, [500, 500])).toEqual({ status: EXIT_CODES['executed-red'], runLookups: ['100'] });
  });
});

// Advisory CI failures (continue-on-error jobs and checks not in branch
// protection / ruleset required_status_checks): reported, do not block merges;
// gating failures still block.
describe('classifyCheckRuns — advisory vs gating failures', () => {
  const actions = { id: 15368, slug: 'github-actions' };
  const actionsJob = (overrides: Record<string, unknown> = {}) => ({
    id: 501,
    name: 'determinism',
    app: actions,
    check_suite: { id: 900 },
    details_url: 'https://github.com/o/r/actions/runs/42/job/501',
    status: 'completed',
    conclusion: 'failure',
    started_at: '2026-12-13T10:00:00Z',
    completed_at: '2026-12-13T10:01:00Z',
    annotations: [],
    ...overrides,
  });

  it('classifies a failing continue-on-error job (completed workflow run concluded success) as advisory-failed and merge-safe', () => {
    const result = classifyCheckRuns([
      actionsJob({
        id: 500,
        name: 'unittest',
        conclusion: 'success',
        details_url: 'https://github.com/o/r/actions/runs/42/job/500',
      }),
      actionsJob({
        workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 1 },
      }),
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.mergeSafe).toBe(true);
    expect(result.counts.passed).toBe(1);
    expect(result.counts.advisoryFailed).toBe(1);
    expect(result.counts.executedRed).toBe(0);
    const det = result.runs.find((r) => r.name === 'determinism');
    expect(det).toMatchObject({ verdict: 'advisory-failed', reason: 'continue-on-error' });
    expect(result.summary).toContain('determinism (continue-on-error)');
  });

  it('collapses repeated advisory failures of the same job across attempts into the latest attempt', () => {
    const attempt = (id: number, runAttempt: number, start: string, end: string) =>
      actionsJob({
        id,
        run_attempt: runAttempt,
        started_at: start,
        completed_at: end,
        workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: runAttempt },
      });
    const result = classifyCheckRuns([
      actionsJob({ id: 500, name: 'unittest', conclusion: 'success', run_attempt: 3 }),
      attempt(501, 1, '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      attempt(502, 2, '2026-12-13T10:05:00Z', '2026-12-13T10:06:00Z'),
      attempt(503, 3, '2026-12-13T10:10:00Z', '2026-12-13T10:11:00Z'),
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.counts.advisoryFailed).toBe(1);
    expect(result.counts.superseded).toBe(2);
  });

  it('keeps a gating job red when its workflow run concluded failure', () => {
    const result = classifyCheckRuns([
      actionsJob({
        name: 'unittest',
        workflow_run: { id: 42, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      }),
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.mergeSafe).toBe(false);
    expect(result.counts.executedRed).toBe(1);
    expect(result.counts.advisoryFailed).toBe(0);
  });

  it('fails closed when workflow_run run_attempt does not match the failing job attempt', () => {
    const mismatched = actionsJob({
      run_attempt: 1,
      workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 2 },
    });
    expect(workflowRunPassedForJob(mismatched)).toBe(false);
    expect(classifyRun(mismatched).verdict).toBe('executed-red');

    const unknownJobAttempt = actionsJob({
      workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 2 },
    });
    expect(workflowRunPassedForJob(unknownJobAttempt)).toBe(false);
    expect(classifyRun(unknownJobAttempt).verdict).toBe('executed-red');
  });

  it('marks an executed-red job with workflowPending when its workflow run is still in progress', () => {
    const running = actionsJob({
      workflow_run: { id: 42, status: 'in_progress', conclusion: null, run_attempt: 1 },
    });
    const verdict = classifyRun(running);
    expect(verdict.verdict).toBe('executed-red');
    expect(verdict.workflowPending).toBe(true);
  });

  it('never treats startup_failure as advisory, even if workflow_run or requiredChecks would otherwise waive it', () => {
    const broken = actionsJob({
      conclusion: 'startup_failure',
      workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 1 },
    });
    expect(advisoryFailureReason(broken, { requiredChecks: ['unittest'] })).toBeNull();
    expect(classifyRun(broken, { requiredChecks: ['unittest'] }).verdict).toBe('executed-red');
  });

  it('treats non-required checks as advisory when branch protection defines requiredChecks, while blocking required checks', () => {
    const required = ['unittest', 'build'];
    const optionalFail = classifyCheckRuns(
      [
        actionsJob({ id: 500, name: 'unittest', conclusion: 'success' }),
        actionsJob({ id: 501, name: 'build', conclusion: 'success' }),
        actionsJob({
          id: 502,
          name: 'nightly-probe',
          workflow_run: { id: 43, status: 'completed', conclusion: 'failure', run_attempt: 1 },
        }),
      ],
      { requiredChecks: required },
    );
    expect(optionalFail.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(optionalFail.mergeSafe).toBe(true);
    expect(optionalFail.counts.advisoryFailed).toBe(1);
    expect(optionalFail.runs.find((r) => r.name === 'nightly-probe')).toMatchObject({
      verdict: 'advisory-failed',
      reason: 'not-required',
    });

    const requiredFail = classifyCheckRuns(
      [
        actionsJob({ id: 500, name: 'Unittest', conclusion: 'failure' }),
        actionsJob({ id: 501, name: 'build', conclusion: 'success' }),
      ],
      { requiredChecks: required },
    );
    expect(requiredFail.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(requiredFail.mergeSafe).toBe(false);
    expect(requiredFail.counts.executedRed).toBe(1);
  });

  it('keeps an explicitly required check red even if continue-on-error let its workflow run succeed', () => {
    const result = classifyCheckRuns(
      [
        actionsJob({
          name: 'macos',
          workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 1 },
        }),
      ],
      { requiredChecks: ['macos'] },
    );
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.mergeSafe).toBe(false);
  });

  it('never waives an aggregate legacy commit-status failure via requiredChecks', () => {
    const result = classifyCheckRuns(
      [
        { name: 'unittest', status: 'completed', conclusion: 'success' },
        { name: 'commit statuses (combined)', status: 'completed', conclusion: 'failure', _aggregateStatus: true },
      ],
      { requiredChecks: ['unittest'] },
    );
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('does not waive failures when requiredChecks is empty (unprotected branch)', () => {
    const result = classifyCheckRuns(
      [actionsJob({ name: 'unittest', workflow_run: { id: 42, status: 'completed', conclusion: 'failure', run_attempt: 1 } })],
      { requiredChecks: [] },
    );
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
  });

  it('stays executed-red when a gating check fails alongside an advisory failure, and reports both', () => {
    const result = classifyCheckRuns([
      actionsJob({
        id: 500,
        name: 'unittest',
        details_url: 'https://github.com/o/r/actions/runs/41/job/500',
        check_suite: { id: 899 },
        workflow_run: { id: 41, status: 'completed', conclusion: 'failure', run_attempt: 1 },
      }),
      actionsJob({
        id: 501,
        name: 'determinism',
        workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 1 },
      }),
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_RED);
    expect(result.counts.executedRed).toBe(1);
    expect(result.counts.advisoryFailed).toBe(1);
    expect(result.summary).toContain('determinism (continue-on-error)');
  });

  it('stays pending when an advisory check failed while a gating check is still running', () => {
    const result = classifyCheckRuns([
      { name: 'unittest', status: 'in_progress', conclusion: null },
      actionsJob({
        workflow_run: { id: 42, status: 'completed', conclusion: 'success', run_attempt: 1 },
      }),
    ]);
    expect(result.classification).toBe(CLASSIFICATIONS.PENDING);
    expect(result.counts.advisoryFailed).toBe(1);
    expect(result.counts.pending).toBe(1);
  });

  it('honors required_checks embedded in the input envelope', () => {
    const result = classifyCheckRuns({
      check_runs: [
        { name: 'unittest', status: 'completed', conclusion: 'success' },
        { name: 'optional-lint', status: 'completed', conclusion: 'failure' },
      ],
      required_checks: ['unittest'],
    });
    expect(result.classification).toBe(CLASSIFICATIONS.EXECUTED_GREEN);
    expect(result.counts.advisoryFailed).toBe(1);
  });
});

describe('check-verification CLI — advisory CI detection via gh API', () => {
  function runAdvisoryStub(opts: {
    checkRuns: unknown[];
    workflowRuns?: Record<string, string>;
    workflowAttempts?: Record<string, string>;
    jobs?: Record<string, string>;
    protectionBody?: string;
    protectionExit?: number;
    rulesBody?: string;
    rulesExit?: number;
    extraArgs?: string[];
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-check-advisory-'));
    try {
      const stubDir = join(dir, 'bin');
      spawnSync('mkdir', [stubDir]);
      writeFileSync(
        join(dir, 'runs.json'),
        JSON.stringify({ total_count: opts.checkRuns.length, check_runs: opts.checkRuns }),
      );
      const runArms = Object.entries(opts.workflowRuns ?? {})
        .map(([id, body]) => `  "api repos/caller/repo/actions/runs/${id}") echo '${body}' ;;`)
        .join('\n');
      const attemptArms = Object.entries(opts.workflowAttempts ?? {})
        .map(([path, body]) => `  "api repos/caller/repo/actions/runs/${path}") echo '${body}' ;;`)
        .join('\n');
      const jobArms = Object.entries(opts.jobs ?? {})
        .map(([id, body]) => `  "api repos/caller/repo/actions/jobs/${id}") echo '${body}' ;;`)
        .join('\n');
      const protExit = opts.protectionExit ?? 1;
      const protBody = opts.protectionBody ?? 'gh: Branch not protected (HTTP 404)';
      const rulesExit = opts.rulesExit ?? 0;
      const rulesBody = opts.rulesBody ?? '[]';
      writeFileSync(
        join(stubDir, 'gh'),
        `#!/bin/sh
case "$*" in
  *check-runs*) cat "${dir}/runs.json" ;;
  *"/status") echo '{"state":"pending","total_count":0,"statuses":[]}' ;;
  *"/protection/required_status_checks"*)
    if [ ${protExit} -ne 0 ]; then echo '${protBody}' >&2; exit ${protExit}; fi
    echo '${protBody}' ;;
  *"/rules/branches/"*)
    if [ ${rulesExit} -ne 0 ]; then echo '${rulesBody}' >&2; exit ${rulesExit}; fi
    echo '${rulesBody}' ;;
${attemptArms}
${runArms}
${jobArms}
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`,
      );
      chmodSync(join(stubDir, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
      return spawnSync(
        process.execPath,
        [CLASSIFIER, '--sha', 'abc123', '--repo', 'caller/repo', ...(opts.extraArgs ?? [])],
        { cwd: dir, env, encoding: 'utf8' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const actions = { id: 15368, slug: 'github-actions' };
  const makeRun = (id: number, name: string, runId: number, conclusion: string, startedAt: string, completedAt: string) => ({
    id,
    name,
    app: actions,
    check_suite: { id: 700 + runId },
    details_url: `https://github.com/caller/repo/actions/runs/${runId}/job/${id}`,
    status: 'completed',
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
    output: { annotations_count: 0 },
  });

  it('exits 0 (executed-green) and silences 404 protection noise when a continue-on-error job fails on an unprotected branch', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unittest', 10, 'success', '2026-12-13T10:00:00Z', '2026-12-13T10:02:00Z'),
        makeRun(102, 'determinism', 10, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-green']);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain('EXECUTED-GREEN');
    expect(res.stdout).toContain('determinism: advisory-failed (continue-on-error)');
  });

  it('handles multi-attempt continue-on-error failures by checking each attempt conclusion', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'determinism', 10, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
        makeRun(102, 'determinism', 10, 'failure', '2026-12-13T10:05:00Z', '2026-12-13T10:06:00Z'),
        makeRun(103, 'unittest', 10, 'success', '2026-12-13T10:05:00Z', '2026-12-13T10:07:00Z'),
      ],
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'success', run_attempt: 2 }),
      },
      workflowAttempts: {
        '10/attempts/1': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
      jobs: {
        '101': '{"run_attempt":1}',
        '102': '{"run_attempt":2}',
      },
    });
    expect(res.status).toBe(EXIT_CODES['executed-green']);
    expect(res.stdout).toContain('determinism: advisory-failed (continue-on-error)');
  });

  it('stays executed-red when attempt 1 failed gatingly even though attempt 2 succeeded', () => {
    // Fixed-name matrix partial re-run: attempt 1 had two `unit` legs (one failed,
    // one passed) and attempt 2 only re-ran one leg, so attempt 1 is not retired.
    // Checking /attempts/1 sees conclusion=failure and keeps it red.
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unit', 10, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
        makeRun(102, 'unit', 10, 'success', '2026-12-13T10:02:00Z', '2026-12-13T10:03:00Z'),
        makeRun(201, 'unit', 10, 'success', '2026-12-13T10:05:00Z', '2026-12-13T10:06:00Z'),
      ],
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'success', run_attempt: 2 }),
      },
      workflowAttempts: {
        '10/attempts/1': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      jobs: {
        '101': '{"run_attempt":1}',
        '102': '{"run_attempt":1}',
        '201': '{"run_attempt":2}',
      },
    });
    expect(res.status).toBe(EXIT_CODES['executed-red']);
  });

  it('classifies non-required checks as advisory when branch protection defines required_status_checks', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unittest', 10, 'success', '2026-12-13T10:00:00Z', '2026-12-13T10:02:00Z'),
        makeRun(102, 'experimental-probe', 11, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 711, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      protectionExit: 0,
      protectionBody: JSON.stringify({ checks: [{ context: 'unittest' }] }),
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-green']);
    expect(res.stdout).toContain('experimental-probe: advisory-failed (not-required)');
  });

  it('blocks a required check from repository rulesets even when its workflow run concluded success', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(102, 'macos', 10, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 710, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
      rulesBody: JSON.stringify([
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'macos' }] } },
      ]),
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-red']);
  });

  it('fails closed on required-check waiving when branch protection returns 403', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unittest', 10, 'success', '2026-12-13T10:00:00Z', '2026-12-13T10:02:00Z'),
        makeRun(102, 'experimental-probe', 11, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 711, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      protectionExit: 1,
      protectionBody: 'gh: Must have admin rights to Repository (HTTP 403)',
      rulesBody: JSON.stringify([
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'unittest' }] } },
      ]),
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-red']);
  });

  it('fails closed on required-check waiving when classic protection returns a bare 404 Not Found (non-admin token)', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unittest', 10, 'success', '2026-12-13T10:00:00Z', '2026-12-13T10:02:00Z'),
        makeRun(102, 'experimental-probe', 11, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 711, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      protectionExit: 1,
      protectionBody: 'gh: Not Found (HTTP 404)',
      rulesBody: JSON.stringify([
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'unittest' }] } },
      ]),
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-red']);
  });

  it('fails closed on required-check waiving when the branch rules endpoint returns a bare 404', () => {
    const res = runAdvisoryStub({
      checkRuns: [
        makeRun(101, 'unittest', 10, 'success', '2026-12-13T10:00:00Z', '2026-12-13T10:02:00Z'),
        makeRun(102, 'experimental-probe', 11, 'failure', '2026-12-13T10:00:00Z', '2026-12-13T10:01:00Z'),
      ],
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 711, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      protectionExit: 0,
      protectionBody: JSON.stringify({ checks: [{ context: 'unittest' }] }),
      rulesExit: 1,
      rulesBody: 'gh: Not Found (HTTP 404)',
      extraArgs: ['--base', 'main'],
    });
    expect(res.status).toBe(EXIT_CODES['executed-red']);
  });
});

// The npm package must carry the classifier bin/kookr.js runs (#4029).
it('ships scripts/check-verification.mjs in the npm package', () => {
  const pkg = JSON.parse(readFileSync(join(scriptsDir, '..', 'package.json'), 'utf8')) as { files: string[] };
  expect(pkg.files).toContain('scripts/check-verification.mjs');
});
