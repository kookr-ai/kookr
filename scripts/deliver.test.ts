import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  EXIT_NEEDS_DECISION,
  EXIT_NO_VERDICT,
  EXIT_OK,
  STEP_NAMES,
  UsageError,
  bodyFilePath,
  deliver,
  parseArgs,
  realDeps,
  verdictState,
  type Commands,
  type DeliverDeps,
  type RunResult,
} from './deliver.js';

const CMDS: Commands = { bash: 'bash', node: 'node', repoRoot: '/repo' };
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const BODY = '/tmp/body.md';
/** Git root of the current directory in the fakes: a checkout other than the script's own `/repo`. */
const WORKTREE = '/work';

function verdictComment(verdict: 'pass' | 'block', sha: string, createdAt: string, lane?: string, laneFallback?: string) {
  return {
    authorAssociation: 'MEMBER',
    body: [
      '<!-- kookr-independent-review -->',
      `kookr-review-verdict: ${verdict}`,
      ...(lane ? [`review-lane: ${lane}`] : []),
      ...(laneFallback ? [`review-lane-fallback: ${laneFallback}`] : []),
      `review-head-sha: ${sha}`,
      '',
    ].join('\n'),
    createdAt,
  };
}

function prView(comments: Array<{ body: string; createdAt: string; authorAssociation?: string }>, head = HEAD): string {
  return JSON.stringify({ comments, commits: [{ oid: OLD_HEAD }, { oid: head }] });
}

/** Short label for a recorded call, used to assert the step order. */
function label(cmd: string, args: string[]): string {
  if (cmd === 'bash') return args[0].split('/').pop()!;
  if (cmd === 'node') return `kookr ${args.slice(1, 3).join(' ')}`.trim();
  return `${cmd} ${args.slice(0, 2).join(' ')}`;
}

interface FakeOptions {
  /** Exit code per call label; default 0. */
  codes?: Record<string, number>;
  /** Successive `gh pr view` outputs; the last one repeats. */
  views?: string[];
  existingPr?: string;
  bodyExists?: boolean;
  /** stdout of `git rev-parse --show-toplevel`; default WORKTREE. */
  toplevel?: string;
  /** Environment snapshot for review-lane policy resolution; defaults to `{}` (hermetic). */
  env?: Record<string, string | undefined>;
}

function fakeDeps(o: FakeOptions = {}) {
  const calls: string[] = [];
  const argvs: string[][] = [];
  const writes: string[] = [];
  const logs: string[] = [];
  const files = new Set<string>(o.bodyExists ? [BODY] : []);
  let clock = 0;
  let viewIndex = 0;
  let created = false;
  const deps: DeliverDeps = {
    run(cmd, args): RunResult {
      const l = label(cmd, args);
      calls.push(l);
      argvs.push([cmd, ...args]);
      const code = o.codes?.[l] ?? 0;
      let stdout = '';
      if (l === 'git rev-parse --abbrev-ref') stdout = 'feat/x\n';
      else if (l === 'git rev-parse --show-toplevel') stdout = o.toplevel ?? `${WORKTREE}\n`;
      else if (l === 'git log -1') stdout = 'feat(x): do it\n';
      else if (l === 'gh pr list') stdout = o.existingPr ?? (created ? '42\n' : '');
      else if (l === 'gh pr create') created = true;
      else if (l === 'gh pr view') {
        const views = o.views ?? [prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z')])];
        stdout = views[Math.min(viewIndex++, views.length - 1)];
      } else if (l === 'kookr pr-checklist scaffold') stdout = '## Summary\n';
      return { code, stdout };
    },
    writeFile(path) {
      writes.push(path);
      files.add(path);
    },
    fileExists: (path) => files.has(path),
    async sleep(ms) {
      clock += ms;
    },
    now: () => clock,
    log: (line) => logs.push(line),
    env: o.env ?? {},
  };
  /** Full argv of the first recorded call whose label is `l`. */
  const argvOf = (l: string) => argvs[calls.indexOf(l)];
  return { deps, calls, writes, logs, argvOf };
}

function opts(...argv: string[]) {
  return parseArgs(['--specialists', 'independent-review', '--body-file', BODY, '--poll-interval', '10', ...argv]);
}

/** The step-defining calls, without the lookups (branch, title, PR number). */
const STEP_CALLS = [
  'write-review-state-marker.sh',
  'write-pr-gate-marker.sh',
  'kookr pr-checklist scaffold',
  'kookr pr-checklist verify',
  'git push --set-upstream',
  'gh pr create',
  'gh pr view',
  'kookr merge 42',
];
const isStepCall = (c: string) => STEP_CALLS.includes(c) || c === 'gh pr edit';

describe('pnpm deliver --dry-run', () => {
  test('prints every step in order with its arguments and makes no call or write', async () => {
    const forbidden = () => {
      throw new Error('dry-run must not touch git, gh or the file system');
    };
    const logs: string[] = [];
    const deps: DeliverDeps = {
      run: forbidden,
      writeFile: forbidden,
      fileExists: forbidden,
      sleep: forbidden,
      now: forbidden,
      log: (line) => logs.push(line),
    };
    const code = await deliver(parseArgs(['--', '--dry-run', '--specialists', 'independent-review']), deps, CMDS);
    expect(code).toBe(EXIT_OK);

    const stepLines = logs.filter((l) => /^\d+\. /.test(l));
    expect(stepLines).toEqual(STEP_NAMES.map((name, i) => `${i + 1}. ${name}`));
    const text = logs.join('\n');
    expect(text).toContain('bash /repo/scripts/write-review-state-marker.sh --status approved --specialists independent-review');
    expect(text).toContain('bash /repo/scripts/write-pr-gate-marker.sh');
    expect(text).toContain('node /repo/bin/kookr.js pr-checklist scaffold --base main');
    expect(text).toContain('git push --set-upstream origin <current-branch>');
    expect(text).toContain('gh pr create --base main --head <current-branch>');
    expect(text).toContain('node /repo/bin/kookr.js merge <pr>');
  });

  test('honours --from/--to in the printed plan', async () => {
    const logs: string[] = [];
    const { deps } = fakeDeps();
    deps.log = (l) => logs.push(l);
    await deliver(parseArgs(['--dry-run', '--from', 'push', '--to', 'wait-verdict', '--pr', '7']), deps, CMDS);
    expect(logs.filter((l) => /^\d+\. /.test(l))).toEqual(['1. push', '2. pr', '3. wait-verdict']);
    expect(logs.join('\n')).toContain('gh pr view 7 --json comments,commits');
  });
});

describe('pnpm deliver run', () => {
  test('runs the seven steps in order and merges after a PASS for the PR head', async () => {
    const { deps, calls, writes, argvOf } = fakeDeps();
    const code = await deliver(opts(), deps, CMDS);
    expect(code).toBe(EXIT_OK);
    expect(calls.filter(isStepCall)).toEqual(STEP_CALLS);
    expect(writes).toEqual([BODY]);
    expect(argvOf('kookr pr-checklist verify')).toEqual([
      'node', '/repo/bin/kookr.js', 'pr-checklist', 'verify', '--pr-body', BODY, '--base', 'main',
    ]);
    expect(argvOf('git push --set-upstream')).toEqual(['git', 'push', '--set-upstream', 'origin', 'feat/x']);
    expect(argvOf('gh pr create')).toEqual([
      'gh', 'pr', 'create', '--base', 'main', '--head', 'feat/x', '--title', 'feat(x): do it', '--body-file', BODY,
    ]);
    expect(argvOf('gh pr view')).toEqual(['gh', 'pr', 'view', '42', '--json', 'comments,commits']);
    expect(argvOf('kookr merge 42')).toEqual(['node', '/repo/bin/kookr.js', 'merge', '42']);
  });

  test('updates the open PR instead of creating one, and keeps an existing body file', async () => {
    const { deps, calls, writes, argvOf } = fakeDeps({ existingPr: '42\n', bodyExists: true });
    const code = await deliver(opts('--title', 'my title', '--repo', 'o/r'), deps, CMDS);
    expect(code).toBe(EXIT_OK);
    expect(argvOf('gh pr edit')).toEqual([
      'gh', 'pr', 'edit', '42', '--title', 'my title', '--body-file', BODY, '--repo', 'o/r',
    ]);
    expect(argvOf('kookr merge 42')).toEqual(['node', '/repo/bin/kookr.js', 'merge', '42', '--repo', 'o/r']);
    expect(calls).toContain('gh pr edit');
    expect(calls).not.toContain('gh pr create');
    expect(calls).not.toContain('kookr pr-checklist scaffold');
    expect(writes).toEqual([]);
  });

  test.each([
    ['write-pr-gate-marker.sh', 'pr-gate-marker', 1],
    ['kookr pr-checklist verify', 'pr-body', 2],
    ['git push --set-upstream', 'push', 128],
    ['gh pr create', 'pr', 1],
  ])('a failing %s stops the run at step %s with its exit code', async (call, step, exitCode) => {
    const { deps, calls, logs } = fakeDeps({ codes: { [call]: exitCode } });
    const code = await deliver(opts(), deps, CMDS);
    expect(code).toBe(exitCode);
    expect(calls.at(-1)).toBe(call);
    expect(calls).not.toContain('kookr merge 42');
    expect(logs.at(-1)).toContain(`stopped at ${step}: step ${step} failed (exit ${exitCode})`);
  });

  test('a failing merge reports the merge step and its exit code', async () => {
    const { deps, logs } = fakeDeps({ codes: { 'kookr merge 42': 4 } });
    expect(await deliver(opts(), deps, CMDS)).toBe(4);
    expect(logs.at(-1)).toContain('stopped at merge: step merge failed (exit 4)');
  });

  test('without --specialists or --bypass-reason it stops at review-marker and runs nothing', async () => {
    const { deps, calls, logs } = fakeDeps();
    const code = await deliver(parseArgs(['--body-file', BODY]), deps, CMDS);
    expect(code).toBe(EXIT_NEEDS_DECISION);
    expect(calls).toEqual([]);
    expect(logs.at(-1)).toContain('stopped at review-marker');
  });

  test('--bypass-reason writes a bypass marker', async () => {
    const calls: string[][] = [];
    const { deps } = fakeDeps();
    const run = deps.run;
    deps.run = (cmd, args, o) => {
      calls.push([cmd, ...args]);
      return run(cmd, args, o);
    };
    await deliver(parseArgs(['--bypass-reason', 'typo only', '--to', 'review-marker']), deps, CMDS);
    expect(calls).toEqual([['bash', '/repo/scripts/write-review-state-marker.sh', '--status', 'bypass', '--reason', 'typo only']]);
  });

  test('step pr stops without calling gh when the PR body file is missing', async () => {
    const { deps, calls, logs } = fakeDeps();
    expect(await deliver(opts('--from', 'pr'), deps, CMDS)).toBe(EXIT_NEEDS_DECISION);
    expect(calls.filter((c) => c.startsWith('gh '))).toEqual([]);
    expect(logs.at(-1)).toContain(`stopped at pr: step pr: PR body ${BODY} is missing`);
  });

  test.each(['wait-verdict', 'merge'])('--from %s with no open PR stops with exit 4 before merging', async (from) => {
    const { deps, calls } = fakeDeps();
    expect(await deliver(opts('--from', from), deps, CMDS)).toBe(EXIT_NEEDS_DECISION);
    expect(calls).not.toContain('kookr merge 42');
  });

  test('a missing verdict stops before kookr merge once the wait times out', async () => {
    const { deps, calls, logs } = fakeDeps({ views: [prView([])] });
    const code = await deliver(opts('--wait-timeout', '30'), deps, CMDS);
    expect(code).toBe(EXIT_NO_VERDICT);
    expect(calls).not.toContain('kookr merge 42');
    // Polled at t=0,10,20,30 s, then gave up.
    expect(calls.filter((c) => c === 'gh pr view')).toHaveLength(4);
    expect(logs.at(-1)).toContain('stopped at wait-verdict: step wait-verdict: no independent-review verdict');
  });

  test('a PASS bound to an older head does not count; the run waits for the current head', async () => {
    const stale = prView([verdictComment('pass', OLD_HEAD, '2026-11-18T01:00:00Z')]);
    const fresh = prView([
      verdictComment('pass', OLD_HEAD, '2026-11-18T01:00:00Z'),
      verdictComment('pass', HEAD, '2026-11-18T02:00:00Z'),
    ]);
    const { deps, calls } = fakeDeps({ views: [stale, fresh] });
    expect(await deliver(opts('--from', 'wait-verdict', '--pr', '42'), deps, CMDS)).toBe(EXIT_OK);
    expect(calls).toEqual(['gh pr view', 'gh pr view', 'kookr merge 42']);
  });

  test('a BLOCK for the current head stops before kookr merge', async () => {
    const { deps, calls } = fakeDeps({ views: [prView([verdictComment('block', HEAD, '2026-11-18T01:00:00Z')])] });
    expect(await deliver(opts('--from', 'wait-verdict', '--pr', '42'), deps, CMDS)).toBe(EXIT_NEEDS_DECISION);
    expect(calls).toEqual(['gh pr view']);
  });

  test('--from/--to run only the selected steps', async () => {
    const { deps, calls } = fakeDeps({ bodyExists: true });
    expect(await deliver(opts('--from', 'pr-gate-marker', '--to', 'push'), deps, CMDS)).toBe(EXIT_OK);
    expect(calls.filter(isStepCall)).toEqual(['write-pr-gate-marker.sh', 'kookr pr-checklist verify', 'git push --set-upstream']);
  });
});

describe('default PR body file (issues #4200, #4209)', () => {
  const REAL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const DEFAULT_BODY = `${WORKTREE}/.tmp/kookr-deliver-feat_x.md`;
  const isInside = (root: string, file: string) => {
    const rel = relative(root, file);
    return !rel.startsWith('..') && !isAbsolute(rel);
  };

  test('without --body-file, pr-body scaffolds and verifies a file inside the git root of the current directory', async () => {
    const { deps, writes, argvOf } = fakeDeps();
    const code = await deliver(parseArgs(['--from', 'pr-body', '--to', 'pr']), deps, CMDS);
    expect(code).toBe(EXIT_OK);
    expect(writes).toEqual([DEFAULT_BODY]);
    expect(argvOf('kookr pr-checklist verify')).toContain(DEFAULT_BODY);
    expect(argvOf('gh pr create')).toContain(DEFAULT_BODY);
    // The script's own checkout (`/repo`) still provides bin/kookr.js…
    expect(argvOf('kookr pr-checklist verify')[1]).toBe('/repo/bin/kookr.js');
    // …but the body file is in the checkout being delivered, where verify accepts it.
    expect(isInside(WORKTREE, DEFAULT_BODY)).toBe(true);
    expect(isInside(CMDS.repoRoot, DEFAULT_BODY)).toBe(false);
  });

  test('run from another checkout, the default body file lands in that checkout, not the script\'s', async () => {
    // A real second repository, as `node /other-checkout/scripts/deliver.ts` run from
    // a different worktree sees it: the script lives in REAL_ROOT, the cwd is `other`.
    const other = mkdtempSync(join(tmpdir(), 'deliver-other-checkout-'));
    try {
      execFileSync('git', ['init', '-q', other]);
      const sub = join(other, 'nested', 'dir');
      mkdirSync(sub, { recursive: true });
      const otherRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: other, encoding: 'utf8' }).trim();
      const { deps, writes, argvOf } = fakeDeps();
      const fakeRun = deps.run;
      // Only the root lookup is real, run from a subdirectory of the other checkout.
      deps.run = (cmd, args, o) =>
        cmd === 'git' && args[1] === '--show-toplevel'
          ? { code: 0, stdout: execFileSync(cmd, args, { cwd: sub, encoding: 'utf8' }) }
          : fakeRun(cmd, args, o);
      const cmds: Commands = { bash: 'bash', node: 'node', repoRoot: REAL_ROOT };
      expect(await deliver(parseArgs(['--from', 'pr-body', '--to', 'pr-body']), deps, cmds)).toBe(EXIT_OK);
      const file = join(otherRoot, '.tmp', 'kookr-deliver-feat_x.md');
      expect(writes).toEqual([file]);
      expect(argvOf('kookr pr-checklist verify')).toContain(file);
      expect(isInside(REAL_ROOT, writes[0])).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test('outside a git repository the default body file stops the run with exit 4, before any write', async () => {
    const { deps, calls, writes, logs } = fakeDeps({ codes: { 'git rev-parse --show-toplevel': 128 }, toplevel: '' });
    expect(await deliver(parseArgs(['--from', 'pr-body']), deps, CMDS)).toBe(EXIT_NEEDS_DECISION);
    expect(writes).toEqual([]);
    expect(calls).not.toContain('kookr pr-checklist scaffold');
    expect(logs.at(-1)).toContain('stopped at pr-body: step pr-body: cannot resolve the git root of the current directory');
  });

  test('--body-file needs no git root lookup', async () => {
    const { deps, calls } = fakeDeps();
    expect(await deliver(opts('--from', 'pr-body', '--to', 'pr'), deps, CMDS)).toBe(EXIT_OK);
    expect(calls).not.toContain('git rev-parse --show-toplevel');
  });

  test('the default path is inside the real checkout and git-ignored, so it never changes the commit', () => {
    const file = bodyFilePath(parseArgs([]), REAL_ROOT, 'fix/issue-1');
    const rel = relative(REAL_ROOT, file);
    expect(rel).toBe(join('.tmp', 'kookr-deliver-fix_issue-1.md'));
    // `git check-ignore` exits 0 when the path is ignored and throws otherwise.
    expect(() => execFileSync('git', ['check-ignore', '-q', rel], { cwd: REAL_ROOT })).not.toThrow();
  });

  test('--dry-run prints the default body file under a checkout-root placeholder', async () => {
    const logs: string[] = [];
    const { deps } = fakeDeps();
    deps.log = (l) => logs.push(l);
    await deliver(parseArgs(['--dry-run', '--from', 'pr-body', '--to', 'pr']), deps, CMDS);
    const text = logs.join('\n');
    expect(text).toContain('--pr-body <checkout-root>/.tmp/kookr-deliver-<current-branch>.md');
    expect(text).toContain('--body-file <checkout-root>/.tmp/kookr-deliver-<current-branch>.md');
  });

  test('the real writeFile creates the missing parent directory (fresh worktree, no .tmp/)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deliver-test-'));
    try {
      const file = join(dir, '.tmp', 'nested', 'body.md');
      realDeps().writeFile(file, '## Summary\n');
      expect(readFileSync(file, 'utf-8')).toBe('## Summary\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a step that throws stops the run with a stop line instead of an uncaught error', async () => {
    const { deps, calls, logs } = fakeDeps();
    deps.writeFile = () => {
      throw new Error("ENOENT: no such file or directory, open '/repo/.tmp/x.md'");
    };
    const code = await deliver(opts('--from', 'pr-body'), deps, CMDS);
    expect(code).toBe(1);
    expect(calls).not.toContain('kookr pr-checklist verify');
    expect(logs.at(-1)).toBe("deliver: ✖ stopped at pr-body: step pr-body threw: ENOENT: no such file or directory, open '/repo/.tmp/x.md'");
  });
});

describe('verdictState', () => {
  test('a BLOCK that names no head stops the run', () => {
    const view = prView([{ authorAssociation: 'MEMBER', body: '<!-- kookr-independent-review -->\nkookr-review-verdict: block\n', createdAt: '2026-11-18T01:00:00Z' }]);
    expect(verdictState(view).kind).toBe('block');
  });

  test('an old BLOCK followed by no verdict on the new head means wait, not stop', () => {
    expect(verdictState(prView([verdictComment('block', OLD_HEAD, '2026-11-18T01:00:00Z')])).kind).toBe('wait');
  });

  test('a PASS from an author without write access is not a verdict: the run keeps waiting', () => {
    const forged = { ...verdictComment('pass', HEAD, '2026-11-18T01:00:00Z'), authorAssociation: 'NONE' };
    expect(verdictState(prView([forged])).kind).toBe('wait');
  });

  test('a PASS after a BLOCK on the same head stays blocked (sticky block)', () => {
    const view = prView([
      verdictComment('block', HEAD, '2026-11-18T01:00:00Z'),
      verdictComment('pass', HEAD, '2026-11-18T02:00:00Z'),
    ]);
    expect(verdictState(view).kind).toBe('block');
  });

  test('a PASS from the wrong review lane stops immediately when a lane is required', () => {
    const claudePass = prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z', 'claude')]);
    expect(verdictState(claudePass, 'agy')).toMatchObject({ kind: 'block', reason: expect.stringMatching(/review-lane 'agy'/) });
    const agyPass = prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z', 'agy')]);
    expect(verdictState(agyPass, 'agy')).toEqual({ kind: 'pass', head: HEAD });
  });

  test('wait-verdict stops with EXIT_NEEDS_DECISION on wrong-lane in Claude and Antigravity Kookr tasks, and accepts documented fallback', async () => {
    const { deps, calls, logs } = fakeDeps({
      existingPr: '42',
      views: [prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z', 'claude')])],
      env: { KOOKR_TASK_ID: 'task-1', KOOKR_AGENT_TYPE: 'claude-code' },
    });
    const code = await deliver(opts('--from', 'wait-verdict'), deps, CMDS);
    expect(code).toBe(EXIT_NEEDS_DECISION);
    expect(calls).not.toContain('kookr merge 42');
    expect(logs.at(-1)).toMatch(/review-lane 'agy'/);

    const agyWrong = fakeDeps({
      existingPr: '42',
      views: [prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z', 'agy')])],
      env: { KOOKR_TASK_ID: 'task-2', KOOKR_AGENT_TYPE: 'agy-cli' },
    });
    expect(await deliver(opts('--from', 'wait-verdict'), agyWrong.deps, CMDS)).toBe(EXIT_NEEDS_DECISION);
    expect(agyWrong.logs.at(-1)).toMatch(/review-lane 'claude'/);

    const agyFallback = fakeDeps({
      existingPr: '42',
      views: [prView([verdictComment('pass', HEAD, '2026-11-18T01:00:00Z', 'agy', 'claude quota exhausted (exit 3)')])],
      env: { KOOKR_TASK_ID: 'task-2', KOOKR_AGENT_TYPE: 'agy-cli' },
    });
    expect(await deliver(opts('--from', 'wait-verdict', '--to', 'wait-verdict'), agyFallback.deps, CMDS)).toBe(0);
  });
});

describe('parseArgs', () => {
  test.each([
    [['--from', 'nope']],
    [['--from', 'merge', '--to', 'push']],
    [['--specialists', 'x', '--bypass-reason', 'y']],
    [['--pr', 'abc']],
    [['--wait-timeout']],
    [['--bogus']],
    [['--body-file=']],
    [['--title', '']],
  ])('rejects %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });

  test('accepts --flag=value and a leading --', () => {
    const o = parseArgs(['--', '--from=push', '--pr=12', '--dry-run']);
    expect(o).toMatchObject({ from: 'push', pr: '12', dryRun: true, base: 'main' });
  });
});
