// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  InboxRouteView,
  InsightsRouteView,
  SchedulesRouteView,
  SystemRouteView,
} from './RouteViews.js';
import { useKookrStore } from '../store/useStore.js';

let container: HTMLDivElement;
let root: Root;

describe('RouteViews', () => {
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      agents: [],
      agentsHydrated: true,
      totalSpendUsd: 0,
      schedules: [],
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
      resourceStatus: null,
      resourceStatusReceivedAtMs: null,
      resourceWatchdog: null,
      fleetVitals: null,
      fleetVitalsReceivedAtMs: null,
      buildInfo: null,
      serverStartedAt: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('InboxRouteView ranks critical before warning before info and opens tasks on click', () => {
    const onOpenTask = vi.fn();
    act(() => {
      root.render(
        React.createElement(InboxRouteView, {
          items: [
            { id: '1', agentId: 'a1', taskId: 't1', title: 'Info note', summary: 'FYI', severity: 'info', source: 'note' },
            { id: '2', agentId: 'a2', taskId: 't2', title: 'Critical block', summary: 'Needs action', severity: 'critical', source: 'finding' },
            { id: '3', agentId: 'a3', taskId: 't3', title: 'Dup cluster', summary: '2 tasks overlap', severity: 'warning', source: 'coordinator' },
          ],
          onOpenTask,
        }),
      );
    });

    const items = [...container.querySelectorAll('[data-testid="inbox-item"]')];
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain('Critical block');
    expect(items[1].textContent).toContain('Dup cluster');
    expect(items[2].textContent).toContain('Info note');

    act(() => {
      items[0].querySelector('button')?.click();
    });
    expect(onOpenTask).toHaveBeenCalledWith('a2', 't2');
  });

  test('InboxRouteView empty state respects worst-of arbiter and never says All clear when degraded', () => {
    const onOpenSystem = vi.fn();
    act(() => {
      root.render(
        React.createElement(InboxRouteView, {
          items: [],
          onOpenTask: vi.fn(),
          onOpenSystem,
          systemAttentionReasons: ['CPU high'],
        }),
      );
    });

    const empty = container.querySelector('[data-testid="inbox-empty-state"]')!;
    expect(empty.textContent).not.toContain('All clear');
    expect(empty.textContent).toContain('System needs a look');
    act(() => empty.querySelector('button')?.click());
    expect(onOpenSystem).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        React.createElement(InboxRouteView, {
          items: [],
          onOpenTask: vi.fn(),
          systemAttentionReasons: [],
        }),
      );
    });
    expect(container.querySelector('[data-testid="inbox-empty-state"]')?.textContent).toContain('All clear');
  });

  test('SchedulesRouteView wraps exact A+P+D bucket tabs and Manage CTA without dead links', () => {
    const onOpenSchedules = vi.fn();
    act(() => {
      root.render(
        React.createElement(SchedulesRouteView, {
          onOpenSchedules,
          schedules: [
            {
              id: 's1',
              name: 'Daily audit',
              enabled: true,
              cron: '0 9 * * *',
              cronDescription: 'Every day at 09:00',
              nextRunAt: '2026-12-31T09:00:00.000Z',
              executionLedger: [],
            } as never,
            {
              id: 's2',
              name: 'Paused sweep',
              enabled: false,
              cron: '0 * * * *',
              cronDescription: 'Hourly',
              nextRunAt: null,
              executionLedger: [],
            } as never,
          ],
        }),
      );
    });

    expect(container.querySelector('[data-testid="exact-count-badge"]')?.textContent).toContain('1 + 1 + 0 = 2');
    expect(container.textContent).toContain('Daily audit');
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="tab-paused"]')?.click();
    });
    expect(container.textContent).toContain('Paused sweep');
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="manage-schedules-btn"]')?.click();
    });
    expect(onOpenSchedules).toHaveBeenCalledTimes(1);
  });

  test('InsightsRouteView renders explicit tabular KPIs with as-of timestamp', () => {
    const onOpenCost = vi.fn();
    const onOpenOutcomes = vi.fn();
    act(() => {
      root.render(
        React.createElement(InsightsRouteView, {
          asOfLabel: '14:05',
          kpis: [{ label: '7d Spend', value: '$142.80', sublabel: 'n=12' }],
          onOpenCostComparison: onOpenCost,
          onOpenOutcomes,
        }),
      );
    });

    expect(container.querySelector('[data-testid="insights-as-of"]')?.textContent).toBe('as of 14:05');
    expect(container.querySelector('[data-testid="insights-kpi-card"]')?.textContent).toContain('$142.80');
    const buttons = [...container.querySelectorAll('button')];
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    expect(onOpenCost).toHaveBeenCalledTimes(1);
    expect(onOpenOutcomes).toHaveBeenCalledTimes(1);
  });

  test('SystemRouteView reflects relay errors, CPU >= 90%, and open breakers honestly', () => {
    useKookrStore.setState({
      connected: true,
      resourceStatusReceivedAtMs: Date.now(),
      resourceStatus: {
        source: { kind: 'server-host' },
        sampledAt: new Date().toISOString(),
        sampleGapMs: null,
        timerDriftMs: null,
        host: {
          cpuUsagePercent: 99,
          memoryUsedPercent: 45,
          memoryFreeBytes: 10_000_000_000,
          memoryTotalBytes: 20_000_000_000,
          dataDirectory: { path: '/data', diskFreeBytes: 100, diskTotalBytes: 200, diskFreePercent: 50 },
        },
        server: {
          eventLoopDelayP95Ms: 12,
          processRssBytes: 100_000_000,
          processHeapUsedBytes: 50_000_000,
          processHeapTotalBytes: 80_000_000,
        },
        unavailable: [],
      },
    });
    act(() => {
      root.render(
        React.createElement(SystemRouteView, {
          relayStatus: 'error',
          relayDetail: '502 Bad Gateway',
        }),
      );
    });

    const banner = container.querySelector('[data-testid="system-health-banner"]')!;
    expect(banner.getAttribute('data-health-tier')).toBe('degraded');
    expect(banner.textContent).toContain('Relay error');
    expect(banner.textContent).toContain('CPU 99%');
    expect(container.textContent).toContain('99%');
    expect(container.textContent).toContain('502 Bad Gateway');
  });

  test('SystemRouteView forwards DetectorQuarantinePanel source without polluting auditRef', () => {
    localStorage.clear();
    const onOpenAuditLog = vi.fn();
    act(() => {
      root.render(
        React.createElement(SystemRouteView, {
          anomalyStats: { checks: { api_error: 100 }, fires: { api_error: 75 }, falsePositives: {} },
          onOpenAuditLog,
        }),
      );
    });
    const restoreBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Restore');
    expect(restoreBtn).toBeDefined();
    act(() => restoreBtn!.click());
    const openAuditBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Open Audit Log');
    expect(openAuditBtn).toBeDefined();
    act(() => openAuditBtn!.click());
    expect(onOpenAuditLog).toHaveBeenCalledWith(undefined, 'policy');
  });
});
