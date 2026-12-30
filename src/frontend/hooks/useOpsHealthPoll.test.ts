// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import React from 'react';
import {
  parseCapacityResidual,
  parseControlPlane,
  parseHealthCacheAgeMs,
  parseLaunchDependencies,
  parseLessonYield,
  parsePipelineStarvation,
  parseQuotaPoller,
  parseSchedules,
  parseTaskNamer,
  parseTimerHealth,
  useOpsHealthPoll,
} from './useOpsHealthPoll.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function PollHarness({ intervalMs = 0 }: { intervalMs?: number }) {
  useOpsHealthPoll(intervalMs);
  return null;
}

describe('useOpsHealthPoll', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  test('parses /api/health smoke + watchdog + capacity residual + pipeline starvation + launch deps + schedules into the store', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 'ok',
        prodSmokeTick: {
          schemaVersion: 'prod-smoke-tick.v1',
          status: 'alert',
          consecutiveFailures: 7,
          failingChecks: ['version-probe'],
          generatedAt: '2026-08-04T00:00:00.000Z',
          firstFailedAt: '2026-08-03T17:00:00.000Z',
        },
        resourceWatchdog: {
          enabled: false,
          lastDecision: 'disabled',
          pressureWhileDisabled: false,
          pressureWhileDisabledReason: null,
        },
        capacity: {
          maxActiveTasks: 10,
          active: 8,
          free: 2,
          byClass: { working: 1, finishedAwaitingAck: 7, hungSuspect: 0, launching: 0 },
          oldestFinishedAwaitingAckAgeMs: 9e6,
        },
        pipelineStarvation: {
          schemaVersion: 'pipeline-starvation.v1',
          repos: {
            'kookr-ai/kookr': {
              repo: 'kookr-ai/kookr',
              consecutiveBlockedEmpty: 3,
              effectiveScoutCooldownMs: 3_600_000,
              lastBlockedEmptyAt: '2026-08-04T00:00:00.000Z',
            },
          },
        },
        launchDependencies: {
          schemaVersion: 'launch-dependency-diagnostics.v1',
          totalDegradedTasks: 8,
          totalFindings: 9,
          dependencies: [
            {
              dependency: 'kb',
              degradedTaskCount: 8,
              findingCount: 8,
              affectedTaskIds: ['a', 'b'],
              categories: ['provider_api'],
              lastOccurredAt: '2026-08-04T00:00:00.000Z',
            },
          ],
          categories: [],
        },
        schedules: {
          timezone: 'Europe/Paris',
          schedulerHealthy: true,
          schedulesPausedByFailure: [
            { id: 's1', name: 'orchestrator', consecutiveFailures: 30 },
            { id: 's2', name: 'deploy-conv', consecutiveFailures: 55 },
          ],
        },
        lessonYield: {
          schemaVersion: 'lesson-yield.v2',
          windowDays: 1,
          yieldRate: 0.75,
          decided: 3,
          completedInWindow: 4,
          buckets: {
            wroteLesson: 2,
            explicitSkip: 1,
            searchOnly: 0,
            noKbActivity: 1,
          },
          byCompletionPath: { agent: { wroteLesson: 2 } },
        },
        timerHealth: {
          schemaVersion: 'timer-health.v1',
          registered: 8,
          overdue: 2,
          neverFired: 1,
          oldestNeverFiredName: 'maintenancePrune',
          oldestOverdueName: 'deployLagDetector',
        },
      }),
    });

    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    // Allow the async poll to settle.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith('/api/health', { cache: 'no-store' });
    expect(useKookrStore.getState().prodSmokeTick).toEqual({
      consecutiveFailures: 7,
      status: 'alert',
      failingChecks: ['version-probe'],
      generatedAt: '2026-08-04T00:00:00.000Z',
      firstFailedAt: '2026-08-03T17:00:00.000Z',
    });
    expect(useKookrStore.getState().resourceWatchdog).toEqual({
      enabled: false,
      lastDecision: 'disabled',
      pressureWhileDisabled: false,
      pressureWhileDisabledReason: null,
    });
    expect(useKookrStore.getState().capacityResidual).toEqual({
      finishedAwaitingAck: 7,
      oldestFinishedAwaitingAckAgeMs: 9e6,
    });
    expect(useKookrStore.getState().pipelineStarvation).toEqual({
      schemaVersion: 'pipeline-starvation.v1',
      repos: {
        'kookr-ai/kookr': {
          repo: 'kookr-ai/kookr',
          consecutiveBlockedEmpty: 3,
          effectiveScoutCooldownMs: 3_600_000,
          lastBlockedEmptyAt: '2026-08-04T00:00:00.000Z',
        },
      },
    });
    expect(useKookrStore.getState().launchDependencies).toEqual({
      totalDegradedTasks: 8,
      totalFindings: 9,
      dependencies: [
        { dependency: 'kb', degradedTaskCount: 8, categories: ['provider_api'] },
      ],
    });
    // Slim projection must not carry affectedTaskIds.
    expect(JSON.stringify(useKookrStore.getState().launchDependencies)).not.toContain('affectedTaskIds');
    expect(useKookrStore.getState().pausedSchedules).toEqual({
      schedulesPausedByFailure: [
        { id: 's1', name: 'orchestrator', consecutiveFailures: 30 },
        { id: 's2', name: 'deploy-conv', consecutiveFailures: 55 },
      ],
    });
    // Slim projection must not carry timezone / runner internals.
    expect(JSON.stringify(useKookrStore.getState().pausedSchedules)).not.toContain('timezone');
    expect(useKookrStore.getState().lessonYield).toEqual({
      windowDays: 1,
      yieldRate: 0.75,
      decided: 3,
      completedInWindow: 4,
      buckets: {
        wroteLesson: 2,
        explicitSkip: 1,
        searchOnly: 0,
        noKbActivity: 1,
      },
    });
    // Slim projection must not carry the heavy byCompletionPath tree.
    expect(JSON.stringify(useKookrStore.getState().lessonYield)).not.toContain('byCompletionPath');
    expect(useKookrStore.getState().timerHealth).toEqual({
      overdue: 2,
      oldestName: 'deployLagDetector',
    });
    expect(JSON.stringify(useKookrStore.getState().timerHealth)).not.toContain('schemaVersion');
  });

  async function pollOnce(health: Record<string, unknown>): Promise<void> {
    fetchMock.mockResolvedValue({ ok: true, json: async () => health });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  test('a silent task namer on /api/health reaches the store (issue #3616)', async () => {
    await pollOnce({
      status: 'ok',
      taskNamer: {
        enabled: true,
        silent: true,
        thresholdMs: 21_600_000,
        lastSuccessAt: '2026-11-15T00:00:00.000Z',
        failingSince: '2026-11-15T01:00:00.000Z',
        lastFailureAt: '2026-11-15T08:00:00.000Z',
        failedAttempts: 12,
      },
    });
    expect(useKookrStore.getState().taskNamer).toEqual({
      silent: true,
      thresholdMs: 21_600_000,
      lastSuccessAtMs: Date.parse('2026-11-15T00:00:00.000Z'),
      failingSinceMs: Date.parse('2026-11-15T01:00:00.000Z'),
      lastFailureAtMs: Date.parse('2026-11-15T08:00:00.000Z'),
      failedAttempts: 12,
    });
  });

  test('a disabled or absent task namer block clears the store (issue #3616)', async () => {
    const stale = {
      silent: true, thresholdMs: 1, failingSinceMs: 0, lastFailureAtMs: 1, lastSuccessAtMs: null, failedAttempts: 2,
    };
    useKookrStore.setState({ taskNamer: stale });
    await pollOnce({ status: 'ok', taskNamer: { enabled: false, silent: false, thresholdMs: 0, failedAttempts: 0 } });
    expect(useKookrStore.getState().taskNamer).toBeNull();

    useKookrStore.setState({ taskNamer: stale });
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await pollOnce({ status: 'ok' });
    expect(useKookrStore.getState().taskNamer).toBeNull();
  });

  test('soft-fails on network error without throwing', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));

    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useKookrStore.getState().prodSmokeTick).toBeNull();
    expect(useKookrStore.getState().resourceWatchdog).toBeNull();
    expect(useKookrStore.getState().capacityResidual).toBeNull();
    expect(useKookrStore.getState().pipelineStarvation).toBeNull();
    expect(useKookrStore.getState().launchDependencies).toBeNull();
    expect(useKookrStore.getState().pausedSchedules).toBeNull();
    expect(useKookrStore.getState().lessonYield).toBeNull();
    expect(useKookrStore.getState().timerHealth).toBeNull();
    expect(useKookrStore.getState().taskNamer).toBeNull();
  });
});

describe('parseLessonYield (issue #2395)', () => {
  test('returns null for missing or wrong schemaVersion', () => {
    expect(parseLessonYield(null)).toBeNull();
    expect(parseLessonYield(undefined)).toBeNull();
    expect(parseLessonYield('x')).toBeNull();
    expect(parseLessonYield({ decided: 1, completedInWindow: 1 })).toBeNull();
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v1', decided: 1, completedInWindow: 1 })).toBeNull();
  });

  test('returns null when decided or completedInWindow are non-numeric', () => {
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v2', completedInWindow: 4 })).toBeNull();
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v2', decided: 3 })).toBeNull();
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v2', decided: '3', completedInWindow: 4 })).toBeNull();
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v2', decided: -1, completedInWindow: 4 })).toBeNull();
    expect(parseLessonYield({ schemaVersion: 'lesson-yield.v2', decided: Number.NaN, completedInWindow: 4 })).toBeNull();
  });

  test('parses a full block, flooring buckets and dropping byCompletionPath', () => {
    expect(parseLessonYield({
      schemaVersion: 'lesson-yield.v2',
      windowDays: 7,
      yieldRate: 0.666,
      decided: 3.9,
      completedInWindow: 4.9,
      buckets: {
        wroteLesson: 1.7,
        explicitSkip: 1,
        searchOnly: -3,
        noKbActivity: 0,
      },
      byCompletionPath: { agent: { wroteLesson: 2 } },
    })).toEqual({
      windowDays: 7,
      yieldRate: 0.666,
      decided: 3,
      completedInWindow: 4,
      buckets: {
        wroteLesson: 1,
        explicitSkip: 1,
        searchOnly: 0,
        noKbActivity: 0,
      },
    });
  });

  test('defaults missing buckets to zero, windowDays to 1, and recomputes yieldRate when omitted', () => {
    expect(parseLessonYield({
      schemaVersion: 'lesson-yield.v2',
      decided: 3,
      completedInWindow: 4,
    })).toEqual({
      windowDays: 1,
      yieldRate: 0.75,
      decided: 3,
      completedInWindow: 4,
      buckets: { wroteLesson: 0, explicitSkip: 0, searchOnly: 0, noKbActivity: 0 },
    });
  });

  test('recomputes yieldRate as zero when the denominator is zero', () => {
    expect(parseLessonYield({
      schemaVersion: 'lesson-yield.v2',
      decided: 0,
      completedInWindow: 0,
      yieldRate: 'bad',
    })).toEqual({
      windowDays: 1,
      yieldRate: 0,
      decided: 0,
      completedInWindow: 0,
      buckets: { wroteLesson: 0, explicitSkip: 0, searchOnly: 0, noKbActivity: 0 },
    });
  });
});

describe('parsePipelineStarvation (issue #2259)', () => {
  test('returns null for missing or wrong schemaVersion', () => {
    expect(parsePipelineStarvation(null)).toBeNull();
    expect(parsePipelineStarvation(undefined)).toBeNull();
    expect(parsePipelineStarvation({ schemaVersion: 'other.v1', repos: {} })).toBeNull();
    expect(parsePipelineStarvation({ repos: {} })).toBeNull();
  });

  test('parses valid repos and drops rows without consecutiveBlockedEmpty', () => {
    expect(parsePipelineStarvation({
      schemaVersion: 'pipeline-starvation.v1',
      repos: {
        'a/repo': {
          repo: 'a/repo',
          consecutiveBlockedEmpty: 2.7,
          effectiveScoutCooldownMs: 1_800_000.9,
          lastSpawnSkipReason: 'scout_cooldown',
        },
        'bad/repo': { repo: 'bad/repo' },
        'idle/repo': {
          repo: 'idle/repo',
          consecutiveBlockedEmpty: 0,
          effectiveScoutCooldownMs: -10,
        },
      },
    })).toEqual({
      schemaVersion: 'pipeline-starvation.v1',
      repos: {
        'a/repo': {
          repo: 'a/repo',
          consecutiveBlockedEmpty: 2,
          effectiveScoutCooldownMs: 1_800_000,
          lastSpawnSkipReason: 'scout_cooldown',
        },
        'idle/repo': {
          repo: 'idle/repo',
          consecutiveBlockedEmpty: 0,
          effectiveScoutCooldownMs: 0,
        },
      },
    });
  });

  test('accepts empty repos map', () => {
    expect(parsePipelineStarvation({
      schemaVersion: 'pipeline-starvation.v1',
      repos: {},
    })).toEqual({ schemaVersion: 'pipeline-starvation.v1', repos: {} });
  });
});

describe('parseCapacityResidual (issue #2082)', () => {
  test('returns null for missing or malformed capacity blocks', () => {
    expect(parseCapacityResidual(null)).toBeNull();
    expect(parseCapacityResidual(undefined)).toBeNull();
    expect(parseCapacityResidual('x')).toBeNull();
    expect(parseCapacityResidual({})).toBeNull();
    expect(parseCapacityResidual({ byClass: null })).toBeNull();
    expect(parseCapacityResidual({ byClass: {} })).toBeNull();
    expect(parseCapacityResidual({ byClass: { finishedAwaitingAck: '7' } })).toBeNull();
    expect(parseCapacityResidual({ byClass: { finishedAwaitingAck: Number.NaN } })).toBeNull();
  });

  test('parses count and oldest age, clamping/nulling age safely', () => {
    expect(parseCapacityResidual({
      byClass: { finishedAwaitingAck: 7 },
      oldestFinishedAwaitingAckAgeMs: 9e6,
    })).toEqual({ finishedAwaitingAck: 7, oldestFinishedAwaitingAckAgeMs: 9e6 });

    expect(parseCapacityResidual({
      byClass: { finishedAwaitingAck: 3.9 },
      oldestFinishedAwaitingAckAgeMs: null,
    })).toEqual({ finishedAwaitingAck: 3, oldestFinishedAwaitingAckAgeMs: null });

    expect(parseCapacityResidual({
      byClass: { finishedAwaitingAck: 2 },
      oldestFinishedAwaitingAckAgeMs: 'old',
    })).toEqual({ finishedAwaitingAck: 2, oldestFinishedAwaitingAckAgeMs: null });

    expect(parseCapacityResidual({
      byClass: { finishedAwaitingAck: 1 },
      oldestFinishedAwaitingAckAgeMs: -50,
    })).toEqual({ finishedAwaitingAck: 1, oldestFinishedAwaitingAckAgeMs: 0 });
  });
});

describe('parseSchedules (issue #2432)', () => {
  test('returns null for missing or malformed schedules blocks', () => {
    expect(parseSchedules(null)).toBeNull();
    expect(parseSchedules(undefined)).toBeNull();
    expect(parseSchedules('x')).toBeNull();
    expect(parseSchedules({ schedulesPausedByFailure: 'not-an-array' })).toBeNull();
  });

  test('treats a missing or null array as none paused', () => {
    expect(parseSchedules({})).toEqual({ schedulesPausedByFailure: [] });
    expect(parseSchedules({ schedulesPausedByFailure: null })).toEqual({
      schedulesPausedByFailure: [],
    });
    expect(parseSchedules({ timezone: 'UTC', schedulerHealthy: true })).toEqual({
      schedulesPausedByFailure: [],
    });
  });

  test('parses rows, falls back name to id, and skips malformed entries', () => {
    expect(parseSchedules({
      timezone: 'Europe/Paris',
      schedulesPausedByFailure: [
        { id: 's1', name: 'orchestrator', consecutiveFailures: 30.9 },
        { id: 's2', consecutiveFailures: 'x' },
        { id: '', name: 'bad' },
        { name: 'no-id', consecutiveFailures: 1 },
        null,
        { id: 's3', name: 'sentinel', consecutiveFailures: -4 },
      ],
    })).toEqual({
      schedulesPausedByFailure: [
        { id: 's1', name: 'orchestrator', consecutiveFailures: 30 },
        { id: 's2', name: 's2', consecutiveFailures: 0 },
        { id: 's3', name: 'sentinel', consecutiveFailures: 0 },
      ],
    });
  });
});

describe('parseLaunchDependencies (issue #2364)', () => {
  test('returns null for missing or malformed blocks', () => {
    expect(parseLaunchDependencies(null)).toBeNull();
    expect(parseLaunchDependencies(undefined)).toBeNull();
    expect(parseLaunchDependencies('x')).toBeNull();
    expect(parseLaunchDependencies({})).toBeNull();
    expect(parseLaunchDependencies({ totalDegradedTasks: '8' })).toBeNull();
    expect(parseLaunchDependencies({ totalDegradedTasks: Number.NaN })).toBeNull();
    expect(parseLaunchDependencies({ totalDegradedTasks: -1 })).toBeNull();
  });

  test('parses zero degraded (empty) without dependency rows', () => {
    expect(parseLaunchDependencies({
      schemaVersion: 'launch-dependency-diagnostics.v1',
      totalDegradedTasks: 0,
      totalFindings: 0,
      dependencies: [],
      categories: [],
    })).toEqual({
      totalDegradedTasks: 0,
      totalFindings: 0,
      dependencies: [],
    });
  });

  test('parses degraded multi-dependency rows and skips malformed rows', () => {
    expect(parseLaunchDependencies({
      totalDegradedTasks: 3.9,
      totalFindings: 4.2,
      dependencies: [
        {
          dependency: 'kb',
          degradedTaskCount: 2.7,
          findingCount: 3,
          affectedTaskIds: ['t1', 't2'],
          categories: ['provider_api', 'unknown'],
        },
        {
          dependency: 'gh',
          degradedTaskCount: 1,
          categories: ['auth'],
        },
        { dependency: '', degradedTaskCount: 9 },
        { dependency: 'bad', degradedTaskCount: 'x' },
        null,
      ],
    })).toEqual({
      totalDegradedTasks: 3,
      totalFindings: 4,
      dependencies: [
        { dependency: 'kb', degradedTaskCount: 2, categories: ['provider_api', 'unknown'] },
        { dependency: 'gh', degradedTaskCount: 1, categories: ['auth'] },
      ],
    });
  });

  test('tolerates missing totalFindings and non-array dependencies', () => {
    expect(parseLaunchDependencies({
      totalDegradedTasks: 2,
      dependencies: 'not-array',
    })).toEqual({
      totalDegradedTasks: 2,
      dependencies: [],
    });
  });

  test('carries the confirmed/unknown split when the server exposes it (issue #3153)', () => {
    const parsed = parseLaunchDependencies({
      schemaVersion: 'launch-dependency-diagnostics.v1',
      totalDegradedTasks: 136,
      totalUnknownTasks: 136,
      totalFindings: 136,
      dependencies: [
        { dependency: 'kb', degradedTaskCount: 136, categories: ['unknown'] },
      ],
    });
    expect(parsed).toEqual({
      totalDegradedTasks: 136,
      totalUnknownTasks: 136,
      totalFindings: 136,
      dependencies: [{ dependency: 'kb', degradedTaskCount: 136, categories: ['unknown'] }],
    });
    // Back-compat hinges on key *absence*, not an undefined value: an omitted
    // confirmed split must leave the key out so an older server's payload stays
    // legacy-shaped. `toEqual` ignores undefined-valued keys, so pin it here.
    expect(parsed).not.toBeNull();
    expect('totalConfirmedDegradedTasks' in (parsed as object)).toBe(false);
  });

  test('parses both split fields and floors them', () => {
    expect(parseLaunchDependencies({
      totalDegradedTasks: 10,
      totalConfirmedDegradedTasks: 4.9,
      totalUnknownTasks: 6.2,
      dependencies: [],
    })).toEqual({
      totalDegradedTasks: 10,
      totalConfirmedDegradedTasks: 4,
      totalUnknownTasks: 6,
      dependencies: [],
    });
  });

  test('drops malformed split fields, leaving legacy back-compat behavior', () => {
    expect(parseLaunchDependencies({
      totalDegradedTasks: 8,
      totalConfirmedDegradedTasks: '4',
      totalUnknownTasks: -1,
      dependencies: [],
    })).toEqual({
      totalDegradedTasks: 8,
      dependencies: [],
    });
  });

  test('parses parked work and recovery reasons separately from degraded rows', () => {
    expect(parseLaunchDependencies({
      totalDegradedTasks: 0,
      dependencies: [],
      parkedTasks: {
        total: 2.8,
        byDependency: [
          { dependency: 'kb', taskCount: 2.4, reasons: ['provider down', 7] },
          { dependency: 'bad', taskCount: 'x', reasons: ['ignored'] },
        ],
      },
    })).toEqual({
      totalDegradedTasks: 0,
      dependencies: [],
      parkedTaskCount: 2,
      parkedByDependency: [{ dependency: 'kb', taskCount: 2, reasons: ['provider down'] }],
    });
  });
});

describe('parseTimerHealth (issue #2643)', () => {
  test('returns null for a missing or malformed block', () => {
    expect(parseTimerHealth(null)).toBeNull();
    expect(parseTimerHealth(undefined)).toBeNull();
    expect(parseTimerHealth('x')).toBeNull();
    expect(parseTimerHealth({})).toBeNull();
    expect(parseTimerHealth({ overdue: '2' })).toBeNull();
    expect(parseTimerHealth({ overdue: Number.NaN })).toBeNull();
    expect(parseTimerHealth({ overdue: -1 })).toBeNull();
  });

  test('parses the four-field summary, preferring oldestOverdueName', () => {
    expect(parseTimerHealth({
      registered: 8,
      overdue: 2.9,
      neverFired: 1,
      oldestNeverFiredName: 'maintenancePrune',
      oldestOverdueName: 'deployLagDetector',
    })).toEqual({ overdue: 2, oldestName: 'deployLagDetector' });
  });

  test('falls back to oldestNeverFiredName when no overdue name is present', () => {
    expect(parseTimerHealth({
      overdue: 1,
      neverFired: 1,
      oldestNeverFiredName: 'maintenancePrune',
    })).toEqual({ overdue: 1, oldestName: 'maintenancePrune' });
  });

  test('accepts the oldestName alias when that is the only name field', () => {
    expect(parseTimerHealth({
      overdue: 1,
      oldestName: 'save',
    })).toEqual({ overdue: 1, oldestName: 'save' });
  });

  test('computes overdue count and oldest name from loops[]', () => {
    expect(parseTimerHealth({
      schemaVersion: 'timer-health.v1',
      loops: [
        { name: 'save', overdue: false, lastFiredAt: '2026-08-18T10:00:00.000Z' },
        { name: 'maintenancePrune', overdue: true, lastFiredAt: '2026-08-18T08:00:00.000Z' },
        { name: 'deployLagDetector', overdue: true, lastFiredAt: '2026-08-18T09:00:00.000Z' },
        { name: 'bad', overdue: true },
      ],
    })).toEqual({ overdue: 3, oldestName: 'bad' });
  });

  test('keeps a zeroed summary so the pill can hide at overdue === 0', () => {
    expect(parseTimerHealth({ overdue: 0, oldestOverdueName: null })).toEqual({
      overdue: 0,
      oldestName: null,
    });
  });
});

describe('parseTaskNamer (issue #3616)', () => {
  const block = {
    enabled: true,
    silent: true,
    thresholdMs: 21_600_000,
    lastSuccessAt: '2026-11-15T00:00:00.000Z',
    failingSince: '2026-11-15T01:00:00.000Z',
    lastFailureAt: '2026-11-15T08:00:00.000Z',
    failedAttempts: 12,
  };

  test('projects the health block into epoch milliseconds', () => {
    expect(parseTaskNamer(block)).toEqual({
      silent: true,
      thresholdMs: 21_600_000,
      lastSuccessAtMs: Date.parse('2026-11-15T00:00:00.000Z'),
      failingSinceMs: Date.parse('2026-11-15T01:00:00.000Z'),
      lastFailureAtMs: Date.parse('2026-11-15T08:00:00.000Z'),
      failedAttempts: 12,
    });
  });

  test('a missing, malformed or disabled block shows nothing', () => {
    expect(parseTaskNamer(undefined)).toBeNull();
    expect(parseTaskNamer('silent')).toBeNull();
    expect(parseTaskNamer({ ...block, silent: 'yes' })).toBeNull();
    expect(parseTaskNamer({ ...block, enabled: false })).toBeNull();
  });

  test('null times stay null', () => {
    expect(parseTaskNamer({ ...block, silent: false, lastSuccessAt: null, failingSince: null, lastFailureAt: null, failedAttempts: 0 }))
      .toMatchObject({ silent: false, lastSuccessAtMs: null, failingSinceMs: null, lastFailureAtMs: null, failedAttempts: 0 });
  });
});

describe('controlPlane and /api/health freshness tracking', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  test('parseControlPlane and parseHealthCacheAgeMs normalize valid and invalid blocks', () => {
    expect(parseControlPlane({
      collectionStatus: 'degraded',
      source: 'last-good',
      lastGoodAt: '2026-12-30T10:00:00.000Z',
      lastGoodAgeMs: 12_345.6,
      timedOutComponents: ['pipelineStarvation', 42, ''],
      erroredComponents: ['retroVerify'],
    })).toEqual({
      collectionStatus: 'degraded',
      source: 'last-good',
      lastGoodAt: '2026-12-30T10:00:00.000Z',
      lastGoodAgeMs: 12_346,
      timedOutComponents: ['pipelineStarvation'],
      erroredComponents: ['retroVerify'],
    });
    expect(parseControlPlane({ collectionStatus: 'bogus', source: 'live' })).toBeNull();
    expect(parseHealthCacheAgeMs(250.4)).toBe(250);
    expect(parseHealthCacheAgeMs(-1)).toBeNull();
    expect(parseHealthCacheAgeMs('250')).toBeNull();
  });

  test('stores controlPlane, healthCacheAgeMs, healthReceivedAtMs, and clears/records healthError', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
    });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useKookrStore.getState().healthError).toBe('HTTP 503');
    expect(useKookrStore.getState().healthReceivedAtMs).toBeNull();

    // Now simulate a valid recovery poll.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'ok',
        healthCacheAgeMs: 42,
        controlPlane: {
          collectionStatus: 'ok',
          source: 'live',
          lastGoodAt: '2026-12-30T10:00:00.000Z',
          lastGoodAgeMs: 0,
          timedOutComponents: [],
          erroredComponents: [],
        },
      }),
    });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useKookrStore.getState().healthError).toBeNull();
    expect(useKookrStore.getState().healthCacheAgeMs).toBe(42);
    expect(typeof useKookrStore.getState().healthReceivedAtMs).toBe('number');
    expect(useKookrStore.getState().controlPlane?.collectionStatus).toBe('ok');
    expect(useKookrStore.getState().controlPlane?.source).toBe('live');

    // Network rejection records healthError without wiping last-known controlPlane.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useKookrStore.getState().healthError).toBe('ECONNREFUSED');
    expect(useKookrStore.getState().controlPlane?.source).toBe('live');
  });
});

describe('parseQuotaPoller and store wiring (R10-F9)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  test('parses valid QuotaPollerHealthSnapshot shapes and rejects absent/malformed blocks', () => {
    expect(parseQuotaPoller({
      state: 'backoff',
      lastError: 'Rate limited (429). Next retry in 240s',
      currentIntervalMs: 240_000.8,
      consecutiveFailures: 2.9,
    })).toEqual({
      state: 'backoff',
      lastError: 'Rate limited (429). Next retry in 240s',
      currentIntervalMs: 240_000,
      consecutiveFailures: 2,
    });
    expect(parseQuotaPoller({
      state: 'disabled',
      lastError: null,
      currentIntervalMs: 120_000,
      consecutiveFailures: 0,
    })).toEqual({
      state: 'disabled',
      lastError: null,
      currentIntervalMs: 120_000,
      consecutiveFailures: 0,
    });

    expect(parseQuotaPoller(undefined)).toBeNull();
    expect(parseQuotaPoller(null)).toBeNull();
    expect(parseQuotaPoller('backoff')).toBeNull();
    expect(parseQuotaPoller({ state: 'unknown', lastError: null, currentIntervalMs: 1000, consecutiveFailures: 0 })).toBeNull();
    expect(parseQuotaPoller({ state: 'backoff', lastError: 42, currentIntervalMs: 1000, consecutiveFailures: 1 })).toBeNull();
    expect(parseQuotaPoller({ state: 'backoff', currentIntervalMs: 1000, consecutiveFailures: 1 })).toBeNull();
    expect(parseQuotaPoller({ state: 'backoff', lastError: 'err', currentIntervalMs: -1, consecutiveFailures: 1 })).toBeNull();
    expect(parseQuotaPoller({ state: 'backoff', lastError: 'err', currentIntervalMs: 1000, consecutiveFailures: -1 })).toBeNull();
  });

  test('stores quotaPoller from /api/health and preserves it on failed polls', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'ok',
        quotaPoller: {
          state: 'auth_failed',
          lastError: 'OAuth token expired',
          currentIntervalMs: 120_000,
          consecutiveFailures: 1,
        },
      }),
    });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useKookrStore.getState().quotaPoller).toEqual({
      state: 'auth_failed',
      lastError: 'OAuth token expired',
      currentIntervalMs: 120_000,
      consecutiveFailures: 1,
    });

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502 });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useKookrStore.getState().healthError).toBe('HTTP 502');
    expect(useKookrStore.getState().quotaPoller?.state).toBe('auth_failed');

    // A malformed non-object 200 payload preserves the last-known quotaPoller.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => 'unexpected' });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useKookrStore.getState().quotaPoller?.state).toBe('auth_failed');

    // A valid 200 omitting quotaPoller clears it to null.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ok' }) });
    await act(async () => {
      root.render(React.createElement(PollHarness, { intervalMs: 0 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useKookrStore.getState().quotaPoller).toBeNull();
  });
});
