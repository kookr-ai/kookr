import { describe, expect, test, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../../core/tasks.js';
import { Monitor } from '../../core/monitor.js';
import { AttentionQueue } from '../../core/attention-queue.js';
import { GitHubStateStore } from '../../core/github-state-store.js';
import { TaskLifecycleCommands, type TaskLifecycleCommandDeps } from './task-lifecycle-commands.js';

function seedGithubPr(store: GitHubStateStore, taskId: string, number: number): void {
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
  store.addReference(ref);
  store.updatePRState({
    ref,
    title: `PR #${number}`,
    status: 'open',
    mergeable: 'MERGEABLE',
    author: 'alice',
    branch: 'feat',
    baseBranch: 'main',
    reviewDecision: null,
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    lastFetchedAt: new Date(),
  });
}

const mockBuildTaskCompletionMetadata = vi.fn();
const mockCleanupTaskWorktrees = vi.fn();
vi.mock('../completion-metadata.js', () => ({
  buildTaskCompletionMetadata: (...args: unknown[]) => mockBuildTaskCompletionMetadata(...args),
}));

vi.mock('../../adapters/git-worktree.js', () => ({
  cleanupTaskWorktrees: (...args: unknown[]) => mockCleanupTaskWorktrees(...args),
}));

function makeDeps(taskStore: TaskStore, overrides: Partial<TaskLifecycleCommandDeps> = {}) {
  const queue = new AttentionQueue();
  const monitor = new Monitor(taskStore, queue);
  const stop = vi.fn(async () => undefined);
  const interactionLog = { append: vi.fn(async () => undefined) } as never;
  const deps: TaskLifecycleCommandDeps = {
    taskStore,
    monitor,
    interactionLog,
    scheduleService: { recordTaskTerminalOutcome: vi.fn(async () => undefined) },
    ralphLoopService: { cancelLoop: vi.fn(() => ({ ok: true, value: 'cancelled', changed: true })) } as never,
    broadcastToAll: vi.fn(),
    getLifecycleDeps: () => ({
      adapter: { stop },
      monitor,
      taskStore,
      hookWatcher: { stop: vi.fn() },
      watchdog: { unregisterAgent: vi.fn() },
      interactionLog,
    } as never),
    tryPromotePending: vi.fn(async () => undefined),
    ...overrides,
  };
  return { deps, monitor, stop };
}

function addSession(taskStore: TaskStore, taskId: string, tmuxSession = 'kookr-session'): void {
  taskStore.addSession(taskId, {
    tmuxSession,
    agentType: 'claude-code',
    cwd: '/repo-wt',
    createdAt: new Date(),
  });
}

async function readJsonl(path: string): Promise<unknown[]> {
  const text = await readFile(path, 'utf-8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

describe('TaskLifecycleCommands.completeTask', () => {
  beforeEach(() => {
    mockBuildTaskCompletionMetadata.mockReset().mockResolvedValue({
      digest: { bullets: ['shipped fix', 'updated tests'], filesChanged: [] },
      taskTokenUsage: undefined,
    });
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('forwards a per-task worktree cleanup override to the shared lifecycle', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Complete without cleanup', '/repo');
    addSession(taskStore, task.id);
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).completeTask(task.id, {
      cleanupWorktree: false,
    });

    expect(result.outcome).toBe('completed');
    expect(mockCleanupTaskWorktrees).not.toHaveBeenCalled();
  });

  test.each([
    ['the dashboard', { source: 'websocket', actorId: 'conn-1' }, 'user'],
    // API callers include agents, so the agent's own signal stays the better witness.
    ['the API', { source: 'api', actorId: 'cli' }, 'task_self'],
  ] as const)('a task that signalled "finished", completed from %s, records who closed it', async (_label, actor, source) => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Signalled, then completed', '/repo');
    addSession(taskStore, task.id);
    taskStore.setPendingSignal(task.id, {
      kind: 'completion_ready', raisedAt: new Date().toISOString(), source: 'http',
    });
    const { deps } = makeDeps(taskStore);

    await new TaskLifecycleCommands(deps).completeTask(task.id, { actor });

    expect(taskStore.getTask(task.id)?.terminalReceipt?.source).toBe(source);
    expect(taskStore.getTask(task.id)?.completionPath).toBe('normal');
  });

  test('issue #3678: an operator completing a chain task with no successor or stop reason marks the chain break', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-chain-break-user-'));
    try {
      const auditLogPath = join(dir, 'audit.jsonl');
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Implement the next issue.\n- self-continuation: true\n', '/repo');
      addSession(taskStore, task.id);
      const { deps } = makeDeps(taskStore);
      const lifecycle = deps.getLifecycleDeps();
      deps.getLifecycleDeps = () => ({ ...lifecycle, auditLogPath });

      const result = await new TaskLifecycleCommands(deps).completeTask(task.id, {
        actor: { source: 'websocket', actorId: 'operator' },
      });

      expect(result.outcome).toBe('completed');
      const done = taskStore.getTask(task.id)!;
      expect(done.chainEndedWithoutHandoff).toBe(true);
      expect(done.completionDigest?.bullets[0]).toBe('Chain ended without successor or stop reason');
      expect(await readJsonl(auditLogPath)).toContainEqual(expect.objectContaining({
        type: 'task.chainEndedWithoutHandoff', taskId: task.id, actor: 'websocket',
      }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('issue #3678: completing an already-terminated chain task leaves no marker (it crashed, not a missing handoff)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('- self-continuation: true', '/repo');
    addSession(taskStore, task.id);
    taskStore.terminateTask(task.id);
    expect(taskStore.getTask(task.id)?.status).toBe('terminated');
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(result.outcome).toBe('completed');
    expect(taskStore.getTask(task.id)?.chainEndedWithoutHandoff).toBeUndefined();
    expect(taskStore.getTask(task.id)?.completionDigest?.bullets ?? []).not.toContain('Chain ended without successor or stop reason');
  });

  test('issue #3678: completing a chain task that raised its stop reason leaves no marker', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('- self-continuation: true', '/repo');
    addSession(taskStore, task.id);
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: '2026-11-16T00:00:00.000Z', note: 'chain end: queue empty' });
    const { deps } = makeDeps(taskStore);

    await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(taskStore.getTask(task.id)?.chainEndedWithoutHandoff).toBeUndefined();
  });

  test('treats active Ralph completion as partial session completion', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Run Ralph loop', '/repo');
    addSession(taskStore, task.id);
    taskStore.getTaskForMutation(task.id)!.ralphLoop = { status: 'running', iteration: 2 } as never;
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: '2026-06-05T12:00:00.000Z' });
    const { deps, stop } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(result.outcome).toBe('partial_ralph_completion');
    expect(taskStore.getTask(task.id)?.status).toBe('inProgress');
    expect(taskStore.getTask(task.id)?.sessions[0].lastStatus).toBe('completed');
    expect(stop).toHaveBeenCalledWith('kookr-session');
    expect(taskStore.getPendingSignal(task.id)?.kind).toBe('completion_ready');
    expect(deps.scheduleService?.recordTaskTerminalOutcome).not.toHaveBeenCalled();
    expect(deps.tryPromotePending).not.toHaveBeenCalled();
  });

  test('finalizes completion digest from captured monitor events', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Implement lifecycle service', '/repo');
    addSession(taskStore, task.id);
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: '2026-06-05T12:00:00.000Z' });
    const { deps, monitor } = makeDeps(taskStore);
    vi.spyOn(monitor, 'getAgentEvents').mockReturnValue([
      { type: 'tool_use', sessionId: 'claude-session', toolName: 'Edit' },
    ]);

    const result = await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(result.outcome).toBe('completed');
    await vi.waitFor(() => {
      expect(taskStore.getTask(task.id)?.completionDigest).toEqual({
        bullets: ['shipped fix', 'updated tests'],
        filesChanged: [],
      });
    });
    expect(mockBuildTaskCompletionMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
      [expect.objectContaining({ type: 'tool_use' })],
    );
    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledWith(task.id, 'completed', undefined);
    expect(deps.tryPromotePending).toHaveBeenCalledOnce();
    expect(taskStore.getPendingSignal(task.id)).toBeUndefined();
  });
});

describe('TaskLifecycleCommands schedule reporting (issue #4356)', () => {
  beforeEach(() => {
    mockBuildTaskCompletionMetadata.mockReset().mockResolvedValue({ digest: undefined, taskTokenUsage: undefined });
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  function depsWithBaseHook(taskStore: TaskStore) {
    const baseHook = vi.fn(async () => undefined);
    const { deps, monitor } = makeDeps(taskStore);
    const baseDeps = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({ ...baseDeps(), recordScheduleTaskTerminal: baseHook });
    return { deps, monitor, baseHook };
  }

  test('a provider_transient reclassification is reported as that failure, never as completed', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Scheduled run', '/repo');
    addSession(taskStore, task.id);
    const { deps, monitor } = makeDeps(taskStore);
    vi.spyOn(monitor, 'getAgentEvents').mockReturnValue([
      { type: 'session_start', sessionId: 'kookr-session' },
      { type: 'stop', sessionId: 'kookr-session', lastMessage: 'API Error: 529 Overloaded' },
    ] as never);

    await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(taskStore.getTask(task.id)?.status).toBe('terminated');
    const record = deps.scheduleService!.recordTaskTerminalOutcome as ReturnType<typeof vi.fn>;
    expect(record.mock.calls).toEqual([[task.id, 'cancelled', 'provider_transient']]);
  });

  test('a completion is reported to the schedule service exactly once', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Complete once', '/repo');
    addSession(taskStore, task.id);
    const { deps, baseHook } = depsWithBaseHook(taskStore);

    await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledTimes(1);
    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledWith(task.id, 'completed', undefined);
    expect(baseHook).not.toHaveBeenCalled();
  });

  test('a cancel is reported to the schedule service exactly once', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Cancel once', '/repo');
    addSession(taskStore, task.id);
    const { deps, baseHook } = depsWithBaseHook(taskStore);

    await new TaskLifecycleCommands(deps).cancelTask(task.id);

    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledTimes(1);
    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledWith(task.id, 'cancelled', undefined);
    expect(baseHook).not.toHaveBeenCalled();
  });

  test('without a schedule service the lifecycle deps\' own hook still reports', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('No schedule service', '/repo');
    addSession(taskStore, task.id);
    const { deps, baseHook } = depsWithBaseHook(taskStore);
    delete deps.scheduleService;

    await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(baseHook).toHaveBeenCalledTimes(1);
    expect(baseHook).toHaveBeenCalledWith(task.id, 'completed', undefined);
  });
});

describe('TaskLifecycleCommands.completeTask audit (issue #1526 Phase B)', () => {
  beforeEach(() => {
    mockBuildTaskCompletionMetadata.mockReset().mockResolvedValue({
      digest: { bullets: ['shipped fix'], filesChanged: [] },
      taskTokenUsage: undefined,
    });
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('writes an audit row carrying the supplied actor on a real completion', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-complete-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Complete me', '/repo');
      addSession(taskStore, task.id);
      const { deps } = makeDeps(taskStore, { auditLogPath });

      const result = await new TaskLifecycleCommands(deps).completeTask(task.id, {
        actor: { source: 'api', actorId: 'lucy-supervisor' },
      });

      expect(result.outcome).toBe('completed');
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({
          type: 'task.complete',
          actor: { source: 'api', actorId: 'lucy-supervisor' },
          taskId: task.id,
          outcome: 'completed',
          status: 'completed',
        }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('defaults to an unknown actor and still audits no-op outcomes (not_found)', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-complete-audit-noop-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const { deps } = makeDeps(taskStore, { auditLogPath });

      const result = await new TaskLifecycleCommands(deps).completeTask('missing-task');

      expect(result.outcome).toBe('not_found');
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({
          type: 'task.complete',
          actor: { source: 'unknown' },
          taskId: 'missing-task',
          outcome: 'not_found',
        }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('writes no row when auditLogPath is not configured', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Complete without audit dir', '/repo');
    addSession(taskStore, task.id);
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).completeTask(task.id);

    expect(result.outcome).toBe('completed');
    // No assertion possible on a nonexistent file beyond "did not throw" —
    // absence of `auditLogPath` short-circuits the write entirely.
  });
});

describe('TaskLifecycleCommands.cancelTask', () => {
  test('cancels Ralph loop before terminal lifecycle cancellation', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Cancel loop', '/repo');
    addSession(taskStore, task.id);
    taskStore.getTaskForMutation(task.id)!.ralphLoop = { status: 'running', iteration: 1 } as never;
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: '2026-06-05T12:00:00.000Z' });
    const order: string[] = [];
    const { deps } = makeDeps(taskStore, {
      ralphLoopService: {
        cancelLoop: vi.fn((loopTask) => {
          order.push('cancelLoop');
          taskStore.getTaskForMutation(loopTask.id)!.ralphLoop!.status = 'cancelled';
          return { ok: true, value: 'cancelled', changed: true };
        }),
      } as never,
    });
    const originalGetLifecycleDeps = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({
      ...originalGetLifecycleDeps(),
      adapter: {
        stop: vi.fn(async () => {
          order.push('stop');
          expect(taskStore.getTask(task.id)?.ralphLoop?.status).toBe('cancelled');
        }),
      },
    } as never);

    const result = await new TaskLifecycleCommands(deps).cancelTask(task.id);

    expect(result.outcome).toBe('cancelled');
    expect(order).toEqual(['cancelLoop', 'stop']);
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
    expect(taskStore.getPendingSignal(task.id)).toBeUndefined();
    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledWith(task.id, 'cancelled', undefined);
  });
});

describe('TaskLifecycleCommands.reopenTask (resume prior conversation)', () => {
  async function reopenTerminated(
    configure: (taskStore: TaskStore, taskId: string) => void,
  ): Promise<{ taskStore: TaskStore; taskId: string }> {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Resume me where it stopped', '/repo');
    addSession(taskStore, task.id, 'kookr-prior'); // open -> inProgress
    configure(taskStore, task.id);
    taskStore.terminateTask(task.id); // inProgress -> terminated
    const { deps } = makeDeps(taskStore);
    await new TaskLifecycleCommands(deps).reopenTask(task.id);
    return { taskStore, taskId: task.id };
  }

  test('records that new work was asked for and forgets the old "finished" signal', async () => {
    const { taskStore, taskId } = await reopenTerminated((store, id) => {
      store.setPendingSignal(id, { kind: 'completion_ready', raisedAt: new Date(0).toISOString() });
      store.clearPendingSignal(id);
    });
    const task = taskStore.getTask(taskId)!;
    expect(task.finishedSignalAt).toBeUndefined();
    expect(typeof task.newWorkRequestedAt).toBe('string');
  });

  test('a reopen with recordNewWork false (interrupted-tasks recovery) records no new work', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Interrupted by a restart', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: new Date(0).toISOString() });
    taskStore.clearPendingSignal(task.id);
    taskStore.terminateTask(task.id);
    const { deps } = makeDeps(taskStore);
    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id, { recordNewWork: false });
    expect(result.outcome).toBe('reopened');
    expect(taskStore.getTask(task.id)?.newWorkRequestedAt).toBeUndefined();
    expect(taskStore.getTask(task.id)?.finishedSignalAt).toBe(new Date(0).toISOString());
  });

  test('a refused reopen of a running task records no new work', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Still running', '/repo');
    addSession(taskStore, task.id, 'kookr-live');
    const { deps } = makeDeps(taskStore);
    expect((await new TaskLifecycleCommands(deps).reopenTask(task.id)).outcome).toBe('invalid');
    expect(taskStore.getTask(task.id)?.newWorkRequestedAt).toBeUndefined();
  });

  test('requests resume when the task has a recoverable provider conversation', async () => {
    const { taskStore, taskId } = await reopenTerminated((store, id) => {
      store.updateSession(id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
    });
    // The task is re-queued as pending (reopen -> open -> pending) ...
    expect(taskStore.getTask(taskId)?.status).toBe('pending');
    // ... and its next launch is flagged to resume the conversation.
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(true);
  });

  test('does NOT request resume when no session recorded a provider conversation', async () => {
    const { taskStore, taskId } = await reopenTerminated(() => {
      /* session has no claudeSessionId → nothing to resume */
    });
    expect(taskStore.getTask(taskId)?.status).toBe('pending');
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(false);
  });

  test('does NOT request resume for a Ralph loop (each iteration is a fresh context)', async () => {
    const { taskStore, taskId } = await reopenTerminated((store, id) => {
      store.updateSession(id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
      store.getTaskForMutation(id)!.ralphLoop = { status: 'running', iteration: 3 } as never;
    });
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(false);
  });

  test('a terminal transition before launch clears a pending resume request', async () => {
    const { taskStore, taskId } = await reopenTerminated((store, id) => {
      store.updateSession(id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
    });
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(true);
    taskStore.cancelTask(taskId); // pending -> cancelled before it ever launched
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(false);
  });

  test('reports a relaunch that the awaited promotion failed instead of a silent success (#3531)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Resume me where it stopped', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.updateSession(task.id, 'kookr-prior', { claudeSessionId: 'ses_prior' });
    taskStore.terminateTask(task.id);
    // Stand-in for promotePendingTasks hitting an unreadable opencode DB on resume.
    const { deps } = makeDeps(taskStore, {
      tryPromotePending: vi.fn(async () => {
        taskStore.cancelTask(task.id, {
          source: 'provider_admission',
          reason: 'launch_failure',
          detail: 'opencode_session_unreadable: cannot resume opencode task',
        });
      }),
    });

    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id);

    expect(result).toMatchObject({ outcome: 'invalid', code: 'reopen_launch_failed' });
    expect(result.outcome === 'invalid' && result.error).toContain('opencode_session_unreadable');
  });

  test('a reopen whose task is cancelled for a non-launch reason still reports reopened', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Reopen me', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.terminateTask(task.id);
    const { deps } = makeDeps(taskStore, {
      tryPromotePending: vi.fn(async () => {
        taskStore.cancelTask(task.id, { source: 'user', reason: 'manual' });
      }),
    });

    expect((await new TaskLifecycleCommands(deps).reopenTask(task.id)).outcome).toBe('reopened');
  });

  test('a launch_failure receipt left from an earlier cancel does not fail a reopen that is still queued', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Retry me', '/repo');
    taskStore.cancelTask(task.id, { source: 'provider_admission', reason: 'launch_failure', detail: 'earlier failure' });
    // Default makeDeps: promotion is a no-op, so the task stays pending with its old receipt.
    const { deps } = makeDeps(taskStore);

    expect((await new TaskLifecycleCommands(deps).reopenTask(task.id)).outcome).toBe('reopened');
  });

  test('reports the resume decision on a reopened task (issue #3671)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Resume me', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.updateSession(task.id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
    taskStore.terminateTask(task.id);
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id);

    expect(result).toMatchObject({ outcome: 'reopened', resume: { mode: 'resume', conversationId: 'sess-resumable' } });
  });

  test('reports not_resumable with a reason when no session recorded a provider id (issue #3671)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Lost my SessionStart', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.terminateTask(task.id);
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id);

    expect(result.outcome).toBe('reopened');
    expect(result.outcome === 'reopened' && result.resume.mode).toBe('not_resumable');
    expect(taskStore.getTask(task.id)?.status).toBe('pending');
  });

  test('audits a failed relaunch as a task.reopen row with its code and the actor (#3914)', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-reopen-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Relaunch fails', '/repo');
      addSession(taskStore, task.id, 'kookr-prior');
      taskStore.terminateTask(task.id);
      const tryPromotePending = vi.fn(async () => {
        taskStore.cancelTask(task.id, { source: 'provider_admission', reason: 'launch_failure', detail: 'adapter exploded' });
      });
      const { deps } = makeDeps(taskStore, { auditLogPath, tryPromotePending });

      const result = await new TaskLifecycleCommands(deps).reopenTask(task.id, {
        actor: { source: 'websocket', actorId: 'conn-7' },
      });

      expect(result).toMatchObject({ outcome: 'invalid', code: 'reopen_launch_failed' });
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({
          type: 'task.reopen',
          actor: { source: 'websocket', actorId: 'conn-7' },
          taskId: task.id,
          outcome: 'invalid',
          code: 'reopen_launch_failed',
          error: expect.stringContaining('adapter exploded'),
        }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('audits an unknown id with an unknown actor when none is given', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-reopen-audit-noop-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const { deps } = makeDeps(new TaskStore(), { auditLogPath });

      expect((await new TaskLifecycleCommands(deps).reopenTask('missing-task')).outcome).toBe('not_found');
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({ type: 'task.reopen', actor: { source: 'unknown' }, taskId: 'missing-task', outcome: 'not_found' }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('refuses to reopen a running task instead of launching a second agent beside it', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Still running', '/repo');
    addSession(taskStore, task.id, 'kookr-live'); // open -> inProgress
    taskStore.updateSession(task.id, 'kookr-live', { claudeSessionId: 'sess-live' });
    const tryPromotePending = vi.fn(async () => undefined);
    const { deps } = makeDeps(taskStore, { tryPromotePending });

    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id);

    expect(result).toMatchObject({ outcome: 'invalid', code: 'task_not_terminal' });
    expect(taskStore.getTask(task.id)?.status).toBe('inProgress');
    expect(taskStore.wantsResumeOnNextLaunch(task.id)).toBe(false);
    expect(tryPromotePending).not.toHaveBeenCalled();
  });

  test('two concurrent reopens: one reopens, the other is refused as not terminal (no throw, no second launch)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reopen-race-'));
    try {
      // A recorded transcript makes the resume report await a file check,
      // which is where a second reopen can interleave.
      const transcriptPath = join(dir, 'sess.jsonl');
      await writeFile(transcriptPath, '{}\n');
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Double-clicked', '/repo');
      addSession(taskStore, task.id, 'kookr-prior');
      taskStore.updateSession(task.id, 'kookr-prior', { claudeSessionId: 'sess-resumable', transcriptPath });
      taskStore.terminateTask(task.id);
      const tryPromotePending = vi.fn(async () => undefined);
      const { deps } = makeDeps(taskStore, { tryPromotePending });
      const commands = new TaskLifecycleCommands(deps);

      const results = await Promise.all([commands.reopenTask(task.id), commands.reopenTask(task.id)]);

      expect(results.map((r) => r.outcome).sort()).toEqual(['invalid', 'reopened']);
      expect(results.find((r) => r.outcome === 'invalid')).toMatchObject({ code: 'task_not_terminal' });
      expect(tryPromotePending).toHaveBeenCalledTimes(1);
      expect(taskStore.getTask(task.id)?.status).toBe('pending');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('reports cleanup-in-progress and leaves no resume request behind', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Probe still settling', '/repo');
    addSession(taskStore, task.id, 'kookr-prior');
    taskStore.updateSession(task.id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
    taskStore.terminateTask(task.id);
    taskStore.getTaskForMutation(task.id)!.launchAdmission = { status: 'probing' } as never;
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).reopenTask(task.id);

    expect(result).toMatchObject({ outcome: 'invalid', code: 'task_cleanup_in_progress' });
    expect(taskStore.getTask(task.id)?.status).toBe('terminated');
    expect(taskStore.wantsResumeOnNextLaunch(task.id)).toBe(false);
  });

  test('a fresh pend of the same task does not inherit a consumed resume request', async () => {
    const { taskStore, taskId } = await reopenTerminated((store, id) => {
      store.updateSession(id, 'kookr-prior', { claudeSessionId: 'sess-resumable' });
    });
    expect(taskStore.takeResumeOnNextLaunch(taskId)).toBe(true); // launch consumes it
    expect(taskStore.wantsResumeOnNextLaunch(taskId)).toBe(false);
    expect(taskStore.takeResumeOnNextLaunch(taskId)).toBe(false); // idempotent after consume
  });
});

describe('TaskLifecycleCommands.deleteTask', () => {
  test('empties the GitHub store for the deleted task', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Delete me', cwd: '/repo' });
    addSession(taskStore, task.id);
    const githubStateStore = new GitHubStateStore();
    seedGithubPr(githubStateStore, task.id, 21);
    const { deps } = makeDeps(taskStore);
    const baseLifecycleDeps = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({
      ...baseLifecycleDeps(),
      githubStateStore,
    });

    const result = await new TaskLifecycleCommands(deps).deleteTask(task.id);

    expect(result.outcome).toBe('deleted');
    expect(githubStateStore.getReferences(task.id)).toHaveLength(0);
    expect(githubStateStore.getPRState({ owner: 'kookr-ai', repo: 'kookr', number: 21 })).toBeNull();
  });

  test('writes a structured audit row with actor, scope, count, and id', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-delete-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask({ prompt: 'Delete me', cwd: '/repo', projectId: 'github.com/org/repo' });
      const { deps } = makeDeps(taskStore, { auditLogPath });

      const result = await new TaskLifecycleCommands(deps).deleteTask(task.id, {
        actor: { source: 'api' },
      });

      expect(result.outcome).toBe('deleted');
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({
          type: 'task.deleteTask',
          actor: { source: 'api' },
          scope: { kind: 'project', projectId: 'github.com/org/repo' },
          count: 1,
          deletedTaskIds: [task.id],
          taskId: task.id,
          outcome: 'deleted',
        }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('audits and returns a stable conflict when cleanup ownership blocks deletion', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-delete-conflict-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask({
        prompt: 'Cleanup fenced',
        cwd: '/repo',
        projectId: 'github.com/org/repo',
        launchAdmission: {
          status: 'probing',
          reason: 'half_open_probe_in_flight',
          dependencies: [{ dependency: 'kb', state: 'half_open' }],
          startedAt: new Date().toISOString(),
          sessionId: 'kookr-cleanup-fenced',
        },
      });
      const { deps } = makeDeps(taskStore, { auditLogPath });

      const result = await new TaskLifecycleCommands(deps).deleteTask(task.id, {
        actor: { source: 'api' },
      });

      expect(result).toMatchObject({
        outcome: 'invalid',
        code: 'task_cleanup_in_progress',
      });
      expect(await readJsonl(auditLogPath)).toEqual([
        expect.objectContaining({
          type: 'task.deleteTask',
          actor: { source: 'api' },
          scope: { kind: 'project', projectId: 'github.com/org/repo' },
          count: 0,
          deletedTaskIds: [],
          taskId: task.id,
          outcome: 'cleanup_in_progress',
        }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});

describe('TaskLifecycleCommands.clearFinishedTasks', () => {
  test('takes one predelete snapshot and deletes finished tasks only', async () => {
    const taskStore = new TaskStore();
    const completed = taskStore.createTask('Done', '/repo');
    addSession(taskStore, completed.id, 'kookr-done');
    taskStore.completeTask(completed.id);
    const cancelled = taskStore.createTask('Cancelled', '/repo');
    addSession(taskStore, cancelled.id, 'kookr-cancelled');
    taskStore.cancelTask(cancelled.id);
    const active = taskStore.createTask('Still running', '/repo');
    addSession(taskStore, active.id, 'kookr-active');
    const takePredeleteSnapshot = vi.fn(async () => undefined);
    const broadcastSnapshot = vi.fn();
    const { deps, stop } = makeDeps(taskStore, { takePredeleteSnapshot, broadcastSnapshot });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(result).toMatchObject({
      outcome: 'cleared',
      deletedTaskIds: expect.arrayContaining([completed.id, cancelled.id]),
    });
    expect(takePredeleteSnapshot).toHaveBeenCalledOnce();
    expect(broadcastSnapshot).toHaveBeenCalledOnce();
    expect(taskStore.getTask(completed.id)).toBeUndefined();
    expect(taskStore.getTask(cancelled.id)).toBeUndefined();
    expect(taskStore.getTask(active.id)?.status).toBe('inProgress');
    expect(stop).not.toHaveBeenCalled();
  });

  test('releases hook-ingestion state for each cleared session and no other', async () => {
    const taskStore = new TaskStore();
    const completed = taskStore.createTask('Done', '/repo');
    addSession(taskStore, completed.id, 'kookr-done');
    taskStore.completeTask(completed.id);
    const active = taskStore.createTask('Still running', '/repo');
    addSession(taskStore, active.id, 'kookr-active');
    const forgetSession = vi.fn();
    const { deps } = makeDeps(taskStore, { takePredeleteSnapshot: vi.fn(async () => undefined) });
    const base = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({ ...base(), hookIngestion: { forgetSession } } as never);

    await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(forgetSession.mock.calls).toEqual([['kookr-done']]);
  });

  test('keeps finished tasks that still own dependency-probe cleanup', async () => {
    const taskStore = new TaskStore();
    const fenced = taskStore.createTask({
      prompt: 'cleanup fenced',
      cwd: '/repo',
      launchAdmission: {
        status: 'probing',
        reason: 'half_open_probe_in_flight',
        dependencies: [{ dependency: 'kb', state: 'half_open' }],
        startedAt: new Date().toISOString(),
        sessionId: 'kookr-cleanup-fenced',
      },
    });
    taskStore.startTask(fenced.id);
    taskStore.completeTask(fenced.id);
    const { deps } = makeDeps(taskStore, {
      takePredeleteSnapshot: vi.fn(async () => undefined),
    });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(result).toEqual({ outcome: 'cleared', deletedTaskIds: [] });
    expect(taskStore.getTask(fenced.id)?.launchAdmission).toMatchObject({
      status: 'probing',
      sessionId: 'kookr-cleanup-fenced',
    });
  });

  test('drops GitHub store rows for each cleared finished task', async () => {
    const taskStore = new TaskStore();
    const completed = taskStore.createTask('Done', '/repo');
    addSession(taskStore, completed.id, 'kookr-done');
    taskStore.completeTask(completed.id);
    const cancelled = taskStore.createTask('Cancelled', '/repo');
    addSession(taskStore, cancelled.id, 'kookr-cancelled');
    taskStore.cancelTask(cancelled.id);
    const active = taskStore.createTask('Still running', '/repo');
    addSession(taskStore, active.id, 'kookr-active');
    const githubStateStore = new GitHubStateStore();
    seedGithubPr(githubStateStore, completed.id, 11);
    seedGithubPr(githubStateStore, cancelled.id, 12);
    seedGithubPr(githubStateStore, active.id, 13);
    const { deps } = makeDeps(taskStore, { takePredeleteSnapshot: vi.fn(async () => undefined) });
    const baseLifecycleDeps = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({
      ...baseLifecycleDeps(),
      githubStateStore,
    });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(result).toMatchObject({
      outcome: 'cleared',
      deletedTaskIds: expect.arrayContaining([completed.id, cancelled.id]),
    });
    expect(githubStateStore.getReferences(completed.id)).toHaveLength(0);
    expect(githubStateStore.getReferences(cancelled.id)).toHaveLength(0);
    expect(githubStateStore.getReferences(active.id)).toHaveLength(1);
    expect(taskStore.getTask(active.id)?.status).toBe('inProgress');
  });

  test('yields between large clear batches without skipping finished tasks', async () => {
    const taskStore = new TaskStore();
    const finishedIds: string[] = [];
    for (let i = 0; i < 60; i++) {
      const t = taskStore.createTask(`Done ${i}`, '/repo');
      taskStore.startTask(t.id);
      taskStore.completeTask(t.id);
      finishedIds.push(t.id);
    }
    const takePredeleteSnapshot = vi.fn(async () => undefined);
    const { deps } = makeDeps(taskStore, { takePredeleteSnapshot });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(result.outcome).toBe('cleared');
    expect((result as { deletedTaskIds: string[] }).deletedTaskIds).toHaveLength(60);
    for (const id of finishedIds) {
      expect(taskStore.getTask(id)).toBeUndefined();
    }
  });

  test('deletes finished tasks only within the requested project scope', async () => {
    const taskStore = new TaskStore();
    const projectADone = taskStore.createTask({ prompt: 'A done', cwd: '/repo-a', projectId: 'github.com/org/a' });
    const projectBDone = taskStore.createTask({ prompt: 'B done', cwd: '/repo-b', projectId: 'github.com/org/b' });
    const projectATerminated = taskStore.createTask({ prompt: 'A terminated', cwd: '/repo-a', projectId: 'github.com/org/a' });
    const unscopedDone = taskStore.createTask('Unscoped done', '/repo/none');
    const projectAActive = taskStore.createTask({ prompt: 'A active', cwd: '/repo-a', projectId: 'github.com/org/a' });
    taskStore.startTask(projectADone.id);
    taskStore.completeTask(projectADone.id);
    taskStore.startTask(projectBDone.id);
    taskStore.completeTask(projectBDone.id);
    taskStore.startTask(projectATerminated.id);
    taskStore.terminateTask(projectATerminated.id);
    taskStore.startTask(unscopedDone.id);
    taskStore.completeTask(unscopedDone.id);
    taskStore.startTask(projectAActive.id);
    const { deps } = makeDeps(taskStore, { takePredeleteSnapshot: vi.fn(async () => undefined) });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({
      includeTerminated: true,
      projectId: 'github.com/org/a',
    });

    expect(result).toMatchObject({
      outcome: 'cleared',
      deletedTaskIds: expect.arrayContaining([projectADone.id, projectATerminated.id]),
    });
    expect(taskStore.getTask(projectADone.id)).toBeUndefined();
    expect(taskStore.getTask(projectATerminated.id)).toBeUndefined();
    expect(taskStore.getTask(projectBDone.id)?.status).toBe('completed');
    expect(taskStore.getTask(unscopedDone.id)?.status).toBe('completed');
    expect(taskStore.getTask(projectAActive.id)?.status).toBe('inProgress');
  });

  test('writes structured audit and broadcasts clear count for project-scoped bulk deletion', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-clear-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const completed = taskStore.createTask({ prompt: 'A done', cwd: '/repo-a', projectId: 'github.com/org/a' });
      const cancelled = taskStore.createTask({ prompt: 'A cancelled', cwd: '/repo-a', projectId: 'github.com/org/a' });
      const active = taskStore.createTask({ prompt: 'A active', cwd: '/repo-a', projectId: 'github.com/org/a' });
      const other = taskStore.createTask({ prompt: 'B done', cwd: '/repo-b', projectId: 'github.com/org/b' });
      taskStore.startTask(completed.id);
      taskStore.completeTask(completed.id);
      taskStore.startTask(cancelled.id);
      taskStore.cancelTask(cancelled.id);
      taskStore.startTask(active.id);
      taskStore.startTask(other.id);
      taskStore.completeTask(other.id);
      const { deps } = makeDeps(taskStore, {
        auditLogPath,
        takePredeleteSnapshot: vi.fn(async () => undefined),
      });

      const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({
        projectId: 'github.com/org/a',
        actor: { source: 'websocket', actorId: 'connection-1' },
      });

      expect(result).toMatchObject({
        outcome: 'cleared',
        deletedTaskIds: expect.arrayContaining([completed.id, cancelled.id]),
      });
      expect((result as { deletedTaskIds: string[] }).deletedTaskIds).toHaveLength(2);
      const rows = await readJsonl(auditLogPath) as Array<{ deletedTaskIds: string[] }>;
      expect(rows).toEqual([
        expect.objectContaining({
          type: 'task.clearCompleted',
          actor: { source: 'websocket', actorId: 'connection-1' },
          scope: { kind: 'project', projectId: 'github.com/org/a' },
          count: 2,
          deletedTaskIds: expect.any(Array),
          includeTerminated: false,
          outcome: 'cleared',
        }),
      ]);
      expect(rows[0].deletedTaskIds.sort()).toEqual([cancelled.id, completed.id].sort());
      expect(deps.broadcastToAll).toHaveBeenCalledWith(expect.objectContaining({
        type: 'alert',
        summary: 'Cleared 2 tasks',
        severity: 'info',
      }));
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('treats blank project scope as a no-op instead of a global clear', async () => {
    const taskStore = new TaskStore();
    const completed = taskStore.createTask({ prompt: 'Done', cwd: '/repo', projectId: 'github.com/org/a' });
    taskStore.startTask(completed.id);
    taskStore.completeTask(completed.id);
    const takePredeleteSnapshot = vi.fn(async () => undefined);
    const { deps } = makeDeps(taskStore, { takePredeleteSnapshot });

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({ projectId: '   ' });

    expect(result).toEqual({ outcome: 'cleared', deletedTaskIds: [] });
    expect(takePredeleteSnapshot).not.toHaveBeenCalled();
    expect(taskStore.getTask(completed.id)?.status).toBe('completed');
  });

  test('GCs the deleted task hung-task reports without touching other tasks (issue #2126)', async () => {
    const reportsDir = await mkdtemp(join(tmpdir(), 'kookr-reports-gc-'));
    try {
      const taskStore = new TaskStore();
      const doomed = taskStore.createTask('Doomed', '/repo');
      taskStore.startTask(doomed.id);
      taskStore.completeTask(doomed.id);
      const survivor = taskStore.createTask('Survivor', '/repo');
      taskStore.startTask(survivor.id);

      // Two reap reports for the doomed task (the reaper writes one per reap).
      const doomedReportA = join(reportsDir, `hung-task-${doomed.id}-2026-08-06T00-00-00-000Z.md`);
      const doomedReportB = join(reportsDir, `hung-task-${doomed.id}-2026-08-06T01-00-00-000Z.md`);
      // A survivor whose id differs: gcHungTaskReports scans the whole dir, so this
      // proves the prefix filter, not merely that the task was never swept.
      const survivorReport = join(reportsDir, `hung-task-${survivor.id}-2026-08-06T00-00-00-000Z.md`);
      // A task whose id has the doomed id as a strict prefix — the trailing
      // '-' boundary must spare it.
      const prefixSibling = join(reportsDir, `hung-task-${doomed.id}xyz-2026-08-06T00-00-00-000Z.md`);
      // A doomed-prefixed but non-`.md` partial (e.g. an interrupted write):
      // the GC matches the reaper's `*.md` glob, so this must survive.
      const doomedPartial = join(reportsDir, `hung-task-${doomed.id}-2026-08-06T02-00-00-000Z.md.tmp`);
      const unrelated = join(reportsDir, 'some-other-report.md');
      await Promise.all(
        [doomedReportA, doomedReportB, survivorReport, prefixSibling, doomedPartial, unrelated].map((p) =>
          writeFile(p, 'report', 'utf-8'),
        ),
      );

      const { deps } = makeDeps(taskStore, { reportsDir, takePredeleteSnapshot: vi.fn(async () => undefined) });

      const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({});

      expect(result).toMatchObject({ outcome: 'cleared', deletedTaskIds: [doomed.id] });
      // The GC is fire-and-forget; wait for the doomed `.md` reports to disappear.
      await vi.waitFor(async () => {
        const remaining = (await readdir(reportsDir)).sort();
        expect(remaining).toEqual(
          [
            `hung-task-${survivor.id}-2026-08-06T00-00-00-000Z.md`,
            `hung-task-${doomed.id}xyz-2026-08-06T00-00-00-000Z.md`,
            `hung-task-${doomed.id}-2026-08-06T02-00-00-000Z.md.tmp`,
            'some-other-report.md',
          ].sort(),
        );
      });
    } finally {
      await rm(reportsDir, { recursive: true, force: true });
    }
  });

  test('report GC is fail-open when the reports dir is absent (issue #2126)', async () => {
    const taskStore = new TaskStore();
    const doomed = taskStore.createTask('Doomed', '/repo');
    taskStore.startTask(doomed.id);
    taskStore.completeTask(doomed.id);
    const { deps } = makeDeps(taskStore, {
      reportsDir: join(tmpdir(), 'kookr-reports-does-not-exist', 'nested'),
      takePredeleteSnapshot: vi.fn(async () => undefined),
    });

    // gcHungTaskReports is fire-and-forget (a void IIFE), so a `readdir` failure on the
    // absent dir would escape as a process-level unhandledRejection rather than
    // failing the awaited clear. Capture rejections to prove the guard actually
    // swallows the error (mirrors session-bridge.test.ts's resilience checks).
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({});

      expect(result).toMatchObject({ outcome: 'cleared', deletedTaskIds: [doomed.id] });
      expect(taskStore.getTask(doomed.id)).toBeUndefined();
      // Let microtasks + a macrotask settle so any escaped rejection materializes.
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  test('GCs the deleted task first-hook-miss reports without touching other tasks (issue #2227)', async () => {
    const reportsDir = await mkdtemp(join(tmpdir(), 'kookr-reports-fhm-gc-'));
    try {
      const taskStore = new TaskStore();
      const doomed = taskStore.createTask('Doomed', '/repo');
      taskStore.startTask(doomed.id);
      taskStore.completeTask(doomed.id);
      const survivor = taskStore.createTask('Survivor', '/repo');
      taskStore.startTask(survivor.id);

      // Two first-hook-miss reports for the doomed task (the reaper writes one per reap).
      const doomedReportA = join(reportsDir, `first-hook-miss-${doomed.id}-2026-08-06T00-00-00-000Z.md`);
      const doomedReportB = join(reportsDir, `first-hook-miss-${doomed.id}-2026-08-06T01-00-00-000Z.md`);
      // A survivor whose id differs: gcFirstHookMissReports scans the whole dir, so this
      // proves the prefix filter, not merely that the task was never swept.
      const survivorReport = join(reportsDir, `first-hook-miss-${survivor.id}-2026-08-06T00-00-00-000Z.md`);
      // A task whose id has the doomed id as a strict prefix — the trailing
      // '-' boundary must spare it.
      const prefixSibling = join(reportsDir, `first-hook-miss-${doomed.id}xyz-2026-08-06T00-00-00-000Z.md`);
      // A doomed-prefixed but non-`.md` partial (e.g. an interrupted write):
      // the GC matches the reaper's `*.md` glob, so this must survive.
      const doomedPartial = join(reportsDir, `first-hook-miss-${doomed.id}-2026-08-06T02-00-00-000Z.md.tmp`);
      // Unrelated hung-task report for a *different* task — must survive both GCs.
      const hungOther = join(reportsDir, `hung-task-${survivor.id}-2026-08-06T00-00-00-000Z.md`);
      const unrelated = join(reportsDir, 'some-other-report.md');
      await Promise.all(
        [doomedReportA, doomedReportB, survivorReport, prefixSibling, doomedPartial, hungOther, unrelated].map((p) =>
          writeFile(p, 'report', 'utf-8'),
        ),
      );

      const { deps } = makeDeps(taskStore, { reportsDir, takePredeleteSnapshot: vi.fn(async () => undefined) });

      const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({});

      expect(result).toMatchObject({ outcome: 'cleared', deletedTaskIds: [doomed.id] });
      // The GC is fire-and-forget; wait for the doomed first-hook-miss `.md` reports to disappear.
      await vi.waitFor(async () => {
        const remaining = (await readdir(reportsDir)).sort();
        expect(remaining).toEqual(
          [
            `first-hook-miss-${survivor.id}-2026-08-06T00-00-00-000Z.md`,
            `first-hook-miss-${doomed.id}xyz-2026-08-06T00-00-00-000Z.md`,
            `first-hook-miss-${doomed.id}-2026-08-06T02-00-00-000Z.md.tmp`,
            `hung-task-${survivor.id}-2026-08-06T00-00-00-000Z.md`,
            'some-other-report.md',
          ].sort(),
        );
      });
    } finally {
      await rm(reportsDir, { recursive: true, force: true });
    }
  });

  test('first-hook-miss report GC is fail-open when the reports dir is absent (issue #2227)', async () => {
    const taskStore = new TaskStore();
    const doomed = taskStore.createTask('Doomed', '/repo');
    taskStore.startTask(doomed.id);
    taskStore.completeTask(doomed.id);
    const { deps } = makeDeps(taskStore, {
      reportsDir: join(tmpdir(), 'kookr-reports-fhm-does-not-exist', 'nested'),
      takePredeleteSnapshot: vi.fn(async () => undefined),
    });

    // gcFirstHookMissReports is fire-and-forget (a void IIFE), so a `readdir` failure on the
    // absent dir would escape as a process-level unhandledRejection rather than
    // failing the awaited clear. Capture rejections to prove the guard actually
    // swallows the error (mirrors hung-task GC resilience checks).
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const result = await new TaskLifecycleCommands(deps).clearFinishedTasks({});

      expect(result).toMatchObject({ outcome: 'cleared', deletedTaskIds: [doomed.id] });
      expect(taskStore.getTask(doomed.id)).toBeUndefined();
      // Let microtasks + a macrotask settle so any escaped rejection materializes.
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('TaskLifecycleCommands.batchAbortTasks', () => {
  test('aborts multiple active tasks in one call and interrupts their sessions', async () => {
    const taskStore = new TaskStore();
    const a = taskStore.createTask('A', '/repo');
    addSession(taskStore, a.id, 'kookr-a');
    const b = taskStore.createTask('B', '/repo');
    addSession(taskStore, b.id, 'kookr-b');
    const { deps, stop } = makeDeps(taskStore);

    const { results, summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([a.id, b.id]);

    expect(summary).toEqual({ total: 2, aborted: 2, already_terminal: 0, not_found: 0, failed: 0 });
    expect(results).toEqual([
      { taskId: a.id, outcome: 'aborted', status: 'cancelled' },
      { taskId: b.id, outcome: 'aborted', status: 'cancelled' },
    ]);
    expect(taskStore.getTask(a.id)?.status).toBe('cancelled');
    expect(taskStore.getTask(b.id)?.status).toBe('cancelled');
    expect(stop).toHaveBeenCalledWith('kookr-a');
    expect(stop).toHaveBeenCalledWith('kookr-b');
    expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledWith(a.id, 'cancelled', undefined);
  });

  test('reports mixed live / terminal / missing tasks per task', async () => {
    const taskStore = new TaskStore();
    const active = taskStore.createTask('active', '/repo');
    addSession(taskStore, active.id, 'kookr-active');
    const done = taskStore.createTask('done', '/repo');
    taskStore.startTask(done.id);
    taskStore.completeTask(done.id);
    const cancelledAlready = taskStore.createTask('already cancelled', '/repo');
    taskStore.startTask(cancelledAlready.id);
    taskStore.cancelTask(cancelledAlready.id);
    const { deps, stop } = makeDeps(taskStore);

    const { results, summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([
      active.id,
      done.id,
      cancelledAlready.id,
      'missing-task-id',
    ]);

    expect(summary).toEqual({ total: 4, aborted: 1, already_terminal: 2, not_found: 1, failed: 0 });
    expect(results).toEqual([
      { taskId: active.id, outcome: 'aborted', status: 'cancelled' },
      { taskId: done.id, outcome: 'already_terminal', status: 'completed' },
      { taskId: cancelledAlready.id, outcome: 'already_terminal', status: 'cancelled' },
      { taskId: 'missing-task-id', outcome: 'not_found' },
    ]);
    // Only the live task's session was interrupted.
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('kookr-active');
  });

  test('is idempotent: retrying does not re-transition, re-interrupt, or duplicate audit rows', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-abort-audit-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const a = taskStore.createTask('A', '/repo');
      addSession(taskStore, a.id, 'kookr-a');
      const { deps, stop } = makeDeps(taskStore, { auditLogPath });
      const commands = new TaskLifecycleCommands(deps);

      const first = await commands.batchAbortTasks([a.id], {
        reason: 'mass shutdown',
        actor: { source: 'api' },
      });
      expect(first.summary).toMatchObject({ aborted: 1, already_terminal: 0 });
      expect(stop).toHaveBeenCalledTimes(1);

      const second = await commands.batchAbortTasks([a.id], {
        reason: 'mass shutdown',
        actor: { source: 'api' },
      });
      expect(second.summary).toEqual({ total: 1, aborted: 0, already_terminal: 1, not_found: 0, failed: 0 });
      expect(second.results).toEqual([{ taskId: a.id, outcome: 'already_terminal', status: 'cancelled' }]);
      // No second interruption, no second terminal-outcome record.
      expect(stop).toHaveBeenCalledTimes(1);
      expect(deps.scheduleService?.recordTaskTerminalOutcome).toHaveBeenCalledTimes(1);

      // Exactly one audit row — the retry aborted nothing, so it appended nothing.
      const rows = await readJsonl(auditLogPath);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(expect.objectContaining({
        type: 'task.batchAbort',
        actor: { source: 'api' },
        reason: 'mass shutdown',
        count: 1,
        abortedTaskIds: [a.id],
        summary: { total: 1, aborted: 1, already_terminal: 0, not_found: 0, failed: 0 },
      }));
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('dedupes and trims repeated ids so a task aborts once', async () => {
    const taskStore = new TaskStore();
    const a = taskStore.createTask('A', '/repo');
    addSession(taskStore, a.id, 'kookr-a');
    const { deps, stop } = makeDeps(taskStore);

    const { results, summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([
      a.id,
      `  ${a.id}  `,
      '',
      a.id,
    ]);

    expect(summary).toEqual({ total: 1, aborted: 1, already_terminal: 0, not_found: 0, failed: 0 });
    expect(results).toEqual([{ taskId: a.id, outcome: 'aborted', status: 'cancelled' }]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('reports a per-task failure without blocking the rest of the batch', async () => {
    const taskStore = new TaskStore();
    const bad = taskStore.createTask('bad', '/repo');
    addSession(taskStore, bad.id, 'kookr-bad');
    const good = taskStore.createTask('good', '/repo');
    addSession(taskStore, good.id, 'kookr-good');
    const { deps } = makeDeps(taskStore);
    const baseLifecycleDeps = deps.getLifecycleDeps;
    deps.getLifecycleDeps = () => ({
      ...baseLifecycleDeps(),
      adapter: {
        stop: vi.fn(async (session: string) => {
          if (session === 'kookr-bad') throw new Error('stop failed');
        }),
      },
    } as never);

    const { results, summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([bad.id, good.id]);

    expect(summary).toEqual({ total: 2, aborted: 1, already_terminal: 0, not_found: 0, failed: 1 });
    expect(results).toEqual([
      { taskId: bad.id, outcome: 'failed', error: 'stop failed' },
      { taskId: good.id, outcome: 'aborted', status: 'cancelled' },
    ]);
    // The failed task keeps its live state; the healthy one still converged.
    expect(taskStore.getTask(bad.id)?.status).toBe('inProgress');
    expect(taskStore.getTask(good.id)?.status).toBe('cancelled');
  });

  test('does not write an audit row when nothing is aborted', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-abort-noop-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const done = taskStore.createTask('done', '/repo');
      taskStore.startTask(done.id);
      taskStore.completeTask(done.id);
      const { deps } = makeDeps(taskStore, { auditLogPath });

      const { summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([done.id, 'missing'], {
        actor: { source: 'api' },
      });

      expect(summary).toEqual({ total: 2, aborted: 0, already_terminal: 1, not_found: 1, failed: 0 });
      await expect(readFile(auditLogPath, 'utf-8')).rejects.toThrow();
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('audits a wholly-failed batch (nothing aborted, teardown failed)', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-abort-allfail-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const bad = taskStore.createTask('bad', '/repo');
      addSession(taskStore, bad.id, 'kookr-bad');
      const { deps } = makeDeps(taskStore, { auditLogPath });
      const baseLifecycleDeps = deps.getLifecycleDeps;
      deps.getLifecycleDeps = () => ({
        ...baseLifecycleDeps(),
        adapter: { stop: vi.fn(async () => { throw new Error('daemon down'); }) },
      } as never);

      const { summary } = await new TaskLifecycleCommands(deps).batchAbortTasks([bad.id], {
        actor: { source: 'websocket', actorId: 'conn-1' },
      });

      expect(summary).toEqual({ total: 1, aborted: 0, already_terminal: 0, not_found: 0, failed: 1 });
      const rows = await readJsonl(auditLogPath);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(expect.objectContaining({
        type: 'task.batchAbort',
        abortedTaskIds: [],
        summary: { total: 1, aborted: 0, already_terminal: 0, not_found: 0, failed: 1 },
      }));
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  test('redacts secrets and truncates an over-long reason in the audit row', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kookr-abort-reason-'));
    const auditLogPath = join(auditDir, 'audit.jsonl');
    try {
      const taskStore = new TaskStore();
      const a = taskStore.createTask('A', '/repo');
      addSession(taskStore, a.id, 'kookr-a');
      const b = taskStore.createTask('B', '/repo');
      addSession(taskStore, b.id, 'kookr-b');
      const { deps } = makeDeps(taskStore, { auditLogPath });
      const commands = new TaskLifecycleCommands(deps);

      await commands.batchAbortTasks([a.id], { reason: 'leak ghp_0123456789abcdefghij now' });
      await commands.batchAbortTasks([b.id], { reason: 'x'.repeat(600) });

      const rows = await readJsonl(auditLogPath) as Array<{ reason?: string }>;
      expect(rows).toHaveLength(2);
      // Secret is redacted, never persisted verbatim.
      expect(rows[0].reason).not.toContain('ghp_0123456789abcdefghij');
      expect(rows[0].reason).toContain('[REDACTED]');
      // Over-long reason is truncated with a marker.
      expect(rows[1].reason!.endsWith(' [truncated]')).toBe(true);
      expect(rows[1].reason!.length).toBeLessThanOrEqual(600);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});

describe('TaskLifecycleCommands.requestTaskSnapshotReflect', () => {
  async function makeSnapshotDeps(taskStore: TaskStore) {
    const dir = await mkdtemp(join(tmpdir(), 'snapshot-reflect-'));
    const interactionLog = { append: vi.fn(async () => undefined) } as never;
    const { deps } = makeDeps(taskStore, {
      interactionLog,
      taskSnapshotDir: join(dir, 'snapshots'),
      hooksDir: join(dir, 'hooks'),
      reflectWorktreesDir: join(dir, 'reflect'),
      readInteractionLogSnapshot: async () => [],
      // Non-git cwd → requestTaskReflect bails cleanly before any worktree work;
      // the interaction-log append we assert on happens earlier regardless.
      launchTask: vi.fn(async () => ({ task: {} as never, queued: false })),
    });
    return { deps, interactionLog, dir };
  }

  test('records the trimmed hint in the interaction log', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Reflect target', '/repo');
    addSession(taskStore, task.id);
    const { deps, interactionLog, dir } = await makeSnapshotDeps(taskStore);
    try {
      await new TaskLifecycleCommands(deps).requestTaskSnapshotReflect(task.id, '  liked the e2e tests  ');
      expect(interactionLog.append).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'task_reflect_requested', hint: 'liked the e2e tests' }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('omits the hint when it is blank or absent', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Reflect target', '/repo');
    addSession(taskStore, task.id);
    const { deps, interactionLog, dir } = await makeSnapshotDeps(taskStore);
    try {
      await new TaskLifecycleCommands(deps).requestTaskSnapshotReflect(task.id, '   ');
      const appended = (interactionLog.append as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(appended.type).toBe('task_reflect_requested');
      expect(appended).not.toHaveProperty('hint');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('playbook chain tips (RFC rfc-playbook-chains)', () => {
  const chain = (overrides: Record<string, unknown> = {}) => ({
    chainId: 'c1', iteration: 1, maxIterations: 5, startedAt: '2026-11-14T00:00:00.000Z', unhealthyStreak: 0, ...overrides,
  });

  test('refuses to delete the live tip of a chain, which would lose the chain', async () => {
    const taskStore = new TaskStore();
    const tip = taskStore.createTask({ prompt: 'iteration 1', cwd: '/repo', chain: chain() });
    addSession(taskStore, tip.id);
    taskStore.completeTask(tip.id);
    const { deps } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).deleteTask(tip.id);

    expect(result).toMatchObject({ outcome: 'invalid', code: 'live_chain_tip' });
    expect(taskStore.getTask(tip.id)).toBeDefined();
  });

  test('deletes a chain task once it has a successor or the chain has ended', async () => {
    const taskStore = new TaskStore();
    const advanced = taskStore.createTask({ prompt: 'iteration 1', cwd: '/repo', chain: chain({ successorTaskId: 'next' }) });
    const ended = taskStore.createTask({ prompt: 'iteration 5', cwd: '/repo', chain: chain({ iteration: 5, ended: { at: '2026-11-14T01:00:00.000Z', reason: 'iterations_reached' } }) });
    for (const t of [advanced, ended]) { addSession(taskStore, t.id, `kookr-${t.id}`); taskStore.completeTask(t.id); }
    const { deps } = makeDeps(taskStore);
    const commands = new TaskLifecycleCommands(deps);

    expect((await commands.deleteTask(advanced.id)).outcome).toBe('deleted');
    expect((await commands.deleteTask(ended.id)).outcome).toBe('deleted');
  });

  test('clear-completed skips a live chain tip and clears everything else', async () => {
    const taskStore = new TaskStore();
    const tip = taskStore.createTask({ prompt: 'iteration 2', cwd: '/repo', chain: chain({ iteration: 2 }) });
    const plain = taskStore.createTask('Done', '/repo');
    for (const t of [tip, plain]) { addSession(taskStore, t.id, `kookr-${t.id}`); taskStore.completeTask(t.id); }
    const { deps, stop } = makeDeps(taskStore);

    const result = await new TaskLifecycleCommands(deps).clearFinishedTasks();

    expect(result).toMatchObject({ outcome: 'cleared', deletedTaskIds: [plain.id] });
    expect(taskStore.getTask(tip.id)).toBeDefined();
    stop?.();
  });
});
