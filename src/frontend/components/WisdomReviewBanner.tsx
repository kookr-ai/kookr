import React, { useState } from 'react';

import {
  dismissBanner,
  isBannerDismissed,
  isReviewPending,
  openWisdomReviewPanel,
  useWisdomReview,
} from '../store/wisdom-review.js';

/**
 * A strip under the top bar while the monthly wisdom review waits for ratings
 * (issue #4316, M4). It opens the review panel, can be dismissed for this
 * month's review, and goes away by itself when the review is submitted on
 * Telegram or here.
 */
export function WisdomReviewBanner() {
  const { review } = useWisdomReview();
  const [dismissedHere, setDismissedHere] = useState<string | null>(null);
  if (!isReviewPending(review)) return null;
  if (dismissedHere === review.month || isBannerDismissed(review.month)) return null;
  const closes = review.deadline ? ` It closes on ${new Date(review.deadline).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}.` : '';

  return (
    <div className="wisdom-review-banner" role="status" aria-live="polite" data-testid="wisdom-review-banner">
      <span className="wisdom-review-banner__badge">Wisdom review</span>
      <span className="wisdom-review-banner__text">
        This month&apos;s blind review is open: {review.rated} of {review.total} rated.{closes}
      </span>
      <button type="button" className="wisdom-review-banner__open" onClick={openWisdomReviewPanel} data-testid="wisdom-review-banner-open">
        Open review
      </button>
      <button
        type="button"
        className="wisdom-review-banner__dismiss"
        aria-label="Hide until next month's review"
        title="Hide until next month's review"
        data-testid="wisdom-review-banner-dismiss"
        onClick={() => {
          dismissBanner(review.month);
          setDismissedHere(review.month);
        }}
      >
        &times;
      </button>
    </div>
  );
}
