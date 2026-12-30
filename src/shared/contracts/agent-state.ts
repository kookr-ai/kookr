import type { AgentType } from './agent-types.js';
import type { AgentEvent } from './agent-events.js';
import type { AgentActivityMeta } from './hook-events.js';
import type { Anomaly, AnomalySeverity, FindingEvidenceAuditRecord } from './anomalies.js';
import type { PendingAgentSignal } from './agent-signal.js';
import type { TaskCompletionHoldView } from './completion-hold.js';
import type { OperatorNeeded } from './operator-needed.js';
import type { TaskStuckReason } from './task-stuck-reason.js';
import type { CompletionDigest } from './completion-digest.js';
import type { LatestCompletionSignal } from './completion-signal.js';
import type {
  RalphLoopState,
  TaskCompletionFeedback,
  TaskDependencyEdge,
  TaskLaunchHealthSummary,
  TaskLaunchPermissionPosture,
  TaskPriority,
  TaskReapOutcome,
} from './task.js';
import type { TaskStatus, TurnState } from './task-status.js';
import type { TaskRelationRollup } from './task-relations.js';
import type { TokenUsage } from './usage.js';
import type { WorktreeHealth } from './session.js';
import type { TerminalInputSnapshot } from './terminal-input.js';
import type { UserInputDeliverySnapshot } from './user-input-delivery.js';
import type { SessionHealthSnapshot } from './session-health.js';
import type { PlaybookSourceIdentity } from './playbook.js';
import type { TaskChainState } from './playbook-chain.js';

/**
 * Client/wire agent state — the dashboard and protocol SSOT (issue #1460).
 *
 * Live monitor state is the narrower `MonitorAgentState` in `src/core/monitor.ts`
 * (no projection-only fields). Snapshot builders map live → this DTO and attach
 * fields such as `childRollup`, `pendingSignal`, `stuckReason`,
 * `terminalInputSnapshot`, `effectiveAttentionSeverity`, `reapOutcome`, and `launchFailure`.
 *
 * Do not `@link` core modules from this file — the protocol-boundary test
 * treats path-like references as dependency edges (shared must not depend on core).
 */
export interface AgentState {
  agentId: string;
  events: AgentEvent[];
  anomaly: Anomaly | null;
  /**
   * Current turn state of the live agent, derived from its event window.
   * Distinct from `taskStatus` (persisted lifecycle): an interactive task can
   * remain `inProgress` while its turn state is `completed_turn`. Absent for
   * synthetic pending/terminal entries that have no live event window.
   */
  turnState?: TurnState;
  snoozedUntil?: number;
  suppressed?: boolean;
  /** Active evidenced-wait OS-job hold details, when suppressed by a live job. */
  osJobHold?: {
    reason: 'os_job_running' | 'unknown_gpu';
    pid: number | null;
    ageMs: number;
    holdsGpu: boolean;
    capMs: number;
    capExpiresAt: number;
  };
  /** Bounded stale backoff step (`0 | 1 | 2` → `1× | 2× | 4×`), when > 0. */
  backoffStep?: 0 | 1 | 2;
  /** Active suppression reason for the agent's liveness alert, if suppressed. */
  suppressionReason?: 'subagent_running' | 'systemic_hook_stall' | 'snooze_false_positive' | 'os_job_running' | 'unknown_gpu';
  taskId?: string;
  taskName?: string;
  taskStatus?: TaskStatus;
  /** Task creation time; distinct from a later Kookr session registration. */
  taskCreatedAt?: string;
  /** Creation time of the latest Kookr session, not guaranteed provider process start. */
  sessionCreatedAt?: string;
  /** Best available time the current terminal status was recorded. */
  terminalAt?: string;
  /** Evidence source for terminalAt. */
  terminalAtSource?: 'terminal_receipt' | 'finished_at' | 'terminated_at' | 'last_session_activity' | 'task_updated_at' | 'archive_last_activity';
  /** Time this task record was moved into the archive. */
  archivedAt?: string;
  priority?: TaskPriority;
  parentTaskId?: string;
  childTaskIds?: string[];
  blocks?: TaskDependencyEdge[];
  blocked_by?: TaskDependencyEdge[];
  description?: string;
  cwd?: string;
  agentType?: AgentType;
  startedAt?: string;
  /**
   * Present while the task's agent is still booting: when this launch attempt
   * began. Such an entry has no terminal session behind its `agentId`, so
   * nothing may attach, reply or snooze on it.
   */
  launchStartedAt?: string;
  /**
   * ISO timestamp for the first terminal transition. Present on synthetic
   * completed/cancelled/terminated entries so the dashboard can show and sort
   * completed history by finish time.
   */
  finishedAt?: string;
  playbookId?: string;
  playbookSource?: PlaybookSourceIdentity;
  playbookParameterValues?: Record<string, string>;
  launchHealthSummary?: TaskLaunchHealthSummary;
  launchPermissionPosture?: TaskLaunchPermissionPosture;
  /** Named Claude account this claude-code task is pinned to; absent means the host's own login. */
  claudeAccount?: string;
  /** Account automatic failover moved this task off; shown as "Moved from X to Y". Absent when it never moved or moved back. */
  claudeMovedFrom?: string;
  tokenUsage?: TokenUsage;
  /** Optional per-run hard spend cap in USD configured at launch. */
  hardCapUsd?: number;
  /**
   * Model pinned at launch (`launchIntent.model`), as the operator requested
   * it. Absent when no pin was set and the agent used its own default. The
   * model the task actually ran on is `tokenUsage.model` (issue #3559).
   */
  requestedModel?: string;
  gitBranch?: string;
  gitCommit?: string;
  gitIsWorktree?: boolean;
  worktreeHealth?: WorktreeHealth;
  worktreeHealthObservedAt?: string;
  worktreeRegistryStale?: boolean;
  projectId?: string;
  projectDisplayLabel?: string;
  completionDigest?: CompletionDigest;
  latestCompletionSignal?: LatestCompletionSignal;
  completionFeedback?: TaskCompletionFeedback;
  ralphLoop?: RalphLoopState;
  /** Playbook-chain position and bounds (RFC rfc-playbook-chains). */
  chain?: TaskChainState;
  activityMeta?: AgentActivityMeta;
  userInputDeliveries?: UserInputDeliverySnapshot[];
  findingEvidenceAudit?: FindingEvidenceAuditRecord;
  terminalInputSnapshot?: TerminalInputSnapshot;
  /**
   * Sequence number of the last event in {@link events}, or `0` when the
   * window is empty (including synthetic pending/terminal entries). Populated
   * by {@link Monitor.getSnapshot} so speak-summary consumers can detect when
   * fresh activity arrived between cache hit and TTS playback.
   */
  lastEventSeq?: number;
  /**
   * Per-parent rollup of child task state. Populated by the snapshot builder
   * (#601) when this agent's task has at least one active child relation. The
   * rollup is derived from the typed relation graph (#599) joined with live
   * agent state at projection time — the parent's persisted anomaly is never
   * mutated. Frontend uses the rollup for the parent-row pill and the
   * "show children" filter.
   */
  childRollup?: TaskRelationRollup;
  /**
   * Derived severity used for attention ranking. When a child task carries an
   * active anomaly more severe than the parent's own (or the parent has no
   * own anomaly at all), the snapshot builder sets this to the child's
   * severity so the parent surfaces alongside its child without inheriting
   * the child's actionable state. Equal to `anomaly.severity` when no child
   * is more severe. Absent when the parent has no own anomaly and no child
   * finding to bump from.
   */
  effectiveAttentionSeverity?: AnomalySeverity;
  /**
   * Pending agent → user signal (RFC: rfc-agent-signal-surface), joined from
   * the task record onto the client-facing state at projection time. Like
   * {@link childRollup}, this is populated only by the snapshot builder — the
   * raw live `MonitorAgentState` never carries it. Absent when no signal is raised.
   */
  pendingSignal?: PendingAgentSignal;
  /**
   * Active completion hold projected from `Task.completionHold` with internal
   * flags stripped and live `effectiveExpiresAt` computed server-side. Absent
   * once expired or cleared.
   */
  completionHold?: TaskCompletionHoldView;
  /**
   * True when the current `completed_turn`'s `latestCompletionSignal.id`
   * matches `Task.revertedCompletionSignalId` (even after `completionHold`
   * expires), keeping the UI neutral instead of flashing "SIGNALED COMPLETE".
   */
  completionSignalReverted?: boolean;
  /**
   * True when this task was launched unattended/autonomous (issue #1562),
   * projected from the task record so the dashboard can label the task and
   * contextualize the operator-needed flag below. Absent ⇒ attended.
   */
  unattended?: boolean;
  /**
   * Set when an unattended agent's interactive-tool call was denied (issue
   * #1562), projected from the task record. Drives the dashboard operator-needed
   * banner so the block is visible instead of an open-ended hang. Absent when
   * no interactive call has been denied.
   */
  operatorNeeded?: OperatorNeeded;
  /**
   * Reap outcome projected from the task's disposition (issue #1559). Present
   * only on a reaped `terminated` entry; `delivered_then_hung` when the reaper
   * found an attributable merged PR, so the dashboard renders it distinctly
   * from a plain `terminated` instead of masking the delivery as failure.
   */
  reapOutcome?: TaskReapOutcome;
  /**
   * Why the agent never started, projected from a `launch_error` or
   * `launch_timeout` disposition. Present only on a `terminated` or `cancelled` entry whose
   * launch failed, so the dashboard can say "Did not start" instead of listing
   * it like work that ran.
   */
  launchFailure?: string;
  /**
   * Why an `inProgress` task is occupying a capacity slot without visible work
   * (issue #1526 Phase B / FM9) — awaiting the user's completion ack,
   * watchdog-suspected hung, waiting on input, or permission-blocked. Derived
   * from `pendingSignal` and `anomaly` at projection time (see
   * `core/stuck-reason.ts`); absent when the task isn't `inProgress` or isn't
   * stuck. Companion to `GET /api/health`'s `capacity.byClass` aggregate.
   */
  stuckReason?: TaskStuckReason;
  /**
   * Live hung-task reap warning (RFC rfc-reap-grace-warning.md). Present only
   * while a reap-eligible task is inside its grace-period countdown. The
   * dashboard renders a countdown banner with a "Keep it alive" veto from this;
   * carrying it in the snapshot (rather than a one-shot message) means a
   * reconnecting or late-joining client rehydrates the banner. `remainingMs` is
   * computed server-side (deadline − now) so the client never mixes two clocks.
   */
  reapWarning?: ReapWarningState;
  /** Cross-signal terminal/session health, projected when the session is live. */
  sessionHealth?: SessionHealthSnapshot;
}

/** Client-facing projection of a live reap warning (see {@link AgentState.reapWarning}). */
export interface ReapWarningState {
  /**
   * Which reaper raised the warning (issue #2170):
   *  - `'hung_task'` (default when absent) — the 3h hung-task reaper (#2163):
   *    the task looks silent/hung and its session may be reaped.
   *  - `'finished_awaiting_ack'` — the FAA ack-path reaper (#2170): the task
   *    already FINISHED and raised `completion_ready`; it is being force-closed
   *    to free its slot. No work is lost — only the ack is missing.
   *  - `'hung_suspect_ttl'` — the hungSuspect TTL reclaim (#4241): the task
   *    has been silent past `hungSuspectTtlMinutes` and will be closed. Its
   *    parent task is told and may extend it with `kookr keep-alive`.
   * While the TTL reclaim holds a warning, the 3-hour reaper leaves the task
   * alone; if both ever hold one, the snapshot carries the TTL warning.
   */
  kind?: 'hung_task' | 'finished_awaiting_ack' | 'hung_suspect_ttl';
  /** Milliseconds until the reap deadline, at snapshot-build time. */
  remainingMs: number;
  /**
   * For `'hung_task'`, the total-silence duration captured when the warning was
   * raised. For `'finished_awaiting_ack'`, how long the task has waited
   * unacknowledged (age of the `completion_ready` signal at warn time).
   */
  silentForMs: number;
  /** How many times the user has extended this warning via the veto. */
  keptAliveCount: number;
  /** True once the veto cap is reached — the button disables and the reap proceeds. */
  vetoCapReached: boolean;
  /** True while the deadline is being auto-held because a live dashboard has the task open. */
  heldByPresence: boolean;
  /**
   * The latest keep-alive asked for over `POST /api/tasks/:id/keep-alive`
   * (issue #4241): who asked (parent task name or `operator`), why, and the
   * deadline it set (ms since epoch).
   */
  keptAliveBy?: { actorName: string; reason: string; untilMs: number };
}
