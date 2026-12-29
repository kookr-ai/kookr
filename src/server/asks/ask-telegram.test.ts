/**
 * `kookr ask` over the Telegram transport, end to end and hermetic: the real
 * ask service + store, the real Telegram integration, and the in-process fake
 * Telegram server. Button taps and replies are simulated by queueing updates.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchResult } from '../../shared/contracts/launch.js';
import type { TelegramHandle } from '../../shared/contracts/telegram.js';
import type { TaskStatus } from '../../core/task-status.js';
import { startFakeTelegram, type FakeTelegramServer } from '../../integrations/telegram/fake-telegram-server.js';
import { startTelegramTrigger } from '../../integrations/telegram/index.js';
import { DEFAULT_ASK_REMINDERS } from '../../shared/contracts/asks.js';
import { AskService } from './ask-service.js';
import { AskStore } from './ask-store.js';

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

let tmp: string;
let fake: FakeTelegramServer;
let handle: TelegramHandle | null;
let service: AskService | null;
let store: AskStore;
let statuses: Map<string, TaskStatus>;
let deliver: ReturnType<typeof vi.fn>;
let clock: { now: number };
let updateId = 0;
const originalUrl = process.env.KOOKR_TELEGRAM_API_URL;

function audit(): Array<Record<string, unknown>> {
  try {
    return readFileSync(join(tmp, 'telegram', 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function readStateOffset(): number {
  try {
    const raw = readFileSync(join(tmp, 'telegram', 'state.json'), 'utf8');
    const parsed = JSON.parse(raw) as { offset?: number };
    return typeof parsed.offset === 'number' ? parsed.offset : 0;
  } catch {
    return 0;
  }
}

/** Boot the integration with (default) or without the ask service wired in. */
async function boot(opts: { withAsks?: boolean; dashboardUrl?: string } = {}): Promise<void> {
  store = await AskStore.open(tmp);
  service = new AskService({
    store,
    getNotifier: () => handle?.ask,
    taskStatus: (id) => statuses.get(id),
    deliverToTask: deliver,
    reminderSettings: () => ({ schedule: DEFAULT_ASK_REMINDERS, quietHours: [] }),
    now: () => clock.now,
  });
  handle = await startTelegramTrigger({
    token: 'test-token',
    allowedUserIds: new Set([USER]),
    allowedProjects: [{ name: 'p', cwd: '/tmp/p' }],
    dataDir: tmp,
    dryRun: false,
    dashboardBaseUrl: opts.dashboardUrl ?? 'http://localhost:4800',
    ...(opts.dashboardUrl ? { dashboardUrlConfigured: true } : {}),
    launchTask: vi.fn(async () => ({ task: { id: 't' }, queued: false }) as unknown as LaunchResult),
    llmClient: null,
    ...(opts.withAsks === false ? {} : { asks: service }),
  });
}

async function ask(over: Record<string, unknown> = {}) {
  const r = await service!.create({ taskId: 't1', question: 'Ship it?', context: 'CI is green', options: ['Yes', 'No'], ...over });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.ask;
}

/** The inline keyboard of the nth question message the fake server saw. */
function keyboard(n = 0): Array<{ text: string; callback_data: string }> {
  const sent = fake.outbound.sendMessage.filter((m) => m.reply_markup);
  const markup = sent[n].reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  return markup.inline_keyboard.flat();
}

function tap(data: string, over: { from?: number; chatId?: number; messageId?: number; chatType?: 'private' | 'group' } = {}): void {
  fake.queueUpdates([{
    update_id: ++updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: over.from ?? USER },
      data,
      message: { message_id: over.messageId ?? 1, chat: { id: over.chatId ?? USER, type: over.chatType ?? 'private' } },
    },
  } as never]);
}

function reply(text: string, replyTo: number, from = USER): void {
  fake.queueUpdates([{
    update_id: ++updateId,
    message: {
      message_id: 900 + updateId,
      from: { id: from },
      chat: { id: from, type: 'private' },
      text,
      reply_to_message: { message_id: replyTo, chat: { id: from, type: 'private' } },
    },
  } as never]);
}

const toasts = () => fake.outbound.answerCallbackQuery.map((a) => a.text);

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kookr-ask-tg-'));
  fake = await startFakeTelegram();
  process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
  statuses = new Map([['t1', 'running' as TaskStatus]]);
  deliver = vi.fn(async () => ({ ok: true }));
  clock = { now: Date.now() };
  handle = null; service = null; updateId = 0;
});
afterEach(async () => {
  await service?.stop();
  if (handle) await handle.stop();
  await fake.stop();
  if (originalUrl === undefined) delete process.env.KOOKR_TELEGRAM_API_URL; else process.env.KOOKR_TELEGRAM_API_URL = originalUrl;
  rmSync(tmp, { recursive: true, force: true });
});

describe('kookr ask over Telegram', () => {
  it('sends the question with one button per option and records the message', async () => {
    await boot();
    const a = await ask();
    expect(fake.outbound.sendMessage).toHaveLength(1);
    const msg = fake.outbound.sendMessage[0];
    expect(msg.chat_id).toBe(USER);
    expect(msg.text).toContain('Ship it?');
    expect(msg.text).toContain('CI is green');
    expect(msg.text).toContain('reply to this message');
    expect(keyboard().map((b) => b.text)).toEqual(['Yes', 'No', "Don't answer"]);
    for (const b of keyboard()) {
      expect(b.callback_data).toMatch(/^ask:[0-9a-f]{12}:(?:[0-3]|d):[0-9a-f]{16}$/);
      expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    }
    expect(store.get(a.id)?.delivery).toMatchObject({ chatId: USER });
    await waitFor(() => expect(audit().some((e) => e.kind === 'ask_sent' && e.askId === a.id)).toBe(true));
  });

  it('a button tap records the answer, edits the message and types it into the task', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    tap(keyboard()[1].callback_data, { messageId });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    expect(store.get(a.id)).toMatchObject({ answer: { kind: 'option', index: 1, label: 'No' }, answeredBy: USER, taskDelivery: 'delivered' });
    expect(deliver).toHaveBeenCalledWith('t1', `Operator answered ask ${a.id}: No`);
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.message_id === messageId && e.text.startsWith('✅ Answered: No'))).toBe(true));
    await waitFor(() => expect(toasts()).toContain('Sent'));
    await waitFor(() => {
      const events = audit();
      expect(events.some((e) => e.kind === 'ask_answered' && e.via === 'button' && e.sender === USER)).toBe(true);
      expect(events.some((e) => e.kind === 'ask_finalized' && e.state === 'answered')).toBe(true);
    });
  });

  it('never writes callback data (the MAC), question or answer text to the audit log', async () => {
    await boot();
    const a = await ask({ question: 'Secretive question?' });
    const data = keyboard()[0].callback_data;
    tap(data, { messageId: store.get(a.id)!.delivery!.messageId });
    tap(`ask:${a.id}:0:${'0'.repeat(16)}`, { messageId: 1 });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    await waitFor(() => expect(audit().filter((e) => e.kind === 'ask_rejected').length).toBeGreaterThan(0));
    const raw = readFileSync(join(tmp, 'telegram', 'audit.jsonl'), 'utf8');
    expect(raw).not.toContain(data.split(':')[3]);
    // The forged tap's data (id:index:mac) must not appear either — the rejected path is audited too.
    expect(raw).not.toContain('0'.repeat(16));
    expect(raw).not.toContain('Secretive question');
    expect(raw).not.toContain('callback_invalid');
  });

  it('ignores a tap from a user who is not allowlisted', async () => {
    await boot();
    const a = await ask();
    tap(keyboard()[0].callback_data, { from: OTHER, chatId: OTHER, messageId: store.get(a.id)!.delivery!.messageId });
    await waitFor(() => expect(audit().some((e) => e.kind === 'dropped_unauthorized')).toBe(true));
    expect(store.get(a.id)?.state).toBe('pending');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('rejects a forged MAC and a MAC borrowed from another option', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    tap(`ask:${a.id}:0:${'a'.repeat(16)}`, { messageId });
    const borrowed = keyboard()[1].callback_data.split(':')[3];
    tap(`ask:${a.id}:0:${borrowed}`, { messageId });
    await waitFor(() => expect(toasts().filter((t) => t === 'Invalid button.')).toHaveLength(2));
    expect(store.get(a.id)?.state).toBe('pending');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('rejects malformed callback data without touching the service', async () => {
    await boot();
    const a = await ask();
    tap('ask:../../etc:9:zz');
    tap(`ask:${a.id}:7:${'a'.repeat(16)}`);
    await waitFor(() => expect(toasts().filter((t) => t === 'Invalid button.')).toHaveLength(2));
    await waitFor(() => expect(audit().filter((e) => e.kind === 'ask_rejected' && e.reason === 'malformed')).toHaveLength(2));
    expect(store.get(a.id)?.state).toBe('pending');
  });

  it('rejects a tap whose message is not the ask message, or that comes from a group', async () => {
    await boot();
    const a = await ask();
    const data = keyboard()[0].callback_data;
    const real = store.get(a.id)!.delivery!.messageId;
    tap(data, { messageId: real + 50 });
    tap(data, { messageId: real, chatType: 'group' });
    await waitFor(() => expect(audit().filter((e) => e.kind === 'ask_rejected' && e.reason === 'wrong_chat')).toHaveLength(2));
    expect(store.get(a.id)?.state).toBe('pending');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('a second tap is rejected as already answered and delivers nothing more', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    tap(keyboard()[0].callback_data, { messageId });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    tap(keyboard()[1].callback_data, { messageId });
    await waitFor(() => expect(toasts()).toContain('Already answered.'));
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(store.get(a.id)?.answer).toMatchObject({ label: 'Yes' });
  });

  it('a free-text reply to the question message is the answer', async () => {
    await boot();
    const a = await ask();
    reply('ship it after lunch', store.get(a.id)!.delivery!.messageId);
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    expect(store.get(a.id)?.answer).toEqual({ kind: 'text', text: 'ship it after lunch' });
    expect(deliver).toHaveBeenCalledWith('t1', `Operator answered ask ${a.id}: (free text) ship it after lunch`);
    await waitFor(() => expect(audit().some((e) => e.kind === 'ask_answered' && e.via === 'text')).toBe(true));
  });

  it('refuses free text when the ask was created with --no-other, and a reply is never treated as a new task', async () => {
    await boot();
    const a = await ask({ allowText: false });
    expect(fake.outbound.sendMessage[0].text).not.toContain('reply to this message');
    reply('hello', store.get(a.id)!.delivery!.messageId);
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text === 'This question only accepts the buttons.')).toBe(true));
    expect(store.get(a.id)?.state).toBe('pending');
  });

  it('a reply to an already-closed question gets a hint, not the spawn flow', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    tap(keyboard()[0].callback_data, { messageId });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    reply('actually no', messageId);
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text === 'This question is already closed.')).toBe(true));
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('an answer given in the dashboard edits the Telegram message, and a later tap or reply is told it was answered in Kookr', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    expect((await service!.answerFromDashboard({ askId: a.id, optionIndex: 1 })).ok).toBe(true);

    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.message_id === messageId)).toBe(true));
    const edit = fake.outbound.editMessageText.find((e) => e.message_id === messageId)!;
    expect(edit.text).toContain('✅ Already answered in Kookr: No');
    expect(edit.text).toContain('Nothing more is needed here.');
    expect(edit.text).toContain('Ship it?');
    await waitFor(() => expect(audit().some((e) => e.kind === 'ask_finalized' && e.answeredVia === 'dashboard')).toBe(true));

    tap(keyboard()[0].callback_data, { messageId });
    await waitFor(() => expect(toasts()).toContain('You already answered this one in Kookr. Nothing more is needed here.'));
    // A forged button on the same question is still called forged, not "answered in Kookr".
    tap(`ask:${a.id}:0:${'0'.repeat(16)}`, { messageId });
    await waitFor(() => expect(toasts()).toContain('Invalid button.'));
    reply('actually yes', messageId);
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text === 'You already answered this one in Kookr. Nothing more is needed here.')).toBe(true));
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(store.get(a.id)).toMatchObject({ answeredVia: 'dashboard', answer: { label: 'No' } });
  });

  it('a rate-limited tap is rejected before the ask service is consulted', async () => {
    await boot();
    const a = await ask();
    const messageId = store.get(a.id)!.delivery!.messageId;
    // The shared limiter allows 10 per minute per user: burn it with bad taps, then tap the real button.
    for (let i = 0; i < 10; i++) tap(`ask:${a.id}:0:${'c'.repeat(16)}`, { messageId });
    tap(keyboard()[0].callback_data, { messageId });
    await waitFor(() => expect(toasts()).toContain('Rate limited. Try again in a minute.'));
    expect(store.get(a.id)?.state).toBe('pending');
  });

  it('sends the question to the spawning chat only while that user is still allowlisted', async () => {
    await boot();
    const { writeFileSync, mkdirSync } = await import('node:fs');
    await handle!.stop();
    handle = null;
    mkdirSync(join(tmp, 'telegram'), { recursive: true });
    writeFileSync(join(tmp, 'telegram', 'state.json'), JSON.stringify({ offset: 0, spawnsByMs: [], origin: { t1: OTHER }, agentDefaultsByUser: {}, sentNotifications: {} }));
    await boot();
    await ask();
    expect(fake.outbound.sendMessage.at(-1)?.chat_id).toBe(USER);
  });

  it('a command-looking reply is not an answer', async () => {
    await boot();
    const a = await ask();
    reply('/tasks', store.get(a.id)!.delivery!.messageId);
    // Wait until the poll loop finishes handleUpdate and persists the offset.
    await waitFor(() => expect(readStateOffset()).toBeGreaterThanOrEqual(updateId + 1));
    expect(store.get(a.id)?.state).toBe('pending');
  });

  it('records the answer, types nothing and says so when the task has ended by the time the operator taps', async () => {
    await boot();
    const a = await ask();
    statuses.set('t1', 'completed' as TaskStatus);
    tap(keyboard()[0].callback_data, { messageId: store.get(a.id)!.delivery!.messageId });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    expect(store.get(a.id)).toMatchObject({ resolution: 'answered', answer: { label: 'Yes' }, taskDelivery: 'skipped' });
    expect(deliver).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.text.startsWith('✅ Answered: Yes\nRecorded. The task has ended, so nothing was typed into it.'))).toBe(true));
    await waitFor(() => expect(toasts()).toContain('Recorded. The task has ended, so nothing was typed into it.'));
  });

  it('replies in the chat when a free-text answer arrives after the task ended', async () => {
    await boot();
    const a = await ask();
    statuses.set('t1', 'completed' as TaskStatus);
    reply('ship it', store.get(a.id)!.delivery!.messageId);
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
    expect(store.get(a.id)).toMatchObject({ answer: { kind: 'text', text: 'ship it' }, taskDelivery: 'skipped' });
    expect(deliver).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => m.text === 'Recorded. The task has ended, so nothing was typed into it.')).toBe(true));
  });

  it('expiry edits the message to "expired" and notifies the live task once', async () => {
    await boot();
    const a = await ask({ timeoutSec: 60 });
    clock.now += 61_000;
    await service!.sweepExpired();
    expect(store.get(a.id)?.state).toBe('expired');
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.text.startsWith('⌛ Expired'))).toBe(true));
    expect(deliver).toHaveBeenCalledWith('t1', `Ask ${a.id} expired with no answer.`);
    tap(keyboard()[0].callback_data, { messageId: store.get(a.id)!.delivery!.messageId });
    await waitFor(() => expect(toasts()).toContain('This question expired.'));
  });

  it('a button from before a server restart still works (secret and asks are persisted)', async () => {
    await boot();
    const a = await ask();
    const data = keyboard()[0].callback_data;
    const messageId = store.get(a.id)!.delivery!.messageId;
    await service!.stop();
    await handle!.stop();
    handle = null;
    fake.outbound.sendMessage.length = 0;
    await boot();
    tap(data, { messageId });
    await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
  });

  it('flag-off: without an ask service the handle has no notifier and ask buttons are inert', async () => {
    await boot({ withAsks: false });
    expect(handle!.ask).toBeUndefined();
    const created = await service!.create({ taskId: 't1', question: 'Q?', options: ['a', 'b'] });
    expect(created).toEqual({ ok: false, error: { code: 'not_configured' } });
    tap(`ask:${'a'.repeat(12)}:0:${'b'.repeat(16)}`);
    await waitFor(() => expect(toasts()).toContain('Questions are unavailable.'));
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  describe('links (#3929)', () => {
    type Button = { text: string; callback_data?: string; url?: string };
    const rows = (n = 0): Button[][] => (fake.outbound.sendMessage.filter((m) => m.reply_markup)[n].reply_markup as { inline_keyboard: Button[][] }).inline_keyboard;
    const MOCKUPS = 'https://claude.ai/artifact/abc-123';

    it('carries each link as a URL button under the choices, and no "Open task" without a configured dashboard URL', async () => {
      await boot();
      await ask({ links: [{ url: MOCKUPS, label: 'Open mockups' }, { url: 'https://github.com/kookr-ai/kookr/pull/1' }] });
      expect(rows()).toEqual([
        [expect.objectContaining({ text: 'Yes', callback_data: expect.any(String) })],
        [expect.objectContaining({ text: 'No', callback_data: expect.any(String) })],
        [expect.objectContaining({ text: "Don't answer", callback_data: expect.any(String) })],
        [{ text: 'Open mockups', url: MOCKUPS }],
        [{ text: 'Open link', url: 'https://github.com/kookr-ai/kookr/pull/1' }],
      ]);
      // A button is the link: the URL is not repeated in the text.
      expect(fake.outbound.sendMessage[0].text).not.toContain(MOCKUPS);
    });

    it('adds an "Open task" button deep-linking to the task when the dashboard URL is configured', async () => {
      await boot({ dashboardUrl: 'https://kookr.example.com' });
      await ask();
      expect(rows().at(-1)).toEqual([{ text: 'Open task', url: 'https://kookr.example.com/?task=t1' }]);
    });

    it('keeps the URL buttons, without the choices, when the question closes', async () => {
      await boot({ dashboardUrl: 'https://kookr.example.com' });
      const a = await ask({ links: [{ url: MOCKUPS, label: 'Open mockups' }] });
      await service!.cancel(a.id);
      const edit = fake.outbound.editMessageText.at(-1)!;
      expect(edit.text).toContain('Cancelled');
      expect((edit.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard).toEqual([
        [{ text: 'Open mockups', url: MOCKUPS }],
        [{ text: 'Open task', url: 'https://kookr.example.com/?task=t1' }],
      ]);
    });

    it('still asks when Telegram refuses a URL button: the links go into the text instead', async () => {
      await boot({ dashboardUrl: 'https://kookr.example.com' });
      fake.rejectUrlButtons(true);
      const a = await ask({ links: [{ url: MOCKUPS, label: 'Open mockups' }] });
      expect(store.get(a.id)?.state).toBe('pending');
      expect(fake.outbound.sendMessage).toHaveLength(1);
      expect(fake.outbound.sendMessage[0].text).toContain(`🔗 Open mockups: ${MOCKUPS}`);
      expect(rows().flat().map((b) => b.text)).toEqual(['Yes', 'No', "Don't answer"]);
      await waitFor(() => expect(audit().some((e) => e.kind === 'ask_url_buttons_refused' && e.askId === a.id)).toBe(true));
      // Closing it falls back the same way, so the message still loses its choices and keeps its links as text.
      await service!.cancel(a.id);
      const closed = fake.outbound.editMessageText.at(-1)!;
      expect(closed.text).toContain('Cancelled');
      expect(closed.text).toContain(`🔗 Open mockups: ${MOCKUPS}`);
      expect(closed.reply_markup).toBeUndefined();
    });

    it('keeps the "Open task" link as text when Telegram refuses the URL buttons (#3994)', async () => {
      await boot({ dashboardUrl: 'https://kookr.example.com' });
      fake.rejectUrlButtons(true);
      // No links of its own: "Open task" is the only link the question has.
      const a = await ask();
      expect(fake.outbound.sendMessage).toHaveLength(1);
      expect(fake.outbound.sendMessage[0].text).toContain('🔗 Open task: https://kookr.example.com/?task=t1');
      expect(rows().flat().map((b) => b.text)).toEqual(['Yes', 'No', "Don't answer"]);
      await service!.cancel(a.id);
      const closed = fake.outbound.editMessageText.at(-1)!;
      expect(closed.text).toContain('Cancelled');
      expect(closed.text).toContain('🔗 Open task: https://kookr.example.com/?task=t1');
      expect(closed.reply_markup).toBeUndefined();
    });

    it('adds no "Open task" line to the fallback without a configured dashboard URL', async () => {
      await boot();
      fake.rejectUrlButtons(true);
      await ask({ links: [{ url: MOCKUPS, label: 'Open mockups' }] });
      expect(fake.outbound.sendMessage).toHaveLength(1);
      expect(fake.outbound.sendMessage[0].text).toContain(`🔗 Open mockups: ${MOCKUPS}`);
      expect(fake.outbound.sendMessage[0].text).not.toContain('Open task');
    });

    it('does not resend without the URL buttons when Telegram refuses the message for another reason', async () => {
      await boot({ dashboardUrl: 'https://kookr.example.com' });
      fake.rejectUrlButtons(true, 'Bad Request: chat not found');
      const r = await service!.create({ taskId: 't1', question: 'Ship it?', options: ['Yes', 'No'], links: [{ url: MOCKUPS, label: 'Open mockups' }] });
      expect(r.ok).toBe(false);
      expect(r.ok ? undefined : r.error.code).toBe('delivery_failed');
      expect(fake.outbound.sendMessage).toHaveLength(0);
      expect(audit().some((e) => e.kind === 'ask_url_buttons_refused')).toBe(false);
    });
  });

  describe('reminders (#3929)', () => {
    it('sends a reminder as a reply to the question, answers a text reply to it, and deletes it when the question closes', async () => {
      await boot();
      const a = await ask();
      const questionId = store.get(a.id)!.delivery!.messageId;
      clock.now += 10 * 60_000;
      await service!.sendDueReminders();
      expect(fake.outbound.sendMessage).toHaveLength(2);
      const reminder = fake.outbound.sendMessage[1] as { text: string; reply_markup?: unknown; reply_parameters?: unknown };
      expect(reminder.text).toContain('Still waiting for your answer: asked 10 min ago, closes in 20 min');
      expect(reminder.reply_parameters).toEqual({ message_id: questionId, allow_sending_without_reply: true });
      expect(reminder.reply_markup).toBeUndefined();
      const reminderId = store.get(a.id)!.reminders![0].messageId!;
      await waitFor(() => expect(audit().some((e) => e.kind === 'ask_reminder_sent' && e.askId === a.id)).toBe(true));

      reply('Ship it on Monday', reminderId);
      await waitFor(() => expect(store.get(a.id)?.state).toBe('answered'));
      expect(store.get(a.id)?.answer).toEqual({ kind: 'text', text: 'Ship it on Monday' });
      await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.message_id === questionId)).toBe(true));
      await waitFor(() => expect(fake.outbound.deleteMessage).toEqual([{ chat_id: USER, message_id: reminderId }]));
    });
  });

  describe('Don\'t answer button (#4491)', () => {
    it('closes the ask as dismissed, tells the task to decide, and never logs the decline MAC', async () => {
      await boot();
      const a = await ask();
      const messageId = store.get(a.id)!.delivery!.messageId;
      const decline = keyboard().find((b) => b.text === "Don't answer")!;
      expect(decline.callback_data).toMatch(/^ask:[0-9a-f]{12}:d:[0-9a-f]{16}$/);
      tap(decline.callback_data, { messageId });
      await waitFor(() => expect(store.get(a.id)?.state).toBe('cancelled'));
      expect(store.get(a.id)).toMatchObject({ resolution: 'dismissed' });
      // The Telegram message is closed before the task is told, so this can come later than the state.
      await waitFor(() => expect(deliver).toHaveBeenCalledWith('t1', `Operator chose not to answer ask ${a.id}. Do not wait for an answer: decide by yourself and carry on.`));
      await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.message_id === messageId && e.text.startsWith('🙅 Not answered: you chose not to answer.'))).toBe(true));
      await waitFor(() => expect(toasts()).toContain('Not answered — task will decide.'));
      await waitFor(() => expect(audit().some((e) => e.kind === 'ask_declined' && e.askId === a.id && e.sender === USER)).toBe(true));
      const raw = readFileSync(join(tmp, 'telegram', 'audit.jsonl'), 'utf8');
      expect(raw).not.toContain(decline.callback_data.split(':')[3]);
    });

    it('rejects a forged decline MAC and a MAC borrowed from an answer option', async () => {
      await boot();
      const a = await ask();
      const messageId = store.get(a.id)!.delivery!.messageId;
      tap(`ask:${a.id}:d:${'f'.repeat(16)}`, { messageId });
      const borrowed = keyboard()[0].callback_data.split(':')[3];
      tap(`ask:${a.id}:d:${borrowed}`, { messageId });
      await waitFor(() => expect(toasts().filter((t) => t === 'Invalid button.')).toHaveLength(2));
      expect(store.get(a.id)?.state).toBe('pending');
      expect(deliver).not.toHaveBeenCalled();
    });

    it('omits "Don\'t answer" on system asks', async () => {
      await boot();
      const r = await service!.createSystem({ system: 'interrupted-tasks', question: 'Resume?', options: ['Yes', 'No'], defaultOption: 'Yes' });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      expect(keyboard().map((b) => b.text)).toEqual(['Yes', 'No']);
    });
  });
});
