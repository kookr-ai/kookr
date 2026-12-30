// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PerTaskRow } from '../../../shared/contracts/cost-comparison.js';
import type { AgentState } from '../../../shared/protocol.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  evaluateDetectorQuarantine,
  restoreQuarantinedDetector,
} from './detector-quarantine.js';
import {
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

/**
 * Cross-screen parity contract test (Wave 3, I-06).
 * Pins every zero-lie invariant shared by Insights, TopBar QuotaPill,
 * FooterStatusBar, and Detector Quarantine.
 */
describe('I-06 cross-screen parity contract', () => {
  beforeEach(() => {
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
  });

  afterEach(() => {
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
  });

  test('dollar KPIs never display percentage-point deltas', () => {
    expect(isValidRateDeltaMetric('currency')).toBe(false);
    expect(isValidRateDeltaMetric('count')).toBe(false);
    expect(isValidRateDeltaMetric('rate')).toBe(true);

    expect(formatDeltaBadge(null, 'currency').text).toBe('$ delta, not pp');
    expect(formatDeltaBadge(50, 'currency').text).not.toMatch(/[+-]\d+pp/);
  });

  test('unpriced AGY runs are never reported as $0.00', () => {
    const agents = [
      { agentId: 'a1', events: [], anomaly: null, agentType: 'agy-cli' },
      { agentId: 'a2', events: [], anomaly: null, agentType: 'claude-code', tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5 } },
    ] as unknown as AgentState[];
    const counts = countUnpricedLiveAgents(agents);
    expect(counts.agyUnpriced).toBe(1);
    expect(counts.total).toBe(1);
  });

  test('samples under n=5 are flagged low-sample and suppress 100% headlines', () => {
    expect(isLowSample(4)).toBe(true);
    expect(isLowSample(5)).toBe(false);
    expect(formatFeedbackKpi(0, 0, 0).valueText).toBe('\u2014');
    const twoOfTwo = formatFeedbackKpi(2, 0, 0.02);
    expect(twoOfTwo.lowSample).toBe(true);
    expect(twoOfTwo.valueText).not.toContain('100%');
    expect(twoOfTwo.badgeText).toBe('n=2 \u00B7 low sample');
  });

  test('tokens format canonically as uncached vs cache rd', () => {
    expect(formatCanonicalTokens(1200, 45_000)).toBe('uncached 1.2k \u00B7 cache rd 45k');
  });

  test('empty codex-cli row is hidden and commit SHAs truncate to 7 chars', () => {
    expect(shouldHideEmptyAgentRow('codex-cli', 0)).toBe(true);
    expect(shouldHideEmptyAgentRow('codex-cli', 3)).toBe(false);
    expect(formatShortSha('abcdef1234567890')).toBe('abcdef1');
    expect(formatShortSha(undefined)).toBe('dev');
  });

  test('>2x p90 outliers and excluded incomplete rows are partitioned cleanly', () => {
    const base: Omit<PerTaskRow, 'taskId' | 'estimatedCostUsd' | 'dataQuality'> = {
      taskName: 't',
      agent: 'claude-code',
      model: 'claude-sonnet-4',
      playbookId: 'ux-dogfood',
      startedAt: '2026-12-30T00:00:00.000Z',
      status: 'completed',
      isTerminal: true,
      durationMs: 1000,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thumb: null,
    };
    const rows: PerTaskRow[] = [
      { ...base, taskId: '1', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '2', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '3', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '4', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '5', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '6', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '7', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '8', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: '9', estimatedCostUsd: 10, dataQuality: 'complete' },
      { ...base, taskId: 'runaway', estimatedCostUsd: 99, dataQuality: 'complete' },
      { ...base, taskId: 'excl', estimatedCostUsd: null, dataQuality: 'missing-usage' },
    ];
    const result = computeP90AndOutliers(rows);
    expect(result.p90Usd).toBe(10);
    expect(result.outliers.map((r) => r.taskId)).toEqual(['runaway']);
    expect(result.excluded.map((r) => r.taskId)).toEqual(['excl']);
  });

  test('parity check catches drift > $0.05 and tolerates rounding <= $0.05', () => {
    expect(computeParityCheck({ ledgerTotalUsd: 10, comparisonTotalUsd: 10.05, ledgerCompletedCount: 3 }).ok).toBe(true);
    expect(computeParityCheck({ ledgerTotalUsd: 10, comparisonTotalUsd: 10.06, ledgerCompletedCount: 3 }).ok).toBe(false);
    expect(computeParityCheck({ ledgerTotalUsd: null, comparisonTotalUsd: 10, ledgerCompletedCount: 3 }).statusLabel).toBe('Awaiting parity data');
  });

  test('detector auto-shadowing >20%, TTL expiry, and manual Restore stay aligned with Audit Log', () => {
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const noisy = { checks: { api_error: 20 }, fires: { api_error: 5 }, falsePositives: {} };

    const first = evaluateDetectorQuarantine(noisy, t0);
    expect(first.activeQuarantines).toHaveLength(1);

    restoreQuarantinedDetector('api_error', t0 + 100);
    expect(useGuardedEventsStore.getState().events[0]?.source).toBe('policy');

    const restoredEval = evaluateDetectorQuarantine(noisy, t0 + 1000);
    expect(restoredEval.activeQuarantines).toHaveLength(0);
    expect(restoredEval.unshadowedHighFireDetectors).toHaveLength(1);

    const expiredEval = evaluateDetectorQuarantine(noisy, t0 + 8 * 24 * 60 * 60 * 1000);
    expect(expiredEval.activeQuarantines).toHaveLength(1);
  });
});
