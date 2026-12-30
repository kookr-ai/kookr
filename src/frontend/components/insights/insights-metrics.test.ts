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
    expect(currencyNull.text).toBe('dollar change');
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
    expect(summary.kpis[1]?.badge.text).toBe('dollar change');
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
      byAgent: [
        {
          agentType: 'claude-code',
          taskCount: 8,
          completedTaskCount: 8,
          terminalTaskCount: 8,
          completionRate: 1,
          totalKnownCostUsd: 80,
          costCoverage: 1,
          medianDurationMs: 60_000,
          p95DurationMs: 120_000,
          thumbsUpRate: 1,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'agy-cli',
          taskCount: 1,
          completedTaskCount: 0,
          terminalTaskCount: 1,
          completionRate: 0,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 30_000,
          p95DurationMs: 30_000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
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
    expect(ledgerOnly.kpis[2]?.value).toBe('\u2014');
    expect(ledgerOnly.kpis[2]?.badge.text).toBe('n=0');
    expect(ledgerOnly.kpis[2]?.badge.tone).toBe('neutral');
    expect(ledgerOnly.kpis[2]?.footnote).toContain('cache rd unavailable');
    expect(ledgerOnly.kpis[2]?.footnote).not.toContain('cache rd 0');
  });

  function makeLedgerFixture(overrides: Partial<OutcomeLedgerResponse> = {}): OutcomeLedgerResponse {
    return {
      schemaVersion: 'outcome-ledger.v1',
      generatedAt: '2026-12-30T01:56:00.000Z',
      window: { value: '7d', start: '2026-12-23T01:56:00.000Z', end: '2026-12-30T01:56:00.000Z' },
      scope: { kind: 'all' },
      readiness: 'ready',
      summary: {
        taskCount: 0,
        terminalTaskCount: 0,
        completedTaskCount: 0,
        cancelledTaskCount: 0,
        terminatedTaskCount: 0,
        activeTaskCount: 0,
        completionRate: null,
        prTaskCount: 0,
        verifiedTaskCount: 0,
        thumbsUp: 0,
        thumbsDown: 0,
        feedbackCoverage: null,
        thumbsUpRate: null,
        totalKnownCostUsd: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
      launchSourceMix: { total: 0, counts: { manual: 0, scheduled: 0, parent: 0, unknown: 0 }, shares: null },
      comparison: { available: false, reason: 'no_previous_data' },
      quality: {
        costKnownTasks: 0,
        zeroCostTasks: 0,
        missingCostTasks: 0,
        costCoverage: null,
        durationKnownTasks: 0,
        durationCoverage: null,
        digestKnownCompletedTasks: 0,
        digestCoverage: null,
        verificationKnownCompletedTasks: 0,
        verificationCoverage: null,
        interventionKnownTasks: 0,
        interventionCoverage: null,
        invalidTimestampTasks: 0,
        noSessionTasks: 0,
      },
      byAgent: [],
      findings: [],
      tasks: [],
      notes: [],
      ...overrides,
    };
  }

  function makeLedgerTaskRow(overrides: Partial<OutcomeLedgerResponse['tasks'][number]> = {}): OutcomeLedgerResponse['tasks'][number] {
    return {
      taskId: 't-1',
      label: 'Task 1',
      agentType: 'claude-code',
      status: 'completed',
      launchSource: 'manual',
      projectId: null,
      playbookId: null,
      startedAt: '2026-12-29T00:00:00.000Z',
      finishedAt: '2026-12-29T00:01:00.000Z',
      durationMs: 60_000,
      knownCostUsd: 10,
      inputTokens: 100,
      outputTokens: 50,
      interventionCount: 0,
      hasCompletionDigest: true,
      hasVerificationEvidence: true,
      prCount: 0,
      feedback: null,
      flags: [],
      ...overrides,
    };
  }

  function makeClaudeAggregate(overrides: Partial<NonNullable<CostComparisonResponse['aggregate']['claude-code']>> = {}) {
    return {
      agent: 'claude-code' as const,
      taskCount: 23,
      pricedTaskCount: 23,
      totalCostUsd: 311.65,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 0,
      medianDurationMs: 60_000,
      p95DurationMs: 120_000,
      maxDurationMs: 180_000,
      thumbsUpRate: null,
      thumbsCount: { up: 0, down: 0, none: 23 },
      ...overrides,
    };
  }

  test('R10-F1: scopes ledgerPricedCount to cost-comparison agents and renders — for unpriced-only windows', () => {
    const tasks = [
      ...Array.from({ length: 180 }, (_, i) => makeLedgerTaskRow({
        taskId: `agy-zero-${i}`,
        agentType: 'agy-cli',
        knownCostUsd: 0,
      })),
      ...Array.from({ length: 5 }, (_, i) => makeLedgerTaskRow({
        taskId: `agy-miss-${i}`,
        agentType: 'agy-cli',
        knownCostUsd: null,
      })),
      ...Array.from({ length: 23 }, (_, i) => makeLedgerTaskRow({
        taskId: `claude-${i}`,
        agentType: 'claude-code',
        knownCostUsd: 311.65 / 23,
      })),
    ];

    const ledger = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 208,
        terminalTaskCount: 208,
        completedTaskCount: 208,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...makeLedgerFixture().quality,
        costKnownTasks: 203,
        missingCostTasks: 5,
        costCoverage: 203 / 208,
      },
      tasks,
    });
    const costComparison: CostComparisonResponse = {
      scannedAt: '2026-12-30T01:56:00.000Z',
      scanDurationMs: 5,
      perPlaybook: [],
      aggregate: { 'claude-code': makeClaudeAggregate() },
      perTask: [],
      notes: [],
    };

    const paired = buildInsightsSummary({ window: '7d', ledger, costComparison });
    expect(paired.parity.ok).toBe(true);
    expect(paired.parity.diffs).toEqual([]);

    // Fallback when Cost Comparison has not loaded yet keeps the billed count (23), not 203.
    const ledgerOnly = buildInsightsSummary({ window: '7d', ledger, costComparison: null });
    expect(ledgerOnly.pricedTaskCount).toBe(23);
    expect(ledgerOnly.pricedSpendUsd).toBeCloseTo(311.65, 6);

    // byAgent-only fallback matches the tasks-based count.
    const byAgentLedger = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 208,
        terminalTaskCount: 208,
        completedTaskCount: 208,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...makeLedgerFixture().quality,
        costKnownTasks: 203,
        missingCostTasks: 5,
        costCoverage: 203 / 208,
      },
      byAgent: [
        {
          agentType: 'agy-cli',
          taskCount: 185,
          completedTaskCount: 185,
          terminalTaskCount: 185,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 180 / 185,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'claude-code',
          taskCount: 23,
          completedTaskCount: 23,
          terminalTaskCount: 23,
          completionRate: 1,
          totalKnownCostUsd: 311.65,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    expect(buildInsightsSummary({ window: '7d', ledger: byAgentLedger, costComparison }).parity.ok).toBe(true);
    expect(buildInsightsSummary({ window: '7d', ledger: byAgentLedger, costComparison: null }).pricedTaskCount).toBe(23);

    // Honest-zero AGY + Grok only window must render `—` instead of `$0.00`.
    const unpricedOnlyLedger = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 6,
        terminalTaskCount: 6,
        completedTaskCount: 6,
        totalKnownCostUsd: 0,
      },
      quality: {
        ...makeLedgerFixture().quality,
        costKnownTasks: 6,
        missingCostTasks: 0,
        costCoverage: 1,
      },
      byAgent: [
        {
          agentType: 'agy-cli',
          taskCount: 4,
          completedTaskCount: 4,
          terminalTaskCount: 4,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'grok-build',
          taskCount: 2,
          completedTaskCount: 2,
          terminalTaskCount: 2,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    const unpricedOnly = buildInsightsSummary({ window: '7d', ledger: unpricedOnlyLedger, costComparison: null });
    expect(unpricedOnly.pricedTaskCount).toBe(0);
    expect(unpricedOnly.pricedSpendUsd).toBeNull();
    expect(unpricedOnly.kpis[1]?.value).toBe('\u2014');
  });

  test('R10-F2: computes $/COMPLETED and n= badge over completed priced tasks only', () => {
    const baseLedger = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 188,
        terminalTaskCount: 185,
        completedTaskCount: 182,
        cancelledTaskCount: 3,
        activeTaskCount: 3,
        totalKnownCostUsd: 311.65,
      },
      quality: {
        ...makeLedgerFixture().quality,
        costKnownTasks: 188,
        costCoverage: 1,
      },
      byAgent: [
        {
          agentType: 'agy-cli',
          taskCount: 165,
          completedTaskCount: 165,
          terminalTaskCount: 165,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'claude-code',
          taskCount: 23,
          completedTaskCount: 17,
          terminalTaskCount: 20,
          completionRate: 17 / 20,
          totalKnownCostUsd: 311.65,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });

    const perTask: PerTaskRow[] = [
      ...Array.from({ length: 17 }, (_, i) => makeTaskRow({
        taskId: `c-done-${i}`,
        status: 'completed',
        estimatedCostUsd: 311.65 / 23,
      })),
      ...Array.from({ length: 3 }, (_, i) => makeTaskRow({
        taskId: `c-active-${i}`,
        status: 'running',
        isTerminal: false,
        estimatedCostUsd: 311.65 / 23,
      })),
      ...Array.from({ length: 3 }, (_, i) => makeTaskRow({
        taskId: `c-cancel-${i}`,
        status: 'cancelled',
        estimatedCostUsd: 311.65 / 23,
      })),
      // Non-finite estimatedCostUsd must not inflate the completed denominator.
      makeTaskRow({
        taskId: 'c-nan',
        status: 'completed',
        estimatedCostUsd: Number.NaN,
      }),
    ];

    const costComparison: CostComparisonResponse = {
      scannedAt: '2026-12-30T01:56:00.000Z',
      scanDurationMs: 5,
      perPlaybook: [],
      aggregate: { 'claude-code': makeClaudeAggregate() },
      perTask,
      notes: [],
    };

    const summary = buildInsightsSummary({ window: '7d', ledger: baseLedger, costComparison });
    expect(summary.kpis[2]?.value).toBe('$18.33');
    expect(summary.kpis[2]?.badge.text).toBe('n=17');
    expect(summary.kpis[2]?.badge.tone).toBe('info');
    expect(summary.kpis[2]?.badge.ariaLabel).toContain('17');

    // Zero completed Claude runs alongside 165 completed AGY runs must render `—` and `n=0`.
    const zeroClaudeCompleted = buildInsightsSummary({
      window: '7d',
      ledger: {
        ...baseLedger,
        summary: { ...baseLedger.summary, completedTaskCount: 165 },
        byAgent: [
          baseLedger.byAgent[0]!,
          { ...baseLedger.byAgent[1]!, completedTaskCount: 0 },
        ],
      },
      costComparison: {
        ...costComparison,
        perTask: [
          makeTaskRow({ taskId: 'c-run', status: 'running', isTerminal: false, estimatedCostUsd: 311.65 }),
        ],
      },
    });
    expect(zeroClaudeCompleted.kpis[2]?.value).toBe('\u2014');
    expect(zeroClaudeCompleted.kpis[2]?.badge.text).toBe('n=0');
    expect(zeroClaudeCompleted.kpis[2]?.badge.tone).toBe('neutral');

    // grok-build completions must be excluded from both ledger.tasks and ledger.byAgent paths.
    const withGrokTasks = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 5,
        terminalTaskCount: 5,
        completedTaskCount: 5,
        totalKnownCostUsd: 40,
      },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 5, costCoverage: 1 },
      tasks: [
        makeLedgerTaskRow({ taskId: 'g-1', agentType: 'grok-build', status: 'completed', knownCostUsd: 0 }),
        makeLedgerTaskRow({ taskId: 'g-2', agentType: 'grok-build', status: 'completed', knownCostUsd: 0 }),
        makeLedgerTaskRow({ taskId: 'a-1', agentType: 'agy-cli', status: 'completed', knownCostUsd: 0 }),
        makeLedgerTaskRow({ taskId: 'c-1', agentType: 'claude-code', status: 'completed', knownCostUsd: 20 }),
        makeLedgerTaskRow({ taskId: 'c-2', agentType: 'claude-code', status: 'completed', knownCostUsd: 20 }),
      ],
    });
    const grokTaskSummary = buildInsightsSummary({ window: '7d', ledger: withGrokTasks, costComparison: null });
    expect(grokTaskSummary.kpis[2]?.value).toBe('$20.00');
    expect(grokTaskSummary.kpis[2]?.badge.text).toBe('n=2');

    const withGrokByAgent = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 5,
        terminalTaskCount: 5,
        completedTaskCount: 5,
        totalKnownCostUsd: 40,
      },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 5, costCoverage: 1 },
      byAgent: [
        {
          agentType: 'grok-build',
          taskCount: 3,
          completedTaskCount: 3,
          terminalTaskCount: 3,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'claude-code',
          taskCount: 2,
          completedTaskCount: 2,
          terminalTaskCount: 2,
          completionRate: 1,
          totalKnownCostUsd: 40,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    const grokByAgentSummary = buildInsightsSummary({ window: '7d', ledger: withGrokByAgent, costComparison: null });
    expect(grokByAgentSummary.kpis[2]?.value).toBe('$20.00');
    expect(grokByAgentSummary.kpis[2]?.badge.text).toBe('n=2');

    // Unpriced and partial-coverage byAgent rows must not inflate n= or dilute $/COMPLETED.
    const partialByAgent = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 30,
        terminalTaskCount: 30,
        completedTaskCount: 30,
        totalKnownCostUsd: 311.65,
      },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 17, missingCostTasks: 13, costCoverage: 17 / 30 },
      byAgent: [
        {
          agentType: 'claude-code',
          taskCount: 20,
          completedTaskCount: 20,
          terminalTaskCount: 20,
          completionRate: 1,
          totalKnownCostUsd: 311.65,
          costCoverage: 0.85,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'codex-cli',
          taskCount: 10,
          completedTaskCount: 10,
          terminalTaskCount: 10,
          completionRate: 1,
          totalKnownCostUsd: 0,
          costCoverage: 0,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    const partialSummary = buildInsightsSummary({ window: '7d', ledger: partialByAgent, costComparison: null });
    expect(partialSummary.kpis[2]?.value).toBe('$18.33');
    expect(partialSummary.kpis[2]?.badge.text).toBe('n=17');

    // Summary-only mixed-agent ledger with empty costComparison.perTask must not fall back to 182.
    const summaryOnlyMixed = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 182,
        terminalTaskCount: 182,
        completedTaskCount: 182,
        totalKnownCostUsd: 311.65,
      },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 23, missingCostTasks: 159, costCoverage: 23 / 182 },
    });
    const mixedEmptyPerTask = buildInsightsSummary({
      window: '7d',
      ledger: summaryOnlyMixed,
      costComparison: { ...costComparison, perTask: [] },
    });
    expect(mixedEmptyPerTask.kpis[2]?.value).toBe('\u2014');
    expect(mixedEmptyPerTask.kpis[2]?.badge.text).toBe('n=0');

    // codex-cli participates in the priced cohort while opencode cost does not leak into ledgerTotalUsd.
    const codexAndOpencode = makeLedgerFixture({
      summary: {
        ...makeLedgerFixture().summary,
        taskCount: 3,
        terminalTaskCount: 3,
        completedTaskCount: 3,
        totalKnownCostUsd: 120,
      },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 3, costCoverage: 1 },
      tasks: [
        makeLedgerTaskRow({ taskId: 'cx-1', agentType: 'codex-cli', status: 'completed', knownCostUsd: 20 }),
        makeLedgerTaskRow({ taskId: 'oc-1', agentType: 'opencode', status: 'completed', knownCostUsd: 100 }),
        makeLedgerTaskRow({ taskId: 'cl-miss', agentType: 'claude-code', status: 'completed', knownCostUsd: null }),
      ],
    });
    const codexSummary = buildInsightsSummary({ window: '7d', ledger: codexAndOpencode, costComparison: null });
    expect(codexSummary.pricedTaskCount).toBe(1);
    expect(codexSummary.pricedSpendUsd).toBe(20);
    expect(codexSummary.kpis[2]?.value).toBe('$20.00');
    expect(codexSummary.kpis[2]?.badge.text).toBe('n=1');
  });

  test('R10-F3: scopes AGY unpriced footnote to the active ledger window and falls back to live store only when ledger is null', () => {
    const liveAgents = Array.from({ length: 19 }, (_, i) => ({
      agentId: `agy-live-${i}`,
      events: [],
      anomaly: null,
      agentType: 'agy-cli',
    })) as unknown as AgentState[];

    const sevenDayLedger = makeLedgerFixture({
      window: { value: '7d', start: '2026-12-23T01:56:00.000Z', end: '2026-12-30T01:56:00.000Z' },
      summary: { ...makeLedgerFixture().summary, taskCount: 190, totalKnownCostUsd: 50 },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 190, costCoverage: 1 },
      byAgent: [
        {
          agentType: 'agy-cli',
          taskCount: 185,
          completedTaskCount: 180,
          terminalTaskCount: 185,
          completionRate: 180 / 185,
          totalKnownCostUsd: 0,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
        {
          agentType: 'claude-code',
          taskCount: 5,
          completedTaskCount: 5,
          terminalTaskCount: 5,
          completionRate: 1,
          totalKnownCostUsd: 50,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    const sevenDay = buildInsightsSummary({ window: '7d', ledger: sevenDayLedger, costComparison: null, liveAgents });
    expect(sevenDay.kpis[1]?.footnote).toContain('185 AGY runs marked Unpriced (\u2260 $0.00)');

    // 24h ledger has zero AGY runs even though 19 AGY agents remain live.
    const dayLedger = makeLedgerFixture({
      window: { value: '24h', start: '2026-12-29T01:56:00.000Z', end: '2026-12-30T01:56:00.000Z' },
      summary: { ...makeLedgerFixture().summary, taskCount: 5, totalKnownCostUsd: 50 },
      quality: { ...makeLedgerFixture().quality, costKnownTasks: 5, costCoverage: 1 },
      byAgent: [
        {
          agentType: 'claude-code',
          taskCount: 5,
          completedTaskCount: 5,
          terminalTaskCount: 5,
          completionRate: 1,
          totalKnownCostUsd: 50,
          costCoverage: 1,
          medianDurationMs: 1000,
          p95DurationMs: 2000,
          thumbsUpRate: null,
          falseCompletionReverts: 0,
        },
      ],
    });
    const oneDay = buildInsightsSummary({ window: '24h', ledger: dayLedger, costComparison: null, liveAgents });
    expect(oneDay.kpis[1]?.footnote).not.toContain('AGY');

    // Without a ledger response, fall back to the live agent snapshot.
    const noLedger = buildInsightsSummary({ window: '7d', ledger: null, costComparison: null, liveAgents });
    expect(noLedger.kpis[1]?.footnote).toContain('19 AGY runs marked Unpriced (\u2260 $0.00)');
  });
});
