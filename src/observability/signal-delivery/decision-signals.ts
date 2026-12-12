/**
 * Which operator signals reach Telegram.
 *
 * Telegram is the operator's phone. Every health detector used to page it:
 * train halted, then recovered; a smoke tick failing, then recovered; a project
 * with nothing to build; schedules paused. None of those needs an answer, and
 * the stream buried the few messages that do. By default Telegram now gets only
 * the signals where an agent is stuck until the operator acts, plus a short
 * allowlist of weekly `info` summaries (TELEGRAM_INFO_SIGNAL_SOURCES). Everything else
 * still reaches the dashboard, `operational-alerts.jsonl`, the outbox and
 * Discord. `KOOKR_SIGNAL_TELEGRAM_LEVEL=all` restores the full stream.
 *
 * Questions from `kookr ask` and the permission card's Approve / Deny message do
 * not pass through this outbox. The Telegram integration sends them directly,
 * so this filter never touches them.
 */

import type { OperatorSignal } from './operator-signal.js';

/**
 * `decisions`: only alerts from {@link DECISION_SIGNAL_SOURCES}.
 * `all`: every signal, as before.
 */
export type TelegramSignalLevel = 'decisions' | 'all';

export const DEFAULT_TELEGRAM_SIGNAL_LEVEL: TelegramSignalLevel = 'decisions';

/**
 * Signal sources where an agent cannot go on until the operator decides.
 * They are the operational-alert metric names, which the alert bridge uses as
 * the signal source.
 *
 * - `permission_prompt_wait` (src/server/permission-prompt-wait-alert.ts): a
 *   task has waited minutes on a permission prompt. It is the plain-text
 *   fallback when the Approve / Deny card could not be sent.
 * - `agent_self_report` (src/server/routes/self-report-routes.ts): an agent
 *   stopped because its instructions are unusable and needs new ones.
 * - `pr-watch` (src/cli/kookr-pr-watch.ts): the PR Watch launch breaker
 *   tripped, is still tripped a day later, or its ticks keep failing; nothing
 *   launches until the operator (or an agent they ask) re-arms it with
 *   `kookr pr-watch reset`.
 *
 * - `lucy-says-decision` (src/server/lucy-says-offline.ts): a line Lucy would
 *   have written in the dashboard about a task that needs the operator (failed,
 *   merge conflict, wants review, blocked by billing or sign-in), sent here
 *   only when no dashboard was open to take it. Her other lines use the source
 *   `lucy-says`, which Telegram gets only at level `all`.
 *
 * The strings are copied, not imported: this module sits below src/server. The
 * tests build the real alerts and check that they still pass.
 */
export const DECISION_SIGNAL_SOURCES: ReadonlySet<string> = new Set([
  'lucy-says-decision',
  'permission_prompt_wait',
  'agent_self_report',
  'pr-watch',
]);

/**
 * Low-priority `info` signals the operator asked to read on the phone even at
 * the default `decisions` level. Each is a scheduled summary, at most one a
 * week, so it cannot bury a decision.
 *
 * - `wisdom-digest` (src/core/wisdom-review/digest.ts, `kookr wisdom-review
 *   digest`): the weekly summary of the wisdom distillation and review
 *   (issue #4316, M4). The operator's rule is that this information comes to
 *   them; they do not go looking for it.
 */
export const TELEGRAM_INFO_SIGNAL_SOURCES: ReadonlySet<string> = new Set([
  'wisdom-digest',
]);

/**
 * Sources whose text comes from the operator's private stores, so they go only
 * to the operator's own Telegram chat with the bot, never to the Discord
 * webhook, which every other signal reaches.
 *
 * - `wisdom-digest`: quotes claims from the private wisdom store.
 * - `lucy-says`, `lucy-says-decision`: name the operator's tasks.
 */
export const PRIVATE_SIGNAL_SOURCES: ReadonlySet<string> = new Set([
  'lucy-says',
  'lucy-says-decision',
  'wisdom-digest',
]);

/** True when the signal asks the operator for a decision an agent is waiting on. */
export function isDecisionSignal(signal: Pick<OperatorSignal, 'kind' | 'source'>): boolean {
  return signal.kind === 'alert' && DECISION_SIGNAL_SOURCES.has(signal.source);
}

/** Whether `signal` goes to Telegram at `level`. */
export function sendsToTelegram(
  signal: Pick<OperatorSignal, 'kind' | 'source'>,
  level: TelegramSignalLevel,
): boolean {
  return level === 'all' || isDecisionSignal(signal)
    || (signal.kind === 'info' && TELEGRAM_INFO_SIGNAL_SOURCES.has(signal.source));
}

/** Whether `signal` goes to Discord: every signal but those quoting a private store. */
export function sendsToDiscord(signal: Pick<OperatorSignal, 'source'>): boolean {
  return !PRIVATE_SIGNAL_SOURCES.has(signal.source);
}
