/**
 * "Less like this" on a line Lucy wrote on her own (issue #4183): turn one kind of unprompted line off
 * (or back on) on the server, so every open dashboard stops getting it, and say so in her thread.
 */
import {
  LUCY_SAYS_MUTE_PATH,
  type LucySaysMuteResponse,
  type LucySaysMutableKind,
} from '../../shared/contracts/lucy-says.js';
import { appendConversationEntry } from '../store/lucy-conversation.js';

/** What each kind is about, in the words of "I won't mention ...". */
export const LUCY_SAYS_KIND_TOPIC: Record<LucySaysMutableKind, string> = {
  task_failed: 'tasks that fail',
  task_repeated_error: 'tasks that keep hitting the same error',
  task_merge_conflict: 'tasks with a merge conflict',
  task_api_error: 'tasks getting API errors',
  task_stalled: 'tasks going quiet',
  task_lost_contact: 'tasks Kookr loses contact with',
  task_over_budget: 'tasks going over budget',
  task_wants_review: 'tasks waiting for your review',
};

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** The kinds now muted, or undefined when the server could not be reached or refused. */
export async function setLucySaysMuted(kind: LucySaysMutableKind, muted: boolean, fetcher: Fetcher = (input, init) => fetch(input, init)): Promise<LucySaysMutableKind[] | undefined> {
  try {
    const response = await fetcher(LUCY_SAYS_MUTE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, muted }),
    });
    if (!response.ok) return undefined;
    return ((await response.json()) as LucySaysMuteResponse).mutedKinds;
  } catch {
    return undefined;
  }
}

/** Mute one kind, then write one local line saying what changed. Returns whether it worked. */
export async function lessLikeThis(kind: LucySaysMutableKind, fetcher?: Fetcher): Promise<boolean> {
  const mutedKinds = await setLucySaysMuted(kind, true, fetcher);
  const text = mutedKinds
    ? `OK, I won't mention ${LUCY_SAYS_KIND_TOPIC[kind]} any more. My briefing and the findings panel still cover them. Turn it back on in Settings.`
    : "I couldn't save that just now. Try again in a moment.";
  appendConversationEntry({ kind: 'typed-lucy', status: 'done', text });
  return mutedKinds !== undefined;
}
