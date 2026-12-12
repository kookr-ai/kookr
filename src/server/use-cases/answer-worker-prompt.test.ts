import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../shared/contracts/agent-events.js';
import {
  AnswerRefusedError,
  createWorkerPromptAnswerer,
  readLivePrompt,
  readMenuRows,
  type AnswerWorkerPromptDeps,
} from './answer-worker-prompt.js';

const SESSION = 'kookr-w1';

const QUESTION = {
  questions: [{
    question: 'Which color?',
    header: 'Color',
    multiSelect: false,
    options: [
      { label: 'Red', description: 'Choose red' },
      { label: 'Green', description: 'Choose green' },
    ],
  }],
};

function menuPane(cursor = 1, rows: string[] = ['Red', 'Green', 'Type something else']): string {
  return [
    'Some earlier numbered list from the agent:',
    '  1. Not the menu',
    '  2. Also not',
    '',
    '  Ask · Color',
    '',
    '  Which color?',
    ...rows.map((r, i) => `  ${i + 1 === cursor ? '❯' : ' '} ${i + 1}. ${r}${i < 2 ? `\n       Choose ${r.toLowerCase()}` : ''}`),
    '',
    '  ↑/↓ to navigate · enter to select · esc to cancel',
  ].join('\n');
}

function askEvent(toolInput: unknown = QUESTION): AgentEvent {
  return { type: 'permission_request', sessionId: SESSION, toolName: 'AskUserQuestion', toolInput } as AgentEvent;
}

interface Harness {
  deps: AnswerWorkerPromptDeps;
  event: { current: AgentEvent | undefined };
  pane: { current: string | string[] };
  keystroke: ReturnType<typeof vi.fn>;
  sendInput: ReturnType<typeof vi.fn>;
  markInputReceived: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function harness(): Harness {
  const event = { current: askEvent() as AgentEvent | undefined };
  const pane = { current: menuPane() as string | string[] };
  const keystroke = vi.fn(async () => undefined);
  const sendInput = vi.fn(async () => undefined);
  const markInputReceived = vi.fn(() => true);
  const log = vi.fn(async () => undefined);
  const captures: { n: number } = { n: 0 };
  return {
    event, pane, keystroke, sendInput, markInputReceived, log,
    deps: {
      monitor: { getLiveChoiceEvent: () => event.current, markInputReceived } as never,
      adapter: {
        captureDisplay: async () => {
          const p = pane.current;
          if (typeof p === 'string') return p;
          const out = p[Math.min(captures.n, p.length - 1)];
          captures.n += 1;
          return out;
        },
        sendKeystroke: keystroke,
        sendInput,
      } as never,
      interactionLog: { append: log } as never,
      settleMs: 0,
      settleReads: 2,
    },
  };
}

describe('readLivePrompt', () => {
  it('reads the question, options and a stable prompt id', () => {
    const h = harness();
    const a = readLivePrompt(h.deps.monitor, SESSION);
    expect(a).not.toBeInstanceOf(AnswerRefusedError);
    if (a instanceof AnswerRefusedError) return;
    expect(a.question).toBe('Which color?');
    expect(a.options.map((o) => o.label)).toEqual(['Red', 'Green']);
    const b = readLivePrompt(h.deps.monitor, SESSION);
    expect(b).toMatchObject({ promptId: a.promptId });
    h.event.current = askEvent({ questions: [{ ...QUESTION.questions[0], question: 'Which shape?' }] });
    expect((readLivePrompt(h.deps.monitor, SESSION) as { promptId: string }).promptId).not.toBe(a.promptId);
  });

  it.each([
    ['no dialog open', undefined, 'no_live_prompt'],
    ['a tool-approval prompt', { type: 'permission_request', sessionId: SESSION, toolName: 'Bash', toolInput: { command: 'ls' } } as AgentEvent, 'tool_approval'],
    ['a two-question form', askEvent({ questions: [QUESTION.questions[0], QUESTION.questions[0]] }), 'unsupported_prompt'],
    ['a multi-select question', askEvent({ questions: [{ ...QUESTION.questions[0], multiSelect: true }] }), 'unsupported_prompt'],
    ['an unreadable question', askEvent({}), 'unsupported_prompt'],
  ])('refuses %s', (_name, ev, code) => {
    const h = harness();
    h.event.current = ev;
    const r = readLivePrompt(h.deps.monitor, SESSION);
    expect(r).toBeInstanceOf(AnswerRefusedError);
    expect((r as AnswerRefusedError).code).toBe(code);
  });
});

describe('readMenuRows', () => {
  it('finds the last menu and skips an earlier numbered list in the agent output', () => {
    const live = readLivePrompt(harness().deps.monitor, SESSION) as never;
    const rows = readMenuRows(menuPane(2), live);
    expect(rows.map((r) => [r.number, r.text, r.cursor])).toEqual([
      [1, 'Red', false],
      [2, 'Green', true],
      [3, 'Type something else', false],
    ]);
  });

  it('keeps counting through a separator before the last rows', () => {
    const live = readLivePrompt(harness().deps.monitor, SESSION) as never;
    const pane = `${menuPane()}\n${'─'.repeat(40)}\n  4. Chat about this`;
    expect(readMenuRows(pane, live).map((r) => r.number)).toEqual([1, 2, 3, 4]);
  });
});

describe('answer: option', () => {
  it('presses the option number and nothing else, then records the answer', async () => {
    const h = harness();
    const a = createWorkerPromptAnswerer(h.deps);
    const live = a.peek(SESSION) as { promptId: string };
    const result = await a.answer(SESSION, { option: 2, promptId: live.promptId }, 'cli');
    expect(h.keystroke).toHaveBeenCalledTimes(1);
    expect(h.keystroke).toHaveBeenCalledWith(SESSION, '2');
    expect(h.sendInput).not.toHaveBeenCalled();
    expect(result).toMatchObject({ option: { number: 2, label: 'Green' } });
    expect(h.markInputReceived).toHaveBeenCalledWith(SESSION);
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ type: 'user_input', agentId: SESSION, actor: 'cli', content: '[answer: option 2 Green]' }));
  });

  it('refuses a stale prompt id without touching the screen', async () => {
    const h = harness();
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option: 1, promptId: 'deadbeef0000' }))
      .rejects.toMatchObject({ code: 'stale_prompt' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it.each([0, 3, 1.5, -1])('refuses option %s out of range', async (option) => {
    const h = harness();
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option })).rejects.toMatchObject({ code: 'invalid_option' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it('refuses when both or neither of option and text are given', async () => {
    const h = harness();
    const a = createWorkerPromptAnswerer(h.deps);
    await expect(a.answer(SESSION, {})).rejects.toMatchObject({ code: 'invalid_option' });
    await expect(a.answer(SESSION, { option: 1, text: 'x' })).rejects.toMatchObject({ code: 'invalid_option' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it('refuses a tool-approval prompt', async () => {
    const h = harness();
    h.event.current = { type: 'permission_request', sessionId: SESSION, toolName: 'Bash', toolInput: {} } as AgentEvent;
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option: 1 })).rejects.toMatchObject({ code: 'tool_approval' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it.each([
    ['a blank screen', ''],
    ['another menu with different labels', menuPane(1, ['Alpha', 'Beta', 'Type something else'])],
    ['an unrecognised screen with no numbered rows', 'Thinking…\n'],
  ])('sends nothing when the screen shows %s', async (_name, pane) => {
    const h = harness();
    h.pane.current = pane;
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option: 1 })).rejects.toMatchObject({ code: 'screen_not_recognised' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it('refuses and presses nothing when the question changes between the screen read and the key press', async () => {
    const h = harness();
    const other = askEvent({ questions: [{ ...QUESTION.questions[0], question: 'Which shape?' }] });
    // The screen read happens between the first and the second look at the live question.
    const realCapture = h.deps.adapter.captureDisplay.bind(h.deps.adapter);
    (h.deps.adapter as { captureDisplay: (id: string) => Promise<string> }).captureDisplay = async (id: string) => {
      h.event.current = other;
      return realCapture(id);
    };
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option: 1 })).rejects.toMatchObject({ code: 'stale_prompt' });
    expect(h.keystroke).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  it('refuses a second answer while one is in progress, so two callers never press keys into one menu', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.keystroke.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const a = createWorkerPromptAnswerer(h.deps);
    const first = a.answer(SESSION, { option: 1 });
    await new Promise((r) => setTimeout(r, 0));
    await expect(a.answer(SESSION, { option: 2 })).rejects.toMatchObject({ code: 'answer_in_flight' });
    release();
    await first;
    expect(h.keystroke).toHaveBeenCalledTimes(1);
  });

  it('reports a keystroke failure and records nothing', async () => {
    const h = harness();
    h.keystroke.mockRejectedValueOnce(new Error('dtach gone'));
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { option: 1 })).rejects.toMatchObject({ code: 'send_failed' });
    expect(h.log).not.toHaveBeenCalled();
    expect(h.markInputReceived).not.toHaveBeenCalled();
  });
});

describe('answer: text', () => {
  it('presses the text row, waits for the cursor on it, then types and submits with a pane re-check', async () => {
    const h = harness();
    // 1st capture: the menu; then the screen after the key press (cursor moved to row 3); then the beforeSubmit re-check.
    h.pane.current = [menuPane(1), menuPane(3), menuPane(3)];
    const a = createWorkerPromptAnswerer(h.deps);
    const result = await a.answer(SESSION, { text: 'Teal blue' }, 'cli');
    expect(h.keystroke).toHaveBeenCalledWith(SESSION, '3');
    expect(h.sendInput).toHaveBeenCalledTimes(1);
    const [session, text, opts] = h.sendInput.mock.calls[0] as unknown as [string, string, { beforeSubmit: () => Promise<boolean> }];
    expect([session, text]).toEqual([SESSION, 'Teal blue']);
    expect(result).toMatchObject({ text: 'Teal blue' });
    // The re-check passes while the cursor is on the text row and vetoes Enter once it is not.
    h.pane.current = menuPane(3);
    expect(await opts.beforeSubmit()).toBe(true);
    h.pane.current = menuPane(1);
    expect(await opts.beforeSubmit()).toBe(false);
  });

  it('does not type when the cursor never reaches the text row', async () => {
    const h = harness();
    h.pane.current = menuPane(1);
    // First read passes (menu shown); the key press leaves the cursor on row 1.
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { text: 'hello' })).rejects.toMatchObject({ code: 'text_entry_not_recognised' });
    expect(h.keystroke).toHaveBeenCalledTimes(1);
    expect(h.sendInput).not.toHaveBeenCalled();
  });

  it('refuses text when the menu has no type-something row after the options', async () => {
    const h = harness();
    h.pane.current = menuPane(1).replace('Type something else', 'Chat about this');
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { text: 'hello' })).rejects.toMatchObject({ code: 'screen_not_recognised' });
    expect(h.keystroke).not.toHaveBeenCalled();
  });

  it('refuses empty text', async () => {
    const h = harness();
    await expect(createWorkerPromptAnswerer(h.deps).answer(SESSION, { text: '   ' })).rejects.toMatchObject({ code: 'invalid_option' });
  });
});
