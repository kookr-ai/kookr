import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { startLedgerWatcher, type LedgerWatcherHandle } from './ledger-watcher.js';

/** A stand-in for the `fs.watch` handle: emits 'error' on demand and records close(). */
class FakeWatcher extends EventEmitter {
  close = vi.fn();
}

function harness(options: { failWatchCalls?: number[] } = {}) {
  const watchers: FakeWatcher[] = [];
  const changeCallbacks: Array<() => void> = [];
  let watchCalls = 0;
  const loadFromLedger = vi.fn(async () => {});
  const ossAttemptStore = {
    watchLedger: vi.fn((onChange: () => void) => {
      watchCalls += 1;
      if (options.failWatchCalls?.includes(watchCalls)) throw new Error('ENOSPC: no watchers left');
      const watcher = new FakeWatcher();
      watchers.push(watcher);
      changeCallbacks.push(onChange);
      return watcher as unknown as FSWatcher;
    }),
    loadFromLedger,
  };
  const handle = startLedgerWatcher({
    ossAttemptStore: ossAttemptStore as never,
    ledgerAnalytics: { getTodayBlockedEntries: () => [] } as never,
    projectConfigStore: { loadRateLimits: async () => {} } as never,
    broadcastProjectSummaries: () => {},
    broadcastToAll: () => {},
    debounceMs: 10,
    rearmDelaysMs: [1_000, 4_000],
  });
  return { handle, watchers, changeCallbacks, ossAttemptStore, loadFromLedger };
}

describe('startLedgerWatcher after a watcher error', () => {
  let handle: LedgerWatcherHandle | null = null;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    handle?.close();
    handle = null;
    warn.mockRestore();
    vi.useRealTimers();
  });

  test('closes the dead watcher, watches again, and reloads what was missed', async () => {
    const h = harness();
    handle = h.handle;

    h.watchers[0].emit('error', new Error('EPERM: watch failed'));

    expect(h.watchers[0].close).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ledger watch failed'), 'EPERM: watch failed');
    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(2);
    // One reload after the gap, without waiting for a change event.
    await vi.advanceTimersByTimeAsync(10);
    expect(h.loadFromLedger).toHaveBeenCalledTimes(1);

    // The new watcher delivers change events again.
    h.changeCallbacks[1]();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.loadFromLedger).toHaveBeenCalledTimes(2);
  });

  test('keeps retrying with a longer delay while watching still fails', async () => {
    const h = harness({ failWatchCalls: [2] });
    handle = h.handle;

    h.watchers[0].emit('error', new Error('boom'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(2);
    expect(h.watchers).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_999);
    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(3);
    expect(h.watchers).toHaveLength(2);
  });

  test('close() cancels a pending retry', async () => {
    const h = harness();
    handle = h.handle;

    h.watchers[0].emit('error', new Error('boom'));
    h.handle.close();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(h.ossAttemptStore.watchLedger).toHaveBeenCalledTimes(1);
    expect(h.loadFromLedger).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
