import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createGuardedEventsStore, MAX_GUARDED_EVENTS } from './guarded-events-store.js';

const SECRET = ['sk', 'ant-api03-1234567890abcdef'].join('-'); // pragma: allowlist secret

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guarded-events-store-'));
  file = join(dir, 'guarded-events.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const open = (warn: (m: string) => void = () => {}) => createGuardedEventsStore({ filePath: file, warn });

describe('guarded-events-store', () => {
  test('appends idempotently, persists owner-only (0o600), filters, and enforces cap 200', async () => {
    const store = open();
    const first = await store.append({
      idempotencyKey: 'k-1',
      source: 'policy',
      actor: 'operator',
      state: 'committed',
      summary: `Updated policy with ${SECRET}`,
      details: { token: `Bearer ${SECRET}`, ok: true },
      eventId: '01950000-0000-7000-8000-000000000001',
      auditRef: 'audit-000001',
      createdAt: '2026-12-30T00:00:00.000Z',
    });
    expect(first.duplicate).toBe(false);
    expect(first.event.auditRef).toBe('audit-000001');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf-8')).not.toContain(SECRET);

    const dup = await store.append({
      idempotencyKey: 'k-1',
      source: 'pr',
      state: 'failed',
      summary: 'Duplicate ignored',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.event.eventId).toBe(first.event.eventId);

    // Reload from disk and verify filtering.
    const reloaded = open();
    expect(reloaded.list({ source: 'policy' })).toHaveLength(1);
    expect(reloaded.list({ source: 'pr' })).toHaveLength(0);
    expect(reloaded.list({ audit: '000001' })).toHaveLength(1);

    // Fill past cap (200) and verify newest-first retention.
    for (let i = 0; i < MAX_GUARDED_EVENTS + 10; i += 1) {
      await store.append({
        idempotencyKey: `cap-${i}`,
        source: 'breaker',
        summary: `Event ${i}`,
      });
    }
    expect(open().list()).toHaveLength(MAX_GUARDED_EVENTS);
  });

  test('validates state transitions and rejects leaving terminal states', async () => {
    const store = open();
    const held = await store.append({
      idempotencyKey: 'held-1',
      source: 'pr',
      state: 'held',
      summary: 'Closing PR #42',
    });
    const pending = await store.update(held.event.eventId, { state: 'pending' });
    expect(pending.ok).toBe(true);
    const committed = await store.update('held-1', { state: 'committed', summary: 'Closed PR #42' });
    expect(committed.ok).toBe(true);
    const invalid = await store.update(held.event.eventId, { state: 'cancelled' });
    expect(invalid).toEqual({ ok: false, reason: 'invalid_transition', currentState: 'committed' });
    const sameState = await store.update(held.event.eventId, { state: 'committed', reversibleUntil: '2026-12-30T01:00:00.000Z' });
    expect(sameState.ok).toBe(true);
    expect(await store.update('missing-id', { state: 'cancelled' })).toEqual({ ok: false, reason: 'not_found' });
  });

  test('quarantines corrupt JSON once on first save and refuses overwriting unreadable files', async () => {
    const damaged = '{not valid json';
    writeFileSync(file, damaged);
    const warnings: string[] = [];
    const store = open((m) => warnings.push(m));
    expect(store.list()).toEqual([]);
    expect(readdirSync(dir)).toEqual(['guarded-events.json']);

    await store.append({ idempotencyKey: 'after-corrupt', source: 'policy', summary: 'Fresh row' });
    const copies = readdirSync(dir).filter((name) => name.startsWith('guarded-events.json.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]!), 'utf-8')).toBe(damaged);
    expect(warnings.some((m) => m.includes(copies[0]!))).toBe(true);

    // Second write does not create another quarantine copy.
    await store.append({ idempotencyKey: 'second', source: 'policy', summary: 'Second row' });
    expect(readdirSync(dir).filter((name) => name.startsWith('guarded-events.json.corrupt-'))).toHaveLength(1);

    // Unreadable directory target refuses writes without touching disk.
    const badFile = join(dir, 'unreadable.json');
    mkdirSync(badFile);
    const badStore = createGuardedEventsStore({ filePath: badFile, warn: () => {} });
    await expect(badStore.append({ idempotencyKey: 'x', source: 'policy', summary: 'Fail' })).rejects.toThrow(/cannot be read/);
    expect(statSync(badFile).isDirectory()).toBe(true);
  });

  test('re-reads repaired file before saving and serializes concurrent writes', async () => {
    writeFileSync(file, '{broken');
    const store = open();
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        events: [{
          eventId: 'evt-repaired',
          idempotencyKey: 'repaired-key',
          source: 'lucy',
          actor: 'operator',
          state: 'committed',
          auditRef: 'audit-repair',
          summary: 'Repaired entry',
          createdAt: '2026-12-30T00:00:00.000Z',
        }],
      }),
    );
    await Promise.all([
      store.append({ idempotencyKey: 'c1', source: 'policy', summary: 'One' }),
      store.append({ idempotencyKey: 'c2', source: 'policy', summary: 'Two' }),
      store.append({ idempotencyKey: 'c3', source: 'policy', summary: 'Three' }),
    ]);
    const keys = open().list().map((e) => e.idempotencyKey).sort();
    expect(keys).toEqual(['c1', 'c2', 'c3', 'repaired-key']);
    expect(readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toHaveLength(0);
  });
});
