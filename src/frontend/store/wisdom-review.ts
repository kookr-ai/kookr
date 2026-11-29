/**
 * The monthly wisdom review in the dashboard (issue #4316, M4): the banner
 * while a review is open, and the panel that rates it.
 *
 * The server pushes the whole current review on the dashboard socket
 * (`wisdomReview`, owner connections only) on connect and on every change, so
 * a rating given on Telegram shows here too and the banner goes away when the
 * review is submitted anywhere. The view is blind: claims and conditions only,
 * keyed by opaque item tokens.
 *
 * What lives only in the browser: whether the panel is open, an action on its
 * way, the last refusal, and which month's banner the operator dismissed.
 */
import { useSyncExternalStore } from 'react';

import type { ClientMessage } from '../../shared/contracts/messages.js';
import {
  WISDOM_REVIEW_QUERY,
  type WisdomRating,
  type WisdomReviewRejection,
  type WisdomReviewView,
} from '../../shared/contracts/wisdom-review.js';

export interface WisdomReviewSnapshot {
  review: WisdomReviewView | null;
  panelOpen: boolean;
  /** An action sent and not yet answered. */
  sending: boolean;
  /** Why the last action was refused, in words. */
  refused?: string;
}

const REFUSAL_TEXT: Record<WisdomReviewRejection | 'unavailable' | 'failed', string> = {
  no_review: 'There is no open review.',
  closed: 'This review is closed.',
  unknown_item: 'That item is not in the review.',
  already_rated: 'That item was already rated (the first rating counts).',
  nothing_rated: 'Rate at least one item first.',
  wrong_chat: 'That was refused.',
  invalid: 'That was refused.',
  unavailable: 'The wisdom review is switched off on this server.',
  failed: 'The server could not record that. Try again.',
};

/**
 * How long an action may stay "sending" with no reply (as for `kookr ask`
 * answers): a lost reply would otherwise disable every button until a reload.
 * Trying again is safe, since the first rating of an item wins.
 */
export const WISDOM_REVIEW_REPLY_TIMEOUT_MS = 10_000;
const NO_REPLY_TEXT = 'No reply from the server. Try again.';

let snapshot: WisdomReviewSnapshot = { review: null, panelOpen: false, sending: false };
const listeners = new Set<() => void>();
let replyTimer: ReturnType<typeof setTimeout> | undefined;

function clearReplyTimer(): void {
  if (replyTimer !== undefined) clearTimeout(replyTimer);
  replyTimer = undefined;
}

function set(next: Partial<WisdomReviewSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getWisdomReviewSnapshot(): WisdomReviewSnapshot {
  return snapshot;
}

export function useWisdomReview(): WisdomReviewSnapshot {
  return useSyncExternalStore(subscribe, getWisdomReviewSnapshot, getWisdomReviewSnapshot);
}

/** `wisdomReview` from the server: the whole current truth. */
export function handleWisdomReview(review: WisdomReviewView | null): void {
  set({ review });
}

/** `wisdomReviewResult`: the reply to this tab's last action. */
export function handleWisdomReviewResult(ok: boolean, reason?: string): void {
  clearReplyTimer();
  const refused = ok ? undefined : REFUSAL_TEXT[(reason ?? 'failed') as keyof typeof REFUSAL_TEXT] ?? REFUSAL_TEXT.failed;
  const { refused: _drop, ...rest } = snapshot;
  snapshot = { ...rest, sending: false, ...(refused ? { refused } : {}) };
  for (const l of listeners) l();
}

export function openWisdomReviewPanel(): void {
  set({ panelOpen: true });
}

export function closeWisdomReviewPanel(): void {
  set({ panelOpen: false });
}

/** Mark an action as on its way (cleared by the server's reply). */
export function markWisdomReviewSending(): void {
  const { refused: _drop, ...rest } = snapshot;
  snapshot = { ...rest, sending: true };
  for (const l of listeners) l();
  clearReplyTimer();
  replyTimer = setTimeout(() => {
    replyTimer = undefined;
    if (snapshot.sending) set({ sending: false, refused: NO_REPLY_TEXT });
  }, WISDOM_REVIEW_REPLY_TIMEOUT_MS);
}

export function buildRateMessage(item: string, rating: WisdomRating): Extract<ClientMessage, { type: 'wisdomReviewRate' }> {
  return { type: 'wisdomReviewRate', item, rating };
}

export function buildSubmitMessage(comment: string): Extract<ClientMessage, { type: 'wisdomReviewSubmit' }> {
  const trimmed = comment.trim();
  return trimmed ? { type: 'wisdomReviewSubmit', comment: trimmed } : { type: 'wisdomReviewSubmit' };
}

/** Whether a review should show the banner: one waiting for ratings. */
export function isReviewPending(review: WisdomReviewView | null): review is WisdomReviewView {
  return review !== null && (review.state === 'open' || review.state === 'sending');
}

const DISMISS_PREFIX = 'kookr-wisdom-review-banner-dismissed:';

/** The banner is dismissed per review month, so next month's review shows again. */
export function isBannerDismissed(month: string): boolean {
  try {
    return window.localStorage.getItem(`${DISMISS_PREFIX}${month}`) === '1';
  } catch {
    return false;
  }
}

export function dismissBanner(month: string): void {
  try {
    window.localStorage.setItem(`${DISMISS_PREFIX}${month}`, '1');
  } catch {
    // Private mode: the banner stays dismissed for this page only (the caller keeps it hidden).
  }
}

/** True when the address asks for the review panel (`?wisdom-review=1`); the parameter is removed. */
export function consumeWisdomReviewQuery(win: Pick<Window, 'location' | 'history'> = window): boolean {
  try {
    const url = new URL(win.location.href);
    if (!url.searchParams.has(WISDOM_REVIEW_QUERY)) return false;
    url.searchParams.delete(WISDOM_REVIEW_QUERY);
    win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    return true;
  } catch {
    return false;
  }
}

/** Test seam. */
export function resetWisdomReviewStore(): void {
  clearReplyTimer();
  snapshot = { review: null, panelOpen: false, sending: false };
  for (const l of listeners) l();
}
