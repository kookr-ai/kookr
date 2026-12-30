// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, GitHubPRState } from '../../../shared/protocol.js';
import { FinishedView } from './FinishedView.js';

const NOW = Date.parse('2026-12-30T01:43:00.000Z');

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    taskName: 'Deliver GitHub Issues — kb-mcp batch (#1526)',
    cwd: '/home/jean/git/knowledge-base',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    startedAt: '2026-12-30T00:50:00.000Z',
    finishedAt: '2026-12-30T01:40:00.000Z',
    completionDigest: {
      bullets: ['PR #1526 squashed into main'],
      filesChanged: ['src/index.ts'],
      testSummary: '312 passed, 0 failed',
      mergeCommit: 'fa7967bdeadbeef',
      criteriaVerdict: {
        items: [],
        summary: { pass: 2, fail: 0, unknown: 0 },
        source: 'llm',
        evaluatedAt: '2026-12-30T01:40:00.000Z',
      },
    },
    ...overrides,
  } as AgentState;
}

function makeMergedPr(taskId: string, number: number): GitHubPRState {
  return {
    ref: {
      type: 'pr',
      owner: 'kookr-ai',
      repo: 'kookr',
      number,
      url: `https://github.com/kookr-ai/kookr/pull/${number}`,
      detectedAt: new Date(NOW),
      detectedFrom: 'branch',
      taskId,
    },
    title: `PR #${number}`,
    status: 'merged',
    mergeable: 'MERGEABLE',
    author: 'dev',
    branch: 'feat',
    baseBranch: 'main',
    reviewDecision: 'approved',
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    lastFetchedAt: new Date(NOW),
  };
}

describe('FinishedView', () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  test('groups finished tasks into semantic age buckets and renders KPI summary tiles', () => {
    const agents = [
      makeAgent({ taskId: 't-recent', agentId: 'a-recent', taskName: 'Recent task', finishedAt: '2026-12-30T01:39:00.000Z' }),
      makeAgent({
        taskId: 't-today',
        agentId: 'a-today',
        taskName: 'Earlier today',
        finishedAt: '2026-12-29T23:40:00.000Z',
        completionDigest: undefined,
      }),
      makeAgent({
        taskId: 't-old',
        agentId: 'a-old',
        taskName: 'Older task',
        finishedAt: '2026-12-27T10:00:00.000Z',
        completionDigest: undefined,
      }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={agents}
          githubState={{
            't-recent': { prs: [makeMergedPr('t-recent', 1526)] },
          }}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="finished-view-heading"]')?.textContent).toBe('FINISHED · 3');
    expect(container.querySelector('[data-testid="finished-bucket-recent-15m"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="finished-bucket-today"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="finished-bucket-older"]')).not.toBeNull();
    expect(container.querySelectorAll('ul[role="list"] li.finished-bucket__item')).toHaveLength(3);
    expect(container.querySelector('[data-testid="finished-kpi-total-merged"]')?.textContent?.trim()).toBe('3 / 1');
    expect(container.querySelector('[data-testid="finished-peek-pane"]')?.textContent).toContain('fa7967b');
  });

  test('renders exact-height aria-busy skeletons when loading', () => {
    root = createRoot(container);
    act(() => {
      root!.render(<FinishedView agents={[]} loading nowMs={NOW} />);
    });
    expect(container.querySelector('[data-testid="finished-skeleton-list"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="signal-card-skeleton"]')).toHaveLength(4);
  });

  test('Select merged checks only merged tasks and shows contextual selection toolbar', () => {
    const onRequestDeleteSelected = vi.fn();
    const agents = [
      makeAgent({ taskId: 't-merged', agentId: 'a-merged', taskName: 'Merged task' }),
      makeAgent({
        taskId: 't-plain',
        agentId: 'a-plain',
        taskName: 'Plain task',
        completionDigest: undefined,
      }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={agents}
          githubState={{
            't-merged': { prs: [makeMergedPr('t-merged', 1575)] },
          }}
          onRequestDeleteSelected={onRequestDeleteSelected}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="finished-selection-toolbar"]')).toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="finished-select-merged"]')!.click();
    });

    const toolbar = container.querySelector('[data-testid="finished-selection-toolbar"]');
    expect(toolbar?.textContent).toContain('1 selected');

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="finished-delete-selected"]')!.click();
    });
    expect(onRequestDeleteSelected).toHaveBeenCalledWith(['t-merged']);
  });

  test('keyboard chords: ArrowDown/j moves peek, Space toggles peek, x selects, Shift+X ignored, Ctrl+Shift+Backspace deletes selected', () => {
    const onRequestDeleteSelected = vi.fn();
    const onRetryTask = vi.fn();
    const agents = [
      makeAgent({ taskId: 't-1', agentId: 'a-1', taskName: 'First task', finishedAt: '2026-12-30T01:41:00.000Z' }),
      makeAgent({ taskId: 't-2', agentId: 'a-2', taskName: 'Second task', finishedAt: '2026-12-30T01:38:00.000Z' }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={agents}
          onRequestDeleteSelected={onRequestDeleteSelected}
          onRetryTask={onRetryTask}
          nowMs={NOW}
        />,
      );
    });

    const view = container.querySelector<HTMLElement>('[data-testid="finished-view"]')!;
    expect(container.querySelector('[data-testid="finished-peek-pane"]')?.textContent).toContain('First task');

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="finished-peek-pane"]')?.textContent).toContain('Second task');

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="finished-peek-closed"]')).not.toBeNull();

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="finished-peek-pane"]')).not.toBeNull();

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="finished-selection-toolbar"]')?.textContent).toContain('1 selected');
    expect(onRequestDeleteSelected).not.toHaveBeenCalled();

    // Pressing Ctrl+Shift+Backspace while focused on a card must pass the whole multi-selection
    const secondCard = container.querySelectorAll<HTMLElement>('[data-testid="signal-card"]')[1]!;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true }));
    });
    act(() => {
      secondCard.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(onRequestDeleteSelected).toHaveBeenCalledWith(['t-2']);

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
    });
    expect(onRetryTask).toHaveBeenCalledTimes(1);

    // Editable targets must suppress single-key chords
    const input = document.createElement('input');
    view.appendChild(input);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(onRetryTask).toHaveBeenCalledTimes(1);
    input.remove();
  });

  test('gates Reopen and Delete on liveTaskIds for archive-only rows and batches multi-delete via onRequestDeleteBatch', () => {
    const onReopenTask = vi.fn();
    const onRequestDeleteSelected = vi.fn();
    const onRequestDeleteBatch = vi.fn();
    const onOpenUnverifiedQueue = vi.fn();

    const agents = [
      makeAgent({ taskId: 'live-1', agentId: 'a-1', taskName: 'Live task 1', finishedAt: '2026-12-30T01:41:00.000Z' }),
      makeAgent({ taskId: 'live-2', agentId: 'a-2', taskName: 'Live task 2', finishedAt: '2026-12-30T01:40:00.000Z' }),
      makeAgent({
        taskId: 'arch-1',
        agentId: 'a-3',
        taskName: 'Archived task',
        finishedAt: '2026-12-30T01:39:00.000Z',
        completionDigest: undefined,
      }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={agents}
          liveTaskIds={new Set(['live-1', 'live-2'])}
          onReopenTask={onReopenTask}
          onRequestDeleteSelected={onRequestDeleteSelected}
          onRequestDeleteBatch={onRequestDeleteBatch}
          onOpenUnverifiedQueue={onOpenUnverifiedQueue}
          nowMs={NOW}
        />,
      );
    });

    // Unverified queue CTA appears because arch-1 has a missing digest, and breakdown reconciles with UnverifiedQueueView.
    const queueBtn = container.querySelector<HTMLButtonElement>('[data-testid="finished-open-unverified-queue"]');
    expect(queueBtn?.textContent).toContain('Unverified queue (g v)');
    expect(container.textContent).toContain('1 unverified (1+0+0) · 2 verified');
    act(() => {
      queueBtn!.click();
    });
    expect(onOpenUnverifiedQueue).toHaveBeenCalledTimes(1);

    // Archive-only row disables Reopen button in the card.
    const cards = container.querySelectorAll<HTMLElement>('[data-testid="signal-card"]');
    const archReopen = Array.from(cards[2]!.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === 'Reopen');
    expect(archReopen?.disabled).toBe(true);
    act(() => {
      archReopen!.click();
    });
    expect(onReopenTask).not.toHaveBeenCalled();

    // Select all 3 (2 live + 1 archived) and delete -> calls onRequestDeleteBatch with ONLY live IDs!
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="finished-header-overflow"]')!.click();
    });
    act(() => {
      const selectAll = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
        .find((b) => b.textContent?.includes('Select all'))!;
      selectAll.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="finished-delete-selected"]')!.click();
    });
    expect(onRequestDeleteBatch).toHaveBeenCalledWith(['live-1', 'live-2']);
    expect(onRequestDeleteSelected).not.toHaveBeenCalled();
  });

  test('reconciles failed + missing-digest + unverified breakdown and verified/waived counts with UnverifiedQueueView', () => {
    const agents = [
      makeAgent({ taskId: 't-miss', agentId: 'a-1', taskName: 'Missing digest', completionDigest: undefined }),
      makeAgent({
        taskId: 't-unv',
        agentId: 'a-2',
        taskName: 'Unverified',
        completionDigest: { bullets: [], filesChanged: ['a.ts'] },
      }),
      makeAgent({
        taskId: 't-fail',
        agentId: 'a-3',
        taskName: 'Failed',
        completionDigest: { bullets: [], filesChanged: ['b.ts'], testSummary: '2 failed' },
      }),
      makeAgent({ taskId: 't-ok', agentId: 'a-4', taskName: 'Verified' }),
      makeAgent({ taskId: 't-waived', agentId: 'a-5', taskName: 'Waived', completionDigest: undefined }),
    ];

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={agents}
          waivedTaskIds={new Set(['t-waived'])}
          onOpenUnverifiedQueue={vi.fn()}
          nowMs={NOW}
        />,
      );
    });

    expect(container.textContent).toContain('3 unverified (1+1+1) · 1 verified · 1 waived');
  });

  test('drops stale badge on merged tasks, shows real diffstat and PR link in Quick-Peek, and omits spec copy', () => {
    const mergedAgent = makeAgent({
      taskId: 't-merged-peek',
      agentId: 'a-merged-peek',
      taskName: 'Merged with verification command',
      finishedAt: '2026-12-30T01:00:00.000Z',
      completionDigest: {
        bullets: ['Landed fix'],
        filesChanged: ['src/a.ts', 'src/b.ts'],
        prUrls: ['https://github.com/kookr-ai/kookr/pull/1526'],
        verificationCommands: ['pnpm vitest run foo.test.ts'],
        mergeCommit: 'abc1234def5678',
      },
    });

    root = createRoot(container);
    act(() => {
      root!.render(
        <FinishedView
          agents={[mergedAgent]}
          githubState={{ 't-merged-peek': { prs: [makeMergedPr('t-merged-peek', 1526)] } }}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-badge-id="freshness"]')).toBeNull();
    const peek = container.querySelector('[data-testid="finished-peek-pane"]')!;
    expect(peek.textContent).toContain('2 files changed');
    const prLink = peek.querySelector<HTMLAnchorElement>('a.finished-peek-card__link');
    expect(prLink?.getAttribute('href')).toBe('https://github.com/kookr-ai/kookr/pull/1526');
    expect(prLink?.textContent).toContain('PR #1526');
    const cmdLine = Array.from(peek.querySelectorAll('.finished-peek-card__line'))
      .find((li) => li.textContent?.includes('pnpm vitest run foo.test.ts'));
    expect(cmdLine?.textContent).toContain('exit code not recorded');
    expect(cmdLine?.classList.contains('finished-peek-card__line--ok')).toBe(false);

    expect(container.textContent).not.toContain('rail scroll never shifts');
    expect(container.textContent).not.toContain('Title readability');
    expect(container.textContent).not.toContain('Hit target floor');
    expect(container.textContent).not.toContain('Max 2 verbs');
  });
});
