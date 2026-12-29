/**
 * Delivery-aware self-completion sweep (issue #1560).
 *
 * Runs on the liveness tick. For each running task whose PR is merged (delivery
 * attribution from `GitHubStateStore`) but which never raised a
 * `completion_ready` signal, once the post-merge cleanup budget is exceeded it:
 *   1. raises a `completion_ready` signal through the #1541 signal outbox
 *      (durable spool append + apply as `source: 'outbox'`), and
 *   2. runs the normal completion lifecycle via `completeTask`.
 *
 * There is no parallel completion surface — the signal rides the existing
 * outbox / `autoCloseOnSignal` machinery and the completion goes through the
 * same `completeTask` the auto-close sweep uses. Because the merged PR is
 * definitive delivery evidence (a stronger authorization than a lesson
 * decision), the raise is applied directly rather than through
 * `SignalOutboxService.deliverLocal`, which would drop it under the
 * lesson-decision gate (#1608) — a hung, delivered agent typically never
 * recorded a decision. The hung-task reaper stays the backstop: this fires
 * ~10-15 min after merge, the reaper only after hours.
 *
 * The budget clock starts when the sweep FIRST observes the merge (tracked in
 * memory, mirroring the auto-close throttle), so a just-delivered task always
 * gets one full budget window of cleanup before completion. An agent that is
 * still working keeps its task: past the budget, the task closes only once the
 * agent has been silent for a full budget and is not waiting on its own
 * background commands, or 2 hours after the merge whatever it does. The budget
 * path keeps its age-only policy for a silent/hung agent (no live-turn, pane, or
 * viewer veto), but defers while the operator is writing an unsent prompt
 * (#4267) or while the task still holds another confirmed-open delivery PR
 * (resetting the budget clock so that PR gets its own cleanup window once it
 * merges).
 *
 * Settle path (issues #3930, #3983): a task that said "finished"
 * (`finishedSignalAt`) and whose own PR merged does not need the cleanup
 * budget. It completes once the short settle time (default 2 minutes) has
 * passed since the later of that signal and the merge —
 * provided the shared live-work veto finds nobody at work: no live turn, no
 * human prompt in the pane, no viewer attached, no confirmed-open PR. A
 * deferral does not use one of the per-tick completion slots.
 */

import { CompletionHeldError, completeTask, type LifecycleDeps } from './agent-lifecycle.js';
import { DEFAULT_MAX_COMPLETION_HOLD_MS, isCompletionHoldActive } from '../core/completion-hold.js';
import { evaluateLiveWorkVeto, liveWorkVetoReasonText } from './live-work-veto.js';
import { surfaceDirtyWorktreeOnHeadlessCompletion } from './dirty-worktree-completion-finding.js';
import { appendAuditRow } from '../core/audit-log.js';
import { nowISO } from '../core/interaction-log.js';
import {
  appendSignalOutbox,
  buildSignalOutboxEntry,
  removeSignalOutboxEntry,
} from '../core/signal-outbox.js';
import {
  DEFAULT_FINISHED_MERGED_SETTLE_MS,
  DEFAULT_POST_MERGE_CLEANUP_BUDGET_MS,
  buildDeliveredCompletionDigest,
  buildDeliveredCompletionNote,
  classifyDeliveredCompletion,
  selectDeliveredMergedPr,
  type DeliveredCompletionPath,
  type MergedPrAttribution,
  type PostMergeWorkEvidence,
} from '../core/completion/index.js';
import type { GitHubStateStore } from '../core/github-state-store.js';
import { deliveryBranchList, type DeliveryBranches } from './pr-delivery-tracker.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';
import type { Task, TaskStore } from '../core/tasks.js';
import type { Watchdog } from '../core/watchdog.js';
import type { ServerMessage } from '../shared/contracts/messages.js';

/**
 * Max delivered tasks completed per sweep. Same rationale as the auto-close
 * per-batch cap: each completion tears down sessions and broadcasts a snapshot,
 * so draining a backlog is spread across ticks rather than done all at once.
 */
export const DEFAULT_MAX_DELIVERED_COMPLETE_PER_TICK = 2;

/** Minimum spacing between delivered-completion batches. Mirrors the auto-close sweep. */
export const DELIVERED_SWEEP_MIN_INTERVAL_MS = 60_000;

/** Actor stamped on the audit row + used for completion provenance. */
export const DELIVERED_AUTO_COMPLETE_ACTOR = 'system:delivered-auto-complete';

/**
 * Cross-tick state for the delivered-completion sweep. Created once per server
 * instance and passed on every tick: the `firstObservedMergedAt` map is the
 * budget clock, and `lastSweepAt` throttles batches. Omitting it (tests)
 * disables throttling and starts every task's clock fresh each call.
 */
export class DeliveredCompletionTracker {
  private readonly firstObservedMergedAt = new Map<string, number>();
  lastSweepAt = 0;

  /** Record (once) and return the ms at which this task's merge was first seen. */
  observe(taskId: string, nowMs: number): number {
    const existing = this.firstObservedMergedAt.get(taskId);
    if (existing !== undefined) return existing;
    this.firstObservedMergedAt.set(taskId, nowMs);
    return nowMs;
  }

  /** Drop a task's observation (no longer merged, terminal, or completed). */
  forget(taskId: string): void {
    this.firstObservedMergedAt.delete(taskId);
  }
}

export function createDeliveredCompletionTracker(): DeliveredCompletionTracker {
  return new DeliveredCompletionTracker();
}

/**
 * Production delivery attribution over the server's `GitHubStateStore` — the
 * `resolveMergedPr` dep for this sweep and for the reapers that share it.
 *
 * Exclusions that keep a live task from being completed over someone else's PR:
 * - PRs merely cited in the task prompt (`detectedFrom === 'prompt'`, #1560);
 * - PRs merged before the task was created (issue #3746). The scanner records
 *   any PR number the agent saw in its own activity (a doc, a test fixture,
 *   `gh` output), so an old merged PR could otherwise count as this task's
 *   delivery;
 * - PRs opened before the task was created (issue #3678): a chain successor
 *   that mentions its predecessor's PR, still waiting on auto-merge, must not
 *   be completed when that PR merges;
 * - PRs that another task pushed or opened while this one left no such
 *   evidence (issue #3678, `GitHubStateStore.authorshipOf`);
 * - PRs merged into a branch that is known not to be the repository's
 *   default or integration branch (issue #3983). `deliveryBranchesOf` reads
 *   the branches `PrDeliveryTracker` caches per repository; it is a required
 *   argument, so the server wiring cannot omit it by accident.
 * A PR with no recorded `mergedAt` or `createdAt` is not attributed either.
 */
export function createStoreDeliveredPrResolver(
  store: Pick<GitHubStateStore, 'getTaskState' | 'authorshipOf'>,
  deliveryBranchesOf: (owner: string, repo: string) => DeliveryBranches | undefined,
): (task: Pick<Task, 'id' | 'createdAt'>) => MergedPrAttribution | null {
  return (task) =>
    selectDeliveredMergedPr(
      store.getTaskState(task.id).prs.map((pr) => {
        const deliveryBranches = deliveryBranchList(deliveryBranchesOf(pr.ref.owner, pr.ref.repo));
        return {
          status: pr.status,
          number: pr.ref.number,
          url: pr.ref.url,
          owner: pr.ref.owner,
          repo: pr.ref.repo,
          detectedFrom: pr.ref.detectedFrom,
          ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
          ...(pr.createdAt ? { openedAt: pr.createdAt } : {}),
          baseBranch: pr.baseBranch,
          ...(deliveryBranches ? { deliveryBranches } : {}),
          authorship: store.authorshipOf(task.id, {
            owner: pr.ref.owner,
            repo: pr.ref.repo,
            number: pr.ref.number,
            branch: pr.branch,
          }),
        };
      }),
      { notBefore: task.createdAt },
    );
}

/**
 * Production {@link AutoCompleteDeliveredDeps.getWorkEvidence}: the latest event
 * and any background wait across the task's live sessions, from the watchdog.
 */
export function readPostMergeWorkEvidence(
  task: Pick<Task, 'sessions'>,
  watchdog: Pick<Watchdog, 'getState' | 'isBackgroundParked'>,
  nowMs: number,
): PostMergeWorkEvidence {
  const evidence: PostMergeWorkEvidence = {};
  for (const session of task.sessions) {
    if (session.lastStatus === 'completed' || session.lastStatus === 'aborted') continue;
    const lastEventAt = watchdog.getState(session.tmuxSession)?.lastEventAt;
    if (lastEventAt !== undefined) {
      evidence.lastActivityAtMs = Math.max(evidence.lastActivityAtMs ?? 0, lastEventAt);
    }
    if (watchdog.isBackgroundParked(session.tmuxSession, nowMs)) evidence.parkedOnBackgroundWork = true;
  }
  return evidence;
}

export interface AutoCompleteDeliveredDeps {
  taskStore: TaskStore;
  /** Lifecycle context threaded to `completeTask` (session teardown, cleanup, claims). */
  lifecycleDeps: LifecycleDeps;
  /**
   * Delivery attribution: a task's attributable merged PR, or null. Production
   * reads `GitHubStateStore` (a tracked PR reference whose fetched status is
   * `merged`); tests inject a fake.
   */
  resolveMergedPr: (task: Task) => MergedPrAttribution | null;
  /**
   * Issue #1667: true when the agent is provider-paused (billing/quota). The
   * pure classifier refuses auto-complete in that case so a pause is never
   * treated as post-merge cleanup hang. Production reads recent agent events
   * (+ pane text); tests inject a fake. Optional — omit → never paused.
   */
  isProviderPaused?: (task: Task) => boolean;
  /**
   * What the task's agent is doing now. Keeps the budget path from closing a
   * task whose agent is still working (see {@link readPostMergeWorkEvidence}).
   * Optional: without it, only the time since the merge counts.
   */
  getWorkEvidence?: (task: Task, nowMs: number) => PostMergeWorkEvidence;
  /** Cross-tick budget-clock + throttle state (created once per server). */
  tracker: DeliveredCompletionTracker;
  /**
   * Live-work veto inputs, same contract as the completion-ready sweep:
   * - `getTaskPaneText` and `isTaskSelectedByAnyConnection` guard the settle
   *   path (issue #3930), where a live human prompt or attached viewer defers
   *   completion;
   * - `isHoldingOpenPr` guards BOTH the settle path and the post-merge budget
   *   path (only a definite `true` vetoes; `false`/`undefined` do not), so a
   *   multi-PR task is never auto-closed over its first merged PR while it
   *   still holds another confirmed-open PR.
   * Each is optional; a missing reader never vetoes.
   */
  getTaskPaneText?: (
    taskId: string,
  ) => string | undefined | null | Promise<string | undefined | null>;
  isTaskSelectedByAnyConnection?: (taskId: string) => boolean;
  isHoldingOpenPr?: (task: Task) => boolean | undefined;
  /**
   * Durable signal-outbox spool dir (#1541). When set, the raised
   * `completion_ready` is appended before it is applied and removed after, so a
   * crash mid-raise replays on restart. Omit to skip the durable write.
   */
  signalOutboxSpoolDir?: string;
  /** Mirrors the outbox drain's onTaskOutcome so chain supervisors observe the signal. */
  onTaskOutcome?: (taskId: string, outcome: { kind: 'completion_ready'; note?: string }) => void;
  auditLogPath?: string;
  broadcastToAll?: (msg: ServerMessage) => void;
  now?: () => Date;
}

export interface AutoCompleteDeliveredOptions {
  budgetMs?: number;
  /** Settle time after a post-merge "finished" signal (issue #3930). */
  settleMs?: number;
  maxPerTick?: number;
  minIntervalMs?: number;
  /** When true, apply the `lastSweepAt` throttle on `deps.tracker`. */
  throttle?: boolean;
}

export interface AutoCompleteDeliveredResult {
  completedTaskIds: string[];
}

/**
 * Raise a `completion_ready` signal through the #1541 outbox and apply it.
 *
 * Deliberately bypasses the lesson-decision gate (see module header): a merged
 * PR authorizes completion. The spool append/remove is the durable record; the
 * `setPendingSignal({ source: 'outbox' })` is what the completion lifecycle
 * reads to stamp `completionPath: 'outbox_drained'`.
 */
async function raiseCompletionReadyViaOutbox(opts: {
  taskStore: TaskStore;
  spoolDir?: string;
  taskId: string;
  note: string;
  boundSessionId?: string;
  now: Date;
  maxHoldMs: number;
  onTaskOutcome?: AutoCompleteDeliveredDeps['onTaskOutcome'];
}): Promise<boolean> {
  const before = opts.taskStore.getTask(opts.taskId);
  if (!before || isCompletionHoldActive(before, opts.now.getTime(), opts.maxHoldMs)) {
    return false;
  }

  const entry = buildSignalOutboxEntry({
    taskId: opts.taskId,
    kind: 'completion_ready',
    note: opts.note,
    createdAt: opts.now.toISOString(),
    ...(opts.boundSessionId ? { boundSessionId: opts.boundSessionId } : {}),
  });

  if (opts.spoolDir) {
    await appendSignalOutbox(opts.spoolDir, entry, { now: opts.now });
  }

  const afterAppend = opts.taskStore.getTask(opts.taskId);
  if (!afterAppend || isCompletionHoldActive(afterAppend, opts.now.getTime(), opts.maxHoldMs)) {
    if (opts.spoolDir) {
      await removeSignalOutboxEntry(opts.spoolDir, entry.signalId);
    }
    return false;
  }

  const stored = opts.taskStore.setPendingSignalChecked(
    opts.taskId,
    {
      kind: 'completion_ready',
      raisedAt: opts.now.toISOString(),
      note: opts.note,
      signalId: entry.signalId,
      source: 'outbox',
    },
    { nowMs: opts.now.getTime(), maxHoldMs: opts.maxHoldMs },
  );

  if (opts.spoolDir) {
    // Applied or rejected in-process → drop the spool entry so the periodic
    // SignalOutboxService drain never re-touches it (or orphans it on reject).
    await removeSignalOutboxEntry(opts.spoolDir, entry.signalId);
  }

  if (stored !== 'stored') {
    return false;
  }

  try {
    opts.onTaskOutcome?.(opts.taskId, { kind: 'completion_ready', note: opts.note });
  } catch {
    // onTaskOutcome is best-effort observability; never block completion.
  }
  return true;
}

async function recordDeliveredAutoComplete(
  deps: AutoCompleteDeliveredDeps,
  task: Task,
  merged: MergedPrAttribution,
  elapsedMs: number,
  waitMs: number,
  path: DeliveredCompletionPath,
): Promise<void> {
  const settle = path === 'finished_after_merge';
  await appendAuditRow(deps.auditLogPath, {
    type: 'task.deliveredAutoComplete',
    timestamp: nowISO(),
    actor: DELIVERED_AUTO_COMPLETE_ACTOR,
    taskId: task.id,
    reason: path,
    prNumber: merged.prNumber,
    ...(merged.prUrl ? { prUrl: merged.prUrl } : {}),
    // Budget path: time since the merge was first observed. Settle path: time
    // since the later of the "finished" signal and the merge.
    ...(settle ? { elapsedSinceFinishedMs: elapsedMs, settleMs: waitMs } : { elapsedSinceMergeMs: elapsedMs, budgetMs: waitMs }),
  });
  const minutes = Math.max(1, Math.round(waitMs / 60_000));
  deps.broadcastToAll?.({
    type: 'alert',
    agentId: task.sessions[task.sessions.length - 1]?.tmuxSession ?? '',
    summary: `Auto-completed on delivery: ${task.name ?? 'Task'}`,
    details: settle
      ? `PR #${merged.prNumber} merged and the task said it was finished; completed after the `
        + `${minutes}m settle time to free the slot.`
      : `PR #${merged.prNumber} merged; post-merge cleanup exceeded the `
        + `${minutes}m budget — completed automatically to free the slot.`,
    severity: 'info',
  });
}

/**
 * Settle-path veto (issue #3930): re-read the task and refuse when someone is
 * still at work. Cheap checks first; the pane is read only when they pass.
 * Returns the veto reason text, or null when the task may be completed.
 */
async function settlePathVeto(deps: AutoCompleteDeliveredDeps, taskId: string): Promise<string | null> {
  const fresh = deps.taskStore.getTask(taskId);
  if (!fresh || fresh.status !== 'inProgress') return 'task is no longer running';
  const present = deps.isTaskSelectedByAnyConnection?.(taskId) ?? false;
  const holdingOpenPr = deps.isHoldingOpenPr?.(fresh);
  let veto = evaluateLiveWorkVeto(fresh, { present, holdingOpenPr });
  if (!veto.veto && deps.getTaskPaneText) {
    const paneText = await deps.getTaskPaneText(taskId);
    veto = evaluateLiveWorkVeto(fresh, { paneText, present, holdingOpenPr });
  }
  return veto.veto ? liveWorkVetoReasonText(veto.reason) : null;
}

/**
 * Budget-path veto: keeps the age-only policy for a silent or hung agent (no
 * live-turn, interactive-pane, or viewer veto, so a task stuck in post-merge
 * cleanup still completes under #1560), while refusing to close a task that
 * still holds another confirmed-open delivery PR or an unsent operator prompt
 * (#4267). Re-reads the task to avoid TOCTOU staleness after earlier awaits.
 * Only a definite `true` from `isHoldingOpenPr` vetoes (`false`/`undefined` do
 * not), matching `settlePathVeto` and the live-work veto contract.
 */
function budgetPathVeto(
  deps: AutoCompleteDeliveredDeps,
  taskId: string,
): { reasonText: string; holdingOpenPr: boolean } | null {
  const fresh = deps.taskStore.getTask(taskId);
  if (!fresh || fresh.status !== 'inProgress') {
    return { reasonText: 'task is no longer running', holdingOpenPr: false };
  }
  if (deps.isHoldingOpenPr?.(fresh) === true) {
    return { reasonText: liveWorkVetoReasonText('open_pr'), holdingOpenPr: true };
  }
  if (operatorDraftRegistry.hasUnsentDraft(fresh)) {
    return { reasonText: liveWorkVetoReasonText('operator_draft'), holdingOpenPr: false };
  }
  return null;
}

/**
 * Complete running tasks whose PR merged once post-merge cleanup exceeds the
 * budget. See module header. Returns the ids completed this tick.
 */
export async function autoCompleteDeliveredTasks(
  deps: AutoCompleteDeliveredDeps,
  opts: AutoCompleteDeliveredOptions = {},
): Promise<AutoCompleteDeliveredResult> {
  const completedTaskIds: string[] = [];
  const now = deps.now?.() ?? new Date();
  const nowMs = now.getTime();
  const budgetMs = opts.budgetMs ?? DEFAULT_POST_MERGE_CLEANUP_BUDGET_MS;
  const settleMs = opts.settleMs ?? DEFAULT_FINISHED_MERGED_SETTLE_MS;
  const tracker = deps.tracker;

  if (opts.throttle) {
    const minIntervalMs = opts.minIntervalMs ?? DELIVERED_SWEEP_MIN_INTERVAL_MS;
    if (nowMs - tracker.lastSweepAt < minIntervalMs) return { completedTaskIds };
    tracker.lastSweepAt = nowMs;
  }

  const maxPerTick = opts.maxPerTick ?? DEFAULT_MAX_DELIVERED_COMPLETE_PER_TICK;
  let completedThisTick = 0;

  const maxHoldMs = deps.lifecycleDeps?.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;

  for (const task of deps.taskStore.listTasks()) {
    // A non-running task can never be delivered-completed here; forget its clock.
    if (task.status !== 'inProgress') {
      tracker.forget(task.id);
      continue;
    }
    // Reset the merge observation clock while held so post-expiry gets a fresh
    // settle/cleanup window (RFC rfc-incomplete-task-signal §4).
    if (isCompletionHoldActive(task, nowMs, maxHoldMs)) {
      tracker.forget(task.id);
      continue;
    }

    const merged = deps.resolveMergedPr(task);
    if (!merged) {
      // Merge attribution gone (or never present) → reset the budget clock so a
      // later re-merge starts a fresh window rather than an already-elapsed one.
      tracker.forget(task.id);
      continue;
    }

    const firstObservedMergedAtMs = tracker.observe(task.id, nowMs);
    const providerPaused = deps.isProviderPaused?.(task) === true;
    const decision = classifyDeliveredCompletion(task, merged, {
      now,
      firstObservedMergedAtMs,
      budgetMs,
      settleMs,
      providerPaused,
      completionHeld: isCompletionHoldActive(task, nowMs, maxHoldMs),
      work: deps.getWorkEvidence?.(task, nowMs),
    });
    if (!decision.autoComplete) {
      // A task that opened another PR during the cleanup window is no longer
      // in post-merge cleanup; reset the budget clock so the next PR gets a
      // full cleanup window once it merges rather than closing immediately on
      // the older PR's elapsed clock.
      if (
        (decision.reason === 'within_budget' || decision.reason === 'still_working')
        && deps.isHoldingOpenPr?.(task) === true
      ) {
        tracker.forget(task.id);
      }
      continue;
    }

    // Per-batch cap: leave the rest for the next tick (drains a backlog gently).
    if (completedThisTick >= maxPerTick) break;

    const path: DeliveredCompletionPath =
      decision.reason === 'finished_after_merge' ? 'finished_after_merge' : 'post_merge_budget_exceeded';
    const waitMs = path === 'finished_after_merge' ? settleMs : budgetMs;
    if (path === 'finished_after_merge') {
      const veto = await settlePathVeto(deps, task.id);
      if (veto) {
        console.warn(`[delivered-complete] deferred task ${task.id} — ${veto} (PR #${merged.prNumber} merged)`);
        continue;
      }
    } else {
      const veto = budgetPathVeto(deps, task.id);
      if (veto) {
        if (veto.holdingOpenPr) tracker.forget(task.id);
        console.warn(`[delivered-complete] deferred task ${task.id} — ${veto.reasonText} (PR #${merged.prNumber} merged)`);
        continue;
      }
    }
    completedThisTick += 1;

    const note = buildDeliveredCompletionNote(merged.prNumber, waitMs, path);
    try {
      const raised = await raiseCompletionReadyViaOutbox({
        taskStore: deps.taskStore,
        spoolDir: deps.signalOutboxSpoolDir,
        taskId: task.id,
        note,
        boundSessionId: task.sessions[task.sessions.length - 1]?.tmuxSession,
        now,
        maxHoldMs,
        onTaskOutcome: deps.onTaskOutcome,
      });
      if (!raised) {
        tracker.forget(task.id);
        continue;
      }
      const preSurface = deps.taskStore.getTask(task.id);
      if (!preSurface || isCompletionHoldActive(preSurface, Date.now(), maxHoldMs)) {
        tracker.forget(task.id);
        continue;
      }
      // Same headless-completion visibility guard as the auto-close sweep
      // (issue #1580): surface a finding if the delivered task still holds
      // uncommitted work, so a dirty worktree is never discarded/kept silently.
      await surfaceDirtyWorktreeOnHeadlessCompletion(task, {
        taskStore: deps.taskStore,
        auditLogPath: deps.auditLogPath,
        broadcastToAll: deps.broadcastToAll,
      });
      await completeTask(task.id, deps.lifecycleDeps, {
        actorSource: DELIVERED_AUTO_COMPLETE_ACTOR,
        // Preserve `'delivered_sweep'` strictly for `post_merge_budget_exceeded`
        // (playbook-chain.ts treats `'delivered_sweep'` as unhealthy runaway).
        terminalSource: path === 'post_merge_budget_exceeded'
          ? 'delivered_sweep'
          : 'delivered_settle_sweep',
        respectCompletionHold: true,
        maxHoldMs,
        // `task` is the clone read before the raise above: the sweep's own
        // completion_ready is not the task's chain stop reason (issue #3678).
        handoffSnapshot: task,
      });
      deps.taskStore.setCompletionDigest(task.id, buildDeliveredCompletionDigest(merged, waitMs, path));
      deps.taskStore.clearPendingSignal(task.id);
      tracker.forget(task.id);
      completedTaskIds.push(task.id);
      await recordDeliveredAutoComplete(deps, task, merged, decision.elapsedSinceMergeMs ?? 0, waitMs, path);
    } catch (err) {
      if (err instanceof CompletionHeldError) {
        tracker.forget(task.id);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[delivered-complete] auto-complete failed for task ${task.id}: ${message}`);
      // Idempotency backstop: if the task did reach terminal despite the throw,
      // clear the pending signal and stop tracking it so we never re-fire.
      if (deps.taskStore.getTask(task.id)?.status === 'completed') {
        deps.taskStore.clearPendingSignal(task.id);
        tracker.forget(task.id);
      }
    }
  }

  return { completedTaskIds };
}
