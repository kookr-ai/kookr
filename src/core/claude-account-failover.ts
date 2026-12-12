/**
 * Automatic Claude account failover: the pure decision (issues #4240, #4233).
 *
 * When a claude-code task stops because the Claude account it runs on hit its
 * usage limit, an operator can let Kookr move the task to another account that
 * still has quota. This module only answers "should this paused task move, and
 * to which account?". It does no I/O: the server pass that calls it
 * (`src/server/claude-account-failover.ts`) does the switching.
 *
 * What counts as a usage limit. Only a first-party `stop_failure`: the error
 * Claude Code itself reports about its own request, with a code of
 * `rate_limit*` or `quota_exceeded`. Everything else that
 * `classifyProviderPause` also calls a provider pause never moves a task:
 * text read off the pane or from tool output or error events (an agent that
 * merely read about a rate limit, #3574), a `stop_failure` whose *message*
 * looks like a limit, billing errors, and sign-in failures. Another account
 * cannot fix those, and moving on a false positive would spend a subscription
 * for nothing. This is the trigger definition #4233 asked for; #4240's
 * wording that also named Claude's "usage limit reached" text was dropped in
 * favour of it.
 *
 * Opt-in. The operator's ordered list (`claudeAccountFailoverOrder`) is the
 * only set of accounts ever used, and an empty list switches the feature off.
 */

import type { AgentEvent } from './agent-events.js';

/**
 * Whether the agent kept working after its newest `stop_failure`: a tool call,
 * a prompt (typed by the operator or injected), received input or a normal
 * turn end. The provider-pause detail scans the whole event window, so a limit
 * the agent already recovered from (the account reset, or an operator nudged
 * it) would otherwise still read as paused, and enabling failover would stop a
 * healthy agent. No `stop_failure` in the window counts as not resumed.
 */
/** The newest `stop_failure` in the window, or undefined when there is none. */
export function newestStopFailure(
  events: readonly AgentEvent[],
): Extract<AgentEvent, { type: 'stop_failure' }> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'stop_failure') return event;
  }
  return undefined;
}

export function agentResumedAfterStopFailure(events: readonly AgentEvent[]): boolean {
  let resumed = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i]!.type;
    if (type === 'stop_failure') return resumed;
    if (type === 'tool_use' || type === 'user_prompt' || type === 'input_received' || type === 'stop') {
      resumed = true;
    }
  }
  return false;
}

/** Result of {@link decideClaudeAccountFailover}. */
export type ClaudeAccountFailoverDecision =
  | { action: 'switch'; to: string }
  | {
      action: 'none';
      reason:
        | 'disabled'
        | 'not_usage_limit'
        | 'auto_recovery_off'
        | 'no_untried_account';
    };

export interface ClaudeAccountFailoverInput {
  /**
   * `detail` of `classifyProviderPause` for the task, for example
   * `stop_failure:rate_limit`. Undefined when the task is not provider-paused.
   */
  pauseDetail: string | undefined;
  /** Account the task runs on now (`host` for the host login). */
  currentAccount: string;
  /** The operator's ordered fallback list. Empty or absent means the feature is off. */
  fallbackOrder: readonly string[];
  /**
   * Accounts this task already ran on, the current one included. A target is
   * tried at most once per task, so every name here is skipped.
   */
  triedAccounts: readonly string[];
  /** Set after a switch error: auto-recovery stays off for this task. */
  autoRecoveryOff?: boolean;
  /**
   * Names that exist in the account registry. A listed name that is not
   * registered (a typo, a removed account) is skipped rather than attempted,
   * because the switch would fail and switch auto-recovery off for the task.
   */
  registeredAccounts: readonly string[];
  /**
   * Accounts currently known to be out of quota. They are skipped as targets,
   * since moving a task there would only meet the same limit.
   */
  outOfQuotaAccounts?: readonly string[];
}

/**
 * Whether a provider-pause detail is a first-party usage-limit report: a
 * `stop_failure:` whose error code is `rate_limit*` or `quota_exceeded`.
 * `stop_failure_message:*` (a message that merely reads like a limit), billing
 * and authentication errors do not qualify.
 */
export function isUsageLimitPauseDetail(detail: string | undefined): boolean {
  if (detail === undefined || !detail.startsWith('stop_failure:')) return false;
  const code = detail.slice('stop_failure:'.length);
  return code.startsWith('rate_limit') || code === 'quota_exceeded';
}

/**
 * Pick the account a usage-limited task should move to, or none.
 *
 * The target is the first account in the operator's list that is registered,
 * not yet tried by this task and not known to be out of quota.
 */
export function decideClaudeAccountFailover(
  input: ClaudeAccountFailoverInput,
): ClaudeAccountFailoverDecision {
  if (input.fallbackOrder.length === 0) return { action: 'none', reason: 'disabled' };
  if (!isUsageLimitPauseDetail(input.pauseDetail)) {
    return { action: 'none', reason: 'not_usage_limit' };
  }
  if (input.autoRecoveryOff === true) return { action: 'none', reason: 'auto_recovery_off' };

  const tried = new Set([...input.triedAccounts, input.currentAccount]);
  const registered = new Set(input.registeredAccounts);
  const outOfQuota = new Set(input.outOfQuotaAccounts ?? []);
  const to = input.fallbackOrder.find(
    (name) => registered.has(name) && !tried.has(name) && !outOfQuota.has(name),
  );
  return to === undefined
    ? { action: 'none', reason: 'no_untried_account' }
    : { action: 'switch', to };
}
