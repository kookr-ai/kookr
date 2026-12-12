// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FindingsPanel } from '../FindingsPanel.js';
import { createKookrStore, useKookrStore } from '../../store/useStore.js';
import { __resetLucyAskForTests, getLucyAskState } from '../../store/lucy-ask-context.js';
import { getAvatarPanelPrefs } from '../../store/avatar-panel-prefs.js';
import type { AgentState } from '../../../shared/protocol.js';
import { AskLucyButton } from '../AskLucyButton.js';

const viewer = vi.hoisted(() => ({ isViewer: false }));
vi.mock('../../viewer-session.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../viewer-session.js')>();
  return { ...original, useViewerSession: () => ({ isViewer: viewer.isViewer, scope: null }), isViewerCached: () => viewer.isViewer };
});

const agent = {
  agentId: 'agent-1', taskId: 'task-1', taskName: 'Task 1', description: 'Working', events: [],
  anomaly: { agentId: 'agent-1', type: 'stale_agent', severity: 'warning', explanation: 'Quiet', detectedAt: new Date('2026-06-11T08:00:00Z') },
  taskStatus: 'inProgress', cwd: '/tmp/project',
} as unknown as AgentState;

describe('Ask Lucy on a finding card (issue #4368)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = () => act(() => {
    root = createRoot(container);
    root.render(
      <FindingsPanel findings={[agent]} healthy={[]} pending={[]} snoozed={[]} completed={[]} selectedAgentId={null}
        send={vi.fn()} clearCompletedFinishedCount={0} clearCompletedTerminatedCount={0} />,
    );
  });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    const fresh = createKookrStore().getState();
    useKookrStore.setState(Object.fromEntries(Object.entries(fresh).filter(([, v]) => typeof v !== 'function')));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ checks: {}, fires: {}, falsePositives: {} }), text: async () => '{}' })));
    __resetLucyAskForTests();
    viewer.isViewer = false;
    container = document.createElement('div');
    document.body.appendChild(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  test('opens Lucy about the task and sends a diagnosis question at once', () => {
    render();
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="finding-ask-lucy"]')!.click(); });
    expect(getLucyAskState().context).toEqual({ taskId: 'task-1', taskName: 'Task 1' });
    expect(getLucyAskState().send).toMatch(/What is going on with this task/);
    expect(getAvatarPanelPrefs()).toMatchObject({ enabled: true, minimized: false });
  });

  test('a read-only viewer does not get the button', () => {
    viewer.isViewer = true;
    render();
    expect(container.querySelector('[data-testid="finding-ask-lucy"]')).toBeNull();
  });

  test('the task header button attaches the task and leaves the typing to the operator', () => {
    act(() => {
      root = createRoot(container);
      root.render(<AskLucyButton request={{ taskId: 'task-1', taskName: 'Task 1' }} testId="detail-ask-lucy" />);
    });
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="detail-ask-lucy"]')!.click(); });
    expect(getLucyAskState().context).toEqual({ taskId: 'task-1', taskName: 'Task 1' });
    expect(getLucyAskState().send).toBeNull();
  });
});
