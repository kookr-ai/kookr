/**
 * Answer a worker's multiple-choice question (`AskUserQuestion` menu) with an
 * explicit option or free text, for `kookr answer` (RFC attachable-task-supervisor, P3a).
 *
 * `kookr reply` refuses to type into a choice dialog, because text plus Enter
 * there silently picks the highlighted option (issue #3513). That left a
 * supervisor with no way to answer a worker's menu except escalating it. This
 * use-case is the safe way through: it answers only when ALL hold, and
 * otherwise changes nothing.
 *
 *  1. The agent's live dialog is an `AskUserQuestion` with exactly one,
 *     single-select question. Tool-approval prompts and multi-question or
 *     multi-select forms are refused (fail closed): there is no never-policy yet
 *     to judge a tool call, so a human answers those.
 *  2. The caller's `promptId` (printed by `kookr peek`) still names the live
 *     question, so a reply meant for an old question never answers a new one.
 *  3. A fresh pane capture positively shows the numbered menu, with the label
 *     of the option about to be pressed, so a screen the server does not
 *     recognise is never typed into.
 *
 * Pressing an option's number key selects and submits it (verified against
 * Claude Code 2.1.x): no Enter is sent. Free text presses the menu's last
 * "type something" row, checks the cursor is on that row, then types the text
 * and submits it with a pane re-check just before Enter.
 */

import { createHash } from 'node:crypto';

import type { AgentAdapter } from '../../adapters/agent-adapter.js';
import type { DeferredInteractionLogWriter } from '../../core/interaction-log.js';
import { nowISO } from '../../core/interaction-log.js';
import type { Monitor } from '../../core/monitor.js';

export interface PromptOption {
  label: string;
  description?: string;
}

/** What `GET /api/agents/:id/prompt` returns for a live, answerable question. */
export interface LivePrompt {
  /** Names this exact question; pass it back as `promptId` so a stale answer is refused. */
  promptId: string;
  question: string;
  header?: string;
  options: PromptOption[];
}

export type AnswerRefusalCode =
  | 'no_live_prompt'
  | 'tool_approval'
  | 'unsupported_prompt'
  | 'stale_prompt'
  | 'invalid_option'
  | 'screen_not_recognised'
  | 'text_entry_not_recognised'
  | 'answer_in_flight'
  | 'send_failed';

export class AnswerRefusedError extends Error {
  constructor(readonly code: AnswerRefusalCode, message: string) {
    super(message);
    this.name = 'AnswerRefusedError';
  }
}

export interface AnswerRequest {
  /** 1-based option number, as `kookr peek` lists them. */
  option?: number;
  text?: string;
  promptId?: string;
}

export interface AnswerResult {
  promptId: string;
  /** The option pressed, or undefined for a free-text answer. */
  option?: { number: number; label: string };
  text?: string;
}

export interface AnswerWorkerPromptDeps {
  monitor: Pick<Monitor, 'getLiveChoiceEvent' | 'markInputReceived'>;
  adapter: Pick<AgentAdapter, 'captureDisplay' | 'sendKeystroke' | 'sendInput'>;
  interactionLog?: DeferredInteractionLogWriter;
  /** Pause between pressing a key and re-reading the screen, and the number of re-reads. Tests set 0. */
  settleMs?: number;
  settleReads?: number;
}

const DEFAULT_SETTLE_MS = 150;
const DEFAULT_SETTLE_READS = 6;

/** One menu row read off the pane. */
interface PaneRow {
  number: number;
  text: string;
  cursor: boolean;
}

const ROW_RE = /^\s*([❯>])?\s*(\d+)\.\s+(.*\S)\s*$/u;

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function stableStringify(value: unknown): string {
  if (value === undefined) return '"__undefined__"';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

type ParsedQuestion =
  | { kind: 'ok'; prompt: LivePrompt }
  | { kind: 'unsupported'; reason: string };

function parseQuestion(sessionId: string, toolInput: unknown): ParsedQuestion {
  const questions = toolInput && typeof toolInput === 'object' ? (toolInput as { questions?: unknown }).questions : undefined;
  if (!Array.isArray(questions) || questions.length === 0) return { kind: 'unsupported', reason: 'the question could not be read' };
  if (questions.length > 1) return { kind: 'unsupported', reason: `the form has ${questions.length} questions; answer it in the dashboard` };
  const q = questions[0] as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown };
  if (q.multiSelect === true) return { kind: 'unsupported', reason: 'the question allows several answers; answer it in the dashboard' };
  if (typeof q.question !== 'string' || !Array.isArray(q.options) || q.options.length === 0) {
    return { kind: 'unsupported', reason: 'the question could not be read' };
  }
  const options: PromptOption[] = [];
  for (const raw of q.options) {
    const o = raw as { label?: unknown; description?: unknown };
    if (typeof o?.label !== 'string' || o.label.trim() === '') return { kind: 'unsupported', reason: 'an option has no label' };
    options.push({ label: o.label, ...(typeof o.description === 'string' ? { description: o.description } : {}) });
  }
  const promptId = createHash('sha256').update(`${sessionId}\u0000${stableStringify(toolInput)}`).digest('hex').slice(0, 12);
  return {
    kind: 'ok',
    prompt: { promptId, question: q.question, ...(typeof q.header === 'string' ? { header: q.header } : {}), options },
  };
}

/** The agent's live question, or why there is none. Never throws. */
export function readLivePrompt(
  monitor: Pick<Monitor, 'getLiveChoiceEvent'>,
  sessionId: string,
): LivePrompt | AnswerRefusedError {
  const event = monitor.getLiveChoiceEvent(sessionId);
  if (!event) return new AnswerRefusedError('no_live_prompt', 'the agent is not showing a question or permission prompt');
  if (event.type !== 'permission_request' && event.type !== 'tool_use') {
    return new AnswerRefusedError('no_live_prompt', 'the agent is not showing a question or permission prompt');
  }
  if (event.toolName !== 'AskUserQuestion') {
    return new AnswerRefusedError(
      'tool_approval',
      `the agent is asking permission to run ${event.toolName}, not asking a question. Kookr does not answer tool approvals yet: escalate it to the operator.`,
    );
  }
  const parsed = parseQuestion(sessionId, event.toolInput);
  if (parsed.kind === 'unsupported') return new AnswerRefusedError('unsupported_prompt', parsed.reason);
  return parsed.prompt;
}

/**
 * The numbered rows of the menu on screen: from the LAST "1." row that is
 * followed by the question's options, collecting numbered rows in order and
 * ignoring description and separator lines between them. Earlier numbered lists
 * in the agent's output above the menu are skipped.
 */
export function readMenuRows(pane: string, prompt: LivePrompt): PaneRow[] {
  const rows: Array<PaneRow & { line: number }> = [];
  pane.split('\n').forEach((raw, line) => {
    const m = ROW_RE.exec(raw);
    if (m) rows.push({ line, number: Number(m[2]), text: m[3], cursor: m[1] !== undefined });
  });
  const first = normalise(prompt.options[0].label);
  for (let start = rows.length - 1; start >= 0; start -= 1) {
    if (rows[start].number !== 1 || !normalise(rows[start].text).startsWith(first.slice(0, 24))) continue;
    const menu: PaneRow[] = [];
    for (let i = start; i < rows.length; i += 1) {
      if (rows[i].number !== menu.length + 1) break;
      menu.push(rows[i]);
    }
    return menu;
  }
  return [];
}

/** True when row `n` shows the label of option `n` (the screen may truncate a long label). */
function rowShowsLabel(row: PaneRow | undefined, label: string): boolean {
  if (!row) return false;
  const want = normalise(label);
  const got = normalise(row.text);
  return got.startsWith(want.slice(0, 24)) || want.startsWith(got.slice(0, 24));
}

export interface WorkerPromptAnswerer {
  /** The live question for `sessionId`, or a refusal naming why there is none. */
  peek(sessionId: string): LivePrompt | AnswerRefusedError;
  answer(sessionId: string, request: AnswerRequest, actor?: string): Promise<AnswerResult>;
}

export function createWorkerPromptAnswerer(deps: AnswerWorkerPromptDeps): WorkerPromptAnswerer {
  const inFlight = new Set<string>();
  const settleMs = deps.settleMs ?? DEFAULT_SETTLE_MS;
  const settleReads = deps.settleReads ?? DEFAULT_SETTLE_READS;
  const sleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

  async function capture(sessionId: string): Promise<string> {
    try {
      return await deps.adapter.captureDisplay(sessionId);
    } catch (err) {
      throw new AnswerRefusedError('screen_not_recognised', `could not read the agent's screen: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Re-reads the screen until `ok(menu)` holds, since the TUI redraws a moment after a key. */
  async function waitForMenu(sessionId: string, prompt: LivePrompt, ok: (menu: PaneRow[]) => boolean): Promise<boolean> {
    for (let i = 0; i < settleReads; i += 1) {
      await sleep(settleMs);
      if (ok(readMenuRows(await capture(sessionId), prompt))) return true;
    }
    return false;
  }

  async function run(sessionId: string, request: AnswerRequest, actor: string | undefined): Promise<AnswerResult> {
    const { option, text } = request;
    if ((option === undefined) === (text === undefined)) {
      throw new AnswerRefusedError('invalid_option', 'give exactly one of an option number or text');
    }
    const live = readLivePrompt(deps.monitor, sessionId);
    if (live instanceof AnswerRefusedError) throw live;
    if (request.promptId !== undefined && request.promptId !== live.promptId) {
      throw new AnswerRefusedError('stale_prompt', 'the question changed since it was read; run `kookr peek` and answer the current one');
    }
    const count = live.options.length;
    if (option !== undefined && (!Number.isInteger(option) || option < 1 || option > count)) {
      throw new AnswerRefusedError('invalid_option', `option must be a whole number from 1 to ${count}`);
    }
    if (text !== undefined && text.trim() === '') throw new AnswerRefusedError('invalid_option', 'text is empty');
    // The "type something" row follows the listed options; keys above 9 are not single keystrokes.
    const key = option ?? count + 1;
    if (key > 9) throw new AnswerRefusedError('unsupported_prompt', 'the menu has more than 9 rows; answer it in the dashboard');

    // The screen must show this very menu: the chosen option's label (or, for text, a row after all options).
    const menu = readMenuRows(await capture(sessionId), live);
    const optionsShown = menu.length >= count && live.options.every((o, i) => rowShowsLabel(menu[i], o.label));
    const textRowShown = text === undefined || (menu.length > count && /\b(type|other|something)\b/i.test(menu[count].text));
    if (!optionsShown || !textRowShown) {
      throw new AnswerRefusedError('screen_not_recognised', "the agent's screen does not show the question's menu; nothing was sent");
    }
    // A last look at the model's state: the dialog must still be the same one.
    const again = readLivePrompt(deps.monitor, sessionId);
    if (again instanceof AnswerRefusedError || again.promptId !== live.promptId) {
      throw new AnswerRefusedError('stale_prompt', 'the question changed while answering; nothing was sent');
    }

    try {
      await deps.adapter.sendKeystroke(sessionId, String(key));
    } catch (err) {
      throw new AnswerRefusedError('send_failed', err instanceof Error ? err.message : String(err));
    }

    if (text !== undefined) {
      const inTextMode = await waitForMenu(sessionId, live, (rows) => rows.find((r) => r.number === key)?.cursor === true);
      if (!inTextMode) {
        throw new AnswerRefusedError(
          'text_entry_not_recognised',
          `pressed the text row (${key}) but the screen did not show the cursor on it; the menu may now be waiting for text. Look with \`kookr peek\` and the dashboard terminal.`,
        );
      }
      try {
        await deps.adapter.sendInput(sessionId, text, {
          beforeSubmit: async () => readMenuRows(await capture(sessionId), live).find((r) => r.number === key)?.cursor === true,
        });
      } catch (err) {
        throw new AnswerRefusedError('send_failed', err instanceof Error ? err.message : String(err));
      }
    }

    deps.monitor.markInputReceived(sessionId);
    await deps.interactionLog?.append({
      type: 'user_input',
      agentId: sessionId,
      content: text !== undefined ? `[answer: ${text}]` : `[answer: option ${key} ${live.options[key - 1].label}]`,
      timestamp: nowISO(),
      ...(actor ? { actor } : {}),
    });
    return {
      promptId: live.promptId,
      ...(option !== undefined ? { option: { number: option, label: live.options[option - 1].label } } : { text }),
    };
  }

  return {
    peek: (sessionId) => readLivePrompt(deps.monitor, sessionId),
    async answer(sessionId, request, actor) {
      // One answer at a time per session, so two callers cannot press keys into the same menu.
      if (inFlight.has(sessionId)) throw new AnswerRefusedError('answer_in_flight', 'another answer for this agent is in progress');
      inFlight.add(sessionId);
      try {
        return await run(sessionId, request, actor);
      } finally {
        inFlight.delete(sessionId);
      }
    },
  };
}
