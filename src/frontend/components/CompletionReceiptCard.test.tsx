// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, GitHubPRState } from '../../shared/protocol.js';
import { useGuardedEventsStore } from '../store/guarded-events-store.js';
import {
  buildReceiptFromAgent,
  CompletionReceiptCard,
  CompletionReceiptSlot,
  formatReceiptCost,
} from './CompletionReceiptCard.js';

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1510',
    taskId: '74ff605d-1234',
    taskName: 'Wave 0 PPO correctness (#1510)',
    cwd: '/home/jean/git/tactiswarm-jepa',
    gitBranch: 'wave0',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    startedAt: '2026-12-30T00:00:00.000Z',
    finishedAt: '2026-12-30T01:00:00.000Z',
    tokenUsage: {
      inputTokens: 120_000,
      outputTokens: 30_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 11.46,
    },
    completionDigest: {
      bullets: ['All tests passed! GPU parity preserved!'],
      filesChanged: ['train_fast.py', 'tests/test_train.py'],
    },
    ...overrides,
  } as AgentState;
}

function makeOpenPr(overrides: Partial<GitHubPRState> = {}): GitHubPRState {
  return {
    ref: {
      type: 'pr',
      owner: 'org',
      repo: 'repo',
      number: 1510,
      url: 'https://github.com/org/repo/pull/1510',
      detectedAt: new Date('2026-12-30T01:00:00.000Z'),
      detectedFrom: 'branch',
      taskId: '74ff605d-1234',
    },
    title: 'Wave 0 PPO correctness',
    status: 'open',
    mergeable: 'MERGEABLE',
    author: 'dev',
    branch: 'wave0',
    baseBranch: 'main',
    reviewDecision: 'approved',
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
    lastFetchedAt: new Date('2026-12-30T01:00:00.000Z'),
    ...overrides,
  };
}

describe('buildReceiptFromAgent', () => {
  test('never treats prose bullets as proof and keeps string-only commands fail-closed', () => {
    const receipt = buildReceiptFromAgent(
      makeAgent({
        completionDigest: {
          bullets: ['All 66 tests passed and GPU parity verified!'],
          filesChanged: ['train_fast.py'],
          verificationCommands: ['pytest tests/test_train.py'],
        },
      }),
    );

    expect(receipt.status).toBe('unverified');
    expect(receipt.gateBlocked).toBe(true);
    expect(receipt.executedCommands).toEqual([
      {
        command: 'pytest tests/test_train.py',
        summary: 'exit code not recorded',
        exitCode: null,
        outcome: 'missing',
      },
    ]);
  });

  test('classifies missing digest as missing-digest and gateBlocked', () => {
    const receipt = buildReceiptFromAgent(makeAgent({ completionDigest: undefined }));
    expect(receipt.status).toBe('missing-digest');
    expect(receipt.gateBlocked).toBe(true);
    expect(receipt.evidenceSource).toBe('digest-missing');
  });

  test('derives verified only from structured passing exits or criteria verdicts', () => {
    const withExits = buildReceiptFromAgent(
      makeAgent(),
      { prs: [makeOpenPr()] },
      {
        verificationCommands: [
          { command: 'pytest tests/test_train.py', exitCode: 0, summary: '66/66 passed' },
        ],
        additions: 342,
        deletions: 91,
        capCostUsd: 15,
      },
    );

    expect(withExits.status).toBe('verified');
    expect(withExits.gateBlocked).toBe(false);
    expect(withExits.diffstat.additions).toBe(342);
    expect(withExits.diffstat.deletions).toBe(91);
    expect(withExits.diffstat.filesChanged).toBe(2);
    expect(withExits.diffstat.prNumber).toBe(1510);
    expect(withExits.diffstat.ciLabel).toBe('CI: 1 failed');
    expect(withExits.diffstat.reviewerLabel).toBe('Reviewer: approved');
  });

  test('classifies non-zero command exit as failed', () => {
    const receipt = buildReceiptFromAgent(
      makeAgent(),
      undefined,
      {
        verificationCommands: [
          { command: 'pnpm test', exitCode: 1, summary: '2 failed' },
        ],
      },
    );
    expect(receipt.status).toBe('failed');
    expect(receipt.gateBlocked).toBe(true);
    expect(receipt.executedCommands[0]?.outcome).toBe('fail');
  });

  test('returns unpriced (null) instead of faking $0.00 when pricing is unavailable or zero', () => {
    const unpricedDigest = buildReceiptFromAgent(
      makeAgent({
        completionDigest: {
          bullets: [],
          filesChanged: [],
          tokenUsage: {
            source: 'transcript',
            quality: 'unknown-pricing',
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
          },
        },
      }),
    );
    expect(unpricedDigest.actualCostUsd).toBeNull();

    const zeroLiveUsage = buildReceiptFromAgent(
      makeAgent({
        tokenUsage: {
          inputTokens: 5_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      }),
    );
    expect(zeroLiveUsage.actualCostUsd).toBeNull();
    expect(formatReceiptCost(null, 15).actualLabel).toBe('unpriced');
    expect(formatReceiptCost(11.46, 15)).toEqual({
      actualLabel: '$11.46',
      capLabel: '/ $15.00 cap',
      overCap: false,
    });
    expect(formatReceiptCost(18.04, 15).overCap).toBe(true);
    expect(formatReceiptCost(4.82, null).capLabel).toBe('· no cap');
  });
});

describe('CompletionReceiptCard', () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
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

  test('renders 4-row <details> receipt collapsed by default with zero OS emojis', () => {
    const receipt = buildReceiptFromAgent(
      makeAgent(),
      { prs: [makeOpenPr()] },
      {
        verificationCommands: [
          { command: 'pytest tests/test_train.py', exitCode: 0, summary: '66/66 passed' },
          { command: 'gpu-bench', exitCode: null, summary: 'NOT EXECUTED' },
        ],
        additions: 342,
        deletions: 91,
        capCostUsd: 15,
        unverifiedGaps: ['Agent claimed GPU parity without running GPU command.'],
      },
    );

    root = createRoot(container);
    act(() => {
      root!.render(
        <CompletionReceiptCard
          receipt={receipt}
          taskId="74ff605d-1234"
          openByDefault={false}
        />,
      );
    });

    const details = container.querySelector<HTMLDetailsElement>('[data-testid="completion-receipt-card"]')!;
    expect(details.open).toBe(false);
    expect(details.getAttribute('data-receipt-status')).toBe('unverified');
    expect(details.getAttribute('data-gate-blocked')).toBe('true');
    expect(container.querySelector('[data-testid="completion-receipt-status"]')?.textContent).toContain('Unverified · Gate Active');
    expect(container.querySelector('[data-testid="completion-receipt-cost"]')?.textContent).toContain('$11.46');
    expect(container.querySelector('[data-testid="completion-receipt-cost"]')?.textContent).toContain('/ $15.00 cap');

    expect(container.querySelector('[data-testid="receipt-row-goal"]')?.textContent).toContain('claimed · not proof');
    expect(container.querySelector('[data-testid="receipt-row-commands"]')?.textContent).toContain('exit 0');
    expect(container.querySelector('[data-testid="receipt-row-commands"]')?.textContent).toContain('missing');
    expect(container.querySelector('[data-testid="receipt-row-diffstat"]')?.textContent).toContain('+342');
    expect(container.querySelector('[data-testid="receipt-row-diffstat"]')?.textContent).toContain('-91');
    expect(container.querySelector('[data-testid="receipt-row-diffstat"]')?.textContent).toContain('across 2 files');
    expect(container.querySelector('[data-testid="receipt-row-diffstat"]')?.textContent).toContain('PR #1510');
    expect(container.querySelector('[data-testid="receipt-row-unverified"]')?.textContent).toContain('GPU parity');
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  test('Verify & Sign Off and Flag Hallucination record idempotent GuardedEvents and invoke callbacks', () => {
    const onVerify = vi.fn();
    const onRetry = vi.fn();
    const onFlagHallucination = vi.fn();
    const onOpenAuditLog = vi.fn();
    const receipt = buildReceiptFromAgent(makeAgent());

    root = createRoot(container);
    act(() => {
      root!.render(
        <CompletionReceiptCard
          receipt={receipt}
          taskId="task-verify-1"
          taskLabel="Wave 0 PPO"
          openByDefault
          onVerify={onVerify}
          onRetry={onRetry}
          onFlagHallucination={onFlagHallucination}
          onOpenAuditLog={onOpenAuditLog}
        />,
      );
    });

    const verifyBtn = container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-verify"]')!;
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-retry"]')!;
    const flagBtn = container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-flag"]')!;

    act(() => {
      verifyBtn.click();
      verifyBtn.click(); // duplicate click must stay idempotent in store
      retryBtn.click();
      flagBtn.click();
      flagBtn.click(); // duplicate click must stay idempotent in store
    });

    const events = useGuardedEventsStore.getState().events;
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.source === 'policy')).toBe(true);
    const verifyEvent = events.find((e) => e.details?.action === 'verify');
    const flagEvent = events.find((e) => e.details?.action === 'flag-hallucination');
    expect(verifyEvent?.details).toEqual({
      action: 'verify',
      taskId: 'task-verify-1',
      status: 'unverified',
    });
    expect(flagEvent?.details).toEqual({
      action: 'flag-hallucination',
      taskId: 'task-verify-1',
      status: 'unverified',
    });

    expect(onVerify).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onFlagHallucination).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="receipt-audit-recorded"]')?.textContent).toContain(flagEvent!.auditRef);

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="receipt-open-audit-log"]')!.click();
    });
    expect(onOpenAuditLog).toHaveBeenCalledWith(flagEvent!.auditRef);
  });

  test('CompletionReceiptSlot renders compact embeddable wrapper', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <CompletionReceiptSlot
          agent={makeAgent({ completionDigest: undefined })}
        />,
      );
    });

    const card = container.querySelector('[data-testid="completion-receipt-card"]')!;
    expect(card.classList.contains('receipt-card--compact')).toBe(true);
    expect(card.getAttribute('data-receipt-status')).toBe('missing-digest');
    expect(container.querySelector('[data-testid="completion-receipt-status"]')?.textContent).toContain('Missing digest · Gate Active');
  });

  test('downgrades merged PR failed receipt to amber and refuses non-http(s) prUrl anchors', () => {
    const receipt = buildReceiptFromAgent(
      makeAgent({
        completionDigest: {
          bullets: [],
          filesChanged: ['a.ts'],
          testSummary: '1 failed',
        },
      }),
      {
        prs: [
          {
            ref: { owner: 'kookr-ai', repo: 'kookr', number: 42, url: 'javascript:alert(1)' },
            status: 'merged',
            title: 'Merged PR',
            mergeable: 'UNKNOWN',
            checks: [],
            reviewDecision: null,
            reviewers: [],
            unresolvedThreads: 0,
          },
        ],
        issues: [],
      } as never,
    );

    root = createRoot(container);
    act(() => {
      root!.render(<CompletionReceiptCard receipt={receipt} taskId="t-merged-fail" openByDefault />);
    });

    const card = container.querySelector('[data-testid="completion-receipt-card"]')!;
    expect(card.classList.contains('receipt-card--failed')).toBe(false);
    expect(card.classList.contains('receipt-card--unverified')).toBe(true);
    expect(container.querySelector('[data-testid="completion-receipt-status"]')?.textContent).toContain('Failed · Post-Merge');
    expect(container.querySelector('a.receipt-pr-pill')).toBeNull();
  });

  test('humanizes evidenceSource, uses aria-disabled on missing-digest to block click/Enter/Space, and logs waived_unverified', () => {
    const onVerify = vi.fn();
    const onWaive = vi.fn();
    const receipt = buildReceiptFromAgent(makeAgent({ completionDigest: undefined }));

    root = createRoot(container);
    act(() => {
      root!.render(
        <CompletionReceiptCard
          receipt={receipt}
          taskId="task-missing-1"
          taskLabel="Missing digest run"
          openByDefault
          onVerify={onVerify}
          onWaive={onWaive}
        />,
      );
    });

    expect(container.textContent).toContain('No completion digest recorded');
    expect(container.textContent).not.toContain('digest-missing');
    expect(container.querySelector('[data-testid="receipt-verify-blocked-reason"]')?.textContent).toContain('Verify disabled');

    const verifyBtn = container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-verify"]')!;
    expect(verifyBtn.disabled).toBe(false);
    expect(verifyBtn.getAttribute('aria-disabled')).toBe('true');

    act(() => {
      verifyBtn.click();
      verifyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      verifyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(onVerify).not.toHaveBeenCalled();
    expect(useGuardedEventsStore.getState().events).toHaveLength(0);

    // Reason-logged Waive emits waived_unverified.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="receipt-action-waive"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="receipt-waive-reason-input"]')!;
    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-testid="receipt-waive-confirm"]')!;
    expect(confirmBtn.disabled).toBe(true);

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Historical pre-receipt run');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(confirmBtn.disabled).toBe(false);

    act(() => {
      confirmBtn.click();
    });
    expect(onWaive).toHaveBeenCalledWith('task-missing-1', receipt, 'Historical pre-receipt run');
    const waiveEvent = useGuardedEventsStore.getState().events.find((e) => e.details?.action === 'waived_unverified');
    expect(waiveEvent).toBeTruthy();
    expect(waiveEvent?.details?.reason).toBe('Historical pre-receipt run');
  });

  test('matches canonical owner/repo#number instead of prs[0] and warns on Receipt lineage mismatch', () => {
    const pr1478 = makeOpenPr({
      ref: {
        type: 'pr',
        owner: 'kookr-ai',
        repo: 'kookr',
        number: 1478,
        url: 'https://github.com/kookr-ai/kookr/pull/1478',
        detectedAt: new Date('2026-12-30T01:00:00.000Z'),
        detectedFrom: 'branch',
        taskId: 'task-multi',
      },
      title: 'Old PR',
    });
    const pr1585 = makeOpenPr({
      ref: {
        type: 'pr',
        owner: 'kookr-ai',
        repo: 'kookr',
        number: 1585,
        url: 'https://github.com/kookr-ai/kookr/pull/1585',
        detectedAt: new Date('2026-12-30T01:00:00.000Z'),
        detectedFrom: 'branch',
        taskId: 'task-multi',
      },
      title: 'Target PR',
    });

    const matched = buildReceiptFromAgent(
      makeAgent({ taskId: 'task-multi' }),
      { prs: [pr1478, pr1585] },
      { targetPr: pr1585 },
    );
    expect(matched.diffstat.prNumber).toBe(1585);
    expect(matched.diffstat.prOwner).toBe('kookr-ai');
    expect(matched.diffstat.prRepo).toBe('kookr');

    root = createRoot(container);
    act(() => {
      root!.render(
        <CompletionReceiptSlot
          agent={makeAgent({ taskId: 'task-mismatch' })}
          githubState={{ prs: [pr1478] }}
          expectedPr={pr1585}
          openByDefault
        />,
      );
    });
    expect(container.querySelector('[data-testid="receipt-lineage-mismatch"]')?.textContent).toContain('Receipt lineage mismatch');
    expect(container.querySelector('[data-testid="receipt-lineage-mismatch-message"]')?.textContent).toContain('#1478');
    expect(container.querySelector('[data-testid="receipt-lineage-mismatch-message"]')?.textContent).toContain('#1585');
  });
});
