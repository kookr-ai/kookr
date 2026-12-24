/**
 * Reminders for unanswered `kookr ask` questions (issue #3929), on a fake clock: the schedule, the
 * stops (answer, withdrawal, expiry), quiet hours, restarts and the bounds that keep a phone quiet.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_REMINDER_LIMITS,
  askReminderDue,
  DEFAULT_ASK_REMINDERS,
  validateAskReminders,
  type AskNotifier,
  type AskRecord,
  type AskReminderSchedule,
} from '../../shared/contracts/asks.js';
import type { QuietHoursWindow } from '../../shared/contracts/quiet-hours.js';
import type { TaskStatus } from '../../core/task-status.js';
import { AskService, formatWaitDuration } from './ask-service.js';
import { AskStore } from './ask-store.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 09:00 local time: quiet hours are local wall-clock windows, so the tests build local dates. */
const START = new Date(2026, 10, 16, 9, 0, 0).getTime();

interface Harness {
  dir: string;
  store: AskStore;
  service: AskService;
  notifier: { sendAsk: ReturnType<typeof vi.fn>; finalizeAsk: ReturnType<typeof vi.fn>; sendAskReminder: ReturnType<typeof vi.fn> };
  clock: { now: number };
  settings: { schedule: AskReminderSchedule; quietHours: QuietHoursWindow[] };
  statuses: Map<string, TaskStatus>;
}

let h: Harness;
let messageIds = 100;

async function harness(dir?: string, clock = { now: START }): Promise<Harness> {
  const d = dir ?? await mkdtemp(join(tmpdir(), 'kookr-ask-reminders-'));
  const store = await AskStore.open(d);
  const notifier = {
    sendAsk: vi.fn(async () => ({ chatId: 42, messageId: messageIds++ })),
    finalizeAsk: vi.fn(async () => undefined),
    sendAskReminder: vi.fn(async () => ({ messageId: messageIds++ })),
  };
  const statuses = new Map<string, TaskStatus>(['t1', 't2', 't3', 't4'].map((t) => [t, 'running' as TaskStatus]));
  const settings = { schedule: { ...DEFAULT_ASK_REMINDERS }, quietHours: [] as QuietHoursWindow[] };
  const service = new AskService({
    store,
    getNotifier: () => notifier as unknown as AskNotifier,
    taskStatus: (id) => statuses.get(id),
    deliverToTask: vi.fn(async () => ({ ok: true })),
    reminderSettings: () => settings,
    now: () => clock.now,
  });
  return { dir: d, store, service, notifier, clock, settings, statuses };
}

async function ask(over: Partial<Parameters<AskService['create']>[0]> = {}): Promise<AskRecord> {
  const r = await h.service.create({ taskId: 't1', question: 'Ship it?', options: ['Yes', 'No'], timeoutSec: 24 * 60 * 60, ...over });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.ask;
}

/** Advance the fake clock to `until` (ms after START) in sweep-sized steps, sweeping each time. */
async function runUntil(until: number, step = 30_000): Promise<void> {
  while (h.clock.now < START + until) {
    h.clock.now = Math.min(h.clock.now + step, START + until);
    await h.service.sweepExpired();
    await h.service.sendDueReminders();
  }
}

/** When each reminder was sent, in minutes after START. */
const sentAtMinutes = (): number[] =>
  h.store.all().flatMap((a) => (a.reminders ?? []).map((r) => Math.round((r.at - START) / MIN))).sort((a, b) => a - b);

beforeEach(async () => { h = await harness(); });
afterEach(async () => { await h.service.stop(); await rm(h.dir, { recursive: true, force: true }); });

describe('ask reminders', () => {
  it('reminds a question open for 5 hours at 10 minutes, 1 hour and 5 hours, as a reply saying how long it waited', async () => {
    const a = await ask();
    await runUntil(5 * HOUR + 5 * MIN);
    expect(sentAtMinutes()).toEqual([10, 60, 300]);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(3);
    const [first] = h.notifier.sendAskReminder.mock.calls[0] as [AskRecord, string];
    expect(first.id).toBe(a.id);
    const texts = h.notifier.sendAskReminder.mock.calls.map((c) => c[1] as string);
    expect(texts[0]).toContain('asked 10 min ago, closes in 23 h 50 min');
    expect(texts[1]).toContain('asked 1 h ago, closes in 23 h');
    expect(texts[0]).toContain('Ship it?');
    expect(texts[0]).toContain('reply to this message with text');
    // Each sent reminder keeps its Telegram message id, so a reply to it can answer the question.
    expect(h.store.get(a.id)?.reminders?.every((r) => typeof r.messageId === 'number')).toBe(true);
  });

  it('keeps the schedule but stops saying that something waits once the task that asked has ended', async () => {
    await ask();
    await runUntil(15 * MIN);
    h.statuses.set('t1', 'completed');
    await runUntil(65 * MIN);
    h.statuses.delete('t1'); // deleted from the store: ended as well
    await runUntil(5 * HOUR + 5 * MIN);
    expect(sentAtMinutes()).toEqual([10, 60, 300]);
    const texts = h.notifier.sendAskReminder.mock.calls.map((c) => c[1] as string);
    expect(texts[0]).toContain('Still waiting for your answer');
    expect(texts[0]).not.toContain('has ended');
    for (const text of texts.slice(1)) {
      expect(text).not.toContain('Still waiting');
      expect(text).toContain('Question still open: asked');
      expect(text).toContain('The task that asked has ended. Your answer will be recorded, but not sent to an agent unless you reopen the task first.');
      expect(text).toContain('Ship it?');
    }
  });

  it("does not say that a task has ended for Kookr's own question, whose answer Kookr acts on", async () => {
    const r = await h.service.createSystem({ system: 'interrupted-tasks', question: 'Resume 2 tasks?', options: ['Resume', 'Leave stopped'], timeoutSec: 24 * 60 * 60 });
    expect(r.ok).toBe(true);
    await runUntil(15 * MIN);
    const text = h.notifier.sendAskReminder.mock.calls[0][1] as string;
    expect(text).toContain('Still waiting for your answer');
    expect(text).not.toContain('has ended');
  });

  it('sends nothing more once the question is answered in the dashboard', async () => {
    const a = await ask();
    await runUntil(15 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
    expect((await h.service.answerFromDashboard({ askId: a.id, optionIndex: 0 })).ok).toBe(true);
    await runUntil(6 * HOUR, 5 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more once the question is withdrawn', async () => {
    const a = await ask();
    await runUntil(15 * MIN);
    await h.service.cancel(a.id);
    await runUntil(6 * HOUR, 5 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
  });

  it('a default 30-minute question is reminded at 10 and 20 minutes, then nothing after it expires', async () => {
    await ask({ timeoutSec: 30 * 60 });
    await runUntil(3 * HOUR, MIN);
    expect(sentAtMinutes()).toEqual([10, 20]);
    expect(h.store.all()[0].reminders?.map((r) => r.kind)).toEqual([undefined, 'before_close']);
    expect(h.store.all()[0].state).toBe('expired');
  });

  it('holds reminders back during quiet hours and sends one when they end', async () => {
    h.settings.quietHours = [{ start: '09:05', end: '12:00' }];
    await ask();
    // 09:10 and 10:00 fall in the window: they are owed as one reminder at 12:00, then 14:00 follows.
    await runUntil(5 * HOUR + 30 * MIN);
    expect(sentAtMinutes()).toEqual([180, 300]);
  });

  it('does not repeat a reminder after a restart', async () => {
    await ask();
    await runUntil(11 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
    await h.service.stop();
    h = await harness(h.dir, h.clock);
    await runUntil(30 * MIN);
    expect(h.notifier.sendAskReminder).not.toHaveBeenCalled();
    await runUntil(61 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
    expect(sentAtMinutes()).toEqual([10, 60]);
  });

  it('an empty schedule switches reminders off, the reminder before closing included', async () => {
    h.settings.schedule = { afterMinutes: [], thenEveryMinutes: 240, beforeCloseMinutes: 10 };
    await ask({ timeoutSec: 30 * 60 });
    await runUntil(40 * MIN, MIN);
    expect(h.notifier.sendAskReminder).not.toHaveBeenCalled();
  });

  it('sends at most six reminders an hour for all questions together; the rest come later, one each', async () => {
    for (const taskId of ['t1', 't2', 't3', 't4']) {
      await ask({ taskId });
      await ask({ taskId, question: 'And this?' });
    }
    await runUntil(11 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(6);
    // The two held back are reminded once the hour has room, and not twice for the points they missed.
    await runUntil(75 * MIN);
    const perAsk = h.store.all().map((a) => a.reminders?.length ?? 0);
    expect(perAsk.reduce((s, n) => s + n, 0)).toBe(12);
    expect(Math.max(...perAsk)).toBeLessThanOrEqual(2);
    expect(perAsk.every((n) => n >= 1)).toBe(true);
  });

  it('a failed send is recorded and not retried until the next point of the schedule', async () => {
    h.notifier.sendAskReminder.mockRejectedValueOnce(new Error('network down'));
    const a = await ask();
    await runUntil(30 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
    expect(h.store.get(a.id)?.reminders).toEqual([{ at: START + 10 * MIN, failed: true }]);
    // Reminded at the next point of the schedule.
    await runUntil(61 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(2);
    expect(h.store.get(a.id)?.reminders?.[1]).toMatchObject({ at: START + 60 * MIN, messageId: expect.any(Number) });
  });

  it('reminders Telegram refused do not use up the hour: the other questions are still reminded (#4040)', async () => {
    for (const taskId of ['t1', 't2', 't3', 't4']) {
      await ask({ taskId });
      await ask({ taskId, question: 'And this?' });
    }
    for (let i = 0; i < ASK_REMINDER_LIMITS.maxPerHour; i++) h.notifier.sendAskReminder.mockRejectedValueOnce(new Error('network down'));
    // One sweep at 10 minutes: six refused, then the two left are sent in that same sweep.
    await runUntil(10 * MIN, 10 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(8);
    const reminders = h.store.all().map((a) => a.reminders ?? []);
    expect(reminders.filter((r) => r.length === 1 && r[0].failed === true)).toHaveLength(6);
    expect(reminders.filter((r) => r.length === 1 && r[0].messageId !== undefined && r[0].failed === undefined)).toHaveLength(2);

    // One sweep at 60 minutes, all eight due again: only the two sent at 10 minutes count against
    // the hour, so four more go out now. Counting the six refused ones would hold every one back.
    await runUntil(60 * MIN, 50 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(12);
  });

  it('deletes a reminder whose question closed while it was being sent', async () => {
    const deleteAskReminder = vi.fn(async () => undefined);
    (h.notifier as Record<string, unknown>).deleteAskReminder = deleteAskReminder;
    const a = await ask();
    h.notifier.sendAskReminder.mockImplementationOnce(async () => {
      await h.service.cancel(a.id);
      return { messageId: 555 };
    });
    await runUntil(11 * MIN);
    expect(deleteAskReminder).toHaveBeenCalledWith(expect.objectContaining({ id: a.id, state: 'cancelled' }), 555);
  });

  it('sends no reminder for a question closed while another question was being reminded in the same sweep', async () => {
    const first = await ask({ taskId: 't1' });
    const second = await ask({ taskId: 't2' });
    h.notifier.sendAskReminder.mockImplementationOnce(async () => {
      await h.service.cancel(second.id);
      return { messageId: 556 };
    });
    await runUntil(11 * MIN);
    expect(h.notifier.sendAskReminder).toHaveBeenCalledTimes(1);
    expect((h.notifier.sendAskReminder.mock.calls[0] as [AskRecord, string])[0].id).toBe(first.id);
    expect(h.store.get(second.id)?.reminders).toBeUndefined();
  });

  it('a text reply to a reminder answers the question', async () => {
    const a = await ask();
    await runUntil(11 * MIN);
    const reminderId = h.store.get(a.id)!.reminders![0].messageId!;
    expect(h.service.findByMessage(42, reminderId)?.id).toBe(a.id);
    const r = await h.service.answer({ askId: a.id, senderId: 7, chatId: 42, messageId: reminderId, text: 'go ahead' });
    expect(r.ok).toBe(true);
    expect(h.store.get(a.id)?.answer).toEqual({ kind: 'text', text: 'go ahead' });
  });

  it('sends nothing without the settings or a notifier that can remind', async () => {
    const plain = await harness();
    delete (plain.notifier as Partial<typeof plain.notifier>).sendAskReminder;
    const prev = h;
    h = plain;
    await ask();
    await runUntil(2 * HOUR, 5 * MIN);
    expect(h.store.all()[0].reminders).toBeUndefined();
    await plain.service.stop();
    await rm(plain.dir, { recursive: true, force: true });
    h = prev;
  });
});

describe('askReminderDue', () => {
  const created = START;
  const week = 7 * 24 * HOUR;

  it('caps a question open for a week at six reminders of the schedule plus one before it closes', () => {
    const a: Pick<AskRecord, 'createdAt' | 'expiresAt' | 'reminders'> = { createdAt: created, expiresAt: created + week, reminders: [] };
    for (let t = created; t < a.expiresAt; t += MIN) {
      const due = askReminderDue(a, DEFAULT_ASK_REMINDERS, t);
      if (due) a.reminders!.push({ at: t, ...(due === 'before_close' ? { kind: 'before_close' as const } : {}) });
    }
    expect(a.reminders!.map((r) => Math.round((r.at - created) / MIN))).toEqual([10, 60, 300, 540, 780, 1020, week / MIN - 10]);
  });

  it('does not count failed sends against the six reminders of the schedule, but counts one never confirmed (#4040)', () => {
    const at = (i: number) => created + (10 + i * 240) * MIN;
    const failed = Array.from({ length: ASK_REMINDER_LIMITS.maxPerQuestion }, (_, i) => ({ at: at(i), failed: true as const }));
    const sent = Array.from({ length: ASK_REMINDER_LIMITS.maxPerQuestion }, (_, i) => ({ at: at(i), messageId: i + 1 }));
    // No `messageId` and no `failed`: a send cut short by a restart. It may have reached the phone, so it counts.
    const unconfirmed = Array.from({ length: ASK_REMINDER_LIMITS.maxPerQuestion }, (_, i) => ({ at: at(i) }));
    const now = created + 2 * 24 * HOUR;
    const owed = (reminders: AskRecord['reminders']) => askReminderDue({ createdAt: created, expiresAt: created + week, reminders }, DEFAULT_ASK_REMINDERS, now);
    expect(owed(failed)).toBe('schedule');
    expect(owed(sent)).toBeUndefined();
    expect(owed(unconfirmed)).toBeUndefined();
  });

  it('keeps two reminders of the same question at least ten minutes apart', () => {
    // A 15-minute question: the reminder before closing (5 min) comes first; the 10-minute one is then too close.
    const a = { createdAt: created, expiresAt: created + 15 * MIN, reminders: [{ at: created + 5 * MIN, kind: 'before_close' as const }] };
    expect(askReminderDue(a, DEFAULT_ASK_REMINDERS, created + 10 * MIN)).toBeUndefined();
    expect(askReminderDue(a, DEFAULT_ASK_REMINDERS, created + 14 * MIN)).toBeUndefined();
  });

  it('owes a question shorter than the reminder before closing nothing at any time', () => {
    const a = { createdAt: created, expiresAt: created + 5 * MIN };
    for (let t = created; t < a.expiresAt; t += 15_000) expect(askReminderDue(a, DEFAULT_ASK_REMINDERS, t)).toBeUndefined();
  });

  it('owes no reminder before closing when one was sent after that point (the schedule was changed)', () => {
    const a = { createdAt: created, expiresAt: created + 2 * HOUR, reminders: [{ at: created + 115 * MIN }] };
    // The point before closing (110 min) passed before the last reminder: nothing is owed at 2 h - 1 min.
    expect(askReminderDue(a, { afterMinutes: [115], thenEveryMinutes: 0, beforeCloseMinutes: 10 }, created + 119 * MIN)).toBeUndefined();
  });

  it('owes nothing once the question has expired', () => {
    expect(askReminderDue({ createdAt: created, expiresAt: created + HOUR }, DEFAULT_ASK_REMINDERS, created + 2 * HOUR)).toBeUndefined();
  });
});

describe('validateAskReminders', () => {
  it('defaults to 10 minutes, 1 hour, then every 4 hours, and 10 minutes before closing', () => {
    expect(validateAskReminders(undefined)).toEqual({ schedule: { afterMinutes: [10, 60], thenEveryMinutes: 240, beforeCloseMinutes: 10 }, warnings: [] });
  });

  it('sorts and de-duplicates the schedule and accepts an empty one', () => {
    expect(validateAskReminders({ afterMinutes: [60, 5, 60] }).schedule.afterMinutes).toEqual([5, 60]);
    expect(validateAskReminders({ afterMinutes: [] }).schedule.afterMinutes).toEqual([]);
    expect(validateAskReminders({ afterMinutes: [10], thenEveryMinutes: 0, beforeCloseMinutes: 0 })).toEqual({
      schedule: { afterMinutes: [10], thenEveryMinutes: 0, beforeCloseMinutes: 0 }, warnings: [],
    });
  });

  it.each([
    ['not an object', 'every hour'],
    ['a repeat faster than 30 minutes', { thenEveryMinutes: 5 }],
    ['a fractional minute', { afterMinutes: [1.5] }],
    ['a negative value', { beforeCloseMinutes: -1 }],
  ])('falls back to the default with a warning for %s', (_name, raw) => {
    const r = validateAskReminders(raw);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.schedule).toEqual(DEFAULT_ASK_REMINDERS);
  });

  it('keeps the first six entries of a longer schedule', () => {
    const r = validateAskReminders({ afterMinutes: [1, 2, 3, 4, 5, 6, 7, 8] });
    expect(r.schedule.afterMinutes).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.warnings).toHaveLength(1);
  });
});

describe('formatWaitDuration', () => {
  it.each([
    [30_000, '1 min'],
    [10 * MIN, '10 min'],
    [HOUR, '1 h'],
    [HOUR + 5 * MIN, '1 h 5 min'],
    [24 * HOUR, '1 d'],
    [27 * HOUR + 10 * MIN, '1 d 3 h'],
  ])('%d ms reads %s', (ms, text) => {
    expect(formatWaitDuration(ms)).toBe(text);
  });
});
