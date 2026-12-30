// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../../shared/protocol.js';
import { SnoozedRow } from './SnoozedRow.js';

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

function makeSnoozedAgent(snoozedUntil: number): AgentState {
  return {
    agentId: 'sess-snoozed',
    taskId: 'task-snoozed',
    taskName: 'Snoozed task',
    taskStatus: 'inProgress',
    events: [],
    turnState: 'completed_turn',
    lastEventSeq: 1,
    snoozedUntil,
  } as AgentState;
}

describe('SnoozedRow countdown visibility', () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T10:00:00.000Z'));
    setHidden(false);
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    setHidden(false);
    vi.useRealTimers();
  });

  test('pauses 1s countdown ticks while hidden and catches up on visible', () => {
    const snoozedUntil = Date.now() + 60_000;
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(SnoozedRow, {
        agent: makeSnoozedAgent(snoozedUntil),
        selected: false,
        send: vi.fn(),
      }));
    });
    expect(container.textContent).toContain('resumes in 1m 0s');

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(container.textContent).toContain('resumes in 59s');

    setHidden(true);
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(container.textContent).toContain('resumes in 59s');

    act(() => {
      setHidden(false);
    });
    expect(container.textContent).toContain('resumes in 54s');
  });
});
