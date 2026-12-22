/**
 * Wire contracts for the read-only maintenance status and preview/execute
 * prune endpoints (`GET /api/maintenance/status`, `POST /api/maintenance/prune`).
 *
 * Added under umbrella issue #4557 (Slice 6) so operators can inspect data-dir
 * disk headroom, SQLite freelist bloat, and suspected orphaned headless Chrome
 * processes — and preview or run conservative maintenance cleanup — straight
 * from the Diagnostics dialog without SSHing into a shell.
 */

export interface TaskStoreStorageStats {
  pageCount: number;
  freelistCount: number;
  pageSize: number;
  /** Fraction in [0, 1] of total SQLite pages currently on the freelist. */
  freelistRatio: number;
}

export interface TaskStoreVacuumResult {
  vacuumed: boolean;
  pageCount: number;
  freelistCount: number;
  reclaimedBytes: number;
}

export type SuspectedOrphanBrowserReason = 'deleted-cwd' | 'long-lived-swiftshader';

export interface SuspectedOrphanBrowser {
  pid: number;
  ageMs: number | null;
  rssBytes: number;
  cwd: string | null;
  cwdExists: boolean;
  reason: SuspectedOrphanBrowserReason;
}

export interface MaintenanceDataDirectoryStatus {
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  diskFreePercent: number | null;
  sampledAt: string | null;
}

export interface MaintenancePruneScheduleSummary {
  enabled: boolean;
  intervalHours: number;
  lastRunAt: string | null;
  lastReclaimedBytes: number | null;
  lastRemovedCount: number | null;
  lastError: string | null;
}

export interface MaintenanceStatusResponse {
  schemaVersion: 'maintenance-status.v1';
  generatedAt: string;
  cliHint: string;
  dataDirectory: MaintenanceDataDirectoryStatus | null;
  maintenancePrune: MaintenancePruneScheduleSummary | null;
  sqlite: TaskStoreStorageStats | null;
  /** Advisory list capped at 20 entries (largest RSS first). Never auto-killed. */
  suspectedOrphanBrowsers: SuspectedOrphanBrowser[];
  suspectedOrphanBrowserCount: number;
  suspectedOrphanBrowserRssBytes: number;
}

export interface MaintenancePruneCategorySummary {
  kind: string;
  count: number;
  bytes: number;
}

export interface MaintenancePruneRequest {
  /** Defaults to true (read-only preview) when omitted. */
  dryRun?: boolean;
  /** Optional positive age threshold override in days. */
  maxAgeDays?: number;
  /** When `dryRun` is false and this is true, also invoke `vacuumIfBloated()`. */
  vacuum?: boolean;
}

export interface MaintenancePruneResponse {
  schemaVersion: 'maintenance-prune.v1';
  dryRun: boolean;
  maxAgeDays: number;
  plannedCount: number;
  removedCount: number;
  /** Total reclaimable bytes (dry-run) or reclaimed bytes (execute). */
  reclaimedBytes: number;
  categories: MaintenancePruneCategorySummary[];
  warningsCount: number;
  /** Capped sample of non-fatal sweep warnings. */
  warnings: string[];
  vacuum: TaskStoreVacuumResult | null;
}
