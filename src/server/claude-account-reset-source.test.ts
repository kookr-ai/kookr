import { describe, expect, test } from 'vitest';
import { classifyProviderResetState, type ProviderResetSource } from './provider-paused-ttl-sweep.js';
import { resolveProviderResetMs } from './provider-reset-scheduler.js';
import { resetSourceForTask } from './claude-account-reset-source.js';

const NOW = Date.parse('2026-08-04T10:00:00.000Z');
const HOUR = 3_600_000;
const host: ProviderResetSource = {
  quota: {
    fiveHour: { utilization: 100, resetsAt: new Date(NOW + HOUR).toISOString() },
    sevenDay: null,
    updatedAt: NOW,
  },
  pollerState: 'healthy',
};
const store = (until?: number) => ({
  snapshot: () => ({
    version: 1 as const,
    accounts: until === undefined ? {} : { work: { since: new Date(NOW).toISOString(), until: new Date(until).toISOString() } },
  }),
});

describe('resetSourceForTask', () => {
  test('a host or unpinned task reads the host poller', () => {
    expect(resetSourceForTask({}, host, store(NOW + 4 * HOUR), NOW)).toBe(host);
    expect(resetSourceForTask({ metadata: { claudeAccount: 'host' } }, host, store(), NOW)).toBe(host);
  });

  test('a task on another account waits on that account reset, not the host one', () => {
    const task = { metadata: { claudeAccount: 'work' } };
    const source = resetSourceForTask(task, host, store(NOW + 4 * HOUR), NOW);
    expect(classifyProviderResetState({ source, nowMs: NOW, pauseStartedAtMs: NOW })).toEqual({
      kind: 'known',
      resetsAtMs: NOW + 4 * HOUR,
    });
    expect(resolveProviderResetMs(source.quota, NOW)).toBe(NOW + 4 * HOUR);
  });

  test('an unmarked account has no known reset, so the host reset is not borrowed', () => {
    const source = resetSourceForTask({ metadata: { claudeAccount: 'work' } }, host, store(), NOW);
    expect(classifyProviderResetState({ source, nowMs: NOW, pauseStartedAtMs: NOW })).toEqual({ kind: 'none' });
    expect(resolveProviderResetMs(source.quota, NOW)).toBe(NOW + 60 * 60_000);
  });

  test('an expired mark counts as unmarked', () => {
    const source = resetSourceForTask({ metadata: { claudeAccount: 'work' } }, host, store(NOW - 1), NOW);
    expect(source.quota).toBeNull();
  });
});
