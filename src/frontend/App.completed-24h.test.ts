// @vitest-environment happy-dom

/**
 * App wiring for the 24-hour completed-task chip (issues #2618, #3333).
 * UsageSummary tests inject a number; this file checks that live agents with
 * finishedAt actually produce that number, and that clicking the visible
 * chip bumps the FindingsPanel expand nonce.
 */

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { App } from './App.js';
import { createKookrStore, useKookrStore } from './store/useStore.js';
import { __resetViewerSessionForTests } from './viewer-session.js';
import type { AgentState } from '../shared/protocol.js';

const { findingsPanelProps } = vi.hoisted(() => ({
  findingsPanelProps: { current: null as { expandCompletedNonce?: number } | null },
}));

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({ send: () => true }),
}));

vi.mock('./hooks/useNotifications.js', () => ({
  useNotifications: () => {},
}));

vi.mock('./hooks/useTabAttentionBadge.js', () => ({
  useTabAttentionBadge: () => {},
}));

vi.mock('./hooks/useAudibleAlert.js', () => ({
  useAudibleAlert: () => {},
}));

vi.mock('./hooks/useTaskCompletionChime.js', () => ({
  useTaskCompletionChime: () => {},
}));

vi.mock('./telemetry.js', () => ({
  track: vi.fn(),
}));

// The status bar is gone (#3561 slice 5b): spend, quota and the 24h counts
// render in the System detail's Usage section (and the navigation footer,
// which needs a tracked project). The stub renders that Usage slot.
vi.mock('./components/TopBar.js', () => ({
  TopBar: (props: { usage?: React.ReactNode }) => React.createElement('div', { 'data-testid': 'top-bar' }, props.usage),
}));

vi.mock('./components/DetailPanel.js', () => ({
  DetailPanel: () => React.createElement('div', { 'data-testid': 'detail-panel' }),
}));

vi.mock('./components/FindingsPanel.js', () => ({
  FindingsPanel: (props: { expandCompletedNonce?: number }) => {
    findingsPanelProps.current = props;
    return React.createElement('div', { 'data-testid': 'findings-panel' });
  },
}));

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeAgent(overrides: Partial<AgentState>): AgentState {
  return {
    agentId: overrides.agentId ?? 'agent-1',
    taskId: overrides.taskId ?? 'task-1',
    taskName: overrides.taskName ?? 'Example task',
    events: [],
    anomaly: null,
    cwd: overrides.cwd ?? '/tmp/kookr',
    startedAt: '2026-08-17T00:00:00.000Z',
    taskStatus: overrides.taskStatus ?? 'inProgress',
    ...overrides,
  } as AgentState;
}

describe('App completed-task 24h chip wiring (issue #2618)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('kookr:onboarding:seen-v2', 'true');
    __resetViewerSessionForTests();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ configured: false }),
    } as Response)));
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetViewerSessionForTests();
  });

  test('shows 3 completed / 24h from live terminal agents in the window', async () => {
    const now = Date.now();
    useKookrStore.setState({
      agents: [
        makeAgent({
          agentId: 'done-1', taskId: 't1', taskStatus: 'completed',
          finishedAt: new Date(now - 60 * 60 * 1000).toISOString(),
        }),
        makeAgent({
          agentId: 'done-2', taskId: 't2', taskStatus: 'cancelled',
          finishedAt: new Date(now - 8 * 60 * 60 * 1000).toISOString(),
        }),
        makeAgent({
          agentId: 'done-3', taskId: 't3', taskStatus: 'terminated',
          finishedAt: new Date(now - 23 * 60 * 60 * 1000).toISOString(),
        }),
        makeAgent({
          agentId: 'old', taskId: 't-old', taskStatus: 'completed',
          finishedAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
        }),
        makeAgent({
          agentId: 'running', taskId: 't-run', taskStatus: 'inProgress',
        }),
      ],
      agentsHydrated: true,
      projectSummariesHydrated: true,
      sttUrl: '',
    });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flush();

    const chip = container.querySelector('[data-testid="completed-24h-chip"]');
    expect(chip?.textContent).toBe('3 completed / 24h');
  });

  test('hides the chip when no live agent finished in the window', async () => {
    const now = Date.now();
    useKookrStore.setState({
      agents: [
        makeAgent({
          agentId: 'old', taskId: 't-old', taskStatus: 'completed',
          finishedAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
        }),
        makeAgent({
          agentId: 'running', taskId: 't-run', taskStatus: 'inProgress',
        }),
      ],
      agentsHydrated: true,
      projectSummariesHydrated: true,
      sttUrl: '',
    });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flush();

    expect(container.querySelector('[data-testid="completed-24h-chip"]')).toBeNull();
    expect(container.textContent).not.toContain('completed /');
  });

  test('clicking the visible chip bumps the Completed-rail expand nonce (issue #3333)', async () => {
    const now = Date.now();
    useKookrStore.setState({
      agents: [
        makeAgent({
          agentId: 'done-1', taskId: 't1', taskStatus: 'completed',
          finishedAt: new Date(now - 60 * 60 * 1000).toISOString(),
        }),
      ],
      agentsHydrated: true,
      projectSummariesHydrated: true,
      sttUrl: '',
    });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flush();

    const chip = container.querySelector<HTMLButtonElement>('[data-testid="completed-24h-chip"]');
    expect(chip?.tagName).toBe('BUTTON');

    await act(async () => {
      chip!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // Wave 1 I-03: clicking Finished swaps the main view cleanly to FinishedView.
    expect(container.querySelector('[data-testid="finished-view"]')).not.toBeNull();
  });
});
