import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TaskStore, type Task } from '../core/tasks.js';
import { Monitor } from '../core/monitor.js';
import { AttentionQueue } from '../core/attention-queue.js';
import type { AgentEvent } from '../core/agent-events.js';
import { classifyProviderPause } from '../core/provider-pause.js';
import { emptyClaudeAccountRegistry, withAccount } from '../core/claude-accounts.js';
import { switchClaudeAccount } from './use-cases/switch-claude-account.js';
import { createClaudeAccountFailover } from './claude-account-failover.js';

const TOKEN = (c: string) => 'sk-ant-oat01-' + c.repeat(40);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function stopFailure(error: string, lastMessage = ''): AgentEvent {
  return { type: 'stop_failure', sessionId: 'claude-conv', error, lastMessage };
}

/**
 * The real task store and the real switch use case, with a fake agent: events
 * are served per session id, and "promotion" starts the relaunched session the
 * way the real one does (a new session on the task).
 */
function harness(
  order: string[] | undefined,
  opts: { promote?: boolean; accounts?: string[]; agentType?: 'claude-code' | 'grok-build' } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-failover-'));
  dirs.push(dir);
  const auditLogPath = join(dir, 'audit.jsonl');
  const taskStore = new TaskStore();
  const monitor = new Monitor(taskStore, new AttentionQueue());
  let registry = emptyClaudeAccountRegistry();
  for (const name of opts.accounts ?? ['pro', 'team']) registry = withAccount(registry, name, TOKEN(name[0]!));
  const events = new Map<string, AgentEvent[]>();
  let launches = 0;

  const startSession = (taskId: string, tmuxSession: string) => {
    taskStore.addSession(taskId, { tmuxSession, agentType: opts.agentType ?? 'claude-code', cwd: '/repo-wt', createdAt: new Date() });
    taskStore.updateSession(taskId, tmuxSession, { claudeSessionId: `conv-${tmuxSession}` });
  };
  const task = taskStore.createTask({ prompt: 'Fix the flaky test', cwd: '/repo', agentType: opts.agentType ?? 'claude-code' });
  startSession(task.id, 'kookr-0');

  const switchSpy = vi.fn((taskId: string, account: string, o: { actor: { source: string } }) =>
    switchClaudeAccount(
      {
        taskStore,
        loadClaudeAccounts: () => registry,
        getLifecycleDeps: () => ({
          adapter: { stop: vi.fn(async () => undefined) },
          monitor,
          taskStore,
          hookWatcher: { stop: vi.fn() },
          watchdog: { unregisterAgent: vi.fn() },
        } as never),
        tryPromotePending: async () => {
          if (opts.promote === false) return;
          launches += 1;
          startSession(taskId, `kookr-${launches}`);
        },
        auditLogPath,
      },
      taskId,
      account,
      o,
    ));

  const failover = createClaudeAccountFailover({
    taskStore,
    getFailoverOrder: () => order,
    loadClaudeAccounts: () => registry,
    switchClaudeAccount: switchSpy,
  });
  const evidence = (t: Task) => {
    const session = t.sessions[t.sessions.length - 1]?.tmuxSession;
    return { events: events.get(session ?? '') ?? [] };
  };
  const addTask = (session: string): string => {
    const extra = taskStore.createTask({ prompt: 'Another task', cwd: '/repo', agentType: 'claude-code' });
    startSession(extra.id, session);
    return extra.id;
  };
  return {
    addTask,
    taskId: task.id,
    taskStore,
    switchSpy,
    pass: () => failover.runPass(evidence),
    pause: (session: string, ...evs: AgentEvent[]) => events.set(session, evs),
    audit: () => (existsSync(auditLogPath)
      ? readFileSync(auditLogPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      : []),
    metadata: () => taskStore.getTask(task.id)?.metadata,
  };
}

describe('automatic Claude account failover', () => {
  test('a first-party rate_limit stop_failure moves the task to the next listed account and audits it', async () => {
    const h = harness(['pro', 'team']);
    h.pause('kookr-0', stopFailure('rate_limit', "You've hit your 5-hour limit"));

    const result = await h.pass();

    expect(result.switched).toEqual([{ taskId: h.taskId, from: 'host', to: 'pro', outcome: 'relaunched' }]);
    expect(h.metadata()?.claudeAccount).toBe('pro');
    expect(h.metadata()?.claudeFailover).toEqual({ tried: ['host', 'pro'] });
    expect(h.taskStore.getTask(h.taskId)?.status).toBe('inProgress');
    expect(h.audit()).toEqual([
      expect.objectContaining({
        type: 'task.claudeAccountSwitch',
        actor: { source: 'auto-failover' },
        taskId: h.taskId,
        account: 'pro',
        from: 'host',
        outcome: 'relaunched',
      }),
    ]);
  });

  test('the relaunched session is not paused, so a second tick leaves the task alone', async () => {
    const h = harness(['pro', 'team']);
    h.pause('kookr-0', stopFailure('quota_exceeded'));
    await h.pass();
    h.switchSpy.mockClear();

    const second = await h.pass();

    expect(second.switched).toEqual([]);
    expect(h.switchSpy).not.toHaveBeenCalled();
  });

  test('a task waiting for a slot is not switched again on its old session stop_failure', async () => {
    const h = harness(['pro', 'team'], { promote: false });
    h.pause('kookr-0', stopFailure('rate_limit'));

    const first = await h.pass();
    expect(first.switched).toEqual([{ taskId: h.taskId, from: 'host', to: 'pro', outcome: 'queued' }]);
    expect(h.taskStore.getTask(h.taskId)?.status).toBe('pending');
    h.switchSpy.mockClear();

    await h.pass();
    await h.pass();

    expect(h.switchSpy).not.toHaveBeenCalled();
    expect(h.metadata()?.claudeAccount).toBe('pro');
  });

  test('walks the list one untried account at a time and stops when every account was tried', async () => {
    const h = harness(['pro', 'team']);
    h.pause('kookr-0', stopFailure('rate_limit'));
    await h.pass(); // host -> pro, new session kookr-1
    h.pause('kookr-1', stopFailure('rate_limit_error'));
    await h.pass(); // pro -> team, new session kookr-2
    h.pause('kookr-2', stopFailure('rate_limit'));

    const last = await h.pass(); // nothing left to try

    expect(last.switched).toEqual([]);
    expect(h.metadata()?.claudeAccount).toBe('team');
    expect(h.metadata()?.claudeFailover?.tried).toEqual(['host', 'pro', 'team']);
    expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['pro', 'team']);
  });

  test('with no list configured (the default) the switch is never called', async () => {
    for (const order of [undefined, []]) {
      const h = harness(order);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      expect(h.switchSpy).not.toHaveBeenCalled();
      expect(h.metadata()?.claudeAccount).toBeUndefined();
    }
  });

  test.each([
    ['billing error', stopFailure('billing_error', 'Credit balance is too low')],
    ['sign-in failure', stopFailure('authentication_failed')],
    ['a message that only reads like a limit', stopFailure('unknown', "You've hit your usage limit (rate limit)")],
    ['an error event with limit wording', { type: 'error', message: 'rate limit exceeded', sessionId: 's' } as AgentEvent],
  ])('does not switch for %s', async (_name, event) => {
    const h = harness(['pro']);
    h.pause('kookr-0', event);
    expect(classifyProviderPause({ events: [event] }).paused).toBe(true); // it IS a provider pause
    await h.pass();
    expect(h.switchSpy).not.toHaveBeenCalled();
  });

  test('a switch error turns auto-recovery off for the task and it is never retried', async () => {
    const h = harness(['pro', 'team']);
    // No recorded conversation: the switch refuses (not_resumable).
    h.taskStore.updateSession(h.taskId, 'kookr-0', { claudeSessionId: undefined });
    h.pause('kookr-0', stopFailure('rate_limit'));

    const first = await h.pass();

    expect(first.failed).toHaveLength(1);
    expect(h.metadata()?.claudeFailover).toMatchObject({ autoRecoveryOff: true });
    h.switchSpy.mockClear();
    await h.pass();
    expect(h.switchSpy).not.toHaveBeenCalled();
  });

  test('a switch that throws also turns auto-recovery off', async () => {
    const h = harness(['pro']);
    h.pause('kookr-0', stopFailure('rate_limit'));
    h.switchSpy.mockRejectedValueOnce(new Error('disk full'));

    const result = await h.pass();

    expect(result.failed).toEqual([{ taskId: h.taskId, to: 'pro', error: 'disk full' }]);
    expect(h.metadata()?.claudeFailover?.autoRecoveryOff).toBe(true);
  });

  test('a listed name that is not registered is skipped instead of failing the task', async () => {
    const h = harness(['typo', 'pro']);
    h.pause('kookr-0', stopFailure('rate_limit'));

    await h.pass();

    expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['pro']);
    expect(h.metadata()?.claudeFailover?.autoRecoveryOff).toBeUndefined();
  });

  test('a task pinned to a listed account is moved off it, never back onto it', async () => {
    const h = harness(['pro', 'team']);
    h.taskStore.setClaudeAccount(h.taskId, 'pro');
    h.pause('kookr-0', stopFailure('rate_limit'));

    await h.pass();

    expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['team']);
  });

  test('a limit the agent already worked through is not acted on', async () => {
    const h = harness(['pro']);
    h.pause(
      'kookr-0',
      stopFailure('rate_limit'),
      { type: 'tool_use', sessionId: 'claude-conv', toolName: 'Bash' },
    );

    await h.pass();

    expect(h.switchSpy).not.toHaveBeenCalled();
  });

  test('a task that does not run Claude Code is left alone, even with a rate_limit stop_failure', async () => {
    const h = harness(['pro'], { agentType: 'grok-build' });
    h.pause('kookr-0', stopFailure('rate_limit'));

    await h.pass();

    expect(h.switchSpy).not.toHaveBeenCalled();
    expect(h.metadata()?.claudeFailover).toBeUndefined();
    expect(h.audit()).toEqual([]);
  });

  test('moves at most three tasks per pass and the rest on the next one', async () => {
    const h = harness(['pro', 'team']);
    const ids = [h.taskId];
    for (let i = 1; i < 5; i += 1) ids.push(h.addTask(`kookr-t${i}`));
    for (const session of ['kookr-0', 'kookr-t1', 'kookr-t2', 'kookr-t3', 'kookr-t4']) {
      h.pause(session, stopFailure('rate_limit'));
    }

    const first = await h.pass();
    expect(first.switched).toHaveLength(3);
    const second = await h.pass();
    expect(second.switched).toHaveLength(2);
    expect(h.switchSpy).toHaveBeenCalledTimes(5);
  });
});
