import type { WebSocket } from 'ws';
import type { TaskStore } from '../core/tasks.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import type { Monitor } from '../core/monitor.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { AdapterRegistry } from '../adapters/agent-adapter.js';
import type { DeferredInteractionLogWriter } from '../core/interaction-log.js';
import type { DeferredTelemetryLogWriter } from '../core/telemetry.js';
import type { BuildInfo } from '../core/build-info.js';
import type { GitHubStateStore } from '../core/github-state-store.js';
import type { LedgerAnalytics } from '../core/ledger-analytics.js';
import type { ProjectConfigStore } from '../core/project-config-store.js';
import type { ProjectSidebarStore } from '../core/project-sidebar-store.js';
import type { SkillDiscoveryStateHolder } from '../core/skill-tracked-repo-discovery.js';
import type { PrLessonsStateHolder } from '../core/pr-lessons-discovery.js';
import type { AchievementWatcher } from './achievement-watcher.js';
import type { DrainStatusSnapshot, ServerMessage, ClientMessage, QuotaStatus, SystemResourceStatus, FleetVitalsHistoryPoint, FleetVitalsSample } from '../shared/protocol.js';
import { ClientMessageSchema, summarizeZodIssues } from '../shared/contracts/client-message-schema.js';
import { MessageRouter } from './ws.js';
import type { LaunchOpts, LaunchResult, LaunchTaskServerOptions } from './launch-service.js';
import type { AgentLifecycleDeps } from './agent-lifecycle.js';
import type { CircuitBreakerRegistry } from '../core/circuit-breaker.js';
import type { SnoozeSuppressionTracker } from '../core/snooze-suppression.js';
import type { AgentSelection, AvailableAgentType } from '../core/agent-types.js';
import type { ScheduleService } from './schedule-service.js';
import type { RalphLoopService } from './ralph-loop-service.js';
import type { AgentActivityMeta } from '../core/types.js';
import type { CoordinatorAuditTailProvider } from './coordinator/detectors.js';
import type { CoordinatorSuppressionReader } from './coordinator/suppression-store.js';
import type { WorkspaceAttemptRepository } from '../core/workspace-attempt-repository.js';
import type { RepoPolicyResolver } from '../core/repo-policy-resolver.js';
import type { WorktreeLeaseService } from '../core/worktree-lease-service.js';
import { createSnapshotMessage, getProjectSummaries } from './use-cases/get-snapshot.js';
import { filterTempLocalProjects } from './routes/project-routes.js';
import { stampSnapshotPosition, type StreamPosition } from './snapshot-stream-sequencer.js';
import type { Actor } from './auth.js';
import type { Scope } from './viewer-data-policy.js';
import type { SnapshotMessage } from '../shared/contracts/messages.js';
import type { AnswerResult } from '../shared/contracts/asks.js';
import type { OperatorAsksPort } from './asks/operator-asks-port.js';
import type { SocketRegistrar } from './viewer-connection-registry.js';
import type { DashboardSelectionController } from './dashboard-selection-controller.js';
import { isLucyTelemetryType, MAX_LUCY_EVENTS_PER_TELEMETRY_MESSAGE, type LucyInteractionLog } from './lucy-interaction-log.js';
import type { TerminalInputCoordinatorPort } from './terminal-input-coordinator.js';
import { lucyPermissionMessage } from './lucy-permission-notice.js';
import type { LucyPermissionCardView } from '../shared/contracts/lucy-permission.js';
import type { UserInputDeliveryService } from './user-input-delivery-service.js';
import type { WisdomReviewService } from './wisdom-review/review-service.js';
import type { WisdomReviewActionResult } from '../shared/contracts/wisdom-review.js';
import {
  serializeServerMessageWithSnapshotPayloadPolicy,
  snapshotScopeKey,
  type SnapshotPayloadSizePolicy,
} from './snapshot-payload-size-policy.js';

/**
 * Application-level inbound WS message types a viewer (read-only actor) is
 * permitted to send. Positive allow-list — **default-deny by construction**:
 * any `ClientMessage` type NOT in this set, including unknown/future types, is
 * rejected for a viewer with no state change. A newly added mutation variant is
 * therefore denied to viewers without touching the gate.
 *
 * Currently **empty**: the only candidates named by the RFC (heartbeat / ping)
 * are WebSocket *protocol-level* frames handled by the `ws` library's own
 * `ping`/`pong` events, not `ClientMessage` variants delivered to
 * `ws.on('message')`. No application `ClientMessage` is side-effect-free enough
 * for a read-only viewer to send, so viewers send nothing through this handler.
 * Add a type here only if a genuinely read-only viewer message variant is
 * introduced.
 */
export const ALLOWED_VIEWER_INBOUND: ReadonlySet<ClientMessage['type']> = new Set<ClientMessage['type']>([
  // Delta-protocol resync escape hatch (issue #1754, Stage 1). Read-only: it
  // triggers only a re-base snapshot back to the requesting socket, with no
  // state mutation, so a read-only viewer must be able to recover its own
  // scoped stream after a gap. Scope filtering is preserved — the reply is
  // built from `buildScopedSnapshot(actor.scope)` below.
  'requestResync',
]);

/**
 * WS read-only inbound gate (#806). Owners have full access; viewers are
 * restricted to the {@link ALLOWED_VIEWER_INBOUND} positive allow-list. Pure so
 * the gate logic is unit-testable independent of the socket wiring.
 *
 * @returns `true` if `msgType` may proceed for `actor`, `false` if it must be
 *   rejected (with no state change) by the caller.
 */
export function isAllowedViewerInbound(actor: Actor, msgType: ClientMessage['type']): boolean {
  if (actor.kind === 'owner') return true;
  return ALLOWED_VIEWER_INBOUND.has(msgType);
}

export interface WsConnectionDeps {
  taskStore: TaskStore;
  queue: AttentionQueue;
  monitor: Monitor;
  adapter: AgentAdapter;
  adapterRegistry?: AdapterRegistry;
  interactionLog: DeferredInteractionLogWriter;
  telemetryLog: DeferredTelemetryLogWriter;
  /** Receives `lucy_*` telemetry events as `ui` records. Optional: unwired = not recorded. */
  lucyInteractionLog?: LucyInteractionLog;
  buildInfo: BuildInfo;
  serverStartedAt: string;
  serverCwd: string;
  sttUrl?: string;
  ttsUrl?: string;
  abortPendingSuggestion: (agentId: string, outcome?: 'used' | 'cleared') => void;
  /** Canonical lifecycle deps (issue #4360); see `createServerLifecycleDeps`. */
  lifecycleDeps: import('./agent-lifecycle.js').LifecycleDeps;
  /** Records operator input so the watchdog does not count it as silence. */
  watchdog?: { recordInputReceived?(agentId: string): void };
  agentLifecycleDeps: AgentLifecycleDeps;
  broadcastToAll: (msg: ServerMessage) => void;
  broadcastProjectSummaries: () => void;
  launchTask: (opts: LaunchOpts, serverOpts?: LaunchTaskServerOptions) => Promise<LaunchResult>;
  playbookChainService?: import('./playbook-chain-service.js').PlaybookChainService;
  githubStateStore: GitHubStateStore;
  ledgerAnalytics: LedgerAnalytics;
  projectConfigStore: ProjectConfigStore;
  projectSidebarStore?: ProjectSidebarStore;
  skillDiscoveryState?: SkillDiscoveryStateHolder;
  prLessonsState?: PrLessonsStateHolder;
  getRegistryActiveProjects?: () => string[];
  achievementWatcher: AchievementWatcher;
  getQuotaStatus?: () => QuotaStatus | null;
  circuitBreakerRegistry?: CircuitBreakerRegistry;
  /** Live getter for max concurrent tasks. */
  getMaxActiveTasks?: () => number;
  /** Live default for the completion dialog's worktree cleanup checkbox. */
  getCleanupWorktreeOnComplete?: () => boolean;
  suppressionTracker?: SnoozeSuppressionTracker;
  availableAgentTypes?: AvailableAgentType[];
  getAvailableAgentTypes?: () => AvailableAgentType[];
  defaultAgentType?: AgentSelection;
  getDefaultAgentType?: () => AgentSelection;
  bypassAllPermissions?: boolean;
  activityMetaProvider?: { getActivityMeta(kookrSessionId: string): AgentActivityMeta | undefined };
  coordinatorAuditTailProvider?: CoordinatorAuditTailProvider;
  coordinatorSuppressions?: CoordinatorSuppressionReader;
  scheduleService?: ScheduleService;
  ralphLoopService: RalphLoopService;
  /** Get latest self-diagnostic status (for initial connection burst). */
  getDiagnosticStatus?: () => { report: import('../core/self-diagnostic.js').DiagnosticReport | null; lastError: string | null };
  /** Get latest server-host resource status for the initial connection burst. */
  getLatestResourceStatus?: () => SystemResourceStatus | null;
  /** Latest fleet vitals sample plus the in-memory trend history, for the initial connection burst. */
  getFleetVitals?: () => { sample: FleetVitalsSample; history: FleetVitalsHistoryPoint[] } | null;
  /** Startup alerts replayed to every dashboard connection until restart. */
  startupAlerts?: ServerMessage[];
  /** Workspace services (Phase 1a). */
  workspaceEnabled?: boolean;
  attemptRepository?: WorkspaceAttemptRepository;
  policyResolver?: RepoPolicyResolver;
  leaseService?: WorktreeLeaseService;
  serverProjectId?: string;
  /** Wired by createKookrServer so ws.ts can trigger a predelete snapshot. */
  takePredeleteSnapshot?: () => Promise<void>;
  /**
   * Build an owner-scope dashboard snapshot after bulk lifecycle mutations
   * (clearCompleted). Optional in tests.
   */
  buildSnapshotMessage?: () => ServerMessage;
  /** Append-only audit.jsonl path for destructive task lifecycle actions. */
  auditLogPath?: string;
  /** Named Claude account registry, for `switchClaudeAccount`. Read lazily on each switch. */
  loadClaudeAccounts?: () => import('../core/claude-accounts.js').ClaudeAccountRegistry;
  /** Persistent store for user-flagged supervisor FP/FN cases (offline analysis). */
  supervisorFeedbackCaseStore?: import('./supervisor-feedback-case-store.js').SupervisorFeedbackCaseStore;
  selectionController?: DashboardSelectionController;
  /** Shared reap-warning coordinator for the `keepTaskAlive` veto (RFC rfc-reap-grace-warning.md). */
  reapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /** FAA ack-path reap coordinator for the `keepTaskAlive` veto (issue #2170). */
  faaAckReapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /** hungSuspect TTL reclaim coordinator for the `keepTaskAlive` veto (issue #4241). */
  hungSuspectTtlReapWarningCoordinator?: import('../core/reap-warning-coordinator.js').ReapWarningCoordinator;
  /** Single process-wide owner for operator "not complete yet" holds. */
  completionHoldService?: import('./completion-hold-service.js').CompletionHoldService;
  /** Live `longRunningJobReclaimCapHours * 3_600_000` ceiling for completion holds. */
  getLongRunningJobReclaimCapMs?: () => number;
  terminalInputCoordinator?: TerminalInputCoordinatorPort;
  /** Where task feedback bundles are written. */
  feedbackDir?: string;
  /** Where anytime task snapshot reflection bundles are written. */
  taskSnapshotDir?: string;
  /** Where hung-task reap reports are written. */
  reportsDir?: string;
  /** Where task-reflection worktrees are created. */
  reflectWorktreesDir?: string;
  /** Where hook JSONLs live. */
  hooksDir?: string;
  userInputDeliveries?: UserInputDeliveryService;
  getDrainStatus?: () => DrainStatusSnapshot;
  /** Automation kill-switch / SAFE MODE (issue #1710). */
  getSafeModeStatus?: () => import('../shared/contracts/messages.js').SafeModeStatusSnapshot;
  /**
   * Single owner of WS scope filtering (#809). When a **viewer** connects, the
   * initial-connection burst is served entirely from this factory
   * (`buildScopedSnapshot(actor.scope)`) instead of `router.handleConnect()` —
   * the same choke point the tick-path broadcaster uses — so a viewer never
   * receives the unfiltered `all` snapshot. Owners are unaffected. Optional so
   * lightweight test wirings can omit it; a viewer connecting without it
   * fails closed (no snapshot served).
   */
  buildScopedSnapshot?: (scope: Scope) => SnapshotMessage;
  snapshotPayloadSizePolicy?: SnapshotPayloadSizePolicy;
  /**
   * Current delta-protocol stream position `(epoch, seq)` (issue #1754, Stage
   * 1). Wired from `RealtimeServices.getStreamPosition`. Used to stamp the
   * connect-time snapshot (owner via the router; viewer via the initial burst)
   * and the resync-reply snapshot so a client re-bases to the current seq.
   * Omitted by lightweight/test wirings → snapshots byte-identical to pre-#1754.
   */
  getStreamPosition?: () => StreamPosition | undefined;
  /**
   * `kookr ask` questions as Lucy shows them (the same records Telegram carries).
   * `list` is sent to an owner on connect; `answer` records what the operator
   * chose in her panel. Absent when asks are unavailable (Telegram not configured).
   */
  operatorAsks?: OperatorAsksPort;
  /**
   * The monthly wisdom review (issue #4316, M4): its blind view is sent to an
   * owner on connect, and the owner's ratings, submission and comment arrive
   * here. Absent when `KOOKR_WISDOM_REVIEW=0`.
   */
  wisdomReview?: Pick<WisdomReviewService, 'currentView' | 'rateFromDashboard' | 'submitFromDashboard' | 'commentFromDashboard'>;
  /** Lucy's permission cards (issue #3932), sent to an owner on connect, without a sentence to say. */
  lucyPermissionCards?: () => LucyPermissionCardView[];
  /**
   * Her launch and action cards that are held now, each as the `lucy_launch` / `lucy_action` message that
   * showed it, sent to an owner on connect: a card is otherwise pushed once, when it is made, so a tab that
   * opens or reloads later would never show it.
   */
  lucyHeldCards?: () => ServerMessage[];
}


function sendServerMessage(
  ws: WebSocket,
  msg: ServerMessage,
  scopeKey: string,
  policy: SnapshotPayloadSizePolicy | undefined,
): void {
  if (ws.readyState !== 1 /* WebSocket.OPEN */) return;
  const data = serializeServerMessageWithSnapshotPayloadPolicy(msg, scopeKey, policy);
  if (data) ws.send(data);
}

/**
 * Handle a new WebSocket client connection: create a per-client MessageRouter,
 * send initial state, and wire up message/close handlers.
 */
export function handleWsConnection(
  ws: WebSocket,
  registrar: SocketRegistrar,
  deps: WsConnectionDeps,
  actor: Actor = { kind: 'owner' },
): void {
  const {
    taskStore, queue, monitor, adapter,
    interactionLog, telemetryLog, buildInfo, serverStartedAt,
    serverCwd, sttUrl, ttsUrl, abortPendingSuggestion,
    agentLifecycleDeps, broadcastToAll,
    broadcastProjectSummaries, launchTask,
    githubStateStore, ledgerAnalytics, projectConfigStore,
    achievementWatcher,
  } = deps;

  // The registry owns the dashboard pool now — register/unregister instead of
  // mutating a shared set. Phase 1 admits owners only; #806 will pass the
  // resolved viewer actor here once viewer cookies are gated onto `/ws`.
  registrar.register(ws, actor, 'dashboard');
  const connectionId = Math.random().toString(36).slice(2);
  deps.selectionController?.registerConnection(connectionId);

  const router = new MessageRouter({
    taskStore, queue, monitor, adapter,
    adapterRegistry: deps.adapterRegistry,
    send: (msg) => {
      sendServerMessage(ws, msg, 'all', deps.snapshotPayloadSizePolicy);
    },
    serverCwd, interactionLog, buildInfo, serverStartedAt,
    getStreamPosition: deps.getStreamPosition,
    onRespond: abortPendingSuggestion, telemetryLog,
    lifecycleDeps: deps.lifecycleDeps, watchdog: deps.watchdog, sttUrl, ttsUrl,
    agentLifecycleDeps, broadcastToAll, launchTask,
    playbookChainService: deps.playbookChainService,
    circuitBreakerRegistry: deps.circuitBreakerRegistry,
    getMaxActiveTasks: deps.getMaxActiveTasks,
    getCleanupWorktreeOnComplete: deps.getCleanupWorktreeOnComplete,
    suppressionTracker: deps.suppressionTracker,
    availableAgentTypes: deps.availableAgentTypes,
    getAvailableAgentTypes: deps.getAvailableAgentTypes,
    defaultAgentType: deps.defaultAgentType,
    getDefaultAgentType: deps.getDefaultAgentType,
    bypassAllPermissions: deps.bypassAllPermissions,
    activityMetaProvider: deps.activityMetaProvider,
    coordinatorAuditTailProvider: deps.coordinatorAuditTailProvider,
    coordinatorSuppressions: deps.coordinatorSuppressions,
    scheduleService: deps.scheduleService,
    ralphLoopService: deps.ralphLoopService,
    workspaceEnabled: deps.workspaceEnabled,
    attemptRepository: deps.attemptRepository,
    policyResolver: deps.policyResolver,
    leaseService: deps.leaseService,
    serverProjectId: deps.serverProjectId,
    takePredeleteSnapshot: deps.takePredeleteSnapshot,
    buildSnapshotMessage: deps.buildSnapshotMessage,
    auditLogPath: deps.auditLogPath,
    loadClaudeAccounts: deps.loadClaudeAccounts,
    projectConfigStore,
    broadcastProjectSummaries,
    supervisorFeedbackCaseStore: deps.supervisorFeedbackCaseStore,
    feedbackDir: deps.feedbackDir,
    taskSnapshotDir: deps.taskSnapshotDir,
    reportsDir: deps.reportsDir,
    reflectWorktreesDir: deps.reflectWorktreesDir,
    hooksDir: deps.hooksDir,
    connectionId,
    selectionController: deps.selectionController,
    reapWarningCoordinator: deps.reapWarningCoordinator,
    faaAckReapWarningCoordinator: deps.faaAckReapWarningCoordinator,
    hungSuspectTtlReapWarningCoordinator: deps.hungSuspectTtlReapWarningCoordinator,
    completionHoldService: deps.completionHoldService,
    getLongRunningJobReclaimCapMs: deps.getLongRunningJobReclaimCapMs,
    terminalInputCoordinator: deps.terminalInputCoordinator,
    userInputDeliveries: deps.userInputDeliveries,
    getDrainStatus: deps.getDrainStatus,
    getSafeModeStatus: deps.getSafeModeStatus,
  });

  // Initial-connection burst (RFC §"Initial-connection burst (consolidated)").
  // A **viewer** is served entirely from the injected `buildScopedSnapshot`
  // factory — the single owner of WS scope filtering, also used by the tick-path
  // broadcaster — plus its scope-filtered project summaries. Every other initial
  // send below (resource status, whole-world GitHub refs, quota, circuit
  // breakers, diagnostics) is owner-only whole-world data per the scrub-list and
  // is skipped for viewers. Owners keep the exact pre-#809 burst.
  if (actor.kind === 'viewer') {
    sendViewerInitialBurst(ws, actor.scope, deps, {
      monitor, ledgerAnalytics, projectConfigStore,
    });
    wireWsMessageHandlers(ws, registrar, router, actor, deps, connectionId);
    return;
  }

  router.handleConnect();

  for (const alert of deps.startupAlerts ?? []) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(alert));
    }
  }

  const latestResourceStatus = deps.getLatestResourceStatus?.();
  if (latestResourceStatus && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'resourceStatus', status: latestResourceStatus }));
  }

  // Fleet vitals: the latest sample and the last few minutes, so the trend
  // lines are drawn at once instead of filling in over five minutes.
  const fleetVitals = deps.getFleetVitals?.();
  if (fleetVitals && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'fleetVitals', sample: fleetVitals.sample, history: fleetVitals.history }));
  }

  // Send initial GitHub state for all tasks with references
  for (const taskId of githubStateStore.getTaskIdsWithReferences()) {
    const state = githubStateStore.getTaskState(taskId);
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({
        type: 'githubUpdate',
        taskId,
        prs: state.prs,
        issues: state.issues,
        changes: [],
      }));
    }
  }

  // Send initial project summaries
  {
    const projects = filterTempLocalProjects(getProjectSummaries({
      monitor,
      ledgerAnalytics,
      projectConfigStore,
      getSidebarProjects: () => deps.projectSidebarStore?.getSeedProjects() ?? [],
      getSkillTrackedProjects: () => deps.skillDiscoveryState?.getProjects() ?? [],
      getRegistryActiveProjects: deps.getRegistryActiveProjects,
      prLessonsHolder: deps.prLessonsState,
      getTaskGithubReferences: (taskId) => githubStateStore.getReferences(taskId),
      getGithubRefOpenState: (ref) => githubStateStore.isRefOpen(ref),
    }));
    if (projects.length > 0 && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'projectSummaries', projects }));
    }
  }

  // Send initial quota status if available
  if (deps.getQuotaStatus) {
    const quota = deps.getQuotaStatus();
    if (quota && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'quotaStatus', quota }));
    }
  }

  // Send initial circuit breaker status
  if (deps.circuitBreakerRegistry) {
    const breakers = deps.circuitBreakerRegistry.getAllSnapshots();
    if (breakers.length > 0 && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'circuitBreakerStatus', breakers }));
    }
  }

  // Send initial self-diagnostic status
  if (deps.getDiagnosticStatus) {
    const status = deps.getDiagnosticStatus();
    if (status.report && status.report.findings.length > 0 && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'diagnosticReport', report: status.report }));
    }
  }

  // Questions waiting for the operator (`kookr ask`), so Lucy's panel shows them
  // after a reload too. Owner path only: this code is never reached by a viewer.
  // A damaged ask record must not leave this connection without its message handlers: log and carry on.
  if (deps.operatorAsks && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({ type: 'operatorAsks', asks: deps.operatorAsks.list(), serverNow: Date.now() } satisfies ServerMessage));
    } catch (err) {
      console.warn('[asks] could not send the question list on connect:', err);
    }
  }

  // The wisdom review for the dashboard banner and panel. Owner path only, like the questions above.
  if (deps.wisdomReview && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({ type: 'wisdomReview', review: deps.wisdomReview.currentView() } satisfies ServerMessage));
    } catch (err) {
      console.warn('[wisdom-review] could not send the review on connect:', err);
    }
  }

  // Lucy's permission cards, so a reload shows them again. No `announce`: what she said is not said again.
  if (deps.lucyPermissionCards && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(lucyPermissionMessage(deps.lucyPermissionCards()) satisfies ServerMessage));
    } catch (err) {
      console.warn('[lucy-permission] could not send the card list on connect:', err);
    }
  }

  // Her held launch / action card, so a tab that connects later shows it too. The browser ignores one it shows already.
  if (deps.lucyHeldCards && ws.readyState === 1) {
    try {
      for (const message of deps.lucyHeldCards()) ws.send(JSON.stringify(message));
    } catch (err) {
      console.warn('[lucy-cards] could not send the held card on connect:', err);
    }
  }

  wireWsMessageHandlers(ws, registrar, router, actor, deps, connectionId);
}

/**
 * The viewer initial-connection burst: a scope-filtered snapshot plus
 * scope-filtered project summaries, and nothing else. All whole-world owner-only
 * frames (GitHub refs, quota, circuit breakers, diagnostics, resource status)
 * are omitted by the scrub-list. Fails closed — no snapshot — if the
 * `buildScopedSnapshot` factory was not wired.
 */
function sendViewerInitialBurst(
  ws: WebSocket,
  scope: Scope,
  deps: WsConnectionDeps,
  ctx: { monitor: Monitor; ledgerAnalytics: LedgerAnalytics; projectConfigStore: ProjectConfigStore },
): void {
  if (!deps.buildScopedSnapshot) {
    console.warn('[ws] viewer connected without a buildScopedSnapshot factory; serving no snapshot (fail-closed)');
    return;
  }
  // #1754 Stage 1: stamp the viewer's connect-time snapshot with the current
  // stream position so it initializes `(epoch, seq)` on its first frame, same
  // as the owner path.
  const viewerStreamPosition = deps.getStreamPosition?.();
  const viewerSnapshot = deps.buildScopedSnapshot(scope);
  sendServerMessage(
    ws,
    viewerStreamPosition ? stampSnapshotPosition(viewerSnapshot, viewerStreamPosition) : viewerSnapshot,
    snapshotScopeKey(scope),
    deps.snapshotPayloadSizePolicy,
  );
  const projects = filterTempLocalProjects(getProjectSummaries({
    monitor: ctx.monitor,
    ledgerAnalytics: ctx.ledgerAnalytics,
    projectConfigStore: ctx.projectConfigStore,
    getSidebarProjects: () => deps.projectSidebarStore?.getSeedProjects() ?? [],
    getSkillTrackedProjects: () => deps.skillDiscoveryState?.getProjects() ?? [],
    getRegistryActiveProjects: deps.getRegistryActiveProjects,
    prLessonsHolder: deps.prLessonsState,
    scope,
  }));
  if (projects.length > 0 && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'projectSummaries', projects }));
  }
}

/** Wire the per-connection `message`/`close` handlers. Shared by the owner and
 *  viewer connection paths so the inbound read-only gate (#806) applies to both. */
function wireWsMessageHandlers(
  ws: WebSocket,
  registrar: SocketRegistrar,
  router: MessageRouter,
  actor: Actor,
  deps: WsConnectionDeps,
  connectionId: string,
): void {
  const {
    taskStore, queue, monitor, serverCwd, sttUrl, ttsUrl,
    broadcastToAll, broadcastProjectSummaries, achievementWatcher,
  } = deps;

  ws.on('message', async (data) => {
    try {
      const parsed: unknown = JSON.parse(data.toString());
      // Gate 1: reject payloads that aren't objects with a `type` string so we
      // can produce a stable error even when the discriminator itself is bad.
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as { type?: unknown }).type !== 'string'
      ) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'alert',
            agentId: '',
            severity: 'critical',
            summary: 'Malformed WebSocket message: missing or non-string `type` field',
            details: '',
          }));
        }
        return;
      }
      // Gate 2: full discriminated-union schema validation. Rejects unknown
      // `type` values and payloads whose fields don't match the union variant.
      const result = ClientMessageSchema.safeParse(parsed);
      if (!result.success) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'alert',
            agentId: '',
            severity: 'critical',
            summary: 'Malformed WebSocket message: payload failed schema validation',
            details: summarizeZodIssues(result.error, parsed),
          }));
        }
        return;
      }
      const msg: ClientMessage = result.data;

      // Gate 3 — WS read-only inbound gate (#806). Sits at the very top of the
      // handler (after schema parse, before the inline achievement:* handlers
      // AND before router.handleMessageSafe) so NO mutation path is reachable
      // by a viewer. Owners pass through untouched; viewers are restricted to
      // the positive ALLOWED_VIEWER_INBOUND allow-list. Anything else — every
      // achievement:* / router-routed mutation, and unknown/future types — is
      // rejected with a structured error and no state change.
      if (!isAllowedViewerInbound(actor, msg.type)) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'alert',
            agentId: '',
            severity: 'warning',
            summary: 'Read-only session: action not permitted',
            details: `Inbound message type "${msg.type}" is blocked for read-only viewers.`,
          }));
        }
        return;
      }

      // Delta-protocol resync escape hatch (issue #1754, Stage 1). A client that
      // cannot apply an incoming frame in order asks for a fresh full snapshot to
      // re-base. Handled here — before the router — so it re-bases ONLY the
      // requesting socket at the current `(epoch, seq)`, never a fleet-wide
      // rebroadcast, and never mutates state. Owners get the full connect
      // snapshot; a scoped viewer gets its scope-filtered snapshot (same choke
      // point as its initial burst), both stamped with the current stream
      // position. A viewer wiring without the scoped factory serves nothing
      // (fail-closed), matching `sendViewerInitialBurst`.
      if (msg.type === 'requestResync') {
        if (actor.kind === 'viewer') {
          if (deps.buildScopedSnapshot) {
            const position = deps.getStreamPosition?.();
            const scoped = deps.buildScopedSnapshot(actor.scope);
            sendServerMessage(
              ws,
              position ? stampSnapshotPosition(scoped, position) : scoped,
              snapshotScopeKey(actor.scope),
              deps.snapshotPayloadSizePolicy,
            );
          }
        } else {
          sendServerMessage(ws, router.buildConnectSnapshot(), 'all', deps.snapshotPayloadSizePolicy);
        }
        return;
      }

      // `kookr ask` answered in Lucy's panel. Handled here, before the router,
      // because it changes no task state by itself: the ask service types the
      // answer into the task and closes the Telegram message. Gate 3 above has
      // already turned viewers away; the explicit owner check keeps that true if
      // the viewer allow-list ever grows.
      if (msg.type === 'answerAsk') {
        if (actor.kind !== 'owner') return;
        const asks = deps.operatorAsks;
        let result: AnswerResult | undefined;
        let threw = false;
        try {
          result = asks
            ? await asks.answer({
              askId: msg.askId,
              ...(msg.optionIndex !== undefined ? { optionIndex: msg.optionIndex } : {}),
              ...(msg.text !== undefined ? { text: msg.text } : {}),
              ...(msg.decline === true ? { decline: true as const } : {}),
            })
            : undefined;
        } catch (err) {
          // Always answer the sender: with no reply its card would sit on "sending" until its own timeout.
          threw = true;
          console.warn('[asks] recording a dashboard answer failed:', err);
        }
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'operatorAskResult',
            askId: msg.askId,
            ok: result?.ok === true,
            ...(result === undefined ? { reason: threw ? 'failed' as const : 'unavailable' as const } : result.ok ? {} : { reason: result.reason }),
          } satisfies ServerMessage));
          // A refused answer usually means this tab's list is out of date (answered
          // on Telegram a moment ago, expired): send the current one.
          if (asks && result?.ok !== true) {
            ws.send(JSON.stringify({ type: 'operatorAsks', asks: asks.list(), serverNow: Date.now() } satisfies ServerMessage));
          }
        }
        return;
      }

      // The wisdom review rated, submitted or commented in the dashboard. Like
      // `answerAsk`: owners only, handled before the router, and always answered.
      if (msg.type === 'wisdomReviewRate' || msg.type === 'wisdomReviewSubmit' || msg.type === 'wisdomReviewComment') {
        if (actor.kind !== 'owner') return;
        const review = deps.wisdomReview;
        let result: WisdomReviewActionResult | undefined;
        let threw = false;
        try {
          if (review) {
            result = msg.type === 'wisdomReviewRate'
              ? await review.rateFromDashboard(msg.item, msg.rating)
              : msg.type === 'wisdomReviewSubmit'
                ? await review.submitFromDashboard(msg.comment)
                : await review.commentFromDashboard(msg.comment);
          }
        } catch (err) {
          threw = true;
          console.warn('[wisdom-review] recording a dashboard action failed:', err);
        }
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'wisdomReviewResult',
            ok: result?.ok === true,
            ...(result === undefined ? { reason: threw ? 'failed' as const : 'unavailable' as const } : result.ok ? {} : { reason: result.reason }),
          } satisfies ServerMessage));
          // A refused action usually means this tab is out of date: send the current view.
          if (review && result?.ok !== true) ws.send(JSON.stringify({ type: 'wisdomReview', review: review.currentView() } satisfies ServerMessage));
        }
        return;
      }

      // Achievement panel messages — handled before router
      if (msg.type === 'achievement:reset') {
        try {
          await achievementWatcher.reset();
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'achievement:reset:ack', success: true }));
          }
          broadcastToAll(createSnapshotMessage({
            monitor,
            serverCwd,
            sttUrl,
            ttsUrl,
            activityMetaProvider: deps.activityMetaProvider,
            coordinator: {
              taskStore,
              auditTailProvider: deps.coordinatorAuditTailProvider,
              suppressions: deps.coordinatorSuppressions,
            },
            getMaxActiveTasks: deps.getMaxActiveTasks,
            relationTaskStore: taskStore,
            terminalInputSnapshots: deps.terminalInputCoordinator,
            userInputDeliveryProvider: deps.userInputDeliveries,
          }));
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'achievement:reset:ack', success: false, error }));
          }
        }
        return;
      }
      if (msg.type === 'achievement:setEnabled') {
        achievementWatcher.setEnabled(msg.enabled);
        return;
      }

      // Lucy interaction analysis (issue #3605): tee the avatar's `lucy_*`
      // events into her local log. The normal telemetry path is unchanged.
      if (msg.type === 'telemetry' && deps.lucyInteractionLog) {
        // Client-controlled: process at most a fixed number per message.
        let lucyEvents = 0;
        for (const event of msg.events) {
          if (!isLucyTelemetryType(event.type)) continue;
          if (++lucyEvents > MAX_LUCY_EVENTS_PER_TELEMETRY_MESSAGE) break;
          try {
            deps.lucyInteractionLog.recordUi(event.sessionId, event);
          } catch (err) {
            // Best-effort log: it must never block the normal telemetry path.
            console.warn(`[lucy-log] recordUi threw: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      const isLaunchMsg = msg.type === 'launch' || msg.type === 'launchPlaybook' || msg.type === 'relaunch';
      const isFeedbackMsg = msg.type === 'completeTask' || msg.type === 'setTaskFeedback';

      // Capture pre-response anomaly state for achievement detection.
      // recordResolution needs the active anomaly captured BEFORE the router
      // runs, since respond/directReply paths may clear the queue entry.
      const hadAnomaly = (msg.type === 'respond') ? !!queue.getAnomaly(msg.agentId) : undefined;
      const preActiveAnomaly =
        (msg.type === 'respond' || msg.type === 'directReply')
          ? queue.getActiveAnomaly(msg.agentId)
          : null;
      const respondBody =
        (msg.type === 'respond' || msg.type === 'directReply') ? msg.input : '';

      await router.handleMessageSafe(msg);

      // Achievement checks for client messages (try/catch = structural error boundary)
      // Skip achievement on deduplicated launches — no new task was created
      try {
        if (msg.type === 'respond') {
          achievementWatcher.check({ type: 'client', action: 'respond', hadAnomaly });
          achievementWatcher.recordResolution({
            agentId: msg.agentId,
            body: respondBody,
            activeAnomaly: preActiveAnomaly,
          });
        } else if (msg.type === 'directReply') {
          achievementWatcher.check({ type: 'client', action: 'directReply' });
          achievementWatcher.recordResolution({
            agentId: msg.agentId,
            body: respondBody,
            activeAnomaly: preActiveAnomaly,
          });
        } else if (isLaunchMsg && !router.lastLaunchDuplicate) {
          achievementWatcher.check({ type: 'client', action: 'launchTask' });
        } else if (msg.type === 'snooze') {
          achievementWatcher.check({ type: 'client', action: 'snooze' });
        } else if (isFeedbackMsg) {
          // Skip if completeTask was sent without feedback; setTaskFeedback always carries it.
          const hasFeedback = msg.type === 'setTaskFeedback' || (msg.type === 'completeTask' && !!msg.feedback);
          if (hasFeedback) {
            achievementWatcher.check({ type: 'client', action: 'feedback' });
          }
        } else if (msg.type === 'telemetry') {
          for (const event of msg.events) {
            achievementWatcher.check({ type: 'telemetry', event });
          }
        }
      } catch (err) {
        console.warn('[achievements] Client message check failed, continuing', err);
      }

      // Broadcast state change to all clients
      broadcastToAll(createSnapshotMessage({
        monitor,
        serverCwd,
        sttUrl,
        ttsUrl,
        activityMetaProvider: deps.activityMetaProvider,
        coordinator: {
          taskStore,
          auditTailProvider: deps.coordinatorAuditTailProvider,
          suppressions: deps.coordinatorSuppressions,
        },
        getMaxActiveTasks: deps.getMaxActiveTasks,
        relationTaskStore: taskStore,
        terminalInputSnapshots: deps.terminalInputCoordinator,
        userInputDeliveryProvider: deps.userInputDeliveries,
      }));
      broadcastProjectSummaries();
    } catch (err) {
      console.error('Error handling WebSocket message:', err);
    }
  });

  ws.on('close', () => {
    registrar.unregister(ws);
    deps.selectionController?.unregisterConnection(connectionId);
  });
}
