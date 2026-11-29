/**
 * The monthly blind review of the wisdom store, and what the dashboard and
 * Telegram see of it (issue #4316, slice M4). See
 * docs/reference/wisdom-store.md#review-and-delivery.
 *
 * Everything here is what leaves the server. A review is blind: an item says
 * only its claim, when it applies and when it fails. Nothing in these shapes
 * names an entry id, its kind, its sources or whether the item is a proverb
 * control, until the review is closed and its result is shown.
 */

/** One tap per item. */
export type WisdomRating = 'helpful' | 'neutral' | 'wrong';

export const WISDOM_RATINGS: readonly WisdomRating[] = ['helpful', 'neutral', 'wrong'];

/** Button labels, the same on Telegram and in the dashboard. */
export const WISDOM_RATING_LABELS: Record<WisdomRating, string> = {
  helpful: '👍 Helpful',
  neutral: '😐 Neutral',
  wrong: '👎 Wrong or odd',
};

/** Where a rating or a submission came from. `deadline`: the review closed itself after its response window. */
export type WisdomReviewVia = 'telegram' | 'dashboard' | 'deadline';

/**
 * `sending`: the review exists and its Telegram messages are going out.
 * `open`: delivered, waiting for ratings. `submitted`: closed with ratings.
 * `skipped`: closed with no rating inside the response window.
 * `undelivered`: closed with no rating, but its delivery failed, so it does not count as skipped.
 */
export type WisdomReviewState = 'sending' | 'open' | 'submitted' | 'skipped' | 'undelivered';

/** An opaque random token: names an item (or a review, for its Finish button) and nothing else. */
export const WISDOM_REVIEW_TOKEN_PATTERN = /^[0-9a-f]{16}$/;

/** Longest comment kept for one review, on either surface. */
export const WISDOM_REVIEW_MAX_COMMENT_CHARS = 2000;

/** One item as the operator sees it. `item` is its opaque token. */
export interface WisdomReviewItemView {
  item: string;
  claim: string;
  applies_when: string;
  fails_when: string;
  rating?: WisdomRating;
}

/** Entries against proverb controls, shown once a review is closed. A score is the mean of helpful +1, neutral 0, wrong -1. */
export interface WisdomReviewResult {
  entries: { rated: number; score: number | null };
  controls: { rated: number; score: number | null };
  /** True when the entries scored above the controls; false when no better; null when either side has no rating. */
  entriesBeatControls: boolean | null;
  /** The items rated wrong or odd. `control` is revealed only here, after the review closed. */
  wrong: Array<{ claim: string; control: boolean }>;
}

/** The current review as the dashboard renders it. */
export interface WisdomReviewView {
  /** `YYYY-MM`. */
  month: string;
  state: WisdomReviewState;
  /** ISO time after which an unsubmitted review closes. Absent while it is still being sent. */
  deadline?: string;
  items: WisdomReviewItemView[];
  rated: number;
  total: number;
  comment?: string;
  result?: WisdomReviewResult;
}

/** Why a rating, a submission or a comment was refused. */
export type WisdomReviewRejection = 'no_review' | 'closed' | 'unknown_item' | 'already_rated' | 'nothing_rated' | 'wrong_chat' | 'invalid';

export type WisdomReviewActionResult =
  | { ok: true; view: WisdomReviewView; rating?: WisdomRating }
  | { ok: false; reason: WisdomReviewRejection; rating?: WisdomRating };

/** One inline button: a label and its callback data. */
export interface WisdomReviewButton {
  text: string;
  callbackData: string;
}

/** Where a Telegram message went, so later edits and taps can be bound to it. */
export interface WisdomReviewDelivery {
  chatId: number;
  messageId: number;
}

/** A Telegram send refused for a rate limit carries how long to wait; one that a retry cannot fix (a 4xx) says so. */
export interface WisdomReviewSendError extends Error {
  retryAfterMs?: number;
  permanent?: boolean;
}

/**
 * The Telegram side of a review, implemented by the Telegram integration.
 * The service composes every text; the transport only sends and edits.
 */
export interface WisdomReviewNotifier {
  /** The chat a review goes to, or why there is none (no allowed user, or several). */
  chat(): { chatId: number } | { error: string };
  send(chatId: number, text: string, buttons?: WisdomReviewButton[][]): Promise<WisdomReviewDelivery>;
  /** Replace a message's text and remove its buttons. */
  edit(delivery: WisdomReviewDelivery, text: string): Promise<void>;
}

/** What the Telegram integration calls when the operator taps or replies. */
export interface WisdomReviewAnswerPort {
  /** A tap on a rating button. `token` is the item's; `chatId`/`messageId` bind it to the message it was on. */
  rate(input: { token: string; rating: WisdomRating; chatId: number; messageId: number }): Promise<WisdomReviewActionResult>;
  /** A tap on Finish under the closing message. */
  finish(input: { token: string; chatId: number; messageId: number }): Promise<WisdomReviewActionResult>;
  /**
   * A text reply to one of the review's messages, recorded as the comment.
   * `not_review`: the reply is to some other message, so the caller goes on with its own handling.
   * `closed`: a review message, but the review no longer takes comments.
   */
  comment(input: { chatId: number; replyToMessageId: number; text: string }): Promise<'recorded' | 'closed' | 'not_review'>;
}

/** Telegram callback data: `wr:<token>:<h|n|w>` rates an item, `wr:<token>:f` finishes the review. */
export const WISDOM_REVIEW_CALLBACK_PREFIX = 'wr:';
export const WISDOM_REVIEW_CALLBACK_PATTERN = /^wr:([0-9a-f]{16}):([hnwf])$/;
export const WISDOM_RATING_CODES: Record<WisdomRating, 'h' | 'n' | 'w'> = { helpful: 'h', neutral: 'n', wrong: 'w' };

export function wisdomRatingFromCode(code: string): WisdomRating | undefined {
  return code === 'h' ? 'helpful' : code === 'n' ? 'neutral' : code === 'w' ? 'wrong' : undefined;
}

/** `?wisdom-review=1` opens the review panel in the dashboard. */
export const WISDOM_REVIEW_QUERY = 'wisdom-review';

/** The dashboard address of the review panel, from a dashboard origin. */
export function wisdomReviewDashboardUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set(WISDOM_REVIEW_QUERY, '1');
  return url.toString();
}
