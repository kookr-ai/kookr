import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { LucyTurnEvent } from '../../shared/contracts/lucy-turn.js';
import { boardTask, fakeSource, scriptedModel, type ScriptedStep } from '../../core/lucy-operator/__fixtures__/scripted.js';
import { getLucyOperatorDiagnosticsSnapshot, resetLucyOperatorDiagnosticsForTest } from '../../core/lucy-operator/diagnostics.js';
import { createLucyModelHealth } from '../../core/lucy-operator/model-health.js';
import { LucyModelError } from '../../core/lucy-operator/model-port.js';
import type { LucyInteractionLog, LucyOperatorTurnRecordInput } from '../lucy-interaction-log.js';
import { CONVERSATION_TTL_MS, createLucyOperator, MAX_CONCURRENT_TURNS, MAX_CONVERSATIONS, MAX_HISTORY_MESSAGE_CHARS, MAX_HISTORY_MESSAGES } from './service.js';

const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

function setup(steps: Array<ScriptedStep & { advanceMs?: number }>) {
  const records: LucyOperatorTurnRecordInput[] = [];
  const log: LucyInteractionLog = {
    recordSaid: () => {},
    recordLiveTurn: () => {},
    recordOperatorTurn: (record) => { records.push(record); },
    recordUi: () => {},
    flush: async () => {},
  };
  let clock = 1_000_000;
  // Each scripted step may move the clock, so a turn can be given a duration.
  const model = scriptedModel(steps.map((step) => ({ ...step, before: () => { clock += step.advanceMs ?? 0; step.before?.(); } })));
  const service = createLucyOperator({
    model: model.port,
    modelName: 'test/model',
    source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Bake-off report' })] }),
    log,
    now: () => clock,
    warn: () => {},
  });
  return { service, model, records, advance: (ms: number) => { clock += ms; } };
}

async function drain(events: AsyncIterable<LucyTurnEvent>): Promise<LucyTurnEvent[]> {
  const out: LucyTurnEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

beforeEach(() => resetLucyOperatorDiagnosticsForTest());

describe('createLucyOperator', () => {
  test('remembers the exchange: the next turn of the same conversation sends it, another conversation does not', async () => {
    const { service, model } = setup([{ text: 'It is waiting for your review.' }, { text: 'Yes.' }, { text: 'Hello.' }]);

    await drain(service.runTurn({ text: 'Is the report done?', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'Really?', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'Hi', conversationId: 'c2' }));

    expect(model.requests[1]!.messages.slice(1)).toEqual([
      { role: 'user', content: 'Is the report done?' },
      { role: 'assistant', content: 'It is waiting for your review.' },
      { role: 'user', content: 'Really?' },
    ]);
    expect(model.requests[2]!.messages.slice(1)).toEqual([{ role: 'user', content: 'Hi' }]);
  });

  test('a question Talk read out unprompted is remembered for the next turn of that conversation (#3711)', async () => {
    const { service, model } = setup([{ text: 'It was Cleanup.' }]);
    service.rememberSaid!('c1', '[Nobody spoke.]', 'The task Cleanup needs your input.');
    service.rememberSaid!('c1', '[Nobody spoke.]', '   ');
    await drain(service.runTurn({ text: 'Which task was that?', conversationId: 'c1' }));
    expect(model.requests[0]!.messages.slice(1)).toEqual([
      { role: 'user', content: '[Nobody spoke.]' },
      { role: 'assistant', content: 'The task Cleanup needs your input.' },
      { role: 'user', content: 'Which task was that?' },
    ]);
  });

  test('what a look-up returned is never remembered', async () => {
    const { service, model } = setup([{ calls: [{ name: 'read_board' }] }, { text: 'One task.' }, { text: 'Still one.' }]);
    await drain(service.runTurn({ text: 'How many?', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'And now?', conversationId: 'c1' }));
    expect(model.requests[2]!.messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  test('history is capped at ten exchanges', async () => {
    const { service, model } = setup(Array.from({ length: 13 }, (_, i) => ({ text: `answer ${i}` })));
    for (let i = 0; i < 13; i++) await drain(service.runTurn({ text: `question ${i}`, conversationId: 'c1' }));
    const history = model.requests[12]!.messages.slice(1, -1);
    expect(history).toHaveLength(MAX_HISTORY_MESSAGES);
    expect(history[0]).toEqual({ role: 'user', content: 'question 2' });
  });

  test('a conversation left silent for two hours starts afresh', async () => {
    const { service, model, advance } = setup([{ text: 'First.' }, { text: 'Second.' }]);
    await drain(service.runTurn({ text: 'one', conversationId: 'c1' }));
    advance(CONVERSATION_TTL_MS + 1);
    await drain(service.runTurn({ text: 'two', conversationId: 'c1' }));
    expect(model.requests[1]!.messages.slice(1)).toEqual([{ role: 'user', content: 'two' }]);
  });

  test('a turn that produced no reply is not remembered', async () => {
    const { service, model } = setup([{ fail: new LucyModelError('network', 'down') }, { text: 'Back.' }]);
    await drain(service.runTurn({ text: 'lost', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'again', conversationId: 'c1' }));
    expect(model.requests[1]!.messages.slice(1)).toEqual([{ role: 'user', content: 'again' }]);
  });

  test('the conversation is busy while a turn runs and free again after it ends', async () => {
    const { service } = setup([{ text: 'Hi.' }]);
    const turn = service.runTurn({ text: 'hi', conversationId: 'c1' });
    expect(service.isBusy('c1')).toBe(false); // nothing has started yet
    await turn.next();
    expect(service.isBusy('c1')).toBe(true);
    expect(service.isBusy('c2')).toBe(false);
    await drain(turn);
    expect(service.isBusy('c1')).toBe(false);
  });

  test('at most four turns run at once; a fifth conversation is turned away until one ends', async () => {
    const { service, model } = setup([...Array.from({ length: MAX_CONCURRENT_TURNS }, () => ({ hang: true })), { text: 'Hi.' }]);
    const controllers = Array.from({ length: MAX_CONCURRENT_TURNS }, () => new AbortController());
    const turns = controllers.map((controller, i) => drain(service.runTurn({ text: 'hi', conversationId: `c${i}` }, controller.signal)));
    await vi.waitFor(() => expect(model.requests).toHaveLength(MAX_CONCURRENT_TURNS));
    expect(service.atCapacity()).toBe(true);

    const refused = await drain(service.runTurn({ text: 'hi', conversationId: 'one-too-many' }));
    expect(refused).toEqual([expect.objectContaining({ type: 'done', end: 'error', reason: 'Too many turns are running at once.' })]);
    expect(model.requests).toHaveLength(MAX_CONCURRENT_TURNS);

    controllers[0]!.abort();
    await turns[0];
    expect(service.atCapacity()).toBe(false);
    const accepted = await drain(service.runTurn({ text: 'hi', conversationId: 'one-too-many' }));
    expect(accepted.at(-1)).toMatchObject({ type: 'done', end: 'answered' });
    for (const controller of controllers) controller.abort();
    await Promise.all(turns);
  });

  test('a second turn that slipped past the busy check ends at once and calls no model', async () => {
    const { service, model } = setup([{ text: 'Hi.' }]);
    const first = service.runTurn({ text: 'hi', conversationId: 'c1' });
    await first.next();
    const second = await drain(service.runTurn({ text: 'hi again', conversationId: 'c1' }));
    expect(second).toEqual([expect.objectContaining({ type: 'done', end: 'error', reason: 'Another turn of this conversation is still running.' })]);
    await drain(first);
    expect(model.requests).toHaveLength(1);
    expect(service.isBusy('c1')).toBe(false);
  });

  test.each([
    ['the model fails', [{ fail: new LucyModelError('http', 'boom', 500) }] as ScriptedStep[]],
    ['a cap is reached', [{ calls: [{ name: 'read_board' }], usage: { inputTokens: 50_000 } }] as ScriptedStep[]],
  ])('the conversation is released when %s', async (_label, steps) => {
    const { service } = setup(steps);
    await drain(service.runTurn({ text: 'hi', conversationId: 'c1' }));
    expect(service.isBusy('c1')).toBe(false);
  });

  test('a caller that stops reading releases the conversation, aborts nothing it should not, and the turn is recorded as aborted', async () => {
    const { service, records } = setup([{ text: ['Let me ', 'think'], calls: [{ name: 'read_board' }] }, { text: 'never read' }]);
    const turn = service.runTurn({ text: 'hi', conversationId: 'c1' });
    expect((await turn.next()).value).toEqual({ type: 'text', delta: 'Let me ' });
    await turn.return();

    expect(service.isBusy('c1')).toBe(false);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ end: 'aborted', asked: 'hi', answer: 'Let me ', steps: 1 });
    expect(getLucyOperatorDiagnosticsSnapshot().byEnd).toEqual({ aborted: 1 });
  });

  test('a caller that leaves after a finished model call is recorded with that call\'s tokens and cost', async () => {
    const { service, records } = setup([
      { calls: [{ name: 'read_board' }], usage: { inputTokens: 900, outputTokens: 30, costUsd: 0.0002 }, provider: 'Cohere' },
      { text: ['It ', 'is fine.'] },
    ]);
    const turn = service.runTurn({ text: 'hi', conversationId: 'c1' });
    for (;;) {
      const next = await turn.next();
      if (next.done || next.value.type === 'text') break;
    }
    await turn.return();
    expect(records[0]).toMatchObject({ end: 'aborted', steps: 2, inputTokens: 900, outputTokens: 30, costUsd: 0.0002, provider: 'Cohere', tools: ['read_board'], answer: 'It ' });
    expect(service.isBusy('c1')).toBe(false);
  });

  test('a caller that leaves right after the closing event still gets the real figures recorded', async () => {
    const { service, records } = setup([{ text: 'Hi.', usage: { inputTokens: 700, outputTokens: 5, costUsd: 0.0001 }, provider: 'Cohere' }]);
    const turn = service.runTurn({ text: 'hi', conversationId: 'c1' });
    // Read up to and including `done`, then walk away without draining the generator.
    for (;;) {
      const next = await turn.next();
      if (next.done || next.value.type === 'done') break;
    }
    await turn.return();
    expect(records[0]).toMatchObject({ end: 'answered', steps: 1, inputTokens: 700, costUsd: 0.0001, provider: 'Cohere' });
  });

  test('an aborted request releases the conversation', async () => {
    const { service } = setup([{ hang: true }]);
    const gone = new AbortController();
    const turn = drain(service.runTurn({ text: 'hi', conversationId: 'c1' }, gone.signal));
    setTimeout(() => gone.abort(), 5);
    const events = await turn;
    expect(events.at(-1)).toMatchObject({ type: 'done', end: 'aborted' });
    expect(service.isBusy('c1')).toBe(false);
  });

  test('records each turn: what was asked, what she said, the tool names, timings, tokens and cost', async () => {
    const { service, records } = setup([
      { calls: [{ name: 'read_task', args: { task: 'aaaa' } }], usage: { inputTokens: 1000, outputTokens: 30, costUsd: 0.0002 } },
      { text: 'It is waiting for your review.', usage: { inputTokens: 1400, outputTokens: 12, costUsd: 0.0001 }, provider: 'Cohere' },
    ]);
    await drain(service.runTurn({ text: 'Is the report done?', conversationId: 'conv-7' }));

    expect(records).toEqual([
      {
        conversationId: 'conv-7',
        end: 'answered',
        asked: 'Is the report done?',
        answer: 'It is waiting for your review.',
        tools: ['read_task'],
        model: 'test/model',
        provider: 'Cohere',
        steps: 2,
        firstTextMs: 0,
        totalMs: 0,
        inputTokens: 2400,
        outputTokens: 42,
        costUsd: 0.0003,
        costBasis: 'reported',
        askedWords: 4,
        answerWords: 6,
      },
    ]);
  });

  test('records costBasis on operator turns even when costUsd is null', async () => {
    const { service, records } = setup([
      { text: 'No cost reported.', usage: { inputTokens: 100, outputTokens: 10, costUsd: null } },
    ]);
    await drain(service.runTurn({ text: 'Status?', conversationId: 'conv-basis' }));
    expect(records[0]).toMatchObject({ costBasis: 'none' });
    expect(records[0]).not.toHaveProperty('costUsd');
  });

  test('the record carries the turn\'s real timings', async () => {
    const { service, records } = setup([{ calls: [{ name: 'read_board' }], advanceMs: 700 }, { text: 'One task.', advanceMs: 400 }]);
    await drain(service.runTurn({ text: 'How many?', conversationId: 'c1' }));
    expect(records[0]).toMatchObject({ firstTextMs: 1100, totalMs: 1100 });
  });

  test('a remembered message is cut to its length limit', async () => {
    const { service, model } = setup([{ text: 'so it goes. '.repeat(MAX_HISTORY_MESSAGE_CHARS / 10) }, { text: 'ok' }]);
    await drain(service.runTurn({ text: 'long one', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'next', conversationId: 'c1' }));
    const remembered = model.requests[1]!.messages[2] as { content: string };
    expect(remembered.content).toHaveLength(MAX_HISTORY_MESSAGE_CHARS);
  });

  test('only the most recently used conversations are kept', async () => {
    const total = MAX_CONVERSATIONS + 1;
    const { service, model } = setup([...Array.from({ length: total }, () => ({ text: 'noted' })), { text: 'again' }, { text: 'again' }]);
    for (let i = 0; i < total; i++) await drain(service.runTurn({ text: `hello ${i}`, conversationId: `c${i}` }));
    // The first conversation was the least recently used, so it was forgotten; the last one was kept.
    await drain(service.runTurn({ text: 'still there?', conversationId: 'c0' }));
    await drain(service.runTurn({ text: 'still there?', conversationId: `c${total - 1}` }));
    expect(model.requests[total]!.messages.slice(1)).toEqual([{ role: 'user', content: 'still there?' }]);
    expect(model.requests[total + 1]!.messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  test('secrets are hidden in the record, in the question and in the answer', async () => {
    const { service, records } = setup([{ text: `The token is ${SECRET}.` }]);
    await drain(service.runTurn({ text: `Is ${SECRET} still valid?`, conversationId: 'c1' }));
    expect(JSON.stringify(records)).not.toContain(SECRET);
    expect(records[0]!.asked).toContain('[redacted]');
    expect(records[0]!.answer).toContain('[redacted]');
  });

  test('counts turns apart from the helper model: by ending, with model calls, tokens and cost', async () => {
    const { service } = setup([
      { text: 'One.', usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.0002 }, advanceMs: 900 },
      { fail: new LucyModelError('network', 'down'), advanceMs: 300 },
    ]);
    await drain(service.runTurn({ text: 'a', conversationId: 'c1' }));
    await drain(service.runTurn({ text: 'b', conversationId: 'c1' }));

    expect(getLucyOperatorDiagnosticsSnapshot(123)).toEqual({
      schemaVersion: 'lucy-operator-diagnostics.v1',
      generatedAt: 123,
      turns: 2,
      byEnd: { answered: 1, error: 1 },
      boardReplies: 0,
      budgetBoardReplies: 0,
      modelCalls: 2,
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 10,
      costUsd: 0.0002,
      turnsWithCost: 1,
      spent24hUsd: 0.0002,
      spent30dUsd: 0.0002,
      reportedCostUsd: 0.0002,
      estimatedCostUsd: 0,
      monthlyBudgetUsd: 20,
      dailyBurstBudgetUsd: 2,
      budgetState: 'ok',
      costBasis: 'reported',
      proactivePaused: false,
      turns30d: 2,
      writerCalls30d: 0,
      liveCalls30d: 0,
      inputTokens30d: 100,
      cachedInputTokens30d: 0,
      outputTokens30d: 10,
      averageTurnMs: 600,
      maxTurnMs: 900,
      // Only the turn that said something counts toward the first-text average.
      averageFirstTextMs: 900,
    });
  });
});

describe('when her model fails (R8-F10)', () => {
  const REASON = "My language model is not answering: OpenRouter's provider Sail Research is rate-limited (429).";
  const rateLimited = () => new LucyModelError('provider', 'OpenRouter: Sail Research answered 429', 429, { providerName: 'Sail Research', status: 429 });

  function failing() {
    const records: LucyOperatorTurnRecordInput[] = [];
    let clock = 1_000_000;
    const health = createLucyModelHealth(() => clock);
    let modelCalls = 0;
    let fail = true;
    const model = health.guard(async function* () {
      modelCalls += 1;
      if (fail) throw rateLimited();
      yield { type: 'text', delta: 'Back again.' };
      yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } };
    });
    const requests: Array<{ messages: readonly unknown[] }> = [];
    const service = createLucyOperator({
      model: (request) => { requests.push(request); return model(request); },
      modelName: 'test/model',
      source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Bake-off report' })] }),
      briefing: () => ({ tasks: [{ id: 'aaaa1111', name: 'Bake-off report', status: 'inProgress', attention: 'wants_review' }], asks: [] }),
      onModelFailure: (err) => health.recordFailure(err),
      log: { recordSaid: () => {}, recordLiveTurn: () => {}, recordOperatorTurn: (r) => { records.push(r); }, recordUi: () => {}, flush: async () => {} },
      now: () => clock,
      warn: () => {},
    });
    return { service, health, records, requests, calls: () => modelCalls, heal: () => { fail = false; }, advance: (ms: number) => { clock += ms; } };
  }

  test('the reply is marked as from the board, logged as a fallback, and not kept as something she said', async () => {
    const t = failing();
    const events = await drain(t.service.runTurn({ text: 'What needs me?', conversationId: 'c1' }));
    const done = events.at(-1) as Extract<LucyTurnEvent, { type: 'done' }>;
    expect(done).toMatchObject({ end: 'answered', source: 'board', reason: REASON });
    expect(events.map((e) => (e.type === 'text' ? e.delta : '')).join('')).toContain('From the board: Bake-off report says it is finished and wants your review.');
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({ end: 'answered', fallback: 'board', reason: REASON });
    // The in-memory counts show the failing model too: a board reply is `answered`, and is also counted by itself (#4272).
    expect(getLucyOperatorDiagnosticsSnapshot()).toMatchObject({ turns: 1, byEnd: { answered: 1 }, boardReplies: 1 });

    // The next turn of the conversation starts with an empty history: the board reply was not stored.
    t.heal();
    t.advance(60_000);
    await drain(t.service.runTurn({ text: 'And now?', conversationId: 'c1' }));
    expect(t.requests.at(-1)!.messages.slice(1)).toEqual([{ role: 'user', content: 'And now?' }]);
    expect(t.records[1]!.fallback).toBeUndefined();
  });

  test('after two failures the breaker answers from the board without calling the model, then closes after a success', async () => {
    const t = failing();
    await drain(t.service.runTurn({ text: 'one', conversationId: 'c1' }));
    await drain(t.service.runTurn({ text: 'two', conversationId: 'c1' }));
    expect(t.calls()).toBe(2);
    expect(t.health.snapshot().breakerOpen).toBe(true);

    const events = await drain(t.service.runTurn({ text: 'three', conversationId: 'c1' }));
    expect(t.calls()).toBe(2); // the model was not called
    const done = events.at(-1) as Extract<LucyTurnEvent, { type: 'done' }>;
    expect(done).toMatchObject({ end: 'answered', source: 'board' });
    expect(done.reason).toBe(`${REASON} I will not ask it again for a minute.`);
    expect(done.totalMs).toBeLessThan(1000);

    t.heal();
    t.advance(60_000);
    const back = await drain(t.service.runTurn({ text: 'four', conversationId: 'c1' }));
    expect(back.map((e) => (e.type === 'text' ? e.delta : '')).join('')).toBe('Back again.');
    expect(t.health.snapshot().breakerOpen).toBe(false);
  });

  test('a model that goes silent: two turns end at the silence deadline, then the breaker is open and a third turn does not call the model', async () => {
    vi.useFakeTimers();
    try {
      const health = createLucyModelHealth();
      let modelCalls = 0;
      const model = health.guard(async function* (request) {
        modelCalls += 1;
        await new Promise<void>((resolve) => request.signal?.addEventListener('abort', () => resolve(), { once: true }));
        throw new LucyModelError('aborted', 'cancelled');
      });
      const service = createLucyOperator({
        model,
        modelName: 'test/model',
        source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Bake-off report' })] }),
        briefing: () => ({ tasks: [{ id: 'aaaa1111', name: 'Bake-off report', status: 'inProgress', attention: 'wants_review' }], asks: [] }),
        onModelFailure: (err) => health.recordFailure(err),
        warn: () => {},
      });
      const silentTurn = async (text: string): Promise<LucyTurnEvent[]> => {
        const pending = drain(service.runTurn({ text, conversationId: 'c1' }));
        await vi.advanceTimersByTimeAsync(12_000);
        return pending;
      };
      for (const text of ['one', 'two']) {
        const events = await silentTurn(text);
        expect(events.at(-1)).toMatchObject({ type: 'done', end: 'answered', source: 'board', reason: 'My language model is not answering: it sent nothing in 12 seconds.' });
      }
      expect(modelCalls).toBe(2);
      expect(health.snapshot()).toMatchObject({ breakerOpen: true, lastFailure: 'My language model is not answering: it sent nothing in 12 seconds.' });
      expect(health.snapshot().lastFailureAt).not.toBeNull();

      const third = await drain(service.runTurn({ text: 'three', conversationId: 'c1' }));
      expect(modelCalls).toBe(2); // not called
      expect(third.at(-1)).toMatchObject({ type: 'done', end: 'answered', source: 'board' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('one thread, kept across a restart (#4394)', () => {
  const memoryStore = () => {
    let saved: ReadonlyArray<{ id: string; messages: Array<{ role: 'user' | 'assistant'; content: string; note?: true }>; lastUsedAt: number; lastReplyAt?: number }> = [];
    return {
      loadConversations: () => saved.map((c) => ({ ...c, messages: [...c.messages] })),
      saveConversations: (list: typeof saved) => { saved = list; },
      get saved() { return saved; },
    };
  };
  const build = (store: ReturnType<typeof memoryStore>, steps: ScriptedStep[], clock = { now: 1_000_000 }) => {
    const model = scriptedModel(steps);
    const service = createLucyOperator({ model: model.port, modelName: 'test/model', source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Bake-off report' })] }), store, now: () => clock.now, warn: () => {} });
    return { service, model };
  };

  test('Talk and a typed tab share what was said; an unrelated id does not', async () => {
    const store = memoryStore();
    const { service, model } = build(store, [{ text: 'Fine.' }, { text: 'Yes.' }, { text: 'Hi.' }]);
    await drain(service.runTurn({ text: 'Is it done?', conversationId: 'live-1111' }));
    await drain(service.runTurn({ text: 'And now?', conversationId: 'typed-abcd' }));
    await drain(service.runTurn({ text: 'Other', conversationId: 'c9' }));
    expect(model.requests[1]!.messages.slice(1).map((m) => m.content)).toEqual(['Is it done?', 'Fine.', 'And now?']);
    expect(model.requests[2]!.messages.slice(1).map((m) => m.content)).toEqual(['Other']);
  });

  test('a restarted service still has the conversation, under a new voice or typed id', async () => {
    const store = memoryStore();
    const first = build(store, [{ text: 'It waits for review.' }]);
    await drain(first.service.runTurn({ text: 'Is the report done?', conversationId: 'live-1111' }));
    expect(store.saved).toHaveLength(1);

    const second = build(store, [{ text: 'Yes.' }]);
    await drain(second.service.runTurn({ text: 'Really?', conversationId: 'typed-zzzz' }));
    expect(second.model.requests[0]!.messages.slice(1).map((m) => m.content)).toEqual(['Is the report done?', 'It waits for review.', 'Really?']);
  });

  test('a conversation older than the retention period is not restored', async () => {
    const store = memoryStore();
    const first = build(store, [{ text: 'Old answer.' }], { now: 1_000_000 });
    await drain(first.service.runTurn({ text: 'Old question', conversationId: 'typed-a' }));
    const second = build(store, [{ text: 'Fresh.' }], { now: 1_000_000 + CONVERSATION_TTL_MS + 1 });
    await drain(second.service.runTurn({ text: 'New question', conversationId: 'typed-a' }));
    expect(second.model.requests[0]!.messages.slice(1).map((m) => m.content)).toEqual(['New question']);
  });
});

describe('thread() for a second device (#4394)', () => {
  test('returns the shared history with secrets hidden, and nothing for an empty or expired one', async () => {
    const { service, advance } = setup([{ text: `Your key ${SECRET} is not stored.` }]);
    expect(service.thread()).toEqual({ messages: [], lastUsedAt: 0 });
    service.rememberSaid!('live-1', '[Nobody spoke.]', 'Cleanup needs you.');
    await drain(service.runTurn({ text: 'What is my key?', conversationId: 'typed-abc' }));
    const thread = service.thread();
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(thread.messages[0]).toEqual({ role: 'user', text: '[Nobody spoke.]', note: true });
    expect(JSON.stringify(thread)).not.toContain(SECRET);
    advance(CONVERSATION_TTL_MS + 1);
    expect(service.thread()).toEqual({ messages: [], lastUsedAt: 0 });
  });
});

describe('a look-only turn (issue #4393)', () => {
  function withControllers() {
    const handled = { handled: true as const, say: 'Launched.', ignored: false };
    const launch = { handleReply: vi.fn(async () => handled), propose: vi.fn(), noteSpeaking: vi.fn(), closeConversation: vi.fn() };
    const actions = { handleReply: vi.fn(async () => handled), noteSpeaking: vi.fn(), closeConversation: vi.fn() };
    const model = scriptedModel([{ text: 'Looking.' }, { text: 'Looking.' }]);
    const service = createLucyOperator({
      model: model.port, modelName: 'test/model', source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Bake-off report' })] }),
      launch: launch as never, actions: actions as never, warn: () => {},
    });
    return { service, model, launch, actions };
  }

  test('"go" does not confirm a card, and she is given no tool that proposes one', async () => {
    const { service, model, launch, actions } = withControllers();
    const events = await drain(service.runTurn({ text: 'go', conversationId: 'tg-1' }, undefined, { lookOnly: true }));
    expect(launch.handleReply).not.toHaveBeenCalled();
    expect(actions.handleReply).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'launch' || event.type === 'action')).toBe(false);
    const names = (model.requests[0]!.tools ?? []).map((tool: { name?: string; function?: { name: string } }) => tool.function?.name ?? tool.name);
    expect(names).toContain('read_board');
    expect(names.some((name) => name?.startsWith('propose_'))).toBe(false);
  });

  test('an ordinary turn still lets "go" confirm a card', async () => {
    const { service, actions } = withControllers();
    const events = await drain(service.runTurn({ text: 'go', conversationId: 'c1' }));
    expect(actions.handleReply).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.type === 'text' && event.delta === 'Launched.')).toBe(true);
  });
});

describe('a scoped turn (issue #4393)', () => {
  const inside = boardTask({ id: 'aaaa1111', name: 'Allowed work' });
  const outside = boardTask({ id: 'bbbb2222', name: 'Secret project' });
  const make = (scopeSource?: (cwds: readonly string[]) => ReturnType<typeof fakeSource>) => {
    const model = scriptedModel([{ text: 'Done.' }]);
    const service = createLucyOperator({
      model: model.port, modelName: 'test/model', source: fakeSource({ tasks: [inside, outside] }),
      unprompted: () => [{ text: 'Secret project failed.', at: 1, tasks: [{ id: 'bbbb2222', name: 'Secret project' }] }],
      ...(scopeSource ? { scopeSource } : {}), warn: () => {},
    });
    return { service, model };
  };

  test('her board comes from the scoped source and she is told nothing she said unprompted', async () => {
    const seen: string[][] = [];
    const { service, model } = make((cwds) => { seen.push([...cwds]); return fakeSource({ tasks: [inside] }); });
    await drain(service.runTurn({ text: 'what is up?', conversationId: 'tg-1' }, undefined, { lookOnly: true, scope: { allowedCwds: ['/srv/work/kookr'] } }));
    expect(seen).toEqual([['/srv/work/kookr']]);
    const prompt = String(model.requests[0]!.messages[0]!.content);
    expect(prompt).toContain('Allowed work');
    expect(prompt).not.toContain('Secret project');
    expect(prompt).toMatch(/Telegram chat/);
  });

  test('without a scoped source the turn fails and no model is called', async () => {
    const { service, model } = make();
    const events = await drain(service.runTurn({ text: 'what is up?', conversationId: 'tg-1' }, undefined, { lookOnly: true, scope: { allowedCwds: ['/srv/work/kookr'] } }));
    expect(events).toEqual([expect.objectContaining({ type: 'done', end: 'error' })]);
    expect(model.requests).toHaveLength(0);
  });

  test('when her model fails on the first call, the reply is not written from the unscoped briefing', async () => {
    const model = scriptedModel([{ fail: new LucyModelError('network', 'down') }]);
    const briefing = vi.fn(() => ({ tasks: [{ id: 'bbbb2222', name: 'Secret project', status: 'inProgress', needsOperator: true }] }) as never);
    const service = createLucyOperator({
      model: model.port, modelName: 'test/model', source: fakeSource({ tasks: [inside, outside] }), scopeSource: () => fakeSource({ tasks: [inside] }), briefing, warn: () => {},
    });
    const events = await drain(service.runTurn({ text: 'what is up?', conversationId: 'tg-1' }, undefined, { lookOnly: true, scope: { allowedCwds: ['/srv/work/kookr'] } }));
    expect(briefing).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain('Secret project');
    expect(events.at(-1)).toMatchObject({ type: 'done', end: 'error' });
  });

  test('a scoped turn is not offered the standing-order proposal an ordinary turn gets', async () => {
    const standingOrderProposals = { propose: vi.fn(), confirm: vi.fn(), decline: vi.fn() } as never;
    const toolNames = (request: { tools?: ReadonlyArray<{ name?: string; function?: { name: string } }> }) =>
      (request.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
    const run = async (conversationId: string, context?: Parameters<ReturnType<typeof createLucyOperator>['runTurn']>[2]) => {
      const model = scriptedModel([{ text: 'Done.' }]);
      const service = createLucyOperator({
        model: model.port, modelName: 'test/model', source: fakeSource({ tasks: [inside] }), scopeSource: () => fakeSource({ tasks: [inside] }),
        standingOrderProposals, warn: () => {},
      });
      await drain(service.runTurn({ text: 'always tell me first', conversationId }, undefined, context));
      return model.requests[0]!;
    };
    const scoped = await run('tg-1', { lookOnly: true, scope: { allowedCwds: ['/srv/work/kookr'] } });
    expect(toolNames(scoped)).not.toContain('propose_standing_order');
    expect(String(scoped.messages[0]!.content)).not.toContain('propose_standing_order');
    const ordinary = await run('c1');
    expect(toolNames(ordinary)).toContain('propose_standing_order');
  });

  test('an ordinary turn sees the whole board and does not mention Telegram', async () => {
    const { service, model } = make();
    await drain(service.runTurn({ text: 'what is up?', conversationId: 'c1' }));
    const prompt = String(model.requests[0]!.messages[0]!.content);
    expect(prompt).toContain('Secret project');
    expect(prompt).not.toMatch(/Telegram chat/);
  });
});

describe('monthly budget hard cap (issue #4390)', () => {
  test('short-circuits turns to boardReply without calling the model while deterministic confirmations keep working', async () => {
    const model = scriptedModel([{ text: 'should never run' }]);
    const launch = {
      handleReply: vi.fn(async (_cid: string, text: string) => (
        text === 'go'
          ? { handled: true as const, say: 'Launched.', outcome: { outcome: 'launched' as const, taskId: 't1' } }
          : { handled: false as const }
      )),
    } as never;
    const service = createLucyOperator({
      model: model.port,
      modelName: 'deepseek-ai/DeepSeek-V4.1-Flash-Fast',
      source: fakeSource({ tasks: [boardTask({ id: 'aaaa1111', name: 'Report' })] }),
      briefing: () => ({ tasks: [{ id: 'aaaa1111', name: 'Report', status: 'inProgress', attention: 'wants_review' }], asks: [] }),
      launch,
      budget: () => ({ state: 'hard_cap', spent24hUsd: 2, spent30dUsd: 20, monthlyBudgetUsd: 20, dailyBurstBudgetUsd: 2 }),
      warn: () => {},
    });

    const boardEvents = await drain(service.runTurn({ text: 'what is running?', conversationId: 'c1' }));
    expect(model.requests).toHaveLength(0);
    expect(boardEvents.at(-1)).toMatchObject({ type: 'done', end: 'answered', source: 'board', steps: 0 });
    expect(boardEvents.map((e) => (e.type === 'text' ? e.delta : '')).join('')).toContain('Monthly Lucy budget reached');

    // Deterministic confirmation runs before runLucyTurn and still works under hard_cap.
    const confirmEvents = await drain(service.runTurn({ text: 'go', conversationId: 'c1' }));
    expect(model.requests).toHaveLength(0);
    expect(confirmEvents.some((e) => e.type === 'text' && e.delta === 'Launched.')).toBe(true);

    const snap = getLucyOperatorDiagnosticsSnapshot(1000);
    expect(snap.boardReplies).toBe(1);
    expect(snap.budgetBoardReplies).toBe(1);
    expect(snap.byEnd).toEqual({ answered: 1 });
  });
});
