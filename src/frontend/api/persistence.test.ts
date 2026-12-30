// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../store/guarded-events-store.js';
import { hydrateDetectorQuarantine, loadQuarantineMap } from '../components/insights/detector-quarantine.js';
import { useRuntimeBreakerStore } from '../components/automation/runtime-circuit-breakers.js';
import { closeGitHubPr } from './persistence.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('wave3 frontend persistence hydration & API client', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useRuntimeBreakerStore.getState().clearForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test('useGuardedEventsStore hydrates from server without losing offline entries or duplicating keys', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline'));
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'offline-only',
      source: 'policy',
      summary: 'Offline entry',
      nowMs: 1_000,
    });
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'shared-key',
      source: 'pr',
      state: 'committed',
      summary: 'Local committed',
      nowMs: 2_000,
    });

    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({
      events: [
        {
          eventId: 'srv-shared',
          idempotencyKey: 'shared-key',
          source: 'pr',
          actor: 'operator',
          state: 'held',
          auditRef: 'audit-srv1',
          summary: 'Stale server held',
          createdAt: new Date(2_000).toISOString(),
        },
        {
          eventId: 'srv-new',
          idempotencyKey: 'server-only',
          source: 'breaker',
          actor: 'breaker',
          state: 'committed',
          auditRef: 'audit-srv2',
          summary: 'Server entry',
          createdAt: new Date(3_000).toISOString(),
        },
      ],
    }));

    await useGuardedEventsStore.getState().hydrateFromServer();
    const events = useGuardedEventsStore.getState().events;
    expect(events.map((e) => e.idempotencyKey)).toEqual(['server-only', 'shared-key', 'offline-only']);
    // Terminal local state is not regressed by stale held server snapshot.
    expect(events.find((e) => e.idempotencyKey === 'shared-key')?.state).toBe('committed');
  });

  test('hydrateDetectorQuarantine and useRuntimeBreakerStore merge server state cleanly', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/detector-quarantine') {
        return jsonResponse({
          entries: {
            api_error: {
              detectorType: 'api_error',
              fireRate: 0.6,
              fires: 60,
              checks: 100,
              shadowedAtIso: '2026-12-30T00:00:00.000Z',
              expiresAtIso: '2027-01-13T00:00:00.000Z',
              ttlDays: 14,
            },
          },
        });
      }
      if (url === '/api/runtime-breakers') {
        return jsonResponse({
          dryRun: false,
          incidents: [],
          pausedScheduleIds: {},
          dryRunPreviewedIds: {},
          capOverridesUsd: { 'sched-1': 10 },
        });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    await hydrateDetectorQuarantine();
    expect(loadQuarantineMap().api_error?.ttlDays).toBe(14);

    await useRuntimeBreakerStore.getState().hydrateFromServer();
    expect(useRuntimeBreakerStore.getState().dryRun).toBe(false);
    expect(useRuntimeBreakerStore.getState().capOverridesUsd['sched-1']).toBe(10);
  });

  test('closeGitHubPr sends typed JSON payload to /api/github/pr/close', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ ok: true, duplicate: false }));
    globalThis.fetch = fetchSpy as typeof fetch;

    const result = await closeGitHubPr({
      owner: 'kookr-ai',
      repo: 'kookr',
      number: 99,
      idempotencyKey: 'pr-close-99',
    });
    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/github/pr/close',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
});
