/**
 * Issue #4360: every path that ends a task must run the same teardown. Each
 * test below drives one real entry point (WS message, coordinator HTTP route,
 * liveness timer, and the auto-retry-free variant the Ralph loop, playbook
 * chains and remote relay use) with ONE canonical lifecycle-deps object, and
 * checks that the five teardown hooks that used to drift all fire:
 * issue-claim release, token-tracker unregistration, terminal-input cleanup,
 * the live `cleanupWorktreeOnComplete` setting, and workspace-lease release.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { TaskStore } from '../core/tasks.js';
import { AttentionQueue } from '../core/attention-queue.js';
import { Monitor } from '../core/monitor.js';
import { aSession } from '../core/__fixtures__/task-builders.js';
import { completeTask, type LifecycleDeps } from './agent-lifecycle.js';
import { createServerLifecycleDeps, withoutAutoRetry } from './bootstrap/create-lifecycle-deps.js';
import { MessageRouter } from './ws.js';
import { registerCoordinatorRoutes } from './routes/coordinator-routes.js';
import type { CoordinatorRouteDeps } from './routes/shared.js';
import { buildCoordinatorSnapshotState } from './coordinator/detectors.js';
import { buildCoordinatorDetectorTasks } from './use-cases/get-snapshot.js';
import { startLifecycleTimers, clearAllTimers } from './lifecycle-timers.js';

const SESSION = 'agent-teardown';
const TRANSCRIPT = '/transcripts/agent-teardown.jsonl';
const WORKTREE = '/repo/.worktrees/teardown';

/** A canonical lifecycle-deps object whose teardown hooks are spies. */
function spyLifecycleDeps(taskStore: TaskStore, monitor: Monitor, queue: AttentionQueue) {
  const spies = {
    safeReleaseAllFor: vi.fn(() => []),
    unregisterTranscript: vi.fn(),
    unregisterTask: vi.fn(),
    cleanupSession: vi.fn(),
    getCleanupWorktreeOnComplete: vi.fn(() => false),
    releaseLease: vi.fn(() => true),
    providerTransientRetry: vi.fn(),
  };
  const lifecycleDeps = createServerLifecycleDeps({
    adapter: { stop: vi.fn(async () => undefined) },
    monitor,
    taskStore,
    interactionLog: undefined,
    hookWatcher: { stop: vi.fn() },
    watchdog: { unregisterAgent: vi.fn() },
    shadowRegistry: undefined,
    tokenTracker: { unregister: spies.unregisterTranscript, unregisterTask: spies.unregisterTask },
    suppressionTracker: undefined,
    queue,
    terminalInputCoordinator: { cleanupSession: spies.cleanupSession },
    leaseService: { release: spies.releaseLease },
    attemptRepository: undefined,
    issueClaimRegistry: { safeReleaseAllFor: spies.safeReleaseAllFor },
    getCleanupWorktreeOnComplete: spies.getCleanupWorktreeOnComplete,
    reflectWorktreesDir: undefined,
    onTaskOutcome: undefined,
    recordScheduleTaskTerminal: undefined,
    taskTailStore: undefined,
    githubStateStore: undefined,
    auditLogPath: undefined,
    providerTransientRetry: spies.providerTransientRetry,
    providerTransientAlert: undefined,
  });
  return { lifecycleDeps, spies };
}

function harness() {
  const taskStore = new TaskStore();
  const queue = new AttentionQueue();
  const monitor = new Monitor(taskStore, queue);
  return { taskStore, queue, monitor, ...spyLifecycleDeps(taskStore, monitor, queue) };
}

/** An in-progress task with one live worktree session. */
function liveTask(taskStore: TaskStore): string {
  const task = taskStore.createTask('teardown me', '/repo');
  taskStore.startTask(task.id);
  taskStore.addSession(task.id, aSession({
    tmuxSession: SESSION,
    cwd: WORKTREE,
    gitIsWorktree: true,
    transcriptPath: TRANSCRIPT,
    lastStatus: 'running',
  }));
  return task.id;
}

function expectFullTeardown(spies: ReturnType<typeof spyLifecycleDeps>['spies'], taskId: string): void {
  expect(spies.safeReleaseAllFor).toHaveBeenCalledWith(taskId, 'released');
  expect(spies.unregisterTranscript).toHaveBeenCalledWith(TRANSCRIPT);
  expect(spies.unregisterTask).toHaveBeenCalledWith(taskId);
  expect(spies.cleanupSession).toHaveBeenCalledWith(SESSION);
  expect(spies.getCleanupWorktreeOnComplete).toHaveBeenCalled();
  expect(spies.releaseLease).toHaveBeenCalledWith(WORKTREE, taskId);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('canonical lifecycle deps reach every completion path (issue #4360)', () => {
  test('WS completeTask message', async () => {
    const { taskStore, queue, monitor, lifecycleDeps, spies } = harness();
    const taskId = liveTask(taskStore);
    const router = new MessageRouter({
      taskStore,
      queue,
      monitor,
      adapter: lifecycleDeps.adapter as never,
      send: () => {},
      serverCwd: '/repo',
      lifecycleDeps,
    });

    await router.handleMessage({ type: 'completeTask', taskId });

    expect(taskStore.getTask(taskId)?.status).toBe('completed');
    expectFullTeardown(spies, taskId);
  });

  test('coordinator mark-prior-done batch complete', async () => {
    const { taskStore, queue, monitor, lifecycleDeps, spies } = harness();
    const priorId = liveTask(taskStore);
    const child = taskStore.createTask('child', '/repo', undefined, priorId);
    taskStore.terminateTask(priorId);
    const chain = buildCoordinatorSnapshotState({
      tasks: buildCoordinatorDetectorTasks(taskStore.listTasks(), []),
    }, []).chains[child.id]!;
    const app = new Hono();
    registerCoordinatorRoutes(app, {
      taskStore,
      monitor,
      queue,
      broadcastToAll: () => {},
      serverCwd: '/repo',
      adapter: {} as never,
      lifecycleDeps,
      githubScanner: { refreshTaskState: vi.fn(async () => undefined) },
      githubStateStore: {
        getTaskState: () => ({
          taskId: priorId,
          prs: [{ status: 'merged', checks: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }],
          issues: [],
          changes: [],
          lastScanAt: new Date(),
        }),
      },
    } as unknown as CoordinatorRouteDeps);

    const res = await app.request('/api/coordinator/mark-prior-done', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: child.id, priorTaskIds: [priorId], concurrencyToken: chain.concurrencyToken }),
    });

    expect(res.status).toBe(200);
    expect(taskStore.getTask(priorId)?.status).toBe('completed');
    expectFullTeardown(spies, priorId);
  });

  test('liveness timer completion-ready auto-close sweep', async () => {
    vi.useFakeTimers();
    const { taskStore, queue, monitor, lifecycleDeps, spies } = harness();
    const taskId = liveTask(taskStore);
    const mutable = taskStore.getTaskForMutation(taskId)!;
    mutable.autoCloseOnSignal = true;
    // Raised after the session started (aSession's default createdAt) and long past the 0ms delay.
    taskStore.setPendingSignal(taskId, { kind: 'completion_ready', raisedAt: '2026-01-02T00:00:00.000Z' });

    const handles = startLifecycleTimers({
      monitor,
      taskStore,
      queue,
      adapter: lifecycleDeps.adapter as never,
      adapterRegistry: {} as never,
      tokenTracker: {
        scanGrowth: vi.fn(async () => []),
        scanAll: vi.fn(async () => undefined),
        getTrackedTaskIds: vi.fn(() => []),
      } as never,
      watchdog: { getTrackedAgents: vi.fn(() => []), tick: vi.fn() } as never,
      hookWatcher: { drainNow: vi.fn(async () => undefined) } as never,
      terminalBackend: { listSessions: vi.fn(async () => [SESSION]) } as never,
      hooksDir: '/tmp/hooks',
      tasksFile: '/tmp/tasks.json',
      serverCwd: '/repo',
      saveIntervalMs: 600_000,
      livenessIntervalMs: 1_000,
      broadcastToAll: vi.fn(),
      getAutoCloseCompletionReadyDelayMs: () => 0,
      lifecycleDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(taskStore.getTask(taskId)?.status).toBe('completed'));
    } finally {
      clearAllTimers(handles);
    }

    expectFullTeardown(spies, taskId);
  });

  test('withoutAutoRetry (Ralph loop, playbook chain, remote relay) keeps every teardown hook', async () => {
    const { taskStore, lifecycleDeps, spies } = harness();
    const taskId = liveTask(taskStore);
    const derived: LifecycleDeps = withoutAutoRetry(lifecycleDeps);

    expect(derived.providerTransientRetry).toBeUndefined();
    await completeTask(taskId, derived);

    expect(taskStore.getTask(taskId)?.status).toBe('completed');
    expectFullTeardown(spies, taskId);
  });
});
