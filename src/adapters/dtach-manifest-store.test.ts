import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DtachManifestStore } from './dtach-manifest-store.js';

describe('DtachManifestStore', () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it('serializes update operations through one manifest file', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
    const store = new DtachManifestStore(join(tmpDir, 'manifest.json'), 'test-instance');

    await Promise.all([
      store.update((manifest) => {
        manifest.entries.push({
          sessionId: 'one',
          pid: 1,
          startedAt: '2026-05-19T00:00:00.000Z',
          status: 'active',
          sock: '/tmp/one.sock',
        });
      }),
      store.update((manifest) => {
        manifest.entries.push({
          sessionId: 'two',
          pid: 2,
          startedAt: '2026-05-19T00:00:00.000Z',
          status: 'recovered',
          sock: '/tmp/two.sock',
        });
      }),
    ]);

    expect(store.read().entries.map((entry) => entry.sessionId).sort()).toEqual(['one', 'two']);
    await expect(store.getEntry('two')).resolves.toMatchObject({ pid: 2, status: 'recovered' });
  });

  it('separates recovery parse failures from normal soft reads', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
    const manifestPath = join(tmpDir, 'manifest.json');
    const store = new DtachManifestStore(manifestPath, 'test-instance');

    writeFileSync(manifestPath, '{not-json', { mode: 0o600 });

    expect(store.read()).toEqual({ version: 1, instanceId: 'test-instance', entries: [] });
    expect(store.readForRecovery()).toEqual({ kind: 'invalid' });

    store.renameCorrupt();

    expect(existsSync(manifestPath)).toBe(false);
    expect(readdirSync(tmpDir).some((name) => name.startsWith('manifest.json.corrupt-'))).toBe(true);
  });

  it('refuses to overwrite an invalid manifest during update()', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
    const manifestPath = join(tmpDir, 'manifest.json');
    const store = new DtachManifestStore(manifestPath, 'test-instance');
    writeFileSync(manifestPath, '{not-json', { mode: 0o600 });

    await expect(
      store.update((manifest) => {
        manifest.entries.push({
          sessionId: 'new-session',
          pid: 99,
          startedAt: '2026-05-19T00:00:00.000Z',
          status: 'active',
          sock: '/tmp/new-session.sock',
        });
      }),
    ).rejects.toThrow(/Refusing to update invalid dtach manifest/);

    expect(readFileSync(manifestPath, 'utf-8')).toBe('{not-json');
  });

  it('re-creates an instance directory that was swept away under a running server (#3042)', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
    const instanceDir = join(tmpDir, 'port-4800');
    const store = new DtachManifestStore(join(instanceDir, 'manifest.json'), 'test-instance');

    // Get the store into the steady state a live server is in: one session
    // already recorded, manifest and instance directory both on disk.
    await store.update((manifest) => {
      manifest.entries.push({
        sessionId: 'before-sweep',
        pid: 41,
        startedAt: '2026-09-06T21:24:00.000Z',
        status: 'active',
        sock: join(instanceDir, 'before-sweep.sock'),
      });
    });
    expect(existsSync(instanceDir)).toBe(true);

    // Now a /tmp sweeper (or `scripts/rollback-dtach.sh`) takes the whole
    // instance directory out from under the running server. Before #3042 the
    // next write threw ENOENT, and so did every launch after it until restart.
    rmSync(instanceDir, { recursive: true, force: true });

    await store.update((manifest) => {
      manifest.entries.push({
        sessionId: 'after-sweep',
        pid: 42,
        startedAt: '2026-09-06T21:26:00.000Z',
        status: 'pending',
        sock: join(instanceDir, 'after-sweep.sock'),
      });
    });

    expect(existsSync(join(instanceDir, 'manifest.json'))).toBe(true);
    // The pre-sweep entry went with the directory — read() falls back to an
    // empty manifest — so the recovered file holds exactly the new session.
    expect(store.read().entries.map((entry) => entry.sessionId)).toEqual(['after-sweep']);
  });

  it('holds the lock until an async callback finishes (issue #3909)', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
    const store = new DtachManifestStore(join(tmpDir, 'manifest.json'), 'test-instance');
    const order: string[] = [];
    let release!: () => void;
    const first = store.withLock(async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => { release = resolve; });
      order.push('first:end');
    });
    const second = store.withLock(() => { order.push('second'); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['first:start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  describe('setSizes (issue #3565)', () => {
    const entry = (sessionId: string) => ({
      sessionId, pid: 1, startedAt: '2026-05-19T00:00:00.000Z', status: 'active' as const, sock: `/tmp/${sessionId}.sock`,
    });

    it('records each size on its existing entry only', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
      const store = new DtachManifestStore(join(tmpDir, 'manifest.json'), 'test-instance');
      await store.update((manifest) => { manifest.entries.push(entry('one'), entry('two'), entry('three')); });
      await store.setSizes(new Map([
        ['one', { cols: 132, rows: 43 }], ['three', { cols: 90, rows: 30 }], ['missing', { cols: 10, rows: 10 }],
      ]));
      expect(store.read().entries).toEqual([
        { ...entry('one'), size: { cols: 132, rows: 43 } }, entry('two'), { ...entry('three'), size: { cols: 90, rows: 30 } },
      ]);
    });

    it('leaves a missing or unparseable manifest for startup recovery', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'dtach-manifest-test-'));
      const path = join(tmpDir, 'manifest.json');
      const store = new DtachManifestStore(path, 'test-instance');
      const sizes = new Map([['one', { cols: 132, rows: 43 }]]);
      await store.setSizes(sizes);
      expect(existsSync(path)).toBe(false);
      writeFileSync(path, '{not json');
      await store.setSizes(sizes);
      expect(store.readForRecovery()).toEqual({ kind: 'invalid' });
    });
  });
});
