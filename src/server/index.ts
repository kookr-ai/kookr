import { dirname, join } from 'node:path';
import { CLAUDE_ACCOUNTS_FILE_ENV, emptyClaudeAccountRegistry, loadClaudeAccounts, resolveClaudeAccountsFile } from '../core/claude-accounts.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

import {
  openTaskStateStore,
  persistTaskState,
  serializeSnoozed,
} from '../core/task-persistence.js';
import type { TaskSqliteStore } from '../core/task-sqlite-store.js';
import { reconcile, reconcileStaleOpenLaunches, type ReconciliationResult } from './reconciliation.js';
import { SessionReaperService } from './session-reaper.js';
import { createStaleProcessSummaryCache } from './stale-dtach-pressure.js';
import { readSessionReapConfigFromEnv, readResourceWatchdogConfigFromEnv, readHermesFleetOptInFromEnv, readHermesObserverTokenFromEnv } from './config.js';
import { ObservedActivityStore, DEFAULT_OBSERVED_BROADCAST_INTERVAL_MS } from './observed-activity-store.js';
import { createDelegationRuntime } from './bootstrap/create-delegation-runtime.js';
import { createResourceWatchdogService } from './resource-watchdog-service.js';
import { createResourceWatchdogHostSampler } from './resource-watchdog-sampler.js';
import { readTrailingFileBytes } from './resource-watchdog-log-tail.js';
import { FileResourceWatchdogStateStore } from '../core/resource-watchdog-state.js';
import {
  JsonlResourceWatchdogAuditSink,
  defaultResourceWatchdogAuditPath,
} from '../core/resource-watchdog-audit.js';
import type { ResourceWatchdogConfig } from '../core/resource-watchdog-types.js';
import { type AgentPreflightSnapshot, type PreflightLogger } from './agent-preflight.js';
import type { ServerMessage, SnapshotMessage, SystemResourceStatus } from '../shared/contracts/messages.js';
import type { PermissionPromptCardPort, TelegramTaskOutcome } from '../shared/contracts/telegram.js';
import type { Scope } from './viewer-data-policy.js';
import { createTerminalScopeChecker } from './terminal-scope.js';
import { ContactShareReadModel } from '../core/contact-share.js';
import { deterministicTaskName, generateTaskNameDetailed, taskNamerOutcomeOf } from '../core/task-naming.js';
import { readTaskNamerAlertThresholdMs, TaskNamerHealthTracker } from '../core/task-namer-health.js';
import type { BackendError, TerminalBackend } from '../adapters/terminal-backend.js';
import type { TerminalSessionDiagnosticsSource } from '../adapters/terminal-session-diagnostics.js';
import {
  readSnapshotShedConfigFromEnv,
  wireEventPipeline,
} from './event-pipeline.js';
import { drainLifecycles } from '../core/suggestion-telemetry.js';
import { createRoutes } from './routes.js';
import { PipelineStarvationService } from './pipeline-starvation-service.js';
import { InventPriorityHealthRefresher } from './invent-priority-health-refresher.js';
import { CompletionHeldError, cancelTask, promotePendingTasks, type AgentLifecycleDeps, type TerminalInputDeps } from './agent-lifecycle.js';
import { CompletionHoldService } from './completion-hold-service.js';
import { isCompletionHoldActive } from '../core/completion-hold.js';
import { appendAuditRow } from '../core/audit-log.js';
import { switchClaudeAccount } from './use-cases/switch-claude-account.js';
import { ClaudeAccountQuotaStore } from './claude-account-quota-store.js';
import { resetSourceForTask } from './claude-account-reset-source.js';
import { FinishedAwaitingAckTtlReclaimMetrics } from './finished-awaiting-ack-ttl-sweep.js';
import { HungSuspectTtlReclaimMetrics } from './hung-suspect-ttl-sweep.js';
import { createSessionJobSnapshotter, liveSessionIdOf } from './session-job-snapshot.js';
import { GuardedInputSender } from './guarded-input-sender.js';
import { HostFreezeBreakerService, readHostFreezeBreakerConfigFromEnv } from './host-freeze-breaker-service.js';
import { FreezeHostSampler, GpuLatencyProbe, readStartTicks, scanFreezeProcesses } from './host-freeze-sampler.js';
import { readGpuComputePids, readProcessTable } from '../adapters/process-tree.js';
import { guardChoiceDialog } from '../core/choice-dialog-guard.js';
import { FirstHookMissMetrics } from './first-hook-deadline-sweep.js';
import { WatchdogSweepMetrics } from './watchdog-sweep-metrics.js';
import {
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_PROBE_TIMEOUT_MS,
  WATCHDOG_SWEEP_BUDGET_MS,
} from './lifecycle-timers.js';
import { HungSuspectResidualAlerter } from './hung-suspect-residual-alert.js';
import { PermissionPromptWaitAlerter } from './permission-prompt-wait-alert.js';
import { LucyPermissionNotifier, pushLucyPermissionCards } from './lucy-permission-notice.js';
import { createLucyUnpromptedLog } from './lucy-unprompted.js';
import { DEFAULT_LUCY_PERMISSION_NOTICE_AFTER_SECONDS } from '../shared/contracts/lucy-permission.js';
import { createLucySaysOffline } from './lucy-says-offline.js';
import { LAUNCH_REPORTED_KINDS, LucySaysNotifier, eventOfFinding, eventOfOutcome, pullRequestFact, pushLucySays, taskEventForFinding, taskEventStillTrue } from './lucy-says.js';
import { FinishedAwaitingAckResidualAlerter } from './finished-awaiting-ack-residual-alert.js';
import { SchedulesPausedResidualAlerter } from './schedules-paused-residual-alert.js';
import { FinishedAwaitingAckAckReaperMetrics } from './finished-awaiting-ack-ack-reaper.js';
import { HungTaskReaperMetrics } from './hung-task-reaper.js';
import { WatchdogDisabledPressureAlerter } from './watchdog-disabled-pressure-alert.js';

import {
  ProviderPausedOccupancyMetrics,
  ProviderPausedStartTracker,
} from './provider-paused-ttl-sweep.js';
import { ProviderPausedOccupancyAlerter } from './provider-paused-occupancy-alert.js';
import {
  DEFAULT_PROVIDER_PAUSED_HARD_TTL_MS,
  DEFAULT_PROVIDER_PAUSED_SOFT_TTL_MS,
  MAX_PROVIDER_PAUSED_HARD_TTL_MS,
  capacityAllowsProviderPausedEarlyReclaim,
} from '../core/provider-paused-ttl.js';
import {
  DEFAULT_FINISHED_AWAITING_ACK_SOFT_TTL_MS,
  MIN_FINISHED_AWAITING_ACK_SOFT_TTL_MS,
  capacityAllowsFinishedAwaitingAckEarlyReclaim,
} from '../core/finished-awaiting-ack-ttl.js';
import {
  evaluateTaskOpenPrHold,
  OpenPrFailsafeReasonMetrics,
  type OpenPrHoldCandidate,
} from '../core/open-pr-hold.js';
import type { Task } from '../core/tasks.js';
import type { MergedPrAttribution } from '../core/completion/index.js';
import { createStoreDeliveredPrResolver } from './delivered-task-completion-sweep.js';
import { createMergedPrByBranchProbe } from './merged-pr-by-branch-probe.js';
import {
  countDeliveredPullRequests,
  createLoopDeliveryWatchdogRegistry,
  readLoopDeliveryWatchdogConfigFromEnv,
  type DeliverySnapshot,
} from '../core/loop-delivery-watchdog.js';
import { gitIn } from '../core/git-helpers.js';
import { resolveDefaultBranch } from '../core/repo-policy-resolver.js';
import { launchFreshTaskSession, launchTask, type LaunchServiceDeps } from './launch-service.js';
import { LoadoutStore } from './plugin-manager/loadout-store.js';
import { PluginFleetRuntime } from './plugin-manager/fleet-runtime.js';
import { FleetCheckService, type FleetProbeCommand } from './plugin-manager/fleet-check.js';
import { AutoUpdateStore } from './plugin-manager/auto-update-store.js';
import { registryInstalledPlugins } from './plugin-manager/registry.js';
import { ConfigEpochStore } from './plugin-manager/config-epoch.js';
import { PluginMutationService } from './plugin-manager/mutation-service.js';
import { buildAutoUpdateService } from './plugin-manager/auto-update-wiring.js';
import { autoUpdateApplyEnabled, autoUpdateSweepIntervalMs } from './plugin-manager/auto-update-flags.js';
import { PlanQuotaBindingCache } from '../core/plan-quota-binding-cache.js';
import { buildCapacityLedger } from '../core/capacity-ledger.js';
import { SpawnRateLimiter } from '../core/spawn-rate-limiter.js';
import { isWaitingOnOwnWork, resolveTaskAttentionSignals } from './task-attention-signals.js';
import { IdempotencyLedger } from '../core/idempotency-ledger.js';
import { LaunchOutcomeMetrics, bindLaunchOutcomeMetrics } from '../core/launch-outcome-metrics.js';
import { AgentBootLatencyMonitor } from '../core/agent-boot-latency.js';
import {
  GrokAuthAvailabilityCache,
  defaultGrokAuthPath,
} from '../adapters/grok-auth-availability.js';
import { DrainController } from './drain-state.js';
import { handleWsConnection, type WsConnectionDeps } from './ws-connection-handler.js';
import { createStandingOrdersStore, defaultStandingOrdersPath } from './lucy-operator/standing-orders-store.js';
import { createGuardedEventsStore, defaultGuardedEventsPath } from './guarded-events-store.js';
import { createDetectorQuarantineStore, defaultDetectorQuarantinePath } from './detector-quarantine-store.js';
import { createRuntimeBreakersStore, defaultRuntimeBreakersPath } from './runtime-breakers-store.js';
import { createLucyStateStore, defaultLucyStatePath } from './lucy-operator/lucy-state-store.js';
import { CONVERSATION_TTL_MS } from './lucy-operator/service.js';
import { attachLucySpendLedger } from '../core/lucy-operator/diagnostics.js';
import { createLucySpendLedger, defaultLucySpendLedgerPath, resolveLucyBudgetConfig } from '../core/lucy-operator/spend-ledger.js';
import { createLucyInteractionLog, defaultLucyInteractionLogPath } from './lucy-interaction-log.js';
import { resolveLucyOperatorConfig, type LucyOperatorConfigResult } from './lucy-operator/config.js';
import { QuotaAdapter } from '../adapters/quota-adapter.js';
import { saveSettings, type KookrSettings } from '../core/settings-store.js';
import { advertisedAgentTypes } from '../core/agent-types.js';
import { applySettingsSideEffects } from './settings-side-effects.js';
import { applyKillSwitchTransition, resolveSafeModeStatus, resolveScheduleAutomationProjectId } from '../core/automation-kill-switch.js';
import { OpsStatusWriter, opsStatusPath } from '../core/ops-status.js';
import { DiagnosticRunner } from './diagnostic-runner.js';
import { getDetectionStats, hydrateDetectionStats } from '../core/detection-stats.js';
import { DetectionStatsStore } from './detection-stats-store.js';
import {
  promotePendingStartupTasks,
  recordInterruptedDecisionDispositions,
  recoverLaunchAbandonedMasters,
  runStartupRecoveryPhase,
  type StartupRecoverySummary,
} from './startup-recovery.js';
import { findLivePromptDuplicate } from './crash-recovery.js';
import { StartupReadiness } from './startup-readiness.js';
import type { KookrServerInternal } from './server-test-helpers.js';
import {
  computeSnapshotBaseAgents as computeSnapshotBaseAgentsFn,
  createSnapshotMessage,
  getSnapshotAgentsForClient,
  setReapWarningProvider,
  type SnapshotMessageDeps,
} from './use-cases/get-snapshot.js';
import { ReapWarningCoordinator } from '../core/reap-warning-coordinator.js';
import { SNAPSHOT_TERMINAL_TASK_MAX_AGE_MS } from './use-cases/snapshot-projection.js';
import { type AgentState, UNOWNED_MONITOR_AGENT_SWEEP_GRACE_MS } from '../core/monitor.js';
import { collectBootTranscriptRegistrations } from './boot-transcript-registration.js';
import {
  resolveReflectWorktreeSweepIntervalHours,
  sweepReflectWorktrees,
} from './use-cases/request-task-reflect.js';
import { startBackgroundServices } from './bootstrap/start-background-services.js';
import { resolveWorkspaceContext } from './use-cases/workspace-context.js';
import {
  ScheduledWorktreeReclaimRunner,
  resolveReclaimScheduleConfig,
} from './scheduled-worktree-reclaim-runner.js';
import {
  composeMaintenancePruneHealth,
  EmergencyMaintenancePruneController,
  formatPayloadDietLogLine,
  MaintenancePruneHealth,
  resolveEmergencyPruneThrottleMs,
  resolveMaintenancePruneIntervalHours,
  type PayloadDietStats,
} from './maintenance-prune-schedule.js';
import { getFatalErrorHealth } from './fatal-error-counters.js';
import { resolveServerLogRotationEnv, ServerLogRotationHealth } from './server-log-rotation.js';
import { resolveRelayOrphanSweepIntervalHours } from './relay-orphan-sweep.js';
import {
  HostStaleDtachReaperService,
  readHostStaleDtachReaperConfigFromEnv,
  resolveHostStaleDtachReapIntervalMinutes,
} from './host-stale-dtach-reaper.js';
import { pruneAgedTaskRecords } from './use-cases/prune-aged-task-records.js';
import {
  archiveTerminalTasks,
  compactTaskArchive,
  TASK_ARCHIVE_DIRNAME,
} from './use-cases/task-archive.js';
import { readTranscriptCaptureConfig } from './use-cases/transcript-capture-config.js';
import {
  OPENCODE_TRANSCRIPT_CAPTURE_INTERVAL_MS,
  runTranscriptCaptureSweep,
  runTranscriptRetentionSweep,
  selectCaptureSession,
} from './use-cases/capture-transcript-sweep.js';
import { runTranscriptBackfill } from './use-cases/transcript-backfill.js';
import { hasCompleteSnapshot } from './use-cases/transcript-store.js';
import { createProdSmokeTickFromEnv } from './prod-smoke-tick.js';
import { createDeployLagDetectorFromEnv } from './deploy-lag-detector.js';
import { createIntegrationTrainMonitorFromEnv } from './integration-train-monitor.js';
import { createRepoPathResolver } from './pr-delivery-tracker.js';
import { createDeployConvergenceControllerFromEnv } from './deploy-convergence-controller.js';
import { isTerminalStatus } from '../core/task-status.js';
import { InterruptedTasksService, resolveInterruptedTasksPolicy } from './interrupted-tasks/interrupted-tasks-service.js';
import { createInterruptedTasksAskPort, interruptedChoiceFromAsk } from './interrupted-tasks/interrupted-tasks-ask.js';
import { describeReopenResume } from './resume-context.js';
import type { TaskLifecycleCommandResult } from './use-cases/task-lifecycle-commands.js';
import { GhUmbrellaChainClient } from '../adapters/github-umbrella-chain-client.js';
import {
  buildUmbrellaChainProjectInventory,
  UmbrellaChainAdvancer,
  UMBRELLA_CHAIN_ADVANCER_STALE_MS,
  umbrellaChainAdvancerModeFromEnv,
  umbrellaChainBlockedAlertThresholdMsFromEnv,
} from './use-cases/umbrella-chain-advancer.js';
import { RelaunchArbiter } from './relaunch-arbiter.js';
import { ProviderResetScheduler, resolveProviderResetMs, buildProviderResumeLaunch } from './provider-reset-scheduler.js';
import { validatePersistedLaunchIntent } from '../core/task-launch-intent.js';
import { RalphLoopService } from './ralph-loop-service.js';
import { PlaybookChainService } from './playbook-chain-service.js';
import { isProviderPaused } from '../core/provider-pause.js';
import { surfaceDirtyWorktreeOnHeadlessCompletion } from './dirty-worktree-completion-finding.js';
import { createSystemResourceSampler, RESOURCE_STATUS_INTERVAL_MS } from './system-resource-sampler.js';
import { createFleetVitalsService } from './bootstrap/create-fleet-vitals-service.js';
import type { FleetVitalsGpuSource } from './fleet-vitals-service.js';
import { createMemoryLedger, readMemoryLedgerConfigFromEnv } from './memory-ledger.js';
import {
  createResourceStatusService,
  type ResourceStatusSampler,
} from './resource-status-service.js';
import { createOperationalAlertEvaluator } from './operational-alert-rules.js';
import { bindOperationalAlertSink } from './operational-alert-sink.js';
import { ProviderHealthTracker } from '../core/provider-health.js';
import { loadavg, cpus, homedir } from 'node:os';
import { readMaxHostLoadPerCpuFromEnv, readReadyQueueMaxLoadPerCpuFromEnv } from './config.js';
import { LessonSpoolService } from './lesson-spool-service.js';
import { defaultSpoolDir } from '../core/lesson-write-spool.js';
import { SignalOutboxService } from './signal-outbox-service.js';
import { SUPERVISION_TICK_INTERVAL_MS, SupervisionService } from './supervision-service.js';
import { createSentinelFactsPort } from './sentinel/sentinel-facts.js';
import { SENTINEL_TICK_INTERVAL_MS, SentinelService, isSentinelDisabled } from './sentinel/sentinel-service.js';
import { preparePlaybookLaunchWithMetadata } from './use-cases/playbook-launch.js';
import {
  createProviderTransientRetryHandler,
  createProviderTransientAlertHandler,
} from './provider-transient-retry.js';
import { defaultSignalOutboxDir } from '../core/signal-outbox.js';
import type { SignalDeliveryService } from '../observability/signal-delivery/index.js';
import { wireSignalDelivery } from './bootstrap/signal-delivery-wiring.js';
import { PersistenceHealthTracker } from '../core/persistence-health.js';
import { TimerHealthTracker, timerHealthStatePath } from '../core/timer-health.js';
import { TaskStateSaveScheduler } from './task-state-save-scheduler.js';
import { LaunchDependencyAdmission } from '../core/launch-dependency-admission.js';
import { createIssueClaimServices, createUpstreamOfResolver, isIssueClaimsEnabled, type IssueClaimServices } from './issue-claim-wiring.js';
import { EnvironmentBlockerRegistry } from '../core/environment-blocker-registry.js';
import {
  createOwnerEscalationNotifier,
  controlRoomLogChannel,
} from '../core/escalation-owner-channel.js';
import {
  defaultRetroVerifyQueueDir,
  readPendingRetroVerify,
} from '../core/retro-verify-queue.js';
import { decorateClaim } from './issue-claim-decorator.js';
import { resolveClaimRepo } from './use-cases/resolve-claim-repo.js';
import { getProjectId, projectIdToOwnerRepo } from '../core/project-identity.js';
import { acquireSingleWriterLock } from './single-writer-lock.js';
import {
  getOperationalAlertConfig,
  resetOperationalAlertConfig,
} from './operational-alert-config.js';
import {
  DataDirectoryDiskAdmissionTracker,
  readAdmissionControlConfigFromEnv,
  readDiskAdmissionConfigFromEnv,
} from './task-admission.js';
import { readLoadShedConfigFromEnv } from './websocket-load-shed.js';
import {
  createNonCriticalTimerPauseGate,
  readNonCriticalTimerPauseConfigFromEnv,
} from './non-critical-timer-pause.js';
import { readDashboardFanoutConfigFromEnv } from './websocket-backpressure-config.js';
import { readWsDeltaEnabledFromEnv } from './snapshot-delta.js';
import {
  FindingEvidenceReviewQueueStore,
  FindingEvidenceReviewSampler,
  readFindingEvidenceReviewSamplerConfigFromEnv,
} from './finding-evidence-review-sampler.js';
import {
  getOrCreateFindingEvidenceReviewHmacKey,
  readFindingEvidenceReviewConfigFromEnv,
} from './finding-evidence-review-service.js';
import { ReviewLogStore } from './review-log-store.js';
import { SupervisorFeedbackCaseStore } from './supervisor-feedback-case-store.js';
import { UserInputDeliveryService } from './user-input-delivery-service.js';
import { type OssSourceWatcherFs } from './oss-source-watcher.js';
import { migrateLegacyProtectedWorktree } from '../adapters/worktree-marker.js';
import { cleanupReconciledTaskWorktrees, reclaimEndedChainWorktree } from '../adapters/git-worktree.js';
import { createContributionWorkspaceServices } from './bootstrap/create-contribution-workspace-services.js';
import { createAutoRetryFreeCompleteTask, createServerLifecycleDeps, withLifecycleOverrides } from './bootstrap/create-lifecycle-deps.js';
import type { ScheduleService } from './schedule-service.js';
import { createAgentRuntime, type AgentRuntimeDeps } from './bootstrap/create-agent-runtime.js';
import type { CodexRolloutScanner } from '../adapters/codex-rollout-scanner.js';
import { createCoreStores } from './bootstrap/create-core-stores.js';
import { createSessionLivenessProbe } from './session-liveness-probe.js';
import { createGitHubRuntime } from './bootstrap/create-github-runtime.js';
import { createHookRuntime } from './bootstrap/create-hook-runtime.js';
import { createOssServices, createOssSourceWatchers } from './bootstrap/create-oss-services.js';
import { createRealtimeServices, DEFAULT_SNAPSHOT_PAYLOAD_SIZE_LIMITS } from './bootstrap/create-realtime-services.js';
import { createScheduleRuntime } from './bootstrap/create-schedule-runtime.js';
import { IdleRefineryRunner } from './idle-refinery-runner.js';
import { PostRecoveryService } from './post-recovery-service.js';
import { PostResumeRefillService, readPostResumeRefillEnabledFromEnv } from './post-resume-refill-service.js';
import { ReadyQueueService, buildReadyQueueGateInputs } from './ready-queue-service.js';
import { READY_QUEUE_FILE_NAME } from '../core/ready-queue.js';
import { filterLaunchableAgentTypes } from '../adapters/grok-auth-availability.js';
import { resolveUmbrellaDecomposeLaunch } from './umbrella-decompose-launch.js';
import { startHttpAndWebSockets } from './bootstrap/start-http-and-websockets.js';
import { createLucyLive } from './lucy-live/create-lucy-live.js';
import { loadSileroVad } from '../adapters/lucy-live/silero-vad.js';
import { createLucyLiveRuntime } from './lucy-live/runtime.js';
import type { LucyEarsHandle } from './lucy-ears-manager.js';
import { DEFAULT_TTS_VOICE } from './tts-manager.js';
import type { SystemdNotifier } from './systemd-notify.js';
import type { BootClassification } from './boot-marker.js';
import { configuredDashboardOrigin, startRemoteChatTrigger } from './bootstrap/start-remote-chat-trigger.js';
import { WisdomReviewService } from './wisdom-review/review-service.js';
import { createBinWisdomRunner, WisdomStoreReader } from './wisdom-review/wisdom-reader.js';
import { resolveWisdomReportsDir } from '../core/wisdom-review/paths.js';
import { isDefaultOnFlagEnabled } from '../core/default-on-flag.js';
import { wisdomReviewDashboardUrl, type WisdomReviewNotifier, type WisdomReviewView } from '../shared/contracts/wisdom-review.js';
import { readOperatorInbox } from './operator-inbox.js';
import { createLucyOperatorHolder } from './lucy-operator/holder.js';
import { needsReasonOf } from './lucy-operator/launch-controller.js';
import { operatorNeeds, projectOf } from './lucy-operator/look-source.js';
import { createTelegramLucyPort } from './telegram-lucy-port.js';
import { createAskTaskPorts, createTelegramTaskBridge, type TelegramTaskBridge } from './telegram-task-bridge.js';
import { AskStore } from './asks/ask-store.js';
import { AskService } from './asks/ask-service.js';
import type { AskNotifier } from '../shared/contracts/asks.js';
import { listOperatorAsks } from '../core/operator-asks.js';
import { createOperatorAsksPort, pushOperatorAsks } from './asks/operator-asks-port.js';
import {
  TaskTailStore,
  readTaskTailConfigFromEnv,
} from '../core/task-tail-store.js';
import {
  buildCollaborationDiagnostics,
  startConfiguredPrivateNetworkCollaborationListener,
  type CollaborationListenerHandle,
} from './collaboration-listener.js';
import { startPrivateNetworkSharedTaskUpdatePoller } from './collaboration-update-poller.js';
import { readPrivateNetworkCollaborationConfig } from './collaboration-config.js';
import { projectTaskForRemoteShare } from './share-projection.js';
import { CollaborationAuditLog } from './collaboration-audit-log.js';
import { ViewerGrantStore } from '../core/viewer-grants.js';
import { ContactIdentityStore } from './contact-identity-store.js';
import { CollaborationShareStore } from './collaboration-share-store.js';
import type { CollaborationAuthFailureDiagnostic } from '../shared/contracts/collaboration-profile.js';
import type { NodeId } from '../remote/ids.js';
import { createRemoteRelayRuntime, type RemoteRelayRuntime } from './remote-relay-runtime.js';
import { RuntimeAttentionMissSampler } from './attention-miss-runtime-sampler.js';
import { CoordinatorSuppressionStore } from './coordinator/suppression-store.js';
import { TerminalInputCoordinator, type TerminalInputCoordinatorPort } from './terminal-input-coordinator.js';
import type { TerminalHostBackend } from './terminal-host.js';
import { handleTerminalInput, handleTerminalKeystroke } from './agent-lifecycle.js';
import { TerminalInputRttMetrics } from './terminal-input-rtt-metrics.js';
import { DashboardSelectionController } from './dashboard-selection-controller.js';
import { DeliveryTraceBuffer } from '../core/delivery-trace.js';
import { SessionHealthTracker } from '../core/session-health.js';
import { SessionHealthService } from './session-health-service.js';
import type { ApiAuthConfig } from './auth.js';
import type { SessionAuthConfig } from './auth-session.js';
import {
  WebhookNotifier,
  buildDashboardBaseUrl,
  readWebhookConfigFromEnv,
  resolveWebhookRouting,
} from '../integrations/webhook/index.js';

// --- Exported types ---

export interface KookrConfig {
  port: number;
  host: string;
  kookrDir: string;
  tasksFile: string;
  hooksDir: string;
  settingsDir: string;
  serverCwd: string;
  frontendDir: string;
  saveIntervalMs: number;
  livenessIntervalMs: number;
  /**
   * Session I/O backend. V8 made this the single transport — all session
   * lifecycle, writes, captures, and WebSocket attaches go through it.
   *
   * See docs/rfc/rfc-v8-tmux-removal.md and docs/adr/014-local-dtach-backend.md.
   *
   * The `Partial<TerminalSessionDiagnosticsSource>` is a deliberate, explicit
   * opt-in for raw per-session transport diagnostics — that capability lives
   * off the generic `TerminalBackend` port so plain port handles cannot reach
   * adapter internals (issue #1828). Concrete backends (LocalDtachBackend)
   * provide it; the fake test backend does not.
   */
  terminalBackend: TerminalBackend & Partial<TerminalSessionDiagnosticsSource>;
  /** Experimental isolated owner; absent retains the in-process rollback path. */
  terminalHost?: TerminalHostBackend;
  terminalInputCoordinator?: TerminalInputCoordinatorPort;
  /**
   * Absolute path to `terminalBackend`'s dtach socket/manifest directory
   * (`LocalDtachBackend.getInstanceDir()`), when the backend is dtach-backed.
   * Used by the boot-only stale-attach-client sweep (issue #1720) to scope its
   * process-table scan to sessions this instance owns. Absent (e.g. in tests
   * using a non-dtach fake backend) simply skips that sweep.
   */
  terminalInstanceDir?: string;
  /** Optional STT service WebSocket URL (e.g. ws://localhost:8003). Enables speech-to-text when set. */
  sttUrl?: string;
  /** Managed Lucy's ears (KOOKR_LUCY_EARS=true); Lucy live follows its state. */
  lucyEars?: LucyEarsHandle;
  /**
   * Lucy's operator conversation (issue #3660). Default: resolved from the environment
   * (`KOOKR_LUCY_OPERATOR` and friends). Tests pass it to point the model at a fake provider.
   */
  lucyOperatorConfig?: LucyOperatorConfigResult;
  /** Selected bundled HTTP model; forwarded only to Telegram using that endpoint. */
  sttTranscription?: { url: string; model: string };
  /** Optional TTS service HTTP URL (e.g. http://localhost:8004). Advertised as a Phase 6 speech capability when set. */
  ttsUrl?: string;
  /** Pocket TTS voice. Defaults to the bundled Matilda voice. */
  ttsVoice?: string;
  /** Surgical kill-switch for the speak-finding feature. Default true; set via `KOOKR_SPEAK=false`. */
  speakFindingEnabled?: boolean;
  /** Use FakeTerminalBridge instead of a real session attach. For E2E tests and demo mode. */
  useFakeTerminalBridge?: boolean;
  /** Path or command name for the Claude Code binary. Defaults to 'claude'. */
  agentBin?: string;
  /** Path or command name for the Codex binary. Defaults to 'codex'. */
  codexBin?: string;
  /** Path or command name for the experimental Grok Build binary. Defaults to 'grok'. */
  grokBin?: string;
  agyBin?: string;
  /**
   * Opt-in: bypass ALL permission prompts in spawned agents. When true,
   * Claude Code launches with --dangerously-skip-permissions and Codex
   * launches with --dangerously-bypass-approvals-and-sandbox (instead of
   * --full-auto). Defaults to false.
   */
  bypassAllPermissions?: boolean;
  /**
   * Root of the user's Claude config (scanned for `*-recon/recon-report.md`
   * to discover skill-tracked OSS repos, and checked for `.credentials.json`
   * by `QuotaAdapter`). Defaults to `~/.claude`.
   */
  claudeDir?: string;
  /**
   * Test seam for the startup adapter-binary preflight. Production calls
   * `process.exit(1)` when an env-configured agent binary is unreachable;
   * tests pass a throwing fake to assert the policy without exiting the
   * test runner. Defaults to `process.exit`.
   */
  preflightOnFatal?: (snapshot: AgentPreflightSnapshot & { status: 'absent' }) => never;
  /** Test seam for capturing preflight log lines. */
  preflightLogger?: PreflightLogger;
  /** Fake-server fixtures for agent availability. Production probes installed binaries. */
  agentPreflight?: Pick<AgentRuntimeDeps, 'claudeProbeExec' | 'codexProbeExec' | 'grokInstalledState' | 'agyProbeExec' | 'agentAvailability'>;
  /** Test-owned rollout scanner so browser tests do not read the operator's sessions. */
  costComparisonScanner?: Pick<CodexRolloutScanner, 'scan' | 'bindTasks'>;
  /** Test seam for OSS source fs.watch wiring. */
  ossSourceWatcherFs?: Partial<OssSourceWatcherFs>;
  /** Test seam for OSS source watcher debounce. Defaults to 250 ms. */
  ossSourceWatcherDebounceMs?: number;
  /** Server-lifecycle abort signal — see `VoiceWarmupOpts.lifecycleSignal` and issue #188. */
  lifecycleSignal?: AbortSignal;
  /** Test seam for deterministic resource-status samples. Production uses the host sampler. */
  resourceStatusSampler?: ResourceStatusSampler;
  /** Test seam for faster resource-status polling. Production uses RESOURCE_STATUS_INTERVAL_MS. */
  resourceStatusIntervalMs?: number;
  /** Test seam for the fleet vitals GPU reading. Production runs `nvidia-smi`. */
  fleetVitalsGpuProbe?: FleetVitalsGpuSource;
  /**
   * Resolved API-token auth posture (issue #708). When `required` is true (a
   * non-loopback bind), state-changing routes and the WebSocket upgrade require
   * a bearer token. Absent defaults to no auth (loopback flow). Resolved in
   * `src/server/start.ts` via `resolveApiAuth`.
   */
  apiAuth?: ApiAuthConfig;
  /**
   * Browser cookie-exchange + CSRF posture (issue #804). Resolved in
   * `src/server/start.ts` on a non-loopback bind; threaded into the routes layer
   * to enable `POST /api/auth/session` and the owner-mutation CSRF guard.
   */
  sessionAuth?: SessionAuthConfig;
  /**
   * Test seam for the launch cwd existence check (RFC F12). The E2E test
   * server passes a no-op because its specs launch into the fictional
   * `/test/project` against FakeTerminalBackend. Production omits this and
   * gets the real check. See `LaunchServiceDeps.validateLaunchCwd`.
   */
  validateLaunchCwd?: (cwd: string) => Promise<void>;
  /**
   * Optional systemd readiness/watchdog notifier (issue #2491). Created in
   * `start.ts` and threaded to the liveness tick, which pings `WATCHDOG=1` each
   * fire. Absent (tests, non-systemd runs) ⇒ no watchdog pings are sent.
   */
  systemdNotifier?: SystemdNotifier;
  /**
   * Boot classification for the current process (issue #2790): whether the
   * *previous* process exited cleanly (`clean`), was killed by a crash / OOM /
   * SIGKILL (`dirty`), or cannot be determined (`unknown`). Computed in
   * `start.ts` from the persisted clean-shutdown marker before this call, so it
   * reflects the state at bind time. Projected onto `/api/health.boot`. Absent
   * (tests / partial harnesses) ⇒ the block is omitted.
   */
  bootClassification?: BootClassification;
}

function getOrCreatePrivateNetworkNodeId(kookrDir: string): NodeId {
  const nodeIdPath = join(kookrDir, 'private-network-node-id');
  try {
    const existing = readFileSync(nodeIdPath, 'utf-8').trim();
    if (existing) return existing as NodeId;
  } catch {
    // Created below.
  }
  mkdirSync(kookrDir, { recursive: true });
  const nodeId = `kookr-private-node-${randomBytes(16).toString('hex')}`;
  writeFileSync(nodeIdPath, `${nodeId}\n`, { encoding: 'utf-8', mode: 0o600 });
  return nodeId as NodeId;
}

/** Narrow public interface — only what production consumers need. */
export interface KookrServer {
  close(): Promise<void>;
  broadcastToAll(msg: ServerMessage): void;
}

// --- Helpers ---

/** Single-line human-readable rendering of a BackendError for log output. */
function formatBackendErrorLine(err: BackendError): string {
  switch (err.kind) {
    case 'dtach-unavailable':
      return `[terminal-backend] dtach binary unavailable: ${err.binary}`;
    case 'session-attach-failed':
      return `[terminal-backend] session ${err.id} attach failed after ${err.retries} retries`;
    case 'session-gone':
      return `[terminal-backend] session ${err.id} is gone`;
    case 'session-attach-recovered':
      return `[terminal-backend] session ${err.id} attach recovered (attempt ${err.attempt})`;
    case 'write-timed-out':
      return `[terminal-backend] write to session ${err.id} timed out after ${err.durationMs}ms`;
    case 'manifest-corrupt':
      return `[terminal-backend] manifest corrupt; recovered ${err.recoveredCount} entries from socket dir`;
    case 'launch-abandoned-recovered':
      return `[launch-recovery] reaped launch-abandoned dtach master ${err.id}`;
    case 'launch-abandoned-recovery-failed':
      return `[launch-recovery] failed to reap launch-abandoned dtach master ${err.id}: ${err.error}`;
    case 'session-recovery-repaired':
      return `[terminal-backend] session ${err.id} attach transport repaired after restart (${err.attempts} attempt(s))`;
    case 'session-recovery-unverified':
      return `[terminal-backend] session ${err.id} could not be verified live after restart `
        + `(${err.attempts} repair attempt(s); ${err.failureReason}) — agent preserved, attach transport unrevived`;
    case 'startup-recovery-failed':
      return `[terminal-backend] startup recovery failed (contained; backend degraded but fail-open): ${err.reason}`;
  }
}

// --- Server factory ---

export function notifyBootReconciledTaskOutcomes(
  onTaskOutcome: ((taskId: string, outcome: TelegramTaskOutcome) => void) | undefined,
  reconcileResult: Pick<ReconciliationResult, 'tasksCompleted' | 'tasksTerminated'>,
): void {
  if (!onTaskOutcome) return;
  for (const id of reconcileResult.tasksCompleted) {
    try {
      onTaskOutcome(id, { kind: 'completed' });
    } catch (err) {
      console.warn('[telegram] boot reconcile outcome notification failed:', err);
    }
  }
  for (const id of reconcileResult.tasksTerminated) {
    try {
      onTaskOutcome(id, { kind: 'failed' });
    } catch (err) {
      console.warn('[telegram] boot reconcile outcome notification failed:', err);
    }
  }
}

export async function createKookrServer(config: KookrConfig): Promise<KookrServer> {
  return createKookrServerInternal(config);
}

/** Returns the full internal server — use in tests that need direct access to subsystems. */
export async function createKookrServerInternal(config: KookrConfig): Promise<KookrServerInternal> {
  const {
    port, host, kookrDir, tasksFile, hooksDir, settingsDir,
    serverCwd, frontendDir, saveIntervalMs, livenessIntervalMs,
    terminalBackend, terminalInstanceDir, sttUrl, ttsUrl, useFakeTerminalBridge, agentBin, codexBin, grokBin, agyBin, bypassAllPermissions,
    claudeDir, preflightOnFatal, preflightLogger,
    ossSourceWatcherFs, ossSourceWatcherDebounceMs,
    resourceStatusSampler,
    resourceStatusIntervalMs,
    fleetVitalsGpuProbe,
    lifecycleSignal,
    systemdNotifier,
    bootClassification,
  } = config;
  const apiAuth: ApiAuthConfig = config.apiAuth ?? { required: false };

  // R27 (rfc-issue-ownership-lock): assert exactly one server process owns
  // this data dir BEFORE any boot-time task mutation (reconcile, claim
  // rebuild) touches it — the port bind only enforces exclusivity later.
  const releaseSingleWriterLock = acquireSingleWriterLock(kookrDir);

  // Durable terminal tails for completed tasks (rfc-task-tail-retrieval).
  const taskTailConfig = readTaskTailConfigFromEnv(process.env, kookrDir);
  const taskTailStore = new TaskTailStore({
    dir: taskTailConfig.dir,
    retentionDays: taskTailConfig.retentionDays,
    maxBytes: taskTailConfig.maxBytes,
  });
  let taskTailPurgeTimer: ReturnType<typeof setInterval> | undefined;
  let opencodeTranscriptCaptureTimer: ReturnType<typeof setInterval> | undefined;
  if (taskTailConfig.purgeIntervalMs > 0) {
    // First sweep after one interval (not at boot) so startup stays light.
    taskTailPurgeTimer = setInterval(() => {
      void taskTailStore.purgeExpired().then((removed) => {
        if (removed > 0) {
          console.log(`[task-tail] purged ${removed} expired terminal tail(s)`);
        }
      }).catch((err) => {
        console.warn(
          '[task-tail] purge failed:',
          err instanceof Error ? err.message : err,
        );
      });
    }, taskTailConfig.purgeIntervalMs);
    // Don't keep the process alive solely for purge ticks.
    taskTailPurgeTimer.unref?.();
  }

  const coreStores = await createCoreStores({
    kookrDir,
    hooksDir,
    settingsDir,
    frontendDir,
    processLivenessProbe: createSessionLivenessProbe(terminalBackend),
  });
  const coordinatorSuppressions = new CoordinatorSuppressionStore(kookrDir);
  let currentSettings = coreStores.currentSettings;
  // Shared live 12h cap thunk reused by every completion-hold, ledger, and sweep boundary.
  const getLongRunningJobReclaimCapMs = () => currentSettings.longRunningJobReclaimCapHours * 3_600_000;
  let completionHoldService: CompletionHoldService | undefined;
  let settingsLoadedFromDefaults = coreStores.settingsLoadedFromDefaults;
  let settingsLoadWarnings = coreStores.settingsLoadWarnings;
  // Issue #2085: corrupt/unreadable settings force fail-closed SAFE MODE until
  // a successful settings write recovers. Tracked separately from the settings
  // blob so it is not persisted to disk.
  let settingsLoadError: string | undefined = coreStores.settingsLoadError;
  if (settingsLoadError) {
    console.warn(
      `[settings] SAFE MODE fail-closed at boot: ${settingsLoadError}`,
    );
  }
  const {
    interactionLog,
    telemetryLog,
    buildInfo,
    serverStartedAt,
    settingsFile,
    circuitBreakerRegistry,
    githubBreaker,
    permissionAlertBreaker,
    taskStore,
    worktreeRegistry,
    queue,
    suppressionTracker,
    monitor,
    watchdog,
    ralphCycler,
    tokenTracker,
    budgetChecker,
    progressBudgetBurnDiagnostics,
    projectConfigStore,
    projectSidebarStore,
    shadowRegistry,
    httpPushTracker,
    llmClient,
  } = coreStores;
  const getMaxActiveTasks = () => currentSettings.maxActiveTasks;
  const getCleanupWorktreeOnComplete = () => currentSettings.cleanupWorktreeOnComplete;
  // Live getter for the completion-ready auto-close delay. Reads the live
  // `currentSettings` binding (reassigned by the settings PUT path) so an
  // operator's change takes effect on the next liveness tick without a restart.
  const getAutoCloseCompletionReadyDelayMs = () => currentSettings.autoCloseCompletionReadyDelayMin * 60_000;
  // Live getter for the completion-ready TTL escalation threshold (issue
  // #1526 Phase A / FM5). Same live-binding pattern as the delay above.
  const getCompletionReadyTtlMs = () => currentSettings.completionReadyTtlMinutes * 60_000;
  // Live getters for the hung-task reaper (issue #1526 Phase A / FM6).
  const getHungTaskReapEnabled = () => currentSettings.hungTaskReapEnabled;
  const getHungTaskReapMs = () => currentSettings.hungTaskReapMinutes * 60_000;
  // Grace-period warning phase (RFC rfc-reap-grace-warning.md). One coordinator
  // per server process (its single-instance invariant), shared by the watchdog
  // tick, the veto handler, and the snapshot projection.
  const reapWarningCoordinator = new ReapWarningCoordinator();
  // FAA ack-path reaper (issue #2170): a SEPARATE grace/veto coordinator for
  // the finishedAwaitingAck close path, so the two populations never share a
  // warning. A task is either hung OR finishedAwaitingAck (mutually exclusive
  // capacity classes), so one snapshot `reapWarning` field carries either — the
  // projection below stamps `kind` from whichever coordinator holds it.
  const faaAckReapWarningCoordinator = new ReapWarningCoordinator();
  // hungSuspect TTL reclaim (issue #4241): a third grace/veto coordinator for
  // the short silence reclaim, so its warnings never meet the 3h reaper's
  // maintenance pass. A parent task or the operator extends it over
  // POST /api/tasks/:id/keep-alive.
  const hungSuspectTtlReapWarningCoordinator = new ReapWarningCoordinator();
  const faaAckReaperMetrics = new FinishedAwaitingAckAckReaperMetrics();
  // Hung-task reap-failure counters (issue #3154): a single process-lifetime
  // instance shared by the reaper (writes on a terminate rejection) and
  // `/api/health` (reads the snapshot).
  const hungTaskReaperMetrics = new HungTaskReaperMetrics();
  setReapWarningProvider({
    view(taskId: string, nowMs: number) {
      const ttl = hungSuspectTtlReapWarningCoordinator.view(taskId, nowMs);
      if (ttl) return { ...ttl, kind: 'hung_suspect_ttl' as const };
      const hung = reapWarningCoordinator.view(taskId, nowMs);
      if (hung) return { ...hung, kind: 'hung_task' as const };
      const faa = faaAckReapWarningCoordinator.view(taskId, nowMs);
      if (faa) return { ...faa, kind: 'finished_awaiting_ack' as const };
      return undefined;
    },
  });
  const getHungTaskReapWarningEnabled = () => currentSettings.hungTaskReapWarningEnabled;
  const getHungTaskReapGraceMs = () => currentSettings.hungTaskReapGraceSeconds * 1000;
  const getFinishedAwaitingAckAckReaperEnabled = () =>
    currentSettings.finishedAwaitingAckAckReaperEnabled;
  const getFinishedAwaitingAckAckReapMs = () =>
    currentSettings.finishedAwaitingAckAckReapMinutes * 60_000;
  const getFinishedAwaitingAckAckReapGraceMs = () =>
    currentSettings.finishedAwaitingAckAckReapGraceSeconds * 1000;
  // Live getter for the post-merge cleanup budget (issue #1560). Same
  // live-binding pattern — applies on the next liveness tick.
  const getPostMergeCleanupBudgetMs = () => currentSettings.postMergeCleanupBudgetMinutes * 60_000;
  // Live getter for the post-merge "finished" settle time (issue #3930).
  const getMergedFinishedSettleMs = () => currentSettings.mergedFinishedSettleMinutes * 60_000;
  // Live getter for the adapter-launch hard timeout (issue #1526 Phase C /
  // #1528). Same live-binding pattern — applies to the next launch.
  const getLaunchTimeoutMs = () => currentSettings.launchTimeoutSeconds * 1000;
  // Live getter for the scheduled-task starvation dead-man window (issue
  // #1526 Phase C). Read on every scheduler tick.
  const getDeadManScheduleMs = () => currentSettings.deadManScheduleMinutes * 60_000;
  // Live getter for the per-schedule liveness stale-alarm floor (issue #2694).
  // Read on every scheduler tick; 0 disables the alarm.
  const getStaleScheduleFloorMs = () => currentSettings.staleScheduleAlarmMinutes * 60_000;
  // Live getter for the bounded provider-park-age alarm (issue #3034). Read on
  // every scheduler tick; 0 disables the alarm.
  const getProviderParkAlarmMs = () => currentSettings.providerParkAlarmMinutes * 60_000;
  // Live getter for the per-schedule consecutive-failure alert threshold (issue
  // #1665). Read on every recorded terminal run so a settings PUT applies next.
  const getScheduleFailureAlertThreshold = () => currentSettings.scheduleFailureAlertThreshold;
  // Honest server-side backpressure (issue #1526 Phase C / C3). All read the
  // live `currentSettings` binding, so a settings PUT applies to the next
  // launch / liveness tick without a restart.
  const getMaxPendingTasks = () => currentSettings.maxPendingTasks;
  const getPendingTaskTtlMs = () => currentSettings.pendingTaskTtlMinutes * 60_000;
  // Live getter for the finishedAwaitingAck TTL reclaim (issue #1884). Same
  // live-binding pattern — applies to the next liveness tick without a restart.
  const getFinishedAwaitingAckTtlMs = () => currentSettings.finishedAwaitingAckTtlMinutes * 60_000;
  // Live getter for the hungSuspect TTL reclaim (issue #1935). Same pattern.
  const getHungSuspectTtlMs = () => currentSettings.hungSuspectTtlMinutes * 60_000;
  // Live getter for the post-spawn first-hook ack deadline (issue #2036).
  const getFirstHookDeadlineMs = () => currentSettings.firstHookDeadlineSeconds * 1000;
  // Watchdog sweep fairness (issue #2770). Env-tunable so a slow terminal
  // backend can be given more headroom without a rebuild, but bounded so a
  // misconfiguration cannot re-introduce the starvation the feature prevents.
  // A single agent's two probes (capture + drain) run in series, so the probe
  // deadline is clamped to HALF the watchdog interval — that keeps one wedged
  // agent's worst-case sweep (2 × probe) within a single interval so the sweep
  // finishes before the next tick. The sweep budget is clamped to the full
  // interval. `0` (env) disables each — probe: await as before; budget: check
  // every agent each tick (still bounded per agent by the probe deadline).
  const getWatchdogProbeTimeoutMs = (): number => {
    const raw = process.env.KOOKR_WATCHDOG_PROBE_TIMEOUT_MS;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.min(Math.floor(parsed), Math.floor(WATCHDOG_INTERVAL_MS / 2));
      }
    }
    return WATCHDOG_PROBE_TIMEOUT_MS;
  };
  const getWatchdogSweepBudgetMs = (): number => {
    const raw = process.env.KOOKR_WATCHDOG_SWEEP_BUDGET_MS;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.min(Math.floor(parsed), WATCHDOG_INTERVAL_MS);
      }
    }
    return WATCHDOG_SWEEP_BUDGET_MS;
  };
  // Reserved self-maintenance capacity (issue #1564). Same live-binding
  // pattern — applies to the next launch without a restart.
  const getReservedActiveSlots = () => currentSettings.reservedActiveSlots;
  const getReservedSlotSources = () => currentSettings.reservedSlotSources;
  // Per-source spawn budget — one limiter instance per server so window state
  // is shared across REST, WS, and internal launch paths.
  const spawnRateLimiter = new SpawnRateLimiter({
    getLimit: () => currentSettings.spawnBurstLimit,
    getWindowMs: () => currentSettings.spawnBurstWindowMinutes * 60_000,
  });
  // #681: live getter for the per-agent-type effort defaults. Reads the live
  // `currentSettings` binding so an operator's settings PUT takes effect on the
  // next launch without a restart (the PUT path reassigns `currentSettings`).
  const getAgentEffort = () => currentSettings.agentEffort;
  // Issue #1773: keystroke → write-ack RTT histogram. Owned here so the same
  // instance both records (via the coordinator) and reports (via route deps).
  const terminalInputRttMetrics = new TerminalInputRttMetrics();
  const terminalInputCoordinator = config.terminalInputCoordinator ?? new TerminalInputCoordinator(
    terminalBackend,
    undefined,
    terminalInputRttMetrics,
  );
  const reflectWorktreesDir = join(kookrDir, 'reflect-worktrees');
  const sessionHealthTracker = new SessionHealthTracker();
  const restartEpoch = Number.isFinite(Date.parse(serverStartedAt)) ? Date.parse(serverStartedAt) : Date.now();
  const sessionHealthService = new SessionHealthService({
    // Live-only, non-cloning session list (issue: terminal input lag when
    // hundreds of completed tasks made getAllTasks()+fleet projection thrash
    // the event loop every 250ms). Historical sessions are not actionable for
    // health classification; dump via listSessionHealthRefs({ includeTerminalTasks: true }).
    listSessions: () => taskStore.listSessionHealthRefs(),
    getTurnState: (sessionId) => monitor.getLiveTurnState(sessionId),
    getWatchdogState: (sessionId) => watchdog.getState(sessionId),
    isWaitingOnOwnWork: (sessionId, now) => isWaitingOnOwnWork({ watchdog, monitor }, sessionId, now),
    getBackendDiagnostics: (sessionId) => terminalBackend.getSessionDiagnostics?.(sessionId),
    browser: sessionHealthTracker,
    restartEpoch,
  });
  monitor.setSessionHealthProvider((sessionId, turnState) => sessionHealthService.getSessionHealth(sessionId, turnState));
  const deliveryTrace = new DeliveryTraceBuffer();
  const stopDeliveryTraceObserver = queue.addObserver({
    admitted: (event) => deliveryTrace.recordAdmitted(event),
    suppressed: (event) => deliveryTrace.recordSuppressed(event, event.reason),
  });

  // The operator service is built with the routes, after Lucy live; Talk turns and the reports below find it here (issue #3676).
  const lucyOperatorHolder = createLucyOperatorHolder();
  // A task Lucy started that needs the operator (it stopped for input, or is blocked on a permission)
  // is reported in the conversation that launched it (issue #3676). On a bypass install a permission block
  // never happens, so the finding itself is the signal, not only the permission-block callback.
  const stopLucyNeedsInputObserver = queue.addObserver({
    admitted: (event) => {
      if (event.anomaly.type !== 'needs_input' && event.anomaly.type !== 'permission_blocked') return;
      try {
        const task = taskStore.findTaskBySession(event.agentId);
        // What it waits for, so her report says "is waiting on a question" or "for a permission", not only "needs you".
        const waitsFor = needsReasonOf(event.anomaly);
        if (task) lucyOperatorHolder.get()?.launch?.onTaskOutcome(task.id, { kind: 'needs_input', ...(waitsFor ? { waitsFor } : {}) }, task.name);
      } catch (err) {
        console.warn('[lucy-launch] needs-input report failed:', err);
      }
    },
  });
  // A task Lucy started that went quiet, or that Kookr lost contact with, is reported the same way. The
  // same rule as the line she writes about other tasks decides whether the finding counts: a task that said
  // it is done is quiet because it waits for its review, and a task that ended is not news.
  const stopLucyTroubleObserver = queue.addObserver({
    admitted: (event) => {
      if (event.anomaly.type !== 'stale_agent' && event.anomaly.type !== 'hook_disconnected') return;
      try {
        const task = taskStore.findTaskBySession(event.agentId);
        if (!task || isTerminalStatus(task.status)) return;
        const kind = taskEventForFinding(event.anomaly.type, task.pendingSignal?.kind);
        if (kind === 'stalled' || kind === 'lost_contact') lucyOperatorHolder.get()?.launch?.onTaskTrouble(task.id, kind, task.name);
      } catch (err) {
        console.warn('[lucy-launch] trouble report failed:', err);
      }
    },
  });

  const webhookConfig = readWebhookConfigFromEnv(process.env, {
    dashboardBaseUrl: buildDashboardBaseUrl({ host, port, env: process.env }),
    logger: console,
  });
  let stopWebhookObserver: (() => void) | undefined;
  let webhookNotifier: WebhookNotifier | undefined;
  if (webhookConfig) {
    webhookNotifier = new WebhookNotifier({ config: webhookConfig, taskStore, deliveryTrace, logger: console });
    console.log(`[webhook] Outbound finding webhook enabled (minSeverity=${webhookConfig.minSeverity})`);
    stopWebhookObserver = queue.addObserver({
      admitted: (event) => {
        const task = taskStore.findTaskBySession(event.agentId);
        const projectWebhook = task?.projectId
          ? projectConfigStore.getConfig(task.projectId)?.webhook
          : undefined;
        void webhookNotifier?.notifyFinding(event, resolveWebhookRouting({
          globalMinSeverity: webhookConfig.minSeverity,
          projectWebhook,
        }));
      },
      resolved: (event) => {
        webhookNotifier?.clearFingerprint(event);
      },
    });
  }

  const agentRuntime = await createAgentRuntime({
    ...config.agentPreflight,
    terminalBackend,
    terminalInputWriter: terminalInputCoordinator,
    taskStore,
    hooksDir,
    settingsDir,
    serverPort: port,
    agentBin,
    codexBin,
    grokBin,
    agyBin,
    bypassAllPermissions,
    preflightOnFatal,
    preflightLogger,
    getAgentEffort,
    hermesFleetOptIn: readHermesFleetOptInFromEnv(),
  });
  const { adapterRegistry, adapter, agentAvailability } = agentRuntime;
  const userInputDeliveries = new UserInputDeliveryService({
    adapter,
    interactionLog,
    isAwaitingChoice: (sessionId) => monitor.isAwaitingChoice(sessionId),
    completionHoldNotice: {
      peek: (sessionId) => completionHoldService?.peekAgentNotice(sessionId),
      markDelivered: (taskId, expectedMarkedAt) => completionHoldService?.markAgentNoticeDelivered(taskId, expectedMarkedAt),
    },
    retry: {
      sendEnter: (sessionId) => adapter.sendKeystroke(sessionId, 'Enter'),
      capturePane: (sessionId) => adapter.captureDisplay(sessionId),
    },
  });

  const ossServices = await createOssServices({ kookrDir, claudeDir });
  const {
    ossAttemptStore,
    ledgerAnalytics,
    skillDiscoveryState,
    prLessonsState,
    ossRefresher,
    getRegistryActiveProjects,
    getRegistryActiveRepos,
  } = ossServices;

  // STT feature (opt-in via KOOKR_STT_URL)
  if (sttUrl) {
    console.log(`[stt] Speech-to-text enabled (${sttUrl})`);
  } else {
    console.log('[stt] Speech-to-text disabled (no KOOKR_STT_URL)');
  }

  const getDefaultAgentType = () => currentSettings.defaultAgentType;
  /**
   * Serialized writer for `settings.json`. Each scheduled write serializes the
   * *live* `currentSettings` when its turn in the chain comes, so the last
   * write always reflects the freshest state: a per-launch round-robin cursor
   * bump and an operator settings PUT cannot clobber each other's fields, and
   * concurrent cursor bumps cannot land their `rename()`s out of order. A
   * failed write is swallowed so it never stalls the chain.
   */
  let settingsWriteChain: Promise<void> = Promise.resolve();
  const persistSettings = (): Promise<void> => {
    settingsWriteChain = settingsWriteChain
      .catch(() => {})
      .then(() => saveSettings(settingsFile, currentSettings));
    return settingsWriteChain;
  };
  /**
   * Round-robin rotation cursor. `peek` reads the index for the next launch;
   * `advance` moves the cursor forward and persists it. `launchTask` advances
   * only once a task record is committed, so deduplicated or failed launches
   * never consume a rotation slot. The persist is fire-and-forget — a lost
   * write costs at most a rotation step after a crash, and the next launch
   * rewrites the cursor regardless.
   */
  const roundRobinCursor = {
    peek: (): number => currentSettings.roundRobinIndex,
    advance: (): void => {
      currentSettings = {
        ...currentSettings,
        roundRobinIndex: currentSettings.roundRobinIndex + 1,
      };
      // Issue #2085: while settings are untrusted (loadError), do not rewrite
      // settings.json with fail-closed defaults — that would clobber a
      // repairable corrupt file and freeze kill-on without a loadError after
      // restart. Memory cursor still advances; next intentional settings write
      // (or restart after repair) recovers.
      if (settingsLoadError) return;
      void persistSettings().catch((err) => {
        console.warn(
          '[round-robin] failed to persist rotation cursor:',
          err instanceof Error ? err.message : err,
        );
      });
    },
  };
  // #808: read-only shared-view viewer grants. The store is loaded before the
  // realtime services so the revocation sweep can resolve grant liveness by id.
  // `resolveViewer` is deliberately NOT wired into `config.apiAuth` here — that
  // would admit viewer cookies onto `/ws` ahead of the scoped fan-out (#809) and
  // terminal scope check (#810), a fail-open — so today only the owner connects
  // and the sweep evicts nothing.
  const viewerGrantStore = new ViewerGrantStore(kookrDir);
  await viewerGrantStore.load();
  // The collaboration audit log is constructed here (ahead of the realtime
  // services) so the sweep's `onViewerEvicted` audit hook is wired *before* the
  // connection registry's sweep timer can run — no window where an eviction
  // drops its audit row. (It is also reused below for the private-network
  // collaboration stack and the share routes.)
  let privateNetworkNodeId: NodeId | null = null;
  const privateNetworkAuditLog = new CollaborationAuditLog({
    kookrDir,
    ownerNodeId: () => {
      privateNetworkNodeId ??= getOrCreatePrivateNetworkNodeId(kookrDir);
      return privateNetworkNodeId;
    },
  });

  // Operator drain / resume state (issue #659). In-memory only: a restarted
  // node always comes back accepting. Shared by snapshots, launch gates,
  // schedule skips, and admin drain routes.
  const drainController = new DrainController();

  // Single owner of WS scope filtering (#809, RFC §"Outbound scope filtering").
  // The broadcaster (#805) and the viewer initial-connection burst both call
  // `buildScopedSnapshot` to build the snapshot a `projects` viewer receives;
  // for an `all` scope the broadcaster reuses the already-enriched owner
  // snapshot, so that factory is only ever invoked for a `projects` scope. Only
  // scope-relevant deps are threaded in — whole-world aggregates, speech
  // endpoints, and owner-config capabilities are neither passed here NOR
  // (independently) emitted by `createSnapshotMessage` for a `projects` scope,
  // which is the real authority.
  //
  // Shared deps for every per-scope snapshot build in a flush. `scope` and the
  // optional reusable `precomputedClientAgents` (#1398) are the only per-call
  // differences; keeping one factory guarantees the base computed by
  // `computeSnapshotBaseAgents` uses byte-identical agent-affecting deps.
  const getSafeModeStatus = () => resolveSafeModeStatus({
    automationKillSwitch: currentSettings.automationKillSwitch,
    safeModeSince: currentSettings.safeModeSince,
    loadError: settingsLoadError,
  });
  const scopedSnapshotDeps = (scope: Scope, precomputedClientAgents?: AgentState[]): SnapshotMessageDeps => ({
    monitor,
    serverCwd,
    scope,
    bypassAllPermissions,
    relationTaskStore: taskStore,
    drainStatus: drainController.status(),
    safeMode: getSafeModeStatus(),
    terminalInputSnapshots: terminalInputCoordinator,
    userInputDeliveryProvider: userInputDeliveries,
    getLongRunningJobReclaimCapMs,
    ...(precomputedClientAgents ? { precomputedClientAgents } : {}),
  });
  const buildScopedSnapshot = (scope: Scope, precomputedClientAgents?: AgentState[]): SnapshotMessage =>
    createSnapshotMessage(scopedSnapshotDeps(scope, precomputedClientAgents));
  // Full-fleet projection base, computed once per broadcast flush and reused
  // across every distinct viewer scope so the fleet projection
  // (`Monitor.getSnapshot()` + `buildSnapshotProjection()`) runs once regardless
  // of scope count (#1398).
  const computeSnapshotBaseAgents = (): AgentState[] =>
    computeSnapshotBaseAgentsFn(scopedSnapshotDeps({ kind: 'all' }));

  // Single owner of the terminal-stream scope decision (#810, RFC §"Terminal
  // stream fan-out"). Owns the session→task→projectId lookup AND the scope
  // comparison, so both enforcement loci — the terminal WS upgrade gate
  // (`start-http-and-websockets.ts`, 403) and the revocation sweep's per-tick
  // re-check (`viewer-connection-registry.ts`, eviction on reassignment, RFC
  // F8) — call this one predicate. Owners always pass; a `projects` viewer
  // passes only for sessions whose task is in scope. Wiring the predicate is
  // safe ahead of live viewer admission: with `resolveTerminalActor` still
  // deferred every terminal actor is the owner, so it is inert until viewers
  // land — but it makes the gate real the moment they do.
  const isActorAllowedTerminalSession = createTerminalScopeChecker(
    // Non-cloning read (issue #2413): the checker only needs projectId and runs
    // on terminal WS upgrades + per-tick revocation sweeps.
    (sessionName) => taskStore.viewTaskBySession(sessionName)?.projectId,
  );

  // Payload-diet observability (issue #1526 Phase C / C2): remember the size
  // of the most recent `all`-scope snapshot broadcast so the boot / maintenance
  // stats line can report it alongside the tracked-record count. Defined before
  // createRoutes so GET /api/health can project the same gauges (issue #2220).
  // Non-cloning `viewTasks()` only — listTasks() clones every record and must
  // not run on the health hot path (issue #1749; health already documents this).
  let lastSnapshotPayloadBytes: number | null = null;
  const getPayloadDietStats = (): PayloadDietStats => {
    const tasks = taskStore.viewTasks();
    let terminalTasks = 0;
    for (const task of tasks) {
      if (isTerminalStatus(task.status)) terminalTasks += 1;
    }
    return {
      trackedTasks: tasks.length,
      terminalTasks,
      lastSnapshotBytes: lastSnapshotPayloadBytes,
    };
  };

  // Dashboard WS fan-out death-spiral guards (issue #1725). Read here (before
  // `createRealtimeServices`) so both the load-shed gate and the per-client
  // backpressure/liveness knobs are wired into the same broadcaster/registry
  // instances the rest of the server uses.
  const wsLoadShedConfig = readLoadShedConfigFromEnv();
  console.log(
    wsLoadShedConfig.eventLoopDelayThresholdMs > 0
      ? `[ws-load-shed] dashboard snapshot fan-out sheds to degraded frames at event-loop p95 >= ` +
          `${wsLoadShedConfig.eventLoopDelayThresholdMs}ms for ${wsLoadShedConfig.sustainTicks} consecutive ticks ` +
          `(recovers after ${wsLoadShedConfig.recoverTicks} consecutive ticks back under threshold)`
      : '[ws-load-shed] Event-loop-delay load-shed disabled (set KOOKR_WS_LOAD_SHED_EVENT_LOOP_DELAY_MS to enable)',
  );
  const dashboardFanoutConfig = readDashboardFanoutConfigFromEnv();
  const wsDeltaEnabled = readWsDeltaEnabledFromEnv();
  console.log(
    `[ws-fanout] dashboard client sustained soft-backpressure disconnect after ` +
      `${dashboardFanoutConfig.backpressureDisconnectAfterSkips} consecutive skips; ` +
      `dead-socket liveness sweep ${dashboardFanoutConfig.livenessSweepEnabled ? 'enabled' : 'disabled'}; ` +
      `delta protocol ${wsDeltaEnabled ? 'enabled' : 'disabled (full snapshots)'} (KOOKR_WS_DELTA)`,
  );

  const realtime = await createRealtimeServices({
    kookrDir,
    taskStore,
    queue,
    monitor,
    adapterRegistry,
    serverCwd,
    sttUrl,
    // #1754: the server-lifetime-stable epoch for the delta stream is
    // `serverStartedAt` — restart changes it, resetting the client's seq baseline.
    serverEpoch: serverStartedAt,
    // #1754 Stage 2: steady-state coalesced deltas (kill-switch KOOKR_WS_DELTA=0).
    enableWsDelta: wsDeltaEnabled,
    buildScopedSnapshot,
    computeSnapshotBaseAgents,
    observeSnapshotPayloadSize: (observation) => {
      if (observation.payloadType === 'snapshot' && observation.scopeKey === 'all' && observation.action !== 'dropped') {
        lastSnapshotPayloadBytes = observation.bytes;
      }
    },
    ledgerAnalytics,
    projectConfigStore,
    projectSidebarStore,
    skillDiscoveryState,
    prLessonsState,
    getRegistryActiveProjects,
    getRegistryActiveRepos,
    getLongRunningJobReclaimCapMs,
    ossAttemptStore,
    // slice 2 (hermes-fleet#15): snapshot source for the observed lane's
    // `observed.snapshot` broadcast. Deferred closure — `observedActivityStore`
    // is constructed later in setup; `undefined` (flag off) ⇒ broadcast no-op.
    getObservedActivitySnapshot: () => observedActivityStore?.snapshot(),
    getDefaultAgentType,
    getBlacklistedAgentTypes: () => currentSettings.blacklistedAgentTypes,
    bypassAllPermissions,
    getDrainStatus: () => drainController.status(),
    getSafeModeStatus,
    coordinatorSuppressions,
    resolveGrantLiveness: (grantId) => viewerGrantStore.liveness(grantId),
    resolveGrantExpiryMs: (grantId) => {
      const grant = viewerGrantStore.list().find((candidate) => candidate.id === grantId);
      return grant ? grant.expiresAt ? Date.parse(grant.expiresAt) : null : undefined;
    },
    isActorAllowedTerminalSession,
    loadShedConfig: wsLoadShedConfig,
    backpressureDisconnectAfterSkips: dashboardFanoutConfig.backpressureDisconnectAfterSkips,
    livenessSweepEnabled: dashboardFanoutConfig.livenessSweepEnabled,
    // #808 / R10: a sweep evicting a live viewer socket is an audit event
    // (fire-and-forget so a slow audit write never stalls the sweep tick).
    onViewerEvicted: (eviction) => {
      void privateNetworkAuditLog
        .append({
          actor: { kind: 'viewer', grantId: eviction.grantId },
          event: 'viewer-grant.sweep-evicted',
          grantId: eviction.grantId,
          reason: eviction.reason,
        })
        .catch((err) => {
          console.warn('[viewer-share] failed to write sweep-evicted audit event', err);
        });
    },
  });
  const {
    registry: connectionRegistry,
    achievementWatcher,
    broadcastToAll,
    broadcastProjectSummaries,
    broadcastOssAttempts,
    broadcastObservedActivity,
  } = realtime;
  const selectionController = new DashboardSelectionController({
    getAgents: () => getSnapshotAgentsForClient({ monitor, getLongRunningJobReclaimCapMs }),
  });

  // Issue #1785: pause non-critical background timers when event-loop delay p95
  // is elevated. Created early so the GitHub scanner (below) and lifecycle
  // timers can share one gate; samples are fed later via ResourceStatusService.
  const nonCriticalTimerPauseConfig = readNonCriticalTimerPauseConfigFromEnv();
  const nonCriticalTimerPauseGate = createNonCriticalTimerPauseGate(nonCriticalTimerPauseConfig);
  console.log(
    nonCriticalTimerPauseConfig.eventLoopDelayThresholdMs > 0
      ? `[timer-pause] non-critical ticks skip when event-loop p95 > ` +
          `${nonCriticalTimerPauseConfig.eventLoopDelayThresholdMs}ms`
      : '[timer-pause] Non-critical timer pause disabled (set KOOKR_NON_CRITICAL_TIMER_PAUSE_EVENT_LOOP_DELAY_MS to enable)',
  );

  // Forward-declared so onRepoHealthChanged can call back into the broadcast
  // function which references githubScanner.getRepoHealthSnapshot().
  let broadcastProjectSummariesRef: (() => void) | null = null;
  const { githubStateStore, githubScanner, prDeliveryTracker } = createGitHubRuntime({
    taskStore,
    githubBreaker,
    githubPollingIntervalSec: currentSettings.githubPollingIntervalSec,
    broadcastToAll,
    onRepoHealthChanged: () => {
      broadcastProjectSummariesRef?.();
    },
    nonCriticalTickPause: nonCriticalTimerPauseGate,
    // Where each task's change is: PR open, in staging, on main, reverted (issue #3915).
    prDelivery: {
      kookrDir,
      resolveRepoPath: createRepoPathResolver({
        serverCwd,
        getTaskCwd: (taskId) => taskStore.getTask(taskId)?.cwd,
        exists: existsSync,
      }),
    },
  });
  realtime.setProjectSummaryGitHubDeps({
    getRepoHealthSnapshot: () => githubScanner.getRepoHealthSnapshot(),
    getTaskGithubReferences: (taskId) => githubStateStore.getReferences(taskId),
    getGithubRefOpenState: (ref) => githubStateStore.isRefOpen(ref),
    setTrackedGithubRepos: (repos) => githubScanner.setTrackedGithubRepos(repos),
  });

  // Delivery attribution for the delivered-completion sweep (issue #1560) and
  // the reapers that share it: the task's own merged PR. Excludes PRs cited in
  // the prompt, PRs opened or merged before the task existed (issues #3678,
  // #3746), PRs another task pushed or opened (#3678), and PRs merged into a
  // branch other than the repository's default or integration branch (#3983)
  // — see `createStoreDeliveredPrResolver`.
  const resolveMergedPr: (task: Task) => MergedPrAttribution | null =
    createStoreDeliveredPrResolver(
      githubStateStore,
      (owner, repo) => prDeliveryTracker?.getDeliveryBranches(owner, repo),
    );

  // Label-only fallback for the TTL reapers (issue #3578): the in-memory store
  // above can be empty for a task that did merge its PR, so the reapers ask
  // GitHub by the task's session branch before recording "not delivered".
  // Never wired into the delivered-completion sweep — it must not complete.
  // Same delivery-branch lookup as the resolver above (issue #4077).
  const resolveMergedPrByBranch = createMergedPrByBranchProbe({
    deliveryBranchesOf: (owner, repo) => prDeliveryTracker?.getDeliveryBranches(owner, repo),
  });

  // Delivery-aware loop watchdog (issue #1902, WS2.4 of #1699). Judges a Ralph
  // loop on POSITIVE delivery progress with hysteresis: sampled once per
  // iteration (in ralph-loop-service) with the loop's cumulative delivery
  // counters, it flags a loop that stops delivering for N consecutive
  // iterations while never flagging a quiet-but-progressing loop.
  const loopDeliveryWatchdog = createLoopDeliveryWatchdogRegistry(
    readLoopDeliveryWatchdogConfigFromEnv(process.env),
  );
  const resolveDeliverySnapshot = async (task: Task): Promise<DeliverySnapshot | null> => {
    // Commit count on the loop's branch is the delivery signal that advances
    // through the dominant phase of a real loop — open one PR, then iterate
    // many times pushing commits until it merges. PR/merge COUNTS are coarse
    // milestones that stay flat across those iterations, so PR counts alone
    // would flag a healthy mid-PR loop as hung. Prompt-cited PRs are excluded
    // (mirrors delivered-completion #1560) so a loop that merely mentions an
    // external PR is never counted as its own delivery.
    const { prsOpened, prsMerged } = countDeliveredPullRequests(
      githubStateStore.getTaskState(task.id).prs.map((pr) => ({
        status: pr.status,
        detectedFrom: pr.ref.detectedFrom,
      })),
    );
    const commitOut = await gitIn(task.cwd, 'rev-list', '--count', 'HEAD');
    const commits = commitOut === null ? NaN : Number.parseInt(commitOut, 10);
    if (!Number.isFinite(commits)) {
      // Couldn't read the commit count this iteration (transient git failure /
      // not a worktree). Skip the sample rather than judge on PR milestones
      // alone — missing delivery data must never flag a loop.
      return null;
    }
    return { commits, prsOpened, prsMerged };
  };

  // Stranded-PR / merge_required exemption for reclaim paths (issues #1884 /
  // #1935 / #2079 / #2225). Delivery-scoped: only an agent-authored delivery
  // PR that is still open (or whose state is unknown) holds reclaim.
  // Prompt-cited PRs, bot/foreign open PRs, and fully closed/merged sets clear
  // the hold so stale linkage cannot permanent-block capacity reclaim.
  const openPrFailsafeReasonMetrics = new OpenPrFailsafeReasonMetrics();
  const isTaskHoldingOpenPr = (task: Task): boolean | undefined => {
    const prRefs = githubStateStore.getReferences(task.id).filter((ref) => ref.type === 'pr');
    const candidates: OpenPrHoldCandidate[] = prRefs.map((ref) => {
      const state = githubStateStore.getPRState(ref);
      return {
        number: ref.number,
        owner: ref.owner,
        repo: ref.repo,
        detectedFrom: ref.detectedFrom,
        isOpen: githubStateStore.isRefOpen(ref),
        author: state?.author ?? null,
        headBranch: state?.branch ?? null,
        authorship: githubStateStore.authorshipOf(task.id, {
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
          branch: state?.branch,
        }),
      };
    });
    // Prefer the most recent session branch as the delivery head signal.
    let taskBranch: string | null = null;
    for (let i = task.sessions.length - 1; i >= 0; i -= 1) {
      const branch = task.sessions[i]?.gitBranch;
      if (typeof branch === 'string' && branch.trim().length > 0) {
        taskBranch = branch.trim();
        break;
      }
    }
    const evaluation = evaluateTaskOpenPrHold({ prs: candidates, taskBranch });
    openPrFailsafeReasonMetrics.recordHold(task.id, evaluation);
    return evaluation.isHolding;
  };
  const finishedAwaitingAckTtlReclaimMetrics = new FinishedAwaitingAckTtlReclaimMetrics();
  const hungSuspectTtlReclaimMetrics = new HungSuspectTtlReclaimMetrics();
  const firstHookMissMetrics = new FirstHookMissMetrics();
  const watchdogSweepMetrics = new WatchdogSweepMetrics();
  const providerPausedStartTracker = new ProviderPausedStartTracker();
  const providerPausedOccupancyMetrics = new ProviderPausedOccupancyMetrics();
  broadcastProjectSummariesRef = broadcastProjectSummaries;

  // Load persisted tasks — SQLite by default (#1755), with one-shot migration
  // from tasks.json when the DB is absent. KOOKR_TASK_STORE=json forces legacy.
  const openedTaskState = await openTaskStateStore(tasksFile);
  const taskSqliteStore: TaskSqliteStore | null = openedTaskState.sqliteStore;
  const persisted = openedTaskState.load;
  const startupAlerts: ServerMessage[] = [];
  if (persisted.recovery) {
    const details = persisted.recovery.restoredFrom
      ? `Quarantined corrupt file at ${persisted.recovery.quarantinedPath}; restored tasks from ${persisted.recovery.restoredFrom}.`
      : `Quarantined corrupt file at ${persisted.recovery.quarantinedPath}; no valid daily snapshot was available, so Kookr started with an empty task store.`;
    console.warn(`[tasks-recovery] ${details}`);
    startupAlerts.push({
      type: 'alert',
      agentId: '',
      summary: 'Recovered from corrupt tasks.json',
      details,
      severity: 'critical',
    });
  }
  if (persisted.tasks.length > 0) {
    taskStore.loadTasks(persisted.tasks, persisted.lifetimeSpendUsd);
    console.log(
      `Loaded ${persisted.tasks.length} task(s) from ${openedTaskState.loadedFrom} `
      + `(mode=${openedTaskState.mode}, lifetime spend: $${taskStore.getLifetimeSpendUsd().toFixed(2)})`,
    );
  } else {
    console.log(`Task store ready (${openedTaskState.mode}): ${openedTaskState.loadedFrom}`);
  }
  if (persisted.relations && persisted.relations.length > 0) {
    taskStore.loadRelations(persisted.relations);
  }

  await worktreeRegistry.refresh(serverCwd);

  // One-time idempotent migration: any worktree whose basename still matches
  // the legacy `kookr-prod` convention gets a `.kookr-protected` marker so
  // the marker-aware protection check is authoritative going forward.
  for (const entry of worktreeRegistry.all()) {
    try {
      if (migrateLegacyProtectedWorktree(entry.path)) {
        console.log(
          `[worktree-protection] wrote .kookr-protected marker on ${entry.path} (legacy migration)`,
        );
      }
    } catch (err) {
      console.warn(
        `[worktree-protection] failed to write marker on ${entry.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Issue-ownership claim registry (RFC rfc-issue-ownership-lock, PR 1a).
  // Constructed and rebuilt BEFORE the boot reconcile and the HTTP listener,
  // so no claim ever runs against an unpopulated map and the boot release
  // below is holder-checked against real state (§8 boot-ordering invariant).
  const issueClaimsEnabled = isIssueClaimsEnabled();
  console.log(`[issue-claims] KOOKR_ISSUE_CLAIMS=${issueClaimsEnabled ? 'on' : 'off'}`);
  const issueClaimServices: IssueClaimServices | undefined = issueClaimsEnabled
    ? createIssueClaimServices({ taskStore, kookrDir })
    : undefined;
  if (issueClaimServices) {
    const rebuilt = issueClaimServices.registry.rebuildFromTasks();
    console.log(
      `[issue-claims] ${rebuilt.owners} owner(s) rebuilt from ${rebuilt.activeTasks} task(s)`
      + ` (${rebuilt.ignoredTerminalFields} terminal field(s) ignored)`,
    );
  }

  // `kookr ask` (rfc-kookr-ask). Always constructed (issue #4309): without Telegram a
  // task's question is refused (POST /api/asks 503s, `not_configured`), but Kookr's own
  // questions (the interrupted-tasks one) are still served by the dashboard and Lucy.
  // The notifier and the reply bridge (`askBridgeHolder`) are filled in below once
  // the Telegram handle and the bridge exist (the routes are built before them).
  let askNotifierHolder: AskNotifier | undefined;
  let askBridgeHolder: TelegramTaskBridge | undefined;
  let askService: AskService | undefined;
  try {
    askService = new AskService({
      store: await AskStore.open(kookrDir, (err) => console.warn('[asks] persist failed:', err)),
      getNotifier: () => askNotifierHolder,
      taskStatus: (taskId) => taskStore.getTask(taskId)?.status,
      ...createAskTaskPorts({ taskStore, bridge: () => askBridgeHolder }),
      reminderSettings: () => ({ schedule: currentSettings.askReminders, quietHours: currentSettings.quietHours }),
      log: (message) => console.log(message),
    });
  } catch (err) {
    // A broken ask store must never stop Kookr from starting: asks are simply unavailable.
    console.warn('[asks] disabled — could not open the ask store:', err);
  }

  // The monthly wisdom review (issue #4316, M4). It reads the wisdom store
  // through bin/wisdom (never writes it) and keeps its records and Contract B's
  // pause flag in the reports directory. The Telegram transport and the push to
  // dashboards are connected below, once they exist; until then, or without a
  // bot, a review is open on the dashboard only. KOOKR_WISDOM_REVIEW=0 turns it off.
  let wisdomReviewNotifierHolder: WisdomReviewNotifier | undefined;
  let wisdomReviewPush: ((view: WisdomReviewView | null) => void) | undefined;
  const wisdomReviewOrigin = configuredDashboardOrigin(process.env);
  const wisdomReview = isDefaultOnFlagEnabled(process.env.KOOKR_WISDOM_REVIEW)
    ? new WisdomReviewService({
      reportsDir: resolveWisdomReportsDir(process.env),
      reader: new WisdomStoreReader(createBinWisdomRunner()),
      getNotifier: () => wisdomReviewNotifierHolder,
      ...(wisdomReviewOrigin ? { dashboardUrl: wisdomReviewDashboardUrl(wisdomReviewOrigin) } : {}),
      onChange: (view) => wisdomReviewPush?.(view),
    })
    : undefined;

  // Interrupted tasks (issue #4215): after a crash or reboot, ask the operator before resuming the
  // tasks it killed, and resume them anyway when nobody answers in time. The Reopen command is bound
  // by the routes once they exist; the batch is parked after startup recovery, once asks are up.
  const interruptedTasksPolicy = resolveInterruptedTasksPolicy(process.env);
  let reopenForInterruptedTasks: ((taskId: string) => Promise<TaskLifecycleCommandResult>) | undefined;
  const interruptedTasks = new InterruptedTasksService({
    filePath: join(kookrDir, 'interrupted-tasks.json'),
    timeoutMs: interruptedTasksPolicy.timeoutMs,
    // KOOKR_AUTO_RELAUNCH=false (issue #4295): a batch an earlier process left pending is left stopped.
    autoResume: interruptedTasksPolicy.autoRelaunch,
    reopenTask: async (taskId) => {
      if (!reopenForInterruptedTasks) return { ok: false, detail: 'the server is not ready to relaunch tasks yet' };
      const result = await reopenForInterruptedTasks(taskId);
      if (result.outcome !== 'reopened') return { ok: false, detail: 'error' in result ? result.error : result.outcome };
      return {
        ok: true,
        mode: result.resume.mode,
        ...('reason' in result.resume && result.resume.reason ? { detail: result.resume.reason } : {}),
      };
    },
    taskSnapshot: (taskId) => {
      const task = taskStore.getTask(taskId);
      return task ? { status: task.status, sessions: task.sessions.length } : undefined;
    },
    canResume: async (taskId) => {
      const task = taskStore.getTask(taskId);
      return task !== undefined && (await describeReopenResume(task, { activeRalphLoop: false })).mode === 'resume';
    },
    // Issue #4294: no twin of a task with the same prompt started meanwhile, and the receipts and
    // disposition ledger say what the decision did to each parked task.
    liveDuplicateOf: (taskId) => {
      const duplicate = findLivePromptDuplicate(taskStore, taskId);
      return duplicate ? { taskId: duplicate.id } : undefined;
    },
    onDecided: (batch) => {
      void recordInterruptedDecisionDispositions(taskStore, batch, join(kookrDir, 'disposition.jsonl'));
    },
    ...(askService ? { ask: createInterruptedTasksAskPort(askService) } : {}),
  });
  // Read the batch file now, before the routes serve and Telegram polls, so an early answer or
  // `kookr interrupted ask` sees a batch an earlier process left pending.
  await interruptedTasks.load();
  if (askService) {
    askService.onChange((change) => {
      if (change.kind !== 'resolved') return;
      const choice = interruptedChoiceFromAsk(change.ask);
      if (choice) void interruptedTasks.answerFromAsk(change.ask.id, choice);
    });
  }

  // Environment-blocker registry (issue #1690). A durable, shared record of
  // active external blockers (e.g. a GitHub Actions billing limit) so the first
  // detector registers a blocker once, other agents consult it instead of
  // re-diagnosing, and the owner is escalated. Constructed and loaded from disk
  // BEFORE the HTTP listener so the `/api/environment-blockers` routes never
  // serve an unpopulated registry after a restart.
  //
  // Escalation (issue #1702): escalations route to an owner-read control-room
  // feed carrying the *quantified running cost* of the blocker (CI-blind merge
  // count + retro-verify queue depth from the durable spool, plus the
  // blocked-capability list the registry computes itself). Blockers tagged
  // `requiresHuman` re-escalate on the staleness TTL via the heartbeat sweep
  // below, instead of firing a single buried notification.
  const environmentBlockerRegistry = new EnvironmentBlockerRegistry(kookrDir, {
    notify: createOwnerEscalationNotifier([controlRoomLogChannel()]),
    costProvider: async () => {
      try {
        const pending = await readPendingRetroVerify(defaultRetroVerifyQueueDir(process.env));
        return { ciBlindMergeCount: pending.length, retroVerifyQueueDepth: pending.length };
      } catch {
        // Fail-open: a missing/unreadable spool is zero debt, never a blocked
        // escalation (same posture as the emission CLI's cost read).
        return { ciBlindMergeCount: 0, retroVerifyQueueDepth: 0 };
      }
    },
  });
  await environmentBlockerRegistry.load();
  if (environmentBlockerRegistry.size() > 0) {
    console.log(
      `[environment-blocker] ${environmentBlockerRegistry.size()} active blocker(s) restored from disk`,
    );
  }
  // Re-escalation heartbeat (issue #1702): periodically sweep active blockers so
  // a `requiresHuman` blocker that stays open re-escalates once its staleness
  // TTL elapses. Runs on an interval (default hourly; the TTL, not the tick,
  // controls re-escalation cadence) and never keeps the process alive on its
  // own. Disabled by setting KOOKR_ENV_BLOCKER_HEARTBEAT_MS=0.
  const envBlockerHeartbeatMs = (() => {
    const raw = process.env.KOOKR_ENV_BLOCKER_HEARTBEAT_MS;
    if (raw === undefined) return 60 * 60 * 1000;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 60 * 60 * 1000;
  })();
  let envBlockerHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (envBlockerHeartbeatMs > 0) {
    envBlockerHeartbeatTimer = setInterval(() => {
      void environmentBlockerRegistry.heartbeat().then((fired) => {
        if (fired.length > 0) {
          console.log(
            `[environment-blocker] heartbeat re-escalated ${fired.length} stale blocker(s)`,
          );
        }
      }).catch((err) => {
        console.warn(
          '[environment-blocker] heartbeat sweep failed:',
          err instanceof Error ? err.message : err,
        );
      });
    }, envBlockerHeartbeatMs);
    envBlockerHeartbeatTimer.unref?.();
  }

  // Orphan / terminal-task session reaper (issue #1720). Config is a live
  // getter (re-read on every sweep) so KOOKR_REAP_ORPHAN_SESSIONS can be
  // toggled without a restart, matching the `getCleanupWorktreeOnComplete`
  // convention. Wired here (rather than constructed inline at each call site)
  // so start.ts, the boot sweep below, and the periodic liveness tick in
  // lifecycle-timers.ts all share one instance's audit trail + health counters.
  // Issues #2081 / #2350: one shared TTL-cached /proc summary serves
  // session-reaper pressure, resource-watchdog disabled-under-pressure, and
  // GET /api/health `staleProcesses`. When /proc is unavailable the reaper
  // falls back to this sweep's live session count (see SessionReaperService).
  const staleProcessSummaryCache = createStaleProcessSummaryCache();
  const getStaleDtachCount = () => staleProcessSummaryCache.getDtachCount();
  // Host-stale dtach reaper (issue #2356): process-table GC for masters that
  // are not live-attached and whose socket is gone, gated on soft pressure.
  // Distinct from session reaper (backend live sessions only).
  const hostStaleDtachReaper = new HostStaleDtachReaperService({
    listLiveSessionIds: async () => {
      const ids = await terminalBackend.listSessions();
      return new Set(ids);
    },
    getConfig: () => readHostStaleDtachReaperConfigFromEnv(process.env),
  });
  const sessionReaper = new SessionReaperService({
    taskStore,
    backend: terminalBackend,
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    getConfig: () => readSessionReapConfigFromEnv(process.env),
    getStaleDtachCount,
    // Clear stale Monitor state on every sweep (boot + periodic). Two classes:
    //  - #1761: agents of aged terminal tasks. Same age cutoff as the snapshot
    //    payload diet — recent terminal tasks keep their monitor state and
    //    attention findings.
    //  - #1763: agents whose session is owned by NO task and is not live —
    //    the residual leak the aged-terminal sweep cannot reach (startup hook
    //    replay re-registers entries for sessions whose task was deleted).
    // Live sessions are excluded from both so an in-flight session is never
    // darkened. Returns the combined count for the reaper's log line.
    sweepMonitorAgedAgents: (liveSessionIds) => monitor.sweepStaleAgents({
      liveSessionIds,
      agedTerminalCutoffMs: Date.now() - SNAPSHOT_TERMINAL_TASK_MAX_AGE_MS,
      unownedGraceMs: UNOWNED_MONITOR_AGENT_SWEEP_GRACE_MS,
    }),
  });

  // Resolve the exact durable launch handoff before generic reconciliation
  // can classify the same master as an ordinary 24h unowned orphan. Only
  // prior-process manifests explicitly marked unadopted participate; live
  // task-session ids are preserved and adopted by the backend.
  try {
    const launchRecovery = await recoverLaunchAbandonedMasters(taskStore, terminalBackend, {
      auditLogPath: join(kookrDir, 'audit.jsonl'),
    });
    if (launchRecovery.recoveredSessionIds.length > 0) {
      console.log(
        `[launch-recovery] reaped ${launchRecovery.recoveredSessionIds.length} `
        + `launch-abandoned dtach master(s): ${launchRecovery.recoveredSessionIds.join(', ')}`,
      );
    }
    if (launchRecovery.clearedSessionIds.length > 0) {
      console.log(
        `[launch-recovery] cleared ${launchRecovery.clearedSessionIds.length} `
        + `stale launch marker(s) with no master: ${launchRecovery.clearedSessionIds.join(', ')}`,
      );
    }
    for (const failure of launchRecovery.failures) {
      console.error(
        `[launch-recovery] failed to reap ${failure.sessionId}: ${failure.error}`,
      );
    }
  } catch (err) {
    console.error(
      '[launch-recovery] bounded boot pass failed:',
      err instanceof Error ? err.message : err,
    );
  }

  // Reconcile with live backend sessions
  const reconcileResult = await reconcile(taskStore, terminalBackend, worktreeRegistry, undefined, {
    maxHoldMs: getLongRunningJobReclaimCapMs(),
  });
  // Boot-only sweep (issue #1526 Phase C / #1528): launches that died with
  // the previous process leave open/zero-session tasks that reconcile()'s
  // dead-session logic never touches. Terminate them here and merge into
  // tasksTerminated so claim release / onTaskOutcome below treat them like
  // any other boot-terminated task. Runs BEFORE createScheduleRuntime so
  // scheduleService.reconcileOnStartup sees their terminal status.
  //
  // Pass the disposition ledger path (issue #1540 review fix — this was
  // previously omitted, so no stale-open termination ever recorded a
  // disposition; see reconciliation.ts's `obsolete` entry for the rationale).
  // The returned id list is also threaded into `runStartupRecoveryPhase` so
  // its post-recovery audit knows exactly which terminations this sweep is
  // contractually covering.
  const staleOpenLaunchTaskIds = reconcileStaleOpenLaunches(taskStore, join(kookrDir, 'disposition.jsonl'), {
    maxHoldMs: getLongRunningJobReclaimCapMs(),
  });
  reconcileResult.tasksTerminated.push(...staleOpenLaunchTaskIds);
  if (reconcileResult.resumed.length > 0) {
    console.log(`Resumed monitoring: ${reconcileResult.resumed.join(', ')}`);
  }
  if (reconcileResult.markedCompleted.length > 0) {
    console.log(`Marked completed (session dead): ${reconcileResult.markedCompleted.join(', ')}`);
  }
  if (reconcileResult.orphans.length > 0) {
    console.warn(`Orphan sessions (not in tasks): ${reconcileResult.orphans.join(', ')}`);
  }

  // Boot-only: stale `dtach -a` attach clients from dead server generations
  // (issue #1720 leak class 3) — run BEFORE the orphan/terminal-task sweep so
  // a leftover attach process never confuses process-table bookkeeping for
  // the sweep below (the two act on disjoint process kinds, but ordering
  // keeps the boot log easy to read top-to-bottom by leak class).
  if (terminalInstanceDir) {
    try {
      await sessionReaper.runStaleAttacherSweep(terminalInstanceDir);
    } catch (err) {
      console.warn('[session-reaper] stale-attacher boot sweep failed:', err instanceof Error ? err.message : err);
    }
  }
  // Boot: reap true orphans (leak class 1) and terminal-task session leaks
  // (leak class 2) already computed above by `reconcile()`'s orphan detection
  // plus this service's own ownership cross-reference. Also runs periodically
  // from the liveness tick in lifecycle-timers.ts.
  try {
    await sessionReaper.runSweep();
  } catch (err) {
    console.warn('[session-reaper] boot sweep failed:', err instanceof Error ? err.message : err);
  }

  if (issueClaimServices) {
    // Additive reconcile release (R9): reconcile() calls the raw TaskStore
    // terminal methods, bypassing the agent-lifecycle wrappers, so claims for
    // boot-detected dead tasks free up here.
    let bootClaimsReleased = 0;
    for (const id of reconcileResult.tasksCompleted) {
      bootClaimsReleased += issueClaimServices.registry.safeReleaseAllFor(id, 'released').length;
    }
    for (const id of reconcileResult.tasksTerminated) {
      bootClaimsReleased += issueClaimServices.registry.safeReleaseAllFor(id, 'dead_reclaim').length;
    }
    if (bootClaimsReleased > 0) {
      console.log(`[issue-claims] boot reconcile released ${bootClaimsReleased} claim(s)`);
    }

    // Boot backfill (RFC PR 1b / R23): for in-flight tasks that have no
    // issueClaim projection yet, attempt a high-confidence grant through the
    // CAS when GitHubStateStore has exactly one live issue reference for the
    // task. Never invent from playbookParameterValues (stale/re-targeted).
    // Underivable tasks stay a bounded fail-open window and are logged with
    // their ids so operators can see who is unprotected.
    let backfilled = 0;
    const unprotected: string[] = [];
    for (const task of taskStore.getAllTasks()) {
      if (isTerminalStatus(task.status)) continue;
      if (task.issueClaim || (task.issueClaims && task.issueClaims.length > 0)) continue;
      const issueRefs = githubStateStore
        .getReferences(task.id)
        .filter((r) => r.type === 'issue');
      if (issueRefs.length === 0) {
        unprotected.push(task.id);
        continue;
      }
      // Collapse to unique (owner/repo, number). Multiple distinct issues →
      // underivable (do not guess which one the task "owns").
      const unique = new Map<string, { repo: string; number: number }>();
      for (const ref of issueRefs) {
        const repo = `github.com/${ref.owner}/${ref.repo}`;
        unique.set(`${repo}\t${ref.number}`, { repo, number: ref.number });
      }
      if (unique.size !== 1) {
        unprotected.push(task.id);
        continue;
      }
      const key = [...unique.values()][0]!;
      const sessionId = task.sessions.find(
        (s) => s.lastStatus !== 'completed' && s.lastStatus !== 'aborted',
      )?.tmuxSession;
      const result = issueClaimServices.registry.claim(
        key,
        { taskId: task.id, ...(sessionId ? { sessionId } : {}) },
      );
      if (result.ok) {
        backfilled++;
      } else {
        // Another live owner already holds it — this task stays unprotected.
        unprotected.push(task.id);
      }
    }
    if (backfilled > 0) {
      console.log(`[issue-claims] boot backfill granted ${backfilled} claim(s)`);
    }
    if (unprotected.length > 0) {
      console.log(
        `[issue-claims] ${unprotected.length} unprotected: ${unprotected.join(', ')}`,
      );
    }
  }
  for (const task of taskStore.getAllTasks()) {
    for (const session of task.sessions) {
      if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted' && !session.crashRecovered) {
        terminalInputCoordinator.registerSession(session.tmuxSession);
      }
    }
  }

  const { activityLedger, hookIngestion, hookWatcher } = createHookRuntime({
    kookrDir,
    hooksDir,
    adapter,
    httpPushTracker,
    taskStore,
    onParseDegradation: ({ event, evaluation, hookIngestion }) => {
      queue.enqueue(event.kookrSessionId, evaluation.anomaly);
      broadcastToAll(evaluation.alert);
      broadcastToAll(createSnapshotMessage({
        monitor,
        serverCwd,
        sttUrl,
        ttsUrl,
        activityMetaProvider: hookIngestion,
        coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
        getMaxActiveTasks,
        relationTaskStore: taskStore,
        terminalInputSnapshots: terminalInputCoordinator,
        userInputDeliveryProvider: userInputDeliveries,
      }));
    },
  });
  realtime.setCoordinatorAuditTailProvider(hookIngestion);
  // opencode worker containers (RFC #3541 S2d): hand over the watcher, re-attach running containers' ledgers (adopt
  // after a restart), start the reconciler. No-op unless KOOKR_OPENCODE_CONTAINERS is configured.
  const openCodeContainers = agentRuntime.openCodeContainers;
  if (openCodeContainers) {
    const adopted = await openCodeContainers.bindWatcher(hookWatcher);
    if (adopted.length > 0) console.log(`[containers] adopted ${adopted.length} opencode worker container(s): ${adopted.join(', ')}`);
    openCodeContainers.startReconciler();
  }

  // Register transcripts for resumed sessions so token tracker picks up existing
  // data. Filtered to non-terminal Claude Code and Antigravity CLI sessions
  // (issue #1620, change a): terminal tasks never grow again, and other rollout
  // files (Codex / Grok / opencode) are metered elsewhere.
  for (const { transcriptPath, taskId, format, role, tmuxSession, canonicalChildKey } of collectBootTranscriptRegistrations(taskStore.getAllTasks())) {
    tokenTracker.register(transcriptPath, taskId, {
      ...(format ? { format } : {}),
      role,
      tmuxSession,
      ...(canonicalChildKey ? { canonicalChildKey } : {}),
    });
  }

  // Late-bound R16 block-alert callback. The Telegram integration is started
  // later in bootstrap (after launchServiceDeps is fully built); this holder
  // lets wireEventPipeline take a stable callback shape now and the integration
  // installs the real implementation when it's ready.
  let onPermissionBlockedHolder: ((taskId: string, promptText: string) => void) | undefined;
  let onTaskOutcomeHolder: ((taskId: string, outcome: TelegramTaskOutcome) => void) | undefined;

  // Broadcast circuit breaker state changes to all connected clients
  circuitBreakerRegistry.onChange(() => {
    broadcastToAll({ type: 'circuitBreakerStatus', breakers: circuitBreakerRegistry.getAllSnapshots() });
  });

  // V8: wire backend transport errors to the log + anomaly queue. The backend
  // itself does not import supervisor types — it emits structured BackendError
  // events and we decide here whether to page, broadcast, or rely on
  // /api/health for passive reporting.
  terminalBackend.onBackendError((err: BackendError) => {
    const line = formatBackendErrorLine(err);
    switch (err.kind) {
      case 'session-attach-recovered':
        // Already logged at WARN inside the backend; additional surface is
        // not needed per the RFC's "silent recovery except for a log line".
        break;
      case 'session-recovery-repaired':
      case 'launch-abandoned-recovered':
        // Successful post-restart recovery — informational only. Structured
        // counters remain on /api/health, distinct from host-stale reaps.
        console.log(line);
        break;
      case 'dtach-unavailable':
      case 'manifest-corrupt':
      case 'launch-abandoned-recovery-failed':
      case 'session-recovery-unverified':
      case 'session-attach-failed':
      case 'startup-recovery-failed':
        // A recovered session whose attach transport could not be revived, or a
        // contained startup-recovery failure that left the backend degraded, is
        // an actionable operator finding distinct from the watchdog's stale_agent.
        // A `session-attach-failed` exhausted its re-attach budget and is now
        // wedged detached (issue #3114) — an actionable fault, not a passing
        // warning, and durably counted via `attachFailedCount`.
        console.error(line);
        break;
      default:
        console.warn(line);
        break;
    }
  });

  // Register achievement watcher as adapter event handler (separate from event pipeline)
  adapter.onEvent((_tmuxName: string, event) => {
    try {
      achievementWatcher.check({ type: 'agent', event, taskStore, serverCwd });
    } catch (err) {
      console.warn('[achievements] Agent event check failed, continuing', err);
    }
  });

  // Metadata-only refresh (e.g. git info captured) — broadcast snapshot without injecting events
  adapter.onRefreshNeeded(() => {
    broadcastToAll(createSnapshotMessage({
      monitor,
      serverCwd,
      sttUrl,
      ttsUrl,
      activityMetaProvider: hookIngestion,
      coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
      getMaxActiveTasks,
      relationTaskStore: taskStore,
      terminalInputSnapshots: terminalInputCoordinator,
      userInputDeliveryProvider: userInputDeliveries,
    }));
    broadcastProjectSummaries();
  });

  const { ossRegistryWatcher, reconReportWatcher } = createOssSourceWatchers({
    services: ossServices,
    settings: () => currentSettings,
    debounceMs: ossSourceWatcherDebounceMs,
    runFs: ossSourceWatcherFs,
    broadcastProjectSummaries,
    broadcastOssAttempts,
  });

  // --- Auto-naming helper ---

  // Issue #3616: remembers whether LLM naming calls succeed, so a dead namer
  // provider shows on the dashboard instead of silently degrading every name.
  const taskNamerHealth = new TaskNamerHealthTracker({
    path: join(kookrDir, 'task-namer-health.json'),
    enabled: llmClient != null,
    thresholdMs: readTaskNamerAlertThresholdMs(),
  });

  /**
   * Fire-and-forget: generate a short AI name for a task. NEVER leaves a task
   * unnamed (issue #1526 Phase C4): when the LLM is unavailable, returns an
   * empty name, or fails outright, the deterministic prompt-derived fallback
   * is applied instead — during the 2026-07-24 grok burst every naming call
   * logged "LLM returned empty name", leaving whole batches unnamed and
   * degrading incident triage.
   */
  function autoNameTask(taskId: string, prompt: string, cwd: string, criteria?: string): void {
    const applyName = (name: string): void => {
      const current = taskStore.getTask(taskId);
      // Upgrade a still-unnamed task or one carrying the deterministic
      // creation-time placeholder (issue #1554: `autoNamed`); never overwrite
      // an authoritative name (explicit playbook/user name, or a prior upgrade).
      if (!current || (current.name && !current.autoNamed)) return;
      taskStore.renameTask(taskId, name);
      console.log(`[task-naming] Named task ${taskId}: "${name}"`);
      broadcastToAll(createSnapshotMessage({
        monitor,
        serverCwd,
        sttUrl,
        ttsUrl,
        activityMetaProvider: hookIngestion,
        coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
        getMaxActiveTasks,
        relationTaskStore: taskStore,
        terminalInputSnapshots: terminalInputCoordinator,
        userInputDeliveryProvider: userInputDeliveries,
      }));
    };

    // The deterministic fallback only fills a task that has no name yet. A
    // task already carrying its creation-time placeholder keeps it, and keeps
    // `autoNamed`, so the name stays marked as prompt-derived and a later
    // launch can still upgrade it once the LLM namer works again (#3561).
    const applyFallbackName = (): void => {
      if (taskStore.getTask(taskId)?.name) return;
      applyName(deterministicTaskName(prompt, cwd));
    };

    if (!llmClient) {
      applyFallbackName();
      return;
    }
    generateTaskNameDetailed(llmClient, prompt, cwd, criteria)
      // Record only the naming call's own outcome (issue #3616), before the
      // name is applied, so a later rename error is not counted as a failure.
      // An aborted call, a call kept local (breaker open, attempt budget
      // spent) and a transient provider failure say nothing about whether the
      // provider is dead, so none of them is recorded (issue #3980).
      .then(
        (result) => {
          const outcome = taskNamerOutcomeOf(result);
          if (outcome) taskNamerHealth.record(outcome);
          return result.name;
        },
        (err: unknown) => {
          if ((err as { name?: string } | null)?.name !== 'AbortError') taskNamerHealth.record('failure');
          throw err;
        },
      )
      .then((name) => {
        if (!name) {
          console.warn(`[task-naming] LLM returned empty name for task ${taskId}; keeping the deterministic name`);
          applyFallbackName();
          return;
        }
        applyName(name);
      })
      .catch((err) => {
        console.warn(`[task-naming] Failed to name task ${taskId}:`, err instanceof Error ? err.message : err);
        applyFallbackName();
      });
  }

  // --- HTTP (Hono) ---

  // Shared post-launch registration deps — used by both WS handler and REST routes
  const launchDependencyAdmission = new LaunchDependencyAdmission();
  // Filled after TaskStateSaveScheduler is constructed below. Launches fail
  // closed before that point so a half-open worker can never start without a
  // durable ownership marker. In normal startup no launch path is reachable
  // until after the scheduler has been installed.
  let flushTasksForLaunch: (() => Promise<void>) | undefined;
  const flushLaunchTaskState = async (): Promise<void> => {
    if (!flushTasksForLaunch) {
      throw new Error('Task persistence is not ready for a crash-safe launch');
    }
    await flushTasksForLaunch();
  };
  const loadoutStore = new LoadoutStore(kookrDir);
  const configEpochStore = new ConfigEpochStore(kookrDir);
  // One shared plugin mutation lock (RFC Layer 0 / Layer 4): the plugin routes,
  // the own-session assist, the Layer-4 auto-update runner, and the spawn gate
  // all serialize through THIS instance so no two paths mutate `~/.claude/plugins`
  // (or race an update against a spawn) concurrently.
  const pluginMutationService = new PluginMutationService();
  // The fleet set's runtime (fleet file, fleet check, external-change reaction).
  // The check probes with the Claude adapter's own binary and plugin flags.
  const pluginFleetInstalled = registryInstalledPlugins(homedir());
  const pluginFleet = new PluginFleetRuntime({
    loadoutStore,
    check: new FleetCheckService({
      loadoutStore,
      installedPlugins: pluginFleetInstalled,
      probeCommand: async () => {
        const claude = adapterRegistry
          .getAll()
          .find((a) => a.agentType === 'claude-code') as { fleetProbeCommand?: () => Promise<FleetProbeCommand> } | undefined;
        return claude?.fleetProbeCommand ? claude.fleetProbeCommand() : null;
      },
    }),
    epochStore: configEpochStore,
    autoUpdateStore: new AutoUpdateStore(kookrDir),
    mutation: pluginMutationService,
    installedPlugins: pluginFleetInstalled,
    homeDir: homedir(),
    liveTasks: () => taskStore.viewLiveTasks(),
  });
  // Created before the lifecycle deps (issue #4360) so every completion path
  // releases workspace leases; it only needs the already-loaded task store.
  const {
    leaseService,
    serverProjectId,
    policyResolver,
    attemptRepository,
  } = await createContributionWorkspaceServices({ kookrDir, serverCwd, taskStore });

  // The schedule service is built later in boot; terminations before then have
  // no schedule to record against.
  let scheduleServiceForLifecycle: Pick<ScheduleService, 'recordTaskTerminalOutcome'> | undefined;

  // The one LifecycleDeps object every complete/cancel/terminate path uses
  // (issue #4360). Paths that must behave differently derive from it with the
  // helpers in bootstrap/create-lifecycle-deps.ts; never build a new literal.
  const serverLifecycleDeps = createServerLifecycleDeps({
    adapter,
    monitor,
    taskStore,
    interactionLog,
    hookWatcher,
    watchdog,
    shadowRegistry,
    tokenTracker,
    suppressionTracker,
    queue,
    terminalInputCoordinator,
    leaseService,
    attemptRepository,
    issueClaimRegistry: issueClaimServices?.registry,
    getCleanupWorktreeOnComplete,
    getLongRunningJobReclaimCapMs,
    reflectWorktreesDir,
    onTaskOutcome: (taskId, outcome) => {
      onTaskOutcomeHolder?.(taskId, outcome);
    },
    // Live terminate → schedule consecutiveFailures (issue #2353).
    recordScheduleTaskTerminal: (taskId, status, terminationReason) =>
      scheduleServiceForLifecycle?.recordTaskTerminalOutcome(taskId, status, terminationReason),
    taskTailStore,
    githubStateStore,
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    // Silent-failure integrity (issue #1712): bounded auto-retry + operator
    // alert for schedule-provenance provider_transient failures. Operator-driven
    // completions strip these with withoutAutoRetry().
    providerTransientRetry: createProviderTransientRetryHandler({
      taskStore,
      launchTask: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    }),
    providerTransientAlert: createProviderTransientAlertHandler({
      enqueueAlert: ({ note }) => {
        broadcastToAll({
          type: 'alert',
          agentId: '',
          summary: 'Scheduled task failed (provider-transient) — auto-retries exhausted',
          details: note,
          severity: 'critical',
        });
      },
    }),
  });
  // Ralph, playbook chains and the remote relay complete through this one
  // auto-retry-free closure (issue #4386; tested in create-lifecycle-deps.test.ts).
  const completeTaskWithoutAutoRetry = createAutoRetryFreeCompleteTask(serverLifecycleDeps);

  const lifecycleDeps: AgentLifecycleDeps = {
    monitor, watchdog, hookWatcher, interactionLog, githubScanner, autoNameTask, taskStore,
    projectConfigStore,
    loadoutStore,
    configEpochStore,
    pluginMutationService,
    terminalInputCoordinator,
    getCleanupWorktreeOnComplete,
    reflectWorktreesDir,
    onTaskOutcome: (taskId, outcome) => {
      onTaskOutcomeHolder?.(taskId, outcome);
    },
    ...(issueClaimServices ? { issueClaimRegistry: issueClaimServices.registry } : {}),
    launchDependencyAdmission,
    getLaunchTimeoutMs,
    flushTasks: flushLaunchTaskState,
  };

  // Durable idempotency ledger (issue #1526 Phase B / FM2, FM3): protects
  // POST /api/tasks retries (e.g. a client timeout against an overloaded
  // server that had already created the task) from creating a duplicate.
  // Loaded before the launch service deps are built so the first launch
  // served can already see replay state from a prior process.
  const idempotencyLedger = new IdempotencyLedger(kookrDir, {
    ttlMs: currentSettings.idempotencyLedgerTtlMinutes * 60_000,
    maxEntries: currentSettings.idempotencyLedgerMaxEntries,
  });
  await idempotencyLedger.load();

  // CPU-aware admission threshold (issue #1630). Read once at boot — this is an
  // operational env knob, not a live-tunable setting; 0 (the default) disables
  // the gate so behavior is unchanged unless an operator opts in.
  const hostLoadAdmissionThreshold = readMaxHostLoadPerCpuFromEnv();
  if (hostLoadAdmissionThreshold > 0) {
    console.log(
      `[backpressure] CPU-aware admission enabled: rejecting launches while host load ` +
      `exceeds ${hostLoadAdmissionThreshold.toFixed(2)}/core (KOOKR_MAX_HOST_LOAD_PER_CPU)`,
    );
  }

  // Claim-repo resolver for the launch-path CAS (RFC PR 1b). Built once so
  // fork/upstream lookups share the process-lifetime cache with the HTTP
  // claim routes (createUpstreamOfResolver is invoked again later for routes;
  // each instance has its own cache, which is fine — lookups are rare).
  const launchPathUpstreamOf = createUpstreamOfResolver();

  // Lease-gated relaunch arbiter (issue #1711 / #1699 WS0.5): single mutual-
  // exclusion + post-release backoff for claimIssue launches. Always wired so
  // claimIssue paths cannot bypass the gate when the durable registry is off;
  // dead holders are reclaimed via task-store liveness (orphan → backoff).
  const relaunchArbiter = new RelaunchArbiter({
    isHolderLive: (holderId) => {
      const task = taskStore.getTask(holderId);
      return task !== undefined && !isTerminalStatus(task.status);
    },
  });

  // Per-agent launch success/failure counters (issue #1808) — launch service
  // records one outcome per launch; the paste-readiness wait (issue #3310)
  // notes a reason on the same instance; diagnostics routes snapshot it.
  const launchOutcomeMetrics = new LaunchOutcomeMetrics();
  bindLaunchOutcomeMetrics(launchOutcomeMetrics);

  // Boot-reliability (launch-latency) signal (issue #1898, WS1.6) — fed one
  // `agent-boot` sample per finalized launch from the #1589 phase timings, and
  // read at round-robin resolution to deprioritize an agent (the motivating
  // case: grok-build's >90s boot hang, #1642) whose recent boots are unhealthy
  // instead of selecting it and relying on the fire() wall-clock cap (#1708).
  const agentBootLatency = new AgentBootLatencyMonitor();

  // Grok session/OIDC readiness for schedule + RR selection (issue #2194).
  // Binary registration alone must not treat grok-build as launchable when
  // the shared ~/.grok/auth.json is expired — otherwise every schedule that
  // defaults to or pins grok fails closed even when claude-code is healthy.
  const grokAuthAvailability = new GrokAuthAvailabilityCache({
    resolveAuthPath: () => defaultGrokAuthPath(),
  });

  // Provider-pool health tracker (#1897, WS1.5 of #1699). Created before the
  // schedule runtime so WS1.3 (#1895) can feed substitution events into the
  // same counter the operational-alert evaluator thresholds on.
  const providerHealthTracker = new ProviderHealthTracker();

  // Launch service deps — shared by WS handler, REST routes, and the Ralph
  // cycler's fresh-runtime launcher inside wireEventPipeline.
  const launchServiceDeps: LaunchServiceDeps = {
    taskStore,
    adapterRegistry,
    agentAvailability,
    lifecycleDeps,
    loadoutStore,
    configEpochStore,
    pluginMutationService,
    launchDependencyAdmission,
    getMaxActiveTasks,
    getDefaultAgentType,
    roundRobinCursor,
    getDeprioritizedAgentTypes: (available) => agentBootLatency.deprioritizedTypes(available),
    recordLaunchBootHealth: (available) => agentBootLatency.recordLaunchResolution(available),
    // Issue #2194: decouple Grok session freshness from non-Grok launch selection.
    isGrokAuthUsable: () => grokAuthAvailability.isUsable(),
    refreshGrokAuthAvailability: async () => {
      await grokAuthAvailability.ensureFresh();
    },
    // Issue #2001: never silently cascade onto disallowed fallbacks (default: codex-cli).
    getAgentFallbackPolicy: () => ({
      disallow: currentSettings.disallowAgentFallback,
      allowlist: currentSettings.agentFallbackAllowlist,
    }),
    getBlacklistedAgentTypes: () => currentSettings.blacklistedAgentTypes,
    recordLaunchBootLatency: (agentType, timings) => agentBootLatency.record(agentType, timings),
    projectConfigStore,
    interactionLog,
    // Issue #2500: same shared audit trail the session reaper writes to, so a
    // launch-service-mediated reap of a late dtach master leaves a durable
    // `session.reap` row for the same forensic tooling.
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    kookrDir,
    terminalBackend,
    isAccepting: () => drainController.isAccepting(),
    // Issue #2085: loadError alone is enough to block autonomous launches even
    // if the in-memory kill-switch bit were somehow cleared without recovery.
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    validateLaunchCwd: config.validateLaunchCwd,
    bypassAllPermissions,
    idempotencyLedger,
    getLaunchTimeoutMs,
    flushTasks: flushLaunchTaskState,
    launchOutcomeMetrics,
    // issue #1526 Phase C / C3: pending-queue depth limit + per-source spawn
    // budget, with the SAME watchdog-aware capacity-ledger builder /api/health
    // uses so a 429 body and the health endpoint tell one story.
    getMaxPendingTasks,
    spawnRateLimiter,
    getReservedActiveSlots,
    getReservedSlotSources,
    getCapacityLedger: () => {
      const now = Date.now();
      const maxHoldMs = getLongRunningJobReclaimCapMs();
      return buildCapacityLedger(taskStore.viewTasks(), {
        now,
        maxActiveTasks: getMaxActiveTasks(),
        isCompletionHeld: (task) => isCompletionHoldActive(task, now, maxHoldMs),
        isHungSuspect: (task) =>
          resolveTaskAttentionSignals(task, { queue, watchdog, monitor, getLongRunningJobReclaimCapMs }, now).hungSuspect,
        isLaunching: (task) => taskStore.hasFreshActiveLaunchReservation(task.id),
        reservedActiveSlots: getReservedActiveSlots(),
        reservedSlotSources: getReservedSlotSources(),
      });
    },
    // CPU-aware admission (issue #1630): reject new launches while the host is
    // CPU-saturated so a burst of compile/test-heavy tasks cannot starve the
    // supervisor event loop. Opt-in via KOOKR_MAX_HOST_LOAD_PER_CPU (0 = off,
    // the default), read at boot; the sample is read live per launch.
    getMaxHostLoadPerCpu: () => hostLoadAdmissionThreshold,
    getHostLoadSample: () => ({ load1m: loadavg()[0], cpuCount: cpus().length }),
    // issue #1711: relaunch arbiter is always on. claimIssue launches that
    // also have resolveClaimRepo + registry (flag on) go through the hard
    // lease gate; flag-off keeps R7 claimIssue no-op (no resolveClaimRepo).
    relaunchArbiter,
    // RFC PR 1b: hot-path claim CAS. Flag-off leaves these undefined →
    // claimIssue on LaunchOpts is a strict no-op (R7). When on, the arbiter
    // and the durable registry both admit the launch (mutex + claim).
    ...(issueClaimServices ? {
      issueClaimRegistry: issueClaimServices.registry,
      resolveClaimRepo: (input: { cwd: string; repoFlag?: string }) => resolveClaimRepo(
        input,
        {
          getProjectId,
          activeProjectIds: () => taskStore.getProjectIds(),
          upstreamOf: launchPathUpstreamOf,
        },
      ),
    } : {}),
  };

  // Re-queue-after-reset scheduler (issue #1896 / #1699 WS1.4): auto-resume a
  // provider-paused issue at its reset time — jittered + token-bucket-bounded,
  // with dedup keyed on the issue-claim relaunch lease (NOT the 24h launch
  // ledger, which cannot span a multi-day pause). The reaper's provider_paused
  // branch records the held issue (TimerDeps.recordProviderPause, below) and the
  // schedule-runner sweeps it once per tick.
  const providerResetScheduler = new ProviderResetScheduler({
    arbiter: relaunchArbiter,
    launch: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    resolveAutomationProjectId: async (opts) => resolveScheduleAutomationProjectId({
      playbookPath: opts.playbookId,
      cwdProjectId: await getProjectId(opts.cwd),
    }),
    // Drop a queued resume only when the recorder was DELIVERED (completed) or
    // deliberately cancelled — re-dispatching those would duplicate work the
    // lease alone cannot rule out. A `terminated` recorder is the expected
    // post-reset reap (see lifecycle-timers), so it stays resume-eligible; the
    // sweep's lease check then decides timing.
    shouldResume: (entry) => {
      if (entry.recordedTaskId === undefined) return true;
      const recorder = taskStore.getTask(entry.recordedTaskId);
      if (recorder === undefined) return true;
      return recorder.status !== 'completed' && recorder.status !== 'cancelled';
    },
    onEvent: (event) => {
      if (event.type === 'resume') {
        console.log(
          `[provider-reset] resuming ${event.key.repo}#${event.key.number} `
          + `(resumeAt=${new Date(event.resumeAt).toISOString()})`,
        );
      } else if (event.type === 'resume_failed') {
        console.warn(
          `[provider-reset] resume launch failed for ${event.key.repo}#${event.key.number}: ${event.error}`,
        );
      }
    },
  });

  // Resource watchdog (issue #1724): host-pressure actuator that spawns a
  // briefed, throttled investigation task. On by default (issue #3937;
  // `KOOKR_RESOURCE_WATCHDOG=0` turns it off). Spawns go through launchTask so
  // capacity/backpressure and reserved-slot posture apply unchanged.
  //
  // Issue #2078: when the actuator stays off under pressure, page Discord via
  // WatchdogDisabledPressureAlerter. The alerter is installed after
  // detectorBroadcast is built (holder below) so fire/clear edges spool to
  // the operator-signal outbox; until then evaluate is a no-op.
  const resourceWatchdogStatePath = join(kookrDir, 'resource-watchdog.state.json');
  const resourceWatchdogAuditPath = defaultResourceWatchdogAuditPath(kookrDir);
  const resourceWatchdogAuditSink = new JsonlResourceWatchdogAuditSink(resourceWatchdogAuditPath);
  const buildResourceWatchdogConfig = (): ResourceWatchdogConfig => {
    const envCfg = readResourceWatchdogConfigFromEnv(process.env);
    // Under Vitest, refuse ambient auto-enable unless the test process
    // explicitly set KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE. Hosts running the
    // suite often already trip soft-bound dtach pressure; auto-spawning
    // investigation tasks into integration harnesses is not the #2354 goal.
    const autoEnableOnPressure =
      process.env.VITEST
      && process.env.KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE == null
        ? false
        : envCfg.autoEnableOnPressure;
    return {
      ...envCfg,
      autoEnableOnPressure,
      taskCwd: process.env.KOOKR_RESOURCE_WATCHDOG_CWD?.trim() || serverCwd,
      stateFilePath: resourceWatchdogStatePath,
      auditLogPath: resourceWatchdogAuditPath,
    };
  };
  // Filled once detectorBroadcast exists (after signal-delivery config).
  const watchdogDisabledPressureAlerterHolder: {
    current: WatchdogDisabledPressureAlerter | null;
  } = { current: null };
  const resourceWatchdogService = createResourceWatchdogService({
    getConfig: buildResourceWatchdogConfig,
    sampler: createResourceWatchdogHostSampler({
      getSessionPressure: () => {
        const snap = sessionReaper.getHealthSnapshot();
        return {
          orphanSessionCount: snap.lastOrphanCount,
          terminalLeakCount: snap.lastTerminalLeakCount,
        };
      },
    }),
    stateStore: new FileResourceWatchdogStateStore(resourceWatchdogStatePath),
    auditSink: resourceWatchdogAuditSink,
    launchTask: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    // Stamp the server checkout (typically Kookr). Pausing Lucy does not halt
    // watchdog recovery; production always stamps so a missing id cannot slip
    // past the autonomous launch gate (issue #3224).
    getAutomationProjectId: () => getProjectId(serverCwd),
    // Byte-capped tail only — never readFileSync the whole server.log under
    // pressure (issue #1553 lesson; prod logs can be multi-GB).
    readServerLogTail: () => readTrailingFileBytes(join(kookrDir, 'server.log'), 32 * 1024),
    // Same shared cache as /api/health staleProcesses + reaper pressure
    // (issues #2039 / #2350). Only consulted while the actuator is off.
    getStaleDtachCount,
    // Issue #3247: reclaim stale dtach / session orphans on this tick before
    // spawning another investigation agent under those leak-class triggers.
    hostStaleDtachReaper,
    sessionReaper,
    pressureWhileDisabledAlerter: {
      evaluate: (input) => {
        watchdogDisabledPressureAlerterHolder.current?.evaluate(input);
      },
    },
  });

  // Host freeze breaker: a 2 s loop that watches for the conditions behind
  // the 2026-12-26 WSL2 host freeze (GPU channel stall, VRAM at the spill line,
  // memory thrash), stops the one task job causing it, and tells that task.
  // Default `enforce` stops the job; `KOOKR_FREEZE_BREAKER=observe` only
  // records incidents, `off` disables.
  const hostFreezeBreakerSender = new GuardedInputSender({
    adapter,
    isAwaitingChoice: (sessionId) => monitor.isAwaitingChoice(sessionId),
  });
  // Under Vitest the breaker stays off unless a test sets KOOKR_FREEZE_BREAKER:
  // server harnesses must not time the host's real nvidia-smi.
  const hostFreezeBreakerConfig = readHostFreezeBreakerConfigFromEnv(
    process.env.VITEST && process.env.KOOKR_FREEZE_BREAKER == null
      ? { ...process.env, KOOKR_FREEZE_BREAKER: 'off' }
      : process.env,
    join(kookrDir, 'freeze-breaker-incidents.jsonl'),
  );
  const hostFreezeBreakerService = new HostFreezeBreakerService({
    getConfig: () => hostFreezeBreakerConfig,
    sampler: new FreezeHostSampler({
      gpu: new GpuLatencyProbe({
        timeoutMs: hostFreezeBreakerConfig.thresholds.gpuProbeTimeoutMs,
        intervalMs: 5_000,
      }),
    }),
    scanProcesses: (windowMs) => scanFreezeProcesses(windowMs),
    listActiveTasks: () => taskStore.viewTasks()
      .filter((task) => task.status === 'inProgress')
      .map((task) => ({ taskId: task.id, sessionId: liveSessionIdOf(task) ?? null })),
    getSessionRootPid: async (sessionId) => (await terminalBackend.getSessionRootPid?.(sessionId)) ?? null,
    sendLine: async (sessionId, text) => (await hostFreezeBreakerSender.send(sessionId, text)).outcome,
    readStartTicks: (pid) => readStartTicks(pid),
    signal: (pid, sig) => process.kill(pid, sig),
  });

  let remoteLaunchBroker: import('../remote/launch-broker.js').RemoteLaunchBroker | undefined;
  if (process.env.KOOKR_RELAY_URL?.trim()) {
    const { createRemoteLaunchBrokerFromEnv, remoteLaunchFeatureEnabled } = await import('../remote/launch-broker.js');
    if (remoteLaunchFeatureEnabled()) {
      remoteLaunchBroker = createRemoteLaunchBrokerFromEnv({
        launchTask: (opts) => launchTask(launchServiceDeps, opts),
        getActiveLaunchCount: ({ projectId, agentType }) => taskStore.viewTasks().filter((task) => (
          (task.status === 'open' || task.status === 'pending' || task.status === 'inProgress')
          && task.projectId === projectId
          && task.agentType === agentType
        )).length,
        getDefaultAgentType,
        allowCollaboratorGrants: true,
      });
      console.log('[remote] launch broker enabled');
    }
  }

  // Terminal-relaunch cap (issue #1901): a non-negative integer bounds runaway
  // relaunch; `0` disables the cap. Invalid/blank values fall back to the
  // service default. Left undefined so the service applies its own default.
  const terminalRelaunchMaxRaw = process.env.KOOKR_LOOP_TERMINAL_RELAUNCH_MAX;
  const terminalRelaunchMaxParsed =
    terminalRelaunchMaxRaw !== undefined ? Number.parseInt(terminalRelaunchMaxRaw, 10) : NaN;
  const terminalRelaunchMax =
    Number.isInteger(terminalRelaunchMaxParsed) && terminalRelaunchMaxParsed >= 0
      ? terminalRelaunchMaxParsed
      : undefined;

  const ralphLoopService = new RalphLoopService({
    taskStore,
    monitor,
    serverCwd,
    broadcastToAll,
    interactionLog,
    ralphCycler,
    terminalBackend,
    tokenTracker,
    launchFreshTaskSession: (task, prompt, opts) => launchFreshTaskSession(launchServiceDeps, task, prompt, opts),
    loopDeliveryWatchdog,
    resolveDeliverySnapshot,
    // Terminal-loop relaunch policy (issue #1901 / WS2.3): re-arm capped/stalled
    // loops through the same WS0.5 arbiter that gates every other relaunch
    // actuator. Disable auto-relaunch with KOOKR_LOOP_TERMINAL_RELAUNCH=false
    // (needs-human escalation on budget exhaustion still fires).
    relaunchArbiter,
    terminalRelaunchEnabled: process.env.KOOKR_LOOP_TERMINAL_RELAUNCH !== 'false',
    ...(terminalRelaunchMax !== undefined ? { terminalRelaunchMax } : {}),
    // The loop owns relaunch, so no provider-transient auto-retry beside it.
    completeTask: (taskId) => completeTaskWithoutAutoRetry(taskId),
  });

  // Playbook chains (RFC rfc-playbook-chains): repeats a playbook launch as a
  // sequence of tasks, launching each next iteration itself. Constructed here so
  // routes and the WS handler can start/stop chains; its sweep is started only
  // after the startup recovery phase below (recovery may reopen a chain tip).
  const playbookChainService = new PlaybookChainService({
    getLongRunningJobReclaimCapMs,
    taskStore,
    launchTask: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    resolveAutomationProjectId: (cwd) => getProjectId(cwd),
    monitor,
    listAsks: () => askService?.all() ?? [],
    // Same provider-pause check the completion sweeps use (issue #1667).
    isProviderPaused: (task) => {
      const agentId = task.sessions[task.sessions.length - 1]?.tmuxSession;
      if (!agentId) return false;
      const anomaly = queue.peek(agentId);
      return isProviderPaused({
        events: monitor.getAgentEvents(agentId),
        anomalyType: anomaly?.type ?? null,
        anomalyExplanation: anomaly?.explanation ?? null,
      });
    },
    completeIteration: async (task, how, stillValid) => {
      await surfaceDirtyWorktreeOnHeadlessCompletion(task, {
        taskStore,
        auditLogPath: join(kookrDir, 'audit.jsonl'),
        broadcastToAll,
      });
      // The dirty-worktree check awaited git; re-validate before completing.
      if (!stillValid()) return false;
      // The chain launches the next iteration itself: no auto-retry beside it.
      try {
        await completeTaskWithoutAutoRetry(task.id, {
          actorSource: 'system',
          completionPath: how === 'signalled' ? 'normal' : 'recovery',
          lessonGateExempt: how === 'signalled' ? 'chain_signal_complete' : 'chain_idle_complete',
          interactionLogReason: how === 'signalled' ? 'chain_signal_complete' : 'chain_idle_complete',
          respectCompletionHold: true,
          maxHoldMs: getLongRunningJobReclaimCapMs(),
        });
      } catch (err) {
        if (err instanceof CompletionHeldError) return false;
        throw err;
      }
      return true;
    },
    // Called only after startup (sweeps, routes), by which time the snapshot
    // broadcaster wired below exists.
    onChanged: () => requestSnapshotBroadcast(),
    flushTasks: flushLaunchTaskState,
    // The reconcile sweep's rule, plus the operator's "keep worktree" choice
    // stored at completion (issue #3972): see reclaimEndedChainWorktree.
    reclaimWorktree: async (task) => {
      await reclaimEndedChainWorktree(taskStore, task.id, interactionLog, {
        cleanupOnComplete: getCleanupWorktreeOnComplete() ?? true,
      });
    },
    logger: console,
  });
  lifecycleDeps.onPendingTaskPromoted = async (task) => {
    await ralphLoopService.claimLatestLiveOwner(task);
  };

  // --- Event pipeline ---

  let remoteRelayRuntime: RemoteRelayRuntime | null = null;

  // #1775: shed non-critical full-snapshot rebuilds when event-loop p95 is
  // already saturated. The resource-status service is constructed later, so
  // this holder is filled in once sampling starts (fail-open until then).
  const snapshotShedConfig = readSnapshotShedConfigFromEnv();
  console.log(
    snapshotShedConfig.eventLoopDelayThresholdMs > 0
      ? `[snapshot-shed] non-critical full-snapshot rebuilds skip when event-loop p95 > ` +
          `${snapshotShedConfig.eventLoopDelayThresholdMs}ms`
      : '[snapshot-shed] Snapshot rebuild shed disabled (set KOOKR_SNAPSHOT_SHED_EVENT_LOOP_DELAY_MS to enable)',
  );
  let getEventLoopDelayP95MsForSnapshotShed: () => number | null | undefined = () => null;

  // Machine + fleet vitals for the dashboard (display only). Created before the
  // event pipeline because the pipeline reports each tool call to it; sampled
  // from the resource-status tick further down.
  const fleetVitalsService = createFleetVitalsService({
    taskStore,
    monitor,
    broadcastToAll,
    hasDashboardClients: () => connectionRegistry.dashboardCount() > 0,
    gpuProbe: fleetVitalsGpuProbe,
  });

  const {
    abortPendingSuggestion,
    requestSnapshotBroadcast,
    getSnapshotShedMetrics,
  } = wireEventPipeline({
    adapter, monitor, taskStore, tokenTracker, watchdog,
    githubScanner, llmClient, serverCwd, broadcastToAll,
    telemetryLog,
    ralphCycler,
    ralphLoopService,
    hookIngestion,
    terminalInputCoordinator,
    userInputDeliveries,
    taskShareService: {
      publishTaskProjectionForTask: (taskId) => remoteRelayRuntime?.publishTaskProjectionForTask(taskId),
    },
    onPermissionBlocked: (taskId, promptText) => {
      onPermissionBlockedHolder?.(taskId, promptText);
      remoteRelayRuntime?.publishPermissionBlocked(taskId);
    },
    permissionAlertBreaker,
    getEventLoopDelayP95Ms: () => getEventLoopDelayP95MsForSnapshotShed(),
    snapshotShedEventLoopDelayThresholdMs: snapshotShedConfig.eventLoopDelayThresholdMs,
    // #2409: reuse the #1725 WS load-shed gate as the authoritative shed signal
    // so the coalesced flush skips the createSnapshotMessage rebuild while the
    // broadcaster is shedding (it discards any snapshot built during a shed).
    getLoadShedActive: () => realtime.isLoadShedActive(),
    onToolCall: (toolName) => fleetVitalsService.noteToolCall(toolName),
  });
  // Launches and promotions show the task as soon as they begin (they run only
  // after this point in startup).
  let summariesQueued = false;
  lifecycleDeps.requestSnapshotBroadcast = () => {
    requestSnapshotBroadcast();
    // The sidebar counts active tasks from the summaries, not from the agent
    // list. Deferred, so a failure cannot reach the launch that asked for it.
    if (summariesQueued) return;
    summariesQueued = true;
    setImmediate(() => {
      summariesQueued = false;
      try {
        broadcastProjectSummaries();
      } catch (err) {
        console.warn('[launch] Project summary broadcast failed', err);
      }
    });
  };
  // An agent whose startup preflight failed and that a later re-probe
  // registered: push a snapshot so open dashboards list it without a reload.
  agentAvailability.onAvailable(() => requestSnapshotBroadcast());

  // Terminal input deps — used by terminal bridge handlers
  const terminalDeps: TerminalInputDeps = {
    monitor, watchdog, abortPendingSuggestion, broadcastToAll, serverCwd, taskStore,
  };

  // Issue #1721: defer heavy recovery (session reattach + hook replay) until
  // AFTER the HTTP listener binds so /api/health and /api/ready are reachable
  // during the multi-minute recovery window. The gate starts `initializing`
  // and flips to ready only after post-listen recovery completes.
  const startupReadiness = new StartupReadiness(serverStartedAt);
  let startupRecoverySummary: StartupRecoverySummary | null = null;

  // Reap worktrees for tasks reconcile drove to a terminal state at boot
  // (#1727). Prior-process crashes leave dead-session tasks whose worktrees
  // were never reaped — the dominant disk leak in the incident. Mirrors the
  // boot claim-release additive call and honors cleanupWorktreeOnComplete for
  // the completed subset.
  //
  // Ordering is load-bearing: this runs AFTER runStartupRecoveryPhase, which
  // relaunches recoverable dead-session tasks back into their worktree. By
  // now those tasks have been reopened (open/inProgress), so the helper's
  // terminal-status re-check skips them — cleanup only touches tasks that are
  // still terminal, never a worktree recovery just re-adopted.
  //
  // Awaited (not fire-and-forget) so a slow reap cannot outlive boot and race
  // later startup phases; inspectWorktreeCleanup preserves dirty/unmerged/
  // shared worktrees, and per-task errors are swallowed inside the helper.
  try {
    const reaped = await cleanupReconciledTaskWorktrees(
      taskStore,
      reconcileResult,
      interactionLog,
      { cleanupCompleted: getCleanupWorktreeOnComplete() },
    );
    if (reaped.length > 0) {
      console.log(`[worktree-cleanup] boot reconcile reaped worktrees for ${reaped.length} task(s)`);
    }
  } catch (err) {
    console.warn('[worktree-cleanup] boot reap failed:', err instanceof Error ? err.message : err);
  }

  // Reclaim reflect worktrees orphaned by a crash between `git worktree add`
  // and reflect-task completion (plus a 7-day TTL backstop). Best-effort —
  // a sweep failure must never block startup. Independent of session recovery.
  try {
    const { removed, kept } = await sweepReflectWorktrees({ reflectWorktreesDir, taskStore });
    if (removed > 0) {
      console.log(`[reflect-sweep] removed ${removed} orphaned reflect worktree(s), kept ${kept}`);
    }
  } catch (err) {
    console.warn('[reflect-sweep] startup sweep failed:', err instanceof Error ? err.message : err);
  }

  // Durable ops-status card (issue #1995): last-known-good digest on disk for
  // when Discord is down. Live fields are sampled at each edge write; the
  // resource-status service is bound later (TDZ-safe — only called at edge time).
  let getLatestResourceStatusForOps: () => SystemResourceStatus | null = () => null;
  const opsStatusWriter = new OpsStatusWriter({
    filePath: opsStatusPath(kookrDir),
    getLiveFields: () => {
      const capacity = launchServiceDeps.getCapacityLedger?.() ?? null;
      const latest = getLatestResourceStatusForOps();
      const disk = latest?.host?.dataDirectory;
      const sha =
        buildInfo.commitHash && buildInfo.commitHash !== 'dev' ? buildInfo.commitHash : null;
      return {
        sha,
        hungSuspectCount: capacity?.byClass.hungSuspect ?? null,
        dataDirectoryFreePercent: disk?.diskFreePercent ?? null,
        dataDirectoryFreeBytes: disk?.diskFreeBytes ?? null,
        safeMode: getSafeModeStatus(),
      };
    },
  });
  const noteOpsStatusAlert = (
    alert: Extract<ServerMessage, { type: 'alert' }>,
  ): void => {
    void opsStatusWriter.noteFromAlert(alert);
  };

  // Operator-signal bridge for operational-alert fire/recover edges (issue #1716).
  // Defined before schedule / pipeline-starvation / lesson-spool so those emitters
  // can share detectorBroadcast with deploy-lag and prod-smoke (issues #1986/#1987/#1990).
  // SignalDeliveryService (the outbox tail → Discord/Telegram) still starts later;
  // spooling here only writes files when a delivery channel resolves — an
  // explicit chat / webhook, or the bot owner's private chat (issue #3924).
  // With none, the wiring logs once that alerts stay on this machine.
  const signalDelivery = wireSignalDelivery({ env: process.env, broadcastToAll });
  const { detectorBroadcast } = signalDelivery;

  // Attached task supervision (RFC attachable-task-supervisor, P2a): heartbeat +
  // deadline wakes, watchdog and fresh-episode self-healing. Operator alerts reuse
  // detectorBroadcast (dashboard + operator-signal outbox -> Telegram/Discord).
  // Autonomous actuation is gated like other autonomous actors (SAFE MODE, paused
  // project, drain) plus KOOKR_SUPERVISION_WAKE_DISABLED.
  const supervisionService = new SupervisionService({
    dataDir: kookrDir,
    taskStore,
    monitor,
    adapter,
    defaultCwd: serverCwd,
    alert: detectorBroadcast,
    // Nothing actuates until startup recovery (reattach, hook replay, crash relaunch) is done,
    // or a supervisor that recovery is about to relaunch would be replaced as "crashed".
    getStartupReadyAtMs: () => {
      if (startupReadiness.getPhase() !== 'ready') return undefined;
      const readyAt = startupReadiness.getProgress().readyAt;
      return readyAt ? Date.parse(readyAt) : undefined;
    },
    isAccepting: () => drainController.isAccepting(),
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    // Gate on the SUPERVISOR task's project (its cwd), not the server's.
    getProjectId: (cwd) => getProjectId(cwd),
    launchSupervisor: async ({ prompt, cwd, idempotencyKey }) => {
      const prepared = await preparePlaybookLaunchWithMetadata({
        cwd,
        playbookSourceCwd: cwd,
        taskTargetCwd: cwd,
        taskTargetCwdExplicit: true,
        playbookPath: 'task-supervisor.md',
        scope: 'plugin',
        parameterValues: { prompt },
      });
      const automationProjectId = await getProjectId(cwd);
      const result = await launchTask(
        launchServiceDeps,
        {
          ...prepared.launchOpts,
          launchSource: 'supervision',
          launchActorId: 'kookr',
          idempotencyKey,
        },
        { deliveryPolicy: prepared.deliveryPolicy, automationProjectId },
      );
      return { taskId: result.task.id };
    },
    abortTask: (taskId) => cancelTask(taskId, serverLifecycleDeps),
  });

  // Supervisor sentinel (RFC supervisor-sentinel, issue #4239, P0): dry run. It reads task, watchdog
  // and transcript facts, logs what it would do, and acts on nothing: no input sender, reopen, ask or
  // alert is passed to it.
  const sentinelService = new SentinelService({
    dataDir: kookrDir,
    isDisabled: () => isSentinelDisabled(),
    findLead: (taskId) => {
      const task = taskStore.getTask(taskId);
      return task ? { id: task.id, name: task.name ?? task.id, live: task.status === 'inProgress' } : undefined;
    },
    facts: createSentinelFactsPort({
      taskStore,
      watchdog,
      getSessionRootPid: async (sessionId) => (await terminalBackend.getSessionRootPid?.(sessionId)) ?? null,
      readProcessTable,
      getDeliveries: (sessionId) => userInputDeliveries.getSnapshot(sessionId),
      dispositionLedgerPath: join(kookrDir, 'disposition.jsonl'),
      serverStartedAtMs: restartEpoch,
    }),
  });

  // hungSuspect residual page after TTL reclaim (issue #1993). Page-only;
  // uses detectorBroadcast so fire/clear edges spool to Discord.
  const hungSuspectResidualAlerter = new HungSuspectResidualAlerter({
    broadcast: detectorBroadcast,
  });

  // Permission-prompt page (issue #3872): pages the operator when a task's
  // agent has waited on a permission prompt for 3+ minutes. Page-only.
  // Issue #3925: with Telegram on, the threshold sends the operator a card
  // with Approve once / Deny instead of the plain page. The holder is filled
  // once the Telegram integration has started (further down).
  let permissionCardHolder: PermissionPromptCardPort | undefined;
  const permissionPromptWaitAlerter = new PermissionPromptWaitAlerter({
    broadcast: detectorBroadcast,
    card: {
      offer: (taskId, waitedMs) => permissionCardHolder?.offer(taskId, waitedMs) ?? Promise.resolve(false),
      close: (taskId) => permissionCardHolder?.close(taskId),
    },
  });

  // Lucy speaks up when a task has waited a minute on a permission prompt
  // (issue #3932): a card with the command and Approve once / Deny on her
  // panel, and one sentence. Owner dashboards only, on connect and on change.
  // What Lucy says or writes without being asked (a permission notice, a question read out, a line
  // about a task, a launch report) is recorded here, once for the whole server, and shown to her on her
  // next turn in any conversation, so "make it proceed" has something to point at (issue #4143).
  const lucyUnprompted = createLucyUnpromptedLog();

  const lucyPermissionNotifier = new LucyPermissionNotifier({
    onSaid: (said) => lucyUnprompted.record({ key: `permission:${said.noticeId}`, text: said.text, tasks: said.tasks, stillOpen: said.stillOpen }),
    push: (cards, announce) => pushLucyPermissionCards(connectionRegistry.snapshotDashboardConnections(), cards, announce),
    getAnomaly: (sessionId) => queue.getAnomaly(sessionId),
    getAgentEvents: (sessionId) => monitor.getAgentEvents(sessionId),
    capturePane: (sessionId) => adapter.captureDisplay(sessionId),
    getAfterMs: () => (currentSettings.lucyPermissionNoticeAfterSeconds ?? DEFAULT_LUCY_PERMISSION_NOTICE_AFTER_SECONDS) * 1000,
  });

  // Lucy writes a word in her thread when something happens to a task she did not launch: it failed,
  // went quiet, lost contact, went over its budget, or said it is finished and still waits for a
  // review ten minutes later.
  // Held, grouped and rate-limited in the notifier; owner dashboards only; never sent again on
  // reconnect. Nothing is spoken.
  const lucySaysNotifier = new LucySaysNotifier({
    onWritten: (written) => lucyUnprompted.record({ key: `says:${written.id}`, text: written.text, tasks: written.tasks }),
    push: (message) => pushLucySays(connectionRegistry.snapshotDashboardConnections(), message),
    // No dashboard open: the lines that need the operator go to their phone, under the Telegram alert policy and a rate cap.
    offline: createLucySaysOffline({ config: signalDelivery.config, dir: signalDelivery.dir }),
    // A task she launched is reported by the launch controller, in the conversation that asked for it,
    // for the kinds it reports, while it still knows the task (not ended, among the last 200). Otherwise
    // the controller cannot report it, so the line writer does.
    isOwnLaunch: (taskId, kind) => LAUNCH_REPORTED_KINDS.has(kind) && lucyOperatorHolder.get()?.launch?.tracks(taskId) === true,
    // Asked when a grouping window closes and when a held "wants review" comes due: a task that picked
    // up again, or that Kookr closed in the meantime, is left out.
    stillTrue: (event) => taskEventStillTrue(event, taskStore.getTask(event.taskId), (sessionId) => queue.getAnomaly(sessionId)?.type),
    // "Less like this": read live, so a kind muted from any tab applies to the next event.
    isMuted: (kind) => currentSettings.lucySaysMutedKinds?.includes(kind) === true,
    // What a line adds, read when it is written: the pull request a finished task opened, and what a
    // quiet task waits for. Structured state only; nothing the task printed goes into her sentence.
    describe: (event) => {
      const task = taskStore.getTask(event.taskId);
      if (!task) return undefined;
      if (event.kind === 'wants_review') {
        const prs = githubStateStore.getTaskState(task.id).prs;
        const pullRequest = pullRequestFact(prs, (pr) => githubStateStore.authorshipOf(task.id, { owner: pr.ref.owner, repo: pr.ref.repo, number: pr.ref.number, branch: pr.branch }) === 'self');
        return pullRequest ? { pullRequest } : undefined;
      }
      if (event.kind === 'stalled') {
        const nowMs = Date.now();
        if (askService?.all().some((ask) => ask.taskId === task.id && ask.state === 'pending' && ask.expiresAt > nowMs)) return { waitingOn: 'question' as const };
      }
      return undefined;
    },
  });
  const stopLucySaysObserver = queue.addObserver({
    admitted: (event) => {
      if (!taskEventForFinding(event.anomaly.type)) return;
      try {
        const task = taskStore.findTaskBySession(event.agentId);
        const said = task && !isTerminalStatus(task.status) ? eventOfFinding(event.anomaly, task, projectOf(task)) : undefined;
        if (said) lucySaysNotifier.note(said);
      } catch (err) {
        console.warn('[lucy-says] finding note failed:', err);
      }
    },
  });
  // False until the outcomes replayed at start-up have gone by: those are not news to write about.
  let lucySaysOutcomesLive = false;

  // finishedAwaitingAck residual page after TTL reclaim (issue #2077). Page-only;
  // uses detectorBroadcast so fire/clear edges spool to Discord.
  const finishedAwaitingAckResidualAlerter = new FinishedAwaitingAckResidualAlerter({
    broadcast: detectorBroadcast,
  });

  // fail-closed schedule-pause residual page (issue #2426). Page-only;
  // never re-enables a schedule. detectorBroadcast spools fire/clear to Discord.
  const schedulesPausedResidualAlerter = new SchedulesPausedResidualAlerter({
    broadcast: detectorBroadcast,
  });

  // resourceWatchdog disabled-under-pressure page (issue #2078). Page-only;
  // enable remains an operator decision. Holder is installed before
  // startBackgroundServices so the first tick can page.
  watchdogDisabledPressureAlerterHolder.current = new WatchdogDisabledPressureAlerter({
    broadcast: detectorBroadcast,
  });

  // provider_paused occupancy page (issue #2079). Page-only for the occupancy
  // bound; hard-TTL reclaim is separate on the liveness tick. detectorBroadcast
  // spools fire/clear edges to Discord.
  const providerPausedOccupancyAlerter = new ProviderPausedOccupancyAlerter({
    broadcast: detectorBroadcast,
  });

  // Live hard TTL for provider_paused reclaim (default 2h, cap 6h). Env
  // `KOOKR_PROVIDER_PAUSED_HARD_TTL_MS` overrides when finite and positive.
  const getProviderPausedHardTtlMs = (): number => {
    const raw = process.env.KOOKR_PROVIDER_PAUSED_HARD_TTL_MS;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(Math.floor(parsed), MAX_PROVIDER_PAUSED_HARD_TTL_MS);
      }
    }
    return DEFAULT_PROVIDER_PAUSED_HARD_TTL_MS;
  };

  // Soft TTL for capacity-aware early reclaim (issue #2225, default 40m).
  // Env `KOOKR_PROVIDER_PAUSED_SOFT_TTL_MS` overrides when finite and positive;
  // always clamped at or below the hard TTL.
  const getProviderPausedSoftTtlMs = (): number => {
    const hard = getProviderPausedHardTtlMs();
    let soft = DEFAULT_PROVIDER_PAUSED_SOFT_TTL_MS;
    const raw = process.env.KOOKR_PROVIDER_PAUSED_SOFT_TTL_MS;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        soft = Math.floor(parsed);
      }
    }
    return Math.min(soft, hard);
  };

  // Soft TTL for capacity-pressure FAA early reclaim (issue #2355, default 5m).
  // Env `KOOKR_FINISHED_AWAITING_ACK_SOFT_TTL_MS` overrides when finite and
  // positive; always clamped at or below the hard TTL and never below 2m.
  const getFinishedAwaitingAckSoftTtlMs = (): number => {
    const hard = getFinishedAwaitingAckTtlMs();
    let soft = DEFAULT_FINISHED_AWAITING_ACK_SOFT_TTL_MS;
    const raw = process.env.KOOKR_FINISHED_AWAITING_ACK_SOFT_TTL_MS;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        soft = Math.floor(parsed);
      }
    }
    return Math.min(hard, Math.max(MIN_FINISHED_AWAITING_ACK_SOFT_TTL_MS, soft));
  };

  // Capacity gate for soft provider_paused reclaim (issue #2225 AC3).
  // Reuses the same ledger builder as /api/health so the soft-TTL gate and
  // freeForGeneralSources tell one story.
  const getCapacityAllowsProviderPausedEarlyReclaim = (
    providerPausedCount: number,
  ): boolean => {
    try {
      const now = Date.now();
      const maxHoldMs = getLongRunningJobReclaimCapMs();
      const capacity = buildCapacityLedger(taskStore.viewTasks(), {
        now,
        maxActiveTasks: getMaxActiveTasks(),
        isCompletionHeld: (task) => isCompletionHoldActive(task, now, maxHoldMs),
        isHungSuspect: (task) =>
          resolveTaskAttentionSignals(task, { queue, watchdog, monitor, getLongRunningJobReclaimCapMs }, now).hungSuspect,
        isLaunching: (task) => taskStore.hasFreshActiveLaunchReservation(task.id),
        reservedActiveSlots: getReservedActiveSlots(),
        reservedSlotSources: getReservedSlotSources(),
      });
      const freeForGeneralSources =
        capacity.freeForGeneralSources
        ?? Math.max(0, capacity.maxActiveTasks - capacity.effectiveWorking);
      return capacityAllowsProviderPausedEarlyReclaim({
        phantomActive: capacity.phantomActive,
        providerPausedCount,
        freeForGeneralSources,
        // Issue #2357: residual path keys on idle effective + multi-slot hold
        // with empty queue — same pending depth as /api/health.
        pendingQueueDepth: capacity.pendingQueueDepth,
      });
    } catch (err) {
      console.warn(
        '[provider-paused-ttl] capacity gate failed; soft early reclaim disabled:',
        err instanceof Error ? err.message : err,
      );
      return false;
    }
  };

  // Capacity gate for soft awaiting_poll FAA reclaim (issues #2355 / #2357).
  // Same ledger as /api/health so soft-TTL pressure and capacityThroughputVerdict
  // agree (including residual idle_capacity + multi-phantom).
  const getCapacityAllowsFinishedAwaitingAckEarlyReclaim = (): boolean => {
    try {
      const now = Date.now();
      const maxHoldMs = getLongRunningJobReclaimCapMs();
      const capacity = buildCapacityLedger(taskStore.viewTasks(), {
        now,
        maxActiveTasks: getMaxActiveTasks(),
        isCompletionHeld: (task) => isCompletionHoldActive(task, now, maxHoldMs),
        isHungSuspect: (task) =>
          resolveTaskAttentionSignals(task, { queue, watchdog, monitor, getLongRunningJobReclaimCapMs }, now).hungSuspect,
        isLaunching: (task) => taskStore.hasFreshActiveLaunchReservation(task.id),
        reservedActiveSlots: getReservedActiveSlots(),
        reservedSlotSources: getReservedSlotSources(),
      });
      const idleEffectiveSlots =
        capacity.freeForGeneralSources
        ?? Math.max(0, capacity.maxActiveTasks - capacity.effectiveWorking);
      return capacityAllowsFinishedAwaitingAckEarlyReclaim({
        effectiveUtilizationPct: capacity.effectiveUtilizationPct,
        phantomActive: capacity.phantomActive,
        pendingQueueDepth: capacity.pendingQueueDepth,
        // Issue #2357: residual path — util=75/phantom=3 under idle_capacity.
        idleEffectiveSlots,
      });
    } catch (err) {
      console.warn(
        '[finished-awaiting-ack-ttl] capacity gate failed; soft early reclaim disabled:',
        err instanceof Error ? err.message : err,
      );
      return false;
    }
  };

  const { scheduleStore, scheduleService, scheduleRunner, operationalAlertSink } = await createScheduleRuntime({
    kookrDir,
    taskStore,
    launchServiceDeps,
    getMaxActiveTasks,
    // issue #1987: dead-man (and other schedule operational alerts) page Discord
    // via the same operator-signal bridge as deploy-lag / prod-smoke.
    broadcastToAll: detectorBroadcast,
    isAccepting: () => drainController.isAccepting(),
    // Issue #2085: same fail-closed gate as launch-service (loadError blocks autonomous).
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    getDeadManScheduleMs,
    getStaleScheduleFloorMs,
    getProviderParkAlarmMs,
    getScheduleFailureAlertThreshold,
    getDefaultAgentType,
    // Issue #2459: leftover launch_error / overlap holds re-arm once boot
    // recovery has marked the process ready. Only holds whose last fire
    // predates readyAt are lifted, so a live #2353 streak stays paused.
    isHealthy: () => startupReadiness.getPhase() === 'ready',
    getReadyAt: () => startupReadiness.getProgress().readyAt,
    // Issue #2520: post-deploy diagnostic watermark — list consecutive_failures
    // holds older than the running build so a deployed fix's dark schedules are
    // visible. Dev builds carry an empty timestamp (skips the diagnostic).
    getBuildTimestamp: () => buildInfo.buildTimestamp || undefined,
    // issue #1995: dead-man fire also refreshes the on-disk ops-status card.
    onOperationalAlert: noteOpsStatusAlert,
    // issue #3249: self-heal escalate-with-zero-success leftover on the same card.
    onDeadManSelfHealStats: (stats) => {
      void opsStatusWriter.noteDeadManSelfHeal(stats);
    },
    // issue #1895 / #1699 WS1.3: feed schedule-level agent substitutions into
    // the WS1.5 provider-health counter.
    recordAgentSubstitution: () => providerHealthTracker.recordSubstitution(),
    // issue #1896: sweep provider-paused resumes on the runner's existing tick.
    resetScheduler: providerResetScheduler,
    // issue #1899 / #1699 WS2.1: arm always-running Ralph loops from schedules
    // that carry a loop config (gated behind the WS0.5 relaunch arbiter).
    ralphLoopService,
    cleanupFailedTask: (taskId) => cancelTask(taskId, serverLifecycleDeps),
  });
  scheduleServiceForLifecycle = scheduleService;
  realtime.setScheduleStore(scheduleStore);
  realtime.setSnapshotAchievementsReady(true);

  // Idle-slot idea refinery (issue #2144): when the harness is idle (free slots
  // + empty pending queue) and no refinery task is already in flight, spawn ONE
  // bounded umbrella-decomposition task to deepen vetted supply. Off by default
  // (settings.idleRefineryEnabled) — a new autonomous auto-spawn path. Reuses
  // the SAME watchdog-aware capacity ledger the health endpoint / 429 bodies use,
  // and the same drain + SAFE-MODE gates as the schedule runner and launch path.
  const idleRefineryRunner = new IdleRefineryRunner({
    getConfig: () => ({
      // Fail closed on a settings load error, same as the automation gate below.
      enabled: currentSettings.idleRefineryEnabled && !settingsLoadError,
      minFreeSlots: currentSettings.idleRefineryMinFreeSlots,
      cooldownMs: currentSettings.idleRefineryCooldownMinutes * 60_000,
    }),
    getCapacityLedger: () => launchServiceDeps.getCapacityLedger!(),
    countActiveRefineryTasks: () =>
      taskStore
        .viewTasks()
        .filter((task) => !isTerminalStatus(task.status) && task.metadata?.launchSource === 'idle-refinery')
        .length,
    resolveLaunch: () => resolveUmbrellaDecomposeLaunch(serverCwd),
    launcher: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    isAccepting: () => drainController.isAccepting(),
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    getAutomationProjectId: () => getProjectId(serverCwd),
  });

  // Post-recovery critical-schedule re-arm + supply-aware queue-fill kick
  // (issue #2196). Always on (gated by allowlist + once-per-UTC-day + capacity);
  // re-enables residual L3 schedules after outages and kicks one idea-scout per
  // product batch repo when free≥N and the queue is empty.
  const postRecoveryService = new PostRecoveryService({
    listSchedules: () => scheduleStore.list(),
    setEnabled: (id, enabled) => scheduleService.setEnabled(id, enabled),
    taskStore,
    getCapacityLedger: () => launchServiceDeps.getCapacityLedger!(),
    launcher: (opts, serverOpts) => launchTask(launchServiceDeps, opts, serverOpts),
    getPausedProjectIds: () => projectConfigStore.getPausedProjectIds(),
    isDispatchHealthy: () => {
      // Unhealthy only when Grok session auth is unusable AND no non-Grok agent
      // is launchable — same auth_expired posture as schedule fires (#2194).
      // Never treats API-key paths as a recovery lever.
      const grokUsable = launchServiceDeps.isGrokAuthUsable?.() ?? true;
      if (grokUsable) return true;
      const launchable = filterLaunchableAgentTypes(adapterRegistry.getTypes(), {
        grokAuthUsable: false,
      });
      return launchable.length > 0;
    },
    isAccepting: () => drainController.isAccepting(),
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    kookrDir,
    log: (line) => console.log(line),
  });

  // Post-resume refill (issue #2797): on the paused→live edge (POST
  // /api/orchestration/resume), run ONE bounded, idempotent-per-transition
  // refill pass so the fleet does not silently sit idle with free slots after a
  // pause. Consumes only existing vetted, ownerless leaves — never invents
  // backlog — and reuses the SAME capacity ledger + SAFE-MODE / drain gates as
  // the schedule runner and launch path. Actuation is on by default (issue
  // #3937); KOOKR_POST_RESUME_REFILL=0 turns it off, and with it off the pass
  // still classifies the post-resume posture (intentional_idle / refill_blocked
  // / would-refill) into the diagnostics capacity report for operator visibility.
  const postResumeRefillEnabled = readPostResumeRefillEnabledFromEnv(process.env);
  const postResumeRefillService = new PostResumeRefillService({
    getCapacityLedger: () => launchServiceDeps.getCapacityLedger!(),
    // No-invent default: absent an in-process vetted-leaf source the pass finds
    // nothing to launch and records `intentional_idle`. This injected seam is
    // where a concrete eligible-leaf enumerator wires in without touching the
    // decision logic or the safety contract.
    enumerateEligibleLeaves: () => [],
    launcher: (opts) => launchTask(launchServiceDeps, opts),
    isAccepting: () => drainController.isAccepting(),
    isAutomationEnabled: () => !currentSettings.automationKillSwitch && !settingsLoadError,
    isEnabled: () => postResumeRefillEnabled && !settingsLoadError,
    // Bounded: at most one leaf per transition by default (idle-refinery ethos).
    getSpawnBudget: () => 1,
    kookrDir,
    log: (line) => console.log(line),
  });

  // Ready queue (issue #3933): `kookr spawn --queue` stores a launch request in
  // ~/.kookr/ready-queue.json; a 30s tick starts the oldest one when a slot for
  // ordinary launches is free (reserved slots stay reserved), the overflow queue
  // is empty, host load is under KOOKR_READY_QUEUE_MAX_LOAD_PER_CPU, the server
  // is not draining and SAFE MODE is off. The launch path itself is wired by
  // task-routes (the POST /api/tasks handler), when routes are registered.
  const readyQueueMaxLoadPerCpu = readReadyQueueMaxLoadPerCpuFromEnv();
  const readyQueue = new ReadyQueueService({
    filePath: join(kookrDir, READY_QUEUE_FILE_NAME),
    getGateInputs: () => buildReadyQueueGateInputs({
      accepting: drainController.isAccepting(),
      automationKillSwitch: currentSettings.automationKillSwitch,
      settingsLoadError: Boolean(settingsLoadError),
      ledger: launchServiceDeps.getCapacityLedger!(),
      load1m: loadavg()[0],
      cpuCount: cpus().length,
      maxLoadPerCpu: readyQueueMaxLoadPerCpu,
    }),
    emitAlert: bindOperationalAlertSink(operationalAlertSink, (alert) => {
      detectorBroadcast(alert);
      noteOpsStatusAlert(alert);
    }),
  });
  await readyQueue.load();

  const persistenceHealth = new PersistenceHealthTracker();
  // Lifecycle-timer health (issue #1771): per-loop last-fired stamps for
  // GET /api/diagnostics/timer-health — optional on TimerDeps, always wired
  // in production so a wedged save/liveness loop is detectable. Persist
  // lastFiredAt to the data dir (issue #2638) so a crash does not reset
  // overdue math to "never fired."
  const timerHealth = new TimerHealthTracker(() => Date.now(), {
    persistPath: timerHealthStatePath(kookrDir),
  });
  const taskStateSaveScheduler = new TaskStateSaveScheduler({
    taskStore,
    tasksFile,
    sqliteStore: taskSqliteStore,
    queue,
    suppressionTracker,
    exportBackoffState: () => monitor.exportBackoffState(),
    persistenceHealth,
  });
  monitor.setBackoffHooks({
    onMultiplierChange: (agentId, multiplier) => watchdog.setStaleBackoffMultiplier(agentId, multiplier),
    onStateChange: () => taskStateSaveScheduler.requestSave('flush'),
  });
  // Wire the shared crash-safety barrier for dependency admission and the
  // existing issue-claim durability paths (holder declared above).
  flushTasksForLaunch = () => taskStateSaveScheduler.flush('flush', { force: true });

  // --- Self-diagnostic runner ---
  const serverStartMs = Date.now();
  const diagnosticRunner = new DiagnosticRunner({
    getDetectionStats,
    // Non-cloning view: a count must not pay for a full-store deep clone
    // (issue #1749; same incident class as the #1553 /api/health OOM hotfix).
    getAgentCount: () => taskStore.viewTasks().length,
    getUptimeMs: () => Date.now() - serverStartMs,
    getWsBroadcastCount: () => realtime.getWsBroadcastCount(),
    getEventCounts: () => monitor.getEventCounts(),
    measureSnapshotSizeBytes: () => {
      const msg = createSnapshotMessage({
        monitor,
        serverCwd,
        activityMetaProvider: hookIngestion,
        coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
        relationTaskStore: taskStore,
        terminalInputSnapshots: terminalInputCoordinator,
        userInputDeliveryProvider: userInputDeliveries,
      });
      return JSON.stringify(msg).length;
    },
    getPersistenceHealthSnapshot: () => persistenceHealth.snapshot(),
  });
  // Diagnostics are on-demand by default; /api/diagnostic/run triggers runNow().

  remoteRelayRuntime = await createRemoteRelayRuntime({
    kookrDir,
    serverCwd,
    serverStartedAt,
    buildInfo,
    terminalBackend,
    terminalInputWriter: terminalInputCoordinator,
    taskStore,
    queue,
    monitor,
    adapter,
    watchdog,
    interactionLog,
    abortPendingSuggestion,
    bypassAllPermissions: config.bypassAllPermissions,
    remoteLaunchBroker,
    markDone: async (taskId) => {
      // A remote operator marked it done: no provider-transient auto-retry.
      await completeTaskWithoutAutoRetry(taskId);
    },
  });
  await remoteRelayRuntime.startConfigured();

  const findingEvidenceReviewEnabled = process.env.KOOKR_FINDING_REVIEW_ENABLED === 'true';
  const findingEvidenceReviewHmacKey = findingEvidenceReviewEnabled
    ? getOrCreateFindingEvidenceReviewHmacKey(kookrDir)
    : Buffer.alloc(32, 0);
  const findingEvidenceReviewLogStore = ReviewLogStore.forKookrDir(kookrDir);
  const supervisorFeedbackCaseStore = SupervisorFeedbackCaseStore.forKookrDir(kookrDir);
  const auditLogPath = join(kookrDir, 'audit.jsonl');
  completionHoldService = new CompletionHoldService({
    taskStore,
    monitor,
    attentionQueue: queue,
    getLongRunningJobReclaimCapMs,
    faaAckReapWarningCoordinator,
    hungSuspectTtlReapWarningCoordinator,
    reapWarningCoordinator,
    auditLogPath,
    onFaaReapWarningCleared: (taskId, reason) =>
      appendAuditRow(auditLogPath, {
        type: 'task.finishedAwaitingAckReapWarningCleared',
        timestamp: new Date().toISOString(),
        actor: 'system:finished-awaiting-ack-ack-reaper',
        taskId,
        reason,
      }),
    onReapWarningCleared: (taskId, reason) =>
      appendAuditRow(auditLogPath, {
        type: 'task.hungTaskReapWarningCleared',
        timestamp: new Date().toISOString(),
        actor: 'system:hung-task-reaper',
        taskId,
        reason,
      }),
    supervisorFeedbackCaseStore,
    githubStateStore,
    broadcastTaskUpdate: (taskId) => {
      const states = getSnapshotAgentsForClient({
        monitor,
        activityMetaProvider: hookIngestion,
        pendingSignalProvider: taskStore,
        userInputDeliveryProvider: userInputDeliveries,
        getLongRunningJobReclaimCapMs,
      }).filter((agent) => agent.taskId === taskId);
      for (const state of states) {
        broadcastToAll({ type: 'update', agentId: state.agentId, state });
      }
    },
  });
  const detectionStatsStore = DetectionStatsStore.forKookrDir(kookrDir);
  // Restore cumulative detector telemetry so FP/FN/suppression rates survive
  // the daily restarts; a missing/corrupt file just leaves counters at zero.
  const persistedDetectionStats = await detectionStatsStore.load();
  if (persistedDetectionStats) hydrateDetectionStats(persistedDetectionStats);
  const findingEvidenceReviewConfig = readFindingEvidenceReviewConfigFromEnv(process.env, findingEvidenceReviewHmacKey, buildInfo.commitHash);
  const findingEvidenceReviewSamplerConfig = readFindingEvidenceReviewSamplerConfigFromEnv(process.env);
  const contactShare = new ContactShareReadModel();
  // `privateNetworkNodeId` + `privateNetworkAuditLog` are constructed earlier
  // (alongside the viewer-grant store) so the sweep audit hook is wired before
  // the sweep timer starts; see that block above.
  // Share one ContactIdentityStore across the dashboard pairing-verify route,
  // diagnostics, and the private-network collaboration listener so a pairing
  // verified over HTTP is visible immediately and later listener mutations do
  // not overwrite it with a stale snapshot (issue #4519).
  const privateNetworkIdentityStore = new ContactIdentityStore({
    kookrDir,
    auditLog: privateNetworkAuditLog,
  });
  let collaborationListenerForDiagnostics: CollaborationListenerHandle | null = null;
  let privateNetworkLastAuthFailure: CollaborationAuthFailureDiagnostic | undefined;
  const findingEvidenceReviewSampler = new FindingEvidenceReviewSampler({
    candidateReader: {
      listReviewCandidates: (limit) => monitor.getFindingEvidenceReviewCandidates(limit),
    },
    llmClient: llmClient ?? null,
    serviceConfig: findingEvidenceReviewConfig,
    samplerConfig: findingEvidenceReviewSamplerConfig,
    reviewLogStore: findingEvidenceReviewLogStore,
    queueStore: FindingEvidenceReviewQueueStore.forKookrDir(kookrDir),
    attentionMissSampler: new RuntimeAttentionMissSampler({
      listTasks: () => taskStore.getAllTasks(),
      hasActiveFinding: (agentId) => queue.getActiveAnomaly(agentId) !== null,
      recentFindingStateFor: (agentId) => queue.getSnoozedUntil(agentId) === null ? 'none' : 'recent_snoozed',
    }, {
      maxSamples: findingEvidenceReviewSamplerConfig.candidateReadLimit,
      maxPerStratum: Math.max(1, Math.min(3, findingEvidenceReviewSamplerConfig.maxCandidatesPerInterval)),
    }),
  });

  const upstreamOf = createUpstreamOfResolver();
  // Single #1715 service instance shared by HTTP handle + terminal reconcile (PR2).
  const pipelineStarvation = new PipelineStarvationService({
    taskStore,
    launcher: (opts) => launchTask(launchServiceDeps, opts),
    // issue #1986: starvation fire/recover also spool operator signals (Discord)
    // when a delivery channel is configured; #1995 still refreshes ops-status.
    broadcast: (msg) => {
      detectorBroadcast(msg);
      if (msg.type === 'alert') noteOpsStatusAlert(msg);
    },
    kookrDir,
    // Issue #2043: empty-queue ideation override needs live free + pending depth.
    getCapacitySnapshot: () => {
      const ledger = launchServiceDeps.getCapacityLedger?.();
      if (!ledger) return null;
      return { free: ledger.free, pendingQueueDepth: ledger.pendingQueueDepth };
    },
    log: (line) => console.log(line),
  });
  // Issue #2912: scan the growing queue-feeder ledger on a process-owned
  // cadence. Diagnostics receives only the in-memory snapshot, so cold health
  // assembly can never wait on or trigger the full-file rollup.
  const inventPriorityHealth = new InventPriorityHealthRefresher({ kookrDir });
  inventPriorityHealth.start();
  // Integration train liveness monitor (issue #3796). Created before
  // createRoutes so GET /api/health can project the train's state. Enabled by
  // default only on the canonical prod port (4800); undefined ⇒ no timer and no
  // health block.
  const integrationTrainMonitor = createIntegrationTrainMonitorFromEnv({
    env: process.env,
    port,
    kookrDir,
    repoPath: serverCwd,
  });
  // Hourly prod smoke tick (issue #1593 / #2031). Created before createRoutes so
  // GET /api/health can project consecutiveFailures + failingChecks from the
  // alert artifact without re-running checks. Enabled by default only on the
  // canonical prod port (4800); undefined ⇒ no health block and no timer.
  const prodSmokeTick = createProdSmokeTickFromEnv({
    env: process.env,
    port,
    kookrDir,
    broadcast: detectorBroadcast,
    // issue #2032: smoke fire/clear also refresh the durable ops-status card
    // so multi-day smoke episodes are visible offline when Discord is down.
    noteOpsEdge: (kind, detail) => {
      void opsStatusWriter.noteEdge(kind, detail);
    },
  });

  // Disk-critical launch admission (issue #1992). Constructed before createRoutes
  // so the route deps can hold the live tracker instance; the resource-status
  // service (created later) feeds it on every sample tick.
  const diskAdmissionConfig = readDiskAdmissionConfigFromEnv();
  const diskAdmissionTracker = new DataDirectoryDiskAdmissionTracker();
  const umbrellaChainAdvancerMode = umbrellaChainAdvancerModeFromEnv();
  let umbrellaChainAdvancer: UmbrellaChainAdvancer | undefined;
  // Route construction precedes async project-identity resolution. Keep a
  // stable read-only health adapter so the diagnostics route sees the live
  // service once bootstrap has finished wiring it below.
  const umbrellaChainHealth = {
    getHealthSnapshot: () => umbrellaChainAdvancer?.getHealthSnapshot() ?? {
      schemaVersion: 'umbrella-chain-advancer.v1' as const,
      mode: umbrellaChainAdvancerMode,
      running: false,
      lastTickAt: null,
      lastTickError: null,
      tickCount: 0,
      staleThresholdMs: UMBRELLA_CHAIN_ADVANCER_STALE_MS,
      unstickProcedure: 'Inspect the umbrella ledger and claim file, terminate the stale owner, then rerun the advancer; malformed ledgers require a manual body repair.',
      chains: [],
    },
  };
  // Emergency + schedule maintenance prune health (issues #2344 / #2345):
  // holders filled after takePredelete is defined; /api/health reads via the
  // getter so createRoutes can close over the live instances without delaying
  // route construction. Schedule tracker is always constructed (even when
  // intervalHours=0) so health can report enabled=false.
  let emergencyMaintenancePrune: EmergencyMaintenancePruneController | undefined;
  let maintenancePruneHealth: MaintenancePruneHealth | undefined;
  const emergencyPruneThrottleMsResolved = resolveEmergencyPruneThrottleMs(process.env);
  // Server-log rotation health (issue #3113): shared between the rotation timer
  // (which records each tick's result) and createRoutes (which projects it onto
  // /api/health). Constructed here so both close over the same live instance.
  const serverLogRotationHealth = new ServerLogRotationHealth();
  // Delivery-bridge health (issue #3046): the SignalDeliveryService is
  // constructed after createRoutes, so /api/health reads its status() through a
  // holder the getter closes over. Absent (unconfigured) ⇒ health omits the block.
  let signalDeliveryServiceHolder: SignalDeliveryService | undefined;
  // Hermes observed-activity bridge (jeanibarz/hermes-fleet#15, slice 1). The
  // store is built only when opted in; it loads its durable last-state file
  // (eager fire-and-forget; reads also lazy-load) so the observed lane survives
  // a restart without blanking. It never touches the activity ledger or a Task.
  const hermesFleetOptIn = readHermesFleetOptInFromEnv();
  const observedActivityStore = hermesFleetOptIn ? new ObservedActivityStore(kookrDir) : undefined;
  let observedActivityBroadcastTimer: ReturnType<typeof setInterval> | undefined;
  if (observedActivityStore) {
    void observedActivityStore.load();
  }
  // The broadcast is armed only when the routes are also registered (flag AND
  // token): flag-on with no token fails closed, so the lane must not render an
  // eternal "awaiting first pulse" for a bridge that can never receive one.
  if (observedActivityStore && readHermesObserverTokenFromEnv()) {
    // slice 2 (hermes-fleet#15): push the observed lane on a short cadence so a
    // `working`→`stale` decay transition and fresh pulses surface within
    // seconds, and a just-connected owner sees the lane without waiting on a
    // task-snapshot flush. Flag-gated: the timer is armed only when the store
    // exists. `broadcastObservedActivity` is itself a no-op when the snapshot
    // source yields nothing. `unref()` so it never keeps the process alive.
    const tickObservedBroadcast = () => {
      broadcastObservedActivity().catch((err) => {
        console.warn('[hermes-fleet] observed-activity broadcast failed', err);
      });
    };
    tickObservedBroadcast();
    observedActivityBroadcastTimer = setInterval(tickObservedBroadcast, DEFAULT_OBSERVED_BROADCAST_INTERVAL_MS);
    observedActivityBroadcastTimer.unref?.();
  }

  // Kookr->Hermes delegation (RFC rfc-kookr-hermes-delegation, slice 1a). Ships dark:
  // a service exists only when KOOKR_HERMES_DELEGATION is on AND a valid worker config
  // loads; otherwise the routes answer 503 delegation_disabled and the decision is logged.
  const delegationRuntime = await createDelegationRuntime({ kookrDir });

  // Local record of Lucy's clips and the operator's reactions (issue #3605).
  // Shared by the speak routes (what she said) and the websocket handler (how
  // the operator reacted); the `lucyInteractionLog` setting is read live.
  const lucyInteractionLogPath = defaultLucyInteractionLogPath(kookrDir);
  // Her remembered conversation and the maps that tie a launched task to who asked: kept across a restart (issue #4394).
  // What the operator told her to always do (issue #4394): read into her instructions each turn.
  const lucyStandingOrders = createStandingOrdersStore({ filePath: defaultStandingOrdersPath(kookrDir) });
  const guardedEventsStore = createGuardedEventsStore({ filePath: defaultGuardedEventsPath(kookrDir) });
  const detectorQuarantineStore = createDetectorQuarantineStore({
    filePath: defaultDetectorQuarantinePath(kookrDir),
    guardedEvents: guardedEventsStore,
  });
  const runtimeBreakersStore = createRuntimeBreakersStore({
    filePath: defaultRuntimeBreakersPath(kookrDir),
    guardedEvents: guardedEventsStore,
  });
  const lucyStateStore = createLucyStateStore({ filePath: defaultLucyStatePath(kookrDir), retentionMs: CONVERSATION_TTL_MS });
  // Durable 30-day DeepSeek Flash spend ledger (issue #4390). Independent of `lucyInteractionLog`;
  // stays in memory under Vitest so tests never leave files behind.
  const lucySpendLedger = createLucySpendLedger({
    ...(process.env.VITEST ? {} : { filePath: defaultLucySpendLedgerPath(kookrDir) }),
    getBudget: () => resolveLucyBudgetConfig(process.env, currentSettings),
  });
  attachLucySpendLedger(lucySpendLedger);
  const lucyInteractionLog = createLucyInteractionLog({
    filePath: lucyInteractionLogPath,
    isEnabled: () => currentSettings.lucyInteractionLog,
  });

  // Lucy live (issue #3659): a spoken conversation. Needs the speech recogniser, a
  // helper-model key and the speech service; otherwise the status route says which is missing.
  // With KOOKR_LUCY_EARS=true Kookr brings the recogniser up in the background, so the
  // runtime re-evaluates as it goes from starting to ready (no restart needed).
  const lucyLiveRuntime = createLucyLiveRuntime({
    env: process.env,
    ttsUrl,
    ears: config.lucyEars,
    build: async (liveConfig) => {
      // Silero confirms interruptions; without it Lucy live works as before (one warning is logged).
      const vad = await loadSileroVad();
      return {
        bargeIn: vad ? 'silero' : 'off',
        service: createLucyLive({
          config: liveConfig,
          vad,
          getTasks: () => taskStore.viewTasks(),
          // So she knows which questions are waiting and which were answered, and where.
          getAsks: () => (askService
            ? listOperatorAsks(askService.all(), Date.now(), (taskId) => taskStore.getTask(taskId)?.name, (taskId) => taskStore.getTask(taskId)?.status)
            : []),
          // What waits on the operator and why, from the same findings as the operator conversation's board (issue #3927).
          getNeedsOperator: () => operatorNeeds(taskStore.viewTasks(), queue.inspectActive()),
          getTrainHealth: () => integrationTrainMonitor?.getHealthSnapshot() ?? null,
          // A spoken answer goes through the same audited entry point as the panel's buttons.
          answerAsk: (input) => (operatorAsksPort
            ? operatorAsksPort.answer(input)
            : Promise.resolve({ ok: false, reason: 'not_found' } as const)),
          getVoice: () => currentSettings.speakVoice ?? config.ttsVoice ?? DEFAULT_TTS_VOICE,
          log: lucyInteractionLog,
          unprompted: lucyUnprompted,
          // Talk turns go to the operator conversation only when launching is switched on.
          getOperator: () => lucyOperatorHolder.get(),
        }),
      };
    },
  });
  await lucyLiveRuntime.ready;
  const lucyLive = lucyLiveRuntime.service;
  const initialLucyLiveStatus = lucyLiveRuntime.status();
  if (!initialLucyLiveStatus.available) console.log(`[lucy-live] ${initialLucyLiveStatus.starting ? 'waiting for the speech recogniser' : 'disabled'}: ${initialLucyLiveStatus.reason}`);

  // Lucy's operator conversation (issue #3660): on by default where a Baseten or OpenRouter key is present (issue #3937).
  const lucyOperatorConfig = config.lucyOperatorConfig ?? resolveLucyOperatorConfig(process.env);
  if (lucyOperatorConfig.enabled) {
    for (const warning of lucyOperatorConfig.warnings) console.warn(`[lucy-operator] ${warning}`);
    if (!lucyOperatorConfig.ok) console.log(`[lucy-operator] switched on but unavailable: ${lucyOperatorConfig.reason}`);
    else if (lucyOperatorConfig.provider === 'baseten') console.log(`[lucy-operator] enabled: ${lucyOperatorConfig.model.model} on Baseten, reasoning ${lucyOperatorConfig.model.reasoningEffort ?? 'default'}`);
    else console.log(`[lucy-operator] enabled: ${lucyOperatorConfig.model.model} on OpenRouter, providers ${lucyOperatorConfig.model.providers.join(' then ') || 'any'}, reasoning ${lucyOperatorConfig.model.reasoning}`);
  }

  // Per-account out-of-quota state for automatic Claude account failover
  // (issue #4240). Under Vitest it stays in memory so no test writes a file.
  const claudeAccountQuota = new ClaudeAccountQuotaStore(
    process.env.VITEST ? undefined : join(kookrDir, 'claude-account-quota.json'),
  );

  const app = createRoutes({
    agentAvailability,
    lifecycleDeps: serverLifecycleDeps,
    claudeAccountQuota,
    ...(wisdomReview ? { wisdomReview } : {}),
    interruptedTasks: {
      service: interruptedTasks,
      bindReopen: (reopen) => { reopenForInterruptedTasks = reopen; },
    },
    lucyInteractionLog,
    lucyInteractionLogPath,
    lucyStateStore,
    lucyStandingOrders,
    guardedEventsStore,
    detectorQuarantineStore,
    runtimeBreakersStore,
    lucyOperatorConfig,
    lucyOperatorHolder,
    // Her launch cards carry the operator's words and the whole task description: owner connections only, like `kookr ask` questions.
    emitToOwners: (msg) => {
      for (const { ws, actor } of connectionRegistry.snapshotDashboardConnections()) {
        if (actor.kind !== 'owner' || ws.readyState !== 1) continue;
        try {
          ws.send(JSON.stringify(msg));
        } catch (err) {
          console.warn('[lucy-launch] could not push to a dashboard connection:', err);
        }
      }
    },
    // What her confirmed actions call: the audited answer entry point the panel's buttons use, and the
    // tracked reply delivery the reply box uses, under her own source so the dashboard shows who typed it.
    lucyActionPorts: {
      ...(askService
        ? {
            answerAsk: (input, opts) => (operatorAsksPort
              ? operatorAsksPort.answer(input, opts)
              : Promise.resolve({ ok: false, reason: 'not_found' } as const)),
          }
        : {}),
      submitReply: (sessionId, text) => userInputDeliveries.submitMessage(sessionId, text, 'lucy_operator'),
    },
    getLucyLiveStatus: () => lucyLiveRuntime.status(),
    supervisionService,
    sentinelService,
    delegationService: delegationRuntime.service,
    ...(delegationRuntime.disabled ? { delegationDisabled: delegationRuntime.disabled } : {}),
    hermesFleetOptIn,
    hermesObserverToken: readHermesObserverTokenFromEnv(),
    observedActivityStore,
    costComparisonScanner: config.costComparisonScanner,
    environmentBlockerRegistry,
    pipelineStarvation,
    inventPriorityHealth,
    opsStatusWriter,
    reapWarningCoordinator,
    faaAckReapWarningCoordinator,
    hungSuspectTtlReapWarningCoordinator,
    getLongRunningJobReclaimCapMs,
    completionHoldService,
    faaAckReaperMetrics,
    hungTaskReaperMetrics,
    lucyPermissionNotices: lucyPermissionNotifier,
    lucyUnprompted,
    asks: {
      service: askService,
      // Lucy reads a pending question aloud in the avatar panel (POST /api/asks/:id/speak).
      speech: {
        ttsUrl,
        getVoice: () => currentSettings.speakVoice ?? config.ttsVoice ?? DEFAULT_TTS_VOICE,
        taskName: (taskId) => taskStore.getTask(taskId)?.name,
        lucyLog: lucyInteractionLog,
        unprompted: lucyUnprompted,
      },
      taskName: (taskId) => taskStore.getTask(taskId)?.name,
      taskStatus: (taskId) => taskStore.getTask(taskId)?.status,
      taskChainId: (taskId) => taskStore.getTask(taskId)?.chain?.chainId,
    },
    ...(issueClaimServices ? {
      issueClaims: {
        enabled: true,
        registry: issueClaimServices.registry,
        decorate: (record) => decorateClaim(record, {
          getAgentEvents: (sessionId) => monitor.getAgentEvents(sessionId),
        }),
        resolveRepo: (input) => resolveClaimRepo(
          {
            cwd: input.cwd ?? serverCwd,
            ...(input.repoFlag !== undefined ? { repoFlag: input.repoFlag } : {}),
          },
          { getProjectId, activeProjectIds: () => taskStore.getProjectIds(), upstreamOf },
        ),
        // R5: force — the claim setters don't mark the scheduler dirty, and a
        // non-forced flush() early-returns when clean, silently voiding the
        // crash-durability guarantee the RFC requires on grant/release.
        flushTasks: () => taskStateSaveScheduler.flush('flush', { force: true }),
        getTaskStatus: (taskId) => taskStore.getTask(taskId)?.status,
        // #1351: default claim-repo resolution to the CLAIMANT TASK's
        // configured checkout (not serverCwd) when the caller omits an
        // explicit cwd, so a task configured for repo A can claim A even when
        // this server process was bootstrapped from repo B.
        getTaskCwd: (taskId) => taskStore.getTask(taskId)?.cwd,
      },
    } : {}),
    taskStore, monitor, queue, adapter, hookWatcher, watchdog,
    interactionLog,
    launchOutcomeMetrics,
    agentBootLatency,
    taskTailStore,
    githubScanner, githubStateStore, buildInfo, serverStartedAt,
    serverCwd, serverPort: port, pluginUpdateBin: agentBin, kookrDir, frontendDir, broadcastToAll,
    pluginMutationService,
    pluginFleet,
    // #2096: Ralph HTTP mutates share the event-pipeline coalesce/shed path
    // instead of rebuilding full snapshots synchronously on every success.
    requestSnapshotBroadcast,
    getOperationalAlertHistory: () => resourceStatusService.getOperationalAlertHistory(),
    // Agent self-reports (#2977) ride the same operational-alert channel as
    // every detector: the durable JSONL sink the schedule runtime already owns
    // (one instance per file, so status()/lastFailure stay unified), plus the
    // dashboard broadcast, the operator-signal outbox, and the ops-status card.
    emitOperationalAlert: bindOperationalAlertSink(operationalAlertSink, (alert) => {
      detectorBroadcast(alert);
      noteOpsStatusAlert(alert);
    }),
    // Issue #3315: the same sink instance the schedule runtime owns, so
    // status()/lastFailure on /api/health stay unified with the writer.
    operationalAlertSink,
    // issues #1590/#1992/#2926: feed the load-based POST /api/tasks admission
    // gates the same already-sampled resource snapshot (event-loop p95 plus
    // data-dir byte/inode capacity) and the sustain tracker on every tick.
    getLatestResourceStatus: () => resourceStatusService.getLatest(),
    diskAdmissionConfig,
    diskAdmissionTracker,
    llmClient,
    sessionHealthService,
    timerHealth,
    ...(findingEvidenceReviewEnabled ? { findingEvidenceReviewHmacKey } : {}),
    findingEvidenceReviewSampler,
    umbrellaChainAdvancer: umbrellaChainHealth,
    postRecoveryService,
    postResumeRefillService,
    readyQueue,
    remoteShare: remoteRelayRuntime.remoteShare,
    getCleanupWorktreeOnComplete,
    relayConnection: remoteRelayRuntime.relayConnection,
    contactShare,
    collaborationIdentityStore: privateNetworkIdentityStore,
    collaborationDiagnostics: {
      get: async () => {
        const config = collaborationListenerForDiagnostics?.config ?? readPrivateNetworkCollaborationConfig({
          env: process.env,
          dashboardHost: host,
          dashboardPort: port,
        });
        const shareStore = new CollaborationShareStore({
          kookrDir,
          auditLog: privateNetworkAuditLog,
          taskExists: (taskId) => Boolean(taskStore.getTask(taskId)),
        });
        await privateNetworkIdentityStore.ensureLoaded();
        await shareStore.load();
        return buildCollaborationDiagnostics({
          config,
          listenerStatus: collaborationListenerForDiagnostics?.status ?? 'disabled',
          trust: privateNetworkIdentityStore.diagnostics(),
          shares: shareStore.diagnostics(),
          audit: privateNetworkAuditLog.status(),
          ...(privateNetworkLastAuthFailure ? { lastAuthFailure: privateNetworkLastAuthFailure } : {}),
          now: () => new Date(),
        });
      },
    },
    auditSinks: {
      getAllSnapshots: () => {
        const status = privateNetworkAuditLog.status();
        return [{
          sink: 'private_network_collaboration',
          writable: status.writable,
          appendFailureCount: status.appendFailureCount,
        }, {
          sink: 'resource_watchdog',
          ...resourceWatchdogAuditSink.status(),
        }];
      },
    },
    ...(webhookNotifier ? {
      webhookNotifier: {
        getDeliveryCounts: () => webhookNotifier.getDeliveryCounts(),
      },
    } : {}),
    // #2537: share the launch-time Grok-auth verdict source with the preflight
    // endpoint so GET /api/grok-auth-status can never disagree with a concurrent
    // launch within the cache TTL.
    grokAuthAvailability,
    shadowRegistry, httpPushTracker, hookIngestion, activityLedger, launchServiceDeps, idempotencyLedger, sttUrl,
    ttsUrl, ttsVoice: config.ttsVoice, speakFindingEnabled: config.speakFindingEnabled,
    projectConfigStore, projectSidebarStore, circuitBreakerRegistry,
    ossAttemptStore, ledgerAnalytics, ossRefresher, broadcastOssAttempts, getRegistryActiveRepos,
    skillDiscoveryState, prLessonsState, getRegistryActiveProjects, broadcastProjectSummaries,
    suppressionTracker, scheduleService, scheduleRunner,
    taskStateSaveScheduler,
    onTaskOutcome: (taskId, outcome) => {
      onTaskOutcomeHolder?.(taskId, outcome);
    },
    diagnosticRunner,
    terminalBackend,
    terminalInputRttMetrics: config.terminalHost
      ? { snapshot: () => config.terminalHost!.getInputRttSnapshot() } : terminalInputRttMetrics,
    sessionReaper,
    hostStaleDtachReaper,
    getPayloadDietStats,
    // Delivery-bridge health (issue #3046). Undefined until the service is
    // constructed and never wired when the bridge is unconfigured.
    getSignalDeliveryStatus: () => signalDeliveryServiceHolder?.status(),
    // Where alerts leave the machine (issue #3924); always present, including "nowhere".
    getAlertDestination: () => signalDelivery.destination,
    // Server-log rotation health (issue #3113): last tick timestamp, error
    // message, and skip reason from the size-cap rotation timer. Cheap in-memory
    // read — surfaces a persistently failing rotation (ENOSPC / EACCES /
    // read-only FS) that would otherwise only console.error into the failing log.
    getServerLogRotationHealth: () => serverLogRotationHealth.getHealthSnapshot(),
    getMaintenancePruneHealth: () => {
      // Combined schedule (#2345) + emergency (#2344) block. Schedule tracker is
      // always present; emergency may lag until post-takePredelete wiring fills in.
      if (!maintenancePruneHealth) return undefined;
      const emergency = emergencyMaintenancePrune?.getHealthSnapshot() ?? {
        emergencyPruneTriggeredTotal: 0,
        lastEmergencyPruneAt: null,
        lastEmergencyReclaimedBytes: null,
        lastEmergencyPruneError: null,
        consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 0,
        emergencyPruneReclaimedZeroWhileCritical: false,
        throttleMs: emergencyPruneThrottleMsResolved,
      };
      return composeMaintenancePruneHealth(maintenancePruneHealth.getSnapshot(), emergency);
    },
    getTaskStoreStorageStats: () => taskSqliteStore?.getStorageStats() ?? null,
    vacuumTaskStoreIfBloated: () => taskSqliteStore?.vacuumIfBloated() ?? null,
    getHookReplayCheckpointStats: () => hookWatcher.getReplayCheckpointStats(),
    // Process-fatal counters (issue #3112): since-boot unhandledRejection /
    // uncaughtException totals + last message/timestamp, stamped by the fatal
    // handlers in start.ts. Cheap in-memory read; makes a daemon silently
    // absorbing fatal rejections visible on /api/health.
    getProcessFatalHealth: () => getFatalErrorHealth(),
    nonCriticalTimerPause: nonCriticalTimerPauseGate,
    snapshotShed: { getSnapshotShedMetrics },
    finishedAwaitingAckTtlReclaimMetrics,
    hungSuspectTtlReclaimMetrics,
    openPrFailsafeReasonMetrics,
    firstHookMissMetrics,
    watchdogSweepMetrics,
    taskNamerHealth,
    providerPausedOccupancyMetrics,
    resourceWatchdog: resourceWatchdogService,
    staleProcessSummaryCache,
    ...(prodSmokeTick ? { prodSmokeTick } : {}),
    ...(integrationTrainMonitor ? { integrationTrainMonitor } : {}),
    // systemd notifier arming projection (issue #2853). Same notifier instance
    // the liveness tick pings; /api/health reads only its in-memory arming state.
    ...(systemdNotifier ? { systemdNotifier } : {}),
    deliveryTrace,
    coordinatorSuppressions,
    drainController,
    apiAuth,
    sessionAuth: config.sessionAuth,
    // #808: owner share control surface + health block. The viewer feature is a
    // non-loopback concern (a viewer must reach the host over the network), so it
    // is exposed only when the API-token gate is active; on a loopback bind the
    // share routes report `share-feature-disabled` and `/api/health` omits the
    // `viewerBroadcaster` block, keeping the default localhost flow untouched (R9).
    ...(apiAuth.required
      ? {
          viewerShare: {
            grantStore: viewerGrantStore,
            registry: connectionRegistry,
            auditLog: privateNetworkAuditLog,
          },
        }
      : {}),
    startupRecoverySummary: null,
    getStartupRecoverySummary: () => startupRecoverySummary,
    startupReadiness,
    // Issue #2790: previous-process exit classification, projected on /api/health.
    bootStatus: bootClassification,
    ralphCycler,
    tokenTracker,
    tasksFile,
    ralphLoopService,
    playbookChainService,
    worktreeRegistry,
    getMaxActiveTasks,
    getAutoCloseCompletionReadyDelayMs,
    getCompletionReadyTtlMs,
    // Issue #2672 Phase B: project the default agent's quota utilization onto
    // `/api/health` and the orchestration status surface.
    getQuotaStatus: () => quotaAdapter.getLatest(),
    // Issue #3312: poller state / lastError / backoff, next to the quota sample
    // so a frozen snapshot is not mistaken for a healthy poller.
    getQuotaPollerHealth: () => quotaAdapter.getHealthSnapshot(),
    getDefaultAgentType,
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    settings: {
      get: () => currentSettings,
      getLoadedFromDefaults: () => settingsLoadedFromDefaults,
      getLoadWarnings: () => settingsLoadWarnings,
      getLoadError: () => settingsLoadError,
      update: async (newSettings: KookrSettings) => {
        const prev = currentSettings;
        // `roundRobinIndex` is server-managed — advanced per launch by the
        // round-robin cursor, never edited by an operator. A settings PUT
        // carries whatever cursor the client last read, which may be stale;
        // force the live value so a save never rolls the rotation back.
        // Kill-switch since bookkeeping (issue #1710): engage sets
        // `safeModeSince`; disengage clears it; unrelated saves preserve it.
        const withKillSwitch = applyKillSwitchTransition(
          prev,
          {
            ...newSettings,
            roundRobinIndex: currentSettings.roundRobinIndex,
          },
          new Date().toISOString(),
        );
        const merged: KookrSettings = withKillSwitch;
        // Persist to disk FIRST. If saveSettings (inside applySettingsSideEffects)
        // throws, the in-memory `currentSettings` must not advance — otherwise
        // getMaxActiveTasks and other live getters would diverge from what's
        // on disk and the next snapshot would lie until the next restart.
        const warnings = await applySettingsSideEffects({
          prevSettings: prev,
          newSettings: merged,
          settingsFile,
          githubScanner,
          watchdog,
          monitor,
          kookrDir,
        });
        currentSettings = merged;
        // Only reconfigure (and re-run compaction) when a retention bound
        // actually changed — an unrelated settings save must not re-sort the
        // finalized ledger or trigger a disk rewrite. Mirrors the change-gated
        // reconfigure of the other live-tunable side effects.
        if (
          merged.idempotencyLedgerTtlMinutes !== prev.idempotencyLedgerTtlMinutes ||
          merged.idempotencyLedgerMaxEntries !== prev.idempotencyLedgerMaxEntries
        ) {
          await idempotencyLedger.configure({
            ttlMs: merged.idempotencyLedgerTtlMinutes * 60_000,
            maxEntries: merged.idempotencyLedgerMaxEntries,
          });
        }
        settingsLoadedFromDefaults = false;
        settingsLoadWarnings = [];
        // Successful write recovers fail-closed loadError (issue #2085).
        if (settingsLoadError) {
          console.log(
            `[settings] SAFE MODE loadError cleared after successful write (was: ${settingsLoadError})`,
          );
          settingsLoadError = undefined;
        }
        // Issue #1995: SAFE MODE engage edge writes the durable ops-status card
        // so a kill-switch flip is visible on disk when Discord is down.
        void opsStatusWriter.noteSafeModeEngaged(
          merged.automationKillSwitch,
          merged.safeModeSince ? `since ${merged.safeModeSince}` : undefined,
        );
        // applySettingsSideEffects wrote `merged` to disk, but a launch may
        // have advanced the cursor during the await above — that snapshot's
        // `roundRobinIndex` is then stale. Re-persist the live settings
        // through the serialized writer so the on-disk cursor converges on
        // the freshest value.
        await persistSettings();
        if (prev.autoWatchOssSources !== newSettings.autoWatchOssSources) {
          if (newSettings.autoWatchOssSources) {
            ossRegistryWatcher.start();
            reconReportWatcher.start();
          } else {
            ossRegistryWatcher.close();
            reconReportWatcher.close();
          }
        }
        // The settings PUT route broadcasts a fresh snapshot after this
        // resolves (see settings-routes.ts) and threads `getMaxActiveTasks`
        // via RouteDeps, so the cap indicator updates live — no need to
        // duplicate the broadcast here.
        return warnings;
      },
    },
  });

  // Layer-4 auto-update background sweep (RFC Layer 4). Only runs when the
  // default-off apply gate (KOOKR_PLUGIN_AUTO_UPDATE) is enabled, so the fleet
  // view's `notify` and the UI cost nothing by default. Each tick evaluates
  // `apply-when-idle` plugins (idle-gated, under the shared lock), detects
  // external version changes, and prunes expired rollback snapshots.
  let autoUpdateSweepTimer: ReturnType<typeof setInterval> | undefined;
  if (autoUpdateApplyEnabled()) {
    const autoUpdateSweepMs = autoUpdateSweepIntervalMs();
    const runAutoUpdateSweep = async (): Promise<void> => {
      try {
        const { service } = await buildAutoUpdateService({
          serverCwd,
          serverPort: port,
          kookrDir,
          pluginUpdateBin: agentBin,
          pluginMutationService,
          pluginFleet,
          worktreeRegistry,
          taskStore,
        });
        const { decisions, externalChanges } = await service.runSweep();
        const applied = decisions.filter((d) => d.state === 'applied').length;
        if (applied > 0 || externalChanges > 0) {
          console.log(
            `[auto-update] sweep: ${applied} applied, ${decisions.length} evaluated, ${externalChanges} external change(s)`,
          );
        }
      } catch (err) {
        console.warn(`[auto-update] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    autoUpdateSweepTimer = setInterval(() => void runAutoUpdateSweep(), autoUpdateSweepMs);
    autoUpdateSweepTimer.unref?.();
    console.log(`[auto-update] apply-when-idle sweep enabled (every ${Math.round(autoUpdateSweepMs / 60000)}m)`);
  }

  // Observe half of the sweep (RFC "Plugins for the Kookr fleet", R10): detect
  // plugin versions changed outside Kookr whenever a first spawn would resolve
  // a loadout, without needing KOOKR_PLUGIN_AUTO_UPDATE. When the apply sweep
  // runs it already observes on each tick, so this interval is not started.
  let pluginObserveTimer: ReturnType<typeof setInterval> | undefined;
  if (pluginFleet.observeActive() && !autoUpdateApplyEnabled()) {
    const observeMs = autoUpdateSweepIntervalMs();
    const runObserve = async (): Promise<void> => {
      try {
        await pluginFleet.observeNow();
      } catch (err) {
        console.warn(`[fleet] observe pass failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    void runObserve(); // first baseline at boot
    pluginObserveTimer = setInterval(() => void runObserve(), observeMs);
    pluginObserveTimer.unref?.();
    console.log(`[fleet] external plugin change detection enabled (every ${Math.round(observeMs / 60000)}m)`);
  }

  const umbrellaServerRepoParts = serverProjectId ? projectIdToOwnerRepo(serverProjectId) : null;
  const umbrellaRepo = umbrellaServerRepoParts
    ? `${umbrellaServerRepoParts.owner}/${umbrellaServerRepoParts.repo}`
    : null;
  const umbrellaFallbackProjectId = [
    ...(serverProjectId ? [serverProjectId] : []),
    ...projectConfigStore.getAllConfigs().map((config) => config.project),
  ].find((projectId) => projectIdToOwnerRepo(projectId) !== null);
  const umbrellaFallbackRepoParts = umbrellaFallbackProjectId
    ? projectIdToOwnerRepo(umbrellaFallbackProjectId)
    : null;
  if (umbrellaFallbackRepoParts) {
    umbrellaChainAdvancer = new UmbrellaChainAdvancer({
      kookrDir,
      repo: `${umbrellaFallbackRepoParts.owner}/${umbrellaFallbackRepoParts.repo}`,
      repoPath: serverCwd,
      legacyClaimRepo: umbrellaRepo,
      projects: async () => {
        const projectIds = new Set<string>([
          ...(serverProjectId ? [serverProjectId] : []),
          ...projectConfigStore.getAllConfigs().map((config) => config.project),
        ]);
        return buildUmbrellaChainProjectInventory(projectIds, {
          resolveRepoPath: async (projectId) => {
            const context = await resolveWorkspaceContext(projectId, {
              taskStore,
              serverCwd,
              serverProjectId,
              projectConfigStore,
              includeTaskFallback: false,
            });
            return context.repoPath;
          },
          resolveDefaultRef: (repoPath) => resolveDefaultBranch(repoPath, {
            allowLocalFallback: false,
          }),
          warn: (message) => console.warn(message),
        });
      },
      remote: new GhUmbrellaChainClient(),
      mode: umbrellaChainAdvancerMode,
      // Issue #4188: a ledger blocked past the threshold raises one operational
      // alert on the same channel as every detector (sink, dashboard, outbox, ops card).
      blockedAlertThresholdMs: umbrellaChainBlockedAlertThresholdMsFromEnv(),
      emitAlert: bindOperationalAlertSink(operationalAlertSink, (alert) => {
        detectorBroadcast(alert);
        noteOpsStatusAlert(alert);
      }),
      launch: async (options) => {
        const result = await launchTask(launchServiceDeps, {
          ...options,
          launchSource: 'schedule',
          unattended: true,
          autoCloseOnSignal: true,
        }, {
          deliveryPolicy: 'self-advancing',
          automationProjectId: options.projectId,
        });
        return { taskId: result.task.id };
      },
      isTaskTerminal: (taskId) => {
        const task = taskStore.getTask(taskId);
        return task !== undefined && isTerminalStatus(task.status);
      },
      isReviewTaskIndependent: (implementerTaskId, reviewerTaskId) => {
        const reviewer = taskStore.getTask(reviewerTaskId);
        if (!reviewer || !isTerminalStatus(reviewer.status)) return false;
        const lineage = new Set<string>();
        let current = taskStore.getTask(implementerTaskId);
        while (current && !lineage.has(current.id)) {
          lineage.add(current.id);
          current = current.parentTaskId ? taskStore.getTask(current.parentTaskId) : undefined;
        }
        return !lineage.has(reviewerTaskId);
      },
      logger: console,
    });
    console.log(`[umbrella-chain-advancer] mode=${umbrellaChainAdvancerMode} project-inventory=configured-github-projects`);
  }

  const takePredeleteSnapshot = async (): Promise<void> => {
    // Fail loud, not silent. rfc-task-loss-prevention D3 keeps the snapshot
    // HELPER's internal "copy failed" errors as warn-and-continue (so a failed
    // rotation never blocks the primary save path) — but the caller guarantee
    // of this callback is different: if the snapshot write itself cannot
    // complete, the caller (clearCompleted) MUST abort the destructive op.
    // Letting the delete proceed without a snapshot recreates the exact
    // silent-data-loss pipeline this RFC set out to prevent.
    //
    // Under SQLite (#1755): flush any pending dirty rows (not a full re-upsert
    // of every historical task — that was cloning + rewriting hundreds of
    // multi-KB completed records and blocking the event loop long enough to
    // drop the dashboard WebSocket), then materialize a JSON predelete export
    // from viewTasks for recovery tooling.
    const snoozes = serializeSnoozed(queue, taskStore);
    const suppressionState = suppressionTracker?.export();
    const backoffState = monitor.exportBackoffState();
    try {
      await persistTaskState({
        taskStore,
        tasksFile,
        policy: 'predelete',
        snoozes,
        suppressionState,
        backoffState,
        sqliteStore: taskSqliteStore,
        forceFull: false,
      });
      persistenceHealth.recordSuccess('task_state');
    } catch (err) {
      persistenceHealth.recordFailure('task_state', err);
      throw err;
    }
  };

  const operationalAlertConfig = resetOperationalAlertConfig();
  // providerHealthTracker is constructed earlier (before createScheduleRuntime)
  // so schedule-level substitutions (#1895) and the ops-alert evaluator share
  // one counter. Durable JSONL sink (#1699 WS0.3): every operational-alert
  // fire/clear edge is appended to `operational-alerts.jsonl` so an incident is
  // reconstructable from disk even when no dashboard client was connected
  // during it. Reuse the single sink instance the schedule runtime already owns
  // (rather than minting a second one on the same file) so status()/lastFailure
  // stay unified.
  const recordOperationalAlertToSink = bindOperationalAlertSink(
    operationalAlertSink,
    noteOpsStatusAlert,
  );
  const operationalAlertEvaluator = createOperationalAlertEvaluator(
    getOperationalAlertConfig,
    () => persistenceHealth.snapshot(),
    () => providerHealthTracker.snapshot(),
  );
  if (operationalAlertEvaluator.hasEnabledRules()) {
    const sustainSeconds = (operationalAlertConfig.sustainSamples * RESOURCE_STATUS_INTERVAL_MS) / 1000;
    console.log(
      `[ops-alerts] thresholds: cpu=${operationalAlertConfig.cpuPercent || 'off'}% ` +
        `mem=${operationalAlertConfig.memoryPercent || 'off'}% ` +
        `eventLoopDelay=${operationalAlertConfig.eventLoopDelayMs || 'off'}ms ` +
        `processRss=${operationalAlertConfig.processRssBytes || 'off'}B ` +
        `dataDirFree=${operationalAlertConfig.dataDirectoryFreePercent || 'off'}%/` +
        `${operationalAlertConfig.dataDirectoryFreeBytes || 'off'}B ` +
        `persistence=on ` +
        `(sampled-resource alerts fire after ${operationalAlertConfig.sustainSamples} samples ≈ ${sustainSeconds}s sustained); ` +
        `circuitBreakerOpen=${operationalAlertConfig.circuitBreakerOpenMs || 'off'}ms ` +
        `providerFallback=${operationalAlertConfig.providerFallbackSubstitutions || 'off'}` +
        `/${operationalAlertConfig.providerFallbackWindowMs || 'off'}ms ` +
        `providerPaused=${operationalAlertConfig.providerPausedMs || 'off'}ms`,
    );
  } else {
    console.log('[ops-alerts] Operational alerts disabled (set KOOKR_ALERT_* thresholds to enable)');
  }
  // Load-based admission for POST /api/tasks (issues #1590/#1992/#2926): shed
  // spawn POSTs with 503 + Retry-After when sampled event-loop delay p95 is
  // saturated, or data-directory byte/inode capacity stays critical.
  // (diskAdmissionConfig / diskAdmissionTracker were constructed earlier so
  // createRoutes could hold the live tracker; log the resolved posture here.)
  const admissionControlConfig = readAdmissionControlConfigFromEnv();
  console.log(
    admissionControlConfig.eventLoopDelayThresholdMs > 0
      ? `[admission] POST /api/tasks sheds at event-loop p95 >= ` +
          `${admissionControlConfig.eventLoopDelayThresholdMs}ms ` +
          `(503, Retry-After ${admissionControlConfig.retryAfterSeconds}s)`
      : '[admission] Load-based POST /api/tasks admission disabled (set KOOKR_ADMISSION_EVENT_LOOP_DELAY_MS to enable)',
  );
  console.log(
    diskAdmissionConfig.freePercentThreshold > 0 || diskAdmissionConfig.freeBytesThreshold > 0
      ? `[admission] POST /api/tasks sheds when data-dir free ≤ ` +
          `${diskAdmissionConfig.freePercentThreshold || 'off'}% / ` +
          `${diskAdmissionConfig.freeBytesThreshold || 'off'}B ` +
          `for ${diskAdmissionConfig.sustainSamples} sample(s) ` +
          `(503, Retry-After ${diskAdmissionConfig.retryAfterSeconds}s); ` +
          `zero-free-inode protection is also armed`
      : '[admission] Data-directory byte-space floors disabled; zero-free-inode protection remains armed',
  );

  // Shared maintenance-prune config (scheduled interval + emergency edge).
  // Emergency runs even when KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS is 0 so
  // disk-critical admission can self-heal without requiring opt-in scheduling.
  // Schedule health tracker (#2345) is always wired so /api/health projects
  // enabled=false when the interval is off.
  const maintenancePruneIntervalHours = resolveMaintenancePruneIntervalHours(process.env);
  maintenancePruneHealth = new MaintenancePruneHealth(maintenancePruneIntervalHours);

  // Durable task-conversation transcript capture (RFC rfc-durable-transcript-capture,
  // Phase 2). Default scope 'own-repos' (issue #3937); KOOKR_TRANSCRIPT_CAPTURE=off
  // makes this whole block inert, and 'all' must be asked for. The read-only
  // viewer (Phase 1) works regardless of this.
  const transcriptCaptureConfig = readTranscriptCaptureConfig(process.env);
  const transcriptsDir = join(kookrDir, 'transcripts');
  const transcriptHooksDir = join(kookrDir, 'hooks');
  // Coarse 'own-repos' heuristic: capture a task only when the cwd of the session
  // the sweep captures (selectCaptureSession: the newest session when it is an
  // opencode one, else the newest claude-code session) is the server checkout or
  // under the parent dir of the server checkout (so sibling dirs of the checkout
  // are admitted too). External contribution worktrees outside that tree are
  // excluded. Over-exclusion is the safe direction for a privacy control; an
  // operator who wants everything captured sets scope 'all'. Documented in the RFC.
  const ownRepoRoot = dirname(serverCwd);
  const transcriptScopeAllows = transcriptCaptureConfig.scope === 'own-repos'
    ? (task: import('../core/tasks.js').Task): boolean => {
        const cwd = selectCaptureSession(task)?.session.cwd;
        return !!cwd && (cwd === serverCwd || cwd.startsWith(`${ownRepoRoot}/`));
      }
    : undefined;
  if (transcriptCaptureConfig.enabled) {
    console.log(
      `[transcript-capture] enabled (scope=${transcriptCaptureConfig.scope}, ` +
        `grace=${transcriptCaptureConfig.graceMs}ms, maxPerTick=${transcriptCaptureConfig.maxTasksPerTick}, ` +
        `retentionDays=${transcriptCaptureConfig.retentionDays}); storing redacted, tool-results-omitted ` +
        `snapshots under ${transcriptsDir}`,
    );
    // One-shot backfill of still-present vendor transcripts for sessions we can
    // attribute to a task (hot store or archive). Fire-and-forget; bounded.
    void runTranscriptBackfill({
      hooksDir: transcriptHooksDir,
      transcriptsDir,
      maxTasks: 500,
      // Hot-store attribution only: archive-pruned sessions are not backfilled.
      taskIdForSession: (tmux) => taskStore.findTaskBySession(tmux)?.id,
    })
      .then((s) => console.log(
        `[transcript-capture] backfill: scanned ${s.scanned}, captured ${s.captured}, skipped ${s.skipped}, errors ${s.errors}`,
      ))
      .catch((err) => console.warn('[transcript-capture] backfill failed:', err));
    // opencode keeps a task's conversation only in its per-task data dir, which the
    // opencode retention sweep deletes about a day after the task ends (issue #3537).
    // The maintenance tick runs only every 24h by default, so capture opencode tasks
    // on their own short tick; the maintenance tick still covers them as a backstop.
    opencodeTranscriptCaptureTimer = setInterval(() => {
      void runTranscriptCaptureSweep({
        tasks: taskStore.listTasks(),
        hooksDir: transcriptHooksDir,
        transcriptsDir,
        providers: ['opencode'],
        config: {
          scope: transcriptCaptureConfig.scope,
          maxTasksPerTick: transcriptCaptureConfig.maxTasksPerTick,
          graceMs: transcriptCaptureConfig.graceMs,
        },
        ...(transcriptScopeAllows ? { scopeAllows: transcriptScopeAllows } : {}),
      }).then((summary) => {
        if (summary.captured > 0 || summary.errors > 0) {
          console.log(
            `[transcript-capture] opencode sweep: captured ${summary.captured}, ` +
              `candidates ${summary.candidates}, vendorAbsent ${summary.vendorAbsent}, errors ${summary.errors}`,
          );
        }
      });
    }, OPENCODE_TRANSCRIPT_CAPTURE_INTERVAL_MS);
    opencodeTranscriptCaptureTimer.unref?.();
  }

  const maintenancePruneConfig = {
    dataDir: kookrDir,
    intervalHours: maintenancePruneIntervalHours,
    health: maintenancePruneHealth,
    pruneTaskRecords: () => pruneAgedTaskRecords({
      taskStore,
      monitor,
      takePredeleteSnapshot,
      // Durable append-only terminal-task archive (issue #2765): every record is
      // archived before it is deleted, so history outlives the bounded
      // daily/predelete snapshots and stays retrievable via GET /api/tasks/archive.
      archiveTerminalTasks: async (tasks) => {
        await archiveTerminalTasks(join(kookrDir, TASK_ARCHIVE_DIRNAME), tasks);
      },
      auditLogPath: join(kookrDir, 'audit.jsonl'),
      githubStateStore,
      hookIngestion,
      // Durable transcript capture gate: when capture is enabled, do not prune a
      // terminal task whose conversation has not yet been captured and is still
      // within the grace window (the next sweep retries). Inert when disabled.
      ...(transcriptCaptureConfig.enabled
        ? {
            captureGate: {
              transcriptsDir,
              captureGraceMs: transcriptCaptureConfig.graceMs,
              hasCompleteSnapshot,
            },
          }
        : {}),
    }),
    compactTaskArchive: async () => {
      await compactTaskArchive(join(kookrDir, TASK_ARCHIVE_DIRNAME));
    },
    ...(transcriptCaptureConfig.enabled
      ? {
          captureTranscripts: async () => {
            const summary = await runTranscriptCaptureSweep({
              tasks: taskStore.listTasks(),
              hooksDir: transcriptHooksDir,
              transcriptsDir,
              config: {
                scope: transcriptCaptureConfig.scope,
                maxTasksPerTick: transcriptCaptureConfig.maxTasksPerTick,
                graceMs: transcriptCaptureConfig.graceMs,
              },
              ...(transcriptScopeAllows ? { scopeAllows: transcriptScopeAllows } : {}),
            });
            if (summary.captured > 0 || summary.errors > 0) {
              console.log(
                `[transcript-capture] sweep: captured ${summary.captured}, ` +
                  `candidates ${summary.candidates}, alreadyCaptured ${summary.alreadyCaptured}, ` +
                  `vendorAbsent ${summary.vendorAbsent}, errors ${summary.errors}`,
              );
            }
            const removed = await runTranscriptRetentionSweep(
              transcriptsDir,
              transcriptCaptureConfig.retentionDays,
            );
            if (removed > 0) {
              console.log(`[transcript-capture] retention removed ${removed} expired transcript dir(s)`);
            }
          },
        }
      : {}),
    onTaskRecordsPruned: () => {
      broadcastToAll(createSnapshotMessage({
        monitor,
        serverCwd,
        activityMetaProvider: hookIngestion,
        coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
        relationTaskStore: taskStore,
      }));
    },
    getPayloadDietStats,
  };
  emergencyMaintenancePrune = new EmergencyMaintenancePruneController({
    pruneConfig: maintenancePruneConfig,
    throttleMs: emergencyPruneThrottleMsResolved,
    // #3110: classify a 0-byte successful sweep as ineffective only when the
    // data directory is still disk-critical when the sweep finishes.
    isDiskStillCritical: () => diskAdmissionTracker.isCritical(),
  });
  console.log(
    `[maintenance-prune] emergency sweep armed on disk-critical admission edge ` +
      `(throttleMs=${emergencyPruneThrottleMsResolved})`,
  );

  const resourceStatusService = createResourceStatusService({
    sampler: resourceStatusSampler ?? createSystemResourceSampler({ dataDirectoryPath: kookrDir }),
    broadcastToAll,
    alertEvaluator: operationalAlertEvaluator,
    onOperationalAlert: recordOperationalAlertToSink,
    getCircuitBreakerSnapshots: () => circuitBreakerRegistry.getAllSnapshots(),
    intervalMs: resourceStatusIntervalMs,
    // #1725 / #1785 / #1775: feed the same sampled event-loop delay p95 into
    // the dashboard WS load-shed gate, non-critical timer pause gate, and
    // snapshot rebuild shed — reuses this measurement instead of a second monitor.
    onEventLoopDelaySample: (delayMs) => {
      realtime.noteEventLoopDelaySample(delayMs);
      nonCriticalTimerPauseGate.noteSample(delayMs);
    },
    // #1992 / #2344: advance disk-critical admission sustain samples on every
    // tick; on the false→true edge fire a throttled emergency prune (async,
    // never blocks this sample path or launch admission).
    onResourceStatusSample: (status) => {
      const wasCritical = diskAdmissionTracker.isCritical();
      diskAdmissionTracker.observe(
        {
          diskFreePercent: status.host.dataDirectory.diskFreePercent,
          diskFreeBytes: status.host.dataDirectory.diskFreeBytes,
          diskFreeInodes: status.host.dataDirectory.diskFreeInodes,
          diskTotalInodes: status.host.dataDirectory.diskTotalInodes,
          path: status.host.dataDirectory.path,
          sampledAt: status.sampledAt,
        },
        diskAdmissionConfig,
      );
      const isCritical = diskAdmissionTracker.isCritical();
      if (!wasCritical && isCritical) {
        void emergencyMaintenancePrune?.maybeRunOnDiskCriticalEdge();
      } else if (wasCritical && !isCritical) {
        // #3110: on recovery, clear the reclaimed-0-while-critical streak so the
        // ineffective-reclaim health signal does not latch true once the disk is
        // healthy again (sweeps only fire on the false→true edge).
        emergencyMaintenancePrune?.noteDiskLeftCritical();
      }
      // Fleet vitals ride this tick: one sample per resource sample. Last, and
      // the service guards its own sources, so it cannot hold up disk admission.
      fleetVitalsService.observeResourceStatus(status);
    },
  });
  // Issue #1995: bind the live resource sample for ops-status free-disk fields.
  getLatestResourceStatusForOps = () => resourceStatusService.getLatest();
  // #2771: hold the snapshot-rebuild shed gate on a stale fallback sample — the
  // delay is a held-over value, not a fresh measurement, so report it as
  // missing (null) rather than let stale data drive the shed decision.
  getEventLoopDelayP95MsForSnapshotShed = () => {
    const latest = resourceStatusService.getLatest();
    if (!latest || latest.stale) return null;
    return latest.server.eventLoopDelayP95Ms ?? null;
  };

  // Periodic memory ledger (issue #1612). On by default (issue #3937;
  // KOOKR_MEMORY_LEDGER=0 turns it off); it logs a structured `[mem-ledger]`
  // line with process memory plus per-subsystem retention counts, letting a
  // soak bisect the dominant RSS retainer with evidence rather than a guess.
  const memoryLedgerConfig = readMemoryLedgerConfigFromEnv();
  const memoryLedger = createMemoryLedger({
    intervalMs: memoryLedgerConfig.intervalMs,
    collectSubsystems: () => ({
      monitor: monitor.getRetentionMetrics(),
      hookIngestion: hookIngestion.getRetentionMetrics(),
      hookWatcher: hookWatcher.getRetentionMetrics(),
    }),
  });
  if (memoryLedgerConfig.enabled) {
    memoryLedger.start();
  }

  // Lesson-write spool recovery + prolonged KB degradation alert (issue #1519).
  // Spool lives under ~/.kookr/playbook-state (user-scoped, not per-port dataDir)
  // so lessons survive across prod/dev instances on the same host.
  // Disabled when KOOKR_LESSON_SPOOL=0 (also set in vitest.config.ts so unit
  // tests do not shell out to `kb doctor` every 5 minutes or on the 15s boot tick).
  const lessonSpoolDisabled = process.env.KOOKR_LESSON_SPOOL === '0';
  const lessonSpoolService = new LessonSpoolService({
    spoolDir: defaultSpoolDir(process.env),
    // issue #1990: prolonged KB degradation pages Discord via operator-signal.
    emitAlert: (alert) => detectorBroadcast(alert),
  });
  if (!lessonSpoolDisabled) {
    lessonSpoolService.start();
  }

  // Agent signal outbox drain (issue #1541). When agents raised
  // `kookr signal` while this daemon was down, entries sit under
  // ~/.kookr/playbook-state/signal-outbox/; this service applies them on boot
  // and every 30s. Disabled when KOOKR_SIGNAL_OUTBOX=0 (also set in vitest).
  const signalOutboxDisabled = process.env.KOOKR_SIGNAL_OUTBOX === '0';
  const signalOutboxService = new SignalOutboxService({
    taskStore,
    spoolDir: defaultSignalOutboxDir(process.env),
    // Same hooksDir root the HTTP signal route uses so outbox drains cannot
    // bypass the lesson-decision gate (issue #1608).
    kookrDir,
    getLongRunningJobReclaimCapMs,
    onTaskOutcome: (taskId, outcome) => {
      try {
        onTaskOutcomeHolder?.(taskId, outcome);
      } catch (err) {
        console.warn('[signal-outbox] onTaskOutcome threw:', err);
      }
    },
    onDelivered: () => {
      try {
        broadcastToAll(createSnapshotMessage({
          monitor,
          serverCwd,
          sttUrl,
          ttsUrl,
          activityMetaProvider: hookIngestion,
          coordinator: {
            taskStore,
            auditTailProvider: hookIngestion,
            suppressions: coordinatorSuppressions,
          },
          getMaxActiveTasks,
          relationTaskStore: taskStore,
          terminalInputSnapshots: terminalInputCoordinator,
          userInputDeliveryProvider: userInputDeliveries,
        }));
      } catch (err) {
        console.warn('[signal-outbox] broadcast threw:', err);
      }
    },
  });
  if (!signalOutboxDisabled) {
    signalOutboxService.start();
  }

  // Operator-signal delivery bridge (issue #1716). Tails the operator-signal
  // outbox and pushes new alert/clear signals to Discord / Telegram. Off unless
  // a channel resolves (configured, or the owner-chat fallback of #3924).
  // detectorBroadcast (defined earlier) already spools operational-alert
  // fire/recover edges into this dir for deploy-lag, prod-smoke, pipeline
  // starvation (#1986), schedule dead-man (#1987), and lesson-spool (#1990).
  const signalDeliveryService = signalDelivery.createDeliveryService();
  // Publish to the health holder (issue #3046) so GET /api/health can project
  // the delivery-bridge status(). Stays undefined when unconfigured.
  signalDeliveryServiceHolder = signalDeliveryService ?? undefined;
  signalDeliveryService?.start();

  // --- Quota monitoring (polls Anthropic OAuth usage endpoint) ---
  // Honor `claudeDir` when a test server isolates `~/.claude` so the poller
  // never reads the host's real credentials or hits Anthropic's usage API.
  const quotaCredentialsPath = claudeDir?.trim()
    ? join(claudeDir.trim(), '.credentials.json')
    : undefined;
  const quotaAdapter = new QuotaAdapter(120_000, undefined, quotaCredentialsPath); // 120s interval
  // Live headroom for claude-code launch admission (issue #1894 / #1699 WS1.2)
  // + plan-quota rotation / binding-window cache (issue #1936). Wired after
  // the adapter is constructed; the launch-service deps object is already
  // shared with every launcher, so mutating the optional getter here is
  // enough. getLiveHeadroom() forces a poll — never a stale getLatest().
  //
  // Skip under Vitest: QuotaAdapter reads the real ~/.claude credentials and
  // would hit Anthropic's usage API on every integration launch, making the
  // suite non-hermetic (and fail-closed when the operator's plan is near the
  // exhaustion threshold). Unit tests inject getLiveQuotaHeadroom / the cache
  // directly.
  if (!process.env.VITEST) {
    launchServiceDeps.planQuotaBindingCache = new PlanQuotaBindingCache();
    launchServiceDeps.getLiveQuotaHeadroom = () => quotaAdapter.getLiveHeadroom();
    // Operator-tunable admission threshold (issue #2185); 0 disables the gate.
    launchServiceDeps.getQuotaHeadroomThreshold = () =>
      currentSettings.quotaHeadroomThreshold;
  }
  // Named Claude accounts: validate `claudeAccount` launches and keep the
  // host-only quota gate above off launches on another account. Under Vitest
  // only when the test names its own registry (KOOKR_CLAUDE_ACCOUNTS_FILE), so
  // no test reads the operator's real ~/.kookr/claude-accounts.json; that
  // override is the seam index.claude-accounts.test.ts pins this wiring with.
  if (!process.env.VITEST || process.env[CLAUDE_ACCOUNTS_FILE_ENV]?.trim()) {
    const claudeAccountsFile = resolveClaudeAccountsFile();
    launchServiceDeps.loadClaudeAccounts = () => loadClaudeAccounts(claudeAccountsFile);
    // Automatic failover (issue #4240): a launch on the default account starts
    // on the first listed account that is not out of quota when the default is.
    launchServiceDeps.getClaudeAccountFailoverOrder = () => currentSettings.claudeAccountFailoverOrder;
    launchServiceDeps.claudeAccountQuota = claudeAccountQuota;
  }

  // `kookr ask` in the dashboard: Lucy shows and asks the same questions Telegram
  // carries. The list goes to owner connections only, on connect and whenever a
  // question is sent or closed on either channel; the rules live in
  // asks/operator-asks-port.ts.
  const operatorAsksPort = askService
    ? createOperatorAsksPort({
      service: askService,
      taskName: (taskId) => taskStore.getTask(taskId)?.name,
      taskStatus: (taskId) => taskStore.getTask(taskId)?.status,
      auditLogPath: join(kookrDir, 'audit.jsonl'),
    })
    : undefined;
  if (askService && operatorAsksPort) {
    askService.onChange((change) => {
      pushOperatorAsks(connectionRegistry.snapshotDashboardConnections(), operatorAsksPort.list(), change);
    });
  }

  wisdomReviewPush = (view) => {
    const data = JSON.stringify({ type: 'wisdomReview', review: view } satisfies ServerMessage);
    for (const { ws, actor } of connectionRegistry.snapshotDashboardConnections()) {
      if (actor.kind !== 'owner' || ws.readyState !== 1) continue;
      try { ws.send(data); } catch (err) { console.warn('[wisdom-review] could not push to a dashboard connection:', err); }
    }
  };

  const wsConnectionDeps: WsConnectionDeps = {
    ...(operatorAsksPort ? { operatorAsks: operatorAsksPort } : {}),
    ...(wisdomReview ? { wisdomReview } : {}),
    lucyPermissionCards: () => lucyPermissionNotifier.list(),
    lucyHeldCards: () => {
      const service = lucyOperatorHolder.get();
      return [service?.launch?.heldCard(), service?.actions?.heldCard()].filter((message) => message !== undefined);
    },
    taskStore, queue, monitor, adapter, adapterRegistry,
    interactionLog, telemetryLog, buildInfo, serverStartedAt,
    serverCwd, sttUrl, ttsUrl, abortPendingSuggestion,
    lucyInteractionLog,
    // The dashboard deletes and clears tasks over this router: give those paths
    // the hook pipeline too, as the HTTP task routes do, so a removed session's
    // in-memory hook state is released.
    lifecycleDeps: withLifecycleOverrides(serverLifecycleDeps, { hookIngestion }), watchdog,
    agentLifecycleDeps: lifecycleDeps, broadcastToAll,
    broadcastProjectSummaries,
    // issue #1526 Phase C / C3: launches arriving over this wiring come from
    // the WS transport (dashboard launch/relaunch/playbook messages) — tag
    // them so the spawn budget buckets them as `websocket`, not anonymous
    // `api`. An opts-level source (none today on WS paths) would still win.
    launchTask: (opts, serverOpts) => launchTask(launchServiceDeps, { launchSource: 'websocket', ...opts }, serverOpts),
    playbookChainService,
    githubStateStore, ledgerAnalytics, projectConfigStore, projectSidebarStore,
    skillDiscoveryState, prLessonsState, getRegistryActiveProjects,
    achievementWatcher,
    getQuotaStatus: () => quotaAdapter.getLatest(),
    circuitBreakerRegistry,
    getMaxActiveTasks, getCleanupWorktreeOnComplete, suppressionTracker,
    availableAgentTypes: advertisedAgentTypes(
      adapterRegistry.getTypes(),
      currentSettings.blacklistedAgentTypes,
    ),
    getAvailableAgentTypes: () => advertisedAgentTypes(
      adapterRegistry.getTypes(),
      currentSettings.blacklistedAgentTypes,
    ),
    defaultAgentType: getDefaultAgentType(),
    getDefaultAgentType,
    bypassAllPermissions,
    getDrainStatus: () => drainController.status(),
    getSafeModeStatus,
    activityMetaProvider: hookIngestion,
    coordinatorAuditTailProvider: hookIngestion,
    coordinatorSuppressions,
    scheduleService,
    ralphLoopService,
    getDiagnosticStatus: () => diagnosticRunner.getStatus(),
    getLatestResourceStatus: () => resourceStatusService.getLatest(),
    getFleetVitals: () => {
      const sample = fleetVitalsService.getLatest();
      return sample ? { sample, history: fleetVitalsService.getHistory() } : null;
    },
    startupAlerts,
    workspaceEnabled: true,
    attemptRepository,
    policyResolver,
    leaseService,
    serverProjectId,
    takePredeleteSnapshot,
    buildSnapshotMessage: () => createSnapshotMessage({
      monitor,
      serverCwd,
      activityMetaProvider: hookIngestion,
      coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
      relationTaskStore: taskStore,
      getLongRunningJobReclaimCapMs,
    }),
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    // The dashboard's "Move this task to..." (switchClaudeAccount). Read on
    // each switch, like the HTTP route: the loader is set later in boot.
    loadClaudeAccounts: () => (launchServiceDeps.loadClaudeAccounts ?? emptyClaudeAccountRegistry)(),
    supervisorFeedbackCaseStore,
    feedbackDir: join(kookrDir, 'feedback'),
    taskSnapshotDir: join(kookrDir, 'task-snapshots'),
    reportsDir: join(kookrDir, 'reports'),
    reflectWorktreesDir,
    hooksDir,
    selectionController,
    reapWarningCoordinator,
    faaAckReapWarningCoordinator,
    hungSuspectTtlReapWarningCoordinator,
    completionHoldService,
    getLongRunningJobReclaimCapMs,
    terminalInputCoordinator,
    userInputDeliveries,
    buildScopedSnapshot,
    snapshotPayloadSizePolicy: DEFAULT_SNAPSHOT_PAYLOAD_SIZE_LIMITS,
    // #1754 Stage 1: stamp connect-time + resync snapshots with the current
    // `(epoch, seq)` so clients initialize and re-base their stream position.
    getStreamPosition: realtime.getStreamPosition,
  };

  // Unattended worktree-reclaim scheduler (issue #1578). On by default, daily
  // (issue #3937); KOOKR_WORKTREE_RECLAIM_CRON=0 or an invalid expression turns
  // it off. Reuses the same workspace deps the
  // interactive sweep uses and the shared audit log.
  const reclaimScheduleConfig = resolveReclaimScheduleConfig(process.env);
  const scheduledWorktreeReclaimRunner = new ScheduledWorktreeReclaimRunner({
    config: reclaimScheduleConfig,
    cleanupDeps: { policyResolver, leaseService, attemptRepository },
    projectConfigStore,
    taskStore,
    resolveRepoPath: async (projectId) => {
      const context = await resolveWorkspaceContext(projectId, {
        taskStore,
        serverCwd,
        serverProjectId,
        projectConfigStore,
      });
      return context.repoPath;
    },
    auditLogPath: join(kookrDir, 'audit.jsonl'),
    logger: console,
  });

  const backgroundServices = startBackgroundServices({
    ossAttemptStore,
    ledgerAnalytics,
    projectConfigStore,
    broadcastProjectSummaries,
    broadcastOssAttempts,
    broadcastToAll,
    githubScanner,
    githubPollingEnabled: currentSettings.githubPollingEnabled,
    scheduleRunner,
    idleRefineryRunner,
    readyQueue,
    postRecoveryService,
    resourceStatusService,
    resourceWatchdogService,
    hostFreezeBreakerService,
    findingEvidenceReviewSampler,
    scheduledWorktreeReclaimRunner,
    umbrellaChainAdvancer,
    timerDeps: {
      // Issue #4240: opt-in automatic Claude account failover. Off while
      // settings.claudeAccountFailoverOrder is empty. Same use case as
      // `kookr account switch`, read live like the HTTP route.
      claudeAccountFailover: {
        taskStore,
        getFailoverOrder: () => currentSettings.claudeAccountFailoverOrder,
        loadClaudeAccounts: () => (launchServiceDeps.loadClaudeAccounts ?? emptyClaudeAccountRegistry)(),
        quota: claudeAccountQuota,
        switchClaudeAccount: (taskId, account, opts) => switchClaudeAccount(
          {
            taskStore,
            loadClaudeAccounts: () => (launchServiceDeps.loadClaudeAccounts ?? emptyClaudeAccountRegistry)(),
            getLifecycleDeps: () => serverLifecycleDeps,
            tryPromotePending: async (promoteOpts) => { await promotePendingTasks({
              taskStore,
              adapterRegistry,
              lifecycleDeps,
              broadcastToAll,
              serverCwd,
              getMaxActiveTasks,
              ...(promoteOpts?.firstTaskId ? { firstTaskId: promoteOpts.firstTaskId } : {}),
            }); },
            auditLogPath: join(kookrDir, 'audit.jsonl'),
          },
          taskId,
          account,
          opts,
        ),
      },
      supervisionTick: { intervalMs: SUPERVISION_TICK_INTERVAL_MS, run: () => supervisionService.tick() },
      sentinelTick: { intervalMs: SENTINEL_TICK_INTERVAL_MS, run: () => sentinelService.tick() },
      monitor, taskStore, queue, adapter, adapterRegistry, tokenTracker, watchdog,
      hookWatcher, terminalBackend, hooksDir, tasksFile, serverCwd,
      saveIntervalMs, livenessIntervalMs, broadcastToAll,
      // systemd watchdog ping (issue #2491) — inert unless running under a
      // Type=notify unit; the liveness tick pings WATCHDOG=1 to prove liveness.
      systemdNotifier,
      // Coalesced + load-shed path: timer ticks must never force full snapshots.
      requestSnapshotBroadcast,
      shadowRegistry, agentLifecycleDeps: lifecycleDeps, taskTailStore,
      lifecycleDeps: serverLifecycleDeps,
      // Live terminate (hung reaper) → schedule consecutiveFailures (issue #2353).
      scheduleService,
      quotaAdapter, getMaxActiveTasks, getAutoCloseCompletionReadyDelayMs, suppressionTracker,
      // issue #1896: when the reaper detects a provider_paused task, register
      // its issue for auto-re-dispatch at the quota reset and tell the reaper
      // whether to keep holding the slot (before reset) or reap it (after reset,
      // freeing the relaunch lease so the scheduled resume can hand off a fresh
      // task). No issue-claim → nothing to dedup a resume on, so keep holding.
      recordProviderPause: (task) => {
        const claim = task.issueClaim;
        if (!claim) return { holdForResume: true };
        // A playbook-chain iteration is continued by its chain, which launches
        // the next iteration once this one ends; a provider-reset replay of the
        // same work would run beside it (RFC rfc-playbook-chains). Hold like an
        // unclaimed task and schedule no replay.
        if (task.chain) return { holdForResume: true };
        const intent = validatePersistedLaunchIntent(task);
        if (!intent.ok) {
          taskStore.setRelaunchDisposition(task.id, {
            outcome: 'not_relaunched',
            source: 'provider-reset',
            reason: intent.reason,
            at: new Date().toISOString(),
            detail: intent.detail,
          });
          console.warn(`[provider-reset] task ${task.id} cannot be resumed safely: ${intent.detail}`);
          return { holdForResume: false };
        }
        const now = Date.now();
        // `record` LATCHES the reset time at first observation and returns it, so
        // this comparison flips to false once the latched reset elapses (unlike a
        // freshly-resolved reset, which is always in the future — see #1896 review).
        const { resetsAt: latchedResetsAt } = providerResetScheduler.record({
          key: { repo: claim.repo, number: claim.number },
          recordedTaskId: task.id,
          // A task on another Claude account waits on that account's reset
          // (issue #4240), not the host's.
          resetsAt: resolveProviderResetMs(
            resetSourceForTask(task, { quota: quotaAdapter.getLatest(), pollerState: quotaAdapter.getState() }, claudeAccountQuota, now).quota,
            now,
          ),
          relaunch: buildProviderResumeLaunch({
            id: task.id,
            prompt: intent.intent.prompt ?? task.prompt,
            cwd: intent.intent.cwd ?? task.cwd,
            criteria: task.criteria,
            name: task.name,
            playbookId: task.playbookId,
            playbookSource: task.playbookSource,
            playbookParameterValues: task.playbookParameterValues,
            projectId: intent.intent.projectId ?? task.projectId,
            agentType: intent.intent.agentType,
            autoCloseOnSignal: task.autoCloseOnSignal,
            ...(task.metadata?.claudeAccount ? { claudeAccount: task.metadata.claudeAccount } : {}),
            ...(task.metadata?.claudeChrome ? { claudeChrome: true } : {}),
            issueClaim: { repo: claim.repo, number: claim.number },
            ...(task.issueClaims && task.issueClaims.length > 1
              ? { issueClaims: task.issueClaims.map((c) => ({ repo: c.repo, number: c.number })) }
              : {}),
            provenance: task.provenance,
            launchIntent: intent.intent,
          }),
        });
        return { holdForResume: now < latchedResetsAt };
      },
      getCompletionReadyTtlMs,
      getPendingTaskTtlMs,
      getFinishedAwaitingAckTtlMs,
      getFinishedAwaitingAckSoftTtlMs,
      getCapacityAllowsFinishedAwaitingAckEarlyReclaim,
      isTaskHoldingOpenPr,
      // Issue #4162: an idle supervisor waiting for its next wake is not hung.
      isSupervisorAwaitingScheduledWake: (task) => supervisionService.isSupervisorAwaitingScheduledWake(task.id),
      finishedAwaitingAckTtlReclaimMetrics,
      getHungSuspectTtlMs,
      hungSuspectTtlReclaimMetrics,
      // Issue #4241: warned phase + parent notice before the TTL reclaim.
      hungSuspectTtlReapWarningCoordinator,
      getHungSuspectTtlReclaimGraceMs: () => currentSettings.hungSuspectTtlReclaimGraceSeconds * 1000,
      // Issue #4237: hold a silent task that owns a live long-running job, and
      // report what a reclaim killed to the disposition ledger and the parent.
      snapshotSessionJobs: createSessionJobSnapshotter({
        getSessionRootPid: async (sessionId) => (await terminalBackend.getSessionRootPid?.(sessionId)) ?? null,
        readProcessTable,
        readGpuPids: () => readGpuComputePids(1_500),
      }),
      getLongRunningJobReclaimCapMs: () => currentSettings.longRunningJobReclaimCapHours * 3_600_000,
      sendLineToSession: async (sessionId, line) => {
        const opts = guardChoiceDialog(sessionId, (id) => monitor.isAwaitingChoice(id));
        await (opts ? adapter.sendInput(sessionId, line, opts) : adapter.sendInput(sessionId, line));
      },
      getFirstHookDeadlineMs,
      firstHookMissMetrics,
      // issue #2770: watchdog sweep fairness — per-probe deadline + rotating
      // cursor budget so one hung probe cannot starve the fleet; metrics feed
      // /api/health.watchdogSweep and /metrics.
      getWatchdogProbeTimeoutMs,
      getWatchdogSweepBudgetMs,
      watchdogSweepMetrics,
      // issue #1993: Discord page when residual hungSuspect stays high after TTL
      hungSuspectResidualAlerter,
      // issue #3872: phone page when a permission prompt waits 3+ minutes
      permissionPromptWaitAlerter,
      // issue #3932: Lucy's card and sentence after a minute on a permission prompt
      lucyPermissionNotifier,
      // issue #2077: Discord page when residual finishedAwaitingAck stays high after TTL
      finishedAwaitingAckResidualAlerter,
      // issue #2426: Discord page when ≥3 schedules are fail-closed paused
      schedulesPausedResidualAlerter,
      // issue #2079 / #2225: provider_paused occupancy bound + hard/soft TTL reclaim
      providerPausedStartTracker,
      getProviderPausedHardTtlMs,
      getProviderPausedSoftTtlMs,
      getCapacityAllowsProviderPausedEarlyReclaim,
      providerPausedOccupancyMetrics,
      providerPausedOccupancyAlerter,
      getPostMergeCleanupBudgetMs,
      getMergedFinishedSettleMs,
      resolveMergedPr,
      resolveMergedPrByBranch,
      loopDeliveryWatchdog,
      signalOutboxSpoolDir: defaultSignalOutboxDir(process.env),
      auditLogPath: join(kookrDir, 'audit.jsonl'),
      dispositionLedgerPath: join(kookrDir, 'disposition.jsonl'),
      reportsDir: join(kookrDir, 'reports'),
      getHungTaskReapEnabled, getHungTaskReapMs,
      reapWarningCoordinator,
      getHungTaskReapWarningEnabled,
      getHungTaskReapGraceMs,
      hungTaskReaperMetrics,
      // issue #2170: FAA ack-path reaper (bounded-deadline close + grace/veto)
      faaAckReapWarningCoordinator,
      getFinishedAwaitingAckAckReaperEnabled,
      getFinishedAwaitingAckAckReapMs,
      getFinishedAwaitingAckAckReapGraceMs,
      finishedAwaitingAckAckReaperMetrics: faaAckReaperMetrics,
      isTaskSelectedByAnyConnection: (taskId: string) => selectionController.isTaskSelectedByAnyConnection(taskId),
      sessionReaper,
      ralphLoopService,
      budgetChecker, projectConfigStore, progressBudgetBurnDiagnostics,
      detectionStatsStore,
      persistenceHealth,
      timerHealth,
      nonCriticalTickPause: nonCriticalTimerPauseGate,
      worktreeRegistry,
      worktreeRegistryRepoPath: serverCwd,
      getDashboardClientCount: () => connectionRegistry.dashboardCount(),
      bypassAllPermissions,
      userInputDeliveries,
      taskStateSaveScheduler,
      // Scheduled data-directory prune (idea-scout rank 4). Off unless
      // KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS is set to a positive number.
      // Config is shared with the emergency edge path (issue #2344) so both
      // legs reclaim the same stores / task-record window.
      maintenancePrune: maintenancePruneConfig,
      // Mid-process server.log size-cap rotation (issue #1991). ON by default
      // (50 MiB / 3 generations / 60s). Disables when maxBytes, generations, or
      // interval is 0. Reopens stdout/stderr after rename so live redirects do
      // not keep writing into the rotated generation inode.
      serverLogRotation: (() => {
        const resolved = resolveServerLogRotationEnv(process.env, kookrDir);
        return {
          logPath: resolved.logPath,
          maxBytes: resolved.maxBytes,
          generations: resolved.generations,
          intervalMs: resolved.intervalMs,
          // Retain each tick's result so /api/health surfaces a persistently
          // failing rotation (issue #3113).
          health: serverLogRotationHealth,
        };
      })(),
      // Relay-orphan sweep (issue #1723 / #1885). ON by default (1h); set
      // KOOKR_RELAY_ORPHAN_SWEEP_INTERVAL_HOURS=0 to disable. Reaps leaked
      // relay/server.ts processes whose task worktree is gone OR which carry a
      // test-runner env marker — production-safe (a live relay's cwd always
      // exists and it carries no test marker, so it is never selected).
      relayOrphanSweep: {
        intervalHours: resolveRelayOrphanSweepIntervalHours(process.env),
      },
      // Host-stale dtach reaper (issues #2356, #2384). ON by default (5m); set
      // KOOKR_HOST_STALE_DTACH_REAP_INTERVAL_MINUTES=0 to disable. Reclaims
      // process-table kookr-dtach masters not live-attached with missing
      // sockets (missing_socket_aged always selects, rate-limited). Fail-closed
      // pure policy.
      hostStaleDtachReaper: {
        intervalMinutes: resolveHostStaleDtachReapIntervalMinutes(process.env),
        service: hostStaleDtachReaper,
      },
      // Reflect-worktree orphan sweep (issue #1860). Default 1h so long-lived
      // instances reclaim crash orphans without a restart; set
      // KOOKR_REFLECT_WORKTREE_SWEEP_INTERVAL_HOURS=0 to disable. Startup still
      // sweeps once at boot; this is the periodic backstop. Safe: live source
      // tasks' reflect worktrees are never reclaimed.
      reflectWorktreeSweep: {
        reflectWorktreesDir,
        taskStore,
        intervalHours: resolveReflectWorktreeSweepIntervalHours(process.env),
      },
      // Hourly prod smoke tick (issue #1593 / #2031). Same instance wired into
      // RouteDeps so /api/health projects the alert-artifact snapshot. Undefined
      // when disabled ⇒ no interval started and no health block.
      ...(prodSmokeTick ? { prodSmokeTick } : {}),
      // Deploy-lag detector (issue #1594). Compares each monitored prod's
      // running SHA against origin/main and alerts when merged commits sit
      // undeployed past the threshold (default 6h); it never triggers a deploy.
      // The kookr running SHA is the build-info commit hash (the server's own
      // API surface); the lucy target is added only when its status URL + local
      // clone are configured. Enabled by default only on the canonical prod port
      // (4800), like the smoke tick; undefined ⇒ no interval started.
      deployLagDetector: createDeployLagDetectorFromEnv({
        env: process.env,
        port,
        kookrDir,
        kookrRepoPath: serverCwd,
        getRunningSha: () => (buildInfo.commitHash && buildInfo.commitHash !== 'dev' ? buildInfo.commitHash : null),
        broadcast: detectorBroadcast,
        // On a converged tick, flip the per-schedule ROI rollup's live-verified
        // counts for every merged unit the deployed SHA contains (issue #1596).
        // The detector resolves containment via git ancestry; the store owns the
        // ledgers and records the flip with no manual bookkeeping step.
        onDeployVerified: (deployedSha, isContained) =>
          scheduleStore.recordDeployVerification(deployedSha, isContained),
      }),
      // In-process deploy-convergence (issue #2226). Closes the stall where the
      // agent schedule was never registered: past the 15m grace, POST
      // /api/deploy/trigger; if behindCount≥1 + deploying=false for the residual
      // window, page via operator signal. Enabled by default on port 4800 only.
      ...(integrationTrainMonitor ? { integrationTrainMonitor } : {}),
      deployConvergenceController: createDeployConvergenceControllerFromEnv({
        env: process.env,
        port,
        repoPath: serverCwd,
        apiBaseUrl: `http://127.0.0.1:${port}`,
        getRunningSha: () => (buildInfo.commitHash && buildInfo.commitHash !== 'dev' ? buildInfo.commitHash : null),
        broadcast: detectorBroadcast,
      }),
    },
  });

  const stopHostActivity = config.terminalHost?.onActivity((event) => {
    const id = event.sessionId;
    switch (event.activity) {
      case 'input': remoteRelayRuntime?.recordLocalTerminalActivity(id); handleTerminalInput(terminalDeps, id); break;
      case 'keystroke': remoteRelayRuntime?.recordLocalTerminalActivity(id); handleTerminalKeystroke(terminalDeps, id); break;
      case 'opened': sessionHealthTracker.recordBridgeOpened(id); break;
      case 'replay': sessionHealthTracker.recordBridgeReplay(id); break;
      case 'live': sessionHealthTracker.recordBridgeLiveBytes(id); break;
      case 'closed': sessionHealthTracker.recordBridgeClosed(id); break;
    }
  });
  const { httpServer, activeBridges, close: closeHttpRuntime } = await startHttpAndWebSockets({
    app,
    port,
    host,
    tasksFile,
    hooksDir,
    terminalBackend,
    terminalInputWriter: terminalInputCoordinator,
    handoffTerminalUpgrade: config.terminalHost
      ? (req, socket, head, sessionId, actor) => config.terminalHost!.handoff(req, socket, head, sessionId, actor, connectionRegistry)
      : undefined,
    terminalDeps,
    useFakeTerminalBridge,
    apiAuth,
    onLocalTerminalActivity: (sessionId) => remoteRelayRuntime?.recordLocalTerminalActivity(sessionId),
    onDashboardConnection: (ws) => handleWsConnection(ws, connectionRegistry, wsConnectionDeps),
    lucyLive,
    // Register terminal sockets with the connection registry so the revocation
    // sweep owns the terminal pool too (#805/#807). `resolveTerminalActor` is
    // deliberately left unset: viewer-cookie resolution onto terminal streams is
    // deferred to the resolveViewer security gate (#808/#809/#810), so every live
    // terminal socket resolves to the owner for now.
    terminalRegistrar: connectionRegistry,
    sessionHealthTracker,
    // #810 terminal scope gate: an out-of-scope viewer terminal upgrade is a 403
    // before the handshake. Inert while `resolveTerminalActor` is unset (owners
    // always pass); enforced the moment viewer terminal resolution is wired.
    isActorAllowedTerminalSession,
  });

  // Issue #1721: listener is up — surface liveness immediately, then run the
  // heavy recovery that used to block bind (session reattach, hook replay,
  // crash relaunch). /api/ready stays 503 until markReady().
  startupReadiness.markListening();
  startupReadiness.markRecovering('session reattach + hook replay + crash recovery');
  console.log('[startup] HTTP listener bound; starting deferred recovery phase');
  let deferredRecoveryFailed = false;
  try {
    startupRecoverySummary = await runStartupRecoveryPhase({
      taskStore,
      queue,
      monitor,
      watchdog,
      terminalBackend,
      hookWatcher,
      hookWatchOverride: (name) => agentRuntime.openCodeContainers?.adapter.ledgerFor(name),
      suppressionTracker,
      interactionLog,
      adapterRegistry,
      reconcileResult,
      persisted,
      lifecycleDeps,
      serverCwd,
      broadcastToAll,
      ralphLoopService,
      hookIngestion,
      activityLedger,
      restartEpoch,
      dispositionLedgerPath: join(kookrDir, 'disposition.jsonl'),
      staleOpenLaunchTaskIds,
      getLaunchTimeoutMs,
      parkInterruptedForOperator: interruptedTasksPolicy.mode === 'ask',
    });
    await promotePendingStartupTasks({
      taskStore,
      adapterRegistry,
      lifecycleDeps,
      broadcastToAll,
      serverCwd,
    });
  } catch (err) {
    // Recovery failure must not leave the process forever-unready (deploy gate
    // would wait the full timeout). Still flip ready so /api/ready opens and
    // operators can inspect logs / startup-summary; detail records the miss.
    deferredRecoveryFailed = true;
    console.error(
      '[startup] Deferred recovery phase failed:',
      err instanceof Error ? err.message : err,
    );
  }
  // Chain sweeps start only now: startup recovery may have reopened a chain's
  // newest task, and advancing past it earlier could run two iterations at once.
  if (deferredRecoveryFailed) {
    // Recovery may not have reopened a chain iteration it should have resumed;
    // advancing past it could run two iterations at once. Hold every chain
    // until the next clean start.
    console.error('[playbook-chain] startup recovery failed; chains are held until the next clean restart');
  } else {
    playbookChainService.start();
  }
  startupReadiness.markReady(
    deferredRecoveryFailed
      ? 'startup complete with recovery errors — inspect server log'
      : 'startup complete',
  );
  console.log(
    deferredRecoveryFailed
      ? '[startup] Deferred recovery phase finished with errors; ready for work (degraded)'
      : '[startup] Deferred recovery phase complete; ready for work',
  );

  const collaborationListener = await startConfiguredPrivateNetworkCollaborationListener({
    env: process.env,
    dashboardHost: host,
    dashboardPort: port,
    kookrDir,
    identityStore: privateNetworkIdentityStore,
    auditLog: privateNetworkAuditLog,
    recordAuthFailure: (failure) => {
      privateNetworkLastAuthFailure = failure;
    },
    taskExists: (taskId) => Boolean(taskStore.getTask(taskId)),
    projectTaskForShare: (taskId) => {
      const task = taskStore.getTask(taskId);
      if (!task) return null;
      privateNetworkNodeId ??= getOrCreatePrivateNetworkNodeId(kookrDir);
      return projectTaskForRemoteShare(task, {
        nodeId: privateNetworkNodeId,
        queue,
      });
    },
  });
  collaborationListenerForDiagnostics = collaborationListener;
  const collaborationUpdatePoller = startPrivateNetworkSharedTaskUpdatePoller({
    config: collaborationListener.config,
    env: process.env,
    contactShare,
  });
  {
    const collaborationHealth = collaborationListener.config.health;
    if (collaborationHealth.state === 'disabled'
      && collaborationHealth.reason.startsWith('collaboration-peer-url-rejected:')) {
      console.warn(
        `[collaboration] peer base URL rejected (${collaborationHealth.reason}); `
        + 'shared-task update poller not started',
      );
    }
  }
  if (collaborationListener.status === 'disabled') {
    const health = collaborationListener.config.health;
    const detail = health.state === 'disabled'
      ? health.reason
      : health.state === 'unreachable'
        ? health.detail ?? health.state
        : health.state;
    console.log(`[collaboration] private-network listener disabled (${detail})`);
  }

  // Start background services that should wait for the server to be listening.
  backgroundServices.startAfterListen();

  // Payload-diet boot stats (issue #1526 Phase C / C2): one line so operators
  // see the tracked-record count and (once broadcast) the snapshot size.
  console.log(formatPayloadDietLogLine(getPayloadDietStats()));

  // Reply bridge: lets the operator answer a task from Telegram (free-text
  // reply + quick-reply buttons) without opening the dashboard.
  const telegramTaskBridge = createTelegramTaskBridge({
    taskStore,
    monitor,
    queue,
    adapter,
    submitMessage: (sessionId, text, source) => userInputDeliveries.submitMessage(sessionId, text, source),
    capturePane: (sessionId) => adapter.captureDisplay(sessionId),
    watchdog,
    interactionLog,
  });
  const remoteChatTrigger = await startRemoteChatTrigger({
    sttTranscription: config.sttTranscription,
    host,
    port,
    kookrDir,
    launchTask: (opts) => launchTask(launchServiceDeps, opts),
    llmClient,
    lifecycleSignal,
    taskBridge: telegramTaskBridge,
    // Free-text messages go to Lucy's conversation (look-only); read when a message arrives, as she is built later.
    lucy: createTelegramLucyPort(() => lucyOperatorHolder.get()),
    ...(askService ? { asks: askService } : {}),
    ...(wisdomReview ? { wisdomReview } : {}),
    // `/brief` (issue #3931): the same inbox as GET /api/operator/inbox.
    getOperatorInbox: () => readOperatorInbox({
      taskStore,
      monitor,
      ...(askService ? { asks: askService } : {}),
      ...(integrationTrainMonitor ? { train: integrationTrainMonitor } : {}),
    }),
  });
  const telegramHandle = remoteChatTrigger.handle;
  // `kookr ask`: the sender and the answer handler were registered together by
  // the Telegram integration; connect the service to them. Without a Telegram
  // handle the notifier stays undefined, POST /api/asks keeps returning 503, and
  // Kookr's own questions go to the dashboard and Lucy only. Either way the
  // service starts (boot reconcile and expiry sweep) before the interrupted-tasks
  // batch below raises its question.
  if (askService) {
    if (telegramHandle?.ask) {
      askNotifierHolder = telegramHandle.ask;
      askBridgeHolder = telegramTaskBridge;
    }
    await askService.start();
  }
  // The wisdom review: connect its Telegram transport, then close what is due,
  // apply the pause flag and send whatever an interrupted delivery left unsent.
  if (wisdomReview) {
    if (telegramHandle?.wisdomReview) wisdomReviewNotifierHolder = telegramHandle.wisdomReview;
    try { await wisdomReview.init(); } catch (err) { console.warn('[wisdom-review] start failed:', err); }
  }
  // After asks are up, so the question can be sent: re-arm a batch an earlier process left pending,
  // then park what this boot's crash recovery left stopped (issue #4215).
  try {
    await interruptedTasks.start();
    const parked = startupRecoverySummary?.parked ?? [];
    if (parked.length > 0) await interruptedTasks.park(parked, 'restart');
  } catch (err) {
    console.error('[interrupted-tasks] could not start or park the interrupted tasks:', err);
  }
  onPermissionBlockedHolder = remoteChatTrigger.onPermissionBlocked;
  permissionCardHolder = telegramHandle?.permissionCard;
  // Compose remote-chat notify with pipeline-starvation terminal hooks:
  // - PR2 R6: product blocked-empty outcomes that never POSTed handle
  // - PR4 R5: idea-scout complete → capacity-gated batch kick when episode open
  const remoteChatOnTaskOutcome = remoteChatTrigger.onTaskOutcome;
  onTaskOutcomeHolder = (taskId, outcome) => {
    try {
      // A question whose task just ended is now an opinion request nothing waits on: tell the dashboard.
      const asks = operatorAsksPort?.listAfterTaskOutcome(taskId);
      if (asks) pushOperatorAsks(connectionRegistry.snapshotDashboardConnections(), asks, undefined);
    } catch (err) {
      console.warn('[asks] could not re-send the question list after a task ended:', err);
    }
    try {
      // A task that failed, or says it is finished and wants a review: a word in Lucy's thread. This goes
      // before the launch controller: it asks that controller whether it reports the task, and a task's end
      // makes the controller forget it.
      const task = lucySaysOutcomesLive ? taskStore.getTask(taskId) : undefined;
      const said = task ? eventOfOutcome(outcome.kind, task, projectOf(task)) : undefined;
      if (said) lucySaysNotifier.note(said);
    } catch (err) {
      console.warn('[lucy-says] outcome note failed:', err);
    }
    try {
      lucyOperatorHolder.get()?.launch?.onTaskOutcome(taskId, outcome, taskStore.getTask(taskId)?.name);
    } catch (err) {
      console.warn('[lucy-launch] outcome report failed:', err);
    }
    try {
      void remoteChatOnTaskOutcome?.(taskId, outcome);
    } catch (err) {
      console.warn('[lifecycle] remoteChat onTaskOutcome threw:', err);
    }
    void pipelineStarvation.maybeReconcileBatchTaskTerminal(taskId, outcome).catch((err) => {
      console.warn(
        '[pipeline-starvation] terminal reconcile failed:',
        err instanceof Error ? err.message : err,
      );
    });
    void pipelineStarvation.maybeKickBatchOnScoutTerminal(taskId, outcome).catch((err) => {
      console.warn(
        '[pipeline-starvation] scout-complete batch kick failed:',
        err instanceof Error ? err.message : err,
      );
    });
  };
  notifyBootReconciledTaskOutcomes(onTaskOutcomeHolder, reconcileResult);
  lucySaysOutcomesLive = true;

  // --- Close ---

  let isClosed = false;

  async function close(): Promise<void> {
    if (isClosed) return;
    isClosed = true;

    if (opencodeTranscriptCaptureTimer) {
      clearInterval(opencodeTranscriptCaptureTimer);
      opencodeTranscriptCaptureTimer = undefined;
    }
    if (taskTailPurgeTimer) {
      clearInterval(taskTailPurgeTimer);
      taskTailPurgeTimer = undefined;
    }

    if (envBlockerHeartbeatTimer) {
      clearInterval(envBlockerHeartbeatTimer);
      envBlockerHeartbeatTimer = undefined;
    }

    if (pluginObserveTimer) {
      clearInterval(pluginObserveTimer);
      pluginObserveTimer = undefined;
    }
    if (autoUpdateSweepTimer) {
      clearInterval(autoUpdateSweepTimer);
      autoUpdateSweepTimer = undefined;
    }

    inventPriorityHealth.stop();
    agentAvailability.stop();

    lessonSpoolService.stop();
    signalOutboxService.stop();
    signalDeliveryService?.stop();
    memoryLedger.stop();
    playbookChainService.stop();
    await backgroundServices.stop();
    try {
      await taskStateSaveScheduler.close();
    } catch (err) {
      console.error('Error flushing pending task-state save on shutdown:', err);
    }
    await lucyStateStore.flush();
    await lucySpendLedger.flush();
    stopWebhookObserver?.();
    stopDeliveryTraceObserver();
    stopLucyNeedsInputObserver();
    stopLucyTroubleObserver();
    stopLucySaysObserver();
    lucySaysNotifier.dispose();
    // No hands-off launch may fire during shutdown.
    lucyOperatorHolder.get()?.launch?.dispose();
    lucyOperatorHolder.get()?.actions?.dispose();

    // Final task-state save (dirty flush under SQLite; full rewrite under JSON)
    try {
      const snoozedFindings = serializeSnoozed(queue, taskStore);
      const suppressionState = suppressionTracker?.export();
      const backoffState = monitor.exportBackoffState();
      await persistTaskState({
        taskStore,
        tasksFile,
        policy: 'none',
        snoozes: snoozedFindings,
        suppressionState,
        backoffState,
        sqliteStore: taskSqliteStore,
      });
      persistenceHealth.recordSuccess('task_state');
    } catch (err) {
      persistenceHealth.recordFailure('task_state', err);
      console.error('Error saving tasks on shutdown:', err);
    }

    try {
      taskSqliteStore?.close();
    } catch (err) {
      console.error('Error closing task sqlite store on shutdown:', err);
    }

    // Isolate each store's shutdown save so an error in one never skips saving
    // the others, and never overwrite a corrupt schedules.json with an empty map.
    try {
      await ossAttemptStore.save();
    } catch (err) {
      console.error('Error saving ossAttemptStore on shutdown:', err);
    }
    try {
      await projectConfigStore.save();
    } catch (err) {
      console.error('Error saving projectConfigStore on shutdown:', err);
    }
    if (scheduleStore.getLoadError()) {
      console.warn(
        `[schedules] Skipping shutdown persist to preserve unreadable schedules.json (${scheduleStore.getLoadError()})`,
      );
    } else {
      try {
        await scheduleStore.persist();
      } catch (err) {
        console.error('Error saving scheduleStore on shutdown:', err);
      }
    }

    // Drain any pending suggestion lifecycles before shutdown
    drainLifecycles(telemetryLog);

    await remoteRelayRuntime?.stop();

    // Stop the observed-lane broadcast cadence early so it can't fire mid-shutdown
    // (hermes-fleet#15 slice 2).
    if (observedActivityBroadcastTimer) clearInterval(observedActivityBroadcastTimer);
    // Stop delegation timers/calls; unfinished records are reconciled on the next start.
    delegationRuntime.stop();

    // Stop hook watchers and trackers
    hookWatcher.stopAll();
    ossRegistryWatcher.close();
    reconReportWatcher.close();
    httpPushTracker.dispose();
    circuitBreakerRegistry.dispose();

    // Close terminal bridges
    for (const [ws, bridge] of activeBridges) {
      bridge.dispose();
      ws.close(1001, 'Server shutting down');
    }
    activeBridges.clear();

    // Close WebSocket connections. Order: stop the revocation sweep before
    // closing sockets so a tick can't race the close, then closeAll(); the HTTP
    // server is closed last via closeHttpRuntime() at the end of shutdown.
    connectionRegistry.stopSweep();
    connectionRegistry.closeAll();

    // Telegram integration shutdown (releases lockfile so prod:restart picks up cleanly).
    // Telegram first (no more taps), then the ask service so its final flush
    // cannot miss an answer recorded by a tap that was already in flight.
    if (telegramHandle) {
      try { await telegramHandle.stop(); } catch (err) { console.warn('[telegram] stop failed:', err); }
    }
    interruptedTasks.stop();
    wisdomReview?.stop();
    if (askService) {
      try { await askService.stop(); } catch (err) { console.warn('[asks] stop failed:', err); }
    }

    // Close servers
    collaborationUpdatePoller.stop();
    await collaborationListener.close();

    // Final flush of the terminal backend's ring snapshots before the process
    // exits. The dtach masters survive (spawned with setsid); this only stops
    // backend-owned background work and persists in-flight bytes that the
    // periodic flush hasn't picked up yet. Without this, `pnpm prod:restart`
    // races the 2 s flush cadence and the most-recent bytes are lost on
    // re-attach.
    if (terminalBackend.closeAndDrain) await terminalBackend.closeAndDrain();
    else terminalBackend.close?.();
    stopHostActivity?.();

    await closeHttpRuntime();

    // Issue #2813: hook-event appends to the activity ledger are fire-and-forget
    // (ledger latency must not sit in front of hook delivery), so a graceful
    // close can otherwise race enqueued-but-unwritten rows and startup recovery
    // then hydrates from a truncated ledger. By here every ingestion source is
    // stopped (hookWatcher.stopAll + connectionRegistry.closeAll above), so
    // flush drains the last pending appends with no new work racing it. Guard
    // it so a flush failure still can't skip the mandatory lock release below —
    // flush() already swallows per-write rejections, but the try/catch keeps
    // cleanup fault-isolated if that ever changes.
    try {
      await activityLedger.flush();
    } catch (err) {
      console.error('Error flushing activity ledger on shutdown:', err);
    }

    // Persist the Hermes observed lane's last-known state so a clean restart
    // reloads it instead of blanking (jeanibarz/hermes-fleet#15, R7). Best-effort
    // and guarded — never blocks the mandatory lock release below.
    try {
      await observedActivityStore?.flush();
    } catch (err) {
      console.error('Error flushing Hermes observed-activity store on shutdown:', err);
    }

    // Release the R27 single-writer pid lock last, after all writes are done.
    releaseSingleWriterLock();
  }

  // Non-blocking startup refresh of the OSS attempts view.
  // Fire-and-forget: failures surface in the UI via lastRefreshAt + error banner.
  ossRefresher
    .refresh()
    .then((result) => {
      if (result.reposTotal > 0) {
        console.log(
          `[oss-tracking] Startup refresh: ${result.reposProcessed}/${result.reposTotal} repos, ${result.ghCalls} gh calls, ${result.errors.length} errors`,
        );
      }
      broadcastOssAttempts();
    })
    .catch((err) => {
      console.warn('[oss-tracking] Startup refresh failed:', err instanceof Error ? err.message : err);
    });

  return {
    httpServer,
    taskStore,
    queue,
    monitor,
    adapter,
    hookWatcher,
    tokenTracker,
    interactionLog,
    telemetryLog,
    githubScanner,
    watchdog,
    ossAttemptStore,
    projectConfigStore,
    projectSidebarStore,
    circuitBreakerRegistry,
    spawnRateLimiter,
    remoteLaunchBroker,
    controllerLeaseManager: remoteRelayRuntime?.controllerLeaseManager ?? null,
    remoteInputAdapter: remoteRelayRuntime?.remoteInputAdapter ?? null,
    app,
    activityLedger,
    broadcastToAll,
    close,
  };
}
