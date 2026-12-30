import { describe, test, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { TaskStore } from '../../core/tasks.js';
import { TokenTracker } from '../../core/token-tracker.js';
import { CodexRolloutScanner } from '../../adapters/codex-rollout-scanner.js';
import type { CostComparisonRouteDeps } from './shared.js';
import { registerCostComparisonRoutes, computeCostReconciliation } from './cost-comparison-routes.js';
import type { CostComparisonResponse } from '../../shared/contracts/cost-comparison.js';

function mkApp(deps: Partial<CostComparisonRouteDeps>): Hono {
  const app = new Hono();
  registerCostComparisonRoutes(app, deps as unknown as CostComparisonRouteDeps);
  return app;
}

describe('GET /api/cost-comparison', () => {
  test('uses the injected scanner without reading host rollout history', async () => {
    const hostScan = vi.spyOn(CodexRolloutScanner.prototype, 'scan')
      .mockRejectedValue(new Error('Host history must not be read'));
    const costComparisonScanner = {
      scan: vi.fn().mockResolvedValue({
        rollouts: [],
        stats: { rolloutCount: 0, parseErrorCount: 0, abandonedCount: 0, scanDurationMs: 0, codexHome: '/test/rollouts' },
      }),
      bindTasks: vi.fn().mockReturnValue({ outcomes: new Map(), orphanBindings: [] }),
    };
    try {
      const res = await mkApp({
        taskStore: new TaskStore(), serverCwd: '/server', tokenTracker: new TokenTracker(),
        costComparisonScanner,
      }).request('/api/cost-comparison');
      expect(res.status).toBe(200);
      expect(costComparisonScanner.scan).toHaveBeenCalledOnce();
      expect(costComparisonScanner.bindTasks).toHaveBeenCalledWith([], []);
      expect(hostScan).not.toHaveBeenCalled();
      const body = await res.json() as CostComparisonResponse;
      expect(body).toMatchObject({
        perPlaybook: [],
        perTask: [],
        reconciliation: {
          asOf: body.scannedAt,
          settledCents: 0,
          liveCents: 0,
          totalCents: 0,
          residualCents: 0,
          settledTaskCount: 0,
          liveTaskCount: 0,
          liveIds: [],
        },
      });
    } finally {
      hostScan.mockRestore();
    }
  });

  test('reconciles 17 settled tasks against 2 priced live tasks in strict integer cents', async () => {
    const taskStore = new TaskStore();
    // 16 tasks at $8.39 + 1 task at $8.37 = $142.61 settled (14261 cents).
    for (let i = 0; i < 17; i++) {
      const t = taskStore.createTask({ prompt: `settled-${i}`, cwd: '/repo', agentType: 'claude-code' });
      taskStore.startTask(t.id);
      taskStore.completeTask(t.id);
      taskStore.updateTokenUsage(t.id, {
        inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0,
        costUsd: i === 16 ? 8.37 : 8.39,
      });
    }
    // 2 running/live tasks: $51.23 + $12.20 = $63.43 (6343 cents).
    const liveA = taskStore.createTask({ prompt: 'live-a', cwd: '/repo', agentType: 'claude-code' });
    taskStore.startTask(liveA.id);
    taskStore.updateTokenUsage(liveA.id, {
      inputTokens: 5000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0,
      costUsd: 51.23,
    });
    const liveB = taskStore.createTask({ prompt: 'live-b', cwd: '/repo', agentType: 'claude-code' });
    taskStore.startTask(liveB.id);
    taskStore.updateTokenUsage(liveB.id, {
      inputTokens: 2000, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0,
      costUsd: 12.20,
    });
    // 1 unpriced running task must stay out of reconciliation liveIds/counts.
    const unpricedLive = taskStore.createTask({ prompt: 'live-unpriced', cwd: '/repo', agentType: 'claude-code' });
    taskStore.startTask(unpricedLive.id);

    const costComparisonScanner = {
      scan: vi.fn().mockResolvedValue({
        rollouts: [],
        stats: { rolloutCount: 0, parseErrorCount: 0, abandonedCount: 0, scanDurationMs: 0, codexHome: '/test/rollouts' },
      }),
      bindTasks: vi.fn().mockReturnValue({ outcomes: new Map(), orphanBindings: [] }),
    };

    const res = await mkApp({
      taskStore, serverCwd: '/server', tokenTracker: new TokenTracker(), costComparisonScanner,
    }).request('/api/cost-comparison?window=7d');

    expect(res.status).toBe(200);
    const body = await res.json() as CostComparisonResponse;
    expect(body.reconciliation).toBeDefined();
    expect(body.reconciliation!.asOf).toBe(body.scannedAt);
    expect(body.reconciliation!.settledTaskCount).toBe(17);
    expect(body.reconciliation!.liveTaskCount).toBe(2);
    expect(body.reconciliation!.settledCents).toBe(14261);
    expect(body.reconciliation!.liveCents).toBe(6343);
    expect(body.reconciliation!.totalCents).toBe(20604);
    expect(body.reconciliation!.residualCents).toBe(0);
    expect(new Set(body.reconciliation!.liveIds)).toEqual(new Set([liveA.id, liveB.id]));
    expect(body.coverage?.runningTaskCount).toBe(3);
    expect(body.coverage?.excludedTaskCount).toBe(1);
  });

  test('aligns coverage.pricedTaskCount and excludedTaskCount with reconciliation for complete rows with non-finite cost', async () => {
    const taskStore = new TaskStore();
    const good = taskStore.createTask({ prompt: 'good', cwd: '/repo', agentType: 'claude-code' });
    taskStore.startTask(good.id);
    taskStore.completeTask(good.id);
    const bad = taskStore.createTask({ prompt: 'nan-cost', cwd: '/repo', agentType: 'claude-code' });
    taskStore.startTask(bad.id);
    taskStore.completeTask(bad.id);

    const tokenTracker = {
      getUsage: (taskId: string) => (
        taskId === good.id
          ? { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.25 }
          : { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: Number.NaN }
      ),
      getModel: () => 'claude-sonnet-4',
    };
    const costComparisonScanner = {
      scan: vi.fn().mockResolvedValue({
        rollouts: [],
        stats: { rolloutCount: 0, parseErrorCount: 0, abandonedCount: 0, scanDurationMs: 0, codexHome: '/test/rollouts' },
      }),
      bindTasks: vi.fn().mockReturnValue({ outcomes: new Map(), orphanBindings: [] }),
    };

    const res = await mkApp({
      taskStore, serverCwd: '/server', tokenTracker, costComparisonScanner,
    }).request('/api/cost-comparison?window=7d');

    expect(res.status).toBe(200);
    const body = await res.json() as CostComparisonResponse;
    expect(body.perTask.find((row) => row.taskId === bad.id)?.dataQuality).toBe('complete');
    expect(body.perTask.find((row) => row.taskId === bad.id)?.estimatedCostUsd).toBeNull();
    expect(body.coverage?.taskCount).toBe(2);
    expect(body.coverage?.pricedTaskCount).toBe(1);
    expect(body.coverage?.excludedTaskCount).toBe(1);
    expect(body.reconciliation?.settledTaskCount).toBe(1);
    expect(body.reconciliation?.liveTaskCount).toBe(0);
    expect(body.reconciliation?.settledCents).toBe(125);
  });

  test('reports sub-cent rounding residual honestly without floating-point drift', () => {
    const recon = computeCostReconciliation({
      scannedAt: '2026-12-30T00:00:00.000Z',
      aggregate: {
        'claude-code': {
          agent: 'claude-code',
          taskCount: 3,
          pricedTaskCount: 3,
          totalCostUsd: 0.004 + 0.004 + 0.004,
          inputTokens: 300,
          outputTokens: 60,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          medianDurationMs: 1000,
          p95DurationMs: 1000,
          maxDurationMs: 1000,
          thumbsUpRate: null,
          thumbsCount: { up: 0, down: 0, none: 3 },
        },
      },
      perTask: [0, 1, 2].map((i) => ({
        taskId: `sub-${i}`,
        taskName: null,
        agent: 'claude-code' as const,
        model: 'claude-sonnet-4',
        playbookId: null,
        startedAt: '2026-12-30T00:00:00.000Z',
        status: 'completed' as const,
        isTerminal: true,
        durationMs: 1000,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0.004,
        thumb: null,
        dataQuality: 'complete' as const,
      })),
    });

    expect(recon).toEqual({
      asOf: '2026-12-30T00:00:00.000Z',
      settledCents: 0,
      liveCents: 0,
      totalCents: 1,
      residualCents: 1,
      settledTaskCount: 3,
      liveTaskCount: 0,
      liveIds: [],
    });
  });

  test('returns 500 when the token tracker is not wired', async () => {
    const taskStore = new TaskStore();
    const res = await mkApp({ taskStore, serverCwd: '/server' }).request('/api/cost-comparison');
    expect(res.status).toBe(500);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('token tracker not wired');
  });
});
