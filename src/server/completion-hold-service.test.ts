import { describe, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttentionQueue } from '../core/attention-queue.js';
import { Monitor } from '../core/monitor.js';
import { ReapWarningCoordinator } from '../core/reap-warning-coordinator.js';
import { TaskStore } from '../core/tasks.js';
import { CompletionHoldService } from './completion-hold-service.js';
import { AnomalyHandler } from './ws-handlers/anomaly-handler.js';
import { LifecycleHandler } from './ws-handlers/lifecycle-handler.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';

function makeRunningTask(taskStore: TaskStore, sessionId = 'sess-1') {
  const task = taskStore.createTask({ prompt: 'do work', cwd: '/tmp/repo' });
  taskStore.addSession(task.id, {
    tmuxSession: sessionId,
    agentType: 'claude-code',
    cwd: '/tmp/repo',
    createdAt: new Date(),
  });
  return taskStore.getTask(task.id)!;
}

describe('CompletionHoldService & WS integration', () => {
  test('explicit revert clears signals, clears all 3 coordinators with incomplete reason, preserves ask_user_question, and logs slim feedback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-hold-svc-'));
    try {
      const taskStore = new TaskStore();
      const task = makeRunningTask(taskStore, 's-1');
      taskStore.setPendingSignal(task.id, {
        kind: 'completion_ready',
        raisedAt: '2026-12-29T10:00:00.000Z',
        source: 'http',
      });
      const queue = new AttentionQueue({ taskIdFor: (id) => taskStore.findTaskBySession(id)?.id ?? null });
      const monitor = new Monitor(taskStore, queue);
      monitor.registerAgent('s-1');
      monitor.processEvents('s-1', [{ type: 'user_prompt', sessionId: 's-1', prompt: 'go', eventSeq: 1 }]);
      monitor.processEvents('s-1', [{ type: 'stop', sessionId: 's-1', lastMessage: 'All done.', eventSeq: 2 }]);
      queue.enqueue('s-1', {
        agentId: 's-1',
        type: 'needs_input',
        subType: 'ask_user_question',
        severity: 'warning',
        explanation: 'Which branch?',
        detectedAt: new Date(),
      });

      const faa = new ReapWarningCoordinator();
      const ttl = new ReapWarningCoordinator();
      const hung = new ReapWarningCoordinator();
      faa.advance({ taskId: task.id, agentId: 's-1', silentForMs: 1000, now: 1000, graceMs: 60_000 });
      ttl.advance({ taskId: task.id, agentId: 's-1', silentForMs: 1000, now: 1000, graceMs: 60_000 });
      hung.advance({ taskId: task.id, agentId: 's-1', silentForMs: 1000, now: 1000, graceMs: 60_000 });

      const appended: unknown[] = [];
      const broadcastTaskUpdate = vi.fn();
      const auditLogPath = join(dir, 'audit.jsonl');
      const svc = new CompletionHoldService({
        taskStore,
        monitor,
        attentionQueue: queue,
        getLongRunningJobReclaimCapMs: () => 12 * 60 * 60 * 1000,
        faaAckReapWarningCoordinator: faa,
        hungSuspectTtlReapWarningCoordinator: ttl,
        reapWarningCoordinator: hung,
        auditLogPath,
        supervisorFeedbackCaseStore: {
          append: async (rec) => {
            appended.push(rec);
          },
        },
        broadcastTaskUpdate,
        now: () => Date.parse('2026-12-29T11:00:00.000Z'),
      });

      const res = svc.markTaskIncomplete(task.id, { reason: 'missing docs', actor: 'operator:ui' });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.revertCount).toBe(1);
      expect(res.hold.effectiveExpiresAt).toBe('2026-12-29T23:00:00.000Z');
      expect('pendingAgentNotice' in res.hold).toBe(false);
      expect('fromSnooze' in res.hold).toBe(false);

      const updated = taskStore.getTask(task.id)!;
      expect(updated.pendingSignal).toBeUndefined();
      expect(updated.finishedSignalAt).toBeUndefined();
      expect(updated.newWorkRequestedAt).toBe('2026-12-29T11:00:00.000Z');
      expect(updated.revertedCompletionSignalId).toBeTruthy();
      expect(updated.completionRevertCount).toBe(1);
      expect(updated.completionHold?.pendingAgentNotice).toBe(true);

      // All 3 coordinators cleared with reason 'incomplete'.
      expect(faa.getMetrics().clearedIncompleteTotal).toBe(1);
      expect(ttl.getMetrics().clearedIncompleteTotal).toBe(1);
      expect(hung.getMetrics().clearedIncompleteTotal).toBe(1);
      // AskUserQuestion finding stays intact.
      expect(queue.peek('s-1')?.subType).toBe('ask_user_question');
      expect(broadcastTaskUpdate).toHaveBeenCalledWith(task.id);

      // Duplicate same-turn click is idempotent.
      const dup = svc.markTaskIncomplete(task.id, { actor: 'operator:ui' });
      expect(dup.ok && dup.isDuplicateSameTurn).toBe(true);
      expect(taskStore.getTask(task.id)?.completionRevertCount).toBe(1);

      await new Promise((r) => setTimeout(r, 30));
      expect(appended).toHaveLength(1);
      expect(appended[0]).toMatchObject({
        kind: 'false_completion',
        taskId: task.id,
        source: 'both',
        revertCount: 1,
        pendingSignalSource: 'http',
        userReason: 'missing docs',
        snapshot: {},
      });

      const auditLine = JSON.parse(readFileSync(auditLogPath, 'utf8').trim());
      expect(auditLine).toMatchObject({
        type: 'task.completionReverted',
        taskId: task.id,
        fromSnooze: false,
        revertCount: 1,
      });

      // Rejected disk append must not cause unhandled rejection.
      const warn = vi.fn();
      const failingSvc = new CompletionHoldService({
        taskStore,
        monitor,
        attentionQueue: queue,
        getLongRunningJobReclaimCapMs: () => 12 * 60 * 60 * 1000,
        supervisorFeedbackCaseStore: {
          append: () => Promise.reject(new Error('disk full')),
        },
        warn,
        now: () => Date.parse('2026-12-29T12:00:00.000Z'),
      });
      const res2 = failingSvc.markTaskIncomplete(task.id, { reason: 'retry' });
      // Same turn was already held; trigger a new explicit turn to exercise append().
      monitor.processEvents('s-1', [{ type: 'user_prompt', sessionId: 's-1', prompt: 'more', eventSeq: 3 }]);
      monitor.processEvents('s-1', [{ type: 'stop', sessionId: 's-1', lastMessage: 'Done again.', eventSeq: 4 }]);
      const res3 = failingSvc.markTaskIncomplete(task.id, { reason: 'still broken' });
      expect(res2.ok).toBe(true);
      expect(res3.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(warn).toHaveBeenCalled();

      // clearCompletionHold works on open/pending/inProgress and is a no-op on terminal.
      taskStore.reopenTask(task.id); // inProgress -> open preserves hold
      expect(taskStore.getTask(task.id)?.completionHold).toBeDefined();
      expect(failingSvc.clearCompletionHold(task.id)).toMatchObject({ ok: true, cleared: true });
      expect(taskStore.getTask(task.id)?.completionHold).toBeUndefined();
      expect(taskStore.getTask(task.id)?.revertedCompletionSignalId).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AnomalyHandler snooze places fromSnooze hold first, downgrades to task snooze, and avoids ghost snooze on SharedTask', async () => {
    const taskStore = new TaskStore();
    const task = makeRunningTask(taskStore, 's-2');
    const queue = new AttentionQueue({ taskIdFor: (id) => taskStore.findTaskBySession(id)?.id ?? null });
    const monitor = new Monitor(taskStore, queue);
    monitor.registerAgent('s-2');
    monitor.processEvents('s-2', [{ type: 'user_prompt', sessionId: 's-2', prompt: 'go', eventSeq: 1 }]);
    monitor.processEvents('s-2', [{ type: 'stop', sessionId: 's-2', lastMessage: 'Finished.', eventSeq: 2 }]);
    queue.enqueue('s-2', {
      agentId: 's-2',
      type: 'needs_input',
      severity: 'warning',
      explanation: 'done',
      detectedAt: new Date(),
    });
    const svc = new CompletionHoldService({
      taskStore,
      monitor,
      attentionQueue: queue,
      getLongRunningJobReclaimCapMs: () => 12 * 60 * 60 * 1000,
    });
    const sent: unknown[] = [];
    const handler = new AnomalyHandler({
      send: (msg) => sent.push(msg),
      adapter: {} as AgentAdapter,
      taskStore,
      monitor,
      queue,
      completionHoldService: svc,
    });

    await handler.handle({
      type: 'snooze',
      agentId: 's-2',
      taskId: task.id,
      durationMs: 24 * 60 * 60 * 1000,
    }, async () => {});

    // Hold placed (clamped to 12h), fromSnooze did not increment revert count.
    const held = taskStore.getTask(task.id)!;
    expect(held.completionHold?.fromSnooze).toBe(true);
    expect(held.completionRevertCount ?? 0).toBe(0);
    // Snooze downgraded to kind:'task' with suppressCompletionAnomaly; completion re-enqueue cannot wake or attach.
    const snoozed = queue.getSnoozed()[0]!;
    expect(snoozed.kind).toBe('task');
    expect(snoozed.anomaly).toBeUndefined();
    expect(snoozed.suppressCompletionAnomaly).toBe(true);

    queue.enqueue('s-2', {
      agentId: 's-2',
      type: 'needs_input',
      severity: 'warning',
      explanation: 'still looks done',
      detectedAt: new Date(),
    });
    expect(queue.peek('s-2')).toBeNull();
    expect(queue.getSnoozed()[0]?.anomaly).toBeUndefined();

    // SharedTask snooze fails closed with no ghost snooze.
    await handler.handle({
      type: 'snooze',
      agentId: 's-shared',
      taskId: 'shared:peer:1',
      durationMs: 60_000,
    }, async () => {});
    expect(queue.getSnoozed().some((s) => s.agentId === 's-shared')).toBe(false);
    expect(sent.length).toBeGreaterThan(0);
  });

  test('LifecycleHandler dismissAgentSignal routes active completion_ready to CompletionHoldService only', async () => {
    const taskStore = new TaskStore();
    const active = makeRunningTask(taskStore, 's-3');
    taskStore.setPendingSignal(active.id, { kind: 'completion_ready', raisedAt: new Date().toISOString() });
    const orphan = taskStore.createTask({ prompt: 'pending orphan', cwd: '/tmp/repo' });
    taskStore.pendTask(orphan.id);
    taskStore.setPendingSignal(orphan.id, { kind: 'completion_ready', raisedAt: new Date().toISOString() });

    const queue = new AttentionQueue({ taskIdFor: (id) => taskStore.findTaskBySession(id)?.id ?? null });
    const monitor = new Monitor(taskStore, queue);
    monitor.registerAgent('s-3');
    const svc = new CompletionHoldService({
      taskStore,
      monitor,
      attentionQueue: queue,
      getLongRunningJobReclaimCapMs: () => 12 * 60 * 60 * 1000,
    });
    const handler = new LifecycleHandler({
      send: () => {},
      taskStore,
      monitor,
      queue,
      getLifecycleDeps: () => ({ adapter: { stop: async () => {} }, monitor, taskStore }),
      tryPromotePending: async () => {},
      completionHoldService: svc,
    });

    await handler.handle({ type: 'dismissAgentSignal', taskId: active.id });
    expect(taskStore.getTask(active.id)?.completionHold).toBeDefined();
    expect(taskStore.getTask(active.id)?.completionRevertCount).toBe(1);

    await handler.handle({ type: 'dismissAgentSignal', taskId: orphan.id });
    expect(taskStore.getTask(orphan.id)?.pendingSignal).toBeUndefined();
    expect(taskStore.getTask(orphan.id)?.completionHold).toBeUndefined();
  });

  test('snoozing a new completed turn on an already-held task advances revertedCompletionSignalId without bumping revertCount (#4718)', () => {
    const taskStore = new TaskStore();
    const task = makeRunningTask(taskStore, 's-4');
    const queue = new AttentionQueue({ taskIdFor: (id) => taskStore.findTaskBySession(id)?.id ?? null });
    const monitor = new Monitor(taskStore, queue);
    monitor.registerAgent('s-4');
    monitor.processEvents('s-4', [{ type: 'user_prompt', sessionId: 's-4', prompt: 'go', eventSeq: 1 }]);
    monitor.processEvents('s-4', [{ type: 'stop', sessionId: 's-4', lastMessage: 'First done.', eventSeq: 2 }]);

    const svc = new CompletionHoldService({
      taskStore,
      monitor,
      attentionQueue: queue,
      getLongRunningJobReclaimCapMs: () => 12 * 60 * 60 * 1000,
      now: () => Date.parse('2026-12-29T11:00:00.000Z'),
    });

    const first = svc.markTaskIncomplete(task.id, { reason: 'not ready' });
    expect(first.ok).toBe(true);
    const firstSig = taskStore.getTask(task.id)?.revertedCompletionSignalId;
    expect(firstSig).toBeTruthy();
    expect(taskStore.getTask(task.id)?.completionRevertCount).toBe(1);

    // Agent finishes a second turn while the explicit hold is still active.
    monitor.processEvents('s-4', [{ type: 'user_prompt', sessionId: 's-4', prompt: 'continue', eventSeq: 3 }]);
    monitor.processEvents('s-4', [{ type: 'stop', sessionId: 's-4', lastMessage: 'Second done.', eventSeq: 4 }]);

    const snoozed = svc.markTaskIncomplete(task.id, {
      fromSnooze: true,
      holdDurationMs: 60 * 60 * 1000,
      skipQueueRemove: true,
    });
    expect(snoozed.ok).toBe(true);
    if (!snoozed.ok) return;
    expect(snoozed.isDuplicateSameTurn).toBe(false);
    const updated = taskStore.getTask(task.id)!;
    expect(updated.revertedCompletionSignalId).toBeTruthy();
    expect(updated.revertedCompletionSignalId).not.toBe(firstSig);
    expect(updated.completionRevertCount).toBe(1);
    expect(updated.completionHold?.fromSnooze).toBeUndefined();
    expect(updated.completionHold?.holdUntil).toBeUndefined();
  });
});
