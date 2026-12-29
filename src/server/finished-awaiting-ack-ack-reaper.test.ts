import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Task } from '../core/tasks.js';
import { aSession, aTask } from '../core/__fixtures__/task-builders.js';
import {
  reapAwaitingPollFinishedAwaitingAckTasks,
  runFinishedAwaitingAckReapMaintenance,
  FinishedAwaitingAckAckReaperMetrics,
  FAA_REAP_FAILURE_REWARN_SUPPRESS_MS,
} from './finished-awaiting-ack-ack-reaper.js';
import { ReapWarningCoordinator } from '../core/reap-warning-coordinator.js';
import type { LifecycleDeps } from './agent-lifecycle.js';

// completeTask fires-and-forgets a worktree cleanup + reflect reclaim; mock both.
const mockCleanupTaskWorktrees = vi.fn().mockResolvedValue(undefined);
vi.mock('../adapters/git-worktree.js', () => ({
  cleanupTaskWorktrees: (...args: unknown[]) => mockCleanupTaskWorktrees(...args),
}));
vi.mock('./use-cases/request-task-reflect.js', () => ({
  removeReflectWorktree: vi.fn().mockResolvedValue(true),
}));

const NOW = new Date('2026-08-07T12:00:00.000Z');
const DEADLINE_MS = 5 * 60_000;
const GRACE_MS = 60_000;

function makeFaaTask(overrides: Partial<Task> = {}): Task {
  return aTask({
    id: 'task-1',
    status: 'inProgress',
    sessions: [aSession({ tmuxSession: 'kookr-abc', lastStatus: 'inProgress' })],
    pendingSignal: {
      kind: 'completion_ready',
      // Past the 5m deadline by a minute.
      raisedAt: new Date(NOW.getTime() - DEADLINE_MS - 60_000).toISOString(),
    },
    ...overrides,
  });
}

function makeMockTaskStore(tasks: Task[]) {
  return {
    listTasks: vi.fn(() => tasks),
    getTask: vi.fn((id: string) => tasks.find((t) => t.id === id)),
    completeTask: vi.fn(),
    updateSession: vi.fn(),
    updateSessionWorktreeHealth: vi.fn(),
    setCriteriaVerdict: vi.fn(),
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

async function readAuditRows(auditLogPath: string): Promise<any[]> {
  const raw = await readFile(auditLogPath, 'utf8').catch(() => '');
  return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('reapAwaitingPollFinishedAwaitingAckTasks (issue #2170)', () => {
  let auditDir: string;
  let auditLogPath: string;

  beforeEach(async () => {
    auditDir = await mkdtemp(join(tmpdir(), 'faa-ack-reaper-'));
    auditLogPath = join(auditDir, 'audit.jsonl');
    vi.clearAllMocks();
  });
  afterEach(async () => {
    await rm(auditDir, { recursive: true, force: true });
  });

  function baseDeps(taskStore: any, coordinator: ReapWarningCoordinator, extra: any = {}) {
    return {
      taskStore,
      coordinator,
      lifecycleDeps: makeLifecycleDeps(taskStore),
      auditLogPath,
      isHoldingOpenPr: () => false as const,
      getEnabled: () => true,
      getDeadlineMs: () => DEADLINE_MS,
      getGraceMs: () => GRACE_MS,
      ...extra,
    };
  }

  it('warns first (grace phase), does NOT close, and writes a warn audit row', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();
    const metrics = new FinishedAwaitingAckAckReaperMetrics();

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { metrics }),
      { now: NOW },
    );

    expect(result.warnedTaskIds).toEqual(['task-1']);
    expect(result.reapedTaskIds).toEqual([]);
    expect(taskStore.completeTask).not.toHaveBeenCalled();
    expect(coordinator.getWarning('task-1')).toBeDefined();
    expect(metrics.getSnapshot().warnedTotal).toBe(1);
    // Only running tasks are requested: a bare listTasks() deep-copies the
    // whole store, finished history included, on every 5-second tick.
    expect(taskStore.listTasks.mock.calls).toEqual([[{ status: 'inProgress' }]]);

    const rows = await readAuditRows(auditLogPath);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('task.finishedAwaitingAckReapWarned');
    expect(rows[0].actor).toBe('system:finished-awaiting-ack-ack-reaper');
  });

  it('reaps once the grace deadline elapses (second pass) with a reap audit row + interaction reason', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new FinishedAwaitingAckAckReaperMetrics();

    // Pass 1 warns.
    await reapAwaitingPollFinishedAwaitingAckTasks(
      { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
      { now: NOW },
    );
    expect(taskStore.completeTask).not.toHaveBeenCalled();

    // Pass 2, after the grace window elapses, closes.
    const later = new Date(NOW.getTime() + GRACE_MS + 1_000);
    const broadcastToAll = vi.fn();
    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps, broadcastToAll },
      { now: later },
    );

    expect(result.reapedTaskIds).toEqual(['task-1']);
    // Reap emits one summary alert (not per-task).
    expect(broadcastToAll).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'alert',
        severity: 'warning',
        summary: expect.stringContaining('Reaped 1 finishedAwaitingAck task(s) on the ack path'),
      }),
    );
    expect(taskStore.completeTask).toHaveBeenCalledWith('task-1', { source: 'faa_ack_reaper' });
    expect(taskStore.clearPendingSignal).toHaveBeenCalledWith('task-1');
    // Warning consumed on reap.
    expect(coordinator.getWarning('task-1')).toBeUndefined();
    expect(metrics.getSnapshot().reapedTotal).toBe(1);
    // A successful reap counts one attempt and zero failures (issue #3156).
    expect(metrics.getSnapshot().attemptedTotal).toBe(1);
    expect(metrics.getSnapshot().reapFailedTotal).toBe(0);

    expect(lifecycleDeps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'task_completed', reason: 'finished_awaiting_ack_ack_reap' }),
    );
    const rows = await readAuditRows(auditLogPath);
    const reapRow = rows.find((r) => r.type === 'task.finishedAwaitingAckReaped');
    expect(reapRow).toMatchObject({
      reason: 'finished_awaiting_ack_ack_reap',
      taskId: 'task-1',
      keptAliveCount: 0,
    });
  });

  it('is a no-op when disabled (kill switch) — the strict TTL backstop still owns the close', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { getEnabled: () => false }),
      { now: NOW },
    );

    expect(result).toEqual({ reapedTaskIds: [], warnedTaskIds: [], deferredTaskIds: [] });
    expect(coordinator.getWarning('task-1')).toBeUndefined();
    expect(taskStore.completeTask).not.toHaveBeenCalled();
  });

  it('never warns/reaps a task younger than the deadline', async () => {
    const fresh = makeFaaTask({
      pendingSignal: {
        kind: 'completion_ready',
        raisedAt: new Date(NOW.getTime() - 60_000).toISOString(), // 1m < 5m
      },
    });
    const taskStore = makeMockTaskStore([fresh]);
    const coordinator = new ReapWarningCoordinator();

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator),
      { now: NOW },
    );
    expect(result.warnedTaskIds).toEqual([]);
    expect(coordinator.getWarning('task-1')).toBeUndefined();
  });

  it('honors the open-PR fail-safe: never warns/closes a task holding an open PR', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { isHoldingOpenPr: () => true }),
      { now: NOW },
    );
    expect(result.warnedTaskIds).toEqual([]);
    expect(result.reapedTaskIds).toEqual([]);
    expect(coordinator.getWarning('task-1')).toBeUndefined();
  });

  it('defers (does not close) when a session has a live turn (TOCTOU)', async () => {
    const task = makeFaaTask({
      sessions: [aSession({ tmuxSession: 'kookr-abc', lastStatus: 'inProgress', lastTurnState: 'running' })],
    });
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();
    // Warm the warning so this pass would otherwise reap.
    coordinator.advance({
      taskId: 'task-1',
      agentId: 'kookr-abc',
      silentForMs: DEADLINE_MS,
      now: NOW.getTime() - GRACE_MS - 5_000,
      graceMs: GRACE_MS,
      present: false,
    });

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator),
      { now: NOW },
    );

    expect(result.deferredTaskIds).toEqual(['task-1']);
    expect(result.reapedTaskIds).toEqual([]);
    expect(taskStore.completeTask).not.toHaveBeenCalled();
  });

  it('defers (does not close) when the pane shows human-interactive markers (TOCTOU)', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();
    // Warm the warning so this pass would otherwise reap.
    coordinator.advance({
      taskId: 'task-1',
      agentId: 'kookr-abc',
      silentForMs: DEADLINE_MS,
      now: NOW.getTime() - GRACE_MS - 5_000,
      graceMs: GRACE_MS,
      present: false,
    });

    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, {
        getTaskPaneText: async () => 'Some output\n❯\n',
      }),
      { now: NOW },
    );

    expect(result.deferredTaskIds).toEqual(['task-1']);
    expect(result.reapedTaskIds).toEqual([]);
    expect(taskStore.completeTask).not.toHaveBeenCalled();
  });

  it('holds the deadline while the operator has the task selected (presence auto-hold)', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();

    // Pass 1 warns (present=true → deadline held forward from warn time).
    await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { isTaskSelectedByAnyConnection: () => true }),
      { now: NOW },
    );

    // Pass 2 after the base grace window: presence keeps pushing the deadline,
    // so it must NOT reap yet.
    const later = new Date(NOW.getTime() + GRACE_MS + 1_000);
    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { isTaskSelectedByAnyConnection: () => true }),
      { now: later },
    );
    expect(result.reapedTaskIds).toEqual([]);
    expect(coordinator.getWarning('task-1')?.heldByPresence).toBe(true);
  });

  it('an operator veto extends the deadline past the grace window', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    const coordinator = new ReapWarningCoordinator();

    await reapAwaitingPollFinishedAwaitingAckTasks(baseDeps(taskStore, coordinator), { now: NOW });
    // Operator clicks "Keep it alive".
    const veto = coordinator.veto('task-1', NOW.getTime());
    expect(veto.accepted).toBe(true);

    // Even after the original grace window, the veto extension keeps it alive.
    const later = new Date(NOW.getTime() + GRACE_MS + 1_000);
    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator),
      { now: later },
    );
    expect(result.reapedTaskIds).toEqual([]);
    expect(coordinator.getWarning('task-1')?.keptAliveCount).toBe(1);
  });

  it('counts a rejecting completeTask as attempted + reapFailed and keeps the task FAA (issue #3156)', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    // Force-complete persistently rejects (task wedged in a non-completable state).
    taskStore.completeTask = vi.fn(() => {
      throw new Error('task is no longer (only) finishedAwaitingAck');
    });
    const coordinator = new ReapWarningCoordinator();
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new FinishedAwaitingAckAckReaperMetrics();

    // Pass 1 warns.
    await reapAwaitingPollFinishedAwaitingAckTasks(
      { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
      { now: NOW },
    );

    // Pass 2, after the grace window, attempts the force-complete — which throws.
    const later = new Date(NOW.getTime() + GRACE_MS + 1_000);
    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
      { now: later },
    );

    // The failure is counted, not dropped: attempted +1, reapFailed +1, no reap.
    expect(result.reapedTaskIds).toEqual([]);
    expect(metrics.getSnapshot().attemptedTotal).toBe(1);
    expect(metrics.getSnapshot().reapFailedTotal).toBe(1);
    expect(metrics.getSnapshot().reapedTotal).toBe(0);
    // The slot is NOT freed — pendingSignal stays, so the task remains FAA.
    expect(taskStore.clearPendingSignal).not.toHaveBeenCalled();
  });

  it('suppresses the per-cycle re-warn for a task whose force-complete keeps failing (issue #3156)', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    taskStore.completeTask = vi.fn(() => {
      throw new Error('force-complete keeps failing');
    });
    const coordinator = new ReapWarningCoordinator();
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new FinishedAwaitingAckAckReaperMetrics();

    const run = (now: Date) =>
      reapAwaitingPollFinishedAwaitingAckTasks(
        { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
        { now },
      );

    // Pass 1: first warn (emitted normally — no prior failure).
    const first = await run(NOW);
    expect(first.warnedTaskIds).toEqual(['task-1']);

    // Pass 2: grace elapsed → reap attempt → completeTask throws → warning
    // consumed by advance(), failure window armed.
    const reapPass = await run(new Date(NOW.getTime() + GRACE_MS + 1_000));
    expect(reapPass.reapedTaskIds).toEqual([]);
    expect(metrics.getSnapshot().reapFailedTotal).toBe(1);

    // Pass 3: the task is FAA again with no coordinator warning, so advance()
    // would re-warn — but it is inside its post-failure window, so the re-warn
    // is suppressed: no new warnedTaskId, no ReapWarned counter bump.
    const rewarnPass = await run(new Date(NOW.getTime() + GRACE_MS + 2_000));
    expect(rewarnPass.warnedTaskIds).toEqual([]);
    expect(metrics.getSnapshot().warnedTotal).toBe(1);

    // Exactly one ReapWarned audit row across all three passes — no warn-storm.
    const rows = await readAuditRows(auditLogPath);
    const warnRows = rows.filter((r) => r.type === 'task.finishedAwaitingAckReapWarned');
    expect(warnRows).toHaveLength(1);

    // The coordinator countdown is left in place, so the bounded reap retry
    // still runs on a later tick (suppression dedupes the warn, not the reap).
    expect(coordinator.getWarning('task-1')).toBeDefined();
  });

  it('re-warns once the suppression window lapses — never masks a task forever (issue #3156)', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    taskStore.completeTask = vi.fn(() => {
      throw new Error('force-complete still failing');
    });
    const coordinator = new ReapWarningCoordinator();
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new FinishedAwaitingAckAckReaperMetrics();
    const run = (now: Date) =>
      reapAwaitingPollFinishedAwaitingAckTasks(
        { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
        { now },
      );

    await run(NOW); // warn #1
    await run(new Date(NOW.getTime() + GRACE_MS + 1_000)); // reap fails → window armed
    expect(metrics.getSnapshot().warnedTotal).toBe(1);

    // A pass past the suppression window: the countdown was consumed on the
    // failed reap, so advance() re-warns — and because the window has lapsed the
    // re-warn is NOT suppressed. The task warns cleanly again (this exercises the
    // prune-and-return-false branch of isRewarnSuppressed).
    const afterWindow = new Date(
      NOW.getTime() + GRACE_MS + 1_000 + FAA_REAP_FAILURE_REWARN_SUPPRESS_MS + 1_000,
    );
    const result = await run(afterWindow);
    expect(result.warnedTaskIds).toEqual(['task-1']);
    expect(metrics.getSnapshot().warnedTotal).toBe(2);
  });

  it('suppresses only the failing task, not a different newly-stuck task (per-task scope) (issue #3156)', async () => {
    const stuck = makeFaaTask({ id: 'task-stuck' });
    const tasks = [stuck];
    const taskStore = makeMockTaskStore(tasks);
    // Every force-complete throws (only 'task-stuck' ever reaches one below).
    taskStore.completeTask = vi.fn(() => {
      throw new Error('stuck');
    });
    const coordinator = new ReapWarningCoordinator();
    const lifecycleDeps = makeLifecycleDeps(taskStore);
    const metrics = new FinishedAwaitingAckAckReaperMetrics();
    const run = (now: Date) =>
      reapAwaitingPollFinishedAwaitingAckTasks(
        { ...baseDeps(taskStore, coordinator, { metrics }), lifecycleDeps },
        { now },
      );

    await run(NOW); // warn task-stuck
    await run(new Date(NOW.getTime() + GRACE_MS + 1_000)); // reap task-stuck fails → armed
    expect(metrics.getSnapshot().reapFailedTotal).toBe(1);

    // A DIFFERENT task becomes stuck. On the next pass task-stuck's re-warn is
    // suppressed (inside its window), but task-fresh — which never failed — must
    // warn normally. Its suppression is keyed on task id, so a global flag would
    // have masked the newly-stuck task here.
    tasks.push(makeFaaTask({ id: 'task-fresh' }));
    const result = await run(new Date(NOW.getTime() + GRACE_MS + 2_000));
    expect(result.warnedTaskIds).toEqual(['task-fresh']);
  });

  it('skips cleanly without recording a reap failure when a completion hold lands before completeTask finishes', async () => {
    const task = makeFaaTask();
    const taskStore = makeMockTaskStore([task]);
    taskStore.updateTokenUsage = vi.fn();
    const coordinator = new ReapWarningCoordinator();
    const metrics = new FinishedAwaitingAckAckReaperMetrics();
    const armSpy = vi.spyOn(metrics, 'armRewarnSuppression');
    // Pass 1 warms the warning so pass 2 enters the reap branch.
    await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { metrics }),
      { now: NOW },
    );
    const lifecycleDeps = makeLifecycleDeps(taskStore, {
      tokenTracker: {
        unregister: vi.fn(),
        scanTask: vi.fn(async () => {
          task.completionHold = { markedAt: new Date().toISOString() };
          return true;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });
    const later = new Date(NOW.getTime() + GRACE_MS + 1_000);
    const result = await reapAwaitingPollFinishedAwaitingAckTasks(
      baseDeps(taskStore, coordinator, { metrics, lifecycleDeps }),
      { now: later },
    );

    expect(result.reapedTaskIds).toEqual([]);
    expect(lifecycleDeps.tokenTracker?.scanTask).toHaveBeenCalledTimes(1);
    expect(metrics.getSnapshot().reapFailedTotal).toBe(0);
    expect(taskStore.completeTask).not.toHaveBeenCalled();
    expect(taskStore.clearPendingSignal).not.toHaveBeenCalled();
    expect(armSpy).not.toHaveBeenCalled();
    expect(task.status).toBe('inProgress');
  });
});

describe('runFinishedAwaitingAckReapMaintenance (issue #2170)', () => {
  let auditDir: string;
  let auditLogPath: string;
  beforeEach(async () => {
    auditDir = await mkdtemp(join(tmpdir(), 'faa-ack-maint-'));
    auditLogPath = join(auditDir, 'audit.jsonl');
  });
  afterEach(async () => {
    await rm(auditDir, { recursive: true, force: true });
  });

  function warm(coordinator: ReapWarningCoordinator, now: Date): void {
    coordinator.advance({
      taskId: 'task-1',
      agentId: 'kookr-abc',
      silentForMs: DEADLINE_MS,
      now: now.getTime(),
      graceMs: GRACE_MS,
      present: false,
    });
  }

  it('clears the warning (recovered) the moment the task is acked / no longer FAA', async () => {
    const coordinator = new ReapWarningCoordinator();
    warm(coordinator, NOW);
    // Signal acked → still inProgress but no pendingSignal.
    const acked = makeFaaTask({ pendingSignal: undefined });
    const taskStore = makeMockTaskStore([acked]);

    const changed = await runFinishedAwaitingAckReapMaintenance(
      { coordinator, auditLogPath, getEnabled: () => true, getGraceMs: () => GRACE_MS },
      taskStore,
      () => NOW,
    );
    expect(changed).toBe(true);
    expect(coordinator.getWarning('task-1')).toBeUndefined();
    const rows = await readAuditRows(auditLogPath);
    expect(rows[0]).toMatchObject({
      type: 'task.finishedAwaitingAckReapWarningCleared',
      reason: 'recovered',
    });
  });

  it('clears the warning (gone) when the task left inProgress entirely', async () => {
    const coordinator = new ReapWarningCoordinator();
    warm(coordinator, NOW);
    const done = makeFaaTask({ status: 'completed' });
    const taskStore = makeMockTaskStore([done]);

    const changed = await runFinishedAwaitingAckReapMaintenance(
      { coordinator, auditLogPath, getEnabled: () => true, getGraceMs: () => GRACE_MS },
      taskStore,
      () => NOW,
    );
    expect(changed).toBe(true);
    expect(coordinator.getWarning('task-1')).toBeUndefined();
  });

  it('self-heals (stale) a warning stuck past its deadline while still an FAA candidate', async () => {
    const coordinator = new ReapWarningCoordinator();
    warm(coordinator, NOW); // deadline = NOW + grace
    const stillFaa = makeFaaTask();
    const taskStore = makeMockTaskStore([stillFaa]);

    // Past deadline + the 60s self-heal window, with the task still an FAA
    // candidate — maintenance clears the stuck countdown so a banner can never
    // freeze at 0:00.
    const later = () => new Date(NOW.getTime() + GRACE_MS + 60_000 + 1_000);
    const changed = await runFinishedAwaitingAckReapMaintenance(
      { coordinator, auditLogPath, getEnabled: () => true, getGraceMs: () => GRACE_MS },
      taskStore,
      later,
    );
    expect(changed).toBe(true);
    expect(coordinator.getWarning('task-1')).toBeUndefined();
    const rows = await readAuditRows(auditLogPath);
    expect(rows.at(-1)).toMatchObject({
      type: 'task.finishedAwaitingAckReapWarningCleared',
      reason: 'stale',
    });
  });

  it('applies the presence auto-hold in maintenance while the operator has the task selected', async () => {
    const coordinator = new ReapWarningCoordinator();
    warm(coordinator, NOW);
    const before = coordinator.getWarning('task-1')!.deadlineAt;
    const taskStore = makeMockTaskStore([makeFaaTask()]);

    // A later tick with the task selected pushes the deadline forward.
    const later = () => new Date(NOW.getTime() + 30_000);
    await runFinishedAwaitingAckReapMaintenance(
      {
        coordinator,
        auditLogPath,
        getEnabled: () => true,
        getGraceMs: () => GRACE_MS,
        isTaskSelectedByAnyConnection: () => true,
      },
      taskStore,
      later,
    );
    const held = coordinator.getWarning('task-1')!;
    expect(held.heldByPresence).toBe(true);
    expect(held.deadlineAt).toBeGreaterThan(before);
  });

  it('drops all warnings when the reaper is disabled at runtime', async () => {
    const coordinator = new ReapWarningCoordinator();
    warm(coordinator, NOW);
    const taskStore = makeMockTaskStore([makeFaaTask()]);

    const changed = await runFinishedAwaitingAckReapMaintenance(
      { coordinator, auditLogPath, getEnabled: () => false, getGraceMs: () => GRACE_MS },
      taskStore,
      () => NOW,
    );
    expect(changed).toBe(true);
    expect(coordinator.warnedTaskIds()).toEqual([]);
  });
});
