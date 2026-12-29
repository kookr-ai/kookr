import { canonicalizeAnomalyTypeKey } from '../shared/contracts/anomalies.js';
import type { AnomalyType } from './types.js';

export const SUPPRESSION_REASONS = [
  'subagent_running',
  'systemic_hook_stall',
  'snooze_false_positive',
  'os_job_running',
] as const;

export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const WRITTEN_AT_MS_REJECT_REASONS = ['invalid', 'future_skew'] as const;

export type WrittenAtMsRejectReason = (typeof WRITTEN_AT_MS_REJECT_REASONS)[number];

export const REPLAY_CHILD_SEED_SKIP_REASONS = ['missing_ts', 'expired', 'max_expired'] as const;

export type ReplayChildSeedSkipReason = (typeof REPLAY_CHILD_SEED_SKIP_REASONS)[number];

export const STALE_BACKOFF_BUMP_REASONS = ['autonomous_recovery', 'operator_fp'] as const;

export type StaleBackoffBumpReason = (typeof STALE_BACKOFF_BUMP_REASONS)[number];

/**
 * Configuration surface for the anomaly detector. Kept in this module alongside
 * the detection-stats counters so callers that only touch configuration/telemetry
 * (diagnostics routes, ws.ts feedback path, monitor wiring) do not pull the full
 * detection code graph.
 */
export interface AnomalyDetectorConfig {
  repeatedErrorThreshold: number; // default: 3
  windowSize: number; // how many recent events to analyze
}

/** Per-detector-type telemetry: how often checked vs how often fired, plus user feedback. */
export interface DetectionStats {
  checks: Record<AnomalyType, number>;
  fires: Record<AnomalyType, number>;
  falsePositives: Record<AnomalyType, number>;
  /**
   * User-reported missed findings: agent was shown as healthy but the user
   * had to intervene. Bucketed by the suspectedType the user picked; if the
   * user did not name a type, the report is not counted here (still persisted
   * in the supervisor-feedback case log).
   */
  falseNegatives: Record<AnomalyType, number>;
  /** Anomalies returned null at the suppression layer (e.g. needs_input while subagents running). */
  suppressed: Record<AnomalyType, number>;
  /** Suppressed anomalies split by bounded reason for post-hoc diagnostics. */
  suppressionReasons: Record<AnomalyType, Record<SuppressionReason, number>>;
  /** Outstanding subagent entries dropped at session/agent end (lost SubagentStop). */
  subagentOrphans: number;
  /** Split orphan counters (aggregate `subagentOrphans` kept for backward compat). */
  subagentHookOrphans: number;
  childStreamOrphans: number;
  /** Distinct sessions that ended with at least one orphan — correct denominator for orphan-rate. */
  subagentSessionsWithOrphans: number;
  /** Outstanding subagent entries dropped by the lazy TTL eviction. */
  subagentTtlEvictions: number;
  /** Split TTL eviction counters (aggregate `subagentTtlEvictions` kept for backward compat). */
  subagentHookTtlEvictions: number;
  childStreamIdleTtlEvictions: number;
  childStreamMaxTtlEvictions: number;
  /** Replayed hook writer timestamps rejected by consumers (no forward-skew clamping). */
  writtenAtMsRejected: Record<WrittenAtMsRejectReason, number>;
  /** Replayed child-stream hooks skipped when seeding leases. */
  replayChildSeedSkipped: Record<ReplayChildSeedSkipReason, number>;
  /** Duplicate file/HTTP hits skipped directly via replayedFromLedger pins. */
  replayDedupPinnedSkips: number;
  /** Bounded stale backoff bumps split by autonomous recovery vs operator FP. */
  staleBackoffBumpsByReason: Record<StaleBackoffBumpReason, number>;
  staleBackoffDecays: number;
  staleBackoffResets: number;
}

const ZERO_COUNTS: Record<AnomalyType, number> = {
  needs_input: 0,
  permission_blocked: 0,
  repeated_error: 0,
  merge_conflict: 0,
  stale_agent: 0,
  hook_disconnected: 0,
  hook_missing: 0,
  hook_parse_degraded: 0,
  backend_unreachable: 0,
  api_error: 0,
  budget_exceeded: 0,
};

const ZERO_SUPPRESSION_REASON_COUNTS: Record<SuppressionReason, number> = {
  subagent_running: 0,
  systemic_hook_stall: 0,
  snooze_false_positive: 0,
  os_job_running: 0,
};

const ZERO_WRITTEN_AT_MS_REJECT_COUNTS: Record<WrittenAtMsRejectReason, number> = {
  invalid: 0,
  future_skew: 0,
};

const ZERO_REPLAY_CHILD_SEED_SKIP_COUNTS: Record<ReplayChildSeedSkipReason, number> = {
  missing_ts: 0,
  expired: 0,
  max_expired: 0,
};

const ZERO_STALE_BACKOFF_BUMP_COUNTS: Record<StaleBackoffBumpReason, number> = {
  autonomous_recovery: 0,
  operator_fp: 0,
};

function createZeroSuppressionReasons(): Record<AnomalyType, Record<SuppressionReason, number>> {
  return Object.fromEntries(
    Object.keys(ZERO_COUNTS).map((type) => [type, { ...ZERO_SUPPRESSION_REASON_COUNTS }]),
  ) as Record<AnomalyType, Record<SuppressionReason, number>>;
}

/**
 * Map deprecated anomaly-type keys onto the canonical key and sum counts when
 * both the alias and the canonical form appear in a persisted snapshot.
 */
function foldAnomalyTypeCounts(incoming: Record<string, unknown>): Record<string, number> {
  const folded: Record<string, number> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
    const key = canonicalizeAnomalyTypeKey(rawKey);
    folded[key] = (folded[key] ?? 0) + value;
  }
  return folded;
}

function foldSuppressionReasons(
  incoming: Record<string, unknown>,
): Record<string, Record<string, number>> {
  const folded: Record<string, Record<string, number>> = {};
  for (const [rawKey, byReason] of Object.entries(incoming)) {
    if (!byReason || typeof byReason !== 'object') continue;
    const key = canonicalizeAnomalyTypeKey(rawKey);
    const target = folded[key] ?? (folded[key] = {});
    for (const [reason, value] of Object.entries(byReason as Record<string, unknown>)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
      target[reason] = (target[reason] ?? 0) + value;
    }
  }
  return folded;
}

const stats: DetectionStats = {
  checks: { ...ZERO_COUNTS },
  fires: { ...ZERO_COUNTS },
  falsePositives: { ...ZERO_COUNTS },
  falseNegatives: { ...ZERO_COUNTS },
  suppressed: { ...ZERO_COUNTS },
  suppressionReasons: createZeroSuppressionReasons(),
  subagentOrphans: 0,
  subagentHookOrphans: 0,
  childStreamOrphans: 0,
  subagentSessionsWithOrphans: 0,
  subagentTtlEvictions: 0,
  subagentHookTtlEvictions: 0,
  childStreamIdleTtlEvictions: 0,
  childStreamMaxTtlEvictions: 0,
  writtenAtMsRejected: { ...ZERO_WRITTEN_AT_MS_REJECT_COUNTS },
  replayChildSeedSkipped: { ...ZERO_REPLAY_CHILD_SEED_SKIP_COUNTS },
  replayDedupPinnedSkips: 0,
  staleBackoffBumpsByReason: { ...ZERO_STALE_BACKOFF_BUMP_COUNTS },
  staleBackoffDecays: 0,
  staleBackoffResets: 0,
};

/** Get cumulative detection telemetry (checks performed vs anomalies fired per type). */
export function getDetectionStats(): DetectionStats {
  return {
    checks: { ...stats.checks },
    fires: { ...stats.fires },
    falsePositives: { ...stats.falsePositives },
    falseNegatives: { ...stats.falseNegatives },
    suppressed: { ...stats.suppressed },
    suppressionReasons: Object.fromEntries(
      Object.entries(stats.suppressionReasons).map(([type, reasons]) => [type, { ...reasons }]),
    ) as Record<AnomalyType, Record<SuppressionReason, number>>,
    subagentOrphans: stats.subagentOrphans,
    subagentHookOrphans: stats.subagentHookOrphans,
    childStreamOrphans: stats.childStreamOrphans,
    subagentSessionsWithOrphans: stats.subagentSessionsWithOrphans,
    subagentTtlEvictions: stats.subagentTtlEvictions,
    subagentHookTtlEvictions: stats.subagentHookTtlEvictions,
    childStreamIdleTtlEvictions: stats.childStreamIdleTtlEvictions,
    childStreamMaxTtlEvictions: stats.childStreamMaxTtlEvictions,
    writtenAtMsRejected: { ...stats.writtenAtMsRejected },
    replayChildSeedSkipped: { ...stats.replayChildSeedSkipped },
    replayDedupPinnedSkips: stats.replayDedupPinnedSkips,
    staleBackoffBumpsByReason: { ...stats.staleBackoffBumpsByReason },
    staleBackoffDecays: stats.staleBackoffDecays,
    staleBackoffResets: stats.staleBackoffResets,
  };
}

/** Record a user-reported false positive for a detector type. */
export function recordFalsePositive(type: AnomalyType): void {
  stats.falsePositives[type]++;
}

/**
 * Record a user-reported missed finding for a detector type. The agent was
 * shown as healthy but the user had to intervene; the user identified what
 * kind of finding should have surfaced.
 */
export function recordFalseNegative(type: AnomalyType): void {
  stats.falseNegatives[type]++;
}

/** Record a suppressed anomaly (returned null at the suppression layer). */
export function recordSuppression(type: AnomalyType, reason: SuppressionReason): void {
  stats.suppressed[type]++;
  stats.suppressionReasons[type][reason]++;
}

/** Record a session ending with outstanding subagents. Pass distinct session count separately. */
export function recordSubagentOrphans(
  orphanCount: number,
  sessionsAffected: number,
  breakdown?: { subagentHook?: number; childStream?: number },
): void {
  stats.subagentOrphans += orphanCount;
  stats.subagentSessionsWithOrphans += sessionsAffected;
  if (breakdown) {
    stats.subagentHookOrphans += breakdown.subagentHook ?? 0;
    stats.childStreamOrphans += breakdown.childStream ?? 0;
  } else {
    stats.subagentHookOrphans += orphanCount;
  }
}

/** Record a TTL-driven eviction of stale outstanding subagents. */
export function recordSubagentTtlEviction(
  count: number,
  breakdown?: { subagentHook?: number; childStreamIdle?: number; childStreamMax?: number },
): void {
  stats.subagentTtlEvictions += count;
  if (breakdown) {
    stats.subagentHookTtlEvictions += breakdown.subagentHook ?? 0;
    stats.childStreamIdleTtlEvictions += breakdown.childStreamIdle ?? 0;
    stats.childStreamMaxTtlEvictions += breakdown.childStreamMax ?? 0;
  } else {
    stats.subagentHookTtlEvictions += count;
  }
}

/** Record a rejected `kookr_hook_written_at_ms` timestamp on replay. */
export function recordWrittenAtMsRejected(reason: WrittenAtMsRejectReason): void {
  stats.writtenAtMsRejected[reason]++;
}

/** Record a skipped child-stream replay seed. */
export function recordReplayChildSeedSkipped(reason: ReplayChildSeedSkipReason): void {
  stats.replayChildSeedSkipped[reason]++;
}

/** Record a fast-path dedup skip for a row pinned with `replayedFromLedger`. */
export function recordReplayDedupPinnedSkip(): void {
  stats.replayDedupPinnedSkips++;
}

export function recordStaleBackoffBump(reason: StaleBackoffBumpReason): void {
  stats.staleBackoffBumpsByReason[reason]++;
}

export function recordStaleBackoffDecay(): void {
  stats.staleBackoffDecays++;
}

export function recordStaleBackoffReset(): void {
  stats.staleBackoffResets++;
}

/**
 * Internal hook for detection code: increment a per-type `checks` counter.
 * Exported (rather than re-implemented via getDetectionStats) so the detection
 * module does not need to know the shape of the counter storage.
 */
export function recordDetectionCheck(type: AnomalyType): void {
  stats.checks[type]++;
}

/** Internal hook for detection code: increment a per-type `fires` counter. */
export function recordDetectionFire(type: AnomalyType): void {
  stats.fires[type]++;
}

/**
 * Replace the in-memory counters from a persisted snapshot (loaded at server
 * boot). Without this, the counters are process-local and reset on every
 * restart, so cumulative detector accuracy (FP/FN/suppression rates) is never
 * observable across the restarts that happen many times a day — leaving the
 * operator flying blind on detector quality.
 *
 * Defensive: only known per-type keys are copied, and only finite non-negative
 * numbers; a partial or stale snapshot (e.g. an AnomalyType added since it was
 * written) hydrates what it can and leaves the rest at zero. Unknown keys are
 * ignored.
 */
export function hydrateDetectionStats(snapshot: Partial<DetectionStats>): void {
  const perType: Array<keyof Pick<DetectionStats, 'checks' | 'fires' | 'falsePositives' | 'falseNegatives' | 'suppressed'>> = [
    'checks', 'fires', 'falsePositives', 'falseNegatives', 'suppressed',
  ];
  for (const bucket of perType) {
    const incoming = snapshot[bucket];
    if (!incoming || typeof incoming !== 'object') continue;
    // Fold deprecated aliases into the canonical key and sum when both appear.
    const folded = foldAnomalyTypeCounts(incoming as Record<string, unknown>);
    for (const key of Object.keys(stats[bucket]) as AnomalyType[]) {
      const value = folded[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        stats[bucket][key] = value;
      }
    }
  }
  const suppressionReasons = snapshot.suppressionReasons;
  if (suppressionReasons && typeof suppressionReasons === 'object') {
    const foldedReasons = foldSuppressionReasons(
      suppressionReasons as Record<string, unknown>,
    );
    for (const type of Object.keys(stats.suppressionReasons) as AnomalyType[]) {
      const incomingByReason = foldedReasons[type];
      if (!incomingByReason || typeof incomingByReason !== 'object') continue;
      for (const reason of SUPPRESSION_REASONS) {
        const value = incomingByReason[reason];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          stats.suppressionReasons[type][reason] = value;
        }
      }
    }
  }
  const writtenAtMsRejected = snapshot.writtenAtMsRejected;
  if (writtenAtMsRejected && typeof writtenAtMsRejected === 'object') {
    const incomingRejected = writtenAtMsRejected as Record<string, unknown>;
    for (const reason of WRITTEN_AT_MS_REJECT_REASONS) {
      const value = incomingRejected[reason];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        stats.writtenAtMsRejected[reason] = value;
      }
    }
  }
  const replayChildSeedSkipped = snapshot.replayChildSeedSkipped;
  if (replayChildSeedSkipped && typeof replayChildSeedSkipped === 'object') {
    const incomingSkipped = replayChildSeedSkipped as Record<string, unknown>;
    for (const reason of REPLAY_CHILD_SEED_SKIP_REASONS) {
      const value = incomingSkipped[reason];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        stats.replayChildSeedSkipped[reason] = value;
      }
    }
  }
  const staleBackoffBumpsByReason = snapshot.staleBackoffBumpsByReason;
  if (staleBackoffBumpsByReason && typeof staleBackoffBumpsByReason === 'object') {
    const incomingBumps = staleBackoffBumpsByReason as Record<string, unknown>;
    for (const reason of STALE_BACKOFF_BUMP_REASONS) {
      const value = incomingBumps[reason];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        stats.staleBackoffBumpsByReason[reason] = value;
      }
    }
  }
  const scalars: Array<
    keyof Pick<
      DetectionStats,
      | 'subagentOrphans'
      | 'subagentHookOrphans'
      | 'childStreamOrphans'
      | 'subagentSessionsWithOrphans'
      | 'subagentTtlEvictions'
      | 'subagentHookTtlEvictions'
      | 'childStreamIdleTtlEvictions'
      | 'childStreamMaxTtlEvictions'
      | 'replayDedupPinnedSkips'
      | 'staleBackoffDecays'
      | 'staleBackoffResets'
    >
  > = [
    'subagentOrphans',
    'subagentHookOrphans',
    'childStreamOrphans',
    'subagentSessionsWithOrphans',
    'subagentTtlEvictions',
    'subagentHookTtlEvictions',
    'childStreamIdleTtlEvictions',
    'childStreamMaxTtlEvictions',
    'replayDedupPinnedSkips',
    'staleBackoffDecays',
    'staleBackoffResets',
  ];
  for (const key of scalars) {
    const value = snapshot[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      stats[key] = value;
    }
  }
}

/** Reset stats (for testing). */
export function resetDetectionStats(): void {
  for (const key of Object.keys(stats.checks) as AnomalyType[]) {
    stats.checks[key] = 0;
    stats.fires[key] = 0;
    stats.falsePositives[key] = 0;
    stats.falseNegatives[key] = 0;
    stats.suppressed[key] = 0;
    for (const reason of SUPPRESSION_REASONS) {
      stats.suppressionReasons[key][reason] = 0;
    }
  }
  stats.subagentOrphans = 0;
  stats.subagentHookOrphans = 0;
  stats.childStreamOrphans = 0;
  stats.subagentSessionsWithOrphans = 0;
  stats.subagentTtlEvictions = 0;
  stats.subagentHookTtlEvictions = 0;
  stats.childStreamIdleTtlEvictions = 0;
  stats.childStreamMaxTtlEvictions = 0;
  for (const reason of WRITTEN_AT_MS_REJECT_REASONS) {
    stats.writtenAtMsRejected[reason] = 0;
  }
  for (const reason of REPLAY_CHILD_SEED_SKIP_REASONS) {
    stats.replayChildSeedSkipped[reason] = 0;
  }
  stats.replayDedupPinnedSkips = 0;
  for (const reason of STALE_BACKOFF_BUMP_REASONS) {
    stats.staleBackoffBumpsByReason[reason] = 0;
  }
  stats.staleBackoffDecays = 0;
  stats.staleBackoffResets = 0;
}
