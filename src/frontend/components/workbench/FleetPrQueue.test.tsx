// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GitHubPRState } from '../../../shared/protocol.js';
import { FleetPrQueue, reconcileAndRankPrQueue, type FleetPrQueueEntry } from './FleetPrQueue.js';

function makePr(overrides: Partial<GitHubPRState> & { number: number; title?: string }): GitHubPRState {
  const { number, title, ref, ...rest } = overrides;
  return {
    ref: {
      type: 'pr',
      owner: 'kookr-ai',
      repo: 'kookr',
      number,
      url: `https://github.com/kookr-ai/kookr/pull/${number}`,
      detectedAt: new Date('2026-12-30T00:00:00.000Z'),
      detectedFrom: 'hook',
      taskId: `task-${number}`,
      ...ref,
    },
    title: title ?? `PR #${number}`,
    status: 'open',
    mergeable: 'MERGEABLE',
    author: 'dev',
    branch: `feat-${number}`,
    baseBranch: 'main',
    reviewDecision: null,
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    lastFetchedAt: new Date('2026-12-30T00:00:00.000Z'),
    ...rest,
  };
}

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
});

describe('reconcileAndRankPrQueue', () => {
  test('ranks blocking-first: Test Fail / Reverted -> Conflict -> Flake -> Billing -> Merged', () => {
    const entries: FleetPrQueueEntry[] = [
      { pr: makePr({ number: 5, status: 'merged', title: 'Merged item' }) },
      { pr: makePr({ number: 4, title: 'Billing off' }), billingNonBlocking: true },
      { pr: makePr({ number: 3, title: 'Flaky check', checks: [{ name: 'e2e flaky', status: 'completed', conclusion: 'failure' }] }) },
      { pr: makePr({ number: 2, title: 'Conflicting PR', mergeable: 'CONFLICTING' }) },
      { pr: makePr({ number: 1, title: 'Real fail', checks: [{ name: 'unit', status: 'completed', conclusion: 'failure' }] }) },
      {
        pr: makePr({
          number: 6,
          status: 'merged',
          title: 'Reverted needs human',
          delivery: {
            stage: 'reverted',
            integrationBranch: 'staging',
            revert: { revertCommit: 'abc', needsHuman: true, failingTests: ['archive.test.ts:94'] },
          },
        }),
      },
    ];

    const ranked = reconcileAndRankPrQueue(entries);
    expect(ranked.map((item) => item.pr.ref.number)).toEqual([6, 1, 2, 3, 4, 5]);
    expect(ranked.map((item) => item.bucket)).toEqual(['test_fail', 'test_fail', 'conflict', 'flake', 'billing', 'merged']);
  });

  test('deduplicates canonical owner/repo#number and normalized URLs with explicit reconciliation notes', () => {
    const entries: FleetPrQueueEntry[] = [
      {
        pr: makePr({ number: 1509, title: '10x RFC', status: 'merged' }),
        aliases: ['#1575', '#1585'],
      },
      {
        pr: makePr({
          number: 1509,
          title: '10x RFC',
          status: 'merged',
          ref: {
            type: 'pr',
            owner: 'KOOKR-AI',
            repo: 'KOOKR',
            number: 1509,
            url: 'https://github.com/kookr-ai/kookr/pulls/1509/',
            detectedAt: new Date('2026-12-30T00:00:00.000Z'),
            detectedFrom: 'transcript',
            taskId: 'task-1509',
          },
        }),
        taskId: 'task-1509',
        additions: 120,
        deletions: 30,
      },
      {
        // Same normalized URL under a different numeric alias
        pr: makePr({
          number: 1575,
          title: 'Alias mirror',
          status: 'merged',
          ref: {
            type: 'pr',
            owner: 'kookr-ai',
            repo: 'kookr',
            number: 1575,
            url: 'https://github.com/kookr-ai/kookr/pull/1509',
            detectedAt: new Date('2026-12-30T00:00:00.000Z'),
            detectedFrom: 'transcript',
            taskId: 'task-1575',
          },
        }),
      },
    ];

    const ranked = reconcileAndRankPrQueue(entries);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.additions).toBe(120);
    expect(ranked[0]!.deletions).toBe(30);
    expect(ranked[0]!.reconciledNotes.join(' ')).toContain('#1575');
    expect(ranked[0]!.reconciledNotes.join(' ')).toContain('#1585');
  });
});

describe('FleetPrQueue component', () => {
  test('never marks merged or billing-off cards critical, renders receipt slot, and handles keyboard verbs', () => {
    const onOpenPr = vi.fn();
    const onInspectTask = vi.fn();
    const onReplyTask = vi.fn();
    const onMergePr = vi.fn();
    const onClose = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <FleetPrQueue
          entries={[
            {
              pr: makePr({
                number: 4728,
                title: 'fix task archive race',
                checks: [{ name: 'vitest', status: 'completed', conclusion: 'failure' }],
              }),
              taskId: 't-4728',
              agentId: 'a-4728',
              additions: 342,
              deletions: 91,
              excerpt: 'FAIL: archive.test.ts:94 Expected 200 got 409',
            },
            {
              pr: makePr({ number: 1510, title: 'Wave 0 PPO' }),
              taskId: 't-1510',
              agentId: 'a-1510',
              billingNonBlocking: true,
            },
            {
              pr: makePr({ number: 1509, status: 'merged', title: '10x RFC' }),
              taskId: 't-1509',
              aliases: ['#1575'],
            },
          ]}
          renderReceipt={(taskId, item) => (
            <div data-testid={`receipt-${taskId}`} data-expected-pr={`${item.pr.ref.owner}/${item.pr.ref.repo}#${item.pr.ref.number}`}>
              Receipt for {taskId}
            </div>
          )}
          onOpenPr={onOpenPr}
          onInspectTask={onInspectTask}
          onReplyTask={onReplyTask}
          onMergePr={onMergePr}
          onClose={onClose}
        />,
      );
    });

    const failBadge = container.querySelector('[data-testid="pr-queue-badge-kookr-ai/kookr#4728"]')!;
    const billingBadge = container.querySelector('[data-testid="pr-queue-badge-kookr-ai/kookr#1510"]')!;
    const mergedBadge = container.querySelector('[data-testid="pr-queue-badge-kookr-ai/kookr#1509"]')!;

    expect(failBadge.getAttribute('data-badge-tone')).toBe('critical');
    expect(billingBadge.getAttribute('data-badge-tone')).not.toBe('critical');
    expect(mergedBadge.getAttribute('data-badge-tone')).not.toBe('critical');
    expect(container.querySelector('[data-testid="receipt-t-4728"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="receipt-t-4728"]')?.getAttribute('data-expected-pr')).toBe('kookr-ai/kookr#4728');
    expect(container.querySelector('[data-testid="pr-queue-reconciled-kookr-ai/kookr#1509"]')?.textContent).toContain('#1575');

    // Keyboard shortcuts disabled inside editable targets
    const input = document.createElement('input');
    container.appendChild(input);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true }));
    });
    expect(onOpenPr).not.toHaveBeenCalled();

    // Active keyboard navigation: o on card 0, j to card 1, m to merge card 1, r to reply, Escape to close
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    });
    expect(onOpenPr).toHaveBeenCalledTimes(1);
    expect(onOpenPr.mock.calls[0]![0].pr.ref.number).toBe(4728);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onMergePr).toHaveBeenCalledTimes(1);
    expect(onMergePr.mock.calls[0]![0].pr.ref.number).toBe(1510);
    expect(onReplyTask).toHaveBeenCalledWith('a-1510', 't-1510', expect.any(Object));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('hides Merge/Close controls when no server mutation callbacks are wired', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <FleetPrQueue
          entries={[{ pr: makePr({ number: 99, title: 'Read-only PR' }) }]}
          enableGlobalShortcuts={false}
        />,
      );
    });
    const buttonLabels = [...container.querySelectorAll('button')].map((button) => button.textContent?.trim());
    expect(buttonLabels).toEqual(['Open PR', 'Copy URL']);
    expect(buttonLabels).not.toContain('Merge');
    expect(buttonLabels).not.toContain('Close');
    expect(container.querySelector('[data-testid="fleet-pr-queue-pagination"]')).toBeNull();
  });

  test('caps initial visible rows at 50, expands via "Show next 50", and keeps j/k nav within visible rows', () => {
    const entries: FleetPrQueueEntry[] = Array.from({ length: 65 }, (_, index) => ({
      pr: makePr({ number: index + 1, title: `PR ${index + 1}` }),
    }));
    const onOpenPr = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <FleetPrQueue
          entries={entries}
          onOpenPr={onOpenPr}
          enableGlobalShortcuts
        />,
      );
    });

    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(50);
    const pagination = container.querySelector('[data-testid="fleet-pr-queue-pagination"]')!;
    expect(pagination.textContent).toContain('Showing 50 of 65 PRs');
    const showNextButton = [...pagination.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Show next 50',
    );
    expect(showNextButton).toBeDefined();

    // Focus the 50th visible row and verify pressing j stays clamped until expanded.
    const cardsBeforeExpand = container.querySelectorAll<HTMLElement>('[role="listitem"]');
    act(() => {
      cardsBeforeExpand[49]!.focus();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o' }));
    });
    expect(onOpenPr).toHaveBeenLastCalledWith(
      expect.objectContaining({ pr: expect.objectContaining({ title: 'PR 50' }) }),
    );

    act(() => {
      showNextButton!.click();
    });

    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(65);
    expect(pagination.textContent).toContain('Showing 65 of 65 PRs');
    expect(pagination.querySelector('button')).toBeNull();

    // After expansion, j advances into the newly revealed rows.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o' }));
    });
    expect(onOpenPr).toHaveBeenLastCalledWith(
      expect.objectContaining({ pr: expect.objectContaining({ title: 'PR 51' }) }),
    );
  });
});
