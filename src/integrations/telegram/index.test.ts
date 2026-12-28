/**
 * End-to-end smoke test for the Telegram remote-chat integration.
 *
 * Uses an in-process fake Telegram HTTP server (see fake-telegram-server.ts)
 * so CI never hits the real api.telegram.org. Drives the full happy path:
 *
 *   message → rephrase → confirmation sent → callback "y" → launchTask called
 *
 * Plus several rejection paths (group chat, forwarded message, non-allowlisted
 * sender, /task bypass with no LLM).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmClient } from '../../core/llm-client.js';
import type { LaunchOpts, LaunchResult } from '../../shared/contracts/launch.js';
import type { TelegramHandle } from '../../shared/contracts/telegram.js';
import { startTelegramTrigger, type StartTelegramTriggerDeps } from './index.js';
import { startFakeTelegram, type FakeTelegramServer } from './fake-telegram-server.js';
import type { TelegramUpdate } from './api-client.js';
import { TranscriptionError, type TranscribeOpts } from './transcribe.js';
import { fixtureInbox, KOOKR_CWD, PLANTED_COMMAND, PLANTED_ERROR, PLANTED_TOKEN } from '../../../test/fixtures/operator-inbox.js';

function readAuditEvents(dataDir: string): Array<Record<string, unknown>> {
  try {
    const raw = readFileSync(join(dataDir, 'telegram', 'audit.jsonl'), 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function makeVoiceMessage(opts: {
  update_id: number;
  userId: number;
  voice: { file_id: string; duration: number; file_size?: number };
  chatType?: 'private' | 'group';
}): TelegramUpdate {
  return {
    update_id: opts.update_id,
    message: {
      message_id: opts.update_id,
      from: { id: opts.userId },
      chat: { id: opts.userId, type: opts.chatType ?? 'private' },
      voice: { file_unique_id: opts.voice.file_id, ...opts.voice },
    },
  };
}

function makeAudioMessage(opts: {
  update_id: number;
  userId: number;
  audio: { file_id: string; duration: number; file_size?: number; file_name?: string; mime_type?: string };
}): TelegramUpdate {
  return {
    update_id: opts.update_id,
    message: {
      message_id: opts.update_id,
      from: { id: opts.userId },
      chat: { id: opts.userId, type: 'private' },
      audio: { file_unique_id: opts.audio.file_id, ...opts.audio },
    },
  };
}

function makeVideoNoteMessage(opts: {
  update_id: number;
  userId: number;
  videoNote: { file_id: string; duration: number; file_size?: number };
}): TelegramUpdate {
  return {
    update_id: opts.update_id,
    message: {
      message_id: opts.update_id,
      from: { id: opts.userId },
      chat: { id: opts.userId, type: 'private' },
      video_note: { file_unique_id: opts.videoNote.file_id, ...opts.videoNote },
    },
  };
}

function makeDocumentMessage(opts: {
  update_id: number;
  userId: number;
  document: { file_id: string; file_size?: number; file_name?: string; mime_type?: string };
}): TelegramUpdate {
  return {
    update_id: opts.update_id,
    message: {
      message_id: opts.update_id,
      from: { id: opts.userId },
      chat: { id: opts.userId, type: 'private' },
      document: { file_unique_id: opts.document.file_id, ...opts.document },
    },
  };
}

function fakeLlm(response: string): LlmClient {
  return {
    provider: 'fake',
    model: 'fake-1',
    complete: vi.fn().mockResolvedValue(response),
  };
}

function makeMessage(opts: { update_id: number; userId: number; text: string; chatType?: 'private' | 'group'; forward?: boolean }): any {
  return {
    update_id: opts.update_id,
    message: {
      message_id: opts.update_id,
      from: { id: opts.userId },
      chat: { id: opts.userId, type: opts.chatType ?? 'private' },
      text: opts.text,
      ...(opts.forward ? { forward_origin: { type: 'user' } } : {}),
    },
  };
}

function makeCallback(opts: { update_id: number; userId: number; data: string; messageId: number }): any {
  return {
    update_id: opts.update_id,
    callback_query: {
      id: `cb-${opts.update_id}`,
      from: { id: opts.userId },
      data: opts.data,
      message: { message_id: opts.messageId, chat: { id: opts.userId, type: 'private' } },
    },
  };
}

const ALLOWED_USER_ID = 12345;
const PROJECT = { name: 'kookr', cwd: '/tmp/kookr-test' };

async function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

interface FakeWhisper {
  baseUrl: string;
  captured: Array<{ method: string; url: string; body: Buffer }>;
  stop(): Promise<void>;
}

async function startFakeWhisper(): Promise<FakeWhisper> {
  const captured: FakeWhisper['captured'] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      captured.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks),
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ text: '' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    captured,
    stop: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

// The deadline is generous on purpose: these waits poll real timers, sockets
// and files, and on a loaded host a 1 to 4 second deadline expired before the
// work was done. A wait returns as soon as its assertion holds, so a long
// deadline costs nothing when the code is healthy.
const WAIT_DEADLINE_MS = 10_000;

async function waitFor(assertion: () => void, timeoutMs = WAIT_DEADLINE_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await sleep(25);
    }
  }
  throw lastError;
}

function readStateOffset(dataDir: string): number {
  try {
    const raw = readFileSync(join(dataDir, 'telegram', 'state.json'), 'utf8');
    const parsed = JSON.parse(raw) as { offset?: number };
    return typeof parsed.offset === 'number' ? parsed.offset : 0;
  } catch {
    return 0;
  }
}

async function waitForAudit(
  dataDir: string,
  assertion: (events: Array<Record<string, unknown>>) => void,
  timeoutMs = WAIT_DEADLINE_MS,
): Promise<void> {
  await waitFor(() => assertion(readAuditEvents(dataDir)), timeoutMs);
}

async function waitForOffset(dataDir: string, minOffset: number, timeoutMs = WAIT_DEADLINE_MS): Promise<void> {
  await waitFor(() => expect(readStateOffset(dataDir)).toBeGreaterThanOrEqual(minOffset), timeoutMs);
}

describe('startTelegramTrigger — end-to-end with fake Telegram', () => {
  let tmp: string;
  let fake: FakeTelegramServer;
  let handle: TelegramHandle | null = null;
  let launchTaskMock: ReturnType<typeof vi.fn>;
  const originalUrl = process.env.KOOKR_TELEGRAM_API_URL;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'kookr-tg-test-'));
    fake = await startFakeTelegram();
    process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
    launchTaskMock = vi.fn(async (_opts: LaunchOpts) => ({
      task: { id: 't-test-123' },
      queued: false,
    } as unknown as LaunchResult));
  });

  afterEach(async () => {
    if (handle) { await handle.stop(); handle = null; }
    await fake.stop();
    if (originalUrl === undefined) delete process.env.KOOKR_TELEGRAM_API_URL;
    else process.env.KOOKR_TELEGRAM_API_URL = originalUrl;
    rmSync(tmp, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<StartTelegramTriggerDeps> = {}): StartTelegramTriggerDeps {
    return {
      token: 'test-token',
      allowedUserIds: new Set([ALLOWED_USER_ID]),
      allowedProjects: [PROJECT],
      dataDir: tmp,
      dryRun: false,
      dashboardBaseUrl: 'http://localhost:4800',
      launchTask: launchTaskMock,
      llmClient: fakeLlm(JSON.stringify({
        prompt: 'Investigate sweep button placement.',
        cwd: PROJECT.cwd,
        suggestedBranch: 'fix/sweep',
      })),
      ...overrides,
    };
  }

  it('bounds empty long-poll requests instead of busy-spinning', async () => {
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.getUpdates).toBeGreaterThan(0));
    await sleep(150);
    expect(fake.outbound.getUpdates).toBeLessThan(10);
  });

  it('sends a confirmation in response to a free-form message', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix sweep button' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1];
    expect(sent.chat_id).toBe(ALLOWED_USER_ID);
    expect(sent.text).toMatch(/Spawn this task/);
    expect((sent as any).reply_markup).toBeDefined();
  });

  // Regression for issue #572: Telegram caps callback_data at 64 bytes and
  // rejects the entire sendMessage with BUTTON_DATA_INVALID when exceeded.
  // The original 64-hex-char SHA-256 plus the ":y" / ":n" suffix was 66 bytes,
  // so the confirmation prompt never reached the user. This test asserts the
  // actual emitted callback_data byte length, not just regex shape, so any
  // future regression that re-lengthens the hash trips immediately.
  it('regression #572: callback_data stays within Telegram 64-byte limit (both :y and :n variants)', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'Implement kookr issue 565' })]);
    handle = await startTelegramTrigger(makeDeps({
      // Use a realistic rephraser output — a prompt long enough to flush out
      // the original off-by-2 (the bug isn't input-size dependent, but a
      // realistic spec keeps the test honest about what production emits).
      llmClient: fakeLlm(JSON.stringify({
        prompt: 'Implement the sub-task described in kookr issue 565: investigate the sweep button placement on the dashboard, propose a fix, and submit a PR with regression tests.',
        cwd: PROJECT.cwd,
        suggestedBranch: 'feat/issue-565-sweep-button-placement',
      })),
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const buttons = sent.reply_markup?.inline_keyboard?.[0] as Array<{ text: string; callback_data: string }>;
    expect(buttons).toBeDefined();
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeGreaterThanOrEqual(1);
    }
    // Spot-check the suffixes are still routable through handleCallback.
    expect(buttons[0].callback_data).toMatch(/:y$/);
    expect(buttons[1].callback_data).toMatch(/:n$/);
  });

  it('drops messages from non-allowlisted senders silently', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: 999, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_unauthorized')).toBe(true);
    });
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  it('drops group-chat messages', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it', chatType: 'group' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_non_private')).toBe(true);
    });
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  it('drops forwarded messages', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it', forward: true })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_forwarded')).toBe(true);
    });
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  it('full flow: message → confirmation → callback "y" → launchTask called', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));

    // Capture the inline-keyboard callback_data emitted in the confirmation message.
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    expect(cbData).toMatch(/^[0-9a-f]{32}:y$/);

    // Inject the callback as the next update.
    fake.queueUpdates([makeCallback({
      update_id: 2,
      userId: ALLOWED_USER_ID,
      data: cbData,
      messageId: sent.chat_id ?? 1, // anything; not asserted
    })]);
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());

    expect(launchTaskMock).toHaveBeenCalledTimes(1);
    const launchOpts = launchTaskMock.mock.calls[0][0] as LaunchOpts;
    expect(launchOpts.launchSource).toBe('remote-chat-telegram');
    expect(launchOpts.agentType).toBe('claude-code');
    expect(launchOpts.cwd).toBe(PROJECT.cwd);
    // The rephrased prompt — not the raw "fix it" — should reach launchTask.
    expect(launchOpts.prompt).toBe('Investigate sweep button placement.');
  });

  // Issue #4358: a user removed from the allowlist could still launch a task
  // from a confirmation persisted before the removal, because the check was
  // `from.id !== chatId && !allowed` and ran after consume().
  it('revoked user cannot launch from a persisted confirmation, and the confirmation is not consumed', async () => {
    const REVOKED = 222;
    fake.queueUpdates([makeMessage({ update_id: 1, userId: REVOKED, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps({ allowedUserIds: new Set([REVOKED]) }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    expect(cbData).toMatch(/^[0-9a-f]{32}:y$/);
    await handle.stop();

    // Restart with the user revoked; they click their own old button.
    handle = await startTelegramTrigger(makeDeps({ allowedUserIds: new Set([ALLOWED_USER_ID]) }));
    fake.queueUpdates([makeCallback({ update_id: 2, userId: REVOKED, data: cbData, messageId: 1 })]);
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.length).toBeGreaterThan(0));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_unauthorized')).toBe(true);
    });
    expect(launchTaskMock).not.toHaveBeenCalled();
    await handle.stop();

    // The confirmation must still be pending: once the user is allowed again,
    // the same button launches exactly one task.
    handle = await startTelegramTrigger(makeDeps({ allowedUserIds: new Set([REVOKED]) }));
    fake.queueUpdates([makeCallback({ update_id: 3, userId: REVOKED, data: cbData, messageId: 1 })]);
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalledTimes(1));
  });

  it('callback "n" cancels without spawning', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    const noData = cbData.replace(/:y$/, ':n');
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: noData, messageId: 1 })]);
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => /Cancelled/.test(e.text))).toBe(true));
    expect(launchTaskMock).not.toHaveBeenCalled();
  });

  it('expired callback gets explicit UX', async () => {
    handle = await startTelegramTrigger(makeDeps());
    // Inject a callback with no preceding spec write — pending file won't exist.
    fake.queueUpdates([makeCallback({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      data: 'a'.repeat(32) + ':y',
      messageId: 1,
    })]);
    await waitFor(() => {
      expect(fake.outbound.answerCallbackQuery.some((a) => /expired/.test(a.text ?? ''))).toBe(true);
    });
    expect(launchTaskMock).not.toHaveBeenCalled();
  });

  it('/task bypass works with no LLM client configured', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/task fix the sweep button' })]);
    handle = await startTelegramTrigger(makeDeps({ llmClient: null }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    expect(sent?.text).toMatch(/Spawn this task/);
    expect(sent?.text).toMatch(/agent: Claude Code/);
  });

  it('/task bypass accepts explicit --agent codex when remote Codex is enabled', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/task --agent codex fix the sweep button' })]);
    handle = await startTelegramTrigger(makeDeps({
      llmClient: null,
      allowCodexRemoteSpawn: true,
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    expect(sent.text).toMatch(/agent: Codex CLI/);

    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // State writes fsync (atomicWriteFile), so wait for the launch instead of a fixed sleep.
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());

    expect(launchTaskMock).toHaveBeenCalledTimes(1);
    expect((launchTaskMock.mock.calls[0][0] as LaunchOpts).agentType).toBe('codex-cli');
  });

  it('rejects explicit Codex selection when remote Codex is disabled', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/task --agent codex fix the sweep button' })]);
    handle = await startTelegramTrigger(makeDeps({ llmClient: null }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Codex remote launch is disabled/.test(m.text))).toBe(true));

    expect(launchTaskMock).not.toHaveBeenCalled();
  });

  it('/agent status reports the current default agent', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/agent status' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));

    expect(fake.outbound.sendMessage[0].text).toMatch(/Default agent: Claude Code/);
  });

  it('/tasks replies with active tasks and their blockers from the fake store', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/tasks' })]);
    handle = await startTelegramTrigger(makeDeps({
      fetchTasksSummary: async () => [
        { id: 'aaaaaaaa1111', name: 'Fix login', status: 'inProgress', cwd: PROJECT.cwd, stuckReason: 'permission_blocked' },
        { id: 'bbbbbbbb2222', name: 'Migrate db', status: 'inProgress', cwd: PROJECT.cwd, pendingSignal: { kind: 'completion-ready' } },
        { id: 'cccccccc3333', name: 'Done', status: 'completed', cwd: PROJECT.cwd },
        { id: 'dddddddd4444', name: 'Foreign project', status: 'inProgress', cwd: '/some/other/repo' },
      ],
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1];
    // Two active tasks in-scope; the completed one and the foreign-project one excluded.
    expect(sent.text).toContain('Active tasks (2):');
    expect(sent.text).toContain('aaaaaaaa');
    expect(sent.text).toContain('Fix login');
    expect(sent.text).toContain('blocked on permission');
    expect(sent.text).toContain('signal: completion-ready');
    expect(sent.text).not.toContain('Done');
    expect(sent.text).not.toContain('Foreign project');
    // The audit count reflects the active, in-scope rows shown — not all fetched rows.
    await waitFor(() =>
      expect(readAuditEvents(tmp).some((e) => e.kind === 'tasks_replied' && e.count === 2)).toBe(true),
    );
  });

  it('/brief replies with the operator inbox: enabled projects named, others counted, no command text', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/brief' })]);
    // The fixture's kookr project is the one enabled here; website is not.
    const inbox = fixtureInbox();
    const scoped = { ...inbox, items: inbox.items.map((item) => (item.cwd === KOOKR_CWD ? { ...item, cwd: PROJECT.cwd } : item)) };
    handle = await startTelegramTrigger(makeDeps({ llmClient: fakeLlm('not-json-at-all'), getOperatorInbox: () => scoped }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1];
    expect(sent.text.split('\n')[0]).toBe('5 waiting: 1 permission prompt, 1 question, 1 flagged task, 1 review, train halted');
    expect(sent.text).toContain('Release the build');
    expect(sent.text).toContain('Fix login redirect');
    expect(sent.text).not.toContain('Redesign settings page');
    expect(sent.text).toContain('And 2 in projects not enabled here.');
    expect(sent.text).not.toContain(PLANTED_COMMAND);
    expect(sent.text).not.toContain(PLANTED_ERROR);
    expect(sent.text).not.toContain(PLANTED_TOKEN);
    expect(launchTaskMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(readAuditEvents(tmp).some((e) => e.kind === 'brief_replied' && e.named === 3 && e.hidden === 2)).toBe(true),
    );
  });

  it('/brief from a sender not on the allowlist gets nothing', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: 999, text: '/brief' })]);
    const getOperatorInbox = vi.fn(() => fixtureInbox());
    handle = await startTelegramTrigger(makeDeps({ getOperatorInbox }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_unauthorized')).toBe(true);
    });
    expect(getOperatorInbox).not.toHaveBeenCalled();
    expect(fake.outbound.sendMessage.some((m) => m.text.includes('waiting'))).toBe(false);
  });

  it('/brief says so when the inbox cannot be read', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/brief' })]);
    handle = await startTelegramTrigger(makeDeps({ getOperatorInbox: () => { throw new Error('boom'); } }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    expect(fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1].text).toMatch(/Could not read what is waiting/);
    await waitFor(() =>
      expect(readAuditEvents(tmp).some((e) => e.kind === 'brief_query_failed' && e.sender === ALLOWED_USER_ID && e.err === 'Error: boom')).toBe(true),
    );
    expect(readAuditEvents(tmp).some((e) => e.kind === 'brief_replied')).toBe(false);
  });

  // The `/brief` dispatch in the message handler (issue #3994): the tests above
  // check the reply; these pin which messages reach it and that nothing else runs.
  describe('/brief dispatch', () => {
    /** The fixture inbox with its kookr project moved to the project enabled here. */
    function scopedInbox() {
      const inbox = fixtureInbox();
      return { ...inbox, items: inbox.items.map((item) => (item.cwd === KOOKR_CWD ? { ...item, cwd: PROJECT.cwd } : item)) };
    }

    it('answers /brief with one message and does not also read it as a task request', async () => {
      const llmClient = fakeLlm(JSON.stringify({ prompt: 'Investigate.', cwd: PROJECT.cwd }));
      const getOperatorInbox = vi.fn(() => scopedInbox());
      fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/brief' })]);
      handle = await startTelegramTrigger(makeDeps({ llmClient, getOperatorInbox, dashboardBaseUrl: 'https://kookr.example.test' }));
      await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
      await waitForOffset(tmp, 2);
      expect(getOperatorInbox).toHaveBeenCalledTimes(1);
      expect(fake.outbound.sendMessage).toHaveLength(1);
      const sent = fake.outbound.sendMessage[0];
      expect(sent.chat_id).toBe(ALLOWED_USER_ID);
      expect(sent.text.split('\n')[0]).toMatch(/^5 waiting:/);
      // A named item links to its task on the dashboard this trigger was given.
      expect(sent.text).toContain('https://kookr.example.test/?task=perm');
      expect(llmClient.complete).not.toHaveBeenCalled();
      expect(launchTaskMock).not.toHaveBeenCalled();
    });

    it('answers /brief addressed to the bot by name', async () => {
      const getOperatorInbox = vi.fn(() => scopedInbox());
      fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/brief@kookr_core_bot' })]);
      handle = await startTelegramTrigger(makeDeps({ getOperatorInbox }));
      await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
      expect(getOperatorInbox).toHaveBeenCalledTimes(1);
      expect(fake.outbound.sendMessage[0].text.split('\n')[0]).toMatch(/^5 waiting:/);
    });

    it('does not read the inbox for a message that only starts with /brief', async () => {
      const getOperatorInbox = vi.fn(() => scopedInbox());
      fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/briefing' })]);
      handle = await startTelegramTrigger(makeDeps({ getOperatorInbox }));
      await waitForOffset(tmp, 2);
      expect(getOperatorInbox).not.toHaveBeenCalled();
      expect(fake.outbound.sendMessage.some((m) => /waiting/.test(m.text))).toBe(false);
    });

    it('says /brief is not available when the server gave no inbox reader', async () => {
      const llmClient = fakeLlm(JSON.stringify({ prompt: 'Investigate.', cwd: PROJECT.cwd }));
      fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/brief' })]);
      handle = await startTelegramTrigger(makeDeps({ llmClient }));
      await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
      await waitForOffset(tmp, 2);
      expect(fake.outbound.sendMessage).toHaveLength(1);
      expect(fake.outbound.sendMessage[0].text).toBe('/brief is not available on this server.');
      expect(llmClient.complete).not.toHaveBeenCalled();
      expect(readAuditEvents(tmp).some((e) => e.kind === 'brief_query_failed' || e.kind === 'brief_replied')).toBe(false);
    });
  });

  it('/tasks replies with an error message when the task query fails', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/tasks' })]);
    handle = await startTelegramTrigger(makeDeps({
      fetchTasksSummary: async () => { throw new Error('boom'); },
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1];
    expect(sent.text).toMatch(/Could not read task state/);
    // The error branch must not fall through to a misleading "No active tasks."
    expect(sent.text).not.toContain('No active tasks');
    await waitFor(() =>
      expect(readAuditEvents(tmp).some((e) => e.kind === 'tasks_query_failed' && e.err === 'Error: boom')).toBe(true),
    );
  });

  it('/agent codex persists the default and future tasks use Codex when enabled', async () => {
    fake.queueUpdates([
      makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/agent codex' }),
      makeMessage({ update_id: 2, userId: ALLOWED_USER_ID, text: 'fix sweep button' }),
    ]);
    handle = await startTelegramTrigger(makeDeps({
      allowCodexRemoteSpawn: true,
      llmClient: fakeLlm(JSON.stringify({
        prompt: 'Investigate sweep button placement.',
        cwd: PROJECT.cwd,
      })),
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    expect(fake.outbound.sendMessage.some((m) => /Default agent set to Codex CLI/.test(m.text))).toBe(true);
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    expect(sent.text).toMatch(/agent: Codex CLI/);

    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 3, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // State writes fsync (atomicWriteFile), so wait for the launch instead of a fixed sleep.
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());

    expect(launchTaskMock).toHaveBeenCalledTimes(1);
    expect((launchTaskMock.mock.calls[0][0] as LaunchOpts).agentType).toBe('codex-cli');

    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'agent_default_changed' && e.agentType === 'codex-cli')).toBe(true);
      expect(events.some((e) => e.kind === 'agent_resolved' && e.agentType === 'codex-cli' && e.source === 'default')).toBe(true);
    });
  });

  it('/agent claude switches the default back to Claude Code', async () => {
    fake.queueUpdates([
      makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/agent codex' }),
      makeMessage({ update_id: 2, userId: ALLOWED_USER_ID, text: '/agent claude' }),
      makeMessage({ update_id: 3, userId: ALLOWED_USER_ID, text: '/agent status' }),
    ]);
    handle = await startTelegramTrigger(makeDeps({ allowCodexRemoteSpawn: true }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThanOrEqual(3));

    expect(fake.outbound.sendMessage.some((m) => /Default agent set to Claude Code/.test(m.text))).toBe(true);
    expect(fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1].text).toMatch(/Default agent: Claude Code/);
  });

  it('/agent codex is blocked when remote Codex is disabled', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: '/agent codex' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));

    expect(fake.outbound.sendMessage[0].text).toMatch(/Codex remote launch is disabled/);
  });

  it('voice transcription can select Codex through structured rephrase metadata', async () => {
    const oggBytes = Buffer.from('OggS-FAKE-VOICE-CODEX');
    fake.registerFile('voice-codex-fid', 'voice/codex.oga', oggBytes);
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'voice-codex-fid', duration: 4, file_size: oggBytes.length },
    })]);

    handle = await startTelegramTrigger(makeDeps({
      allowCodexRemoteSpawn: true,
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: vi.fn(async () => 'use codex to fix the sweep button'),
      llmClient: fakeLlm(JSON.stringify({
        prompt: 'Fix the sweep button.',
        cwd: PROJECT.cwd,
        agentType: 'codex-cli',
      })),
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    expect(sent.text).toMatch(/agent: Codex CLI/);
  });

  it('dry-run mode: callback "y" does NOT call launchTask', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps({ dryRun: true }));
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // The dry-run reply should appear (either as edit or callback answer).
    await waitFor(() => {
      const allText = [
        ...fake.outbound.editMessageText.map((e) => e.text),
        ...fake.outbound.answerCallbackQuery.map((a) => a.text ?? ''),
      ].join(' ');
      expect(allText).toMatch(/DRY-RUN/);
    });
    expect(launchTaskMock).not.toHaveBeenCalled();
  });

  it('block-alert (R16) sends a Telegram message for a remote-spawned task', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // State writes fsync (atomicWriteFile), so wait for the launch instead of a fixed sleep.
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());
    // The launch was real (not dry-run); the integration should have recorded
    // the (taskId → chatId) mapping. Now fire a permission-blocked event.
    handle!.onPermissionBlocked('t-test-123', 'Bash(git push origin feat-x)');
    await waitFor(() => {
      const alertMessages = fake.outbound.sendMessage.filter((m) => /blocked/.test(m.text));
      expect(alertMessages.length).toBeGreaterThan(0);
      expect(alertMessages[0].text).toMatch(/Bash/);
      // Round-3 reviewer follow-up: explicitly assert routing went to the originating
      // chat. A mis-keyed origin map would otherwise pass this test silently.
      expect(alertMessages[0].chat_id).toBe(ALLOWED_USER_ID);
    });
  });

  it('block-alert (R16) redacts credential-shaped prompts before sending', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // State writes fsync (atomicWriteFile), so wait for the launch instead of a fixed sleep.
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());
    // Credential-shaped prompt — the integration must replace the body with the redaction sentinel.
    handle!.onPermissionBlocked('t-test-123', 'Bash(curl "https://example.invalid/?api_key=fake-test-value")');
    await waitFor(() => {
      const alertMessages = fake.outbound.sendMessage.filter((m) => /blocked/.test(m.text));
      expect(alertMessages.length).toBeGreaterThan(0);
      expect(alertMessages[0].text).toMatch(/redacted/);
      expect(alertMessages[0].text).not.toMatch(/fake-test-value/);
    });
  });

  it('block-alert (R16) silently skips for non-remote tasks', async () => {
    handle = await startTelegramTrigger(makeDeps());
    // Fire a permission-blocked event for a task we never spawned.
    handle.onPermissionBlocked('t-not-remote', 'something');
    await sleep(50);
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  it('task outcome sends a Telegram message for a remote-spawned task', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    await waitFor(() => expect(fake.outbound.editMessageText.some((m) => /Spawned: t-test-123/.test(m.text))).toBe(true));
    // Wait until origin persistence + callback audit settle before firing the outcome.
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'spawned' && e.taskId === 't-test-123')).toBe(true);
    });

    await handle!.onTaskOutcome('t-test-123', { kind: 'completed' });
    await waitFor(() => {
      const outcomeMessages = fake.outbound.sendMessage.filter((m) => /Task t-test-123 completed/.test(m.text));
      expect(outcomeMessages).toHaveLength(1);
      expect(outcomeMessages[0].chat_id).toBe(ALLOWED_USER_ID);
      expect(outcomeMessages[0].text).toMatch(/http:\/\/localhost:4800\/\?task=t-test-123/);
    });
  });

  it('task outcome formats failed messages for remote-spawned tasks', async () => {
    launchTaskMock.mockImplementation(async (_opts: LaunchOpts) => ({
      task: { id: 't-failed-123' },
      queued: false,
    } as unknown as LaunchResult));
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    await waitFor(() => expect(fake.outbound.editMessageText.some((m) => /Spawned: t-failed-123/.test(m.text))).toBe(true));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'spawned' && e.taskId === 't-failed-123')).toBe(true);
    });

    await handle!.onTaskOutcome('t-failed-123', { kind: 'failed' });
    await waitFor(() => {
      expect(fake.outbound.sendMessage.some((m) => m.chat_id === ALLOWED_USER_ID && /Task t-failed-123 failed/.test(m.text))).toBe(true);
    });
  });

  it('task outcome formats cancelled messages for remote-spawned tasks', async () => {
    launchTaskMock.mockImplementation(async (_opts: LaunchOpts) => ({
      task: { id: 't-cancelled-123' },
      queued: false,
    } as unknown as LaunchResult));
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    await waitFor(() => expect(fake.outbound.editMessageText.some((m) => /Spawned: t-cancelled-123/.test(m.text))).toBe(true));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'spawned' && e.taskId === 't-cancelled-123')).toBe(true);
    });

    await handle!.onTaskOutcome('t-cancelled-123', { kind: 'cancelled' });
    await waitFor(() => {
      expect(fake.outbound.sendMessage.some((m) => m.chat_id === ALLOWED_USER_ID && /Task t-cancelled-123 was cancelled/.test(m.text))).toBe(true);
    });
  });

  it('task outcome redacts completion-ready notes and dedupes later terminal outcomes', async () => {
    fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: 'fix it' })]);
    handle = await startTelegramTrigger(makeDeps());
    await waitFor(() => expect(fake.outbound.sendMessage.length).toBeGreaterThan(0));
    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    const cbData = sent.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
    fake.queueUpdates([makeCallback({ update_id: 2, userId: ALLOWED_USER_ID, data: cbData, messageId: 1 })]);
    // State writes fsync (atomicWriteFile), so wait for the launch instead of a fixed sleep.
    await waitFor(() => expect(launchTaskMock).toHaveBeenCalled());

    await handle!.onTaskOutcome('t-test-123', {
      kind: 'completion_ready',
      note: 'opened PR with api_key=fake-test-value',
    });
    await waitFor(() => {
      const readyMessages = fake.outbound.sendMessage.filter((m) => /ready for completion/.test(m.text));
      expect(readyMessages).toHaveLength(1);
      expect(readyMessages[0].text).toMatch(/redacted/);
      expect(readyMessages[0].text).not.toMatch(/fake-test-value/);
    });

    await handle!.onTaskOutcome('t-test-123', { kind: 'completed' });
    // onTaskOutcome is awaited; origin was already deleted on the first call, so
    // the second call returned synchronously without queuing a send.
    expect(fake.outbound.sendMessage.filter((m) => /completed/.test(m.text))).toHaveLength(0);
  });

  it('task outcome silently skips for non-remote tasks', async () => {
    handle = await startTelegramTrigger(makeDeps());
    await handle.onTaskOutcome('t-not-remote', { kind: 'completed' });
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Telegram audio-message handling — issues #574 and #585.
  // -------------------------------------------------------------------------

  it('warms up whisper at startup when audio transcription is enabled', async () => {
    const whisper = await startFakeWhisper();
    try {
      handle = await startTelegramTrigger(makeDeps({ whisperUrl: whisper.baseUrl }));
      await waitFor(() => {
        expect(readAuditEvents(tmp).some((e) => e.kind === 'voice_warmup' && typeof e.okMs === 'number')).toBe(true);
      });

      expect(whisper.captured).toHaveLength(1);
      expect(whisper.captured[0].method).toBe('POST');
      expect(whisper.captured[0].url).toBe('/v1/audio/transcriptions');
    } finally {
      await whisper.stop();
    }
  });

  it('voice happy path: getFile → downloadFile → transcribe → confirmation_pending', async () => {
    const oggBytes = Buffer.from('OggS-FAKE-VOICE-PAYLOAD');
    fake.registerFile('voice-fid-1', 'voice/AQADxYxk.oga', oggBytes);
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'voice-fid-1', duration: 4, file_size: oggBytes.length },
    })]);

    const transcribeSpy = vi.fn(async (buf: Buffer, opts: TranscribeOpts) => {
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.equals(oggBytes)).toBe(true);
      expect(opts.capture).toEqual({ durationSeconds: 4, kind: 'voice' });
      return 'fix the sweep button';
    });

    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535', // never hit — transcribe is stubbed
      transcribeVoice: transcribeSpy,
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(fake.outbound.getFile).toContainEqual({ file_id: 'voice-fid-1' });
    expect(fake.outbound.downloadFile).toContainEqual({ filePath: 'voice/AQADxYxk.oga' });

    await waitForAudit(tmp, (events) => {
      const orderedSubset = events.filter((e) => e.kind === 'audio_received' || e.kind === 'transcribed' || e.kind === 'confirmation_pending');
      expect(orderedSubset.slice(0, 3).map((e) => e.kind)).toEqual(['audio_received', 'transcribed', 'confirmation_pending']);
      expect(orderedSubset[0]).toMatchObject({ kind: 'audio_received', source: 'voice', durationSec: 4 });
    });

    const sent = fake.outbound.sendMessage[fake.outbound.sendMessage.length - 1] as any;
    expect(sent.text).toMatch(/Spawn this task/);
  });

  it('audio upload happy path: m.audio transcribes through the confirmation flow', async () => {
    const mp3Bytes = Buffer.from('ID3-FAKE-MP3-PAYLOAD');
    fake.registerFile('audio-fid-1', 'audio/uploaded-track.mp3', mp3Bytes);
    fake.queueUpdates([makeAudioMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      audio: {
        file_id: 'audio-fid-1',
        duration: 8,
        file_size: mp3Bytes.length,
        file_name: 'uploaded-track.mp3',
        mime_type: 'audio/mpeg',
      },
    })]);

    const transcribeSpy = vi.fn(async (buf: Buffer, opts: TranscribeOpts) => {
      expect(buf.equals(mp3Bytes)).toBe(true);
      expect(opts.filename).toBe('uploaded-track.mp3');
      expect(opts.mimeType).toBe('audio/mpeg');
      expect(opts.capture).toEqual({ durationSeconds: 8, kind: 'audio' });
      return 'fix the sweep button';
    });

    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(fake.outbound.getFile).toContainEqual({ file_id: 'audio-fid-1' });
    expect(fake.outbound.downloadFile).toContainEqual({ filePath: 'audio/uploaded-track.mp3' });
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'audio_received' && e.source === 'audio' && e.durationSec === 8)).toBe(true);
      expect(events.some((e) => e.kind === 'transcribed' && e.source === 'audio')).toBe(true);
    });
  });

  it('video note happy path: m.video_note transcribes the mp4 audio track', async () => {
    const mp4Bytes = Buffer.from('FAKE-MP4-VIDEO-NOTE-WITH-AUDIO');
    fake.registerFile('video-note-fid-1', 'video_notes/circle.mp4', mp4Bytes);
    fake.queueUpdates([makeVideoNoteMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      videoNote: { file_id: 'video-note-fid-1', duration: 5, file_size: mp4Bytes.length },
    })]);

    const transcribeSpy = vi.fn(async (buf: Buffer, opts: TranscribeOpts) => {
      expect(buf.equals(mp4Bytes)).toBe(true);
      expect(opts.filename).toBe('circle.mp4');
      expect(opts.mimeType).toBe('video/mp4');
      expect(opts.capture).toEqual({ durationSeconds: 5, kind: 'video_note' });
      return 'fix the sweep button';
    });

    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'audio_received' && e.source === 'video_note' && e.durationSec === 5)).toBe(true);
      expect(events.some((e) => e.kind === 'transcribed' && e.source === 'video_note')).toBe(true);
    });
  });

  it('audio document happy path: m.document with audio mime transcribes', async () => {
    const flacBytes = Buffer.from('fLaC-FAKE-PAYLOAD');
    fake.registerFile('doc-audio-fid-1', 'documents/sample.flac', flacBytes);
    fake.queueUpdates([makeDocumentMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      document: {
        file_id: 'doc-audio-fid-1',
        file_size: flacBytes.length,
        file_name: 'sample.flac',
        mime_type: 'audio/flac',
      },
    })]);

    const transcribeSpy = vi.fn(async (buf: Buffer, opts: TranscribeOpts) => {
      expect(buf.equals(flacBytes)).toBe(true);
      expect(opts.filename).toBe('sample.flac');
      expect(opts.mimeType).toBe('audio/flac');
      expect(opts.capture).toEqual({ durationSeconds: undefined, kind: 'document' });
      return 'fix the sweep button';
    });

    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Spawn this task/.test(m.text))).toBe(true));

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'audio_received' && e.source === 'document' && e.durationSec === undefined)).toBe(true);
      expect(events.some((e) => e.kind === 'transcribed' && e.source === 'document')).toBe(true);
    });
  });

  it('non-audio document still drops as non-text without fetching or transcribing', async () => {
    fake.queueUpdates([makeDocumentMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      document: {
        file_id: 'doc-pdf-fid-1',
        file_size: 1024,
        file_name: 'notes.pdf',
        mime_type: 'application/pdf',
      },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_non_text')).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toHaveLength(0);
  });

  it('voice too long: emits dropped_audio_too_long and a polite reply, no transcription', async () => {
    fake.registerFile('voice-fid-long', 'voice/x.oga', Buffer.from('x'));
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'voice-fid-long', duration: 999 },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_too_long' && e.source === 'voice')).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /too long/i.test(m.text))).toBe(true));
  });

  it('audio upload too long: emits dropped_audio_too_long before getFile', async () => {
    fake.queueUpdates([makeAudioMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      audio: { file_id: 'audio-fid-long', duration: 999, file_size: 1234 },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_too_long' && e.source === 'audio' && e.durationSec === 999)).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toHaveLength(0);
  });

  it('audio document too large: emits dropped_audio_too_large before getFile', async () => {
    fake.queueUpdates([makeDocumentMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      document: {
        file_id: 'doc-audio-huge',
        file_size: 26 * 1024 * 1024,
        file_name: 'huge.m4a',
        mime_type: 'audio/mp4',
      },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_too_large' && e.source === 'document')).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toHaveLength(0);
  });

  it('audio document with no duration uses a size heuristic for likely-too-long files before getFile', async () => {
    fake.queueUpdates([makeDocumentMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      document: {
        file_id: 'doc-audio-likely-long',
        file_size: 13 * 1024 * 1024,
        file_name: 'likely-long.m4a',
        mime_type: 'audio/mp4',
      },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) =>
        e.kind === 'dropped_audio_too_long' &&
        e.source === 'document' &&
        e.estimatedFromBytes === true,
      )).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toHaveLength(0);
  });

  it('getFile file_size is checked before download when message metadata omits size', async () => {
    fake.registerFile('audio-fid-getfile-large', 'audio/large.mp3', Buffer.from('not-downloaded'), 26 * 1024 * 1024);
    fake.queueUpdates([makeAudioMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      audio: { file_id: 'audio-fid-getfile-large', duration: 5, mime_type: 'audio/mpeg' },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_too_large' && e.source === 'audio')).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toContainEqual({ file_id: 'audio-fid-getfile-large' });
    expect(fake.outbound.downloadFile).toHaveLength(0);
  });

  it('downloaded payload size guard drops before transcribe when size metadata is absent', async () => {
    const tooLarge = Buffer.alloc(26 * 1024 * 1024, 1);
    fake.registerFile('audio-fid-downloaded-large', 'audio/downloaded-large.mp3', tooLarge, null);
    fake.queueUpdates([makeAudioMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      audio: { file_id: 'audio-fid-downloaded-large', duration: 5, mime_type: 'audio/mpeg' },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_too_large' && e.source === 'audio')).toBe(true);
    });

    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.downloadFile).toContainEqual({ filePath: 'audio/downloaded-large.mp3' });
  });

  it('getFile failure path: emits transcription_failed without audio_received', async () => {
    // file_id is NOT registered, so the fake server returns `ok: false`
    // → api.getFile rejects → catch path runs BEFORE audio_received fires.
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'unknown-fid', duration: 3 },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      // Critical: audio_received must NOT appear because the download never happened.
      expect(events.some((e) => e.kind === 'audio_received')).toBe(false);
      expect(events.some((e) => e.kind === 'transcription_failed')).toBe(true);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Transcription failed/i.test(m.text))).toBe(true));
  });

  it('whisper rejection: emits transcription_failed and a polite reply', async () => {
    const oggBytes = Buffer.from('xx');
    fake.registerFile('voice-fid-fail', 'voice/y.oga', oggBytes);
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'voice-fid-fail', duration: 3 },
    })]);

    const transcribeSpy = vi.fn(async () => { throw new Error('whisper exploded'); });
    handle = await startTelegramTrigger(makeDeps({
      whisperUrl: 'http://127.0.0.1:65535',
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'transcription_failed')).toBe(true);
    });
    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /Transcription failed/i.test(m.text))).toBe(true));
  });

  // Issue #577: classify the underlying error so the user knows whether to
  // retry, re-record, or give up. Audit kind stays `transcription_failed` for
  // every branch — only the user-facing reply differs.
  describe('voice error classification (#577)', () => {
    type Branch = {
      name: string;
      err: unknown;
      replyMatches: RegExp;
    };

    const branches: Branch[] = [
      {
        name: 'unreachable: TranscriptionError(null) wrapping ECONNREFUSED',
        err: new TranscriptionError(null, 'whisper request failed: TypeError: fetch failed: connect ECONNREFUSED 127.0.0.1:8010'),
        replyMatches: /server unreachable/i,
      },
      {
        name: 'unreachable: TranscriptionError(null) from abort timeout',
        err: new TranscriptionError(null, 'whisper request aborted after 30000ms'),
        replyMatches: /server unreachable/i,
      },
      {
        name: 'payload-rejected: TranscriptionError(415) — whisper refused the OGG',
        err: new TranscriptionError(415, 'whisper 415: Unsupported Media Type'),
        replyMatches: /re-record or type/i,
      },
      {
        name: 'server-error: TranscriptionError(503) — whisper down behind a load balancer',
        err: new TranscriptionError(503, 'whisper 503: Service Unavailable'),
        replyMatches: /server error/i,
      },
      {
        name: 'server-error: 200 OK with non-JSON body',
        err: new TranscriptionError(200, 'whisper returned non-JSON body: SyntaxError: Unexpected token < in JSON'),
        replyMatches: /server error/i,
      },
      {
        name: 'fallback: unrelated Error from the catch path',
        err: new Error('some unforeseen voice-pipeline failure'),
        replyMatches: /^Transcription failed\. Please type\.$/,
      },
      {
        name: 'no-false-positive: HTTP 500 body containing "ECONNREFUSED" still classified as server-error',
        err: new TranscriptionError(500, 'whisper 500: backend trace mentioned ECONNREFUSED 10.0.0.5:9000 but this is a 5xx, not a transport failure'),
        replyMatches: /server error/i,
      },
    ];

    for (const b of branches) {
      it(b.name, async () => {
        fake.registerFile('voice-fid-cls', 'voice/cls.oga', Buffer.from('xx'));
        fake.queueUpdates([makeVoiceMessage({
          update_id: 1,
          userId: ALLOWED_USER_ID,
          voice: { file_id: 'voice-fid-cls', duration: 3 },
        })]);
        const transcribeSpy = vi.fn(async () => { throw b.err; });
        handle = await startTelegramTrigger(makeDeps({
          whisperUrl: 'http://127.0.0.1:65535',
          transcribeVoice: transcribeSpy,
        }));
        await waitForAudit(tmp, (events) => {
          // Audit taxonomy stays unchanged regardless of branch (#577 acceptance criterion).
          const failures = events.filter((e) => e.kind === 'transcription_failed');
          expect(failures).toHaveLength(1);
          // The audit still carries the raw error string so postmortems work.
          expect(typeof failures[0].err).toBe('string');
          expect((failures[0].err as string).length).toBeGreaterThan(0);
        });
        expect(transcribeSpy).toHaveBeenCalledTimes(1);
        // User-facing reply matches the branch under test.
        await waitFor(() => expect(fake.outbound.sendMessage.some((m) => b.replyMatches.test(m.text))).toBe(true));
      });
    }
  });

  it('whisper URL unset: emits dropped_audio_disabled and a polite reply', async () => {
    fake.registerFile('voice-fid-off', 'voice/z.oga', Buffer.from('xx'));
    fake.queueUpdates([makeVoiceMessage({
      update_id: 1,
      userId: ALLOWED_USER_ID,
      voice: { file_id: 'voice-fid-off', duration: 3 },
    })]);

    const transcribeSpy = vi.fn(async () => 'should not be called');
    handle = await startTelegramTrigger(makeDeps({
      // no whisperUrl
      transcribeVoice: transcribeSpy,
    }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_audio_disabled' && e.source === 'voice')).toBe(true);
      expect(events.some((e) => e.kind === 'dropped_non_text')).toBe(false);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(fake.outbound.getFile).toHaveLength(0);
    await waitFor(() => expect(fake.outbound.sendMessage.some((m) => /not supported/i.test(m.text))).toBe(true));
  });

  // -------------------------------------------------------------------------
  // /start and /help — issue #583. Without this branch these fall through to
  // the rephrase path and produce a cryptic schema-validation error.
  // -------------------------------------------------------------------------
  describe('/start and /help (#583)', () => {
    for (const variant of ['/start', '/help', '/start@kookr_core_bot', '/help@kookr_core_bot']) {
      it(`${variant} replies with help text and audits help_replied`, async () => {
        fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: variant })]);
        // Provide an LLM client that would fail validation if the branch leaked
        // into the rephrase path — so a regression here surfaces as a wrong reply.
        handle = await startTelegramTrigger(makeDeps({
          llmClient: fakeLlm('not-json-at-all'),
        }));
        await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));

        expect(launchTaskMock).not.toHaveBeenCalled();
        const sent = fake.outbound.sendMessage;
        expect(sent).toHaveLength(1);
        expect(sent[0].chat_id).toBe(ALLOWED_USER_ID);
        expect(sent[0].text).toMatch(/Kookr remote-chat trigger/);
        expect(sent[0].text).toMatch(/Available projects/);
        expect(sent[0].text).toMatch(new RegExp(PROJECT.name));
        expect(sent[0].text).toContain('/brief');
        // No inline keyboard — this is a plain text reply, not a confirmation.
        expect((sent[0] as any).reply_markup).toBeUndefined();

        await waitForAudit(tmp, (events) => {
          const kinds = events.map((e) => e.kind);
          const idxRecv = kinds.indexOf('message_received');
          const idxHelp = kinds.indexOf('help_replied');
          expect(idxRecv).toBeGreaterThanOrEqual(0);
          expect(idxHelp).toBeGreaterThan(idxRecv);
          expect(kinds).not.toContain('rephrase_failed');
          expect(kinds).not.toContain('rephrased');
        });
      });
    }

    it('unauthorized sender sending /start is dropped — no help leak', async () => {
      fake.queueUpdates([makeMessage({ update_id: 1, userId: 999, text: '/start' })]);
      handle = await startTelegramTrigger(makeDeps());
      await waitForAudit(tmp, (events) => {
        const kinds = events.map((e) => e.kind);
        expect(kinds).toContain('dropped_unauthorized');
        expect(kinds).not.toContain('help_replied');
      });
      expect(fake.outbound.sendMessage).toHaveLength(0);
    });

    for (const variant of ['/helpme please', '/startup']) {
      it(`prefix-collision ${variant} does not match — message routes to rephrase path`, async () => {
        fake.queueUpdates([makeMessage({ update_id: 1, userId: ALLOWED_USER_ID, text: variant })]);
        // Bad LLM output forces rephrase_failed — proves the message reached
        // the rephrase branch (i.e. the help branch did NOT swallow it) rather
        // than being dropped for some unrelated reason.
        handle = await startTelegramTrigger(makeDeps({
          llmClient: fakeLlm('not-json-at-all'),
        }));

        await waitForAudit(tmp, (events) => {
          const kinds = events.map((e) => e.kind);
          expect(kinds).not.toContain('help_replied');
          expect(kinds).toContain('rephrase_failed');
        });
      });
    }
  });
});

describe('startTelegramTrigger — answer-a-task reply loop (buttons + reply routing)', () => {
  const USER = 97531;
  const PROJECT_R = { name: 'kookr', cwd: '/tmp/kookr-reply-test' };
  let tmp: string;
  let fake: FakeTelegramServer;
  let handle: TelegramHandle | null = null;
  const originalUrl = process.env.KOOKR_TELEGRAM_API_URL;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'kookr-tg-reply-'));
    fake = await startFakeTelegram();
    process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
  });
  afterEach(async () => {
    if (handle) { await handle.stop(); handle = null; }
    await fake.stop();
    if (originalUrl === undefined) delete process.env.KOOKR_TELEGRAM_API_URL;
    else process.env.KOOKR_TELEGRAM_API_URL = originalUrl;
    rmSync(tmp, { recursive: true, force: true });
  });

  function deps(over: Partial<StartTelegramTriggerDeps> = {}): StartTelegramTriggerDeps {
    return {
      token: 'test-token',
      allowedUserIds: new Set([USER]),
      allowedProjects: [PROJECT_R],
      dataDir: tmp,
      dryRun: false,
      dashboardBaseUrl: 'http://localhost:4800',
      launchTask: vi.fn(async () => ({ task: { id: 't' }, queued: false } as unknown as LaunchResult)),
      llmClient: null,
      replyToTask: vi.fn(async () => ({ ok: true })),
      approveTaskPermission: vi.fn(async () => ({ ok: true })),
      ...over,
    };
  }
  function cb(data: string, update_id = 1): any {
    return {
      update_id,
      callback_query: { id: `cb-${update_id}`, from: { id: USER }, data, message: { message_id: 50, chat: { id: USER, type: 'private' } } },
    };
  }

  it('routes an Approve button (with prompt id) to approveTaskPermission', async () => {
    const approveTaskPermission = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([cb('approve:task-xyz:abc123def456')]);
    handle = await startTelegramTrigger(deps({ approveTaskPermission }));
    await waitFor(() => expect(approveTaskPermission).toHaveBeenCalledWith('task-xyz', 'abc123def456', USER));
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.text === '✅ Approved task task-xyz.')).toBe(true));
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.some((a) => a.text === 'Approved')).toBe(true));
  });

  it('routes an Approve button without a prompt id (undefined expectedPromptId)', async () => {
    const approveTaskPermission = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([cb('approve:task-xyz')]);
    handle = await startTelegramTrigger(deps({ approveTaskPermission }));
    await waitFor(() => expect(approveTaskPermission).toHaveBeenCalledWith('task-xyz', undefined, USER));
  });

  it('routes a Continue button click to replyToTask and renders success', async () => {
    const replyToTask = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([cb('reply:task-xyz:continue')]);
    handle = await startTelegramTrigger(deps({ replyToTask }));
    await waitFor(() => expect(replyToTask).toHaveBeenCalledWith('task-xyz', 'continue'));
    await waitFor(() => expect(fake.outbound.editMessageText.some((e) => e.text === '▶️ Told task task-xyz to continue.')).toBe(true));
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.some((a) => a.text === 'Sent')).toBe(true));
  });

  it('rejects an unknown reply preset instead of sending it to the agent', async () => {
    const replyToTask = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([cb('reply:task-xyz:rm-rf')]);
    handle = await startTelegramTrigger(deps({ replyToTask }));
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.some((a) => a.text === 'Unknown action')).toBe(true));
    expect(replyToTask).not.toHaveBeenCalled();
  });

  it('ignores a quick-reply button from a non-allowlisted user', async () => {
    const approveTaskPermission = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([{ update_id: 1, callback_query: { id: 'cb-x', from: { id: 999 }, data: 'approve:task-xyz', message: { message_id: 50, chat: { id: 999, type: 'private' } } } } as any]);
    handle = await startTelegramTrigger(deps({ approveTaskPermission }));
    await waitForAudit(tmp, (events) => {
      expect(events.some((e) => e.kind === 'dropped_unauthorized')).toBe(true);
    });
    expect(approveTaskPermission).not.toHaveBeenCalled();
  });

  it('surfaces a failed approval to the user without throwing', async () => {
    const approveTaskPermission = vi.fn(async () => ({ ok: false, reason: 'no longer waiting for approval' }));
    fake.queueUpdates([cb('approve:task-xyz')]);
    handle = await startTelegramTrigger(deps({ approveTaskPermission }));
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.some((a) => /no longer waiting/.test(a.text ?? ''))).toBe(true));
  });

  it('routes a plain-text reply to the correlated task (seeded correlation)', async () => {
    // Seed a sent-notification correlation for message_id 100 in this chat.
    mkdirSync(join(tmp, 'telegram'), { recursive: true });
    writeFileSync(join(tmp, 'telegram', 'state.json'), JSON.stringify({
      offset: 0, spawnsByMs: [], origin: {}, agentDefaultsByUser: {},
      sentNotifications: { '100': { taskId: 'task-corr', at: Date.now(), chatId: USER } },
    }));
    const replyToTask = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([{
      update_id: 1,
      message: { message_id: 200, from: { id: USER }, chat: { id: USER, type: 'private' }, text: 'do X instead', reply_to_message: { message_id: 100, chat: { id: USER, type: 'private' } } },
    } as any]);
    handle = await startTelegramTrigger(deps({ replyToTask }));
    await waitFor(() => expect(replyToTask).toHaveBeenCalledWith('task-corr', 'do X instead'));
    await waitFor(() => expect(fake.outbound.sendMessage.some((s) => /Sent to task task-corr/.test(s.text))).toBe(true));
  });

  it('does NOT route a reply from a different chat (message_id is per-chat)', async () => {
    mkdirSync(join(tmp, 'telegram'), { recursive: true });
    writeFileSync(join(tmp, 'telegram', 'state.json'), JSON.stringify({
      offset: 0, spawnsByMs: [], origin: {}, agentDefaultsByUser: {},
      sentNotifications: { '100': { taskId: 'task-corr', at: Date.now(), chatId: 55555 } }, // other chat
    }));
    const replyToTask = vi.fn(async () => ({ ok: true }));
    fake.queueUpdates([{
      update_id: 1,
      message: { message_id: 200, from: { id: USER }, chat: { id: USER, type: 'private' }, text: 'hello', reply_to_message: { message_id: 100, chat: { id: USER, type: 'private' } } },
    } as any]);
    handle = await startTelegramTrigger(deps({ replyToTask }));
    await waitForOffset(tmp, 2);
    expect(replyToTask).not.toHaveBeenCalled();
  });

  it('is read-only (no agent action) when reply deps are not wired', async () => {
    const base = deps();
    const readOnly: StartTelegramTriggerDeps = { ...base };
    delete (readOnly as Partial<StartTelegramTriggerDeps>).replyToTask;
    delete (readOnly as Partial<StartTelegramTriggerDeps>).approveTaskPermission;
    fake.queueUpdates([cb('approve:task-xyz')]);
    handle = await startTelegramTrigger(readOnly);
    await waitFor(() => expect(fake.outbound.answerCallbackQuery.some((a) => /approval not available/.test(a.text ?? ''))).toBe(true));
  });
});
