import { randomUUID } from 'node:crypto';
import { open, readFile, mkdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentSelection } from './agent-types.js';
import { DEFAULT_AGENT_TYPE, normalizeAgentSelection } from './agent-types.js';
import { isValidCron, nextRun, describeCron, minimumCronIntervalMs } from './cron.js';
import type { PlaybookScope } from './playbook.js';
import type { TokenUsage } from './usage-types.js';
import type { LaunchPhaseTimings } from './launch-phase-timings.js';
import type { TerminalReasonCategory, TerminalTransitionSource } from '../shared/contracts/task.js';
import { isModelTier, type ModelTier } from '../shared/contracts/model-tier.js';
import { ScheduleRollupStore, type ScheduleRollup } from './schedule-rollup.js';
import { isCriticalAllowlistedSchedule } from './critical-schedule-rearm.js';

export interface SchedulePlaybook {
  path: string;
  parameters: Record<string, string>;
  /**
   * Pinned tier the playbook is resolved from (`project` | `user` | `plugin`).
   * Optional and additive: a schedule with no `scope` (un-migrated legacy)
   * resolves from the project tier only, exactly as before. See
   * rfc-schedule-playbook-resolution R2/R3.
   */
  scope?: PlaybookScope;
  /** Catalog cwd used to resolve a project-scoped playbook when task cwd differs. */
  sourceCwd?: string;
  /**
   * When present on the playbook reference, the schedule arms an always-running
   * Ralph loop via `launchLoopedPlaybook` on fire (issue #1899 / #1699 WS2.1).
   * Prefer the top-level {@link Schedule.loop} field; this nested form is
   * accepted for create/update convenience and normalized onto the schedule.
   */
  loop?: ScheduleLoopConfig;
}

/**
 * Always-running (Ralph) loop arming config for a schedule (issue #1899 /
 * #1699 WS2.1). Presence of this object — even as `{}` — routes `fire()`
 * through `launchLoopedPlaybook` instead of a one-shot launch, gated behind
 * the WS0.5 relaunch arbiter so two actuators cannot arm duplicate loops for
 * the same schedule unit. Optional fields are reserved schedule-level
 * overrides of playbook loop defaults; the launcher currently uses the
 * playbook's `effectiveLoop` for the actual iteration budget.
 */
export interface ScheduleLoopConfig {
  iterationCap?: number;
  zeroDiffConsecutiveIterations?: number;
  costCapUsd?: number;
  stopPredicate?: string;
}

/** True when a schedule is configured to arm a Ralph loop on fire (#1899). */
export function hasScheduleLoopConfig(
  schedule: { loop?: ScheduleLoopConfig | null },
): boolean {
  return schedule.loop !== undefined && schedule.loop !== null;
}

/** Coerce a persisted / API loop config blob; drops malformed values. */
export function normalizeScheduleLoopConfig(raw: unknown): ScheduleLoopConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const out: ScheduleLoopConfig = {};
  if (typeof candidate.iterationCap === 'number' && Number.isInteger(candidate.iterationCap) && candidate.iterationCap > 0) {
    out.iterationCap = candidate.iterationCap;
  }
  if (
    typeof candidate.zeroDiffConsecutiveIterations === 'number'
    && Number.isInteger(candidate.zeroDiffConsecutiveIterations)
    && candidate.zeroDiffConsecutiveIterations > 0
  ) {
    out.zeroDiffConsecutiveIterations = candidate.zeroDiffConsecutiveIterations;
  }
  if (typeof candidate.costCapUsd === 'number' && Number.isFinite(candidate.costCapUsd) && candidate.costCapUsd > 0) {
    out.costCapUsd = candidate.costCapUsd;
  }
  if (typeof candidate.stopPredicate === 'string' && candidate.stopPredicate.length > 0) {
    out.stopPredicate = candidate.stopPredicate;
  }
  // Presence alone is meaningful (empty `{}` arms a loop with playbook defaults).
  return out;
}

/**
 * Why a schedule is auto-disabled.
 * - `trigger_limit_reached` — finite `maxTriggers` budget exhausted.
 * - `consecutive_failures` — fail-closed pause after N consecutive non-success
 *   terminal runs (issue #2353). Cleared when an operator re-enables the
 *   schedule.
 */
export type ScheduleStopReason = 'trigger_limit_reached' | 'consecutive_failures';
export type ScheduleLastRunStatus = 'completed' | 'cancelled' | 'failed' | 'skipped';

/**
 * Declarative failure policy for a schedule (issue #3085).
 *
 * - `default` (or absent) — the general fleet's behavior: each consecutive
 *   failure slows the schedule down (cadence decay, issue #4186 — see
 *   {@link ScheduleFailureBackoff}) and it stays armed. Before #4186 a streak
 *   crossing `scheduleFailureAlertThreshold` auto-paused it (issue #2353).
 * - `recovery_critical` — a project recovery sentinel whose liveness must
 *   survive sparse provider/boot failures. Declaring it makes recovery
 *   criticality DATA rather than a hard-coded allowlist (the bootstrap set of
 *   #2530 stays a strict subset): the schedule is never auto-paused by a
 *   provider/boot failure streak — it backs off (steering its next fire away
 *   from the boot-broken provider via {@link Schedule.recentProviderFailures})
 *   and raises the edge-triggered operational alert instead of disabling. An
 *   explicit operator hold still wins and is never auto-cleared.
 */
export type ScheduleFailurePolicy = 'default' | 'recovery_critical';

const SCHEDULE_FAILURE_POLICIES: ReadonlySet<string> = new Set(['default', 'recovery_critical']);

export function isScheduleFailurePolicy(value: unknown): value is ScheduleFailurePolicy {
  return typeof value === 'string' && SCHEDULE_FAILURE_POLICIES.has(value);
}

/**
 * One remembered provider/boot failure for a schedule (issue #3085). A durable,
 * per-schedule complement to the process-wide boot-latency monitor
 * (`agent-boot-latency.ts`), whose evidence expires after 10 minutes and needs
 * two samples — too transient for a schedule firing every 30 minutes, which
 * arrives after its prior failure aged out and re-selects the same broken
 * provider. Recorded when a recovery-critical schedule's fire fails on a
 * resolved provider; consulted on the next fire to deprioritize that provider;
 * cleared for a provider that later launches cleanly, and otherwise aged out by
 * the caller's avoidance window so a recovered provider is re-probed.
 */
export interface ScheduleProviderFailure {
  /** Concrete agent type whose launch/boot failed. */
  provider: string;
  /** ISO timestamp the failure was recorded. */
  at: string;
  /** The schedule execution reason code of the failure, when known. */
  reasonCode?: string;
}

/** Max remembered {@link ScheduleProviderFailure} entries per schedule (one per provider suffices). */
export const MAX_RECENT_PROVIDER_FAILURES = 8;

/**
 * Reason codes that attribute a `dispatch_failed` fire to a genuine provider
 * launch/boot failure (issue #3085) — the only failures that should populate a
 * schedule's per-provider {@link recordProviderFailure} memory. Backpressure,
 * config, and lifecycle rejections (`pending_queue_full`, `validation`,
 * `safe_mode`, `project_automation`, …) are not the provider's fault, so a
 * pinned recovery-critical schedule must not remember its healthy pin as
 * boot-broken when it hits one. Mirrors the boot-latency evidence sites in
 * `launch-service.ts`, where the resolved provider is only stamped on the error
 * for these same launch/boot abandonment failures.
 */
export const PROVIDER_BOOT_FAILURE_REASON_CODES = ['launch_error', 'session_gone'] as const;

/** True when a reason code attributes a failed fire to a provider launch/boot failure (issue #3085). */
export function isProviderBootFailureReason(reasonCode: string | undefined): boolean {
  return (PROVIDER_BOOT_FAILURE_REASON_CODES as readonly string[]).includes(reasonCode ?? '');
}

/**
 * Cadence decay after consecutive failures (issue #4186). Instead of parking a
 * failing schedule until a human re-enables it, each consecutive genuine
 * failure doubles the gap to its next fire — 30 min → 1 h → 2 h → 4 h — capped
 * at {@link FAILURE_BACKOFF_MAX_INTERVAL_MS}, and the schedule stays armed. The
 * first successful run clears it. Persisted on the schedule so a restart keeps
 * the slowed cadence. Absent ⇒ no backoff (the configured cron cadence).
 */
export interface ScheduleFailureBackoff {
  /** Backoff level: the consecutive-failure count that set it (≥ 1). */
  level: number;
  /** ISO time before which the runner must not fire this schedule on cron. */
  notBefore: string;
}

/** Longest gap cadence decay may impose between two fires (issue #4186). */
export const FAILURE_BACKOFF_MAX_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * Backoff to persist after a failure streak of `consecutiveFailures` (issue
 * #4186), or `undefined` when there is nothing to slow down (no failure, an
 * unparseable cron, or a cron already slower than the cap).
 *
 * The interval is the cron's shortest gap multiplied by 2^consecutiveFailures,
 * capped at 6 h, so a schedule that already runs less often than every 6 h is
 * never sped up. The shortest gap (not the gap after `anchor`) keeps a
 * clustered cron such as business hours from losing its backoff overnight.
 * `anchor` is the occurrence the failed fire was scheduled for, so fires stay
 * spaced from each other rather than from when the failure was noticed.
 */
export function computeFailureBackoff(
  cron: string,
  consecutiveFailures: number,
  anchor: Date,
): ScheduleFailureBackoff | undefined {
  if (!(consecutiveFailures > 0)) return undefined;
  const cadenceMs = minimumCronIntervalMs(cron);
  if (cadenceMs === null || !(cadenceMs > 0) || cadenceMs >= FAILURE_BACKOFF_MAX_INTERVAL_MS) return undefined;
  // 2^level overflows to Infinity for a huge streak; Math.min still caps it.
  const delayMs = Math.min(cadenceMs * 2 ** consecutiveFailures, FAILURE_BACKOFF_MAX_INTERVAL_MS);
  return {
    level: Math.floor(consecutiveFailures),
    notBefore: new Date(anchor.getTime() + delayMs).toISOString(),
  };
}

/**
 * Next cron occurrence the runner may fire for this schedule: the first cron
 * time after its watermark (`lastScheduledFor`, else `createdAt`) that is also
 * at or after an active {@link ScheduleFailureBackoff.notBefore} (issue #4186).
 * Skipping the occurrences inside the backoff window, instead of leaving them
 * due, keeps the schedule from burst-firing its missed slots once the window
 * ends or a restart runs catch-up.
 */
export function nextScheduledRunFor(
  schedule: Pick<Schedule, 'cron' | 'lastScheduledFor' | 'createdAt' | 'failureBackoff'>,
): Date | null {
  let afterMs = Date.parse(schedule.lastScheduledFor ?? schedule.createdAt);
  const notBeforeMs = schedule.failureBackoff ? Date.parse(schedule.failureBackoff.notBefore) : NaN;
  // `nextRun` returns the first occurrence strictly after `after`, so step back
  // 1 ms to keep an occurrence that lands exactly on `notBefore`.
  if (Number.isFinite(notBeforeMs) && notBeforeMs - 1 > afterMs) afterMs = notBeforeMs - 1;
  return nextRun(schedule.cron, new Date(afterMs));
}

function normalizeFailureBackoff(raw: unknown): ScheduleFailureBackoff | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { level, notBefore } = raw as Record<string, unknown>;
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 1) return undefined;
  if (typeof notBefore !== 'string' || Number.isNaN(Date.parse(notBefore))) return undefined;
  return { level: Math.floor(level), notBefore };
}

const SCHEDULE_LAST_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'cancelled',
  'failed',
  'skipped',
]);

export function isScheduleLastRunStatus(value: unknown): value is ScheduleLastRunStatus {
  return typeof value === 'string' && SCHEDULE_LAST_RUN_STATUSES.has(value);
}

/**
 * Provenance of the current {@link Schedule.operatorHold} (issue #2520).
 *
 * - `operator` — a human established the hold (UI Pause / CLI `disable`, or an
 *   explicit `operatorHold:true` PATCH). Never auto-cleared by re-arm.
 * - `daemon` — an automated fail-closed path set the hold (the #2353
 *   consecutive-failures auto-pause / cascade). Distinguishable so re-arm
 *   (#2196/#2459) and the bulk-recovery command can recover these without
 *   touching operator-set holds.
 *
 * Absent on legacy schedules and whenever no hold is set. The tag exists
 * because a #2353 auto-pause sets `operatorHold:true` on schedules no human
 * ever held, which otherwise makes an automated disable indistinguishable from
 * an operator decision and defeats auto-re-arm.
 */
export type ScheduleHoldSource = 'operator' | 'daemon';
export type ScheduleExecutionTrigger = 'cron' | 'manual';
export type ScheduleExecutionDecision = 'cron_due' | 'manual_run' | 'catch_up' | 'manual_catch_up' | 'stale_catch_up';
export type ScheduleExecutionOutcome =
  /**
   * @deprecated No longer produced (issue #1526 Phase A) — a capacity-queued
   * fire now records {@link queued_capacity} instead, which carries the same
   * meaning plus an explicit reason. Kept in the type only so historical
   * ledger rows persisted before this change still deserialize/render.
   */
  | 'queued'
  /**
   * A schedule fire went through the normal task-submission path and landed
   * as a pending task because the node was at capacity (issue #1526 Phase A
   * / FM8). It queues instead of being dropped — the scheduler's promotion
   * loop launches it once a slot frees.
   */
  | 'queued_capacity'
  /** Preserved launch intent waiting for a required dependency to recover. */
  | 'parked_dependency'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'deduplicated'
  | 'dispatch_failed'
  | 'skipped_active'
  /**
   * @deprecated No longer produced (issue #1526 Phase A) — a capacity fire
   * now goes through the launcher and records `queued_capacity` instead of
   * being dropped. Kept in the type only for historical ledger rows.
   */
  | 'skipped_capacity'
  | 'skipped_draining'
  /**
   * Pre-stop drain during an intentional process restart / redeploy
   * (issue #1983). Distinct from a manual operator drain (`skipped_draining`)
   * so the schedule UI can show "missed due to redeploy" instead of a generic
   * drain. Detected via the short-lived `server-restarting.json` marker that
   * `prod-restart` writes before entering drain.
   */
  | 'skipped_server_restarting'
  /**
   * Operator automation kill-switch engaged (issue #1710 / #1699 WS0.4).
   * Schedule fire suppressed while SAFE MODE is on; not a failure.
   */
  | 'skipped_safe_mode'
  | 'skipped_manual'
  | 'skipped_stale'
  /**
   * Coalesced (issue #1526 Phase A): the previous fire's task is still
   * `pending` (queued_capacity, not yet launched). Distinct from
   * `skipped_active` (previous run actively running) so at most one
   * outstanding queued fire per schedule ever exists — a second fire is
   * skipped rather than stacking another pending task behind the first.
   */
  | 'skipped_coalesced'
  /**
   * A startup catch-up fire was withheld because the WS0.5 relaunch arbiter
   * denied admission (issue #1900 / #1699 WS2.2): another actuator already
   * holds the schedule's relaunch lease, or the post-release backoff window is
   * still live. Prevents a missed run from duplicating a concurrent relaunch.
   */
  | 'skipped_relaunch_locked'
  /**
   * Pinned schedule agent was unavailable and no substitute could launch
   * (issue #1895 / #1699 WS1.3). Fire is parked via the WS0 provider-paused
   * guard rather than recorded as `dispatch_failed`.
   */
  | 'skipped_provider_paused'
  /**
   * Opt-in fail-closed skip when the playbook cwd checkout lags its upstream
   * (issue #2945). Default fires still launch with a briefing warning; this
   * outcome is only recorded when `failOnPlaybookDrift` is set.
   */
  | 'skipped_playbook_drift'
  /**
   * Per-project automation pause (conjunction in front of SAFE MODE).
   * Distinct from `skipped_safe_mode` so a Lucy pause is not greppable as
   * node-wide SAFE MODE. Does not change `schedule.enabled`.
   */
  | 'skipped_project_automation'
  | 'unknown_after_restart';

export type ScheduleExecutionReasonCode =
  | 'none'
  | 'capacity'
  /** Required launch dependency is confirmed degraded or probe-busy. */
  | 'dependency_degraded'
  | 'draining'
  /**
   * Reason code for {@link ScheduleExecutionOutcome.skipped_server_restarting}
   * (issue #1983) — intentional redeploy, not a bare operator drain.
   */
  | 'server_restarting'
  /** Reason code for `skipped_safe_mode` (issue #1710). */
  | 'safe_mode'
  | 'previous_run_active'
  /** Reason code for {@link ScheduleExecutionOutcome.skipped_coalesced}. */
  | 'previous_run_pending'
  | 'manual_catch_up_required'
  | 'missing_cwd'
  | 'missing_playbook'
  | 'validation'
  | 'deduplicated'
  | 'launch_error'
  /**
   * Reason code for a `dispatch_failed` fire rejected by the pending-queue
   * depth limit (issue #1526 Phase C / C3): the node was at capacity AND the
   * pending queue already held `maxPendingTasks` tasks, so queueing the fire
   * was refused. Distinct from generic `launch_error` so schedule ledgers
   * (and the dead-man switch's operator) can see backpressure, not a broken
   * launcher.
   */
  | 'pending_queue_full'
  | 'stale_catch_up'
  /**
   * Reason code for {@link ScheduleExecutionOutcome.skipped_relaunch_locked}
   * (issue #1900): the WS0.5 relaunch arbiter denied the catch-up fire because
   * the schedule's relaunch lease is held or in its post-release backoff.
   */
  | 'relaunch_lease_held'
  /**
   * Pinned agent was unavailable; fire launched on a substitute agent
   * (issue #1895 / #1699 WS1.3). Feeds the WS1.5 provider-health substitution
   * counter and the schedule ledger.
   */
  | 'agent_substituted'
  /**
   * A recovery-critical schedule's round-robin pick was steered off a
   * provider whose boot failed on a prior fire (issue #3085). The launch still
   * succeeded — on the alternate provider — so this is an accepted/backoff
   * outcome, distinct from `agent_substituted` (an unavailable pin) so the
   * ledger shows the durable per-schedule provider avoidance, not a pin gap.
   */
  | 'provider_backoff'
  /**
   * Reason code for {@link ScheduleExecutionOutcome.skipped_provider_paused}
   * (issue #1895): no launchable substitute for an unavailable pin — fire
   * parked rather than dispatched into a known-missing agent.
   */
  | 'provider_paused'
  /**
   * Grok session/OIDC auth is expired or missing, and no non-Grok substitute
   * could launch (issue #2194). Distinct from generic `launch_error` so the
   * ledger/GET /api/schedules surface a readable auth failure instead of a
   * thrashing `dispatch_failed` noise class. Never an API-key path.
   */
  | 'auth_expired'
  /**
   * The backing terminal session/socket for the fire vanished before the
   * launch completed (issue #3075) — the adapter's `SessionGoneError`
   * (`session <id> is gone`). Distinct from generic `launch_error` so the
   * ledger/GET /api/schedules surface "the backing session died" rather than
   * an arbitrary launcher bug. Mirrors `shared/contracts/schedule`.
   */
  | 'session_gone'
  | 'reconciled_after_restart'
  | 'unknown_after_restart'
  /**
   * Cheap probe completed without launching an agent (issue #2569).
   * `probe_quiet` is exit 0 (converged / within grace); `probe_blip` is
   * exit 1 or a probe exec failure — logged, not escalated.
   */
  | 'probe_quiet'
  | 'probe_blip'
  /**
   * Reason code for {@link ScheduleExecutionOutcome.skipped_playbook_drift}
   * (issue #2945): the playbook cwd checkout is behind its upstream tracking
   * ref, or the playbook blob at HEAD differs from the same path upstream.
   */
  | 'playbook_cwd_lag'
  /** Reason code for {@link ScheduleExecutionOutcome.skipped_project_automation}. */
  | 'project_automation';

/**
 * Classified task terminal cause carried onto a schedule execution receipt
 * (issue #2877). Mirrors `shared/contracts/schedule`. Bounded typed fields
 * copied from the fire's task terminal receipt (#2847) at the task→schedule
 * terminal transition, so a schedule row can answer "did this fire time out,
 * fail on the provider, die in a restart, or is it a legacy unknown?" without
 * joining `/api/schedules` back to `/api/tasks`.
 *
 * Deliberately narrow: only the typed classification, the resolved
 * provider/agent type, and the transition timestamp — never a prompt or a raw
 * provider error string. `reasonCode` reuses the task-side
 * {@link TerminalReasonCategory} so classification is identical on both sides.
 */
export interface ScheduleTerminalReason {
  reasonCode: TerminalReasonCategory;
  source: TerminalTransitionSource;
  provider?: string;
  at: string;
}

export interface ScheduleExecutionLedgerEntry {
  id: string;
  scheduleId: string;
  receiptId?: string;
  executionToken?: string;
  trigger: ScheduleExecutionTrigger;
  decision: ScheduleExecutionDecision;
  scheduledFor?: string;
  evaluatedAt: string;
  completedAt?: string;
  taskId?: string;
  blockingTaskId?: string;
  outcome: ScheduleExecutionOutcome;
  reasonCode?: ScheduleExecutionReasonCode;
  message?: string;
  /**
   * Cost/token closeout joined from the fire's task at ledger-write time
   * (issue #1582), so schedule ROI is readable straight off the ledger.
   * Absent when the task carried no `tokenUsage` (e.g. `dispatch_failed`, or a
   * task whose transcript never yielded usage) — never a fabricated zero, so a
   * missing field means "not measured", not "$0 spent".
   */
  tokenUsage?: TokenUsage;
  /**
   * Links to artifacts the fire produced — PR URLs today, extensible to issue
   * URLs / receipt paths — joined from the task's completion digest at
   * ledger-write time (issue #1582). Absent/empty when the task recorded none.
   */
  artifacts?: string[];
  /**
   * Per-phase launch timings for a `dispatch_failed` fire (issue #1589), so a
   * failed launch is diagnosable straight from the ledger without server logs:
   * {@link LaunchPhaseTimings.incompletePhase} names the phase that consumed the
   * time (e.g. the 180s `launch_error` class). Absent on fires that never hit a
   * launch (validation/backpressure rejections) or that succeeded.
   */
  launchPhaseTimings?: LaunchPhaseTimings;
  /**
   * Merge commit SHA of the delivery unit this fire produced (issue #1596),
   * joined from the task's completion digest at ledger-write time. Present only
   * for a fire whose PR MERGED — its absence means "not a merged unit", never a
   * fabricated value. This is the containment key the ROI rollup tests against
   * the last smoke-gate-passed prod SHA to distinguish `merged` from
   * `live-verified` delivery.
   */
  mergeCommit?: string;
  /**
   * Classified task terminal cause joined from the fire's task receipt at the
   * terminal transition (issue #2877). Absent on non-terminal rows and on fires
   * that never reached a task (dispatch/skip outcomes). Mirrors
   * `shared/contracts/schedule`.
   */
  terminalReason?: ScheduleTerminalReason;
  /**
   * Git provenance of the playbook text this fire read (issue #2945). Absent
   * when the playbook is not project-tier, the cwd is not a git worktree, or
   * detection could not run.
   */
  playbookSource?: SchedulePlaybookCheckoutSource;
  /**
   * Provider the fire's rotation/pin would have selected before any
   * per-schedule provider avoidance or substitution (issue #3085). Present only
   * when it differs from {@link attemptedProvider} — i.e. a `provider_backoff`
   * or `agent_substituted` fire — so the ledger distinguishes the originally
   * selected provider from the one actually attempted.
   */
  requestedProvider?: string;
  /**
   * Provider the fire actually attempted (issue #3085) — the resolved concrete
   * agent for a launched fire, or the provider whose boot failed for a
   * `dispatch_failed` fire. Absent when no concrete provider was resolved
   * (validation/backpressure rejections).
   */
  attemptedProvider?: string;
}

/**
 * Per-schedule cap on persisted {@link ScheduleExecutionLedgerEntry} rows
 * (issue #1392). A once-per-minute schedule accrues ~1,440 entries/day, held in
 * memory and re-serialized in full on every reservation — unbounded memory and
 * O(ledger) fsync cost on a long-running node. Bounding the ledger to the
 * newest N rows makes both flat.
 *
 * Consequence for the ROI rollup (issue #1584): `computeScheduleRollup` derives
 * from this ledger and is already a WINDOWED view (it carries `windowStart` /
 * `windowEnd`), so the cap simply narrows that window to the retained rows — it
 * does not break a lifetime contract the rollup never made. At 500 the window
 * spans ~8h for a per-minute schedule and is effectively unbounded for the
 * hourly/daily cadences that dominate, while keeping the per-tick serialization
 * cost a constant rather than O(age).
 */
export const MAX_LEDGER_ENTRIES = 500;

/**
 * Outcomes a ledger row can carry while its run is still mid-flight — the
 * server has recorded a reservation/launch but no terminal result yet. A later
 * completion (`recordTaskTerminalOutcome`) or post-restart reconcile
 * (`reconcileOnStartup`) resolves the row in place by `taskId`, so these rows
 * MUST survive pruning even when they fall outside the newest-N window; dropping
 * one would silently lose the receipt the reconcile depends on. Mirrors the
 * mid-flight set `reconcileOnStartup` keys off (issue #1392 / #1526 Phase A).
 */
const PENDING_LEDGER_OUTCOMES: ReadonlySet<ScheduleExecutionOutcome> = new Set([
  'running',
  'queued',
  'queued_capacity',
  'parked_dependency',
]);

/**
 * True when a ledger row is still awaiting a terminal outcome — see
 * {@link PENDING_LEDGER_OUTCOMES}.
 */
export function isPendingLedgerEntry(entry: ScheduleExecutionLedgerEntry): boolean {
  return PENDING_LEDGER_OUTCOMES.has(entry.outcome);
}

/**
 * Bound a schedule's execution ledger to {@link MAX_LEDGER_ENTRIES} (issue
 * #1392). Keeps the newest `cap` rows (ledger order is chronological — appends
 * push to the tail, in-place updates preserve position) PLUS any pending/
 * unresolved row that would otherwise be pruned, so a live receipt a later
 * reconcile keys off is never dropped. Chronological order is preserved:
 * surviving pending rows from the pruned prefix stay ahead of the retained
 * tail. A no-op when the ledger is already within the cap.
 */
export function pruneExecutionLedger(
  ledger: ScheduleExecutionLedgerEntry[],
  cap: number = MAX_LEDGER_ENTRIES,
): ScheduleExecutionLedgerEntry[] {
  if (cap < 0 || ledger.length <= cap) return ledger;
  const cutoff = ledger.length - cap;
  const tail = ledger.slice(cutoff);
  const survivingPending = ledger.slice(0, cutoff).filter(isPendingLedgerEntry);
  return survivingPending.length === 0 ? tail : [...survivingPending, ...tail];
}

const COALESCABLE_PAUSE_SKIP_OUTCOMES: ReadonlySet<ScheduleExecutionOutcome> = new Set([
  'skipped_project_automation',
  'skipped_safe_mode',
]);

/**
 * Collapse consecutive identical pause-skip entries (`skipped_project_automation`
 * or `skipped_safe_mode`) into the newest entry in each run.
 *
 * A paused project or engaged SAFE MODE does not produce distinct execution work
 * on every cron tick — keeping hundreds of identical skip rows per paused
 * schedule bloats `schedules.json` to megabytes and forces large atomic rewrites
 * on every tick. Retaining the latest row of each continuous pause run preserves
 * liveness, dead-man suppression, and latest-skip timestamps while keeping the
 * ledger compact.
 */
export function coalesceConsecutivePauseSkips(
  ledger: ScheduleExecutionLedgerEntry[],
): ScheduleExecutionLedgerEntry[] {
  if (ledger.length < 2) return ledger;
  const out: ScheduleExecutionLedgerEntry[] = [];
  for (const entry of ledger) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined
      && COALESCABLE_PAUSE_SKIP_OUTCOMES.has(entry.outcome)
      && prev.outcome === entry.outcome
      && prev.reasonCode === entry.reasonCode
      && !prev.taskId
      && !entry.taskId
    ) {
      out[out.length - 1] = entry;
    } else {
      out.push(entry);
    }
  }
  return out;
}

/**
 * Git provenance of the playbook text a fire actually read (issue #2945).
 * Recorded on the schedule receipt so a silent stale checkout cannot hide
 * that the agent ran old instructions.
 */
export interface SchedulePlaybookCheckoutSource {
  /** HEAD commit SHA of the playbook source checkout. */
  ref: string;
  /** Upstream tracking ref, e.g. `origin/main`. */
  upstreamRef?: string;
  /** Commits HEAD is behind `@{u}`. Zero when current. */
  behindBy: number;
  /** True when the playbook blob differs from upstream, or HEAD is behind. */
  drifted: boolean;
}

export interface ScheduleExecutionReceipt {
  id: string;
  scheduleId: string;
  executionToken: string;
  trigger: ScheduleExecutionTrigger;
  decision: ScheduleExecutionDecision;
  scheduledFor?: string;
  evaluatedAt: string;
  taskId?: string;
  status: 'reserved' | 'accepted' | 'terminal' | 'unknown_after_restart';
  playbookSource?: SchedulePlaybookCheckoutSource;
}

export interface ScheduleLatestExecutionStatus {
  receiptId?: string;
  executionToken: string;
  scheduledFor?: string;
  evaluatedAt: string;
  triggeredAt?: string;
  trigger: ScheduleExecutionTrigger;
  taskId?: string;
  outcome: ScheduleExecutionOutcome;
  reasonCode?: ScheduleExecutionReasonCode;
  message?: string;
  /**
   * Classified task terminal cause for the most recent fire (issue #2877), set
   * alongside a terminal `outcome`. Lets `schedulesPausedByFailure` and the UI
   * surface the last classified reason without a task join. Mirrors
   * `shared/contracts/schedule`.
   */
  terminalReason?: ScheduleTerminalReason;
  /**
   * Git provenance of the playbook text the most recent fire read (issue
   * #2945). Absent when detection did not run.
   */
  playbookSource?: SchedulePlaybookCheckoutSource;
  /** Provider the most recent fire would have selected before avoidance (issue #3085). */
  requestedProvider?: string;
  /** Provider the most recent fire actually attempted (issue #3085). */
  attemptedProvider?: string;
}

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  /**
   * Explicit operator hold (issue #2196). When true, critical-schedule recovery
   * re-arm will not re-enable this schedule after outages/restarts. Auto-pause
   * (#2353) also sets this so #2196 cannot unstick a known-dead loop. Issue
   * #2459 may still lift a leftover `consecutive_failures` hold whose last
   * reason was a transient launch_error / overlap-skip that predates the
   * daemon becoming ready. Cleared when the operator re-enables it.
   */
  operatorHold?: boolean;
  /**
   * Provenance of the current {@link operatorHold} (issue #2520). Present only
   * while `operatorHold` is set. `daemon` marks an automated fail-closed hold
   * (#2353 consecutive-failures auto-pause) eligible for automated re-arm;
   * `operator` marks a human hold that re-arm must never auto-clear. Absent on
   * legacy holds (treated as operator-set — fail safe, never auto-cleared).
   */
  holdSource?: ScheduleHoldSource;
  /**
   * ISO timestamp of when the current hold was established (issue #2520). Set
   * alongside {@link operatorHold}; cleared on re-enable. Lets the bulk-recovery
   * command scope to holds predating a fix commit (`--held-before`) and the
   * post-deploy diagnostic list holds older than the running build. Absent on
   * legacy holds (age unknown → treated as old).
   */
  heldAt?: string;
  /**
   * Retired-but-retained flag (issue #2981). An archived schedule is dark
   * everywhere it costs: it never fires (excluded from every {@link
   * ScheduleStore.list} the runner, dead-man, stale-alarm, ops aggregation and
   * status snapshot iterate), so it stops inflating failed/paused counts and
   * drops off `kookr status` — yet it is preserved in the store (persisted, and
   * reachable via {@link ScheduleStore.listArchived} / `get`) so a frozen
   * template or example survives and can be un-archived. This is deliberately
   * distinct from `enabled:false` + `operatorHold`, which leaves the schedule
   * "active": still counted by health checks and still surfaced as paused.
   * Cleared by {@link ScheduleStore.unarchive}.
   */
  archived?: boolean;
  /** ISO timestamp when the schedule was archived (issue #2981). */
  archivedAt?: string;
  /** Optional operator note recorded at archive time (issue #2981). */
  archivedReason?: string;
  cron: string;
  maxTriggers?: number;
  remainingTriggers?: number;
  stopReason?: ScheduleStopReason;
  exhaustedAt?: string;
  playbook: SchedulePlaybook;
  cwd: string;
  /**
   * Optional per-schedule agent pin. When omitted, each fire resolves the live
   * `settings.defaultAgentType` (server default) so schedules track the operator
   * default without re-editing. Set only to force a concrete agent or
   * `round-robin`.
   */
  agentType?: AgentSelection;
  /** Portable model intent resolved against the concrete agent on every fire. */
  modelTier?: ModelTier;
  /**
   * Optional per-schedule reasoning-effort pin (#1518). Forwarded into each
   * spawned task as the launch `effort` (wins over the global per-agent-type
   * default; a per-task override would still win if one were supplied).
   */
  effort?: string;
  /**
   * Optional per-schedule model pin (#1518). Forwarded into each spawned task
   * as the launch `model` (e.g. `claude-fable-5`). No-op when omitted — the
   * agent CLI / env default applies.
   */
  model?: string;
  /**
   * When present, fire() arms an always-running Ralph loop via
   * `launchLoopedPlaybook` instead of a one-shot launch (issue #1899 /
   * #1699 WS2.1). Gated behind the WS0.5 relaunch arbiter so concurrent
   * actuators cannot arm duplicate loops for the same schedule unit.
   * An empty object `{}` is enough — the playbook's `effectiveLoop` supplies
   * iteration budget and stop conditions.
   */
  loop?: ScheduleLoopConfig;
  /**
   * Opt-in fail-closed on playbook cwd lag (issue #2945). Default is warn-and-
   * still-launch: drift is legitimate while iterating in a worktree. When
   * true, a fire whose project-tier playbook checkout is behind its upstream
   * (or whose playbook blob differs from upstream) records
   * `skipped_playbook_drift` and does not launch.
   */
  failOnPlaybookDrift?: boolean;
  /**
   * Declarative failure policy (issue #3085). `recovery_critical` marks a
   * project recovery sentinel that must not be auto-paused by a provider/boot
   * failure streak — recovery criticality as data, not a hard-coded allowlist.
   * Absent ⇒ `default` (the general fail-closed policy). See
   * {@link ScheduleFailurePolicy}.
   */
  failurePolicy?: ScheduleFailurePolicy;
  /**
   * Durable memory of recent provider/boot failures for this schedule (issue
   * #3085), so a low-cadence recovery sentinel can steer its next fire away
   * from a provider whose boot failed on a prior fire even after the global
   * boot-latency window aged that evidence out. Only maintained for a
   * `recovery_critical` schedule; consulted by the runner within an avoidance
   * window and cleared when a provider later launches cleanly. See
   * {@link ScheduleProviderFailure}.
   */
  recentProviderFailures?: ScheduleProviderFailure[];
  /** Legacy dispatch fields kept for migration compatibility. */
  lastRunAt?: string;
  lastRunTaskId?: string;
  /**
   * Coarse status of the most recently recorded fire. Healthy overlap-skips
   * (`skipped_active` / `skipped_coalesced` and the other `skipped_*`
   * deferrals) write `skipped` so a leftover `failed` from an earlier genuine
   * fault cannot keep looking like the last run failed (issue #2568).
   */
  lastRunStatus?: ScheduleLastRunStatus;
  /**
   * Count of consecutive genuine failures (issue #1665). Incremented on a
   * `dispatch_failed` launch or a cancelled/timeout run; reset to 0 on a
   * `completed` run. Overlap-skips (`skipped_active` / `previous_run_active`)
   * do not increment it (issue #2458). Drives the per-schedule failure alert
   * and cadence decay (issue #4186 — see `failureBackoff`). Before #4186 it
   * also drove the fail-closed auto-pause (issue #2353).
   * Absent until the schedule has recorded its first terminal run.
   */
  consecutiveFailures?: number;
  /**
   * Cadence decay from the current failure streak (issue #4186). Set on each
   * genuine failure of a non-recovery-critical schedule, cleared by the first
   * success or an operator re-enable. See {@link ScheduleFailureBackoff}.
   */
  failureBackoff?: ScheduleFailureBackoff;
  /** Cron watermark — used for cadence computation, not UI status. */
  lastScheduledFor?: string;
  lastCronEvaluatedAt?: string;
  latestExecution?: ScheduleLatestExecutionStatus;
  currentExecution?: ScheduleExecutionReceipt;
  executionLedger: ScheduleExecutionLedgerEntry[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Tri-state playbook resolution health. A cache miss (the window before the
 * first scheduler tick, or right after a cwd/path/scope edit) is `unknown` and
 * renders neutral — never `broken`. See rfc-schedule-playbook-resolution R9.
 */
export type PlaybookResolutionState = 'unknown' | 'resolvable' | 'unresolvable';

/**
 * Cache key for a schedule's resolution health. Includes the inputs that
 * determine resolvability, so a source-cwd/path/scope edit invalidates the
 * cached value (the stale entry no longer matches → `unknown`).
 */
export function scheduleResolutionSignature(schedule: Pick<Schedule, 'playbook' | 'cwd'>): string {
  const scope = schedule.playbook.scope ?? 'project';
  return [schedule.playbook.path, scope, schedule.playbook.sourceCwd ?? schedule.cwd].join('\u0000');
}

/** Schedule enriched with computed fields for API responses. */
export interface ScheduleResponse extends Schedule {
  nextRunAt: string | null;
  cronDescription: string;
  /**
   * Cached, off-hot-path playbook resolution health (R9). Computed on the
   * scheduler tick cadence — `enrichSchedule` only reads the cache, never the
   * filesystem. Optional/additive: older servers omit it (treat as `unknown`).
   */
  playbookResolution?: PlaybookResolutionState;
}

export interface ScheduleStatusSnapshot {
  timezone: string;
  runnerStartedAt?: string;
  lastTickCompletedAt?: string;
  catchUpMode: 'auto' | 'manual' | 'off';
  catchUpEnabled: boolean;
  schedulerHealthy: boolean;
  loadError?: string;
  lastError?: string;
  /**
   * Dead-man bounded self-heal counters (issue #1903). Absent when self-heal is
   * unconfigured or has never run. `attempts`/`successes` are cumulative;
   * `escalated` is true while the current starvation episode has exhausted the
   * self-heal cap and is standing on a durable alert.
   * `class: 'auth_expired'` (issue #2195) is set while a pure Grok session-auth
   * episode is in flight — self-heal thrash is skipped for that class.
   */
  deadManSelfHeal?: {
    attempts: number;
    successes: number;
    escalated: boolean;
    class?: 'auth_expired';
  };
  /**
   * Schedules currently auto-paused after consecutive failures (issue #2353).
   * Absent or empty when none are parked this way. Surfaced on
   * `GET /api/health` / schedule status so reflection and sentinels can see
   * fail-closed pauses without scanning every schedule row.
   */
  schedulesPausedByFailure?: Array<{
    id: string;
    name: string;
    consecutiveFailures: number;
    /**
     * Last classified terminal reason that contributed to the fail-closed pause
     * (issue #2877), joined from the schedule's `latestExecution.terminalReason`.
     * Lets recovery logic and operators see WHY a schedule stopped and WHEN,
     * without joining back to `/api/tasks`. Absent on legacy holds with no
     * classified fire.
     */
    lastTerminalReason?: ScheduleTerminalReason;
  }>;
}

export interface ScheduleListResponse {
  revision: number;
  schedules: ScheduleResponse[];
  status: ScheduleStatusSnapshot;
}

export interface CreateScheduleInput {
  name: string;
  cron: string;
  maxTriggers?: number;
  playbook: SchedulePlaybook;
  cwd: string;
  agentType?: AgentSelection;
  modelTier?: ModelTier;
  /** Optional reasoning-effort pin for every run of this schedule (#1518). */
  effort?: string;
  /** Optional model pin for every run of this schedule (#1518). */
  model?: string;
  /**
   * When present, arms a Ralph loop on fire (issue #1899). May also be
   * supplied nested under `playbook.loop` — both normalize onto `Schedule.loop`.
   */
  loop?: ScheduleLoopConfig;
  enabled?: boolean;
  /**
   * Opt-in fail-closed on playbook cwd lag (issue #2945). Default is
   * warn-and-still-launch.
   */
  failOnPlaybookDrift?: boolean;
  /**
   * Declarative failure policy (issue #3085). Set `recovery_critical` for a
   * project recovery sentinel that must survive sparse provider/boot failures.
   * Omit ⇒ `default`.
   */
  failurePolicy?: ScheduleFailurePolicy;
}

export interface UpdateScheduleDefinitionInput {
  name?: string;
  cron?: string;
  maxTriggers?: number | null;
  playbook?: SchedulePlaybook;
  cwd?: string;
  /**
   * Pin a concrete agent / round-robin, or pass `null` to clear a previous pin
   * so the schedule follows the server default again.
   */
  agentType?: AgentSelection | null;
  /** Set a tier, pass null to clear it, or omit to leave unchanged. */
  modelTier?: ModelTier | null;
  /** Set to a string to pin; omit to leave unchanged. */
  effort?: string;
  /** Set to a string to pin; omit to leave unchanged. */
  model?: string;
  /**
   * Set to arm loop-on-fire; pass `null` to clear a previously armed loop
   * config (issue #1899). Omit to leave unchanged. Nested `playbook.loop` is
   * also accepted and merges onto the top-level field.
   */
  loop?: ScheduleLoopConfig | null;
  /**
   * Set to opt into fail-closed playbook cwd lag; pass `null` to clear
   * (issue #2945). Omit to leave unchanged.
   */
  failOnPlaybookDrift?: boolean | null;
  /**
   * Set the declarative failure policy (issue #3085); pass `null` to clear back
   * to `default`. Omit to leave unchanged.
   */
  failurePolicy?: ScheduleFailurePolicy | null;
}


/**
 * Resolve the agent selection a schedule should launch with.
 * Explicit pin wins; otherwise the live server default (or code default).
 */
export function resolveScheduleAgentSelection(
  schedule: Pick<Schedule, 'agentType'>,
  getDefaultAgentType?: () => AgentSelection,
): AgentSelection {
  return schedule.agentType ?? getDefaultAgentType?.() ?? DEFAULT_AGENT_TYPE;
}

/**
 * Upsert a provider/boot failure into a schedule's {@link ScheduleProviderFailure}
 * memory (issue #3085), replacing any prior entry for the same provider so the
 * timestamp always reflects the most recent failure. Returns a NEW bounded
 * array (newest last), capped at {@link MAX_RECENT_PROVIDER_FAILURES}. Pure.
 */
export function recordProviderFailure(
  existing: readonly ScheduleProviderFailure[] | undefined,
  provider: string,
  at: string,
  reasonCode?: string,
  cap: number = MAX_RECENT_PROVIDER_FAILURES,
): ScheduleProviderFailure[] {
  const withoutProvider = (existing ?? []).filter((f) => f.provider !== provider);
  const entry: ScheduleProviderFailure = { provider, at, ...(reasonCode ? { reasonCode } : {}) };
  const next = [...withoutProvider, entry];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * Drop a provider's entry from a schedule's failure memory (issue #3085) — a
 * provider that later launches cleanly has proven healthy for this schedule.
 * Returns a NEW array, or `undefined` when nothing remains (so the field can be
 * dropped rather than persisted empty). Pure.
 */
export function clearProviderFailure(
  existing: readonly ScheduleProviderFailure[] | undefined,
  provider: string,
): ScheduleProviderFailure[] | undefined {
  if (!existing || existing.length === 0) return undefined;
  const next = existing.filter((f) => f.provider !== provider);
  return next.length === 0 ? undefined : next;
}

/**
 * The set of providers a schedule should avoid on its next fire (issue #3085):
 * remembered failures whose timestamp is within `windowMs` of `nowMs`. Older
 * entries are stale — the provider has had time to recover and is re-probed by
 * a real fire. Pure; order follows the stored list.
 */
export function providersToAvoid(
  schedule: Pick<Schedule, 'recentProviderFailures'>,
  nowMs: number,
  windowMs: number,
): string[] {
  const failures = schedule.recentProviderFailures;
  if (!failures || failures.length === 0 || !(windowMs > 0)) return [];
  const cutoff = nowMs - windowMs;
  const out: string[] = [];
  for (const f of failures) {
    const atMs = Date.parse(f.at);
    if (!Number.isNaN(atMs) && atMs >= cutoff && !out.includes(f.provider)) {
      out.push(f.provider);
    }
  }
  return out;
}

export class ScheduleValidationError extends Error {
  fieldErrors?: Record<string, string>;

  constructor(message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'ScheduleValidationError';
    this.fieldErrors = fieldErrors;
  }
}

export function isValidMaxTriggers(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function isTriggerLimitExhausted(schedule: Pick<Schedule, 'maxTriggers' | 'remainingTriggers'>): boolean {
  if (schedule.maxTriggers === undefined) return false;
  return (schedule.remainingTriggers ?? schedule.maxTriggers) <= 0;
}

export class ScheduleStore {
  private schedules = new Map<string, Schedule>();
  private filePath: string;
  private persistChain: Promise<void> = Promise.resolve();
  private revision = 0;
  private loadError?: string;
  /**
   * Off-hot-path resolution-health cache (R9), keyed by schedule id. The
   * scheduler tick writes it; `enrichSchedule` reads it without any FS access.
   * A stale entry (signature mismatch after an edit) reads back as `unknown`.
   */
  private resolutionCache = new Map<string, { signature: string; resolvable: boolean }>();
  /**
   * Durable per-schedule ROI rollup (issue #1584). Materialized incrementally
   * at ledger-write time and reconciled from the ledger on {@link load}, so
   * schedule ROI is readable in O(1) without any on-request scan.
   */
  private rollupStore: ScheduleRollupStore;

  constructor(kookrDir: string) {
    this.filePath = join(kookrDir, 'schedules.json');
    this.rollupStore = new ScheduleRollupStore(kookrDir);
  }

  async load(): Promise<void> {
    try {
      const content = await readFile(this.filePath, 'utf-8');
      const data = JSON.parse(content);
      if (Array.isArray(data)) {
        for (const raw of data) {
          const schedule = normalizeSchedule(raw);
          if (schedule) {
            this.schedules.set(schedule.id, schedule);
          }
        }
      } else {
        this.loadError = `Unexpected schedule file format: ${this.filePath}`;
      }
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        this.loadError = undefined;
      } else {
        this.loadError = err instanceof Error
          ? `Failed to load schedules: ${err.message}`
          : `Failed to load schedules: ${String(err)}`;
        this.schedules.clear();
      }
    } finally {
      this.bumpRevision();
    }
    // Reconcile the durable rollup against the freshly-loaded ledger — a
    // missing/deleted/corrupt/stale rollup store self-heals from the ledger.
    await this.rollupStore.load(this.list());
  }

  /** Materialized ROI rollup for one schedule (O(1); no ledger scan). */
  getRollup(id: string): ScheduleRollup | undefined {
    return this.rollupStore.get(id);
  }

  /** Materialized ROI rollups for the whole fleet (O(n); no ledger scan). */
  listRollups(): ScheduleRollup[] {
    return this.rollupStore.list();
  }

  /**
   * Record a passed post-deploy smoke gate at `deployedSha` (issue #1596),
   * flipping every merged unit whose merge commit that SHA contains to
   * live-verified. The `isContained` predicate answers "is this merge commit an
   * ancestor of the deployed SHA?" — resolved by the caller via git ancestry,
   * OFF the request path (a deploy event, not a hot-path read). This store owns
   * the schedule ledgers, so it enumerates every merged unit's commit here and
   * hands the resolved live set to the rollup store; a failed smoke gate never
   * calls this, so counts stay unchanged (the failed-deploy invariant).
   */
  async recordDeployVerification(
    deployedSha: string,
    isContained: (mergeCommit: string) => boolean | Promise<boolean>,
  ): Promise<void> {
    // Unique merge commits across the fleet — each tested for containment once.
    const candidates = new Set<string>();
    for (const schedule of this.schedules.values()) {
      for (const entry of schedule.executionLedger) {
        if (entry.mergeCommit) candidates.add(entry.mergeCommit);
      }
    }
    const verified: string[] = [];
    for (const commit of candidates) {
      if (await isContained(commit)) verified.push(commit);
    }
    this.rollupStore.applyDeployVerification(this.list(), deployedSha, verified);
    this.bumpRevision();
  }

  getLoadError(): string | undefined {
    return this.loadError;
  }

  /**
   * Active (non-archived) schedules. This is the fleet the runner fires and
   * that health checks, the status snapshot and ROI/attribution aggregation
   * iterate — archived schedules are dark and excluded here by design (issue
   * #2981), so retiring a loop drops it off every one of those surfaces at
   * once. Persistence and archive management read the full set separately
   * ({@link listAll} / {@link listArchived}) so archived rows are never
   * lost on the next write.
   */
  list(): Schedule[] {
    return Array.from(this.schedules.values()).filter((s) => !s.archived);
  }

  /**
   * Every schedule, archived rows included. Use this — never {@link list} —
   * for work that must still reach a retired row: persistence, admin views,
   * and terminal bookkeeping for a run that was ALREADY launched (closing out
   * its ledger entry and receipt). A run archived mid-flight must still be
   * closed out, otherwise its ledger row stays `running` forever and poisons
   * the rollup that un-archiving rematerializes (issue #2981).
   */
  listAll(): Schedule[] {
    return Array.from(this.schedules.values());
  }

  /** Archived (retired-but-retained) schedules only (issue #2981). */
  listArchived(): Schedule[] {
    return Array.from(this.schedules.values()).filter((s) => s.archived === true);
  }

  listWithComputed(): ScheduleResponse[] {
    return this.list().map((s) => enrichSchedule(s, this.resolutionStateFor(s)));
  }

  /** Archived schedules enriched for API/CLI display (issue #2981). */
  listArchivedWithComputed(): ScheduleResponse[] {
    return this.listArchived().map((s) => enrichSchedule(s, this.resolutionStateFor(s)));
  }

  get(id: string): Schedule | undefined {
    return this.schedules.get(id);
  }

  getWithComputed(id: string): ScheduleResponse | undefined {
    const s = this.schedules.get(id);
    return s ? enrichSchedule(s, this.resolutionStateFor(s)) : undefined;
  }

  /**
   * Record the tick-cadence resolution-health result for a schedule (R9).
   * Called by the scheduler runner; never reads the filesystem here.
   */
  setPlaybookResolution(id: string, signature: string, resolvable: boolean): void {
    this.resolutionCache.set(id, { signature, resolvable });
  }

  private resolutionStateFor(s: Schedule): PlaybookResolutionState {
    const entry = this.resolutionCache.get(s.id);
    if (!entry || entry.signature !== scheduleResolutionSignature(s)) return 'unknown';
    return entry.resolvable ? 'resolvable' : 'unresolvable';
  }

  getRevision(): number {
    return this.revision;
  }

  create(input: CreateScheduleInput): Schedule {
    if (!input.name?.trim()) throw new ScheduleValidationError('name is required', { name: 'Required' });
    if (!isValidCron(input.cron)) throw new ScheduleValidationError('Invalid cron expression', { cron: 'Invalid cron expression' });
    if (input.maxTriggers !== undefined && !isValidMaxTriggers(input.maxTriggers)) {
      throw new ScheduleValidationError('Invalid trigger limit', { maxTriggers: 'Must be a positive integer' });
    }
    if (!input.playbook?.path) throw new ScheduleValidationError('playbook.path is required', { playbook: 'Required' });
    if (!input.cwd?.trim()) throw new ScheduleValidationError('cwd is required', { cwd: 'Required' });
    if (input.modelTier !== undefined && !isModelTier(input.modelTier)) {
      throw new ScheduleValidationError('Invalid model tier', { modelTier: 'Must be one of: small' });
    }
    if (input.modelTier !== undefined && (input.model !== undefined || input.effort !== undefined)) {
      throw new ScheduleValidationError('Conflicting model policy', {
        modelTier: 'Cannot be combined with model or effort pins',
      });
    }
    if (input.failurePolicy !== undefined && !isScheduleFailurePolicy(input.failurePolicy)) {
      throw new ScheduleValidationError('Invalid failure policy', {
        failurePolicy: 'Must be one of: default, recovery_critical',
      });
    }

    const now = new Date().toISOString();
    // Accept loop config at the top level or nested under playbook (issue #1899).
    const loop = normalizeScheduleLoopConfig(input.loop ?? input.playbook?.loop);
    const schedule: Schedule = {
      id: randomUUID(),
      name: input.name.trim(),
      enabled: input.enabled ?? true,
      cron: input.cron.trim(),
      ...(input.maxTriggers !== undefined ? {
        maxTriggers: input.maxTriggers,
        remainingTriggers: input.maxTriggers,
      } : {}),
      playbook: {
        path: input.playbook.path,
        parameters: { ...(input.playbook.parameters ?? {}) },
        ...(input.playbook.scope ? { scope: input.playbook.scope } : {}),
        ...(input.playbook.sourceCwd ? { sourceCwd: input.playbook.sourceCwd } : {}),
      },
      cwd: input.cwd,
      // Omit agentType when unset so fire-time resolves settings.defaultAgentType.
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      ...(input.modelTier !== undefined ? { modelTier: input.modelTier } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(loop ? { loop } : {}),
      ...(input.failOnPlaybookDrift === true ? { failOnPlaybookDrift: true } : {}),
      ...(input.failurePolicy && input.failurePolicy !== 'default'
        ? { failurePolicy: input.failurePolicy }
        : {}),
      executionLedger: [],
      createdAt: now,
      updatedAt: now,
    };

    this.schedules.set(schedule.id, schedule);
    this.syncRollup(schedule);
    this.bumpRevision();
    return schedule;
  }

  /**
   * Bring one schedule's ROI rollup in line with the row just written. THE
   * single place the "an archived schedule carries no rollup" invariant lives
   * (issue #2981) — every write path routes through here so no door is left
   * open. An archived row contributes nothing to fleet ROI, so any write to it
   * (an operator edit, an enable/disable toggle, or the close-out of a run that
   * was in flight when it was archived) keeps its rollup dropped rather than
   * re-materializing the one `archive()` deliberately removed. For a live row
   * this is the incremental, bounded write-path update: recompute only THIS
   * schedule's rollup from its ledger — never a full-fleet rescan (issue #1584).
   */
  private syncRollup(schedule: Schedule): void {
    if (schedule.archived) this.rollupStore.remove(schedule.id);
    else this.rollupStore.updateFromSchedule(schedule);
  }

  updateDefinition(id: string, patch: UpdateScheduleDefinitionInput): Schedule {
    const existing = this.schedules.get(id);
    if (!existing) throw new ScheduleValidationError(`Schedule not found: ${id}`);

    if (patch.cron !== undefined && !isValidCron(patch.cron)) {
      throw new ScheduleValidationError('Invalid cron expression', { cron: 'Invalid cron expression' });
    }
    if (patch.maxTriggers !== undefined && patch.maxTriggers !== null && !isValidMaxTriggers(patch.maxTriggers)) {
      throw new ScheduleValidationError('Invalid trigger limit', { maxTriggers: 'Must be a positive integer' });
    }
    const nextModelTier = patch.modelTier === null ? undefined : (patch.modelTier ?? existing.modelTier);
    const nextEffort = patch.effort ?? existing.effort;
    const nextModel = patch.model ?? existing.model;
    if (nextModelTier !== undefined && !isModelTier(nextModelTier)) {
      throw new ScheduleValidationError('Invalid model tier', { modelTier: 'Must be one of: small' });
    }
    if (nextModelTier !== undefined && (nextModel !== undefined || nextEffort !== undefined)) {
      throw new ScheduleValidationError('Conflicting model policy', {
        modelTier: 'Cannot be combined with model or effort pins',
      });
    }

    if (
      patch.failurePolicy !== undefined
      && patch.failurePolicy !== null
      && !isScheduleFailurePolicy(patch.failurePolicy)
    ) {
      throw new ScheduleValidationError('Invalid failure policy', {
        failurePolicy: 'Must be one of: default, recovery_critical',
      });
    }
    const {
      maxTriggers,
      loop: patchLoop,
      playbook: patchPlaybook,
      agentType: patchAgentType,
      modelTier: patchModelTier,
      failOnPlaybookDrift: patchFailOnPlaybookDrift,
      failurePolicy: patchFailurePolicy,
      ...rest
    } = patch;
    const nextTriggerState = computeUpdatedTriggerState(existing, maxTriggers, new Date().toISOString());
    // Loop config update (issue #1899): top-level `null` clears; nested
    // `playbook.loop` is accepted; omit leaves the existing value.
    const nextLoop = resolveUpdatedLoopConfig(patchLoop, patchPlaybook?.loop);
    const updated: Schedule = {
      ...existing,
      ...rest,
      // agentType: null clears the pin (follow server default); string sets it;
      // omit leaves the existing pin. Spreading undefined would not delete the key.
      ...(patchAgentType === null
        ? {}
        : patchAgentType !== undefined
          ? { agentType: patchAgentType }
          : {}),
      ...(patchModelTier === null
        ? {}
        : patchModelTier !== undefined
          ? { modelTier: patchModelTier }
          : {}),
      ...nextTriggerState,
      ...(patchPlaybook ? {
        playbook: {
          path: patchPlaybook.path,
          parameters: { ...(patchPlaybook.parameters ?? {}) },
          // Merge-carry, never reconstruct-and-drop: an update that omits
          // `scope` preserves the already-pinned tier (R2). Prevents an API
          // client sending only path+parameters from un-pinning a schedule.
          ...((patchPlaybook.scope ?? existing.playbook.scope)
            ? { scope: patchPlaybook.scope ?? existing.playbook.scope }
            : {}),
          ...((patchPlaybook.sourceCwd ?? existing.playbook.sourceCwd)
            ? { sourceCwd: patchPlaybook.sourceCwd ?? existing.playbook.sourceCwd }
            : {}),
        },
      } : {}),
      ...(nextLoop !== undefined
        ? (nextLoop === null ? { loop: undefined } : { loop: nextLoop })
        : {}),
      ...(patchFailOnPlaybookDrift === true
        ? { failOnPlaybookDrift: true }
        : {}),
      // failurePolicy: `null` (or `default`) clears; a valid policy sets it;
      // omit leaves the existing value (issue #3085).
      ...(patchFailurePolicy && patchFailurePolicy !== 'default'
        ? { failurePolicy: patchFailurePolicy }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    // Explicit clear: spreading `{ loop: undefined }` leaves a key behind on
    // some runtimes; delete so hasScheduleLoopConfig sees absence.
    if (nextLoop === null) {
      delete updated.loop;
    }
    if (patchAgentType === null) {
      delete updated.agentType;
    }
    if (patchModelTier === null) {
      delete updated.modelTier;
    }
    if (patchFailOnPlaybookDrift === false || patchFailOnPlaybookDrift === null) {
      delete updated.failOnPlaybookDrift;
    }
    // Explicit clear of the failure policy (issue #3085): `null` or `default`
    // returns the schedule to the general fail-closed policy.
    if (patchFailurePolicy === null || patchFailurePolicy === 'default') {
      delete updated.failurePolicy;
    }
    this.schedules.set(id, updated);
    this.syncRollup(updated);
    this.bumpRevision();
    return updated;
  }

  /**
   * Toggle enabled (issue #2196 hold semantics).
   *
   * - Re-enable: clears {@link Schedule.operatorHold} (operator unparks).
   * - Disable with `operatorHold: true`: park against recovery re-arm.
   * - Disable with `operatorHold: false`: leave re-armable (test/ops escape).
   * - Disable with hold omitted: for **critical allowlisted** schedules, set
   *   hold automatically so UI Pause / CLI disable do not thrash with the
   *   60s recovery re-arm loop; for other schedules, preserve existing hold.
   *   Legacy critical schedules already disabled without a hold remain
   *   re-armable until recovery re-enables them once.
   */
  setEnabled(
    id: string,
    enabled: boolean,
    opts?: { operatorHold?: boolean },
  ): Schedule {
    const existing = this.schedules.get(id);
    if (!existing) throw new ScheduleValidationError(`Schedule not found: ${id}`);
    const updated: Schedule = {
      ...existing,
      enabled,
      updatedAt: new Date().toISOString(),
    };
    if (enabled) {
      // Manual enable clears any hold — the operator is unparking.
      delete updated.operatorHold;
      delete updated.holdSource;
      delete updated.heldAt;
    } else if (opts?.operatorHold === true) {
      // Explicit operator hold (UI Pause / CLI disable / operatorHold PATCH):
      // tag its provenance so re-arm never auto-clears it (issue #2520).
      updated.operatorHold = true;
      updated.holdSource = 'operator';
      updated.heldAt = updated.updatedAt;
    } else if (opts?.operatorHold === false) {
      delete updated.operatorHold;
      delete updated.holdSource;
      delete updated.heldAt;
    } else if (isCriticalAllowlistedSchedule(existing)) {
      // Hold omitted: park critical schedules on intentional disable so UI
      // Pause / CLI disable do not fight recovery re-arm every tick.
      // Non-critical schedules: leave any existing hold state alone.
      // An intentional operator disable — tag as operator-sourced (issue #2520).
      updated.operatorHold = true;
      updated.holdSource = 'operator';
      updated.heldAt = updated.updatedAt;
    }
    this.schedules.set(id, updated);
    this.syncRollup(updated);
    this.bumpRevision();
    return updated;
  }

  /**
   * Archive a schedule (issue #2981) — retire it without deleting it. Sets the
   * {@link Schedule.archived} tombstone so it is excluded from {@link list}
   * (and therefore from firing, health checks, the status snapshot and ROI
   * attribution) while the row itself is kept for audit / un-archive. An
   * archived schedule contributes nothing to fleet ROI, so its rollup is
   * dropped to keep attribution clean; the rollup rematerializes from the
   * ledger on un-archive. Idempotent-ish: re-archiving refreshes `archivedAt`.
   *
   * Archiving mid-run is allowed and does NOT abandon the in-flight run: the
   * terminal-outcome and boot-reconcile paths resolve schedules through
   * {@link listAll}, so an already-launched task still closes out its
   * ledger row and receipt after the archive. Only *firing* is gated on
   * archive state.
   */
  archive(id: string, reason?: string): Schedule {
    const existing = this.schedules.get(id);
    if (!existing) throw new ScheduleValidationError(`Schedule not found: ${id}`);
    const now = new Date().toISOString();
    const trimmedReason = reason?.trim();
    const updated: Schedule = {
      ...existing,
      archived: true,
      archivedAt: now,
      ...(trimmedReason ? { archivedReason: trimmedReason } : {}),
      updatedAt: now,
    };
    if (!trimmedReason) delete updated.archivedReason;
    this.schedules.set(id, updated);
    this.syncRollup(updated);
    this.bumpRevision();
    return updated;
  }

  /**
   * Un-archive a schedule (issue #2981) — clear the {@link Schedule.archived}
   * tombstone so it returns to the active fleet in whatever enabled/hold state
   * it carried before. Its ROI rollup rematerializes from the retained ledger.
   */
  unarchive(id: string): Schedule {
    const existing = this.schedules.get(id);
    if (!existing) throw new ScheduleValidationError(`Schedule not found: ${id}`);
    const updated: Schedule = { ...existing, updatedAt: new Date().toISOString() };
    delete updated.archived;
    delete updated.archivedAt;
    delete updated.archivedReason;
    this.schedules.set(id, updated);
    this.syncRollup(updated);
    this.bumpRevision();
    return updated;
  }

  delete(id: string): boolean {
    const deleted = this.schedules.delete(id);
    if (deleted) {
      this.resolutionCache.delete(id);
      this.rollupStore.remove(id);
      this.bumpRevision();
    }
    return deleted;
  }

  replace(schedule: Schedule): void {
    const stored: Schedule = {
      ...schedule,
      updatedAt: new Date().toISOString(),
    };
    this.schedules.set(schedule.id, stored);
    this.syncRollup(stored);
    this.bumpRevision();
  }

  async persist(): Promise<void> {
    if (this.loadError) {
      // Refuse to overwrite an unparseable/unreadable schedules.json with an
      // empty in-memory map (matching SettingsStore #2085). Preserving the file
      // lets the operator repair it instead of losing every schedule on restart.
      throw new Error(
        `Cannot persist schedules while loadError is set (${this.loadError}). Repair or remove ${this.filePath} and restart Kookr before modifying schedules.`,
      );
    }
    const write = this.persistChain.then(async () => {
      await this.writeSchedules();
      // Persist the derived rollup alongside the ledger so it survives a
      // restart. It is always reconciled against the ledger on load, so a
      // failed/partial rollup write self-heals on next boot.
      await this.rollupStore.persist();
    });
    // Keep the internal tail usable after a failed write, while callers still observe this write's rejection.
    this.persistChain = write.catch(() => {});
    return write;
  }

  private async writeSchedules(): Promise<void> {
    // Compact JSON — persist is on a hot path (every replace/update chains here).
    // Load still accepts pretty-printed legacy files via JSON.parse (#2217).
    // Serialize the FULL set, not `list()` — archived schedules (issue #2981)
    // are excluded from `list()` but must survive the write, else retiring a
    // loop would silently delete it on the next persist.
    const data = JSON.stringify(this.listAll());
    const tmpPath = join(dirname(this.filePath), `.schedules-${randomUUID()}.tmp`);
    await mkdir(dirname(this.filePath), { recursive: true });
    let renamed = false;
    try {
      const fh = await open(tmpPath, 'w');
      try {
        await fh.writeFile(data, 'utf-8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmpPath, this.filePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try { await unlink(tmpPath); } catch { /* best-effort temp cleanup */ }
      }
    }
  }

  private bumpRevision(): void {
    this.revision += 1;
  }
}

function normalizeSchedule(raw: unknown): Schedule | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<Schedule>;
  if (!candidate.id || !candidate.cron || !candidate.playbook?.path || !candidate.cwd) {
    return null;
  }

  const normalized: Schedule = {
    id: String(candidate.id),
    name: typeof candidate.name === 'string' ? candidate.name : 'Unnamed schedule',
    enabled: candidate.enabled ?? true,
    // Durable operator hold (issue #2196) — only rehydrate explicit true.
    ...(candidate.operatorHold === true ? { operatorHold: true } : {}),
    // Hold provenance + timestamp (issue #2520) — only meaningful while held.
    ...(candidate.operatorHold === true
      && (candidate.holdSource === 'operator' || candidate.holdSource === 'daemon')
      ? { holdSource: candidate.holdSource }
      : {}),
    ...(candidate.operatorHold === true && typeof candidate.heldAt === 'string'
      ? { heldAt: candidate.heldAt }
      : {}),
    // Archived tombstone (issue #2981) — only rehydrate an explicit true, and
    // carry its metadata so a retired loop stays retired (and auditable) across
    // a restart. Absent metadata degrades gracefully.
    ...(candidate.archived === true ? { archived: true } : {}),
    ...(candidate.archived === true && typeof candidate.archivedAt === 'string'
      ? { archivedAt: candidate.archivedAt }
      : {}),
    ...(candidate.archived === true && typeof candidate.archivedReason === 'string'
      ? { archivedReason: candidate.archivedReason }
      : {}),
    cron: String(candidate.cron),
    ...normalizeTriggerState(candidate),
    playbook: {
      path: String(candidate.playbook.path),
      parameters: { ...(candidate.playbook.parameters ?? {}) },
      // Carry an already-persisted scope through normalization so it survives
      // a reload (R2). Preserved as-is (even an unrecognised value) so the
      // resolver — not normalization — decides resolvability.
      ...(typeof candidate.playbook.scope === 'string'
        ? { scope: candidate.playbook.scope as PlaybookScope }
        : {}),
      ...(typeof candidate.playbook.sourceCwd === 'string'
        ? { sourceCwd: candidate.playbook.sourceCwd }
        : {}),
    },
    cwd: String(candidate.cwd),
    // Preserve absence: do not rehydrate missing agentType to DEFAULT_AGENT_TYPE
    // so schedules can inherit the live server default at fire time.
    ...(typeof candidate.agentType === 'string' && candidate.agentType.trim() !== ''
      ? { agentType: normalizeAgentSelection(candidate.agentType) }
      : {}),
    ...(isModelTier(candidate.modelTier) ? { modelTier: candidate.modelTier } : {}),
    ...(typeof candidate.effort === 'string' ? { effort: candidate.effort } : {}),
    ...(typeof candidate.model === 'string' ? { model: candidate.model } : {}),
    // Carry a persisted loop config so schedule-armed Ralph loops survive
    // reload (issue #1899). Nested playbook.loop is also accepted for legacy
    // writes that stored it under the playbook reference.
    ...(() => {
      const loop = normalizeScheduleLoopConfig(
        candidate.loop ?? (candidate.playbook as SchedulePlaybook | undefined)?.loop,
      );
      return loop ? { loop } : {};
    })(),
    ...(candidate.failOnPlaybookDrift === true ? { failOnPlaybookDrift: true } : {}),
    // Declarative failure policy (issue #3085) — only rehydrate a recognised
    // non-default value; anything else degrades to the general policy.
    ...(candidate.failurePolicy && candidate.failurePolicy !== 'default'
      && isScheduleFailurePolicy(candidate.failurePolicy)
      ? { failurePolicy: candidate.failurePolicy }
      : {}),
    // Durable provider-failure memory (issue #3085). Legacy schedules predate
    // it; drop malformed entries rather than trust them.
    ...(() => {
      const failures = normalizeRecentProviderFailures(candidate.recentProviderFailures);
      return failures.length > 0 ? { recentProviderFailures: failures } : {};
    })(),
    createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : new Date().toISOString(),
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : new Date().toISOString(),
    ...(typeof candidate.lastRunAt === 'string' ? { lastRunAt: candidate.lastRunAt } : {}),
    ...(typeof candidate.lastRunTaskId === 'string' ? { lastRunTaskId: candidate.lastRunTaskId } : {}),
    ...(isScheduleLastRunStatus(candidate.lastRunStatus)
      ? { lastRunStatus: candidate.lastRunStatus }
      : {}),
    ...(typeof candidate.consecutiveFailures === 'number'
      && Number.isFinite(candidate.consecutiveFailures)
      && candidate.consecutiveFailures > 0
      ? { consecutiveFailures: Math.floor(candidate.consecutiveFailures) }
      : {}),
    // Cadence decay (issue #4186). Schedules persisted before it have none.
    ...(() => {
      const backoff = normalizeFailureBackoff(candidate.failureBackoff);
      return backoff ? { failureBackoff: backoff } : {};
    })(),
    ...(typeof candidate.lastScheduledFor === 'string' ? { lastScheduledFor: candidate.lastScheduledFor } : {}),
    ...(typeof candidate.lastCronEvaluatedAt === 'string' ? { lastCronEvaluatedAt: candidate.lastCronEvaluatedAt } : {}),
    ...(candidate.latestExecution ? { latestExecution: normalizeLatestExecution(candidate.latestExecution) } : {}),
    ...(candidate.currentExecution ? { currentExecution: normalizeCurrentExecution(candidate.currentExecution) } : {}),
    executionLedger: normalizeExecutionLedger(candidate.executionLedger),
  };

  return normalized;
}

/**
 * Rehydrate a schedule's {@link ScheduleProviderFailure} memory (issue #3085),
 * dropping malformed entries and bounding to {@link MAX_RECENT_PROVIDER_FAILURES}
 * newest so a legacy oversized blob converges on first read.
 */
function normalizeRecentProviderFailures(raw: unknown): ScheduleProviderFailure[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleProviderFailure[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ScheduleProviderFailure>;
    if (typeof candidate.provider !== 'string' || candidate.provider.length === 0) continue;
    if (typeof candidate.at !== 'string' || Number.isNaN(Date.parse(candidate.at))) continue;
    out.push({
      provider: candidate.provider,
      at: candidate.at,
      ...(typeof candidate.reasonCode === 'string' && candidate.reasonCode.length > 0
        ? { reasonCode: candidate.reasonCode }
        : {}),
    });
  }
  return out.length > MAX_RECENT_PROVIDER_FAILURES
    ? out.slice(out.length - MAX_RECENT_PROVIDER_FAILURES)
    : out;
}

function normalizeExecutionLedger(raw: unknown): ScheduleExecutionLedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries = raw.flatMap((item) => {
    const entry = normalizeExecutionLedgerEntry(item);
    return entry ? [entry] : [];
  });
  // Bound a legacy ledger that grew unbounded before the cap existed (issue
  // #1392) and collapse repeated pause-skip runs — a node loading an oversized
  // schedules.json converges on first read rather than carrying bloat forward.
  return pruneExecutionLedger(coalesceConsecutivePauseSkips(entries));
}

function normalizeExecutionLedgerEntry(raw: unknown): ScheduleExecutionLedgerEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<ScheduleExecutionLedgerEntry>;
  if (
    !candidate.id
    || !candidate.scheduleId
    || !candidate.trigger
    || !candidate.decision
    || !candidate.evaluatedAt
    || !candidate.outcome
  ) {
    return undefined;
  }
  // Optional enrichment (issue #1582). Legacy ledgers predate these fields, so
  // both must load cleanly when absent and be dropped rather than trusted when
  // malformed — no migration, no fabricated cost.
  const tokenUsage = normalizeLedgerTokenUsage(candidate.tokenUsage);
  const artifacts = normalizeLedgerArtifacts(candidate.artifacts);
  const mergeCommit = typeof candidate.mergeCommit === 'string' && candidate.mergeCommit.length > 0
    ? candidate.mergeCommit
    : undefined;
  // Optional terminal-reason classification (issue #2877). Legacy ledgers
  // predate it, so it must load cleanly when absent and be dropped when
  // malformed rather than trusted — the enriched receipt survives a restart.
  const terminalReason = normalizeScheduleTerminalReason(candidate.terminalReason);
  const playbookSource = normalizePlaybookCheckoutSource(candidate.playbookSource);
  return {
    id: String(candidate.id),
    scheduleId: String(candidate.scheduleId),
    trigger: candidate.trigger,
    decision: candidate.decision,
    evaluatedAt: candidate.evaluatedAt,
    outcome: candidate.outcome,
    ...(candidate.receiptId ? { receiptId: candidate.receiptId } : {}),
    ...(candidate.executionToken ? { executionToken: candidate.executionToken } : {}),
    ...(candidate.scheduledFor ? { scheduledFor: candidate.scheduledFor } : {}),
    ...(candidate.completedAt ? { completedAt: candidate.completedAt } : {}),
    ...(candidate.taskId ? { taskId: candidate.taskId } : {}),
    ...(candidate.blockingTaskId ? { blockingTaskId: candidate.blockingTaskId } : {}),
    ...(candidate.reasonCode ? { reasonCode: candidate.reasonCode } : {}),
    ...(candidate.message ? { message: candidate.message } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(artifacts ? { artifacts } : {}),
    ...(mergeCommit ? { mergeCommit } : {}),
    ...(terminalReason ? { terminalReason } : {}),
    ...(playbookSource ? { playbookSource } : {}),
    // Provider selection provenance (issue #3085).
    ...(typeof candidate.requestedProvider === 'string' && candidate.requestedProvider.length > 0
      ? { requestedProvider: candidate.requestedProvider }
      : {}),
    ...(typeof candidate.attemptedProvider === 'string' && candidate.attemptedProvider.length > 0
      ? { attemptedProvider: candidate.attemptedProvider }
      : {}),
  };
}

/**
 * Coerce a persisted ledger `tokenUsage` blob (issue #1582). Returns undefined
 * unless every required numeric field is present and numeric — a partial or
 * malformed record is dropped, never patched with zeros that would read as a
 * measured $0 cost.
 */
function normalizeLedgerTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<TokenUsage>;
  if (
    typeof c.inputTokens !== 'number'
    || typeof c.outputTokens !== 'number'
    || typeof c.cacheReadTokens !== 'number'
    || typeof c.cacheWriteTokens !== 'number'
    || typeof c.costUsd !== 'number'
  ) {
    return undefined;
  }
  return {
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cacheReadTokens: c.cacheReadTokens,
    cacheWriteTokens: c.cacheWriteTokens,
    costUsd: c.costUsd,
    ...(c.provider === 'openai' || c.provider === 'anthropic' ? { provider: c.provider } : {}),
    ...(typeof c.model === 'string' ? { model: c.model } : {}),
    ...(c.pricingQuality === 'exact' || c.pricingQuality === 'fallback' ? { pricingQuality: c.pricingQuality } : {}),
  };
}

/**
 * Coerce a persisted ledger `artifacts` list (issue #1582). Keeps only
 * non-empty strings; returns undefined when nothing survives so the field
 * stays absent rather than an empty array.
 */
function normalizeLedgerArtifacts(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const artifacts = raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return artifacts.length > 0 ? artifacts : undefined;
}

/**
 * Coerce a persisted {@link ScheduleTerminalReason} blob (issue #2877). Returns
 * undefined unless `reasonCode`, `source`, and `at` are all present non-empty
 * strings — a partial or malformed record is dropped rather than half-trusted.
 * `reasonCode`/`source` are stored as strings (they mirror the task-side unions)
 * and pass through as-is; the type unions are enforced at write time, and a
 * future value added on the task side must still round-trip here.
 */
function normalizeScheduleTerminalReason(raw: unknown): ScheduleTerminalReason | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<ScheduleTerminalReason>;
  if (
    typeof c.reasonCode !== 'string' || c.reasonCode.length === 0
    || typeof c.source !== 'string' || c.source.length === 0
    || typeof c.at !== 'string' || c.at.length === 0
  ) {
    return undefined;
  }
  return {
    reasonCode: c.reasonCode,
    source: c.source,
    at: c.at,
    ...(typeof c.provider === 'string' && c.provider.length > 0 ? { provider: c.provider } : {}),
  };
}

function normalizeLatestExecution(raw: unknown): ScheduleLatestExecutionStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<ScheduleLatestExecutionStatus>;
  if (!candidate.executionToken || !candidate.evaluatedAt || !candidate.trigger || !candidate.outcome) {
    return undefined;
  }
  const terminalReason = normalizeScheduleTerminalReason(candidate.terminalReason);
  const playbookSource = normalizePlaybookCheckoutSource(candidate.playbookSource);
  return {
    executionToken: candidate.executionToken,
    evaluatedAt: candidate.evaluatedAt,
    trigger: candidate.trigger,
    outcome: candidate.outcome,
    ...(candidate.receiptId ? { receiptId: candidate.receiptId } : {}),
    ...(candidate.scheduledFor ? { scheduledFor: candidate.scheduledFor } : {}),
    ...(candidate.triggeredAt ? { triggeredAt: candidate.triggeredAt } : {}),
    ...(candidate.taskId ? { taskId: candidate.taskId } : {}),
    ...(candidate.reasonCode ? { reasonCode: candidate.reasonCode } : {}),
    ...(candidate.message ? { message: candidate.message } : {}),
    ...(terminalReason ? { terminalReason } : {}),
    ...(playbookSource ? { playbookSource } : {}),
    // Provider selection provenance (issue #3085).
    ...(typeof candidate.requestedProvider === 'string' && candidate.requestedProvider.length > 0
      ? { requestedProvider: candidate.requestedProvider }
      : {}),
    ...(typeof candidate.attemptedProvider === 'string' && candidate.attemptedProvider.length > 0
      ? { attemptedProvider: candidate.attemptedProvider }
      : {}),
  };
}

function normalizeCurrentExecution(raw: unknown): ScheduleExecutionReceipt | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<ScheduleExecutionReceipt>;
  if (!candidate.id || !candidate.executionToken || !candidate.scheduleId || !candidate.trigger || !candidate.evaluatedAt || !candidate.status) {
    return undefined;
  }
  const playbookSource = normalizePlaybookCheckoutSource(candidate.playbookSource);
  return {
    id: candidate.id,
    executionToken: candidate.executionToken,
    scheduleId: candidate.scheduleId,
    trigger: candidate.trigger,
    decision: candidate.decision ?? (candidate.trigger === 'manual' ? 'manual_run' : 'cron_due'),
    evaluatedAt: candidate.evaluatedAt,
    status: candidate.status,
    ...(candidate.scheduledFor ? { scheduledFor: candidate.scheduledFor } : {}),
    ...(candidate.taskId ? { taskId: candidate.taskId } : {}),
    ...(playbookSource ? { playbookSource } : {}),
  };
}

function normalizePlaybookCheckoutSource(raw: unknown): SchedulePlaybookCheckoutSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<SchedulePlaybookCheckoutSource>;
  if (typeof c.ref !== 'string' || c.ref.length === 0) return undefined;
  if (typeof c.behindBy !== 'number' || !Number.isFinite(c.behindBy) || c.behindBy < 0) return undefined;
  if (typeof c.drifted !== 'boolean') return undefined;
  return {
    ref: c.ref,
    behindBy: Math.floor(c.behindBy),
    drifted: c.drifted,
    ...(typeof c.upstreamRef === 'string' && c.upstreamRef.length > 0 ? { upstreamRef: c.upstreamRef } : {}),
  };
}

function normalizeStopReason(value: unknown): ScheduleStopReason | undefined {
  if (value === 'trigger_limit_reached' || value === 'consecutive_failures') return value;
  return undefined;
}

function normalizeTriggerState(candidate: Partial<Schedule>): Pick<Schedule, 'maxTriggers' | 'remainingTriggers' | 'stopReason' | 'exhaustedAt'> {
  const maxTriggers = isValidMaxTriggers(candidate.maxTriggers) ? candidate.maxTriggers : undefined;
  const stopReason = normalizeStopReason(candidate.stopReason);
  // consecutive_failures pause is independent of a trigger budget (issue #2353)
  // — preserve it even when maxTriggers is absent so a reload does not re-arm
  // a fail-closed schedule.
  if (maxTriggers === undefined) {
    if (stopReason === 'consecutive_failures') {
      return {
        maxTriggers: undefined,
        remainingTriggers: undefined,
        stopReason: 'consecutive_failures',
        exhaustedAt: undefined,
      };
    }
    return {
      maxTriggers: undefined,
      remainingTriggers: undefined,
      stopReason: undefined,
      exhaustedAt: undefined,
    };
  }

  const remainingTriggers = isValidRemainingTriggers(candidate.remainingTriggers)
    ? Math.min(candidate.remainingTriggers, maxTriggers)
    : maxTriggers;
  return {
    maxTriggers,
    remainingTriggers,
    // Prefer an explicit consecutive_failures pause over trigger-limit markers.
    stopReason: stopReason === 'consecutive_failures'
      ? 'consecutive_failures'
      : stopReason === 'trigger_limit_reached'
        ? 'trigger_limit_reached'
        : undefined,
    exhaustedAt: typeof candidate.exhaustedAt === 'string' ? candidate.exhaustedAt : undefined,
  };
}

function isValidRemainingTriggers(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * True when the schedule was auto-disabled by hitting its trigger budget.
 * Exhaustion markers are the only auto-exhaust signal (no separate operator flag);
 * either marker alone counts so partial persisted state still re-arms.
 *
 * A consecutive-failure pause (issue #2353) is NEVER treated as budget
 * exhaustion: operator re-enable via setEnabled is the only recovery path.
 * Without this guard, raising/clearing maxTriggers would re-arm a thrashing
 * schedule that still holds consecutiveFailures ≥ threshold.
 */
function wasAutoExhausted(existing: Pick<Schedule, 'stopReason' | 'exhaustedAt'>): boolean {
  if (existing.stopReason === 'consecutive_failures') return false;
  return existing.stopReason === 'trigger_limit_reached' || existing.exhaustedAt !== undefined;
}

/**
 * Resolve the next loop config for an update (issue #1899).
 * - top-level `null` → clear (`null` sentinel for the caller)
 * - top-level object → replace
 * - nested `playbook.loop` only → replace (same as top-level)
 * - both omitted → leave unchanged (`undefined`)
 */
function resolveUpdatedLoopConfig(
  patchLoop: ScheduleLoopConfig | null | undefined,
  nestedLoop: ScheduleLoopConfig | undefined,
): ScheduleLoopConfig | null | undefined {
  if (patchLoop === null) return null;
  if (patchLoop !== undefined) {
    return normalizeScheduleLoopConfig(patchLoop) ?? {};
  }
  if (nestedLoop !== undefined) {
    return normalizeScheduleLoopConfig(nestedLoop) ?? {};
  }
  return undefined; // leave unchanged
}

function computeUpdatedTriggerState(
  existing: Schedule,
  nextMaxTriggers: number | null | undefined,
  now: string,
): Pick<Schedule, 'maxTriggers' | 'remainingTriggers' | 'stopReason' | 'exhaustedAt'> & Partial<Pick<Schedule, 'enabled'>> {
  if (nextMaxTriggers === undefined) {
    return {
      maxTriggers: existing.maxTriggers,
      remainingTriggers: existing.remainingTriggers,
      stopReason: existing.stopReason,
      exhaustedAt: existing.exhaustedAt,
    };
  }

  // Preserve a consecutive-failure pause across budget edits (issue #2353).
  const failurePaused = existing.stopReason === 'consecutive_failures';

  if (nextMaxTriggers === null) {
    // Unlimited budget — re-enable only if previously auto-exhausted (not
    // operator-disabled and not fail-closed-paused).
    return {
      maxTriggers: undefined,
      remainingTriggers: undefined,
      stopReason: failurePaused ? 'consecutive_failures' : undefined,
      exhaustedAt: undefined,
      ...(wasAutoExhausted(existing) ? { enabled: true } : {}),
    };
  }

  const consumed = existing.maxTriggers === undefined
    ? 0
    : Math.max(existing.maxTriggers - (existing.remainingTriggers ?? existing.maxTriggers), 0);
  const remainingTriggers = Math.max(nextMaxTriggers - consumed, 0);
  if (remainingTriggers === 0) {
    return {
      maxTriggers: nextMaxTriggers,
      remainingTriggers,
      // Failure pause wins over budget exhaustion for stopReason; exhaustedAt
      // still records the budget hit so wasAutoExhausted stays accurate once
      // the operator re-enables and clears the failure pause.
      stopReason: failurePaused ? 'consecutive_failures' : 'trigger_limit_reached',
      exhaustedAt: existing.exhaustedAt ?? now,
      enabled: false,
    };
  }

  // Fresh budget — re-enable only if previously auto-exhausted (not
  // operator-disabled and not fail-closed-paused).
  return {
    maxTriggers: nextMaxTriggers,
    remainingTriggers,
    stopReason: failurePaused ? 'consecutive_failures' : undefined,
    exhaustedAt: undefined,
    ...(wasAutoExhausted(existing) ? { enabled: true } : {}),
  };
}

/** Enrich a schedule with computed nextRunAt, cronDescription and cached health. */
function enrichSchedule(
  s: Schedule,
  playbookResolution: PlaybookResolutionState = 'unknown',
): ScheduleResponse {
  // Archived schedules never fire (issue #2981), so they have no next run even
  // if they were archived while still enabled. An active failure backoff
  // (issue #4186) pushes the next run past its `notBefore`.
  const next = s.enabled && !s.archived && !isTriggerLimitExhausted(s) ? nextScheduledRunFor(s) : null;
  const effectiveNext = next && next.getTime() <= Date.now()
    ? nextRun(s.cron, new Date())
    : next;
  return {
    ...s,
    nextRunAt: effectiveNext?.toISOString() ?? null,
    cronDescription: describeCron(s.cron),
    playbookResolution,
  };
}
