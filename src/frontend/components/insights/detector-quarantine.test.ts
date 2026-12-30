// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  DETECTOR_QUARANTINE_MIN_CHECKS,
  DETECTOR_QUARANTINE_STORAGE_KEY,
  DETECTOR_QUARANTINE_THRESHOLD,
  evaluateDetectorQuarantine,
  formatTtlRemaining,
  restoreQuarantinedDetector,
  setQuarantineTtl,
  type DetectionStats,
} from './detector-quarantine.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('detector-quarantine', () => {
  beforeEach(() => {
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
  });

  afterEach(() => {
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
  });

  test('auto-shadows detectors exceeding 20% fire rate over >= 20 checks', () => {
    const nowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const stats: DetectionStats = {
      checks: { api_error: 100, needs_input: 100, stale_agent: 10 },
      fires: { api_error: 75, needs_input: 1, stale_agent: 9 },
      falsePositives: {},
    };

    const result = evaluateDetectorQuarantine(stats, nowMs);
    expect(DETECTOR_QUARANTINE_THRESHOLD).toBe(0.2);
    expect(DETECTOR_QUARANTINE_MIN_CHECKS).toBe(20);
    // Auto-shadowed detector is muted from the TopBar health pill until TTL expiry or Restore.
    expect(result.detectorFireRateHigh).toBe(false);
    expect(result.activeQuarantines.map((e) => e.detectorType)).toEqual(['api_error']);
    expect(result.activeQuarantines[0]?.ttlDays).toBe(7);
    expect(result.healthyDetectors.map((r) => r.detectorType)).toContain('needs_input');
    // stale_agent has only 10 checks (< 20), so it must NOT be quarantined yet.
    expect(result.healthyDetectors.map((r) => r.detectorType)).toContain('stale_agent');
    expect(localStorage.getItem(DETECTOR_QUARANTINE_STORAGE_KEY)).toBeTruthy();
  });

  test('expires and re-evaluates entries once TTL passes', () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const noisyStats: DetectionStats = {
      checks: { api_error: 100 },
      fires: { api_error: 50 },
      falsePositives: {},
    };

    evaluateDetectorQuarantine(noisyStats, t0);

    // After 8 days, detector cooled down to 5% -> must clear quarantine cleanly.
    const cooledStats: DetectionStats = {
      checks: { api_error: 100 },
      fires: { api_error: 5 },
      falsePositives: {},
    };
    const afterCooldown = evaluateDetectorQuarantine(cooledStats, t0 + 8 * DAY_MS);
    expect(afterCooldown.activeQuarantines).toEqual([]);
    expect(afterCooldown.detectorFireRateHigh).toBe(false);
    expect(afterCooldown.healthyDetectors[0]?.detectorType).toBe('api_error');
  });

  test('restore keeps detector unshadowed until TTL expiry and logs idempotent GuardedEvent', () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const noisyStats: DetectionStats = {
      checks: { api_error: 100 },
      fires: { api_error: 50 },
      falsePositives: {},
    };
    evaluateDetectorQuarantine(noisyStats, t0);

    const restored = restoreQuarantinedDetector('api_error', t0 + 1000);
    expect(restored?.restoredAtIso).toBeTruthy();

    // Calling restore twice for the same episode is idempotent in Audit Log.
    restoreQuarantinedDetector('api_error', t0 + 2000);
    const events = useGuardedEventsStore.getState().events;
    expect(events).toHaveLength(1);
    expect(events[0]?.source).toBe('policy');
    expect(events[0]?.actor).toBe('operator');

    // Still within cooldown -> stays unshadowed, flagged in unshadowedHighFireDetectors,
    // and re-raises detectorFireRateHigh so the health pill reflects the restored detector.
    const duringCooldown = evaluateDetectorQuarantine(noisyStats, t0 + 2 * DAY_MS);
    expect(duringCooldown.activeQuarantines).toEqual([]);
    expect(duringCooldown.unshadowedHighFireDetectors.map((r) => r.detectorType)).toEqual(['api_error']);
    expect(duringCooldown.detectorFireRateHigh).toBe(true);

    // Past 7d TTL -> re-evaluated and shadowed again if still > 20%.
    const afterExpiry = evaluateDetectorQuarantine(noisyStats, t0 + 8 * DAY_MS);
    expect(afterExpiry.activeQuarantines.map((e) => e.detectorType)).toEqual(['api_error']);
  });

  test('setQuarantineTtl switches between 7d and 14d and logs GuardedEvent', () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    evaluateDetectorQuarantine({ checks: { api_error: 50 }, fires: { api_error: 25 }, falsePositives: {} }, t0);

    const updated = setQuarantineTtl('api_error', 14, t0 + 1000);
    expect(updated?.ttlDays).toBe(14);
    expect(formatTtlRemaining(updated!.expiresAtIso, t0 + 1000)).toBe('13d 23h');

    const events = useGuardedEventsStore.getState().events;
    expect(events).toHaveLength(1);
    expect(events[0]?.summary).toContain('14d');
  });
});
