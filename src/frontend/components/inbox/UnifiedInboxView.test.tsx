// @vitest-environment happy-dom

import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OperatorAskView } from '../../../shared/contracts/asks.js';
import type { AgentState, CircuitBreakerSnapshot } from '../../../shared/protocol.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { UnifiedInboxView, type UnifiedInboxHandle } from './UnifiedInboxView.js';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeAsk(overrides: Partial<OperatorAskView> = {}): OperatorAskView {
  return {
    id: 'ask-op-1',
    taskId: 'task-ended-1',
    taskName: 'tactiswarm-jepa',
    question: 'Promote Wave 0 default lr_mult?',
    options: ['A', 'B'],
    allowText: true,
    state: 'pending',
    taskEnded: true,
    createdAt: NOW - 60_000,
    expiresAt: NOW + 10 * 60 * 60_000,
    ...overrides,
  };
}

function makeBreaker(): CircuitBreakerSnapshot {
  return {
    name: 'spend-cap',
    state: 'open',
    failureCount: 3,
    successCount: 0,
    rejectedCalls: 5,
    tripCount: 1,
    lastFailureTime: NOW - 60_000,
    lastStateChange: NOW - 120_000,
    resetTimeoutMs: 60_000,
  };
}

describe('UnifiedInboxView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    useGuardedEventsStore.getState().clearEvents();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    useGuardedEventsStore.getState().clearEvents();
    document.body.innerHTML = '';
  });

  test('renders reconciled opinion counts, text-only Lucy Policy link, and never renders red for opinions', () => {
    const onOpenLucyPolicy = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[
            makeAsk({ id: 'op-1' }),
            makeAsk({ id: 'op-2', taskName: 'second-task', expiresAt: NOW + 4 * 60 * 60_000 }),
          ]}
          nowMs={NOW}
          onOpenLucyPolicy={onOpenLucyPolicy}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-total-count"]')?.textContent).toBe('(2)');
    expect(container.querySelector('[data-testid="inbox-reconciliation"]')?.textContent).toContain(
      '0 blocking + 2 opinions wanted',
    );

    const cards = container.querySelectorAll('[data-testid="inbox-card"]');
    expect(cards).toHaveLength(2);
    expect(cards[0].getAttribute('data-severity')).toBe('warning');
    expect(cards[0].querySelector('[data-badge-tone="critical"]')).toBeNull();

    const policyBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-lucy-policy-link"]');
    expect(policyBtn?.textContent).toContain('Lucy Policy');
    act(() => {
      policyBtn?.click();
    });
    expect(onOpenLucyPolicy).toHaveBeenCalledTimes(1);
  });

  test('keyboard navigation supports j/k, x, Shift+J/Shift+K selection, and Escape clears selection first', () => {
    const agents: AgentState[] = [
      {
        agentId: 'a1',
        taskId: 't1',
        taskName: 'First task',
        events: [],
        anomaly: {
          agentId: 'a1',
          type: 'api_error',
          severity: 'warning',
          explanation: 'Rate limit hit',
          detectedAt: new Date(NOW - 30_000),
        },
      },
      {
        agentId: 'a2',
        taskId: 't2',
        taskName: 'Second task',
        events: [],
        anomaly: {
          agentId: 'a2',
          type: 'stale_agent',
          severity: 'warning',
          explanation: 'No output for 20m',
          detectedAt: new Date(NOW - 20_000),
        },
      },
      {
        agentId: 'a3',
        taskId: 't3',
        taskName: 'Third task',
        events: [],
        anomaly: {
          agentId: 'a3',
          type: 'stale_agent',
          severity: 'info',
          explanation: 'Check-in ready',
          detectedAt: new Date(NOW - 10_000),
        },
      },
    ];

    act(() => {
      root.render(<UnifiedInboxView agents={agents} onSnoozeItems={vi.fn()} nowMs={NOW} />);
    });

    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    const dispatch = (key: string, shiftKey = false) => {
      act(() => {
        view.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
      });
    };

    // Toggle first item with `x`
    dispatch('x');
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(1);

    // Shift+X must NOT toggle selection (banned kill chord safety invariant)
    dispatch('X', true);
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(1);

    // Extend selection down with `Shift+J`
    dispatch('J', true);
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="inbox-snooze-batch-btn"]')?.textContent).toContain('(2)');

    // Move down with `j`, then extend up with `Shift+K`
    dispatch('j');
    dispatch('K', true);
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(3);

    // Escape clears selection first
    dispatch('Escape');
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="inbox-snooze-batch-btn"]')).toBeNull();

    // [role="combobox"] suppresses j/k/x single-key shortcuts
    const combo = document.createElement('div');
    combo.setAttribute('role', 'combobox');
    view.appendChild(combo);
    act(() => {
      combo.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      combo.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(0);
    combo.remove();
  });

  test('ignores Ctrl+Enter instead of opening focused item', () => {
    const onOpenItem = vi.fn();
    const agents: AgentState[] = [
      {
        agentId: 'a1',
        taskId: 't1',
        taskName: 'First task',
        events: [],
        anomaly: {
          agentId: 'a1',
          type: 'stale_agent',
          severity: 'warning',
          explanation: 'Waiting',
          detectedAt: new Date(NOW - 10_000),
        },
      },
    ];
    act(() => {
      root.render(<UnifiedInboxView agents={agents} onOpenItem={onOpenItem} nowMs={NOW} />);
    });
    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(onOpenItem).not.toHaveBeenCalled();
  });

  test('WCAG 2.2.1 10s Undo bar pauses on hover and focus, resumes on leave/blur, and supports Cmd+Z', () => {
    const onApproveSafe = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[
            { id: 'n1', summary: 'Read-only status summary A', riskLevel: 'low' },
            { id: 'n2', summary: 'Read-only status summary B', riskLevel: 'low' },
          ]}
          nowMs={NOW}
          onApproveSafe={onApproveSafe}
          undoDurationMs={10_000}
        />,
      );
    });

    const approveBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-btn"]')!;
    expect(approveBtn.textContent).toBe('Approve safe (2)');

    // Clicking Approve safe opens an inline confirmation step before starting the Undo bar.
    act(() => {
      approveBtn.click();
    });
    expect(container.querySelector('[data-testid="inbox-approve-safe-confirm"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-undo-bar"]')).toBeNull();
    expect(onApproveSafe).not.toHaveBeenCalled();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-confirm-btn"]')!.click();
    });

    const undoBar = container.querySelector<HTMLElement>('[data-testid="inbox-undo-bar"]')!;
    expect(undoBar).not.toBeNull();

    // Advance 4s -> 6s remaining
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(onApproveSafe).not.toHaveBeenCalled();

    // Hover pauses timer
    act(() => {
      undoBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(undoBar.getAttribute('data-paused')).toBe('true');
    expect(container.querySelector('[data-testid="inbox-undo-timer"]')?.textContent).toContain('Paused');

    // Waiting 20s while hovered must NOT commit!
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onApproveSafe).not.toHaveBeenCalled();

    // Focus inside undo bar keeps it paused even after mouse leaves
    const undoBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-undo-btn"]')!;
    act(() => {
      undoBtn.focus();
      undoBar.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(undoBar.getAttribute('data-paused')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(onApproveSafe).not.toHaveBeenCalled();

    // Blurring outside resumes remaining ~6s
    act(() => {
      undoBtn.blur();
    });
    expect(undoBar.getAttribute('data-paused')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(5_500);
    });
    expect(onApproveSafe).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(onApproveSafe).toHaveBeenCalledTimes(1);
    expect(onApproveSafe.mock.calls[0][0]).toHaveLength(2);

    // Re-trigger via Snooze and cancel with Cmd+Z
    const onSnoozeItems = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[{ id: 'n3', summary: 'Read-only status summary C', riskLevel: 'low' }]}
          nowMs={NOW}
          onSnoozeItems={onSnoozeItems}
          undoDurationMs={10_000}
        />,
      );
    });

    const secondaryBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-secondary-btn"]');
    expect(secondaryBtn).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-checkbox"]')!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-snooze-batch-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-undo-bar"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="inbox-undo-bar"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(onSnoozeItems).not.toHaveBeenCalled();
  });

  test('5s guarded action records held GuardedEvent, supports Cancel abort, commits on expiry, and refuses to fake success without onCommit', async () => {
    const ref = createRef<UnifiedInboxHandle>();
    const onCommit = vi.fn();

    act(() => {
      root.render(<UnifiedInboxView ref={ref} agents={[]} nowMs={NOW} />);
    });

    // Case 1: Cancelled before 5s
    act(() => {
      ref.current!.enqueueGuardedAction({
        idempotencyKey: 'idem-cancel-1',
        source: 'pr',
        summary: 'PR #1510 merge queued',
        onCommit,
      });
    });

    let stored = useGuardedEventsStore.getState().queryEvents({ source: 'pr' });
    expect(stored).toHaveLength(1);
    expect(stored[0].state).toBe('held');
    expect(stored[0].commitAt).toBeTruthy();
    expect(stored[0].reversibleUntil).toBeTruthy();
    expect(container.querySelector('[data-testid="inbox-guarded-cancel-btn"]')?.textContent).toContain('Cancel (5s)');

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-guarded-cancel-btn"]')!.click();
    });
    stored = useGuardedEventsStore.getState().queryEvents({ source: 'pr' });
    expect(stored[0].state).toBe('cancelled');

    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(onCommit).not.toHaveBeenCalled();

    // Case 2: Commits with idempotencyKey after 5s
    act(() => {
      ref.current!.enqueueGuardedAction({
        idempotencyKey: 'idem-commit-2',
        source: 'pr',
        summary: 'PR #1512 merge queued',
        onCommit,
      });
      // Duplicate key does not schedule a second action.
      ref.current!.enqueueGuardedAction({
        idempotencyKey: 'idem-commit-2',
        source: 'pr',
        summary: 'PR #1512 duplicate ignored',
        onCommit,
      });
    });

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('idem-commit-2');
    const committed = useGuardedEventsStore.getState().events.find((e) => e.idempotencyKey === 'idem-commit-2');
    expect(committed?.state).toBe('committed');

    // Case 3: Missing onCommit honestly blocks instead of faking success
    act(() => {
      ref.current!.enqueueGuardedAction({
        idempotencyKey: 'idem-nocallback-3',
        source: 'pr',
        summary: 'PR #1515 close queued',
      });
    });
    expect(container.querySelector('[data-testid="inbox-guarded-no-callback"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });

    const failed = useGuardedEventsStore.getState().events.find((e) => e.idempotencyKey === 'idem-nocallback-3');
    expect(failed?.state).toBe('failed');
    expect(container.querySelector('[data-testid="inbox-guarded-error"]')?.textContent).toContain('onCommit');
  });

  test('empty state never claims All clear when disconnected, Relay errors, CPU >= 90%, or breakers are open', () => {
    // Disconnected and CPU >= 90% keep the list empty and surface honest degraded/critical empty states.
    const emptyCases: Array<{ name: string; props: Partial<React.ComponentProps<typeof UnifiedInboxView>>; expected: string }> = [
      { name: 'disconnected', props: { connected: false }, expected: 'Disconnected' },
      { name: 'cpu >= 90%', props: { connected: true, cpuPercent: 95 }, expected: 'CPU 95%' },
      { name: 'watchdog pressure', props: { connected: true, watchdogPressure: true }, expected: 'Watchdog pressure' },
    ];

    for (const testCase of emptyCases) {
      act(() => {
        root.render(<UnifiedInboxView agents={[]} nowMs={NOW} {...testCase.props} />);
      });
      const empty = container.querySelector('[data-testid="inbox-empty-state"]')!;
      expect(empty.textContent, testCase.name).not.toContain('All clear');
      expect(empty.textContent, testCase.name).toContain(testCase.expected);
    }

    // Relay errors and open breakers populate the inbox queue itself and never show "All clear".
    const activeFaultCases: Array<{ name: string; props: Partial<React.ComponentProps<typeof UnifiedInboxView>>; expected: string }> = [
      { name: 'relay error', props: { connected: true, relayStatus: 'error' }, expected: 'Relay' },
      { name: 'open breaker', props: { connected: true, circuitBreakers: [makeBreaker()] }, expected: 'spend-cap breaker is open' },
    ];

    for (const testCase of activeFaultCases) {
      act(() => {
        root.render(<UnifiedInboxView agents={[]} nowMs={NOW} {...testCase.props} />);
      });
      expect(container.querySelector('[data-testid="inbox-empty-state"]'), testCase.name).toBeNull();
      expect(container.textContent, testCase.name).not.toContain('All clear');
      expect(container.textContent, testCase.name).toContain(testCase.expected);
    }

    // Honest All clear only when healthy.
    act(() => {
      root.render(<UnifiedInboxView agents={[]} connected cpuPercent={20} relayStatus="ok" nowMs={NOW} />);
    });
    expect(container.querySelector('[data-testid="inbox-empty-state"]')?.textContent).toContain('All clear');
  });

  test('hides fake-commit Close PR, Snooze, and Approve safe actions when callbacks are unwired', () => {
    const agent: AgentState = {
      agentId: 'a-pr',
      taskId: 't-pr',
      taskName: 'PR review task',
      events: [],
      anomaly: {
        type: 'needs_input',
        severity: 'info',
        explanation: 'Review ready',
        detectedAt: new Date(NOW - 5_000),
      },
    };
    const githubState = {
      't-pr': {
        prs: [
          {
            ref: { owner: 'kookr-ai', repo: 'kookr', number: 99, url: 'https://github.com/kookr-ai/kookr/pull/99' },
            status: 'open' as const,
            title: 'Test PR',
            mergeable: 'CONFLICTING' as const,
            checks: [],
            reviewDecision: null,
            unresolvedThreads: [],
          },
        ],
        issues: [],
      },
    };

    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[agent]}
          githubState={githubState as never}
          onCommitGuardedAction={vi.fn()}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-card-guarded-close-btn"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-btn"]')!.disabled).toBe(true);
    const secondaryButtons = Array.from(container.querySelectorAll('[data-testid="inbox-card-secondary-btn"]'));
    expect(secondaryButtons.some((btn) => btn.textContent?.includes('Snooze'))).toBe(false);
  });

  test('Enter opens the focused inbox item and ignores editable targets and native controls', () => {
    const onOpenItem = vi.fn();
    const agents: AgentState[] = [
      {
        agentId: 'a1',
        taskId: 't1',
        taskName: 'First task',
        events: [],
        anomaly: {
          agentId: 'a1',
          type: 'api_error',
          severity: 'warning',
          explanation: 'Rate limit hit',
          detectedAt: new Date(NOW - 30_000),
        },
      },
      {
        agentId: 'a2',
        taskId: 't2',
        taskName: 'Second task',
        events: [],
        anomaly: {
          agentId: 'a2',
          type: 'stale_agent',
          severity: 'warning',
          explanation: 'Idle',
          detectedAt: new Date(NOW - 20_000),
        },
      },
    ];

    act(() => {
      root.render(<UnifiedInboxView agents={agents} onOpenItem={onOpenItem} nowMs={NOW} />);
    });

    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    expect(onOpenItem.mock.calls[0][0].title).toBe('Second task');

    // Editable target must never open item.
    const input = document.createElement('input');
    view.appendChild(input);
    onOpenItem.mockClear();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onOpenItem).not.toHaveBeenCalled();

    // Native button inside list keeps its own Enter behavior.
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-checkbox"]')!;
    act(() => {
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onOpenItem).not.toHaveBeenCalled();
  });

  test('single-item Skip uses 10s hover-paused Undo toast and clears timer cleanly on unmount', () => {
    const onDismissItems = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[{ id: 'n-skip', summary: 'Check summary', riskLevel: 'low' }]}
          onDismissItems={onDismissItems}
          nowMs={NOW}
        />,
      );
    });

    const skipBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]')!;
    act(() => {
      skipBtn.click();
    });
    const undoBar = container.querySelector<HTMLElement>('[data-testid="inbox-undo-bar"]')!;
    expect(undoBar).not.toBeNull();
    expect(undoBar.textContent).toContain('Skipped "Check summary"');

    // Hover pauses the 10s timer.
    act(() => {
      undoBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(15_000);
    });
    expect(onDismissItems).not.toHaveBeenCalled();

    // Unmount cleans up pending undo timer cleanly.
    act(() => {
      root.unmount();
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onDismissItems).not.toHaveBeenCalled();
    // Re-create root so afterEach unmount stays clean.
    root = createRoot(container);
  });

  test('batch Approve safe confirmation can be cancelled with Cancel button or Escape', () => {
    const onApproveSafe = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[{ id: 'n1', summary: 'Safe note', riskLevel: 'low' }]}
          onApproveSafe={onApproveSafe}
          nowMs={NOW}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-approve-safe-confirm"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-cancel-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-approve-safe-confirm"]')).toBeNull();
    expect(onApproveSafe).not.toHaveBeenCalled();

    // Re-open and cancel via Escape.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-approve-safe-btn"]')!.click();
    });
    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="inbox-approve-safe-confirm"]')).toBeNull();
    expect(onApproveSafe).not.toHaveBeenCalled();
  });

  test('omits redundant Untitled task project badge on ended-task opinion cards', () => {
    const rawUuid = '550e8400-e29b-41d4-a716-446655440099';
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[makeAsk({ id: 'op-untitled', taskId: rawUuid, taskName: undefined })]}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('.inbox-card__project')).toBeNull();
    expect(container.querySelector('.inbox-card__summary')?.textContent).toContain('Untitled task');
  });

  test('non-system asks and opinions offer Dismiss with undo while system asks omit it', () => {
    const onDismissItems = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[
            makeAsk({ id: 'op-dismiss', taskId: 't-1', taskEnded: true }),
            makeAsk({ id: 'sys-no-dismiss', taskId: 'system:interrupted-tasks', system: 'interrupted-tasks', taskEnded: true }),
          ]}
          onDismissItems={onDismissItems}
          nowMs={NOW}
        />,
      );
    });

    const cards = Array.from(container.querySelectorAll<HTMLLIElement>('[data-testid="inbox-card"]'));
    const taskCard = cards.find((c) => c.textContent?.includes('Promote Wave 0'));
    const allSkipBtns = container.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]');
    expect(allSkipBtns).toHaveLength(1);
    expect(taskCard?.querySelector('[data-testid="inbox-card-skip-btn"]')?.textContent).toBe('Dismiss');

    act(() => {
      allSkipBtns[0].click();
    });
    expect(container.querySelector('[data-testid="inbox-undo-bar"]')?.textContent).toContain("won't answer");
    act(() => {
      vi.advanceTimersByTime(10_500);
    });
    expect(onDismissItems).toHaveBeenCalledTimes(1);
    expect(onDismissItems.mock.calls[0]?.[0]?.[0]?.askId).toBe('op-dismiss');
  });

  test('clicking Review expands inline AskCard with all options, free-text reply, and Don\'t answer', () => {
    const onAnswerAsk = vi.fn(() => true);
    const onOpenAskTask = vi.fn(() => true);
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[
            makeAsk({
              id: 'ask-inline',
              options: ['Option One', 'Option Two'],
              allowText: true,
              context: 'Extra context line',
            }),
          ]}
          onAnswerAsk={onAnswerAsk}
          onOpenAskTask={onOpenAskTask}
          nowMs={NOW}
        />,
      );
    });

    const primaryBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-primary-btn"]')!;
    expect(primaryBtn.textContent).toBe('Review');
    act(() => {
      primaryBtn.click();
    });
    expect(primaryBtn.textContent).toBe('Hide');

    const panel = container.querySelector<HTMLElement>('[data-testid="inbox-card-ask-panel"]');
    expect(panel).not.toBeNull();
    const options = Array.from(panel!.querySelectorAll<HTMLButtonElement>('[data-testid="avatar-ask-option"]'));
    expect(options.map((b) => b.textContent)).toEqual(['Option One', 'Option Two']);

    act(() => {
      options[1].click();
    });
    expect(onAnswerAsk).toHaveBeenCalledWith('ask-inline', { optionIndex: 1 });

    // Custom free-text reply when preset options do not fit.
    const input = panel!.querySelector<HTMLInputElement>('[data-testid="avatar-ask-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'None of these — wait for Wave 2');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      panel!.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onAnswerAsk).toHaveBeenCalledWith('ask-inline', { text: 'None of these — wait for Wave 2' });

    // Inline Don't answer button declines the question server-side.
    act(() => {
      panel!.querySelector<HTMLButtonElement>('[data-testid="avatar-ask-decline"]')!.click();
    });
    expect(onAnswerAsk).toHaveBeenCalledWith('ask-inline', { decline: true });
  });

  test('hides locally ignored non-ask items and offers Restore ignored', () => {
    const onRestoreIgnored = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[
            { id: 'n-keep', summary: 'Keep notice', riskLevel: 'low' },
            { id: 'n-hide', summary: 'Hidden notice', riskLevel: 'low' },
          ]}
          ignoredIds={new Set(['lucy:n-hide'])}
          onRestoreIgnored={onRestoreIgnored}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-total-count"]')?.textContent).toBe('(1)');
    expect(container.querySelectorAll('[data-testid="inbox-card"]')).toHaveLength(1);
    const restoreBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-restore-ignored-btn"]')!;
    expect(restoreBtn.textContent).toContain('Restore ignored (1)');
    act(() => {
      restoreBtn.click();
    });
    expect(onRestoreIgnored).toHaveBeenCalledTimes(1);
  });

  test('sequential Skip invokes latest onDismissItems callback via ref and Enter expands asks', () => {
    const firstDismiss = vi.fn();
    const secondDismiss = vi.fn();
    const onAnswerAsk = vi.fn(() => true);
    const onOpenAskTask = vi.fn(() => true);

    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[
            { id: 'n-1', summary: 'First notice', riskLevel: 'low' },
            { id: 'n-2', summary: 'Second notice', riskLevel: 'low' },
          ]}
          asks={[makeAsk({ id: 'ask-enter', taskEnded: true })]}
          onDismissItems={firstDismiss}
          onAnswerAsk={onAnswerAsk}
          onOpenAskTask={onOpenAskTask}
          nowMs={NOW}
        />,
      );
    });

    const skipBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]'));
    act(() => {
      skipBtns[1].click(); // Skip first notice
    });

    // Parent updates onDismissItems while the 10s undo window is open.
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[
            { id: 'n-1', summary: 'First notice', riskLevel: 'low' },
            { id: 'n-2', summary: 'Second notice', riskLevel: 'low' },
          ]}
          asks={[makeAsk({ id: 'ask-enter', taskEnded: true })]}
          onDismissItems={secondDismiss}
          onAnswerAsk={onAnswerAsk}
          onOpenAskTask={onOpenAskTask}
          nowMs={NOW}
        />,
      );
    });

    act(() => {
      vi.advanceTimersByTime(10_500);
    });
    expect(firstDismiss).not.toHaveBeenCalled();
    expect(secondDismiss).toHaveBeenCalledTimes(1);

    // Clicking Skip on a second item within an active undo window flushes the first immediately.
    const nextSkipBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]'));
    act(() => {
      nextSkipBtns[1].click();
    });
    act(() => {
      const remainingBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]'));
      remainingBtns[1].click();
    });
    expect(secondDismiss).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(10_500);
    });
    expect(secondDismiss).toHaveBeenCalledTimes(3);

    // Pressing Enter on the focused opinion row expands the inline AskCard and Open task works.
    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    const panel = container.querySelector<HTMLElement>('[data-testid="inbox-card-ask-panel"][data-ask-id="ask-enter"]');
    expect(panel).not.toBeNull();
    act(() => {
      panel!.querySelector<HTMLButtonElement>('[data-testid="avatar-ask-open-task"]')!.click();
    });
    expect(onOpenAskTask).toHaveBeenCalledWith('task-ended-1');
  });

  test('shows Global badge on fleet-wide items when scoped and requires confirmation before Close PR hold', () => {
    const onClearProjectScope = vi.fn();
    const onCommitClosePr = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[
            {
              agentId: 'a-kookr',
              taskId: 't-kookr',
              projectId: 'github.com/kookr-ai/kookr',
              events: [],
              anomaly: null,
              taskStatus: 'inProgress',
            } as AgentState,
            {
              agentId: 'a-other',
              taskId: 't-other',
              projectId: 'github.com/jeanibarz/tactiswarm-jepa',
              events: [],
              anomaly: null,
              taskStatus: 'inProgress',
            } as AgentState,
          ]}
          pausedSchedules={{
            schedulesPausedByFailure: [{ id: 's-1', name: 'Nightly', consecutiveFailures: 3 }],
          } as never}
          githubState={{
            't-kookr': {
              taskId: 't-kookr',
              issues: [],
              prs: [{
                ref: { owner: 'kookr-ai', repo: 'kookr', number: 42, url: 'https://github.com/kookr-ai/kookr/pull/42', taskId: 't-kookr' },
                title: 'Scoped PR',
                status: 'open',
                mergeable: 'MERGEABLE',
                reviewDecision: null,
                unresolvedThreads: [],
                totalComments: 0,
                checks: [{ name: 'vitest', status: 'completed', conclusion: 'failure' }],
                lastFetchedAt: new Date(NOW - 5_000),
              }],
            },
            't-other': {
              taskId: 't-other',
              issues: [],
              prs: [{
                ref: { owner: 'jeanibarz', repo: 'tactiswarm-jepa', number: 1552, url: 'https://github.com/jeanibarz/tactiswarm-jepa/pull/1552', taskId: 't-other' },
                title: 'Foreign PR',
                status: 'open',
                mergeable: 'MERGEABLE',
                reviewDecision: null,
                unresolvedThreads: [],
                totalComments: 0,
                checks: [{ name: 'vitest', status: 'completed', conclusion: 'failure' }],
                lastFetchedAt: new Date(NOW - 5_000),
              }],
            },
          }}
          selectedProject="github.com/kookr-ai/kookr"
          selectedProjectLabel="kookr-ai/kookr"
          onClearProjectScope={onClearProjectScope}
          onCommitClosePr={onCommitClosePr}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-scope-chip"]')?.textContent).toContain('Scoped to kookr-ai/kookr');
    expect(container.textContent).not.toContain('tactiswarm-jepa #1552');
    expect(container.querySelectorAll('[data-testid="inbox-card-global-badge"]')).toHaveLength(1);

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-guarded-close-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-close-pr-confirm"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-guarded-bar"]')).toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-close-pr-confirm-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-close-pr-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-guarded-bar"]')).not.toBeNull();
    expect(onCommitClosePr).not.toHaveBeenCalled();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-scope-clear-btn"]')!.click();
    });
    expect(onClearProjectScope).toHaveBeenCalledTimes(1);
  });

  test('clears pendingClosePrItem confirm bar when project scope changes', () => {
    const githubState = {
      't-kookr': {
        taskId: 't-kookr',
        issues: [],
        prs: [{
          ref: { owner: 'kookr-ai', repo: 'kookr', number: 42, url: 'https://github.com/kookr-ai/kookr/pull/42', taskId: 't-kookr' },
          title: 'Fix confirm bar',
          status: 'open' as const,
          mergeable: 'MERGEABLE' as const,
          reviewDecision: null,
          unresolvedThreads: [],
          totalComments: 0,
          checks: [{ name: 'vitest', status: 'completed' as const, conclusion: 'failure' as const }],
          lastFetchedAt: new Date(NOW - 5_000),
        }],
      },
    };
    act(() => {
      root.render(
        <UnifiedInboxView
          findings={[]}
          agents={[]}
          githubState={githubState}
          selectedProject="github.com/kookr-ai/kookr"
          selectedProjectLabel="kookr-ai/kookr"
          onCommitClosePr={vi.fn()}
          nowMs={NOW}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-guarded-close-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-close-pr-confirm"]')).not.toBeNull();

    act(() => {
      root.render(
        <UnifiedInboxView
          findings={[]}
          agents={[]}
          githubState={githubState}
          selectedProject="github.com/other/repo"
          selectedProjectLabel="other/repo"
          onCommitClosePr={vi.fn()}
          nowMs={NOW}
        />,
      );
    });
    expect(container.querySelector('[data-testid="inbox-close-pr-confirm"]')).toBeNull();
  });

  test('keeps cards unfocused initially until keyboard navigation or click, then moves focus and scrolls into view', () => {
    const agents: AgentState[] = [
      {
        agentId: 'a1',
        taskId: 't1',
        taskName: 'First task',
        events: [],
        anomaly: {
          agentId: 'a1',
          type: 'api_error',
          severity: 'warning',
          explanation: 'Rate limit hit',
          detectedAt: new Date(NOW - 20_000),
        },
      },
      {
        agentId: 'a2',
        taskId: 't2',
        taskName: 'Second task',
        events: [],
        anomaly: {
          agentId: 'a2',
          type: 'stale_agent',
          severity: 'warning',
          explanation: 'Idle',
          detectedAt: new Date(NOW - 10_000),
        },
      },
    ];

    act(() => {
      root.render(<UnifiedInboxView agents={agents} nowMs={NOW} />);
    });

    const initialCards = Array.from(container.querySelectorAll<HTMLLIElement>('[data-testid="inbox-card"]'));
    expect(initialCards.map((c) => c.getAttribute('data-focused'))).toEqual(['false', 'false']);
    expect(container.querySelector('.inbox-card--focused')).toBeNull();

    const scrollSpy = vi.fn();
    initialCards[1].scrollIntoView = scrollSpy;

    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });

    const afterCards = Array.from(container.querySelectorAll<HTMLLIElement>('[data-testid="inbox-card"]'));
    expect(afterCards.map((c) => c.getAttribute('data-focused'))).toEqual(['false', 'true']);
    expect(afterCards[1].classList.contains('inbox-card--focused')).toBe(true);
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  test('Quiet mode hides info items, reconciles header caption, and supports Show all', () => {
    const onToggleQuietMode = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[makeAsk({ id: 'op-keep', taskEnded: true })]}
          lucyNotices={[{ id: 'n-info', summary: 'Info notice', severity: 'info', riskLevel: 'low' }]}
          quietMode={false}
          onToggleQuietMode={onToggleQuietMode}
          nowMs={NOW}
        />,
      );
    });

    const quietToggle = container.querySelector<HTMLButtonElement>('[data-testid="inbox-quiet-toggle"]')!;
    expect(quietToggle.getAttribute('title')).toBe('Hide low-priority informational items');
    expect(container.querySelectorAll('[data-testid="inbox-card"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="inbox-quiet-banner"]')).toBeNull();

    act(() => {
      quietToggle.click();
    });
    expect(onToggleQuietMode).toHaveBeenCalledWith(true);

    // Controlled quietMode hides info while preserving truthful reconciliation total.
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[makeAsk({ id: 'op-keep', taskEnded: true })]}
          lucyNotices={[{ id: 'n-info', summary: 'Info notice', severity: 'info', riskLevel: 'low' }]}
          quietMode
          onToggleQuietMode={onToggleQuietMode}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-total-count"]')?.textContent).toBe('(2)');
    expect(container.querySelector('[data-testid="inbox-reconciliation"]')?.textContent).toContain(
      '(1 hidden by Quiet mode)',
    );
    expect(container.querySelector('[data-testid="inbox-quiet-banner"]')?.textContent).toContain(
      'Quiet mode active — 1 info hidden',
    );
    expect(container.querySelectorAll('[data-testid="inbox-card"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Info notice');

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-quiet-show-all-btn"]')!.click();
    });
    expect(onToggleQuietMode).toHaveBeenCalledWith(false);

    // When only info items exist, Quiet mode does not claim "All clear".
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[{ id: 'n-only-info', summary: 'Only info', severity: 'info', riskLevel: 'low' }]}
          quietMode
          onToggleQuietMode={onToggleQuietMode}
          nowMs={NOW}
        />,
      );
    });
    expect(container.querySelector('[data-testid="inbox-empty-state"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-quiet-empty"]')?.textContent).toContain(
      'hidden by Quiet mode',
    );
  });

  test('filter pills filter categories with live counts and reset via Clear filter', () => {
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[
            makeAsk({ id: 'op-1', taskEnded: true }),
            makeAsk({ id: 'ask-block', taskEnded: false }),
          ]}
          circuitBreakers={[makeBreaker()]}
          lucyNotices={[{ id: 'n-sys', summary: 'System note', severity: 'info', riskLevel: 'low' }]}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inbox-filter-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-filter-chip-all"]')?.textContent).toContain('4');
    expect(container.querySelector('[data-testid="inbox-filter-chip-blocking"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="inbox-filter-chip-opinions"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="inbox-filter-chip-prs"]')?.textContent).toContain('0');
    expect(container.querySelector('[data-testid="inbox-filter-chip-system"]')?.textContent).toContain('2');

    // Filter to Opinions
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-filter-chip-opinions"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-filter-chip-opinions"]')?.getAttribute('aria-pressed')).toBe('true');
    const opinionCards = container.querySelectorAll('[data-testid="inbox-card"]');
    expect(opinionCards).toHaveLength(1);
    expect(opinionCards[0].getAttribute('data-source')).toBe('opinion');

    // Filter to PRs (0 items) -> filtered empty state with Clear filter
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-filter-chip-prs"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-filtered-empty"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-clear-filter-btn"]')!.click();
    });
    expect(container.querySelectorAll('[data-testid="inbox-card"]')).toHaveLength(4);
    expect(container.querySelector('[data-testid="inbox-filter-chip-all"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  test('Escape collapses expanded AskCard even when focus is inside its text input', () => {
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[makeAsk({ id: 'ask-esc', allowText: true })]}
          onAnswerAsk={vi.fn(() => true)}
          nowMs={NOW}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-primary-btn"]')!.click();
    });
    const panel = container.querySelector<HTMLElement>('[data-testid="inbox-card-ask-panel"]');
    expect(panel).not.toBeNull();

    const input = panel!.querySelector<HTMLInputElement>('[data-testid="avatar-ask-input"]')!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="inbox-card-ask-panel"]')).toBeNull();

    // Also collapses when Escape fires outside the input.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-primary-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inbox-card-ask-panel"]')).not.toBeNull();
    const view = container.querySelector<HTMLElement>('[data-testid="unified-inbox-view"]')!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="inbox-card-ask-panel"]')).toBeNull();
  });

  test('unmount flushes an unpaused pending undo commit immediately', () => {
    const onDismissItems = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          lucyNotices={[{ id: 'n-flush', summary: 'Flush on leave', riskLevel: 'low' }]}
          onDismissItems={onDismissItems}
          nowMs={NOW}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-card-skip-btn"]')!.click();
    });
    expect(onDismissItems).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    expect(onDismissItems).toHaveBeenCalledTimes(1);
    expect(onDismissItems.mock.calls[0]?.[0]?.[0]?.id).toBe('lucy:n-flush');
    // Re-create root so afterEach unmount stays clean.
    root = createRoot(container);
  });

  test('renders non-blocking System degraded health strip with Open System button', () => {
    const onOpenSystem = vi.fn();
    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          asks={[makeAsk({ id: 'op-1', taskEnded: true })]}
          attentionReasons={['quota poller backoff', 'schedules paused']}
          onOpenSystem={onOpenSystem}
          nowMs={NOW}
        />,
      );
    });

    const strip = container.querySelector<HTMLElement>('[data-testid="inbox-health-strip"]')!;
    expect(strip).not.toBeNull();
    expect(strip.textContent).toContain('System degraded: quota poller backoff · schedules paused');

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="inbox-health-strip-system-btn"]')!.click();
    });
    expect(onOpenSystem).toHaveBeenCalledTimes(1);
  });

  test('wires secondary Open PR action, styles Close PR as destructive, and labels critical dismiss as Hide', () => {
    const onSecondaryItemAction = vi.fn();
    const githubState = {
      't-pr': {
        taskId: 't-pr',
        issues: [],
        changes: [],
        prs: [{
          ref: {
            type: 'pr' as const,
            owner: 'kookr-ai',
            repo: 'kookr',
            number: 77,
            url: 'https://github.com/kookr-ai/kookr/pull/77',
            detectedAt: new Date(NOW - 5_000),
            detectedFrom: 'hook' as const,
            taskId: 't-pr',
          },
          title: 'PR needing reply',
          status: 'open' as const,
          mergeable: 'MERGEABLE' as const,
          author: 'dev',
          branch: 'feat/pr',
          baseBranch: 'main',
          reviewDecision: 'changes_requested' as const,
          reviewers: [],
          unresolvedThreads: [
            { id: 'th-1', isResolved: false, author: 'rev', body: 'Fix this', createdAt: new Date(NOW).toISOString() },
          ],
          totalComments: 1,
          checks: [],
          lastFetchedAt: new Date(NOW - 5_000),
        }],
      },
    };

    act(() => {
      root.render(
        <UnifiedInboxView
          agents={[]}
          relayStatus="error"
          circuitBreakers={[makeBreaker()]}
          githubState={githubState}
          onSecondaryItemAction={onSecondaryItemAction}
          onDismissItems={vi.fn()}
          onCommitClosePr={vi.fn()}
          nowMs={NOW}
        />,
      );
    });

    const prCard = container.querySelector<HTMLLIElement>('[data-source="pr"]')!;
    const secondaryBtn = prCard.querySelector<HTMLButtonElement>('[data-testid="inbox-card-secondary-btn"]')!;
    expect(secondaryBtn.textContent).toBe('Open PR');
    act(() => {
      secondaryBtn.click();
    });
    expect(onSecondaryItemAction).toHaveBeenCalledTimes(1);
    expect(onSecondaryItemAction.mock.calls[0]?.[0]?.secondaryActionLabel).toBe('Open PR');

    const closeBtn = prCard.querySelector<HTMLButtonElement>('[data-testid="inbox-card-guarded-close-btn"]')!;
    expect(closeBtn.classList.contains('ui-btn--destructive')).toBe(true);

    const relaySkipBtn = container.querySelector<HTMLButtonElement>('[data-source="relay"] [data-testid="inbox-card-skip-btn"]')!;
    expect(relaySkipBtn.textContent).toBe('Hide');
    expect(relaySkipBtn.getAttribute('title')).toBe('Hide this critical alert locally (restorable via Restore ignored)');
    expect(relaySkipBtn.getAttribute('aria-label')).toContain('Hide critical alert');

    const breakerSkipBtn = container.querySelector<HTMLButtonElement>('[data-source="breaker"] [data-testid="inbox-card-skip-btn"]')!;
    expect(breakerSkipBtn.textContent).toBe('Hide');
    expect(breakerSkipBtn.getAttribute('title')).toBe('Hide this critical alert locally (restorable via Restore ignored)');

    const policyBtn = container.querySelector<HTMLButtonElement>('[data-testid="inbox-lucy-policy-link"]')!;
    expect(policyBtn.getAttribute('title')).toBe('Open Settings (Lucy & policy)');
  });
});
