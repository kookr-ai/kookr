/**
 * Wire contract for the briefing Lucy writes to the operator when they open her panel or come
 * back to the dashboard. The server builds it from its own records with fixed sentence patterns
 * (`core/lucy-operator/operator-briefing.ts`); no model is called.
 */

/** `GET`: the briefing for the state of the work right now, as a {@link LucyBriefingResponse}. */
export const LUCY_BRIEFING_PATH = '/api/lucy/briefing';

/**
 * `GET` query for the operator coming back after a while: `since` (epoch milliseconds, when they left)
 * and `awayMs` (how long they were away). Both are rounded to {@link AWAY_BUCKET_MS} by the dashboard so
 * that tabs coming back together ask for, and write, the same briefing. Only a return after at least
 * 30 minutes gets the handoff ("While you were away, ...").
 */
export const AWAY_BUCKET_MS = 5 * 60_000;

export interface LucyBriefingResponse {
  /** What she writes, addressed to the operator: at most about 45 words, no ids, paths or prompts. Empty when nothing waits on the operator: she then writes nothing. */
  text: string;
  /** Up to three follow-up requests the operator can press. */
  chips: string[];
  /** Changes only when what waits on the operator changes; the panel uses it to avoid repeating a briefing. */
  signature: string;
  /** The server's clock when it was built (ms since epoch). */
  at: number;
}
