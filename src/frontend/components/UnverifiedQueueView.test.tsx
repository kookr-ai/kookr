// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/protocol.js';
import { useGuardedEventsStore } from '../store/guarded-events-store.js';
import { UnverifiedQueueView } from './UnverifiedQueueView.js';

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    taskName: 'Wave 0 PPO correctness (#1510)',
    cwd: '/repo/tactiswarm-jepa',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    startedAt: '2026-12-30T00:00:00.000Z',
    finishedAt: '2026-12-30T01:00:00.000Z',
    tokenUsage: {
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 11.46,
    },
    completionDigest: {
      bullets: ['Claimed done'],
      filesChanged: ['train_fast.py'],
    },
    ...overrides,
  } as AgentState;
}

describe('UnverifiedQueueView', () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  test('filters out verified receipts by default and supports toggling them into view', () => {
    const agents = [
      makeAgent({ taskId: 't-unverified', taskName: 'Unverified task' }),
      makeAgent({
        taskId: 't-missing',
        taskName: 'Missing digest task',
        completionDigest: undefined,
        tokenUsage: undefined,
      }),
      makeAgent({
        taskId: 't-verified',
        taskName: 'Verified task',
        completionDigest: {
          bullets: [],
          filesChanged: ['a.ts'],
          criteriaVerdict: {
            items: [{ criterion: 'Tests', verdict: 'pass', reason: 'green' }],
            summary: { pass: 1, fail: 0, unknown: 0 },
            source: 'llm',
            evaluatedAt: '2026-12-30T01:00:00.000Z',
          },
        },
      }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(<UnverifiedQueueView agents={agents} />);
    });

    expect(container.querySelector('[data-testid="unverified-queue-heading"]')?.textContent).toBe('UNVERIFIED QUEUE · 2 (1+1+0)');
    expect(container.querySelector('.unverified-queue__rail')?.classList.contains('scroll-pane-shell')).toBe(true);
    expect(container.querySelector('.unverified-queue__list')?.classList.contains('scroll-pane-body')).toBe(true);
    expect(container.querySelector('.unverified-queue__summary-box')?.classList.contains('scroll-pane-foot')).toBe(true);
    expect(container.querySelector('[data-testid="unverified-queue-toggle-verified"]')?.textContent).toBe('Show verified (1)');
    const items = container.querySelectorAll('[data-testid="unverified-queue-item"]');
    expect(items).toHaveLength(2);
    expect(items[1]?.textContent).toContain('missing-digest');
    expect(items[1]?.textContent).toContain('unpriced');

    // Right pane defaults open for the focused task.
    const card = container.querySelector<HTMLDetailsElement>('[data-testid="completion-receipt-card"]')!;
    expect(card.open).toBe(true);
    expect(card.textContent).toContain('Unverified task');

    // Toggle verified rows on.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="unverified-queue-toggle-verified"]')!.click();
    });
    expect(container.querySelectorAll('[data-testid="unverified-queue-item"]')).toHaveLength(3);
  });

  test('keyboard shortcuts navigate (j/k/arrows), trigger v/r/f actions, close on Escape, and respect editable targets', () => {
    const onVerify = vi.fn();
    const onRetry = vi.fn();
    const onFlagHallucination = vi.fn();
    const onClose = vi.fn();
    const agents = [
      makeAgent({ taskId: 't-1', taskName: 'First unverified' }),
      makeAgent({ taskId: 't-2', taskName: 'Second unverified', completionDigest: undefined }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <UnverifiedQueueView
          agents={agents}
          onVerify={onVerify}
          onRetry={onRetry}
          onFlagHallucination={onFlagHallucination}
          onClose={onClose}
        />,
      );
    });

    const view = container.querySelector<HTMLElement>('[data-testid="unverified-queue-view"]')!;
    expect(container.querySelector('[data-testid="completion-receipt-card"]')?.textContent).toContain('First unverified');

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="completion-receipt-card"]')?.textContent).toContain('Second unverified');

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="completion-receipt-card"]')?.textContent).toContain('First unverified');

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }));
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }));
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });

    expect(onVerify).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onFlagHallucination).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useGuardedEventsStore.getState().events).toHaveLength(2);

    // Editable target suppresses shortcuts.
    const input = document.createElement('input');
    view.appendChild(input);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
    });
    expect(onVerify).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onFlagHallucination).toHaveBeenCalledTimes(1);
    input.remove();
  });

  test('renders honest empty state when all tasks are verified', () => {
    const verified = makeAgent({
      taskId: 't-ok',
      taskName: 'All good',
      completionDigest: {
        bullets: [],
        filesChanged: ['ok.ts'],
        criteriaVerdict: {
          items: [{ criterion: 'Tests', verdict: 'pass', reason: 'green' }],
          summary: { pass: 1, fail: 0, unknown: 0 },
          source: 'llm',
          evaluatedAt: '2026-12-30T01:00:00.000Z',
        },
      },
    });

    root = createRoot(container);
    act(() => {
      root!.render(<UnverifiedQueueView agents={[verified]} />);
    });

    expect(container.querySelector('[data-testid="unverified-queue-heading"]')?.textContent).toBe('UNVERIFIED QUEUE · 0');
    expect(container.querySelector('[data-testid="unverified-queue-empty"]')?.textContent).toContain('All recorded receipts verified');
  });

  test('blocks route-local v shortcut on missing-digest rows and excludes waived receipts from verified rate and queue count', () => {
    const onVerify = vi.fn();
    const onWaive = vi.fn();
    const agents = [
      makeAgent({ taskId: 't-missing', taskName: 'Missing artifact', completionDigest: undefined }),
      makeAgent({
        taskId: 't-verified',
        taskName: 'Already verified',
        completionDigest: {
          bullets: [],
          filesChanged: ['ok.ts'],
          criteriaVerdict: {
            items: [{ criterion: 'Tests', verdict: 'pass', reason: 'green' }],
            summary: { pass: 1, fail: 0, unknown: 0 },
            source: 'llm',
            evaluatedAt: '2026-12-30T01:00:00.000Z',
          },
        },
      }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <UnverifiedQueueView
          agents={agents}
          onVerify={onVerify}
          onWaive={onWaive}
        />,
      );
    });

    const view = container.querySelector<HTMLElement>('[data-testid="unverified-queue-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }));
    });
    expect(onVerify).not.toHaveBeenCalled();
    expect(useGuardedEventsStore.getState().events).toHaveLength(0);

    // Waive the missing-digest row with a logged reason -> excluded from verified numerator AND denominator.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-waive"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="receipt-waive-reason-input"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Superseded by newer run');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="receipt-waive-confirm"]')!.click();
    });

    expect(onWaive).toHaveBeenCalledWith('t-missing', expect.any(Object), 'Superseded by newer run');
    expect(container.querySelector('[data-testid="unverified-queue-heading"]')?.textContent).toBe('UNVERIFIED QUEUE · 0');
    expect(container.querySelector('[data-testid="unverified-queue-toggle-verified"]')?.textContent).toBe('Show verified (1)');
    expect(container.querySelector('[data-testid="unverified-queue-summary"]')?.textContent).toContain('100% of 1');
    expect(container.querySelector('[data-testid="unverified-queue-summary"]')?.textContent).toContain('1 waived (excluded from verified rate)');
  });
});
