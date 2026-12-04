import React, { useEffect, useRef, useState } from 'react';

import type { ClientMessage } from '../../shared/contracts/messages.js';
import {
  WISDOM_RATING_LABELS,
  WISDOM_RATINGS,
  WISDOM_REVIEW_MAX_COMMENT_CHARS,
  type WisdomReviewResult,
} from '../../shared/contracts/wisdom-review.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import {
  buildRateMessage,
  buildSubmitMessage,
  closeWisdomReviewPanel,
  markWisdomReviewSending,
  useWisdomReview,
} from '../store/wisdom-review.js';

const score = (s: number | null) => (s === null ? 'no rating' : `${s > 0 ? '+' : ''}${s.toFixed(2)}`);

function ResultSummary({ result }: { result: WisdomReviewResult }) {
  return (
    <div className="wisdom-review-panel__result" data-testid="wisdom-review-result">
      <p>
        Entries: {score(result.entries.score)} ({result.entries.rated} rated). Proverb controls: {score(result.controls.score)} ({result.controls.rated} rated).
      </p>
      <p>
        {result.entriesBeatControls === false
          ? 'The entries scored no better than the proverbs.'
          : result.entriesBeatControls === true
            ? 'The entries scored better than the proverbs.'
            : 'Not enough ratings to compare entries with the proverbs.'}
      </p>
      {result.wrong.length > 0 && (
        <>
          <p>Rated wrong or odd:</p>
          <ul>
            {result.wrong.map((w, i) => <li key={i}>{w.claim}{w.control ? ' (a proverb control)' : ''}</li>)}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * The monthly blind review (issue #4316, M4), opened from the banner or from
 * `?wisdom-review=1`. Each item shows its claim and when it applies and fails,
 * nothing else, with one tap per item. Ratings, the submission and the comment
 * go to the server over the owner's socket; the server's next `wisdomReview`
 * message is what this panel shows.
 */
export function WisdomReviewPanel({ send }: { send: (msg: ClientMessage) => boolean }) {
  const { review, panelOpen, sending, refused } = useWisdomReview();
  const [comment, setComment] = useState('');
  useEffect(() => {
    if (review?.comment && comment === '') setComment(review.comment);
    // Only seed the box from the server's comment; typing is never overwritten.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.comment]);
  if (!panelOpen) return null;
  // The comment lives here, not in the dialog, so a draft survives closing and reopening the panel.
  return (
    <WisdomReviewDialog
      send={send}
      review={review}
      sending={sending}
      refused={refused}
      comment={comment}
      setComment={setComment}
    />
  );
}

type WisdomReviewState = ReturnType<typeof useWisdomReview>;

/**
 * The open panel. A separate component so the Escape and focus-trap hooks are
 * active only while the panel is shown: WisdomReviewPanel is always mounted.
 */
function WisdomReviewDialog({
  send,
  review,
  sending,
  refused,
  comment,
  setComment,
}: {
  send: (msg: ClientMessage) => boolean;
  review: WisdomReviewState['review'];
  sending: WisdomReviewState['sending'];
  refused: WisdomReviewState['refused'];
  comment: string;
  setComment: (comment: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEscapeToClose(closeWisdomReviewPanel);
  useDialogFocus({ dialogRef });

  const open = review !== null && (review.state === 'open' || review.state === 'sending');
  const act = (msg: ClientMessage) => { if (send(msg)) markWisdomReviewSending(); };

  return (
    <div className="wisdom-review-overlay" data-testid="wisdom-review-panel">
      <div className="wisdom-review-panel" role="dialog" aria-modal="true" aria-labelledby="wisdom-review-title" ref={dialogRef}>
        <div className="wisdom-review-panel__header">
          <h2 id="wisdom-review-title">Wisdom review{review ? `, ${review.month}` : ''}</h2>
          <button type="button" className="wisdom-review-panel__close" aria-label="Close" onClick={closeWisdomReviewPanel}>&times;</button>
        </div>
        {review === null && <p>No review is open right now. The next one arrives on the first Sunday of the month.</p>}
        {review !== null && (
          <>
            <p className="wisdom-review-panel__intro">
              {open
                ? `Rate each statement: helpful, neutral, or wrong or odd. A few are well-known proverbs mixed in as a yardstick; they look the same on purpose. ${review.rated} of ${review.total} rated.`
                : review.state === 'submitted' ? `Submitted: ${review.rated} of ${review.total} rated.` : 'This review is closed.'}
            </p>
            {review.result && <ResultSummary result={review.result} />}
            <ol className="wisdom-review-panel__items">
              {review.items.map((item) => (
                <li key={item.item} className="wisdom-review-item" data-testid="wisdom-review-item">
                  <p className="wisdom-review-item__claim">{item.claim}</p>
                  <p className="wisdom-review-item__when"><span>Applies when:</span> {item.applies_when}</p>
                  <p className="wisdom-review-item__when"><span>Fails when:</span> {item.fails_when}</p>
                  <div className="wisdom-review-item__ratings" role="group" aria-label="Rating">
                    {WISDOM_RATINGS.map((rating) => (
                      <button
                        key={rating}
                        type="button"
                        className={`wisdom-review-item__rate${item.rating === rating ? ' wisdom-review-item__rate--chosen' : ''}`}
                        aria-pressed={item.rating === rating}
                        disabled={!open || item.rating !== undefined || sending}
                        onClick={() => act(buildRateMessage(item.item, rating))}
                      >
                        {WISDOM_RATING_LABELS[rating]}
                      </button>
                    ))}
                  </div>
                </li>
              ))}
            </ol>
            {(open || review.state === 'submitted') && (
              <div className="wisdom-review-panel__footer">
                <label htmlFor="wisdom-review-comment">Comment (optional)</label>
                <textarea
                  id="wisdom-review-comment"
                  value={comment}
                  maxLength={WISDOM_REVIEW_MAX_COMMENT_CHARS}
                  onChange={(e) => setComment(e.target.value)}
                  rows={3}
                />
                <div className="wisdom-review-panel__actions">
                  {open ? (
                    <button type="button" className="wisdom-review-panel__submit" disabled={review.rated === 0 || sending} onClick={() => act(buildSubmitMessage(comment))} data-testid="wisdom-review-submit">
                      Submit review
                    </button>
                  ) : (
                    <button type="button" className="wisdom-review-panel__submit" disabled={comment.trim() === '' || sending} onClick={() => act({ type: 'wisdomReviewComment', comment: comment.trim() })}>
                      Save comment
                    </button>
                  )}
                </div>
              </div>
            )}
            {refused && <p className="wisdom-review-panel__refused" role="alert">{refused}</p>}
          </>
        )}
      </div>
    </div>
  );
}
