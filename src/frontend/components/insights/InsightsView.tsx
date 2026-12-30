import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CostComparisonResponse,
  PerTaskRow,
  TimeWindow,
} from '../../../shared/contracts/cost-comparison.js';
import type { OutcomeLedgerResponse } from '../../../shared/contracts/outcome-ledger.js';
import type { AgentState, ClientMessage } from '../../../shared/protocol.js';
import { getCostComparison, getOutcomeLedger } from '../../api/index.js';
import { formatCost } from '../../presentation.js';
import { useKookrStore } from '../../store/useStore.js';
import { FindingEvidenceDiagnosticsPanel } from '../FindingEvidenceDiagnosticsPanel.js';
import { LessonYieldPanel } from '../LessonYieldPanel.js';
import { LiveFrictionCalibrationPanel } from '../LiveFrictionCalibrationPanel.js';
import { OutcomeLedgerPanel, type OutcomeLedgerProjectOption } from '../OutcomeLedgerPanel.js';
import { PipelineStarvationPanel } from '../PipelineStarvationPanel.js';
import { OssProductivityView } from '../OssProductivityView.js';
import { SessionHealthPanel } from '../SessionHealthPanel.js';
import { CanonicalAuditLogView } from '../system/CanonicalAuditLogView.js';
import { DetectorQuarantinePanel } from '../system/DetectorQuarantinePanel.js';
import type { DetectionStats } from './detector-quarantine.js';
import { Badge, Button } from '../ui/index.js';
import {
  buildInsightsSummary,
  type DeltaTone,
  type ParityHealthInput,
} from './insights-metrics.js';

export type InsightsSubTab = 'insights' | 'system' | 'audit' | 'oss';

const INSIGHTS_TABS: readonly { id: InsightsSubTab; label: string }[] = [
  { id: 'insights', label: 'Insights \u00B7 Cost & Outcomes' },
  { id: 'system', label: 'System \u00B7 Health & Detectors' },
  { id: 'audit', label: 'Audit Log (canonical)' },
  { id: 'oss', label: 'OSS' },
];

export interface InsightsViewProps {
  /** Optional WebSocket send callback forwarded to circuit-breaker `Rearm`. */
  send?: (msg: ClientMessage) => void;
  /** Controlled active sub-tab; falls back to internal state when omitted. */
  activeTab?: InsightsSubTab;
  /** Called whenever the user switches sub-tabs. */
  onTabChange?: (tab: InsightsSubTab) => void;
  /** Optional callback to open Launch on the Playbooks tab from the embedded OSS view. */
  onBrowsePlaybooks?: () => void;
  /** @deprecated OSS is promoted into the `oss` sub-tab (`activeTab="oss"`). Kept for backwards compatibility. */
  onOpenOss?: () => void;
  /** Optional callback to open the full `CostComparisonPanel` modal. */
  onOpenCostComparison?: () => void;
  /** Optional callback to open the `OperationsPanel` Diagnostics dialog. */
  onOpenDiagnostics?: () => void;
  /** Optional callback when operator clicks `Inspect trace` on a quarantined detector. */
  onInspectDetectorTrace?: (detectorType: string) => void;
  /** Optional shared detector telemetry to avoid duplicate polling. */
  anomalyStats?: DetectionStats | null;
  /** Live agents used to count unpriced AGY runs honestly (never `$0.00`). */
  liveAgents?: readonly AgentState[];
  /** Tracked projects for the canonical Outcome Scoreboard scope selector. */
  outcomeProjects?: OutcomeLedgerProjectOption[];
  /** Live task IDs backing clickable Outcome Scoreboard finding links. */
  outcomeLiveTaskIds?: ReadonlySet<string>;
  /** Open the live task behind an Outcome Scoreboard finding. */
  onOpenOutcomeTask?: (taskId: string) => void;
  /** Optional `/api/health` snapshot override; defaults to live store fields. */
  healthSnapshot?: ParityHealthInput;
  className?: string;
}

const WINDOW_OPTIONS: readonly TimeWindow[] = ['24h', '7d', '30d', 'all'];

type ScatterSortColumn = 'task' | 'playbook' | 'cost' | 'status';
type ScatterSortDirection = 'ascending' | 'descending';

function badgeToneForDelta(tone: DeltaTone | 'info'): { tone?: 'ok' | 'degraded' | 'info'; status?: 'neutral' } {
  if (tone === 'ok') return { tone: 'ok' };
  if (tone === 'degraded') return { tone: 'degraded' };
  if (tone === 'info') return { tone: 'info' };
  return { status: 'neutral' };
}

function truncateLabel(value: string, maxLen = 22): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1)}\u2026`;
}

function bucketLabel(row: PerTaskRow): string {
  return row.playbookId && row.playbookId.trim().length > 0 ? row.playbookId : 'no-playbook';
}

interface ScatterChartProps {
  pricedTasks: readonly PerTaskRow[];
  outliers: readonly PerTaskRow[];
  excluded: readonly PerTaskRow[];
  p90Usd: number | null;
  thresholdUsd: number | null;
  windowLabel: TimeWindow;
}

function CostDistributionScatter({
  pricedTasks,
  outliers,
  excluded,
  p90Usd,
  thresholdUsd,
  windowLabel,
}: ScatterChartProps): React.ReactElement {
  const tableRegionId = useId();
  const [showExcluded, setShowExcluded] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [sortCol, setSortCol] = useState<ScatterSortColumn>('cost');
  const [sortDir, setSortDir] = useState<ScatterSortDirection>('descending');

  const outlierIds = useMemo(() => new Set(outliers.map((row) => row.taskId)), [outliers]);

  // Group priced tasks into up to 4 real playbook buckets ranked by highest cost.
  const chartModel = useMemo(() => {
    if (pricedTasks.length === 0) return null;
    const byBucket = new Map<string, PerTaskRow[]>();
    let maxCost = 0;
    for (const row of pricedTasks) {
      const key = bucketLabel(row);
      const list = byBucket.get(key) ?? [];
      list.push(row);
      byBucket.set(key, list);
      if ((row.estimatedCostUsd ?? 0) > maxCost) {
        maxCost = row.estimatedCostUsd ?? 0;
      }
    }
    const buckets = Array.from(byBucket.entries())
      .sort((a, b) => {
        const maxA = Math.max(...a[1].map((r) => r.estimatedCostUsd ?? 0));
        const maxB = Math.max(...b[1].map((r) => r.estimatedCostUsd ?? 0));
        return maxB - maxA || a[0].localeCompare(b[0]);
      })
      .slice(0, 4);

    const chartMax = Math.max(maxCost * 1.15, p90Usd ? p90Usd * 1.35 : 0, 0.01);
    return { buckets, chartMax };
  }, [pricedTasks, p90Usd]);

  const sortedTableRows = useMemo(() => {
    return [...pricedTasks].sort((a, b) => {
      let cmp = 0;
      switch (sortCol) {
        case 'task':
          cmp = (a.taskName ?? a.taskId).localeCompare(b.taskName ?? b.taskId);
          break;
        case 'playbook':
          cmp = bucketLabel(a).localeCompare(bucketLabel(b));
          break;
        case 'cost':
          cmp = (a.estimatedCostUsd ?? 0) - (b.estimatedCostUsd ?? 0);
          break;
        case 'status':
          cmp = a.status.localeCompare(b.status);
          break;
      }
      return sortDir === 'ascending' ? cmp : -cmp;
    });
  }, [pricedTasks, sortCol, sortDir]);

  function handleSort(col: ScatterSortColumn): void {
    if (sortCol === col) {
      setSortDir((prev) => (prev === 'ascending' ? 'descending' : 'ascending'));
    } else {
      setSortCol(col);
      setSortDir(col === 'cost' ? 'descending' : 'ascending');
    }
  }

  const width = 560;
  const height = 220;
  const padLeft = 56;
  const padRight = 24;
  const padTop = 26;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  return (
    <section className="insights-card" data-testid="cost-distribution-card">
      <div className="insights-card__header">
        <h3 className="insights-card__title">
          {`Cost Distribution & Outliers (${windowLabel})`}
        </h3>
        {outliers.length > 0 && thresholdUsd !== null && (
          <Badge tone="critical" icon={false}>
            {`${outliers.length} runaway > 2\u00D7 p90 (${formatCost(thresholdUsd)})`}
          </Badge>
        )}
      </div>

      {!chartModel ? (
        <div className="insights-empty" role="status">
          No priced task spend recorded for this window yet.
        </div>
      ) : (
        <div
          className="insights-scatter-wrap"
          tabIndex={0}
          role="region"
          aria-label={`Cost distribution scatter chart across ${pricedTasks.length} priced tasks`}
        >
          <svg
            className="insights-scatter-svg"
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`Cost distribution across ${pricedTasks.length} priced tasks`}
            aria-describedby={tableRegionId}
          >
            {[0, 1 / 3, 2 / 3, 1].map((fraction) => {
              const y = padTop + plotH * (1 - fraction);
              const val = chartModel.chartMax * fraction;
              return (
                <g key={fraction}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    className="insights-scatter-grid"
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="insights-scatter-axis-label"
                  >
                    {val >= 1 ? `$${Math.round(val)}` : `$${val.toFixed(2)}`}
                  </text>
                </g>
              );
            })}

            {p90Usd !== null && p90Usd > 0 && (() => {
              const y = padTop + plotH * (1 - Math.min(1, p90Usd / chartModel.chartMax));
              return (
                <g>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    className="insights-scatter-p90"
                  />
                  <text
                    x={width - padRight}
                    y={Math.max(14, y - 6)}
                    textAnchor="end"
                    className="insights-scatter-p90-label"
                  >
                    {`p90 = ${formatCost(p90Usd)}`}
                  </text>
                </g>
              );
            })()}

            {chartModel.buckets.map(([label, rows], bucketIndex) => {
              const slotW = plotW / Math.max(1, chartModel.buckets.length);
              const centerX = padLeft + slotW * (bucketIndex + 0.5);
              return (
                <g key={label}>
                  <text
                    x={centerX}
                    y={height - 10}
                    textAnchor="middle"
                    className="insights-scatter-axis-label"
                  >
                    {truncateLabel(label, 14)}
                  </text>
                  {rows.map((row, pointIndex) => {
                    const cost = row.estimatedCostUsd ?? 0;
                    const y = padTop + plotH * (1 - Math.min(1, cost / chartModel.chartMax));
                    const jitter = ((pointIndex % 5) - 2) * 3;
                    const cx = centerX + jitter;
                    const isOutlier = outlierIds.has(row.taskId);
                    const labelText = `${formatCost(cost)} \u00B7 ${truncateLabel(row.taskName ?? row.taskId, 20)}`;
                    return (
                      <g key={row.taskId}>
                        <circle
                          cx={cx}
                          cy={y}
                          r={isOutlier ? 6 : 4}
                          className={
                            isOutlier
                              ? 'insights-scatter-point insights-scatter-point--outlier'
                              : 'insights-scatter-point'
                          }
                        >
                          <title>{labelText}</title>
                        </circle>
                        {isOutlier && row.taskId === outliers[0]?.taskId && (
                          <g>
                            <rect
                              x={Math.min(cx + 10, width - padRight - 188)}
                              y={Math.max(4, y - 12)}
                              width={184}
                              height={22}
                              rx={4}
                              className="insights-scatter-callout"
                            />
                            <text
                              x={Math.min(cx + 18, width - padRight - 180)}
                              y={Math.max(19, y + 3)}
                              className="insights-scatter-callout-text"
                            >
                              {labelText}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <div className="insights-scatter-footer">
        <button
          type="button"
          className="insights-link-btn"
          aria-expanded={showTable}
          onClick={() => setShowTable((prev) => !prev)}
        >
          {showTable
            ? 'Hide data table'
            : 'Data table for the scatter plot above'}
        </button>
        {excluded.length > 0 && (
          <button
            type="button"
            className="insights-link-btn"
            aria-expanded={showExcluded}
            data-testid="toggle-excluded-tasks"
            onClick={() => setShowExcluded((prev) => !prev)}
          >
            {`${excluded.length} excluded task${excluded.length === 1 ? '' : 's'} \u00B7 Inspect`}
          </button>
        )}
      </div>

      {/* Data table paired with the scatter plot via aria-describedby (kept mounted in DOM). */}
      <div
        id={tableRegionId}
        role="region"
        aria-label="Cost distribution data table"
        className={showTable ? 'insights-table-region' : 'sr-only'}
      >
        <table className="insights-table">
          <thead>
            <tr>
              {([
                ['task', 'TASK'],
                ['playbook', 'PLAYBOOK'],
                ['cost', 'COST'],
                ['status', 'STATUS'],
              ] as const).map(([key, label]) => {
                const isSorted = sortCol === key;
                return (
                  <th key={key} scope="col" aria-sort={isSorted ? sortDir : 'none'}>
                    <button
                      type="button"
                      className="insights-sort-btn"
                      onClick={() => handleSort(key)}
                    >
                      {label}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {sortedTableRows.map((row) => (
              <tr key={row.taskId}>
                <td>{row.taskName ?? row.taskId}</td>
                <td>{bucketLabel(row)}</td>
                <td className="tnum">
                  {row.estimatedCostUsd !== null ? formatCost(row.estimatedCostUsd) : '\u2014'}
                </td>
                <td>{row.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showExcluded && excluded.length > 0 && (
        <div className="insights-excluded-panel" data-testid="excluded-tasks-panel">
          <div className="insights-table-region" role="region" aria-label="Excluded tasks">
            <table className="insights-table">
              <thead>
                <tr>
                  <th scope="col">TASK</th>
                  <th scope="col">AGENT</th>
                  <th scope="col">REASON</th>
                </tr>
              </thead>
              <tbody>
                {excluded.map((row) => (
                  <tr key={row.taskId}>
                    <td>{row.taskName ?? row.taskId}</td>
                    <td>{row.agent}</td>
                    <td>{row.dataQuality}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * Full-page `Insights & System` surface (Wave 3, I-06).
 *
 * Splits outcomes/cost, detector quarantine & system health, and the canonical
 * Audit Log behind clear sub-nav tabs while enforcing cross-screen spend parity
 * and honest empty/loading/error states.
 */
export function InsightsView({
  send,
  activeTab: activeTabProp,
  onTabChange,
  onBrowsePlaybooks,
  onOpenOss: _onOpenOss,
  onOpenCostComparison,
  onOpenDiagnostics,
  onInspectDetectorTrace,
  anomalyStats,
  liveAgents = [],
  outcomeProjects,
  outcomeLiveTaskIds,
  onOpenOutcomeTask,
  healthSnapshot,
  className,
}: InsightsViewProps): React.ReactElement {
  const [internalTab, setInternalTab] = useState<InsightsSubTab>('insights');
  const activeTab = activeTabProp ?? internalTab;
  const tabRefs = useRef<Partial<Record<InsightsSubTab, HTMLButtonElement | null>>>({});

  const storeControlPlane = useKookrStore((s) => s.controlPlane);
  const storeHealthCacheAgeMs = useKookrStore((s) => s.healthCacheAgeMs);
  const storeHealthReceivedAtMs = useKookrStore((s) => s.healthReceivedAtMs);
  const storeHealthError = useKookrStore((s) => s.healthError);

  const effectiveHealth = useMemo<ParityHealthInput>(
    () => healthSnapshot ?? {
      controlPlane: storeControlPlane,
      healthCacheAgeMs: storeHealthCacheAgeMs,
      healthReceivedAtMs: storeHealthReceivedAtMs,
      healthError: storeHealthError,
    },
    [
      healthSnapshot,
      storeControlPlane,
      storeHealthCacheAgeMs,
      storeHealthReceivedAtMs,
      storeHealthError,
    ],
  );

  const [windowChoice, setWindowChoice] = useState<TimeWindow>('7d');
  const [ledger, setLedger] = useState<OutcomeLedgerResponse | null>(null);
  const [costComparison, setCostComparison] = useState<CostComparisonResponse | null>(null);
  const [snapshotAsOfMs, setSnapshotAsOfMs] = useState<number>(() => Date.now());
  const [clockMs, setClockMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setClockMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  function selectTab(next: InsightsSubTab): void {
    setInternalTab(next);
    onTabChange?.(next);
  }

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    const currentIndex = INSIGHTS_TABS.findIndex((t) => t.id === activeTab);
    if (currentIndex === -1) return;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % INSIGHTS_TABS.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + INSIGHTS_TABS.length) % INSIGHTS_TABS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = INSIGHTS_TABS.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = INSIGHTS_TABS[nextIndex]!.id;
    selectTab(nextTab);
    tabRefs.current[nextTab]?.focus();
    // When a host unmounts InsightsView to switch routes for `system`/`audit`,
    // keep focus off `document.body` by moving it to the new route's anchor.
    if (
      (nextTab === 'system' || nextTab === 'audit')
      && typeof window !== 'undefined'
      && typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        if (document.getElementById(`insights-tab-${nextTab}`)) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target = (
          nextTab === 'audit'
            ? document.querySelector<HTMLElement>('[data-testid="canonical-audit-log"]')
            : null
        ) ?? document.querySelector<HTMLElement>(
          '[data-testid="route-view-system"] h1, [data-testid="route-view-system"] h2',
        );
        if (!target) return;
        if (!target.hasAttribute('tabindex')) {
          target.setAttribute('tabindex', '-1');
          target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
        }
        target.focus();
      });
    }
  }

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    Promise.allSettled([
      getOutcomeLedger(windowChoice, { kind: 'all' }, controller.signal),
      getCostComparison({ window: windowChoice }, controller.signal),
    ]).then(([ledgerResult, costResult]) => {
      if (cancelled || controller.signal.aborted) return;
      const errors: string[] = [];

      if (ledgerResult.status === 'fulfilled') {
        setLedger(ledgerResult.value);
      } else {
        setLedger(null);
        const reason = ledgerResult.reason;
        if (!(reason instanceof Error && reason.name === 'AbortError')) {
          errors.push(`Outcome ledger: ${reason instanceof Error ? reason.message : String(reason)}`);
        }
      }

      if (costResult.status === 'fulfilled') {
        setCostComparison(costResult.value);
      } else {
        setCostComparison(null);
        const reason = costResult.reason;
        if (!(reason instanceof Error && reason.name === 'AbortError')) {
          errors.push(`Cost comparison: ${reason instanceof Error ? reason.message : String(reason)}`);
        }
      }

      setError(errors.length > 0 ? errors.join(' \u00B7 ') : null);
      setSnapshotAsOfMs(Date.now());
      setLoading(false);
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [windowChoice]);

  const summary = useMemo(
    () => buildInsightsSummary({
      window: windowChoice,
      ledger,
      costComparison,
      liveAgents,
      health: effectiveHealth,
      nowMs: Math.max(snapshotAsOfMs, clockMs),
    }),
    [windowChoice, ledger, costComparison, liveAgents, effectiveHealth, snapshotAsOfMs, clockMs],
  );

  const awaitingInitialHealthPoll = Boolean(
    effectiveHealth
    && effectiveHealth.healthReceivedAtMs === null
    && !effectiveHealth.healthError
    && summary.parity.diffs.length > 0
    && summary.parity.diffs.every((diff) => diff.field === 'healthStatus' && diff.actual === 'never received'),
  );
  const classes = ['insights-view', className].filter(Boolean).join(' ');

  return (
    <div className={classes} data-testid="insights-view">
      <nav className="insights-subnav" aria-label="Insights and System sections">
        <div
          className="insights-subnav__tabs"
          role="tablist"
          aria-label="Insights and System tabs"
          onKeyDown={handleTabKeyDown}
        >
          {INSIGHTS_TABS.map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[tab.id] = el;
                }}
                type="button"
                role="tab"
                id={`insights-tab-${tab.id}`}
                aria-selected={isSelected}
                aria-controls={`insights-tabpanel-${tab.id}`}
                tabIndex={isSelected ? 0 : -1}
                className={`insights-subnav__tab${isSelected ? ' insights-subnav__tab--active' : ''}`}
                onClick={() => selectTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="insights-subnav__meta">
          {awaitingInitialHealthPoll ? (
            <Badge status="neutral" data-testid="insights-parity-badge">
              <span>Checking health&hellip;</span>
            </Badge>
          ) : (
            <Badge
              tone={summary.parity.tone}
              data-testid="insights-parity-badge"
            >
              <span title={summary.parity.detail}>{summary.parity.statusLabel}</span>
            </Badge>
          )}
          <span className="insights-subnav__asof">
            {`as of ${summary.asOfLabel} \u00B7 n=${summary.totalSampleCount} \u00B7 ${windowChoice} window`}
          </span>
        </div>
      </nav>

      {!awaitingInitialHealthPoll
        && !summary.parity.ok
        && summary.parity.diffs.length > 0 && (
        <section
          className="insights-parity-diffs"
          data-testid="insights-parity-diffs"
          role="alert"
          aria-label="Cross-screen parity differences"
        >
          <strong className="insights-parity-diffs__title">
            {`${summary.parity.statusLabel} (${summary.parity.diffs.length} check${summary.parity.diffs.length === 1 ? '' : 's'} failed)`}
          </strong>
          <ul className="insights-parity-diffs__list">
            {summary.parity.diffs.map((diff, index) => (
              <li key={`${diff.field}-${index}`} className="insights-parity-diffs__item">
                <code className="insights-parity-diffs__field">{diff.field}</code>
                <span>{`expected ${diff.expected}, got ${diff.actual} — ${diff.message}`}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {activeTab === 'insights' && (
        <div
          role="tabpanel"
          id="insights-tabpanel-insights"
          aria-labelledby="insights-tab-insights"
          className="insights-system-stack"
        >
          <div className="insights-window-bar">
            <div className="insights-window-pills" role="group" aria-label="Time window">
              {WINDOW_OPTIONS.map((option) => {
                const active = windowChoice === option;
                return (
                  <button
                    key={option}
                    type="button"
                    className={`insights-window-pill${active ? ' insights-window-pill--active' : ''}`}
                    aria-pressed={active}
                    onClick={() => setWindowChoice(option)}
                  >
                    {option}
                  </button>
                );
              })}
            </div>
            {(onOpenCostComparison || onOpenDiagnostics) && (
              <div className="insights-actions">
                {onOpenCostComparison && (
                  <Button variant="secondary" size="sm" onClick={onOpenCostComparison}>
                    Cost Comparison
                  </Button>
                )}
                {onOpenDiagnostics && (
                  <Button variant="secondary" size="sm" onClick={onOpenDiagnostics}>
                    Diagnostics
                  </Button>
                )}
              </div>
            )}
          </div>

          {error && (
            <div className="insights-status-banner insights-status-banner--error" role="alert">
              {error}
            </div>
          )}
          {loading && !ledger && !costComparison && (
            <div className="insights-status-banner" role="status">
              Loading Insights telemetry…
            </div>
          )}

          <div className="insights-kpi-grid" data-testid="insights-kpi-grid">
            {summary.kpis.map((card) => {
              const badgeStyle = card.badgeKind === 'sample' && card.badge.tone === 'neutral'
                ? { status: 'neutral' as const }
                : card.badgeKind === 'sample'
                  ? { tone: 'info' as const }
                  : badgeToneForDelta(card.badge.tone);
              return (
                <article key={card.id} className="insights-kpi-card" data-testid={`kpi-${card.id}`}>
                  <div className="insights-kpi-card__head">
                    <span className="insights-kpi-card__label">{card.label}</span>
                    <span aria-label={card.badge.ariaLabel}>
                      <Badge {...badgeStyle} icon={false}>
                        {card.badge.text}
                      </Badge>
                    </span>
                  </div>
                  <div className="insights-kpi-card__value">{card.value}</div>
                  <div className="insights-kpi-card__footnote">{card.footnote}</div>
                </article>
              );
            })}
          </div>

          <div className="insights-split-grid">
            <CostDistributionScatter
              pricedTasks={summary.outliers.pricedTasks}
              outliers={summary.outliers.outliers}
              excluded={summary.outliers.excluded}
              p90Usd={summary.outliers.p90Usd}
              thresholdUsd={summary.outliers.thresholdUsd}
              windowLabel={windowChoice}
            />
            <section className="insights-card">
              <div className="insights-card__header">
                <h3 className="insights-card__title">
                  Noisy Detector Quarantine
                  <span className="insights-card__subtitle">{' (>20% fire rate)'}</span>
                </h3>
              </div>
              <DetectorQuarantinePanel
                compact
                stats={anomalyStats}
                send={send}
                onInspectTrace={onInspectDetectorTrace}
                onOpenAuditLog={() => selectTab('audit')}
              />
            </section>
          </div>

          <CanonicalAuditLogView
            limit={12}
            syncUrl={false}
            onOpenFullAuditLog={() => selectTab('audit')}
          />

          <OutcomeLedgerPanel
            projects={outcomeProjects}
            liveTaskIds={outcomeLiveTaskIds}
            onOpenTask={onOpenOutcomeTask}
          />
        </div>
      )}

      {activeTab === 'system' && (
        <div
          role="tabpanel"
          id="insights-tabpanel-system"
          aria-labelledby="insights-tab-system"
          className="insights-system-stack"
        >
          <section className="insights-card">
            <div className="insights-card__header">
              <h3 className="insights-card__title">Noisy Detector Quarantine &amp; Circuit Breakers</h3>
              {onOpenDiagnostics && (
                <Button variant="secondary" size="sm" onClick={onOpenDiagnostics}>
                  Diagnostics dialog
                </Button>
              )}
            </div>
            <DetectorQuarantinePanel
              stats={anomalyStats}
              send={send}
              onInspectTrace={onInspectDetectorTrace}
              onOpenAuditLog={() => selectTab('audit')}
            />
          </section>
          <SessionHealthPanel />
          <PipelineStarvationPanel />
          <LessonYieldPanel />
          <LiveFrictionCalibrationPanel />
          <FindingEvidenceDiagnosticsPanel />
        </div>
      )}

      {activeTab === 'audit' && (
        <div role="tabpanel" id="insights-tabpanel-audit" aria-labelledby="insights-tab-audit">
          <CanonicalAuditLogView syncUrl />
        </div>
      )}

      {activeTab === 'oss' && (
        <div role="tabpanel" id="insights-tabpanel-oss" aria-labelledby="insights-tab-oss">
          <OssProductivityView
            embedded
            onClose={() => selectTab('insights')}
            onBrowsePlaybooks={onBrowsePlaybooks}
          />
        </div>
      )}
    </div>
  );
}
