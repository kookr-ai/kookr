import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Task } from '../core/tasks.js';
import { aSession, aTask } from '../core/__fixtures__/task-builders.js';
import {
  reclaimAgedHungSuspectTasks,
  HungSuspectTtlReclaimMetrics,
  buildHungSuspectTtlDisposition,
  classifyHungSuspectSweepFailure,
  resolveReapDeliveredPr,
} from './hung-suspect-ttl-sweep.js';
import type { LifecycleDeps } from './agent-lifecycle.js';
import type { HungTaskLivenessEvidence } from '../core/hung-task-reaper.js';
import * as dispositionLedger from '../core/disposition-ledger.js';
import * as auditLog from '../core/audit-log.js';
import { reapHungTask } from './hung-task-reaper.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';
import { storeResolverWithMergedPr, type MergedPrFixture } from './__fixtures__/delivered-pr-resolver.js';

// Mock cleanupTaskWorktrees (fire-and-forget in terminateTask)
const mockCleanupTaskWorktrees = vi.fn().mockResolvedValue(undefined);
vi.mock('../adapters/git-worktree.js', () => ({
  cleanupTaskWorktrees: (...args: unknown[]) => mockCleanupTaskWorktrees(...args),
}));

vi.mock('./use-cases/request-task-reflect.js', () => ({
  removeReflectWorktree: vi.fn().mockResolvedValue(true),
}));

const NOW = new Date('2026-08-03T12:00:00.000Z');
const TTL_MS = 25 * 60_000;

function silentFor(ms: number): HungTaskLivenessEvidence {
  const last = NOW.getTime() - ms;
  return {
    lastHookEventAt: last,
    lastPaneChangeAt: last - 1_000,
    lastTokenActivityAt: last - 2_000,
  };
}

function makeHungTask(overrides: Partial<Task> = {}): Task {
  return aTask({
    id: 'task-1',
    status: 'inProgress',
    sessions: [aSession({ tmuxSession: 'kookr-hung', lastStatus: 'inProgress' })],
    ...overrides,
  });
}

function makeMockTaskStore(tasks: Task[]) {
  return {
    listTasks: vi.fn(() => tasks),
    viewTasks: vi.fn(() => tasks),
    getTask: vi.fn((id: string) => tasks.find((t) => t.id === id)),
    terminateTask: vi.fn(),
    updateSession: vi.fn(),
    updateSessionWorktreeHealth: vi.fn(),
    setCriteriaVerdict: vi.fn(),
    setDisposition: vi.fn(),
    clearPendingSignal: vi.fn(),
  } as any;
}

function makeLifecycleDeps(taskStore: any, overrides: Partial<LifecycleDeps> = {}): LifecycleDeps {
  return {
    adapter: { stop: vi.fn().mockResolvedValue(undefined) },
    monitor: { unregisterAgent: vi.fn() },
    taskStore,
    interactionLog: { append: vi.fn().mockResolvedValue(undefined) } as any,
    hookWatcher: { stop: vi.fn() },
    watchdog: { unregisterAgent: vi.fn() },
    queue: { purgeTask: vi.fn() },
    issueClaimRegistry: { safeReleaseAllFor: vi.fn().mockReturnValue([]) },
    onTaskOutcome: vi.fn(),
    ...overrides,
  };
}

describe('reclaimAgedHungSuspectTasks (issue #1935)', () => {
  let auditDir: string;
  let auditLogPath: string;
  let dispositionLedgerPath: string;

  beforeEach(async () => {
    auditDir = await mkdtemp(join(tmpdir(), 'hung-suspect-ttl-'));
    auditLogPath = join(auditDir, 'audit.jsonl');
    dispositionLedgerPath = join(auditDir, 'dispositions.jsonl');
  });

  afterEach(async () => {
    await rm(auditDir, { recursive: true, force: true });
  });

  it.each([
    ['disposition', 'reject'], ['audit', 'reject'],
    ['disposition', 'resolve'], ['audit', 'resolve'],
  ] as const)(
    'finishes the sweep and alert when %s writes never settle (%s later)',
    async (kind, settlement) => {
      const tasks = Array.from({ length: 8 }, (_, i) => makeHungTask({ id: `hung-${i}` }));
      const taskStore = makeMockTaskStore(tasks);
      const lifecycleDeps = makeLifecycleDeps(taskStore);
      const metrics = new HungSuspectTtlReclaimMetrics();
      const broadcastToAll = vi.fn();
      let resolveWrite!: () => void;
      let rejectWrite!: (err: Error) => void;
      const stalled = new Promise<void>((resolve, reject) => { resolveWrite = resolve; rejectWrite = reject; });
      const disposition = vi.spyOn(dispositionLedger, 'appendDispositionEntry').mockResolvedValue();
      const audit = vi.spyOn(auditLog, 'appendAuditRow').mockResolvedValue();
      const writer = kind === 'disposition' ? disposition : audit;
      writer.mockReturnValue(stalled);
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      const work = reclaimAgedHungSuspectTasks({
        taskStore, lifecycleDeps, auditLogPath, dispositionLedgerPath, broadcastToAll, metrics,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
      }, { now: NOW, ttlMs: TTL_MS });
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('TTL sweep stalled past 2500ms deadline')), 2500);
          }),
        ]);
        expect(taskStore.terminateTask).toHaveBeenCalledTimes(tasks.length);
        expect(lifecycleDeps.adapter.stop).toHaveBeenCalledTimes(tasks.length);
        expect(metrics.getSnapshot().reclaimedTotal).toBe(tasks.length);
        expect(broadcastToAll).toHaveBeenCalledTimes(1);
        expect(writer).toHaveBeenCalledTimes(1);
        expect(broadcastToAll.mock.calls[0][0].details).toContain('evidence');
        expect(broadcastToAll.mock.calls[0][0].details).toContain('durability unknown');
        if (settlement === 'resolve') resolveWrite();
        else rejectWrite(new Error('late disk failure'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(taskStore.terminateTask).toHaveBeenCalledTimes(tasks.length);
        expect(lifecycleDeps.adapter.stop).toHaveBeenCalledTimes(tasks.length);
        expect(metrics.getSnapshot().reclaimedTotal).toBe(tasks.length);
        expect(broadcastToAll).toHaveBeenCalledTimes(1);
        if (settlement === 'reject') {
          expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('late failure'));
        }
      } finally {
        clearTimeout(deadline);
        resolveWrite();
        await work.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 0));
        disposition.mockRestore();
        audit.mockRestore();
        errorLog.mockRestore();
      }
    },
  );

  it('shares the outstanding-write cap with the hard reaper across later sweeps', async () => {
    const hardTask = makeHungTask({ id: 'hard-reap' });
    const tasks = [hardTask, makeHungTask({ id: 'ttl-0' })];
    const taskStore = makeMockTaskStore(tasks);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    let finish!: () => void;
    const stalled = new Promise<void>((resolve) => { finish = resolve; });
    const disposition = vi.spyOn(dispositionLedger, 'appendDispositionEntry').mockReturnValue(stalled);
    const audit = vi.spyOn(auditLog, 'appendAuditRow').mockReturnValue(stalled);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broadcastToAll = vi.fn();
    try {
      const hard = await reapHungTask(hardTask, {
        ...silentFor(TTL_MS + 60_000), silentForMs: TTL_MS + 60_000,
        thresholdMs: TTL_MS, paneContent: 'frozen pane',
      }, { taskStore, lifecycleDeps, auditLogPath, dispositionLedgerPath });
      expect(hard.dispositionPersistence).toBe('timeout');
      expect(hard.auditPersistence).toBe('timeout');
      for (let i = 0; i < 3; i += 1) {
        // A new hung task and fresh deps each tick, as at the runtime boundaries.
        tasks[1] = makeHungTask({ id: `ttl-${i}` });
        await reclaimAgedHungSuspectTasks({
          taskStore, lifecycleDeps, auditLogPath, dispositionLedgerPath, broadcastToAll,
          isHungSuspect: (candidate) => candidate.id !== hardTask.id,
          getLiveness: () => silentFor(TTL_MS + 60_000), isHoldingOpenPr: () => false,
        }, { now: NOW, ttlMs: TTL_MS });
      }
      expect(disposition).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(broadcastToAll).toHaveBeenCalledTimes(3);
      expect(broadcastToAll.mock.calls[0][0].details).toContain('2 write(s) were not attempted');
    } finally {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      disposition.mockRestore();
      audit.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('terminates an aged hungSuspect task with hung_suspect_ttl disposition + audit + ledger', async () => {
    const task = makeHungTask();
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const broadcastToAll = vi.fn();
    const metrics = new HungSuspectTtlReclaimMetrics();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        dispositionLedgerPath,
        broadcastToAll,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual(['task-1']);
    expect(taskStore.terminateTask).toHaveBeenCalledWith('task-1', expect.anything());
    expect(taskStore.setDisposition).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({
        reason: 'hung_suspect_ttl',
        source: 'hung-suspect-ttl',
        outcome: 'terminated',
      }),
    );

    const rows = (await readFile(auditLogPath, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'task.hungSuspectTtlReclaimed',
      actor: 'system:hung-suspect-ttl',
      taskId: 'task-1',
      reason: 'hung_suspect_ttl',
      ttlMs: TTL_MS,
      outcome: 'terminated',
    });
    expect(rows[0].silentForMs).toBeGreaterThanOrEqual(TTL_MS);

    const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]).toMatchObject({
      taskId: 'task-1',
      disposition: 'needs-human',
      source: 'hung-suspect-ttl',
    });

    expect(broadcastToAll).toHaveBeenCalledTimes(1);
    expect(broadcastToAll).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'alert', severity: 'warning' }),
    );
    expect(metrics.getSnapshot()).toMatchObject({
      reclaimedTotal: 1,
      reclaimAttempted: 1,
      reclaimSucceeded: 1,
      lastCandidatesConsidered: 1,
    });
  });

  // Issues #3678 / #3983: the sweep shares the production delivered-PR
  // resolver, so its label follows the same attribution rules.
  describe('with the production resolver', () => {
    async function reclaimWith(fx: Omit<MergedPrFixture, 'task' | 'prNumber'>) {
      const task = makeHungTask({ id: 'delivered' });
      const taskStore = makeMockTaskStore([task]);
      const { resolveMergedPr } = storeResolverWithMergedPr({ task, prNumber: 77, ...fx });
      await reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps: makeLifecycleDeps(taskStore),
          auditLogPath,
          dispositionLedgerPath,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          resolveMergedPr,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      return taskStore.setDisposition.mock.calls[0]?.[1];
    }

    it('labels a PR merged into the integration branch delivered', async () => {
      const d = await reclaimWith({ baseBranch: 'staging', branches: { defaultBranch: 'main', integrationBranch: 'staging' } });
      expect(d).toMatchObject({ outcome: 'delivered_then_hung', deliveredPr: { number: 77 } });
    });

    it('does not label a PR merged into a feature branch delivered (issue #3983)', async () => {
      const d = await reclaimWith({ baseBranch: 'feat/parent', branches: { defaultBranch: 'main', integrationBranch: 'staging' } });
      expect(d.outcome).not.toBe('delivered_then_hung');
      expect(d.deliveredPr).toBeUndefined();
    });

    it('does not label a PR another task pushed delivered (issue #3678)', async () => {
      const d = await reclaimWith({ pushedBy: ['another-task'] });
      expect(d.outcome).not.toBe('delivered_then_hung');
      expect(d.deliveredPr).toBeUndefined();
    });
  });

  it('records delivered_then_hung + obsolete when a merged PR is attributed', async () => {
    const task = makeHungTask({ id: 'delivered' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        dispositionLedgerPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => ({ prNumber: 42, prUrl: 'https://example/pr/42' }),
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual(['delivered']);
    expect(taskStore.setDisposition).toHaveBeenCalledWith(
      'delivered',
      expect.objectContaining({
        reason: 'hung_suspect_ttl',
        outcome: 'delivered_then_hung',
        deliveredPr: { number: 42, url: 'https://example/pr/42' },
      }),
    );
    const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(ledgerRows[0].disposition).toBe('obsolete');
  });

  // Issue #3578 (task 02107c4f): the in-memory attribution came back empty
  // for a task whose PR had merged from the branch it pushed.
  it('falls back to the branch probe when the in-memory attribution is empty', async () => {
    const task = makeHungTask({ id: 'branch-delivered' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    let terminatedBeforeProbe: boolean | undefined;
    const resolveMergedPrByBranch = vi.fn(async () => {
      terminatedBeforeProbe = taskStore.terminateTask.mock.calls.length > 0;
      return { prNumber: 3575, prUrl: 'https://github.com/o/r/pull/3575' };
    });

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        dispositionLedgerPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => null,
        resolveMergedPrByBranch,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual(['branch-delivered']);
    expect(resolveMergedPrByBranch).toHaveBeenCalledWith(task);
    // The slot is already freed when the branch probe runs.
    expect(terminatedBeforeProbe).toBe(true);
    expect(taskStore.setDisposition).toHaveBeenCalledWith(
      'branch-delivered',
      expect.objectContaining({
        outcome: 'delivered_then_hung',
        deliveredPr: { number: 3575, url: 'https://github.com/o/r/pull/3575' },
      }),
    );
    const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(ledgerRows[0].disposition).toBe('obsolete');
    const auditRows = (await readFile(auditLogPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(auditRows[0]).toMatchObject({
      outcome: 'delivered_then_hung',
      deliveredPr: { number: 3575 },
    });
  });

  it('does not consult the branch probe when the in-memory attribution already found a PR', async () => {
    const task = makeHungTask({ id: 'store-delivered' });
    const taskStore = makeMockTaskStore([task]);
    const resolveMergedPrByBranch = vi.fn(async () => ({ prNumber: 9 }));

    await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps: makeLifecycleDeps(taskStore),
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => ({ prNumber: 42 }),
        resolveMergedPrByBranch,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(resolveMergedPrByBranch).not.toHaveBeenCalled();
    expect(taskStore.setDisposition).toHaveBeenCalledWith(
      'store-delivered',
      expect.objectContaining({ deliveredPr: { number: 42 } }),
    );
  });

  it('terminates every selected task before waiting on any branch probe', async () => {
    const first = makeHungTask({ id: 'first' });
    const second = makeHungTask({
      id: 'second',
      sessions: [aSession({ tmuxSession: 'kookr-hung-2', lastStatus: 'inProgress' })],
    });
    const taskStore = makeMockTaskStore([first, second]);
    // Record the real sequence; an expect() inside the probe mock would be
    // swallowed by resolveReapDeliveredPr's catch.
    const events: string[] = [];
    taskStore.terminateTask.mockImplementation((id: string) => { events.push(`terminate:${id}`); });
    let releaseFirstProbe: (value: null) => void = () => {};
    const resolveMergedPrByBranch = vi.fn((task: Task) => {
      events.push(`probe:${task.id}`);
      if (task.id === 'first') {
        return new Promise<null>((resolve) => { releaseFirstProbe = resolve; });
      }
      return Promise.resolve(null);
    });

    const pass = reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps: makeLifecycleDeps(taskStore),
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => null,
        resolveMergedPrByBranch,
      },
      { now: NOW, ttlMs: TTL_MS },
    );
    await vi.waitFor(() => expect(resolveMergedPrByBranch).toHaveBeenCalledTimes(2));
    releaseFirstProbe(null);
    const result = await pass;

    expect(result.reclaimedTaskIds).toEqual(['first', 'second']);
    expect(events).toEqual(['terminate:first', 'terminate:second', 'probe:first', 'probe:second']);
  });

  it('a throwing in-memory attribution does not abort the pass (label falls back to the branch probe)', async () => {
    const first = makeHungTask({ id: 'first' });
    const second = makeHungTask({
      id: 'second',
      sessions: [aSession({ tmuxSession: 'kookr-hung-2', lastStatus: 'inProgress' })],
    });
    const taskStore = makeMockTaskStore([first, second]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps: makeLifecycleDeps(taskStore),
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => { throw new Error('store broke'); },
        resolveMergedPrByBranch: async (task) => (task.id === 'second' ? { prNumber: 5 } : null),
      },
      { now: NOW, ttlMs: TTL_MS },
    );
    warn.mockRestore();

    expect(result.reclaimedTaskIds).toEqual(['first', 'second']);
    const byId = new Map(taskStore.setDisposition.mock.calls.map(([id, d]: [string, any]) => [id, d]));
    expect(byId.get('first')).toMatchObject({ outcome: 'terminated' });
    expect(byId.get('second')).toMatchObject({ outcome: 'delivered_then_hung', deliveredPr: { number: 5 } });
  });

  it('keeps terminated / needs-human when the branch probe rejects', async () => {
    const task = makeHungTask({ id: 'probe-error' });
    const taskStore = makeMockTaskStore([task]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps: makeLifecycleDeps(taskStore),
        dispositionLedgerPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        resolveMergedPr: () => null,
        resolveMergedPrByBranch: async () => { throw new Error('gh exploded'); },
      },
      { now: NOW, ttlMs: TTL_MS },
    );
    warn.mockRestore();

    expect(result.reclaimedTaskIds).toEqual(['probe-error']);
    const disposition = taskStore.setDisposition.mock.calls[0][1];
    expect(disposition.outcome).toBe('terminated');
    expect(disposition.deliveredPr).toBeUndefined();
    const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(ledgerRows[0].disposition).toBe('needs-human');
  });

  it('exempts a stranded-PR task (isHoldingOpenPr === true)', async () => {
    const task = makeHungTask({ id: 'stranded' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const isHoldingOpenPr = vi.fn(() => true);

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(taskStore.terminateTask).not.toHaveBeenCalled();
    expect(isHoldingOpenPr).toHaveBeenCalledWith(task);
  });

  it('is a no-op when lifecycleDeps is absent', async () => {
    const task = makeHungTask();
    const taskStore = makeMockTaskStore([task]);
    const broadcastToAll = vi.fn();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        auditLogPath,
        broadcastToAll,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(broadcastToAll).not.toHaveBeenCalled();
  });

  it('does nothing when no hungSuspect task is past the TTL', async () => {
    const fresh = makeHungTask({ id: 'fresh' });
    const taskStore = makeMockTaskStore([fresh]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const broadcastToAll = vi.fn();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        broadcastToAll,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(60_000),
        isHoldingOpenPr: () => false,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(broadcastToAll).not.toHaveBeenCalled();
  });

  it('with 7 synthetic hungSuspect fixtures, reclaim frees all of them', async () => {
    const tasks = Array.from({ length: 7 }, (_, i) => makeHungTask({ id: `h${i}` }));
    const taskStore = makeMockTaskStore(tasks);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        dispositionLedgerPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 5_000),
        isHoldingOpenPr: () => false,
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toHaveLength(7);
    expect(taskStore.terminateTask).toHaveBeenCalledTimes(7);
    expect(metrics.getSnapshot()).toMatchObject({
      reclaimedTotal: 7,
      reclaimAttempted: 7,
      reclaimSucceeded: 7,
    });
  });

  it('accumulates skip-reason counters; past-TTL needs_input reclaims (issues #2045 / #2072)', async () => {
    const underTtl = makeHungTask({ id: 'under' });
    const noLiveness = makeHungTask({ id: 'noliv' });
    const openPr = makeHungTask({ id: 'pr' });
    const needsInput = makeHungTask({ id: 'needs' });
    const taskStore = makeMockTaskStore([underTtl, noLiveness, openPr, needsInput]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();

    const liveness = new Map<string, HungTaskLivenessEvidence | undefined>([
      ['under', silentFor(60_000)],
      ['noliv', undefined],
      ['pr', silentFor(TTL_MS + 60_000)],
      ['needs', silentFor(TTL_MS + 60_000)],
    ]);

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => true,
        getLiveness: (t) => liveness.get(t.id),
        getQueuedAnomalyType: (t) => (t.id === 'needs' ? 'needs_input' : null),
        isHoldingOpenPr: (t) => (t.id === 'pr' ? true : false),
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    // #2072: past-TTL needs_input is attempted/reclaimed; open-PR failsafe stays.
    expect(result.reclaimedTaskIds).toEqual(['needs']);
    expect(taskStore.terminateTask).toHaveBeenCalledWith('needs', expect.anything());
    const snap = metrics.getSnapshot();
    expect(snap).toMatchObject({
      reclaimedTotal: 1,
      reclaimAttempted: 1,
      reclaimSucceeded: 1,
      skippedUnderTtl: 1,
      skippedNoLiveness: 1,
      skippedOpenPrFailsafe: 1,
      skippedOpenPrConfirmed: 1,
      skippedOpenPrUnknown: 0,
      skippedExemptAnomaly: 0,
      lastCandidatesConsidered: 4,
      lastAttemptedTaskIds: ['needs'],
    });
    expect(snap.lastOutcomes.find((o) => o.taskId === 'pr')?.outcome).toBe(
      'skipped_open_pr_confirmed',
    );
    expect(snap.lastOutcomes.find((o) => o.taskId === 'needs')?.outcome).toBe('selected');
    expect(result.selection?.skips.skipped_under_ttl).toBe(1);
  });

  it('issue #2072 fixture: non-exempt hungSuspect → reclaimAttempted ≥ 1 and reclaimed', async () => {
    const task = makeHungTask({ id: 'non-exempt-l1' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        getQueuedAnomalyType: () => 'stale_agent',
        isHoldingOpenPr: () => false,
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual(['non-exempt-l1']);
    const snap = metrics.getSnapshot();
    expect(snap.reclaimAttempted).toBeGreaterThanOrEqual(1);
    expect(snap.reclaimedTotal).toBe(1);
    expect(snap.lastAttemptedTaskIds).toEqual(['non-exempt-l1']);
    expect(snap.lastOutcomes).toEqual([
      expect.objectContaining({ taskId: 'non-exempt-l1', outcome: 'selected' }),
    ]);
  });

  it('issue #2072: terminal skip records task id (open-PR failsafe, no attempt)', async () => {
    const task = makeHungTask({ id: 'stranded-pr' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => true,
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(metrics.getSnapshot().reclaimAttempted).toBe(0);
    expect(metrics.getSnapshot().lastOutcomes).toEqual([
      expect.objectContaining({
        taskId: 'stranded-pr',
        outcome: 'skipped_open_pr_confirmed',
      }),
    ]);
    expect(metrics.getSnapshot()).toMatchObject({
      skippedOpenPrConfirmed: 1,
      skippedOpenPrUnknown: 0,
      skippedOpenPrFailsafe: 1,
    });
  });

  it('issue #2228: unknown open-PR hold increments unknown only on metrics (no attempt)', async () => {
    const task = makeHungTask({ id: 'unknown-pr' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => undefined,
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(metrics.getSnapshot().reclaimAttempted).toBe(0);
    expect(metrics.getSnapshot()).toMatchObject({
      skippedOpenPrConfirmed: 0,
      skippedOpenPrUnknown: 1,
      skippedOpenPrFailsafe: 1,
      lastOutcomes: [
        expect.objectContaining({
          taskId: 'unknown-pr',
          outcome: 'skipped_open_pr_unknown',
        }),
      ],
    });
  });

  it('issue #2228: metrics aggregate open-PR failsafe = confirmed + unknown', () => {
    const metrics = new HungSuspectTtlReclaimMetrics();
    metrics.recordSelection({
      candidatesConsidered: 3,
      skips: {
        skipped_no_liveness: 0,
        skipped_open_pr_confirmed: 1,
        skipped_open_pr_unknown: 2,
        skipped_under_ttl: 0,
        skipped_exempt_anomaly: 0,
        skipped_provider_paused: 0,
        skipped_supervision_wake_scheduled: 0,
      },
    });
    const snap = metrics.getSnapshot();
    expect(snap.skippedOpenPrConfirmed).toBe(1);
    expect(snap.skippedOpenPrUnknown).toBe(2);
    expect(snap.skippedOpenPrFailsafe).toBe(3);
  });

  it('issue #4162: a supervisor waiting on a scheduled wake is not terminated, the skip is counted, and other tasks still are', async () => {
    const supervisor = makeHungTask({ id: 'supervisor', sessions: [aSession({ tmuxSession: 'kookr-sv', lastStatus: 'inProgress' })] });
    const worker = makeHungTask({ id: 'worker', sessions: [aSession({ tmuxSession: 'kookr-w', lastStatus: 'inProgress' })] });
    const taskStore = makeMockTaskStore([supervisor, worker]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();
    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        isAwaitingScheduledWake: (task) => task.id === 'supervisor',
        metrics,
      },
      { now: NOW, ttlMs: TTL_MS },
    );
    expect(result.reclaimedTaskIds).toEqual(['worker']);
    expect(taskStore.terminateTask).not.toHaveBeenCalledWith('supervisor', expect.anything());
    expect(metrics.getSnapshot()).toMatchObject({
      skippedSupervisionWakeScheduled: 1,
      lastOutcomes: expect.arrayContaining([
        expect.objectContaining({ taskId: 'supervisor', outcome: 'skipped_supervision_wake_scheduled' }),
      ]),
    });
  });

  it('issue #2897: a post-terminate throw (broadcast) keeps the reclaimed task terminated — no rollback', async () => {
    // The sweep's summary broadcast runs AFTER the per-task terminate loop and
    // its metrics.recordReclaimed. If it throws, the tick's local boundary
    // catches it — but the already-terminated task must stay terminated and its
    // reclaim must stay counted (issue #2897 Risks: never roll back partial
    // progress or fabricate an all-or-nothing result).
    const task = makeHungTask();
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new HungSuspectTtlReclaimMetrics();
    const broadcastToAll = vi.fn(() => {
      throw new Error('broadcast socket exploded');
    });

    await expect(
      reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath,
          dispositionLedgerPath,
          broadcastToAll,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          metrics,
        },
        { now: NOW, ttlMs: TTL_MS },
      ),
    ).rejects.toThrow('broadcast socket exploded');

    // Partial progress survives the throw: the task was terminated + dispositioned
    // and the reclaim counted before the broadcast failed.
    expect(taskStore.terminateTask).toHaveBeenCalledWith('task-1', expect.anything());
    expect(taskStore.setDisposition).toHaveBeenCalledWith('task-1', expect.anything());
    expect(metrics.getSnapshot()).toMatchObject({ reclaimedTotal: 1, reclaimSucceeded: 1 });
  });

  it('issue #2897: sweep-failure metrics count, expose a sanitized category+timestamp, and clear on a later success', () => {
    const metrics = new HungSuspectTtlReclaimMetrics();
    // Baseline: no failure recorded.
    expect(metrics.getSnapshot()).toMatchObject({
      sweepFailuresTotal: 0,
      lastFailureCategory: null,
      lastFailureAtMs: null,
    });

    class SelectorBoom extends Error {
      override name = 'SelectorBoom';
    }
    metrics.recordSweepFailure(new SelectorBoom('raw secret detail'), 1_000);
    let snap = metrics.getSnapshot();
    expect(snap.sweepFailuresTotal).toBe(1);
    expect(snap.lastFailureCategory).toBe('SelectorBoom');
    expect(snap.lastFailureAtMs).toBe(1_000);
    // The raw exception message must never leak into the failure category.
    expect(snap.lastFailureCategory).not.toContain('raw secret detail');

    // A second failure bumps the cumulative count and refreshes current-error.
    metrics.recordSweepFailure(new TypeError('x'), 2_000);
    snap = metrics.getSnapshot();
    expect(snap.sweepFailuresTotal).toBe(2);
    expect(snap.lastFailureCategory).toBe('TypeError');
    expect(snap.lastFailureAtMs).toBe(2_000);

    // A later successful pass clears the current-error state but retains the count.
    metrics.recordSweepSuccess();
    snap = metrics.getSnapshot();
    expect(snap.sweepFailuresTotal).toBe(2);
    expect(snap.lastFailureCategory).toBeNull();
    expect(snap.lastFailureAtMs).toBeNull();
  });

  it('issue #2897: classifyHungSuspectSweepFailure sanitizes to the error class name, no raw text', () => {
    expect(classifyHungSuspectSweepFailure(new TypeError('boom'))).toBe('TypeError');
    // Non-Error throws fall back to a bounded token.
    expect(classifyHungSuspectSweepFailure('some string')).toBe('unknown');
    expect(classifyHungSuspectSweepFailure(null)).toBe('unknown');
    // Weird characters in the name are stripped; empty result falls back.
    const weird = new Error('m');
    weird.name = '!@#$%';
    expect(classifyHungSuspectSweepFailure(weird)).toBe('unknown');
    const spaced = new Error('m');
    spaced.name = 'My Custom Error!';
    expect(classifyHungSuspectSweepFailure(spaced)).toBe('MyCustomError');
    // Empty error name falls back rather than producing an empty category.
    const noName = new Error('m');
    noName.name = '';
    expect(classifyHungSuspectSweepFailure(noName)).toBe('unknown');
    // The category is length-capped (48 chars) so health/metrics stay bounded.
    const longName = new Error('m');
    longName.name = 'A'.repeat(200);
    const cat = classifyHungSuspectSweepFailure(longName);
    expect(cat).toBe('A'.repeat(48));
    expect(cat.length).toBe(48);
  });

  it('issue #3254: a per-task terminate reject increments attempted, not reclaimed, and is not a sweep failure', async () => {
    // Characterization of the catch around terminateTask: a rejecting stop
    // logs "could not reclaim" and continues. That is distinct from a
    // whole-sweep throw (issue #2897), which the liveness tick records on
    // sweepFailuresTotal. Without this fixture a swallowed terminate looks
    // like "still under TTL" instead of "reclaim tried and failed."
    const task = makeHungTask({ id: 'fail-terminate' });
    const taskStore = makeMockTaskStore([task]);
    const boom = new Error('tmux server not found: no server running');
    const lifecycleDeps = makeLifecycleDeps(taskStore, {
      adapter: { stop: vi.fn(async () => { throw boom; }) },
    });
    const metrics = new HungSuspectTtlReclaimMetrics();
    // Seed a prior whole-pass failure so this catch cannot silently start
    // counting as a sweep crash (or clear the current-error state).
    metrics.recordSweepFailure(new TypeError('prior sweep boom'), 1_700);
    const broadcastToAll = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        reclaimAgedHungSuspectTasks(
          {
            taskStore,
            lifecycleDeps,
            auditLogPath,
            dispositionLedgerPath,
            broadcastToAll,
            isHungSuspect: () => true,
            getLiveness: () => silentFor(TTL_MS + 60_000),
            isHoldingOpenPr: () => false,
            metrics,
          },
          { now: NOW, ttlMs: TTL_MS },
        ),
      ).resolves.toMatchObject({ reclaimedTaskIds: [] });

      // Terminate never reached the store; disposition / alert / evidence stay skipped.
      expect(lifecycleDeps.adapter.stop).toHaveBeenCalled();
      expect(taskStore.terminateTask).not.toHaveBeenCalled();
      expect(taskStore.setDisposition).not.toHaveBeenCalled();
      expect(broadcastToAll).not.toHaveBeenCalled();
      expect(existsSync(auditLogPath)).toBe(false);
      expect(existsSync(dispositionLedgerPath)).toBe(false);

      const snap = metrics.getSnapshot();
      expect(snap.reclaimAttempted).toBe(1);
      expect(snap.reclaimedTotal).toBe(0);
      expect(snap.reclaimSucceeded).toBe(0);
      // Whole-sweep throws increment sweepFailuresTotal at the tick boundary.
      // A per-task terminate reject is swallowed here and must not look like
      // that whole-pass crash — the seeded prior failure is retained, not bumped.
      expect(snap.sweepFailuresTotal).toBe(1);
      expect(snap.lastFailureCategory).toBe('TypeError');
      expect(snap.lastFailureAtMs).toBe(1_700);
      // Issue #3251: the per-task counter records the reject without mixing
      // into the sweep-level current-error fields above.
      expect(snap.reclaimFailedTotal).toBe(1);
      expect(snap.lastReclaimFailureAt).toBe(NOW.getTime());
      expect(snap.lastReclaimFailureCategory).toBe('Error');

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('could not reclaim task fail-terminate'),
        boom.message,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('issue #3254: a terminate reject on one task does not abort reclaim of later tasks', async () => {
    const failing = makeHungTask({
      id: 'fail-terminate',
      sessions: [aSession({ tmuxSession: 'kookr-fail', lastStatus: 'inProgress' })],
    });
    const ok = makeHungTask({
      id: 'ok-terminate',
      sessions: [aSession({ tmuxSession: 'kookr-ok', lastStatus: 'inProgress' })],
    });
    const taskStore = makeMockTaskStore([failing, ok]);
    const lifecycleDeps = makeLifecycleDeps(taskStore, {
      adapter: {
        stop: vi.fn(async (sessionId: string) => {
          if (sessionId === 'kookr-fail') throw new Error('kill -9 failed: EPERM');
        }),
      },
    });
    const metrics = new HungSuspectTtlReclaimMetrics();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath,
          dispositionLedgerPath,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          metrics,
        },
        { now: NOW, ttlMs: TTL_MS },
      );

      expect(result.reclaimedTaskIds).toEqual(['ok-terminate']);
      expect(lifecycleDeps.adapter.stop).toHaveBeenCalledWith('kookr-fail');
      expect(lifecycleDeps.adapter.stop).toHaveBeenCalledWith('kookr-ok');
      expect(taskStore.terminateTask).toHaveBeenCalledTimes(1);
      expect(taskStore.terminateTask).toHaveBeenCalledWith('ok-terminate', expect.anything());
      expect(taskStore.setDisposition).toHaveBeenCalledWith(
        'ok-terminate',
        expect.objectContaining({ reason: 'hung_suspect_ttl' }),
      );
      expect(taskStore.setDisposition).not.toHaveBeenCalledWith(
        'fail-terminate',
        expect.anything(),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('could not reclaim task fail-terminate'),
        'kill -9 failed: EPERM',
      );
      // attempted includes the terminate race that did not succeed; reclaimed
      // counts only the task whose stop resolved. Neither is a sweep crash.
      // Issue #3251: the per-task failure counter counts the reject (1),
      // not every attempt (2), and a sibling success in the same pass does
      // not clear the cumulative failure total.
      const snap = metrics.getSnapshot();
      expect(snap).toMatchObject({
        reclaimAttempted: 2,
        reclaimedTotal: 1,
        reclaimSucceeded: 1,
        sweepFailuresTotal: 0,
        reclaimFailedTotal: 1,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('issue #3251: terminate reject increments reclaimFailedTotal and does not increment reclaimedTotal', async () => {
    const task = makeHungTask({ id: 'fail-terminate' });
    const taskStore = makeMockTaskStore([task]);
    const boom = new TypeError('raw secret detail');
    const lifecycleDeps = makeLifecycleDeps(taskStore, {
      adapter: { stop: vi.fn(async () => { throw boom; }) },
    });
    const metrics = new HungSuspectTtlReclaimMetrics();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          metrics,
        },
        { now: NOW, ttlMs: TTL_MS },
      );

      expect(result.reclaimedTaskIds).toEqual([]);
      const snap = metrics.getSnapshot();
      expect(snap.reclaimFailedTotal).toBe(1);
      expect(snap.reclaimedTotal).toBe(0);
      expect(snap.reclaimSucceeded).toBe(0);
      expect(snap.reclaimAttempted).toBe(1);
      expect(snap.lastReclaimFailureAt).toBe(NOW.getTime());
      expect(snap.lastReclaimFailureCategory).toBe('TypeError');
      // Category is the error class only — never the raw message.
      expect(snap.lastReclaimFailureCategory).not.toContain('raw secret');
    } finally {
      warn.mockRestore();
    }
  });

  it('issue #3251: a later successful reclaim does not clear reclaimFailedTotal', async () => {
    const failing = makeHungTask({
      id: 'fail-first',
      sessions: [aSession({ tmuxSession: 'kookr-fail', lastStatus: 'inProgress' })],
    });
    const later = makeHungTask({
      id: 'ok-later',
      sessions: [aSession({ tmuxSession: 'kookr-ok', lastStatus: 'inProgress' })],
    });
    const tasks = [failing];
    const taskStore = makeMockTaskStore(tasks);
    const lifecycleDeps = makeLifecycleDeps(taskStore, {
      adapter: {
        stop: vi.fn(async (sessionId: string) => {
          if (sessionId === 'kookr-fail') throw new Error('kill -9 failed: EPERM');
        }),
      },
    });
    const metrics = new HungSuspectTtlReclaimMetrics();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          metrics,
        },
        { now: NOW, ttlMs: TTL_MS },
      );

      expect(metrics.getSnapshot()).toMatchObject({
        reclaimFailedTotal: 1,
        reclaimedTotal: 0,
        lastReclaimFailureAt: NOW.getTime(),
        lastReclaimFailureCategory: 'Error',
      });

      // A later pass reclaims a different task successfully. Sweep-success
      // (issue #2897) also fires here via recordSweepSuccess in the caller;
      // neither that nor recordReclaimed may zero the terminate-failure total.
      tasks.splice(0, 1, later);
      await reclaimAgedHungSuspectTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
          metrics,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      metrics.recordSweepSuccess();

      const snap = metrics.getSnapshot();
      expect(snap.reclaimFailedTotal).toBe(1);
      expect(snap.reclaimedTotal).toBe(1);
      expect(snap.reclaimSucceeded).toBe(1);
      expect(snap.lastReclaimFailureAt).toBe(NOW.getTime());
      expect(snap.lastReclaimFailureCategory).toBe('Error');
      // Sweep-level current-error is cleared; terminate-failure last-* is not.
      expect(snap.lastFailureCategory).toBeNull();
      expect(snap.lastFailureAtMs).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  describe('long-running jobs (issue #4237)', () => {
    const trainJob = { pid: 4242, command: 'python train.py', ageMs: 2 * 60 * 60_000, holdsGpu: true };
    const youngJob = { pid: 4343, command: 'python quick.py', ageMs: 3 * 60_000, holdsGpu: false };

    it('holds a task that owns a live long-running job and records the skip', async () => {
      const task = makeHungTask({ id: 'gpu-worker' });
      const other = makeHungTask({ id: 'idle-worker', sessions: [aSession({ tmuxSession: 'kookr-idle', lastStatus: 'inProgress' })] });
      const taskStore = makeMockTaskStore([task, other]);
      const lifecycleDeps = makeLifecycleDeps(taskStore);
      const metrics = new HungSuspectTtlReclaimMetrics();
      const snapshotSessionJobs = vi.fn(async () => new Map([['gpu-worker', [trainJob]]]));
      const result = await reclaimAgedHungSuspectTasks(
        {
          taskStore, lifecycleDeps, metrics, snapshotSessionJobs,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      expect(result.reclaimedTaskIds).toEqual(['idle-worker']);
      expect(taskStore.terminateTask).not.toHaveBeenCalledWith('gpu-worker', expect.anything());
      expect(metrics.getSnapshot()).toMatchObject({
        skippedLongRunningJob: 1,
        lastOutcomes: expect.arrayContaining([
          { taskId: 'gpu-worker', outcome: 'skipped_long_running_job', silentForMs: TTL_MS + 60_000, jobPid: 4242 },
        ]),
      });
    });

    it('only snapshots past-TTL hungSuspect candidates', async () => {
      const task = makeHungTask();
      const taskStore = makeMockTaskStore([task]);
      const snapshotSessionJobs = vi.fn(async () => new Map());
      await reclaimAgedHungSuspectTasks(
        {
          taskStore, lifecycleDeps: makeLifecycleDeps(taskStore), snapshotSessionJobs,
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS - 60_000),
          isHoldingOpenPr: () => false,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      expect(snapshotSessionJobs).not.toHaveBeenCalled();
    });

    it('reclaims past the cap and records the killed list in the disposition, ledger and audit row', async () => {
      const task = makeHungTask();
      const taskStore = makeMockTaskStore([task]);
      const result = await reclaimAgedHungSuspectTasks(
        {
          taskStore, lifecycleDeps: makeLifecycleDeps(taskStore), auditLogPath, dispositionLedgerPath,
          snapshotSessionJobs: async () => new Map([['task-1', [trainJob, youngJob]]]),
          isHungSuspect: () => true,
          getLiveness: () => silentFor(3 * 60 * 60_000),
          isHoldingOpenPr: () => false,
        },
        { now: NOW, ttlMs: TTL_MS, longRunningJobCapMs: 2 * 60 * 60_000 },
      );
      expect(result.reclaimedTaskIds).toEqual(['task-1']);
      const killedProcesses = [
        { pid: 4242, command: 'python train.py', ageSeconds: 7200, holdsGpu: true },
        { pid: 4343, command: 'python quick.py', ageSeconds: 180, holdsGpu: false },
      ];
      expect(taskStore.setDisposition).toHaveBeenCalledWith('task-1', expect.objectContaining({ killedProcesses }));
      const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(ledgerRows).toEqual([expect.objectContaining({ taskId: 'task-1', killedProcesses })]);
      const auditRows = (await readFile(auditLogPath, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(auditRows[0]).toMatchObject({ killedProcesses });
    });

    it('records no killed list when the kill took only the agent', async () => {
      const task = makeHungTask();
      const taskStore = makeMockTaskStore([task]);
      await reclaimAgedHungSuspectTasks(
        {
          taskStore, lifecycleDeps: makeLifecycleDeps(taskStore), dispositionLedgerPath,
          snapshotSessionJobs: async () => new Map(),
          isHungSuspect: () => true,
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      expect(taskStore.setDisposition.mock.calls[0][1]).not.toHaveProperty('killedProcesses');
      const ledgerRows = (await readFile(dispositionLedgerPath, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(ledgerRows[0]).not.toHaveProperty('killedProcesses');
    });

    it.each([
      ['a live parent', { status: 'inProgress' as const, lastStatus: 'inProgress' as const }, 1],
      ['a parent with no live session', { status: 'inProgress' as const, lastStatus: 'completed' as const }, 0],
      ['a finished parent', { status: 'completed' as const, lastStatus: 'inProgress' as const }, 0],
    ])('types what the kill took into %s only when live', async (_label, parentState, expectedCalls) => {
      const parent = aTask({
        id: 'lead',
        status: parentState.status,
        sessions: [aSession({ tmuxSession: 'kookr-lead', lastStatus: parentState.lastStatus })],
      });
      const worker = makeHungTask({ id: 'worker', name: 'eval worker', parentTaskId: 'lead' });
      const taskStore = makeMockTaskStore([parent, worker]);
      const sendLineToSession = vi.fn().mockResolvedValue(undefined);
      await reclaimAgedHungSuspectTasks(
        {
          taskStore, lifecycleDeps: makeLifecycleDeps(taskStore), sendLineToSession,
          snapshotSessionJobs: async () => new Map([['worker', [youngJob]]]),
          isHungSuspect: (task) => task.id === 'worker',
          getLiveness: () => silentFor(TTL_MS + 60_000),
          isHoldingOpenPr: () => false,
        },
        { now: NOW, ttlMs: TTL_MS },
      );
      expect(sendLineToSession).toHaveBeenCalledTimes(expectedCalls);
      if (expectedCalls > 0) {
        expect(sendLineToSession).toHaveBeenCalledWith(
          'kookr-lead',
          '[kookr] worker eval worker was reclaimed after 26 min of silence; it killed: python quick.py (pid 4343, 3m)',
        );
      }
    });

    it('a failing parent notice or snapshot never stops the reclaim', async () => {
      const parent = aTask({ id: 'lead', status: 'inProgress', sessions: [aSession({ tmuxSession: 'kookr-lead', lastStatus: 'inProgress' })] });
      const worker = makeHungTask({ id: 'worker', parentTaskId: 'lead' });
      const other = makeHungTask({ id: 'other', sessions: [aSession({ tmuxSession: 'kookr-o', lastStatus: 'inProgress' })] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const taskStore = makeMockTaskStore([parent, worker]);
        const result = await reclaimAgedHungSuspectTasks(
          {
            taskStore, lifecycleDeps: makeLifecycleDeps(taskStore),
            sendLineToSession: vi.fn().mockRejectedValue(new Error('choice dialog open')),
            snapshotSessionJobs: async () => new Map([['worker', [youngJob]]]),
            isHungSuspect: (task) => task.id === 'worker',
            getLiveness: () => silentFor(TTL_MS + 60_000),
            isHoldingOpenPr: () => false,
          },
          { now: NOW, ttlMs: TTL_MS },
        );
        expect(result.reclaimedTaskIds).toEqual(['worker']);

        const store2 = makeMockTaskStore([other]);
        const result2 = await reclaimAgedHungSuspectTasks(
          {
            taskStore: store2, lifecycleDeps: makeLifecycleDeps(store2),
            snapshotSessionJobs: async () => { throw new Error('proc scan failed'); },
            isHungSuspect: () => true,
            getLiveness: () => silentFor(TTL_MS + 60_000),
            isHoldingOpenPr: () => false,
          },
          { now: NOW, ttlMs: TTL_MS },
        );
        expect(result2.reclaimedTaskIds).toEqual(['other']);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('does not reclaim a task that is not classified hungSuspect', async () => {
    const task = makeHungTask({ id: 'working' });
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        auditLogPath,
        isHungSuspect: () => false,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(taskStore.terminateTask).not.toHaveBeenCalled();
  });
});

describe('buildHungSuspectTtlDisposition', () => {
  it('marks terminated when no merged PR', () => {
    const d = buildHungSuspectTtlDisposition(null, '2026-08-03T12:00:00.000Z');
    expect(d).toMatchObject({
      reason: 'hung_suspect_ttl',
      source: 'hung-suspect-ttl',
      outcome: 'terminated',
    });
    expect(d.deliveredPr).toBeUndefined();
  });

  it('marks delivered_then_hung when a merged PR is present', () => {
    const d = buildHungSuspectTtlDisposition(
      { prNumber: 99, prUrl: 'https://example/99' },
      '2026-08-03T12:00:00.000Z',
    );
    expect(d.outcome).toBe('delivered_then_hung');
    expect(d.deliveredPr).toEqual({ number: 99, url: 'https://example/99' });
  });
});

describe('resolveReapDeliveredPr (issue #3578)', () => {
  const task = makeHungTask({ id: 'probe' });

  it('returns the in-memory attribution without calling the fallback', async () => {
    const fallback = vi.fn(async () => ({ prNumber: 2 }));
    await expect(
      resolveReapDeliveredPr(task, { prNumber: 1 }, fallback, { logPrefix: '[t]' }),
    ).resolves.toEqual({ prNumber: 1 });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('returns null with no attribution and no fallback', async () => {
    await expect(resolveReapDeliveredPr(task, null, undefined, { logPrefix: '[t]' })).resolves.toBeNull();
  });

  it('gives up after the timeout and reports no delivery', async () => {
    vi.useFakeTimers();
    try {
      const pending = resolveReapDeliveredPr(
        task,
        null,
        () => new Promise(() => {}),
        { logPrefix: '[t]', timeoutMs: 50 },
      );
      await vi.advanceTimersByTimeAsync(50);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('reclaimAgedHungSuspectTasks operator draft veto (issue #4268)', () => {
  afterEach(() => {
    operatorDraftRegistry.clear('kookr-hung');
  });

  function sweep(task: Task) {
    const taskStore = makeMockTaskStore([task]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    return {
      taskStore,
      run: () => reclaimAgedHungSuspectTasks({
        taskStore, lifecycleDeps,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
      }, { now: NOW, ttlMs: TTL_MS }),
    };
  }

  it('leaves a past-TTL task alone while the operator holds an unsent draft in it', async () => {
    operatorDraftRegistry.record('kookr-hung', { text: 'un prompt à moitié écrit' }, NOW.getTime() - 10 * 60_000);
    const { taskStore, run } = sweep(makeHungTask());

    const result = await run();

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(taskStore.terminateTask).not.toHaveBeenCalled();
  });

  it('still reclaims the same task once the draft is gone', async () => {
    const { run } = sweep(makeHungTask());
    expect((await run()).reclaimedTaskIds).toEqual(['task-1']);
  });

  it('skips a held task in snapshotPastTtlCandidateJobs and never reclaims it', async () => {
    const held = makeHungTask({ completionHold: { markedAt: new Date(NOW.getTime() - 60_000).toISOString() } });
    const taskStore = makeMockTaskStore([held]);
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const snapshotSessionJobs = vi.fn(async () => new Map());

    const result = await reclaimAgedHungSuspectTasks(
      {
        taskStore,
        lifecycleDeps,
        isHungSuspect: () => true,
        getLiveness: () => silentFor(TTL_MS + 60_000),
        isHoldingOpenPr: () => false,
        snapshotSessionJobs,
      },
      { now: NOW, ttlMs: TTL_MS },
    );

    expect(result.reclaimedTaskIds).toEqual([]);
    expect(snapshotSessionJobs).not.toHaveBeenCalled();
    expect(taskStore.terminateTask).not.toHaveBeenCalled();
  });
});
