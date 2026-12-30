import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  AggregateMetrics,
  CostAgent,
  CostComparisonReconciliation,
  CostComparisonResponse,
  PerPlaybookRow,
  PerTaskRow,
  TimeWindow,
  CostDataQuality,
  UnboundCodexAggregate,
} from '../../shared/contracts/cost-comparison.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { getCostComparison } from '../api/index.js';
import {
  loadCostComparisonPrefs,
  saveCostComparisonPrefs,
  type CostComparisonAgentFilter,
} from '../store/cost-comparison-prefs.js';
import { Icon, type IconName } from './ui/index.js';
import '../styles/features-r3-cost.css';

/**
 * Cost Comparison panel v2 (rfc-cost-comparison-panel.md, Round 3 I-03).
 * Renders three sections:
 *
 *   1. Per-playbook horizontal SVG bar chart + toggleable comparison table
 *      (stacked key-value cards on <640px mobile, SVG unmounted)
 *   2. Aggregate summary — 4-column KPI strip reconciling integer-cent settled
 *      spend vs live in-flight spend + compact per-agent cards
 *   3. Per-task table with cohort pills, monospace model badges, concise
 *      timestamps, and 5-tier pricing badges (stacked cards on <640px mobile)
 *
 * Top of the panel: time-window selector (24h / 7d / 30d / all), dynamic
 * provider chips, free-text search, homogeneous CSV export, and R17-priority
 * notes stack (top 3 inline, rest collapsed).
 *
 * The panel is read-only telemetry. It does not write back to the server.
 * A live per-task name can open that dashboard task (issue #3331) using the
 * host's existing selection path — still no API or archive fetch.
 */

interface Props {
  onClose: () => void;
  /**
   * Task IDs that have a live dashboard agent right now (issue #3331). A row
   * whose `taskId` is in this set gets an active "Open task" name; every other
   * row — historical spend, or a task with no live agent — stays plain text.
   * Defaults to empty, so with no wiring no name is openable. Membership is
   * keyed on `taskId`, never a display label.
   */
  liveTaskIds?: ReadonlySet<string>;
  /**
   * Select the live task behind a per-task row. Only ever called with a
   * `taskId` that is in {@link liveTaskIds}. The panel also closes itself so
   * the terminal is visible after a successful open.
   */
  onOpenTask?: (taskId: string) => void;
}

const WINDOW_OPTIONS: { value: TimeWindow; label: string }[] = [
  { value: '24h', label: '24h' },
  { value: '7d',  label: '7d'  },
  { value: '30d', label: '30d' },
  { value: 'all', label: 'all' },
];

type ExtraProviderId = 'agy-cli' | 'grok-build' | 'opencode';

const EXTRA_PROVIDERS: ReadonlyArray<{ id: ExtraProviderId; label: string }> = [
  { id: 'agy-cli',    label: 'AGY' },
  { id: 'grok-build', label: 'Grok' },
  { id: 'opencode',   label: 'OpenCode' },
];

const NO_PLAYBOOK_LABEL = 'Ad-hoc / no playbook';

function formatAgentLabel(agent: string): string {
  switch (agent) {
    case 'claude-code': return 'Claude';
    case 'codex-cli':   return 'Codex';
    case 'agy-cli':     return 'AGY';
    case 'grok-build':  return 'Grok';
    case 'opencode':    return 'OpenCode';
    default:            return agent;
  }
}

function isIncludedPriced(row: PerTaskRow): boolean {
  return (
    row.dataQuality === 'complete'
    && typeof row.estimatedCostUsd === 'number'
    && Number.isFinite(row.estimatedCostUsd)
  );
}

function formatPlaybookLabel(id: string | null | undefined, name?: string | null): string {
  if (id == null || id.trim() === '' || name === '<no-playbook>') return NO_PLAYBOOK_LABEL;
  const trimmed = (name ?? id).trim();
  if (!trimmed || trimmed === '<no-playbook>') return NO_PLAYBOOK_LABEL;
  return trimmed;
}

/**
 * Match viewport width against a pixel breakpoint. Uses `window.matchMedia`
 * when available and falls back to `innerWidth` + `resize` for test DOMs
 * without `matchMedia`.
 */
function useIsMobileViewport(breakpointPx = 640): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(`(max-width: ${breakpointPx - 1}px)`).matches;
    }
    return window.innerWidth < breakpointPx;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia(`(max-width: ${breakpointPx - 1}px)`);
      const onChange = () => setIsMobile(mq.matches);
      onChange();
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onChange);
        return () => mq.removeEventListener('change', onChange);
      }
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
    const onResize = () => setIsMobile(window.innerWidth < breakpointPx);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [breakpointPx]);

  return isMobile;
}

export function CostComparisonPanel({ onClose, liveTaskIds, onOpenTask }: Props): React.ReactElement {
  // Initialize from persisted prefs (issue #3283) so a chosen window/agent
  // survives close-and-reopen; a missing or malformed stored value falls back
  // to the defaults. Read once at mount via the state initializer. Search is
  // intentionally not restored — it is a one-off query, not a standing filter.
  const [windowChoice, setWindowChoice] = useState<TimeWindow>(
    () => loadCostComparisonPrefs().window ?? '7d',
  );
  const [agentFilter, setAgentFilter] = useState<CostComparisonAgentFilter>(
    () => loadCostComparisonPrefs().agent ?? 'all',
  );
  const [search, setSearch] = useState('');
  // Debounced query string actually sent to the server. Keystrokes update `search` instantly
  // (no input lag); the fetch effect waits 300 ms of quiet before re-firing.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [data, setData] = useState<CostComparisonResponse | null>(null);
  // The window/agent/search that actually produced `data`, captured alongside it.
  // Export reads this (not the live filter state) so an export triggered during
  // an in-flight refetch — or after a refetch error, when `data` still holds the
  // last good payload — labels the file with the query the rows came from (#2422).
  const [dataContext, setDataContext] = useState<CsvExportContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAllNotes, setShowAllNotes] = useState(false);
  const isMobile = useIsMobileViewport(640);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEscapeToClose(onClose);
  // Focus the close button on open and trap Tab inside the aria-modal dialog.
  useDialogFocus({ dialogRef, initialFocusRef: closeBtnRef });

  // Persist only the operator's explicit window/agent selections (issue #3283).
  // Search is never written. Each handler re-writes the other field so a
  // window change cannot wipe a stored agent filter and vice versa.
  function chooseWindow(next: TimeWindow): void {
    setWindowChoice(next);
    saveCostComparisonPrefs({ window: next, agent: agentFilter });
  }
  function chooseAgent(next: CostComparisonAgentFilter): void {
    setAgentFilter(next);
    saveCostComparisonPrefs({ window: windowChoice, agent: next });
  }

  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(handle);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    getCostComparison(
      { window: windowChoice, agent: agentFilter, q: debouncedSearch },
      controller.signal,
    )
      .then((body) => {
        if (cancelled) return;
        setData(body);
        setDataContext({ window: windowChoice, agent: agentFilter, search: debouncedSearch });
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [windowChoice, agentFilter, debouncedSearch]);

  const visibleNotes = useMemo(() => {
    if (!data) return { primary: [], rest: [] };
    return { primary: data.notes.slice(0, 3), rest: data.notes.slice(3) };
  }, [data]);

  const extraProviderCounts = useMemo(() => {
    const counts: Record<ExtraProviderId, number> = {
      'agy-cli': 0,
      'grok-build': 0,
      opencode: 0,
    };
    if (!data) return counts;
    for (const row of data.perTask) {
      const id = row.agent as string;
      if (id === 'agy-cli' || id === 'grok-build' || id === 'opencode') {
        counts[id] += 1;
      }
    }
    return counts;
  }, [data]);

  // Client-side CSV export of the loaded per-playbook and per-task payload
  // (#2422) — no new server route. Serialises `data` in server order (not the
  // in-panel per-task sort) and labels every row with `dataContext` (the query
  // that produced that data), keeping one homogeneous column schema across rows.
  function handleExportCsv(): void {
    if (!data || !dataContext) return;
    const csv = buildCostComparisonCsv(data, dataContext);
    downloadCsv(csv, csvFilename(dataContext.window, dataContext.agent));
  }

  return (
    <div
      ref={dialogRef}
      className="cost-comparison-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cost-cmp-title"
      tabIndex={-1}
    >
      <div className="cost-comparison-panel">
        <header className="cost-comparison-header">
          <h2 id="cost-cmp-title">Cost Comparison <span className="cost-est-badge">(est.)</span></h2>
          <div className="cost-comparison-controls">
            <select
              className="cost-window-select"
              value={windowChoice}
              onChange={(e) => chooseWindow(e.target.value as TimeWindow)}
              aria-label="Time window"
            >
              {WINDOW_OPTIONS.map(o => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
            <div className="cost-agent-chips" role="group" aria-label="Filter by agent">
              <AgentChip label="All"    value="all"          current={agentFilter} onClick={chooseAgent} />
              <AgentChip label="Claude" value="claude-code"  current={agentFilter} onClick={chooseAgent} />
              <AgentChip label="Codex"  value="codex-cli"    current={agentFilter} onClick={chooseAgent} />
              {EXTRA_PROVIDERS.map((p) => {
                const count = extraProviderCounts[p.id];
                const runWord = count === 1 ? 'run' : 'runs';
                const label = count === 0
                  ? `${p.label} (n=0 — no billed telemetry in window)`
                  : `${p.label} (${count} ${runWord}) — read-only count; agent filter applies to All / Claude / Codex`;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`cost-agent-chip${count === 0 ? ' cost-agent-chip--empty' : ''}`}
                    aria-label={label}
                    title={label}
                    disabled
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
            <input
              className="cost-search"
              type="text"
              placeholder="Search task names…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search task names"
            />
            <button
              type="button"
              className="cost-export-btn"
              onClick={handleExportCsv}
              disabled={!data}
              aria-label="Export cost comparison as CSV"
            >
              Export CSV
            </button>
          </div>
          <button
            ref={closeBtnRef}
            className="btn-icon"
            onClick={onClose}
            aria-label="Close cost comparison"
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        {data && (
          <div className="cost-comparison-meta-row">
            <div className="cost-comparison-meta" title={data.scannedAt}>
              data as of {formatConciseTimestamp(data.scannedAt)} ({data.scanDurationMs} ms)
            </div>
            {data.coverage && <CoverageSummary coverage={data.coverage} perTask={data.perTask} />}
          </div>
        )}

        {error && (
          <div className="cost-comparison-error">
            Failed to load: {error}
          </div>
        )}

        {data?.unboundCodex && <UnboundCoverageCaveat u={data.unboundCodex} />}

        {data && data.notes.length > 0 && (
          <div className="cost-notes-stack">
            {visibleNotes.primary.map((n, i) => (
              <div key={i} className="cost-note">{n.message}</div>
            ))}
            {visibleNotes.rest.length > 0 && (
              <button
                type="button"
                className="cost-notes-expander"
                aria-expanded={showAllNotes}
                onClick={() => setShowAllNotes(s => !s)}
              >
                {showAllNotes ? 'Hide' : `${visibleNotes.rest.length} more notes`}
              </button>
            )}
            {showAllNotes && visibleNotes.rest.map((n, i) => (
              <div key={`r${i}`} className="cost-note">{n.message}</div>
            ))}
          </div>
        )}

        {loading && <div className="cost-loading">Scanning…</div>}

        {data && (
          <>
            <AggregateSection data={data} />
            <PerPlaybookSection rows={data.perPlaybook} isMobile={isMobile} />
            <PerTaskSection
              rows={data.perTask}
              isMobile={isMobile}
              liveTaskIds={liveTaskIds}
              onOpenTask={onOpenTask}
              onClose={onClose}
            />
          </>
        )}
      </div>
    </div>
  );
}

function CoverageSummary({
  coverage,
  perTask,
}: {
  coverage: NonNullable<CostComparisonResponse['coverage']>;
  perTask: PerTaskRow[];
}): React.ReactElement {
  const hasFullPerTask = coverage.taskCount === perTask.length;
  const pricedTaskCount = hasFullPerTask
    ? perTask.filter(isIncludedPriced).length
    : coverage.pricedTaskCount;
  const excludedTaskCount = hasFullPerTask
    ? perTask.length - pricedTaskCount
    : coverage.excludedTaskCount;
  return (
    <div className="cost-coverage-summary" aria-label="Cost data coverage">
      <span>{coverage.taskCount} tasks</span>
      <span>{pricedTaskCount} priced</span>
      <span>{excludedTaskCount} excluded</span>
      {coverage.unboundCodexThreadCount > 0 && <span>{coverage.unboundCodexThreadCount} unbound Codex</span>}
      {coverage.abandonedCodexRolloutCount > 0 && <span>{coverage.abandonedCodexRolloutCount} abandoned</span>}
      {coverage.liveData && <span>{coverage.runningTaskCount} live</span>}
    </div>
  );
}

function AgentChip({ label, value, current, onClick }: {
  label: string; value: CostComparisonAgentFilter; current: CostComparisonAgentFilter; onClick: (v: CostComparisonAgentFilter) => void;
}): React.ReactElement {
  const selected = current === value;
  // Toggle-button semantics (`aria-pressed`) match the actual UX better than a tablist
  // would — these chips are filters, not view selectors.
  return (
    <button
      type="button"
      className={`cost-agent-chip${selected ? ' selected' : ''}`}
      aria-pressed={selected}
      onClick={() => onClick(value)}
    >
      {label}
    </button>
  );
}

// ---------- Integer-cent reconciliation -----------------------------------------

function deriveReconciliation(data: CostComparisonResponse): CostComparisonReconciliation {
  if (data.reconciliation) return data.reconciliation;

  let settledCents = 0;
  let liveCents = 0;
  let settledTaskCount = 0;
  let liveTaskCount = 0;
  const liveIds: string[] = [];

  for (const row of data.perTask) {
    if (!isIncludedPriced(row)) {
      continue;
    }
    const cents = Math.round((row.estimatedCostUsd as number) * 100);
    if (row.isTerminal) {
      settledCents += cents;
      settledTaskCount += 1;
    } else {
      liveCents += cents;
      liveTaskCount += 1;
      liveIds.push(row.taskId);
    }
  }

  const aggEntries = Object.values(data.aggregate).filter(
    (m): m is AggregateMetrics => Boolean(m),
  );
  const aggTotalUsd = aggEntries.reduce(
    (sum, m) => sum + (Number.isFinite(m.totalCostUsd) ? m.totalCostUsd : 0),
    0,
  );
  const totalCents = Math.round(aggTotalUsd * 100);

  // Older payloads may carry aggregate summaries with empty perTask rows.
  if (settledTaskCount === 0 && liveTaskCount === 0 && aggEntries.some((m) => m.pricedTaskCount > 0)) {
    const pricedCount = aggEntries.reduce((sum, m) => sum + m.pricedTaskCount, 0);
    return {
      asOf: data.scannedAt,
      settledCents: totalCents,
      liveCents: 0,
      totalCents,
      residualCents: 0,
      settledTaskCount: pricedCount,
      liveTaskCount: 0,
      liveIds: [],
    };
  }

  const residualCents = totalCents - (settledCents + liveCents);
  return {
    asOf: data.scannedAt,
    settledCents: settledCents === 0 ? 0 : settledCents,
    liveCents: liveCents === 0 ? 0 : liveCents,
    totalCents: totalCents === 0 ? 0 : totalCents,
    residualCents: residualCents === 0 ? 0 : residualCents,
    settledTaskCount,
    liveTaskCount,
    liveIds,
  };
}

function computeDurationSummary(data: CostComparisonResponse): {
  medianMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  sampleCount: number;
} {
  const durations = data.perTask
    .filter((row) => row.isTerminal && typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs > 0)
    .map((row) => row.durationMs as number)
    .sort((a, b) => a - b);

  if (durations.length > 0) {
    return {
      medianMs: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      maxMs: durations[durations.length - 1] ?? null,
      sampleCount: durations.length,
    };
  }

  const fallback = data.aggregate['claude-code'] ?? data.aggregate['codex-cli'];
  if (fallback && (fallback.medianDurationMs || fallback.p95DurationMs || fallback.maxDurationMs)) {
    return {
      medianMs: fallback.medianDurationMs,
      p95Ms: fallback.p95DurationMs,
      maxMs: fallback.maxDurationMs,
      sampleCount: fallback.taskCount,
    };
  }

  return { medianMs: null, p95Ms: null, maxMs: null, sampleCount: 0 };
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  const frac = idx - lo;
  return sortedAsc[lo]! * (1 - frac) + sortedAsc[hi]! * frac;
}

// ---------- Per-playbook chart + table ------------------------------------------

function PerPlaybookSection({
  rows,
  isMobile,
}: {
  rows: PerPlaybookRow[];
  isMobile: boolean;
}): React.ReactElement {
  const tableId = useId();
  const [showTable, setShowTable] = useState(true);
  const [showZeroCols, setShowZeroCols] = useState(false);

  const hasClaude = rows.some((r) => (r.perAgent['claude-code']?.pricedTaskCount ?? 0) > 0);
  const hasCodex = rows.some((r) => (r.perAgent['codex-cli']?.pricedTaskCount ?? 0) > 0);
  const hiddenAgents: string[] = [];
  if (rows.length > 0 && !hasClaude) hiddenAgents.push('Claude');
  if (rows.length > 0 && !hasCodex) hiddenAgents.push('Codex');

  const showClaudeCol = rows.length === 0 || hasClaude || showZeroCols;
  const showCodexCol = rows.length === 0 || hasCodex || showZeroCols;
  const showCostRatioCol = showClaudeCol && showCodexCol;
  const feedbackHeader = showClaudeCol && showCodexCol ? 'Feedback ratio' : 'Feedback';

  return (
    <section className="cost-per-playbook">
      <div className="cost-section-header">
        <h3>Per playbook (≥1 run/agent in window)</h3>
        {rows.length > 0 && (
          <div className="cost-section-actions">
            {hiddenAgents.length > 0 && (
              <button
                type="button"
                className="cost-section-toggle"
                aria-pressed={showZeroCols}
                onClick={() => setShowZeroCols((v) => !v)}
              >
                {showZeroCols ? 'Hide n=0 columns' : `Show n=0 columns (${hiddenAgents.join(', ')})`}
              </button>
            )}
            <button
              type="button"
              className="cost-section-toggle"
              aria-expanded={showTable}
              aria-controls={tableId}
              onClick={() => setShowTable((v) => !v)}
            >
              {showTable ? 'Hide data table' : 'Show data table'}
            </button>
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="cost-empty">No tasks in this window.</div>
      ) : (
        <>
          {/* Unmount SVG on <640px mobile viewports so charts never clip or force horizontal scroll. */}
          {!isMobile && (
            <PlaybookBarChart
              rows={rows}
              showClaude={showClaudeCol}
              showCodex={showCodexCol}
              describedById={showTable ? tableId : undefined}
            />
          )}

          {showTable && (
            isMobile ? (
              <div id={tableId} className="cost-mobile-card-list" role="region" aria-label="Per playbook cost comparison cards">
                {rows.map((row) => {
                  const c = row.perAgent['claude-code'];
                  const x = row.perAgent['codex-cli'];
                  return (
                    <article key={row.playbookId ?? NO_PLAYBOOK_LABEL} className="cost-mobile-card">
                      <div className="cost-mobile-card__head">
                        <strong className="cost-mobile-card__title">
                          {formatPlaybookLabel(row.playbookId, row.playbookName)}
                        </strong>
                      </div>
                      <dl className="cost-mobile-kv">
                        {showClaudeCol && (
                          <>
                            <dt>Claude</dt>
                            <dd><AgentMetricCell m={c} /></dd>
                          </>
                        )}
                        {showCodexCol && (
                          <>
                            <dt>Codex</dt>
                            <dd><AgentMetricCell m={x} /></dd>
                          </>
                        )}
                        {showCostRatioCol && (
                          <>
                            <dt>Cost ratio</dt>
                            <dd>{formatCostRatio(c, x)}</dd>
                          </>
                        )}
                        <dt>{feedbackHeader}</dt>
                        <dd>
                          {showClaudeCol && showCodexCol
                            ? formatThumbsRatio(c, x)
                            : showClaudeCol
                              ? (c ? formatThumbsRate(c) : '—')
                              : (x ? formatThumbsRate(x) : '—')}
                        </dd>
                      </dl>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div
                id={tableId}
                className="cost-table-wrap"
                tabIndex={0}
                role="region"
                aria-label="Per playbook cost comparison table"
              >
                <table className="cost-table">
                  <thead>
                    <tr>
                      <th>Playbook</th>
                      {showClaudeCol && <th>Claude</th>}
                      {showCodexCol && <th>Codex</th>}
                      {showCostRatioCol && <th>Cost ratio</th>}
                      <th>{feedbackHeader}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const c = row.perAgent['claude-code'];
                      const x = row.perAgent['codex-cli'];
                      return (
                        <tr key={row.playbookId ?? NO_PLAYBOOK_LABEL}>
                          <td>{formatPlaybookLabel(row.playbookId, row.playbookName)}</td>
                          {showClaudeCol && <td><AgentMetricCell m={c} /></td>}
                          {showCodexCol && <td><AgentMetricCell m={x} /></td>}
                          {showCostRatioCol && <td>{formatCostRatio(c, x)}</td>}
                          <td>
                            {showClaudeCol && showCodexCol
                              ? formatThumbsRatio(c, x)
                              : showClaudeCol
                                ? (c ? formatThumbsRate(c) : '—')
                                : (x ? formatThumbsRate(x) : '—')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          )}
        </>
      )}
    </section>
  );
}

function PlaybookBarChart({
  rows,
  showClaude,
  showCodex,
  describedById,
}: {
  rows: PerPlaybookRow[];
  showClaude: boolean;
  showCodex: boolean;
  describedById?: string;
}): React.ReactElement {
  const avg = (m: AggregateMetrics | undefined): number =>
    m && m.pricedTaskCount > 0 ? m.totalCostUsd / m.pricedTaskCount : 0;

  const maxAvg = Math.max(
    0.01,
    ...rows.flatMap((row) => [
      showClaude ? avg(row.perAgent['claude-code']) : 0,
      showCodex ? avg(row.perAgent['codex-cli']) : 0,
    ]),
  );

  const width = 640;
  const padLeft = 176;
  const padRight = 98;
  const padTop = 14;
  const padBottom = 26;
  const barHeight = 14;
  const barGap = 4;
  const barsPerRow = (showClaude ? 1 : 0) + (showCodex ? 1 : 0);
  const rowHeight = Math.max(30, barsPerRow * barHeight + Math.max(0, barsPerRow - 1) * barGap + 14);
  const plotWidth = width - padLeft - padRight;
  const height = padTop + rows.length * rowHeight + padBottom;
  const axisY = height - padBottom;

  const ticks = [0, 0.5, 1].map((frac) => ({
    x: padLeft + plotWidth * frac,
    label: frac === 0 ? '$0' : formatUsd(maxAvg * frac),
  }));

  function truncate(label: string, maxLen = 22): string {
    return label.length <= maxLen ? label : `${label.slice(0, maxLen - 1)}\u2026`;
  }

  return (
    <div className="cost-playbook-chart-card">
      <div className="cost-chart-legend" aria-hidden="true">
        {showClaude && (
          <span className="cost-chart-legend-item">
            <span className="cost-chart-swatch cost-chart-swatch--claude" />
            Claude avg / priced run
          </span>
        )}
        {showCodex && (
          <span className="cost-chart-legend-item">
            <span className="cost-chart-swatch cost-chart-swatch--codex" />
            Codex avg / priced run
          </span>
        )}
      </div>
      <svg
        className="cost-playbook-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Horizontal bar chart comparing average cost per priced run across ${rows.length} playbook${rows.length === 1 ? '' : 's'}`}
        aria-describedby={describedById}
      >
        {ticks.map((tick) => (
          <g key={tick.x}>
            <line
              x1={tick.x}
              y1={padTop}
              x2={tick.x}
              y2={axisY}
              className="cost-chart-grid"
            />
            <text
              x={tick.x}
              y={height - 6}
              textAnchor={tick.x === padLeft ? 'start' : tick.x === padLeft + plotWidth ? 'end' : 'middle'}
              className="cost-chart-axis-text"
            >
              {tick.label}
            </text>
          </g>
        ))}

        {rows.map((row, idx) => {
          const yBase = padTop + idx * rowHeight + 7;
          const label = formatPlaybookLabel(row.playbookId, row.playbookName);
          const bars: Array<{ key: string; metrics: AggregateMetrics | undefined; cls: string }> = [];
          if (showClaude) bars.push({ key: 'claude', metrics: row.perAgent['claude-code'], cls: 'cost-chart-bar--claude' });
          if (showCodex) bars.push({ key: 'codex', metrics: row.perAgent['codex-cli'], cls: 'cost-chart-bar--codex' });
          const centerY = yBase + (bars.length * barHeight + Math.max(0, bars.length - 1) * barGap) / 2 + 4;

          return (
            <g key={row.playbookId ?? NO_PLAYBOOK_LABEL}>
              <text
                x={padLeft - 10}
                y={centerY}
                textAnchor="end"
                className="cost-chart-label"
              >
                <title>{label}</title>
                {truncate(label)}
              </text>
              {bars.map((bar, bi) => {
                const value = avg(bar.metrics);
                const count = bar.metrics?.pricedTaskCount ?? 0;
                const barWidth = count > 0 ? Math.max(2, (value / maxAvg) * plotWidth) : 0;
                const y = yBase + bi * (barHeight + barGap);
                const valueText = count > 0 ? `${formatUsd(value)} · n=${count}` : 'n=0';
                return (
                  <g key={bar.key}>
                    {barWidth > 0 && (
                      <rect
                        x={padLeft}
                        y={y}
                        width={barWidth}
                        height={barHeight}
                        rx={2}
                        className={bar.cls}
                      />
                    )}
                    <text
                      x={padLeft + barWidth + 6}
                      y={y + barHeight - 2}
                      className="cost-chart-value"
                    >
                      {valueText}
                    </text>
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------- Aggregate KPI strip + compact agent cards ---------------------------

function AggregateSection({ data }: {
  data: CostComparisonResponse;
}): React.ReactElement {
  const claude = data.aggregate['claude-code'];
  const codex = data.aggregate['codex-cli'];
  const hasAgents = Boolean(claude || codex);
  const hasAnySignal = hasAgents || data.perTask.length > 0 || Boolean(data.reconciliation) || Boolean(data.coverage);

  const recon = useMemo(() => deriveReconciliation(data), [data]);
  const dur = useMemo(() => computeDurationSummary(data), [data]);

  const totalPriced = recon.settledTaskCount + recon.liveTaskCount;
  const excludedCount = data.coverage && data.coverage.taskCount !== data.perTask.length
    ? data.coverage.excludedTaskCount
    : data.perTask.filter((r) => !isIncludedPriced(r)).length;
  const runningTotal = data.coverage?.runningTaskCount ?? recon.liveTaskCount;

  const liveSubParts = [`${recon.liveTaskCount} live priced`];
  if (runningTotal > recon.liveTaskCount) {
    liveSubParts.push(`${runningTotal} running total`);
  }
  const excludedSubParts = [`residual: ${formatResidualCents(recon.residualCents)}`];
  if ((data.coverage?.abandonedCodexRolloutCount ?? 0) > 0) {
    excludedSubParts.push(`${data.coverage!.abandonedCodexRolloutCount} abandoned`);
  }

  return (
    <section className="cost-aggregate">
      <h3>Aggregate summary (settled vs. live)</h3>
      {!hasAnySignal ? (
        <div className="cost-empty">No tasks in this window.</div>
      ) : (
        <>
          <div className="cost-kpi-strip" role="region" aria-label="Cost comparison summary metrics">
            <div className="cost-kpi-card" data-testid="cost-kpi-settled">
              <span className="cost-kpi-label">Settled Spend</span>
              <span className="cost-kpi-value">
                {totalPriced === 0 ? '—' : formatCentsUsd(recon.settledCents)}
              </span>
              <span className="cost-kpi-sub">
                {recon.settledTaskCount} settled {recon.settledTaskCount === 1 ? 'run' : 'runs'}
              </span>
            </div>

            <div
              className={`cost-kpi-card${recon.liveTaskCount > 0 ? ' cost-kpi-card--live' : ''}`}
              data-testid="cost-kpi-live"
              title={recon.liveIds.length > 0 ? `Excluded live task IDs: ${recon.liveIds.join(', ')}` : undefined}
            >
              <span className="cost-kpi-label">Live In-Flight (excluded)</span>
              <span className="cost-kpi-value">{formatCentsUsd(recon.liveCents)}</span>
              <span className="cost-kpi-sub">{liveSubParts.join(' · ')}</span>
            </div>

            <div className="cost-kpi-card" data-testid="cost-kpi-duration">
              <span className="cost-kpi-label">Median / P95 Duration</span>
              <span className="cost-kpi-value">
                {dur.medianMs == null && dur.p95Ms == null
                  ? '—'
                  : `${formatDur(dur.medianMs)} / ${formatDur(dur.p95Ms)}`}
              </span>
              <span className="cost-kpi-sub">
                {dur.sampleCount > 0
                  ? `max ${formatDur(dur.maxMs)} · n=${dur.sampleCount}`
                  : 'no terminal durations'}
              </span>
            </div>

            <div
              className={`cost-kpi-card${recon.residualCents !== 0 ? ' cost-kpi-card--warn' : ''}`}
              data-testid="cost-kpi-excluded"
            >
              <span className="cost-kpi-label">Unpriced &amp; Excluded</span>
              <span className="cost-kpi-value">{excludedCount}</span>
              <span className="cost-kpi-sub">{excludedSubParts.join(' · ')}</span>
            </div>
          </div>

          {hasAgents && (
            <div className="cost-aggregate-grid">
              {claude && <AgentAggregateCard label="Claude" m={claude} />}
              {codex  && <AgentAggregateCard label="Codex"  m={codex} />}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function AgentMetricCell({ m }: { m: AggregateMetrics | undefined }): React.ReactElement {
  if (!m || m.pricedTaskCount === 0) {
    return (
      <span className="cost-agent-metric" aria-label="No average cost, n equals 0">
        <span className="cost-agent-avg">—</span>
        <span aria-hidden="true"> </span>
        <span className="cost-agent-count">n=0</span>
      </span>
    );
  }
  const average = m.totalCostUsd / m.pricedTaskCount;
  return (
    <span className="cost-agent-metric" aria-label={`${formatUsd(average)} average, n equals ${m.pricedTaskCount}`}>
      <span className="cost-agent-avg">{formatUsd(average)} avg</span>
      <span aria-hidden="true"> </span>
      <span className="cost-agent-count">n={m.pricedTaskCount}</span>
    </span>
  );
}

function AgentAggregateCard({ label, m }: { label: string; m: AggregateMetrics }): React.ReactElement {
  return (
    <div className="cost-aggregate-card">
      <h4>{label}</h4>
      <div className="cost-stat">
        <span className="cost-stat-label">tasks</span> <span className="cost-stat-val">{m.taskCount}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">total</span> <span className="cost-stat-val">{formatUsd(m.totalCostUsd)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">in tok</span> <span className="cost-stat-val">{formatTokens(m.inputTokens)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">out tok</span> <span className="cost-stat-val">{formatTokens(m.outputTokens)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">cache rd</span> <span className="cost-stat-val">{formatTokens(m.cacheReadTokens)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">med dur</span> <span className="cost-stat-val">{formatDur(m.medianDurationMs)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">p95 dur</span> <span className="cost-stat-val">{formatDur(m.p95DurationMs)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">max dur</span> <span className="cost-stat-val">{formatDur(m.maxDurationMs)}</span>
      </div>
      <div className="cost-stat">
        <span className="cost-stat-label">Feedback rate</span> <span className="cost-stat-val">{formatThumbsRate(m)}</span>
      </div>
    </div>
  );
}

function UnboundCoverageCaveat({ u }: { u: UnboundCodexAggregate }): React.ReactElement {
  const dq = u.dataQualityCounts;
  const qualityHints: string[] = [];
  if (dq['unknown-pricing'] > 0) qualityHints.push(`${dq['unknown-pricing']} unknown-pricing`);
  if (dq['codex-no-tokens'] > 0) qualityHints.push(`${dq['codex-no-tokens']} no-tokens`);
  if (dq['codex-parse-error'] > 0) qualityHints.push(`${dq['codex-parse-error']} parse-error`);
  return (
    <section className="cost-coverage-caveat" aria-label="Coverage caveats">
      <h3>Coverage caveats</h3>
      <div className="cost-unbound-line">
        <strong>Unbound Codex</strong>
        <span>{u.threadCount} threads</span>
        <span>{formatUsd(u.totalCostUsd)} priced</span>
        <span>{formatTokens(u.totalInputTokens)} input</span>
        <span>{formatTokens(u.totalOutputTokens)} output</span>
        <span>{formatTokens(u.totalCachedInputTokens)} cached input</span>
      </div>
      {qualityHints.length > 0 && (
        <div className="cost-unbound-quality">Incomplete unbound rows: {qualityHints.join(', ')}</div>
      )}
    </section>
  );
}

// ---------- Per-task table, cohorts & mobile cards ------------------------------

type PerTaskSortKey = 'cost' | 'duration' | 'started';
type SortDir = 'asc' | 'desc';
type CohortFilter = 'all' | 'settled' | 'live' | 'excluded';

function rowMatchesCohort(row: PerTaskRow, cohort: CohortFilter): boolean {
  const included = isIncludedPriced(row);
  switch (cohort) {
    case 'all':
      return true;
    case 'settled':
      return included && row.isTerminal;
    case 'live':
      return included && !row.isTerminal;
    case 'excluded':
      return !included;
  }
}

function sortValue(row: PerTaskRow, key: PerTaskSortKey): number | null {
  switch (key) {
    case 'cost':
      return row.estimatedCostUsd;
    case 'duration':
      return row.durationMs;
    case 'started': {
      const started = Date.parse(row.startedAt);
      return Number.isFinite(started) ? started : null;
    }
  }
}

/**
 * Client-side reorder of the per-task table (#3299). Null/unparseable keys
 * always sort last so "most expensive / longest / newest" still answers the
 * operator question without unpriced rows jumping to the top. Equal keys keep
 * their server-order relative positions (stable via original index).
 */
function sortPerTaskRows(rows: PerTaskRow[], key: PerTaskSortKey, dir: SortDir): PerTaskRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const av = sortValue(a.row, key);
      const bv = sortValue(b.row, key);
      if (av == null && bv == null) return a.index - b.index;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = av - bv;
      if (cmp !== 0) return cmp * sign;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

function PerTaskSortHeader({
  label,
  accessibleName,
  column,
  sortKey,
  sortDir,
  onSort,
}: {
  label: string;
  accessibleName: string;
  column: PerTaskSortKey;
  sortKey: PerTaskSortKey | null;
  sortDir: SortDir;
  onSort: (key: PerTaskSortKey) => void;
}): React.ReactElement {
  const active = sortKey === column;
  const ariaSort = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <th aria-sort={ariaSort}>
      <button
        type="button"
        className="cost-sort-btn"
        onClick={() => onSort(column)}
      >
        {label === accessibleName ? (
          label
        ) : (
          <>
            <span aria-hidden="true">{label}</span>
            <span className="sr-only">{accessibleName}</span>
          </>
        )}
        {active && <span aria-hidden="true">{sortDir === 'asc' ? ' ▲' : ' ▼'}</span>}
      </button>
    </th>
  );
}

function PerTaskSection({
  rows,
  isMobile,
  liveTaskIds,
  onOpenTask,
  onClose,
}: {
  rows: PerTaskRow[];
  isMobile: boolean;
  liveTaskIds?: ReadonlySet<string>;
  onOpenTask?: (taskId: string) => void;
  onClose: () => void;
}): React.ReactElement {
  // Default is the server's order. First click on a column sorts descending
  // (most expensive / longest / newest first); a second click on the same
  // column flips to ascending.
  const [sortKey, setSortKey] = useState<PerTaskSortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [cohort, setCohort] = useState<CohortFilter>('all');

  function toggleSort(key: PerTaskSortKey): void {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
      return;
    }
    setSortKey(key);
    setSortDir('desc');
  }

  const cohortCounts = useMemo(() => ({
    all: rows.length,
    settled: rows.filter((r) => rowMatchesCohort(r, 'settled')).length,
    live: rows.filter((r) => rowMatchesCohort(r, 'live')).length,
    excluded: rows.filter((r) => rowMatchesCohort(r, 'excluded')).length,
  }), [rows]);

  const filteredRows = useMemo(
    () => (cohort === 'all' ? rows : rows.filter((r) => rowMatchesCohort(r, cohort))),
    [rows, cohort],
  );

  const visibleRows = useMemo(
    () => (sortKey == null ? filteredRows : sortPerTaskRows(filteredRows, sortKey, sortDir)),
    [filteredRows, sortKey, sortDir],
  );

  const headingText = cohort === 'all'
    ? `Tasks (${rows.length})`
    : `Tasks (${visibleRows.length} of ${rows.length})`;

  const cohortOptions: Array<{ value: CohortFilter; label: string }> = [
    { value: 'all',      label: `All (${cohortCounts.all})` },
    { value: 'settled',  label: `Settled (${cohortCounts.settled})` },
    { value: 'live',     label: `Live (${cohortCounts.live})` },
    { value: 'excluded', label: `Excluded (${cohortCounts.excluded})` },
  ];

  return (
    <section className="cost-per-task">
      <div className="cost-section-header">
        <h3>{headingText}</h3>
        {rows.length > 0 && (
          <div className="cost-cohort-chips" role="group" aria-label="Filter tasks by cohort">
            {cohortOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`cost-cohort-chip${cohort === opt.value ? ' selected' : ''}`}
                aria-pressed={cohort === opt.value}
                onClick={() => setCohort(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="cost-empty">No tasks match the current filters.</div>
      ) : visibleRows.length === 0 ? (
        <div className="cost-empty">
          <span>No tasks in this cohort.</span>
          <button type="button" className="cost-section-toggle" onClick={() => setCohort('all')}>
            Show all cohorts
          </button>
        </div>
      ) : isMobile ? (
        <div className="cost-mobile-card-list" role="region" aria-label="Per task cost comparison cards">
          {visibleRows.map((r) => (
            <article key={r.taskId} className={`cost-mobile-card cost-row dq-${r.dataQuality}`}>
              <div className="cost-mobile-card__head">
                <span className="cost-mobile-card__title">
                  <PerTaskNameCell
                    row={r}
                    canOpen={Boolean(onOpenTask) && (liveTaskIds?.has(r.taskId) ?? false)}
                    onOpen={onOpenTask}
                    onClose={onClose}
                  />
                </span>
                <QualityBadge row={r} />
              </div>
              <dl className="cost-mobile-kv">
                <dt>Started</dt>
                <dd title={r.startedAt}>{formatConciseTimestamp(r.startedAt)}</dd>
                <dt>Agent</dt>
                <dd>{formatAgentLabel(r.agent)}</dd>
                <dt>Model</dt>
                <dd>{r.model ? <span className="cost-model-badge">{r.model}</span> : '—'}</dd>
                <dt>Playbook</dt>
                <dd>{formatPlaybookLabel(r.playbookId)}</dd>
                <dt>Duration</dt>
                <dd>{formatRowDur(r)}</dd>
                <dt>Cost</dt>
                <dd>{r.estimatedCostUsd == null ? '—' : formatUsd(r.estimatedCostUsd)}</dd>
                <dt>Feedback</dt>
                <dd>{formatThumbCell(r.thumb)}</dd>
              </dl>
            </article>
          ))}
        </div>
      ) : (
        <div
          className="cost-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Per task cost comparison table"
        >
          <table className="cost-table cost-per-task-table">
            <thead>
              <tr>
                <th>Task</th>
                <PerTaskSortHeader label="Started" accessibleName="Started" column="started" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <th>Agent</th>
                <th>Model</th>
                <th>Playbook</th>
                <PerTaskSortHeader label="Dur" accessibleName="Duration" column="duration" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <PerTaskSortHeader label="Cost" accessibleName="Cost" column="cost" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <th>Feedback</th>
                <th>Quality</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((r) => (
                <tr key={r.taskId} className={`cost-row dq-${r.dataQuality}`}>
                  <td>
                    <PerTaskNameCell
                      row={r}
                      canOpen={Boolean(onOpenTask) && (liveTaskIds?.has(r.taskId) ?? false)}
                      onOpen={onOpenTask}
                      onClose={onClose}
                    />
                  </td>
                  <td className="cost-timestamp" title={new Date(r.startedAt).toLocaleString()}>
                    {formatConciseTimestamp(r.startedAt)}
                  </td>
                  <td>{formatAgentLabel(r.agent)}</td>
                  <td>{r.model ? <span className="cost-model-badge">{r.model}</span> : '—'}</td>
                  <td>{formatPlaybookLabel(r.playbookId)}</td>
                  <td className="cost-numeric">{formatRowDur(r)}</td>
                  <td
                    className="cost-numeric"
                    title={r.estimatedCostUsd == null ? dataQualityTooltip(r.dataQuality) : undefined}
                  >
                    {r.estimatedCostUsd == null ? (
                      <>
                        <span aria-hidden="true">—</span>
                        <span className="sr-only">{dataQualityTooltip(r.dataQuality)}</span>
                      </>
                    ) : formatUsd(r.estimatedCostUsd)}
                  </td>
                  <td>{formatThumbCell(r.thumb)}</td>
                  <td title={pricingTierInfo(r).detail}>
                    <QualityBadge row={r} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PerTaskNameCell({
  row,
  canOpen,
  onOpen,
  onClose,
}: {
  row: PerTaskRow;
  canOpen: boolean;
  onOpen?: (taskId: string) => void;
  onClose: () => void;
}): React.ReactElement {
  const label = row.taskName ?? row.taskId;
  if (canOpen && onOpen) {
    // Live task: a real button so click, keyboard, and screen reader all open
    // the same taskId — never the display label a historical row could share.
    return (
      <button
        type="button"
        className="cost-task-open"
        onClick={() => {
          onOpen(row.taskId);
          onClose();
        }}
        aria-label={`Open task ${label}`}
      >
        {label}
      </button>
    );
  }
  // Historical or unmatched row: still readable, but plainly not actionable.
  return <>{label}</>;
}

interface PricingTierDescriptor {
  tier: 'settled' | 'live' | 'zero-tok' | 'missing-usage' | 'unpriced' | 'excluded';
  label: string;
  icon: IconName;
  detail: string;
}

function pricingTierInfo(row: PerTaskRow): PricingTierDescriptor {
  const isZeroTokens =
    row.inputTokens === 0
    && row.outputTokens === 0
    && row.cacheReadTokens === 0
    && row.cacheWriteTokens === 0;

  if (row.dataQuality === 'complete') {
    if (isZeroTokens) {
      return {
        tier: 'zero-tok',
        label: 'Zero tok',
        icon: 'clock',
        detail: 'Complete record with zero recorded input, output, or cache tokens.',
      };
    }
    if (!row.isTerminal) {
      return {
        tier: 'live',
        label: 'Live',
        icon: 'activity',
        detail: 'In-flight task with live usage — excluded from settled spend reconciliation.',
      };
    }
    return {
      tier: 'settled',
      label: 'Settled',
      icon: 'check',
      detail: dataQualityTooltip('complete'),
    };
  }

  switch (row.dataQuality) {
    case 'missing-usage':
    case 'codex-no-tokens':
      return {
        tier: 'missing-usage',
        label: 'Missing usage',
        icon: 'warning',
        detail: dataQualityTooltip(row.dataQuality),
      };
    case 'unknown-pricing':
      return {
        tier: 'unpriced',
        label: 'Unpriced',
        icon: 'error',
        detail: dataQualityTooltip(row.dataQuality),
      };
    case 'codex-parse-error':
    case 'codex-rollout-not-found':
    case 'codex-rollout-abandoned':
      return {
        tier: 'excluded',
        label: 'Excluded',
        icon: 'error',
        detail: dataQualityTooltip(row.dataQuality),
      };
  }
}

function QualityBadge({ row }: { row: PerTaskRow }): React.ReactElement {
  const info = pricingTierInfo(row);
  return (
    <span
      className={`cost-quality-badge tier-${info.tier} dq-${row.dataQuality}`}
      aria-label={`${info.label}: ${info.detail}`}
    >
      <Icon name={info.icon} size={12} />
      <span>{info.label}</span>
    </span>
  );
}

// ---------- formatting helpers --------------------------------------------------

function formatUsd(n: number): string {
  if (n === 0) return '$0.00';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

function formatCentsUsd(cents: number): string {
  const abs = Math.abs(cents);
  const sign = cents < 0 ? '-' : '';
  if (abs === 0) return '$0.00';
  return `${sign}$${(abs / 100).toFixed(2)}`;
}

function formatResidualCents(cents: number): string {
  if (cents === 0) return '0\u00A2';
  return `${cents > 0 ? '+' : ''}${cents}\u00A2`;
}

function formatConciseTimestamp(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function formatDur(ms: number | null): string {
  if (ms == null || ms <= 0) return '—';
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  if (m === 0) return `${s}s`;
  if (m < 60) return `${m}m${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

function formatRowDur(row: PerTaskRow): string {
  if (row.status === 'inProgress') return 'running';
  if (!row.isTerminal) return row.status;
  return formatDur(row.durationMs);
}

function formatThumbCell(thumb: PerTaskRow['thumb']): React.ReactElement | string {
  if (thumb === 'up') {
    return <><Icon name="thumbs-up" size={14} /><span className="sr-only">Thumbs-up feedback</span></>;
  }
  if (thumb === 'down') {
    return <><Icon name="thumbs-down" size={14} /><span className="sr-only">Thumbs-down feedback</span></>;
  }
  return '—';
}

function formatCostRatio(c: AggregateMetrics | undefined, x: AggregateMetrics | undefined): string {
  if (!c || !x || c.pricedTaskCount === 0 || x.pricedTaskCount === 0) return '—';
  const cAvg = c.totalCostUsd / c.pricedTaskCount;
  const xAvg = x.totalCostUsd / x.pricedTaskCount;
  if (cAvg === 0 && xAvg === 0) return '—';
  if (cAvg === 0) return 'Codex ∞×';
  if (xAvg === 0) return 'Claude ∞×';
  if (cAvg > xAvg) return `Claude ${(cAvg / xAvg).toFixed(2)}×`;
  if (xAvg > cAvg) return `Codex ${(xAvg / cAvg).toFixed(2)}×`;
  return '1.00×';
}

function formatThumbsRatio(c: AggregateMetrics | undefined, x: AggregateMetrics | undefined): string {
  const cs = c ? formatThumbsRate(c) : '—';
  const xs = x ? formatThumbsRate(x) : '—';
  return `${cs} / ${xs}`;
}

function formatThumbsRate(m: AggregateMetrics): string {
  // Show the sample size so a 100% rate from 1 vote can't be mistaken for a
  // strong signal. Derive BOTH the percentage and the count from the same
  // up+down denominator (not the separately-transported `thumbsUpRate`) so the
  // two can never disagree, even if the transported rate ever drifts. No
  // feedback → no rate is implied.
  const { up, down } = m.thumbsCount;
  const n = up + down;
  if (n === 0) return '—';
  return `${Math.round((up / n) * 100)}% (n=${n})`;
}

function dataQualityLabel(row: PerTaskRow): string {
  if (
    row.dataQuality === 'complete'
    && row.inputTokens === 0
    && row.outputTokens === 0
    && row.cacheReadTokens === 0
    && row.cacheWriteTokens === 0
  ) {
    return 'zero tokens';
  }
  switch (row.dataQuality) {
    case 'complete':                  return 'priced';
    case 'missing-usage':             return 'missing usage';
    case 'unknown-pricing':           return 'unknown price';
    case 'codex-parse-error':         return 'parse error';
    case 'codex-no-tokens':           return 'no tokens';
    case 'codex-rollout-not-found':   return 'missing rollout';
    case 'codex-rollout-abandoned':   return 'abandoned';
  }
}

function dataQualityTooltip(q: CostDataQuality): string {
  switch (q) {
    case 'complete':                  return 'Complete data — cost computed from tokens and a verified pricing row.';
    case 'missing-usage':             return 'Usage not available for this task; no transcript or persisted token snapshot was found.';
    case 'unknown-pricing':           return 'Tokens are known but the model has no pricing row in pricing-tables.ts. Cost cannot be computed.';
    case 'codex-parse-error':         return 'Codex rollout schema mismatch — see startup log for details.';
    case 'codex-no-tokens':           return 'Codex rollout has no token telemetry (pre-Nov-2025 schema).';
    case 'codex-rollout-not-found':   return 'No Codex rollout file matched this task by (cwd, ±60 s). Possible ambiguity from a batch launch — see logs.';
    case 'codex-rollout-abandoned':   return 'Codex rollout exists but never reached a terminal event (Ctrl-C / kill / crash); excluded from cost.';
  }
}

// ---------- CSV export ----------------------------------------------------------

interface CsvExportContext {
  window: TimeWindow;
  agent: CostAgent | 'all';
  search: string;
}

export const COST_COMPARISON_CSV_HEADERS = [
  'snapshotAsOf',
  'window',
  'agentFilter',
  'search',
  'bucket',
  'playbook',
  'task',
  'taskId',
  'started',
  'agent',
  'model',
  'duration',
  'costUsd',
  'claudeAvgUsd',
  'claudeN',
  'codexAvgUsd',
  'codexN',
  'costRatio',
  'feedback',
  'quality',
] as const;

/**
 * Serialise the currently loaded per-playbook and per-task rows into one
 * homogeneous RFC-4180 CSV table (no `#` comment lines, preamble, or ragged
 * section headers) so strict parsers can ingest every row with one schema.
 *
 * Every row carries `snapshotAsOf`, `window`, `agentFilter`, `search`, and
 * `bucket` (`'playbook'` | `'task'`). Task rows preserve server row order — an
 * in-panel sort does not rearrange the file.
 */
export function buildCostComparisonCsv(
  data: CostComparisonResponse,
  ctx: CsvExportContext,
): string {
  const snapshotAsOf = csvIsoDate(data.reconciliation?.asOf ?? data.scannedAt);
  const rows: string[][] = [[...COST_COMPARISON_CSV_HEADERS]];

  for (const row of data.perPlaybook) {
    const c = row.perAgent['claude-code'];
    const x = row.perAgent['codex-cli'];
    rows.push([
      snapshotAsOf,
      ctx.window,
      ctx.agent,
      ctx.search,
      'playbook',
      formatPlaybookLabel(row.playbookId, row.playbookName),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      csvAvgUsd(c),
      csvCount(c),
      csvAvgUsd(x),
      csvCount(x),
      formatCostRatio(c, x),
      formatThumbsRatio(c, x),
      '',
    ]);
  }

  for (const r of data.perTask) {
    rows.push([
      snapshotAsOf,
      ctx.window,
      ctx.agent,
      ctx.search,
      'task',
      formatPlaybookLabel(r.playbookId),
      r.taskName ?? r.taskId,
      r.taskId,
      csvIsoDate(r.startedAt),
      formatAgentLabel(r.agent),
      r.model ?? '',
      formatRowDur(r),
      r.estimatedCostUsd == null ? '' : r.estimatedCostUsd.toFixed(4),
      '',
      '',
      '',
      '',
      '',
      r.thumb ?? '',
      dataQualityLabel(r),
    ]);
  }

  return `${rows.map((cells) => cells.map(escapeCsvField).join(',')).join('\r\n')}\r\n`;
}

function csvAvgUsd(m: AggregateMetrics | undefined): string {
  if (!m || m.pricedTaskCount === 0) return '';
  return (m.totalCostUsd / m.pricedTaskCount).toFixed(4);
}

function csvCount(m: AggregateMetrics | undefined): string {
  return String(m?.pricedTaskCount ?? 0);
}

function csvIsoDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : value;
}

/**
 * RFC-4180 field escaping plus leading-formula neutralisation, mirroring the
 * server's Ralph-export escaper (core/ralph-iteration-log.ts). Escaping lives
 * here rather than being imported so the frontend bundle stays free of server
 * modules; the two paths are covered by their own tests.
 */
function escapeCsvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (!/[",\n\r]/.test(safe)) return safe;
  return `"${safe.replaceAll('"', '""')}"`;
}

function csvFilename(window: TimeWindow, agent: CostAgent | 'all'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `kookr-cost-comparison-${window}-${agent}-${stamp}.csv`;
}

function downloadCsv(csv: string, filename: string): void {
  // Lead with a UTF-8 BOM so Excel decodes the non-ASCII glyphs the panel emits
  // (× / ∞ / — in the ratio and duration columns) instead of mojibake.
  const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoke on the next tick: some WebKit builds cancel the download when the
  // object URL is revoked synchronously in the same tick as the click.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
