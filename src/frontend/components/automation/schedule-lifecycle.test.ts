import { describe, expect, test } from 'vitest';
import type { ScheduleResponse } from '../../../shared/protocol.js';
import {
  DORMANT_THRESHOLD_MS,
  classifySchedule,
  formatDedupedLastRun,
  formatHumanCadence,
  getSchedulePauseReason,
  partitionSchedules,
} from './schedule-lifecycle.js';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeSchedule(overrides: Partial<ScheduleResponse> = {}): ScheduleResponse {
  return {
    id: 'sched-1',
    name: 'Nightly Scout',
    enabled: true,
    cron: '0 3 * * *',
    cronDescription: 'daily at 03:00',
    nextRunAt: new Date(NOW + 3_600_000).toISOString(),
    playbook: { path: 'scout.md', parameters: {} },
    cwd: '/repo',
    executionLedger: [],
    createdAt: new Date(NOW - 10 * 86_400_000).toISOString(),
    updatedAt: new Date(NOW - 3_600_000).toISOString(),
    lastRunAt: new Date(NOW - 2 * 3_600_000).toISOString(),
    ...overrides,
  };
}

describe('schedule-lifecycle', () => {
  test('classifies active, paused, and dormant schedules with mutually exclusive rules', () => {
    const active = makeSchedule({ id: 'active-1' });
    const newlyCreated = makeSchedule({ id: 'active-new', lastRunAt: undefined, nextRunAt: new Date(NOW + 60_000).toISOString() });
    const disabled = makeSchedule({ id: 'paused-disabled', enabled: false });
    const triggerLimit = makeSchedule({ id: 'paused-limit', stopReason: 'trigger_limit_reached' });
    const consecFail = makeSchedule({ id: 'paused-fail', stopReason: 'consecutive_failures' });
    const breakerPaused = makeSchedule({ id: 'paused-breaker' });
    const dormantAge = makeSchedule({ id: 'dormant-old', lastRunAt: new Date(NOW - DORMANT_THRESHOLD_MS).toISOString() });
    const dormantNeverNoNext = makeSchedule({ id: 'dormant-never', lastRunAt: undefined, nextRunAt: null });

    const pausedIds = new Set(['paused-breaker']);

    expect(classifySchedule(active, NOW, pausedIds)).toBe('active');
    expect(classifySchedule(newlyCreated, NOW, pausedIds)).toBe('active');
    expect(classifySchedule(disabled, NOW, pausedIds)).toBe('paused');
    expect(classifySchedule(triggerLimit, NOW, pausedIds)).toBe('paused');
    expect(classifySchedule(consecFail, NOW, pausedIds)).toBe('paused');
    expect(classifySchedule(breakerPaused, NOW, pausedIds)).toBe('paused');
    expect(classifySchedule(dormantAge, NOW, pausedIds)).toBe('dormant');
    expect(classifySchedule(dormantNeverNoNext, NOW, pausedIds)).toBe('dormant');

    const partition = partitionSchedules(
      [active, newlyCreated, disabled, triggerLimit, consecFail, breakerPaused, dormantAge, dormantNeverNoNext],
      NOW,
      { 'paused-breaker': { reason: 'hard_cap_usd' } },
    );
    expect(partition.active.map((s) => s.id)).toEqual(['active-1', 'active-new']);
    expect(partition.paused.map((s) => s.id)).toEqual(['paused-disabled', 'paused-limit', 'paused-fail', 'paused-breaker']);
    expect(partition.dormant.map((s) => s.id)).toEqual(['dormant-old', 'dormant-never']);
    expect(partition.total).toBe(8);
    expect(partition.sumMatches).toBe(true);
    expect(partition.exactCountLabel).toBe('Exact count: 2 + 4 + 2 = 8');
  });

  test('returns explicit human pause badges for every reason', () => {
    expect(getSchedulePauseReason(makeSchedule({ enabled: true }), 'hard_cap_usd')).toBe('PAUSED: burn cap hit');
    expect(getSchedulePauseReason(makeSchedule({ enabled: true }), 'error_loop')).toBe('PAUSED: 3× error loop');
    expect(getSchedulePauseReason(makeSchedule({ enabled: true }), 'cpu_cooldown')).toBe('PAUSED: CPU cooldown');
    expect(getSchedulePauseReason(makeSchedule({ stopReason: 'consecutive_failures' }))).toBe('PAUSED: consecutive failures');
    expect(getSchedulePauseReason(makeSchedule({ stopReason: 'trigger_limit_reached' }))).toBe('PAUSED: trigger limit');
    expect(getSchedulePauseReason(makeSchedule({ enabled: false, operatorHold: true, holdSource: 'operator' }))).toBe('PAUSED: operator hold');
    expect(getSchedulePauseReason(makeSchedule({ enabled: false }))).toBe('PAUSED: disabled');
    expect(getSchedulePauseReason(makeSchedule({ enabled: true }))).toBeNull();
  });

  test('formats readable cadence and deduplicates last-run phrasing', () => {
    expect(formatHumanCadence(makeSchedule({ cronDescription: '  daily   at 03:00  ' }))).toBe('Daily at 03:00');
    expect(formatHumanCadence(makeSchedule({ cronDescription: '' }))).toBe('Cron: 0 3 * * *');

    const stale = makeSchedule({
      lastRunAt: new Date(NOW - 90 * 86_400_000).toISOString(),
      lastCronEvaluatedAt: new Date(NOW - 91 * 86_400_000).toISOString(),
    });
    const deduped = formatDedupedLastRun(stale, NOW);
    expect(deduped).toBe('last run 90d ago');
    expect(deduped).not.toContain('91d');
    expect(deduped).not.toContain('checked');

    const checkOnly = makeSchedule({
      lastRunAt: undefined,
      lastCronEvaluatedAt: new Date(NOW - 2 * 3_600_000).toISOString(),
    });
    expect(formatDedupedLastRun(checkOnly, NOW)).toBe('checked 2h ago');
    expect(formatDedupedLastRun(makeSchedule({ lastRunAt: undefined, lastCronEvaluatedAt: undefined }), NOW)).toBe('never run');
  });
});
