// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OperatorAskView } from '../../shared/contracts/asks.js';
import { __resetOperatorAsksForTests } from '../store/operator-asks.js';
import { __resetLucyPermissionForTests } from '../store/lucy-permission.js';
import { ARMING_MS, BubbleDecisionCard } from './BubbleDecisionCard.js';
import type { BubbleDecision } from './bubble-decision.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');

function makeAsk(over: Partial<OperatorAskView> = {}): OperatorAskView {
  return {
    id: 'ask-1',
    taskId: 'task-1',
    taskName: 'Task 1',
    question: 'Ship it?',
    options: ['Yes', 'No'],
    allowText: true,
    state: 'pending',
    createdAt: NOW - 60_000,
    expiresAt: NOW + 30 * 60_000,
    ...over,
  };
}

function makeDecision(ask: OperatorAskView): BubbleDecision {
  return {
    item: { kind: 'ask', key: `ask:${ask.id}`, ask, since: ask.createdAt },
    outcome: null,
    moreCount: 0,
    nowMs: NOW,
    rememberChoice: vi.fn(),
  };
}

describe('BubbleDecisionCard "Don\'t answer" (issue #4491)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
  const click = (el: Element | null) => act(() => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    __resetOperatorAsksForTests();
    __resetLucyPermissionForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  test('offers "Don\'t answer" behind the arming guard alongside "Later"', () => {
    const onAnswerAsk = vi.fn(() => true);
    const onLater = vi.fn();
    const onAnswered = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <BubbleDecisionCard
          decision={makeDecision(makeAsk())}
          onAnswerAsk={onAnswerAsk}
          onOpenLucy={vi.fn()}
          onLater={onLater}
          onAnswered={onAnswered}
        />,
      );
    });

    const decline = q('avatar-ask-decline');
    expect(decline).not.toBeNull();
    expect(decline!.textContent).toBe("Don't answer");
    expect(decline!.getAttribute('aria-disabled')).toBe('true');
    expect(q('lucy-bubble-card-later')).not.toBeNull();

    // Pressing before ARMING_MS elapses does nothing.
    click(decline);
    expect(onAnswerAsk).not.toHaveBeenCalled();
    expect(onAnswered).not.toHaveBeenCalled();

    // Once armed, "Don't answer" submits `{ decline: true }`.
    act(() => { vi.advanceTimersByTime(ARMING_MS); });
    expect(decline!.getAttribute('aria-disabled')).toBeNull();
    click(decline);
    expect(onAnswerAsk).toHaveBeenCalledWith('ask-1', { decline: true });
    expect(onAnswered).toHaveBeenCalledTimes(1);
    expect(onLater).not.toHaveBeenCalled();
  });

  test('omits "Don\'t answer" on system asks (which have their own default)', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <BubbleDecisionCard
          decision={makeDecision(makeAsk({ system: 'interrupted-tasks', taskName: undefined }))}
          onAnswerAsk={vi.fn(() => true)}
          onOpenLucy={vi.fn()}
          onLater={vi.fn()}
          onAnswered={vi.fn()}
        />,
      );
    });

    expect(q('avatar-ask-decline')).toBeNull();
    expect(q('lucy-bubble-card-later')).not.toBeNull();
  });
});
