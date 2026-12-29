import React from 'react';
import type { TaskCompletionHoldView } from '../../../shared/contracts/completion-hold.js';

/**
 * The two notices an agent raises without a finding: its completion signal
 * (RFC rfc-agent-signal-surface) and the operator-needed flag (issue #1562).
 * Inside the decision card they render as lines of the card (issue #4024);
 * where no card shows (terminal focus, a completion digest) they keep their
 * own banner above the tabs. Both placements keep the same test ids and live
 * region, so a screen reader still hears them arrive.
 */
export type NoticePlacement = 'card' | 'banner';

function formatHoldUntil(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function AgentSignalNotice({
  placement,
  ready,
  note,
  completionHold,
  onDismiss,
  onMarkIncomplete,
  onResumeReview,
}: {
  placement: NoticePlacement;
  /** The agent is idle on a completed turn, so completing is safe now. */
  ready: boolean;
  note?: string;
  /** Active completion hold when the operator marked this task not complete. */
  completionHold?: TaskCompletionHoldView;
  /** Present only when dismissing would clear the signal. */
  onDismiss?: () => void;
  /** One-click action to revert the completion signal and pause auto-close. */
  onMarkIncomplete?: () => void;
  /** Undo an active hold and resume normal completion review. */
  onResumeReview?: () => void;
}) {
  if (completionHold) {
    const className = placement === 'card'
      ? 'decision-card-note'
      : 'detail-signal-banner';
    const until = formatHoldUntil(completionHold.effectiveExpiresAt);
    return (
      <div className={className} role="status" aria-live="polite" data-testid="agent-signal-banner">
        <span className={placement === 'card' ? 'decision-card-note-text' : 'detail-signal-banner__text'}>
          <strong>Held:</strong>{' '}
          marked not complete (auto-close paused) until {until}
          {completionHold.reason ? ` — ${completionHold.reason}` : ''}
        </span>
        {onResumeReview && (
          <button
            type="button"
            className="action-btn action-btn--neutral"
            data-testid="agent-signal-resume-review"
            onClick={onResumeReview}
          >
            Resume review
          </button>
        )}
      </div>
    );
  }

  const className = placement === 'card'
    ? 'decision-card-note'
    : `detail-signal-banner${ready ? ' detail-signal-banner--ready' : ''}`;
  return (
    <div className={className} role="status" aria-live="polite" data-testid="agent-signal-banner">
      <span className={placement === 'card' ? 'decision-card-note-text' : 'detail-signal-banner__text'}>
        <strong>Agent:</strong>{' '}
        {ready ? 'ready for review — complete this task?' : 'flagged ready (still working — review when idle)'}
        {note ? ` — ${note}` : ''}
      </span>
      {onMarkIncomplete && (
        <button
          type="button"
          className="action-btn action-btn--neutral"
          data-testid="agent-signal-not-complete"
          onClick={onMarkIncomplete}
        >
          Not complete yet
        </button>
      )}
      {onDismiss && !onMarkIncomplete && (
        <button
          type="button"
          className="action-btn action-btn--neutral"
          data-testid="agent-signal-dismiss"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function OperatorNeededNotice({ placement, message }: { placement: NoticePlacement; message: string }) {
  const className = placement === 'card'
    ? 'decision-card-note decision-card-note--attention'
    : 'detail-signal-banner detail-signal-banner--attention';
  return (
    <div className={className} role="status" aria-live="polite" data-testid="agent-operator-needed-banner">
      <span className={placement === 'card' ? 'decision-card-note-text' : 'detail-signal-banner__text'}>
        <strong>Operator needed:</strong> {message}
      </span>
    </div>
  );
}
