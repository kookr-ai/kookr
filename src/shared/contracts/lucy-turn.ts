/**
 * Wire contract for one turn of a typed (or transcribed) conversation with Lucy, the
 * dashboard's operator assistant: `POST /api/lucy/turn` (issue #3660).
 *
 * The request is one sentence from the operator plus a conversation id. The response is
 * a stream of newline-delimited JSON (`application/x-ndjson`): one {@link LucyTurnEvent}
 * per line, in the order things happen, always ending with exactly one `done` event.
 *
 * Lucy's tools only look things up, with these exceptions when launching is on (issue #3676):
 * `propose_launch` makes a launch proposal, and `propose_answer`, `propose_reply` and `propose_close`
 * make a proposal about an existing task (`lucy-action.ts`). The operator then confirms. A `proposal`
 * or `action_proposal` event is a card to show and changes no task; a `launch` or `action` event
 * reports what became of a proposal.
 */

import type { LucyCostBasis } from './diagnostic.js';
import type { LucyStandingOrderProposalView } from './lucy-standing-order.js';
import type { LucyActionOutcome, LucyActionProposalView } from './lucy-action.js';
import type { LucyLaunchOutcome, LucyLaunchProposalView } from './lucy-launch.js';

export const LUCY_TURN_PATH = '/api/lucy/turn';
export const LUCY_TURN_CONTENT_TYPE = 'application/x-ndjson';

/** Longest sentence accepted from the operator, in characters. */
export const MAX_LUCY_TURN_TEXT_CHARS = 2000;
/** A conversation id is chosen by the client; this keeps it safe to log and to use as a map key. */
export const LUCY_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Longest terminal selection Lucy reads for one turn; the server cuts what is longer. */
export const MAX_LUCY_CONTEXT_EXCERPT_CHARS = 1500;
/** Longest selection the route accepts at all (a bigger one is a mistake, not a request). */
export const MAX_LUCY_CONTEXT_REQUEST_CHARS = 20_000;

/**
 * What the operator pointed at when asking from a task, a finding or a terminal selection (issue #4368).
 * It is shown to her on that one turn only, next to the board. The selection is task text: she reads it as
 * untrusted, and it is never part of the conversation she remembers.
 */
export interface LucyTurnContext {
  /** The task the operator was looking at. One that is not on the board is ignored. */
  taskId?: string;
  /** Text the operator selected in a terminal. */
  selectionExcerpt?: string;
}

export interface LucyTurnRequest {
  /** What the operator said or typed. */
  text: string;
  /** Groups turns into one conversation, so she remembers what was just said. */
  conversationId: string;
  /**
   * Whether the words were spoken or typed. Absent means typed. Speech can be Lucy's own voice
   * coming back through the microphone, so a spoken "go" is held to a stricter rule (see `overlapsReadBack`).
   */
  input?: 'voice' | 'typed';
  /**
   * Set by the dashboard for spoken words that started while Lucy was still saying her read-back
   * of a proposal. Such words are ignored: they could be her own voice, so they neither confirm
   * the proposal nor drop it.
   */
  overlapsReadBack?: boolean;
  /** What the operator was pointing at; see {@link LucyTurnContext}. Typed turns only. */
  context?: LucyTurnContext;
}

/**
 * The look-only tools Lucy may call in this step. Nothing here changes a task.
 * `read_task_output` reads the task's terminal as a rendered screen (issue #3683);
 * `read_task_changes` reads what files a task changed and targeted diff hunks (issue #4366);
 * `read_pr` reads checks, mergeability, review threads, and train status for a task's own PRs (issue #4367);
 * `read_questions` lists every question tasks asked the operator, which the board only samples;
 * `read_spend` breaks the spend of the last 24 hours or 7 days down by project and by task (issue #4365).
 */
export const LUCY_LOOK_TOOL_NAMES = ['read_board', 'read_task', 'read_task_output', 'read_task_changes', 'read_pr', 'read_questions', 'show_task', 'list_projects', 'read_spend'] as const;
export type LucyLookToolName = (typeof LUCY_LOOK_TOOL_NAMES)[number];

/** The one tool that leads to a change. It only makes a proposal; the operator's confirmation launches it. */
export const LUCY_PROPOSE_LAUNCH_TOOL = 'propose_launch';

/** Offers to remember a lasting preference as a standing order (issue #4394). Typed turns only; the operator's click saves it. */
export const LUCY_PROPOSE_STANDING_ORDER_TOOL = 'propose_standing_order';

/**
 * The tools that propose doing something to an existing task: answer its question, send it a reply,
 * close it. Each only makes a proposal; the operator's confirmation carries it out.
 */
export const LUCY_ACTION_TOOL_NAMES = ['propose_answer', 'propose_reply', 'propose_close'] as const;
export type LucyActionToolName = (typeof LUCY_ACTION_TOOL_NAMES)[number];

/**
 * Why a turn ended:
 * - `answered`: she finished her reply.
 * - `ignored`: spoken words that could have been her own voice were left alone (she said nothing).
 * - `step_cap` / `time_cap` / `token_cap`: a per-turn limit was reached; her last sentence says so.
 * - `budget_cap`: the rolling 30-day Lucy USD budget was crossed mid-turn; `reason` and her last sentence say so.
 * - `aborted`: the client went away, or the server is shutting down.
 * - `error`: the model or a look-up failed; `reason` says what, in plain words. When the model fails on
 *   its first call the turn does not end this way: it ends `answered` with `source: 'board'` on `done`.
 */
export type LucyTurnEnd = 'answered' | 'ignored' | 'step_cap' | 'time_cap' | 'token_cap' | 'budget_cap' | 'aborted' | 'error';

export type LucyTurnEvent =
  /** A piece of her reply, in the order it was generated. Concatenate them to get the whole reply. */
  | { type: 'text'; delta: string }
  /**
   * She is about to look something up. Sent before the look-up runs. `args` are the arguments
   * the model gave, reduced to plain values and shortened for display. A `tool_result` with
   * the same `id` follows, unless the turn ends first (a limit, or the client going away).
   */
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  /** The look-up finished. `ok: false` means it failed or was refused; `summary` is one short line for display. */
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string }
  /** Something for the dashboard itself to do. `show_task` asks it to open that task. */
  | { type: 'screen'; command: 'show_task'; taskId: string }
  /** She proposes launching a task: the dashboard shows the card. Nothing has been launched. */
  | { type: 'proposal'; proposal: LucyLaunchProposalView }
  /** What became of a proposal: launched, refused, declined, cancelled or expired. */
  | ({ type: 'launch' } & LucyLaunchOutcome)
  /** She proposes answering a question, replying to a task or closing one: the dashboard shows the card. Nothing has been sent or closed. */
  | { type: 'action_proposal'; proposal: LucyActionProposalView }
  /** What became of such a proposal: done, refused, declined, cancelled or expired. */
  | ({ type: 'action' } & LucyActionOutcome)
  /** She proposes remembering a standing order: the dashboard shows the card. Nothing has been saved. */
  | { type: 'standing_order_proposal'; proposal: LucyStandingOrderProposalView }
  /** Always the last line. */
  | {
      type: 'done';
      end: LucyTurnEnd;
      /** Plain-words explanation when `end` is `error`, or why the model was not used when `source` is `board`. Never contains provider error bodies. */
      reason?: string;
      /**
       * Set to `board` when her language model failed and the reply was written without it, from the
       * operator board (`end` is then `answered`, and `reason` says why the model was not used). Absent
       * when the model wrote the reply. A reply from the board is not kept in the conversation history.
       */
      source?: 'board';
      /** Milliseconds from the request arriving to the first piece of her reply; null if she said nothing. */
      firstTextMs: number | null;
      totalMs: number;
      /** How many times the model was called. */
      steps: number;
      inputTokens: number;
      outputTokens: number;
      /**
       * Combined US-dollar cost for this turn: provider-reported cost for steps where the provider
       * reported one, plus locally estimated cost from `pricing-tables.ts` for steps where it did not.
       * `null` when neither was available. See `costBasis` for whether this value is reported, estimated,
       * mixed, or absent.
       */
      costUsd: number | null;
      /** Basis of `costUsd`: `'reported'`, `'estimated'`, `'mixed'`, or `'none'` when `costUsd` is `null`. */
      costBasis?: LucyCostBasis;
      /** Which provider served the last model call, as OpenRouter names it; absent when unknown, and always absent on Baseten (its replies name no provider). */
      provider?: string;
    };

export type LucyTurnDoneEvent = Extract<LucyTurnEvent, { type: 'done' }>;

/** Why a request was refused before any model call. Sent as `{ error: <code>, message }` with a 4xx/5xx status. */
export type LucyTurnErrorCode =
  | 'lucy_operator_disabled'
  | 'bad_request'
  | 'turn_in_progress'
  | 'too_many_turns'
  | 'lucy_operator_unavailable';

/** `GET`: the one conversation Talk and the typed tabs share, as the server remembers it (issue #4394). */
export const LUCY_THREAD_PATH = '/api/lucy/thread';

export interface LucyThreadResponse {
  /** The last exchanges, oldest first. Secrets are hidden. `note` marks a line Kookr wrote in place of the operator's words. */
  messages: Array<{ role: 'user' | 'assistant'; text: string; note?: true }>;
  /** When the conversation was last used (ms since epoch); 0 when there is none. */
  lastUsedAt: number;
}
