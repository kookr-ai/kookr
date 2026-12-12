/**
 * Which usage-limit reset a provider-paused task waits on (issue #4240).
 *
 * The quota poller reads the host's own `claude login`. A task running on
 * another Claude account is limited by that account's window, so the host's
 * reset times say nothing about it. For such a task the reset comes from the
 * per-account out-of-quota store instead (the time in the account's own
 * `stop_failure`, else the 5-hour default).
 */

import { HOST_CLAUDE_ACCOUNT } from '../core/claude-accounts.js';
import type { ClaudeAccountQuotaStore } from './claude-account-quota-store.js';
import type { ProviderResetSource } from './provider-paused-ttl-sweep.js';

type QuotaView = Pick<ClaudeAccountQuotaStore, 'snapshot'>;

/** The account a task runs on; an unpinned task runs on the host login. */
export function taskClaudeAccount(task: { metadata?: { claudeAccount?: string } }): string {
  return task.metadata?.claudeAccount ?? HOST_CLAUDE_ACCOUNT;
}

/**
 * The reset source the reclaim should read for `task`: the host poller's view
 * for a host task, else a view built from the account's out-of-quota mark. An
 * account with no active mark has no known reset and no poller, which the
 * reclaim reads as "no quota source" (the normal soft and hard TTLs apply).
 */
export function resetSourceForTask(
  task: { metadata?: { claudeAccount?: string } },
  host: ProviderResetSource,
  store: QuotaView | undefined,
  nowMs: number,
): ProviderResetSource {
  const account = taskClaudeAccount(task);
  if (account === HOST_CLAUDE_ACCOUNT || store === undefined) return host;
  const resetsAtMs = accountResetMs(store, account, nowMs);
  if (resetsAtMs === undefined) return { quota: null, pollerState: 'disabled' };
  return {
    quota: {
      fiveHour: { utilization: 100, resetsAt: new Date(resetsAtMs).toISOString() },
      sevenDay: null,
      updatedAt: nowMs,
    },
    pollerState: 'healthy',
  };
}

/** Epoch ms when `account`'s out-of-quota hold ends, or undefined when it is not marked. */
export function accountResetMs(store: QuotaView, account: string, nowMs: number): number | undefined {
  const entry = store.snapshot().accounts[account];
  if (entry === undefined) return undefined;
  const until = Date.parse(entry.until);
  return Number.isFinite(until) && until > nowMs ? until : undefined;
}
