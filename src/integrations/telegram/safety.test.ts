import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireLockOrFail,
  createTokenBucket,
  DailyCap,
  LockBusyError,
  PendingStore,
  StateStore,
  ensureIntegrationDir,
  pruneSentNotifications,
} from './safety.js';

describe('pruneSentNotifications', () => {
  it('drops records older than maxAgeMs and keeps recent ones', () => {
    const now = 1_000_000;
    const maxAge = 1000;
    const out = pruneSentNotifications({
      old: { taskId: 'a', at: now - 2000, chatId: 1 },
      fresh: { taskId: 'b', at: now - 100, chatId: 1 },
    }, now, maxAge);
    expect(Object.keys(out).sort()).toEqual(['fresh']);
  });

  it('caps the map at 500, evicting the oldest by `at`', () => {
    const now = 10_000_000;
    const map: Record<string, { taskId: string; at: number; chatId: number }> = {};
    for (let i = 0; i < 600; i++) map[`m${i}`] = { taskId: `t${i}`, at: now - i, chatId: 1 };
    const out = pruneSentNotifications(map, now, 24 * 60 * 60 * 1000);
    expect(Object.keys(out)).toHaveLength(500);
    // Newest (smallest i → largest `at`) kept; oldest (m599) evicted.
    expect(out['m0']).toBeDefined();
    expect(out['m599']).toBeUndefined();
  });
});

describe('createTokenBucket', () => {
  it('allows up to N requests per minute', () => {
    const b = createTokenBucket(3);
    expect(b.allow(1)).toBe(true);
    expect(b.allow(1)).toBe(true);
    expect(b.allow(1)).toBe(true);
    expect(b.allow(1)).toBe(false);
  });

  it('isolates by sender id', () => {
    const b = createTokenBucket(1);
    expect(b.allow(1)).toBe(true);
    expect(b.allow(2)).toBe(true);
    expect(b.allow(1)).toBe(false);
  });
});

describe('acquireLockOrFail', () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'kookr-lock-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it('succeeds when no lock exists', async () => {
    const handle = await acquireLockOrFail(join(tmp, 'lock'));
    await handle.release();
  });

  it('throws LockBusyError when held by a live process (this test process)', async () => {
    const path = join(tmp, 'lock');
    const a = await acquireLockOrFail(path);
    await expect(acquireLockOrFail(path)).rejects.toBeInstanceOf(LockBusyError);
    await a.release();
  });

  it('takes over a stale lock (pid not alive)', async () => {
    const path = join(tmp, 'lock');
    // Plant a stale lock with a pid that is guaranteed dead: a child we
    // spawned and already reaped. A hardcoded pid (999_999 historically) goes
    // live once the kernel's pid counter sweeps past it on a busy host.
    const { spawnSync } = await import('node:child_process');
    const deadPid = spawnSync('true').pid;
    expect(deadPid).toBeGreaterThan(0);
    const fs = await import('node:fs/promises');
    await fs.writeFile(path, JSON.stringify({ pid: deadPid, startedAt: '2020-01-01' }));
    const a = await acquireLockOrFail(path);
    await a.release();
  });

  // A pid recycled after a crash or reboot is alive, but belongs to an
  // unrelated process that started long after the lock was written. These
  // tests plant this test process's (live) pid as the holder and control the
  // start time the probe reports for it.
  describe('recycled holder pid', () => {
    const NOW = Date.parse('2026-10-08T17:50:00.000Z');
    const alive = (): boolean => true;
    const startedAt = (ms: number) => (): number => ms;

    async function plant(path: string, record: Record<string, unknown>): Promise<void> {
      const fs = await import('node:fs/promises');
      await fs.writeFile(path, JSON.stringify(record));
    }

    it('takes over when the live pid has a different start time than recorded', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: '2026-10-07T18:01:01.480Z', processStartTimeMs: NOW - 86_400_000 });
      const a = await acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: startedAt(NOW) });
      await a.release();
    });

    it('stays busy when the live pid has the recorded start time', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: '2026-10-08T17:50:05.000Z', processStartTimeMs: NOW });
      await expect(
        acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: startedAt(NOW) }),
      ).rejects.toBeInstanceOf(LockBusyError);
    });

    it('takes over an old-format lock whose pid now belongs to a process started after it was written', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: '2026-10-07T18:01:01.480Z' });
      const a = await acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: startedAt(NOW) });
      await a.release();
    });

    it('stays busy on an old-format lock whose live pid started before it was written', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: '2026-10-08T17:50:05.000Z' });
      await expect(
        acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: startedAt(NOW) }),
      ).rejects.toBeInstanceOf(LockBusyError);
    });

    it('fails closed when the holder start time cannot be read', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: '2020-01-01T00:00:00.000Z', processStartTimeMs: 1 });
      await expect(
        acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: () => null }),
      ).rejects.toBeInstanceOf(LockBusyError);
    });

    it('stays busy on an old-format lock with no usable write time', async () => {
      const path = join(tmp, 'lock');
      await plant(path, { pid: process.pid, startedAt: 'not-a-date' });
      await expect(
        acquireLockOrFail(path, { isAlive: alive, readProcessStartTimeMs: startedAt(NOW) }),
      ).rejects.toBeInstanceOf(LockBusyError);
    });

    it('still writes a usable lock when its own start time is unreadable', async () => {
      const path = join(tmp, 'lock');
      const a = await acquireLockOrFail(path, { readProcessStartTimeMs: () => null });
      const fs = await import('node:fs/promises');
      const written = JSON.parse(await fs.readFile(path, 'utf-8')) as Record<string, unknown>;
      expect(written.pid).toBe(process.pid);
      expect(written).not.toHaveProperty('processStartTimeMs');
      await a.release();
      await expect(fs.access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('records its own process start time so the next owner can detect recycling', async () => {
      const path = join(tmp, 'lock');
      const a = await acquireLockOrFail(path, { readProcessStartTimeMs: startedAt(NOW) });
      const fs = await import('node:fs/promises');
      expect(JSON.parse(await fs.readFile(path, 'utf-8'))).toMatchObject({
        pid: process.pid,
        processStartTimeMs: NOW,
      });
      await a.release();
    });
  });
});

describe('StateStore + DailyCap', () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'kookr-state-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it('persists offset across instances', async () => {
    const path = join(tmp, 'state.json');
    const a = await StateStore.open(path);
    await a.update((s) => { s.offset = 42; });
    const b = await StateStore.open(path);
    expect(b.get().offset).toBe(42);
  });

  it('checkAndReserveSpawn allows up to maxSpawnsPerDay', async () => {
    const state = await StateStore.open(join(tmp, 'state.json'));
    const cap = new DailyCap(2, state);
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(true);
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(true);
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(false);
  });

  it('rolling 24h window: old entries do not count', async () => {
    const state = await StateStore.open(join(tmp, 'state.json'));
    const cap = new DailyCap(2, state);
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    await state.update((s) => { s.spawnsByMs.push(dayAgo, dayAgo - 1, dayAgo - 2); });
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(true);
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(true);
    expect((await cap.checkAndReserveSpawn()).allowed).toBe(false);
  });

  it('view() reports current usage', async () => {
    const state = await StateStore.open(join(tmp, 'state.json'));
    const cap = new DailyCap(10, state);
    expect(cap.view().spawnsLast24h).toBe(0);
    await cap.checkAndReserveSpawn();
    await cap.checkAndReserveSpawn();
    expect(cap.view().spawnsLast24h).toBe(2);
  });

  it('survives a corrupted state.json by starting fresh', async () => {
    const fs = await import('node:fs/promises');
    const path = join(tmp, 'state.json');
    await fs.writeFile(path, 'not json');
    const a = await StateStore.open(path);
    expect(a.get().offset).toBe(0);
  });

  it('persists Telegram agent defaults by sender id', async () => {
    const path = join(tmp, 'state.json');
    const a = await StateStore.open(path);
    await a.update((s) => { s.agentDefaultsByUser['12345'] = 'codex-cli'; });

    const b = await StateStore.open(path);
    expect(b.get().agentDefaultsByUser['12345']).toBe('codex-cli');
  });

  it('preserves a persisted Grok Build default across reopen', async () => {
    const path = join(tmp, 'state.json');
    const a = await StateStore.open(path);
    await a.update((s) => { s.agentDefaultsByUser['123'] = 'grok-build'; });

    const b = await StateStore.open(path);
    expect(b.get().agentDefaultsByUser['123']).toBe('grok-build');
  });

  // Issue #4358: concurrent updates shared one state.json.tmp, so 19 of 20
  // rejected with ENOENT (one writer's rename stole another's temp file).
  it('concurrent updates all resolve, leave no temp files and persist the final state', async () => {
    const fs = await import('node:fs/promises');
    const path = join(tmp, 'state.json');
    const a = await StateStore.open(path);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => a.update((s) => { s.offset = i + 1; s.spawnsByMs.push(i); })),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect((await fs.readdir(tmp)).sort()).toEqual(['state.json']);
    const b = await StateStore.open(path);
    expect(b.get().offset).toBe(20);
    expect(b.get().spawnsByMs).toHaveLength(20);
  });

  it('a failed write rejects its caller but does not wedge later updates', async () => {
    const fs = await import('node:fs/promises');
    const dir = join(tmp, 'gone');
    await fs.mkdir(dir);
    const path = join(dir, 'state.json');
    const a = await StateStore.open(path);
    await fs.rm(dir, { recursive: true });
    await expect(a.update((s) => { s.offset = 1; })).rejects.toThrow();
    await fs.mkdir(dir);
    await a.update((s) => { s.offset = 2; });
    const b = await StateStore.open(path);
    expect(b.get().offset).toBe(2);
  });
});

describe('PendingStore', () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'kookr-pending-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it('write + consume returns the spec exactly once', async () => {
    const store = await PendingStore.open(join(tmp, 'pending'));
    await store.write('h1', { createdAt: Date.now(), spec: { prompt: 'p', cwd: '/c', agentType: 'codex-cli' }, chatId: 7 });
    const got = await store.consume('h1');
    expect(got?.chatId).toBe(7);
    expect(got?.spec.agentType).toBe('codex-cli');
    expect(await store.consume('h1')).toBeNull();
  });

  it('consume returns null for missing hash', async () => {
    const store = await PendingStore.open(join(tmp, 'pending'));
    expect(await store.consume('does-not-exist')).toBeNull();
  });

  it('gc removes files older than maxAge', async () => {
    const store = await PendingStore.open(join(tmp, 'pending'));
    await store.write('h1', { createdAt: 1, spec: { prompt: 'p', cwd: '/c', agentType: 'claude-code' }, chatId: 1 });
    // Force the file's mtime to be old.
    const fs = await import('node:fs/promises');
    const path = join(tmp, 'pending', 'h1.json');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(path, old, old);
    const removed = await store.gc(24 * 60 * 60 * 1000);
    expect(removed).toBe(1);
    expect(await store.consume('h1')).toBeNull();
  });
});

describe('ensureIntegrationDir', () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'kookr-integ-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it('returns paths under <dataDir>/telegram/', async () => {
    const paths = await ensureIntegrationDir(tmp);
    expect(paths.dir).toBe(join(tmp, 'telegram'));
    expect(paths.lock).toBe(join(tmp, 'telegram', 'lock'));
    expect(paths.state).toBe(join(tmp, 'telegram', 'state.json'));
    expect(paths.audit).toBe(join(tmp, 'telegram', 'audit.jsonl'));
    expect(paths.pendingDir).toBe(join(tmp, 'telegram', 'pending'));
  });
});
