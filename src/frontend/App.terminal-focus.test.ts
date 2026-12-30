// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../shared/protocol.js';
import { App } from './App.js';
import { createKookrStore, useKookrStore } from './store/useStore.js';
import { track } from './telemetry.js';
import { setTerminalEmptyEnterAdvance } from './store/terminal-empty-enter-pref.js';

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({ send: () => true }),
}));

vi.mock('./hooks/useNotifications.js', () => ({
  useNotifications: () => {},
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

vi.mock('./components/DetailPanel.js', () => ({
  DetailPanel: ({ detailPaneMode, terminalFocusMode }: { detailPaneMode?: string; terminalFocusMode?: boolean }) =>
    React.createElement('div', {
      'data-testid': 'detail-panel',
      'data-detail-pane-mode': detailPaneMode ?? '',
      'data-terminal-focus': String(Boolean(terminalFocusMode)),
    }),
}));

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function makeCompletedAgent(): AgentState {
  return {
    agentId: 'agent-completed',
    taskId: 'task-completed',
    taskName: 'Completed Task',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    completionDigest: {
      bullets: ['Done'],
      filesChanged: [],
    },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitForElement<T extends Element>(container: Element, selector: string): Promise<T> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 1_000) {
    await flush();
    const element = container.querySelector<T>(selector);
    if (element) return element;
  }
  throw new Error(`Timed out waiting for ${selector}`);
}

describe('App terminal focus mode', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    Object.defineProperty(window.navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
    localStorage.clear();
    localStorage.setItem('kookr:onboarding:seen-v2', 'true');
    localStorage.setItem('kookr-detail-panel-mode', 'right');
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ configured: false }),
    } as Response)));
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('loads persisted focus mode and suppresses desktop secondary chrome', async () => {
    await act(async () => {
      root.render(React.createElement(App));
    });
    const trigger = await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');

    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-detail-pane-mode')).toBe('right');
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-terminal-focus')).toBe('true');
    expect(container.querySelector('[data-testid="project-sidebar"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-detail-drawer"]')).toBeNull();

    await act(async () => {
      trigger.click();
    });
    await flush();

    expect(useKookrStore.getState().terminalFocusMode).toBe(false);
    expect(useKookrStore.getState().detailPaneMode).toBe('tabs');
    expect(localStorage.getItem('kookr-detail-panel-mode')).toBeNull();
  });

  test('does not activate terminal focus chrome for completed digest tasks', async () => {
    const completedAgent = makeCompletedAgent();
    useKookrStore.setState({
      agents: [completedAgent],
      selectedAgentId: completedAgent.agentId,
    });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');

    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-detail-pane-mode')).toBe('right');
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-terminal-focus')).toBe('false');
    expect(container.querySelector('[data-testid="project-sidebar"]')).not.toBeNull();
  });

  test('Alt+T enables focus mode and moves focus to the stable top-bar toggle', async () => {
    localStorage.removeItem('kookr-detail-panel-mode');
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');

    await act(async () => {
      root.render(React.createElement(App));
    });
    const projectButton = await waitForElement<HTMLButtonElement>(container, '.project-drawer-close');

    projectButton.focus();
    expect(document.activeElement).toBe(projectButton);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        altKey: true,
        code: 'KeyT',
        key: '†',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();

    const trigger = await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');
    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector('[data-testid="project-sidebar"]')).toBeNull();
  });

  test('Cmd+Ctrl+T enables focus mode on macOS defaults', async () => {
    Object.defineProperty(window.navigator, 'platform', { configurable: true, value: 'MacIntel' });
    localStorage.removeItem('kookr-detail-panel-mode');
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        metaKey: true,
        ctrlKey: true,
        key: 't',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();

    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
  });

  test('uses custom shortcut bindings loaded from settings', async () => {
    localStorage.removeItem('kookr-detail-panel-mode');
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        shortcutBindings: {
          default: { toggle_terminal_focus: 'Ctrl+Shift+T' },
          mac: { toggle_terminal_focus: 'Ctrl+Shift+T' },
        },
      }),
    } as Response)));

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');
    const fetchMock = vi.mocked(fetch);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 1_000) {
      await flush();
      if (fetchMock.mock.calls.some(([url]) => url === '/api/settings')) break;
    }
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/settings')).toBe(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        ctrlKey: true,
        shiftKey: true,
        key: 't',
        code: 'KeyT',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();

    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
  });

  test('hides the focus toggle and ignores focus shortcut below the wide detail breakpoint', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1000 });
    localStorage.removeItem('kookr-detail-panel-mode');
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement(container, '[data-testid="detail-panel"]');
    expect(container.querySelector('.terminal-focus-trigger')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        altKey: true,
        code: 'KeyT',
        key: '†',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();

    expect(useKookrStore.getState().detailPaneMode).toBe('tabs');
    expect(useKookrStore.getState().terminalFocusMode).toBe(false);

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1301 });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();
    const trigger = await waitForElement<HTMLButtonElement>(container, '.terminal-focus-trigger');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        altKey: true,
        code: 'KeyT',
        key: '†',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();

    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-terminal-focus')).toBe('true');

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1000 });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();

    expect(container.querySelector('.terminal-focus-trigger')).toBeNull();
    expect(container.querySelector('[data-testid="detail-panel"]')?.getAttribute('data-terminal-focus')).toBe('false');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        altKey: true,
        code: 'KeyT',
        key: '†',
        bubbles: true,
        cancelable: true,
      }));
    });
    await flush();
    expect(useKookrStore.getState().detailPaneMode).toBe('right');
  });

  test('a stored split view collapses to tabs below the wide breakpoint and keeps the selected tab', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1000 });
    localStorage.removeItem('kookr-detail-panel-mode');
    syncGlobalStore();
    useKookrStore.setState({
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    useKookrStore.getState().handleProjectSummaries([
      {
        project: 'github.com/me/focus',
        displayName: 'me/focus',
        activeAgents: 1,
        attentionScore: 2,
        findingCount: 1,
        todayPrCount: 0,
        weekPrCount: 0,
        openContributionAttempts: 0,
        recentTasks: [],
      },
    ]);
    useKookrStore.getState().selectProject('github.com/me/focus');
    useKookrStore.getState().setLeftPane('github');
    useKookrStore.getState().setNarrowTab('github');
    useKookrStore.getState().setDetailPaneMode('split');

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement(container, '[data-testid="detail-panel"]');

    // The stored preference survives; only the rendering falls back to tabs.
    expect(useKookrStore.getState().detailPaneMode).toBe('split');
    expect(useKookrStore.getState().leftPane).toBe('github');
    expect(useKookrStore.getState().narrowTab).toBe('github');
  });

  test('keeps the normal mobile layout even when focus mode is persisted', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement(container, '[data-testid="mobile-dashboard-tabs"]');

    expect(useKookrStore.getState().terminalFocusMode).toBe(true);
    expect(useKookrStore.getState().detailPaneMode).toBe('right');
    expect(useKookrStore.getState().narrowTab).toBe('terminal');
    expect(container.querySelector('[data-testid="project-sidebar"]')).not.toBeNull();
    expect(container.querySelector('.app')?.className).toBe('app app-mobile');
  });
  test('omits the mobile Task tab badge when no task is selected and shows 1 when selected', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    useKookrStore.setState({ agents: [], selectedAgentId: null });

    await act(async () => {
      root.render(React.createElement(App));
    });
    const taskTab = await waitForElement<HTMLButtonElement>(container, '[data-testid="mobile-tab-task"]');
    expect(taskTab.querySelector('.mobile-dashboard-badge')).toBeNull();
    expect(taskTab.textContent?.trim()).toBe('Task');

    const agent: AgentState = {
      agentId: 'agent-mobile',
      taskId: 'task-mobile',
      taskName: 'Mobile Task',
      events: [],
      anomaly: null,
      taskStatus: 'inProgress',
    };
    await act(async () => {
      useKookrStore.setState({ agents: [agent], selectedAgentId: agent.agentId });
    });
    await flush();
    expect(taskTab.querySelector('.mobile-dashboard-badge')?.textContent).toBe('1');
  });
  test('a bare Enter outside any text field records the advance with the selected agent\'s turn state', async () => {
    const waiting: AgentState = {
      agentId: 'agent-waiting',
      taskId: 'task-waiting',
      taskName: 'Waiting Task',
      events: [],
      anomaly: null,
      taskStatus: 'inProgress',
      turnState: 'waiting_for_input',
    };
    const other: AgentState = { ...waiting, agentId: 'agent-other', taskId: 'task-other', taskName: 'Other Task', turnState: 'running' };
    useKookrStore.setState({ agents: [waiting, other], selectedAgentId: waiting.agentId });

    await act(async () => {
      root.render(React.createElement(App));
    });
    await waitForElement(container, '[data-testid="detail-panel"]');
    vi.mocked(track).mockClear();
    (document.activeElement as HTMLElement | null)?.blur();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();

    // The dashboard-wide Enter runs no screen check, and says so (#3568).
    expect(track).toHaveBeenCalledWith({
      type: 'shortcut_used',
      key: 'Enter',
      action: 'advance_empty_input',
      context: 'global',
      source: 'global',
      screen: 'not_checked',
      turnState: 'waiting_for_input',
    });
  });
  test('with the terminal empty-Enter advance turned off, the next-task and next-finding shortcuts still navigate', async () => {
    const make = (id: string, anomaly: AgentState['anomaly']): AgentState => ({
      agentId: id, taskId: `task-${id}`, taskName: id, events: [], anomaly, taskStatus: 'inProgress',
    });
    const finding = (id: string): AgentState['anomaly'] => ({
      agentId: id, type: 'needs_input', severity: 'warning', explanation: 'waiting',
      detectedAt: new Date('2026-05-24T16:00:00.000Z'),
    });
    const a = make('agent-a', null);
    const b = make('agent-b', null);
    const f = make('agent-f', finding('agent-f'));
    useKookrStore.setState({ agents: [a, b, f], selectedAgentId: a.agentId });
    setTerminalEmptyEnterAdvance(false);
    try {
      await act(async () => {
        root.render(React.createElement(App));
      });
      await waitForElement(container, '[data-testid="detail-panel"]');
      (document.activeElement as HTMLElement | null)?.blur();

      const before = useKookrStore.getState().selectedAgentId;
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true }));
      });
      await flush();
      expect(useKookrStore.getState().selectedAgentId).not.toBe(before);

      useKookrStore.setState({ selectedAgentId: a.agentId });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true, cancelable: true }));
      });
      await flush();
      expect(useKookrStore.getState().selectedAgentId).toBe('agent-f');
    } finally {
      setTerminalEmptyEnterAdvance(true);
    }
  });
});
