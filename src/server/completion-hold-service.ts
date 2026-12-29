import { appendAuditRow } from '../core/audit-log.js';
import type { AttentionQueue } from '../core/attention-queue.js';
import {
  DEFAULT_MAX_COMPLETION_HOLD_MS,
  effectiveCompletionHoldExpiresAtMs,
  isCompletionHoldActive,
  mergeCompletionHold,
  toCompletionHoldView,
  type TaskCompletionHoldView,
} from '../core/completion-hold.js';
import { deriveLatestCompletionSignal } from '../core/completion-signal.js';
import type { GitHubStateStore } from '../core/github-state-store.js';
import type { Monitor } from '../core/monitor.js';
import type { ReapWarningClearedReason, ReapWarningCoordinator } from '../core/reap-warning-coordinator.js';
import type { Task, TaskStore } from '../core/tasks.js';
import { isSharedTaskId } from '../shared/contracts/contact-share.js';
import { splitOwnPullRequests } from '../shared/task-own-pull-requests.js';
import type {
  FalseCompletionCaseRecordV1,
  FalseCompletionObjectiveStateV1,
  FalseCompletionSourceV1,
  SupervisorFeedbackCaseStore,
} from './supervisor-feedback-case-store.js';
import { SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION } from './supervisor-feedback-case-store.js';

export interface CompletionHoldServiceDeps {
  taskStore: Pick<
    TaskStore,
    'getTask' | 'findTaskBySession' | 'setCompletionHold' | 'clearCompletionHold' | 'consumeCompletionHoldNotice'
  >;
  monitor: Pick<Monitor, 'getAgentEvents'>
    & Partial<Pick<Monitor, 'getOutstandingSubagentCount' | 'getOsJobHold'>>;
  attentionQueue: Pick<AttentionQueue, 'peek' | 'remove'>;
  getLongRunningJobReclaimCapMs: () => number;
  faaAckReapWarningCoordinator?: Pick<ReapWarningCoordinator, 'clear'>;
  hungSuspectTtlReapWarningCoordinator?: Pick<ReapWarningCoordinator, 'clear'>;
  reapWarningCoordinator?: Pick<ReapWarningCoordinator, 'clear'>;
  auditLogPath?: string;
  onFaaReapWarningCleared?: (taskId: string, reason: ReapWarningClearedReason) => void | Promise<void>;
  onReapWarningCleared?: (taskId: string, reason: ReapWarningClearedReason) => void | Promise<void>;
  supervisorFeedbackCaseStore?: Pick<SupervisorFeedbackCaseStore, 'append'>;
  githubStateStore?: Pick<GitHubStateStore, 'getTaskState'>;
  broadcastTaskUpdate?: (taskId: string) => void;
  now?: () => number;
  warn?: (msg: string, err?: unknown) => void;
}

export interface MarkTaskIncompleteOptions {
  reason?: string;
  holdDurationMs?: number;
  fromSnooze?: boolean;
  skipQueueRemove?: boolean;
  actor?: string;
}

export type MarkTaskIncompleteResult =
  | {
      ok: true;
      task: Task;
      hold: TaskCompletionHoldView;
      isDuplicateSameTurn: boolean;
      revertCount: number;
    }
  | {
      ok: false;
      code: 'not_found' | 'shared_task' | 'task_not_active';
      error: string;
    };

export type ClearCompletionHoldResult =
  | { ok: true; cleared: boolean; task?: Task }
  | { ok: false; code: 'not_found' | 'shared_task'; error: string };

export interface HeldSignalRejection {
  code: 'completion_held';
  error: string;
  hold: {
    markedAt: string;
    effectiveExpiresAt: string;
    reason?: string;
    revertCount: number;
  };
}

/**
 * Single process-wide owner for operator "not complete yet" holds
 * (RFC: rfc-incomplete-task-signal). Coordinates `TaskStore`, `AttentionQueue`,
 * all three `ReapWarningCoordinator`s, `audit.jsonl`,
 * `SupervisorFeedbackCaseStore`, and live task broadcasts in one place so
 * HTTP, WebSocket, CLI, snooze, and `dismissAgentSignal` share exact semantics.
 */
export class CompletionHoldService {
  private readonly now: () => number;
  private readonly warn: (msg: string, err?: unknown) => void;

  constructor(private readonly deps: CompletionHoldServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.warn = deps.warn ?? ((msg, err) => console.warn(msg, err));
  }

  getMaxHoldMs(): number {
    const raw = this.deps.getLongRunningJobReclaimCapMs();
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_COMPLETION_HOLD_MS;
  }

  markTaskIncomplete(taskId: string, opts: MarkTaskIncompleteOptions = {}): MarkTaskIncompleteResult {
    if (isSharedTaskId(taskId)) {
      return {
        ok: false,
        code: 'shared_task',
        error: 'SharedTask IDs are remote-owned',
      };
    }

    const task = this.deps.taskStore.getTask(taskId);
    if (!task) {
      return {
        ok: false,
        code: 'not_found',
        error: `Task not found: ${taskId}`,
      };
    }
    if (task.status !== 'inProgress') {
      return {
        ok: false,
        code: 'task_not_active',
        error: `Task ${taskId} is ${task.status}; only inProgress tasks can be marked not complete.`,
      };
    }

    const nowMs = this.now();
    const maxHoldMs = this.getMaxHoldMs();
    const agentId = task.sessions[task.sessions.length - 1]?.tmuxSession;
    const pendingSignal = task.pendingSignal?.kind === 'completion_ready' ? task.pendingSignal : undefined;
    const latestCompletionSignal = agentId
      ? deriveLatestCompletionSignal({
          taskId,
          agentId,
          taskStatus: task.status,
          events: this.deps.monitor.getAgentEvents(agentId),
        })
      : undefined;

    const source: FalseCompletionSourceV1 = pendingSignal && latestCompletionSignal
      ? 'both'
      : pendingSignal
        ? 'explicit_signal'
        : 'derived_completed_turn';

    const existingMarkedAtMs = task.completionHold ? Date.parse(task.completionHold.markedAt) : NaN;
    const pendingRaisedAtMs = pendingSignal ? Date.parse(pendingSignal.raisedAt) : NaN;
    const isNewTurn = Boolean(
      (latestCompletionSignal?.id && latestCompletionSignal.id !== task.revertedCompletionSignalId)
      || (
        Number.isFinite(pendingRaisedAtMs)
        && Number.isFinite(existingMarkedAtMs)
        && pendingRaisedAtMs > existingMarkedAtMs
      ),
    );

    const objectiveState = this.snapshotObjectiveState(task, agentId);
    const merged = mergeCompletionHold({
      existing: task.completionHold,
      nowMs,
      maxHoldMs,
      holdDurationMs: opts.holdDurationMs,
      reason: opts.reason,
      fromSnooze: opts.fromSnooze === true,
      isNewTurn,
    });

    const updated = this.deps.taskStore.setCompletionHold(taskId, {
      hold: merged.hold,
      revertedCompletionSignalId: latestCompletionSignal?.id,
      updateRevertedSignalId: !merged.isDuplicateSameTurn,
      incrementRevertCount: merged.shouldIncrementRevertCount,
      clearCompletionReadySignal: true,
      markNewWork: true,
      at: new Date(nowMs),
    });
    if (!updated) {
      return {
        ok: false,
        code: 'task_not_active',
        error: `Task ${taskId} could not be updated.`,
      };
    }

    const holdView = toCompletionHoldView(updated.completionHold, maxHoldMs, nowMs);
    if (!holdView) {
      return {
        ok: false,
        code: 'task_not_active',
        error: `Task ${taskId} completion hold expired immediately.`,
      };
    }

    // Clear live warnings across all three coordinators using reason `'incomplete'`.
    if (this.deps.faaAckReapWarningCoordinator?.clear(taskId, 'incomplete')) {
      void Promise.resolve(this.deps.onFaaReapWarningCleared?.(taskId, 'incomplete')).catch((err) => {
        this.warn('[completion-hold] failed to audit FAA reap warning clear:', err);
      });
    }
    this.deps.hungSuspectTtlReapWarningCoordinator?.clear(taskId, 'incomplete');
    if (this.deps.reapWarningCoordinator?.clear(taskId, 'incomplete')) {
      void Promise.resolve(this.deps.onReapWarningCleared?.(taskId, 'incomplete')).catch((err) => {
        this.warn('[completion-hold] failed to audit reap warning clear:', err);
      });
    }

    // Remove non-AskUserQuestion completion finding unless snooze owns the removal.
    if (opts.skipQueueRemove !== true && agentId) {
      const peeked = this.deps.attentionQueue.peek(agentId);
      if (peeked && peeked.type === 'needs_input' && peeked.subType !== 'ask_user_question') {
        this.deps.attentionQueue.remove(agentId);
      }
    }

    const revertCount = updated.completionRevertCount ?? 0;
    if (!merged.isDuplicateSameTurn) {
      const timestamp = new Date(nowMs).toISOString();
      void appendAuditRow(this.deps.auditLogPath, {
        type: 'task.completionReverted',
        taskId,
        ...(agentId ? { agentId } : {}),
        actor: opts.actor ?? 'operator',
        fromSnooze: opts.fromSnooze === true,
        source,
        revertCount,
        markedAt: merged.hold.markedAt,
        effectiveExpiresAt: holdView.effectiveExpiresAt,
        ...(pendingSignal ? { pendingSignal } : {}),
        ...(merged.hold.reason !== undefined ? { reason: merged.hold.reason } : {}),
        timestamp,
      });

      if (this.deps.supervisorFeedbackCaseStore) {
        const record: FalseCompletionCaseRecordV1 = {
          schemaVersion: SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION,
          kind: 'false_completion',
          taskId,
          agentId: agentId ?? taskId,
          ...(task.agentType ? { agentType: task.agentType } : {}),
          ...(task.playbookId ? { playbookId: task.playbookId } : {}),
          ...(task.projectId ? { projectId: task.projectId } : {}),
          timestamp,
          source,
          ...(opts.fromSnooze === true ? { fromSnooze: true } : {}),
          revertCount,
          ...(pendingSignal?.source === 'http' || pendingSignal?.source === 'outbox'
            ? { pendingSignalSource: pendingSignal.source }
            : {}),
          ...(task.deliveryAuthorization ? { deliveryAuthorization: task.deliveryAuthorization } : {}),
          ...(objectiveState ? { objectiveState } : {}),
          ...(merged.hold.reason !== undefined ? { userReason: merged.hold.reason } : {}),
          snapshot: {},
        };
        this.deps.supervisorFeedbackCaseStore.append(record).catch((err) => {
          this.warn('[completion-hold] failed to append false_completion feedback case:', err);
        });
      }
    }

    this.deps.broadcastTaskUpdate?.(taskId);
    return {
      ok: true,
      task: updated,
      hold: holdView,
      isDuplicateSameTurn: merged.isDuplicateSameTurn,
      revertCount,
    };
  }

  /**
   * Remove an active completion hold and its reverted-signal suppression on
   * any non-terminal task (`open`, `pending`, `inProgress`). No-op on terminal tasks.
   */
  clearCompletionHold(taskId: string): ClearCompletionHoldResult {
    if (isSharedTaskId(taskId)) {
      return {
        ok: false,
        code: 'shared_task',
        error: 'SharedTask IDs are remote-owned',
      };
    }
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) {
      return {
        ok: false,
        code: 'not_found',
        error: `Task not found: ${taskId}`,
      };
    }
    const cleared = this.deps.taskStore.clearCompletionHold(taskId, { clearRevertedSignal: true });
    if (cleared) {
      this.deps.broadcastTaskUpdate?.(taskId);
    }
    return {
      ok: true,
      cleared,
      task: this.deps.taskStore.getTask(taskId),
    };
  }

  /**
   * Format the one-shot advisory note to prepend on the next operator message
   * delivered to `sessionId`, without clearing `pendingAgentNotice`. The caller
   * calls {@link markAgentNoticeDelivered} only after `sendInput` succeeds.
   */
  peekAgentNotice(sessionId: string): { text: string; taskId: string; markedAt: string } | undefined {
    const task = this.deps.taskStore.findTaskBySession(sessionId);
    if (!task?.completionHold || task.completionHold.pendingAgentNotice !== true) return undefined;
    if (!isCompletionHoldActive(task, this.now(), this.getMaxHoldMs())) return undefined;
    const count = Math.max(1, task.completionRevertCount ?? 1);
    const reasonClause = task.completionHold.reason ? `; reason: ${task.completionHold.reason}` : '';
    const text = `[Kookr note: you previously signaled complete on this task and the operator marked it NOT complete (${count}x, last at ${task.completionHold.markedAt}${reasonClause}). Confirm the missing work is genuinely resolved before raising completion-ready again.]`;
    return {
      text,
      taskId: task.id,
      markedAt: task.completionHold.markedAt,
    };
  }

  markAgentNoticeDelivered(taskId: string, expectedMarkedAt: string): void {
    this.deps.taskStore.consumeCompletionHoldNotice(taskId, expectedMarkedAt);
  }

  /** Build the structured HTTP 409 payload when `completion_ready` is rejected. */
  buildHeldSignalRejection(task: Task, nowMs: number = this.now()): HeldSignalRejection | undefined {
    if (!task.completionHold) return undefined;
    const maxHoldMs = this.getMaxHoldMs();
    const exp = effectiveCompletionHoldExpiresAtMs(task.completionHold, maxHoldMs);
    if (!Number.isFinite(exp) || nowMs >= exp) return undefined;
    const effectiveExpiresAt = new Date(exp).toISOString();
    const reasonClause = task.completionHold.reason ? ` (reason: ${task.completionHold.reason})` : '';
    return {
      code: 'completion_held',
      error: `Task is held as not complete until ${effectiveExpiresAt}${reasonClause}. Wait for new operator direction before raising completion-ready again.`,
      hold: {
        markedAt: task.completionHold.markedAt,
        effectiveExpiresAt,
        ...(task.completionHold.reason !== undefined ? { reason: task.completionHold.reason } : {}),
        revertCount: task.completionRevertCount ?? 0,
      },
    };
  }

  /** Strictly synchronous, in-memory objective state (zero subprocesses). */
  private snapshotObjectiveState(
    task: Task,
    agentId: string | undefined,
  ): FalseCompletionObjectiveStateV1 | undefined {
    const state: FalseCompletionObjectiveStateV1 = {};
    if (this.deps.githubStateStore) {
      const tracked = this.deps.githubStateStore.getTaskState(task.id).prs;
      const branch = task.sessions[task.sessions.length - 1]?.gitBranch;
      const own = splitOwnPullRequests(tracked, { branch, createdAt: task.createdAt }).own;
      state.openPrCount = own.filter((pr) => pr.status === 'open').length;
      state.mergedPrCount = own.filter((pr) => pr.status === 'merged').length;
    }
    if (agentId && this.deps.monitor.getOutstandingSubagentCount) {
      state.runningSubagentCount = this.deps.monitor.getOutstandingSubagentCount(agentId);
    }
    if (agentId && this.deps.monitor.getOsJobHold) {
      state.osJobHeld = Boolean(this.deps.monitor.getOsJobHold(agentId));
    }
    return Object.keys(state).length > 0 ? state : undefined;
  }
}
