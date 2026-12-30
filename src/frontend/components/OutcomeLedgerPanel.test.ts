// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { OutcomeLedgerPanel, buildOutcomeLedgerCsv } from './OutcomeLedgerPanel.js';
import type { OutcomeLedgerResponse } from '../../shared/contracts/outcome-ledger.js';

let root: Root | null;
let container: HTMLDivElement;

function fetchResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

function response(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'outcome-ledger.v1',
    generatedAt: '2026-05-21T12:00:00.000Z',
    window: {
      value: '7d',
      start: '2026-05-14T12:00:00.000Z',
      end: '2026-05-21T12:00:00.000Z',
    },
    scope: { kind: 'all' },
    readiness: 'blocked',
    summary: {
      taskCount: 7,
      terminalTaskCount: 4,
      completedTaskCount: 2,
      cancelledTaskCount: 1,
      terminatedTaskCount: 1,
      activeTaskCount: 0,
      completionRate: 0.5,
      prTaskCount: 3,
      verifiedTaskCount: 1,
      thumbsUp: 1,
      thumbsDown: 1,
      feedbackCoverage: 0.5,
      thumbsUpRate: 0.5,
      totalKnownCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    },
    launchSourceMix: {
      total: 7,
      counts: { manual: 4, scheduled: 2, parent: 0, unknown: 1 },
      shares: { manual: 4 / 7, scheduled: 2 / 7, parent: 0, unknown: 1 / 7 },
    },
    comparison: {
      available: true,
      previousWindow: {
        value: '7d',
        start: '2026-05-07T12:00:00.000Z',
        end: '2026-05-14T12:00:00.000Z',
      },
      previousTaskCount: 5,
      completionRate: { current: 0.5, previous: 0.75, delta: -0.25 },
      verificationCoverage: { current: 0.5, previous: 0.5, delta: 0 },
      thumbsUpRate: { current: 0.5, previous: null, delta: null },
      costCoverage: { current: 0.25, previous: 0.1, delta: 0.15 },
    },
    quality: {
      costKnownTasks: 1,
      zeroCostTasks: 1,
      missingCostTasks: 3,
      costCoverage: 0.25,
      durationKnownTasks: 4,
      durationCoverage: 1,
      digestKnownCompletedTasks: 1,
      digestCoverage: 0.5,
      verificationKnownCompletedTasks: 1,
      verificationCoverage: 0.5,
      interventionKnownTasks: 4,
      interventionCoverage: 1,
      invalidTimestampTasks: 0,
      noSessionTasks: 0,
    },
    byAgent: [{
      agentType: 'claude-code',
      taskCount: 8,
      completedTaskCount: 6,
      terminalTaskCount: 8,
      completionRate: 0.75,
      totalKnownCostUsd: 4.2,
      costCoverage: 0.5,
      medianDurationMs: 120_000,
      p95DurationMs: 600_000,
      thumbsUpRate: 0.8,
    }, {
      agentType: 'codex-cli',
      taskCount: 2,
      completedTaskCount: 2,
      terminalTaskCount: 2,
      completionRate: 1,
      totalKnownCostUsd: 0.5,
      costCoverage: 0.5,
      medianDurationMs: 30_000,
      p95DurationMs: 45_000,
      thumbsUpRate: 1,
    }],
    findings: [{
      kind: 'data_quality',
      severity: 'review',
      taskId: 'task-1',
      label: 'Cancelled after prompt',
      metric: 'cost',
      value: 0,
      message: 'A task with at least one session reports exactly $0 cost. Verify whether this is true zero work, cancelled work, or missing accounting.',
    }, {
      kind: 'data_quality',
      severity: 'review',
      taskId: 'task-2',
      label: 'Missing usage',
      metric: 'cost',
      value: null,
      message: 'Cost is unknown, not zero. Exclude this task from spend conclusions until token accounting is understood.',
    }],
    tasks: [{
      taskId: 'task-1',
      label: 'Cancelled after prompt',
      agentType: 'claude-code',
      status: 'cancelled',
      projectId: null,
      playbookId: null,
      startedAt: '2026-05-21T10:00:00.000Z',
      finishedAt: '2026-05-21T10:10:00.000Z',
      durationMs: 600_000,
      knownCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      interventionCount: 1,
      hasCompletionDigest: false,
      hasVerificationEvidence: false,
      prCount: 0,
      feedback: null,
      flags: ['zero_cost'],
    }],
    notes: ['Do not draw trend conclusions yet; data coverage or timestamp integrity is not strong enough.'],
    ...overrides,
  };
}

function flaggedTask(overrides: Record<string, unknown> = {}) {
  return { ...response().tasks[0], ...overrides };
}

function mount(props: React.ComponentProps<typeof OutcomeLedgerPanel> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
    root.render(React.createElement(OutcomeLedgerPanel, props));
  });
  return container;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse(response()))));
  // The panel now persists its window/scope in localStorage (issue #3144), and
  // jsdom's localStorage is shared across tests in this file — clear it so each
  // test starts from the panel defaults rather than a prior test's selection.
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  vi.restoreAllMocks();
});

describe('OutcomeLedgerPanel', () => {
  test('renders data-quality readiness and separates zero cost from unknown cost', async () => {
    const el = mount();

    await flush();

    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=7d', expect.any(Object));
    expect(el.textContent).toContain('Outcome Scoreboard');
    expect(el.textContent).toContain('blocked');
    expect(el.textContent).toContain('3 missing cost');
    expect(el.textContent).toContain('1 zero-cost');
    // Distinct fixture values (prTaskCount=3, taskCount=7) uniquely pin the
    // value and both detail operands so a wrong-field render can't pass.
    const prMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'PRs',
    );
    expect(prMetric).toBeTruthy();
    expect(prMetric?.querySelector('strong')?.textContent).toBe('3');
    expect(prMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('3/7');
    expect(el.textContent).toContain('Cost is unknown, not zero.');
    expect(el.textContent).toContain('Cancelled after prompt');
    expect(el.querySelector('.outcome-findings-list')?.tagName).toBe('UL');
    expect(el.querySelector('.outcome-finding')?.tagName).toBe('LI');
  });

  test('renders completion-digest coverage from quality.digestCoverage (issue #2755)', async () => {
    // Distinct digest values so a wrong-field render (e.g. reading the
    // like-shaped verification coverage instead) cannot pass: digest is 75%
    // (3/4) while verification stays 50% (1/4) with completedTaskCount=4.
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: { ...response().summary, completedTaskCount: 4 },
      quality: {
        ...response().quality,
        digestKnownCompletedTasks: 3,
        digestCoverage: 0.75,
        verificationKnownCompletedTasks: 1,
        verificationCoverage: 0.5,
      },
    }))));
    const el = mount();

    await flush();

    const metricFor = (label: string) => Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === label,
    );
    const digests = metricFor('digests');
    expect(digests).toBeTruthy();
    expect(digests?.querySelector('strong')?.textContent).toBe('75%');
    expect(digests?.querySelector('.outcome-metric-detail')?.textContent).toBe('3/4');
    // The neighbouring verification cell keeps its own, distinct figure.
    const verified = metricFor('verified');
    expect(verified?.querySelector('strong')?.textContent).toBe('50%');
    expect(verified?.querySelector('.outcome-metric-detail')?.textContent).toBe('1/4');
  });

  test('renders a null completion-digest coverage as unknown (issue #2755)', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      quality: { ...response().quality, digestKnownCompletedTasks: 0, digestCoverage: null },
    }))));
    const el = mount();

    await flush();

    const digests = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'digests',
    );
    expect(digests?.querySelector('strong')?.textContent).toBe('unknown');
  });

  test('feedback tile shows thumbs-down count and sample size alongside the rate (issue #3298)', async () => {
    // Distinct split so a rate-only render (80% with no n=) cannot pass, and so
    // a swapped up/down cannot hide behind the same total.
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        thumbsUp: 12,
        thumbsDown: 3,
        thumbsUpRate: 12 / 15,
        feedbackCoverage: 0.5,
      },
    }))));
    const el = mount();

    await flush();

    const feedback = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'feedback',
    );
    expect(feedback).toBeTruthy();
    expect(feedback?.querySelector('strong')?.textContent).toBe('80%');
    expect(feedback?.querySelector('.outcome-metric-detail')?.textContent)
      .toBe('12 up / 3 down · n=15 · 50% coverage');
    expect(el.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  test('feedback tile guards low-sample rates (n < 5) and never coerces unpriced/agy-cli/0-coverage cost to $0.00', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 4,
        thumbsUp: 2,
        thumbsDown: 1,
        thumbsUpRate: 2 / 3,
        feedbackCoverage: 0.75,
        totalKnownCostUsd: 0,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 0,
        zeroCostTasks: 0,
        missingCostTasks: 4,
        costCoverage: 0,
      },
      byAgent: [{
        agentType: 'agy-cli',
        taskCount: 3,
        completedTaskCount: 3,
        terminalTaskCount: 3,
        completionRate: 1,
        totalKnownCostUsd: 0,
        costCoverage: 0,
        medianDurationMs: 1000,
        p95DurationMs: 2000,
        thumbsUpRate: 1,
      }],
    }))));
    const el = mount();

    await flush();

    const metricFor = (label: string) => Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === label,
    );
    expect(metricFor('feedback')?.querySelector('strong')?.textContent).toBe('2/3 (low sample)');
    expect(metricFor('feedback')?.querySelector('.outcome-metric-detail')?.textContent)
      .toBe('2 up / 1 down · n=3 · 75% coverage');
    expect(metricFor('known cost')?.querySelector('strong')?.textContent).toBe('Unpriced (4 runs)');
    expect(metricFor('known cost')?.querySelector('strong')?.textContent).not.toBe('$0.00');
    expect(el.querySelector('.outcome-agent-table tbody tr')?.textContent).toContain('Unpriced (3 runs)');
    expect(el.querySelector('.outcome-agent-table thead')?.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(el.querySelector('.outcome-metrics-grid')?.getAttribute('data-metric-count')).toBe('9');
  });

  test('feedback tile with zero votes shows unknown, not a 100% rate (issue #3298)', async () => {
    // A transported 100% rate with n=0 would otherwise look like a strong
    // signal. The tile must refuse to headline a rate when there are no votes.
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        thumbsUp: 0,
        thumbsDown: 0,
        thumbsUpRate: 1,
        feedbackCoverage: null,
      },
    }))));
    const el = mount();

    await flush();

    const feedback = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'feedback',
    );
    expect(feedback?.querySelector('strong')?.textContent).toBe('unknown');
    expect(feedback?.textContent).not.toContain('NaN');
    expect(feedback?.querySelector('.outcome-metric-detail')?.textContent)
      .toBe('n=0 · unknown coverage');
  });

  test('a finding whose task is live opens that task by taskId, not label (issue #2783)', async () => {
    // Default fixture: task-1 ("Cancelled after prompt") and task-2 ("Missing
    // usage"). Only task-1 is live, so only its row is actionable, and it must
    // select by taskId — never the display label a historical row could share.
    const onOpenTask = vi.fn();
    const el = mount({ liveTaskIds: new Set(['task-1']), onOpenTask });

    await flush();

    const openButton = el.querySelector<HTMLButtonElement>('button.outcome-finding-open');
    expect(openButton).toBeTruthy();
    // Accessible name so keyboard/screen-reader users know what activating does.
    expect(openButton?.getAttribute('aria-label')).toBe('Open task Cancelled after prompt');
    // Exactly one openable row — the live one — even though two findings render.
    expect(el.querySelectorAll('button.outcome-finding-open').length).toBe(1);

    act(() => {
      openButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(onOpenTask).toHaveBeenCalledWith('task-1');
  });

  test('a finding with no live task stays a readable, non-actionable label (issue #2783)', async () => {
    // task-2 is not in the live set, so its row must render as plain text with no
    // button to activate — readable, but never selecting the wrong task.
    const onOpenTask = vi.fn();
    const el = mount({ liveTaskIds: new Set(['task-1']), onOpenTask });

    await flush();

    const taskCells = Array.from(el.querySelectorAll('.outcome-finding-task'));
    const missingUsageCell = taskCells.find((cell) => cell.textContent === 'Missing usage');
    expect(missingUsageCell).toBeTruthy();
    expect(missingUsageCell?.tagName).toBe('SPAN');
    // The historical row still reads its label; it just isn't a button.
    expect(el.textContent).toContain('Missing usage');
  });

  test('without onOpenTask wiring, no finding is openable (issue #2783)', async () => {
    // Even if every task were live, the panel must not fabricate an affordance
    // when the host provides no selection handler.
    const el = mount({ liveTaskIds: new Set(['task-1', 'task-2']) });

    await flush();

    expect(el.querySelector('button.outcome-finding-open')).toBeNull();
    // Labels still render as plain, readable text.
    expect(el.textContent).toContain('Cancelled after prompt');
  });

  test('with a handler but no live-id set, no finding is openable (issue #2783)', async () => {
    // The documented default: with onOpenTask wired but liveTaskIds omitted, the
    // `liveTaskIds?.has(...) ?? false` branch treats every task as not-live, so
    // nothing is openable rather than everything.
    const onOpenTask = vi.fn();
    const el = mount({ onOpenTask });

    await flush();

    expect(el.querySelector('button.outcome-finding-open')).toBeNull();
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Cancelled after prompt');
  });

  test('a live audit-row task opens that task by taskId, not label (issue #3345)', async () => {
    // Two flagged rows share a display name. Only `live-id` is still on the
    // dashboard, so only that row is a button, and the click must pass the
    // live taskId — never the shared label a historical row could collide on.
    const onOpenTask = vi.fn();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      tasks: [
        flaggedTask({ taskId: 'live-id', label: 'Shared name', flags: ['zero_cost'] }),
        flaggedTask({ taskId: 'hist-id', label: 'Shared name', flags: ['missing_cost'] }),
      ],
    }))));
    const el = mount({ liveTaskIds: new Set(['live-id']), onOpenTask });

    await flush();

    const labels = Array.from(el.querySelectorAll('.outcome-task-label'));
    expect(labels.map((node) => node.textContent)).toEqual(['Shared name', 'Shared name']);
    expect(labels.map((node) => node.tagName)).toEqual(['BUTTON', 'SPAN']);

    const openButton = el.querySelector<HTMLButtonElement>('button.outcome-task-open');
    expect(openButton).toBeTruthy();
    expect(openButton?.getAttribute('aria-label')).toBe('Open task Shared name');
    expect(el.querySelectorAll('button.outcome-task-open').length).toBe(1);

    act(() => {
      openButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(onOpenTask).toHaveBeenCalledWith('live-id');
  });

  test('a historical or unmatched audit row stays readable, non-actionable text (issue #3345)', async () => {
    const onOpenTask = vi.fn();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      tasks: [
        flaggedTask({ taskId: 'live-id', label: 'Live flagged', flags: ['zero_cost'] }),
        flaggedTask({ taskId: 'hist-id', label: 'Historical flagged', flags: ['missing_cost'] }),
      ],
    }))));
    const el = mount({ liveTaskIds: new Set(['live-id']), onOpenTask });

    await flush();

    const labels = Array.from(el.querySelectorAll('.outcome-task-label'));
    const historical = labels.find((cell) => cell.textContent === 'Historical flagged');
    expect(historical).toBeTruthy();
    expect(historical?.tagName).toBe('SPAN');
    expect(labels.filter((cell) => cell.tagName === 'BUTTON')).toHaveLength(1);
    expect(el.textContent).toContain('Historical flagged');
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  test('without onOpenTask wiring, no audit row is openable (issue #3345)', async () => {
    const el = mount({ liveTaskIds: new Set(['task-1']) });

    await flush();

    expect(el.querySelector('button.outcome-task-open')).toBeNull();
    expect(el.querySelector('.outcome-task-label')?.tagName).toBe('SPAN');
    expect(el.textContent).toContain('Cancelled after prompt');
  });

  test('with a handler but no live-id set, no audit row is openable (issue #3345)', async () => {
    const onOpenTask = vi.fn();
    const el = mount({ onOpenTask });

    await flush();

    expect(el.querySelector('button.outcome-task-open')).toBeNull();
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(el.querySelector('.outcome-task-label')?.tagName).toBe('SPAN');
  });

  test('opening a live audit row does not change finding-row open behavior (issue #3345)', async () => {
    // Default fixture: task-1 is both a finding and a flagged audit row.
    // Each control must stay independent and still select by its own taskId.
    const onOpenTask = vi.fn();
    const el = mount({ liveTaskIds: new Set(['task-1']), onOpenTask });

    await flush();

    const findingButton = el.querySelector<HTMLButtonElement>('button.outcome-finding-open');
    const auditButton = el.querySelector<HTMLButtonElement>('button.outcome-task-open');
    expect(findingButton).toBeTruthy();
    expect(auditButton).toBeTruthy();
    expect(el.querySelectorAll('button.outcome-finding-open').length).toBe(1);

    act(() => {
      findingButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenTask).toHaveBeenNthCalledWith(1, 'task-1');

    act(() => {
      auditButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenTask).toHaveBeenNthCalledWith(2, 'task-1');
    expect(onOpenTask).toHaveBeenCalledTimes(2);
  });

  test('renders the per-finding metric:value only when value is non-null', async () => {
    // Distinct metrics/values pin each formatting branch: a known numeric metric
    // (cost → $) with value 0, a known token metric (compact k-formatting), a
    // string value rendered verbatim, and a null value that must render no chip.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        findings: [{
          kind: 'data_quality',
          severity: 'review',
          taskId: 'task-cost0',
          label: 'Zero cost row',
          metric: 'cost',
          value: 0,
          message: 'A task with at least one session reports exactly $0 cost.',
        }, {
          kind: 'token_extreme',
          severity: 'review',
          taskId: 'task-tokens',
          label: 'Token outlier',
          metric: 'totalTokens',
          value: 42_000,
          message: 'Token count is far outside the observed distribution.',
        }, {
          kind: 'duration_extreme',
          severity: 'review',
          taskId: 'task-duration',
          label: 'Duration outlier',
          metric: 'durationMs',
          value: 3_600_000,
          message: 'Duration is far outside the observed distribution.',
        }, {
          kind: 'data_quality',
          severity: 'review',
          taskId: 'task-digest',
          label: 'Missing digest row',
          metric: 'digest',
          value: 'missing',
          message: 'Completed task has no completion digest.',
        }, {
          kind: 'data_quality',
          severity: 'review',
          taskId: 'task-null',
          label: 'Unknown cost row',
          metric: 'cost',
          value: null,
          message: 'Cost is unknown, not zero.',
        }],
      }))));
    const el = mount();

    await flush();

    // visibleFindings caps the list at 5, so the fixture stays at 5 to keep
    // every row (including the null-value row) rendered.
    const rows = Array.from(el.querySelectorAll('.outcome-finding'));
    expect(rows.length).toBe(5);
    const measureOf = (row: Element) => row.querySelector('.outcome-finding-measure')?.textContent;
    // Known numeric metric formatted with units, value 0 still shows (0 != null).
    // formatCost renders sub-cent values with 4 decimals, so $0 → $0.0000.
    expect(measureOf(rows[0])).toBe('cost: $0.0000');
    // Token count uses the compact k-formatter, not a raw locale integer.
    expect(measureOf(rows[1])).toBe('tokens: 42k');
    // Duration routes through formatMs (h/m/s), not a raw millisecond integer.
    expect(measureOf(rows[2])).toBe('duration: 1h 0m');
    // String value rendered verbatim under a humanized metric label.
    expect(measureOf(rows[3])).toBe('digest: missing');
    // Null value renders no chip at all — the row is otherwise unchanged.
    expect(rows[4].querySelector('.outcome-finding-measure')).toBeNull();
    expect(rows[4].textContent).toContain('Cost is unknown, not zero.');
    // A separating space keeps screen readers from concatenating the message
    // into the chip (e.g. "…$0 cost.cost: $0.0000").
    expect(rows[0].querySelector('.outcome-finding-text')?.textContent)
      .toContain('cost. cost: $0.0000');
  });

  test('formats a finding metric with no unit formatter as a locale integer', async () => {
    // The `default` branch of formatFindingValue: interventionCount has no unit
    // formatter, so it renders via toLocaleString under its humanized label.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        findings: [{
          kind: 'intervention_extreme',
          severity: 'review',
          taskId: 'task-interventions',
          label: 'Intervention outlier',
          metric: 'interventionCount',
          value: 1234,
          message: 'Intervention count is far outside the observed distribution.',
        }],
      }))));
    const el = mount();

    await flush();

    const measure = el.querySelector('.outcome-finding-measure')?.textContent;
    expect(measure).toBe(`interventions: ${(1234).toLocaleString()}`);
  });

  test('renders a token-volume tile from the summary input/output totals', async () => {
    // Distinct values pin the combined value and both detail operands so a
    // wrong-field render (or swapped in/out) can't pass.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              totalInputTokens: 8200,
              totalOutputTokens: 1300,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const tokenMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'tokens',
    );
    expect(tokenMetric).toBeTruthy();
    expect(tokenMetric?.querySelector('strong')?.textContent).toBe('9.5k');
    expect(tokenMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('8.2k in / 1.3k out');
  });

  test('compacts large token totals with the M / k formatter branches', async () => {
    // Exercises formatTokens's >=1M and >=10k rounding branches — the realistic
    // scoreboard case for aggregate token volume, distinct from the small-value
    // toFixed branch above.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              totalInputTokens: 1_200_000,
              totalOutputTokens: 350_000,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const tokenMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'tokens',
    );
    expect(tokenMetric?.querySelector('strong')?.textContent).toBe('1.6M');
    expect(tokenMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('1.2M in / 350k out');
  });

  test('renders a cost-per-completed tile from known cost and completed count (issue #3284)', async () => {
    // Distinct operands pin the ratio: $8.40 / 4 completed → $2.10. A wrong-field
    // render (taskCount, terminalTaskCount, or the lump-sum known-cost tile)
    // cannot produce both the headline and the "$8.40 / 4" detail.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              completedTaskCount: 4,
              terminalTaskCount: 6,
              completionRate: 4 / 6,
              totalKnownCostUsd: 8.4,
            },
            quality: {
              ...response().quality,
              costKnownTasks: 3,
              costCoverage: 0.5,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric).toBeTruthy();
    expect(yieldMetric?.querySelector('strong')?.textContent).toBe('$2.10');
    expect(yieldMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('$8.40 / 4');

    // Existing known-cost and completed tiles stay; this tile is additive.
    const knownCost = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'known cost',
    );
    expect(knownCost?.querySelector('strong')?.textContent).toBe('$8.40');
    const completed = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'completed',
    );
    expect(completed?.querySelector('.outcome-metric-detail')?.textContent).toBe('4/6');
  });

  test('renders a $0 yield when known cost is a real zero, not a missing total (issue #3284)', async () => {
    // costKnownTasks > 0 with a $0 sum is accounted zero-cost work (e.g. a
    // subscription agent). That is present, so the tile shows $0.00 — the
    // missing-total hide path is the sibling test with costKnownTasks === 0.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              completedTaskCount: 5,
              terminalTaskCount: 5,
              completionRate: 1,
              totalKnownCostUsd: 0,
            },
            quality: {
              ...response().quality,
              costKnownTasks: 5,
              zeroCostTasks: 5,
              missingCostTasks: 0,
              costCoverage: 1,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric?.querySelector('strong')?.textContent).toBe('$0.00');
    expect(yieldMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('$0.00 / 5');
  });

  test('omits the cost-per-completed tile when nothing finished (issue #3284)', async () => {
    // Known cost is present so a buggy "always divide" path would still render
    // $8.40 / 0 as $Infinity or $0 — both forbidden. The tile must disappear.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              completedTaskCount: 0,
              terminalTaskCount: 3,
              completionRate: 0,
              totalKnownCostUsd: 8.4,
            },
            quality: {
              ...response().quality,
              costKnownTasks: 3,
              costCoverage: 0.5,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric).toBeUndefined();
    expect(el.textContent).not.toContain('$ / completed');
    // The source tiles remain: lump-sum cost and the zero completed count.
    const knownCost = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'known cost',
    );
    expect(knownCost?.querySelector('strong')?.textContent).toBe('$8.40');
    const completed = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'completed',
    );
    expect(completed?.querySelector('.outcome-metric-detail')?.textContent).toBe('0/3');
  });

  test('omits the cost-per-completed tile when known cost is missing or non-finite (issue #3284)', async () => {
    // Missing (no known-cost tasks, total stays 0) must not render $0.00 as if
    // spend were known. NaN / Infinity must not leak "$NaN" / "$Infinity".
    const cases: { totalKnownCostUsd: number; costKnownTasks: number }[] = [
      { totalKnownCostUsd: 0, costKnownTasks: 0 },
      { totalKnownCostUsd: Number.NaN, costKnownTasks: 3 },
      { totalKnownCostUsd: Number.POSITIVE_INFINITY, costKnownTasks: 3 },
    ];
    for (const { totalKnownCostUsd, costKnownTasks } of cases) {
      vi.mocked(fetch).mockImplementation(() =>
        Promise.resolve(
          fetchResponse(
            response({
              summary: {
                ...response().summary,
                completedTaskCount: 4,
                terminalTaskCount: 4,
                completionRate: 1,
                totalKnownCostUsd,
              },
              quality: {
                ...response().quality,
                costKnownTasks,
                costCoverage: costKnownTasks > 0 ? 0.5 : 0,
              },
            }),
          ),
        ),
      );
      const el = mount();
      await flush();
      const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
        (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
      );
      expect(yieldMetric, `tile shown for cost=${String(totalKnownCostUsd)} knownTasks=${costKnownTasks}`).toBeUndefined();
      act(() => root?.unmount());
      root = null;
      container?.remove();
    }
  });

  test('renders the cancelled/terminated/active disposition split from the summary', async () => {
    // Distinct counts uniquely pin each field so a wrong-field render can't pass.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        fetchResponse(
          response({
            summary: {
              ...response().summary,
              cancelledTaskCount: 4,
              terminatedTaskCount: 5,
              activeTaskCount: 6,
            },
          }),
        ),
      ),
    );
    const el = mount();

    await flush();

    const strip = el.querySelector('.outcome-disposition-strip');
    expect(strip).toBeTruthy();
    expect(strip?.textContent).toContain('4 cancelled');
    expect(strip?.textContent).toContain('5 terminated');
    expect(strip?.textContent).toContain('6 active');
  });

  test('renders one per-agent row and guards low-sample completion rates', async () => {
    const el = mount();

    await flush();

    const table = el.querySelector('.outcome-agent-table');
    expect(table).toBeTruthy();
    const dataRows = table!.querySelectorAll('tbody tr');
    expect(dataRows.length).toBe(2);

    // Well-sampled agent: headline completion rate shown.
    expect(el.textContent).toContain('Claude Code');
    expect(el.textContent).toContain('75%');
    expect(el.textContent).toContain('$4.20');

    // Low-sample agent (2 terminal tasks < threshold): rate withheld, raw count shown.
    expect(el.textContent).toContain('Codex CLI');
    const lowSample = el.querySelector('.outcome-agent-lowsample');
    expect(lowSample).toBeTruthy();
    expect(lowSample!.textContent).toContain('low sample');
    // The misleading 100% completion rate must NOT be rendered for the low-sample agent.
    expect(lowSample!.textContent).not.toContain('%');
    expect(lowSample!.textContent).toContain('2/2');

    // The thumbs-up rate is guarded too: the low-sample agent's 1-of-1 "100%"
    // feedback must NOT leak through the last column.
    const rows = table!.querySelectorAll('tbody tr');
    const claudeThumbs = rows[0].querySelectorAll('td')[4];
    const codexThumbs = rows[1].querySelectorAll('td')[4];
    expect(claudeThumbs.textContent).toContain('80%'); // well-sampled: rate shown
    expect(codexThumbs.textContent).not.toContain('%'); // low-sample: withheld
  });

  test('applies the low-sample guard exactly at the MIN_AGENT_SAMPLE boundary', async () => {
    // terminalTaskCount 5 is the first value that clears the guard (strict <);
    // 4 must still be guarded. Pins the threshold against an off-by-one flip.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        byAgent: [{
          agentType: 'claude-code',
          taskCount: 5,
          completedTaskCount: 4,
          terminalTaskCount: 5,
          completionRate: 0.8,
          totalKnownCostUsd: 1,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
        }, {
          agentType: 'codex-cli',
          taskCount: 4,
          completedTaskCount: 4,
          terminalTaskCount: 4,
          completionRate: 1,
          totalKnownCostUsd: 1,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
        }],
      }))));
    const el = mount();

    await flush();

    const dataRows = el.querySelectorAll('.outcome-agent-table tbody tr');
    expect(dataRows.length).toBe(2);
    // Row 0 (5 terminal tasks) clears the guard: headline rate, no low-sample tag.
    expect(dataRows[0].querySelector('.outcome-agent-lowsample')).toBeNull();
    expect(dataRows[0].textContent).toContain('80%');
    // Row 1 (4 terminal tasks) is still guarded.
    expect(dataRows[1].querySelector('.outcome-agent-lowsample')).toBeTruthy();
    expect(dataRows[1].textContent).toContain('4/4');
  });

  test('omits the per-agent scoreboard when byAgent is empty', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({ byAgent: [] }))));
    const el = mount();

    await flush();

    expect(el.querySelector('.outcome-agent-table')).toBeNull();
  });

  test('breaks review flags down by finding category while keeping the total', async () => {
    // One finding of every kind (data_quality doubled) exercises the whole
    // FINDING_KIND_ORDER end to end: the breakdown must group by kind and emit
    // the full order (data quality → duration → cost → intervention → token)
    // regardless of the shuffled input order, while "review flags" still totals 6.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        findings: [{
          kind: 'token_extreme', severity: 'review', taskId: 'task-1',
          label: 'Token outlier', metric: 'totalTokens', value: 42_000, message: 'Token outlier.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-2',
          label: 'Zero cost', metric: 'cost', value: 0, message: 'Zero cost.',
        }, {
          kind: 'intervention_extreme', severity: 'review', taskId: 'task-3',
          label: 'Intervention outlier', metric: 'interventionCount', value: 40, message: 'Intervention outlier.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-4',
          label: 'Missing usage', metric: 'cost', value: null, message: 'Unknown cost.',
        }, {
          kind: 'cost_extreme', severity: 'review', taskId: 'task-5',
          label: 'Cost outlier', metric: 'knownCostUsd', value: 12, message: 'Cost outlier.',
        }, {
          kind: 'duration_extreme', severity: 'review', taskId: 'task-6',
          label: 'Duration outlier', metric: 'durationMs', value: 3_600_000, message: 'Duration outlier.',
        }],
      }))));
    const el = mount();

    await flush();

    // Total review-flag metric remains visible and correct.
    const flagsMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'review flags',
    );
    expect(flagsMetric?.querySelector('strong')?.textContent).toBe('6');

    // Breakdown lists one item per present kind, in the full FINDING_KIND_ORDER.
    const items = Array.from(el.querySelectorAll('.outcome-finding-breakdown-item'));
    expect(items.map((item) => item.querySelector('.outcome-finding-breakdown-label')?.textContent))
      .toEqual(['data quality', 'duration', 'cost', 'intervention', 'token']);
    expect(items.map((item) => item.querySelector('.outcome-finding-breakdown-count')?.textContent))
      .toEqual(['2', '1', '1', '1', '1']);

    // Labeled so a reader knows the counts are findings, not unique tasks.
    const list = el.querySelector('.outcome-finding-breakdown-list');
    expect(list?.getAttribute('aria-label')).toContain('findings, not tasks');
  });

  test('renders unrecognized finding kinds under their raw slug after known kinds', async () => {
    // Defensive coverage for a future backend kind not yet in FINDING_KIND_ORDER:
    // two off-contract kinds must render under their raw slug, sort AFTER every
    // known kind (POSITIVE_INFINITY rank), and break ties alphabetically by label.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        findings: [{
          // Cast through unknown: these kinds are intentionally off-contract.
          kind: 'future_kind_z', severity: 'review', taskId: 'task-z',
          label: 'Future Z', metric: 'x', value: 1, message: 'Future Z.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-known',
          label: 'Known', metric: 'cost', value: 0, message: 'Known.',
        }, {
          kind: 'future_kind_a', severity: 'review', taskId: 'task-a',
          label: 'Future A', metric: 'x', value: 1, message: 'Future A.',
        }] as unknown,
      }))));
    const el = mount();

    await flush();

    const items = Array.from(el.querySelectorAll('.outcome-finding-breakdown-item'));
    // Known kind first; the two unknowns follow, ordered by their raw-slug label.
    expect(items.map((item) => item.querySelector('.outcome-finding-breakdown-label')?.textContent))
      .toEqual(['data quality', 'future_kind_a', 'future_kind_z']);
    expect(items.map((item) => item.querySelector('.outcome-finding-breakdown-count')?.textContent))
      .toEqual(['1', '1', '1']);
  });

  test('counts findings, not tasks, including beyond the visible-row cap', async () => {
    // One task (task-multi) produces three findings of distinct kinds, plus three
    // data_quality findings on separate tasks — six findings across four tasks.
    // The visible list caps at five rows, so the breakdown total (6) proves it
    // counts every finding, not the capped list and not the four unique tasks.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({
        findings: [{
          kind: 'duration_extreme', severity: 'review', taskId: 'task-multi',
          label: 'Slow task', metric: 'durationMs', value: 3_600_000, message: 'Duration outlier.',
        }, {
          kind: 'cost_extreme', severity: 'review', taskId: 'task-multi',
          label: 'Slow task', metric: 'knownCostUsd', value: 9, message: 'Cost outlier.',
        }, {
          kind: 'token_extreme', severity: 'review', taskId: 'task-multi',
          label: 'Slow task', metric: 'totalTokens', value: 88_000, message: 'Token outlier.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-a',
          label: 'A', metric: 'cost', value: 0, message: 'Zero cost.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-b',
          label: 'B', metric: 'cost', value: 0, message: 'Zero cost.',
        }, {
          kind: 'data_quality', severity: 'review', taskId: 'task-c',
          label: 'C', metric: 'cost', value: 0, message: 'Zero cost.',
        }],
      }))));
    const el = mount();

    await flush();

    // Visible finding rows are capped at five, but the total counts all six.
    expect(el.querySelectorAll('.outcome-finding').length).toBe(5);
    const flagsMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'review flags',
    );
    expect(flagsMetric?.querySelector('strong')?.textContent).toBe('6');

    const countOf = (label: string) =>
      Array.from(el.querySelectorAll('.outcome-finding-breakdown-item'))
        .find((item) => item.querySelector('.outcome-finding-breakdown-label')?.textContent === label)
        ?.querySelector('.outcome-finding-breakdown-count')?.textContent;
    // task-multi alone contributes three of the four kinds; data quality counts
    // three findings across three tasks — the total (6) exceeds the 4 tasks.
    expect(countOf('data quality')).toBe('3');
    expect(countOf('duration')).toBe('1');
    expect(countOf('cost')).toBe('1');
    expect(countOf('token')).toBe('1');
    const total = Array.from(el.querySelectorAll('.outcome-finding-breakdown-count'))
      .reduce((sum, node) => sum + Number(node.textContent), 0);
    expect(total).toBe(6);
  });

  test('omits the category breakdown and keeps the empty state when there are no findings', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({ findings: [] }))));
    const el = mount();

    await flush();

    expect(el.querySelector('.outcome-finding-breakdown')).toBeNull();
    const flagsMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'review flags',
    );
    expect(flagsMetric?.querySelector('strong')?.textContent).toBe('0');
    expect(el.textContent).toContain('No data-quality findings in this window.');
  });

  test('refetches when the selected window changes', async () => {
    const el = mount();
    await flush();

    const select = el.querySelector<HTMLSelectElement>('.outcome-window-select');
    expect(select).toBeTruthy();
    await act(async () => {
      select!.value = '30d';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=30d', expect.any(Object));
  });

  test('offers All projects, Unassigned, and tracked-project options with friendly labels', async () => {
    const el = mount({
      projects: [
        { id: 'kookr-ai/kookr', label: 'Kookr' },
        // No friendly label available → raw ID is the safe fallback.
        { id: 'legacy-repo', label: 'legacy-repo' },
      ],
    });
    await flush();

    const select = el.querySelector<HTMLSelectElement>('.outcome-project-select');
    expect(select).toBeTruthy();
    const optionText = Array.from(select!.options).map((o) => o.textContent);
    expect(optionText).toEqual(['All projects', 'Unassigned', 'Kookr', 'legacy-repo']);
    // Default fetch stays byte-for-byte backward compatible (no scope params).
    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=7d', expect.any(Object));
  });

  test('refetches with an assigned scope when a tracked project is selected', async () => {
    const el = mount({ projects: [{ id: 'org/repo?x=1', label: 'Fancy' }] });
    await flush();

    const select = el.querySelector<HTMLSelectElement>('.outcome-project-select');
    await act(async () => {
      select!.value = 'assigned:org/repo?x=1';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // The project ID is URL-encoded so its `?`/`=` round-trip as data, not query
    // structure.
    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=7d&projectScope=assigned&projectId=org%2Frepo%3Fx%3D1',
      expect.any(Object),
    );
  });

  test('refetches with the unassigned scope', async () => {
    const el = mount();
    await flush();

    const select = el.querySelector<HTMLSelectElement>('.outcome-project-select');
    await act(async () => {
      select!.value = 'unassigned';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=7d&projectScope=unassigned',
      expect.any(Object),
    );
  });

  test('falls back to All projects when the selected project stops being tracked', async () => {
    const el = mount({ projects: [{ id: 'org/repo', label: 'Repo' }] });
    await flush();

    const select = () => el.querySelector<HTMLSelectElement>('.outcome-project-select')!;
    await act(async () => {
      select().value = 'assigned:org/repo';
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=7d&projectScope=assigned&projectId=org%2Frepo',
      expect.any(Object),
    );

    vi.mocked(fetch).mockClear();
    // The project disappears from the tracked list → panel reverts to all-projects.
    act(() => {
      root!.render(React.createElement(OutcomeLedgerPanel, { projects: [] }));
    });
    await flush();

    expect(select().value).toBe('all');
    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=7d', expect.any(Object));
  });

  test('renders directional deltas beside the compared metrics (issue #2784)', async () => {
    const el = mount();

    await flush();

    const metricFor = (label: string) => Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === label,
    );
    // completionRate delta -0.25 → down 25pp, red direction class.
    const completed = metricFor('completed');
    const completedDelta = completed?.querySelector('.outcome-delta');
    expect(completedDelta?.classList.contains('down')).toBe(true);
    expect(completedDelta?.textContent).toContain('25pp');
    expect(completedDelta?.getAttribute('aria-label')).toBe('down 25 percentage points vs previous 7d');
    // verificationCoverage delta 0 → flat direction, no false up/down.
    const verified = metricFor('verified')?.querySelector('.outcome-delta');
    expect(verified?.classList.contains('flat')).toBe(true);
    expect(verified?.getAttribute('aria-label')).toBe('no change vs previous 7d');
    // costCoverage is omitted from the currency `known cost` tile (never attach a pp badge to $).
    const costDelta = metricFor('known cost')?.querySelector('.outcome-delta');
    expect(costDelta).toBeNull();
    // role="img" must be present or the aria-label is dropped on a generic span.
    expect(completedDelta?.getAttribute('role')).toBe('img');
    // Fixture has costKnownTasks=1, costCoverage=0.25, completedTaskCount=2 so $/completed renders (10 tiles).
    expect(el.querySelector('.outcome-metrics-grid')?.getAttribute('data-metric-count')).toBe('10');
    // The comparison note explains the baseline.
    expect(el.querySelector('.outcome-comparison-note')?.textContent).toContain('vs previous 7d');
    expect(el.querySelector('.outcome-comparison-note')?.textContent).toContain('5 prior tasks');
  });

  test('labels deltas with the response window, not just 7d, and handles singular grammar (issue #2784)', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      window: { value: '30d', start: '2026-04-21T12:00:00.000Z', end: '2026-05-21T12:00:00.000Z' },
      comparison: {
        available: true,
        previousWindow: { value: '30d', start: '2026-03-22T12:00:00.000Z', end: '2026-04-21T12:00:00.000Z' },
        previousTaskCount: 1,
        completionRate: { current: 0.51, previous: 0.5, delta: 0.01 },
        verificationCoverage: { current: 0.5, previous: 0.5, delta: 0 },
        thumbsUpRate: { current: 0.5, previous: 0.5, delta: 0 },
        costCoverage: { current: 0.25, previous: 0.25, delta: 0 },
      },
    }))));
    const el = mount();

    await flush();

    const completed = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'completed',
    );
    // +0.01 → up 1pp, exercising both the 30d window noun and the singular
    // "percentage point" (not "points") branch.
    expect(completed?.querySelector('.outcome-delta')?.getAttribute('aria-label'))
      .toBe('up 1 percentage point vs previous 30d');
    // Singular "prior task" when previousTaskCount is 1.
    expect(el.querySelector('.outcome-comparison-note')?.textContent).toContain('vs previous 30d · 1 prior task');
  });

  test('renders a null metric delta as unavailable rather than a zero change (issue #2784)', async () => {
    const base = response();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: { ...base.summary, thumbsUp: 4, thumbsDown: 2, thumbsUpRate: 4 / 6 },
    }))));
    const el = mount();

    await flush();

    // thumbsUpRate delta is null in the fixture (no previous feedback votes).
    const feedback = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === 'feedback',
    );
    const delta = feedback?.querySelector('.outcome-delta');
    expect(delta?.classList.contains('unavailable')).toBe(true);
    expect(delta?.classList.contains('flat')).toBe(false);
    expect(delta?.textContent).toContain('—');
    expect(delta?.getAttribute('aria-label')).toBe('no comparable value in the previous 7d');
  });

  test('states why deltas are unavailable when the comparison is off (issue #2784)', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      comparison: { available: false, reason: 'all_time_window' },
    }))));
    const el = mount();

    await flush();

    expect(el.querySelector('.outcome-comparison-note.unavailable')?.textContent)
      .toContain('All-time has no preceding window');
    // With no comparison, no per-metric delta badges render at all.
    expect(el.querySelector('.outcome-delta')).toBeNull();
  });

  test('states the everyday sparse case when the previous window has no tasks (issue #2784)', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      comparison: { available: false, reason: 'no_previous_data' },
    }))));
    const el = mount();

    await flush();

    expect(el.querySelector('.outcome-comparison-note.unavailable')?.textContent)
      .toContain('No tasks in the previous 7d');
    expect(el.querySelector('.outcome-delta')).toBeNull();
  });

  test('renders an error for invalid response payloads', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse({ schemaVersion: 'wrong' })));
    const el = mount();

    await flush();

    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('rejects an otherwise-valid response that is missing the launch-source mix', async () => {
    // A response with the right schemaVersion but no launchSourceMix must fail
    // the type guard rather than reach the panel and throw on mix.counts.
    const { launchSourceMix: _dropped, ...withoutMix } = response();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(withoutMix)));
    const el = mount();

    await flush();

    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('rejects an otherwise-valid response that is missing the comparison (issue #2784)', async () => {
    // Without comparison the panel would throw reading comparison.available, so
    // the type guard must reject the payload up front.
    const { comparison: _dropped, ...withoutComparison } = response();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(withoutComparison)));
    const el = mount();

    await flush();

    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  // ---------- CSV export (#3000) ------------------------------------------------

  /**
   * Click Export CSV and capture the serialised blob. Stubs URL.createObjectURL
   * (unimplemented in jsdom) so the download path runs without a real
   * navigation. `csv`/`lines` come from `blob.text()`, which per spec strips the
   * leading BOM; assert the BOM via `bytes` (raw, un-decoded).
   */
  async function clickExportAndRead(
    el: HTMLElement,
  ): Promise<{ csv: string; lines: string[]; bytes: Uint8Array; filename: string }> {
    const blobs: Blob[] = [];
    let filename = '';
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => { blobs.push(b); return 'blob:mock'; }) as typeof URL.createObjectURL;
    // Leave a no-op revoke in place: the download path revokes on a deferred
    // timer that may fire after this helper returns.
    URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      filename = this.download;
    });
    const btn = el.querySelector('.outcome-export-btn') as HTMLButtonElement;
    act(() => btn.click());
    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    const blob = blobs[0];
    const csv = blob ? await blob.text() : '';
    const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array();
    return { csv, lines: csv.split('\r\n'), bytes, filename };
  }

  test('Export CSV button is disabled before data loads and enabled once it does', async () => {
    // A fetch that never resolves keeps the panel in the pre-data state.
    vi.mocked(fetch).mockImplementation(() => new Promise<Response>(() => undefined));
    const el = mount();
    await flush();
    const btn = el.querySelector('.outcome-export-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(true);

    // A second panel whose fetch resolves flips the button to enabled.
    act(() => root?.unmount());
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response())));
    const el2 = mount();
    await flush();
    expect((el2.querySelector('.outcome-export-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  test('Export CSV downloads the summary, per-agent rows, and flagged task-audit rows', async () => {
    // Give digest coverage a value distinct from its like-shaped sibling
    // verification coverage (0.5), so the CSV digest assertion below would fail
    // if the export row were mis-wired to source verificationCoverage instead.
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      quality: { ...response().quality, digestCoverage: 0.75 },
    }))));
    const el = mount();
    await flush();

    const { bytes, lines, filename } = await clickExportAndRead(el);
    // Excel-safe: the file's raw bytes lead with a UTF-8 BOM (EF BB BF).
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF]);

    // Self-describing preamble drawn from the response's own window/scope.
    expect(lines).toContain('Window,7d');
    expect(lines).toContain('Project scope,all projects');
    expect(lines).toContain('Readiness,blocked');

    // Summary section: counts as bare numbers, rates as 0..1 fractions.
    expect(lines).toContain('Summary');
    expect(lines).toContain('Metric,Value');
    expect(lines).toContain('Tasks,7');
    expect(lines).toContain('Completion rate,0.5000');
    expect(lines).toContain('PR tasks,3');
    // Digest coverage (#2755) rides the same summary section as its sibling
    // verification coverage, as the 0..1 fraction the grid derives its % from.
    // The two carry distinct fixture values (0.7500 vs 0.5000), so a swap
    // between the like-shaped fields would fail one of these assertions.
    expect(lines).toContain('Verification coverage,0.5000');
    expect(lines).toContain('Digest coverage,0.7500');
    expect(lines).toContain('Review flags,2');

    // Per-agent section: full row for each agent, headed and complete.
    expect(lines).toContain('By agent');
    expect(lines).toContain('Agent,Tasks,Completed,Terminal,Completion rate,Known cost (USD),Cost coverage,Median duration (ms),p95 duration (ms),Thumbs-up rate');
    expect(lines).toContain('Claude Code,8,6,8,0.7500,4.2000,0.5000,120000,600000,0.8000');
    expect(lines).toContain('Codex CLI,2,2,2,1.0000,0.5000,0.5000,30000,45000,1.0000');

    // Task-audit section: the single flagged fixture row with its flags.
    expect(lines).toContain('Task audit');
    expect(lines).toContain('Task,Agent,Status,Started,Duration (ms),Known cost (USD),Feedback,Flags');
    expect(lines).toContain('Cancelled after prompt,Claude Code,cancelled,2026-05-21T10:00:00.000Z,600000,0.0000,,zero_cost');

    expect(filename).toMatch(/^kookr-outcome-scoreboard-7d-all-.*\.csv$/);
  });

  test('Task audit exports every flagged row, not just the five shown on screen', async () => {
    // Seven flagged tasks: the on-screen "Rows to inspect first" list caps at 5,
    // but the export must carry all seven so offline triage sees the full set.
    const tasks = Array.from({ length: 7 }, (_, i) => ({
      taskId: `task-${i}`,
      label: `Flagged ${i}`,
      agentType: 'claude-code',
      status: 'cancelled',
      launchSource: 'manual',
      projectId: null,
      playbookId: null,
      startedAt: '2026-05-21T10:00:00.000Z',
      finishedAt: '2026-05-21T10:10:00.000Z',
      durationMs: 600_000,
      knownCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      interventionCount: 1,
      hasCompletionDigest: false,
      hasVerificationEvidence: false,
      prCount: 0,
      feedback: null,
      flags: ['zero_cost'],
    }));
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({ tasks }))));
    const el = mount();
    await flush();

    // On screen: capped at 5 rows.
    expect(el.querySelectorAll('.outcome-task-row').length).toBe(5);

    const { lines } = await clickExportAndRead(el);
    const auditRows = lines.filter((l) => l.startsWith('Flagged '));
    expect(auditRows).toHaveLength(7);
  });

  test('Task audit omits tasks that carry no flags', async () => {
    const tasks = [{
      taskId: 'clean', label: 'Clean task', agentType: 'claude-code', status: 'completed',
      launchSource: 'manual', projectId: null, playbookId: null,
      startedAt: '2026-05-21T10:00:00.000Z', finishedAt: '2026-05-21T10:10:00.000Z',
      durationMs: 1000, knownCostUsd: 1, inputTokens: 0, outputTokens: 0,
      interventionCount: 0, hasCompletionDigest: true, hasVerificationEvidence: true,
      prCount: 1, feedback: 'up', flags: [] as string[],
    }];
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({ tasks }))));
    const el = mount();
    await flush();

    const { lines } = await clickExportAndRead(el);
    expect(lines).toContain('Task audit');
    // Header present, but no row for the unflagged task.
    expect(lines.some((l) => l.startsWith('Clean task,'))).toBe(false);
  });

  test('unknown (null) rates and durations export as empty cells, never a zero', () => {
    const data = response({
      summary: { ...response().summary, completionRate: null, thumbsUpRate: null, feedbackCoverage: null },
      quality: { ...response().quality, costCoverage: null, verificationCoverage: null },
      byAgent: [{
        agentType: 'claude-code', taskCount: 3, completedTaskCount: 1, terminalTaskCount: 3,
        completionRate: null, totalKnownCostUsd: 0, costCoverage: null,
        medianDurationMs: null, p95DurationMs: null, thumbsUpRate: null,
      }],
    }) as unknown as OutcomeLedgerResponse;
    const csv = buildOutcomeLedgerCsv(data);
    expect(csv).toContain('Completion rate,\r\n');
    expect(csv).toContain('Cost coverage,\r\n');
    // Agent row: null rate/coverage/durations all render as empty cells.
    expect(csv).toContain('Claude Code,3,1,3,,0.0000,,,,\r\n');
  });

  test('the export labels the preamble from an assigned project scope', () => {
    const data = response({
      window: { value: '30d', start: '2026-04-21T12:00:00.000Z', end: '2026-05-21T12:00:00.000Z' },
      scope: { kind: 'assigned', projectId: 'kookr-ai/kookr' },
    }) as unknown as OutcomeLedgerResponse;
    const csv = buildOutcomeLedgerCsv(data);
    expect(csv).toContain('Window,30d');
    expect(csv).toContain('Project scope,kookr-ai/kookr');
  });

  test('the export preamble and slug describe the unassigned scope', () => {
    const data = response({ scope: { kind: 'unassigned' } }) as unknown as OutcomeLedgerResponse;
    expect(buildOutcomeLedgerCsv(data)).toContain('Project scope,unassigned');
  });

  test('the filename sanitises a slashed assigned project id and stamps the window/scope', async () => {
    // The assigned-scope slug replaces every non-filename-safe run (the `/`) with a
    // single dash, so `kookr-ai/kookr` becomes `kookr-ai-kookr` — verified through
    // the real click path, the only place outcomeCsvFilename runs.
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      window: { value: '30d', start: '2026-04-21T12:00:00.000Z', end: '2026-05-21T12:00:00.000Z' },
      scope: { kind: 'assigned', projectId: 'kookr-ai/kookr' },
    }))));
    const el = mount();
    await flush();
    const { filename } = await clickExportAndRead(el);
    expect(filename).toMatch(/^kookr-outcome-scoreboard-30d-kookr-ai-kookr-.*\.csv$/);
  });

  test('the filename slug is the bare scope kind for the unassigned scope', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({ scope: { kind: 'unassigned' } }))));
    const el = mount();
    await flush();
    const { filename } = await clickExportAndRead(el);
    expect(filename).toMatch(/^kookr-outcome-scoreboard-7d-unassigned-.*\.csv$/);
  });

  test('buildOutcomeLedgerCsv escapes commas and quotes in free-text fields', () => {
    const tasks = [{
      taskId: 't', label: 'Report, "weekly"', agentType: 'claude-code', status: 'cancelled',
      launchSource: 'manual', projectId: null, playbookId: null,
      startedAt: '2026-05-21T10:00:00.000Z', finishedAt: null,
      durationMs: 1000, knownCostUsd: 0, inputTokens: 0, outputTokens: 0,
      interventionCount: 0, hasCompletionDigest: false, hasVerificationEvidence: false,
      prCount: 0, feedback: null, flags: ['zero_cost'],
    }];
    const csv = buildOutcomeLedgerCsv(response({ tasks }) as unknown as OutcomeLedgerResponse);
    // Comma + quote force quoting; inner quotes are doubled.
    expect(csv).toContain('"Report, ""weekly""",Claude Code,cancelled');
  });

  test('buildOutcomeLedgerCsv neutralizes every leading formula character in a task label', () => {
    // The escaper is a local copy of CostComparison's, so it gets the same
    // four-leader coverage: each forces an apostrophe prefix so spreadsheets treat
    // the label as text. The label is the row's first cell, so the escaped value is
    // line-leading (preceded by the row separator, not a comma).
    for (const lead of ['=SUM(A1)', '+1', '-1', '@ref']) {
      const tasks = [{
        taskId: 't', label: lead, agentType: 'claude-code', status: 'cancelled',
        launchSource: 'manual', projectId: null, playbookId: null,
        startedAt: '2026-05-21T10:00:00.000Z', finishedAt: null,
        durationMs: 1000, knownCostUsd: 0, inputTokens: 0, outputTokens: 0,
        interventionCount: 0, hasCompletionDigest: false, hasVerificationEvidence: false,
        prCount: 0, feedback: null, flags: ['zero_cost'],
      }];
      const csv = buildOutcomeLedgerCsv(response({ tasks }) as unknown as OutcomeLedgerResponse);
      expect(csv).toContain(`\r\n'${lead},Claude Code,`);
    }
  });

  test('a multi-flag task-audit row space-joins its flags', () => {
    const tasks = [{
      taskId: 't', label: 'Two flags', agentType: 'claude-code', status: 'cancelled',
      launchSource: 'manual', projectId: null, playbookId: null,
      startedAt: '2026-05-21T10:00:00.000Z', finishedAt: null,
      durationMs: 1000, knownCostUsd: 0, inputTokens: 0, outputTokens: 0,
      interventionCount: 0, hasCompletionDigest: false, hasVerificationEvidence: false,
      prCount: 0, feedback: 'down', flags: ['zero_cost', 'missing_verification'],
    }];
    const csv = buildOutcomeLedgerCsv(response({ tasks }) as unknown as OutcomeLedgerResponse);
    // Space-joined (not comma) so the flags stay a single unquoted CSV cell.
    expect(csv).toContain('Two flags,Claude Code,cancelled,2026-05-21T10:00:00.000Z,1000,0.0000,down,zero_cost missing_verification');
  });

  test('rejects an otherwise-valid response whose byAgent is not an array (#3000)', async () => {
    // byAgent is read only by the export, so the validator must reject a missing/
    // malformed one up front — otherwise the panel renders and Export throws.
    const { byAgent: _dropped, ...withoutByAgent } = response();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(withoutByAgent)));
    const el = mount();
    await flush();
    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('rejects an otherwise-valid response that is missing the project scope (#3000)', async () => {
    const { scope: _dropped, ...withoutScope } = response();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(withoutScope)));
    const el = mount();
    await flush();
    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('rejects an assigned scope that carries no projectId (#3000)', async () => {
    // The export reads scope.projectId for an assigned scope, so a scope missing
    // it must fail validation up front rather than throw on Export click.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({ scope: { kind: 'assigned' } }))));
    const el = mount();
    await flush();
    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('rejects a scope with an unrecognized kind (#3000)', async () => {
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(fetchResponse(response({ scope: { kind: 'everything' } }))));
    const el = mount();
    await flush();
    expect(el.textContent).toContain('Failed to load outcome ledger: invalid outcome ledger response');
  });

  test('restores a persisted window and project scope on mount (issue #3144)', async () => {
    localStorage.setItem(
      'kookr:outcomeScoreboardPrefs',
      JSON.stringify({ window: '30d', project: 'assigned:org/repo' }),
    );

    const el = mount({ projects: [{ id: 'org/repo', label: 'Repo' }] });
    await flush();

    expect(el.querySelector<HTMLSelectElement>('.outcome-window-select')!.value).toBe('30d');
    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('assigned:org/repo');
    // The restored scope drives the initial fetch, not the '7d / all' defaults.
    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=30d&projectScope=assigned&projectId=org%2Frepo',
      expect.any(Object),
    );
  });

  test('persists the selected window across a fresh mount (issue #3144)', async () => {
    const first = mount();
    await flush();
    await act(async () => {
      const select = first.querySelector<HTMLSelectElement>('.outcome-window-select')!;
      select.value = '24h';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // A brand-new panel (simulating a reload) reads the stored selection.
    act(() => root!.unmount());
    const second = mount();
    await flush();

    expect(second.querySelector<HTMLSelectElement>('.outcome-window-select')!.value).toBe('24h');
  });

  test('persists the selected project scope across a fresh mount (issue #3144)', async () => {
    const first = mount({ projects: [{ id: 'org/repo', label: 'Repo' }] });
    await flush();
    await act(async () => {
      const select = first.querySelector<HTMLSelectElement>('.outcome-project-select')!;
      select.value = 'assigned:org/repo';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // A brand-new panel (simulating a reload) restores the chosen scope and
    // fetches with it, provided the project is still tracked.
    act(() => root!.unmount());
    const second = mount({ projects: [{ id: 'org/repo', label: 'Repo' }] });
    await flush();

    expect(second.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('assigned:org/repo');
    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=7d&projectScope=assigned&projectId=org%2Frepo',
      expect.any(Object),
    );
  });

  test('recovers the saved scope when the project loads into the same panel (issue #3144)', async () => {
    localStorage.setItem(
      'kookr:outcomeScoreboardPrefs',
      JSON.stringify({ window: '7d', project: 'assigned:org/repo' }),
    );

    // The panel mounts before the project list has loaded (projects still empty).
    // The saved project is not yet selectable, so the effective scope falls back
    // to All projects — but the preference is untouched in storage.
    const el = mount({ projects: [] });
    await flush();
    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('all');
    expect(JSON.parse(localStorage.getItem('kookr:outcomeScoreboardPrefs')!)).toEqual({
      window: '7d',
      project: 'assigned:org/repo',
    });

    // The project snapshot then arrives on the SAME mounted panel (no reload).
    // The effective scope must recover to the saved project and re-query it.
    await act(async () => {
      root!.render(React.createElement(OutcomeLedgerPanel, { projects: [{ id: 'org/repo', label: 'Repo' }] }));
    });
    await flush();

    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('assigned:org/repo');
    expect(fetch).toHaveBeenCalledWith(
      '/api/outcome-ledger?window=7d&projectScope=assigned&projectId=org%2Frepo',
      expect.any(Object),
    );
  });

  test('changing the window while a saved project is not yet loaded keeps that project (issue #3144)', async () => {
    localStorage.setItem(
      'kookr:outcomeScoreboardPrefs',
      JSON.stringify({ window: '7d', project: 'assigned:org/repo' }),
    );

    // Project list not loaded yet → effective scope shows All projects.
    const el = mount({ projects: [] });
    await flush();
    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('all');

    // The operator changes only the window. The write must preserve the PREFERRED
    // project, not the All-projects fallback currently on screen.
    await act(async () => {
      const select = el.querySelector<HTMLSelectElement>('.outcome-window-select')!;
      select.value = '30d';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(JSON.parse(localStorage.getItem('kookr:outcomeScoreboardPrefs')!)).toEqual({
      window: '30d',
      project: 'assigned:org/repo',
    });

    // A fresh reload with the project present restores both the window and scope.
    act(() => root!.unmount());
    const second = mount({ projects: [{ id: 'org/repo', label: 'Repo' }] });
    await flush();
    expect(second.querySelector<HTMLSelectElement>('.outcome-window-select')!.value).toBe('30d');
    expect(second.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('assigned:org/repo');
  });

  test('a saved project that is no longer tracked falls back to All projects (issue #3144)', async () => {
    localStorage.setItem(
      'kookr:outcomeScoreboardPrefs',
      JSON.stringify({ window: '7d', project: 'assigned:gone/repo' }),
    );

    // The saved project is absent from the loaded tracked list → the existing
    // reset guard falls the selection back to All projects.
    const el = mount({ projects: [{ id: 'other/repo', label: 'Other' }] });
    await flush();

    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('all');
    // The settled selection queries All projects, not the gone scope.
    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=7d', expect.any(Object));
  });

  test('falls back to defaults for a malformed stored value without crashing (issue #3144)', async () => {
    localStorage.setItem('kookr:outcomeScoreboardPrefs', 'not-json{');

    const el = mount();
    await flush();

    expect(el.querySelector<HTMLSelectElement>('.outcome-window-select')!.value).toBe('7d');
    expect(el.querySelector<HTMLSelectElement>('.outcome-project-select')!.value).toBe('all');
    expect(fetch).toHaveBeenCalledWith('/api/outcome-ledger?window=7d', expect.any(Object));
  });

  test('excludes unpriced AGY and Grok completions from $/completed and formats grok-build as Unpriced', async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 192,
        terminalTaskCount: 189,
        completedTaskCount: 186,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 192,
        costCoverage: 1,
      },
      byAgent: [{
        agentType: 'claude-code',
        taskCount: 23,
        completedTaskCount: 17,
        terminalTaskCount: 20,
        completionRate: 17 / 20,
        totalKnownCostUsd: 311.65,
        costCoverage: 1,
        medianDurationMs: 60_000,
        p95DurationMs: 120_000,
        thumbsUpRate: 0.8,
        falseCompletionReverts: 0,
      }, {
        agentType: 'agy-cli',
        taskCount: 165,
        completedTaskCount: 165,
        terminalTaskCount: 165,
        completionRate: 1,
        totalKnownCostUsd: 0,
        costCoverage: 1,
        medianDurationMs: 30_000,
        p95DurationMs: 45_000,
        thumbsUpRate: null,
        falseCompletionReverts: 0,
      }, {
        agentType: 'grok-build',
        taskCount: 4,
        completedTaskCount: 4,
        terminalTaskCount: 4,
        completionRate: 1,
        totalKnownCostUsd: 0,
        costCoverage: 1,
        medianDurationMs: 20_000,
        p95DurationMs: 35_000,
        thumbsUpRate: null,
        falseCompletionReverts: 0,
      }],
    }))));
    const el = mount();

    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric?.querySelector('strong')?.textContent).toBe('$18.33');
    expect(yieldMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('$311.65 / 17');

    const rows = Array.from(el.querySelectorAll('.outcome-agent-table tbody tr'));
    const agyRow = rows.find((row) => row.textContent?.includes('Antigravity CLI'));
    const grokRow = rows.find((row) => row.textContent?.includes('Grok Build'));
    expect(agyRow?.textContent).toContain('Unpriced (165 runs)');
    expect(grokRow?.textContent).toContain('Unpriced (4 runs)');
  });

  test('derives $/completed from complete tasks list and hides it when only honest-zero agents completed', async () => {
    const tasks = [
      flaggedTask({ taskId: 'c-1', agentType: 'claude-code', status: 'completed', knownCostUsd: 20, flags: [] }),
      flaggedTask({ taskId: 'c-2', agentType: 'claude-code', status: 'completed', knownCostUsd: 30, flags: [] }),
      flaggedTask({ taskId: 'a-1', agentType: 'agy-cli', status: 'completed', knownCostUsd: 0, flags: [] }),
      flaggedTask({ taskId: 'g-1', agentType: 'grok-build', status: 'completed', knownCostUsd: 0, flags: [] }),
    ];
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 4,
        terminalTaskCount: 4,
        completedTaskCount: 4,
        totalKnownCostUsd: 50,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 4,
        costCoverage: 1,
      },
      byAgent: [],
      tasks,
    }))));
    const el = mount();
    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric?.querySelector('strong')?.textContent).toBe('$25.00');
    expect(yieldMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('$50.00 / 2');

    act(() => root?.unmount());
    root = null;
    container?.remove();

    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 2,
        terminalTaskCount: 2,
        completedTaskCount: 2,
        totalKnownCostUsd: 0,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 2,
        costCoverage: 1,
      },
      byAgent: [],
      tasks: [
        flaggedTask({ taskId: 'a-only', agentType: 'agy-cli', status: 'completed', knownCostUsd: 0, flags: [] }),
        flaggedTask({ taskId: 'g-only', agentType: 'grok-build', status: 'completed', knownCostUsd: 0, flags: [] }),
      ],
    }))));
    const el2 = mount();
    await flush();

    const hiddenYield = Array.from(el2.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(hiddenYield).toBeUndefined();
  });

  test('excludes unpriced billed-agent runs in both complete tasks and byAgent paths', async () => {
    const tasks = [
      ...Array.from({ length: 17 }, (_, i) => flaggedTask({
        taskId: `c-priced-${i}`,
        agentType: 'claude-code',
        status: 'completed',
        knownCostUsd: 311.65 / 17,
        flags: [],
      })),
      ...Array.from({ length: 3 }, (_, i) => flaggedTask({
        taskId: `c-miss-${i}`,
        agentType: 'claude-code',
        status: 'completed',
        knownCostUsd: null,
        flags: ['missing_cost'],
      })),
      flaggedTask({ taskId: 'a-1', agentType: 'agy-cli', status: 'completed', knownCostUsd: 0, flags: [] }),
    ];
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 21,
        terminalTaskCount: 21,
        completedTaskCount: 21,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 18,
        missingCostTasks: 3,
        costCoverage: 18 / 21,
      },
      byAgent: [],
      tasks,
    }))));
    const el = mount();
    await flush();

    const yieldMetric = Array.from(el.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(yieldMetric?.querySelector('strong')?.textContent).toBe('$18.33');
    expect(yieldMetric?.querySelector('.outcome-metric-detail')?.textContent).toBe('$311.65 / 17');

    act(() => root?.unmount());
    root = null;
    container?.remove();

    vi.mocked(fetch).mockImplementation(() => Promise.resolve(fetchResponse(response({
      summary: {
        ...response().summary,
        taskCount: 30,
        terminalTaskCount: 30,
        completedTaskCount: 30,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...response().quality,
        costKnownTasks: 17,
        missingCostTasks: 13,
        costCoverage: 17 / 30,
      },
      byAgent: [
        {
          agentType: 'claude-code',
          taskCount: 20,
          completedTaskCount: 20,
          terminalTaskCount: 20,
          completionRate: 1,
          totalKnownCostUsd: 311.65,
          costCoverage: 0.85,
          medianDurationMs: 60_000,
          p95DurationMs: 120_000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'codex-cli',
          taskCount: 10,
          completedTaskCount: 10,
          terminalTaskCount: 10,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 0,
          medianDurationMs: 60_000,
          p95DurationMs: 120_000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
      tasks: [],
    }))));
    const el2 = mount();
    await flush();

    const byAgentYield = Array.from(el2.querySelectorAll('.outcome-metric')).find(
      (metric) => metric.querySelector('.outcome-metric-label')?.textContent === '$ / completed',
    );
    expect(byAgentYield?.querySelector('strong')?.textContent).toBe('$18.33');
    expect(byAgentYield?.querySelector('.outcome-metric-detail')?.textContent).toBe('$311.65 / 17');
  });
});
