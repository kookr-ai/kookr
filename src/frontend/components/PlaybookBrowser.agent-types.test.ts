// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { PlaybookBrowser } from './PlaybookBrowser.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import type { AvailableAgentType, ClientMessage, Playbook } from '../../shared/protocol.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

// A playbook whose parameter picks the agent for the tasks it spawns. It names
// no agent itself: the `agent-types` source supplies them.
const agentPicker: Playbook = {
  id: 'agent-picker.md',
  name: 'Agent Picker',
  description: 'Lets the operator pick the agent for child tasks',
  parameters: [
    {
      name: 'childAgent',
      description: 'Agent type for child tasks',
      required: true,
      default: 'default',
      type: 'select',
      source: 'agent-types',
      options: [{ label: 'Server default', value: 'default' }],
    },
  ],
  checklist: [],
  tags: [],
  body: 'Do the thing.',
  sourceCwd: '/repo',
  scope: 'project',
};

function mount(availableAgentTypes: AvailableAgentType[]) {
  document.body.innerHTML = '';
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  syncGlobalStore();
  useKookrStore.setState({
    playbooks: [agentPicker],
    playbooksLoading: false,
    availableAgentTypes,
    defaultAgentType: 'claude-code',
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      React.createElement(PlaybookBrowser, {
        cwd: '/repo',
        send: (_msg: ClientMessage) => true,
        onClose: () => {},
      }),
    );
  });
  return { container, root };
}

function childAgentChoices(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLOptionElement>('.playbook-param-row select option')]
    .map((option) => option.value)
    .filter((value) => value !== '');
}

describe('PlaybookBrowser agent-types parameter source', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    if (root) act(() => root.unmount());
    document.body.innerHTML = '';
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  test('offers every agent type the server can launch, with no agent listed in the playbook', async () => {
    ({ container, root } = mount([
      { type: 'claude-code', label: 'Claude Code' },
      { type: 'codex-cli', label: 'Codex CLI' },
      { type: 'agy-cli', label: 'Antigravity CLI' },
    ]));
    await flush();
    container.querySelector<HTMLElement>('.playbook-card')!.click();
    await flush();

    expect(childAgentChoices(container)).toEqual(['default', 'claude-code', 'codex-cli', 'agy-cli']);
    // The parameter keeps its declared default selected.
    expect(container.querySelector<HTMLSelectElement>('.playbook-param-row select')!.value).toBe('default');
  });

  test('adds an agent type the server starts advertising while the form is open', async () => {
    ({ container, root } = mount([{ type: 'claude-code', label: 'Claude Code' }]));
    await flush();
    container.querySelector<HTMLElement>('.playbook-card')!.click();
    await flush();
    expect(childAgentChoices(container)).toEqual(['default', 'claude-code']);

    act(() => {
      useKookrStore.setState({
        availableAgentTypes: [
          { type: 'claude-code', label: 'Claude Code' },
          { type: 'agy-cli', label: 'Antigravity CLI' },
        ],
      });
    });
    await flush();

    expect(childAgentChoices(container)).toEqual(['default', 'claude-code', 'agy-cli']);
  });

  test('resets a remembered blacklisted agent to the parameter default instead of submitting it', async () => {
    const sent: ClientMessage[] = [];
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    localStorage.setItem(
      'kookr:playbookParamHistory',
      JSON.stringify({ '/repo::agent-picker.md': { childAgent: 'grok-build' } }),
    );
    syncGlobalStore();
    useKookrStore.setState({
      playbooks: [agentPicker],
      playbooksLoading: false,
      availableAgentTypes: [
        { type: 'claude-code', label: 'Claude Code' },
        { type: 'agy-cli', label: 'Antigravity CLI' },
      ],
      defaultAgentType: 'claude-code',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        React.createElement(PlaybookBrowser, {
          cwd: '/repo',
          send: (msg: ClientMessage) => { sent.push(msg); return true; },
          onClose: () => {},
        }),
      );
    });
    await flush();
    container.querySelector<HTMLElement>('.playbook-card')!.click();
    await flush();

    expect(container.querySelector<HTMLSelectElement>('.playbook-param-row select')!.value).toBe('default');
    act(() => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(sent).toEqual([expect.objectContaining({
      type: 'launchPlaybook',
      parameterValues: { childAgent: 'default' },
    })]);
  });

  test('preserves a remembered agent when the server still advertises it', async () => {
    const sent: ClientMessage[] = [];
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    localStorage.setItem(
      'kookr:playbookParamHistory',
      JSON.stringify({ '/repo::agent-picker.md': { childAgent: 'grok-build' } }),
    );
    syncGlobalStore();
    useKookrStore.setState({
      playbooks: [agentPicker],
      playbooksLoading: false,
      availableAgentTypes: [
        { type: 'claude-code', label: 'Claude Code' },
        { type: 'grok-build', label: 'Grok Build' },
      ],
      defaultAgentType: 'claude-code',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        React.createElement(PlaybookBrowser, {
          cwd: '/repo',
          send: (msg: ClientMessage) => { sent.push(msg); return true; },
          onClose: () => {},
        }),
      );
    });
    await flush();
    container.querySelector<HTMLElement>('.playbook-card')!.click();
    await flush();

    expect(container.querySelector<HTMLSelectElement>('.playbook-param-row select')!.value).toBe('grok-build');
    act(() => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(sent).toEqual([expect.objectContaining({
      type: 'launchPlaybook',
      parameterValues: { childAgent: 'grok-build' },
    })]);
  });
});
