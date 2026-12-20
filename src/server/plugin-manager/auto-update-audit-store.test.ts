import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoUpdateAuditStore, AUTO_UPDATE_AUDIT_FILENAME } from './auto-update-audit-store.js';
import type { AutoUpdateDecision } from '../../shared/contracts/plugins.js';

function corruptCopies(dir: string, filename: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith(`${filename}.corrupt-`));
}

function dec(pluginId: string, n: number): AutoUpdateDecision {
  return { pluginId, evaluatedAt: `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`, policy: 'apply-when-idle', state: 'skipped', reason: 'no-update' };
}

describe('AutoUpdateAuditStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-au-audit-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  test('missing reads empty silently; malformed warns and reads empty without touching disk', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new AutoUpdateAuditStore(dir);
    const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
    expect(await store.readAll()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    writeFileSync(filePath, 'not json');
    expect(await store.readAll()).toEqual([]);
    expect(readFileSync(filePath, 'utf8')).toBe('not json');
    expect(corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(filePath);
  });

  test('readAll warns and returns empty on non-ENOENT error (EISDIR)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new AutoUpdateAuditStore(dir);
    const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
    mkdirSync(filePath);
    expect(await store.readAll()).toEqual([]);
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('append rethrows non-ENOENT read error without writing or quarantining', async () => {
    const store = new AutoUpdateAuditStore(dir);
    const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
    mkdirSync(filePath);
    await expect(store.append(dec('a@m', 0))).rejects.toMatchObject({ code: 'EISDIR' });
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME)).toEqual([]);
  });

  test.each([
    ['invalid JSON', 'not json'],
    ['missing decisions array', JSON.stringify({ version: 1 })],
    ['JSON null', 'null'],
    ['JSON array', '[]'],
  ])('append quarantines malformed audit file (%s) and warns before writing', async (_label, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new AutoUpdateAuditStore(dir);
    const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
    writeFileSync(filePath, body);

    await store.append(dec('a@m', 0));

    const copies = corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe(body);
    expect(await store.readAll()).toEqual([dec('a@m', 0)]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(copies[0]);
  });

  test.skipIf(process.getuid?.() === 0)(
    'append fails without overwriting corrupt audit file if quarantine fails',
    async () => {
      const store = new AutoUpdateAuditStore(dir);
      const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
      writeFileSync(filePath, 'not json');
      chmodSync(dir, 0o555);
      try {
        await expect(store.append(dec('a@m', 0))).rejects.toThrow();
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(readFileSync(filePath, 'utf8')).toBe('not json');
      expect(corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME)).toEqual([]);
    },
  );

  test('concurrent append() calls serialize and preserve every decision in order', async () => {
    const store = new AutoUpdateAuditStore(dir);
    const count = 10;
    await Promise.all(
      Array.from({ length: count }, (_, i) => store.append(dec(`p${i}@m`, i))),
    );
    const all = await store.readAll();
    expect(all.map((d) => d.pluginId)).toEqual(
      Array.from({ length: count }, (_, i) => `p${i}@m`),
    );
  });

  test('concurrent append() calls on a corrupt file quarantine once and keep every decision', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new AutoUpdateAuditStore(dir);
    writeFileSync(join(dir, AUTO_UPDATE_AUDIT_FILENAME), 'not json');

    await Promise.all([
      store.append(dec('a@m', 0)),
      store.append(dec('b@m', 1)),
      store.append(dec('c@m', 2)),
    ]);

    const copies = corruptCopies(dir, AUTO_UPDATE_AUDIT_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe('not json');
    expect((await store.readAll()).map((d) => d.pluginId)).toEqual(['a@m', 'b@m', 'c@m']);
  });

  test('append() chain recovers after a non-ENOENT read error', async () => {
    const store = new AutoUpdateAuditStore(dir);
    const filePath = join(dir, AUTO_UPDATE_AUDIT_FILENAME);
    mkdirSync(filePath);
    await expect(store.append(dec('a@m', 0))).rejects.toMatchObject({ code: 'EISDIR' });
    rmSync(filePath, { recursive: true });
    await store.append(dec('b@m', 1));
    expect((await store.readAll()).map((d) => d.pluginId)).toEqual(['b@m']);
  });

  test('append is bounded: the 3 NEWEST survive, oldest-first, in order', async () => {
    const store = new AutoUpdateAuditStore(dir, 3);
    for (let i = 0; i < 5; i++) await store.append(dec('a@m', i));
    const all = await store.readAll();
    expect(all.map((d) => d.evaluatedAt)).toEqual([
      '2026-01-01T00:00:02.000Z',
      '2026-01-01T00:00:03.000Z',
      '2026-01-01T00:00:04.000Z',
    ]);
  });

  test('recent returns newest-first', async () => {
    const store = new AutoUpdateAuditStore(dir);
    await store.append(dec('a@m', 0));
    await store.append(dec('b@m', 1));
    const recent = await store.recent(10);
    expect(recent[0].pluginId).toBe('b@m');
    expect(recent[1].pluginId).toBe('a@m');
  });

  test('lastFor returns the most recent decision for one plugin', async () => {
    const store = new AutoUpdateAuditStore(dir);
    await store.append(dec('a@m', 0));
    await store.append(dec('b@m', 1));
    await store.append({ ...dec('a@m', 2), state: 'applied' });
    const last = await store.lastFor('a@m');
    expect(last?.state).toBe('applied');
    expect(await store.lastFor('z@m')).toBeNull();
  });
});
