import React from 'react';
import type { QuotaStatus } from '../../../shared/contracts/quota.js';

export interface QuotaPillProps {
  /** Live Claude quota utilization snapshot, or `null` when unavailable. */
  quotaStatus: QuotaStatus | null;
  /** Rolling 24-hour API spend in USD (never pass all-time spend here). */
  cost24hUsd: number | null;
  /** Count of live AGY CLI runs without priced API billing (`> 0` displays `AGY: Unpriced`). */
  unpricedAgyCount: number;
  /** Optional click handler (e.g. navigate to Insights & System). */
  onClick?: () => void;
  className?: string;
}

function formatQuotaPercent(utilization: number): string {
  const clamped = Math.max(0, Math.min(100, utilization));
  return `${Math.round(clamped)}%`;
}

/**
 * Single compact Quota Pill for TopBar (Wave 3, I-06).
 *
 * Displays only live, truthful values:
 * - Claude 7d (or 5h fallback) quota utilization percentage
 * - Rolling 24h API spend (never all-time spend)
 * - `AGY: Unpriced` strictly when unpriced AGY runs are present
 *
 * Renders `null` when none of those signals are available so TopBar stays clean.
 */
export function QuotaPill({
  quotaStatus,
  cost24hUsd,
  unpricedAgyCount,
  onClick,
  className,
}: QuotaPillProps): React.ReactElement | null {
  const segments: string[] = [];

  if (quotaStatus?.sevenDay && Number.isFinite(quotaStatus.sevenDay.utilization)) {
    segments.push(`Claude ${formatQuotaPercent(quotaStatus.sevenDay.utilization)} (7d)`);
  } else if (quotaStatus?.fiveHour && Number.isFinite(quotaStatus.fiveHour.utilization)) {
    segments.push(`Claude ${formatQuotaPercent(quotaStatus.fiveHour.utilization)} (5h)`);
  }

  if (cost24hUsd !== null && Number.isFinite(cost24hUsd) && cost24hUsd >= 0) {
    segments.push(`API $${cost24hUsd.toFixed(2)}/24h`);
  }

  if (Number.isFinite(unpricedAgyCount) && unpricedAgyCount > 0) {
    segments.push('AGY: Unpriced');
  }

  if (segments.length === 0) return null;

  const label = `Quota \u00B7 ${segments.join(' \u00B7 ')}`;
  const classes = ['quota-pill', 'tnum', className].filter(Boolean).join(' ');

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        data-testid="quota-pill"
        onClick={onClick}
        aria-label={label}
        title={label}
      >
        <span className="quota-pill__text">{label}</span>
      </button>
    );
  }

  return (
    <span className={classes} data-testid="quota-pill" aria-label={label} title={label}>
      <span className="quota-pill__text">{label}</span>
    </span>
  );
}
