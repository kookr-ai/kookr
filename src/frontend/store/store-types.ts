import type { STTLanguage } from './stt-language.js';
import type {
  AgentState,
  AnomalySeverity,
  AvailableAgentType,
  BuildInfo,
  CircuitBreakerSnapshot,
  GitHubIssueState,
  GitHubPRState,
  GitHubStateChange,
  Playbook,
  ProjectSummary,
  QuickAction,
  QuotaStatus,
  ScheduleListResponse,
  ScheduleResponse,
  ScheduleStatusSnapshot,
  AgentType,
  AgentSelection,
  CleanupCandidateDetail,
  CleanupDiagnosticLaunch,
  WorkspaceView,
  CleanupResultSummary,
  FleetVitalsHistoryPoint,
  FleetVitalsSample,
  SystemResourceStatus,
  CollaborationCapabilities,
  CoordinatorSnapshotState,
  DrainStatusSnapshot,
  SafeModeStatusSnapshot,
  LaunchDependency,
  CheckoutMissingPlaybooks,
  SkillDiscoveryStateSnapshot,
  ServerMessage,
  SweepReport,
  WorkspaceBulkRemoveProgressMessage,
  WorkspaceSweepProgressMessage,
  WorkspaceSweepProgressSnapshot,
  TaskRelation,
  PlaybookSourceIdentity,
} from '../../shared/protocol.js';
import type { ObservedActivitySnapshot } from '../../shared/contracts/observed-activity.js';
import type {
  ProjectSidebarCatalogEntry,
  ProjectSidebarPrefs,
  ProjectSidebarRow,
} from './project-sidebar-prefs.js';
import type {
  ContributionAttempt,
  IssueCheckError,
  OssAttemptsSnapshot,
  HostCapability,
} from '../../shared/contracts/messages.js';
import type { WorktreeCleanupVerdict } from '../../shared/contracts/worktree-cleanup-verdict.js';

export type AlertSeverity = 'error' | 'info';

export interface Alert {
  agentId: string;
  summary: string;
  details?: string;
  severity: AlertSeverity;
  timestamp: Date;
}

export const SEVERITY_ORDER: Record<AnomalySeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export interface RelaunchTask {
  /** Original task that this user-initiated launch retries. */
  sourceTaskId: string;
  prompt: string;
  cwd: string;
  criteria?: string;
  agentType?: AgentType;
  playbookId?: string;
  playbookParameterValues?: Record<string, string>;
  /**
   * Exact playbook resource the source task executed. Carried so the relaunch
   * form reselects that resource instead of the current same-id precedence
   * winner (issue #2892). Absent on legacy tasks launched before identity
   * tracking — the picker then falls back to id-only matching.
   */
  playbookSource?: PlaybookSourceIdentity;
}

export interface SentOverlay {
  agentName: string;
}

export interface ResponseSuggestion {
  agentId: string;
  suggestions: string[];
  quickActions: QuickAction[];
}

export interface TaskGitHub {
  taskId: string;
  prs: GitHubPRState[];
  issues: GitHubIssueState[];
  changes: GitHubStateChange[];
}

export type LeftPane = 'activity' | 'github' | 'changes';
export type NarrowTab = 'activity' | 'terminal' | 'github' | 'changes';
export type FocusZone = 'terminal' | 'response-input' | 'none';

export interface AchievementToast {
  id: string;
  name: string;
  emoji: string;
  description: string;
  unlockedAt: string;
  timestamp: number;
}

export interface SweepProgressState extends WorkspaceSweepProgressSnapshot {
  projectStatuses: Record<string, WorkspaceSweepProgressMessage['status']>;
}

/** Live cursor for a Probably-safe bulk reclaim (RFC PR 3). */
export interface BulkRemoveProgressState {
  runId: string;
  index: number;
  total: number;
  projectId: string;
  worktreePath: string;
  status: WorkspaceBulkRemoveProgressMessage['status'];
  /** Accumulated per-row outcome counts derived client-side. */
  done: number;
  skipped: number;
}

export interface TransportSessionSlice {
  agents: AgentState[];
  agentsHydrated: boolean;
  connected: boolean;
  /**
   * Epoch-ms timestamp of the last valid inbound WebSocket message, or `null`
   * before any has arrived. Advanced only by well-formed, typed messages
   * (malformed frames are dropped before this is written), so ConnectionBanner
   * can surface a coarse "last update Xm ago" freshness state — distinguishing a
   * quiet-but-healthy stream from one that is silently stalled (#2803). Sticky
   * across a disconnect so the reconnect banner can report how stale the data is.
   */
  lastInboundAt: number | null;
  /**
   * True while a production redeploy is in flight (dashboard Deploy button or
   * `/api/deploy/status` reported `deploying`). Sticky across the intentional
   * WS blackout (sessionStorage deploy-window, #1982) so ConnectionBanner can
   * show redeploy copy instead of an incident-style reconnect warning. Cleared
   * when a new buildInfo commit arrives after reconnect, on deploy-window TTL
   * expiry, or when deploy fails before the blackout.
   */
  deploying: boolean;
  terminalOutput: Record<string, string>;
  serverCwd: string;
  availableAgentTypes: AvailableAgentType[];
  defaultAgentType: AgentSelection;
  /**
   * Server-managed round-robin rotation cursor (`settings.roundRobinIndex`).
   * Seeded from GET /api/settings and refreshed from GET /api/grok-auth-status
   * when the Launch dialog preflight runs.
   */
  roundRobinIndex: number;
  /**
   * Live `settings.quotaHeadroomThreshold` (0–100). Launch dialog copy uses
   * this with the same evaluator as server admission; 0 disables the warning
   * because the server gate is also off. Default 90 until settings hydrate.
   */
  quotaHeadroomThreshold: number;
  buildInfo: BuildInfo | null;
  serverStartedAt: string | null;
  playbooks: Playbook[];
  playbooksLoading: boolean;
  playbooksLastFetchedAt: number;
  playbooksLastFetchedCwd: string;
  /**
   * Host-capability state from the most recent `playbooks` message. Empty when
   * no discovered playbook gates a parameter, or when probes returned unknown.
   * Drives capability-gated parameter rendering in the launch form.
   */
  hostCapabilities: Partial<Record<LaunchDependency, HostCapability>>;
  /**
   * Project playbooks on the remote default branch that the listed checkout
   * lacks, from the most recent `playbooks` message (#3764). Null when none are
   * missing or the server check failed open.
   */
  playbooksCheckoutMissing: CheckoutMissingPlaybooks | null;
  sttUrl: string;
  /** Pocket TTS HTTP base URL when configured server-side. Empty string when unset. Gates the speak-finding feature in the UI. */
  ttsUrl: string;
  speechCapabilities: CollaborationCapabilities | null;
  activeSTTInputId: string | null;
  sttLanguage: STTLanguage;
  totalSpendUsd: number;
  /**
   * Server-configured concurrency cap (settings.maxActiveTasks). 0 = unknown
   * (no snapshot has carried it yet). Sticky: once set, snapshots that omit
   * the field don't reset it, since most broadcast sites don't thread the
   * getter through.
   */
  maxActiveTasks: number;
  /** Current server process is launching agents with permission prompts bypassed. */
  bypassAllPermissions: boolean;
  /** Current operator drain mode. While draining, new launches and schedule fires are paused. */
  drainStatus: DrainStatusSnapshot;
  /**
   * Automation kill-switch / SAFE MODE (issue #1710). Sticky: high-frequency
   * snapshots that omit the field leave the last-known value in place.
   */
  safeMode: SafeModeStatusSnapshot;
  coordinator: CoordinatorSnapshotState | null;
  dashboardSelection: {
    selectedTaskId: string | null;
    selectedSessionId: string | null;
    selectionVersion: number;
  };
  /**
   * Active typed task-relation graph (#599) projected onto the most recent
   * snapshot (#601). Sticky: snapshots that omit the field don't reset the
   * cache, because high-frequency event-pipeline broadcasts don't carry it.
   * Snapshots that ship an empty array WILL clear the cache — that's how the
   * client learns about deletions, which hard-drop relations without a
   * lifecycle transition.
   */
  taskRelations: TaskRelation[];
  /**
   * Dashboard task-list filter rooted in a relation graph (#601 UX). `chain`
   * scopes the task list to `computeChainMembership(rootTaskId)`; `children`
   * scopes it to `computeDescendants(rootTaskId)`. `off` disables the filter.
   * The hide-completed-descendants checkbox is *local* to the related-tasks
   * section and lives in component state, not here.
   */
  relationFilter: { mode: 'off' | 'chain' | 'children'; rootTaskId: string | null };
  setRelationFilter: (filter: { mode: 'off' | 'chain' | 'children'; rootTaskId: string | null }) => void;

  handleSnapshot: (
    agents: AgentState[],
    serverCwd?: string,
    build?: BuildInfo,
    serverStartedAt?: string,
    sttEnabled?: boolean,
    sttUrl?: string,
    totalSpendUsd?: number,
    achievements?: Record<string, string>,
    availableAgentTypes?: AvailableAgentType[],
    defaultAgentType?: AgentSelection,
    workspaceEnabled?: boolean,
    sweepRunning?: boolean,
    maxActiveTasks?: number,
    speechCapabilities?: CollaborationCapabilities,
    coordinator?: CoordinatorSnapshotState,
    ttsUrl?: string,
    bypassAllPermissions?: boolean,
    drainStatus?: DrainStatusSnapshot,
    sweepProgress?: WorkspaceSweepProgressSnapshot,
  ) => void;
  handleUpdate: (agentId: string, state: AgentState) => void;
  /**
   * Apply a Stage-2 coalesced delta (issue #1754): upsert/remove agents by
   * `"agentId:taskId"` key, sticky-replace `taskRelations` when present, and
   * shallow-merge whole-world aggregates.
   */
  handleDelta: (delta: {
    agents?: { upserts: AgentState[]; removed: string[] };
    taskRelations?: TaskRelation[];
    aggregates?: {
      totalSpendUsd?: number;
      maxActiveTasks?: number;
      drainStatus?: DrainStatusSnapshot;
      coordinator?: CoordinatorSnapshotState | null;
      achievements?: Record<string, string>;
      achievementCounters?: AchievementCountersState;
      achievementStreak?: { lastActiveDate: string | null; currentStreak: number };
      bypassAllPermissions?: boolean;
    };
  }) => void;
  handlePlaybooks: (
    playbooks: Playbook[],
    cwd: string,
    capabilities?: Partial<Record<LaunchDependency, HostCapability>>,
    checkoutMissing?: CheckoutMissingPlaybooks,
  ) => void;
  setConnected: (connected: boolean) => void;
  /**
   * Record that a valid inbound WebSocket message was just received, stamping
   * `lastInboundAt`. Called from the transport layer only after a frame parses
   * to a typed object, so malformed input never refreshes freshness (#2803).
   */
  recordInboundReceived: (at?: number) => void;
  /**
   * Mark a production redeploy as in-flight. When `preDeployCommit` is provided
   * it is persisted with the sticky intent so completion can be detected after
   * a page remount (compare against the next non-matching buildInfo).
   */
  setDeploying: (deploying: boolean, preDeployCommit?: string | null) => void;
  handleDashboardSelection: (selection: {
    selectedTaskId: string | null;
    selectedSessionId: string | null;
    selectionVersion: number;
  }) => void;
  setTerminalOutput: (agentId: string, output: string) => void;
  setPlaybooksLoading: (loading: boolean) => void;
  setActiveSTTInput: (id: string | null) => void;
  setSTTLanguage: (language: STTLanguage) => void;
}

export interface TriageNavigationSlice {
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  alerts: Alert[];
  relaunchTask: RelaunchTask | null;
  sentOverlay: SentOverlay | null;
  githubState: Record<string, TaskGitHub>;
  leftPane: LeftPane;
  narrowTab: NarrowTab;
  detailPaneMode: DetailPaneMode;
  terminalFocusMode: boolean;
  suggestions: Record<string, ResponseSuggestion>;
  focusZone: FocusZone;
  respondAllAgentIds: string[] | null;
  shortcutsArmed: boolean;

  handleAlert: (agentId: string, summary: string, severity?: AlertSeverity, details?: string) => void;
  handleSuggestion: (agentId: string, suggestions: string[], quickActions: QuickAction[]) => void;
  clearSuggestion: (agentId: string) => void;
  handleGitHubUpdate: (taskId: string, prs: GitHubPRState[], issues: GitHubIssueState[], changes: GitHubStateChange[]) => void;
  selectAgent: (agentId: string | null, taskId?: string | null) => void;
  nextBottleneck: () => void;
  nextTask: () => void;
  selectNextTaskAfterCompletion: (completedAgentId: string, completedTaskId: string | null) => void;
  advanceEmptyEnter: () => void;
  previousTask: () => void;
  snoozeAgent: (agentId: string, durationMs: number) => void;
  dismissAlert: (index: number) => void;
  setRelaunchTask: (task: RelaunchTask) => void;
  clearRelaunchTask: () => void;
  showSentOverlay: (agentName: string) => void;
  clearSentOverlay: () => void;
  setLeftPane: (pane: LeftPane) => void;
  setNarrowTab: (tab: NarrowTab) => void;
  setDetailPaneMode: (mode: DetailPaneMode) => void;
  setTerminalFocusMode: (enabled: boolean) => void;
  toggleTerminalFocusMode: () => void;
  setFocusZone: (zone: FocusZone) => void;
  setRespondAllAgentIds: (agentIds: string[] | null) => void;
  armShortcuts: () => void;
}

/**
 * Layout of the task reading pane (#3561 slice 4a).
 * - `tabs` (default): one pane at a time, chosen by `narrowTab` (Conversation, Terminal, GitHub).
 * - `split`: Split view, the conversation and the terminal side by side (wide screens only).
 * - `right`: terminal focus, the terminal alone without the tab bar.
 */
export type DetailPaneMode = 'tabs' | 'split' | 'right';

export type DiscoveryStatus = SkillDiscoveryStateSnapshot;

export interface ProjectSidebarSlice {
  selectedProject: string | null;
  projectSidebarVisible: boolean;
  projectSummaries: ProjectSummary[];
  visibleProjectSummaries: ProjectSummary[];
  projectSidebarRows: ProjectSidebarRow[];
  projectSidebarPrefs: ProjectSidebarPrefs;
  projectSidebarCatalog: Record<string, ProjectSidebarCatalogEntry>;
  projectSidebarError: string | null;
  projectSidebarServerHydrated: boolean;
  projectSummariesHydrated: boolean;
  discoveryStatus: DiscoveryStatus | null;
  discoveryBusy: boolean;
  trackOssError: string | null;
  trackOssBusy: boolean;
  untrackOssError: string | null;
  untrackOssBusy: boolean;

  selectProject: (project: string | null, options?: { source?: 'manual' | 'auto-advance' }) => void;
  toggleProjectSidebar: () => void;
  /** Resolves true once the server's sidebar state is applied, false when the fetch or its payload failed. */
  hydrateProjectSidebarFromServer: () => Promise<boolean>;
  handleProjectSummaries: (projects: ProjectSummary[]) => void;
  pinProjectToTop: (project: string) => void;
  unpinSidebarProject: (project: string) => void;
  hideSidebarProject: (project: string) => void;
  showSidebarProject: (project: string) => void;
  reorderSidebarProject: (project: string, targetPinned: boolean, targetProject: string | null, position: 'before' | 'after') => void;
  resetProjectSidebar: () => void;
  clearProjectSidebarError: () => void;
  fetchDiscoveryStatus: () => Promise<void>;
  rescanSkills: () => Promise<void>;
  trackOssProject: (repo: string) => Promise<{ ok: boolean; error?: string }>;
  clearTrackOssError: () => void;
  untrackOssProject: (repo: string) => Promise<{ ok: boolean; error?: string }>;
  clearUntrackOssError: () => void;
}

export interface DiagnosticFinding {
  checkId: string;
  title: string;
  description: string;
  severity: 'warning' | 'critical';
  observed: number;
  threshold: number;
  scope: string;
}

export interface DiagnosticReport {
  timestamp: number;
  findings: DiagnosticFinding[];
}

export interface AchievementCountersState {
  repeated_error_resolutions: number;
  permission_blocked_resolutions: number;
  merge_conflict_resolutions: number;
  api_error_resolutions: number;
  needs_input_resolutions: number;
  session_start_total: number;
}

export interface AchievementStreakState {
  lastActiveDate: string | null;
  currentStreak: number;
}

export interface AchievementsSystemSlice {
  achievements: Record<string, string>;
  achievementCounters: AchievementCountersState;
  achievementStreak: AchievementStreakState;
  achievementToasts: AchievementToast[];
  achievementsEnabled: boolean;
  showAchievements: boolean;
  quotaStatus: QuotaStatus | null;
  circuitBreakers: CircuitBreakerSnapshot[];
  diagnosticReport: DiagnosticReport | null;
  schedules: ScheduleResponse[];
  scheduleRevision: number;
  scheduleStatus: ScheduleStatusSnapshot | null;

  handleAchievementUnlocked: (toast: AchievementToast) => void;
  dismissAchievementToast: (id: string) => void;
  setAchievementsEnabled: (enabled: boolean) => void;
  toggleAchievementsPanel: () => void;
  handleQuotaStatus: (quota: QuotaStatus) => void;
  handleCircuitBreakerStatus: (breakers: CircuitBreakerSnapshot[]) => void;
  handleDiagnosticReport: (report: DiagnosticReport) => void;
  handleSchedules: (payload: ScheduleListResponse) => void;
  /** Forget the last schedule revision: the next payload is accepted whatever its revision (new connection or server boot). */
  resetScheduleRevision: () => void;
}

export interface WorkspaceSlice {
  workspaceEnabled: boolean;
  workspaceView: WorkspaceView | null;
  workspaceLoading: boolean;
  workspaceError: string | null;
  workspaceCleanupDetail: CleanupCandidateDetail | null;
  workspaceCleanupDetailLoading: boolean;
  workspaceCleanupDetailError: string | null;
  /** True while a cross-project sweep is running on the server. */
  sweepRunning: boolean;
  /** Live progress cursor for the current cross-project sweep. */
  sweepProgress: SweepProgressState | null;
  /** Disk-aware diagnosis report from the last completed sweep (PR 2). */
  sweepReport: SweepReport | null;
  /** Whether the Sweep Report panel is open (re-openable for the run's lifetime). */
  sweepReportOpen: boolean;
  /**
   * runId of the last completed sweep on the server, from the reconnect
   * snapshot. Lets a freshly-loaded client offer to reconstruct the report
   * from the ledger even when the live `sweepReport` was lost.
   */
  lastSweepRunId: string | null;
  /** True while a Probably-safe bulk reclaim is running (RFC PR 3). */
  bulkRemoveRunning: boolean;
  /** Live cursor for the current bulk reclaim. */
  bulkRemoveProgress: BulkRemoveProgressState | null;

  handleWorkspaceView: (
    view: WorkspaceView,
    error?: string,
    cleanupResult?: CleanupResultSummary,
    cleanupResults?: CleanupResultSummary[],
    diagnosticLaunch?: CleanupDiagnosticLaunch,
  ) => void;
  handleWorkspaceCleanupDetail: (worktreePath: string, detail?: CleanupCandidateDetail, error?: string) => void;
  setWorkspaceLoading: (loading: boolean) => void;
  setWorkspaceCleanupDetailLoading: (loading: boolean) => void;
  setWorkspaceError: (error: string | null) => void;
  clearWorkspaceCleanupDetail: () => void;
  clearWorkspaceView: () => void;
  setSweepRunning: (running: boolean) => void;
  handleSweepProgress: (progress: WorkspaceSweepProgressMessage) => void;
  handleSweepComplete: (result: {
    runId: string;
    startedAt: string;
    finishedAt: string;
    projects: Array<
      | { kind: 'ok'; projectId: string; summaries: CleanupResultSummary[]; elapsedMs: number }
      | { kind: 'skipped'; projectId: string; reason: 'repo_path_unresolved' }
      | { kind: 'skipped'; projectId: string; reason: 'workspace_unavailable'; missingDeps: string[] }
      | { kind: 'failed'; projectId: string; code: 'timeout' | 'error'; message: string; elapsedMs: number }
    >;
    report?: SweepReport;
  }) => void;
  handleSweepBusy: (payload: { holderPid: number; heldSince: string }) => void;
  /** Reconstructed-report response (reconnect-after-completion). */
  handleSweepReport: (payload: { runId: string; report?: SweepReport }) => void;
  /** Reconnect snapshot pointer to the last completed sweep. */
  setLastSweepRunId: (runId: string | null) => void;
  /** Open / close the re-openable Sweep Report panel. */
  openSweepReport: () => void;
  closeSweepReport: () => void;
  /** Optimistically mark a bulk reclaim as started when the client sends it. */
  startBulkRemove: () => void;
  /** End the bulk reclaim locally: its request was not sent or the connection was lost. */
  cancelBulkRemove: () => void;
  /**
   * Fold a `workspaceBulkRemoveProgress` broadcast into the cursor. A `done`
   * row is dropped from the in-memory report (and its bucket recount) so the
   * Probably-safe list shrinks live; the run ends when the last row settles.
   */
  handleBulkRemoveProgress: (msg: WorkspaceBulkRemoveProgressMessage) => void;
}

export interface OssAttemptsSlice {
  ossAttempts: ContributionAttempt[];
  ossRegistryActiveRepos: string[];
  ossLastRefreshAt: string | null;
  ossShowView: boolean;
  ossRefreshLoading: boolean;
  ossRefreshError: string | null;
  ossTruncatedRepos: string[];
  /**
   * PR-granular issue-state fetch failures from the most recent refresh,
   * sourced from `store.lastRefreshIssueCheckErrors` via the snapshot.
   * Populated for every refresh path (manual button, startup refresh, future
   * timer) — not only the manual path — so the dashboard warning banner
   * closes the silent-degradation gap flagged in round-3 critic review.
   */
  ossLastRefreshIssueCheckErrors: IssueCheckError[];

  handleOssAttempts: (snapshot: OssAttemptsSnapshot) => void;
  toggleOssView: () => void;
  closeOssView: () => void;
  refreshOssAttempts: () => Promise<void>;
  fetchOssAttempts: () => Promise<void>;
}

/**
 * Slim projection of `GET /api/health.prodSmokeTick` for status-bar pills (#2037).
 * Full server shape lives on `ProdSmokeTickHealthSnapshot`; the dashboard only
 * needs the failing-streak fields for the compact pill.
 */
export interface ProdSmokeTickStatus {
  consecutiveFailures: number;
  status?: 'ok' | 'alert' | 'unknown';
  failingChecks?: string[];
  generatedAt?: string;
  firstFailedAt?: string;
}

/**
 * Slim projection of `GET /api/health.resourceWatchdog` for status-bar pills (#2037).
 */
export interface ResourceWatchdogStatus {
  enabled: boolean;
  lastDecision?: string | null;
  pressureWhileDisabled?: boolean;
  pressureWhileDisabledReason?: string | null;
}

/**
 * Slim projection of `GET /api/health.capacity` for the FAA residual status-bar
 * pill (issue #2082). Only the chronic finishedAwaitingAck count + oldest age
 * are needed for threshold + label.
 */
export interface CapacityResidualStatus {
  finishedAwaitingAck: number;
  oldestFinishedAwaitingAckAgeMs: number | null;
}

/**
 * Per-repo row from `GET /api/health.pipelineStarvation` (pipeline-starvation.v1).
 * Dashboard keeps the fields the Diagnostics card and CLI already surface.
 */
export interface PipelineStarvationRepoStatus {
  repo: string;
  consecutiveBlockedEmpty: number;
  effectiveScoutCooldownMs: number;
  lastBlockedEmptyAt?: string | null;
  lastSpawnSkipReason?: string | null;
  lastStarvationScoutTaskId?: string | null;
  lastStarvationScoutAt?: string | null;
  lastStarvationAlertAt?: string | null;
  lastBatchKickAt?: string | null;
  updatedAt?: string;
}

/** Invent-class mix from queue-feeder ledger (issue #2358). */
export interface InventPriorityClassStatus {
  product: number;
  micro: number;
  other: number;
  windowHours: number;
}

/**
 * Slim projection of `GET /api/health.pipelineStarvation` for the Diagnostics
 * panel (issue #2259). Full health block is retained so elevated rows can be
 * filtered client-side without a second request.
 */
export interface PipelineStarvationStatus {
  schemaVersion: 'pipeline-starvation.v1';
  repos: Record<string, PipelineStarvationRepoStatus>;
  inventByPriorityClass?: InventPriorityClassStatus;
}

/**
 * Per-dependency rollup from `GET /api/health.launchDependencies` for the
 * status-bar deps pill (issue #2364). Omits affectedTaskIds — tooltip only
 * needs names, counts, and categories.
 */
export interface LaunchDependencyStatusRow {
  dependency: string;
  degradedTaskCount: number;
  categories: string[];
}

export interface ParkedLaunchDependencyStatusRow {
  dependency: string;
  taskCount: number;
  reasons: string[];
}

/**
 * Slim projection of `GET /api/health.launchDependencies` for the status-bar
 * warn pill (issue #2364). The pill is elevated when confirmed dependency
 * degradation or parked launch work is present; the poll may still store a
 * zeroed projection when the block is present.
 *
 * `totalDegradedTasks` conflates confirmed degradation with unknown
 * (probe-unavailable) findings. When the server exposes the split (issue
 * #3153), `totalConfirmedDegradedTasks` / `totalUnknownTasks` carry it — each
 * is omitted by the builder when its count is zero, so an older server (or a
 * fleet with no findings) leaves both undefined and the pill falls back to the
 * conflated total.
 */
export interface LaunchDependenciesStatus {
  totalDegradedTasks: number;
  totalConfirmedDegradedTasks?: number;
  totalUnknownTasks?: number;
  totalFindings?: number;
  dependencies: LaunchDependencyStatusRow[];
  parkedTaskCount?: number;
  parkedByDependency?: ParkedLaunchDependencyStatusRow[];
}

/**
 * One fail-closed paused schedule from `GET /api/health.schedules`
 * (issue #2432). Tooltip lists name + consecutive-failure count; the pill
 * itself is just a count.
 */
export interface PausedScheduleStatusRow {
  id: string;
  name: string;
  consecutiveFailures: number;
}

/**
 * Slim projection of `GET /api/health.schedules` for the status-bar paused
 * schedules pill (issue #2432). Elevated-only when
 * `schedulesPausedByFailure.length >= 1`; an empty array is a valid
 * "none paused" projection when the block is present.
 */
export interface PausedSchedulesStatus {
  schedulesPausedByFailure: PausedScheduleStatusRow[];
}

/**
 * Slim projection of `GET /api/health.timerHealth` for the status-bar
 * overdue-timer pill (issue #2643). `overdue` is the summary count; the
 * oldest loop name is optional so a four-field health summary (#2636) or a
 * full `loops[]` snapshot can both feed the chip. Null `oldestName` still
 * shows the count. The pill hides when this projection is null (block
 * missing) or `overdue === 0`.
 */
export interface TimerHealthStatus {
  overdue: number;
  oldestName: string | null;
}

/**
 * Slim projection of `GET /api/health.taskNamer` (issue #3616). `silent` is the
 * server's verdict: every LLM naming attempt has failed across at least
 * `thresholdMs`. Null when the block is absent (old server), so nothing shows.
 */
export interface TaskNamerStatus {
  silent: boolean;
  thresholdMs: number;
  /** Epoch ms of the first and latest failure since the last success. */
  failingSinceMs: number | null;
  lastFailureAtMs: number | null;
  lastSuccessAtMs: number | null;
  failedAttempts: number;
}

/**
 * One optional agent (codex-cli, grok-build, agy-cli, opencode) that failed
 * its binary preflight, from `GET /api/health.agentAvailability`. Kookr keeps
 * re-probing it and lists it again by itself once the binary responds.
 */
export interface UnavailableAgentStatus {
  agentType: string;
  /** Why the last probe failed, e.g. `binary "agy" timed out responding to probe`. */
  reason: string;
  /** `not-found`, `not-executable`, `timeout`, `failed` or `refused`, when known. */
  cause: string | null;
  /** Epoch ms of the failed startup probe. */
  unavailableSinceMs: number | null;
  /** Epoch ms of the next automatic re-check. */
  nextCheckAtMs: number | null;
}

/** Decision-bucket counts from `GET /api/health.lessonYield` (lesson-yield.v2). */
export interface LessonYieldBucketCounts {
  wroteLesson: number;
  explicitSkip: number;
  searchOnly: number;
  noKbActivity: number;
}

/**
 * Slim projection of `GET /api/health.lessonYield` for the Diagnostics card
 * (issue #2395). Mirrors the always-on `kookr status` gauge (issue #2305) —
 * yield rate, decided/completed denominator, and decision buckets — without
 * the heavy `byCompletionPath` tree.
 */
export interface LessonYieldStatus {
  windowDays: number;
  yieldRate: number;
  decided: number;
  completedInWindow: number;
  buckets: LessonYieldBucketCounts;
}

/**
 * Slim projection of `GET /api/health.controlPlane` (issue #2798) preserved
 * client-side so parity and freshness checks fail closed when `/api/health` is
 * degraded, serving a last-good snapshot, or unavailable.
 */
export interface ControlPlaneHealthStatus {
  collectionStatus: 'ok' | 'degraded' | 'unavailable';
  source: 'live' | 'last-good' | 'unavailable';
  lastGoodAt: string | null;
  lastGoodAgeMs: number | null;
  timedOutComponents: string[];
  erroredComponents: string[];
}

export type QuotaPollerState =
  | 'idle'
  | 'polling'
  | 'healthy'
  | 'backoff'
  | 'auth_failed'
  | 'disabled';

/**
 * Slim projection of `GET /api/health.quotaPoller` (issue #3312) matching
 * server `QuotaPollerHealthSnapshot` so the System indicator mirrors the
 * server's health rollup when quota polling enters backoff, auth failure, or
 * records errors.
 */
export interface QuotaPollerHealthView {
  state: QuotaPollerState;
  lastError: string | null;
  currentIntervalMs: number;
  consecutiveFailures: number;
}

export interface OpsHealthPayload {
  prodSmokeTick?: ProdSmokeTickStatus | null;
  resourceWatchdog?: ResourceWatchdogStatus | null;
  capacityResidual?: CapacityResidualStatus | null;
  pipelineStarvation?: PipelineStarvationStatus | null;
  launchDependencies?: LaunchDependenciesStatus | null;
  pausedSchedules?: PausedSchedulesStatus | null;
  quotaPoller?: QuotaPollerHealthView | null;
  lessonYield?: LessonYieldStatus | null;
  timerHealth?: TimerHealthStatus | null;
  taskNamer?: TaskNamerStatus | null;
  unavailableAgents?: UnavailableAgentStatus[] | null;
  controlPlane?: ControlPlaneHealthStatus | null;
  healthCacheAgeMs?: number | null;
  healthReceivedAtMs?: number | null;
  healthError?: string | null;
}

export interface SystemStatusSlice {
  resourceStatus: SystemResourceStatus | null;
  resourceStatusReceivedAtMs: number | null;
  /** Hourly prod smoke tick failing streak from `/api/health` (issue #2037). */
  prodSmokeTick: ProdSmokeTickStatus | null;
  /** Resource-watchdog enablement from `/api/health` (issue #2037). */
  resourceWatchdog: ResourceWatchdogStatus | null;
  /** Capacity FAA residual from `/api/health.capacity` (issue #2082). */
  capacityResidual: CapacityResidualStatus | null;
  /** Pipeline-starvation drought projection from `/api/health` (issue #2259). */
  pipelineStarvation: PipelineStarvationStatus | null;
  /** Launch-dependency degradation from `/api/health.launchDependencies` (issue #2364). */
  launchDependencies: LaunchDependenciesStatus | null;
  /**
   * Fail-closed paused schedules from `/api/health.schedules` (issue #2432).
   * Named `pausedSchedules` so it does not collide with the existing
   * `schedules: ScheduleResponse[]` list used by ScheduleSection.
   */
  pausedSchedules: PausedSchedulesStatus | null;
  /** Quota-poller health from `/api/health.quotaPoller` (issue #3312). */
  quotaPoller: QuotaPollerHealthView | null;
  /** Lesson-authoring yield projection from `/api/health.lessonYield` (issue #2395). */
  lessonYield: LessonYieldStatus | null;
  /**
   * Lifecycle-timer overdue summary from `/api/health.timerHealth` (issue #2643).
   * Null when the health block is absent (old server) so the pill stays hidden.
   */
  timerHealth: TimerHealthStatus | null;
  /** LLM task-namer health from `/api/health.taskNamer` (issue #3616). */
  taskNamer: TaskNamerStatus | null;
  /**
   * Optional agents whose binary preflight failed, from
   * `/api/health.agentAvailability`. Null on an older server.
   */
  unavailableAgents: UnavailableAgentStatus[] | null;
  /** Control-plane collection verdict from `/api/health.controlPlane`. */
  controlPlane: ControlPlaneHealthStatus | null;
  /** Server-reported `/api/health` response cache age in ms when provided. */
  healthCacheAgeMs: number | null;
  /** Client epoch-ms timestamp of the latest successful `/api/health` poll. */
  healthReceivedAtMs: number | null;
  /** Last `/api/health` HTTP, network, or parse error; cleared on recovery. */
  healthError: string | null;

  /** Latest machine + fleet vitals sample; `null` until the first one arrives (or on an older server). */
  fleetVitals: FleetVitalsSample | null;
  /** The last few minutes of vitals, oldest first, for trend lines. Held in memory only. */
  fleetVitalsHistory: FleetVitalsHistoryPoint[];
  /** Browser time the latest vitals sample arrived, for the "no fresh data" state. */
  fleetVitalsReceivedAtMs: number | null;

  handleResourceStatus: (status: SystemResourceStatus, receivedAtMs?: number) => void;
  /**
   * Store a vitals sample. With `history` (sent once, when the dashboard
   * connects) the trend buffer is replaced; without it the sample is appended.
   */
  handleFleetVitals: (
    sample: FleetVitalsSample,
    history?: FleetVitalsHistoryPoint[],
    receivedAtMs?: number,
  ) => void;
  /** Update smoke-tick / resource-watchdog / capacity residual / pipeline-starvation / launch-deps / paused-schedules / lesson-yield / timer-health / task-namer projections. */
  handleOpsHealth: (payload: OpsHealthPayload) => void;
}

/**
 * Why the auto-advance subscriber's last tick reached its outcome. Surfaced
 * in the FollowPill popover so the user can answer "why isn't it switching?"
 */
export type AutoAdvanceTickReason =
  | 'no_eligible_project'
  | 'already_top'
  | 'engaged'
  | 'settling';

/** What caused an actual auto-switch to fire (logged once per switch). */
export type AutoAdvanceSwitchCause = 'activation' | 'queue_head_changed';

export interface AutoAdvanceSwitchRecord {
  from: string | null;
  to: string;
  cause: AutoAdvanceSwitchCause;
  ts: number;
}

export interface AutoAdvanceErrorRecord {
  message: string;
  firstSeenTs: number;
}

export interface AutoAdvanceSlice {
  /** Opt-in mode flag, persisted in localStorage `kookr-auto-advance-mode`. */
  autoAdvanceEnabled: boolean;
  /**
   * Provenance of the current `selectedAgentId`. `'manual'` means the user
   * selected (or any non-auto-advance code path did); `'auto-advance'` means
   * the auto-advance branch landed the user on a project without selecting
   * an agent (selectedAgentId may be null in that case). The engagement
   * guard uses this to avoid the cascade-self-disable trap.
   */
  selectedAgentSource: 'manual' | 'auto-advance';
  /** Outcome of the most recent decision-point tick (never written on early-exit). */
  lastTickReason: AutoAdvanceTickReason | null;
  /** Most recent actual switch; powers the popover "Last switch" line. */
  lastAutoSwitch: AutoAdvanceSwitchRecord | null;
  /** Persistent tick error (cleared on next successful tick). */
  autoAdvanceError: AutoAdvanceErrorRecord | null;

  /** Toggle the mode and fire activation telemetry + an immediate tick. */
  toggleAutoAdvance: () => void;
}

/**
 * Convention: every store mutation that writes `selectedAgentId` MUST also
 * write `selectedAgentSource` in the same `set()` call. Manual user actions
 * tag `'manual'`; only the auto-advance branch in `selectProject(...)` writes
 * `'auto-advance'`. Splitting the writes across two `set()` calls is a
 * subscriber-flicker bug.
 */

/**
 * Removal verdicts for the task-completion dialog's cleanup checkbox.
 *
 * Distinct from {@link WorkspaceSlice}: that one serves the Contribution
 * Workspace and classifies worktrees by its own richer rules; this one mirrors
 * what the completion cleanup will actually do. Conflating them is how the
 * dialog would end up promising an outcome the cleanup doesn't honor.
 */
export interface WorktreeCleanupSlice {
  /** Task the in-flight/current verdicts belong to. Null when no dialog is open. */
  cleanupVerdictsTaskId: string | null;
  /** Null while the first probe is in flight. Empty array = task owns no worktrees. */
  cleanupVerdicts: WorktreeCleanupVerdict[] | null;
  cleanupVerdictsError: string | null;
  /** True only for a re-check; the initial probe uses the null-verdicts state. */
  cleanupVerdictsRefreshing: boolean;

  /** Mark a probe as started. `refresh` keeps existing verdicts visible. */
  beginWorktreeCleanupInspect: (taskId: string, opts?: { refresh?: boolean }) => void;
  handleWorktreeCleanupVerdicts: (
    taskId: string,
    verdicts: WorktreeCleanupVerdict[],
    error?: string,
  ) => void;
  clearWorktreeCleanupVerdicts: () => void;
}

/**
 * Paginated older completed-task history from `GET /api/tasks/archive`
 * (issue #2760). Lives beside the live snapshot so a refresh cannot drop
 * pages the user already loaded, and so the default view never fetches the
 * archive until they click Load older history.
 */
export interface CompletedHistorySlice {
  /** Archive rows already paged in. Live snapshot rows are not stored here. */
  archivedAgents: AgentState[];
  /** Opaque continuation token for the next older page; null at the start or end. */
  archiveNextCursor: string | null;
  /** True until a page arrives with no `nextCursor` (or before the first click). */
  archiveHasMore: boolean;
  archiveLoading: boolean;
  archiveError: string | null;
  /** True after at least one attempt, success or failure. */
  archiveLoadedOnce: boolean;
  /** Monotonic in-flight generation so a stale page cannot clobber newer state. */
  archiveRequestId: number;

  loadOlderHistory: () => Promise<void>;
}

/**
 * Hermes observed-activity lane (jeanibarz/hermes-fleet#15, slice 2). A pure
 * sink for the latest `observed.snapshot` frame; `null` until the first frame
 * arrives, which (server only broadcasts when the flag is on) doubles as the
 * frontend's "lane enabled" signal. Never keyed by `taskId` — operator-global.
 */
export interface ObservedLaneSlice {
  observedActivity: ObservedActivitySnapshot | null;
  handleObservedActivity: (snapshot: ObservedActivitySnapshot) => void;
  /** Drop the last frame (connection lost) so a stale lane never shows as live. */
  clearObservedActivity: () => void;
}

export type KookrStore =
  & TransportSessionSlice
  & TriageNavigationSlice
  & ProjectSidebarSlice
  & AchievementsSystemSlice
  & WorkspaceSlice
  & OssAttemptsSlice
  & SystemStatusSlice
  & AutoAdvanceSlice
  & WorktreeCleanupSlice
  & CompletedHistorySlice
  & ObservedLaneSlice;

export type StoreSet = (
  partial: Partial<KookrStore> | ((state: KookrStore) => Partial<KookrStore>),
) => void;

export type StoreGet = () => KookrStore;
