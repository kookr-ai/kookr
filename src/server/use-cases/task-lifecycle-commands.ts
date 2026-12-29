import { appendFile, mkdir, rm, readdir } from 'node:fs/promises';
import { isLiveChainTip, LIVE_CHAIN_TIP_DELETE_ERROR } from '../../shared/contracts/playbook-chain.js';
import { dirname, join } from 'node:path';
import type { AgentActivityMeta, AgentEvent } from '../../core/types.js';
import type { Monitor } from '../../core/monitor.js';
import type { Task, TaskCompletionFeedback, TaskStore } from '../../core/tasks.js';
import { InvalidTransitionError, TaskCleanupInProgressError } from '../../core/tasks.js';
import { isTerminalStatus } from '../../core/task-status.js';
import { redactSecrets } from '../../core/redact-secrets.js';
import type { DeferredInteractionLogWriter } from '../../core/interaction-log.js';
import { nowISO } from '../../core/interaction-log.js';
import type { ServerMessage } from '../../shared/contracts/messages.js';
import type { LaunchOpts, LaunchResult } from '../launch-service.js';
import type { ScheduleService } from '../schedule-service.js';
import type { RalphLoopService } from '../ralph-loop-service.js';
import type { LifecycleDeps, TryPromotePending } from '../agent-lifecycle.js';
import {
  cleanupSessionResources,
  completeTask as completeTaskImpl,
  cancelTask as cancelTaskImpl,
} from '../agent-lifecycle.js';
import { buildTaskCompletionMetadata } from '../completion-metadata.js';
import { getSnapshotAgentsForClient } from './get-snapshot.js';
import { deleteTask, type DeleteTaskDeps } from './delete-task.js';
import { writeFeedbackBundle } from './write-feedback-bundle.js';
import { writeTaskSnapshotBundle } from './write-task-snapshot-bundle.js';
import { requestTaskReflect } from './request-task-reflect.js';
import { describeReopenResume, hasResumableSession } from '../resume-context.js';
import type { ReopenResumeReport } from '../../shared/contracts/supervisor-actions.js';
import { hungTaskReportPrefix } from '../hung-task-report-paths.js';
import { firstHookMissReportPrefix } from '../first-hook-miss-report-paths.js';
import { emptyClaudeAccountRegistry, type ClaudeAccountRegistry } from '../../core/claude-accounts.js';
import {
  switchClaudeAccount as switchClaudeAccountImpl,
  type SwitchClaudeAccountResult,
} from './switch-claude-account.js';

type RuntimeLifecycleDeps = LifecycleDeps & DeleteTaskDeps;

export interface TaskLifecycleCommandDeps {
  taskStore: TaskStore;
  monitor: Monitor;
  interactionLog?: DeferredInteractionLogWriter;
  scheduleService?: Pick<ScheduleService, 'recordTaskTerminalOutcome'>;
  ralphLoopService?: Pick<RalphLoopService, 'cancelLoop'>;
  launchTask?: (opts: LaunchOpts) => Promise<LaunchResult>;
  broadcastToAll?: (msg: ServerMessage) => void;
  activityMetaProvider?: { getActivityMeta(kookrSessionId: string): AgentActivityMeta | undefined };
  takePredeleteSnapshot?: () => Promise<void>;
  /**
   * Optional full dashboard snapshot after a bulk clear. Without this the UI
   * keeps showing deleted finished agents until the next timer tick, which
   * looks like a hang when clearCompleted also blocked the event loop for
   * many seconds. Wired by the WS router to `createSnapshotMessage`.
   */
  broadcastSnapshot?: () => void;
  getLifecycleDeps: () => RuntimeLifecycleDeps;
  /** Promotion pass; forward `firstTaskId` (the account switch relies on it, issue #4235). */
  tryPromotePending?: TryPromotePending;
  feedbackDir?: string;
  taskSnapshotDir?: string;
  /**
   * Where hung-task and first-hook-miss reap reports are written.
   * Typically `<kookrDir>/reports`.
   */
  reportsDir?: string;
  reflectWorktreesDir?: string;
  hooksDir?: string;
  auditLogPath?: string;
  readInteractionLogSnapshot?: () => Promise<import('../../core/interaction-log.js').InteractionEvent[]>;
  /** Named Claude account registry (account switching). Absent means only `host` exists. */
  loadClaudeAccounts?: () => ClaudeAccountRegistry;
}

export interface TaskDeletionAuditActor {
  source: 'websocket' | 'api' | 'unknown';
  actorId?: string;
}

interface TaskDeletionAuditOpts {
  actor?: TaskDeletionAuditActor;
}

interface TaskDeletionAuditRecord {
  action: 'deleteTask' | 'clearCompleted';
  actor?: TaskDeletionAuditActor;
  projectId?: string;
  includeTerminated?: boolean;
  count: number;
  deletedTaskIds: string[];
  targetTaskId?: string;
  outcome:
    | 'deleted'
    | 'not_found'
    | 'cleanup_in_progress'
    | 'cleared'
    | 'invalid_scope'
    | 'snapshot_failed'
    | 'live_chain_tip';
}

type TaskDeletionAuditRow = {
  type: 'task.deleteTask' | 'task.clearCompleted';
  timestamp: string;
  actor: TaskDeletionAuditActor;
  scope: { kind: 'project'; projectId: string } | { kind: 'all' };
  count: number;
  deletedTaskIds: string[];
  outcome: TaskDeletionAuditRecord['outcome'];
  taskId?: string;
  includeTerminated?: boolean;
};

type BatchAbortAuditRow = {
  type: 'task.batchAbort';
  timestamp: string;
  actor: TaskDeletionAuditActor;
  reason?: string;
  count: number;
  abortedTaskIds: string[];
  summary: BatchAbortSummary;
  results: Array<{ taskId: string; outcome: BatchAbortTaskOutcome }>;
};

export type TaskLifecycleCommandResult =
  | { outcome: 'completed'; task: Task }
  | { outcome: 'already_terminal'; task: Task }
  | { outcome: 'partial_ralph_completion'; task: Task }
  | { outcome: 'cancelled'; task: Task }
  | { outcome: 'reopened'; task: Task; resume: ReopenResumeReport }
  | { outcome: 'deleted' }
  | { outcome: 'cleared'; deletedTaskIds: string[] }
  | { outcome: 'not_found'; error: string }
  | { outcome: 'invalid'; code: string; error: string }
  | { outcome: 'snapshot_failed'; error: string };

const MAX_ABORT_REASON_LENGTH = 500;

/** Per-task outcome of a batch-abort request. Retries are idempotent: a task
 * that is already terminal (or missing) reports `already_terminal`/`not_found`
 * without a second state transition. */
export type BatchAbortTaskOutcome = 'aborted' | 'already_terminal' | 'not_found' | 'failed';

export interface BatchAbortTaskResult {
  taskId: string;
  outcome: BatchAbortTaskOutcome;
  /** Terminal status the task converged to (present for aborted / already_terminal). */
  status?: Task['status'];
  /** Failure detail for `failed` outcomes. */
  error?: string;
}

export interface BatchAbortSummary {
  /** Unique task IDs considered (after trimming + dedup). */
  total: number;
  aborted: number;
  already_terminal: number;
  not_found: number;
  failed: number;
}

export interface BatchAbortResult {
  results: BatchAbortTaskResult[];
  summary: BatchAbortSummary;
}

export class TaskLifecycleCommands {
  constructor(private readonly deps: TaskLifecycleCommandDeps) {}

  /**
   * Mark a task complete (issue #691; actor attribution added issue #1526
   * Phase B / FM12 — this is the exact call a supervisor needed and lacked
   * during the 2026-07-24 deadlock). Every outcome — including no-ops like
   * `already_terminal`/`not_found` — is audited when `auditLogPath` is
   * configured, mirroring `deleteTask`'s unconditional audit below: knowing
   * a supervisor *attempted* a no-op call is itself useful forensics.
   */
  async completeTask(
    taskId: string,
    opts: {
      feedback?: TaskCompletionFeedback;
      requestReflect?: boolean;
      cleanupWorktree?: boolean;
      /** Override completionPath (issue #1608). */
      completionPath?: import('../../core/lesson-decision.js').CompletionPath;
      lessonGateExempt?: string;
      decisionSatisfied?: boolean;
    } & TaskDeletionAuditOpts = {},
  ): Promise<TaskLifecycleCommandResult> {
    const result = await this.completeTaskInner(taskId, opts);
    await this.writeTaskCommandAudit('task.complete', taskId, result, opts.actor);
    return result;
  }

  private async completeTaskInner(
    taskId: string,
    opts: {
      feedback?: TaskCompletionFeedback;
      requestReflect?: boolean;
      cleanupWorktree?: boolean;
      completionPath?: import('../../core/lesson-decision.js').CompletionPath;
      lessonGateExempt?: string;
      decisionSatisfied?: boolean;
      actor?: TaskDeletionAuditOpts['actor'];
    },
  ): Promise<TaskLifecycleCommandResult> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { outcome: 'not_found', error: `Task not found: ${taskId}` };

    if (task.status === 'completed' || task.status === 'cancelled') {
      return { outcome: 'already_terminal', task };
    }

    if (isActiveRalphLoop(task)) {
      // Active Ralph loops own their task-level lifecycle. A user "complete"
      // click only ends the current iteration session; the Stop hook decides
      // whether to spawn the next iteration.
      await this.completeActiveRalphIteration(task);
      return {
        outcome: 'partial_ralph_completion',
        task: this.deps.taskStore.getTask(taskId) ?? task,
      };
    }

    if (task.status !== 'inProgress' && task.status !== 'terminated') {
      return {
        outcome: 'invalid',
        code: 'not_in_progress',
        error: `Cannot complete a task in status "${task.status}"; only in-progress or terminated tasks can be completed`,
      };
    }

    const preEvents = this.captureTaskEvents(task);

    // Infer actor source for completionPath. Stamp runs inside completeTaskImpl
    // before the pending signal is cleared, so signal provenance is still visible.
    const actorSource = opts.actor?.source;

    try {
      await completeTaskImpl(taskId, this.lifecycleDepsWithScheduleReporting(), {
        cleanupWorktree: opts.cleanupWorktree,
        actorSource,
        completionPath: opts.completionPath,
        lessonGateExempt: opts.lessonGateExempt,
        decisionSatisfied: opts.decisionSatisfied,
      });
      this.deps.taskStore.clearPendingSignal(taskId);
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        const current = this.deps.taskStore.getTask(taskId);
        if (current && isTerminalStatus(current.status)) {
          return { outcome: 'already_terminal', task: current };
        }
      }
      throw err;
    }

    this.finalizeCompletionMetadata(task, preEvents);

    if (opts.feedback) {
      await this.applyFeedback(taskId, sanitizeFeedback(opts.feedback), 'submit', opts.requestReflect);
    } else if (opts.requestReflect) {
      await this.requestReflectWithoutExplicitFeedback(taskId);
    }

    await this.deps.tryPromotePending?.();
    return {
      outcome: 'completed',
      task: this.deps.taskStore.getTask(taskId) ?? task,
    };
  }

  /**
   * Lifecycle deps whose schedule hook reports to this command's schedule
   * service. The lifecycle wrappers report the outcome they actually reached,
   * once: a completion the silent-failure guard reclassified as
   * `provider_transient` is reported as that failure, never as `completed`
   * (issue #4356). Reporting here as well would count the run twice.
   */
  private lifecycleDepsWithScheduleReporting(): RuntimeLifecycleDeps {
    const base = this.deps.getLifecycleDeps();
    const scheduleService = this.deps.scheduleService;
    if (!scheduleService) return base;
    return {
      ...base,
      recordScheduleTaskTerminal: (taskId, status, terminationReason) =>
        scheduleService.recordTaskTerminalOutcome(taskId, status, terminationReason),
    };
  }

  async cancelTask(taskId: string): Promise<TaskLifecycleCommandResult> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { outcome: 'not_found', error: `Task not found: ${taskId}` };

    if (isActiveRalphLoop(task)) {
      this.deps.ralphLoopService?.cancelLoop(task);
    }

    this.deps.taskStore.clearPendingSignal(taskId);
    await cancelTaskImpl(taskId, this.lifecycleDepsWithScheduleReporting());
    await this.deps.tryPromotePending?.();
    return {
      outcome: 'cancelled',
      task: this.deps.taskStore.getTask(taskId) ?? task,
    };
  }

  /**
   * Reopen a terminal task and relaunch it (issue #3671). Like
   * {@link completeTask}, every outcome is audited as a `task.reopen` row
   * when `auditLogPath` is configured, attributed to `opts.actor` (#3914).
   *
   * `opts.note` (issue #4227) is stored as the task's `reopenNote` once the
   * reopen is accepted, so the relaunch carries it whether it resumes the
   * conversation or starts again from the original prompt. `opts.note: null`
   * (issue #4265) clears a stored note instead, also only once the reopen is
   * accepted; `undefined` keeps whatever note the task already has.
   */
  async reopenTask(
    taskId: string,
    opts: {
      note?: string | null;
      /**
       * Whether this reopen asks the task for more work (default true): an
       * operator reopen. The interrupted-tasks recovery passes false, because
       * resuming a task a restart interrupted asks nothing new of it, and the
       * stamp would keep a hung delivered task from being completed (#1560).
       */
      recordNewWork?: boolean;
    } & TaskDeletionAuditOpts = {},
  ): Promise<TaskLifecycleCommandResult> {
    const recordNewWork = opts.recordNewWork !== false;
    const { result, priorProvenance } = await this.reopenTaskInner(taskId, opts.note, recordNewWork);
    await this.writeTaskCommandAudit('task.reopen', taskId, result, opts.actor, priorProvenance);
    return result;
  }

  private async reopenTaskInner(
    taskId: string,
    note: string | null | undefined,
    recordNewWork: boolean,
  ): Promise<{
    result: TaskLifecycleCommandResult;
    priorProvenance?: { priorTerminalSource: string; priorTerminalReason?: string; gapMs?: number };
  }> {
    // Only a terminal task can be reopened. The store also allows
    // `inProgress -> open`, so without this guard a reopen of a running task
    // would pend and promote it, launching a second agent beside the live one.
    const notReopenable = (current: Task | undefined): TaskLifecycleCommandResult | undefined => {
      if (!current) return { outcome: 'not_found', error: `Task not found: ${taskId}` };
      if (isTerminalStatus(current.status)) return undefined;
      return {
        outcome: 'invalid',
        code: 'task_not_terminal',
        error: `Task ${taskId} is ${current.status}; only a completed, terminated, or cancelled task can be reopened`,
      };
    };
    const before = this.deps.taskStore.getTask(taskId);
    const refusedBefore = notReopenable(before);
    if (refusedBefore || !before) return { result: refusedBefore! };
    // Decide what the relaunch does with the prior conversation BEFORE the
    // launch: promotion consumes the resume flag and appends a new session.
    const resume = await describeReopenResume(before, { activeRalphLoop: isActiveRalphLoop(before) });
    // That await can yield (a transcript existence check), so a concurrent
    // reopen may have re-queued the task meanwhile. Check again; from here to
    // pendTask nothing awaits, so the check and the transitions are atomic.
    const task = this.deps.taskStore.getTask(taskId);
    const refusedNow = notReopenable(task);
    if (refusedNow || !task) return { result: refusedNow! };
    // Capture prior close receipt BEFORE tryPromotePending so a relaunch failure
    // overwrite cannot erase the automated-sweep provenance (RFC §6).
    const priorTerminalReceipt = task.terminalReceipt;
    const isAutomatedPriorClose = Boolean(
      recordNewWork
      && priorTerminalReceipt
      && priorTerminalReceipt.source !== 'user'
      && priorTerminalReceipt.source !== 'unknown'
      && priorTerminalReceipt.source !== 'unknown_legacy',
    );
    const priorAtMs = priorTerminalReceipt ? Date.parse(priorTerminalReceipt.at) : NaN;
    const priorProvenance = isAutomatedPriorClose && priorTerminalReceipt
      ? {
          priorTerminalSource: priorTerminalReceipt.source,
          ...(priorTerminalReceipt.reason ? { priorTerminalReason: priorTerminalReceipt.reason } : {}),
          ...(Number.isFinite(priorAtMs) ? { gapMs: Math.max(0, Date.now() - priorAtMs) } : {}),
        }
      : undefined;
    // Reopening a terminal task must re-queue it, not merely un-terminate it.
    //
    // The bare `terminated -> open` transition is not durable on its own: the
    // task's dead sessions stay attached, so the very next liveness reconcile
    // pass sees an `open` task whose sessions are all done and immediately
    // drives it back to `terminated` (the "all sessions done" rule in
    // reconciliation.ts). That is the silent no-op operators saw — the Reopen
    // button appeared to do nothing because reconcile reclaimed the task within
    // a tick. An `open` task with no live session is also invisible in the
    // dashboard snapshot (only pending + terminal task-only rows are
    // synthesized), so even a durable `open` state would leave nothing on
    // screen to act on.
    //
    // Pending is the fix on both counts: it is exempt from reconcile's
    // auto-terminate branch, it renders as a `pending-<id>` row, and it is the
    // same queue the recovery paths use (reopenTask -> pendTask) to resume a
    // task with a fresh session. This mirrors "reopen, then launch a new agent"
    // (state-machine catalog) as a single operator action.
    // Resume the prior provider conversation instead of starting over from the
    // prompt — the operator reopening a task expects `claude resume`-style
    // continuity, not a blank restart. Gated to tasks that actually have a
    // recoverable conversation (a persisted provider session id); a task that
    // never got that far still launches fresh. Active Ralph loops are excluded:
    // each Ralph iteration is intentionally a fresh context driven by the loop
    // service, not a resumed conversation. The flag is consumed once by the
    // launch path (adapters that do not yet support resume degrade to a fresh
    // launch with a warning).
    try {
      this.deps.taskStore.reopenTask(taskId); // terminated -> open
    } catch (err) {
      if (!(err instanceof TaskCleanupInProgressError)) throw err;
      return {
        result: { outcome: 'invalid', code: 'task_cleanup_in_progress', error: err.message },
        priorProvenance,
      };
    }
    // Reopening a done task asks it for more work. Its merged pull request and
    // its "finished" signal describe the work it already did, so the
    // delivered-completion sweep must not close it again over them: without
    // this a reopened task was closed ~10 minutes later while still in use.
    // Stamped here, not in TaskStore.reopenTask, because crash recovery and
    // account switches call that one for tasks nobody asked more of; the
    // interrupted-tasks recovery opts out with `recordNewWork: false`.
    if (recordNewWork) this.deps.taskStore.markNewWorkRequested(taskId);
    // Set after the reopen succeeded, so a refused reopen leaves no request.
    // Likewise the operator's note: a refused reopen must not rewrite or clear it.
    if (typeof note === 'string') this.deps.taskStore.setReopenNote(taskId, note);
    else if (note === null) this.deps.taskStore.clearReopenNote(taskId);
    if (!isActiveRalphLoop(task) && hasResumableSession(task)) {
      this.deps.taskStore.requestResumeOnNextLaunch(taskId);
      // A resumed conversation gets this note once, on this relaunch.
      if (typeof note === 'string') this.deps.taskStore.requestReopenNoteOnNextResume(taskId);
    }
    const pended = this.deps.taskStore.pendTask(taskId); // open -> pending
    // Launch immediately when a slot is free so the task visibly resumes rather
    // than only reappearing on the next periodic snapshot; if capacity is full
    // or automation is drained it stays queued as pending (still visible).
    await this.deps.tryPromotePending?.();
    const reopened = this.deps.taskStore.getTask(taskId) ?? pended;
    // The awaited promotion may already have failed the relaunch (e.g. an
    // unreadable opencode session DB on resume) and cancelled the task. Report
    // that instead of a silent success, so the operator sees why it stopped.
    const receipt = reopened.terminalReceipt;
    if (reopened.status === 'cancelled' && receipt?.reason === 'launch_failure') {
      return {
        result: {
          outcome: 'invalid',
          code: 'reopen_launch_failed',
          error: `Task ${taskId} was reopened but its relaunch failed: ${receipt.detail ?? 'unknown launch error'}`,
        },
        priorProvenance,
      };
    }
    return { result: { outcome: 'reopened', task: reopened, resume }, priorProvenance };
  }

  /**
   * Move a claude-code task to another named Claude account; a running task is
   * relaunched in place and resumes its conversation. See
   * {@link switchClaudeAccountImpl}. Audited as a `task.claudeAccountSwitch` row.
   */
  async switchClaudeAccount(
    taskId: string,
    account: string,
    opts: TaskDeletionAuditOpts = {},
  ): Promise<SwitchClaudeAccountResult> {
    return switchClaudeAccountImpl(
      {
        taskStore: this.deps.taskStore,
        loadClaudeAccounts: this.deps.loadClaudeAccounts ?? emptyClaudeAccountRegistry,
        getLifecycleDeps: this.deps.getLifecycleDeps,
        ...(this.deps.tryPromotePending ? { tryPromotePending: this.deps.tryPromotePending } : {}),
        ...(this.deps.auditLogPath ? { auditLogPath: this.deps.auditLogPath } : {}),
      },
      taskId,
      account,
      opts.actor ? { actor: opts.actor } : {},
    );
  }

  /**
   * Idempotent batch abort (issue #1325). Accepts explicit task IDs and an
   * operator reason, aborts every still-active task (interrupting its live
   * sessions via the same {@link cancelTask} path the UI uses), and returns a
   * per-task result so callers can report partial failures.
   *
   * Idempotency: the eligible set is filtered to non-terminal tasks *before*
   * any teardown, so retrying the same request never drives a second state
   * transition and never re-tears-down a session. A retry of an already-aborted
   * set reports every task as `already_terminal` and — because nothing
   * transitioned — writes no new audit record. IDs are trimmed and de-duplicated
   * so a list that repeats the same task aborts it once.
   */
  async batchAbortTasks(
    taskIds: readonly string[],
    opts: { reason?: string } & TaskDeletionAuditOpts = {},
  ): Promise<BatchAbortResult> {
    const orderedIds = dedupeTaskIds(taskIds);
    const results: BatchAbortTaskResult[] = [];
    for (const taskId of orderedIds) {
      results.push(await this.abortSingleTask(taskId));
    }

    const summary = summarizeBatchAbort(orderedIds.length, results);
    // Audit any batch that did something or attempted-and-failed a teardown —
    // an all-fail batch (e.g. the daemon is down) is the case most worth a
    // record. A pure no-op (only already-terminal / missing tasks) writes
    // nothing, so retrying an already-aborted set never appends a duplicate row.
    if (summary.aborted > 0 || summary.failed > 0) {
      await this.writeBatchAbortAudit({
        actor: opts.actor,
        reason: normalizeAbortReason(opts.reason),
        results,
        summary,
      });
    }
    return { results, summary };
  }

  private async abortSingleTask(taskId: string): Promise<BatchAbortTaskResult> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { taskId, outcome: 'not_found' };
    // Terminal tasks are a safe no-op: no transition, no session teardown, no
    // audit row. This is the crux of retry-idempotency.
    if (isTerminalStatus(task.status)) {
      return { taskId, outcome: 'already_terminal', status: task.status };
    }
    try {
      const result = await this.cancelTask(taskId);
      switch (result.outcome) {
        case 'cancelled':
          return { taskId, outcome: 'aborted', status: result.task.status };
        case 'not_found':
          return { taskId, outcome: 'not_found' };
        default:
          return {
            taskId,
            outcome: 'failed',
            error: `unexpected cancel outcome: ${result.outcome}`,
          };
      }
    } catch (err) {
      // A concurrent aborter may have raced this task to terminal between the
      // guard above and the cancel transition; that is still a safe no-op.
      const current = this.deps.taskStore.getTask(taskId);
      if (current && isTerminalStatus(current.status)) {
        return { taskId, outcome: 'already_terminal', status: current.status };
      }
      return {
        taskId,
        outcome: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async deleteTask(
    taskId: string,
    opts: { gcFeedbackBundle?: boolean } & TaskDeletionAuditOpts = {},
  ): Promise<TaskLifecycleCommandResult> {
    const task = this.deps.taskStore.getTask(taskId);
    // A playbook chain's live tip holds the chain's only state until its
    // successor exists (RFC rfc-playbook-chains): refuse rather than lose it.
    if (task && isLiveChainTip(task, this.deps.taskStore.viewTasks())) {
      await this.writeTaskDeletionAudit({
        action: 'deleteTask',
        actor: opts.actor,
        projectId: task.projectId,
        count: 0,
        deletedTaskIds: [],
        targetTaskId: taskId,
        outcome: 'live_chain_tip',
      });
      return { outcome: 'invalid', code: 'live_chain_tip', error: LIVE_CHAIN_TIP_DELETE_ERROR };
    }
    let deleted: boolean;
    try {
      deleted = await deleteTask(this.deps.getLifecycleDeps(), taskId);
    } catch (err) {
      if (!(err instanceof TaskCleanupInProgressError)) throw err;
      await this.writeTaskDeletionAudit({
        action: 'deleteTask',
        actor: opts.actor,
        projectId: task?.projectId,
        count: 0,
        deletedTaskIds: [],
        targetTaskId: taskId,
        outcome: 'cleanup_in_progress',
      });
      return {
        outcome: 'invalid',
        code: 'task_cleanup_in_progress',
        error: err.message,
      };
    }
    await this.writeTaskDeletionAudit({
      action: 'deleteTask',
      actor: opts.actor,
      projectId: task?.projectId,
      count: deleted ? 1 : 0,
      deletedTaskIds: deleted ? [taskId] : [],
      targetTaskId: taskId,
      outcome: deleted ? 'deleted' : 'not_found',
    });
    if (!deleted) return { outcome: 'not_found', error: `Task not found: ${taskId}` };
    if (opts.gcFeedbackBundle !== false) this.gcFeedbackBundle(taskId);
    return { outcome: 'deleted' };
  }

  async clearFinishedTasks(
    opts: { includeTerminated?: boolean; projectId?: string } & TaskDeletionAuditOpts = {},
  ): Promise<TaskLifecycleCommandResult> {
    const projectId = opts.projectId?.trim();
    if (opts.projectId !== undefined && !projectId) {
      await this.writeTaskDeletionAudit({
        action: 'clearCompleted',
        actor: opts.actor,
        includeTerminated: opts.includeTerminated === true,
        count: 0,
        deletedTaskIds: [],
        outcome: 'invalid_scope',
      });
      return { outcome: 'cleared', deletedTaskIds: [] };
    }
    // viewTasks: no structuredClone of the whole store just to filter finished
    // records. With hundreds of completed tasks, listTasks() alone was ~50ms+
    // of event-loop block before the predelete export even started.
    const allTasks = this.deps.taskStore.viewTasks();
    const isClearable = (task: Task, chainContext: readonly Task[]): boolean => {
      if (projectId && task.projectId !== projectId) return false;
      if (task.launchAdmission?.status === 'probing') return false;
      // Never sweep a playbook chain's live tip; it is still needed to launch
      // the next iteration (RFC rfc-playbook-chains).
      if (isLiveChainTip(task, chainContext)) return false;
      if (task.status === 'completed' || task.status === 'cancelled') return true;
      return opts.includeTerminated === true && task.status === 'terminated';
    };
    const toClear = allTasks.filter((task) => isClearable(task, allTasks));
    if (toClear.length === 0) {
      await this.writeTaskDeletionAudit({
        action: 'clearCompleted',
        actor: opts.actor,
        projectId,
        includeTerminated: opts.includeTerminated === true,
        count: 0,
        deletedTaskIds: [],
        outcome: 'cleared',
      });
      return { outcome: 'cleared', deletedTaskIds: [] };
    }

    if (this.deps.takePredeleteSnapshot) {
      try {
        await this.deps.takePredeleteSnapshot();
      } catch (err) {
        console.error('[clearCompleted] predelete snapshot failed, aborting delete to prevent unrecoverable data loss:', err);
        await this.writeTaskDeletionAudit({
          action: 'clearCompleted',
          actor: opts.actor,
          projectId,
          includeTerminated: opts.includeTerminated === true,
          count: 0,
          deletedTaskIds: [],
          outcome: 'snapshot_failed',
        });
        return {
          outcome: 'snapshot_failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Snapshot only needs ids + status filter; capture reflect sources before
    // we start mutating the store.
    const inFlightReflectSourceIds = this.inFlightReflectSourceIds();
    const deletedTaskIds: string[] = [];
    // Yield every batch so WebSocket ping/pong and other clients stay alive
    // while sweeping hundreds of finished tasks (otherwise the dashboard
    // connection dies mid-clear and the operator sees a disconnect).
    const CLEAR_BATCH_SIZE = 25;
    // `toClear` was chosen before the awaits above and below. Another handler
    // can reopen a task (completed -> open -> inProgress) while we wait, so
    // re-read the live store after every await and delete only tasks that are
    // still clearable now (issue #4378). Chain-tip context stays the original
    // listing: deleting an older finished iteration mid-sweep must not turn a
    // predecessor into a "live tip" and change what the sweep keeps.
    let liveById = new Map<string, Task>();
    for (let i = 0; i < toClear.length; i++) {
      if (i > 0 && i % CLEAR_BATCH_SIZE === 0) {
        await yieldToEventLoop();
      }
      if (i % CLEAR_BATCH_SIZE === 0) {
        liveById = new Map(this.deps.taskStore.viewTasks().map((t) => [t.id, t]));
      }
      const current = liveById.get(toClear[i]!.id);
      if (!current || !isClearable(current, allTasks)) continue;
      const shouldGcFeedbackBundle = !inFlightReflectSourceIds.has(current.id);
      try {
        this.deleteFinishedTaskRecord(current, { gcFeedbackBundle: shouldGcFeedbackBundle });
        deletedTaskIds.push(current.id);
      } catch {
        // Concurrent delete/race: task already gone — skip.
      }
    }

    await this.writeTaskDeletionAudit({
      action: 'clearCompleted',
      actor: opts.actor,
      projectId,
      includeTerminated: opts.includeTerminated === true,
      count: deletedTaskIds.length,
      deletedTaskIds,
      outcome: 'cleared',
    });
    this.broadcastClearCompleted(deletedTaskIds.length, projectId);
    // Push a full snapshot so the SPA drops finished agents immediately
    // instead of waiting for the next 1–5s timer broadcast.
    if (deletedTaskIds.length > 0) {
      try {
        this.deps.broadcastSnapshot?.();
      } catch (err) {
        console.warn(
          '[clearCompleted] post-clear snapshot broadcast failed:',
          err instanceof Error ? err.message : err,
        );
      }
    }
    return { outcome: 'cleared', deletedTaskIds };
  }

  async setTaskFeedback(taskId: string, feedback: TaskCompletionFeedback): Promise<TaskLifecycleCommandResult> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { outcome: 'not_found', error: `Task not found: ${taskId}` };
    await this.applyFeedback(taskId, sanitizeFeedback(feedback), 'amend');
    return { outcome: 'completed', task: this.deps.taskStore.getTask(taskId) ?? task };
  }

  async requestTaskReflect(taskId: string, direction: 'up' | 'down'): Promise<TaskLifecycleCommandResult> {
    if (!this.deps.reflectWorktreesDir || !this.deps.launchTask) {
      console.warn('[requestTaskReflect] missing deps; ignoring');
      return { outcome: 'invalid', code: 'reflect_unavailable', error: 'Task reflection is not configured' };
    }
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { outcome: 'not_found', error: `Task not found: ${taskId}` };
    if (!task.completionFeedback) {
      console.warn(`[requestTaskReflect] task ${taskId} has no feedback; ignoring`);
      return { outcome: 'invalid', code: 'missing_feedback', error: 'Task has no completion feedback' };
    }

    const bundlePath = await findLatestBundleDir(this.deps.feedbackDir, taskId);
    if (!bundlePath) {
      console.warn(`[requestTaskReflect] no bundle found for ${taskId}; ignoring`);
      return { outcome: 'invalid', code: 'missing_bundle', error: 'Task has no feedback bundle' };
    }

    const result = await requestTaskReflect(
      { sourceTaskId: taskId, bundlePath, direction },
      {
        taskStore: this.deps.taskStore,
        reflectWorktreesDir: this.deps.reflectWorktreesDir,
        launchTask: this.deps.launchTask,
      },
    );
    if (!result.spawned) {
      console.warn(`[requestTaskReflect] spawn declined: ${result.reason}`);
    } else {
      console.log(`[requestTaskReflect] spawned reflect ${result.reflectTaskId} for ${taskId} (${direction})`);
    }

    return { outcome: 'completed', task };
  }

  async requestTaskSnapshotReflect(taskId: string, hint?: string): Promise<TaskLifecycleCommandResult> {
    if (
      !this.deps.taskSnapshotDir ||
      !this.deps.hooksDir ||
      !this.deps.readInteractionLogSnapshot ||
      !this.deps.reflectWorktreesDir ||
      !this.deps.launchTask
    ) {
      console.warn('[requestTaskSnapshotReflect] missing deps; ignoring');
      return { outcome: 'invalid', code: 'snapshot_reflect_unavailable', error: 'Task snapshot reflection is not configured' };
    }

    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return { outcome: 'not_found', error: `Task not found: ${taskId}` };

    const sessionIds = new Set(task.sessions.map((session) => session.tmuxSession));
    const agentStates = getSnapshotAgentsForClient({
      monitor: this.deps.monitor,
      activityMetaProvider: this.deps.activityMetaProvider,
      pendingSignalProvider: this.deps.taskStore,
    }).filter((agent) => sessionIds.has(agent.agentId));
    const sessionEvents = Object.fromEntries(
      task.sessions.map((session) => [
        session.tmuxSession,
        this.deps.monitor.getAgentEvents(session.tmuxSession),
      ]),
    );
    const agentId = task.sessions[0]?.tmuxSession ?? '';

    // Free-text hint the user typed when clicking Reflect (e.g. "liked being
    // asked for e2e tests"). Optional; blank input reflects with no hint.
    const normalizedHint = hint?.trim() || undefined;

    await this.deps.interactionLog?.append({
      type: 'task_reflect_requested',
      taskId,
      agentId,
      mode: 'snapshot',
      ...(normalizedHint ? { hint: normalizedHint } : {}),
      timestamp: nowISO(),
    });

    let bundlePath: string;
    try {
      const result = await writeTaskSnapshotBundle(task, {
        taskSnapshotDir: this.deps.taskSnapshotDir,
        hooksDir: this.deps.hooksDir,
        readInteractionLog: this.deps.readInteractionLogSnapshot,
        agentStates,
        sessionEvents,
        userHint: normalizedHint,
      });
      bundlePath = result.bundlePath;
    } catch (err) {
      console.warn(`[requestTaskSnapshotReflect] bundle write failed for ${taskId}:`, err);
      return {
        outcome: 'snapshot_failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const result = await requestTaskReflect(
      { sourceTaskId: taskId, bundlePath, direction: 'review', kind: 'snapshot' },
      {
        taskStore: this.deps.taskStore,
        reflectWorktreesDir: this.deps.reflectWorktreesDir,
        launchTask: this.deps.launchTask,
      },
    );
    if (result.spawned) {
      console.log(`[requestTaskSnapshotReflect] spawned reflect ${result.reflectTaskId} for ${taskId}`);
    } else {
      console.warn(`[requestTaskSnapshotReflect] spawn declined for ${taskId}: ${result.reason}`);
    }

    return { outcome: 'completed', task };
  }

  private async completeActiveRalphIteration(task: Task): Promise<void> {
    for (const session of task.sessions) {
      if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
        // Non-terminal session handoff: keep the old parent transcript registered
        // until task termination so periodic scans never drop parent totals (#4549).
        await cleanupSessionResources(session.tmuxSession, this.deps.getLifecycleDeps(), {
          skipTranscriptUnregister: true,
        });
        this.deps.taskStore.updateSession(task.id, session.tmuxSession, { lastStatus: 'completed' });
      }
    }
  }

  private captureTaskEvents(task: Task): AgentEvent[] {
    const preEvents: AgentEvent[] = [];
    for (const session of task.sessions) {
      preEvents.push(...this.deps.monitor.getAgentEvents(session.tmuxSession));
    }
    return preEvents;
  }

  private async applyFeedback(
    taskId: string,
    feedback: TaskCompletionFeedback,
    mode: 'submit' | 'amend',
    requestReflect?: boolean,
  ): Promise<void> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return;
    const changed = this.deps.taskStore.setCompletionFeedback(taskId, feedback);
    if (!changed) return;

    const agentId = task.sessions[0]?.tmuxSession ?? '';
    await this.deps.interactionLog?.append({
      type: mode === 'submit' ? 'task_feedback_submitted' : 'task_feedback_amended',
      taskId,
      agentId,
      rating: feedback.rating,
      ...(feedback.note !== undefined ? { note: feedback.note } : {}),
      ...(feedback.downReason !== undefined ? { downReason: feedback.downReason } : {}),
      timestamp: nowISO(),
    });

    const bundlePath = await this.writeFeedbackBundleSnapshot(task, feedback);
    const shouldReflect = requestReflect ?? feedback.rating === 'down';
    if (shouldReflect && bundlePath) {
      await this.spawnTaskReflect(taskId, bundlePath, feedback.rating);
    }
  }

  private async requestReflectWithoutExplicitFeedback(taskId: string): Promise<void> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) return;
    const feedback: TaskCompletionFeedback = { rating: 'up' };
    const bundlePath = await this.writeFeedbackBundleSnapshot(task, feedback);
    if (!bundlePath) return;
    await this.spawnTaskReflect(taskId, bundlePath, feedback.rating);
  }

  private async writeFeedbackBundleSnapshot(
    task: Task,
    feedback: TaskCompletionFeedback,
  ): Promise<string | undefined> {
    if (
      !this.deps.feedbackDir ||
      !this.deps.hooksDir ||
      !this.deps.readInteractionLogSnapshot
    ) {
      return undefined;
    }
    try {
      const result = await writeFeedbackBundle(task, feedback, {
        feedbackDir: this.deps.feedbackDir,
        hooksDir: this.deps.hooksDir,
        readInteractionLog: this.deps.readInteractionLogSnapshot,
      });
      return result.bundlePath;
    } catch (err) {
      console.warn(`[feedback] bundle write failed for ${task.id}:`, err);
      return undefined;
    }
  }

  private async spawnTaskReflect(
    taskId: string,
    bundlePath: string,
    direction: 'up' | 'down',
  ): Promise<void> {
    if (!this.deps.reflectWorktreesDir || !this.deps.launchTask) return;
    const result = await requestTaskReflect(
      { sourceTaskId: taskId, bundlePath, direction },
      {
        taskStore: this.deps.taskStore,
        reflectWorktreesDir: this.deps.reflectWorktreesDir,
        launchTask: this.deps.launchTask,
      },
    );
    if (result.spawned) {
      console.log(`[feedback] auto-reflect spawned ${result.reflectTaskId} for ${taskId}`);
    } else {
      console.log(`[feedback] auto-reflect skipped for ${taskId}: ${result.reason}`);
    }
  }

  private finalizeCompletionMetadata(task: Task | undefined, preEvents: AgentEvent[]): void {
    if (!task || preEvents.length === 0) return;

    void (async () => {
      const completionMetadata = await buildTaskCompletionMetadata(task, preEvents);
      if (!this.deps.taskStore.getTask(task.id)) return;

      this.deps.taskStore.setCompletionDigest(task.id, completionMetadata.digest);
      if (completionMetadata.taskTokenUsage) {
        this.deps.taskStore.updateTokenUsage(task.id, completionMetadata.taskTokenUsage);
      }

      const taskName = task.name ?? 'Task';
      this.deps.broadcastToAll?.({
        type: 'alert',
        agentId: task.sessions[0]?.tmuxSession ?? '',
        summary: `Completed: ${taskName} — ${completionMetadata.digest.bullets[0]}`,
        details: completionMetadata.digest.bullets.slice(1).join(' · '),
        severity: 'info',
      });

      const state = getSnapshotAgentsForClient({
        monitor: this.deps.monitor,
        activityMetaProvider: this.deps.activityMetaProvider,
        pendingSignalProvider: this.deps.taskStore,
      })
        .find((agent) => agent.taskId === task.id);
      if (state) {
        this.deps.broadcastToAll?.({ type: 'update', agentId: state.agentId, state });
      }
    })().catch((err) => {
      console.warn(
        `[completion] metadata finalization failed for ${task.id}:`,
        err instanceof Error ? err.message : err,
      );
    });
  }

  private inFlightReflectSourceIds(): Set<string> {
    const ids = new Set<string>();
    for (const task of this.deps.taskStore.viewTasks()) {
      if (task.reflectMeta?.sourceTaskId && !isTerminalStatus(task.status)) {
        ids.add(task.reflectMeta.sourceTaskId);
      }
    }
    return ids;
  }

  private gcFeedbackBundle(taskId: string): void {
    if (!this.deps.feedbackDir) return;
    const bundleTaskDir = join(this.deps.feedbackDir, taskId);
    rm(bundleTaskDir, { recursive: true, force: true }).catch(() => {});
  }

  private gcTaskSnapshotBundle(taskId: string): void {
    if (!this.deps.taskSnapshotDir) return;
    const bundleTaskDir = join(this.deps.taskSnapshotDir, taskId);
    rm(bundleTaskDir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Remove the hung-task reap reports for a deleted task (issue #2126). The
   * reaper writes `reports/hung-task-<taskId>-<slug>.md`; unlike the feedback
   * and snapshot bundles these were never GC'd, so on a long-lived daemon they
   * outlived the very task they describe. The prefix comes from the shared
   * `hungTaskReportPrefix` so writer and sweeper stay in lockstep; its trailing
   * `-` bounds the id, and task ids are fixed-length UUIDs, so one task's prefix
   * can never match another task's reports. Restrict to the reaper's `.md`
   * output — any non-`.md` entry is ignored. Reports live flat in one dir, so
   * unlike the per-task-subdir bundle GCs this scans + filters by prefix.
   * Fail-open like the sibling GCs — a report-delete failure must not block the
   * record deletion.
   */
  private gcHungTaskReports(taskId: string): void {
    const reportsDir = this.deps.reportsDir;
    if (!reportsDir) return;
    const prefix = hungTaskReportPrefix(taskId);
    void (async () => {
      let entries: string[];
      try {
        entries = await readdir(reportsDir);
      } catch {
        return; // reports dir absent → nothing to GC
      }
      await Promise.all(
        entries
          .filter((name) => name.startsWith(prefix) && name.endsWith('.md'))
          .map((name) => rm(join(reportsDir, name), { force: true }).catch(() => {})),
      );
    })();
  }

  /**
   * Remove the first-hook-miss reap reports for a deleted task (issue #2227).
   * The reaper writes `reports/first-hook-miss-<taskId>-<slug>.md`; unlike the
   * feedback and snapshot bundles these were never GC'd, so on a long-lived
   * daemon they outlived the very task they describe. The prefix comes from the
   * shared `firstHookMissReportPrefix` so writer and sweeper stay in lockstep;
   * its trailing `-` bounds the id, and task ids are fixed-length UUIDs, so one
   * task's prefix can never match another task's reports. Restrict to the
   * reaper's `.md` output — any non-`.md` entry is ignored. Reports live flat in
   * one dir, so unlike the per-task-subdir bundle GCs this scans + filters by
   * prefix. Fail-open like the sibling GCs — a report-delete failure must not
   * block the record deletion.
   */
  private gcFirstHookMissReports(taskId: string): void {
    const reportsDir = this.deps.reportsDir;
    if (!reportsDir) return;
    const prefix = firstHookMissReportPrefix(taskId);
    void (async () => {
      let entries: string[];
      try {
        entries = await readdir(reportsDir);
      } catch {
        return; // reports dir absent → nothing to GC
      }
      await Promise.all(
        entries
          .filter((name) => name.startsWith(prefix) && name.endsWith('.md'))
          .map((name) => rm(join(reportsDir, name), { force: true }).catch(() => {})),
      );
    })();
  }

  private deleteFinishedTaskRecord(task: Task, opts: { gcFeedbackBundle: boolean }): void {
    // Clear-finished is a terminal record sweep, not an active task delete. Do
    // not call adapter.stop here; legacy terminal records can have stale
    // nonterminal session statuses even though the task itself is finished.
    for (const session of task.sessions) {
      this.deps.monitor.unregisterAgent(session.tmuxSession);
    }
    this.deps.taskStore.deleteTask(task.id);
    // Same contract as deleteTask: drop GitHub rows once the task record is gone
    // so clear-completed cannot leave the poller walking finished refs.
    const lifecycleDeps = this.deps.getLifecycleDeps();
    lifecycleDeps.githubStateStore?.removeTask(task.id);
    // And the hook pipeline's per-session state, which nothing else releases
    // and which every snapshot re-reads for as long as the server runs.
    for (const session of task.sessions) {
      lifecycleDeps.hookIngestion?.forgetSession(session.tmuxSession);
    }
    if (opts.gcFeedbackBundle) {
      this.gcFeedbackBundle(task.id);
      this.gcTaskSnapshotBundle(task.id);
      this.gcHungTaskReports(task.id);
      this.gcFirstHookMissReports(task.id);
    }
  }

  /** One audit row for a single-task command (`completeTask`, `reopenTask`). */
  private async writeTaskCommandAudit(
    type: 'task.complete' | 'task.reopen',
    taskId: string,
    result: TaskLifecycleCommandResult,
    actor?: TaskDeletionAuditActor,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.deps.auditLogPath) return;
    const row: Record<string, unknown> = {
      type,
      timestamp: nowISO(),
      actor: actor ?? { source: 'unknown' },
      taskId,
      outcome: result.outcome,
      ...('task' in result ? { status: result.task.status } : {}),
      ...(result.outcome === 'reopened' ? { resumeMode: result.resume.mode } : {}),
      ...('code' in result ? { code: result.code } : {}),
      ...('error' in result ? { error: result.error } : {}),
      ...(extra ?? {}),
    };
    try {
      await mkdir(dirname(this.deps.auditLogPath), { recursive: true });
      await appendFile(this.deps.auditLogPath, `${JSON.stringify(row)}\n`, 'utf-8');
    } catch (err) {
      console.warn(`[task-audit] failed to append ${type} audit row:`, err);
    }
  }

  private async writeTaskDeletionAudit(record: TaskDeletionAuditRecord): Promise<void> {
    if (!this.deps.auditLogPath) return;
    const row: TaskDeletionAuditRow = {
      type: `task.${record.action}`,
      timestamp: nowISO(),
      actor: record.actor ?? { source: 'unknown' },
      scope: record.projectId ? { kind: 'project', projectId: record.projectId } : { kind: 'all' },
      count: record.count,
      deletedTaskIds: record.deletedTaskIds,
      outcome: record.outcome,
      ...(record.targetTaskId ? { taskId: record.targetTaskId } : {}),
      ...(record.includeTerminated !== undefined ? { includeTerminated: record.includeTerminated } : {}),
    };
    try {
      await mkdir(dirname(this.deps.auditLogPath), { recursive: true });
      await appendFile(this.deps.auditLogPath, `${JSON.stringify(row)}\n`, 'utf-8');
    } catch (err) {
      console.warn('[task-audit] failed to append deletion audit row:', err);
    }
  }

  private async writeBatchAbortAudit(record: {
    actor?: TaskDeletionAuditActor;
    reason?: string;
    results: BatchAbortTaskResult[];
    summary: BatchAbortSummary;
  }): Promise<void> {
    if (!this.deps.auditLogPath) return;
    const abortedTaskIds = record.results
      .filter((r) => r.outcome === 'aborted')
      .map((r) => r.taskId);
    const row: BatchAbortAuditRow = {
      type: 'task.batchAbort',
      timestamp: nowISO(),
      actor: record.actor ?? { source: 'unknown' },
      ...(record.reason ? { reason: record.reason } : {}),
      count: record.summary.total,
      abortedTaskIds,
      summary: record.summary,
      results: record.results.map((r) => ({ taskId: r.taskId, outcome: r.outcome })),
    };
    try {
      await mkdir(dirname(this.deps.auditLogPath), { recursive: true });
      await appendFile(this.deps.auditLogPath, `${JSON.stringify(row)}\n`, 'utf-8');
    } catch (err) {
      console.warn('[task-audit] failed to append batch-abort audit row:', err);
    }
  }

  private broadcastClearCompleted(count: number, projectId?: string): void {
    if (!this.deps.broadcastToAll || count === 0) return;
    this.deps.broadcastToAll({
      type: 'alert',
      agentId: '',
      summary: `Cleared ${count} task${count === 1 ? '' : 's'}`,
      details: projectId ? `Project: ${projectId}` : 'Scope: all projects',
      severity: 'info',
    });
  }
}

function isActiveRalphLoop(task: Task): boolean {
  return task.ralphLoop?.status === 'running' || task.ralphLoop?.status === 'paused';
}

/** Let pending I/O and WebSocket heartbeats run during long bulk sweeps. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function dedupeTaskIds(taskIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of taskIds) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

function summarizeBatchAbort(total: number, results: BatchAbortTaskResult[]): BatchAbortSummary {
  const summary: BatchAbortSummary = {
    total,
    aborted: 0,
    already_terminal: 0,
    not_found: 0,
    failed: 0,
  };
  for (const result of results) summary[result.outcome] += 1;
  return summary;
}

function normalizeAbortReason(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const redacted = redactSecrets(raw).trim();
  if (!redacted) return undefined;
  return redacted.length > MAX_ABORT_REASON_LENGTH
    ? `${redacted.slice(0, MAX_ABORT_REASON_LENGTH)} [truncated]`
    : redacted;
}

function sanitizeFeedback(input: TaskCompletionFeedback): TaskCompletionFeedback {
  const out: TaskCompletionFeedback = { rating: input.rating };
  if (input.downReason) out.downReason = input.downReason;
  if (input.note !== undefined) {
    let note = input.note;
    if (note.length > 500) {
      note = note.slice(0, 500) + ' [truncated]';
    }
    note = redactSecrets(note);
    out.note = note;
  }
  return out;
}

async function findLatestBundleDir(
  feedbackDir: string | undefined,
  taskId: string,
): Promise<string | undefined> {
  if (!feedbackDir) return undefined;
  const taskDir = join(feedbackDir, taskId);
  let entries: string[] = [];
  try {
    // Bundle dirs are timestamp-slugged, so lexicographic order is newest-last.
    entries = (await readdir(taskDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  if (entries.length === 0) return undefined;
  return join(taskDir, entries[entries.length - 1]);
}
