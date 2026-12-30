import React, { useMemo, useState } from 'react';
import type { ClientMessage } from '../../../shared/protocol.js';
import { useKookrStore } from '../../store/useStore.js';
import {
  evaluateDetectorQuarantine,
  formatTtlRemaining,
  getDetectorLabel,
  restoreQuarantinedDetector,
  setQuarantineTtl,
  useAnomalyTelemetry,
  type DetectionStats,
  type QuarantineTtlDays,
} from '../insights/detector-quarantine.js';
import { Badge, Button } from '../ui/index.js';

export interface DetectorQuarantinePanelProps {
  /** Optional externally supplied stats; when omitted, polls `/api/anomaly-stats`. */
  stats?: DetectionStats | null;
  /** Optional WebSocket send callback enabling manual circuit-breaker `Rearm`. */
  send?: (msg: ClientMessage) => void;
  /** Inspect a detector's diagnostic trace. */
  onInspectTrace?: (detectorType: string) => void;
  /** Navigate to the Canonical Audit Log filtered to `?source=policy` or `?source=breaker`. */
  onOpenAuditLog?: (source: 'policy' | 'breaker') => void;
  /** Compact mode for the right-hand card inside `InsightsView`. */
  compact?: boolean;
  className?: string;
}

const CIRCUIT_BREAKER_LABELS: Record<string, string> = {
  llm: 'Helper LLM',
  github: 'GitHub',
  'hook-watcher': 'Hook Watcher',
  stt: 'Speech-to-Text',
  tts: 'Text-to-Speech',
  'terminal-pty': 'Terminal PTY',
};

const CIRCUIT_BREAKER_ACRONYMS: Record<string, string> = {
  llm: 'LLM',
  pty: 'PTY',
  stt: 'STT',
  tts: 'TTS',
  api: 'API',
  mcp: 'MCP',
  cli: 'CLI',
  url: 'URL',
};

/**
 * Format a raw circuit-breaker registry key (for example `"llm"` or `"hook-watcher"`)
 * into a readable row label without mutating the raw key sent to backend messages.
 */
function formatCircuitBreakerLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return name;
  const lowerTrimmed = trimmed.toLowerCase();
  if (Object.hasOwn(CIRCUIT_BREAKER_LABELS, lowerTrimmed)) {
    return CIRCUIT_BREAKER_LABELS[lowerTrimmed]!;
  }
  const formatted = trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (Object.hasOwn(CIRCUIT_BREAKER_ACRONYMS, lower)) {
        return CIRCUIT_BREAKER_ACRONYMS[lower]!;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
  return formatted || name;
}

function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/**
 * Displays auto-shadowed noisy detectors (`>20%` fire rate over `>=20` checks),
 * healthy detector rates, and live circuit-breaker states with `Rearm` controls
 * (Wave 3, I-06). Every `Restore` and TTL update records an idempotent policy
 * `GuardedEvent` into the Canonical Audit Log.
 */
export function DetectorQuarantinePanel({
  stats: statsProp,
  send,
  onInspectTrace,
  onOpenAuditLog,
  compact = false,
  className,
}: DetectorQuarantinePanelProps): React.ReactElement {
  const shouldPoll = statsProp === undefined;
  const telemetry = useAnomalyTelemetry(30_000, shouldPoll);
  const breakers = useKookrStore((state) => state.circuitBreakers);
  const [policyRevision, setPolicyRevision] = useState(0);
  const [lastRestoredNotice, setLastRestoredNotice] = useState<{ label: string; baselineIso: string } | null>(null);

  const effectiveStats = shouldPoll ? telemetry.stats : statsProp;

  const evaluation = useMemo(
    () => {
      // Touch policyRevision so local restores / TTL updates recompute synchronously.
      void policyRevision;
      return evaluateDetectorQuarantine(effectiveStats, Date.now(), {
        persist: effectiveStats !== null && effectiveStats !== undefined,
      });
    },
    [effectiveStats, policyRevision],
  );

  function handleRestore(detectorType: string): void {
    const updated = restoreQuarantinedDetector(detectorType, Date.now());
    if (updated) {
      setLastRestoredNotice({
        label: getDetectorLabel(detectorType),
        baselineIso: updated.liveForwardBaselineIso ?? updated.restoredAtIso ?? new Date().toISOString(),
      });
      setPolicyRevision((rev) => rev + 1);
    }
  }

  function handleTtlChange(detectorType: string, nextTtl: QuarantineTtlDays): void {
    const updated = setQuarantineTtl(detectorType, nextTtl, Date.now());
    if (updated) {
      setPolicyRevision((rev) => rev + 1);
    }
  }

  const openBreakers = breakers.filter((breaker) => breaker.state !== 'closed');
  const visibleHealthy = compact
    ? evaluation.healthyDetectors.slice(0, 4)
    : evaluation.healthyDetectors;

  const classes = ['quarantine-panel', className].filter(Boolean).join(' ');

  return (
    <div className={classes} data-testid="detector-quarantine-panel">
      {telemetry.error && shouldPoll && (
        <div className="insights-status-banner insights-status-banner--error" role="alert">
          {`Unable to load detector telemetry: ${telemetry.error}`}
        </div>
      )}

      {lastRestoredNotice && (
        <div
          className="quarantine-feedback"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="quarantine-restore-notice"
        >
          <span>
            {`Restored ${lastRestoredNotice.label}. Recorded in Audit Log. Live-forward restore active from ${lastRestoredNotice.baselineIso} (existing findings stay visible; no Inbox backfill).`}
          </span>
          {onOpenAuditLog && (
            <button
              type="button"
              className="insights-link-btn"
              onClick={() => onOpenAuditLog('policy')}
            >
              Open Audit Log
            </button>
          )}
        </div>
      )}

      {telemetry.loading && shouldPoll && effectiveStats === null ? (
        <div className="insights-empty" role="status">Loading detector telemetry…</div>
      ) : null}

      {!telemetry.loading && effectiveStats === null && !telemetry.error && (
        <div className="insights-empty" role="status">No detector telemetry reported yet.</div>
      )}

      {evaluation.activeQuarantines.map((entry) => {
        const label = getDetectorLabel(entry.detectorType);
        const ttlLabel = formatTtlRemaining(entry.expiresAtIso);
        return (
          <div
            key={entry.detectorType}
            className="quarantine-card"
            data-testid={`quarantine-card-${entry.detectorType}`}
          >
            <div className="quarantine-card__head">
              <span className="quarantine-card__title">
                {`${label} \u00B7 ${formatRate(entry.fireRate)} fire rate`}
              </span>
              <Badge tone="degraded" icon={false}>
                {`Shadowed \u00B7 TTL ${ttlLabel}`}
              </Badge>
            </div>
            <p className="quarantine-card__body">
              {`${entry.fires.toLocaleString()} / ${entry.checks.toLocaleString()} checks fired. Auto-muted so health pills reflect real outages. Re-evaluates on TTL expiry.`}
            </p>
            <div className="quarantine-card__actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => handleRestore(entry.detectorType)}
              >
                Restore
              </Button>
              <label className="sr-only" htmlFor={`quarantine-ttl-${entry.detectorType}`}>
                {`Quarantine TTL for ${label}`}
              </label>
              <select
                id={`quarantine-ttl-${entry.detectorType}`}
                className="quarantine-ttl-select"
                aria-label={`Quarantine TTL for ${label}`}
                value={entry.ttlDays}
                onChange={(event) => handleTtlChange(
                  entry.detectorType,
                  Number(event.target.value) === 14 ? 14 : 7,
                )}
              >
                <option value={7}>7d TTL</option>
                <option value={14}>14d TTL</option>
              </select>
              {onInspectTrace && (
                <button
                  type="button"
                  className="insights-link-btn"
                  onClick={() => onInspectTrace(entry.detectorType)}
                >
                  Inspect trace
                </button>
              )}
            </div>
          </div>
        );
      })}

      {(evaluation.unshadowedHighFireDetectors.length > 0 || visibleHealthy.length > 0) && (
        <div className="quarantine-list">
          {evaluation.unshadowedHighFireDetectors.map((row) => (
            <div key={row.detectorType} className="quarantine-row">
              <span className="quarantine-row__name">{row.label}</span>
              {row.excludedFromShadow ? (
                <Badge tone="critical" icon="lock">
                  Auth/Outage · unshadowed
                </Badge>
              ) : (
                <Badge
                  tone="degraded"
                  icon={false}
                >
                  {row.liveForwardBaselineIso
                    ? 'Restored · live-forward'
                    : 'Restored · noisy'}
                </Badge>
              )}
              <span className="quarantine-row__rate quarantine-row__rate--noisy">
                {formatRate(row.fireRate)}
              </span>
            </div>
          ))}
          {visibleHealthy.map((row) => (
            <div key={row.detectorType} className="quarantine-row">
              <span className="quarantine-row__name">{row.label}</span>
              <span className="quarantine-row__fires">
                {`${row.fires.toLocaleString()} fire${row.fires === 1 ? '' : 's'} / ${row.checks.toLocaleString()}`}
              </span>
              <span className="quarantine-row__rate">{formatRate(row.fireRate)}</span>
            </div>
          ))}
        </div>
      )}

      {effectiveStats !== null
        && evaluation.activeQuarantines.length === 0
        && evaluation.unshadowedHighFireDetectors.length === 0
        && evaluation.healthyDetectors.length === 0 && (
        <div className="insights-empty" role="status">No detection checks recorded yet.</div>
      )}

      {/* Circuit Breakers section */}
      {breakers.length === 0 ? (
        <div className="quarantine-breaker-row">
          <span className="quarantine-row__name">Circuit Breakers (0)</span>
          <span className="quarantine-row__fires">No circuit breakers reported yet</span>
        </div>
      ) : compact && openBreakers.length === 0 ? (
        <div className="quarantine-breaker-row">
          <span className="quarantine-row__name">{`Circuit Breakers (${breakers.length})`}</span>
          <span className="quarantine-row__fires">healthy</span>
          <span className="quarantine-row__rate">CLOSED</span>
        </div>
      ) : (
        <div className="quarantine-list" aria-label="Circuit breakers">
          <h4 className="quarantine-section-heading">Circuit Breakers</h4>
          {breakers.map((breaker) => {
            const isOpen = breaker.state !== 'closed';
            const stateTone = breaker.state === 'open'
              ? 'quarantine-row__rate--open'
              : breaker.state === 'half-open'
                ? 'quarantine-row__rate--noisy'
                : '';
            return (
              <div key={breaker.name} className="quarantine-breaker-row">
                <span className="quarantine-row__name">{formatCircuitBreakerLabel(breaker.name)}</span>
                <span className={`quarantine-row__rate ${stateTone}`}>
                  {breaker.state.toUpperCase()}
                </span>
                {isOpen && send && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => send({ type: 'rearmCircuitBreaker', name: breaker.name })}
                  >
                    Rearm
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
