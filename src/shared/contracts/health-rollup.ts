/**
 * Canonical health-rollup contract shared across Wave 1 server and frontend
 * surfaces so status indicators rank severity consistently instead of each
 * panel inventing its own precedence order.
 */

/**
 * Health rollup levels ordered from most severe (`offline`, index 0) to
 * healthiest (`healthy`, index 5).
 */
export const HEALTH_SUMMARY_LEVELS = [
  'offline',
  'error',
  'degraded',
  'shadowed',
  'awaiting',
  'healthy',
] as const;

export type HealthSummaryLevel = (typeof HEALTH_SUMMARY_LEVELS)[number];

/**
 * Explicit capability state for the hosted relay so callers distinguish an
 * unprobed or unavailable state (`'unknown'`) from a deliberately disabled one.
 */
export type RelayCapabilityStatus = 'enabled' | 'disabled' | 'unknown';

/**
 * Compact health rollup projected by server endpoints and rendered in fleet or
 * top-bar summary indicators.
 */
export interface HealthSummary {
  level: HealthSummaryLevel;
  /** Short human-readable explanation for the winning health level. */
  label?: string;
  /** Optional count of underlying items contributing to this level. */
  count?: number;
  /** ISO-8601 timestamp when the rollup was last computed or probed. */
  updatedAt?: string;
}

const HEALTH_LEVEL_RANK: Record<HealthSummaryLevel, number> = {
  offline: 0,
  error: 1,
  degraded: 2,
  shadowed: 3,
  awaiting: 4,
  healthy: 5,
};

/**
 * Compare two health rollup levels by urgency (most severe first).
 * Returns negative if `a` outranks `b`, positive if `b` outranks `a`, or `0`
 * when equal.
 */
export function compareHealthSeverity(
  a: HealthSummaryLevel,
  b: HealthSummaryLevel,
): number {
  return HEALTH_LEVEL_RANK[a] - HEALTH_LEVEL_RANK[b];
}
