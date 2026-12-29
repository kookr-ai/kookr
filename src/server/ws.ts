import { withoutAutoRetry } from './bootstrap/create-lifecycle-deps.js';
import type { AgentActivityMeta, Anomaly } from '../core/types.js';
import type { TaskStore } from '../core/tasks.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import type { Monitor } from '../core/monitor.js';
import type { AgentAdapter } from '../adapters/agent-adapter.js';
import { AdapterRegistry } from '../adapters/agent-adapter.js';
import { readInteractionLog, type DeferredInteractionLogWriter } from '../core/interaction-log.js';
import type { DeferredTelemetryLogWriter } from '../core/telemetry.js';
import type { BuildInfo } from '../core/build-info.js';
import type { ProjectConfigStore } from '../core/project-config-store.js';
import type { DrainStatusSnapshot, ServerMessage, ClientMessage, SnapshotMessage } from '../shared/contracts/messages.js';
import {
  type LifecycleDeps,
  promotePendingTasks,
} from './agent-lifecycle.js';
import type { LaunchOpts, LaunchResult, LaunchTaskServerOptions } from './launch-service.js';
import type { CircuitBreakerRegistry } from '../core/circuit-breaker.js';
import type { SnoozeSuppressionTracker } from '../core/snooze-suppression.js';
import type { AgentSelection, AvailableAgentType } from '../core/agent-types.js';
import type { ScheduleService } from './schedule-service.js';
import type { RalphLoopService } from './ralph-loop-service.js';
import { createSnapshotMessage, getSnapshotAgentsForClient } from './use-cases/get-snapshot.js';
import { stampSnapshotPosition, type StreamPosition } from './snapshot-stream-sequencer.js';
import { PlaybookHandler } from './ws-handlers/playbook-handler.js';
import { ConfigHandler } from './ws-handlers/config-handler.js';
import { ReflectionHandler } from './ws-handlers/reflection-handler.js';
import { AnomalyHandler } from './ws-handlers/anomaly-handler.js';
import { LifecycleHandler } from './ws-handlers/lifecycle-handler.js';
import { WorkspaceHandler } from './ws-handlers/workspace-handler.js';
import { SweepHandler } from './ws-handlers/sweep-handler.js';
import { getLastCompletedSweepRunId, getSweepProgressSnapshot, isSweepInProgress } from './use-cases/cross-project-cleanup-sweep.js';
import type { WorkspaceAttemptRepository } from '../core/workspace-attempt-repository.js';
import type { RepoPolicyResolver } from '../core/repo-policy-resolver.js';
import type { WorktreeLeaseService } from '../core/worktree-lease-service.js';
import type { CoordinatorAuditTailProvider } from './coordinator/detectors.js';
import type { CoordinatorSuppressionReader } from './coordinator/suppression-store.js';
import type { TerminalInputCoordinatorPort } from './terminal-input-coordinator.js';
import type { DashboardSelectionController } from './dashboard-selection-controller.js';
import type { ReapWarningCoordinator } from '../core/reap-warning-coordinator.js';
import type { UserInputDeliveryService } from './user-input-delivery-service.js';
import { resolveLifecycleActor, type LifecycleAuditActor } from './actor-attribution.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';

export interface MessageRouterDeps {
  taskStore: TaskStore;
  queue: AttentionQueue;
  monitor: Monitor;
  adapter: AgentAdapter;
  adapterRegistry?: AdapterRegistry;
  send: (msg: ServerMessage) => void;
  serverCwd?: string;
  interactionLog?: DeferredInteractionLogWriter;
  buildInfo?: BuildInfo;
  serverStartedAt?: string;
  /**
   * Current delta-protocol stream position `(epoch, seq)` (issue #1754, Stage
   * 1). When wired, the connect-time snapshot is stamped with it so the client
   * initializes its stream position immediately (enabling epoch-change / seq-gap
   * detection). Omitted by lightweight/test wirings → connect snapshot is
   * byte-identical to pre-#1754.
   */
  getStreamPosition?: () => StreamPosition | undefined;
  onRespond?: (agentId: string, outcome?: 'used' | 'cleared') => void;
  telemetryLog?: DeferredTelemetryLogWriter;
  /**
   * The server's canonical lifecycle deps (issue #4360), built once by
   * `createServerLifecycleDeps`. Dashboard completions are operator actions,
   * so the router strips the provider-transient auto-retry from it. Absent
   * only in lightweight test wirings, which get a minimal object built from
   * the router's own fields.
   */
  lifecycleDeps?: LifecycleDeps;
  /** Records operator input so the watchdog does not count it as silence. */
  watchdog?: { recordInputReceived?(agentId: string): void };
  sttUrl?: string;
  ttsUrl?: string;
  agentLifecycleDeps?: import('./agent-lifecycle.js').AgentLifecycleDeps;
  broadcastToAll?: (msg: ServerMessage) => void;
  launchTask?: (opts: LaunchOpts, serverOpts?: LaunchTaskServerOptions) => Promise<LaunchResult>;
  /** Playbook chains (RFC rfc-playbook-chains); absent ⇒ chain launches are refused. */
  playbookChainService?: import('./playbook-chain-service.js').PlaybookChainService;
  circuitBreakerRegistry?: CircuitBreakerRegistry;
  /** Live getter for max concurrent tasks. */
  getMaxActiveTasks?: () => number;
  /** Live default for the completion dialog's worktree cleanup checkbox. */
  getCleanupWorktreeOnComplete?: () => boolean;
  suppressionTracker?: SnoozeSuppressionTracker;
  availableAgentTypes?: AvailableAgentType[];
  /** Live picker list (issue #3025). Preferred over the static snapshot array. */
  getAvailableAgentTypes?: () => AvailableAgentType[];
  defaultAgentType?: AgentSelection;
  getDefaultAgentType?: () => AgentSelection;
  bypassAllPermissions?: boolean;
  getDrainStatus?: () => DrainStatusSnapshot;
  /** Automation kill-switch / SAFE MODE (issue #1710). */
  getSafeModeStatus?: () => import('../shared/contracts/messages.js').SafeModeStatusSnapshot;
  activityMetaProvider?: { getActivityMeta(kookrSessionId: string): AgentActivityMeta | undefined };
  coordinatorAuditTailProvider?: CoordinatorAuditTailProvider;
  coordinatorSuppressions?: CoordinatorSuppressionReader;
  scheduleService?: ScheduleService;
  ralphLoopService: RalphLoopService;
  /** Workspace services (Phase 1a). */
  workspaceEnabled?: boolean;
  attemptRepository?: WorkspaceAttemptRepository;
  policyResolver?: RepoPolicyResolver;
  leaseService?: WorktreeLeaseService;
  serverProjectId?: string;
  /**
   * Take an on-disk snapshot of tasks.json before a destructive operation.
   * Wired from lifecycle-timers so ws.ts stays independent of filesystem paths.
   * Failures are already swallowed inside the persistence layer; callers may
   * `await` this without handling errors.
   */
  takePredeleteSnapshot?: () => Promise<void>;
  /**
   * Full dashboard snapshot builder (typically `() => createSnapshotMessage(...)`).
   * Used after clearCompleted so the SPA refreshes without waiting for timers.
   */
  buildSnapshotMessage?: () => ServerMessage;
  /** Append-only audit.jsonl path for destructive task lifecycle actions. */
  auditLogPath?: string;
  /** Named Claude account registry, for `switchClaudeAccount`. Absent: only `host` is known. */
  loadClaudeAccounts?: () => import('../core/claude-accounts.js').ClaudeAccountRegistry;
  /** Project config persistence for `setProjectConfig` messages. */
  projectConfigStore?: ProjectConfigStore;
  /** Rebroadcasts `projectSummaries` to all clients after config changes. */
  broadcastProjectSummaries?: () => void;
  /**
   * Persistent JSONL log of user-flagged supervisor false-positive / missed-finding
   * cases. Optional — when omitted, FP/FN feedback still flows through the interaction
   * log and stats counters but no rich case snapshot is persisted for offline review.
   */
  supervisorFeedbackCaseStore?: import('./supervisor-feedback-case-store.js').SupervisorFeedbackCaseStore;
  /** Where completed-feedback reflection bundles are written. */
  feedbackDir?: string;
  /** Where anytime task snapshot reflection bundles are written. */
  taskSnapshotDir?: string;
  /** Where hung-task reap reports are written. */
  reportsDir?: string;
  /** Where ephemeral reflect worktrees are created. */
  reflectWorktreesDir?: string;
  /** Where hook JSONL files live. */
  hooksDir?: string;
  connectionId?: string;
  selectionController?: DashboardSelectionController;
  terminalInputCoordinator?: TerminalInputCoordinatorPort;
  userInputDeliveries?: UserInputDeliveryService;
  /** Shared reap-warning coordinator for the `keepTaskAlive` veto (RFC rfc-reap-grace-warning.md). */
  reapWarningCoordinator?: ReapWarningCoordinator;
  /** FAA ack-path reap coordinator for the `keepTaskAlive` veto (issue #2170). */
  faaAckReapWarningCoordinator?: ReapWarningCoordinator;
  /** hungSuspect TTL reclaim coordinator for the `keepTaskAlive` veto (issue #4241). */
  hungSuspectTtlReapWarningCoordinator?: ReapWarningCoordinator;
  /** Single process-wide owner for operator "not complete yet" holds. */
  completionHoldService?: import('./completion-hold-service.js').CompletionHoldService;
  /** Live `longRunningJobReclaimCapHours * 3_600_000` ceiling for completion holds. */
  getLongRunningJobReclaimCapMs?: () => number;
}

export class MessageRouter {
  private readonly deps: MessageRouterDeps;
  /** Set after each launch/launchPlaybook/relaunch — true if the submission was a duplicate. */
  private _lastLaunchDuplicate = false;

  private playbookHandler: PlaybookHandler;
  private configHandler: ConfigHandler;
  private reflectionHandler: ReflectionHandler;
  private anomalyHandler: AnomalyHandler;
  private lifecycleHandler: LifecycleHandler;
  private workspaceHandler: WorkspaceHandler;
  private sweepHandler: SweepHandler;

  constructor(deps: MessageRouterDeps) {
    this.deps = deps;

    this.playbookHandler = new PlaybookHandler({
      send: this.deps.send,
      launchTask: this.deps.launchTask,
      playbookChainService: this.deps.playbookChainService,
    });
    this.configHandler = new ConfigHandler({
      send: this.deps.send,
      interactionLog: this.deps.interactionLog,
      telemetryLog: this.deps.telemetryLog,
      circuitBreakerRegistry: this.deps.circuitBreakerRegistry,
      projectConfigStore: this.deps.projectConfigStore,
      broadcastProjectSummaries: this.deps.broadcastProjectSummaries,
    });
    this.reflectionHandler = new ReflectionHandler({
      send: this.deps.send,
      taskStore: this.deps.taskStore,
      monitor: this.deps.monitor,
      serverCwd: this.serverCwd,
      interactionLog: this.deps.interactionLog,
      launchTask: this.deps.launchTask,
      supervisorFeedbackCaseStore: this.deps.supervisorFeedbackCaseStore,
    });
    const recordWatchdogInputReceived = this.deps.watchdog?.recordInputReceived
      ?.bind(this.deps.watchdog);
    this.anomalyHandler = new AnomalyHandler({
      send: this.deps.send,
      adapter: this.deps.adapter,
      taskStore: this.deps.taskStore,
      monitor: this.deps.monitor,
      watchdog: recordWatchdogInputReceived
        ? { recordInputReceived: recordWatchdogInputReceived }
        : undefined,
      queue: this.deps.queue,
      interactionLog: this.deps.interactionLog,
      userInputDeliveries: this.deps.userInputDeliveries,
      suppressionTracker: this.deps.suppressionTracker,
      onRespond: this.deps.onRespond,
      caseLogStore: this.deps.supervisorFeedbackCaseStore,
      completionHoldService: this.deps.completionHoldService,
    });
    this.lifecycleHandler = new LifecycleHandler({
      send: this.deps.send,
      taskStore: this.deps.taskStore,
      monitor: this.deps.monitor,
      queue: this.deps.queue,
      interactionLog: this.deps.interactionLog,
      scheduleService: this.deps.scheduleService,
      ralphLoopService: this.deps.ralphLoopService,
      launchTask: this.deps.launchTask,
      flushTasks: this.deps.agentLifecycleDeps?.flushTasks,
      broadcastToAll: this.deps.broadcastToAll,
      activityMetaProvider: this.deps.activityMetaProvider,
      takePredeleteSnapshot: this.deps.takePredeleteSnapshot,
      broadcastSnapshot: this.deps.buildSnapshotMessage && this.deps.broadcastToAll
        ? () => this.deps.broadcastToAll!(this.deps.buildSnapshotMessage!())
        : undefined,
      auditLogPath: this.deps.auditLogPath,
      deletionAuditActor: () => this.deletionAuditActor(),
      feedbackDir: this.deps.feedbackDir,
      taskSnapshotDir: this.deps.taskSnapshotDir,
      reportsDir: this.deps.reportsDir,
      reflectWorktreesDir: this.deps.reflectWorktreesDir,
      hooksDir: this.deps.hooksDir,
      readInteractionLogSnapshot: async () => {
        const logPath = this.deps.interactionLog?.getFilePath() ?? null;
        return logPath ? readInteractionLog(logPath) : [];
      },
      getLifecycleDeps: () => this.lifecycleDeps,
      tryPromotePending: (opts) => this.tryPromotePending(opts),
      ...(this.deps.loadClaudeAccounts ? { loadClaudeAccounts: this.deps.loadClaudeAccounts } : {}),
      reapWarningCoordinator: this.deps.reapWarningCoordinator,
      faaAckReapWarningCoordinator: this.deps.faaAckReapWarningCoordinator,
      hungSuspectTtlReapWarningCoordinator: this.deps.hungSuspectTtlReapWarningCoordinator,
      completionHoldService: this.deps.completionHoldService,
      getLongRunningJobReclaimCapMs: this.deps.getLongRunningJobReclaimCapMs,
    });
    this.workspaceHandler = new WorkspaceHandler({
      send: this.deps.send,
      taskStore: this.deps.taskStore,
      serverCwd: this.serverCwd,
      serverProjectId: this.deps.serverProjectId,
      projectConfigStore: this.deps.projectConfigStore,
      workspaceEnabled: this.deps.workspaceEnabled,
      attemptRepository: this.deps.attemptRepository,
      policyResolver: this.deps.policyResolver,
      leaseService: this.deps.leaseService,
      launchTask: this.deps.launchTask,
    });
    this.sweepHandler = new SweepHandler({
      send: this.deps.send,
      broadcastToAll: this.deps.broadcastToAll,
      taskStore: this.deps.taskStore,
      serverCwd: this.serverCwd,
      serverProjectId: this.deps.serverProjectId,
      workspaceEnabled: this.deps.workspaceEnabled,
      projectConfigStore: this.deps.projectConfigStore,
      attemptRepository: this.deps.attemptRepository,
      policyResolver: this.deps.policyResolver,
      leaseService: this.deps.leaseService,
    });
  }

  /**
   * Actor metadata for task-lifecycle audit rows (issue #1526 Phase B). Falls
   * back to `'unattributed'` (with a one-time-per-boot warning) when no
   * connection id is wired, same fallback the HTTP `X-Kookr-Actor` header
   * gets on the REST surface.
   */
  private deletionAuditActor(): LifecycleAuditActor {
    return resolveLifecycleActor('websocket', this.deps.connectionId);
  }

  /** Resolved server cwd with the `process.cwd()` fallback applied. */
  private get serverCwd(): string {
    return this.deps.serverCwd ?? process.cwd();
  }

  /** True if the most recent launch/relaunch was deduplicated. Reset each message. */
  get lastLaunchDuplicate(): boolean {
    return this._lastLaunchDuplicate;
  }

  /** The canonical lifecycle deps without auto-retry, or a minimal test fallback. */
  private get lifecycleDeps(): LifecycleDeps {
    if (this.deps.lifecycleDeps) return withoutAutoRetry(this.deps.lifecycleDeps);
    return {
      adapter: this.deps.adapter,
      monitor: this.deps.monitor,
      taskStore: this.deps.taskStore,
      queue: this.deps.queue,
      interactionLog: this.deps.interactionLog,
      getCleanupWorktreeOnComplete: this.deps.getCleanupWorktreeOnComplete,
      reflectWorktreesDir: this.deps.reflectWorktreesDir,
      suppressionTracker: this.deps.suppressionTracker,
      leaseService: this.deps.leaseService,
      attemptRepository: this.deps.attemptRepository,
      terminalInputCoordinator: this.deps.terminalInputCoordinator,
    };
  }

  /** Called when a new client connects — send initial snapshot. */
  handleConnect(): void {
    this.deps.send(this.buildConnectSnapshot());
  }

  /**
   * Build the full connect-time snapshot, stamped with the current delta stream
   * position (issue #1754, Stage 1). Reused by the resync escape hatch to
   * re-base an owner connection: a snapshot always re-bases, so using the
   * current seq (no advance) is safe.
   */
  buildConnectSnapshot(): SnapshotMessage {
    const streamPosition = this.deps.getStreamPosition?.();
    const connectSnapshot = createSnapshotMessage({
      monitor: this.deps.monitor,
      serverCwd: this.serverCwd,
      buildInfo: this.deps.buildInfo,
      serverStartedAt: this.deps.serverStartedAt,
      totalSpendUsd: this.deps.taskStore.getLifetimeSpendUsd(),
      availableAgentTypes: this.deps.getAvailableAgentTypes?.() ?? this.deps.availableAgentTypes,
      defaultAgentType: this.deps.getDefaultAgentType?.() ?? this.deps.defaultAgentType,
      bypassAllPermissions: this.deps.bypassAllPermissions,
      drainStatus: this.deps.getDrainStatus?.(),
      safeMode: this.deps.getSafeModeStatus?.(),
      sttUrl: this.deps.sttUrl,
      ttsUrl: this.deps.ttsUrl,
      workspaceEnabled: this.deps.workspaceEnabled,
      sweepRunning: isSweepInProgress(),
      sweepProgress: getSweepProgressSnapshot() ?? undefined,
      lastSweepRunId: getLastCompletedSweepRunId() ?? undefined,
      activityMetaProvider: this.deps.activityMetaProvider,
      coordinator: {
        taskStore: this.deps.taskStore,
        auditTailProvider: this.deps.coordinatorAuditTailProvider,
        suppressions: this.deps.coordinatorSuppressions,
      },
      getMaxActiveTasks: this.deps.getMaxActiveTasks,
      relationTaskStore: this.deps.taskStore,
      terminalInputSnapshots: this.deps.terminalInputCoordinator,
      userInputDeliveryProvider: this.deps.userInputDeliveries,
    });
    return streamPosition ? stampSnapshotPosition(connectSnapshot, streamPosition) : connectSnapshot;
  }

  /**
   * Handle a client message, catching errors and surfacing them as alerts.
   * This is the safe entry point used by the WebSocket server.
   */
  async handleMessageSafe(msg: ClientMessage): Promise<void> {
    try {
      await this.handleMessage(msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.send({
        type: 'alert',
        agentId: '',
        summary: `Error: ${message}`,
        details: '',
        severity: 'critical',
      });
    }
  }

  /**
   * Handle an incoming client message. Throws on error.
   *
   * Each case is a thin delegation to a per-family handler. The grouping
   * (anomaly / lifecycle / config / reflection / playbook / workspace) is
   * stable — when adding a new message, locate the matching handler by
   * responsibility:
   *   - AnomalyHandler — agent-level triage (respond/skip/snooze/permission)
   *   - LifecycleHandler — task lifecycle (launch/stop/complete/delete)
   *   - ConfigHandler — settings and logging side-effects
   *   - ReflectionHandler — session reflection (launches a new task)
   *   - PlaybookHandler — listing and launching playbooks
   *   - WorkspaceHandler — workspace:* Phase 1a messages
   *
   * Launch-family dispatches (launch / relaunch / launchPlaybook) record
   * whether the submission was deduplicated so ws-connection-handler can
   * skip the launchTask achievement check.
   */
  async handleMessage(msg: ClientMessage): Promise<void> {
    this._lastLaunchDuplicate = false;
    const dispatch = (m: ClientMessage) => this.handleMessage(m);
    switch (msg.type) {
      // --- Anomaly triage ---
      case 'respond':
      case 'respondAll':
      case 'directReply':
      case 'skip':
      case 'skipAll':
      case 'snooze':
      case 'cancelSnooze':
      case 'findingFeedback':
      case 'missedFinding':
      case 'permissionChoice':
        await this.anomalyHandler.handle(msg, dispatch);
        return;

      // --- Task lifecycle (launch/relaunch record duplicate flag) ---
      case 'launch':
      case 'relaunch': {
        const { duplicate } = await this.lifecycleHandler.handle(msg);
        if (duplicate) this._lastLaunchDuplicate = true;
        return;
      }
      case 'composerDraft':
        operatorDraftRegistry.recordComposerDraft(msg.taskId, msg.hasDraft);
        return;
      case 'getNext':
      case 'selectionChanged':
        if (msg.type === 'selectionChanged') {
          if (!this.deps.connectionId || !this.deps.selectionController) return;
          const state = this.deps.selectionController.updateSelection({
            connectionId: this.deps.connectionId,
            selectedTaskId: msg.selectedTaskId,
            selectedSessionId: msg.selectedSessionId,
          });
          this.deps.send({
            type: 'dashboardSelection',
            selectedTaskId: state.selectedTaskId,
            selectedSessionId: state.selectedSessionId,
            selectionVersion: state.selectionVersion,
          });
          return;
        }
        await this.lifecycleHandler.handle(msg);
        return;
      case 'emptyEnterIntent': {
        if (!this.deps.connectionId || !this.deps.selectionController || !this.deps.terminalInputCoordinator) return;
        const selection = this.deps.selectionController.getSelection(this.deps.connectionId);
        if (
          !selection
          || selection.selectedTaskId !== msg.taskId
          || selection.selectedSessionId !== msg.sessionId
          || selection.selectionVersion !== msg.selectionVersion
        ) {
          this.deps.send({
            type: 'emptyEnterDecision',
            decision: { kind: 'rejected', intentId: msg.intentId, sessionId: msg.sessionId, reason: 'stale-selection' },
          });
          return;
        }
        const decision = await this.deps.terminalInputCoordinator.handleEmptyEnterIntent(msg);
        if (decision.kind === 'valid-empty-enter') {
          const advanced = this.deps.selectionController.advanceIfSelectionStill({
            connectionId: this.deps.connectionId,
            taskId: msg.taskId,
            sessionId: msg.sessionId,
            selectionVersion: msg.selectionVersion,
            intentId: msg.intentId,
            orderedCandidateSessionIds: msg.orderedCandidateSessionIds,
          });
          if (advanced.kind === 'rejected') {
            this.deps.send({
              type: 'emptyEnterDecision',
              decision: { kind: 'rejected', intentId: msg.intentId, sessionId: msg.sessionId, reason: 'stale-selection' },
            });
            return;
          }
          const task = this.deps.taskStore.getTask(msg.taskId);
          const agentState = getSnapshotAgentsForClient({
            monitor: this.deps.monitor,
            getLongRunningJobReclaimCapMs: this.deps.getLongRunningJobReclaimCapMs,
          }).find((agent) => agent.agentId === msg.sessionId);
          if (task && agentState?.anomaly) {
            this.deps.queue.skip(msg.sessionId);
          }
          if (advanced.kind === 'advanced') {
            this.deps.send({
              type: 'dashboardSelection',
              selectedTaskId: advanced.state.selectedTaskId,
              selectedSessionId: advanced.state.selectedSessionId,
              selectionVersion: advanced.state.selectionVersion,
              advanceDiagnostics: advanced.diagnostics,
            });
          }
        }
        this.deps.send({ type: 'emptyEnterDecision', decision });
        return;
      }
      case 'completeTask':
      case 'setTaskFeedback':
      case 'requestTaskReflect':
      case 'cancelTask':
      case 'batchAbortTasks':
      case 'reopenTask':
      case 'dismissAgentSignal':
      case 'markTaskIncomplete':
      case 'clearCompletionHold':
      case 'keepTaskAlive':
      case 'deleteTask':
      case 'renameTask':
      case 'setTaskPriority':
      case 'stop':
      case 'clearCompleted':
      case 'ackTerminatedTask':
      case 'requestTaskSnapshotReflect':
      case 'worktree:inspectCleanup':
      case 'switchClaudeAccount':
        await this.lifecycleHandler.handle(msg);
        return;

      // --- Configuration ---
      case 'setProjectConfig':
      case 'rearmCircuitBreaker':
      case 'telemetry':
      case 'navigate':
        await this.configHandler.handle(msg);
        return;

      // --- Session reflection ---
      case 'reflect':
        await this.reflectionHandler.handle(msg);
        return;

      // --- Playbook discovery & launch (records duplicate flag) ---
      case 'listPlaybooks':
      case 'launchPlaybook': {
        const { duplicate } = await this.playbookHandler.handle(msg);
        if (duplicate) this._lastLaunchDuplicate = true;
        return;
      }

      // --- Workspace (Phase 1a) ---
      case 'workspace:getView':
      case 'workspace:getCleanupDetail':
      case 'workspace:runCleanupDiagnostic':
      case 'workspace:cleanupCandidate':
      case 'workspace:bulkSafeCleanup':
        await this.workspaceHandler.handle(msg);
        return;

      // --- Cross-project sweep ---
      case 'workspace:sweep':
        await this.sweepHandler.handle();
        return;

      case 'workspace:requestSweepReport':
        this.sweepHandler.handleReportRequest(msg.runId);
        return;

      case 'workspace:bulkRemoveProbablySafe':
        await this.sweepHandler.handleBulkRemove(msg.rows);
        return;
    }
  }

  /** Promote pending tasks if slots are available, `firstTaskId` first when given. */
  private async tryPromotePending(opts?: { firstTaskId?: string }): Promise<void> {
    if (!this.deps.agentLifecycleDeps || !this.deps.broadcastToAll || !this.deps.adapterRegistry) return;
    await promotePendingTasks({
      taskStore: this.deps.taskStore,
      adapterRegistry: this.deps.adapterRegistry,
      lifecycleDeps: this.deps.agentLifecycleDeps,
      broadcastToAll: this.deps.broadcastToAll,
      serverCwd: this.serverCwd,
      getMaxActiveTasks: this.deps.getMaxActiveTasks,
      ...(opts?.firstTaskId ? { firstTaskId: opts.firstTaskId } : {}),
    });
  }

  /** Broadcast an update for a specific agent. */
  broadcastUpdate(agentId: string): void {
    const snapshot = getSnapshotAgentsForClient({
      monitor: this.deps.monitor,
      activityMetaProvider: this.deps.activityMetaProvider,
      pendingSignalProvider: this.deps.taskStore,
      userInputDeliveryProvider: this.deps.userInputDeliveries,
      getLongRunningJobReclaimCapMs: this.deps.getLongRunningJobReclaimCapMs,
    });
    const state = snapshot.find((s) => s.agentId === agentId);
    if (state) {
      this.deps.send({ type: 'update', agentId, state });
    }
  }

  /**
   * Broadcast an alert for an anomaly.
   *
   * The anomaly's end-to-end correlation id (#705) is surfaced in the alert
   * `details` so operators can trace the alert back to the originating hook
   * event, and emitted as a structured log field. `broadcastUpdate` carries the
   * same id structurally via `state.anomaly.eventId`.
   */
  broadcastAlert(agentId: string, anomaly: Anomaly): void {
    const lineage = anomaly.eventId ? `, Event: ${anomaly.eventId}` : '';
    if (anomaly.eventId) {
      console.debug('[ws] alert', {
        eventId: anomaly.eventId,
        agentId,
        anomalyType: anomaly.type,
        severity: anomaly.severity,
      });
    }
    this.deps.send({
      type: 'alert',
      agentId,
      summary: anomaly.explanation,
      details: `Type: ${anomaly.type}, Count: ${anomaly.count ?? 'N/A'}${lineage}`,
      severity: anomaly.severity,
    });
  }
}
