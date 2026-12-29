import { describe, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { AttentionQueue } from '../core/attention-queue.js';
import {
  buildCapacityLedger,
  capacityHasResidualPhantomPressure,
  evaluateCapacityThroughputVerdict,
} from '../core/capacity-ledger.js';
import { isCompletionHoldActive } from '../core/completion-hold.js';
import { Monitor } from '../core/monitor.js';
import { buildOutcomeLedger } from '../core/outcome-ledger.js';
import { deriveStuckReason } from '../core/stuck-reason.js';
import { TaskStore } from '../core/tasks.js';
import { CompletionHeldError, completeTask, terminateTask, type LifecycleDeps } from './agent-lifecycle.js';
import { autoCloseStaleCompletionReadyTasks } from './completion-ready-sweep.js';
import { CompletionHoldService } from './completion-hold-service.js';
import { autoCompleteDeliveredTasks, createDeliveredCompletionTracker } from './delivered-task-completion-sweep.js';
import * as dirtyWorktreeFinding from './dirty-worktree-completion-finding.js';
import { reconcile, reconcileStaleOpenLaunches } from './reconciliation.js';
import { buildFalseCompletionSummary14d } from './reflection-task.js';
import { registerTaskRoutes } from './routes/task-routes.js';
import { SignalOutboxService } from './signal-outbox-service.js';
import { SupervisorFeedbackCaseStore, SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION } from './supervisor-feedback-case-store.js';
import { buildSnapshotProjection } from './use-cases/snapshot-projection.js';
import { TaskLifecycleCommands } from './use-cases/task-lifecycle-commands.js';
import { UserInputDeliveryService } from './user-input-delivery-service.js';
import { buildSignalOutboxEntry } from '../core/signal-outbox.js';

const execFileAsync = promisify(execFile);
const H = 60 * 60 * 1000;

function makeRunning(taskStore: TaskStore, sessionId = 's1', extra: { autoCloseOnSignal?: boolean } = {}) {
  const t = taskStore.createTask({ prompt: 'work', cwd: '/tmp/repo', agentType: 'claude-code', ...extra });
  taskStore.addSession(t.id, {
    tmuxSession: sessionId,
    agentType: 'claude-code',
    cwd: '/tmp/repo',
    createdAt: new Date(),
  });
  return taskStore.getTask(t.id)!;
}

describe('completion-hold cross-system integration', () => {
  test('TaskStore.setPendingSignalChecked rejects before recordProcessedSignal; reopenTask preserves hold on inProgress -> open', () => {
    const store = new TaskStore();
    const task = makeRunning(store);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    store.setCompletionHold(task.id, {
      hold: { markedAt: new Date(nowMs).toISOString() },
      clearCompletionReadySignal: true,
    });

    const res = store.setPendingSignalChecked(
      task.id,
      { kind: 'completion_ready', raisedAt: new Date(nowMs + 1000).toISOString(), signalId: 'sig-held' },
      { nowMs: nowMs + 1000, maxHoldMs: 12 * H },
    );
    expect(res).toBe('completion_held');
    expect(store.getProcessedSignal('sig-held')).toBeUndefined();
    expect(store.setPendingSignalChecked('missing', { kind: 'completion_ready', raisedAt: new Date().toISOString() }, { maxHoldMs: 12 * H }))
      .toBe('not_found');

    // Non-terminal rotation (inProgress -> open) keeps the hold intact.
    store.reopenTask(task.id);
    expect(store.getTask(task.id)?.status).toBe('open');
    expect(store.getTask(task.id)?.completionHold).toBeDefined();

    // Terminal transition and terminal -> open reopen clear hold + revertedCompletionSignalId while preserving completionRevertCount.
    store.setCompletionHold(task.id, {
      hold: { markedAt: new Date(nowMs).toISOString() },
      revertedCompletionSignalId: 'rev-1',
      updateRevertedSignalId: true,
      incrementRevertCount: true,
    });
    store.startTask(task.id);
    store.completeTask(task.id);
    expect(store.getTask(task.id)?.completionHold).toBeUndefined();
    expect(store.getTask(task.id)?.revertedCompletionSignalId).toBeUndefined();
    expect(store.getTask(task.id)?.completionRevertCount).toBe(1);

    // Terminal -> open clear check.
    store.reopenTask(task.id);
    expect(store.getTask(task.id)?.completionRevertCount).toBe(1);
  });

  test('agent-lifecycle TOCTOU guards throw CompletionHeldError across flushTaskTokenUsageBestEffort and stopAllLiveSessions', async () => {
    const store = new TaskStore();
    const task = makeRunning(store, 's-toctou');
    const deps: LifecycleDeps = {
      adapter: {
        stop: vi.fn(async () => {
          store.setCompletionHold(task.id, { hold: { markedAt: new Date().toISOString() } });
        }),
      },
      monitor: { unregisterAgent: vi.fn() },
      taskStore: store,
      tokenTracker: {
        unregister: vi.fn(),
        scanTask: vi.fn(async () => {
          store.setCompletionHold(task.id, { hold: { markedAt: new Date().toISOString() } });
          return true;
        }),
        getUsage: vi.fn(() => undefined),
      },
    };

    await expect(completeTask(task.id, deps, { respectCompletionHold: true })).rejects.toBeInstanceOf(CompletionHeldError);
    expect(store.getTask(task.id)?.status).toBe('inProgress');

    // Clear hold, verify terminateTask re-checks AFTER stopAllLiveSessions too.
    store.clearCompletionHold(task.id);
    await expect(terminateTask(task.id, deps, { reason: 'timeout' }, { respectCompletionHold: true }))
      .rejects.toBeInstanceOf(CompletionHeldError);
    expect(store.getTask(task.id)?.status).toBe('inProgress');

    // Already-held task refuses BEFORE calling stopAllLiveSessions.
    const stopSpy = vi.fn(async () => {});
    await expect(
      terminateTask(task.id, { ...deps, adapter: { stop: stopSpy } }, { reason: 'timeout' }, { respectCompletionHold: true }),
    ).rejects.toBeInstanceOf(CompletionHeldError);
    expect(stopSpy).not.toHaveBeenCalled();
  });

  test('reconciliation skips both endedOnCleanTurn/else and stale-open boot sweep while held, then resumes post-expiry', async () => {
    const store = new TaskStore();
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const dead = makeRunning(store, 's-dead');
    store.setCompletionHold(dead.id, { hold: { markedAt: new Date(nowMs).toISOString() } });
    const openZero = store.createTask({ prompt: 're-parked', cwd: '/tmp/repo' });
    store.startTask(openZero.id);
    store.reopenTask(openZero.id);
    store.setCompletionHold(openZero.id, { hold: { markedAt: new Date(nowMs).toISOString() } });

    const backend = { listSessions: async () => [] } as unknown as Parameters<typeof reconcile>[1];
    const r1 = await reconcile(store, backend, undefined, undefined, { nowMs: nowMs + H, maxHoldMs: 12 * H });
    expect(r1.tasksCompleted).toEqual([]);
    expect(r1.tasksTerminated).toEqual([]);
    expect(reconcileStaleOpenLaunches(store, undefined, { nowMs: nowMs + H, maxHoldMs: 12 * H })).toEqual([]);

    // Once expired, normal reconciliation proceeds.
    const r2 = await reconcile(store, backend, undefined, undefined, { nowMs: nowMs + 13 * H, maxHoldMs: 12 * H });
    expect(r2.tasksTerminated).toContain(dead.id);
  });

  test('delivered sweep forgets merge clock while held without observing or closing', async () => {
    const store = new TaskStore();
    const t = makeRunning(store, 's-del', { autoCloseOnSignal: true });
    const t0 = new Date('2026-12-29T10:00:00.000Z');
    store.setCompletionHold(t.id, { hold: { markedAt: t0.toISOString() } });
    const tracker = createDeliveredCompletionTracker();
    const observeSpy = vi.spyOn(tracker, 'observe');
    const forgetSpy = vi.spyOn(tracker, 'forget');

    const res = await autoCompleteDeliveredTasks({
      taskStore: store,
      resolveMergedPr: () => ({ prNumber: 42, mergedAt: t0 }),
      tracker,
      now: () => new Date(t0.getTime() + 5 * 60_000),
      lifecycleDeps: { adapter: { stop: async () => {} }, monitor: { unregisterAgent: () => {} }, taskStore: store },
    });
    expect(res.completedTaskIds).toEqual([]);
    expect(forgetSpy).toHaveBeenCalledWith(t.id);
    expect(observeSpy).not.toHaveBeenCalled();
  });

  test('completion-ready sweep skips a held task before dirty-worktree inspection or closing', async () => {
    const store = new TaskStore();
    const now = new Date();
    const t = store.createTask({ prompt: 'work', cwd: '/tmp/repo', agentType: 'claude-code', autoCloseOnSignal: true });
    store.addSession(t.id, {
      tmuxSession: 's-cr',
      agentType: 'claude-code',
      cwd: '/tmp/repo',
      createdAt: new Date(now.getTime() - 3 * H),
    });
    const raisedAt = new Date(now.getTime() - 2 * H).toISOString();
    store.setPendingSignal(t.id, { kind: 'completion_ready', raisedAt });
    // Keep pendingSignal populated so the sweep enters the per-task loop and hits the hold guard at line 171.
    store.setCompletionHold(t.id, { hold: { markedAt: now.toISOString() } });
    const dirtySpy = vi.spyOn(dirtyWorktreeFinding, 'surfaceDirtyWorktreeOnHeadlessCompletion').mockResolvedValue(false);
    const stopSpy = vi.fn(async () => {});
    const sweepDeps = {
      taskStore: store,
      isHoldingOpenPr: () => false,
      lifecycleDeps: { adapter: { stop: stopSpy }, monitor: { unregisterAgent: () => {} }, taskStore: store },
    };
    try {
      const heldRes = await autoCloseStaleCompletionReadyTasks(sweepDeps, { now, thresholdMs: 60_000 });
      expect(heldRes.closedTaskIds).toEqual([]);
      expect(dirtySpy).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
      expect(store.getTask(t.id)?.status).toBe('inProgress');

      // Positive control: once the hold is cleared, the exact same fixture enters the loop and closes.
      store.clearCompletionHold(t.id);
      const unheldRes = await autoCloseStaleCompletionReadyTasks(sweepDeps, { now, thresholdMs: 60_000 });
      expect(unheldRes.closedTaskIds).toEqual([t.id]);
      expect(dirtySpy).toHaveBeenCalledTimes(1);
      expect(store.getTask(t.id)?.status).toBe('completed');
    } finally {
      dirtySpy.mockRestore();
    }
  });

  test('CapacityLedger counts completionHeld in phantomActive (not effectiveWorking) and deriveStuckReason suppresses only hung_suspect', () => {
    const store = new TaskStore();
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const held = makeRunning(store, 's-cap');
    store.setCompletionHold(held.id, { hold: { markedAt: new Date(nowMs).toISOString() } });

    const ledger = buildCapacityLedger(store.viewTasks(), {
      now: nowMs + 1000,
      maxActiveTasks: 2,
      isCompletionHeld: (t) => isCompletionHoldActive(t, nowMs + 1000, 12 * H),
      isHungSuspect: () => true,
      isLaunching: () => false,
    });
    expect(ledger.byClass.completionHeld).toBe(1);
    expect(ledger.byClass.hungSuspect).toBe(0);
    expect(ledger.effectiveWorking).toBe(0);
    expect(ledger.phantomActive).toBe(1);
    expect(ledger.free).toBe(1);
    const verdict = evaluateCapacityThroughputVerdict(ledger);
    expect(verdict.verdict).toBe('idle_capacity');
    expect(capacityHasResidualPhantomPressure({
      idleEffectiveSlots: verdict.idleEffectiveSlots,
      phantomActive: ledger.phantomActive + 1,
    })).toBe(true);

    expect(deriveStuckReason({ status: 'inProgress', hungSuspect: true, completionHeld: true })).toBeNull();
    expect(deriveStuckReason({ status: 'inProgress', providerPaused: true, completionHeld: true })).toBe('provider_paused');
    expect(deriveStuckReason({ status: 'inProgress', anomalyType: 'permission_blocked', completionHeld: true })).toBe('permission_blocked');
    expect(deriveStuckReason({ status: 'inProgress', anomalyType: 'needs_input', completionHeld: true })).toBe('waiting_on_input');
  });

  test('snapshot-projection resolves #4716: neutral on same reverted turn post-expiry, SIGNALED COMPLETE on new autonomous turn', () => {
    const store = new TaskStore();
    const t = makeRunning(store, 's-4716');
    const queue = new AttentionQueue({ taskIdFor: (id) => store.findTaskBySession(id)?.id ?? null });
    const monitor = new Monitor(store, queue);
    monitor.registerAgent('s-4716');
    monitor.processEvents('s-4716', [{ type: 'user_prompt', sessionId: 's-4716', prompt: 'go', eventSeq: 1 }]);
    monitor.processEvents('s-4716', [{ type: 'stop', sessionId: 's-4716', lastMessage: 'All done.', eventSeq: 2 }]);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const svc = new CompletionHoldService({
      taskStore: store,
      monitor,
      attentionQueue: queue,
      getLongRunningJobReclaimCapMs: () => 12 * H,
      now: () => nowMs,
    });
    svc.markTaskIncomplete(t.id);

    // 1. While held: completionHold present, latestCompletionSignal omitted, completionSignalReverted true.
    const duringHold = buildSnapshotProjection({
      monitorStates: monitor.getSnapshot(),
      tasks: store.listTasks(),
      nowMs: nowMs + H,
      maxHoldMs: 12 * H,
    })[0]!;
    expect(duringHold.completionHold).toBeDefined();
    expect(duringHold.latestCompletionSignal).toBeUndefined();
    expect(duringHold.completionSignalReverted).toBe(true);

    // 2. After hold expiry, same turn: completionHold absent, still neutral.
    const afterExpirySameTurn = buildSnapshotProjection({
      monitorStates: monitor.getSnapshot(),
      tasks: store.listTasks(),
      nowMs: nowMs + 13 * H,
      maxHoldMs: 12 * H,
    })[0]!;
    expect(afterExpirySameTurn.completionHold).toBeUndefined();
    expect(afterExpirySameTurn.latestCompletionSignal).toBeUndefined();
    expect(afterExpirySameTurn.completionSignalReverted).toBe(true);

    // 3. Autonomous new turn finishes (even with the same text): shows complete again!
    monitor.processEvents('s-4716', [{ type: 'stop', sessionId: 's-4716', lastMessage: 'All done.', eventSeq: 3 }]);
    const afterNewTurn = buildSnapshotProjection({
      monitorStates: monitor.getSnapshot(),
      tasks: store.listTasks(),
      nowMs: nowMs + 13 * H,
      maxHoldMs: 12 * H,
    })[0]!;
    expect(afterNewTurn.completionHold).toBeUndefined();
    expect(afterNewTurn.completionSignalReverted).toBeUndefined();
    expect(afterNewTurn.latestCompletionSignal).toBeDefined();
  });

  test('SignalOutboxService checks completion hold BEFORE replay and returns permanent_fail', async () => {
    const store = new TaskStore();
    const t = makeRunning(store, 's-out');
    store.setPendingSignal(t.id, {
      kind: 'completion_ready',
      raisedAt: '2026-12-29T10:00:00.000Z',
      signalId: 'sig-replay',
    });
    store.setCompletionHold(t.id, {
      hold: { markedAt: '2026-12-29T10:01:00.000Z' },
      clearCompletionReadySignal: true,
    });

    const outbox = new SignalOutboxService({
      taskStore: store,
      now: () => new Date('2026-12-29T10:05:00.000Z'),
      getLongRunningJobReclaimCapMs: () => 12 * H,
    });
    const entry = buildSignalOutboxEntry({
      taskId: t.id,
      kind: 'completion_ready',
      signalId: 'sig-replay',
    });
    const result = await outbox.deliverLocal(entry);
    expect(result).toEqual({ outcome: 'permanent_fail', error: 'completion_held' });
  });

  test('UserInputDeliveryService prepends one-shot note cleanly, skips slash commands, preserves on refusal, keeps interactionLog clean', async () => {
    const sendInput = vi.fn(async () => undefined);
    const appended: unknown[] = [];
    const markDelivered = vi.fn();
    let notice: { text: string; taskId: string; markedAt: string } | undefined = {
      text: '[Kookr note: marked NOT complete]',
      taskId: 't-1',
      markedAt: '2026-12-29T10:00:00.000Z',
    };
    const svc = new UserInputDeliveryService({
      adapter: { sendInput },
      interactionLog: { append: async (row) => { appended.push(row); } } as any,
      completionHoldNotice: {
        peek: () => notice,
        markDelivered: (tid, m) => {
          markDelivered(tid, m);
          notice = undefined;
        },
      },
      now: () => new Date('2026-12-29T10:05:00.000Z'),
    });

    // Slash command skips the advisory note.
    await svc.submitMessage('s1', '/compact', 'respond');
    expect(sendInput).toHaveBeenLastCalledWith('s1', '/compact');
    expect(markDelivered).not.toHaveBeenCalled();

    // Real reply prepends wireText, stores operatorText, clears note post-sendInput, matches wireText in observeProviderUserPrompt.
    await svc.submitMessage('s1', 'please fix tests', 'respond');
    expect(sendInput).toHaveBeenLastCalledWith('s1', '[Kookr note: marked NOT complete]\n\nplease fix tests');
    expect(markDelivered).toHaveBeenCalledWith('t-1', '2026-12-29T10:00:00.000Z');
    expect(svc.getSnapshot('s1')[1]?.text).toBe('please fix tests');
    expect(appended[1]).toMatchObject({ content: 'please fix tests' });
    const observed = svc.observeProviderUserPrompt(
      's1',
      '[Kookr note: marked NOT complete]\n\nplease fix tests',
      'hook-1',
      Date.parse('2026-12-29T10:05:01.000Z'),
    );
    expect(observed).toEqual({
      source: 'respond',
      createdAtMs: Date.parse('2026-12-29T10:05:00.000Z'),
    });
  });

  test('SupervisorFeedbackCaseStore false_completion round-trip, outcome-ledger, reflection summary, and reopen audit provenance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-learn-'));
    try {
      const store = SupervisorFeedbackCaseStore.forKookrDir(dir);
      const nowIso = new Date().toISOString();
      await store.append({
        schemaVersion: SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION,
        kind: 'false_completion',
        taskId: 'task-12345678',
        agentId: 's1',
        agentType: 'claude-code',
        playbookId: 'implement-issue',
        timestamp: nowIso,
        source: 'explicit_signal',
        revertCount: 1,
        userReason: 'tests still failing',
        objectiveState: { openPrCount: 1 },
        snapshot: {},
      });
      await store.append({
        schemaVersion: SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION,
        kind: 'false_completion',
        taskId: 'task-snooze',
        agentId: 's2',
        timestamp: nowIso,
        source: 'derived_completed_turn',
        fromSnooze: true,
        revertCount: 0,
        snapshot: {},
      });
      const read = await store.readAll();
      expect(read.diagnostics).toEqual([]);
      expect(read.records).toHaveLength(2);

      const summary = buildFalseCompletionSummary14d(read.records);
      expect(summary).toContain('Total explicit reverts (14d): 1');
      expect(summary).toContain('tests still failing');
      expect(summary).not.toContain('task-snooze');

      const taskStore = new TaskStore();
      const t = makeRunning(taskStore, 's-ol');
      taskStore.setCompletionHold(t.id, {
        hold: { markedAt: nowIso },
        incrementRevertCount: true,
      });
      const ledger = buildOutcomeLedger({
        tasks: taskStore.listTasks(),
        window: 'all',
        windowStartMs: 0,
        windowEndMs: Date.now() + 1000,
      });
      expect(ledger.byAgent[0]?.falseCompletionReverts).toBe(1);

      // task.reopen audit row enriches automated close provenance and skips recordNewWork:false.
      const auditLogPath = join(dir, 'audit.jsonl');
      const commands = new TaskLifecycleCommands({
        taskStore,
        monitor: new Monitor(taskStore, new AttentionQueue()),
        auditLogPath,
        getLifecycleDeps: () => ({ adapter: { stop: async () => {} }, monitor: new Monitor(taskStore, new AttentionQueue()), taskStore }),
        tryPromotePending: async () => {},
      });
      taskStore.completeTask(t.id, { source: 'faa_ack_reaper', reason: 'completed_normal' });
      await commands.reopenTask(t.id, { actor: { source: 'api', actorId: 'op' } });
      await commands.reopenTask(t.id, { recordNewWork: false, actor: { source: 'api', actorId: 'kookr:interrupted-tasks' } });
      const rows = readFileSync(auditLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(rows[0]).toMatchObject({ type: 'task.reopen', priorTerminalSource: 'faa_ack_reaper' });
      expect(rows[1]?.priorTerminalSource).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('HTTP /not-complete, /signal 409 completion_held before replay, and /api/tasks/:id wire stripping', async () => {
    const taskStore = new TaskStore();
    const t = makeRunning(taskStore, 's-http');
    taskStore.setPendingSignal(t.id, {
      kind: 'completion_ready',
      raisedAt: new Date().toISOString(),
      signalId: 'sig-http-1',
    });
    const queue = new AttentionQueue({ taskIdFor: (id) => taskStore.findTaskBySession(id)?.id ?? null });
    const monitor = new Monitor(taskStore, queue);
    monitor.registerAgent('s-http');
    const svc = new CompletionHoldService({
      taskStore,
      monitor,
      attentionQueue: queue,
      getLongRunningJobReclaimCapMs: () => 12 * H,
    });
    const app = new Hono();
    app.onError((err, c) => c.json({ error: err.message }, 500));
    registerTaskRoutes(app, {
      taskStore,
      monitor,
      queue,
      adapter: {} as any,
      hookWatcher: {} as any,
      watchdog: { getState: () => undefined, getConfig: () => ({ unconditionalStaleThresholdMs: 1000 }), hasToolInProgress: () => false, isBackgroundParked: () => false } as any,
      serverCwd: '/tmp/repo',
      broadcastToAll: () => {},
      launchServiceDeps: {} as any,
      completionHoldService: svc,
      getLongRunningJobReclaimCapMs: () => 12 * H,
    });

    const holdRes = await app.request(`/api/tasks/${t.id}/not-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'not ready' }),
    });
    expect(holdRes.status).toBe(200);
    const holdJson = await holdRes.json() as any;
    expect(holdJson.hold.effectiveExpiresAt).toBeTruthy();
    expect(holdJson.task.completionHold.pendingAgentNotice).toBeUndefined();
    expect(holdJson.task.completionHold.fromSnooze).toBeUndefined();

    // Replay of signalId returns 409 completion_held, not 200.
    const sigRes = await app.request(`/api/tasks/${t.id}/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'completion_ready', signalId: 'sig-http-1' }),
    });
    expect(sigRes.status).toBe(409);
    const sigJson = await sigRes.json() as any;
    expect(sigJson.code).toBe('completion_held');

    // Compact task omits completionRevertCount.
    const compactRes = await app.request('/api/tasks?view=compact');
    const compactJson = await compactRes.json() as any[];
    expect(compactJson[0]?.completionHold).toBeDefined();
    expect('completionRevertCount' in compactJson[0]).toBe(false);
  });

  test('bin/kookr-signal.js emits COMPLETION_HELD without KOOKR_TASK_ID hint and bin/kookr-stop-nudge.js skips without marker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-cli-hook-'));
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url?.endsWith('/signal')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'completion_held',
          error: 'Task held as not complete until tomorrow.',
        }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/tasks/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'task-1',
          status: 'inProgress',
          completionHold: { markedAt: new Date().toISOString(), effectiveExpiresAt: new Date(Date.now() + H).toISOString() },
          createdAt: new Date(Date.now() - H).toISOString(),
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // Test bin/kookr-signal.js
      let caught: any;
      try {
        await execFileAsync('node', [
          join(process.cwd(), 'bin/kookr-signal.js'),
          'completion-ready',
          '--json',
        ], {
          env: {
            ...process.env,
            HOME: dir,
            KOOKR_API_BASE_URL: baseUrl,
            KOOKR_TASK_ID: 'task-1',
            KOOKR_SIGNAL_OUTBOX_DIR: join(dir, 'outbox'),
          },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught?.code).toBe(4);
      expect(JSON.parse(caught.stdout)).toMatchObject({ ok: false, code: 'COMPLETION_HELD' });
      expect(caught.stderr).not.toContain('KOOKR_TASK_ID may be wrong');

      // Test bin/kookr-stop-nudge.js
      const nudgeRes = await execFileAsync('node', [join(process.cwd(), 'bin/kookr-stop-nudge.js')], {
        input: JSON.stringify({ stop_hook_active: false }),
        env: {
          ...process.env,
          HOME: dir,
          KOOKR_API_BASE_URL: baseUrl,
          KOOKR_TASK_ID: 'task-1',
        },
      } as any);
      expect(nudgeRes.stdout.trim()).toBe('');
      expect(existsSync(join(dir, '.kookr', 'stop-nudge', 'task-1'))).toBe(false);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
