import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts', 'heavy-job-lease.sh');

function runLease(
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT, ...args], {
      env: { ...process.env, KOOKR_HEAVY_JOB_LEASE_HELD: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function parseEvents(logFile: string): Array<{ id: string; kind: string; ms: number }> {
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, kind, ms] = line.split(' ');
      return { id, kind, ms: Number(ms) };
    });
}

describe('scripts/heavy-job-lease.sh (#4617)', () => {
  let dir: string;
  let leaseDir: string;
  let logFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-heavy-lease-'));
    leaseDir = join(dir, 'locks');
    logFile = join(dir, 'events.log');
    writeFileSync(logFile, '');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const baseEnv = (extra: Record<string, string> = {}) => ({
    KOOKR_HEAVY_JOB_LEASE_DIR: leaseDir,
    KOOKR_HEAVY_JOB_LEASE_POLL_SECONDS: '1',
    KOOKR_HEAVY_JOB_SLOTS: '1',
    ...extra,
  });

  const jobCmd = (id: string, holdMs: number) => [
    'node',
    '-e',
    `const fs=require('node:fs');const f=${JSON.stringify(logFile)};` +
      `fs.appendFileSync(f,${JSON.stringify(id)}+' start '+Date.now()+'\\n');` +
      `setTimeout(()=>{fs.appendFileSync(f,${JSON.stringify(id)}+' end '+Date.now()+'\\n');},${holdMs});`,
  ];

  test('two jobs with slots=1 run sequentially and the waiter logs waiting', async () => {
    const p1 = runLease(['--label', 'pre-push-a', '--', ...jobCmd('A', 600)], baseEnv());
    await new Promise((r) => setTimeout(r, 100));
    const p2 = runLease(['--label', 'pre-push-b', '--', ...jobCmd('B', 300)], baseEnv());
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);
    expect(r2.stderr).toMatch(/waiting for slot for pre-push-b.*pre-push-a/);
    expect(r2.stderr).toMatch(/acquired slot-1 for pre-push-b/);

    const events = parseEvents(logFile);
    const aStart = events.find((e) => e.id === 'A' && e.kind === 'start')!.ms;
    const aEnd = events.find((e) => e.id === 'A' && e.kind === 'end')!.ms;
    const bStart = events.find((e) => e.id === 'B' && e.kind === 'start')!.ms;
    const bEnd = events.find((e) => e.id === 'B' && e.kind === 'end')!.ms;
    expect(aEnd <= bStart || bEnd <= aStart).toBe(true);
  });

  test('a GPU job does not start while another holds the lease', async () => {
    const p1 = runLease(['--label', 'gpu-train', '--', ...jobCmd('gpu1', 500)], baseEnv());
    await new Promise((r) => setTimeout(r, 100));
    const p2 = runLease(['--label', 'gpu-eval', '--', ...jobCmd('gpu2', 200)], baseEnv());
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);
    expect(r2.stderr).toMatch(/waiting for slot for gpu-eval.*gpu-train/);

    const events = parseEvents(logFile);
    expect(events.find((e) => e.id === 'gpu2' && e.kind === 'start')!.ms)
      .toBeGreaterThanOrEqual(events.find((e) => e.id === 'gpu1' && e.kind === 'end')!.ms);
  });

  test('with slots=2 two jobs overlap concurrently while a third waits', async () => {
    const env = baseEnv({ KOOKR_HEAVY_JOB_SLOTS: '2' });
    const p1 = runLease(['--label', 'j1', '--', ...jobCmd('J1', 600)], env);
    const p2 = runLease(['--label', 'j2', '--', ...jobCmd('J2', 600)], env);
    await new Promise((r) => setTimeout(r, 120));
    const p3 = runLease(['--label', 'j3', '--', ...jobCmd('J3', 200)], env);
    const results = await Promise.all([p1, p2, p3]);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0]);
    expect(results[2].stderr).toMatch(/waiting for slot for j3/);

    const events = parseEvents(logFile);
    const j1Start = events.find((e) => e.id === 'J1' && e.kind === 'start')!.ms;
    const j1End = events.find((e) => e.id === 'J1' && e.kind === 'end')!.ms;
    const j2Start = events.find((e) => e.id === 'J2' && e.kind === 'start')!.ms;
    const j2End = events.find((e) => e.id === 'J2' && e.kind === 'end')!.ms;
    const j3Start = events.find((e) => e.id === 'J3' && e.kind === 'start')!.ms;
    expect(j1Start < j2End && j2Start < j1End).toBe(true);
    expect(j3Start >= Math.min(j1End, j2End)).toBe(true);
  });

  test('reclaims a stale slot left by a dead PID', async () => {
    // Obtain a PID guaranteed to have exited rather than assuming a hardcoded number is unused.
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const pid = child.pid;
      child.on('error', reject);
      child.on('close', () => (pid ? resolve(pid) : reject(new Error('missing pid'))));
    });
    const staleSlot = join(leaseDir, 'slot-1.lock');
    mkdirSync(staleSlot, { recursive: true });
    writeFileSync(join(staleSlot, 'owner'), `pid=${deadPid}\nstarted=1\nstarted_iso=2020-01-01T00:00:00Z\nlabel=crashed\n`);
    const r = await runLease(['--label', 'fresh', '--', 'echo', 'ok'], baseEnv({ KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS: '5' }));
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ok');
    expect(r.stderr).toContain(`reclaiming stale slot-1 from dead pid ${deadPid}`);
  });

  test('times out with exit 75 when the slot stays held', async () => {
    const p1 = runLease(['--label', 'holder', '--', ...jobCmd('H', 2500)], baseEnv());
    await new Promise((r) => setTimeout(r, 100));
    const r2 = await runLease(['--label', 'waiter', '--', 'echo', 'never'], baseEnv({ KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS: '1' }));
    expect(r2.code).toBe(75);
    expect(r2.stderr).toMatch(/timed out.*waiting for slot for waiter.*holder/);
    expect(r2.stdout).toBe('');
    expect((await p1).code).toBe(0);
  });

  test('re-entrant call with KOOKR_HEAVY_JOB_LEASE_HELD=1 skips acquiring without deadlock', async () => {
    const r = await runLease(['--label', 'inner', '--', 'echo', 'reentered'], {
      ...baseEnv(),
      KOOKR_HEAVY_JOB_LEASE_HELD: '1',
    });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('reentered');
  });

  test('sourced acquire/release clears KOOKR_HEAVY_JOB_LEASE_HELD so a later acquire still serializes', async () => {
    const script = [
      `source ${JSON.stringify(SCRIPT)}`,
      'heavy_job_lease_acquire first',
      'heavy_job_lease_release',
      'test -z "${KOOKR_HEAVY_JOB_LEASE_HELD:-}"',
      `bash ${JSON.stringify(SCRIPT)} --label between -- node -e "setTimeout(()=>{}, 1200)" &`,
      'holder=$!',
      'sleep 0.2',
      'heavy_job_lease_acquire second',
      'heavy_job_lease_release',
      'wait "$holder"',
    ].join('\n');
    const r = await new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn('bash', ['-ec', script], {
        env: { ...process.env, KOOKR_HEAVY_JOB_LEASE_HELD: '', ...baseEnv() },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.on('close', (code) => resolve({ code: code ?? -1, stderr }));
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/waiting for slot for second.*between/);
  });

  test('missing command exits 2', async () => {
    const r = await runLease(['--label', 'empty'], baseEnv());
    expect(r.code).toBe(2);
  });

  test('reclaims an ownerless meta.lock after the 15s grace period (#4659)', async () => {
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const pid = child.pid;
      child.on('error', reject);
      child.on('close', () => (pid ? resolve(pid) : reject(new Error('missing pid'))));
    });
    const staleSlot = join(leaseDir, 'slot-1.lock');
    const staleMeta = join(leaseDir, 'meta.lock');
    mkdirSync(staleSlot, { recursive: true });
    mkdirSync(staleMeta, { recursive: true });
    writeFileSync(join(staleSlot, 'owner'), `pid=${deadPid}\nstarted=1\nstarted_iso=2020-01-01T00:00:00Z\nlabel=crashed\n`);
    const oldDate = new Date(Date.now() - 30_000);
    utimesSync(staleMeta, oldDate, oldDate);

    const r = await runLease(['--label', 'repro', '--', 'echo', 'ACQUIRED'], baseEnv({ KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS: '5' }));
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ACQUIRED');
    expect(r.stderr).toContain(`reclaiming stale slot-1 from dead pid ${deadPid}`);
  });

  test('does not reclaim a fresh ownerless meta.lock within the 15s grace period (#4659)', async () => {
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const pid = child.pid;
      child.on('error', reject);
      child.on('close', () => (pid ? resolve(pid) : reject(new Error('missing pid'))));
    });
    const staleSlot = join(leaseDir, 'slot-1.lock');
    const staleMeta = join(leaseDir, 'meta.lock');
    mkdirSync(staleSlot, { recursive: true });
    mkdirSync(staleMeta, { recursive: true });
    writeFileSync(join(staleSlot, 'owner'), `pid=${deadPid}\nstarted=1\nstarted_iso=2020-01-01T00:00:00Z\nlabel=crashed\n`);

    const r = await runLease(['--label', 'fresh-meta', '--', 'echo', 'SHOULD_WAIT'], baseEnv({ KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS: '2' }));
    expect(r.code).toBe(75);
    expect(r.stdout).toBe('');
  });

  test('serializes concurrent reclamation of a dead meta.lock (#4659)', async () => {
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const pid = child.pid;
      child.on('error', reject);
      child.on('close', () => (pid ? resolve(pid) : reject(new Error('missing pid'))));
    });
    const staleSlot = join(leaseDir, 'slot-1.lock');
    const staleMeta = join(leaseDir, 'meta.lock');
    mkdirSync(staleSlot, { recursive: true });
    mkdirSync(staleMeta, { recursive: true });
    writeFileSync(join(staleSlot, 'owner'), `pid=${deadPid}\nstarted=1\nstarted_iso=2020-01-01T00:00:00Z\nlabel=crashed\n`);
    writeFileSync(join(staleMeta, 'owner'), `pid=${deadPid}\nstarted=1\nstarted_iso=2020-01-01T00:00:00Z\nlabel=reclaim\n`);

    const env = baseEnv({ KOOKR_HEAVY_JOB_LEASE_TIMEOUT_SECONDS: '5' });
    const [r1, r2] = await Promise.all([
      runLease(['--label', 'w1', '--', ...jobCmd('W1', 300)], env),
      runLease(['--label', 'w2', '--', ...jobCmd('W2', 200)], env),
    ]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);

    const events = parseEvents(logFile);
    const w1Start = events.find((e) => e.id === 'W1' && e.kind === 'start')!.ms;
    const w1End = events.find((e) => e.id === 'W1' && e.kind === 'end')!.ms;
    const w2Start = events.find((e) => e.id === 'W2' && e.kind === 'start')!.ms;
    const w2End = events.find((e) => e.id === 'W2' && e.kind === 'end')!.ms;
    expect(w1End <= w2Start || w2End <= w1Start).toBe(true);
  });
});
