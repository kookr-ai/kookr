import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { TaskStore, Task } from '../core/tasks.js';
import { isTerminalStatus } from '../core/task-status.js';
import type { DeferredInteractionLogWriter, InteractionEvent } from '../core/interaction-log.js';
import { nowISO } from '../core/interaction-log.js';
import { classifyGitError, DEFAULT_GIT_MAX_BUFFER, DEFAULT_GIT_TIMEOUT_MS, gitExecEnv } from '../core/git-helpers.js';
import { resolveWorktreeMergeStatus, type WorktreeMergeStatus } from '../core/worktree-merge-status.js';
import type {
  WorktreeCleanupBlocker,
  WorktreeCleanupEvidence,
  WorktreeCleanupVerdict,
  WorktreeDirtySummary,
} from '../shared/contracts/worktree-cleanup-verdict.js';
import { isLiveChainTip } from '../shared/contracts/playbook-chain.js';
import { chainTipView, classifyIteration, decideChainStep } from '../core/playbook-chain.js';
import { isProtectedWorktreePath } from './worktree-marker.js';
import { getWorktreeRemovalGuardReason, removeRegisteredWorktree, samePath } from './worktree-safety.js';

const execFile = promisify(execFileCb);

/** Run a git command and return trimmed stdout, or null on failure. */
async function git(...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', args, {
      timeout: DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: DEFAULT_GIT_MAX_BUFFER,
      env: gitExecEnv(),
    });
    return stdout.trim();
  } catch (err) {
    const kind = classifyGitError(err);
    if (kind !== 'failed') {
      console.warn('[git-worktree] git subprocess guard tripped', {
        kind,
        args,
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: DEFAULT_GIT_MAX_BUFFER,
      });
    }
    return null;
  }
}

/**
 * Count changed paths by category from `git status --porcelain` output.
 *
 * Each line is `XY PATH`, where X is the index status and Y the worktree
 * status. A path is counted once, under the most significant of its two
 * codes (rename > add > delete > modify), so `MM` and `AM` don't double-count.
 */
export function parsePorcelainStatus(output: string): WorktreeDirtySummary {
  const summary: WorktreeDirtySummary = {
    modified: 0,
    added: 0,
    deleted: 0,
    renamed: 0,
    untracked: 0,
  };
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) continue;
    const codes = line.slice(0, 2);
    if (codes === '??') {
      summary.untracked++;
    } else if (codes.includes('R')) {
      summary.renamed++;
    } else if (codes.includes('A')) {
      summary.added++;
    } else if (codes.includes('D')) {
      summary.deleted++;
    } else {
      // M, C, T, U and any future code — all "changed in place".
      summary.modified++;
    }
  }
  return summary;
}

/**
 * Cleanliness half of the cascade: uncommitted changes, then unmerged commits.
 *
 * Both probes run before any verdict is returned, so the dialog can show the
 * full picture ("3 modified, and 2 commits ahead") rather than only the first
 * thing that tripped. Blocker precedence is unchanged from the original
 * early-return order, so the verdict itself is identical.
 *
 * Note `aheadCount` is display-only evidence measured against the remote-
 * tracking default branch when available. Removal safety comes from the
 * shared ancestor/patch-equivalence classification, so squash merges can be
 * removable even when their original commit SHAs remain ahead.
 */
async function inspectCleanliness(
  worktreePath: string,
  branch: string | undefined,
  isDetached: boolean | undefined,
  allowLocalFallback: boolean,
): Promise<{
  blocker?: WorktreeCleanupBlocker;
  evidence: WorktreeCleanupEvidence;
  mergeStatus?: WorktreeMergeStatus;
}> {
  const evidence: WorktreeCleanupEvidence = {};

  // Detached HEAD — can't verify merge status
  if (isDetached) return { blocker: 'detached-head', evidence };
  // No branch info — treat as dirty (conservative)
  if (!branch) return { blocker: 'no-branch', evidence };

  const status = await git('-C', worktreePath, 'status', '--porcelain');
  if (status !== null) {
    evidence.dirty = parsePorcelainStatus(status);
  }

  const mergeStatus = await resolveWorktreeMergeStatus(worktreePath, branch, {
    allowLocalFallback,
    includeAheadCount: true,
  });
  if (mergeStatus?.aheadCount !== undefined) evidence.aheadCount = mergeStatus.aheadCount;

  if (status === null) return { blocker: 'git-status-failed', evidence };
  if (status.length > 0) return { blocker: 'uncommitted-changes', evidence };
  // A missing baseline, failed merge probe, or failed ahead-count probe means
  // the dialog cannot prove removability. Keep the old fail-closed behavior.
  if (!mergeStatus || mergeStatus.mergeCheckFailed || mergeStatus.aheadCountCheckFailed) {
    return { blocker: 'unmerged-check-failed', evidence };
  }
  if (mergeStatus.classification === 'unique_commits') return { blocker: 'unmerged-commits', evidence };

  return { evidence, mergeStatus };
}

/**
 * Decide whether a task's worktree can be removed, and why not.
 *
 * The single source of truth for that question. `cleanupSingleWorktree` calls
 * it to decide; the completion dialog calls it (over `worktree:inspectCleanup`)
 * to display. Because both read one verdict, the dialog cannot claim an
 * outcome the cleanup won't honor.
 *
 * The verdict is a snapshot — cleanup re-inspects at execution time, and
 * `removeRegisteredWorktree` re-validates worktree identity under a lock.
 */
export async function inspectWorktreeCleanup(
  taskStore: TaskStore,
  taskId: string,
  worktreePath: string,
): Promise<WorktreeCleanupVerdict> {
  const task = taskStore.getTask(taskId);
  const session = task ? getSessionForWorktree(task, worktreePath) : undefined;
  const branch = session?.gitBranch;
  const base = {
    worktreePath,
    worktreeName: basename(worktreePath),
    ...(branch !== undefined ? { branch } : {}),
    checkedAt: nowISO(),
  };
  const blocked = (blocker: WorktreeCleanupBlocker): WorktreeCleanupVerdict => ({
    ...base,
    removable: false,
    blocker,
    evidence: {},
  });

  if (!existsSync(worktreePath)) return blocked('not-found');

  // Identity/protection guards run before any content inspection — same order
  // as the cleanup, so a clean primary checkout can never be reported as
  // removable.
  const guardReason = await getWorktreeRemovalGuardReason(worktreePath, { branch });
  if (guardReason) return blocked(guardReason);
  if (isProtectedWorktreePath(worktreePath)) return blocked('protected-marker');
  const holder = findWorktreeHolder(taskStore, taskId, worktreePath);
  if (holder) return blocked(holder);

  const { blocker, evidence, mergeStatus } = await inspectCleanliness(
    worktreePath,
    branch,
    session?.gitIsDetached,
    task?.projectId?.startsWith('local/') === true,
  );
  return {
    ...base,
    removable: blocker === undefined,
    ...(blocker !== undefined ? { blocker } : {}),
    evidence,
    ...(mergeStatus ? { baselineRef: mergeStatus.baselineRef } : {}),
  };
}

type WorktreeSkippedEvent = Extract<InteractionEvent, { type: 'worktree_skipped' }>;
type WorktreeKeptEvent = Extract<InteractionEvent, { type: 'worktree_kept' }>;

/**
 * The log records identity/protection blockers as `worktree_skipped` (closed
 * reason union) and cleanliness blockers as `worktree_kept` (free-form reason).
 * Returns null for the cleanliness blockers, which belong in the other event.
 */
function skippedReasonForBlocker(blocker: WorktreeCleanupBlocker): WorktreeSkippedEvent['reason'] | null {
  switch (blocker) {
    case 'not-found':
      return 'not found';
    case 'protected-marker':
      return 'protected';
    case 'shared-with-active-task':
    case 'reserved-for-chain':
      return 'shared';
    case 'primary-working-tree':
    case 'not-a-linked-worktree':
    case 'protected-branch':
    case 'repository-context-unavailable':
    case 'repository-context-mismatch':
      // Guard reasons were already logged verbatim.
      return blocker;
    default:
      return null;
  }
}

/** Free-form `worktree_kept` reason, preserving the pre-refactor wording. */
function keptReasonForBlocker(blocker: WorktreeCleanupBlocker): string {
  switch (blocker) {
    case 'detached-head':
      return 'detached HEAD';
    case 'no-branch':
      return 'no branch info';
    case 'uncommitted-changes':
      return 'uncommitted changes';
    case 'unmerged-commits':
      return 'unmerged commits';
    case 'git-status-failed':
      return 'git status failed';
    case 'unmerged-check-failed':
      return 'unmerged commits check failed';
    default:
      return blocker;
  }
}

/**
 * Build the interaction-log event for a blocked cleanup.
 *
 * Branch presence mirrors the pre-refactor calls exactly: guard reasons carried
 * it, `protected`/`shared`/`not found` did not.
 */
function blockedCleanupEvent(
  blocker: WorktreeCleanupBlocker,
  taskId: string,
  worktreePath: string,
  branch: string | undefined,
): WorktreeSkippedEvent | WorktreeKeptEvent {
  const timestamp = nowISO();
  const skippedReason = skippedReasonForBlocker(blocker);
  if (skippedReason !== null) {
    const carriesBranch = skippedReason !== 'not found'
      && skippedReason !== 'protected'
      && skippedReason !== 'shared';
    return {
      type: 'worktree_skipped',
      taskId,
      worktreePath,
      ...(carriesBranch && branch !== undefined ? { branch } : {}),
      reason: skippedReason,
      timestamp,
    };
  }
  return {
    type: 'worktree_kept',
    taskId,
    worktreePath,
    branch,
    reason: keptReasonForBlocker(blocker),
    timestamp,
  };
}

/** Run `git worktree prune` to clean up stale registry entries. */
async function pruneStaleEntries(repoPath: string): Promise<void> {
  await git('-C', repoPath, 'worktree', 'prune');
}

type CleanupAbortCheck = () => boolean;

interface DeleteBranchOptions {
  baselineRef: string;
  shouldAbort?: CleanupAbortCheck;
}

const ZERO_OID = '0000000000000000000000000000000000000000';

function hasCheckedOutBranch(worktrees: string, branch: string): boolean {
  return worktrees.split(/\r?\n/).some((line) => line === `branch refs/heads/${branch}`);
}

async function restoreBranchIfAbsent(repoPath: string, branch: string, oid: string): Promise<void> {
  const currentRef = await git('-C', repoPath, 'rev-parse', '--verify', `refs/heads/${branch}`);
  if (currentRef === null) {
    await git('-C', repoPath, 'update-ref', `refs/heads/${branch}`, oid, ZERO_OID);
  }
}

/** Delete a safely classified local branch, preserving -d's guard when possible. */
async function deleteBranch(
  repoPath: string,
  branch: string,
  options: DeleteBranchOptions,
): Promise<boolean> {
  const { baselineRef, shouldAbort } = options;
  if (!baselineRef || shouldAbort?.()) return false;

  // Capture the exact ref before using branch -d. Git's own -d decision may
  // use an upstream that differs from Kookr's cleanup baseline, so it is only
  // accepted after the shared squash-aware classification succeeds.
  const expectedOid = await git('-C', repoPath, 'rev-parse', '--verify', `refs/heads/${branch}`);
  if (!expectedOid) return false;
  const mergeStatus = await resolveWorktreeMergeStatus(repoPath, branch, { baselineRef });
  if (
    !mergeStatus
    || mergeStatus.mergeCheckFailed
    || (mergeStatus.classification !== 'merged' && mergeStatus.classification !== 'patch_equivalent')
  ) {
    return false;
  }

  if (shouldAbort?.()) return false;

  const result = await git('-C', repoPath, 'branch', '-d', branch);
  if (result !== null) {
    const worktreesAfterBranchDelete = await git('-C', repoPath, 'worktree', 'list', '--porcelain');
    if (worktreesAfterBranchDelete !== null && !hasCheckedOutBranch(worktreesAfterBranchDelete, branch) && !shouldAbort?.()) {
      return true;
    }
    await restoreBranchIfAbsent(repoPath, branch, expectedOid);
    return false;
  }

  if (shouldAbort?.()) return false;

  // A branch can be checked out by a worktree owned outside Kookr's task
  // registry. Never fall back to update-ref while Git still reports it as
  // occupied, and fail closed if the occupancy probe itself is unavailable.
  const currentOid = await git('-C', repoPath, 'rev-parse', '--verify', `refs/heads/${branch}`);
  if (currentOid !== expectedOid) return false;

  const worktrees = await git('-C', repoPath, 'worktree', 'list', '--porcelain');
  if (worktrees === null) return false;
  if (hasCheckedOutBranch(worktrees, branch)) return false;

  // `branch -d` only understands raw ancestry. Revalidate against the same
  // squash-aware classifier, then compare-and-delete the exact ref that was
  // classified. A concurrent ref replacement must make deletion fail rather
  // than turn the safe fallback into an unconditional force-delete.
  const revalidatedMergeStatus = await resolveWorktreeMergeStatus(repoPath, branch, { baselineRef });
  if (
    !revalidatedMergeStatus
    || revalidatedMergeStatus.mergeCheckFailed
    || (revalidatedMergeStatus.classification !== 'merged'
      && revalidatedMergeStatus.classification !== 'patch_equivalent')
  ) {
    return false;
  }

  if (shouldAbort?.()) return false;

  // Recheck both lifecycle state and Git worktree occupancy immediately
  // before the compare-and-delete mutation.
  const worktreesBeforeDelete = await git('-C', repoPath, 'worktree', 'list', '--porcelain');
  if (worktreesBeforeDelete === null || hasCheckedOutBranch(worktreesBeforeDelete, branch)) {
    return false;
  }
  if (shouldAbort?.()) return false;

  const deleted = await git('-C', repoPath, 'update-ref', '-d', `refs/heads/${branch}`, expectedOid);
  if (deleted === null) return false;

  // The ref mutation is conditional on expectedOid. Recheck the two
  // destructive preconditions after it as well; if a task reopened or a
  // worktree appeared during the short mutation window, restore only an
  // absent ref and report failure rather than leaving a dangling checkout.
  const worktreesAfterDelete = await git('-C', repoPath, 'worktree', 'list', '--porcelain');
  const reopened = shouldAbort?.() === true;
  if (worktreesAfterDelete === null || hasCheckedOutBranch(worktreesAfterDelete, branch) || reopened) {
    await restoreBranchIfAbsent(repoPath, branch, expectedOid);
    return false;
  }
  return true;
}

/** Collect all unique worktree paths from a task's sessions. */
function getWorktreePaths(task: Task): string[] {
  const paths = new Set<string>();
  for (const s of task.sessions) {
    if (s.gitIsWorktree && s.cwd) {
      paths.add(s.cwd);
    }
  }
  return [...paths];
}

/**
 * Find a live user, other than this cleanup, that still needs the worktree:
 * another non-terminal task (open, pending or inProgress) with a session in
 * it, or with no session yet and the path as its cwd
 * (`shared-with-active-task`), or a playbook chain that will run another
 * iteration in it (`reserved-for-chain`). A task with a session there wins
 * over the chain, since it is the more immediate user.
 *
 * A chain tip counts even once it is terminal, and even when it is the task
 * being cleaned up: a finished iteration stays the tip until the chain service's
 * next sweep launches its successor in the same cwd. Removing the worktree in
 * that window makes the successor fail with "working directory does not exist"
 * and the chain end `launch_failed` (issue #3743, item 4). A tip that has no
 * session yet (a successor still queued as `pending`, or one whose launch
 * failed before a session started and will be retried) is matched by its task
 * cwd, which is where its session will run.
 */
function findWorktreeHolder(
  taskStore: TaskStore,
  taskId: string,
  worktreePath: string,
): 'shared-with-active-task' | 'reserved-for-chain' | undefined {
  const allTasks = taskStore.viewTasks();
  const liveOthers = allTasks.filter((task) => task.id !== taskId && !isTerminalStatus(task.status));
  if (liveOthers.some((task) => hasWorktreeSessionAt(task, worktreePath))) return 'shared-with-active-task';
  if (chainReservesPath(allTasks, worktreePath, taskId)) return 'reserved-for-chain';
  // A live task with no session yet (a queued `pending` launch, a reopened
  // task awaiting relaunch) will run in its cwd, so it holds that path too
  // (issue #4356). Checked after the chain, so a queued chain successor is
  // still reported as the chain's hold.
  const sessionlessHolder = liveOthers.some(
    (task) => task.sessions.length === 0 && samePath(task.cwd, worktreePath),
  );
  return sessionlessHolder ? 'shared-with-active-task' : undefined;
}

/**
 * True when a playbook chain will still run an iteration in this worktree.
 * `completingTaskId` is the task whose completion is being decided; see
 * {@link chainNeedsCwd}.
 */
function chainReservesPath(allTasks: readonly Task[], worktreePath: string, completingTaskId: string): boolean {
  return allTasks.some((task) => {
    if (!chainNeedsCwd(task, allTasks, task.id === completingTaskId)) return false;
    const sessionless = task.sessions.length === 0 && samePath(task.cwd, worktreePath);
    return sessionless || hasWorktreeSessionAt(task, worktreePath);
  });
}

/**
 * True when a playbook chain still holds one of this task's worktrees, the
 * case the completion dialog shows as `reserved-for-chain`. Completion uses it
 * to tell an operator's "keep worktree" choice apart from a `false` the dialog
 * sent only because the chain held the worktree (issue #3972). Unlike the
 * dialog's blocker, another active task using the path does not hide the
 * chain's hold here.
 */
export function isTaskWorktreeReservedForChain(taskStore: TaskStore, taskId: string): boolean {
  const task = taskStore.getTask(taskId);
  if (!task) return false;
  const allTasks = taskStore.viewTasks();
  return getWorktreePaths(task).some((path) => chainReservesPath(allTasks, path, taskId));
}

function hasWorktreeSessionAt(task: Task, worktreePath: string): boolean {
  return task.sessions.some((s) => s.gitIsWorktree && s.cwd && samePath(s.cwd, worktreePath));
}

/**
 * True when the task is its chain's live tip and the chain is not about to end:
 * the iteration is still running (or queued), or it finished and the next
 * sweep will launch a successor in the same cwd. Asks the chain's own policy,
 * through the same tip view the chain service uses, so a final iteration
 * (count or deadline reached, stop requested, cancelled, runaway) releases its
 * worktree here. A chain that only decides to end later (a stop sent after the
 * tip finished, the deadline passing before the next sweep, the successor's
 * launch failing) is reclaimed by the chain service when it ends the chain.
 *
 * `beingCompleted` marks the tip whose own completion is being decided (the
 * completion dialog, and the hold check that runs before the transition). A
 * running tip always gets `wait` from the chain policy, so for that task the
 * decision is predicted as if the iteration had completed now. Otherwise the
 * final iteration of a chain, completed from the dashboard while it still
 * runs, would show its worktree as kept for a next iteration that will never
 * run, and the chain's end would then remove it anyway (issue #4019). Any
 * other running tip keeps holding its worktree.
 */
function chainNeedsCwd(task: Task, allTasks: readonly Task[], beingCompleted: boolean): boolean {
  if (!task.chain || !isLiveChainTip(task, allTasks)) return false;
  const now = new Date();
  const view = chainTipView({ ...task, chain: task.chain });
  let predicted = view;
  if (beingCompleted && classifyIteration(view).kind === 'running') {
    // A reopened task keeps its prior terminalReceipt as history (for recovery
    // correlation and API gating); omit it when predicting a new completion so
    // a stale `delivered_sweep` receipt does not trigger `runaway` and release
    // the worktree early.
    const { terminalReceipt: _staleReceipt, ...activeView } = view;
    predicted = { ...activeView, status: 'completed' as const, finishedAt: now };
  }
  return decideChainStep(predicted, now).kind !== 'end';
}

/** Get session info for a worktree path from the task. */
function getSessionForWorktree(task: Task, worktreePath: string) {
  return task.sessions.find((s) => s.gitIsWorktree && s.cwd && samePath(s.cwd, worktreePath));
}

function markWorktreeCleanedUp(taskStore: TaskStore, taskId: string, task: Task, worktreePath: string): void {
  for (const session of task.sessions) {
    if (session.gitIsWorktree && session.cwd && samePath(session.cwd, worktreePath)) {
      taskStore.updateSessionWorktreeHealth(taskId, session.tmuxSession, 'cleaned_up');
    }
  }
}

/**
 * Inspect every worktree a task owns, without touching any of them.
 *
 * Enumerates paths through the same `getWorktreePaths` the cleanup uses, so
 * the dialog is answering for exactly the set that cleanup would act on —
 * a task with two worktrees gets two verdicts, not a guess about the first.
 */
export async function inspectTaskWorktrees(
  taskStore: TaskStore,
  taskId: string,
): Promise<WorktreeCleanupVerdict[]> {
  const task = taskStore.getTask(taskId);
  if (!task) return [];
  return Promise.all(
    getWorktreePaths(task).map((path) => inspectWorktreeCleanup(taskStore, taskId, path)),
  );
}

/**
 * Clean up worktrees for a completed/cancelled task.
 * Fires asynchronously — does NOT block the caller.
 * Checks task.status before each destructive step to abort if reopened.
 *
 * Returns the number of worktree directories actually removed from disk
 * (preserved / already-gone / failed worktrees are not counted), so callers
 * can report honest reap counts instead of "worktrees this task owned".
 */
export async function cleanupTaskWorktrees(
  taskStore: TaskStore,
  taskId: string,
  interactionLog?: DeferredInteractionLogWriter,
): Promise<number> {
  const task = taskStore.getTask(taskId);
  if (!task) return 0;

  const paths = getWorktreePaths(task);
  if (paths.length === 0) return 0;

  let removed = 0;
  for (const worktreePath of paths) {
    try {
      if (await cleanupSingleWorktree(taskStore, taskId, task, worktreePath, interactionLog)) {
        removed += 1;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await interactionLog?.append({
        type: 'worktree_cleanup_failed',
        taskId,
        worktreePath,
        error: message,
        timestamp: nowISO(),
      });
    }
  }
  return removed;
}

/**
 * Clean up worktrees for tasks driven to a terminal state by `reconcile()`.
 *
 * `reconcile()` calls the RAW `TaskStore` terminal methods (completeTask /
 * terminateTask), bypassing the agent-lifecycle wrappers that normally fire
 * worktree cleanup. Without this, a task whose sessions all die — the common
 * case for abandoned or crashed agents — leaves its worktree on disk forever
 * (issue #1727: 949 stale checkouts, ~200 GB, filled the prod disk). This is
 * the disk-level twin of the reconcile claim-release call for issue-ownership
 * locks: an additive step on the reconcile path, alongside claim release and
 * onTaskOutcome.
 *
 * Behavior mirrors the manual wrappers exactly:
 * - `tasksTerminated` (dead-session crash path, like `terminateTask`) is
 *   always cleaned.
 * - `tasksCompleted` (clean-turn finish, like `completeTask`) is cleaned only
 *   when `cleanupCompleted` is true (default), so a user who set
 *   `cleanupWorktreeOnComplete=false` keeps their completed-task worktrees.
 *
 * Every safety gate is inherited wholesale from `cleanupTaskWorktrees` →
 * `inspectWorktreeCleanup`: dirty trees, unmerged commits, and worktrees still
 * used by a live open/inProgress task or by a playbook chain that will run
 * another iteration in them are preserved, never removed. A task
 * that is no longer terminal by the time cleanup runs — reopened by a user, or
 * relaunched by boot crash recovery — is skipped up front, so a worktree that
 * a live session just re-adopted is never reaped out from under it.
 *
 * Awaits all cleanups sequentially so callers can await for deterministic
 * tests and resource use stays bounded even with hundreds of stale checkouts;
 * each per-task cleanup already swallows its own errors, so this never rejects.
 * Returns the task ids that had at least one worktree actually removed (for an
 * honest reap-count summary log).
 */
export async function cleanupReconciledTaskWorktrees(
  taskStore: TaskStore,
  reconcileResult: {
    readonly tasksCompleted: readonly string[];
    readonly tasksTerminated: readonly string[];
  },
  interactionLog?: DeferredInteractionLogWriter,
  opts: { cleanupCompleted?: boolean } = {},
): Promise<string[]> {
  const cleanupCompleted = opts.cleanupCompleted ?? true;
  const taskIds = new Set<string>(reconcileResult.tasksTerminated);
  if (cleanupCompleted) {
    for (const id of reconcileResult.tasksCompleted) taskIds.add(id);
  }

  const reaped: string[] = [];
  for (const taskId of taskIds) {
    const task = taskStore.getTask(taskId);
    // Skip tasks a live session may have re-adopted since reconcile ran
    // (user reopen, or boot crash-recovery relaunch). cleanupSingleWorktree
    // also guards the 'open' status per-step, but re-checking terminal status
    // here additionally covers a recovery relaunch that advanced the task to
    // 'inProgress' before this reap started.
    if (!task || !isTerminalStatus(task.status)) continue;
    if (getWorktreePaths(task).length === 0) continue;
    if (await cleanupTaskWorktrees(taskStore, taskId, interactionLog) > 0) {
      reaped.push(taskId);
    }
  }
  return reaped;
}

/**
 * Reclaim a chain member's worktree once its chain has ended (the playbook
 * chain service's `reclaimWorktree` hook). Follows the reconcile sweep's rule:
 * a cancelled or terminated member is always cleaned, a completed one only
 * while `cleanupOnComplete` is on and only when the operator did not choose to
 * keep its worktree when completing it (`worktreeKeptOnComplete`, issue
 * #3972). A member that is no longer terminal is skipped, and every safety gate
 * (dirty, unmerged, shared) still holds. Returns true when a worktree was
 * removed.
 */
export async function reclaimEndedChainWorktree(
  taskStore: TaskStore,
  taskId: string,
  interactionLog: DeferredInteractionLogWriter | undefined,
  opts: { cleanupOnComplete: boolean },
): Promise<boolean> {
  const task = taskStore.getTask(taskId);
  if (!task) return false;
  const completed = task.status === 'completed';
  const reaped = await cleanupReconciledTaskWorktrees(
    taskStore,
    completed
      ? { tasksCompleted: [taskId], tasksTerminated: [] }
      : { tasksCompleted: [], tasksTerminated: [taskId] },
    interactionLog,
    { cleanupCompleted: opts.cleanupOnComplete && task.worktreeKeptOnComplete !== true },
  );
  return reaped.length > 0;
}

/**
 * True when cleanup must stop touching this task's worktree: the task is gone,
 * or it is no longer terminal. Checking only `'open'` missed a reopened or
 * crash-recovered task that had already advanced to `pending`/`inProgress`
 * while git inspection ran, and deleted its live worktree (issue #4356).
 */
function isTaskLiveOrGone(taskStore: TaskStore, taskId: string): boolean {
  const status = taskStore.getTask(taskId)?.status;
  return !status || !isTerminalStatus(status);
}

// Returns true only when the worktree directory was actually removed from
// disk (so callers can report an honest reap count); false when it was
// preserved, skipped, already gone, or removal failed.
async function cleanupSingleWorktree(
  taskStore: TaskStore,
  taskId: string,
  task: Task,
  worktreePath: string,
  interactionLog?: DeferredInteractionLogWriter,
): Promise<boolean> {
  // The same inspection the completion dialog displays. Running the guard
  // cascade here — rather than re-implementing it — is what keeps the dialog's
  // claim and this outcome from drifting apart.
  const verdict = await inspectWorktreeCleanup(taskStore, taskId, worktreePath);

  // The path is already gone, so its owning repository can no longer be
  // established safely. Do not guess a repo for pruning.
  if (verdict.blocker === 'not-found') {
    markWorktreeCleanedUp(taskStore, taskId, task, worktreePath);
    await interactionLog?.append({
      type: 'worktree_skipped',
      taskId,
      worktreePath,
      reason: 'not found',
      timestamp: nowISO(),
    });
    return false;
  }

  if (verdict.blocker !== undefined) {
    await interactionLog?.append(
      blockedCleanupEvent(verdict.blocker, taskId, worktreePath, verdict.branch),
    );
    return false;
  }

  const session = getSessionForWorktree(task, worktreePath);
  const branch = verdict.branch;
  const isDetached = session?.gitIsDetached;

  // --- Destructive steps: check task status before each ---

  // Guard: abort if the task is live again (reopened, or relaunched by crash
  // recovery and already `pending`/`inProgress`) or no longer exists.
  if (isTaskLiveOrGone(taskStore, taskId)) {
    await interactionLog?.append({
      type: 'worktree_skipped',
      taskId,
      worktreePath,
      reason: 'task reopened',
      timestamp: nowISO(),
    });
    return false;
  }

  // Step 1: Remove the registered worktree through Git. `force` preserves the
  // existing automatic cleanup behavior for ignored build outputs, but it is
  // accepted only after the shared identity/protection guard and clean-tree
  // checks above pass.
  const removal = await removeRegisteredWorktree(worktreePath, {
    force: true,
    expectedHead: session?.gitCommit,
    expectedBranch: branch,
    expectedDetached: isDetached,
    expectedGitDir: session?.gitDir,
  });
  if (!removal.removed || !removal.target) {
    await interactionLog?.append({
      type: 'worktree_cleanup_failed',
      taskId,
      worktreePath,
      branch,
      error: removal.stderr ?? removal.reason ?? 'worktree removal failed',
      timestamp: nowISO(),
    });
    return false;
  }

  // The directory is gone from disk now — the reap succeeded. Any failure in
  // the follow-up prune / branch-delete steps below does not un-remove it, so
  // every path from here returns true.
  const repoPath = removal.target.commonDir;
  const cleanedBranch = removal.target.branch;
  markWorktreeCleanedUp(taskStore, taskId, task, worktreePath);

  // Guard again before prune + branch delete
  if (isTaskLiveOrGone(taskStore, taskId)) {
    await interactionLog?.append({
      type: 'worktree_skipped',
      taskId,
      worktreePath,
      reason: 'task reopened',
      timestamp: nowISO(),
    });
    return true;
  }

  // Step 2: Prune git worktree registry
  await pruneStaleEntries(repoPath);

  // Step 3: Delete merged branch
  if (cleanedBranch) {
    const branchDeleted = await deleteBranch(
      repoPath,
      cleanedBranch,
      {
        baselineRef: verdict.baselineRef ?? '',
        shouldAbort: () => isTaskLiveOrGone(taskStore, taskId),
      },
    );
    if (!branchDeleted) {
      await interactionLog?.append({
        type: 'worktree_cleanup_failed',
        taskId,
        worktreePath,
        branch: cleanedBranch,
        error: 'branch deletion failed after worktree removal',
        timestamp: nowISO(),
      });
      return true;
    }
  }

  await interactionLog?.append({
    type: 'worktree_cleaned',
    taskId,
    worktreePath,
    branch: cleanedBranch,
    timestamp: nowISO(),
  });
  return true;
}
