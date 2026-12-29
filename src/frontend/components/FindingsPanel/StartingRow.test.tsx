// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../../shared/protocol.js';
import { selectNextRoutableSessionId } from '../../../shared/task-routing.js';
import { computeAbortActiveTaskIds } from '../../abort-active-tasks.js';
import { buildAgentBuckets } from '../../agent-buckets.js';
import { createKookrStore } from '../../store/useStore.js';
import { HealthyRow } from './HealthyRow.js';

const starting: AgentState = {
  agentId: 'pending-t1',
  taskId: 't1',
  taskName: 'Fix the bug',
  taskStatus: 'open',
  events: [],
  anomaly: null,
  agentType: 'claude-code',
  cwd: '/home/u/kookr',
  projectDisplayLabel: 'kookr',
  startedAt: '2026-12-29T11:00:00.000Z',
  launchStartedAt: '2026-12-29T11:00:00.000Z',
};
const running: AgentState = { agentId: 'kookr-1', taskId: 't2', taskStatus: 'inProgress', events: [], anomaly: null };

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
});

describe('starting card', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.useRealTimers();
  });

  test('names the task, project and provider, counts the seconds and offers no session actions', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T11:00:15.000Z'));
    const container = document.createElement('div');
    root = createRoot(container);
    act(() => root!.render(<HealthyRow agent={starting} selected={false} send={vi.fn()} />));

    expect(container.querySelector('.starting-row .healthy-row-name')?.textContent).toBe('Fix the bug');
    expect(container.querySelector('.starting-row .healthy-row-meta')?.textContent)
      .toBe('kookr·Starting Claude Code · 15 s');
    expect(container.querySelector('[data-testid="reply-button"]')).toBeNull();
    expect(container.querySelector('.btn-snooze')).toBeNull();

    act(() => { vi.advanceTimersByTime(2000); });
    expect(container.querySelector('.starting-status')?.textContent).toBe('Starting Claude Code · 17 s');
  });

  test('counts as Working but is never an abort or empty-Enter target', () => {
    const buckets = buildAgentBuckets([starting, running], null);
    expect(buckets.healthy.map((a) => a.agentId).sort()).toEqual(['kookr-1', 'pending-t1']);
    expect(buckets.pending).toEqual([]);
    expect(computeAbortActiveTaskIds([starting, running], new Set())).toEqual(['t2']);
    for (const orderedSessionIds of [undefined, ['pending-t1', 'kookr-1']]) {
      const { next } = selectNextRoutableSessionId({
        currentSessionId: 'kookr-1', agents: [starting, running], orderedSessionIds,
      });
      expect(next?.sessionId).toBe('kookr-1');
    }
  });
});

describe('selection when the agent is ready', () => {
  const ready: AgentState = { agentId: 'kookr-9', taskId: 't1', taskStatus: 'inProgress', events: [], anomaly: null };

  function selectedStarting() {
    const store = createKookrStore();
    store.getState().handleSnapshot([starting, running], '/tmp');
    store.getState().selectAgent('pending-t1', 't1');
    return store;
  }

  test('follows the task to its session on a delta', () => {
    const store = selectedStarting();
    store.getState().handleDelta({ agents: { upserts: [ready], removed: ['pending-t1:t1'] } } as never);

    expect(store.getState()).toMatchObject({ selectedAgentId: 'kookr-9', selectedTaskId: 't1' });
    expect(store.getState().agents.map((a) => a.agentId)).toEqual(['kookr-1', 'kookr-9']);
  });

  test('follows the task on a full snapshot', () => {
    const store = selectedStarting();
    store.getState().handleSnapshot([ready, running], '/tmp');

    expect(store.getState().selectedAgentId).toBe('kookr-9');
  });

  test('is cleared when the task is gone altogether', () => {
    const store = selectedStarting();
    store.getState().handleSnapshot([running], '/tmp');

    expect(store.getState().selectedAgentId).toBeNull();
  });
});
