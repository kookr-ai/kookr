import { describe, expect, test } from 'vitest';
import {
  TRUTH_TIER_META,
  TRUTH_TIER_ORDER,
  resolveHeadlineStatus,
  worstTruthTier,
} from './truth-contract.js';

describe('truth contract metadata', () => {
  test('defines five tiers with distinct shapes and semantic CSS tokens', () => {
    expect(TRUTH_TIER_ORDER).toEqual(['ok', 'info', 'degraded', 'action-needed', 'critical']);
    const shapes = new Set(TRUTH_TIER_ORDER.map((tier) => TRUTH_TIER_META[tier].shape));
    expect(shapes.size).toBe(5);
    for (const tier of TRUTH_TIER_ORDER) {
      expect(TRUTH_TIER_META[tier].cssToken).toMatch(/^var\(--truth-/);
      expect(TRUTH_TIER_META[tier].bgToken).toMatch(/^var\(--truth-/);
      expect(TRUTH_TIER_META[tier].borderToken).toMatch(/^var\(--truth-/);
    }
  });

  test('worstTruthTier returns highest severity', () => {
    expect(worstTruthTier([])).toBe('ok');
    expect(worstTruthTier(['ok', 'info'])).toBe('info');
    expect(worstTruthTier(['info', 'degraded', 'ok'])).toBe('degraded');
    expect(worstTruthTier(['degraded', 'action-needed'])).toBe('action-needed');
    expect(worstTruthTier(['action-needed', 'critical', 'degraded'])).toBe('critical');
  });
});

describe('resolveHeadlineStatus invariants', () => {
  test('returns All clear only when tasks exist and every health gate passes', () => {
    const status = resolveHeadlineStatus({
      connected: true,
      cpuPercent: 42,
      relayHealthy: true,
      noisyDetectorRate: 0.2,
      openCircuitBreakers: 0,
      criticalBlocks: 0,
      actionNeededCount: 0,
      hasAnyTask: true,
      activeCount: 2,
    });
    expect(status).toEqual({
      tier: 'ok',
      headline: 'All clear — agents working autonomously.',
      reasons: [],
      isAllClear: true,
    });
  });

  test.each([
    ['disconnected', { connected: false, hasAnyTask: true }, 'degraded', /Disconnected/],
    ['CPU at 90%', { cpuPercent: 90, hasAnyTask: true }, 'degraded', /CPU 90%/],
    ['CPU at 99%', { cpuPercent: 99, hasAnyTask: true }, 'degraded', /CPU 99%/],
    ['relay failing', { relayHealthy: false, hasAnyTask: true }, 'degraded', /Relay failing/],
    ['noisy detector fraction', { noisyDetectorRate: 0.745, hasAnyTask: true }, 'degraded', /Noisy detector 74\.5%/],
    ['noisy detector percentage', { noisyDetectorRate: 74.5, hasAnyTask: true }, 'degraded', /Noisy detector 74\.5%/],
    ['open circuit breaker', { openCircuitBreakers: 1, hasAnyTask: true }, 'degraded', /1 breaker open/],
    ['multiple open breakers', { openCircuitBreakers: 3, hasAnyTask: true }, 'degraded', /3 breakers open/],
    ['critical block', { criticalBlocks: 2, hasAnyTask: true }, 'critical', /2 blocking issues/],
  ])('never renders All clear when %s', (_label, signals, expectedTier, expectedHeadline) => {
    const status = resolveHeadlineStatus(signals);
    expect(status.tier).toBe(expectedTier);
    expect(status.tier).not.toBe('ok');
    expect(status.isAllClear).toBe(false);
    expect(status.headline).not.toContain('All clear');
    expect(status.headline).toMatch(expectedHeadline);
  });

  test('combines degraded reasons when multiple health checks fail', () => {
    const status = resolveHeadlineStatus({
      cpuPercent: 99,
      relayHealthy: false,
      noisyDetectorRate: 0.745,
      hasAnyTask: true,
    });
    expect(status.tier).toBe('degraded');
    expect(status.headline).toBe('Degraded · CPU 99% · Relay failing · Noisy detector 74.5%');
    expect(status.reasons).toHaveLength(3);
  });

  test('critical outranks degraded while keeping degraded context', () => {
    const status = resolveHeadlineStatus({
      criticalBlocks: 1,
      cpuPercent: 95,
      relayHealthy: false,
      hasAnyTask: true,
    });
    expect(status.tier).toBe('critical');
    expect(status.headline).toBe('Critical · 1 blocking issue · CPU 95% · Relay failing');
  });

  test('returns action-needed when items await operator input', () => {
    const status = resolveHeadlineStatus({
      connected: true,
      actionNeededCount: 4,
      hasAnyTask: true,
    });
    expect(status.tier).toBe('action-needed');
    expect(status.isAllClear).toBe(false);
    expect(status.headline).toBe('Action needed · 4 waiting on you');
  });

  test('reports idle info state when no tasks exist and health is clean', () => {
    const status = resolveHeadlineStatus({
      connected: true,
      hasAnyTask: false,
    });
    expect(status).toEqual({
      tier: 'info',
      headline: 'No agents running.',
      reasons: [],
      isAllClear: false,
    });
  });

  test('surfaces bypass mode as info rather than ok or red', () => {
    const status = resolveHeadlineStatus({
      connected: true,
      bypassAllPermissions: true,
      hasAnyTask: true,
    });
    expect(status.tier).toBe('info');
    expect(status.isAllClear).toBe(false);
    expect(status.headline).toBe('Autonomous · permissions bypassed');
  });

  test('ignores non-finite numeric signals safely', () => {
    const status = resolveHeadlineStatus({
      cpuPercent: Number.NaN,
      noisyDetectorRate: Number.POSITIVE_INFINITY,
      openCircuitBreakers: -2,
      criticalBlocks: Number.NaN,
      hasAnyTask: true,
    });
    expect(status.tier).toBe('ok');
    expect(status.isAllClear).toBe(true);
  });
});
