// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CostComparisonResponse } from '../../../shared/contracts/cost-comparison.js';
import type { OutcomeLedgerResponse } from '../../../shared/contracts/outcome-ledger.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { useKookrStore } from '../../store/useStore.js';
import { InsightsView } from './InsightsView.js';

function response(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

const SAMPLE_LEDGER: OutcomeLedgerResponse = {
  schemaVersion: 'outcome-ledger.v1',
  generatedAt: '2026-12-30T01:56:00.000Z',
  window: { value: '7d', start: '2026-12-23T01:56:00.000Z', end: '2026-12-30T01:56:00.000Z' },
  scope: { kind: 'all' },
  readiness: 'ready',
  summary: {
    taskCount: 7,
    terminalTaskCount: 6,
    completedTaskCount: 5,
    cancelledTaskCount: 1,
    terminatedTaskCount: 0,
    activeTaskCount: 1,
    completionRate: 0.833,
    prTaskCount: 3,
    verifiedTaskCount: 2,
    thumbsUp: 2,
    thumbsDown: 0,
    feedbackCoverage: 0.4,
    thumbsUpRate: 1,
    totalKnownCostUsd: 140,
    totalInputTokens: 6000,
    totalOutputTokens: 2000,
  },
  launchSourceMix: { total: 7, counts: { manual: 7, scheduled: 0, parent: 0, unknown: 0 }, shares: null },
  comparison: { available: false, reason: 'no_previous_data' },
  quality: {
    costKnownTasks: 6,
    zeroCostTasks: 0,
    missingCostTasks: 1,
    costCoverage: 0.85,
    durationKnownTasks: 6,
    durationCoverage: 1,
    digestKnownCompletedTasks: 5,
    digestCoverage: 1,
    verificationKnownCompletedTasks: 5,
    verificationCoverage: 1,
    interventionKnownTasks: 0,
    interventionCoverage: 0,
    invalidTimestampTasks: 0,
    noSessionTasks: 0,
  },
  byAgent: [],
  findings: [],
  tasks: [],
  notes: [],
};

const SAMPLE_COST: CostComparisonResponse = {
  scannedAt: '2026-12-30T01:56:00.000Z',
  scanDurationMs: 10,
  perPlaybook: [],
  aggregate: {
    'claude-code': {
      agent: 'claude-code',
      taskCount: 7,
      pricedTaskCount: 6,
      totalCostUsd: 140,
      inputTokens: 6000,
      outputTokens: 2000,
      cacheReadTokens: 1_200_000,
      cacheWriteTokens: 0,
      medianDurationMs: 60_000,
      p95DurationMs: 120_000,
      maxDurationMs: 180_000,
      thumbsUpRate: 1,
      thumbsCount: { up: 2, down: 0, none: 5 },
    },
  },
  perTask: [
    { taskId: 't1', taskName: 'A', agent: 'claude-code', model: 'sonnet', playbookId: 'no-playbook', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 8, thumb: null, dataQuality: 'complete' },
    { taskId: 't2', taskName: 'B', agent: 'claude-code', model: 'sonnet', playbookId: 'no-playbook', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 10, thumb: null, dataQuality: 'complete' },
    { taskId: 't3', taskName: 'C', agent: 'claude-code', model: 'sonnet', playbookId: 'ux-dogfood', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 10, thumb: null, dataQuality: 'complete' },
    { taskId: 't4', taskName: 'D', agent: 'claude-code', model: 'sonnet', playbookId: 'ux-dogfood', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 12, thumb: null, dataQuality: 'complete' },
    { taskId: 't5', taskName: 'E', agent: 'claude-code', model: 'sonnet', playbookId: 'ux-dogfood', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 20, thumb: null, dataQuality: 'complete' },
    { taskId: 't6', taskName: 'Runaway PR scan', agent: 'claude-code', model: 'sonnet', playbookId: 'no-playbook', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 80, thumb: null, dataQuality: 'complete' },
    { taskId: 't7', taskName: 'Unpriced task', agent: 'codex-cli', model: null, playbookId: 'no-playbook', startedAt: '2026-12-29T00:00:00.000Z', status: 'completed', isTerminal: true, durationMs: 1000, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: null, thumb: null, dataQuality: 'unknown-pricing' },
  ],
  notes: [],
};

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('InsightsView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useKookrStore.getState().handleOpsHealth({
      controlPlane: {
        collectionStatus: 'ok',
        source: 'live',
        lastGoodAt: '2026-12-30T01:56:00.000Z',
        lastGoodAgeMs: 0,
        timedOutComponents: [],
        erroredComponents: [],
      },
      healthCacheAgeMs: 50,
      healthReceivedAtMs: Date.now(),
      healthError: null,
    });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/outcome-ledger')) return Promise.resolve(response(SAMPLE_LEDGER));
      if (url.startsWith('/api/cost-comparison')) return Promise.resolve(response(SAMPLE_COST));
      if (url.startsWith('/api/anomaly-stats')) {
        return Promise.resolve(response({ checks: { api_error: 100 }, fires: { api_error: 60 }, falsePositives: {} }));
      }
      return Promise.resolve(response({}, false, 404));
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('renders KPIs, parity badge, SVG scatter with aria-describedby table twin, excluded drill-down, and tab switch', async () => {
    const onTabChange = vi.fn();
    act(() => {
      root.render(<InsightsView onTabChange={onTabChange} />);
    });
    await flush();

    expect(container.querySelector('[data-testid="insights-parity-badge"]')?.textContent).toContain('Cross-screen parity: OK');
    expect(container.querySelector('[data-testid="kpi-priced-spend"]')?.textContent).toContain('$140.00');
    expect(container.querySelector('[data-testid="kpi-priced-spend"]')?.textContent).toContain('no prior ($)');
    expect(container.textContent).toContain('Data table for the scatter plot above');
    expect(container.textContent).not.toContain('Accessible table twin');
    expect(container.querySelector('[data-testid="kpi-feedback"]')?.textContent).toContain('2 / 2');
    expect(container.querySelector('[data-testid="kpi-feedback"]')?.textContent).toContain('n=2 \u00B7 low sample');

    const svg = container.querySelector('svg.insights-scatter-svg')!;
    const describedBy = svg.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(container.querySelector(`#${CSS.escape(describedBy!)}`)).not.toBeNull();

    // Expand excluded tasks drill-down
    const excludedBtn = container.querySelector<HTMLButtonElement>('[data-testid="toggle-excluded-tasks"]')!;
    act(() => {
      excludedBtn.click();
    });
    expect(container.querySelector('[data-testid="excluded-tasks-panel"]')?.textContent).toContain('unknown-pricing');

    // Open quarantined detector notice and switch to Audit Log tab
    const auditTab = container.querySelector<HTMLButtonElement>('#insights-tab-audit')!;
    act(() => {
      auditTab.click();
    });
    expect(onTabChange).toHaveBeenCalledWith('audit');
    expect(container.querySelector('#insights-tabpanel-audit')).not.toBeNull();
    expect(container.querySelector('[data-testid="canonical-audit-log"]')).not.toBeNull();

    // Switch to promoted OSS tab and render inline embedded view (no modal dialog)
    const ossTab = container.querySelector<HTMLButtonElement>('#insights-tab-oss')!;
    expect(ossTab.getAttribute('role')).toBe('tab');
    expect(ossTab.getAttribute('aria-controls')).toBe('insights-tabpanel-oss');
    act(() => {
      ossTab.click();
    });
    await flush();
    expect(onTabChange).toHaveBeenCalledWith('oss');
    expect(ossTab.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#insights-tabpanel-oss')).not.toBeNull();
    expect(container.querySelector('[data-testid="oss-embedded-panel"]')).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  test('supports roving tabIndex and ArrowLeft/ArrowRight/Home/End navigation across all 4 tabs', async () => {
    const onTabChange = vi.fn();
    act(() => {
      root.render(<InsightsView onTabChange={onTabChange} />);
    });
    await flush();

    const ids = ['insights', 'system', 'audit', 'oss'] as const;
    const tab = (id: (typeof ids)[number]) => container.querySelector<HTMLButtonElement>(`#insights-tab-${id}`)!;

    const expectActiveTab = (active: (typeof ids)[number]) => {
      for (const id of ids) {
        const el = tab(id);
        expect(el.getAttribute('aria-selected')).toBe(String(id === active));
        expect(el.getAttribute('aria-controls')).toBe(`insights-tabpanel-${id}`);
        expect(el.tabIndex).toBe(id === active ? 0 : -1);
      }
      expect(document.activeElement).toBe(tab(active));
      expect(container.querySelector(`#insights-tabpanel-${active}`)).not.toBeNull();
    };

    const press = (target: HTMLElement, key: string) => {
      act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    };

    tab('insights').focus();
    expectActiveTab('insights');

    press(tab('insights'), 'ArrowRight');
    await flush();
    expectActiveTab('system');
    expect(onTabChange).toHaveBeenLastCalledWith('system');

    press(tab('system'), 'End');
    await flush();
    expectActiveTab('oss');
    expect(onTabChange).toHaveBeenLastCalledWith('oss');

    press(tab('oss'), 'ArrowRight');
    await flush();
    expectActiveTab('insights');
    expect(onTabChange).toHaveBeenLastCalledWith('insights');

    press(tab('insights'), 'ArrowLeft');
    await flush();
    expectActiveTab('oss');
    expect(onTabChange).toHaveBeenLastCalledWith('oss');

    press(tab('oss'), 'Home');
    await flush();
    expectActiveTab('insights');
    expect(onTabChange).toHaveBeenLastCalledWith('insights');
  });

  test('moves focus to the destination route anchor when arrow-key navigation unmounts InsightsView', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    function RouteHost() {
      const [route, setRoute] = React.useState<'insights' | 'system' | 'audit'>('insights');
      if (route === 'insights') {
        return (
          <InsightsView
            onTabChange={(tab) => {
              if (tab === 'system' || tab === 'audit') setRoute(tab);
            }}
          />
        );
      }
      return (
        <section data-testid="route-view-system">
          <h1>System</h1>
          {route === 'audit' && <section data-testid="canonical-audit-log">Audit</section>}
        </section>
      );
    }

    // 1. ArrowRight from `insights` -> `system` focuses the System heading and cleans up tabindex on blur.
    act(() => {
      root.render(<RouteHost />);
    });
    await flush();
    const insightsTab = container.querySelector<HTMLButtonElement>('#insights-tab-insights')!;
    insightsTab.focus();
    act(() => {
      insightsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="route-view-system"]')).not.toBeNull();
    act(() => {
      for (const cb of rafCallbacks.splice(0)) cb(0);
    });
    const heading = container.querySelector<HTMLElement>('[data-testid="route-view-system"] h1')!;
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('tabindex')).toBe('-1');
    act(() => {
      heading.blur();
    });
    expect(heading.hasAttribute('tabindex')).toBe(false);

    // 2. Remount InsightsView and arrow-key from `oss` -> `audit` focuses the canonical audit log section.
    act(() => {
      root.render(<React.Fragment />);
    });
    act(() => {
      root.render(<RouteHost />);
    });
    await flush();
    const ossTab = container.querySelector<HTMLButtonElement>('#insights-tab-oss')!;
    act(() => {
      ossTab.click();
    });
    await flush();
    ossTab.focus();
    act(() => {
      ossTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    act(() => {
      for (const cb of rafCallbacks.splice(0)) cb(0);
    });
    const auditSection = container.querySelector<HTMLElement>('[data-testid="canonical-audit-log"]')!;
    expect(document.activeElement).toBe(auditSection);
  });

  test('fails parity RED (tone="critical") with structured diffs on cost drift, snapshot skew, or stale/unreachable health', async () => {
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/outcome-ledger')) return Promise.resolve(response(SAMPLE_LEDGER));
      if (url.startsWith('/api/cost-comparison')) {
        return Promise.resolve(response({
          ...SAMPLE_COST,
          scannedAt: '2026-12-30T01:50:00.000Z', // 6m skew vs SAMPLE_LEDGER
          aggregate: {
            'claude-code': {
              ...SAMPLE_COST.aggregate['claude-code']!,
              totalCostUsd: 152.5,
            },
          },
        }));
      }
      if (url.startsWith('/api/anomaly-stats')) {
        return Promise.resolve(response({ checks: {}, fires: {}, falsePositives: {} }));
      }
      return Promise.resolve(response({}, false, 404));
    });
    useKookrStore.getState().handleOpsHealth({
      healthError: 'HTTP 503',
      healthReceivedAtMs: null,
    });

    act(() => {
      root.render(<InsightsView />);
    });
    await flush();

    const badge = container.querySelector('[data-testid="insights-parity-badge"]')!;
    expect(badge.getAttribute('data-badge-tone')).toBe('critical');
    const diffs = container.querySelector('[data-testid="insights-parity-diffs"]')!;
    expect(diffs.textContent).toContain('totalKnownCostUsd');
    expect(diffs.textContent).toContain('asOfSnapshot');
    expect(diffs.textContent).toContain('healthStatus');
  });
});
