import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createDetectorQuarantineStore } from './detector-quarantine-store.js';
import { createGuardedEventsStore } from './guarded-events-store.js';

let dir: string;
let file: string;
let auditFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'detector-quarantine-store-'));
  file = join(dir, 'detector-quarantine.json');
  auditFile = join(dir, 'guarded-events.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('detector-quarantine-store', () => {
  test('persists TTL overrides and manual restores owner-only and records policy GuardedEvents', async () => {
    const t0 = Date.parse('2026-12-30T00:00:00.000Z');
    const guardedEvents = createGuardedEventsStore({ filePath: auditFile, now: () => t0, warn: () => {} });
    const store = createDetectorQuarantineStore({ filePath: file, guardedEvents, now: () => t0, warn: () => {} });

    // Missing entry without seed returns not_found.
    expect(await store.setTtl('api_error', 14)).toEqual({ ok: false, reason: 'not_found' });
    expect(await store.restore('__proto__')).toEqual({ ok: false, reason: 'invalid_detector' });

    const seed = { fireRate: 0.75, fires: 150, checks: 200, shadowedAtIso: '2026-12-30T00:00:00.000Z' };
    const updated = await store.setTtl('api_error', 14, seed);
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error('expected ok');
    expect(updated.entry.ttlDays).toBe(14);
    expect(updated.event?.source).toBe('policy');
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const restored = await store.restore('api_error');
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error('expected ok');
    expect(restored.entry.restoredAtIso).toBe('2026-12-30T00:00:00.000Z');

    // Reload and verify idempotency on repeat restore.
    const reloaded = createDetectorQuarantineStore({ filePath: file, guardedEvents, now: () => t0 + 1000, warn: () => {} });
    expect(reloaded.get('api_error')?.ttlDays).toBe(14);
    const repeat = await reloaded.restore('api_error');
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.duplicate).toBe(true);
    expect(guardedEvents.list({ source: 'policy' })).toHaveLength(2);
  });

  test('quarantines corrupt file once and refuses writes when unreadable', async () => {
    writeFileSync(file, '{bad');
    const store = createDetectorQuarantineStore({ filePath: file, warn: () => {} });
    expect(store.list()).toEqual({});
    expect(readdirSync(dir)).toEqual(['detector-quarantine.json']);

    await store.setTtl('api_error', 7, { fireRate: 0.5, fires: 10, checks: 20 });
    const copies = readdirSync(dir).filter((name) => name.startsWith('detector-quarantine.json.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]!), 'utf-8')).toBe('{bad');

    const badFile = join(dir, 'unreadable.json');
    mkdirSync(badFile);
    const badStore = createDetectorQuarantineStore({ filePath: badFile, warn: () => {} });
    await expect(badStore.setTtl('api_error', 7, { fireRate: 0.5, fires: 10, checks: 20 })).rejects.toThrow(/cannot be read/);
  });

  test('rejects inherited Object.prototype keys and mismatched detectorType entries', async () => {
    const guardedEvents = createGuardedEventsStore({ filePath: auditFile, warn: () => {} });
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: {
          mismatch: {
            detectorType: 'api_error',
            fireRate: 0.5,
            fires: 10,
            checks: 20,
            shadowedAtIso: '2026-12-30T00:00:00.000Z',
            expiresAtIso: '2027-01-06T00:00:00.000Z',
            ttlDays: 7,
          },
        },
      }),
    );
    const store = createDetectorQuarantineStore({ filePath: file, guardedEvents, warn: () => {} });
    expect(store.list()).toEqual({});

    for (const key of ['toString', 'hasOwnProperty', 'constructor', 'valueOf']) {
      expect(store.get(key)).toBeUndefined();
      expect(await store.setTtl(key, 14, { fireRate: 0.5, fires: 10, checks: 20 })).toEqual({ ok: false, reason: 'invalid_detector' });
      expect(await store.restore(key)).toEqual({ ok: false, reason: 'invalid_detector' });
    }
    expect(guardedEvents.list()).toEqual([]);
  });
});
