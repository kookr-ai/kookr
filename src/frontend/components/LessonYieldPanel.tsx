import React, { useState } from 'react';
import { useKookrStore } from '../store/useStore.js';
import type { LessonYieldStatus } from '../store/store-types.js';

interface Props {
  defaultExpanded?: boolean;
  /** Optional override for tests; defaults to the ops-health store projection. */
  snapshot?: LessonYieldStatus | null;
}

/** Format a 0..1+ yield rate as a short fixed-decimal string (e.g. `0.75`). */
export function formatYieldRate(rate: number): string {
  if (!Number.isFinite(rate) || rate < 0) return '0';
  if (rate === 0) return '0';
  return rate.toFixed(2);
}

/**
 * Read-only Diagnostics card for lesson-authoring yield (issue #2395). Reuses
 * the `lessonYield` block already projected on `GET /api/health` and retained by
 * the ops-health poll — no dedicated API route, no mutations. Mirrors the
 * always-on `kookr status` gauge (issue #2305): yield rate, decided/completed
 * denominator, and decision buckets. Missing/malformed block soft-fails to a
 * muted empty state.
 */
export function LessonYieldPanel({ defaultExpanded = true, snapshot }: Props) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const storeSnapshot = useKookrStore((s) => s.lessonYield);
  const block = snapshot !== undefined ? snapshot : storeSnapshot;

  const hasDecisions = block != null && block.decided > 0;
  const otherCount = block != null ? block.buckets.searchOnly + block.buckets.noKbActivity : 0;
  const showOther = hasDecisions || (block != null && block.completedInWindow > 0 && otherCount > 0);
  const belowTarget = block != null && block.completedInWindow > 0 && block.yieldRate < 1;

  return (
    <section className="lesson-yield-section" aria-label="Lesson Yield">
      <button
        type="button"
        className="section-header lesson-yield-header"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-controls="lesson-yield-body"
      >
        <span className="section-chevron" aria-hidden>{expanded ? '▾' : '▸'}</span>
        <span className="stats-label">
          Lesson Yield
          <span className="stats-summary">
            {block == null
              ? 'no data'
              : hasDecisions
                ? `rate ${formatYieldRate(block.yieldRate)}`
                : 'No decisions'}
          </span>
        </span>
        {belowTarget ? (
          <span className="finding-evidence-pill finding-evidence-pill--warn">below target</span>
        ) : null}
      </button>
      {expanded ? (
        <div id="lesson-yield-body" className="lesson-yield-body" aria-live="polite">
          {block == null ? (
            <div className="diagnostic-muted">No lesson yield data yet.</div>
          ) : (
            <div className="lesson-yield-kpi-grid" data-testid="lesson-yield-kpi-strip">
              <div className="lesson-yield-kpi" data-testid="lesson-yield-kpi-rate">
                <span className="lesson-yield-kpi__label">Yield Rate</span>
                <span
                  className={`lesson-yield-kpi__value${hasDecisions ? '' : ' lesson-yield-kpi__value--empty'}`}
                >
                  {hasDecisions ? formatYieldRate(block.yieldRate) : '\u2014'}
                </span>
                <span className="lesson-yield-kpi__sub">
                  {hasDecisions ? `${block.windowDays}d window` : 'No decisions'}
                </span>
              </div>
              <div className="lesson-yield-kpi" data-testid="lesson-yield-kpi-decided">
                <span className="lesson-yield-kpi__label">Decided</span>
                <span
                  className={`lesson-yield-kpi__value${hasDecisions ? '' : ' lesson-yield-kpi__value--empty'}`}
                >
                  {hasDecisions ? `${block.decided}/${block.completedInWindow}` : '\u2014'}
                </span>
                <span className="lesson-yield-kpi__sub">
                  {hasDecisions
                    ? `${block.completedInWindow} completed`
                    : block.completedInWindow > 0
                      ? `${block.completedInWindow} completed`
                      : 'No decisions'}
                </span>
              </div>
              <div className="lesson-yield-kpi" data-testid="lesson-yield-kpi-wrote">
                <span className="lesson-yield-kpi__label">Wrote Lesson</span>
                <span
                  className={`lesson-yield-kpi__value${hasDecisions ? '' : ' lesson-yield-kpi__value--empty'}`}
                >
                  {hasDecisions ? block.buckets.wroteLesson : '\u2014'}
                </span>
                <span className="lesson-yield-kpi__sub">
                  {hasDecisions ? `${block.buckets.explicitSkip} explicit skip` : 'No decisions'}
                </span>
              </div>
              <div className="lesson-yield-kpi" data-testid="lesson-yield-kpi-other">
                <span className="lesson-yield-kpi__label">Search / No KB</span>
                <span
                  className={`lesson-yield-kpi__value${showOther ? '' : ' lesson-yield-kpi__value--empty'}`}
                >
                  {showOther ? otherCount : '\u2014'}
                </span>
                <span className="lesson-yield-kpi__sub">
                  {showOther
                    ? `${block.buckets.searchOnly} search · ${block.buckets.noKbActivity} no KB`
                    : 'No decisions'}
                </span>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
