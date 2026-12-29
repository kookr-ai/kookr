// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/protocol.js';
import { DetailPanel } from './DetailPanel.js';

vi.mock('../telemetry.js', () => ({ track: vi.fn(), trackClick: vi.fn() }));
vi.mock('./ActivityPanel.js', () => ({ ActivityPanel: () => null }));
vi.mock('./TerminalPanel.js', () => ({ TerminalPanel: () => <div data-testid="terminal-panel" /> }));

test('a starting task shows its progress instead of a terminal or a reply box', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const agent: AgentState = {
    agentId: 'pending-t1', taskId: 't1', taskName: 'Fix the bug', taskStatus: 'open',
    agentType: 'claude-code', events: [], anomaly: null, launchStartedAt: new Date().toISOString(),
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => {
    root.render(<DetailPanel agent={agent} send={vi.fn(() => true)} onLaunch={vi.fn()} onRequestComplete={vi.fn()} />);
  });

  expect(container.querySelector('[data-testid="terminal-starting"]')?.textContent).toContain('Starting Claude Code');
  expect(container.querySelector('[data-testid="terminal-panel"]')).toBeNull();
  expect(container.querySelector('.response-area')).toBeNull();
  for (const id of ['action-complete', 'action-cancel', 'detail-more-actions']) {
    expect(container.querySelector(`[data-testid="${id}"]`)).toBeNull();
  }

  const details = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Details');
  await act(async () => { details!.click(); });
  expect(container.querySelector('.detail-agent-type-group')).not.toBeNull();
  expect(container.querySelector('.detail-hook-settings-btn')).toBeNull();
  act(() => root.unmount());
});
