import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoUpdateStore, AUTO_UPDATE_STORE_FILENAME } from './auto-update-store.js';

function corruptCopies(dir: string, filename: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith(`${filename}.corrupt-`));
}

describe('AutoUpdateStore', () => {
  let dir: string;
  let store: AutoUpdateStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-au-store-'));
    store = new AutoUpdateStore(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  test('missing file reads empty; absent policy ⇒ off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const data = await store.read();
    expect(data.policies).toEqual({});
    expect(await store.getPolicy('a@m')).toBe('off');
    expect(warn).not.toHaveBeenCalled();
  });

  test('malformed file warns and reads empty without touching disk', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    writeFileSync(filePath, '{ not json');
    expect((await store.read()).policies).toEqual({});
    expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
    expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(filePath);
  });

  test('read() warns and returns empty on non-ENOENT error (EISDIR)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    mkdirSync(filePath);
    expect((await store.read()).policies).toEqual({});
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('update() rethrows non-ENOENT read error without mutating, quarantining, or writing', async () => {
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    mkdirSync(filePath);
    const mutate = vi.fn();
    await expect(store.update(mutate)).rejects.toMatchObject({ code: 'EISDIR' });
    expect(mutate).not.toHaveBeenCalled();
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toEqual([]);
  });

  test.each([
    ['invalid JSON', '{ not json'],
    ['JSON null', 'null'],
    ['JSON array', '[]'],
  ])('update() quarantines %s and warns before writing', async (_label, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    writeFileSync(filePath, body);

    await store.update((d) => {
      d.policies['a@m'] = 'apply-when-idle';
    });

    const copies = corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe(body);
    expect((await store.read()).policies).toEqual({ 'a@m': 'apply-when-idle' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(copies[0]);
  });

  test('update() leaves corrupt file intact when mutate throws, and chain recovers', async () => {
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    writeFileSync(filePath, '{ not json');

    await expect(
      store.update(() => {
        throw new Error('mutate failed');
      }),
    ).rejects.toThrow('mutate failed');

    expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
    expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toEqual([]);

    await store.setPolicy('a@m', 'apply-when-idle');
    expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toHaveLength(1);
    expect(await store.getPolicy('a@m')).toBe('apply-when-idle');
  });

  test.skipIf(process.getuid?.() === 0)(
    'update() fails without overwriting corrupt file if quarantine fails',
    async () => {
      const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
      writeFileSync(filePath, '{ not json');
      chmodSync(dir, 0o555);
      try {
        await expect(store.setPolicy('a@m', 'apply-when-idle')).rejects.toThrow();
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
      expect(corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME)).toEqual([]);
    },
  );

  test('concurrent update() calls serialize so earlier mutations are visible and none are lost', async () => {
    let sawFirst = false;
    await Promise.all([
      store.update((d) => {
        d.policies['first@m'] = 'apply-when-idle';
      }),
      store.update((d) => {
        sawFirst = d.policies['first@m'] === 'apply-when-idle';
        d.policies['second@m'] = 'apply-when-idle';
      }),
      store.update((d) => {
        d.observed['third@m'] = '1.2.3';
      }),
    ]);

    expect(sawFirst).toBe(true);
    const data = await store.read();
    expect(data.policies).toEqual({
      'first@m': 'apply-when-idle',
      'second@m': 'apply-when-idle',
    });
    expect(data.observed).toEqual({ 'third@m': '1.2.3' });
  });

  test('concurrent update() calls on a corrupt file quarantine once and keep every mutation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(join(dir, AUTO_UPDATE_STORE_FILENAME), '{ corrupt');

    await Promise.all([
      store.setPolicy('a@m', 'apply-when-idle'),
      store.setPolicy('b@m', 'apply-when-idle'),
      store.setPolicy('c@m', 'apply-when-idle'),
    ]);

    const copies = corruptCopies(dir, AUTO_UPDATE_STORE_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe('{ corrupt');
    expect((await store.read()).policies).toEqual({
      'a@m': 'apply-when-idle',
      'b@m': 'apply-when-idle',
      'c@m': 'apply-when-idle',
    });
  });

  test('update() chain recovers after a non-ENOENT read error', async () => {
    const filePath = join(dir, AUTO_UPDATE_STORE_FILENAME);
    mkdirSync(filePath);
    await expect(store.setPolicy('a@m', 'apply-when-idle')).rejects.toMatchObject({ code: 'EISDIR' });
    rmSync(filePath, { recursive: true });
    await store.setPolicy('b@m', 'apply-when-idle');
    expect(await store.getPolicy('b@m')).toBe('apply-when-idle');
  });

  test('setPolicy persists; off removes the entry', async () => {
    await store.setPolicy('a@m', 'apply-when-idle');
    expect(await store.getPolicy('a@m')).toBe('apply-when-idle');
    await store.setPolicy('a@m', 'off');
    expect((await store.read()).policies).toEqual({});
  });

  test('coerces invalid policy / banner / snapshot entries away', async () => {
    writeFileSync(
      join(dir, AUTO_UPDATE_STORE_FILENAME),
      JSON.stringify({
        version: 1,
        policies: { 'a@m': 'apply-when-idle', 'b@m': 'bogus' },
        observed: { 'a@m': '1.0.0', 'c@m': 42 },
        banners: { 'a@m': { pluginId: 'a@m', kind: 'verify-failed', message: 'x', raisedAt: 't' }, bad: { kind: 'nope' } },
        snapshots: { 'a@m': { pluginId: 'a@m', installPath: '/p', snapshotPath: '/s', fromVersion: '1.0.0', takenAt: 't', retainUntil: 'u' }, bad: {} },
      }),
    );
    const data = await store.read();
    expect(data.policies).toEqual({ 'a@m': 'apply-when-idle' });
    expect(data.observed).toEqual({ 'a@m': '1.0.0' });
    expect(Object.keys(data.banners)).toEqual(['a@m']);
    expect(Object.keys(data.snapshots)).toEqual(['a@m']);
  });

  test('autoUpdateOwnership keeps valid higher-scope pins across a round trip; drops invalid entries', async () => {
    await store.update((d) => {
      d.autoUpdateOwnership.mkt = { previousValue: true, alsoPinned: { projectLocal: true, userLocal: null } };
      d.autoUpdateOwnership.legacy = { previousValue: null };
    });
    expect((await store.read()).autoUpdateOwnership).toEqual({
      mkt: { previousValue: true, alsoPinned: { projectLocal: true, userLocal: null } },
      legacy: { previousValue: null },
    });

    writeFileSync(
      join(dir, AUTO_UPDATE_STORE_FILENAME),
      JSON.stringify({
        version: 1,
        autoUpdateOwnership: {
          mkt: { previousValue: false, alsoPinned: { bogus: true, project: 'yes', projectLocal: false } },
          other: { previousValue: null, alsoPinned: { bogus: true } },
        },
      }),
    );
    // Unknown scopes and non-boolean values are dropped; the base provenance value is kept.
    expect((await store.read()).autoUpdateOwnership).toEqual({
      mkt: { previousValue: false, alsoPinned: { projectLocal: false } },
      other: { previousValue: null },
    });
  });

  test('update() mutates and persists atomically', async () => {
    await store.update((d) => {
      d.observed['a@m'] = '2.0.0';
      d.banners['a@m'] = { pluginId: 'a@m', kind: 'post-session', message: 'm', raisedAt: 't' };
    });
    const data = await store.read();
    expect(data.observed['a@m']).toBe('2.0.0');
    expect(data.banners['a@m'].kind).toBe('post-session');
  });
});
