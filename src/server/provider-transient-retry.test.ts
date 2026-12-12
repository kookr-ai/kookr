import { describe, it, expect, vi } from 'vitest';
import { aTask } from '../core/__fixtures__/task-builders.js';
import {
  createProviderTransientRetryHandler,
  createProviderTransientAlertHandler,
} from './provider-transient-retry.js';
import { buildTaskLaunchIntent } from '../core/task-launch-intent.js';

const silentLogger = { warn: vi.fn(), log: vi.fn() };

function immediateTimer(cb: () => void): void {
  cb();
}

describe('createProviderTransientRetryHandler', () => {
  it('re-launches the original task as a schedule fire and stamps retry lineage', async () => {
    const original = aTask({
      id: 'orig',
      prompt: 'scout ideas',
      cwd: '/repo',
      criteria: 'file 1 issue',
      agentType: 'claude-code',
      playbookId: 'scout.md',
      playbookSource: {
        id: 'scout.md',
        scope: 'plugin',
        sourceCwd: '/plugin/playbooks',
        sourceDigest: 'sha256:original',
      },
      playbookParameterValues: { repo: 'owner/repo' },
      provenance: { kind: 'schedule', sourceId: 'sched-lucy' },
      launchIntent: {
        ...buildTaskLaunchIntent('claude-code'),
        prompt: 'original caller prompt',
        cwd: '/repo',
        agentType: 'claude-code',
        effort: 'max',
        model: 'claude-fable-5',
        ralphVerdictEnv: true,
        dependencies: ['kb'],
        idempotencyKey: 'stable-key',
      },
    });
    const taskStore = { getTask: vi.fn().mockReturnValue(original), setRetryLineage: vi.fn() };
    const launchTask = vi.fn().mockResolvedValue({ task: aTask({ id: 'retry-1' }) });

    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });

    handler({ originalTaskId: 'orig', failedTaskId: 'orig', attempt: 1, delayMs: 1000 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalled());

    expect(launchTask).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'original caller prompt',
      cwd: '/repo',
      criteria: 'file 1 issue',
      agentType: 'claude-code',
      effort: 'max',
      model: 'claude-fable-5',
      ralphVerdictEnv: true,
      dependencies: ['kb'],
      disableDedup: true,
      launchSource: 'schedule',
      scheduleId: 'sched-lucy',
      playbookId: 'scout.md',
      playbookSource: original.playbookSource,
      playbookParameterValues: { repo: 'owner/repo' },
    }), expect.objectContaining({ automationProjectId: expect.any(String) }));
    await vi.waitFor(() =>
      expect(taskStore.setRetryLineage).toHaveBeenCalledWith('retry-1', { retryOf: 'orig', retryAttempt: 1 }),
    );
  });

  it('preserves independent pins on an automatic provider retry', async () => {
    const original = aTask({
      id: 'orig-pinned',
      agentType: 'claude-code',
      provenance: { kind: 'schedule', sourceId: 'sched-pinned' },
      launchIntent: buildTaskLaunchIntent('claude-code', { model: 'claude-fable-5', effort: 'high' }),
    });
    const taskStore = { getTask: vi.fn().mockReturnValue(original), setRetryLineage: vi.fn() };
    const launchTask = vi.fn().mockResolvedValue({ task: aTask({ id: 'retry-pinned' }) });
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });

    handler({ originalTaskId: 'orig-pinned', failedTaskId: 'orig-pinned', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-fable-5',
      effort: 'high',
    }), expect.anything()));
  });

  it('carries the stamped Claude account and Chrome choice so the retry keeps them (#4332)', async () => {
    const mk = (id: string, metadata?: { claudeAccount?: string; claudeChrome?: true }) => aTask({
      id,
      agentType: 'claude-code',
      provenance: { kind: 'schedule', sourceId: 'sched-chrome' },
      launchIntent: buildTaskLaunchIntent('claude-code'),
      ...(metadata ? { metadata } : {}),
    });
    const chromed = mk('orig-chrome', { claudeAccount: 'host', claudeChrome: true });
    const plain = mk('orig-plain-cc');
    const taskStore = {
      getTask: vi.fn((id: string) => (id === 'orig-chrome' ? chromed : plain)),
      setRetryLineage: vi.fn(),
    };
    const launchTask = vi.fn().mockResolvedValue({ task: aTask({ id: 'retry-x' }) });
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });
    handler({ originalTaskId: 'orig-chrome', failedTaskId: 'orig-chrome', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledTimes(1));
    expect(launchTask.mock.calls[0]?.[0]).toMatchObject({ claudeAccount: 'host', chrome: true });
    handler({ originalTaskId: 'orig-plain-cc', failedTaskId: 'orig-plain-cc', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledTimes(2));
    expect(launchTask.mock.calls[1]?.[0]).not.toHaveProperty('claudeAccount');
    expect(launchTask.mock.calls[1]?.[0]).not.toHaveProperty('chrome');
  });

  it('carries profile and issue from the persisted intent and omits them otherwise', async () => {
    const mk = (id: string, intent: ReturnType<typeof buildTaskLaunchIntent>) => aTask({
      id,
      agentType: 'opencode',
      provenance: { kind: 'schedule', sourceId: 'sched-oc' },
      launchIntent: intent,
    });
    const profiled = mk('orig-oc', buildTaskLaunchIntent('opencode', { profile: 'scoped-fix', issue: 7 }));
    const plain = mk('orig-plain', buildTaskLaunchIntent('opencode'));
    const taskStore = {
      getTask: vi.fn((id: string) => (id === 'orig-oc' ? profiled : plain)),
      setRetryLineage: vi.fn(),
    };
    const launchTask = vi.fn().mockResolvedValue({ task: aTask({ id: 'retry-oc' }) });
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });
    handler({ originalTaskId: 'orig-oc', failedTaskId: 'orig-oc', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledTimes(1));
    expect(launchTask.mock.calls[0]?.[0]).toMatchObject({ profile: 'scoped-fix', issue: 7 });
    handler({ originalTaskId: 'orig-plain', failedTaskId: 'orig-plain', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledTimes(2));
    expect(launchTask.mock.calls[1]?.[0]).not.toHaveProperty('profile');
    expect(launchTask.mock.calls[1]?.[0]).not.toHaveProperty('issue');
  });

  it('marks an exact persisted tier target as trusted for replay', async () => {
    const original = aTask({
      id: 'orig-small',
      agentType: 'codex-cli',
      provenance: { kind: 'schedule', sourceId: 'sched-small' },
      launchIntent: buildTaskLaunchIntent('codex-cli', {
        modelTier: 'small',
        model: 'gpt-5.6-luna',
        effort: 'high',
      }),
    });
    const taskStore = { getTask: vi.fn().mockReturnValue(original), setRetryLineage: vi.fn() };
    const launchTask = vi.fn().mockResolvedValue({ task: aTask({ id: 'retry-small' }) });
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });

    handler({ originalTaskId: 'orig-small', failedTaskId: 'orig-small', attempt: 1, delayMs: 0 });
    await vi.waitFor(() => expect(launchTask).toHaveBeenCalledWith(
      expect.objectContaining({ modelTier: 'small' }),
      expect.anything(),
    ));
    expect(launchTask.mock.calls[0]?.[0]).not.toHaveProperty('model');
    expect(launchTask.mock.calls[0]?.[0]).not.toHaveProperty('effort');
  });

  it('records a durable non-relaunch outcome for a legacy task', () => {
    const original = aTask({ id: 'legacy', provenance: { kind: 'schedule', sourceId: 's1' } });
    const setRelaunchDisposition = vi.fn();
    const taskStore = { getTask: vi.fn().mockReturnValue(original), setRetryLineage: vi.fn(), setRelaunchDisposition };
    const launchTask = vi.fn();
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });

    handler({ originalTaskId: 'legacy', failedTaskId: 'legacy', attempt: 1, delayMs: 0 });

    expect(launchTask).not.toHaveBeenCalled();
    expect(setRelaunchDisposition).toHaveBeenCalledWith('legacy', expect.objectContaining({
      outcome: 'not_relaunched',
      reason: 'missing_launch_intent',
      source: 'provider-transient-retry',
    }));
  });

  it('skips when the original task is gone', () => {
    const taskStore = { getTask: vi.fn().mockReturnValue(undefined), setRetryLineage: vi.fn() };
    const launchTask = vi.fn();
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: silentLogger,
    });

    handler({ originalTaskId: 'gone', failedTaskId: 'gone', attempt: 1, delayMs: 1000 });
    expect(launchTask).not.toHaveBeenCalled();
  });

  it('swallows a launch failure without throwing', async () => {
    const original = aTask({
      id: 'orig',
      provenance: { kind: 'schedule', sourceId: 's1' },
      launchIntent: buildTaskLaunchIntent('claude-code'),
    });
    const taskStore = { getTask: vi.fn().mockReturnValue(original), setRetryLineage: vi.fn() };
    const launchTask = vi.fn().mockRejectedValue(new Error('at capacity'));
    const warn = vi.fn();
    const handler = createProviderTransientRetryHandler({
      taskStore: taskStore as any,
      launchTask,
      setTimeoutFn: immediateTimer,
      logger: { warn, log: vi.fn() },
    });

    expect(() => handler({ originalTaskId: 'orig', failedTaskId: 'orig', attempt: 2, delayMs: 0 })).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(taskStore.setRetryLineage).not.toHaveBeenCalled();
  });
});

describe('createProviderTransientAlertHandler', () => {
  it('enqueues one durable alert with lineage + attempt count', async () => {
    const enqueueAlert = vi.fn().mockResolvedValue(undefined);
    const handler = createProviderTransientAlertHandler({ enqueueAlert, logger: silentLogger });

    await handler({ failedTaskId: 'retry-2', originalTaskId: 'orig', attempts: 2, reason: 'API Error: 529 Overloaded' });

    expect(enqueueAlert).toHaveBeenCalledWith({
      taskId: 'retry-2',
      note: expect.stringContaining('orig'),
    });
    expect(enqueueAlert.mock.calls[0][0].note).toContain('2 auto-retries');
  });

  it('swallows an enqueue failure', async () => {
    const warn = vi.fn();
    const handler = createProviderTransientAlertHandler({
      enqueueAlert: vi.fn().mockRejectedValue(new Error('spool full')),
      logger: { warn },
    });
    await expect(
      handler({ failedTaskId: 'x', originalTaskId: 'orig', attempts: 1 }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
