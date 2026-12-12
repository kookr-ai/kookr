// Core of the monthly wisdom review and the weekly digest (issue #4316, M4).
// Synthetic data and temp directories only: the operator's reports directory
// and wisdom store are never read.
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isValidCron, nextRun } from '../cron.js';
import { PROVERB_CONTROLS, pickControls, shuffle } from './controls.js';
import { isEligibleEntry, rankEntries, type WisdomListEntry } from './selection.js';
import {
  computeResult,
  describeResult,
  expireIfDue,
  lastRatedTimes,
  markDelivered,
  newReviewRecord,
  pauseDecision,
  rateItem,
  setComment,
  skipStreak,
  submitReview,
  toReviewView,
  WISDOM_REVIEW_RESPONSE_WINDOW_MS,
  type WisdomReviewRecord,
} from './record.js';
import { appliedTimes, latestReportFile, parseDistillReport, readDistillReports } from './reports.js';
import { clearPauseFlag, ensurePauseFlag, readPauseFlag, readReviewRecords, writeReviewRecord } from './store.js';
import { buildWisdomDigest, isoWeek, readWisdomDigest, WISDOM_DIGEST_CRON, WISDOM_REVIEW_CRON } from './digest.js';
import { resolveWisdomReportsDir } from './paths.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-review-core-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const NOW = new Date('2026-12-06T15:45:00Z');
const DAY = 24 * 60 * 60 * 1000;

function seq(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length] as number;
}

function entry(id: string, layer = 'techniques', status = 'active'): WisdomListEntry {
  return { id, layer, kind: layer === 'values' ? 'value' : layer === 'core' ? 'core' : layer === 'precedents' ? null : 'technique', status };
}

/** A record of 3 entries and 1 control, delivered at NOW. */
function record(month = '2026-12'): WisdomReviewRecord {
  const items = [
    { token: 'a'.repeat(16), origin: { type: 'entry' as const, id: 'w-a', layer: 'techniques', status: 'active' }, claim: 'Claim A', applies_when: 'aw', fails_when: 'af' },
    { token: 'b'.repeat(16), origin: { type: 'entry' as const, id: 'w-b', layer: 'values', status: 'candidate' }, claim: 'Claim B', applies_when: 'bw', fails_when: 'bf' },
    { token: 'c'.repeat(16), origin: { type: 'control' as const, index: 0 }, ...PROVERB_CONTROLS[0]! },
    { token: 'd'.repeat(16), origin: { type: 'entry' as const, id: 'w-d', layer: 'techniques', status: 'active' }, claim: 'Claim D', applies_when: 'dw', fails_when: 'df' },
  ];
  const r = newReviewRecord({ month, now: NOW, finishToken: 'f'.repeat(16), items });
  return markDelivered(r, NOW, { status: 'sent' });
}

function rate(r: WisdomReviewRecord, token: string, value: 'helpful' | 'neutral' | 'wrong'): WisdomReviewRecord {
  const out = rateItem(r, token, value, 'telegram', NOW);
  if (!out.ok) throw new Error(out.reason);
  return out.record;
}

describe('entry selection', () => {
  test('never shows core, precedents, retired entries or unknown layers', () => {
    const all = [
      entry('w-core', 'core'), entry('w-prec', 'precedents'), entry('w-ret', 'techniques', 'retired'),
      entry('w-tech'), entry('w-val', 'values', 'candidate'), { id: 'w-odd', layer: 'techniques', kind: 'core', status: 'active' },
    ];
    expect(all.filter(isEligibleEntry).map((e) => e.id)).toEqual(['w-tech', 'w-val']);
    expect(rankEntries(all, new Map(), new Map()).map((e) => e.id)).toEqual(['w-tech', 'w-val']);
  });

  test('never rated first, then applied since their last rating, then the oldest rated', () => {
    const entries = ['w-1', 'w-2', 'w-3', 'w-4', 'w-5'].map((id) => entry(id));
    const lastRated = new Map([['w-1', 300], ['w-2', 100], ['w-3', 200], ['w-5', 50]]);
    const applied = new Map([['w-3', 250], ['w-1', 100]]); // w-3 changed after its rating; w-1 did not
    expect(rankEntries(entries, lastRated, applied)).toEqual([
      { id: 'w-4', bucket: 'never_reviewed' },
      { id: 'w-3', bucket: 'applied_since_review' },
      { id: 'w-5', bucket: 'oldest_reviewed' },
      { id: 'w-2', bucket: 'oldest_reviewed' },
      { id: 'w-1', bucket: 'oldest_reviewed' },
    ]);
  });

  test('last-rated times come from rated entry items only, the latest per entry', () => {
    let a = rate(record('2026-10'), 'a'.repeat(16), 'helpful');
    a = rate(a, 'c'.repeat(16), 'wrong');
    a.items = a.items.map((i) => (i.rating ? { ...i, rating: { ...i.rating, at: '2026-10-05T00:00:00Z' } } : i));
    const later = { ...rate(record('2026-11'), 'a'.repeat(16), 'neutral') };
    later.items = later.items.map((i) => (i.rating ? { ...i, rating: { ...i.rating, at: '2026-11-10T00:00:00Z' } } : i));
    const times = lastRatedTimes([a, later]);
    expect([...times.keys()]).toEqual(['w-a']);
    expect(times.get('w-a')).toBe(Date.parse('2026-11-10T00:00:00Z'));
  });
});

describe('proverb controls', () => {
  test('three distinct controls, avoiding last review’s when possible', () => {
    const avoid = new Set([0, 1, 2]);
    const picked = pickControls(seq([0.5, 0.1, 0.9, 0.3]), avoid);
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
    for (const i of picked) expect(avoid.has(i)).toBe(false);
    for (const i of picked) expect(PROVERB_CONTROLS[i]).toBeDefined();
  });

  test('every control looks like an entry: claim, applies and fails, nothing else', () => {
    for (const c of PROVERB_CONTROLS) expect(Object.keys(c).sort()).toEqual(['applies_when', 'claim', 'fails_when']);
  });

  test('shuffle is a permutation', () => {
    const items = [1, 2, 3, 4, 5, 6];
    const out = shuffle(items, seq([0.99, 0, 0.5, 0.2, 0.7]));
    expect([...out].sort()).toEqual(items);
    expect(items).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe('ratings', () => {
  test('the first rating of an item wins', () => {
    const r = rate(record(), 'a'.repeat(16), 'helpful');
    const again = rateItem(r, 'a'.repeat(16), 'wrong', 'dashboard', NOW);
    expect(again).toEqual({ ok: false, reason: 'already_rated', rating: 'helpful' });
    expect(r.items[0]!.rating).toEqual({ value: 'helpful', via: 'telegram', at: NOW.toISOString() });
  });

  test('unknown items and closed reviews are refused', () => {
    expect(rateItem(record(), '0'.repeat(16), 'helpful', 'telegram', NOW)).toEqual({ ok: false, reason: 'unknown_item' });
    const done = submitReview(rate(record(), 'a'.repeat(16), 'helpful'), 'dashboard', NOW);
    if (!done.ok) throw new Error('submit');
    expect(rateItem(done.record, 'b'.repeat(16), 'helpful', 'telegram', NOW)).toEqual({ ok: false, reason: 'closed' });
  });

  test('submitting needs at least one rating', () => {
    expect(submitReview(record(), 'telegram', NOW)).toEqual({ ok: false, reason: 'nothing_rated' });
  });

  test('a comment is kept trimmed and capped, the latest wins', () => {
    const one = setComment(record(), '  first  ');
    if (!one.ok) throw new Error('comment');
    const two = setComment(one.record, 'x'.repeat(5000));
    if (!two.ok) throw new Error('comment');
    expect(one.record.comment).toBe('first');
    expect(two.record.comment).toHaveLength(2000);
    expect(setComment(record(), '   ')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('result: entries against controls', () => {
  test('entries no better than proverbs says so, and lists the items rated wrong', () => {
    let r = rate(record(), 'a'.repeat(16), 'helpful');
    r = rate(r, 'b'.repeat(16), 'wrong');
    r = rate(r, 'd'.repeat(16), 'neutral');
    r = rate(r, 'c'.repeat(16), 'helpful');
    const result = computeResult(r);
    expect(result.entries).toEqual({ rated: 3, score: 0 });
    expect(result.controls).toEqual({ rated: 1, score: 1 });
    expect(result.entriesBeatControls).toBe(false);
    expect(result.wrong).toEqual([{ claim: 'Claim B', control: false }]);
    const text = describeResult(result).join('\n');
    expect(text).toContain('Entries: 0.00 (3 rated). Proverb controls: +1.00 (1 rated).');
    expect(text).toContain('The entries scored no better than the proverbs.');
    expect(text).toContain('• Claim B');
  });

  test('a control rated wrong is named as a control, after the review', () => {
    const r = rate(rate(record(), 'c'.repeat(16), 'wrong'), 'a'.repeat(16), 'helpful');
    const result = computeResult(r);
    expect(result.entriesBeatControls).toBe(true);
    expect(describeResult(result).join('\n')).toContain('(a proverb control)');
  });

  test('no comparison when a side has no rating', () => {
    expect(computeResult(rate(record(), 'a'.repeat(16), 'helpful')).entriesBeatControls).toBeNull();
  });
});

describe('blindness', () => {
  test('the view carries no id, kind, layer, status, source or control flag while open', () => {
    const view = toReviewView(rate(record(), 'c'.repeat(16), 'wrong'));
    const json = JSON.stringify(view);
    for (const secret of ['w-a', 'w-b', 'w-d', 'technique', 'values', 'candidate', 'control', 'origin', 'layer', 'source']) {
      expect(json).not.toContain(secret);
    }
    expect(Object.keys(view.items[0]!).sort()).toEqual(['applies_when', 'claim', 'fails_when', 'item']);
    expect(view.result).toBeUndefined();
  });
});

describe('expiry and the skip counter', () => {
  const after = new Date(NOW.getTime() + WISDOM_REVIEW_RESPONSE_WINDOW_MS);

  test('the window starts when delivery ends, and lasts 7 days', () => {
    const r = record();
    expect(Date.parse(r.deadline!) - Date.parse(r.deliveredAt!)).toBe(7 * DAY);
    expect(expireIfDue(r, new Date(after.getTime() - 1)).state).toBe('open');
  });

  test('no rating in the window: skipped; a rating: submitted; failed delivery: undelivered', () => {
    expect(expireIfDue(record(), after).state).toBe('skipped');
    const partial = expireIfDue(rate(record(), 'a'.repeat(16), 'helpful'), after);
    expect(partial.state).toBe('submitted');
    expect(partial.closedVia).toBe('deadline');
    expect(partial.result?.entries.rated).toBe(1);
    const failed = { ...record(), telegram: { status: 'failed' as const, error: 'boom' } };
    expect(expireIfDue(failed, after).state).toBe('undelivered');
  });

  test('a review still being sent never expires', () => {
    const sending = newReviewRecord({ month: '2026-12', now: NOW, finishToken: 'f'.repeat(16), items: [] });
    expect(expireIfDue(sending, new Date(NOW.getTime() + 30 * DAY)).state).toBe('sending');
  });

  test('two skipped in a row pause; undelivered and open reviews neither count nor reset', () => {
    const s = (month: string, state: WisdomReviewRecord['state']) => ({ month, state });
    expect(skipStreak([s('2026-09', 'submitted'), s('2026-10', 'skipped'), s('2026-11', 'undelivered'), s('2026-12', 'skipped')])).toBe(2);
    expect(pauseDecision([s('2026-10', 'skipped'), s('2026-11', 'skipped'), s('2026-12', 'open')])).toBe('pause');
    expect(pauseDecision([s('2026-10', 'skipped'), s('2026-11', 'skipped'), s('2026-12', 'submitted')])).toBe('clear');
    expect(pauseDecision([s('2026-11', 'submitted'), s('2026-12', 'skipped')])).toBe('keep');
    expect(pauseDecision([])).toBe('keep');
  });
});

describe('files', () => {
  test('records round-trip; damaged files are reported, not thrown', async () => {
    const r = rate(record(), 'a'.repeat(16), 'helpful');
    await writeReviewRecord(root, r);
    writeFileSync(join(root, 'reviews', '2026-11.json'), '{not json');
    writeFileSync(join(root, 'reviews', 'notes.txt'), 'ignored');
    const listing = await readReviewRecords(root);
    expect(listing.records).toEqual([r]);
    expect(listing.problems.map((p) => p.file)).toEqual(['2026-11.json']);
    expect(readdirSync(join(root, 'reviews')).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    expect((await readReviewRecords(join(root, 'missing'))).records).toEqual([]);
  });

  test('the pause flag is written once with Contract B’s shape, kept on rewrite, and cleared', async () => {
    expect(await ensurePauseFlag(root, NOW)).toBe(true);
    expect(JSON.parse(readFileSync(join(root, 'pause.json'), 'utf8'))).toEqual({ schema: 1, since: NOW.toISOString(), reason: 'two reviews skipped' });
    expect(await ensurePauseFlag(root, new Date(NOW.getTime() + DAY))).toBe(false);
    expect((await readPauseFlag(root)) as { since: string }).toMatchObject({ since: NOW.toISOString() });
    expect(await clearPauseFlag(root)).toBe(true);
    expect(existsSync(join(root, 'pause.json'))).toBe(false);
    expect(await clearPauseFlag(root)).toBe(false);
    writeFileSync(join(root, 'pause.json'), 'garbage');
    expect(await readPauseFlag(root)).toBe('unreadable');
  });

  test('the reports directory defaults to ~/.kookr/wisdom-reports and honours the variable', () => {
    expect(resolveWisdomReportsDir({ HOME: '/h' })).toBe('/h/.kookr/wisdom-reports');
    expect(resolveWisdomReportsDir({ HOME: '/h', KOOKR_WISDOM_REPORTS_DIR: '~/r' })).toBe('/h/r');
    expect(resolveWisdomReportsDir({ HOME: '/h', KOOKR_WISDOM_REPORTS_DIR: ' /abs ' })).toBe('/abs');
  });
});

const FULL_REPORT = {
  schema: 1,
  week: '2026-W49',
  started: '2026-12-06T13:00:00Z',
  finished: '2026-12-06T13:40:00Z',
  dry_run: false,
  paused: false,
  sources: { 'agent-task-lessons': 12, notebook: 4 },
  applied: [
    { id: 'w-new-1', kind: 'technique', status: 'candidate', claim: 'Pin the reviewed head before merging' },
    { id: 'w-new-2', kind: 'technique', status: 'candidate', claim: 'Read the issue comments before the body' },
  ],
  values: [{ claim: 'Prefer reversible steps', reason: 'needs approval' }],
  rejected: [{ claim: 'Always rebase', reason: 'one source only' }],
  guards: [{ title: 'Hook: refuse a push without a review marker', issue_url: null }],
  errors: ['notebook source timed out'],
};

function writeReport(name: string, body: unknown): void {
  writeFileSync(join(root, name), typeof body === 'string' ? body : JSON.stringify(body));
}

describe('Contract A reader', () => {
  test('ignores dry-run files and other names; keeps damaged ones with a reason', async () => {
    writeReport('distill-2026-W49.json', FULL_REPORT);
    writeReport('distill-2026-W49.dry-run.json', { ...FULL_REPORT, applied: [] });
    writeReport('distill-2026-W48.json', '{"schema":1, "week": ');
    writeReport('pause.json', { schema: 1 });
    const listing = await readDistillReports(root);
    expect(listing.files.map((f) => f.file)).toEqual(['distill-2026-W48.json', 'distill-2026-W49.json']);
    expect(listing.files[0]).toMatchObject({ ok: false, problem: 'invalid_json' });
    expect(latestReportFile(listing)?.file).toBe('distill-2026-W49.json');
  });

  test('a missing folder is not an error', async () => {
    expect(await readDistillReports(join(root, 'nope'))).toEqual({ dirExists: false, files: [] });
  });

  test('missing lists default to empty; wrong-typed fields are dropped', () => {
    const f = parseDistillReport('distill-2026-W49.json', JSON.stringify({ schema: 1, week: 'W', applied: [{ id: 'w-x' }, { claim: 'no id' }], guards: 'nope' }));
    if (!f.ok) throw new Error('parse');
    expect(f.report.applied).toEqual([{ id: 'w-x', kind: '', status: '', claim: '' }]);
    expect(f.report.guards).toEqual([]);
    expect(f.report.values).toEqual([]);
  });

  test('applied times ignore dry runs', () => {
    const listing = {
      dirExists: true,
      files: [
        parseDistillReport('distill-2026-W49.json', JSON.stringify(FULL_REPORT)),
        parseDistillReport('distill-2026-W50.json', JSON.stringify({ ...FULL_REPORT, dry_run: true, finished: '2026-12-13T13:00:00Z' })),
      ],
    };
    expect(appliedTimes(listing).get('w-new-1')).toBe(Date.parse(FULL_REPORT.finished));
  });
});

describe('weekly digest', () => {
  test('a full report: every section, the pause state, the next review and the last result', async () => {
    writeReport('distill-2026-W49.json', FULL_REPORT);
    let last = rate(record('2026-11'), 'a'.repeat(16), 'helpful');
    last = rate(last, 'c'.repeat(16), 'helpful');
    const done = submitReview(last, 'telegram', NOW);
    if (!done.ok) throw new Error('submit');
    await writeReviewRecord(root, done.record);
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.key).toBe('wisdom-digest:2026-W49');
    expect(digest.title).toBe('Wisdom digest 2026-W49: 2 applied, 1 queued value, 1 rejected');
    for (const piece of [
      'Distillation 2026-W49, finished 2026-12-06.',
      'Applied: 2', '[candidate] Pin the reviewed head before merging',
      'Queued values (wait for approval): 1', 'Prefer reversible steps (needs approval)',
      'Rejected: 1', 'Guards (ideas for a script or hook): 1', 'Hook: refuse a push without a review marker',
      'Errors: 1', 'notebook source timed out',
      'New entries: not paused.',
      'Last review (2026-11): Entries: +1.00 (1 rated). Proverb controls: +1.00 (1 rated). The entries scored no better than the proverbs.',
    ]) expect(digest.detail).toContain(piece);
    // The cron runs in the host's time zone, so the date depends on it; the form does not.
    expect(digest.detail).toMatch(/Next review: \d{4}-\d{2}-\d{2} \(first Sunday of the month\)\./);
    // Ids never reach the signal.
    expect(digest.detail).not.toContain('w-new-1');
  });

  test('a missing report folder still produces a digest that says so', async () => {
    const digest = await readWisdomDigest(join(root, 'missing'), NOW);
    expect(digest.title).toBe('Wisdom digest 2026-W49: no distillation report this week');
    expect(digest.detail).toContain('No distillation report this week');
    expect(digest.detail).toContain('Last review: none yet.');
  });

  test('a report older than a week is not this week’s', async () => {
    writeReport('distill-2026-W47.json', { ...FULL_REPORT, week: '2026-W47', finished: '2026-11-22T13:40:00Z' });
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.title).toContain('no distillation report this week');
    expect(digest.detail).toContain('The latest is distill-2026-W47.json, finished 2026-11-22.');
  });

  test('last week’s report, a few days old, is not this week’s', async () => {
    writeReport('distill-2026-W48.json', { ...FULL_REPORT, week: '2026-W48', finished: '2026-11-29T17:00:00Z' });
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.title).toContain('no distillation report this week');
    expect(digest.detail).toContain('The latest is distill-2026-W48.json');
  });

  test('a report without a week counts by its age', () => {
    const noWeek = (finished: string) => ({ dirExists: true, files: [parseDistillReport('distill-2026-W49.json', JSON.stringify({ ...FULL_REPORT, week: '', finished }))] });
    expect(buildWisdomDigest({ now: NOW, reports: noWeek('2026-12-06T13:40:00Z'), reviews: [], pause: null }).title).toContain('2 applied');
    expect(buildWisdomDigest({ now: NOW, reports: noWeek('2026-11-29T13:40:00Z'), reviews: [], pause: null }).title).toContain('no distillation report');
  });

  test('Sunday evening on a server behind UTC: the report of the previous UTC week still counts', async () => {
    // Sunday 2026-12-06 19:30 at UTC-5 is Monday 2026-12-07 00:30 UTC, ISO week W50.
    const mondayUtc = new Date('2026-12-07T00:30:00Z');
    writeReport('distill-2026-W49.json', { ...FULL_REPORT, week: '2026-W49', finished: '2026-12-06T21:40:00Z' });
    const digest = await readWisdomDigest(root, mondayUtc);
    expect(digest.week).toBe('2026-W50');
    expect(digest.title).toContain('2 applied');
    expect(digest.detail).toContain('Distillation 2026-W49, finished 2026-12-06.');
  });

  test('the previous UTC week counts only for a report finished within the last day', () => {
    const mondayUtc = new Date('2026-12-07T00:30:00Z');
    const at = (finished: string) => ({ dirExists: true, files: [parseDistillReport('distill-2026-W49.json', JSON.stringify({ ...FULL_REPORT, week: '2026-W49', finished }))] });
    expect(buildWisdomDigest({ now: mondayUtc, reports: at('2026-12-05T21:40:00Z'), reviews: [], pause: null }).title).toContain('no distillation report this week');
    // Two weeks back is never this week's, however recent it finished.
    const old = { dirExists: true, files: [parseDistillReport('distill-2026-W48.json', JSON.stringify({ ...FULL_REPORT, week: '2026-W48', finished: '2026-12-06T21:40:00Z' }))] };
    expect(buildWisdomDigest({ now: mondayUtc, reports: old, reviews: [], pause: null }).title).toContain('no distillation report this week');
  });

  test('a run still in progress is said instead of "no report"', async () => {
    writeFileSync(join(root, '.distill.lock'), JSON.stringify({ token: 't', pid: 1, started: '2026-12-06T15:30:00.000Z', week: '2026-W49', dry_run: false }));
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.title).toBe('Wisdom digest 2026-W49: distillation still running');
    expect(digest.detail).toContain('A distillation run is still in progress (started 2026-12-06T15:30:00.000Z)');
    expect(digest.detail).not.toContain('No distillation report this week');
    // The report of an older week does not hide the run.
    writeReport('distill-2026-W47.json', { ...FULL_REPORT, week: '2026-W47', finished: '2026-11-22T13:40:00Z' });
    const withOld = await readWisdomDigest(root, NOW);
    expect(withOld.detail).toContain('A distillation run is still in progress');
    expect(withOld.detail).toContain('The latest is distill-2026-W47.json');
  });

  test('a lock older than its staleness limit is a dead run, not a run in progress', async () => {
    writeFileSync(join(root, '.distill.lock'), JSON.stringify({ started: '2026-12-05T01:00:00.000Z' }));
    const old = new Date(NOW.getTime() - 7 * 60 * 60 * 1000);
    utimesSync(join(root, '.distill.lock'), old, old);
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.detail).toContain('No distillation report this week');
    expect(digest.detail).not.toContain('in progress');
  });

  test('a review start blocked by an older open review is said, naming this month', () => {
    const lastStart = { at: '2026-12-06T15:45:00Z', month: '2026-12', status: 'review_open', blockedBy: '2026-11' };
    const reports = { dirExists: false, files: [] };
    const blocked = buildWisdomDigest({ now: NOW, reports, reviews: [record('2026-11')], pause: null, lastStart });
    expect(blocked.detail).toContain('The review of 2026-12 has not started: the review of 2026-11 is still open.');
    const started = buildWisdomDigest({ now: NOW, reports, reviews: [record('2026-12')], pause: null, lastStart });
    expect(started.detail).not.toContain('has not started');
  });

  test('an unknown schema is named, not summed up', async () => {
    writeReport('distill-2026-W49.json', { ...FULL_REPORT, schema: 2 });
    const digest = await readWisdomDigest(root, NOW);
    expect(digest.title).toContain('the latest report could not be read');
    expect(digest.detail).toContain('distill-2026-W49.json, was not summed up: it has schema 2, which this Kookr does not read.');
  });

  test('the pause flag, an open review, and a skipped review show up', async () => {
    await ensurePauseFlag(root, NOW);
    await writeReviewRecord(root, expireIfDue(record('2026-10'), new Date(NOW.getTime() + 8 * DAY)));
    await writeReviewRecord(root, rate(record('2026-12'), 'a'.repeat(16), 'neutral'));
    const digest = await readWisdomDigest(root, new Date(NOW.getTime() + DAY));
    expect(digest.detail).toContain('New entries: paused since 2026-12-06 (two reviews skipped).');
    expect(digest.detail).toContain('Review of 2026-12: open, 1 of 4 rated, closes 2026-12-13.');
    expect(digest.detail).toContain('Last review (2026-10): skipped, no rating within 7 days.');
  });

  test('a review start that failed is said, until a review of that month exists', () => {
    const lastStart = { at: '2026-12-06T15:45:00Z', month: '2026-12', status: 'store_error', error: 'wisdom exited 1: core/ fingerprint mismatch' };
    const reports = { dirExists: false, files: [] };
    const failed = buildWisdomDigest({ now: NOW, reports, reviews: [], pause: null, lastStart });
    expect(failed.detail).toContain('The review of 2026-12 did not start (2026-12-06): wisdom exited 1: core/ fingerprint mismatch.');
    const later = buildWisdomDigest({ now: NOW, reports, reviews: [record('2026-12')], pause: null, lastStart });
    expect(later.detail).not.toContain('did not start');
    const fine = buildWisdomDigest({ now: NOW, reports, reviews: [], pause: null, lastStart: { ...lastStart, status: 'nothing_to_review' } });
    expect(fine.detail).not.toContain('did not start');
  });

  test('long lists are cut with a count, and the detail stays under the cap', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `w-${i}`, kind: 'technique', status: 'candidate', claim: `Claim ${i} ${'x'.repeat(150)}` }));
    const reports = { dirExists: true, files: [parseDistillReport('distill-2026-W49.json', JSON.stringify({ ...FULL_REPORT, applied: many }))] };
    const digest = buildWisdomDigest({ now: NOW, reports, reviews: [], pause: null });
    expect(digest.detail).toContain('and 35 more');
    expect(digest.detail.length).toBeLessThanOrEqual(3000);
  });
});

describe('schedules', () => {
  test('both crons are valid; the review runs on the first Sunday, after the digest', () => {
    expect(isValidCron(WISDOM_DIGEST_CRON)).toBe(true);
    expect(isValidCron(WISDOM_REVIEW_CRON)).toBe(true);
    const review = nextRun(WISDOM_REVIEW_CRON, new Date('2026-12-07T00:00:00Z'))!;
    expect(review.getDay()).toBe(0);
    expect(review.getDate()).toBeLessThanOrEqual(7);
    expect(review.getMonth()).toBe(0); // January 2027
  });

  test('ISO week numbering', () => {
    expect(isoWeek(new Date('2026-12-06T12:00:00Z'))).toBe('2026-W49');
    expect(isoWeek(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
    expect(isoWeek(new Date('2026-01-01T12:00:00Z'))).toBe('2026-W01');
  });
});

// Keep the directory helper honest about creating parents.
test('writeReviewRecord creates reviews/ on first use', async () => {
  const dir = join(root, 'deep', 'reports');
  mkdirSync(dir, { recursive: true });
  await writeReviewRecord(dir, record());
  expect(existsSync(join(dir, 'reviews', '2026-12.json'))).toBe(true);
});
