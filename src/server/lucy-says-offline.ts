/**
 * Lucy's lines for an operator who has no dashboard open (issue #4393).
 *
 * `LucySaysNotifier` writes a line to the open dashboards and drops it when there are none. This is
 * its hand-off for that case: the line goes to the operator's phone through the same operator-signal
 * outbox as the other alerts, so Telegram's alert policy applies as it does for them (by default only
 * the lines that need the operator; `KOOKR_SIGNAL_TELEGRAM_LEVEL=all` sends every line), the delivery
 * service batches and backs off, and no alert chat configured means nothing is sent. The lines go to
 * Telegram only, never Discord (they name tasks). The per-kind mutes were already applied by the
 * notifier. On top of its two-minute grouping window, at most {@link LUCY_SAYS_OFFLINE_MAX_PER_HOUR}
 * lines an hour are taken.
 */
import { sendsToTelegram } from '../observability/signal-delivery/decision-signals.js';
import { writeOperatorSignal } from '../observability/signal-delivery/operator-signal.js';
import type { SignalDeliveryConfig } from '../observability/signal-delivery/config.js';

export const LUCY_SAYS_OFFLINE_MAX_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;

export interface LucySaysOfflineDeps {
  /** The resolved alert delivery config; null when no alert channel is configured. */
  config: SignalDeliveryConfig | null;
  /** The operator-signal outbox directory. */
  dir: string;
  now?: () => number;
  /** Test seam; defaults to {@link writeOperatorSignal}. */
  write?: typeof writeOperatorSignal;
  warn?: (message: string, err?: unknown) => void;
}

export function createLucySaysOffline(deps: LucySaysOfflineDeps): (line: { id: string; text: string; needsOperator: boolean }) => boolean {
  const taken: number[] = [];
  const write = deps.write ?? writeOperatorSignal;
  const warn = deps.warn ?? ((message: string, err?: unknown) => console.warn(message, err));
  return (line) => {
    const { config } = deps;
    if (!config?.telegram) return false;
    const source = line.needsOperator ? 'lucy-says-decision' : 'lucy-says';
    if (!sendsToTelegram({ kind: 'alert', source }, config.telegramSignals)) return false;
    const nowMs = (deps.now ?? Date.now)();
    while (taken.length > 0 && nowMs - taken[0]! >= HOUR_MS) taken.shift();
    if (taken.length >= LUCY_SAYS_OFFLINE_MAX_PER_HOUR) return false;
    taken.push(nowMs);
    void write(deps.dir, { key: `lucy-says:${line.id}`, kind: 'alert', source, title: `Lucy: ${line.text}` }).catch((err: unknown) => {
      warn('[lucy-says] could not spool a line for Telegram:', err);
    });
    return true;
  };
}
