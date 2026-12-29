import { InvalidTransitionError, type Task, type TaskStore } from '../core/tasks.js';
import { launchPermissionOverrideOption } from './launch-permission-override.js';
import { isTerminalStatus, type TerminationCause, type TerminationReason } from '../core/task-status.js';
import type { Monitor } from '../core/monitor.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import type { Watchdog } from '../core/watchdog.js';
import type { AgentEvent, TokenUsage } from '../core/types.js';
import type { HookFileWatcher } from './hook-watcher.js';
import type { DeferredInteractionLogWriter } from '../core/interaction-log.js';
import { nowISO } from '../core/interaction-log.js';
import { launchIntentPins, validatePersistedLaunchIntent } from '../core/task-launch-intent.js';
import type { GitHubScannerService } from '../core/github-scanner-service.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { AdapterRegistry, DEFAULT_RESUME_CONTINUATION_MESSAGE } from '../adapters/agent-adapter.js';
import type { ServerMessage } from '../shared/contracts/messages.js';
import { MAX_ACTIVE_TASKS } from './config.js';
import { cleanupTaskWorktrees, isTaskWorktreeReservedForChain } from '../adapters/git-worktree.js';
import { getProjectId, deriveCanonicalPath } from '../core/project-identity.js';
import { isMissingWorktreeHealth } from '../core/worktree-health.js';
import { displayPromptForTask } from '../core/prompt-display.js';
import type { ProjectConfigStore } from '../core/project-config-store.js';
import { createSnapshotMessage } from './use-cases/get-snapshot.js';
import { prepareSpawnLoadout, type LoadoutStore } from './plugin-manager/loadout-store.js';
import type { PluginMutationService } from './plugin-manager/mutation-service.js';
import { stampSessionConfigEpoch, type ConfigEpochStore } from './plugin-manager/config-epoch.js';
import { removeReflectWorktree } from './use-cases/request-task-reflect.js';
import type { TerminalInputCoordinator } from './terminal-input-coordinator.js';
import { evaluateCriteriaVerdict } from '../core/criteria-verdict.js';
import type { TelegramTaskOutcome } from '../shared/contracts/telegram.js';
import type { DependencyPreflightRunner } from '../core/launch-dependency-preflight.js';
import { runLaunchDependencyPreflights } from './launch-dependency-runner.js';
import { defaultVerdictPath } from '../core/ralph-iteration-verdict.js';
import { buildTaskResumeContext, withReopenNote } from './resume-context.js';
import type { ResumeContext } from '../adapters/agent-adapter.js';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  allocateLaunchSessionId,
  isLaunchTimeoutError,
  noteLaunchSession,
  reapAbandonedLaunchSession,
  reapLaunchSession,
  raceLaunchAgainstTimeout,
  type LaunchReapGuard,
} from './launch-timeout.js';
import type { LaunchDependencyAdmission, LaunchDependencyAdmissionDecision } from '../core/launch-dependency-admission.js';
import {
  isSameTaskLaunchAdmission,
  taskOwnsLiveProbeSession,
  taskAdmissionForDeniedDecision,
  taskAdmissionForFailedProbe,
  taskAdmissionForProbe,
  taskAdmissionForProbeCapacityWait,
} from '../core/launch-dependency-task-admission.js';
import type { TaskTailStore } from '../core/task-tail-store.js';
import {
  stampTaskCompletionProvenance,
  type CompletionPath,
} from '../core/lesson-decision.js';
import { appendAuditRow } from '../core/audit-log.js';
import { terminalSourceFromActor } from '../core/terminal-receipt.js';
import type { TerminalTransitionSource } from '../shared/contracts/task.js';
import { DEFAULT_MAX_COMPLETION_HOLD_MS, isCompletionHoldActive } from '../core/completion-hold.js';

/**
 * Thrown by automated close/terminate callers when `respectCompletionHold` is
 * enabled and the task carries an active operator completion hold. Callers must
 * catch this before generic error handlers so no audit/failure/digest
 * bookkeeping runs.
 */
export class CompletionHeldError extends Error {
  readonly code = 'completion_held' as const;
  constructor(readonly taskId: string) {
    super(`Task ${taskId} has an active completion hold`);
    this.name = 'CompletionHeldError';
  }
}
import { CHAIN_ENDED_WITHOUT_HANDOFF_BULLET, endsChainWithoutHandoff } from '../core/completion/chain-handoff.js';
import {
  planTerminalClassification,
  type TerminalClassificationPlan,
  type ProviderTransientRetryRequest,
  type ProviderTransientAlertRequest,
} from '../core/silent-failure-classifier.js';

// ---------------------------------------------------------------------------
// Post-launch registration (used by WS handler and REST routes)
// ---------------------------------------------------------------------------

export interface AgentLifecycleDeps {
  monitor: Monitor;
  watchdog: Watchdog;
  hookWatcher: HookFileWatcher;
  interactionLog?: DeferredInteractionLogWriter;
  githubScanner: GitHubScannerService;
  autoNameTask: (taskId: string, prompt: string, cwd: string, criteria?: string) => void;
  taskStore?: TaskStore;
  /**
   * Plugin-loadout store (RFC Layer 2 / slice 2b). Carried here so every
   * `promotePendingTasks` caller threads it uniformly. Promotion is a parked
   * task's FIRST spawn, so it resolve-or-replays (unlike crash-recovery / Ralph
   * relaunch, which only replay an already-recorded loadout). Optional — absent
   * (tests / feature off) means no loadout, byte-identical to today.
   */
  loadoutStore?: LoadoutStore;
  /**
   * Config-epoch store (RFC "Surfacing reload drift"). Carried alongside
   * `loadoutStore` so promotion (a parked task's first spawn) stamps the epoch
   * it started under. Optional — absent (tests / feature off) means no stamp.
   */
  configEpochStore?: ConfigEpochStore;
  /**
   * Shared plugin mutation lock (RFC Layer 4 spawn gate). When present and the
   * gate is active, a promoted task's loadout record commits under this lock so a
   * concurrent auto-update cannot interleave. Optional — absent means no-op gate.
   */
  pluginMutationService?: PluginMutationService;
  /**
   * Optional project-config store. When supplied, the lifecycle stamps
   * ProjectConfig.localPath on first task start so the launch dialog can
   * pre-fill the cwd field for project-drawer launches.
   */
  projectConfigStore?: ProjectConfigStore;
  terminalInputCoordinator?: Pick<TerminalInputCoordinator, 'registerSession'>;
  /** Live default used by completion paths that omit a per-task override. */
  getCleanupWorktreeOnComplete?: () => boolean;
  /** Configured root for ephemeral reflection worktrees. */
  reflectWorktreesDir?: string;
  /**
   * Issue-claim registry (RFC rfc-issue-ownership-lock). Carried here so the
   * reconcile call sites (lifecycle-timers) can release claims for
   * reconcile-driven terminal transitions (R9). Absent when
   * KOOKR_ISSUE_CLAIMS is off.
   */
  issueClaimRegistry?: {
    safeReleaseAllFor(
      taskId: string,
      reason?: 'released' | 'dead_reclaim' | 'orphan_reclaim',
    ): Array<{ repo: string; number: number }>;
  };
  /**
   * Optional remote-chat back-channel for terminal task outcomes. Implementers
   * must isolate their own failures so lifecycle transitions cannot be blocked.
   */
  onTaskOutcome?: (taskId: string, outcome: TelegramTaskOutcome) => void;
  /**
   * Notify the schedule service when a task reaches a terminal outcome so
   * consecutiveFailures / auto-pause stay accurate (issue #2353). Optional —
   * absent in tests / minimal wirings. Must not throw into the lifecycle path.
   */
  recordScheduleTaskTerminal?: (
    taskId: string,
    status: 'completed' | 'cancelled',
    terminationReason?: TerminationReason,
  ) => void | Promise<void>;
  /** Shared provider-aware circuit used by new launches and pending promotion. */
  launchDependencyAdmission?: LaunchDependencyAdmission;
  /** Optional preflight runner seam for provider recovery probes. */
  dependencyPreflightRunner?: DependencyPreflightRunner;
  /** Live adapter-launch timeout used by pending promotion recovery. */
  getLaunchTimeoutMs?: () => number;
  /** Claim deferred orchestration ownership after a parked task gets a session. */
  onPendingTaskPromoted?: (task: Task) => void | Promise<void>;
  /** Force durable task state at crash-sensitive pre-launch boundaries. */
  flushTasks: () => Promise<void>;
  /**
   * Ask for a coalesced dashboard snapshot, so a launch shows as soon as it
   * begins rather than when its agent is ready.
   */
  requestSnapshotBroadcast?: () => void;
}

/**
 * Performs the full post-launch registration sequence for a newly launched task.
 *
 * This is the single place that registers an agent with the monitor, watchdog,
 * hook file watcher, interaction log, GitHub scanner, and AI task naming.
 * All code paths that launch agents (WS messages, REST API) call this function.
 */
export async function registerNewAgent(task: Task, deps: AgentLifecycleDeps): Promise<void> {
  const { monitor, watchdog, hookWatcher, interactionLog, githubScanner, autoNameTask } = deps;

  // Register only live sessions — skip completed, aborted, or crash-recovered ones.
  // After crash recovery, a task may have old dead sessions alongside the new one;
  // registering dead sessions creates ghost agents in the monitor with false anomalies.
  for (const session of task.sessions) {
    if (session.lastStatus === 'completed' || session.lastStatus === 'aborted' || session.crashRecovered) {
      continue;
    }
    monitor.registerAgent(session.tmuxSession);
    deps.terminalInputCoordinator?.registerSession(session.tmuxSession);
    watchdog.registerAgent(session.tmuxSession);
    if (!hookWatcher.isWatching(session.tmuxSession)) {
      hookWatcher.watch(session.tmuxSession, { replayExisting: true });
    }
  }

  // Log the launch event
  const launchedSession = task.sessions[task.sessions.length - 1];
  await interactionLog?.append({
    type: 'agent_launched',
    agentId: launchedSession?.tmuxSession ?? task.id,
    taskPrompt: task.prompt,
    timestamp: new Date().toISOString(),
  });

  // Scan task prompt for GitHub issue/PR references
  if (githubScanner.isActive()) {
    void githubScanner.processTaskPrompt(task.id);
  }

  // AI-generate a short task name. Tasks are now named from birth (issue
  // #1554): a task with no explicit name carries the deterministic placeholder
  // and `autoNamed=true`, which the LLM namer may upgrade. Skip only when the
  // name is authoritative (explicit playbook/user name, `autoNamed` absent).
  if (!task.name || task.autoNamed) {
    autoNameTask(task.id, displayPromptForTask(task), task.cwd, task.criteria);
  }

  // Resolve project identity (fire-and-forget — non-blocking). The launch
  // service already asked for it at creation; this covers a task that still has
  // none (created before that existed, or started before the lookup returned).
  // Also stamp ProjectConfig.localPath on first task start so the launch
  // dialog can pre-fill the cwd for project-drawer launches. The store
  // call awaits its own save, so a process crash immediately after stamping
  // does not lose the value.
  if (deps.taskStore && (!task.projectId || deps.projectConfigStore)) {
    const store = deps.taskStore;
    const configStore = deps.projectConfigStore;
    getProjectId(task.cwd)
      .then(async (projectId) => {
        if (!task.projectId) store.setProjectId(task.id, projectId);
        // A task launched for another project than its folder's says nothing
        // about where that project lives.
        if (configStore && (!task.projectId || task.projectId === projectId)) {
          const canonical = deriveCanonicalPath(task.cwd);
          if (canonical) {
            await configStore.setLocalPathIfUnset(projectId, canonical);
          }
        }
      })
      .catch((err) => {
        // Best-effort — git failures (no remote) and config-store save
        // failures (ENOSPC, EROFS) are both non-fatal here; the task has
        // already launched. Log so a real disk problem does not stay
        // silent for ops.
        console.error('[lifecycle] projectId/localPath resolution failed:', err);
      });
  }
}

// ---------------------------------------------------------------------------
// Terminal input: clear anomaly state on user interaction
// ---------------------------------------------------------------------------

export interface TerminalInputDeps {
  monitor: Monitor;
  watchdog?: Pick<Watchdog, 'recordInputReceived'>;
  abortPendingSuggestion: (agentId: string, outcome?: 'used' | 'cleared') => void;
  broadcastToAll: (msg: ServerMessage) => void;
  serverCwd: string;
  /** Optional task-store reference for snapshot relation projection (#601). */
  taskStore?: TaskStore;
}

/**
 * Handle Enter-key input on a terminal session: clear needs_input /
 * permission_blocked anomaly state, abort any pending suggestion, and
 * broadcast an updated snapshot.
 */
export function handleTerminalInput(
  deps: TerminalInputDeps,
  sessionName: string,
  opts?: { source?: 'keystroke' },
): void {
  const changed = opts
    ? deps.monitor.markInputReceived(sessionName, opts)
    : deps.monitor.markInputReceived(sessionName);
  if (changed) {
    deps.watchdog?.recordInputReceived(sessionName);
    deps.abortPendingSuggestion(sessionName);
    deps.broadcastToAll(createSnapshotMessage({
      monitor: deps.monitor,
      serverCwd: deps.serverCwd,
      ...(deps.taskStore ? { relationTaskStore: deps.taskStore } : {}),
    }));
  }
}

/**
 * Handle any keystroke on a terminal session.  Only acts when the agent is
 * permission-blocked (single-char responses like 'y'/'a'/'n' don't require
 * Enter). The overlay is tagged `keystroke` because the key may only move the
 * highlight, leaving the prompt on screen, so the choice-dialog input guard
 * keeps refusing replies until a hook event shows the prompt resolved (#3516).
 */
export function handleTerminalKeystroke(
  deps: TerminalInputDeps,
  sessionName: string,
): void {
  if (deps.monitor.isPermissionBlocked(sessionName)) {
    handleTerminalInput(deps, sessionName, { source: 'keystroke' });
  }
}

// ---------------------------------------------------------------------------
// Task completion / cancellation
// ---------------------------------------------------------------------------

/**
 * Dependencies for task completion/cancellation operations.
 * Uses structural typing so callers can pass any matching objects.
 */
export interface LifecycleDeps {
  adapter: {
    stop(tmuxName: string): Promise<void>;
    /** Optional — when present, session stop paths snapshot a durable tail first. */
    captureDisplay?(tmuxName: string): Promise<string>;
  };
  monitor: { unregisterAgent(agentId: string): void; getAgentEvents?(agentId: string): AgentEvent[] };
  taskStore: TaskStore;
  interactionLog?: DeferredInteractionLogWriter;
  hookWatcher?: { stop(tmuxName: string): void };
  watchdog?: { unregisterAgent(agentId: string): void };
  shadowRegistry?: { unregisterAgent(agentId: string): void };
  tokenTracker?: {
    unregister(transcriptPath: string): void;
    /**
     * Drop every transcript for a task on terminal transition (issue #1620,
     * change d). Covers subagent (sidechain) transcripts registered under the
     * parent task id, which the per-session {@link unregister} path never
     * reached — leaving them re-scanned every 5s for the process lifetime.
     */
    unregisterTask?(taskId: string): void;
    /**
     * Run a final incremental scan before teardown unregisters transcripts
     * (issue #4527), so tokens written after the last timer tick or Stop hook
     * are not dropped.
     */
    scanTask?(taskId: string): Promise<boolean>;
    /** Read aggregated task usage after {@link scanTask} so teardown can persist it. */
    getUsage?(taskId: string): TokenUsage | undefined;
  };
  suppressionTracker?: { reset(agentId: string): void };
  /** Optional queue — used to clear task-keyed snoozes on terminal transitions. */
  queue?: Pick<AttentionQueue, 'purgeTask'>;
  terminalInputCoordinator?: Pick<TerminalInputCoordinator, 'cleanupSession'>;
  /** Workspace lease service — releases leases on task completion (Phase 1b). */
  leaseService?: { release(worktreePath: string, ownerId: string): boolean };
  /** Workspace attempt repository — records cleanup attempts (Phase 1b). */
  attemptRepository?: import('../core/workspace-attempt-repository.js').WorkspaceAttemptRepository;
  /**
   * Issue-claim registry — releases issue-ownership claims on terminal
   * transitions (RFC rfc-issue-ownership-lock R8/R9b). Absent when
   * KOOKR_ISSUE_CLAIMS is off; safeReleaseAllFor never throws.
   */
  issueClaimRegistry?: {
    safeReleaseAllFor(
      taskId: string,
      reason?: 'released' | 'dead_reclaim' | 'orphan_reclaim',
    ): Array<{ repo: string; number: number }>;
  };
  /** Live default used when a completion request omits its per-task override. */
  getCleanupWorktreeOnComplete?: () => boolean;
  /** Live `longRunningJobReclaimCapHours * 3_600_000` ceiling for completion holds. */
  getLongRunningJobReclaimCapMs?: () => number;
  /** Configured root for ephemeral reflection worktrees. */
  reflectWorktreesDir?: string;
  /**
   * Optional remote-chat back-channel for terminal task outcomes. Implementers
   * must isolate their own failures so lifecycle transitions cannot be blocked.
   */
  onTaskOutcome?: (taskId: string, outcome: TelegramTaskOutcome) => void;
  /**
   * Notify the schedule service on terminal task outcomes so consecutiveFailures
   * / auto-pause stay accurate for live terminate paths (timeout reaper,
   * issue #2353). Optional — absent in tests / minimal wirings. Must not throw
   * into the lifecycle path (wrapped by the caller).
   */
  recordScheduleTaskTerminal?: (
    taskId: string,
    status: 'completed' | 'cancelled',
    terminationReason?: TerminationReason,
  ) => void | Promise<void>;
  /**
   * Durable terminal-tail store (rfc-task-tail-retrieval). When set, live
   * sessions are snapshotted before `adapter.stop` so completed tasks remain
   * peekable for the configured retention window.
   */
  taskTailStore?: Pick<TaskTailStore, 'save' | 'removeByTaskId'>;
  /**
   * In-memory GitHub ref store. Delete and clear-completed drop the finished
   * task's rows so a later poll cannot walk orphan refs after the task
   * record is gone. Terminal-but-still-present tasks are skipped by the
   * scanner itself and keep their last-known snapshot.
   */
  githubStateStore?: Pick<
    import('../core/github-state-store.js').GitHubStateStore,
    'removeTask'
  >;
  /**
   * Shared `audit.jsonl` path (issue #1712). When set, the silent-failure guard
   * writes `task.reclassifiedFailed` / `task.retrySpawned` rows so a
   * reclassified provider-transient failure and any auto-retry are queryable.
   * Best-effort — a missing path simply skips the audit rows.
   */
  auditLogPath?: string;
  /**
   * Bounded auto-retry hook for a schedule-provenance `provider_transient`
   * failure (issue #1712). Absent → no auto-retry (reclassification + alert
   * still fire); the schedule's own next cron remains the backstop.
   */
  providerTransientRetry?: (req: ProviderTransientRetryRequest) => void | Promise<void>;
  /**
   * Operator-alert hook fired when a `provider_transient` failure exhausts its
   * retry budget (issue #1712). Absent → no alert. The real implementation
   * raises a critical operator alert — the 2026-07-30 incident starved silently
   * because an exhausted retryable failure produced no operator signal at all.
   */
  providerTransientAlert?: (req: ProviderTransientAlertRequest) => void | Promise<void>;
}

/** Resolve the owning task for a session without requiring a full TaskStore mock. */
function findOwningTask(taskStore: TaskStore, tmuxName: string): Task | undefined {
  const store = taskStore as TaskStore & {
    findTaskBySession?: (name: string) => Task | undefined;
    listTasks?: () => Task[];
  };
  if (typeof store.findTaskBySession === 'function') {
    return store.findTaskBySession(tmuxName);
  }
  if (typeof store.listTasks === 'function') {
    return store.listTasks().find((t) => t.sessions.some((s) => s.tmuxSession === tmuxName));
  }
  return undefined;
}

function unregisterTranscript(tmuxName: string, deps: LifecycleDeps): void {
  if (!deps.tokenTracker) return;
  const task = findOwningTask(deps.taskStore, tmuxName);
  if (!task) return;
  for (const session of task.sessions) {
    if (session.tmuxSession === tmuxName && session.transcriptPath) {
      deps.tokenTracker.unregister(session.transcriptPath);
    }
  }
}

function forgetSessionBookkeeping(tmuxName: string, deps: LifecycleDeps): void {
  deps.monitor.unregisterAgent(tmuxName);
  deps.hookWatcher?.stop(tmuxName);
  deps.watchdog?.unregisterAgent(tmuxName);
  deps.shadowRegistry?.unregisterAgent(tmuxName);
  deps.suppressionTracker?.reset(tmuxName);
  deps.terminalInputCoordinator?.cleanupSession(tmuxName);
}

/**
 * Best-effort snapshot of a session's terminal output into the durable
 * task-tail store. Never throws — completion must not fail because capture
 * or disk write failed (rfc-task-tail-retrieval R6).
 */
async function persistSessionTailBestEffort(
  taskId: string,
  tmuxName: string,
  deps: LifecycleDeps,
): Promise<void> {
  if (!deps.taskTailStore || !deps.adapter.captureDisplay) return;
  try {
    const text = await deps.adapter.captureDisplay(tmuxName);
    await deps.taskTailStore.save({ taskId, sessionId: tmuxName, text });
  } catch (err) {
    console.warn(
      `[lifecycle] task-tail capture failed for ${tmuxName} (task ${taskId}):`,
      err instanceof Error ? err.message : err,
    );
  }
}

export function isAllZeroTokenUsage(usage: TokenUsage): boolean {
  return usage.inputTokens === 0
    && usage.outputTokens === 0
    && usage.cacheReadTokens === 0
    && usage.cacheWriteTokens === 0
    && usage.costUsd === 0;
}

export function sameTokenUsage(a: TokenUsage | undefined, b: TokenUsage): boolean {
  return a !== undefined
    && a.costUsd === b.costUsd
    && a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.cacheReadTokens === b.cacheReadTokens
    && a.cacheWriteTokens === b.cacheWriteTokens
    && a.model === b.model
    && a.pricingQuality === b.pricingQuality;
}

export function shouldPersistTokenUsage(
  changed: boolean,
  storedUsage: TokenUsage | undefined,
  usage: TokenUsage,
): boolean {
  return changed || (!isAllZeroTokenUsage(usage) && !sameTokenUsage(storedUsage, usage));
}

/**
 * Flush the final incremental transcript scan into `TaskStore` before teardown
 * drops the task's transcripts (issue #4527).
 *
 * Checking `changed || (!isAllZeroTokenUsage(usage) && !sameTokenUsage(storedUsage, usage))`
 * covers two cases: a background `scanAll` may have parsed the new bytes while
 * awaiting another task (leaving `scanTask` returning `false` even though the
 * store is still stale), while a restarted task whose transcript file is now
 * unreadable returns all zeros with `changed === false` and must not overwrite
 * persisted spending.
 *
 * Best-effort: scan or persistence errors are logged and never block teardown.
 */
export async function flushTaskTokenUsageBestEffort(taskId: string, deps: LifecycleDeps): Promise<void> {
  const tracker = deps.tokenTracker;
  if (!tracker?.scanTask || !tracker.getUsage) return;
  if (typeof deps.taskStore.updateTokenUsage !== 'function') return;
  try {
    const changed = await tracker.scanTask(taskId);
    const usage = tracker.getUsage(taskId);
    if (!usage) return;
    const storedUsage = typeof deps.taskStore.getTask === 'function'
      ? deps.taskStore.getTask(taskId)?.tokenUsage
      : undefined;
    if (shouldPersistTokenUsage(changed, storedUsage, usage)) {
      deps.taskStore.updateTokenUsage(taskId, usage);
    }
  } catch (err) {
    console.warn(
      `[lifecycle] final token scan failed for task ${taskId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Remove every transcript belonging to a task in one synchronous step so the
 * periodic token scanner never observes child-only or parent-only totals.
 */
export function unregisterTaskTranscripts(task: Task, deps: LifecycleDeps): void {
  const tracker = deps.tokenTracker;
  if (!tracker) return;
  if (typeof tracker.unregisterTask === 'function') {
    tracker.unregisterTask(task.id);
    return;
  }
  for (const session of task.sessions) {
    if (session.transcriptPath) {
      tracker.unregister(session.transcriptPath);
    }
  }
}

/**
 * Clean up all resources associated with a single agent session.
 * Stops tmux, unregisters from monitor/watchdog/shadow, and stops hook watcher.
 * Safe to call on already-dead sessions (adapter.stop is a graceful no-op).
 * When a task id can be resolved, captures a durable terminal tail before stop.
 *
 * Transcript removal happens after `adapter.stop()` (or is deferred to the
 * caller via `skipTranscriptUnregister`) so a concurrent periodic token scan
 * cannot drop the parent transcript while child transcripts remain registered
 * during the stop itself (issue #4527). Callers ending an entire task should
 * use `stopAllLiveSessions` (or `unregisterTask`) rather than single-session
 * removal, which still leaves sibling/child transcripts registered until the
 * task itself is unregistered.
 */
export async function cleanupSessionResources(
  tmuxName: string,
  deps: LifecycleDeps,
  opts?: { skipTranscriptUnregister?: boolean },
): Promise<void> {
  const owningTask = findOwningTask(deps.taskStore, tmuxName);
  if (owningTask) {
    await persistSessionTailBestEffort(owningTask.id, tmuxName, deps);
  }
  await deps.adapter.stop(tmuxName);
  forgetSessionBookkeeping(tmuxName, deps);
  if (!opts?.skipTranscriptUnregister) {
    if (owningTask) {
      await flushTaskTokenUsageBestEffort(owningTask.id, deps);
    }
    unregisterTranscript(tmuxName, deps);
  }
}

/**
 * Stop every live session of a task and mark its session status accordingly.
 * Shared helper for completeTask / cancelTask / terminateTask so the three
 * terminal transitions stay in lockstep.
 */
async function stopAllLiveSessions(
  task: Task,
  deps: LifecycleDeps,
  finalSessionStatus: 'completed' | 'aborted',
): Promise<void> {
  for (const session of task.sessions) {
    if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
      // Keep every transcript registered until all sessions have stopped and
      // the final scan finishes, preventing child-only undercounts (issue #4527).
      await cleanupSessionResources(session.tmuxSession, deps, { skipTranscriptUnregister: true });
      deps.taskStore.updateSession(task.id, session.tmuxSession, { lastStatus: finalSessionStatus });
    }
  }
  await flushTaskTokenUsageBestEffort(task.id, deps);
  // The task is now terminal: drop every transcript for it atomically — parent
  // and subagent (sidechain) transcripts together (issue #1620, #4527).
  unregisterTaskTranscripts(task, deps);
}

function completeLiveSessionsInBackground(task: Task, deps: LifecycleDeps): void {
  for (const session of task.sessions) {
    if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
      const isProbeCleanupSession = task.launchAdmission?.status === 'probing'
        && task.launchAdmission.sessionId === session.tmuxSession;
      // An exact probe session carries cleanup ownership. Do not manufacture
      // dead evidence before the background physical stop resolves: a rejected
      // stop must leave both its durable marker and live-looking session for
      // reconciliation/startup to fence.
      if (!isProbeCleanupSession) {
        deps.taskStore.updateSession(task.id, session.tmuxSession, { lastStatus: 'completed' });
      }
      unregisterTranscript(session.tmuxSession, deps);
      forgetSessionBookkeeping(session.tmuxSession, deps);
      void (async () => {
        await persistSessionTailBestEffort(task.id, session.tmuxSession, deps);
        await deps.adapter.stop(session.tmuxSession);
        if (isProbeCleanupSession) {
          deps.taskStore.updateSession(task.id, session.tmuxSession, { lastStatus: 'completed' });
        }
      })().catch((err) => {
        console.warn(
          `[lifecycle] background cleanup failed for ${session.tmuxSession}:`,
          err instanceof Error ? err.message : err,
        );
      });
    }
  }
  // Terminal transition: drop remaining transcripts (incl. subagent sidechains)
  // so they stop being re-scanned every 5s (issue #1620, change d).
  deps.tokenTracker?.unregisterTask?.(task.id);
}

/**
 * Reclaim a reflect task's ephemeral worktree on terminal transition, so it is
 * removed immediately instead of lingering until the next startup or scheduled
 * lifecycle-timer sweep (issue #1860). No-op for non-reflect tasks.
 * Fire-and-forget: never blocks or fails the transition;
 * `sweepReflectWorktrees` remains the crash backstop.
 *
 * This is needed even though `cleanupTaskWorktrees` runs on the same task: that
 * path *preserves* a worktree it finds dirty (a reflect agent that edited /
 * committed for the gated-PR flow leaves it dirty), whereas a reflect worktree
 * is disposable once the task ends — its branch, if any, was already pushed.
 * `removeReflectWorktree` force-removes it (and self-guards on the identity
 * marker, so the overlap with `cleanupTaskWorktrees` is a harmless no-op when
 * that path already removed a clean worktree).
 */
function cleanupReflectWorktree(task: Task, deps: LifecycleDeps): void {
  const worktreePath = task.reflectMeta?.worktreePath;
  if (!worktreePath) return;
  const removal = deps.reflectWorktreesDir
    ? removeReflectWorktree(worktreePath, deps.reflectWorktreesDir)
    : removeReflectWorktree(worktreePath);
  void removal.catch(() => {});
}

function markCompletedMissingWorktreesCleanedUp(task: Task, deps: LifecycleDeps): void {
  for (const session of task.sessions) {
    if (isMissingWorktreeHealth(session.worktreeHealth)) {
      deps.taskStore.updateSessionWorktreeHealth(task.id, session.tmuxSession, 'cleaned_up');
    }
  }
}

function captureCompletionEvents(task: Task, deps: LifecycleDeps): AgentEvent[] {
  const getAgentEvents = deps.monitor.getAgentEvents;
  if (!getAgentEvents) return [];
  return task.sessions.flatMap((session) => getAgentEvents.call(deps.monitor, session.tmuxSession));
}

function scheduleNoEventCriteriaVerdict(task: Task, events: AgentEvent[], deps: LifecycleDeps): void {
  if (!task.criteria?.trim() || events.length > 0) return;
  void (async () => {
    const verdict = await evaluateCriteriaVerdict({
      criteria: task.criteria,
      events,
      llmClient: null,
    });
    if (!verdict) return;
    deps.taskStore.setCriteriaVerdict(task.id, verdict);
  })().catch((err) => {
    console.warn(
      `[completion] criteria verdict failed for ${task.id}:`,
      err instanceof Error ? err.message : err,
    );
  });
}

function notifyTaskOutcome(deps: LifecycleDeps, taskId: string, outcome: TelegramTaskOutcome): void {
  try {
    deps.onTaskOutcome?.(taskId, outcome);
  } catch (err) {
    console.warn('[lifecycle] onTaskOutcome threw:', err);
  }
}

/**
 * Complete a task: mark completed immediately, then stop active sessions in
 * the background so a slow terminal shutdown does not block the dashboard.
 */
export async function completeTask(
  taskId: string,
  deps: LifecycleDeps,
  opts: {
    cleanupWorktree?: boolean;
    /** Actor source for completionPath stamping (issue #1608). */
    actorSource?: string;
    /** Override inferred completion path. */
    completionPath?: CompletionPath;
    /** Who closed the task, when neither the actor nor the completion path says it. */
    terminalSource?: TerminalTransitionSource;
    /** Override default lessonGateExempt when undecided. */
    lessonGateExempt?: string;
    /** When true, do not stamp lessonGateExempt (decision already verified). */
    decisionSatisfied?: boolean;
    /**
     * Override the interaction-log `task_completed` reason (default
     * `'user_marked'`). Used by system-driven force-completes — e.g. the
     * finishedAwaitingAck TTL reclaim (issue #1884) stamps
     * `'finished_awaiting_ack_ttl'`, meta FAA auto-complete (issue #2070)
     * stamps `'finished_awaiting_ack_auto_complete'`, and the ack-path reaper
     * (issue #2170) stamps `'finished_awaiting_ack_ack_reap'`, and the
     * terminal-success verdict auto-complete (issue #2532) — an agent parked in
     * `needs_input` with an unambiguous success verdict — stamps
     * `'terminal_success_auto_complete'`, so the log distinguishes autonomous
     * slot reclaim from a manual ack.
     */
    interactionLogReason?:
      | 'user_marked'
      | 'finished_awaiting_ack_ttl'
      | 'finished_awaiting_ack_capacity_pressure'
      | 'finished_awaiting_ack_auto_complete'
      | 'finished_awaiting_ack_ack_reap'
      | 'terminal_success_auto_complete'
      | 'chain_idle_complete'
      | 'chain_signal_complete';
    /**
     * The task as it was before the caller raised a completion signal of its
     * own (issue #3678). The delivered-completion sweep raises
     * `completion_ready` before completing; that signal is not the task's stop
     * reason, so the chain-break check reads this snapshot instead.
     */
    handoffSnapshot?: Task;
    /** When true, throw {@link CompletionHeldError} if an active hold exists post-flush. */
    respectCompletionHold?: boolean;
    /** Optional live max-hold override; falls back to `deps.getLongRunningJobReclaimCapMs`. */
    maxHoldMs?: number;
  } = {},
): Promise<void> {
  const initialTask = deps.taskStore.getTask(taskId);
  if (!initialTask) throw new Error(`Task not found: ${taskId}`);
  // Flush final tokens before synchronous unregister inside completeLiveSessionsInBackground
  // (issue #4527). Re-read afterward: proceed when completion is still valid
  // (`inProgress`, or `terminated` acked to `completed`), otherwise throw
  // InvalidTransitionError so callers report already_terminal instead of
  // silently returning success.
  if (!isTerminalStatus(initialTask.status) && deps.tokenTracker?.scanTask && deps.tokenTracker.getUsage) {
    await flushTaskTokenUsageBestEffort(taskId, deps);
  }
  const task = deps.taskStore.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status !== initialTask.status && task.status !== 'inProgress' && task.status !== 'terminated') {
    throw new InvalidTransitionError(task.status, 'completed');
  }
  if (opts.respectCompletionHold === true) {
    const maxHoldMs = opts.maxHoldMs ?? deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
    if (isCompletionHoldActive(task, Date.now(), maxHoldMs)) {
      throw new CompletionHeldError(taskId);
    }
  }
  const completionEvents = captureCompletionEvents(task, deps);
  const chainBreak = task.status === 'inProgress' && endsChainWithoutHandoff(opts.handoffSnapshot ?? task);

  // Silent-failure integrity guard (issue #1712). A terminal turn that made
  // ZERO tool calls and whose final message is a provider/transport error
  // (`529 Overloaded`, `API Error`, 429/5xx, rate limit) is never a real
  // completion — it is a `provider_transient` failure. Recording it `completed`
  // is exactly what starved the pipeline on 2026-07-30 (task dae17e59). Only an
  // in-progress task can be reclassified: acking an already-terminated task to
  // `completed` is a deliberate operator action, not a silent failure.
  if (task.status === 'inProgress') {
    const plan = planTerminalClassification({
      events: completionEvents,
      provenanceKind: task.provenance?.kind,
      priorRetryAttempts: task.retryAttempt ?? 0,
    });
    if (plan.reclassifyToFailed) {
      await reclassifyProviderTransientFailure(task, plan, deps);
      return;
    }
  }

  // Stamp completion provenance on the live record before the status
  // transition so yield v2 can join decision buckets onto the path
  // (issue #1608). Uses getTaskForMutation so the stamp survives.
  // Optional-call: unit fixtures often mock TaskStore with only the methods
  // the scenario needs — missing getTaskForMutation must not crash complete.
  const getForMutation = (
    deps.taskStore as TaskStore & {
      getTaskForMutation?: (id: string) => Task | undefined;
    }
  ).getTaskForMutation;
  const mutable = typeof getForMutation === 'function' ? getForMutation.call(deps.taskStore, taskId) : undefined;
  if (mutable) {
    stampTaskCompletionProvenance(mutable, {
      actorSource: opts.actorSource,
      explicitPath: opts.completionPath,
      gateExempt: opts.lessonGateExempt,
      decisionSatisfied: opts.decisionSatisfied,
    });
  }

  if (mutable) stampWorktreeKeptOnComplete(mutable, opts.cleanupWorktree, deps);

  completeLiveSessionsInBackground(task, deps);
  deps.queue?.purgeTask(taskId);
  // The store derives the receipt's initiator (issue #2847) from the completion
  // path stamped just above, unless the caller or the actor settles it.
  const terminalSource = opts.terminalSource ?? terminalSourceFromActor(opts.actorSource);
  if (terminalSource) deps.taskStore.completeTask(taskId, { source: terminalSource });
  else deps.taskStore.completeTask(taskId);
  if (chainBreak) await recordChainEndedWithoutHandoff(task, deps, opts.actorSource);
  markCompletedMissingWorktreesCleanedUp(task, deps);
  scheduleNoEventCriteriaVerdict(task, completionEvents, deps);

  await deps.interactionLog?.append({
    type: 'task_completed',
    taskId,
    agentId: task.sessions[0]?.tmuxSession ?? '',
    reason: opts.interactionLogReason ?? 'user_marked',
    durationMs: Date.now() - task.createdAt.getTime(),
    timestamp: nowISO(),
  });

  // Release worktree leases for this task
  releaseTaskLeases(task, taskId, deps);
  // Release issue-ownership claims (RFC R8; safeReleaseAllFor never throws, R9b)
  deps.issueClaimRegistry?.safeReleaseAllFor(taskId, 'released');
  notifyTaskOutcome(deps, taskId, { kind: 'completed' });
  await reportScheduleTerminal(deps, taskId, 'completed');

  // Fire-and-forget worktree cleanup — does not block the caller. The explicit
  // completion choice wins over the live setting; the historical default is
  // enabled so clients that omit the new field retain the old behavior.
  const shouldCleanupWorktree = opts.cleanupWorktree
    ?? deps.getCleanupWorktreeOnComplete?.()
    ?? true;
  if (shouldCleanupWorktree) {
    cleanupTaskWorktrees(deps.taskStore, taskId, deps.interactionLog).catch(() => {});
  }
  cleanupReflectWorktree(task, deps);
}

/**
 * Mark a self-continuation task completed with no successor and no stop
 * reason (issue #3678): a digest bullet on the task, and an audit row, so the
 * broken chain is not mistaken for a crash.
 */
async function recordChainEndedWithoutHandoff(
  task: Task,
  deps: LifecycleDeps,
  actorSource: string | undefined,
): Promise<void> {
  const store = deps.taskStore as TaskStore & { markChainEndedWithoutHandoff?: (id: string) => void };
  store.markChainEndedWithoutHandoff?.(task.id);
  console.warn(`[chain-handoff] task ${task.id} completed with no successor and no stop reason`);
  await appendAuditRow(deps.auditLogPath, {
    type: 'task.chainEndedWithoutHandoff',
    timestamp: nowISO(),
    actor: actorSource ?? 'unknown',
    taskId: task.id,
    reason: CHAIN_ENDED_WITHOUT_HANDOFF_BULLET,
  });
}

/**
 * Record an operator's "keep worktree" choice on a playbook-chain member, so
 * the reclaim that runs when the chain ends leaves that worktree alone (issue
 * #3972). The dashboard also sends `cleanupWorktree: false` when its dialog
 * showed the worktree as blocked, which for a chain member that is still the
 * live tip means "the chain holds it", not a choice. The hold is checked on the
 * state the dialog inspected, before the task turns completed, and a `false`
 * sent while the chain held the worktree is not stored. Runs before the
 * transition, which marks the record for persistence.
 */
function stampWorktreeKeptOnComplete(
  mutable: Task,
  cleanupWorktree: boolean | undefined,
  deps: LifecycleDeps,
): void {
  const kept = mutable.chain !== undefined
    && cleanupWorktree === false
    && !isTaskWorktreeReservedForChain(deps.taskStore, mutable.id);
  if (kept) mutable.worktreeKeptOnComplete = true;
  else delete mutable.worktreeKeptOnComplete;
}

/** Cap the audited provider-error detail so a huge final message can't bloat audit.jsonl. */
const MAX_PROVIDER_ERROR_DETAIL = 500;

function truncateProviderErrorDetail(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const trimmed = message.trim();
  return trimmed.length > MAX_PROVIDER_ERROR_DETAIL
    ? `${trimmed.slice(0, MAX_PROVIDER_ERROR_DETAIL)}…`
    : trimmed;
}

/**
 * Reclassify a would-be completion as a `provider_transient` failure (issue
 * #1712): terminate instead of complete, write the audit trail, and either
 * schedule a bounded auto-retry (schedule provenance, budget remaining) or emit
 * one operator alert (budget spent). Retry/alert are optional injected hooks —
 * when unwired, the reclassification + audit still fire, and the schedule's next
 * cron stays the backstop.
 */
async function reclassifyProviderTransientFailure(
  task: Task,
  plan: TerminalClassificationPlan,
  deps: LifecycleDeps,
): Promise<void> {
  const detail = truncateProviderErrorDetail(plan.matchedMessage);
  // Reuse the terminate path so session teardown, lease/claim release, outcome
  // notification, and worktree cleanup all match a normal failed termination.
  await terminateTask(task.id, deps, { reason: 'provider_transient', detail });

  const originalTaskId = task.retryOf ?? task.id;
  const priorRetryAttempts = task.retryAttempt ?? 0;

  await appendAuditRow(deps.auditLogPath, {
    type: 'task.reclassifiedFailed',
    timestamp: nowISO(),
    actor: 'system:silent-failure-classifier',
    taskId: task.id,
    reason: 'provider_transient',
    failureClass: 'provider_transient',
    toolCallCount: plan.toolCallCount,
    provenanceKind: task.provenance?.kind ?? 'unknown',
    priorRetryAttempts,
    originalTaskId,
    ...(detail ? { matchedMessage: detail } : {}),
  });

  if (plan.retry.schedule) {
    await appendAuditRow(deps.auditLogPath, {
      type: 'task.retrySpawned',
      timestamp: nowISO(),
      actor: 'system:silent-failure-classifier',
      taskId: task.id,
      originalTaskId,
      attempt: plan.retry.attempt,
      delayMs: plan.retry.delayMs,
      reason: 'provider_transient',
    });
    try {
      await deps.providerTransientRetry?.({
        originalTaskId,
        failedTaskId: task.id,
        attempt: plan.retry.attempt,
        delayMs: plan.retry.delayMs,
        ...(detail ? { reason: detail } : {}),
      });
    } catch (err) {
      console.warn(
        `[silent-failure] provider-transient retry hook threw for ${task.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  } else if (plan.exhausted) {
    // Durable exhaustion record (issue #1712). The operator alert below is an
    // ephemeral broadcast — lost if no dashboard is connected — so also write a
    // queryable audit row: an exhausted retryable failure must never be silent.
    await appendAuditRow(deps.auditLogPath, {
      type: 'task.retryExhausted',
      timestamp: nowISO(),
      actor: 'system:silent-failure-classifier',
      taskId: task.id,
      originalTaskId,
      attempts: priorRetryAttempts,
      reason: 'provider_transient',
    });
    try {
      await deps.providerTransientAlert?.({
        failedTaskId: task.id,
        originalTaskId,
        attempts: priorRetryAttempts,
        ...(detail ? { reason: detail } : {}),
      });
    } catch (err) {
      console.warn(
        `[silent-failure] provider-transient alert hook threw for ${task.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/**
 * Tell the schedule service a task reached a terminal outcome, so a
 * schedule-launched run closes its ledger row and its failure streak stays
 * right. Every terminal wrapper here (complete, cancel, terminate) reports
 * through this one hook, so autonomous sweeps that call them directly no
 * longer leave the ledger `running` (issue #4356). Schedule I/O never blocks
 * or fails the lifecycle transition.
 */
async function reportScheduleTerminal(
  deps: LifecycleDeps,
  taskId: string,
  status: 'completed' | 'cancelled',
  terminationReason?: TerminationReason,
): Promise<void> {
  try {
    await deps.recordScheduleTaskTerminal?.(taskId, status, terminationReason);
  } catch (err) {
    console.warn(
      `[lifecycle] recordScheduleTaskTerminal failed for ${taskId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Terminate a task: session(s) died without user ack. Mirrors completeTask
 * but transitions to 'terminated' so the user must acknowledge (→ completed)
 * or reopen (→ open) before the task is sweepable by "Clear completed".
 *
 * Invoked from reconciliation when all sessions are dead on an in-progress
 * task. See rfc-task-loss-prevention.md D1.
 *
 * `cause` records why the task died (issue #1664); it defaults to `unknown`
 * (a likely crash) when the caller has no better classification.
 */
export async function terminateTask(
  taskId: string,
  deps: LifecycleDeps,
  cause?: TerminationCause,
  opts?: { respectCompletionHold?: boolean; maxHoldMs?: number },
): Promise<void> {
  const task = deps.taskStore.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const maxHoldMs = opts?.maxHoldMs ?? deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
  if (opts?.respectCompletionHold === true && isCompletionHoldActive(task, Date.now(), maxHoldMs)) {
    throw new CompletionHeldError(taskId);
  }

  await stopAllLiveSessions(task, deps, 'completed');
  if (opts?.respectCompletionHold === true) {
    const afterStop = deps.taskStore.getTask(taskId);
    if (afterStop && isCompletionHoldActive(afterStop, Date.now(), maxHoldMs)) {
      throw new CompletionHeldError(taskId);
    }
  }
  deps.queue?.purgeTask(taskId);
  deps.taskStore.terminateTask(taskId, cause);

  await deps.interactionLog?.append({
    type: 'task_terminated',
    taskId,
    agentId: task.sessions[0]?.tmuxSession ?? '',
    reason: 'sessions_died',
    durationMs: Date.now() - task.createdAt.getTime(),
    timestamp: nowISO(),
  });

  // Release worktree leases for this task
  releaseTaskLeases(task, taskId, deps);
  // Release issue-ownership claims — dead sessions = confirmed-dead reclaim (RFC R9/R12)
  deps.issueClaimRegistry?.safeReleaseAllFor(taskId, 'dead_reclaim');
  notifyTaskOutcome(deps, taskId, { kind: 'failed' });

  // Live terminate (timeout reaper, session death) must count toward schedule
  // consecutiveFailures so thrashing loops fail-closed-pause (issue #2353).
  // Count as cancelled (non-success); never block terminate on schedule I/O.
  // Source the RESOLVED terminationReason from the task record rather than
  // `cause?.reason`: `terminateTask` stamps `cause?.reason ?? 'unknown'`
  // (tasks.ts), so a bare terminate (no explicit cause) is a genuine `unknown`
  // crash that must still fail-close (issue #2521). Reading the stamped value
  // keeps this live path classifying identically to the liveness reconcile sweep
  // (lifecycle-timers.ts), which also reads `getTask(id)?.terminationReason`.
  await reportScheduleTerminal(deps, taskId, 'cancelled', deps.taskStore.getTask(taskId)?.terminationReason);

  // Fire-and-forget worktree cleanup — does not block the caller
  cleanupTaskWorktrees(deps.taskStore, taskId, deps.interactionLog).catch(() => {});
  cleanupReflectWorktree(task, deps);
}

/**
 * Cancel a task: stop all active sessions, mark aborted,
 * log the event, and fire-and-forget worktree cleanup.
 */
export async function cancelTask(
  taskId: string,
  deps: LifecycleDeps,
): Promise<void> {
  const task = deps.taskStore.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);

  await stopAllLiveSessions(task, deps, 'aborted');
  deps.queue?.purgeTask(taskId);

  // Release worktree leases for this task
  releaseTaskLeases(task, taskId, deps);
  // Release issue-ownership claims (RFC R8; safeReleaseAllFor never throws, R9b)
  deps.issueClaimRegistry?.safeReleaseAllFor(taskId, 'released');

  // Operator-driven cancel (API / UI / CLI / websocket route into this wrapper).
  // Structured receipt records the `user` initiator (issue #2847).
  deps.taskStore.cancelTask(taskId, { source: 'user', reason: 'manual' });
  notifyTaskOutcome(deps, taskId, { kind: 'cancelled' });
  // A deliberate cancel carries no termination reason, so it never counts as
  // an execution failure in the schedule's streak.
  await reportScheduleTerminal(deps, taskId, 'cancelled');

  await deps.interactionLog?.append({
    type: 'task_cancelled',
    taskId,
    agentId: task.sessions[0]?.tmuxSession ?? '',
    reason: 'user_cancelled',
    durationMs: Date.now() - task.createdAt.getTime(),
    timestamp: nowISO(),
  });

  // Fire-and-forget worktree cleanup — does not block the caller
  cleanupTaskWorktrees(deps.taskStore, taskId, deps.interactionLog).catch(() => {});
  cleanupReflectWorktree(task, deps);
}

// ---------------------------------------------------------------------------
// Pending task promotion — launch queued tasks when slots open
// ---------------------------------------------------------------------------

export interface PromotionDeps {
  taskStore: TaskStore;
  adapterRegistry: AdapterRegistry;
  lifecycleDeps: AgentLifecycleDeps;
  broadcastToAll: (msg: ServerMessage) => void;
  serverCwd: string;
  /** Live getter for max concurrent tasks. Falls back to static default if not provided. */
  getMaxActiveTasks?: () => number;
  /** True when promoted launches should be audited as running without permission prompts. */
  bypassAllPermissions?: boolean;
  /**
   * A pending task that takes the first free slot of this pass, ahead of FIFO
   * order and the last-slot posture preference (issue #4235). The Claude
   * account switch passes the task it just stopped: that task freed the slot,
   * and its resume request lives only in memory, so letting an older pending
   * task take the slot would leave it queued with a request a restart loses.
   * Used for the first pick only; skipped when the task is not pending, is
   * reserved by another launcher, or was parked by dependency admission.
   */
  firstTaskId?: string;
}

/** Run a promotion pass; `firstTaskId` as in {@link PromotionDeps.firstTaskId}. */
export type TryPromotePending = (opts?: { firstTaskId?: string }) => Promise<void>;

/**
 * Whether a pending task can be expected to release its slot without a human
 * (issue #1526 Phase C / C3, promotion posture guard). Two shapes qualify:
 *
 * - `autoCloseOnSignal: true` — the task auto-completes after its
 *   completion-ready signal's grace period, no manual ack needed;
 * - schedule-fired launches (`metadata.launchSource === 'schedule'`) — they
 *   run under schedule supervision (coalescing, blocking-task staleness gate,
 *   dead-man alerting), so a wedged one is detected and recovered without a
 *   human ack.
 * - idle-refinery launches (`metadata.launchSource === 'idle-refinery'`, issue
 *   #2144) — the autonomous idle-slot refinery only files leaf issues and exits;
 *   it must never park in `finishedAwaitingAck` and re-wedge the last slot it
 *   was spawned into.
 *
 * Everything else (ask-first / no-autoclose tasks) parks in
 * `finishedAwaitingAck` until a human clicks — exactly the class that
 * re-wedged the cap in the 2026-07-24 incident (FM11).
 */
function isSelfReleasingPending(task: Pick<Task, 'autoCloseOnSignal' | 'metadata'>): boolean {
  return task.autoCloseOnSignal === true
    || task.metadata?.launchSource === 'schedule'
    || task.metadata?.launchSource === 'idle-refinery';
}

/**
 * Pick the next pending task to promote (issue #1526 Phase C / C3, FM11
 * anti-re-wedge). With more than one free slot this is plain FIFO — identical
 * to the old `getNextPending()` behavior. When promoting would fill the LAST
 * free slot, self-releasing pendings (see {@link isSelfReleasingPending}) are
 * PREFERRED: the FIFO order is stable-sorted with self-releasing tasks first,
 * never skipping anyone. In the incident, freed slots were instantly refilled
 * by FIFO promotion of ask-first pendings that then parked awaiting ack,
 * re-wedging the cap; this preference keeps the last slot cycling.
 *
 * Pure ordering preference — NO starvation: if only ask-first tasks are
 * pending, the oldest one still promotes into the last slot exactly as
 * before.
 */
export function pickNextPendingForPromotion(
  taskStore: TaskStore,
  freeSlots: number,
  excludedTaskIds: ReadonlySet<string> = new Set(),
  firstTaskId?: string,
): Task | undefined {
  if (firstTaskId !== undefined && !excludedTaskIds.has(firstTaskId)) {
    const first = taskStore.getTask(firstTaskId);
    if (first?.status === 'pending' && !taskStore.hasFreshLaunchReservation(firstTaskId)) return first;
  }
  if (freeSlots > 1) {
    const next = taskStore.getNextPending();
    if (next && excludedTaskIds.has(next.id)) {
      // The store owns FIFO ordering; callers only use this loop to skip a
      // task parked by dependency admission during this promotion pass.
      const candidates = taskStore
        .listTasks({ status: 'pending' })
        .filter((task) => !excludedTaskIds.has(task.id) && !taskStore.hasFreshLaunchReservation(task.id))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return candidates[0];
    }
    return next;
  }
  // Last free slot: FIFO within each posture class, self-releasing first.
  const eligible = taskStore
    .listTasks({ status: 'pending' })
    .filter((task) => !excludedTaskIds.has(task.id))
    .filter((task) => !taskStore.hasFreshLaunchReservation(task.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (eligible.length === 0) return undefined;
  return eligible.find(isSelfReleasingPending) ?? eligible[0];
}

async function evaluatePendingDependencyAdmission(
  task: Task,
  deps: AgentLifecycleDeps,
  findingsCache?: Map<string, Promise<Array<{ dependency: string; category: string; summary?: string }>>>,
): Promise<LaunchDependencyAdmissionDecision | undefined> {
  const admission = deps.launchDependencyAdmission;
  const validatedIntent = validatePersistedLaunchIntent(task);
  const dependencies = validatedIntent.ok ? validatedIntent.intent.dependencies : undefined;
  if (!admission || !dependencies || dependencies.length === 0) return undefined;

  const cacheKey = [...new Set(dependencies)].sort().join('\u0000');
  let findingsPromise = findingsCache?.get(cacheKey);
  if (!findingsPromise) {
    findingsPromise = (deps.dependencyPreflightRunner ?? runLaunchDependencyPreflights)(dependencies).catch((err) => {
      // Health collection is explicitly fail-open. The state remains visible
      // as unknown rather than turning an instrumentation timeout into a fleet
      // stop. Cache the fallback too so a liveness pass cannot storm the
      // provider with identical retries for every parked task.
      console.warn(
        `[promotion] dependency preflight could not complete for ${cacheKey}:`,
        err instanceof Error ? err.message : err,
      );
      return dependencies.map((dependency) => ({
        dependency,
        category: 'unknown',
        summary: 'Dependency health collection did not complete',
      }));
    });
    findingsCache?.set(cacheKey, findingsPromise);
  }
  const findings = await findingsPromise;
  admission.observe(dependencies, findings);
  return admission.evaluate(dependencies);
}

function reparkPendingAfterFailedProbe(
  taskStore: TaskStore,
  taskId: string,
  decision: Extract<LaunchDependencyAdmissionDecision, { admit: true }>,
): boolean {
  if (!decision.probe) return false;
  const current = taskStore.getTask(taskId);
  if (!current) return false;
  if (isTerminalStatus(current.status)) {
    taskStore.setLaunchAdmission(taskId, undefined);
    return false;
  }
  taskStore.setLaunchAdmission(taskId, taskAdmissionForFailedProbe(decision, nowISO()));
  if (current.status === 'inProgress') taskStore.reopenTask(taskId);
  if (taskStore.getTask(taskId)?.status === 'open') taskStore.pendTask(taskId);
  return true;
}

/**
 * Promote pending tasks to inProgress up to the concurrency limit.
 * Called after task completion, cancellation, and on startup after reconciliation.
 * Returns the number of tasks promoted.
 */
export async function promotePendingTasks(deps: PromotionDeps): Promise<number> {
  const { taskStore, adapterRegistry, lifecycleDeps, broadcastToAll, serverCwd } = deps;
  const maxActive = deps.getMaxActiveTasks?.() ?? MAX_ACTIVE_TASKS;
  let promoted = 0;
  const seen = new Set<string>();
  const blockedByDependency = new Set<string>();
  const dependencyFindingsCache = new Map<string, Promise<Array<{ dependency: string; category: string; summary?: string }>>>();
  let firstTaskId = deps.firstTaskId;

  for (;;) {
    const activeCount = taskStore.getActiveCount();
    if (!(activeCount < maxActive)) break;
    // Posture guard (issue #1526 Phase C / C3): the pick prefers
    // self-releasing tasks when this promotion would fill the last free slot.
    // A caller-named first task (issue #4235) goes ahead of both, once.
    const pending = pickNextPendingForPromotion(taskStore, maxActive - activeCount, blockedByDependency, firstTaskId);
    firstTaskId = undefined;
    if (!pending) break;

    // Reserve before the asynchronous health collection. Without this CAS,
    // two promoters can both probe the same pending task and a slower loser
    // can overwrite the winner's live state with a parked marker.
    const launchReservationToken = taskStore.beginLaunchWithToken(pending.id);
    if (!launchReservationToken) continue;

    const dependencyAdmission = await evaluatePendingDependencyAdmission(pending, lifecycleDeps, dependencyFindingsCache);
    // A preflight is asynchronous. The task may have been cancelled or
    // otherwise transitioned while it was running; never write a parked
    // marker back onto that newer state, and release any probe claim we took.
    const currentPending = taskStore.getTask(pending.id);
    if (
      !currentPending
      || currentPending.status !== 'pending'
      || !taskStore.ownsLaunchReservation(pending.id, launchReservationToken)
    ) {
      if (dependencyAdmission?.admit) {
        lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
      }
      taskStore.endLaunch(pending.id, launchReservationToken);
      continue;
    }
    const admissionBeforeDecision = currentPending.launchAdmission;
    if (dependencyAdmission && !dependencyAdmission.admit) {
      blockedByDependency.add(pending.id);
      const deniedAdmission = taskAdmissionForDeniedDecision(dependencyAdmission, nowISO());
      taskStore.setLaunchAdmission(pending.id, deniedAdmission);
      // Preserve the latest confirmed degradation across a restart before
      // releasing this reservation. Otherwise a clean boot could forget the
      // denial and treat the pending task as ordinary work.
      try {
        await lifecycleDeps.flushTasks();
      } catch (err) {
        // Do not leave an unproven marker in memory: launch dedup can expose
        // pending admission metadata immediately after this function returns.
        const current = taskStore.getTask(pending.id);
        if (
          current
          && !isTerminalStatus(current.status)
          && current.launchAdmission?.status === 'parked'
          && current.launchAdmission.reason === deniedAdmission.reason
          && current.launchAdmission.parkedAt === deniedAdmission.parkedAt
          && !taskStore.hasForeignFreshLaunchReservation(pending.id, launchReservationToken)
        ) {
          taskStore.setLaunchAdmission(pending.id, admissionBeforeDecision);
        }
        throw err;
      } finally {
        taskStore.endLaunch(pending.id, launchReservationToken);
      }
      continue;
    }
    const priorAdmission = taskStore.getTask(pending.id)?.launchAdmission;
    if (dependencyAdmission && priorAdmission) {
      taskStore.setLaunchAdmission(pending.id, undefined);
      // A parked task's original launch-health warning described the blocked
      // admission, not the now-successful worker launch. Do not keep counting
      // that stale finding as a degraded launch in diagnostics.
      if (priorAdmission.status === 'parked') {
        taskStore.setLaunchHealthSummary(pending.id, undefined);
        taskStore.setLaunchNote(pending.id, undefined);
      }
    }

    // Safety: prevent infinite loop if a task stays pending after launch.
    // Record this only after winning the reservation; a CAS loser is expected
    // during concurrent promotion and must not trip the same-task guard.
    if (seen.has(pending.id)) {
      console.error(`[promotion] Task ${pending.id} still pending after launch — breaking to prevent infinite loop`);
      taskStore.cancelTask(pending.id);
      taskStore.endLaunch(pending.id, launchReservationToken);
      break;
    }
    seen.add(pending.id);

    const starting = taskStore.beginStartingLaunch(pending.id);
    lifecycleDeps.requestSnapshotBroadcast?.();

    let adapterLaunchSettled = false;
    let adapterLaunchStarted = false;
    let launchAdapter: AgentAdapter | undefined;
    let admissionMarkerWrittenByOwner: Task['launchAdmission'];
    let expectedProbeSessionId: string | undefined;
    const launchReapGuard: LaunchReapGuard = { reaped: false };
    const launchAbort = new AbortController();
    const priorSessionIds = new Set(pending.sessions.map((session) => session.tmuxSession));
    try {
      const intent = validatePersistedLaunchIntent(pending);
      if (!intent.ok) {
        taskStore.setRelaunchDisposition(pending.id, {
          outcome: 'not_relaunched',
          source: 'pending-promotion',
          reason: intent.reason,
          at: nowISO(),
          detail: intent.detail,
        });
        throw new Error(`Pending task ${pending.id} has no replayable launch intent: ${intent.detail}`);
      }
      const adapter = adapterRegistry.get(pending.agentType);
      launchAdapter = adapter;
      // Task.prompt is the durable effective prompt after worktree and
      // delivery-policy guardrails. launchIntent.prompt deliberately retains
      // the raw user text for identity/replay metadata, but must never replace
      // those safety instructions at the adapter boundary.
      const effectivePrompt = pending.prompt;
      const originalCwd = intent.intent.cwd ?? pending.cwd;
      const notedPrompt = pending.launchAdmission?.status === 'parked'
        ? effectivePrompt
        : pending.launchNote ? `${pending.launchNote}\n\n${effectivePrompt}` : effectivePrompt;
      // The operator's reopen note (issue #4227) goes first, parked or not:
      // a relaunch from the original prompt would otherwise follow
      // instructions the operator has since corrected (e.g. a merge grant).
      const launchPrompt = withReopenNote(pending.reopenNote, notedPrompt);
      const pins = launchIntentPins(intent.intent);
      expectedProbeSessionId = dependencyAdmission?.admit && dependencyAdmission.probe
        ? allocateLaunchSessionId()
        : undefined;
      // Promotion is an admission-parked task's FIRST spawn, so it must
      // resolve-or-replay the loadout (RFC Layer 2 / slice 2b): replay a
      // recorded loadout verbatim, else resolve fresh and record — otherwise a
      // task parked under load would silently never get its loadout applied.
      const loadoutFields = await prepareSpawnLoadout(
        {
          loadoutStore: deps.lifecycleDeps.loadoutStore,
          taskStore,
          mutation: deps.lifecycleDeps.pluginMutationService,
          dirLoadedPluginNames: adapter.dirLoadedPluginNamesForLaunch?.bind(adapter),
        },
        pending,
      );
      // Stamp the config epoch this promoted session starts under (RFC
      // "Surfacing reload drift"). No-op off claude / when unwired / on replay.
      await stampSessionConfigEpoch(
        { configEpochStore: deps.lifecycleDeps.configEpochStore, taskStore },
        pending,
      );
      // A permission choice made for this task when it was launched (Lucy, issue #3676) outlives the wait in the queue.
      const permissionOption = launchPermissionOverrideOption(pending);
      const bypassAtPromotion = permissionOption.bypassPermissions ?? deps.bypassAllPermissions === true;
      const adapterOpts = {
        ...pins,
        ...loadoutFields,
        ...permissionOption,
        signal: launchAbort.signal,
        onSessionCreated: (sessionId: string) => {
          starting.sessionId = sessionId;
          const lateCleanup = noteLaunchSession(
            launchReapGuard,
            adapter,
            pending.agentType,
            pending.id,
            sessionId,
          );
          if (!lateCleanup) return;
          // `noteLaunchSession` already started the shared physical stop; the
          // owner re-derives the same promise from the guard, so late creation
          // and late resolution still share one stop attempt.
          reapAbandonedLaunchSession(launchReapGuard, adapter, pending.agentType, pending.id, sessionId, {
            link: () => {
              taskStore.recordAbandonedLaunchSession(pending.id, {
                tmuxSession: sessionId,
                agentType: pending.agentType,
                cwd: pending.cwd,
                createdAt: new Date(),
              });
              taskStore.updateSession(pending.id, sessionId, { lastStatus: undefined });
            },
            // The adapter may attach immediately after reporting creation.
            onLinkError: () => undefined,
            markAborted: () => {
              // Task deletion after proven cleanup needs no bookkeeping.
              taskStore.updateSession(pending.id, sessionId, { lastStatus: 'aborted' });
            },
            onReaped: async () => {
              await lifecycleDeps.flushTasks().catch(() => undefined);
            },
            onReapFailed: async () => {
              const current = taskStore.getTask(pending.id);
              if (
                admissionMarkerWrittenByOwner?.status === 'probing'
                && isSameTaskLaunchAdmission(current?.launchAdmission, admissionMarkerWrittenByOwner)
              ) {
                lifecycleDeps.launchDependencyAdmission?.retainProbeCleanup(
                  admissionMarkerWrittenByOwner.dependencies,
                  pending.id,
                );
              }
              await lifecycleDeps.flushTasks().catch(() => undefined);
            },
          });
        },
        ...(intent.intent.ralphVerdictEnv
          ? {
              extraEnv: {
                RALPH_VERDICT_FILE: defaultVerdictPath(originalCwd, pending.id),
                RALPH_ITERATION: '0',
              },
            }
          : {}),
        ...(expectedProbeSessionId ? { tmuxName: expectedProbeSessionId } : {}),
      };
      if (dependencyAdmission?.admit && dependencyAdmission.probe) {
        const probeAdmission = taskAdmissionForProbe(
          dependencyAdmission,
          nowISO(),
          expectedProbeSessionId,
        );
        admissionMarkerWrittenByOwner = probeAdmission;
        taskStore.setLaunchAdmission(
          pending.id,
          probeAdmission,
        );
        // Persist the half-open ownership marker before the adapter can create
        // a worker. A failed barrier follows the normal failed-probe path and
        // therefore never consumes an active slot.
        await lifecycleDeps.flushTasks();
        const currentAfterBarrier = taskStore.getTask(pending.id);
        if (!currentAfterBarrier || currentAfterBarrier.status !== 'pending') {
          lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
          if (isSameTaskLaunchAdmission(
            currentAfterBarrier?.launchAdmission,
            admissionMarkerWrittenByOwner,
          )) {
            taskStore.setLaunchAdmission(pending.id, undefined);
            taskStore.setLaunchHealthSummary(pending.id, undefined);
          }
          continue;
        }
        if (
          !taskStore.ownsLaunchReservation(pending.id, launchReservationToken)
          || currentAfterBarrier.launchAdmission?.status !== 'probing'
          || currentAfterBarrier.launchAdmission.sessionId !== expectedProbeSessionId
        ) {
          // A persistence wait may outlive the reservation TTL. A newer
          // promoter can then own this task and replace our marker. Never let
          // the stale owner launch or clear the newer owner's reservation.
          lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
          blockedByDependency.add(pending.id);
          continue;
        }
        if (!lifecycleDeps.launchDependencyAdmission?.isProbeActive(dependencyAdmission.probe)) {
          lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
          const refreshed = lifecycleDeps.launchDependencyAdmission?.evaluate(intent.intent.dependencies);
          const refreshedAdmission = refreshed && !refreshed.admit
            ? taskAdmissionForDeniedDecision(refreshed, nowISO())
            : refreshed?.admit
              ? taskAdmissionForProbeCapacityWait(refreshed, nowISO())
              : undefined;
          if (refreshed?.admit) {
            lifecycleDeps.launchDependencyAdmission?.releaseProbe(refreshed.probe);
          }
          admissionMarkerWrittenByOwner = refreshedAdmission;
          taskStore.setLaunchAdmission(pending.id, refreshedAdmission);
          await lifecycleDeps.flushTasks();
          blockedByDependency.add(pending.id);
          continue;
        }
      }
      // Resume the prior provider conversation when the operator reopened this
      // task (task-lifecycle-commands.reopenTask set the flag). Consumed once:
      // a later fresh pend of the same task will not inherit it, and a launch
      // that then fails forfeits resume (the retry launches fresh) — the
      // documented safe default. The context is built from the task's newest
      // recoverable session; adapters that do not support resume ignore it and
      // launch fresh with a warning.
      let resumeContext: ResumeContext | undefined;
      if (taskStore.takeResumeOnNextLaunch(pending.id)) {
        // Consumed with the resume request, whatever this launch turns out to be.
        const deliverReopenNote = taskStore.takeReopenNoteOnNextResume(pending.id);
        const resolved = await buildTaskResumeContext(pending);
        resumeContext = resolved.resumeContext;
        // A resumed conversation gets no prompt, so the note of the reopen that
        // asked for this resume rides on the first message typed into it. A
        // later resume (account switch, a reopen without a note) does not
        // repeat it: the conversation already holds it. `launchPrompt` keeps
        // the note too, for an adapter that falls back to a fresh launch.
        if (resumeContext && pending.reopenNote && deliverReopenNote) {
          resumeContext = {
            ...resumeContext,
            continuationMessage: withReopenNote(
              pending.reopenNote,
              resumeContext.continuationMessage ?? DEFAULT_RESUME_CONTINUATION_MESSAGE,
            ),
          };
        }
        // The operator asked for a resume and is not getting one. Say why, or
        // the reopened task looks identical to a blank restart.
        if (!resumeContext && resolved.fallbackReason) {
          console.warn(
            `[promotion] Task ${pending.id} was reopened for resume but will launch fresh: ${resolved.fallbackReason}`,
          );
        }
      }
      adapterLaunchStarted = true;
      const launchPromise = adapter.launch(pending.id, launchPrompt, originalCwd, resumeContext, adapterOpts);
      const configuredTimeout = lifecycleDeps.getLaunchTimeoutMs?.();
      const launchTimeoutMs = typeof configuredTimeout === 'number' && Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : DEFAULT_LAUNCH_TIMEOUT_MS;
      await raceLaunchAgainstTimeout(launchPromise, launchTimeoutMs, {
        taskId: pending.id,
        agentType: pending.agentType,
        adapter,
        reapGuard: launchReapGuard,
        reapKnownSessionOnTimeout: true,
        abort: launchAbort,
      });
      adapterLaunchSettled = true;
      if (dependencyAdmission?.admit) {
        if (dependencyAdmission.probe) {
          await lifecycleDeps.flushTasks().catch((flushErr) => {
            console.error(
              `[promotion] Post-attach probe persistence failed for task ${pending.id}:`,
              flushErr instanceof Error ? flushErr.message : flushErr,
            );
          });
        }
        if (taskOwnsLiveProbeSession(
          taskStore.getTask(pending.id),
          admissionMarkerWrittenByOwner,
        )) {
          lifecycleDeps.launchDependencyAdmission?.completeProbe(dependencyAdmission.probe, true);
          taskStore.setLaunchAdmission(pending.id, undefined);
        }
      }
      if (bypassAtPromotion) {
        const launchPermissionPosture = {
          bypassAllPermissions: true as const,
          mode: 'bypass-all' as const,
          capturedAt: nowISO(),
        };
        taskStore.setLaunchPermissionPosture(pending.id, launchPermissionPosture);
        await lifecycleDeps.interactionLog?.append({
          type: 'task_launch_permission_posture',
          taskId: pending.id,
          agentType: pending.agentType,
          bypassAllPermissions: true,
          mode: 'bypass-all',
          timestamp: launchPermissionPosture.capturedAt,
        });
      } else {
        taskStore.setLaunchPermissionPosture(pending.id, undefined);
      }
      const launched = taskStore.getTask(pending.id);
      if (!launched) throw new Error(`Task disappeared after launch: ${pending.id}`);
      try {
        await registerNewAgent(launched, lifecycleDeps);
      } catch (registrationErr) {
        console.error(
          `[promotion] Post-launch registration failed for live task ${pending.id}:`,
          registrationErr instanceof Error ? registrationErr.message : registrationErr,
        );
      }
      // Ownership/catch-up notification happens after the adapter attached a
      // live session. It must still run when ancillary registration/audit
      // failed: hook replay may already have delivered an ownerless Stop that
      // this callback is responsible for catching up.
      await notifyPendingTaskPromoted(lifecycleDeps, taskStore.getTask(pending.id) ?? launched);
      promoted++;
    } catch (err) {
      if (dependencyAdmission?.admit && dependencyAdmission.probe && !adapterLaunchStarted) {
        lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
        const current = taskStore.getTask(pending.id);
        const ownsFailedProbeMarker = Boolean(
          current
          && !taskStore.hasForeignFreshLaunchReservation(pending.id, launchReservationToken)
          && isSameTaskLaunchAdmission(current.launchAdmission, admissionMarkerWrittenByOwner)
        );
        if (ownsFailedProbeMarker) {
          if (current && !isTerminalStatus(current.status)) {
            taskStore.setLaunchAdmission(pending.id, priorAdmission);
          } else {
            // The adapter never started, so a terminal transition that won
            // during the failed persistence barrier has no worker to reap.
            taskStore.setLaunchAdmission(pending.id, undefined);
            taskStore.setLaunchHealthSummary(pending.id, undefined);
          }
        }
        throw err;
      }
      // The adapter may create and report a terminal session before attaching
      // it to TaskStore. Clean that physical session up for every unsettled
      // launch failure, not only dependency probes; otherwise an ordinary
      // healthy launch rejection can leave an unowned process behind.
      let failedSessionReapError: unknown;
      let failedLaunchSessionId: string | undefined;
      const ownedLaunchAtFailure = taskStore.ownsLaunchReservation(
        pending.id,
        launchReservationToken,
      );
      if (!adapterLaunchSettled) {
        const failedSessionId = launchReapGuard.sessionId
          ?? (ownedLaunchAtFailure
            ? taskStore.getTask(pending.id)?.sessions
              .filter((session) => !priorSessionIds.has(session.tmuxSession))
              .at(-1)?.tmuxSession
            : undefined);
        if (failedSessionId) {
          failedLaunchSessionId = failedSessionId;
          try {
            taskStore.updateSession(pending.id, failedSessionId, { lastStatus: 'aborted' });
          } catch {
            taskStore.recordAbandonedLaunchSession(pending.id, {
              tmuxSession: failedSessionId,
              agentType: pending.agentType,
              cwd: pending.cwd,
              createdAt: new Date(),
            });
          }
          // Cleanup is not proven until stop resolves. Keep the session live-
          // looking so a concurrent terminal transition attempts the same
          // idempotent stop rather than skipping it as already aborted.
          taskStore.updateSession(pending.id, failedSessionId, { lastStatus: undefined });
          if (launchReapGuard.reaped) {
            taskStore.updateSession(pending.id, failedSessionId, { lastStatus: 'aborted' });
          } else {
            const adapter = launchAdapter ?? adapterRegistry.get(pending.agentType);
            try {
              await (launchReapGuard.reapPromise
                ?? reapLaunchSession(
                  launchReapGuard,
                  adapter,
                  pending.agentType,
                  pending.id,
                  failedSessionId,
                ));
              taskStore.updateSession(pending.id, failedSessionId, { lastStatus: 'aborted' });
            } catch (stopErr) {
              failedSessionReapError = stopErr;
              console.warn(
                `[promotion] Could not stop failed launch session ${failedSessionId}:`,
                stopErr instanceof Error ? stopErr.message : stopErr,
              );
            }
          }
        } else if (
          dependencyAdmission?.admit
          && dependencyAdmission.probe
          && expectedProbeSessionId
          && isLaunchTimeoutError(err)
        ) {
          failedLaunchSessionId = expectedProbeSessionId;
          failedSessionReapError = new Error(
            `dependency probe launch timed out before session ${expectedProbeSessionId} creation settled`,
          );
        }
      }
      if (
        failedSessionReapError
        && dependencyAdmission?.admit
        && dependencyAdmission.probe
        && !adapterLaunchSettled
      ) {
        // Preserve the durable exact-session probe marker and its circuit
        // token until absence is proven. Treat the possibly-live worker as
        // active so later promotion cannot overwrite that marker; startup can
        // reconcile it as live or retry the physical reap.
        const current = taskStore.getTask(pending.id);
        if (
          admissionMarkerWrittenByOwner?.status === 'probing'
          && isSameTaskLaunchAdmission(current?.launchAdmission, admissionMarkerWrittenByOwner)
        ) {
          lifecycleDeps.launchDependencyAdmission?.retainProbeCleanup(
            admissionMarkerWrittenByOwner.dependencies,
            pending.id,
          );
        }
        if (
          current
          && !isTerminalStatus(current.status)
          && isSameTaskLaunchAdmission(current.launchAdmission, admissionMarkerWrittenByOwner)
        ) {
          if (failedLaunchSessionId && current.sessions.some(
            (session) => session.tmuxSession === failedLaunchSessionId,
          )) {
            taskStore.updateSession(pending.id, failedLaunchSessionId, { lastStatus: undefined });
          }
          if (current.status === 'pending' || current.status === 'open') {
            taskStore.startTask(pending.id);
          }
        } else if (
          current
          && admissionMarkerWrittenByOwner?.status === 'probing'
          && isSameTaskLaunchAdmission(current.launchAdmission, admissionMarkerWrittenByOwner)
        ) {
          // Cancellation may have won after the physical session was linked
          // but before stop rejected. Restore the exact cleanup-only marker on
          // the terminal task so restart remains fail-closed until that
          // session is proven absent.
          taskStore.setLaunchAdmission(pending.id, admissionMarkerWrittenByOwner);
        }
        await lifecycleDeps.flushTasks().catch((flushErr) => {
          console.error(
            `[promotion] Failed to persist retained cleanup fence for task ${pending.id}:`,
            flushErr instanceof Error ? flushErr.message : flushErr,
          );
        });
        blockedByDependency.add(pending.id);
        console.error(
          `[promotion] Failed probe session remains cleanup-fenced for task ${pending.id}:`,
          failedSessionReapError instanceof Error
            ? failedSessionReapError.message
            : failedSessionReapError,
        );
        continue;
      }
      if (dependencyAdmission?.admit && dependencyAdmission.probe && !adapterLaunchSettled) {
        const current = taskStore.getTask(pending.id);
        if (!isSameTaskLaunchAdmission(current?.launchAdmission, admissionMarkerWrittenByOwner)) {
          console.warn(`[promotion] Ignoring stale failed probe owner for task ${pending.id}`);
          continue;
        }
        if (
          !current
          || current.status === 'completed'
          || current.status === 'terminated'
          || current.status === 'cancelled'
        ) {
          lifecycleDeps.launchDependencyAdmission?.releaseProbe(dependencyAdmission.probe);
          if (current?.launchAdmission?.status === 'probing') {
            taskStore.setLaunchAdmission(pending.id, undefined);
            taskStore.setLaunchHealthSummary(pending.id, undefined);
          }
        } else {
          lifecycleDeps.launchDependencyAdmission?.completeProbe(dependencyAdmission.probe, false);
        }
        const reparked = reparkPendingAfterFailedProbe(taskStore, pending.id, dependencyAdmission);
        if (reparked) {
          blockedByDependency.add(pending.id);
          console.error(`[promotion] Recovery probe failed; re-parked task ${pending.id}:`, err);
        } else {
          console.error(`[promotion] Recovery probe failed after task became terminal ${pending.id}:`, err);
        }
        continue;
      }
      if (adapterLaunchSettled) {
        // The worker is already attached and live. Registration/audit failures
        // are post-launch evidence, not grounds to run the pre-launch rollback
        // that would cancel a task while leaving its session alive.
        console.error(
          `[promotion] Post-launch setup failed for live task ${pending.id}:`,
          err instanceof Error ? err.message : err,
        );
        const liveTask = taskStore.getTask(pending.id);
        if (liveTask) await notifyPendingTaskPromoted(lifecycleDeps, liveTask);
        promoted++;
        continue;
      }
      // If launch fails, cancel the task rather than leaving it pending forever
      console.error(`[promotion] Failed to launch pending task ${pending.id}:`, err);
      const taskAtFailure = taskStore.getTask(pending.id);
      const hasForeignLiveSession = taskAtFailure?.sessions.some(
        (session) => session.tmuxSession !== failedLaunchSessionId
          && session.lastStatus !== 'completed'
          && session.lastStatus !== 'aborted',
      ) ?? false;
      const hasReplacementSession = taskAtFailure?.sessions.some(
        (session) => session.tmuxSession !== failedLaunchSessionId
          && !priorSessionIds.has(session.tmuxSession),
      ) ?? false;
      const hasReplacementOwner = taskStore.hasForeignFreshLaunchReservation?.(
        pending.id,
        launchReservationToken,
      ) ?? false;
      if (
        !ownedLaunchAtFailure
        && (
          hasReplacementOwner
          || hasReplacementSession
          || !failedLaunchSessionId
          || hasForeignLiveSession
        )
      ) {
        console.warn(`[promotion] Ignoring stale failed launch owner for task ${pending.id}`);
        continue;
      }
      try {
        // Typed receipt, not the bare cancel default (`manual`): the operator
        // reads why the launch failed (e.g. `opencode_session_unreadable` on a
        // reopen-for-resume) from /api/tasks and the reopen response, not only
        // the server log. Source mirrors launch-service's pre-session cancel.
        taskStore.cancelTask(pending.id, {
          source: 'provider_admission',
          reason: 'launch_failure',
          // Capped: the receipt detail is a short operator-facing line; a
          // leading error code (as opencode's) survives the cut.
          detail: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        });
      } catch (cancelErr) {
        console.warn(
          `[promotion] Could not cancel failed pending task ${pending.id}:`,
          cancelErr instanceof Error ? cancelErr.message : cancelErr,
        );
      }
    } finally {
      // Success: addSession already consumed the reservation (task is
      // inProgress). Failure: release so the record isn't left reserved.
      taskStore.endLaunch(pending.id, launchReservationToken);
      // After registration, so the normal card replaces the starting one; on a
      // failure this removes the starting card.
      taskStore.endStartingLaunch(pending.id, starting);
      lifecycleDeps.requestSnapshotBroadcast?.();
    }
  }

  if (promoted > 0) {
    const monitor = lifecycleDeps.monitor as Monitor;
    broadcastToAll(createSnapshotMessage({ monitor, serverCwd, relationTaskStore: taskStore }));
  }

  return promoted;
}

async function notifyPendingTaskPromoted(
  lifecycleDeps: AgentLifecycleDeps,
  task: Task,
): Promise<void> {
  try {
    await lifecycleDeps.onPendingTaskPromoted?.(task);
  } catch (notifyErr) {
    console.error(
      `[promotion] Post-launch orchestration notification failed for task ${task.id}:`,
      notifyErr instanceof Error ? notifyErr.message : notifyErr,
    );
  }
}

// ---------------------------------------------------------------------------
// Lease management helpers (Phase 1b)
// ---------------------------------------------------------------------------

/**
 * Release worktree leases held by a task's sessions.
 * Called on task completion/cancellation to free the lease for cleanup.
 */
function releaseTaskLeases(task: Task, taskId: string, deps: LifecycleDeps): void {
  if (!deps.leaseService) return;
  for (const session of task.sessions) {
    if (session.gitIsWorktree && session.cwd) {
      deps.leaseService.release(session.cwd, taskId);
    }
  }
}
