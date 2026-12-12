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
import { ClaudeAccountQuotaStore } from './claude-account-quota-store.js';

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

  const quota = new ClaudeAccountQuotaStore();
  const clock = { now: Date.UTC(2026, 11, 9, 10, 0, 0) };
  const failover = createClaudeAccountFailover({
    quota,
    now: () => clock.now,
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
    quota,
    clock,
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
    expect(h.metadata()?.claudeFailover).toMatchObject({ tried: ['host', 'pro'] });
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

  describe('per-account quota state and moving back', () => {
    const HOUR = 3_600_000;

    test('a usage limit marks the account out of quota for the default 5 hours', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit', 'limit reached'));
      await h.pass();
      expect(h.quota.isOutOfQuota('host', h.clock.now + 4 * HOUR)).toBe(true);
      expect(h.quota.isOutOfQuota('host', h.clock.now + 5 * HOUR + 1)).toBe(false);
    });

    test('an account marked out of quota is not a target', async () => {
      const h = harness(['pro', 'team']);
      h.quota.markOutOfQuota('pro', h.clock.now + 2 * HOUR, h.clock.now);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['team']);
    });

    test('when every listed account is out the task is left where it is', async () => {
      const h = harness(['pro']);
      h.quota.markOutOfQuota('pro', h.clock.now + 2 * HOUR, h.clock.now);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      expect(h.switchSpy).not.toHaveBeenCalled();
    });

    test('does nothing while the list is empty, not even the quota mark', async () => {
      const h = harness([]);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      expect(h.quota.isOutOfQuota('host', h.clock.now)).toBe(false);
    });

    test('a task stopped on a limit is moved back to the account it left once that account has reset', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass(); // host -> pro; host held for 5 hours
      expect(h.metadata()?.claudeFailover?.reclaim?.account).toBe('host');
      h.pause('kookr-1', stopFailure('rate_limit')); // pro runs out too; nothing untried is left
      h.switchSpy.mockClear();

      h.clock.now += 4 * HOUR;
      await h.pass();
      expect(h.switchSpy).not.toHaveBeenCalled(); // host is still out

      h.clock.now += 2 * HOUR; // host has reset
      const back = await h.pass();

      expect(back.switched).toEqual([{ taskId: h.taskId, from: 'pro', to: 'host', outcome: 'relaunched', reclaim: true }]);
      expect(h.switchSpy.mock.calls[0]?.[2]).toEqual({ actor: { source: 'auto-failover-reclaim' } });
      expect(h.metadata()?.claudeAccount).toBe('host');
      expect(h.metadata()?.claudeFailover).toEqual({ tried: ['host'] });
      expect(h.audit().map((r) => r.actor)).toEqual([{ source: 'auto-failover' }, { source: 'auto-failover-reclaim' }]);

      h.switchSpy.mockClear();
      await h.pass();
      expect(h.switchSpy).not.toHaveBeenCalled();
    });

    test('a task running fine on the second account is not restarted when the first one returns', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      h.switchSpy.mockClear();
      h.clock.now += 6 * HOUR;

      await h.pass();

      expect(h.switchSpy).not.toHaveBeenCalled();
      expect(h.metadata()?.claudeAccount).toBe('pro');
    });

    test('a task on an account that is itself out of quota is moved back', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      h.switchSpy.mockClear();
      h.clock.now += 6 * HOUR;
      h.quota.markOutOfQuota('pro', h.clock.now + HOUR, h.clock.now); // other tasks ran pro dry

      await h.pass();

      expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['host']);
    });

    test('it stays on the second account while the first is out of quota again', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      h.pause('kookr-1', stopFailure('rate_limit'));
      h.switchSpy.mockClear();
      h.clock.now += 6 * HOUR;
      h.quota.markOutOfQuota('host', h.clock.now + HOUR, h.clock.now); // another task hit host's limit again

      await h.pass();

      expect(h.switchSpy).not.toHaveBeenCalled();
    });

    test('a successful test that clears the mark lets the task go back early', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      h.pause('kookr-1', stopFailure('rate_limit'));
      h.switchSpy.mockClear();
      h.clock.now += HOUR;
      await h.pass();
      expect(h.switchSpy).not.toHaveBeenCalled(); // the hold's end is 4 hours out

      h.quota.clear('host');
      await h.pass();

      expect(h.switchSpy.mock.calls.map((c) => c[1])).toEqual(['host']);
    });

    test('a failed move back turns auto-recovery off instead of retrying every tick', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass();
      h.pause('kookr-1', stopFailure('rate_limit'));
      h.clock.now += 6 * HOUR;
      h.switchSpy.mockRejectedValueOnce(new Error('boom'));

      const back = await h.pass();

      expect(back.failed).toHaveLength(1);
      expect(h.metadata()?.claudeFailover?.autoRecoveryOff).toBe(true);
      expect(h.metadata()?.claudeFailover?.reclaim).toBeUndefined();
    });

    test('a task whose forward move failed is never moved back, though its move-back note remains', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      h.switchSpy.mockRejectedValueOnce(new Error('no slot'));
      await h.pass();
      expect(h.metadata()?.claudeFailover).toMatchObject({ autoRecoveryOff: true, reclaim: { account: 'host' } });
      h.taskStore.setClaudeAccount(h.taskId, 'pro');
      h.pause('kookr-0');
      h.switchSpy.mockClear();
      h.clock.now += 6 * HOUR;
      h.quota.markOutOfQuota('pro', h.clock.now + HOUR, h.clock.now);

      await h.pass();

      expect(h.switchSpy).not.toHaveBeenCalled();
    });

    test('a task is not moved forward and back in the same pass', async () => {
      const h = harness(['pro', 'team']);
      h.taskStore.recordClaudeFailover(h.taskId, { tried: ['team', 'host'], reclaim: { account: 'team', after: new Date(h.clock.now).toISOString() } });
      h.pause('kookr-0', stopFailure('rate_limit'));

      const result = await h.pass();

      expect(result.switched.map((m) => m.to)).toEqual(['pro']);
    });

    test('after a move back the next failover remembers where to go back to again', async () => {
      const h = harness(['pro']);
      h.pause('kookr-0', stopFailure('rate_limit'));
      await h.pass(); // host -> pro (session kookr-1)
      h.pause('kookr-1', stopFailure('rate_limit'));
      h.clock.now += 6 * HOUR;
      await h.pass(); // pro limited (held 5h), host back: pro -> host (session kookr-2)
      expect(h.metadata()?.claudeAccount).toBe('host');
      expect(h.quota.isOutOfQuota('pro', h.clock.now)).toBe(true);
      h.clock.now += 6 * HOUR; // pro has reset too
      h.pause('kookr-2', stopFailure('rate_limit'));

      await h.pass(); // host limited again: host -> pro

      expect(h.metadata()?.claudeAccount).toBe('pro');
      expect(h.metadata()?.claudeFailover?.reclaim?.account).toBe('host');
    });

    test('the same stopped agent does not push the hold forward on every tick', async () => {
      const h = harness(['pro']);
      h.quota.markOutOfQuota('pro', h.clock.now + 24 * HOUR, h.clock.now); // nowhere to go: the task stays paused
      h.pause('kookr-0', stopFailure('rate_limit', "You've hit your limit"));
      await h.pass();
      const first = h.quota.snapshot().accounts.host!.until;
      h.clock.now += 6 * HOUR; // the hold is over, but the old stop_failure is still the newest event

      await h.pass();

      expect(h.quota.snapshot().accounts.host!.until).toBe(first);
      expect(h.quota.isOutOfQuota('host', h.clock.now)).toBe(false);
    });

    test('hitting the same generic limit message on the second account still marks that account out of quota', async () => {
      const h = harness(['pro', 'team']);
      const genericLimit = stopFailure('rate_limit', "You've hit your limit");
      h.pause('kookr-0', genericLimit);
      await h.pass(); // host -> pro (session kookr-1)
      expect(h.quota.isOutOfQuota('host', h.clock.now)).toBe(true);
      expect(h.quota.isOutOfQuota('pro', h.clock.now)).toBe(false);

      // Same task, new session on `pro`, identical stop_failure payload with no hookLineId/turnId.
      h.pause('kookr-1', genericLimit);
      await h.pass(); // pro -> team
      expect(h.quota.isOutOfQuota('pro', h.clock.now)).toBe(true);
      expect(h.metadata()?.claudeAccount).toBe('team');
    });

    test('a task whose first account was removed forgets the move back', async () => {
      const h = harness(['pro'], { accounts: ['pro'] });
      h.taskStore.setClaudeAccount(h.taskId, 'pro');
      h.taskStore.recordClaudeFailover(h.taskId, { tried: ['gone', 'pro'], reclaim: { account: 'gone', after: new Date(h.clock.now - HOUR).toISOString() } });

      await h.pass();

      expect(h.switchSpy).not.toHaveBeenCalled();
      expect(h.metadata()?.claudeFailover?.reclaim).toBeUndefined();
    });
  });
});
