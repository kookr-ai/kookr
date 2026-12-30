/**
 * Five-tier Semantic Truth Contract and single headline arbiter (I-08).
 *
 * Background: the live dashboard previously rendered "All clear — agents
 * working autonomously." even while host CPU sat at 99%, Relay failed, or a
 * noisy detector fired on >70% of turns. Centralizing status resolution here
 * guarantees every surface (Overview, TopBar worst-of pill, status footer)
 * agrees on one truthful severity tier.
 *
 * Red (`critical`) is reserved strictly for actionable blocks or failures —
 * never for informational states, merged PRs, or permission-bypass hints.
 */

export type TruthTier = 'ok' | 'info' | 'degraded' | 'action-needed' | 'critical';

/** Geometric shape paired with each tier so color is never the sole cue. */
export type TruthShape = 'dot' | 'diamond' | 'triangle' | 'ring' | 'square';

export interface TruthTierMeta {
  tier: TruthTier;
  label: string;
  shape: TruthShape;
  cssToken: string;
  bgToken: string;
  borderToken: string;
  description: string;
}

/** Lowest-to-highest severity order for worst-of rollups. */
export const TRUTH_TIER_ORDER: readonly TruthTier[] = [
  'ok',
  'info',
  'degraded',
  'action-needed',
  'critical',
] as const;

export const TRUTH_TIER_META: Record<TruthTier, TruthTierMeta> = {
  ok: {
    tier: 'ok',
    label: 'OK / Healthy',
    shape: 'dot',
    cssToken: 'var(--truth-ok-fg)',
    bgToken: 'var(--truth-ok-bg)',
    borderToken: 'var(--truth-ok-border)',
    description: 'All gates pass.',
  },
  info: {
    tier: 'info',
    label: 'Info',
    shape: 'diamond',
    cssToken: 'var(--truth-info-fg)',
    bgToken: 'var(--truth-info-bg)',
    borderToken: 'var(--truth-info-border)',
    description: 'Autonomous or idle informational state.',
  },
  degraded: {
    tier: 'degraded',
    label: 'Degraded',
    shape: 'triangle',
    cssToken: 'var(--truth-degraded-fg)',
    bgToken: 'var(--truth-degraded-bg)',
    borderToken: 'var(--truth-degraded-border)',
    description: 'System health or signal quality degraded.',
  },
  'action-needed': {
    tier: 'action-needed',
    label: 'Action Needed',
    shape: 'ring',
    cssToken: 'var(--truth-action-fg)',
    bgToken: 'var(--truth-action-bg)',
    borderToken: 'var(--truth-action-border)',
    description: 'Operator approval or reply required.',
  },
  critical: {
    tier: 'critical',
    label: 'Critical',
    shape: 'square',
    cssToken: 'var(--truth-critical-fg)',
    bgToken: 'var(--truth-critical-bg)',
    borderToken: 'var(--truth-critical-border)',
    description: 'Real block or hard failure requiring attention.',
  },
};

export interface HeadlineSignals {
  /** Host CPU utilization percentage (0..100). Values >= 90 force `degraded`. */
  cpuPercent?: number | null;
  /** Relay health check result. Explicit `false` forces `degraded`. */
  relayHealthy?: boolean | null;
  /**
   * Detector false-positive / fire rate as either a fraction (0..1, e.g. 0.745)
   * or a percentage (0..100, e.g. 74.5). Values strictly above 20% force
   * `degraded`.
   */
  noisyDetectorRate?: number | null;
  /** Count of runtime circuit breakers currently in the `open` state. */
  openCircuitBreakers?: number;
  /** Count of blocking failures or critical diagnostic findings. */
  criticalBlocks?: number;
  /** Count of items awaiting operator action (questions, approvals, findings). */
  actionNeededCount?: number;
  /** Dashboard WebSocket connection state. Explicit `false` forces `degraded`. */
  connected?: boolean;
  /** Whether the server is running with all permission prompts bypassed. */
  bypassAllPermissions?: boolean;
  /** Whether any task exists across waiting, running, or completed buckets. */
  hasAnyTask?: boolean;
  /** Count of actively running agents. */
  activeCount?: number;
}

export interface HeadlineStatus {
  tier: TruthTier;
  headline: string;
  reasons: string[];
  /** True only when every health check passed and it is truthful to show "All clear". */
  isAllClear: boolean;
}

/** CPU percentage at or above which the arbiter refuses to show "All clear". */
export const CPU_DEGRADED_THRESHOLD_PERCENT = 90;

/** Detector fire rate (as a 0..1 fraction) strictly above which it is noisy. */
export const NOISY_DETECTOR_THRESHOLD = 0.2;

function normalizeRate(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return raw > 1 ? raw / 100 : raw;
}

function formatDetectorPercent(fraction: number): string {
  const pct = fraction * 100;
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function sanitizeCount(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

/** Return the highest-severity tier from a list, defaulting to `ok`. */
export function worstTruthTier(tiers: readonly TruthTier[]): TruthTier {
  let worstIndex = 0;
  for (const tier of tiers) {
    const index = TRUTH_TIER_ORDER.indexOf(tier);
    if (index > worstIndex) worstIndex = index;
  }
  return TRUTH_TIER_ORDER[worstIndex];
}

/**
 * Resolve a single truthful headline status from live fleet/system signals.
 *
 * Hard invariant: this function NEVER returns `tier: 'ok'` or an `"All clear"`
 * headline when `connected === false`, `criticalBlocks > 0`, `cpuPercent >= 90`,
 * `relayHealthy === false`, `noisyDetectorRate > 0.2`, or
 * `openCircuitBreakers > 0`.
 */
export function resolveHeadlineStatus(signals: HeadlineSignals): HeadlineStatus {
  const criticalBlocks = sanitizeCount(signals.criticalBlocks);
  const openBreakers = sanitizeCount(signals.openCircuitBreakers);
  const actionNeeded = sanitizeCount(signals.actionNeededCount);
  const detectorRate = normalizeRate(signals.noisyDetectorRate);

  const degradedReasons: string[] = [];
  if (signals.connected === false) {
    degradedReasons.push('Disconnected');
  }
  if (
    typeof signals.cpuPercent === 'number'
    && Number.isFinite(signals.cpuPercent)
    && signals.cpuPercent >= CPU_DEGRADED_THRESHOLD_PERCENT
  ) {
    degradedReasons.push(`CPU ${Math.round(signals.cpuPercent)}%`);
  }
  if (signals.relayHealthy === false) {
    degradedReasons.push('Relay failing');
  }
  if (detectorRate !== null && detectorRate > NOISY_DETECTOR_THRESHOLD) {
    degradedReasons.push(`Noisy detector ${formatDetectorPercent(detectorRate)}`);
  }
  if (openBreakers > 0) {
    degradedReasons.push(`${openBreakers} breaker${openBreakers === 1 ? '' : 's'} open`);
  }

  if (criticalBlocks > 0) {
    const reasons = [
      `${criticalBlocks} blocking issue${criticalBlocks === 1 ? '' : 's'}`,
      ...degradedReasons,
    ];
    return {
      tier: 'critical',
      headline: `Critical · ${reasons.join(' · ')}`,
      reasons,
      isAllClear: false,
    };
  }

  if (degradedReasons.length > 0) {
    return {
      tier: 'degraded',
      headline: `Degraded · ${degradedReasons.join(' · ')}`,
      reasons: degradedReasons,
      isAllClear: false,
    };
  }

  if (actionNeeded > 0) {
    const reason = `${actionNeeded} waiting on you`;
    return {
      tier: 'action-needed',
      headline: `Action needed · ${reason}`,
      reasons: [reason],
      isAllClear: false,
    };
  }

  if (signals.hasAnyTask === false) {
    return {
      tier: 'info',
      headline: 'No agents running.',
      reasons: [],
      isAllClear: false,
    };
  }

  if (signals.bypassAllPermissions === true) {
    return {
      tier: 'info',
      headline: 'Autonomous · permissions bypassed',
      reasons: ['Permissions bypassed'],
      isAllClear: false,
    };
  }

  return {
    tier: 'ok',
    headline: 'All clear — agents working autonomously.',
    reasons: [],
    isAllClear: true,
  };
}
