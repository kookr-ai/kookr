import type { FSWatcher } from 'node:fs';

import type { OssAttemptStore } from '../core/oss-attempt-store.js';
import type { LedgerAnalytics } from '../core/ledger-analytics.js';
import type { ProjectConfigStore } from '../core/project-config-store.js';
import type { ServerMessage } from '../shared/protocol.js';

interface LedgerWatcherDeps {
  ossAttemptStore: OssAttemptStore;
  ledgerAnalytics: LedgerAnalytics;
  projectConfigStore: ProjectConfigStore;
  broadcastProjectSummaries: () => void;
  broadcastOssAttempts?: () => void;
  broadcastToAll: (msg: ServerMessage) => void;
  debounceMs?: number;
  /** Delays before each new attempt to watch after a watcher error; the last one repeats. */
  rearmDelaysMs?: readonly number[];
}

export interface LedgerWatcherHandle {
  close(): void;
}

export function startLedgerWatcher({
  ossAttemptStore,
  ledgerAnalytics,
  projectConfigStore,
  broadcastProjectSummaries,
  broadcastOssAttempts,
  broadcastToAll,
  debounceMs = 300,
  rearmDelaysMs = [5_000, 30_000, 60_000],
}: LedgerWatcherDeps): LedgerWatcherHandle {
  let ledgerWatcher: FSWatcher | null = null;
  let ledgerReloadTimer: ReturnType<typeof setTimeout> | null = null;
  let rearmTimer: ReturnType<typeof setTimeout> | null = null;
  let healthTimer: ReturnType<typeof setTimeout> | null = null;
  let rearmAttempt = 0;
  let closed = false;
  // Reset backoff only after a re-armed watcher stays error-free for the
  // longest retry delay; otherwise a watcher that opens cleanly and fails
  // soon after would loop at the shortest delay forever.
  const rearmResetMs = rearmDelaysMs[rearmDelaysMs.length - 1];

  const clearHealthTimer = (): void => {
    if (healthTimer) {
      clearTimeout(healthTimer);
      healthTimer = null;
    }
  };

  const scheduleReload = (): void => {
    if (closed) return;
    if (ledgerReloadTimer) clearTimeout(ledgerReloadTimer);
    ledgerReloadTimer = setTimeout(async () => {
      try {
        const prevBlocked = ledgerAnalytics.getTodayBlockedEntries().length;
        await ossAttemptStore.loadFromLedger();
        await projectConfigStore.loadRateLimits();
        broadcastProjectSummaries();
        // Ledger ingestion can upsert new PR-keyed attempts; re-broadcast
        // the OSS snapshot so the productivity dashboard reflects them
        // without waiting for the next refresh run.
        broadcastOssAttempts?.();

        const blockedEntries = ledgerAnalytics.getTodayBlockedEntries();
        if (blockedEntries.length > prevBlocked) {
          const latest = blockedEntries[blockedEntries.length - 1];
          const project = `github.com/${latest.repo.toLowerCase()}`;
          const reason = latest.blockReason ?? `PR blocked: ${latest.action}`;
          broadcastToAll({
            type: 'contributionWarning',
            project,
            message: reason,
            severity: 'exceeded',
          });
        }
      } catch (err) {
        console.warn('[ledger-watcher] Failed to reload ledger:', err instanceof Error ? err.message : err);
      }
    }, debounceMs);
  };

  // A watcher that reports an error delivers no further change events. Without
  // a new watcher the ledger would not be read again until the server restarts,
  // so close the dead one and try again after a growing delay.
  const scheduleRearm = (): void => {
    if (closed || rearmTimer) return;
    const delay = rearmDelaysMs[Math.min(rearmAttempt, rearmDelaysMs.length - 1)];
    rearmAttempt += 1;
    rearmTimer = setTimeout(() => {
      rearmTimer = null;
      if (closed) return;
      try {
        arm();
      } catch (err) {
        console.warn('[ledger-watcher] Could not watch the contribution ledger again:', err instanceof Error ? err.message : err);
        scheduleRearm();
        return;
      }
      clearHealthTimer();
      healthTimer = setTimeout(() => {
        healthTimer = null;
        if (closed) return;
        rearmAttempt = 0;
      }, rearmResetMs);
      healthTimer.unref?.();
      // Pick up whatever was appended while nothing was watching.
      scheduleReload();
    }, delay);
    rearmTimer.unref?.();
  };

  const arm = (): void => {
    const watcher = ossAttemptStore.watchLedger(scheduleReload);
    ledgerWatcher = watcher;
    watcher.on('error', (err: unknown) => {
      if (ledgerWatcher !== watcher) return;
      ledgerWatcher = null;
      clearHealthTimer();
      console.warn('[ledger-watcher] Ledger watch failed; retrying:', err instanceof Error ? err.message : err);
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
      scheduleRearm();
    });
  };

  try {
    arm();
  } catch {
    console.log('[ledger-watcher] No contribution ledger found, skipping watch');
  }

  return {
    close(): void {
      closed = true;
      if (ledgerWatcher) ledgerWatcher.close();
      ledgerWatcher = null;
      if (ledgerReloadTimer) clearTimeout(ledgerReloadTimer);
      if (rearmTimer) clearTimeout(rearmTimer);
      rearmTimer = null;
      clearHealthTimer();
    },
  };
}
