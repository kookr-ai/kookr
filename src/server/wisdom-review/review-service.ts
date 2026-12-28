/**
 * The monthly blind review of the wisdom store (issue #4316, slice M4).
 *
 * `start()` picks up to 10 store entries and 3 proverb controls, shuffles
 * them and writes `reviews/<YYYY-MM>.json` under the reports directory. The
 * review then goes to the operator's Telegram chat with the bot, one message
 * per item with three buttons, paced for Telegram's rate limits, and is open
 * in the dashboard too. A rating from either surface lands in the same record
 * and the first rating of an item wins. The review closes when every item is
 * rated on Telegram, on Finish (Telegram) or Submit (dashboard), or 7 days
 * after delivery. A review closed with no rating counts as skipped; two in a
 * row write Contract B's pause flag, and the next completed review removes it.
 *
 * Every change to a record runs through one queue, so a tap, a dashboard
 * click and the expiry timer never overwrite each other. Telegram sends run
 * outside the queue, in the background, and survive a restart: on boot the
 * service sends whatever a review still lacks.
 *
 * Nothing here writes to the wisdom store, and acting on a rating (retiring
 * an entry) is a later slice.
 */

import { randomBytes, randomInt } from 'node:crypto';

import { CONTROLS_PER_REVIEW, PROVERB_CONTROLS, pickControls, shuffle } from '../../core/wisdom-review/controls.js';
import {
  describeResult,
  expireIfDue,
  isClosed,
  lastRatedTimes,
  markDelivered,
  newReviewRecord,
  pauseDecision,
  rateItem,
  ratedCount,
  reviewMonth,
  setComment,
  skipStreak,
  submitReview,
  toReviewView,
  WISDOM_REVIEW_RESPONSE_WINDOW_MS,
  type RecordOutcome,
  type WisdomReviewItemRecord,
  type WisdomReviewRecord,
} from '../../core/wisdom-review/record.js';
import { appliedTimes, readDistillReports } from '../../core/wisdom-review/reports.js';
import { ENTRIES_PER_REVIEW, isEligibleEntry, rankEntries, type SelectionBucket } from '../../core/wisdom-review/selection.js';
import {
  clearPauseFlag,
  ensurePauseFlag,
  readPauseFlag,
  readReviewRecords,
  readStartAttempt,
  writeReviewRecord,
  writeStartAttempt,
  type WisdomStartAttempt,
} from '../../core/wisdom-review/store.js';
import {
  WISDOM_RATING_CODES,
  WISDOM_RATING_LABELS,
  WISDOM_RATINGS,
  WISDOM_REVIEW_CALLBACK_PREFIX,
  type WisdomRating,
  type WisdomReviewActionResult,
  type WisdomReviewAnswerPort,
  type WisdomReviewButton,
  type WisdomReviewDelivery,
  type WisdomReviewNotifier,
  type WisdomReviewSendError,
  type WisdomReviewVia,
  type WisdomReviewView,
} from '../../shared/contracts/wisdom-review.js';
import type { WisdomEntryText, WisdomStoreReader } from './wisdom-reader.js';

/**
 * Spacing between two Telegram messages of a review. Telegram allows about
 * one message per second in one private chat; a little more keeps 15
 * messages (intro, 13 items, closing) clear of a 429.
 */
export const WISDOM_REVIEW_SEND_SPACING_MS = 1_100;
/** How often the server closes reviews whose window is over. */
export const WISDOM_REVIEW_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
/** A closed review stays on the dashboard this long, so its result can be read. */
export const WISDOM_REVIEW_RESULT_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SEND_ATTEMPTS = 3;

export type WisdomReviewStartResult =
  | { status: 'started'; month: string; entries: number; controls: number; telegram: string }
  | { status: 'dry_run'; month: string; entries: number; controls: number; buckets: Record<SelectionBucket, number>; telegram: string; dashboardUrl?: string }
  | { status: 'already_exists'; month: string; state: WisdomReviewRecord['state'] }
  | { status: 'review_open'; month: string; state: WisdomReviewRecord['state'] }
  | { status: 'nothing_to_review' }
  | { status: 'store_error'; error: string };

export interface WisdomReviewStatus {
  reportsDir: string;
  /** The open review, or the latest closed one. */
  review: { month: string; state: WisdomReviewRecord['state']; rated: number; total: number; deadline?: string; telegram: WisdomReviewRecord['telegram']['status']; telegramError?: string } | null;
  reviews: number;
  skipStreak: number;
  paused: { since: string; reason: string } | 'unreadable' | null;
  /** The last start of a review, and how it went. */
  lastStart: WisdomStartAttempt | null;
  problems: string[];
}

export interface WisdomReviewServiceDeps {
  reportsDir: string;
  reader: Pick<WisdomStoreReader, 'list' | 'show'>;
  /** The Telegram transport, once the bot is up; undefined while it is not configured. */
  getNotifier: () => WisdomReviewNotifier | undefined;
  /** A dashboard origin a phone can open (`KOOKR_REMOTE_CHAT_DASHBOARD_URL`); the Telegram messages link to it only when set. */
  dashboardUrl?: string;
  /** Called with the dashboard view after every change. */
  onChange?: (view: WisdomReviewView | null) => void;
  now?: () => Date;
  /** Uniform in [0, 1); used for the item order and the controls. */
  random?: () => number;
  /** A fresh opaque token (16 hex characters). */
  token?: () => string;
  sleep?: (ms: number) => Promise<void>;
  sendSpacingMs?: number;
  log?: (message: string) => void;
}

const MONTH_LABEL = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export class WisdomReviewService implements WisdomReviewAnswerPort {
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly token: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly spacing: number;
  private readonly log: (message: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly background = new Set<Promise<unknown>>();
  private delivering = new Set<string>();
  /**
   * Months whose closing Telegram cleanup is running, and whether another
   * caller asked for one meanwhile. A second request never runs alongside the
   * first (no double result message) and is never dropped either: the cleanup
   * runs again on the freshly saved record once the first is done, so a
   * message whose send finished during the first pass loses its buttons too.
   */
  private finalizing = new Map<string, { rerun: boolean }>();
  private view: WisdomReviewView | null = null;
  private cachedRecords: Map<string, WisdomReviewRecord> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: WisdomReviewServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? (() => randomInt(0, 2 ** 32) / 2 ** 32);
    this.token = deps.token ?? (() => randomBytes(8).toString('hex'));
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.spacing = deps.sendSpacingMs ?? WISDOM_REVIEW_SEND_SPACING_MS;
    this.log = deps.log ?? ((m) => console.log(m));
  }

  // ---------------------------------------------------------------- lifecycle

  /** Close what is due, apply the pause flag, resume unfinished sends (in `refresh`), and start the hourly check. */
  async init(): Promise<void> {
    await this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => { void this.refresh().catch((err) => this.log(`[wisdom-review] refresh failed: ${String(err)}`)); }, WISDOM_REVIEW_REFRESH_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when every background send and edit started so far is done (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
    await this.queue.catch(() => undefined);
  }

  /** The dashboard view as of the last change: the open review, or one closed in the last week. */
  currentView(): WisdomReviewView | null {
    return this.view;
  }

  // -------------------------------------------------------------------- start

  /**
   * Create this month's review and send it, unless one exists. `dryRun` writes
   * and sends nothing: due reviews are closed in memory only. Every real start
   * records how it went (review-start.json), for the digest and `status`.
   */
  start(opts: { dryRun?: boolean } = {}): Promise<WisdomReviewStartResult> {
    return this.serial(() => this.startAndRecord(opts.dryRun === true));
  }

  private async startAndRecord(dryRun: boolean): Promise<WisdomReviewStartResult> {
    const result = await this.startLocked(dryRun);
    if (result.status !== 'dry_run') {
      // The attempt is for this month, even when an older review blocked it:
      // `review_open` carries the older month, which goes in `blockedBy`.
      await writeStartAttempt(this.deps.reportsDir, {
        at: this.now().toISOString(),
        month: result.status === 'review_open' || !('month' in result) ? reviewMonth(this.now()) : result.month,
        status: result.status,
        ...(result.status === 'store_error' ? { error: result.error } : {}),
        ...(result.status === 'review_open' ? { blockedBy: result.month } : {}),
      }).catch((err) => this.log(`[wisdom-review] could not record the start attempt: ${String(err)}`));
    }
    return result;
  }

  /**
   * A start that an older month's open review blocked is tried again once that
   * review has closed (the schedule only fires on the first Sunday, so without
   * this a month whose start was blocked would have no review at all).
   */
  private async retryBlockedStart(): Promise<void> {
    const last = await readStartAttempt(this.deps.reportsDir);
    if (!last || last.status !== 'review_open' || last.month !== reviewMonth(this.now())) return;
    const result = await this.startAndRecord(false);
    if (result.status === 'started') this.log(`[wisdom-review] the review of ${result.month}, blocked by an older open review, has started`);
  }

  private async startLocked(dryRun: boolean): Promise<WisdomReviewStartResult> {
    {
      const existing = dryRun ? (await readReviewRecords(this.deps.reportsDir)).records : await this.refreshLocked();
      const now = this.now();
      const month = reviewMonth(now);
      const records = existing.map((r) => expireIfDue(r, now));
      const same = records.find((r) => r.month === month);
      if (same) return { status: 'already_exists', month, state: same.state };
      const open = records.find((r) => !isClosed(r.state));
      if (open) return { status: 'review_open', month: open.month, state: open.state };

      const picked = await this.pickEntries(records);
      if (!picked.ok) return { status: 'store_error', error: picked.error };
      if (picked.entries.length === 0) return { status: 'nothing_to_review' };

      const lastControls = new Set(
        [...records].sort((a, b) => (a.month < b.month ? 1 : -1))[0]?.items
          .flatMap((i) => (i.origin.type === 'control' ? [i.origin.index] : [])) ?? [],
      );
      const controls = pickControls(this.random, lastControls, CONTROLS_PER_REVIEW);
      const telegram = this.telegramTarget();
      if (dryRun) {
        const buckets: Record<SelectionBucket, number> = { never_reviewed: 0, applied_since_review: 0, oldest_reviewed: 0 };
        for (const e of picked.entries) buckets[e.bucket] += 1;
        return {
          status: 'dry_run', month, entries: picked.entries.length, controls: controls.length, buckets, telegram,
          ...(this.deps.dashboardUrl ? { dashboardUrl: this.deps.dashboardUrl } : {}),
        };
      }

      const items: Array<Omit<WisdomReviewItemRecord, 'delivery' | 'rating'>> = shuffle([
        ...picked.entries.map((e) => ({
          token: this.token(),
          origin: { type: 'entry' as const, id: e.entry.id, layer: e.entry.layer, status: e.entry.status ?? '' },
          claim: e.entry.claim,
          applies_when: e.entry.applies_when,
          fails_when: e.entry.fails_when,
        })),
        ...controls.map((index) => ({ token: this.token(), origin: { type: 'control' as const, index }, ...PROVERB_CONTROLS[index]! })),
      ], this.random);
      const record = newReviewRecord({ month, now, finishToken: this.token(), items });
      await writeReviewRecord(this.deps.reportsDir, record);
      this.cachedRecords?.set(record.month, record);
      this.setView(record);
      this.log(`[wisdom-review] review ${month} created: ${picked.entries.length} entries, ${controls.length} controls`);
      this.deliverInBackground(month);
      return { status: 'started', month, entries: picked.entries.length, controls: controls.length, telegram };
    }
  }

  private async pickEntries(records: WisdomReviewRecord[]): Promise<
    { ok: true; entries: Array<{ entry: WisdomEntryText; bucket: SelectionBucket }> } | { ok: false; error: string }
  > {
    const list = await this.deps.reader.list();
    if (!list.ok) return { ok: false, error: list.error };
    const reports = await readDistillReports(this.deps.reportsDir);
    const ranked = rankEntries(list.value, lastRatedTimes(records), appliedTimes(reports));
    const entries: Array<{ entry: WisdomEntryText; bucket: SelectionBucket }> = [];
    for (const candidate of ranked) {
      if (entries.length >= ENTRIES_PER_REVIEW) break;
      const shown = await this.deps.reader.show(candidate.id);
      if (!shown.ok) {
        this.log(`[wisdom-review] skipped an entry that could not be read: ${shown.error}`);
        continue;
      }
      // `show` is the source of truth: an entry that turned core, retired or moved layer since `list` stays out.
      if (!isEligibleEntry(shown.value)) continue;
      entries.push({ entry: shown.value, bucket: candidate.bucket });
    }
    return { ok: true, entries };
  }

  /** Where the review would go, in words: the chat, or why there is none. */
  private telegramTarget(): string {
    const notifier = this.deps.getNotifier();
    if (!notifier) return 'not sent to Telegram: the bot is not running';
    const chat = notifier.chat();
    return 'chatId' in chat ? "the operator's Telegram chat with the bot" : `not sent to Telegram: ${chat.error}`;
  }

  // ----------------------------------------------------------------- delivery

  private deliverInBackground(month: string): void {
    if (this.delivering.has(month)) return;
    this.delivering.add(month);
    this.track(this.deliver(month).catch((err) => this.log(`[wisdom-review] delivery of ${month} failed: ${String(err)}`)).finally(() => this.delivering.delete(month)));
  }

  private async deliver(month: string): Promise<void> {
    const notifier = this.deps.getNotifier();
    const chat = notifier?.chat();
    if (!notifier || !chat || !('chatId' in chat)) {
      const error = !notifier ? 'the Telegram bot is not running' : chat && 'error' in chat ? chat.error : 'no chat';
      const before = await this.load(month);
      // Already known to be unreachable: the hourly retry stays quiet.
      if (before?.state === 'open' && before.telegram.status === 'unavailable' && before.telegram.error === error) return;
      await this.mutate(month, (r) => markDelivered(r, this.now(), { ...r.telegram, status: 'unavailable', error }));
      this.log(`[wisdom-review] review ${month} is on the dashboard only for now: ${error}`);
      return;
    }
    const chatId = chat.chatId;
    let record = await this.load(month);
    if (!record) return;
    let first = true;
    const send = async (text: string, buttons?: WisdomReviewButton[][]): Promise<WisdomReviewDelivery> => {
      if (!first) await this.sleep(this.spacing);
      first = false;
      return this.withRetry(() => notifier.send(chatId, text, buttons));
    };
    try {
      if (!record.telegram.intro) {
        const intro = await send(this.introText(record));
        record = await this.mutate(month, (r) => ({ ...r, telegram: { ...r.telegram, intro } })) ?? record;
      }
      for (let i = 0; i < record.items.length; i += 1) {
        const item = record.items[i]!;
        if (item.delivery) continue;
        const latest = await this.load(month);
        if (!latest || isClosed(latest.state)) break;
        const fresh = latest.items[i];
        if (fresh?.delivery) continue;
        const delivery = await send(this.itemText(record, i), fresh?.rating ? undefined : this.ratingButtons(item.token));
        record = await this.mutate(month, (r) => ({ ...r, items: r.items.map((it, j) => (j === i ? { ...it, delivery } : it)) })) ?? record;
        // Rated on the dashboard while this one was being sent: show it as rated.
        const after = record.items[i];
        if (after?.rating && !fresh?.rating) await this.editQuietly(notifier, delivery, this.ratedText(record, i));
      }
      const beforeClosing = await this.load(month);
      if (beforeClosing && !isClosed(beforeClosing.state) && !record.telegram.closing) {
        const closing = await send(this.closingText(record), [[{ text: '✅ Finish', callbackData: `${WISDOM_REVIEW_CALLBACK_PREFIX}${record.finishToken}:f` }]]);
        record = await this.mutate(month, (r) => markDelivered(r, this.now(), { ...r.telegram, closing, status: 'sent' })) ?? record;
      } else {
        await this.mutate(month, (r) => markDelivered(r, this.now(), { ...r.telegram, status: 'sent' }));
      }
      this.log(`[wisdom-review] review ${month} sent to Telegram`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await this.mutate(month, (r) => markDelivered(r, this.now(), { ...r.telegram, status: 'failed', error }));
      this.log(`[wisdom-review] review ${month}: Telegram delivery failed, still open on the dashboard: ${error}`);
    }
    const closed = await this.load(month);
    if (closed && isClosed(closed.state)) await this.finalizeTelegram(closed);
  }

  /**
   * Up to three tries: after a 429, wait what Telegram asked; after a network
   * or server error, 2 s then 4 s. A refusal that cannot succeed on a retry
   * (a 4xx such as "message is not modified") fails at once.
   */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= MAX_SEND_ATTEMPTS || (err as WisdomReviewSendError).permanent) throw err;
        const wait = (err as WisdomReviewSendError).retryAfterMs ?? 2_000 * attempt;
        await this.sleep(Math.min(wait, 60_000));
      }
    }
  }

  // ------------------------------------------------------------------ answers

  rate(input: { token: string; rating: WisdomRating; chatId: number; messageId: number }): Promise<WisdomReviewActionResult> {
    return this.rateVia(input.token, input.rating, 'telegram', { chatId: input.chatId, messageId: input.messageId });
  }

  /** A rating from the dashboard. */
  rateFromDashboard(token: string, rating: WisdomRating): Promise<WisdomReviewActionResult> {
    return this.rateVia(token, rating, 'dashboard');
  }

  private async rateVia(token: string, rating: WisdomRating, via: WisdomReviewVia, binding?: WisdomReviewDelivery): Promise<WisdomReviewActionResult> {
    if (!WISDOM_RATINGS.includes(rating)) return { ok: false, reason: 'invalid' };
    const outcome = await this.serial(async () => {
      const record = await this.findByToken(token);
      if (!record) return { ok: false as const, reason: 'no_review' as const };
      const current = expireIfDue(record, this.now());
      if (current !== record) await this.closeExpiredLocked(current);
      const item = current.items.find((i) => i.token === token);
      if (binding && !sameMessage(item?.delivery, binding)) return { ok: false as const, reason: 'wrong_chat' as const };
      const rated = rateItem(current, token, rating, via, this.now());
      if (!rated.ok) return rated;
      let next = rated.record;
      let submitted = false;
      if (via === 'telegram' && ratedCount(next) === next.items.length) {
        const done = submitReview(next, 'telegram', this.now());
        if (done.ok) { next = done.record; submitted = true; }
      }
      await this.saveLocked(next);
      return { ok: true as const, record: next, rating, submitted };
    });
    if (!outcome.ok) return outcome;
    this.afterRating(outcome.record, token, outcome.submitted);
    return { ok: true, view: toReviewView(outcome.record), rating };
  }

  finish(input: { token: string; chatId: number; messageId: number }): Promise<WisdomReviewActionResult> {
    return this.submitWith((r) => r.finishToken === input.token, 'telegram', undefined, (r) => sameMessage(r.telegram.closing, input));
  }

  /** Submit from the dashboard, with an optional comment. */
  submitFromDashboard(comment?: string): Promise<WisdomReviewActionResult> {
    return this.submitWith((r) => !isClosed(r.state), 'dashboard', comment);
  }

  private async submitWith(
    match: (r: WisdomReviewRecord) => boolean,
    via: WisdomReviewVia,
    comment?: string,
    bound: (r: WisdomReviewRecord) => boolean = () => true,
  ): Promise<WisdomReviewActionResult> {
    const outcome = await this.serial(async (): Promise<RecordOutcome> => {
      const records = await this.readAllAndCache();
      const record = records.filter(match).sort((a, b) => (a.month < b.month ? 1 : -1))[0];
      if (!record) return { ok: false, reason: 'no_review' };
      if (!bound(record)) return { ok: false, reason: 'wrong_chat' };
      let current = expireIfDue(record, this.now());
      if (comment !== undefined && comment.trim() !== '') {
        const withComment = setComment(current, comment);
        if (withComment.ok) current = withComment.record;
      }
      const done = submitReview(current, via, this.now());
      if (!done.ok) {
        if (current !== record) {
          if (isClosed(current.state) && !isClosed(record.state)) await this.closeExpiredLocked(current);
          else await this.saveLocked(current);
        }
        return done;
      }
      await this.saveLocked(done.record);
      return done;
    });
    if (!outcome.ok) return outcome;
    this.track(this.finalizeTelegram(outcome.record));
    return { ok: true, view: toReviewView(outcome.record) };
  }

  comment(input: { chatId: number; replyToMessageId: number; text: string }): Promise<'recorded' | 'closed' | 'not_review'> {
    const target = { chatId: input.chatId, messageId: input.replyToMessageId };
    return this.serial(async () => {
      const records = await this.readAllAndCache();
      const record = records.find((r) => {
        const t = r.telegram;
        return [t.intro, t.closing, t.result, ...r.items.map((i) => i.delivery)].some((d) => sameMessage(d, target));
      });
      if (!record) return 'not_review';
      const out = setComment(record, input.text);
      if (!out.ok) return 'closed';
      await this.saveLocked(out.record);
      return 'recorded';
    });
  }

  /** A comment typed in the dashboard. */
  commentFromDashboard(text: string): Promise<WisdomReviewActionResult> {
    return this.serial(async (): Promise<WisdomReviewActionResult> => {
      const records = await this.readAllAndCache();
      const record = records.filter((r) => r.state === 'open' || r.state === 'sending' || r.state === 'submitted')
        .sort((a, b) => (a.month < b.month ? 1 : -1))[0];
      if (!record) return { ok: false, reason: 'no_review' };
      const out = setComment(record, text);
      if (!out.ok) return out;
      await this.saveLocked(out.record);
      return { ok: true, view: toReviewView(out.record) };
    });
  }

  /**
   * A tap or a dashboard action found the review past its window before the
   * hourly check did: save it closed and do the Telegram cleanup the check
   * would have done (buttons removed, closing message edited, result sent).
   */
  private async closeExpiredLocked(record: WisdomReviewRecord): Promise<void> {
    await this.saveLocked(record);
    this.log(`[wisdom-review] review ${record.month} closed after its window: ${record.state}`);
    this.track(this.finalizeTelegram(record));
  }

  /** After a rating: show it on the item's Telegram message, and close the review there if that was the last one. */
  private afterRating(record: WisdomReviewRecord, token: string, submitted: boolean): void {
    const notifier = this.deps.getNotifier();
    const index = record.items.findIndex((i) => i.token === token);
    const delivery = record.items[index]?.delivery;
    const work = async () => {
      if (notifier && delivery) await this.editQuietly(notifier, delivery, this.ratedText(record, index));
      if (submitted) await this.finalizeTelegram(record);
    };
    this.track(work());
  }

  // ------------------------------------------------------------ expiry, pause

  /**
   * Close every review whose window is over, make the pause flag match the
   * records, and send again what an open review still lacks on Telegram (a
   * restart mid-send, a network failure, or a bot that was not up yet).
   */
  refresh(): Promise<void> {
    return this.serial(async () => {
      await this.refreshLocked();
      await this.retryBlockedStart();
    });
  }

  private async refreshLocked(): Promise<WisdomReviewRecord[]> {
    const records = await this.readAllAndCache();
    const now = this.now();
    const after: WisdomReviewRecord[] = [];
    for (const r of records) {
      const next = expireIfDue(r, now);
      if (next !== r) {
        await writeReviewRecord(this.deps.reportsDir, next);
        this.cachedRecords?.set(next.month, next);
        this.log(`[wisdom-review] review ${r.month} closed after its window: ${next.state}`);
        this.track(this.finalizeTelegram(next));
      }
      after.push(next);
    }
    await this.applyPause(after);
    for (const r of after) {
      if (r.state === 'sending' || (r.state === 'open' && r.telegram.status !== 'sent')) this.deliverInBackground(r.month);
    }
    this.view = this.pickView(after, now);
    this.deps.onChange?.(this.view);
    return after;
  }

  private async applyPause(records: WisdomReviewRecord[]): Promise<void> {
    const decision = pauseDecision(records);
    if (decision === 'pause' && await ensurePauseFlag(this.deps.reportsDir, this.now())) {
      this.log('[wisdom-review] two reviews in a row were skipped: new wisdom entries are paused (pause.json)');
    } else if (decision === 'clear' && await clearPauseFlag(this.deps.reportsDir)) {
      this.log('[wisdom-review] a review was completed: the pause on new wisdom entries is lifted');
    }
  }

  /** Read-only: due reviews are closed in memory for the answer, never written here. */
  async status(): Promise<WisdomReviewStatus> {
    const now = this.now();
    const listing = await readReviewRecords(this.deps.reportsDir);
    const records = listing.records.map((r) => expireIfDue(r, now));
    const problems = listing.problems;
    const sorted = [...records].sort((a, b) => (a.month < b.month ? 1 : -1));
    const shown = sorted.find((r) => !isClosed(r.state)) ?? sorted[0];
    const pause = await readPauseFlag(this.deps.reportsDir);
    return {
      reportsDir: this.deps.reportsDir,
      review: shown
        ? {
          month: shown.month, state: shown.state, rated: ratedCount(shown), total: shown.items.length,
          ...(shown.deadline ? { deadline: shown.deadline } : {}),
          telegram: shown.telegram.status,
          ...(shown.telegram.error ? { telegramError: shown.telegram.error } : {}),
        }
        : null,
      reviews: records.length,
      skipStreak: skipStreak(records),
      paused: pause === null || pause === 'unreadable' ? pause : { since: pause.since, reason: pause.reason },
      lastStart: await readStartAttempt(this.deps.reportsDir),
      problems: problems.map((p) => `${p.file}: ${p.detail}`),
    };
  }

  // ----------------------------------------------------------------- telegram

  /** Edit the closing message, remove the buttons left on unrated items, and send the result. */
  private async finalizeTelegram(record: WisdomReviewRecord): Promise<void> {
    const notifier = this.deps.getNotifier();
    if (!notifier || !isClosed(record.state)) return;
    const running = this.finalizing.get(record.month);
    if (running) {
      running.rerun = true;
      return;
    }
    const mark = { rerun: false };
    this.finalizing.set(record.month, mark);
    try {
      let current: WisdomReviewRecord | undefined = record;
      while (current) {
        await this.finalizeTelegramOnce(notifier, current);
        if (!mark.rerun) break;
        mark.rerun = false;
        current = await this.load(record.month);
      }
    } finally {
      this.finalizing.delete(record.month);
    }
  }

  private async finalizeTelegramOnce(notifier: WisdomReviewNotifier, record: WisdomReviewRecord): Promise<void> {
    let first = true;
    const pace = async () => { if (!first) await this.sleep(this.spacing); first = false; };
    if (record.telegram.closing) {
      await pace();
      await this.editQuietly(notifier, record.telegram.closing, this.closedText(record));
    }
    for (let i = 0; i < record.items.length; i += 1) {
      const item = record.items[i]!;
      if (item.rating || !item.delivery) continue;
      await pace();
      await this.editQuietly(notifier, item.delivery, `${this.itemText(record, i)}\n\nNot rated: the review is closed.`);
    }
    if (record.state === 'submitted' && record.result && !record.telegram.result) {
      const chat = record.telegram.intro?.chatId ?? record.telegram.closing?.chatId;
      if (chat === undefined) return;
      await pace();
      try {
        const sent = await this.withRetry(() => notifier.send(chat, this.resultText(record)));
        await this.mutate(record.month, (r) => ({ ...r, telegram: { ...r.telegram, result: sent } }));
      } catch (err) {
        this.log(`[wisdom-review] could not send the result of ${record.month}: ${String(err)}`);
      }
    }
  }

  private async editQuietly(notifier: WisdomReviewNotifier, delivery: WisdomReviewDelivery, text: string): Promise<void> {
    try {
      await this.withRetry(() => notifier.edit(delivery, text));
    } catch (err) {
      this.log(`[wisdom-review] could not edit a review message: ${String(err)}`);
    }
  }

  private ratingButtons(token: string): WisdomReviewButton[][] {
    return [WISDOM_RATINGS.map((r) => ({ text: WISDOM_RATING_LABELS[r], callbackData: `${WISDOM_REVIEW_CALLBACK_PREFIX}${token}:${WISDOM_RATING_CODES[r]}` }))];
  }

  private introText(record: WisdomReviewRecord): string {
    const n = record.items.length;
    const days = Math.round(WISDOM_REVIEW_RESPONSE_WINDOW_MS / 86_400_000);
    const lines = [
      `🧭 Wisdom review, ${MONTH_LABEL(record.month)}`,
      '',
      `${n} short statements follow, one per message. Tap one button under each: 👍 helpful, 😐 neutral, 👎 wrong or odd.`,
      'A few are well-known proverbs, mixed in as a yardstick. They look the same on purpose.',
      'Reply to any of these messages to leave a comment.',
      `The review stays open for ${days} days.`,
    ];
    if (this.deps.dashboardUrl) lines.push('', `Also on the dashboard: ${this.deps.dashboardUrl}`);
    return lines.join('\n');
  }

  private itemText(record: WisdomReviewRecord, index: number): string {
    const item = record.items[index]!;
    return `${index + 1}/${record.items.length}\n\n${item.claim}\n\nApplies when: ${item.applies_when}\nFails when: ${item.fails_when}`;
  }

  private ratedText(record: WisdomReviewRecord, index: number): string {
    const rating = record.items[index]?.rating;
    return rating ? `${this.itemText(record, index)}\n\nRated: ${WISDOM_RATING_LABELS[rating.value]}` : this.itemText(record, index);
  }

  private closingText(record: WisdomReviewRecord): string {
    return `That's all ${record.items.length}. The result comes when every item is rated. To submit with fewer, tap Finish.`;
  }

  private closedText(record: WisdomReviewRecord): string {
    const n = ratedCount(record);
    if (record.state === 'submitted') return `Review submitted: ${n} of ${record.items.length} rated${record.closedVia === 'deadline' ? ', closed after 7 days' : ''}.`;
    if (record.state === 'skipped') return 'This review closed after 7 days with no rating. It counts as skipped.';
    return 'This review closed without a rating. Its delivery failed, so it does not count as skipped.';
  }

  private resultText(record: WisdomReviewRecord): string {
    const lines = [`🧭 Wisdom review ${MONTH_LABEL(record.month)}: result`, '', ...(record.result ? describeResult(record.result) : [])];
    if (record.comment) lines.push('', `Your comment: ${record.comment.slice(0, 500)}`);
    return lines.join('\n');
  }

  // -------------------------------------------------------------- persistence

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private track(p: Promise<unknown>): void {
    const tracked = p.catch((err) => this.log(`[wisdom-review] ${String(err)}`)).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  private async readAllAndCache(): Promise<WisdomReviewRecord[]> {
    const { records } = await readReviewRecords(this.deps.reportsDir);
    this.cachedRecords = new Map(records.map((r) => [r.month, r]));
    return records;
  }

  private async load(month: string): Promise<WisdomReviewRecord | undefined> {
    if (this.cachedRecords) return this.cachedRecords.get(month);
    const { records } = await readReviewRecords(this.deps.reportsDir);
    return records.find((r) => r.month === month);
  }

  private async findByToken(token: string): Promise<WisdomReviewRecord | undefined> {
    if (this.cachedRecords) {
      for (const r of this.cachedRecords.values()) {
        if (r.items.some((i) => i.token === token)) return r;
      }
    }
    const records = await this.readAllAndCache();
    return records.find((r) => r.items.some((i) => i.token === token));
  }

  /** Change one record through the queue; returns the saved record. */
  private mutate(month: string, fn: (r: WisdomReviewRecord) => WisdomReviewRecord): Promise<WisdomReviewRecord | undefined> {
    return this.serial(async () => {
      const record = await this.load(month);
      if (!record) return undefined;
      const next = fn(record);
      if (next !== record) await this.saveLocked(next);
      return next;
    });
  }

  /**
   * Write a record (inside the queue), then refresh the pause flag and the
   * dashboard view. While the record stays open, update the in-memory cache
   * instead of re-scanning `reviews/` on every message send or rating tap.
   */
  private async saveLocked(record: WisdomReviewRecord): Promise<void> {
    await writeReviewRecord(this.deps.reportsDir, record);
    const prev = this.cachedRecords?.get(record.month);
    if (this.cachedRecords && (!isClosed(record.state) || (prev !== undefined && isClosed(prev.state)))) {
      this.cachedRecords.set(record.month, record);
      this.view = this.pickView([...this.cachedRecords.values()], this.now());
      this.deps.onChange?.(this.view);
      return;
    }
    const records = await this.readAllAndCache();
    if (isClosed(record.state)) await this.applyPause(records);
    this.view = this.pickView(records, this.now());
    this.deps.onChange?.(this.view);
  }

  private setView(record: WisdomReviewRecord): void {
    this.view = toReviewView(record);
    this.deps.onChange?.(this.view);
  }

  private pickView(records: WisdomReviewRecord[], now: Date): WisdomReviewView | null {
    const sorted = [...records].sort((a, b) => (a.month < b.month ? 1 : -1));
    const open = sorted.find((r) => !isClosed(r.state));
    if (open) return toReviewView(open);
    const recent = sorted.find((r) => r.state === 'submitted' && r.closedAt && now.getTime() - Date.parse(r.closedAt) < WISDOM_REVIEW_RESULT_VISIBLE_MS);
    return recent ? toReviewView(recent) : null;
  }
}

function sameMessage(a: WisdomReviewDelivery | undefined, b: WisdomReviewDelivery): boolean {
  return !!a && a.chatId === b.chatId && a.messageId === b.messageId;
}
