/**
 * The monthly wisdom review over the real Telegram integration and the
 * in-process fake Telegram server (issue #4316, M4). Taps and replies are
 * simulated by queueing updates. The store reader is a fake with synthetic
 * entries; nothing reaches the real Telegram API or the operator's files.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaunchResult } from '../../shared/contracts/launch.js';
import type { TelegramHandle } from '../../shared/contracts/telegram.js';
import { startFakeTelegram, type FakeTelegramServer } from '../../integrations/telegram/fake-telegram-server.js';
import { startTelegramTrigger } from '../../integrations/telegram/index.js';
import type { WisdomReviewRecord } from '../../core/wisdom-review/record.js';
import { WisdomReviewService } from './review-service.js';
import type { WisdomStoreReader } from './wisdom-reader.js';

const USER = 4242;
const OTHER = 999;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The deadline is generous on purpose: these waits poll real timers, sockets
// and files, and on a loaded host a 1 to 4 second deadline expired before the
// work was done. A wait returns as soon as its assertion holds, so a long
// deadline costs nothing when the code is healthy.
async function waitFor(assertion: () => void, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try { assertion(); return; } catch (e) { last = e; await sleep(20); }
  }
  throw last;
}

/** Twelve synthetic techniques and a core entry that must never be shown. */
const ENTRIES = [
  ...Array.from({ length: 12 }, (_, i) => ({ id: `w-syn-${i}`, layer: 'techniques', kind: 'technique', status: 'active' })),
  { id: 'w-core', layer: 'core', kind: 'core', status: 'active' },
];
const fakeReader: Pick<WisdomStoreReader, 'list' | 'show'> = {
  list: async () => ({ ok: true, value: ENTRIES }),
  show: async (id) => {
    const n = id.replace(/\D/g, '');
    return { ok: true, value: { id, layer: 'techniques', kind: 'technique', status: 'active', claim: `Synthetic statement ${n}`, applies_when: `situation ${n}`, fails_when: `exception ${n}` } };
  },
};

let tmp: string;
let fake: FakeTelegramServer;
let handle: TelegramHandle | null;
let service: WisdomReviewService;
let launchTask: ReturnType<typeof vi.fn>;
let updateId = 0;
const originalUrl = process.env.KOOKR_TELEGRAM_API_URL;

async function boot(allowed: number[] = [USER]): Promise<void> {
  service = new WisdomReviewService({
    reportsDir: join(tmp, 'reports'),
    reader: fakeReader,
    getNotifier: () => handle?.wisdomReview,
    sleep: async () => undefined,
    sendSpacingMs: 0,
    log: () => undefined,
  });
  launchTask = vi.fn(async () => ({ task: { id: 't' }, queued: false }) as unknown as LaunchResult);
  handle = await startTelegramTrigger({
    token: 'test-token',
    allowedUserIds: new Set(allowed),
    allowedProjects: [{ name: 'p', cwd: '/tmp/p' }],
    dataDir: tmp,
    dryRun: false,
    dashboardBaseUrl: 'http://localhost:4800',
    launchTask,
    llmClient: null,
    wisdomReview: service,
  });
}

function record(): WisdomReviewRecord {
  const month = new Date().toISOString().slice(0, 7);
  return JSON.parse(readFileSync(join(tmp, 'reports', 'reviews', `${month}.json`), 'utf8')) as WisdomReviewRecord;
}

function audit(): string {
  try { return readFileSync(join(tmp, 'telegram', 'audit.jsonl'), 'utf8'); } catch { return ''; }
}

function tap(data: string, messageId: number, from = USER): void {
  fake.queueUpdates([{
    update_id: ++updateId,
    callback_query: { id: `cb-${updateId}`, from: { id: from }, data, message: { message_id: messageId, chat: { id: from === OTHER ? OTHER : USER, type: 'private' } } },
  } as never]);
}

function reply(text: string, replyTo: number): void {
  fake.queueUpdates([{
    update_id: ++updateId,
    message: { message_id: 900 + updateId, from: { id: USER }, chat: { id: USER, type: 'private' }, text, reply_to_message: { message_id: replyTo, chat: { id: USER, type: 'private' } } },
  } as never]);
}

type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
const toasts = () => fake.outbound.answerCallbackQuery.map((a) => a.text);

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kookr-wisdom-review-tg-'));
  fake = await startFakeTelegram();
  process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
  handle = null; updateId = 0;
});
afterEach(async () => {
  service?.stop();
  if (handle) await handle.stop();
  await fake.stop();
  if (originalUrl === undefined) delete process.env.KOOKR_TELEGRAM_API_URL; else process.env.KOOKR_TELEGRAM_API_URL = originalUrl;
  rmSync(tmp, { recursive: true, force: true });
});

// The tests that wait first send about fifteen messages (5 to 7 seconds on a
// loaded host), so a wait that runs to its deadline would pass the default
// 15 second test timeout and Vitest would report a bare timeout instead of the
// failed assertion. 60 seconds is what the integration train gives every test.
describe('wisdom review over Telegram', { timeout: 60_000 }, () => {
  it('sends 15 messages to the owner chat; item buttons carry opaque tokens only', async () => {
    await boot();
    expect(await service.start()).toMatchObject({ status: 'started', entries: 10, controls: 3 });
    await service.idle();
    expect(fake.outbound.sendMessage).toHaveLength(15);
    for (const m of fake.outbound.sendMessage) expect(m.chat_id).toBe(USER);
    const items = fake.outbound.sendMessage.filter((m) => (m as { reply_markup?: Keyboard }).reply_markup?.inline_keyboard[0]?.length === 3);
    expect(items).toHaveLength(13);
    for (const m of items) {
      const row = (m as { reply_markup: Keyboard }).reply_markup.inline_keyboard[0]!;
      expect(row.map((b) => b.text)).toEqual(['👍 Helpful', '😐 Neutral', '👎 Wrong or odd']);
      for (const b of row) {
        expect(b.callback_data).toMatch(/^wr:[0-9a-f]{16}:[hnw]$/);
        expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
      }
    }
    const wire = JSON.stringify(fake.outbound.sendMessage);
    expect(wire).not.toContain('w-syn-');
    expect(wire).not.toContain('w-core');
    expect(wire).not.toContain('technique');
  });

  it('a tap records the rating, edits the message, and 13 quick taps are not rate-limited', async () => {
    await boot();
    await service.start();
    await service.idle();
    const r = record();
    for (const item of r.items) tap(`wr:${item.token}:h`, item.delivery!.messageId);
    // Thirteen taps are thirteen poll, record and edit round trips: the slowest
    // wait of the file, so it gets a longer deadline.
    await waitFor(() => expect(record().state).toBe('submitted'), 20_000);
    await waitFor(() => expect(toasts().filter((t) => t === 'Recorded')).toHaveLength(13));
    expect(toasts()).not.toContain('Too many taps. Try again in a minute.');
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.text.includes('Rated: 👍 Helpful'))).toBe(true));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text.includes(': result'))).toBe(true));
    expect(launchTask).not.toHaveBeenCalled();
  });

  it('refuses a tap from another user, or from another message, and never logs callback data', async () => {
    await boot();
    await service.start();
    await service.idle();
    const item = record().items[0]!;
    tap(`wr:${item.token}:w`, item.delivery!.messageId, OTHER);
    tap(`wr:${item.token}:w`, 1);
    await waitFor(() => expect(toasts()).toContain('This button belongs to another message.'));
    expect(record().items[0]!.rating).toBeUndefined();
    await waitFor(() => expect(audit()).toContain('dropped_unauthorized'));
    expect(audit()).not.toContain(item.token);
  });

  it('Finish under the closing message submits a partial review', async () => {
    await boot();
    await service.start();
    await service.idle();
    const r = record();
    tap(`wr:${r.finishToken}:f`, r.telegram.closing!.messageId);
    await waitFor(() => expect(toasts()).toContain('Rate at least one item first.'));
    tap(`wr:${r.items[3]!.token}:n`, r.items[3]!.delivery!.messageId);
    await waitFor(() => expect(record().items[3]!.rating?.value).toBe('neutral'));
    tap(`wr:${r.finishToken}:f`, r.telegram.closing!.messageId);
    await waitFor(() => expect(record().state).toBe('submitted'));
    await waitFor(() => expect(toasts()).toContain('Review submitted'));
  });

  it('a reply to a review message is its comment, not a task request', async () => {
    await boot();
    await service.start();
    await service.idle();
    const r = record();
    reply('the third one is a platitude', r.items[2]!.delivery!.messageId);
    await waitFor(() => expect(record().comment).toBe('the third one is a platitude'));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text === '📝 Comment recorded for the wisdom review.')).toBe(true));
    expect(launchTask).not.toHaveBeenCalled();
    // The review's own audit line says what happened, never the comment. The
    // audit writer queues the line and appends it to the file asynchronously,
    // so wait for it instead of reading the file once: on a loaded host the
    // single read ran before the append and found no line.
    const auditLine = () => audit().split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === 'wisdom_review_comment');
    await waitFor(() => expect(auditLine()).toEqual(expect.objectContaining({ kind: 'wisdom_review_comment', outcome: 'recorded' })));
    expect(JSON.stringify(auditLine())).not.toContain('platitude');
  });

  it('with several allowed users nothing is sent; the review is on the dashboard only', async () => {
    await boot([USER, OTHER]);
    expect(await service.start()).toMatchObject({ telegram: expect.stringContaining('several allowed users') });
    await service.idle();
    expect(fake.outbound.sendMessage).toHaveLength(0);
    expect(record()).toMatchObject({ state: 'open', telegram: { status: 'unavailable' } });
  });
});
