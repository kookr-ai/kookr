/**
 * A device with no conversation of its own shows the one the server remembers (issue #4394).
 *
 * The thread in Lucy's column is kept per browser (`localStorage`), so a second device, or a browser
 * whose storage was cleared, starts empty although she remembers the conversation on the server (Talk and
 * every typed tab share it). Once per page load this asks `GET /api/lucy/thread` and, only when this
 * browser has no exchange yet, writes those messages into the thread. A browser that already has an
 * exchange is left alone: the server keeps only the text of the last ten exchanges, not the cards or
 * look-up counts the local thread holds, so merging the two would only lose detail.
 */
import { useEffect } from 'react';
import { LUCY_THREAD_PATH, type LucyThreadResponse } from '../../shared/contracts/lucy-turn.js';
import { getConversationEntries, prependConversationEntries, type NewConversationEntry } from '../store/lucy-conversation.js';

let askedThisLoad = false;

const SERVER_ID_PREFIX = 'server-thread:';

function hasOwnExchange(): boolean {
  // An entry written from the server before (its id says so) counts too: the server's ids change when the
  // conversation is used, so asking again after a reload would write the same lines a second time.
  return getConversationEntries().some((entry) => entry.id.startsWith(SERVER_ID_PREFIX) || entry.kind === 'typed-you' || entry.kind === 'talk-you' || entry.kind === 'talk-lucy' || (entry.kind === 'typed-lucy' && entry.briefing === undefined));
}

function readThread(value: unknown): LucyThreadResponse | null {
  if (typeof value !== 'object' || value === null) return null;
  const { messages, lastUsedAt } = value as Record<string, unknown>;
  if (!Array.isArray(messages) || typeof lastUsedAt !== 'number') return null;
  const clean = messages.flatMap((m): LucyThreadResponse['messages'] => {
    if (typeof m !== 'object' || m === null) return [];
    const { role, text, note } = m as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string' || !text.trim()) return [];
    return [{ role, text, ...(note === true ? { note: true as const } : {}) }];
  });
  return { messages: clean, lastUsedAt };
}

/** Write the server's conversation into an empty thread. Returns how many entries were added. Never throws. */
export async function hydrateFromServerThread(fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<number> {
  try {
    if (hasOwnExchange()) return 0;
    const response = await fetcher(LUCY_THREAD_PATH, { headers: { Accept: 'application/json' } });
    if (!response.ok) return 0;
    const thread = readThread(await response.json());
    // The thread may have gained an exchange while the request was away.
    if (!thread || thread.messages.length === 0 || hasOwnExchange()) return 0;
    const count = thread.messages.length;
    const list: Array<NewConversationEntry & { id: string; at: number }> = [];
    thread.messages.forEach((message, i) => {
      // Spaced a second apart, ending at the time of the last use.
      const at = thread.lastUsedAt - (count - i) * 1000;
      const id = `${SERVER_ID_PREFIX}${thread.lastUsedAt}:${i}`;
      if (message.role === 'user') {
        // A note stands in for words nobody said; the answer that follows it is shown as her own line.
        if (!message.note) list.push({ kind: 'typed-you', text: message.text, at, id });
      } else {
        list.push(i > 0 && thread.messages[i - 1]!.note ? { kind: 'lucy', text: message.text, at, id } : { kind: 'typed-lucy', status: 'done', text: message.text, at, id });
      }
    });
    // At the top: what this page wrote while the request was away (a briefing) is newer than all of it.
    const added = prependConversationEntries(list);
    return added;
  } catch {
    return 0;
  }
}

/** Once per page load, when the dock mounts. */
export function useServerThread(fetcher?: typeof fetch): void {
  useEffect(() => {
    if (askedThisLoad) return;
    askedThisLoad = true;
    void hydrateFromServerThread(fetcher);
  }, [fetcher]);
}

export function __resetServerThreadForTests(): void {
  askedThisLoad = false;
}
