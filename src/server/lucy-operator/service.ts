/**
 * The server side of a conversation with Lucy (issue #3660): it remembers what was
 * said, lets only one turn of a conversation run at a time, runs the turn, and keeps
 * the records.
 *
 * What is remembered between turns is small on purpose: the operator's sentence and
 * what she said back. What she said without being asked (a permission notice, a question
 * read out) is not kept here: it comes from one record for the whole server and is shown
 * next to the board on each turn (`unprompted`). What her look-ups returned is never kept, so task text read in
 * one turn cannot steer a later one. Conversations are capped in length and
 * number and forgotten after a day of silence. Talk and every typed tab share one history, and when a
 * store is given it is kept on disk (issue #4394), so a restart does not wipe it.
 */

import type { LucyThreadResponse, LucyTurnDoneEvent, LucyTurnEvent, LucyTurnRequest } from '../../shared/contracts/lucy-turn.js';
import { recordLucyOperatorTurn, type LucyTurnDiagnosticsMeta } from '../../core/lucy-operator/diagnostics.js';
import type { LucyModelError, LucyModelPort } from '../../core/lucy-operator/model-port.js';
import type { OperatorBriefingInput } from '../../core/lucy-operator/operator-briefing.js';
import type { LucyLookSource } from '../../core/lucy-operator/tools.js';
import { runLucyTurn, type LucyBudgetGuardrail, type LucyHistoryMessage, type LucyTurnLimits, type LucyTurnSummary } from '../../core/lucy-operator/turn.js';
import type { LucyUnpromptedSaid } from '../../core/lucy-operator/unprompted.js';
import { redactSpeechSecrets } from '../../core/task-speech-summary.js';
import type { LucyActionController } from './action-controller.js';
import type { LucyStandingOrderProposals } from './standing-order-proposals.js';
import type { LucyStateStore } from './lucy-state-store.js';
import type { LucyLaunchController } from './launch-controller.js';
import type { LucyActionOutcome } from '../../shared/contracts/lucy-action.js';
import type { LucyLaunchOutcome } from '../../shared/contracts/lucy-launch.js';
import { countSpokenWords, DISABLED_LUCY_INTERACTION_LOG, type LucyInteractionLog } from '../lucy-interaction-log.js';

/** Earlier messages sent with a turn: ten exchanges. */
export const MAX_HISTORY_MESSAGES = 20;
/** Longest remembered message, in characters. */
export const MAX_HISTORY_MESSAGE_CHARS = 2000;
export const MAX_CONVERSATIONS = 50;
/** How long a conversation is remembered after its last turn. It is also kept on disk this long (issue #4394). */
export const CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;
/** Talk (`live-<uuid>`) and every typed tab (`typed-<random>`) are one conversation with her: they share this history. */
export const SHARED_HISTORY_KEY = 'operator-main';

/** The key a conversation's remembered history is kept under. Cards and running turns stay per conversation id. */
export function historyKeyOf(conversationId: string): string {
  return /^(live|typed)-/.test(conversationId) ? SHARED_HISTORY_KEY : conversationId;
}
/** Most turns running at once, over all conversations. Each one is a paid model call. */
export const MAX_CONCURRENT_TURNS = 4;

export interface LucyOperatorDeps {
  model: LucyModelPort;
  /** Model id, for the interaction log. */
  modelName: string;
  source: LucyLookSource;
  /** Present when launching is switched on (issue #3676): she may propose a launch, and "go" confirms it. */
  launch?: LucyLaunchController;
  /**
   * Present when she may act on existing tasks: she may propose answering a question, replying to a
   * task or closing one, and "go" confirms the card on screen. Switched on together with launching.
   */
  actions?: LucyActionController;
  log?: LucyInteractionLog;
  /** Where the remembered conversations are kept across a restart (issue #4394). Absent: memory only, as before. */
  store?: Pick<LucyStateStore, 'loadConversations' | 'saveConversations'>;
  /**
   * What she said or wrote without being asked, lately, for a turn of this conversation (issue #4143).
   * One record for the whole server, because a notice is said to the operator and not to a conversation;
   * the conversation id only lets the record leave out what that conversation already has in its history.
   */
  unprompted?: (conversationId: string) => ReadonlyArray<LucyUnpromptedSaid & { inHistory?: true }>;
  /**
   * A look source that shows only the tasks working inside these folders (issue #4393), for a turn that
   * carries a `scope`. Absent: a scoped turn ends with an error and shows nothing, never the whole board.
   */
  scopeSource?: (allowedCwds: readonly string[]) => LucyLookSource;
  limits?: Partial<LucyTurnLimits>;
  /** Rolling spend guardrail (issue #4390). */
  budget?: () => LucyBudgetGuardrail;
  /** Present when she may offer to remember a standing order from a typed turn (issue #4394). */
  standingOrderProposals?: LucyStandingOrderProposals;
  /** The operator's standing orders, read on every turn (issue #4394). */
  standingOrders?: () => readonly string[];
  /** The facts of the opening briefing: when her model fails on a turn's first call, she answers from them. */
  briefing?: () => OperatorBriefingInput;
  /** Told of a call a turn gave up on itself (nothing arrived in time), so the model's health and breaker count it. */
  onModelFailure?: (err: LucyModelError) => void;
  now?: () => number;
  warn?: (message: string) => void;
}

/** What only the server knows about a turn; never taken from the request body. */
export interface LucyTurnContext {
  /** Server clock at the moment the spoken words began (Talk). Used to tell her own voice from the operator's. */
  speechStartedAt?: number;
  /**
   * The turn may only look things up (issue #4393): she is given no launch or action tool, and "go",
   * "yes" or "no" never confirms or drops a card. For a surface that cannot show her cards, such as
   * Telegram text. Set by the server, never from a request body.
   */
  lookOnly?: boolean;
  /**
   * The turn sees only the tasks working inside these folders (the projects a remote chat may touch),
   * and nothing she said unprompted, whatever the board holds. Without a `scopeSource` the turn fails.
   */
  scope?: { allowedCwds: readonly string[] };
}

export interface LucyOperatorService {
  /** The launch proposals, when launching is on. The confirm, decline and cancel routes call it. */
  readonly launch?: LucyLaunchController;
  /** The held standing-order proposals, when she may offer them. The confirm and decline routes call it. */
  readonly standingOrderProposals?: LucyStandingOrderProposals;
  /** The proposals about existing tasks (answer, reply, close), when she may act. The confirm and decline routes call it. */
  readonly actions?: LucyActionController;
  /**
   * Her voice is audible until `until` (server clock), for whichever card of this conversation she is
   * reading out: the echo guard, and a hands-off launch's cancel window, start when she has really finished.
   */
  noteSpeaking(conversationId: string, until: number): void;
  /** The conversation ended (the voice socket closed): any proposal it holds is dropped, never carried out. */
  closeConversation(conversationId: string): void;
  /** True while a turn of this conversation is running; the route answers 409 instead of starting another. */
  isBusy(conversationId: string): boolean;
  /** True while as many turns are running as are allowed at once; the route answers 429 instead of starting another. */
  atCapacity(): boolean;
  /**
   * Run one turn. The stream always ends with one `done` event, unless the caller stops
   * reading first; either way the conversation is released and the turn is recorded.
   */
  runTurn(request: LucyTurnRequest, signal?: AbortSignal, context?: LucyTurnContext): AsyncGenerator<LucyTurnEvent, void, void>;
  /**
   * Add an exchange that was not a turn, so later turns of the conversation can refer to it: Talk reads
   * out a task's question unprompted (issue #3711) and stores it with a note in place of the operator's words.
   */
  rememberSaid?(conversationId: string, note: string, said: string): void;
  /** The shared conversation as remembered, for a second device to show (issue #4394). Secrets are hidden. */
  thread(): LucyThreadResponse;
}

interface Conversation {
  messages: LucyHistoryMessage[];
  lastUsedAt: number;
  /** When she last answered the operator here; a note added by `rememberSaid` does not move it. */
  lastReplyAt?: number;
}

function clip(text: string): string {
  return text.length > MAX_HISTORY_MESSAGE_CHARS ? text.slice(0, MAX_HISTORY_MESSAGE_CHARS) : text;
}

export function createLucyOperator(deps: LucyOperatorDeps): LucyOperatorService {
  const log = deps.log ?? DISABLED_LUCY_INTERACTION_LOG;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(`[lucy-operator] ${message}`));
  const conversations = new Map<string, Conversation>();
  const running = new Set<string>();

  if (deps.store) {
    try {
      const at = now();
      for (const c of [...deps.store.loadConversations()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
        if (at - c.lastUsedAt > CONVERSATION_TTL_MS) continue;
        conversations.set(historyKeyOf(c.id), { messages: c.messages, lastUsedAt: c.lastUsedAt, ...(c.lastReplyAt !== undefined ? { lastReplyAt: c.lastReplyAt } : {}) });
      }
    } catch (err) {
      warn(`could not load the remembered conversations: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const persist = (): void => {
    try {
      deps.store?.saveConversations([...conversations].map(([id, c]) => ({ id, ...c })));
    } catch (err) {
      warn(`could not save the remembered conversations: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const historyOf = (conversationId: string, at: number): LucyHistoryMessage[] => {
    const key = historyKeyOf(conversationId);
    const conversation = conversations.get(key);
    if (!conversation) return [];
    if (at - conversation.lastUsedAt > CONVERSATION_TTL_MS) {
      conversations.delete(key);
      return [];
    }
    return conversation.messages;
  };

  /** `note`: `asked` is Kookr's own note, not something the operator said, so it is never used to write a task, a reply or an answer. */
  const remember = (rawConversationId: string, asked: string, answer: string, at: number, note = false): void => {
    const conversationId = historyKeyOf(rawConversationId);
    const previous = conversations.get(conversationId)?.messages ?? [];
    const messages = [...previous, { role: 'user' as const, content: clip(asked), ...(note ? { note: true as const } : {}) }, { role: 'assistant' as const, content: clip(answer) }].slice(-MAX_HISTORY_MESSAGES);
    // Re-insert so the map's order is "least recently used first", then drop the oldest beyond the cap.
    const lastReplyAt = note ? conversations.get(conversationId)?.lastReplyAt : at;
    conversations.delete(conversationId);
    conversations.set(conversationId, { messages, lastUsedAt: at, ...(lastReplyAt !== undefined ? { lastReplyAt } : {}) });
    for (const id of conversations.keys()) {
      if (conversations.size <= MAX_CONVERSATIONS) break;
      if (![...running].some((r) => historyKeyOf(r) === id)) conversations.delete(id);
    }
    persist();
  };

  /**
   * Her unprompted words for this turn. An item this conversation already holds in its history (Talk
   * read a question out here) is left out, so it is never shown twice. The others are marked `fresh`
   * when nothing was said in this conversation since: neither a reply of hers nor such a question.
   */
  const unpromptedFor = (conversationId: string, at: number): LucyUnpromptedSaid[] => {
    if (!deps.unprompted) return [];
    try {
      const conversation = conversations.get(historyKeyOf(conversationId));
      const all = deps.unprompted(conversationId);
      const lastHere = Math.max(
        conversation && at - conversation.lastUsedAt <= CONVERSATION_TTL_MS ? conversation.lastReplyAt ?? 0 : 0,
        ...all.filter((item) => item.inHistory === true).map((item) => item.at),
      );
      return all
        .filter((item) => item.inHistory !== true)
        .map(({ text, at: saidAt, tasks }) => ({ text, at: saidAt, tasks, fresh: saidAt > lastHere }));
    } catch (err) {
      warn(`could not read what she said unprompted: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  const record = (request: LucyTurnRequest, answer: string, tools: string[], done: LucyTurnDoneEvent, cost?: LucyTurnDiagnosticsMeta): void => {
    recordLucyOperatorTurn(done, { model: deps.modelName, at: now(), ...cost });
    const asked = redactSpeechSecrets(request.text);
    const said = redactSpeechSecrets(answer);
    log.recordOperatorTurn?.({
      conversationId: request.conversationId,
      end: done.end,
      ...(done.reason ? { reason: done.reason } : {}),
      ...(done.source ? { fallback: done.source } : {}),
      asked,
      ...(said ? { answer: said } : {}),
      tools,
      model: deps.modelName,
      ...(done.provider ? { provider: done.provider } : {}),
      steps: done.steps,
      ...(done.firstTextMs !== null ? { firstTextMs: done.firstTextMs } : {}),
      totalMs: done.totalMs,
      inputTokens: done.inputTokens,
      outputTokens: done.outputTokens,
      ...(done.costUsd !== null ? { costUsd: done.costUsd } : {}),
      ...(done.costBasis !== undefined ? { costBasis: done.costBasis } : {}),
      askedWords: countSpokenWords(asked),
      answerWords: said ? countSpokenWords(said) : 0,
    });
  };

  return {
    launch: deps.launch,
    actions: deps.actions,
    standingOrderProposals: deps.standingOrderProposals,
    noteSpeaking: (conversationId, until) => {
      deps.launch?.noteSpeaking(conversationId, until);
      deps.actions?.noteSpeaking(conversationId, until);
    },
    closeConversation: (conversationId) => {
      deps.launch?.closeConversation(conversationId);
      deps.actions?.closeConversation(conversationId);
    },
    thread: () => {
      const shared = conversations.get(SHARED_HISTORY_KEY);
      if (!shared || now() - shared.lastUsedAt > CONVERSATION_TTL_MS) return { messages: [], lastUsedAt: 0 };
      return {
        messages: shared.messages.map((m) => ({ role: m.role, text: redactSpeechSecrets(m.content), ...(m.note ? { note: true as const } : {}) })),
        lastUsedAt: shared.lastUsedAt,
      };
    },
    isBusy: (conversationId) => running.has(conversationId),
    atCapacity: () => running.size >= MAX_CONCURRENT_TURNS,
    rememberSaid: (conversationId, note, said) => {
      if (said.trim()) remember(conversationId, note, said, now(), true);
    },

    async *runTurn(request, signal, context) {
      const startedAt = now();
      if (running.has(request.conversationId) || running.size >= MAX_CONCURRENT_TURNS) {
        // Two requests raced past the route's checks: the later one ends at once and changes nothing.
        const reason = running.has(request.conversationId) ? 'Another turn of this conversation is still running.' : 'Too many turns are running at once.';
        yield { type: 'done', end: 'error', reason, firstTextMs: null, totalMs: 0, steps: 0, inputTokens: 0, outputTokens: 0, costUsd: null };
        return;
      }
      const scopedSource = context?.scope ? deps.scopeSource?.(context.scope.allowedCwds) : undefined;
      if (context?.scope && !scopedSource) {
        yield { type: 'done', end: 'error', reason: 'Lucy cannot be limited to these projects on this server.', firstTextMs: null, totalMs: 0, steps: 0, inputTokens: 0, outputTokens: 0, costUsd: null };
        return;
      }
      running.add(request.conversationId);

      // Confirming, declining and "ignore this, it may be my own voice" are decided here, before any
      // model is called, so no model output and no task text can confirm a proposal. There is one card
      // on screen for all of her proposals, so at most one of the two holders answers; the holder of the
      // action cards is asked first, and a sentence that only drops its card goes on to the launch holder
      // (which also answers a request to change her freedom).
      const launch = context?.lookOnly ? undefined : deps.launch;
      const actions = context?.lookOnly ? undefined : deps.actions;
      if (actions || launch) {
        const replyContext = { input: request.input, overlapsReadBack: request.overlapsReadBack, speechStartedAt: context?.speechStartedAt };
        let handling: { handled: false } | { handled: true; say: string; ignored?: boolean; event?: ({ type: 'action' } & LucyActionOutcome) | ({ type: 'launch' } & LucyLaunchOutcome) } = { handled: false };
        try {
          const acted = actions ? await actions.handleReply(request.conversationId, request.text, replyContext) : { handled: false as const };
          if (acted.handled) {
            handling = { handled: true, say: acted.say, ignored: acted.ignored, ...(acted.outcome ? { event: { type: 'action', ...acted.outcome } } : {}) };
          } else if (launch) {
            const launched = await launch.handleReply(request.conversationId, request.text, replyContext);
            if (launched.handled) handling = { handled: true, say: launched.say, ignored: launched.ignored, ...(launched.outcome ? { event: { type: 'launch', ...launched.outcome } } : {}) };
          }
        } catch (err) {
          warn(redactSpeechSecrets(`could not handle a reply to a proposal: ${err instanceof Error ? err.message : String(err)}`));
        }
        if (handling.handled) {
          try {
            if (handling.event) yield handling.event;
            if (handling.say) yield { type: 'text', delta: handling.say };
            const done: LucyTurnDoneEvent = {
              type: 'done',
              end: handling.ignored ? 'ignored' : 'answered',
              firstTextMs: handling.say ? Math.max(0, now() - startedAt) : null,
              totalMs: Math.max(0, now() - startedAt),
              steps: 0, inputTokens: 0, outputTokens: 0, costUsd: null,
            };
            yield done;
            if (handling.say) remember(request.conversationId, request.text, handling.say, now());
            record(request, handling.say, [], done);
          } finally {
            running.delete(request.conversationId);
          }
          return;
        }
      }

      // Filled by the loop when the turn is over, including when this generator is abandoned mid-way.
      let settled: LucyTurnSummary | undefined;
      const inner = runLucyTurn(
        { model: deps.model, modelName: deps.modelName, source: scopedSource ?? deps.source, launch, actions, standingOrder: scopedSource ? undefined : deps.standingOrderProposals, limits: deps.limits, ...(deps.budget ? { budget: deps.budget } : {}), ...(scopedSource ? {} : { briefing: deps.briefing }), standingOrders: deps.standingOrders, onModelFailure: deps.onModelFailure, now, warn, onSettled: (summary) => { settled = summary; } },
        { text: request.text, conversationId: request.conversationId, spoken: request.input === 'voice', ...(context?.scope ? { remoteChat: true } : {}), history: historyOf(request.conversationId, startedAt), unprompted: scopedSource ? [] : unpromptedFor(request.conversationId, startedAt), ...(request.context ? { context: request.context } : {}), signal },
      );
      try {
        yield* inner;
      } finally {
        // Runs on a normal end, on a thrown error and when the caller stops reading: the conversation is always released.
        running.delete(request.conversationId);
        try {
          // A caller that stopped reading leaves the loop suspended; closing it makes it report what it had.
          await inner.return(undefined as never).catch(() => undefined);
          const summary: LucyTurnSummary = settled ?? {
            answer: '',
            tools: [],
            done: { type: 'done', end: 'error', reason: 'The turn ended without a result.', firstTextMs: null, totalMs: Math.max(0, now() - startedAt), steps: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
          };
          // Remember only an exchange the operator actually heard something from, and only what she herself
          // said: a reply written from the board without her model is not hers, and later turns must not
          // read it as her own reasoning.
          if (summary.answer.trim() && summary.done.source !== 'board') remember(request.conversationId, request.text, summary.answer, now());
          record(request, summary.answer, summary.tools, summary.done, summary.cost);
        } catch (err) {
          warn(`could not record a turn: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}
