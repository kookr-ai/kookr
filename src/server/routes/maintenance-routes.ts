import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Context, Hono } from 'hono';
import {
  planAndPruneMaintenance,
  type PlannedRemoval,
} from '../../core/maintenance-prune.js';
import { findSuspectedOrphanSwiftShaderChromes } from '../../core/orphan-process-scanner.js';
import { listProcessSnapshots } from '../../adapters/proc-process-lister.js';
import type {
  MaintenancePruneCategorySummary,
  MaintenancePruneRequest,
  MaintenancePruneResponse,
  MaintenanceStatusResponse,
  TaskStoreVacuumResult,
} from '../../shared/contracts/maintenance.js';
import { runWithMaintenancePruneLock } from '../maintenance-prune-schedule.js';
import { getRemoteAddress, isAuthorizedAdminRequest } from './admin-routes.js';
import type { RouteDeps } from './shared.js';

const ADMIN_TOKEN_HEADER = 'x-kookr-admin-token';
const MAX_REPORTED_ORPHAN_BROWSERS = 20;
const MAX_REPORTED_WARNINGS = 20;
const DEFAULT_CLI_HINT = 'kookr maintenance prune --dry-run';

function summarizeRemovalsByKind(items: readonly PlannedRemoval[]): MaintenancePruneCategorySummary[] {
  const byKind = new Map<string, { count: number; bytes: number }>();
  for (const item of items) {
    const entry = byKind.get(item.kind) ?? { count: 0, bytes: 0 };
    entry.count += 1;
    entry.bytes += item.bytes;
    byKind.set(item.kind, entry);
  }
  return Array.from(byKind.entries())
    .map(([kind, entry]) => ({ kind, count: entry.count, bytes: entry.bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.kind.localeCompare(b.kind));
}

function sanitizeWarning(message: string, dataDir: string): string {
  const resolved = resolve(dataDir);
  let out = message;
  for (const prefix of new Set([resolved, dataDir])) {
    if (prefix.length > 0) out = out.replaceAll(prefix, '<dataDir>');
  }
  // Redact any remaining absolute POSIX paths outside dataDir (e.g., temp dirs).
  return out.replace(/(^|[\s:('"])\/[^\s:;,'")]+/g, '$1<path>');
}

function parsePruneRequestBody(payload: unknown):
  | { ok: true; value: { dryRun: boolean; maxAgeDays?: number; vacuum: boolean } }
  | { ok: false; error: string } {
  if (payload === undefined || payload === null) {
    return { ok: true, value: { dryRun: true, vacuum: false } };
  }
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid-body' };
  }
  const raw = payload as MaintenancePruneRequest;
  if (raw.dryRun !== undefined && typeof raw.dryRun !== 'boolean') {
    return { ok: false, error: 'invalid-dry-run' };
  }
  if (raw.vacuum !== undefined && typeof raw.vacuum !== 'boolean') {
    return { ok: false, error: 'invalid-vacuum' };
  }
  if (raw.maxAgeDays !== undefined) {
    if (typeof raw.maxAgeDays !== 'number' || !Number.isFinite(raw.maxAgeDays) || raw.maxAgeDays < 1) {
      return { ok: false, error: 'invalid-max-age-days' };
    }
  }
  return {
    ok: true,
    value: {
      dryRun: raw.dryRun ?? true,
      maxAgeDays: raw.maxAgeDays,
      vacuum: raw.vacuum ?? false,
    },
  };
}

/**
 * Operator maintenance and environment-repair routes (umbrella issue #4557):
 *
 *   GET  /api/maintenance/status  → disk headroom, SQLite freelist stats,
 *                                   scheduled-prune health, and read-only
 *                                   suspected orphan SwiftShader Chrome list.
 *   POST /api/maintenance/prune   → preview (`dryRun: true`, default) or run
 *                                   conservative data-directory cleanup with
 *                                   optional SQLite `vacuumIfBloated()`.
 *
 * Protected by the same loopback-or-admin-token gate as `/api/admin/*`.
 * Never auto-kills browser processes and never returns absolute `dataDir` paths.
 */
export function registerMaintenanceRoutes(app: Hono, deps: RouteDeps): void {
  const authorize = (c: Context): boolean =>
    isAuthorizedAdminRequest(getRemoteAddress(c), c.req.header(ADMIN_TOKEN_HEADER));

  app.get('/api/maintenance/status', (c) => {
    if (!authorize(c)) return c.json({ error: 'admin-forbidden' }, 403);

    const nowMs = deps.nowMs?.() ?? Date.now();
    const resource = deps.getLatestResourceStatus?.() ?? null;
    const dataDirSample = resource?.host.dataDirectory ?? null;
    const pruneHealth = deps.getMaintenancePruneHealth?.() ?? null;
    const sqlite = deps.getTaskStoreStorageStats?.() ?? null;
    const listProcesses = deps.listProcesses ?? listProcessSnapshots;
    const cwdExists = deps.maintenanceCwdExists ?? existsSync;

    const suspected = findSuspectedOrphanSwiftShaderChromes(listProcesses(), {
      now: nowMs,
      cwdExists,
    });
    const totalRssBytes = suspected.reduce((sum, entry) => sum + entry.rssBytes, 0);

    const body: MaintenanceStatusResponse = {
      schemaVersion: 'maintenance-status.v1',
      generatedAt: new Date(nowMs).toISOString(),
      cliHint: DEFAULT_CLI_HINT,
      dataDirectory: dataDirSample
        ? {
            diskFreeBytes: dataDirSample.diskFreeBytes,
            diskTotalBytes: dataDirSample.diskTotalBytes,
            diskFreePercent: dataDirSample.diskFreePercent,
            sampledAt: resource?.sampledAt ?? null,
          }
        : null,
      maintenancePrune: pruneHealth
        ? {
            enabled: pruneHealth.enabled,
            intervalHours: pruneHealth.intervalHours,
            lastRunAt: pruneHealth.lastRunAt,
            lastReclaimedBytes: pruneHealth.lastReclaimedBytes,
            lastRemovedCount: pruneHealth.lastRemovedCount,
            lastError: pruneHealth.lastError,
          }
        : null,
      sqlite,
      suspectedOrphanBrowsers: suspected.slice(0, MAX_REPORTED_ORPHAN_BROWSERS).map((entry) => ({
        pid: entry.pid,
        ageMs: entry.ageMs,
        rssBytes: entry.rssBytes,
        cwdExists: entry.cwdExists,
        reason: entry.reason,
      })),
      suspectedOrphanBrowserCount: suspected.length,
      suspectedOrphanBrowserRssBytes: totalRssBytes,
    };
    return c.json(body);
  });

  app.post('/api/maintenance/prune', async (c) => {
    if (!authorize(c)) return c.json({ error: 'admin-forbidden' }, 403);

    let rawBody: unknown = undefined;
    const text = await c.req.text();
    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text) as unknown;
      } catch {
        return c.json({ error: 'invalid-json' }, 400);
      }
    }

    const parsed = parsePruneRequestBody(rawBody);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const { dryRun, maxAgeDays, vacuum } = parsed.value;
    const runPrune = deps.runMaintenancePrune ?? planAndPruneMaintenance;
    const execute = async (): Promise<{ result: Awaited<ReturnType<typeof planAndPruneMaintenance>>; vacuumResult: TaskStoreVacuumResult | null }> => {
      const result = await runPrune({
        dataDir: deps.kookrDir,
        dryRun,
        ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
      });
      // VACUUM runs synchronously on the event loop while holding the prune lock;
      // acceptable for an explicit operator-triggered compaction.
      const vacuumResult = !dryRun && vacuum
        ? (deps.vacuumTaskStoreIfBloated?.() ?? null)
        : null;
      return { result, vacuumResult };
    };

    try {
      let outcome: { result: Awaited<ReturnType<typeof planAndPruneMaintenance>>; vacuumResult: TaskStoreVacuumResult | null };
      if (dryRun) {
        outcome = await execute();
      } else {
        const locked = await runWithMaintenancePruneLock(deps.kookrDir, execute);
        if (!locked.acquired) {
          return c.json({ error: 'maintenance-prune-in-flight' }, 409);
        }
        outcome = locked.value;
      }

      const { result, vacuumResult } = outcome;
      const items = dryRun ? result.planned : result.removed;
      const body: MaintenancePruneResponse = {
        schemaVersion: 'maintenance-prune.v1',
        dryRun,
        maxAgeDays: result.maxAgeDays,
        plannedCount: result.planned.length,
        removedCount: result.removed.length,
        reclaimedBytes: result.reclaimedBytes,
        categories: summarizeRemovalsByKind(items),
        warningsCount: result.warnings.length,
        warnings: result.warnings
          .slice(0, MAX_REPORTED_WARNINGS)
          .map((warning) => sanitizeWarning(warning, deps.kookrDir)),
        vacuum: vacuumResult,
      };
      return c.json(body);
    } catch (err) {
      console.error('[maintenance] prune endpoint failed:', err);
      return c.json({ error: 'maintenance-prune-failed' }, 500);
    }
  });
}
