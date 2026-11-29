/**
 * The monthly review record and its pure transitions (issue #4316, slice M4).
 *
 * A record is `reviews/<YYYY-MM>.json` under the reports directory. It holds
 * what the operator never sees during the review (which entry or control each
 * item is) next to what they rated, so the next review can prefer entries that
 * were never rated, and the result can compare entries with controls. Nothing
 * here touches the wisdom store, and acting on a rating (retiring an entry) is
 * a later slice: ratings are only recorded.
 *
 * Every function takes a record and returns a new one; the service persists.
 */

import type {
  WisdomRating,
  WisdomReviewDelivery,
  WisdomReviewItemView,
  WisdomReviewRejection,
  WisdomReviewResult,
  WisdomReviewState,
  WisdomReviewVia,
  WisdomReviewView,
} from '../../shared/contracts/wisdom-review.js';
import { WISDOM_REVIEW_MAX_COMMENT_CHARS } from '../../shared/contracts/wisdom-review.js';

export const WISDOM_REVIEW_RECORD_SCHEMA = 1;

/**
 * How long a delivered review waits for a submission before it closes. A
 * review with no rating by then counts as skipped.
 *
 * Seven days, because the review arrives on a Sunday and a week always holds
 * one more weekend, a busy week still leaves a free evening, and a review
 * closed after one week leaves three before the next one, so the two reviews
 * that pause new entries are clearly separate misses, not one slow month. It
 * is also the longest a `kookr ask` opinion request waits (ASK_LIMITS.maxTimeoutSec).
 */
export const WISDOM_REVIEW_RESPONSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How many skipped reviews in a row pause new entries (Contract B). */
export const SKIPS_BEFORE_PAUSE = 2;

export type WisdomReviewItemOrigin =
  | { type: 'entry'; id: string; layer: string; status: string }
  | { type: 'control'; index: number };

export interface WisdomReviewItemRecord {
  token: string;
  origin: WisdomReviewItemOrigin;
  claim: string;
  applies_when: string;
  fails_when: string;
  delivery?: WisdomReviewDelivery;
  rating?: { value: WisdomRating; via: WisdomReviewVia; at: string };
}

export type WisdomReviewTelegramStatus = 'pending' | 'sent' | 'unavailable' | 'failed';

export interface WisdomReviewRecord {
  schema: typeof WISDOM_REVIEW_RECORD_SCHEMA;
  /** `YYYY-MM`, UTC. One review per month. */
  month: string;
  createdAt: string;
  state: WisdomReviewState;
  /** The opaque token of the Finish button. */
  finishToken: string;
  /** When delivery finished: the response window starts here. */
  deliveredAt?: string;
  deadline?: string;
  closedAt?: string;
  closedVia?: WisdomReviewVia;
  comment?: string;
  telegram: {
    status: WisdomReviewTelegramStatus;
    error?: string;
    intro?: WisdomReviewDelivery;
    closing?: WisdomReviewDelivery;
    result?: WisdomReviewDelivery;
  };
  items: WisdomReviewItemRecord[];
  result?: WisdomReviewResult;
}

/** `YYYY-MM` of `now`, in UTC. */
export function reviewMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function isClosed(state: WisdomReviewState): boolean {
  return state === 'submitted' || state === 'skipped' || state === 'undelivered';
}

export function ratedCount(record: Pick<WisdomReviewRecord, 'items'>): number {
  return record.items.filter((i) => i.rating !== undefined).length;
}

/** A new record, in `sending` state, for items already chosen and shuffled. */
export function newReviewRecord(input: {
  month: string;
  now: Date;
  finishToken: string;
  items: Array<Omit<WisdomReviewItemRecord, 'delivery' | 'rating'>>;
}): WisdomReviewRecord {
  return {
    schema: WISDOM_REVIEW_RECORD_SCHEMA,
    month: input.month,
    createdAt: input.now.toISOString(),
    state: 'sending',
    finishToken: input.finishToken,
    telegram: { status: 'pending' },
    items: input.items.map((i) => ({ ...i })),
  };
}

/**
 * A delivery attempt is over (sent, failed, or no Telegram). The response
 * window starts now, and starts again when an open review that nobody rated
 * yet is finally sent after a failed or unavailable first attempt: the 7 days
 * count from the moment the review reached the phone.
 */
export function markDelivered(record: WisdomReviewRecord, now: Date, telegram: WisdomReviewRecord['telegram']): WisdomReviewRecord {
  const window = {
    deliveredAt: now.toISOString(),
    deadline: new Date(now.getTime() + WISDOM_REVIEW_RESPONSE_WINDOW_MS).toISOString(),
  };
  if (record.state === 'sending') return { ...record, state: 'open', telegram, ...window };
  const firstSent = record.state === 'open' && telegram.status === 'sent' && record.telegram.status !== 'sent' && ratedCount(record) === 0;
  return firstSent ? { ...record, telegram, ...window } : { ...record, telegram };
}

export type RecordOutcome =
  | { ok: true; record: WisdomReviewRecord; rating?: WisdomRating }
  | { ok: false; reason: WisdomReviewRejection; rating?: WisdomRating };

/** Record a rating. The first rating of an item wins, whichever surface it came from. */
export function rateItem(record: WisdomReviewRecord, token: string, rating: WisdomRating, via: WisdomReviewVia, now: Date): RecordOutcome {
  if (isClosed(record.state)) return { ok: false, reason: 'closed' };
  const item = record.items.find((i) => i.token === token);
  if (!item) return { ok: false, reason: 'unknown_item' };
  if (item.rating) return { ok: false, reason: 'already_rated', rating: item.rating.value };
  return {
    ok: true,
    rating,
    record: { ...record, items: record.items.map((i) => (i === item ? { ...i, rating: { value: rating, via, at: now.toISOString() } } : i)) },
  };
}

/** Close the review with its ratings. Refused when nothing is rated, so a stray tap cannot close an untouched review. */
export function submitReview(record: WisdomReviewRecord, via: WisdomReviewVia, now: Date): RecordOutcome {
  if (isClosed(record.state)) return { ok: false, reason: 'closed' };
  if (ratedCount(record) === 0) return { ok: false, reason: 'nothing_rated' };
  return { ok: true, record: close(record, 'submitted', via, now) };
}

/** Set the comment (the latest wins), while the review is open or just submitted. */
export function setComment(record: WisdomReviewRecord, text: string): RecordOutcome {
  if (record.state === 'skipped' || record.state === 'undelivered') return { ok: false, reason: 'closed' };
  const comment = text.trim().slice(0, WISDOM_REVIEW_MAX_COMMENT_CHARS);
  if (comment === '') return { ok: false, reason: 'invalid' };
  return { ok: true, record: { ...record, comment } };
}

/**
 * Close a review whose response window is over. With at least one rating it
 * closes as submitted: the operator answered, if not every item (on Telegram a
 * tap is the answer; there is no separate submit step). With none it is
 * skipped only when every message reached the operator's Telegram chat; a
 * review that was never fully delivered there (failed, no bot, several
 * allowed users) closes as undelivered and does not count against them.
 */
export function expireIfDue(record: WisdomReviewRecord, now: Date): WisdomReviewRecord {
  if (record.state !== 'open' || !record.deadline) return record;
  if (now.getTime() < Date.parse(record.deadline)) return record;
  if (ratedCount(record) > 0) return close(record, 'submitted', 'deadline', now);
  return close(record, record.telegram.status === 'sent' ? 'skipped' : 'undelivered', 'deadline', now);
}

function close(record: WisdomReviewRecord, state: WisdomReviewState, via: WisdomReviewVia, now: Date): WisdomReviewRecord {
  const closed: WisdomReviewRecord = { ...record, state, closedAt: now.toISOString(), closedVia: via };
  return state === 'submitted' ? { ...closed, result: computeResult(closed) } : closed;
}

const SCORE: Record<WisdomRating, number> = { helpful: 1, neutral: 0, wrong: -1 };

/** Entries against controls: the mean score of each side, and the items rated wrong or odd. */
export function computeResult(record: Pick<WisdomReviewRecord, 'items'>): WisdomReviewResult {
  const side = (type: 'entry' | 'control') => {
    const rated = record.items.filter((i) => i.origin.type === type && i.rating);
    const score = rated.length === 0 ? null : rated.reduce((s, i) => s + SCORE[i.rating!.value], 0) / rated.length;
    return { rated: rated.length, score };
  };
  const entries = side('entry');
  const controls = side('control');
  return {
    entries,
    controls,
    entriesBeatControls: entries.score === null || controls.score === null ? null : entries.score > controls.score,
    wrong: record.items.filter((i) => i.rating?.value === 'wrong').map((i) => ({ claim: i.claim, control: i.origin.type === 'control' })),
  };
}

/** `+0.40`, `-1.00`, `0.00`. */
export function formatScore(score: number | null): string {
  if (score === null) return 'no rating';
  const s = score.toFixed(2);
  return score > 0 ? `+${s}` : s === '-0.00' ? '0.00' : s;
}

/** The result in a few plain lines, for Telegram and the digest. */
export function describeResult(result: WisdomReviewResult): string[] {
  const lines = [
    `Entries: ${formatScore(result.entries.score)} (${result.entries.rated} rated). Proverb controls: ${formatScore(result.controls.score)} (${result.controls.rated} rated).`,
  ];
  if (result.entriesBeatControls === false) lines.push('The entries scored no better than the proverbs.');
  else if (result.entriesBeatControls === true) lines.push('The entries scored better than the proverbs.');
  else lines.push('Not enough ratings to compare entries with the proverbs.');
  if (result.wrong.length > 0) {
    lines.push('Rated wrong or odd:');
    for (const w of result.wrong) lines.push(`• ${w.claim}${w.control ? ' (a proverb control)' : ''}`);
  }
  return lines;
}

/** The blind view: claims, conditions and ratings only. The result, which names controls, only once closed. */
export function toReviewView(record: WisdomReviewRecord): WisdomReviewView {
  const items: WisdomReviewItemView[] = record.items.map((i) => ({
    item: i.token,
    claim: i.claim,
    applies_when: i.applies_when,
    fails_when: i.fails_when,
    ...(i.rating ? { rating: i.rating.value } : {}),
  }));
  return {
    month: record.month,
    state: record.state,
    ...(record.deadline ? { deadline: record.deadline } : {}),
    items,
    rated: ratedCount(record),
    total: record.items.length,
    ...(record.comment ? { comment: record.comment } : {}),
    ...(record.state === 'submitted' && record.result ? { result: record.result } : {}),
  };
}

/**
 * How many of the latest closed reviews in a row were skipped. Reviews that
 * were never delivered and reviews still open are passed over: they are
 * neither a skip nor a completion.
 */
export function skipStreak(records: readonly Pick<WisdomReviewRecord, 'month' | 'state'>[]): number {
  let streak = 0;
  for (const r of [...records].sort((a, b) => (a.month < b.month ? 1 : -1))) {
    if (r.state === 'skipped') streak += 1;
    else if (r.state === 'submitted') break;
  }
  return streak;
}

/**
 * What Contract B's pause flag should be: `pause` when the skip streak reached
 * {@link SKIPS_BEFORE_PAUSE}, `clear` when the latest counted review was
 * completed, `keep` otherwise (no counted review yet, or one skip).
 */
export function pauseDecision(records: readonly Pick<WisdomReviewRecord, 'month' | 'state'>[]): 'pause' | 'clear' | 'keep' {
  if (skipStreak(records) >= SKIPS_BEFORE_PAUSE) return 'pause';
  const latest = [...records]
    .filter((r) => r.state === 'submitted' || r.state === 'skipped')
    .sort((a, b) => (a.month < b.month ? 1 : -1))[0];
  return latest?.state === 'submitted' ? 'clear' : 'keep';
}

/** Entry id → when (ms) it was last rated, over every record. */
export function lastRatedTimes(records: readonly WisdomReviewRecord[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of records) {
    for (const i of r.items) {
      if (i.origin.type !== 'entry' || !i.rating) continue;
      const t = Date.parse(i.rating.at);
      if (Number.isFinite(t)) out.set(i.origin.id, Math.max(out.get(i.origin.id) ?? 0, t));
    }
  }
  return out;
}
