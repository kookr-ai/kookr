/**
 * The weekly wisdom digest (issue #4316, slice M4): one low-priority `info`
 * operator signal that sums up the latest distillation report (Contract A),
 * whether new entries are paused (Contract B), when the next review comes and
 * how the last one scored. It always says something: a missing report, a
 * missing folder or a report of an unknown schema each get their own line,
 * because silence would look like a healthy week.
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { nextRun } from '../cron.js';
import { LOCK_FILE as DISTILL_LOCK_FILE, LOCK_STALE_MS as DISTILL_LOCK_STALE_MS } from '../wisdom-distill/run.js';
import {
  latestReportFile,
  readDistillReports,
  reportTime,
  type DistillReportFile,
  type DistillReportListing,
} from './reports.js';
import { describeResult, expireIfDue, isClosed, ratedCount, type WisdomReviewRecord } from './record.js';
import { readPauseFlag, readReviewRecords, readStartAttempt, type WisdomPauseFlag, type WisdomStartAttempt } from './store.js';

/** The signal source; the Telegram allowlist names it (decision-signals.ts). */
export const WISDOM_DIGEST_SIGNAL_SOURCE = 'wisdom-digest';

/**
 * The schedules, in the host's local time (Kookr's cron runs in the server's
 * time zone). Both run on Sunday evening, three hours after the weekly
 * distillation starts (16:30 local, after promote.py at 13:00 UTC), so its
 * report is written: 19:30 local is 18:30 UTC in winter and 17:30 UTC in
 * summer on a CET/CEST host, still in the same ISO week. The review takes the
 * first Sunday of the month, 15 minutes after the digest.
 * See docs/reference/wisdom-store.md#schedules.
 */
export const WISDOM_DIGEST_CRON = '30 19 * * 0';
export const WISDOM_REVIEW_CRON = '45 19 * * 0#1';

/** For a report with no `week`: older than this is not "this week's". */
export const DIGEST_REPORT_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const MAX_LISTED = 5;
/** The delivery batch is cut at Telegram's 4096 characters; keep the digest well inside it. */
export const DIGEST_MAX_DETAIL_CHARS = 3000;

export interface WisdomDigest {
  /** `wisdom-digest:<YYYY>-W<ww>`: one digest per ISO week. */
  key: string;
  week: string;
  title: string;
  detail: string;
}

export interface WisdomDigestInputs {
  now: Date;
  reports: DistillReportListing;
  reviews: WisdomReviewRecord[];
  pause: WisdomPauseFlag | 'unreadable' | null;
  /** The last review start (review-start.json), so a start that failed is said here. */
  lastStart?: WisdomStartAttempt | null;
  /** The distillation's lock (`.distill.lock`), when a run is in progress; null or absent when none. */
  distillRun?: { started: string } | null;
  /** Override for tests; defaults to {@link WISDOM_REVIEW_CRON}. */
  reviewCron?: string;
}

/** The ISO 8601 week of `date` in UTC, as `YYYY-Www`. */
export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const day = (iso: string | number): string => new Date(iso).toISOString().slice(0, 10);
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function listed<T>(items: readonly T[], line: (item: T) => string, max = MAX_LISTED): string[] {
  const out = items.slice(0, max).map((i) => `  • ${line(i)}`);
  if (items.length > max) out.push(`  • and ${items.length - max} more`);
  return out;
}

function clip(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The report part of the digest: its title fragment and its lines. */
function reportSection(
  file: DistillReportFile | undefined,
  listing: DistillReportListing,
  now: Date,
  distillRun: WisdomDigestInputs['distillRun'],
): { title: string; lines: string[] } {
  // A run that has not written its report yet is not the same as no run.
  const running = distillRun
    ? [`A distillation run is still in progress (started ${distillRun.started}); its report is not written yet, so it is not summed up here.`]
    : null;
  if (!listing.dirExists) {
    return { title: running ? 'distillation still running' : 'no distillation report this week', lines: running ?? ['No distillation report this week: the reports folder does not exist yet.'] };
  }
  if (!file) return { title: running ? 'distillation still running' : 'no distillation report this week', lines: running ?? ['No distillation report this week: the reports folder holds no report.'] };
  if (!file.ok) {
    const why = file.problem === 'unknown_schema'
      ? `it has ${file.detail}, which this Kookr does not read`
      : `it could not be read (${clip(file.detail, 120)})`;
    return { title: 'the latest report could not be read', lines: [`The latest distillation report, ${file.file}, was not summed up: ${why}.`] };
  }
  const r = file.report;
  // This week's report: its `week` is the current ISO week (UTC), the name the
  // distillation itself gives it; a report without one counts by its age.
  // On a server hours behind UTC, Sunday evening is already Monday in UTC, so
  // the report written that afternoon carries the previous week: it still is
  // this week's when it finished within the last day.
  const ageMs = now.getTime() - reportTime(r);
  const thisWeek = r.week
    ? r.week === isoWeek(now) || (r.week === isoWeek(new Date(now.getTime() - 24 * 60 * 60 * 1000)) && ageMs >= 0 && ageMs <= 24 * 60 * 60 * 1000)
    : ageMs <= DIGEST_REPORT_MAX_AGE_MS;
  if (!thisWeek) {
    const latest = `The latest is ${file.file}${r.finished ? `, finished ${day(r.finished)}` : ''}.`;
    return {
      title: running ? 'distillation still running' : 'no distillation report this week',
      lines: running ? [...running, latest] : [`No distillation report this week. ${latest}`],
    };
  }
  const lines = [`Distillation ${r.week || file.file}${r.finished ? `, finished ${day(r.finished)}` : ''}${r.dry_run ? ' (dry run: nothing was written)' : ''}.`];
  lines.push(`Applied: ${r.applied.length}`, ...listed(r.applied, (a) => `${a.status ? `[${a.status}] ` : ''}${clip(a.claim)}`));
  lines.push(`Queued values (wait for approval): ${r.values.length}`, ...listed(r.values, (v) => `${clip(v.claim)}${v.reason ? ` (${clip(v.reason, 80)})` : ''}`));
  if (r.dry_run) lines.push(`Would apply: ${r.would_apply.length}`, ...listed(r.would_apply, (a) => clip(a.claim)));
  lines.push(`Rejected: ${r.rejected.length}`, ...listed(r.rejected, (v) => `${clip(v.claim)}${v.reason ? ` (${clip(v.reason, 80)})` : ''}`, 3));
  lines.push(`Guards (ideas for a script or hook): ${r.guards.length}`, ...listed(r.guards, (g) => `${clip(g.title)}${g.issue_url ? ` ${g.issue_url}` : ''}`));
  if (r.errors.length > 0) lines.push(`Errors: ${r.errors.length}`, ...listed(r.errors, (e) => clip(e)));
  const title = r.dry_run
    ? 'dry run only'
    : `${r.applied.length} applied, ${plural(r.values.length, 'queued value')}, ${r.rejected.length} rejected`;
  return { title, lines };
}

function pauseLine(pause: WisdomDigestInputs['pause'], reportPaused: boolean): string {
  if (pause === 'unreadable') return 'New entries: paused (the pause flag is present but unreadable).';
  if (pause) return `New entries: paused since ${day(pause.since)} (${pause.reason || 'two reviews skipped'}). The next completed review lifts the pause.`;
  if (reportPaused) return 'New entries: the distillation ran paused, but the pause flag is gone now.';
  return 'New entries: not paused.';
}

function reviewLines(reviews: WisdomReviewRecord[], now: Date, reviewCron: string, lastStart: WisdomStartAttempt | null | undefined): string[] {
  const sorted = [...reviews].map((r) => expireIfDue(r, now)).sort((a, b) => (a.month < b.month ? -1 : 1));
  const open = sorted.find((r) => !isClosed(r.state));
  const lines: string[] = [];
  const failedStart = lastStart && (lastStart.status === 'store_error' || lastStart.status === 'failed')
    && !sorted.some((r) => r.month === lastStart.month);
  if (failedStart) {
    lines.push(`The review of ${lastStart.month} did not start (${day(lastStart.at)}): ${clip(lastStart.error ?? lastStart.status, 200)}. Run \`kookr wisdom-review start\` once it is fixed.`);
  }
  const blockedStart = lastStart?.status === 'review_open' && lastStart.blockedBy
    && !sorted.some((r) => r.month === lastStart.month);
  if (blockedStart) {
    lines.push(`The review of ${lastStart.month} has not started: the review of ${lastStart.blockedBy} is still open. It starts by itself once that one closes.`);
  }
  if (open) {
    lines.push(`Review of ${open.month}: open, ${ratedCount(open)} of ${open.items.length} rated${open.deadline ? `, closes ${day(open.deadline)}` : ''}.`);
  } else {
    const next = nextRun(reviewCron, now);
    lines.push(next ? `Next review: ${day(next.getTime())} (first Sunday of the month).` : 'Next review: not scheduled.');
  }
  const last = [...sorted].reverse().find((r) => isClosed(r.state));
  if (!last) lines.push('Last review: none yet.');
  else if (last.state === 'submitted' && last.result) {
    const [scores, verdict] = describeResult({ ...last.result, wrong: [] });
    lines.push(`Last review (${last.month}): ${scores} ${verdict}`);
  } else if (last.state === 'skipped') lines.push(`Last review (${last.month}): skipped, no rating within 7 days.`);
  else lines.push(`Last review (${last.month}): not delivered, so it does not count as skipped.`);
  return lines;
}

/** Build the digest from what was read. Pure. */
export function buildWisdomDigest(input: WisdomDigestInputs): WisdomDigest {
  const week = isoWeek(input.now);
  const file = latestReportFile(input.reports);
  const report = reportSection(file, input.reports, input.now, input.distillRun);
  const reportPaused = file?.ok === true && file.report.paused;
  const lines = [...report.lines, '', pauseLine(input.pause, reportPaused), ...reviewLines(input.reviews, input.now, input.reviewCron ?? WISDOM_REVIEW_CRON, input.lastStart)];
  let detail = lines.join('\n');
  if (detail.length > DIGEST_MAX_DETAIL_CHARS) detail = `${detail.slice(0, DIGEST_MAX_DETAIL_CHARS - 2)}\n…`;
  return { key: `${WISDOM_DIGEST_SIGNAL_SOURCE}:${week}`, week, title: `Wisdom digest ${week}: ${report.title}`, detail };
}

/** The distillation's lock, when a run is in progress (the lock is younger than its 6 h staleness limit). */
async function readDistillRun(reportsDir: string, now: Date): Promise<{ started: string } | null> {
  const path = join(reportsDir, DISTILL_LOCK_FILE);
  try {
    const mtime = (await stat(path)).mtimeMs;
    if (now.getTime() - mtime >= DISTILL_LOCK_STALE_MS) return null;
    let started = new Date(mtime).toISOString();
    try {
      const body = JSON.parse(await readFile(path, 'utf8')) as { started?: unknown };
      if (typeof body.started === 'string' && !Number.isNaN(Date.parse(body.started))) started = body.started;
    } catch { /* the lock exists; its body is only a nicety */ }
    return { started };
  } catch {
    return null;
  }
}

/** Read the reports directory and build the digest. Never throws for missing or damaged files. */
export async function readWisdomDigest(reportsDir: string, now: Date): Promise<WisdomDigest> {
  const [reports, reviews, pause, lastStart, distillRun] = await Promise.all([
    readDistillReports(reportsDir),
    readReviewRecords(reportsDir),
    readPauseFlag(reportsDir),
    readStartAttempt(reportsDir),
    readDistillRun(reportsDir, now),
  ]);
  return buildWisdomDigest({ now, reports, reviews: reviews.records, pause, lastStart, distillRun });
}
