import { describe, expect, it } from 'vitest';

import {
  FreezeHostSampler,
  GpuLatencyProbe,
  isGpuDeviceLink,
  parseProcStat,
  parseVramQuery,
  scanFreezeProcesses,
  taskIdFromEnviron,
  type GpuLatencyRunResult,
} from './host-freeze-sampler.js';

/** A runner whose calls settle only when the test says so, like an nvidia-smi stuck in the kernel. */
function controllableRunner() {
  const calls: Array<(r: GpuLatencyRunResult) => void> = [];
  return {
    calls,
    run: () => new Promise<GpuLatencyRunResult>((resolve) => { calls.push(resolve); }),
  };
}

const ok = (stdout = '20749, 24576\n'): GpuLatencyRunResult => ({ notInstalled: false, ok: true, timedOut: false, stdout });
const killedAtTimeout: GpuLatencyRunResult = { notInstalled: false, ok: false, timedOut: true, stdout: '' };

describe('GpuLatencyProbe', () => {
  it('reports a responsive GPU and its VRAM', async () => {
    let now = 0;
    const r = controllableRunner();
    const probe = new GpuLatencyProbe({ run: r.run, nowMs: () => now, timeoutMs: 5_000, intervalMs: 5_000 });
    const p = probe.maybeStart()!;
    now = 120;
    r.calls[0]!(ok());
    await p;
    expect(probe.state()).toEqual({
      lastLatencyMs: 120, stalled: false, stalledForMs: 0, stalledProbes: 0, vramUsedMib: 20_749, vramTotalMib: 24_576,
    });
  });

  it('counts a stuck call as a stall from its start and never starts a second call beside it', () => {
    let now = 0;
    const r = controllableRunner();
    const probe = new GpuLatencyProbe({ run: r.run, nowMs: () => now, timeoutMs: 5_000, intervalMs: 5_000 });
    probe.maybeStart();
    now = 4_000;
    expect(probe.state()).toBeNull(); // nothing finished, not yet past the timeout
    now = 30_000;
    expect(probe.maybeStart()).toBeNull();
    expect(r.calls).toHaveLength(1);
    expect(probe.state()).toMatchObject({ stalled: true, stalledForMs: 30_000, stalledProbes: 1 });
  });

  it('keeps one stall run across consecutive timeouts and ends it at the first timely answer', async () => {
    let now = 0;
    const r = controllableRunner();
    const probe = new GpuLatencyProbe({ run: r.run, nowMs: () => now, timeoutMs: 5_000, intervalMs: 5_000 });
    let p = probe.maybeStart()!;
    now = 34_000; // the host answered after 34 s, as at 21:11:30
    r.calls[0]!(killedAtTimeout);
    await p;
    expect(probe.state()).toMatchObject({ stalled: true, stalledForMs: 34_000, stalledProbes: 1 });

    p = probe.maybeStart()!;
    now = 40_000;
    r.calls[1]!(killedAtTimeout);
    await p;
    expect(probe.state()).toMatchObject({ stalled: true, stalledForMs: 40_000, stalledProbes: 2 });

    now = 45_000;
    p = probe.maybeStart()!;
    now = 45_200;
    r.calls[2]!(ok());
    await p;
    expect(probe.state()).toMatchObject({ stalled: false, stalledForMs: 0, stalledProbes: 0, lastLatencyMs: 200 });
  });

  it('drops the VRAM reading on a timeout, a failed call, or a call still stuck', async () => {
    let now = 0;
    const r = controllableRunner();
    const probe = new GpuLatencyProbe({ run: r.run, nowMs: () => now, timeoutMs: 5_000, intervalMs: 5_000 });
    const hot = async (i: number) => {
      const p = probe.maybeStart()!;
      now += 100;
      r.calls[i]!(ok('24200, 24576\n'));
      await p;
      expect(probe.state()!.vramUsedMib).toBe(24_200);
    };

    await hot(0);
    now = 5_000;
    let p = probe.maybeStart()!;
    now = 17_000; // an isolated 12 s timeout, below the stall trip window
    r.calls[1]!(killedAtTimeout);
    await p;
    expect(probe.state()).toMatchObject({ vramUsedMib: null, vramTotalMib: null });

    now = 22_000;
    await hot(2);
    now = 27_000;
    p = probe.maybeStart()!;
    now = 27_100;
    r.calls[3]!({ notInstalled: false, ok: false, timedOut: false, stdout: '' });
    await p;
    expect(probe.state()).toMatchObject({ stalled: false, vramUsedMib: null });

    now = 32_000;
    await hot(4);
    now = 37_000;
    probe.maybeStart();
    now = 43_000; // in flight past its timeout
    expect(probe.state()).toMatchObject({ stalled: true, vramUsedMib: null });
  });

  it('goes quiet on a host without nvidia-smi and retries only after the absent delay', async () => {
    let now = 0;
    const r = controllableRunner();
    const probe = new GpuLatencyProbe({ run: r.run, nowMs: () => now, timeoutMs: 5_000, intervalMs: 1_000, absentRetryMs: 60_000 });
    const p = probe.maybeStart()!;
    r.calls[0]!({ notInstalled: true, ok: false, timedOut: false, stdout: '' });
    await p;
    expect(probe.state()).toBeNull();
    now = 30_000;
    expect(probe.maybeStart()).toBeNull();
    now = 61_000;
    expect(probe.maybeStart()).not.toBeNull();
  });
});

describe('parsers', () => {
  it('parses /proc/<pid>/stat with spaces and parentheses in comm', () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i));
    // After "pid (comm) ": state=S, ppid=42, ..., utime (field 14) and stime (15), starttime (22), rss (24).
    fields[0] = 'S';
    fields[1] = '42';
    fields[11] = '700';
    fields[12] = '300';
    fields[19] = '123456';
    fields[21] = '2500';
    const stat = `4242 (tmux: server (x)) ${fields.join(' ')}`;
    expect(parseProcStat(stat)).toEqual({
      pid: 4242, ppid: 42, comm: 'tmux: server (x)', cpuTicks: 1_000, startTicks: 123_456, rssPages: 2_500,
    });
    expect(parseProcStat('garbage')).toBeNull();
  });

  it('extracts KOOKR_TASK_ID from an environ blob', () => {
    expect(taskIdFromEnviron('A=1\0KOOKR_TASK_ID=8f1c6fec\0B=2\0')).toBe('8f1c6fec');
    expect(taskIdFromEnviron('KOOKR_TASK_ID_X=1\0')).toBeNull();
    expect(taskIdFromEnviron('KOOKR_TASK_ID=\0')).toBeNull();
  });

  it('recognises GPU device links', () => {
    expect(isGpuDeviceLink('/dev/dxg')).toBe(true);
    expect(isGpuDeviceLink('/dev/nvidia0')).toBe(true);
    expect(isGpuDeviceLink('/dev/nvidia-uvm')).toBe(true);
    expect(isGpuDeviceLink('/dev/null')).toBe(false);
    expect(isGpuDeviceLink('socket:[123]')).toBe(false);
  });

  it('parses the VRAM query and picks the device with the least free memory', () => {
    expect(parseVramQuery('1000, 24576\n23000, 24576\n')).toEqual({ usedMib: 23_000, totalMib: 24_576 });
    expect(parseVramQuery('[N/A], [N/A]\n')).toBeNull();
    expect(parseVramQuery('')).toBeNull();
  });
});

describe('FreezeHostSampler', () => {
  it('builds a sample from /proc and computes the swap-in rate between calls', () => {
    let now = 0;
    let pswpin = 1_000;
    const files: Record<string, () => string> = {
      '/proc/meminfo': () => 'MemTotal: 47000000 kB\nMemAvailable: 34600000 kB\nSwapTotal: 25165824 kB\nSwapFree: 15204352 kB\n',
      '/proc/pressure/cpu': () => 'some avg10=57.41 avg60=1 avg300=1 total=1\nfull avg10=0.00 avg60=0 avg300=0 total=0\n',
      '/proc/pressure/memory': () => 'some avg10=0.04 avg60=1 avg300=1 total=1\nfull avg10=0.03 avg60=0 avg300=0 total=0\n',
      '/proc/loadavg': () => '28.96 19.99 20.23 9/3000 1\n',
      '/proc/vmstat': () => `pswpin ${pswpin}\n`,
    };
    const sampler = new FreezeHostSampler({
      readText: (p) => files[p]?.() ?? null,
      nowMs: () => now,
      cpuCount: () => 24,
      readEventLoopLagMs: () => 12,
      gpu: null,
    });
    const first = sampler.sample();
    expect(first).toMatchObject({
      cpuCount: 24, load1: 28.96, memAvailableKb: 34_600_000, swapInPagesPerSec: null, ioPsi: null, gpu: null, eventLoopLagMs: 12,
    });
    expect(first.cpuPsi).toEqual({ someAvg10: 57.41, fullAvg10: 0 });
    now = 2_000;
    pswpin = 11_000;
    expect(sampler.sample().swapInPagesPerSec).toBe(5_000);
  });
});

describe('scanFreezeProcesses', () => {
  function stat(pid: number, ppid: number, comm: string, cpu: number, start: number): string {
    const f = Array.from({ length: 30 }, () => '0');
    f[0] = 'R';
    f[1] = String(ppid);
    f[11] = String(cpu);
    f[12] = '0';
    f[19] = String(start);
    f[21] = '256';
    return `${pid} (${comm}) ${f.join(' ')}`;
  }

  it('measures CPU over the window, attributes task ids, and checks GPU fds only for task processes', async () => {
    let phase = 0;
    const fdReads: number[] = [];
    const procs = await scanFreezeProcesses(1_000, {
      listPids: () => [10, 11, 12],
      readText: (p) => {
        const m = /^\/proc\/(\d+)\/(\w+)$/.exec(p);
        if (!m) return null;
        const pid = Number(m[1]);
        if (m[2] === 'stat') {
          if (pid === 10) return stat(10, 1, 'llama-server', phase === 0 ? 100 : 180, 500);
          // pid 11 was replaced by a new process with the same pid between scans.
          if (pid === 11) return stat(11, 1, 'python', phase === 0 ? 100 : 150, phase === 0 ? 600 : 700);
          return stat(12, 1, 'tsc', phase === 0 ? 0 : 300, 800);
        }
        if (m[2] === 'environ') return pid === 12 ? 'PATH=/bin\0' : 'KOOKR_TASK_ID=t1\0';
        if (m[2] === 'cmdline') return `cmd-${pid}\0arg\0`;
        return null;
      },
      readFdTargets: (pid) => { fdReads.push(pid); return pid === 10 ? ['/dev/null', '/dev/dxg'] : []; },
      bootTimeMs: () => 1_000_000,
      sleep: async () => { phase = 1; },
    });
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    expect(byPid.get(10)).toMatchObject({ cpuTicksDelta: 80, taskId: 't1', usesGpu: true, command: 'cmd-10 arg', rssKb: 1_024, startTicks: 500 });
    expect(byPid.get(11)).toMatchObject({ cpuTicksDelta: 0, taskId: 't1', usesGpu: false });
    expect(byPid.get(12)).toMatchObject({ cpuTicksDelta: 300, taskId: null, usesGpu: false });
    expect(byPid.get(10)!.startedAtMs).toBe(1_000_000 + 5_000);
    expect(fdReads.sort()).toEqual([10, 11]);
  });
});
