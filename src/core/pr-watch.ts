/**
 * PR Watch — the pure decision logic (RFC docs/rfc/rfc-pr-watch.md, issue #4336).
 *
 * PR Watch reviews and merges the open pull requests of a watched repository.
 * A schedule fires every 10 minutes and runs a cheap probe,
 * `kookr pr-watch tick`. The tick looks at the open pull requests and decides
 * whether one of them needs a review task. If so, it writes a `launch` line to
 * an append-only state file and exits 42, which makes the schedule launch one
 * review task.
 *
 * The safety rule is that the tick can never launch endlessly, even when its
 * idea of "this PR changed" is wrong. Every limit below is therefore a count
 * over the state file, never a question to GitHub:
 *
 *   - each (PR, head commit) gets at most {@link MAX_ATTEMPTS_PER_SHA} launches,
 *     ever;
 *   - each PR gets at most `prCap` launches in any 24 hours (then it is skipped
 *     silently for the rest of the day);
 *   - the repository gets at most `dailyCap` launches in any 24 hours. Reaching
 *     it writes a `trip` line, which stops all launches until an operator runs
 *     `kookr pr-watch reset`, and raises an alarm.
 *
 * This file has no I/O. `src/cli/kookr-pr-watch.ts` reads the file, asks
 * GitHub, appends lines and sends alarms.
 */

/** A launch, retried after its task died, is attempted at most this often per (PR, SHA). */
export const MAX_ATTEMPTS_PER_SHA = 2;
export const DEFAULT_DAILY_CAP = 20;
export const DEFAULT_PR_CAP = 4;
export const DEFAULT_TRUSTED_BOTS: readonly string[] = ['dependabot[bot]', 'renovate[bot]'];

/** A head commit must be this old before it is reviewed, so a push in progress settles. */
export const MIN_HEAD_AGE_MS = 15 * 60_000;
/**
 * The operator's own pull requests (and their agents', which push with the
 * operator's `gh` login) wait longer, so a still-working agent is left alone.
 */
export const OPERATOR_MIN_HEAD_AGE_MS = 120 * 60_000;
/** Pending checks delay a review, but not forever: after this, review anyway. */
export const PENDING_CHECKS_GIVE_UP_MS = 2 * 60 * 60_000;
export const WINDOW_MS = 24 * 60 * 60_000;
/** A tripped breaker re-alarms when its last alarm is older than this. */
export const REMINDER_INTERVAL_MS = 24 * 60 * 60_000;
/** Consecutive failed ticks before one `tick-errors` alarm. */
export const TICK_ERROR_ALARM_THRESHOLD = 6;
/** Compaction runs when the state file grows past this size. */
export const COMPACT_THRESHOLD_BYTES = 1024 * 1024;
/** Compaction keeps every line younger than this. */
export const COMPACT_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Alarms stay short enough for one phone notification. */
export const ALARM_TEXT_MAX_CHARS = 1500;

export const DONE_OUTCOMES = ['merged', 'commented', 'skipped', 'failed'] as const;
export type DoneOutcome = typeof DONE_OUTCOMES[number];
export type AlarmKind = 'trip' | 'reminder' | 'tick-errors';

export type PrWatchLine =
  | { t: 'launch'; pr: number; sha: string; ts: string }
  | { t: 'done'; pr: number; sha: string; outcome: DoneOutcome; ts: string }
  | { t: 'trip'; reason: string; ts: string }
  | { t: 'alarm'; kind: AlarmKind; ts: string }
  | { t: 'reset'; ts: string }
  | { t: 'tick-error'; msg: string; ts: string }
  | { t: 'tick-recovered'; ts: string };

/** The state of the head commit's checks, as GitHub's `statusCheckRollup.state` reports it. */
export type ChecksState = 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'EXPECTED' | null;

/** One open pull request, as the tick's single GraphQL query returns it. */
export interface OpenPr {
  number: number;
  /** The head commit SHA: the one key used by the tick, `next` and the merge pin. */
  sha: string;
  isDraft: boolean;
  /** Author login; a GitHub App bot is normalised to `name[bot]`. Null for a deleted user. */
  author: string | null;
  isCrossRepository: boolean;
  /** ISO committedDate of the head commit, or null if GitHub did not return it. */
  committedAt: string | null;
  /**
   * The latest ISO time the head can have arrived at, beyond its commit date:
   * the newest of the PR's own `createdAt` and the head commit's check suites'
   * `createdAt` (GitHub creates suites when the commit is pushed). Null when
   * neither is known. A commit can be much older than its push, so the head's
   * age counts from the later of this and {@link committedAt} (issue #4337).
   */
  arrivedAt?: string | null;
  checks: ChecksState;
}

export interface TickOptions {
  now: Date;
  /** The operator's own `gh` login. Agents push with it too. */
  operatorLogin: string;
  dailyCap: number;
  prCap: number;
}

/**
 * What the tick should do. Only `launch` may lead to exit 42, and the CLI
 * writes and flushes the launch line before it exits.
 */
export type TickDecision =
  | { kind: 'quiet'; summary: string }
  | { kind: 'trip'; reason: string }
  | { kind: 'launch'; pr: number; sha: string; summary: string };

// ---------------------------------------------------------------------------
// The state file
// ---------------------------------------------------------------------------

/** `owner/name` → `owner__name.jsonl`. Throws on anything that is not a plain repo slug. */
export function stateFileName(repo: string): string {
  return `${repoSlug(repo)}.jsonl`;
}

export function repoSlug(repo: string): string {
  if (!isValidRepo(repo)) throw new Error(`invalid repository "${repo}" (expected owner/name)`);
  const [owner, name] = repo.split('/');
  return `${owner}__${name}`;
}

export function isValidRepo(repo: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.split('/').some((p) => p === '.' || p === '..');
}

export function serializeLine(line: PrWatchLine): string {
  return `${JSON.stringify(line)}\n`;
}

/**
 * Parse the state file. A line that is not a valid record (for example one
 * torn by a crash mid-write) is skipped, never fatal: a corrupt line must not
 * make the tick throw, and dropping it can only lower a count by one.
 */
export function parseStateLines(text: string): PrWatchLine[] {
  const out: PrWatchLine[] = [];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const line = toLine(value);
    if (line) out.push(line);
  }
  return out;
}

function toLine(value: unknown): PrWatchLine | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.ts !== 'string' || Number.isNaN(Date.parse(v.ts))) return null;
  const ts = v.ts;
  const isPr = Number.isInteger(v.pr) && (v.pr as number) > 0;
  const isSha = typeof v.sha === 'string' && v.sha.length > 0;
  switch (v.t) {
    case 'launch':
      return isPr && isSha ? { t: 'launch', pr: v.pr as number, sha: v.sha as string, ts } : null;
    case 'done':
      return isPr && isSha && isDoneOutcome(v.outcome)
        ? { t: 'done', pr: v.pr as number, sha: v.sha as string, outcome: v.outcome, ts }
        : null;
    case 'trip':
      return { t: 'trip', reason: typeof v.reason === 'string' ? v.reason : 'unknown', ts };
    case 'alarm':
      return v.kind === 'trip' || v.kind === 'reminder' || v.kind === 'tick-errors'
        ? { t: 'alarm', kind: v.kind, ts }
        : null;
    case 'reset':
      return { t: 'reset', ts };
    case 'tick-error':
      return { t: 'tick-error', msg: typeof v.msg === 'string' ? v.msg : '', ts };
    case 'tick-recovered':
      return { t: 'tick-recovered', ts };
    default:
      return null;
  }
}

export function isDoneOutcome(value: unknown): value is DoneOutcome {
  return typeof value === 'string' && (DONE_OUTCOMES as readonly string[]).includes(value);
}

function lastIndexOf(lines: readonly PrWatchLine[], pred: (l: PrWatchLine) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (pred(lines[i])) return i;
  return -1;
}

function ageMs(ts: string, now: Date): number {
  return now.getTime() - Date.parse(ts);
}

// ---------------------------------------------------------------------------
// The breaker
// ---------------------------------------------------------------------------

export interface TripState {
  tripped: boolean;
  /** The latching trip line, when tripped. */
  trip?: { reason: string; ts: string };
}

/** Tripped when the last `trip` line has no later `reset` line. */
export function tripState(lines: readonly PrWatchLine[]): TripState {
  const tripAt = lastIndexOf(lines, (l) => l.t === 'trip');
  const resetAt = lastIndexOf(lines, (l) => l.t === 'reset');
  if (tripAt < 0 || resetAt > tripAt) return { tripped: false };
  const trip = lines[tripAt] as Extract<PrWatchLine, { t: 'trip' }>;
  return { tripped: true, trip: { reason: trip.reason, ts: trip.ts } };
}

/**
 * While tripped, a reminder is due when no trip or reminder alarm was
 * recorded after the trip, or the latest one is older than 24 hours. The
 * first case also covers a tick that wrote the trip line but died before it
 * could alarm.
 */
export function reminderDue(lines: readonly PrWatchLine[], now: Date): boolean {
  const tripAt = lastIndexOf(lines, (l) => l.t === 'trip');
  if (!tripState(lines).tripped) return false;
  const alarmAt = lastIndexOf(lines, (l) => l.t === 'alarm' && l.kind !== 'tick-errors');
  if (alarmAt < tripAt) return true;
  return ageMs(lines[alarmAt].ts, now) >= REMINDER_INTERVAL_MS;
}

/** Launch lines recorded after the last `reset` (the repo cap's counting window starts there). */
function launchesSinceReset(lines: readonly PrWatchLine[]): Array<Extract<PrWatchLine, { t: 'launch' }>> {
  const resetAt = lastIndexOf(lines, (l) => l.t === 'reset');
  return lines
    .slice(resetAt + 1)
    .filter((l): l is Extract<PrWatchLine, { t: 'launch' }> => l.t === 'launch');
}

/**
 * Repository launches in the last 24 hours that count toward `dailyCap`.
 * Launches before the last reset do not count: otherwise the first tick after
 * a reset would find the same 20 launches and trip again at once.
 */
export function repoLaunchesInWindow(lines: readonly PrWatchLine[], now: Date): number {
  return launchesSinceReset(lines).filter((l) => ageMs(l.ts, now) < WINDOW_MS).length;
}

export function prLaunchesInWindow(lines: readonly PrWatchLine[], pr: number, now: Date): number {
  return lines.filter((l) => l.t === 'launch' && l.pr === pr && ageMs(l.ts, now) < WINDOW_MS).length;
}

// ---------------------------------------------------------------------------
// Eligibility and the tick decision
// ---------------------------------------------------------------------------

/** Why a PR is not ready for a review this tick, or null when it is. */
export function ineligibleReason(pr: OpenPr, opts: Pick<TickOptions, 'now' | 'operatorLogin'>): string | null {
  if (pr.isDraft) return 'draft';
  // Unknown commit date: treat the head as brand new, so it waits rather than launching early.
  // A later push, PR creation or check-suite time only makes the head younger, never older,
  // so an old commit pushed (or opened as a PR) just now still waits and its checks are
  // timed from the push, not from the commit date (issue #4337).
  let headAge = pr.committedAt ? ageMs(pr.committedAt, opts.now) : 0;
  if (pr.arrivedAt) headAge = Math.min(headAge, ageMs(pr.arrivedAt, opts.now));
  const ownPr = pr.author !== null && pr.author === opts.operatorLogin;
  const minAge = ownPr ? OPERATOR_MIN_HEAD_AGE_MS : MIN_HEAD_AGE_MS;
  if (!(headAge >= minAge)) return ownPr ? 'own head younger than 120 min' : 'head younger than 15 min';
  const pending = pr.checks === 'PENDING' || pr.checks === 'EXPECTED';
  if (pending && !(headAge >= PENDING_CHECKS_GIVE_UP_MS)) return 'checks pending';
  return null;
}

/** True when the state file already rules out another launch for this (PR, SHA). */
export function shaExhausted(lines: readonly PrWatchLine[], pr: number, sha: string): boolean {
  let launches = 0;
  for (const l of lines) {
    if (l.t === 'done' && l.pr === pr && l.sha === sha) return true;
    if (l.t === 'launch' && l.pr === pr && l.sha === sha) launches += 1;
  }
  return launches >= MAX_ATTEMPTS_PER_SHA;
}

/**
 * The tick's decision, steps 3 to 7 of the RFC (the caller handles step 1,
 * "tripped?", and step 2, the query). The order matters: "nothing due" is
 * checked before the repo cap, so a repo at its cap with nothing to launch
 * stays quiet instead of tripping.
 */
export function planTick(lines: readonly PrWatchLine[], prs: readonly OpenPr[], opts: TickOptions): TickDecision {
  const due = prs
    .filter((pr) => ineligibleReason(pr, opts) === null)
    .filter((pr) => !shaExhausted(lines, pr.number, pr.sha))
    .filter((pr) => prLaunchesInWindow(lines, pr.number, opts.now) < opts.prCap)
    .sort((a, b) => a.number - b.number);

  if (due.length === 0) {
    return { kind: 'quiet', summary: `${prs.length} open PR${prs.length === 1 ? '' : 's'}, 0 due` };
  }

  const repoCount = repoLaunchesInWindow(lines, opts.now);
  if (repoCount >= opts.dailyCap) {
    return {
      kind: 'trip',
      reason: `dailyCap reached: ${repoCount} launches in the last 24 h (cap ${opts.dailyCap}), ${due.length} PR(s) still due`,
    };
  }

  const pick = due[0];
  return {
    kind: 'launch',
    pr: pick.number,
    sha: pick.sha,
    summary: `${prs.length} open PRs, ${due.length} due`,
  };
}

/** Count of open PRs a tick would consider due right now (used by `enable` without `--baseline`). */
export function countDue(lines: readonly PrWatchLine[], prs: readonly OpenPr[], opts: TickOptions): number {
  return prs.filter((pr) => ineligibleReason(pr, opts) === null && !shaExhausted(lines, pr.number, pr.sha)).length;
}

// ---------------------------------------------------------------------------
// Tick errors
// ---------------------------------------------------------------------------

/** A `tick-recovered` line is written only when the previous tick-related line was an error. */
export function recoveredLineNeeded(lines: readonly PrWatchLine[]): boolean {
  const at = lastIndexOf(lines, (l) => l.t === 'tick-error' || l.t === 'tick-recovered');
  return at >= 0 && lines[at].t === 'tick-error';
}

/**
 * One `tick-errors` alarm per outage: due when at least
 * {@link TICK_ERROR_ALARM_THRESHOLD} `tick-error` lines follow the last
 * `tick-recovered` line and no `tick-errors` alarm was raised since. Call it
 * after appending the current error.
 */
export function tickErrorAlarmDue(lines: readonly PrWatchLine[]): boolean {
  const recoveredAt = lastIndexOf(lines, (l) => l.t === 'tick-recovered');
  const since = lines.slice(recoveredAt + 1);
  if (since.some((l) => l.t === 'alarm' && l.kind === 'tick-errors')) return false;
  return since.filter((l) => l.t === 'tick-error').length >= TICK_ERROR_ALARM_THRESHOLD;
}

// ---------------------------------------------------------------------------
// The review task's side: `next`, trust
// ---------------------------------------------------------------------------

/**
 * The launch the current review task owns: the NEWEST launch with no `done`
 * for the same (PR, SHA).
 *
 * The RFC says "oldest". Newest is used instead because a task that died
 * leaves an undone launch behind forever (once its 2 attempts are used, the
 * tick never relaunches it). With "oldest", every later task would be handed
 * that dead launch and the PR the tick actually launched for would never be
 * reviewed. Only one review task runs per repository at a time, and the tick
 * writes the line just before the task starts, so the newest undone launch is
 * always the one this task was started for.
 */
export function pendingLaunch(lines: readonly PrWatchLine[]): Extract<PrWatchLine, { t: 'launch' }> | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l.t !== 'launch') continue;
    const closed = lines.slice(i + 1).some((d) => d.t === 'done' && d.pr === l.pr && d.sha === l.sha);
    if (!closed) return l;
  }
  return null;
}

/**
 * Trusted: the author is the operator or a listed bot, AND the branch lives in
 * the repository itself. A fork PR is never trusted, whoever opened it.
 */
export function isTrusted(
  pr: Pick<OpenPr, 'author' | 'isCrossRepository'>,
  operatorLogin: string,
  trustedBots: readonly string[],
): boolean {
  if (pr.isCrossRepository || pr.author === null) return false;
  return pr.author === operatorLogin || trustedBots.includes(pr.author);
}

export function parseTrustedBots(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_TRUSTED_BOTS];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// GitHub's answer → OpenPr
// ---------------------------------------------------------------------------

/** The GraphQL query the tick runs: one call for every open PR. */
export const OPEN_PRS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: ASC}) {
      nodes {
        number
        headRefOid
        isDraft
        isCrossRepository
        createdAt
        author { login __typename }
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } checkSuites(last: 20) { nodes { createdAt } } } } }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

/**
 * Parse the GraphQL response. Throws on a malformed answer (the tick then
 * records a `tick-error`). GraphQL names a GitHub App bot `dependabot` with
 * `__typename: Bot`; it is normalised to `dependabot[bot]`, the form the REST
 * API and the `trustedBots` list use.
 */
export function parseOpenPrs(json: string): OpenPr[] {
  return parseOpenPrsPage(json).prs;
}

/**
 * Like {@link parseOpenPrs}, and also says whether GitHub has more than the
 * first 100 open PRs (`truncated`). The tick then warns, and skips compaction
 * so it never drops lines about a PR it could not see.
 */
export function parseOpenPrsPage(json: string): { prs: OpenPr[]; truncated: boolean } {
  const parsed = JSON.parse(json) as {
    data?: { repository?: { pullRequests?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean } } } | null };
    errors?: Array<{ message?: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(`GraphQL error: ${parsed.errors.map((e) => e.message ?? '?').join('; ')}`);
  }
  const nodes = parsed.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) throw new Error('GraphQL answer has no pullRequests.nodes');
  const truncated = parsed.data?.repository?.pullRequests?.pageInfo?.hasNextPage === true;
  const prs = nodes.map((node) => {
    const n = node as Record<string, any>;
    if (!Number.isInteger(n.number) || typeof n.headRefOid !== 'string' || !n.headRefOid) {
      throw new Error('GraphQL answer has a pull request without number or headRefOid');
    }
    const commit = n.commits?.nodes?.[0]?.commit ?? null;
    const rawState = commit?.statusCheckRollup?.state ?? null;
    const checks: ChecksState = ['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED'].includes(rawState)
      ? rawState
      : null;
    const login = typeof n.author?.login === 'string' ? n.author.login : null;
    const author = login && n.author.__typename === 'Bot' && !login.endsWith('[bot]') ? `${login}[bot]` : login;
    return {
      number: n.number as number,
      sha: n.headRefOid as string,
      isDraft: n.isDraft === true,
      author,
      isCrossRepository: n.isCrossRepository === true,
      committedAt: typeof commit?.committedDate === 'string' ? commit.committedDate : null,
      arrivedAt: latestTime([n.createdAt, ...(Array.isArray(commit?.checkSuites?.nodes) ? commit.checkSuites.nodes.map((s: any) => s?.createdAt) : [])]),
      checks,
    };
  });
  return { prs, truncated };
}

/** The latest of the values that are valid ISO times, or null when none is. */
function latestTime(values: readonly unknown[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > bestMs) {
      best = v;
      bestMs = ms;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Compaction
// ---------------------------------------------------------------------------

/**
 * Lines to keep when the file passes {@link COMPACT_THRESHOLD_BYTES}: every
 * line from the last 30 days, every line about a PR that is still open, and,
 * whatever their age, the lines the breaker reads: the last `trip`, `reset`,
 * `alarm` and `tick-recovered`, and every `tick-error` after that last
 * recovery. Dropping an old un-reset trip would silently re-arm the breaker.
 * Order is preserved.
 */
export function compactLines(lines: readonly PrWatchLine[], openPrs: ReadonlySet<number>, now: Date): PrWatchLine[] {
  const keepIndex = new Set<number>();
  for (const t of ['trip', 'reset', 'alarm', 'tick-recovered'] as const) {
    const at = lastIndexOf(lines, (l) => l.t === t);
    if (at >= 0) keepIndex.add(at);
  }
  const recoveredAt = lastIndexOf(lines, (l) => l.t === 'tick-recovered');
  return lines.filter((l, i) => {
    if (keepIndex.has(i)) return true;
    if (ageMs(l.ts, now) < COMPACT_KEEP_MS) return true;
    if ((l.t === 'launch' || l.t === 'done') && openPrs.has(l.pr)) return true;
    if (l.t === 'tick-error' && i > recoveredAt) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Alarm text
// ---------------------------------------------------------------------------

export interface AlarmInput {
  repo: string;
  kind: AlarmKind;
  /** The trip reason, or the last tick error. */
  reason: string;
  lines: readonly PrWatchLine[];
  now: Date;
  dailyCap: number;
  prCap: number;
}

export function alarmTitle(repo: string, kind: AlarmKind): string {
  switch (kind) {
    case 'trip': return `PR Watch stopped launching on ${repo}`;
    case 'reminder': return `PR Watch is still stopped on ${repo}`;
    case 'tick-errors': return `PR Watch cannot read ${repo}`;
  }
}

/**
 * The alarm body, under {@link ALARM_TEXT_MAX_CHARS}: what tripped and its
 * counts, the last 5 launches and whether each finished, and the exact
 * command that re-arms the breaker.
 */
export function alarmText(input: AlarmInput): string {
  const { repo, kind, lines, now } = input;
  // The title is sent separately (signal title, email Subject), so it is not repeated here.
  const out: string[] = [`Repository: ${repo}`];
  if (kind === 'tick-errors') {
    out.push(`The last ${TICK_ERROR_ALARM_THRESHOLD}+ ticks failed. Last error: ${clip(input.reason, 300)}`);
    out.push(`Launches continue once GitHub answers again. Check: kookr pr-watch status --repo ${repo}`);
    return clip(out.join('\n'), ALARM_TEXT_MAX_CHARS);
  }
  out.push(`Reason: ${clip(input.reason, 300)}`);
  out.push(
    `Counts: ${repoLaunchesInWindow(lines, now)} launches in the last 24 h `
      + `(dailyCap ${input.dailyCap}, prCap ${input.prCap} per PR).`,
  );
  const recent = lines.filter((l): l is Extract<PrWatchLine, { t: 'launch' }> => l.t === 'launch').slice(-5);
  if (recent.length > 0) {
    out.push('Last launches:');
    for (const l of recent) {
      const done = lines.find((d) => d.t === 'done' && d.pr === l.pr && d.sha === l.sha);
      const state = done && done.t === 'done' ? `done (${done.outcome})` : 'not finished';
      out.push(`  #${l.pr} ${l.sha.slice(0, 12)} ${l.ts} ${state}`);
    }
  }
  out.push('No review task is launched until it is re-armed:');
  out.push(`  kookr pr-watch reset --repo ${repo}`);
  return clip(out.join('\n'), ALARM_TEXT_MAX_CHARS);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface PrWatchStatus {
  repo: string;
  tripped: boolean;
  trip?: { reason: string; ts: string };
  launchesLast24h: Array<{ pr: number; sha: string; ts: string }>;
  /** Launches with no `done` line for the same (PR, SHA). */
  unfinished: Array<{ pr: number; sha: string; ts: string }>;
  /** Tick errors since the last recovery, newest last (at most 5). */
  recentErrors: Array<{ msg: string; ts: string }>;
}

export function buildStatus(repo: string, lines: readonly PrWatchLine[], now: Date): PrWatchStatus {
  const trip = tripState(lines);
  const launches = lines.filter((l): l is Extract<PrWatchLine, { t: 'launch' }> => l.t === 'launch');
  const recoveredAt = lastIndexOf(lines, (l) => l.t === 'tick-recovered');
  return {
    repo,
    tripped: trip.tripped,
    ...(trip.trip ? { trip: trip.trip } : {}),
    launchesLast24h: launches
      .filter((l) => ageMs(l.ts, now) < WINDOW_MS)
      .map(({ pr, sha, ts }) => ({ pr, sha, ts })),
    unfinished: launches
      .filter((l) => !lines.some((d) => d.t === 'done' && d.pr === l.pr && d.sha === l.sha))
      .map(({ pr, sha, ts }) => ({ pr, sha, ts })),
    recentErrors: lines
      .slice(recoveredAt + 1)
      .filter((l): l is Extract<PrWatchLine, { t: 'tick-error' }> => l.t === 'tick-error')
      .slice(-5)
      .map(({ msg, ts }) => ({ msg, ts })),
  };
}
