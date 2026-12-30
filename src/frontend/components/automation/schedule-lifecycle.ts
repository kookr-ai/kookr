/**
 * Pure schedule lifecycle classification and deduplicated copy helpers (I-02).
 *
 * Previously the dashboard displayed contradictory tallies such as "4 vs 57"
 * without saying which schedules were active, paused, or dormant. Partitioning
 * every schedule into exactly one mutually exclusive bucket guarantees the
 * headline reconciliation invariant:
 *
 *   active.length + paused.length + dormant.length === schedules.length
 */
import type { ScheduleResponse } from '../../../shared/protocol.js';
import { formatScheduleRelativeTime } from '../../schedule-format.js';
import type { BreakerTripReason } from './runtime-circuit-breakers.js';

export const DORMANT_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;

export type ScheduleBucket = 'active' | 'paused' | 'dormant';

export type BreakerPausedIdCollection = ReadonlySet<string> | Readonly<Record<string, unknown>>;

export interface SchedulePartitionResult<T extends ScheduleResponse = ScheduleResponse> {
  active: T[];
  paused: T[];
  dormant: T[];
  total: number;
  sumMatches: boolean;
  exactCountLabel: string;
}

function isIdInPausedCollection(id: string, collection?: BreakerPausedIdCollection): boolean {
  if (!collection) return false;
  if (collection instanceof Set) return collection.has(id);
  return Object.prototype.hasOwnProperty.call(collection, id);
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function getLastActivityTimestamp(
  schedule: Pick<ScheduleResponse, 'lastRunAt' | 'latestExecution' | 'lastCronEvaluatedAt'>,
): { iso: string; kind: 'run' | 'check' } | null {
  if (schedule.lastRunAt && parseTimestampMs(schedule.lastRunAt) !== null) {
    return { iso: schedule.lastRunAt, kind: 'run' };
  }
  if (schedule.latestExecution?.triggeredAt && parseTimestampMs(schedule.latestExecution.triggeredAt) !== null) {
    return { iso: schedule.latestExecution.triggeredAt, kind: 'run' };
  }
  if (schedule.latestExecution?.evaluatedAt && parseTimestampMs(schedule.latestExecution.evaluatedAt) !== null) {
    return { iso: schedule.latestExecution.evaluatedAt, kind: 'check' };
  }
  if (schedule.lastCronEvaluatedAt && parseTimestampMs(schedule.lastCronEvaluatedAt) !== null) {
    return { iso: schedule.lastCronEvaluatedAt, kind: 'check' };
  }
  return null;
}

/**
 * Assign a single schedule to exactly one lifecycle bucket (`active`, `paused`,
 * or `dormant`).
 *
 * Precedence:
 * 1. `paused` when disabled, auto-stopped (`trigger_limit_reached` or
 *    `consecutive_failures`), or paused by a runtime circuit breaker.
 * 2. `dormant` when enabled and either last triggered/evaluated >= 30 days ago,
 *    or never fired with no upcoming `nextRunAt`.
 * 3. `active` otherwise.
 */
export function classifySchedule(
  schedule: Pick<
    ScheduleResponse,
    'id' | 'enabled' | 'stopReason' | 'nextRunAt' | 'lastRunAt' | 'latestExecution' | 'lastCronEvaluatedAt'
  >,
  nowMs: number,
  runtimeBreakerPausedIds?: BreakerPausedIdCollection,
): ScheduleBucket {
  if (
    !schedule.enabled
    || schedule.stopReason === 'trigger_limit_reached'
    || schedule.stopReason === 'consecutive_failures'
    || isIdInPausedCollection(schedule.id, runtimeBreakerPausedIds)
  ) {
    return 'paused';
  }

  const lastActivity = getLastActivityTimestamp(schedule);
  if (lastActivity !== null) {
    const lastMs = parseTimestampMs(lastActivity.iso);
    if (lastMs !== null && nowMs - lastMs >= DORMANT_THRESHOLD_MS) {
      return 'dormant';
    }
    return 'active';
  }

  if (!schedule.nextRunAt) {
    return 'dormant';
  }

  return 'active';
}

/**
 * Partition schedules into mutually exclusive buckets and produce the exact
 * sum label (`Exact count: A + P + D = T`) shown in the Schedules tab bar.
 */
export function partitionSchedules<T extends ScheduleResponse>(
  schedules: readonly T[],
  nowMs: number,
  runtimeBreakerPausedIds?: BreakerPausedIdCollection,
): SchedulePartitionResult<T> {
  const active: T[] = [];
  const paused: T[] = [];
  const dormant: T[] = [];

  for (const schedule of schedules) {
    const bucket = classifySchedule(schedule, nowMs, runtimeBreakerPausedIds);
    if (bucket === 'paused') paused.push(schedule);
    else if (bucket === 'dormant') dormant.push(schedule);
    else active.push(schedule);
  }

  const total = schedules.length;
  const sumMatches = active.length + paused.length + dormant.length === total;
  const exactCountLabel = `Exact count: ${active.length} + ${paused.length} + ${dormant.length} = ${total}`;

  return {
    active,
    paused,
    dormant,
    total,
    sumMatches,
    exactCountLabel,
  };
}

/**
 * Return the explicit human-readable pause badge for a paused or breaker-tripped
 * schedule, or `null` when the schedule is not paused.
 */
export function getSchedulePauseReason(
  schedule: Pick<ScheduleResponse, 'enabled' | 'stopReason' | 'operatorHold' | 'holdSource' | 'consecutiveFailures'>,
  breakerReason?: BreakerTripReason | null,
): string | null {
  if (breakerReason === 'hard_cap_usd') return 'PAUSED: burn cap hit';
  if (breakerReason === 'error_loop') return 'PAUSED: 3× error loop';
  if (breakerReason === 'cpu_cooldown') return 'PAUSED: CPU cooldown';
  if (schedule.stopReason === 'consecutive_failures') return 'PAUSED: consecutive failures';
  if (schedule.stopReason === 'trigger_limit_reached') return 'PAUSED: trigger limit';
  if (schedule.operatorHold) {
    if (schedule.holdSource === 'daemon' && (schedule.consecutiveFailures ?? 0) > 0) {
      return 'PAUSED: consecutive failures';
    }
    return 'PAUSED: operator hold';
  }
  if (!schedule.enabled) return 'PAUSED: disabled';
  return null;
}

/** Readable schedule cadence preferring server `cronDescription` over raw cron syntax. */
export function formatHumanCadence(
  schedule: Pick<ScheduleResponse, 'cron' | 'cronDescription'>,
): string {
  const described = schedule.cronDescription?.replace(/\s+/g, ' ').trim();
  if (described) {
    return described.charAt(0).toUpperCase() + described.slice(1);
  }
  const raw = schedule.cron.replace(/\s+/g, ' ').trim();
  return raw ? `Cron: ${raw}` : 'Custom cadence';
}

/**
 * Produce one deduplicated relative last-run string (eliminating legacy
 * duplicate copy such as `"90d ago Manual checked 91d ago"`).
 */
export function formatDedupedLastRun(
  schedule: Pick<ScheduleResponse, 'lastRunAt' | 'latestExecution' | 'lastCronEvaluatedAt'>,
  nowMs: number,
): string {
  const lastActivity = getLastActivityTimestamp(schedule);
  if (!lastActivity) {
    return 'never run';
  }
  const relative = formatScheduleRelativeTime(lastActivity.iso, nowMs);
  if (lastActivity.kind === 'run') {
    return `last run ${relative}`;
  }
  return `checked ${relative}`;
}
