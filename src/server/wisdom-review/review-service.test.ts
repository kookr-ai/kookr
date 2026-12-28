// The monthly wisdom review service (issue #4316, M4). The store is synthetic,
// in a temp directory, and is read through the real `bin/wisdom` logic run
// in-process (bin/wisdom-lib.js) with a temp pin file that holds that store's
// own fingerprint, exactly as src/cli/wisdom-bin.test.ts does. Telegram is a
// fake. ~/.kookr/wisdom and the operator's reports directory are never read.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWisdomCli } from 'agent-wisdom';
import { runKookrWisdom } from '../../../bin/wisdom-lib.js';

import { WisdomReviewService } from './review-service.js';
import { WisdomStoreReader, type WisdomCliRunner } from './wisdom-reader.js';
import { PROVERB_CONTROLS } from '../../core/wisdom-review/controls.js';
import { WISDOM_REVIEW_RESPONSE_WINDOW_MS, type WisdomReviewRecord } from '../../core/wisdom-review/record.js';
import { ensurePauseFlag, readReviewRecords, writeReviewRecord } from '../../core/wisdom-review/store.js';

vi.mock('../../core/wisdom-review/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/wisdom-review/store.js')>();
  return {
    ...actual,
    readReviewRecords: vi.fn(actual.readReviewRecords),
  };
});
import {
  WISDOM_REVIEW_CALLBACK_PATTERN,
  type WisdomReviewButton,
  type WisdomReviewDelivery,
  type WisdomReviewNotifier,
  type WisdomReviewView,
} from '../../shared/contracts/wisdom-review.js';

const SOURCES = [
  { kind: 'lesson', ref: 'a', task: 't1' },
  { kind: 'notebook', ref: 'b', task: 't2' },
  { kind: 'correction', ref: 'c', task: 't3' },
];
const DAY = 24 * 60 * 60 * 1000;

let root: string;
let store: string;
let reports: string;
let now: Date;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-review-svc-'));
  store = join(root, 'store');
  reports = join(root, 'reports');
  now = new Date('2026-12-06T15:45:00Z');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

let serial = 0;
function writeEntry(layer: string, id: string, kind: string, status = 'active', claim?: string): void {
  mkdirSync(join(store, layer), { recursive: true });
  serial += 1;
  // The text never repeats the id, so a test can tell a leaked id from the claim.
  const fm: Record<string, unknown> = {
    id, kind, claim: claim ?? `Statement number ${serial}`, applies_when: `case ${serial} holds`, fails_when: `case ${serial} breaks`,
    triggers: ['commit'], tags: ['testing'], sources: SOURCES, status, created: '2026-01-01', updated: '2026-01-02',
  };
  if (kind !== 'core') fm.opposite = { text: 'the other way', cue: 'a cue' };
  writeFileSync(join(store, layer, `${id}.md`), `---\n${JSON.stringify(fm)}\n---\n`);
}

/** A store of `n` techniques (w-t00..), two values, one retired entry, a core entry and a precedent. */
function seedStore(n: number): void {
  for (let i = 0; i < n; i += 1) writeEntry('techniques', `w-t${String(i).padStart(2, '0')}`, 'technique');
  writeEntry('values', 'w-v1', 'value', 'candidate');
  writeEntry('techniques', 'w-retired', 'technique', 'retired');
  writeEntry('core', 'w-core-honest', 'core', 'active', 'CORE CLAIM never shown');
  mkdirSync(join(store, 'precedents'), { recursive: true });
  writeFileSync(join(store, 'precedents', 'p-one.md'), `---\n${JSON.stringify({
    id: 'p-one', situation: 'PRECEDENT situation', ruling: 'win', winner: 'w-t00', loser: 'w-v1', cue: 'a cue', created: '2026-01-01', sources: [],
  })}\n---\n`);
}

/** The shim's logic in-process, pinned to the synthetic store's own core fingerprint. */
function pinnedRunner(): WisdomCliRunner {
  const env = { HOME: join(root, 'home'), KOOKR_WISDOM_DIR: store };
  const call = (argv: string[], pinPath: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runKookrWisdom(argv, { env, pinPath, run: runWisdomCli, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  };
  const fp = call(['fingerprint'], join(root, 'no-pin'));
  expect(fp.code, fp.stderr).toBe(0);
  const pinPath = join(root, 'pin.fingerprint');
  writeFileSync(pinPath, fp.stdout.trim());
  return async (argv) => call(argv, pinPath);
}

interface Sent { chatId: number; text: string; buttons?: WisdomReviewButton[][]; messageId: number }

function fakeTelegram(opts: { chat?: { chatId: number } | { error: string }; failAt?: number; failFrom?: number; rateLimitAt?: number; permanentAt?: number } = {}) {
  const sent: Sent[] = [];
  const edits: Array<{ delivery: WisdomReviewDelivery; text: string; buttons?: WisdomReviewButton[][] }> = [];
  let calls = 0;
  let limited = false;
  const fixed = { value: false };
  const notifier: WisdomReviewNotifier = {
    chat: () => opts.chat ?? { chatId: 42 },
    async send(chatId, text, buttons) {
      calls += 1;
      if (opts.rateLimitAt === calls && !limited) {
        limited = true;
        throw Object.assign(new Error('Telegram rate-limited'), { retryAfterMs: 3000 });
      }
      if (opts.failAt === calls) throw new Error('socket hang up');
      if (opts.permanentAt === calls) throw Object.assign(new Error('Telegram sendMessage 400: chat not found'), { permanent: true });
      if (opts.failFrom !== undefined && calls >= opts.failFrom && !fixed.value) throw new Error('chat not found');
      const messageId = 100 + sent.length;
      sent.push({ chatId, text, ...(buttons ? { buttons } : {}), messageId });
      return { chatId, messageId };
    },
    async edit(delivery, text, buttons) {
      edits.push({ delivery, text, ...(buttons ? { buttons } : {}) });
    },
  };
  return { notifier, sent, edits, fix: () => { fixed.value = true; } };
}

function service(opts: { notifier?: WisdomReviewNotifier; runner?: WisdomCliRunner; dashboardUrl?: string } = {}) {
  const sleeps: number[] = [];
  const views: Array<WisdomReviewView | null> = [];
  let r = 0.37;
  const svc = new WisdomReviewService({
    reportsDir: reports,
    reader: new WisdomStoreReader(opts.runner ?? pinnedRunner()),
    getNotifier: () => opts.notifier,
    ...(opts.dashboardUrl ? { dashboardUrl: opts.dashboardUrl } : {}),
    onChange: (v) => views.push(v),
    now: () => now,
    random: () => { r = (r * 9301 + 0.49297) % 1; return r; },
    sleep: async (ms) => { sleeps.push(ms); },
    log: () => undefined,
  });
  return { svc, sleeps, views };
}

function record(month = '2026-12'): WisdomReviewRecord {
  return JSON.parse(readFileSync(join(reports, 'reviews', `${month}.json`), 'utf8')) as WisdomReviewRecord;
}

const itemMessages = (sent: Sent[]) => sent.filter((s) => s.buttons?.[0]?.length === 3);

describe('start: selection and controls', () => {
  test('10 entries plus 3 controls; never core, precedents or retired; shuffled; nothing sent on a dry run', async () => {
    seedStore(14);
    const tg = fakeTelegram();
    const { svc } = service({ notifier: tg.notifier });

    const dry = await svc.start({ dryRun: true });
    expect(dry).toMatchObject({ status: 'dry_run', month: '2026-12', entries: 10, controls: 3, buckets: { never_reviewed: 10 } });
    expect(existsSync(join(reports, 'reviews'))).toBe(false);
    expect(tg.sent).toEqual([]);

    expect(await svc.start()).toMatchObject({ status: 'started', entries: 10, controls: 3 });
    await svc.idle();
    const r = record();
    expect(r.items).toHaveLength(13);
    const ids = r.items.flatMap((i) => (i.origin.type === 'entry' ? [i.origin.id] : []));
    expect(ids).toHaveLength(10);
    expect(ids).not.toContain('w-core-honest');
    expect(ids).not.toContain('w-retired');
    expect(ids).not.toContain('p-one');
    expect(r.items.filter((i) => i.origin.type === 'control')).toHaveLength(3);
    // Shuffled: the controls are not all at the end.
    const positions = r.items.map((i, k) => (i.origin.type === 'control' ? k : -1)).filter((k) => k >= 0);
    expect(positions).not.toEqual([10, 11, 12]);
    expect(new Set(r.items.map((i) => i.token)).size).toBe(13);
  });

  test('fewer than 10 eligible entries: all of them, still with 3 controls', async () => {
    seedStore(2); // w-t00, w-t01 and the candidate value w-v1
    const { svc } = service();
    expect(await svc.start()).toMatchObject({ status: 'started', entries: 3, controls: 3 });
    await svc.idle();
    expect(record().items).toHaveLength(6);
  });

  test('no eligible entry: no review, and the month is not counted', async () => {
    writeEntry('core', 'w-core-honest', 'core');
    const { svc } = service({ notifier: fakeTelegram().notifier });
    expect(await svc.start()).toEqual({ status: 'nothing_to_review' });
    expect(existsSync(join(reports, 'reviews'))).toBe(false);
  });

  test('a store the pin refuses is an error, not "nothing to review"', async () => {
    seedStore(3);
    const runner = pinnedRunner();
    writeEntry('core', 'w-core-honest', 'core', 'active', 'Changed core'); // tamper after pinning
    const { svc } = service({ runner });
    const result = await svc.start();
    expect(result.status).toBe('store_error');
    expect(existsSync(join(reports, 'reviews'))).toBe(false);
  });

  test('one review per month; a second start in the same month does nothing', async () => {
    seedStore(3);
    const { svc } = service();
    await svc.start();
    await svc.idle();
    expect(await svc.start()).toMatchObject({ status: 'already_exists', month: '2026-12' });
  });

  test('entries never rated come before entries already rated', async () => {
    seedStore(12);
    const { svc } = service();
    // Last month rated w-t00..w-t09.
    const prior: WisdomReviewRecord = {
      schema: 1, month: '2026-11', createdAt: '2026-11-01T00:00:00Z', state: 'submitted', finishToken: 'f'.repeat(16),
      telegram: { status: 'sent' }, closedAt: '2026-11-03T00:00:00Z',
      items: Array.from({ length: 10 }, (_, i) => ({
        token: String(i).padStart(16, '0'), origin: { type: 'entry' as const, id: `w-t${String(i).padStart(2, '0')}`, layer: 'techniques', status: 'active' },
        claim: 'c', applies_when: 'a', fails_when: 'f', rating: { value: 'helpful' as const, via: 'telegram' as const, at: '2026-11-02T00:00:00Z' },
      })),
    };
    await writeReviewRecord(reports, prior);
    // A distillation re-applied w-t05 after it was rated.
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'distill-2026-W48.json'), JSON.stringify({
      schema: 1, week: '2026-W48', finished: '2026-11-29T13:30:00Z', dry_run: false, paused: false, sources: {},
      applied: [{ id: 'w-t05', kind: 'technique', status: 'active', claim: 'changed' }], values: [], rejected: [], guards: [], errors: [],
    }));
    const dry = await svc.start({ dryRun: true });
    expect(dry).toMatchObject({ buckets: { never_reviewed: 3, applied_since_review: 1, oldest_reviewed: 6 } });
  });
});

describe('Telegram delivery', () => {
  test('intro, one message per item with three opaque buttons, a closing Finish, paced', async () => {
    seedStore(14);
    const tg = fakeTelegram();
    const { svc, sleeps } = service({ notifier: tg.notifier, dashboardUrl: 'https://kookr.example.test/?wisdom-review=1' });
    await svc.start();
    await svc.idle();
    expect(tg.sent).toHaveLength(15);
    expect(tg.sent[0]!.text).toContain('Wisdom review, December 2026');
    expect(tg.sent[0]!.text).toContain('https://kookr.example.test/?wisdom-review=1');
    const items = itemMessages(tg.sent);
    expect(items).toHaveLength(13);
    const r = record();
    for (const msg of items) {
      for (const b of msg.buttons![0]!) expect(b.callbackData).toMatch(WISDOM_REVIEW_CALLBACK_PATTERN);
      expect(msg.text).toMatch(/^\d+\/13\n\n/);
    }
    // Callback data never holds an entry id; the message text names no id, kind or source.
    const everything = JSON.stringify(tg.sent);
    for (const item of r.items) if (item.origin.type === 'entry') expect(everything).not.toContain(item.origin.id);
    for (const word of ['technique', 'candidate', 'control', 'lesson', 'notebook']) expect(everything).not.toContain(word);
    expect(tg.sent[14]!.buttons![0]![0]!.callbackData).toBe(`wr:${r.finishToken}:f`);
    expect(sleeps.filter((ms) => ms >= 1000)).toHaveLength(14);
    expect(r.state).toBe('open');
    expect(r.telegram.status).toBe('sent');
    expect(Date.parse(r.deadline!) - Date.parse(r.deliveredAt!)).toBe(WISDOM_REVIEW_RESPONSE_WINDOW_MS);
  });

  test('a 429 waits for retry-after and goes on', async () => {
    seedStore(2);
    const tg = fakeTelegram({ rateLimitAt: 3 });
    const { svc, sleeps } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(sleeps).toContain(3000);
    expect(record().telegram.status).toBe('sent');
    expect(tg.sent).toHaveLength(8);
  });

  test('a one-off send error is retried and the review is still sent', async () => {
    seedStore(2);
    const tg = fakeTelegram({ failAt: 2 });
    const { svc, sleeps } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(sleeps).toContain(2000);
    expect(record().telegram.status).toBe('sent');
    expect(tg.sent).toHaveLength(8);
  });

  test('a lasting failure leaves the review open on the dashboard, and it never counts as skipped', async () => {
    seedStore(2);
    const tg = fakeTelegram({ failFrom: 2 });
    const { svc } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(record()).toMatchObject({ state: 'open', telegram: { status: 'failed', error: 'chat not found' } });
    now = new Date(now.getTime() + 8 * DAY);
    await svc.refresh();
    await svc.idle();
    expect(record().state).toBe('undelivered');
  });

  test('the next refresh sends what a failed delivery left out, and the 7 days start then', async () => {
    seedStore(2);
    const tg = fakeTelegram({ failFrom: 4 });
    const { svc } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(record().telegram.status).toBe('failed');
    tg.fix();
    now = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    await svc.refresh();
    await svc.idle();
    const r = record();
    expect(r).toMatchObject({ state: 'open', telegram: { status: 'sent' } });
    expect(tg.sent).toHaveLength(8);
    expect(r.items.every((i) => i.delivery)).toBe(true);
    expect(r.deliveredAt).toBe(now.toISOString());
  });

  test('a review rated while its delivery was failing keeps its first window', async () => {
    seedStore(2);
    const tg = fakeTelegram({ failFrom: 4 });
    const { svc } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    const first = record();
    await svc.rateFromDashboard(first.items[0]!.token, 'helpful');
    tg.fix();
    now = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    await svc.refresh();
    await svc.idle();
    expect(record()).toMatchObject({ telegram: { status: 'sent' }, deliveredAt: first.deliveredAt, deadline: first.deadline });
  });

  test('a refusal a retry cannot fix (a 4xx) is not retried', async () => {
    seedStore(2);
    const tg = fakeTelegram({ permanentAt: 2 });
    const { svc, sleeps } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(record().telegram).toMatchObject({ status: 'failed', error: expect.stringContaining('400') });
    expect(sleeps).not.toContain(2000);
  });

  test('no Telegram, or several allowed users: dashboard only', async () => {
    seedStore(2);
    const tg = fakeTelegram({ chat: { error: 'several allowed users' } });
    const { svc } = service({ notifier: tg.notifier });
    expect(await svc.start()).toMatchObject({ telegram: 'not sent to Telegram: several allowed users' });
    await svc.idle();
    expect(tg.sent).toEqual([]);
    expect(record()).toMatchObject({ state: 'open', telegram: { status: 'unavailable' } });
    // Never on the phone, so no rating in 7 days is not a skip.
    now = new Date(now.getTime() + 8 * DAY);
    await svc.refresh();
    await svc.idle();
    expect(record().state).toBe('undelivered');
  });

  test('a dry run and status write nothing, even when a review is due to close', async () => {
    seedStore(2);
    const tg = fakeTelegram();
    const { svc } = service({ notifier: tg.notifier });
    now = new Date('2026-11-29T15:45:00Z');
    await svc.start();
    await svc.idle();
    const before = readFileSync(join(reports, 'reviews', '2026-11.json'), 'utf8');
    const sentBefore = tg.sent.length;
    now = new Date('2026-12-06T16:00:00Z');
    expect(await svc.start({ dryRun: true })).toMatchObject({ status: 'dry_run', month: '2026-12' });
    expect((await svc.status()).review).toMatchObject({ month: '2026-11', state: 'skipped' });
    await svc.idle();
    expect(readFileSync(join(reports, 'reviews', '2026-11.json'), 'utf8')).toBe(before);
    expect(existsSync(join(reports, 'review-start.json'))).toBe(true); // from the real start only
    expect(JSON.parse(readFileSync(join(reports, 'review-start.json'), 'utf8'))).toMatchObject({ month: '2026-11', status: 'started' });
    expect(tg.sent.length).toBe(sentBefore);
    expect(tg.edits).toEqual([]);
  });

  test('a start the store refuses is recorded, for the digest', async () => {
    seedStore(2);
    const runner = pinnedRunner();
    writeEntry('core', 'w-core-honest', 'core', 'active', 'Changed core');
    const { svc } = service({ runner });
    await svc.start();
    expect(JSON.parse(readFileSync(join(reports, 'review-start.json'), 'utf8'))).toMatchObject({ month: '2026-12', status: 'store_error', error: expect.stringContaining('wisdom exited 1') });
    expect((await svc.status()).lastStart).toMatchObject({ status: 'store_error' });
  });

  test('a restart in the middle of sending sends only what is missing', async () => {
    seedStore(2);
    const first = fakeTelegram({ failFrom: 4 });
    const a = service({ notifier: first.notifier });
    await a.svc.start();
    await a.svc.idle();
    // Pretend the server died mid-send: put the record back in `sending`.
    const r = record();
    writeFileSync(join(reports, 'reviews', '2026-12.json'), JSON.stringify({ ...r, state: 'sending', telegram: { ...r.telegram, status: 'pending' }, deliveredAt: undefined, deadline: undefined }));
    const second = fakeTelegram();
    const b = service({ notifier: second.notifier });
    await b.svc.init();
    await b.svc.idle();
    b.svc.stop();
    expect(first.sent.length + second.sent.length).toBe(8);
    expect(record()).toMatchObject({ state: 'open', telegram: { status: 'sent' } });
  });
});

describe('ratings from both surfaces', () => {
  async function started(n = 2) {
    seedStore(n);
    const tg = fakeTelegram();
    const s = service({ notifier: tg.notifier });
    await s.svc.start();
    await s.svc.idle();
    return { ...s, tg, r: record() };
  }

  test('a tap records the rating, bound to its message; the first rating wins across surfaces', async () => {
    const { svc, tg, r } = await started();
    const item = r.items[0]!;
    const wrongMessage = await svc.rate({ token: item.token, rating: 'helpful', chatId: 42, messageId: 9999 });
    expect(wrongMessage).toEqual({ ok: false, reason: 'wrong_chat' });
    const ok = await svc.rate({ token: item.token, rating: 'wrong', ...item.delivery! });
    expect(ok.ok).toBe(true);
    expect(await svc.rateFromDashboard(item.token, 'helpful')).toEqual({ ok: false, reason: 'already_rated', rating: 'wrong' });
    await svc.idle();
    expect(record().items[0]!.rating).toMatchObject({ value: 'wrong', via: 'telegram' });
    expect(tg.edits.some((e) => e.delivery.messageId === item.delivery!.messageId && e.text.includes('Rated: 👎 Wrong or odd'))).toBe(true);
  });

  test('rating every item from the dashboard does not submit: the dashboard has its own Submit', async () => {
    const { svc, r } = await started();
    for (const item of r.items) await svc.rateFromDashboard(item.token, 'neutral');
    expect(record().state).toBe('open');
  });

  test('a tap after the window closes the review first: refused, skipped, Telegram cleaned up', async () => {
    const { svc, tg, r } = await started();
    now = new Date(Date.parse(r.deadline!) + 30 * 60 * 1000); // before the hourly check
    const item = r.items[0]!;
    expect(await svc.rate({ token: item.token, rating: 'helpful', ...item.delivery! })).toEqual({ ok: false, reason: 'closed' });
    expect(await svc.rateFromDashboard(r.items[1]!.token, 'helpful')).toEqual({ ok: false, reason: 'closed' });
    await svc.idle();
    const after = record();
    expect(after.state).toBe('skipped');
    expect(after.items.every((i) => !i.rating)).toBe(true);
    expect(tg.edits.some((e) => e.delivery.messageId === r.telegram.closing!.messageId && e.text.includes('counts as skipped'))).toBe(true);
    expect(tg.edits.filter((e) => e.text.endsWith('Not rated: the review is closed.'))).toHaveLength(r.items.length);
  });

  test('a late tap on a partly rated review closes it as submitted and sends the result', async () => {
    const { svc, tg, r } = await started();
    await svc.rate({ token: r.items[0]!.token, rating: 'wrong', ...r.items[0]!.delivery! });
    await svc.idle();
    now = new Date(Date.parse(r.deadline!) + 60 * 1000);
    expect(await svc.rate({ token: r.items[1]!.token, rating: 'helpful', ...r.items[1]!.delivery! })).toEqual({ ok: false, reason: 'closed' });
    await svc.idle();
    expect(record()).toMatchObject({ state: 'submitted', closedVia: 'deadline' });
    expect(tg.sent.filter((m) => m.text.includes(': result'))).toHaveLength(1);
  });

  test('a dashboard rating removes the buttons from the item’s Telegram message', async () => {
    const { svc, tg, r } = await started();
    const item = r.items[1]!;
    expect((await svc.rateFromDashboard(item.token, 'neutral')).ok).toBe(true);
    await svc.idle();
    const edit = tg.edits.find((e) => e.delivery.messageId === item.delivery!.messageId);
    expect(edit?.text).toContain('Rated: 😐 Neutral');
    expect(edit?.buttons).toBeUndefined();
  });

  test('rating every item on Telegram submits the review and sends the result', async () => {
    const { svc, tg, r } = await started();
    for (const item of r.items) await svc.rate({ token: item.token, rating: item.origin.type === 'control' ? 'helpful' : 'wrong', ...item.delivery! });
    await svc.idle();
    const done = record();
    expect(done.state).toBe('submitted');
    expect(done.closedVia).toBe('telegram');
    expect(done.result?.entriesBeatControls).toBe(false);
    const result = tg.sent[tg.sent.length - 1]!;
    expect(result.text).toContain('The entries scored no better than the proverbs.');
    expect(result.text).toContain('Rated wrong or odd:');
    expect(tg.edits.some((e) => e.delivery.messageId === done.telegram.closing!.messageId && e.text.startsWith('Review submitted: 6 of 6 rated'))).toBe(true);
  });

  test('Finish submits a partial review; it needs one rating first; buttons on unrated items go', async () => {
    const { svc, tg, r } = await started();
    const finish = { token: r.finishToken, ...r.telegram.closing! };
    expect(await svc.finish(finish)).toEqual({ ok: false, reason: 'nothing_rated' });
    expect(await svc.finish({ ...finish, messageId: 1 })).toEqual({ ok: false, reason: 'wrong_chat' });
    await svc.rate({ token: r.items[0]!.token, rating: 'helpful', ...r.items[0]!.delivery! });
    expect((await svc.finish(finish)).ok).toBe(true);
    await svc.idle();
    expect(record().state).toBe('submitted');
    const unrated = r.items.slice(1).map((i) => i.delivery!.messageId);
    for (const id of unrated) expect(tg.edits.some((e) => e.delivery.messageId === id && e.text.endsWith('Not rated: the review is closed.'))).toBe(true);
    expect(await svc.rate({ token: r.items[1]!.token, rating: 'helpful', ...r.items[1]!.delivery! })).toEqual({ ok: false, reason: 'closed' });
  });

  test('a reply to a review message is the comment; a reply elsewhere is not ours', async () => {
    const { svc, r } = await started();
    expect(await svc.comment({ chatId: 42, replyToMessageId: r.items[2]!.delivery!.messageId, text: 'too vague' })).toBe('recorded');
    expect(await svc.comment({ chatId: 42, replyToMessageId: 5, text: 'hello' })).toBe('not_review');
    expect(await svc.comment({ chatId: 7, replyToMessageId: r.telegram.intro!.messageId, text: 'other chat' })).toBe('not_review');
    expect(record().comment).toBe('too vague');
  });

  test('the dashboard submits with a comment, and the view stays blind until then', async () => {
    const { svc, r, views } = await started();
    const open = svc.currentView()!;
    expect(JSON.stringify(open)).not.toMatch(/w-t0|w-v1|technique|value|control|origin/);
    await svc.rateFromDashboard(r.items[0]!.token, 'helpful');
    const submitted = await svc.submitFromDashboard('  fine overall ');
    expect(submitted.ok).toBe(true);
    const view = svc.currentView()!;
    expect(view).toMatchObject({ state: 'submitted', comment: 'fine overall', rated: 1 });
    expect(view.result).toBeDefined();
    expect(views.length).toBeGreaterThan(2);
  });
});

describe('a start blocked by last month\'s open review', () => {
  function openRecord(month: string, deadline: Date): WisdomReviewRecord {
    return {
      schema: 1, month, createdAt: `${month}-28T15:45:00Z`, state: 'open', finishToken: 'f'.repeat(16), telegram: { status: 'sent' }, deadline: deadline.toISOString(),
      items: [{ token: 'a'.repeat(16), origin: { type: 'control', index: 0 }, ...PROVERB_CONTROLS[0]! }],
    };
  }
  const startFile = () => JSON.parse(readFileSync(join(reports, 'review-start.json'), 'utf8')) as Record<string, unknown>;

  test('is recorded for this month, naming the review that blocked it', async () => {
    seedStore(3);
    await writeReviewRecord(reports, openRecord('2026-11', new Date(now.getTime() + 3 * DAY)));
    const { svc } = service();
    expect(await svc.start()).toMatchObject({ status: 'review_open', month: '2026-11' });
    expect(startFile()).toMatchObject({ month: '2026-12', status: 'review_open', blockedBy: '2026-11' });
  });

  test('starts by itself once the older review closes, and not before', async () => {
    seedStore(3);
    await writeReviewRecord(reports, openRecord('2026-11', new Date(now.getTime() + 3 * DAY)));
    const { svc } = service();
    await svc.start();
    // Still inside the window: the hourly refresh leaves it alone.
    now = new Date(now.getTime() + 2 * DAY);
    await svc.refresh();
    expect(existsSync(join(reports, 'reviews', '2026-12.json'))).toBe(false);
    // The window is over: the older review closes, and this month's review starts.
    now = new Date(now.getTime() + 2 * DAY);
    await svc.refresh();
    await svc.idle();
    expect(record('2026-11').state).toBe('skipped');
    expect(record('2026-12')).toMatchObject({ month: '2026-12' });
    expect(startFile()).toMatchObject({ month: '2026-12', status: 'started' });
  });

  test('is not retried into another month', async () => {
    seedStore(3);
    await writeReviewRecord(reports, openRecord('2026-11', new Date(now.getTime() + 3 * DAY)));
    const { svc } = service();
    await svc.start();
    now = new Date('2027-01-20T15:45:00Z'); // the 2026-12 start is stale: no review is created by a refresh
    await svc.refresh();
    expect(existsSync(join(reports, 'reviews', '2026-12.json'))).toBe(false);
    expect(existsSync(join(reports, 'reviews', '2027-01.json'))).toBe(false);
  });
});

describe('the skip counter and the pause flag', () => {
  function closedRecord(month: string, state: 'submitted' | 'skipped'): WisdomReviewRecord {
    return {
      schema: 1, month, createdAt: `${month}-06T15:45:00Z`, state, finishToken: 'f'.repeat(16), telegram: { status: 'sent' }, closedAt: `${month}-13T16:00:00Z`,
      items: [{ token: 'a'.repeat(16), origin: { type: 'control', index: 0 }, ...PROVERB_CONTROLS[0]!, ...(state === 'submitted' ? { rating: { value: 'helpful' as const, via: 'telegram' as const, at: `${month}-07T00:00:00Z` } } : {}) }],
    };
  }

  test('a second review skipped in a row writes pause.json; a completed review removes it', async () => {
    seedStore(2);
    await writeReviewRecord(reports, closedRecord('2026-11', 'skipped'));
    const tg = fakeTelegram();
    const { svc } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    expect(existsSync(join(reports, 'pause.json'))).toBe(false);
    now = new Date(now.getTime() + WISDOM_REVIEW_RESPONSE_WINDOW_MS + 1000);
    await svc.refresh();
    await svc.idle();
    expect(record().state).toBe('skipped');
    const flag = JSON.parse(readFileSync(join(reports, 'pause.json'), 'utf8'));
    expect(flag).toEqual({ schema: 1, since: now.toISOString(), reason: 'two reviews skipped' });
    expect(tg.edits.some((e) => e.text === 'This review closed after 7 days with no rating. It counts as skipped.')).toBe(true);
    expect((await svc.status())).toMatchObject({ skipStreak: 2, paused: { reason: 'two reviews skipped' } });

    // January: the operator answers, and the pause goes.
    now = new Date('2027-01-03T15:45:00Z');
    await svc.start();
    await svc.idle();
    const jan = record('2027-01');
    await svc.rate({ token: jan.items[0]!.token, rating: 'neutral', ...jan.items[0]!.delivery! });
    expect((await svc.finish({ token: jan.finishToken, ...jan.telegram.closing! })).ok).toBe(true);
    await svc.idle();
    expect(existsSync(join(reports, 'pause.json'))).toBe(false);
  });

  test('an existing pause flag is never rewritten', async () => {
    await ensurePauseFlag(reports, new Date('2026-10-01T00:00:00Z'));
    await writeReviewRecord(reports, closedRecord('2026-10', 'skipped'));
    await writeReviewRecord(reports, closedRecord('2026-11', 'skipped'));
    const { svc } = service({ runner: async () => ({ code: 0, stdout: '[]', stderr: '' }) });
    await svc.refresh();
    expect(JSON.parse(readFileSync(join(reports, 'pause.json'), 'utf8')).since).toBe('2026-10-01T00:00:00.000Z');
  });

  test('a partial review closed by its deadline counts as completed', async () => {
    seedStore(2);
    await writeReviewRecord(reports, closedRecord('2026-11', 'skipped'));
    const { svc } = service({ notifier: fakeTelegram().notifier });
    await svc.start();
    await svc.idle();
    const r = record();
    await svc.rateFromDashboard(r.items[0]!.token, 'helpful');
    now = new Date(now.getTime() + 8 * DAY);
    await svc.refresh();
    expect(record()).toMatchObject({ state: 'submitted', closedVia: 'deadline' });
    expect(existsSync(join(reports, 'pause.json'))).toBe(false);
  });
});

describe('the production reader', () => {
  test('runs this checkout’s bin/wisdom with the committed pin, which refuses a synthetic store', async () => {
    seedStore(2);
    // Only temp paths: a temp HOME and a synthetic store, never ~/.kookr/wisdom.
    const { createBinWisdomRunner } = await import('./wisdom-reader.js');
    const reader = new WisdomStoreReader(createBinWisdomRunner({ PATH: process.env.PATH ?? '', HOME: join(root, 'home'), KOOKR_WISDOM_DIR: store }));
    const list = await reader.list();
    expect(list.ok).toBe(false);
    if (!list.ok) expect(list.error).toMatch(/wisdom exited 1: .*core/i);
  });
});

describe('show is the source of truth for eligibility', () => {
  test('an entry that list called eligible but show calls core or retired stays out', async () => {
    const reader = {
      list: async () => ({ ok: true as const, value: [
        { id: 'w-now-core', layer: 'values', kind: 'value', status: 'active' },
        { id: 'w-now-retired', layer: 'techniques', kind: 'technique', status: 'active' },
        { id: 'w-fine', layer: 'techniques', kind: 'technique', status: 'candidate' },
      ] }),
      show: async (id: string) => ({ ok: true as const, value: {
        id, claim: 'c', applies_when: 'a', fails_when: 'f',
        ...(id === 'w-now-core' ? { layer: 'core', kind: 'core', status: 'active' }
          : id === 'w-now-retired' ? { layer: 'techniques', kind: 'technique', status: 'retired' }
            : { layer: 'techniques', kind: 'technique', status: 'candidate' }),
      } }),
    };
    const svc = new WisdomReviewService({ reportsDir: reports, reader, getNotifier: () => undefined, now: () => now, sleep: async () => undefined, log: () => undefined });
    expect(await svc.start()).toMatchObject({ status: 'started', entries: 1 });
    await svc.idle();
    const ids = record().items.flatMap((i) => (i.origin.type === 'entry' ? [i.origin.id] : []));
    expect(ids).toEqual(['w-fine']);
  });
});

describe('closing while a send is in flight', () => {
  test('a message whose send finished during the cleanup loses its buttons too, and the result is sent once', async () => {
    seedStore(2);
    const sent: Array<{ text: string; messageId: number; buttons?: unknown }> = [];
    const edits: Array<{ messageId: number; text: string }> = [];
    let calls = 0;
    let releaseItem!: () => void;
    let releaseResult!: () => void;
    const itemGate = new Promise<void>((r) => { releaseItem = r; });
    const resultGate = new Promise<void>((r) => { releaseResult = r; });
    let itemPending = false;
    let resultPending = false;
    const notifier: WisdomReviewNotifier = {
      chat: () => ({ chatId: 42 }),
      async send(chatId, text, buttons) {
        calls += 1;
        const messageId = 100 + calls;
        if (calls === 3) { itemPending = true; await itemGate; }
        if (text.includes(': result')) { resultPending = true; await resultGate; }
        sent.push({ text, messageId, ...(buttons ? { buttons } : {}) });
        return { chatId, messageId };
      },
      async edit(delivery, text) { edits.push({ messageId: delivery.messageId, text }); },
    };
    const { svc } = service({ notifier });
    await svc.start();
    await vi.waitFor(() => expect(itemPending).toBe(true));
    // The second item's message is on its way; the operator rates the first one and submits on the dashboard.
    const r = record();
    await svc.rateFromDashboard(r.items[0]!.token, 'helpful');
    expect((await svc.submitFromDashboard()).ok).toBe(true);
    await vi.waitFor(() => expect(resultPending).toBe(true));
    // The item send completes while the first cleanup is still sending the result.
    releaseItem();
    await vi.waitFor(() => expect(record().items[1]!.delivery).toBeDefined());
    releaseResult();
    await svc.idle();
    const second = record().items[1]!.delivery!.messageId;
    expect(edits.some((e) => e.messageId === second && e.text.endsWith('Not rated: the review is closed.'))).toBe(true);
    expect(sent.filter((m) => m.text.includes(': result'))).toHaveLength(1);
  });

  test('Finish or Submit after the window closes the review and cleans up Telegram', async () => {
    seedStore(2);
    const tg = fakeTelegram();
    const { svc } = service({ notifier: tg.notifier });
    await svc.start();
    await svc.idle();
    const r = record();
    now = new Date(Date.parse(r.deadline!) + 60 * 1000);
    expect(await svc.finish({ token: r.finishToken, ...r.telegram.closing! })).toEqual({ ok: false, reason: 'closed' });
    expect(await svc.submitFromDashboard('late')).toEqual({ ok: false, reason: 'no_review' });
    await svc.idle();
    expect(record().state).toBe('skipped');
    expect(tg.edits.some((e) => e.delivery.messageId === r.telegram.closing!.messageId && e.text.includes('counts as skipped'))).toBe(true);
  });
});

describe('directory scan efficiency (#4638)', () => {
  test('delivering a 15-message review and tapping open ratings calls readReviewRecords O(1) times', async () => {
    seedStore(14);
    const tg = fakeTelegram();
    const { svc } = service({ notifier: tg.notifier });
    const readSpy = vi.mocked(readReviewRecords);
    readSpy.mockClear();

    await svc.start();
    await svc.idle();

    expect(tg.sent).toHaveLength(15);
    // start() scans once in refreshLocked(); delivery and open-state saves reuse the in-memory cache.
    expect(readSpy).toHaveBeenCalledTimes(1);

    const r = record();
    readSpy.mockClear();
    // Rating the first item while the review stays open hits the cache without rescanning reviews/.
    expect((await svc.rate({ token: r.items[0]!.token, rating: 'helpful', ...r.items[0]!.delivery! })).ok).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(0);

    // Concurrent dashboard rating still lands and edits Telegram without rescanning.
    expect((await svc.rateFromDashboard(r.items[1]!.token, 'neutral')).ok).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(0);
    await svc.idle();
    expect(tg.edits.some((e) => e.delivery.messageId === r.items[1]!.delivery!.messageId && e.text.includes('Rated: 😐 Neutral'))).toBe(true);

    // Closing the review scans once to recompute pause.json across all months.
    expect((await svc.submitFromDashboard('done')).ok).toBe(true);
    await svc.idle();
    expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(readSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(record().state).toBe('submitted');
  });

  test('concurrent dashboard rating during delivery removes buttons on send and uses cached record', async () => {
    seedStore(2);
    const readSpy = vi.mocked(readReviewRecords);
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let calls = 0;
    const sent: Sent[] = [];
    const edits: Array<{ delivery: WisdomReviewDelivery; text: string }> = [];
    const notifier: WisdomReviewNotifier = {
      chat: () => ({ chatId: 42 }),
      async send(chatId, text, buttons) {
        calls += 1;
        if (calls === 3) await secondGate;
        const messageId = 200 + sent.length;
        sent.push({ chatId, text, ...(buttons ? { buttons } : {}), messageId });
        return { chatId, messageId };
      },
      async edit(delivery, text) {
        edits.push({ delivery, text });
      },
    };
    const { svc } = service({ notifier });
    readSpy.mockClear();

    await svc.start();
    await vi.waitFor(() => expect(calls).toBe(3));
    // Rate item 2 on the dashboard while its Telegram message is in flight.
    const secondItem = record().items[1]!;
    expect((await svc.rateFromDashboard(secondItem.token, 'helpful')).ok).toBe(true);
    releaseSecond();
    await svc.idle();

    expect(readSpy).toHaveBeenCalledTimes(1);
    const finalItem = record().items[1]!;
    expect(edits.some((e) => e.delivery.messageId === finalItem.delivery!.messageId && e.text.includes('Rated: 👍 Helpful'))).toBe(true);
  });
});
