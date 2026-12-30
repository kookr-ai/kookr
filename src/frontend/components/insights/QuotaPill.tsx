import React, { useEffect, useRef, useState } from 'react';
import type { QuotaStatus } from '../../../shared/contracts/quota.js';
import { QuotaRows } from '../QuotaRows.js';

export interface QuotaPillProps {
  /** Live Claude quota utilization snapshot, or `null` when unavailable. */
  quotaStatus: QuotaStatus | null;
  /** Rolling 24-hour API spend in USD (never pass all-time spend here). */
  cost24hUsd: number | null;
  /** Count of live AGY CLI runs without priced API billing (`> 0` displays `AGY: Unpriced`). */
  unpricedAgyCount: number;
  /** Explicit navigation callback invoked by the popover's "Open Insights" button. */
  onOpenInsights?: () => void;
  /** Legacy alias for {@link onOpenInsights}; kept so existing callers keep compiling. */
  onClick?: () => void;
  className?: string;
}

function formatQuotaPercent(utilization: number): string {
  const clamped = Math.max(0, Math.min(100, utilization));
  return `${Math.round(clamped)}%`;
}

/**
 * Single compact Quota Pill for TopBar (Wave 3, I-06) with an inline preview
 * popover (R10-F20).
 *
 * Clicking the pill opens a compact preview showing the live Claude quota bars,
 * rolling 24-hour API spend, and any unpriced AGY run count, plus an explicit
 * "Open Insights" action so operators never jump routes accidentally.
 *
 * Renders `null` when none of those signals are available so TopBar stays clean.
 */
export function QuotaPill({
  quotaStatus,
  cost24hUsd,
  unpricedAgyCount,
  onOpenInsights,
  onClick,
  className,
}: QuotaPillProps): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Dismiss the preview popover on outside click or Escape, restoring focus
  // when Escape closes it from inside the popover (matches TopBar.tsx).
  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      const active = document.activeElement;
      if (!active || active === document.body || wrapRef.current?.contains(active)) {
        triggerRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const segments: string[] = [];
  const finiteFiveHour = quotaStatus?.fiveHour && Number.isFinite(quotaStatus.fiveHour.utilization)
    ? quotaStatus.fiveHour
    : null;
  const finiteSevenDay = quotaStatus?.sevenDay && Number.isFinite(quotaStatus.sevenDay.utilization)
    ? quotaStatus.sevenDay
    : null;
  const hasQuotaWindows = Boolean(finiteFiveHour || finiteSevenDay);
  const finiteQuotaStatus: QuotaStatus | null = hasQuotaWindows && quotaStatus
    ? {
        updatedAt: quotaStatus.updatedAt,
        fiveHour: finiteFiveHour,
        sevenDay: finiteSevenDay,
      }
    : null;
  const hasCost24h = cost24hUsd !== null && Number.isFinite(cost24hUsd) && cost24hUsd >= 0;
  const hasUnpricedAgy = Number.isFinite(unpricedAgyCount) && unpricedAgyCount > 0;

  if (finiteSevenDay) {
    segments.push(`Claude ${formatQuotaPercent(finiteSevenDay.utilization)} (7d)`);
  } else if (finiteFiveHour) {
    segments.push(`Claude ${formatQuotaPercent(finiteFiveHour.utilization)} (5h)`);
  }

  if (hasCost24h) {
    segments.push(`API $${cost24hUsd!.toFixed(2)}/24h`);
  }

  if (hasUnpricedAgy) {
    segments.push('AGY: Unpriced');
  }

  if (segments.length === 0) return null;

  const label = `Quota \u00B7 ${segments.join(' \u00B7 ')}`;
  const classes = ['quota-pill', 'tnum', className].filter(Boolean).join(' ');
  const handleOpenInsights = onOpenInsights ?? onClick;

  return (
    <div className="quota-pill-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={classes}
        data-testid="quota-pill"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={label}
        aria-expanded={open}
        aria-controls="quota-popover"
        title={label}
      >
        <span className="quota-pill__text">{label}</span>
      </button>

      {open && (
        <div
          id="quota-popover"
          className="quota-popover"
          role="dialog"
          aria-label="Quota and spend preview"
          data-testid="quota-popover"
        >
          {hasQuotaWindows && finiteQuotaStatus && <QuotaRows quota={finiteQuotaStatus} />}
          {(hasCost24h || hasUnpricedAgy) && (
            <div className="quota-popover__stats">
              {hasCost24h && (
                <div className="quota-popover__row" data-testid="quota-popover-spend">
                  <span>API spend (24h)</span>
                  <span className="tnum">${cost24hUsd!.toFixed(2)}</span>
                </div>
              )}
              {hasUnpricedAgy && (
                <div className="quota-popover__note" data-testid="quota-popover-agy-unpriced">
                  {unpricedAgyCount} active &middot; AGY runs report $0 (unpriced)
                </div>
              )}
            </div>
          )}
          {handleOpenInsights && (
            <button
              type="button"
              className="quota-popover__cta"
              data-testid="quota-open-insights"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
                handleOpenInsights();
              }}
            >
              Open Insights
            </button>
          )}
        </div>
      )}
    </div>
  );
}
