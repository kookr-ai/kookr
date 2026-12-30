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
import type { TruthShape, TruthTier } from '../../design-system/truth-contract.js';
import { formatScheduleRelativeTime } from '../../schedule-format.js';
import type { BadgeStatus } from '../ui/Badge.js';
import type { IconName } from '../ui/Icon.js';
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

export type SchedulePauseCategory =
  | 'auth_outage'
  | 'timeout_paused'
  | 'failure_paused'
  | 'trigger_limit'
  | 'breaker_paused'
  | 'user_paused';

export interface SchedulePauseBadgeMeta {
  category: SchedulePauseCategory;
  label: string;
  tone?: TruthTier;
  status?: BadgeStatus;
  icon: IconName | false;
  shape: TruthShape;
}

export interface PausedScheduleBreakdown {
  totalPaused: number;
  userPaused: number;
  timeoutPaused: number;
  authOutagePaused: number;
  failurePaused: number;
  triggerLimitPaused: number;
  breakerPaused: number;
  /** Non-zero pause counts joined cleanly (e.g. `"48 user-paused + 8 timeout-paused"`). */
  label: string;
  /** Subset headline for the Paused tab (e.g. `"8 timeout-paused of 56 paused"`). */
  summary: string;
}

const OAUTH_ORG_NOT_ALLOWED_RE =
  /oauth_org_not_allowed|oauth\s+organization\s+is\s+not\s+allowed/i;

function getPausedBreakerReason(
  id: string,
  collection?: BreakerPausedIdCollection,
): BreakerTripReason | null {
  if (!collection || collection instanceof Set) return null;
  const map = collection as Readonly<Record<string, unknown>>;
  if (!Object.prototype.hasOwnProperty.call(map, id)) return null;
  const record = map[id];
  if (record && typeof record === 'object' && 'reason' in record) {
    const reason = (record as { reason?: unknown }).reason;
    if (reason === 'hard_cap_usd' || reason === 'error_loop' || reason === 'cpu_cooldown') {
      return reason;
    }
  }
  return null;
}

/** True when the schedule's latest execution failed with `oauth_org_not_allowed`. */
export function isOAuthOrgNotAllowedSchedule(
  schedule: Pick<ScheduleResponse, 'latestExecution'>,
): boolean {
  const message = schedule.latestExecution?.message ?? '';
  return OAUTH_ORG_NOT_ALLOWED_RE.test(message);
}

/** True when a schedule is blocked by an OAuth/auth outage (never eligible for `+$5 cap` bump). */
export function isAuthOutageSchedule(
  schedule: Pick<ScheduleResponse, 'latestExecution'>,
): boolean {
  return schedule.latestExecution?.reasonCode === 'auth_expired'
    || isOAuthOrgNotAllowedSchedule(schedule);
}

/** Human-facing inline reason shown beside a blocked Auth Outage `Resume` control. */
export function getAuthOutageResumeReason(
  schedule: Pick<ScheduleResponse, 'latestExecution'>,
): string | null {
  if (isOAuthOrgNotAllowedSchedule(schedule)) {
    return 'Resume unavailable: OAuth organization is not allowed (oauth_org_not_allowed). Restore organization access before resuming.';
  }
  if (schedule.latestExecution?.reasonCode === 'auth_expired') {
    return 'Resume unavailable: authentication expired (auth_expired). Re-authenticate before resuming.';
  }
  return null;
}

/**
 * Return the explicit human-readable pause reason string for a paused or
 * breaker-tripped schedule, or `null` when the schedule is not paused.
 */
export function getSchedulePauseReason(
  schedule: Pick<ScheduleResponse, 'enabled' | 'stopReason' | 'operatorHold' | 'holdSource' | 'consecutiveFailures'> & {
    latestExecution?: ScheduleResponse['latestExecution'];
  },
  breakerReason?: BreakerTripReason | null,
): string | null {
  if (isOAuthOrgNotAllowedSchedule(schedule)) {
    return 'PAUSED: Auth Outage (oauth_org_not_allowed)';
  }
  if (schedule.latestExecution?.reasonCode === 'auth_expired') {
    return 'PAUSED: Auth Outage (auth expired)';
  }
  if (breakerReason === 'hard_cap_usd') return 'PAUSED: burn cap hit';
  if (breakerReason === 'error_loop') return 'PAUSED: 3× error loop';
  if (breakerReason === 'cpu_cooldown') return 'PAUSED: CPU cooldown';
  const isTimeout = schedule.latestExecution?.terminalReason?.reasonCode === 'timeout';
  if (schedule.stopReason === 'consecutive_failures') {
    return isTimeout ? 'PAUSED: timeout-paused' : 'PAUSED: consecutive failures';
  }
  if (schedule.stopReason === 'trigger_limit_reached') return 'PAUSED: trigger limit';
  if (schedule.operatorHold) {
    if (schedule.holdSource === 'daemon' && (schedule.consecutiveFailures ?? 0) > 0) {
      return isTimeout ? 'PAUSED: timeout-paused' : 'PAUSED: consecutive failures';
    }
    return 'PAUSED: operator hold';
  }
  if (!schedule.enabled) return 'PAUSED: disabled';
  return null;
}

/**
 * Classify a paused schedule into one mutually exclusive cause category so
 * Auth Outage, Timeout-Paused, and User-Paused never collapse together.
 */
export function classifySchedulePauseCategory(
  schedule: Pick<ScheduleResponse, 'id' | 'enabled' | 'stopReason' | 'operatorHold' | 'holdSource' | 'consecutiveFailures'> & {
    latestExecution?: ScheduleResponse['latestExecution'];
  },
  breakerReason?: BreakerTripReason | null,
): SchedulePauseCategory | null {
  const isTimeout = schedule.latestExecution?.terminalReason?.reasonCode === 'timeout';
  const isStoppedOrHeld = Boolean(
    breakerReason
    || schedule.stopReason === 'consecutive_failures'
    || schedule.stopReason === 'trigger_limit_reached'
    || schedule.operatorHold
    || !schedule.enabled,
  );
  if (!isStoppedOrHeld) return null;
  if (isAuthOutageSchedule(schedule)) return 'auth_outage';
  if (breakerReason) return 'breaker_paused';
  if (
    schedule.stopReason === 'consecutive_failures'
    || (schedule.operatorHold && schedule.holdSource === 'daemon' && (schedule.consecutiveFailures ?? 0) > 0)
  ) {
    return isTimeout ? 'timeout_paused' : 'failure_paused';
  }
  if (schedule.stopReason === 'trigger_limit_reached') return 'trigger_limit';
  if (schedule.operatorHold || !schedule.enabled) return 'user_paused';
  return null;
}

/**
 * Non-color icon + text badge metadata separating Auth Outage, Timeout-Paused,
 * Failure/Breaker-Paused, Trigger-Limit, and User-Paused schedules.
 */
export function getSchedulePauseBadgeMeta(
  schedule: Pick<ScheduleResponse, 'id' | 'enabled' | 'stopReason' | 'operatorHold' | 'holdSource' | 'consecutiveFailures'> & {
    latestExecution?: ScheduleResponse['latestExecution'];
  },
  breakerReason?: BreakerTripReason | null,
): SchedulePauseBadgeMeta | null {
  const category = classifySchedulePauseCategory(schedule, breakerReason);
  if (!category) return null;
  switch (category) {
    case 'auth_outage':
      return {
        category,
        label: isOAuthOrgNotAllowedSchedule(schedule)
          ? 'Auth Outage · oauth_org_not_allowed'
          : 'Auth Outage · auth expired',
        tone: 'critical',
        icon: 'lock',
        shape: 'square',
      };
    case 'timeout_paused':
      return {
        category,
        label: 'Timeout-Paused',
        tone: 'degraded',
        icon: 'clock',
        shape: 'triangle',
      };
    case 'failure_paused':
      return {
        category,
        label: 'Failure-Paused · consecutive failures',
        tone: 'degraded',
        icon: 'warning',
        shape: 'triangle',
      };
    case 'breaker_paused':
      return {
        category,
        label: getSchedulePauseReason(schedule, breakerReason) ?? 'Breaker-Paused',
        tone: 'degraded',
        icon: 'warning',
        shape: 'triangle',
      };
    case 'trigger_limit':
      return {
        category,
        label: 'Paused · trigger limit',
        tone: 'info',
        icon: 'calendar',
        shape: 'diamond',
      };
    case 'user_paused':
      return {
        category,
        label: schedule.operatorHold ? 'User-Paused · operator hold' : 'User-Paused · disabled',
        status: 'neutral',
        icon: 'pin',
        shape: 'ring',
      };
  }
}

/**
 * Count paused schedules honestly by cause (`48 user-paused + 8 timeout-paused`).
 */
export function computePausedScheduleBreakdown(
  pausedSchedules: readonly ScheduleResponse[],
  runtimeBreakerPausedIds?: BreakerPausedIdCollection,
): PausedScheduleBreakdown {
  let userPaused = 0;
  let timeoutPaused = 0;
  let authOutagePaused = 0;
  let failurePaused = 0;
  let triggerLimitPaused = 0;
  let breakerPaused = 0;

  for (const schedule of pausedSchedules) {
    const breakerReason = getPausedBreakerReason(schedule.id, runtimeBreakerPausedIds);
    const hasBreakerEntry = isIdInPausedCollection(schedule.id, runtimeBreakerPausedIds);
    const category = classifySchedulePauseCategory(
      schedule,
      breakerReason ?? (hasBreakerEntry ? 'error_loop' : null),
    );
    switch (category) {
      case 'auth_outage':
        authOutagePaused += 1;
        break;
      case 'timeout_paused':
        timeoutPaused += 1;
        break;
      case 'failure_paused':
        failurePaused += 1;
        break;
      case 'breaker_paused':
        breakerPaused += 1;
        break;
      case 'trigger_limit':
        triggerLimitPaused += 1;
        break;
      case 'user_paused':
      default:
        userPaused += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (userPaused > 0) parts.push(`${userPaused} user-paused`);
  if (timeoutPaused > 0) parts.push(`${timeoutPaused} timeout-paused`);
  if (authOutagePaused > 0) parts.push(`${authOutagePaused} auth outage`);
  if (failurePaused > 0) parts.push(`${failurePaused} failure-paused`);
  if (breakerPaused > 0) parts.push(`${breakerPaused} breaker-paused`);
  if (triggerLimitPaused > 0) parts.push(`${triggerLimitPaused} trigger-limit`);

  const totalPaused = pausedSchedules.length;
  const label = parts.length > 0 ? parts.join(' + ') : '0 paused';
  const summary = timeoutPaused > 0
    ? `${timeoutPaused} timeout-paused of ${totalPaused} paused`
    : authOutagePaused > 0
      ? `${authOutagePaused} auth outage of ${totalPaused} paused`
      : label;

  return {
    totalPaused,
    userPaused,
    timeoutPaused,
    authOutagePaused,
    failurePaused,
    triggerLimitPaused,
    breakerPaused,
    label,
    summary,
  };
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
