/**
 * Pure, unit-locked KPI and cross-screen parity helpers shared across Insights,
 * TopBar QuotaPill, FooterStatusBar, and parity contract tests (Wave 3, I-06).
 *
 * Every formatter enforces the "zero-lie" rules:
 * - Never fabricate fallback costs, counts, or percentages (`—` when unknown).
 * - Never attach percentage-point (`pp`) deltas to currency or count KPIs.
 * - Never equate unpriced AGY runs with `$0.00`.
 * - Flag samples below `n = 5` and suppress misleading `100%` feedback headlines.
 * - Format commit SHAs to exactly 7 characters (or `'dev'` when unavailable).
 */

import type {
  CostAgent,
  CostComparisonResponse,
  PerTaskRow,
  TimeWindow,
} from '../../../shared/contracts/cost-comparison.js';
import type { OutcomeLedgerResponse } from '../../../shared/contracts/outcome-ledger.js';
import type { AgentState } from '../../../shared/protocol.js';
import type { ControlPlaneHealthStatus } from '../../store/store-types.js';
import { formatCost, formatTokens } from '../../presentation.js';

export const LOW_SAMPLE_THRESHOLD = 5;
export const PARITY_COST_TOLERANCE_USD = 0.05;
export const PARITY_SNAPSHOT_SKEW_MS = 60_000;
export const PARITY_HEALTH_STALE_MS = 90_000;
export const OUTLIER_P90_MULTIPLIER = 2;

/**
 * Agents whose billed spend appears in `/api/cost-comparison`. Outcome Ledger
 * also includes subscription / unpriced agents (`agy-cli`, `grok-build`) that
 * record honest `$0` costs; scoping parity and priced-cohort KPIs to this set
 * prevents unpriced runs from inflating priced counts or diluting unit costs.
 */
const COST_COMPARISON_AGENTS: ReadonlySet<string> = new Set<CostAgent>([
  'claude-code',
  'codex-cli',
]);

export type MetricKind = 'rate' | 'currency' | 'count';
export type DeltaTone = 'ok' | 'degraded' | 'neutral';

export interface DeltaBadgeView {
  text: string;
  tone: DeltaTone;
  ariaLabel: string;
}

export interface FeedbackKpiView {
  valueText: string;
  badgeText: string;
  badgeTone: DeltaTone;
  lowSample: boolean;
  coverageText: string;
  sampleCount: number;
}

export interface OutliersResult {
  /** 90th-percentile spend across priced (`dataQuality === 'complete'`) tasks, or `null`. */
  p90Usd: number | null;
  /** Threshold above which a priced task is flagged as runaway (`2 * p90Usd`), or `null` when sample is insufficient. */
  thresholdUsd: number | null;
  /** Priced tasks strictly exceeding `2 * p90Usd` (empty when `pricedCount < 5` or `p90Usd <= 0`). */
  outliers: PerTaskRow[];
  /** Tasks excluded from pricing because `dataQuality !== 'complete'` or cost is missing/non-finite. */
  excluded: PerTaskRow[];
  /** Priced tasks usable for cost distribution plotting and p90 calculation. */
  pricedTasks: PerTaskRow[];
  pricedCount: number;
}

export interface UnpricedLiveAgentsResult {
  total: number;
  agyUnpriced: number;
  byType: Record<string, number>;
}

export type ParityDiffField =
  | 'availability'
  | 'totalKnownCostUsd'
  | 'pricedTaskCount'
  | 'completedTaskCount'
  | 'asOfSnapshot'
  | 'healthStatus'
  | 'healthCacheAgeMs'
  | 'controlPlane';

export interface ParityDiff {
  field: ParityDiffField;
  expected: string;
  actual: string;
  message: string;
}

export interface ParityHealthInput {
  controlPlane: ControlPlaneHealthStatus | null;
  healthCacheAgeMs: number | null;
  healthReceivedAtMs: number | null;
  healthError: string | null;
}

export interface ParityCheckResult {
  ok: boolean;
  tone: 'ok' | 'critical';
  statusLabel: string;
  detail: string;
  costDiffUsd: number | null;
  diffs: ParityDiff[];
  asOfIso: string | null;
}

export interface InsightsKpiCard {
  id: 'completed' | 'priced-spend' | 'cost-per-completed' | 'feedback';
  label: string;
  value: string;
  footnote: string;
  badge: {
    text: string;
    tone: DeltaTone | 'info';
    ariaLabel: string;
  };
  badgeKind: 'delta' | 'sample' | 'low-sample' | 'unit-note';
}

export interface InsightsSummary {
  kpis: InsightsKpiCard[];
  parity: ParityCheckResult;
  outliers: OutliersResult;
  hiddenAgentsNote: string | null;
  unpricedAgents: UnpricedLiveAgentsResult;
  asOfLabel: string;
  totalSampleCount: number;
  windowLabel: TimeWindow;
  pricedSpendUsd: number | null;
  pricedTaskCount: number;
}

/**
 * Truncate a commit hash to its canonical 7-character short SHA.
 * Returns `'dev'` when missing, blank, or already `'dev'`.
 */
export function formatShortSha(sha: string | null | undefined): string {
  if (typeof sha !== 'string') return 'dev';
  const trimmed = sha.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'dev') return 'dev';
  return trimmed.slice(0, 7);
}

/** True when a sample size is too small for confident headline percentages (`n < 5`). */
export function isLowSample(n: number): boolean {
  return !Number.isFinite(n) || n < LOW_SAMPLE_THRESHOLD;
}

/**
 * Guard ensuring percentage-point (`pp`) delta badges are only attached to
 * bounded rate metrics — never to currency or raw counts.
 */
export function isValidRateDeltaMetric(metricKind: MetricKind): boolean {
  return metricKind === 'rate';
}

function formatSignedCurrency(delta: number): string {
  const abs = Math.abs(delta);
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  return `${sign}${formatCost(abs)}`;
}

/**
 * Format a unit-safe KPI delta pill.
 *
 * - For `'currency'`, never emits a `pp` delta; returns `'dollar change'`
 *   when no prior dollar delta is available, or signed dollars without `pp`.
 * - For `'rate'`, expects a fractional delta (e.g. `0.27` -> `▲ +27pp`).
 * - For `'count'`, formats a signed integer count delta.
 */
export function formatDeltaBadge(
  delta: number | null,
  metricKind: MetricKind,
): DeltaBadgeView {
  if (metricKind === 'currency') {
    if (delta === null || !Number.isFinite(delta)) {
      return {
        text: 'dollar change',
        tone: 'neutral',
        ariaLabel: 'Spend change is reported in dollars, not percentage points.',
      };
    }
    const formatted = formatSignedCurrency(delta);
    return {
      text: `${formatted} ($)`,
      tone: 'neutral',
      ariaLabel: `Spend delta ${formatted} in dollars, not percentage points.`,
    };
  }

  if (metricKind === 'count') {
    if (delta === null || !Number.isFinite(delta)) {
      return {
        text: 'count',
        tone: 'neutral',
        ariaLabel: 'Count metric with no prior-window comparison.',
      };
    }
    const rounded = Math.round(delta);
    const signed = rounded > 0 ? `+${rounded}` : String(rounded);
    return {
      text: signed,
      tone: 'neutral',
      ariaLabel: `Count delta ${signed}.`,
    };
  }

  // metricKind === 'rate'
  if (delta === null || !Number.isFinite(delta)) {
    return {
      text: 'no prior',
      tone: 'neutral',
      ariaLabel: 'No prior window available for rate comparison.',
    };
  }
  const pp = Math.round(delta * 100);
  if (pp > 0) {
    return {
      text: `\u25B2 +${pp}pp`,
      tone: 'ok',
      ariaLabel: `Up ${pp} percentage points versus previous window.`,
    };
  }
  if (pp < 0) {
    return {
      text: `\u25BC ${pp}pp`,
      tone: 'degraded',
      ariaLabel: `Down ${Math.abs(pp)} percentage points versus previous window.`,
    };
  }
  return {
    text: '0pp',
    tone: 'neutral',
    ariaLabel: 'No percentage-point change versus previous window.',
  };
}

function safeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/**
 * Format input and cache-read tokens canonically so uncached prompt input and
 * cached reads are never conflated into a misleading single sum.
 */
export function formatCanonicalTokens(
  inputTokens: number,
  cacheReadTokens: number,
): string {
  const uncached = formatTokens(safeNonNegativeInt(inputTokens));
  const cacheRd = formatTokens(safeNonNegativeInt(cacheReadTokens));
  return `uncached ${uncached} \u00B7 cache rd ${cacheRd}`;
}

/**
 * Format operator feedback KPI honestly:
 * - `n === 0` returns `—` (never `0%` or `100%`).
 * - `1 <= n < 5` withholds a misleading percentage headline and surfaces `n=X · low sample`.
 * - `n >= 5` renders the rounded thumbs-up percentage alongside `n=X`.
 */
export function formatFeedbackKpi(
  thumbsUp: number,
  thumbsDown: number,
  coverage: number | null,
): FeedbackKpiView {
  const up = safeNonNegativeInt(thumbsUp);
  const down = safeNonNegativeInt(thumbsDown);
  const n = up + down;
  const coverageText = coverage !== null && Number.isFinite(coverage)
    ? `${Math.round(Math.max(0, Math.min(1, coverage)) * 100)}% coverage`
    : 'coverage \u2014';

  if (n === 0) {
    return {
      valueText: '\u2014',
      badgeText: 'n=0 \u00B7 no feedback',
      badgeTone: 'neutral',
      lowSample: true,
      coverageText,
      sampleCount: 0,
    };
  }

  if (isLowSample(n)) {
    return {
      valueText: `${up} / ${n}`,
      badgeText: `n=${n} \u00B7 low sample`,
      badgeTone: 'degraded',
      lowSample: true,
      coverageText,
      sampleCount: n,
    };
  }

  const pct = Math.round((up / n) * 100);
  return {
    valueText: `${pct}%`,
    badgeText: `n=${n}`,
    badgeTone: 'neutral',
    lowSample: false,
    coverageText,
    sampleCount: n,
  };
}

/**
 * Hide empty `codex-cli` rows (`n === 0`) so comparison views stay focused
 * while recording an explicit `Codex n=0 hidden` footnote.
 */
export function shouldHideEmptyAgentRow(agent: string, taskCount: number): boolean {
  return agent === 'codex-cli' && safeNonNegativeInt(taskCount) === 0;
}

/**
 * Partition cost-comparison task rows into priced (`dataQuality === 'complete'`)
 * and excluded rows, compute nearest-rank p90 spend, and identify runaway
 * outliers strictly exceeding `2 * p90Usd` when sample size is sufficient (`n >= 5`).
 */
export function computeP90AndOutliers(tasks: readonly PerTaskRow[]): OutliersResult {
  const pricedTasks: PerTaskRow[] = [];
  const excluded: PerTaskRow[] = [];

  for (const row of tasks) {
    if (
      row.dataQuality === 'complete'
      && row.estimatedCostUsd !== null
      && Number.isFinite(row.estimatedCostUsd)
      && row.estimatedCostUsd >= 0
    ) {
      pricedTasks.push(row);
    } else {
      excluded.push(row);
    }
  }

  const pricedCount = pricedTasks.length;
  if (pricedCount === 0) {
    return {
      p90Usd: null,
      thresholdUsd: null,
      outliers: [],
      excluded,
      pricedTasks,
      pricedCount: 0,
    };
  }

  const sortedCosts = pricedTasks
    .map((row) => row.estimatedCostUsd as number)
    .sort((a, b) => a - b);
  const p90Index = Math.min(
    sortedCosts.length - 1,
    Math.max(0, Math.ceil(0.9 * sortedCosts.length) - 1),
  );
  const p90Usd = sortedCosts[p90Index] ?? null;

  if (p90Usd === null || p90Usd <= 0 || isLowSample(pricedCount)) {
    return {
      p90Usd,
      thresholdUsd: null,
      outliers: [],
      excluded,
      pricedTasks,
      pricedCount,
    };
  }

  const thresholdUsd = p90Usd * OUTLIER_P90_MULTIPLIER;
  const outliers = pricedTasks
    .filter((row) => (row.estimatedCostUsd ?? 0) > thresholdUsd)
    .sort((a, b) => (b.estimatedCostUsd ?? 0) - (a.estimatedCostUsd ?? 0));

  return {
    p90Usd,
    thresholdUsd,
    outliers,
    excluded,
    pricedTasks,
    pricedCount,
  };
}

/**
 * Count live agents whose spend is unpriced rather than `$0.00`.
 * AGY CLI runs do not emit billed API cost, so any AGY agent without a positive
 * finite `tokenUsage.costUsd` is counted honestly under `agyUnpriced`.
 */
export function countUnpricedLiveAgents(
  agents: readonly AgentState[],
): UnpricedLiveAgentsResult {
  let total = 0;
  let agyUnpriced = 0;
  const byType: Record<string, number> = {};

  for (const agent of agents) {
    const cost = agent.tokenUsage?.costUsd;
    const hasPositiveFiniteCost = typeof cost === 'number' && Number.isFinite(cost) && cost > 0;
    const isAgyUnpriced = agent.agentType === 'agy-cli' && !hasPositiveFiniteCost;
    const isInvalidCost = agent.tokenUsage != null
      && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0);

    if (isAgyUnpriced || isInvalidCost) {
      total += 1;
      const key = agent.agentType ?? 'unknown';
      byType[key] = (byType[key] ?? 0) + 1;
      if (isAgyUnpriced) {
        agyUnpriced += 1;
      }
    }
  }

  return { total, agyUnpriced, byType };
}

function parseIsoTimestamp(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim().length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Verify cross-screen spend, snapshot, and health parity between Outcome
 * Ledger, Cost Comparison, and `/api/health`. Fails closed (`tone: 'critical'`)
 * with structured field-level `diffs[]` on any missing total, cost drift over
 * `$0.05`, priced/completed count mismatch, `asOf` snapshot skew over `60s`, or
 * stale/unreachable/degraded `/api/health`.
 */
export function computeParityCheck(input: {
  ledgerTotalUsd: number | null;
  comparisonTotalUsd: number | null;
  ledgerCompletedCount: number | null;
  comparisonCompletedCount?: number | null;
  ledgerPricedCount?: number | null;
  comparisonPricedCount?: number | null;
  ledgerGeneratedAt?: string | null;
  comparisonScannedAt?: string | null;
  liveCompletedCount?: number | null;
  health?: ParityHealthInput;
  nowMs?: number;
}): ParityCheckResult {
  const {
    ledgerTotalUsd,
    comparisonTotalUsd,
    ledgerCompletedCount,
    comparisonCompletedCount,
    ledgerPricedCount,
    comparisonPricedCount,
    ledgerGeneratedAt,
    comparisonScannedAt,
    liveCompletedCount,
    health,
    nowMs,
  } = input;

  const diffs: ParityDiff[] = [];
  const ledgerMs = parseIsoTimestamp(ledgerGeneratedAt);
  const comparisonMs = parseIsoTimestamp(comparisonScannedAt);
  const asOfIso = ledgerGeneratedAt ?? comparisonScannedAt ?? (nowMs !== undefined ? new Date(nowMs).toISOString() : null);

  if (
    ledgerTotalUsd === null
    || comparisonTotalUsd === null
    || !Number.isFinite(ledgerTotalUsd)
    || !Number.isFinite(comparisonTotalUsd)
  ) {
    diffs.push({
      field: 'availability',
      expected: 'both Outcome Ledger and Cost Comparison totals',
      actual: `ledger=${ledgerTotalUsd ?? 'missing'}, cost=${comparisonTotalUsd ?? 'missing'}`,
      message: 'Requires both Outcome Ledger and Cost Comparison totals before parity can be verified.',
    });
  }

  let costDiffUsd: number | null = null;
  if (
    ledgerTotalUsd !== null
    && comparisonTotalUsd !== null
    && Number.isFinite(ledgerTotalUsd)
    && Number.isFinite(comparisonTotalUsd)
  ) {
    costDiffUsd = Math.abs(ledgerTotalUsd - comparisonTotalUsd);
    // Small epsilon keeps exact $0.05 boundary values passing under IEEE-754.
    if (costDiffUsd > PARITY_COST_TOLERANCE_USD + 1e-9) {
      diffs.push({
        field: 'totalKnownCostUsd',
        expected: formatCost(ledgerTotalUsd),
        actual: formatCost(comparisonTotalUsd),
        message: `Spend differs by $${costDiffUsd.toFixed(2)} (exceeds $${PARITY_COST_TOLERANCE_USD.toFixed(2)} tolerance).`,
      });
    }
  }

  if (
    ledgerPricedCount != null
    && comparisonPricedCount != null
    && ledgerPricedCount !== comparisonPricedCount
  ) {
    diffs.push({
      field: 'pricedTaskCount',
      expected: String(ledgerPricedCount),
      actual: String(comparisonPricedCount),
      message: `Priced task counts differ (ledger ${ledgerPricedCount} vs cost ${comparisonPricedCount}).`,
    });
  }

  if (
    ledgerCompletedCount != null
    && comparisonCompletedCount != null
    && ledgerCompletedCount !== comparisonCompletedCount
  ) {
    diffs.push({
      field: 'completedTaskCount',
      expected: String(ledgerCompletedCount),
      actual: String(comparisonCompletedCount),
      message: `Completed task counts differ (ledger ${ledgerCompletedCount} vs cost ${comparisonCompletedCount}).`,
    });
  }

  if (ledgerGeneratedAt !== undefined && comparisonScannedAt !== undefined) {
    if (ledgerMs === null || comparisonMs === null) {
      diffs.push({
        field: 'asOfSnapshot',
        expected: 'valid ISO timestamps on both snapshots',
        actual: `ledger=${ledgerGeneratedAt ?? 'missing'}, cost=${comparisonScannedAt ?? 'missing'}`,
        message: 'Cannot verify shared asOf snapshot because one or both timestamps are missing.',
      });
    } else {
      const skewMs = Math.abs(ledgerMs - comparisonMs);
      if (skewMs > PARITY_SNAPSHOT_SKEW_MS) {
        diffs.push({
          field: 'asOfSnapshot',
          expected: `<= ${Math.round(PARITY_SNAPSHOT_SKEW_MS / 1000)}s skew`,
          actual: `${Math.round(skewMs / 1000)}s skew`,
          message: `Outcome Ledger (${ledgerGeneratedAt}) and Cost Comparison (${comparisonScannedAt}) are skewed by ${Math.round(skewMs / 1000)}s.`,
        });
      }
    }
  }

  if (health !== undefined) {
    if (health.healthError) {
      diffs.push({
        field: 'healthStatus',
        expected: 'reachable /api/health',
        actual: health.healthError,
        message: `/api/health is unreachable: ${health.healthError}.`,
      });
    }
    if (health.healthReceivedAtMs === null) {
      diffs.push({
        field: 'healthStatus',
        expected: 'received /api/health snapshot',
        actual: 'never received',
        message: 'No /api/health snapshot has been received yet.',
      });
    } else if (nowMs !== undefined && Number.isFinite(nowMs)) {
      const referenceMs = Math.max(nowMs, health.healthReceivedAtMs);
      const clientAgeMs = referenceMs - health.healthReceivedAtMs;
      if (clientAgeMs > PARITY_HEALTH_STALE_MS) {
        diffs.push({
          field: 'healthStatus',
          expected: `<= ${Math.round(PARITY_HEALTH_STALE_MS / 1000)}s since last poll`,
          actual: `${Math.round(clientAgeMs / 1000)}s ago`,
          message: `/api/health poll is stale (${Math.round(clientAgeMs / 1000)}s old).`,
        });
      }
    }
    if (
      health.healthCacheAgeMs !== null
      && Number.isFinite(health.healthCacheAgeMs)
      && health.healthCacheAgeMs > PARITY_HEALTH_STALE_MS
    ) {
      diffs.push({
        field: 'healthCacheAgeMs',
        expected: `<= ${PARITY_HEALTH_STALE_MS}ms`,
        actual: `${health.healthCacheAgeMs}ms`,
        message: `Server /api/health cache is stale (${Math.round(health.healthCacheAgeMs / 1000)}s old).`,
      });
    }
    if (
      health.controlPlane !== null
      && (health.controlPlane.collectionStatus !== 'ok' || health.controlPlane.source !== 'live')
    ) {
      const faultParts = [
        ...health.controlPlane.timedOutComponents.map((name) => `${name} timed out`),
        ...health.controlPlane.erroredComponents.map((name) => `${name} errored`),
      ];
      diffs.push({
        field: 'controlPlane',
        expected: 'ok / live',
        actual: `${health.controlPlane.collectionStatus} / ${health.controlPlane.source}`,
        message: `Control-plane health is ${health.controlPlane.collectionStatus} (${health.controlPlane.source})${faultParts.length > 0 ? `: ${faultParts.join(', ')}` : ''}.`,
      });
    }
  }

  const countNote = liveCompletedCount != null && ledgerCompletedCount != null
    ? ` Completed: ledger ${ledgerCompletedCount}, live ${liveCompletedCount}.`
    : '';

  if (diffs.length === 0) {
    return {
      ok: true,
      tone: 'ok',
      statusLabel: 'Cross-screen parity: OK',
      detail: `Ledger ${formatCost(ledgerTotalUsd!)} vs Cost ${formatCost(comparisonTotalUsd!)} (diff $${costDiffUsd!.toFixed(2)} <= $${PARITY_COST_TOLERANCE_USD.toFixed(2)}).${countNote}`,
      costDiffUsd,
      diffs,
      asOfIso,
    };
  }

  const hasAvailabilityDiff = diffs.some((diff) => diff.field === 'availability');
  const hasDataMismatch = diffs.some((diff) => (
    diff.field === 'totalKnownCostUsd'
    || diff.field === 'pricedTaskCount'
    || diff.field === 'completedTaskCount'
  ));
  const hasSkewDiff = diffs.some((diff) => diff.field === 'asOfSnapshot');

  const statusLabel = hasAvailabilityDiff
    ? 'Awaiting parity data'
    : hasDataMismatch
      ? 'Parity mismatch'
      : hasSkewDiff
        ? 'Snapshot skew'
        : 'Health parity failed';

  return {
    ok: false,
    tone: 'critical',
    statusLabel,
    detail: `${diffs.map((diff) => diff.message).join(' ')}${countNote}`,
    costDiffUsd,
    diffs,
    asOfIso,
  };
}

function formatAsOfTime(iso: string | null | undefined, nowMs?: number): string {
  const source = iso ? new Date(iso) : nowMs !== undefined ? new Date(nowMs) : null;
  if (!source || Number.isNaN(source.getTime())) return '\u2014';
  const hh = String(source.getHours()).padStart(2, '0');
  const mm = String(source.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface BuildInsightsSummaryParams {
  window: TimeWindow;
  ledger: OutcomeLedgerResponse | null;
  costComparison: CostComparisonResponse | null;
  liveAgents?: readonly AgentState[];
  health?: ParityHealthInput;
  nowMs?: number;
}

/**
 * Assemble the 4 unit-locked KPI card view-models, cross-screen parity check,
 * outlier analysis, and honest footnotes for `InsightsView`.
 */
export function buildInsightsSummary(params: BuildInsightsSummaryParams): InsightsSummary {
  const { window: windowLabel, liveAgents = [], health, nowMs } = params;
  const ledger = params.ledger && params.ledger.summary && params.ledger.quality && params.ledger.comparison && Array.isArray(params.ledger.byAgent)
    ? params.ledger
    : null;
  const costComparison = params.costComparison && params.costComparison.aggregate && Array.isArray(params.costComparison.perTask)
    ? params.costComparison
    : null;
  const unpricedAgents = countUnpricedLiveAgents(liveAgents);
  const outliers = computeP90AndOutliers(costComparison?.perTask ?? []);
  const ledgerTasks = ledger && Array.isArray(ledger.tasks) ? ledger.tasks : [];
  const ledgerByAgent = ledger ? ledger.byAgent : [];

  const claudeAgg = costComparison?.aggregate['claude-code'];
  const codexAgg = costComparison?.aggregate['codex-cli'];
  const codexLedgerRow = ledgerByAgent.find((row) => row.agentType === 'codex-cli');
  const codexTaskCount = codexAgg?.taskCount ?? codexLedgerRow?.taskCount ?? 0;
  const hideEmptyCodex = (ledger !== null || costComparison !== null)
    && shouldHideEmptyAgentRow('codex-cli', codexTaskCount);
  const hiddenAgentsNote = hideEmptyCodex ? 'Codex n=0 hidden' : null;

  // Aggregate spend & tokens strictly from real API responses.
  const comparisonTotalUsd = costComparison
    ? Object.values(costComparison.aggregate).reduce(
      (sum, entry) => sum + (entry && Number.isFinite(entry.totalCostUsd) ? entry.totalCostUsd : 0),
      0,
    )
    : null;
  const comparisonPricedCount = costComparison
    ? Object.values(costComparison.aggregate).reduce(
      (sum, entry) => sum + (entry ? entry.pricedTaskCount : 0),
      0,
    )
    : 0;
  const comparisonInputTokens = costComparison
    ? Object.values(costComparison.aggregate).reduce(
      (sum, entry) => sum + (entry ? entry.inputTokens : 0),
      0,
    )
    : null;
  const comparisonCacheReadTokens = costComparison
    ? Object.values(costComparison.aggregate).reduce(
      (sum, entry) => sum + (entry ? entry.cacheReadTokens : 0),
      0,
    )
    : null;

  // Scope the ledger's priced-task count to the same agent cohort reported by
  // Cost Comparison so honest-zero AGY/Grok rows do not trigger false parity
  // mismatches or inflate priced counts (R10-F1). Fall back to
  // `quality.costKnownTasks` only for empty or summary-only payloads.
  const ledgerPricedCount: number | null = ledger === null
    ? null
    : ledgerTasks.length > 0
      ? ledgerTasks.filter(
        (row) => COST_COMPARISON_AGENTS.has(row.agentType)
          && row.knownCostUsd != null
          && Number.isFinite(row.knownCostUsd),
      ).length
      : ledgerByAgent.length > 0
        ? ledgerByAgent.reduce((sum, row) => {
          if (
            !COST_COMPARISON_AGENTS.has(row.agentType)
            || row.costCoverage == null
            || !Number.isFinite(row.costCoverage)
            || row.costCoverage <= 0
          ) {
            return sum;
          }
          return sum + Math.round(row.costCoverage * row.taskCount);
        }, 0)
        : ledger.quality.costKnownTasks;

  // Windows that contain only honest-zero AGY/Grok rows have no billed cohort,
  // so return `null` (rendered as `—`) rather than fabricating `$0.00`. When
  // per-task rows are present, sum over the same Cost Comparison agent cohort
  // so priced agents outside that cohort (such as opencode) do not skew parity.
  const ledgerTotalUsd = ledger === null
    ? null
    : ledger.summary.taskCount === 0
      ? 0
      : ledgerPricedCount !== null && ledgerPricedCount > 0
        ? ledgerTasks.length > 0
          ? ledgerTasks.reduce(
            (sum, row) => (
              COST_COMPARISON_AGENTS.has(row.agentType)
              && row.knownCostUsd != null
              && Number.isFinite(row.knownCostUsd)
                ? sum + row.knownCostUsd
                : sum
            ),
            0,
          )
          : ledger.summary.totalKnownCostUsd
        : null;

  const pricedSpendUsd = costComparison !== null
    ? (comparisonPricedCount > 0 ? comparisonTotalUsd : null)
    : ledgerTotalUsd;

  const pricedTaskCount = costComparison !== null
    ? comparisonPricedCount
    : (ledgerPricedCount ?? 0);

  // Count completed tasks from the same priced cohort as `pricedSpendUsd` so
  // `$ / COMPLETED (PRICED)` never divides Claude/Codex dollars by unpriced
  // AGY/Grok completions, unpriced billed runs, or active/cancelled runs (R10-F2).
  const pricedCompletedCount: number | null = costComparison !== null && costComparison.perTask.length > 0
    ? costComparison.perTask.filter(
      (row) => row.dataQuality === 'complete'
        && row.status === 'completed'
        && typeof row.estimatedCostUsd === 'number'
        && Number.isFinite(row.estimatedCostUsd),
    ).length
    : ledger !== null && ledgerTasks.length > 0
      ? ledgerTasks.filter(
        (row) => COST_COMPARISON_AGENTS.has(row.agentType)
          && row.status === 'completed'
          && row.knownCostUsd != null
          && Number.isFinite(row.knownCostUsd),
      ).length
      : ledger !== null && ledgerByAgent.length > 0
        ? ledgerByAgent.reduce((sum, row) => {
          if (
            !COST_COMPARISON_AGENTS.has(row.agentType)
            || row.costCoverage == null
            || !Number.isFinite(row.costCoverage)
            || row.costCoverage <= 0
          ) {
            return sum;
          }
          // Cap at the estimated priced count for this agent row so partial
          // cost coverage cannot inflate the completed denominator.
          const pricedRowCount = Math.round(row.costCoverage * row.taskCount);
          return sum + Math.min(row.completedTaskCount, pricedRowCount);
        }, 0)
        : ledger !== null && pricedTaskCount > 0 && (
          costComparison === null || ledger.summary.taskCount === comparisonPricedCount
        )
          ? Math.min(ledger.summary.completedTaskCount, pricedTaskCount)
          : null;

  // Scope the AGY unpriced footnote to the active ledger window instead of the
  // live-agent sidebar snapshot; fall back to `liveAgents` only when no ledger
  // response is loaded (R10-F3).
  const windowAgyUnpriced = ledger === null
    ? unpricedAgents.agyUnpriced
    : ledgerTasks.length > 0
      ? ledgerTasks.filter(
        (row) => row.agentType === 'agy-cli'
          && !(typeof row.knownCostUsd === 'number' && Number.isFinite(row.knownCostUsd) && row.knownCostUsd > 0),
      ).length
      : (() => {
        const agyRow = ledgerByAgent.find((row) => row.agentType === 'agy-cli');
        return agyRow && !(Number.isFinite(agyRow.totalKnownCostUsd) && agyRow.totalKnownCostUsd > 0)
          ? agyRow.taskCount
          : 0;
      })();

  const completedCount = ledger?.summary.completedTaskCount ?? null;
  const terminalCount = ledger?.summary.terminalTaskCount ?? null;
  const verifiedCount = ledger?.summary.verifiedTaskCount ?? null;
  const completionRate = ledger?.summary.completionRate ?? null;
  const completionDelta = ledger?.comparison.available
    ? ledger.comparison.completionRate.delta
    : null;

  const verifiedPct = completedCount !== null && completedCount > 0 && verifiedCount !== null
    ? `${Math.round((verifiedCount / completedCount) * 100)}%`
    : '\u2014';

  const completedFootnote = completedCount !== null && terminalCount !== null
    ? `${completedCount} / ${terminalCount} \u00B7 verified ${verifiedCount ?? 0} (${verifiedPct})`
    : 'No terminal task telemetry yet';

  const spendLabel = claudeAgg && (!codexAgg || hideEmptyCodex)
    ? 'PRICED SPEND (CLAUDE)'
    : 'PRICED SPEND';

  const spendFootnoteParts: string[] = [];
  if (windowAgyUnpriced > 0) {
    spendFootnoteParts.push(
      `${windowAgyUnpriced} AGY run${windowAgyUnpriced === 1 ? '' : 's'} marked Unpriced (\u2260 $0.00)`,
    );
  }
  if (outliers.excluded.length > 0) {
    spendFootnoteParts.push(
      `${outliers.excluded.length} excluded (incomplete pricing)`,
    );
  }
  const spendFootnote = spendFootnoteParts.length > 0
    ? spendFootnoteParts.join(' \u00B7 ')
    : pricedTaskCount > 0
      ? `${pricedTaskCount} priced task${pricedTaskCount === 1 ? '' : 's'} complete`
      : 'No priced tasks in this window';

  const hasFinitePricedSpend = pricedSpendUsd !== null && Number.isFinite(pricedSpendUsd);
  const costPerCompleted = hasFinitePricedSpend
    && pricedTaskCount > 0
    && pricedCompletedCount !== null
    && pricedCompletedCount > 0
    ? `$${(pricedSpendUsd / pricedCompletedCount).toFixed(2)}`
    : '\u2014';
  const pricedCompletedBadgeCount = hasFinitePricedSpend
    && pricedTaskCount > 0
    && pricedCompletedCount !== null
    ? pricedCompletedCount
    : 0;

  const tokenFootnote = comparisonInputTokens !== null && comparisonCacheReadTokens !== null
    ? formatCanonicalTokens(comparisonInputTokens, comparisonCacheReadTokens)
    : ledger !== null
      ? `${formatTokens(Math.max(0, ledger.summary.totalInputTokens))} in \u00B7 cache rd unavailable`
      : 'No token breakdown yet';

  const feedback = ledger
    ? formatFeedbackKpi(
      ledger.summary.thumbsUp,
      ledger.summary.thumbsDown,
      ledger.summary.feedbackCoverage,
    )
    : formatFeedbackKpi(0, 0, null);

  const feedbackFootnote = [feedback.coverageText, hiddenAgentsNote]
    .filter(Boolean)
    .join(' \u00B7 ');

  const parityComparisonUsd = costComparison !== null
    && (comparisonPricedCount > 0 || costComparison.perTask.length === 0)
    ? comparisonTotalUsd
    : null;
  const liveCompletedCount = liveAgents.filter((agent) => agent.taskStatus === 'completed').length;
  const parity = computeParityCheck({
    ledgerTotalUsd,
    comparisonTotalUsd: parityComparisonUsd,
    ledgerCompletedCount: completedCount,
    ledgerPricedCount,
    comparisonPricedCount: costComparison !== null ? comparisonPricedCount : null,
    ledgerGeneratedAt: ledger !== null && costComparison !== null ? ledger.generatedAt : undefined,
    comparisonScannedAt: ledger !== null && costComparison !== null ? costComparison.scannedAt : undefined,
    liveCompletedCount: liveAgents.length > 0 ? liveCompletedCount : null,
    health,
    nowMs,
  });

  const kpis: InsightsKpiCard[] = [
    {
      id: 'completed',
      label: `COMPLETED (${windowLabel.toUpperCase()})`,
      value: completionRate !== null && Number.isFinite(completionRate)
        ? `${Math.round(completionRate * 100)}%`
        : '\u2014',
      footnote: completedFootnote,
      badge: formatDeltaBadge(completionDelta, 'rate'),
      badgeKind: 'delta',
    },
    {
      id: 'priced-spend',
      label: spendLabel,
      value: pricedTaskCount > 0 && pricedSpendUsd !== null && Number.isFinite(pricedSpendUsd)
        ? `$${pricedSpendUsd.toFixed(2)}`
        : '\u2014',
      footnote: spendFootnote,
      badge: formatDeltaBadge(null, 'currency'),
      badgeKind: 'unit-note',
    },
    {
      id: 'cost-per-completed',
      label: '$ / COMPLETED (PRICED)',
      value: costPerCompleted,
      footnote: tokenFootnote,
      badge: {
        text: `n=${pricedCompletedBadgeCount}`,
        tone: pricedCompletedBadgeCount > 0 ? 'info' : 'neutral',
        ariaLabel: `Sample size ${pricedCompletedBadgeCount} completed priced task${pricedCompletedBadgeCount === 1 ? '' : 's'}.`,
      },
      badgeKind: 'sample',
    },
    {
      id: 'feedback',
      label: 'OPERATOR FEEDBACK',
      value: feedback.valueText,
      footnote: feedbackFootnote,
      badge: {
        text: feedback.badgeText,
        tone: feedback.badgeTone,
        ariaLabel: feedback.lowSample
          ? `Low sample feedback (${feedback.sampleCount} rated).`
          : `Operator feedback across ${feedback.sampleCount} rated tasks.`,
      },
      badgeKind: feedback.lowSample ? 'low-sample' : 'sample',
    },
  ];

  const totalSampleCount = ledger?.summary.taskCount ?? costComparison?.perTask.length ?? 0;
  const asOfLabel = formatAsOfTime(ledger?.generatedAt ?? costComparison?.scannedAt, nowMs);

  return {
    kpis,
    parity,
    outliers,
    hiddenAgentsNote,
    unpricedAgents,
    asOfLabel,
    totalSampleCount,
    windowLabel,
    pricedSpendUsd,
    pricedTaskCount,
  };
}
