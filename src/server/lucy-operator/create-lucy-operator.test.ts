import { afterEach, describe, expect, test, vi } from 'vitest';

const registry = vi.hoisted(() => ({ summaries: [] as unknown[], scopeSource: undefined as ((allowedCwds: readonly string[]) => { taskChanges?: (taskId: string, filePath?: string) => Promise<unknown> }) | undefined }));
vi.mock('../routes/project-routes.js', () => ({ listProjectSummaries: async () => registry.summaries }));
vi.mock('./service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./service.js')>();
  return {
    ...actual,
    createLucyOperator: (deps: Parameters<typeof actual.createLucyOperator>[0]) => {
      registry.scopeSource = deps.scopeSource;
      return actual.createLucyOperator(deps);
    },
  };
});

import { closeSharedTerminalSnapshotWorker } from '../terminal-snapshot-worker.js';
import type { RouteDeps } from '../routes/shared.js';
import { buildLucyLookSource, buildLucyOperator, createLucyTaskChangesReader } from './create-lucy-operator.js';
import { PullRequestChanges } from '../task-changes-pr.js';
import type { GitRunner } from '../task-changes.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOW = new Date('2026-11-12T12:00:00Z');

/** Just enough of the server's route dependencies for her look-ups, each part recording what it was asked. */
function routeDeps(overrides: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const task = {
    id: 't1',
    name: 'Bake-off report',
    status: 'inProgress',
    prompt: 'Write the report',
    cwd: '/srv/work/kookr',
    agentType: 'claude-code',
    createdAt: NOW,
    updatedAt: NOW,
    sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'running' }],
  };
  const deps = {
    taskStore: { viewTasks: () => [task], getLifetimeSpendUsd: () => 698.26 },
    queue: {
      inspectActive: () => [{ agentId: 'kookr-s1', anomaly: { type: 'permission_blocked' } }],
      getAll: () => { throw new Error('getAll restores expired snoozes; her look-ups must only read'); },
    },
    // The board and a task's detail must not read a terminal; only `taskOutput` does (tests that use it override these).
    adapter: { captureDisplay: async () => { throw new Error('the board and a task\'s detail must not read a terminal'); } },
    githubStateStore: {
      getReferences: (taskId: string) => { asked.push(`refs:${taskId}`); return [{ type: 'pr', number: 3620 }]; },
      // No pull-request state is known unless a test says so.
      getTaskState: (taskId: string) => { asked.push(`prs:${taskId}`); return { prs: [] }; },
    },
    getQuotaStatus: () => ({ fiveHour: null, sevenDay: { utilization: 42, resetsAt: '2026-11-15T00:00:00Z' }, updatedAt: 1 }),
    taskTailStore: { getByTaskId: async () => { throw new Error('the board and a task\'s detail must not read a saved terminal tail'); } },
    ...overrides,
  };
  return { deps: deps as unknown as RouteDeps, asked };
}

describe('buildLucyLookSource', () => {
  test('the board reads the task list, the findings, the spend and the quota from the server', () => {
    const board = buildLucyLookSource(routeDeps().deps).board();
    expect(board.tasks).toEqual([expect.objectContaining({ id: 't1', name: 'Bake-off report', project: 'kookr', attention: 'it is blocked on a permission' })]);
    expect(board.lifetimeSpendUsd).toBe(698.26);
    expect(board.quota).toEqual({ fiveHour: null, sevenDay: { utilization: 42, resetsAt: '2026-11-15T00:00:00Z' } });
  });

  test('the spend comes from the live task list, and a task\'s live usage wins over its saved total (issue #4365)', () => {
    const started = new Date(Date.now() - 60 * 60_000);
    const task = (id: string, costUsd: number) => ({ id, name: id, status: 'completed', cwd: '/srv/work/kookr', agentType: 'claude-code', createdAt: started, updatedAt: started, finishedAt: started, sessions: [{ tmuxSession: `s-${id}`, lastStatus: 'completed' }], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd } });
    const { deps } = routeDeps({
      taskStore: { viewTasks: () => [task('t1', 1), task('t2', 2)], getLifetimeSpendUsd: () => 0 },
      tokenTracker: { getUsage: (id: string) => (id === 't1' ? { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 10 } : undefined) },
    });
    const source = buildLucyLookSource(deps);
    expect(source.board().spend24h).toMatchObject({ spentUsd: 12, tasks: 2 });
    expect(source.spend?.('7d')).toMatchObject({ window: '7d', spentUsd: 12 });
  });

  test('caches getSpend per window for 60s (#4469)', () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-11-12T12:00:00Z');
      vi.setSystemTime(start);
      const started = new Date(start.getTime() - 60 * 60_000);
      const task = { id: 't1', name: 't1', status: 'completed', cwd: '/srv/work/kookr', agentType: 'claude-code', createdAt: started, updatedAt: started, finishedAt: started, sessions: [{ tmuxSession: 's-1', lastStatus: 'completed' }], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 5 } };
      const viewTasks = vi.fn(() => [task]);
      const source = buildLucyLookSource(routeDeps({
        taskStore: { viewTasks, getLifetimeSpendUsd: () => 0 },
      }).deps);

      expect(source.spend?.('24h')).toMatchObject({ spentUsd: 5, tasks: 1 });
      const callsAfterFirst = viewTasks.mock.calls.length;
      // Within 60s, cached snapshot is returned without re-scanning tasks.
      vi.setSystemTime(new Date(start.getTime() + 30_000));
      expect(source.spend?.('24h')).toMatchObject({ spentUsd: 5, tasks: 1 });
      expect(viewTasks.mock.calls.length).toBe(callsAfterFirst);
      // Different window has its own cache entry.
      expect(source.spend?.('7d')).toMatchObject({ window: '7d', spentUsd: 5, tasks: 1 });
      expect(viewTasks.mock.calls.length).toBe(callsAfterFirst + 1);
      // After 60s, the 24h snapshot recomputes.
      vi.setSystemTime(new Date(start.getTime() + 60_001));
      expect(source.spend?.('24h')).toMatchObject({ spentUsd: 5, tasks: 1 });
      expect(viewTasks.mock.calls.length).toBe(callsAfterFirst + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('the board lists the questions tasks asked the operator, read from the ask service', () => {
    const record = { id: 'a1', taskId: 't1', question: 'Which database?', options: ['Postgres', 'SQLite'], allowText: false, state: 'pending', createdAt: NOW.getTime() - 60_000, expiresAt: NOW.getTime() + 600_000, nonce: 'n', delivery: { chatId: 1, messageId: 2 } };
    const { deps } = routeDeps({ asks: { service: { all: () => [record] } }, taskStore: { viewTasks: () => [], getTask: () => ({ name: 'Bake-off report' }), getLifetimeSpendUsd: () => 0 } });
    const board = buildLucyLookSource(deps).board();
    expect(board.asks).toEqual([expect.objectContaining({ id: 'a1', taskName: 'Bake-off report', state: 'pending' })]);
    expect(board.asks?.[0]).not.toHaveProperty('nonce');
  });

  test('each listed question says whether its task has ended, from the task store', () => {
    const record = (id: string, taskId: string) => ({ id, taskId, question: 'Which database?', options: ['Postgres'], allowText: false, state: 'pending', createdAt: NOW.getTime() - 60_000, expiresAt: NOW.getTime() + 600_000, nonce: 'n', delivery: { chatId: 1, messageId: 2 } });
    const tasks: Record<string, { name: string; status: string }> = { running: { name: 'A', status: 'inProgress' }, done: { name: 'B', status: 'completed' } };
    const { deps } = routeDeps({
      asks: { service: { all: () => [record('a1', 'running'), record('a2', 'done'), record('a3', 'deleted')] } },
      taskStore: { viewTasks: () => [], getTask: (id: string) => tasks[id], getLifetimeSpendUsd: () => 0 },
    });
    const asks = buildLucyLookSource(deps).board().asks ?? [];
    expect(asks.map((a) => [a.id, a.taskEnded]).sort()).toEqual([['a1', false], ['a2', true], ['a3', true]]);
  });

  test('without an ask service the board has no questions', () => {
    expect(buildLucyLookSource(routeDeps().deps).board().asks).toBeUndefined();
  });

  describe('a source limited to some folders (a remote chat, issue #4393)', () => {
    const recent = new Date(Date.now() - 60 * 60_000);
    const task = (id: string, name: string, cwd: string, session: string, costUsd = 1) => ({ id, name, status: 'inProgress', prompt: 'p', cwd, agentType: 'claude-code', createdAt: recent, updatedAt: recent, sessions: [{ tmuxSession: session, lastStatus: 'running' }], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd } });
    const record = (id: string, taskId: string) => ({ id, taskId, question: 'Which database?', options: ['Postgres'], allowText: false, state: 'pending', createdAt: NOW.getTime() - 60_000, expiresAt: NOW.getTime() + 600_000, nonce: 'n', delivery: { chatId: 1, messageId: 2 } });
    const tasks = [task('in1', 'Allowed work', '/srv/work/kookr', 's-in'), task('in2', 'Worktree work', '/srv/work/kookr/sub', 's-wt'), task('out1', 'Secret project', '/srv/work/other', 's-out', 50), task('out2', 'Prefix trap', '/srv/work/kookr-private', 's-trap')];
    const scoped = () => {
      const { deps } = routeDeps({
        // A project registry is wired: a scoped source must still not list every project in it.
        ledgerAnalytics: {}, projectConfigStore: {},
        taskStore: { viewTasks: () => tasks, getTask: (id: string) => tasks.find((t) => t.id === id), getLifetimeSpendUsd: () => 999 },
        queue: { inspectActive: () => ['s-in', 's-out'].map((agentId) => ({ agentId, anomaly: { type: 'permission_blocked' } })) },
        asks: { service: { all: () => [record('a-in', 'in1'), record('a-out', 'out1')] } },
        lucyPermissionNotices: { list: () => [{ promptId: 'p1', taskId: 'in1' }, { promptId: 'p2', taskId: 'out1' }] },
        githubStateStore: { getReferences: () => [], getTaskState: () => ({ prs: [] }) },
      });
      return buildLucyLookSource(deps, { allowedCwds: ['/srv/work/kookr/'] });
    };

    test('the board shows only the tasks inside the folders, with their findings and questions', () => {
      const board = scoped().board();
      expect(board.tasks.map((t) => t.id).sort()).toEqual(['in1', 'in2']);
      expect(board.tasks.find((t) => t.id === 'in1')?.attention).toBe('it is blocked on a permission');
      expect(board.asks?.map((a) => a.id)).toEqual(['a-in']);
    });

    test('a task outside them has no detail and no terminal', async () => {
      const source = scoped();
      expect(source.taskDetail('out1')).toBeNull();
      expect(source.taskDetail('out2')).toBeNull();
      expect(await source.taskOutput('out1')).toBeNull();
      expect(await source.taskChanges?.('out1')).toBeNull();
      expect(source.taskPullRequests?.('out1')).toEqual([]);
      expect(source.taskDetail('in1')).not.toBeNull();
    });

    test('the spend counts only the tasks inside the folders, and the all-time total is left out', () => {
      const source = scoped();
      const board = source.board();
      expect(board.lifetimeSpendUsd).toBeNull();
      expect(board.spend24h).toMatchObject({ spentUsd: 2, tasks: 2 });
      expect(JSON.stringify(board.spend24h)).not.toContain('other');
      const week = source.spend?.('7d');
      expect(week).toMatchObject({ spentUsd: 2, tasks: 2 });
      expect(week?.top.map((row) => row.taskId).sort()).toEqual(['in1', 'in2']);
    });

    test('the project list is built from the tasks it can see, not from the registry', async () => {
      registry.summaries = [{ displayName: 'Secret registry project', activeAgents: 1, findingCount: 0 }];
      expect((await scoped().projects()).map((p) => p.name)).toEqual(['kookr', 'sub']);
    });
  });

  test('a task\'s detail carries its linked pull requests', () => {
    const { deps, asked } = routeDeps();
    expect(buildLucyLookSource(deps).taskDetail('t1')).toMatchObject({ prompt: 'Write the report', references: ['PR #3620'] });
    expect(asked.sort()).toEqual(['prs:t1', 'refs:t1']);
  });

  describe('delivery facts', () => {
    const pr = (number: number, status: string, detectedFrom: string) => ({ ref: { type: 'pr', number, detectedFrom }, status });
    const withPrs = (prs: unknown[], refs: unknown[]) => routeDeps({ githubStateStore: { getReferences: () => refs, getTaskState: () => ({ prs }) } }).deps;

    test('a task\'s detail says which of its pull requests merged and which is still open', () => {
      const deps = withPrs([pr(12, 'merged', 'kookr-s1'), pr(15, 'open', 'kookr-s1')], [{ type: 'pr', number: 12 }, { type: 'pr', number: 15 }, { type: 'issue', number: 7 }]);
      const detail = buildLucyLookSource(deps).taskDetail('t1');
      expect(detail?.pullRequests).toEqual([{ number: 12, status: 'merged' }, { number: 15, status: 'open' }]);
      // Listed once, with its state: not again among the plain links.
      expect(detail?.references).toEqual(['issue #7']);
    });

    test('a pull request that the task\'s request only cites is not presented as its delivery', () => {
      const deps = withPrs([pr(9, 'merged', 'prompt'), pr(12, 'open', 'kookr-s1')], [{ type: 'pr', number: 9 }, { type: 'pr', number: 12 }]);
      const detail = buildLucyLookSource(deps).taskDetail('t1');
      expect(detail?.pullRequests).toEqual([{ number: 12, status: 'open' }]);
      // It stays a plain link, with no "merged" beside it.
      expect(detail?.references).toEqual(['PR #9']);
    });

    test('the board can read the same facts for the task lines it shows', () => {
      const board = buildLucyLookSource(withPrs([pr(9, 'merged', 'prompt'), pr(12, 'merged', 'kookr-s1')], [])).board();
      expect(board.pullRequestsOf?.('t1')).toEqual([{ number: 12, status: 'merged' }]);
    });

    test('board health tags and taskPullRequests use evaluatePRMergeReadiness and exclude prompt-cited PRs (issue #4367)', () => {
      const richPr = {
        ref: { type: 'pr', number: 12, detectedFrom: 'kookr-s1', owner: 'kookr-ai', repo: 'kookr', url: 'https://github.com/kookr-ai/kookr/pull/12' },
        title: 'Refactor auth',
        status: 'open',
        mergeable: 'CONFLICTING',
        reviewDecision: 'changes_requested',
        checks: [
          { name: 'unit', status: 'completed', conclusion: 'failure' },
          { name: 'lint', status: 'completed', conclusion: 'timed_out' },
          { name: 'e2e', status: 'in_progress', conclusion: null },
          { name: 'build', status: 'completed', conclusion: 'success' },
        ],
        unresolvedThreads: [
          { id: 'u1', isResolved: false, author: 'bob', body: 'Fix null check', path: 'src/a.ts', line: 10, createdAt: NOW.toISOString() },
          { id: 'u2', isResolved: true, author: 'carol', body: 'Done', createdAt: NOW.toISOString() },
        ],
        delivery: {
          stage: 'reverted',
          integrationBranch: 'staging',
          revert: { revertCommit: 'deadbeef', attempt: 1, maxAttempts: 3, needsHuman: false, failingTests: ['FAIL src/a.test.ts'] },
        },
      };
      const promptPr = { ...richPr, ref: { ...richPr.ref, number: 9, detectedFrom: 'prompt' }, title: 'Prompt cited' };
      const source = buildLucyLookSource(withPrs([promptPr, richPr], []));

      expect(source.board().pullRequestsOf?.('t1')).toEqual([{
        number: 12,
        status: 'open',
        mergeable: 'CONFLICTING',
        reviewDecision: 'changes_requested',
        failingCheckCount: 2,
        pendingCheckCount: 1,
        unresolvedThreadCount: 1,
        deliveryStage: 'reverted',
      }]);
      expect(source.taskPullRequests?.('t1')).toEqual([{
        number: 12,
        status: 'open',
        title: 'Refactor auth',
        mergeable: 'CONFLICTING',
        reviewDecision: 'changes_requested',
        failingChecks: ['unit', 'lint'],
        pendingChecks: ['e2e'],
        unresolvedThreads: [{ author: 'bob', body: 'Fix null check', path: 'src/a.ts', line: 10 }],
        delivery: {
          stage: 'reverted',
          integrationBranch: 'staging',
          attempt: 1,
          maxAttempts: 3,
          needsHuman: false,
          failingTests: ['FAIL src/a.test.ts'],
        },
      }]);
    });
  });

  test('only the terminal look-up reads a terminal or a saved terminal tail', async () => {
    const source = buildLucyLookSource(routeDeps().deps);
    source.board();
    source.taskDetail('t1');
    await source.projects();
    expect(Object.keys(source).sort()).toEqual(['board', 'projects', 'spend', 'taskChanges', 'taskDetail', 'taskOutput', 'taskPullRequests']);
  });

  describe('createLucyTaskChangesReader (issue #4366)', () => {
    const baseTask = (cwd: string, createdAt = NOW) => ({
      id: 't1',
      name: 'Feature work',
      status: 'inProgress' as const,
      cwd,
      createdAt,
      updatedAt: NOW,
      sessions: [{ tmuxSession: 's1', lastStatus: 'running', gitBranch: 'feat-branch' }],
    });

    test('computes worktree summary, commits ahead, uncommitted status, last commit subject, and enforces allow-list on patch mode', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kookr-lucy-changes-'));
      try {
        const runGit: GitRunner = async (args) => {
          if (args[0] === 'rev-parse') return { ok: true, stdout: `${dir}\n` };
          if (args[0] === 'branch') return { ok: true, stdout: 'feat-branch\n' };
          if (args[0] === 'merge-base') return args[1] === 'origin/staging' ? { ok: true, stdout: 'abc123\n' } : { ok: false, exitCode: 1, stdout: '', tooLarge: false };
          if (args[0] === 'rev-list') return { ok: true, stdout: '2\n' };
          if (args[0] === 'diff' && args.includes('--numstat')) return { ok: true, stdout: '5\t1\tsrc/a.ts\0' };
          if (args[0] === 'diff' && args.includes('--name-status')) return { ok: true, stdout: 'M\0src/a.ts\0' };
          if (args[0] === 'ls-files') return { ok: true, stdout: '' };
          if (args[0] === 'status') return { ok: true, stdout: ' M src/a.ts\0' };
          if (args[0] === 'log') return { ok: true, stdout: 'feat: add a\n' };
          if (args[0] === 'diff' && args.includes('--no-color')) {
            return { ok: true, stdout: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n' };
          }
          return { ok: false, exitCode: 1, stdout: '', tooLarge: false };
        };
        const reader = createLucyTaskChangesReader(routeDeps().deps, runGit);
        const summary = await reader(baseTask(dir));
        expect(summary).toEqual({
          kind: 'summary',
          source: 'worktree',
          baseRef: 'origin/staging',
          branch: 'feat-branch',
          commitsAhead: 2,
          hasUncommitted: true,
          lastCommitSubject: 'feat: add a',
          truncated: false,
          files: [{ path: 'src/a.ts', status: 'modified', added: 5, removed: 1 }],
        });
        expect(await reader(baseTask(dir), 'src/a.ts')).toMatchObject({
          kind: 'patch',
          source: 'worktree',
          path: 'src/a.ts',
        });
        expect(await reader(baseTask(dir), 'not-changed.ts')).toEqual({
          kind: 'not_in_change_list',
          path: 'not-changed.ts',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('falls back to PullRequestChanges for own PRs when worktree is gone, ignoring prompt-cited PRs', async () => {
      const missingDir = join(tmpdir(), 'kookr-lucy-missing-wt-' + Date.now());
      const ownPr = {
        ref: { type: 'pr' as const, owner: 'kookr-ai', repo: 'kookr', number: 42, url: 'https://github.com/kookr-ai/kookr/pull/42', detectedFrom: 's1' },
        status: 'merged' as const,
        branch: 'feat-branch',
        baseBranch: 'staging',
        createdAt: NOW,
      };
      const promptPr = {
        ref: { type: 'pr' as const, owner: 'kookr-ai', repo: 'kookr', number: 9, url: 'https://github.com/kookr-ai/kookr/pull/9', detectedFrom: 'prompt' },
        status: 'open' as const,
        branch: 'other-branch',
        baseBranch: 'staging',
        createdAt: new Date(NOW.getTime() + 60_000),
      };
      const prChanges = new PullRequestChanges(async (pr) => {
        expect(pr.number).toBe(42);
        return [{ filename: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, patch: '@@ -1,1 +1,2 @@\n-old\n+new' }];
      });
      const { deps } = routeDeps({
        githubStateStore: { getReferences: () => [], getTaskState: () => ({ prs: [promptPr, ownPr] }) },
      });
      const reader = createLucyTaskChangesReader(deps, undefined, prChanges);
      expect(await reader(baseTask(missingDir))).toMatchObject({
        kind: 'summary',
        source: 'pull_request',
        pullRequestNumber: 42,
        files: [{ path: 'src/a.ts', status: 'modified', added: 3, removed: 1 }],
      });
      expect(await reader(baseTask(missingDir), 'src/a.ts')).toMatchObject({ kind: 'patch', source: 'pull_request', path: 'src/a.ts' });
      expect(await reader(baseTask(missingDir), 'secret.env')).toEqual({ kind: 'not_in_change_list', path: 'secret.env' });

      const noOwnPr = routeDeps({
        githubStateStore: { getReferences: () => [], getTaskState: () => ({ prs: [promptPr] }) },
      }).deps;
      expect(await createLucyTaskChangesReader(noOwnPr, undefined, prChanges)(baseTask(missingDir))).toEqual({
        kind: 'unavailable',
        reason: 'worktree_gone',
      });
    });
  });

  describe('taskOutput (issue #3683)', () => {
    afterEach(() => closeSharedTerminalSnapshotWorker());
    const redrawn = Array.from({ length: 30 }, (_, i) => `\x1b[2J\x1b[Hbuilding\r\nstep ${i % 2}`).join('');

    test('a running task: the live terminal is rendered, not passed on raw', async () => {
      const captured: string[] = [];
      const { deps } = routeDeps({ adapter: { captureDisplay: async (name: string) => { captured.push(name); return redrawn; } } });
      const output = await buildLucyLookSource(deps).taskOutput('t1');
      expect(captured).toEqual(['kookr-s1']);
      expect(output).toEqual({ live: true, text: 'building\nstep 1' });
    }, 30_000);

    test('an ended task: the saved tail is rendered', async () => {
      const ended = { id: 't1', name: 'x', status: 'completed', updatedAt: NOW, sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'completed' }] };
      const { deps } = routeDeps({
        taskStore: { viewTasks: () => [ended], getLifetimeSpendUsd: () => 0 },
        taskTailStore: { getByTaskId: async () => ({ text: '\x1b[32mall done\x1b[0m\r\n' }) },
      });
      expect(await buildLucyLookSource(deps).taskOutput('t1')).toEqual({ live: false, text: 'all done' });
    }, 30_000);

    test('a live capture that fails falls back to the saved tail; with neither there is no output', async () => {
      const failing = { captureDisplay: async () => { throw new Error('session gone'); } };
      const withTail = routeDeps({ adapter: failing, taskTailStore: { getByTaskId: async () => ({ text: 'saved\r\n' }) } }).deps;
      expect(await buildLucyLookSource(withTail).taskOutput('t1')).toEqual({ live: false, text: 'saved' });
      const without = routeDeps({ adapter: failing, taskTailStore: { getByTaskId: async () => null } }).deps;
      expect(await buildLucyLookSource(without).taskOutput('t1')).toBeNull();
    }, 30_000);
  });

  describe('list_projects with a project registry', () => {
    const registryDeps = () => routeDeps({ ledgerAnalytics: {}, projectConfigStore: {} }).deps;
    const summary = (displayName: string, extra: Record<string, unknown>) => ({ project: `github.com/o/${displayName}`, displayName, activeAgents: 0, findingCount: 0, ...extra });

    test('marks where she may launch when launching is on, by the same rule the launcher uses', async () => {
      registry.summaries = [
        summary('tracked', { localPath: '/work/tracked', tracked: true }),
        summary('untracked', { localPath: '/work/untracked', tracked: false }),
        summary('nopath', { tracked: true }),
      ];
      expect(await buildLucyLookSource(registryDeps(), { launching: true }).projects()).toEqual([
        { name: 'tracked', activeTasks: 0, findings: 0, launchable: true },
        // Not tracked, but it has a folder here: the Launch dialog offers it, so she may launch in it (issue #4144).
        { name: 'untracked', activeTasks: 0, findings: 0, launchable: true },
        { name: 'nopath', activeTasks: 0, findings: 0, launchable: false },
      ]);
    });

    test('says nothing about launching when it is off for this install', async () => {
      registry.summaries = [summary('tracked', { localPath: '/work/tracked', tracked: true })];
      expect(await buildLucyLookSource(registryDeps()).projects()).toEqual([{ name: 'tracked', activeTasks: 0, findings: 0 }]);
    });
  });

  test('without a project registry, projects come from the task list', async () => {
    expect(await buildLucyLookSource(routeDeps().deps).projects()).toEqual([{ name: 'kookr', activeTasks: 1, findings: 1 }]);
  });
});

describe('buildLucyOperator', () => {
  test('gives the route nothing when the setting is off or absent', () => {
    expect(buildLucyOperator(routeDeps().deps)).toBeUndefined();
    expect(buildLucyOperator(routeDeps({ lucyOperatorConfig: { enabled: false } }).deps)).toBeUndefined();
  });

  test('gives the route the reason when it is switched on but unusable', () => {
    const result = buildLucyOperator(routeDeps({ lucyOperatorConfig: { enabled: true, ok: false, reason: 'needs a key', warnings: [] } }).deps);
    expect(result).toEqual({ unavailableReason: 'needs a key' });
  });

  test('builds the service for a Baseten configuration too', () => {
    const model = { apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:9', reasoningEffort: 'medium' as const };
    const result = buildLucyOperator(routeDeps({ lucyOperatorConfig: { enabled: true, ok: true, provider: 'baseten', warnings: [], model } }).deps);
    expect(result?.service?.isBusy('c1')).toBe(false);
  });

  test('gives the route a service when it is switched on and usable', () => {
    const model = { apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:9', providers: [], reasoning: 'medium' as const };
    const result = buildLucyOperator(routeDeps({ lucyOperatorConfig: { enabled: true, ok: true, warnings: [], model } }).deps);
    expect(result?.service?.isBusy('c1')).toBe(false);
  });

  test('shares one PullRequestChanges cache across scoped source calls within 60s (#4650)', async () => {
    const missingDir = join('/srv/work/kookr', 'missing-wt-' + Date.now());
    const task = {
      id: 't-pr-cache',
      name: 'PR cache test',
      status: 'completed' as const,
      prompt: 'p',
      cwd: missingDir,
      agentType: 'claude-code',
      createdAt: NOW,
      updatedAt: NOW,
      sessions: [{ tmuxSession: 's1', lastStatus: 'completed', gitBranch: 'feat-branch' }],
    };
    const ownPr = {
      ref: { type: 'pr' as const, owner: 'kookr-ai', repo: 'kookr', number: 77, url: 'https://github.com/kookr-ai/kookr/pull/77', detectedFrom: 's1' },
      status: 'merged' as const,
      branch: 'feat-branch',
      baseBranch: 'staging',
      createdAt: NOW,
    };
    const fetchPage = vi.fn(async () => [{ filename: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1,1 +1,1 @@\n-a\n+b' }]);
    let nowMs = NOW.getTime();
    const prChanges = new PullRequestChanges(fetchPage, () => nowMs);
    const model = { apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:9', providers: [], reasoning: 'medium' as const };
    const deps = routeDeps({
      lucyOperatorConfig: { enabled: true, ok: true, warnings: [], model },
      taskStore: { viewTasks: () => [task], getTask: (id: string) => (id === task.id ? task : undefined), getLifetimeSpendUsd: () => 0 },
      githubStateStore: { getReferences: () => [], getTaskState: () => ({ prs: [ownPr] }) },
    }).deps;

    registry.scopeSource = undefined;
    buildLucyOperator(deps, {}, prChanges);
    expect(registry.scopeSource).toBeDefined();

    const first = await registry.scopeSource!(['/srv/work/kookr']).taskChanges?.('t-pr-cache');
    nowMs += 30_000;
    const second = await registry.scopeSource!(['/srv/work/kookr']).taskChanges?.('t-pr-cache');

    expect(first).toMatchObject({ kind: 'summary', source: 'pull_request', pullRequestNumber: 77 });
    expect(second).toMatchObject({ kind: 'summary', source: 'pull_request', pullRequestNumber: 77 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  test('falls back to deps.pullRequestChanges when no explicit pullRequests argument is passed (#4696)', async () => {
    const missingDir = join('/srv/work/kookr', 'missing-wt-deps-' + Date.now());
    const task = {
      id: 't-pr-deps',
      name: 'PR deps cache test',
      status: 'completed' as const,
      prompt: 'p',
      cwd: missingDir,
      agentType: 'claude-code',
      createdAt: NOW,
      updatedAt: NOW,
      sessions: [{ tmuxSession: 's1', lastStatus: 'completed', gitBranch: 'feat-branch' }],
    };
    const ownPr = {
      ref: { type: 'pr' as const, owner: 'kookr-ai', repo: 'kookr', number: 88, url: 'https://github.com/kookr-ai/kookr/pull/88', detectedFrom: 's1' },
      status: 'merged' as const,
      branch: 'feat-branch',
      baseBranch: 'staging',
      createdAt: NOW,
    };
    const fetchPage = vi.fn(async () => [{ filename: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -0,0 +1,1 @@\n+x' }]);
    const prChanges = new PullRequestChanges(fetchPage);
    const model = { apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:9', providers: [], reasoning: 'medium' as const };
    const deps = routeDeps({
      lucyOperatorConfig: { enabled: true, ok: true, warnings: [], model },
      pullRequestChanges: prChanges,
      taskStore: { viewTasks: () => [task], getTask: (id: string) => (id === task.id ? task : undefined), getLifetimeSpendUsd: () => 0 },
      githubStateStore: { getReferences: () => [], getTaskState: () => ({ prs: [ownPr] }) },
    }).deps;

    registry.scopeSource = undefined;
    buildLucyOperator(deps);
    expect(registry.scopeSource).toBeDefined();

    await prChanges.list({ owner: 'kookr-ai', repo: 'kookr', number: 88, url: ownPr.ref.url, branch: 'feat-branch', baseBranch: 'staging' });
    const result = await registry.scopeSource!(['/srv/work/kookr']).taskChanges?.('t-pr-deps');

    expect(result).toMatchObject({ kind: 'summary', source: 'pull_request', pullRequestNumber: 88 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});
