import { describe, expect, test, vi } from 'vitest';
import { TaskStore } from '../../core/tasks.js';
import { Monitor } from '../../core/monitor.js';
import { AttentionQueue } from '../../core/attention-queue.js';
import { emptyClaudeAccountRegistry, withAccount, withDefaultAccount, type ClaudeAccountRegistry } from '../../core/claude-accounts.js';
import { switchClaudeAccount, type SwitchClaudeAccountDeps } from './switch-claude-account.js';
import { AdapterRegistry } from '../../adapters/agent-adapter.js';
import { promotePendingTasks } from '../agent-lifecycle.js';

const TOKEN_WORK = 'sk-ant-oat01-' + 'w'.repeat(40);

function registryWithWork(): ClaudeAccountRegistry {
  return withAccount(emptyClaudeAccountRegistry(), 'work', TOKEN_WORK);
}

function makeDeps(taskStore: TaskStore, overrides: Partial<SwitchClaudeAccountDeps> = {}) {
  const monitor = new Monitor(taskStore, new AttentionQueue());
  // Records, for every stopped session, whether a promoter could have launched
  // the replacement at that moment (it must not: the old agent is still alive).
  const stoppedWhileFenced: Array<{ session: string; status: string | undefined; fenced: boolean }> = [];
  let taskIdForFence = '';
  const stop = vi.fn(async (session: string) => {
    stoppedWhileFenced.push({
      session,
      status: taskStore.getTask(taskIdForFence)?.status,
      fenced: taskStore.hasFreshLaunchReservation(taskIdForFence),
    });
  });
  const deps: SwitchClaudeAccountDeps = {
    taskStore,
    loadClaudeAccounts: registryWithWork,
    getLifecycleDeps: () => ({
      adapter: { stop },
      monitor,
      taskStore,
      hookWatcher: { stop: vi.fn() },
      watchdog: { unregisterAgent: vi.fn() },
    } as never),
    tryPromotePending: vi.fn(async () => undefined),
    ...overrides,
  };
  return {
    deps,
    stop,
    stoppedWhileFenced,
    setTaskId: (id: string) => {
      taskIdForFence = id;
    },
  };
}

function runningTask(taskStore: TaskStore, opts: { conversation?: boolean } = {}) {
  const task = taskStore.createTask('Fix the flaky test', '/repo');
  taskStore.addSession(task.id, {
    tmuxSession: 'kookr-old',
    agentType: 'claude-code',
    cwd: '/repo-wt',
    createdAt: new Date(),
  }); // open -> inProgress
  if (opts.conversation !== false) {
    taskStore.updateSession(task.id, 'kookr-old', { claudeSessionId: 'conv-1' });
  }
  return task.id;
}

describe('switchClaudeAccount failover history (issue #4240)', () => {
  async function moved(source: string, opts: { autoRecoveryOff?: true } = {}) {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    taskStore.setClaudeAccount(taskId, 'host');
    taskStore.recordClaudeFailover(taskId, {
      tried: ['host', 'work'],
      reclaim: { account: 'host', after: new Date().toISOString() },
      ...(opts.autoRecoveryOff ? { autoRecoveryOff: true } : {}),
    });
    const { deps, setTaskId } = makeDeps(taskStore);
    setTaskId(taskId);
    await switchClaudeAccount(deps, taskId, 'work', { actor: { source } });
    return taskStore.getTask(taskId)!.metadata?.claudeFailover;
  }

  test('a move by the operator starts the failover history over and re-enables auto-recovery', async () => {
    expect(await moved('dashboard')).toEqual({ tried: ['work'] });
    expect(await moved('dashboard', { autoRecoveryOff: true })).toEqual({ tried: ['work'] });
  });

  test('an automatic move keeps its own bookkeeping', async () => {
    expect((await moved('auto-failover'))?.tried).toEqual(['host', 'work']);
    expect((await moved('auto-failover', { autoRecoveryOff: true }))?.autoRecoveryOff).toBe(true);
    expect((await moved('auto-failover-reclaim'))?.reclaim).toBeDefined();
  });
});

describe('switchClaudeAccount', () => {
  test('moves a running task in place: stops the old agent, keeps the task, queues a resume', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps, stop, stoppedWhileFenced, setTaskId } = makeDeps(taskStore);
    setTaskId(taskId);

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result).toMatchObject({ outcome: 'queued', from: 'host', to: 'work' });
    expect(stop).toHaveBeenCalledWith('kookr-old');
    // The old agent was stopped while the task was already pending (so
    // reconcile cannot terminate it) and fenced (so no promoter could start the
    // new agent next to the old one).
    expect(stoppedWhileFenced).toEqual([{ session: 'kookr-old', status: 'pending', fenced: true }]);
    const after = taskStore.getTask(taskId)!;
    expect(after.status).toBe('pending');
    expect(after.metadata?.claudeAccount).toBe('work');
    expect(after.sessions[0]?.lastStatus).toBe('aborted');
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(true);
    // The fence is released so promotion can launch it.
    expect(taskStore.hasFreshLaunchReservation(taskId)).toBe(false);
    // Promotion is told to hand the freed slot back to this task (issue #4235).
    expect(deps.tryPromotePending).toHaveBeenCalledTimes(1);
    expect(deps.tryPromotePending).toHaveBeenCalledWith({ firstTaskId: taskId });
  });

  test('on a full host the switched task takes back its slot, not an older pending task (issue #4235)', async () => {
    const taskStore = new TaskStore();
    // Pending tasks that were waiting before the switch: an older ask-first
    // one (FIFO would pick it) and a self-releasing one (the last-slot
    // posture preference would pick it).
    const older = taskStore.createTask('Waiting longer', '/repo');
    taskStore.pendTask(older.id);
    taskStore.getTaskForMutation(older.id)!.createdAt = new Date(Date.now() - 120_000);
    const selfReleasing = taskStore.createTask({ prompt: 'Self-releasing', cwd: '/repo', autoCloseOnSignal: true });
    taskStore.pendTask(selfReleasing.id);
    taskStore.getTaskForMutation(selfReleasing.id)!.createdAt = new Date(Date.now() - 90_000);
    const taskId = runningTask(taskStore); // the only slot is this one: the host is full
    expect(taskStore.getActiveCount()).toBe(1);

    const launch = vi.fn(async (id: string, _prompt: string, cwd: string, _resume: unknown, options?: { onSessionCreated?: (name: string) => void }) => {
      const name = `kookr-new-${id}`;
      options?.onSessionCreated?.(name);
      taskStore.addSession(id, { tmuxSession: name, agentType: 'claude-code', cwd, createdAt: new Date() });
      return name;
    });
    const adapterRegistry = new AdapterRegistry();
    adapterRegistry.register({ agentType: 'claude-code', launch } as never);
    const promotionLifecycleDeps = {
      monitor: { registerAgent: vi.fn(), getSnapshot: vi.fn(() => []) },
      watchdog: { registerAgent: vi.fn() },
      hookWatcher: { isWatching: vi.fn(() => false), watch: vi.fn() },
      interactionLog: { append: vi.fn() },
      githubScanner: { isActive: vi.fn(() => false) },
      autoNameTask: vi.fn(),
      flushTasks: vi.fn().mockResolvedValue(undefined),
    } as never;
    const { deps } = makeDeps(taskStore, {
      // The real promotion pass, wired the way the task routes wire it.
      tryPromotePending: async (opts) => {
        await promotePendingTasks({
          taskStore,
          adapterRegistry,
          lifecycleDeps: promotionLifecycleDeps,
          broadcastToAll: vi.fn(),
          serverCwd: '/repo',
          getMaxActiveTasks: () => 1,
          ...(opts?.firstTaskId ? { firstTaskId: opts.firstTaskId } : {}),
        });
      },
    });

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result).toMatchObject({ outcome: 'relaunched', from: 'host', to: 'work' });
    expect(taskStore.getTask(taskId)!.status).toBe('inProgress');
    expect(taskStore.getTask(older.id)!.status).toBe('pending');
    expect(taskStore.getTask(selfReleasing.id)!.status).toBe('pending');
    // It relaunched resuming its conversation, and the in-memory request is spent.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![0]).toBe(taskId);
    expect(launch.mock.calls[0]![3]).toMatchObject({ sessionId: 'conv-1' });
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(false);
  });

  test('reports relaunched when promotion started the new agent', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps } = makeDeps(taskStore, {
      tryPromotePending: async () => {
        taskStore.addSession(taskId, {
          tmuxSession: 'kookr-new',
          agentType: 'claude-code',
          cwd: '/repo',
          createdAt: new Date(),
        }); // pending -> inProgress, as the real promotion does
      },
    });

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result.outcome).toBe('relaunched');
    expect(taskStore.getTask(taskId)?.status).toBe('inProgress');
  });

  test('a task that is not running only gets the new pin', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    taskStore.terminateTask(taskId);
    const { deps, stop } = makeDeps(taskStore);

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result).toMatchObject({ outcome: 'pinned', from: 'host', to: 'work' });
    expect(stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(taskId)?.status).toBe('terminated');
    expect(taskStore.getTask(taskId)?.metadata?.claudeAccount).toBe('work');
  });

  test('switching to the account a task is already pinned to changes nothing', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    taskStore.setClaudeAccount(taskId, 'work');
    const { deps, stop } = makeDeps(taskStore);

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result.outcome).toBe('unchanged');
    expect(stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(taskId)?.status).toBe('inProgress');
  });

  test('refuses an unknown account without touching the task', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps, stop } = makeDeps(taskStore);

    const result = await switchClaudeAccount(deps, taskId, 'nope');

    expect(result).toMatchObject({ outcome: 'invalid', code: 'invalid_claude_account' });
    expect(stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(taskId)?.status).toBe('inProgress');
    expect(taskStore.getTask(taskId)?.metadata?.claudeAccount).toBeUndefined();
  });

  test('refuses a running task with no conversation to continue', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore, { conversation: false });
    const { deps, stop } = makeDeps(taskStore);

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result).toMatchObject({ outcome: 'invalid', code: 'not_resumable' });
    expect(stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(taskId)?.status).toBe('inProgress');
  });

  test('refuses an active Ralph loop', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    taskStore.getTaskForMutation(taskId)!.ralphLoop = { status: 'running', iteration: 2 } as never;
    const { deps } = makeDeps(taskStore);

    expect(await switchClaudeAccount(deps, taskId, 'work')).toMatchObject({ outcome: 'invalid', code: 'ralph_loop_active' });
  });

  test('refuses a task that does not run Claude Code', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Fix it', cwd: '/repo', agentType: 'codex-cli' });
    const { deps } = makeDeps(taskStore);

    expect(task.agentType).toBe('codex-cli');
    expect(await switchClaudeAccount(deps, task.id, 'work')).toMatchObject({ outcome: 'invalid', code: 'not_claude_task' });
  });

  test('reports a relaunch that failed instead of a silent success', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps } = makeDeps(taskStore, {
      tryPromotePending: async () => {
        taskStore.cancelTask(taskId, { source: 'system', reason: 'launch_failure', detail: 'account removed' } as never);
      },
    });

    const result = await switchClaudeAccount(deps, taskId, 'work');

    expect(result).toMatchObject({ outcome: 'invalid', code: 'relaunch_failed' });
  });

  test('refuses a running task whose transcript is gone instead of restarting it from the prompt', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    taskStore.updateSession(taskId, 'kookr-old', { transcriptPath: '/nonexistent/conv-1.jsonl' });
    const { deps, stop } = makeDeps(taskStore);

    expect(await switchClaudeAccount(deps, taskId, 'work')).toMatchObject({ outcome: 'invalid', code: 'not_resumable' });
    expect(stop).not.toHaveBeenCalled();
  });

  test('does not report success when the task ended up neither running nor queued', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps } = makeDeps(taskStore, {
      tryPromotePending: async () => {
        taskStore.cancelTask(taskId);
      },
    });

    expect(await switchClaudeAccount(deps, taskId, 'work')).toMatchObject({ outcome: 'invalid', code: 'task_changed' });
  });

  test('leaves an earlier finished session alone', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Fix the flaky test', '/repo');
    taskStore.addSession(task.id, { tmuxSession: 'kookr-first', agentType: 'claude-code', cwd: '/repo', createdAt: new Date() });
    taskStore.updateSession(task.id, 'kookr-first', { lastStatus: 'completed' });
    taskStore.addSession(task.id, { tmuxSession: 'kookr-old', agentType: 'claude-code', cwd: '/repo', createdAt: new Date() });
    taskStore.updateSession(task.id, 'kookr-old', { claudeSessionId: 'conv-2' });
    const { deps, stop } = makeDeps(taskStore);

    expect((await switchClaudeAccount(deps, task.id, 'work')).outcome).toBe('queued');
    expect(stop.mock.calls.map((c) => c[0])).toEqual(['kookr-old']);
    const sessions = taskStore.getTask(task.id)!.sessions;
    expect(sessions.find((s) => s.tmuxSession === 'kookr-first')?.lastStatus).toBe('completed');
    expect(sessions.find((s) => s.tmuxSession === 'kookr-old')?.lastStatus).toBe('aborted');
  });

  test('a running task with no pin is on host, whatever the default says', async () => {
    const taskStore = new TaskStore();
    const taskId = runningTask(taskStore);
    const { deps, stop } = makeDeps(taskStore, {
      loadClaudeAccounts: () => withDefaultAccount(registryWithWork(), 'work'),
    });

    // Switching it to host changes nothing: the agent keeps running.
    expect(await switchClaudeAccount(deps, taskId, 'host')).toMatchObject({ outcome: 'unchanged', from: 'host', to: 'host' });
    expect(stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(taskId)?.status).toBe('inProgress');
    expect(taskStore.getTask(taskId)?.metadata?.claudeAccount).toBe('host');

    // Switching it to the default really moves it, and says where from.
    expect(await switchClaudeAccount(deps, taskId, 'work')).toMatchObject({ outcome: 'queued', from: 'host', to: 'work' });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('a task that never launched is on the current default', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('later', '/repo');
    const { deps } = makeDeps(taskStore, {
      loadClaudeAccounts: () => withDefaultAccount(registryWithWork(), 'work'),
    });

    expect(await switchClaudeAccount(deps, task.id, 'host')).toMatchObject({ outcome: 'pinned', from: 'work', to: 'host' });
  });

  test('returns not_found for an unknown task', async () => {
    const { deps } = makeDeps(new TaskStore());
    expect((await switchClaudeAccount(deps, 'missing', 'work')).outcome).toBe('not_found');
  });
});
