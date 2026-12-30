import React, { useMemo } from 'react';
import type {
  AgentState,
  CheckoutMissingPlaybooks,
  CircuitBreakerSnapshot,
  ClientMessage,
  Playbook,
  ScheduleResponse,
  SystemResourceStatus,
} from '../../shared/protocol.js';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { useResourceStatusStale, useSystemAttentionReasons } from './SystemStatusDetails.js';
import { useFleetVitalsStale } from './FleetVitals.js';
import { computeWorstOfHealth } from './TopBar.js';
import { formatCost, projectLabel } from '../presentation.js';
import { type AuditLogSourceFilter } from './authoring/AuditLogMiniView.js';
import { SchedulesLifecycleView } from './automation/SchedulesLifecycleView.js';
import { InsightsView, type InsightsSubTab } from './insights/InsightsView.js';
import { formatShortSha } from './insights/insights-metrics.js';
import type { DetectionStats } from './insights/detector-quarantine.js';
import { CanonicalAuditLogView } from './system/CanonicalAuditLogView.js';
import { DetectorQuarantinePanel } from './system/DetectorQuarantinePanel.js';
import type { OutcomeLedgerProjectOption } from './OutcomeLedgerPanel.js';

export interface InboxAttentionItem {
  id: string;
  agentId: string;
  taskId?: string | null;
  title: string;
  summary: string;
  severity: 'critical' | 'warning' | 'info' | 'done';
  source: 'finding' | 'coordinator' | 'note';
  projectLabel?: string;
  timestampLabel?: string;
}

export interface InboxRouteViewProps {
  /** Optional explicit ranked items; when omitted, derives live findings from the store. */
  items?: InboxAttentionItem[];
  onOpenTask: (agentId: string, taskId?: string | null) => void;
  onGoToTasks?: () => void;
  onOpenSystem?: () => void;
  /** Optional override for system attention reasons (defaults to useSystemAttentionReasons). */
  systemAttentionReasons?: string[];
  /** Optional override for relay status (defaults to unknown). */
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
}

const SEVERITY_RANK: Record<InboxAttentionItem['severity'], number> = {
  critical: 0,
  warning: 1,
  done: 2,
  info: 3,
};

const SOURCE_LABELS: Record<InboxAttentionItem['source'], string> = {
  finding: 'Finding',
  coordinator: 'Coordinator',
  note: 'Note',
};

function SeverityGlyph({ severity }: { severity: InboxAttentionItem['severity'] }): React.ReactElement {
  if (severity === 'critical') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={{ color: '#fca5a5' }}>
        <polygon points="12 2 22 12 12 22 2 12" />
      </svg>
    );
  }
  if (severity === 'warning') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" style={{ color: 'var(--amber, #fbbf24)' }}>
        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        <line x1="12" y1="9" x2="12" y2="13" />
      </svg>
    );
  }
  if (severity === 'done') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true" style={{ color: 'var(--green, #34d399)' }}>
        <polyline points="20 6 9 17 4 12" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" style={{ color: 'var(--text-secondary, #959fb7)' }}>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="16" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

/**
 * Wave 1 Inbox route wrapper (`/`): ranks task findings, coordinator findings,
 * and attention notes, and refuses to claim "All clear" whenever worst-of
 * system health is degraded or disconnected.
 */
export function InboxRouteView({
  items,
  onOpenTask,
  onGoToTasks,
  onOpenSystem,
  systemAttentionReasons: overrideReasons,
  relayStatus = 'unknown',
}: InboxRouteViewProps): React.ReactElement {
  const { connected, agents, coordinator, circuitBreakers, resourceStatus, resourceWatchdog, fleetVitals } = useKookrStore(
    useShallow((state) => ({
      connected: state.connected,
      agents: state.agents,
      coordinator: state.coordinator,
      circuitBreakers: state.circuitBreakers,
      resourceStatus: state.resourceStatus,
      resourceWatchdog: state.resourceWatchdog,
      fleetVitals: state.fleetVitals,
    })),
  );
  const storeAttentionReasons = useSystemAttentionReasons();
  const resourceStale = useResourceStatusStale();
  const vitalsStale = useFleetVitalsStale();

  const attentionReasons = overrideReasons ?? storeAttentionReasons;
  const worstOf = computeWorstOfHealth({
    connected,
    attentionReasons,
    circuitBreakers,
    watchdogPressure: Boolean(resourceWatchdog?.enabled === false && resourceWatchdog.pressureWhileDisabled),
    cpuPercent: !resourceStale
      ? resourceStatus?.host.cpuUsagePercent ?? (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null)
      : (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null),
    vramPercent: !vitalsStale ? fleetVitals?.machine.gpu?.memoryUsedPercent ?? null : null,
    relayStatus,
  });

  const rankedItems = useMemo(() => {
    const sourceItems: InboxAttentionItem[] = items ?? [
      ...agents
        .filter((agent) => Boolean(agent.anomaly))
        .map((agent): InboxAttentionItem => ({
          id: `finding-${agent.agentId}-${agent.taskId ?? 'root'}`,
          agentId: agent.agentId,
          taskId: agent.taskId,
          title: agent.taskName || agent.description || agent.agentId,
          summary: agent.anomaly?.explanation ?? agent.anomaly?.type ?? 'Needs review',
          severity: agent.anomaly?.severity === 'critical'
            ? 'critical'
            : agent.anomaly?.severity === 'warning'
              ? 'warning'
              : 'info',
          source: 'finding',
          projectLabel: projectLabel(agent.cwd) || undefined,
        })),
      ...(coordinator?.findings ?? []).map((finding): InboxAttentionItem => {
        const primaryTaskId = finding.taskIds[0] ?? null;
        const matchedAgent = primaryTaskId
          ? agents.find((agent) => agent.taskId === primaryTaskId)
          : undefined;
        return {
          id: `coord-${finding.id}`,
          agentId: matchedAgent?.agentId ?? primaryTaskId ?? finding.id,
          taskId: primaryTaskId,
          title: finding.title,
          summary: `${finding.kind === 'duplicate_cluster' ? 'Duplicate cluster' : 'Orphan blocker'} · ${finding.evidenceCount} signal${finding.evidenceCount === 1 ? '' : 's'}`,
          severity: finding.kind === 'orphan_blocker' ? 'critical' : 'warning',
          source: 'coordinator',
          projectLabel: matchedAgent ? projectLabel(matchedAgent.cwd) || undefined : undefined,
        };
      }),
    ];

    return sourceItems
      .map((item, order) => ({ item, order }))
      .sort((a, b) => {
        const rankDiff = SEVERITY_RANK[a.item.severity] - SEVERITY_RANK[b.item.severity];
        return rankDiff !== 0 ? rankDiff : a.order - b.order;
      })
      .map((entry) => entry.item);
  }, [items, agents, coordinator]);

  return (
    <section className="route-view" aria-label="Inbox" data-testid="route-view-inbox">
      <div className="route-view__header">
        <div>
          <h1 className="route-view__title">Inbox</h1>
          <p className="route-view__subtitle">
            Ranked items needing your attention across task findings, coordinator notes, and system signals.
          </p>
        </div>
        <div className="route-view__actions">
          {onGoToTasks && (
            <button type="button" className="route-view__btn" onClick={onGoToTasks}>
              View Tasks
            </button>
          )}
        </div>
      </div>

      {rankedItems.length === 0 ? (
        <div
          className={`route-view__banner route-view__banner--${worstOf.tier}`}
          role="status"
          data-testid="inbox-empty-state"
        >
          <div>
            <strong>
              {worstOf.tier === 'ok'
                ? 'All clear — nothing needs your attention right now.'
                : worstOf.tier === 'critical'
                  ? 'Dashboard disconnected — live task findings may be stale.'
                  : `System needs a look — ${worstOf.detail}`}
            </strong>
          </div>
          {worstOf.tier !== 'ok' && onOpenSystem && (
            <button type="button" className="route-view__btn" onClick={onOpenSystem}>
              Open System
            </button>
          )}
        </div>
      ) : (
        <ul className="route-view__list" aria-label="Attention items">
          {rankedItems.map((item) => (
            <li key={item.id}>
              <article className="route-view__item" data-testid="inbox-item">
                <div className="route-view__item-body">
                  <div className="route-view__item-title">
                    <SeverityGlyph severity={item.severity} />
                    <span>{item.title}</span>
                    <span className="cmd-peek-pill">{SOURCE_LABELS[item.source]}</span>
                    {item.projectLabel && <span className="route-view__kpi-sub">{item.projectLabel}</span>}
                  </div>
                  <div className="route-view__item-summary">{item.summary}</div>
                </div>
                <button
                  type="button"
                  className="route-view__btn route-view__btn--primary"
                  onClick={() => onOpenTask(item.agentId, item.taskId)}
                >
                  Open task
                </button>
              </article>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface SchedulesRouteViewProps {
  /** Optional explicit schedule list; defaults to the store's live schedules. */
  schedules?: ScheduleResponse[];
  /** Handler to open the full Schedules management dialog. */
  onOpenSchedules?: () => void;
  autoFetchRollups?: boolean;
  playbooks?: Playbook[];
  checkoutMissingPlaybooks?: CheckoutMissingPlaybooks | null;
  circuitBreakers?: CircuitBreakerSnapshot[];
  resourceStatus?: SystemResourceStatus | null;
  agents?: AgentState[];
  onOpenAuditLog?: (auditRef?: string, source?: AuditLogSourceFilter) => void;
  onLaunchPlaybookInDrawer?: (playbook: Playbook) => void;
  onRefreshSchedules?: () => void | Promise<void>;
  hideHeaderPauseAll?: boolean;
  children?: React.ReactNode;
}

/**
 * Schedules route wrapper (`/schedules`): renders the Wave 3
 * `SchedulesLifecycleView` with exact `A + P + D = T` bucket counts, Playbooks
 * hygiene, and runtime spend/loop circuit breakers.
 */
export function SchedulesRouteView({
  schedules: propSchedules,
  onOpenSchedules,
  autoFetchRollups = false,
  playbooks,
  checkoutMissingPlaybooks = null,
  circuitBreakers,
  resourceStatus,
  agents,
  onOpenAuditLog,
  onLaunchPlaybookInDrawer,
  onRefreshSchedules,
  hideHeaderPauseAll = false,
  children,
}: SchedulesRouteViewProps): React.ReactElement {
  const storeSlice = useKookrStore(useShallow((state) => ({
    schedules: state.schedules,
    playbooks: state.playbooks,
    playbooksCheckoutMissing: state.playbooksCheckoutMissing,
    circuitBreakers: state.circuitBreakers,
    resourceStatus: state.resourceStatus,
    agents: state.agents,
  })));
  const schedules = propSchedules ?? storeSlice.schedules;

  return (
    <section className="route-view" aria-label="Schedules" data-testid="route-view-schedules">
      {children ?? (
        <SchedulesLifecycleView
          schedules={schedules}
          autoFetchRollups={autoFetchRollups}
          playbooks={playbooks ?? storeSlice.playbooks}
          checkoutMissingPlaybooks={checkoutMissingPlaybooks ?? storeSlice.playbooksCheckoutMissing}
          circuitBreakers={circuitBreakers ?? storeSlice.circuitBreakers}
          resourceStatus={resourceStatus ?? storeSlice.resourceStatus}
          agents={agents ?? storeSlice.agents}
          onOpenSchedules={onOpenSchedules}
          onOpenAuditLog={onOpenAuditLog ? (ref, source) => onOpenAuditLog(ref, source ?? 'breaker') : undefined}
          onLaunchPlaybookInDrawer={onLaunchPlaybookInDrawer}
          onRefreshSchedules={onRefreshSchedules}
          hideHeaderPauseAll={hideHeaderPauseAll}
        />
      )}
    </section>
  );
}

export interface InsightsKpi {
  label: string;
  value: string;
  sublabel?: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'bad';
}

export interface InsightsRouteViewProps {
  /** Optional explicit KPIs; when omitted, mounts the full Wave 3 `InsightsView`. */
  kpis?: InsightsKpi[];
  /** Explicit clock stamp shown as `as of HH:MM` in compact KPI mode. */
  asOfLabel?: string;
  send?: (msg: ClientMessage) => void;
  activeTab?: InsightsSubTab;
  onTabChange?: (tab: InsightsSubTab) => void;
  /** Optional callback to open Launch on the Playbooks tab from the embedded OSS view. */
  onBrowsePlaybooks?: () => void;
  /** @deprecated OSS is promoted into the `oss` sub-tab (`activeTab="oss"`). Kept for backwards compatibility. */
  onOpenOss?: () => void;
  onOpenCostComparison?: () => void;
  onOpenOutcomes?: () => void;
  onInspectDetectorTrace?: (detectorType: string) => void;
  anomalyStats?: DetectionStats | null;
  liveAgents?: readonly AgentState[];
  outcomeProjects?: OutcomeLedgerProjectOption[];
  outcomeLiveTaskIds?: ReadonlySet<string>;
  onOpenOutcomeTask?: (taskId: string) => void;
  children?: React.ReactNode;
}

function formatClockHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Insights route wrapper (`/insights`): renders the full Wave 3 unit-locked
 * `InsightsView` by default, or an explicit KPI grid when callers pass `kpis`.
 */
export function InsightsRouteView({
  kpis: propKpis,
  asOfLabel,
  send,
  activeTab,
  onTabChange,
  onBrowsePlaybooks,
  onOpenOss,
  onOpenCostComparison,
  onOpenOutcomes,
  onInspectDetectorTrace,
  anomalyStats,
  liveAgents,
  outcomeProjects,
  outcomeLiveTaskIds,
  onOpenOutcomeTask,
  children,
}: InsightsRouteViewProps): React.ReactElement {
  const { totalSpendUsd, agents, agentsHydrated } = useKookrStore(
    useShallow((state) => ({
      totalSpendUsd: state.totalSpendUsd,
      agents: state.agents,
      agentsHydrated: state.agentsHydrated,
    })),
  );

  if (!propKpis && !children) {
    return (
      <section className="route-view" aria-label="Insights" data-testid="route-view-insights">
        <InsightsView
          send={send}
          activeTab={activeTab}
          onTabChange={onTabChange}
          onBrowsePlaybooks={onBrowsePlaybooks}
          onOpenOss={onOpenOss}
          onOpenCostComparison={onOpenCostComparison}
          onOpenDiagnostics={onOpenOutcomes}
          onInspectDetectorTrace={onInspectDetectorTrace}
          anomalyStats={anomalyStats}
          liveAgents={liveAgents ?? agents}
          outcomeProjects={outcomeProjects}
          outcomeLiveTaskIds={outcomeLiveTaskIds}
          onOpenOutcomeTask={onOpenOutcomeTask}
        />
      </section>
    );
  }

  const stamp = asOfLabel ?? formatClockHHMM(new Date());
  const kpis: InsightsKpi[] = propKpis ?? [
    {
      label: 'Tracked Spend',
      value: agentsHydrated || totalSpendUsd > 0 ? formatCost(totalSpendUsd) : '\u2014',
      sublabel: agentsHydrated ? 'all-time recorded' : 'awaiting snapshot',
    },
    {
      label: 'Live Agents',
      value: agentsHydrated ? String(agents.length) : '\u2014',
      sublabel: `n=${agents.length}`,
    },
    {
      label: 'Needs Attention',
      value: agentsHydrated ? String(agents.filter((a) => Boolean(a.anomaly)).length) : '\u2014',
      tone: agents.some((a) => Boolean(a.anomaly)) ? 'warn' : 'ok',
    },
    {
      label: 'Working',
      value: agentsHydrated
        ? String(agents.filter((a) => a.taskStatus === 'inProgress' || (!a.anomaly && a.taskStatus !== 'completed')).length)
        : '\u2014',
    },
  ];

  return (
    <section className="route-view" aria-label="Insights" data-testid="route-view-insights">
      <div className="route-view__header">
        <div>
          <h1 className="route-view__title">Insights</h1>
          <p className="route-view__subtitle">
            Spend and outcome snapshots &middot; <span data-testid="insights-as-of">as of {stamp}</span>
          </p>
        </div>
        <div className="route-view__actions">
          {onOpenCostComparison && (
            <button type="button" className="route-view__btn" onClick={onOpenCostComparison}>
              Cost comparison
            </button>
          )}
          {onOpenOutcomes && (
            <button type="button" className="route-view__btn route-view__btn--primary" onClick={onOpenOutcomes}>
              Outcome scoreboard
            </button>
          )}
        </div>
      </div>

      <div className="route-view__kpi-grid">
        {kpis.map((kpi) => (
          <div key={kpi.label} className="route-view__kpi-card" data-testid="insights-kpi-card">
            <span className="route-view__kpi-label">{kpi.label}</span>
            <span className={`route-view__kpi-value${kpi.tone && kpi.tone !== 'neutral' ? ` route-view__kpi-value--${kpi.tone}` : ''}`}>
              {kpi.value}
            </span>
            {kpi.sublabel && <span className="route-view__kpi-sub">{kpi.sublabel}</span>}
          </div>
        ))}
      </div>

      {children}
    </section>
  );
}

export interface SystemRouteViewProps {
  connected?: boolean;
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  relayDetail?: string;
  detectorSummary?: string;
  detectorFireRateHigh?: boolean;
  attentionReasons?: string[];
  anomalyStats?: DetectionStats | null;
  send?: (msg: ClientMessage) => void;
  onOpenDiagnostics?: () => void;
  onOpenSettings?: () => void;
  onOpenAuditLog?: (auditRef?: string, source?: AuditLogSourceFilter) => void;
  /** Optional initial filter for the embedded System > Audit Log view. */
  auditSource?: AuditLogSourceFilter;
  auditRef?: string | null;
  children?: React.ReactNode;
}

/**
 * System route wrapper (`/system`): displays honest worst-of health,
 * host/GPU vitals, relay/transport status, noisy detector quarantine + circuit
 * breakers, 7-char build info, and the single canonical `System > Audit Log`.
 */
export function SystemRouteView({
  connected: propConnected,
  relayStatus = 'unknown',
  relayDetail,
  detectorSummary,
  detectorFireRateHigh = false,
  attentionReasons: propAttentionReasons,
  anomalyStats,
  send,
  onOpenDiagnostics,
  onOpenSettings,
  onOpenAuditLog,
  auditSource,
  auditRef,
  children,
}: SystemRouteViewProps): React.ReactElement {
  const {
    storeConnected,
    resourceStatus,
    resourceWatchdog,
    fleetVitals,
    circuitBreakers,
    diagnosticReport,
    buildInfo,
    serverStartedAt,
  } = useKookrStore(useShallow((state) => ({
    storeConnected: state.connected,
    resourceStatus: state.resourceStatus,
    resourceWatchdog: state.resourceWatchdog,
    fleetVitals: state.fleetVitals,
    circuitBreakers: state.circuitBreakers,
    diagnosticReport: state.diagnosticReport,
    buildInfo: state.buildInfo,
    serverStartedAt: state.serverStartedAt,
  })));
  const storeAttentionReasons = useSystemAttentionReasons();
  const resourceStale = useResourceStatusStale();
  const vitalsStale = useFleetVitalsStale();

  const connected = propConnected ?? storeConnected;
  const attentionReasons = propAttentionReasons ?? storeAttentionReasons;

  const cpuValue = !resourceStale
    ? resourceStatus?.host.cpuUsagePercent ?? (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null)
    : (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null);
  const ramValue = !resourceStale
    ? resourceStatus?.host.memoryUsedPercent ?? (!vitalsStale ? fleetVitals?.machine.memoryUsedPercent ?? null : null)
    : (!vitalsStale ? fleetVitals?.machine.memoryUsedPercent ?? null : null);
  const vramValue = !vitalsStale ? fleetVitals?.machine.gpu?.memoryUsedPercent ?? null : null;

  const worstOf = computeWorstOfHealth({
    connected,
    attentionReasons,
    circuitBreakers,
    watchdogPressure: Boolean(resourceWatchdog?.enabled === false && resourceWatchdog.pressureWhileDisabled),
    cpuPercent: cpuValue,
    vramPercent: vramValue,
    relayStatus,
    detectorFireRateHigh,
  });

  const openBreakers = circuitBreakers.filter((breaker) => breaker.state !== 'closed');
  const findingCount = diagnosticReport?.findings.length ?? 0;

  return (
    <section className="route-view" aria-label="System" data-testid="route-view-system">
      <div className="route-view__header">
        <div>
          <h1 className="route-view__title">System</h1>
          <p className="route-view__subtitle">
            Host vitals, transport status, safety breakers, and running build information.
          </p>
        </div>
        <div className="route-view__actions">
          {onOpenDiagnostics && (
            <button type="button" className="route-view__btn" onClick={onOpenDiagnostics}>
              Open Diagnostics
            </button>
          )}
          {onOpenSettings && (
            <button type="button" className="route-view__btn route-view__btn--primary" onClick={onOpenSettings}>
              Open Settings
            </button>
          )}
        </div>
      </div>

      <div
        className={`route-view__banner route-view__banner--${worstOf.tier}`}
        role="status"
        data-testid="system-health-banner"
        data-health-tier={worstOf.tier}
      >
        <strong>{worstOf.label}</strong>
        <span>{worstOf.detail}</span>
      </div>

      <div className="route-view__kpi-grid">
        <div className="route-view__kpi-card">
          <span className="route-view__kpi-label">CPU</span>
          <span className={`route-view__kpi-value${cpuValue != null && cpuValue >= 90 ? ' route-view__kpi-value--warn' : ''}`}>
            {cpuValue == null ? '\u2014' : `${Math.round(cpuValue)}%`}
          </span>
        </div>
        <div className="route-view__kpi-card">
          <span className="route-view__kpi-label">RAM</span>
          <span className={`route-view__kpi-value${ramValue != null && ramValue >= 90 ? ' route-view__kpi-value--warn' : ''}`}>
            {ramValue == null ? '\u2014' : `${Math.round(ramValue)}%`}
          </span>
        </div>
        <div className="route-view__kpi-card">
          <span className="route-view__kpi-label">VRAM</span>
          <span className={`route-view__kpi-value${vramValue != null && vramValue >= 90 ? ' route-view__kpi-value--warn' : ''}`}>
            {vramValue == null ? '\u2014' : `${Math.round(vramValue)}%`}
          </span>
        </div>
        <div className="route-view__kpi-card">
          <span className="route-view__kpi-label">WebSocket</span>
          <span className={`route-view__kpi-value${connected ? ' route-view__kpi-value--ok' : ' route-view__kpi-value--bad'}`}>
            {connected ? 'Live' : 'Down'}
          </span>
        </div>
      </div>

      <div className="route-view__panel-grid">
        <div className="route-view__panel">
          <h2 className="route-view__panel-title">Transport &amp; Relay</h2>
          <div>WebSocket: {connected ? 'Connected' : 'Disconnected'}</div>
          <div>Relay: {relayStatus}{relayDetail ? ` — ${relayDetail}` : ''}</div>
        </div>

        <div className="route-view__panel">
          <h2 className="route-view__panel-title">Safety &amp; Detectors</h2>
          <div>Circuit breakers: {openBreakers.length === 0 ? 'All closed' : `${openBreakers.length} open`}</div>
          <div>Detectors: {detectorSummary ?? (findingCount > 0 ? `${findingCount} diagnostic finding${findingCount === 1 ? '' : 's'}` : 'Nominal')}</div>
          {attentionReasons.length > 0 && (
            <div className="route-view__kpi-sub">Active reasons: {attentionReasons.join(', ')}</div>
          )}
        </div>

        <div className="route-view__panel">
          <h2 className="route-view__panel-title">Build &amp; Deploy</h2>
          {buildInfo && buildInfo.commitShort !== 'dev' ? (
            <>
              <div>Commit: <code>{formatShortSha(buildInfo.commitHash || buildInfo.commitShort)}</code> ({buildInfo.branch})</div>
              <div>Version: {buildInfo.version}</div>
              {serverStartedAt && <div>Started: {new Date(serverStartedAt).toLocaleString()}</div>}
            </>
          ) : (
            <div>Running in dev build mode.</div>
          )}
        </div>
      </div>

      <DetectorQuarantinePanel
        stats={anomalyStats}
        send={send}
        onInspectTrace={onOpenDiagnostics ? () => onOpenDiagnostics() : undefined}
        onOpenAuditLog={onOpenAuditLog ? (source) => onOpenAuditLog(undefined, source) : undefined}
      />

      <div data-testid="audit-log-mini-view">
        <CanonicalAuditLogView
          key={`${auditSource ?? 'url'}:${auditRef ?? ''}`}
          initialSource={auditSource}
          initialAuditRef={auditRef ?? undefined}
        />
      </div>

      {children}
    </section>
  );
}
