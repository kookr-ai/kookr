// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MaintenancePanel } from './MaintenancePanel.js';
import type {
  MaintenancePruneResponse,
  MaintenanceStatusResponse,
} from '../../shared/contracts/maintenance.js';

let root: Root | null;
let container: HTMLDivElement;

function sampleStatus(overrides: Partial<MaintenanceStatusResponse> = {}): MaintenanceStatusResponse {
  return {
    schemaVersion: 'maintenance-status.v1',
    generatedAt: '2026-12-22T20:00:00.000Z',
    cliHint: 'kookr maintenance prune --dry-run',
    dataDirectory: {
      diskFreeBytes: 80 * 1024 ** 3,
      diskTotalBytes: 200 * 1024 ** 3,
      diskFreePercent: 40,
      sampledAt: '2026-12-22T20:00:00.000Z',
    },
    maintenancePrune: {
      enabled: true,
      intervalHours: 1,
      lastRunAt: '2026-12-22T19:00:00.000Z',
      lastReclaimedBytes: 1024 * 1024,
      lastRemovedCount: 12,
      lastError: null,
    },
    sqlite: {
      pageCount: 1000,
      freelistCount: 900,
      pageSize: 4096,
      freelistRatio: 0.9,
    },
    suspectedOrphanBrowsers: [
      {
        pid: 808486,
        ageMs: 3 * 3_600_000,
        rssBytes: 400 * 1024 * 1024,
        cwd: '/deleted/worktree',
        cwdExists: false,
        reason: 'deleted-cwd',
      },
    ],
    suspectedOrphanBrowserCount: 1,
    suspectedOrphanBrowserRssBytes: 400 * 1024 * 1024,
    ...overrides,
  };
}

function samplePrune(overrides: Partial<MaintenancePruneResponse> = {}): MaintenancePruneResponse {
  return {
    schemaVersion: 'maintenance-prune.v1',
    dryRun: true,
    maxAgeDays: 14,
    plannedCount: 5,
    removedCount: 0,
    reclaimedBytes: 2 * 1024 * 1024,
    categories: [{ kind: 'hook-log', count: 5, bytes: 2 * 1024 * 1024 }],
    warningsCount: 0,
    warnings: [],
    vacuum: null,
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MaintenancePanel', () => {
  test('renders storage stats, sqlite bloat warning, and read-only orphan browser advisory', async () => {
    const loadStatus = vi.fn(async () => sampleStatus());
    const runPrune = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(MaintenancePanel, { loadStatus, runPrune }));
    });
    await flush();

    expect(container.textContent).toContain('40% (80.0 GiB)');
    expect(container.textContent).toContain('90% free');
    expect(container.textContent).toContain('Every 1h');
    expect(container.textContent).toContain('PID 808486');
    expect(container.textContent).toContain('deleted cwd');
    expect(container.textContent).toContain('never auto-kills');
    expect(container.textContent).toContain('kookr maintenance prune --dry-run');
  });

  test('previews cleanup and requires confirmation before executing cleanup + vacuum', async () => {
    const loadStatus = vi.fn(async () => sampleStatus({ suspectedOrphanBrowsers: [], suspectedOrphanBrowserCount: 0, suspectedOrphanBrowserRssBytes: 0 }));
    const runPrune = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, body: samplePrune() })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: samplePrune({
          dryRun: false,
          removedCount: 5,
          vacuum: { vacuumed: true, pageCount: 1000, freelistCount: 900, reclaimedBytes: 3 * 1024 * 1024 },
        }),
      });
    const confirmSpy = vi.fn();
    vi.stubGlobal('confirm', confirmSpy);

    container = document.createElement('div');
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
      root.render(React.createElement(MaintenancePanel, { loadStatus, runPrune }));
    });
    await flush();

    const previewBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Preview Cleanup');
    await act(async () => {
      previewBtn?.click();
    });
    expect(runPrune).toHaveBeenCalledWith({ dryRun: true });
    expect(container.textContent).toContain('Preview: 5 item(s) would free 2.0 MiB');
    expect(container.textContent).toContain('hook-log');

    confirmSpy.mockReturnValueOnce(false);
    const runBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Run Cleanup');
    await act(async () => {
      runBtn?.click();
    });
    expect(runPrune).toHaveBeenCalledTimes(1);

    confirmSpy.mockReturnValueOnce(true);
    await act(async () => {
      runBtn?.click();
    });
    expect(runPrune).toHaveBeenNthCalledWith(2, { dryRun: false, vacuum: true });
    expect(container.textContent).toContain('Cleaned 5 item(s), freeing 2.0 MiB.');
    expect(container.textContent).toContain('Compacted tasks.sqlite (3.0 MiB reclaimed).');
  });
});
