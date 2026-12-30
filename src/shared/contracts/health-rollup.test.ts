import { describe, expect, it } from 'vitest';
import {
  HEALTH_SUMMARY_LEVELS,
  compareHealthSeverity,
  type HealthSummary,
  type HealthSummaryLevel,
  type RelayCapabilityStatus,
} from './health-rollup.js';

describe('health-rollup contract', () => {
  it('defines levels in descending severity order', () => {
    expect(HEALTH_SUMMARY_LEVELS).toEqual([
      'offline',
      'error',
      'degraded',
      'shadowed',
      'awaiting',
      'healthy',
    ]);
  });

  it('orders any shuffled list of levels from offline to healthy', () => {
    const shuffled: HealthSummaryLevel[] = [
      'healthy',
      'shadowed',
      'offline',
      'awaiting',
      'degraded',
      'error',
    ];
    expect([...shuffled].sort(compareHealthSeverity)).toEqual([...HEALTH_SUMMARY_LEVELS]);
  });

  it('returns 0 for equal levels and signed order for unequal levels', () => {
    expect(compareHealthSeverity('degraded', 'degraded')).toBe(0);
    expect(compareHealthSeverity('offline', 'error')).toBeLessThan(0);
    expect(compareHealthSeverity('healthy', 'awaiting')).toBeGreaterThan(0);
  });

  it('supports typed HealthSummary and RelayCapabilityStatus values', () => {
    const summary: HealthSummary = {
      level: 'shadowed',
      label: 'Project plugin shadowed by user scope',
      count: 1,
      updatedAt: '2026-12-30T22:00:00.000Z',
    };
    const relayStates: RelayCapabilityStatus[] = ['enabled', 'disabled', 'unknown'];
    expect(summary.level).toBe('shadowed');
    expect(relayStates).toHaveLength(3);
  });
});
