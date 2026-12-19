import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScheduleStore, MAX_LEDGER_ENTRIES } from '../core/schedule.js';
import type { ScheduleExecutionOutcome, ScheduleTerminalReason } from '../core/schedule.js';
import { TaskStore } from '../core/tasks.js';
import {
  buildScheduleFailureAlert,
  deriveLedgerEnrichment,
  describeScheduleTerminalReason,
  isExecutionReceiptNotFoundError,
  isGenuineExecutionFailure,
  nextConsecutiveFailures,
  ScheduleService,
  type ScheduleLedgerEnrichment,
} from './schedule-service.js';
import { ScheduleValidator } from './schedule-validator.js';
import { computeScheduleRollup } from '../core/schedule-rollup.js';
import type { ServerMessage } from '../shared/contracts/messages.js';

function withService(testFn: (service: ScheduleService, store: ScheduleStore, dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-service-test-'));
  const store = new ScheduleStore(dir);
  const service = new ScheduleService({ store, validator: new ScheduleValidator() });
  const result = testFn(service, store, dir);
  if (result && typeof result === 'object' && 'then' in result) {
    return result.finally(() => rmSync(dir, { recursive: true, force: true }));
  }
  rmSync(dir, { recursive: true, force: true });
}

function writePlaybook(cwd: string): void {
  mkdirSync(join(cwd, '.kookr', 'playbooks'), { recursive: true });
  writeFileSync(join(cwd, '.kookr', 'playbooks', 'daily.md'), `---
name: Daily
parameters: []
---
Do the work.
`);
}

describe('ScheduleService validation', () => {
  it('rejects cron expressions that fire more often than every five minutes on create', async () => {
    await withService(async (service, store, dir) => {
      writePlaybook(dir);

      await expect(service.createDefinition({
        name: 'Too fast',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
      })).rejects.toMatchObject({
        fieldErrors: {
          cron: 'Cron expression must not fire more often than every 5 minutes',
        },
      });

      expect(store.list()).toHaveLength(0);
    });
  });

  it('accepts the five-minute cron boundary on create', async () => {
    await withService(async (service, store, dir) => {
      writePlaybook(dir);

      await service.createDefinition({
        name: 'Every five',
        cron: '*/5 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
      });

      expect(store.list()).toHaveLength(1);
    });
  });

  it('rejects impractical cron expressions on definition update', async () => {
    await withService(async (service, store, dir) => {
      writePlaybook(dir);
      const schedule = store.create({
        name: 'Hourly',
        cron: '0 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
      });

      await expect(service.updateDefinition(schedule.id, { cron: '*/4 * * * *' })).rejects.toMatchObject({
        fieldErrors: {
          cron: 'Cron expression must not fire more often than every 5 minutes',
        },
      });

      expect(store.get(schedule.id)!.cron).toBe('0 * * * *');
    });
  });
});

describe('ScheduleService default agentType', () => {
  it('leaves agentType unset when create payload omits it (inherits at fire time)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-default-agent-'));
    try {
      writePlaybook(dir);
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({
        store,
        validator: new ScheduleValidator(),
        getDefaultAgentType: () => 'grok-build',
      });

      const schedule = await service.createDefinition({
        name: 'Server default agent',
        cron: '0 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
      });

      // No pin stored — schedule-runner resolves settings.defaultAgentType per fire.
      expect(schedule.agentType).toBeUndefined();
      expect(store.get(schedule.id)!.agentType).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an explicit agentType pin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-explicit-agent-'));
    try {
      writePlaybook(dir);
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({
        store,
        validator: new ScheduleValidator(),
        getDefaultAgentType: () => 'grok-build',
      });

      const schedule = await service.createDefinition({
        name: 'Explicit agent',
        cron: '0 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
        agentType: 'codex-cli',
      });

      expect(schedule.agentType).toBe('codex-cli');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears a pin via agentType null so the schedule inherits again', async () => {
    await withService(async (service, store, dir) => {
      writePlaybook(dir);

      const schedule = await service.createDefinition({
        name: 'Clearable pin',
        cron: '0 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: dir,
        agentType: 'codex-cli',
      });
      expect(schedule.agentType).toBe('codex-cli');

      const cleared = await service.updateDefinition(schedule.id, { agentType: null });
      expect(cleared.agentType).toBeUndefined();
      expect(store.get(schedule.id)!.agentType).toBeUndefined();
    });
  });
});

describe('ScheduleService status', () => {
  it('reports healthy after runner start before the first completed tick', () => {
    withService((service) => {
      service.recordRunnerStarted('auto');

      const snapshot = service.getStatusSnapshot();
      expect(snapshot).toEqual(expect.objectContaining({
        runnerStartedAt: expect.any(String),
        schedulerHealthy: true,
        catchUpMode: 'auto',
        catchUpEnabled: true,
      }));
      expect(snapshot).not.toHaveProperty('lastTickCompletedAt');
    });
  });

  it('reports unhealthy while a schedule file load error is present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-test-'));
    try {
      writeFileSync(join(dir, 'schedules.json'), '{');
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({ store, validator: new ScheduleValidator() });

      await store.load();

      expect(service.getStatusSnapshot()).toEqual(expect.objectContaining({
        schedulerHealthy: false,
        loadError: expect.stringContaining('Failed to load schedules'),
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports unhealthy while a runner error is present and clears it on a successful tick', () => {
    withService((service) => {
      service.recordRunnerStarted('auto');
      service.recordRunnerError('[schedule] Tick error: boom');

      expect(service.getStatusSnapshot()).toEqual(expect.objectContaining({
        schedulerHealthy: false,
        lastError: '[schedule] Tick error: boom',
      }));

      service.recordTickCompleted();

      const snapshot = service.getStatusSnapshot();
      expect(snapshot).toEqual(expect.objectContaining({
        schedulerHealthy: true,
        lastTickCompletedAt: expect.any(String),
      }));
      expect(snapshot).not.toHaveProperty('lastError');
    });
  });

  it('updates the execution ledger when a scheduled task reaches a terminal state', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Terminal',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-1', false);

      await service.recordTaskTerminalOutcome('task-1', 'completed');

      expect(store.get(schedule.id)!.executionLedger).toEqual([
        expect.objectContaining({
          taskId: 'task-1',
          outcome: 'completed',
          reasonCode: 'none',
          completedAt: expect.any(String),
        }),
      ]);
    });
  });

  // issue #1582: cost/artifacts are joined onto the ledger row at write time.
  describe('ledger cost/artifact enrichment on completion (#1582)', () => {
    function withEnrichedService(
      resolveLedgerEnrichment: (taskId: string) => ScheduleLedgerEnrichment | undefined,
      testFn: (service: ScheduleService, store: ScheduleStore) => Promise<void>,
    ): Promise<void> {
      const dir = mkdtempSync(join(tmpdir(), 'schedule-service-enrich-'));
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({ store, validator: new ScheduleValidator(), resolveLedgerEnrichment });
      return testFn(service, store).finally(() => rmSync(dir, { recursive: true, force: true }));
    }

    it('joins cost + artifact links onto the completed row', async () => {
      const enrichment: ScheduleLedgerEnrichment = {
        tokenUsage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5 },
        artifacts: ['https://github.com/kookr-ai/kookr/pull/42'],
      };
      await withEnrichedService((taskId) => (taskId === 'task-1' ? enrichment : undefined), async (service, store) => {
        const schedule = store.create({ name: 'Enriched', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
        const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
        await service.markExecutionAccepted(schedule.id, receipt.id, 'task-1', false);

        await service.recordTaskTerminalOutcome('task-1', 'completed');

        const row = store.get(schedule.id)!.executionLedger[0];
        expect(row.outcome).toBe('completed');
        expect(row.tokenUsage).toEqual(enrichment.tokenUsage);
        expect(row.artifacts).toEqual(['https://github.com/kookr-ai/kookr/pull/42']);

        // AC #1: the enriched row is exposed through the schedule API response.
        const apiRow = service.listResponse().schedules[0].executionLedger[0];
        expect(apiRow.tokenUsage).toEqual(enrichment.tokenUsage);
        expect(apiRow.artifacts).toEqual(['https://github.com/kookr-ai/kookr/pull/42']);
      });
    });

    // Invariant: a task with tokenUsage=null writes a clean row with NO cost
    // field — never a fabricated zero presented as measured cost.
    it('writes cleanly with no cost field when the task measured no usage', async () => {
      await withEnrichedService(() => ({}), async (service, store) => {
        const schedule = store.create({ name: 'NullUsage', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
        const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
        await service.markExecutionAccepted(schedule.id, receipt.id, 'task-2', false);

        await service.recordTaskTerminalOutcome('task-2', 'completed');

        const row = store.get(schedule.id)!.executionLedger[0];
        expect(row.outcome).toBe('completed');
        expect(row).not.toHaveProperty('tokenUsage');
        expect(row).not.toHaveProperty('artifacts');
      });
    });

    it('writes cleanly with no cost field when no resolver is wired at all', async () => {
      await withService(async (service, store) => {
        const schedule = store.create({ name: 'NoResolver', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
        const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
        await service.markExecutionAccepted(schedule.id, receipt.id, 'task-3', false);

        await service.recordTaskTerminalOutcome('task-3', 'completed');

        const row = store.get(schedule.id)!.executionLedger[0];
        expect(row.outcome).toBe('completed');
        expect(row).not.toHaveProperty('tokenUsage');
        expect(row).not.toHaveProperty('artifacts');
      });
    });
  });

  describe('deriveLedgerEnrichment (#1582)', () => {
    it('returns an empty object for an absent task (no fabricated cost)', () => {
      expect(deriveLedgerEnrichment(undefined)).toEqual({});
    });

    it('omits tokenUsage when the task measured none', () => {
      expect(deriveLedgerEnrichment({ completionDigest: { prUrls: ['https://x/pr/1'] } })).toEqual({
        artifacts: ['https://x/pr/1'],
      });
    });

    it('joins tokenUsage and digest PR URLs, dropping empty strings', () => {
      expect(deriveLedgerEnrichment({
        tokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1 },
        completionDigest: { prUrls: ['https://x/pr/1', ''] },
      })).toEqual({
        tokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1 },
        artifacts: ['https://x/pr/1'],
      });
    });

    it('omits artifacts when the digest has no PR URLs', () => {
      expect(deriveLedgerEnrichment({ completionDigest: { prUrls: [] } })).toEqual({});
      expect(deriveLedgerEnrichment({ completionDigest: {} })).toEqual({});
    });

    it('joins the digest merge commit as the live-verification containment key (#1596)', () => {
      expect(deriveLedgerEnrichment({
        completionDigest: { prUrls: ['https://x/pr/1'], mergeCommit: 'a'.repeat(40) },
      })).toEqual({
        artifacts: ['https://x/pr/1'],
        mergeCommit: 'a'.repeat(40),
      });
    });

    it('omits mergeCommit when the digest has none or it is empty (#1596)', () => {
      expect(deriveLedgerEnrichment({ completionDigest: { prUrls: ['https://x/pr/1'] } }).mergeCommit).toBeUndefined();
      expect(deriveLedgerEnrichment({ completionDigest: { mergeCommit: '' } }).mergeCommit).toBeUndefined();
    });
  });

  it('records queued_capacity/capacity for a capacity-queued execution (issue #1526 Phase A)', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Capacity',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-1', true);

      const updated = store.get(schedule.id)!;
      expect(updated.latestExecution).toEqual(expect.objectContaining({
        taskId: 'task-1',
        outcome: 'queued_capacity',
        reasonCode: 'capacity',
      }));
      expect(updated.executionLedger).toEqual([
        expect.objectContaining({
          taskId: 'task-1',
          outcome: 'queued_capacity',
          reasonCode: 'capacity',
        }),
      ]);
    });
  });

  it('records dependency parking separately from capacity queueing', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Dependency parked',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-parked', true, {
        dependencyParked: true,
      });

      expect(store.get(schedule.id)?.latestExecution).toMatchObject({
        taskId: 'task-parked',
        outcome: 'parked_dependency',
        reasonCode: 'dependency_degraded',
      });
      expect(store.get(schedule.id)?.executionLedger.at(-1)).toMatchObject({
        outcome: 'parked_dependency',
        reasonCode: 'dependency_degraded',
      });
    });
  });

  it('records deferred catch-up without leaving the stale due slot replayable', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Deferred',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const dueAt = new Date(Date.now() - 2 * 60_000).toISOString();

      await service.recordCatchUpDeferred(schedule.id, dueAt, 'Run manually');

      const updated = store.getWithComputed(schedule.id)!;
      expect(updated.latestExecution).toEqual(expect.objectContaining({
        scheduledFor: dueAt,
        outcome: 'skipped_manual',
        reasonCode: 'manual_catch_up_required',
      }));
      expect(updated.executionLedger).toEqual([
        expect.objectContaining({
          decision: 'manual_catch_up',
          outcome: 'skipped_manual',
          reasonCode: 'manual_catch_up_required',
          scheduledFor: dueAt,
        }),
      ]);
      expect(new Date(updated.lastScheduledFor!).getTime()).toBeGreaterThan(new Date(dueAt).getTime());
      expect(new Date(updated.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
    });
  });

  it('stamps launch phase timings onto a dispatch_failed ledger row (issue #1589)', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'GrokSync',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');

      const launchPhaseTimings = {
        phases: [
          { phase: 'preflight' as const, durationMs: 12, completed: true },
          { phase: 'reserve' as const, durationMs: 1, completed: true },
          { phase: 'session-create' as const, durationMs: 180_000, completed: false },
        ],
        totalMs: 180_013,
        incompletePhase: 'session-create' as const,
      };

      await service.markExecutionOutcome(
        schedule.id,
        receipt.id,
        'dispatch_failed',
        'launch_error',
        'Agent launch timed out after 180s',
        { launchPhaseTimings },
      );

      const row = store.get(schedule.id)!.executionLedger[0];
      expect(row.outcome).toBe('dispatch_failed');
      expect(row.launchPhaseTimings).toEqual(launchPhaseTimings);
      // The diagnosis is now readable straight off the persisted API projection.
      const apiRow = service.listResponse().schedules[0].executionLedger[0];
      expect(apiRow.launchPhaseTimings?.incompletePhase).toBe('session-create');
    });
  });

  it('updates the execution ledger when startup reconciliation finds a completed task', async () => {
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      const completedTask = taskStore.completeTask(task.id);
      const schedule = store.create({
        name: 'Reconcile',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);

      await service.reconcileOnStartup(taskStore);

      expect(store.get(schedule.id)!.executionLedger).toEqual([
        expect.objectContaining({
          taskId: completedTask.id,
          outcome: 'completed',
          reasonCode: 'reconciled_after_restart',
          completedAt: completedTask.updatedAt.toISOString(),
        }),
      ]);
    });
  });

  it('startup reconciliation also picks up a queued_capacity execution (issue #1526 Phase A)', async () => {
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      const completedTask = taskStore.completeTask(task.id);
      const schedule = store.create({
        name: 'ReconcileQueued',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      // queued=true — the fire was still pending (capacity-queued) at the time of restart.
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, true);

      await service.reconcileOnStartup(taskStore);

      expect(store.get(schedule.id)!.executionLedger).toEqual([
        expect.objectContaining({
          taskId: completedTask.id,
          outcome: 'completed',
          reasonCode: 'reconciled_after_restart',
        }),
      ]);
    });
  });

  it('startup reconciliation also picks up the LEGACY literal outcome "queued" from on-disk state (issue #1526 Phase A)', async () => {
    // This is the exact case the live drain will hit: on-disk schedule state
    // persisted BEFORE this change can have latestExecution.outcome === 'queued'
    // (no code path produces it anymore, but old rows on disk still have it).
    // Bypasses markExecutionAccepted entirely — seeds the store directly, the
    // way a pre-deploy tasks.json/schedules.json would already look.
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      const completedTask = taskStore.completeTask(task.id);

      const schedule = store.create({
        name: 'LegacyQueued',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const evaluatedAt = '2026-01-01T09:00:00.000Z';
      store.replace({
        ...schedule,
        latestExecution: {
          executionToken: 'legacy-token',
          evaluatedAt,
          triggeredAt: evaluatedAt,
          trigger: 'cron',
          taskId: task.id,
          outcome: 'queued',
          reasonCode: 'none',
        },
        executionLedger: [{
          id: 'legacy-ledger-entry',
          scheduleId: schedule.id,
          trigger: 'cron',
          decision: 'cron_due',
          evaluatedAt,
          taskId: task.id,
          outcome: 'queued',
          reasonCode: 'none',
        }],
      });

      await service.reconcileOnStartup(taskStore);

      expect(store.get(schedule.id)!.latestExecution).toEqual(expect.objectContaining({
        taskId: completedTask.id,
        outcome: 'completed',
        reasonCode: 'reconciled_after_restart',
      }));
      expect(store.get(schedule.id)!.executionLedger).toEqual([
        expect.objectContaining({
          taskId: completedTask.id,
          outcome: 'completed',
          reasonCode: 'reconciled_after_restart',
        }),
      ]);
    });
  });

  it('finalizes a wedged RESERVED receipt even when a PREVIOUS run left latestExecution.taskId (issue #1526 Phase C / #1528)', async () => {
    // The live #1528 shape: a schedule with a healthy prior run (latest
    // outcome 'completed', taskId set) reserved a new execution, then the
    // launch wedged and the process restarted. The old fallback
    // `currentExecution.taskId ?? latest?.taskId` borrowed the PREVIOUS
    // run's taskId, skipped the unknown_after_restart branch, and left the
    // receipt 'reserved' forever.
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const oldTask = taskStore.createTask('Previous healthy run', '/tmp');
      taskStore.startTask(oldTask.id);
      taskStore.completeTask(oldTask.id);

      const schedule = store.create({
        name: 'WedgedReserved',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Healthy prior run: accepted then completed.
      const firstReceipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T08:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, firstReceipt.id, oldTask.id, false);
      await service.recordTaskTerminalOutcome(oldTask.id, 'completed');

      // New fire reserved, launch wedged, process died before accept/fail.
      const wedgedReceipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.currentExecution!.status).toBe('reserved');

      await service.reconcileOnStartup(taskStore);

      const after = store.get(schedule.id)!;
      // The dead receipt is finalized — no longer 'reserved'.
      expect(after.currentExecution!.id).toBe(wedgedReceipt.id);
      expect(after.currentExecution!.status).toBe('unknown_after_restart');
      // The PREVIOUS run's latestExecution is preserved, not clobbered.
      expect(after.latestExecution).toEqual(expect.objectContaining({
        taskId: oldTask.id,
        outcome: 'completed',
      }));
      // The wedged fire got its own terminal ledger row.
      expect(after.executionLedger).toEqual(expect.arrayContaining([
        expect.objectContaining({
          receiptId: wedgedReceipt.id,
          outcome: 'unknown_after_restart',
          reasonCode: 'unknown_after_restart',
        }),
      ]));
    });
  });

  it('an ACCEPTED receipt still reconciles through its task after restart (unchanged behavior)', async () => {
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Accepted then restarted', '/tmp');
      taskStore.startTask(task.id);
      const completedTask = taskStore.completeTask(task.id);

      const schedule = store.create({
        name: 'AcceptedSurvives',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);

      await service.reconcileOnStartup(taskStore);

      const after = store.get(schedule.id)!;
      expect(after.currentExecution!.status).toBe('terminal');
      expect(after.latestExecution).toEqual(expect.objectContaining({
        taskId: completedTask.id,
        outcome: 'completed',
        reasonCode: 'reconciled_after_restart',
      }));
    });
  });
});

describe('ScheduleService execution-ledger cap (issue #1392)', () => {
  const EPOCH = Date.UTC(2026, 0, 1, 0, 0, 0);
  const stampFor = (seq: number) => new Date(EPOCH + seq * 60_000).toISOString();

  it('bounds the persisted ledger to the cap while retaining the most-recent fires', async () => {
    await withService(async (service, store) => {
      const created = store.create({
        name: 'Per-minute',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      // Seed a ledger already AT the cap directly (fast — no per-row persist),
      // then drive K real fires. Each fire's ledger append (and the prune it
      // triggers) happens in markExecutionOutcome → upsertLedgerEntry;
      // reserveExecution only sets currentExecution. The effect is identical to
      // recording cap+K outcomes, but without hundreds of file writes.
      const seeded = Array.from({ length: MAX_LEDGER_ENTRIES }, (_, i) => ({
        id: `${created.id}:cron:${stampFor(i)}`,
        scheduleId: created.id,
        trigger: 'cron' as const,
        decision: 'cron_due' as const,
        scheduledFor: stampFor(i),
        evaluatedAt: stampFor(i),
        completedAt: stampFor(i),
        outcome: 'skipped_stale' as const,
        reasonCode: 'stale' as const,
      }));
      store.replace({ ...store.get(created.id)!, executionLedger: seeded });

      const K = 5;
      for (let k = 0; k < K; k += 1) {
        const scheduledFor = stampFor(MAX_LEDGER_ENTRIES + k);
        const receipt = await service.reserveExecution(store.get(created.id)!, 'cron', scheduledFor);
        await service.markExecutionOutcome(created.id, receipt.id, 'skipped_stale', 'stale');
      }

      const ledger = store.get(created.id)!.executionLedger;
      // Bound holds after cap+K appends.
      expect(ledger).toHaveLength(MAX_LEDGER_ENTRIES);
      // Most-recent K fires all retained, newest last (chronological order).
      const kept = new Set(ledger.map((e) => e.scheduledFor));
      for (let k = 0; k < K; k += 1) {
        expect(kept.has(stampFor(MAX_LEDGER_ENTRIES + k))).toBe(true);
      }
      expect(ledger[ledger.length - 1].scheduledFor).toBe(stampFor(MAX_LEDGER_ENTRIES + K - 1));
      // The oldest K seeded fires were pruned to make room.
      for (let i = 0; i < K; i += 1) {
        expect(kept.has(stampFor(i))).toBe(false);
      }
      expect(ledger[0].scheduledFor).toBe(stampFor(K));
    });
  });

  it('never prunes a still-pending fire even when it falls outside the newest-N window', async () => {
    await withService(async (service, store) => {
      const created = store.create({
        name: 'Pending survives',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      // Oldest row is a live `running` fire a later reconcile keys off; the rest
      // fill the ledger to the cap. It sits outside the newest-N window, so pure
      // recency would drop it — it must survive.
      const pending = {
        id: `${created.id}:cron:${stampFor(0)}`,
        scheduleId: created.id,
        trigger: 'cron' as const,
        decision: 'cron_due' as const,
        scheduledFor: stampFor(0),
        evaluatedAt: stampFor(0),
        outcome: 'running' as const,
        taskId: 'task-live',
      };
      const seeded = [
        pending,
        ...Array.from({ length: MAX_LEDGER_ENTRIES - 1 }, (_, i) => ({
          id: `${created.id}:cron:${stampFor(i + 1)}`,
          scheduleId: created.id,
          trigger: 'cron' as const,
          decision: 'cron_due' as const,
          scheduledFor: stampFor(i + 1),
          evaluatedAt: stampFor(i + 1),
          completedAt: stampFor(i + 1),
          outcome: 'skipped_stale' as const,
          reasonCode: 'stale' as const,
        })),
      ];
      store.replace({ ...store.get(created.id)!, executionLedger: seeded });

      // One more fire pushes the ledger over the cap.
      const receipt = await service.reserveExecution(store.get(created.id)!, 'cron', stampFor(MAX_LEDGER_ENTRIES));
      await service.markExecutionOutcome(created.id, receipt.id, 'skipped_stale', 'stale');

      const ledger = store.get(created.id)!.executionLedger;
      // The retained pending row is kept ON TOP of the newest-N terminal window,
      // so a live receipt a reconcile depends on is never dropped — total is
      // cap + (pending retained) rather than a hard cap. Pending counts are
      // bounded in practice (at most one outstanding fire per schedule).
      expect(ledger).toHaveLength(MAX_LEDGER_ENTRIES + 1);
      const pendingRow = ledger.find((e) => e.taskId === 'task-live');
      expect(pendingRow).toMatchObject({ outcome: 'running', scheduledFor: stampFor(0) });
      // It leads the ledger (chronological order preserved).
      expect(ledger[0].taskId).toBe('task-live');
      // Exactly one row breached the newest-N window — the pending one.
      expect(ledger.filter((e) => e.outcome !== 'skipped_stale')).toHaveLength(1);
    });
  });

  it('re-prunes a formerly-pending row once it resolves to terminal, converging back to the cap', async () => {
    await withService(async (service, store) => {
      const created = store.create({
        name: 'Pending resolves',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      // Seed one over the cap: the oldest row is a live `running` fire (retained
      // beyond the cap because a reconcile keys off it), the rest terminal.
      const seeded = [
        {
          id: `${created.id}:cron:${stampFor(0)}`,
          scheduleId: created.id,
          trigger: 'cron' as const,
          decision: 'cron_due' as const,
          scheduledFor: stampFor(0),
          evaluatedAt: stampFor(0),
          outcome: 'running' as const,
          taskId: 'task-live',
        },
        ...Array.from({ length: MAX_LEDGER_ENTRIES }, (_, i) => ({
          id: `${created.id}:cron:${stampFor(i + 1)}`,
          scheduleId: created.id,
          trigger: 'cron' as const,
          decision: 'cron_due' as const,
          scheduledFor: stampFor(i + 1),
          evaluatedAt: stampFor(i + 1),
          completedAt: stampFor(i + 1),
          outcome: 'skipped_stale' as const,
          reasonCode: 'stale' as const,
        })),
      ];
      store.replace({
        ...store.get(created.id)!,
        latestExecution: {
          executionToken: 'tok-live',
          evaluatedAt: stampFor(0),
          trigger: 'cron',
          taskId: 'task-live',
          outcome: 'running',
        },
        executionLedger: seeded,
      });
      expect(store.get(created.id)!.executionLedger).toHaveLength(MAX_LEDGER_ENTRIES + 1);

      // The live task finishes: its ledger row resolves in place (no prune —
      // updateLedgerEntryForTask is length-invariant), so the ledger is briefly
      // still one over the cap, now with zero pending rows.
      await service.recordTaskTerminalOutcome('task-live', 'completed');
      const afterResolve = store.get(created.id)!.executionLedger;
      expect(afterResolve).toHaveLength(MAX_LEDGER_ENTRIES + 1);
      expect(afterResolve.find((e) => e.taskId === 'task-live')).toMatchObject({ outcome: 'completed' });

      // The next append prunes with no pending row to protect, so the ledger
      // converges back to exactly the cap and the formerly-pending row (oldest)
      // is dropped.
      const receipt = await service.reserveExecution(store.get(created.id)!, 'cron', stampFor(MAX_LEDGER_ENTRIES + 1));
      await service.markExecutionOutcome(created.id, receipt.id, 'skipped_stale', 'stale');

      const converged = store.get(created.id)!.executionLedger;
      expect(converged).toHaveLength(MAX_LEDGER_ENTRIES);
      expect(converged.some((e) => e.taskId === 'task-live')).toBe(false);
    });
  });
});

describe('nextConsecutiveFailures', () => {
  it('resets to 0 on a completed run', () => {
    expect(nextConsecutiveFailures(4, 'completed')).toBe(0);
    expect(nextConsecutiveFailures(undefined, 'completed')).toBe(0);
  });

  it('increments on a failed or cancelled run', () => {
    expect(nextConsecutiveFailures(undefined, 'failed')).toBe(1);
    expect(nextConsecutiveFailures(2, 'failed')).toBe(3);
    expect(nextConsecutiveFailures(0, 'cancelled')).toBe(1);
    expect(nextConsecutiveFailures(1, 'cancelled')).toBe(2);
  });
});

/**
 * Park a schedule in the LEGACY fail-closed `consecutive_failures` hold of
 * issue #2353. Since issue #4186 the daemon never writes this state itself (a
 * failing schedule is slowed down, not paused), but holds persisted before
 * #4186 still exist, so re-arm / bulk recovery / re-enable must keep handling
 * them. Applied on top of whatever state the test's real failures produced.
 */
function seedLegacyFailureHold(
  store: ScheduleStore,
  scheduleId: string,
  heldAt = new Date().toISOString(),
): void {
  // A pre-#4186 hold never carried cadence decay.
  const { failureBackoff: _legacyHasNoBackoff, ...current } = store.get(scheduleId)!;
  store.replace({
    ...current,
    enabled: false,
    stopReason: 'consecutive_failures',
    operatorHold: true,
    holdSource: 'daemon',
    heldAt,
  });
}

describe('describeScheduleTerminalReason (issue #3157)', () => {
  it('renders the reason code, adding the provider only for provider_failure', () => {
    expect(describeScheduleTerminalReason(undefined)).toBe('');
    expect(describeScheduleTerminalReason({ reasonCode: 'timeout' })).toBe('timeout');
    expect(describeScheduleTerminalReason({ reasonCode: 'unknown' })).toBe('unknown');
    // Provider is surfaced only when the class is provider_failure.
    expect(
      describeScheduleTerminalReason({ reasonCode: 'provider_failure', provider: 'claude-code' }),
    ).toBe('provider_failure (claude-code)');
    // A stray provider on a non-provider reason is ignored (never leaks).
    expect(
      describeScheduleTerminalReason({ reasonCode: 'timeout', provider: 'claude-code' }),
    ).toBe('timeout');
    // provider_failure with no resolved provider degrades to the bare class.
    expect(describeScheduleTerminalReason({ reasonCode: 'provider_failure' })).toBe('provider_failure');
  });

  it('buildScheduleFailureAlert folds the classified reason into summary and details', () => {
    const alert = buildScheduleFailureAlert(
      { id: 's1', name: 'Belt' },
      3,
      3,
      undefined,
      { reasonCode: 'provider_failure', provider: 'grok-build' },
    );
    expect(alert.summary).toBe('Schedule "Belt" has failed 3 consecutive runs (last failure: provider_failure (grok-build))');
    expect(alert.details).toContain('classified as provider_failure (grok-build)');
    // Issue #4186: the alert says the schedule is slowed, never paused.
    expect(alert.details).toContain('stays enabled');
    expect(alert.summary).not.toContain('auto-paused');
    // No terminalReason → no reason clause (back-compat with legacy fires).
    const bare = buildScheduleFailureAlert({ id: 's1', name: 'Belt' }, 3, 3);
    expect(bare.summary).not.toContain('last failure:');
    expect(bare.details).not.toContain('classified as');
  });
});

describe('ScheduleService consecutive-failure alerting (issue #1665)', () => {
  function alertServiceHarness(
    threshold: number,
    resolveTerminalReason?: (taskId: string) => ScheduleTerminalReason | undefined,
  ): {
    service: ScheduleService;
    store: ScheduleStore;
    dir: string;
    alerts: Array<Extract<ServerMessage, { type: 'alert' }>>;
    cleanup: () => void;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-alert-test-'));
    const store = new ScheduleStore(dir);
    const alerts: Array<Extract<ServerMessage, { type: 'alert' }>> = [];
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      emitAlert: (message) => alerts.push(message),
      getFailureAlertThreshold: () => threshold,
      ...(resolveTerminalReason ? { resolveTerminalReason } : {}),
    });
    return { service, store, dir, alerts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  async function failOnce(service: ScheduleService, store: ScheduleStore, scheduleId: string, scheduledFor: string): Promise<void> {
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', scheduledFor);
    await service.markExecutionOutcome(scheduleId, receipt.id, 'dispatch_failed', 'launch_error', 'boom');
  }

  it('records a cheap probe completion without a task and resets the failure streak (issue #2569)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const schedule = store.create({
        name: 'Kookr Deploy Convergence',
        cron: '* * * * *',
        playbook: { path: 'kookr-deploy-convergence.md', parameters: {} },
        cwd: '/tmp',
      });
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:15:00.000Z');
      await service.markProbeCompleted(schedule.id, receipt.id, {
        reasonCode: 'probe_quiet',
        message: 'deploy-convergence: converged · serving=abc main=abc',
      });

      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(0);
      expect(after.lastRunStatus).toBe('completed');
      expect(after.lastRunTaskId).toBeUndefined();
      expect(after.latestExecution?.outcome).toBe('completed');
      expect(after.latestExecution?.reasonCode).toBe('probe_quiet');
      expect(after.latestExecution?.taskId).toBeUndefined();
      expect(after.latestExecution?.message).toContain('converged');
      expect(after.executionLedger.at(-1)).toEqual(expect.objectContaining({
        outcome: 'completed',
        reasonCode: 'probe_quiet',
        message: 'deploy-convergence: converged · serving=abc main=abc',
      }));
      expect(after.executionLedger.at(-1)?.taskId).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('increments consecutiveFailures on failures and resets it on a completed run', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const schedule = store.create({
        name: 'FailingSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(2);

      // A completed run resets the streak. Drive it through the terminal path.
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:10:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-ok', false);
      await service.recordTaskTerminalOutcome('task-ok', 'completed');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);

      // The counter is surfaced on the API projection without hand-reading the store.
      expect(service.listResponse().schedules[0].consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('emits exactly one warning alert when the streak crosses the threshold', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'CrossingSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(alerts).toHaveLength(0); // below threshold

      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      expect(alerts).toHaveLength(1); // crossed 2
      expect(alerts[0].severity).toBe('warning');
      expect(alerts[0].operationalAlert?.key).toBe(`schedule:failures:${schedule.id}`);
      expect(alerts[0].summary).toContain('CrossingSchedule');
      // The last error message is folded into the operator-facing details.
      expect(alerts[0].details).toContain('boom');

      // A third failure does NOT re-alert (edge-triggered, still firing).
      await failOnce(service, store, schedule.id, '2026-01-01T09:10:00.000Z');
      expect(alerts).toHaveLength(1);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(3);
    } finally {
      cleanup();
    }
  });

  it('emits an info recovery alert when a completed run clears a firing streak', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'RecoverySchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);

      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:10:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-ok', false);
      await service.recordTaskTerminalOutcome('task-ok', 'completed');

      const recovery = alerts.filter((a) => a.operationalAlert?.state === 'recovered');
      expect(recovery).toHaveLength(1);
      expect(recovery[0].severity).toBe('info');
    } finally {
      cleanup();
    }
  });

  // ---- issue #3157: classified failure page + recovery on every re-enable ----

  it('the terminal-path failure alert names the classified failure reason, without claiming a pause (issues #3157, #4186)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2, (taskId) =>
      taskId === 'task-timeout'
        ? { reasonCode: 'timeout', source: 'watchdog', at: '2026-01-01T09:06:00.000Z' }
        : undefined,
    );
    try {
      const schedule = store.create({
        name: 'Requirements-Redundancy Research Loop',
        cron: '* * * * *',
        playbook: { path: 'research.md', parameters: {} },
        cwd: '/tmp',
      });

      // One dispatch failure, then a genuine timeout crash crosses the threshold
      // of 2 on the terminal path. Since #4186 that slows the schedule down
      // instead of pausing it.
      await failToThreshold(service, store, schedule.id, 'task-timeout');

      const after = store.get(schedule.id)!;
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.failureBackoff?.level).toBe(2);
      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].summary).toContain('has failed 2 consecutive runs');
      expect(fired[0].summary).not.toContain('auto-paused');
      // The offline operator now learns WHY the belt died, not just the count.
      expect(fired[0].summary).toContain('(last failure: timeout)');
      expect(fired[0].details).toContain('classified as timeout');
    } finally {
      cleanup();
    }
  });

  it('surfaces the provider on a provider_failure auto-pause alert (issue #3157)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2, () => ({
      reasonCode: 'provider_failure',
      source: 'provider_admission',
      provider: 'claude-code',
      at: '2026-01-01T09:06:00.000Z',
    }));
    try {
      const schedule = store.create({
        name: 'ProviderOutageLoop',
        cron: '* * * * *',
        playbook: { path: 'research.md', parameters: {} },
        cwd: '/tmp',
      });
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-prov', false);
      await service.recordTaskTerminalOutcome('task-prov', 'cancelled', 'oom');

      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].summary).toContain('(last failure: provider_failure (claude-code))');
      // The terminationReason arg is `oom` but the surfaced label is
      // provider_failure — proving the classified reason (resolveTerminalReason),
      // not the raw arg, is what reaches the page. Assert details parity too.
      expect(fired[0].details).toContain('classified as provider_failure (claude-code)');
    } finally {
      cleanup();
    }
  });

  it('surfaces an unknown-class terminal failure on the auto-pause alert (issue #3157, AC1)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2, () => ({
      reasonCode: 'unknown',
      source: 'restart_recovery',
      at: '2026-01-01T09:06:00.000Z',
    }));
    try {
      const schedule = store.create({
        name: 'UnknownDeathLoop',
        cron: '* * * * *',
        playbook: { path: 'research.md', parameters: {} },
        cwd: '/tmp',
      });
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-unknown', false);
      // A hard crash surfaces as `unknown` (session death, not restart-excused).
      await service.recordTaskTerminalOutcome('task-unknown', 'cancelled', 'unknown');

      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].summary).toContain('(last failure: unknown)');
      expect(fired[0].details).toContain('classified as unknown');
    } finally {
      cleanup();
    }
  });

  /**
   * Drive a schedule's failure streak to 2 (the threshold these tests use) via
   * the terminal path: one dispatch failure + one genuine timeout. Fires the
   * `schedule:failures` alert; since #4186 it no longer pauses the schedule.
   */
  async function failToThreshold(service: ScheduleService, store: ScheduleStore, scheduleId: string, taskId: string): Promise<void> {
    await failOnce(service, store, scheduleId, '2026-01-01T09:00:00.000Z');
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', '2026-01-01T09:05:00.000Z');
    await service.markExecutionAccepted(scheduleId, receipt.id, taskId, false);
    await service.recordTaskTerminalOutcome(taskId, 'cancelled', 'timeout');
  }

  it('operator re-enable clears the fired schedule:failures state with one recovery alert (issue #3157)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'ReenableRecovery',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      await failToThreshold(service, store, schedule.id, 'task-a');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
      // A hold left over from before #4186 (the daemon no longer writes one).
      seedLegacyFailureHold(store, schedule.id);

      await service.setEnabled(schedule.id, true);

      const recovery = alerts.filter((a) => a.operationalAlert?.state === 'recovered');
      expect(recovery).toHaveLength(1);
      expect(recovery[0].severity).toBe('info');
      expect(recovery[0].operationalAlert?.key).toBe(`schedule:failures:${schedule.id}`);
      // The re-enable recovery must NOT claim the loop self-healed by completing
      // a run (issue #3157 correctness): no run completed, it was force-cleared.
      expect(recovery[0].summary).toContain('re-enabled');
      expect(recovery[0].summary).not.toContain('completed a run');
      expect(recovery[0].details).toContain('not a completed run');
      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(0);
      expect(after.stopReason).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('transient re-arm clears the fired schedule:failures state with one recovery alert (issue #3157)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(3);
    try {
      const schedule = store.create({
        name: 'LaunchErrorLoop',
        cron: '*/15 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Three launch_error failures cross threshold 3 and fire the alert; the
      // pause itself is a legacy hold seeded below (#4186: no daemon pause).
      await failOnce(service, store, schedule.id, '2026-08-12T12:30:00.000Z');
      await failOnce(service, store, schedule.id, '2026-08-12T12:45:00.000Z');
      await failOnce(service, store, schedule.id, '2026-08-12T13:00:00.000Z');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
      seedLegacyFailureHold(store, schedule.id);
      stampLastEvaluatedAt(store, schedule.id, '2026-08-12T13:00:00.000Z');

      const result = await service.rearmTransientFailureHolds(true, '2026-08-13T08:34:00.000Z');
      expect(result.rearmed.map((r) => r.id)).toEqual([schedule.id]);

      const recovery = alerts.filter((a) => a.operationalAlert?.state === 'recovered');
      expect(recovery).toHaveLength(1);
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('bulk-recover clears the fired schedule:failures state with one recovery alert per schedule (issue #3157)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'BulkRecoverLoop',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      await failToThreshold(service, store, schedule.id, 'task-b');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
      seedLegacyFailureHold(store, schedule.id);

      const result = await service.recoverConsecutiveFailureHolds();
      expect(result.recovered.map((r) => r.id)).toEqual([schedule.id]);

      const recovery = alerts.filter((a) => a.operationalAlert?.state === 'recovered');
      expect(recovery).toHaveLength(1);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('re-enabling a schedule that never crossed the threshold emits no recovery alert (issue #3157 guard)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(3);
    try {
      const schedule = store.create({
        name: 'BelowThresholdToggle',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // One failure (count 1 < threshold 3): no fired alert ever emitted.
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
      // Operator toggles it off then on again.
      await service.setEnabled(schedule.id, false);
      await service.setEnabled(schedule.id, true);

      expect(alerts.filter((a) => a.operationalAlert?.state === 'recovered')).toHaveLength(0);
      // The counter still resets on re-enable (existing #2353 behavior).
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('treats benign skips as neutral — deferrals never trip the counter or alert', async () => {
    // Regression for the false-positive the correctness review caught: a healthy
    // schedule whose task outlives its cron interval records skipped_active /
    // skipped_coalesced every tick; those, an operator drain, and other benign
    // skips must NOT be counted as failures.
    for (const benign of ['skipped_active', 'skipped_coalesced', 'skipped_draining', 'skipped_server_restarting', 'skipped_safe_mode', 'skipped_project_automation', 'skipped_manual', 'deduplicated'] as const) {
      const { service, store, alerts, cleanup } = alertServiceHarness(2);
      try {
        const schedule = store.create({
          name: `Benign-${benign}`,
          cron: '* * * * *',
          playbook: { path: 'daily.md', parameters: {} },
          cwd: '/tmp',
        });

        // Seed one real failure so we can prove the skip carries it forward, not resets it.
        await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
        expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

        // Two benign skips in a row must not climb past 1 nor cross the threshold.
        for (const at of ['2026-01-01T09:05:00.000Z', '2026-01-01T09:10:00.000Z']) {
          const r = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
          await service.markExecutionOutcome(schedule.id, r.id, benign, 'none');
        }
        expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
        expect(store.get(schedule.id)!.lastRunStatus).toBe('skipped');
        expect(alerts).toHaveLength(0);
      } finally {
        cleanup();
      }
    }
  });

  it('coalesces consecutive pause-skip executions in executionLedger on the write path', async () => {
    const { service, store, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'Paused-project-coalesce',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      const ticks = [
        '2026-01-01T09:05:00.000Z',
        '2026-01-01T09:10:00.000Z',
        '2026-01-01T09:15:00.000Z',
      ];
      for (const at of ticks) {
        const r = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionOutcome(schedule.id, r.id, 'skipped_project_automation', 'project_automation', 'Project paused');
      }
      const afterProjectPause = store.get(schedule.id)!.executionLedger;
      expect(afterProjectPause).toHaveLength(1);
      expect(afterProjectPause[0].outcome).toBe('skipped_project_automation');
      expect(afterProjectPause[0].scheduledFor).toBe('2026-01-01T09:15:00.000Z');

      // Switching to SAFE MODE appends a distinct row; a second SAFE MODE tick coalesces into it.
      for (const at of ['2026-01-01T09:20:00.000Z', '2026-01-01T09:25:00.000Z']) {
        const r = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionOutcome(schedule.id, r.id, 'skipped_safe_mode', 'safe_mode', 'Safe mode');
      }
      const afterSafeMode = store.get(schedule.id)!.executionLedger;
      expect(afterSafeMode).toHaveLength(2);
      expect(afterSafeMode.map((e) => e.outcome)).toEqual(['skipped_project_automation', 'skipped_safe_mode']);
      expect(afterSafeMode[1].scheduledFor).toBe('2026-01-01T09:25:00.000Z');
    } finally {
      cleanup();
    }
  });

  it('counts a GENUINE terminal failure (timeout) through recordTaskTerminalOutcome and can fire on it', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'CancelledSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      // A dispatch failure then a genuine timeout crash crosses the threshold of 2.
      // Post-#2521 the live path only counts a `cancelled` whose terminationReason
      // marks a real execution fault (here `timeout` hang-thrash, #2353).
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-cancel', false);
      await service.recordTaskTerminalOutcome('task-cancel', 'cancelled', 'timeout');

      expect(store.get(schedule.id)!.consecutiveFailures).toBe(2);
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it('does NOT count a bare live cancel (`cancelled reason=none`) through recordTaskTerminalOutcome (issue #2521)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'BareCancelSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      // Seed one real failure so we can prove the bare cancel carries it forward,
      // not that it merely started at 0.
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      // An operator/programmatic cancel arrives with no terminationReason — it is
      // a lifecycle stop, not an execution result, and must NOT increment.
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-bare-cancel', false);
      await service.recordTaskTerminalOutcome('task-bare-cancel', 'cancelled');

      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(store.get(schedule.id)!.operatorHold ?? false).toBe(false);
      // Bare cancel did not cross the threshold → no fail-closed alert.
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it('does NOT count a deliberate / self-retried terminal reason (manual/supervisor/provider_transient) at the wiring (issue #2521)', async () => {
    // The highest-risk part of the inversion: pre-#2521 the live path incremented
    // on ANY cancel, so a deliberate operator/controller kill or a self-retried
    // provider blip counted and could fail-close. Lock the new behavior in at the
    // runtime path, not just the pure classifier.
    for (const reason of ['manual', 'supervisor', 'provider_transient'] as const) {
      const { service, store, alerts, cleanup } = alertServiceHarness(2);
      try {
        const schedule = store.create({
          name: `Deliberate-${reason}`,
          cron: '* * * * *',
          playbook: { path: 'daily.md', parameters: {} },
          cwd: '/tmp',
        });

        // Seed one genuine failure so we prove the reason carries it forward, not resets.
        await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
        expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
        await service.markExecutionAccepted(schedule.id, receipt.id, `task-${reason}`, false);
        await service.recordTaskTerminalOutcome(`task-${reason}`, 'cancelled', reason);

        expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
        expect(store.get(schedule.id)!.enabled).toBe(true);
        expect(store.get(schedule.id)!.operatorHold ?? false).toBe(false);
        expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(0);
      } finally {
        cleanup();
      }
    }
  });

  it('reconcileOnStartup evaluates the alert edge on a reconciled crossing (no silent edge loss)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(2);
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      // A GENUINE mid-flight failure (timeout hang-thrash) so reconcile counts it
      // post-#2521 — a bare operator cancel would (correctly) no longer cross.
      taskStore.terminateTask(task.id, { reason: 'timeout', detail: 'hung' });

      const schedule = store.create({
        name: 'ReconcileCrossing',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Seed: one prior failure (counter = 1, threshold - 1) plus a mid-flight
      // run pointing at the cancelled task.
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:05:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
      const before = alerts.length;

      await service.reconcileOnStartup(taskStore);

      // The reconciled cancellation crosses the threshold and fires exactly once.
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(2);
      expect(alerts.length - before).toBe(1);
      expect(alerts[alerts.length - 1].operationalAlert?.state).toBe('fired');
    } finally {
      cleanup();
    }
  });

  it('does not emit when no threshold getter/alert sink is wired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-noalert-test-'));
    try {
      const store = new ScheduleStore(dir);
      // No emitAlert, default threshold (3).
      const service = new ScheduleService({ store, validator: new ScheduleValidator() });
      const schedule = store.create({
        name: 'NoSink',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      for (let i = 0; i < 5; i++) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', `2026-01-01T0${i}:00:00.000Z`);
        await service.markExecutionOutcome(schedule.id, receipt.id, 'dispatch_failed', 'launch_error', 'boom');
      }
      // Counter still maintained even without an alert sink.
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(5);
      // Cadence decay (issue #4186) applies without a sink, and past the default
      // threshold of 3 it never turns into the old #2353 pause.
      const after = store.get(schedule.id)!;
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.failureBackoff?.level).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('slows the schedule down instead of pausing it when consecutiveFailures reaches the threshold (issue #4186, was #2353)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(3);
    try {
      const schedule = store.create({
        name: 'BackoffSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      expect(store.get(schedule.id)!.failureBackoff?.level).toBe(1);
      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(store.get(schedule.id)!.failureBackoff?.level).toBe(2);

      await failOnce(service, store, schedule.id, '2026-01-01T09:10:00.000Z');
      const slowed = store.get(schedule.id)!;
      // Crossing the threshold no longer parks the schedule (#2353 removed)…
      expect(slowed.enabled).toBe(true);
      expect(slowed.stopReason).toBeUndefined();
      expect(slowed.operatorHold).toBeUndefined();
      expect(slowed.holdSource).toBeUndefined();
      expect(slowed.heldAt).toBeUndefined();
      expect(slowed.consecutiveFailures).toBe(3);
      // …it doubles the gap per failure instead: 1-minute cron × 2^3, anchored
      // at the failed fire's own slot.
      expect(slowed.failureBackoff).toEqual({ level: 3, notBefore: '2026-01-01T09:18:00.000Z' });

      expect(service.getStatusSnapshot().schedulesPausedByFailure).toBeUndefined();

      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].summary).toContain('has failed 3 consecutive runs');
      expect(fired[0].summary).not.toContain('auto-paused');
      expect(fired[0].details).not.toContain('stopReason=consecutive_failures');

      // Further failures do not re-alert; they keep the schedule armed and
      // raise the backoff level with the streak.
      await failOnce(service, store, schedule.id, '2026-01-01T09:15:00.000Z');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(4);
      expect(store.get(schedule.id)!.failureBackoff?.level).toBe(4);

      // The first successful run ends the streak and its cadence decay.
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:30:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-ok', false);
      await service.recordTaskTerminalOutcome('task-ok', 'completed');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);
      expect(store.get(schedule.id)!.failureBackoff).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('never auto-pauses the bootstrap-critical merge watchdog (issue #2530)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(3);
    try {
      const watchdog = store.create({
        name: 'PR Merge/Rebase Watchdog',
        cron: '* * * * *',
        playbook: { path: 'pr-merge-rebase-watchdog.md', parameters: {} },
        cwd: '/tmp',
      });

      // Three consecutive failures — the exact streak that slows an ordinary
      // schedule down (#4186; it fail-closed it under #2353).
      await failOnce(service, store, watchdog.id, '2026-01-01T09:00:00.000Z');
      await failOnce(service, store, watchdog.id, '2026-01-01T09:05:00.000Z');
      await failOnce(service, store, watchdog.id, '2026-01-01T09:10:00.000Z');

      const after = store.get(watchdog.id)!;
      // The floor: it stays enabled and is NOT parked behind an operatorHold, so
      // it is always alive to land the fix that would re-arm the fleet.
      expect(after.enabled).toBe(true);
      expect(after.operatorHold).toBeUndefined();
      expect(after.stopReason).toBeUndefined();
      // Counter is still maintained and it still alerts out-of-fleet (#1665) —
      // the alert just does not claim it was paused.
      expect(after.consecutiveFailures).toBe(3);
      // Nor is it slowed down (#4186): it keeps its configured cadence.
      expect(after.failureBackoff).toBeUndefined();
      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].summary).not.toContain('auto-paused');
      expect(service.getStatusSnapshot().schedulesPausedByFailure).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('regression: a fleet cascade slows the general fleet but never the merge watchdog (issues #2530, #4186)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const general = ['Cross-Repo Orchestrator', 'Queue Feeder', 'Incident Sentinel'].map((name, i) =>
        store.create({
          name,
          cron: '* * * * *',
          playbook: { path: `general-${i}.md`, parameters: {} },
          cwd: '/tmp',
        }),
      );
      const watchdog = store.create({
        name: 'PR Merge/Rebase Watchdog',
        cron: '* * * * *',
        playbook: { path: 'pr-merge-rebase-watchdog.md', parameters: {} },
        cwd: '/tmp',
      });

      // The cascade: every schedule, including the watchdog, fails 3× in the
      // same window.
      const all = [...general, watchdog];
      for (const s of all) {
        for (let i = 0; i < 3; i++) {
          await failOnce(service, store, s.id, `2026-01-01T1${i}:00:00.000Z`);
        }
      }

      // The general fleet stays armed but backs off (#4186 replaced the #2353
      // fail-closed pause with cadence decay).
      for (const s of general) {
        const slowed = store.get(s.id)!;
        expect(slowed.enabled).toBe(true);
        expect(slowed.stopReason).toBeUndefined();
        expect(slowed.operatorHold).toBeUndefined();
        expect(slowed.failureBackoff?.level).toBe(3);
      }

      // The recovery floor holds: the merge watchdog is still enabled and keeps
      // its configured cadence…
      const wd = store.get(watchdog.id)!;
      expect(wd.enabled).toBe(true);
      expect(wd.operatorHold).toBeUndefined();
      expect(wd.consecutiveFailures).toBe(3);
      expect(wd.failureBackoff).toBeUndefined();

      // …and can still land a PR: a subsequent fire reserves, accepts, and
      // completes, clearing its own streak.
      const receipt = await service.reserveExecution(store.get(watchdog.id)!, 'cron', '2026-01-01T14:00:00.000Z');
      await service.markExecutionAccepted(watchdog.id, receipt.id, 'task-land', false);
      await service.recordTaskTerminalOutcome('task-land', 'completed');
      const recovered = store.get(watchdog.id)!;
      expect(recovered.enabled).toBe(true);
      expect(recovered.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('re-enable of a legacy hold clears the consecutive-failure counter and stopReason (issues #2353, #4186)', async () => {
    const { service, store, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'ReenableSchedule',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(2);
      // A hold persisted before #4186 (the daemon no longer writes one).
      seedLegacyFailureHold(store, schedule.id);
      expect(service.getStatusSnapshot().schedulesPausedByFailure?.map((s) => s.id)).toEqual([schedule.id]);

      const resumed = await service.setEnabled(schedule.id, true);
      expect(resumed.enabled).toBe(true);
      expect(resumed.stopReason).toBeUndefined();
      expect(resumed.consecutiveFailures).toBe(0);
      expect(resumed.operatorHold).toBeUndefined();
      expect(service.getStatusSnapshot().schedulesPausedByFailure).toBeUndefined();

      // A single new failure after re-enable starts the streak over (backoff
      // level 1, not the old counter).
      await failOnce(service, store, schedule.id, '2026-01-01T09:10:00.000Z');
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
      expect(store.get(schedule.id)!.failureBackoff?.level).toBe(1);

      // An operator re-enable also drops the cadence decay (#4186).
      await service.setEnabled(schedule.id, true);
      expect(store.get(schedule.id)!.failureBackoff).toBeUndefined();
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('persists the failure backoff, not a pause, across store reload (issue #4186, was #2353)', async () => {
    const { service, store, dir, cleanup } = alertServiceHarness(2);
    try {
      const schedule = store.create({
        name: 'PersistBackoff',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      await failOnce(service, store, schedule.id, '2026-01-01T09:00:00.000Z');
      await failOnce(service, store, schedule.id, '2026-01-01T09:05:00.000Z');
      const backoff = store.get(schedule.id)!.failureBackoff;
      expect(backoff?.level).toBe(2);
      await store.persist();

      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      const row = reloaded.get(schedule.id)!;
      expect(row.enabled).toBe(true);
      expect(row.stopReason).toBeUndefined();
      expect(row.operatorHold).toBeUndefined();
      expect(row.consecutiveFailures).toBe(2);
      // A restart keeps the slowed cadence.
      expect(row.failureBackoff).toEqual(backoff);
    } finally {
      cleanup();
    }
  });

  // ---- issue #3085: declarative recovery-critical policy + provider backoff ----

  async function failOnProvider(
    service: ScheduleService,
    store: ScheduleStore,
    scheduleId: string,
    scheduledFor: string,
    provider: string,
  ): Promise<void> {
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', scheduledFor);
    await service.markExecutionOutcome(
      scheduleId,
      receipt.id,
      'dispatch_failed',
      'launch_error',
      'boot failed',
      { attemptedProvider: provider },
    );
  }

  it('never auto-pauses a DECLARED recovery_critical schedule and remembers the failed provider (issue #3085)', async () => {
    const { service, store, alerts, cleanup } = alertServiceHarness(3);
    try {
      const sentinel = store.create({
        name: 'Earnings Watch Orchestration Supervisor',
        cron: '11,41 * * * *',
        playbook: { path: 'earnings-watch-supervisor.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'round-robin',
        failurePolicy: 'recovery_critical',
      });

      // Three consecutive provider/boot failures on claude-code — the exact
      // streak that backs an ordinary schedule off (#4186).
      await failOnProvider(service, store, sentinel.id, '2026-09-09T11:11:00.000Z', 'claude-code');
      await failOnProvider(service, store, sentinel.id, '2026-09-09T11:41:00.000Z', 'claude-code');
      await failOnProvider(service, store, sentinel.id, '2026-09-09T12:11:00.000Z', 'claude-code');

      const after = store.get(sentinel.id)!;
      // AC2: three failures cannot permanently disable it — backoff + alert, not a hold.
      expect(after.enabled).toBe(true);
      expect(after.operatorHold).toBeUndefined();
      expect(after.stopReason).toBeUndefined();
      expect(after.consecutiveFailures).toBe(3);
      // Recovery-critical: no cadence decay either (#4186) — its liveness gates recovery.
      expect(after.failureBackoff).toBeUndefined();
      // The backoff: the boot-broken provider is remembered for the next fire.
      expect(after.recentProviderFailures?.map((f) => f.provider)).toEqual(['claude-code']);
      // An operational alert is recorded (out-of-fleet visibility): the
      // consecutive-failure alert, keyed per schedule, and NOT a paused alert.
      const fired = alerts.filter((a) => a.operationalAlert?.state === 'fired');
      expect(fired).toHaveLength(1);
      expect(fired[0].operationalAlert?.key).toBe(`schedule:failures:${sentinel.id}`);
      expect(fired[0].operationalAlert?.metric).toBe('schedule_consecutive_failures');
      expect(fired[0].summary).not.toContain('auto-paused');
      // The failed provider is on the ledger as the attempted provider (AC5).
      expect(after.latestExecution?.attemptedProvider).toBe('claude-code');
      expect(after.executionLedger.at(-1)?.attemptedProvider).toBe('claude-code');
    } finally {
      cleanup();
    }
  });

  it('a general (default-policy) schedule gets cadence decay, not a pause, on the same streak (issues #3085 AC4, #4186)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const general = store.create({
        name: 'ordinary loop',
        cron: '11,41 * * * *',
        playbook: { path: 'ordinary.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'round-robin',
      });
      await failOnProvider(service, store, general.id, '2026-09-09T11:11:00.000Z', 'claude-code');
      await failOnProvider(service, store, general.id, '2026-09-09T11:41:00.000Z', 'claude-code');
      await failOnProvider(service, store, general.id, '2026-09-09T12:11:00.000Z', 'claude-code');
      const after = store.get(general.id)!;
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
      expect(after.consecutiveFailures).toBe(3);
      // Unlike the recovery-critical sentinel above, it is slowed: 30-minute
      // gap × 2^3 = 4 h from the 12:11 slot.
      expect(after.failureBackoff).toEqual({ level: 3, notBefore: '2026-09-09T16:11:00.000Z' });
      // General schedules do not maintain provider-failure memory.
      expect(after.recentProviderFailures).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('clears a provider from memory when it later launches cleanly, and records requested vs attempted (issue #3085 AC5)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const sentinel = store.create({
        name: 'sentinel',
        cron: '11,41 * * * *',
        playbook: { path: 'sentinel.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'round-robin',
        failurePolicy: 'recovery_critical',
      });
      // Fire 1: claude-code boot-fails → remembered.
      await failOnProvider(service, store, sentinel.id, '2026-09-09T11:11:00.000Z', 'claude-code');
      expect(store.get(sentinel.id)!.recentProviderFailures?.map((f) => f.provider)).toEqual(['claude-code']);

      // Fire 2: rotation backs off to codex-cli, which launches cleanly.
      const receipt = await service.reserveExecution(store.get(sentinel.id)!, 'cron', '2026-09-09T11:41:00.000Z');
      await service.markExecutionAccepted(sentinel.id, receipt.id, 'task-2', false, {
        reasonCode: 'provider_backoff',
        requestedProvider: 'claude-code',
        attemptedProvider: 'codex-cli',
      });

      const after = store.get(sentinel.id)!;
      // codex-cli was never in memory, so this step verifies that clearing a
      // provider preserves a still-broken sibling (claude-code) — the real
      // clear-on-recovery is exercised at fire 3 below.
      expect(after.recentProviderFailures?.map((f) => f.provider)).toEqual(['claude-code']);
      // Ledger distinguishes originally selected from actually attempted.
      expect(after.latestExecution?.requestedProvider).toBe('claude-code');
      expect(after.latestExecution?.attemptedProvider).toBe('codex-cli');
      expect(after.executionLedger.at(-1)?.requestedProvider).toBe('claude-code');
      expect(after.executionLedger.at(-1)?.attemptedProvider).toBe('codex-cli');
      expect(after.latestExecution?.reasonCode).toBe('provider_backoff');

      // Fire 3: claude-code itself recovers and launches cleanly → cleared.
      const r3 = await service.reserveExecution(store.get(sentinel.id)!, 'cron', '2026-09-09T12:11:00.000Z');
      await service.markExecutionAccepted(sentinel.id, r3.id, 'task-3', false, {
        attemptedProvider: 'claude-code',
      });
      expect(store.get(sentinel.id)!.recentProviderFailures).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('a human hold on a recovery-critical schedule is authoritative and never auto-cleared (issue #3085 AC3)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const sentinel = store.create({
        name: 'sentinel',
        cron: '11,41 * * * *',
        playbook: { path: 'sentinel.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'round-robin',
        failurePolicy: 'recovery_critical',
      });
      // Operator explicitly pauses it.
      const held = await service.setEnabled(sentinel.id, false, { operatorHold: true });
      expect(held.operatorHold).toBe(true);
      expect(held.holdSource).toBe('operator');

      // A late fire failure records its outcome but must not clear the operator
      // hold or re-enable the schedule.
      await failOnProvider(service, store, sentinel.id, '2026-09-09T11:11:00.000Z', 'claude-code');
      const after = store.get(sentinel.id)!;
      expect(after.enabled).toBe(false);
      expect(after.operatorHold).toBe(true);
      expect(after.holdSource).toBe('operator');

      // The automated re-arm sweep (issue #2459) must also leave a human hold
      // authoritative — an `operator`-sourced hold is never auto-cleared, even
      // on a recovery-critical schedule.
      await service.rearmTransientFailureHolds(true, '2027-01-01T00:00:00.000Z');
      const swept = store.get(sentinel.id)!;
      expect(swept.enabled).toBe(false);
      expect(swept.operatorHold).toBe(true);
      expect(swept.holdSource).toBe('operator');
    } finally {
      cleanup();
    }
  });

  it('reconcile maps terminated (timeout) tasks to cancelled so the streak increments (issue #2353)', async () => {
    const { service, store, cleanup } = alertServiceHarness(3);
    try {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      taskStore.terminateTask(task.id, { reason: 'timeout', detail: 'hung' });

      const schedule = store.create({
        name: 'TimeoutReconcile',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);

      await service.reconcileOnStartup(taskStore);

      const after = store.get(schedule.id)!;
      expect(after.lastRunStatus).toBe('cancelled');
      expect(after.consecutiveFailures).toBe(1);
      expect(after.latestExecution?.outcome).toBe('cancelled');
    } finally {
      cleanup();
    }
  });
});

describe('ScheduleService overlap-skip rows survive the run closing (issue #4356)', () => {
  const RUN_COST: ScheduleLedgerEnrichment = {
    tokenUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2 },
    mergeCommit: 'abc1234',
  };

  async function withRunAndTwoSkips(
    taskId: string,
    testFn: (service: ScheduleService, store: ScheduleStore, scheduleId: string) => Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-skip-rollup-4356-'));
    try {
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({
        store,
        validator: new ScheduleValidator(),
        resolveLedgerEnrichment: (id) => (id === taskId ? RUN_COST : undefined),
      });
      const schedule = store.create({
        name: 'Overlapping belt',
        cron: '*/15 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const run = await service.reserveExecution(schedule, 'cron', '2026-12-01T10:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, run.id, taskId, false);
      // The next two cron ticks find the run still active; each skip row
      // carries the blocking run's taskId as its pointer.
      for (const scheduledFor of ['2026-12-01T10:15:00.000Z', '2026-12-01T10:30:00.000Z']) {
        const skip = await service.reserveExecution(store.get(schedule.id)!, 'cron', scheduledFor);
        await service.markExecutionOutcome(
          schedule.id,
          skip.id,
          'skipped_active',
          'previous_run_active',
          'Previous run still active',
          { blockingTaskId: taskId },
        );
      }
      const skips = store.get(schedule.id)!.executionLedger.filter((row) => row.outcome === 'skipped_active');
      expect(skips.map((row) => row.taskId)).toEqual([taskId, taskId]);
      await testFn(service, store, schedule.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Startup reconcile only closes a run whose latest execution is still
  // mid-flight. Put the latest pointer back on the run, as a ledger persisted
  // with the run still `running` and skip rows behind it reads at boot.
  function latestBackOnTheRun(store: ScheduleStore, scheduleId: string): void {
    const schedule = store.get(scheduleId)!;
    store.replace({ ...schedule, latestExecution: { ...schedule.latestExecution!, outcome: 'running', reasonCode: 'none' } });
  }

  function expectOneCountedRun(
    store: ScheduleStore,
    scheduleId: string,
    outcome: ScheduleExecutionOutcome,
    { withCost }: { withCost: boolean },
  ): void {
    const schedule = store.get(scheduleId)!;
    const rollup = computeScheduleRollup(schedule, '2026-12-01T12:00:00.000Z');
    expect(rollup.outcomes[outcome]).toBe(1);
    expect(rollup.outcomes.skipped_active).toBe(2);
    if (withCost) {
      expect(rollup.costUsd).toBe(2);
      expect(rollup.merged).toBe(1);
    }
  }

  it('a live completion closes only the run row, not the overlap-skip rows', async () => {
    await withRunAndTwoSkips('task-run', async (service, store, scheduleId) => {
      await service.recordTaskTerminalOutcome('task-run', 'completed');

      expectOneCountedRun(store, scheduleId, 'completed', { withCost: true });
    });
  });

  it('startup reconcile closes only the run row, not the overlap-skip rows', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Scheduled work', '/tmp');
    taskStore.startTask(task.id);
    taskStore.completeTask(task.id);
    await withRunAndTwoSkips(task.id, async (service, store, scheduleId) => {
      latestBackOnTheRun(store, scheduleId);

      await service.reconcileOnStartup(taskStore);

      // Reconcile joins cost from the task record, which has none here.
      expectOneCountedRun(store, scheduleId, 'completed', { withCost: false });
    });
  });

  it('startup reconcile of a vanished task marks only the run row unknown', async () => {
    await withRunAndTwoSkips('task-gone', async (service, store, scheduleId) => {
      latestBackOnTheRun(store, scheduleId);

      await service.reconcileOnStartup(new TaskStore());

      const outcomes = store.get(scheduleId)!.executionLedger.map((row) => row.outcome);
      expect(outcomes.filter((o) => o === 'unknown_after_restart')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'skipped_active')).toHaveLength(2);
    });
  });
});

describe('ScheduleService overlap-skip vs consecutiveFailures (issue #2458)', () => {
  function overlapHarness(): {
    service: ScheduleService;
    store: ScheduleStore;
    cleanup: () => void;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-overlap-2458-'));
    const store = new ScheduleStore(dir);
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      getFailureAlertThreshold: () => 3,
    });
    return { service, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  async function overlapOnce(
    service: ScheduleService,
    store: ScheduleStore,
    scheduleId: string,
    scheduledFor: string,
  ): Promise<void> {
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', scheduledFor);
    await service.markExecutionOutcome(
      scheduleId,
      receipt.id,
      'skipped_active',
      'previous_run_active',
      'Previous run still active',
      { blockingTaskId: 'task-still-running' },
    );
  }

  it('three consecutive "Previous run still active" outcomes leave enabled and do not increment', async () => {
    const { service, store, cleanup } = overlapHarness();
    try {
      const schedule = store.create({
        name: 'Lucy Orchestration Effectiveness',
        cron: '*/30 * * * *',
        playbook: { path: 'lucy-orchestration-effectiveness.md', parameters: {} },
        cwd: '/tmp',
      });

      await overlapOnce(service, store, schedule.id, '2026-08-12T10:30:00.000Z');
      await overlapOnce(service, store, schedule.id, '2026-08-12T11:00:00.000Z');
      await overlapOnce(service, store, schedule.id, '2026-08-12T11:30:00.000Z');

      const after = store.get(schedule.id)!;
      expect(after.enabled).toBe(true);
      expect(after.consecutiveFailures ?? 0).toBe(0);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
      expect(after.lastRunStatus).toBe('skipped');
      expect(after.latestExecution).toMatchObject({
        outcome: 'skipped_active',
        reasonCode: 'previous_run_active',
        message: 'Previous run still active',
      });
    } finally {
      cleanup();
    }
  });

  it('merge-watchdog overlap-skip (prior task still inProgress) does not write lastRunStatus=failed (issue #2568)', async () => {
    // Incident 2026-08-17: the PR merge/rebase watchdog's 08:45 tick correctly
    // recorded skipped_active / previous_run_active because the 08:34 task was
    // still inProgress. The skip left lastRunStatus=failed and
    // consecutiveFailures=5 — a leftover from earlier genuine faults that
    // `...schedule` kept in place because markExecutionOutcome only wrote
    // lastRunStatus on a failure. The watchdog is bootstrap-critical so it
    // stays enabled; another few of those skips would not pause it, but the
    // failed status is what operators (and fail-closed bookkeeping) read.
    const { service, store, cleanup } = overlapHarness();
    try {
      const schedule = store.create({
        name: 'Kookr PR merge/rebase watchdog',
        cron: '*/15 * * * *',
        playbook: { path: 'pr-merge-rebase-watchdog.md', parameters: {} },
        cwd: '/tmp',
      });

      const accepted = await service.reserveExecution(
        store.get(schedule.id)!,
        'cron',
        '2026-08-17T08:34:00.000Z',
      );
      await service.markExecutionAccepted(schedule.id, accepted.id, 'task-86567b85', false);
      store.replace({
        ...store.get(schedule.id)!,
        consecutiveFailures: 5,
        lastRunStatus: 'failed',
      });

      const skipReceipt = await service.reserveExecution(
        store.get(schedule.id)!,
        'cron',
        '2026-08-17T08:45:00.000Z',
      );
      await service.markExecutionOutcome(
        schedule.id,
        skipReceipt.id,
        'skipped_active',
        'previous_run_active',
        'Previous run still active',
        { blockingTaskId: 'task-86567b85' },
      );

      const afterSkip = store.get(schedule.id)!;
      expect(afterSkip.latestExecution).toMatchObject({
        outcome: 'skipped_active',
        reasonCode: 'previous_run_active',
        message: 'Previous run still active',
        taskId: 'task-86567b85',
      });
      expect(afterSkip.lastRunStatus).toBe('skipped');
      expect(afterSkip.lastRunStatus).not.toBe('failed');
      expect(afterSkip.consecutiveFailures).toBe(5);
      expect(afterSkip.enabled).toBe(true);
      expect(afterSkip.operatorHold ?? false).toBe(false);

      // A coalesced tick (previous fire still pending) is the same class.
      const coalesceReceipt = await service.reserveExecution(
        store.get(schedule.id)!,
        'cron',
        '2026-08-17T09:00:00.000Z',
      );
      await service.markExecutionOutcome(
        schedule.id,
        coalesceReceipt.id,
        'skipped_coalesced',
        'previous_run_pending',
        'Previous fire is still pending launch',
        { blockingTaskId: 'task-86567b85' },
      );
      expect(store.get(schedule.id)!.lastRunStatus).toBe('skipped');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(5);

      // A genuine launch failure after the skip still increments and writes failed.
      const failReceipt = await service.reserveExecution(
        store.get(schedule.id)!,
        'cron',
        '2026-08-17T09:15:00.000Z',
      );
      await service.markExecutionOutcome(
        schedule.id,
        failReceipt.id,
        'dispatch_failed',
        'launch_error',
        'boom',
      );
      const afterFail = store.get(schedule.id)!;
      expect(afterFail.lastRunStatus).toBe('failed');
      expect(afterFail.consecutiveFailures).toBe(6);
    } finally {
      cleanup();
    }
  });

  it('a later cancel of the blocking task does not rewrite the skip as a failure', async () => {
    const { service, store, cleanup } = overlapHarness();
    try {
      const schedule = store.create({
        name: 'OverlapThenCancel',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      const accepted = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-08-12T10:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, accepted.id, 'task-still-running', false);
      await overlapOnce(service, store, schedule.id, '2026-08-12T10:30:00.000Z');
      expect(store.get(schedule.id)!.latestExecution?.taskId).toBe('task-still-running');
      expect(store.get(schedule.id)!.consecutiveFailures ?? 0).toBe(0);

      await service.recordTaskTerminalOutcome('task-still-running', 'cancelled');

      const after = store.get(schedule.id)!;
      expect(after.latestExecution?.outcome).toBe('skipped_active');
      expect(after.latestExecution?.reasonCode).toBe('previous_run_active');
      expect(after.latestExecution?.message).toBe('Previous run still active');
      expect(after.lastRunStatus).toBe('skipped');
      expect(after.lastRunStatus).not.toBe('cancelled');
      expect(after.consecutiveFailures ?? 0).toBe(0);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      const ledger = after.executionLedger;
      expect(ledger.find((row) => row.outcome === 'skipped_active')).toMatchObject({
        reasonCode: 'previous_run_active',
        taskId: 'task-still-running',
      });
      expect(ledger.find((row) => row.outcome === 'cancelled')).toMatchObject({
        taskId: 'task-still-running',
      });
    } finally {
      cleanup();
    }
  });

  it('real consecutive dispatch_failed / launch_error still count and back the schedule off (issue #4186, was the #2353 pause)', async () => {
    const { service, store, cleanup } = overlapHarness();
    try {
      const schedule = store.create({
        name: 'Requirements-Redundancy',
        cron: '* * * * *',
        playbook: { path: 'research.md', parameters: {} },
        cwd: '/tmp',
      });

      for (const at of ['2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z', '2026-08-12T10:10:00.000Z']) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionOutcome(schedule.id, receipt.id, 'dispatch_failed', 'launch_error', 'boom');
      }

      const slowed = store.get(schedule.id)!;
      expect(slowed.consecutiveFailures).toBe(3);
      expect(slowed.failureBackoff?.level).toBe(3);
      expect(slowed.enabled).toBe(true);
      expect(slowed.stopReason).toBeUndefined();
      expect(slowed.operatorHold).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe('isGenuineExecutionFailure (issue #2521 — the single classifier)', () => {
  it('counts `dispatch_failed`: the schedule launch machinery itself failed', () => {
    expect(isGenuineExecutionFailure('dispatch_failed', { reasonCode: 'launch_error' })).toBe(true);
    expect(isGenuineExecutionFailure('dispatch_failed', { reasonCode: 'pending_queue_full' })).toBe(true);
    // No context needed — a dispatch failure is genuine regardless of reason.
    expect(isGenuineExecutionFailure('dispatch_failed')).toBe(true);
  });

  it('counts a `cancelled` run whose task genuinely ran and failed (timeout / oom)', () => {
    // Hang-thrash (#2353) and OOM are real execution faults.
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'timeout' })).toBe(true);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'oom' })).toBe(true);
  });

  it('counts a LIVE `unknown` crash only when no graceful redeploy was in flight', () => {
    // On the LIVE path `unknown` is ambiguous — a hard crash while the server was
    // up reconciles to `unknown` too. The redeploy marker is the only thing that
    // excuses it there.
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown', serverRestartActive: false })).toBe(true);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown', serverRestartActive: true })).toBe(false);
    // Marker defaults to absent → the live hard-crash reading, still counts.
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown' })).toBe(true);
  });

  it('never counts an `unknown` reconciled after restart, marker or not (issue #2539)', () => {
    // A boot reconcile only runs post-restart and only reaches a run that was
    // mid-flight when the process stopped, so its `unknown` death is
    // restart-induced by construction — excused whether or not a graceful
    // `server-restarting.json` marker exists (host freeze / reboot / power loss
    // write none). This is what stops a reboot from tripping the #2353 breaker.
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown', reconciledAfterRestart: true })).toBe(false);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown', reconciledAfterRestart: true, serverRestartActive: false })).toBe(false);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'unknown', reconciledAfterRestart: true, serverRestartActive: true })).toBe(false);
    // Genuine resource-exhaustion reasons still count even at reconcile, so a job
    // that truly OOMs / hangs every run still fail-closes.
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'timeout', reconciledAfterRestart: true })).toBe(true);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: 'oom', reconciledAfterRestart: true })).toBe(true);
  });

  it('never counts `cancelled reason=none` — a bare/operator/reconciliation cancel', () => {
    // The 2026-08-14 category error: a cancel with no execution-failure evidence.
    expect(isGenuineExecutionFailure('cancelled')).toBe(false);
    expect(isGenuineExecutionFailure('cancelled', { terminationReason: undefined })).toBe(false);
  });

  it('never counts lifecycle / deliberate terminations of a `cancelled` run', () => {
    // Redeploy artifact, deliberate operator/controller kills, and the
    // self-retried provider blip are not the schedule's execution failing.
    for (const reason of ['server-restart', 'manual', 'supervisor', 'provider_transient'] as const) {
      expect(isGenuineExecutionFailure('cancelled', { terminationReason: reason, serverRestartActive: false })).toBe(false);
      expect(isGenuineExecutionFailure('cancelled', { terminationReason: reason, serverRestartActive: true })).toBe(false);
    }
  });

  it('never counts overlap-skips (previous_run_active / skipped_active) — issue #2458', () => {
    expect(isGenuineExecutionFailure('skipped_active', { reasonCode: 'previous_run_active' })).toBe(false);
    expect(isGenuineExecutionFailure('skipped_coalesced', { reasonCode: 'previous_run_pending' })).toBe(false);
  });

  it('never counts any other infra-lifecycle outcome (default-deny)', () => {
    const lifecycle: ScheduleExecutionOutcome[] = [
      'completed', 'running', 'queued', 'queued_capacity', 'parked_dependency', 'deduplicated',
      'skipped_capacity', 'skipped_draining', 'skipped_server_restarting',
      'skipped_safe_mode', 'skipped_project_automation', 'skipped_manual', 'skipped_stale',
      'skipped_relaunch_locked', 'skipped_provider_paused', 'skipped_playbook_drift', 'unknown_after_restart',
    ];
    for (const outcome of lifecycle) {
      expect(isGenuineExecutionFailure(outcome)).toBe(false);
    }
  });

  it('defaults a FUTURE/unknown lifecycle outcome to NOT counting (cannot silently regress)', () => {
    // The whole point of the inversion (#2521): a new outcome added to the union
    // later must be non-incrementing by construction, not counted-until-exempted.
    // Cast models a literal this predicate has never seen.
    const futureOutcome = 'skipped_some_new_lifecycle_state' as ScheduleExecutionOutcome;
    expect(isGenuineExecutionFailure(futureOutcome)).toBe(false);
    expect(isGenuineExecutionFailure(futureOutcome, { terminationReason: 'timeout' })).toBe(false);
  });
});

describe('ScheduleService restart reconciliation vs consecutiveFailures (issue #2512)', () => {
  // `serverRestarting` mimics a fresh `server-restarting.json` marker — a
  // graceful redeploy actually in flight. Defaults to true (the outage case);
  // pass false to model a hard crash while the server was down (no marker).
  function harness(serverRestarting = true): {
    service: ScheduleService;
    store: ScheduleStore;
    alerts: Array<Extract<ServerMessage, { type: 'alert' }>>;
    cleanup: () => void;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-restart-2512-'));
    const store = new ScheduleStore(dir);
    const alerts: Array<Extract<ServerMessage, { type: 'alert' }>> = [];
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      getFailureAlertThreshold: () => 3,
      emitAlert: (message) => alerts.push(message),
      isServerRestarting: () => serverRestarting,
    });
    return { service, store, alerts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  // A scheduled fire that was mid-flight when the process restarted: an accepted
  // task whose sessions die during a redeploy is terminated `unknown` by
  // reconcile(), so at boot its schedule sees a terminal task and records a
  // `cancelled` reconciled_after_restart outcome. That must NOT count.
  function midFlightThenTerminated(reason: 'server-restart' | 'unknown' | 'timeout'): {
    taskStore: TaskStore;
    taskId: string;
  } {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Run scheduled work', '/tmp');
    taskStore.startTask(task.id);
    taskStore.terminateTask(task.id, { reason });
    return { taskStore, taskId: task.id };
  }

  async function seedMidFlight(
    service: ScheduleService,
    store: ScheduleStore,
    scheduleId: string,
    taskId: string,
    scheduledFor: string,
  ): Promise<void> {
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', scheduledFor);
    await service.markExecutionAccepted(scheduleId, receipt.id, taskId, false);
  }

  it('three restart-reconciled cancels in a row leave the schedule enabled (the 2026-08-14 outage)', async () => {
    const { service, store, alerts, cleanup } = harness();
    try {
      const schedule = store.create({
        name: 'Kookr Queue Feeder',
        cron: '* * * * *',
        playbook: { path: 'queue-feeder.md', parameters: {} },
        cwd: '/tmp',
      });

      // Simulate three restart storms: each boot reconciles a mid-flight fire
      // whose task the restart killed (reconcile → `unknown`).
      let n = 0;
      for (const at of ['2026-08-14T10:00:00.000Z', '2026-08-14T10:05:00.000Z', '2026-08-14T10:10:00.000Z']) {
        const { taskStore, taskId } = midFlightThenTerminated('unknown');
        await seedMidFlight(service, store, schedule.id, taskId, at);
        await service.reconcileOnStartup(taskStore);
        n += 1;
      }
      expect(n).toBe(3);

      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures ?? 0).toBe(0);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
      // Still recorded truthfully as reconciled cancels, just not counted.
      expect(after.latestExecution?.outcome).toBe('cancelled');
      expect(after.latestExecution?.reasonCode).toBe('reconciled_after_restart');
      // No fail-closed alert fires for restart churn.
      expect(alerts).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it('exempts a boot-reconciled cancel regardless of terminationReason (server-restart or unknown)', async () => {
    for (const reason of ['server-restart', 'unknown'] as const) {
      const { service, store, cleanup } = harness();
      try {
        const schedule = store.create({
          name: `Reconciled-${reason}`,
          cron: '* * * * *',
          playbook: { path: 'daily.md', parameters: {} },
          cwd: '/tmp',
        });
        const { taskStore, taskId } = midFlightThenTerminated(reason);
        await seedMidFlight(service, store, schedule.id, taskId, '2026-08-14T09:05:00.000Z');

        await service.reconcileOnStartup(taskStore);

        const after = store.get(schedule.id)!;
        expect(after.consecutiveFailures ?? 0).toBe(0);
        expect(after.enabled).toBe(true);
        expect(after.latestExecution?.outcome).toBe('cancelled');
        expect(after.latestExecution?.reasonCode).toBe('reconciled_after_restart');
      } finally {
        cleanup();
      }
    }
  });

  it('does NOT count a boot-reconciled `unknown` even when NO redeploy marker is present (host freeze / reboot — issue #2539)', async () => {
    // Supersedes the earlier #2512 reading (a Codex finding that a marker-less
    // boot `unknown` should keep counting as a "hard crash while down"). Issue
    // #2539 governs: a host freeze / reboot / power loss writes no
    // `server-restarting.json` marker, yet reconcileOnStartup only runs
    // post-restart and only reaches a run that was mid-flight when the process
    // stopped — so that `unknown` death is restart-induced by construction and
    // must not, by itself, drive the schedule toward operatorHold (acceptance #1).
    // Genuine resource-exhaustion reasons (`timeout`/`oom`) still count at
    // reconcile, and the LIVE path still counts a marker-less `unknown`, so a
    // truly broken job still fail-closes.
    const { service, store, alerts, cleanup } = harness(/* serverRestarting */ false);
    try {
      const schedule = store.create({
        name: 'HostFreezeReboot',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const unknownRun = midFlightThenTerminated('unknown');
      await seedMidFlight(service, store, schedule.id, unknownRun.taskId, '2026-08-14T09:00:00.000Z');
      await service.reconcileOnStartup(unknownRun.taskStore);
      expect(store.get(schedule.id)!.consecutiveFailures ?? 0).toBe(0);

      // A `server-restart` reason is likewise exempt.
      const restartRun = midFlightThenTerminated('server-restart');
      await seedMidFlight(service, store, schedule.id, restartRun.taskId, '2026-08-14T09:05:00.000Z');
      await service.reconcileOnStartup(restartRun.taskStore);
      expect(store.get(schedule.id)!.consecutiveFailures ?? 0).toBe(0);
      expect(store.get(schedule.id)!.enabled).toBe(true);
      expect(alerts).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it('a genuine reaped hang (timeout) reconciled after restart STILL counts and backs off at 3 (issue #4186, breaker preserved)', async () => {
    // The excuse is scoped to `unknown` (ambiguous, host-freeze-shaped). A
    // `timeout` means the hung-task reaper actively caught a run past the silence
    // threshold — real hang-thrash (#2353) that must still trip even across
    // restarts, so a genuinely broken loop cannot hide behind a reboot.
    const { service, store, cleanup } = harness(/* serverRestarting */ false);
    try {
      const schedule = store.create({
        name: 'HangThrashAcrossRestarts',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      for (const at of ['2026-08-14T10:00:00.000Z', '2026-08-14T10:05:00.000Z', '2026-08-14T10:10:00.000Z']) {
        const { taskStore, taskId } = midFlightThenTerminated('timeout');
        await seedMidFlight(service, store, schedule.id, taskId, at);
        await service.reconcileOnStartup(taskStore);
      }
      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(3);
      expect(after.failureBackoff?.level).toBe(3);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('reproduces issue #2539: a host outage (reboot → zombie carryover → outage-window dispatch_failed) does not trip operatorHold', async () => {
    // The exact evidence trace from the issue, on a 30-minute safety-net cadence.
    // No graceful redeploy marker anywhere — this is a host freeze/reboot, not a
    // `prod-restart`. Before this fix the reboot-reconciled `unknown` counted, and
    // together with the outage-window dispatch_failed the streak crossed 3 and set
    // a permanent silent operatorHold that disabled the pagers themselves for days.
    const { service, store, alerts, cleanup } = harness(/* serverRestarting */ false);
    try {
      const schedule = store.create({
        name: 'Lucy Orchestration Effectiveness',
        cron: '*/30 * * * *',
        playbook: { path: 'lucy-orchestration-effectiveness.md', parameters: {} },
        cwd: '/tmp',
      });

      // 08:00 fire starts running, then the host freezes → the run is a zombie the
      // frozen reaper never marks; on reboot it reconciles as `unknown`.
      const zombie = midFlightThenTerminated('unknown');
      await seedMidFlight(service, store, schedule.id, zombie.taskId, '2026-08-12T08:00:00.000Z');
      await service.reconcileOnStartup(zombie.taskStore);
      expect(store.get(schedule.id)!.consecutiveFailures ?? 0).toBe(0);

      // 09:00 fire during the still-degraded window: the grok-build agent launch
      // times out after 180s → dispatch_failed (launch_error). One genuine-looking
      // dispatch failure counts (1), but it is far below the threshold on its own.
      const dispatchReceipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-08-12T09:00:00.000Z');
      await service.markExecutionOutcome(
        schedule.id,
        dispatchReceipt.id,
        'dispatch_failed',
        'launch_error',
        'Agent launch timed out after 180s (grok-build)',
      );
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      // 10:00 and 10:30 fires are cancelled "Previous run still active" — the
      // zombie 08:00 run still shows as blocking. Overlap-skips never count (#2458).
      for (const at of ['2026-08-12T10:00:00.000Z', '2026-08-12T10:30:00.000Z']) {
        const skipReceipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionOutcome(
          schedule.id,
          skipReceipt.id,
          'skipped_active',
          'previous_run_active',
          'Previous run still active',
        );
      }

      const after = store.get(schedule.id)!;
      // Streak stayed at the single dispatch_failed — nowhere near the threshold.
      expect(after.consecutiveFailures).toBe(1);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
      // No failure alert fired for the outage (the streak never crossed it).
      expect(alerts.filter((a) => a.operationalAlert?.key?.startsWith('schedule:failures:'))).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('a boot-reconciled COMPLETED run still resets a pre-existing streak', async () => {
    const { service, store, cleanup } = harness();
    try {
      const schedule = store.create({
        name: 'ReconciledCompleted',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Seed a genuine failure so we can prove a clean reconciled finish clears it.
      const failReceipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-08-14T09:00:00.000Z');
      await service.markExecutionOutcome(schedule.id, failReceipt.id, 'dispatch_failed', 'launch_error', 'boom');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      // A mid-flight fire whose task finished cleanly across the restart.
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      taskStore.completeTask(task.id);
      await seedMidFlight(service, store, schedule.id, task.id, '2026-08-14T09:05:00.000Z');

      await service.reconcileOnStartup(taskStore);

      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(0);
      expect(after.latestExecution?.outcome).toBe('completed');
    } finally {
      cleanup();
    }
  });

  it('a restart-reconciled cancel carries a pre-existing streak forward unchanged (no reset, no increment)', async () => {
    const { service, store, cleanup } = harness();
    try {
      const schedule = store.create({
        name: 'PreExistingStreak',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const failReceipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', '2026-08-14T08:55:00.000Z');
      await service.markExecutionOutcome(schedule.id, failReceipt.id, 'dispatch_failed', 'launch_error', 'boom');
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);

      const { taskStore, taskId } = midFlightThenTerminated('unknown');
      await seedMidFlight(service, store, schedule.id, taskId, '2026-08-14T09:00:00.000Z');
      await service.reconcileOnStartup(taskStore);

      // Neither reset (the real streak survives) nor incremented (not the schedule's fault).
      expect(store.get(schedule.id)!.consecutiveFailures).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('a LIVE cancel carrying a genuine failure reason (timeout) still counts and backs off at 3 (issue #4186)', async () => {
    // The live path sees a task that died during normal operation. Post-#2521 it
    // counts only when the terminationReason marks a genuine execution fault (here
    // `timeout` hang-thrash) — a bare cancel with no reason is a lifecycle stop and
    // is covered separately. A restart interruption never reaches this path: those
    // are still mid-flight at process death and handled by reconcileOnStartup.
    const { service, store, alerts, cleanup } = harness();
    try {
      const schedule = store.create({
        name: 'LiveCrash',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });

      let n = 0;
      for (const at of ['2026-08-14T10:00:00.000Z', '2026-08-14T10:05:00.000Z', '2026-08-14T10:10:00.000Z']) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionAccepted(schedule.id, receipt.id, `task-live-${n++}`, false);
        await service.recordTaskTerminalOutcome(`task-live-${n - 1}`, 'cancelled', 'timeout');
      }

      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(3);
      expect(after.failureBackoff?.level).toBe(3);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.latestExecution?.reasonCode).toBe('none');
      expect(alerts.filter((a) => a.operationalAlert?.state === 'fired')).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});

function stampLastEvaluatedAt(store: ScheduleStore, scheduleId: string, evaluatedAt: string): void {
  const current = store.get(scheduleId)!;
  store.replace({
    ...current,
    latestExecution: current.latestExecution
      ? { ...current.latestExecution, evaluatedAt }
      : current.latestExecution,
  });
}

describe('ScheduleService transient-failure re-arm (issue #2459)', () => {
  function rearmHarness(): {
    service: ScheduleService;
    store: ScheduleStore;
    cleanup: () => void;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-rearm-2459-'));
    const store = new ScheduleStore(dir);
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      getFailureAlertThreshold: () => 3,
    });
    return { service, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  async function failLaunch(
    service: ScheduleService,
    store: ScheduleStore,
    scheduleId: string,
    scheduledFor: string,
  ): Promise<void> {
    const receipt = await service.reserveExecution(store.get(scheduleId)!, 'cron', scheduledFor);
    await service.markExecutionOutcome(
      scheduleId,
      receipt.id,
      'dispatch_failed',
      'launch_error',
      'Initial prompt submission was not confirmed after 3 confirmation attempt(s)',
    );
  }

  it('re-arms a launch_error pause when the daemon is healthy', async () => {
    const { service, store, cleanup } = rearmHarness();
    try {
      const schedule = store.create({
        name: 'Lucy Deploy Convergence',
        cron: '*/15 * * * *',
        playbook: { path: 'lucy-deploy-convergence.md', parameters: {} },
        cwd: '/tmp',
      });

      await failLaunch(service, store, schedule.id, '2026-08-12T12:30:00.000Z');
      await failLaunch(service, store, schedule.id, '2026-08-12T12:45:00.000Z');
      await failLaunch(service, store, schedule.id, '2026-08-12T13:00:00.000Z');
      // The daemon no longer pauses (#4186); re-arm still lifts a legacy hold.
      seedLegacyFailureHold(store, schedule.id);
      stampLastEvaluatedAt(store, schedule.id, '2026-08-12T13:00:00.000Z');

      const noArg = await service.rearmTransientFailureHolds();
      expect(noArg.rearmed).toEqual([]);
      expect(store.get(schedule.id)!.enabled).toBe(false);

      const unhealthy = await service.rearmTransientFailureHolds(false, '2026-08-13T08:34:00.000Z');
      expect(unhealthy.rearmed).toEqual([]);
      expect(store.get(schedule.id)!.enabled).toBe(false);

      const liveStreak = await service.rearmTransientFailureHolds(true, '2026-08-12T10:00:00.000Z');
      expect(liveStreak.rearmed).toEqual([]);
      expect(store.get(schedule.id)!.enabled).toBe(false);

      const leftover = await service.rearmTransientFailureHolds(true, '2026-08-13T08:34:00.000Z');
      expect(leftover.rearmed).toEqual([
        {
          id: schedule.id,
          name: 'Lucy Deploy Convergence',
          reasonCode: 'launch_error',
        },
      ]);
      const after = store.get(schedule.id)!;
      expect(after.enabled).toBe(true);
      expect(after.operatorHold).toBeUndefined();
      expect(after.stopReason).toBeUndefined();
      expect(after.consecutiveFailures).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('does not re-arm a genuine timeout / cancelled streak (#2353)', async () => {
    const { service, store, cleanup } = rearmHarness();
    try {
      const schedule = store.create({
        name: 'Requirements-Redundancy',
        cron: '* * * * *',
        playbook: { path: 'research.md', parameters: {} },
        cwd: '/tmp',
      });

      for (const [i, at] of ['2026-08-12T10:00:00.000Z', '2026-08-12T10:05:00.000Z', '2026-08-12T10:10:00.000Z'].entries()) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionAccepted(schedule.id, receipt.id, `task-timeout-${i}`, false);
        // Genuine timeout hang-thrash carries its reason so it counts post-#2521.
        await service.recordTaskTerminalOutcome(`task-timeout-${i}`, 'cancelled', 'timeout');
      }

      // A legacy hold (#4186: the daemon no longer pauses) over a genuine streak.
      seedLegacyFailureHold(store, schedule.id);
      const paused = store.get(schedule.id)!;
      expect(paused.consecutiveFailures).toBe(3);
      expect(paused.latestExecution?.outcome).toBe('cancelled');

      const result = await service.rearmTransientFailureHolds(true);
      expect(result.rearmed).toEqual([]);
      expect(store.get(schedule.id)!.enabled).toBe(false);
      expect(store.get(schedule.id)!.stopReason).toBe('consecutive_failures');
      expect(store.get(schedule.id)!.operatorHold).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('skips an exhausted leftover hold without aborting the rest of the scan', async () => {
    const { service, store, cleanup } = rearmHarness();
    try {
      const exhausted = store.create({
        name: 'Exhausted leftover',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
        maxTriggers: 1,
      });
      const eligible = store.create({
        name: 'Eligible leftover',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      for (const id of [exhausted.id, eligible.id]) {
        for (const at of ['2026-08-12T12:30:00.000Z', '2026-08-12T12:45:00.000Z', '2026-08-12T13:00:00.000Z']) {
          const receipt = await service.reserveExecution(store.get(id)!, 'cron', at);
          await service.markExecutionOutcome(id, receipt.id, 'dispatch_failed', 'launch_error', 'boom');
        }
        seedLegacyFailureHold(store, id);
        stampLastEvaluatedAt(store, id, '2026-08-12T13:00:00.000Z');
      }
      store.replace({
        ...store.get(exhausted.id)!,
        remainingTriggers: 0,
      });

      const result = await service.rearmTransientFailureHolds(true, '2026-08-13T08:34:00.000Z');
      expect(result.rearmed.map((row) => row.id)).toEqual([eligible.id]);
      expect(store.get(exhausted.id)!.enabled).toBe(false);
      expect(store.get(eligible.id)!.enabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('does not re-arm when getDaemonHealthy is false and no override is passed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-rearm-unhealthy-'));
    try {
      const store = new ScheduleStore(dir);
      const service = new ScheduleService({
        store,
        validator: new ScheduleValidator(),
        getFailureAlertThreshold: () => 3,
        getDaemonHealthy: () => false,
        getReadyAt: () => '2026-08-13T08:34:00.000Z',
      });
      const schedule = store.create({
        name: 'Unhealthy daemon',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      for (const at of ['2026-08-12T12:30:00.000Z', '2026-08-12T12:45:00.000Z', '2026-08-12T13:00:00.000Z']) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionOutcome(schedule.id, receipt.id, 'dispatch_failed', 'launch_error', 'boom');
      }
      seedLegacyFailureHold(store, schedule.id);
      stampLastEvaluatedAt(store, schedule.id, '2026-08-12T13:00:00.000Z');
      const result = await service.rearmTransientFailureHolds();
      expect(result.rearmed).toEqual([]);
      expect(store.get(schedule.id)!.enabled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ScheduleService hold provenance + bulk recovery (issue #2520)', () => {
  function harness(threshold = 3): {
    service: ScheduleService;
    store: ScheduleStore;
    cleanup: () => void;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-recover-2520-'));
    const store = new ScheduleStore(dir);
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      getFailureAlertThreshold: () => threshold,
    });
    return { service, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  // Seed a schedule already parked by the #2353 daemon auto-pause, with a
  // controllable heldAt (deterministic vs. real-clock heldAt).
  function seedDaemonHold(store: ScheduleStore, name: string, heldAt: string): string {
    const schedule = store.create({
      name,
      cron: '* * * * *',
      playbook: { path: 'daily.md', parameters: {} },
      cwd: '/tmp',
    });
    store.replace({
      ...schedule,
      enabled: false,
      stopReason: 'consecutive_failures',
      operatorHold: true,
      holdSource: 'daemon',
      heldAt,
      consecutiveFailures: 3,
    });
    return schedule.id;
  }

  it('a live failure cascade no longer sets a daemon hold; the schedule stays armed with backoff (issue #4186, was #2520 tagging)', async () => {
    const { service, store, cleanup } = harness(3);
    try {
      const schedule = store.create({
        name: 'CascadeVictim',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Three genuine live failures (reaped hangs) — the streak that built a
      // #2353 daemon hold before #4186. Post #2521 a reason-less cancel no
      // longer counts, so the terminals carry a genuine terminationReason.
      for (const [i, at] of ['2026-08-14T00:00:00.000Z', '2026-08-14T00:05:00.000Z', '2026-08-14T00:10:00.000Z'].entries()) {
        const receipt = await service.reserveExecution(store.get(schedule.id)!, 'cron', at);
        await service.markExecutionAccepted(schedule.id, receipt.id, `task-${i}`, false);
        await service.recordTaskTerminalOutcome(`task-${i}`, 'cancelled', 'timeout');
      }
      const after = store.get(schedule.id)!;
      expect(after.consecutiveFailures).toBe(3);
      expect(after.failureBackoff?.level).toBe(3);
      expect(after.enabled).toBe(true);
      expect(after.stopReason).toBeUndefined();
      expect(after.operatorHold).toBeUndefined();
      expect(after.holdSource).toBeUndefined();
      expect(after.heldAt).toBeUndefined();
      // Nothing for bulk recovery to find.
      expect(service.listConsecutiveFailureHoldsBefore()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('bulk-recovers every consecutive_failures hold in one action, clearing counter + hold', async () => {
    const { service, store, cleanup } = harness();
    try {
      const a = seedDaemonHold(store, 'Queue Feeder', '2026-08-14T00:10:00.000Z');
      const b = seedDaemonHold(store, 'Idea Scout', '2026-08-14T01:20:00.000Z');
      // A healthy schedule and an operator-parked one must be left alone.
      const healthy = store.create({ name: 'Healthy', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
      const operatorParked = store.create({ name: 'Operator Off', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
      store.setEnabled(operatorParked.id, false, { operatorHold: true });

      const result = await service.recoverConsecutiveFailureHolds();
      expect(result.recovered.map((r) => r.id).sort()).toEqual([a, b].sort());
      // Recovered entries carry the original heldAt for operator audit.
      expect(result.recovered).toContainEqual({ id: a, name: 'Queue Feeder', heldAt: '2026-08-14T00:10:00.000Z' });
      expect(result.skipped).toEqual([]);

      for (const id of [a, b]) {
        const row = store.get(id)!;
        expect(row.enabled).toBe(true);
        expect(row.stopReason).toBeUndefined();
        expect(row.operatorHold).toBeUndefined();
        expect(row.holdSource).toBeUndefined();
        expect(row.consecutiveFailures).toBe(0);
      }
      // Untouched: healthy stays enabled, operator hold stays parked.
      expect(store.get(healthy.id)!.enabled).toBe(true);
      expect(store.get(operatorParked.id)!.enabled).toBe(false);
      expect(store.get(operatorParked.id)!.holdSource).toBe('operator');
    } finally {
      cleanup();
    }
  });

  it('scopes recovery to holds predating --held-before; legacy (no heldAt) holds are included', async () => {
    const { service, store, cleanup } = harness();
    try {
      const before = seedDaemonHold(store, 'Before Fix', '2026-08-14T02:00:00.000Z');
      const after = seedDaemonHold(store, 'After Fix', '2026-08-14T05:00:00.000Z');
      // Legacy hold with no heldAt timestamp (paused before this feature shipped).
      const legacy = store.create({ name: 'Legacy', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
      store.replace({ ...store.get(legacy.id)!, enabled: false, stopReason: 'consecutive_failures', operatorHold: true, holdSource: 'daemon', consecutiveFailures: 3 });

      // Fix commit landed 02:16Z: recover only holds set before it.
      const result = await service.recoverConsecutiveFailureHolds({ heldBefore: '2026-08-14T02:16:00.000Z' });
      expect(result.recovered.map((r) => r.id).sort()).toEqual([before, legacy.id].sort());
      expect(result.skipped).toEqual([{ id: after, name: 'After Fix', reason: 'held_after_watermark' }]);
      expect(store.get(after)!.enabled).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('compares --held-before chronologically, not lexically (tz-offset watermark)', async () => {
    const { service, store, cleanup } = harness();
    try {
      // heldAt is 13:00Z. A watermark of 14:00+02:00 == 12:00Z, so the hold is
      // AFTER the fix and must stay parked. A raw string compare ("...T13...Z"
      // vs "...T14...+02:00") would wrongly recover it — the dangerous direction.
      const id = seedDaemonHold(store, 'Still Failing', '2026-08-14T13:00:00.000Z');
      const result = await service.recoverConsecutiveFailureHolds({ heldBefore: '2026-08-14T14:00:00+02:00' });
      expect(result.recovered).toEqual([]);
      expect(result.skipped).toEqual([{ id, name: 'Still Failing', reason: 'held_after_watermark' }]);
      expect(store.get(id)!.enabled).toBe(false);

      // Same instant expressed with an offset that puts the fix AFTER the hold
      // (16:00+02:00 == 14:00Z) recovers it.
      const later = await service.recoverConsecutiveFailureHolds({ heldBefore: '2026-08-14T16:00:00+02:00' });
      expect(later.recovered.map((r) => r.id)).toEqual([id]);
      expect(store.get(id)!.enabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('reports a trigger-limit-exhausted hold as skipped instead of throwing', async () => {
    const { service, store, cleanup } = harness();
    try {
      const good = seedDaemonHold(store, 'Recoverable', '2026-08-14T02:00:00.000Z');
      const exhausted = store.create({ name: 'Exhausted', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp', maxTriggers: 1 });
      store.replace({
        ...store.get(exhausted.id)!,
        enabled: false,
        stopReason: 'consecutive_failures',
        operatorHold: true,
        holdSource: 'daemon',
        remainingTriggers: 0,
        exhaustedAt: '2026-08-14T02:00:00.000Z',
        consecutiveFailures: 3,
      });

      const result = await service.recoverConsecutiveFailureHolds();
      expect(result.recovered.map((r) => r.id)).toEqual([good]);
      expect(result.skipped).toEqual([
        { id: exhausted.id, name: 'Exhausted', reason: 'trigger_limit_exhausted' },
      ]);
      expect(store.get(exhausted.id)!.enabled).toBe(false);
    } finally {
      cleanup();
    }
  });

  // Acceptance criterion #4: a bug-induced cancelled reason=none cascade is
  // one-command recovered after the fix deploys; an operator-set hold is NOT
  // auto-cleared by the automated re-arm path.
  it('one-command recovers a bug cascade; never auto-clears an operator hold (AC4)', async () => {
    const { service, store, cleanup } = harness(3);
    try {
      // The cascade victim — a genuine failure streak (reaped hangs) whose
      // latestExecution reasonCode is `none`, so the auto re-arm path (#2459)
      // intentionally leaves it dark (reason is not transient). Post #2521 the
      // terminal must carry a genuine terminationReason to build the cascade.
      const victim = store.create({ name: 'Cross-Repo Orchestrator', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
      for (const [i, at] of ['2026-08-14T00:00:00.000Z', '2026-08-14T00:05:00.000Z', '2026-08-14T00:10:00.000Z'].entries()) {
        const receipt = await service.reserveExecution(store.get(victim.id)!, 'cron', at);
        await service.markExecutionAccepted(victim.id, receipt.id, `victim-${i}`, false);
        await service.recordTaskTerminalOutcome(`victim-${i}`, 'cancelled', 'timeout');
      }
      // The hold itself is legacy state (#4186: the daemon no longer pauses).
      seedLegacyFailureHold(store, victim.id);
      expect(store.get(victim.id)!.holdSource).toBe('daemon');
      expect(store.get(victim.id)!.latestExecution?.reasonCode).toBe('none');

      // An operator-held schedule (human decision).
      const operatorHeld = store.create({ name: 'Operator Held', cron: '* * * * *', playbook: { path: 'daily.md', parameters: {} }, cwd: '/tmp' });
      store.setEnabled(operatorHeld.id, false, { operatorHold: true });

      // Auto re-arm (#2459) leaves BOTH dark: the cascade victim is not a
      // transient reason, the operator hold is not a daemon hold.
      const rearm = await service.rearmTransientFailureHolds(true, '2026-08-15T00:00:00.000Z');
      expect(rearm.rearmed).toEqual([]);
      expect(store.get(victim.id)!.enabled).toBe(false);
      expect(store.get(operatorHeld.id)!.enabled).toBe(false);

      // One operator command recovers the cascade victim...
      const recovered = await service.recoverConsecutiveFailureHolds();
      expect(recovered.recovered.map((r) => r.id)).toEqual([victim.id]);
      expect(store.get(victim.id)!.enabled).toBe(true);
      // ...and the operator hold is untouched (not a consecutive_failures hold).
      expect(store.get(operatorHeld.id)!.enabled).toBe(false);
      expect(store.get(operatorHeld.id)!.holdSource).toBe('operator');
    } finally {
      cleanup();
    }
  });

  it('lists / logs consecutive_failures holds older than the running build (AC2)', () => {
    const { service, store, cleanup } = harness();
    try {
      const old = seedDaemonHold(store, 'Old Hold', '2026-08-14T00:10:00.000Z');
      const recent = seedDaemonHold(store, 'Recent Hold', '2026-08-15T09:00:00.000Z');

      const listed = service.listConsecutiveFailureHoldsBefore('2026-08-15T00:00:00.000Z');
      expect(listed.map((h) => h.id)).toEqual([old]);
      expect(listed[0]).toMatchObject({ name: 'Old Hold', heldAt: '2026-08-14T00:10:00.000Z', consecutiveFailures: 3 });
      // No watermark → every held schedule is listed.
      expect(service.listConsecutiveFailureHoldsBefore().map((h) => h.id).sort()).toEqual([old, recent].sort());

      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { logs.push(String(m)); });
      try {
        service.logConsecutiveFailureHoldsAfterDeploy('2026-08-15T00:00:00.000Z');
        expect(logs.some((l) => l.includes('post-deploy') && l.includes('Old Hold') && l.includes('issue #2520'))).toBe(true);
        logs.length = 0;
        // Dev build (no timestamp) → no diagnostic.
        service.logConsecutiveFailureHoldsAfterDeploy(undefined);
        expect(logs).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    } finally {
      cleanup();
    }
  });
});

describe('ScheduleService archive (issue #2981)', () => {
  it('drops an archived schedule off the status snapshot, list response, and firing fleet', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Abandoned Orchestration Supervisor',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      // Put it in the exact state the issue's supervisors are in: disabled,
      // held, and parked by the consecutive-failures auto-pause — so it shows
      // up in the paused-by-failure WARN before archiving.
      store.replace({
        ...store.get(schedule.id)!,
        enabled: false,
        operatorHold: true,
        stopReason: 'consecutive_failures',
        consecutiveFailures: 3,
      });
      expect(service.getStatusSnapshot().schedulesPausedByFailure).toHaveLength(1);

      const archived = await service.archive(schedule.id, 'no live supply or demand');
      expect(archived.archived).toBe(true);
      expect(archived.archivedReason).toBe('no live supply or demand');

      // Gone from every surface the acceptance criteria name.
      expect(service.getStatusSnapshot().schedulesPausedByFailure ?? []).toHaveLength(0);
      expect(service.listResponse().schedules.map((s) => s.id)).not.toContain(schedule.id);
      // But retained and discoverable for un-archive.
      expect(service.listArchived().map((s) => s.id)).toEqual([schedule.id]);
    });
  });

  it('un-archive returns the schedule to the list response', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Frozen Template',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      await service.archive(schedule.id);
      expect(service.listResponse().schedules.map((s) => s.id)).not.toContain(schedule.id);

      const restored = await service.unarchive(schedule.id);
      expect(restored.archived).toBeUndefined();
      expect(service.listResponse().schedules.map((s) => s.id)).toContain(schedule.id);
      expect(service.listArchived()).toHaveLength(0);
    });
  });

  it('persists the archive across a store reload', async () => {
    await withService(async (service, store, dir) => {
      const schedule = store.create({
        name: 'Persisted Archive',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      await service.archive(schedule.id, 'retired');

      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      expect(reloaded.list().map((s) => s.id)).not.toContain(schedule.id);
      expect(reloaded.listArchived().find((s) => s.id === schedule.id)?.archivedReason).toBe('retired');
    });
  });

  it('still closes out a run that was in flight when its schedule was archived', async () => {
    await withService(async (service, store, dir) => {
      const schedule = store.create({
        name: 'Archived Mid-Run',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-inflight', false);

      // Retire the loop while its task is still running. Archiving is allowed
      // mid-run; abandoning the run's bookkeeping is not.
      await service.archive(schedule.id, 'no live supply or demand');

      await service.recordTaskTerminalOutcome('task-inflight', 'completed');

      const after = store.get(schedule.id)!;
      expect(after.archived).toBe(true);
      // The ledger row is closed, not left `running` forever.
      expect(after.executionLedger).toEqual([
        expect.objectContaining({
          taskId: 'task-inflight',
          outcome: 'completed',
          reasonCode: 'none',
          completedAt: expect.any(String),
        }),
      ]);
      expect(after.currentExecution?.status).toBe('terminal');
      expect(after.lastRunStatus).toBe('completed');
      // Closing out must not put the retired loop back into fleet ROI…
      expect(store.getRollup(schedule.id)).toBeUndefined();
      expect(service.listResponse().schedules.map((x) => x.id)).not.toContain(schedule.id);

      // The close-out survives a restart: the row reloads still archived, still
      // closed, still out of ROI — this is where a phantom `running` row would
      // have resurfaced, since `load()` rebuilds rollups from the ledger.
      await store.persist();
      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      const persisted = reloaded.listArchived().find((x) => x.id === schedule.id)!;
      expect(persisted.executionLedger[0]).toMatchObject({ outcome: 'completed', reasonCode: 'none' });
      expect(reloaded.getRollup(schedule.id)).toBeUndefined();

      // …and un-archiving rebuilds a clean rollup with no phantom `running` fire.
      await service.unarchive(schedule.id);
      const rollup = store.getRollup(schedule.id)!;
      expect(rollup.fires).toBe(1);
      expect(rollup.outcomes.completed).toBe(1);
      expect(rollup.outcomes.running).toBeUndefined();
    });
  });

  it('reconciles on startup a run left mid-flight by a schedule archived before the restart', async () => {
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      const completedTask = taskStore.completeTask(task.id);
      const schedule = store.create({
        name: 'Archived Before Restart',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);
      await service.archive(schedule.id);

      await service.reconcileOnStartup(taskStore);

      const after = store.get(schedule.id)!;
      expect(after.archived).toBe(true);
      expect(after.executionLedger).toEqual([
        expect.objectContaining({
          taskId: completedTask.id,
          outcome: 'completed',
          reasonCode: 'reconciled_after_restart',
        }),
      ]);
      expect(after.currentExecution?.status).toBe('terminal');
      expect(after.lastRunStatus).toBe('completed');
      expect(store.getRollup(schedule.id)).toBeUndefined();
    });
  });

  it('reconciles an archived schedule whose mid-flight task is gone from the task store', async () => {
    await withService(async (service, store) => {
      const taskStore = new TaskStore();
      const task = taskStore.createTask('Run scheduled work', '/tmp');
      taskStore.startTask(task.id);
      const schedule = store.create({
        name: 'Archived Lost Task',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, task.id, false);
      await service.archive(schedule.id);

      // A fresh TaskStore — the task is gone entirely, the other write path
      // reconcileOnStartup takes into an archived row.
      await service.reconcileOnStartup(new TaskStore());

      expect(store.get(schedule.id)!.executionLedger[0]).toMatchObject({
        outcome: 'unknown_after_restart',
        reasonCode: 'unknown_after_restart',
      });
      expect(store.get(schedule.id)!.archived).toBe(true);
      expect(store.getRollup(schedule.id)).toBeUndefined();
    });
  });

  it('does not raise a failure alert when an archived schedule closes out a failing run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-archive-alert-'));
    const store = new ScheduleStore(dir);
    const alerts: Array<Extract<ServerMessage, { type: 'alert' }>> = [];
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      emitAlert: (message) => alerts.push(message),
      getFailureAlertThreshold: () => 1,
    });
    try {
      const schedule = store.create({
        name: 'Archived Failing',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const receipt = await service.reserveExecution(schedule, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(schedule.id, receipt.id, 'task-doomed', false);
      await service.archive(schedule.id);

      // A genuine execution failure — this would cross the threshold and page
      // on an active schedule. An archived loop is dark on every health surface.
      await service.recordTaskTerminalOutcome('task-doomed', 'cancelled', 'timeout');

      expect(alerts).toHaveLength(0);

      // The cancelled close-out is still complete bookkeeping…
      const closed = store.get(schedule.id)!;
      expect(closed.executionLedger[0].outcome).toBe('cancelled');
      expect(closed.currentExecution?.status).toBe('terminal');
      expect(closed.lastRunStatus).toBe('cancelled');
      // …but it must not fail-close a loop that cannot fire anyway: the streak
      // counts, the enabled/hold state `unarchive()` restores does not move.
      expect(closed.consecutiveFailures).toBe(1);
      expect(closed.enabled).toBe(true);
      expect(closed.stopReason).toBeUndefined();
      expect(closed.holdSource).toBeUndefined();
      const restored = await service.unarchive(schedule.id);
      expect(restored.enabled).toBe(true);
      expect(restored.stopReason).toBeUndefined();

      // …and it gets no cadence decay (#4186): it cannot fire anyway.
      expect(closed.failureBackoff).toBeUndefined();

      // Positive control: the identical run on a LIVE schedule does page and
      // does back off (#4186; it no longer parks) — so the assertions above pin
      // the archived guard, not a mis-wired threshold or a classifier that
      // stopped counting `timeout`.
      const live = store.create({
        name: 'Live Failing',
        cron: '* * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      const liveReceipt = await service.reserveExecution(live, 'cron', '2026-01-01T09:00:00.000Z');
      await service.markExecutionAccepted(live.id, liveReceipt.id, 'task-live', false);
      await service.recordTaskTerminalOutcome('task-live', 'cancelled', 'timeout');

      expect(alerts).toHaveLength(1);
      expect(alerts[0].summary).toContain('has failed 1 consecutive runs');
      expect(store.get(live.id)!.failureBackoff?.level).toBe(1);
      expect(store.get(live.id)!.enabled).toBe(true);
      expect(store.get(live.id)!.stopReason).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects archive / unarchive for an unknown id', async () => {
    await withService(async (service) => {
      await expect(service.archive('missing')).rejects.toThrow(/not found/i);
      await expect(service.unarchive('missing')).rejects.toThrow(/not found/i);
    });
  });
});

// Receipt/launch boundary durability (issue #3146). A task the launcher already
// created is LIVE; its schedule receipt must survive even when the reserved
// receipt rotated out of `currentExecution` before it could be recorded.
describe('ScheduleService accepted-receipt durability (issue #3146)', () => {
  it('rebinds a live task to a synthesized receipt when the reserved one rotated', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Sentinel',
        cron: '4,19,34,49 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Reserve the fire that will "launch", then rotate the current execution
      // out from under it (a second reserve — restart refresh / legacy race).
      const reserved = await service.reserveExecution(schedule, 'cron', '2026-09-10T20:04:00.000Z');
      const rotated = await service.reserveExecution(store.get(schedule.id)!, 'manual');
      expect(store.get(schedule.id)!.currentExecution?.id).toBe(rotated.id);

      // Without the fallback context the write refuses (the guarded #3075 error).
      await expect(
        service.markExecutionAccepted(schedule.id, reserved.id, 'task-live', false),
      ).rejects.toSatisfy(isExecutionReceiptNotFoundError);

      // With the launched task's trigger/decision as fallback, the receipt is
      // synthesized so the LIVE task is never orphaned from the ledger.
      await service.markExecutionAccepted(
        schedule.id,
        reserved.id,
        'task-live',
        false,
        {},
        { trigger: 'cron', decision: 'cron_due', scheduledFor: '2026-09-10T20:04:00.000Z' },
      );

      const after = store.get(schedule.id)!;
      expect(after.latestExecution?.taskId).toBe('task-live');
      expect(after.latestExecution?.outcome).toBe('running');
      expect(after.lastRunTaskId).toBe('task-live');
      const running = after.executionLedger.filter((e) => e.outcome === 'running');
      expect(running).toHaveLength(1);
      expect(running[0]).toMatchObject({ taskId: 'task-live', trigger: 'cron', scheduledFor: '2026-09-10T20:04:00.000Z' });
    });
  });

  it('records an overlap loser as skipped_active without disturbing the winner receipt', async () => {
    await withService(async (service, store) => {
      const schedule = store.create({
        name: 'Sentinel',
        cron: '4,19,34,49 * * * *',
        playbook: { path: 'daily.md', parameters: {} },
        cwd: '/tmp',
      });
      // Winner reserves + accepts a running task.
      const winner = await service.reserveExecution(schedule, 'cron', '2026-09-10T20:04:00.000Z');
      await service.markExecutionAccepted(schedule.id, winner.id, 'task-winner', false);
      const currentBefore = store.get(schedule.id)!.currentExecution;

      // A concurrent manual loser records skipped_active referencing the winner.
      await service.recordOverlapSkipped(schedule.id, {
        trigger: 'manual',
        decision: 'manual_run',
        blockingTaskId: 'task-winner',
        blockingReceiptId: winner.id,
        blockingExecutionToken: winner.executionToken,
        message: 'Previous run still active',
      });

      const after = store.get(schedule.id)!;
      // The winner's currentExecution + running latestExecution are untouched.
      expect(after.currentExecution).toEqual(currentBefore);
      expect(after.latestExecution?.taskId).toBe('task-winner');
      expect(after.latestExecution?.outcome).toBe('running');
      // The loser is durably recorded and references the winning execution.
      const skip = after.executionLedger.find((e) => e.outcome === 'skipped_active');
      expect(skip).toMatchObject({
        outcome: 'skipped_active',
        reasonCode: 'previous_run_active',
        trigger: 'manual',
        blockingTaskId: 'task-winner',
        receiptId: winner.id,
      });
      // An overlap skip is a healthy deferral, never a failure.
      expect(after.consecutiveFailures ?? 0).toBe(0);
    });
  });
});

describe('ScheduleService dead-man self-heal ops hook (issue #3249)', () => {
  it('forwards bounded counters to the ops-status hook and swallows hook throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'schedule-service-self-heal-'));
    const store = new ScheduleStore(dir);
    const seen: Array<{ attempts: number; successes: number; escalated: boolean }> = [];
    const service = new ScheduleService({
      store,
      validator: new ScheduleValidator(),
      onDeadManSelfHealStats: (stats) => {
        seen.push(stats);
        if (stats.escalated && stats.successes === 0) {
          throw new Error('hook boom');
        }
      },
    });

    service.setDeadManSelfHealStats({ attempts: 3, successes: 0, escalated: true, class: 'auth_expired' });
    expect(service.getStatusSnapshot().deadManSelfHeal).toEqual({
      attempts: 3,
      successes: 0,
      escalated: true,
      class: 'auth_expired',
    });
    expect(seen).toEqual([{ attempts: 3, successes: 0, escalated: true }]);

    service.setDeadManSelfHealStats({ attempts: 4, successes: 1, escalated: false });
    expect(seen).toEqual([
      { attempts: 3, successes: 0, escalated: true },
      { attempts: 4, successes: 1, escalated: false },
    ]);
    rmSync(dir, { recursive: true, force: true });
  });
});
