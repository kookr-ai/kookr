// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  DETECTOR_QUARANTINE_MIN_CHECKS,
  DETECTOR_QUARANTINE_STORAGE_KEY,
  DETECTOR_QUARANTINE_THRESHOLD,
  evaluateDetectorQuarantine,
  formatTtlRemaining,
  getLiveForwardBaselineIso,
  hydrateDetectorQuarantine,
  isAuthOrOutageDetector,
  restoreQuarantinedDetector,
  setQuarantineTtl,
  shouldNotifyInboxLiveForward,
  useAnomalyTelemetry,
  type AnomalyTelemetryResult,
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

  test('excludes auth and outage detectors (oauth_org_not_allowed, HTTP 401/403) from auto-shadowing', () => {
    const t0 = Date.parse('2026-12-30T00:00:00.000Z');
    expect(isAuthOrOutageDetector('oauth_org_not_allowed')).toBe(true);
    expect(isAuthOrOutageDetector('api_error_401')).toBe(true);
    expect(isAuthOrOutageDetector('http_403')).toBe(true);
    expect(isAuthOrOutageDetector('backend_unreachable')).toBe(true);
    expect(isAuthOrOutageDetector('auth_failed')).toBe(true);
    expect(isAuthOrOutageDetector('api_error')).toBe(false);

    // Seed a stale shadowed entry for oauth_org_not_allowed to verify it gets dropped.
    localStorage.setItem(DETECTOR_QUARANTINE_STORAGE_KEY, JSON.stringify({
      oauth_org_not_allowed: {
        detectorType: 'oauth_org_not_allowed',
        fireRate: 0.9,
        fires: 90,
        checks: 100,
        shadowedAtIso: new Date(t0 - 1000).toISOString(),
        expiresAtIso: new Date(t0 + DAY_MS).toISOString(),
        ttlDays: 7,
      },
    }));

    const result = evaluateDetectorQuarantine({
      checks: {
        oauth_org_not_allowed: 100,
        api_error_401: 40,
        http_403: 30,
        api_error: 100,
      },
      fires: {
        oauth_org_not_allowed: 90,
        api_error_401: 25,
        http_403: 20,
        api_error: 75,
      },
      falsePositives: {},
    }, t0);

    expect(result.activeQuarantines.map((e) => e.detectorType)).toEqual(['api_error']);
    expect(result.unshadowedHighFireDetectors.map((r) => r.detectorType)).toEqual([
      'oauth_org_not_allowed',
      'http_403',
      'api_error_401',
    ]);
    expect(result.unshadowedHighFireDetectors.every((r) => r.excludedFromShadow === true)).toBe(true);
    expect(result.detectorFireRateHigh).toBe(true);
  });

  test('restore records live-forward baseline timestamp to prevent Inbox backfill storm', () => {
    const t0 = Date.parse('2026-12-30T00:00:00.000Z');
    const restoreMs = t0 + 5_000;
    evaluateDetectorQuarantine({ checks: { api_error: 100 }, fires: { api_error: 50 }, falsePositives: {} }, t0);

    const restored = restoreQuarantinedDetector('api_error', restoreMs);
    const expectedIso = new Date(restoreMs).toISOString();
    expect(restored?.liveForwardBaselineIso).toBe(expectedIso);
    expect(getLiveForwardBaselineIso('api_error')).toBe(expectedIso);
    // Previously open findings (<= baseline) do not trigger backfill notifications.
    expect(shouldNotifyInboxLiveForward('api_error', restoreMs - 1)).toBe(false);
    expect(shouldNotifyInboxLiveForward('api_error', restoreMs)).toBe(false);
    // New findings after baseline do notify.
    expect(shouldNotifyInboxLiveForward('api_error', restoreMs + 1)).toBe(true);
  });

  test('hydrateDetectorQuarantine re-evaluates locally without re-fetching /api/anomaly-stats', async () => {
    const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prevActEnv = actEnv.IS_REACT_ACT_ENVIRONMENT;
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let latest: AnomalyTelemetryResult | null = null;
    const statsPayload: DetectionStats = {
      checks: { api_error: 100 },
      fires: { api_error: 50 },
      falsePositives: {},
    };
    const now = Date.now();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/anomaly-stats') {
        return new Response(JSON.stringify(statsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/detector-quarantine') {
        return new Response(JSON.stringify({
          entries: {
            api_error: {
              detectorType: 'api_error',
              fireRate: 0.5,
              fires: 50,
              checks: 100,
              shadowedAtIso: new Date(now - 60_000).toISOString(),
              expiresAtIso: new Date(now + 7 * DAY_MS).toISOString(),
              ttlDays: 7,
              restoredAtIso: new Date(now - 30_000).toISOString(),
            },
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    function Harness() {
      latest = useAnomalyTelemetry(60_000, true);
      return null;
    }

    try {
      await act(async () => {
        root.render(React.createElement(Harness));
        await Promise.resolve();
        await Promise.resolve();
      });

      const statsCallsBefore = () =>
        fetchMock.mock.calls.filter(([url]) => String(url) === '/api/anomaly-stats').length;
      expect(statsCallsBefore()).toBe(1);
      expect(latest!.detectorFireRateHigh).toBe(false);

      await act(async () => {
        await hydrateDetectorQuarantine();
        await Promise.resolve();
      });

      // Local quarantine update re-evaluates the cached stats (raising the
      // restored noisy detector) without aborting or repeating /api/anomaly-stats.
      expect(statsCallsBefore()).toBe(1);
      expect(latest!.detectorFireRateHigh).toBe(true);

      // Explicit refresh still fetches /api/anomaly-stats again.
      await act(async () => {
        latest!.refresh();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(statsCallsBefore()).toBe(2);
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      actEnv.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});
