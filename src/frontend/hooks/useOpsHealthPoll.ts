import { useEffect } from 'react';
import { useKookrStore } from '../store/useStore.js';
import type {
  CapacityResidualStatus,
  ControlPlaneHealthStatus,
  LaunchDependenciesStatus,
  LaunchDependencyStatusRow,
  ParkedLaunchDependencyStatusRow,
  LessonYieldStatus,
  PausedScheduleStatusRow,
  PipelineStarvationRepoStatus,
  PipelineStarvationStatus,
  ProdSmokeTickStatus,
  QuotaPollerHealthView,
  QuotaPollerState,
  ResourceWatchdogStatus,
  PausedSchedulesStatus,
  TaskNamerStatus,
  TimerHealthStatus,
  UnavailableAgentStatus,
} from '../store/store-types.js';

/** Default poll interval for `/api/health` ops-health projections (smoke + watchdog + FAA residual + pipeline starvation + launch deps + paused schedules + timer health). */
export const OPS_HEALTH_POLL_INTERVAL_MS = 30_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

/** A finite, non-negative count floored to an int, or undefined when absent/malformed. */
function parseOptionalNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function parseProdSmokeTick(value: unknown): ProdSmokeTickStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const consecutiveFailures = rec.consecutiveFailures;
  if (typeof consecutiveFailures !== 'number' || !Number.isFinite(consecutiveFailures)) {
    return null;
  }
  const status = rec.status;
  const failingChecks = Array.isArray(rec.failingChecks)
    ? rec.failingChecks.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    consecutiveFailures: Math.max(0, Math.floor(consecutiveFailures)),
    ...(status === 'ok' || status === 'alert' || status === 'unknown' ? { status } : {}),
    ...(failingChecks ? { failingChecks } : {}),
    ...(typeof rec.generatedAt === 'string' ? { generatedAt: rec.generatedAt } : {}),
    ...(typeof rec.firstFailedAt === 'string' ? { firstFailedAt: rec.firstFailedAt } : {}),
  };
}

function parseResourceWatchdog(value: unknown): ResourceWatchdogStatus | null {
  const rec = asRecord(value);
  if (!rec || typeof rec.enabled !== 'boolean') return null;
  return {
    enabled: rec.enabled,
    ...(typeof rec.lastDecision === 'string' || rec.lastDecision === null
      ? { lastDecision: rec.lastDecision as string | null }
      : {}),
    ...(typeof rec.pressureWhileDisabled === 'boolean'
      ? { pressureWhileDisabled: rec.pressureWhileDisabled }
      : {}),
    ...(typeof rec.pressureWhileDisabledReason === 'string' || rec.pressureWhileDisabledReason === null
      ? { pressureWhileDisabledReason: rec.pressureWhileDisabledReason as string | null }
      : {}),
  };
}

/**
 * Parse `GET /api/health.capacity` for the FAA residual pill (issue #2082).
 * Returns null when the block is missing or missing the FAA count field.
 */
export function parseCapacityResidual(value: unknown): CapacityResidualStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const byClass = asRecord(rec.byClass);
  if (!byClass) return null;
  const finishedAwaitingAck = byClass.finishedAwaitingAck;
  if (typeof finishedAwaitingAck !== 'number' || !Number.isFinite(finishedAwaitingAck)) {
    return null;
  }
  const oldest = rec.oldestFinishedAwaitingAckAgeMs;
  const oldestFinishedAwaitingAckAgeMs =
    oldest === null
      ? null
      : typeof oldest === 'number' && Number.isFinite(oldest)
        ? Math.max(0, oldest)
        : null;
  return {
    finishedAwaitingAck: Math.max(0, Math.floor(finishedAwaitingAck)),
    oldestFinishedAwaitingAckAgeMs,
  };
}

/**
 * Parse `GET /api/health.launchDependencies` for the status-bar deps pill
 * (issue #2364). Returns null when the block is missing or totalDegradedTasks
 * is non-numeric. Slim rows drop affectedTaskIds. When present, the
 * confirmed/unknown split (`totalConfirmedDegradedTasks` / `totalUnknownTasks`,
 * issue #3153) is carried through so the pill can avoid a degradation alarm for
 * unknown-only (probe-unavailable) findings; both stay undefined for an older
 * server that omits them.
 */
export function parseLaunchDependencies(value: unknown): LaunchDependenciesStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const totalRaw = rec.totalDegradedTasks;
  if (typeof totalRaw !== 'number' || !Number.isFinite(totalRaw) || totalRaw < 0) {
    return null;
  }

  const dependencies: LaunchDependencyStatusRow[] = [];
  if (Array.isArray(rec.dependencies)) {
    for (const rowValue of rec.dependencies) {
      const row = asRecord(rowValue);
      if (!row) continue;
      const name = row.dependency;
      if (typeof name !== 'string' || name.length === 0) continue;
      const countRaw = row.degradedTaskCount;
      if (typeof countRaw !== 'number' || !Number.isFinite(countRaw) || countRaw < 0) continue;
      const categories: string[] = [];
      if (Array.isArray(row.categories)) {
        for (const cat of row.categories) {
          if (typeof cat === 'string' && cat.length > 0) categories.push(cat);
        }
      }
      dependencies.push({
        dependency: name,
        degradedTaskCount: Math.floor(countRaw),
        categories,
      });
    }
  }

  const findingsRaw = rec.totalFindings;
  const totalFindings =
    typeof findingsRaw === 'number' && Number.isFinite(findingsRaw) && findingsRaw >= 0
      ? Math.floor(findingsRaw)
      : undefined;

  // The builder emits the confirmed/unknown split only when the count is
  // non-zero (issue #3153). Keep each optional and undefined otherwise so the
  // pill can tell an unknown-only fleet from an older server that omits the
  // split entirely.
  const totalConfirmedDegradedTasks = parseOptionalNonNegInt(rec.totalConfirmedDegradedTasks);
  const totalUnknownTasks = parseOptionalNonNegInt(rec.totalUnknownTasks);

  const parked = asRecord(rec.parkedTasks);
  const parkedTotalRaw = parked?.total;
  const parkedTaskCount =
    typeof parkedTotalRaw === 'number' && Number.isFinite(parkedTotalRaw) && parkedTotalRaw >= 0
      ? Math.floor(parkedTotalRaw)
      : undefined;
  const parkedByDependency: ParkedLaunchDependencyStatusRow[] = [];
  if (parked && Array.isArray(parked.byDependency)) {
    for (const rowValue of parked.byDependency) {
      const row = asRecord(rowValue);
      if (!row) continue;
      const name = row.dependency;
      const countRaw = row.taskCount;
      if (typeof name !== 'string' || name.length === 0) continue;
      if (typeof countRaw !== 'number' || !Number.isFinite(countRaw) || countRaw < 0) continue;
      const reasons = Array.isArray(row.reasons)
        ? row.reasons.filter((reason): reason is string => typeof reason === 'string' && reason.length > 0)
        : [];
      parkedByDependency.push({ dependency: name, taskCount: Math.floor(countRaw), reasons });
    }
  }

  return {
    totalDegradedTasks: Math.floor(totalRaw),
    ...(totalConfirmedDegradedTasks !== undefined ? { totalConfirmedDegradedTasks } : {}),
    ...(totalUnknownTasks !== undefined ? { totalUnknownTasks } : {}),
    ...(totalFindings !== undefined ? { totalFindings } : {}),
    dependencies,
    ...(parkedTaskCount !== undefined ? { parkedTaskCount } : {}),
    ...(parkedByDependency.length > 0 ? { parkedByDependency } : {}),
  };
}

/**
 * Parse `GET /api/health.schedules` for the status-bar paused-schedules
 * pill (issue #2432). Returns null when the block is missing or
 * `schedulesPausedByFailure` is present but not an array. An omitted
 * array becomes an empty projection — the scheduler is wired, nothing
 * is fail-closed paused.
 */
export function parseSchedules(value: unknown): PausedSchedulesStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const raw = rec.schedulesPausedByFailure;
  if (raw == null) return { schedulesPausedByFailure: [] };
  if (!Array.isArray(raw)) return null;

  const schedulesPausedByFailure: PausedScheduleStatusRow[] = [];
  for (const entry of raw) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = row.id;
    if (typeof id !== 'string' || id.length === 0) continue;
    const name = typeof row.name === 'string' && row.name.length > 0 ? row.name : id;
    const failsRaw = row.consecutiveFailures;
    const consecutiveFailures =
      typeof failsRaw === 'number' && Number.isFinite(failsRaw)
        ? Math.max(0, Math.floor(failsRaw))
        : 0;
    schedulesPausedByFailure.push({ id, name, consecutiveFailures });
  }
  return { schedulesPausedByFailure };
}

/**
 * Parse `GET /api/health.pipelineStarvation` for the Diagnostics card (issue #2259).
 * Guards on schemaVersion; unknown/renamed fields are dropped (optional).
 */
export function parsePipelineStarvation(value: unknown): PipelineStarvationStatus | null {
  const rec = asRecord(value);
  if (!rec || rec.schemaVersion !== 'pipeline-starvation.v1') return null;
  const reposRaw = asRecord(rec.repos);
  if (!reposRaw) return { schemaVersion: 'pipeline-starvation.v1', repos: {} };

  const repos: Record<string, PipelineStarvationRepoStatus> = {};
  for (const [key, rowValue] of Object.entries(reposRaw)) {
    const row = asRecord(rowValue);
    if (!row) continue;
    const consecutive = row.consecutiveBlockedEmpty;
    if (typeof consecutive !== 'number' || !Number.isFinite(consecutive)) continue;
    const cooldownRaw = row.effectiveScoutCooldownMs;
    const effectiveScoutCooldownMs =
      typeof cooldownRaw === 'number' && Number.isFinite(cooldownRaw) && cooldownRaw > 0
        ? Math.floor(cooldownRaw)
        : 0;
    const repoName = typeof row.repo === 'string' && row.repo.length > 0 ? row.repo : key;
    const parsed: PipelineStarvationRepoStatus = {
      repo: repoName,
      consecutiveBlockedEmpty: Math.max(0, Math.floor(consecutive)),
      effectiveScoutCooldownMs,
    };
    const lastBlockedEmptyAt = parseOptionalString(row.lastBlockedEmptyAt);
    if (lastBlockedEmptyAt !== undefined) parsed.lastBlockedEmptyAt = lastBlockedEmptyAt;
    const lastSpawnSkipReason = parseOptionalString(row.lastSpawnSkipReason);
    if (lastSpawnSkipReason !== undefined) parsed.lastSpawnSkipReason = lastSpawnSkipReason;
    const lastStarvationScoutTaskId = parseOptionalString(row.lastStarvationScoutTaskId);
    if (lastStarvationScoutTaskId !== undefined) parsed.lastStarvationScoutTaskId = lastStarvationScoutTaskId;
    const lastStarvationScoutAt = parseOptionalString(row.lastStarvationScoutAt);
    if (lastStarvationScoutAt !== undefined) parsed.lastStarvationScoutAt = lastStarvationScoutAt;
    const lastStarvationAlertAt = parseOptionalString(row.lastStarvationAlertAt);
    if (lastStarvationAlertAt !== undefined) parsed.lastStarvationAlertAt = lastStarvationAlertAt;
    const lastBatchKickAt = parseOptionalString(row.lastBatchKickAt);
    if (lastBatchKickAt !== undefined) parsed.lastBatchKickAt = lastBatchKickAt;
    if (typeof row.updatedAt === 'string') parsed.updatedAt = row.updatedAt;
    repos[key] = parsed;
  }

  return { schemaVersion: 'pipeline-starvation.v1', repos };
}

function nonNegIntFloor(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

/**
 * Parse `GET /api/health.lessonYield` for the Diagnostics card (issue #2395).
 * Guards on schemaVersion (`lesson-yield.v2`) and requires numeric decided +
 * completedInWindow (the yield denominator). Buckets default to zero; a missing
 * `yieldRate` is recomputed from the documented `decided / completedInWindow`
 * definition. Drops the heavy `byCompletionPath` tree — parity with the compact
 * `kookr status` gauge (issue #2305).
 */
export function parseLessonYield(value: unknown): LessonYieldStatus | null {
  const rec = asRecord(value);
  if (!rec || rec.schemaVersion !== 'lesson-yield.v2') return null;

  const decidedRaw = rec.decided;
  if (typeof decidedRaw !== 'number' || !Number.isFinite(decidedRaw) || decidedRaw < 0) {
    return null;
  }
  const completedRaw = rec.completedInWindow;
  if (typeof completedRaw !== 'number' || !Number.isFinite(completedRaw) || completedRaw < 0) {
    return null;
  }
  const decided = Math.floor(decidedRaw);
  const completedInWindow = Math.floor(completedRaw);

  const yieldRaw = rec.yieldRate;
  const yieldRate =
    typeof yieldRaw === 'number' && Number.isFinite(yieldRaw) && yieldRaw >= 0
      ? yieldRaw
      : completedInWindow === 0
        ? 0
        : decided / completedInWindow;

  const windowRaw = rec.windowDays;
  const windowDays =
    typeof windowRaw === 'number' && Number.isFinite(windowRaw) && windowRaw > 0
      ? Math.floor(windowRaw)
      : 1;

  const bucketsRec = asRecord(rec.buckets);
  const buckets = {
    wroteLesson: nonNegIntFloor(bucketsRec?.wroteLesson),
    explicitSkip: nonNegIntFloor(bucketsRec?.explicitSkip),
    searchOnly: nonNegIntFloor(bucketsRec?.searchOnly),
    noKbActivity: nonNegIntFloor(bucketsRec?.noKbActivity),
  };

  return { windowDays, yieldRate, decided, completedInWindow, buckets };
}

function parseOptionalNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Parse `GET /api/health.timerHealth` for the overdue-timer pill (issue #2643).
 * Returns null when the block is missing or `overdue` cannot be read — an old
 * server without the summary must hide the chip.
 *
 * Accepts the four-field summary (#2636: `overdue` + optional
 * `oldestOverdueName` / `oldestName` / `oldestNeverFiredName`) and the full
 * `loops[]` snapshot so either health shape can feed the chip.
 */
export function parseTimerHealth(value: unknown): TimerHealthStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;

  let overdue: number | null = null;
  const overdueRaw = rec.overdue;
  if (typeof overdueRaw === 'number' && Number.isFinite(overdueRaw) && overdueRaw >= 0) {
    overdue = Math.floor(overdueRaw);
  }

  let oldestName =
    parseOptionalNonEmptyString(rec.oldestOverdueName)
    ?? parseOptionalNonEmptyString(rec.oldestName);

  if (Array.isArray(rec.loops)) {
    const overdueLoops: Array<{ name: string; lastFiredAtMs: number }> = [];
    for (const rowValue of rec.loops) {
      const row = asRecord(rowValue);
      if (!row || row.overdue !== true) continue;
      const name = parseOptionalNonEmptyString(row.name);
      if (!name) continue;
      const firedRaw = row.lastFiredAt;
      const parsed = typeof firedRaw === 'string' ? Date.parse(firedRaw) : Number.NaN;
      overdueLoops.push({
        name,
        lastFiredAtMs: Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY,
      });
    }
    if (overdue === null) overdue = overdueLoops.length;
    if (oldestName === null && overdueLoops.length > 0) {
      overdueLoops.sort((a, b) => (
        a.lastFiredAtMs === b.lastFiredAtMs
          ? a.name.localeCompare(b.name)
          : a.lastFiredAtMs - b.lastFiredAtMs
      ));
      oldestName = overdueLoops[0].name;
    }
  }

  if (overdue === null) return null;
  if (oldestName === null) {
    oldestName = parseOptionalNonEmptyString(rec.oldestNeverFiredName);
  }
  return { overdue, oldestName };
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse `GET /api/health.taskNamer` (issue #3616). Returns null when the block
 * is missing or malformed, or when the namer is disabled (no LLM provider, or
 * `KOOKR_TASK_NAMER_ALERT_HOURS=0`), so nothing shows.
 */
export function parseTaskNamer(value: unknown): TaskNamerStatus | null {
  const rec = asRecord(value);
  if (!rec || rec.enabled !== true || typeof rec.silent !== 'boolean') return null;
  const thresholdMs = typeof rec.thresholdMs === 'number' && Number.isFinite(rec.thresholdMs) ? rec.thresholdMs : 0;
  const failedAttempts = typeof rec.failedAttempts === 'number' && Number.isFinite(rec.failedAttempts)
    ? Math.max(0, Math.floor(rec.failedAttempts))
    : 0;
  return {
    silent: rec.silent,
    thresholdMs,
    failingSinceMs: parseIsoMs(rec.failingSince),
    lastFailureAtMs: parseIsoMs(rec.lastFailureAt),
    lastSuccessAtMs: parseIsoMs(rec.lastSuccessAt),
    failedAttempts,
  };
}

/**
 * Parse `GET /api/health.agentAvailability` into the agents that are
 * currently unavailable. Returns null when the block is missing (older
 * server); an empty list when every optional agent is available.
 */
export function parseUnavailableAgents(value: unknown): UnavailableAgentStatus[] | null {
  if (!Array.isArray(value)) return null;
  const out: UnavailableAgentStatus[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec || rec.status !== 'unavailable' || typeof rec.agentType !== 'string') continue;
    out.push({
      agentType: rec.agentType,
      reason: typeof rec.reason === 'string' ? rec.reason : 'binary preflight failed',
      cause: typeof rec.cause === 'string' ? rec.cause : null,
      unavailableSinceMs: parseIsoMs(rec.unavailableSince),
      nextCheckAtMs: parseIsoMs(rec.nextCheckAt),
    });
  }
  return out;
}

/**
 * Parse `GET /api/health.controlPlane` so consumers can detect degraded,
 * last-good, partial, or unavailable collection states instead of assuming
 * `/api/health` is always live and complete.
 */
export function parseControlPlane(value: unknown): ControlPlaneHealthStatus | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const collectionStatus = rec.collectionStatus;
  const source = rec.source;
  if (
    collectionStatus !== 'ok'
    && collectionStatus !== 'degraded'
    && collectionStatus !== 'unavailable'
  ) {
    return null;
  }
  if (source !== 'live' && source !== 'last-good' && source !== 'unavailable') {
    return null;
  }
  const lastGoodAt = typeof rec.lastGoodAt === 'string' ? rec.lastGoodAt : null;
  const lastGoodAgeMs =
    typeof rec.lastGoodAgeMs === 'number' && Number.isFinite(rec.lastGoodAgeMs) && rec.lastGoodAgeMs >= 0
      ? Math.round(rec.lastGoodAgeMs)
      : null;
  const timedOutComponents = Array.isArray(rec.timedOutComponents)
    ? rec.timedOutComponents.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const erroredComponents = Array.isArray(rec.erroredComponents)
    ? rec.erroredComponents.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return {
    collectionStatus,
    source,
    lastGoodAt,
    lastGoodAgeMs,
    timedOutComponents,
    erroredComponents,
  };
}

const QUOTA_POLLER_STATES: ReadonlySet<QuotaPollerState> = new Set([
  'idle',
  'polling',
  'healthy',
  'backoff',
  'auth_failed',
  'disabled',
]);

/**
 * Parse `GET /api/health.quotaPoller` strictly so malformed or absent blocks
 * become null instead of raising bogus System attention warnings.
 */
export function parseQuotaPoller(value: unknown): QuotaPollerHealthView | null {
  const rec = asRecord(value);
  if (!rec) return null;
  if (typeof rec.state !== 'string' || !QUOTA_POLLER_STATES.has(rec.state as QuotaPollerState)) {
    return null;
  }
  if (rec.lastError !== null && typeof rec.lastError !== 'string') return null;
  if (typeof rec.currentIntervalMs !== 'number' || !Number.isFinite(rec.currentIntervalMs) || rec.currentIntervalMs < 0) {
    return null;
  }
  if (typeof rec.consecutiveFailures !== 'number' || !Number.isFinite(rec.consecutiveFailures) || rec.consecutiveFailures < 0) {
    return null;
  }
  return {
    state: rec.state as QuotaPollerState,
    lastError: rec.lastError,
    currentIntervalMs: Math.floor(rec.currentIntervalMs),
    consecutiveFailures: Math.floor(rec.consecutiveFailures),
  };
}

/**
 * Parse `GET /api/health.healthCacheAgeMs` as a non-negative integer, or null.
 */
export function parseHealthCacheAgeMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

/**
 * Poll `GET /api/health` for smoke-tick failing streak, resourceWatchdog
 * enablement, capacity FAA residual, pipeline-starvation drought state,
 * launch-dependency degradation, fail-closed paused schedules,
 * lesson-authoring yield, lifecycle-timer overdue, and control-plane freshness,
 * and push the slim projections into the store for status-bar pills, the
 * Diagnostics panel, and Insights parity checks (issues #2037, #2082, #2259,
 * #2364, #2432, #2395, #2643). Preserves last-known metrics while recording
 * `healthError` when `/api/health` is unreachable or malformed.
 */
export function useOpsHealthPoll(intervalMs: number = OPS_HEALTH_POLL_INTERVAL_MS): void {
  const handleOpsHealth = useKookrStore((s) => s.handleOpsHealth);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    async function poll(): Promise<void> {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (cancelled) return;
        if (!res.ok) {
          handleOpsHealth({ healthError: `HTTP ${res.status}` });
          return;
        }
        const body: unknown = await res.json();
        if (cancelled) return;
        const rec = asRecord(body);
        if (!rec) {
          handleOpsHealth({ healthError: 'Malformed /api/health payload' });
          return;
        }
        handleOpsHealth({
          prodSmokeTick: parseProdSmokeTick(rec.prodSmokeTick),
          resourceWatchdog: parseResourceWatchdog(rec.resourceWatchdog),
          capacityResidual: parseCapacityResidual(rec.capacity),
          pipelineStarvation: parsePipelineStarvation(rec.pipelineStarvation),
          launchDependencies: parseLaunchDependencies(rec.launchDependencies),
          pausedSchedules: parseSchedules(rec.schedules),
          quotaPoller: parseQuotaPoller(rec.quotaPoller),
          lessonYield: parseLessonYield(rec.lessonYield),
          timerHealth: parseTimerHealth(rec.timerHealth),
          taskNamer: parseTaskNamer(rec.taskNamer),
          unavailableAgents: parseUnavailableAgents(rec.agentAvailability),
          controlPlane: parseControlPlane(rec.controlPlane),
          healthCacheAgeMs: parseHealthCacheAgeMs(rec.healthCacheAgeMs),
          healthReceivedAtMs: Date.now(),
          healthError: null,
        });
      } catch (err) {
        if (cancelled) return;
        const message = err instanceof Error && err.message ? err.message : 'Network error';
        handleOpsHealth({ healthError: message });
      }
    }

    function onVisibilityChange(): void {
      if (typeof document !== 'undefined' && !document.hidden) {
        void poll();
      }
    }

    void poll();
    if (intervalMs > 0) {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        void poll();
      }, intervalMs);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [handleOpsHealth, intervalMs]);
}
