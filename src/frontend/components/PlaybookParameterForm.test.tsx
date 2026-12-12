// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PlaybookParameterForm } from './PlaybookParameterForm.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import type { AvailableAgentType, Playbook } from '../../shared/protocol.js';

function seedStore(availableAgentTypes: AvailableAgentType[]): void {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState({ ...nextData, availableAgentTypes });
}

const AGENT_PICKER_PLAYBOOK: Playbook = {
  id: 'agent-picker.md',
  scope: 'plugin',
  name: 'Agent Picker',
  description: 'Lets the operator pick the agent for child tasks.',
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
  body: '',
};

describe('PlaybookParameterForm agent-types source', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function render(): Promise<void> {
    await act(async () => {
      root.render(React.createElement(PlaybookParameterForm, {
        playbook: AGENT_PICKER_PLAYBOOK,
        values: { childAgent: 'default' },
        onChange: vi.fn(),
      }));
    });
  }

  function optionValues(): string[] {
    return [...container.querySelectorAll('select option')]
      .map((option) => (option as HTMLOptionElement).value)
      .filter((value) => value !== '');
  }

  test('offers every agent type the server can launch, after the static choice', async () => {
    seedStore([
      { type: 'claude-code', label: 'Claude Code' },
      { type: 'codex-cli', label: 'Codex CLI' },
      { type: 'agy-cli', label: 'Antigravity CLI' },
    ]);
    await render();

    expect(optionValues()).toEqual(['default', 'claude-code', 'codex-cli', 'agy-cli']);
    expect(container.textContent).toContain('Antigravity CLI');
  });

  test('picks up an agent type the server advertises after the form is open', async () => {
    seedStore([{ type: 'claude-code', label: 'Claude Code' }]);
    await render();
    expect(optionValues()).toEqual(['default', 'claude-code']);

    await act(async () => {
      useKookrStore.setState({
        availableAgentTypes: [
          { type: 'claude-code', label: 'Claude Code' },
          { type: 'agy-cli', label: 'Antigravity CLI' },
        ],
      });
    });

    expect(optionValues()).toEqual(['default', 'claude-code', 'agy-cli']);
  });
});
