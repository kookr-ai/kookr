import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaskStore, type Task } from '../../core/tasks.js';
import { GitHubStateStore } from '../../core/github-state-store.js';
import {
  DEFAULT_TASK_RECORD_MAX_AGE_DAYS,
  pruneAgedTaskRecords,
  selectPrunableTasks,
} from './prune-aged-task-records.js';

const NOW = new Date('2026-07-25T12:00:00Z');
const RECENT = new Date('2026-07-24T12:00:00Z'); // 1 day old
const AGED = new Date('2026-07-10T12:00:00Z'); // 15 days old

function seedTask(
  store: TaskStore,
  opts: { session: string; finishedAt?: Date; terminal?: boolean; parentTaskId?: string },
): Task {
  const created = store.createTask({ prompt: `prompt ${opts.session}`, cwd: '/repo', parentTaskId: opts.parentTaskId });
  store.addSession(created.id, {
    tmuxSession: opts.session,
    agentType: 'claude-code',
    cwd: '/repo',
    createdAt: new Date((opts.finishedAt ?? RECENT).getTime() - 60_000),
  });
  if (opts.terminal !== false) {
    store.completeTask(created.id);
  }
  const task = store.getTaskForMutation(created.id);
  if (!task) throw new Error('missing task');
  if (opts.finishedAt) {
    task.updatedAt = opts.finishedAt;
    task.finishedAt = opts.finishedAt;
  }
  return task;
}

function monitorSpy() {
  return { unregisterAgent: vi.fn() };
}

describe('selectPrunableTasks', () => {
  describe('playbook chains (prune whole or not at all)', () => {
    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    function seedChain(store: TaskStore, opts: { ended: boolean; lastFinishedAt?: Date; lastTerminal?: boolean }): Task[] {
      const first = seedTask(store, { session: 'c1', finishedAt: AGED });
      first.chain = { chainId: first.id, iteration: 1, maxIterations: 2, startedAt: AGED.toISOString(), unhealthyStreak: 0 };
      const second = seedTask(store, {
        session: 'c2',
        finishedAt: opts.lastFinishedAt ?? AGED,
        terminal: opts.lastTerminal ?? true,
        parentTaskId: first.id,
      });
      first.chain.successorTaskId = second.id;
      // Linking the child bumps the parent's updatedAt; age it back like a real old chain.
      first.updatedAt = AGED;
      second.chain = {
        chainId: first.id,
        iteration: 2,
        maxIterations: 2,
        startedAt: AGED.toISOString(),
        unhealthyStreak: 0,
        ...(opts.ended ? { ended: { at: AGED.toISOString(), reason: 'iterations_reached' as const } } : {}),
      };
      return [first, second];
    }

    it('prunes an ended chain whose members are all aged', () => {
      const store = new TaskStore();
      const [first, second] = seedChain(store, { ended: true });
      expect(selectPrunableTasks(store.listTasks(), cutoff).map((t) => t.id).sort()).toEqual([first.id, second.id].sort());
    });

    it('keeps every member of a chain whose tip has not ended, even when all are aged and terminal', () => {
      const store = new TaskStore();
      seedChain(store, { ended: false });
      expect(selectPrunableTasks(store.listTasks(), cutoff)).toEqual([]);
    });

    it('prunes a chain whose newest remaining member links a successor that was deleted by hand', () => {
      // The chain service treats a member with a successor as settled and never
      // advances it, so no `ended` marker is ever written; keeping it would keep
      // the chain forever.
      const store = new TaskStore();
      const first = seedTask(store, { session: 'c1', finishedAt: AGED });
      first.chain = { chainId: first.id, iteration: 1, maxIterations: 3, startedAt: AGED.toISOString(), unhealthyStreak: 0, successorTaskId: 'deleted-task' };
      expect(selectPrunableTasks(store.listTasks(), cutoff).map((t) => t.id)).toEqual([first.id]);
    });

    it('keeps an aged ended tip while an earlier iteration is still recent, so the chain never loses its end marker', () => {
      const store = new TaskStore();
      const first = seedTask(store, { session: 'c1', finishedAt: RECENT });
      first.chain = { chainId: first.id, iteration: 1, startedAt: AGED.toISOString(), unhealthyStreak: 0, deadlineAt: AGED.toISOString() };
      const second = seedTask(store, { session: 'c2', finishedAt: AGED, parentTaskId: first.id });
      second.chain = { chainId: first.id, iteration: 2, startedAt: AGED.toISOString(), unhealthyStreak: 0, ended: { at: AGED.toISOString(), reason: 'deadline_reached' } };
      expect(selectPrunableTasks(store.listTasks(), cutoff)).toEqual([]);
    });
  });

  it('selects aged terminal tasks and keeps recent / active ones', () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged', finishedAt: AGED });
    seedTask(store, { session: 'recent', finishedAt: RECENT });
    seedTask(store, { session: 'active', terminal: false });

    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const prunable = selectPrunableTasks(store.listTasks(), cutoff);
    expect(prunable.map((t) => t.id)).toEqual([aged.id]);
  });

  it('keeps an aged terminal task while dependency-probe cleanup is fenced', () => {
    const store = new TaskStore();
    const fenced = seedTask(store, { session: 'fenced-probe', finishedAt: AGED });
    store.setLaunchAdmission(fenced.id, {
      status: 'probing',
      reason: 'half_open_probe_in_flight',
      dependencies: [{ dependency: 'kb', state: 'half_open' }],
      startedAt: AGED.toISOString(),
      sessionId: 'fenced-probe',
    });

    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    expect(selectPrunableTasks(store.listTasks(), cutoff)).toEqual([]);
  });

  it('issue #1588: protects a YOUNG pre-session disposed task, prunes an AGED one', () => {
    const store = new TaskStore();

    // A freshly disposed pre-session task (launch timeout): terminal, zero
    // sessions, disposition set — with a recent updatedAt (set by setDisposition
    // / terminateTask). The idempotency window (24h) lives well inside the 7-day
    // prune window, so this must NOT be pruned.
    const young = store.createTask({ prompt: 'young disposed', cwd: '/repo' });
    store.setDisposition(young.id, { reason: 'launch_timeout', at: NOW.toISOString(), source: 'launch-service' });
    store.terminateTask(young.id);
    // Pin recency to the fixed test clock (deterministic) and confirm this is
    // genuinely the pre-session case: terminal, disposed, zero sessions.
    const youngMut = store.getTaskForMutation(young.id)!;
    youngMut.updatedAt = NOW;
    youngMut.finishedAt = NOW;
    youngMut.terminatedAt = NOW;
    expect(youngMut.sessions).toHaveLength(0);
    expect(youngMut.disposition?.reason).toBe('launch_timeout');

    // An aged disposed task (>7 days) is genuinely old — safe to prune; its
    // disposition already served its purpose during the idempotency window.
    const aged = store.createTask({ prompt: 'aged disposed', cwd: '/repo' });
    store.setDisposition(aged.id, { reason: 'launch_error', at: AGED.toISOString(), source: 'launch-service' });
    store.terminateTask(aged.id);
    const agedMut = store.getTaskForMutation(aged.id)!;
    agedMut.updatedAt = AGED;
    agedMut.finishedAt = AGED;
    agedMut.terminatedAt = AGED;

    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const prunable = selectPrunableTasks(store.listTasks(), cutoff);
    expect(prunable.map((t) => t.id)).toEqual([aged.id]);
  });

  it('protects an aged terminal parent whose child is not prunable (fixpoint over chains)', () => {
    const store = new TaskStore();
    const grandparent = seedTask(store, { session: 'grandparent', finishedAt: AGED });
    // Re-open linkage: build parent chain grandparent <- parent <- recent child.
    const storeParent = store.createTask({ prompt: 'parent', cwd: '/repo', parentTaskId: grandparent.id });
    store.addSession(storeParent.id, {
      tmuxSession: 'parent',
      agentType: 'claude-code',
      cwd: '/repo',
      createdAt: AGED,
    });
    store.completeTask(storeParent.id);
    const parentTask = store.getTaskForMutation(storeParent.id)!;
    parentTask.updatedAt = AGED;
    parentTask.finishedAt = AGED;

    seedTask(store, { session: 'recent-child', finishedAt: RECENT, parentTaskId: storeParent.id });

    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const prunable = selectPrunableTasks(store.listTasks(), cutoff);
    // The recent child protects its parent, which protects the grandparent.
    expect(prunable).toEqual([]);
  });

  it('prunes a whole aged subtree together', () => {
    const store = new TaskStore();
    const parent = seedTask(store, { session: 'parent', finishedAt: AGED });
    const child = store.createTask({ prompt: 'child', cwd: '/repo', parentTaskId: parent.id });
    store.addSession(child.id, { tmuxSession: 'child', agentType: 'claude-code', cwd: '/repo', createdAt: AGED });
    store.completeTask(child.id);
    const childTask = store.getTaskForMutation(child.id)!;
    childTask.updatedAt = AGED;
    childTask.finishedAt = AGED;
    // Linking the child bumped the parent's updatedAt — re-age it.
    const parentTask = store.getTaskForMutation(parent.id)!;
    parentTask.updatedAt = AGED;

    const cutoff = NOW.getTime() - DEFAULT_TASK_RECORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const prunable = selectPrunableTasks(store.listTasks(), cutoff);
    expect(prunable.map((t) => t.id).sort()).toEqual([parent.id, child.id].sort());
  });
});

describe('pruneAgedTaskRecords', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('deletes aged terminal records, unregisters their sessions, and keeps the rest', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
    const recent = seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    const active = seedTask(store, { session: 'active-session', terminal: false });
    const monitor = monitorSpy();

    const result = await pruneAgedTaskRecords({ taskStore: store, monitor, now: () => NOW.getTime() });

    expect(result.outcome).toBe('pruned');
    expect(result.prunedTaskIds).toEqual([aged.id]);
    expect(result.remainingTasks).toBe(2);
    expect(store.getTask(aged.id)).toBeUndefined();
    expect(store.getTask(recent.id)).toBeDefined();
    expect(store.getTask(active.id)).toBeDefined();
    expect(monitor.unregisterAgent).toHaveBeenCalledWith('aged-session');
    expect(monitor.unregisterAgent).toHaveBeenCalledTimes(1);
  });

  it('releases hook-ingestion state for each pruned session and no other', async () => {
    const store = new TaskStore();
    seedTask(store, { session: 'aged-session', finishedAt: AGED });
    seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    const hookIngestion = { forgetSession: vi.fn() };

    await pruneAgedTaskRecords({ taskStore: store, monitor: monitorSpy(), hookIngestion, now: () => NOW.getTime() });

    expect(hookIngestion.forgetSession.mock.calls).toEqual([['aged-session']]);
  });

  it('drops GitHub store rows for each pruned task', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
    const recent = seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    const githubStateStore = new GitHubStateStore();
    for (const [taskId, number] of [[aged.id, 31], [recent.id, 32]] as const) {
      const ref = {
        type: 'pr' as const,
        owner: 'kookr-ai',
        repo: 'kookr',
        number,
        url: `https://github.com/kookr-ai/kookr/pull/${number}`,
        taskId,
        detectedAt: new Date(),
        detectedFrom: 'agent-1',
      };
      githubStateStore.addReference(ref);
    }

    await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      githubStateStore,
      now: () => NOW.getTime(),
    });

    expect(githubStateStore.getReferences(aged.id)).toHaveLength(0);
    expect(githubStateStore.getReferences(recent.id)).toHaveLength(1);
  });

  it('drops relations referencing a pruned task (persisted form shrinks)', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
    const recent = seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    store.upsertRelation({
      sourceTaskId: aged.id,
      targetTaskId: recent.id,
      type: 'related_to',
      lifecycle: 'active',
      source: 'deterministic',
      confidence: 1,
    } as never);
    expect(store.listRelations()).toHaveLength(1);

    await pruneAgedTaskRecords({ taskStore: store, monitor: monitorSpy(), now: () => NOW.getTime() });
    expect(store.listRelations()).toHaveLength(0);
  });

  it('takes the predelete snapshot first and aborts when it fails', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      takePredeleteSnapshot: async () => {
        throw new Error('disk full');
      },
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('snapshot_failed');
    expect(result.prunedTaskIds).toEqual([]);
    expect(store.getTask(aged.id)).toBeDefined();
  });

  it('archives the pruned records before deleting them (#2765)', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
    const recent = seedTask(store, { session: 'recent-session', finishedAt: RECENT });

    let archivedWhilePresent = false;
    const archiveTerminalTasks = vi.fn(async (tasks: readonly Task[]) => {
      // The tasks must still be in the store when archiving runs.
      archivedWhilePresent = tasks.every((t) => store.getTask(t.id) !== undefined);
    });

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      archiveTerminalTasks,
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('pruned');
    expect(archiveTerminalTasks).toHaveBeenCalledTimes(1);
    expect(archiveTerminalTasks.mock.calls[0][0].map((t) => t.id)).toEqual([aged.id]);
    expect(archivedWhilePresent).toBe(true);
    expect(store.getTask(aged.id)).toBeUndefined();
    expect(store.getTask(recent.id)).toBeDefined();
  });

  it('aborts the prune (archive_failed) when archiving throws, deleting nothing', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      archiveTerminalTasks: async () => {
        throw new Error('archive disk full');
      },
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('archive_failed');
    expect(result.prunedTaskIds).toEqual([]);
    expect(store.getTask(aged.id)).toBeDefined();
  });

  it('does not archive when nothing is eligible', async () => {
    const store = new TaskStore();
    seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    const archiveTerminalTasks = vi.fn(async () => {});

    await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      archiveTerminalTasks,
      now: () => NOW.getTime(),
    });

    expect(archiveTerminalTasks).not.toHaveBeenCalled();
  });

  it('is a no-op (and takes no snapshot) when nothing is eligible', async () => {
    const store = new TaskStore();
    seedTask(store, { session: 'recent-session', finishedAt: RECENT });
    const takePredeleteSnapshot = vi.fn();

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      takePredeleteSnapshot,
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('pruned');
    expect(result.prunedTaskIds).toEqual([]);
    expect(result.remainingTasks).toBe(1);
    expect(takePredeleteSnapshot).not.toHaveBeenCalled();
  });

  it('appends a task.pruneAged audit row', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
    tempDir = await mkdtemp(join(tmpdir(), 'prune-audit-'));
    const auditLogPath = join(tempDir, 'audit.jsonl');

    await pruneAgedTaskRecords({
      taskStore: store,
      monitor: monitorSpy(),
      auditLogPath,
      now: () => NOW.getTime(),
    });

    const rows = (await readFile(auditLogPath, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'task.pruneAged',
      actor: { source: 'maintenance-prune' },
      count: 1,
      deletedTaskIds: [aged.id],
      maxAgeDays: DEFAULT_TASK_RECORD_MAX_AGE_DAYS,
    });
  });

  it('rejects a non-positive maxAgeDays', async () => {
    const store = new TaskStore();
    await expect(
      pruneAgedTaskRecords({ taskStore: store, monitor: monitorSpy() }, { maxAgeDays: 0 }),
    ).rejects.toThrow(/maxAgeDays/);
  });

  it('skips a task reopened with a new session while awaiting predelete snapshot (#4662)', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'sess-old', finishedAt: AGED });
    const monitor = monitorSpy();

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor,
      takePredeleteSnapshot: async () => {
        store.reopenTask(aged.id);
        store.startTask(aged.id);
        store.addSession(aged.id, {
          tmuxSession: 'sess-live',
          agentType: 'claude-code',
          cwd: '/repo',
          createdAt: NOW,
        });
      },
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('pruned');
    expect(result.prunedTaskIds).toEqual([]);
    expect(store.getTask(aged.id)?.status).toBe('inProgress');
    expect(monitor.unregisterAgent).not.toHaveBeenCalled();
  });

  it('protects an aged parent that gains a child or probing fence while awaiting archive (#4662)', async () => {
    const store = new TaskStore();
    const agedParent = seedTask(store, { session: 'parent-old', finishedAt: AGED });
    const agedProbed = seedTask(store, { session: 'probed-old', finishedAt: AGED });
    const monitor = monitorSpy();

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor,
      archiveTerminalTasks: async () => {
        seedTask(store, { session: 'child-new', finishedAt: RECENT, parentTaskId: agedParent.id });
        store.setLaunchAdmission(agedProbed.id, {
          status: 'probing',
          reason: 'half_open_probe_in_flight',
          dependencies: [{ dependency: 'kb', state: 'half_open' }],
          startedAt: NOW.toISOString(),
          sessionId: 'probed-old',
        });
      },
      now: () => NOW.getTime(),
    });

    expect(result.outcome).toBe('pruned');
    expect(result.prunedTaskIds).toEqual([]);
    expect(store.getTask(agedParent.id)).toBeDefined();
    expect(store.getTask(agedProbed.id)).toBeDefined();
    expect(monitor.unregisterAgent).not.toHaveBeenCalled();
  });

  it('unregisters sessions from live state when a task stays eligible across awaits (#4662)', async () => {
    const store = new TaskStore();
    const aged = seedTask(store, { session: 'sess-old', finishedAt: AGED });
    const monitor = monitorSpy();

    const result = await pruneAgedTaskRecords({
      taskStore: store,
      monitor,
      takePredeleteSnapshot: async () => {
        const mut = store.getTaskForMutation(aged.id)!;
        mut.sessions.push({
          tmuxSession: 'sess-extra',
          agentType: 'claude-code',
          cwd: '/repo',
          createdAt: AGED,
        });
      },
      now: () => NOW.getTime(),
    });

    expect(result.prunedTaskIds).toEqual([aged.id]);
    expect(monitor.unregisterAgent).toHaveBeenCalledWith('sess-old');
    expect(monitor.unregisterAgent).toHaveBeenCalledWith('sess-extra');
  });

  describe('captureGate', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('holds an aged task within the grace window that has no complete snapshot', async () => {
      const store = new TaskStore();
      const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });
      const has = vi.fn().mockResolvedValue(false);

      const result = await pruneAgedTaskRecords({
        taskStore: store,
        monitor: monitorSpy(),
        now: () => NOW.getTime(),
        captureGate: { transcriptsDir: '/t', captureGraceMs: 30 * DAY, hasCompleteSnapshot: has },
      });

      expect(has).toHaveBeenCalledWith('/t', aged.id, 'aged-session');
      expect(result.prunedTaskIds).toEqual([]);
      expect(result.captureHeldTaskIds).toEqual([aged.id]);
      expect(store.getTask(aged.id)).toBeDefined();
    });

    it('prunes the task once a complete snapshot exists', async () => {
      const store = new TaskStore();
      const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });

      const result = await pruneAgedTaskRecords({
        taskStore: store,
        monitor: monitorSpy(),
        now: () => NOW.getTime(),
        captureGate: { transcriptsDir: '/t', captureGraceMs: 30 * DAY, hasCompleteSnapshot: () => true },
      });

      expect(result.prunedTaskIds).toEqual([aged.id]);
      expect(result.captureHeldTaskIds).toEqual([]);
    });

    it('prunes an abandoned task past the grace window even without a snapshot', async () => {
      const store = new TaskStore();
      const aged = seedTask(store, { session: 'aged-session', finishedAt: AGED });

      const result = await pruneAgedTaskRecords({
        taskStore: store,
        monitor: monitorSpy(),
        now: () => NOW.getTime(),
        captureGate: { transcriptsDir: '/t', captureGraceMs: 2 * DAY, hasCompleteSnapshot: () => false },
      });

      expect(result.prunedTaskIds).toEqual([aged.id]);
      expect(store.getTask(aged.id)).toBeUndefined();
    });

    it('omits captureHeldTaskIds when no gate is configured', async () => {
      const store = new TaskStore();
      seedTask(store, { session: 'aged-session', finishedAt: AGED });
      const result = await pruneAgedTaskRecords({ taskStore: store, monitor: monitorSpy(), now: () => NOW.getTime() });
      expect(result).not.toHaveProperty('captureHeldTaskIds');
    });
  });
});
