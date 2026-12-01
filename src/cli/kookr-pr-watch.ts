/**
 * `kookr pr-watch` — review and merge pull requests on a watched repository,
 * with a launch breaker (RFC docs/rfc/rfc-pr-watch.md, issue #4336).
 *
 * A schedule runs `kookr pr-watch tick` every 10 minutes as its cheap probe.
 * The tick asks GitHub once for the open pull requests, and when one needs a
 * review it writes a `launch` line to the repository's state file
 * (`~/.kookr/pr-watch/<owner>__<repo>.jsonl`), flushes it to disk, and exits
 * 42. The schedule then launches one review task (playbook `pr-watch.md`),
 * which runs `next` to learn its PR and `done` when it is finished.
 *
 * Two invariants make the tick safe against its own bugs:
 *   I1. The launch line is written and fsynced before exit 42, and no other
 *       path exits 42.
 *   I2. Every limit is a count over that file (see src/core/pr-watch.ts).
 *       When the repository limit is reached the breaker trips, stays tripped
 *       until `kookr pr-watch reset`, and alarms on Telegram (and by email when
 *       a mail command is configured).
 *
 * This file does the I/O; the decisions live in src/core/pr-watch.ts.
 */

import { execFile } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  COMPACT_THRESHOLD_BYTES,
  DEFAULT_DAILY_CAP,
  DEFAULT_PR_CAP,
  DEFAULT_TRUSTED_BOTS,
  DONE_OUTCOMES,
  MAX_ATTEMPTS_PER_SHA,
  OPEN_PRS_QUERY,
  alarmText,
  alarmTitle,
  buildStatus,
  compactLines,
  countDue,
  isDoneOutcome,
  isTrusted,
  isValidRepo,
  parseOpenPrsPage,
  parseStateLines,
  parseTrustedBots,
  pendingLaunch,
  planTick,
  recoveredLineNeeded,
  reminderDue,
  repoSlug,
  serializeLine,
  stateFileName,
  tickErrorAlarmDue,
  tripState,
  type AlarmKind,
  type OpenPr,
  type PrWatchLine,
} from '../core/pr-watch.js';
import { tokenizeProbeCommand } from '../core/schedule-probe.js';
import {
  defaultOperatorSignalDir,
  writeOperatorSignal,
} from '../observability/signal-delivery/operator-signal.js';
import { resolveOrchestrationBaseUrl } from './kookr-orchestration.js';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
/** The probe's "launch a review task" code. Reachable only after a flushed launch line. */
export const EXIT_LAUNCH = 42;

export const PR_WATCH_PLAYBOOK = 'pr-watch.md';
export const PR_WATCH_CRON = '*/10 * * * *';
const GH_USER_TIMEOUT_MS = 8_000;
const GH_QUERY_TIMEOUT_MS = 10_000;
const MAIL_TIMEOUT_MS = 15_000;
const API_TIMEOUT_MS = 10_000;

export const PR_WATCH_HELP_TEXT = `kookr pr-watch — review and merge pull requests on a watched repository.

Usage:
  kookr pr-watch tick    --repo <owner/name> [--daily-cap N] [--pr-cap N] [--trusted-bots a,b] [--mail-command CMD]
  kookr pr-watch next    --repo <owner/name> [--trusted-bots a,b] [--json]
  kookr pr-watch done    --repo <owner/name> --pr N --sha SHA --outcome merged|commented|skipped|failed
  kookr pr-watch status  --repo <owner/name> [--json]
  kookr pr-watch reset   --repo <owner/name>
  kookr pr-watch enable  --repo <owner/name> --cwd PATH [--baseline] [--daily-cap N] [--pr-cap N] [--trusted-bots a,b] [--mail-command CMD]
  kookr pr-watch disable --repo <owner/name>

tick     The schedule's probe (every 10 minutes). Asks GitHub once for the open
         pull requests. When one is due for a review, appends a launch line to
         the state file, flushes it, prints "launch #N <sha>" and exits 42, which
         makes the schedule launch one review task. Otherwise exits 0 and prints
         a one-line summary. A PR is due when it is not a draft, its head commit
         is at least 15 minutes old (120 when you opened it), and its checks are
         not pending (or have been pending for 2 hours).
         Limits, counted only from the state file:
           - 2 launches per (PR, head commit), ever;
           - --pr-cap launches per PR in any 24 h (default ${DEFAULT_PR_CAP}), then that PR
             waits silently;
           - --daily-cap launches per repository in any 24 h (default ${DEFAULT_DAILY_CAP}).
             Reaching it trips the breaker: nothing launches until "reset", and
             you get an alarm on Telegram (and by email with a mail command),
             repeated every 24 h while tripped. A tripped tick prints
             "TRIPPED: <reason>".
         6 failed ticks in a row raise one alarm.
next     For the review task: prints the launch it owns (PR, head commit, URL,
         attempt 1 or 2, trusted: true|false). Exits 1 when there is none.
done     For the review task: records the outcome for that PR and commit.
status   Shows whether the breaker is tripped, whether the repository's
         schedule is enabled (--json: scheduleEnabled true|false, or null when
         the schedule lookup failed), the launches in the last 24 h, the
         launches with no "done", and the latest errors.
reset    Re-arms a tripped breaker.
enable   Creates or updates the repository's PR Watch schedule (cron
         "${PR_WATCH_CRON}", playbook ${PR_WATCH_PLAYBOOK}) and enables it.
         --baseline marks every open PR's current head as already handled, so the
         existing backlog is not reviewed. Without it, prints how many PRs are
         due now.
disable  Disables the schedule.

Options:
  --repo <owner/name>   The watched repository (required).
  --daily-cap N         Repository launches per 24 h before the breaker trips (default ${DEFAULT_DAILY_CAP}).
  --pr-cap N            Launches per PR per 24 h (default ${DEFAULT_PR_CAP}).
  --trusted-bots a,b    Bot logins whose PRs count as trusted (default ${DEFAULT_TRUSTED_BOTS.join(',')}).
  --mail-command CMD    Command that emails an alarm (text on stdin, run without a
                        shell, 15 s timeout). Falls back to KOOKR_PR_WATCH_MAIL_COMMAND.
  --cwd PATH            enable: the working directory for review tasks.
  --pr N, --sha SHA, --outcome X   done: the launch being closed and how it ended.
  --json                Machine-readable output (next, status).
  -h, --help            Show this help.

State: ~/.kookr/pr-watch/<owner>__<repo>.jsonl (append-only; one JSON object per line).

Exit codes:
  0   Done; for tick, nothing to launch (or tripped).
  1   Error (GitHub unreachable, empty --repo, no pending launch for "next").
  2   Usage error.
  42  tick only: a launch line was written; launch one review task.
`;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one command with argv (no shell). */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number },
) => Promise<CommandResult>;

export interface PrWatchCliIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (...args: unknown[]) => void };
  err?: { error: (...args: unknown[]) => void };
  now?: () => Date;
  run?: CommandRunner;
  fetchImpl?: typeof fetch;
  /** Appends text to a file and fsyncs it before returning. Throws on failure. */
  appendDurable?: (path: string, text: string) => void;
}

interface ResolvedIo {
  env: NodeJS.ProcessEnv;
  out: { log: (...args: unknown[]) => void };
  err: { error: (...args: unknown[]) => void };
  now: () => Date;
  run: CommandRunner;
  fetchImpl: typeof fetch;
  appendDurable: (path: string, text: string) => void;
}

const VERBS = ['tick', 'next', 'done', 'status', 'reset', 'enable', 'disable'] as const;
type Verb = typeof VERBS[number];

export interface ParsedPrWatchArgs {
  verb?: Verb;
  repo?: string;
  dailyCap?: string;
  prCap?: string;
  trustedBots?: string;
  mailCommand?: string;
  cwd?: string;
  pr?: string;
  sha?: string;
  outcome?: string;
  baseline: boolean;
  json: boolean;
  help: boolean;
  error?: string;
}

const VALUE_FLAGS: Record<string, keyof ParsedPrWatchArgs> = {
  '--repo': 'repo',
  '--daily-cap': 'dailyCap',
  '--pr-cap': 'prCap',
  '--trusted-bots': 'trustedBots',
  '--mail-command': 'mailCommand',
  '--cwd': 'cwd',
  '--pr': 'pr',
  '--sha': 'sha',
  '--outcome': 'outcome',
};

/**
 * Parse argv. A value flag followed by nothing or by another `--flag` gets
 * the empty string: the schedule interpolates an empty parameter into
 * `--mail-command ""`, and the probe tokenizer drops the empty quotes, so the
 * tick sees a bare `--mail-command`. Each verb decides what an empty value
 * means.
 */
export function parsePrWatchArgs(argv: string[]): ParsedPrWatchArgs {
  const out: ParsedPrWatchArgs = { baseline: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') out.help = true;
    else if (tok === '--json') out.json = true;
    else if (tok === '--baseline') out.baseline = true;
    else if (tok in VALUE_FLAGS) {
      const next = argv[i + 1];
      let value = '';
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      }
      (out as unknown as Record<string, string>)[VALUE_FLAGS[tok] as string] = value;
    } else if (tok.startsWith('-')) return { ...out, error: `unknown option: ${tok}` };
    else if (out.verb === undefined) {
      if (!(VERBS as readonly string[]).includes(tok)) return { ...out, error: `unknown verb: ${tok}` };
      out.verb = tok as Verb;
    } else return { ...out, error: `unexpected argument: ${tok}` };
  }
  return out;
}

/** An empty cap means the default; anything else must be a positive integer. */
function parseCap(raw: string | undefined, fallback: number, flag: string): number | string {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) return `${flag} must be a positive integer (got "${raw}")`;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) return `${flag} must be a positive integer (got "${raw}")`;
  return n;
}

const defaultRun: CommandRunner = (cmd, args, opts = {}) =>
  new Promise((resolveRun) => {
    const child = execFile(
      cmd,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: opts.timeoutMs ?? 30_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolveRun({ code, stdout: String(stdout), stderr: String(stderr) || (error && code !== 0 ? error.message : '') });
      },
    );
    child.stdin?.on('error', () => { /* the command may exit without reading stdin */ });
    child.stdin?.end(opts.input ?? '');
  });

/**
 * Append and fsync, so the line is on disk before the caller acts on it
 * (invariant I1). If the file ends in a torn line (no trailing newline, after
 * a crash mid-write), a newline goes first so the new line stays parseable.
 */
export function appendDurableSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  let prefix = '';
  if (existsSync(path)) {
    const size = statSync(path).size;
    if (size > 0) {
      const rfd = openSync(path, 'r');
      try {
        const last = Buffer.alloc(1);
        readSync(rfd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      } finally {
        closeSync(rfd);
      }
    }
  }
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, prefix + text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `~/.kookr/pr-watch`, fixed so the probe (server env) and the review task (agent env) share it. */
export function prWatchStateDir(env: NodeJS.ProcessEnv): string {
  return join(env.HOME ?? homedir(), '.kookr', 'pr-watch');
}

function readLines(path: string): PrWatchLine[] {
  if (!existsSync(path)) return [];
  return parseStateLines(readFileSync(path, 'utf8'));
}

function nowIso(io: ResolvedIo): string {
  return io.now().toISOString();
}

export async function runPrWatchCli(argv: string[], ioIn: PrWatchCliIo = {}): Promise<number> {
  const io: ResolvedIo = {
    env: ioIn.env ?? process.env,
    out: ioIn.out ?? console,
    err: ioIn.err ?? console,
    now: ioIn.now ?? (() => new Date()),
    run: ioIn.run ?? defaultRun,
    fetchImpl: ioIn.fetchImpl ?? fetch,
    appendDurable: ioIn.appendDurable ?? appendDurableSync,
  };
  const args = parsePrWatchArgs(argv);
  if (args.help || argv.length === 0) {
    io.out.log(PR_WATCH_HELP_TEXT);
    return args.help ? EXIT_OK : EXIT_USAGE;
  }
  if (args.error) {
    io.err.error(`kookr pr-watch: ${args.error}`);
    return EXIT_USAGE;
  }
  if (!args.verb) {
    io.err.error('kookr pr-watch: missing verb (tick, next, done, status, reset, enable, disable)');
    return EXIT_USAGE;
  }
  const repo = (args.repo ?? '').trim();
  if (!repo) {
    // An unresolved {{repo}} template becomes an empty string: an error, never a launch.
    io.err.error(`kookr pr-watch ${args.verb}: --repo is required (owner/name)`);
    return EXIT_ERROR;
  }
  if (!isValidRepo(repo)) {
    io.err.error(`kookr pr-watch ${args.verb}: invalid --repo "${repo}" (expected owner/name)`);
    return EXIT_USAGE;
  }
  try {
    switch (args.verb) {
      case 'tick': return await runTickRecordingErrors(repo, args, io);
      case 'next': return await runNext(repo, args, io);
      case 'done': return runDone(repo, args, io);
      case 'status': return await runStatus(repo, args, io);
      case 'reset': return await runReset(repo, io);
      case 'enable': return await runEnable(repo, args, io);
      case 'disable': return await runDisable(repo, io);
    }
  } catch (err) {
    // Never 42 from here: only runTick's launch branch returns EXIT_LAUNCH.
    io.err.error(`kookr pr-watch ${args.verb}: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_ERROR;
  }
}

function stateFile(repo: string, io: ResolvedIo): string {
  return join(prWatchStateDir(io.env), stateFileName(repo));
}

function append(repo: string, io: ResolvedIo, line: PrWatchLine): void {
  io.appendDurable(stateFile(repo, io), serializeLine(line));
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

async function ghLogin(io: ResolvedIo): Promise<string> {
  const res = await io.run('gh', ['api', 'user', '--jq', '.login'], { timeoutMs: GH_USER_TIMEOUT_MS });
  const login = res.stdout.trim();
  if (res.code !== 0 || !login) throw new Error(`gh api user failed: ${oneLine(res.stderr) || `exit ${res.code}`}`);
  return login;
}

async function ghOpenPrs(repo: string, io: ResolvedIo): Promise<{ prs: OpenPr[]; truncated: boolean }> {
  const [owner, name] = repo.split('/');
  const res = await io.run(
    'gh',
    ['api', 'graphql', '-f', `query=${OPEN_PRS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`],
    { timeoutMs: GH_QUERY_TIMEOUT_MS },
  );
  if (res.code !== 0) throw new Error(`gh api graphql failed: ${oneLine(res.stderr) || `exit ${res.code}`}`);
  return parseOpenPrsPage(res.stdout);
}

function oneLine(text: string): string {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 300) ?? '';
}

// ---------------------------------------------------------------------------
// Alarms
// ---------------------------------------------------------------------------

interface AlarmContext {
  repo: string;
  dailyCap: number;
  prCap: number;
  mailCommand: string;
}

/**
 * Raise an alarm: an operator signal (Telegram, Discord), then the `alarm`
 * line, then the optional email. The alarm line is written only after the
 * signal is spooled, so a failed spool is retried by the next tick. Email is
 * last and best-effort, so a slow mail server cannot delay the state.
 */
async function raiseAlarm(
  ctx: AlarmContext,
  kind: AlarmKind,
  reason: string,
  io: ResolvedIo,
): Promise<void> {
  const lines = readLines(stateFile(ctx.repo, io));
  const now = io.now();
  const ts = now.toISOString();
  const title = alarmTitle(ctx.repo, kind);
  const text = alarmText({ repo: ctx.repo, kind, reason, lines, now, dailyCap: ctx.dailyCap, prCap: ctx.prCap });
  try {
    await writeOperatorSignal(
      defaultOperatorSignalDir(io.env),
      {
        // The timestamp comes before the repo, so a long repo name truncated by
        // signalFileName cannot make two alarms share a file.
        key: `pr-watch:${ts}:${repoSlug(ctx.repo)}:${kind}`,
        kind: 'alert',
        source: 'pr-watch',
        title,
        detail: text,
        createdAt: ts,
      },
    );
  } catch (err) {
    io.err.error(`kookr pr-watch: could not spool the ${kind} alarm (retried next tick): ${errMsg(err)}`);
    return;
  }
  append(ctx.repo, io, { t: 'alarm', kind, ts });
  await sendMail(ctx.mailCommand, title, text, io);
}

/** Split the mail command like a probe command (no shell); expand a leading `~/`. */
export function mailArgv(command: string, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? homedir();
  return tokenizeProbeCommand(command).map((tok) => (tok.startsWith('~/') ? join(home, tok.slice(2)) : tok));
}

async function sendMail(command: string, title: string, text: string, io: ResolvedIo): Promise<void> {
  if (!command.trim()) return;
  const [cmd, ...args] = mailArgv(command, io.env);
  if (!cmd) return;
  // Raw RFC 5322 message: the documented curl smtps recipe sends stdin as-is.
  const input = `Subject: [kookr] ${title}\n\n${text}\n`;
  try {
    const res = await io.run(cmd, args, { input, timeoutMs: MAIL_TIMEOUT_MS });
    if (res.code !== 0) io.err.error(`kookr pr-watch: mail command failed: ${oneLine(res.stderr) || `exit ${res.code}`}`);
  } catch (err) {
    io.err.error(`kookr pr-watch: mail command failed: ${errMsg(err)}`);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// tick
// ---------------------------------------------------------------------------

/**
 * Run a tick; an unexpected failure (a local read, write or compaction error)
 * is recorded as a `tick-error` too, as far as the disk allows, so a tick that
 * keeps failing still reaches the 6-error alarm instead of going quiet.
 */
async function runTickRecordingErrors(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): Promise<number> {
  try {
    return await runTick(repo, args, io);
  } catch (err) {
    const msg = `local error: ${errMsg(err)}`;
    io.err.error(`kookr pr-watch tick: ${msg}`);
    io.out.log(`error: ${msg}`);
    try {
      append(repo, io, { t: 'tick-error', msg, ts: nowIso(io) });
      if (tickErrorAlarmDue(readLines(stateFile(repo, io)))) {
        await raiseAlarm(alarmContext(repo, args, io), 'tick-errors', msg, io);
      }
    } catch (inner) {
      io.err.error(`kookr pr-watch tick: could not record the error either: ${errMsg(inner)}`);
    }
    return EXIT_ERROR;
  }
}

function alarmContext(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): AlarmContext {
  const dailyCap = parseCap(args.dailyCap, DEFAULT_DAILY_CAP, '--daily-cap');
  const prCap = parseCap(args.prCap, DEFAULT_PR_CAP, '--pr-cap');
  return {
    repo,
    dailyCap: typeof dailyCap === 'number' ? dailyCap : DEFAULT_DAILY_CAP,
    prCap: typeof prCap === 'number' ? prCap : DEFAULT_PR_CAP,
    mailCommand: args.mailCommand?.trim() || io.env.KOOKR_PR_WATCH_MAIL_COMMAND?.trim() || '',
  };
}

/**
 * One tick. Prints exactly one line on stdout (the schedule receipt takes the
 * last stdout line); details go to stderr. Returns 42 only from the launch
 * branch, after the launch line is on disk.
 */
async function runTick(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): Promise<number> {
  const dailyCap = parseCap(args.dailyCap, DEFAULT_DAILY_CAP, '--daily-cap');
  const prCap = parseCap(args.prCap, DEFAULT_PR_CAP, '--pr-cap');
  for (const cap of [dailyCap, prCap]) {
    if (typeof cap === 'string') {
      io.err.error(`kookr pr-watch tick: ${cap}`);
      return EXIT_USAGE;
    }
  }
  const ctx: AlarmContext = {
    repo,
    dailyCap: dailyCap as number,
    prCap: prCap as number,
    mailCommand: args.mailCommand?.trim() || io.env.KOOKR_PR_WATCH_MAIL_COMMAND?.trim() || '',
  };
  const path = stateFile(repo, io);
  let lines = readLines(path);

  // Step 1: tripped? Launch nothing; remind every 24 h.
  const trip = tripState(lines);
  if (trip.tripped) {
    if (reminderDue(lines, io.now())) await raiseAlarm(ctx, 'reminder', trip.trip?.reason ?? 'tripped', io);
    io.out.log(`TRIPPED: ${trip.trip?.reason ?? 'unknown'}`);
    return EXIT_OK;
  }

  // Step 2: one query (plus the cached operator login).
  let login: string;
  let prs: OpenPr[];
  let truncated: boolean;
  try {
    login = await ghLogin(io);
    ({ prs, truncated } = await ghOpenPrs(repo, io));
  } catch (err) {
    const msg = errMsg(err);
    append(repo, io, { t: 'tick-error', msg, ts: nowIso(io) });
    if (tickErrorAlarmDue(readLines(path))) await raiseAlarm(ctx, 'tick-errors', msg, io);
    io.err.error(`kookr pr-watch tick: ${msg}`);
    io.out.log(`error: ${msg}`);
    return EXIT_ERROR;
  }
  if (recoveredLineNeeded(lines)) {
    append(repo, io, { t: 'tick-recovered', ts: nowIso(io) });
    lines = readLines(path);
  }
  if (truncated) {
    io.err.error('kookr pr-watch tick: more than 100 open PRs; only the 100 oldest are considered, and compaction is skipped');
  } else {
    lines = compactIfLarge(path, lines, prs, io);
  }

  // Steps 3 to 7.
  const decision = planTick(lines, prs, { now: io.now(), operatorLogin: login, dailyCap: ctx.dailyCap, prCap: ctx.prCap });
  switch (decision.kind) {
    case 'quiet':
      io.out.log(decision.summary);
      return EXIT_OK;
    case 'trip':
      append(repo, io, { t: 'trip', reason: decision.reason, ts: nowIso(io) });
      await raiseAlarm(ctx, 'trip', decision.reason, io);
      io.out.log(`TRIPPED: ${decision.reason}`);
      return EXIT_OK;
    case 'launch': {
      try {
        append(repo, io, { t: 'launch', pr: decision.pr, sha: decision.sha, ts: nowIso(io) });
      } catch (err) {
        // I1: no flushed launch line, no launch.
        io.err.error(`kookr pr-watch tick: could not record the launch, not launching: ${errMsg(err)}`);
        io.out.log(`error: could not record the launch for #${decision.pr}`);
        return EXIT_ERROR;
      }
      io.err.error(decision.summary);
      io.out.log(`launch #${decision.pr} ${decision.sha.slice(0, 12)}`);
      return EXIT_LAUNCH;
    }
  }
}

/** Rewrite the file atomically (temp file + rename) when it passes 1 MB. */
function compactIfLarge(path: string, lines: PrWatchLine[], prs: readonly OpenPr[], io: ResolvedIo): PrWatchLine[] {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return lines;
  }
  if (size <= COMPACT_THRESHOLD_BYTES) return lines;
  // Re-read just before the rewrite: a `done` or `reset` appended while the
  // tick waited on GitHub must not be lost by the rename.
  const current = readLines(path);
  const kept = compactLines(current, new Set(prs.map((p) => p.number)), io.now());
  const tmp = `${path}.compact-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, kept.map(serializeLine).join(''));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  io.err.error(`kookr pr-watch tick: compacted the state file (${current.length} → ${kept.length} lines)`);
  return kept;
}

// ---------------------------------------------------------------------------
// next / done
// ---------------------------------------------------------------------------

const SINGLE_PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url
      state
      isDraft
      headRefOid
      isCrossRepository
      author { login __typename }
    }
  }
}`;

interface NextReport {
  repo: string;
  pr: number;
  sha: string;
  launchedAt: string;
  /** How many launches this (PR, SHA) has had, this one included (at most 2). */
  attempt: number;
  url: string;
  trusted: boolean;
  author: string | null;
  /** OPEN, CLOSED or MERGED, as GitHub reports it now; null when the lookup failed. */
  state: string | null;
  isDraft: boolean | null;
  /** The PR's head commit now. If it differs from `sha`, the PR moved. */
  currentSha: string | null;
  lookupError?: string;
}

async function runNext(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): Promise<number> {
  const lines = readLines(stateFile(repo, io));
  const launch = pendingLaunch(lines);
  if (!launch) {
    if (args.json) io.out.log(JSON.stringify({ repo, pending: null }));
    else io.out.log(`No pending PR Watch launch for ${repo}.`);
    return EXIT_ERROR;
  }
  const report: NextReport = {
    repo,
    pr: launch.pr,
    sha: launch.sha,
    launchedAt: launch.ts,
    attempt: lines.filter((l) => l.t === 'launch' && l.pr === launch.pr && l.sha === launch.sha).length,
    url: `https://github.com/${repo}/pull/${launch.pr}`,
    trusted: false,
    author: null,
    state: null,
    isDraft: null,
    currentSha: null,
  };
  try {
    const login = await ghLogin(io);
    const [owner, name] = repo.split('/');
    const res = await io.run(
      'gh',
      ['api', 'graphql', '-f', `query=${SINGLE_PR_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${launch.pr}`],
      { timeoutMs: GH_QUERY_TIMEOUT_MS },
    );
    if (res.code !== 0) throw new Error(`gh api graphql failed: ${oneLine(res.stderr) || `exit ${res.code}`}`);
    const pr = (JSON.parse(res.stdout) as { data?: { repository?: { pullRequest?: Record<string, any> | null } } })
      .data?.repository?.pullRequest;
    if (!pr) throw new Error(`pull request #${launch.pr} not found`);
    const rawLogin = typeof pr.author?.login === 'string' ? pr.author.login : null;
    const author = rawLogin && pr.author.__typename === 'Bot' && !rawLogin.endsWith('[bot]') ? `${rawLogin}[bot]` : rawLogin;
    report.url = typeof pr.url === 'string' ? pr.url : report.url;
    report.author = author;
    report.state = typeof pr.state === 'string' ? pr.state : null;
    report.isDraft = pr.isDraft === true;
    report.currentSha = typeof pr.headRefOid === 'string' ? pr.headRefOid : null;
    report.trusted = isTrusted(
      { author, isCrossRepository: pr.isCrossRepository === true },
      login,
      parseTrustedBots(args.trustedBots),
    );
  } catch (err) {
    // Unknown author: report untrusted, so the task applies the stricter rules.
    report.lookupError = errMsg(err);
  }
  if (args.json) {
    io.out.log(JSON.stringify(report));
  } else {
    io.out.log(`#${report.pr} ${report.sha} ${report.url} (attempt ${report.attempt} of ${MAX_ATTEMPTS_PER_SHA})`);
    io.out.log(`trusted: ${report.trusted}`);
    io.out.log(`author: ${report.author ?? 'unknown'}  state: ${report.state ?? 'unknown'}  draft: ${report.isDraft ?? 'unknown'}`);
    if (report.currentSha && report.currentSha !== report.sha) io.out.log(`moved: head is now ${report.currentSha}`);
    if (report.lookupError) io.out.log(`lookup error: ${report.lookupError}`);
  }
  return EXIT_OK;
}

function runDone(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): number {
  const pr = Number(args.pr);
  const sha = (args.sha ?? '').trim();
  if (!args.pr || !/^\d+$/.test(args.pr) || !Number.isSafeInteger(pr) || pr < 1) {
    io.err.error('kookr pr-watch done: --pr must be a pull request number');
    return EXIT_USAGE;
  }
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) {
    io.err.error('kookr pr-watch done: --sha must be the head commit SHA from "next"');
    return EXIT_USAGE;
  }
  if (!isDoneOutcome(args.outcome)) {
    io.err.error(`kookr pr-watch done: --outcome must be one of ${DONE_OUTCOMES.join(', ')}`);
    return EXIT_USAGE;
  }
  const lines = readLines(stateFile(repo, io));
  // A prefix from `next`'s short form still closes the full SHA's launch.
  const launch = [...lines].reverse().find((l) => l.t === 'launch' && l.pr === pr && l.sha.startsWith(sha.toLowerCase()));
  const fullSha = launch && launch.t === 'launch' ? launch.sha : sha;
  if (!launch) io.err.error(`kookr pr-watch done: note: no launch of #${pr} at ${sha} is recorded; writing the outcome anyway`);
  append(repo, io, { t: 'done', pr, sha: fullSha, outcome: args.outcome, ts: nowIso(io) });
  io.out.log(`recorded: #${pr} ${fullSha.slice(0, 12)} ${args.outcome}`);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// status / reset
// ---------------------------------------------------------------------------

/**
 * Whether the repository's PR Watch schedule exists and is enabled: true or
 * false, or null when the schedule API could not be asked. Other automation
 * (goal-supervisor's own-PR sweep) reads it to stay off a watched repository,
 * so "unknown" must never read as "off". A failed lookup never fails status:
 * the breaker readout is local and must survive a down server.
 */
async function scheduleEnabled(repo: string, io: ResolvedIo): Promise<boolean | null> {
  try {
    const schedule = await findSchedule(repo, io);
    return schedule !== null && schedule.enabled === true;
  } catch {
    return null;
  }
}

async function runStatus(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): Promise<number> {
  const status = {
    ...buildStatus(repo, readLines(stateFile(repo, io)), io.now()),
    scheduleEnabled: await scheduleEnabled(repo, io),
  };
  if (args.json) {
    io.out.log(JSON.stringify(status));
    return EXIT_OK;
  }
  io.out.log(`PR Watch ${repo}: ${status.tripped ? `TRIPPED since ${status.trip?.ts} (${status.trip?.reason})` : 'armed'}`);
  io.out.log(`Schedule: ${status.scheduleEnabled === null ? 'unknown (the schedule lookup failed)' : status.scheduleEnabled ? 'enabled' : 'not enabled'}`);
  io.out.log(`Launches in the last 24 h: ${status.launchesLast24h.length}`);
  for (const l of status.launchesLast24h) io.out.log(`  #${l.pr} ${l.sha.slice(0, 12)} ${l.ts}`);
  io.out.log(`Launches with no "done": ${status.unfinished.length}`);
  for (const l of status.unfinished) io.out.log(`  #${l.pr} ${l.sha.slice(0, 12)} ${l.ts}`);
  if (status.recentErrors.length > 0) {
    io.out.log(`Tick errors since the last recovery (latest ${status.recentErrors.length}):`);
    for (const e of status.recentErrors) io.out.log(`  ${e.ts} ${e.msg}`);
  }
  if (status.tripped) io.out.log(`Re-arm: kookr pr-watch reset --repo ${repo}`);
  return EXIT_OK;
}

async function runReset(repo: string, io: ResolvedIo): Promise<number> {
  const ts = nowIso(io);
  append(repo, io, { t: 'reset', ts });
  try {
    // A clear signal under its own key: it never overwrites an alarm file.
    await writeOperatorSignal(defaultOperatorSignalDir(io.env), {
      key: `pr-watch:${ts}:${repoSlug(repo)}:reset`,
      kind: 'clear',
      source: 'pr-watch',
      title: `PR Watch re-armed on ${repo}`,
      createdAt: ts,
    });
  } catch (err) {
    io.err.error(`kookr pr-watch reset: re-armed, but the clear signal was not spooled: ${errMsg(err)}`);
  }
  io.out.log(`PR Watch re-armed on ${repo}. The repository cap counts launches from now.`);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// enable / disable (the schedule API)
// ---------------------------------------------------------------------------

interface ScheduleLike {
  id: string;
  enabled?: boolean;
  playbook?: { path?: string; parameters?: Record<string, string> };
}

async function api(
  io: ResolvedIo,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const base = await resolveOrchestrationBaseUrl({ env: io.env, fetchImpl: io.fetchImpl });
  if (base.kind !== 'ok') throw new Error('no Kookr server reachable (set KOOKR_PORT or KOOKR_API_BASE_URL)');
  const token = io.env.KOOKR_API_TOKEN?.trim();
  const res = await io.fetchImpl(`${base.baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Kookr-Launch-Source': 'cli',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function findSchedule(repo: string, io: ResolvedIo): Promise<ScheduleLike | null> {
  const listed = await api(io, 'GET', '/api/schedules') as { schedules?: ScheduleLike[] } | ScheduleLike[];
  const schedules = Array.isArray(listed) ? listed : (listed?.schedules ?? []);
  return schedules.find((s) => {
    const path = s.playbook?.path ?? '';
    return (path === PR_WATCH_PLAYBOOK || path.endsWith(`/${PR_WATCH_PLAYBOOK}`))
      && s.playbook?.parameters?.repo === repo;
  }) ?? null;
}

async function runEnable(repo: string, args: ParsedPrWatchArgs, io: ResolvedIo): Promise<number> {
  const cwdRaw = (args.cwd ?? '').trim();
  if (!cwdRaw) {
    io.err.error('kookr pr-watch enable: --cwd is required (the working directory for review tasks)');
    return EXIT_USAGE;
  }
  const cwd = isAbsolute(cwdRaw) ? cwdRaw : resolve(cwdRaw);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    // The probe runs in this directory; a missing one fails before the tick
    // can record an error, so no alarm would ever fire.
    io.err.error(`kookr pr-watch enable: --cwd ${cwd} is not a directory`);
    return EXIT_USAGE;
  }
  const dailyCap = parseCap(args.dailyCap, DEFAULT_DAILY_CAP, '--daily-cap');
  const prCap = parseCap(args.prCap, DEFAULT_PR_CAP, '--pr-cap');
  for (const cap of [dailyCap, prCap]) {
    if (typeof cap === 'string') {
      io.err.error(`kookr pr-watch enable: ${cap}`);
      return EXIT_USAGE;
    }
  }

  // Baseline (or count) before the schedule exists, so its first tick already sees it.
  const login = await ghLogin(io);
  const { prs, truncated } = await ghOpenPrs(repo, io);
  if (truncated) io.out.log('Note: more than 100 open PRs; only the 100 oldest are seen (and baselined).');
  const lines = readLines(stateFile(repo, io));
  if (args.baseline) {
    let marked = 0;
    for (const pr of prs) {
      if (lines.some((l) => l.t === 'done' && l.pr === pr.number && l.sha === pr.sha)) continue;
      append(repo, io, { t: 'done', pr: pr.number, sha: pr.sha, outcome: 'skipped', ts: nowIso(io) });
      marked += 1;
    }
    io.out.log(`Baseline: marked ${marked} open PR head(s) as already handled; only new pushes are reviewed.`);
  } else {
    const due = countDue(lines, prs, { now: io.now(), operatorLogin: login, dailyCap: dailyCap as number, prCap: prCap as number });
    io.out.log(`${prs.length} open PR(s), ${due} due for a review now.`);
    if (due >= (dailyCap as number)) {
      io.out.log(
        `That is at least the daily cap (${dailyCap as number}): the breaker would trip within a day. `
          + 'Re-run with --baseline to skip the backlog, or raise --daily-cap.',
      );
    }
  }

  const parameters: Record<string, string> = {
    repo,
    dailyCap: String(dailyCap),
    prCap: String(prCap),
    trustedBots: parseTrustedBots(args.trustedBots).join(','),
    mailCommand: (args.mailCommand ?? '').trim(),
  };
  const definition = {
    name: `PR Watch: ${repo}`,
    cron: PR_WATCH_CRON,
    cwd,
    playbook: { path: PR_WATCH_PLAYBOOK, scope: 'plugin', parameters },
  };
  const existing = await findSchedule(repo, io);
  if (existing) {
    await api(io, 'PATCH', `/api/schedules/${encodeURIComponent(existing.id)}`, definition);
    await api(io, 'PATCH', `/api/schedules/${encodeURIComponent(existing.id)}`, { enabled: true });
    io.out.log(`Updated and enabled schedule ${existing.id} (${definition.name}, ${PR_WATCH_CRON}).`);
  } else {
    const created = await api(io, 'POST', '/api/schedules', { ...definition, enabled: true }) as { id?: string } | null;
    io.out.log(`Created schedule ${created?.id ?? '?'} (${definition.name}, ${PR_WATCH_CRON}).`);
  }
  return EXIT_OK;
}

async function runDisable(repo: string, io: ResolvedIo): Promise<number> {
  const existing = await findSchedule(repo, io);
  if (!existing) {
    io.err.error(`kookr pr-watch disable: no PR Watch schedule for ${repo}`);
    return EXIT_ERROR;
  }
  await api(io, 'PATCH', `/api/schedules/${encodeURIComponent(existing.id)}`, { enabled: false });
  io.out.log(`Disabled schedule ${existing.id} (PR Watch: ${repo}).`);
  return EXIT_OK;
}
