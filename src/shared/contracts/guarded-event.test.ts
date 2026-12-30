import { describe, expect, test } from 'vitest';
import {
  appendGuardedEventIdempotent,
  createGuardedEvent,
  generateUuidV7,
} from './guarded-event.js';

describe('guarded-event contract', () => {
  test('generates valid RFC 9562 UUIDv7 values with monotonic timestamp prefix', () => {
    const first = generateUuidV7(1_700_000_000_000);
    const second = generateUuidV7(1_700_000_000_500);
    const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(first).toMatch(uuidV7Re);
    expect(second).toMatch(uuidV7Re);
    expect(first < second).toBe(true);
  });

  test('appends idempotently and returns stored event on duplicate idempotencyKey', () => {
    const first = appendGuardedEventIdempotent([], {
      idempotencyKey: 'pr-1510-merge-1',
      source: 'pr',
      state: 'held',
      summary: 'Held PR #1510 merge for 5s',
      nowMs: 1_700_000_000_000,
    });
    expect(first.duplicate).toBe(false);
    expect(first.events).toHaveLength(1);
    expect(first.event.auditRef).toMatch(/^audit-[0-9a-f]{6}$/);

    const second = appendGuardedEventIdempotent(first.events, {
      idempotencyKey: 'pr-1510-merge-1',
      source: 'pr',
      state: 'committed',
      summary: 'Should not overwrite or duplicate',
      nowMs: 1_700_000_005_000,
    });
    expect(second.duplicate).toBe(true);
    expect(second.events).toHaveLength(1);
    expect(second.event.eventId).toBe(first.event.eventId);
    expect(second.event.state).toBe('held');
  });

  test('createGuardedEvent defaults actor to operator and state to committed', () => {
    const ev = createGuardedEvent({
      idempotencyKey: 'policy-save-1',
      source: 'policy',
      summary: 'Saved settings',
    });
    expect(ev.actor).toBe('operator');
    expect(ev.state).toBe('committed');
    expect(ev.createdAt).toBeTruthy();
  });
});
