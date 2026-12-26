/**
 * Host freeze breaker service: a fast loop (2 s by default) that samples host
 * pressure and, when a freeze-risk condition holds, stops the one task job
 * most likely to cause it and tells that task why.
 *
 * Kept separate from the 60 s resource watchdog (`resource-watchdog-service.ts`),
 * which investigates slow leaks by spawning a task: here the point is to act
 * within seconds and touch only the offending job, never the agent.
 *
 * Safety rules:
 * - `enforce` (the default) acts; `observe` records what it would do and kills nothing.
 * - Only processes carrying the `KOOKR_TASK_ID` of a running task can be
 *   killed. Agent CLIs, session roots, the server and its children, terminal
 *   plumbing, audio daemons and MCP servers are never killed. A process that
 *   belongs to no running task is only reported.
 * - At most one job is stopped per incident, then the breaker waits out a
 *   cooldown so the host can recover before it judges again.
 * - Every pid is checked against its start time before each signal, so a
 *   reused pid is never signalled.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_FREEZE_BREAKER_THRESHOLDS,
  evaluateFreezeSample,
  formatFreezeFeedback,
  groupWorkloads,
  initialSustainState,
  selectOffender,
  toSingleLine,
  topCpuConsumers,
  type FreezeBreakerMode,
  type FreezeBreakerSample,
  type FreezeBreakerThresholds,
  type FreezeEvaluation,
  type FreezeProcess,
  type FreezeSustainState,
  type FreezeWorkload,
} from '../core/host-freeze-breaker.js';
import { isNonJobService } from '../core/long-running-jobs.js';

export const FREEZE_BREAKER_INCIDENT_SCHEMA = 'freeze-breaker-incident.v1' as const;

export interface HostFreezeBreakerConfig {
  mode: FreezeBreakerMode;
  intervalMs: number;
  thresholds: FreezeBreakerThresholds;
  /** After an incident, no new incident (and no kill) for this long. */
  cooldownMs: number;
  /** SIGTERM to SIGKILL delay. */
  killGraceMs: number;
  /** CPU measurement window of the trip-time process scan. */
  scanWindowMs: number;
  /** Extra command-line pattern that is never killed. */
  protectPattern: RegExp | null;
  incidentLogPath: string;
}

export const DEFAULT_FREEZE_BREAKER_INTERVAL_MS = 2_000;
export const DEFAULT_FREEZE_BREAKER_COOLDOWN_MS = 120_000;
export const DEFAULT_FREEZE_BREAKER_KILL_GRACE_MS = 5_000;
const SCAN_WINDOW_MS = 1_000;
/** Feedback that cannot be typed (agent on a dialog, send failed) is retried this long. */
const FEEDBACK_RETRY_WINDOW_MS = 15 * 60_000;

function parseNumber(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

/** Read the config from `KOOKR_FREEZE_BREAKER*`. Any non-Linux host is `off`. */
export function readHostFreezeBreakerConfigFromEnv(
  env: NodeJS.ProcessEnv,
  incidentLogPath: string,
  platform: NodeJS.Platform = process.platform,
): HostFreezeBreakerConfig {
  const rawMode = env.KOOKR_FREEZE_BREAKER?.trim().toLowerCase();
  let mode: FreezeBreakerMode = 'enforce';
  if (rawMode === 'observe') mode = 'observe';
  else if (rawMode === 'off' || rawMode === '0' || rawMode === 'false' || rawMode === 'no') mode = 'off';
  if (platform !== 'linux') mode = 'off';

  let protectPattern: RegExp | null = null;
  const rawProtect = env.KOOKR_FREEZE_BREAKER_PROTECT?.trim();
  if (rawProtect) {
    try {
      protectPattern = new RegExp(rawProtect);
    } catch {
      // A broken pattern must not leave a process unprotected: protect everything.
      protectPattern = /./;
    }
  }

  const d = DEFAULT_FREEZE_BREAKER_THRESHOLDS;
  return {
    mode,
    intervalMs: parseNumber(env.KOOKR_FREEZE_BREAKER_INTERVAL_MS, DEFAULT_FREEZE_BREAKER_INTERVAL_MS, 500),
    thresholds: {
      ...d,
      gpuStallTripMs: parseNumber(env.KOOKR_FREEZE_BREAKER_GPU_STALL_MS, d.gpuStallTripMs, 5_000),
      vramHeadroomMib: parseNumber(env.KOOKR_FREEZE_BREAKER_VRAM_HEADROOM_MIB, d.vramHeadroomMib, 0),
      memoryFullPct: parseNumber(env.KOOKR_FREEZE_BREAKER_MEMORY_FULL_PCT, d.memoryFullPct, 0),
    },
    cooldownMs: parseNumber(env.KOOKR_FREEZE_BREAKER_COOLDOWN_MS, DEFAULT_FREEZE_BREAKER_COOLDOWN_MS, 10_000),
    killGraceMs: DEFAULT_FREEZE_BREAKER_KILL_GRACE_MS,
    scanWindowMs: SCAN_WINDOW_MS,
    protectPattern,
    incidentLogPath,
  };
}

/** A running task and its live terminal session. */
export interface FreezeActiveTask {
  taskId: string;
  sessionId: string | null;
}

export type FreezeSendOutcome = 'sent' | 'refused' | 'failed';

export interface FreezeIncidentRecord {
  schema: typeof FREEZE_BREAKER_INCIDENT_SCHEMA;
  id: string;
  at: string;
  mode: FreezeBreakerMode;
  trips: FreezeEvaluation['trips'];
  warnings: FreezeEvaluation['warnings'];
  measurements: FreezeEvaluation['measurements'];
  host: {
    load1: number | null;
    cpuCount: number;
    cpuSomePct: number | null;
    memoryFullPct: number | null;
    ioFullPct: number | null;
    memAvailableMib: number | null;
    swapUsedMib: number | null;
    eventLoopLagMs: number | null;
    gpuLastLatencyMs: number | null;
    gpuStalledForMs: number | null;
    vramUsedMib: number | null;
    vramTotalMib: number | null;
  };
  /** `killed`: stopped. `would_kill`: observe mode. `no_offender`: nothing attributable fits. `skipped_pid_reused`: the root changed before the kill. */
  action: 'killed' | 'would_kill' | 'no_offender' | 'skipped_pid_reused';
  offender: {
    taskId: string;
    rootPid: number;
    rootCommand: string;
    pidCount: number;
    cpuTicksDelta: number;
    rssKb: number;
    usesGpu: boolean;
  } | null;
  /** Up to 8 attributable GPU-holding jobs, largest first, so the incident shows what the choice was made from. */
  gpuCandidates: Array<{ taskId: string; rootPid: number; rootCommand: string; rssKb: number; cpuTicksDelta: number }>;
  topConsumers: ReturnType<typeof topCpuConsumers>;
}

export interface HostFreezeBreakerDeps {
  getConfig: () => HostFreezeBreakerConfig;
  sampler: { sample(): FreezeBreakerSample; stop?(): void };
  scanProcesses: (windowMs: number) => Promise<FreezeProcess[]>;
  listActiveTasks: () => FreezeActiveTask[];
  getSessionRootPid: (sessionId: string) => Promise<number | null>;
  sendLine: (sessionId: string, text: string) => Promise<FreezeSendOutcome>;
  /** Start ticks of a live pid, `null` when gone. */
  readStartTicks: (pid: number) => number | null;
  signal: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void;
  appendIncident?: (path: string, record: FreezeIncidentRecord) => void;
  selfPid?: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'info' | 'warn'>;
  newId?: () => string;
}

const defaultAppendIncident = (path: string, record: FreezeIncidentRecord): void => {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
};

interface PendingFeedback {
  taskId: string;
  incidentId: string;
  text: string;
  expiresAtMs: number;
}

/** Every pid under `rootPid` in `table`, the root included. */
export function subtreePids(rootPid: number, table: readonly Pick<FreezeProcess, 'pid' | 'ppid'>[]): number[] {
  const children = new Map<number, number[]>();
  for (const p of table) {
    const list = children.get(p.ppid);
    if (list) list.push(p.pid);
    else children.set(p.ppid, [p.pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return out;
}

const kib = (kb: number | null): number | null => (kb === null ? null : Math.round(kb / 1024));

export class HostFreezeBreakerService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private busy = false;
  private sustain: FreezeSustainState = initialSustainState();
  private cooldownUntilMs = 0;
  /**
   * Set once a GPU-stall incident was handled, cleared when the GPU next
   * answers in time. One stall gets one job stopped: a stall that outlasts the
   * cooldown is the Windows side still draining, not a new culprit to find.
   */
  private gpuStallHandled = false;
  private readonly pending = new Map<string, PendingFeedback>();
  private lastIncident: FreezeIncidentRecord | null = null;

  constructor(private readonly deps: HostFreezeBreakerDeps) {}

  private now(): number {
    return (this.deps.nowMs ?? Date.now)();
  }

  private get log(): Pick<Console, 'info' | 'warn'> {
    return this.deps.logger ?? console;
  }

  start(): void {
    if (this.running) return;
    const config = this.deps.getConfig();
    if (config.mode === 'off') {
      this.log.info('[freeze-breaker] off');
      return;
    }
    this.running = true;
    this.log.info(
      `[freeze-breaker] ${config.mode} (every ${config.intervalMs}ms; gpu stall ≥${config.thresholds.gpuStallTripMs}ms, `
        + `vram headroom ≤${config.thresholds.vramHeadroomMib}MiB, memory PSI full ≥${config.thresholds.memoryFullPct}%; `
        + `incidents → ${config.incidentLogPath})`,
    );
    this.schedule(config.intervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.deps.sampler.stop?.();
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(this.deps.getConfig().intervalMs));
    }, ms);
    this.timer.unref?.();
  }

  /** Last incident, for status surfaces. */
  getLastIncident(): FreezeIncidentRecord | null {
    return this.lastIncident;
  }

  /** One loop iteration. Never throws. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const config = this.deps.getConfig();
      if (config.mode === 'off') return;
      const sample = this.deps.sampler.sample();
      const { evaluation, state } = evaluateFreezeSample(sample, this.sustain, config.thresholds, config.intervalMs * 3);
      this.sustain = state;
      if (!sample.gpu?.stalled) this.gpuStallHandled = false;
      const trips = this.gpuStallHandled ? evaluation.trips.filter((t) => t !== 'gpu_channel_stall') : evaluation.trips;
      if (trips.length > 0 && this.now() >= this.cooldownUntilMs) {
        if (trips.includes('gpu_channel_stall')) this.gpuStallHandled = true;
        await this.handleIncident(config, sample, { ...evaluation, trips });
      }
      await this.flushFeedback();
    } catch (err) {
      this.log.warn(`[freeze-breaker] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  private async handleIncident(
    config: HostFreezeBreakerConfig,
    sample: FreezeBreakerSample,
    evaluation: FreezeEvaluation,
  ): Promise<void> {
    this.cooldownUntilMs = this.now() + config.cooldownMs;
    // The windows restart after an incident: the next one needs fresh evidence.
    this.sustain = initialSustainState();

    const activeTasks = this.deps.listActiveTasks();
    const table = await this.deps.scanProcesses(config.scanWindowMs);

    // Protected: the server and its children (including the breaker's own
    // nvidia-smi), every live session root, and the agent directly under it.
    const protectedPids = new Set<number>();
    const selfPid = this.deps.selfPid ?? process.pid;
    for (const pid of subtreePids(selfPid, table)) protectedPids.add(pid);
    for (const task of activeTasks) {
      if (!task.sessionId) continue;
      let root: number | null = null;
      try {
        root = await this.deps.getSessionRootPid(task.sessionId);
      } catch {
        root = null;
      }
      if (root === null || root <= 1) continue;
      protectedPids.add(root);
      for (const p of table) if (p.ppid === root) protectedPids.add(p.pid);
    }

    const workloads = groupWorkloads(table, {
      activeTaskIds: new Set(activeTasks.map((t) => t.taskId)),
      protectedPids,
      protectPattern: config.protectPattern,
      isAgentService: isNonJobService,
    });
    const offender = selectOffender(workloads, evaluation.trips);

    let action: FreezeIncidentRecord['action'] = offender ? 'would_kill' : 'no_offender';
    let kill: { signalled: number[]; escalated: boolean } = { signalled: [], escalated: false };
    if (offender && config.mode === 'enforce') {
      kill = await this.killWorkload(offender, table, config.killGraceMs);
      action = kill.signalled.length > 0 ? 'killed' : 'skipped_pid_reused';
    }

    const record = this.buildRecord(config, sample, evaluation, action, offender, table, workloads);
    try {
      (this.deps.appendIncident ?? defaultAppendIncident)(config.incidentLogPath, record);
    } catch (err) {
      this.log.warn(`[freeze-breaker] could not write incident: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.lastIncident = record;
    const what = offender
      ? `${action} pid ${offender.rootPid} (task ${offender.taskId}): ${toSingleLine(offender.rootCommand, 120)}`
      : 'no attributable job to stop';
    this.log.warn(`[freeze-breaker] ${evaluation.trips.join(',')} — ${what}; incident ${record.id}`);

    if (action === 'killed' && offender) {
      const text = formatFreezeFeedback({
        incidentId: record.id,
        trips: evaluation.trips,
        measurements: evaluation.measurements,
        killed: {
          rootPid: offender.rootPid,
          rootCommand: toSingleLine(offender.rootCommand, 160),
          pidCount: kill.signalled.length,
          escalatedToSigkill: kill.escalated,
        },
        host: record.host,
        competitors: record.topConsumers
          .filter((c) => !offender.pids.includes(c.pid))
          .slice(0, 5)
          .map((c) => `${c.comm} (${Math.round((c.cpuTicksDelta / (config.scanWindowMs / 1000)))}% cpu${c.taskId ? '' : ', not a Kookr task'})`),
        incidentLogPath: config.incidentLogPath,
      });
      this.pending.set(offender.taskId, {
        taskId: offender.taskId,
        incidentId: record.id,
        text,
        expiresAtMs: this.now() + FEEDBACK_RETRY_WINDOW_MS,
      });
    }
  }

  /**
   * SIGTERM the workload's own processes (exactly `workload.pids`, which
   * `groupWorkloads` already filtered: a protected, untagged or other-task
   * descendant is never in it) that are still the same process, wait up to
   * `graceMs`, then SIGKILL the survivors. `signalled` is empty when the root
   * itself was gone or reused.
   */
  private async killWorkload(
    workload: FreezeWorkload,
    table: readonly FreezeProcess[],
    graceMs: number,
  ): Promise<{ signalled: number[]; escalated: boolean }> {
    const ticksByPid = new Map(table.map((p) => [p.pid, p.startTicks]));
    const sameProcess = (pid: number): boolean => {
      const expected = ticksByPid.get(pid);
      return expected !== undefined && this.deps.readStartTicks(pid) === expected;
    };
    if (!sameProcess(workload.rootPid)) return { signalled: [], escalated: false };
    const signalled: number[] = [];
    for (const pid of workload.pids) {
      if (pid <= 1) continue;
      if (!sameProcess(pid)) continue;
      try {
        this.deps.signal(pid, 'SIGTERM');
        signalled.push(pid);
      } catch {
        // Gone already.
      }
    }
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = this.now() + graceMs;
    while (this.now() < deadline && signalled.some(sameProcess)) {
      await sleep(250);
    }
    let escalated = false;
    for (const pid of signalled) {
      if (!sameProcess(pid)) continue;
      try {
        this.deps.signal(pid, 'SIGKILL');
        escalated = true;
      } catch {
        // Exited between the check and the signal.
      }
    }
    return { signalled, escalated };
  }

  private buildRecord(
    config: HostFreezeBreakerConfig,
    sample: FreezeBreakerSample,
    evaluation: FreezeEvaluation,
    action: FreezeIncidentRecord['action'],
    offender: FreezeWorkload | null,
    table: readonly FreezeProcess[],
    workloads: readonly FreezeWorkload[],
  ): FreezeIncidentRecord {
    const swapUsedKb = sample.swapTotalKb !== null && sample.swapFreeKb !== null ? sample.swapTotalKb - sample.swapFreeKb : null;
    return {
      schema: FREEZE_BREAKER_INCIDENT_SCHEMA,
      id: (this.deps.newId ?? randomUUID)(),
      at: new Date(this.now()).toISOString(),
      mode: config.mode,
      trips: evaluation.trips,
      warnings: evaluation.warnings,
      measurements: evaluation.measurements,
      host: {
        load1: sample.load1,
        cpuCount: sample.cpuCount,
        cpuSomePct: sample.cpuPsi?.someAvg10 ?? null,
        memoryFullPct: sample.memoryPsi?.fullAvg10 ?? null,
        ioFullPct: sample.ioPsi?.fullAvg10 ?? null,
        memAvailableMib: kib(sample.memAvailableKb),
        swapUsedMib: kib(swapUsedKb),
        eventLoopLagMs: sample.eventLoopLagMs === null ? null : Math.round(sample.eventLoopLagMs),
        gpuLastLatencyMs: sample.gpu?.lastLatencyMs ?? null,
        gpuStalledForMs: sample.gpu ? sample.gpu.stalledForMs : null,
        vramUsedMib: sample.gpu?.vramUsedMib ?? null,
        vramTotalMib: sample.gpu?.vramTotalMib ?? null,
      },
      action,
      offender: offender
        ? {
          taskId: offender.taskId,
          rootPid: offender.rootPid,
          rootCommand: toSingleLine(offender.rootCommand, 300),
          pidCount: offender.pids.length,
          cpuTicksDelta: offender.cpuTicksDelta,
          rssKb: offender.rssKb,
          usesGpu: offender.usesGpu,
        }
        : null,
      gpuCandidates: workloads
        .filter((w) => w.usesGpu)
        .sort((a, b) => b.rssKb - a.rssKb || b.cpuTicksDelta - a.cpuTicksDelta)
        .slice(0, 8)
        .map((w) => ({
          taskId: w.taskId,
          rootPid: w.rootPid,
          rootCommand: toSingleLine(w.rootCommand, 160),
          rssKb: w.rssKb,
          cpuTicksDelta: w.cpuTicksDelta,
        })),
      topConsumers: topCpuConsumers(table, 8),
    };
  }

  /** Type queued feedback into its task; keep what could not be typed until it expires. */
  private async flushFeedback(): Promise<void> {
    if (this.pending.size === 0) return;
    const sessions = new Map(this.deps.listActiveTasks().map((t) => [t.taskId, t.sessionId]));
    for (const [taskId, item] of [...this.pending]) {
      if (this.now() >= item.expiresAtMs) {
        this.pending.delete(taskId);
        this.log.warn(`[freeze-breaker] gave up telling task ${taskId} about incident ${item.incidentId}`);
        continue;
      }
      const sessionId = sessions.get(taskId);
      if (!sessionId) continue;
      let outcome: FreezeSendOutcome;
      try {
        outcome = await this.deps.sendLine(sessionId, item.text);
      } catch {
        outcome = 'failed';
      }
      if (outcome === 'sent') {
        this.pending.delete(taskId);
        this.log.info(`[freeze-breaker] told task ${taskId} about incident ${item.incidentId}`);
      } else if (outcome === 'failed') {
        // Ambiguous: part of the line may have been typed. Retrying could
        // type it twice, so stop here; the incident log keeps the details.
        this.pending.delete(taskId);
        this.log.warn(`[freeze-breaker] sending incident ${item.incidentId} to task ${taskId} failed; see the incident log`);
      }
      // `refused`: nothing was typed (the agent is on a dialog); retry next tick.
    }
  }
}
