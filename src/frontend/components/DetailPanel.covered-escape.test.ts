// @vitest-environment jsdom

// Lucy's Desk covers the dashboard but leaves DetailPanel mounted underneath. Its file pane takes Escape while it
// is on screen; once the Desk covers it, Escape belongs to the Desk's layers (the task inspector), not to a pane
// nobody can see.

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/protocol.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { setAvatarPageCovered } from '../store/avatar-panel-prefs.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { DetailPanel } from './DetailPanel.js';

vi.mock('../telemetry.js', () => ({ track: vi.fn(), trackClick: vi.fn() }));
vi.mock('./ActivityPanel.js', () => ({ ActivityPanel: () => React.createElement('div') }));
vi.mock('./GitHubPanel.js', () => ({ GitHubPanel: () => React.createElement('div') }));
vi.mock('./ChangesPanel.js', () => ({ ChangesPanel: () => React.createElement('div') }));
vi.mock('./FileViewerPane.js', () => ({ FileViewerPane: () => React.createElement('div', { 'data-testid': 'file-pane' }) }));
vi.mock('./TerminalPanel.js', () => ({
  TerminalPanel: ({ onOpenFile }: { onOpenFile: (path: string) => void }) => React.createElement(
    'button', { type: 'button', 'data-testid': 'open-file', onClick: () => onOpenFile('src/a.ts') }, 'open',
  ),
}));

const agent = {
  agentId: 'agent-1', taskId: 'task-1', taskName: 'A task', events: [], agentType: 'claude-code', cwd: '/w/p',
  projectDisplayLabel: 'p', startedAt: '2026-05-09T00:00:00.000Z', taskStatus: 'inProgress', description: 'd',
} as AgentState;

/** What the Desk's task inspector does: one layer of the shared Escape stack. */
function InspectorStandIn({ onClose }: { onClose: () => void }) {
  useEscapeToClose(onClose);
  return null;
}

describe('DetailPanel under Lucy\'s Desk: Escape', () => {
  let container: HTMLDivElement;
  let root: Root;
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  // The pane stays mounted (hidden) after it is closed, so "shown" is its slot's display.
  const filePaneShown = () => container.querySelector<HTMLElement>('.right-pane-slot-file')?.style.display === 'flex';
  const escape = () => act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

  function render(inspector: React.ReactNode) {
    act(() => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(DetailPanel, { agent, send: () => true, onLaunch: vi.fn(), onRequestComplete: vi.fn() }),
        inspector));
    });
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    const fresh = createKookrStore().getState();
    useKookrStore.setState(Object.fromEntries(Object.entries(fresh).filter(([, v]) => typeof v !== 'function')));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    setAvatarPageCovered(false);
    document.body.innerHTML = '';
  });

  async function openFilePane() {
    render(null);
    // The terminal is a lazy chunk: wait for it before pressing.
    await vi.waitFor(() => expect(q('open-file')).not.toBeNull());
    act(() => q('open-file')!.click());
    expect(filePaneShown()).toBe(true);
  }

  test('with the file pane on screen and nothing covering it, Escape closes the pane', async () => {
    await openFilePane();
    escape();
    expect(filePaneShown()).toBe(false);
  });

  test('with a dialog layer on top of the on-screen file pane, one Escape closes only the dialog; the next closes the pane', async () => {
    await openFilePane();
    const onClose = vi.fn();
    render(React.createElement(InspectorStandIn, { onClose }));
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(filePaneShown()).toBe(true);

    // The dialog is gone (its owner unmounts it); Escape reaches the pane again.
    render(null);
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(filePaneShown()).toBe(false);
  });

  test('covered by the Desk, Escape closes the inspector and leaves the hidden file pane alone', async () => {
    await openFilePane();
    act(() => setAvatarPageCovered(true));
    const onClose = vi.fn();
    render(React.createElement(InspectorStandIn, { onClose }));
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(filePaneShown()).toBe(true);
  });

  test('covered with no layer open, Escape does not close the hidden pane either; uncovered again, it does', async () => {
    await openFilePane();
    act(() => setAvatarPageCovered(true));
    escape();
    expect(filePaneShown()).toBe(true);
    act(() => setAvatarPageCovered(false));
    escape();
    expect(filePaneShown()).toBe(false);
  });
});
