/**
 * `kookr answer <taskId|name> --option <n> | --text "<text>" [--prompt <id>]` —
 * answer a worker's multiple-choice question (RFC attachable-task-supervisor, P3a).
 *
 * `kookr reply` deliberately refuses to type into a menu, because text plus
 * Enter at a menu silently picks the highlighted option (issue #3513). A
 * supervisor that meets a worker's `AskUserQuestion` menu therefore had to
 * escalate every one. This command is the explicit, checked way through: it
 * names the option (or gives free text), and the server presses it only after it
 * confirms the question is still the live one and the screen shows that menu.
 *
 *   kookr peek <task>                      # prints the question, its options and a prompt id
 *   kookr answer <task> --option 2 --prompt <id>
 *   kookr answer <task> --text "use the staging key" --prompt <id>
 *
 * Instance discovery, auth and the `--json` envelope mirror `kookr reply`. The
 * request carries the `cli` actor so the interaction log records who answered.
 * Tool-approval prompts are refused: Kookr has no never-policy yet to judge a tool call.
 */

import { SUPERVISOR_ACTOR_HEADER } from '../shared/contracts/supervisor-actions.js';
import { isTerminalStatus, type TaskStatus } from '../shared/contracts/task-status.js';
import {
  EXIT_AMBIGUOUS,
  EXIT_NO_SERVER,
  EXIT_OK,
  EXIT_SERVER_ERROR,
  EXIT_USER_ERROR,
  resolveStopBaseUrl,
} from './kookr-stop.js';
import { matchTaskRef, MIN_TASK_ID_PREFIX_LENGTH } from './task-ref-match.js';

const PORTS_TO_TRY = [4800, 4801] as const;
const REQUEST_TIMEOUT_MS = 15_000;

export const ANSWER_HELP_TEXT = `kookr answer — answer a worker's multiple-choice question.

Usage:
  kookr answer <taskId|name> --option <n> --prompt <id> [--json]
  kookr answer <taskId|name> --text "<text>" --prompt <id> [--json]

Answers the question a worker is showing in its menu (Claude Code's
AskUserQuestion), by option number or with free text. Read the question first:
\`kookr peek <task>\` prints it with its numbered options and a prompt id. Pass
that id as --prompt (required), so an answer meant for an old question is refused
instead of answering a new one.

Kookr sends nothing unless the agent's live dialog is a single, single-select
question and a fresh capture of its screen shows that menu. Tool-approval
prompts, multi-question forms and screens Kookr does not recognise are refused
(exit 2): escalate those. A refusal sends nothing, except \`text_entry_not_recognised\`,
which is reported after the menu's "type something" row was pressed. The answer is recorded in the
interaction log as the "cli" actor.

Options:
  --option <n>    The 1-based option number, as \`kookr peek\` lists them.
  --text <text>   Free text (the menu's "type something" row). Not with --option.
  --prompt <id>   Required. The prompt id from \`kookr peek\`.
  --json          Print one machine-readable JSON envelope instead of human text.
  -h, --help      Show this help.

The task ref is matched like \`kookr reply\`: exact taskId or taskName, or a unique
task-id prefix of at least ${MIN_TASK_ID_PREFIX_LENGTH} characters.

Environment: KOOKR_API_BASE_URL, KOOKR_PORT, KOOKR_SUPERVISOR_TOKEN, KOOKR_API_TOKEN
(as for \`kookr reply\`).

Exit codes:
  0  Answer delivered.                          2  User error (bad arguments, no live agent, or the
  3  No server reachable.                          answer was refused: see the printed reason).
  4  Server/HTTP error delivering the answer.   5  Ambiguous: several instances, agents or task ids matched.
`;

export interface ParsedAnswerArgs {
  taskRef?: string;
  option?: number;
  text?: string;
  promptId?: string;
  json: boolean;
  help: boolean;
  error?: string;
}

export function parseAnswerArgs(argv: string[]): ParsedAnswerArgs {
  const out: ParsedAnswerArgs = { json: false, help: false };
  const fail = (message: string): void => {
    if (out.error === undefined) out.error = message;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = (): string | undefined => {
      if (tok.includes('=')) return tok.slice(tok.indexOf('=') + 1);
      i += 1;
      return argv[i];
    };
    const flag = tok.startsWith('--') ? tok.split('=')[0] : tok;
    if (flag === '-h' || flag === '--help') out.help = true;
    else if (flag === '--json') out.json = true;
    else if (flag === '--option') {
      const v = value();
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < 1) fail('--option needs a whole number of 1 or more.');
      else out.option = Number(v);
    } else if (flag === '--text') {
      const v = value();
      if (v === undefined) fail('--text needs a value.');
      else out.text = v;
    } else if (flag === '--prompt') {
      const v = value();
      if (v === undefined || v === '') fail('--prompt needs a prompt id.');
      else out.promptId = v;
    } else if (tok.startsWith('-') && tok !== '-') fail(`unknown option: ${tok}`);
    else if (out.taskRef === undefined) out.taskRef = tok;
    else fail(`unexpected extra argument: ${tok}`);
  }
  return out;
}

export interface AnswerCliIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (...args: unknown[]) => void };
  err?: { error: (...args: unknown[]) => void };
  fetchImpl?: typeof fetch;
}

interface SnapshotAgent {
  agentId: string;
  taskId?: string;
  taskName?: string;
  taskStatus?: TaskStatus;
}

function isSnapshotAgentArray(body: unknown): body is SnapshotAgent[] {
  return Array.isArray(body) && body.every((a) => !!a && typeof a === 'object' && typeof (a as SnapshotAgent).agentId === 'string');
}

function authHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const supervisor = env.KOOKR_SUPERVISOR_TOKEN?.trim();
  if (supervisor) return { Authorization: `Bearer ${supervisor}` };
  const apiToken = env.KOOKR_API_TOKEN?.trim();
  if (apiToken) return { Authorization: `Bearer ${apiToken}` };
  return {};
}

export async function runAnswerCli(argv: string[], io: AnswerCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? console;
  const err = io.err ?? console;
  const fetchImpl = io.fetchImpl ?? fetch;
  const args = parseAnswerArgs(argv);
  if (args.help) {
    out.log(ANSWER_HELP_TEXT);
    return EXIT_OK;
  }

  const fail = (exit: number, code: string, message: string, details?: Record<string, unknown>): number => {
    if (args.json) out.log(JSON.stringify({ ok: false, code, message, details: { subcommand: 'answer', ...details } }));
    else {
      err.error(`kookr answer: ${message}`);
      if (code === 'USER_ERROR') err.error('Run `kookr answer --help` for usage.');
    }
    return exit;
  };

  if (args.error) return fail(EXIT_USER_ERROR, 'USER_ERROR', args.error);
  if (args.taskRef === undefined) return fail(EXIT_USER_ERROR, 'USER_ERROR', 'a <taskId|name> is required.');
  if ((args.option === undefined) === (args.text === undefined)) {
    return fail(EXIT_USER_ERROR, 'USER_ERROR', 'give exactly one of --option <n> or --text "<text>".');
  }
  if (args.text !== undefined && args.text.trim() === '') return fail(EXIT_USER_ERROR, 'USER_ERROR', 'the answer text is empty.');
  if (args.promptId === undefined) {
    return fail(EXIT_USER_ERROR, 'USER_ERROR', 'a --prompt <id> is required: run `kookr peek <task>` and pass the prompt id it prints, so the answer cannot land on a different question.');
  }

  const base = await resolveStopBaseUrl({ env, fetchImpl });
  if (base.kind === 'invalid_port') return fail(EXIT_USER_ERROR, 'USER_ERROR', `KOOKR_PORT must be an integer in 1..65535 (got: ${base.raw})`);
  if (base.kind === 'ambiguous') {
    const [a, b] = base.ports;
    return fail(EXIT_AMBIGUOUS, 'AMBIGUOUS_PORT', `two Kookr instances are reachable on :${a} and :${b}. Set KOOKR_PORT to choose one.`, { ports: base.ports });
  }
  if (base.kind === 'none') {
    return fail(EXIT_NO_SERVER, 'NO_SERVER', `no Kookr server reachable (checked ports ${PORTS_TO_TRY.join(', ')}). Start the server or set KOOKR_PORT / KOOKR_API_BASE_URL.`);
  }
  const baseUrl = base.baseUrl;

  let snapshot: unknown;
  try {
    const res = await fetchImpl(`${baseUrl}/api/snapshot`, { headers: authHeaders(env), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) return fail(EXIT_SERVER_ERROR, 'SERVER_ERROR', `failed to read the task snapshot (server returned HTTP ${res.status}).`, { status: res.status });
    snapshot = await res.json();
  } catch (e) {
    return fail(EXIT_NO_SERVER, 'NO_SERVER', `no Kookr server reachable at ${baseUrl}: ${e instanceof Error ? e.message : String(e)}`, { baseUrl });
  }
  if (!isSnapshotAgentArray(snapshot)) return fail(EXIT_SERVER_ERROR, 'SERVER_ERROR', 'unexpected /api/snapshot response (expected an array of agent states).');

  const match = matchTaskRef(snapshot, args.taskRef);
  if (match.kind === 'ambiguous-prefix') {
    return fail(EXIT_AMBIGUOUS, 'AMBIGUOUS_AGENT', `task-id prefix '${args.taskRef}' matches ${match.taskIds.length} tasks. Pass more characters of the taskId; nothing was sent.`, { taskIds: match.taskIds });
  }
  const candidates = (match.kind === 'none' ? [] : match.agents).filter((a) => a.taskStatus === undefined || !isTerminalStatus(a.taskStatus));
  if (candidates.length === 0) return fail(EXIT_USER_ERROR, 'NO_AGENT', `no live agent found for task '${args.taskRef}'.`, { taskRef: args.taskRef });
  if (candidates.length > 1) {
    return fail(EXIT_AMBIGUOUS, 'AMBIGUOUS_AGENT', `${candidates.length} live agents matched task '${args.taskRef}'; nothing was sent.`, {
      candidates: candidates.map((c) => ({ agentId: c.agentId, taskName: c.taskName, taskStatus: c.taskStatus })),
    });
  }
  const agent = candidates[0];

  let status: number;
  let body: Record<string, unknown> = {};
  try {
    const res = await fetchImpl(`${baseUrl}/api/agents/${encodeURIComponent(agent.agentId)}/answer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SUPERVISOR_ACTOR_HEADER]: 'cli',
        'User-Agent': `kookr-answer/node-${process.versions.node}`,
        ...authHeaders(env),
      },
      body: JSON.stringify({
        ...(args.option !== undefined ? { option: args.option } : {}),
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(args.promptId !== undefined ? { promptId: args.promptId } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = res.status;
    const raw = await res.text();
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
  } catch (e) {
    // The request may have reached the server: do not suggest a retry blindly.
    return fail(EXIT_SERVER_ERROR, 'SERVER_ERROR', `failed to deliver the answer (it may or may not have been sent; run \`kookr peek\` before retrying): ${e instanceof Error ? e.message : String(e)}`, { agentId: agent.agentId });
  }

  if (status < 200 || status >= 300) {
    const message = typeof body.error === 'string' ? body.error : `server returned HTTP ${status}`;
    const reason = typeof body.code === 'string' ? body.code : undefined;
    // 400/409 are refusals: the server decided not to send the answer (for `text_entry_not_recognised`, after
    // pressing the text row; the message says so). Not a server fault.
    const refused = status === 400 || status === 409;
    return fail(refused ? EXIT_USER_ERROR : EXIT_SERVER_ERROR, refused ? 'ANSWER_REFUSED' : 'SERVER_ERROR', message, { status, ...(reason ? { reason } : {}) });
  }

  const taskId = agent.taskId ?? args.taskRef;
  const option = body.option as { number?: number; label?: string } | undefined;
  const summary = option?.number !== undefined
    ? `Answered option ${option.number} (${option.label ?? ''}) for task ${taskId}.`
    : `Answered with text for task ${taskId}.`;
  if (args.json) {
    out.log(JSON.stringify({
      ok: true,
      code: 'OK',
      message: summary,
      details: { taskId, agentId: agent.agentId, promptId: body.promptId, ...(option ? { option } : { text: args.text }) },
    }));
  } else {
    out.log(summary);
  }
  return EXIT_OK;
}
