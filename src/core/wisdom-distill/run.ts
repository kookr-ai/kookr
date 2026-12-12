/**
 * Weekly wisdom distillation (issue #4316, slice M3): the two steps of a run.
 *
 *   collect  Check the week has not run, take the lock, build the source pool
 *            and write it to the week's work directory with the store's
 *            current claims, so the drafting model can avoid duplicates.
 *   run      Read the model's drafts, sort them into guards and judgments, gate
 *            each judgment, apply at most 5 techniques with `wisdom apply`, and
 *            write the week's report (contract A, read by the M4 digest).
 *
 * The model step (drafting) happens between the two, in the playbook
 * (plugin/playbooks/wisdom-distill.md). Everything here is deterministic
 * except the blind check, which the caller supplies as a {@link BlindChecker}.
 *
 * Files under the reports directory ($KOOKR_WISDOM_REPORTS_DIR, default
 * ~/.kookr/wisdom-reports):
 *   distill-<YYYY>-W<ww>.json          the week's report; created once, never overwritten
 *   distill-<YYYY>-W<ww>.dry-run.json  a dry run's report; replaced by the next dry run
 *   pause.json                         contract B, written by M4: apply nothing while it exists
 *   .distill.lock                      held from collect to the end of run
 *   .work/<week>[.dry-run]/            pool.json, drafts.json, applied.jsonl
 * Only the two report names match `distill-*.json`.
 */
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approvalRecord,
  blindPayload,
  draftedTextProblem,
  DUPLICATE_SIMILARITY,
  entryFileText,
  entrySources,
  independence,
  judgmentTexts,
  MAX_APPLIED,
  MAX_DRAFTED,
  modelFamily,
  parseDraft,
  parseDraftsFile,
  similarity,
  substanceProblem,
  type BlindChecker,
  type CheckerResolver,
  type JudgmentDraft,
} from './gate.js';
import { buildPool, exclusionReason, staleItems, type PoolItem, type PoolResult, type PoolSource, type SourceReaders } from './sources.js';

// ---------------------------------------------------------------------------
// Contract A
// ---------------------------------------------------------------------------

export interface DistillReport {
  schema: 1;
  week: string;
  started: string;
  finished: string;
  dry_run: boolean;
  paused: boolean;
  sources: Partial<Record<PoolSource, number>>;
  applied: Array<{ id: string; kind: string; status: string; claim: string }>;
  values: Array<{ claim: string; reason: string }>;
  rejected: Array<{ claim: string; reason: string }>;
  /** A dry run's candidates that passed the gate and would be applied by a real run (never filled by a real run). */
  would_apply: Array<{ claim: string; kind: string }>;
  guards: Array<{ title: string; issue_url: string | null }>;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface WisdomResult {
  code: number;
  out: string;
  err: string;
}

/**
 * Runs the `wisdom` CLI. Production runs Kookr's `bin/wisdom` shim, so the core
 * pin in config/wisdom-core.fingerprint always applies; tests run the shim's
 * logic in-process with a temp pin over a synthetic store. `storeDir`, when
 * given, points that one call at another store (the temp copy for check (a));
 * the pin still applies to it.
 */
export interface WisdomRunner {
  /** The store `wisdom` serves when no `storeDir` is given. */
  storeDir: string;
  run(argv: string[], opts?: { storeDir?: string }): WisdomResult;
}

export interface DistillDeps {
  reportsDir: string;
  wisdom: WisdomRunner;
  sources: SourceReaders;
  checker: CheckerResolver;
  now?: () => Date;
  /** Process id written into the lock, for a human reading it. */
  pid?: number;
  /** The Kookr task running this (KOOKR_TASK_ID): a retried `collect` of the same task takes back its own lock. */
  taskId?: string;
}

export interface StepResult {
  code: number;
  /** Human-readable lines for stdout. */
  lines: string[];
  /** Machine-readable summary for `--json`. */
  json: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Week, paths, lock
// ---------------------------------------------------------------------------

/** ISO 8601 week of `date`, in UTC: `2026-W48`. */
export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function reportFileName(week: string, dryRun: boolean): string {
  return dryRun ? `distill-${week}.dry-run.json` : `distill-${week}.json`;
}

function workDir(reportsDir: string, week: string, dryRun: boolean): string {
  return join(reportsDir, '.work', dryRun ? `${week}.dry-run` : week);
}

export const LOCK_FILE = '.distill.lock';
/** A lock untouched this long was left by a run that died; the next run takes it over. */
export const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

export interface LockBody {
  token: string;
  pid: number;
  /** Kookr task that took the lock (KOOKR_TASK_ID), so a retry of the same task can take it back. */
  task?: string;
  started: string;
  week: string;
  dry_run: boolean;
}

function readLock(path: string): LockBody | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as LockBody;
  } catch {
    return null;
  }
}

/** A takeover guard older than this was left by a taker that died. */
const BREAK_GUARD_STALE_MS = 60_000;

/** Create the lock file with `body`. False when it exists. */
function createLock(path: string, body: LockBody): boolean {
  try {
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(body));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  }
}

/**
 * Replace the lock `judged` with a new one, or leave it alone. Two takers that
 * both found the same stale lock must not both remove and retake it, so the
 * takeover runs under a guard file, and under the guard the lock is read
 * again: only the lock that was judged (same token) and still qualifies
 * (stale, or left by this task) is removed. A taker that arrives after
 * another one already replaced the lock finds a different token and backs off.
 */
function takeOver(path: string, judged: LockBody | null, body: LockBody, now: Date, onJudged?: () => void): boolean {
  const guard = `${path}.break`;
  onJudged?.();
  let fd: number;
  try {
    fd = openSync(guard, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    try {
      if (now.getTime() - statSync(guard).mtimeMs > BREAK_GUARD_STALE_MS) unlinkSync(guard);
    } catch {
      /* gone or raced */
    }
    return false; // another taker is at work; the caller reports the lock as held
  }
  try {
    const current = readLock(path);
    let age: number;
    try {
      age = now.getTime() - statSync(path).mtimeMs;
    } catch {
      return createLock(path, body); // released in between
    }
    const sameLock = (current?.token ?? null) === (judged?.token ?? null);
    const ours = body.task !== undefined && current?.task === body.task;
    if (!sameLock || (age < LOCK_STALE_MS && !ours)) return false;
    unlinkSync(path);
    return createLock(path, body);
  } finally {
    closeSync(fd);
    try {
      unlinkSync(guard);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Take the lock, or return the body of the live lock that holds it. A lock
 * left by a dead run (untouched for LOCK_STALE_MS) is taken over, and so is a
 * lock left by an earlier attempt of the same Kookr task: that attempt is gone,
 * and a retried `collect` would otherwise be refused for up to 6 hours.
 * `onJudged` is a test seam, called after a lock was judged takeable.
 */
export function acquireLock(
  reportsDir: string,
  body: LockBody,
  now: Date,
  onJudged?: () => void,
): { ok: true } | { ok: false; holder: LockBody | null } {
  const path = join(reportsDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createLock(path, body)) return { ok: true };
    const holder = readLock(path);
    let age = 0;
    try {
      age = now.getTime() - statSync(path).mtimeMs;
    } catch {
      continue; // released in between: try again
    }
    const ours = body.task !== undefined && holder?.task === body.task;
    if (age < LOCK_STALE_MS && !ours) return { ok: false, holder };
    if (takeOver(path, holder, body, now, onJudged)) return { ok: true };
    return { ok: false, holder: readLock(path) };
  }
  return { ok: false, holder: readLock(path) };
}

function releaseLock(reportsDir: string, token: string): void {
  const path = join(reportsDir, LOCK_FILE);
  if (readLock(path)?.token === token) {
    try {
      unlinkSync(path);
    } catch {
      /* already gone */
    }
  }
}

/** Write `text` to `path` atomically. `exclusive` refuses an existing file instead of replacing it. */
function atomicWrite(path: string, text: string, exclusive: boolean): void {
  const dir = join(path, '..');
  const tmp = join(dir, `.${path.split('/').pop()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    if (exclusive) linkSync(tmp, path); // EEXIST if the report is already there
    else renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

// ---------------------------------------------------------------------------
// collect
// ---------------------------------------------------------------------------

export interface PoolFile {
  schema: 1;
  week: string;
  dry_run: boolean;
  token: string;
  collected: string;
  scanned: PoolResult['scanned'];
  excluded: PoolResult['excluded'];
  errors: string[];
  /** Claims already in the store, so the drafter can skip them. */
  existing: Array<{ id: string; status: string; claim: string }>;
  items: PoolItem[];
}

export function collect(deps: DistillDeps, opts: { dryRun: boolean }): StepResult {
  const now = (deps.now ?? (() => new Date()))();
  const week = isoWeek(now);
  const reportsDir = deps.reportsDir;
  mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  const real = join(reportsDir, reportFileName(week, false));
  if (!opts.dryRun && existsSync(real)) {
    return { code: 0, lines: [`already ran: ${week} has a report at ${real}; nothing to do this week.`], json: { status: 'already-ran', week, report: real } };
  }

  const token = randomBytes(8).toString('hex');
  const lock = acquireLock(reportsDir, { token, pid: deps.pid ?? process.pid, ...(deps.taskId ? { task: deps.taskId } : {}), started: now.toISOString(), week, dry_run: opts.dryRun }, now);
  if (!lock.ok) {
    const who = lock.holder ? ` (started ${lock.holder.started}, week ${lock.holder.week}${lock.holder.dry_run ? ', dry run' : ''})` : '';
    return { code: 3, lines: [`locked: another distillation run holds ${join(reportsDir, LOCK_FILE)}${who}. Not starting a second one.`], json: { status: 'locked', week, holder: lock.holder } };
  }

  try {
    const dir = workDir(reportsDir, week, opts.dryRun);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pool = buildPool(deps.sources);
    const existing = listStore(deps.wisdom);
    const errors = [...pool.errors];
    if (!existing.ok) errors.push(`wisdom list: ${existing.error}`);
    const file: PoolFile = {
      schema: 1,
      week,
      dry_run: opts.dryRun,
      token,
      collected: now.toISOString(),
      scanned: pool.scanned,
      excluded: pool.excluded,
      // Source errors only: `run` lists the store again and reports its own error.
      errors: pool.errors,
      existing: existing.entries.map((e) => ({ id: e.id, status: e.status, claim: e.claim })),
      items: pool.items,
    };
    const poolPath = join(dir, 'pool.json');
    // Pool ids are positional, so drafts written against an earlier pool (a
    // run that died after drafting) would cite the wrong items: drop them.
    rmSync(join(dir, 'drafts.json'), { force: true });
    atomicWrite(poolPath, `${JSON.stringify(file, null, 2)}\n`, false);
    const draftsPath = join(dir, 'drafts.json');
    const paused = existsSync(join(reportsDir, 'pause.json'));
    const withTask = pool.items.filter((i) => i.task).length;
    return {
      code: 0,
      lines: [
        `week ${week}${opts.dryRun ? ' (dry run)' : ''}${paused ? ' (paused: pause.json is present, nothing will be applied)' : ''}`,
        `pool: ${pool.items.length} items (${withTask} with a recorded task) at ${poolPath}`,
        `scanned: agent-task-lessons ${pool.scanned['agent-task-lessons']}, notebooks ${pool.scanned.notebooks}, _wisdom ${pool.scanned._wisdom}`,
        `excluded: ${pool.excluded.secret} secret, ${pool.excluded['personal-data']} personal data, ${pool.excluded['agent-message']} agent message`,
        `store: ${existing.entries.length} existing entries listed in the pool`,
        ...errors.map((e) => `error: ${e}`),
        `next: write the drafts to ${draftsPath}, then run \`kookr wisdom-distill run${opts.dryRun ? ' --dry-run' : ''}\`.`,
      ],
      json: { status: 'collected', week, dry_run: opts.dryRun, paused, pool: poolPath, drafts: draftsPath, items: pool.items.length, with_task: withTask, scanned: pool.scanned, excluded: pool.excluded, errors },
    };
  } catch (err) {
    releaseLock(reportsDir, token);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Store access through the runner
// ---------------------------------------------------------------------------

interface StoreEntry {
  id: string;
  status: string;
  kind: string;
  claim: string;
}

function listStore(wisdom: WisdomRunner): { ok: boolean; entries: StoreEntry[]; error?: string } {
  const r = wisdom.run(['list', '--json']);
  if (r.code !== 0) return { ok: false, entries: [], error: firstLine(r.err) || `exit ${r.code}` };
  try {
    const rows = JSON.parse(r.out) as StoreEntry[];
    return { ok: true, entries: Array.isArray(rows) ? rows : [] };
  } catch {
    return { ok: false, entries: [], error: 'unparseable output' };
  }
}

function lookupStore(wisdom: WisdomRunner, query: string): StoreEntry[] {
  const r = wisdom.run(['lookup', query.slice(0, 400), '--json', '--no-log']);
  if (r.code !== 0) return [];
  try {
    const rows = JSON.parse(r.out) as StoreEntry[];
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

interface ValidateIssue {
  file: string;
  message: string;
}

/** Copy the store's entry layers (not its logs or .git) into a fresh temp directory. */
function tempStoreCopy(storeDir: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-wisdom-distill-'));
  for (const layer of ['core', 'values', 'techniques', 'precedents']) {
    const src = join(storeDir, layer);
    if (!existsSync(src)) continue;
    mkdirSync(join(dir, layer), { recursive: true });
    for (const name of readdirSync(src)) {
      if (!name.endsWith('.md')) continue;
      cpSync(join(src, name), join(dir, layer, name), { dereference: true });
    }
  }
  return dir;
}

function validateIssues(wisdom: WisdomRunner, storeDir: string): { ok: boolean; issues: ValidateIssue[]; error?: string } {
  const r = wisdom.run(['validate', '--strict', '--json'], { storeDir });
  try {
    const body = JSON.parse(r.out) as { ok: boolean; errors?: ValidateIssue[]; warnings?: ValidateIssue[] };
    return { ok: body.ok, issues: [...(body.errors ?? []), ...(body.warnings ?? [])] };
  } catch {
    return { ok: false, issues: [], error: firstLine(r.err) || `exit ${r.code}` };
  }
}

const issueKey = (i: ValidateIssue) => `${i.file}\u0000${i.message}`;

function firstLine(s: string): string {
  return s.trim().split('\n')[0] ?? '';
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

interface JournalLine {
  id: string;
  kind: string;
  status: string;
  claim: string;
}

function readJournal(path: string): JournalLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as JournalLine];
      } catch {
        return [];
      }
    });
}

/**
 * The id a draft's `slug` asks for, `w-<slug>`, or null when the slug is absent,
 * malformed or already taken (the week-numbered id is the fallback). A slug is
 * kebab-case, starts with a letter (so it never looks like a week-numbered id),
 * and has 2 to 7 words.
 */
export function slugEntryId(slug: string | undefined, taken: Set<string>): string | null {
  if (!slug || slug.length > 56 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,6}$/.test(slug)) return null;
  const id = `w-${slug}`;
  if (taken.has(id)) return null;
  taken.add(id);
  return id;
}

/** Next free id of the form w-<yyyy>-w<ww>-<nn>. */
function nextEntryId(week: string, taken: Set<string>): string {
  const base = `w-${week.toLowerCase()}`;
  for (let n = 1; ; n += 1) {
    const id = `${base}-${String(n).padStart(2, '0')}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

export async function run(deps: DistillDeps, opts: { dryRun: boolean }): Promise<StepResult> {
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const reportsDir = deps.reportsDir;
  // The week is the one collect recorded in the lock, not the clock's: a
  // collect late on Sunday (the last day of an ISO week) and a run after
  // midnight UTC belong to the same week. Without a lock of this mode, the
  // clock's week only serves to find the report and say "already ran".
  const lockBody = readLock(join(reportsDir, LOCK_FILE));
  const lockOfThisMode = lockBody !== null && lockBody.dry_run === opts.dryRun && typeof lockBody.week === 'string';
  const week = lockOfThisMode ? lockBody.week : isoWeek(startedAt);
  // A collect from some earlier week, never finished, must not be finished now
  // from its old pool: only this week's and last week's (a run just after the
  // week turned) are accepted.
  if (lockOfThisMode && week !== isoWeek(startedAt) && week !== isoWeek(new Date(startedAt.getTime() - 7 * 86_400_000))) {
    return {
      code: 1,
      lines: [`stale collect: the lock was taken for ${week}, which is neither this week (${isoWeek(startedAt)}) nor the one before. Nothing applied; run \`kookr wisdom-distill collect${opts.dryRun ? ' --dry-run' : ''}\` again.`],
      json: { status: 'stale-week', week, current: isoWeek(startedAt) },
    };
  }
  const dir = workDir(reportsDir, week, opts.dryRun);
  const poolPath = join(dir, 'pool.json');
  const reportName = reportFileName(week, opts.dryRun);
  const reportPath = join(reportsDir, reportName);

  const pool = existsSync(poolPath) ? (JSON.parse(readFileSync(poolPath, 'utf8')) as PoolFile) : null;
  const holdsLock = pool !== null && lockBody?.token === pool.token;
  if (!opts.dryRun && existsSync(reportPath)) {
    if (holdsLock) releaseLock(reportsDir, pool.token);
    return { code: 0, lines: [`already ran: ${week} has a report at ${reportPath}; nothing applied.`], json: { status: 'already-ran', week, report: reportPath } };
  }
  if (pool === null) {
    return { code: 1, lines: [`no pool for ${week}${opts.dryRun ? ' (dry run)' : ''} at ${poolPath}: run \`kookr wisdom-distill collect${opts.dryRun ? ' --dry-run' : ''}\` first.`], json: { status: 'no-pool', week } };
  }
  if (!holdsLock) {
    return { code: 3, lines: [`locked: this run no longer holds ${join(reportsDir, LOCK_FILE)} (it went stale and another run took it, or it was removed). Collect again.`], json: { status: 'lock-lost', week } };
  }

  try {
    const report = await gateAndApply(deps, { dryRun: opts.dryRun, week, startedAt, pool, dir, reportName, clock });
    // An exclusive link, not a check-then-rename: a report that appeared
    // while this run was gating is never replaced.
    try {
      atomicWrite(reportPath, `${JSON.stringify(report, null, 2)}\n`, !opts.dryRun);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return { code: 0, lines: [`already ran: ${week} has a report at ${reportPath}; this run's report was not written.`], json: { status: 'already-ran', week, report: reportPath } };
      }
      throw err;
    }
    // The report now holds the outcome; the work files (private source text) go.
    rmSync(dir, { recursive: true, force: true });
    return {
      code: 0,
      lines: [
        `week ${week}${report.dry_run ? ' (dry run)' : ''}${report.paused ? ' (paused)' : ''}: report at ${reportPath}`,
        `applied ${report.applied.length}, ${report.dry_run ? `would apply ${report.would_apply.length}, ` : ''}values ${report.values.length}, rejected ${report.rejected.length}, guards ${report.guards.length}, errors ${report.errors.length}`,
        ...report.errors.map((e) => `error: ${e}`),
      ],
      json: { status: 'done', week, report: reportPath, applied: report.applied.length, would_apply: report.would_apply.length, values: report.values.length, rejected: report.rejected.length, guards: report.guards.length, errors: report.errors },
    };
  } finally {
    releaseLock(reportsDir, pool.token);
  }
}

interface GateContext {
  dryRun: boolean;
  week: string;
  startedAt: Date;
  pool: PoolFile;
  dir: string;
  reportName: string;
  clock: () => Date;
}

async function gateAndApply(deps: DistillDeps, ctx: GateContext): Promise<DistillReport> {
  const { pool, week } = ctx;
  const paused = existsSync(join(deps.reportsDir, 'pause.json'));
  const report: DistillReport = {
    schema: 1,
    week,
    started: ctx.startedAt.toISOString(),
    finished: '',
    dry_run: ctx.dryRun,
    paused,
    sources: { ...pool.scanned },
    applied: [],
    values: [],
    rejected: [],
    would_apply: [],
    guards: [],
    errors: [...pool.errors],
  };
  // Every drafted string that reaches the report goes through the secret and
  // personal-data filter here, whichever path rejected it (a malformed draft,
  // one over the bound, an echoed kind or source id).
  const shown = (text: string) => (exclusionReason(text) ? '[withheld]' : text);
  const reject = (claim: string, reason: string) => report.rejected.push({
    claim: shown(claim),
    reason: exclusionReason(reason) ? '[withheld: the reason quotes drafted text that looks like a secret or personal data]' : reason,
  });

  // Drafts
  const draftsPath = join(ctx.dir, 'drafts.json');
  let drafts: ReturnType<typeof parseDraftsFile>;
  try {
    drafts = parseDraftsFile(readFileSync(draftsPath, 'utf8'));
  } catch (err) {
    report.errors.push(existsSync(draftsPath) ? shown(err instanceof Error ? err.message : String(err)) : `no drafts file at ${draftsPath}`);
    report.finished = ctx.clock().toISOString();
    return report;
  }
  if (drafts.candidates.length > MAX_DRAFTED) {
    for (const extra of drafts.candidates.slice(MAX_DRAFTED)) {
      const p = parseDraft(extra);
      reject(p.ok ? (p.draft.outcome === 'guard' ? p.draft.title : p.draft.claim) : p.claim, `over the bound of ${MAX_DRAFTED} drafted candidates per run`);
    }
  }

  // The checker, chosen once: a family other than the drafter's, or none.
  const drafterFamily = modelFamily(drafts.drafter_model);
  let checker: BlindChecker | null = null;
  let gateUnavailable: string | null = null;
  if (drafterFamily === 'unknown') {
    gateUnavailable = `cannot tell the family of the drafting model "${drafts.drafter_model}", so a second family cannot be guaranteed`;
  } else {
    const resolved = deps.checker(drafterFamily);
    if ('unavailable' in resolved) gateUnavailable = resolved.unavailable;
    else if (resolved.family === drafterFamily || resolved.family === 'unknown') {
      gateUnavailable = `the only checker (${resolved.model}) is not of a different family than the drafter (${drafterFamily})`;
    } else checker = resolved;
  }
  if (gateUnavailable) report.errors.push(`gate unavailable: ${gateUnavailable}. Nothing is applied this run.`);

  // A store that cannot be listed (the core pin refuses it, say) gets nothing.
  const store = listStore(deps.wisdom);
  if (!store.ok) report.errors.push(`wisdom list: ${store.error}. Nothing is applied this run.`);
  const takenIds = new Set(store.entries.map((e) => e.id));
  const itemsById = new Map(pool.items.map((i) => [i.id, i]));
  const journalPath = join(ctx.dir, 'applied.jsonl');
  const intentPath = join(ctx.dir, 'applying.jsonl');
  const journal = readJournal(journalPath);
  // An entry whose id does not carry the week (a slug id) is found by the
  // intent line written before its `wisdom apply`.
  if (!ctx.dryRun) {
    for (const j of readJournal(intentPath)) {
      if (store.entries.some((e) => e.id === j.id) && !journal.some((x) => x.id === j.id)) journal.push(j);
    }
  }
  // An entry applied by a run that died between `wisdom apply` and its journal
  // line is still this week's: its id carries the week.
  if (!ctx.dryRun) {
    const prefix = `w-${week.toLowerCase()}-`;
    for (const e of store.entries) {
      if (e.id.startsWith(prefix) && !journal.some((j) => j.id === e.id)) journal.push({ id: e.id, kind: e.kind, status: e.status, claim: e.claim });
    }
  }
  for (const j of journal) {
    takenIds.add(j.id);
    report.applied.push({ id: j.id, kind: j.kind, status: j.status, claim: j.claim });
  }

  // Check (a) compares against the store as it is, as `wisdom apply` does.
  let baseline: Set<string> | null = null;
  const accepted: JudgmentDraft[] = [];
  const date = ctx.startedAt.toISOString().slice(0, 10);

  for (const raw of drafts.candidates.slice(0, MAX_DRAFTED)) {
    const parsed = parseDraft(raw);
    if (!parsed.ok) {
      reject(parsed.claim || '(no claim)', parsed.reason);
      continue;
    }
    const d = parsed.draft;
    if (d.outcome === 'guard') {
      const problem = draftedTextProblem([d.title]);
      if (problem && !problem.startsWith('drafted text names')) reject('[withheld]', `guard: ${problem}`);
      else report.guards.push({ title: d.title, issue_url: null });
      continue;
    }

    // Text that may carry a secret never reaches the report, the checker or the store.
    const textProblem = draftedTextProblem(judgmentTexts(d));
    if (textProblem) {
      reject(textProblem.startsWith('drafted text names') ? d.claim : '[withheld]', textProblem);
      continue;
    }
    if (d.kind === 'core') {
      reject(d.claim, 'kind core is never drafted: the core layer is changed only by hand');
      continue;
    }
    if (d.kind !== 'technique' && d.kind !== 'value') {
      reject(d.claim, `kind must be technique or value, not "${d.kind}"`);
      continue;
    }
    if (!store.ok) {
      reject(d.claim, `the store cannot be read (${store.error})`);
      continue;
    }
    const substance = substanceProblem(d);
    if (substance) {
      reject(d.claim, substance);
      continue;
    }

    // (b) Source independence, before anything that costs.
    const unknown = d.sources.filter((s) => !itemsById.has(s));
    if (unknown.length > 0) {
      reject(d.claim, `cites ids that are not in this week's pool: ${unknown.join(', ')}`);
      continue;
    }
    const cited = d.sources.map((s) => itemsById.get(s)!);
    const sources = entrySources(cited);
    const indep = independence(sources);
    if (!indep.ok) {
      reject(d.claim, `source independence: ${indep.sources} sources from ${indep.tasks} tasks (need 3 from 2)`);
      continue;
    }
    const stale = staleItems(cited, deps.sources);
    if (stale.length > 0) {
      reject(d.claim, `cited sources changed or are gone since collect: ${stale.join(', ')}`);
      continue;
    }

    // Duplicates: this week's journal (applied earlier this week), the store (any status), this run.
    if (journal.some((j) => similarity(j.claim, d.claim) >= DUPLICATE_SIMILARITY)) continue;
    const dupStore = store.entries.find((e) => similarity(e.claim, d.claim) >= DUPLICATE_SIMILARITY)
      ?? lookupStore(deps.wisdom, `${d.claim} ${d.applies_when}`).find((e) => similarity(e.claim, d.claim) >= DUPLICATE_SIMILARITY);
    if (dupStore) {
      reject(d.claim, `duplicate of store entry ${dupStore.id}`);
      continue;
    }
    const dupRun = accepted.find((a) => similarity(a.claim, d.claim) >= DUPLICATE_SIMILARITY);
    if (dupRun) {
      reject(d.claim, 'duplicate of another candidate in this run');
      continue;
    }

    // (a) validate --strict on a temp copy with the entry added.
    const kind = d.kind;
    const status = kind === 'technique' ? 'active' : 'candidate';
    const id = slugEntryId(d.slug, takenIds) ?? nextEntryId(week, takenIds);
    const entryText = entryFileText({ id, draft: d, kind, status, sources, date, week });
    const copy = tempStoreCopy(deps.wisdom.storeDir);
    let validation: { ok: boolean; problems: string[]; error?: string };
    try {
      if (baseline === null) {
        const before = validateIssues(deps.wisdom, copy);
        if (before.error) {
          report.errors.push(`wisdom validate on a temp copy failed: ${before.error}`);
          reject(d.claim, `validate could not run: ${before.error}`);
          continue;
        }
        baseline = new Set(before.issues.map(issueKey));
      }
      const layer = kind === 'technique' ? 'techniques' : 'values';
      mkdirSync(join(copy, layer), { recursive: true });
      writeFileSync(join(copy, layer, `${id}.md`), entryText);
      const after = validateIssues(deps.wisdom, copy);
      const base = baseline;
      const fresh = after.issues.filter((i) => !base.has(issueKey(i)));
      validation = { ok: !after.error && fresh.length === 0, problems: fresh.map((i) => `${i.file}: ${i.message}`), error: after.error };
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    if (!validation.ok) {
      reject(d.claim, `wisdom validate --strict: ${validation.error ?? validation.problems.slice(0, 3).join('; ')}`);
      continue;
    }

    // (c) the blind check.
    if (!checker) {
      reject(d.claim, `gate unavailable: ${gateUnavailable}`);
      continue;
    }
    let outcome: Awaited<ReturnType<BlindChecker['check']>>;
    try {
      outcome = await checker.check(blindPayload(d));
    } catch (err) {
      outcome = { error: 'transient', detail: err instanceof Error ? err.name : 'error' };
    }
    if ('error' in outcome) {
      if (outcome.error === 'unavailable') {
        gateUnavailable = `${checker.model} stopped answering (${outcome.detail})`;
        report.errors.push(`gate unavailable: ${gateUnavailable}. Nothing more is applied this run.`);
        checker = null;
        reject(d.claim, `gate unavailable: ${gateUnavailable}`);
      } else {
        reject(d.claim, `blind check by ${checker.model} gave no verdict (${outcome.detail})`);
      }
      continue;
    }
    if (outcome.verdict === 'reject') {
      reject(d.claim, `blind check by ${checker.model}: reject (${outcome.reason})`);
      continue;
    }
    accepted.push(d);

    // What a passing candidate becomes.
    if (kind === 'value') {
      report.values.push({ claim: d.claim, reason: `passed the gate (blind check by ${checker.model}: ${shown(outcome.reason)}); value entries need value probes (slice M5), so this run never applies one` });
      continue;
    }
    // A pause written while the run was gating stops the applies that follow.
    if (!report.paused && existsSync(join(deps.reportsDir, 'pause.json'))) report.paused = true;
    if (report.paused) {
      reject(d.claim, 'passed the gate; not applied (paused: pause.json is present)');
      continue;
    }
    // A dry run keeps the passing candidates apart from the rejected ones, so
    // its rejected count compares with a real run's. The bound of 5 still holds.
    if (ctx.dryRun) {
      if (report.applied.length + report.would_apply.length >= MAX_APPLIED) {
        reject(d.claim, `passed the gate; would not be applied: over the bound of ${MAX_APPLIED} applied entries per run`);
      } else {
        report.would_apply.push({ claim: d.claim, kind });
      }
      continue;
    }
    if (report.applied.length >= MAX_APPLIED) {
      reject(d.claim, `passed the gate; not applied: over the bound of ${MAX_APPLIED} applied entries per run`);
      continue;
    }

    const gate = {
      week,
      drafterModel: drafts.drafter_model,
      drafterFamily,
      checkerModel: checker.model,
      checkerFamily: checker.family,
      checkerReason: outcome.reason,
      independence: indep,
      reportFile: ctx.reportName,
    };
    const line: JournalLine = { id, kind, status, claim: d.claim };
    appendFileSync(intentPath, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    const result = applyEntry(deps.wisdom, id, entryText, approvalRecord(gate, ctx.clock().toISOString()));
    if (!result.ok) {
      reject(d.claim, `passed the gate; wisdom apply refused: ${result.reason}`);
      report.errors.push(`wisdom apply refused ${id}: ${result.reason}`);
      continue;
    }
    appendFileSync(journalPath, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    report.applied.push(line);
  }

  report.finished = ctx.clock().toISOString();
  return report;
}

function applyEntry(wisdom: WisdomRunner, id: string, entryText: string, approval: object): { ok: true } | { ok: false; reason: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-wisdom-apply-'));
  try {
    const entryPath = join(dir, `${id}.md`);
    const approvalPath = join(dir, 'approval.json');
    writeFileSync(entryPath, entryText);
    writeFileSync(approvalPath, JSON.stringify(approval));
    const r = wisdom.run(['apply', entryPath, '--approval', approvalPath, '--json']);
    let body: { ok?: boolean; reason?: string; errors?: unknown[] } = {};
    try {
      body = JSON.parse(r.out) as typeof body;
    } catch {
      /* fall through to the exit code */
    }
    if (r.code === 0 && body.ok !== false) return { ok: true };
    const detail = body.errors && body.errors.length > 0 ? `: ${JSON.stringify(body.errors).slice(0, 300)}` : '';
    return { ok: false, reason: `${body.reason ?? (firstLine(r.err) || `exit ${r.code}`)}${detail}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
