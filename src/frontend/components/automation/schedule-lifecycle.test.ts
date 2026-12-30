import { describe, expect, test } from 'vitest';
import type { ScheduleResponse } from '../../../shared/protocol.js';
import {
  DORMANT_THRESHOLD_MS,
  classifySchedule,
  computePausedScheduleBreakdown,
  formatDedupedLastRun,
  formatHumanCadence,
  getAuthOutageResumeReason,
  getSchedulePauseBadgeMeta,
  getSchedulePauseReason,
  isAuthOutageSchedule,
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

  test('maps oauth_org_not_allowed, timeout-paused, and user-paused badges distinctly and computes honest breakdown', () => {
    const oauthSched = makeSchedule({
      id: 'sched-oauth',
      enabled: false,
      latestExecution: {
        executionToken: 'tok-oauth',
        evaluatedAt: new Date(NOW).toISOString(),
        trigger: 'cron',
        outcome: 'dispatch_failed',
        reasonCode: 'auth_expired',
        message: 'Relay rejected credentials: oauth_org_not_allowed',
      },
    });
    expect(isAuthOutageSchedule(oauthSched)).toBe(true);
    expect(getSchedulePauseReason(oauthSched)).toBe('PAUSED: Auth Outage (oauth_org_not_allowed)');
    expect(getAuthOutageResumeReason(oauthSched)).toContain('oauth_org_not_allowed');
    expect(getSchedulePauseBadgeMeta(oauthSched)).toMatchObject({
      category: 'auth_outage',
      icon: 'lock',
      tone: 'critical',
    });

    const timeoutPaused = Array.from({ length: 8 }, (_, idx) => makeSchedule({
      id: `sched-timeout-${idx}`,
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      stopReason: 'consecutive_failures',
      consecutiveFailures: 3,
      latestExecution: {
        executionToken: `tok-t-${idx}`,
        evaluatedAt: new Date(NOW).toISOString(),
        trigger: 'cron',
        outcome: 'cancelled',
        terminalReason: {
          reasonCode: 'timeout',
          source: 'watchdog',
          at: new Date(NOW).toISOString(),
        },
      },
    }));
    const userPaused = Array.from({ length: 48 }, (_, idx) => makeSchedule({
      id: `sched-user-${idx}`,
      enabled: false,
      operatorHold: true,
      holdSource: 'operator',
    }));

    expect(getSchedulePauseReason(timeoutPaused[0]!)).toBe('PAUSED: timeout-paused');
    expect(getSchedulePauseBadgeMeta(timeoutPaused[0]!)).toMatchObject({
      category: 'timeout_paused',
      icon: 'clock',
      tone: 'degraded',
    });
    expect(getSchedulePauseBadgeMeta(userPaused[0]!)).toMatchObject({
      category: 'user_paused',
      icon: 'pin',
      status: 'neutral',
    });

    const breakdown = computePausedScheduleBreakdown([...userPaused, ...timeoutPaused]);
    expect(breakdown.userPaused).toBe(48);
    expect(breakdown.timeoutPaused).toBe(8);
    expect(breakdown.totalPaused).toBe(56);
    expect(breakdown.label).toBe('48 user-paused + 8 timeout-paused');
    expect(breakdown.summary).toBe('8 timeout-paused of 56 paused');
  });
});
