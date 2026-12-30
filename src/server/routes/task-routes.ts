import { Hono, type Context } from 'hono';
import { emptyClaudeAccountRegistry } from '../../core/claude-accounts.js';
import { join } from 'node:path';
import { extractEmbeddedTaskName } from '../../core/task-naming.js';
import { saveTasks, serializeSnoozed } from '../../core/task-persistence.js';
import { normalizeAgentSelection } from '../../core/agent-types.js';
import { createSnapshotMessage } from '../use-cases/get-snapshot.js';
import { isTerminalStatus } from '../../core/task-status.js';
import {
  DEFAULT_MAX_COMPLETION_HOLD_MS,
  hasUnexpiredCompletionHold,
  isCompletionHoldActive,
  toCompletionHoldView,
} from '../../core/completion-hold.js';
import type { TaskCompletionHoldView } from '../../shared/contracts/completion-hold.js';
import { redactSecrets } from '../../core/redact-secrets.js';
import {
  AGENT_SIGNAL_KINDS,
  isAgentSignalKind,
  MAX_AGENT_SIGNAL_ID_LENGTH,
  MAX_AGENT_SIGNAL_NOTE_LENGTH,
  type PendingAgentSignal,
} from '../../shared/contracts/agent-signal.js';
import { TaskLifecycleCommands } from '../use-cases/task-lifecycle-commands.js';
import {
  launchTask,
  DrainModeError,
  isAgentBlacklistedError,
  isAgentNotLaunchableError,
  isAgentUnavailableError,
  isGrokAuthUnavailableError,
  isCwdValidationError,
  isEffortValidationError,
  isModelValidationError,
  isProfileValidationError,
  isClaudeAccountValidationError,
  isChromeValidationError,
  isHardCapValidationError,
  isLaunchWorktreeError,
  isModelTierValidationError,
  isPendingQueueFullError,
  isSpawnBurstLimitError,
  isHostLoadAdmissionError,
  isQuotaHeadroomAdmissionError,
  isIssueClaimHeldError,
  isIssueClaimRepoError,
} from '../launch-service.js';
import { MAX_IDEMPOTENCY_KEY_LENGTH } from '../../shared/contracts/launch.js';
import {
  evaluateDiskAdmission,
  evaluateTaskAdmission,
  readAdmissionControlConfigFromEnv,
  readDiskAdmissionConfigFromEnv,
} from '../task-admission.js';
import { LaunchPreflightError } from '../../core/launch-dependency-preflight.js';
import { LAUNCH_DEPENDENCIES, type LaunchDependency, type PlaybookScope } from '../../core/playbook.js';
import type { SessionInfo, Task, TaskStore, TokenUsage } from '../../core/tasks.js';
import { selectRecentManualPrompts } from '../../core/recent-manual-prompts.js';
import {
  RECENT_PROMPTS_DEFAULT_LIMIT,
  RECENT_PROMPTS_MAX_LIMIT,
} from '../../shared/contracts/recent-prompts.js';
import { canonicalizeCwd } from '../cwd.js';
import type { TaskStatus } from '../../core/task-status.js';
import type { TaskDependencyEdge, TaskMetadataIntent, TaskTerminalReceipt } from '../../shared/contracts/task.js';
import { projectTerminalReceipt } from '../../core/terminal-receipt.js';
import { normalizeTerminalWorktreeHealth } from '../../core/worktree-health.js';
import { readEvolutionRunProjection } from '../../core/evolution-summary.js';
import { isSharedTaskId } from '../../shared/contracts/contact-share.js';
import { MAX_BATCH_ABORT_TASKS } from '../../shared/contracts/messages.js';
import { CoordinatorSuppressionStore } from '../coordinator/suppression-store.js';
import { promotePendingTasks } from '../agent-lifecycle.js';
import { withLifecycleOverrides, withoutAutoRetry } from '../bootstrap/create-lifecycle-deps.js';
import type { TaskRouteDeps } from './shared.js';
import type { AttentionQueue } from '../../core/attention-queue.js';
import type { Watchdog } from '../../core/watchdog.js';
import { resolveTaskAttentionSignals } from '../task-attention-signals.js';
import { deriveStuckReason } from '../../core/stuck-reason.js';
import { recordWaitingOnInputOutcome, clearWaitingOnInputTracking } from '../../core/stuck-flag-precision.js';
import type { TaskStuckReason } from '../../shared/contracts/task-stuck-reason.js';
import {
  DEFAULT_STALE_COMPLETION_READY_THRESHOLD_MS,
  classifyCompletionReadyClosePolicy,
  listStaleCompletionReadyTasks,
} from '../../core/completion/index.js';
import {
  boundTailText,
  parseTailLinesQuery,
  TASK_TAIL_SCHEMA_VERSION,
} from '../../core/task-tail-store.js';
import { ACTOR_HEADER, resolveLifecycleActor } from '../actor-attribution.js';
import { isAuthorizedSupervisorRequest } from '../supervisor-auth.js';
import { ackAllStaleCompletionReadyTasks } from '../use-cases/ack-all-completion-ready.js';
import {
  migrateTasks,
  resolveMigratable,
  type MigrateScope,
  type MigrateTasksDeps,
} from '../use-cases/migrate-tasks.js';
import { filterLaunchableAgentTypes } from '../../adapters/grok-auth-availability.js';
import { excludeBlacklistedAgents, isAgentType, type AgentType } from '../../shared/contracts/agent-types.js';
import { isModelTier } from '../../shared/contracts/model-tier.js';
import { SUPERVISOR_AUTH_HEADER } from '../../shared/contracts/supervisor-actions.js';
import {
  evaluateLessonDecisionGate,
  hooksDirFromKookrDir,
  isLessonDecisionGateEnabled,
  resolveTaskLessonDecision,
} from '../../core/lesson-decision.js';
import {
  createGhMergedAtVerifier,
  isMergeRequiredGateEnabled,
  resolveMergeRequiredGate,
  shouldUseLiveMergeVerify,
} from '../../core/merge-required.js';
import { preparePlaybookLaunchWithMetadata, UndeclaredPlaybookParameterError } from '../use-cases/playbook-launch.js';
import { discoverApplicablePlaybooks } from '../use-cases/playbook-list.js';
import {
  readArchivedTasks,
  TASK_ARCHIVE_DIRNAME,
  type ReadArchivedTasksQuery,
} from '../use-cases/task-archive.js';
import {
  findTaskAnywhere,
  readLedgerMessages,
  readVendorTranscript,
  resolveSessionTranscriptPointer,
} from '../use-cases/transcript-read.js';
import { capMessagesKeepingTail, normalizeLedgerEvents, normalizeVendorLines } from '../../core/transcript-normalizer.js';
import { redactTranscriptText } from '../../core/redact-transcript-line.js';
import type { TranscriptMessage } from '../../shared/contracts/transcript.js';
import { readOpenCodeTaskTranscript } from '../../adapters/opencode-transcript.js';
import { resolveOpenCodeDataRoot } from '../../adapters/opencode-task-data.js';
import { readSnapshotMeta, readStoredTranscript } from '../use-cases/transcript-store.js';
import type { TranscriptResponse } from '../../shared/contracts/transcript.js';
import { parseJsonObject } from './shared.js';

const MAX_TASK_EDGE_COUNT = 64;
const MAX_TASK_EDGE_LENGTH = 240;

/** 401 response body for a supervisor-token-gated route with a missing/wrong bearer token. */
const LIVE_TRANSCRIPT_MAX_BYTES = 2_000_000;

/** Redact secrets from live (vendor/ledger) messages, then keep the most recent within budget. */
function prepareLiveMessages(messages: TranscriptMessage[]): TranscriptMessage[] {
  const redacted = messages.map((m): TranscriptMessage => {
    switch (m.kind) {
      case 'text':
        return { ...m, text: redactTranscriptText(m.text) };
      case 'tool_result':
        return { ...m, text: redactTranscriptText(m.text) };
      case 'tool_call':
        return m.input !== undefined ? { ...m, input: redactTranscriptText(m.input) } : m;
      case 'truncation_marker':
        return m;
    }
  });
  return capMessagesKeepingTail(redacted, LIVE_TRANSCRIPT_MAX_BYTES);
}

function supervisorUnauthorizedResponse(c: Context) {
  c.header('WWW-Authenticate', 'Bearer');
  return c.json({ error: 'supervisor-unauthorized' }, 401);
}

/**
 * The task-lifecycle commands the task routes run (`POST /api/tasks/:id/complete`, delete, reopen,
 * batch abort), built from the routes' own dependencies. Exported so the server builds one instance
 * and hands it to every caller that completes a task over HTTP: the routes, and Lucy's close action
 * once the operator has confirmed its card.
 */
export function createTaskRouteLifecycleCommands(deps: TaskRouteDeps): TaskLifecycleCommands {
  const { taskStore, monitor, adapter, hookWatcher, watchdog, broadcastToAll, serverCwd, hookIngestion } = deps;
  const auditLogPath = deps.kookrDir ? join(deps.kookrDir, 'audit.jsonl') : undefined;
  return new TaskLifecycleCommands({
    taskStore,
    monitor,
    interactionLog: deps.interactionLog,
    scheduleService: deps.scheduleService,
    broadcastToAll,
    activityMetaProvider: hookIngestion,
    auditLogPath,
    // Read lazily: the server wires the loader after the routes are built.
    loadClaudeAccounts: () => (deps.launchServiceDeps?.loadClaudeAccounts ?? emptyClaudeAccountRegistry)(),
    // A REST cancel of a looped task stops the loop too, as the WS path does.
    ...(deps.ralphLoopService ? { ralphLoopService: deps.ralphLoopService } : {}),
    getLifecycleDeps: () => (deps.lifecycleDeps
      // A manual/UI complete keeps the provider_transient reclassification but
      // gets no auto-retry (issue #1712): an operator is present.
      ? withLifecycleOverrides(withoutAutoRetry(deps.lifecycleDeps), {
          activityLedger: deps.activityLedger,
          hookIngestion: deps.hookIngestion,
        })
      // Minimal fallback for route unit tests; production passes lifecycleDeps.
      : {
          adapter,
          monitor,
          taskStore,
          getCleanupWorktreeOnComplete: deps.getCleanupWorktreeOnComplete,
          hookWatcher,
          watchdog,
          // Silent-failure integrity (issue #1712): audit a would-be completion
          // that reclassifies to `provider_transient`. A manual/UI complete keeps
          // the reclassification (never `completed`) but no auto-retry — an operator
          // is present, so retry/alert hooks are deliberately left unwired here.
          ...(auditLogPath ? { auditLogPath } : {}),
          ...(deps.issueClaimRegistry ? { issueClaimRegistry: deps.issueClaimRegistry } : {}),
          ...(deps.onTaskOutcome ? { onTaskOutcome: deps.onTaskOutcome } : {}),
          ...(deps.taskTailStore ? { taskTailStore: deps.taskTailStore } : {}),
          ...(deps.githubStateStore ? { githubStateStore: deps.githubStateStore } : {}),
          shadowRegistry: deps.shadowRegistry,
          suppressionTracker: deps.suppressionTracker,
          tokenTracker: deps.tokenTracker,
          queue: deps.queue,
          interactionLog: deps.interactionLog,
          activityLedger: deps.activityLedger,
          hookIngestion: deps.hookIngestion,
        }),
    tryPromotePending: async (opts) => {
      const launchDeps = deps.launchServiceDeps;
      if (!launchDeps?.adapterRegistry || !launchDeps.lifecycleDeps) return;
      await promotePendingTasks({
        taskStore,
        adapterRegistry: launchDeps.adapterRegistry,
        lifecycleDeps: launchDeps.lifecycleDeps,
        broadcastToAll,
        serverCwd,
        getMaxActiveTasks: launchDeps.getMaxActiveTasks,
        ...(opts?.firstTaskId ? { firstTaskId: opts.firstTaskId } : {}),
      });
    },
  });
}

export function registerTaskRoutes(app: Hono, deps: TaskRouteDeps): void {
  const { taskStore, monitor, adapter, hookWatcher, watchdog, broadcastToAll, serverCwd, hookIngestion } = deps;
  // Load-based admission gates for POST /api/tasks (issue #1590 event-loop,
  // issues #1992/#2926 data-directory byte/inode capacity). Read env once at registration
  // (env config, like the operational-alert thresholds), unless a config was
  // threaded explicitly (tests).
  const admissionControlConfig = deps.admissionControlConfig ?? readAdmissionControlConfigFromEnv();
  const diskAdmissionConfig = deps.diskAdmissionConfig ?? readDiskAdmissionConfigFromEnv();
  const coordinatorSuppressions = deps.coordinatorSuppressions ?? new CoordinatorSuppressionStore(deps.kookrDir ?? serverCwd);
  const auditLogPath = deps.kookrDir ? join(deps.kookrDir, 'audit.jsonl') : undefined;
  /** Resolve the `X-Kookr-Actor` header into an attributed audit-row actor (issue #1526 Phase B). */
  const actorFromRequest = (c: Context) => resolveLifecycleActor('api', c.req.header(ACTOR_HEADER));
  const getMaxHoldMs = () => deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
  // One instance for the routes; built ahead and passed in when another caller (Lucy's close action) shares it.
  const lifecycleCommands = deps.lifecycleCommands ?? createTaskRouteLifecycleCommands(deps);

  function broadcastSnapshotWithCoordinator(): void {
    broadcastToAll(createSnapshotMessage({
      monitor,
      serverCwd,
      activityMetaProvider: hookIngestion,
      coordinator: { taskStore, auditTailProvider: hookIngestion, suppressions: coordinatorSuppressions },
      relationTaskStore: taskStore,
      getLongRunningJobReclaimCapMs: deps.getLongRunningJobReclaimCapMs,
    }));
  }

  // Additive compact list projection (issue: compact GET /api/tasks). Dashboards
  // and pollers list hundreds of historical tasks but only need list-row fields;
  // the default full view ships every task's multi-KB `prompt`/`userPrompt`, which
  // on prod totalled ~8.7 MB for ~213 tasks. `?view=compact` omits those heavy
  // bodies (prompt, userPrompt, criteria, launchNote, completionDigest,
  // launchHealthSummary) while keeping the id/status/session-health/token/timeline
  // fields a list needs. The full detail — including prompt — stays available via
  // GET /api/tasks/:id. Default remains the full list for backward compatibility.
  //
  // Optional list filters + pagination (issue #1526 Phase C / C2 payload diet):
  // `status=<TaskStatus>`, `since=<ISO date>` (updatedAt >= since), `limit`,
  // `offset`. All additive: with none of them present the response is
  // byte-identical to the historical full listing (Lucy and the CLI consume it
  // unpaginated). When `limit`/`offset` are present, the pre-slice match count
  // is exposed via the `X-Total-Count` response header so pagers can render
  // page controls without a second request.
  app.get('/api/tasks', (c) => {
    const attentionDeps = {
      queue: deps.queue,
      watchdog: deps.watchdog,
      monitor: deps.monitor,
      getLongRunningJobReclaimCapMs: deps.getLongRunningJobReclaimCapMs,
    };
    const listQuery = parseTaskListQuery({
      limit: c.req.query('limit'),
      offset: c.req.query('offset'),
      status: c.req.query('status'),
      since: c.req.query('since'),
    });
    if (listQuery instanceof Error) return c.json({ error: listQuery.message }, 400);
    const paginated = listQuery.limit !== undefined || listQuery.offset !== undefined;

    const selectTasks = (): Task[] => {
      const filtered = filterTaskList(taskStore.listTasks(), listQuery);
      if (paginated) c.header('X-Total-Count', String(filtered.length));
      return sliceTaskList(filtered, listQuery);
    };

    const maxHoldMs = getMaxHoldMs();
    if (c.req.query('view') === 'compact' || c.req.query('compact') === 'true') {
      const now = Date.now();
      const compact = selectTasks()
        .map((t) => toCompactApiTask(t, taskStore, maxHoldMs))
        .map((t) => attachStuckReason(t, attentionDeps, now));
      if (!deps.suppressionTracker) return c.json(compact);
      const tracker = deps.suppressionTracker;
      return c.json(compact.map((t) => withSuppressionFlag(t, tracker)));
    }
    const now = Date.now();
    const tasks = selectTasks()
      .map((t) => normalizeTaskForApi(t, maxHoldMs))
      .map((t) => attachAggregateTokenUsage(t, taskStore))
      .map((t) => attachStuckReason(t, attentionDeps, now));
    if (!deps.suppressionTracker) return c.json(tasks);
    const tracker = deps.suppressionTracker;
    return c.json(tasks.map((t) => withSuppressionFlag(t, tracker)));
  });

  app.get('/api/tasks/completion-ready/stale', (c) => {
    const thresholdMs = parseThresholdMs(c.req.query('thresholdMs'));
    if (thresholdMs instanceof Error) return c.json({ error: thresholdMs.message }, 400);

    const generatedAt = new Date();
    const ttlMs = deps.getCompletionReadyTtlMs?.();
    // `closeReason` (issue #1526 Phase A) is additive under the existing
    // schemaVersion below — only present when canAutoClose is true, so an
    // older client that doesn't know the field simply ignores it.
    const tasks = listStaleCompletionReadyTasks(taskStore.listTasks(), { now: generatedAt, thresholdMs, ttlMs })
      .map((entry) => ({
        task: normalizeTaskForApi(entry.task, getMaxHoldMs()),
        signal: entry.signal,
        ageMs: entry.ageMs,
        canAutoClose: entry.canAutoClose,
        ...(entry.manualActionRequiredReason ? { manualActionRequiredReason: entry.manualActionRequiredReason } : {}),
        ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
      }));
    return c.json({
      schemaVersion: 'stale-completion-ready-tasks.v1',
      generatedAt: generatedAt.toISOString(),
      thresholdMs,
      count: tasks.length,
      tasks,
    });
  });

  // Cross-agent migration preview (RFC: rfc-cross-agent-task-migration).
  // Registered BEFORE `/api/tasks/:id` so the static `migratable` segment is not
  // captured by the `:id` param route. `buildMigrateDeps` is defined lower in
  // this function; the handler only calls it at request time, after
  // registration completes, so the reference resolves.
  app.get('/api/tasks/migratable', async (c) => {
    const targetRaw = c.req.query('targetAgent');
    if (!targetRaw || !isAgentType(targetRaw)) {
      return c.json({ error: 'targetAgent query param is required and must be a known agent type' }, 400);
    }
    const fromRaw = c.req.query('fromAgent');
    const fromAgent: AgentType | undefined = fromRaw && isAgentType(fromRaw) ? fromRaw : undefined;
    const includeCancelled = c.req.query('includeCancelled') === 'true';
    const onlyIsolated = c.req.query('onlyIsolated') === 'true';
    // Optional ids-scoped preview: `?taskIds=a,b,c` mirrors the POST `ids` scope
    // (explicit selection opts in to cancelled tasks) and avoids classifying the
    // whole store. Absent → the `all` listing filtered by fromAgent.
    const idsRaw = c.req.query('taskIds');
    const taskIds = idsRaw
      ? idsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const { eligible, blocked } = await resolveMigratable(
      buildMigrateDeps(),
      targetRaw,
      taskIds
        ? { taskIds, includeCancelled: true, onlyIsolated }
        : { fromAgent, includeCancelled, onlyIsolated },
    );
    const candidates = [
      ...eligible.map((e) => ({
        taskId: e.task.id,
        name: e.task.name ?? null,
        cwd: e.cwd,
        fromAgent: e.task.agentType,
        status: e.task.status,
        eligible: true,
        worktreeShared: e.worktreeShared,
      })),
      ...blocked
        .filter((b) => b.reason !== 'not_found')
        .map((b) => ({
          taskId: b.taskId,
          eligible: false,
          reason: b.reason,
          worktreeShared: b.worktreeShared ?? null,
        })),
    ];
    return c.json({ targetAgent: targetRaw, candidates });
  });

  // Durable terminal-task archive read path (issue #2765). Pages archived
  // terminal records older than the bounded daily/predelete snapshot window,
  // by time (`before=<ISO|epoch-ms>`) and/or opaque `cursor`, WITHOUT hydrating
  // the live task store. Registered BEFORE `/api/tasks/:id` so the static
  // `archive` segment is not captured by the `:id` param route.
  app.get('/api/tasks/archive', async (c) => {
    // No data dir wired (minimal / test wirings): the archive lives on disk
    // under <kookrDir>/task-archive, so with no dir there is nothing to read —
    // return an empty page rather than 500.
    if (!deps.kookrDir) {
      return c.json({ schemaVersion: 'task-archive.v1', records: [], count: 0 });
    }
    const query = parseArchiveQuery({
      limit: c.req.query('limit'),
      before: c.req.query('before'),
      cursor: c.req.query('cursor'),
    });
    if (query instanceof Error) return c.json({ error: query.message }, 400);

    const archiveDir = join(deps.kookrDir, TASK_ARCHIVE_DIRNAME);
    const result = await readArchivedTasks(archiveDir, query);
    // Isolate per-record normalization: a single corrupt-but-parseable record
    // (e.g. a schema-drifted task that makes normalizeTaskForApi throw) must
    // never 500 the whole page — skip and count it, keeping the good records
    // (the module's "a read never throws" corruption-tolerance contract).
    const records: Array<{ archivedAt: string; lastActivityMs: number; task: ApiTask }> = [];
    let skippedRecords = 0;
    for (const r of result.records) {
      try {
        records.push({
          archivedAt: r.archivedAt,
          lastActivityMs: r.lastActivityMs,
          task: normalizeTaskForApi(r.task, getMaxHoldMs()),
        });
      } catch (err) {
        skippedRecords += 1;
        console.warn(`[task-archive] skipping unprojectable record ${r.task.id}:`, err);
      }
    }
    const skippedCorrupt = result.skippedLines + skippedRecords;
    return c.json({
      schemaVersion: 'task-archive.v1',
      count: records.length,
      records,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      ...(skippedCorrupt > 0 ? { skippedCorruptLines: skippedCorrupt } : {}),
    });
  });

  // Recall of recent *manual-launch* prompts for the Launch dialog's picker
  // (RFC: rfc-launch-prompt-recall). MUST be registered BEFORE `/api/tasks/:id`
  // below — Hono matches in registration order, and after `:id` this literal
  // path would be captured as a task id. The recent-prompts route test asserts
  // it is not shadowed.
  //
  // Read-only projection: the live store (non-cloning `viewTasks()` — the pure
  // projection never mutates or retains task refs) unioned with a bounded page
  // of the durable archive (#2765), so recall survives the 1-day live-store
  // prune. Prompt bodies are the same ones the same-origin dashboard already
  // obtains via `GET /api/tasks?view=full`.
  app.get('/api/tasks/recent-prompts', async (c) => {
    const rawLimit = c.req.query('limit');
    let limit = RECENT_PROMPTS_DEFAULT_LIMIT;
    if (rawLimit !== undefined && /^\d+$/.test(rawLimit)) {
      limit = Math.min(Math.max(Number(rawLimit), 1), RECENT_PROMPTS_MAX_LIMIT);
    }
    const rawCwd = c.req.query('cwd');
    // Trim before canonicalization: realpathSync fails on a whitespace-padded
    // path and pathResolve would then resolve it relative to process.cwd(),
    // silently defeating every cwd match.
    const cwd = rawCwd && rawCwd.trim() ? rawCwd.trim() : undefined;

    // Live tasks via the non-cloning read (read-only contract; projection copies
    // only the ≤50 returned strings).
    const live: readonly Task[] = taskStore.viewTasks();

    // Bounded archive page (newest-first). Absent when no data dir is wired
    // (minimal/test), mirroring the `/api/tasks/archive` route.
    let archived: Task[] = [];
    if (deps.kookrDir) {
      try {
        const archiveDir = join(deps.kookrDir, TASK_ARCHIVE_DIRNAME);
        const page = await readArchivedTasks(archiveDir, { limit: 500 });
        archived = page.records.map((r) => r.task);
      } catch {
        // A read never throwing is the archive module's contract; on any
        // unexpected failure recall degrades to the live store rather than 500.
        archived = [];
      }
    }

    // Canonicalize each distinct cwd at most once — `canonicalizeCwd` hits the
    // filesystem (realpath), so memoize across the (few) distinct directories in
    // the store rather than calling it per task.
    const cwdCache = new Map<string, string>();
    const normalizeCwd = (value: string): string => {
      const cached = cwdCache.get(value);
      if (cached !== undefined) return cached;
      const resolved = canonicalizeCwd(value);
      cwdCache.set(value, resolved);
      return resolved;
    };

    const entries = selectRecentManualPrompts([...live, ...archived], {
      ...(cwd !== undefined ? { cwd } : {}),
      limit,
      normalizeCwd,
    });
    return c.json(entries);
  });

  // Read-only task conversation viewer (RFC durable-transcript-capture, Phase 1).
  // Vendor transcript -> hook ledger -> unavailable. A pruned task is still
  // reachable via the archive. Never mutates the task store. Registered BEFORE
  // `/api/tasks/:id` alongside the other static-suffix reads.
  app.get('/api/tasks/:id/transcript', async (c) => {
    const taskId = c.req.param('id');
    const requested = c.req.query('sessionId') || undefined;
    const archiveDir = deps.kookrDir ? join(deps.kookrDir, TASK_ARCHIVE_DIRNAME) : undefined;
    const task = await findTaskAnywhere(deps.taskStore, archiveDir, taskId);
    if (!task) {
      const body: TranscriptResponse = { taskId, unavailable: { reason: 'not_found' } };
      return c.json(body, 404);
    }
    const sessions = task.sessions ?? [];
    const session = requested
      ? sessions.find((s) => s.tmuxSession === requested || s.claudeSessionId === requested)
      : [...sessions].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    if (!session) {
      const body: TranscriptResponse = {
        taskId,
        ...(requested ? { sessionId: requested } : {}),
        unavailable: { reason: requested ? 'not_found' : 'vendor_never_persisted' },
      };
      return c.json(body, requested ? 404 : 200);
    }
    const sessionId = session.tmuxSession;
    const transcriptsDir = deps.kookrDir ? join(deps.kookrDir, 'transcripts') : undefined;
    if (transcriptsDir && c.req.query('meta')) {
      // Read-only operator inspection of the durable snapshot sidecar.
      const meta = (await readSnapshotMeta(transcriptsDir, taskId, sessionId)) ?? null;
      return c.json({ taskId, sessionId, meta });
    }
    if (transcriptsDir) {
      // Prefer the durable (redacted, tool-results-omitted) snapshot; it survives vendor-file loss.
      const stored = await readStoredTranscript(transcriptsDir, taskId, sessionId);
      if (stored) {
        const body: TranscriptResponse = { taskId, sessionId, source: 'stored', messages: stored };
        return c.json(body);
      }
    }
    const hooksDir = deps.kookrDir ? join(deps.kookrDir, 'hooks') : undefined;
    if (hooksDir && session.agentType === 'opencode') {
      // opencode keeps its conversation only in the per-task sqlite DB (no vendor JSONL); the hook
      // ledger has no assistant text, so read the DB first and fall through when it yields nothing.
      const dbMessages = await readOpenCodeTaskTranscript(
        resolveOpenCodeDataRoot(process.env, hooksDir),
        taskId,
        session.claudeSessionId,
      );
      if (dbMessages) {
        const body: TranscriptResponse = { taskId, sessionId, source: 'vendor', messages: prepareLiveMessages(dbMessages) };
        return c.json(body);
      }
    }
    if (hooksDir) {
      const pointer = await resolveSessionTranscriptPointer(hooksDir, sessionId);
      const transcriptPath = pointer.transcriptPath ?? session.transcriptPath;
      const lines = transcriptPath ? await readVendorTranscript(transcriptPath) : undefined;
      if (lines) {
        const body: TranscriptResponse = { taskId, sessionId, source: 'vendor', messages: prepareLiveMessages(normalizeVendorLines(lines)) };
        return c.json(body);
      }
      const messages = prepareLiveMessages(normalizeLedgerEvents(await readLedgerMessages(hooksDir, sessionId)));
      if (messages.length > 0) {
        const body: TranscriptResponse = { taskId, sessionId, source: 'ledger', messages };
        return c.json(body);
      }
    }
    const reason = session.agentType !== 'claude-code'
      ? 'unsupported_provider'
      : !deps.taskStore.getTask(taskId) ? 'aged_out' : 'vendor_never_persisted';
    const body: TranscriptResponse = { taskId, sessionId, unavailable: { reason } };
    return c.json(body);
  });

  app.get('/api/tasks/:id', (c) => {
    const id = c.req.param('id');
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const normalized = attachStuckReason(
      attachAggregateTokenUsage(normalizeTaskForApi(task, getMaxHoldMs()), taskStore),
      {
        queue: deps.queue,
        watchdog: deps.watchdog,
        monitor: deps.monitor,
        getLongRunningJobReclaimCapMs: deps.getLongRunningJobReclaimCapMs,
      },
      Date.now(),
    );
    if (!deps.suppressionTracker) return c.json(normalized);
    return c.json(withSuppressionFlag(normalized, deps.suppressionTracker));
  });

  /**
   * Bounded terminal tail for a task — live ring when in progress, durable
   * persisted tail after completion (rfc-task-tail-retrieval).
   */
  app.get('/api/tasks/:id/tail', async (c) => {
    const id = c.req.param('id');
    const linesOrErr = parseTailLinesQuery(c.req.query('lines'));
    if (linesOrErr instanceof Error) return c.json({ error: linesOrErr.message }, 400);

    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const liveSession = [...task.sessions]
      .reverse()
      .find((s) => s.lastStatus !== 'completed' && s.lastStatus !== 'aborted');

    if (liveSession && typeof adapter.captureDisplay === 'function') {
      try {
        const raw = await adapter.captureDisplay(liveSession.tmuxSession);
        const bound = boundTailText(raw, linesOrErr);
        return c.json({
          schemaVersion: TASK_TAIL_SCHEMA_VERSION,
          taskId: task.id,
          sessionId: liveSession.tmuxSession,
          taskStatus: task.status,
          source: 'live' as const,
          capturedAt: new Date().toISOString(),
          linesRequested: linesOrErr,
          totalLines: bound.totalLines,
          shownLines: bound.shownLines,
          text: bound.text,
          truncated: false,
        });
      } catch (err) {
        // Fall through to persisted tail when live capture fails (e.g. race
        // with session teardown).
        console.warn(
          `[task-tail] live capture failed for ${liveSession.tmuxSession}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    const stored = deps.taskTailStore
      ? await deps.taskTailStore.getByTaskId(task.id)
      : null;
    if (!stored) {
      const reason = isTerminalStatus(task.status)
        ? 'No persisted terminal tail for this task (never captured, expired, or retention disabled)'
        : 'No live session output and no persisted terminal tail';
      return c.json({ error: reason, taskId: task.id }, 404);
    }

    const bound = boundTailText(stored.text, linesOrErr);
    return c.json({
      schemaVersion: TASK_TAIL_SCHEMA_VERSION,
      taskId: task.id,
      sessionId: stored.sessionId,
      taskStatus: task.status,
      source: 'persisted' as const,
      capturedAt: stored.capturedAt,
      retentionExpiresAt: deps.taskTailStore!.retentionExpiresAt(stored.capturedAt),
      linesRequested: linesOrErr,
      totalLines: bound.totalLines,
      shownLines: bound.shownLines,
      text: bound.text,
      truncated: stored.truncated,
    });
  });

  app.get('/api/tasks/:id/evolution', async (c) => {
    const id = c.req.param('id');
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      return c.json(await readEvolutionRunProjection(task.cwd));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.patch('/api/tasks/:id/name', async (c) => {
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const body = (await parseJsonObject(c)) as { name?: unknown } | null;
    if (!body) return c.json({ error: 'invalid JSON body' }, 400);
    if (typeof body.name !== 'string') {
      return c.json({ error: 'name is required and must be a string' }, 400);
    }

    const updated = taskStore.renameTask(id, body.name);
    broadcastToAll(createSnapshotMessage({ monitor, serverCwd, activityMetaProvider: hookIngestion, relationTaskStore: taskStore }));
    return c.json({ ok: true, task: updated });
  });

  app.patch('/api/tasks/:id/edges', async (c) => {
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const body = (await parseJsonObject(c)) as { blocks?: unknown; blocked_by?: unknown } | null;
    if (!body) return c.json({ error: 'invalid JSON body' }, 400);

    const patch: { blocks?: TaskDependencyEdge[]; blocked_by?: TaskDependencyEdge[] } = {};
    try {
      if (body.blocks !== undefined) patch.blocks = normalizeTaskEdges(body.blocks, 'blocks');
      if (body.blocked_by !== undefined) patch.blocked_by = normalizeTaskEdges(body.blocked_by, 'blocked_by');
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    if (patch.blocks === undefined && patch.blocked_by === undefined) {
      return c.json({ error: 'at least one of blocks or blocked_by is required' }, 400);
    }

    const updated = taskStore.setTaskEdges(id, patch);
    if (deps.taskStateSaveScheduler) {
      deps.taskStateSaveScheduler.requestSave('task_edges_mutation');
    } else if (deps.tasksFile) {
      const snoozes = deps.queue ? serializeSnoozed(deps.queue, taskStore) : undefined;
      const suppressionState = deps.suppressionTracker?.export();
      const backoffState = deps.monitor?.exportBackoffState?.();
      await saveTasks(
        taskStore.getAllTasks(),
        deps.tasksFile,
        taskStore.getLifetimeSpendUsd(),
        snoozes,
        suppressionState,
        taskStore.listRelations(),
        backoffState,
      );
    }
    broadcastSnapshotWithCoordinator();
    return c.json({ ok: true, task: updated });
  });

  // Named so the ready queue (issue #3933) can run the very same handler
  // in-process; see `readyQueueDispatcher` below.
  const createTaskHandler = async (c: Context) => {
    // Load-based admission (issue #1590 / #1992): shed the request BEFORE
    // parsing the body or touching the launch path, so a saturated event loop
    // or critical data-directory filesystem capacity fast-fails with 503 +
    // Retry-After in ≤2s instead of hanging into a client timeout / ENOSPC.
    // Reuses the already-sampled health snapshot (no second monitors); event-
    // loop fails open when the signal is missing; disk fails closed once the
    // sustain tracker (or a single-sample breach without a tracker) trips.
    const latestResourceStatus = deps.getLatestResourceStatus?.() ?? null;
    const admission = evaluateTaskAdmission({
      config: admissionControlConfig,
      eventLoopDelayP95Ms: latestResourceStatus?.server.eventLoopDelayP95Ms ?? null,
    });
    if (!admission.admit) {
      c.header('Retry-After', String(admission.rejection.retryAfterSeconds));
      return c.json(admission.rejection, 503);
    }
    // Disk-critical admission (issues #1992 and #2926). Observe the latest sample when a
    // tracker is wired so concurrent POSTs still advance the sustain window
    // even if the resource-status callback was not yet attached (tests); in
    // production the tracker is also fed on every resource tick. Host /
    // dataDirectory may be absent on partial test stubs — treat as no sample.
    const dataDirectory = latestResourceStatus?.host?.dataDirectory;
    const diskSample = dataDirectory
      ? {
          diskFreePercent: dataDirectory.diskFreePercent,
          diskFreeBytes: dataDirectory.diskFreeBytes,
          diskFreeInodes: dataDirectory.diskFreeInodes,
          diskTotalInodes: dataDirectory.diskTotalInodes,
          path: dataDirectory.path,
          sampledAt: latestResourceStatus?.sampledAt,
        }
      : null;
    if (diskSample && deps.diskAdmissionTracker) {
      deps.diskAdmissionTracker.observe(diskSample, diskAdmissionConfig);
    }
    const diskAdmission = evaluateDiskAdmission({
      config: diskAdmissionConfig,
      sample: diskSample,
      ...(deps.diskAdmissionTracker
        ? {
            critical: deps.diskAdmissionTracker.isCritical(),
            pressureCause: deps.diskAdmissionTracker.getPressureCause(),
          }
        : {}),
    });
    if (!diskAdmission.admit) {
      c.header('Retry-After', String(diskAdmission.rejection.retryAfterSeconds));
      return c.json(diskAdmission.rejection, 503);
    }
    try {
      const parsedBody = await parseJsonObject(c);
      if (!parsedBody) return c.json({ error: 'invalid JSON body' }, 400);
      const body = parsedBody as {
        prompt?: string;
        cwd?: string;
        criteria?: string;
        parentTaskId?: string;
        agentType?: string;
        effort?: unknown;
        model?: unknown;
        profile?: unknown;
        claudeAccount?: unknown;
        chrome?: unknown;
        issue?: unknown;
        modelTier?: unknown;
        disableDedup?: unknown;
        metadata?: unknown;
        dependencies?: unknown;
        autoCloseOnSignal?: unknown;
        unattended?: unknown;
        hardCapUsd?: unknown;
        newWorktree?: unknown;
        idempotencyKey?: unknown;
        claimIssue?: unknown;
        claimIssues?: unknown;
        playbook?: unknown;
      };

      // #3644: a playbook launch may omit the prompt — a playbook without a
      // `prompt` parameter is launched from its parameterValues alone.
      if (body.playbook === undefined || body.prompt !== undefined) {
        if (!body.prompt || typeof body.prompt !== 'string') {
          return c.json({ error: 'prompt is required and must be a string' }, 400);
        }
      }
      if (!body.cwd || typeof body.cwd !== 'string') {
        return c.json({ error: 'cwd is required and must be a string' }, 400);
      }
      if (body.modelTier !== undefined && !isModelTier(body.modelTier)) {
        return c.json({ error: 'modelTier must be one of: small', code: 'invalid_model_tier' }, 400);
      }
      if (body.modelTier !== undefined && (body.model !== undefined || body.effort !== undefined)) {
        return c.json({ error: 'modelTier cannot be combined with model or effort pins', code: 'model_tier_conflict' }, 400);
      }
      let playbookWrapper: {
        path: string;
        scope?: PlaybookScope;
        parameterValues: Record<string, string>;
      } | undefined;
      if (body.playbook !== undefined) {
        if (typeof body.playbook !== 'object' || body.playbook === null || Array.isArray(body.playbook)) {
          return c.json({ error: 'playbook must be an object with path and optional scope' }, 400);
        }
        const raw = body.playbook as { path?: unknown; scope?: unknown; parameterValues?: unknown };
        if (typeof raw.path !== 'string' || raw.path.trim().length === 0) {
          return c.json({ error: 'playbook.path must be a non-empty string' }, 400);
        }
        if (raw.scope !== undefined && raw.scope !== 'project' && raw.scope !== 'user' && raw.scope !== 'plugin') {
          return c.json({ error: 'playbook.scope must be project, user, or plugin' }, 400);
        }
        const parameterValues = parsePlaybookParameterValues(raw.parameterValues);
        if (parameterValues instanceof Error) {
          return c.json({ error: parameterValues.message }, 400);
        }
        playbookWrapper = {
          path: raw.path.trim(),
          ...(raw.scope === undefined ? {} : { scope: raw.scope }),
          parameterValues,
        };
      }
      if (body.parentTaskId !== undefined) {
        if (typeof body.parentTaskId !== 'string') {
          return c.json({ error: 'parentTaskId must be a string' }, 400);
        }
        if (!taskStore.getTask(body.parentTaskId)) {
          return c.json({ error: `Parent task not found: ${body.parentTaskId}` }, 404);
        }
      }
      if (body.disableDedup !== undefined && typeof body.disableDedup !== 'boolean') {
        return c.json({ error: 'disableDedup must be a boolean' }, 400);
      }
      const metadataIntent = parseTaskMetadataIntent(body.metadata);
      if (metadataIntent instanceof Error) {
        return c.json({ error: metadataIntent.message }, 400);
      }
      if (body.disableDedup === true && metadataIntent !== 'keep_as_duplicate') {
        return c.json({ error: 'disableDedup requires metadata.intent "keep_as_duplicate"' }, 400);
      }
      if (metadataIntent === 'keep_as_duplicate' && body.disableDedup !== true) {
        return c.json({ error: 'metadata.intent "keep_as_duplicate" requires disableDedup true' }, 400);
      }
      // #681 / #1518: shape check only. The agent-specific allowed-set check
      // runs in launchTask after round-robin resolution and surfaces as a 400
      // via EffortValidationError / ModelValidationError (mapped below).
      if (body.issue !== undefined && (typeof body.issue !== 'number' || !Number.isSafeInteger(body.issue) || body.issue <= 0)) {
        return c.json({ error: 'issue must be a positive safe integer (<= 9007199254740991)', code: 'invalid_issue' }, 400);
      }
      if (body.effort !== undefined && typeof body.effort !== 'string') {
        return c.json({ error: 'effort must be a string' }, 400);
      }
      if (body.profile !== undefined && (typeof body.profile !== 'string' || body.profile.trim() === '')) {
        return c.json({ error: 'profile must be a non-empty string', code: 'invalid_profile' }, 400);
      }
      if (body.claudeAccount !== undefined && (typeof body.claudeAccount !== 'string' || body.claudeAccount.trim() === '')) {
        return c.json({ error: 'claudeAccount must be a non-empty string', code: 'invalid_claude_account' }, 400);
      }
      if (body.chrome !== undefined && typeof body.chrome !== 'boolean') {
        return c.json({ error: 'chrome must be a boolean', code: 'invalid_chrome' }, 400);
      }
      if (body.model !== undefined && typeof body.model !== 'string') {
        return c.json({ error: 'model must be a string' }, 400);
      }
      if (body.autoCloseOnSignal !== undefined && typeof body.autoCloseOnSignal !== 'boolean') {
        return c.json({ error: 'autoCloseOnSignal must be a boolean' }, 400);
      }
      if (body.unattended !== undefined && typeof body.unattended !== 'boolean') {
        return c.json({ error: 'unattended must be a boolean' }, 400);
      }
      if (body.hardCapUsd !== undefined && (typeof body.hardCapUsd !== 'number' || !Number.isFinite(body.hardCapUsd) || body.hardCapUsd <= 0)) {
        return c.json({ error: 'hardCapUsd must be a positive finite number', code: 'invalid_hard_cap' }, 400);
      }
      if (body.newWorktree !== undefined && typeof body.newWorktree !== 'boolean') {
        return c.json({ error: 'newWorktree must be a boolean', code: 'invalid_new_worktree' }, 400);
      }
      // issue #1526 Phase B: bounded, opaque idempotency key. Validated here
      // (shape only); reserve/replay semantics live in launchTask's wrapper.
      if (body.idempotencyKey !== undefined) {
        if (typeof body.idempotencyKey !== 'string' || body.idempotencyKey.length === 0) {
          return c.json({ error: 'idempotencyKey must be a non-empty string' }, 400);
        }
        if (body.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
          return c.json({ error: `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters` }, 400);
        }
      }
      // RFC PR 1b + unified-issue-delivery Follow-up B: optional hot-path
      // single or multi-issue claim. Mutually exclusive. Shape only here; CAS
      // lives in launchTask. Flag-off is a no-op server-side (R7).
      if (body.claimIssue !== undefined && body.claimIssues !== undefined) {
        return c.json({ error: 'claimIssue and claimIssues are mutually exclusive' }, 400);
      }
      let claimIssue: { number: number; repo?: string } | undefined;
      if (body.claimIssue !== undefined) {
        if (typeof body.claimIssue !== 'object' || body.claimIssue === null || Array.isArray(body.claimIssue)) {
          return c.json({ error: 'claimIssue must be an object with number' }, 400);
        }
        const rawClaim = body.claimIssue as { number?: unknown; repo?: unknown };
        if (typeof rawClaim.number !== 'number' || !Number.isInteger(rawClaim.number) || rawClaim.number <= 0) {
          return c.json({ error: 'claimIssue.number must be a positive integer' }, 400);
        }
        if (rawClaim.repo !== undefined && typeof rawClaim.repo !== 'string') {
          return c.json({ error: 'claimIssue.repo must be a string when provided' }, 400);
        }
        claimIssue = {
          number: rawClaim.number,
          ...(typeof rawClaim.repo === 'string' ? { repo: rawClaim.repo } : {}),
        };
      }
      let claimIssues: Array<{ number: number; repo?: string }> | undefined;
      if (body.claimIssues !== undefined) {
        if (!Array.isArray(body.claimIssues) || body.claimIssues.length === 0) {
          return c.json({ error: 'claimIssues must be a non-empty array of { number, repo? }' }, 400);
        }
        claimIssues = [];
        for (const item of body.claimIssues) {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            return c.json({ error: 'each claimIssues entry must be an object with number' }, 400);
          }
          const rawClaim = item as { number?: unknown; repo?: unknown };
          if (typeof rawClaim.number !== 'number' || !Number.isInteger(rawClaim.number) || rawClaim.number <= 0) {
            return c.json({ error: 'claimIssues[].number must be a positive integer' }, 400);
          }
          if (rawClaim.repo !== undefined && typeof rawClaim.repo !== 'string') {
            return c.json({ error: 'claimIssues[].repo must be a string when provided' }, 400);
          }
          claimIssues.push({
            number: rawClaim.number,
            ...(typeof rawClaim.repo === 'string' ? { repo: rawClaim.repo } : {}),
          });
        }
      }

      const rawSource = c.req.header('X-Kookr-Launch-Source');
      const launchSource: 'cli' | 'ui' | 'api' =
        rawSource === 'cli' || rawSource === 'ui' ? rawSource : 'api';
      // issue #1526 Phase C / C3: actor-qualified spawn budget. Reuses the
      // Phase B attribution header so 'lucy' burns her own burst budget
      // instead of sharing the anonymous `api` bucket.
      const launchActorId = c.req.header(ACTOR_HEADER)?.trim() || undefined;
      const agentType = body.agentType ? normalizeAgentSelection(body.agentType) : undefined;
      let preparedPlaybook: Awaited<ReturnType<typeof preparePlaybookLaunchWithMetadata>> | undefined;
      if (playbookWrapper) {
        try {
          preparedPlaybook = await preparePlaybookLaunchWithMetadata({
            cwd: body.cwd,
            playbookSourceCwd: body.cwd,
            taskTargetCwd: body.cwd,
            taskTargetCwdExplicit: true,
            playbookPath: playbookWrapper.path,
            scope: playbookWrapper.scope,
            parameterValues: {
              ...playbookWrapper.parameterValues,
              ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
            },
            agentType,
            // Checked against the parsed playbook before its required
            // parameters, so a misspelled name is reported as undeclared
            // rather than as the required parameter it missed (#3863). The
            // prompt merged in above is not a caller-typed name.
            callerParameterNames: Object.keys(playbookWrapper.parameterValues),
          });
          const declared = preparedPlaybook.playbook.parameters.map((parameter) => parameter.name);
          const declaredList = declared.length > 0 ? declared.join(', ') : '(none)';
          if (body.prompt !== undefined) {
            // Prompt-wrapper mode: the prompt must land in the task, never be
            // silently dropped by a playbook that has nowhere to put it.
            const promptParameter = preparedPlaybook.playbook.parameters.find(
              (parameter) => parameter.name === 'prompt',
            );
            if (!promptParameter?.required) {
              return c.json({
                error: `Prompt-wrapper playbook must declare a required prompt parameter; `
                  + `${playbookWrapper.path} does not. To launch it, omit the prompt and pass its parameters `
                  + `(kookr spawn --playbook ${playbookWrapper.path} --param name=value; `
                  + `API: playbook.parameterValues). Declared parameters: ${declaredList}.`,
              }, 400);
            }
            if (!preparedPlaybook.playbook.body.includes('{{prompt}}')) {
              return c.json({ error: 'Prompt-wrapper playbook body must contain {{prompt}}' }, 400);
            }
          }
          if (body.idempotencyKey === undefined) {
            return c.json({ error: 'playbook launches require idempotencyKey' }, 400);
          }
        } catch (err) {
          if (err instanceof UndeclaredPlaybookParameterError) return c.json({ error: err.message }, 400);
          const message = err instanceof Error ? err.message : String(err);
          return c.json({ error: `Invalid playbook launch: ${message}` }, 400);
        }
      }
      // #1556: a CLI caller that pastes a whole JSON spawn payload as the
      // prompt (a5a89a9a) carries its intended name in an embedded `name`
      // field — lift it so the task is named that instead of the payload's
      // opening brace. Ordinary prose prompts return undefined and are
      // unaffected; a set name skips AI naming (see LaunchOpts.name).
      let baseLaunchOpts: NonNullable<typeof preparedPlaybook>['launchOpts'];
      if (preparedPlaybook) {
        baseLaunchOpts = preparedPlaybook.launchOpts;
      } else if (typeof body.prompt === 'string') {
        baseLaunchOpts = { prompt: body.prompt, cwd: body.cwd };
      } else {
        // Backstop for the prompt guard at the top of this handler (and the
        // type narrowing): a launch without a playbook must carry a prompt.
        return c.json({ error: 'prompt is required and must be a string' }, 400);
      }
      const embeddedName = preparedPlaybook ? undefined : extractEmbeddedTaskName(baseLaunchOpts.prompt);
      const launchOpts = {
        ...baseLaunchOpts,
        name: preparedPlaybook?.launchOpts.name ?? embeddedName,
        criteria: preparedPlaybook?.launchOpts.criteria ?? body.criteria,
        parentTaskId: body.parentTaskId,
        agentType,
        modelTier: isModelTier(body.modelTier) ? body.modelTier : undefined,
        effort: typeof body.effort === 'string' ? body.effort : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        profile: typeof body.profile === 'string' ? body.profile : undefined,
        claudeAccount: typeof body.claudeAccount === 'string' ? body.claudeAccount.trim() : undefined,
        ...(body.chrome === true ? { chrome: true } : {}),
        issue: typeof body.issue === 'number' ? body.issue : undefined,
        disableDedup: body.disableDedup === true,
        metadataIntent,
        dependencies: preparedPlaybook?.launchOpts.dependencies ?? parseLaunchDependencies(body.dependencies),
        launchSource,
        launchActorId,
        autoCloseOnSignal: typeof body.autoCloseOnSignal === 'boolean'
          ? body.autoCloseOnSignal
          : preparedPlaybook?.launchOpts.autoCloseOnSignal,
        unattended: typeof body.unattended === 'boolean' ? body.unattended : undefined,
        ...(typeof body.hardCapUsd === 'number' ? { hardCapUsd: body.hardCapUsd } : {}),
        ...(body.newWorktree === true ? { newWorktree: true } : {}),
        idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
        ...(claimIssue ? { claimIssue } : {}),
        ...(claimIssues ? { claimIssues } : {}),
      };
      const launchResult = preparedPlaybook
        ? await launchTask(
            deps.launchServiceDeps,
            launchOpts,
            { deliveryPolicy: preparedPlaybook.deliveryPolicy },
          )
        : await launchTask(deps.launchServiceDeps, launchOpts);
      const { task, queued, duplicate, idempotentReplay, parked, dependencyAdmission } = launchResult;
      // Plan-quota rotation metadata (issue #1936) — flat fields on the spawn
      // JSON so supervisors/feeder log without parsing free-text errors.
      const planQuotaMeta = launchResult.admission
        ? {
            admission: launchResult.admission,
            reason: launchResult.reason,
            ...(launchResult.fromAgent !== undefined ? { fromAgent: launchResult.fromAgent } : {}),
            ...(launchResult.toAgent !== undefined ? { toAgent: launchResult.toAgent } : {}),
            ...(launchResult.maxUtilization !== undefined
              ? { maxUtilization: launchResult.maxUtilization }
              : {}),
            ...(launchResult.threshold !== undefined ? { threshold: launchResult.threshold } : {}),
            ...(launchResult.resetsAt !== undefined ? { resetsAt: launchResult.resetsAt } : {}),
          }
        : undefined;

      if (duplicate) {
        return c.json({
          task,
          duplicate: true,
          ...(idempotentReplay ? { idempotentReplay: true } : {}),
          ...(queued ? { queued: true } : {}),
          ...(parked ? { parked: true } : {}),
          ...(dependencyAdmission ? { dependencyAdmission } : {}),
          ...planQuotaMeta,
        }, 200);
      }

      // Created-task replay (#1526 Phase B): flatten like the 201 shape so
      // existing callers need no extra wrapper parsing. Replayed prompt-dedup
      // outcomes returned through the duplicate branch above instead.
      if (idempotentReplay) {
        return c.json({
          ...task,
          idempotentReplay: true,
          ...(queued ? { queued: true } : {}),
          ...(parked ? { parked: true } : {}),
          ...(dependencyAdmission ? { dependencyAdmission } : {}),
          ...planQuotaMeta,
        }, 200);
      }

      broadcastToAll(createSnapshotMessage({ monitor, serverCwd, activityMetaProvider: hookIngestion, relationTaskStore: taskStore }));
      return c.json({
        ...task,
        ...(queued ? { queued: true } : {}),
        ...(parked ? { parked: true } : {}),
        ...(dependencyAdmission ? { dependencyAdmission } : {}),
        ...planQuotaMeta,
      }, 201);
    } catch (err) {
      if (isLaunchDependencyValidationError(err)) {
        return c.json({ error: err.message }, 400);
      }
      if (isAgentBlacklistedError(err)) {
        return c.json({
          error: err.message,
          code: err.code,
          agentType: err.agentType,
        }, 403);
      }
      if (isAgentUnavailableError(err)) {
        // Pinned optional agent whose binary failed its preflight and an
        // on-the-spot re-check. Recoverable: Kookr keeps re-probing it and
        // registers it once the binary responds.
        return c.json({
          error: err.message,
          code: err.code,
          agentType: err.agentType,
          availability: err.availability,
        }, 503);
      }
      if (isAgentNotLaunchableError(err)) {
        // Identity-only agent type explicitly pinned (jeanibarz/hermes-fleet#15: hermes-fleet).
        // Client error: the type is valid for interop but not launchable.
        return c.json({
          error: err.message,
          code: err.code,
          agentType: err.agentType,
        }, 400);
      }
      if (isGrokAuthUnavailableError(err)) {
        // Recoverable provider readiness (issue #3178): expired/missing Grok
        // session auth emptied the implicit/RR pool. Distinct from the 403
        // operator-ban path above — callers should re-login, not treat this
        // as a permanent policy refusal.
        return c.json({
          error: err.message,
          code: err.code,
          loginCommand: err.loginCommand,
        }, 503);
      }
      if (isEffortValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isProfileValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isClaudeAccountValidationError(err) || isChromeValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isHardCapValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isLaunchWorktreeError(err)) {
        const status = err.code === 'new_worktree_failed' ? 500 : 400;
        return c.json({ error: err.message, code: err.code }, status);
      }
      if (isModelValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isModelTierValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (isIssueClaimRepoError(err)) {
        return c.json({ error: err.message, code: err.code, resolveCode: err.resolveCode }, 400);
      }
      if (isIssueClaimHeldError(err)) {
        return c.json({
          error: err.message,
          code: err.code,
          owned: false,
          owner: err.owner,
        }, 409);
      }
      // RFC F12: a missing working directory is a client error, surfaced
      // before any session spawn with the actual cause leading the message.
      if (isCwdValidationError(err)) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (err instanceof LaunchPreflightError) {
        return c.json({ error: err.message, code: 'launch_preflight_failed', findings: err.findings }, 409);
      }
      if (err instanceof DrainModeError) {
        // Issue #1976: structured "wait and retry" signal for intentional
        // drain/redeploy blackouts — Retry-After header + reason body so
        // orchestrators do not escalate a planned restart as an outage.
        c.header('Retry-After', String(err.retryAfterSeconds));
        return c.json({
          error: err.message,
          code: err.code,
          reason: err.reason,
          retryAfterSeconds: err.retryAfterSeconds,
        }, 503);
      }
      // Honest server-side backpressure (issue #1526 Phase C / C3): both
      // rejections return 429 with the capacity-ledger snapshot so the caller
      // can render WHY (active/max, byClass breakdown, queue depth) instead
      // of guessing from a bare error string.
      if (isPendingQueueFullError(err)) {
        return c.json({
          error: err.message,
          code: err.code,
          capacity: err.capacity,
          maxPendingTasks: err.maxPendingTasks,
        }, 429);
      }
      if (isSpawnBurstLimitError(err)) {
        c.header('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))));
        return c.json({
          error: err.message,
          code: err.code,
          capacity: err.capacity,
          source: err.source,
          limit: err.limit,
          windowMs: err.windowMs,
          retryAfterMs: err.retryAfterMs,
        }, 429);
      }
      // CPU-aware admission (issue #1630): host is CPU-saturated. Same 429
      // shape as the other backpressure rejections, with the load reading so
      // the caller can render WHY and back off until load drops.
      if (isHostLoadAdmissionError(err)) {
        return c.json({
          error: err.message,
          code: err.code,
          capacity: err.capacity,
          loadPerCpu: err.loadPerCpu,
          maxLoadPerCpu: err.maxLoadPerCpu,
        }, 429);
      }
      // Live quota-headroom admission (issue #1894 / #1936): Anthropic plan
      // window exhausted and no healthy alternate to rotate onto — refuse the
      // launch rather than start a session that will fail mid-run. Same 429 +
      // ledger shape; admission/reason let supervisors short-circuit retries
      // without re-parsing free text; utilization/threshold/resetsAt render WHEN.
      if (isQuotaHeadroomAdmissionError(err)) {
        return c.json({
          error: err.message,
          code: err.code,
          capacity: err.capacity,
          maxUtilization: err.maxUtilization,
          threshold: err.threshold,
          resetsAt: err.resetsAt,
          admission: err.admission,
          reason: err.reason,
        }, 429);
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  };
  app.post('/api/tasks', createTaskHandler);

  // Ready queue (issue #3933): a queued launch is started by replaying its
  // stored request through `createTaskHandler` on a private app with no
  // middleware (no auth, CSRF or body-limit layer: the request was already
  // accepted once, by POST /api/ready-queue). Same validation, admission gates,
  // idempotency and error answers as a direct POST /api/tasks.
  if (deps.readyQueue) {
    const internalApp = new Hono();
    internalApp.post('/api/tasks', createTaskHandler);
    deps.readyQueue.setDispatcher(async ({ body, launchSource, actor }) => {
      const response = await internalApp.request('/api/tasks', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Kookr-Launch-Source': launchSource,
          ...(actor ? { [ACTOR_HEADER]: actor } : {}),
        },
        body: JSON.stringify(body),
      });
      const retryAfter = Number(response.headers.get('Retry-After'));
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = { error: text.slice(0, 500) };
      }
      return {
        status: response.status,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
        body: parsed,
      };
    });
  }

  app.delete('/api/tasks/:id', async (c) => {
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      const result = await lifecycleCommands.deleteTask(id, { actor: actorFromRequest(c) });
      if (result.outcome === 'invalid' && (result.code === 'task_cleanup_in_progress' || result.code === 'live_chain_tip')) {
        return c.json({ error: result.error, code: result.code }, 409);
      }
      broadcastToAll(createSnapshotMessage({ monitor, serverCwd, activityMetaProvider: hookIngestion, relationTaskStore: taskStore }));
      return c.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Non-destructive terminal transition (issue #691). Marks a finished task
  // `completed` and tears down its idle dtach session via the same lifecycle
  // handler the WS `completeTask` message uses — so projections, the schedule
  // service, and the coordinator all observe the terminal state. Unlike DELETE
  // this preserves the task's history; unlike cancel it carries no kill/abort
  // semantics. It is the documented, safe way for an operator or orchestrating
  // agent to clear its own finished helper tasks.
  //
  // This route shares the WS completion command. When monitor events are
  // available it may finalize a completion digest; helper tasks with no captured
  // events remain digestless.
  //
  // Supervisor endpoint (issue #1526 Phase B / FM12): gated by
  // `KOOKR_SUPERVISOR_TOKEN` when set (see supervisor-auth.ts), and every
  // outcome is attributed via `X-Kookr-Actor` into audit.jsonl.
  app.post('/api/tasks/:id/complete', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);

    try {
      const result = await lifecycleCommands.completeTask(id, { actor: actorFromRequest(c) });
      if (result.outcome === 'not_found') {
        return c.json({ error: 'Task not found' }, 404);
      }
      if (result.outcome === 'invalid') {
        return c.json({ error: result.error, code: result.code }, 409);
      }
      broadcastSnapshotWithCoordinator();
      return c.json({
        ok: true,
        task: 'task' in result ? result.task : taskStore.getTask(id),
        ...(result.outcome === 'already_terminal' ? { alreadyTerminal: true } : {}),
        ...(result.outcome === 'partial_ralph_completion' ? { partialRalphCompletion: true } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Move a claude-code task to another named Claude account (account
  // switching; see docs/reference/claude-accounts.md). A running task is
  // stopped and relaunched in place, resuming its conversation on the new
  // account; any other task just gets the new pin for its next launch.
  // Supervisor-gated like `/reopen`, since it relaunches an agent.
  app.post('/api/tasks/:id/claude-account', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    const body = (await parseJsonObject(c)) as { account?: unknown } | null;
    if (!body) return c.json({ error: 'body must be JSON: { "account": "<name>" }' }, 400);
    if (typeof body.account !== 'string' || body.account.trim() === '') {
      return c.json({ error: 'account must be a non-empty string', code: 'invalid_claude_account' }, 400);
    }
    try {
      const result = await lifecycleCommands.switchClaudeAccount(id, body.account.trim(), { actor: actorFromRequest(c) });
      if (result.outcome === 'not_found') return c.json({ error: 'Task not found' }, 404);
      if (result.outcome === 'invalid') {
        if (result.code === 'relaunch_failed') broadcastSnapshotWithCoordinator();
        const status = result.code === 'invalid_claude_account' ? 400 : 409;
        return c.json({ error: result.error, code: result.code }, status);
      }
      broadcastSnapshotWithCoordinator();
      return c.json({ ok: true, outcome: result.outcome, from: result.from, to: result.to, task: result.task });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Reopen a terminal task from the CLI (issue #3671): the same
  // `reopenTask` lifecycle command as the dashboard's Reopen button. The task is
  // re-queued and relaunched (immediately when a slot is free), and `resume`
  // reports whether the relaunch continues the prior conversation, starts
  // fresh by design, or cannot resume it and why. Supervisor-gated like
  // `/complete`, since it launches an agent on an existing task, and audited
  // the same way: every outcome is a `task.reopen` row attributed via
  // `X-Kookr-Actor`.
  //
  // Optional JSON body `{ "note": "<text>" }` (issue #4227): stored as the
  // task's `reopenNote`, which the relaunch puts in front of the original prompt
  // (fresh start) or of the first message of the resumed conversation. An empty
  // body means no note, as for the CLI before `--note` and other callers, and
  // keeps any stored note; `{ "note": null }` (issue #4265) clears it.
  app.post('/api/tasks/:id/reopen', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);

    const parsedNote = parseReopenNote(await c.req.text());
    if (!parsedNote.ok) return c.json({ error: parsedNote.error, code: 'invalid_reopen_note' }, 400);

    try {
      const result = await lifecycleCommands.reopenTask(id, {
        actor: actorFromRequest(c),
        ...(parsedNote.note !== undefined ? { note: parsedNote.note } : {}),
      });
      if (result.outcome === 'not_found') {
        return c.json({ error: 'Task not found' }, 404);
      }
      if (result.outcome === 'invalid') {
        // The relaunch was attempted and failed: the task changed state, so the
        // dashboard must see it even though the call reports an error.
        if (result.code === 'reopen_launch_failed') broadcastSnapshotWithCoordinator();
        return c.json({ error: result.error, code: result.code }, 409);
      }
      if (result.outcome !== 'reopened') {
        return c.json({ error: `unexpected reopen outcome: ${result.outcome}` }, 500);
      }
      broadcastSnapshotWithCoordinator();
      return c.json({ ok: true, task: result.task, resume: result.resume });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  app.post('/api/tasks/:id/not-complete', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    if (!deps.completionHoldService) {
      return c.json({ error: 'Completion hold service unavailable' }, 503);
    }

    const rawBody = await c.req.text();
    let parsed: Record<string, unknown> = {};
    if (rawBody.trim() !== '') {
      try {
        const candidate: unknown = JSON.parse(rawBody);
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          return c.json({ error: 'invalid JSON body' }, 400);
        }
        parsed = candidate as Record<string, unknown>;
      } catch {
        return c.json({ error: 'invalid JSON body' }, 400);
      }
    }
    let reason: string | undefined;
    if (parsed.reason !== undefined) {
      if (typeof parsed.reason !== 'string') {
        return c.json({ error: 'reason must be a string when supplied' }, 400);
      }
      reason = parsed.reason;
    }
    let holdForMs: number | undefined;
    if (parsed.holdForMs !== undefined) {
      if (typeof parsed.holdForMs !== 'number' || !Number.isFinite(parsed.holdForMs) || parsed.holdForMs <= 0) {
        return c.json({ error: 'holdForMs must be a positive number when supplied' }, 400);
      }
      holdForMs = parsed.holdForMs;
    }

    const actor = actorFromRequest(c);
    const result = deps.completionHoldService.markTaskIncomplete(id, {
      reason,
      holdDurationMs: holdForMs,
      actor: `${actor.source}:${actor.actorId}`,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'shared_task' ? 403 : 409;
      return c.json({ error: result.error, code: result.code }, status);
    }
    broadcastSnapshotWithCoordinator();
    return c.json({
      ok: true,
      task: normalizeTaskForApi(result.task, getMaxHoldMs()),
      hold: result.hold,
      revertCount: result.revertCount,
      isDuplicateSameTurn: result.isDuplicateSameTurn,
    });
  });

  // Cross-agent task migration (RFC: rfc-cross-agent-task-migration). Continue
  // interrupted tasks under a DIFFERENT, user-chosen agent by creating linked
  // continuation tasks through the ordinary launch path. Single / id-batch /
  // all(-from-agent) scopes; optional "set as default".
  const buildMigrateDeps = (actorHeader?: string): MigrateTasksDeps => ({
    taskStore,
    launchTask: (opts) => launchTask(deps.launchServiceDeps, opts),
    availableAgentTypes: () =>
      excludeBlacklistedAgents(
        filterLaunchableAgentTypes(deps.launchServiceDeps.adapterRegistry.getTypes(), {
          grokAuthUsable: deps.launchServiceDeps.isGrokAuthUsable?.() ?? true,
        }),
        deps.launchServiceDeps.getBlacklistedAgentTypes?.() ?? [],
      ),
    hasLiveSession: async (task) => {
      const backend = deps.terminalBackend;
      if (!backend) return false;
      for (const s of task.sessions) {
        if (s.tmuxSession && (await backend.isAlive(s.tmuxSession))) return true;
      }
      return false;
    },
    // Quiesce an interrupted-but-not-terminal source. The classifier already
    // guaranteed no live session, so a store-level transition is sufficient and
    // avoids stopping a session that isn't there. Marks inProgress → terminated
    // so the stale source can't be crash-recovered under its old agent.
    terminateTask: async (taskId) => {
      try {
        taskStore.terminateTask(taskId);
      } catch {
        // Non-fatal: an invalid transition (already terminal) is fine here.
      }
    },
    // Reuse the full settings path (validate + audit + broadcast) via the
    // injected, typed default-agent update op (issue #1463). Bound here so the
    // per-request actor header flows through. Absent only in lightweight test
    // harnesses ⇒ the migrate use-case reports `not_supported`.
    setDefaultAgent: deps.applyDefaultAgentUpdate
      ? (agent) => deps.applyDefaultAgentUpdate!(agent, actorHeader)
      : undefined,
    logAudit: (event) => {
      void deps.interactionLog?.append(event as never);
    },
  });

  // Protected by the same /api auth + CSRF middleware as POST /api/tasks (this
  // is a task-creation path, not a destructive one), so both the browser GUI
  // (session auth) and the CLI can call it without a separate supervisor token.
  app.post('/api/tasks/migrate', async (c) => {
    let body: {
      targetAgent?: unknown;
      scope?: unknown;
      effort?: unknown;
      setAsDefault?: unknown;
      onlyIsolated?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'body must be a JSON object' }, 400);
    }
    if (typeof body.targetAgent !== 'string' || !isAgentType(body.targetAgent)) {
      return c.json({ error: 'targetAgent is required and must be a known agent type' }, 400);
    }
    const targetAgent = body.targetAgent;
    const rawScope = body.scope;
    if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
      return c.json({ error: 'scope is required and must be an object' }, 400);
    }
    const scopeObj = rawScope as Record<string, unknown>;
    let scope: MigrateScope;
    if (scopeObj.kind === 'ids') {
      if (!Array.isArray(scopeObj.taskIds) || scopeObj.taskIds.some((id) => typeof id !== 'string')) {
        return c.json({ error: 'scope.taskIds must be an array of strings' }, 400);
      }
      if (scopeObj.taskIds.length === 0) {
        return c.json({ error: 'scope.taskIds must not be empty' }, 400);
      }
      if (scopeObj.taskIds.length > MAX_BATCH_ABORT_TASKS) {
        return c.json({ error: `cannot migrate more than ${MAX_BATCH_ABORT_TASKS} tasks in one request` }, 400);
      }
      const localIds = (scopeObj.taskIds as string[]).filter((id) => !isSharedTaskId(id));
      // Re-check after dropping remote-owned SharedTask ids so an all-shared
      // request gets a clear 400 rather than a silent empty-results 200.
      if (localIds.length === 0) {
        return c.json({ error: 'scope.taskIds contained only remote-owned SharedTask ids' }, 400);
      }
      scope = { kind: 'ids', taskIds: localIds };
    } else if (scopeObj.kind === 'all') {
      const fromAgent =
        typeof scopeObj.fromAgent === 'string' && isAgentType(scopeObj.fromAgent) ? scopeObj.fromAgent : undefined;
      scope = {
        kind: 'all',
        ...(fromAgent ? { fromAgent } : {}),
        includeCancelled: scopeObj.includeCancelled === true,
      };
    } else {
      return c.json({ error: "scope.kind must be 'ids' or 'all'" }, 400);
    }
    if (body.effort !== undefined && typeof body.effort !== 'string') {
      return c.json({ error: 'effort must be a string when supplied' }, 400);
    }
    try {
      const result = await migrateTasks(buildMigrateDeps(c.req.header(ACTOR_HEADER)), {
        scope,
        targetAgent,
        effort: typeof body.effort === 'string' ? body.effort : undefined,
        setAsDefault: body.setAsDefault === true,
        onlyIsolated: body.onlyIsolated === true,
      });
      broadcastSnapshotWithCoordinator();
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Agent → user signal (RFC: rfc-agent-signal-surface). A non-blocking,
  // explicit signal an in-task agent raises (via `kookr signal <kind>`) to tell
  // the user something — the motivating case being "this task is ready for
  // completion". Kookr surfaces it (highlighted Complete button); the agent
  // never completes the task itself. Idempotent per task; rejected for unknown
  // or terminal tasks (the CLI maps that to a distinct exit code so a wrong
  // KOOKR_TASK_ID is visible rather than silently swallowed).
  app.post('/api/tasks/:id/signal', async (c) => {
    const id = c.req.param('id');
    if (isSharedTaskId(id)) return c.json({ error: 'SharedTask IDs are remote-owned' }, 403);
    const task = taskStore.getTask(id);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    if (isTerminalStatus(task.status)) {
      return c.json(
        { error: `Cannot signal a task in status "${task.status}"`, code: 'task_terminal' },
        409,
      );
    }

    const body = (await parseJsonObject(c)) as { kind?: unknown; note?: unknown; signalId?: unknown } | null;
    if (!body) return c.json({ error: 'invalid JSON body' }, 400);
    if (!isAgentSignalKind(body.kind)) {
      return c.json({ error: `kind must be one of: ${AGENT_SIGNAL_KINDS.join(', ')}` }, 400);
    }

    // Client-generated idempotency key for the durable signal outbox (issue #1541).
    // Optional for backward compatibility with pre-outbox CLIs.
    let signalId: string | undefined;
    if (body.signalId !== undefined) {
      if (typeof body.signalId !== 'string' || body.signalId.trim() === '') {
        return c.json({ error: 'signalId must be a non-empty string when supplied' }, 400);
      }
      if (body.signalId.length > MAX_AGENT_SIGNAL_ID_LENGTH) {
        return c.json(
          { error: `signalId must be at most ${MAX_AGENT_SIGNAL_ID_LENGTH} characters` },
          400,
        );
      }
      signalId = body.signalId.trim();
    }

    const heldReject = (target: Task) => {
      const nowMs = Date.now();
      const maxHoldMs = getMaxHoldMs();
      if (!hasUnexpiredCompletionHold(target, nowMs, maxHoldMs)) return null;
      const rejection = deps.completionHoldService?.buildHeldSignalRejection(target, nowMs);
      if (rejection) return rejection;
      return {
        code: 'completion_held' as const,
        error: 'Task is held as not complete. Wait for new operator direction before raising completion-ready again.',
      };
    };

    // Check completion hold BEFORE replay and async gates so held tasks never
    // return 200 idempotent replay or spend async gate probes (RFC §5).
    if (body.kind === 'completion_ready') {
      const rejection = heldReject(task);
      if (rejection) return c.json(rejection, 409);
    }

    // Pure replay of an already-processed signalId: return the current pending
    // signal (or a synthetic one) without re-firing outcome hooks.
    if (signalId) {
      const prior = taskStore.getProcessedSignal(signalId);
      if (prior && prior.taskId === id && prior.kind === body.kind) {
        const current = taskStore.getPendingSignal(id);
        const replaySignal: PendingAgentSignal = current?.kind === body.kind
          ? current
          : {
              kind: body.kind,
              raisedAt: current?.raisedAt ?? new Date().toISOString(),
              signalId,
            };
        return c.json({
          ok: true,
          signal: replaySignal,
          truncated: false,
          autoClosed: false,
          idempotentReplay: true,
        });
      }
    }

    let note: string | undefined;
    let truncated = false;
    if (body.note !== undefined) {
      if (typeof body.note !== 'string') {
        return c.json({ error: 'note must be a string when supplied' }, 400);
      }
      const normalized = normalizeSignalNote(body.note);
      truncated = normalized.truncated;
      if (normalized.note) note = normalized.note;
    }

    // Issue #1538: completion-ready is a lifecycle step that requires a
    // post-task lesson decision (kb remember OR explicit skip marker) visible
    // in the task's Bash hook trail. Without this gate the learning flywheel
    // goes silent even when the KB spool is healthy. Fail-open when the task
    // has never launched (0 sessions) so unit fixtures and pre-launch paths
    // keep working; fail-closed once a session exists.
    if (body.kind === 'completion_ready' && isLessonDecisionGateEnabled()) {
      const hooksDir = deps.kookrDir
        ? hooksDirFromKookrDir(deps.kookrDir)
        : undefined;
      if (hooksDir) {
        const resolved = await resolveTaskLessonDecision(task, hooksDir);
        const gate = evaluateLessonDecisionGate({
          sessionsScanned: resolved.sessionsScanned,
          decision: resolved.decision,
          missingLogs: resolved.missingLogs,
          observed: resolved.observed,
        });
        if (!gate.allow) {
          return c.json(
            {
              error: gate.reason,
              code: gate.code,
              decision: gate.decision,
              hint: gate.hint,
              counts: resolved.counts,
              missingLogs: resolved.missingLogs,
              sessionsScanned: resolved.sessionsScanned,
            },
            409,
          );
        }
      }
    }

    // Issue #1836: when the task holds merge authority (TERMINAL-STATE CONTRACT
    // mergeAfterImplementation=true, or an explicit mergeRequired stamp) and
    // the hook trail shows a PR was opened whose merge is unverified — refuse
    // completion-ready unless a PR-BLOCKER marker is present. Opt-in per task
    // so tasks without an explicit merge stamp are unaffected.
    if (body.kind === 'completion_ready' && isMergeRequiredGateEnabled()) {
      const hooksDir = deps.kookrDir
        ? hooksDirFromKookrDir(deps.kookrDir)
        : undefined;
      const mergeGate = await resolveMergeRequiredGate(task, hooksDir, {
        // Live mergedAt check preferred over PreToolUse merge-command intent.
        // Skip live probes under Vitest (hermetic) and when the env kill-switch
        // is set — trail evidence is then the sole verification path.
        ...(shouldUseLiveMergeVerify()
          ? { verifyMerged: createGhMergedAtVerifier({ cwd: task.cwd }) }
          : {}),
      });
      if (!mergeGate.allow) {
        return c.json(
          {
            error: mergeGate.reason,
            code: mergeGate.code,
            hint: mergeGate.hint,
            ...(mergeGate.prNumbers ? { prNumbers: mergeGate.prNumbers } : {}),
            ...(mergeGate.evidence ? { evidence: mergeGate.evidence } : {}),
          },
          409,
        );
      }
    }

    // Re-read after the async lesson/merge gates so a task cancelled or deleted
    // mid-flight is never mutated and never fires onTaskOutcome (issue #4679).
    const latestTask = taskStore.getTask(id);
    if (!latestTask) return c.json({ error: 'Task not found' }, 404);
    if (isTerminalStatus(latestTask.status)) {
      return c.json(
        { error: `Cannot signal a task in status "${latestTask.status}"`, code: 'task_terminal' },
        409,
      );
    }
    if (body.kind === 'completion_ready') {
      const rejection = heldReject(latestTask);
      if (rejection) return c.json(rejection, 409);
    }

    const signal: PendingAgentSignal = {
      kind: body.kind,
      raisedAt: new Date().toISOString(),
      ...(note ? { note } : {}),
      ...(signalId ? { signalId } : {}),
      // HTTP route always tags provenance so yield v2 can distinguish a
      // normal (gated) signal from an outbox-drained one (issue #1608).
      source: 'http',
    };
    const setResult = taskStore.setPendingSignalChecked(id, signal, {
      nowMs: Date.now(),
      maxHoldMs: getMaxHoldMs(),
    });
    if (setResult === 'not_found') {
      return c.json({ error: 'Task not found' }, 404);
    }
    if (setResult === 'completion_held') {
      const fresh = taskStore.getTask(id);
      const rejection = fresh ? heldReject(fresh) : null;
      return c.json(
        rejection ?? {
          code: 'completion_held',
          error: 'Task is held as not complete. Wait for new operator direction before raising completion-ready again.',
        },
        409,
      );
    }
    if (signal.kind === 'completion_ready') {
      try {
        deps.onTaskOutcome?.(id, { kind: 'completion_ready', ...(signal.note ? { note: signal.note } : {}) });
      } catch (err) {
        console.warn('[task-routes] onTaskOutcome threw:', err);
      }
    }

    // Auto-close opt-in (per-task `autoCloseOnSignal`, set at launch or inherited
    // from the parent). Explicit auto-close now gives operators a one-hour
    // review window: the signal is recorded here, then the lifecycle timer
    // completes stale eligible tasks. Without that opt-in, ask-first delivery
    // tasks keep the signal surfaced for manual review.
    // See docs/reference/auto-close-on-signal.md.
    const closePolicy = classifyCompletionReadyClosePolicy(latestTask);
    const autoCloseScheduled =
      body.kind === 'completion_ready' &&
      closePolicy.canAutoClose &&
      latestTask.status === 'inProgress' &&
      !isActiveRalphLoop(latestTask);

    broadcastSnapshotWithCoordinator();
    // Re-read so same-kind re-raises report the preserved raisedAt.
    const stored = taskStore.getPendingSignal(id) ?? signal;
    return c.json({
      ok: true,
      signal: stored,
      truncated,
      autoClosed: false,
      ...(autoCloseScheduled ? {
        autoCloseScheduled: true,
        autoCloseAfterMs: deps.getAutoCloseCompletionReadyDelayMs?.() ?? DEFAULT_STALE_COMPLETION_READY_THRESHOLD_MS,
      } : {}),
      ...(!autoCloseScheduled && !closePolicy.canAutoClose
        ? { manualActionRequiredReason: closePolicy.manualActionRequiredReason }
        : {}),
    });
  });

  // Idempotent batch abort (issue #1325). Accepts explicit task IDs plus an
  // operator reason, aborts every still-active task, interrupts its live
  // sessions, and returns a per-task result so callers can report partial
  // failures. Retrying the same request is safe: already-terminal tasks report
  // `already_terminal` without a second transition or audit row.
  //
  // Supervisor endpoint (issue #1526 Phase B / FM12, FM16): gated by
  // `KOOKR_SUPERVISOR_TOKEN` when set, and attributed via `X-Kookr-Actor` —
  // the 2026-07-24 incident's four 13:39 aborts landed in audit.jsonl as
  // unattributable `source: 'api'` rows.
  app.post('/api/tasks/abort', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }
    let body: { taskIds?: unknown; reason?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    // Guard non-object bodies (`null`, primitives, arrays) before dereferencing
    // fields — otherwise `null.taskIds` throws and surfaces as a 500.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'body must be a JSON object' }, 400);
    }
    if (!Array.isArray(body.taskIds)) {
      return c.json({ error: 'taskIds is required and must be an array of strings' }, 400);
    }
    if (body.taskIds.some((id) => typeof id !== 'string')) {
      return c.json({ error: 'taskIds entries must be strings' }, 400);
    }
    if (body.taskIds.length > MAX_BATCH_ABORT_TASKS) {
      return c.json(
        { error: `cannot abort more than ${MAX_BATCH_ABORT_TASKS} tasks in one request` },
        400,
      );
    }
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      return c.json({ error: 'reason must be a string when supplied' }, 400);
    }
    // SharedTask lifecycle is remote-owned; drop any that slipped in and abort
    // the rest, matching the WS control-room path. A single remote-owned id must
    // never block a bulk abort of the operator's local tasks.
    const taskIds = (body.taskIds as string[]).filter((id) => !isSharedTaskId(id));

    try {
      const result = await lifecycleCommands.batchAbortTasks(taskIds, {
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        actor: actorFromRequest(c),
      });
      broadcastSnapshotWithCoordinator();
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Drain the completion-ready backlog in one supervisor call (issue #1526
  // Phase B / FM12). Completes every task `GET /api/tasks/completion-ready/stale`
  // currently lists as `canAutoClose: true`; `{ "force": true }` widens that to
  // every stale entry regardless of policy — the "unlock everything" escape
  // hatch the 2026-07-24 deadlock had no equivalent of (11 wedged tasks, no
  // caller with both the wiring and the authority to close them). Gated by
  // `KOOKR_SUPERVISOR_TOKEN` when set; every result is attributed via
  // `X-Kookr-Actor` and audited as one `task.completionReadyAckAll` row plus
  // one `task.complete` row per completed task.
  app.post('/api/tasks/completion-ready/ack-all', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) {
      return supervisorUnauthorizedResponse(c);
    }

    let body: { force?: unknown; thresholdMs?: unknown } = {};
    const rawBody = await c.req.text();
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody) as { force?: unknown; thresholdMs?: unknown };
      } catch {
        return c.json({ error: 'invalid JSON body' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'body must be a JSON object' }, 400);
      }
    }
    if (body.force !== undefined && typeof body.force !== 'boolean') {
      return c.json({ error: 'force must be a boolean when supplied' }, 400);
    }
    const thresholdMs = body.thresholdMs === undefined
      ? DEFAULT_STALE_COMPLETION_READY_THRESHOLD_MS
      : parseThresholdMs(String(body.thresholdMs));
    if (thresholdMs instanceof Error) return c.json({ error: thresholdMs.message }, 400);

    try {
      const result = await ackAllStaleCompletionReadyTasks(
        { taskStore, lifecycleCommands, auditLogPath },
        {
          force: body.force === true,
          thresholdMs,
          ttlMs: deps.getCompletionReadyTtlMs?.(),
          actor: actorFromRequest(c),
        },
      );
      if (result.summary.completed > 0 || result.summary.partial_ralph_completion > 0) {
        broadcastSnapshotWithCoordinator();
      }
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  app.get('/api/playbooks', async (c) => {
    try {
      const cwd = c.req.query('cwd') ?? serverCwd;
      const targetCwd = c.req.query('targetCwd') ?? cwd;
      // The REST catalog backs schedule creation. Return every scoped resource
      // so a task prefill can select its exact source even when another tier
      // currently shadows the same relative id. The WebSocket launch catalog
      // keeps ordinary precedence-collapsed discovery.
      const playbooks = await discoverApplicablePlaybooks(cwd, {
        includeShadowed: true,
        targetCwd,
      });
      return c.json(playbooks);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}

function normalizeSignalNote(raw: string): { note?: string; truncated: boolean } {
  const redacted = redactSecrets(raw).trim();
  if (!redacted) return { truncated: false };
  if (redacted.length <= MAX_AGENT_SIGNAL_NOTE_LENGTH) {
    return { note: redacted, truncated: false };
  }
  return {
    note: truncateAtWordBoundary(redacted, MAX_AGENT_SIGNAL_NOTE_LENGTH),
    truncated: true,
  };
}

function isActiveRalphLoop(task: Pick<Task, 'ralphLoop'>): boolean {
  return task.ralphLoop?.status === 'running' || task.ralphLoop?.status === 'paused';
}

function truncateAtWordBoundary(text: string, maxLength: number): string {
  const ellipsis = '…';
  const sliceLimit = Math.max(0, maxLength - ellipsis.length);
  const prefix = text.slice(0, sliceLimit).trimEnd();
  const boundaryMatch = prefix.match(/[\s,.;:!?]+[^\s,.;:!?]*$/);
  // Prefer a clean word boundary, but avoid discarding too much context for a
  // single long token near the limit.
  const wordBoundaryPrefix = boundaryMatch && boundaryMatch.index && boundaryMatch.index >= Math.floor(sliceLimit * 0.6)
    ? prefix.slice(0, boundaryMatch.index).trimEnd()
    : prefix;
  return `${wordBoundaryPrefix}${ellipsis}`;
}

function parseThresholdMs(raw: string | undefined): number | Error {
  if (raw === undefined) return DEFAULT_STALE_COMPLETION_READY_THRESHOLD_MS;
  if (!/^\d+$/.test(raw)) return new Error('thresholdMs must be a non-negative integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return new Error('thresholdMs must be a safe integer');
  return value;
}

/**
 * Task shape returned by the REST surface. Carries `taskId` as an alias of
 * `id` so scripts can use one field name across `/api/tasks`,
 * `/api/projects` `recentTasks[]`, and `/api/snapshot` agents (which all key
 * by `taskId`). `id` stays for backwards compatibility.
 */
type ApiTask = Omit<Task, 'completionHold'> & {
  completionHold?: TaskCompletionHoldView;
  taskId: string;
  aggregateTokenUsage?: TokenUsage;
  stuckReason?: TaskStuckReason;
};

/**
 * Attach the descendant-rolled-up token usage to a parent/batch task so a
 * batch shows aggregate spend (issue #1307). Left off leaf tasks so their
 * response is byte-identical to before; `tokenUsage` (own usage) is never
 * touched, keeping cross-task totals free of double counting.
 */
function attachAggregateTokenUsage(task: ApiTask, store: TaskStore): ApiTask {
  if (!task.childTaskIds || task.childTaskIds.length === 0) return task;
  const aggregate = store.getAggregateTokenUsage(task.id);
  return aggregate ? { ...task, aggregateTokenUsage: aggregate } : task;
}

/**
 * Attach the optional `stuckReason` field (issue #1526 Phase B) to an
 * `inProgress` task — why it's occupying a capacity slot without doing
 * visible work (awaiting the user's completion ack, watchdog-suspected hung,
 * waiting on input, or permission-blocked). Additive-optional: omitted
 * entirely for anything not `inProgress`, so existing consumers of this
 * response shape are byte-identical when nothing is stuck.
 *
 * Side effect: maintains the per-agent `needs_input` precision-telemetry
 * tracking — records the outcome while `inProgress`, and clears the entry
 * otherwise (including on the terminal early-return path), so a later episode
 * reusing the same agent id isn't dedup-suppressed.
 */
function attachStuckReason<
  T extends {
    status: Task['status'];
    pendingSignal?: Task['pendingSignal'];
    completionHold?: Pick<TaskCompletionHoldView, 'markedAt' | 'holdUntil' | 'reason'>;
    sessions: Array<{ tmuxSession: string }>;
  },
>(
  task: T,
  deps: {
    queue?: Pick<AttentionQueue, 'peek'>;
    watchdog?: Pick<Watchdog, 'getState' | 'getConfig' | 'hasToolInProgress' | 'isBackgroundParked'> & {
      effectiveStaleThresholdMs?(agentId: string): number;
    };
    monitor?: { isEvidencedWaitSuppressed?(agentId: string, now?: number): boolean };
    getLongRunningJobReclaimCapMs?: () => number;
  },
  now: number,
): T & { stuckReason?: TaskStuckReason } {
  const agentId = task.sessions[task.sessions.length - 1]?.tmuxSession;
  if (task.status !== 'inProgress') {
    // A needs_input agent can jump straight to a terminal status without an
    // intervening inProgress projection; drop its tracking entry here too so
    // it doesn't linger and dedup-suppress a later episode reusing the id.
    if (agentId) clearWaitingOnInputTracking(agentId);
    return task;
  }
  const maxHoldMs = deps.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
  const { hungSuspect, queuedAnomalyType, providerPaused, liveness } = resolveTaskAttentionSignals(task, deps, now);
  const stuckReason = deriveStuckReason({
    status: task.status,
    pendingSignal: task.pendingSignal,
    providerPaused,
    hungSuspect,
    completionHeld: isCompletionHoldActive(task, now, maxHoldMs),
    anomalyType: queuedAnomalyType,
    liveness,
    now,
  });
  // #1653 precision telemetry: a `needs_input` anomaly reaches the
  // `waiting_on_input` branch only when it isn't outranked by a
  // completion-ready signal, a provider pause, or a hung-suspect verdict. In
  // that branch the flag is either emitted or suppressed by the liveness
  // cross-check — record which (edge-triggered per agent, so a polled
  // projection isn't counted repeatedly) so the fix's effect on precision is
  // observable in diagnostics. Otherwise the agent is not in a needs_input
  // episode, so forget it — a later re-entry is a fresh episode.
  if (agentId) {
    if (
      queuedAnomalyType === 'needs_input' &&
      !hungSuspect &&
      !providerPaused &&
      task.pendingSignal?.kind !== 'completion_ready'
    ) {
      recordWaitingOnInputOutcome(agentId, stuckReason === 'waiting_on_input' ? 'flag' : 'suppressed');
    } else {
      clearWaitingOnInputTracking(agentId);
    }
  }
  return stuckReason ? { ...task, stuckReason } : task;
}

/**
 * Session fields the compact list surfaces. Enough for session-health badges and
 * for clients that match a task by its `tmuxSession` (e.g. the QuickLaunch CWD
 * resolver and DetailPanel relaunch lookup). Heavy/rarely-listed session fields
 * (transcriptPath, childSessionIds, git* identity) are dropped.
 */
type CompactApiTaskSession = Pick<
  SessionInfo,
  | 'tmuxSession'
  | 'agentType'
  | 'lastStatus'
  | 'lastTurnState'
  | 'worktreeHealth'
  | 'lastEventAt'
  | 'crashRecovered'
  | 'promptDelivery'
  | 'relaunchCount'
>;

/**
 * Compact list-row projection of a task, returned by `GET /api/tasks?view=compact`.
 * Carries the id/status/timeline/token/session-health fields a dashboard list
 * needs and deliberately OMITS the heavy bodies (`prompt`, `userPrompt`,
 * `criteria`, `launchNote`, `completionDigest`, `launchHealthSummary`). Fetch
 * `GET /api/tasks/:id` for the full detail including the prompt.
 */
type CompactApiTask = Pick<
  Task,
  | 'id'
  | 'name'
  | 'status'
  | 'cwd'
  | 'agentType'
  | 'playbookId'
  | 'projectId'
  | 'priority'
  | 'parentTaskId'
  | 'provenance'
  | 'childTaskIds'
  | 'blocks'
  | 'blocked_by'
  | 'deliveryAuthorization'
  | 'autoCloseOnSignal'
  | 'unattended'
  | 'operatorNeeded'
  | 'tokenUsage'
  | 'pendingSignal'
  | 'issueClaim'
  | 'issueClaims'
  | 'ralphLoop'
  | 'createdAt'
  | 'updatedAt'
  | 'finishedAt'
  | 'terminatedAt'
  | 'terminationReason'
  | 'terminationSignal'
  | 'terminationDetail'
  | 'disposition'
  | 'relaunchDisposition'
> & {
  /** Alias of `id`, mirroring the full `ApiTask` surface. */
  taskId: string;
  /** Structured terminal-transition receipt (issue #2847); legacy rows project to `unknown_legacy`. */
  terminalReceipt?: TaskTerminalReceipt;
  /** Descendant-rolled-up token usage on a parent/batch task (issue #1307). */
  aggregateTokenUsage?: TokenUsage;
  /** Backward-compatible, secret-free launch pins (prompt/cwd/key omitted). */
  launchIntent?: Pick<NonNullable<Task['launchIntent']>, 'schemaVersion' | 'agentType' | 'model' | 'effort'>;
  sessions: CompactApiTaskSession[];
  /** Why an `inProgress` task is occupying a slot without visible work (issue #1526 Phase B). */
  stuckReason?: TaskStuckReason;
  /** Wire-projected active completion hold (omits internal flags and `completionRevertCount`). */
  completionHold?: TaskCompletionHoldView;
};

/**
 * Build the compact list projection for a task. Rolls up child token usage the
 * same way `attachAggregateTokenUsage` does for the full view, and normalizes
 * terminal worktree health per session exactly like `normalizeTaskForApi`.
 * Undefined optional fields serialize away, so terminal/leaf tasks stay lean.
 */
function toCompactApiTask(
  task: Task,
  store: TaskStore,
  maxHoldMs: number = DEFAULT_MAX_COMPLETION_HOLD_MS,
): CompactApiTask {
  const aggregateTokenUsage =
    task.childTaskIds && task.childTaskIds.length > 0
      ? store.getAggregateTokenUsage(task.id) ?? undefined
      : undefined;
  const completionHold = toCompletionHoldView(task.completionHold, maxHoldMs);
  return {
    id: task.id,
    taskId: task.id,
    name: task.name,
    status: task.status,
    cwd: task.cwd,
    agentType: task.agentType,
    playbookId: task.playbookId,
    projectId: task.projectId,
    priority: task.priority,
    parentTaskId: task.parentTaskId,
    provenance: task.provenance,
    childTaskIds: task.childTaskIds,
    blocks: task.blocks,
    blocked_by: task.blocked_by,
    deliveryAuthorization: task.deliveryAuthorization,
    autoCloseOnSignal: task.autoCloseOnSignal,
    unattended: task.unattended,
    operatorNeeded: task.operatorNeeded,
    tokenUsage: task.tokenUsage,
    aggregateTokenUsage,
    pendingSignal: task.pendingSignal,
    ...(completionHold ? { completionHold } : {}),
    issueClaim: task.issueClaim,
    issueClaims: task.issueClaims,
    ralphLoop: task.ralphLoop,
    launchIntent: task.launchIntent
      ? {
          schemaVersion: task.launchIntent.schemaVersion,
          agentType: task.launchIntent.agentType,
          ...(task.launchIntent.model !== undefined ? { model: task.launchIntent.model } : {}),
          ...(task.launchIntent.effort !== undefined ? { effort: task.launchIntent.effort } : {}),
        }
      : undefined,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt,
    terminatedAt: task.terminatedAt,
    terminationReason: task.terminationReason,
    terminationSignal: task.terminationSignal,
    terminationDetail: task.terminationDetail,
    disposition: task.disposition,
    relaunchDisposition: task.relaunchDisposition,
    terminalReceipt: projectTerminalReceipt(task),
    sessions: task.sessions.map((session) => ({
      tmuxSession: session.tmuxSession,
      agentType: session.agentType,
      lastStatus: session.lastStatus,
      lastTurnState: session.lastTurnState,
      worktreeHealth: normalizeTerminalWorktreeHealth(task.status, session.worktreeHealth),
      lastEventAt: session.lastEventAt,
      crashRecovered: session.crashRecovered,
      promptDelivery: session.promptDelivery,
      relaunchCount: session.relaunchCount,
    })),
  };
}

/** Statuses accepted by the `status` list filter — the full TaskStatus union. */
const TASK_LIST_STATUSES: ReadonlySet<string> = new Set([
  'open', 'pending', 'inProgress', 'completed', 'terminated', 'cancelled',
] satisfies TaskStatus[]);

interface TaskListQuery {
  limit?: number;
  offset?: number;
  status?: TaskStatus;
  since?: Date;
}

/**
 * Parse + validate the optional GET /api/tasks list-filter query params
 * (issue #1526 Phase C / C2). Returns an Error (mapped to a 400 by the route)
 * on any malformed value rather than silently ignoring it — a typo'd filter
 * must not quietly return the full 20+ MB listing.
 */
export function parseTaskListQuery(raw: {
  limit?: string;
  offset?: string;
  status?: string;
  since?: string;
}): TaskListQuery | Error {
  const query: TaskListQuery = {};
  if (raw.limit !== undefined) {
    if (!/^\d+$/.test(raw.limit) || Number(raw.limit) < 1) {
      return new Error('limit must be a positive integer');
    }
    query.limit = Number(raw.limit);
  }
  if (raw.offset !== undefined) {
    if (!/^\d+$/.test(raw.offset)) {
      return new Error('offset must be a non-negative integer');
    }
    query.offset = Number(raw.offset);
  }
  if (raw.status !== undefined) {
    if (!TASK_LIST_STATUSES.has(raw.status)) {
      return new Error(`status must be one of: ${[...TASK_LIST_STATUSES].join(', ')}`);
    }
    query.status = raw.status as TaskStatus;
  }
  if (raw.since !== undefined) {
    const parsed = Date.parse(raw.since);
    if (Number.isNaN(parsed)) {
      return new Error('since must be an ISO 8601 date');
    }
    query.since = new Date(parsed);
  }
  return query;
}

/**
 * Parse the `GET /api/tasks/archive` query. `before` accepts an ISO 8601 date
 * or raw epoch-ms; `limit` a positive integer; `cursor` an opaque continuation
 * token (validated by the archive read path, not here).
 */
export function parseArchiveQuery(raw: {
  limit?: string;
  before?: string;
  cursor?: string;
}): ReadArchivedTasksQuery | Error {
  const query: ReadArchivedTasksQuery = {};
  if (raw.limit !== undefined) {
    if (!/^\d+$/.test(raw.limit) || Number(raw.limit) < 1) {
      return new Error('limit must be a positive integer');
    }
    query.limit = Number(raw.limit);
  }
  if (raw.before !== undefined) {
    const beforeMs = /^\d+$/.test(raw.before) ? Number(raw.before) : Date.parse(raw.before);
    if (Number.isNaN(beforeMs)) {
      return new Error('before must be an ISO 8601 date or epoch milliseconds');
    }
    query.beforeMs = beforeMs;
  }
  if (raw.cursor !== undefined && raw.cursor !== '') {
    query.cursor = raw.cursor;
  }
  return query;
}

/**
 * Apply the `status` / `since` filters, preserving the store's listing order.
 * Identity-preserving when no filter is set so the no-params response stays
 * byte-identical to the historical full listing.
 */
export function filterTaskList(tasks: Task[], query: TaskListQuery): Task[] {
  if (query.status === undefined && query.since === undefined) return tasks;
  return tasks.filter((task) => {
    if (query.status !== undefined && task.status !== query.status) return false;
    if (query.since !== undefined && task.updatedAt.getTime() < query.since.getTime()) return false;
    return true;
  });
}

/** Apply `offset`/`limit` over the (filtered) listing order. */
export function sliceTaskList(tasks: Task[], query: TaskListQuery): Task[] {
  if (query.offset === undefined && query.limit === undefined) return tasks;
  const start = query.offset ?? 0;
  return tasks.slice(start, query.limit !== undefined ? start + query.limit : undefined);
}

function normalizeTaskForApi(
  task: Task,
  maxHoldMs: number = DEFAULT_MAX_COMPLETION_HOLD_MS,
): ApiTask {
  let changed = false;
  const sessions = task.sessions.map((session) => {
    const worktreeHealth = normalizeTerminalWorktreeHealth(task.status, session.worktreeHealth);
    if (worktreeHealth === session.worktreeHealth) return session;
    changed = true;
    return { ...session, worktreeHealth };
  });

  const { completionHold, ...taskWithoutHold } = task;
  const holdView = toCompletionHoldView(completionHold, maxHoldMs);
  const base: ApiTask = {
    ...taskWithoutHold,
    sessions: changed ? sessions : task.sessions,
    taskId: task.id,
    ...(holdView ? { completionHold: holdView } : {}),
  };
  // Structured terminal-transition receipt (issue #2847). Projecting rather than
  // relying on the raw spread lets a terminal task persisted before the field
  // existed surface an explicit `unknown_legacy` receipt instead of nothing.
  const terminalReceipt = projectTerminalReceipt(task);
  return terminalReceipt ? { ...base, terminalReceipt } : base;
}

function withSuppressionFlag<
  T extends { sessions: Array<{ tmuxSession: string; lastStatus?: SessionInfo['lastStatus'] }> },
>(
  task: T,
  tracker: { isSuppressed(tmuxSession: string): boolean },
): T | (T & { suppressed: true }) {
  const hasSuppressedSession = task.sessions.some(
    (s) => s.lastStatus !== 'completed' && s.lastStatus !== 'aborted' && tracker.isSuppressed(s.tmuxSession),
  );
  return hasSuppressedSession ? { ...task, suppressed: true } : task;
}

function normalizeTaskEdges(value: unknown, field: 'blocks' | 'blocked_by'): TaskDependencyEdge[] {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array`);
  }
  if (value.length > MAX_TASK_EDGE_COUNT) {
    throw new Error(`${field} cannot contain more than ${MAX_TASK_EDGE_COUNT} edges`);
  }

  const out: TaskDependencyEdge[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new Error(`${field} entries must be strings`);
    }
    const edge = normalizeTaskEdge(raw, field);
    if (seen.has(edge)) continue;
    seen.add(edge);
    out.push(edge);
  }
  return out;
}

function normalizeTaskEdge(raw: string, field: 'blocks' | 'blocked_by'): TaskDependencyEdge {
  const edge = raw.trim();
  if (edge.length === 0) {
    throw new Error(`${field} entries must not be empty`);
  }
  if (edge.length > MAX_TASK_EDGE_LENGTH) {
    throw new Error(`${field} entries must be ${MAX_TASK_EDGE_LENGTH} characters or fewer`);
  }
  if (edge.startsWith('task:')) {
    const id = edge.slice('task:'.length).trim();
    if (!id) throw new Error(`${field} task edges must include an id`);
    if (id !== edge.slice('task:'.length)) throw new Error(`${field} task edge ids must not have surrounding whitespace`);
    return `task:${id}`;
  }
  if (edge.startsWith('milestone:')) {
    const text = edge.slice('milestone:'.length).trim();
    if (!text) throw new Error(`${field} milestone edges must include text`);
    return `milestone:${text}`;
  }
  throw new Error(`${field} entries must start with task: or milestone:`);
}

function parseTaskMetadataIntent(raw: unknown): TaskMetadataIntent | undefined | Error {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return new Error('metadata must be an object');
  }
  const intent = (raw as { intent?: unknown }).intent;
  if (intent === undefined) return undefined;
  if (intent === 'keep_as_duplicate') return intent;
  return new Error('metadata.intent must be "keep_as_duplicate"');
}

/**
 * #3644: `playbook.parameterValues` — the named playbook parameters
 * (`kookr spawn --param key=value`). `prompt` is reserved for the top-level
 * prompt field so a wrapper launch has exactly one source for it.
 */
function parsePlaybookParameterValues(raw: unknown): Record<string, string> | Error {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return new Error('playbook.parameterValues must be an object of strings');
  }
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '') {
      return new Error('playbook.parameterValues keys must be non-empty');
    }
    if (name === 'prompt') {
      return new Error('playbook.parameterValues must not contain prompt; send it as the top-level prompt field');
    }
    if (typeof value !== 'string') {
      return new Error(`playbook.parameterValues.${name} must be a string`);
    }
    values[name] = value;
  }
  return values;
}

function parseLaunchDependencies(value: unknown): LaunchDependency[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('dependencies must be an array when supplied');
  return value.map((item) => {
    if (!isLaunchDependency(item)) {
      throw new Error(`Unsupported launch dependency: ${String(item)}`);
    }
    return item;
  });
}

function isLaunchDependency(value: unknown): value is LaunchDependency {
  return typeof value === 'string' && (LAUNCH_DEPENDENCIES as readonly string[]).includes(value);
}

function isLaunchDependencyValidationError(err: unknown): err is Error {
  return err instanceof Error
    && (err.message === 'dependencies must be an array when supplied'
      || err.message.startsWith('Unsupported launch dependency:'));
}

/** Longest `note` accepted by `POST /api/tasks/:id/reopen` (issue #4227). */
export const REOPEN_NOTE_MAX_CHARS = 8000;

/**
 * Read the optional `{ "note": "<text>" }` body of `POST /api/tasks/:id/reopen`.
 * An empty body, or one without `note`, means no note; `{ "note": null }` asks to
 * clear the stored note (issue #4265); anything else that is not a non-blank
 * string of at most {@link REOPEN_NOTE_MAX_CHARS} characters is refused.
 */
export function parseReopenNote(raw: string): { ok: true; note?: string | null } | { ok: false; error: string } {
  if (raw.trim() === '') return { ok: true };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'body must be JSON: { "note": "<text>" }' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object: { "note": "<text>" }' };
  }
  const note = (body as { note?: unknown }).note;
  if (note === undefined) return { ok: true };
  if (note === null) return { ok: true, note: null };
  if (typeof note !== 'string' || note.trim() === '') {
    return { ok: false, error: 'note must be a non-empty string, or null to clear the stored note' };
  }
  const trimmed = note.trim();
  if (trimmed.length > REOPEN_NOTE_MAX_CHARS) {
    return { ok: false, error: `note is longer than ${REOPEN_NOTE_MAX_CHARS} characters` };
  }
  return { ok: true, note: trimmed };
}
