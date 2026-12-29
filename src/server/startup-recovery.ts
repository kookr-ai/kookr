import type { AdapterRegistry } from '../adapters/agent-adapter.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import { nowISO, type DeferredInteractionLogWriter } from '../core/interaction-log.js';
import { deserializeSnoozed, type LoadTasksResult } from '../core/task-persistence.js';
import type { TaskStore } from '../core/tasks.js';
import type { Monitor } from '../core/monitor.js';
import type { SnoozeSuppressionTracker } from '../core/snooze-suppression.js';
import type { Watchdog } from '../core/watchdog.js';
import type { ServerMessage } from '../shared/protocol.js';
import {
  type LaunchAbandonedRecoveryResult,
  type TerminalBackend,
} from '../adapters/terminal-backend.js';
import { collectDurablyAdoptedSessionIds } from '../core/session-registry.js';
import { appendAuditRow } from '../core/audit-log.js';
import {
  appendDispositionEntry,
  auditRecoveryDispositions,
  type DispositionEntry,
  type DispositionKind,
} from '../core/disposition-ledger.js';
import { promotePendingTasks, registerNewAgent, type AgentLifecycleDeps } from './agent-lifecycle.js';
import {
  isCrashLoopSkipReason,
  NOT_INTERRUPTED_REASON_PREFIX,
  PARKED_FOR_OPERATOR_REASON,
  recoverCrashedSessions,
  type CrashRecoveryResult,
} from './crash-recovery.js';
import type { InterruptedBatch } from './interrupted-tasks/interrupted-tasks-service.js';
import type { TerminalWorkDisposition } from '../shared/contracts/task.js';
import {
  runPostRestartRecovery,
  type PostRestartRecoverySummary,
} from './post-restart-recovery.js';
import type { HookFileWatcher } from './hook-watcher.js';
import type { HookIngestion } from './hook-ingestion.js';
import type { ActivityLedger } from '../core/activity-ledger.js';
import type { ReconciliationResult } from './reconciliation.js';
import type { RalphLoopService } from './ralph-loop-service.js';
import { isTerminalStatus } from '../core/task-status.js';

interface StartupRecoveryDeps {
  taskStore: TaskStore;
  queue: AttentionQueue;
  monitor: Monitor;
  watchdog: Watchdog;
  terminalBackend: TerminalBackend;
  hookWatcher: HookFileWatcher;
  /** Sessions whose hook file is NOT `<hooksDir>/<name>.jsonl` (opencode worker containers, RFC #3541): their ledger path, read untrusted. */
  hookWatchOverride?: (tmuxName: string) => { filePath: string; untrusted: boolean } | undefined;
  suppressionTracker: SnoozeSuppressionTracker;
  interactionLog: DeferredInteractionLogWriter;
  adapterRegistry: AdapterRegistry;
  reconcileResult: ReconciliationResult;
  persisted: LoadTasksResult;
  lifecycleDeps: AgentLifecycleDeps;
  serverCwd: string;
  broadcastToAll: (msg: ServerMessage) => void;
  ralphLoopService: RalphLoopService;
  /** Used to hydrate the ingestion dedup cache before resumed sessions
   *  replay their hook files. See rfc-activity-log-reliability edge cases. */
  hookIngestion?: HookIngestion;
  activityLedger?: ActivityLedger;
  /** Shared boot epoch used by both recovery audit and session-health diagnostics. */
  restartEpoch: number;
  /**
   * Path to the recovery work-conservation ledger (issue #1540). When
   * absent, no disposition entries are written and the post-recovery audit
   * is skipped — matches the `auditLogPath` "no-op when unconfigured"
   * convention used elsewhere in this file's deps.
   */
  dispositionLedgerPath?: string;
  /**
   * Task ids `reconcileStaleOpenLaunches` terminated this boot (issue #1540
   * review fix). Together with the crash-recovery relaunched/skipped/failed
   * ids computed below, this defines the set the post-recovery audit checks
   * — see the audit block for why the raw `tasksTerminated` list is wrong to
   * audit directly.
   */
  staleOpenLaunchTaskIds?: string[];
  /** Live adapter-launch timeout used by crash recovery. */
  getLaunchTimeoutMs?: () => number;
  /**
   * Park recoverable tasks for the operator's decision instead of relaunching them (issue #4215).
   * The parked tasks come back in the summary's `parked`; the caller raises the question.
   */
  parkInterruptedForOperator?: boolean;
}

interface PromotePendingStartupTasksDeps {
  taskStore: TaskStore;
  adapterRegistry: AdapterRegistry;
  lifecycleDeps: AgentLifecycleDeps;
  broadcastToAll: (msg: ServerMessage) => void;
  serverCwd: string;
}

/**
 * Payload of {@link runStartupRecoveryPhase}, served verbatim by
 * GET /api/startup-summary. It is the crash-recovery result plus an optional
 * `postRestartRecovery` block (kookr-ai/kookr#2839): after an unattended
 * restart, operators and the dashboard can see whether resumed sessions were
 * verified or repaired before the node is declared safe to resume work. The
 * field is omitted on boots that resumed no sessions to verify, and the
 * crash-recovery fields (`relaunched`/`skipped`/`failed`) are unchanged, so
 * existing consumers — the health-counts projection included — are unaffected.
 */
export interface StartupRecoverySummary extends CrashRecoveryResult {
  postRestartRecovery?: PostRestartRecoverySummary;
}

/**
 * Resolve prior-process launch markers before generic session reconciliation.
 * Ownership is an exact, durable task-session lookup: lifecycle classification
 * stays with reconciliation and the session reaper. Distinct from host-stale
 * missing-socket reaps (issue #2356 / #2384) and live-attach repair (#1345).
 */
export async function recoverLaunchAbandonedMasters(
  taskStore: TaskStore,
  backend: Pick<TerminalBackend, 'recoverLaunchAbandonedSessions'>,
  options: { auditLogPath?: string } = {},
): Promise<LaunchAbandonedRecoveryResult> {
  if (!backend.recoverLaunchAbandonedSessions) {
    return {
      recoveredSessionIds: [],
      clearedSessionIds: [],
      preservedSessionIds: [],
      failures: [],
    };
  }

  const result = await backend.recoverLaunchAbandonedSessions(
    collectDurablyAdoptedSessionIds(taskStore.viewTasks()),
  );
  for (const sessionId of result.recoveredSessionIds) {
    await appendAuditRow(options.auditLogPath, {
      type: 'session.reap',
      timestamp: nowISO(),
      actor: 'system:launch-abandoned-recovery',
      sessionId,
      kind: 'launch-abandoned',
      signal: 'SIGTERM_then_SIGKILL',
      reason:
        'prior-process launch-abandoned dtach master recovered at boot (issue #2762)',
    });
  }
  return result;
}

export async function runStartupRecoveryPhase({
  taskStore,
  queue,
  monitor,
  watchdog,
  terminalBackend,
  hookWatcher,
  hookWatchOverride,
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
  dispositionLedgerPath,
  staleOpenLaunchTaskIds = [],
  getLaunchTimeoutMs,
  parkInterruptedForOperator,
}: StartupRecoveryDeps): Promise<StartupRecoverySummary | null> {
  let startupRecoverySummary: StartupRecoverySummary | null = null;
  // LaunchDependencyAdmission is process-local, while parked launch intents
  // are durable. Rehydrate the degraded side before crash recovery or pending
  // promotion so a clean first check after restart is a bounded half-open
  // probe rather than an unguarded launch.
  if (lifecycleDeps.launchDependencyAdmission) {
    // Production reconciles terminal sessions before entering this phase.
    // Reconciliation may therefore have cleared a cleanup-only marker after
    // proving its exact session absent. Apply that settlement before scanning
    // surviving markers so a fresh circuit becomes half-open/degraded rather
    // than accidentally healthy.
    for (const settled of reconcileResult.dependencyProbeCleanupSettled ?? []) {
      lifecycleDeps.launchDependencyAdmission.settleReconciledProbe(
        settled.dependencies,
        settled.outcome,
      );
    }
    const successfulProbes: Array<{ dependencies: string[]; startedAt: number }> = [];
    const latestConfirmedAtByDependency = new Map<string, number>();
    const persistedTasks = taskStore.listTasks();
    const interruptedProbes: typeof persistedTasks = [];
    const interruptedCountByDependency = new Map<string, number>();
    const interruptedTaskIdsByDependency = new Map<string, Set<string>>();

    // Pass 1 is deliberately synchronous: hydrate every durable dependency
    // state before the first terminal-cleanup await. The HTTP listener may
    // already be accepting requests during startup recovery.
    for (const task of persistedTasks) {
      if (task.launchAdmission?.status === 'probing') {
        const expectedProbeSessionId = task.launchAdmission.sessionId;
        const liveProbeSession = task.status === 'inProgress'
          && task.sessions.some((session) =>
            reconcileResult.resumed.includes(session.tmuxSession)
            && (expectedProbeSessionId === undefined
              || session.tmuxSession === expectedProbeSessionId),
          );
        if (liveProbeSession) {
          // The adapter attached a worker before the previous process died.
          // Reconciliation proved it is still live, which is sufficient probe
          // success evidence; do not poison that running task as parked.
          successfulProbes.push({
            dependencies: task.launchAdmission.dependencies.map((dependency) => dependency.dependency),
            // Invalid legacy timestamps cannot safely supersede any confirmed
            // evidence, but a live probe with no competing confirmation still
            // counts as success.
            startedAt: parseEvidenceTime(task.launchAdmission.startedAt, Number.NEGATIVE_INFINITY),
          });
          taskStore.setLaunchAdmission(task.id, undefined);
          continue;
        }
        // A terminal task can still carry a probing marker as a cleanup-only
        // fence when cancellation won concurrently with a rejected physical
        // stop. Keep it in the interrupted set until the exact session id is
        // proven absent below; only then clear the marker.
        interruptedProbes.push(task);
        for (const dependency of task.launchAdmission.dependencies) {
          interruptedCountByDependency.set(
            dependency.dependency,
            (interruptedCountByDependency.get(dependency.dependency) ?? 0) + 1,
          );
          const taskIds = interruptedTaskIdsByDependency.get(dependency.dependency) ?? new Set<string>();
          taskIds.add(task.id);
          interruptedTaskIdsByDependency.set(dependency.dependency, taskIds);
        }
        continue;
      }
      if (task.status === 'pending' && task.launchAdmission?.status === 'parked') {
        lifecycleDeps.launchDependencyAdmission.restoreParked(task.launchAdmission.dependencies);
        if (task.launchAdmission.reason === 'dependency_degraded') {
          recordLatestConfirmedEvidence(
            latestConfirmedAtByDependency,
            task.launchAdmission.dependencies,
            task.launchAdmission.parkedAt,
          );
        }
      }
    }

    // Interrupted probes have stronger ownership than parked waiters for the
    // same dependency. Install their busy sentinels only after every parked
    // marker has been hydrated so task ordering cannot clear a sentinel.
    for (const task of interruptedProbes) {
      if (task.launchAdmission?.status !== 'probing') continue;
      lifecycleDeps.launchDependencyAdmission.restoreInterruptedProbe(
        task.launchAdmission.dependencies,
        task.id,
      );
    }

    // Pass 2 may await terminal cleanup because every dependency above is now
    // either degraded or explicitly half-open/busy in the process-local gate.
    for (const task of interruptedProbes) {
      if (task.launchAdmission?.status !== 'probing') continue;
      const interruptedDependencies = task.launchAdmission.dependencies.map((dependency) => ({
        ...dependency,
        state: 'degraded' as const,
        reason: 'Recovery probe was interrupted by server restart',
      }));
      const expectedProbeSessionId = task.launchAdmission.sessionId;
      if (expectedProbeSessionId) {
        try {
          // The marker was persisted before createSession. If the previous
          // process died before addSession was flushed, this exact terminal
          // is otherwise an age-gated orphan and a retry could overlap it.
          // killSession is idempotent when creation never reached the backend.
          await terminalBackend.killSession(expectedProbeSessionId);
        } catch (err) {
          throw new Error(
            `Could not reap interrupted dependency probe session ${expectedProbeSessionId} `
            + `for task ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const afterReap = taskStore.getTask(task.id);
        if (afterReap?.sessions.some((session) => session.tmuxSession === expectedProbeSessionId)) {
          taskStore.updateSession(task.id, expectedProbeSessionId, { lastStatus: 'aborted' });
        }
      }
      const currentTask = taskStore.getTask(task.id);
      if (!currentTask || isTerminalStatus(currentTask.status)) {
        if (currentTask) {
          taskStore.setLaunchAdmission(task.id, undefined);
          taskStore.setLaunchHealthSummary(task.id, undefined);
        }
      } else if (currentTask.sessions.some(
        (session) => session.tmuxSession !== expectedProbeSessionId
          && session.lastStatus !== 'completed'
          && session.lastStatus !== 'aborted',
      )) {
        // The persisted probe id is dead, but reconciliation found another
        // live worker already attached to this task. Keep that worker active
        // and capacity-counted; only clear the exact probe's cleanup marker.
        // The shared circuit remains degraded below, so no new task can claim
        // recovery until fresh provider evidence arrives.
        taskStore.setLaunchAdmission(task.id, undefined);
        taskStore.setLaunchHealthSummary(task.id, undefined);
      } else {
        const parked = {
          status: 'parked' as const,
          reason: 'dependency_degraded' as const,
          dependencies: interruptedDependencies,
          parkedAt: new Date().toISOString(),
        };
        taskStore.setLaunchAdmission(task.id, parked);
        if (currentTask.status === 'inProgress') taskStore.reopenTask(task.id);
        if (taskStore.getTask(task.id)?.status === 'open') taskStore.pendTask(task.id);
        recordLatestConfirmedEvidence(
          latestConfirmedAtByDependency,
          parked.dependencies,
          parked.parkedAt,
        );
      }
      // Settle the shared circuit only after every persisted worker for that
      // dependency is absent. Re-read all owners at that point: a terminal
      // transition during another worker's cleanup must not become stale
      // provider-failure evidence.
      for (const dependency of interruptedDependencies) {
        const remaining = (interruptedCountByDependency.get(dependency.dependency) ?? 1) - 1;
        interruptedCountByDependency.set(dependency.dependency, remaining);
        if (remaining !== 0) continue;
        const hasReplayableOwner = Array.from(
          interruptedTaskIdsByDependency.get(dependency.dependency) ?? [],
        ).some((taskId) => {
          const owner = taskStore.getTask(taskId);
          return owner !== undefined && !isTerminalStatus(owner.status);
        });
        if (hasReplayableOwner) {
          lifecycleDeps.launchDependencyAdmission.restoreParked([dependency]);
        } else {
          lifecycleDeps.launchDependencyAdmission.releaseInterruptedProbe([dependency]);
        }
      }
    }
    for (const probe of successfulProbes) {
      lifecycleDeps.launchDependencyAdmission.restoreSuccessfulProbe(
        probe.dependencies,
        probe.startedAt,
        latestConfirmedAtByDependency,
      );
    }
  }
  // Tracks crash-recovery's own outcome so the post-recovery audit below can
  // see it even on a boot with nothing to relaunch/fail. Populated whenever
  // recoverCrashedSessions actually runs. `startupRecoverySummary` is now
  // always assigned that same result (including skip-only boots) so health
  // can project counts (issue #2351); interaction-log noise stays gated.
  let crashRecoveryResult: CrashRecoveryResult | null = null;

  if (process.env.KOOKR_AUTO_RELAUNCH === 'false') {
    console.log('[crash-recovery] Disabled (KOOKR_AUTO_RELAUNCH=false), skipping');
  } else if (reconcileResult.markedCompleted.length > 0) {
    const recoveryResult = await recoverCrashedSessions(taskStore, adapterRegistry, reconcileResult, {
      launchDependencyAdmission: lifecycleDeps.launchDependencyAdmission,
      dependencyPreflightRunner: lifecycleDeps.dependencyPreflightRunner,
      getLaunchTimeoutMs: getLaunchTimeoutMs ?? lifecycleDeps.getLaunchTimeoutMs,
      flushTasks: lifecycleDeps.flushTasks,
      parkForOperator: parkInterruptedForOperator,
    });
    crashRecoveryResult = recoveryResult;

    for (const entry of recoveryResult.relaunched) {
      const task = taskStore.getTask(entry.taskId);
      if (task) {
        try {
          await registerNewAgent(task, lifecycleDeps);
        } catch (registrationErr) {
          // Replacement sessions are already live. Isolate per task so one
          // ancillary log failure cannot skip sibling registration, hook
          // replay, or Ralph reconcile.
          console.error(
            `[crash-recovery] Post-launch registration failed for live task ${task.id}:`,
            registrationErr instanceof Error ? registrationErr.message : registrationErr,
          );
        }
      }
      if (entry.mode === 'resumed') {
        console.log(
          `[crash-recovery] Resumed task ${entry.taskId} → session ${entry.newSessionId}`,
        );
      } else {
        const reason = entry.fallbackReason ?? 'unknown';
        console.log(
          `[crash-recovery] Fresh-launched task ${entry.taskId}: ${reason} → session ${entry.newSessionId}`,
        );
      }
    }
    for (const { sessionId, reason } of recoveryResult.skipped) {
      console.warn(`[crash-recovery] Skipped ${sessionId}: ${reason}`);
    }
    for (const { sessionId, error } of recoveryResult.failed) {
      console.error(`[crash-recovery] Failed ${sessionId}: ${error}`);
    }

    // Correlate the terminal receipts of restart-terminated tasks with what
    // crash-recovery decided (issue #2847): relaunched vs deliberately skipped,
    // stamped with the restart epoch so a cohort is groupable. Runs regardless
    // of whether the disposition ledger is configured.
    correlateRecoveryReceipts(taskStore, recoveryResult, restartEpoch);

    await writeCrashRecoveryDispositions(recoveryResult, restartEpoch, dispositionLedgerPath);

    // Always retain the structured result so /api/health can project skip
    // counts (including crash-loop) even when nothing relaunched/failed
    // (issue #2351). Interaction-log noise stays gated to material outcomes.
    startupRecoverySummary = recoveryResult;
    if (recoveryResult.relaunched.length > 0 || recoveryResult.failed.length > 0) {
      try {
        await interactionLog.append({
          type: 'crash_recovery',
          relaunched: recoveryResult.relaunched.length,
          skipped: recoveryResult.skipped.length,
          failed: recoveryResult.failed.length,
          details: recoveryResult,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        console.error(
          '[crash-recovery] Failed to append crash_recovery summary:',
          err instanceof Error ? err.message : err,
        );
      }
      const resumedCount = recoveryResult.relaunched.filter((e) => e.mode === 'resumed').length;
      const freshCount = recoveryResult.relaunched.length - resumedCount;
      console.log(
        `[crash-recovery] Recovery complete: ${resumedCount} resumed, ${freshCount} fresh, `
        + `${recoveryResult.skipped.length} skipped, ${recoveryResult.failed.length} failed`,
      );
    } else if (recoveryResult.skipped.length > 0) {
      console.log(
        `[crash-recovery] Recovery complete: 0 relaunched, `
        + `${recoveryResult.skipped.length} skipped, 0 failed`,
      );
    }
  }

  const persistedSnoozes = [
    ...(persisted.snoozes ?? []),
    ...(persisted.snoozedFindings ?? []),
  ];
  const deserialized = deserializeSnoozed(persistedSnoozes, taskStore);
  if (deserialized.length > 0) {
    queue.importSnoozed(deserialized);
    console.log(`[snooze] Restored ${deserialized.length} snooze(s)`);
  }

  if (persisted.suppressionState && persisted.suppressionState.length > 0) {
    suppressionTracker.import(persisted.suppressionState);
    console.log(`[suppression] Restored ${persisted.suppressionState.length} suppression state(s)`);
  }

  // Restore bounded stale backoff state BEFORE watchdog.registerAgent() so
  // multipliers take effect immediately (filtered to live resumed sessions).
  if (persisted.backoffState && persisted.backoffState.length > 0) {
    monitor.importBackoffState?.(persisted.backoffState, new Set(reconcileResult.resumed));
    console.log(`[watchdog] Restored backoff state candidate(s): ${persisted.backoffState.length}`);
  }

  for (const tmuxName of reconcileResult.resumed) {
    monitor.registerAgent(tmuxName);
    const resumedTask = taskStore.findTaskBySession(tmuxName);
    const resumedSession = resumedTask?.sessions.find((session) => session.tmuxSession === tmuxName);
    watchdog.registerAgent(tmuxName, resumedSession?.lastEventAt);
    // Hydrate dedup cache from the durable ledger BEFORE the file watcher
    // replays the JSONL — otherwise records that were already delivered (via
    // HTTP) and durably written before the crash would be re-injected on
    // replay. See rfc-activity-log-reliability edge cases.
    if (hookIngestion && activityLedger) {
      try {
        const hydration = await hookIngestion.hydrateFromLedger(tmuxName, activityLedger, {
          replayLiveState: true,
        });
        hookWatcher.watch(tmuxName, {
          ...(hookWatchOverride?.(tmuxName) ?? {}),
          replayExisting: true,
          suppressParseAlertsForExisting: true,
          useReplayCheckpoint: hydration.liveStateReplayed,
        });
        continue;
      } catch (err) {
        console.warn(`[hook-ingestion] hydrate failed for ${tmuxName}:`, err);
      }
    }
    hookWatcher.watch(tmuxName, { ...(hookWatchOverride?.(tmuxName) ?? {}), replayExisting: true, suppressParseAlertsForExisting: true });
  }

  // Drop durable resume offsets for sessions that were not re-armed above
  // (historical terminal / orphan debt). Live watches are retained. Safe only
  // after the re-watch loop so resumed sessions keep their checkpoints
  // (issue #2385).
  try {
    const pruned = hookWatcher.pruneStaleReplayCheckpoints({ dropUnwatched: true });
    if (pruned > 0) {
      console.log(
        `[hook-watcher] pruned ${pruned} stale replay checkpoint(s) after startup recovery`,
      );
    }
  } catch (err) {
    console.warn('[hook-watcher] stale replay checkpoint prune failed:', err);
  }

  // Post-restart transport verification (kookr-ai/kookr#1345). The resumed
  // sessions above are re-registered off process/socket liveness, which does
  // NOT catch a wedged internal attach (alive but emitting no bytes). Verify
  // each recovered session becomes observably live and self-heal only the attach
  // transport when it does not — the dtach master + agent are preserved. Runs
  // best-effort so a verification hiccup never blocks startup.
  let postRestartRecoverySummary: PostRestartRecoverySummary | null = null;
  if (reconcileResult.resumed.length > 0) {
    try {
      postRestartRecoverySummary = await runPostRestartRecovery({
        terminalBackend,
        taskStore,
        resumedSessions: reconcileResult.resumed,
        restartEpoch,
      });
    } catch (err) {
      console.warn('[post-restart-recovery] verification phase failed:', err);
    }
  }

  // Surface the post-restart transport-verification result on
  // GET /api/startup-summary (issue #2839). Attach it to the crash-recovery
  // payload — synthesizing an empty crash-recovery carrier when nothing was
  // relaunched this boot — so a restart that only resumed already-live sessions
  // still reports whether they were verified or repaired.
  if (postRestartRecoverySummary) {
    startupRecoverySummary = {
      ...(startupRecoverySummary ?? { relaunched: [], skipped: [], failed: [] }),
      postRestartRecovery: postRestartRecoverySummary,
    };
  }

  // Ralph startup reconcile. Runs AFTER recoverCrashedSessions so dead-but-relaunched
  // sessions count as "alive". Loops with no surviving session are marked `failed` with
  // a `kookr_crash` audit record; alive ones are left running and resume on the next Stop.
  const ralphSummary = await ralphLoopService.reconcileStartupLoops();
  if (ralphSummary.examined > 0) {
    console.log(
      `[ralph-recovery] Examined ${ralphSummary.examined} running loop(s): `
      + `${ralphSummary.preserved} preserved, ${ralphSummary.failed} failed.`,
    );
  }

  // Post-recovery audit (issue #1540 AC2, review fix for a blocking false-
  // positive bug): audit ONLY the task ids a write path actually attempted a
  // disposition for, not the raw `reconcileResult.tasksTerminated` list.
  //
  // Auditing the raw list is wrong because not every terminated task has a
  // code path that writes a disposition:
  //   - When KOOKR_AUTO_RELAUNCH=false, the whole crash-recovery block above
  //     (including `writeCrashRecoveryDispositions`) is skipped, so ZERO
  //     dispositions are written this boot — yet every terminated task would
  //     still get flagged as an offender.
  //   - A task whose sessions were ALL already dead before this boot (so none
  //     of them appear in this boot's `reconcileResult.markedCompleted`) is
  //     terminated by `reconcile()`'s auto-transition, but crash-recovery
  //     never sees it either, since it only iterates `markedCompleted`.
  //
  // The smallest correct fix: build the audited set from the union of ids
  // that DID get a disposition-write attempt this boot —
  // `staleOpenLaunchTaskIds` (written by `reconcileStaleOpenLaunches` itself,
  // now that the caller passes it a ledger path) plus every relaunched/
  // skipped/failed task id `writeCrashRecoveryDispositions` covers (mirroring
  // its own skip-classification so "already relaunched in this pass" siblings
  // aren't double-counted). Tasks outside that union have no contractual
  // writer and are intentionally excluded — flagging them would just be a
  // different false positive. Loud on failure (see `auditRecoveryDispositions`);
  // never throws, so an audit hiccup never blocks startup.
  const crashRecoveryAuditedTaskIds = new Set<string>();
  if (crashRecoveryResult) {
    for (const relaunch of crashRecoveryResult.relaunched) crashRecoveryAuditedTaskIds.add(relaunch.taskId);
    for (const skip of crashRecoveryResult.skipped) {
      if (classifyCrashRecoverySkip(skip.reason)) crashRecoveryAuditedTaskIds.add(skip.taskId);
    }
    for (const failure of crashRecoveryResult.failed) crashRecoveryAuditedTaskIds.add(failure.taskId);
  }
  const auditedTaskIds = new Set<string>([...staleOpenLaunchTaskIds, ...crashRecoveryAuditedTaskIds]);
  const disposedTasks = reconcileResult.tasksTerminated
    .filter((taskId) => auditedTaskIds.has(taskId))
    .map((taskId) => ({ taskId, status: 'terminated' }));

  if (dispositionLedgerPath && disposedTasks.length > 0) {
    await auditRecoveryDispositions(
      dispositionLedgerPath,
      disposedTasks,
      { startMs: restartEpoch, endMs: Date.now() },
    ).catch((err) => {
      console.error('[disposition-ledger] post-recovery audit failed:', err);
    });
  }

  return startupRecoverySummary;
}

function parseEvidenceTime(value: string, fallback: number): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function recordLatestConfirmedEvidence(
  latestByDependency: Map<string, number>,
  dependencies: readonly { dependency: string }[],
  evidenceAt: string,
): void {
  const confirmedAt = parseEvidenceTime(evidenceAt, Number.POSITIVE_INFINITY);
  for (const dependency of dependencies) {
    latestByDependency.set(
      dependency.dependency,
      Math.max(latestByDependency.get(dependency.dependency) ?? Number.NEGATIVE_INFINITY, confirmedAt),
    );
  }
}

/**
 * Patch the terminal receipt of every restart-terminated task with its
 * crash-recovery outcome (issue #2847). `relaunched` for a re-spawned task,
 * `superseded` for one covered by a live/duplicate/sibling session, `abandoned`
 * for a deliberate non-resume (crash-loop, missing cwd, relaunch failure). The
 * restart epoch is stamped as the recovery correlation id so a whole restart
 * cohort can be grouped in diagnostics. No-op for a task without a receipt.
 */
function correlateRecoveryReceipts(
  taskStore: TaskStore,
  recoveryResult: CrashRecoveryResult,
  restartEpoch: number,
): void {
  const recoveryCorrelationId = String(restartEpoch);
  for (const relaunch of recoveryResult.relaunched) {
    taskStore.recordRecoveryDisposition(relaunch.taskId, {
      workDisposition: 'relaunched',
      recoveryCorrelationId,
    });
  }
  for (const skip of recoveryResult.skipped) {
    const classification = classifyCrashRecoverySkip(skip.reason);
    // A null classification means a SIBLING session already relaunched this
    // same task in the relaunched loop above (a multi-session crash cohort
    // produces one relaunch + one "already relaunched" skip for the same id).
    // Skip it — same as the disposition-ledger writer — so we do not clobber
    // the `relaunched` disposition with `superseded`.
    if (!classification) continue;
    // A parked task is neither covered by another task nor abandoned: the operator's decision, or
    // the deadline, settles it (recordInterruptedDecisionDispositions). Until then it is not known.
    const workDisposition = skip.reason === PARKED_FOR_OPERATOR_REASON
      ? 'unknown'
      : classification.kind === 'needs-human' ? 'abandoned' : 'superseded';
    taskStore.recordRecoveryDisposition(skip.taskId, {
      workDisposition,
      recoveryCorrelationId,
    });
  }
  for (const failure of recoveryResult.failed) {
    taskStore.recordRecoveryDisposition(failure.taskId, {
      workDisposition: 'abandoned',
      recoveryCorrelationId,
    });
  }
}

/**
 * Record a work-conservation disposition entry for every task
 * `recoverCrashedSessions` touched (issue #1540 AC1). No-op when
 * `dispositionLedgerPath` isn't configured. Best-effort per entry — a ledger-
 * write failure is logged loudly but must not abort startup.
 */
async function writeCrashRecoveryDispositions(
  recoveryResult: CrashRecoveryResult,
  restartEpoch: number,
  dispositionLedgerPath: string | undefined,
): Promise<void> {
  if (!dispositionLedgerPath) return;
  const ledgerPath = dispositionLedgerPath;
  const incidentId = String(restartEpoch);
  const source = 'crash-recovery';

  const write = async (entry: DispositionEntry): Promise<void> => {
    try {
      await appendDispositionEntry(ledgerPath, entry);
    } catch (err) {
      console.error(`[disposition-ledger] failed to record entry for task ${entry.taskId}:`, err);
    }
  };

  for (const relaunch of recoveryResult.relaunched) {
    await write({
      schemaVersion: 'disposition-ledger.v1',
      taskId: relaunch.taskId,
      disposition: 'respawned',
      detail: `respawned-as: session ${relaunch.newSessionId} (${relaunch.mode === 'resumed' ? 'resumed conversation' : 'fresh launch'})`,
      incidentId,
      source,
      at: new Date().toISOString(),
    });
  }

  for (const skip of recoveryResult.skipped) {
    const classification = classifyCrashRecoverySkip(skip.reason);
    if (!classification) continue; // already covered by a sibling session's 'respawned' entry above
    await write({
      schemaVersion: 'disposition-ledger.v1',
      taskId: skip.taskId,
      disposition: classification.kind,
      detail: classification.detail,
      incidentId,
      source,
      at: new Date().toISOString(),
    });
  }

  for (const failure of recoveryResult.failed) {
    await write({
      schemaVersion: 'disposition-ledger.v1',
      taskId: failure.taskId,
      disposition: 'needs-human',
      detail: `needs-human: crash-recovery relaunch failed: ${failure.error}`,
      incidentId,
      source,
      at: new Date().toISOString(),
    });
  }
}

/**
 * Classify a `CrashRecoverySkip.reason` into a work-conservation disposition.
 * Reason strings are crash-recovery.ts's own guard messages (see
 * `recoverCrashedSessions`) — matched by prefix since they carry variable
 * detail (elapsed time, cwd path). Returns `null` when the task's disposition
 * is already recorded elsewhere in this same pass (a sibling session's
 * relaunch). Falls back to `obsolete` for the remaining known reasons (the
 * work is demonstrably covered — a live/duplicate/already-clean session) and
 * escalates the two genuinely ambiguous guards (crash-loop, missing cwd) to
 * `needs-human` rather than guessing.
 */
function classifyCrashRecoverySkip(reason: string): { kind: DispositionKind; detail: string } | null {
  if (reason === 'task already relaunched in this recovery pass') return null;
  // The operator acknowledged or cancelled the task before recovery reached it: that transition
  // recorded its own receipt, which a recovery disposition must not overwrite (issue #4294).
  if (reason.startsWith(NOT_INTERRUPTED_REASON_PREFIX)) return null;
  // Parked for the operator (issue #4215): a human decides whether it resumes (issue #4294).
  if (reason === PARKED_FOR_OPERATOR_REASON) {
    return { kind: 'needs-human', detail: `needs-human: ${reason}; resumed at the deadline unless the operator decides first` };
  }
  if (isCrashLoopSkipReason(reason)) {
    return {
      kind: 'needs-human',
      detail: `needs-human: skipped by crash-loop protection (${reason}); repeated crashes need investigation before auto-resuming`,
    };
  }
  if (reason.startsWith('CWD does not exist')) {
    return {
      kind: 'needs-human',
      detail: `needs-human: crash-recovery could not resume — ${reason}`,
    };
  }
  return { kind: 'obsolete', detail: `obsolete-because: ${reason}` };
}

/**
 * Record what an interrupted-tasks decision did to the tasks a restart parked (issue #4294). At
 * park time their receipt says `unknown` and the ledger `needs-human`; once decided, a resumed or
 * restarted task is `relaunched` / `respawned`, and one left stopped is `abandoned`, with a ledger
 * entry saying why. A left-stopped task is stamped only while it is still exactly as parked: one
 * the operator reopened or cancelled meanwhile keeps what that transition recorded. Of the skipped
 * tasks (issue #4308): one skipped because a task with the same prompt is live is `superseded`, with
 * an `obsolete` ledger entry (stamped, like a left-stopped one, only while still as parked); one
 * that no longer exists has no receipt to patch and gets only an `obsolete` ledger entry, so its
 * parked `needs-human` entry is not the last word; one that changed since it was parked is left
 * alone, since that change recorded its own receipt. Batches the operator raised with
 * `kookr interrupted ask` were not parked by recovery and are not recorded here.
 */
export async function recordInterruptedDecisionDispositions(
  taskStore: TaskStore,
  batch: InterruptedBatch,
  dispositionLedgerPath: string | undefined,
): Promise<void> {
  if (batch.source !== 'restart' || !batch.decision) return;
  const { choice } = batch.decision;
  for (const outcome of batch.decision.outcomes) {
    const task = taskStore.getTask(outcome.taskId);
    const entry = batch.tasks.find((t) => t.taskId === outcome.taskId);
    if (!entry) continue;
    if (!task) {
      // Deleted before the decision reached it: no receipt is left to patch, but the ledger's
      // parked `needs-human` entry would otherwise stay the task's last word.
      if (outcome.outcome === 'skipped') {
        await appendDecisionLedgerEntry(dispositionLedgerPath, {
          schemaVersion: 'disposition-ledger.v1',
          taskId: outcome.taskId,
          disposition: 'obsolete',
          detail: 'obsolete-because: the task no longer exists (deleted before the interrupted-tasks decision)',
          incidentId: `interrupted-batch:${batch.id}`,
          source: 'interrupted-tasks',
          at: new Date().toISOString(),
        });
      }
      continue;
    }
    const unchanged = entry.parkedAs === undefined
      || (task.status === entry.parkedAs.status && task.sessions.length === entry.parkedAs.sessions);
    let workDisposition: TerminalWorkDisposition;
    let disposition: DispositionKind;
    let detail: string;
    if (outcome.outcome === 'resumed' || outcome.outcome === 'restarted') {
      // Stopped again since (a crash part-way through the decision, finished on the next start):
      // that boot's recovery recorded the task's new receipt, which this outcome must not overwrite.
      if (isTerminalStatus(task.status)) continue;
      workDisposition = 'relaunched';
      disposition = 'respawned';
      detail = `respawned-as: ${outcome.outcome === 'resumed' ? 'resumed conversation' : 'fresh launch'} after the interrupted-tasks decision (${choice})`;
    } else if (outcome.outcome === 'left_stopped' || outcome.outcome === 'failed') {
      if (!unchanged) continue;
      workDisposition = 'abandoned';
      disposition = outcome.outcome === 'left_stopped' && choice === 'leave' ? 'obsolete' : 'needs-human';
      detail = disposition === 'obsolete'
        ? 'obsolete-because: the operator chose to leave it stopped'
        : `needs-human: not resumed after the interrupted-tasks decision (${choice}): ${outcome.detail ?? outcome.outcome}`;
    } else if (outcome.outcome === 'skipped' && outcome.detail?.startsWith(LIVE_DUPLICATE_SKIP_DETAIL_PREFIX)) {
      if (!unchanged) continue;
      workDisposition = 'superseded';
      disposition = 'obsolete';
      detail = `obsolete-because: ${outcome.detail}`;
    } else {
      continue;
    }
    const recoveryCorrelationId = task.terminalReceipt?.recoveryCorrelationId;
    taskStore.recordRecoveryDisposition(task.id, { workDisposition });
    await appendDecisionLedgerEntry(dispositionLedgerPath, {
      schemaVersion: 'disposition-ledger.v1',
      taskId: task.id,
      disposition,
      detail,
      incidentId: recoveryCorrelationId ?? `interrupted-batch:${batch.id}`,
      source: 'interrupted-tasks',
      at: new Date().toISOString(),
    });
  }
}

/**
 * How the interrupted-tasks service words a task it skipped because a task with the same prompt is
 * already live (`InterruptedTasksService.apply`). The skip outcome carries no reason code, so the
 * recorder tells this case from the others by its detail; a boot wiring test pins the wording.
 */
const LIVE_DUPLICATE_SKIP_DETAIL_PREFIX = 'a task with the same prompt is already running or queued';

async function appendDecisionLedgerEntry(dispositionLedgerPath: string | undefined, entry: DispositionEntry): Promise<void> {
  if (!dispositionLedgerPath) return;
  try {
    await appendDispositionEntry(dispositionLedgerPath, entry);
  } catch (err) {
    console.error(`[disposition-ledger] failed to record the interrupted-tasks decision for task ${entry.taskId}:`, err);
  }
}

export async function promotePendingStartupTasks({
  taskStore,
  adapterRegistry,
  lifecycleDeps,
  broadcastToAll,
  serverCwd,
}: PromotePendingStartupTasksDeps): Promise<void> {
  const promoted = await promotePendingTasks({
    taskStore,
    adapterRegistry,
    lifecycleDeps,
    broadcastToAll,
    serverCwd,
  });

  if (promoted > 0) {
    console.log(`[startup] Promoted ${promoted} pending task(s) to active`);
  }
}
