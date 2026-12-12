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
 * over. A successful **Test** in Settings clears an account's mark early. A task is only
moved back when it needs it: it is stopped on a limit right now, or its account is
itself marked out. A healthy task is not restarted when the first account returns.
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
  newestStopFailure,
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
  // Usage-limit stop_failures already turned into a mark. The event stays in the
  // window for as long as the agent sits paused, and marking it again every
  // tick would keep pushing the hold forward (and re-read "resets 3pm" as
  // tomorrow once 3pm has passed).
  const marked = new Set<string>();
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

    const movedThisPass = new Set<string>();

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
      const event = newestStopFailure(evidence.events ?? []);
      // Scope the dedupe key to the account and active session as well: a task
      // moved to a second account (or reclaimed back to the first) can hit a
      // stop_failure with the same generic message and no hookLineId/turnId,
      // and that new account must still be marked out of quota.
      const sessionKey = task.sessions[task.sessions.length - 1]?.tmuxSession ?? event?.sessionId ?? '';
      const key = `${taskId}|${account}|${sessionKey}|${event?.hookLineId ?? event?.turnId ?? ''}|${event?.lastMessage ?? ''}`;
      if (marked.has(key)) continue;
      if (marked.size >= 1000) marked.clear();
      marked.add(key);
      const resetMs = event === undefined ? undefined : parseUsageLimitResetMs(event.lastMessage, now());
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
      movedThisPass.add(taskId);

      // Remember where to go back to: the account this task first left, and
      // when its hold ends. Written before the switch is awaited, with the
      // tried list, so nothing can move the task to the same account twice.
      const firstMove = state?.reclaim === undefined;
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

    // Phase 3: move tasks back to the account they first left, once it is no
    // longer out of quota. Only a task that needs it moves: one stopped on a
    // limit right now (and with no other account to go to), or one on an
    // account that is itself out of quota. A task running fine where it is is
    // never restarted just because the first account came back.
    for (const taskId of candidates) {
      if (inFlight.has(taskId) || movedThisPass.has(taskId)) continue;
      const task = deps.taskStore.getTask(taskId);
      if (!task || task.status !== 'inProgress') continue;
      const state = task.metadata?.claudeFailover;
      const reclaim = state?.reclaim;
      if (!reclaim || state?.autoRecoveryOff === true) continue;
      const currentAccount = task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
      if (currentAccount === reclaim.account || !registeredAccounts.includes(reclaim.account)) {
        deps.taskStore.recordClaudeFailover(taskId, { reclaim: null });
        continue;
      }
      if (!limited.has(taskId) && !deps.quota.isOutOfQuota(currentAccount, now())) continue;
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
