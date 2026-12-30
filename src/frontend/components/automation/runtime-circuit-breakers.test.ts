// @vitest-environment happy-dom

import { beforeEach, describe, expect, test } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  CPU_COOLDOWN_THRESHOLD_PERCENT,
  IDENTICAL_ERROR_LOOP_THRESHOLD,
  MAX_BREAKER_INCIDENTS,
  RUNTIME_BREAKER_STORAGE_KEY,
  SOFT_WARN_P90_MULTIPLIER,
  buildDryRunResumePreview,
  evaluateSpendLoopBreaker,
  scrubIncidentText,
  useRuntimeBreakerStore,
} from './runtime-circuit-breakers.js';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

describe('runtime-circuit-breakers', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useRuntimeBreakerStore.getState().clearForTests();
  });

  test('scrubs secret-like substrings from incident text', () => {
    const raw = 'Failed with sk-ant-api03-1234567890abcdef and Bearer eyJhbGciOiJIUzI1NiJ9.abc?token=mysecret99&api_key=xyz12345';
    const scrubbed = scrubIncidentText(raw);
    expect(scrubbed).not.toContain('sk-ant-api03-1234567890abcdef');
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(scrubbed).not.toContain('mysecret99');
    expect(scrubbed).not.toContain('xyz12345');
    expect(scrubbed).toContain('[REDACTED_KEY]');
    expect(scrubbed).toContain('Bearer [REDACTED]');
    expect(scrubbed).toContain('token=[REDACTED]');
    expect(scrubbed).toContain('api_key=[REDACTED]');
  });

  test('evaluates soft warning, hard cap, error loop, and CPU cooldown thresholds with dryRun default', () => {
    const softOnly = evaluateSpendLoopBreaker({
      id: 's-soft',
      name: 'Scout token=secretvalue',
      spendUsd: 10 * SOFT_WARN_P90_MULTIPLIER,
      p90Usd: 10,
      hardCapUsd: 25,
      identicalErrorCount: 0,
      cpuPercent: 40,
      nowMs: NOW,
    });
    expect(softOnly.dryRun).toBe(true);
    expect(softOnly.softWarning).toBe(true);
    expect(softOnly.tripped).toBe(false);
    expect(softOnly.enforcedPause).toBe(false);
    expect(softOnly.timeline.some((step) => step.detail.includes('secretvalue'))).toBe(false);
    expect(softOnly.timeline.some((step) => step.label.includes('Soft warning'))).toBe(true);

    const capDryRun = evaluateSpendLoopBreaker({
      id: 's-cap-dry',
      name: 'Nightly Scout',
      spendUsd: 15,
      p90Usd: 6,
      hardCapUsd: 15,
      identicalErrorCount: 0,
      cpuPercent: 25,
      nowMs: NOW,
      dryRun: true,
    });
    expect(capDryRun.tripped).toBe(true);
    expect(capDryRun.reason).toBe('hard_cap_usd');
    expect(capDryRun.wouldPause).toBe(true);
    expect(capDryRun.enforcedPause).toBe(false);

    const capLive = evaluateSpendLoopBreaker({
      id: 's-cap-live',
      name: 'Nightly Scout',
      spendUsd: 15.5,
      hardCapUsd: 15,
      identicalErrorCount: 0,
      cpuPercent: 25,
      nowMs: NOW,
      dryRun: false,
    });
    expect(capLive.enforcedPause).toBe(true);
    expect(capLive.timeline.some((step) => step.label.includes('AUTO-PAUSED'))).toBe(true);

    const loopTrip = evaluateSpendLoopBreaker({
      id: 's-loop',
      name: 'Rebase Bot',
      spendUsd: 2,
      identicalErrorCount: IDENTICAL_ERROR_LOOP_THRESHOLD,
      cpuPercent: 30,
      nowMs: NOW,
      dryRun: false,
    });
    expect(loopTrip.reason).toBe('error_loop');

    const cpuTrip = evaluateSpendLoopBreaker({
      id: 's-cpu',
      name: 'Heavy Runner',
      spendUsd: 1,
      identicalErrorCount: 0,
      cpuPercent: CPU_COOLDOWN_THRESHOLD_PERCENT,
      nowMs: NOW,
      dryRun: false,
    });
    expect(cpuTrip.reason).toBe('cpu_cooldown');
  });

  test('buildDryRunResumePreview evaluates cap bump, loop reset, and CPU cooldown', () => {
    const blocked = buildDryRunResumePreview({
      id: 'inc-1',
      targetId: 's-1',
      reason: 'hard_cap_usd',
      spendUsd: 15,
      hardCapUsd: 15,
      identicalErrorCount: 3,
      cpuPercent: 95,
    }, 0);
    expect(blocked.spendStaysWithinCap).toBe(false);
    expect(blocked.cpuReady).toBe(false);
    expect(blocked.readyToResume).toBe(false);

    const bumpedReady = buildDryRunResumePreview({
      id: 'inc-1',
      targetId: 's-1',
      reason: 'hard_cap_usd',
      spendUsd: 15,
      hardCapUsd: 15,
      identicalErrorCount: 3,
      cpuPercent: 55,
    }, 5);
    expect(bumpedReady.effectiveCapUsd).toBe(20);
    expect(bumpedReady.spendStaysWithinCap).toBe(true);
    expect(bumpedReady.errorLoopCleared).toBe(true);
    expect(bumpedReady.cpuReady).toBe(true);
    expect(bumpedReady.readyToResume).toBe(true);
  });

  test('persists store state, bounds incidents at 50, and audits every action', () => {
    expect(useRuntimeBreakerStore.getState().dryRun).toBe(true);

    const modeRes = useRuntimeBreakerStore.getState().setDryRun(false);
    expect(modeRes.auditRef).toBeTruthy();
    expect(useRuntimeBreakerStore.getState().dryRun).toBe(false);

    const rec = useRuntimeBreakerStore.getState().recordIncident({
      id: 'sched-cap',
      name: 'Cap Runner',
      spendUsd: 16,
      hardCapUsd: 15,
      identicalErrorCount: 0,
      cpuPercent: 40,
      nowMs: NOW,
    });
    expect(rec.duplicate).toBe(false);
    expect(useRuntimeBreakerStore.getState().pausedScheduleIds['sched-cap']?.auditRef).toBe(rec.auditRef);

    const previewRes = useRuntimeBreakerStore.getState().markDryRunPreviewed(rec.incident.id, { capBumpUsd: 5 });
    expect(previewRes.auditRef).toBeTruthy();
    expect(useRuntimeBreakerStore.getState().dryRunPreviewedIds[rec.incident.id]).toBe(true);

    const resumeRes = useRuntimeBreakerStore.getState().resumeTarget('sched-cap', 5, 'Cap Runner');
    expect(resumeRes.ok).toBe(true);
    expect(useRuntimeBreakerStore.getState().pausedScheduleIds['sched-cap']).toBeUndefined();

    const policyEvents = useGuardedEventsStore.getState().queryEvents({ source: 'policy' });
    const breakerEvents = useGuardedEventsStore.getState().queryEvents({ source: 'breaker' });
    expect(policyEvents).toHaveLength(0);
    expect(breakerEvents).toHaveLength(4);

    // Bounded ring of 50 incidents
    for (let i = 0; i < 60; i += 1) {
      useRuntimeBreakerStore.getState().recordIncident({
        id: `ring-${i}`,
        name: `Ring ${i}`,
        spendUsd: 1,
        identicalErrorCount: 0,
        nowMs: NOW + i * 1000,
      });
    }
    expect(useRuntimeBreakerStore.getState().incidents).toHaveLength(MAX_BREAKER_INCIDENTS);

    const raw = window.localStorage.getItem(RUNTIME_BREAKER_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!).incidents).toHaveLength(MAX_BREAKER_INCIDENTS);
  });

  test('resumeTarget rolls back pausedScheduleIds and capOverridesUsd on 409 server refusal', async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: 'preview_required',
        message: 'Dry-run preview required',
      }), { status: 409, headers: { 'Content-Type': 'application/json' } });

      useRuntimeBreakerStore.getState().setDryRun(false);
      useRuntimeBreakerStore.getState().recordIncident({
        id: 'sched-rb',
        name: 'Rollback Target',
        spendUsd: 20,
        hardCapUsd: 10,
        identicalErrorCount: 0,
        cpuPercent: 20,
        nowMs: NOW,
      });

      let serverErr: string | null = null;
      useRuntimeBreakerStore.getState().resumeTarget('sched-rb', 5, 'Rollback Target', {
        onServerError: (msg) => { serverErr = msg; },
      });

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(serverErr).toBe('Dry-run preview required');
      expect(useRuntimeBreakerStore.getState().pausedScheduleIds['sched-rb']).toBeTruthy();
      expect(useRuntimeBreakerStore.getState().capOverridesUsd['sched-rb']).toBeUndefined();
      const persisted = JSON.parse(window.localStorage.getItem(RUNTIME_BREAKER_STORAGE_KEY)!) as {
        pausedScheduleIds: Record<string, unknown>;
        capOverridesUsd: Record<string, number>;
      };
      expect(persisted.pausedScheduleIds['sched-rb']).toBeTruthy();
      expect(persisted.capOverridesUsd['sched-rb']).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
