/**
 * `kookr wisdom-review` — the monthly blind review of the wisdom store and its
 * weekly digest (issue #4316, slice M4).
 *
 *  - `start` asks the server to create this month's review and send it to the
 *    operator's Telegram chat (one review per month; the server holds the bot
 *    and records the taps). `--dry-run` picks the items and says where they
 *    would go, and writes and sends nothing.
 *  - `status` prints the latest review, the skip streak and the pause flag.
 *  - `digest` builds the weekly digest from the reports directory and spools it
 *    as an `info` operator signal, which the server's delivery service pushes
 *    to Telegram. It needs no server. Once per ISO week unless `--force`;
 *    `--dry-run` prints it instead.
 *
 * The scheduled playbooks run `start` and `digest`; the operator runs either by
 * hand to check a round trip. See docs/reference/wisdom-store.md#review-and-delivery.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWriteFile } from '../core/persistence-utils.js';
import { readWisdomDigest, WISDOM_DIGEST_SIGNAL_SOURCE, type WisdomDigest } from '../core/wisdom-review/digest.js';
import { resolveWisdomReportsDir } from '../core/wisdom-review/paths.js';
import { reviewMonth } from '../core/wisdom-review/record.js';
import { writeStartAttempt } from '../core/wisdom-review/store.js';
import { defaultOperatorSignalDir, writeOperatorSignal } from '../observability/signal-delivery/operator-signal.js';
import { SUPERVISOR_ACTOR_HEADER } from '../shared/contracts/supervisor-actions.js';
import { resolveStopBaseUrl } from './kookr-stop.js';

const REQUEST_TIMEOUT_MS = 120_000;

export const EXIT_OK = 0;
export const EXIT_USER_ERROR = 2;
export const EXIT_NO_SERVER = 3;
export const EXIT_SERVER_ERROR = 4;
export const EXIT_AMBIGUOUS = 5;

/** Emitter state next to the outbox: the last week a digest was spooled for. */
export const DIGEST_STATE_FILE = '.wisdom-digest-state.json';

export const WISDOM_REVIEW_HELP_TEXT = `kookr wisdom-review — the monthly blind review of the wisdom store, and its weekly digest.

Usage:
  kookr wisdom-review start [--dry-run] [--json]
      Create this month's review and send it to your Telegram chat with the bot:
      up to 10 store entries and 3 proverb controls, shuffled, one tap each.
      One review per month: a second start that month does nothing. Needs the server.
      --dry-run  pick the items and say where they would go; write and send nothing.
  kookr wisdom-review status [--json]
      The latest review, how many reviews in a row were skipped, and the pause flag.
  kookr wisdom-review digest [--dry-run] [--force] [--dir <outbox>] [--now <iso>] [--json]
      Spool this week's digest as an info operator signal (it reaches Telegram).
      Once per ISO week: a second run that week does nothing unless --force.
      --dry-run  print the digest; spool nothing.

Environment:
  KOOKR_WISDOM_REPORTS_DIR   reports, review records and pause.json (default ~/.kookr/wisdom-reports)
  KOOKR_OPERATOR_SIGNAL_DIR  the operator-signal outbox (default ~/.kookr/playbook-state/operator-signals)

Exit codes:
  0 done (including "nothing to do") · 2 user error · 3 no server · 4 server or store error · 5 two servers reachable`;

export interface WisdomReviewCliIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (...args: unknown[]) => void };
  err?: { error: (...args: unknown[]) => void };
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

type Parsed =
  | { kind: 'help'; json: boolean }
  | { kind: 'start'; json: boolean; dryRun: boolean }
  | { kind: 'status'; json: boolean }
  | { kind: 'digest'; json: boolean; dryRun: boolean; force: boolean; dir?: string; now?: string }
  | { kind: 'error'; json: boolean; message: string };

export function parseWisdomReviewArgs(argv: string[]): Parsed {
  const json = argv.includes('--json');
  const args = argv.filter((a) => a !== '--json');
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) return { kind: 'help', json };
  const [sub, ...rest] = args;
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (a === '--dir' || a === '--now') {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) return { kind: 'error', json, message: `${a} needs a value` };
      values[a] = v;
      i += 1;
    } else if (a === '--dry-run' || a === '--force') flags.add(a);
    else return { kind: 'error', json, message: `unknown argument for ${sub}: ${a}` };
  }
  const allowed: Record<string, string[]> = { start: ['--dry-run'], status: [], digest: ['--dry-run', '--force', '--dir', '--now'] };
  if (!(sub! in allowed)) return { kind: 'error', json, message: `unknown subcommand '${sub}'` };
  for (const f of [...flags, ...Object.keys(values)]) {
    if (!allowed[sub!]!.includes(f)) return { kind: 'error', json, message: `${f} is not an option of ${sub}` };
  }
  if (sub === 'start') return { kind: 'start', json, dryRun: flags.has('--dry-run') };
  if (sub === 'status') return { kind: 'status', json };
  if (values['--now'] !== undefined && !Number.isFinite(Date.parse(values['--now']))) {
    return { kind: 'error', json, message: `--now must be an ISO date-time (got: ${values['--now']})` };
  }
  return {
    kind: 'digest', json, dryRun: flags.has('--dry-run'), force: flags.has('--force'),
    ...(values['--dir'] ? { dir: values['--dir'] } : {}),
    ...(values['--now'] ? { now: values['--now'] } : {}),
  };
}

function authHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const supervisor = env.KOOKR_SUPERVISOR_TOKEN?.trim();
  if (supervisor) return { Authorization: `Bearer ${supervisor}` };
  const apiToken = env.KOOKR_API_TOKEN?.trim();
  if (apiToken) return { Authorization: `Bearer ${apiToken}` };
  return {};
}

/** One line per outcome of `start`. */
export function describeStart(r: Record<string, unknown>): string {
  const buckets = r.buckets as Record<string, number> | undefined;
  switch (r.status) {
    case 'started':
      return `Review ${r.month} created: ${r.entries} entries and ${r.controls} proverb controls. Telegram: ${r.telegram}.`;
    case 'dry_run':
      return [
        `Dry run for ${r.month}: would send ${r.entries} entries and ${r.controls} proverb controls (nothing written or sent).`,
        buckets ? `  Entries: ${buckets.never_reviewed ?? 0} never reviewed, ${buckets.applied_since_review ?? 0} applied since their last review, ${buckets.oldest_reviewed ?? 0} longest since review.` : '',
        `  Telegram: ${r.telegram}.`,
        `  Dashboard link in the messages: ${typeof r.dashboardUrl === 'string' ? r.dashboardUrl : 'none (KOOKR_REMOTE_CHAT_DASHBOARD_URL is unset)'}.`,
      ].filter(Boolean).join('\n');
    case 'already_exists':
      return `This month's review (${r.month}) already exists (${r.state}); nothing sent. One review per month.`;
    case 'review_open':
      return `The review of ${r.month} is still ${r.state}; nothing sent until it closes, then this month's review starts by itself.`;
    case 'nothing_to_review':
      return 'No eligible entry in the wisdom store (active or candidate values and techniques): no review this month, and the month does not count as skipped.';
    case 'store_error':
      return `The wisdom store could not be read, so no review was sent: ${String(r.error)}`;
    default:
      return JSON.stringify(r);
  }
}

export function describeStatus(s: Record<string, unknown>): string {
  const review = s.review as Record<string, unknown> | null;
  const paused = s.paused as { since?: string; reason?: string } | 'unreadable' | null;
  const last = s.lastStart as { at?: string; month?: string; status?: string; error?: string } | null | undefined;
  const lines = [
    review
      ? `Review ${review.month}: ${review.state}, ${review.rated} of ${review.total} rated${review.deadline ? `, closes ${String(review.deadline).slice(0, 16).replace('T', ' ')} UTC` : ''}. Telegram: ${review.telegram}${review.telegramError ? ` (${review.telegramError})` : ''}.`
      : 'No review yet.',
    `Skipped in a row: ${s.skipStreak ?? 0} (two pause new entries).`,
    paused === null ? 'New entries: not paused.' : paused === 'unreadable' ? 'New entries: paused (pause.json is unreadable).' : `New entries: paused since ${paused.since} (${paused.reason}).`,
    ...(last ? [`Last start: ${last.at} for ${last.month}: ${last.status}${last.error ? ` (${last.error})` : ''}.`] : []),
    `Reports directory: ${s.reportsDir}`,
  ];
  const problems = Array.isArray(s.problems) ? s.problems as string[] : [];
  for (const p of problems) lines.push(`Unreadable review record: ${p}`);
  return lines.join('\n');
}

async function readLastDigestKey(dir: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, DIGEST_STATE_FILE), 'utf8')) as { lastKey?: unknown };
    return typeof parsed.lastKey === 'string' ? parsed.lastKey : undefined;
  } catch {
    return undefined;
  }
}

/** Spool `digest` unless this week's was already spooled (and not `force`). Returns whether it wrote. */
export async function spoolDigest(dir: string, digest: WisdomDigest, opts: { force: boolean; now: Date }): Promise<{ spooled: boolean; fileName?: string }> {
  if (!opts.force && (await readLastDigestKey(dir)) === digest.key) return { spooled: false };
  const written = await writeOperatorSignal(dir, {
    key: digest.key,
    kind: 'info',
    source: WISDOM_DIGEST_SIGNAL_SOURCE,
    title: digest.title,
    detail: digest.detail,
  }, () => opts.now);
  await mkdir(dir, { recursive: true });
  await atomicWriteFile(join(dir, DIGEST_STATE_FILE), `${JSON.stringify({ lastKey: digest.key, at: opts.now.toISOString() })}\n`);
  return { spooled: true, fileName: written.fileName };
}

export async function runWisdomReviewCli(argv: string[], io: WisdomReviewCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? console;
  const err = io.err ?? console;
  const fetchImpl = io.fetchImpl ?? fetch;
  const args = parseWisdomReviewArgs(argv);

  if (args.kind === 'help') {
    out.log(args.json ? JSON.stringify({ ok: true, code: 'OK', message: 'Help', details: { help: WISDOM_REVIEW_HELP_TEXT } }) : WISDOM_REVIEW_HELP_TEXT);
    return EXIT_OK;
  }
  const fail = (exitCode: number, code: string, message: string, details?: Record<string, unknown>): number => {
    if (args.json) out.log(JSON.stringify({ ok: false, code, message, ...(details ? { details } : {}) }));
    else {
      err.error(`kookr wisdom-review: ${message}`);
      if (code === 'USER_ERROR') err.error('Run `kookr wisdom-review --help` for usage.');
    }
    return exitCode;
  };
  if (args.kind === 'error') return fail(EXIT_USER_ERROR, 'USER_ERROR', args.message);

  if (args.kind === 'digest') {
    const now = args.now ? new Date(args.now) : (io.now ?? (() => new Date()))();
    const digest = await readWisdomDigest(resolveWisdomReportsDir(env), now);
    if (args.dryRun) {
      out.log(args.json ? JSON.stringify({ ok: true, dryRun: true, digest }) : `${digest.title}\n${digest.detail}\n\n(dry run: nothing spooled)`);
      return EXIT_OK;
    }
    const dir = args.dir ?? defaultOperatorSignalDir(env);
    const result = await spoolDigest(dir, digest, { force: args.force, now });
    if (args.json) out.log(JSON.stringify({ ok: true, ...result, key: digest.key, title: digest.title }));
    else out.log(result.spooled ? `Spooled ${result.fileName}: ${digest.title}` : `This week's digest (${digest.key}) was already spooled; nothing done. Use --force to send it again.`);
    return EXIT_OK;
  }

  // A real start that never reached the server is recorded where the weekly
  // digest reads it, so a broken schedule reaches the operator.
  const startFailed = async (exitCode: number, code: string, message: string, details?: Record<string, unknown>): Promise<number> => {
    if (args.kind === 'start' && !args.dryRun) {
      const now = (io.now ?? (() => new Date()))();
      await writeStartAttempt(resolveWisdomReportsDir(env), { at: now.toISOString(), month: reviewMonth(now), status: 'failed', error: message })
        .catch(() => undefined);
    }
    return fail(exitCode, code, message, details);
  };

  const base = await resolveStopBaseUrl({ env, fetchImpl });
  if (base.kind === 'invalid_port') return startFailed(EXIT_USER_ERROR, 'USER_ERROR', `KOOKR_PORT must be an integer in 1..65535 (got: ${base.raw})`);
  if (base.kind === 'ambiguous') {
    const [a, b] = base.ports;
    return startFailed(EXIT_AMBIGUOUS, 'AMBIGUOUS_PORT', `two Kookr instances are reachable on :${a} and :${b}. Set KOOKR_PORT to choose one.`, { ports: base.ports });
  }
  if (base.kind === 'none') return startFailed(EXIT_NO_SERVER, 'NO_SERVER', 'no Kookr server reachable (checked ports 4800, 4801). Start the server or set KOOKR_PORT / KOOKR_API_BASE_URL.');

  const path = args.kind === 'start' ? '/api/wisdom-review/start' : '/api/wisdom-review';
  let status: number;
  let body: Record<string, unknown> = {};
  try {
    const res = await fetchImpl(`${base.baseUrl}${path}`, {
      method: args.kind === 'start' ? 'POST' : 'GET',
      headers: {
        [SUPERVISOR_ACTOR_HEADER]: 'cli',
        'User-Agent': `kookr-wisdom-review/node-${process.versions.node}`,
        ...(args.kind === 'start' ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(env),
      },
      ...(args.kind === 'start' ? { body: JSON.stringify({ dryRun: args.dryRun }) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = res.status;
    const text = await res.text();
    try { body = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* keep the status */ }
  } catch (e) {
    return startFailed(EXIT_NO_SERVER, 'NO_SERVER', `request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (status === 404 && body.error === undefined) return startFailed(EXIT_SERVER_ERROR, 'UNSUPPORTED', 'this Kookr server has no /api/wisdom-review (it predates issue #4316 M4).');
  if (status < 200 || status >= 300) {
    return startFailed(status === 401 ? EXIT_USER_ERROR : EXIT_SERVER_ERROR, status === 401 ? 'UNAUTHORIZED' : 'SERVER_ERROR',
      typeof body.error === 'string' ? body.error : `server returned HTTP ${status}`, { status });
  }
  if (args.json) out.log(JSON.stringify({ ok: body.status !== 'store_error', ...body }));
  else out.log(args.kind === 'start' ? describeStart(body) : describeStatus(body));
  return body.status === 'store_error' ? EXIT_SERVER_ERROR : EXIT_OK;
}
