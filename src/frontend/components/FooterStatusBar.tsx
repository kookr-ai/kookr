import React from 'react';
import { useKookrStore } from '../store/useStore.js';
import { HermesFleetObservedLane } from './HermesFleetLane/HermesFleetObservedLane.js';
import { formatShortSha } from './insights/insights-metrics.js';

export interface FooterStatusBarProps {
  /** Number of currently running/active tasks. */
  runningCount: number;
  /** Tasks completed in the rolling 24h window. */
  completedLast24h?: number;
  /** Tasks launched in the rolling 24h window. */
  launchedLast24h?: number;
  /** Rolling 24h known agent spend in USD. Hidden below $0.005 or when null/undefined. */
  cost24hUsd?: number | null;
  /** Optional commit hash or short SHA displayed as a strict 7-char prefix (I-06). */
  commitShort?: string | null;
  /** Optional quota readout shown on the right zone (e.g. "7d Claude quota: 2% · 6d left"). */
  quotaSummary?: React.ReactNode;
  /** Optional handler when clicking the running count. */
  onExpandHealthy?: () => void;
  /** Optional handler when clicking the 24h completed/launched summary. */
  onExpandCompleted?: () => void;
  /** Optional handler when clicking the 24h spend readout. */
  onOpenCostComparison?: () => void;
  /** Optional fallback handler when clicking the 24h summary if onExpandCompleted is unset. */
  onOpenDiagnostics?: () => void;
  className?: string;
}

const MIN_DISPLAY_COST_USD = 0.005;

function formatSpendUsd(costUsd: number): string {
  return `$${costUsd.toFixed(2)}`;
}

/**
 * Docked 30px application status footer bar (I-01).
 *
 * Lives as a normal flex child at the bottom of the app column (never
 * `position: fixed`), keeping Send, Facts, Alt+K hints, and mobile bottom
 * controls completely unobstructed across 390/1280/1440/1920 viewports.
 */
export function FooterStatusBar({
  runningCount,
  completedLast24h = 0,
  launchedLast24h = 0,
  cost24hUsd = null,
  commitShort = null,
  quotaSummary,
  onExpandHealthy,
  onExpandCompleted,
  onOpenCostComparison,
  onOpenDiagnostics,
  className,
}: FooterStatusBarProps): React.ReactElement {
  const hasHermesSnapshot = useKookrStore((s) => s.observedActivity !== null);
  const shortSha = formatShortSha(commitShort);
  const showShortSha = shortSha !== 'dev';

  const safeRunning = Number.isFinite(runningCount) && runningCount > 0 ? runningCount : 0;
  const safeCompleted = Number.isFinite(completedLast24h) && completedLast24h > 0 ? completedLast24h : 0;
  const safeLaunched = Number.isFinite(launchedLast24h) && launchedLast24h > 0 ? launchedLast24h : 0;
  const showWindowCounts = safeCompleted > 0 || safeLaunched > 0;
  const showCost24h = typeof cost24hUsd === 'number' && Number.isFinite(cost24hUsd) && cost24hUsd >= MIN_DISPLAY_COST_USD;

  const runningLabel = `${safeRunning} running`;
  const countsLabel = `${safeCompleted}/${safeLaunched} 24h`;
  const countsTitle = `${safeCompleted} completed and ${safeLaunched} launched in the last 24 hours (rolling lower bound).`;
  const countsHandler = onExpandCompleted ?? onOpenDiagnostics;

  const rootClassName = className ? `footer-status-bar ${className}` : 'footer-status-bar';

  return (
    <footer
      className={rootClassName}
      data-testid="footer-status-bar"
      role="contentinfo"
      aria-label="Status bar"
    >
      <div className="footer-status-bar__left">
        <HermesFleetObservedLane docked />

        {hasHermesSnapshot && <span className="footer-status-bar__sep" aria-hidden="true" />}

        {showShortSha && (
          <>
            <span
              className="footer-status-bar__item tnum"
              data-testid="footer-commit-sha"
              title={`Running commit ${shortSha}`}
            >
              <code>{shortSha}</code>
            </span>
            <span className="footer-status-bar__sep" aria-hidden="true" />
          </>
        )}

        {onExpandHealthy ? (
          <button
            type="button"
            className="footer-status-bar__btn"
            data-testid="footer-running-count"
            onClick={onExpandHealthy}
            aria-label={`${runningLabel}. Show running tasks`}
          >
            <span
              className={`footer-status-bar__dot${safeRunning === 0 ? ' footer-status-bar__dot--muted' : ''}`}
              aria-hidden="true"
            />
            <span>{runningLabel}</span>
          </button>
        ) : (
          <span className="footer-status-bar__item" data-testid="footer-running-count">
            <span
              className={`footer-status-bar__dot${safeRunning === 0 ? ' footer-status-bar__dot--muted' : ''}`}
              aria-hidden="true"
            />
            <span>{runningLabel}</span>
          </span>
        )}

        {showWindowCounts && (
          <>
            <span className="footer-status-bar__sep" aria-hidden="true" />
            {countsHandler ? (
              <button
                type="button"
                className="footer-status-bar__btn"
                data-testid="footer-24h-counts"
                onClick={countsHandler}
                title={countsTitle}
                aria-label={`${countsLabel} — ${countsTitle} Open details`}
              >
                {countsLabel}
              </button>
            ) : (
              <span
                className="footer-status-bar__item"
                data-testid="footer-24h-counts"
                title={countsTitle}
                aria-label={`${countsLabel} — ${countsTitle}`}
              >
                {countsLabel}
              </span>
            )}
          </>
        )}

        {showCost24h && cost24hUsd !== null && (
          <>
            <span className="footer-status-bar__sep" aria-hidden="true" />
            {onOpenCostComparison ? (
              <button
                type="button"
                className="footer-status-bar__btn footer-status-bar__spend"
                data-testid="footer-24h-spend"
                onClick={onOpenCostComparison}
                title="Rolling 24h known agent spend. Open Cost Comparison."
                aria-label={`${formatSpendUsd(cost24hUsd)} spent in the last 24 hours. Open Cost Comparison`}
              >
                {formatSpendUsd(cost24hUsd)}
              </button>
            ) : (
              <span
                className="footer-status-bar__item footer-status-bar__spend"
                data-testid="footer-24h-spend"
                title="Rolling 24h known agent spend."
              >
                {formatSpendUsd(cost24hUsd)}
              </span>
            )}
          </>
        )}
      </div>

      <div className="footer-status-bar__right">
        {quotaSummary != null && quotaSummary !== '' && (
          <span className="footer-status-bar__quota" data-testid="footer-quota-summary">
            {quotaSummary}
          </span>
        )}
        {quotaSummary != null && quotaSummary !== '' && (
          <span className="footer-status-bar__sep footer-status-bar__sep--hints" aria-hidden="true" />
        )}
        <div className="footer-status-bar__hints" aria-label="Keyboard shortcuts">
          <span className="footer-status-bar__hint">
            <kbd className="footer-status-bar__kbd">Alt+J/K</kbd>
            <span>cycle</span>
          </span>
          <span className="footer-status-bar__hint">
            <kbd className="footer-status-bar__kbd">Alt+L</kbd>
            <span>launch</span>
          </span>
          <span className="footer-status-bar__hint">
            <kbd className="footer-status-bar__kbd">Esc</kbd>
            <span>back</span>
          </span>
        </div>
      </div>
    </footer>
  );
}
