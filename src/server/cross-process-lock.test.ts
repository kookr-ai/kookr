import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { crossProcessLockExists, tryAcquireCrossProcessLock } from './cross-process-lock.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for child-process lock state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function spawnReclaimContender(lockPath: string, gatePath: string, label: string) {
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/server/cross-process-lock.ts')).href;
  const source = `
    import { existsSync } from 'node:fs';
    import { tryAcquireCrossProcessLock } from ${JSON.stringify(moduleUrl)};
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    process.stdout.write(${JSON.stringify(`READY:${label}\n`)});
    while (!existsSync(${JSON.stringify(gatePath)})) sleep(5);
    const result = tryAcquireCrossProcessLock(${JSON.stringify(lockPath)}, { isAlive: () => false });
    if (result.kind === 'acquired') {
      process.stdout.write(${JSON.stringify(`ACQUIRED:${label}\n`)});
      sleep(10_000);
      result.release();
    } else {
      process.stdout.write(${JSON.stringify(`BUSY:${label}\n`)});
    }
  `;
  return spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('cross-process lock', () => {
  test('serializes competing writers in one process and omits token from busy result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
    tempDirs.push(dir);
    const lockPath = join(dir, 'sweep.lock');
    const first = tryAcquireCrossProcessLock(lockPath);
    expect(first.kind).toBe('acquired');
    expect(crossProcessLockExists(lockPath)).toBe(true);

    const holder = JSON.parse(await readFile(join(lockPath, 'holder.json'), 'utf8')) as {
      pid: number;
      startedAt: string;
      token?: string;
    };
    expect(holder.pid).toBe(process.pid);
    expect(typeof holder.startedAt).toBe('string');
    expect(typeof holder.token).toBe('string');
    expect(holder.token!.length).toBeGreaterThan(0);

    const second = tryAcquireCrossProcessLock(lockPath);
    expect(second).toMatchObject({ kind: 'busy', holderPid: process.pid });
    expect('token' in second).toBe(false);
    if (first.kind === 'acquired') {
      first.release();
      // Repeated release is a no-op.
      first.release();
    }
    expect(crossProcessLockExists(lockPath)).toBe(false);
  });

  test('reclaims only a lock with a recorded dead holder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
    tempDirs.push(dir);
    const lockPath = join(dir, 'sweep.lock');
    await mkdir(lockPath);
    await writeFile(join(lockPath, 'holder.json'), JSON.stringify({
      pid: 999_999,
      startedAt: '2026-08-23T00:00:00.000Z',
    }));
    const result = tryAcquireCrossProcessLock(lockPath, { isAlive: () => false });
    expect(result.kind).toBe('acquired');
    if (result.kind === 'acquired') result.release();
    expect(crossProcessLockExists(lockPath)).toBe(false);
  });

  test('fails closed for a live foreign holder and malformed holder metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
    tempDirs.push(dir);
    const livePath = join(dir, 'live.lock');
    await mkdir(livePath);
    await writeFile(join(livePath, 'holder.json'), JSON.stringify({
      pid: 1234,
      startedAt: '2026-08-23T00:00:00.000Z',
    }));
    expect(tryAcquireCrossProcessLock(livePath, { isAlive: () => true })).toMatchObject({ kind: 'busy', holderPid: 1234 });

    const malformedPath = join(dir, 'malformed.lock');
    await mkdir(malformedPath);
    await writeFile(join(malformedPath, 'holder.json'), '{not-json');
    expect(tryAcquireCrossProcessLock(malformedPath, { isAlive: () => false })).toMatchObject({ kind: 'busy' });
    expect(crossProcessLockExists(malformedPath)).toBe(true);

    const emptyTokenPath = join(dir, 'empty-token.lock');
    await mkdir(emptyTokenPath);
    await writeFile(join(emptyTokenPath, 'holder.json'), JSON.stringify({
      pid: 999_999,
      startedAt: '2026-08-23T00:00:00.000Z',
      token: '',
    }));
    expect(tryAcquireCrossProcessLock(emptyTokenPath, { isAlive: () => false })).toMatchObject({ kind: 'busy' });
    expect(crossProcessLockExists(emptyTokenPath)).toBe(true);

    const numericTokenPath = join(dir, 'numeric-token.lock');
    await mkdir(numericTokenPath);
    await writeFile(join(numericTokenPath, 'holder.json'), JSON.stringify({
      pid: 999_999,
      startedAt: '2026-08-23T00:00:00.000Z',
      token: 42,
    }));
    expect(tryAcquireCrossProcessLock(numericTokenPath, { isAlive: () => false })).toMatchObject({ kind: 'busy' });
    expect(crossProcessLockExists(numericTokenPath)).toBe(true);
  });

  test('release leaves the lock directory intact unless both pid and token match', async () => {
    const cases: Array<{
      name: string;
      rewrite: (holderPath: string, ownToken: string) => Promise<void>;
    }> = [
      {
        name: 'same pid, different token',
        rewrite: async (holderPath) => {
          await writeFile(holderPath, JSON.stringify({
            pid: process.pid,
            startedAt: '2026-08-23T00:00:00.000Z',
            token: 'successor-token',
          }));
        },
      },
      {
        name: 'same pid, legacy record without token',
        rewrite: async (holderPath) => {
          await writeFile(holderPath, JSON.stringify({
            pid: process.pid,
            startedAt: '2026-08-23T00:00:00.000Z',
          }));
        },
      },
      {
        name: 'different pid, same token',
        rewrite: async (holderPath, ownToken) => {
          await writeFile(holderPath, JSON.stringify({
            pid: process.pid + 1,
            startedAt: '2026-08-23T00:00:00.000Z',
            token: ownToken,
          }));
        },
      },
      {
        name: 'malformed holder metadata',
        rewrite: async (holderPath) => {
          await writeFile(holderPath, '{not-json');
        },
      },
      {
        name: 'missing holder metadata',
        rewrite: async (holderPath) => {
          await unlink(holderPath);
        },
      },
    ];

    for (const testCase of cases) {
      const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
      tempDirs.push(dir);
      const lockPath = join(dir, 'sweep.lock');
      const holderPath = join(lockPath, 'holder.json');
      const first = tryAcquireCrossProcessLock(lockPath);
      expect(first.kind, testCase.name).toBe('acquired');
      if (first.kind !== 'acquired') continue;

      const own = JSON.parse(await readFile(holderPath, 'utf8')) as { token: string };
      await testCase.rewrite(holderPath, own.token);

      first.release();
      expect(crossProcessLockExists(lockPath), testCase.name).toBe(true);
    }
  });

  test('normalizes a trailing slash so the sqlite mutex stays outside lockPath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
    tempDirs.push(dir);
    const lockPath = join(dir, 'sweep.lock');
    const result = tryAcquireCrossProcessLock(`${lockPath}/`);
    expect(result.kind).toBe('acquired');
    expect(existsSync(join(lockPath, '.sqlite'))).toBe(false);
    expect(existsSync(`${lockPath}.sqlite`)).toBe(true);
    if (result.kind === 'acquired') result.release();
    expect(crossProcessLockExists(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.sqlite`)).toBe(true);
  });

  test('serializes concurrent dead-holder reclamation across processes and releases after SIGKILL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-cross-lock-'));
    tempDirs.push(dir);
    const lockPath = join(dir, 'sweep.lock');
    const gatePath = join(dir, 'start-contenders');
    await mkdir(lockPath);
    await writeFile(join(lockPath, 'holder.json'), JSON.stringify({
      pid: 999_999,
      startedAt: '2026-08-23T00:00:00.000Z',
    }));

    const first = spawnReclaimContender(lockPath, gatePath, 'first');
    const second = spawnReclaimContender(lockPath, gatePath, 'second');
    let firstOut = '';
    let secondOut = '';
    first.stdout.on('data', (chunk) => { firstOut += String(chunk); });
    second.stdout.on('data', (chunk) => { secondOut += String(chunk); });
    const firstExit = new Promise<number | null>((resolve) => first.once('close', resolve));
    const secondExit = new Promise<number | null>((resolve) => second.once('close', resolve));

    try {
      await waitFor(() => firstOut.includes('READY:first') && secondOut.includes('READY:second'));
      await writeFile(gatePath, 'go\n');
      await waitFor(() => firstOut.includes('ACQUIRED:first') || secondOut.includes('ACQUIRED:second'));

      const firstWon = firstOut.includes('ACQUIRED:first');
      const winner = firstWon ? first : second;
      const winnerPid = winner.pid;
      const loserExit = firstWon ? secondExit : firstExit;
      const loserOut = () => (firstWon ? secondOut : firstOut);
      const loserLabel = firstWon ? 'second' : 'first';

      expect(await loserExit).toBe(0);
      expect(loserOut()).toContain(`BUSY:${loserLabel}`);
      expect(
        Number(firstOut.includes('ACQUIRED:first')) + Number(secondOut.includes('ACQUIRED:second')),
      ).toBe(1);

      // The loser must not delete or disturb the winner's newly acquired live lock.
      expect(crossProcessLockExists(lockPath)).toBe(true);
      const winnerHolder = JSON.parse(readFileSync(join(lockPath, 'holder.json'), 'utf8')) as {
        pid: number;
        token?: string;
      };
      expect(winnerHolder.pid).toBe(winnerPid);
      expect(typeof winnerHolder.token).toBe('string');
      expect(winnerHolder.token!.length).toBeGreaterThan(0);

      const parentAttempt = tryAcquireCrossProcessLock(lockPath, { isAlive: () => false });
      expect(parentAttempt).toMatchObject({ kind: 'busy', holderPid: winnerPid });
      expect('token' in parentAttempt).toBe(false);

      // After SIGKILL, the OS releases the SQLite mutex so reclamation succeeds.
      winner.kill('SIGKILL');
      await (firstWon ? firstExit : secondExit);

      const reclaimed = tryAcquireCrossProcessLock(lockPath, { isAlive: () => false });
      expect(reclaimed.kind).toBe('acquired');
      if (reclaimed.kind === 'acquired') reclaimed.release();
      expect(crossProcessLockExists(lockPath)).toBe(false);
    } finally {
      first.kill('SIGKILL');
      second.kill('SIGKILL');
    }
  }, 15_000);
});
