// Part of the kookr-merge.sh tests; see kookr-merge.test.ts for the overview.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLOSING_KEYWORD_CASES } from './closing-keyword-cases.js';
import {
  makeStubDir,
  runMerge,
  CLEAN,
  BLOCKED,
  REVIEWED_SHA,
  REVIEW_VIEW,
  KOOKR_BIN,
  closingRefs,
  makeCheckout,
  INTEGRATION,
} from './kookr-merge.test-support.js';

describe.each([true, false])('API head-branch deletion (#3641, modern gh: %s)', (modernGh) => {
  it('exits 0 after a merge from a linked worktree, and deletes the remote branch through the API', () => {
    // linkedWorktree: the stub fails any `gh pr merge --delete-branch` after the
    // remote merge, as gh does when the base branch is checked out in another
    // worktree. The wrapper must never pass that flag.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      linkedWorktree: true,
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.calls.join('\n')).not.toContain('--delete-branch');
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual([
        'api --method DELETE repos/owner/repo/git/refs/heads/paired/change',
      ]);
      expect(result.stdout).toContain('deleted head branch paired/change');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an already-deleted branch as gone and still exits 0', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      deleteExit: 1,
      deleteStderr: 'gh: Reference does not exist (HTTP 422)',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('head branch paired/change was already deleted');
      expect(result.stderr).not.toContain('was not deleted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns, with the command to finish the job, when the delete fails, but keeps exit 0 for the landed merge', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      deleteExit: 1,
      deleteStderr: 'gh: Resource not accessible by integration (HTTP 403)',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123']);
      expect(result.status).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.stderr).toContain('head branch paired/change was not deleted');
      expect(result.stderr).toContain("gh api --method DELETE 'repos/owner/repo/git/refs/heads/paired/change'");
      expect(result.stderr).toContain('HTTP 403');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('percent-encodes the branch name so a `#` or `?` cannot cut the path and delete another branch', () => {
    // Unencoded, `gh api` would treat `#42` as a URL fragment and DELETE
    // refs/heads/release/hot — a different branch.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      headRef: 'release/hot#42?x%y',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual([
        'api --method DELETE repos/owner/repo/git/refs/heads/release/hot%2342%3Fx%25y',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each([true, false])('closing-issue report after the merge (#3641, modern gh: %s)', (modernGh) => {
  function run(opts: Partial<Parameters<typeof makeStubDir>[0]>) {
    const dir = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh, ...opts });
    try {
      return runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reports a declared closing issue that is still open after the re-check, and keeps exit 0', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7], ['owner', 'repo', 8]),
      issueStates: { 'owner/repo#7': ['open', 'open'], 'owner/repo#8': ['closed'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.stderr).toContain(
      'issue owner/repo#7 is declared as closed by PR #123 but is still open — close it (gh issue close 7 --repo owner/repo)',
    );
    expect(result.stderr).not.toContain('owner/repo#8');
    // Read once, then re-checked once after the grace interval; #8 was closed
    // on the first read and is not re-read.
    const issueReads = result.calls.filter((call) => call.startsWith('api repos/owner/repo/issues/'));
    expect(issueReads).toEqual([
      'api repos/owner/repo/issues/7 --jq .state',
      'api repos/owner/repo/issues/8 --jq .state',
      'api repos/owner/repo/issues/7 --jq .state',
    ]);
  });

  it('does not report an issue GitHub closes during the grace interval', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': ['open', 'closed'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('still open');
    expect(result.stdout).toContain('every issue PR #123 declares as closing is closed');
  });

  it('looks a cross-repository closing issue up in its own repository', () => {
    const result = run({
      closingIssuesJson: closingRefs(['other-org', 'lib', 9]),
      issueStates: { 'other-org/lib#9': ['OPEN'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain('api repos/other-org/lib/issues/9 --jq .state');
    expect(result.stderr).toContain('issue other-org/lib#9 is declared as closed by PR #123 but is still open');
  });

  it('says nothing about issues when the PR declares none', () => {
    const result = run({});
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((call) => call.includes('--json closingIssuesReferences'))).toBe(true);
    expect(result.calls.some((call) => call.includes('/issues/'))).toBe(false);
    expect(result.stdout + result.stderr).not.toMatch(/closing is closed|still open/);
  });

  it('warns but keeps exit 0 when gh cannot read the closing references', () => {
    const result = run({ closingIssuesExit: 1 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('could not read the issues PR #123 declares as closing');
  });

  it('warns about an unreadable issue instead of calling it closed', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': [] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('could not read the state of closing issue owner/repo#7');
    expect(result.stdout).not.toContain('closing is closed');
  });

  it('skips the report when the merge did not land', () => {
    const result = run({ closingIssuesJson: closingRefs(['owner', 'repo', 7]), mergeExit: 1 });
    expect(result.status).toBe(1);
    expect(result.calls.some((call) => call.includes('closingIssuesReferences'))).toBe(false);
  });
});

describe('kookr merge dispatches the wrapper from any cwd (#3641)', () => {
  function runKookr(stubDir: string, cwd: string, args: string[]) {
    const result = spawnSync(process.execPath, [KOOKR_BIN, 'merge', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        KOOKR_HEAVY_JOB_LEASE_DIR: join(stubDir, 'lease'),
        KOOKR_MERGE_REQUIRE_REVIEW: '1',
        KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '1',
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '30',
      },
    });
    const callsFile = join(stubDir, 'calls.log');
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      calls: existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [],
    };
  }

  it('merges through the gated wrapper with a cwd outside the kookr repo', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      const result = runKookr(stub, elsewhere, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('independent-review gate: pass');
      expect(result.calls).toContain(`pr merge 123 --repo owner/repo --squash --match-head-commit ${REVIEWED_SHA}`);
      expect(result.calls).toContain('api --method DELETE repos/owner/repo/git/refs/heads/paired/change');
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('passes the wrapper exit code through (review gate block -> 4)', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: { ...REVIEW_VIEW, comments: [] } });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      const result = runKookr(stub, elsewhere, ['123', '--repo', 'owner/repo']);
      expect(result.status).toBe(4);
      expect(result.calls.some((call) => call.startsWith('pr merge 123'))).toBe(false);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('without --repo, runs gh from the caller\'s cwd so the PR resolves from that repository', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-')));
    try {
      const result = runKookr(stub, elsewhere, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain(`pr merge 123 --squash --match-head-commit ${REVIEWED_SHA}`);
      const cwds = new Set(readFileSync(join(stub, 'cwd.log'), 'utf8').trim().split('\n'));
      expect([...cwds]).toEqual([elsewhere]);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('stops the wrapper when only the kookr process is sent %s, so it cannot merge later', async (signal) => {
    // BLOCKED with zero checks keeps the wrapper polling until its timeout.
    // The signal goes to the node process alone (not its process group): the
    // wrapper must die with it rather than live on and merge. Each signal is
    // forwarded as SIGTERM, because bash defers a lone SIGINT while it waits
    // on a foreground command and would then carry on.
    const stub = makeStubDir({ checksResponses: [BLOCKED], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    const callsFile = join(stub, 'calls.log');
    const countPolls = () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, 'utf8').split('\n').filter((call) => call.includes('pr view 123')).length
        : 0;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    try {
      const child = spawn(process.execPath, [KOOKR_BIN, 'merge', '123', '--repo', 'owner/repo'], {
        cwd: elsewhere,
        stdio: 'ignore',
        env: {
          ...process.env,
          PATH: `${stub}:${process.env.PATH ?? ''}`,
          KOOKR_MERGE_REQUIRE_REVIEW: '1',
          KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '1',
          KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '60',
        },
      });
      const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
      const deadline = Date.now() + 20_000;
      while (countPolls() < 3 && Date.now() < deadline) await sleep(100);
      expect(countPolls()).toBeGreaterThanOrEqual(3);
      child.kill(signal);
      // The wrapper died of the forwarded SIGTERM: 128 + 15.
      expect(await exited).toBe(143);
      const pollsAtExit = countPolls();
      await sleep(2500);
      expect(countPolls()).toBe(pollsAtExit);
      expect(existsSync(join(stub, 'merged.marker'))).toBe(false);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 40_000);

  it('passes usage errors and --help through', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN] });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      expect(runKookr(stub, elsewhere, ['not-a-number']).status).toBe(2);
      const help = runKookr(stub, elsewhere, ['--help']);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Usage: kookr-merge <pr-number>');
      expect(help.calls).toEqual([]);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe('integration branch retarget (#3788)', () => {
  function run(opts: Partial<Parameters<typeof makeStubDir>[0]>, config: object | undefined, args = ['123']) {
    const repo = makeCheckout(config);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
    try {
      const result = runMerge(dir, {}, args, repo);
      return { ...result, edited: existsSync(join(dir, 'edited.marker')), base: readFileSync(join(dir, 'base.txt'), 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('without a config file never calls gh pr edit and merges as before', () => {
    const result = run({}, undefined);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.some((c) => c.startsWith('pr edit'))).toBe(false);
    expect(result.calls.some((c) => c.includes('defaultBranchRef'))).toBe(false);
    expect(result.stdout).not.toContain('retargeted');
  });

  it('retargets a PR aimed at the default branch, then merges', () => {
    const result = run({}, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(true);
    expect(result.base).toBe('staging');
    expect(result.stdout).toContain(
      'kookr-merge: retargeted PR #123 from main to staging (integration branch configured in .kookr/delivery-gate.json)',
    );
    const editIdx = result.calls.findIndex((c) => c === 'pr edit 123 --base staging');
    const waitIdx = result.calls.findIndex((c) => c.includes('--json statusCheckRollup'));
    expect(editIdx).toBeGreaterThanOrEqual(0);
    expect(editIdx).toBeLessThan(waitIdx);
    expect(result.merged).toBe(true);
  });

  it('does not edit a PR that already targets the integration branch', () => {
    const result = run({ baseRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
    expect(result.merged).toBe(true);
  });

  it('leaves a stacked PR (any other base) alone', () => {
    const result = run({ baseRef: 'feat/parent' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
  });

  it('leaves the integration branch\'s own promotion PR alone', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
  });

  it('skips retargeting when --repo names a different repository', () => {
    const result = run({}, INTEGRATION, ['123', '--repo', 'other/thing']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
    expect(result.calls.some((c) => c.includes('defaultBranchRef'))).toBe(false);
  });

  it('retargets when --repo names the checkout\'s own repository', () => {
    const result = run({}, INTEGRATION, ['123', '--repo', 'owner/repo']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(true);
  });

  it('fails closed, without merging, when gh pr edit fails', () => {
    const result = run({ editExit: 1 }, INTEGRATION);
    expect(result.status).toBe(1);
    expect(result.merged).toBe(false);
    expect(result.stderr).toContain('could not retarget PR #123 from main to staging');
  });

  // #3797: merging the promotion PR (staging -> main) through the wrapper must
  // not delete staging, or the train reports not-configured from then on.
  it('never deletes the configured integration branch after a merge', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.join('\n')).not.toContain('--method DELETE');
    expect(result.stdout).toContain(
      'kookr-merge: head branch staging is the integration branch (.kookr/delivery-gate.json); it was left in place',
    );
  });

  it('still deletes an ordinary head branch when an integration branch is configured', () => {
    const result = run({}, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/feat/x'))).toBe(true);
  });

  it('deletes a staging head branch of a different repository named by --repo', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION, ['123', '--repo', 'other/thing']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/staging'))).toBe(true);
  });

  it('without a config, a head branch named staging is deleted as before', () => {
    const result = run({ headRef: 'staging' }, undefined);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/staging'))).toBe(true);
  });
});

describe('closing issues after a merge into the integration branch (#3788)', () => {
  it('reports them as staying open, without waiting or looking them up', () => {
    const repo = makeCheckout(INTEGRATION);
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      headRef: 'feat/x',
      closingIssuesJson: closingRefs(['owner', 'repo', 7], ['owner', 'repo', 8]),
      issueStates: { 'owner/repo#7': ['open', 'open'], 'owner/repo#8': ['open'] },
    });
    try {
      const result = runMerge(dir, {}, ['123'], repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.stdout).toContain(
        'kookr-merge: closing issue(s) #7, #8 stay open until the integration train promotes this change to main',
      );
      expect(result.stderr).not.toContain('still open');
      expect(result.calls.some((c) => c.startsWith('api repos/owner/repo/issues/'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the still-open warning for a merge into the default branch', () => {
    const repo = makeCheckout();
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': ['open', 'open'] },
    });
    try {
      const result = runMerge(dir, {}, ['123'], repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('owner/repo#7 is declared as closed by PR #123 but is still open');
      expect(result.stdout).not.toContain('stay open until the integration train');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  describe('with the PR body (GitHub returns no references for a non-default base)', () => {
    function runBody(opts: Partial<Parameters<typeof makeStubDir>[0]>) {
      const repo = makeCheckout(INTEGRATION);
      const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
      try {
        return runMerge(dir, {}, ['123'], repo);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const LINE = (nums: string) =>
      `kookr-merge: closing issue(s) ${nums} stay open until the integration train promotes this change to main`;

    it('lists an issue named only by a closing keyword in the body', () => {
      const result = runBody({ prBody: 'Summary\n\nFixes: #42 and resolved #43' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(LINE('#42, #43'));
    });

    it('de-duplicates issues named by both the references and the body', () => {
      const result = runBody({
        closingIssuesJson: closingRefs(['owner', 'repo', 7]),
        prBody: 'closes #7, Closes #9',
      });
      expect(result.stdout).toContain(LINE('#7, #9'));
    });

    it('ignores cross-repository references and URLs in the body', () => {
      const result = runBody({
        prBody: 'Fixes other/repo#5, closes https://github.com/o/r/issues/6, see #8, fixes #10',
      });
      expect(result.stdout).toContain(LINE('#10'));
      expect(result.stdout).not.toContain('#5');
      expect(result.stdout).not.toContain('#6');
      expect(result.stdout).not.toContain('#8');
    });

    // The same table as closingIssueNumbersFromText (integration-train.test.ts),
    // so the two parsers cannot drift apart.
    it.each(CLOSING_KEYWORD_CASES)('body closing keywords: $name', ({ body, closes }) => {
      const result = runBody({ prBody: body });
      expect(result.status, result.stderr).toBe(0);
      if (closes.length === 0) expect(result.stdout).not.toContain('stay open until the integration train');
      else expect(result.stdout).toContain(LINE(closes.map((n) => `#${n}`).join(', ')));
    });

    it('prints no line without a keyword and without references', () => {
      const result = runBody({ prBody: 'Related to #3, part of the train.' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('stay open until the integration train');
    });
  });
});
