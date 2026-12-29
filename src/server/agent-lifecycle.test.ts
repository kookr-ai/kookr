import { describe, test, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../core/tasks.js';
import { InvalidTransitionError, TaskStore, LAUNCH_RESERVATION_TTL_MS } from '../core/tasks.js';
import { TokenTracker } from '../core/token-tracker.js';
import {
  registerNewAgent,
  handleTerminalInput,
  handleTerminalKeystroke,
  cleanupSessionResources,
  completeTask,
  cancelTask,
  terminateTask,
  promotePendingTasks,
  type AgentLifecycleDeps,
  type TerminalInputDeps,
  type LifecycleDeps,
  type PromotionDeps,
} from './agent-lifecycle.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { AdapterRegistry } from '../adapters/agent-adapter.js';
import { aSession, aTask } from '../core/__fixtures__/task-builders.js';
import { projectTerminalReceipt } from '../core/terminal-receipt.js';
import { OpenCodeSessionUnreadableError } from '../adapters/opencode-adapter.js';
import { TaskLifecycleCommands } from './use-cases/task-lifecycle-commands.js';
import { Monitor } from '../core/monitor.js';
import { AttentionQueue } from '../core/attention-queue.js';
import { LaunchDependencyAdmission } from '../core/launch-dependency-admission.js';
import type { LaunchPreflightFinding } from '../core/launch-dependency-preflight.js';

// Mock MAX_ACTIVE_TASKS to 2 for concurrency tests
vi.mock('./config.js', () => ({ MAX_ACTIVE_TASKS: 2 }));

// Mock getProjectId and deriveCanonicalPath so we can control their behavior
const mockGetProjectId = vi.fn();
const mockDeriveCanonicalPath = vi.fn();
vi.mock('../core/project-identity.js', () => ({
  getProjectId: (...args: unknown[]) => mockGetProjectId(...args),
  deriveCanonicalPath: (...args: unknown[]) => mockDeriveCanonicalPath(...args),
}));

// Mock cleanupTaskWorktrees (fire-and-forget in completeTask/cancelTask)
const mockCleanupTaskWorktrees = vi.fn().mockResolvedValue(undefined);
// The chain-hold check is pure (no git), so the real one runs (issue #3972).
vi.mock('../adapters/git-worktree.js', async (importOriginal) => ({
  cleanupTaskWorktrees: (...args: unknown[]) => mockCleanupTaskWorktrees(...args),
  isTaskWorktreeReservedForChain:
    (await importOriginal<typeof import('../adapters/git-worktree.js')>()).isTaskWorktreeReservedForChain,
}));

// Mock removeReflectWorktree (fire-and-forget reflect-worktree reclaim on terminal transitions)
const mockRemoveReflectWorktree = vi.fn().mockResolvedValue(true);
vi.mock('./use-cases/request-task-reflect.js', () => ({
  removeReflectWorktree: (...args: unknown[]) => mockRemoveReflectWorktree(...args),
}));

// Mock nowISO for deterministic timestamps in interaction log assertions
vi.mock('../core/interaction-log.js', () => ({
  nowISO: () => '2026-03-31T00:00:00.000Z',
}));

function lifecycleTask(overrides: Partial<Task> = {}): Task {
  const task = aTask({
    prompt: 'Fix the bug in auth',
    cwd: '/workspace/project',
    sessions: [aSession({
      tmuxSession: 'kookr-abc123',
      cwd: '/workspace/project',
      createdAt: new Date(),
      lastStatus: 'inProgress',
    })],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  // These fixtures model tasks created by the current TaskStore. Tests that
  // exercise legacy recovery explicitly construct a task without intent.
  return task.launchIntent === undefined
    ? {
        ...task,
        launchIntent: {
          schemaVersion: 'task-launch-intent.v1',
          agentType: task.agentType,
        },
      }
    : task;
}

function makeDeps(overrides: Partial<AgentLifecycleDeps> = {}): AgentLifecycleDeps {
  return {
    monitor: { registerAgent: vi.fn(), getSnapshot: vi.fn().mockReturnValue([]) } as unknown as AgentLifecycleDeps['monitor'],
    watchdog: { registerAgent: vi.fn() } as any,
    hookWatcher: { isWatching: vi.fn().mockReturnValue(false), watch: vi.fn() } as any,
    interactionLog: { append: vi.fn().mockResolvedValue(undefined) } as any,
    githubScanner: { isActive: vi.fn().mockReturnValue(false), processTaskPrompt: vi.fn() } as any,
    autoNameTask: vi.fn(),
    flushTasks: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('registerNewAgent', () => {
  beforeEach(() => {
    mockGetProjectId.mockReset();
    mockDeriveCanonicalPath.mockReset();
    // Default: pass cwd through unchanged so the auto-stamp branch can fire
    // when a projectConfigStore is supplied.
    mockDeriveCanonicalPath.mockImplementation((cwd: string) => cwd);
  });

  test('registers all sessions with monitor', async () => {
    const task = lifecycleTask({
      sessions: [
        { tmuxSession: 'kookr-a', lastStatus: 'inProgress' },
        { tmuxSession: 'kookr-b', lastStatus: 'inProgress' },
      ] as any,
    });
    const deps = makeDeps();

    await registerNewAgent(task, deps);

    expect(deps.monitor.registerAgent).toHaveBeenCalledWith('kookr-a');
    expect(deps.monitor.registerAgent).toHaveBeenCalledWith('kookr-b');
  });

  test('registers all sessions with watchdog', async () => {
    const task = lifecycleTask();
    const deps = makeDeps();

    await registerNewAgent(task, deps);

    expect(deps.watchdog.registerAgent).toHaveBeenCalledWith('kookr-abc123');
  });

  test('starts hook watcher for sessions not already watched', async () => {
    const deps = makeDeps();

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.hookWatcher.isWatching).toHaveBeenCalledWith('kookr-abc123');
    expect(deps.hookWatcher.watch).toHaveBeenCalledWith('kookr-abc123', { replayExisting: true });
  });

  test('skips hook watcher for sessions already watched', async () => {
    const deps = makeDeps({
      hookWatcher: { isWatching: vi.fn().mockReturnValue(true), watch: vi.fn() } as any,
    });

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.hookWatcher.watch).not.toHaveBeenCalled();
  });

  test('logs agent_launched to interaction log', async () => {
    const deps = makeDeps();

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agent_launched',
        agentId: 'kookr-abc123',
        taskPrompt: 'Fix the bug in auth',
      }),
    );
  });

  test('works without interactionLog (optional dep)', async () => {
    const deps = makeDeps({ interactionLog: undefined });

    await registerNewAgent(lifecycleTask(), deps);

    // Core registrations still happen even without interaction log
    expect(deps.monitor.registerAgent).toHaveBeenCalledWith('kookr-abc123');
    expect(deps.watchdog.registerAgent).toHaveBeenCalledWith('kookr-abc123');
  });

  test('scans for GitHub references when scanner is active', async () => {
    const deps = makeDeps({
      githubScanner: {
        isActive: vi.fn().mockReturnValue(true),
        processTaskPrompt: vi.fn(),
      } as any,
    });

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.githubScanner.processTaskPrompt).toHaveBeenCalledWith('task-1');
  });

  test('skips GitHub scan when scanner is inactive', async () => {
    const deps = makeDeps();

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.githubScanner.processTaskPrompt).not.toHaveBeenCalled();
  });

  test('auto-names task when task has no name', async () => {
    const deps = makeDeps();

    await registerNewAgent(lifecycleTask(), deps);

    expect(deps.autoNameTask).toHaveBeenCalledWith('task-1', 'Fix the bug in auth', '/workspace/project', undefined);
  });

  test('passes criteria to autoNameTask', async () => {
    const deps = makeDeps();
    const task = lifecycleTask({ criteria: 'Must pass all tests' });

    await registerNewAgent(task, deps);

    expect(deps.autoNameTask).toHaveBeenCalledWith('task-1', 'Fix the bug in auth', '/workspace/project', 'Must pass all tests');
  });

  test('skips auto-naming when task already has an explicit name (e.g., playbooks)', async () => {
    const deps = makeDeps();
    const task = lifecycleTask({ name: 'My Playbook' });

    await registerNewAgent(task, deps);

    expect(deps.autoNameTask).not.toHaveBeenCalled();
  });

  test('auto-names task carrying the deterministic creation-time placeholder (issue #1554)', async () => {
    const deps = makeDeps();
    // A task named from birth carries `autoNamed`; the LLM namer must still run
    // to upgrade the placeholder.
    const task = lifecycleTask({ name: 'Fix the bug in auth', autoNamed: true });

    await registerNewAgent(task, deps);

    expect(deps.autoNameTask).toHaveBeenCalledWith('task-1', 'Fix the bug in auth', '/workspace/project', undefined);
  });

  test('resolves projectId via getProjectId when taskStore is provided', async () => {
    const mockSetProjectId = vi.fn();
    const deps = makeDeps({
      taskStore: { setProjectId: mockSetProjectId } as any,
    });
    mockGetProjectId.mockResolvedValue('kookr-abc');

    const task = lifecycleTask({ projectId: undefined });
    await registerNewAgent(task, deps);

    // getProjectId is fire-and-forget — wait for it to settle
    await vi.waitFor(() => {
      expect(mockSetProjectId).toHaveBeenCalledWith('task-1', 'kookr-abc');
    });
  });

  test('getProjectId failure does not crash registration', async () => {
    const mockSetProjectId = vi.fn();
    const deps = makeDeps({
      taskStore: { setProjectId: mockSetProjectId } as any,
    });
    mockGetProjectId.mockRejectedValue(new Error('git not found'));

    const task = lifecycleTask({ projectId: undefined });
    await registerNewAgent(task, deps);

    // Wait for the rejected promise to settle — setProjectId should NOT be called
    await vi.waitFor(() => {
      // The catch handler runs asynchronously; verify it settled by checking
      // that getProjectId was called (confirming the promise chain executed)
      expect(mockGetProjectId).toHaveBeenCalled();
    });
    expect(mockSetProjectId).not.toHaveBeenCalled();
  });

  test('uses task.id as agentId fallback when no sessions', async () => {
    const deps = makeDeps();
    const task = lifecycleTask({ sessions: [] as any });

    await registerNewAgent(task, deps);

    expect(deps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'task-1',
      }),
    );
  });

  test('stamps ProjectConfig.localPath on first task start when configStore is provided', async () => {
    const setLocalPathIfUnset = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      taskStore: { setProjectId: vi.fn() } as any,
      projectConfigStore: { setLocalPathIfUnset } as any,
    });
    mockGetProjectId.mockResolvedValue('github.com/org/repo');
    mockDeriveCanonicalPath.mockReturnValue('/canonical/repo');

    const task = lifecycleTask({ projectId: undefined, cwd: '/canonical/repo-prod' });
    await registerNewAgent(task, deps);

    await vi.waitFor(() => {
      expect(setLocalPathIfUnset).toHaveBeenCalledWith(
        'github.com/org/repo',
        '/canonical/repo',
      );
    });
    // Pin that the indirection through deriveCanonicalPath actually happened
    // — a refactor that bypassed the helper and stamped task.cwd directly
    // would still satisfy the previous assertion (since mocks fall through).
    expect(mockDeriveCanonicalPath).toHaveBeenCalledWith('/canonical/repo-prod');
  });

  test('stamps localPath for a task whose project was already resolved at launch', async () => {
    const setLocalPathIfUnset = vi.fn().mockResolvedValue(true);
    const setProjectId = vi.fn();
    const deps = makeDeps({
      taskStore: { setProjectId } as any,
      projectConfigStore: { setLocalPathIfUnset } as any,
    });
    mockGetProjectId.mockResolvedValue('github.com/org/repo');
    mockDeriveCanonicalPath.mockReturnValue('/canonical/repo');

    await registerNewAgent(lifecycleTask({ projectId: 'github.com/org/repo' }), deps);

    await vi.waitFor(() => {
      expect(setLocalPathIfUnset).toHaveBeenCalledWith('github.com/org/repo', '/canonical/repo');
    });
    expect(setProjectId).not.toHaveBeenCalled();
  });

  test('does not record the folder as home of another project the task was launched for', async () => {
    const setLocalPathIfUnset = vi.fn().mockResolvedValue(true);
    const setProjectId = vi.fn();
    const deps = makeDeps({
      taskStore: { setProjectId } as any,
      projectConfigStore: { setLocalPathIfUnset } as any,
    });
    const resolved = Promise.resolve('github.com/org/repo');
    mockGetProjectId.mockReturnValue(resolved);
    mockDeriveCanonicalPath.mockReturnValue('/canonical/repo');

    await registerNewAgent(lifecycleTask({ projectId: 'github.com/other/target' }), deps);
    await resolved;
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockGetProjectId).toHaveBeenCalled();
    expect(setLocalPathIfUnset).not.toHaveBeenCalled();
    expect(setProjectId).not.toHaveBeenCalled();
  });

  test('skips localPath stamp when deriveCanonicalPath returns null', async () => {
    const setLocalPathIfUnset = vi.fn().mockResolvedValue(false);
    const deps = makeDeps({
      taskStore: { setProjectId: vi.fn() } as any,
      projectConfigStore: { setLocalPathIfUnset } as any,
    });
    mockGetProjectId.mockResolvedValue('github.com/org/repo');
    mockDeriveCanonicalPath.mockReturnValue(null);

    const task = lifecycleTask({ projectId: undefined, cwd: '/missing' });
    await registerNewAgent(task, deps);

    // Wait for the projectId resolution to complete so the canonical-path
    // branch has had a chance to run too.
    await vi.waitFor(() => {
      expect(mockDeriveCanonicalPath).toHaveBeenCalledWith('/missing');
    });
    expect(setLocalPathIfUnset).not.toHaveBeenCalled();
  });

  test('does not touch localPath when no projectConfigStore is provided', async () => {
    const deps = makeDeps({
      taskStore: { setProjectId: vi.fn() } as any,
    });
    mockGetProjectId.mockResolvedValue('github.com/org/repo');

    const task = lifecycleTask({ projectId: undefined });
    await registerNewAgent(task, deps);

    await vi.waitFor(() => {
      expect(deps.taskStore!.setProjectId).toHaveBeenCalled();
    });
    expect(mockDeriveCanonicalPath).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handleTerminalInput
// ---------------------------------------------------------------------------

function makeTerminalInputDeps(overrides: Partial<TerminalInputDeps> = {}): TerminalInputDeps {
  return {
    monitor: {
      markInputReceived: vi.fn().mockReturnValue(true),
      getSnapshot: vi.fn().mockReturnValue([]),
      isPermissionBlocked: vi.fn().mockReturnValue(false),
    } as any,
    watchdog: { recordInputReceived: vi.fn() },
    abortPendingSuggestion: vi.fn(),
    broadcastToAll: vi.fn(),
    serverCwd: '/workspace/project',
    ...overrides,
  };
}

describe('handleTerminalInput', () => {
  test('aborts suggestion and broadcasts when markInputReceived returns true', () => {
    const deps = makeTerminalInputDeps();

    handleTerminalInput(deps, 'kookr-session-1');

    expect(deps.monitor.markInputReceived).toHaveBeenCalledWith('kookr-session-1');
    expect(deps.watchdog?.recordInputReceived).toHaveBeenCalledWith('kookr-session-1');
    expect(deps.abortPendingSuggestion).toHaveBeenCalledWith('kookr-session-1');
    expect(deps.broadcastToAll).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'snapshot', serverCwd: '/workspace/project' }),
    );
  });

  test('does NOT abort or broadcast when markInputReceived returns false', () => {
    const deps = makeTerminalInputDeps({
      monitor: {
        markInputReceived: vi.fn().mockReturnValue(false),
        getSnapshot: vi.fn().mockReturnValue([]),
        isPermissionBlocked: vi.fn().mockReturnValue(false),
      } as any,
    });

    handleTerminalInput(deps, 'kookr-session-1');

    expect(deps.monitor.markInputReceived).toHaveBeenCalledWith('kookr-session-1');
    expect(deps.watchdog?.recordInputReceived).not.toHaveBeenCalled();
    expect(deps.abortPendingSuggestion).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
  });
});

describe('handleTerminalKeystroke', () => {
  test('delegates to handleTerminalInput when agent is permission-blocked', () => {
    const deps = makeTerminalInputDeps({
      monitor: {
        markInputReceived: vi.fn().mockReturnValue(true),
        getSnapshot: vi.fn().mockReturnValue([]),
        isPermissionBlocked: vi.fn().mockReturnValue(true),
      } as any,
    });

    handleTerminalKeystroke(deps, 'kookr-session-1');

    // Should have gone through handleTerminalInput path, tagged as a raw key
    expect(deps.monitor.markInputReceived).toHaveBeenCalledWith('kookr-session-1', { source: 'keystroke' });
    expect(deps.abortPendingSuggestion).toHaveBeenCalledWith('kookr-session-1');
  });

  test('does nothing when agent is NOT permission-blocked', () => {
    const deps = makeTerminalInputDeps({
      monitor: {
        markInputReceived: vi.fn().mockReturnValue(true),
        getSnapshot: vi.fn().mockReturnValue([]),
        isPermissionBlocked: vi.fn().mockReturnValue(false),
      } as any,
    });

    handleTerminalKeystroke(deps, 'kookr-session-1');

    expect(deps.monitor.isPermissionBlocked).toHaveBeenCalledWith('kookr-session-1');
    expect(deps.monitor.markInputReceived).not.toHaveBeenCalled();
    expect(deps.abortPendingSuggestion).not.toHaveBeenCalled();
  });

  test('keeps a real Monitor awaiting the choice after arrow + Enter at a permission prompt (#3516)', () => {
    const monitor = new Monitor(new TaskStore(), new AttentionQueue());
    monitor.processEvents('kookr-session-1', [{
      type: 'permission_request', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' },
    }]);
    const deps = makeTerminalInputDeps({ monitor });

    // SessionBridge.notifyInput order: the keystroke callback fires first,
    // then the Enter callback for a byte sequence containing \r.
    handleTerminalKeystroke(deps, 'kookr-session-1');
    handleTerminalInput(deps, 'kookr-session-1');

    expect(monitor.isPermissionBlocked('kookr-session-1')).toBe(false);
    expect(monitor.isAwaitingChoice('kookr-session-1')).toBe(true);
    expect(deps.broadcastToAll).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// completeTask / cancelTask
// ---------------------------------------------------------------------------

function makeLifecycleDeps(overrides: Partial<LifecycleDeps> = {}): LifecycleDeps {
  return {
    adapter: { stop: vi.fn().mockResolvedValue(undefined) },
    monitor: { unregisterAgent: vi.fn() },
    taskStore: {
      getTask: vi.fn(),
      completeTask: vi.fn(),
      cancelTask: vi.fn(),
      terminateTask: vi.fn(),
      updateSession: vi.fn(),
      updateSessionWorktreeHealth: vi.fn(),
      setCriteriaVerdict: vi.fn(),
      findTaskBySession: vi.fn(),
    } as any,
    interactionLog: { append: vi.fn().mockResolvedValue(undefined) } as any,
    hookWatcher: { stop: vi.fn() },
    watchdog: { unregisterAgent: vi.fn() },
    ...overrides,
  };
}

describe('completeTask', () => {
  beforeEach(() => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('throws Error when task not found', async () => {
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

    await expect(completeTask('nonexistent-id', deps)).rejects.toThrow('Task not found: nonexistent-id');
  });

  test('stops active sessions and marks task completed', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    expect(deps.adapter.stop).toHaveBeenCalledWith('kookr-s1');
    expect(deps.monitor.unregisterAgent).toHaveBeenCalledWith('kookr-s1');
    expect(deps.taskStore.updateSession).toHaveBeenCalledWith('task-42', 'kookr-s1', { lastStatus: 'completed' });
    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');
    expect(mockCleanupTaskWorktrees).toHaveBeenCalledWith(deps.taskStore, 'task-42', deps.interactionLog);
  });

  test('TS-CLEANUP-004: skips task worktree cleanup when the completion override is disabled', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps, { cleanupWorktree: false });

    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');
    expect(deps.adapter.stop).toHaveBeenCalledWith('kookr-s1');
    expect(mockCleanupTaskWorktrees).not.toHaveBeenCalled();
  });

  describe('keep-worktree choice on a playbook chain member (issue #3972)', () => {
    const CHAIN_CWD = '/wt/chain';

    /** A started chain iteration with a worktree session at CHAIN_CWD. */
    function startedChainTask(taskStore: TaskStore, iteration: number, maxIterations: number): string {
      const task = taskStore.createTask({
        prompt: 'Chain iteration',
        cwd: CHAIN_CWD,
        chain: { chainId: '', iteration, maxIterations, startedAt: new Date().toISOString(), unhealthyStreak: 0 },
      });
      taskStore.addSession(task.id, {
        tmuxSession: `s-${task.id}`, agentType: 'claude-code', cwd: CHAIN_CWD, createdAt: new Date(),
        gitIsWorktree: true, gitBranch: 'feature', gitCommit: 'abc123',
      });
      // Adding the session starts the task.
      expect(taskStore.getTask(task.id)!.status).toBe('inProgress');
      return task.id;
    }

    test('a finished final iteration completed with "keep" records the choice', async () => {
      const taskStore = new TaskStore();
      // Terminated by the system and the last of 3: the chain is about to
      // end, so the dialog offered the choice.
      const id = startedChainTask(taskStore, 3, 3);
      taskStore.terminateTask(id, { reason: 'timeout' });

      await completeTask(id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(id)!.status).toBe('completed');
      expect(taskStore.getTask(id)!.worktreeKeptOnComplete).toBe(true);
    });

    test('a running mid-chain tip completed while the chain holds its worktree records no choice', async () => {
      // The dialog showed "kept: a playbook chain will run its next iteration
      // here" and sent false for that reason, not as the operator's choice.
      const taskStore = new TaskStore();
      const id = startedChainTask(taskStore, 1, 5);

      await completeTask(id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(id)!.status).toBe('completed');
      expect(taskStore.getTask(id)!.worktreeKeptOnComplete).toBeUndefined();
    });

    test('a running final iteration completed with "keep" records the choice (issue #4019)', async () => {
      // Completing it ends the chain, so the dialog offered the choice even
      // though the iteration was still running when it opened.
      const taskStore = new TaskStore();
      const id = startedChainTask(taskStore, 3, 3);

      await completeTask(id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(id)!.status).toBe('completed');
      expect(taskStore.getTask(id)!.worktreeKeptOnComplete).toBe(true);
    });

    test('a running tip with a stop request completed with "keep" records the choice (issue #4019)', async () => {
      const taskStore = new TaskStore();
      const id = startedChainTask(taskStore, 1, 5);
      taskStore.updateChain(id, (chain) => ({ ...chain, stopRequest: { at: new Date().toISOString(), by: 'operator' } }));

      await completeTask(id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(id)!.worktreeKeptOnComplete).toBe(true);
    });

    test('a finished mid-chain iteration the chain will relaunch records no choice', async () => {
      const taskStore = new TaskStore();
      const id = startedChainTask(taskStore, 1, 5);
      taskStore.terminateTask(id, { reason: 'timeout' });

      await completeTask(id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(id)!.worktreeKeptOnComplete).toBeUndefined();
    });

    test('no choice is recorded without an explicit false, nor outside a chain', async () => {
      const taskStore = new TaskStore();
      const chainId = startedChainTask(taskStore, 3, 3);
      taskStore.terminateTask(chainId, { reason: 'timeout' });
      const plain = taskStore.createTask({ prompt: 'Plain task', cwd: '/wt/plain' });
      taskStore.startTask(plain.id);

      await completeTask(chainId, makeLifecycleDeps({ taskStore }));
      await completeTask(plain.id, makeLifecycleDeps({ taskStore }), { cleanupWorktree: false });

      expect(taskStore.getTask(chainId)!.worktreeKeptOnComplete).toBeUndefined();
      expect(taskStore.getTask(plain.id)!.worktreeKeptOnComplete).toBeUndefined();
    });
  });

  test('uses the live cleanup setting when no per-task override is supplied', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const deps = makeLifecycleDeps({ getCleanupWorktreeOnComplete: () => false });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    expect(mockCleanupTaskWorktrees).not.toHaveBeenCalled();
  });

  test('explicitly enables cleanup even when the saved setting is disabled', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const deps = makeLifecycleDeps({ getCleanupWorktreeOnComplete: () => false });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps, { cleanupWorktree: true });

    expect(mockCleanupTaskWorktrees).toHaveBeenCalledWith(deps.taskStore, 'task-42', deps.interactionLog);
  });

  test('does not wait for terminal stop before marking task completed', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress' },
      ] as any,
    });
    let resolveStop!: () => void;
    const stop = vi.fn(() => new Promise<void>((resolve) => {
      resolveStop = resolve;
    }));
    const deps = makeLifecycleDeps({
      adapter: { stop },
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    const result = await Promise.race([
      completeTask('task-42', deps).then(() => 'completed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 10)),
    ]);

    expect(result).toBe('completed');
    expect(stop).toHaveBeenCalledWith('kookr-s1');
    expect(deps.taskStore.updateSession).toHaveBeenCalledWith('task-42', 'kookr-s1', { lastStatus: 'completed' });
    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');

    resolveStop();
  });

  test('does not mark an exact probe session dead before background stop succeeds', async () => {
    const task = lifecycleTask({
      id: 'task-probe-cleanup',
      status: 'inProgress',
      launchAdmission: {
        status: 'probing',
        reason: 'half_open_probe_in_flight',
        dependencies: [{ dependency: 'kb', state: 'half_open' }],
        startedAt: new Date().toISOString(),
        sessionId: 'kookr-probe-cleanup',
      },
      sessions: [aSession({
        tmuxSession: 'kookr-probe-cleanup',
        lastStatus: 'running',
      })],
    });
    let rejectStop!: (error: Error) => void;
    const stop = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectStop = reject;
    }));
    const deps = makeLifecycleDeps({ adapter: { stop } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await completeTask(task.id, deps);
      expect(deps.taskStore.completeTask).toHaveBeenCalledWith(task.id);
      expect(deps.taskStore.updateSession).not.toHaveBeenCalledWith(
        task.id,
        'kookr-probe-cleanup',
        { lastStatus: 'completed' },
      );

      rejectStop(new Error('physical stop rejected'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(deps.taskStore.updateSession).not.toHaveBeenCalledWith(
        task.id,
        'kookr-probe-cleanup',
        { lastStatus: 'completed' },
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('records unknown criteria verdict when no completion event window exists', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      criteria: 'Open a PR',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress' },
      ] as any,
    });
    const deps = makeLifecycleDeps({
      monitor: {
        unregisterAgent: vi.fn(),
        getAgentEvents: vi.fn().mockReturnValue([]),
      },
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    await vi.waitFor(() => {
      expect(deps.taskStore.setCriteriaVerdict).toHaveBeenCalledWith(
        'task-42',
        expect.objectContaining({
          source: 'no-event-window',
          summary: { pass: 0, fail: 0, unknown: 1 },
        }),
      );
    });
  });

  test('skips cleanup for sessions already in terminal state (completed/aborted)', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-done', lastStatus: 'completed' },
        { tmuxSession: 'kookr-dead', lastStatus: 'aborted' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    // adapter.stop should NOT be called for already-terminal sessions
    expect(deps.adapter.stop).not.toHaveBeenCalled();
    expect(deps.taskStore.updateSession).not.toHaveBeenCalled();
    // But completeTask on the store should still be called
    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');
  });

  test('logs task_completed to interaction log', async () => {
    const task = lifecycleTask({ id: 'task-42', sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    expect(deps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_completed',
        taskId: 'task-42',
        agentId: 'kookr-s1',
        reason: 'user_marked',
      }),
    );
  });

  test('marks completed sessions with missing worktrees as cleaned_up', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress', worktreeHealth: 'missing_unexpectedly' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    expect(deps.taskStore.updateSessionWorktreeHealth).toHaveBeenCalledWith(
      'task-42',
      'kookr-s1',
      'cleaned_up',
    );
  });

  test('releases worktree leases on completion', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress', cwd: '/worktree/a', gitIsWorktree: true },
        { tmuxSession: 'kookr-s2', lastStatus: 'inProgress', cwd: '/worktree/b', gitIsWorktree: true },
        { tmuxSession: 'kookr-s3', lastStatus: 'inProgress', cwd: '/regular', gitIsWorktree: false },
      ] as any,
    });
    const mockRelease = vi.fn().mockReturnValue(true);
    const deps = makeLifecycleDeps({
      leaseService: { release: mockRelease },
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    // Should release leases for worktree sessions only
    expect(mockRelease).toHaveBeenCalledWith('/worktree/a', 'task-42');
    expect(mockRelease).toHaveBeenCalledWith('/worktree/b', 'task-42');
    expect(mockRelease).toHaveBeenCalledTimes(2);
  });

  test('completeTask works without leaseService (backward compatible)', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress', cwd: '/wt', gitIsWorktree: true }] as any,
    });
    const deps = makeLifecycleDeps(); // no leaseService
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    // Should not throw
    await completeTask('task-42', deps);
    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');
  });

  test('task close still routes a primary-checkout session through guarded cleanup', async () => {
    const task = lifecycleTask({
      id: 'task-primary',
      status: 'inProgress',
      sessions: [{
        tmuxSession: 'kookr-primary',
        lastStatus: 'inProgress',
        cwd: '/repo',
        gitIsWorktree: true,
        gitBranch: 'main',
      }] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-primary', deps);
    await vi.waitFor(() => {
      expect(mockCleanupTaskWorktrees).toHaveBeenCalledWith(
        deps.taskStore,
        'task-primary',
        deps.interactionLog,
      );
    });
  });

  test('notifies task outcome as completed', async () => {
    const task = lifecycleTask({ id: 'task-42' });
    const onTaskOutcome = vi.fn();
    const deps = makeLifecycleDeps({ onTaskOutcome });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-42', deps);

    expect(onTaskOutcome).toHaveBeenCalledWith('task-42', { kind: 'completed' });
  });

  test('swallows task outcome callback errors on completion', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = lifecycleTask({ id: 'task-42' });
    const deps = makeLifecycleDeps({
      onTaskOutcome: vi.fn(() => { throw new Error('telegram down'); }),
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await expect(completeTask('task-42', deps)).resolves.toBeUndefined();
    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-42');

    warn.mockRestore();
  });
});

describe('schedule terminal reporting from complete/cancel (issue #4356)', () => {
  beforeEach(() => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  function liveTask(): Task {
    return lifecycleTask({
      id: 'task-4356',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
  }

  test('completeTask reports completed to the schedule hook once', async () => {
    const recordScheduleTaskTerminal = vi.fn();
    const deps = makeLifecycleDeps({ recordScheduleTaskTerminal });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(liveTask());

    await completeTask('task-4356', deps);

    expect(recordScheduleTaskTerminal.mock.calls).toEqual([['task-4356', 'completed', undefined]]);
  });

  test('cancelTask reports cancelled with no failure reason to the schedule hook once', async () => {
    const recordScheduleTaskTerminal = vi.fn();
    const deps = makeLifecycleDeps({ recordScheduleTaskTerminal });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(liveTask());

    await cancelTask('task-4356', deps);

    expect(recordScheduleTaskTerminal.mock.calls).toEqual([['task-4356', 'cancelled', undefined]]);
  });

  test('a failing schedule hook never fails the transition or skips worktree cleanup', async () => {
    const recordScheduleTaskTerminal = vi.fn().mockRejectedValue(new Error('schedules.json unwritable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const run of [completeTask, cancelTask]) {
        mockCleanupTaskWorktrees.mockClear();
        const deps = makeLifecycleDeps({ recordScheduleTaskTerminal });
        (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(liveTask());

        await expect(run('task-4356', deps)).resolves.toBeUndefined();
        expect(mockCleanupTaskWorktrees).toHaveBeenCalled();
      }
      expect(recordScheduleTaskTerminal).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('cancelTask', () => {
  beforeEach(() => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('throws Error when task not found', async () => {
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

    await expect(cancelTask('nonexistent-id', deps)).rejects.toThrow('Task not found: nonexistent-id');
  });

  test('stops active sessions and marks task cancelled', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-42', deps);

    expect(deps.adapter.stop).toHaveBeenCalledWith('kookr-s1');
    expect(deps.taskStore.updateSession).toHaveBeenCalledWith('task-42', 'kookr-s1', { lastStatus: 'aborted' });
    // Operator-driven cancel records a `user` initiator on the terminal receipt (issue #2847).
    expect(deps.taskStore.cancelTask).toHaveBeenCalledWith('task-42', { source: 'user', reason: 'manual' });
  });

  test('skips cleanup for sessions already in terminal state', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-done', lastStatus: 'completed' },
        { tmuxSession: 'kookr-active', lastStatus: 'inProgress' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-42', deps);

    // Only the active session should be stopped
    expect(deps.adapter.stop).toHaveBeenCalledTimes(1);
    expect(deps.adapter.stop).toHaveBeenCalledWith('kookr-active');
    expect(deps.adapter.stop).not.toHaveBeenCalledWith('kookr-done');
  });

  test('logs task_cancelled to interaction log', async () => {
    const task = lifecycleTask({ id: 'task-42', sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-42', deps);

    expect(deps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_cancelled',
        taskId: 'task-42',
        agentId: 'kookr-s1',
        reason: 'user_cancelled',
      }),
    );
  });

  test('releases worktree leases on cancellation', async () => {
    const task = lifecycleTask({
      id: 'task-42',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress', cwd: '/worktree/a', gitIsWorktree: true },
        { tmuxSession: 'kookr-s2', lastStatus: 'inProgress', cwd: '/regular', gitIsWorktree: false },
      ] as any,
    });
    const mockRelease = vi.fn().mockReturnValue(true);
    const deps = makeLifecycleDeps({
      leaseService: { release: mockRelease },
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-42', deps);

    expect(mockRelease).toHaveBeenCalledWith('/worktree/a', 'task-42');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  test('notifies task outcome as cancelled', async () => {
    const task = lifecycleTask({ id: 'task-42' });
    const onTaskOutcome = vi.fn();
    const deps = makeLifecycleDeps({ onTaskOutcome });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-42', deps);

    expect(onTaskOutcome).toHaveBeenCalledWith('task-42', { kind: 'cancelled' });
  });
});

describe('terminateTask', () => {
  beforeEach(() => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('throws Error when task not found', async () => {
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

    await expect(terminateTask('nonexistent-id', deps)).rejects.toThrow('Task not found: nonexistent-id');
  });

  test('stops active sessions and marks task terminated', async () => {
    const task = lifecycleTask({
      id: 'task-99',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-dead', lastStatus: 'idle' },
      ] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-99', deps);

    expect(deps.adapter.stop).toHaveBeenCalledWith('kookr-dead');
    expect(deps.monitor.unregisterAgent).toHaveBeenCalledWith('kookr-dead');
    expect(deps.taskStore.updateSession).toHaveBeenCalledWith('task-99', 'kookr-dead', { lastStatus: 'completed' });
    expect(deps.taskStore.terminateTask).toHaveBeenCalledWith('task-99', undefined);
  });

  test('logs task_terminated with sessions_died reason', async () => {
    const task = lifecycleTask({
      id: 'task-99',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-99', deps);

    expect(deps.interactionLog!.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task_terminated',
        taskId: 'task-99',
        agentId: 'kookr-s1',
        reason: 'sessions_died',
      }),
    );
  });

  test('releases worktree leases on termination', async () => {
    const task = lifecycleTask({
      id: 'task-99',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress', cwd: '/worktree/a', gitIsWorktree: true },
      ] as any,
    });
    const mockRelease = vi.fn().mockReturnValue(true);
    const deps = makeLifecycleDeps({ leaseService: { release: mockRelease } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-99', deps);

    expect(mockRelease).toHaveBeenCalledWith('/worktree/a', 'task-99');
  });

  test('notifies task outcome as failed', async () => {
    const task = lifecycleTask({
      id: 'task-99',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const onTaskOutcome = vi.fn();
    const deps = makeLifecycleDeps({ onTaskOutcome });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-99', deps);

    expect(onTaskOutcome).toHaveBeenCalledWith('task-99', { kind: 'failed' });
  });

  test('unregisters all token-tracker transcripts for the task (issue #1620 change d)', async () => {
    const task = lifecycleTask({
      id: 'task-99',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({ tokenTracker: { unregister: vi.fn(), unregisterTask } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-99', deps);

    expect(unregisterTask).toHaveBeenCalledWith('task-99');
  });
});

describe('terminal transitions unregister token transcripts (issue #1620 change d)', () => {
  test('cancelTask drops every transcript for the task (incl. subagent sidechains)', async () => {
    const task = lifecycleTask({
      id: 'task-77',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({ tokenTracker: { unregister: vi.fn(), unregisterTask } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-77', deps);

    expect(unregisterTask).toHaveBeenCalledWith('task-77');
  });

  test('completeTask drops every transcript for the task', async () => {
    const task = lifecycleTask({
      id: 'task-88',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({ tokenTracker: { unregister: vi.fn(), unregisterTask } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-88', deps);

    expect(unregisterTask).toHaveBeenCalledWith('task-88');
  });
});

describe('final transcript scan and atomic teardown (issue #4527)', () => {
  const agyStep = (stepIndex: number, inputTokens: number, outputTokens: number, cacheReadTokens = 0) =>
    `${JSON.stringify({
      step_index: stepIndex,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-xhigh',
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
    })}\n`;

  function setupAgyTaskWithTranscripts(dir: string) {
    const parentPath = join(dir, 'parent.jsonl');
    const childPath = join(dir, 'child.jsonl');
    writeFileSync(parentPath, agyStep(1, 1_000, 100));
    writeFileSync(childPath, agyStep(1, 500, 50));

    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'agy task', cwd: dir, agentType: 'agy-cli' });
    taskStore.startTask(task.id);
    taskStore.addSession(task.id, aSession({
      tmuxSession: 'kookr-agy-1',
      agentType: 'agy-cli',
      cwd: dir,
      transcriptPath: parentPath,
      lastStatus: 'running',
    }));

    const tokenTracker = new TokenTracker();
    tokenTracker.register(parentPath, task.id, { format: 'agy' });
    tokenTracker.register(childPath, task.id, { format: 'agy' });
    return { taskStore, taskId: task.id, tokenTracker, parentPath, childPath };
  }

  test.each([
    ['cancelTask', cancelTask],
    ['terminateTask', terminateTask],
  ])('%s keeps parent transcript registered during adapter.stop(), flushes final parent+child usage, and unregisters atomically', async (_name, transition) => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-4527-'));
    try {
      const { taskStore, taskId, tokenTracker, parentPath } = setupAgyTaskWithTranscripts(dir);
      // Simulate the last periodic scan before more parent tokens land mid-turn.
      await tokenTracker.scanAll();
      taskStore.updateTokenUsage(taskId, tokenTracker.getUsage(taskId)!);

      appendFileSync(parentPath, agyStep(2, 2_000, 300, 400));

      let usageDuringStop: ReturnType<TokenTracker['getUsage']>;
      const unregisterSpy = vi.spyOn(tokenTracker, 'unregister');
      const unregisterTaskSpy = vi.spyOn(tokenTracker, 'unregisterTask');
      const deps = makeLifecycleDeps({
        taskStore,
        tokenTracker,
        adapter: {
          stop: vi.fn(async () => {
            // If the 5s tokenScanInterval fires mid-stop, parent + child must both
            // still be registered so TaskStore.tokenUsage is never overwritten with
            // child-only totals.
            await tokenTracker.scanAll();
            usageDuringStop = tokenTracker.getUsage(taskId);
            // Extra tokens flushed right before exit must also be captured.
            appendFileSync(parentPath, agyStep(3, 500, 75));
          }),
        },
      });

      await transition(taskId, deps);

      expect(usageDuringStop).toMatchObject({
        inputTokens: 3_500,
        outputTokens: 450,
        cacheReadTokens: 400,
      });
      expect(unregisterSpy).not.toHaveBeenCalled();
      expect(unregisterTaskSpy).toHaveBeenCalledTimes(1);
      expect(unregisterTaskSpy).toHaveBeenCalledWith(taskId);
      expect(tokenTracker.getUsage(taskId)).toBeUndefined();
      expect(taskStore.getTask(taskId)?.tokenUsage).toMatchObject({
        inputTokens: 4_000,
        outputTokens: 525,
        cacheReadTokens: 400,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('completeTask flushes final transcript usage before unregistering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-4527-complete-'));
    try {
      const { taskStore, taskId, tokenTracker, parentPath } = setupAgyTaskWithTranscripts(dir);
      await tokenTracker.scanAll();
      appendFileSync(parentPath, agyStep(2, 700, 80));

      const deps = makeLifecycleDeps({ taskStore, tokenTracker });
      await completeTask(taskId, deps);

      expect(tokenTracker.getUsage(taskId)).toBeUndefined();
      expect(taskStore.getTask(taskId)?.tokenUsage).toMatchObject({
        inputTokens: 2_200,
        outputTokens: 230,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not overwrite persisted tokenUsage with all-zero usage when scanTask reports unchanged', async () => {
    const persisted = {
      inputTokens: 900,
      outputTokens: 120,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.42,
    };
    const task = lifecycleTask({
      id: 'task-zero-guard',
      status: 'inProgress',
      tokenUsage: persisted,
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const updateTokenUsage = vi.fn();
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask,
        scanTask: vi.fn().mockResolvedValue(false),
        getUsage: vi.fn().mockReturnValue({
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        }),
      },
    });
    (deps.taskStore as any).updateTokenUsage = updateTokenUsage;
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-zero-guard', deps);

    expect(updateTokenUsage).not.toHaveBeenCalled();
    expect(unregisterTask).toHaveBeenCalledWith('task-zero-guard');
  });

  test('persists non-zero usage even when scanTask returns false (already parsed by scanAll)', async () => {
    const latest = {
      inputTokens: 1_500,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.75,
    };
    const task = lifecycleTask({
      id: 'task-already-parsed',
      status: 'inProgress',
      tokenUsage: {
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.5,
      },
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const updateTokenUsage = vi.fn();
    const deps = makeLifecycleDeps({
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask: vi.fn(),
        scanTask: vi.fn().mockResolvedValue(false),
        getUsage: vi.fn().mockReturnValue(latest),
      },
    });
    (deps.taskStore as any).updateTokenUsage = updateTokenUsage;
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await terminateTask('task-already-parsed', deps);

    expect(updateTokenUsage).toHaveBeenCalledWith('task-already-parsed', latest);
  });

  test('still unregisters task transcripts when final scanTask rejects', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = lifecycleTask({
      id: 'task-scan-fail',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask,
        scanTask: vi.fn().mockRejectedValue(new Error('disk error')),
        getUsage: vi.fn(),
      },
    });
    (deps.taskStore as any).updateTokenUsage = vi.fn();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-scan-fail', deps);

    expect(unregisterTask).toHaveBeenCalledWith('task-scan-fail');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('final token scan failed for task task-scan-fail'),
      'disk error',
    );
    warnSpy.mockRestore();
  });

  test('falls back to unregistering all session transcripts after adapter.stop() when unregisterTask is absent', async () => {
    const events: string[] = [];
    const task = lifecycleTask({
      id: 'task-no-unregister-task',
      status: 'inProgress',
      sessions: [
        { tmuxSession: 'kookr-s1', lastStatus: 'inProgress', transcriptPath: '/t/s1.jsonl' },
        { tmuxSession: 'kookr-s2', lastStatus: 'inProgress', transcriptPath: '/t/s2.jsonl' },
      ] as any,
    });
    const deps = makeLifecycleDeps({
      adapter: {
        stop: vi.fn(async (name: string) => {
          events.push(`stop:${name}`);
        }),
      },
      tokenTracker: {
        unregister: vi.fn((path: string) => {
          events.push(`unregister:${path}`);
        }),
        scanTask: vi.fn(async () => {
          events.push('scanTask');
          return false;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });
    (deps.taskStore as any).updateTokenUsage = vi.fn();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cancelTask('task-no-unregister-task', deps);

    expect(events).toEqual([
      'stop:kookr-s1',
      'stop:kookr-s2',
      'scanTask',
      'unregister:/t/s1.jsonl',
      'unregister:/t/s2.jsonl',
    ]);
  });

  test('completeTask throws InvalidTransitionError when a concurrent cancel wins while awaiting scanTask', async () => {
    const inProgress = lifecycleTask({
      id: 'task-race-cancel',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress' }] as any,
    });
    const cancelled = { ...inProgress, status: 'cancelled' as const };
    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask,
        scanTask: vi.fn(async () => {
          (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(cancelled);
          return false;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });
    (deps.taskStore as any).updateTokenUsage = vi.fn();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(inProgress);

    await expect(completeTask('task-race-cancel', deps)).rejects.toThrow(InvalidTransitionError);
    expect(deps.taskStore.completeTask).not.toHaveBeenCalled();
    expect(unregisterTask).not.toHaveBeenCalled();
  });

  test('completeTask proceeds on the re-read task when a concurrent terminate wins while awaiting scanTask', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'race terminate', cwd: '/repo', agentType: 'agy-cli' });
    taskStore.startTask(task.id);
    taskStore.addSession(task.id, aSession({
      tmuxSession: 'kookr-race-term',
      agentType: 'agy-cli',
      cwd: '/repo',
      lastStatus: 'completed',
    }));

    const unregisterTask = vi.fn();
    const deps = makeLifecycleDeps({
      taskStore,
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask,
        scanTask: vi.fn(async () => {
          taskStore.terminateTask(task.id);
          return false;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });

    await completeTask(task.id, deps);

    expect(taskStore.getTask(task.id)?.status).toBe('completed');
    expect(unregisterTask).toHaveBeenCalledWith(task.id);
  });

  test('TaskLifecycleCommands.completeTask reports already_terminal when a concurrent cancel wins during scanTask', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'race cmd cancel', cwd: '/repo', agentType: 'agy-cli' });
    taskStore.startTask(task.id);
    taskStore.addSession(task.id, aSession({
      tmuxSession: 'kookr-race-cmd',
      agentType: 'agy-cli',
      cwd: '/repo',
      lastStatus: 'running',
    }));
    taskStore.setPendingSignal(task.id, { kind: 'completion_ready', raisedAt: '2026-01-02T00:00:00.000Z' });

    const clearPendingSignalSpy = vi.spyOn(taskStore, 'clearPendingSignal');
    const broadcastToAll = vi.fn();
    const deps = makeLifecycleDeps({
      taskStore,
      tokenTracker: {
        unregister: vi.fn(),
        unregisterTask: vi.fn(),
        scanTask: vi.fn(async () => {
          taskStore.cancelTask(task.id);
          return false;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });
    const commands = new TaskLifecycleCommands({
      taskStore,
      monitor: { getAgentEvents: () => [] },
      queue: { purgeTask: vi.fn() },
      adapter: deps.adapter,
      hookWatcher: deps.hookWatcher,
      watchdog: deps.watchdog,
      serverCwd: '/repo',
      broadcastToAll,
      getLifecycleDeps: () => deps,
    } as never);

    const result = await commands.completeTask(task.id);

    expect(result).toMatchObject({ outcome: 'already_terminal' });
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
    expect(clearPendingSignalSpy).not.toHaveBeenCalled();
    expect(broadcastToAll).not.toHaveBeenCalled();
  });

  test('direct cleanupSessionResources waits for adapter.stop() and flushes before unregistering', async () => {
    const events: string[] = [];
    const task = lifecycleTask({
      id: 'task-direct-cleanup',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-s1', lastStatus: 'inProgress', transcriptPath: '/t/direct.jsonl' }] as any,
    });
    const deps = makeLifecycleDeps({
      adapter: {
        stop: vi.fn(async () => {
          events.push('stop');
        }),
      },
      tokenTracker: {
        unregister: vi.fn(() => {
          events.push('unregister');
        }),
        scanTask: vi.fn(async () => {
          events.push('scanTask');
          return false;
        }),
        getUsage: vi.fn(() => undefined),
      },
    });
    (deps.taskStore as any).updateTokenUsage = vi.fn();
    (deps.taskStore.findTaskBySession as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await cleanupSessionResources('kookr-s1', deps);

    expect(events).toEqual(['stop', 'scanTask', 'unregister']);
  });
});

// ---------------------------------------------------------------------------
// promotePendingTasks
// ---------------------------------------------------------------------------

function makePromotionDeps(overrides: Partial<PromotionDeps> = {}): PromotionDeps {
  const adapter = {
    launch: vi.fn().mockResolvedValue('kookr-new-session'),
    agentType: 'claude-code',
  } as any;
  return {
    taskStore: {
      getActiveCount: vi.fn().mockReturnValue(0),
      getNextPending: vi.fn().mockReturnValue(undefined),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
      setLaunchPermissionPosture: vi.fn(),
    } as any,
    adapterRegistry: createAdapterRegistry(adapter),
    lifecycleDeps: makeDeps(),
    broadcastToAll: vi.fn(),
    serverCwd: '/workspace/project',
    ...overrides,
  };
}

function createMockAdapter(taskStore: TaskStore): AgentAdapter {
  let counter = 0;
  return {
    agentType: 'claude-code',
    launch: vi.fn(async (taskId: string, _prompt: string, cwd: string, _resume, options) => {
      const tmuxName = options?.tmuxName ?? `kookr-test-${++counter}`;
      options?.onSessionCreated?.(tmuxName);
      taskStore.addSession(taskId, {
        tmuxSession: tmuxName,
        agentType: 'claude-code',
        cwd,
        createdAt: new Date(),
      });
      return tmuxName;
    }),
    sendInput: vi.fn(),
    sendKeystroke: vi.fn(),
    stop: vi.fn(),
    captureDisplay: vi.fn(),
    onEvent: vi.fn(),
    onRefreshNeeded: vi.fn(),
    injectHookEvent: vi.fn(),
    getEffectiveHookSettings: vi.fn(() => undefined),
  };
}

function createAdapterRegistry(adapter: AgentAdapter): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(adapter as any);
  return registry;
}

describe('promotePendingTasks', () => {
  beforeEach(() => {
    mockGetProjectId.mockReset();
  });

  test('launches pending task and returns promoted count', async () => {
    const pendingTask = lifecycleTask({ id: 'pending-1', status: 'pending' });
    const mockTaskStore = {
      getActiveCount: vi.fn()
        .mockReturnValueOnce(0)   // first check: below limit
        .mockReturnValueOnce(1),  // after launch: at limit (or no more pending)
      getNextPending: vi.fn()
        .mockReturnValueOnce(pendingTask)
        .mockReturnValueOnce(undefined),
      // Second iteration has one free slot left (MAX=2, active=1), so the
      // posture-guard pick reads the pending list directly (issue #1526 C3).
      listTasks: vi.fn().mockReturnValue([]),
      hasFreshLaunchReservation: vi.fn().mockReturnValue(false),
      getTask: vi.fn().mockReturnValue(pendingTask),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
      setLaunchPermissionPosture: vi.fn(),
    };
    const lifecycleDeps = makeDeps();
    const deps = makePromotionDeps({
      taskStore: mockTaskStore as any,
      lifecycleDeps,
    });

    const result = await promotePendingTasks(deps);

    expect(result).toBe(1);
    expect(deps.adapterRegistry.get('claude-code').launch).toHaveBeenCalledWith(
      'pending-1',
      'Fix the bug in auth',
      '/workspace/project',
      undefined,
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
    expect(mockTaskStore.setLaunchPermissionPosture).toHaveBeenCalledWith('pending-1', undefined);
    expect(deps.broadcastToAll).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'snapshot' }),
    );
  });

  test('passes stored advisory launch note when promoting a pending task', async () => {
    const pendingTask = lifecycleTask({
      id: 'pending-1',
      status: 'pending',
      launchNote: '[Kookr launch warning] KB unavailable.',
    });
    const mockTaskStore = {
      getActiveCount: vi.fn()
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(1),
      getNextPending: vi.fn()
        .mockReturnValueOnce(pendingTask)
        .mockReturnValueOnce(undefined),
      // See note above — last-free-slot iteration uses the posture-guard pick.
      listTasks: vi.fn().mockReturnValue([]),
      hasFreshLaunchReservation: vi.fn().mockReturnValue(false),
      getTask: vi.fn().mockReturnValue(pendingTask),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
      setLaunchPermissionPosture: vi.fn(),
    };
    const lifecycleDeps = makeDeps();
    const deps = makePromotionDeps({
      taskStore: mockTaskStore as any,
      lifecycleDeps,
    });

    const result = await promotePendingTasks(deps);

    expect(result).toBe(1);
    expect(deps.adapterRegistry.get('claude-code').launch).toHaveBeenCalledWith(
      'pending-1',
      '[Kookr launch warning] KB unavailable.\n\nFix the bug in auth',
      '/workspace/project',
      undefined,
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
  });

  test('resumes the prior conversation when the reopened task flagged resume', async () => {
    // A reopened task carries a prior session with a persisted provider
    // conversation id; task-lifecycle-commands.reopenTask set the resume flag,
    // which the launch path consumes via takeResumeOnNextLaunch.
    const pendingTask = lifecycleTask({
      id: 'pending-1',
      status: 'pending',
      sessions: [
        aSession({
          tmuxSession: 'kookr-prior',
          cwd: '/workspace/project',
          createdAt: new Date(),
          claudeSessionId: 'sess-resumable',
          lastStatus: 'aborted',
        }),
      ],
    });
    const mockTaskStore = {
      getActiveCount: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1),
      getNextPending: vi.fn().mockReturnValueOnce(pendingTask).mockReturnValueOnce(undefined),
      listTasks: vi.fn().mockReturnValue([]),
      hasFreshLaunchReservation: vi.fn().mockReturnValue(false),
      getTask: vi.fn().mockReturnValue(pendingTask),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(true),
      takeReopenNoteOnNextResume: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
      setLaunchPermissionPosture: vi.fn(),
    };
    const deps = makePromotionDeps({
      taskStore: mockTaskStore as any,
      lifecycleDeps: makeDeps(),
    });

    const result = await promotePendingTasks(deps);

    expect(result).toBe(1);
    expect(mockTaskStore.takeResumeOnNextLaunch).toHaveBeenCalledWith('pending-1');
    expect(deps.adapterRegistry.get('claude-code').launch).toHaveBeenCalledWith(
      'pending-1',
      'Fix the bug in auth',
      '/workspace/project',
      { sessionId: 'sess-resumable', continuationMessage: expect.stringContaining('[Kookr] This conversation was resumed in a new process') },
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
  });

  describe('reopen note (issue #4227)', () => {
    const NOTE = 'Do not merge; stop at an open PR.';
    function storeFor(pendingTask: ReturnType<typeof lifecycleTask>, resume: boolean, noteOnResume = resume) {
      return {
        getActiveCount: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1),
        getNextPending: vi.fn().mockReturnValueOnce(pendingTask).mockReturnValueOnce(undefined),
        listTasks: vi.fn().mockReturnValue([]),
        hasFreshLaunchReservation: vi.fn().mockReturnValue(false),
        getTask: vi.fn().mockReturnValue(pendingTask),
        cancelTask: vi.fn(),
        beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
        takeResumeOnNextLaunch: vi.fn().mockReturnValue(resume),
        takeReopenNoteOnNextResume: vi.fn().mockReturnValue(noteOnResume),
        ownsLaunchReservation: vi.fn().mockReturnValue(true),
        beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
        endStartingLaunch: vi.fn(),
        endLaunch: vi.fn(),
        listRelations: vi.fn().mockReturnValue([]),
        setLaunchPermissionPosture: vi.fn(),
      };
    }

    test('a fresh relaunch puts the note before the launch note and the original prompt', async () => {
      const pendingTask = lifecycleTask({
        id: 'pending-1',
        status: 'pending',
        launchNote: '[Kookr launch warning] KB unavailable.',
        reopenNote: NOTE,
      });
      const deps = makePromotionDeps({ taskStore: storeFor(pendingTask, false) as any, lifecycleDeps: makeDeps() });

      expect(await promotePendingTasks(deps)).toBe(1);
      expect(deps.adapterRegistry.get('claude-code').launch).toHaveBeenCalledWith(
        'pending-1',
        `${NOTE}\n\n[Kookr launch warning] KB unavailable.\n\nFix the bug in auth`,
        '/workspace/project',
        undefined,
        expect.objectContaining({ onSessionCreated: expect.any(Function) }),
      );
    });

    test('a parked task still carries the note, though its parked launch note is dropped', async () => {
      // Promotion clears and skips launchNote for a parked admission; the
      // operator's correction must survive that.
      const pendingTask = lifecycleTask({
        id: 'pending-1',
        status: 'pending',
        launchNote: '[Kookr launch parked] Required launch dependency is degraded.',
        reopenNote: NOTE,
        launchAdmission: { status: 'parked', reason: 'dependency_degraded' } as never,
      });
      const deps = makePromotionDeps({ taskStore: storeFor(pendingTask, false) as any, lifecycleDeps: makeDeps() });

      expect(await promotePendingTasks(deps)).toBe(1);
      const prompt = (deps.adapterRegistry.get('claude-code').launch as ReturnType<typeof vi.fn>).mock.calls[0]![1];
      expect(prompt).toBe(`${NOTE}\n\nFix the bug in auth`);
    });

    test('a resumed conversation gets the note at the start of its first message', async () => {
      const pendingTask = lifecycleTask({
        id: 'pending-1',
        status: 'pending',
        reopenNote: NOTE,
        sessions: [
          aSession({
            tmuxSession: 'kookr-prior',
            cwd: '/workspace/project',
            createdAt: new Date(),
            claudeSessionId: 'sess-resumable',
            lastStatus: 'aborted',
          }),
        ],
      });
      const deps = makePromotionDeps({ taskStore: storeFor(pendingTask, true) as any, lifecycleDeps: makeDeps() });

      expect(await promotePendingTasks(deps)).toBe(1);
      const call = (deps.adapterRegistry.get('claude-code').launch as ReturnType<typeof vi.fn>).mock.calls[0]!;
      const resume = call[3] as { sessionId: string; continuationMessage: string };
      expect(resume.sessionId).toBe('sess-resumable');
      expect(resume.continuationMessage.startsWith(`${NOTE}\n\n[Kookr] This conversation was resumed in a new process`)).toBe(true);
      // The usual continuation text (where the work lives) is kept after it.
      expect(resume.continuationMessage).toContain('Before this you were working in /workspace/project.');
      // An adapter that cannot resume after all falls back to this prompt.
      expect(call[1]).toBe(`${NOTE}\n\nFix the bug in auth`);
    });

    test('a later resume that did not come with the note does not repeat it', async () => {
      // e.g. an account switch, or a reopen without --note: the conversation
      // already received the note on the reopen that set it.
      const pendingTask = lifecycleTask({
        id: 'pending-1',
        status: 'pending',
        reopenNote: NOTE,
        sessions: [
          aSession({
            tmuxSession: 'kookr-prior',
            cwd: '/workspace/project',
            createdAt: new Date(),
            claudeSessionId: 'sess-resumable',
            lastStatus: 'aborted',
          }),
        ],
      });
      const store = storeFor(pendingTask, true, false);
      const deps = makePromotionDeps({ taskStore: store as any, lifecycleDeps: makeDeps() });

      expect(await promotePendingTasks(deps)).toBe(1);
      expect(store.takeReopenNoteOnNextResume).toHaveBeenCalledWith('pending-1');
      const call = (deps.adapterRegistry.get('claude-code').launch as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect((call[3] as { continuationMessage: string }).continuationMessage.startsWith('[Kookr] This conversation was resumed')).toBe(true);
    });

    test('without a note the resumed first message is unchanged', async () => {
      const pendingTask = lifecycleTask({
        id: 'pending-1',
        status: 'pending',
        sessions: [
          aSession({
            tmuxSession: 'kookr-prior',
            cwd: '/workspace/project',
            createdAt: new Date(),
            claudeSessionId: 'sess-resumable',
            lastStatus: 'aborted',
          }),
        ],
      });
      const deps = makePromotionDeps({ taskStore: storeFor(pendingTask, true) as any, lifecycleDeps: makeDeps() });

      expect(await promotePendingTasks(deps)).toBe(1);
      const call = (deps.adapterRegistry.get('claude-code').launch as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect((call[3] as { continuationMessage: string }).continuationMessage.startsWith('[Kookr] This conversation was resumed')).toBe(true);
      expect(call[1]).toBe('Fix the bug in auth');
    });
  });

  test('returns 0 and does not broadcast when no pending tasks', async () => {
    const deps = makePromotionDeps();

    const result = await promotePendingTasks(deps);

    expect(result).toBe(0);
    expect(deps.adapterRegistry.get('claude-code').launch).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
  });

  test('seen set prevents infinite loop when task stays pending after launch', async () => {
    // Simulate a task that stays pending even after launch attempt
    const stuckTask = lifecycleTask({ id: 'stuck-1', status: 'pending' });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mockTaskStore = {
      getActiveCount: vi.fn().mockReturnValue(0), // always below limit
      getNextPending: vi.fn().mockReturnValue(stuckTask), // always returns same task
      getTask: vi.fn().mockReturnValue(stuckTask),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
      setLaunchPermissionPosture: vi.fn(),
    };
    const lifecycleDeps = makeDeps();
    const deps = makePromotionDeps({
      taskStore: mockTaskStore as any,
      lifecycleDeps,
    });

    const result = await promotePendingTasks(deps);

    // First iteration: launches successfully (promoted = 1)
    // Second iteration: same task seen again -> cancels and breaks
    expect(result).toBe(1);
    expect(deps.adapterRegistry.get('claude-code').launch).toHaveBeenCalledTimes(1);
    expect(mockTaskStore.cancelTask).toHaveBeenCalledWith('stuck-1');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('still pending after launch'),
    );

    consoleErrorSpy.mockRestore();
  });

  test('launch failure cancels the task instead of crashing', async () => {
    const pendingTask = lifecycleTask({ id: 'fail-1', status: 'pending' });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mockTaskStore = {
      getActiveCount: vi.fn()
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0),
      getNextPending: vi.fn()
        .mockReturnValueOnce(pendingTask)
        .mockReturnValueOnce(undefined),
      getTask: vi.fn().mockReturnValue(pendingTask),
      cancelTask: vi.fn(),
      beginLaunchWithToken: vi.fn().mockReturnValue('test-launch-reservation'),
      takeResumeOnNextLaunch: vi.fn().mockReturnValue(false),
      ownsLaunchReservation: vi.fn().mockReturnValue(true),
      beginStartingLaunch: vi.fn(() => ({ startedAtMs: 0 })),
      endStartingLaunch: vi.fn(),
      endLaunch: vi.fn(),
      listRelations: vi.fn().mockReturnValue([]),
    };
    const deps = makePromotionDeps({
      taskStore: mockTaskStore as any,
      adapterRegistry: createAdapterRegistry({
        launch: vi.fn().mockRejectedValue(new Error('terminal backend not available')),
        agentType: 'claude-code',
      } as any),
    });

    // Should NOT throw — error is caught internally
    const result = await promotePendingTasks(deps);

    expect(result).toBe(0);
    expect(mockTaskStore.cancelTask).toHaveBeenCalledWith('fail-1', {
      source: 'provider_admission',
      reason: 'launch_failure',
      detail: 'terminal backend not available',
    });
    // Mutation guard: deleting the promote-loop's finally{endLaunch} must fail here.
    expect(mockTaskStore.endLaunch).toHaveBeenCalledWith('fail-1', 'test-launch-reservation');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to launch pending task fail-1'),
      expect.any(Error),
    );

    consoleErrorSpy.mockRestore();
  });

  test('does not promote when active count is at MAX_ACTIVE_TASKS', async () => {
    const deps = makePromotionDeps({
      taskStore: {
        getActiveCount: vi.fn().mockReturnValue(10), // at limit
        getNextPending: vi.fn(),
        cancelTask: vi.fn(),
      } as any,
    });

    const result = await promotePendingTasks(deps);

    expect(result).toBe(0);
    expect(deps.taskStore.getNextPending).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// promotePendingTasks — integration tests with real TaskStore
// ---------------------------------------------------------------------------

function createPromotionDeps(
  taskStore: TaskStore,
  adapter: AgentAdapter,
  loadoutStore?: AgentLifecycleDeps['loadoutStore'],
  configEpochStore?: AgentLifecycleDeps['configEpochStore'],
): PromotionDeps {
  return {
    taskStore,
    adapterRegistry: createAdapterRegistry(adapter),
    lifecycleDeps: {
      monitor: {
        registerAgent: vi.fn(),
        getSnapshot: vi.fn(() => []),
      } as any,
      watchdog: { registerAgent: vi.fn() } as any,
      hookWatcher: { isWatching: vi.fn(() => false), watch: vi.fn() } as any,
      interactionLog: { append: vi.fn() } as any,
      githubScanner: { isActive: vi.fn(() => false) } as any,
      autoNameTask: vi.fn(),
      flushTasks: vi.fn().mockResolvedValue(undefined),
      ...(loadoutStore ? { loadoutStore } : {}),
      ...(configEpochStore ? { configEpochStore } : {}),
    },
    broadcastToAll: vi.fn(),
    serverCwd: '/tmp',
  };
}

describe('promotePendingTasks (integration)', () => {
  let taskStore: TaskStore;
  let adapter: AgentAdapter;
  let deps: PromotionDeps;

  beforeEach(() => {
    taskStore = new TaskStore();
    adapter = createMockAdapter(taskStore);
    deps = createPromotionDeps(taskStore, adapter);
  });

  test('resolves + records a loadout on a parked task FIRST promotion (flag on) — not replay-only (RFC P2 / correctness fix)', async () => {
    vi.stubEnv('KOOKR_PLUGIN_LOADOUTS', '1');
    try {
      // A parked task never reached the direct-launch resolution; promotion is
      // its FIRST adapter.launch, so it must resolve-or-replay, not replay-only.
      const fakeStore = {
        resolveForLaunch: vi.fn().mockResolvedValue({
          loadout: { enabledOverrides: { 'stripe@mkt': false }, deniedSkills: [] },
          provenance: { winningLevel: 'project', mode: 'bypass' },
          pluginLevels: { 'stripe@mkt': 'project' },
        }),
      } as unknown as AgentLifecycleDeps['loadoutStore'];
      const d = createPromotionDeps(taskStore, adapter, fakeStore);
      const task = taskStore.createTask('needs loadout', '/cwd');
      taskStore.pendTask(task.id);

      const promoted = await promotePendingTasks(d);
      expect(promoted).toBe(1);

      // The resolved loadout reached the adapter (would be undefined if promotion
      // were replay-only, since the parked task recorded nothing).
      const opts = (adapter.launch as any).mock.calls.at(-1)?.[4];
      expect(opts?.resolvedLoadout?.enabledOverrides).toEqual({ 'stripe@mkt': false });
      // And the intent was recorded on the task.
      expect(taskStore.getTask(task.id)!.loadout?.winningLevel).toBe('project');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('stamps the config epoch on a parked task FIRST promotion (real TaskStore, RFC reload-drift)', async () => {
    // A parked task's promotion is its first spawn, so it must be stamped with
    // the epoch it started under — exercising the real TaskStore.setConfigEpochAtStart.
    const configEpochStore = { current: vi.fn().mockResolvedValue(7) } as unknown as AgentLifecycleDeps['configEpochStore'];
    const d = createPromotionDeps(taskStore, adapter, undefined, configEpochStore);
    const task = taskStore.createTask('needs epoch', '/cwd');
    taskStore.pendTask(task.id);

    expect(await promotePendingTasks(d)).toBe(1);
    expect(taskStore.getTask(task.id)!.configEpochAtStart).toBe(7);
  });

  test('a promotion without a config-epoch store leaves the session unstamped', async () => {
    const task = taskStore.createTask('no epoch wiring', '/cwd');
    taskStore.pendTask(task.id);
    await promotePendingTasks(deps); // deps has no configEpochStore
    expect(taskStore.getTask(task.id)!.configEpochAtStart).toBeUndefined();
  });

  test('respects MAX_ACTIVE_TASKS=2 concurrency limit', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    const t2 = taskStore.createTask('Task 2', '/cwd');
    const t3 = taskStore.createTask('Task 3', '/cwd');
    taskStore.pendTask(t1.id);
    taskStore.pendTask(t2.id);
    taskStore.pendTask(t3.id);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(2);
    expect(adapter.launch).toHaveBeenCalledTimes(2);
    expect(taskStore.getTask(t1.id)!.status).toBe('inProgress');
    expect(taskStore.getTask(t2.id)!.status).toBe('inProgress');
    expect(taskStore.getTask(t3.id)!.status).toBe('pending');
    expect(taskStore.getActiveCount()).toBe(2);
    expect(taskStore.getPendingCount()).toBe(1);
  });

  test('promotes remaining task after one completes', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    const t2 = taskStore.createTask('Task 2', '/cwd');
    const t3 = taskStore.createTask('Task 3', '/cwd');
    taskStore.pendTask(t1.id);
    taskStore.pendTask(t2.id);
    taskStore.pendTask(t3.id);

    await promotePendingTasks(deps);
    expect(taskStore.getTask(t3.id)!.status).toBe('pending');

    // Complete one task — frees a slot
    taskStore.completeTask(t1.id);
    expect(taskStore.getActiveCount()).toBe(1);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(t3.id)!.status).toBe('inProgress');
    expect(taskStore.getActiveCount()).toBe(2);
    expect(taskStore.getPendingCount()).toBe(0);
  });

  test('registers the post-launch task snapshot after promotion', async () => {
    const task = taskStore.createTask('Task 1', '/cwd');
    taskStore.pendTask(task.id);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(deps.lifecycleDeps.monitor.registerAgent).toHaveBeenCalledWith('kookr-test-1');
    expect(deps.lifecycleDeps.watchdog.registerAgent).toHaveBeenCalledWith('kookr-test-1');
    expect(deps.lifecycleDeps.hookWatcher.watch).toHaveBeenCalledWith('kookr-test-1', { replayExisting: true });
  });

  test('records permission posture for a pending task at promotion time', async () => {
    const interactionLog = { append: vi.fn().mockResolvedValue(undefined) } as any;
    deps = {
      ...deps,
      bypassAllPermissions: true,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        interactionLog,
      },
    };
    const task = taskStore.createTask('Task 1', '/cwd');
    taskStore.pendTask(task.id);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(task.id)?.metadata?.launchPermissionPosture).toMatchObject({
      bypassAllPermissions: true,
      mode: 'bypass-all',
    });
    expect(interactionLog.append).toHaveBeenCalledWith(expect.objectContaining({
      type: 'task_launch_permission_posture',
      taskId: task.id,
      agentType: 'claude-code',
      bypassAllPermissions: true,
      mode: 'bypass-all',
    }));
  });

  describe('a permission choice made at launch survives the wait in the queue (issue #3676)', () => {
    test('a task launched with prompts forced on does not promote with bypass on a bypass install', async () => {
      const task = taskStore.createTask({ prompt: 'Task 1', cwd: '/cwd', metadata: { launchPermissionOverride: 'prompt' } });
      taskStore.pendTask(task.id);

      expect(await promotePendingTasks({ ...deps, bypassAllPermissions: true })).toBe(1);

      expect((adapter.launch as any).mock.calls[0][4]).toMatchObject({ bypassPermissions: false });
      expect(taskStore.getTask(task.id)?.metadata?.launchPermissionPosture).toBeUndefined();
    });

    test('a task launched with every permission bypassed promotes bypassed on a guarded install, and says so', async () => {
      const task = taskStore.createTask({ prompt: 'Task 1', cwd: '/cwd', metadata: { launchPermissionOverride: 'bypass' } });
      taskStore.pendTask(task.id);

      expect(await promotePendingTasks({ ...deps, bypassAllPermissions: false })).toBe(1);

      expect((adapter.launch as any).mock.calls[0][4]).toMatchObject({ bypassPermissions: true });
      expect(taskStore.getTask(task.id)?.metadata?.launchPermissionPosture).toMatchObject({ bypassAllPermissions: true });
    });

    test('a task launched without a choice is told nothing, so the install default applies', async () => {
      const task = taskStore.createTask('Task 1', '/cwd');
      taskStore.pendTask(task.id);

      await promotePendingTasks({ ...deps, bypassAllPermissions: true });

      expect((adapter.launch as any).mock.calls[0][4]).not.toHaveProperty('bypassPermissions');
    });
  });

  test('clears stale permission posture when a pending task promotes in guarded mode', async () => {
    const task = taskStore.createTask({
      prompt: 'Task 1',
      cwd: '/cwd',
      metadata: {
        launchPermissionPosture: {
          bypassAllPermissions: true,
          mode: 'bypass-all',
          capturedAt: '2026-06-11T08:00:00.000Z',
        },
      },
    });
    taskStore.pendTask(task.id);

    const promoted = await promotePendingTasks({ ...deps, bypassAllPermissions: false });

    expect(promoted).toBe(1);
    expect(taskStore.getTask(task.id)?.metadata?.launchPermissionPosture).toBeUndefined();
  });

  test('cancels task when adapter.launch fails', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    taskStore.pendTask(t1.id);

    (adapter.launch as any).mockRejectedValueOnce(new Error('terminal failed'));

    await promotePendingTasks(deps);

    expect(taskStore.getTask(t1.id)!.status).toBe('cancelled');
  });

  test('a failed resume promotion records the adapter error code on the task receipt, not a manual cancel (#3531)', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    taskStore.pendTask(t1.id);
    (adapter.launch as any).mockRejectedValueOnce(new OpenCodeSessionUnreadableError(t1.id, 'database is locked'));

    await promotePendingTasks(deps);

    const receipt = projectTerminalReceipt(taskStore.getTask(t1.id)!);
    expect(receipt).toMatchObject({ status: 'cancelled', reason: 'launch_failure', source: 'provider_admission' });
    expect(receipt?.detail).toMatch(/^opencode_session_unreadable: /);
    expect(receipt?.detail).toContain('database is locked');
  });

  test('reopen reports the resume relaunch that real promotion failed (#3531, end to end)', async () => {
    const task = taskStore.createTask('Task 1', '/cwd');
    taskStore.terminateTask(task.id);
    (adapter.launch as any).mockRejectedValueOnce(new OpenCodeSessionUnreadableError(task.id, 'database is locked'));
    // reopenTask only needs the store and the promotion hook.
    const commands = new TaskLifecycleCommands({
      taskStore,
      tryPromotePending: async () => { await promotePendingTasks(deps); },
    } as never);

    const result = await commands.reopenTask(task.id);

    expect(result).toMatchObject({ outcome: 'invalid', code: 'reopen_launch_failed' });
    expect(result.outcome === 'invalid' && result.error).toContain('opencode_session_unreadable: ');
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
  });

  test('caps a long launch error in the receipt detail, keeping the leading code', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    taskStore.pendTask(t1.id);
    (adapter.launch as any).mockRejectedValueOnce(new OpenCodeSessionUnreadableError(t1.id, 'x'.repeat(5000)));

    await promotePendingTasks(deps);

    const detail = projectTerminalReceipt(taskStore.getTask(t1.id)!)?.detail ?? '';
    expect(detail.length).toBeLessThanOrEqual(500);
    expect(detail).toMatch(/^opencode_session_unreadable: /);
  });

  test('cancels a healthy dependency launch failure instead of treating it as a probe retry', async () => {
    const task = taskStore.createTask({
      prompt: 'healthy dependency launch fails',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'healthy dependency launch fails',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    vi.mocked(adapter.launch).mockRejectedValueOnce(new Error('ordinary adapter failure'));
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission: new LaunchDependencyAdmission(),
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
    expect(taskStore.getTask(task.id)?.launchAdmission).toBeUndefined();
  });

  test('no-op when no pending tasks', async () => {
    const promoted = await promotePendingTasks(deps);
    expect(promoted).toBe(0);
    expect(adapter.launch).not.toHaveBeenCalled();
  });

  test('no-op when already at capacity', async () => {
    const t1 = taskStore.createTask('Task 1', '/cwd');
    const t2 = taskStore.createTask('Task 2', '/cwd');
    taskStore.startTask(t1.id);
    taskStore.startTask(t2.id);

    const t3 = taskStore.createTask('Task 3', '/cwd');
    taskStore.pendTask(t3.id);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(0);
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(t3.id)!.status).toBe('pending');
  });

  test('parks a pending intent while degraded, then promotes it through a recovery probe', async () => {
    const dependencyPreflightRunner = vi.fn()
      .mockResolvedValueOnce([{
        dependency: 'kb',
        status: 'failed',
        category: 'provider_api',
        summary: 'KB provider is unavailable',
        recommendedAction: 'Restore the KB provider.',
      } satisfies LaunchPreflightFinding])
      .mockResolvedValueOnce([]);
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const flushTasks = vi.fn().mockResolvedValue(undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner,
        flushTasks,
      },
    };

    const task = taskStore.createTask({
      prompt: 'use the knowledge base',
      cwd: '/cwd',
      agentType: 'claude-code',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'use the knowledge base',
        cwd: '/cwd',
        agentType: 'claude-code',
        effort: 'max',
        model: 'claude-fable-5',
        ralphVerdictEnv: true,
        dependencies: ['kb'],
      },
      launchAdmission: {
        status: 'parked',
        reason: 'dependency_degraded',
        dependencies: [{ dependency: 'kb', state: 'degraded' }],
        parkedAt: '2026-01-01T00:00:00.000Z',
      },
      launchHealthSummary: {
        degradedDependencies: ['kb'],
        findings: [{
          dependency: 'kb',
          status: 'failed',
          category: 'provider_api',
          summary: 'KB provider is unavailable',
          recommendedAction: 'Restore the KB provider.',
        }],
      },
    });
    taskStore.pendTask(task.id);

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(taskStore.getTask(task.id)?.status).toBe('pending');
    expect(taskStore.getTask(task.id)?.launchAdmission).toMatchObject({
      status: 'parked',
      reason: 'dependency_degraded',
      parkedAt: '2026-03-31T00:00:00.000Z',
    });
    expect(taskStore.getActiveCount()).toBe(0);
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(flushTasks).toHaveBeenCalledOnce();

    expect(await promotePendingTasks(deps)).toBe(1);
    expect(taskStore.getTask(task.id)?.status).toBe('inProgress');
    expect(taskStore.getTask(task.id)?.launchAdmission).toBeUndefined();
    expect(taskStore.getTask(task.id)?.launchHealthSummary).toBeUndefined();
    // One flush persists the degraded marker, then the successful recovery
    // probe flushes both its pre-launch ownership marker and its post-attach
    // session association.
    expect(flushTasks).toHaveBeenCalledTimes(3);
    expect(adapter.launch).toHaveBeenCalledWith(
      task.id,
      'use the knowledge base',
      '/cwd',
      undefined,
      expect.objectContaining({
        effort: 'max',
        model: 'claude-fable-5',
        extraEnv: {
          RALPH_VERDICT_FILE: expect.stringMatching(/\/\.ralph-verdict-/),
          RALPH_ITERATION: '0',
        },
      }),
    );
    expect(launchDependencyAdmission.snapshot()).toEqual([
      expect.objectContaining({ dependency: 'kb', state: 'healthy' }),
    ]);
  });

  test('fails closed before promotion when the probe marker cannot be persisted', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'persist before promotion',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'persist before promotion',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks: vi.fn().mockRejectedValue(new Error('promotion marker write failed')),
      },
    };

    await expect(promotePendingTasks(deps)).rejects.toThrow('promotion marker write failed');

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: undefined,
    });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'half_open' });
    expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(false);
  });

  test('rolls back an unpersisted dependency denial when promotion persistence fails', async () => {
    const task = taskStore.createTask({
      prompt: 'do not expose an unpersisted denial',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'do not expose an unpersisted denial',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission: new LaunchDependencyAdmission(),
        dependencyPreflightRunner: vi.fn().mockResolvedValue([{
          dependency: 'kb',
          category: 'provider_api',
          summary: 'provider unavailable',
        }]),
        flushTasks: vi.fn().mockRejectedValue(new Error('denial write failed')),
      },
    };

    await expect(promotePendingTasks(deps)).rejects.toThrow('denial write failed');

    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: undefined,
    });
    expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(false);
  });

  test('keeps a live promoted probe when its post-attach persistence retry fails', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'live promotion survives post-attach flush failure',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'live promotion survives post-attach flush failure',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    const flushTasks = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('post-attach write failed'));
    vi.mocked(adapter.launch).mockImplementationOnce(async (taskId, _prompt, cwd, _resume, options) => {
      const sessionId = options?.tmuxName;
      expect(sessionId).toMatch(/^kookr-/);
      options?.onSessionCreated?.(sessionId!);
      taskStore.addSession(taskId, {
        tmuxSession: sessionId!,
        agentType: 'claude-code',
        cwd,
        createdAt: new Date(),
      });
      return sessionId!;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    try {
      expect(await promotePendingTasks(deps)).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }

    expect(flushTasks).toHaveBeenCalledTimes(2);
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'inProgress',
      launchAdmission: undefined,
    });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'healthy' });
  });

  test('retains a terminal promoted-probe fence when completion wins during persistence', async () => {
    const admission = new LaunchDependencyAdmission();
    admission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'completion races promoted probe persistence',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'completion races promoted probe persistence',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let releasePostAttach!: () => void;
    let markPostAttachStarted!: () => void;
    const postAttachStarted = new Promise<void>((resolve) => { markPostAttachStarted = resolve; });
    const flushTasks = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        markPostAttachStarted();
        await new Promise<void>((resolve) => { releasePostAttach = resolve; });
      });
    vi.mocked(adapter.launch).mockImplementationOnce(async (taskId, _prompt, cwd, _resume, options) => {
      const sessionId = options?.tmuxName!;
      options?.onSessionCreated?.(sessionId);
      taskStore.addSession(taskId, {
        tmuxSession: sessionId,
        agentType: 'claude-code',
        cwd,
        createdAt: new Date(),
      });
      return sessionId;
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission: admission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    const promotion = promotePendingTasks(deps);
    await postAttachStarted;
    taskStore.completeTask(task.id);
    releasePostAttach();
    await promotion;

    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'completed',
      launchAdmission: { status: 'probing' },
    });
    expect(admission.evaluate(['kb'])).toMatchObject({
      admit: false,
      reason: 'half_open_probe_busy',
    });
  });

  test('does not promote a task cancelled while its probe marker is being persisted', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'cancel during promotion persistence',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel during promotion persistence',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let releaseFlush!: () => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => { markFlushStarted = resolve; });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks: vi.fn(async () => {
          markFlushStarted();
          await new Promise<void>((resolve) => { releaseFlush = resolve; });
        }),
      },
    };

    const promotion = promotePendingTasks(deps);
    await flushStarted;
    taskStore.cancelTask(task.id);
    releaseFlush();

    expect(await promotion).toBe(0);
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({ status: 'cancelled', launchAdmission: undefined });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'half_open' });
  });

  test('clears a cancelled promotion fence when its pending marker flush rejects', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'cancel before rejected promotion persistence',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel before rejected promotion persistence',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let rejectFlush!: (err: Error) => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => { markFlushStarted = resolve; });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks: vi.fn(async () => {
          markFlushStarted();
          await new Promise<void>((_resolve, reject) => { rejectFlush = reject; });
        }),
      },
    };

    const promotion = promotePendingTasks(deps);
    await flushStarted;
    taskStore.cancelTask(task.id);
    rejectFlush(new Error('promotion marker write failed after cancellation'));

    await expect(promotion).rejects.toThrow('promotion marker write failed after cancellation');
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'cancelled',
      launchAdmission: undefined,
      launchHealthSummary: undefined,
      sessions: [],
    });
    expect(() => taskStore.deleteTask(task.id)).not.toThrow();
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'half_open' });
  });

  test('re-parks a promotion when confirmed degradation invalidates its probe token', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'invalidate promotion probe',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'invalidate promotion probe',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let releaseFlush!: () => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => { markFlushStarted = resolve; });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks: vi.fn()
          .mockImplementationOnce(async () => {
            markFlushStarted();
            await new Promise<void>((resolve) => { releaseFlush = resolve; });
          })
          .mockResolvedValue(undefined),
      },
    };

    const promotion = promotePendingTasks(deps);
    await flushStarted;
    launchDependencyAdmission.observe(['kb'], [{
      dependency: 'kb',
      category: 'provider_api',
      summary: 'provider degraded during barrier',
    }]);
    releaseFlush();

    expect(await promotion).toBe(0);
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: { status: 'parked', reason: 'dependency_degraded' },
    });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'degraded' });
  });

  test('does not expose the re-parked marker when its second persistence barrier fails', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'failed second promotion barrier',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'failed second promotion barrier',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let releaseFlush!: () => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => { markFlushStarted = resolve; });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks: vi.fn()
          .mockImplementationOnce(async () => {
            markFlushStarted();
            await new Promise<void>((resolve) => { releaseFlush = resolve; });
          })
          .mockRejectedValueOnce(new Error('re-park write failed')),
      },
    };

    const promotion = promotePendingTasks(deps);
    await flushStarted;
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    releaseFlush();

    await expect(promotion).rejects.toThrow('re-park write failed');
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: undefined,
    });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'degraded' });
  });

  test('a stale promoter neither launches nor clears a newer reservation after its flush outlives the TTL', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'serialize promoters across a stale flush',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'serialize promoters across a stale flush',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let markFirstStarted!: () => void;
    let markSecondStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markFirstStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      })
      .mockImplementationOnce(async () => {
        markSecondStarted();
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
      });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    try {
      const stalePromotion = promotePendingTasks(deps);
      await firstStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await secondStarted;

      expect(taskStore.getTask(task.id)?.launchAdmission).toMatchObject({
        status: 'parked',
        reason: 'half_open_probe_busy',
      });
      releaseFirst();
      expect(await stalePromotion).toBe(0);
      expect(adapter.launch).not.toHaveBeenCalled();
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseSecond();
      expect(await replacementPromotion).toBe(0);
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a stale denied promoter cannot overwrite or release a replacement probe owner', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const dependencyPreflightRunner = vi.fn()
      .mockResolvedValueOnce([{
        dependency: 'kb',
        category: 'provider_api',
        summary: 'provider unavailable',
      }])
      .mockResolvedValue([]);
    const task = taskStore.createTask({
      prompt: 'denied owner expires during persistence',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'denied owner expires during persistence',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 2_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseDenied!: () => void;
    let releaseProbe!: () => void;
    let markDeniedStarted!: () => void;
    let markProbeStarted!: () => void;
    const deniedStarted = new Promise<void>((resolve) => { markDeniedStarted = resolve; });
    const probeStarted = new Promise<void>((resolve) => { markProbeStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markDeniedStarted();
        await new Promise<void>((resolve) => { releaseDenied = resolve; });
      })
      .mockImplementationOnce(async () => {
        markProbeStarted();
        await new Promise<void>((resolve) => { releaseProbe = resolve; });
      })
      .mockResolvedValue(undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner,
        flushTasks,
      },
    };

    try {
      const deniedPromotion = promotePendingTasks(deps);
      await deniedStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await probeStarted;

      const replacementMarker = taskStore.getTask(task.id)?.launchAdmission;
      expect(replacementMarker).toMatchObject({
        status: 'probing',
        sessionId: expect.stringMatching(/^kookr-/),
      });
      releaseDenied();
      expect(await deniedPromotion).toBe(0);
      expect(taskStore.getTask(task.id)?.launchAdmission).toEqual(replacementMarker);
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseProbe();
      expect(await replacementPromotion).toBe(1);
      expect(adapter.launch).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a stale second-barrier owner cannot release a replacement probe reservation', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'second barrier expires during persistence',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'second barrier expires during persistence',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 3_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let releaseReplacement!: () => void;
    let markFirstStarted!: () => void;
    let markSecondStarted!: () => void;
    let markReplacementStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });
    const replacementStarted = new Promise<void>((resolve) => { markReplacementStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markFirstStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      })
      .mockImplementationOnce(async () => {
        markSecondStarted();
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
      })
      .mockImplementationOnce(async () => {
        markReplacementStarted();
        await new Promise<void>((resolve) => { releaseReplacement = resolve; });
      })
      .mockResolvedValue(undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    try {
      const stalePromotion = promotePendingTasks(deps);
      await firstStarted;
      launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
      releaseFirst();
      await secondStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await replacementStarted;

      releaseSecond();
      expect(await stalePromotion).toBe(0);
      expect(taskStore.getTask(task.id)?.launchAdmission).toMatchObject({ status: 'probing' });
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseReplacement();
      expect(await replacementPromotion).toBe(1);
      expect(adapter.launch).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a rejected stale first barrier cannot roll back a replacement marker', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'stale first barrier rejects after takeover',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'stale first barrier rejects after takeover',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 4_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let rejectStale!: (err: Error) => void;
    let releaseReplacement!: () => void;
    let markStaleStarted!: () => void;
    let markReplacementStarted!: () => void;
    const staleStarted = new Promise<void>((resolve) => { markStaleStarted = resolve; });
    const replacementStarted = new Promise<void>((resolve) => { markReplacementStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markStaleStarted();
        await new Promise<void>((_resolve, reject) => { rejectStale = reject; });
      })
      .mockImplementationOnce(async () => {
        markReplacementStarted();
        await new Promise<void>((resolve) => { releaseReplacement = resolve; });
      });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    try {
      const stalePromotion = promotePendingTasks(deps);
      await staleStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await replacementStarted;
      const replacementMarker = taskStore.getTask(task.id)?.launchAdmission;

      rejectStale(new Error('stale first barrier failed'));
      await expect(stalePromotion).rejects.toThrow('stale first barrier failed');
      expect(taskStore.getTask(task.id)?.launchAdmission).toEqual(replacementMarker);
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseReplacement();
      expect(await replacementPromotion).toBe(0);
      expect(adapter.launch).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a rejected stale denial cannot roll back a replacement probe marker', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const dependencyPreflightRunner = vi.fn()
      .mockResolvedValueOnce([{ dependency: 'kb', category: 'provider_api' }])
      .mockResolvedValue([]);
    const task = taskStore.createTask({
      prompt: 'stale denial rejects after takeover',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'stale denial rejects after takeover',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 5_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let rejectStale!: (err: Error) => void;
    let releaseReplacement!: () => void;
    let markStaleStarted!: () => void;
    let markReplacementStarted!: () => void;
    const staleStarted = new Promise<void>((resolve) => { markStaleStarted = resolve; });
    const replacementStarted = new Promise<void>((resolve) => { markReplacementStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markStaleStarted();
        await new Promise<void>((_resolve, reject) => { rejectStale = reject; });
      })
      .mockImplementationOnce(async () => {
        markReplacementStarted();
        await new Promise<void>((resolve) => { releaseReplacement = resolve; });
      })
      .mockResolvedValue(undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner,
        flushTasks,
      },
    };

    try {
      const stalePromotion = promotePendingTasks(deps);
      await staleStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await replacementStarted;
      const replacementMarker = taskStore.getTask(task.id)?.launchAdmission;

      rejectStale(new Error('stale denial barrier failed'));
      await expect(stalePromotion).rejects.toThrow('stale denial barrier failed');
      expect(taskStore.getTask(task.id)?.launchAdmission).toEqual(replacementMarker);
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseReplacement();
      expect(await replacementPromotion).toBe(1);
      expect(adapter.launch).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a rejected stale second barrier cannot roll back a replacement probe marker', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'stale second barrier rejects after takeover',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'stale second barrier rejects after takeover',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let now = 6_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    let releaseReplacement!: () => void;
    let markFirstStarted!: () => void;
    let markSecondStarted!: () => void;
    let markReplacementStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });
    const replacementStarted = new Promise<void>((resolve) => { markReplacementStarted = resolve; });
    const flushTasks = vi.fn()
      .mockImplementationOnce(async () => {
        markFirstStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      })
      .mockImplementationOnce(async () => {
        markSecondStarted();
        await new Promise<void>((_resolve, reject) => { rejectSecond = reject; });
      })
      .mockImplementationOnce(async () => {
        markReplacementStarted();
        await new Promise<void>((resolve) => { releaseReplacement = resolve; });
      })
      .mockResolvedValue(undefined);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    try {
      const stalePromotion = promotePendingTasks(deps);
      await firstStarted;
      launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
      releaseFirst();
      await secondStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const replacementPromotion = promotePendingTasks(deps);
      await replacementStarted;
      const replacementMarker = taskStore.getTask(task.id)?.launchAdmission;

      rejectSecond(new Error('stale second barrier failed'));
      await expect(stalePromotion).rejects.toThrow('stale second barrier failed');
      expect(taskStore.getTask(task.id)?.launchAdmission).toEqual(replacementMarker);
      expect(taskStore.hasFreshLaunchReservation(task.id)).toBe(true);

      releaseReplacement();
      expect(await replacementPromotion).toBe(1);
      expect(adapter.launch).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('releases a recovery probe when the launch reservation is lost', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{
      dependency: 'kb',
      category: 'provider_api',
      summary: 'provider unavailable',
    } satisfies LaunchPreflightFinding]);
    launchDependencyAdmission.observe(['kb'], []);

    const task = taskStore.createTask({
      prompt: 'recover the provider',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'recover the provider',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    const realBeginLaunch = taskStore.beginLaunchWithToken.bind(taskStore);
    const beginLaunchWithTokenSpy = vi.spyOn(taskStore, 'beginLaunchWithToken')
      .mockReturnValueOnce(undefined)
      .mockImplementation(realBeginLaunch);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };

    expect(await promotePendingTasks(deps)).toBe(1);
    expect(beginLaunchWithTokenSpy).toHaveBeenCalledTimes(2);
    expect(launchDependencyAdmission.snapshot()).toEqual([
      expect.objectContaining({ dependency: 'kb', state: 'healthy' }),
    ]);
  });

  test('does not let a parked dependency task starve a later healthy task', async () => {
    const active = taskStore.createTask('already working', '/cwd');
    taskStore.startTask(active.id);
    const parked = taskStore.createTask({
      prompt: 'needs kb',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'needs kb',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    const parkedSecond = taskStore.createTask({
      prompt: 'needs kb too',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'needs kb too',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    const healthy = taskStore.createTask({
      prompt: 'independent work',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'independent work',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['evolution-config'],
      },
    });
    taskStore.pendTask(parked.id);
    taskStore.pendTask(parkedSecond.id);
    taskStore.pendTask(healthy.id);

    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const dependencyPreflightRunner = vi.fn(async (dependencies: string[]) => dependencies.includes('kb')
      ? [{
          dependency: 'kb',
          status: 'failed',
          category: 'provider_api',
          summary: 'KB provider unavailable',
          recommendedAction: 'Restore the provider.',
        } satisfies LaunchPreflightFinding]
      : []);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner,
      },
    };

    expect(await promotePendingTasks(deps)).toBe(1);
    expect(taskStore.getTask(parked.id)?.status).toBe('pending');
    expect(taskStore.getTask(parked.id)?.launchAdmission?.reason).toBe('dependency_degraded');
    expect(taskStore.getTask(parkedSecond.id)?.launchAdmission?.reason).toBe('dependency_degraded');
    expect(taskStore.getTask(healthy.id)?.status).toBe('inProgress');
    expect(adapter.launch).toHaveBeenCalledWith(
      healthy.id,
      'independent work',
      '/cwd',
      undefined,
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
    expect(dependencyPreflightRunner).toHaveBeenCalledTimes(2);
  });

  test('fails open when a parked task recovery preflight times out', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const task = taskStore.createTask({
      prompt: 'recover after timeout',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'recover after timeout',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
      launchAdmission: {
        status: 'parked',
        reason: 'dependency_degraded',
        dependencies: [{ dependency: 'kb', state: 'degraded' }],
        parkedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockRejectedValue(new Error('health timeout')),
      },
    };

    expect(await promotePendingTasks(deps)).toBe(1);
    expect(taskStore.getTask(task.id)?.status).toBe('inProgress');
    expect(taskStore.getTask(task.id)?.launchAdmission).toBeUndefined();
    expect(adapter.launch).toHaveBeenCalledWith(
      task.id,
      'recover after timeout',
      '/cwd',
      undefined,
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
    expect(launchDependencyAdmission.snapshot()).toEqual([
      expect.objectContaining({ dependency: 'kb', state: 'unknown' }),
    ]);
  });

  test('re-parks the same pending task when its half-open launch fails', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{
      dependency: 'kb',
      category: 'provider_api',
      summary: 'provider unavailable',
    }]);
    const task = taskStore.createTask({
      prompt: 'rendered prompt',
      cwd: '/rendered-cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'original prompt',
        cwd: '/original-cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    vi.mocked(adapter.launch).mockRejectedValueOnce(new Error('probe launch failed'));
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(adapter.launch).toHaveBeenCalledWith(
      task.id,
      'rendered prompt',
      '/original-cwd',
      undefined,
      expect.objectContaining({ onSessionCreated: expect.any(Function) }),
    );
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: { status: 'parked', reason: 'dependency_degraded' },
    });
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'degraded' });
  });

  test('persists probing and aborts a partial promotion session before re-parking', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'partial promotion probe',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'partial promotion probe',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let probePersisted = false;
    let expectedSessionId: string | undefined;
    const flushTasks = vi.fn(async () => {
      expect(taskStore.getTask(task.id)?.launchAdmission).toMatchObject({
        status: 'probing',
        sessionId: expect.stringMatching(/^kookr-/),
      });
      const admission = taskStore.getTask(task.id)?.launchAdmission;
      expectedSessionId = admission?.status === 'probing' ? admission.sessionId : undefined;
      probePersisted = true;
    });
    vi.mocked(adapter.launch).mockImplementationOnce(async (taskId, _prompt, cwd, _resume, options) => {
      expect(probePersisted).toBe(true);
      expect(taskStore.getTask(taskId)?.launchAdmission).toMatchObject({ status: 'probing' });
      expect(options?.tmuxName).toBe(expectedSessionId);
      options?.onSessionCreated?.(expectedSessionId!);
      taskStore.addSession(taskId, {
        tmuxSession: expectedSessionId!,
        agentType: 'claude-code',
        cwd,
        createdAt: new Date(),
      });
      throw new Error('provider failed after attach');
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        flushTasks,
      },
    };

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'pending',
      launchAdmission: { status: 'parked', reason: 'dependency_degraded' },
      sessions: [expect.objectContaining({
        tmuxSession: expectedSessionId,
        lastStatus: 'aborted',
      })],
    });
    expect(adapter.stop).toHaveBeenCalledWith(expectedSessionId);
    expect(flushTasks).toHaveBeenCalledOnce();
  });

  test('keeps an exact probe fence when promoted-session cleanup rejects', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'probe cleanup rejection',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'probe cleanup rejection',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let expectedSessionId: string | undefined;
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      expectedSessionId = options?.tmuxName;
      options?.onSessionCreated?.(expectedSessionId!);
      throw new Error('probe launch rejected');
    });
    vi.mocked(adapter.stop).mockRejectedValueOnce(new Error('probe cleanup rejected'));
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(0);
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'inProgress',
        launchAdmission: {
          status: 'probing',
          sessionId: expectedSessionId,
        },
        sessions: [expect.objectContaining({
          tmuxSession: expectedSessionId,
        })],
      });
      expect(taskStore.getTask(task.id)?.sessions.find(
        (session) => session.tmuxSession === expectedSessionId,
      )?.lastStatus).toBeUndefined();
      expect(launchDependencyAdmission.evaluate(['kb'])).toMatchObject({
        admit: false,
        reason: 'half_open_probe_busy',
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('keeps an exact probe fence when timeout-triggered cleanup rejects', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'timed out probe cleanup rejection',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'timed out probe cleanup rejection',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let expectedSessionId: string | undefined;
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      expectedSessionId = options?.tmuxName;
      options?.onSessionCreated?.(expectedSessionId!);
      return new Promise<string>(() => undefined);
    });
    vi.mocked(adapter.stop).mockRejectedValue(new Error('timeout cleanup rejected'));
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        getLaunchTimeoutMs: () => 5,
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(0);
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'inProgress',
        launchAdmission: { status: 'probing', sessionId: expectedSessionId },
        sessions: [expect.objectContaining({
          tmuxSession: expectedSessionId,
          lastStatus: undefined,
        })],
      });
      launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
      launchDependencyAdmission.observe(['kb'], []);
      expect(launchDependencyAdmission.evaluate(['kb'])).toMatchObject({
        admit: false,
        reason: 'half_open_probe_busy',
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('keeps a timed-out promoted probe fenced until its late session is reaped', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'late promoted probe',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'late promoted probe',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let reportLateSession!: () => void;
    let expectedSessionId: string | undefined;
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      expectedSessionId = options?.tmuxName;
      reportLateSession = () => options?.onSessionCreated?.(expectedSessionId!);
      return new Promise<string>(() => undefined);
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
        getLaunchTimeoutMs: () => 5,
      },
    };

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(adapter.stop).not.toHaveBeenCalled();
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'inProgress',
      launchAdmission: { status: 'probing', sessionId: expectedSessionId },
      sessions: [],
    });
    expect(launchDependencyAdmission.evaluate(['kb'])).toMatchObject({
      admit: false,
      reason: 'half_open_probe_busy',
    });

    reportLateSession();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(adapter.stop).toHaveBeenCalledOnce();
    expect(adapter.stop).toHaveBeenCalledWith(expectedSessionId);
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'inProgress',
      launchAdmission: { status: 'probing', sessionId: expectedSessionId },
      sessions: [expect.objectContaining({
        tmuxSession: expectedSessionId,
        lastStatus: 'aborted',
      })],
    });
  });

  test('ordinary promotion timeout cancels the pending task and reaps a session created before timeout', async () => {
    const task = taskStore.createTask('timed out promotion', '/cwd');
    taskStore.pendTask(task.id);
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      options?.onSessionCreated?.('kookr-promo-timeout');
      expect(options?.signal?.aborted).toBe(false);
      return new Promise<string>(() => undefined);
    });
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, getLaunchTimeoutMs: () => 5 },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(0);
      await vi.waitFor(() => {
        expect(adapter.stop).toHaveBeenCalledWith('kookr-promo-timeout');
      });
      const cancelled = taskStore.getTask(task.id);
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelled?.sessions.find((session) => session.tmuxSession === 'kookr-promo-timeout')?.lastStatus)
        .toBe('aborted');
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('late completion after promotion timeout does not attach a live session', async () => {
    const task = taskStore.createTask('late promoted launch', '/cwd');
    taskStore.pendTask(task.id);
    let resolveLate!: (sessionId: string) => void;
    let launchOpts: { onSessionCreated?: (id: string) => void; signal?: AbortSignal } | undefined;
    vi.mocked(adapter.launch).mockImplementationOnce((_taskId, _prompt, _cwd, _resume, options) => {
      launchOpts = options;
      return new Promise<string>((resolve) => { resolveLate = resolve; });
    });
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, getLaunchTimeoutMs: () => 5 },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(0);
      expect(launchOpts?.signal?.aborted).toBe(true);

      launchOpts?.onSessionCreated?.('kookr-promo-late');
      resolveLate('kookr-promo-late');
      await vi.waitFor(() => {
        expect(adapter.stop).toHaveBeenCalledWith('kookr-promo-late');
        expect(taskStore.getTask(task.id)?.sessions.find((session) => session.tmuxSession === 'kookr-promo-late')?.lastStatus)
          .toBe('aborted');
      });

      expect(() => taskStore.addSession(task.id, {
        tmuxSession: 'kookr-promo-late',
        agentType: 'claude-code',
        cwd: '/cwd',
        createdAt: new Date(),
      })).toThrow(/Cannot attach aborted session kookr-promo-late|terminal task/);

      const cancelled = taskStore.getTask(task.id);
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelled?.sessions.find((session) => session.tmuxSession === 'kookr-promo-late')?.lastStatus)
        .toBe('aborted');
      expect(cancelled?.sessions.some((session) => session.lastStatus === undefined)).toBe(false);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('stale ordinary promoter cannot cancel a successor between create and attach', async () => {
    const task = taskStore.createTask({
      prompt: 'promotion ownership replacement',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'promotion ownership replacement',
        cwd: '/cwd',
        agentType: 'claude-code',
      },
    });
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, getLaunchTimeoutMs: () => 1_000_000_000 },
    };
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let rejectFirst!: (error: Error) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseSuccessorAttach!: () => void;
    let markSuccessorCreated!: () => void;
    const successorCreated = new Promise<void>((resolve) => { markSuccessorCreated = resolve; });
    vi.mocked(adapter.launch)
      .mockImplementationOnce((_taskId, _prompt, _cwd, _resume, options) => {
        options?.onSessionCreated?.('stale-session');
        markFirstStarted();
        return new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
      })
      .mockImplementationOnce(async (taskId, _prompt, cwd, _resume, options) => {
        options?.onSessionCreated?.('successor-session');
        markSuccessorCreated();
        await new Promise<void>((resolve) => { releaseSuccessorAttach = resolve; });
        taskStore.addSession(taskId, {
          tmuxSession: 'successor-session',
          agentType: 'claude-code',
          cwd,
          createdAt: new Date(),
        });
        return 'successor-session';
      });

    try {
      const stalePromotion = promotePendingTasks(deps);
      await firstStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      const successorPromotion = promotePendingTasks(deps);
      await successorCreated;
      rejectFirst(new Error('stale owner rejected'));
      expect(await stalePromotion).toBe(0);

      expect(adapter.stop).toHaveBeenCalledWith('stale-session');
      expect(adapter.stop).not.toHaveBeenCalledWith('successor-session');
      expect(taskStore.getTask(task.id)?.status).toBe('pending');
      releaseSuccessorAttach();
      expect(await successorPromotion).toBe(1);
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'inProgress',
        sessions: expect.arrayContaining([expect.objectContaining({
          tmuxSession: 'successor-session',
        })]),
      });
      expect(taskStore.getTask(task.id)?.sessions.find(
        (session) => session.tmuxSession === 'successor-session',
      )?.lastStatus).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('stale ordinary promoter neither selects nor cancels an ended successor', async () => {
    const task = taskStore.createTask({
      prompt: 'ended promotion successor',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'ended promotion successor',
        cwd: '/cwd',
        agentType: 'claude-code',
      },
    });
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, getLaunchTimeoutMs: () => 1_000_000_000 },
    };
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let rejectFirst!: (error: Error) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    vi.mocked(adapter.launch)
      .mockImplementationOnce((_taskId, _prompt, _cwd, _resume, options) => {
        options?.onSessionCreated?.('stale-ended-promotion-session');
        markFirstStarted();
        return new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
      })
      .mockImplementationOnce(async (taskId, _prompt, cwd, _resume, options) => {
        options?.onSessionCreated?.('ended-successor-session');
        taskStore.addSession(taskId, {
          tmuxSession: 'ended-successor-session',
          agentType: 'claude-code',
          cwd,
          createdAt: new Date(),
        });
        return 'ended-successor-session';
      });
    vi.mocked(adapter.stop).mockImplementation(async (sessionId) => {
      if (sessionId === 'stale-ended-promotion-session') {
        throw new Error('stale promotion cleanup rejected');
      }
    });

    try {
      const stalePromotion = promotePendingTasks(deps);
      await firstStarted;
      now += LAUNCH_RESERVATION_TTL_MS + 1;
      expect(await promotePendingTasks(deps)).toBe(1);
      taskStore.updateSession(task.id, 'ended-successor-session', { lastStatus: 'completed' });
      taskStore.reopenTask(task.id);

      rejectFirst(new Error('stale owner rejected after successor ended'));
      expect(await stalePromotion).toBe(0);

      expect(adapter.stop).toHaveBeenCalledWith('stale-ended-promotion-session');
      expect(adapter.stop).not.toHaveBeenCalledWith('ended-successor-session');
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'open',
        sessions: expect.arrayContaining([expect.objectContaining({
          tmuxSession: 'ended-successor-session',
          lastStatus: 'completed',
        })]),
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('reaps an unattached promoted session when its probe is cancelled before rejection', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'cancel promoted probe',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel promoted probe',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    vi.mocked(adapter.launch).mockImplementationOnce(async (taskId, _prompt, _cwd, _resume, options) => {
      options?.onSessionCreated?.('cancelled-probe-promotion');
      taskStore.cancelTask(taskId);
      throw new Error('adapter rejected after cancellation');
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };

    expect(await promotePendingTasks(deps)).toBe(0);
    expect(taskStore.getTask(task.id)).toMatchObject({
      status: 'cancelled',
      launchAdmission: undefined,
      sessions: [expect.objectContaining({
        tmuxSession: 'cancelled-probe-promotion',
        lastStatus: 'aborted',
      })],
    });
    expect(adapter.stop).toHaveBeenCalledWith('cancelled-probe-promotion');
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'half_open' });
  });

  test('terminal state during promoted-session cleanup wins before circuit degradation', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'cancel while stopping promoted probe',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel while stopping promoted probe',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let finishStop!: () => void;
    let markStopStarted!: () => void;
    const stopStarted = new Promise<void>((resolve) => { markStopStarted = resolve; });
    vi.mocked(adapter.stop).mockImplementationOnce(async () => {
      markStopStarted();
      await new Promise<void>((resolve) => { finishStop = resolve; });
    });
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      options?.onSessionCreated?.('probe-cleanup-promotion');
      throw new Error('probe rejected before attachment');
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };

    const promotion = promotePendingTasks(deps);
    await stopStarted;
    taskStore.cancelTask(task.id);
    finishStop();

    expect(await promotion).toBe(0);
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
    expect(taskStore.getTask(task.id)?.launchAdmission).toBeUndefined();
    expect(launchDependencyAdmission.snapshot()[0]).toMatchObject({ state: 'half_open' });
  });

  test('terminal cancellation retains a promoted probe fence when concurrent cleanup rejects', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const task = taskStore.createTask({
      prompt: 'cancel while promoted cleanup rejects',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel while promoted cleanup rejects',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);
    let rejectStop!: (error: Error) => void;
    let markStopStarted!: () => void;
    let expectedSessionId: string | undefined;
    const stopStarted = new Promise<void>((resolve) => { markStopStarted = resolve; });
    vi.mocked(adapter.stop).mockImplementationOnce(async () => {
      markStopStarted();
      await new Promise<void>((_resolve, reject) => { rejectStop = reject; });
    });
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      expectedSessionId = options?.tmuxName;
      options?.onSessionCreated?.(expectedSessionId!);
      throw new Error('probe rejected before attachment');
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner: vi.fn().mockResolvedValue([]),
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const promotion = promotePendingTasks(deps);
      await stopStarted;
      taskStore.cancelTask(task.id);
      rejectStop(new Error('concurrent cleanup rejected'));

      expect(await promotion).toBe(0);
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'cancelled',
        launchAdmission: {
          status: 'probing',
          sessionId: expectedSessionId,
        },
        sessions: [expect.objectContaining({
          tmuxSession: expectedSessionId,
          lastStatus: undefined,
        })],
      });
      expect(launchDependencyAdmission.evaluate(['kb'])).toMatchObject({
        admit: false,
        reason: 'half_open_probe_busy',
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('reaps an unattached ordinary promoted session when adapter launch rejects', async () => {
    const task = taskStore.createTask('ordinary promoted failure', '/cwd');
    taskStore.pendTask(task.id);
    vi.mocked(adapter.launch).mockImplementationOnce(async (_taskId, _prompt, _cwd, _resume, options) => {
      options?.onSessionCreated?.('ordinary-unattached-promotion');
      throw new Error('ordinary adapter rejection');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(0);
      expect(taskStore.getTask(task.id)).toMatchObject({
        status: 'cancelled',
        sessions: [expect.objectContaining({
          tmuxSession: 'ordinary-unattached-promotion',
          lastStatus: 'aborted',
        })],
      });
      expect(adapter.stop).toHaveBeenCalledWith('ordinary-unattached-promotion');
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('notifies orchestration after a deferred task successfully promotes', async () => {
    const onPendingTaskPromoted = vi.fn();
    const task = taskStore.createTask('deferred loop', '/cwd');
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, onPendingTaskPromoted },
    };

    expect(await promotePendingTasks(deps)).toBe(1);
    expect(onPendingTaskPromoted).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: 'inProgress' }),
    );
  });

  test('keeps an attached promoted worker live when orchestration notification fails', async () => {
    const onPendingTaskPromoted = vi.fn().mockRejectedValue(new Error('Ralph catch-up failed'));
    const task = taskStore.createTask('deferred loop notification failure', '/cwd');
    taskStore.pendTask(task.id);
    deps = {
      ...deps,
      lifecycleDeps: { ...deps.lifecycleDeps, onPendingTaskPromoted },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(1);
      expect(taskStore.getTask(task.id)).toMatchObject({ status: 'inProgress' });
      expect(taskStore.getTask(task.id)?.sessions).toHaveLength(1);
      expect(adapter.stop).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Post-launch orchestration notification failed'),
        'Ralph catch-up failed',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('keeps an attached promoted worker live when post-launch registration fails', async () => {
    const task = taskStore.createTask('deferred registration failure', '/cwd');
    taskStore.pendTask(task.id);
    const onPendingTaskPromoted = vi.fn();
    deps.lifecycleDeps.onPendingTaskPromoted = onPendingTaskPromoted;
    vi.mocked(deps.lifecycleDeps.interactionLog!.append)
      .mockRejectedValueOnce(new Error('launch audit unavailable'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(await promotePendingTasks(deps)).toBe(1);
      expect(taskStore.getTask(task.id)).toMatchObject({ status: 'inProgress' });
      expect(taskStore.getTask(task.id)?.sessions).toHaveLength(1);
      expect(adapter.stop).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Post-launch registration failed for live task'),
        'launch audit unavailable',
      );
      expect(onPendingTaskPromoted).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id, status: 'inProgress' }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('does not write parked state after a pending task is cancelled during preflight', async () => {
    const launchDependencyAdmission = new LaunchDependencyAdmission();
    const task = taskStore.createTask({
      prompt: 'cancel while checking dependencies',
      cwd: '/cwd',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'cancel while checking dependencies',
        cwd: '/cwd',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);

    let releasePreflight!: (findings: LaunchPreflightFinding[]) => void;
    let markStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    const preflight = new Promise<LaunchPreflightFinding[]>((resolve) => { releasePreflight = resolve; });
    const dependencyPreflightRunner = vi.fn(() => {
      markStarted();
      return preflight;
    });
    deps = {
      ...deps,
      lifecycleDeps: {
        ...deps.lifecycleDeps,
        launchDependencyAdmission,
        dependencyPreflightRunner,
      },
    };

    const promotion = promotePendingTasks(deps);
    await preflightStarted;
    taskStore.cancelTask(task.id);
    releasePreflight([]);

    expect(await promotion).toBe(0);
    expect(taskStore.getTask(task.id)?.status).toBe('cancelled');
    expect(taskStore.getTask(task.id)?.launchAdmission).toBeUndefined();
    expect(adapter.launch).not.toHaveBeenCalled();
    expect(launchDependencyAdmission.snapshot()).toEqual([
      expect.objectContaining({ dependency: 'kb', state: 'healthy' }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Promotion posture guard (issue #1526 Phase C / C3, FM11 anti-re-wedge)
// MAX_ACTIVE_TASKS is mocked to 2 for this file.
// ---------------------------------------------------------------------------

describe('promotePendingTasks posture guard (issue #1526 C3 / FM11)', () => {
  let taskStore: TaskStore;
  let adapter: AgentAdapter;
  let deps: PromotionDeps;

  beforeEach(() => {
    taskStore = new TaskStore();
    adapter = createMockAdapter(taskStore);
    deps = createPromotionDeps(taskStore, adapter);
  });

  /** Pend a task and force a distinct, ordered createdAt (FIFO key). */
  function seedPending(
    prompt: string,
    ageMs: number,
    opts: { autoCloseOnSignal?: boolean; scheduleFired?: boolean } = {},
  ): string {
    const task = taskStore.createTask({
      prompt,
      cwd: '/cwd',
      autoCloseOnSignal: opts.autoCloseOnSignal,
      metadata: opts.scheduleFired ? { launchSource: 'schedule' } : undefined,
    });
    taskStore.pendTask(task.id);
    const mutable = taskStore.getTaskForMutation(task.id)!;
    mutable.createdAt = new Date(Date.now() - ageMs);
    return task.id;
  }

  test('last free slot prefers an autoCloseOnSignal pending over an OLDER ask-first pending', async () => {
    // One of two slots occupied → the promotion fills the LAST slot.
    const active = taskStore.createTask('Active', '/cwd');
    taskStore.startTask(active.id);

    const askFirstId = seedPending('ask-first, older', 60_000);
    const autoCloseId = seedPending('self-releasing, newer', 30_000, { autoCloseOnSignal: true });

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(autoCloseId)!.status).toBe('inProgress');
    expect(taskStore.getTask(askFirstId)!.status).toBe('pending');
  });

  test('last free slot prefers a schedule-fired pending (metadata.launchSource) over an older ask-first pending', async () => {
    const active = taskStore.createTask('Active', '/cwd');
    taskStore.startTask(active.id);

    const askFirstId = seedPending('ask-first, older', 60_000);
    const scheduleId = seedPending('schedule fire, newer', 30_000, { scheduleFired: true });

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(scheduleId)!.status).toBe('inProgress');
    expect(taskStore.getTask(askFirstId)!.status).toBe('pending');
  });

  test('no starvation: when only ask-first pendings exist, the oldest still fills the last slot', async () => {
    const active = taskStore.createTask('Active', '/cwd');
    taskStore.startTask(active.id);

    const olderId = seedPending('ask-first older', 60_000);
    const newerId = seedPending('ask-first newer', 30_000);

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(olderId)!.status).toBe('inProgress');
    expect(taskStore.getTask(newerId)!.status).toBe('pending');
  });

  test('multi-slot promotion stays FIFO until the last slot (ordering preference only)', async () => {
    // Both slots free. Oldest is ask-first: with >1 free slot the pick is
    // plain FIFO, so the ask-first task promotes FIRST — the preference only
    // applies to the final slot.
    const askFirstId = seedPending('ask-first oldest', 90_000);
    const autoCloseId = seedPending('self-releasing newer', 30_000, { autoCloseOnSignal: true });

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(2);
    const launchOrder = vi.mocked(adapter.launch).mock.calls.map(([taskId]) => taskId);
    expect(launchOrder).toEqual([askFirstId, autoCloseId]);
    expect(taskStore.getTask(askFirstId)!.status).toBe('inProgress');
    expect(taskStore.getTask(autoCloseId)!.status).toBe('inProgress');
  });

  test('ties within the self-releasing class stay FIFO (oldest self-releasing wins the last slot)', async () => {
    const active = taskStore.createTask('Active', '/cwd');
    taskStore.startTask(active.id);

    seedPending('ask-first oldest', 90_000);
    const olderAutoId = seedPending('self-releasing older', 60_000, { autoCloseOnSignal: true });
    const newerAutoId = seedPending('self-releasing newer', 30_000, { autoCloseOnSignal: true });

    const promoted = await promotePendingTasks(deps);

    expect(promoted).toBe(1);
    expect(taskStore.getTask(olderAutoId)!.status).toBe('inProgress');
    expect(taskStore.getTask(newerAutoId)!.status).toBe('pending');
  });

  describe('a caller-named first task (issue #4235)', () => {
    test('takes the last free slot ahead of an older ask-first and a self-releasing pending', async () => {
      const active = taskStore.createTask('Active', '/cwd');
      taskStore.startTask(active.id);
      const olderId = seedPending('ask-first, oldest', 90_000);
      const autoCloseId = seedPending('self-releasing', 60_000, { autoCloseOnSignal: true });
      const firstId = seedPending('switched task, newest', 30_000);

      const promoted = await promotePendingTasks({ ...deps, firstTaskId: firstId });

      expect(promoted).toBe(1);
      expect(taskStore.getTask(firstId)!.status).toBe('inProgress');
      expect(taskStore.getTask(olderId)!.status).toBe('pending');
      expect(taskStore.getTask(autoCloseId)!.status).toBe('pending');
    });

    test('goes first with several free slots too, and the rest of the pass stays FIFO', async () => {
      const olderId = seedPending('oldest', 90_000);
      const middleId = seedPending('middle', 60_000);
      const firstId = seedPending('switched task, newest', 30_000);
      const maxThree = { ...deps, getMaxActiveTasks: () => 3, firstTaskId: firstId };

      expect(await promotePendingTasks(maxThree)).toBe(3);
      const launchOrder = vi.mocked(adapter.launch).mock.calls.map(([taskId]) => taskId);
      expect(launchOrder).toEqual([firstId, olderId, middleId]);
    });

    test('is passed over when another launcher holds its reservation', async () => {
      const active = taskStore.createTask('Active', '/cwd');
      taskStore.startTask(active.id);
      const olderId = seedPending('oldest', 90_000);
      const firstId = seedPending('reserved elsewhere', 30_000);
      // The foreign reservation occupies a slot, so give the pass one more.
      expect(taskStore.beginLaunchWithToken(firstId)).toBeDefined();

      expect(await promotePendingTasks({ ...deps, getMaxActiveTasks: () => 3, firstTaskId: firstId })).toBe(1);
      expect(taskStore.getTask(olderId)!.status).toBe('inProgress');
      expect(taskStore.getTask(firstId)!.status).toBe('pending');
    });

    test('is passed over when it is no longer pending', async () => {
      const olderId = seedPending('oldest', 90_000);
      const gone = taskStore.createTask('cancelled meanwhile', '/cwd');
      taskStore.cancelTask(gone.id);

      expect(await promotePendingTasks({ ...deps, getMaxActiveTasks: () => 1, firstTaskId: gone.id })).toBe(1);
      expect(taskStore.getTask(olderId)!.status).toBe('inProgress');
    });
  });
});

describe('reflect worktree cleanup on terminal transition', () => {
  const WT = '/tmp/reflect-worktrees/wt-1';

  beforeEach(() => {
    mockRemoveReflectWorktree.mockClear().mockResolvedValue(true);
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  function depsFor(task: Task): LifecycleDeps {
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);
    return deps;
  }

  function reflectTask(id: string): Task {
    return lifecycleTask({
      id,
      status: 'inProgress',
      sessions: [{ tmuxSession: `kookr-${id}`, lastStatus: 'inProgress' }] as any,
      reflectMeta: {
        sourceTaskId: '11111111-2222-3333-4444-555555555555',
        bundlePath: '/tmp/bundle',
        direction: 'down',
        worktreePath: WT,
      },
    });
  }

  test('completeTask reclaims the reflect worktree', async () => {
    await completeTask('rt-c', depsFor(reflectTask('rt-c')));
    expect(mockRemoveReflectWorktree).toHaveBeenCalledWith(WT);
  });

  test('cancelTask reclaims the reflect worktree', async () => {
    await cancelTask('rt-x', depsFor(reflectTask('rt-x')));
    expect(mockRemoveReflectWorktree).toHaveBeenCalledWith(WT);
  });

  test('terminateTask reclaims the reflect worktree', async () => {
    await terminateTask('rt-t', depsFor(reflectTask('rt-t')));
    expect(mockRemoveReflectWorktree).toHaveBeenCalledWith(WT);
  });

  test('non-reflect task does not trigger reflect-worktree removal', async () => {
    const task = lifecycleTask({
      id: 'plain',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-plain', lastStatus: 'inProgress' }] as any,
    });
    await completeTask('plain', depsFor(task));
    expect(mockRemoveReflectWorktree).not.toHaveBeenCalled();
  });

  test('legacy reflect task without a stored worktreePath is not removed (falls back to sweep)', async () => {
    const task = lifecycleTask({
      id: 'legacy',
      status: 'inProgress',
      sessions: [{ tmuxSession: 'kookr-legacy', lastStatus: 'inProgress' }] as any,
      reflectMeta: {
        sourceTaskId: '11111111-2222-3333-4444-555555555555',
        bundlePath: '/tmp/bundle',
        direction: 'up',
        // worktreePath intentionally absent — persisted before the field existed.
      },
    });
    await completeTask('legacy', depsFor(task));
    expect(mockRemoveReflectWorktree).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Issue-claim release wiring (RFC rfc-issue-ownership-lock R8/R9b)
// ---------------------------------------------------------------------------

describe('issue-claim release on terminal transitions', () => {
  function makeClaimDeps(task: Task) {
    const safeReleaseAllFor = vi.fn(() => [] as Array<{ repo: string; number: number }>);
    const deps = makeLifecycleDeps({ issueClaimRegistry: { safeReleaseAllFor } });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);
    return { deps, safeReleaseAllFor };
  }

  beforeEach(() => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
  });

  test('completeTask releases claims with reason "released"', async () => {
    const task = lifecycleTask({ id: 'task-claim-1', status: 'inProgress', sessions: [] });
    const { deps, safeReleaseAllFor } = makeClaimDeps(task);
    await completeTask('task-claim-1', deps);
    expect(safeReleaseAllFor).toHaveBeenCalledWith('task-claim-1', 'released');
  });

  test('cancelTask releases claims with reason "released"', async () => {
    const task = lifecycleTask({ id: 'task-claim-2', status: 'inProgress', sessions: [] });
    const { deps, safeReleaseAllFor } = makeClaimDeps(task);
    await cancelTask('task-claim-2', deps);
    expect(safeReleaseAllFor).toHaveBeenCalledWith('task-claim-2', 'released');
  });

  test('terminateTask releases claims with reason "dead_reclaim" (confirmed-dead, R12)', async () => {
    const task = lifecycleTask({ id: 'task-claim-3', status: 'inProgress', sessions: [] });
    const { deps, safeReleaseAllFor } = makeClaimDeps(task);
    await terminateTask('task-claim-3', deps);
    expect(safeReleaseAllFor).toHaveBeenCalledWith('task-claim-3', 'dead_reclaim');
  });

  test('wrappers tolerate an absent registry (flag off)', async () => {
    const task = lifecycleTask({ id: 'task-claim-4', status: 'inProgress', sessions: [] });
    const deps = makeLifecycleDeps();
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);
    await expect(completeTask('task-claim-4', deps)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #700 regression: concurrent promoters must not double-launch one pending task
// (docs/reports/issue-700-multi-session-attach-audit.md)
// ---------------------------------------------------------------------------

describe('promotePendingTasks launch reservation (#700)', () => {
  beforeEach(() => {
    // registerNewAgent fire-and-forgets getProjectId(cwd).then(...) — the
    // module mock must return a promise or the promotion catch swallows a
    // TypeError and cancels the task.
    mockGetProjectId.mockReset().mockResolvedValue('github.com/kookr-ai/kookr');
  });

  function slowAdapter(taskStore: TaskStore, launchedIds: string[], gate: Promise<void>): AgentAdapter {
    let counter = 0;
    return {
      agentType: 'claude-code',
      launch: vi.fn(async (taskId: string, _prompt: string, cwd: string, _resume, options) => {
        launchedIds.push(taskId);
        await gate; // hold the launch mid-await, like a real adapter spawning a session
        const tmuxName = options?.tmuxName ?? `kookr-race-${++counter}`;
        options?.onSessionCreated?.(tmuxName);
        taskStore.addSession(taskId, {
          tmuxSession: tmuxName,
          agentType: 'claude-code',
          cwd,
          createdAt: new Date(),
        });
        return tmuxName;
      }),
      sendInput: vi.fn(),
      sendKeystroke: vi.fn(),
      stop: vi.fn(),
      captureDisplay: vi.fn(),
      onEvent: vi.fn(),
      onRefreshNeeded: vi.fn(),
      injectHookEvent: vi.fn(),
      getEffectiveHookSettings: vi.fn(() => undefined),
    };
  }

  test('two concurrent promoters, one pending task → exactly one launch', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('implement issue #700', '/repo');
    taskStore.pendTask(task.id);

    const launchedIds: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const adapter = slowAdapter(taskStore, launchedIds, gate);

    const lifecycleDeps = makeDeps({ taskStore });
    const deps = makePromotionDeps({
      taskStore,
      adapterRegistry: createAdapterRegistry(adapter),
      lifecycleDeps,
    });

    // Both promoters run concurrently: the 5s liveness tick + a
    // completion-triggered promotion, exactly the #700 topology. Each picks
    // while the other's launch is parked mid-await on the gate.
    const race = Promise.all([promotePendingTasks(deps), promotePendingTasks(deps)]);
    // Let both promoters reach their pick/reserve before releasing launches.
    await new Promise((resolve) => setTimeout(resolve, 0));
    openGate();
    const [a, b] = await race;

    expect(launchedIds).toEqual([task.id]); // ONE launch, not two
    expect(a + b).toBe(1);
    expect(taskStore.getTask(task.id)!.sessions).toHaveLength(1);
    expect(taskStore.getTask(task.id)!.status).toBe('inProgress');
  });

  test('two concurrent promoters allow only one half-open dependency probe', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({
      prompt: 'recover one provider probe',
      cwd: '/repo',
      launchIntent: {
        schemaVersion: 'task-launch-intent.v1',
        prompt: 'recover one provider probe',
        cwd: '/repo',
        agentType: 'claude-code',
        dependencies: ['kb'],
      },
    });
    taskStore.pendTask(task.id);

    const launchDependencyAdmission = new LaunchDependencyAdmission();
    launchDependencyAdmission.observe(['kb'], [{ dependency: 'kb', category: 'provider_api' }]);
    const preflight = vi.fn().mockResolvedValue([]);
    const lifecycleDeps = makeDeps({ taskStore, launchDependencyAdmission, dependencyPreflightRunner: preflight });
    const launchedIds: string[] = [];
    const adapter = slowAdapter(taskStore, launchedIds, Promise.resolve());
    const deps = makePromotionDeps({
      taskStore,
      adapterRegistry: createAdapterRegistry(adapter),
      lifecycleDeps,
    });

    const [a, b] = await Promise.all([promotePendingTasks(deps), promotePendingTasks(deps)]);

    expect(preflight).toHaveBeenCalledTimes(1);
    expect(launchedIds).toEqual([task.id]);
    expect(a + b).toBe(1);
    expect(launchDependencyAdmission.snapshot()).toEqual([
      expect.objectContaining({ dependency: 'kb', state: 'healthy' }),
    ]);
  });

  test('reservation holds the concurrency slot while a launch is mid-await', async () => {
    const taskStore = new TaskStore();
    const first = taskStore.createTask('first pending', '/repo');
    const second = taskStore.createTask('second pending', '/repo');
    taskStore.pendTask(first.id);
    taskStore.pendTask(second.id);

    const launchedIds: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const adapter = slowAdapter(taskStore, launchedIds, gate);

    const lifecycleDeps = makeDeps({ taskStore });
    const deps = makePromotionDeps({
      taskStore,
      adapterRegistry: createAdapterRegistry(adapter),
      lifecycleDeps,
      getMaxActiveTasks: () => 1, // cap 1: the in-flight launch must consume the slot
    });

    const race = Promise.all([promotePendingTasks(deps), promotePendingTasks(deps)]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    openGate();
    await race;

    // Cap is 1: only the first task may launch this sweep, even though the
    // old inProgress-only getActiveCount would have let the second promoter
    // over-launch while the first launch was mid-await.
    expect(launchedIds).toEqual([first.id]);
    expect(taskStore.getTask(second.id)!.status).toBe('pending');
  });

  test('failed launch releases the reservation so the task is not stranded', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('will fail', '/repo');
    taskStore.pendTask(task.id);

    const adapter = {
      agentType: 'claude-code',
      launch: vi.fn().mockRejectedValue(new Error('boom')),
      sendInput: vi.fn(), sendKeystroke: vi.fn(), stop: vi.fn(), captureDisplay: vi.fn(),
      onEvent: vi.fn(), onRefreshNeeded: vi.fn(), injectHookEvent: vi.fn(),
      getEffectiveHookSettings: vi.fn(() => undefined),
    } as unknown as AgentAdapter;

    const lifecycleDeps = makeDeps({ taskStore });
    const deps = makePromotionDeps({ taskStore, adapterRegistry: createAdapterRegistry(adapter), lifecycleDeps });

    await promotePendingTasks(deps);

    // Launch failed → task cancelled (existing behavior) and the reservation
    // no longer occupies a slot.
    expect(taskStore.getTask(task.id)!.status).toBe('cancelled');
    expect(taskStore.getActiveCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Silent-failure integrity guard (issue #1712)
// ---------------------------------------------------------------------------

describe('completeTask — provider-transient reclassification (issue #1712)', () => {
  const SID = 'kookr-s1';

  function providerFailureTask(overrides: Partial<Task> = {}): Task {
    return lifecycleTask({
      id: 'task-1712',
      status: 'inProgress',
      provenance: { kind: 'schedule', sourceId: 'sched-lucy' },
      sessions: [{ tmuxSession: SID, lastStatus: 'inProgress' }] as any,
      ...overrides,
    });
  }

  function eventsWithProviderError(): any[] {
    return [
      { type: 'session_start', sessionId: SID },
      { type: 'stop', sessionId: SID, lastMessage: 'API Error: 529 Overloaded' },
    ];
  }

  async function readAuditRows(auditLogPath: string): Promise<Array<Record<string, unknown>>> {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(auditLogPath, 'utf-8');
    return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  let tmpDir: string;
  let auditLogPath: string;

  beforeEach(async () => {
    mockCleanupTaskWorktrees.mockReset().mockResolvedValue(undefined);
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    tmpDir = await mkdtemp(join(tmpdir(), 'silent-failure-'));
    auditLogPath = join(tmpDir, 'audit.jsonl');
  });

  test('AC1: 0 tool calls + 529 digest on a schedule task → terminated/provider_transient + retry scheduled', async () => {
    const task = providerFailureTask();
    const providerTransientRetry = vi.fn().mockResolvedValue(undefined);
    const deps = makeLifecycleDeps({
      monitor: { unregisterAgent: vi.fn(), getAgentEvents: vi.fn().mockReturnValue(eventsWithProviderError()) },
      auditLogPath,
      providerTransientRetry,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    // Never completed — terminated as a provider-transient failure instead.
    expect(deps.taskStore.completeTask).not.toHaveBeenCalled();
    expect(deps.taskStore.terminateTask).toHaveBeenCalledWith('task-1712', {
      reason: 'provider_transient',
      detail: 'API Error: 529 Overloaded',
    });

    // Retry scheduled with lineage + attempt.
    expect(providerTransientRetry).toHaveBeenCalledWith(expect.objectContaining({
      originalTaskId: 'task-1712',
      failedTaskId: 'task-1712',
      attempt: 1,
    }));

    const rows = await readAuditRows(auditLogPath);
    const reclassified = rows.find((r) => r.type === 'task.reclassifiedFailed');
    expect(reclassified).toMatchObject({
      taskId: 'task-1712',
      failureClass: 'provider_transient',
      toolCallCount: 0,
      provenanceKind: 'schedule',
    });
    expect(rows.find((r) => r.type === 'task.retrySpawned')).toMatchObject({
      taskId: 'task-1712',
      originalTaskId: 'task-1712',
      attempt: 1,
    });
  });

  test('AC2: after the retry budget is spent, no further retry — one operator alert instead', async () => {
    const task = providerFailureTask({ retryOf: 'task-1712', retryAttempt: 2 });
    const providerTransientRetry = vi.fn().mockResolvedValue(undefined);
    const providerTransientAlert = vi.fn().mockResolvedValue(undefined);
    const deps = makeLifecycleDeps({
      monitor: { unregisterAgent: vi.fn(), getAgentEvents: vi.fn().mockReturnValue(eventsWithProviderError()) },
      auditLogPath,
      providerTransientRetry,
      providerTransientAlert,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    expect(deps.taskStore.terminateTask).toHaveBeenCalledWith('task-1712', expect.objectContaining({ reason: 'provider_transient' }));
    expect(providerTransientRetry).not.toHaveBeenCalled();
    expect(providerTransientAlert).toHaveBeenCalledWith(expect.objectContaining({
      failedTaskId: 'task-1712',
      originalTaskId: 'task-1712',
      attempts: 2,
    }));

    const rows = await readAuditRows(auditLogPath);
    expect(rows.some((r) => r.type === 'task.reclassifiedFailed')).toBe(true);
    expect(rows.some((r) => r.type === 'task.retrySpawned')).toBe(false);
    // Durable exhaustion record survives even when no dashboard sees the broadcast.
    expect(rows.find((r) => r.type === 'task.retryExhausted')).toMatchObject({
      taskId: 'task-1712',
      originalTaskId: 'task-1712',
      attempts: 2,
    });
  });

  test('AC2: a retry that does real work takes the normal completed path — no reclassify/retry/alert', async () => {
    // A retry-lineage task (retryAttempt set) that makes ≥1 tool call must
    // complete normally: the guard short-circuits on tool activity before it
    // ever consults the retry budget.
    const task = providerFailureTask({ retryOf: 'task-1712', retryAttempt: 1 });
    const providerTransientRetry = vi.fn();
    const providerTransientAlert = vi.fn();
    const deps = makeLifecycleDeps({
      monitor: {
        unregisterAgent: vi.fn(),
        getAgentEvents: vi.fn().mockReturnValue([
          { type: 'tool_use', sessionId: SID, toolName: 'Bash' },
          { type: 'stop', sessionId: SID, lastMessage: 'Filed 2 issues, all green' },
        ]),
      },
      auditLogPath,
      providerTransientRetry,
      providerTransientAlert,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-1712');
    expect(deps.taskStore.terminateTask).not.toHaveBeenCalled();
    expect(providerTransientRetry).not.toHaveBeenCalled();
    expect(providerTransientAlert).not.toHaveBeenCalled();
  });

  test('AC3: a run with ≥1 tool call but an error-mentioning final message is NOT reclassified', async () => {
    const task = providerFailureTask();
    const providerTransientRetry = vi.fn();
    const deps = makeLifecycleDeps({
      monitor: {
        unregisterAgent: vi.fn(),
        getAgentEvents: vi.fn().mockReturnValue([
          { type: 'tool_use', sessionId: SID, toolName: 'Bash' },
          { type: 'stop', sessionId: SID, lastMessage: 'Hit a 500 mid-run but recovered and filed 3 issues' },
        ]),
      },
      auditLogPath,
      providerTransientRetry,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-1712');
    expect(deps.taskStore.terminateTask).not.toHaveBeenCalled();
    expect(providerTransientRetry).not.toHaveBeenCalled();
  });

  test('a non-schedule provider failure is reclassified but never auto-retried or alerted', async () => {
    const task = providerFailureTask({ provenance: { kind: 'manual', sourceId: 'api' } });
    const providerTransientRetry = vi.fn();
    const providerTransientAlert = vi.fn();
    const deps = makeLifecycleDeps({
      monitor: { unregisterAgent: vi.fn(), getAgentEvents: vi.fn().mockReturnValue(eventsWithProviderError()) },
      auditLogPath,
      providerTransientRetry,
      providerTransientAlert,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    expect(deps.taskStore.terminateTask).toHaveBeenCalledWith('task-1712', expect.objectContaining({ reason: 'provider_transient' }));
    expect(providerTransientRetry).not.toHaveBeenCalled();
    expect(providerTransientAlert).not.toHaveBeenCalled();
  });

  test('an already-terminated task acked to completed is not reclassified', async () => {
    const task = providerFailureTask({ status: 'terminated' });
    const deps = makeLifecycleDeps({
      monitor: { unregisterAgent: vi.fn(), getAgentEvents: vi.fn().mockReturnValue(eventsWithProviderError()) },
      auditLogPath,
    });
    (deps.taskStore.getTask as ReturnType<typeof vi.fn>).mockReturnValue(task);

    await completeTask('task-1712', deps);

    expect(deps.taskStore.completeTask).toHaveBeenCalledWith('task-1712');
    expect(deps.taskStore.terminateTask).not.toHaveBeenCalled();
  });
});

describe('promotePendingTasks: a promoted task is shown as starting', () => {
  beforeEach(() => {
    mockGetProjectId.mockResolvedValue('project');
  });

  test('from before the adapter boots until the agent is registered', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'fix it', cwd: '/workspace/project' });
    taskStore.pendTask(task.id);
    const adapter = createMockAdapter(taskStore);
    const deps = createPromotionDeps(taskStore, adapter);
    const startingAtBroadcast: number[] = [];
    deps.lifecycleDeps.requestSnapshotBroadcast = () => {
      startingAtBroadcast.push(taskStore.viewStartingLaunches().size);
    };
    const launch = vi.mocked(adapter.launch).getMockImplementation()!;
    let seenAtBoot: number[] = [];
    vi.mocked(adapter.launch).mockImplementation(async (...args) => {
      seenAtBoot = [...startingAtBroadcast];
      return launch(...args);
    });

    await promotePendingTasks(deps);

    expect(seenAtBoot).toEqual([1]);
    expect(startingAtBroadcast).toEqual([1, 0]);
  });

  test('knows its session before the task does, and stops being shown when the launch fails', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'fix it', cwd: '/workspace/project' });
    taskStore.pendTask(task.id);
    const adapter = createMockAdapter(taskStore);
    const deps = createPromotionDeps(taskStore, adapter);
    const startingAtBroadcast: number[] = [];
    deps.lifecycleDeps.requestSnapshotBroadcast = () => {
      startingAtBroadcast.push(taskStore.viewStartingLaunches().size);
    };
    let sessionWhileBooting: string | undefined;
    vi.mocked(adapter.launch).mockImplementation(async (taskId, _prompt, _cwd, _resume, options) => {
      options?.onSessionCreated?.('kookr-early');
      sessionWhileBooting = taskStore.viewStartingLaunches().get(taskId)?.sessionId;
      throw new Error('boot failed');
    });

    await promotePendingTasks(deps);

    expect(sessionWhileBooting).toBe('kookr-early');
    expect(startingAtBroadcast[0]).toBe(1);
    expect(startingAtBroadcast.at(-1)).toBe(0);
  });
});
