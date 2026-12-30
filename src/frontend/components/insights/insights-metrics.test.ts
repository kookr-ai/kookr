import { describe, expect, test } from 'vitest';
import type { CostComparisonResponse, PerTaskRow } from '../../../shared/contracts/cost-comparison.js';
import type { OutcomeLedgerResponse } from '../../../shared/contracts/outcome-ledger.js';
import type { AgentState } from '../../../shared/protocol.js';
import {
  buildInsightsSummary,
  computeP90AndOutliers,
  computeParityCheck,
  countUnpricedLiveAgents,
  formatCanonicalTokens,
  formatDeltaBadge,
  formatFeedbackKpi,
  formatShortSha,
  isLowSample,
  isValidRateDeltaMetric,
  shouldHideEmptyAgentRow,
} from './insights-metrics.js';

function makeTaskRow(overrides: Partial<PerTaskRow> = {}): PerTaskRow {
  return {
    taskId: overrides.taskId ?? 't-1',
    taskName: overrides.taskName ?? 'Task 1',
    agent: overrides.agent ?? 'claude-code',
    model: overrides.model ?? 'claude-sonnet-4',
    playbookId: overrides.playbookId ?? 'no-playbook',
    startedAt: overrides.startedAt ?? '2026-12-30T00:00:00.000Z',
    status: overrides.status ?? 'completed',
    isTerminal: overrides.isTerminal ?? true,
    durationMs: overrides.durationMs ?? 60_000,
    inputTokens: overrides.inputTokens ?? 1000,
    outputTokens: overrides.outputTokens ?? 200,
    cacheReadTokens: overrides.cacheReadTokens ?? 5000,
    cacheWriteTokens: overrides.cacheWriteTokens ?? 0,
    estimatedCostUsd: overrides.estimatedCostUsd !== undefined ? overrides.estimatedCostUsd : 10,
    thumb: overrides.thumb ?? null,
    dataQuality: overrides.dataQuality ?? 'complete',
  };
}

describe('insights-metrics', () => {
  test('formatShortSha truncates commit hashes to 7 chars and handles dev/empty cleanly', () => {
    expect(formatShortSha('635893995abcdef123456')).toBe('6358939');
    expect(formatShortSha('  abc1234  ')).toBe('abc1234');
    expect(formatShortSha('dev')).toBe('dev');
    expect(formatShortSha('')).toBe('dev');
    expect(formatShortSha(null)).toBe('dev');
    expect(formatShortSha(undefined)).toBe('dev');
  });

  test('isLowSample flags n < 5 and invalid numbers', () => {
    expect(isLowSample(0)).toBe(true);
    expect(isLowSample(4)).toBe(true);
    expect(isLowSample(Number.NaN)).toBe(true);
    expect(isLowSample(5)).toBe(false);
    expect(isLowSample(28)).toBe(false);
  });

  test('isValidRateDeltaMetric allows pp deltas only on rate metrics', () => {
    expect(isValidRateDeltaMetric('rate')).toBe(true);
    expect(isValidRateDeltaMetric('currency')).toBe(false);
    expect(isValidRateDeltaMetric('count')).toBe(false);
  });

  test('formatDeltaBadge refuses percentage-point badges on currency metrics', () => {
    const rateUp = formatDeltaBadge(0.27, 'rate');
    expect(rateUp.text).toBe('\u25B2 +27pp');
    expect(rateUp.tone).toBe('ok');

    const rateDown = formatDeltaBadge(-0.08, 'rate');
    expect(rateDown.text).toBe('\u25BC -8pp');
    expect(rateDown.tone).toBe('degraded');

    const currencyNull = formatDeltaBadge(null, 'currency');
    expect(currencyNull.text).toBe('$ delta, not pp');
    expect(currencyNull.tone).toBe('neutral');

    const currencyNum = formatDeltaBadge(12.5, 'currency');
    expect(currencyNum.text).toBe('+$12.50 ($)');
    expect(currencyNum.text).not.toMatch(/[+-]\d+pp/);
  });

  test('formatCanonicalTokens separates uncached input and cache reads', () => {
    expect(formatCanonicalTokens(8800, 738_700_000)).toBe('uncached 8.8k \u00B7 cache rd 738.7M');
    expect(formatCanonicalTokens(-50, Number.NaN)).toBe('uncached 0 \u00B7 cache rd 0');
  });

  test('formatFeedbackKpi suppresses misleading 100% headlines below n=5', () => {
    expect(formatFeedbackKpi(0, 0, null)).toMatchObject({
      valueText: '\u2014',
      badgeText: 'n=0 \u00B7 no feedback',
      lowSample: true,
    });

    const low = formatFeedbackKpi(2, 0, 0.01);
    expect(low.valueText).toBe('2 / 2');
    expect(low.valueText).not.toBe('100%');
    expect(low.badgeText).toBe('n=2 \u00B7 low sample');
    expect(low.coverageText).toBe('1% coverage');

    const enough = formatFeedbackKpi(8, 2, 0.5);
    expect(enough.valueText).toBe('80%');
    expect(enough.badgeText).toBe('n=10');
    expect(enough.lowSample).toBe(false);
  });

  test('shouldHideEmptyAgentRow hides codex-cli only when taskCount is 0', () => {
    expect(shouldHideEmptyAgentRow('codex-cli', 0)).toBe(true);
    expect(shouldHideEmptyAgentRow('codex-cli', 1)).toBe(false);
    expect(shouldHideEmptyAgentRow('claude-code', 0)).toBe(false);
  });

  test('computeP90AndOutliers detects >2x p90 outliers and collects excluded rows', () => {
    const tasks = [
      makeTaskRow({ taskId: 'a', estimatedCostUsd: 5 }),
      makeTaskRow({ taskId: 'b', estimatedCostUsd: 10 }),
      makeTaskRow({ taskId: 'c', estimatedCostUsd: 10 }),
      makeTaskRow({ taskId: 'd', estimatedCostUsd: 12 }),
      makeTaskRow({ taskId: 'e', estimatedCostUsd: 15 }),
      makeTaskRow({ taskId: 'f', estimatedCostUsd: 15 }),
      makeTaskRow({ taskId: 'g', estimatedCostUsd: 18 }),
      makeTaskRow({ taskId: 'h', estimatedCostUsd: 20 }),
      makeTaskRow({ taskId: 'i', estimatedCostUsd: 25 }),
      makeTaskRow({ taskId: 'runaway', estimatedCostUsd: 95 }),
      makeTaskRow({ taskId: 'excl-1', estimatedCostUsd: null, dataQuality: 'unknown-pricing' }),
      makeTaskRow({ taskId: 'excl-2', estimatedCostUsd: null, dataQuality: 'codex-no-tokens' }),
    ];

    const res = computeP90AndOutliers(tasks);
    expect(res.pricedCount).toBe(10);
    expect(res.p90Usd).toBe(25);
    expect(res.thresholdUsd).toBe(50);
    expect(res.outliers.map((r) => r.taskId)).toEqual(['runaway']);
    expect(res.excluded.map((r) => r.taskId)).toEqual(['excl-1', 'excl-2']);
  });

  test('computeP90AndOutliers returns empty outliers when sample size < 5', () => {
    const tasks = [
      makeTaskRow({ taskId: 'a', estimatedCostUsd: 1 }),
      makeTaskRow({ taskId: 'b', estimatedCostUsd: 100 }),
    ];
    const res = computeP90AndOutliers(tasks);
    expect(res.pricedCount).toBe(2);
    expect(res.outliers).toEqual([]);
    expect(res.thresholdUsd).toBeNull();
  });

  test('countUnpricedLiveAgents counts AGY runs without billing as unpriced', () => {
    const agents = [
      { agentId: '1', events: [], anomaly: null, agentType: 'agy-cli' },
      { agentId: '2', events: [], anomaly: null, agentType: 'agy-cli', tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } },
      { agentId: '3', events: [], anomaly: null, agentType: 'claude-code', tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.5 } },
    ] as unknown as AgentState[];

    const res = countUnpricedLiveAgents(agents);
    expect(res).toEqual({
      total: 2,
      agyUnpriced: 2,
      byType: { 'agy-cli': 2 },
    });
  });

  test('computeParityCheck checks $0.05 tolerance and handles missing totals honestly', () => {
    expect(computeParityCheck({
      ledgerTotalUsd: null,
      comparisonTotalUsd: 10,
      ledgerCompletedCount: 2,
    })).toMatchObject({ ok: false, tone: 'critical', statusLabel: 'Awaiting parity data', costDiffUsd: null });

    expect(computeParityCheck({
      ledgerTotalUsd: 42.1,
      comparisonTotalUsd: 42.14,
      ledgerCompletedCount: 5,
    })).toMatchObject({ ok: true, tone: 'ok', statusLabel: 'Cross-screen parity: OK', diffs: [] });

    const mismatch = computeParityCheck({
      ledgerTotalUsd: 42.1,
      comparisonTotalUsd: 42.2,
      ledgerCompletedCount: 5,
    });
    expect(mismatch).toMatchObject({ ok: false, tone: 'critical', statusLabel: 'Parity mismatch' });
    expect(mismatch.diffs.some((d) => d.field === 'totalKnownCostUsd')).toBe(true);
  });

  test('computeParityCheck fails closed with field-level diffs on skew and stale/unreachable/degraded health', () => {
    const nowMs = Date.parse('2026-12-30T02:00:00.000Z');
    const skewed = computeParityCheck({
      ledgerTotalUsd: 100,
      comparisonTotalUsd: 100,
      ledgerCompletedCount: 5,
      ledgerGeneratedAt: '2026-12-30T02:00:00.000Z',
      comparisonScannedAt: '2026-12-30T01:55:00.000Z',
      nowMs,
    });
    expect(skewed.ok).toBe(false);
    expect(skewed.tone).toBe('critical');
    expect(skewed.statusLabel).toBe('Snapshot skew');
    expect(skewed.diffs.map((d) => d.field)).toContain('asOfSnapshot');

    const badHealth = computeParityCheck({
      ledgerTotalUsd: 100,
      comparisonTotalUsd: 100,
      ledgerCompletedCount: 5,
      health: {
        controlPlane: {
          collectionStatus: 'degraded',
          source: 'last-good',
          lastGoodAt: '2026-12-30T01:50:00.000Z',
          lastGoodAgeMs: 600_000,
          timedOutComponents: ['pipelineStarvation'],
          erroredComponents: [],
        },
        healthCacheAgeMs: 120_000,
        healthReceivedAtMs: nowMs - 150_000,
        healthError: 'HTTP 503',
      },
      nowMs,
    });
    expect(badHealth.ok).toBe(false);
    expect(badHealth.tone).toBe('critical');
    expect(badHealth.statusLabel).toBe('Health parity failed');
    const fields = badHealth.diffs.map((d) => d.field);
    expect(fields).toContain('healthStatus');
    expect(fields).toContain('healthCacheAgeMs');
    expect(fields).toContain('controlPlane');
  });

  test('buildInsightsSummary produces honest placeholders with no data', () => {
    const summary = buildInsightsSummary({
      window: '7d',
      ledger: null,
      costComparison: null,
      nowMs: Date.parse('2026-12-30T01:56:00.000Z'),
    });

    expect(summary.parity.ok).toBe(false);
    expect(summary.parity.statusLabel).toBe('Awaiting parity data');
    expect(summary.kpis).toHaveLength(4);
    expect(summary.kpis[0]?.value).toBe('\u2014');
    expect(summary.kpis[1]?.value).toBe('\u2014');
    expect(summary.kpis[1]?.badge.text).toBe('$ delta, not pp');
    expect(summary.kpis[2]?.value).toBe('\u2014');
    expect(summary.kpis[3]?.value).toBe('\u2014');
  });

  test('buildInsightsSummary surfaces AGY unpriced and hidden Codex footnote', () => {
    const ledger = {
      schemaVersion: 'outcome-ledger.v1',
      generatedAt: '2026-12-30T01:56:00.000Z',
      window: { value: '7d', start: '2026-12-23T01:56:00.000Z', end: '2026-12-30T01:56:00.000Z' },
      scope: { kind: 'all' },
      readiness: 'ready',
      summary: {
        taskCount: 10,
        terminalTaskCount: 10,
        completedTaskCount: 8,
        cancelledTaskCount: 2,
        terminatedTaskCount: 0,
        activeTaskCount: 0,
        completionRate: 0.8,
        prTaskCount: 4,
        verifiedTaskCount: 4,
        thumbsUp: 2,
        thumbsDown: 0,
        feedbackCoverage: 0.25,
        thumbsUpRate: 1,
        totalKnownCostUsd: 80,
        totalInputTokens: 5000,
        totalOutputTokens: 2000,
      },
      launchSourceMix: { total: 10, counts: { manual: 10, scheduled: 0, parent: 0, unknown: 0 }, shares: null },
      comparison: {
        available: true,
        previousWindow: { value: '7d', start: null, end: '2026-12-23T01:56:00.000Z' },
        previousTaskCount: 8,
        completionRate: { current: 0.8, previous: 0.6, delta: 0.2 },
        verificationCoverage: { current: 0.5, previous: 0.5, delta: 0 },
        thumbsUpRate: { current: 1, previous: null, delta: null },
        costCoverage: { current: 1, previous: 1, delta: 0 },
      },
      quality: {
        costKnownTasks: 8,
        zeroCostTasks: 0,
        missingCostTasks: 2,
        costCoverage: 0.8,
        durationKnownTasks: 10,
        durationCoverage: 1,
        digestKnownCompletedTasks: 8,
        digestCoverage: 1,
        verificationKnownCompletedTasks: 8,
        verificationCoverage: 1,
        interventionKnownTasks: 0,
        interventionCoverage: 0,
        invalidTimestampTasks: 0,
        noSessionTasks: 0,
      },
      byAgent: [],
      findings: [],
      tasks: [],
      notes: [],
    } satisfies OutcomeLedgerResponse;

    const costComparison = {
      scannedAt: '2026-12-30T01:56:00.000Z',
      scanDurationMs: 12,
      perPlaybook: [],
      aggregate: {
        'claude-code': {
          agent: 'claude-code',
          taskCount: 8,
          pricedTaskCount: 8,
          totalCostUsd: 80,
          inputTokens: 4000,
          outputTokens: 1000,
          cacheReadTokens: 2_500_000,
          cacheWriteTokens: 0,
          medianDurationMs: 60_000,
          p95DurationMs: 120_000,
          maxDurationMs: 180_000,
          thumbsUpRate: 1,
          thumbsCount: { up: 2, down: 0, none: 6 },
        },
      },
      perTask: [],
      notes: [],
    } satisfies CostComparisonResponse;

    const liveAgents = [
      { agentId: 'agy-1', events: [], anomaly: null, agentType: 'agy-cli' },
    ] as unknown as AgentState[];

    const summary = buildInsightsSummary({
      window: '7d',
      ledger,
      costComparison,
      liveAgents,
    });

    expect(summary.parity.ok).toBe(true);
    expect(summary.kpis[0]?.badge.text).toBe('\u25B2 +20pp');
    expect(summary.kpis[1]?.footnote).toContain('1 AGY run marked Unpriced (\u2260 $0.00)');
    expect(summary.kpis[2]?.value).toBe('$10.00');
    expect(summary.kpis[2]?.footnote).toBe('uncached 4.0k \u00B7 cache rd 2.5M');
    expect(summary.kpis[3]?.value).toBe('2 / 2');
    expect(summary.kpis[3]?.footnote).toContain('Codex n=0 hidden');
  });

  test('includes codex-cli spend when both agents have priced runs and avoids false $0 parity', () => {
    const ledger = {
      schemaVersion: 'outcome-ledger.v1',
      generatedAt: '2026-12-30T01:56:00.000Z',
      window: { value: '7d', start: '2026-12-23T00:00:00.000Z', end: '2026-12-30T01:56:00.000Z' },
      scope: { kind: 'all' },
      readiness: 'ready',
      summary: {
        taskCount: 7,
        terminalTaskCount: 7,
        completedTaskCount: 7,
        cancelledTaskCount: 0,
        terminatedTaskCount: 0,
        activeTaskCount: 0,
        completionRate: 1,
        prTaskCount: 2,
        verifiedTaskCount: 3,
        thumbsUp: 0,
        thumbsDown: 0,
        feedbackCoverage: 0,
        thumbsUpRate: null,
        totalKnownCostUsd: 70,
        totalInputTokens: 3000,
        totalOutputTokens: 1000,
      },
      launchSourceMix: { total: 7, counts: { manual: 7, scheduled: 0, parent: 0, unknown: 0 }, shares: null },
      comparison: { available: false, reason: 'no_previous_data' },
      quality: {
        costKnownTasks: 7,
        zeroCostTasks: 0,
        missingCostTasks: 0,
        costCoverage: 1,
        durationKnownTasks: 7,
        durationCoverage: 1,
        digestKnownCompletedTasks: 3,
        digestCoverage: 3 / 7,
        verificationKnownCompletedTasks: 3,
        verificationCoverage: 3 / 7,
        interventionKnownTasks: 7,
        interventionCoverage: 1,
        invalidTimestampTasks: 0,
        noSessionTasks: 0,
      },
      byAgent: [],
      findings: [],
      tasks: [],
      notes: [],
    } satisfies OutcomeLedgerResponse;

    const costComparison = {
      scannedAt: '2026-12-30T01:56:00.000Z',
      scanDurationMs: 12,
      perPlaybook: [],
      aggregate: {
        'claude-code': {
          agent: 'claude-code',
          taskCount: 5,
          pricedTaskCount: 5,
          totalCostUsd: 50,
          inputTokens: 2000,
          outputTokens: 600,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          maxDurationMs: 3000,
          thumbsUpRate: null,
          thumbsCount: { up: 0, down: 0, none: 5 },
        },
        'codex-cli': {
          agent: 'codex-cli',
          taskCount: 2,
          pricedTaskCount: 2,
          totalCostUsd: 20,
          inputTokens: 1000,
          outputTokens: 400,
          cacheReadTokens: 50_000,
          cacheWriteTokens: 0,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          maxDurationMs: 3000,
          thumbsUpRate: null,
          thumbsCount: { up: 0, down: 0, none: 2 },
        },
      },
      perTask: [],
      notes: [],
    } satisfies CostComparisonResponse;

    const combined = buildInsightsSummary({ window: '7d', ledger, costComparison });
    expect(combined.kpis[1]?.label).toBe('PRICED SPEND');
    expect(combined.kpis[1]?.value).toBe('$70.00');
    expect(combined.kpis[2]?.badge.text).toBe('n=7');
    expect(combined.parity.ok).toBe(true);

    // Zero priced tasks with non-empty population must stay Awaiting parity data,
    // and ledger-only token fallback must not fabricate cache rd 0.
    const unpricedLedger: OutcomeLedgerResponse = {
      ...ledger,
      summary: { ...ledger.summary, totalKnownCostUsd: 0 },
      quality: { ...ledger.quality, costKnownTasks: 0, missingCostTasks: 7, costCoverage: 0 },
    };
    const ledgerOnly = buildInsightsSummary({ window: '7d', ledger: unpricedLedger, costComparison: null });
    expect(ledgerOnly.parity.statusLabel).toBe('Awaiting parity data');
    expect(ledgerOnly.kpis[1]?.value).toBe('\u2014');
    expect(ledgerOnly.kpis[2]?.footnote).toContain('cache rd unavailable');
    expect(ledgerOnly.kpis[2]?.footnote).not.toContain('cache rd 0');
  });
});
