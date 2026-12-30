// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClientMessage } from '../../shared/protocol.js';
import { App } from './App.js';
import { createKookrStore, useKookrStore } from './store/useStore.js';
import { __resetViewerSessionForTests } from './viewer-session.js';

const sendMock = vi.fn<(msg: ClientMessage) => boolean>(() => true);

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({ send: sendMock }),
}));
vi.mock('./hooks/useNotifications.js', () => ({ useNotifications: () => {} }));
vi.mock('./hooks/useTabAttentionBadge.js', () => ({ useTabAttentionBadge: () => {} }));
vi.mock('./hooks/useAudibleAlert.js', () => ({ useAudibleAlert: () => {} }));
vi.mock('./hooks/useTaskCompletionChime.js', () => ({ useTaskCompletionChime: () => {} }));
vi.mock('./telemetry.js', () => ({ track: vi.fn(), trackClick: vi.fn() }));
vi.mock('./components/TopBar.js', () => ({
  TopBar: () => React.createElement('div', { 'data-testid': 'top-bar' }),
}));
vi.mock('./components/DetailPanel.js', () => ({
  DetailPanel: () => React.createElement('div', { 'data-testid': 'detail-panel' }),
}));
vi.mock('./components/FindingsPanel.js', () => ({
  FindingsPanel: () => React.createElement('div', { 'data-testid': 'findings-panel' }),
}));
vi.mock('./components/ShortcutsHelp.js', () => ({
  ShortcutsHelp: ({ onClose }: { onClose: () => void }) =>
    React.createElement('div', { 'data-testid': 'shortcuts-help', className: 'dialog-overlay', onClick: onClose }),
}));
vi.mock('./components/authoring/QuickLaunchDrawer.js', () => ({
  QuickLaunchDrawer: ({ open }: { open: boolean }) =>
    open ? React.createElement('div', { 'data-testid': 'quick-launch', className: 'dialog-overlay' }) : null,
  isLegacyLaunchDialogEnabled: () => false,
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

describe('App global shortcut modal isolation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    sendMock.mockClear();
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
    useKookrStore.setState({
      agents: [
        {
          agentId: 'kookr-agent-1',
          taskId: 'task-1',
          taskName: 'Active task',
          events: [],
          anomaly: null,
          taskStatus: 'inProgress',
          cwd: '/repo',
          startedAt: '2026-06-11T12:00:00.000Z',
        },
      ],
      selectedAgentId: 'kookr-agent-1',
      agentsHydrated: true,
      projectSummariesHydrated: true,
      sttUrl: '',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(App));
    });
    await flush();
    sendMock.mockClear();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  test('blocks global task-mutating shortcuts (Alt+1 PTY send, Alt+Z snooze, ?) while QuickLaunch is open', async () => {
    // Open QuickLaunch via Alt+L (default quick_launch binding).
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-launch"]')).not.toBeNull();

    // While QuickLaunch is open, Alt+1 (terminal_send_1), Alt+Z (quick_snooze), and ? (shortcuts)
    // must NOT send raw PTY input, snooze the task, or replace QuickLaunch with ShortcutsHelp.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }));
    });
    await flush();

    expect(sendMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="quick-launch"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="shortcuts-help"]')).toBeNull();
  });

  test('still allows ? to close ShortcutsHelp when ShortcutsHelp itself is open', async () => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="shortcuts-help"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="shortcuts-help"]')).toBeNull();
  });

  test('Alt+S opens the snooze dialog for a running agent, but not for one that is still starting', async () => {
    const press = async (key: string, code: string) => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, code, altKey: true, bubbles: true }));
      });
      await flush();
    };
    const [running] = useKookrStore.getState().agents;
    const starting = { ...running, agentId: 'pending-task-1', taskStatus: 'open' as const, launchStartedAt: '2026-06-11T12:00:00.000Z' };
    await act(async () => {
      useKookrStore.setState({ agents: [starting], selectedAgentId: starting.agentId, selectedTaskId: 'task-1' });
    });
    await press('s', 'KeyS');
    await press('z', 'KeyZ');
    expect(sendMock.mock.calls.map(([message]) => message.type)).not.toContain('snooze');

    // The agent is ready: a dialog asked for while it started must not open now.
    await act(async () => {
      useKookrStore.setState({ agents: [running], selectedAgentId: running.agentId, selectedTaskId: 'task-1' });
    });
    await flush();
    expect(document.querySelector('.snooze-dialog')).toBeNull();

    await press('s', 'KeyS');
    expect(document.querySelector('.snooze-dialog')).not.toBeNull();
  });
});
