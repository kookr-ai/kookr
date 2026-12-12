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
} from '../core/claude-account-failover.js';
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
}

export interface ClaudeAccountFailoverPassResult {
  /** Tasks moved (relaunched or queued on the new account) with where they went. */
  switched: Array<{ taskId: string; from: string; to: string; outcome: 'relaunched' | 'queued' }>;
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

export function createClaudeAccountFailover(deps: ClaudeAccountFailoverDeps) {
  const inFlight = new Set<string>();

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

    // Snapshot first: a switch below changes task state while we iterate.
    const candidates = deps.taskStore
      .viewLiveTasks()
      .filter((task) => task.agentType === 'claude-code' && task.status === 'inProgress')
      .map((task) => task.id);

    for (const taskId of candidates) {
      if (inFlight.has(taskId)) continue;
      const task = deps.taskStore.getTask(taskId);
      if (!task || task.status !== 'inProgress') continue;

      const state = task.metadata?.claudeFailover;
      // A launch pins the account when any is registered; an unpinned running
      // task was launched before one was, so it runs on the host login.
      const currentAccount = task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
      const evidence = getEvidence(task);
      const stale = evidence !== null && agentResumedAfterStopFailure(evidence.events ?? []);
      const decision = decideClaudeAccountFailover({
        pauseDetail: evidence === null || stale ? undefined : classifyProviderPause(evidence).detail,
        currentAccount,
        fallbackOrder: order,
        triedAccounts: state?.tried ?? [],
        autoRecoveryOff: state?.autoRecoveryOff === true,
        registeredAccounts,
      });
      if (decision.action !== 'switch') continue;
      if (result.switched.length + result.failed.length >= MAX_FAILOVER_SWITCHES_PER_PASS) break;

      inFlight.add(taskId);
      try {
        deps.taskStore.recordClaudeFailover(taskId, { tried: [currentAccount, decision.to] });
        let outcome: SwitchClaudeAccountResult;
        try {
          outcome = await deps.switchClaudeAccount(taskId, decision.to, {
            actor: { source: CLAUDE_FAILOVER_ACTOR_SOURCE },
          });
        } catch (err) {
          outcome = {
            outcome: 'invalid',
            code: 'switch_threw',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (outcome.outcome === 'relaunched' || outcome.outcome === 'queued') {
          result.switched.push({ taskId, from: currentAccount, to: decision.to, outcome: outcome.outcome });
          console.log(
            `[claude-failover] task ${taskId} moved from "${currentAccount}" to "${decision.to}" (${outcome.outcome}): usage limit`,
          );
        } else {
          const error = 'error' in outcome ? outcome.error : `unexpected outcome ${outcome.outcome}`;
          // The task may have been deleted meanwhile; nothing to turn off then.
          if (deps.taskStore.getTask(taskId)) {
            deps.taskStore.recordClaudeFailover(taskId, { autoRecoveryOff: true });
          }
          result.failed.push({ taskId, to: decision.to, error });
          console.warn(
            `[claude-failover] switching task ${taskId} to "${decision.to}" failed; auto-recovery is off for it: ${error}`,
          );
        }
      } finally {
        inFlight.delete(taskId);
      }
    }
    return result;
  }

  return { runPass };
}
