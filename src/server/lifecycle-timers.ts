/**
 * Lifecycle timer scheduler (issue #1822).
 *
 * This module's job is to *register and clear* the server's periodic timers and
 * to drive the inline token-scan / watchdog / liveness ticks. The body of each
 * domain job it schedules lives next to that domain's owner and is imported here
 * as a single callback:
 *
 * - completion-ready auto-close → {@link ./completion-ready-sweep.js}
 * - pending-task TTL expiry     → {@link ./pending-ttl-sweep.js}
 * - snooze-expiry restore       → {@link ./snooze-restore.js}
 * - periodic persistence save   → {@link ./persistence-save-tick.js}
 * - maintenance / relay-orphan  → {@link ./maintenance-prune-schedule.js}
 *
 * New periodic behaviour belongs in the relevant domain module, wired in here
 * as one more scheduled callback — not implemented inline.
 */
import type { Monitor } from '../core/monitor.js';
import type { Task, TaskStore } from '../core/tasks.js';
import { DEFAULT_MAX_COMPLETION_HOLD_MS, isCompletionHoldActive } from '../core/completion-hold.js';
import { isTerminalStatus, type TerminationCause, type TerminationReason } from '../core/task-status.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';
import type { AgentActivityMeta, AgentEvent, Anomaly, TokenUsage } from '../core/types.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { AdapterRegistry } from '../adapters/agent-adapter.js';
import type { TokenTracker } from '../core/token-tracker.js';
import type { Watchdog } from '../core/watchdog.js';
import type { BudgetChecker } from '../core/budget-checker.js';
import type { ProjectConfigStore } from '../core/project-config-store.js';
import type { ProgressBudgetBurnDiagnostics } from '../core/progress-budget-burn-diagnostics.js';
import type { HookFileWatcher } from './hook-watcher.js';
import type { TerminalBackend } from '../adapters/terminal-backend.js';
import type { SystemdNotifier } from './systemd-notify.js';
import type { ServerMessage } from '../shared/contracts/messages.js';
import type { ShadowDetectorRegistry } from '../core/shadow-detector.js';
import type { QuotaAdapter } from '../adapters/quota-adapter.js';
import type { SnoozeSuppressionTracker } from '../core/snooze-suppression.js';
import type { SessionInfo } from '../core/session-read-model.js';
import { reconcile } from './reconciliation.js';
import type { WorktreeRegistry } from '../adapters/git-worktree-registry.js';
import { cleanupReconciledTaskWorktrees } from '../adapters/git-worktree.js';
import type { saveTasksWithSnapshotPolicy } from '../core/task-persistence.js';
import { resetSourceForTask } from './claude-account-reset-source.js';
import { createClaudeAccountFailover, type ClaudeAccountFailoverDeps } from './claude-account-failover.js';
import { cleanupSessionResources, flushTaskTokenUsageBestEffort, promotePendingTasks, terminateTask, unregisterTaskTranscripts, type LifecycleDeps, type AgentLifecycleDeps } from './agent-lifecycle.js';
import { createSnapshotMessage } from './use-cases/get-snapshot.js';
import type { DetectionStats } from '../core/detection-stats.js';
import type { UserInputDeliverySnapshot } from '../shared/contracts/user-input-delivery.js';
import type { PersistenceHealthRecorder } from '../core/persistence-health.js';
import type { LifecycleTimerName, TimerHealthRecorder } from '../core/timer-health.js';
import type { TaskStateSaveSchedulerLike } from './task-state-save-scheduler.js';
import { DEFAULT_HUNG_TASK_REAP_MS, evaluateHungTaskReap } from '../core/hung-task-reaper.js';
import { DEFAULT_REAP_GRACE_SECONDS } from '../core/reap-warning-coordinator.js';
import { appendAuditRow } from '../core/audit-log.js';
import { nowISO } from '../core/interaction-log.js';
import {
  reapHungTask,
  HUNG_TASK_REAP_FAILURE_REWARN_SUPPRESS_MS,
  type HungTaskReaperMetrics,
} from './hung-task-reaper.js';
import type { ProdSmokeTick } from './prod-smoke-tick.js';
import type { DeployLagDetector } from './deploy-lag-detector.js';
import type { DeployConvergenceController } from './deploy-convergence-controller.js';
import type { IntegrationTrainMonitor } from './integration-train-monitor.js';
import { pruneLoopDeliveryWatchdog, type LoopDeliveryWatchdogRegistry } from '../core/loop-delivery-watchdog.js';
import {
  autoCompleteDeliveredTasks,
  createDeliveredCompletionTracker,
  readPostMergeWorkEvidence,
  type DeliveredCompletionTracker,
} from './delivered-task-completion-sweep.js';
import { autoCompleteTerminalVerdictTasks } from './terminal-verdict-completion-sweep.js';
import type { MergedPrAttribution } from '../core/completion/index.js';
import {
  classifyProviderPause,
  isProviderPaused,
  type ProviderPauseEvidence,
} from '../core/provider-pause.js';
// Domain job bodies extracted from this scheduler (issue #1822). Each lives
// next to its domain owner; this module only registers/clears the timers that
// drive them.
import {
  autoCloseStaleCompletionReadyTasks,
  createAutoCloseSweepThrottle,
} from './completion-ready-sweep.js';
import { expirePendingTasks } from './pending-ttl-sweep.js';
import {
  reclaimAgedFinishedAwaitingAckTasks,
  type FinishedAwaitingAckTtlReclaimMetrics,
} from './finished-awaiting-ack-ttl-sweep.js';
import {
  reapAwaitingPollFinishedAwaitingAckTasks,
  runFinishedAwaitingAckReapMaintenance,
  type FinishedAwaitingAckAckReaperMetrics,
} from './finished-awaiting-ack-ack-reaper.js';
import {
  hasFailedHungSuspectTtlReap,
  reclaimAgedHungSuspectTasks,
  type HungSuspectTtlReclaimMetrics,
  type ReclaimHungSuspectTasksResult,
} from './hung-suspect-ttl-sweep.js';
import {
  maybeReapFirstHookMiss,
  type FirstHookMissMetrics,
} from './first-hook-deadline-sweep.js';
import { isHeldOutOfHungResidual, type HungSuspectResidualAlerter } from './hung-suspect-residual-alert.js';
import {
  collectPermissionPromptWaits,
  type PermissionPromptWaitAlerter,
} from './permission-prompt-wait-alert.js';
import type { LucyPermissionNotifier } from './lucy-permission-notice.js';
import type { FinishedAwaitingAckResidualAlerter } from './finished-awaiting-ack-residual-alert.js';
import type { SchedulesPausedResidualAlerter } from './schedules-paused-residual-alert.js';
import {
  reclaimAgedProviderPausedTasks,
  type ProviderPausedOccupancyMetrics,
  type ProviderPausedStartTracker,
} from './provider-paused-ttl-sweep.js';
import type { ProviderPausedOccupancyAlerter } from './provider-paused-occupancy-alert.js';
import { resolveTaskAttentionSignals } from './task-attention-signals.js';
import {
  DEFAULT_PROVIDER_PAUSED_HARD_TTL_MS,
  DEFAULT_PROVIDER_PAUSED_SOFT_TTL_MS,
  capacityAllowsProviderPausedEarlyReclaim,
  summarizeProviderPausedOccupancy,
} from '../core/provider-paused-ttl.js';
import {
  DEFAULT_FINISHED_AWAITING_ACK_SOFT_TTL_MS,
  DEFAULT_FINISHED_AWAITING_ACK_ACTIONABLE_RECLAIM_TTL_MS,
} from '../core/finished-awaiting-ack-ttl.js';
import { restoreExpiredSnoozes } from './snooze-restore.js';
import { runPersistenceSaveTick } from './persistence-save-tick.js';
import type { SessionJobSnapshotter, TaskSessionJobSnapshot } from './session-job-snapshot.js';
import {
  evaluateLongRunningJobHold,
  evaluateOsJobAlertHold,
  toKilledProcesses,
  type OsJobAlertHold,
  type SessionJob,
} from '../core/long-running-jobs.js';
import {
  runScheduledMaintenancePrune,
  runScheduledRelayOrphanSweep,
  type MaintenancePruneScheduleConfig,
  type RelayOrphanSweepScheduleConfig,
} from './maintenance-prune-schedule.js';
import {
  runScheduledHostStaleDtachReap,
  type HostStaleDtachReaperService,
} from './host-stale-dtach-reaper.js';
import {
  runScheduledReflectWorktreeSweep,
  type ReflectWorktreeSweepScheduleConfig,
} from './use-cases/request-task-reflect.js';
import {
  runScheduledServerLogRotation,
  type ServerLogRotationConfig,
  type ServerLogRotationHealth,
} from './server-log-rotation.js';

export interface TimerDeps {
  /**
   * Opt-in automatic Claude account failover (issue #4240): when a running
   * claude-code task is provider-paused by a usage-limit `stop_failure`, move
   * it to the next account in `getFailoverOrder()`. Absent, or an empty list,
   * means off. Runs on the liveness tick; see `claude-account-failover.ts`.
   */
  claudeAccountFailover?: ClaudeAccountFailoverDeps;
  /**
   * Attached-task-supervision watchdog (RFC attachable-task-supervisor, P2a).
   * `run` fires once shortly after boot and then every `intervalMs`; it never
   * throws and ignores overlapping calls. Not subject to the non-critical
   * pressure gate: it is the watchdog that notices a dead supervisor.
   */
  supervisionTick?: { intervalMs: number; run: () => Promise<void> };
  /**
   * Supervisor-sentinel guard tick (issue #4239, P0: dry run). Same contract as
   * `supervisionTick`: `run` never throws and ignores overlapping calls.
   */
  sentinelTick?: { intervalMs: number; run: () => Promise<void> };
  monitor: Monitor;
  taskStore: TaskStore;
  queue: AttentionQueue;
  adapter: AgentAdapter;
  adapterRegistry: AdapterRegistry;
  tokenTracker: TokenTracker;
  watchdog: Watchdog;
  hookWatcher: HookFileWatcher;
  terminalBackend: TerminalBackend;
  hooksDir: string;
  tasksFile: string;
  serverCwd: string;
  saveIntervalMs: number;
  livenessIntervalMs: number;
  broadcastToAll: (msg: ServerMessage) => void;
  /**
   * Coalesced + load-shed-aware snapshot request (from wireEventPipeline).
   * Prefer this over `broadcastToAll(createSnapshotMessage(...))` on timer
   * ticks so token/watchdog/liveness changes never force a full multi-MB
   * snapshot rebuild under event-loop pressure. Falls back to direct
   * broadcast when absent (tests / minimal wirings).
   */
  requestSnapshotBroadcast?: () => void;
  /** Optional shadow detector registry — runs shadow strategies alongside real detection. */
  shadowRegistry?: ShadowDetectorRegistry;
  /** Agent lifecycle deps — needed for pending task promotion. */
  agentLifecycleDeps?: AgentLifecycleDeps;
  /**
   * The server's canonical lifecycle deps (issue #4360), built once by
   * `createServerLifecycleDeps`. When present, every sweep tears tasks down
   * through it; the per-field wiring below is a fallback for timer unit tests.
   */
  lifecycleDeps?: LifecycleDeps;
  /** Durable terminal-tail store for auto-close / liveness completion paths. */
  taskTailStore?: import('../core/task-tail-store.js').TaskTailStore;
  /** Optional quota adapter for plan usage polling. */
  quotaAdapter?: QuotaAdapter;
  /**
   * Re-queue-after-reset hook (issue #1896 / #1699 WS1.4). Invoked when the
   * reaper detects a `provider_paused` task it is holding for resume. It
   * registers the paused issue for auto-re-dispatch at its provider reset
   * (jittered + token-bucket-bounded, lease-keyed dedup — see
   * {@link ProviderResetScheduler}) and returns whether the reaper should keep
   * holding the slot:
   *  - `holdForResume: true`  → reset not yet elapsed; refuse to reap (hold the
   *    slot/lease so the {@link ProviderResetScheduler} can hand off at reset).
   *  - `holdForResume: false` → reset elapsed; the reaper should proceed to reap
   *    the wedged task, freeing its slot + relaunch lease so the scheduled
   *    resume can re-dispatch a fresh task on the issue.
   * Absent (older wiring/tests) means the reaper keeps its pre-#1896 behavior of
   * never reaping a `provider_paused` task (#1667). Must not throw.
   */
  recordProviderPause?: (task: Task, detail: string | undefined) => { holdForResume: boolean } | void;
  /** Live getter for max concurrent tasks. */
  getMaxActiveTasks?: () => number;
  /**
   * Live getter for the completion-ready auto-close delay, in milliseconds.
   * Read on every liveness tick so a settings change takes effect without a
   * restart. Falls back to {@link DEFAULT_STALE_COMPLETION_READY_THRESHOLD_MS}
   * when absent (older wiring / tests).
   */
  getAutoCloseCompletionReadyDelayMs?: () => number;
  /**
   * Live getter for the completion-ready TTL escalation threshold, in
   * milliseconds (issue #1526 Phase A). Read on every liveness tick. Falls
   * back to {@link DEFAULT_COMPLETION_READY_TTL_MS} when absent.
   */
  getCompletionReadyTtlMs?: () => number;
  /**
   * Live getter for the post-merge cleanup budget, in milliseconds (issue
   * #1560, `postMergeCleanupBudgetMinutes` setting). Read on every liveness
   * tick. Falls back to the module default when absent (older wiring/tests).
   */
  getPostMergeCleanupBudgetMs?: () => number;
  /**
   * Live getter for the settle time after a post-merge "finished" signal, in
   * milliseconds (issue #3930, `mergedFinishedSettleMinutes` setting). Falls
   * back to the module default when absent.
   */
  getMergedFinishedSettleMs?: () => number;
  /**
   * Live enable flag for the terminal-success verdict auto-complete sweep
   * (issue #2532). Read on every liveness tick. Absent ⇒ enabled — the sweep is
   * self-gating (only fires on a `needs_input` park with a terminal-success
   * verdict), so it defaults on; a getter returning false is the ops kill switch.
   */
  getTerminalVerdictAutoCompleteEnabled?: () => boolean;
  /**
   * Delivery attribution for the delivered-completion sweep (issue #1560):
   * a task's attributable merged PR, or null. Wired at bootstrap to read
   * `GitHubStateStore`. Absent → the delivered-completion sweep is skipped.
   */
  resolveMergedPr?: (task: Task) => MergedPrAttribution | null;
  /**
   * Branch-keyed delivery probe for the TTL reapers' disposition label only
   * (issue #3578): asks GitHub for a merged PR whose head is the task's
   * session branch when {@link resolveMergedPr} finds nothing. Never used to
   * complete a task. Absent → reapers label from `resolveMergedPr` alone.
   */
  resolveMergedPrByBranch?: (task: Task) => Promise<MergedPrAttribution | null>;
  /** Durable signal-outbox spool dir (#1541), threaded so delivered completions raise through it. */
  signalOutboxSpoolDir?: string;
  /** Path to the shared audit.jsonl log — threaded to the completion-ready sweep and hung-task reaper for system-actor audit rows. */
  auditLogPath?: string;
  /**
   * Bounded auto-retry hook for schedule-provenance `provider_transient` silent
   * failures (issue #1712). Threaded onto the auto-close path's LifecycleDeps so
   * a scheduled task the sweep would complete — that is actually a zero-tool-call
   * 529 — reclassifies and retries instead of masking the failure as `completed`.
   */
  providerTransientRetry?: LifecycleDeps['providerTransientRetry'];
  /** Operator-alert hook fired when a `provider_transient` failure exhausts its retry budget (issue #1712). */
  providerTransientAlert?: LifecycleDeps['providerTransientAlert'];
  /** Path to the disposition-ledger JSONL (issue #1540) — threaded to the hung-task reaper so every reap-driven cancel records a work-conservation disposition. Absent → reaper disposition writes are skipped. */
  dispositionLedgerPath?: string;
  /**
   * Live getter for the pending-task TTL, in milliseconds (issue #1526
   * Phase C / C3, `pendingTaskTtlMinutes` setting). Read on every liveness
   * tick. Falls back to the module default when absent (older wiring/tests).
   */
  getPendingTaskTtlMs?: () => number;
  /**
   * Live getter for the finishedAwaitingAck hard TTL, in milliseconds (issue
   * #1884, `finishedAwaitingAckTtlMinutes` setting). Read on every liveness
   * tick. Falls back to the module default (15m) when absent.
   */
  getFinishedAwaitingAckTtlMs?: () => number;
  /**
   * Live getter for the finishedAwaitingAck soft TTL, in milliseconds
   * (issue #2355). Used when capacity-pressure early reclaim is enabled.
   * Falls back to 5m when absent.
   */
  getFinishedAwaitingAckSoftTtlMs?: () => number;
  /**
   * Live getter for the actionable-FAA relaxed-fail-safe reclaim threshold, in
   * milliseconds (issue #2695). Under capacity pressure, a non-ask-first FAA
   * past this age reclaims even when its open-PR state is unconfirmed. Falls
   * back to the module default (30m) when absent.
   *
   * Intentionally an unwired seam for now: `index.ts` supplies no getter, so the
   * 30m default applies in production. It mirrors `getFinishedAwaitingAckSoftTtlMs`
   * so a future operator setting can be threaded here without touching the sweep.
   * Tests drive the threshold directly via the sweep's `actionableReclaimTtlMs`.
   */
  getFinishedAwaitingAckActionableReclaimTtlMs?: () => number;
  /**
   * Capacity gate for soft `awaiting_poll` FAA reclaim (issue #2355). When
   * true, the sweep uses soft TTL for awaiting_poll only. When absent, early
   * reclaim is disabled (hard TTL only).
   */
  getCapacityAllowsFinishedAwaitingAckEarlyReclaim?: () => boolean;
  /**
   * Stranded-PR / `merge_required` exemption predicate for the
   * finishedAwaitingAck TTL reclaim (issue #1884), backed by
   * `GitHubStateStore`. Absent ⇒ every candidate is treated as a possible PR
   * hold and never reclaimed (fail-safe default — see
   * `core/finished-awaiting-ack-ttl.ts`).
   */
  isTaskHoldingOpenPr?: (task: Task) => boolean | undefined;
  /**
   * Supervisor-wake exemption for the hungSuspect TTL reclaim (issue #4162),
   * backed by `SupervisionService.isSupervisorAwaitingScheduledWake`. True only
   * for a supervisor idling until its next scheduled wake. Absent ⇒ no task is
   * exempt on this ground.
   */
  isSupervisorAwaitingScheduledWake?: (task: Task) => boolean;
  /**
   * Optional counters for the finishedAwaitingAck TTL reclaim (#1884),
   * meta auto-complete (#2070), skip-reason breakdown (#2084), and
   * capacity-pressure soft reclaim (#2355), exposed via `/metrics` + `/api/health`.
   */
  finishedAwaitingAckTtlReclaimMetrics?: Pick<
    FinishedAwaitingAckTtlReclaimMetrics,
    | 'recordReclaimed'
    | 'recordCapacityPressureEarlyReclaimed'
    | 'recordAttempted'
    | 'recordSelection'
    | 'recordSoftTtlPolicy'
    | 'recordAutoCompleted'
    | 'recordAutoCompleteDeferred'
    | 'recordReclaimDeferred'
  >;
  /**
   * Operator page when finishedAwaitingAck residual stays high after the TTL
   * reclaim window (issue #2077). Page-only — never force-completes extra
   * tasks. Prefer a `detectorBroadcast` path so fire/clear edges spool to
   * Discord.
   */
  finishedAwaitingAckResidualAlerter?: Pick<FinishedAwaitingAckResidualAlerter, 'evaluate'>;
  /**
   * Live getter for the hungSuspect TTL, in milliseconds (issue #1935,
   * `hungSuspectTtlMinutes` setting). Read on every liveness tick. Falls back
   * to the module default (25m) when absent.
   */
  getHungSuspectTtlMs?: () => number;
  /**
   * Snapshot of worker jobs under task sessions (issue #4237). Lets the
   * hungSuspect TTL sweep and the hung-task reaper hold a task that owns a
   * live long-running job, and lets the TTL sweep record what a reclaim
   * killed. Absent ⇒ both reapers behave as before.
   */
  snapshotSessionJobs?: SessionJobSnapshotter;
  /** Live getter — hard cap on the long-running-job hold, in ms of silence (issue #4237). */
  getLongRunningJobReclaimCapMs?: () => number;
  /** Type one line into a live session through the choice-dialog guard (issue #4237 parent notice). */
  sendLineToSession?: (sessionId: string, line: string) => Promise<void>;
  /** Optional counter for the hungSuspect TTL reclaim, exposed via `/metrics` (issue #1935). */
  hungSuspectTtlReclaimMetrics?: Pick<
    HungSuspectTtlReclaimMetrics,
    | 'recordReclaimed'
    | 'recordAttempted'
    | 'recordSelection'
    | 'recordReclaimFailure'
    | 'recordSweepFailure'
    | 'recordSweepSuccess'
  >;
  /**
   * Live getter for the post-spawn first-hook ack deadline, in milliseconds
   * (issue #2036, `firstHookDeadlineSeconds` setting). Read on every watchdog
   * tick. Falls back to the module default (180s) when absent.
   */
  getFirstHookDeadlineMs?: () => number;
  /** Optional counter for first-hook misses, exposed via `/api/health` + `/metrics` (issue #2036). */
  firstHookMissMetrics?: Pick<FirstHookMissMetrics, 'recordMiss'>;
  /**
   * Live getter for the per-probe watchdog deadline, in ms (issue #2770). Each
   * pane capture and hook-file drain is raced against it so one hung probe
   * cannot consume the whole tick. Falls back to
   * {@link WATCHDOG_PROBE_TIMEOUT_MS} when absent; `0` disables the deadline.
   */
  getWatchdogProbeTimeoutMs?: () => number;
  /**
   * Live getter for the per-tick watchdog sweep wall-clock budget, in ms (issue
   * #2770). Once a sweep exceeds it, remaining agents are deferred to the next
   * tick and the rotating cursor advances so they are checked first. Falls back
   * to {@link WATCHDOG_SWEEP_BUDGET_MS} when absent; `0` disables the budget
   * (all tracked agents checked each tick, still bounded per agent by the probe
   * deadline).
   */
  getWatchdogSweepBudgetMs?: () => number;
  /**
   * Optional watchdog sweep fairness counters (issue #2770), exposed via
   * `/api/health.watchdogSweep` + `/metrics`. Records probe timeouts and, once
   * per sweep, the checked/skipped counts, sweep duration, and oldest-check age.
   */
  watchdogSweepMetrics?: Pick<
    import('./watchdog-sweep-metrics.js').WatchdogSweepMetrics,
    | 'recordProbeTimeout'
    | 'recordSweep'
    | 'recordOsJobError'
    | 'recordUnknownGpuFallback'
    | 'recordGpuPidUnmappable'
    | 'recordToctouSkip'
  >;
  /**
   * Operator page when hungSuspect residual stays high after the TTL reclaim
   * window (issue #1993). Page-only — never terminates extra tasks. Prefer a
   * `detectorBroadcast` path so fire/clear edges spool to Discord.
   */
  hungSuspectResidualAlerter?: Pick<HungSuspectResidualAlerter, 'evaluate'>;
  /**
   * Operator page when a task's agent has waited on a permission prompt for
   * more than 3 minutes (issue #3872). Page-only. Prefer a `detectorBroadcast`
   * path so fire/clear edges spool to the operator's phone.
   */
  permissionPromptWaitAlerter?: Pick<PermissionPromptWaitAlerter, 'evaluate'>;
  /**
   * Lucy's card and sentence when a task has waited on a permission prompt
   * for a minute (issue #3932). Reads the same blocked-task list as the page.
   */
  lucyPermissionNotifier?: Pick<LucyPermissionNotifier, 'evaluate'>;
  /**
   * Operator page when fail-closed schedule pauses stay ≥ bound (issue #2426).
   * Page-only — never re-enables a schedule. Prefer a `detectorBroadcast`
   * path so fire/clear edges spool to Discord.
   */
  schedulesPausedResidualAlerter?: Pick<SchedulesPausedResidualAlerter, 'evaluate'>;
  /**
   * First-observed continuous provider_pause start tracker (issue #2079).
   * Shared across liveness ticks so hard-TTL age is stable.
   */
  providerPausedStartTracker?: ProviderPausedStartTracker;
  /**
   * Live getter for the provider_paused hard TTL, in milliseconds (issue
   * #2079). Read on every liveness tick. Falls back to 2h when absent.
   */
  getProviderPausedHardTtlMs?: () => number;
  /**
   * Live getter for the provider_paused soft TTL, in milliseconds (issue
   * #2225). Used when capacity-aware early reclaim is enabled. Falls back
   * to 40m when absent.
   */
  getProviderPausedSoftTtlMs?: () => number;
  /**
   * Capacity gate for soft provider_paused reclaim (issue #2225). Receives
   * the live provider_paused occupancy count. When true, the sweep uses
   * soft TTL. When absent, early reclaim is disabled (hard TTL only).
   */
  getCapacityAllowsProviderPausedEarlyReclaim?: (
    providerPausedCount: number,
  ) => boolean;
  /** Optional counters for provider_paused occupancy + hard-TTL reclaim (issue #2079). */
  providerPausedOccupancyMetrics?: Pick<
    ProviderPausedOccupancyMetrics,
    | 'recordReclaimed'
    | 'recordAttempted'
    | 'recordSelection'
    | 'recordOccupancy'
    | 'recordHardTtlMs'
    | 'recordSoftTtlPolicy'
  >;
  /**
   * Operator page when provider_paused occupancy stays high (issue #2079).
   * Page-only for the occupancy bound — hard TTL reclaim is separate.
   * Prefer `detectorBroadcast` so fire/clear edges spool to Discord.
   */
  providerPausedOccupancyAlerter?: Pick<ProviderPausedOccupancyAlerter, 'evaluate'>;
  /** Kookr data-dir "reports" directory. Hung-task reap writes a markdown evidence report here. */
  reportsDir?: string;
  /** Live getter — hung-task reaper enabled flag (issue #1526 Phase A). Defaults to enabled when absent. */
  getHungTaskReapEnabled?: () => boolean;
  /** Live getter — hung-task reap silence threshold, in milliseconds. */
  getHungTaskReapMs?: () => number;
  /**
   * Grace-period warning before a hung-task reap (RFC rfc-reap-grace-warning.md).
   * When the coordinator is wired AND the warning phase is enabled, a
   * reap-eligible task is warned (a countdown surfaces in the snapshot) and only
   * reaped once the deadline passes; a maintenance pass clears warnings whose
   * task recovered, and a bounded presence auto-hold protects a task a live
   * dashboard currently has open. All four are optional so existing wirings and
   * tests behave exactly as before (immediate reap).
   */
  reapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /** Live getter — warned phase enabled flag. Independent kill switch; defaults to enabled when absent. */
  getHungTaskReapWarningEnabled?: () => boolean;
  /** Live getter — grace-period countdown, in milliseconds. */
  getHungTaskReapGraceMs?: () => number;
  /** Optional reap-failure counters, exposed read-only on `/api/health` (issue #3154). */
  hungTaskReaperMetrics?: HungTaskReaperMetrics;
  /**
   * finishedAwaitingAck ack-path reaper (issue #2170). Bounds the
   * `awaiting_poll` FAA dwell: a finished task unacknowledged past
   * {@link getFinishedAwaitingAckAckReapMs} is force-completed after a
   * grace-period + operator-veto phase (parity with #2163), via its OWN
   * coordinator instance (separate from the hung reaper's). All optional so
   * existing wirings/tests skip the fast path and keep the strict TTL backstop.
   */
  faaAckReapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /**
   * hungSuspect TTL reclaim warned phase (issue #4241): its own coordinator,
   * so a TTL warning never meets the hung reaper's maintenance pass. While it
   * holds a live warning for a task, the 3h hung-task reaper leaves the task
   * alone, so a keep-alive the parent asked for is honoured. Optional: absent ⇒
   * the TTL reclaim closes a selected task at once, as before.
   */
  hungSuspectTtlReapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /** Live getter — TTL reclaim grace, in milliseconds. `0` turns the warned phase off. */
  getHungSuspectTtlReclaimGraceMs?: () => number;
  /** Live getter — ack-path reaper enabled flag (kill switch). Defaults to enabled when absent. */
  getFinishedAwaitingAckAckReaperEnabled?: () => boolean;
  /** Live getter — ack-path hard reap deadline, in milliseconds. */
  getFinishedAwaitingAckAckReapMs?: () => number;
  /** Live getter — ack-path grace-period countdown, in milliseconds. */
  getFinishedAwaitingAckAckReapGraceMs?: () => number;
  /** Optional counters for the ack-path reaper, exposed via `GET /api/diagnostics/reap-warnings` (issue #2170). */
  finishedAwaitingAckAckReaperMetrics?: FinishedAwaitingAckAckReaperMetrics;
  /** Presence probe — true when a live dashboard connection currently has the task selected. */
  isTaskSelectedByAnyConnection?: (taskId: string) => boolean;
  /**
   * Orphan/terminal-task session reaper (issue #1720). Run on every liveness
   * tick, after `reconcile()` — reaps true orphan sessions and sessions whose
   * owning task already reached a terminal status but whose process tree is
   * still resident. Absent only in tests that don't care about this sweep.
   */
  sessionReaper?: Pick<import('./session-reaper.js').SessionReaperService, 'runSweep'>;
  /**
   * Ralph orphan-loop recovery (issue #2193). Closes loops stuck at
   * `status:"running"` after their owning task reached a terminal status
   * (e.g. first-hook miss) without a Stop event. Absent only in tests that
   * don't care about this sweep.
   */
  ralphLoopService?: Pick<import('./ralph-loop-service.js').RalphLoopService, 'reconcileOrphanedLoops'>;
  /** Optional suppression tracker for snooze storm auto-suppress. */
  suppressionTracker?: SnoozeSuppressionTracker;
  /** Optional durable store for cumulative detector telemetry (persisted on the save tick). */
  detectionStatsStore?: { save(stats: DetectionStats): Promise<void> };
  /** In-memory tracker for runtime persistence failures. */
  persistenceHealth?: PersistenceHealthRecorder;
  /**
   * Optional per-loop last-fired stamps for GET /api/diagnostics/timer-health
   * (issue #1771). Absent in tests that do not care about timer health.
   */
  timerHealth?: TimerHealthRecorder;
  /** Coalesced task-state saver used by mutation paths; periodic ticks force-flush it as a backstop. */
  taskStateSaveScheduler?: TaskStateSaveSchedulerLike;
  /** Test seam for task-state persistence. */
  taskStateSaver?: typeof saveTasksWithSnapshotPolicy;
  /** Test seam for detection-stats snapshot gathering. */
  getDetectionStatsSnapshot?: () => DetectionStats;
  /**
   * Optional budget threshold checker (issue #98). When provided and configured with a
   * positive threshold, the token scan tick fires a `budget_exceeded` anomaly the first
   * time a task's observed cost crosses the warning (threshold) and critical (2x)
   * levels. Reactive only — may overshoot by one turn.
   */
  budgetChecker?: BudgetChecker;
  /**
   * Optional override for stopping a task whose observed cost reached its
   * per-run `hardCapUsd`. Defaults to `terminateTask(task.id, lifecycleDeps, cause)`.
   */
  onHardCapExceeded?: (task: Task, cause: TerminationCause) => Promise<void>;
  /** Per-project budget threshold overrides. Falls back to the checker's global threshold. */
  projectConfigStore?: Pick<ProjectConfigStore, 'getConfig'>;
  /** Diagnostics-only progress-aware budget-burn sampler. Never mutates the attention queue. */
  progressBudgetBurnDiagnostics?: ProgressBudgetBurnDiagnostics;
  /** Authoritative git worktree registry, refreshed when dashboard clients are connected. */
  worktreeRegistry?: WorktreeRegistry;
  /** Repo path used for single-repo worktree registry refreshes. */
  worktreeRegistryRepoPath?: string;
  /** Live dashboard client count; registry polling is skipped when zero. */
  getDashboardClientCount?: () => number;
  activityMetaProvider?: { getActivityMeta(kookrSessionId: string): AgentActivityMeta | undefined };
  /** True when promoted launches should be audited as running without permission prompts. */
  bypassAllPermissions?: boolean;
  /** Optional closed-loop retry service for unconfirmed mid-session input deliveries. */
  userInputDeliveries?: {
    sweepUnsubmittedDeliveries(): Promise<number>;
    /**
     * Forwarded to tick-driven snapshot broadcasts so they carry the
     * pending-delivery state — without it the frontend's snapshot merge
     * clears `userInputDeliveries` on every tick broadcast (#935).
     */
    getSnapshot(sessionId: string): UserInputDeliverySnapshot[];
  };
  /**
   * Schedule service for live terminate → consecutiveFailures (issue #2353).
   * When present, hung-task reaps notify the schedule so timeout thrash
   * increments the failure streak and can auto-pause. Absent in tests /
   * minimal wirings.
   */
  scheduleService?: {
    recordTaskTerminalOutcome(
      taskId: string,
      status: 'completed' | 'cancelled',
      terminationReason?: TerminationReason,
    ): Promise<void>;
    /**
     * Live fail-closed pause snapshot for the residual page (issue #2426).
     * Absent in tests / minimal wirings — the page is skipped, not invented.
     */
    getStatusSnapshot?: () => {
      schedulesPausedByFailure?: ReadonlyArray<{
        id: string;
        name: string;
        consecutiveFailures: number;
      }>;
    };
  };
  /**
   * Optional server-side scheduled data-directory prune (idea-scout rank 4).
   * Runs when `intervalHours > 0` (resolved from
   * `KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS`, 24 by default since issue #3937). Runs {@link planAndPruneMaintenance}
   * on a timer so disk growth is not operator-manual-only; every sweep is
   * wrapped so an error is logged and never crashes the server.
   */
  maintenancePrune?: MaintenancePruneScheduleConfig;
  /**
   * Mid-process size-capped rotation for `server.log` (issue #1991). When
   * `intervalMs > 0`, `maxBytes > 0`, and `generations > 0`, a dedicated
   * interval stats the live log and renames generations when over threshold,
   * reopening process stdio onto a fresh file so appends are not lost.
   * Defaults are on (50 MiB / 3 generations / 60s) when wired from bootstrap.
   */
  serverLogRotation?: ServerLogRotationScheduleConfig;
  /**
   * Optional hourly prod smoke tick (issue #1593). When provided, a dedicated
   * interval fires the bounded smoke suite against the live prod instance on
   * `prodSmokeTick.hostIntervalMs` and files/updates an operational alert
   * artifact on failure — so a wedge that develops while the server runs (the
   * #1543 /api/health hang) is caught within an hour instead of sitting
   * undetected. Undefined (dev/test, or explicitly disabled) starts no interval.
   * `maybeRun()` never throws and guards against pile-up itself.
   */
  prodSmokeTick?: ProdSmokeTick;
  /**
   * Optional deploy-lag detector (issue #1594). When provided, a dedicated
   * interval compares each monitored prod's running SHA against `origin/main`
   * on `deployLagDetector.hostIntervalMs` and files/updates a single
   * operational-alert artifact when merged commits sit undeployed past the
   * threshold — so an undeployed-merge gap (lucy #1653) is surfaced instead of
   * sitting silent. It never triggers a deploy. Undefined (dev/test, or
   * explicitly disabled) starts no interval. `maybeRun()` never throws and
   * guards against pile-up itself.
   */
  deployLagDetector?: DeployLagDetector;
  /**
   * Optional in-process deploy-convergence controller (issue #2226). When
   * provided, a dedicated interval asserts serving SHA includes origin/main
   * and — past the 15m grace — triggers the canonical redeploy path, plus
   * pages a residual operator signal when behindCount≥1 and deploying=false
   * for the residual stale window. Closes the gap left when the agent
   * schedule was never registered. Undefined (dev/test, or disabled) starts
   * no interval. `maybeRun()` never throws and guards against pile-up itself.
   */
  deployConvergenceController?: DeployConvergenceController;
  /**
   * Optional integration train liveness monitor (issue #3796). When provided, a
   * dedicated interval alerts the operator when the integration branch has
   * differed from `main` past a threshold while the train is not running or is
   * halted. It never starts or resumes the train. `maybeRun()` never throws and
   * guards against pile-up itself.
   */
  integrationTrainMonitor?: IntegrationTrainMonitor;
  /**
   * Optional relay-orphan sweep (issue #1723). When `intervalHours > 0`
   * (resolved from `KOOKR_RELAY_ORPHAN_SWEEP_INTERVAL_HOURS`, default off), a
   * dedicated interval reaps leaked `relay/server.ts` processes whose task
   * worktree no longer exists — the backstop for the die-with-parent watchdog.
   * Production-safe: a live relay's cwd always exists, so it is never selected.
   * Every sweep is wrapped so an error is logged and never crashes the server.
   */
  relayOrphanSweep?: RelayOrphanSweepScheduleConfig;
  /**
   * Optional host-stale dtach reaper (issues #2356, #2384). When
   * `intervalMinutes > 0` (resolved from
   * `KOOKR_HOST_STALE_DTACH_REAP_INTERVAL_MINUTES`, default 5), a dedicated
   * interval reclaims process-table kookr-dtach masters that are not
   * live-attached and whose socket is gone (`missing_socket_aged` always
   * selects, rate-limited). Distinct from session reaper. Failures are logged,
   * never crash.
   */
  hostStaleDtachReaper?: {
    intervalMinutes: number;
    service: Pick<HostStaleDtachReaperService, 'runSweep'>;
  };
  /**
   * Optional reflect-worktree orphan sweep (issue #1860). When `intervalHours > 0`
   * (resolved from `KOOKR_REFLECT_WORKTREE_SWEEP_INTERVAL_HOURS`, default 1h), a
   * dedicated interval reaps ephemeral reflect worktrees whose source task is
   * gone — the periodic backstop for the startup-only sweep. Worktrees whose
   * source task still has a live reflect task are never reclaimed. Every sweep
   * is wrapped so an error is logged and never crashes the server.
   */
  reflectWorktreeSweep?: ReflectWorktreeSweepScheduleConfig;
  /**
   * Optional event-loop pressure gate for non-critical intervals (issue #1785).
   * When elevated, maintenance prune / server-log rotation / relay-orphan /
   * reflect-worktree / prod-smoke / deploy-lag / deploy-convergence ticks skip
   * their body. Critical loops (token scan, watchdog, liveness, save, snooze,
   * quota) are never gated. Fail-open when omitted.
   */
  nonCriticalTickPause?: {
    shouldSkipTick(): boolean;
    recordPause(timerName: string): void;
  };
  /**
   * Delivery-aware loop watchdog registry (issue #1902). The registry is
   * SAMPLED per-iteration in {@link ../server/ralph-loop-service}; here the
   * liveness tick only PRUNES entries for loops that are no longer running, so
   * terminated loops don't leak watchdog state. Absent (or a `0` threshold) ⇒
   * no pruning is needed.
   */
  loopDeliveryWatchdog?: LoopDeliveryWatchdogRegistry;
  /**
   * Optional systemd watchdog notifier (issue #2491). The liveness tick pings
   * `WATCHDOG=1` through it each fire, proving the event loop still delivers
   * timers; a wedged loop stops firing the tick, the pings stop, and systemd
   * bounces the unit after `WatchdogSec`. Absent (tests, non-systemd runs) ⇒
   * no pings are sent. Self-throttling — safe to call every tick.
   */
  systemdNotifier?: SystemdNotifier;
}


export interface TimerHandles {
  tokenScanInterval: ReturnType<typeof setInterval>;
  watchdogInterval: ReturnType<typeof setInterval>;
  livenessInterval: ReturnType<typeof setInterval>;
  snoozeExpiryInterval: ReturnType<typeof setInterval>;
  saveInterval: ReturnType<typeof setInterval>;
  quotaPollTimeout: ReturnType<typeof setTimeout> | null;
  /** Stops the dynamic quota-polling setTimeout chain and prevents in-flight ticks from rescheduling. */
  stopQuotaPoll?: () => void;
  /** Null unless a scheduled maintenance prune interval was configured. */
  maintenancePruneInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the prune startup fire (issue #2635) is pending. */
  maintenancePruneStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless mid-process server.log rotation (issue #1991) was configured. */
  serverLogRotationInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the hourly prod smoke tick (issue #1593) was configured. */
  prodSmokeTickInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the smoke startup fire (issue #2635) is pending. */
  prodSmokeTickStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the deploy-lag detector (issue #1594) was configured. */
  deployLagDetectorInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the deploy-lag startup fire (issue #2635) is pending. */
  deployLagDetectorStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the deploy-convergence controller (issue #2226) was configured. */
  deployConvergenceInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the deploy-convergence startup fire (issue #2635) is pending. */
  deployConvergenceStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the integration train monitor (issue #3796) was configured. */
  integrationTrainMonitorInterval: ReturnType<typeof setInterval> | null;
  integrationTrainMonitorStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the relay-orphan sweep (issue #1723) was configured. */
  relayOrphanSweepInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the relay-orphan sweep startup reclaim (issue #1885) is pending. */
  relayOrphanSweepStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the host-stale dtach reaper (issue #2356) was configured. */
  hostStaleDtachReapInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the host-stale dtach reaper startup reclaim is pending. */
  hostStaleDtachReapStartupTimer: ReturnType<typeof setTimeout> | null;
  /** Null unless the reflect-worktree orphan sweep (issue #1860) was configured. */
  reflectWorktreeSweepInterval: ReturnType<typeof setInterval> | null;
  /** Null unless the supervision watchdog tick was configured. */
  supervisionInterval?: ReturnType<typeof setInterval> | null;
  supervisionStartupTimer?: ReturnType<typeof setTimeout> | null;
  /** Null unless the supervisor-sentinel guard tick was configured. */
  sentinelInterval?: ReturnType<typeof setInterval> | null;
  sentinelStartupTimer?: ReturnType<typeof setTimeout> | null;
}

/** Config for the mid-process `server.log` size-cap timer (issue #1991). */
export interface ServerLogRotationScheduleConfig {
  logPath: string;
  maxBytes: number;
  generations: number;
  /** Check interval in ms. `<= 0` disables the timer. */
  intervalMs: number;
  /**
   * Optional in-memory health recorder (issue #3113). When wired, each tick's
   * result (rotation timestamp, error message, skip reason) is retained on it so
   * a persistently failing rotation is observable on `/api/health` instead of
   * only `console.error`d into the log that is failing to rotate.
   */
  health?: Pick<ServerLogRotationHealth, 'record'>;
  /** Test seam replacing the rotate tick body. */
  run?: (config: ServerLogRotationScheduleConfig) => void;
}

/**
 * Pure helper for the token-scan budget check (issue #98). Extracted so the
 * wire-up is testable without booting `startLifecycleTimers` and its real
 * intervals. Picks the first active session on the task, asks the BudgetChecker
 * whether to fire, and routes the resulting anomaly through the caller-supplied
 * enqueue callback. Returns true when an anomaly was enqueued, so the caller
 * can trigger a snapshot broadcast.
 *
 * Skips silently when the checker is absent, threshold is disabled, no active
 * session is available, or the checker returns null.
 */
export function runBudgetCheck(
  task: Task,
  costUsd: number,
  budgetChecker: BudgetChecker | undefined,
  enqueue: (agentId: string, anomaly: Anomaly) => void,
  projectConfigStore?: Pick<ProjectConfigStore, 'getConfig'>,
): boolean {
  if (!budgetChecker) return false;
  const thresholdUsd = task.projectId
    ? projectConfigStore?.getConfig(task.projectId)?.budgetWarnUsd ?? budgetChecker.getThresholdUsd()
    : budgetChecker.getThresholdUsd();
  if (thresholdUsd <= 0) return false;
  const activeSession = findFirstActiveSession(task);
  if (!activeSession) return false;
  const anomaly = budgetChecker.check(task.id, activeSession.tmuxSession, costUsd, undefined, thresholdUsd);
  if (!anomaly) return false;
  enqueue(activeSession.tmuxSession, anomaly);
  return true;
}

export interface HardCapCheckOptions {
  inFlightStops: Set<string>;
  taskStore: Pick<TaskStore, 'recordHardCapTrigger'>;
  enqueue: (agentId: string, anomaly: Anomaly) => void;
  onHardCapExceeded: (task: Task, cause: TerminationCause) => Promise<void>;
  now?: () => Date;
}

/**
 * Validate and synchronously initiate reactive hard-cap enforcement without
 * awaiting `onHardCapExceeded`, so a slow teardown cannot stall other tasks in
 * the 5s token-scan loop.
 */
export function startHardCapCheck(
  task: Task,
  costUsd: number,
  opts: HardCapCheckOptions,
): { triggered: boolean; done?: Promise<void> } {
  const hardCapUsd = task.hardCapUsd;
  if (typeof hardCapUsd !== 'number' || !Number.isFinite(hardCapUsd) || hardCapUsd <= 0) {
    return { triggered: false };
  }
  if (isTerminalStatus(task.status)) return { triggered: false };
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd <= 0) {
    return { triggered: false };
  }
  if (costUsd < hardCapUsd) return { triggered: false };
  if (opts.inFlightStops.has(task.id)) return { triggered: false };

  opts.inFlightStops.add(task.id);
  const triggeredAt = (opts.now ?? (() => new Date()))();
  const detail =
    `Task cost $${costUsd.toFixed(2)} reached hard cap $${hardCapUsd.toFixed(2)}. `
    + 'Reactive hard-cap stop triggered — may overshoot by one turn.';

  try {
    opts.taskStore.recordHardCapTrigger(task.id, costUsd, triggeredAt.toISOString());
    const activeSession = findFirstActiveSession(task);
    if (activeSession) {
      opts.enqueue(activeSession.tmuxSession, {
        agentId: activeSession.tmuxSession,
        type: 'budget_exceeded',
        severity: 'critical',
        explanation: detail,
        detectedAt: triggeredAt,
        costUsd,
        alertUsd: hardCapUsd,
      });
    }
  } catch (err) {
    opts.inFlightStops.delete(task.id);
    console.error(`[hard-cap] failed to record hard-cap trigger for task ${task.id}:`, err);
    return { triggered: false };
  }

  const done = (async () => {
    try {
      await opts.onHardCapExceeded(task, { reason: 'supervisor', detail });
    } catch (err) {
      console.error(`[hard-cap] failed to stop task ${task.id}:`, err);
    } finally {
      opts.inFlightStops.delete(task.id);
    }
  })();
  return { triggered: true, done };
}

/**
 * Reactive per-run hard-cap enforcer awaiting the stop promise (convenient for
 * direct tests and callers that want completion ordering).
 *
 * Only triggers when both `task.hardCapUsd` and observed `costUsd` are positive
 * finite numbers (so unpriced agents reporting missing or zero cost never trip a
 * false stop), the task is not terminal, and no stop is already in flight.
 */
export async function runHardCapCheck(
  task: Task,
  costUsd: number,
  opts: HardCapCheckOptions,
): Promise<boolean> {
  const result = startHardCapCheck(task, costUsd, opts);
  if (result.done) await result.done;
  return result.triggered;
}

export function findFirstActiveSession(task: Task): SessionInfo | undefined {
  return task.sessions.find(
    (s) => s.lastStatus !== 'completed' && s.lastStatus !== 'aborted',
  );
}

export function runProgressBudgetBurnDiagnosticSample(
  task: Task,
  usage: TokenUsage,
  diagnostics: Pick<ProgressBudgetBurnDiagnostics, 'sample'> | undefined,
  getAgentEvents: (agentId: string) => AgentEvent[],
): boolean {
  const activeSession = findFirstActiveSession(task);
  if (!activeSession || !diagnostics) return false;

  return diagnostics.sample({
    task,
    agentId: activeSession.tmuxSession,
    usage,
    events: getAgentEvents(activeSession.tmuxSession),
  }) !== null;
}


/**
 * Check one agent for hung-task reap eligibility and act if so (issue #1526
 * Phase A / FM6). Callers MUST only invoke this when the watchdog's tick for
 * `agentId` just returned `stale_agent` — see the wiring in
 * `startLifecycleTimers`'s watchdog interval for why that gate is what makes
 * needs_input/permission_blocked tasks safe from reaping regardless of how
 * long they have been waiting. Returns true when the caller should broadcast a
 * snapshot — i.e. a task was reaped, OR a grace-period warning was just raised
 * (RFC rfc-reap-grace-warning.md); false while a warning's countdown is still
 * running or nothing changed.
 */
export async function maybeReapHungTask(
  agentId: string,
  paneContent: string,
  deps: TimerDeps,
  taskStore: TaskStore,
  lifecycleDeps: LifecycleDeps,
  /** Injectable clock (issue #1526 Phase A review fix) — mirrors reapHungTask's own `now`, so tests can assert exact threshold boundaries instead of padding with a wall-clock buffer. Defaults to the real clock. */
  now: () => Date = () => new Date(),
  /** Optional Phase-2 OS-job snapshot reused from the watchdog sweep to avoid duplicate nvidia-smi calls. */
  prefetchedJobs?: SessionJob[] | null,
): Promise<boolean> {
  if (!(deps.getHungTaskReapEnabled?.() ?? true)) return false;

  const task = taskStore.findTaskBySession(agentId);
  if (!task) return false;

  const state = deps.watchdog.getState(agentId);
  if (!state) return false;

  const nowDate = now();
  // Never reap a task actively suppressed by an evidenced wait (subagent or
  // live OS job). Deliberately does NOT gate on snooze_false_positive or
  // systemic_hook_stall so those still reap at 3h.
  if (deps.monitor.isEvidencedWaitSuppressed?.(agentId, nowDate.getTime())) {
    const clearedWarning = deps.reapWarningCoordinator?.clear(task.id, 'recovered');
    if (clearedWarning) {
      await appendReapWarningClearedAudit(deps.auditLogPath, task.id, 'recovered');
    }
    return clearedWarning !== undefined;
  }
  const thresholdMs = deps.getHungTaskReapMs?.();
  const liveness = {
    lastHookEventAt: state.lastEventAt,
    lastPaneChangeAt: state.lastPaneChangeAt,
    lastTokenActivityAt: state.lastTokenActivityAt,
  };
  const maxHoldMs = deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
  const verdict = evaluateHungTaskReap(task, liveness, {
    now: nowDate.getTime(),
    thresholdMs,
    maxHoldMs,
  });
  if (!verdict.eligible) return false;

  // Issue #4268: an operator with an unsent draft is writing in this task.
  if (operatorDraftRegistry.hasUnsentDraft(task, nowDate.getTime())) {
    console.warn(`[hung-task-reaper] skipping reap for task ${task.id} — the operator has an unsent draft`);
    return false;
  }

  // Issue #1667: a billing/quota stall is not a hang — refuse to reap so the
  // delivery-owning child keeps its slot/identity until the pause clears or a
  // human acts. Pane text is load-bearing for the 74d1d038 shape (GH Actions
  // spending-limit annotations visible in the terminal without a stop_failure).
  // Tests often stub Monitor with a partial surface; treat missing
  // getAgentEvents as "no event evidence" and still scan pane text.
  const events =
    typeof deps.monitor.getAgentEvents === 'function'
      ? deps.monitor.getAgentEvents(agentId)
      : [];
  const pause = classifyProviderPause({ events, texts: [paneContent] });
  if (pause.paused) {
    // Issue #1896: register the held issue for auto-re-dispatch at its provider
    // reset (so the operator no longer re-dispatches by hand), and learn whether
    // the reset has elapsed. Before reset → keep holding the slot. After reset →
    // stop holding and fall through to reap, which frees the slot + relaunch
    // lease so the ProviderResetScheduler can hand off a fresh task. Defensive:
    // a throw here must never turn a "hold for resume" into an accidental reap,
    // so on any error we default to holding (the pre-#1896 #1667 behavior).
    let holdForResume = true;
    try {
      const decision = deps.recordProviderPause?.(task, pause.detail);
      if (decision && decision.holdForResume === false) holdForResume = false;
    } catch (err) {
      console.error(`[hung-task-reaper] recordProviderPause failed for task ${task.id}:`, err);
      holdForResume = true;
    }
    if (holdForResume) {
      // A billing/quota pause is not a hang. Drop any reap warning raised
      // before the pause was recognized so the dashboard banner disappears
      // immediately, rather than freezing at 0:00 until the maintenance
      // self-heal window elapses (correctness review). Signal a broadcast when
      // a banner was actually cleared so the client updates promptly.
      const clearedWarning = deps.reapWarningCoordinator?.clear(task.id, 'recovered');
      if (clearedWarning) {
        await appendReapWarningClearedAudit(deps.auditLogPath, task.id, 'recovered');
      }
      console.warn(
        `[hung-task-reaper] skipping reap for task ${task.id} — provider_paused `
        + `(${pause.detail ?? 'billing/quota'}); holding slot until provider reset`,
      );
      return clearedWarning !== undefined;
    }
    console.warn(
      `[hung-task-reaper] reaping provider_paused task ${task.id} — provider reset elapsed `
      + `(${pause.detail ?? 'billing/quota'}); freeing slot + lease for auto-resume`,
    );
    // fall through to the normal reap below
  }

  // Issue #4237: a worker silently waiting on its own long job (a GPU run) is
  // not hung, and reaping it would kill the job with it. Same hold and cap as
  // the hungSuspect TTL sweep. A snapshot failure means "no job" (old behaviour).
  // The snapshot is kept: a reap below kills these jobs with the agent and
  // reports them (issue #4243).
  let jobs: SessionJob[] | undefined;
  if (prefetchedJobs !== undefined) {
    jobs = prefetchedJobs ?? undefined;
  } else if (deps.snapshotSessionJobs) {
    try {
      const raw = (await deps.snapshotSessionJobs([task])).get(task.id);
      jobs = Array.isArray(raw) ? raw : raw?.jobs;
    } catch {
      jobs = undefined;
    }
  }
  if (jobs !== undefined) {
    const hold = evaluateLongRunningJobHold(jobs, {
      silentForMs: verdict.silentForMs,
      capMs: deps.getLongRunningJobReclaimCapMs?.(),
    });
    if (hold.hold) {
      const clearedWarning = deps.reapWarningCoordinator?.clear(task.id, 'recovered');
      if (clearedWarning) {
        await appendReapWarningClearedAudit(deps.auditLogPath, task.id, 'recovered');
      }
      console.warn(
        `[hung-task-reaper] skipping reap for task ${task.id} — it owns a live long-running job `
        + `(pid ${hold.job.pid}, ${Math.round(hold.job.ageMs / 60_000)}m${hold.job.holdsGpu ? ', GPU' : ''})`,
      );
      return clearedWarning !== undefined;
    }
  }

  // Issue #4241: the hungSuspect TTL reclaim owns a task it has warned (and
  // that its parent may have kept alive). Up to 3 one-hour keep-alives can
  // carry a task past this reaper's 3h threshold; it must not cut the
  // keep-alive short. The TTL deadline and the 12h cap still bound the task.
  const ttlWarning = deps.hungSuspectTtlReapWarningCoordinator?.getWarning(task.id);
  if (ttlWarning && ttlWarning.deadlineAt > nowDate.getTime()) {
    const clearedWarning = deps.reapWarningCoordinator?.clear(task.id, 'recovered');
    if (clearedWarning) {
      await appendReapWarningClearedAudit(deps.auditLogPath, task.id, 'recovered');
    }
    return clearedWarning !== undefined;
  }

  // Grace-period warning phase (RFC rfc-reap-grace-warning.md). Composed AFTER
  // the provider-pause hold so a billing-paused task is never warned. When the
  // coordinator is wired and the warned phase is enabled, warn first (a
  // countdown surfaces in the snapshot) and only reap once the deadline passes;
  // a task a live dashboard currently has open is auto-held (bounded). When the
  // coordinator is absent or the phase is disabled, fall through to the
  // unchanged immediate reap — the independent rollback lever.
  let reapWarnedAt: number | undefined;
  let reapKeptAliveCount: number | undefined;
  const coordinator = deps.reapWarningCoordinator;
  if (coordinator && (deps.getHungTaskReapWarningEnabled?.() ?? true)) {
    const graceMs = deps.getHungTaskReapGraceMs?.() ?? DEFAULT_REAP_GRACE_SECONDS * 1000;
    const present = deps.isTaskSelectedByAnyConnection?.(task.id) ?? false;
    const advance = coordinator.advance({
      taskId: task.id,
      agentId,
      silentForMs: verdict.silentForMs,
      now: nowDate.getTime(),
      graceMs,
      present,
    });
    if (advance.action === 'warn') {
      // Re-warn suppression (issue #3256): a task whose terminate keeps
      // failing has its warning consumed by advance() on every reap, so it
      // re-enters the warn state each grace cycle. Suppress the re-warn (no
      // audit row) while it is inside its post-failure window, but leave the
      // coordinator's freshly-created countdown in place so the bounded reap
      // retry still runs and reapFailedTotal keeps surfacing the stuck slot.
      // Scoped per task + refreshed on each failure, so a genuinely newly-stuck
      // task is never masked.
      if (deps.hungTaskReaperMetrics?.isRewarnSuppressed(
        task.id,
        nowDate.getTime(),
        HUNG_TASK_REAP_FAILURE_REWARN_SUPPRESS_MS,
      )) {
        return false;
      }
      console.warn(
        `[reap-warning] warned task ${task.id} — reap in ${Math.round(graceMs / 1000)}s `
        + `unless kept alive (silent ${Math.round(verdict.silentForMs / 60_000)}m, present=${present})`,
      );
      await appendAuditRow(deps.auditLogPath, {
        type: 'task.hungTaskReapWarned',
        timestamp: nowISO(),
        actor: 'system:hung-task-reaper',
        taskId: task.id,
        silentForMs: verdict.silentForMs,
        graceMs,
        present,
      });
      return true; // snapshot carries the new warning — caller broadcasts on `changed`
    }
    if (advance.action === 'wait') {
      return false; // countdown still running
    }
    // advance.action === 'reap' → the warning was consumed; fall through to the
    // real reap, carrying its linkage onto the terminal audit row.
    reapWarnedAt = advance.warning.warnedAt;
    reapKeptAliveCount = advance.warning.keptAliveCount;
    console.warn(
      `[reap-warning] grace elapsed for task ${task.id} `
      + `(kept alive ${advance.warning.keptAliveCount}×) — reaping`,
    );
  }

  console.warn(
    `[hung-task-reaper] reaping task ${task.id} — silent ${Math.round(verdict.silentForMs / 60_000)}m `
    + `(hook=${new Date(liveness.lastHookEventAt).toISOString()}, `
    + `pane=${new Date(liveness.lastPaneChangeAt).toISOString()}, `
    + `tokens=${new Date(liveness.lastTokenActivityAt).toISOString()})`,
  );

  await reapHungTask(
    task,
    {
      silentForMs: verdict.silentForMs,
      thresholdMs: thresholdMs ?? DEFAULT_HUNG_TASK_REAP_MS,
      ...liveness,
      paneContent,
      ...(reapWarnedAt !== undefined ? { warnedAt: reapWarnedAt } : {}),
      ...(reapKeptAliveCount !== undefined ? { keptAliveCount: reapKeptAliveCount } : {}),
      ...(jobs && jobs.length > 0 ? { killedProcesses: toKilledProcesses(jobs) } : {}),
    },
    {
      taskStore,
      lifecycleDeps,
      reportsDir: deps.reportsDir,
      auditLogPath: deps.auditLogPath,
      dispositionLedgerPath: deps.dispositionLedgerPath,
      broadcastToAll: deps.broadcastToAll,
      resolveMergedPr: deps.resolveMergedPr,
      metrics: deps.hungTaskReaperMetrics,
      sendLineToSession: deps.sendLineToSession,
      now,
    },
  );

  if (deps.agentLifecycleDeps) {
    await promotePendingTasks({
      taskStore,
      adapterRegistry: deps.adapterRegistry,
      lifecycleDeps: deps.agentLifecycleDeps,
      broadcastToAll: deps.broadcastToAll,
      serverCwd: deps.serverCwd,
      getMaxActiveTasks: deps.getMaxActiveTasks,
      bypassAllPermissions: deps.bypassAllPermissions,
    });
  }

  return true;
}


/**
 * Self-heal window (RFC rfc-reap-grace-warning.md): a warning left this long
 * past its deadline without being reaped — because the watchdog stopped
 * reporting `stale_agent`, so the gated reap path (A) never fired — is cleared
 * so a countdown banner can never freeze at 0:00.
 */
export const REAP_WARNING_STUCK_CLEAR_MS = 60_000;

/**
 * Warning-maintenance pass (RFC rfc-reap-grace-warning.md), run once per
 * watchdog tick AFTER the per-agent loop, over the coordinator's OWN warned
 * task-ids — independent of which agents are tracked or `stale_agent` this
 * tick. This is what makes the headline scenario correct: when the user submits
 * a prompt, the pane changes → the task is no longer reap-eligible → the
 * warning is cleared here (the gated path (A) is skipped because the agent went
 * active). It also reclaims warnings for tasks that left `inProgress` off the
 * tracked-agent path, applies the bounded presence auto-hold, and self-heals a
 * warning stuck past its deadline. It NEVER reaps — reaping stays exclusively
 * in the `stale_agent`-gated {@link maybeReapHungTask}.
 *
 * Returns true when a clear happened (caller should broadcast a snapshot).
 * Presence extensions are intentionally silent — they ride the next periodic
 * snapshot, and the client renders a "held while you're viewing" state rather
 * than a ticking countdown, so no per-tick rebroadcast is needed.
 */
export async function runReapWarningMaintenance(
  deps: Pick<TimerDeps,
    'reapWarningCoordinator' | 'getHungTaskReapWarningEnabled' | 'getHungTaskReapMs'
    | 'getHungTaskReapGraceMs' | 'isTaskSelectedByAnyConnection' | 'watchdog' | 'auditLogPath'
    | 'monitor' | 'getLongRunningJobReclaimCapMs'>,
  taskStore: TaskStore,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  const coordinator = deps.reapWarningCoordinator;
  if (!coordinator) return false;
  const warnedIds = coordinator.warnedTaskIds();
  if (warnedIds.length === 0) return false;

  // Disabled at runtime → drop all warnings so banners disappear and the reaper
  // reverts to immediate. This pass owns the cleanup because the per-agent
  // stale branch short-circuits before maybeReapHungTask when disabled.
  if (!(deps.getHungTaskReapWarningEnabled?.() ?? true)) {
    const cleared = coordinator.clearAll();
    for (const id of cleared) {
      await appendAuditRow(deps.auditLogPath, {
        type: 'task.hungTaskReapWarningCleared',
        timestamp: nowISO(),
        actor: 'system:hung-task-reaper',
        taskId: id,
        reason: 'disabled',
      });
    }
    if (cleared.length > 0) {
      console.warn(`[reap-warning] warned phase disabled — cleared ${cleared.length} warning(s)`);
    }
    return cleared.length > 0;
  }

  const nowMs = now().getTime();
  const thresholdMs = deps.getHungTaskReapMs?.();
  const graceMs = deps.getHungTaskReapGraceMs?.() ?? DEFAULT_REAP_GRACE_SECONDS * 1000;
  let changed = false;

  for (const taskId of warnedIds) {
    const task = taskStore.getTask(taskId);
    if (!task || task.status !== 'inProgress') {
      if (coordinator.clear(taskId, 'gone')) {
        changed = true;
        await appendReapWarningClearedAudit(deps.auditLogPath, taskId, 'gone');
      }
      continue;
    }

    const warning = coordinator.getWarning(taskId);
    const evidencedWaitSuppressed = warning
      ? (deps.monitor.isEvidencedWaitSuppressed?.(warning.agentId, nowMs) ?? false)
      : false;
    const state = warning ? deps.watchdog.getState(warning.agentId) : undefined;
    const maxHoldMs = deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
    const stillEligible = !evidencedWaitSuppressed && state
      ? evaluateHungTaskReap(
        task,
        {
          lastHookEventAt: state.lastEventAt,
          lastPaneChangeAt: state.lastPaneChangeAt,
          lastTokenActivityAt: state.lastTokenActivityAt,
        },
        { now: nowMs, thresholdMs, maxHoldMs },
      ).eligible
      : false; // no watchdog state → agent gone/untracked → treat as recovered

    if (!stillEligible) {
      if (coordinator.clear(taskId, 'recovered')) {
        changed = true;
        console.log(`[reap-warning] cleared task ${taskId} — recovered (no longer reap-eligible)`);
        await appendReapWarningClearedAudit(deps.auditLogPath, taskId, 'recovered');
      }
      continue;
    }

    // Still eligible: bounded presence auto-hold, then self-heal a stuck banner.
    const present = deps.isTaskSelectedByAnyConnection?.(taskId) ?? false;
    coordinator.applyPresence(taskId, present, nowMs, graceMs);
    const held = coordinator.getWarning(taskId);
    if (held && nowMs > held.deadlineAt + REAP_WARNING_STUCK_CLEAR_MS) {
      if (coordinator.clear(taskId, 'stale')) {
        changed = true;
        console.warn(`[reap-warning] cleared task ${taskId} — stuck past deadline with no reap (self-heal)`);
        await appendReapWarningClearedAudit(deps.auditLogPath, taskId, 'stale');
      }
    }
  }

  return changed;
}

async function appendReapWarningClearedAudit(
  auditLogPath: string | undefined,
  taskId: string,
  reason: 'recovered' | 'gone' | 'stale' | 'incomplete',
): Promise<void> {
  await appendAuditRow(auditLogPath, {
    type: 'task.hungTaskReapWarningCleared',
    timestamp: nowISO(),
    actor: 'system:hung-task-reaper',
    taskId,
    reason,
  });
}

/** Fixed cadence for the token-usage scan tick (issue #1771 timer-health). */
export const TOKEN_SCAN_INTERVAL_MS = 5_000;
/** Fixed cadence for the watchdog tick (issue #1771 timer-health). */
export const WATCHDOG_INTERVAL_MS = 5_000;
/**
 * Default per-probe deadline for a single watchdog external probe (issue
 * #2770), in ms. Each pane capture and hook-file drain is raced against this so
 * a wedged terminal backend or a stuck drain cannot consume the whole tick. Set
 * well under {@link WATCHDOG_INTERVAL_MS} so a hung probe releases the tick long
 * before the next interval fires. `0` disables the deadline (probe awaited as
 * before). Overridable via `getWatchdogProbeTimeoutMs`.
 */
export const WATCHDOG_PROBE_TIMEOUT_MS = 2_000;
/**
 * Default per-tick wall-clock budget for one watchdog sweep (issue #2770), in
 * ms. Once a sweep has spent this long, the remaining tracked agents are
 * deferred to the next tick and the rotating cursor advances so they are
 * checked first next time — this is the fairness guarantee: no single tick's
 * slow agents can indefinitely starve the rest. Kept under
 * {@link WATCHDOG_INTERVAL_MS} so a sweep finishes before the next interval.
 * `0` disables the budget (every tracked agent is checked each tick, the
 * pre-#2770 behavior, still bounded per agent by the probe deadline).
 * Overridable via `getWatchdogSweepBudgetMs`.
 */
export const WATCHDOG_SWEEP_BUDGET_MS = 3_000;
/** Budget reserved for the Phase-2 batched OS-job snapshot inside the 5s watchdog tick. */
export const WATCHDOG_OS_JOB_TIMEOUT_MS = 1_500;

/** Sentinel error raised when a watchdog external probe exceeds its deadline. */
export class WatchdogProbeTimeoutError extends Error {
  constructor(public readonly kind: 'capture' | 'drain' | 'os_job') {
    super(`watchdog ${kind} probe timed out`);
    this.name = 'WatchdogProbeTimeoutError';
  }
}

/**
 * Race a watchdog external probe against a deadline (issue #2770). Rejects with
 * a {@link WatchdogProbeTimeoutError} when the probe outruns `timeoutMs`, so the
 * caller can fall through to its existing probe-failure path AND distinguish a
 * timeout from an ordinary rejection for the diagnostics counter. `timeoutMs <=
 * 0` disables the deadline (the probe is simply awaited). The underlying probe
 * promise cannot be cancelled — a genuinely wedged backend keeps its promise
 * pending — but the sweep stops awaiting it, which is the whole point.
 */
export function raceWatchdogProbe<T>(
  probe: Promise<T>,
  timeoutMs: number,
  kind: 'capture' | 'drain' | 'os_job',
): Promise<T> {
  if (!(timeoutMs > 0)) return probe;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new WatchdogProbeTimeoutError(kind)), timeoutMs);
    // Never keep the event loop alive on shutdown for a pending probe deadline.
    timer.unref?.();
    probe.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Order tracked agents so the sweep resumes AFTER the last-processed cursor
 * (issue #2770). Given the current tracked-agent list and the id the previous
 * sweep stopped on, returns the list rotated so iteration starts at the agent
 * following the cursor. When the cursor is absent or no longer tracked (the
 * agent unregistered between ticks), iteration starts from the front. This is
 * what guarantees every agent an eventual turn under a per-tick budget: each
 * tick picks up where the last one left off rather than always re-checking the
 * same prefix.
 */
export function orderWatchdogAgentsFromCursor(
  agents: readonly string[],
  cursor: string | undefined,
): string[] {
  if (cursor === undefined || agents.length === 0) return [...agents];
  const idx = agents.indexOf(cursor);
  if (idx < 0) return [...agents];
  const start = (idx + 1) % agents.length;
  return [...agents.slice(start), ...agents.slice(0, start)];
}
/** Fixed cadence for snooze-expiry restore (issue #1771 timer-health). */
export const SNOOZE_EXPIRY_INTERVAL_MS = 1_000;
/**
 * Delay before the relay-orphan sweep's one-shot startup reclaim (issue #1885).
 * Long enough to clear the boot I/O spike, short enough that an already-degraded
 * daemon sheds its accumulated orphans within a minute of coming up.
 */
export const RELAY_ORPHAN_SWEEP_STARTUP_DELAY_MS = 30_000;
/**
 * Delay before the host-stale dtach reaper's one-shot startup reclaim (#2356).
 * Slightly after the relay-orphan startup reclaim so boot I/O is staggered.
 */
export const HOST_STALE_DTACH_REAP_STARTUP_DELAY_MS = 45_000;
/**
 * Delay before the hourly safety-net loops' one-shot startup fire (issue #2635).
 * After the host-stale reclaim (45s) so boot I/O stays staggered, and inside
 * the one-minute last-fired SLA so a remote operator can tell the nets are
 * alive without waiting a full hour. Same class as the relay-orphan startup
 * timeout: `unref`, skip under event-loop pressure, never delay 0.
 */
export const HOURLY_SAFETY_NET_STARTUP_DELAY_MS = 60_000;

/**
 * Helper for issue #1785: if the optional non-critical pause gate is elevated,
 * record a pause metric and return true so the interval body is skipped.
 * Fail-open when the gate is not wired.
 */
export function shouldSkipNonCriticalLifecycleTick(
  gate: TimerDeps['nonCriticalTickPause'] | undefined,
  timerName: string,
): boolean {
  if (!gate?.shouldSkipTick()) return false;
  gate.recordPause(timerName);
  return true;
}

/**
 * One-shot deferred fire used by relay-orphan, host-stale, and the hourly
 * safety nets. Stamps last-fired when the body actually runs so a startup
 * reclaim is visible on timer-health (issue #2635).
 */
function scheduleNonCriticalStartupTick(args: {
  delayMs: number;
  name: LifecycleTimerName;
  intervalMs: number;
  gate: TimerDeps['nonCriticalTickPause'] | undefined;
  timerHealth: TimerHealthRecorder | undefined;
  run: () => void;
}): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    if (shouldSkipNonCriticalLifecycleTick(args.gate, args.name)) return;
    args.timerHealth?.recordFire(args.name, args.intervalMs);
    args.run();
  }, args.delayMs);
  timer.unref?.();
  return timer;
}

/**
 * Prefer the event-pipeline coalesced snapshot path so timer ticks never force
 * a full multi-MB createSnapshotMessage under load. Falls back to a direct
 * broadcast for minimal wirings/tests that omit requestSnapshotBroadcast.
 */
function broadcastDashboardSnapshot(deps: TimerDeps): void {
  if (deps.requestSnapshotBroadcast) {
    deps.requestSnapshotBroadcast();
    return;
  }
  deps.broadcastToAll(createSnapshotMessage({
    monitor: deps.monitor,
    serverCwd: deps.serverCwd,
    activityMetaProvider: deps.activityMetaProvider,
    relationTaskStore: deps.taskStore,
    userInputDeliveryProvider: deps.userInputDeliveries,
  }));
}

export function startLifecycleTimers(deps: TimerDeps): TimerHandles {
  const {
    monitor, taskStore, queue, adapter, tokenTracker, watchdog,
    hookWatcher, terminalBackend, hooksDir, tasksFile, serverCwd,
    saveIntervalMs, livenessIntervalMs, broadcastToAll,
    shadowRegistry,
    timerHealth,
    nonCriticalTickPause,
  } = deps;

  // issue #1526 Phase A: one throttle per server instance, shared across
  // every liveness tick's auto-close sweep. See AUTO_CLOSE_SWEEP_MIN_INTERVAL_MS.
  const autoCloseSweepThrottle = createAutoCloseSweepThrottle();

  // Issue #4240: automatic Claude account failover. One instance per server,
  // shared by every liveness tick.
  const claudeAccountFailover = deps.claudeAccountFailover
    ? createClaudeAccountFailover(deps.claudeAccountFailover)
    : undefined;

  // issue #1560: one tracker per server instance — the delivered-completion
  // budget clock (first-observed-merge per task) + batch throttle.
  const deliveredCompletionTracker: DeliveredCompletionTracker = createDeliveredCompletionTracker();

  // Permission resolution is detected through authoritative signals:
  // 1. Keystroke detection in the terminal bridge (immediate, for Kookr UI)
  // 2. PostToolUse hook events via the event pipeline (definitive proof)
  // 3. Watchdog hook file recovery (backup, every 5s)
  // No pane-snapshot polling needed — raw pane diffs produce false positives
  // (multi-frame rendering, cursor changes, scrolling output).

  // Build lifecycleDeps before registering intervals so token-scan hard-cap
  // enforcement never closes over a later binding.
  const lifecycleDeps: LifecycleDeps = deps.lifecycleDeps ?? {
    adapter, monitor, taskStore, hookWatcher, watchdog, shadowRegistry, tokenTracker,
    queue,
    suppressionTracker: deps.suppressionTracker,
    ...(deps.agentLifecycleDeps?.issueClaimRegistry
      ? { issueClaimRegistry: deps.agentLifecycleDeps.issueClaimRegistry }
      : {}),
    ...(deps.agentLifecycleDeps?.onTaskOutcome
      ? { onTaskOutcome: deps.agentLifecycleDeps.onTaskOutcome }
      : {}),
    ...(deps.agentLifecycleDeps?.getCleanupWorktreeOnComplete
      ? { getCleanupWorktreeOnComplete: deps.agentLifecycleDeps.getCleanupWorktreeOnComplete }
      : {}),
    ...(deps.taskTailStore ? { taskTailStore: deps.taskTailStore } : {}),
    // Silent-failure integrity guard wiring (issue #1712): the auto-close sweep
    // completes via agent-lifecycle.completeTask, so it must carry the audit
    // path + retry/alert hooks for the reclassification guard to fire.
    ...(deps.auditLogPath ? { auditLogPath: deps.auditLogPath } : {}),
    ...(deps.providerTransientRetry ? { providerTransientRetry: deps.providerTransientRetry } : {}),
    ...(deps.providerTransientAlert ? { providerTransientAlert: deps.providerTransientAlert } : {}),
    // Live terminate → schedule consecutiveFailures (issue #2353). The
    // terminationReason flows through so the single classifier can tell a genuine
    // hung/crashed run from a deliberate or redeploy stop (issue #2521).
    ...(deps.scheduleService
      ? {
          recordScheduleTaskTerminal: (taskId, status, terminationReason) =>
            deps.scheduleService!.recordTaskTerminalOutcome(taskId, status, terminationReason),
        }
      : {}),
  };
  const onHardCapExceeded = deps.onHardCapExceeded
    ?? ((task: Task, cause: TerminationCause) => terminateTask(task.id, lifecycleDeps, cause));
  const hardCapStopsInFlight = new Set<string>();

  // --- Periodic token usage scan ---
  //
  // Re-entrancy guard (issue #1620, change c — same pattern as the watchdog and
  // liveness ticks below): under load a scan can still be awaiting scanGrowth /
  // scanAll disk I/O when the next 5s interval fires. Without this guard,
  // overlapping ticks stack concurrent full-corpus reads on the same
  // transcripts, compounding the very allocation churn this issue bounds.
  timerHealth?.register('tokenScan', TOKEN_SCAN_INTERVAL_MS);
  let tokenScanTickRunning = false;
  const tokenScanInterval = setInterval(async () => {
    if (tokenScanTickRunning) return;
    tokenScanTickRunning = true;
    timerHealth?.recordFire('tokenScan', TOKEN_SCAN_INTERVAL_MS);
    try {
      // Freshness probe: ask which transcripts grew on disk since the last
      // scanAll. Used to keep the watchdog from minting stale_agent during a
      // long streaming turn whose `usage` block hasn't finalized yet. Must run
      // BEFORE scanAll so the byte-delta hasn't been consumed yet.
      const growths = await tokenTracker.scanGrowth();
      const attributeTranscriptActivity = (entry: {
        taskId: string;
        role: 'parent' | 'child' | 'unknown';
        tmuxSession?: string;
        canonicalChildKey?: string;
      }): void => {
        if (entry.role === 'child') {
          if (entry.tmuxSession && entry.canonicalChildKey) {
            monitor.recordSubagentActivity(entry.tmuxSession, entry.canonicalChildKey);
          }
          return;
        }
        if (entry.tmuxSession) {
          watchdog.recordTokenActivity(entry.tmuxSession);
          return;
        }
        // Legacy callers/registrations without tmuxSession fall back to active
        // non-terminal sessions of the owning task.
        const task = taskStore.getTask(entry.taskId);
        if (!task) return;
        for (const session of task.sessions) {
          if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
            watchdog.recordTokenActivity(session.tmuxSession);
          }
        }
      };
      for (const g of growths) {
        attributeTranscriptActivity(g);
      }
      const scanDeltas = await tokenTracker.scanAll();
      for (const d of scanDeltas ?? []) {
        attributeTranscriptActivity(d);
      }
      let changed = false;
      for (const taskId of tokenTracker.getTrackedTaskIds()) {
        const usage = tokenTracker.getUsage(taskId);
        if (usage) {
          const task = taskStore.getTask(taskId);
          if (!task) continue;
          const prev = task.tokenUsage;
          if (
            !prev
            || prev.costUsd !== usage.costUsd
            || prev.inputTokens !== usage.inputTokens
            || prev.outputTokens !== usage.outputTokens
            || prev.cacheReadTokens !== usage.cacheReadTokens
            || prev.cacheWriteTokens !== usage.cacheWriteTokens
            || prev.model !== usage.model
          ) {
            taskStore.updateTokenUsage(taskId, usage);
            changed = true;
          }

          // Budget threshold check (issue #98). Reactive — fires at most once per
          // severity level per task, routed through the same attention queue the
          // watchdog uses.
          if (runBudgetCheck(
            task,
            usage.costUsd,
            deps.budgetChecker,
            (aid, a) => queue.enqueue(aid, a),
            deps.projectConfigStore,
          )) {
            changed = true;
          }

          // Start without awaiting so a slow terminateTask cannot stall other tasks in the 5s scan loop.
          if (startHardCapCheck(task, usage.costUsd, {
            inFlightStops: hardCapStopsInFlight,
            taskStore,
            enqueue: (aid, a) => queue.enqueue(aid, a),
            onHardCapExceeded,
          }).triggered) {
            changed = true;
          }

          runProgressBudgetBurnDiagnosticSample(
            task,
            usage,
            deps.progressBudgetBurnDiagnostics,
            (agentId) => monitor.getAgentEvents(agentId),
          );
        }
      }
      if (changed) {
        broadcastDashboardSnapshot(deps);
      }
    } catch (err) {
      console.error('Error scanning token usage:', err);
    } finally {
      tokenScanTickRunning = false;
    }
  }, TOKEN_SCAN_INTERVAL_MS);

  // --- Periodic watchdog tick ---
  //
  // Hook-file recovery: ask the HookFileWatcher to drain any new lines since
  // its last offset. Recovered events flow through the normal adapter.onEvent
  // pipeline (monitor.processEvents + watchdog.recordEvents), which is the
  // same path the fs.watch listener uses. One reader, one offset map — the
  // watchdog tick is a trigger, not a parser.
  //
  // Re-entrancy guard (issue #1526 Phase A review fix): on a loaded server a
  // tick can still be mid-flight (awaiting adapter.captureDisplay,
  // hookWatcher.drainNow, or a hung-task reap's session teardown) when the
  // next 5s interval fires. Without this guard, overlapping ticks produce
  // duplicate hung-task reap report files and InvalidTransition log spam
  // (two ticks both trying to terminate/complete the same task).
  timerHealth?.register('watchdog', WATCHDOG_INTERVAL_MS);
  let watchdogTickRunning = false;
  // Sweep-fairness state (issue #2770), persisted across ticks. `sweepCursor`
  // is the id the previous sweep stopped on; the next sweep resumes AFTER it so
  // budget-deferred agents get first turn. `lastCheckedAt` records when each
  // agent was last actually checked, for the oldest-check-age health gauge.
  let watchdogSweepCursor: string | undefined;
  const watchdogLastCheckedAt = new Map<string, number>();
  const watchdogInterval = setInterval(async () => {
    if (watchdogTickRunning) return;
    watchdogTickRunning = true;
    timerHealth?.recordFire('watchdog', WATCHDOG_INTERVAL_MS);
    try {
      const trackedAgents = watchdog.getTrackedAgents();
      // Fairness cursor + per-tick budget (issue #2770): resume after the agent
      // the last sweep stopped on, and stop starting new agents once the
      // wall-clock budget is spent so a slow prefix can never starve the rest.
      const agents = orderWatchdogAgentsFromCursor(trackedAgents, watchdogSweepCursor);
      const probeTimeoutMs = deps.getWatchdogProbeTimeoutMs?.() ?? WATCHDOG_PROBE_TIMEOUT_MS;
      const sweepBudgetMs = deps.getWatchdogSweepBudgetMs?.() ?? WATCHDOG_SWEEP_BUDGET_MS;
      const sweepStartedAt = Date.now();
      // Drop last-checked entries for agents no longer tracked so the
      // oldest-check-age gauge reflects only the live fleet.
      const trackedSet = new Set(trackedAgents);
      for (const id of watchdogLastCheckedAt.keys()) {
        if (!trackedSet.has(id)) watchdogLastCheckedAt.delete(id);
      }
      let checkedCount = 0;
      let skippedCount = 0;
      let lastProcessedAgentId: string | undefined;
      let changed = false;

      // Phase 1: capture pane, drain hook files, and compute pure watchdog
      // verdicts within WATCHDOG_SWEEP_BUDGET_MS (leaving headroom for Phase 2).
      const phase1Results: Array<{
        agentId: string;
        paneContent: string;
        paneCaptureSucceeded: boolean;
        verdict: ReturnType<Watchdog['tick']>;
        watchdogActionable: boolean;
        existedInPhase1: boolean;
        registeredAt: number;
        lastEventAt: number;
        lastTokenActivityAt: number;
        eventSeq: number;
        task?: Task;
      }> = [];

      for (let i = 0; i < agents.length; i++) {
        const agentId = agents[i]!;
        if (
          sweepBudgetMs > 0
          && checkedCount > 0
          && Date.now() - sweepStartedAt >= sweepBudgetMs
        ) {
          skippedCount = agents.length - i;
          break;
        }
        checkedCount++;
        lastProcessedAgentId = agentId;
        watchdogLastCheckedAt.set(agentId, sweepStartedAt);
        try {
          let paneContent = '';
          let paneCaptureSucceeded = true;
          try {
            paneContent = await raceWatchdogProbe(
              adapter.captureDisplay(agentId),
              probeTimeoutMs,
              'capture',
            );
          } catch (err) {
            paneCaptureSucceeded = false;
            if (err instanceof WatchdogProbeTimeoutError) {
              deps.watchdogSweepMetrics?.recordProbeTimeout('capture');
            }
          }

          try {
            await raceWatchdogProbe(hookWatcher.drainNow(agentId), probeTimeoutMs, 'drain');
          } catch (err) {
            if (err instanceof WatchdogProbeTimeoutError) {
              deps.watchdogSweepMetrics?.recordProbeTimeout('drain');
            }
          }

          const preState = watchdog.getState(agentId);
          const preEventSeq = monitor.getAgentEventCount?.(agentId) ?? 0;
          const verdict = watchdog.tick(agentId, paneCaptureSucceeded ? paneContent : null, []);
          const watchdogActionable = verdict.status === 'needs_input'
            || verdict.status === 'permission_blocked'
            || verdict.status === 'stale_agent'
            || verdict.status === 'hook_disconnected';

          phase1Results.push({
            agentId,
            paneContent,
            paneCaptureSucceeded,
            verdict,
            watchdogActionable,
            existedInPhase1: preState !== undefined,
            registeredAt: preState?.registeredAt ?? 0,
            lastEventAt: preState?.lastEventAt ?? 0,
            lastTokenActivityAt: preState?.lastTokenActivityAt ?? 0,
            eventSeq: preEventSeq,
            task: verdict.status === 'stale_agent' ? (taskStore.findTaskBySession(agentId) ?? undefined) : undefined,
          });
        } catch (err) {
          console.error(`Watchdog error for ${agentId}:`, err);
        }
      }

      // Phase 2: single batched OS-job snapshot ONLY when at least one agent
      // returned `stale_agent`, bounded to WATCHDOG_OS_JOB_TIMEOUT_MS so the
      // full sweep stays inside WATCHDOG_INTERVAL_MS.
      let osJobSnapshots: Map<string, TaskSessionJobSnapshot> | undefined;
      const staleCandidateTasks = phase1Results
        .filter((r) => r.verdict.status === 'stale_agent' && r.task !== undefined)
        .map((r) => r.task!);
      if (staleCandidateTasks.length > 0 && deps.snapshotSessionJobs) {
        const uniqueTasks = [...new Map(staleCandidateTasks.map((t) => [t.id, t])).values()];
        try {
          const rawMap = await raceWatchdogProbe(
            deps.snapshotSessionJobs(uniqueTasks),
            WATCHDOG_OS_JOB_TIMEOUT_MS,
            'os_job',
          );
          osJobSnapshots = new Map<string, TaskSessionJobSnapshot>();
          let sawUnmappable = false;
          for (const [taskId, entry] of rawMap) {
            if (Array.isArray(entry)) {
              osJobSnapshots.set(taskId, {
                jobs: entry,
                hasGpuJob: entry.some((j) => j.holdsGpu),
                hasNonServiceJob: entry.length > 0,
                gpuQueryStatus: 'ok',
              });
            } else {
              osJobSnapshots.set(taskId, entry);
              if (entry.gpuQueryStatus === 'unmappable') sawUnmappable = true;
            }
          }
          if (sawUnmappable) deps.watchdogSweepMetrics?.recordGpuPidUnmappable();
        } catch (err) {
          if (err instanceof WatchdogProbeTimeoutError) {
            deps.watchdogSweepMetrics?.recordProbeTimeout('os_job');
          } else {
            deps.watchdogSweepMetrics?.recordOsJobError();
          }
          osJobSnapshots = undefined;
        }
      }

      // Phase 3: TOCTOU guard, verdict application, shadow evaluation, and reap.
      let evidencedWaitSuppressedCount = 0;
      const phase3NowMs = Date.now();
      for (const row of phase1Results) {
        const { agentId, paneContent, paneCaptureSucceeded, verdict, watchdogActionable, task } = row;
        try {
          const curState = watchdog.getState(agentId);
          const curEventSeq = monitor.getAgentEventCount?.(agentId) ?? 0;
          if (
            (row.existedInPhase1 && !curState)
            || (curState !== undefined && (
              curState.registeredAt !== row.registeredAt
              || curState.lastEventAt !== row.lastEventAt
              || curState.lastTokenActivityAt !== row.lastTokenActivityAt
              || curEventSeq !== row.eventSeq
            ))
          ) {
            deps.watchdogSweepMetrics?.recordToctouSkip();
            continue;
          }

          let osJobHold: OsJobAlertHold | undefined;
          const taskSnapshot = task ? osJobSnapshots?.get(task.id) : undefined;
          if (verdict.status === 'stale_agent' && taskSnapshot && curState) {
            const silentForMs = Math.max(
              0,
              phase3NowMs - Math.max(curState.lastEventAt, curState.lastPaneChangeAt, curState.lastTokenActivityAt),
            );
            osJobHold = evaluateOsJobAlertHold(taskSnapshot, {
              nowMs: phase3NowMs,
              silentForMs,
              gpuCapMs: deps.getLongRunningJobReclaimCapMs?.(),
            });
            if (osJobHold.hold && osJobHold.reason === 'unknown_gpu') {
              deps.watchdogSweepMetrics?.recordUnknownGpuFallback();
            }
          }

          if (
            monitor.applyWatchdogVerdict(agentId, verdict, {
              paneCaptureSucceeded,
              paneText: paneContent,
              osJobHold,
            })
          ) {
            changed = true;
          }

          if (monitor.isEvidencedWaitSuppressed?.(agentId, phase3NowMs)) {
            evidencedWaitSuppressedCount++;
          }

          if (
            !watchdogActionable
            && monitor.sampleFindingEvidence(agentId, paneCaptureSucceeded ? paneContent : undefined)
          ) {
            changed = true;
          }

          if (shadowRegistry) {
            const realAnomaly = monitor.getCurrentAnomaly(agentId);
            shadowRegistry.evaluate(agentId, { paneText: paneContent, realAnomaly });
          }

          {
            const firstHookState = watchdog.getState(agentId);
            if (
              firstHookState
              && await maybeReapFirstHookMiss(
                agentId,
                paneContent,
                {
                  taskStore,
                  lifecycleDeps,
                  getFirstHookDeadlineMs: deps.getFirstHookDeadlineMs,
                  getMcpStartupGracePeriodMs: () => watchdog.getConfig().mcpStartupGracePeriodMs,
                  reportsDir: deps.reportsDir,
                  auditLogPath: deps.auditLogPath,
                  dispositionLedgerPath: deps.dispositionLedgerPath,
                  broadcastToAll: deps.broadcastToAll,
                  metrics: deps.firstHookMissMetrics,
                  now: () => new Date(),
                  promotePending: deps.agentLifecycleDeps
                    ? async () => {
                      await promotePendingTasks({
                        taskStore,
                        adapterRegistry: deps.adapterRegistry,
                        lifecycleDeps: deps.agentLifecycleDeps!,
                        broadcastToAll: deps.broadcastToAll,
                        serverCwd: deps.serverCwd,
                        getMaxActiveTasks: deps.getMaxActiveTasks,
                        bypassAllPermissions: deps.bypassAllPermissions,
                      });
                    }
                    : undefined,
                },
                {
                  registeredAt: firstHookState.registeredAt,
                  firstHookAt: firstHookState.firstHookAt,
                  mcpStartupAt: firstHookState.mcpStartupAt,
                },
              )
            ) {
              changed = true;
              continue;
            }
          }

          if (
            verdict.status === 'stale_agent'
            && !monitor.isEvidencedWaitSuppressed?.(agentId, phase3NowMs)
            && (deps.getHungTaskReapEnabled?.() ?? true)
          ) {
            if (
              await maybeReapHungTask(
                agentId,
                paneContent,
                deps,
                taskStore,
                lifecycleDeps,
                () => new Date(),
                osJobSnapshots !== undefined ? (taskSnapshot?.jobs ?? null) : undefined,
              )
            ) {
              changed = true;
            }
          }
        } catch (err) {
          console.error(`Watchdog error for ${agentId}:`, err);
        }
      }

      // Persist the fairness cursor + project the sweep onto diagnostics (issue
      // #2770). The cursor points at the last agent processed so the next sweep
      // resumes after it; when nothing was processed (empty fleet), it is left
      // unchanged. oldestCheckAgeMs is the largest time-since-check across the
      // currently tracked fleet — the "oldest overdue probe" health signal.
      if (lastProcessedAgentId !== undefined) {
        watchdogSweepCursor = lastProcessedAgentId;
      }
      if (deps.watchdogSweepMetrics) {
        const sweepEndedAt = Date.now();
        let oldestCheckAgeMs = 0;
        for (const id of trackedAgents) {
          // A tracked agent that has been budget-deferred every tick since
          // registration has no last-checked entry yet; measure its age from
          // registration so the "oldest overdue probe" gauge reflects that
          // genuine worst case instead of reading it as freshly checked.
          const at = watchdogLastCheckedAt.get(id) ?? watchdog.getState(id)?.registeredAt;
          if (at !== undefined) {
            oldestCheckAgeMs = Math.max(oldestCheckAgeMs, sweepEndedAt - at);
          }
        }
        deps.watchdogSweepMetrics.recordSweep({
          checked: checkedCount,
          skipped: skippedCount,
          durationMs: sweepEndedAt - sweepStartedAt,
          oldestCheckAgeMs,
          trackedAgents: trackedAgents.length,
          evidencedWaitSuppressed: evidencedWaitSuppressedCount,
        });
      }

      // Reap-warning maintenance (RFC rfc-reap-grace-warning.md): clear warnings
      // whose task recovered, apply the bounded presence auto-hold, self-heal
      // stuck warnings — over the coordinator's own keys, outside the per-agent
      // stale gate so a prompt-submit recovery clears the banner.
      try {
        if (await runReapWarningMaintenance(deps, taskStore)) {
          changed = true;
        }
      } catch (err) {
        console.error('Error during reap-warning maintenance:', err);
      }

      // FAA ack-path reap-warning maintenance (issue #2170): mirror the hung
      // maintenance for the ack-reaper's own coordinator — clear a warning the
      // moment its task is acked / no longer finishedAwaitingAck, apply the
      // presence hold, self-heal a stuck countdown. Never closes here.
      if (deps.faaAckReapWarningCoordinator) {
        try {
          const faaMaintChanged = await runFinishedAwaitingAckReapMaintenance(
            {
              coordinator: deps.faaAckReapWarningCoordinator,
              auditLogPath: deps.auditLogPath,
              isTaskSelectedByAnyConnection: deps.isTaskSelectedByAnyConnection,
              getEnabled: deps.getFinishedAwaitingAckAckReaperEnabled,
              getGraceMs: deps.getFinishedAwaitingAckAckReapGraceMs,
            },
            taskStore,
          );
          if (faaMaintChanged) changed = true;
        } catch (err) {
          console.error('Error during FAA ack-reap maintenance:', err);
        }
      }

      try {
        if (await deps.userInputDeliveries?.sweepUnsubmittedDeliveries()) {
          changed = true;
        }
      } catch (err) {
        console.error('Error sweeping unsubmitted user-input deliveries:', err);
      }

      if (changed) {
        broadcastDashboardSnapshot(deps);
      }
    } finally {
      watchdogTickRunning = false;
    }
  }, 5_000);

  // --- Periodic liveness check ---
  // Re-entrancy guard (issue #1526 Phase A review fix) — same rationale as
  // the watchdog interval above: reconcile()/the completion-ready sweep/a
  // hung-task reap can all still be mid-flight when the next tick fires.
  timerHealth?.register('liveness', livenessIntervalMs);
  let livenessTickRunning = false;
  const livenessInterval = setInterval(async () => {
    // systemd watchdog ping (issue #2491). Deliberately BEFORE the re-entrancy
    // guard: a delivered timer callback is itself the liveness signal, so we ping
    // on every fire even while a previous tick's reconcile is still in flight.
    // Placing it after the guard would starve the watchdog whenever a single
    // reconcile pass ran longer than the deadline (a slow worktree refresh, a
    // busy disk) and bounce a perfectly healthy server. Only a truly wedged event
    // loop — one that stops delivering timers — stops pinging. The notifier is
    // self-throttled to WATCHDOG_USEC/2 and inert unless under a Type=notify unit,
    // so calling it on every 5s fire is safe. It can never throw (safeSend wraps
    // the sender), so it cannot break the tick.
    deps.systemdNotifier?.watchdog();
    if (livenessTickRunning) return;
    livenessTickRunning = true;
    timerHealth?.recordFire('liveness', livenessIntervalMs);
    try {
      let promotedPending = 0;

      if (
        deps.worktreeRegistry
        && deps.worktreeRegistryRepoPath
        && (deps.getDashboardClientCount?.() ?? 0) > 0
      ) {
        await deps.worktreeRegistry.refresh(deps.worktreeRegistryRepoPath);
      }
      const result = await reconcile(taskStore, terminalBackend, deps.worktreeRegistry, undefined, {
        maxHoldMs: deps.getLongRunningJobReclaimCapMs?.(),
      });

      for (const settled of result.dependencyProbeCleanupSettled ?? []) {
        deps.agentLifecycleDeps?.launchDependencyAdmission?.settleReconciledProbe(
          settled.dependencies,
          settled.outcome,
        );
      }

      if (deps.agentLifecycleDeps) {
        // Reconcile first so sessions that just died or were reaped free their
        // slots before parked dependency work is considered for promotion.
        promotedPending = await promotePendingTasks({
          taskStore,
          adapterRegistry: deps.adapterRegistry,
          lifecycleDeps: deps.agentLifecycleDeps,
          broadcastToAll: deps.broadcastToAll,
          serverCwd: deps.serverCwd,
          getMaxActiveTasks: deps.getMaxActiveTasks,
          bypassAllPermissions: deps.bypassAllPermissions,
        });
      }

      // Prune delivery-watchdog entries for loops no longer active (issue
      // #1902). The registry is sampled per-iteration in ralph-loop-service;
      // this keeps terminated loops from leaking watchdog state while retaining
      // paused loops so a resume continues the same streak. Cheap: one pass
      // over tasks per liveness tick, only when the watchdog is enabled.
      if (deps.loopDeliveryWatchdog) {
        // viewTasks (no clone): watchdog only needs id + ralphLoop.status.
        pruneLoopDeliveryWatchdog(taskStore.viewTasks(), deps.loopDeliveryWatchdog);
      }

      // Orphan/terminal-task session reaper (issue #1720) — runs after every
      // reconcile so a session whose owning task JUST reached a terminal
      // status (or that reconcile just re-confirmed is unowned) is swept
      // promptly rather than waiting for the next boot. Never blocks the
      // liveness tick on failure.
      try {
        await deps.sessionReaper?.runSweep();
      } catch (err) {
        console.warn('[session-reaper] periodic sweep failed:', err instanceof Error ? err.message : err);
      }

      // Ralph orphan-loop recovery (issue #2193): a terminal task whose
      // ralphLoop is still `running` (first-hook miss, hung reap, etc.) never
      // gets a Stop event, so stop-driven relaunch cannot close it. Same
      // contract as startup recovery, without requiring a server restart.
      // Fail-open: never block the liveness tick.
      let orphanLoopsFailed = 0;
      try {
        const orphanSummary = await deps.ralphLoopService?.reconcileOrphanedLoops();
        if (orphanSummary && orphanSummary.failed > 0) {
          orphanLoopsFailed = orphanSummary.failed;
          console.warn(
            `[ralph-orphan-recovery] closed ${orphanSummary.failed} orphaned loop(s) `
            + `(examined ${orphanSummary.examined})`,
          );
        }
      } catch (err) {
        console.warn(
          '[ralph-orphan-recovery] periodic sweep failed:',
          err instanceof Error ? err.message : err,
        );
      }
      // Issue #1667: shared provider-pause check for auto-close + delivered
      // sweeps. Reads recent agent events for the task's live session.
      const providerPauseEvidence = (task: Task): ProviderPauseEvidence | null => {
        const agentId = task.sessions[task.sessions.length - 1]?.tmuxSession;
        if (!agentId) return null;
        const anomaly = queue.peek(agentId);
        return {
          events: monitor.getAgentEvents(agentId),
          anomalyType: anomaly?.type ?? null,
          anomalyExplanation: anomaly?.explanation ?? null,
        };
      };
      const isTaskProviderPaused = (task: Task): boolean => {
        const evidence = providerPauseEvidence(task);
        return evidence !== null && isProviderPaused(evidence);
      };
      // Issue #4050: which evidence fired, so the provider-paused reclaim can
      // keep the healthy-quota hold off billing / auth / quota stop_failures.
      const getTaskProviderPauseDetail = (task: Task): string | undefined => {
        const evidence = providerPauseEvidence(task);
        return evidence === null ? undefined : classifyProviderPause(evidence).detail;
      };

      // Issue #4240: move usage-limited claude-code tasks to the next account
      // before any sweep below can reclaim them as provider-paused. Its own
      // try/catch: a failed pass never stops the sweeps that follow.
      if (claudeAccountFailover) {
        try {
          await claudeAccountFailover.runPass(providerPauseEvidence);
        } catch (err) {
          console.warn(
            '[claude-failover] liveness pass threw:',
            err instanceof Error ? err.message : err,
          );
        }
      }

      const autoCloseResult = await autoCloseStaleCompletionReadyTasks(
        {
          taskStore,
          lifecycleDeps,
          auditLogPath: deps.auditLogPath,
          broadcastToAll: deps.broadcastToAll,
          isProviderPaused: isTaskProviderPaused,
          // Live-human veto (parity with the FAA reapers): never tear down a
          // completion-ready session whose turn resumed, whose pane shows a
          // human composer / permission dialog, that a viewer has attached, or
          // that holds a confirmed-open PR.
          isHoldingOpenPr: deps.isTaskHoldingOpenPr,
          isTaskSelectedByAnyConnection: deps.isTaskSelectedByAnyConnection,
          ...(deps.taskTailStore
            ? {
                getTaskPaneText: async (taskId: string) => {
                  try {
                    const record = await deps.taskTailStore!.getByTaskId(taskId);
                    return record?.text;
                  } catch {
                    return undefined;
                  }
                },
              }
            : {}),
        },
        {
          thresholdMs: deps.getAutoCloseCompletionReadyDelayMs?.(),
          ttlMs: deps.getCompletionReadyTtlMs?.(),
          throttle: autoCloseSweepThrottle,
        },
      );

      // Delivery-aware self-completion (issue #1560): a running task whose PR
      // merged but which never raised a completion signal self-completes once
      // its post-merge cleanup budget is exceeded. Raises through the #1541
      // outbox / autoCloseOnSignal path; the hung-task reaper stays the
      // backstop. Skipped when no merge-attribution resolver is wired.
      // Issue #1667: never auto-complete while provider-paused.
      const deliveredResult = deps.resolveMergedPr
        ? await autoCompleteDeliveredTasks(
          {
            taskStore,
            lifecycleDeps,
            resolveMergedPr: deps.resolveMergedPr,
            isProviderPaused: isTaskProviderPaused,
            tracker: deliveredCompletionTracker,
            getWorkEvidence: (task, nowMs) => readPostMergeWorkEvidence(task, deps.watchdog, nowMs),
            // Issue #3930: the settle path completes a task minutes after its
            // post-merge "finished" signal behind the full live-work veto; the
            // post-merge budget path also checks `isHoldingOpenPr` so a
            // multi-PR task is never auto-closed while another PR is still open.
            isHoldingOpenPr: deps.isTaskHoldingOpenPr,
            isTaskSelectedByAnyConnection: deps.isTaskSelectedByAnyConnection,
            ...(deps.taskTailStore
              ? {
                  getTaskPaneText: async (taskId: string) => {
                    try {
                      const record = await deps.taskTailStore!.getByTaskId(taskId);
                      return record?.text;
                    } catch {
                      return undefined;
                    }
                  },
                }
              : {}),
            ...(deps.signalOutboxSpoolDir ? { signalOutboxSpoolDir: deps.signalOutboxSpoolDir } : {}),
            ...(deps.agentLifecycleDeps?.onTaskOutcome
              ? { onTaskOutcome: deps.agentLifecycleDeps.onTaskOutcome }
              : {}),
            auditLogPath: deps.auditLogPath,
            broadcastToAll: deps.broadcastToAll,
          },
          {
            budgetMs: deps.getPostMergeCleanupBudgetMs?.(),
            settleMs: deps.getMergedFinishedSettleMs?.(),
            throttle: true,
          },
        )
        : { completedTaskIds: [] };

      // Terminal-success verdict auto-complete (issue #2532): a running task
      // parked in `needs_input` with an unambiguous success verdict (e.g. a
      // Deploy Convergence run that resolved to `converged`) is completed to
      // release its slot, instead of holding it awaiting input with nothing to
      // ask. Non-success parks / genuine questions never match and keep parking.
      // Self-gating on the live needs_input anomaly; `getTerminalVerdictAutoCompleteEnabled`
      // (absent ⇒ enabled) is the ops kill switch. Never provider-pause-completes.
      const terminalVerdictResult =
        (deps.getTerminalVerdictAutoCompleteEnabled?.() ?? true)
          ? await autoCompleteTerminalVerdictTasks({
            taskStore,
            lifecycleDeps: {
              ...lifecycleDeps,
              ...(deps.agentLifecycleDeps?.interactionLog
                ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
                : {}),
            },
            monitor,
            isProviderPaused: isTaskProviderPaused,
            isHoldingOpenPr: deps.isTaskHoldingOpenPr,
            auditLogPath: deps.auditLogPath,
            broadcastToAll: deps.broadcastToAll,
          })
          : { completedTaskIds: [] };

      // Pending-task TTL sweep (issue #1526 Phase C / C3): expire tasks that
      // have starved in the queue past the TTL, freeing depth for the 429
      // depth limit. interactionLog rides in from agentLifecycleDeps — the
      // tick's own lifecycleDeps deliberately omits it for session paths.
      const pendingTtlResult = await expirePendingTasks(
        {
          taskStore,
          lifecycleDeps: {
            ...lifecycleDeps,
            ...(deps.agentLifecycleDeps?.interactionLog
              ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
              : {}),
          },
          auditLogPath: deps.auditLogPath,
          broadcastToAll: deps.broadcastToAll,
        },
        { ttlMs: deps.getPendingTaskTtlMs?.() },
      );

      // finishedAwaitingAck ack-path reaper (issue #2170): bound the
      // `awaiting_poll` FAA dwell BEFORE the slower strict TTL reclaim. A
      // finished task unacknowledged past the short ack-reap deadline is warned
      // (grace countdown rides the snapshot; operator can "Keep it alive") and
      // force-completed once the grace elapses — same open-PR / live-turn /
      // interactive-pane fail-safes as the strict path. Runs first so it
      // front-runs the strict reclaim for the population that never reaches it.
      //
      // Both passes judge age against ONE clock read (issue #4266). With two
      // separate `new Date()` reads ~30 ms apart, a task just under the shared
      // 5-minute gate for the ack reaper could be just over it for the TTL
      // sweep, which would then close it with no warning ever shown.
      const faaTickNow = new Date();
      if (deps.faaAckReapWarningCoordinator) {
        try {
          // A reap force-completes via completeTask (which broadcasts on its
          // own); a new warning rides the next periodic snapshot the liveness
          // loop already emits — same cadence the strict TTL sweep relies on —
          // so no explicit change flag is threaded here.
          await reapAwaitingPollFinishedAwaitingAckTasks({
            taskStore,
            coordinator: deps.faaAckReapWarningCoordinator,
            lifecycleDeps: {
              ...lifecycleDeps,
              ...(deps.agentLifecycleDeps?.interactionLog
                ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
                : {}),
            },
            auditLogPath: deps.auditLogPath,
            broadcastToAll: deps.broadcastToAll,
            isHoldingOpenPr: deps.isTaskHoldingOpenPr,
            isTaskSelectedByAnyConnection: deps.isTaskSelectedByAnyConnection,
            getEnabled: deps.getFinishedAwaitingAckAckReaperEnabled,
            getDeadlineMs: deps.getFinishedAwaitingAckAckReapMs,
            getGraceMs: deps.getFinishedAwaitingAckAckReapGraceMs,
            metrics: deps.finishedAwaitingAckAckReaperMetrics,
            ...(deps.taskTailStore
              ? {
                  getTaskPaneText: async (taskId: string) => {
                    try {
                      const record = await deps.taskTailStore!.getByTaskId(taskId);
                      return record?.text;
                    } catch {
                      return undefined;
                    }
                  },
                }
              : {}),
          }, { now: faaTickNow });
        } catch (err) {
          console.error('Error during FAA ack-path reap:', err);
        }
      }

      // finishedAwaitingAck TTL reclaim (issue #1884) + capacity-pressure soft
      // TTL for awaiting_poll phantoms (issue #2355) + meta auto-complete
      // (issue #2070): force-complete aged completion_ready tasks. Strict path
      // requires isHoldingOpenPr === false; soft path only accelerates
      // awaiting_poll under capacity pressure; meta allowlist relaxes unknown PR
      // refs and applies Lucy #2238-style TOCTOU (re-GET + live turn / tail veto).
      const faaCapacityEarly =
        deps.getCapacityAllowsFinishedAwaitingAckEarlyReclaim?.() === true;
      const finishedAwaitingAckTtlResult = await reclaimAgedFinishedAwaitingAckTasks(
        {
          taskStore,
          lifecycleDeps: {
            ...lifecycleDeps,
            ...(deps.agentLifecycleDeps?.interactionLog
              ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
              : {}),
          },
          auditLogPath: deps.auditLogPath,
          broadcastToAll: deps.broadcastToAll,
          isHoldingOpenPr: deps.isTaskHoldingOpenPr,
          // Issue #4266: the ack reaper above may just have warned "close in
          // 60s unless kept"; its unexpired warning (or keep-alive) holds the
          // task here, so the soft/hard TTL never closes it inside the grace.
          ...(deps.faaAckReapWarningCoordinator
            ? { ackReapWarnings: deps.faaAckReapWarningCoordinator }
            : {}),
          metrics: deps.finishedAwaitingAckTtlReclaimMetrics,
          ...(deps.taskTailStore
            ? {
                getTaskPaneText: async (taskId: string) => {
                  try {
                    const record = await deps.taskTailStore!.getByTaskId(taskId);
                    return record?.text;
                  } catch {
                    return undefined;
                  }
                },
              }
            : {}),
        },
        {
          now: faaTickNow,
          ttlMs: deps.getFinishedAwaitingAckTtlMs?.(),
          softTtlMs:
            deps.getFinishedAwaitingAckSoftTtlMs?.()
            ?? DEFAULT_FINISHED_AWAITING_ACK_SOFT_TTL_MS,
          actionableReclaimTtlMs:
            deps.getFinishedAwaitingAckActionableReclaimTtlMs?.()
            ?? DEFAULT_FINISHED_AWAITING_ACK_ACTIONABLE_RECLAIM_TTL_MS,
          capacityAllowsEarlyReclaim: faaCapacityEarly,
        },
      );

      // finishedAwaitingAck residual page (issue #2077): after reclaim, if
      // residual occupancy stays high without decreasing for the stale window,
      // page the operator (Discord via detectorBroadcast). Never force-completes
      // extra tasks — the reclaim above already did what TTL allows.
      if (deps.finishedAwaitingAckResidualAlerter) {
        const closedIds = new Set([
          ...finishedAwaitingAckTtlResult.reclaimedTaskIds,
          ...finishedAwaitingAckTtlResult.autoCompletedTaskIds,
        ]);
        let residualFaa = 0;
        let oldestRaisedAtMs: number | undefined;
        const nowMs = Date.now();
        // Live-only: residual FAA is never about terminal history.
        for (const task of taskStore.viewLiveTasks()) {
          if (task.status !== 'inProgress') continue;
          if (task.pendingSignal?.kind !== 'completion_ready') continue;
          if (closedIds.has(task.id)) continue;
          residualFaa += 1;
          const raisedAt = task.pendingSignal.raisedAt
            ? Date.parse(task.pendingSignal.raisedAt)
            : NaN;
          if (Number.isFinite(raisedAt)
            && (oldestRaisedAtMs === undefined || raisedAt < oldestRaisedAtMs)) {
            oldestRaisedAtMs = raisedAt;
          }
        }
        try {
          deps.finishedAwaitingAckResidualAlerter.evaluate({
            residualCount: residualFaa,
            reclaimedCount:
              finishedAwaitingAckTtlResult.reclaimedTaskIds.length
              + finishedAwaitingAckTtlResult.autoCompletedTaskIds.length,
            oldestAgeMs:
              oldestRaisedAtMs !== undefined ? nowMs - oldestRaisedAtMs : null,
          });
        } catch (err) {
          console.warn(
            '[liveness] finishedAwaitingAck residual alerter threw:',
            err instanceof Error ? err.message : err,
          );
        }
      }

      // hungSuspect TTL reclaim (issue #1935): terminate tasks classified
      // hungSuspect that have been all-channels-silent past the short TTL,
      // freeing phantom-active concurrency slots. Soft reclaim (terminate +
      // needs-human/obsolete disposition), never force-complete incomplete work.
      // Stranded-PR exemption reuses the FAA predicate. Classification reuses
      // the same resolveTaskAttentionSignals path /api/health uses so reclaim
      // only acts on tasks already reported as hungSuspect.
      const hungSuspectNowMs = Date.now();
      // Resolve attention signals once per task (isHungSuspect + liveness +
      // queued anomaly + provider pause all come from the same hot-path lookup).
      const hungSuspectSignalsCache = new Map<string, ReturnType<typeof resolveTaskAttentionSignals>>();
      const hungSuspectSignals = (task: Task) => {
        let signals = hungSuspectSignalsCache.get(task.id);
        if (!signals) {
          signals = resolveTaskAttentionSignals(
            task,
            {
              queue: deps.queue,
              watchdog: deps.watchdog,
              monitor: deps.monitor,
              getLongRunningJobReclaimCapMs: deps.getLongRunningJobReclaimCapMs,
            },
            hungSuspectNowMs,
          );
          hungSuspectSignalsCache.set(task.id, signals);
        }
        return signals;
      };
      // Local failure boundary (issue #2897): the hungSuspect TTL sweep awaits a
      // selector, attribution, and broadcast that can each reject outside the
      // per-task terminate try/catch. Without this seam any such rejection would
      // jump to the outer catch and starve every later recovery leg in this tick
      // (provider-pause reclaim, session/worktree cleanup, promotion) while timer
      // health still says the tick fired. On failure we keep an *unknown* result
      // (never a successful zero-reclaim pass), skip the residual page for this
      // pass, record a bounded failure signal, and fall through to the later
      // legs. Any tasks already terminated before the throw stay reclaimed — the
      // sweep records them before this boundary is reached (no rollback).
      let hungSuspectTtlResult: ReclaimHungSuspectTasksResult | null = null;
      try {
        hungSuspectTtlResult = await reclaimAgedHungSuspectTasks(
          {
            taskStore,
            lifecycleDeps: {
              ...lifecycleDeps,
              ...(deps.agentLifecycleDeps?.interactionLog
                ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
                : {}),
            },
            auditLogPath: deps.auditLogPath,
            dispositionLedgerPath: deps.dispositionLedgerPath,
            broadcastToAll: deps.broadcastToAll,
            isHungSuspect: (task) => hungSuspectSignals(task).hungSuspect,
            getLiveness: (task) => hungSuspectSignals(task).liveness,
            getQueuedAnomalyType: (task) => hungSuspectSignals(task).queuedAnomalyType,
            // Use the same event+anomaly provider-pause predicate as auto-close /
            // delivered sweeps (and the hard reaper's event scan), not the
            // attention-signals-only flag — a purged billing anomaly with
            // stop_failure:billing_error in the event stream must still hold
            // (issue #1667 / independent review PR #1955).
            isProviderPaused: isTaskProviderPaused,
            isHoldingOpenPr: deps.isTaskHoldingOpenPr,
            isAwaitingScheduledWake: deps.isSupervisorAwaitingScheduledWake,
            resolveMergedPr: deps.resolveMergedPr,
            resolveMergedPrByBranch: deps.resolveMergedPrByBranch,
            snapshotSessionJobs: deps.snapshotSessionJobs,
            sendLineToSession: deps.sendLineToSession,
            reapWarningCoordinator: deps.hungSuspectTtlReapWarningCoordinator,
            getGraceMs: deps.getHungSuspectTtlReclaimGraceMs,
            isTaskSelectedByAnyConnection: deps.isTaskSelectedByAnyConnection,
            metrics: deps.hungSuspectTtlReclaimMetrics,
          },
          {
            ttlMs: deps.getHungSuspectTtlMs?.(),
            longRunningJobCapMs: deps.getLongRunningJobReclaimCapMs?.(),
          },
        );
        // A completed pass (even a zero-reclaim one) clears any prior
        // current-error state; the cumulative failure count is retained.
        deps.hungSuspectTtlReclaimMetrics?.recordSweepSuccess();
      } catch (err) {
        // Record a bounded failure signal (sanitized category + timestamp; no
        // raw exception text) and leave hungSuspectTtlResult null so the pass is
        // NOT reported as a successful zero-reclaim and the residual page below
        // is skipped. Later recovery legs continue normally.
        deps.hungSuspectTtlReclaimMetrics?.recordSweepFailure(err);
        console.error(
          '[liveness] hungSuspect TTL sweep threw; skipping its residual page and continuing later recovery legs:',
          err instanceof Error ? err.message : err,
        );
      }

      // hungSuspect residual page (issue #1993): after reclaim, if residual
      // occupancy stays high without decreasing for the stale window, page
      // the operator (Discord via detectorBroadcast). Never terminates extra
      // tasks — the reclaim above already did what TTL allows. Skipped when the
      // sweep failed this tick (hungSuspectTtlResult null) — a failed pass must
      // not drive a misleading residual alert (issue #2897).
      if (deps.hungSuspectResidualAlerter && hungSuspectTtlResult) {
        // Count like the capacity ledger's hungSuspect class: inProgress only,
        // and not finishedAwaitingAck (completion_ready). isTaskHungSuspect
        // short-circuits true on queued stale_agent without consulting
        // pendingSignal, so FAA tasks would otherwise inflate residual and
        // false-page while byClass.hungSuspect stays 0. Skip ids just
        // reclaimed this tick — hungSuspectSignalsCache may still say true
        // for them (filled during reclaim before terminate/purge). Skip tasks
        // only warned or deliberately kept alive (issue #4291): a reaper owns
        // their close deadline, so they are not slots reclaim cannot free.
        const reclaimedIds = new Set(hungSuspectTtlResult.reclaimedTaskIds);
        const ttlCoordinator = deps.hungSuspectTtlReapWarningCoordinator;
        const residualNowMs = Date.now();
        let residualHungSuspect = 0;
        const residualMaxHoldMs = deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
        // Live-only: hungSuspect residual is inProgress-only capacity math.
        for (const task of taskStore.viewLiveTasks()) {
          if (task.status !== 'inProgress') continue;
          if (task.pendingSignal?.kind === 'completion_ready') continue;
          if (isCompletionHoldActive(task, residualNowMs, residualMaxHoldMs)) continue;
          if (reclaimedIds.has(task.id)) continue;
          if (isHeldOutOfHungResidual({
            nowMs: residualNowMs,
            ttlWarning: ttlCoordinator?.getWarning(task.id),
            ttlReapFailed: ttlCoordinator ? hasFailedHungSuspectTtlReap(ttlCoordinator, task.id) : false,
            hungTaskWarning: deps.reapWarningCoordinator?.getWarning(task.id),
          })) continue;
          if (hungSuspectSignals(task).hungSuspect) residualHungSuspect += 1;
        }
        try {
          // Issue #2232: pass last-pass outcomes so the page names dominant
          // skip reason + sample task ids (open_pr_failsafe-dominated residual).
          // Page-only — never terminates extra tasks beyond the reclaim above.
          deps.hungSuspectResidualAlerter.evaluate({
            residualCount: residualHungSuspect,
            reclaimedCount: hungSuspectTtlResult.reclaimedTaskIds.length,
            lastOutcomes: hungSuspectTtlResult.selection?.outcomes,
          });
        } catch (err) {
          console.warn(
            '[liveness] hungSuspect residual alerter threw:',
            err instanceof Error ? err.message : err,
          );
        }
      }

      // Permission-prompt page (issue #3872): one operator signal per prompt
      // that has waited past the threshold, cleared when it is answered or
      // the task ends. Own try/catch so a failed reclaim sweep above never
      // silences it.
      if (deps.permissionPromptWaitAlerter || deps.lucyPermissionNotifier) {
        evaluatePermissionPromptWaits(
          () => collectPermissionPromptWaits(taskStore.viewLiveTasks(), deps.monitor),
          deps.permissionPromptWaitAlerter,
          deps.lucyPermissionNotifier,
        );
      }

      // provider_paused occupancy bound + hard/soft TTL (issues #2079 / #2225):
      // observe pauseStartedAt, reclaim aged pauses (needs-human, never
      // delivered) — soft TTL when capacity allows early reclaim — then page
      // when occupancy stays ≥ bound past the stale window.
      let providerPausedTtlResult: Awaited<ReturnType<typeof reclaimAgedProviderPausedTasks>> | null =
        null;
      if (deps.providerPausedStartTracker) {
        try {
          // Pre-count occupancy for the soft-TTL capacity gate (issue #2225).
          // Uses the same pause-start tracker + pause predicate the sweep will
          // use; a second observeAll inside the sweep is idempotent.
          const prePauseNow = Date.now();
          const preGetPauseStart = deps.providerPausedStartTracker.observeAll(
            taskStore.viewTasks(),
            isTaskProviderPaused,
            prePauseNow,
          );
          const preOccupancy = summarizeProviderPausedOccupancy(taskStore.viewTasks(), {
            now: new Date(prePauseNow),
            isProviderPaused: isTaskProviderPaused,
            getPauseStartedAtMs: (task) => preGetPauseStart(task),
          });
          const capacityAllowsEarlyReclaim =
            deps.getCapacityAllowsProviderPausedEarlyReclaim?.(preOccupancy.count)
            ?? capacityAllowsProviderPausedEarlyReclaim({
              // Fallback when wiring omits the capacity callback: only occupancy
              // count is known here — refuse early reclaim without free-slot
              // evidence (fail closed on capacity).
              phantomActive: 0,
              providerPausedCount: preOccupancy.count,
              freeForGeneralSources: 0,
            });

          providerPausedTtlResult = await reclaimAgedProviderPausedTasks(
            {
              taskStore,
              lifecycleDeps: {
                ...lifecycleDeps,
                ...(deps.agentLifecycleDeps?.interactionLog
                  ? { interactionLog: deps.agentLifecycleDeps.interactionLog }
                  : {}),
              },
              auditLogPath: deps.auditLogPath,
              dispositionLedgerPath: deps.dispositionLedgerPath,
              broadcastToAll: deps.broadcastToAll,
              isProviderPaused: isTaskProviderPaused,
              pauseStartTracker: deps.providerPausedStartTracker,
              // Same liveness + provider-reset seams as hung reclaim so
              // under-hard-TTL ticks do not strand #1896 auto-resume or kill
              // sticky-but-live agents (issue #2079). After hard TTL, #2423
              // stops applying the awaiting-reset skip so a missing reset
              // cannot occupy the slot forever.
              getLiveness: (task) => hungSuspectSignals(task).liveness,
              recordProviderPause: deps.recordProviderPause,
              // Issue #3562 / #4240: hold any paused task while the provider's known
              // reset is ahead, and keep the soft bound off an unresolvable
              // reset (poller in backoff / no snapshot). Wire this whenever either
              // the host quota poller OR per-account failover quota state exists,
              // so named-account tasks still get their reset hold without a host poller.
              ...(deps.quotaAdapter || deps.claudeAccountFailover?.quota
                ? {
                    getProviderResetSource: (task) => {
                      const host = deps.quotaAdapter
                        ? {
                            quota: deps.quotaAdapter.getLatest(),
                            pollerState: deps.quotaAdapter.getState(),
                          }
                        : { quota: null, pollerState: 'disabled' as const };
                      // A task on another Claude account waits on that
                      // account's reset, not the host's (issue #4240).
                      return task
                        ? resetSourceForTask(task, host, deps.claudeAccountFailover?.quota, Date.now())
                        : host;
                    },
                  }
                : {}),
              getProviderPauseDetail: getTaskProviderPauseDetail,
              isHoldingOpenPr: deps.isTaskHoldingOpenPr,
              // Disposition label only (issue #3578): a task whose PR already
              // merged is recorded delivered_then_hung, still terminated.
              resolveMergedPr: deps.resolveMergedPr,
              resolveMergedPrByBranch: deps.resolveMergedPrByBranch,
              metrics: deps.providerPausedOccupancyMetrics,
            },
            {
              ttlMs:
                deps.getProviderPausedHardTtlMs?.()
                ?? DEFAULT_PROVIDER_PAUSED_HARD_TTL_MS,
              softTtlMs:
                deps.getProviderPausedSoftTtlMs?.()
                ?? DEFAULT_PROVIDER_PAUSED_SOFT_TTL_MS,
              capacityAllowsEarlyReclaim,
            },
          );
        } catch (err) {
          console.warn(
            '[liveness] provider_paused hard-TTL reclaim threw:',
            err instanceof Error ? err.message : err,
          );
        }

        if (deps.providerPausedOccupancyAlerter && providerPausedTtlResult) {
          try {
            deps.providerPausedOccupancyAlerter.evaluate({
              occupancyCount: providerPausedTtlResult.occupancy.count,
              oldestPauseAgeMs: providerPausedTtlResult.occupancy.oldestPauseAgeMs,
              reclaimedCount: providerPausedTtlResult.reclaimedTaskIds.length,
            });
          } catch (err) {
            console.warn(
              '[liveness] provider_paused occupancy alerter threw:',
              err instanceof Error ? err.message : err,
            );
          }
        }
      }

      // Release issue-ownership claims for reconcile-driven terminal
      // transitions. reconcile() calls the RAW TaskStore methods, bypassing
      // the agent-lifecycle wrappers, so this additive call is where claims
      // free up on the dead-session path (RFC rfc-issue-ownership-lock R9;
      // safeReleaseAllFor never throws, R9b).
      const claimRegistry = deps.agentLifecycleDeps?.issueClaimRegistry;
      if (claimRegistry) {
        let claimsReleased = 0;
        for (const id of result.tasksCompleted) {
          claimsReleased += claimRegistry.safeReleaseAllFor(id, 'released').length;
        }
        for (const id of result.tasksTerminated) {
          claimsReleased += claimRegistry.safeReleaseAllFor(id, 'dead_reclaim').length;
        }
        if (claimsReleased > 0) {
          console.log(`[issue-claims] reconcile released ${claimsReleased} claim(s)`);
        }
      }
      const onTaskOutcome = deps.agentLifecycleDeps?.onTaskOutcome;
      if (onTaskOutcome) {
        for (const id of result.tasksCompleted) {
          try {
            onTaskOutcome(id, { kind: 'completed' });
          } catch (err) {
            console.warn('[liveness] onTaskOutcome threw:', err);
          }
        }
        for (const id of result.tasksTerminated) {
          try {
            onTaskOutcome(id, { kind: 'failed' });
          } catch (err) {
            console.warn('[liveness] onTaskOutcome threw:', err);
          }
        }
      }

      // Schedule consecutiveFailures (issue #2353): reconcile() uses raw
      // TaskStore terminal transitions and bypasses agent-lifecycle
      // terminateTask/completeTask, so live session-death would never advance
      // the streak without this additive path. Terminated → cancelled (failure);
      // completed → completed (reset). Best-effort — never block the liveness tick.
      if (deps.scheduleService) {
        for (const id of result.tasksCompleted) {
          try {
            await deps.scheduleService.recordTaskTerminalOutcome(id, 'completed');
          } catch (err) {
            console.warn(
              `[liveness] schedule terminal completed notify failed for ${id}:`,
              err instanceof Error ? err.message : err,
            );
          }
        }
        for (const id of result.tasksTerminated) {
          try {
            // Pass the reconcile-assigned terminationReason so the single
            // classifier (issue #2521) counts a genuine hung/crashed run
            // (`timeout`/`oom`/`unknown`) but not a redeploy/deliberate stop.
            await deps.scheduleService.recordTaskTerminalOutcome(
              id,
              'cancelled',
              taskStore.getTask(id)?.terminationReason,
            );
          } catch (err) {
            console.warn(
              `[liveness] schedule terminal cancelled notify failed for ${id}:`,
              err instanceof Error ? err.message : err,
            );
          }
        }
      }

      // Fail-closed schedule-pause residual page (issue #2426): after any
      // terminal-outcome notify above (which may have just auto-paused a
      // schedule), page when the paused count is ≥ bound. Page-only — never
      // calls setEnabled. Skip when snapshot is unwired so tests stay quiet.
      if (deps.schedulesPausedResidualAlerter && deps.scheduleService?.getStatusSnapshot) {
        try {
          const paused = deps.scheduleService.getStatusSnapshot().schedulesPausedByFailure ?? [];
          deps.schedulesPausedResidualAlerter.evaluate({ paused });
        } catch (err) {
          console.warn(
            '[liveness] schedules-paused residual alerter threw:',
            err instanceof Error ? err.message : err,
          );
        }
      }

      // Clean up resources for dead sessions via centralized lifecycle.
      // Defer transcript removal until terminal tasks below so dead-session
      // cleanup never drops a parent transcript while child transcripts remain
      // registered (#4549).
      for (const tmuxName of result.markedCompleted) {
        await cleanupSessionResources(tmuxName, lifecycleDeps, { skipTranscriptUnregister: true });
      }
      for (const id of [...result.tasksCompleted, ...result.tasksTerminated]) {
        await flushTaskTokenUsageBestEffort(id, lifecycleDeps);
        const task = taskStore.getTask(id);
        if (task) {
          unregisterTaskTranscripts(task, lifecycleDeps);
        } else if (typeof lifecycleDeps.tokenTracker?.unregisterTask === 'function') {
          lifecycleDeps.tokenTracker.unregisterTask(id);
        }
      }

      // Reap worktrees for reconcile-driven terminal transitions (#1727).
      // reconcile() bypasses the agent-lifecycle wrappers that normally fire
      // cleanup, so a task whose sessions all died leaves its worktree on
      // disk forever without this — the disk-level twin of the claim-release
      // call above. Fire-and-forget: cleanup runs git/du and must not block
      // the tick; inspectWorktreeCleanup preserves dirty/unmerged/shared
      // worktrees. The completed subset honors cleanupWorktreeOnComplete just
      // like the manual completeTask path; the terminated subset always reaps.
      void cleanupReconciledTaskWorktrees(
        taskStore,
        result,
        deps.agentLifecycleDeps?.interactionLog,
        { cleanupCompleted: deps.agentLifecycleDeps?.getCleanupWorktreeOnComplete?.() ?? true },
      )
        .then((cleaned) => {
          if (cleaned.length > 0) {
            console.log(
              `[worktree-cleanup] reconcile reaped worktrees for ${cleaned.length} task(s)`,
            );
          }
        })
        .catch(() => {});

      if (
        result.markedCompleted.length > 0
        || result.tasksCompleted.length > 0
        || result.tasksTerminated.length > 0
        || result.worktreesMissing.length > 0
        || result.worktreesStale.length > 0
        || result.worktreesChanged.length > 0
        || autoCloseResult.closedTaskIds.length > 0
        || deliveredResult.completedTaskIds.length > 0
        || terminalVerdictResult.completedTaskIds.length > 0
        || pendingTtlResult.expiredTaskIds.length > 0
        || finishedAwaitingAckTtlResult.reclaimedTaskIds.length > 0
        || finishedAwaitingAckTtlResult.autoCompletedTaskIds.length > 0
        || (hungSuspectTtlResult?.reclaimedTaskIds.length ?? 0) > 0
        // Issue #4241: a new or dropped TTL warning changes the banner.
        || (hungSuspectTtlResult?.warnedTaskIds?.length ?? 0) > 0
        || (hungSuspectTtlResult?.clearedWarningTaskIds?.length ?? 0) > 0
        || (providerPausedTtlResult?.reclaimedTaskIds.length ?? 0) > 0
        || orphanLoopsFailed > 0
        || promotedPending > 0
      ) {
        broadcastDashboardSnapshot(deps);
      }
    } catch (err) {
      console.error('Error during liveness check:', err);
    } finally {
      livenessTickRunning = false;
    }
  }, livenessIntervalMs);

  timerHealth?.register('snoozeExpiry', SNOOZE_EXPIRY_INTERVAL_MS);
  const snoozeExpiryInterval = setInterval(() => {
    timerHealth?.recordFire('snoozeExpiry', SNOOZE_EXPIRY_INTERVAL_MS);
    try {
      if (restoreExpiredSnoozes(queue, taskStore)) {
        broadcastDashboardSnapshot(deps);
      }
    } catch (err) {
      console.error('Error expiring snoozes:', err);
    }
  }, SNOOZE_EXPIRY_INTERVAL_MS);

  // --- Periodic task persistence ---
  // Uses saveTasksWithSnapshotPolicy with 'daily' so the first successful
  // save of each local day copies tasks.json to tasks.json.daily.YYYYMMDD.
  // Snapshot failures are logged inside the helper and never block the save.
  //
  // Re-entrancy guard (issue #2812 — same pattern as the tokenScan, watchdog,
  // and liveness ticks above): a slow save (large tasks.json, a busy disk, or a
  // stalled coalescing-scheduler flush) can still be awaiting I/O when the next
  // interval fires. Without this single-flight guard, overlapping ticks stack
  // concurrent task-state and detection-stats writes to the same files. The
  // `finally` re-arms on both resolution and rejection, so one failed save
  // never wedges the flag and suppresses all future saves.
  timerHealth?.register('save', saveIntervalMs);
  let saveTickRunning = false;
  const saveInterval = setInterval(async () => {
    if (saveTickRunning) return;
    saveTickRunning = true;
    timerHealth?.recordFire('save', saveIntervalMs);
    try {
      await runPersistenceSaveTick(deps);
    } finally {
      saveTickRunning = false;
    }
  }, saveIntervalMs);

  // --- Periodic quota usage polling (optional) ---
  // Uses setTimeout chain (not setInterval) so each tick respects the adapter's
  // current interval, which changes dynamically during backoff and recovery.
  let quotaPollTimeout: ReturnType<typeof setTimeout> | null = null;
  let quotaPollStopped = false;
  let stopQuotaPoll: (() => void) | undefined;
  if (deps.quotaAdapter) {
    const quotaAdapter = deps.quotaAdapter;
    timerHealth?.register('quotaPoll', quotaAdapter.getCurrentIntervalMs());

    stopQuotaPoll = () => {
      quotaPollStopped = true;
      if (quotaPollTimeout) {
        clearTimeout(quotaPollTimeout);
        quotaPollTimeout = null;
      }
    };

    async function pollQuota(): Promise<void> {
      if (quotaPollStopped) return;
      quotaPollTimeout = null;
      const intervalMs = quotaAdapter.getCurrentIntervalMs();
      timerHealth?.recordFire('quotaPoll', intervalMs);
      try {
        const changed = await quotaAdapter.poll();
        if (quotaPollStopped) return;
        if (changed) {
          const quota = quotaAdapter.getLatest();
          if (quota) broadcastToAll({ type: 'quotaStatus', quota });
        }
      } catch {
        // non-critical
      }
      if (quotaPollStopped) return;
      // Schedule next poll using the adapter's (possibly updated) interval
      const nextIntervalMs = quotaAdapter.getCurrentIntervalMs();
      // Keep expected cadence current for overdue checks during backoff.
      timerHealth?.register('quotaPoll', nextIntervalMs);
      quotaPollTimeout = setTimeout(pollQuota, nextIntervalMs);
      quotaPollTimeout.unref?.();
    }

    // Fire immediately on startup
    void pollQuota();
  }

  // --- Scheduled data-directory maintenance prune (on by default, every 24h) ---
  // KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS=0 turns it off. The first sweep is a
  // deferred startup fire (issue #2635) — not delay 0, so boot I/O stays
  // light — then the interval continues. Each sweep is fully wrapped in
  // runScheduledMaintenancePrune so a failure is logged and never crashes
  // the server.
  let maintenancePruneInterval: ReturnType<typeof setInterval> | null = null;
  let maintenancePruneStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const maintenancePrune = deps.maintenancePrune;
  if (maintenancePrune && maintenancePrune.intervalHours > 0) {
    const intervalMs = maintenancePrune.intervalHours * 60 * 60 * 1000;
    console.log(
      `[maintenance-prune] scheduled sweep enabled every ${maintenancePrune.intervalHours}h ` +
        `(dir=${maintenancePrune.dataDir})`,
    );
    timerHealth?.register('maintenancePrune', intervalMs);
    maintenancePruneStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOURLY_SAFETY_NET_STARTUP_DELAY_MS,
      name: 'maintenancePrune',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void runScheduledMaintenancePrune(maintenancePrune); },
    });
    maintenancePruneInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'maintenancePrune')) return;
      timerHealth?.recordFire('maintenancePrune', intervalMs);
      void runScheduledMaintenancePrune(maintenancePrune);
    }, intervalMs);
  }

  // --- Mid-process server.log size-cap rotation (issue #1991), ON by default ---
  // Prod launches redirect stdout/stderr to ~/.kookr/server.log; without a
  // mid-process rotate that file grows without bound between restarts. When
  // over threshold we rename generations (same scheme as prod-restart) and
  // freopen stdio onto a fresh file so subsequent writes are not lost.
  // Disable with KOOKR_SERVER_LOG_MAX_BYTES=0, KOOKR_LOG_GENERATIONS=0, or
  // KOOKR_SERVER_LOG_ROTATE_INTERVAL_MS=0.
  let serverLogRotationInterval: ReturnType<typeof setInterval> | null = null;
  const serverLogRotation = deps.serverLogRotation;
  if (
    serverLogRotation
    && serverLogRotation.intervalMs > 0
    && serverLogRotation.maxBytes > 0
    && serverLogRotation.generations > 0
  ) {
    const intervalMs = serverLogRotation.intervalMs;
    console.log(
      `[server-log-rotation] size-cap check every ${intervalMs}ms ` +
        `(maxBytes=${serverLogRotation.maxBytes}, generations=${serverLogRotation.generations}, ` +
        `path=${serverLogRotation.logPath})`,
    );
    timerHealth?.register('serverLogRotation', intervalMs);
    serverLogRotationInterval = setInterval(() => {
      // Disk-growth control is operational hygiene, not a critical control loop
      // — skip under event-loop pressure like the other non-critical timers.
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'serverLogRotation')) return;
      timerHealth?.recordFire('serverLogRotation', intervalMs);
      const run = serverLogRotation.run ?? runServerLogRotationTick;
      run(serverLogRotation);
    }, intervalMs);
  }

  // --- Relay-orphan sweep (issue #1723 / #1885), ON by default ---
  // Reaps leaked `relay/server.ts` processes whose task worktree no longer
  // exists OR which carry the test-spawn marker (#1885) — the always-on backstop
  // for the die-with-parent watchdog. Enabled by default (1h); set
  // KOOKR_RELAY_ORPHAN_SWEEP_INTERVAL_HOURS=0 to disable. Production-safe: a live
  // relay is never worktree-gone nor test-spawned, so it is never selected.
  let relayOrphanSweepInterval: ReturnType<typeof setInterval> | null = null;
  let relayOrphanSweepStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const relayOrphanSweep = deps.relayOrphanSweep;
  if (relayOrphanSweep && relayOrphanSweep.intervalHours > 0) {
    const intervalMs = relayOrphanSweep.intervalHours * 60 * 60 * 1000;
    console.log(
      `[relay-orphan-sweep] scheduled sweep enabled every ${relayOrphanSweep.intervalHours}h`,
    );
    timerHealth?.register('relayOrphanSweep', intervalMs);
    // Startup reclaim: a long-lived daemon may already be carrying a night's
    // worth of orphans (#1885 was found at 29 / ~1.5 GB). Run one sweep shortly
    // after boot — deferred off the startup I/O spike — so the accumulated leak
    // is cleared without waiting a full interval or a restart. Stamp last-fired
    // on this path too (issue #2635) so timer-health is not empty until the
    // first hourly interval.
    relayOrphanSweepStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: RELAY_ORPHAN_SWEEP_STARTUP_DELAY_MS,
      name: 'relayOrphanSweep',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void runScheduledRelayOrphanSweep(relayOrphanSweep); },
    });
    relayOrphanSweepInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'relayOrphanSweep')) return;
      timerHealth?.recordFire('relayOrphanSweep', intervalMs);
      void runScheduledRelayOrphanSweep(relayOrphanSweep);
    }, intervalMs);
  }

  // --- Host-stale dtach reaper (issues #2356, #2384), ON by default (5m) ---
  // Reclaims process-table kookr-dtach masters outside the session reaper
  // (missing_socket_aged always selects, rate-limited). Fail-closed selection;
  // dry-run/rate-limit via env.
  let hostStaleDtachReapInterval: ReturnType<typeof setInterval> | null = null;
  let hostStaleDtachReapStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const hostStaleDtachReaper = deps.hostStaleDtachReaper;
  if (hostStaleDtachReaper && hostStaleDtachReaper.intervalMinutes > 0) {
    const intervalMs = hostStaleDtachReaper.intervalMinutes * 60 * 1000;
    console.log(
      `[host-stale-dtach-reaper] scheduled sweep enabled every ${hostStaleDtachReaper.intervalMinutes}m`,
    );
    timerHealth?.register('hostStaleDtachReap', intervalMs);
    hostStaleDtachReapStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOST_STALE_DTACH_REAP_STARTUP_DELAY_MS,
      name: 'hostStaleDtachReap',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void runScheduledHostStaleDtachReap(hostStaleDtachReaper.service); },
    });
    hostStaleDtachReapInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'hostStaleDtachReap')) return;
      timerHealth?.recordFire('hostStaleDtachReap', intervalMs);
      void runScheduledHostStaleDtachReap(hostStaleDtachReaper.service);
    }, intervalMs);
  }

  // --- Reflect-worktree orphan sweep (issue #1860), optional ---
  // Reaps ephemeral reflect worktrees whose source task is gone — periodic
  // backstop for the startup sweep so long-lived instances don't fill disk.
  // Default interval is 1h when wired from bootstrap; intervalHours <= 0
  // disables. Deliberately does NOT run at timer start (boot already sweeps).
  let reflectWorktreeSweepInterval: ReturnType<typeof setInterval> | null = null;
  const reflectWorktreeSweep = deps.reflectWorktreeSweep;
  if (reflectWorktreeSweep && reflectWorktreeSweep.intervalHours > 0) {
    const intervalMs = reflectWorktreeSweep.intervalHours * 60 * 60 * 1000;
    console.log(
      `[reflect-sweep] scheduled sweep enabled every ${reflectWorktreeSweep.intervalHours}h ` +
        `(dir=${reflectWorktreeSweep.reflectWorktreesDir})`,
    );
    timerHealth?.register('reflectWorktreeSweep', intervalMs);
    reflectWorktreeSweepInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'reflectWorktreeSweep')) return;
      timerHealth?.recordFire('reflectWorktreeSweep', intervalMs);
      void runScheduledReflectWorktreeSweep(reflectWorktreeSweep);
    }, intervalMs);
  }

  // --- Supervision watchdog tick (RFC attachable-task-supervisor P2a), optional ---
  // Level-triggered: each run recomputes from supervision files + task state, so
  // the startup run and the periodic runs are the same function. The startup run
  // is delayed 5 s so boot reconciliation settles first.
  let supervisionInterval: ReturnType<typeof setInterval> | null = null;
  let supervisionStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const supervisionTick = deps.supervisionTick;
  if (supervisionTick) {
    timerHealth?.register('supervision', supervisionTick.intervalMs);
    supervisionStartupTimer = setTimeout(() => void supervisionTick.run(), 5_000);
    supervisionInterval = setInterval(() => {
      timerHealth?.recordFire('supervision', supervisionTick.intervalMs);
      void supervisionTick.run();
    }, supervisionTick.intervalMs);
  }

  // --- Supervisor-sentinel guard tick (issue #4239, P0 dry run), optional ---
  // Level-triggered like the supervision tick: state comes from the sentinel's files.
  let sentinelInterval: ReturnType<typeof setInterval> | null = null;
  let sentinelStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const sentinelTick = deps.sentinelTick;
  if (sentinelTick) {
    timerHealth?.register('sentinel', sentinelTick.intervalMs);
    sentinelStartupTimer = setTimeout(() => void sentinelTick.run(), 10_000);
    sentinelInterval = setInterval(() => {
      timerHealth?.recordFire('sentinel', sentinelTick.intervalMs);
      void sentinelTick.run();
    }, sentinelTick.intervalMs);
  }

  // --- Hourly prod smoke tick (issue #1593), optional ---
  // A cheap in-process liveness check: runs the same bounded smoke suite the
  // deploy gate uses against the live instance, on the tick's own cadence, and
  // files/updates an operational alert artifact on failure. No agent spawn.
  // maybeRun() guards pile-up and never throws, so the interval callback is a
  // one-liner. Undefined unless bootstrap enabled it (default: prod port 4800).
  let prodSmokeTickInterval: ReturnType<typeof setInterval> | null = null;
  let prodSmokeTickStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const prodSmokeTick = deps.prodSmokeTick;
  if (prodSmokeTick) {
    const intervalMs = prodSmokeTick.hostIntervalMs;
    console.log(
      `[prod-smoke-tick] hourly liveness tick enabled (every ${Math.round(intervalMs / 60_000)}m; ` +
        `artifact=${prodSmokeTick.alertArtifactPath})`,
    );
    timerHealth?.register('prodSmokeTick', intervalMs);
    prodSmokeTickStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOURLY_SAFETY_NET_STARTUP_DELAY_MS,
      name: 'prodSmokeTick',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void prodSmokeTick.maybeRun({ ignoreCadence: true }); },
    });
    prodSmokeTickInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'prodSmokeTick')) return;
      timerHealth?.recordFire('prodSmokeTick', intervalMs);
      void prodSmokeTick.maybeRun();
    }, intervalMs);
  }

  // --- Deploy-lag detector (issue #1594), optional ---
  // Compares each monitored prod's running SHA against origin/main on its own
  // cadence and files/updates one operational-alert artifact when merged
  // commits sit undeployed past the threshold. Read-only: it never triggers a
  // deploy. maybeRun() guards pile-up and never throws, so the interval callback
  // is a one-liner. Undefined unless bootstrap enabled it (default: prod 4800).
  let deployLagDetectorInterval: ReturnType<typeof setInterval> | null = null;
  let deployLagDetectorStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const deployLagDetector = deps.deployLagDetector;
  if (deployLagDetector) {
    const intervalMs = deployLagDetector.hostIntervalMs;
    console.log(
      `[deploy-lag] detector enabled (every ${Math.round(intervalMs / 60_000)}m; ` +
        `artifact=${deployLagDetector.alertArtifactPath})`,
    );
    timerHealth?.register('deployLagDetector', intervalMs);
    deployLagDetectorStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOURLY_SAFETY_NET_STARTUP_DELAY_MS,
      name: 'deployLagDetector',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void deployLagDetector.maybeRun({ ignoreCadence: true }); },
    });
    deployLagDetectorInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'deployLagDetector')) return;
      timerHealth?.recordFire('deployLagDetector', intervalMs);
      void deployLagDetector.maybeRun();
    }, intervalMs);
  }

  // --- Deploy-convergence controller (issue #2226), optional ---
  // In-process auto-advance + residual page so merge→prod does not depend on
  // a manually registered agent schedule (the 2026-08-11 stall: schedule
  // missing, behindCount≥1, deploying=false, health green). maybeRun() never
  // throws and self-gates pile-up/cadence.
  let deployConvergenceInterval: ReturnType<typeof setInterval> | null = null;
  let deployConvergenceStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const deployConvergenceController = deps.deployConvergenceController;
  if (deployConvergenceController) {
    const intervalMs = deployConvergenceController.hostIntervalMs;
    console.log(
      `[deploy-convergence] controller enabled (every ${Math.round(intervalMs / 60_000)}m; ` +
        'act on DIVERGENT past grace + residual page when behind+idle)',
    );
    timerHealth?.register('deployConvergence', intervalMs);
    deployConvergenceStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOURLY_SAFETY_NET_STARTUP_DELAY_MS,
      name: 'deployConvergence',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void deployConvergenceController.maybeRun({ ignoreCadence: true }); },
    });
    deployConvergenceInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'deployConvergence')) return;
      timerHealth?.recordFire('deployConvergence', intervalMs);
      void deployConvergenceController.maybeRun();
    }, intervalMs);
  }

  // --- Integration train liveness monitor (issue #3796), optional ---
  let integrationTrainMonitorInterval: ReturnType<typeof setInterval> | null = null;
  let integrationTrainMonitorStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const integrationTrainMonitor = deps.integrationTrainMonitor;
  if (integrationTrainMonitor) {
    const intervalMs = integrationTrainMonitor.hostIntervalMs;
    console.log(`[integration-train-monitor] enabled (every ${Math.round(intervalMs / 60_000)}m)`);
    timerHealth?.register('integrationTrainMonitor', intervalMs);
    integrationTrainMonitorStartupTimer = scheduleNonCriticalStartupTick({
      delayMs: HOURLY_SAFETY_NET_STARTUP_DELAY_MS,
      name: 'integrationTrainMonitor',
      intervalMs,
      gate: nonCriticalTickPause,
      timerHealth,
      run: () => { void integrationTrainMonitor.maybeRun(); },
    });
    integrationTrainMonitorInterval = setInterval(() => {
      if (shouldSkipNonCriticalLifecycleTick(nonCriticalTickPause, 'integrationTrainMonitor')) return;
      timerHealth?.recordFire('integrationTrainMonitor', intervalMs);
      void integrationTrainMonitor.maybeRun();
    }, intervalMs);
  }

  return {
    tokenScanInterval,
    watchdogInterval,
    livenessInterval,
    snoozeExpiryInterval,
    saveInterval,
    get quotaPollTimeout() {
      return quotaPollTimeout;
    },
    stopQuotaPoll,
    maintenancePruneInterval,
    maintenancePruneStartupTimer,
    serverLogRotationInterval,
    prodSmokeTickInterval,
    prodSmokeTickStartupTimer,
    deployLagDetectorInterval,
    deployLagDetectorStartupTimer,
    deployConvergenceInterval,
    deployConvergenceStartupTimer,
    integrationTrainMonitorInterval,
    integrationTrainMonitorStartupTimer,
    relayOrphanSweepInterval,
    relayOrphanSweepStartupTimer,
    hostStaleDtachReapInterval,
    hostStaleDtachReapStartupTimer,
    reflectWorktreeSweepInterval,
    supervisionInterval,
    supervisionStartupTimer,
    sentinelInterval,
    sentinelStartupTimer,
  };
}

/** Thin adapter so the timer config shape maps cleanly onto the rotation module. */
export function runServerLogRotationTick(config: ServerLogRotationScheduleConfig): void {
  const rotationConfig: ServerLogRotationConfig = {
    logPath: config.logPath,
    maxBytes: config.maxBytes,
    generations: config.generations,
  };
  // Issue #3113: retain the result on health so a persistently failing rotation
  // (ENOSPC / EACCES / read-only FS) is surfaced on /api/health instead of only
  // console.error'd into the very log that is failing to rotate.
  const result = runScheduledServerLogRotation(rotationConfig);
  config.health?.record(result);
}


export function clearAllTimers(handles: TimerHandles): void {
  clearInterval(handles.watchdogInterval);
  clearInterval(handles.tokenScanInterval);
  clearInterval(handles.livenessInterval);
  clearInterval(handles.snoozeExpiryInterval);
  clearInterval(handles.saveInterval);
  handles.stopQuotaPoll?.();
  if (handles.quotaPollTimeout) clearTimeout(handles.quotaPollTimeout);
  if (handles.maintenancePruneInterval) clearInterval(handles.maintenancePruneInterval);
  if (handles.maintenancePruneStartupTimer) clearTimeout(handles.maintenancePruneStartupTimer);
  if (handles.serverLogRotationInterval) clearInterval(handles.serverLogRotationInterval);
  if (handles.prodSmokeTickInterval) clearInterval(handles.prodSmokeTickInterval);
  if (handles.prodSmokeTickStartupTimer) clearTimeout(handles.prodSmokeTickStartupTimer);
  if (handles.deployLagDetectorInterval) clearInterval(handles.deployLagDetectorInterval);
  if (handles.deployLagDetectorStartupTimer) clearTimeout(handles.deployLagDetectorStartupTimer);
  if (handles.deployConvergenceInterval) clearInterval(handles.deployConvergenceInterval);
  if (handles.deployConvergenceStartupTimer) clearTimeout(handles.deployConvergenceStartupTimer);
  if (handles.integrationTrainMonitorInterval) clearInterval(handles.integrationTrainMonitorInterval);
  if (handles.integrationTrainMonitorStartupTimer) clearTimeout(handles.integrationTrainMonitorStartupTimer);
  if (handles.relayOrphanSweepInterval) clearInterval(handles.relayOrphanSweepInterval);
  if (handles.relayOrphanSweepStartupTimer) clearTimeout(handles.relayOrphanSweepStartupTimer);
  if (handles.hostStaleDtachReapInterval) clearInterval(handles.hostStaleDtachReapInterval);
  if (handles.hostStaleDtachReapStartupTimer) clearTimeout(handles.hostStaleDtachReapStartupTimer);
  if (handles.reflectWorktreeSweepInterval) clearInterval(handles.reflectWorktreeSweepInterval);
  if (handles.supervisionInterval) clearInterval(handles.supervisionInterval);
  if (handles.supervisionStartupTimer) clearTimeout(handles.supervisionStartupTimer);
  if (handles.sentinelInterval) clearInterval(handles.sentinelInterval);
  if (handles.sentinelStartupTimer) clearTimeout(handles.sentinelStartupTimer);
}

/**
 * One liveness pass over the tasks blocked on a permission prompt: the 3-minute page (issue #3872)
 * and Lucy's card (issue #3932) read the same list. Each has its own try/catch so neither silences
 * the other, and Lucy is told nothing when the list could not be built: an empty list would tell
 * her every prompt was answered.
 */
export function evaluatePermissionPromptWaits(
  collect: () => ReturnType<typeof collectPermissionPromptWaits>,
  alerter: Pick<PermissionPromptWaitAlerter, 'evaluate'> | undefined,
  notifier: Pick<LucyPermissionNotifier, 'evaluate'> | undefined,
): void {
  let waits: ReturnType<typeof collectPermissionPromptWaits> | undefined;
  try {
    waits = collect();
    alerter?.evaluate(waits);
  } catch (err) {
    console.warn(
      '[liveness] permission-prompt wait alerter threw:',
      err instanceof Error ? err.message : err,
    );
  }
  if (!waits) return;
  try {
    notifier?.evaluate(waits);
  } catch (err) {
    console.warn(
      '[liveness] Lucy permission notifier threw:',
      err instanceof Error ? err.message : err,
    );
  }
}
