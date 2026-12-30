import { describe, expect, test } from 'vitest';
import { createKookrStore } from '../useStore.js';

describe('system-status-slice health parity fields', () => {
  test('initializes controlPlane, healthCacheAgeMs, healthReceivedAtMs, and healthError to null and updates partially', () => {
    const store = createKookrStore();
    expect(store.getState().controlPlane).toBeNull();
    expect(store.getState().healthCacheAgeMs).toBeNull();
    expect(store.getState().healthReceivedAtMs).toBeNull();
    expect(store.getState().healthError).toBeNull();

    store.getState().handleOpsHealth({
      controlPlane: {
        collectionStatus: 'ok',
        source: 'live',
        lastGoodAt: '2026-12-30T10:00:00.000Z',
        lastGoodAgeMs: 0,
        timedOutComponents: [],
        erroredComponents: [],
      },
      healthCacheAgeMs: 18,
      healthReceivedAtMs: 1_700_000_000_000,
      healthError: null,
    });

    expect(store.getState().controlPlane?.source).toBe('live');
    expect(store.getState().healthCacheAgeMs).toBe(18);
    expect(store.getState().healthReceivedAtMs).toBe(1_700_000_000_000);
    expect(store.getState().healthError).toBeNull();

    // Partial error update must preserve last-known controlPlane and timestamps.
    store.getState().handleOpsHealth({ healthError: 'HTTP 502' });
    expect(store.getState().healthError).toBe('HTTP 502');
    expect(store.getState().controlPlane?.source).toBe('live');
    expect(store.getState().healthCacheAgeMs).toBe(18);
    expect(store.getState().healthReceivedAtMs).toBe(1_700_000_000_000);
  });

  test('initializes quotaPoller to null and preserves it on partial error updates', () => {
    const store = createKookrStore();
    expect(store.getState().quotaPoller).toBeNull();

    store.getState().handleOpsHealth({
      quotaPoller: {
        state: 'backoff',
        lastError: 'Rate limited (429)',
        currentIntervalMs: 240_000,
        consecutiveFailures: 2,
      },
    });
    expect(store.getState().quotaPoller).toEqual({
      state: 'backoff',
      lastError: 'Rate limited (429)',
      currentIntervalMs: 240_000,
      consecutiveFailures: 2,
    });

    store.getState().handleOpsHealth({ healthError: 'HTTP 502' });
    expect(store.getState().quotaPoller?.state).toBe('backoff');
  });
});
