import { afterEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMaintenanceRoutes } from './maintenance-routes.js';
import { runWithMaintenancePruneLock } from '../maintenance-prune-schedule.js';
import type { RouteDeps } from './shared.js';
import type { MaintenancePruneResult } from '../../core/maintenance-prune.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-maint-routes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.KOOKR_ADMIN_TOKEN;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildApp(overrides: Partial<RouteDeps> = {}) {
  const kookrDir = overrides.kookrDir ?? makeTempDir();
  const app = new Hono();
  registerMaintenanceRoutes(app, {
    kookrDir,
    ...overrides,
  } as unknown as RouteDeps);
  return { app, kookrDir };
}

function makePruneResult(kookrDir: string, overrides: Partial<MaintenancePruneResult> = {}): MaintenancePruneResult {
  return {
    dataDir: kookrDir,
    dryRun: true,
    maxAgeDays: 14,
    planned: [
      { kind: 'hook-log', path: `${kookrDir}/hooks/a.jsonl.gz`, bytes: 300, reason: 'orphan-aged' },
      { kind: 'hook-log', path: `${kookrDir}/hooks/b.jsonl.gz`, bytes: 200, reason: 'orphan-aged' },
      { kind: 'settings-file', path: `${kookrDir}/settings/s.json`, bytes: 100, reason: 'orphan-aged' },
    ],
    removed: [],
    reclaimedBytes: 600,
    preserved: [],
    warnings: [
      `Failed to remove ${kookrDir}/hooks/locked.jsonl.gz: EPERM`,
      'Preserved open atomic-write temp file: /other/secret/tmp/file.tmp',
      ...Array.from({ length: 23 }, (_, i) => `warn-${i}`),
    ],
    ...overrides,
  };
}

describe('maintenance routes', () => {
  test('denies unauthenticated non-loopback requests with 403 and accepts valid admin token', async () => {
    process.env.KOOKR_ADMIN_TOKEN = 'test-secret';
    const { app } = buildApp({ listProcesses: () => [] });

    const denied = await app.request('/api/maintenance/status');
    expect(denied.status).toBe(403);

    const deniedPrune = await app.request('/api/maintenance/prune', { method: 'POST' });
    expect(deniedPrune.status).toBe(403);

    const allowed = await app.request('/api/maintenance/status', {
      headers: { 'x-kookr-admin-token': 'test-secret' },
    });
    expect(allowed.status).toBe(200);
    const body = await allowed.json() as { schemaVersion: string; suspectedOrphanBrowserCount: number };
    expect(body.schemaVersion).toBe('maintenance-status.v1');
    expect(body.suspectedOrphanBrowserCount).toBe(0);
  });

  test('GET /api/maintenance/status returns path-free status and caps orphan browser list at 20', async () => {
    process.env.KOOKR_ADMIN_TOKEN = 'tok';
    const nowMs = 10_000_000;
    const { app, kookrDir } = buildApp({
      nowMs: () => nowMs,
      getLatestResourceStatus: () => ({
        sampledAt: '2026-12-22T00:00:00.000Z',
        host: {
          dataDirectory: {
            path: kookrDir,
            diskFreeBytes: 50_000,
            diskTotalBytes: 100_000,
            diskFreePercent: 50,
          },
        },
      }) as ReturnType<NonNullable<RouteDeps['getLatestResourceStatus']>>,
      getTaskStoreStorageStats: () => ({
        pageCount: 1000,
        freelistCount: 900,
        pageSize: 4096,
        freelistRatio: 0.9,
      }),
      listProcesses: () => Array.from({ length: 25 }, (_, idx) => ({
        pid: 1000 + idx,
        ppid: 1,
        cmdline: '/opt/chrome/chrome --headless --use-angle=swiftshader',
        rssBytes: (idx + 1) * 1024,
        startTimeMs: nowMs - 2 * 3_600_000,
        cwd: '/tmp/wt',
      })),
      maintenanceCwdExists: () => true,
    });

    const res = await app.request('/api/maintenance/status', {
      headers: { 'x-kookr-admin-token': 'tok' },
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(kookrDir);
    expect(raw).not.toContain('/tmp/wt');
    const body = JSON.parse(raw) as {
      dataDirectory: { diskFreePercent: number };
      sqlite: { freelistRatio: number };
      suspectedOrphanBrowsers: Array<{ pid: number }>;
      suspectedOrphanBrowserCount: number;
      suspectedOrphanBrowserRssBytes: number;
    };
    expect(body.dataDirectory.diskFreePercent).toBe(50);
    expect(body.sqlite.freelistRatio).toBe(0.9);
    expect(body.suspectedOrphanBrowserCount).toBe(25);
    expect(body.suspectedOrphanBrowsers).toHaveLength(20);
    expect(body.suspectedOrphanBrowsers[0]?.pid).toBe(1024);
    expect(body.suspectedOrphanBrowserRssBytes).toBe(325 * 1024);
  });

  test('POST /api/maintenance/prune defaults to dryRun, aggregates by kind, redacts paths, and caps warnings', async () => {
    process.env.KOOKR_ADMIN_TOKEN = 'tok';
    const kookrDir = makeTempDir();
    const runMaintenancePrune = vi.fn(async () => makePruneResult(kookrDir));
    const vacuumTaskStoreIfBloated = vi.fn(() => ({
      vacuumed: true,
      pageCount: 1000,
      freelistCount: 900,
      reclaimedBytes: 3_000_000,
    }));
    const { app } = buildApp({ kookrDir, runMaintenancePrune, vacuumTaskStoreIfBloated });

    const res = await app.request('/api/maintenance/prune', {
      method: 'POST',
      headers: { 'x-kookr-admin-token': 'tok' },
    });
    expect(res.status).toBe(200);
    expect(runMaintenancePrune).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
    expect(vacuumTaskStoreIfBloated).not.toHaveBeenCalled();

    const raw = await res.text();
    expect(raw).not.toContain(kookrDir);
    expect(raw).not.toContain('/other/secret');
    const body = JSON.parse(raw) as {
      dryRun: boolean;
      plannedCount: number;
      removedCount: number;
      reclaimedBytes: number;
      categories: Array<{ kind: string; count: number; bytes: number }>;
      warningsCount: number;
      warnings: string[];
      vacuum: null;
    };
    expect(body.dryRun).toBe(true);
    expect(body.plannedCount).toBe(3);
    expect(body.removedCount).toBe(0);
    expect(body.reclaimedBytes).toBe(600);
    expect(body.categories).toEqual([
      { kind: 'hook-log', count: 2, bytes: 500 },
      { kind: 'settings-file', count: 1, bytes: 100 },
    ]);
    expect(body.warningsCount).toBe(25);
    expect(body.warnings).toHaveLength(20);
    expect(body.warnings[0]).toBe('Failed to remove <dataDir>/hooks/locked.jsonl.gz: EPERM');
    expect(body.warnings[1]).toBe('Preserved open atomic-write temp file: <path>');
    expect(body.vacuum).toBeNull();
  });

  test('POST /api/maintenance/prune executes cleanup + vacuum and rejects overlapping sweep with 409', async () => {
    process.env.KOOKR_ADMIN_TOKEN = 'tok';
    const kookrDir = makeTempDir();
    const runMaintenancePrune = vi.fn(async () => makePruneResult(kookrDir, {
      dryRun: false,
      removed: [{ kind: 'hook-log', path: `${kookrDir}/a.gz`, bytes: 300, reason: 'orphan-aged' }],
      reclaimedBytes: 300,
      warnings: [],
    }));
    const vacuumTaskStoreIfBloated = vi.fn(() => ({
      vacuumed: true,
      pageCount: 500,
      freelistCount: 400,
      reclaimedBytes: 1_500_000,
    }));
    const { app } = buildApp({ kookrDir, runMaintenancePrune, vacuumTaskStoreIfBloated });

    let releaseLock!: () => void;
    const held = runWithMaintenancePruneLock(kookrDir, () => new Promise<void>((resolve) => {
      releaseLock = resolve;
    }));

    const conflict = await app.request('/api/maintenance/prune', {
      method: 'POST',
      headers: {
        'x-kookr-admin-token': 'tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false, vacuum: true }),
    });
    expect(conflict.status).toBe(409);
    expect(runMaintenancePrune).not.toHaveBeenCalled();

    releaseLock();
    await held;

    const ok = await app.request('/api/maintenance/prune', {
      method: 'POST',
      headers: {
        'x-kookr-admin-token': 'tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false, vacuum: true, maxAgeDays: 7 }),
    });
    expect(ok.status).toBe(200);
    expect(runMaintenancePrune).toHaveBeenCalledWith({
      dataDir: kookrDir,
      dryRun: false,
      maxAgeDays: 7,
    });
    expect(vacuumTaskStoreIfBloated).toHaveBeenCalledOnce();
    const body = await ok.json() as { removedCount: number; vacuum: { reclaimedBytes: number } };
    expect(body.removedCount).toBe(1);
    expect(body.vacuum.reclaimedBytes).toBe(1_500_000);
  });

  test('POST /api/maintenance/prune rejects malformed bodies with 400', async () => {
    process.env.KOOKR_ADMIN_TOKEN = 'tok';
    const { app } = buildApp();
    const headers = { 'x-kookr-admin-token': 'tok', 'content-type': 'application/json' };

    expect((await app.request('/api/maintenance/prune', { method: 'POST', headers, body: '{bad' })).status).toBe(400);
    expect((await app.request('/api/maintenance/prune', { method: 'POST', headers, body: '[]' })).status).toBe(400);
    expect((await app.request('/api/maintenance/prune', { method: 'POST', headers, body: '{"dryRun":"no"}' })).status).toBe(400);
    expect((await app.request('/api/maintenance/prune', { method: 'POST', headers, body: '{"maxAgeDays":0}' })).status).toBe(400);
    expect((await app.request('/api/maintenance/prune', { method: 'POST', headers, body: '{"maxAgeDays":0.5}' })).status).toBe(400);
  });
});
