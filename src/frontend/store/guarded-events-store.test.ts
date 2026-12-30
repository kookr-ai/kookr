// @vitest-environment happy-dom

import { beforeEach, describe, expect, test } from 'vitest';
import { useGuardedEventsStore } from './guarded-events-store.js';

describe('useGuardedEventsStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
  });

  test('deduplicates idempotent records, transitions states, and filters by source/auditRef', () => {
    const first = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'batch-1',
      source: 'policy',
      state: 'committed',
      summary: 'Dispatched 3 tasks with Bypass ON',
    });
    expect(first.duplicate).toBe(false);

    const dup = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'batch-1',
      source: 'policy',
      state: 'failed',
      summary: 'Duplicate ignored',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.event.eventId).toBe(first.event.eventId);

    const held = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'pr-cancel-1',
      source: 'pr',
      state: 'held',
      summary: 'Closing PR #42',
    });
    useGuardedEventsStore.getState().updateEventState(held.event.eventId, 'cancelled');

    const prEvents = useGuardedEventsStore.getState().queryEvents({ source: 'pr' });
    expect(prEvents).toHaveLength(1);
    expect(prEvents[0]?.state).toBe('cancelled');

    const byAudit = useGuardedEventsStore.getState().queryEvents({ auditRef: first.event.auditRef });
    expect(byAudit).toHaveLength(1);
    expect(byAudit[0]?.idempotencyKey).toBe('batch-1');
  });
});
