/**
 * `kookr sentinel start|status|stop`: the supervisor sentinel (RFC supervisor-sentinel, issue #4239, P0).
 * A thin client over `POST /api/sentinels`, `GET /api/sentinels[/:id]` and `DELETE /api/sentinels/:id`.
 * The server owns the state. In P0 every duty is a dry run whatever the flags: the guard decides and
 * logs, and never types, reopens, asks or alerts.
 */
import {
  EXIT_AMBIGUOUS,
  EXIT_NO_SERVER,
  EXIT_OK,
  EXIT_SERVER_ERROR,
  EXIT_USER_ERROR,
  resolveStopBaseUrl,
} from './kookr-stop.js';

const REQUEST_TIMEOUT_MS = 10_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const DRY_RUN_NOTICE = 'P0: every duty runs in dry run, whatever the flags. The sentinel decides and logs what it would do; it types, reopens, asks and alerts nothing.';

export const HELP_TEXT = `kookr sentinel: keep a long-lived lead task alive, compacted and moving (P0: dry run).

Usage:
  kookr sentinel start --target <taskId> [--for <1h..7d>] [--dry-run] [--no-telegram] [--json]
  kookr sentinel status [id] [--json]
  kookr sentinel stop <id> [--json]

\`start\` refuses, and says why, when the target is not a live task or another sentinel already
covers it. --for takes a number and a unit (90m, 3h, 2d), 1h to 7d; the default is 24h.
${DRY_RUN_NOTICE}
\`--dry-run\` is accepted and is the only mode there is.

\`status\` shows the tick age and the last tick error, each duty's last decision with its reason,
the context size and compaction step, the dedup keys, and the expiry. \`stop\` ends the sentinel;
it cancels no task.

Options:
  --json       Print one machine-readable JSON envelope instead of human text.
  -h, --help   Show this help.

Environment:
  KOOKR_SENTINEL_DISABLED  Global off switch, read by the server (no sentinel ticks or starts).
  KOOKR_API_BASE_URL       Base URL of a running Kookr server (overrides auto-detect).
  KOOKR_PORT               Specific port on 127.0.0.1 (overrides auto-detect).
  KOOKR_SUPERVISOR_TOKEN   Bearer token for a supervisor-gated instance.
  KOOKR_API_TOKEN          Bearer token for a non-loopback server (fallback).

Exit codes:
  0  Success.                         2  User error (bad flags, unknown id, start refused).
  3  No server reachable.             4  Server/HTTP error.
  5  Ambiguous port, or an id prefix matching more than one sentinel.
`;

export interface ParsedSentinelArgs {
  subcommand?: string;
  id?: string;
  target?: string;
  forMs?: number;
  noTelegram: boolean;
  dryRun: boolean;
  json: boolean;
  help: boolean;
  error?: string;
}

/** `90m`, `3h`, `2d`. Returns undefined for anything else. The server checks the 1h..7d range. */
export function parseDuration(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(raw.trim());
  if (!m) return undefined;
  const unit = m[2] === 'm' ? MINUTE_MS : m[2] === 'h' ? HOUR_MS : DAY_MS;
  return Math.round(Number(m[1]) * unit);
}

export function parseSentinelArgs(argv: string[]): ParsedSentinelArgs {
  const out: ParsedSentinelArgs = { json: false, help: false, noTelegram: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = (flag: string): string | undefined => {
      const eq = tok.indexOf('=');
      if (eq >= 0) return tok.slice(eq + 1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out.error ??= `${flag} needs a value`;
        return undefined;
      }
      i += 1;
      return next;
    };
    if (tok === '-h' || tok === '--help') out.help = true;
    else if (tok === '--json') out.json = true;
    else if (tok === '--dry-run') out.dryRun = true;
    else if (tok === '--no-telegram') out.noTelegram = true;
    else if (tok === '--target' || tok.startsWith('--target=')) out.target = value('--target');
    else if (tok === '--for' || tok.startsWith('--for=')) {
      const raw = value('--for');
      if (raw !== undefined) {
        out.forMs = parseDuration(raw);
        if (out.forMs === undefined) out.error ??= `--for must look like 90m, 3h or 2d (got: ${raw})`;
      }
    } else if (tok.startsWith('-') && tok !== '-') out.error ??= `unknown option: ${tok}`;
    else if (out.subcommand === undefined) out.subcommand = tok;
    else if (out.id === undefined) out.id = tok;
    else out.error ??= `unexpected extra argument: ${tok}`;
  }
  return out;
}

export interface SentinelCliIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (...args: unknown[]) => void };
  err?: { error: (...args: unknown[]) => void };
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface SentinelRow {
  sentinelId: string;
  leadTaskId: string;
  leadName: string;
  status: string;
  endReason?: string;
  expiresAt: string;
  tick: { lastAt?: string; ageMs?: number; lastError?: { at: string; message: string } };
  duties: Array<{ duty: string; decision: string; reason: string; at: string }>;
  contextTokens: number | 'unknown';
  compaction: { step: string; failures: number };
  dedup: Array<{ key: string; expiresAt: string }>;
  wouldHaveDone: number;
}

function authHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const token = env.KOOKR_SUPERVISOR_TOKEN?.trim() || env.KOOKR_API_TOKEN?.trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function span(ms: number): string {
  const mins = Math.round(Math.abs(ms) / MINUTE_MS);
  return mins >= 120 ? `${Math.round(mins / 60)}h` : `${mins}m`;
}

function relative(iso: string, now: Date): string {
  const delta = Date.parse(iso) - now.getTime();
  if (Number.isNaN(delta)) return iso;
  return delta >= 0 ? `in ${span(delta)}` : `${span(delta)} ago`;
}

export function formatSentinel(row: SentinelRow, now: Date): string[] {
  const tick = row.tick.lastAt === undefined ? 'no tick yet' : `${span(row.tick.ageMs ?? 0)} ago`;
  const lines = [
    `${row.sentinelId}  ${row.status}${row.endReason ? ` (${row.endReason})` : ''}  dry run  lead ${row.leadName} (${row.leadTaskId})`,
    `  tick:       ${tick}${row.tick.lastError ? `  LAST ERROR: ${row.tick.lastError.message}` : ''}`,
    `  expires:    ${row.expiresAt} (${relative(row.expiresAt, now)})`,
    `  context:    ${row.contextTokens === 'unknown' ? 'unknown' : `${Math.round(row.contextTokens / 1000)}k tokens`}  compaction: ${row.compaction.step}${row.compaction.failures ? ` (${row.compaction.failures} failed)` : ''}`,
    `  would have done: ${row.wouldHaveDone} action(s) so far (nothing was done)`,
  ];
  for (const d of row.duties) lines.push(`  ${d.duty.padEnd(15)} ${d.decision}: ${d.reason}`);
  if (row.dedup.length > 0) lines.push(`  dedup keys: ${row.dedup.length} (latest expiry ${row.dedup.map((k) => k.expiresAt).sort().at(-1)})`);
  return lines;
}

export async function runSentinelCli(argv: string[], io: SentinelCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? console;
  const err = io.err ?? console;
  const fetchImpl = io.fetchImpl ?? fetch;
  const now = (io.now ?? (() => new Date()))();
  const args = parseSentinelArgs(argv);
  if (args.help) {
    out.log(HELP_TEXT);
    return EXIT_OK;
  }
  const fail = (code: string, message: string, exitCode: number): number => {
    if (args.json) out.log(JSON.stringify({ ok: false, code, message, details: { subcommand: `sentinel ${args.subcommand ?? ''}`.trim() } }));
    else err.error(`kookr sentinel: ${message}`);
    return exitCode;
  };
  if (args.error) return fail('USER_ERROR', args.error, EXIT_USER_ERROR);
  if (args.subcommand !== 'start' && args.subcommand !== 'status' && args.subcommand !== 'stop') {
    return fail('USER_ERROR', args.subcommand === undefined ? 'a subcommand is required (start, status or stop).' : `unknown subcommand: ${args.subcommand}`, EXIT_USER_ERROR);
  }
  if (args.subcommand === 'start' && !args.target) return fail('USER_ERROR', 'start needs --target <taskId>.', EXIT_USER_ERROR);
  if (args.subcommand === 'stop' && args.id === undefined) return fail('USER_ERROR', 'stop needs a sentinel id.', EXIT_USER_ERROR);

  const base = await resolveStopBaseUrl({ env, fetchImpl });
  if (base.kind === 'invalid_port') return fail('USER_ERROR', `KOOKR_PORT must be an integer in 1..65535 (got: ${base.raw})`, EXIT_USER_ERROR);
  if (base.kind === 'ambiguous') {
    return fail('AMBIGUOUS_PORT', `two Kookr instances are reachable on :${base.ports[0]} and :${base.ports[1]}. Set KOOKR_PORT to choose one.`, EXIT_AMBIGUOUS);
  }
  if (base.kind === 'none') return fail('NO_SERVER', 'no Kookr server reachable. Start the server or set KOOKR_PORT / KOOKR_API_BASE_URL.', EXIT_NO_SERVER);

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown } | undefined> => {
    try {
      const res = await fetchImpl(`${base.baseUrl}${path}`, {
        method,
        headers: { ...authHeaders(env), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed };
    } catch {
      return undefined;
    }
  };
  const noServer = (): number => fail('NO_SERVER', `no Kookr server reachable at ${base.baseUrl}.`, EXIT_NO_SERVER);

  if (args.subcommand === 'start') {
    const res = await call('POST', '/api/sentinels', {
      target: args.target,
      ...(args.forMs !== undefined ? { forMs: args.forMs } : {}),
      ...(args.noTelegram ? { noTelegram: true } : {}),
    });
    if (!res) return noServer();
    const body = (res.body ?? {}) as { sentinel?: SentinelRow; error?: string; code?: string };
    if (res.status === 201 && body.sentinel) {
      const row = body.sentinel;
      const message = `Sentinel ${row.sentinelId} started on ${row.leadName} (${row.leadTaskId}) until ${row.expiresAt}. ${DRY_RUN_NOTICE}`;
      if (args.json) out.log(JSON.stringify({ ok: true, code: 'OK', message, details: { sentinel: row, dryRun: true } }));
      else out.log(message);
      return EXIT_OK;
    }
    if ((res.status >= 400 && res.status < 500) || (res.status === 503 && body.code === 'disabled')) {
      return fail((body.code ?? 'USER_ERROR').toUpperCase(), body.error ?? `POST /api/sentinels returned HTTP ${res.status}.`, EXIT_USER_ERROR);
    }
    return fail('SERVER_ERROR', `POST /api/sentinels returned HTTP ${res.status}.`, EXIT_SERVER_ERROR);
  }

  const listRes = await call('GET', '/api/sentinels');
  if (!listRes) return noServer();
  const rows = listRes.body && typeof listRes.body === 'object' ? (listRes.body as { sentinels?: unknown }).sentinels : undefined;
  if (listRes.status !== 200 || !Array.isArray(rows)) return fail('SERVER_ERROR', `GET /api/sentinels returned HTTP ${listRes.status}.`, EXIT_SERVER_ERROR);
  const all = rows as SentinelRow[];
  let selected = all;
  if (args.id !== undefined) {
    const id = args.id;
    selected = all.filter((r) => r.sentinelId === id);
    if (selected.length === 0) selected = all.filter((r) => r.sentinelId.startsWith(id));
    if (selected.length === 0) return fail('NOT_FOUND', `no sentinel matches '${id}'.`, EXIT_USER_ERROR);
    if (selected.length > 1) {
      return fail('AMBIGUOUS_SENTINEL', `'${id}' matches ${selected.length} sentinels: ${selected.map((r) => r.sentinelId).join(', ')}.`, EXIT_AMBIGUOUS);
    }
  }

  if (args.subcommand === 'stop') {
    const target = selected[0];
    const res = await call('DELETE', `/api/sentinels/${encodeURIComponent(target.sentinelId)}`);
    if (!res) return noServer();
    if (res.status < 200 || res.status >= 300) return fail('SERVER_ERROR', `DELETE /api/sentinels/${target.sentinelId} returned HTTP ${res.status}.`, EXIT_SERVER_ERROR);
    const message = `Sentinel ${target.sentinelId} stopped. No task was cancelled.`;
    if (args.json) out.log(JSON.stringify({ ok: true, code: 'OK', message, details: { sentinelId: target.sentinelId } }));
    else out.log(message);
    return EXIT_OK;
  }

  const disabled = (listRes.body as { disabled?: boolean }).disabled === true;
  if (args.json) {
    out.log(JSON.stringify({
      ok: true,
      code: 'OK',
      message: `${selected.length} sentinel(s).`,
      details: { ...(args.id !== undefined ? { sentinel: selected[0] } : { sentinels: selected }), disabled, dryRun: true },
    }));
    return EXIT_OK;
  }
  if (disabled) out.log('Sentinels are DISABLED by KOOKR_SENTINEL_DISABLED: none ticks.');
  if (selected.length === 0) {
    out.log('No sentinels. Start one with `kookr sentinel start --target <taskId>`.');
    return EXIT_OK;
  }
  out.log(DRY_RUN_NOTICE);
  for (const row of selected) for (const line of formatSentinel(row, now)) out.log(line);
  return EXIT_OK;
}
