// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../../shared/protocol.js';
import { ChangesPanel } from '../ChangesPanel.js';
import { WorktreeDiffSwitcher, deriveWorktreeDiffItems } from './WorktreeDiffSwitcher.js';

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = null;
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function makeAgent(overrides: Partial<AgentState> & { agentId: string }): AgentState {
  return { events: [], anomaly: null, ...overrides };
}

describe('deriveWorktreeDiffItems', () => {
  test('filters by projectId, dedupes taskId, and leaves unknown diff counts null', () => {
    const stats = new Map([
      ['t1', { additions: 342, deletions: 91 }],
      ['t2', { additions: 0, deletions: 0 }],
    ]);
    const items = deriveWorktreeDiffItems(
      [
        makeAgent({ agentId: 'a1', taskId: 't1', projectId: 'proj-a', gitBranch: 'wave0', taskStatus: 'inProgress' }),
        makeAgent({ agentId: 'a1-dup', taskId: 't1', projectId: 'proj-a', gitBranch: 'wave0' }),
        makeAgent({ agentId: 'a2', taskId: 't2', projectId: 'proj-a', gitBranch: 'main' }),
        makeAgent({ agentId: 'a3', taskId: 't3', projectId: 'proj-a', gitBranch: 'review' }),
        makeAgent({ agentId: 'other', taskId: 't4', projectId: 'proj-b', gitBranch: 'other-repo' }),
      ],
      'proj-a',
      stats,
    );

    expect(items).toEqual([
      { taskId: 't1', agentId: 'a1', label: 'wave0', branch: 'wave0', additions: 342, deletions: 91, clean: false, active: true },
      { taskId: 't2', agentId: 'a2', label: 'main', branch: 'main', additions: 0, deletions: 0, clean: true, active: false },
      { taskId: 't3', agentId: 'a3', label: 'review', branch: 'review', additions: null, deletions: null, active: false },
    ]);
  });
});

describe('WorktreeDiffSwitcher', () => {
  test('returns null when fewer than 2 worktrees exist', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <WorktreeDiffSwitcher
          items={[{ taskId: 't1', label: 'main', clean: true }]}
          activeTaskId="t1"
          onSelectTask={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-testid="worktree-diff-switcher"]')).toBeNull();
  });

  test('renders pills with active highlight and invokes onSelectTask', () => {
    const onSelectTask = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <WorktreeDiffSwitcher
          items={[
            { taskId: 't1', label: 'wave0', additions: 342, deletions: 91, active: true },
            { taskId: 't2', label: 'main', additions: 0, deletions: 0, clean: true },
            { taskId: 't3', label: 'review' },
          ]}
          activeTaskId="t1"
          onSelectTask={onSelectTask}
        />,
      );
    });

    const p1 = container.querySelector<HTMLButtonElement>('[data-testid="worktree-pill-t1"]')!;
    const p2 = container.querySelector<HTMLButtonElement>('[data-testid="worktree-pill-t2"]')!;
    const p3 = container.querySelector<HTMLButtonElement>('[data-testid="worktree-pill-t3"]')!;

    expect(p1.getAttribute('aria-pressed')).toBe('true');
    expect(p1.textContent).toContain('(+342/-91)');
    expect(p2.getAttribute('aria-pressed')).toBe('false');
    expect(p2.textContent).toContain('(clean)');
    expect(p3.textContent).toBe('review');

    act(() => p2.click());
    expect(onSelectTask).toHaveBeenCalledWith('t2');
  });

  test('ChangesPanel renders sibling switcher and empty-worktree hint when another sibling has edits', async () => {
    const onSelectWorktreeTask = vi.fn();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        kind: 'ok',
        baseRef: 'origin/main',
        branch: 'main',
        repoRoot: '/repo',
        files: [],
        truncated: false,
      }),
    } as Response)));

    root = createRoot(container);
    act(() => {
      root!.render(
        <ChangesPanel
          taskId="t-main"
          siblingWorktrees={[
            { taskId: 't-main', label: 'main', additions: 0, deletions: 0, clean: true },
            { taskId: 't-wave0', label: 'wave0', additions: 40, deletions: 10, active: true },
          ]}
          onSelectWorktreeTask={onSelectWorktreeTask}
        />,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="worktree-diff-switcher"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="changes-sibling-hint"]')?.textContent).toContain('wave0');
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="worktree-pill-t-wave0"]')!.click());
    expect(onSelectWorktreeTask).toHaveBeenCalledWith('t-wave0');
  });
});
