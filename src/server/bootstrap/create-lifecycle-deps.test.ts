import { describe, expect, test, vi } from 'vitest';
import type { TaskStore } from '../../core/tasks.js';
import type { LifecycleDepsSources } from './create-lifecycle-deps.js';
import { createAutoRetryFreeCompleteTask, createServerLifecycleDeps, withLifecycleOverrides, withoutAutoRetry } from './create-lifecycle-deps.js';

function sources(overrides: Partial<LifecycleDepsSources> = {}): LifecycleDepsSources {
  return {
    adapter: { stop: vi.fn(async () => undefined) },
    monitor: { unregisterAgent: vi.fn() },
    taskStore: {} as TaskStore,
    interactionLog: undefined,
    hookWatcher: undefined,
    watchdog: undefined,
    shadowRegistry: undefined,
    tokenTracker: undefined,
    suppressionTracker: undefined,
    queue: undefined,
    terminalInputCoordinator: undefined,
    leaseService: undefined,
    attemptRepository: undefined,
    issueClaimRegistry: undefined,
    getCleanupWorktreeOnComplete: undefined,
    reflectWorktreesDir: undefined,
    onTaskOutcome: undefined,
    recordScheduleTaskTerminal: undefined,
    taskTailStore: undefined,
    githubStateStore: undefined,
    auditLogPath: undefined,
    providerTransientRetry: undefined,
    providerTransientAlert: undefined,
    ...overrides,
  };
}

describe('createServerLifecycleDeps', () => {
  test('drops unwired keys so optional-chained teardown calls stay no-ops', () => {
    const deps = createServerLifecycleDeps(sources({ reflectWorktreesDir: '/reflect' }));

    expect(Object.keys(deps).sort()).toEqual(['adapter', 'monitor', 'reflectWorktreesDir', 'taskStore']);
  });
});

describe('withoutAutoRetry', () => {
  test('removes only the provider-transient retry and alert, leaving the base untouched', () => {
    const retry = vi.fn();
    const alert = vi.fn();
    const release = vi.fn(() => true);
    const base = createServerLifecycleDeps(sources({
      providerTransientRetry: retry,
      providerTransientAlert: alert,
      leaseService: { release },
    }));

    const derived = withoutAutoRetry(base);

    expect(derived).not.toHaveProperty('providerTransientRetry');
    expect(derived).not.toHaveProperty('providerTransientAlert');
    expect(derived.leaseService?.release).toBe(release);
    expect(base.providerTransientRetry).toBe(retry);
  });
});

describe('withLifecycleOverrides', () => {
  test('adds caller-specific deps on top of the canonical object', () => {
    const base = createServerLifecycleDeps(sources());
    const extra = { activityLedger: { id: 'ledger' } };

    const derived = withLifecycleOverrides(base, extra);

    expect(derived.activityLedger).toBe(extra.activityLedger);
    expect(derived.taskStore).toBe(base.taskStore);
  });
});

describe('createAutoRetryFreeCompleteTask', () => {
  test('completes with the canonical deps minus the auto-retry, forwarding task id and options', async () => {
    const release = vi.fn(() => true);
    const base = createServerLifecycleDeps(sources({
      providerTransientRetry: vi.fn(),
      providerTransientAlert: vi.fn(),
      leaseService: { release },
    }));
    const complete = vi.fn(async () => undefined);

    await createAutoRetryFreeCompleteTask(base, complete)('task-1', { actorSource: 'system' });

    expect(complete).toHaveBeenCalledTimes(1);
    const [taskId, deps, opts] = complete.mock.calls[0] as unknown as [string, typeof base, unknown];
    expect(taskId).toBe('task-1');
    expect(opts).toEqual({ actorSource: 'system' });
    expect(deps).not.toHaveProperty('providerTransientRetry');
    expect(deps).not.toHaveProperty('providerTransientAlert');
    expect(deps.leaseService?.release).toBe(release);
  });
});
