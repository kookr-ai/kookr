/**
 * Free-text Telegram messages answered by Lucy (issue #4393), against the in-process fake Telegram
 * server: CI never reaches api.telegram.org.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmClient } from '../../core/llm-client.js';
import type { LaunchOpts, LaunchResult } from '../../shared/contracts/launch.js';
import type { TelegramHandle, TelegramLucyPort } from '../../shared/contracts/telegram.js';
import { startTelegramTrigger, type StartTelegramTriggerDeps } from './index.js';
import { startFakeTelegram, type FakeTelegramServer } from './fake-telegram-server.js';

const USER = 12345;
const PROJECT = { name: 'kookr', cwd: '/tmp/kookr-lucy-test' };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function message(update_id: number, text: string, userId = USER): any {
  return { update_id, message: { message_id: update_id, from: { id: userId }, chat: { id: userId, type: 'private' }, text } };
}

async function waitFor(assertion: () => void, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try { assertion(); return; } catch (err) { last = err; await sleep(25); }
  }
  throw last;
}

function auditKinds(dir: string): string[] {
  try {
    return readFileSync(join(dir, 'telegram', 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { kind: string }).kind);
  } catch { return []; }
}

describe('Telegram free text answered by Lucy', () => {
  let tmp: string;
  let fake: FakeTelegramServer;
  let handle: TelegramHandle | null = null;
  let launchTask: ReturnType<typeof vi.fn>;
  let llm: LlmClient;
  const originalUrl = process.env.KOOKR_TELEGRAM_API_URL;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'kookr-tg-lucy-'));
    fake = await startFakeTelegram();
    process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
    launchTask = vi.fn(async (_opts: LaunchOpts) => ({ task: { id: 't-1' }, queued: false } as unknown as LaunchResult));
    llm = { provider: 'fake', model: 'fake-1', complete: vi.fn().mockResolvedValue(JSON.stringify({ prompt: 'Look at the sweep button.', cwd: PROJECT.cwd })) };
  });

  afterEach(async () => {
    if (handle) { await handle.stop(); handle = null; }
    await fake.stop();
    if (originalUrl === undefined) delete process.env.KOOKR_TELEGRAM_API_URL;
    else process.env.KOOKR_TELEGRAM_API_URL = originalUrl;
    rmSync(tmp, { recursive: true, force: true });
  });

  function deps(lucy: TelegramLucyPort | undefined, overrides: Partial<StartTelegramTriggerDeps> = {}): StartTelegramTriggerDeps {
    return {
      token: 'test-token', allowedUserIds: new Set([USER]), allowedProjects: [PROJECT], dataDir: tmp, dryRun: false,
      dashboardBaseUrl: 'http://localhost:4800', launchTask, llmClient: llm, ...(lucy ? { lucy } : {}), ...overrides,
    };
  }

  it('answers a question with Lucy, in a per-user conversation, and does not rephrase or launch', async () => {
    const ask = vi.fn(async () => ({ kind: 'reply' as const, text: 'Billing failed because the key expired.' }));
    fake.queueUpdates([message(1, 'why did billing fail?')]);
    handle = await startTelegramTrigger(deps({ ask }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(ask).toHaveBeenCalledWith('why did billing fail?', `tg-${USER}`, { allowedCwds: [PROJECT.cwd], signal: undefined });
    expect(fake.outbound.sendMessage[0]?.text).toBe('Billing failed because the key expired.');
    expect((fake.outbound.sendMessage[0] as any).reply_markup).toBeUndefined();
    expect(llm.complete).not.toHaveBeenCalled();
    expect(launchTask).not.toHaveBeenCalled();
    await waitFor(() => expect(auditKinds(tmp)).toContain('lucy_replied'));
  });

  it('a voice message is transcribed and answered by Lucy, not rephrased', async () => {
    const bytes = Buffer.from('OggS-FAKE-VOICE');
    fake.registerFile('voice-fid', 'voice/a.oga', bytes);
    fake.queueUpdates([{ update_id: 1, message: { message_id: 1, from: { id: USER }, chat: { id: USER, type: 'private' }, voice: { file_unique_id: 'voice-fid', file_id: 'voice-fid', duration: 3, file_size: bytes.length } } } as any]);
    const ask = vi.fn(async () => ({ kind: 'reply' as const, text: 'Nothing failed.' }));
    handle = await startTelegramTrigger(deps({ ask }, { whisperUrl: 'http://127.0.0.1:65535', transcribeVoice: vi.fn(async () => 'did anything fail overnight') }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(ask).toHaveBeenCalledWith('did anything fail overnight', `tg-${USER}`, expect.any(Object));
    expect(fake.outbound.sendMessage[0]?.text).toBe('Nothing failed.');
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it('hides a credential in her reply', async () => {
    const ask = vi.fn(async () => ({ kind: 'reply' as const, text: 'The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' }));
    fake.queueUpdates([message(1, 'what key?')]);
    handle = await startTelegramTrigger(deps({ ask }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('cuts a reply that is longer than Telegram allows', async () => {
    const ask = vi.fn(async () => ({ kind: 'reply' as const, text: 'x'.repeat(6000) }));
    fake.queueUpdates([message(1, 'tell me everything')]);
    handle = await startTelegramTrigger(deps({ ask }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]!.text.length).toBeLessThanOrEqual(4096);
  });

  it('/spawn takes the rephrase path by name and shows the confirmation', async () => {
    const ask = vi.fn();
    fake.queueUpdates([message(1, '/spawn fix the sweep button')]);
    handle = await startTelegramTrigger(deps({ ask } as TelegramLucyPort));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(ask).not.toHaveBeenCalled();
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/Spawn this task/);
    expect((llm.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBeDefined();
    expect(JSON.stringify((llm.complete as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('/spawn');
  });

  it('/spawn with nothing after it explains its use', async () => {
    fake.queueUpdates([message(1, '/spawn')]);
    handle = await startTelegramTrigger(deps({ ask: vi.fn() } as TelegramLucyPort));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/Usage: \/spawn/);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it('/task still bypasses Lucy', async () => {
    const ask = vi.fn();
    fake.queueUpdates([message(1, '/task kookr fix the sweep button')]);
    handle = await startTelegramTrigger(deps({ ask } as TelegramLucyPort));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(ask).not.toHaveBeenCalled();
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/Spawn this task/);
  });

  it('falls back to the rephrase path when her conversation is unavailable', async () => {
    const ask = vi.fn(async () => ({ kind: 'unavailable' as const }));
    fake.queueUpdates([message(1, 'fix sweep button')]);
    handle = await startTelegramTrigger(deps({ ask }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/Spawn this task/);
  });

  it('with no Lucy port, free text is rephrased as before', async () => {
    fake.queueUpdates([message(1, 'fix sweep button')]);
    handle = await startTelegramTrigger(deps(undefined));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/Spawn this task/);
  });

  it('says so when she is busy, and tells how to make a task when she fails', async () => {
    const outcomes = [{ kind: 'busy' as const }, { kind: 'failed' as const, reason: 'The model did not answer.' }];
    const ask = vi.fn(async () => outcomes.shift()!);
    fake.queueUpdates([message(1, 'one'), message(2, 'two')]);
    handle = await startTelegramTrigger(deps({ ask }));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(2));
    expect(fake.outbound.sendMessage[0]?.text).toMatch(/still answering/);
    expect(fake.outbound.sendMessage[1]?.text).toMatch(/could not answer: The model did not answer\./);
    expect(fake.outbound.sendMessage[1]?.text).toContain('/spawn');
    expect(launchTask).not.toHaveBeenCalled();
  });

  it('help names /spawn when Lucy answers, and not otherwise', async () => {
    fake.queueUpdates([message(1, '/help')]);
    handle = await startTelegramTrigger(deps({ ask: vi.fn() } as TelegramLucyPort));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).toContain('/spawn');
    await handle.stop();
    handle = null;
    fake.outbound.sendMessage.length = 0;
    fake.queueUpdates([message(2, '/help')]);
    handle = await startTelegramTrigger(deps(undefined));
    await waitFor(() => expect(fake.outbound.sendMessage).toHaveLength(1));
    expect(fake.outbound.sendMessage[0]?.text).not.toContain('/spawn');
  });

  it('an unauthorized sender never reaches Lucy', async () => {
    const ask = vi.fn();
    fake.queueUpdates([message(1, 'hello', 999)]);
    handle = await startTelegramTrigger(deps({ ask } as TelegramLucyPort));
    await waitFor(() => expect(auditKinds(tmp)).toContain('dropped_unauthorized'));
    expect(ask).not.toHaveBeenCalled();
    expect(fake.outbound.sendMessage).toHaveLength(0);
  });
});
