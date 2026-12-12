// @vitest-environment happy-dom

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { LUCY_THREAD_PATH } from '../../shared/contracts/lucy-turn.js';
import { __reloadLucyConversationForTests, __resetLucyConversationForTests, appendConversationEntry, getConversationEntries } from '../store/lucy-conversation.js';
import { hydrateFromServerThread } from './useServerThread.js';

const THREAD = {
  lastUsedAt: 1_700_000_000_000,
  messages: [
    { role: 'user', text: 'Is the report done?' },
    { role: 'assistant', text: 'It waits for review.' },
    { role: 'user', text: '[Nobody spoke.]', note: true },
    { role: 'assistant', text: 'Cleanup needs your input.' },
  ],
};
const serving = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('hydrateFromServerThread', () => {
  beforeEach(() => __resetLucyConversationForTests());

  test('an empty thread takes the server conversation; a note becomes her own line', async () => {
    const fetcher = serving(THREAD);
    expect(await hydrateFromServerThread(fetcher)).toBe(3);
    expect((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe(LUCY_THREAD_PATH);
    expect(getConversationEntries().map((e) => [e.kind, (e as { text: string }).text])).toEqual([
      ['typed-you', 'Is the report done?'],
      ['typed-lucy', 'It waits for review.'],
      ['lucy', 'Cleanup needs your input.'],
    ]);
    expect(getConversationEntries().every((e) => e.at < THREAD.lastUsedAt)).toBe(true);
  });

  test('asking twice adds nothing the second time', async () => {
    await hydrateFromServerThread(serving(THREAD));
    const before = getConversationEntries().length;
    await hydrateFromServerThread(serving(THREAD));
    expect(getConversationEntries()).toHaveLength(before);
  });

  test('a browser that already has an exchange is left alone, without a request', async () => {
    appendConversationEntry({ kind: 'typed-you', text: 'local words' });
    const fetcher = serving(THREAD);
    expect(await hydrateFromServerThread(fetcher)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect(getConversationEntries()).toHaveLength(1);
  });

  test('a briefing alone does not count as an exchange', async () => {
    appendConversationEntry({ kind: 'typed-lucy', status: 'done', text: 'Two tasks wait.', briefing: 'sig' });
    expect(await hydrateFromServerThread(serving(THREAD))).toBe(3);
    // The server's history sits above the briefing, which stays the newest entry (it keeps its buttons).
    expect(getConversationEntries().map((e) => e.kind)).toEqual(['typed-you', 'typed-lucy', 'lucy', 'typed-lucy']);
    expect((getConversationEntries().at(-1) as { briefing?: string }).briefing).toBe('sig');
  });

  test('after a reload, a thread holding only server lines is not filled again, even when the server moved on', async () => {
    await hydrateFromServerThread(serving({ lastUsedAt: THREAD.lastUsedAt, messages: [{ role: 'user', text: '[Nobody spoke.]', note: true }, { role: 'assistant', text: 'Cleanup needs you.' }] }));
    __reloadLucyConversationForTests();
    expect(getConversationEntries().map((e) => e.kind)).toEqual(['lucy']);
    expect(await hydrateFromServerThread(serving({ ...THREAD, lastUsedAt: THREAD.lastUsedAt + 5000 }))).toBe(0);
    expect(getConversationEntries()).toHaveLength(1);
  });

  test('an error, an empty conversation or a malformed body adds nothing and does not throw', async () => {
    expect(await hydrateFromServerThread(serving({ error: 'x' }, 404))).toBe(0);
    expect(await hydrateFromServerThread(serving({ messages: [], lastUsedAt: 0 }))).toBe(0);
    expect(await hydrateFromServerThread(serving({ nope: 1 }))).toBe(0);
    expect(await hydrateFromServerThread((async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBe(0);
    expect(getConversationEntries()).toHaveLength(0);
  });
});
