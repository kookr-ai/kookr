import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ScheduleStore,
  ScheduleValidationError,
  scheduleResolutionSignature,
  pruneExecutionLedger,
  coalesceConsecutivePauseSkips,
  isPendingLedgerEntry,
  hasScheduleLoopConfig,
  isScheduleFailurePolicy,
  normalizeScheduleLoopConfig,
  resolveScheduleAgentSelection,
  recordProviderFailure,
  clearProviderFailure,
  providersToAvoid,
  computeFailureBackoff,
  nextScheduledRunFor,
  FAILURE_BACKOFF_MAX_INTERVAL_MS,
  MAX_LEDGER_ENTRIES,
  MAX_RECENT_PROVIDER_FAILURES,
  type ScheduleExecutionLedgerEntry,
  type ScheduleProviderFailure,
} from './schedule.js';

describe('ScheduleStore', () => {
  let dir: string;
  let store: ScheduleStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'schedule-test-'));
    store = new ScheduleStore(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a schedule with valid input', () => {
    const schedule = store.create({
      name: 'Nightly Triage',
      cron: '0 0 * * *',
      playbook: { path: 'issue-triage.md', parameters: { repoFullName: 'kookr-ai/kookr' } },
      cwd: '/tmp',
    });

    expect(schedule.id).toBeTruthy();
    expect(schedule.name).toBe('Nightly Triage');
    expect(schedule.cron).toBe('0 0 * * *');
    expect(schedule.enabled).toBe(true);
    // Unpinned: inherits settings.defaultAgentType at fire time.
    expect(schedule.agentType).toBeUndefined();
  });

  it('omits agentType on create when not provided and preserves pin when set', async () => {
    const unpinned = store.create({
      name: 'Default inherit',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    expect(unpinned.agentType).toBeUndefined();

    const pinned = store.create({
      name: 'Pinned grok',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      agentType: 'grok-build',
    });
    expect(pinned.agentType).toBe('grok-build');

    await store.persist();
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.get(unpinned.id)?.agentType).toBeUndefined();
    expect(reloaded.get(pinned.id)?.agentType).toBe('grok-build');

    const cleared = reloaded.updateDefinition(pinned.id, { agentType: null });
    expect(cleared.agentType).toBeUndefined();
    await reloaded.persist();
    const reloaded2 = new ScheduleStore(dir);
    await reloaded2.load();
    expect(reloaded2.get(pinned.id)?.agentType).toBeUndefined();
  });

  it('resolveScheduleAgentSelection prefers pin then default getter', () => {
    expect(resolveScheduleAgentSelection({}, () => 'grok-build')).toBe('grok-build');
    expect(resolveScheduleAgentSelection({ agentType: 'codex-cli' }, () => 'grok-build')).toBe('codex-cli');
    expect(resolveScheduleAgentSelection({})).toBe('claude-code');
  });

  it('persists optional effort and model pins (#1518)', async () => {
    const schedule = store.create({
      name: 'Fable daily reflect',
      cron: '0 8 * * *',
      playbook: { path: 'reflect.md', parameters: {} },
      cwd: '/tmp',
      agentType: 'claude-code',
      effort: 'max',
      model: 'claude-fable-5',
    });
    expect(schedule.effort).toBe('max');
    expect(schedule.model).toBe('claude-fable-5');

    await store.persist();
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    const loaded = reloaded.get(schedule.id);
    expect(loaded?.effort).toBe('max');
    expect(loaded?.model).toBe('claude-fable-5');

    const updated = reloaded.updateDefinition(schedule.id, {
      effort: 'high',
      model: 'claude-opus-4-8',
    });
    expect(updated.effort).toBe('high');
    expect(updated.model).toBe('claude-opus-4-8');
  });

  it('omits effort/model when not provided (no global default side effect) (#1518)', () => {
    const schedule = store.create({
      name: 'Plain',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    expect(schedule.effort).toBeUndefined();
    expect(schedule.model).toBeUndefined();
  });

  it('persists and clears portable small intent without pinning an agent', async () => {
    const schedule = store.create({
      name: 'Routine sentinel',
      cron: '*/15 * * * *',
      playbook: { path: 'sentinel.md', parameters: {} },
      cwd: '/tmp',
      modelTier: 'small',
    });
    expect(schedule.agentType).toBeUndefined();
    expect(schedule.modelTier).toBe('small');

    await store.persist();
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.get(schedule.id)?.modelTier).toBe('small');
    expect(reloaded.updateDefinition(schedule.id, { modelTier: null }).modelTier).toBeUndefined();
  });

  it('rejects ambiguous schedule tier and raw pins', () => {
    expect(() => store.create({
      name: 'Ambiguous',
      cron: '0 * * * *',
      playbook: { path: 'sentinel.md', parameters: {} },
      cwd: '/tmp',
      modelTier: 'small',
      model: 'claude-haiku-4-5',
    })).toThrow(ScheduleValidationError);
  });

  it('persists a loop config (empty {} is enough to arm) and clears it on null (#1899)', async () => {
    const schedule = store.create({
      name: 'Always-on batch',
      cron: '0 * * * *',
      playbook: { path: 'loopable-batch.md', parameters: {} },
      cwd: '/tmp',
      loop: {},
    });
    expect(hasScheduleLoopConfig(schedule)).toBe(true);
    expect(schedule.loop).toEqual({});

    await store.persist();
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    const loaded = reloaded.get(schedule.id)!;
    expect(hasScheduleLoopConfig(loaded)).toBe(true);
    expect(loaded.loop).toEqual({});

    // Nested playbook.loop is accepted on create and normalized onto Schedule.loop.
    const nested = store.create({
      name: 'Nested loop',
      cron: '0 * * * *',
      playbook: { path: 'batch.md', parameters: {}, loop: { iterationCap: 12 } },
      cwd: '/tmp',
    });
    expect(nested.loop).toEqual({ iterationCap: 12 });
    expect(nested.playbook.loop).toBeUndefined(); // not stored under playbook

    // Explicit null clears the arming flag.
    const cleared = reloaded.updateDefinition(schedule.id, { loop: null });
    expect(hasScheduleLoopConfig(cleared)).toBe(false);
    expect(cleared.loop).toBeUndefined();

    // Update with fields replaces.
    const withCap = reloaded.updateDefinition(schedule.id, { loop: { iterationCap: 8, costCapUsd: 2.5 } });
    expect(withCap.loop).toEqual({ iterationCap: 8, costCapUsd: 2.5 });
  });

  it('normalizeScheduleLoopConfig accepts empty object and drops malformed fields (#1899)', () => {
    expect(normalizeScheduleLoopConfig({})).toEqual({});
    expect(normalizeScheduleLoopConfig({ iterationCap: 6, stopPredicate: 'test -f stop' })).toEqual({
      iterationCap: 6,
      stopPredicate: 'test -f stop',
    });
    expect(normalizeScheduleLoopConfig({ iterationCap: -1, costCapUsd: 'nope' })).toEqual({});
    expect(normalizeScheduleLoopConfig(null)).toBeUndefined();
    expect(normalizeScheduleLoopConfig('loop')).toBeUndefined();
  });

  it('creates a schedule with a finite cron trigger limit', () => {
    const schedule = store.create({
      name: 'Finite',
      cron: '0 0 * * *',
      playbook: { path: 'test.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 10,
    });

    expect(schedule.maxTriggers).toBe(10);
    expect(schedule.remainingTriggers).toBe(10);
    expect(schedule.stopReason).toBeUndefined();
    expect(schedule.exhaustedAt).toBeUndefined();
  });

  it('rejects invalid cron expression', () => {
    expect(() => store.create({
      name: 'Bad',
      cron: 'not valid',
      playbook: { path: 'test.md', parameters: {} },
      cwd: '/tmp',
    })).toThrow(ScheduleValidationError);
  });

  it('rejects invalid finite trigger limits', () => {
    expect(() => store.create({
      name: 'Bad',
      cron: '0 0 * * *',
      playbook: { path: 'test.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 0,
    })).toThrow(ScheduleValidationError);

    expect(() => store.create({
      name: 'Bad',
      cron: '0 0 * * *',
      playbook: { path: 'test.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 1.5,
    })).toThrow(ScheduleValidationError);
  });

  it('rejects missing name', () => {
    expect(() => store.create({
      name: '',
      cron: '0 0 * * *',
      playbook: { path: 'test.md', parameters: {} },
      cwd: '/tmp',
    })).toThrow(ScheduleValidationError);
  });

  it('rejects missing playbook path', () => {
    expect(() => store.create({
      name: 'Test',
      cron: '0 0 * * *',
      playbook: { path: '', parameters: {} },
      cwd: '/tmp',
    })).toThrow(ScheduleValidationError);
  });

  it('lists schedules', () => {
    store.create({ name: 'A', cron: '0 0 * * *', playbook: { path: 'a.md', parameters: {} }, cwd: '/tmp' });
    store.create({ name: 'B', cron: '0 6 * * *', playbook: { path: 'b.md', parameters: {} }, cwd: '/tmp' });
    expect(store.list()).toHaveLength(2);
  });

  it('updates a schedule definition', () => {
    const schedule = store.create({
      name: 'Test',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });

    const updated = store.updateDefinition(schedule.id, {
      name: 'Updated',
      cron: '0 6 * * *',
      playbook: { path: 'b.md', parameters: { branch: 'main' } },
    });

    expect(updated.name).toBe('Updated');
    expect(updated.cron).toBe('0 6 * * *');
    expect(updated.playbook).toEqual({ path: 'b.md', parameters: { branch: 'main' } });
  });

  it('updates finite trigger limits while preserving consumed cron runs', () => {
    const schedule = store.create({
      name: 'Finite',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 10,
    });

    store.replace({
      ...schedule,
      remainingTriggers: 4,
    });

    const increased = store.updateDefinition(schedule.id, {
      maxTriggers: 12,
    });
    expect(increased.maxTriggers).toBe(12);
    expect(increased.remainingTriggers).toBe(6);
    expect(increased.stopReason).toBeUndefined();

    const cleared = store.updateDefinition(schedule.id, {
      maxTriggers: null,
    });
    expect(cleared.maxTriggers).toBeUndefined();
    expect(cleared.remainingTriggers).toBeUndefined();
    expect(cleared.stopReason).toBeUndefined();
    expect(cleared.exhaustedAt).toBeUndefined();
  });

  it('marks a lowered trigger limit as exhausted when consumed runs already meet the limit', () => {
    const schedule = store.create({
      name: 'Finite',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 5,
    });

    store.replace({
      ...schedule,
      enabled: true,
      remainingTriggers: 1,
    });

    const updated = store.updateDefinition(schedule.id, {
      maxTriggers: 4,
    });

    expect(updated.maxTriggers).toBe(4);
    expect(updated.remainingTriggers).toBe(0);
    expect(updated.enabled).toBe(false);
    expect(updated.stopReason).toBe('trigger_limit_reached');
    expect(updated.exhaustedAt).toEqual(expect.any(String));
  });

  it('re-enables an auto-exhausted schedule when maxTriggers is cleared', () => {
    const schedule = store.create({
      name: 'Exhausted once',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 1,
    });

    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      stopReason: 'trigger_limit_reached',
      exhaustedAt: '2026-01-01T00:05:00.000Z',
    });

    const rearmed = store.updateDefinition(schedule.id, { maxTriggers: null });

    expect(rearmed.enabled).toBe(true);
    expect(rearmed.maxTriggers).toBeUndefined();
    expect(rearmed.remainingTriggers).toBeUndefined();
    expect(rearmed.stopReason).toBeUndefined();
    expect(rearmed.exhaustedAt).toBeUndefined();
  });

  it('re-enables an auto-exhausted schedule when maxTriggers is raised', () => {
    const schedule = store.create({
      name: 'Exhausted once',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 1,
    });

    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      stopReason: 'trigger_limit_reached',
      exhaustedAt: '2026-01-01T00:05:00.000Z',
    });

    const rearmed = store.updateDefinition(schedule.id, { maxTriggers: 5 });

    // One prior consumption preserved; 5 - 1 = 4 remaining.
    expect(rearmed.enabled).toBe(true);
    expect(rearmed.maxTriggers).toBe(5);
    expect(rearmed.remainingTriggers).toBe(4);
    expect(rearmed.stopReason).toBeUndefined();
    expect(rearmed.exhaustedAt).toBeUndefined();
  });

  it('keeps an operator-disabled schedule disabled after a limit edit', () => {
    const schedule = store.create({
      name: 'Operator off',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 10,
    });

    // Operator toggle — no exhaustion markers.
    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 7,
    });

    const raised = store.updateDefinition(schedule.id, { maxTriggers: 12 });
    expect(raised.enabled).toBe(false);
    expect(raised.maxTriggers).toBe(12);
    expect(raised.remainingTriggers).toBe(9);
    expect(raised.stopReason).toBeUndefined();
    expect(raised.exhaustedAt).toBeUndefined();

    const cleared = store.updateDefinition(schedule.id, { maxTriggers: null });
    expect(cleared.enabled).toBe(false);
    expect(cleared.maxTriggers).toBeUndefined();
    expect(cleared.remainingTriggers).toBeUndefined();
    expect(cleared.stopReason).toBeUndefined();
    expect(cleared.exhaustedAt).toBeUndefined();
  });

  it('stays exhausted when a limit edit does not restore budget', () => {
    const exhaustedAt = '2026-01-01T00:05:00.000Z';
    const schedule = store.create({
      name: 'Still out of budget',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 5,
    });

    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      stopReason: 'trigger_limit_reached',
      exhaustedAt,
    });

    // Same limit (consumed=5 → remaining still 0) — must not re-arm.
    const sameLimit = store.updateDefinition(schedule.id, { maxTriggers: 5 });
    expect(sameLimit.enabled).toBe(false);
    expect(sameLimit.remainingTriggers).toBe(0);
    expect(sameLimit.stopReason).toBe('trigger_limit_reached');
    expect(sameLimit.exhaustedAt).toBe(exhaustedAt);

    // Lower limit still yields remaining 0.
    const lowered = store.updateDefinition(schedule.id, { maxTriggers: 3 });
    expect(lowered.enabled).toBe(false);
    expect(lowered.maxTriggers).toBe(3);
    expect(lowered.remainingTriggers).toBe(0);
    expect(lowered.stopReason).toBe('trigger_limit_reached');
    expect(lowered.exhaustedAt).toBe(exhaustedAt);
  });

  it('re-enables when only a partial exhaustion marker is present', () => {
    const schedule = store.create({
      name: 'Partial marker',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 1,
    });

    // Half-state: exhaustedAt without stopReason (defensive OR in wasAutoExhausted).
    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      exhaustedAt: '2026-01-01T00:05:00.000Z',
    });

    const rearmed = store.updateDefinition(schedule.id, { maxTriggers: null });
    expect(rearmed.enabled).toBe(true);
    expect(rearmed.stopReason).toBeUndefined();
    expect(rearmed.exhaustedAt).toBeUndefined();
  });

  it('does not re-arm a consecutive_failures pause when clearing maxTriggers (issue #2353)', () => {
    const schedule = store.create({
      name: 'Failure paused',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 3,
    });

    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      stopReason: 'consecutive_failures',
      exhaustedAt: '2026-01-01T00:05:00.000Z',
      consecutiveFailures: 5,
      operatorHold: true,
    });

    const cleared = store.updateDefinition(schedule.id, { maxTriggers: null });
    expect(cleared.enabled).toBe(false);
    expect(cleared.stopReason).toBe('consecutive_failures');
    expect(cleared.consecutiveFailures).toBe(5);
    expect(cleared.maxTriggers).toBeUndefined();
  });

  it('toggles enabled state', () => {
    const schedule = store.create({
      name: 'Test',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });

    const updated = store.setEnabled(schedule.id, false);
    expect(updated.enabled).toBe(false);
  });

  it('operatorHold parks a disable and clears on re-enable (issue #2196)', () => {
    const schedule = store.create({
      name: 'Critical residual',
      cron: '0 0 * * *',
      playbook: { path: 'lucy-orchestration-effectiveness.md', parameters: {} },
      cwd: '/tmp',
    });

    // Intentional disable of a critical schedule auto-parks (UI Pause / CLI).
    const plainCriticalDisable = store.setEnabled(schedule.id, false);
    expect(plainCriticalDisable.enabled).toBe(false);
    expect(plainCriticalDisable.operatorHold).toBe(true);

    const unpark = store.setEnabled(schedule.id, true);
    expect(unpark.enabled).toBe(true);
    expect(unpark.operatorHold).toBeUndefined();

    // Explicit hold:false leaves re-armable (ops/test escape hatch).
    const rearmable = store.setEnabled(schedule.id, false, { operatorHold: false });
    expect(rearmable.enabled).toBe(false);
    expect(rearmable.operatorHold).toBeUndefined();

    // Non-critical plain disable does not invent a hold.
    const other = store.create({
      name: 'Nightly idea scout',
      cron: '0 0 * * *',
      playbook: { path: 'repository-idea-scout.md', parameters: {} },
      cwd: '/tmp',
    });
    const otherDisabled = store.setEnabled(other.id, false);
    expect(otherDisabled.operatorHold).toBeUndefined();
  });

  it('tags an operator hold with provenance + heldAt and clears both on re-enable (issue #2520)', () => {
    const schedule = store.create({
      name: 'Critical residual',
      cron: '0 0 * * *',
      playbook: { path: 'lucy-orchestration-effectiveness.md', parameters: {} },
      cwd: '/tmp',
    });

    // Critical intentional disable auto-parks: tagged operator-sourced.
    const parked = store.setEnabled(schedule.id, false);
    expect(parked.operatorHold).toBe(true);
    expect(parked.holdSource).toBe('operator');
    expect(parked.heldAt).toBe(parked.updatedAt);

    // Re-enable clears the whole hold triple.
    const unpark = store.setEnabled(schedule.id, true);
    expect(unpark.operatorHold).toBeUndefined();
    expect(unpark.holdSource).toBeUndefined();
    expect(unpark.heldAt).toBeUndefined();

    // Explicit operatorHold:true (operator PATCH) also tags operator.
    const explicit = store.setEnabled(schedule.id, false, { operatorHold: true });
    expect(explicit.holdSource).toBe('operator');
    expect(typeof explicit.heldAt).toBe('string');
  });

  it('rehydrates a daemon-sourced hold + heldAt across a reload (issue #2520)', async () => {
    const schedule = store.create({
      name: 'Cascade victim',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    // Simulate the #2353 auto-pause writing a daemon-sourced hold.
    store.replace({
      ...schedule,
      enabled: false,
      stopReason: 'consecutive_failures',
      operatorHold: true,
      holdSource: 'daemon',
      heldAt: '2026-08-14T00:10:00.000Z',
    });
    await store.persist();

    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    const after = reloaded.get(schedule.id)!;
    expect(after.operatorHold).toBe(true);
    expect(after.holdSource).toBe('daemon');
    expect(after.heldAt).toBe('2026-08-14T00:10:00.000Z');
  });

  it('replaces a schedule with runtime execution state', () => {
    const schedule = store.create({
      name: 'Runtime',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    const evaluatedAt = new Date().toISOString();

    store.replace({
      ...schedule,
      lastScheduledFor: evaluatedAt,
      lastCronEvaluatedAt: evaluatedAt,
      latestExecution: {
        receiptId: 'receipt-1',
        executionToken: 'token-1',
        scheduledFor: evaluatedAt,
        evaluatedAt,
        triggeredAt: evaluatedAt,
        trigger: 'cron',
        taskId: 'task-1',
        outcome: 'running',
        reasonCode: 'none',
      },
      currentExecution: {
        id: 'receipt-1',
        scheduleId: schedule.id,
        executionToken: 'token-1',
        trigger: 'cron',
        decision: 'cron_due',
        scheduledFor: evaluatedAt,
        evaluatedAt,
        taskId: 'task-1',
        status: 'accepted',
      },
      executionLedger: [
        {
          id: `${schedule.id}:cron:${evaluatedAt}`,
          scheduleId: schedule.id,
          receiptId: 'receipt-1',
          executionToken: 'token-1',
          trigger: 'cron',
          decision: 'cron_due',
          scheduledFor: evaluatedAt,
          evaluatedAt,
          completedAt: evaluatedAt,
          taskId: 'task-1',
          outcome: 'running',
          reasonCode: 'none',
        },
      ],
    });

    const updated = store.get(schedule.id)!;
    expect(updated.latestExecution?.outcome).toBe('running');
    expect(updated.currentExecution?.status).toBe('accepted');
    expect(updated.executionLedger[0]).toEqual(expect.objectContaining({
      taskId: 'task-1',
      outcome: 'running',
      decision: 'cron_due',
    }));
    expect(updated.lastScheduledFor).toBe(evaluatedAt);
  });

  it('deletes a schedule', () => {
    const schedule = store.create({
      name: 'Test',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });

    expect(store.delete(schedule.id)).toBe(true);
    expect(store.list()).toHaveLength(0);
  });

  describe('archive / unarchive (issue #2981)', () => {
    function makeSchedule(name = 'Abandoned Loop') {
      return store.create({
        name,
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
    }

    it('excludes an archived schedule from list() but keeps it in listArchived() and get()', () => {
      const s = makeSchedule();
      const updated = store.archive(s.id, 'no live supply or demand');

      expect(updated.archived).toBe(true);
      expect(updated.archivedReason).toBe('no live supply or demand');
      expect(typeof updated.archivedAt).toBe('string');

      // Dark on the active fleet (drives status/health/attribution exclusion)…
      expect(store.list().map((x) => x.id)).not.toContain(s.id);
      expect(store.listWithComputed().map((x) => x.id)).not.toContain(s.id);
      // …but retained and reachable for audit / un-archive.
      expect(store.get(s.id)?.archived).toBe(true);
      expect(store.listArchived().map((x) => x.id)).toEqual([s.id]);
      expect(store.listArchivedWithComputed().map((x) => x.id)).toEqual([s.id]);
    });

    it('trims a blank reason to undefined rather than storing empty text', () => {
      const s = makeSchedule();
      const updated = store.archive(s.id, '   ');
      expect(updated.archived).toBe(true);
      expect(updated.archivedReason).toBeUndefined();
    });

    it('un-archive returns the schedule to the active fleet and clears the tombstone', () => {
      const s = makeSchedule();
      store.archive(s.id, 'retired');
      const restored = store.unarchive(s.id);

      expect(restored.archived).toBeUndefined();
      expect(restored.archivedAt).toBeUndefined();
      expect(restored.archivedReason).toBeUndefined();
      expect(store.list().map((x) => x.id)).toContain(s.id);
      expect(store.listArchived()).toHaveLength(0);
    });

    it('persists an archived schedule across reload — it is never dropped on write', async () => {
      const s = makeSchedule();
      store.archive(s.id, 'frozen template');
      await store.persist();

      const reloaded = new ScheduleStore(dir);
      await reloaded.load();

      // Absent from the active fleet…
      expect(reloaded.list().map((x) => x.id)).not.toContain(s.id);
      // …but the row survived the round-trip with its metadata intact.
      const archivedRow = reloaded.listArchived().find((x) => x.id === s.id);
      expect(archivedRow?.archived).toBe(true);
      expect(archivedRow?.archivedReason).toBe('frozen template');
      expect(typeof archivedRow?.archivedAt).toBe('string');
    });

    it('excludes an archived schedule from the persisted active-fleet serialization but keeps the file row', async () => {
      const active = makeSchedule('Live Loop');
      const dead = makeSchedule('Dead Loop');
      store.archive(dead.id);
      await store.persist();

      const raw = JSON.parse(await readFile(join(dir, 'schedules.json'), 'utf-8')) as Array<{ id: string; archived?: boolean }>;
      const ids = raw.map((r) => r.id);
      // Both rows are on disk (no data loss)…
      expect(ids).toContain(active.id);
      expect(ids).toContain(dead.id);
      // …with the archived row tagged.
      expect(raw.find((r) => r.id === dead.id)?.archived).toBe(true);
      expect(raw.find((r) => r.id === active.id)?.archived).toBeUndefined();
    });

    it('drops an archived schedule from ROI rollups and rematerializes on un-archive', () => {
      const s = makeSchedule();
      // A schedule has a rollup once it exists.
      expect(store.getRollup(s.id)).toBeDefined();
      store.archive(s.id);
      expect(store.getRollup(s.id)).toBeUndefined();
      store.unarchive(s.id);
      expect(store.getRollup(s.id)).toBeDefined();
    });

    it('computes no nextRunAt for an archived schedule even if it was enabled', () => {
      const s = makeSchedule();
      expect(store.getWithComputed(s.id)?.nextRunAt).not.toBeNull();
      store.archive(s.id);
      // Reachable via the archived computed view — and shows no next fire.
      const enriched = store.listArchivedWithComputed().find((x) => x.id === s.id);
      expect(enriched?.nextRunAt).toBeNull();
    });

    it('re-archiving refreshes archivedAt and clears a now-omitted reason', () => {
      const s = makeSchedule();
      const first = store.archive(s.id, 'first reason');
      expect(first.archivedReason).toBe('first reason');
      // Re-archive without a reason: the stale reason must not linger, and the
      // timestamp advances (documented behavior).
      const second = store.archive(s.id);
      expect(second.archived).toBe(true);
      expect(second.archivedReason).toBeUndefined();
      expect(Date.parse(second.archivedAt!)).toBeGreaterThanOrEqual(Date.parse(first.archivedAt!));
    });

    it('a close-out write (replace) to an archived schedule does not re-materialize its ROI rollup', () => {
      const s = makeSchedule();
      store.archive(s.id);
      expect(store.getRollup(s.id)).toBeUndefined();

      // The close-out write path for a run archived mid-flight goes through
      // `replace()`, carrying a REAL terminal ledger row. It must not resurrect
      // the rollup archiving dropped, or a retired loop silently re-enters
      // fleet ROI carrying that run's attribution.
      store.replace({
        ...store.get(s.id)!,
        lastRunStatus: 'completed',
        executionLedger: [{
          id: 'ledger-1',
          scheduleId: s.id,
          taskId: 'task-1',
          trigger: 'cron',
          decision: 'cron_due',
          evaluatedAt: '2026-01-01T09:00:00.000Z',
          completedAt: '2026-01-01T09:05:00.000Z',
          outcome: 'completed',
          reasonCode: 'none',
        }],
      });

      expect(store.getRollup(s.id)).toBeUndefined();
      expect(store.get(s.id)?.archived).toBe(true);
      expect(store.list().map((x) => x.id)).not.toContain(s.id);

      // Un-archiving is what rebuilds the rollup — from that same real row.
      store.unarchive(s.id);
      expect(store.getRollup(s.id)?.fires).toBe(1);
      expect(store.getRollup(s.id)?.outcomes.completed).toBe(1);
    });

    it('listAll() exposes archived rows so terminal bookkeeping can still reach them', () => {
      const active = makeSchedule('Active');
      const dead = makeSchedule('Dead');
      store.archive(dead.id);

      expect(store.list().map((x) => x.id)).toEqual([active.id]);
      expect(store.listAll().map((x) => x.id).sort()).toEqual([active.id, dead.id].sort());
    });

    it('editing or toggling an archived schedule does not re-materialize its ROI rollup either', () => {
      const s = makeSchedule();
      store.archive(s.id);
      expect(store.getRollup(s.id)).toBeUndefined();

      // `updateDefinition` / `setEnabled` resolve by id, so they reach an
      // archived row (`PATCH /api/schedules/:id`, `kookr schedule disable`).
      // Neither may put a retired loop back into fleet ROI.
      store.updateDefinition(s.id, { name: 'Renamed While Archived' });
      expect(store.getRollup(s.id)).toBeUndefined();

      store.setEnabled(s.id, false);
      expect(store.getRollup(s.id)).toBeUndefined();
      expect(store.listRollups()).toHaveLength(0);

      // Still archived throughout — a write is not an un-archive.
      expect(store.get(s.id)?.archived).toBe(true);
      expect(store.list()).toHaveLength(0);
    });

    it('un-archiving a schedule that was never archived is a no-op', () => {
      const s = makeSchedule();
      const result = store.unarchive(s.id);
      expect(result.archived).toBeUndefined();
      expect(store.list().map((x) => x.id)).toContain(s.id);
      expect(store.listArchived()).toHaveLength(0);
    });

    it('throws for an unknown id', () => {
      expect(() => store.archive('missing')).toThrow(ScheduleValidationError);
      expect(() => store.unarchive('missing')).toThrow(ScheduleValidationError);
    });
  });

  it('persists and loads runtime schedule state atomically', async () => {
    const created = store.create({
      name: 'Persist Test',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 3,
    });

    store.replace({
      ...created,
      remainingTriggers: 0,
      enabled: false,
      stopReason: 'trigger_limit_reached',
      exhaustedAt: '2026-01-01T00:05:00.000Z',
      latestExecution: {
        executionToken: 'token-1',
        evaluatedAt: '2026-01-01T00:00:00.000Z',
        trigger: 'cron',
        outcome: 'dispatch_failed',
        taskId: 'task-1',
        reasonCode: 'validation',
      },
      executionLedger: [
        {
          id: `${created.id}:cron:2026-01-01T00:00:00.000Z`,
          scheduleId: created.id,
          executionToken: 'token-1',
          trigger: 'cron',
          decision: 'catch_up',
          scheduledFor: '2026-01-01T00:00:00.000Z',
          evaluatedAt: '2026-01-01T00:00:01.000Z',
          completedAt: '2026-01-01T00:00:02.000Z',
          taskId: 'task-1',
          outcome: 'dispatch_failed',
          reasonCode: 'validation',
          message: 'Invalid playbook',
        },
      ],
    });
    await store.persist();

    const content = await readFile(join(dir, 'schedules.json'), 'utf-8');
    const data = JSON.parse(content);
    expect(data).toHaveLength(1);
    expect(data[0].latestExecution.outcome).toBe('dispatch_failed');
    expect(data[0].executionLedger).toHaveLength(1);
    expect(data[0].executionLedger[0].decision).toBe('catch_up');
    expect(data[0].remainingTriggers).toBe(0);
    expect(data[0].stopReason).toBe('trigger_limit_reached');

    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0].latestExecution?.outcome).toBe('dispatch_failed');
    expect(reloaded.list()[0].executionLedger[0]).toEqual(expect.objectContaining({
      outcome: 'dispatch_failed',
      reasonCode: 'validation',
      message: 'Invalid playbook',
    }));
    expect(reloaded.list()[0].remainingTriggers).toBe(0);
    expect(reloaded.list()[0].stopReason).toBe('trigger_limit_reached');
    expect(reloaded.list()[0].exhaustedAt).toBe('2026-01-01T00:05:00.000Z');
  });

  it('persists lastRunStatus=skipped across reload (issue #2568)', async () => {
    const created = store.create({
      name: 'Skip persist',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    store.replace({
      ...created,
      lastRunStatus: 'skipped',
      consecutiveFailures: 5,
    });
    await store.persist();

    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.list()[0].lastRunStatus).toBe('skipped');
    expect(reloaded.list()[0].consecutiveFailures).toBe(5);
  });

  it('writes schedules.json compactly (no pretty indentation) (#2217)', async () => {
    store.create({
      name: 'Compact Write',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    await store.persist();

    const content = await readFile(join(dir, 'schedules.json'), 'utf-8');
    const parsed = JSON.parse(content) as Array<{ name: string }>;
    // Couple compact format to a real persist result (not empty/wrong payload).
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe('Compact Write');
    // Canonical compact form: re-stringify of parse equals on-disk bytes.
    expect(content).toBe(JSON.stringify(parsed));
  });

  it('loads legacy pretty-printed schedules.json (#2217)', async () => {
    const pretty = JSON.stringify(
      [
        {
          id: 'legacy-pretty-1',
          name: 'Legacy Pretty',
          cron: '0 0 * * *',
          playbook: { path: 'legacy.md', parameters: {} },
          cwd: '/tmp',
          enabled: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          executionLedger: [],
        },
      ],
      null,
      2,
    );
    // Sanity: fixture is actually pretty-printed (multi-space indent).
    expect(pretty).toMatch(/\n {2}/);
    await writeFile(join(dir, 'schedules.json'), pretty, 'utf-8');

    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.getLoadError()).toBeUndefined();
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0].name).toBe('Legacy Pretty');
    expect(reloaded.list()[0].id).toBe('legacy-pretty-1');
  });

  it('re-arms the persist chain after a failed write while surfacing the failure', async () => {
    const blockedDir = join(dir, 'blocked');
    await writeFile(blockedDir, 'not a directory', 'utf-8');
    const flakyStore = new ScheduleStore(blockedDir);

    flakyStore.create({
      name: 'First',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });

    await expect(flakyStore.persist()).rejects.toThrow();

    await rm(blockedDir, { force: true });
    await mkdir(blockedDir);

    flakyStore.create({
      name: 'Second',
      cron: '0 6 * * *',
      playbook: { path: 'b.md', parameters: {} },
      cwd: '/tmp',
    });

    await expect(flakyStore.persist()).resolves.toBeUndefined();

    const persisted = JSON.parse(await readFile(join(blockedDir, 'schedules.json'), 'utf-8'));
    expect(persisted.map((schedule: { name: string }) => schedule.name)).toEqual(['First', 'Second']);
  });

  it('listWithComputed includes nextRunAt and cronDescription', () => {
    store.create({ name: 'Test', cron: '0 0 * * *', playbook: { path: 'a.md', parameters: {} }, cwd: '/tmp' });

    const computed = store.listWithComputed();
    expect(computed).toHaveLength(1);
    expect(computed[0].cronDescription).toBe('Daily at 00:00');
    expect(new Date(computed[0].nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('listWithComputed uses lastScheduledFor as the cadence watermark', () => {
    const schedule = store.create({
      name: 'Minute Job',
      cron: '* * * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });
    const lastScheduledFor = new Date(Date.now() - 2 * 60_000).toISOString();

    store.replace({
      ...schedule,
      lastScheduledFor,
      latestExecution: {
        executionToken: 'token-1',
        evaluatedAt: lastScheduledFor,
        scheduledFor: lastScheduledFor,
        trigger: 'cron',
        outcome: 'completed',
        reasonCode: 'none',
      },
    });

    const computed = store.getWithComputed(schedule.id)!;
    expect(computed.nextRunAt).not.toBeNull();
    expect(new Date(computed.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('listWithComputed returns null nextRunAt for disabled schedule', () => {
    store.create({
      name: 'Disabled',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      enabled: false,
    });

    const computed = store.listWithComputed();
    expect(computed[0].nextRunAt).toBeNull();
  });

  it('listWithComputed returns null nextRunAt for exhausted schedule', () => {
    const schedule = store.create({
      name: 'Finite',
      cron: '* * * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
      maxTriggers: 1,
    });

    store.replace({
      ...schedule,
      enabled: false,
      remainingTriggers: 0,
      stopReason: 'trigger_limit_reached',
      exhaustedAt: new Date().toISOString(),
    });

    const computed = store.getWithComputed(schedule.id)!;
    expect(computed.nextRunAt).toBeNull();
    expect(computed.stopReason).toBe('trigger_limit_reached');
    expect(computed.remainingTriggers).toBe(0);
  });

  it('rejects update of nonexistent schedule', () => {
    expect(() => store.updateDefinition('nonexistent', { name: 'Nope' })).toThrow(ScheduleValidationError);
  });

  it('rejects update with invalid cron', () => {
    const schedule = store.create({
      name: 'Test',
      cron: '0 0 * * *',
      playbook: { path: 'a.md', parameters: {} },
      cwd: '/tmp',
    });

    expect(() => store.updateDefinition(schedule.id, { cron: 'bad cron bad cron bad' })).toThrow(ScheduleValidationError);
  });

  it('loads gracefully with corrupted JSON', async () => {
    await writeFile(join(dir, 'schedules.json'), '{ broken json', 'utf-8');
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(0);
  });

  it('loads gracefully when file does not exist', async () => {
    const reloaded = new ScheduleStore('/nonexistent/path');
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(0);
  });

  describe('playbook source carry-through (R2, R10.8)', () => {
    it('create stores an explicit scope', () => {
      const schedule = store.create({
        name: 'Plugin Job',
        cron: '0 0 * * *',
        playbook: { path: 'plug.md', parameters: {}, scope: 'plugin' },
        cwd: '/tmp',
      });
      expect(schedule.playbook).toEqual({ path: 'plug.md', parameters: {}, scope: 'plugin' });
    });

    it('create without scope leaves it unset (legacy = project)', () => {
      const schedule = store.create({
        name: 'Legacy',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      expect(schedule.playbook.scope).toBeUndefined();
    });

    it('updateDefinition carries a new scope through', () => {
      const schedule = store.create({
        name: 'Job',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      const updated = store.updateDefinition(schedule.id, {
        playbook: { path: 'usr.md', parameters: {}, scope: 'user' },
      });
      expect(updated.playbook).toEqual({ path: 'usr.md', parameters: {}, scope: 'user' });
    });

    it('an update that omits scope preserves the already-pinned scope (no un-pin)', () => {
      const schedule = store.create({
        name: 'Pinned',
        cron: '0 0 * * *',
        playbook: { path: 'plug.md', parameters: {}, scope: 'plugin' },
        cwd: '/tmp',
      });
      // Patch path+parameters only — scope omitted. Must stay 'plugin'.
      const updated = store.updateDefinition(schedule.id, {
        playbook: { path: 'plug.md', parameters: { branch: 'main' } },
      });
      expect(updated.playbook).toEqual({ path: 'plug.md', parameters: { branch: 'main' }, scope: 'plugin' });
    });

    it('scope survives a persist + reload round-trip', async () => {
      store.create({
        name: 'Plugin Job',
        cron: '0 0 * * *',
        playbook: { path: 'plug.md', parameters: {}, scope: 'plugin' },
        cwd: '/tmp',
      });
      await store.persist();

      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      expect(reloaded.list()[0].playbook.scope).toBe('plugin');
    });

    it('source cwd survives create, partial update, and persist + reload', async () => {
      const schedule = store.create({
        name: 'Split source and target',
        cron: '0 0 * * *',
        playbook: {
          path: 'triage.md',
          parameters: { repo: 'owner/repo' },
          scope: 'project',
          sourceCwd: '/catalog/repo',
        },
        cwd: '/target/repo',
      });

      const updated = store.updateDefinition(schedule.id, {
        playbook: { path: 'triage.md', parameters: { repo: 'other/repo' } },
      });
      expect(updated.playbook.sourceCwd).toBe('/catalog/repo');

      await store.persist();
      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      expect(reloaded.get(schedule.id)?.playbook.sourceCwd).toBe('/catalog/repo');
    });
  });

  describe('cached playbook resolution health (R9)', () => {
    it('reports unknown until the cache is seeded, then the cached tri-state', () => {
      const schedule = store.create({
        name: 'Health',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      const sig = scheduleResolutionSignature(schedule);

      // Cache miss → unknown (never broken).
      expect(store.getWithComputed(schedule.id)!.playbookResolution).toBe('unknown');

      store.setPlaybookResolution(schedule.id, sig, true);
      expect(store.getWithComputed(schedule.id)!.playbookResolution).toBe('resolvable');

      store.setPlaybookResolution(schedule.id, sig, false);
      expect(store.getWithComputed(schedule.id)!.playbookResolution).toBe('unresolvable');
    });

    it('falls back to unknown when the cached signature is stale (cwd/path edit)', () => {
      const schedule = store.create({
        name: 'Edited',
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
      });
      store.setPlaybookResolution(schedule.id, scheduleResolutionSignature(schedule), true);
      expect(store.getWithComputed(schedule.id)!.playbookResolution).toBe('resolvable');

      // Edit the path — the cached entry's signature no longer matches.
      store.updateDefinition(schedule.id, { playbook: { path: 'b.md', parameters: {} } });
      expect(store.getWithComputed(schedule.id)!.playbookResolution).toBe('unknown');
    });
  });

  // issue #1582: cost/artifact enrichment on executionLedger rows.
  describe('executionLedger cost/artifact enrichment (#1582)', () => {
    function baseLedgerEntry(overrides: Record<string, unknown>): Record<string, unknown> {
      return {
        id: 's1:cron:2026-01-01T00:00:00.000Z',
        scheduleId: 's1',
        trigger: 'cron',
        decision: 'cron_due',
        evaluatedAt: '2026-01-01T00:00:01.000Z',
        outcome: 'completed',
        ...overrides,
      };
    }

    async function loadWithLedger(entries: Record<string, unknown>[]) {
      const raw = [{
        id: 's1',
        name: 'Enriched',
        enabled: true,
        cron: '0 0 * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'claude',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        executionLedger: entries,
      }];
      await writeFile(join(dir, 'schedules.json'), JSON.stringify(raw), 'utf-8');
      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      return reloaded.list()[0].executionLedger;
    }

    it('loads a legacy entry with no cost/artifact fields unchanged (no migration)', async () => {
      const ledger = await loadWithLedger([baseLedgerEntry({ taskId: 'task-legacy' })]);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).not.toHaveProperty('tokenUsage');
      expect(ledger[0]).not.toHaveProperty('artifacts');
      expect(ledger[0].taskId).toBe('task-legacy');
    });

    it('round-trips a well-formed tokenUsage + artifacts entry', async () => {
      const ledger = await loadWithLedger([baseLedgerEntry({
        taskId: 'task-1',
        tokenUsage: {
          inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2,
          costUsd: 0.42, provider: 'anthropic', model: 'claude-opus-4-8', pricingQuality: 'exact',
        },
        artifacts: ['https://github.com/kookr-ai/kookr/pull/1', ''],
      })]);
      expect(ledger[0].tokenUsage).toEqual({
        inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2,
        costUsd: 0.42, provider: 'anthropic', model: 'claude-opus-4-8', pricingQuality: 'exact',
      });
      // Empty-string artifact is dropped by normalization.
      expect(ledger[0].artifacts).toEqual(['https://github.com/kookr-ai/kookr/pull/1']);
    });

    // Invariant: a malformed/partial tokenUsage never survives normalization —
    // it is dropped rather than patched with zeros, so a missing field always
    // means "not measured", never a fabricated $0. Property-checked over a
    // table of malformed shapes.
    it('drops malformed tokenUsage instead of fabricating a partial/zero cost', async () => {
      const malformed: unknown[] = [
        { inputTokens: 1 }, // missing the rest
        { inputTokens: '1', outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 5 }, // wrong type
        { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, // missing costUsd
        'not-an-object',
        null,
        42,
      ];
      for (const tokenUsage of malformed) {
        const ledger = await loadWithLedger([baseLedgerEntry({ taskId: 't', tokenUsage })]);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]).not.toHaveProperty('tokenUsage');
      }
    });

    // Invariant: normalization is idempotent — persisting a normalized ledger
    // and reloading it yields an identical row (no field churn across reloads).
    it('is idempotent across a persist + reload of the normalized ledger', async () => {
      await loadWithLedger([baseLedgerEntry({
        taskId: 'task-1',
        completedAt: '2026-01-01T00:00:02.000Z',
        tokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
        artifacts: ['https://github.com/kookr-ai/kookr/pull/2', ''],
      })]);
      // Store A loads the raw file, then re-persists its NORMALIZED form.
      const storeA = new ScheduleStore(dir);
      await storeA.load();
      const first = storeA.list()[0].executionLedger;
      await storeA.persist();
      // Store B reloads the persisted normalized form — must match byte-for-byte.
      const storeB = new ScheduleStore(dir);
      await storeB.load();
      const second = storeB.list()[0].executionLedger;
      expect(second).toEqual(first);
      expect(second[0].artifacts).toEqual(['https://github.com/kookr-ai/kookr/pull/2']);
    });

    it('drops a non-array artifacts field', async () => {
      const ledger = await loadWithLedger([baseLedgerEntry({ taskId: 't', artifacts: 'not-an-array' })]);
      expect(ledger[0]).not.toHaveProperty('artifacts');
    });
  });

  // issue #1392: the per-schedule execution ledger is bounded so a
  // once-per-minute schedule cannot accrue ~1,440 rows/day of unbounded memory
  // and O(ledger) write amplification.
  describe('executionLedger cap (#1392)', () => {
    function ledgerEntry(
      seq: number,
      outcome: ScheduleExecutionLedgerEntry['outcome'] = 'completed',
    ): ScheduleExecutionLedgerEntry {
      const stamp = `2026-01-01T00:${String(seq % 60).padStart(2, '0')}:00.000Z`;
      return {
        id: `s1:cron:${seq}`,
        scheduleId: 's1',
        trigger: 'cron',
        decision: 'cron_due',
        evaluatedAt: stamp,
        outcome,
        taskId: `task-${seq}`,
      };
    }

    it('classifies mid-flight outcomes as pending and terminal ones as not', () => {
      expect(isPendingLedgerEntry(ledgerEntry(1, 'running'))).toBe(true);
      expect(isPendingLedgerEntry(ledgerEntry(1, 'queued'))).toBe(true);
      expect(isPendingLedgerEntry(ledgerEntry(1, 'queued_capacity'))).toBe(true);
      expect(isPendingLedgerEntry(ledgerEntry(1, 'completed'))).toBe(false);
      expect(isPendingLedgerEntry(ledgerEntry(1, 'skipped_coalesced'))).toBe(false);
      expect(isPendingLedgerEntry(ledgerEntry(1, 'dispatch_failed'))).toBe(false);
    });

    it('is a no-op when the ledger is within the cap', () => {
      const ledger = Array.from({ length: 3 }, (_, i) => ledgerEntry(i));
      expect(pruneExecutionLedger(ledger, 5)).toBe(ledger);
    });

    it('bounds to the cap and retains the most-recent entries', () => {
      const ledger = Array.from({ length: 25 }, (_, i) => ledgerEntry(i));
      const pruned = pruneExecutionLedger(ledger, 10);
      expect(pruned).toHaveLength(10);
      // Newest-N retained (ids 15..24, chronological order preserved).
      expect(pruned.map((e) => e.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `s1:cron:${15 + i}`),
      );
    });

    it('keeps a pending row that falls outside the newest-N window', () => {
      // Oldest row is pending; the rest are terminal. Pruning to 3 would drop it
      // by pure recency, but a later reconcile keys off it — it must survive.
      const ledger = [
        ledgerEntry(0, 'running'),
        ...Array.from({ length: 9 }, (_, i) => ledgerEntry(i + 1)),
      ];
      const pruned = pruneExecutionLedger(ledger, 3);
      // 3 newest terminal + the retained pending row, pending first (chrono order).
      expect(pruned).toHaveLength(4);
      expect(pruned[0]).toMatchObject({ id: 's1:cron:0', outcome: 'running' });
      expect(pruned.slice(1).map((e) => e.id)).toEqual(['s1:cron:7', 's1:cron:8', 's1:cron:9']);
    });

    it('defaults the cap to MAX_LEDGER_ENTRIES', () => {
      const ledger = Array.from({ length: MAX_LEDGER_ENTRIES + 5 }, (_, i) => ledgerEntry(i));
      const pruned = pruneExecutionLedger(ledger);
      expect(pruned).toHaveLength(MAX_LEDGER_ENTRIES);
      expect(pruned[pruned.length - 1].id).toBe(`s1:cron:${MAX_LEDGER_ENTRIES + 4}`);
    });

    it('bounds an oversized legacy ledger on load', async () => {
      const over = MAX_LEDGER_ENTRIES + 50;
      const entries = Array.from({ length: over }, (_, i) => ({
        id: `s1:cron:${i}`,
        scheduleId: 's1',
        trigger: 'cron',
        decision: 'cron_due',
        evaluatedAt: '2026-01-01T00:00:00.000Z',
        outcome: 'completed',
        taskId: `task-${i}`,
      }));
      const raw = [{
        id: 's1',
        name: 'Legacy bloat',
        enabled: true,
        cron: '* * * * *',
        playbook: { path: 'a.md', parameters: {} },
        cwd: '/tmp',
        agentType: 'claude',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        executionLedger: entries,
      }];
      await writeFile(join(dir, 'schedules.json'), JSON.stringify(raw), 'utf-8');
      const reloaded = new ScheduleStore(dir);
      await reloaded.load();
      const ledger = reloaded.list()[0].executionLedger;
      expect(ledger).toHaveLength(MAX_LEDGER_ENTRIES);
      // Trimmed from the OLD end: the retained window is the newest MAX rows,
      // so both boundaries pin the recency direction (an off-by-one trimming the
      // wrong end would keep the last id but shift the first).
      expect(ledger[0].id).toBe(`s1:cron:${over - MAX_LEDGER_ENTRIES}`);
      expect(ledger[ledger.length - 1].id).toBe(`s1:cron:${over - 1}`);
    });
  });
});

describe('failure policy + provider-failure memory (issue #3085)', () => {
  it('isScheduleFailurePolicy accepts only known values', () => {
    expect(isScheduleFailurePolicy('default')).toBe(true);
    expect(isScheduleFailurePolicy('recovery_critical')).toBe(true);
    expect(isScheduleFailurePolicy('other')).toBe(false);
    expect(isScheduleFailurePolicy(undefined)).toBe(false);
  });

  describe('recordProviderFailure', () => {
    it('upserts a provider, replacing a prior entry so the timestamp is the latest', () => {
      const first = recordProviderFailure(undefined, 'claude-code', '2026-09-09T11:00:00.000Z', 'launch_error');
      expect(first).toEqual([
        { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z', reasonCode: 'launch_error' },
      ]);
      const second = recordProviderFailure(first, 'claude-code', '2026-09-09T11:41:00.000Z');
      expect(second).toEqual([{ provider: 'claude-code', at: '2026-09-09T11:41:00.000Z' }]);
    });

    it('keeps distinct providers and bounds the list to the cap', () => {
      let list: ScheduleProviderFailure[] = [];
      for (let i = 0; i < MAX_RECENT_PROVIDER_FAILURES + 3; i++) {
        list = recordProviderFailure(list, `agent-${i}`, `2026-09-09T${String(i).padStart(2, '0')}:00:00.000Z`);
      }
      expect(list).toHaveLength(MAX_RECENT_PROVIDER_FAILURES);
      // Newest retained, oldest dropped.
      expect(list[list.length - 1].provider).toBe(`agent-${MAX_RECENT_PROVIDER_FAILURES + 2}`);
      expect(list[0].provider).toBe('agent-3');
    });
  });

  describe('clearProviderFailure', () => {
    it('drops the named provider and returns undefined when empty', () => {
      const list = recordProviderFailure(undefined, 'codex-cli', '2026-09-09T11:00:00.000Z');
      expect(clearProviderFailure(list, 'codex-cli')).toBeUndefined();
    });
    it('preserves other providers still remembered', () => {
      let list = recordProviderFailure(undefined, 'claude-code', '2026-09-09T11:00:00.000Z');
      list = recordProviderFailure(list, 'grok-build', '2026-09-09T11:05:00.000Z');
      expect(clearProviderFailure(list, 'grok-build')).toEqual([
        { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z' },
      ]);
    });
  });

  describe('providersToAvoid', () => {
    const now = Date.parse('2026-09-09T12:00:00.000Z');
    it('returns providers whose failure is within the window', () => {
      const schedule = {
        recentProviderFailures: [
          { provider: 'claude-code', at: '2026-09-09T11:45:00.000Z' },
        ],
      };
      // 30-minute window comfortably covers a 15-minute-old failure.
      expect(providersToAvoid(schedule, now, 30 * 60_000)).toEqual(['claude-code']);
    });
    it('ages out a failure older than the window so a recovered provider is re-probed', () => {
      const schedule = {
        recentProviderFailures: [
          { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z' }, // 60m ago
        ],
      };
      expect(providersToAvoid(schedule, now, 30 * 60_000)).toEqual([]);
    });
    it('is empty for a schedule with no memory or a non-positive window', () => {
      expect(providersToAvoid({}, now, 30 * 60_000)).toEqual([]);
      expect(providersToAvoid(
        { recentProviderFailures: [{ provider: 'x', at: '2026-09-09T11:59:00.000Z' }] },
        now,
        0,
      )).toEqual([]);
    });
  });
});

describe('ScheduleStore failurePolicy + provider memory persistence (issue #3085)', () => {
  let dir: string;
  let store: ScheduleStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'schedule-fp-test-'));
    store = new ScheduleStore(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('create stores a recovery_critical policy and rejects an invalid one', () => {
    const s = store.create({
      name: 'sentinel',
      cron: '11,41 * * * *',
      playbook: { path: 'sentinel.md', parameters: {} },
      cwd: '/tmp',
      failurePolicy: 'recovery_critical',
    });
    expect(s.failurePolicy).toBe('recovery_critical');
    expect(() => store.create({
      name: 'bad',
      cron: '0 0 * * *',
      playbook: { path: 'x.md', parameters: {} },
      cwd: '/tmp',
      // @ts-expect-error invalid policy is rejected at runtime
      failurePolicy: 'nope',
    })).toThrow(ScheduleValidationError);
  });

  it('create omits a default policy so the field stays absent', () => {
    const s = store.create({
      name: 'plain',
      cron: '0 0 * * *',
      playbook: { path: 'x.md', parameters: {} },
      cwd: '/tmp',
      failurePolicy: 'default',
    });
    expect(s.failurePolicy).toBeUndefined();
  });

  it('updateDefinition sets and clears the failure policy', () => {
    const s = store.create({
      name: 'sentinel',
      cron: '0 0 * * *',
      playbook: { path: 'x.md', parameters: {} },
      cwd: '/tmp',
    });
    expect(store.updateDefinition(s.id, { failurePolicy: 'recovery_critical' }).failurePolicy)
      .toBe('recovery_critical');
    // Omitting leaves it unchanged.
    expect(store.updateDefinition(s.id, { name: 'renamed' }).failurePolicy)
      .toBe('recovery_critical');
    // null clears back to default.
    expect(store.updateDefinition(s.id, { failurePolicy: null }).failurePolicy)
      .toBeUndefined();
  });

  it('round-trips failurePolicy and recentProviderFailures through persist/reload', async () => {
    const s = store.create({
      name: 'sentinel',
      cron: '0 0 * * *',
      playbook: { path: 'x.md', parameters: {} },
      cwd: '/tmp',
      failurePolicy: 'recovery_critical',
    });
    store.replace({
      ...store.get(s.id)!,
      recentProviderFailures: [
        { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z', reasonCode: 'launch_error' },
      ],
    });
    await store.persist();
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    const back = reloaded.get(s.id)!;
    expect(back.failurePolicy).toBe('recovery_critical');
    expect(back.recentProviderFailures).toEqual([
      { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z', reasonCode: 'launch_error' },
    ]);
  });

  it('drops malformed provider-failure entries on reload', async () => {
    const raw = [{
      id: 's1',
      name: 'sentinel',
      enabled: true,
      cron: '0 0 * * *',
      playbook: { path: 'x.md', parameters: {} },
      cwd: '/tmp',
      failurePolicy: 'recovery_critical',
      recentProviderFailures: [
        { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z' },
        { provider: '', at: '2026-09-09T11:00:00.000Z' },
        { provider: 'grok-build', at: 'not-a-date' },
        { at: '2026-09-09T11:00:00.000Z' },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      executionLedger: [],
    }];
    await writeFile(join(dir, 'schedules.json'), JSON.stringify(raw), 'utf-8');
    const reloaded = new ScheduleStore(dir);
    await reloaded.load();
    expect(reloaded.get('s1')!.recentProviderFailures).toEqual([
      { provider: 'claude-code', at: '2026-09-09T11:00:00.000Z' },
    ]);
  });
});

describe('failure backoff (issue #4186)', () => {
  const HOUR = 3_600_000;
  const anchor = new Date('2026-11-18T08:00:00.000Z');

  it('doubles the cron gap per consecutive failure and caps it at 6 h', () => {
    const delays = [1, 2, 3, 4, 10, 2000].map((n) => {
      const b = computeFailureBackoff('*/30 * * * *', n, anchor)!;
      return Date.parse(b.notBefore) - anchor.getTime();
    });
    expect(delays).toEqual([1 * HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 6 * HOUR, 6 * HOUR]);
    expect(FAILURE_BACKOFF_MAX_INTERVAL_MS).toBe(6 * HOUR);
    expect(computeFailureBackoff('*/30 * * * *', 3, anchor)?.level).toBe(3);
  });

  it('is absent with no failure, an unparseable cron, or a cron already slower than the cap', () => {
    expect(computeFailureBackoff('*/30 * * * *', 0, anchor)).toBeUndefined();
    expect(computeFailureBackoff('not a cron', 2, anchor)).toBeUndefined();
    expect(computeFailureBackoff('0 0 * * *', 5, anchor)).toBeUndefined();
  });

  it('keeps backing off a clustered cron at the end of its active window', () => {
    // Hourly 09:00-17:00: the gap after 16:00 is overnight, but the cadence
    // is still hourly, so the backoff must survive the night.
    const lastFire = new Date('2026-11-18T16:00:00.000Z');
    const backoff = computeFailureBackoff('0 9-17 * * *', 2, lastFire);
    expect(backoff).toBeDefined();
    expect(Date.parse(backoff!.notBefore) - lastFire.getTime()).toBe(4 * HOUR);
  });

  it('nextScheduledRunFor skips cron occurrences before notBefore and keeps one landing on it', () => {
    const base = {
      cron: '*/30 * * * *',
      createdAt: '2026-11-18T00:00:00.000Z',
      lastScheduledFor: '2026-11-18T08:00:00.000Z',
    };
    expect(nextScheduledRunFor(base)?.toISOString()).toBe('2026-11-18T08:30:00.000Z');
    expect(nextScheduledRunFor({
      ...base,
      failureBackoff: { level: 2, notBefore: '2026-11-18T10:00:00.000Z' },
    })?.toISOString()).toBe('2026-11-18T10:00:00.000Z');
    // A backoff that already elapsed changes nothing.
    expect(nextScheduledRunFor({
      ...base,
      failureBackoff: { level: 1, notBefore: '2026-11-18T07:00:00.000Z' },
    })?.toISOString()).toBe('2026-11-18T08:30:00.000Z');
  });

  it('loads a persisted backoff, drops a malformed one, and treats a legacy row as having none', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'schedule-backoff-load-'));
    try {
      const row = (id: string, extra: Record<string, unknown>) => ({
        id,
        name: id,
        cron: '*/30 * * * *',
        playbook: { path: 'x.md', parameters: {} },
        cwd: '/tmp',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        executionLedger: [],
        ...extra,
      });
      await writeFile(join(dir, 'schedules.json'), JSON.stringify([
        row('ok', { consecutiveFailures: 2, failureBackoff: { level: 2, notBefore: '2026-11-18T10:00:00.000Z' } }),
        row('bad', { failureBackoff: { level: 'x', notBefore: 'nope' } }),
        row('legacy', {}),
      ]), 'utf-8');
      const store = new ScheduleStore(dir);
      await store.load();
      expect(store.get('ok')?.failureBackoff).toEqual({ level: 2, notBefore: '2026-11-18T10:00:00.000Z' });
      expect(store.get('bad')?.failureBackoff).toBeUndefined();
      expect(store.get('legacy')?.failureBackoff).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite a corrupt schedules.json when loadError is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-schedule-corrupt-'));
    try {
      const corruptContent = '{ not valid json';
      await writeFile(join(dir, 'schedules.json'), corruptContent, 'utf-8');
      const store = new ScheduleStore(dir);
      await store.load();
      expect(store.getLoadError()).toBeDefined();
      await expect(store.persist()).rejects.toThrow(/loadError/i);
      const onDisk = await readFile(join(dir, 'schedules.json'), 'utf-8');
      expect(onDisk).toBe(corruptContent);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('coalesceConsecutivePauseSkips', () => {
  const entry = (
    id: string,
    outcome: ScheduleExecutionLedgerEntry['outcome'],
    reasonCode?: ScheduleExecutionLedgerEntry['reasonCode'],
    extra: Partial<ScheduleExecutionLedgerEntry> = {},
  ): ScheduleExecutionLedgerEntry => ({
    id,
    scheduleId: 'sched-1',
    trigger: 'cron',
    decision: 'on_time',
    evaluatedAt: '2026-12-19T00:00:00.000Z',
    outcome,
    ...(reasonCode ? { reasonCode } : {}),
    ...extra,
  });

  it('collapses consecutive identical skipped_project_automation and skipped_safe_mode rows into the newest entry', () => {
    const ledger = [
      entry('e1', 'completed'),
      entry('e2', 'skipped_project_automation', 'project_automation'),
      entry('e3', 'skipped_project_automation', 'project_automation'),
      entry('e4', 'skipped_project_automation', 'project_automation'),
      entry('e5', 'skipped_safe_mode', 'safe_mode'),
      entry('e6', 'skipped_safe_mode', 'safe_mode'),
      entry('e7', 'completed'),
      entry('e8', 'skipped_project_automation', 'project_automation'),
    ];
    const compacted = coalesceConsecutivePauseSkips(ledger);
    expect(compacted.map((e) => e.id)).toEqual(['e1', 'e4', 'e6', 'e7', 'e8']);
  });

  it('does not collapse non-pause skip outcomes, distinct reasonCodes, or rows carrying a taskId', () => {
    const ledger = [
      entry('a1', 'skipped_active', 'previous_run_active'),
      entry('a2', 'skipped_active', 'previous_run_active'),
      entry('r1', 'skipped_project_automation', 'project_automation'),
      entry('r2', 'skipped_project_automation', 'none'),
      entry('p1', 'skipped_project_automation', 'project_automation', { taskId: 't1' }),
      entry('p2', 'skipped_project_automation', 'project_automation'),
      entry('p3', 'skipped_project_automation', 'project_automation', { taskId: 't2' }),
    ];
    expect(coalesceConsecutivePauseSkips(ledger).map((e) => e.id)).toEqual(['a1', 'a2', 'r1', 'r2', 'p1', 'p2', 'p3']);
  });

  it('compacts bloated legacy pause-skip runs (> MAX_LEDGER_ENTRIES) before pruning so older runs survive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'schedule-coalesce-load-'));
    try {
      const count = MAX_LEDGER_ENTRIES + 50;
      const repeated = Array.from({ length: count }, (_, i) =>
        entry(`skip-${i}`, 'skipped_project_automation', 'project_automation', {
          evaluatedAt: new Date(Date.UTC(2026, 11, 19, 0, i)).toISOString(),
        }),
      );
      await writeFile(join(dir, 'schedules.json'), JSON.stringify([{
        id: 'sched-1',
        name: 'Paused schedule',
        cron: '* * * * *',
        playbook: { path: 'x.md', parameters: {} },
        cwd: '/tmp',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        executionLedger: [entry('ok-0', 'completed'), ...repeated],
      }]), 'utf-8');
      const store = new ScheduleStore(dir);
      await store.load();
      const loaded = store.get('sched-1');
      expect(loaded?.executionLedger.map((e) => e.id)).toEqual(['ok-0', `skip-${count - 1}`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
