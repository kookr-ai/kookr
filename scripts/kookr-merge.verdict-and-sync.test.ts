// Part of the kookr-merge.sh tests; see kookr-merge.test.ts for the overview.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitExecEnv } from '../src/core/git-helpers.js';
import {
  SCRIPT,
  makeStubDir,
  runMerge,
  CLEAN,
  BLOCKED,
  CONFLICTING,
  REVIEWED_SHA,
  REVIEW_VIEW,
  NE_HEAD,
  FAILED_ROLLUP,
  BILLING_CHECK_RUNS,
  BILLING_ANNOTATIONS,
  localGateComment,
  localGateReview,
  scratchDirs,
  git,
  commitFile,
  makeCheckout,
  INTEGRATION,
} from './kookr-merge.test-support.js';

describe('diff-bound review verdicts (#3788)', () => {
  const helper = join(process.cwd(), 'scripts/review-patch-id.sh');
  function patchId(repo: string, base: string, head: string): string {
    const r = spawnSync('bash', [helper, base, head], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...gitExecEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  }

  /**
   * main moves under a feature branch that is then rebased: new head SHA, same
   * diff. The pull ref on origin carries the REBASED head; `oldSha`/`oldPid` are
   * what a review of the pre-rebase head recorded.
   */
  function rebasedPr(variant: 'clean' | 'changed') {
    const repo = makeCheckout();
    git(repo, 'checkout', '-q', '-b', 'feature');
    const oldSha = commitFile(repo, 'feature.txt', 'hello\n');
    const oldPid = patchId(repo, 'main', 'feature');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'other.txt', 'moved base\n');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'feature');
    git(repo, 'rebase', '-q', 'main');
    if (variant === 'changed') commitFile(repo, 'extra.txt', 'extra\n');
    const newSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'feature:refs/pull/123/head');
    return { repo, oldSha, oldPid, newSha };
  }

  const comment = (verdict: 'pass' | 'block', sha: string, pid?: string, createdAt = '2026-11-01T10:00:00Z') => ({
    createdAt,
    authorAssociation: 'OWNER',
    body: [
      '<!-- kookr-independent-review -->',
      `kookr-review-verdict: ${verdict}`,
      'review-lane: claude',
      `review-head-sha: ${sha}`,
      ...(pid ? [`review-patch-id: ${pid}`] : []),
    ].join('\n'),
  });

  function gate(
    pr: ReturnType<typeof rebasedPr>,
    comments: object[],
    modernGh = true,
  ) {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh,
      reviewJson: { commits: [{ oid: pr.newSha }], labels: [], comments },
    });
    try {
      return runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123'], pr.repo);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([true, false])('merges a pass with a matching patch id on a stale SHA, pinned to the current head (modern gh: %s)', (modernGh) => {
    const pr = rebasedPr('clean');
    expect(pr.newSha).not.toBe(pr.oldSha);
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)], modernGh);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      'kookr-merge: review verdict matches the PR diff (patch id); head moved without changing the diff',
    );
    expect(result.merged).toBe(true);
    if (modernGh) {
      expect(result.calls).toContain(`pr merge 123 --squash --match-head-commit ${pr.newSha}`);
    } else {
      expect(result.calls.some((c) => c.startsWith('api --method PUT') && c.includes(`sha=${pr.newSha}`))).toBe(true);
    }
  });

  it('merges a patch-id pass via fallback lane when review-lane-fallback is present on a cross-harness task', () => {
    const pr = rebasedPr('clean');
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      reviewJson: {
        commits: [{ oid: pr.newSha }],
        labels: [],
        comments: [{
          createdAt: '2026-11-01T10:00:00Z',
          authorAssociation: 'OWNER',
          body: [
            '<!-- kookr-independent-review -->',
            'kookr-review-verdict: pass',
            'review-lane: claude',
            'review-lane-fallback: agy quota exhausted (exit 3)',
            `review-head-sha: ${pr.oldSha}`,
            `review-patch-id: ${pr.oldPid}`,
          ].join('\n'),
        }],
      },
    });
    try {
      const result = runMerge(
        dir,
        { KOOKR_MERGE_REQUIRE_REVIEW: '1', KOOKR_TASK_ID: 'task-claude-1', KOOKR_AGENT_TYPE: 'claude-code' },
        ['123'],
        pr.repo,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("via fallback lane 'claude' (agy quota exhausted (exit 3))");
      expect(result.merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks a stale SHA whose patch id differs from the current diff', () => {
    const pr = rebasedPr('changed');
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('stale-verdict');
    expect(result.merged).toBe(false);
  });

  it('blocks a stale pass that carries no patch-id line, exactly as before', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('pass', pr.oldSha)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('stale-verdict');
    expect(result.merged).toBe(false);
  });

  it('does not even compute the patch id when the head SHA matches', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('pass', pr.newSha, pr.oldPid)]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('patch id');
    // review-patch-id.sh reads baseRefName before the merge; post-merge local
    // base sync reads it only after the merge lands.
    const mergeIdx = result.calls.findIndex((c) => c.startsWith('pr merge 123'));
    expect(mergeIdx).toBeGreaterThan(-1);
    expect(result.calls.slice(0, mergeIdx).some((c) => c.includes('--json baseRefName'))).toBe(false);
  });

  it('blocks when the latest verdict is a block whose patch id matches the current diff', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('block', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('blocked-finding');
    expect(result.merged).toBe(false);
  });

  it('keeps an earlier block on the same diff sticky against a later pass on it', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', pr.oldSha, pr.oldPid, '2026-11-01T10:00:00Z'),
      comment('pass', pr.newSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('sticky-block');
    expect(result.merged).toBe(false);
  });

  it('keeps a no-patch-id block on the reviewed head sticky after a clean rebase', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', pr.oldSha, undefined, '2026-11-01T10:00:00Z'),
      comment('pass', pr.oldSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('sticky-block');
    expect(result.merged).toBe(false);
  });

  it('allows a pass via patch id when the earlier no-patch-id block was on a different head and diff', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', 'c'.repeat(40), undefined, '2026-11-01T10:00:00Z'),
      comment('pass', pr.oldSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('head moved without changing the diff');
    expect(result.merged).toBe(true);
  });

  it('refuses a patch id computed from a pull ref that is no longer the pinned head', () => {
    const pr = rebasedPr('clean');
    // The PR head moves on origin after the gate read it from gh.
    commitFile(pr.repo, 'late.txt', 'late\n');
    git(pr.repo, 'push', '-q', 'origin', 'feature:refs/pull/123/head');
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('could not compute the PR patch id');
    expect(result.merged).toBe(false);
  });

  it('falls back to the SHA rule, saying so, when the patch id cannot be computed', () => {
    const pr = rebasedPr('clean');
    // Same verdict, but from a checkout with no origin to fetch the PR from.
    const bare = mkdtempSync(join(tmpdir(), 'kookr-merge-nogit-'));
    scratchDirs.push(bare);
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      reviewJson: { commits: [{ oid: pr.newSha }], labels: [], comments: [comment('pass', pr.oldSha, pr.oldPid)] },
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123'], bare);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain('could not compute the PR patch id; using the head-SHA rule alone');
      expect(result.merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('summary block: what happened, why, what comes next (#3913)', () => {
  const MERGE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const MERGED_WITH_SHA = JSON.stringify({ state: 'MERGED', mergedAt: '2026-10-01T00:00:00Z', mergeCommit: { oid: MERGE_SHA } });
  const NO_VERDICT = { commits: [{ oid: REVIEWED_SHA }], labels: [], comments: [] };
  const STALE_VERDICT = {
    commits: [{ oid: REVIEWED_SHA }],
    labels: [],
    comments: [{ authorAssociation: 'OWNER', body: '<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: 0000000000000000000000000000000000000000' }],
  };
  const REFUSED = 'kookr-merge: summary: PR #123 was NOT merged';

  function run(
    opts: Partial<Parameters<typeof makeStubDir>[0]>,
    { config, env = {}, args = ['123', '--repo', 'owner/repo'] }: { config?: object; env?: Record<string, string>; args?: string[] } = {},
  ) {
    const repo = makeCheckout(config);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
    try {
      return runMerge(dir, env, args, repo);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The lines of the summary block (header plus its indented lines) in `text`. */
  function block(text: string, header: string): string[] {
    const lines = text.split('\n');
    const at = lines.indexOf(header);
    if (at < 0) return [];
    const out = [header];
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith('  ')) break;
      out.push(line);
    }
    return out;
  }

  it('after a merge into the integration branch, names the commit, the reason, and what the train does next', () => {
    const result = run(
      { verificationJson: MERGED_WITH_SHA, prBody: 'Closes #7' },
      { config: INTEGRATION },
    );
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(`  what:  squash-merged into staging as ${MERGE_SHA.slice(0, 12)} (retargeted from main).`);
    expect(lines[2]).toContain('runs the full test suite once on staging');
    expect(lines[3]).toContain('the integration train verifies staging and moves main to it');
    expect(lines[3]).toContain('issue(s) #7 close then');
    expect(lines[3]).toContain('reverts this commit, reopens the issue(s) and starts a fix task');
    expect(lines[3]).toContain('it comments on this pull request');
    expect(lines[3]).toContain('Your task is done: do not wait for main.');
    // The block is the last thing printed, and there is one.
    expect(result.stdout.trimEnd().endsWith(lines[3])).toBe(true);
    expect(result.stdout.split('kookr-merge: summary:').length).toBe(2);
    expect(result.stderr).not.toContain('kookr-merge: summary:');
  });

  it('does not claim a retarget for a pull request that already targeted the integration branch', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA, baseRef: 'staging' }, { config: INTEGRATION });
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines[1]).toBe(`  what:  squash-merged into staging as ${MERGE_SHA.slice(0, 12)}.`);
    expect(lines[3]).toContain('the linked issues close then');
  });

  it('without an integration branch, says the merge is final and mentions no train', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA });
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines).toEqual([
      'kookr-merge: summary: PR #123 merged',
      `  what:  squash-merged as ${MERGE_SHA.slice(0, 12)}.`,
      '  why:   the review verdict and the checks passed.',
      '  next:  nothing; GitHub closes the linked issues (any that stayed open is listed above).',
    ]);
    expect(result.stdout).not.toContain('integration train');
  });

  it('reads the merge commit from the REST response on an old gh, and says so when GitHub reports none', () => {
    const rest = run(
      { modernGh: false, mergeResponse: JSON.stringify({ merged: true, sha: MERGE_SHA }), reviewJson: REVIEW_VIEW },
      { env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' } },
    );
    expect(rest.status, rest.stderr).toBe(0);
    expect(rest.stdout).toContain(`  what:  squash-merged as ${MERGE_SHA.slice(0, 12)}.`);

    const none = run({});
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toContain('  what:  squash-merged (GitHub did not report the merge commit).');
  });

  it('still exits 0 and says GitHub did not report the merge commit when that read fails', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA, mergeCommitExit: 1 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.some((c) => c.includes('--json mergeCommit'))).toBe(true);
    expect(result.stdout).toContain('  what:  squash-merged (GitHub did not report the merge commit).');
    expect(result.stdout).not.toContain(MERGE_SHA.slice(0, 12));
    expect(result.stderr).not.toContain('kookr-merge: summary:');
  });

  const REFUSALS: Array<{
    name: string;
    opts: Partial<Parameters<typeof makeStubDir>[0]>;
    config?: object;
    env?: Record<string, string>;
    code: number;
    gate: string;
    evidence: string;
    next: string;
    /** The stub's merge call ran (GitHub then reported the PR as not merged). */
    mergeCalled?: boolean;
  }> = [
    {
      name: 'a closed pull request', opts: { stateJson: '{"state":"CLOSED","isDraft":false,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight state check', evidence: 'state=CLOSED', next: 'gh pr reopen 123 --repo owner/repo',
    },
    {
      name: 'an already merged pull request', opts: { stateJson: '{"state":"MERGED","isDraft":false,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight state check', evidence: 'state=MERGED', next: 'nothing: this pull request is already merged',
    },
    {
      name: 'a draft', opts: { stateJson: '{"state":"OPEN","isDraft":true,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight draft check', evidence: 'isDraft=true', next: 'gh pr ready 123 --repo owner/repo',
    },
    {
      name: 'changes requested', opts: { stateJson: '{"state":"OPEN","isDraft":false,"reviewDecision":"CHANGES_REQUESTED"}' },
      code: 1, gate: 'the pre-flight review-decision check', evidence: 'reviewDecision=CHANGES_REQUESTED', next: 'address the requested changes',
    },
    {
      name: 'a failed retarget', opts: { editExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh pr edit 123 --base staging failed',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'no review verdict', opts: { reviewJson: NO_VERDICT }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (no-verdict)', evidence: 'no reviewer verdict comment',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a stale review verdict', opts: { reviewJson: STALE_VERDICT }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (stale-verdict)', evidence: `not the current head ${REVIEWED_SHA.slice(0, 12)}`,
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a conflict', opts: { checksResponses: [CONFLICTING], baseRef: 'staging' },
      code: 3, gate: 'the mergeability check (conflict with staging)', evidence: 'mergeStateStatus=DIRTY mergeable=CONFLICTING',
      next: 'git fetch origin staging && git rebase origin/staging',
    },
    {
      name: 'a red check',
      opts: { checksResponses: ['{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}'] },
      code: 3, gate: 'the checks', evidence: 'failed: ci (FAILURE)', next: 'fix the failing check, push',
    },
    {
      name: 'checks that stay pending',
      opts: { checksResponses: ['{"statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}'] },
      env: { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1' },
      code: 3, gate: 'the check wait (timeout)', evidence: '1 of 1 checks still pending', next: 'gh pr checks 123 --repo owner/repo',
    },
    {
      name: 'never-executed checks without a local-gate record',
      opts: {
        checksResponses: [FAILED_ROLLUP], headSha: NE_HEAD, checkRunsJson: BILLING_CHECK_RUNS,
        annotationsJson: BILLING_ANNOTATIONS, reviewJson: localGateReview({ labels: [], comments: [] }),
      },
      code: 3, gate: 'the never-executed check waiver', evidence: 'the checks never ran',
      next: `local-gate-head-sha: ${NE_HEAD}`,
    },
    {
      name: 'a blocking review verdict',
      opts: { reviewJson: { ...NO_VERDICT, comments: [{ authorAssociation: 'OWNER', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: block\nreview-head-sha: ${REVIEWED_SHA}` }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (blocked-finding)', evidence: "the latest verdict is 'block'",
      next: 'fix the findings first after a block',
    },
    {
      name: 'a pass verdict bound to no head',
      opts: { reviewJson: { ...NO_VERDICT, comments: [{ authorAssociation: 'OWNER', body: '<!-- kookr-independent-review -->\nkookr-review-verdict: pass' }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (unbound-verdict)', evidence: 'names no review-head-sha',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'only the timeout label', opts: { reviewJson: { ...NO_VERDICT, labels: [{ name: 'review-skipped-timeout' }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (timeout-label)', evidence: 'telemetry and not a verdict',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a refused REST merge on an old gh',
      opts: { modernGh: false, reviewJson: REVIEW_VIEW, mergeResponse: '{"merged":false,"message":"Head branch was modified"}' },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 1, gate: `the merge call (REST, pinned to ${REVIEWED_SHA.slice(0, 12)})`, evidence: 'the head may have moved since the review',
      next: 'if the head moved, get a new review verdict', mergeCalled: true,
    },
    {
      name: 'a failed merge call', opts: { mergeExit: 1 },
      code: 1, gate: 'the merge call', evidence: 'gh pr merge 123 --squash failed', next: 'if the head moved, get a new review verdict',
    },
    {
      name: 'an unreadable pull request during the retarget', opts: { baseHeadReadExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh pr view 123 failed, so its base branch is unknown',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'an unreadable default branch during the retarget', opts: { defaultBranchReadExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh repo view could not read the default branch',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'unreadable review comments', opts: { reviewReadExit: 1 }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate', evidence: 'gh pr view 123 could not read the comments',
      next: 'check `gh auth status`',
    },
    {
      name: 'a block on this head followed by a pass on it',
      opts: {
        reviewJson: {
          ...NO_VERDICT,
          comments: [
            { authorAssociation: 'OWNER', createdAt: '2026-11-01T10:00:00Z', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: block\nreview-head-sha: ${REVIEWED_SHA}` },
            { authorAssociation: 'OWNER', createdAt: '2026-11-01T11:00:00Z', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${REVIEWED_SHA}` },
          ],
        },
      },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (sticky-block)', evidence: "a 'block' on this same head or diff",
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'unreadable checks', opts: { checksReadExit: 1 },
      code: 3, gate: 'the check wait', evidence: 'gh pr view 123 could not read the checks', next: 'check `gh auth status`',
    },
    {
      name: 'no checks and a merge state that never clears', opts: { checksResponses: [BLOCKED] },
      env: { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1' },
      code: 3, gate: 'the check wait (timeout)', evidence: 'no checks reported and mergeStateStatus=BLOCKED',
      next: 'gh pr view 123 --repo owner/repo --json mergeStateStatus,mergeable',
    },
    {
      name: 'an unreadable merge confirmation', opts: { verificationExit: 1 },
      code: 1, gate: 'the merge confirmation', evidence: 'could not read state/mergedAt after the merge call',
      next: 'gh pr view 123 --repo owner/repo --json state,mergedAt', mergeCalled: true,
    },
    {
      name: 'a merge GitHub does not confirm', opts: { verificationJson: '{"state":"OPEN","mergedAt":null}' },
      code: 1, gate: 'the merge confirmation', evidence: 'state=OPEN mergedAt=null', next: 'if the head moved, get a new review verdict',
      mergeCalled: true,
    },
  ];

  it.each(REFUSALS)('on $name, names the gate, its evidence and the exact next command', ({ opts, config, env, code, gate, evidence, next, mergeCalled }) => {
    const result = run(opts, { config, env });
    expect(result.status, result.stderr).toBe(code);
    expect(result.merged).toBe(mergeCalled === true);
    const lines = block(result.stderr, REFUSED);
    expect(lines, result.stderr).toHaveLength(4);
    expect(lines[1]).toBe(`  refused by: ${gate}`);
    expect(lines[2]).toContain(evidence);
    expect(lines[3]).toContain(next);
    if (!next.startsWith('nothing')) expect(lines[3]).toContain('kookr merge 123 --repo owner/repo');
    expect(result.stderr.split('kookr-merge: summary:').length).toBe(2);
    expect(result.stdout).not.toContain('kookr-merge: summary:');
  });

  it('still ends with a refusal block when a step fails unexpectedly', () => {
    const result = run({ stateJson: 'not json' });
    expect(result.status).not.toBe(0);
    const lines = block(result.stderr, REFUSED);
    expect(lines[1]).toMatch(/^ {2}refused by: an unexpected error \(exit \d+\)$/);
    expect(lines[3]).toContain('kookr merge 123 --repo owner/repo');
  });

  it('prints no block for a usage error or --help', () => {
    const repo = makeCheckout();
    for (const args of [['--bogus'], ['--help'], []]) {
      const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', cwd: repo, env: gitExecEnv() });
      expect(`${r.stdout}${r.stderr}`).not.toContain('kookr-merge: summary:');
    }
  });
});

describe('post-merge local base branch sync', () => {
  /**
   * Build a main checkout + linked feature worktree backed by a local bare
   * origin, then push a new commit onto origin/main from a separate clone
   * (modeling the squash-merge GitHub just landed) while `mainRepo` stays at
   * the older commit.
   */
  function makeWorktreePair(config?: object): {
    mainRepo: string;
    featureWt: string;
    oldSha: string;
    newSha: string;
    bare: string;
  } {
    const mainRepo = makeCheckout(config);
    const root = join(mainRepo, '..');
    const bare = join(root, 'origin.git');
    const oldSha = git(mainRepo, 'rev-parse', 'HEAD');

    const featureWt = join(root, 'wt-feature');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/work', featureWt, 'main');

    // Advance origin/main without touching mainRepo or featureWt.
    const pusher = join(root, 'pusher');
    git(root, 'clone', '-q', bare, pusher);
    const newSha = commitFile(pusher, 'landed.txt', 'merged from PR\n');
    git(pusher, 'push', '-q', 'origin', 'main');

    return { mainRepo, featureWt, oldSha, newSha, bare };
  }

  it('fast-forwards a clean main checkout when merging from a linked worktree', () => {
    const { mainRepo, featureWt, newSha } = makeWorktreePair();
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(newSha);
      expect(readFileSync(join(mainRepo, 'landed.txt'), 'utf8')).toBe('merged from PR\n');
      expect(result.stdout).toContain(`updated main in ${realpathSync(mainRepo)} to ${newSha.slice(0, 12)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a dirty main checkout untouched with a warning and still exits 0', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, 'base.txt'), 'dirty local edit\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(readFileSync(join(mainRepo, 'base.txt'), 'utf8')).toBe('dirty local edit\n');
      expect(result.stderr).toContain('has uncommitted changes; left untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches a worktree marked with .kookr-protected', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, '.kookr-protected'), 'prod\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(result.stderr).toContain('is protected (.kookr-protected); left untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a diverged main checkout untouched with a warning and still exits 0', () => {
    const { mainRepo, featureWt } = makeWorktreePair();
    const localSha = commitFile(mainRepo, 'local-only.txt', 'unpushed\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(localSha);
      expect(result.stderr).toContain('could not fast-forward main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a colliding untracked file in main untouched with a warning and exits 0', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, 'landed.txt'), 'local untracked scratch\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(readFileSync(join(mainRepo, 'landed.txt'), 'utf8')).toBe('local untracked scratch\n');
      expect(result.stderr).toContain('could not fast-forward main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fast-forwards refs/heads/main when no worktree has main checked out', () => {
    const { mainRepo, featureWt, newSha } = makeWorktreePair();
    git(mainRepo, 'checkout', '-q', '-b', 'other-branch');
    const otherSha = git(mainRepo, 'rev-parse', 'HEAD');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'refs/heads/main')).toBe(newSha);
      // The checkout parked on other-branch stays undisturbed.
      expect(git(mainRepo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('other-branch');
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(otherSha);
      expect(result.stdout).toContain(`fast-forwarded local branch main to ${newSha.slice(0, 12)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not touch local main when merging a different repository via --repo', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'someone/else'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not touch local main when the PR merged into an integration branch', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair(INTEGRATION);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps exit 0 with a warning when fetching origin fails', () => {
    const { mainRepo, featureWt, oldSha, bare } = makeWorktreePair();
    rmSync(bare, { recursive: true, force: true });
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(result.stderr).toContain('could not fetch origin/main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('advisory CI checks (continue-on-error and non-required)', () => {
  const ADV_HEAD = '2a2b2c2d2e2f202122232425262728292a2b2c2d';
  const advReview = {
    commits: [{ oid: ADV_HEAD }],
    labels: [],
    comments: [],
  };
  const actionsApp = { id: 15368, slug: 'github-actions' };
  const makeCheckRun = (id: number, name: string, runId: number, conclusion: string) => ({
    id,
    name,
    app: actionsApp,
    check_suite: { id: 800 + runId },
    details_url: `https://github.com/owner/repo/actions/runs/${runId}/job/${id}`,
    status: 'completed',
    conclusion,
    started_at: '2026-12-13T10:00:00Z',
    completed_at: '2026-12-13T10:02:00Z',
    output: { annotations_count: 0 },
  });
  const ADVISORY_ROLLUP =
    '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}';

  it('merges via --watch without local-verified when only a continue-on-error job failed, and reports it', () => {
    const dir = makeStubDir({
      checksResponses: [ADVISORY_ROLLUP],
      watchExit: 1,
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, { GH_HAS_WATCH: '1' }, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
      expect(stderr).toContain('determinism: advisory-failed (continue-on-error)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges via the poll loop when only a continue-on-error job failed, and reports it', () => {
    const dir = makeStubDir({
      checksResponses: [ADVISORY_ROLLUP],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits on the poll loop when a failing job belongs to an in-progress workflow run, then merges once the workflow concludes success', () => {
    const POLL1_ROLLUP =
      '{"statusCheckRollup":[{"name":"unittest","status":"IN_PROGRESS","conclusion":""},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"UNKNOWN"}';
    // Classifier reads check-runs twice per poll (first + verify pass), so
    // poll 1 consumes sequence entries 1 & 2 (in_progress) and poll 2 consumes
    // entries 3 & 4 (completed/success).
    const dir = makeStubDir({
      checksResponses: [POLL1_ROLLUP, POLL1_ROLLUP, ADVISORY_ROLLUP],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRunSequence: {
        '10': [
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'in_progress', conclusion: null, run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'in_progress', conclusion: null, run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
        ],
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges when a non-required check failed and branch protection configures required_status_checks', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"experimental-probe","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'experimental-probe', 11, 'failure'),
        ],
      }),
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 811, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      requiredStatusChecksJson: JSON.stringify({ checks: [{ context: 'unittest' }] }),
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (experimental-probe (not-required))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses with exit 3 when a gating check ran and failed (workflow run concluded failure)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: localGateReview({ commits: [{ oid: ADV_HEAD }], comments: [localGateComment(ADV_HEAD)] }),
      checkRunsJson: JSON.stringify({
        total_count: 1,
        check_runs: [makeCheckRun(101, 'unittest', 10, 'failure')],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses when a required check fails even if continue-on-error let its workflow succeed', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"macos","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 1,
        check_runs: [makeCheckRun(102, 'macos', 10, 'failure')],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
      requiredStatusChecksJson: JSON.stringify({ checks: [{ context: 'macos' }] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses when both a gating check and an advisory check fail', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'failure'),
          makeCheckRun(102, 'determinism', 11, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
        '11': JSON.stringify({ id: 11, check_suite_id: 811, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
      expect(stderr).toContain('determinism: advisory-failed (continue-on-error)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
