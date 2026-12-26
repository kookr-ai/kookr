/**
 * Host freeze breaker: the pure decision core.
 *
 * Why it exists: on 2026-12-26 a WSL2 host's Windows desktop froze for several
 * minutes while a Kookr task ran a 200k-context `llama-server` prefill next to
 * a CPU storm. The guest kept running throughout (its minute timers fired on
 * schedule), but the Windows GPU stack stopped answering the guest: plain
 * `nvidia-smi` queries hung for 30-140 s and the guest kernel logged
 * `dxgvmb_send_sync_msg: wait_for_completion failed`. CPU load at the time
 * (load1 ~30 on 24 vCPUs, cpu PSI ~57 %) was no higher than on ordinary
 * freeze-free hours, so CPU figures alone cannot tell a freeze from a busy
 * day. What did separate the freeze was the GPU channel going unresponsive.
 *
 * So this module trips on signals that are rare when the host is healthy:
 *
 * - `gpu_channel_stall`: `nvidia-smi` keeps timing out (or one call stays
 *   stuck) for a sustained window;
 * - `vram_near_spill`: video memory sits within a margin of the card's total
 *   (on WSL2, past that point WDDM pages VRAM to host RAM);
 * - `memory_thrash`: memory PSI `full` (every task stalled on memory) stays high.
 *
 * CPU pressure, IO pressure and the server's event-loop lag are only reported
 * as context, never used to trip, because the evidence above shows they fire
 * on healthy days too.
 *
 * Everything here is I/O-free: the sampler (`server/host-freeze-sampler.ts`)
 * reads `/proc` and runs `nvidia-smi`, and the service
 * (`server/host-freeze-breaker-service.ts`) acts on the decisions.
 */

/** Why the breaker tripped. */
export type FreezeTripReason = 'gpu_channel_stall' | 'vram_near_spill' | 'memory_thrash';

/** Context signals reported next to a trip, never a trip on their own. */
export type FreezeWarnReason = 'cpu_saturated' | 'io_stalled' | 'event_loop_lag' | 'swap_in_storm';

/** `off`: no sampling. `observe`: sample, audit trips and the would-be kill. `enforce`: also kill and tell the task. */
export type FreezeBreakerMode = 'off' | 'observe' | 'enforce';

/** Pressure Stall Information averages from `/proc/pressure/<resource>`, as percentages. */
export interface PsiReading {
  someAvg10: number;
  fullAvg10: number | null;
}

/** State of the GPU probe at sample time. */
export interface GpuProbeState {
  /** Last finished probe's wall time, ms. `null` before the first one finishes. */
  lastLatencyMs: number | null;
  /** True when the last finished probe timed out, or the current one is past its timeout. */
  stalled: boolean;
  /** How long the current unbroken run of stalled probes has lasted, ms. 0 when not stalled. */
  stalledForMs: number;
  /** Stalled probes in the current run (a probe still stuck counts once). */
  stalledProbes: number;
  vramUsedMib: number | null;
  vramTotalMib: number | null;
}

/** One fast-cadence host sample. Any field the host cannot provide is `null`. */
export interface FreezeBreakerSample {
  atMs: number;
  cpuCount: number;
  load1: number | null;
  cpuPsi: PsiReading | null;
  memoryPsi: PsiReading | null;
  ioPsi: PsiReading | null;
  memTotalKb: number | null;
  memAvailableKb: number | null;
  swapTotalKb: number | null;
  swapFreeKb: number | null;
  /** Pages swapped in per second since the previous sample. */
  swapInPagesPerSec: number | null;
  /** Worst event-loop delay of the server since the previous sample, ms. */
  eventLoopLagMs: number | null;
  /** `null` on a host without `nvidia-smi`. */
  gpu: GpuProbeState | null;
}

export interface FreezeBreakerThresholds {
  /** A single `nvidia-smi` call slower than this counts as stalled. */
  gpuProbeTimeoutMs: number;
  /**
   * Trip once `nvidia-smi` has been unresponsive this long without a single
   * timely answer in between. This is several probe timeouts, so the isolated
   * ~10 s `nvidia-smi` timeouts a busy GPU produces many times an hour do not trip.
   */
  gpuStallTripMs: number;
  /** Trip when free VRAM stays at or below this many MiB. `0` disables. */
  vramHeadroomMib: number;
  /** Memory PSI `full avg10` at/above this percentage is thrash. `0` disables. */
  memoryFullPct: number;
  /** How long VRAM or memory pressure must hold before tripping. */
  sustainMs: number;
  /** Context only: cpu PSI `some avg10` at/above this. */
  cpuSomeWarnPct: number;
  /** Context only: io PSI `full avg10` at/above this. */
  ioFullWarnPct: number;
  /** Context only: event-loop delay at/above this. */
  eventLoopLagWarnMs: number;
  /** Context only: swap-ins per second at/above this. */
  swapInWarnPagesPerSec: number;
}

export const DEFAULT_FREEZE_BREAKER_THRESHOLDS: FreezeBreakerThresholds = {
  gpuProbeTimeoutMs: 5_000,
  gpuStallTripMs: 20_000,
  vramHeadroomMib: 512,
  memoryFullPct: 25,
  sustainMs: 10_000,
  cpuSomeWarnPct: 90,
  ioFullWarnPct: 50,
  eventLoopLagWarnMs: 2_000,
  swapInWarnPagesPerSec: 5_000,
};

/** One observed value next to the limit it was compared with. */
export interface FreezeMeasurement {
  signal: string;
  observed: number;
  limit: number;
  unit: string;
}

export interface FreezeEvaluation {
  trips: FreezeTripReason[];
  warnings: FreezeWarnReason[];
  /** Observed-vs-limit values for every trip and warning, for the audit and the agent. */
  measurements: FreezeMeasurement[];
}

/**
 * Running state the evaluator carries between samples: when each sustained
 * condition was first seen in the current unbroken run.
 */
export interface FreezeSustainState {
  lastSampleAtMs: number | null;
  vramSinceMs: number | null;
  memorySinceMs: number | null;
}

export function initialSustainState(): FreezeSustainState {
  return { lastSampleAtMs: null, vramSinceMs: null, memorySinceMs: null };
}

function since(prev: number | null, active: boolean, now: number): number | null {
  if (!active) return null;
  return prev ?? now;
}

/**
 * Evaluate one sample against the thresholds, advancing the sustain state.
 *
 * `maxGapMs`: when the previous sample is older than this (the server was
 * starved or the VM paused), the sustained windows restart from this sample.
 * We did not watch the gap, so we do not count it toward a trip: that errs
 * toward not killing.
 */
export function evaluateFreezeSample(
  sample: FreezeBreakerSample,
  state: FreezeSustainState,
  t: FreezeBreakerThresholds,
  maxGapMs: number,
): { evaluation: FreezeEvaluation; state: FreezeSustainState } {
  const now = sample.atMs;
  const gapped = state.lastSampleAtMs !== null && now - state.lastSampleAtMs > maxGapMs;
  const prev: FreezeSustainState = gapped ? initialSustainState() : state;

  const trips: FreezeTripReason[] = [];
  const warnings: FreezeWarnReason[] = [];
  const measurements: FreezeMeasurement[] = [];

  // GPU channel stall: the probe keeps its own run timing, which survives a
  // starved server because it is measured from the probe's own start times.
  const gpu = sample.gpu;
  if (gpu && gpu.stalled && gpu.stalledForMs >= t.gpuStallTripMs) {
    trips.push('gpu_channel_stall');
    measurements.push({ signal: 'nvidia-smi unresponsive for', observed: Math.round(gpu.stalledForMs / 1000), limit: Math.round(t.gpuStallTripMs / 1000), unit: 's' });
  }

  // VRAM within the headroom of the card's total.
  const vramFree = gpu && gpu.vramUsedMib !== null && gpu.vramTotalMib !== null
    ? gpu.vramTotalMib - gpu.vramUsedMib
    : null;
  const vramHot = t.vramHeadroomMib > 0 && vramFree !== null && vramFree <= t.vramHeadroomMib;
  const vramSinceMs = since(prev.vramSinceMs, vramHot, now);
  if (vramHot && vramSinceMs !== null && now - vramSinceMs >= t.sustainMs) {
    trips.push('vram_near_spill');
    measurements.push({ signal: 'VRAM used', observed: gpu!.vramUsedMib!, limit: gpu!.vramTotalMib! - t.vramHeadroomMib, unit: 'MiB' });
  }

  // Memory thrash: every runnable task stalled on memory.
  const memFull = sample.memoryPsi?.fullAvg10 ?? null;
  const memHot = t.memoryFullPct > 0 && memFull !== null && memFull >= t.memoryFullPct;
  const memorySinceMs = since(prev.memorySinceMs, memHot, now);
  if (memHot && memorySinceMs !== null && now - memorySinceMs >= t.sustainMs) {
    trips.push('memory_thrash');
    measurements.push({ signal: 'memory PSI full avg10', observed: memFull!, limit: t.memoryFullPct, unit: '%' });
  }

  // Context-only warnings.
  const cpuSome = sample.cpuPsi?.someAvg10 ?? null;
  if (cpuSome !== null && cpuSome >= t.cpuSomeWarnPct) {
    warnings.push('cpu_saturated');
    measurements.push({ signal: 'cpu PSI some avg10', observed: cpuSome, limit: t.cpuSomeWarnPct, unit: '%' });
  }
  const ioFull = sample.ioPsi?.fullAvg10 ?? null;
  if (ioFull !== null && ioFull >= t.ioFullWarnPct) {
    warnings.push('io_stalled');
    measurements.push({ signal: 'io PSI full avg10', observed: ioFull, limit: t.ioFullWarnPct, unit: '%' });
  }
  if (sample.eventLoopLagMs !== null && sample.eventLoopLagMs >= t.eventLoopLagWarnMs) {
    warnings.push('event_loop_lag');
    measurements.push({ signal: 'Kookr event-loop lag', observed: Math.round(sample.eventLoopLagMs), limit: t.eventLoopLagWarnMs, unit: 'ms' });
  }
  if (sample.swapInPagesPerSec !== null && sample.swapInPagesPerSec >= t.swapInWarnPagesPerSec) {
    warnings.push('swap_in_storm');
    measurements.push({ signal: 'swap-ins', observed: Math.round(sample.swapInPagesPerSec), limit: t.swapInWarnPagesPerSec, unit: 'pages/s' });
  }

  return {
    evaluation: { trips, warnings, measurements },
    state: { lastSampleAtMs: now, vramSinceMs, memorySinceMs },
  };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse `/proc/pressure/<resource>`:
 *
 *     some avg10=57.41 avg60=39.32 avg300=19.71 total=57567755952
 *     full avg10=0.00 avg60=0.00 avg300=0.00 total=0
 *
 * Returns `null` when the `some` line is missing or malformed.
 */
export function parsePsi(text: string): PsiReading | null {
  let some: number | null = null;
  let full: number | null = null;
  for (const line of text.split('\n')) {
    const m = /^(some|full)\s+avg10=([\d.]+)/.exec(line.trim());
    if (!m) continue;
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (m[1] === 'some') some = value;
    else full = value;
  }
  return some === null ? null : { someAvg10: some, fullAvg10: full };
}

/** First field of `/proc/loadavg`, or `null`. */
export function parseLoad1(text: string): number | null {
  const first = text.trim().split(/\s+/)[0];
  if (!first) return null;
  const value = Number(first);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** The cumulative `pswpin` counter from `/proc/vmstat`, or `null`. */
export function parsePswpin(text: string): number | null {
  const m = /^pswpin\s+(\d+)\s*$/m.exec(text);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// Offender selection
// ---------------------------------------------------------------------------

/** One process as the breaker sees it at trip time. */
export interface FreezeProcess {
  pid: number;
  ppid: number;
  comm: string;
  command: string;
  startedAtMs: number | null;
  /** Raw start time in clock ticks since boot: compared before every signal to rule out a reused pid. */
  startTicks: number;
  /** `KOOKR_TASK_ID` from the process environment, or `null`. */
  taskId: string | null;
  /** CPU time used during the measurement window, in clock ticks. */
  cpuTicksDelta: number;
  rssKb: number;
  /** True when the process has `/dev/dxg` (WSL2) or `/dev/nvidia*` open. */
  usesGpu: boolean;
}

/**
 * A group of processes that is killed as one: the job a task started (for a
 * shell command, the shell the agent spawned and everything under it).
 */
export interface FreezeWorkload {
  taskId: string;
  rootPid: number;
  rootStartedAtMs: number | null;
  rootCommand: string;
  pids: number[];
  cpuTicksDelta: number;
  rssKb: number;
  usesGpu: boolean;
}

/**
 * Programs the breaker never kills, and never climbs past when it looks for
 * a workload's root: agent CLIs, the terminal plumbing that hosts them,
 * init, and the desktop's audio and media daemons.
 */
export const PROTECTED_COMMS: ReadonlySet<string> = new Set([
  // Agent CLIs.
  'claude', 'codex', 'agy', 'opencode', 'gemini', 'grok', 'aider', 'cursor-agent',
  // Terminal plumbing and init.
  'dtach', 'tmux', 'tmux: server', 'screen', 'init', 'systemd', 'sshd', 'login',
  // Audio and media daemons.
  'pulseaudio', 'pipewire', 'pipewire-pulse', 'wireplumber', 'jackd', 'jackdbus', 'rtkit-daemon',
]);

/**
 * Command lines of agent helpers that `isNonJobService` can miss because they
 * are not launched from a `node_modules` path (`sh -c "chrome-devtools-mcp"`,
 * `~/.local/bin/chrome-devtools-wsl-…`). Over-matching only protects a
 * process, which is the safe direction for a killer.
 */
export const AGENT_HELPER_PATTERN = /(?:^|[\s/"'@])(?:[\w.-]*[-_])?mcp(?:[-_][\w.-]*)?(?:@[\w.-]+)?(?=$|[\s"'])|chrome-devtools/i;

export interface SelectOffenderOptions {
  /** Task ids that may lose a process: tasks that are running. */
  activeTaskIds: ReadonlySet<string>;
  /** Pids never touched, and never climbed past (session roots, agents, the server and its children). */
  protectedPids: ReadonlySet<number>;
  /** Extra protection, matched against the command line. */
  protectPattern?: RegExp | null;
  /** True for a process that serves the agent (MCP or language server). */
  isAgentService?: (proc: Pick<FreezeProcess, 'comm' | 'command'>) => boolean;
}

function isProtected(proc: FreezeProcess, opts: SelectOffenderOptions): boolean {
  if (proc.pid <= 1) return true;
  if (opts.protectedPids.has(proc.pid)) return true;
  if (PROTECTED_COMMS.has(proc.comm)) return true;
  if (AGENT_HELPER_PATTERN.test(proc.command)) return true;
  if (opts.protectPattern && opts.protectPattern.test(proc.command || proc.comm)) return true;
  return false;
}

/**
 * Group the attributable processes into workloads.
 *
 * A process belongs to a workload when it carries the `KOOKR_TASK_ID` of an
 * active task and is not protected. Its workload root is found by climbing
 * parents while the parent carries the same task id and is neither protected
 * nor an agent service: below an agent CLI this stops at the shell the agent
 * spawned, and for a job detached with `setsid nohup` it stops at the job's
 * own top process. A process under an MCP server stops at the direct child
 * of that server, so the server (which the agent needs) survives.
 */
export function groupWorkloads(
  table: readonly FreezeProcess[],
  opts: SelectOffenderOptions,
): FreezeWorkload[] {
  const byPid = new Map<number, FreezeProcess>();
  for (const p of table) byPid.set(p.pid, p);
  const isService = opts.isAgentService ?? (() => false);

  const rootOf = (proc: FreezeProcess): FreezeProcess => {
    let cur = proc;
    const seen = new Set<number>([cur.pid]);
    for (;;) {
      const parent = byPid.get(cur.ppid);
      if (!parent || seen.has(parent.pid)) return cur;
      if (parent.taskId !== proc.taskId) return cur;
      if (isProtected(parent, opts) || isService(parent)) return cur;
      seen.add(parent.pid);
      cur = parent;
    }
  };

  const workloads = new Map<number, FreezeWorkload>();
  for (const proc of table) {
    if (!proc.taskId || !opts.activeTaskIds.has(proc.taskId)) continue;
    if (isProtected(proc, opts) || isService(proc)) continue;
    const root = rootOf(proc);
    let w = workloads.get(root.pid);
    if (!w) {
      w = {
        taskId: proc.taskId,
        rootPid: root.pid,
        rootStartedAtMs: root.startedAtMs,
        rootCommand: root.command || root.comm,
        pids: [],
        cpuTicksDelta: 0,
        rssKb: 0,
        usesGpu: false,
      };
      workloads.set(root.pid, w);
    }
    w.pids.push(proc.pid);
    w.cpuTicksDelta += proc.cpuTicksDelta;
    w.rssKb += proc.rssKb;
    w.usesGpu ||= proc.usesGpu;
  }
  return [...workloads.values()];
}

/**
 * Choose the one workload to stop for a trip.
 *
 * - GPU trips (`gpu_channel_stall`, `vram_near_spill`): only workloads that hold
 *   the GPU, the largest resident set first, then the busiest CPU user.
 *   WSL2 gives no per-process VRAM figure, and resident memory is the best
 *   proxy for who holds the big allocations: a model server keeps its weights
 *   mapped. CPU would mislead, because a model server sits idle between
 *   requests while the channel is stalled (both 2026-12-26 stalls fell
 *   between requests) and a GPU browser keeps burning 25-30% CPU.
 * - `memory_thrash`: the largest resident set.
 *
 * Returns `null` when no attributable workload fits: the breaker then reports
 * and kills nothing.
 */
export function selectOffender(
  workloads: readonly FreezeWorkload[],
  trips: readonly FreezeTripReason[],
): FreezeWorkload | null {
  const gpuTrip = trips.includes('gpu_channel_stall') || trips.includes('vram_near_spill');
  if (gpuTrip) {
    const holders = workloads.filter((w) => w.usesGpu);
    if (holders.length > 0) {
      return [...holders].sort((a, b) => b.rssKb - a.rssKb || b.cpuTicksDelta - a.cpuTicksDelta)[0]!;
    }
  }
  if (trips.includes('memory_thrash') && workloads.length > 0) {
    return [...workloads].sort((a, b) => b.rssKb - a.rssKb)[0]!;
  }
  return null;
}

/** The heaviest CPU users in the table, for context in reports. */
export function topCpuConsumers(
  table: readonly FreezeProcess[],
  limit: number,
): Array<{ pid: number; comm: string; cpuTicksDelta: number; rssKb: number; taskId: string | null }> {
  return [...table]
    .filter((p) => p.cpuTicksDelta > 0)
    .sort((a, b) => b.cpuTicksDelta - a.cpuTicksDelta)
    .slice(0, limit)
    .map((p) => ({ pid: p.pid, comm: p.comm, cpuTicksDelta: p.cpuTicksDelta, rssKb: p.rssKb, taskId: p.taskId }));
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

/** What the owning task is told. */
export interface FreezeFeedbackInput {
  incidentId: string;
  trips: readonly FreezeTripReason[];
  measurements: readonly FreezeMeasurement[];
  killed: { rootPid: number; rootCommand: string; pidCount: number; escalatedToSigkill: boolean };
  host: {
    load1: number | null;
    cpuCount: number;
    cpuSomePct: number | null;
    memAvailableMib: number | null;
    swapUsedMib: number | null;
    vramUsedMib: number | null;
    vramTotalMib: number | null;
  };
  /** Other heavy processes on the host, as `comm (cpu%)`. */
  competitors: readonly string[];
  incidentLogPath: string;
}

const TRIP_ADVICE: Record<FreezeTripReason, string> = {
  gpu_channel_stall:
    'the Windows GPU stack stopped answering WSL; do not rerun the GPU job until `nvidia-smi` answers in under 1 s for 2 minutes, then use a smaller context or batch, one GPU job at a time, and poll nvidia-smi at most every 5 s',
  vram_near_spill:
    'VRAM was nearly full, so WDDM would start paging it to host RAM; lower the context, batch or ubatch size, or quantize further, and keep at least 1 GiB of VRAM free',
  memory_thrash:
    'RAM was exhausted and every task was stalling on memory; run fewer workers, lower batch sizes, or wait for other jobs to finish',
};

/** Make text safe to type as one line into an agent: no control characters, bounded length. */
export function toSingleLine(text: string, maxChars: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/** Longest feedback line typed into a task. */
export const MAX_FEEDBACK_CHARS = 1_400;

function fmt(value: number | null, unit: string, digits = 0): string {
  return value === null ? 'n/a' : `${value.toFixed(digits)}${unit}`;
}

/**
 * The single line typed into the task that owned the killed workload: what
 * was killed, why (observed vs limit), what the host looked like, and what
 * to change before retrying.
 */
export function formatFreezeFeedback(input: FreezeFeedbackInput): string {
  const why = input.measurements
    .map((m) => `${m.signal} ${m.observed}${m.unit} (limit ${m.limit}${m.unit})`)
    .join('; ');
  const h = input.host;
  const host = [
    `load1 ${fmt(h.load1, '', 1)} on ${h.cpuCount} CPUs`,
    `cpu PSI ${fmt(h.cpuSomePct, '%')}`,
    `MemAvailable ${fmt(h.memAvailableMib === null ? null : h.memAvailableMib / 1024, ' GiB', 1)}`,
    `swap used ${fmt(h.swapUsedMib === null ? null : h.swapUsedMib / 1024, ' GiB', 1)}`,
    `VRAM ${h.vramUsedMib === null ? 'n/a' : `${h.vramUsedMib}/${h.vramTotalMib ?? '?'} MiB`}`,
  ].join(', ');
  const advice = input.trips.map((t) => TRIP_ADVICE[t]).join('; also ');
  const competitors = input.competitors.length > 0 ? ` Other heavy processes: ${input.competitors.join(', ')}.` : '';
  const text =
    `[Kookr freeze breaker] Host freeze risk (${input.trips.join(', ')}): ${why}. `
    + `I stopped your job pid ${input.killed.rootPid} \`${input.killed.rootCommand}\``
    + ` (${input.killed.pidCount} process${input.killed.pidCount === 1 ? '' : 'es'}, ${input.killed.escalatedToSigkill ? 'SIGTERM, then SIGKILL for those still running' : 'SIGTERM'}). `
    + `Host at the time: ${host}.${competitors} `
    + `Before retrying: ${advice}. Do not retry right away in a loop. `
    + `Incident ${input.incidentId} is in ${input.incidentLogPath}.`;
  return toSingleLine(text, MAX_FEEDBACK_CHARS);
}
