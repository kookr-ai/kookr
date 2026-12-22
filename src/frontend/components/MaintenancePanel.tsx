import React, { useCallback, useEffect, useState } from 'react';
import type {
  MaintenancePruneResponse,
  MaintenanceStatusResponse,
} from '../../shared/contracts/maintenance.js';
import { getMaintenanceStatus, runMaintenancePrune } from '../api/index.js';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

function formatAgeMs(ageMs: number | null): string {
  if (ageMs === null) return 'unknown age';
  if (ageMs >= 3_600_000) return `${(ageMs / 3_600_000).toFixed(1)}h`;
  if (ageMs >= 60_000) return `${Math.round(ageMs / 60_000)}m`;
  return `${Math.max(1, Math.round(ageMs / 1_000))}s`;
}

function formatPercent(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown';
  return `${Math.round(value * 10) / 10}%`;
}

export interface MaintenancePanelProps {
  loadStatus?: (signal?: AbortSignal) => Promise<MaintenanceStatusResponse>;
  runPrune?: typeof runMaintenancePrune;
}

export function MaintenancePanel({
  loadStatus = getMaintenanceStatus,
  runPrune = runMaintenancePrune,
}: MaintenancePanelProps) {
  const [status, setStatus] = useState<MaintenanceStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'preview' | 'run' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pruneResult, setPruneResult] = useState<MaintenancePruneResponse | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setStatusError(null);
    try {
      const next = await loadStatus(signal);
      if (!signal?.aborted) setStatus(next);
    } catch {
      if (!signal?.aborted) {
        setStatus(null);
        setStatusError('Maintenance status is unavailable.');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [loadStatus]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const handlePreview = useCallback(async () => {
    setBusy('preview');
    setActionError(null);
    try {
      const res = await runPrune({ dryRun: true });
      if (!res.ok || !res.body || !('schemaVersion' in res.body)) {
        const message = res.body && 'error' in res.body && res.body.error
          ? res.body.error
          : `HTTP ${res.status}`;
        setActionError(`Preview failed: ${message}`);
        return;
      }
      setPruneResult(res.body);
    } catch {
      setActionError('Preview failed: request error.');
    } finally {
      setBusy(null);
    }
  }, [runPrune]);

  const handleRunCleanup = useCallback(async () => {
    const confirmed = window.confirm(
      'Run maintenance cleanup now? This removes aged logs, ledgers, playbook-state runs, reports, expired settings/stop-nudge files, and temp files, and compacts tasks.sqlite if at least 50% empty. Live session files and browser processes are never touched.',
    );
    if (!confirmed) return;

    setBusy('run');
    setActionError(null);
    try {
      const res = await runPrune({ dryRun: false, vacuum: true });
      if (!res.ok || !res.body || !('schemaVersion' in res.body)) {
        const message = res.body && 'error' in res.body && res.body.error
          ? res.body.error
          : `HTTP ${res.status}`;
        setActionError(`Cleanup failed: ${message}`);
        return;
      }
      setPruneResult(res.body);
      void refresh();
    } catch {
      setActionError('Cleanup failed: request error.');
    } finally {
      setBusy(null);
    }
  }, [refresh, runPrune]);

  const sqlite = status?.sqlite ?? null;
  const sqliteTotalBytes = sqlite ? sqlite.pageCount * sqlite.pageSize : 0;
  const sqliteBloated = Boolean(sqlite && sqlite.pageCount >= 256 && sqlite.freelistRatio >= 0.5);
  const orphanCount = status?.suspectedOrphanBrowserCount ?? 0;

  return (
    <section className="detection-stats-section maintenance-section" aria-label="Maintenance & Repair">
      <div className="maintenance-header">
        <span className="stats-label">Maintenance &amp; Repair</span>
        <div className="maintenance-actions">
          <button
            type="button"
            className="audio-alert-test-btn"
            onClick={() => { void refresh(); }}
            disabled={loading || busy !== null}
          >
            Refresh
          </button>
          <button
            type="button"
            className="audio-alert-test-btn"
            onClick={() => { void handlePreview(); }}
            disabled={busy !== null}
          >
            {busy === 'preview' ? 'Previewing…' : 'Preview Cleanup'}
          </button>
          <button
            type="button"
            className="audio-alert-test-btn maintenance-run-btn"
            onClick={() => { void handleRunCleanup(); }}
            disabled={busy !== null}
          >
            {busy === 'run' ? 'Cleaning…' : 'Run Cleanup'}
          </button>
        </div>
      </div>

      <div className="maintenance-body" aria-live="polite">
        {statusError ? <div className="diagnostic-error">{statusError}</div> : null}
        {actionError ? <div className="diagnostic-error">{actionError}</div> : null}
        {loading && !status ? <div className="diagnostic-muted">Checking storage and processes…</div> : null}

        {status ? (
          <div className="maintenance-metrics">
            <div className="maintenance-metric">
              <span className="maintenance-metric-label">Disk free</span>
              <span>
                {status.dataDirectory?.diskFreePercent !== null && status.dataDirectory?.diskFreePercent !== undefined
                  ? `${formatPercent(status.dataDirectory.diskFreePercent)} (${formatBytes(status.dataDirectory.diskFreeBytes ?? 0)})`
                  : 'unknown'}
              </span>
            </div>
            <div className="maintenance-metric">
              <span className="maintenance-metric-label">tasks.sqlite</span>
              <span className={sqliteBloated ? 'maintenance-warn' : undefined}>
                {sqlite
                  ? `${formatBytes(sqliteTotalBytes)} (${Math.round(sqlite.freelistRatio * 100)}% free)`
                  : 'JSON mode / unavailable'}
              </span>
            </div>
            <div className="maintenance-metric">
              <span className="maintenance-metric-label">Scheduled prune</span>
              <span>
                {status.maintenancePrune
                  ? (status.maintenancePrune.enabled
                    ? `Every ${status.maintenancePrune.intervalHours}h`
                    : 'Disabled')
                  : 'Unavailable'}
                {status.maintenancePrune?.lastReclaimedBytes !== null && status.maintenancePrune?.lastReclaimedBytes !== undefined
                  ? ` · last ${formatBytes(status.maintenancePrune.lastReclaimedBytes)}`
                  : ''}
              </span>
            </div>
            <div className="maintenance-metric">
              <span className="maintenance-metric-label">Suspected orphan browsers</span>
              <span className={orphanCount > 0 ? 'maintenance-warn' : undefined}>
                {orphanCount > 0
                  ? `${orphanCount} (${formatBytes(status.suspectedOrphanBrowserRssBytes)} RSS, read-only)`
                  : 'None detected'}
              </span>
            </div>
          </div>
        ) : null}

        {status && orphanCount > 0 ? (
          <div className="maintenance-orphans">
            <div className="diagnostic-muted">
              Advisory only — Kookr never auto-kills browser processes. Verify before stopping manually.
            </div>
            {status.suspectedOrphanBrowsers.map((proc) => (
              <div key={proc.pid} className="maintenance-row">
                <span>PID {proc.pid}</span>
                <span>{formatBytes(proc.rssBytes)} RSS</span>
                <span>{formatAgeMs(proc.ageMs)}</span>
                <span>{proc.reason === 'deleted-cwd' ? 'deleted cwd' : 'long-lived swiftshader'}</span>
              </div>
            ))}
          </div>
        ) : null}

        {pruneResult ? (
          <div className="maintenance-result">
            <div className="maintenance-result-summary">
              {pruneResult.dryRun
                ? `Preview: ${pruneResult.plannedCount} item(s) would free ${formatBytes(pruneResult.reclaimedBytes)} (> ${pruneResult.maxAgeDays}d).`
                : `Cleaned ${pruneResult.removedCount} item(s), freeing ${formatBytes(pruneResult.reclaimedBytes)}.`}
              {pruneResult.vacuum
                ? (pruneResult.vacuum.vacuumed
                  ? ` Compacted tasks.sqlite (${formatBytes(pruneResult.vacuum.reclaimedBytes)} reclaimed).`
                  : ' tasks.sqlite did not need compaction.')
                : ''}
              {pruneResult.warningsCount > 0 ? ` ${pruneResult.warningsCount} warning(s).` : ''}
            </div>
            {pruneResult.categories.length > 0 ? (
              <div className="maintenance-categories">
                {pruneResult.categories.map((cat) => (
                  <div key={cat.kind} className="maintenance-row">
                    <span>{cat.kind}</span>
                    <span>{cat.count} item(s)</span>
                    <span>{formatBytes(cat.bytes)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {status ? (
          <div className="diagnostic-muted">CLI: {status.cliHint}</div>
        ) : null}
      </div>
    </section>
  );
}
