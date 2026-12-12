/**
 * Automatic Claude account failover pass (issues #4240, #4233).
 *
 * Runs on the liveness tick. For each running claude-code task that is
 * provider-paused by a first-party usage-limit `stop_failure`, asks the pure
 * decision ({@link decideClaudeAccountFailover}) for the next account and moves
 * the task there with the same use case `kookr account switch` runs
 * (`switchClaudeAccount`: in place, conversation resumed, worktree and claims
 * kept). With no `claudeAccountFailoverOrder` configured it does nothing.
 *
 * Quota state and moving back (slice 2). A usage-limit stop marks the
 * account the task was on out of quota (until the reset time in the
 * `stop_failure`'s message when it can be read, else the 5-hour default), and
 * failover skips accounts marked out. A task moved off account A remembers
 * `reclaim: { account: A, after: <A's planned reset> }`; once A is no longer
 * marked out (it reset, or a test cleared it), the task is moved back to A, which starts its tried list
 * over. A successful `kookr account test` on an account clears its mark early.
 *
 * At most {@link MAX_FAILOVER_SWITCHES_PER_PASS} tasks move per pass.
 *
 * Two guards keep it from looping:
 * - Only `inProgress` tasks are considered. A switched task that has to wait
 *   for a slot is `pending` on its old session, whose `stop_failure` is still
 *   in the event window; acting on it again would walk the whole list without
 *   ever running.
 * - The accounts the task is leaving and moving to are written to
 *   `metadata.claudeFailover.tried` before the switch is awaited, so a task is
 *   never moved to the same account twice, and a switch error (anything but a
 *   relaunch or a queued relaunch) turns auto-recovery off for that task.
 */

import type { Task, TaskStore } from '../core/tasks.js';
import {
  HOST_CLAUDE_ACCOUNT,
  type ClaudeAccountRegistry,
} from '../core/claude-accounts.js';
import {
  agentResumedAfterStopFailure,
  decideClaudeAccountFailover,
  newestStopFailureMessage,
} from '../core/claude-account-failover.js';
import { isUsageLimitPauseDetail } from '../core/claude-account-failover.js';
import { outOfQuotaAccounts, parseUsageLimitResetMs } from '../core/claude-account-quota.js';
import type { ClaudeAccountQuotaStore } from './claude-account-quota-store.js';
import { classifyProviderPause, type ProviderPauseEvidence } from '../core/provider-pause.js';
import type { SwitchClaudeAccountResult } from './use-cases/switch-claude-account.js';

export interface ClaudeAccountFailoverDeps {
  taskStore: Pick<TaskStore, 'viewLiveTasks' | 'getTask' | 'recordClaudeFailover'>;
  /** The operator's ordered fallback list, read every pass (live). Empty or undefined means off. */
  getFailoverOrder: () => readonly string[] | undefined;
  loadClaudeAccounts: () => ClaudeAccountRegistry;
  switchClaudeAccount: (
    taskId: string,
    account: string,
    opts: { actor: { source: string } },
  ) => Promise<SwitchClaudeAccountResult>;
  /** Per-account out-of-quota state. */
  quota: Pick<ClaudeAccountQuotaStore, 'snapshot' | 'isOutOfQuota' | 'markOutOfQuota'>;
  /** Clock, for tests. */
  now?: () => number;
}

export interface ClaudeAccountFailoverPassResult {
  /** Tasks moved (relaunched or queued) with where they went. `reclaim` marks a move back. */
  switched: Array<{
    taskId: string;
    from: string;
    to: string;
    outcome: 'relaunched' | 'queued';
    reclaim?: true;
  }>;
  /** Tasks whose switch failed; auto-recovery is now off for each. */
  failed: Array<{ taskId: string; to: string; error: string }>;
}

/**
 * Most tasks one pass moves. Each switch waits for the agent's relaunch, and
 * the pass runs inside the liveness tick, so when an account runs out and all
 * its tasks pause together, moving them all at once would hold up the tick's
 * other sweeps for that many launches. The rest are moved on the next tick.
 */
export const MAX_FAILOVER_SWITCHES_PER_PASS = 3;

export const CLAUDE_FAILOVER_ACTOR_SOURCE = 'auto-failover';
export const CLAUDE_RECLAIM_ACTOR_SOURCE = 'auto-failover-reclaim';

export function createClaudeAccountFailover(deps: ClaudeAccountFailoverDeps) {
  const inFlight = new Set<string>();
  const now = deps.now ?? Date.now;

  /**
   * One pass. `getEvidence` is the provider-pause evidence the liveness tick
   * already reads for a task (recent agent events and so on), or null when it
   * has none. A limit the agent already worked through is ignored.
   */
  async function runPass(
    getEvidence: (task: Task) => ProviderPauseEvidence | null,
  ): Promise<ClaudeAccountFailoverPassResult> {
    const result: ClaudeAccountFailoverPassResult = { switched: [], failed: [] };
    const order = deps.getFailoverOrder() ?? [];
    if (order.length === 0) return result;

    const registry = deps.loadClaudeAccounts();
    const registeredAccounts = [HOST_CLAUDE_ACCOUNT, ...Object.keys(registry.accounts)];
    const budgetLeft = () => result.switched.length + result.failed.length < MAX_FAILOVER_SWITCHES_PER_PASS;

    // Snapshot first: a switch below changes task state while we iterate.
    const candidates = deps.taskStore
      .viewLiveTasks()
      .filter((task) => task.agentType === 'claude-code' && task.status === 'inProgress')
      .map((task) => task.id);

    // Moves one task, recording the outcome. Returns true when it moved.
    async function move(
      taskId: string,
      from: string,
      to: string,
      source: string,
      onMoved: () => void,
      onFailed: () => void,
    ): Promise<boolean> {
      inFlight.add(taskId);
      try {
        let outcome: SwitchClaudeAccountResult;
        try {
          outcome = await deps.switchClaudeAccount(taskId, to, { actor: { source } });
        } catch (err) {
          outcome = {
            outcome: 'invalid',
            code: 'switch_threw',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (outcome.outcome === 'relaunched' || outcome.outcome === 'queued') {
          onMoved();
          result.switched.push({
            taskId,
            from,
            to,
            outcome: outcome.outcome,
            ...(source === CLAUDE_RECLAIM_ACTOR_SOURCE ? { reclaim: true as const } : {}),
          });
          console.log(`[claude-failover] task ${taskId} moved from "${from}" to "${to}" (${outcome.outcome}, ${source})`);
          return true;
        }
        const error = 'error' in outcome ? outcome.error : `unexpected outcome ${outcome.outcome}`;
        // The task may have been deleted meanwhile; nothing to turn off then.
        if (deps.taskStore.getTask(taskId)) onFailed();
        result.failed.push({ taskId, to, error });
        console.warn(
          `[claude-failover] switching task ${taskId} to "${to}" failed; auto-recovery is off for it: ${error}`,
        );
        return false;
      } finally {
        inFlight.delete(taskId);
      }
    }

    // Phase 1: note which accounts hit a limit, before anything else can pick them.
    const limited = new Map<string, string>();
    for (const taskId of candidates) {
      const task = deps.taskStore.getTask(taskId);
      if (!task || task.status !== 'inProgress') continue;
      const evidence = getEvidence(task);
      if (evidence === null || agentResumedAfterStopFailure(evidence.events ?? [])) continue;
      const detail = classifyProviderPause(evidence).detail;
      if (!isUsageLimitPauseDetail(detail)) continue;
      limited.set(taskId, detail!);
      const account = task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
      const message = newestStopFailureMessage(evidence.events ?? []);
      const resetMs = message === undefined ? undefined : parseUsageLimitResetMs(message, now());
      deps.quota.markOutOfQuota(account, resetMs, now());
    }

    // Phase 2: move usage-limited tasks to the next untried, in-quota account.
    for (const taskId of candidates) {
      const pauseDetail = limited.get(taskId);
      if (inFlight.has(taskId) || pauseDetail === undefined) continue;
      const task = deps.taskStore.getTask(taskId);
      if (!task || task.status !== 'inProgress') continue;
      const state = task.metadata?.claudeFailover;
      // A launch pins the account when any is registered; an unpinned running
      // task was launched before one was, so it runs on the host login.
      const currentAccount = task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
      const decision = decideClaudeAccountFailover({
        pauseDetail,
        currentAccount,
        fallbackOrder: order,
        triedAccounts: state?.tried ?? [],
        autoRecoveryOff: state?.autoRecoveryOff === true,
        registeredAccounts,
        outOfQuotaAccounts: outOfQuotaAccounts(deps.quota.snapshot(), now()),
      });
      if (decision.action !== 'switch') continue;
      if (!budgetLeft()) break;

      // Remember where to go back to: the account this task first left, and
      // when its hold ends. Written before the switch is awaited, with the
      // tried list, so nothing can move the task to the same account twice.
      const firstMove = (state?.tried ?? []).length === 0;
      const until = deps.quota.snapshot().accounts[currentAccount]?.until;
      deps.taskStore.recordClaudeFailover(taskId, {
        tried: [currentAccount, decision.to],
        ...(firstMove && until !== undefined ? { reclaim: { account: currentAccount, after: until } } : {}),
      });
      await move(
        taskId,
        currentAccount,
        decision.to,
        CLAUDE_FAILOVER_ACTOR_SOURCE,
        () => undefined,
        () => { deps.taskStore.recordClaudeFailover(taskId, { autoRecoveryOff: true }); },
      );
    }

    // Phase 3: move tasks back to the account they first left, once it has reset.
    for (const taskId of candidates) {
      if (inFlight.has(taskId) || limited.has(taskId)) continue;
      const task = deps.taskStore.getTask(taskId);
      if (!task || task.status !== 'inProgress') continue;
      const state = task.metadata?.claudeFailover;
      const reclaim = state?.reclaim;
      if (!reclaim || state?.autoRecoveryOff === true) continue;
      const currentAccount = task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
      if (currentAccount === reclaim.account) {
        deps.taskStore.recordClaudeFailover(taskId, { reclaim: null });
        continue;
      }
      if (!registeredAccounts.includes(reclaim.account)) {
        deps.taskStore.recordClaudeFailover(taskId, { reclaim: null });
        continue;
      }
      // The mark ends at the reset time, or earlier when a successful test
      // cleared it. (`reclaim.after` records the hold's planned end for display;
      // the live mark is what decides.)
      if (deps.quota.isOutOfQuota(reclaim.account, now())) continue;
      if (!budgetLeft()) break;
      await move(
        taskId,
        currentAccount,
        reclaim.account,
        CLAUDE_RECLAIM_ACTOR_SOURCE,
        () => { deps.taskStore.recordClaudeFailover(taskId, { resetTried: [reclaim.account], reclaim: null }); },
        () => { deps.taskStore.recordClaudeFailover(taskId, { autoRecoveryOff: true, reclaim: null }); },
      );
    }
    return result;
  }

  return { runPass };
}
