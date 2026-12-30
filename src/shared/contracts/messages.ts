import type { AgentState } from './agent-state.js';
import type { AnswerRejection, OperatorAskView } from './asks.js';
import type { WisdomRating, WisdomReviewRejection, WisdomReviewView } from './wisdom-review.js';
import type { AgentSelection, AvailableAgentType } from './agent-types.js';
import type { AnomalySeverity, AnomalyType } from './anomalies.js';
import type { BuildInfo } from './build-info.js';
import type { CircuitBreakerSnapshot } from './circuit-breaker.js';
import type { DiagnosticReport } from './diagnostic.js';
import type { FleetVitalsHistoryPoint, FleetVitalsSample } from './fleet-vitals.js';
import type { GitHubPRState, GitHubIssueState, GitHubStateChange } from './github.js';
import type { AttemptState, ContributionAttempt, IssueCheckError } from './oss-attempts.js';
import type { CheckoutMissingPlaybooks, Playbook, PlaybookScope, LaunchDependency } from './playbook.js';
import type { ProjectSummary } from './project-summary.js';
import type { ProjectConfig } from './project-config.js';
import type { QuickAction } from './quick-action.js';
import type { WorktreeCleanupVerdict } from './worktree-cleanup-verdict.js';
import type { PermissionRequestBinding } from './permission-request-binding.js';
import type { QuotaStatus } from './quota.js';
import type { ScheduleResponse, ScheduleStatusSnapshot } from './schedule.js';
import type { CollaborationCapabilities } from './speech.js';
import type { CoordinatorSnapshotState } from './coordinator.js';
import type { ObservedActivitySnapshot } from './observed-activity.js';
import type { TaskCompletionFeedback, TaskMetadataIntent, TaskPriorityUpdate } from './task.js';
import type { TaskRelation } from './task-relations.js';
import type { TelemetryEvent } from './telemetry.js';
import type { LucyActionOutcome, LucyActionProposalView } from './lucy-action.js';
import type { LucyLaunchOutcome, LucyLaunchProposalView, LucyLaunchReport } from './lucy-launch.js';
import type { LucyPermissionAnnouncement, LucyPermissionCardView } from './lucy-permission.js';
import type { LucySaysMessage } from './lucy-says.js';
import type {
  EmptyEnterIntentRequest,
  EmptyEnterDecision,
  EmptyEnterAdvanceDiagnostics,
} from './terminal-input.js';
import type {
  WorkspaceView,
  CleanupResultSummary,
  CleanupCandidateDetail,
  CleanupDiagnosticLaunch,
  SweepReport,
  WorkspaceBulkRemoveRow,
} from './workspace.js';

export type { SweepReport };
export type {
  SweepReportRow,
  SweepReportBucket,
  SweepReportBucketSummary,
  SweepReportNotAnalyzed,
  WorkspaceBulkRemoveRow,
} from './workspace.js';

// Re-export store types through the shared contract layer so the frontend
// (and any other consumer that only talks to the wire) never has to import
// from src/core/* directly. See boundary-critic review of PR #384.
export type { AttemptState, ContributionAttempt, IssueCheckError };
export type { TaskCompletionFeedback };

/**
 * Observed presence of a host capability (a {@link LaunchDependency}) on the
 * Kookr server host. `available` — the dependency's binary spawned and ran;
 * `absent` — it is not on the server `PATH`. An *unknown* result (probe
 * timeout/error) is encoded as the dependency key being omitted from the
 * `capabilities` map, never as a third member.
 * See `docs/rfc/rfc-capability-gated-playbook-params.md`.
 */
export type HostCapability = 'available' | 'absent';

/**
 * Sentinel duration for "snooze until next change". Kept finite so it survives
 * JSON, schema validation, and existing duration-only command paths.
 */
export const SNOOZE_UNTIL_NEXT_CHANGE_DURATION_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** Per-project outcome of a cross-project worktree sweep. */
export type CrossProjectSweepProjectResult =
  | { kind: 'ok'; projectId: string; summaries: CleanupResultSummary[]; elapsedMs: number }
  | { kind: 'skipped'; projectId: string; reason: 'repo_path_unresolved' }
  | { kind: 'skipped'; projectId: string; reason: 'workspace_unavailable'; missingDeps: string[] }
  | { kind: 'failed'; projectId: string; code: 'timeout' | 'error'; message: string; elapsedMs: number };

export type WorkspaceSweepProgressStatus = 'running' | 'done' | 'failed' | 'skipped';

export interface WorkspaceSweepProgressCounts {
  done: number;
  skipped: number;
  failed: number;
}

export interface WorkspaceSweepProgressSnapshot {
  runId: string;
  startedAt: string;
  index: number;
  total: number;
  projectId: string;
  status: WorkspaceSweepProgressStatus;
  counts: WorkspaceSweepProgressCounts;
}

export type WorkspaceSweepProgressMessage = WorkspaceSweepProgressSnapshot & {
  type: 'workspaceSweepProgress';
  result?: CrossProjectSweepProjectResult;
};

/**
 * Broadcast per selected-row boundary during a Probably-safe bulk reclaim
 * (RFC sweep-worktree-ux PR 3). Its own `index`/`total` run over the SELECTED
 * rows (not the project list), so a 40-row bulk shows a real determinate bar.
 * `status: 'done'` carries the per-row `result` summary (always keep-branch:
 * `branchRemoved` is structurally false). Independent from
 * {@link WorkspaceSweepProgressMessage} so PR 3 can be reverted without touching
 * the read-only report.
 */
export interface WorkspaceBulkRemoveProgressMessage {
  type: 'workspaceBulkRemoveProgress';
  runId: string;
  /** 1-based, over selected rows. */
  index: number;
  total: number;
  projectId: string;
  worktreePath: string;
  status: WorkspaceSweepProgressStatus;
  result?: CleanupResultSummary;
}

/**
 * Wire-format snapshot of OSS contribution attempts, broadcast on the
 * `ossAttempts` WS message and returned by `GET /api/oss-attempts`.
 *
 * Decouples the dashboard from the store's on-disk schema so that storage
 * tweaks (e.g. an internal `schemaVersion` bump, cached-field renames)
 * don't force a frontend protocol change. Produced by the server's
 * `toOssAttemptsSnapshot(store)` mapper in `src/server/oss-attempts-snapshot.ts`.
 */
export interface OssAttemptsSnapshot {
  attempts: ContributionAttempt[];
  /** External active repos from ~/.kookr/oss-repos.json; refreshed without gh calls. */
  registryActiveRepos: string[];
  lastRefreshAt: string | null;
  lastRefreshIssueCheckErrors: IssueCheckError[];
}

export type ResourceUnavailableReason =
  | 'cpu_warming_up'
  | 'cpu_unavailable'
  | 'cpu_delta_invalid'
  | 'memory_unavailable'
  | 'data_directory_disk_unavailable'
  | 'event_loop_unavailable'
  | 'sampler_error';

export interface SystemResourceStatus {
  source: { kind: 'server-host' };
  sampledAt: string;
  sampleGapMs: number | null;
  timerDriftMs: number | null;
  /** Optional server-side dependency breaker snapshots sampled on the same tick. */
  circuitBreakers?: CircuitBreakerSnapshot[];
  host: {
    cpuUsagePercent: number | null;
    memoryUsedPercent: number | null;
    memoryFreeBytes: number | null;
    memoryTotalBytes: number | null;
    dataDirectory: {
      path: string | null;
      diskFreeBytes: number | null;
      diskTotalBytes: number | null;
      diskFreePercent: number | null;
      /** Additive inode capacity fields; absent on older servers and null when unsupported. */
      diskFreeInodes?: number | null;
      diskTotalInodes?: number | null;
    };
  };
  server: {
    eventLoopDelayP95Ms: number | null;
    processRssBytes: number | null;
    processHeapUsedBytes: number | null;
    processHeapTotalBytes: number | null;
  };
  unavailable: ResourceUnavailableReason[];
  /**
   * Present only when this tick's sampler call threw and the service fell back
   * to the last successful sample's values instead of blanking every signal to
   * null (issue #2771). Absent on a fresh sample.
   *
   * When present, every `host`/`server` metric field carries the LAST GOOD
   * value (not null), so the dashboard and snapshot-reading consumers keep
   * seeing real pressure evidence during a transient sampler outage. The
   * values are last-known, not current — `ageMs` says how old they are.
   * Sampler-derived alert rules are HELD while this is set (they neither fire
   * nor clear), so a failed sample cannot cause a false recovery or a false
   * breach; normal evaluation resumes on the next fresh sample.
   */
  stale?: {
    /** Why the current sample was unusable. Matches the `unavailable` reason vocabulary. */
    reason: 'sampler_error';
    /**
     * ISO timestamp of the last successful sample whose values are shown here.
     * Equals `sampledAt` on a stale tick — the service freezes `sampledAt` to
     * the last good sample rather than advancing it, so consumers that key off
     * `sampledAt` hold instead of treating held-over values as fresh.
     */
    lastGoodAt: string;
    /** Milliseconds elapsed between `lastGoodAt` and this failed tick (staleness age). */
    ageMs: number;
  };
}

export interface DrainStatusSnapshot {
  accepting: boolean;
  draining: boolean;
  /** ISO timestamp the current drain began; absent while accepting. */
  since?: string;
}

/**
 * Automation kill-switch / SAFE MODE snapshot (issue #1710 / #1699 WS0.4).
 * While engaged, autonomous schedule fires are paused; manual launches remain
 * accepted. Distinct from {@link DrainStatusSnapshot}.
 */
export interface SafeModeStatusSnapshot {
  engaged: boolean;
  /** ISO timestamp the current SAFE MODE period began; absent while disengaged. */
  since?: string;
  /**
   * Settings load failure that forced fail-closed SAFE MODE (issue #2085).
   * Cleared after a successful settings write recovers the kill-switch state.
   */
  loadError?: string;
}

export interface OperationalAlertEventMetadata {
  /** Stable key for correlating a fire event with its recovery. */
  key: string;
  /** Human-readable metric/rule identifier for operator filtering. */
  metric: string;
  state: 'fired' | 'recovered';
}

export type SnapshotMessage = {
  type: 'snapshot';
  agents: AgentState[];
  serverCwd: string;
  /**
   * Remote-session control-plane revision. Omitted for local-only snapshots;
   * populated only by the opt-in remote node path.
   */
  serverRevision?: number;
  /**
   * Delta-protocol stream identity (issue #1754, Stage 1). Additive and
   * optional so older clients ignore it and behavior is byte-identical to
   * today. `epoch` is stable for a server's lifetime (== {@link serverStartedAt})
   * and changes on restart; `seq` is a monotonic per-stream counter carried on
   * every snapshot AND (in later stages) every `delta`. A snapshot always
   * RE-BASES the receiving client to its `(epoch, seq)`; a `delta` advances
   * `seq` by exactly 1. Present only when the server wired the sequencer
   * (production); omitted by lightweight wirings that did not opt in.
   */
  epoch?: string;
  seq?: number;
  build?: BuildInfo;
  serverStartedAt?: string;
  /** @deprecated Phase 6 keeps this legacy field while clients migrate to speechCapabilities. */
  sttEnabled?: boolean;
  /** @deprecated Phase 6 keeps this legacy field while clients migrate to speechCapabilities. */
  sttUrl?: string;
  /** @deprecated Existing TTS URL field is additive only; prefer speechCapabilities. */
  ttsEnabled?: boolean;
  /** @deprecated Existing TTS URL field is additive only; prefer speechCapabilities. */
  ttsUrl?: string;
  /** Additive Phase 6 speech/device capability descriptors. */
  speechCapabilities?: CollaborationCapabilities;
  totalSpendUsd?: number;
  achievements?: Record<string, string>;
  /**
   * Counter snapshot for tier achievements (Loop Buster, Permission Whisperer,
   * forty-two). Phase 2 frontend renders progress bars from these. Server-only
   * counters (e.g. stuck_together_runs) are stripped before broadcast.
   */
  achievementCounters?: {
    repeated_error_resolutions: number;
    permission_blocked_resolutions: number;
    merge_conflict_resolutions: number;
    api_error_resolutions: number;
    needs_input_resolutions: number;
    session_start_total: number;
  };
  /** Streak counter for Iron Streak (consecutive days with a user-resolved anomaly). */
  achievementStreak?: { lastActiveDate: string | null; currentStreak: number };
  availableAgentTypes?: AvailableAgentType[];
  /** Configured default agent; may be the `round-robin` selection. */
  defaultAgentType?: AgentSelection;
  /** Server capability: contribution workspace is available. */
  workspaceEnabled?: boolean;
  /**
   * True when this server is launching agents with permission prompts disabled
   * via KOOKR_BYPASS_ALL_PERMISSIONS. Omitted when false for additive
   * compatibility with older clients.
   */
  bypassAllPermissions?: boolean;
  /** True if a cross-project sweep is currently in progress on this server. */
  sweepRunning?: boolean;
  /** Live cross-project sweep cursor for reconnecting clients. */
  sweepProgress?: WorkspaceSweepProgressSnapshot;
  /**
   * runId of the most recently completed sweep on this server (in-memory
   * pointer, not report retention). Lets a freshly-loaded client offer to
   * reconstruct the last sweep's Removed manifest from the durable ledger via
   * `workspace:requestSweepReport`.
   */
  lastSweepRunId?: string;
  /** Operator drain mode: while draining, new launches and schedule fires are paused. */
  drainStatus?: DrainStatusSnapshot;
  /**
   * Automation kill-switch / SAFE MODE (issue #1710). While engaged, schedule
   * fires and other autonomous launches are paused; manual launches continue.
   */
  safeMode?: SafeModeStatusSnapshot;
  /**
   * Configured concurrency cap (settings.maxActiveTasks). When the count of
   * inProgress tasks reaches this number, new launches are queued as pending.
   * Omitted by snapshots produced where the getter isn't wired; the frontend
   * preserves the last-known value rather than dropping the indicator.
   */
  maxActiveTasks?: number;
  coordinator?: CoordinatorSnapshotState;
  /**
   * Typed task-relation graph projection (#601). Includes every `active`
   * relation in a flat array keyed by `(sourceTaskId, targetTaskId, type)`.
   * Frontend uses it to render the "Related tasks" detail section, the
   * evidence panel, and inferred-vs-deterministic styling. Omitted when no
   * relations exist or the snapshot builder was not wired with a task store.
   */
  taskRelations?: TaskRelation[];
};

type LaunchPlaybookBaseMessage = {
  type: 'launchPlaybook';
  playbookPath: string;
  parameterValues: Record<string, string>;
  agentType?: AgentSelection;
  /**
   * Optional per-launch reasoning-effort / model pins. Same semantics as the
   * `launch` message: omitted means "agent default", and the server validates
   * them against the resolved agent in `launchTask`.
   */
  effort?: string;
  model?: string;
  scope?: PlaybookScope;
  /** Explicit user-relaunch lineage; never inferred from playbook content. */
  parentTaskId?: string;
  /**
   * Launch as a playbook chain (RFC rfc-playbook-chains): Kookr repeats the
   * playbook, launching each next iteration itself, for up to
   * `maxIterations` iterations and/or `durationMinutes` minutes.
   */
  chain?: { maxIterations?: number; durationMinutes?: number };
};

type LaunchPlaybookLegacyMessage = LaunchPlaybookBaseMessage & {
  /** Legacy catalog+target cwd. Prefer playbookSourceCwd/taskTargetCwd for new clients. */
  cwd: string;
  playbookSourceCwd?: never;
  taskTargetCwd?: never;
  projectId?: string;
};

type LaunchPlaybookSplitMessage = LaunchPlaybookBaseMessage & {
  cwd?: string;
  playbookSourceCwd: string;
  taskTargetCwd: string;
  projectId?: string;
};

export type LaunchPlaybookClientMessage = LaunchPlaybookLegacyMessage | LaunchPlaybookSplitMessage;

/**
 * Coalesced delta envelope (issue #1754 Stage 2). After the first stamped
 * snapshot baseline, steady-state `broadcastToAll(snapshot)` converts to this
 * frame (gated by `KOOKR_WS_DELTA`, default on) so the hot path no longer fans
 * out the full fleet. Connect / resync / soft-backpressure re-base still use
 * {@link SnapshotMessage}.
 *
 * One flush == one frame: because the snapshot flush is already coalesced, a
 * single monotonic `seq` per flush keeps ordering a single integer rather than
 * a multi-type interleave. Every field mirrors the SAME projection a snapshot
 * uses, so a client applies it via its existing merge code:
 *   - `agents.upserts` → per-agent merge (changed/added agents)
 *   - `agents.removed` → drop by `"agentId:taskId"` key
 *   - `taskRelations`  → sticky whole-array replace
 *   - `aggregates`     → shallow-merge whole-world scalars
 *
 * `epoch`/`seq` carry the same meaning as on {@link SnapshotMessage}: a delta is
 * applicable iff `epoch` matches the client's stored epoch and `seq` is exactly
 * one past the client's stored seq; otherwise the client requests a resync.
 */
export type DeltaMessage = {
  type: 'delta';
  epoch: string;
  seq: number;
  agents?: {
    /** Changed/added agents, SAME projection as snapshot agents. */
    upserts: AgentState[];
    /** Evicted `"agentId:taskId"` keys (aged-out terminal, deleted task). */
    removed: string[];
  };
  /** Full small-array replacement when the relation graph changed (sticky overwrite). */
  taskRelations?: TaskRelation[];
  /** Whole-world scalars that changed this flush; shallow-merged by the client. */
  aggregates?: Partial<Pick<SnapshotMessage,
    'totalSpendUsd' | 'maxActiveTasks' | 'drainStatus' | 'coordinator' | 'achievements'
    | 'achievementCounters' | 'achievementStreak' | 'bypassAllPermissions'>>;
};

export type ServerMessage =
  | SnapshotMessage
  | DeltaMessage
  /**
   * Lucy's launch proposals (issue #3676), to every open dashboard: a card to show (`proposal`),
   * what became of it (`outcome`), or the end of a task she launched (`report`). Exactly one of the three is set.
   */
  | ({ type: 'lucy_launch'; conversationId: string } & (
      | { proposal: LucyLaunchProposalView; outcome?: undefined; report?: undefined }
      | { outcome: LucyLaunchOutcome; proposal?: undefined; report?: undefined }
      | { report: LucyLaunchReport; proposal?: undefined; outcome?: undefined }
    ))
  /** A line Lucy writes on her own about a task she did not launch (`lucy-says.ts`). Owner connections only; never sent again on reconnect. */
  | LucySaysMessage
  /**
   * Lucy's proposals about an existing task (answer its question, reply to it, close it), to every open
   * owner dashboard: a card to show (`proposal`) or what became of it (`outcome`). Exactly one of the two is set.
   */
  | ({ type: 'lucy_action'; conversationId: string } & (
      | { proposal: LucyActionProposalView; outcome?: undefined }
      | { outcome: LucyActionOutcome; proposal?: undefined }
    ))
  | { type: 'update'; agentId: string; state: AgentState }
  | {
      type: 'alert';
      agentId: string;
      summary: string;
      details: string;
      severity: AnomalySeverity;
      operationalAlert?: OperationalAlertEventMetadata;
    }
  | {
      type: 'githubUpdate';
      taskId: string;
      prs: GitHubPRState[];
      issues: GitHubIssueState[];
      changes: GitHubStateChange[];
    }
  | {
      type: 'playbooks';
      cwd: string;
      playbooks: Playbook[];
      /**
       * Host-capability state for dependencies that some discovered playbook
       * gates a parameter on. Omitted entirely when no gated parameter exists;
       * a dependency key is omitted when its probe could not determine presence
       * (fail-open). See `docs/rfc/rfc-capability-gated-playbook-params.md`.
       */
      capabilities?: Partial<Record<LaunchDependency, HostCapability>>;
      /**
       * Project playbooks on the remote default branch that the `cwd`
       * checkout lacks (#3764). Omitted when none are missing or the check
       * failed open.
       */
      checkoutMissingPlaybooks?: CheckoutMissingPlaybooks;
      /**
       * Optional discovery error when listing playbooks failed. Still sent on
       * a `playbooks` frame so clients clear their loading state cleanly.
       */
      error?: string;
    }
  | { type: 'suggestion'; agentId: string; suggestionId?: string; suggestions: string[]; quickActions: QuickAction[] }
  | { type: 'projectSummaries'; projects: ProjectSummary[] }
  | { type: 'coordinator.snapshot'; coordinator: CoordinatorSnapshotState }
  | {
      /**
       * Hermes observed-activity lane (jeanibarz/hermes-fleet#15, slice 2). Its
       * OWN wire frame — never a ride-along on the task snapshot's `agents[]`,
       * which is task-keyed and actively sweeps `taskId`-less state as ghost
       * agents. Flag-gated and broadcast only to owner / full-scope viewers
       * (the lane is operator-global and exposes operator context in labels).
       */
      type: 'observed.snapshot';
      observed: ObservedActivitySnapshot;
    }
  | {
      type: 'dashboardSelection';
      selectedTaskId: string | null;
      selectedSessionId: string | null;
      selectionVersion: number;
      /**
       * Bounded context explaining an empty-Enter advancement (#1079). Present
       * only on server-driven advancements; omitted for plain selection
       * acknowledgements echoed back after `selectionChanged`.
       */
      advanceDiagnostics?: EmptyEnterAdvanceDiagnostics;
    }
  | { type: 'emptyEnterDecision'; decision: EmptyEnterDecision }
  | { type: 'contributionWarning'; project: string; message: string; severity: 'approaching' | 'exceeded' }
  | { type: 'achievement:unlocked'; id: string; name: string; emoji: string; description: string; unlockedAt: string }
  | { type: 'achievement:reset:ack'; success: boolean; error?: string }
  | { type: 'quotaStatus'; quota: QuotaStatus }
  | { type: 'resourceStatus'; status: SystemResourceStatus }
  /**
   * Machine and fleet vitals, sent on every resource-status tick. `history` is
   * present only in the burst a dashboard receives when it connects.
   */
  | { type: 'fleetVitals'; sample: FleetVitalsSample; history?: FleetVitalsHistoryPoint[] }
  | { type: 'circuitBreakerStatus'; breakers: CircuitBreakerSnapshot[] }
  | { type: 'schedules'; schedules: ScheduleResponse[]; revision: number; status: ScheduleStatusSnapshot }
  | { type: 'scheduleFired'; scheduleId: string; taskId: string }
  | {
      type: 'workspaceView';
      view: WorkspaceView;
      error?: string;
      cleanupResult?: CleanupResultSummary;
      cleanupResults?: CleanupResultSummary[];
      diagnosticLaunch?: CleanupDiagnosticLaunch;
    }
  | { type: 'workspaceCleanupDetail'; worktreePath: string; detail?: CleanupCandidateDetail; error?: string }
  | {
      /** Reply to `worktree:inspectCleanup` — one verdict per worktree the task owns. */
      type: 'worktreeCleanupVerdicts';
      taskId: string;
      verdicts: WorktreeCleanupVerdict[];
      error?: string;
    }
  | WorkspaceSweepProgressMessage
  | WorkspaceBulkRemoveProgressMessage
  | {
      type: 'workspaceSweepComplete';
      runId: string;
      startedAt: string;
      finishedAt: string;
      projects: Array<CrossProjectSweepProjectResult>;
      /**
       * Disk-aware diagnosis report (RFC sweep-worktree-ux PR 2). Optional and
       * broadcast to all clients; an older client that ignores it silently
       * degrades to the completion toast.
       */
      report?: SweepReport;
    }
  | { type: 'workspaceSweepBusy'; holderPid: number; heldSince: string }
  | {
      /**
       * Response to `workspace:requestSweepReport`: the Removed / removal-failed
       * manifest reconstructed from the durable attempt ledger for a runId
       * (reconnect-after-completion). `report` is absent when the runId is
       * unknown to the ledger.
       */
      type: 'workspaceSweepReport';
      runId: string;
      report?: SweepReport;
    }
  | { type: 'diagnosticReport'; report: DiagnosticReport }
  | {
      type: 'ossAttempts';
      store: OssAttemptsSnapshot;
      refreshStatus?: {
        inProgress: boolean;
        lastError?: string | null;
        partial?: boolean;
        truncated?: string[];
      };
    }
  | {
      /**
       * Compact dashboard fan-out notice (issue #1725). Older clients ignore
       * unknown `type`s in their WS switch (no `default` case), so this is
       * forward-compatible with zero frontend changes required:
       * - `resyncNeeded`: sent to one socket that was skipped (bufferedAmount
       *   backpressure) at least once and has now drained below the soft
       *   threshold — a nudge that it may have missed coalesced snapshots.
       * - `loadShedActive` / `loadShedRecovered`: broadcast to every socket
       *   when the event-loop-delay load-shed gate engages/disengages — full
       *   snapshot broadcasts are suspended while active.
       */
      type: 'wsBackpressureNotice';
      kind: 'resyncNeeded' | 'loadShedActive' | 'loadShedRecovered';
      scopeKey?: string;
      eventLoopDelayP95Ms?: number | null;
    }
  | {
      /** Direct launch receipt. Failure retains the corpus candidate without guessing a task. */
      type: 'dictationLaunchResult';
      submissionId: string;
      taskId?: string;
      error?: string;
    }
  | {
      /**
       * Pre-blackout deploy notice (issue #1980). Broadcast on successful
       * `POST /api/deploy/trigger` *before* `prod-update` is spawned so
       * connected clients can set the sticky session deploy flag
       * (ConnectionBanner) while the WebSocket is still open. Older clients
       * ignore unknown `type`s safely. Script-path `prod:restart` without the
       * trigger route does not emit this event.
       */
      type: 'deployLifecycle';
      phase: 'starting';
    }
  | {
      /**
       * The `kookr ask` questions Lucy shows in the avatar panel: every one still
       * waiting for the operator, plus those closed in the last few minutes
       * (answered here or on Telegram, expired, cancelled). Always the whole list,
       * sent to owner connections only, on connect and on every change, so a
       * reload or a reconnect converges. `announce` is set only on the message
       * sent the moment a question is created: Lucy reads that one aloud, once.
       */
      type: 'operatorAsks';
      asks: OperatorAskView[];
      announce?: string;
      /** The server's clock (ms since epoch) when the list was built, so the panel can time closed cards without trusting the browser's clock. */
      serverNow?: number;
    }
  | {
      /**
       * Lucy's permission cards (issue #3932): every task whose agent has waited on a permission
       * prompt past the notice delay. Always the whole list, owner connections only, on connect and
       * on every change. `announce` is set only on the message that should make her speak.
       */
      type: 'lucyPermissionCards';
      cards: LucyPermissionCardView[];
      announce?: LucyPermissionAnnouncement;
      /** The server's clock (ms since epoch), so the panel times the buttons without trusting the browser's clock. */
      serverNow?: number;
    }
  | {
      /**
       * The monthly wisdom review (issue #4316, M4) for the dashboard banner and
       * panel: the open review, or one closed in the last week (with its result),
       * else null. Blind while open: claims and conditions only, keyed by opaque
       * item tokens. Owner connections only, on connect and on every change.
       */
      type: 'wisdomReview';
      review: WisdomReviewView | null;
    }
  | {
      /** Reply to the sender of a `wisdomReviewRate`, `wisdomReviewSubmit` or `wisdomReviewComment`. */
      type: 'wisdomReviewResult';
      ok: boolean;
      reason?: WisdomReviewRejection | 'unavailable' | 'failed';
    }
  | {
      /** Reply to the sender of an `answerAsk`: whether the answer was recorded, and if not, why. */
      type: 'operatorAskResult';
      askId: string;
      ok: boolean;
      /** `unavailable`: asks are not configured on this server. `failed`: recording the answer threw; it may be tried again. */
      reason?: AnswerRejection | 'unavailable' | 'failed';
    }
  | {
      /**
       * Reply to the sender of a `switchClaudeAccount`, correlated by
       * `requestId`. On success, `outcome` says what happened: `relaunched`
       * (restarted on `to`, resuming its conversation), `queued` (stopped and
       * waiting for a slot), `pinned` (not running; `to` applies at its next
       * launch) or `unchanged` (already on `to`). On failure, `error` is the
       * text to show and `code` is the same code the HTTP route answers.
       */
      type: 'claudeAccountSwitchResult';
      requestId: string;
      taskId: string;
      ok: boolean;
      outcome?: 'unchanged' | 'pinned' | 'relaunched' | 'queued';
      from?: string;
      to?: string;
      error?: string;
      code?: string;
    };

export type ClientMessage =
  | { type: 'respond'; agentId: string; input: string; clientMsgId?: string }
  | {
      /**
       * Delta-protocol resync escape hatch (issue #1754, Stage 1). Sent by a
       * client that cannot apply an incoming frame in order — an epoch change, a
       * `seq` gap, or a delta it is unable to apply — asking the server for a
       * fresh full snapshot at the current `(epoch, seq)` to RE-BASE its state.
       * Read-only: it triggers no state mutation, so read-only viewers may send
       * it. `haveSeq` is the client's last-known `seq` (for server observability).
       */
      type: 'requestResync';
      reason: 'seq_gap' | 'epoch_change' | 'apply_error';
      haveSeq: number;
    }
  | { type: 'respondAll'; agentIds: string[]; input: string }
  | { type: 'directReply'; agentId: string; input: string; clientMsgId?: string }
  | { type: 'navigate'; agentId: string }
  | { type: 'getNext' }
  | {
      type: 'selectionChanged';
      selectedTaskId: string | null;
      selectedSessionId: string | null;
    }
  /**
   * The dashboard reply box of `taskId` holds (or no longer holds) unsent
   * text. While it does, background close paths leave the task open.
   */
  | { type: 'composerDraft'; taskId: string; hasDraft: boolean }
  | EmptyEnterIntentRequest
  | { type: 'skip'; agentId: string }
  | { type: 'skipAll'; agentIds: string[] }
  | { type: 'snooze'; agentId: string; taskId?: string; durationMs: number; reason?: string; resumeMonitoring?: boolean; markIncomplete?: boolean }
  | { type: 'cancelSnooze'; agentId: string; taskId?: string }
  | {
      type: 'launch';
      /** Correlates the exact submitted dictation fields with the acknowledged task. */
      dictationSubmissionId?: string;
      prompt: string;
      cwd: string;
      criteria?: string;
      agentType?: AgentSelection;
      dependencies?: LaunchDependency[];
      /** Optional per-task reasoning-effort pin (#2448). Omitted ⇒ server default. */
      effort?: string;
      /** Optional per-task model pin (#2448). Omitted ⇒ agent CLI / env default. */
      model?: string;
      /** Named Claude account for a claude-code task (see docs/reference/claude-accounts.md). Omitted ⇒ registry default. */
      claudeAccount?: string;
      /** When true, create a new task even if an active duplicate exists. */
      disableDedup?: boolean;
      /** Required with disableDedup: marks the launch as an intentional duplicate. */
      metadataIntent?: TaskMetadataIntent;
      /** Explicit user-relaunch lineage; never inferred from prompt/cwd. */
      parentTaskId?: string;
      /** Optional per-run hard spend cap in USD (reactive stop once observed cost reaches this amount). */
      hardCapUsd?: number;
      /** When true, create an isolated git worktree and branch from the repo base ref on launch. */
      newWorktree?: boolean;
    }
  | {
      type: 'completeTask';
      taskId: string;
      feedback?: TaskCompletionFeedback;
      requestReflect?: boolean;
      cleanupWorktree?: boolean;
    }
  | {
      /**
       * Ask whether this task's worktrees can be removed. Read-only — runs the
       * same inspection the cleanup uses, so the completion dialog can state
       * the outcome instead of guessing it.
       */
      type: 'worktree:inspectCleanup';
      taskId: string;
    }
  | { type: 'setTaskFeedback'; taskId: string; feedback: TaskCompletionFeedback }
  | { type: 'requestTaskReflect'; taskId: string; direction: 'up' | 'down' }
  | { type: 'requestTaskSnapshotReflect'; taskId: string; hint?: string }
  | { type: 'relaunch'; taskId: string; prompt: string; agentType?: AgentSelection; dependencies?: LaunchDependency[] }
  | { type: 'cancelTask'; taskId: string }
  | { type: 'batchAbortTasks'; taskIds: string[]; reason?: string }
  | { type: 'reopenTask'; taskId: string }
  | { type: 'dismissAgentSignal'; taskId: string }
  | { type: 'markTaskIncomplete'; taskId: string; reason?: string; holdDurationMs?: number }
  | { type: 'clearCompletionHold'; taskId: string }
  /** Veto a pending hung-task reap: extend its grace deadline (RFC rfc-reap-grace-warning.md). */
  | { type: 'keepTaskAlive'; taskId: string }
  | { type: 'deleteTask'; taskId: string }
  | { type: 'renameTask'; taskId: string; name: string }
  | { type: 'setTaskPriority'; taskId: string; priority: TaskPriorityUpdate }
  | { type: 'stop'; agentId: string }
  | { type: 'reflect' }
  | { type: 'listPlaybooks'; cwd: string }
  | LaunchPlaybookClientMessage
  | { type: 'telemetry'; events: TelemetryEvent[] }
  | {
      type: 'setProjectConfig';
      project: string;
      config: Omit<
        Partial<ProjectConfig>,
        'dailyPrLimit' | 'budgetWarnUsd' | 'zeroDrainIssueLimit' | 'notes'
      > & {
        dailyPrLimit?: number | null;
        budgetWarnUsd?: number | null;
        zeroDrainIssueLimit?: number | null;
        notes?: string | null;
      };
    }
  | { type: 'clearCompleted'; includeTerminated?: boolean; projectId?: string }
  | { type: 'ackTerminatedTask'; taskId: string }
  | { type: 'achievement:reset' }
  | { type: 'achievement:setEnabled'; enabled: boolean }
  | { type: 'permissionChoice'; agentId: string; keystroke: string; permissionRequest: PermissionRequestBinding }
  | { type: 'rearmCircuitBreaker'; name: string }
  | {
      type: 'findingFeedback';
      agentId: string;
      anomalyType: AnomalyType;
      explanation: string;
      verdict: 'false_positive';
      userReason?: string;
    }
  | {
      type: 'missedFinding';
      agentId: string;
      userReason: string;
      suspectedType?: AnomalyType;
    }
  | { type: 'workspace:getView'; projectId: string }
  | { type: 'workspace:getCleanupDetail'; projectId: string; worktreePath: string }
  | {
      type: 'workspace:cleanupCandidate';
      projectId: string;
      worktreePath: string;
      branch?: string;
      repoPath?: string;
      deleteBranch?: boolean;
      riskAccepted?: boolean;
      discardDirtyState?: boolean;
      /** Explicit second confirmation for main/master/develop/dev branches. */
      confirmProtectedBranch?: boolean;
      reviewFingerprint?: string;
    }
  | { type: 'workspace:bulkSafeCleanup'; projectId: string }
  | { type: 'workspace:runCleanupDiagnostic'; projectId: string; worktreePath: string; reviewFingerprint: string }
  | { type: 'workspace:sweep' }
  | { type: 'workspace:requestSweepReport'; runId: string }
  | { type: 'workspace:bulkRemoveProbablySafe'; rows: WorkspaceBulkRemoveRow[] }
  /**
   * The operator answers a `kookr ask` question in Lucy's panel: exactly one of
   * a button (`optionIndex`), typed text, or `decline` ("Don't answer": the task is
   * told to decide by itself). Owner connections only.
   */
  | { type: 'answerAsk'; askId: string; optionIndex?: number; text?: string; decline?: true }
  /** The operator rates one item of the monthly wisdom review in the dashboard. Owner connections only. */
  | { type: 'wisdomReviewRate'; item: string; rating: WisdomRating }
  /** The operator submits the wisdom review from the dashboard, with an optional comment. Owner connections only. */
  | { type: 'wisdomReviewSubmit'; comment?: string }
  /** The operator saves a comment on the wisdom review. Owner connections only. */
  | { type: 'wisdomReviewComment'; comment: string }
  /**
   * Move a claude-code task to another named Claude account, from the task's
   * account badge or the usage-limit banner. Same command as
   * `POST /api/tasks/:id/claude-account`, which `kookr account switch` uses;
   * that route needs the supervisor token, while this one needs an owner
   * connection. Replied to with `claudeAccountSwitchResult`.
   */
  | { type: 'switchClaudeAccount'; requestId: string; taskId: string; account: string };

export const SERVER_MESSAGE_TYPES = [
  'snapshot',
  'delta',
  'lucy_launch',
  'lucy_says',
  'lucy_action',
  'update',
  'alert',
  'githubUpdate',
  'playbooks',
  'suggestion',
  'projectSummaries',
  'coordinator.snapshot',
  'observed.snapshot',
  'dashboardSelection',
  'emptyEnterDecision',
  'contributionWarning',
  'achievement:unlocked',
  'achievement:reset:ack',
  'quotaStatus',
  'resourceStatus',
  'fleetVitals',
  'circuitBreakerStatus',
  'schedules',
  'scheduleFired',
  'workspaceView',
  'workspaceCleanupDetail',
  'worktreeCleanupVerdicts',
  'workspaceSweepProgress',
  'workspaceBulkRemoveProgress',
  'workspaceSweepComplete',
  'workspaceSweepBusy',
  'workspaceSweepReport',
  'diagnosticReport',
  'ossAttempts',
  'wsBackpressureNotice',
  'dictationLaunchResult',
  'deployLifecycle',
  'operatorAsks',
  'operatorAskResult',
  'wisdomReview',
  'wisdomReviewResult',
  'lucyPermissionCards',
  'claudeAccountSwitchResult',
] as const satisfies readonly ServerMessage['type'][];

/** Upper bound on task IDs accepted by one batch-abort request (issue #1325). */
export const MAX_BATCH_ABORT_TASKS = 500;

export const CLIENT_MESSAGE_TYPES = [
  'respond',
  'requestResync',
  'respondAll',
  'directReply',
  'navigate',
  'getNext',
  'selectionChanged',
  'composerDraft',
  'emptyEnterIntent',
  'skip',
  'skipAll',
  'snooze',
  'cancelSnooze',
  'launch',
  'completeTask',
  'setTaskFeedback',
  'requestTaskReflect',
  'requestTaskSnapshotReflect',
  'relaunch',
  'cancelTask',
  'batchAbortTasks',
  'reopenTask',
  'dismissAgentSignal',
  'markTaskIncomplete',
  'clearCompletionHold',
  'keepTaskAlive',
  'deleteTask',
  'renameTask',
  'setTaskPriority',
  'stop',
  'reflect',
  'listPlaybooks',
  'launchPlaybook',
  'telemetry',
  'setProjectConfig',
  'clearCompleted',
  'ackTerminatedTask',
  'achievement:reset',
  'achievement:setEnabled',
  'permissionChoice',
  'rearmCircuitBreaker',
  'findingFeedback',
  'missedFinding',
  'workspace:getView',
  'workspace:getCleanupDetail',
  'workspace:cleanupCandidate',
  'workspace:bulkSafeCleanup',
  'workspace:runCleanupDiagnostic',
  'workspace:sweep',
  'workspace:requestSweepReport',
  'workspace:bulkRemoveProbablySafe',
  'worktree:inspectCleanup',
  'answerAsk',
  'wisdomReviewRate',
  'wisdomReviewSubmit',
  'wisdomReviewComment',
  'switchClaudeAccount',
] as const satisfies readonly ClientMessage['type'][];

type _MissingServerMessageType = Exclude<ServerMessage['type'], (typeof SERVER_MESSAGE_TYPES)[number]>;
type _ExtraServerMessageType = Exclude<(typeof SERVER_MESSAGE_TYPES)[number], ServerMessage['type']>;
type _MissingClientMessageType = Exclude<ClientMessage['type'], (typeof CLIENT_MESSAGE_TYPES)[number]>;
type _ExtraClientMessageType = Exclude<(typeof CLIENT_MESSAGE_TYPES)[number], ClientMessage['type']>;

const _serverMessageTypesExhaustive: _MissingServerMessageType extends never ? true : never = true;
const _serverMessageTypesOnlyKnown: _ExtraServerMessageType extends never ? true : never = true;
const _clientMessageTypesExhaustive: _MissingClientMessageType extends never ? true : never = true;
const _clientMessageTypesOnlyKnown: _ExtraClientMessageType extends never ? true : never = true;
void _serverMessageTypesExhaustive;
void _serverMessageTypesOnlyKnown;
void _clientMessageTypesExhaustive;
void _clientMessageTypesOnlyKnown;
