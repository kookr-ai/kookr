import React, { useMemo, useRef, useState } from 'react';
import type { ClientMessage } from '../../shared/protocol.js';
import {
  HEALTH_SUMMARY_LEVELS,
  compareHealthSeverity,
  type HealthSummary,
  type HealthSummaryLevel,
} from '../../shared/contracts/health-rollup.js';
import { useKookrStore } from '../store/useStore.js';
import type { ControlPlaneHealthStatus } from '../store/store-types.js';
import { useFleetVitalsStale } from './FleetVitals.js';
import {
  useResourceStatusStale,
  useSystemAttentionReasons,
} from './SystemStatusDetails.js';
import {
  getDetectorLabel,
  useAnomalyTelemetry,
  type DetectorMetricRow,
  type QuarantineRecord,
} from './insights/detector-quarantine.js';
import { DetectionStatsPanel } from './DetectionStatsPanel.js';
import { SessionHealthPanel } from './SessionHealthPanel.js';
import { CircuitBreakerPanel } from './CircuitBreakerPanel.js';
import { AudioAlertsPanel } from './AudioAlertsPanel.js';
import { MaintenancePanel } from './MaintenancePanel.js';
import { FindingEvidenceDiagnosticsPanel } from './FindingEvidenceDiagnosticsPanel.js';
import { LiveFrictionCalibrationPanel } from './LiveFrictionCalibrationPanel.js';
import type { OutcomeLedgerProjectOption } from './OutcomeLedgerPanel.js';
import { PipelineStarvationPanel } from './PipelineStarvationPanel.js';
import { LessonYieldPanel } from './LessonYieldPanel.js';
import { CanonicalAuditLogView } from './system/CanonicalAuditLogView.js';
import { Icon, type IconName } from './ui/index.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import '../styles/features-r3-system.css';

export type OperationsTab = 'health' | 'audit' | 'maintenance';

export interface DiagnosticsHealthReason {
  code: string;
  level: HealthSummaryLevel;
  label: string;
}

export interface DiagnosticsHealthRollupInput {
  connected: boolean;
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  attentionReasons: readonly string[];
  circuitBreakers: ReadonlyArray<{ name: string; state: string }>;
  watchdogPressure: boolean;
  cpuPercent: number | null;
  vramPercent: number | null;
  activeQuarantines: readonly QuarantineRecord[];
  unshadowedHighFireDetectors: readonly DetectorMetricRow[];
  anomalyTelemetryError?: string | null;
  anomalyTelemetryLoading?: boolean;
  diagnosticFindings: ReadonlyArray<{ title: string; severity: string }>;
  controlPlane: ControlPlaneHealthStatus | null;
  healthError: string | null;
  overrideSummary?: HealthSummary;
}

export interface DiagnosticsHealthRollup {
  summary: HealthSummary;
  level: HealthSummaryLevel;
  label: string;
  icon: IconName;
  reasons: DiagnosticsHealthReason[];
}

const HEALTH_LEVEL_LABELS: Record<HealthSummaryLevel, string> = {
  offline: 'Offline',
  error: 'Error',
  degraded: 'Degraded',
  shadowed: 'Shadowed',
  awaiting: 'Awaiting',
  healthy: 'System healthy',
};

const HEALTH_LEVEL_ICONS: Record<HealthSummaryLevel, IconName> = {
  offline: 'error',
  error: 'error',
  degraded: 'warning',
  shadowed: 'warning',
  awaiting: 'clock',
  healthy: 'check',
};

function slugifyReasonCode(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'attention';
}

/**
 * Compute the single authoritative health rollup for Diagnostics using the
 * shared `HEALTH_SUMMARY_LEVELS` ranking. Never reports `healthy` while the
 * WebSocket is offline, the relay or health endpoint failed, a circuit breaker
 * is open, any system attention reason is raised, or a noisy detector is
 * shadowed or unshadowed above threshold.
 */
export function computeDiagnosticsHealthRollup(
  input: DiagnosticsHealthRollupInput,
): DiagnosticsHealthRollup {
  const reasons: DiagnosticsHealthReason[] = [];
  const seenCodes = new Set<string>();
  const pushReason = (level: HealthSummaryLevel, code: string, label: string): void => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    reasons.push({ code, level, label });
  };

  if (!input.connected) {
    pushReason('offline', 'websocket_offline', 'Dashboard WebSocket disconnected');
  }
  if (input.healthError) {
    pushReason('error', 'health_endpoint_error', `Health endpoint error: ${input.healthError}`);
  }
  if (input.relayStatus === 'error') {
    pushReason('error', 'relay_error', 'Hosted relay error');
  }
  if (input.controlPlane) {
    if (input.controlPlane.collectionStatus === 'unavailable' || input.controlPlane.source === 'unavailable') {
      pushReason('error', 'control_plane_unavailable', 'Control-plane health unavailable');
    } else if (input.controlPlane.collectionStatus === 'degraded') {
      const affected = [
        ...input.controlPlane.timedOutComponents,
        ...input.controlPlane.erroredComponents,
      ];
      const suffix = affected.length > 0 ? ` (${affected.join(', ')})` : '';
      pushReason('degraded', 'control_plane_degraded', `Control-plane health degraded${suffix}`);
    }
  }
  for (const breaker of input.circuitBreakers) {
    if (breaker.state === 'open') {
      pushReason('error', `breaker_open:${breaker.name}`, `Circuit breaker open: ${breaker.name}`);
    } else if (breaker.state !== 'closed') {
      pushReason(
        'degraded',
        `breaker_${breaker.state}:${breaker.name}`,
        `Circuit breaker ${breaker.state}: ${breaker.name}`,
      );
    }
  }
  if (input.watchdogPressure) {
    pushReason('degraded', 'watchdog_pressure', 'Host pressure while the resource watchdog is off');
  }
  if (input.cpuPercent != null && Number.isFinite(input.cpuPercent) && input.cpuPercent >= 90) {
    pushReason('degraded', 'cpu_high', `CPU high (${Math.round(input.cpuPercent)}%)`);
  }
  if (input.vramPercent != null && Number.isFinite(input.vramPercent) && input.vramPercent >= 90) {
    pushReason('degraded', 'vram_high', `VRAM high (${Math.round(input.vramPercent)}%)`);
  }
  for (const finding of input.diagnosticFindings) {
    const level: HealthSummaryLevel = finding.severity === 'critical' ? 'error' : 'degraded';
    pushReason(level, `diagnostic:${slugifyReasonCode(finding.title)}`, `Diagnostic: ${finding.title}`);
  }
  for (const detector of input.unshadowedHighFireDetectors) {
    const pct = (detector.fireRate * 100).toFixed(1);
    const qualifier = detector.excludedFromShadow ? 'auth/outage, unshadowed' : 'restored noisy';
    pushReason(
      'degraded',
      `detector_noisy:${detector.detectorType}`,
      `${detector.label} · ${pct}% (${qualifier})`,
    );
  }
  for (const entry of input.activeQuarantines) {
    const pct = (entry.fireRate * 100).toFixed(1);
    pushReason(
      'shadowed',
      `detector_shadowed:${entry.detectorType}`,
      `Shadowed · ${getDetectorLabel(entry.detectorType)} · ${pct}%`,
    );
  }
  if (input.anomalyTelemetryError) {
    pushReason(
      'degraded',
      'anomaly_telemetry_error',
      `Anomaly telemetry unavailable: ${input.anomalyTelemetryError}`,
    );
  } else if (input.anomalyTelemetryLoading) {
    pushReason(
      'awaiting',
      'anomaly_telemetry_loading',
      'Awaiting anomaly telemetry from /api/anomaly-stats',
    );
  }
  for (const reason of input.attentionReasons) {
    const normalized = reason.toLowerCase();
    if (normalized.includes('cpu high') && seenCodes.has('cpu_high')) continue;
    if (normalized.includes('gpu memory') && seenCodes.has('vram_high')) continue;
    if (normalized.includes('watchdog') && seenCodes.has('watchdog_pressure')) continue;
    pushReason('degraded', `attention:${slugifyReasonCode(reason)}`, reason);
  }
  if (input.overrideSummary && input.overrideSummary.level !== 'healthy') {
    pushReason(
      input.overrideSummary.level,
      'server_rollup',
      input.overrideSummary.label ?? HEALTH_LEVEL_LABELS[input.overrideSummary.level],
    );
  }

  let level: HealthSummaryLevel = HEALTH_SUMMARY_LEVELS[HEALTH_SUMMARY_LEVELS.length - 1];
  for (const reason of reasons) {
    if (compareHealthSeverity(reason.level, level) < 0) {
      level = reason.level;
    }
  }

  reasons.sort((a, b) => compareHealthSeverity(a.level, b.level));

  const label = HEALTH_LEVEL_LABELS[level];
  return {
    level,
    label,
    icon: HEALTH_LEVEL_ICONS[level],
    reasons,
    summary: {
      level,
      label: reasons.length > 0 ? `${label} · ${reasons[0]!.label}` : label,
      count: reasons.length,
    },
  };
}

const OPERATIONS_TABS: readonly { id: OperationsTab; label: string }[] = [
  { id: 'health', label: 'Health & Detectors' },
  { id: 'audit', label: 'Audit Log' },
  { id: 'maintenance', label: 'Audio & Maintenance' },
];

interface Props {
  send: (msg: ClientMessage) => void;
  onClose: () => void;
  /** Expand the live-friction section (status-bar chip deep-link, issue #2596). */
  expandLiveFriction?: boolean;
  /** Optional hosted-relay transport status from host/app shell. */
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  /** Optional authoritative server health rollup override. */
  healthSummary?: HealthSummary;
  /** Open Settings focused on General (`#notifications`) from Audio & Maintenance. */
  onOpenAudioSettings?: () => void;
  /** @deprecated Retained for caller compatibility; Outcomes & Cost moved to Insights. */
  outcomeProjects?: OutcomeLedgerProjectOption[];
  /** @deprecated Retained for caller compatibility; Outcomes & Cost moved to Insights. */
  outcomeLiveTaskIds?: ReadonlySet<string>;
  /** @deprecated Retained for caller compatibility; Outcomes & Cost moved to Insights. */
  onOpenOutcomeTask?: (taskId: string) => void;
}

/**
 * Tabbed Diagnostics dialog focused on Health & Detectors, Audit Log, and
 * Audio & Maintenance (the legacy Outcomes & Cost tab was retired so Insights
 * is the single analytics surface). Only the active tab panel mounts so
 * keyboard focus trapping (`useDialogFocus`) stays strictly aligned with
 * visible controls.
 */
export function OperationsPanel({
  send,
  onClose,
  expandLiveFriction = false,
  relayStatus = 'unknown',
  healthSummary,
  onOpenAudioSettings,
}: Props) {
  const [activeTab, setActiveTab] = useState<OperationsTab>('health');
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const liveFrictionHeaderRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Record<OperationsTab, HTMLButtonElement | null>>({
    health: null,
    audit: null,
    maintenance: null,
  });
  const titleId = 'operations-panel-title';

  const connected = useKookrStore((s) => s.connected);
  const circuitBreakers = useKookrStore((s) => s.circuitBreakers);
  const resourceStatus = useKookrStore((s) => s.resourceStatus);
  const resourceWatchdog = useKookrStore((s) => s.resourceWatchdog);
  const fleetVitals = useKookrStore((s) => s.fleetVitals);
  const diagnosticReport = useKookrStore((s) => s.diagnosticReport);
  const controlPlane = useKookrStore((s) => s.controlPlane);
  const healthError = useKookrStore((s) => s.healthError);
  const attentionReasons = useSystemAttentionReasons();
  const resourceStale = useResourceStatusStale();
  const vitalsStale = useFleetVitalsStale();
  const anomalyTelemetry = useAnomalyTelemetry(30_000, true);

  const cpuPercent = !resourceStale
    ? resourceStatus?.host.cpuUsagePercent ?? (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null)
    : (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null);
  const vramPercent = !vitalsStale ? fleetVitals?.machine.gpu?.memoryUsedPercent ?? null : null;

  const healthRollup = useMemo(
    () => computeDiagnosticsHealthRollup({
      connected,
      relayStatus,
      attentionReasons,
      circuitBreakers,
      watchdogPressure: Boolean(resourceWatchdog?.enabled === false && resourceWatchdog.pressureWhileDisabled),
      cpuPercent,
      vramPercent,
      activeQuarantines: anomalyTelemetry.quarantine.activeQuarantines,
      unshadowedHighFireDetectors: anomalyTelemetry.quarantine.unshadowedHighFireDetectors,
      anomalyTelemetryError: anomalyTelemetry.error,
      anomalyTelemetryLoading: anomalyTelemetry.loading,
      diagnosticFindings: diagnosticReport?.findings ?? [],
      controlPlane,
      healthError,
      overrideSummary: healthSummary,
    }),
    [
      connected,
      relayStatus,
      attentionReasons,
      circuitBreakers,
      resourceWatchdog,
      cpuPercent,
      vramPercent,
      anomalyTelemetry.quarantine.activeQuarantines,
      anomalyTelemetry.quarantine.unshadowedHighFireDetectors,
      anomalyTelemetry.error,
      anomalyTelemetry.loading,
      diagnosticReport,
      controlPlane,
      healthError,
      healthSummary,
    ],
  );

  useDialogFocus({
    dialogRef,
    initialFocusRef: expandLiveFriction ? liveFrictionHeaderRef : closeButtonRef,
  });
  useEscapeToClose(onClose);

  function handleTabKeyDown(current: OperationsTab, event: React.KeyboardEvent<HTMLButtonElement>): void {
    const idx = OPERATIONS_TABS.findIndex((tab) => tab.id === current);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % OPERATIONS_TABS.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + OPERATIONS_TABS.length) % OPERATIONS_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = OPERATIONS_TABS.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    const nextTab = OPERATIONS_TABS[nextIdx]!.id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="dialog operations-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-health-level={healthRollup.level}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-header operations-panel-header">
          <h3 id={titleId}>Diagnostics</h3>
          <button
            ref={closeButtonRef}
            type="button"
            className="dialog-close operations-panel-close"
            onClick={onClose}
            aria-label="Close diagnostics"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>

        <section
          className={`ops-health-summary ops-health-summary--${healthRollup.level}`}
          data-testid="operations-health-summary"
          data-health-level={healthRollup.level}
          role="status"
          aria-live="polite"
        >
          <div className="ops-health-summary__head">
            <span className="ops-health-summary__title">
              <Icon name={healthRollup.icon} size={16} />
              <span>{healthRollup.label}</span>
            </span>
            <span className="ops-health-summary__meta">
              {healthRollup.reasons.length === 0
                ? 'All tracked signals nominal'
                : healthRollup.level === 'awaiting'
                  ? 'Checking tracked signals\u2026'
                  : `${healthRollup.reasons.length} active reason${healthRollup.reasons.length === 1 ? '' : 's'}`}
            </span>
          </div>
          {healthRollup.reasons.length > 0 && (
            <ul className="ops-health-summary__reasons">
              {healthRollup.reasons.map((reason) => (
                <li
                  key={reason.code}
                  className="ops-health-summary__reason"
                  data-reason-code={reason.code}
                >
                  <span
                    className={`ops-health-summary__reason-level ops-health-summary__reason-level--${reason.level}`}
                  >
                    {reason.level}
                  </span>
                  <span>{reason.label}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div
          className="operations-panel__tabs"
          role="tablist"
          aria-label="Diagnostics sections"
        >
          {OPERATIONS_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                type="button"
                role="tab"
                id={`operations-tab-${tab.id}`}
                aria-selected={isActive}
                aria-controls={`operations-tabpanel-${tab.id}`}
                tabIndex={isActive ? 0 : -1}
                className={`operations-panel__tab${isActive ? ' operations-panel__tab--active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(tab.id, event)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="operations-panel-body">
          {activeTab === 'health' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-health"
              aria-labelledby="operations-tab-health"
            >
              <DetectionStatsPanel
                defaultExpanded
                showEmpty
                hideHealthyBadge={healthRollup.level !== 'healthy'}
              />
              <SessionHealthPanel />
              <PipelineStarvationPanel />
              <LessonYieldPanel />
              <LiveFrictionCalibrationPanel
                defaultExpanded={expandLiveFriction}
                headerRef={liveFrictionHeaderRef}
              />
              <FindingEvidenceDiagnosticsPanel />
              <CircuitBreakerPanel send={send} defaultExpanded showEmpty />
            </div>
          )}

          {activeTab === 'audit' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-audit"
              aria-labelledby="operations-tab-audit"
            >
              <CanonicalAuditLogView syncUrl={false} />
            </div>
          )}

          {activeTab === 'maintenance' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-maintenance"
              aria-labelledby="operations-tab-maintenance"
            >
              <div className="operations-panel__settings-note">
                <span>Audio alert defaults and SQLite cleanup preferences also live in Settings.</span>
                {onOpenAudioSettings ? (
                  <button
                    type="button"
                    className="operations-panel__settings-link"
                    data-testid="operations-open-audio-settings"
                    onClick={onOpenAudioSettings}
                  >
                    Settings &rarr; General (#notifications)
                  </button>
                ) : (
                  <a
                    href="#notifications"
                    className="operations-panel__settings-link"
                    data-testid="operations-open-audio-settings"
                  >
                    Settings &rarr; General (#notifications)
                  </a>
                )}
              </div>
              <AudioAlertsPanel />
              <MaintenancePanel />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
