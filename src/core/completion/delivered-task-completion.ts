/**
 * Delivery-aware self-completion (issue #1560).
 *
 * Autonomous implement-tasks deliver their PR (merge it) and then hang for
 * hours in the post-merge tail — branch-delete pushes trigger the heavy
 * pre-push gate, CI-rerun loops run unbounded, agents wait on input nobody
 * gives — never raising a `completion_ready` signal. Today only the hung-task
 * reaper eventually frees the slot, hours later, and records `terminated`,
 * masking a successful delivery as failure (umbrella #1545; prod tasks
 * faf7902b / 3a7039c5).
 *
 * This module is the pure decision layer: given a task, its merged-PR
 * attribution, and how long ago the merge was first observed, decide whether
 * the task should self-complete because its post-merge cleanup budget is
 * exceeded. The server sweep (`delivered-task-completion-sweep.ts`) then raises
 * the completion signal through the existing #1541 outbox / `autoCloseOnSignal`
 * path and runs the normal completion lifecycle — no parallel completion
 * surface. The hung-task reaper stays the backstop: this fires ~10-15 min after
 * merge, well before reap eligibility (hours).
 */

import type { CompletionDigest } from '../completion-digest.js';
import type { Task } from '../task-read-model.js';
import { isActiveRalphLoop } from './completion-ready-cleanup.js';

/** Default post-merge cleanup budget: 10 minutes (issue #1560). */
export const DEFAULT_POST_MERGE_CLEANUP_BUDGET_MS = 10 * 60 * 1000;

/**
 * How long after the merge an agent that is still working may keep its task
 * open: 2 hours. Within it, the cleanup budget counts from the agent's last
 * activity, so a task that merged one pull request and goes on to deliver
 * others is not closed under its feet. Past it, the task closes even if it
 * looks busy, so an endless check-rerun loop cannot hold a slot (issue #1560).
 */
export const MAX_POST_MERGE_LIVE_WORK_MS = 2 * 60 * 60 * 1000;

/** What the agent is doing after its merge, as read by the server's watchdog. */
export interface PostMergeWorkEvidence {
  /** When the agent last reported any event (epoch ms). Absent when unknown. */
  lastActivityAtMs?: number;
  /**
   * True while the agent ended its turn only to wait for its own background
   * commands (a push, a review, a test run) and that wait is still within the
   * watchdog's grace period.
   */
  parkedOnBackgroundWork?: boolean;
}

/**
 * Default settle time for a task that said "finished" and whose own pull
 * request merged: 2 minutes (issue #3930), counted from the later of the two. The merged pull request is the proof
 * of delivery, so the task does not need the full cleanup budget; the settle
 * time only lets the agent's last hook events and the closing turn land.
 */
export const DEFAULT_FINISHED_MERGED_SETTLE_MS = 2 * 60 * 1000;

/**
 * A task's attributable merged PR — the delivery evidence. Sourced from the
 * server's `GitHubStateStore` (a task's tracked PR references whose fetched
 * status is `merged`), the same attribution the delivery-aware-reaping sibling
 * issue reads.
 */
export interface MergedPrAttribution {
  prNumber: number;
  prUrl?: string;
  owner?: string;
  repo?: string;
  /**
   * GitHub `mergedAt` of the pull request (issue #3930). The settle path
   * starts its clock at the later of this and the task's "finished" signal.
   */
  mergedAt?: Date;
}

/**
 * `GitHubReference.detectedFrom` sentinel for a PR reference extracted from the
 * **task prompt** rather than the agent's own event stream
 * (`github-scanner-service.ts` passes `'prompt'` to `toGitHubReferences`). A
 * prompt-referenced merged PR (e.g. a prompt "port the fix from PR #1500") is
 * NOT this task's delivery — attributing it would force-complete a live task
 * that merely mentions an already-merged PR.
 */
export const PROMPT_DETECTED_FROM = 'prompt';

/** Minimal shape of a tracked PR reference the delivery selector needs. */
export interface TrackedPrRef {
  /** Fetched PR status; `'merged'` is the delivery signal. */
  status: string;
  number: number;
  url?: string;
  owner?: string;
  repo?: string;
  /** Provenance: an agent/session id for agent-authored refs, `'prompt'` otherwise. */
  detectedFrom: string;
  /** GitHub `mergedAt`, when known (issue #3746). */
  mergedAt?: Date;
  /** GitHub `createdAt`: when the PR was opened, when known (issue #3678). */
  openedAt?: Date;
  /** The branch the PR targets (GitHub `baseRefName`); empty or absent when unknown. */
  baseBranch?: string;
  /**
   * The branches a merge into counts as delivery for this PR's repository: its
   * default branch, plus its integration branch when `.kookr/delivery-gate.json`
   * configures one (issue #3983). Absent when the default branch is not known;
   * the base branch is then not checked.
   */
  deliveryBranches?: readonly string[];
  /**
   * Who pushed or opened this PR, as far as the server saw (issue #3678):
   * `'self'` when this task did, `'other'` when only another task did,
   * `'none'` (or absent) when no task left such evidence.
   */
  authorship?: 'self' | 'other' | 'none';
}

/** Options for {@link selectDeliveredMergedPr}. */
export interface SelectDeliveredMergedPrOptions {
  /**
   * The task's creation time. When given, a merged PR counts as delivery
   * only if both its `mergedAt` (issue #3746) and its `openedAt` (issue #3678)
   * are known and not earlier than this:
   * - a PR merged before the task existed cannot be the task's work, however
   *   often the agent saw its number in docs, fixtures or `gh` output;
   * - a PR opened before the task existed was written by someone else. This
   *   is the self-continuation case: a chain task opens its PR, enables
   *   auto-merge and spawns its successor, the successor mentions that PR,
   *   and the merge lands after the successor started. Without this bound the
   *   successor is completed over its predecessor's PR. The cost: a task
   *   started to finish an existing PR is not completed by this attribution
   *   either; it completes through its own completion signal instead.
   * A PR with no known `mergedAt` or `openedAt` is rejected too: this
   * attribution force-completes live tasks, so unprovable evidence must not
   * count. Accepts an ISO string because persisted task records can surface
   * `createdAt` that way; an unparseable value rejects every merged PR (fail
   * closed).
   */
  notBefore?: Date | string;
}

/**
 * Select the task's own merged PR from its tracked references, or null.
 *
 * Only PRs discovered from the **agent's activity** count as delivery —
 * prompt-referenced merged PRs are excluded, so a live task whose prompt cites
 * an already-merged PR is never force-completed (correctness review, #1560).
 * With `opts.notBefore`, PRs opened or merged before the task existed are
 * excluded too (issues #3678, #3746). Also excluded:
 * - a PR merged into a branch that is positively known not to be a delivery
 *   branch of its repository (`deliveryBranches`, issue #3983), such as a PR
 *   stacked on another feature branch. An unknown base or unknown delivery
 *   branches never exclude: failing closed there would switch the sweep off
 *   for every repository whose branches the server could not read;
 * - a PR that another task pushed or opened while this task left no such
 *   evidence (`authorship === 'other'`, issue #3678), for example one this
 *   task only reviewed, commented on or merged.
 * Returns the qualifying merged PR with the latest `mergedAt` (falling back to
 * the first qualifying PR when timestamps are equal or absent), so a stale PR
 * listed first never masks a real delivery listed after it and a multi-PR task
 * attributes its most recent merge rather than an earlier one.
 */
export function selectDeliveredMergedPr(
  prs: readonly TrackedPrRef[],
  opts: SelectDeliveredMergedPrOptions = {},
): MergedPrAttribution | null {
  const notBeforeMs = opts.notBefore === undefined ? undefined : toEpochMs(opts.notBefore);
  let merged: TrackedPrRef | undefined;
  let mergedMs = -Infinity;
  for (const pr of prs) {
    if (
      pr.status !== 'merged'
      || pr.detectedFrom === PROMPT_DETECTED_FROM
      || (notBeforeMs !== undefined
        && !(atOrAfter(pr.mergedAt, notBeforeMs) && atOrAfter(pr.openedAt, notBeforeMs)))
      || !mergedIntoDeliveryBranch(pr)
      || pr.authorship === 'other'
    ) {
      continue;
    }
    const candidateMs =
      pr.mergedAt instanceof Date && Number.isFinite(pr.mergedAt.getTime())
        ? pr.mergedAt.getTime()
        : -Infinity;
    if (!merged || candidateMs > mergedMs) {
      merged = pr;
      mergedMs = candidateMs;
    }
  }
  if (!merged) return null;
  return {
    prNumber: merged.number,
    ...(merged.url ? { prUrl: merged.url } : {}),
    ...(merged.owner ? { owner: merged.owner } : {}),
    ...(merged.repo ? { repo: merged.repo } : {}),
    ...(merged.mergedAt instanceof Date ? { mergedAt: merged.mergedAt } : {}),
  };
}

/**
 * False only when both the PR's base branch and its repository's delivery
 * branches are known and the base is not one of them (issue #3983).
 */
function mergedIntoDeliveryBranch(pr: Pick<TrackedPrRef, 'baseBranch' | 'deliveryBranches'>): boolean {
  if (typeof pr.baseBranch !== 'string' || pr.baseBranch === '') return true;
  if (!pr.deliveryBranches || pr.deliveryBranches.length === 0) return true;
  return pr.deliveryBranches.includes(pr.baseBranch);
}

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** True only when `at` is known and at or after `notBeforeMs` (NaN → false). */
function atOrAfter(at: Date | undefined, notBeforeMs: number): boolean {
  if (!(at instanceof Date)) return false;
  return at.getTime() >= notBeforeMs;
}

/**
 * Why a delivered task was (not) auto-completed.
 * - `finished_after_merge` — the task said "finished" (before or after its
 *   own PR merged) and the settle time has passed since the later of the two
 *   (issues #3930, #3983). The sweep still applies the live-work veto (live
 *   turn, human at the terminal, viewer attached, open PR) before completing.
 * - `within_settle` — said "finished", settle time not over.
 * - `post_merge_budget_exceeded` — merged PR, no "finished" signal on record
 *   (or no known merge time), cleanup ran past the budget.
 * - `not_merged` — no attributable merged PR (never auto-complete: negative).
 * - `within_budget` — merged, but still inside the cleanup budget.
 * - `not_in_progress` — task is not a running task.
 * - `not_opted_in` — task did not opt into `autoCloseOnSignal`; an ask-first /
 *   human-review task keeps the existing completion-ready TTL fallback instead.
 * - `ralph_active` — an active Ralph loop owns the lifecycle.
 * - `already_signaled` — a `completion_ready` signal is already pending; the
 *   normal auto-close / TTL path owns it.
 * - `new_work_after_delivery` — the PR merged before new work was asked of
 *   the task (`newWorkRequestedAt`: a reopen, or a user prompt after it said
 *   "finished"). That merge is the old delivery, not a reason to close a task
 *   the operator is still using; the budget path does not fire on it.
 * - `still_working` — past the budget, but the agent was active within the last
 *   budget or waits on its own background commands; see
 *   {@link MAX_POST_MERGE_LIVE_WORK_MS} for how long that may last.
 * - `provider_paused` — agent is stalled on billing/quota (issue #1667); a
 *   pause is neither delivery nor a hang, so auto-complete must not fire.
 */
export type DeliveredCompletionReason =
  | 'finished_after_merge'
  | 'within_settle'
  | 'post_merge_budget_exceeded'
  | 'not_merged'
  | 'within_budget'
  | 'not_in_progress'
  | 'not_opted_in'
  | 'ralph_active'
  | 'already_signaled'
  | 'new_work_after_delivery'
  | 'still_working'
  | 'provider_paused'
  | 'completion_held';

export interface DeliveredCompletionDecision {
  autoComplete: boolean;
  reason: DeliveredCompletionReason;
  /**
   * Milliseconds elapsed on the clock that applies: since the later of the
   * "finished" signal and the merge for the settle path, since the merge was
   * first observed for the budget path.
   */
  elapsedSinceMergeMs?: number;
}

/**
 * When the settle clock starts for a task that said "finished" and whose own
 * PR merged (epoch ms), or undefined. The clock starts at the later of the two
 * (issue #3930): the "finished" signal when it came after the merge, the merge
 * when it came first. A "finished" raised before the merge (for example with
 * GitHub auto-merge, issue #3983) still describes the delivered work: a new
 * user prompt clears the record (`clearFinishedSignal`), so a surviving signal
 * means no new work was asked for since. Both times must be known; an unknown
 * merge time fails closed to the budget path.
 */
export function finishedSettleStartMs(
  task: Pick<Task, 'finishedSignalAt'>,
  merged: Pick<MergedPrAttribution, 'mergedAt'>,
): number | undefined {
  if (typeof task.finishedSignalAt !== 'string') return undefined;
  const signalMs = Date.parse(task.finishedSignalAt);
  if (!Number.isFinite(signalMs)) return undefined;
  if (!(merged.mergedAt instanceof Date)) return undefined;
  const mergedMs = merged.mergedAt.getTime();
  if (!Number.isFinite(mergedMs)) return undefined;
  return Math.max(signalMs, mergedMs);
}

/**
 * Decide whether a running task should self-complete because its PR is merged
 * and either it said "finished" and the settle time has passed since the later
 * of that signal and the merge (issues #3930, #3983), or post-merge cleanup has
 * exceeded the budget.
 *
 * Pure and clock-injected: `now` and `firstObservedMergedAtMs` are supplied by
 * the caller so the boundary (`elapsed >= budget`) is exact under a controlled
 * clock. Guards, in order, so the reason is the first failing precondition:
 *   1. task must be `inProgress` (a running task),
 *   2. task must have opted into `autoCloseOnSignal` (ask-first / human-review
 *      tasks keep the existing completion-ready TTL fallback),
 *   3. no active Ralph loop (that lifecycle owns completion),
 *   4. agent must not be provider-paused on billing/quota (issue #1667),
 *   5. an attributable merged PR must exist (never auto-complete otherwise),
 *   6. said "finished" → `now - max(signal, merge) >= settle`,
 *   7. otherwise no pending `completion_ready` signal (the normal
 *      auto-close/TTL path owns a pending signal the settle path cannot
 *      time, for example when the merge time is unknown),
 *   8. no new work asked for since the merge (`newWorkRequestedAt`); an
 *      unknown merge time counts as before it,
 *   9. `now - firstObservedMergedAt >= budget`,
 *  10. the agent is not still working: no event within the last budget and no
 *      wait on its own background commands. Ignored once
 *      {@link MAX_POST_MERGE_LIVE_WORK_MS} have passed since the merge.
 */
export function classifyDeliveredCompletion(
  task: Pick<
    Task,
    'status' | 'ralphLoop' | 'pendingSignal' | 'autoCloseOnSignal' | 'finishedSignalAt' | 'newWorkRequestedAt'
  >,
  merged: MergedPrAttribution | null,
  opts: {
    now: Date;
    firstObservedMergedAtMs?: number;
    budgetMs?: number;
    /** Settle time after a post-merge "finished" signal (issue #3930). */
    settleMs?: number;
    /**
     * Precomputed via `classifyProviderPause` / `isProviderPaused` (issue
     * #1667). When true, refuse auto-complete even if the merge budget has
     * elapsed — a billing/quota stall is not post-merge cleanup hang.
     */
    providerPaused?: boolean;
    /**
     * Precomputed via `isCompletionHoldActive` (RFC rfc-incomplete-task-signal).
     * When true, refuse auto-complete while the operator's hold is active.
     */
    completionHeld?: boolean;
    /** What the agent is doing now; absent evidence never keeps a task open. */
    work?: PostMergeWorkEvidence;
  },
): DeliveredCompletionDecision {
  if (task.status !== 'inProgress') {
    return { autoComplete: false, reason: 'not_in_progress' };
  }
  if (opts.completionHeld === true) {
    return { autoComplete: false, reason: 'completion_held' };
  }
  if (task.autoCloseOnSignal !== true) {
    return { autoComplete: false, reason: 'not_opted_in' };
  }
  if (isActiveRalphLoop(task)) {
    return { autoComplete: false, reason: 'ralph_active' };
  }
  if (opts.providerPaused === true) {
    return { autoComplete: false, reason: 'provider_paused' };
  }
  if (!merged) {
    return { autoComplete: false, reason: 'not_merged' };
  }

  const nowMs = opts.now.getTime();
  const settleStartMs = finishedSettleStartMs(task, merged);
  if (settleStartMs !== undefined) {
    const settleMs = opts.settleMs ?? DEFAULT_FINISHED_MERGED_SETTLE_MS;
    const elapsed = Math.max(0, nowMs - settleStartMs);
    if (elapsed < settleMs) {
      return { autoComplete: false, reason: 'within_settle', elapsedSinceMergeMs: elapsed };
    }
    return { autoComplete: true, reason: 'finished_after_merge', elapsedSinceMergeMs: elapsed };
  }

  if (task.pendingSignal?.kind === 'completion_ready') {
    return { autoComplete: false, reason: 'already_signaled' };
  }

  if (mergedBeforeNewWork(task, merged)) {
    return { autoComplete: false, reason: 'new_work_after_delivery' };
  }

  const budgetMs = opts.budgetMs ?? DEFAULT_POST_MERGE_CLEANUP_BUDGET_MS;
  // The budget clock starts when the merge was FIRST observed by the sweep.
  // Absent a recorded observation (first sighting this tick), elapsed is 0 —
  // never immediately complete on the very tick that discovers the merge, so a
  // just-delivered task always gets at least one budget window of cleanup.
  const observedAtMs = Number.isFinite(opts.firstObservedMergedAtMs)
    ? (opts.firstObservedMergedAtMs as number)
    : nowMs;
  const elapsedSinceMergeMs = Math.max(0, nowMs - observedAtMs);

  if (elapsedSinceMergeMs < budgetMs) {
    return { autoComplete: false, reason: 'within_budget', elapsedSinceMergeMs };
  }
  // The limit counts from the merge itself: the first-observed clock starts
  // over after a server restart or an abandoned second pull request.
  const mergedMs = merged.mergedAt?.getTime();
  const sinceActualMergeMs = mergedMs !== undefined && Number.isFinite(mergedMs) ? nowMs - mergedMs : elapsedSinceMergeMs;
  if (sinceActualMergeMs < MAX_POST_MERGE_LIVE_WORK_MS && isStillWorking(opts.work, nowMs, budgetMs)) {
    return { autoComplete: false, reason: 'still_working', elapsedSinceMergeMs };
  }
  return { autoComplete: true, reason: 'post_merge_budget_exceeded', elapsedSinceMergeMs };
}

function isStillWorking(work: PostMergeWorkEvidence | undefined, nowMs: number, budgetMs: number): boolean {
  if (work?.parkedOnBackgroundWork === true) return true;
  return work?.lastActivityAtMs !== undefined && nowMs - work.lastActivityAtMs < budgetMs;
}

/**
 * True when new work was asked of the task (`newWorkRequestedAt`) at or after
 * this PR merged. An unknown merge time counts as before: the stamp means the
 * operator is using the task, so unprovable evidence must not close it.
 */
function mergedBeforeNewWork(
  task: Pick<Task, 'newWorkRequestedAt'>,
  merged: Pick<MergedPrAttribution, 'mergedAt'>,
): boolean {
  if (typeof task.newWorkRequestedAt !== 'string') return false;
  const requestedMs = Date.parse(task.newWorkRequestedAt);
  if (!Number.isFinite(requestedMs)) return false;
  if (!(merged.mergedAt instanceof Date) || !Number.isFinite(merged.mergedAt.getTime())) return true;
  return merged.mergedAt.getTime() <= requestedMs;
}

/** Which delivered-completion path fired: the settle path (#3930) or the budget path (#1560). */
export type DeliveredCompletionPath = 'finished_after_merge' | 'post_merge_budget_exceeded';

/** Format a wait in minutes for operator text: whole minutes, never "0m". */
function formatWaitMinutes(waitMs: number): string {
  return `${Math.max(1, Math.round(waitMs / 60_000))}m`;
}

/**
 * The note carried on the raised `completion_ready` signal. Names the merged PR
 * and the wait that applied, so the surfaced signal is self-evident.
 */
export function buildDeliveredCompletionNote(
  prNumber: number,
  waitMs: number,
  path: DeliveredCompletionPath = 'post_merge_budget_exceeded',
): string {
  if (path === 'finished_after_merge') {
    return (
      `Delivered: PR #${prNumber} merged and the task said it was finished; `
      + `completing after the ${formatWaitMinutes(waitMs)} settle time.`
    );
  }
  return (
    `Delivered: PR #${prNumber} merged; post-merge cleanup exceeded the ${formatWaitMinutes(waitMs)} `
    + 'budget — auto-completing.'
  );
}

/**
 * Build the completion digest for a delivery-aware auto-completion. The first
 * bullet explicitly names the merged PR **number** (acceptance criterion), and
 * the PR URL — when known — is carried in `prUrls` and a second bullet so the
 * dashboard links it.
 */
export function buildDeliveredCompletionDigest(
  merged: MergedPrAttribution,
  waitMs: number,
  path: DeliveredCompletionPath = 'post_merge_budget_exceeded',
): CompletionDigest {
  const bullets: string[] = [
    path === 'finished_after_merge'
      ? `Auto-completed on delivery: PR #${merged.prNumber} merged and the task said it was `
        + `finished; completed after the ${formatWaitMinutes(waitMs)} settle time`
      : `Auto-completed on delivery: PR #${merged.prNumber} merged; post-merge cleanup `
        + `exceeded the ${formatWaitMinutes(waitMs)} budget`,
  ];
  if (merged.prUrl) {
    bullets.push(`Merged PR: ${merged.prUrl}`);
  }
  const digest: CompletionDigest = {
    bullets,
    filesChanged: [],
  };
  if (merged.prUrl) digest.prUrls = [merged.prUrl];
  return digest;
}
