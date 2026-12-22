import { resolve } from 'node:path';
import { isKillSwitchValue } from '../core/default-on-flag.js';
import {
  planAndPruneMaintenance,
  type MaintenancePruneResult,
} from '../core/maintenance-prune.js';
import { runRelayOrphanSweep } from './relay-orphan-sweep.js';

/** Config for the scheduled relay-orphan sweep (issue #1723). */
export interface RelayOrphanSweepScheduleConfig {
  /** Interval between sweeps, in hours. `<= 0` disables the timer entirely. */
  intervalHours: number;
  /** Test seam for the sweep core. */
  run?: typeof runRelayOrphanSweep;
}

/** Default min gap between emergency prune runs (issue #2344). */
export const DEFAULT_EMERGENCY_PRUNE_THROTTLE_MS = 60 * 60 * 1000;

type TaskRecordPruneOutcome = 'pruned' | 'snapshot_failed' | 'archive_failed' | 'failed';
type ArchiveCompactionOutcome = 'completed' | 'failed';

/** Latest completed attempt for one record-maintenance leg; counters are since boot. */
export interface MaintenancePruneLegHealthSnapshot<Outcome extends string> {
  lastRunAt: string | null;
  lastOutcome: Outcome | null;
  /** Fixed diagnostic text, never a raw exception that could contain secrets. */
  lastError: string | null;
  /** Cumulative failed attempts, retained when a later attempt succeeds. */
  failuresTotal: number;
}

const TASK_RECORD_PRUNE_ERRORS: Record<TaskRecordPruneOutcome, string | null> = {
  pruned: null,
  snapshot_failed: 'Task-record prune skipped: predelete snapshot failed',
  archive_failed: 'Task-record prune skipped: terminal-task archive failed',
  failed: 'Task-record prune failed',
};
const ARCHIVE_COMPACTION_ERRORS: Record<ArchiveCompactionOutcome, string | null> = {
  completed: null,
  failed: 'Terminal-task archive compaction failed',
};

/** Retain only a bounded outcome, independent of disk-reclaim accounting. */
class MaintenancePruneLegHealth<Outcome extends string> {
  private snapshot: MaintenancePruneLegHealthSnapshot<Outcome> = {
    lastRunAt: null,
    lastOutcome: null,
    lastError: null,
    failuresTotal: 0,
  };

  constructor(private readonly errors: Record<Outcome, string | null>) {}

  record(outcome: Outcome, at: string): void {
    const lastError = this.errors[outcome];
    this.snapshot = {
      lastRunAt: at,
      lastOutcome: outcome,
      lastError,
      failuresTotal: this.snapshot.failuresTotal + (lastError === null ? 0 : 1),
    };
  }

  getSnapshot(): MaintenancePruneLegHealthSnapshot<Outcome> {
    return { ...this.snapshot };
  }
}

/**
 * Scheduled-prune last-run tracker state (issue #2345). Always constructed at
 * bootstrap — even when intervalHours=0 — so health can report `enabled: false`.
 */
export interface MaintenancePruneScheduleHealthSnapshot {
  /** True when a positive interval is configured (timer will fire). */
  enabled: boolean;
  /** Configured interval in hours; `0` means disabled. */
  intervalHours: number;
  /** ISO timestamp of the last scheduled attempt (success or failure), or null. */
  lastRunAt: string | null;
  /** Bytes reclaimed by the last *successful* scheduled sweep, or null. */
  lastReclaimedBytes: number | null;
  /** Artifact count removed by the last *successful* scheduled sweep, or null. */
  lastRemovedCount: number | null;
  /** Error from the last failed scheduled disk sweep, or null after disk success. */
  lastError: string | null;
  /** Scheduled triggers coalesced into an already-running sweep, since boot. */
  scheduledPruneOverlapsTotal?: number;
  /** Scheduled task-record prune only; null outcome until its first completed attempt. */
  taskRecordPrune?: MaintenancePruneLegHealthSnapshot<TaskRecordPruneOutcome>;
  /**
   * Scheduled compaction callback outcome. `completed` means the callback resolved;
   * per-segment errors handled internally by the archive core are not counted here.
   */
  archiveCompaction?: MaintenancePruneLegHealthSnapshot<ArchiveCompactionOutcome>;
}

/**
 * In-memory last-run tracker for the opt-in scheduled data-directory prune.
 * Request path only reads {@link getSnapshot} — never re-runs a sweep.
 */
export class MaintenancePruneHealth {
  private lastRunAt: string | null = null;
  private lastReclaimedBytes: number | null = null;
  private lastRemovedCount: number | null = null;
  private lastError: string | null = null;
  private scheduledPruneOverlapsTotal = 0;
  private readonly taskRecordPrune = new MaintenancePruneLegHealth(TASK_RECORD_PRUNE_ERRORS);
  private readonly archiveCompaction = new MaintenancePruneLegHealth(ARCHIVE_COMPACTION_ERRORS);

  constructor(
    private readonly intervalHours: number,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  recordSuccess(result: Pick<MaintenancePruneResult, 'reclaimedBytes' | 'removed'>): void {
    this.lastRunAt = this.nowIso();
    this.lastReclaimedBytes = result.reclaimedBytes;
    this.lastRemovedCount = result.removed.length;
    this.lastError = null;
  }

  recordFailure(err: unknown): void {
    this.lastRunAt = this.nowIso();
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  recordOverlap(): void {
    this.scheduledPruneOverlapsTotal += 1;
  }

  recordTaskRecordPrune(outcome: TaskRecordPruneOutcome): void {
    this.taskRecordPrune.record(outcome, this.nowIso());
  }

  recordArchiveCompaction(outcome: ArchiveCompactionOutcome): void {
    this.archiveCompaction.record(outcome, this.nowIso());
  }

  getSnapshot(): MaintenancePruneScheduleHealthSnapshot {
    return {
      enabled: this.intervalHours > 0,
      intervalHours: this.intervalHours,
      lastRunAt: this.lastRunAt,
      lastReclaimedBytes: this.lastReclaimedBytes,
      lastRemovedCount: this.lastRemovedCount,
      lastError: this.lastError,
      scheduledPruneOverlapsTotal: this.scheduledPruneOverlapsTotal,
      taskRecordPrune: this.taskRecordPrune.getSnapshot(),
      archiveCompaction: this.archiveCompaction.getSnapshot(),
    };
  }
}

export interface MaintenancePruneScheduleConfig {
  /** Absolute path to the Kookr data directory to sweep. */
  dataDir: string;
  /** Interval between sweeps, in hours. `<= 0` disables the timer entirely. */
  intervalHours: number;
  /** Age threshold forwarded to the prune core. Defaults to the core's default. */
  maxAgeDays?: number;
  /** Keep-last-K protection for playbook-state runs, forwarded to the core. */
  playbookStateKeepLast?: number;
  /** Test seam for the prune core. */
  run?: typeof planAndPruneMaintenance;
  /** Injectable clock forwarded to the prune core (tests). */
  now?: () => number;
  /**
   * Optional schedule health tracker updated after each scheduled attempt
   * (issue #2345). Bootstrap always wires one so GET `/api/health` can project
   * enabled/last-run state. Emergency path may share the same prune config but
   * does not write schedule last-run fields (those stay on the interval timer).
   */
  health?: Pick<MaintenancePruneHealth, 'recordSuccess' | 'recordFailure'>
    & Partial<Pick<MaintenancePruneHealth, 'recordTaskRecordPrune' | 'recordArchiveCompaction' | 'recordOverlap'>>;
  /**
   * Aged terminal task-record pruning (issue #1526 Phase C / C2). Wired at
   * bootstrap to `pruneAgedTaskRecords` over the live TaskStore/Monitor so
   * the in-memory record map — and, via the next periodic save, `tasks.json`
   * — sheds terminal tasks older than the retention window on the same
   * maintenance tick as the disk sweep. Optional so existing wirings and
   * tests are unchanged.
   */
  pruneTaskRecords?: () => Promise<{
    outcome: 'pruned' | 'snapshot_failed' | 'archive_failed';
    prunedTaskIds: string[];
    remainingTasks: number;
    maxAgeDays: number;
  }>;
  /** Fired after ≥1 record was pruned — bootstrap broadcasts a fresh snapshot. */
  onTaskRecordsPruned?: (result: { prunedTaskIds: string[]; remainingTasks: number }) => void;
  /**
   * Compact the durable terminal-task archive (issue #2765): apply the
   * retention horizon (whole-segment age deletes) and collapse duplicate task
   * ids. Run every sweep regardless of the prune outcome so retention advances
   * even on quiet ticks. Exceptions escaping the callback are logged and cached
   * in health, never fatal.
   */
  compactTaskArchive?: () => Promise<void>;
  /**
   * Durable transcript capture (RFC rfc-durable-transcript-capture, Phase 2):
   * when wired (capture opt-in enabled), run the backstop capture sweep and the
   * transcript retention sweep. Invoked BEFORE the prune step so a terminal
   * task's conversation is captured before its hot record can age out.
   * Best-effort — exceptions are logged, never fatal, and never block prune.
   */
  captureTranscripts?: () => Promise<void>;
  /**
   * Payload-diet observability (issue #1526 Phase C / C2): when wired, one
   * stats line is logged after every sweep so operators can watch the diet
   * working. Bootstrap also logs the same line once at boot.
   */
  getPayloadDietStats?: () => PayloadDietStats;
}

/**
 * Combined maintenance-prune health for GET `/api/health.maintenancePrune`
 * (issues #2344 emergency + #2345 schedule). Schedule fields satisfy the
 * #2345 AC; emergency fields keep the disk-critical edge counters.
 *
 * `lastReclaimedBytes` / `lastRemovedCount` / `lastRunAt` / `lastError` are
 * the *scheduled* leg. Emergency reclaim is `lastEmergencyReclaimedBytes`.
 */
export interface MaintenancePruneHealthSnapshot extends MaintenancePruneScheduleHealthSnapshot {
  /** Emergency triggers coalesced into an already-running sweep, since boot. */
  emergencyPruneOverlapsTotal?: number;
  /** Emergency record-maintenance outcomes never overwrite scheduled outcomes. */
  emergencyTaskRecordPrune?: MaintenancePruneLegHealthSnapshot<TaskRecordPruneOutcome>;
  emergencyArchiveCompaction?: MaintenancePruneLegHealthSnapshot<ArchiveCompactionOutcome>;
  emergencyPruneTriggeredTotal: number;
  lastEmergencyPruneAt: string | null;
  /** Bytes reclaimed by the last successful *emergency* sweep, or null. */
  lastEmergencyReclaimedBytes: number | null;
  /** Error message from the last failed *emergency* sweep, or null after success. */
  lastEmergencyPruneError: string | null;
  /**
   * Consecutive successful emergency sweeps that reclaimed 0 bytes while the
   * data directory stayed disk-critical (issue #3110). An ineffective reclaim:
   * the sweep ran and succeeded but freed nothing on a still-critical disk.
   * Resets on an effective (>0) reclaim or when the disk leaves critical.
   */
  consecutiveEmergencyPrunesReclaimedZeroWhileCritical: number;
  /**
   * True when the most recent emergency outcome was an ineffective reclaim
   * (issue #3110): reclaimed 0 bytes while still disk-critical. Mirrors
   * `consecutiveEmergencyPrunesReclaimedZeroWhileCritical > 0`.
   */
  emergencyPruneReclaimedZeroWhileCritical: boolean;
  /** Configured min gap between emergency runs (ms). */
  throttleMs: number;
}

/**
 * Emergency-only counters retained on the controller (issue #2344).
 * Composed with schedule state via {@link composeMaintenancePruneHealth}.
 */
export interface EmergencyMaintenancePruneHealthSnapshot {
  /** Coalesced triggers do not count as attempts or consume the throttle window. */
  emergencyPruneOverlapsTotal?: number;
  emergencyTaskRecordPrune?: MaintenancePruneLegHealthSnapshot<TaskRecordPruneOutcome>;
  emergencyArchiveCompaction?: MaintenancePruneLegHealthSnapshot<ArchiveCompactionOutcome>;
  emergencyPruneTriggeredTotal: number;
  lastEmergencyPruneAt: string | null;
  lastEmergencyReclaimedBytes: number | null;
  /** Error message from the last failed *emergency* sweep, or null after success. */
  lastEmergencyPruneError: string | null;
  /**
   * Consecutive successful emergency sweeps that reclaimed 0 bytes while the
   * disk stayed critical (issue #3110). Resets on an effective (>0) reclaim or
   * when the disk leaves critical.
   */
  consecutiveEmergencyPrunesReclaimedZeroWhileCritical: number;
  /** True when the last emergency outcome was reclaimed-0-while-critical (#3110). */
  emergencyPruneReclaimedZeroWhileCritical: boolean;
  /** Configured min gap between emergency runs (ms). */
  throttleMs: number;
}

/** Compose schedule + emergency snapshots into the /api/health wire shape. */
export function composeMaintenancePruneHealth(
  schedule: MaintenancePruneScheduleHealthSnapshot,
  emergency: EmergencyMaintenancePruneHealthSnapshot,
): MaintenancePruneHealthSnapshot {
  return {
    ...schedule,
    emergencyPruneOverlapsTotal: emergency.emergencyPruneOverlapsTotal,
    emergencyTaskRecordPrune: emergency.emergencyTaskRecordPrune,
    emergencyArchiveCompaction: emergency.emergencyArchiveCompaction,
    emergencyPruneTriggeredTotal: emergency.emergencyPruneTriggeredTotal,
    lastEmergencyPruneAt: emergency.lastEmergencyPruneAt,
    lastEmergencyReclaimedBytes: emergency.lastEmergencyReclaimedBytes,
    lastEmergencyPruneError: emergency.lastEmergencyPruneError,
    consecutiveEmergencyPrunesReclaimedZeroWhileCritical:
      emergency.consecutiveEmergencyPrunesReclaimedZeroWhileCritical,
    emergencyPruneReclaimedZeroWhileCritical:
      emergency.emergencyPruneReclaimedZeroWhileCritical,
    throttleMs: emergency.throttleMs,
  };
}

export type EmergencyPruneOutcome = 'ran' | 'throttled' | 'in_flight' | 'failed';

export interface EmergencyMaintenancePruneControllerOptions {
  /**
   * Prune config reused by the emergency path. `intervalHours` is ignored —
   * emergency runs are edge-triggered, not interval-scheduled.
   */
  pruneConfig: MaintenancePruneScheduleConfig;
  /**
   * Min gap between emergency runs. Defaults to
   * {@link DEFAULT_EMERGENCY_PRUNE_THROTTLE_MS} (1 hour).
   */
  throttleMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /**
   * Reports whether the data directory is *still* disk-critical at the moment a
   * sweep finishes (issue #3110). Wired from `index.ts` as
   * `() => diskAdmissionTracker.isCritical()`. Used only to classify a 0-byte
   * successful sweep as ineffective (reclaimed nothing while still critical) vs.
   * a benign 0-byte sweep on a recovered disk. When omitted the controller
   * cannot know the disk state and never flags an ineffective reclaim.
   */
  isDiskStillCritical?: () => boolean;
}

/**
 * Edge-triggered, rate-limited emergency data-directory prune (issue #2344).
 *
 * When disk-critical launch admission first engages, call
 * {@link EmergencyMaintenancePruneController.maybeRunOnDiskCriticalEdge} once.
 * At most one sweep runs per throttle window so a sustained critical state
 * cannot thrash the disk. Shares sweep ownership and the disk + optional
 * task-record legs with the opt-in schedule.
 *
 * Never blocks the launch path: production wiring fire-and-forgets the
 * promise. Failures are logged inside the shared prune runner.
 */
export class EmergencyMaintenancePruneController {
  private readonly throttleMs: number;
  private readonly now: () => number;
  private emergencyPruneTriggeredTotal = 0;
  private emergencyPruneOverlapsTotal = 0;
  private lastEmergencyPruneAt: string | null = null;
  private lastReclaimedBytes: number | null = null;
  /** Message from the last failed emergency sweep, or null after success (issue #3078). */
  private lastEmergencyPruneError: string | null = null;
  /**
   * Consecutive successful sweeps that reclaimed 0 bytes while still disk-critical
   * (issue #3110). Reset on an effective (>0) reclaim or when the disk recovers.
   */
  private consecutiveReclaimedZeroWhileCritical = 0;
  /** Epoch-ms of the last started run, or `null` before the first. */
  private lastRunStartedAtMs: number | null = null;
  private inFlight = false;
  private readonly taskRecordPrune = new MaintenancePruneLegHealth(TASK_RECORD_PRUNE_ERRORS);
  private readonly archiveCompaction = new MaintenancePruneLegHealth(ARCHIVE_COMPACTION_ERRORS);

  constructor(private readonly options: EmergencyMaintenancePruneControllerOptions) {
    this.throttleMs = Math.max(
      0,
      Math.floor(options.throttleMs ?? DEFAULT_EMERGENCY_PRUNE_THROTTLE_MS),
    );
    this.now = options.now ?? Date.now;
  }

  getHealthSnapshot(): EmergencyMaintenancePruneHealthSnapshot {
    return {
      emergencyTaskRecordPrune: this.taskRecordPrune.getSnapshot(),
      emergencyArchiveCompaction: this.archiveCompaction.getSnapshot(),
      emergencyPruneTriggeredTotal: this.emergencyPruneTriggeredTotal,
      emergencyPruneOverlapsTotal: this.emergencyPruneOverlapsTotal,
      lastEmergencyPruneAt: this.lastEmergencyPruneAt,
      lastEmergencyReclaimedBytes: this.lastReclaimedBytes,
      lastEmergencyPruneError: this.lastEmergencyPruneError,
      consecutiveEmergencyPrunesReclaimedZeroWhileCritical:
        this.consecutiveReclaimedZeroWhileCritical,
      emergencyPruneReclaimedZeroWhileCritical:
        this.consecutiveReclaimedZeroWhileCritical > 0,
      throttleMs: this.throttleMs,
    };
  }

  /**
   * Attempt one emergency prune for a disk-critical edge. Safe to call on
   * every edge (and even on non-edges) — throttle / in-flight gates drop
   * redundant invocations. Awaits the sweep for tests; production should
   * `void` the promise so admission never waits on reclaim.
   */
  async maybeRunOnDiskCriticalEdge(): Promise<EmergencyPruneOutcome> {
    if (this.inFlight) {
      this.emergencyPruneOverlapsTotal += 1;
      return 'in_flight';
    }
    const nowMs = this.now();
    if (
      this.lastRunStartedAtMs != null
      && this.throttleMs > 0
      && nowMs - this.lastRunStartedAtMs < this.throttleMs
    ) {
      return 'throttled';
    }

    this.inFlight = true;

    try {
      // Strip the schedule health tracker so emergency reclaims do not overwrite
      // the interval timer's lastRunAt / lastReclaimedBytes (issue #2345). Wire a
      // capture-only shim in its place so the shared runner surfaces the failure
      // message on the emergency leg (issue #3078): recordSuccess clears the error
      // and recordFailure records its message, without touching any schedule field.
      const { health: _scheduleHealth, ...restConfig } = this.options.pruneConfig;
      const emergencyConfig: MaintenancePruneScheduleConfig = {
        ...restConfig,
        health: {
          recordSuccess: () => {
            this.lastEmergencyPruneError = null;
          },
          recordFailure: (err) => {
            this.lastEmergencyPruneError = err instanceof Error ? err.message : String(err);
          },
          recordTaskRecordPrune: (outcome) => {
            this.taskRecordPrune.record(outcome, new Date(this.now()).toISOString());
          },
          recordArchiveCompaction: (outcome) => {
            this.archiveCompaction.record(outcome, new Date(this.now()).toISOString());
          },
        },
      };
      const sweep = tryStartMaintenancePrune(emergencyConfig);
      if (!sweep) {
        this.emergencyPruneOverlapsTotal += 1;
        return 'in_flight';
      }
      this.lastRunStartedAtMs = nowMs;
      this.emergencyPruneTriggeredTotal += 1;
      this.lastEmergencyPruneAt = new Date(nowMs).toISOString();
      console.log(
        `[maintenance-prune] emergency sweep triggered by data-directory disk-critical ` +
          `(total=${this.emergencyPruneTriggeredTotal}, throttleMs=${this.throttleMs})`,
      );
      const result = await sweep;
      if (result) {
        this.lastReclaimedBytes = result.reclaimedBytes;
        this.recordReclaimEffectiveness(result.reclaimedBytes);
        return 'ran';
      }
      // Failed attempt (the runner caught the throw and recorded the message via
      // the shim): do not leave a prior success's reclaim figure as if it belonged
      // to this run (health couples lastAt with lastEmergencyReclaimedBytes).
      this.lastReclaimedBytes = null;
      return 'failed';
    } catch (err) {
      // The shared runner already catches; this is belt-and-braces.
      console.error('[maintenance-prune] emergency sweep failed:', err);
      this.lastReclaimedBytes = null;
      this.lastEmergencyPruneError = err instanceof Error ? err.message : String(err);
      return 'failed';
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Reset the reclaimed-0-while-critical streak when the data directory leaves
   * disk-critical (issue #3110). Wired from `index.ts` to the true→false disk
   * admission edge, symmetric with the false→true edge that fires a sweep. This
   * makes the ineffective-reclaim signal clear promptly on recovery instead of
   * latching until the next critical edge happens to run a sweep — otherwise the
   * boolean could read `true` while the disk is already healthy, contradicting
   * the field contract and acceptance criterion.
   */
  noteDiskLeftCritical(): void {
    this.consecutiveReclaimedZeroWhileCritical = 0;
  }

  /**
   * Classify a *successful* sweep's reclaim (issue #3110). An emergency sweep
   * only removes aged/terminal artifacts, so a genuinely full disk with none of
   * those yields a 0-byte "success" that looks healthy while the disk stays
   * critical — the exact operator-less disk-full failure this counter surfaces.
   *
   * - `reclaimedBytes > 0`: effective reclaim → reset the streak.
   * - `reclaimedBytes === 0` and disk still critical → increment the streak.
   * - `reclaimedBytes === 0` and disk not critical (or state unknown) → reset:
   *   a benign 0-byte sweep on a recovered disk is not an ineffective reclaim.
   */
  private recordReclaimEffectiveness(reclaimedBytes: number): void {
    if (reclaimedBytes > 0) {
      this.consecutiveReclaimedZeroWhileCritical = 0;
      return;
    }
    const stillCritical = this.options.isDiskStillCritical?.() ?? false;
    if (!stillCritical) {
      this.consecutiveReclaimedZeroWhileCritical = 0;
      return;
    }
    this.consecutiveReclaimedZeroWhileCritical += 1;
    console.warn(
      `[maintenance-prune] emergency sweep reclaimed 0 byte(s) while data directory ` +
        `is still disk-critical (consecutive=${this.consecutiveReclaimedZeroWhileCritical}); ` +
        `no aged/terminal artifacts to remove — disk may be genuinely full`,
    );
  }
}

/**
 * Resolve the emergency-prune throttle (ms) from the environment.
 * Default 1 hour; `0` disables the throttle (every edge may run — tests only).
 * Invalid / blank values fall back to the default.
 */
export function resolveEmergencyPruneThrottleMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.KOOKR_EMERGENCY_PRUNE_THROTTLE_MS?.trim();
  if (!raw) return DEFAULT_EMERGENCY_PRUNE_THROTTLE_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_EMERGENCY_PRUNE_THROTTLE_MS;
  return Math.floor(value);
}

/** Snapshot of the payload-diet health counters (issue #1526 Phase C / C2). */
export interface PayloadDietStats {
  /** Task records currently tracked in the store (the `/api/health` `agents` count). */
  trackedTasks: number;
  /** Of which in terminal status. */
  terminalTasks: number;
  /** Serialized bytes of the most recent `all`-scope snapshot broadcast, or null before the first. */
  lastSnapshotBytes: number | null;
}

/** One-line operator-facing payload-diet stats record. */
export function formatPayloadDietLogLine(stats: PayloadDietStats): string {
  const snapshot = stats.lastSnapshotBytes === null
    ? 'none yet'
    : `${stats.lastSnapshotBytes} bytes`;
  return (
    `[payload-diet] tracked task records=${stats.trackedTasks} `
    + `(terminal=${stats.terminalTasks}); last snapshot broadcast=${snapshot}`
  );
}

/** Scheduled-prune interval when `KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS` is unset (issue #3937). */
export const DEFAULT_MAINTENANCE_PRUNE_INTERVAL_HOURS = 24;

/** Resolve the scheduled-prune interval (hours) from the environment.
 *  On by default (issue #3937): unset or empty means every
 *  {@link DEFAULT_MAINTENANCE_PRUNE_INTERVAL_HOURS} hours. Returns 0 (off) for
 *  the kill switch (`0` / `false` / `off` / `no`) and for a non-numeric or
 *  non-positive value. */
export function resolveMaintenancePruneIntervalHours(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS?.trim();
  if (!raw) return DEFAULT_MAINTENANCE_PRUNE_INTERVAL_HOURS;
  if (isKillSwitchValue(raw)) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/**
 * Run one scheduled maintenance prune. Errors are caught and logged — a failed
 * sweep must never bubble into the interval callback and crash the process.
 * Returns the result, or `null` on failure or overlap. A coalesced trigger only
 * increments the overlap counter; it never records another sweep's outcome.
 */
export async function runScheduledMaintenancePrune(
  config: MaintenancePruneScheduleConfig,
): Promise<MaintenancePruneResult | null> {
  const sweep = tryStartMaintenancePrune(config);
  if (!sweep) {
    config.health?.recordOverlap?.();
    return null;
  }
  return sweep;
}

// Configs are copied for emergency health attribution, so ownership must follow
// the directory, not config identity. Entries live only until the entire sweep
// settles, including task-record pruning and archive compaction after disk failure.
const maintenancePruneOwners = new Set<string>();

/**
 * Run `fn` only if no scheduled, emergency, or manual maintenance sweep is
 * currently executing for `dataDir`. Returns `{ acquired: false }` on overlap
 * without running `fn`; releases the lock in `finally` even if `fn` throws.
 */
export async function runWithMaintenancePruneLock<T>(
  dataDir: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const key = resolve(dataDir);
  if (maintenancePruneOwners.has(key)) return { acquired: false };
  maintenancePruneOwners.add(key);
  try {
    return { acquired: true, value: await fn() };
  } finally {
    maintenancePruneOwners.delete(key);
  }
}

function tryStartMaintenancePrune(
  config: MaintenancePruneScheduleConfig,
): Promise<MaintenancePruneResult | null> | null {
  const key = resolve(config.dataDir);
  if (maintenancePruneOwners.has(key)) return null;
  maintenancePruneOwners.add(key);
  return runMaintenancePrune(config).finally(() => {
    maintenancePruneOwners.delete(key);
  });
}

async function runMaintenancePrune(
  config: MaintenancePruneScheduleConfig,
): Promise<MaintenancePruneResult | null> {
  try {
    const run = config.run ?? planAndPruneMaintenance;
    const result = await run({
      dataDir: config.dataDir,
      maxAgeDays: config.maxAgeDays,
      playbookStateKeepLast: config.playbookStateKeepLast,
      dryRun: false,
      ...(config.now ? { now: config.now } : {}),
    });
    const warn = result.warnings.length > 0 ? `; ${result.warnings.length} warning(s)` : '';
    console.log(
      `[maintenance-prune] scheduled sweep reclaimed ${result.reclaimedBytes} byte(s) ` +
        `across ${result.removed.length} artifact(s)${warn}`,
    );
    config.health?.recordSuccess(result);
    await runScheduledTaskRecordPrune(config);
    return result;
  } catch (err) {
    // Non-fatal: log and keep the server running.
    console.error('[maintenance-prune] scheduled sweep failed:', err);
    config.health?.recordFailure(err);
    await runScheduledTaskRecordPrune(config);
    return null;
  }
}

/**
 * Run one scheduled relay-orphan sweep (issue #1723). Errors are caught and
 * logged so a failed sweep can never bubble into the interval callback and
 * crash the process.
 */
export async function runScheduledRelayOrphanSweep(
  config: RelayOrphanSweepScheduleConfig,
): Promise<void> {
  try {
    const run = config.run ?? runRelayOrphanSweep;
    await run({ excludePids: new Set([process.pid]) });
  } catch (err) {
    // Non-fatal: log and keep the server running.
    console.error('[relay-orphan-sweep] scheduled sweep failed:', err);
  }
}

/**
 * Aged terminal task-record prune leg of the scheduled maintenance sweep
 * (issue #1526 Phase C / C2). Isolated from the disk sweep so either leg
 * failing never suppresses the other; always finishes with the payload-diet
 * stats line when the stats provider is wired.
 */
async function runScheduledTaskRecordPrune(config: MaintenancePruneScheduleConfig): Promise<void> {
  // Capture transcripts BEFORE prune so a terminal task's conversation is
  // durably captured before its hot record can age out this same tick.
  if (config.captureTranscripts) {
    try {
      await config.captureTranscripts();
    } catch (err) {
      console.error('[maintenance-prune] transcript capture sweep failed:', err);
    }
  }
  if (config.pruneTaskRecords) {
    try {
      const result = await config.pruneTaskRecords();
      if (result.outcome === 'snapshot_failed') {
        console.error('[maintenance-prune] task-record prune skipped: predelete snapshot failed');
      } else if (result.outcome === 'archive_failed') {
        console.error('[maintenance-prune] task-record prune skipped: terminal-task archive failed');
      } else {
        console.log(
          `[maintenance-prune] task-record prune removed ${result.prunedTaskIds.length} aged ` +
            `terminal task record(s) (> ${result.maxAgeDays}d); ${result.remainingTasks} remain`,
        );
        if (result.prunedTaskIds.length > 0) config.onTaskRecordsPruned?.(result);
      }
      config.health?.recordTaskRecordPrune?.(result.outcome);
    } catch (err) {
      console.error('[maintenance-prune] task-record prune failed:', err);
      config.health?.recordTaskRecordPrune?.('failed');
    }
  }
  if (config.compactTaskArchive) {
    try {
      await config.compactTaskArchive();
      config.health?.recordArchiveCompaction?.('completed');
    } catch (err) {
      console.error('[maintenance-prune] terminal-task archive compaction failed:', err);
      config.health?.recordArchiveCompaction?.('failed');
    }
  }
  if (config.getPayloadDietStats) {
    try {
      console.log(formatPayloadDietLogLine(config.getPayloadDietStats()));
    } catch (err) {
      console.warn('[payload-diet] failed to compute stats line:', err);
    }
  }
}
