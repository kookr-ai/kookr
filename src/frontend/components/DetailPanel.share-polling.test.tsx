// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/protocol.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { DetailPanel } from './DetailPanel.js';

let activityPanelRenders = 0;

vi.mock('../telemetry.js', () => ({ track: vi.fn(), trackClick: vi.fn() }));
vi.mock('./ActivityPanel.js', () => ({
  ActivityPanel: () => {
    activityPanelRenders += 1;
    return React.createElement('div', { 'data-testid': 'activity-panel' });
  },
}));
vi.mock('./GitHubPanel.js', () => ({ GitHubPanel: () => React.createElement('div', { 'data-testid': 'github-panel' }) }));
vi.mock('./TerminalPanel.js', () => ({ TerminalPanel: () => React.createElement('div', { 'data-testid': 'terminal-panel' }) }));
vi.mock('./DiffPane.js', () => ({ DiffPane: () => React.createElement('div', { 'data-testid': 'diff-pane' }) }));
vi.mock('./SnoozeDialog.js', () => ({ SnoozeDialog: () => null }));
vi.mock('./EffectiveHookSettingsModal.js', () => ({ EffectiveHookSettingsModal: () => null }));

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function makeAgent(): AgentState {
  return {
    agentId: 'kookr-poll-1',
    taskId: 'task-poll-1',
    taskName: 'Share polling task',
    events: [],
    anomaly: null,
    taskStatus: 'inProgress',
    cwd: '/repo',
    startedAt: '2026-06-11T12:00:00.000Z',
  };
}

describe('DetailPanel share-header polling', () => {
  let container: HTMLDivElement;
  let root: Root | null;
  let hiddenValue = false;

  beforeEach(() => {
    vi.useFakeTimers();
    activityPanelRenders = 0;
    hiddenValue = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hiddenValue,
    });
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('stops polling /api/share/task after HTTP 409 and re-arms on kookr:settings-updated', async () => {
    let shareCalls = 0;
    let shareStatus = 409;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/share/task')) {
        shareCalls += 1;
        return Promise.resolve({
          ok: shareStatus === 200,
          status: shareStatus,
          json: () => Promise.resolve(shareStatus === 200 ? { shares: [] } : { error: 'relay-not-configured' }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      } as Response);
    }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(DetailPanel, {
          agent: makeAgent(),
          send: vi.fn(() => true),
          onLaunch: vi.fn(),
          onRequestComplete: vi.fn(),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(shareCalls).toBe(1);

    // Advancing past several 2s intervals must NOT keep hitting /api/share/task.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(shareCalls).toBe(1);

    // Updating settings re-arms polling.
    shareStatus = 200;
    await act(async () => {
      window.dispatchEvent(new Event('kookr:settings-updated'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shareCalls).toBe(2);
  });

  test('skips redundant re-renders on unchanged polls and pauses while document is hidden', async () => {
    let shareCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/share/task')) {
        shareCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ shares: [] }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      } as Response);
    }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(DetailPanel, {
          agent: makeAgent(),
          send: vi.fn(() => true),
          onLaunch: vi.fn(),
          onRequestComplete: vi.fn(),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const rendersAfterBoot = activityPanelRenders;
    expect(shareCalls).toBe(1);

    // Two polls returning identical [] must not trigger extra DetailPanel re-renders.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(shareCalls).toBe(3);
    expect(activityPanelRenders).toBe(rendersAfterBoot);

    // Hide the tab: polling must pause until visible again.
    hiddenValue = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(shareCalls).toBe(3);

    hiddenValue = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shareCalls).toBe(4);
  });
});
