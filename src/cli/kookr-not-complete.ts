/**
 * `kookr not-complete` — revert a premature completion signal on an active task
 * and pause automated close/reap paths (RFC: rfc-incomplete-task-signal).
 *
 *   kookr not-complete <taskId|id8> [--for <dur>] [--reason "<text>"] [--json]
 *
 * Endpoint: POST /api/tasks/:id/not-complete  { reason?, holdForMs? }
 */

import { parseDuration } from './kookr-ask.js';
import { resolveStopBaseUrl } from './kookr-stop.js';

export const EXIT_OK = 0;
export const EXIT_USER_ERROR = 2;
export const EXIT_NO_SERVER = 3;
export const EXIT_SERVER_ERROR = 4;
export const EXIT_AMBIGUOUS = 5;
export const EXIT_REFUSED = 6;

const REQUEST_TIMEOUT_MS = 15_000;

export const NOT_COMPLETE_HELP_TEXT = `kookr not-complete — mark an active task not complete yet and pause auto-close.

Usage:
  kookr not-complete <taskId|id8> [--for <dur>] [--reason "<text>"] [--json]

Clears any active completion-ready signal, suppresses the "SIGNALED COMPLETE"
presentation for the current turn, pauses automated close/reap sweeps (up to
12 hours by default), and queues a one-shot note for the next operator reply.

Options:
  --for DUR       Optional hold duration: 30m, 2h, 6h (clamped to max hold cap).
  --reason TEXT   Optional reason (recorded for learning and next-turn context).
  --json          Print one machine-readable JSON envelope to stdout.
  -h, --help      Show this help.

Environment:
  KOOKR_API_BASE_URL   Base URL of a running Kookr server (overrides auto-detect).
  KOOKR_PORT           Specific port on 127.0.0.1 (overrides auto-detect).
  KOOKR_API_TOKEN      Optional bearer token when remote auth is enabled.
  KOOKR_SUPERVISOR_TOKEN  Optional supervisor token if configured on the server.

Exit codes:
  0  Held as not complete.   2  User error.       3  No server reachable.
  4  Server/HTTP error.      5  Ambiguous port.   6  Refused (not active / shared).
`;

export interface ParsedNotCompleteArgs {
  taskRef?: string;
  holdForMs?: number;
  reason?: string;
  json: boolean;
  help: boolean;
  error?: string;
}

export function parseNotCompleteArgs(argv: string[]): ParsedNotCompleteArgs {
  const out: ParsedNotCompleteArgs = { json: false, help: false };
  const fail = (message: string): ParsedNotCompleteArgs => ({ ...out, error: message });
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    let flag = tok;
    let inline: string | undefined;
    const eq = tok.indexOf('=');
    if (tok.startsWith('--') && eq > 0) {
      flag = tok.slice(0, eq);
      inline = tok.slice(eq + 1);
    }
    if (flag === '-h' || flag === '--help') {
      out.help = true;
    } else if (flag === '--json') {
      out.json = true;
    } else if (flag === '--for' || flag === '--reason') {
      const value = inline ?? argv[i + 1];
      if (value === undefined || (inline === undefined && value.startsWith('-'))) {
        return fail(`option ${flag} requires a value`);
      }
      if (inline === undefined) i += 1;
      if (flag === '--for') {
        const seconds = parseDuration(value);
        if (seconds === undefined || seconds <= 0) {
          return fail(`--for must be a positive duration like 30m or 2h (got: ${value})`);
        }
        out.holdForMs = seconds * 1000;
      } else {
        out.reason = value;
      }
    } else if (tok.startsWith('-') && tok !== '-') {
      return fail(`unknown option: ${tok}`);
    } else {
      positional.push(tok);
    }
  }
  if (positional.length > 1) return fail('exactly one <taskId> is expected');
  if (positional.length === 1) out.taskRef = positional[0];
  return out;
}

export interface NotCompleteCliIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (...args: unknown[]) => void };
  err?: { error: (...args: unknown[]) => void };
  fetchImpl?: typeof fetch;
}

function cliAuthHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {};
  const apiToken = env.KOOKR_API_TOKEN?.trim();
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  const supervisorToken = env.KOOKR_SUPERVISOR_TOKEN?.trim();
  if (supervisorToken) headers['X-Kookr-Supervisor-Token'] = supervisorToken;
  const actor = env.KOOKR_ACTOR?.trim();
  if (actor) headers['X-Kookr-Actor'] = actor;
  return headers;
}

async function resolveTaskId(
  baseUrl: string,
  ref: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; taskId: string } | { ok: false; code: number; apiCode: string; message: string }> {
  if (ref.length >= 16) return { ok: true, taskId: ref };
  const res = await fetchImpl(`${baseUrl}/api/tasks?view=compact`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    return { ok: false, code: EXIT_SERVER_ERROR, apiCode: 'SERVER_ERROR', message: `failed to list tasks (HTTP ${res.status})` };
  }
  const tasks = (await res.json()) as Array<{ id?: string }>;
  const matches = tasks.filter((t) => typeof t.id === 'string' && t.id.startsWith(ref));
  if (matches.length === 1) return { ok: true, taskId: matches[0]!.id! };
  if (matches.length === 0) {
    return { ok: false, code: EXIT_REFUSED, apiCode: 'NOT_FOUND', message: `no task found matching "${ref}"` };
  }
  return {
    ok: false,
    code: EXIT_USER_ERROR,
    apiCode: 'AMBIGUOUS_TASK',
    message: `prefix "${ref}" matches ${matches.length} tasks: ${matches.slice(0, 5).map((m) => m.id).join(', ')}`,
  };
}

export async function runNotCompleteCli(argv: string[], io: NotCompleteCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? console;
  const err = io.err ?? console;
  const fetchImpl = io.fetchImpl ?? fetch;
  const args = parseNotCompleteArgs(argv);

  const report = (code: number, payload: { ok: boolean; code: string; message: string; details?: unknown }): number => {
    if (args.json) out.log(JSON.stringify(payload));
    else if (payload.ok) out.log(payload.message);
    else err.error(`kookr not-complete: ${payload.message}`);
    return code;
  };

  if (args.help) {
    out.log(NOT_COMPLETE_HELP_TEXT);
    return EXIT_OK;
  }
  const userError = (message: string): number => {
    const code = report(EXIT_USER_ERROR, { ok: false, code: 'USER_ERROR', message });
    if (!args.json) err.error('Run `kookr not-complete --help` for usage.');
    return code;
  };
  if (args.error) return userError(args.error);
  if (!args.taskRef) return userError('a <taskId> is required.');

  const base = await resolveStopBaseUrl({ env, fetchImpl });
  if (base.kind === 'invalid_port') return userError(`KOOKR_PORT must be an integer in 1..65535 (got: ${base.raw})`);
  if (base.kind === 'ambiguous') {
    return report(EXIT_AMBIGUOUS, {
      ok: false,
      code: 'AMBIGUOUS_PORT',
      message: `two Kookr instances are reachable on :${base.ports[0]} and :${base.ports[1]}. Set KOOKR_PORT to choose one.`,
    });
  }
  if (base.kind === 'none') {
    return report(EXIT_NO_SERVER, {
      ok: false,
      code: 'NO_SERVER',
      message: 'no reachable Kookr server found. Start Kookr or set KOOKR_API_BASE_URL.',
    });
  }

  const headers = {
    'Content-Type': 'application/json',
    ...cliAuthHeaders(env),
  };

  let resolved: { ok: true; taskId: string } | { ok: false; code: number; apiCode: string; message: string };
  try {
    resolved = await resolveTaskId(base.baseUrl, args.taskRef, headers, fetchImpl);
  } catch (e) {
    return report(EXIT_NO_SERVER, {
      ok: false,
      code: 'NO_SERVER',
      message: `could not reach Kookr server: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (!resolved.ok) {
    return report(resolved.code, { ok: false, code: resolved.apiCode, message: resolved.message });
  }

  const body: Record<string, unknown> = {};
  if (args.reason !== undefined) body.reason = args.reason;
  if (args.holdForMs !== undefined) body.holdForMs = args.holdForMs;

  let res: Response;
  try {
    res = await fetchImpl(`${base.baseUrl}/api/tasks/${encodeURIComponent(resolved.taskId)}/not-complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return report(EXIT_NO_SERVER, {
      ok: false,
      code: 'NO_SERVER',
      message: `request failed: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    code?: string;
    hold?: { effectiveExpiresAt?: string; reason?: string };
    revertCount?: number;
  };
  if (!res.ok) {
    const exitCode = res.status === 403 || res.status === 404 || res.status === 409
      ? EXIT_REFUSED
      : EXIT_SERVER_ERROR;
    return report(exitCode, {
      ok: false,
      code: data.code?.toUpperCase() ?? 'SERVER_ERROR',
      message: data.error ?? `server returned HTTP ${res.status}`,
      details: { status: res.status, taskId: resolved.taskId },
    });
  }

  const untilText = data.hold?.effectiveExpiresAt ? ` until ${data.hold.effectiveExpiresAt}` : '';
  return report(EXIT_OK, {
    ok: true,
    code: 'HELD',
    message: `Marked task ${resolved.taskId} not complete (auto-close paused${untilText}).`,
    details: {
      taskId: resolved.taskId,
      hold: data.hold,
      revertCount: data.revertCount,
    },
  });
}
