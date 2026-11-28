// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClaudeAccountTestResponse } from '../../shared/contracts/claude-accounts.js';
import { AccountTestQuota } from './AccountTestQuota.js';

const TESTED_AT = new Date('2026-11-28T12:00:00Z');

const RESULT: ClaudeAccountTestResponse = {
  name: 'pro',
  outcome: 'works',
  message: 'ok',
  testedAt: TESTED_AT.toISOString(),
  quota: { fiveHour: { utilization: 40, resetsAt: '2026-11-28T15:00:00Z' } },
};

describe('AccountTestQuota staleness (issue #4305)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TESTED_AT);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const measured = () => container.querySelector('.claude-account-quota-measured')!.textContent;
  const greyed = () => container.querySelector('.usage-quotas')!.classList.contains('quota-stale');

  test('a fresh reading turns stale on its own while the page stays open', () => {
    act(() => root.render(<AccountTestQuota test={RESULT} />));
    expect(measured()).not.toContain('Test again');
    expect(greyed()).toBe(false);

    act(() => vi.advanceTimersByTime(300_000));
    expect(measured()).not.toContain('Test again');
    expect(greyed()).toBe(false);

    act(() => vi.advanceTimersByTime(1_000));
    expect(measured()).toContain('Test again for current usage.');
    expect(greyed()).toBe(true);
  });

  test('a reading already stale at render needs no timer', () => {
    vi.setSystemTime(TESTED_AT.getTime() + 10 * 60_000);
    act(() => root.render(<AccountTestQuota test={RESULT} />));
    expect(measured()).toContain('Test again for current usage.');
    expect(greyed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('unmounting clears the pending timer', () => {
    act(() => root.render(<AccountTestQuota test={RESULT} />));
    expect(vi.getTimerCount()).toBe(1);
    act(() => root.render(<></>));
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a new test restarts the countdown from its own time', () => {
    act(() => root.render(<AccountTestQuota test={RESULT} />));
    act(() => vi.advanceTimersByTime(200_000));
    const retest = { ...RESULT, testedAt: new Date(Date.now()).toISOString() };
    act(() => root.render(<AccountTestQuota test={retest} />));
    act(() => vi.advanceTimersByTime(200_000));
    expect(greyed()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(101_000));
    expect(greyed()).toBe(true);
  });
});
