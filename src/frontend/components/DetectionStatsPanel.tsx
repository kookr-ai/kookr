import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useKookrStore } from '../store/useStore.js';
import type { DiagnosticFinding, DiagnosticReport } from '../store/store-types.js';
import { formatDetectionStatsSummary } from './detection-stats-format.js';
import { getAnomalyStats, runDiagnostic } from '../api/index.js';
import { useVisibleInterval } from '../hooks/useVisibleInterval.js';

interface DetectionStats {
  checks: Record<string, number>;
  fires: Record<string, number>;
  falsePositives: Record<string, number>;
  falseNegatives?: Record<string, number>;
}

// Plain-language explainers for the detection-quality metrics. Without these
// the panel shows bare "N FP" / "N FN" / "x% fire rate" values an operator
// can't act on — especially a new user who doesn't know the abbreviations
// (issue #3001). Mirrors the quota explainer pattern in UsageSummary.tsx.
const FP_EXPLAINER =
  'False positives — detections the operator dismissed as not a real problem. Lower is better.';
const FN_EXPLAINER =
  'False negatives — real problems the detector missed, later reported by the operator. Lower is better.';
const FIRE_RATE_EXPLAINER =
  'Fire rate — the share of checks that raised a detection (fires ÷ checks). Not inherently good or bad; read it alongside FP and FN.';

const LABEL: Record<string, string> = {
  needs_input: 'Needs Input',
  permission_blocked: 'Permission',

  repeated_error: 'Repeated Error',
  merge_conflict: 'Merge Conflict',
  stale_agent: 'Stale Agent',
  hook_disconnected: 'Hook Disconnected',
  hook_missing: 'Hook Missing',
  backend_unreachable: 'Backend Unreachable',
  api_error: 'API Error',
};

function useDetectionStats(intervalMs = 30_000): DetectionStats | null {
  const [stats, setStats] = useState<DetectionStats | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchStats = useCallback(async () => {
    try {
      const next = await getAnomalyStats<DetectionStats>();
      if (mountedRef.current) setStats(next);
    } catch { /* ignore network errors */ }
  }, []);

  useVisibleInterval(() => { void fetchStats(); }, intervalMs);

  return stats;
}

function DiagnosticFindingRow({ finding }: { finding: DiagnosticFinding }) {
  const [showDetail, setShowDetail] = useState(false);
  const icon = finding.severity === 'critical' ? '\u274C' : '\u26A0\uFE0F';

  return (
    <div
      className={`diagnostic-finding diagnostic-finding--${finding.severity}`}
      onClick={() => setShowDetail(!showDetail)}
    >
      <div className="diagnostic-finding-header">
        <span className="diagnostic-finding-icon">{icon}</span>
        <span className="diagnostic-finding-title">{finding.title}</span>
      </div>
      {showDetail && (
        <div className="diagnostic-finding-detail">
          <div className="diagnostic-finding-description">{finding.description}</div>
          <div className="diagnostic-finding-meta">
            Scope: {finding.scope} | Observed: {finding.observed.toLocaleString()} | Threshold: {finding.threshold.toLocaleString()}
          </div>
        </div>
      )}
    </div>
  );
}

function DiagnosticSection({ hideHealthyBadge = false }: { hideHealthyBadge?: boolean }) {
  const diagnosticReport = useKookrStore((s) => s.diagnosticReport);
  const [lastError, setLastError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const findings = diagnosticReport?.findings ?? [];
  const hasFindings = findings.length > 0;
  const hasCritical = findings.some((f) => f.severity === 'critical');

  async function handleRunNow() {
    setRunning(true);
    try {
      const { ok, status, body } = await runDiagnostic();
      if (ok) {
        useKookrStore.getState().handleDiagnosticReport(body?.report as DiagnosticReport);
        setLastError(null);
      } else {
        setLastError(`HTTP ${status}`);
      }
    } catch (err) {
      setLastError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="diagnostic-section">
      <div className="diagnostic-status-row">
        {hasFindings ? (
          <span className={`diagnostic-badge diagnostic-badge--${hasCritical ? 'critical' : 'warning'}`}>
            {findings.length} issue{findings.length !== 1 ? 's' : ''}
          </span>
        ) : hideHealthyBadge ? null : (
          <span className="diagnostic-badge diagnostic-badge--healthy">System healthy</span>
        )}
        {diagnosticReport && (
          <span className="diagnostic-timestamp">
            {new Date(diagnosticReport.timestamp).toLocaleTimeString()}
          </span>
        )}
        <button
          className="diagnostic-run-btn"
          onClick={handleRunNow}
          disabled={running}
          title="Run self-diagnostic now"
        >
          {running ? 'Running...' : 'Run diagnostic'}
        </button>
      </div>
      {lastError && (
        <div className="diagnostic-error">Diagnostic error: {lastError}</div>
      )}
      {hasFindings && (
        <div className="diagnostic-findings">
          {findings.map((f, i) => (
            <DiagnosticFindingRow key={`${f.checkId}-${f.scope}-${i}`} finding={f} />
          ))}
        </div>
      )}
    </div>
  );
}

interface DetectionStatsPanelProps {
  defaultExpanded?: boolean;
  showEmpty?: boolean;
  /** Suppress the legacy "System healthy" pill when a parent banner owns health rollup. */
  hideHealthyBadge?: boolean;
}

export function DetectionStatsPanel({
  defaultExpanded = false,
  showEmpty = false,
  hideHealthyBadge = false,
}: DetectionStatsPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const stats = useDetectionStats();
  const serverStartedAt = useKookrStore((s) => s.serverStartedAt);
  const diagnosticReport = useKookrStore((s) => s.diagnosticReport);

  if (!stats) {
    if (!showEmpty) return null;
    return (
      <div className="detection-stats-section">
        <div className="section-header">
          <span className="section-chevron"> </span>
          <span className="stats-label">Detection Stats</span>
        </div>
        <div className="detection-stats-body">
          <div className="stats-row muted">Loading detection stats...</div>
        </div>
      </div>
    );
  }

  const totalFires = Object.values(stats.fires).reduce((a, b) => a + b, 0);
  const totalChecks = Object.values(stats.checks).reduce((a, b) => a + b, 0);

  // Nothing detected yet — don't clutter the panel
  if (totalChecks === 0 && !showEmpty) return null;

  // Show any detector type that has fired OR has user feedback (FP/FN). A type
  // can have 0 fires but >0 FNs when the user reported a missed finding for it.
  const allTypes = new Set<string>([
    ...Object.keys(stats.fires).filter((t) => (stats.fires[t] ?? 0) > 0),
    ...Object.keys(stats.falseNegatives ?? {}).filter((t) => (stats.falseNegatives?.[t] ?? 0) > 0),
  ]);
  const firedTypes = Array.from(allTypes)
    .map((type) => [type, stats.fires[type] ?? 0] as [string, number])
    .sort(([, a], [, b]) => b - a);

  const diagnosticFindings = diagnosticReport?.findings ?? [];
  const hasDiagnosticIssues = diagnosticFindings.length > 0;
  const hasCritical = diagnosticFindings.some((f) => f.severity === 'critical');

  return (
    <div className="detection-stats-section">
      <button
        type="button"
        className="section-header detection-stats-header"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <span className="section-chevron">{expanded ? '\u25BE' : '\u25B8'}</span>
        <span className="stats-label">
          Detection Stats
          {hasDiagnosticIssues && (
            <span className={`diagnostic-header-badge diagnostic-header-badge--${hasCritical ? 'critical' : 'warning'}`}>
              {diagnosticFindings.length} {hasCritical ? 'critical' : 'warning'}
            </span>
          )}
          <span className="stats-summary">
            {formatDetectionStatsSummary(totalFires, serverStartedAt)}
          </span>
        </span>
      </button>
      {expanded && (
        <div className="detection-stats-body">
          <DiagnosticSection hideHealthyBadge={hideHealthyBadge} />
          {totalChecks === 0 ? (
            <div className="stats-row muted">No detection checks recorded yet</div>
          ) : firedTypes.length === 0 && (
            <div className="stats-row muted">No anomalies detected yet ({totalChecks} checks run)</div>
          )}
          {firedTypes.map(([type, fires]) => {
            const checks = stats.checks[type] ?? 0;
            const fp = stats.falsePositives?.[type] ?? 0;
            const fn = stats.falseNegatives?.[type] ?? 0;
            const rate = checks > 0 ? ((fires / checks) * 100).toFixed(1) : '0';
            return (
              <div key={type} className="stats-row">
                <span className="stats-type">{LABEL[type] ?? type}</span>
                <span className="stats-count">{fires}</span>
                {fp > 0 && (
                  <span
                    className="stats-fp"
                    title={FP_EXPLAINER}
                    aria-label={`${fp} false positives. ${FP_EXPLAINER}`}
                  >
                    {fp} FP
                  </span>
                )}
                {fn > 0 && (
                  <span
                    className="stats-fn"
                    title={FN_EXPLAINER}
                    aria-label={`${fn} false negatives. ${FN_EXPLAINER}`}
                  >
                    {fn} FN
                  </span>
                )}
                <span
                  className="stats-checks"
                  title={FIRE_RATE_EXPLAINER}
                  aria-label={`${checks} checks, the fire-rate denominator.`}
                >
                  {checks} checks
                </span>
                <span
                  className="stats-rate"
                  title={FIRE_RATE_EXPLAINER}
                  aria-label={`${rate}% fire rate. ${FIRE_RATE_EXPLAINER}`}
                >
                  {rate}% fire rate
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
