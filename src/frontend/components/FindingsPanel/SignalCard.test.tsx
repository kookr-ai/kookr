// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, GitHubPRState } from '../../../shared/protocol.js';
import { deriveSignalBadges, SignalCard, SignalCardSkeleton } from './SignalCard.js';

const NOW = Date.parse('2026-12-30T01:43:00.000Z');

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1575',
    taskId: 'task-1575',
    taskName: 'Fix five recent repo bugs bundle (#1575)',
    cwd: '/home/jean/git/kookr',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    startedAt: '2026-12-30T00:53:00.000Z',
    finishedAt: '2026-12-30T01:39:00.000Z',
    tokenUsage: {
      inputTokens: 800_000,
      outputTokens: 99_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 4.2,
    },
    ...overrides,
  } as AgentState;
}

function makeMergedPr(checks: GitHubPRState['checks'] = []): GitHubPRState {
  return {
    ref: {
      type: 'pr',
      owner: 'kookr-ai',
      repo: 'kookr',
      number: 1575,
      url: 'https://github.com/kookr-ai/kookr/pull/1575',
      detectedAt: new Date(NOW),
      detectedFrom: 'branch',
      taskId: 'task-1575',
    },
    title: 'Fix five recent repo bugs',
    status: 'merged',
    mergeable: 'MERGEABLE',
    author: 'dev',
    branch: 'fix/bugs',
    baseBranch: 'main',
    reviewDecision: 'approved',
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks,
    lastFetchedAt: new Date(NOW),
  };
}

describe('SignalCard', () => {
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

  test('renders strict 3-slot semantic article inside @container with zero OS emojis', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <SignalCard
          agent={makeAgent()}
          freshnessIso="2026-12-30T01:40:00.000Z"
          nowMs={NOW}
        />,
      );
    });

    const wrapper = container.querySelector('.signal-card-container');
    expect(wrapper).not.toBeNull();
    const article = container.querySelector('article.signal-card');
    expect(article).not.toBeNull();
    expect(article?.querySelector('.signal-card__title')?.textContent).toBe('Fix five recent repo bugs bundle (#1575)');
    expect(article?.querySelector('.signal-card__project')?.textContent).toBe('kookr');
    expect(article?.querySelector('.signal-card__meta')?.textContent).toContain('899k tok');
    expect(article?.querySelector('.signal-card__meta')?.textContent).toContain('46m');

    const freshnessBadge = article?.querySelector('[data-badge-id="freshness"]');
    expect(freshnessBadge?.textContent).toContain('stale · 3m');
    expect(freshnessBadge?.querySelector('.sr-only')?.textContent).toContain('Stale: last updated 3 minutes ago');
    expect(freshnessBadge?.querySelector('svg')).not.toBeNull();

    // No raw thumbs/warning emojis
    expect(article?.textContent).not.toMatch(/[👍👎🔍🔒🏆👋]/);
  });

  test('drops stale freshness badge on merged tasks', () => {
    const badges = deriveSignalBadges(
      makeAgent(),
      { prs: [makeMergedPr()] },
      NOW,
      '2026-12-30T01:40:00.000Z',
    );
    expect(badges.find((b) => b.id === 'merged')?.tone).toBe('teal');
    expect(badges.find((b) => b.id === 'freshness')).toBeUndefined();
  });

  test('never renders a red merged pill (teal for clean, amber for billing CI or hung-after)', () => {
    const clean = deriveSignalBadges(makeAgent(), { prs: [makeMergedPr()] }, NOW);
    expect(clean.find((b) => b.id === 'merged')?.tone).toBe('teal');

    const withFailedCheck = deriveSignalBadges(
      makeAgent(),
      {
        prs: [
          makeMergedPr([
            { name: 'ci', status: 'completed', conclusion: 'failure' },
          ]),
        ],
      },
      NOW,
    );
    expect(withFailedCheck.find((b) => b.id === 'merged')?.tone).toBe('amber');
    expect(withFailedCheck.find((b) => b.id === 'merged')?.label).toBe('merged · billing CI');

    const hungAfter = deriveSignalBadges(
      makeAgent({ taskStatus: 'terminated', reapOutcome: 'delivered_then_hung' }),
      undefined,
      NOW,
    );
    expect(hungAfter.find((b) => b.id === 'merged')?.tone).toBe('amber');
  });

  test('Space triggers peek, x toggles safe multi-select, Shift+X is ignored, Ctrl+Shift+Backspace kills', () => {
    const onPeek = vi.fn();
    const onToggleCheck = vi.fn();
    const onRequestKill = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <SignalCard
          agent={makeAgent()}
          selectable
          onPeek={onPeek}
          onToggleCheck={onToggleCheck}
          onRequestKill={onRequestKill}
        />,
      );
    });

    const card = container.querySelector<HTMLElement>('[data-testid="signal-card"]')!;
    act(() => {
      card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true, cancelable: true }));
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });

    expect(onPeek).toHaveBeenCalledTimes(1);
    expect(onToggleCheck).toHaveBeenCalledTimes(1);
    expect(onToggleCheck).toHaveBeenCalledWith('task-1575');
    // Shift+X must NEVER trigger kill; only Ctrl/Cmd+Shift+Backspace triggers onRequestKill once.
    expect(onRequestKill).toHaveBeenCalledTimes(1);
  });

  test('overflow menu opens with aria-haspopup/aria-expanded and dismisses on Escape', () => {
    const onRetry = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <SignalCard
          agent={makeAgent()}
          primaryAction={{ id: 'reopen', label: 'Reopen', onSelect: vi.fn() }}
          overflowActions={[{ id: 'retry', label: 'Retry', onSelect: onRetry }]}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="signal-card-overflow-trigger"]')!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[role="menu"]')).toBeNull();

    act(() => {
      trigger.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  test('SignalCardSkeleton renders exact aria-busy placeholders', () => {
    root = createRoot(container);
    act(() => {
      root!.render(<SignalCardSkeleton count={3} />);
    });
    const skeletons = container.querySelectorAll('[data-testid="signal-card-skeleton"]');
    expect(skeletons).toHaveLength(3);
    expect(skeletons[0]?.getAttribute('aria-busy')).toBe('true');
  });
});
