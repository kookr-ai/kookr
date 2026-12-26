/**
 * I/O for the host freeze breaker: reads `/proc`, times `nvidia-smi`, and
 * scans processes at trip time. The decisions live in
 * `core/host-freeze-breaker.ts`; every reader here is injectable so tests
 * never touch the real host.
 */

import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { cpus } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import {
  parseLoad1,
  parsePsi,
  parsePswpin,
  type FreezeBreakerSample,
  type FreezeProcess,
  type GpuProbeState,
} from '../core/host-freeze-breaker.js';

// ---------------------------------------------------------------------------
// GPU latency probe
// ---------------------------------------------------------------------------

export interface GpuLatencyRunResult {
  /** The binary is not on this host. */
  notInstalled: boolean;
  /** Exited 0 with output. */
  ok: boolean;
  /** The runner gave up at its timeout (the child may still be stuck in the kernel). */
  timedOut: boolean;
  stdout: string;
}

/**
 * Starts one `nvidia-smi` and settles when the child has really exited, not
 * when its timeout fires: on WSL2 a call stuck in the GPU paravirtualization
 * driver cannot die until the host answers, and the probe must know that it
 * is still stuck so it never starts a second one beside it.
 */
export type GpuLatencyRunner = (timeoutMs: number) => Promise<GpuLatencyRunResult>;

export const NVIDIA_SMI_VRAM_ARGS: readonly string[] = [
  '--query-gpu=memory.used,memory.total',
  '--format=csv,noheader,nounits',
];

export const runNvidiaSmiTimed: GpuLatencyRunner = (timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(
        'nvidia-smi',
        [...NVIDIA_SMI_VRAM_ARGS],
        { encoding: 'utf-8', timeout: timeoutMs, killSignal: 'SIGKILL' },
        (err, stdout) => {
          if (err) {
            const e = err as NodeJS.ErrnoException & { killed?: boolean };
            resolve({ notInstalled: e.code === 'ENOENT', ok: false, timedOut: e.killed === true, stdout: '' });
            return;
          }
          resolve({ notInstalled: false, ok: true, timedOut: false, stdout: String(stdout) });
        },
      );
    } catch {
      resolve({ notInstalled: false, ok: false, timedOut: false, stdout: '' });
    }
  });

/** Parse `memory.used, memory.total` lines; returns the device with the least free memory. */
export function parseVramQuery(stdout: string): { usedMib: number; totalMib: number } | null {
  let best: { usedMib: number; totalMib: number } | null = null;
  for (const line of stdout.split('\n')) {
    const [usedRaw, totalRaw] = line.split(',').map((f) => f.trim());
    const usedMib = Number(usedRaw);
    const totalMib = Number(totalRaw);
    if (!usedRaw || !totalRaw || !Number.isFinite(usedMib) || !Number.isFinite(totalMib) || totalMib <= 0) continue;
    if (!best || totalMib - usedMib < best.totalMib - best.usedMib) best = { usedMib, totalMib };
  }
  return best;
}

export interface GpuLatencyProbeDeps {
  run?: GpuLatencyRunner;
  nowMs?: () => number;
  /** A call slower than this is a stall. */
  timeoutMs: number;
  /** Gap between probe starts. */
  intervalMs: number;
  /** Retry delay on a host without `nvidia-smi`. */
  absentRetryMs?: number;
}

/**
 * Times `nvidia-smi` on a fixed cadence with at most one call in flight, and
 * reports how long the GPU channel has been unresponsive.
 *
 * A stall run starts when a call passes its timeout and ends only at the next
 * call that answers in time. Its length is measured from the stuck call's
 * start, so it is right even if the server's own timer was starved meanwhile.
 */
export class GpuLatencyProbe {
  private readonly run: GpuLatencyRunner;
  private readonly nowMs: () => number;
  private readonly absentRetryMs: number;
  private inFlightStartedAtMs: number | null = null;
  private lastStartAtMs: number | null = null;
  private absentSinceMs: number | null = null;
  private stallRunStartMs: number | null = null;
  private stalledProbes = 0;
  private lastLatencyMs: number | null = null;
  private vram: { usedMib: number; totalMib: number } | null = null;

  constructor(private readonly deps: GpuLatencyProbeDeps) {
    this.run = deps.run ?? runNvidiaSmiTimed;
    this.nowMs = deps.nowMs ?? Date.now;
    this.absentRetryMs = deps.absentRetryMs ?? 5 * 60_000;
  }

  /** Start a call if one is due and none is in flight. Returns the call's promise for tests. */
  maybeStart(): Promise<void> | null {
    const now = this.nowMs();
    if (this.inFlightStartedAtMs !== null) return null;
    if (this.absentSinceMs !== null && now - this.absentSinceMs < this.absentRetryMs) return null;
    if (this.lastStartAtMs !== null && now - this.lastStartAtMs < this.deps.intervalMs) return null;
    this.inFlightStartedAtMs = now;
    this.lastStartAtMs = now;
    const startedAt = now;
    return this.run(this.deps.timeoutMs)
      .catch((): GpuLatencyRunResult => ({ notInstalled: false, ok: false, timedOut: false, stdout: '' }))
      .then((result) => this.record(startedAt, result));
  }

  private record(startedAt: number, result: GpuLatencyRunResult): void {
    this.inFlightStartedAtMs = null;
    const latency = this.nowMs() - startedAt;
    if (result.notInstalled) {
      this.absentSinceMs = this.nowMs();
      this.vram = null;
      this.resetStall();
      return;
    }
    this.absentSinceMs = null;
    this.lastLatencyMs = latency;
    // A VRAM reading is only as fresh as the last successful call: a stall or
    // a failure drops it, so one old spike cannot hold a sustained window open.
    if (result.timedOut || latency >= this.deps.timeoutMs) {
      this.stallRunStartMs ??= startedAt;
      this.stalledProbes += 1;
      this.vram = null;
      return;
    }
    // Answered in time: the channel is responsive, even if the call failed.
    this.resetStall();
    this.vram = result.ok ? parseVramQuery(result.stdout) : null;
  }

  private resetStall(): void {
    this.stallRunStartMs = null;
    this.stalledProbes = 0;
  }

  /** `null` on a host without `nvidia-smi` or before the first call finished or stalled. */
  state(): GpuProbeState | null {
    if (this.absentSinceMs !== null) return null;
    const now = this.nowMs();
    const stuck = this.inFlightStartedAtMs !== null && now - this.inFlightStartedAtMs >= this.deps.timeoutMs;
    if (stuck) this.vram = null;
    const runStart = this.stallRunStartMs ?? (stuck ? this.inFlightStartedAtMs : null);
    if (this.lastLatencyMs === null && runStart === null) return null;
    const stalled = runStart !== null;
    return {
      lastLatencyMs: this.lastLatencyMs,
      stalled,
      stalledForMs: stalled ? now - runStart : 0,
      stalledProbes: this.stalledProbes + (stuck ? 1 : 0),
      vramUsedMib: this.vram?.usedMib ?? null,
      vramTotalMib: this.vram?.totalMib ?? null,
    };
  }
}

// ---------------------------------------------------------------------------
// Host sampler
// ---------------------------------------------------------------------------

export type ReadText = (path: string) => string | null;

const readTextFile: ReadText = (path) => {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
};

export interface FreezeHostSamplerDeps {
  readText?: ReadText;
  nowMs?: () => number;
  cpuCount?: () => number;
  /** Returns the worst event-loop delay since the previous call, ms, then resets. */
  readEventLoopLagMs?: () => number | null;
  gpu?: Pick<GpuLatencyProbe, 'maybeStart' | 'state'> | null;
}

function meminfoKb(text: string | null, key: string): number | null {
  if (!text) return null;
  const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text);
  return m ? Number(m[1]) : null;
}

/** Builds one {@link FreezeBreakerSample} per call from cheap `/proc` reads. */
export class FreezeHostSampler {
  private readonly readText: ReadText;
  private readonly nowMs: () => number;
  private readonly cpuCount: () => number;
  private readonly readLag: () => number | null;
  private histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private prevPswpin: { atMs: number; value: number } | null = null;

  constructor(private readonly deps: FreezeHostSamplerDeps = {}) {
    this.readText = deps.readText ?? readTextFile;
    this.nowMs = deps.nowMs ?? Date.now;
    this.cpuCount = deps.cpuCount ?? (() => cpus().length);
    this.readLag = deps.readEventLoopLagMs ?? (() => this.readHistogramLag());
  }

  private readHistogramLag(): number | null {
    if (!this.histogram) {
      this.histogram = monitorEventLoopDelay({ resolution: 20 });
      this.histogram.enable();
      return null;
    }
    const maxNs = this.histogram.max;
    this.histogram.reset();
    return Number.isFinite(maxNs) && maxNs > 0 ? maxNs / 1e6 : null;
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = null;
  }

  sample(): FreezeBreakerSample {
    const atMs = this.nowMs();
    this.deps.gpu?.maybeStart();
    const meminfo = this.readText('/proc/meminfo');
    const psi = (name: string) => {
      const text = this.readText(`/proc/pressure/${name}`);
      return text ? parsePsi(text) : null;
    };
    const loadText = this.readText('/proc/loadavg');
    const vmstat = this.readText('/proc/vmstat');
    const pswpin = vmstat ? parsePswpin(vmstat) : null;
    let swapInPagesPerSec: number | null = null;
    if (pswpin !== null) {
      if (this.prevPswpin && atMs > this.prevPswpin.atMs && pswpin >= this.prevPswpin.value) {
        swapInPagesPerSec = ((pswpin - this.prevPswpin.value) * 1000) / (atMs - this.prevPswpin.atMs);
      }
      this.prevPswpin = { atMs, value: pswpin };
    }
    return {
      atMs,
      cpuCount: this.cpuCount(),
      load1: loadText ? parseLoad1(loadText) : null,
      cpuPsi: psi('cpu'),
      memoryPsi: psi('memory'),
      ioPsi: psi('io'),
      memTotalKb: meminfoKb(meminfo, 'MemTotal'),
      memAvailableKb: meminfoKb(meminfo, 'MemAvailable'),
      swapTotalKb: meminfoKb(meminfo, 'SwapTotal'),
      swapFreeKb: meminfoKb(meminfo, 'SwapFree'),
      swapInPagesPerSec,
      eventLoopLagMs: this.readLag(),
      gpu: this.deps.gpu?.state() ?? null,
    };
  }
}

// ---------------------------------------------------------------------------
// Process scan (trip time only)
// ---------------------------------------------------------------------------

/** Raw per-process fields from `/proc/<pid>/stat`. */
export interface ProcStatFields {
  pid: number;
  ppid: number;
  comm: string;
  /** utime + stime, clock ticks. */
  cpuTicks: number;
  /** Field 22, clock ticks since boot. */
  startTicks: number;
  rssPages: number;
}

/** Parse one `/proc/<pid>/stat` line. `comm` may hold spaces and parentheses. */
export function parseProcStat(text: string): ProcStatFields | null {
  const lparen = text.indexOf('(');
  const rparen = text.lastIndexOf(')');
  if (lparen < 0 || rparen < lparen) return null;
  const pid = Number(text.slice(0, lparen).trim());
  const rest = text.slice(rparen + 2).split(' ');
  // rest[0] is field 3 (state): field N is rest[N - 3].
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTicks = Number(rest[19]);
  const rssPages = Number(rest[21]);
  if (![pid, ppid, utime, stime, startTicks].every(Number.isFinite)) return null;
  return {
    pid,
    ppid,
    comm: text.slice(lparen + 1, rparen),
    cpuTicks: utime + stime,
    startTicks,
    rssPages: Number.isFinite(rssPages) ? rssPages : 0,
  };
}

/** Value of `KOOKR_TASK_ID` in a NUL-separated environ blob, or `null`. */
export function taskIdFromEnviron(raw: string): string | null {
  for (const entry of raw.split('\0')) {
    if (entry.startsWith('KOOKR_TASK_ID=')) {
      const value = entry.slice('KOOKR_TASK_ID='.length).trim();
      return value || null;
    }
  }
  return null;
}

/** True for a file-descriptor target that is a GPU device (WSL2 `/dev/dxg`, native `/dev/nvidia*`). */
export function isGpuDeviceLink(target: string): boolean {
  return target === '/dev/dxg' || /^\/dev\/nvidia(\d+|ctl|-uvm)$/.test(target);
}

export interface ProcScanDeps {
  listPids?: () => number[];
  readText?: ReadText;
  readFdTargets?: (pid: number) => string[];
  bootTimeMs?: () => number | null;
  sleep?: (ms: number) => Promise<void>;
  /** Clock ticks per second (`USER_HZ`). */
  userHz?: number;
  pageKb?: number;
}

const defaultListPids = (): number[] => {
  try {
    return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number);
  } catch {
    return [];
  }
};

const defaultReadFdTargets = (pid: number): string[] => {
  const dir = `/proc/${pid}/fd`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    try {
      out.push(readlinkSync(`${dir}/${name}`));
    } catch {
      // fd closed mid-scan.
    }
  }
  return out;
};

const defaultBootTimeMs = (): number | null => {
  const text = readTextFile('/proc/stat');
  const m = text ? /^btime\s+(\d+)/m.exec(text) : null;
  return m ? Number(m[1]) * 1000 : null;
};

/**
 * Scan every process twice, `windowMs` apart, and return the second scan with
 * CPU used in between. Environment and open GPU devices are read only for
 * processes that may matter: the environment for all (to find
 * `KOOKR_TASK_ID`), GPU file descriptors only for task-owned processes.
 * Runs only when the breaker trips, never on the fast loop.
 */
export async function scanFreezeProcesses(windowMs: number, deps: ProcScanDeps = {}): Promise<FreezeProcess[]> {
  const listPids = deps.listPids ?? defaultListPids;
  const readText = deps.readText ?? readTextFile;
  const readFdTargets = deps.readFdTargets ?? defaultReadFdTargets;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const userHz = deps.userHz ?? 100;
  const pageKb = deps.pageKb ?? 4;
  const bootMs = (deps.bootTimeMs ?? defaultBootTimeMs)();

  const readStats = (): Map<number, ProcStatFields> => {
    const out = new Map<number, ProcStatFields>();
    for (const pid of listPids()) {
      const text = readText(`/proc/${pid}/stat`);
      const fields = text ? parseProcStat(text) : null;
      if (fields) out.set(pid, fields);
    }
    return out;
  };

  const first = readStats();
  await sleep(windowMs);
  const second = readStats();

  const result: FreezeProcess[] = [];
  for (const [pid, s] of second) {
    const before = first.get(pid);
    const cpuTicksDelta = before && before.startTicks === s.startTicks ? Math.max(0, s.cpuTicks - before.cpuTicks) : 0;
    const environ = readText(`/proc/${pid}/environ`);
    const taskId = environ ? taskIdFromEnviron(environ) : null;
    const cmdline = readText(`/proc/${pid}/cmdline`);
    const usesGpu = taskId !== null && readFdTargets(pid).some(isGpuDeviceLink);
    result.push({
      pid,
      ppid: s.ppid,
      comm: s.comm,
      command: cmdline ? cmdline.replace(/\0+$/, '').replace(/\0/g, ' ') : '',
      startedAtMs: bootMs !== null ? Math.floor(bootMs + (s.startTicks / userHz) * 1000) : null,
      startTicks: s.startTicks,
      taskId,
      cpuTicksDelta,
      rssKb: s.rssPages * pageKb,
      usesGpu,
    });
  }
  return result;
}

/** Re-read a pid's start ticks to confirm it is still the same process before signalling it. */
export function readStartTicks(pid: number, readText: ReadText = readTextFile): number | null {
  const text = readText(`/proc/${pid}/stat`);
  return text ? parseProcStat(text)?.startTicks ?? null : null;
}
