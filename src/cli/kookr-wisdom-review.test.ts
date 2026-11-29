// `kookr wisdom-review` (issue #4316, M4). Temp directories and a fake fetch
// only: no server, no outbox under the real HOME, no operator message.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseWisdomReviewArgs, runWisdomReviewCli } from './kookr-wisdom-review.js';

let root: string;
let reports: string;
let outbox: string;
let lines: string[];
let errors: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-review-cli-'));
  reports = join(root, 'reports');
  outbox = join(root, 'outbox');
  lines = [];
  errors = [];
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const io = (extra: Record<string, unknown> = {}) => ({
  env: { HOME: join(root, 'home'), KOOKR_WISDOM_REPORTS_DIR: reports, KOOKR_OPERATOR_SIGNAL_DIR: outbox, KOOKR_API_BASE_URL: 'http://127.0.0.1:59999' },
  out: { log: (...a: unknown[]) => lines.push(a.join(' ')) },
  err: { error: (...a: unknown[]) => errors.push(a.join(' ')) },
  now: () => new Date('2026-12-06T15:30:00Z'),
  ...extra,
});

const signalFiles = () => (existsSync(outbox) ? readdirSync(outbox).filter((n) => n.endsWith('.json') && !n.startsWith('.')) : []);

describe('arguments', () => {
  test('subcommands and their flags', () => {
    expect(parseWisdomReviewArgs(['start', '--dry-run'])).toEqual({ kind: 'start', json: false, dryRun: true });
    expect(parseWisdomReviewArgs(['digest', '--force', '--json'])).toMatchObject({ kind: 'digest', json: true, force: true, dryRun: false });
    expect(parseWisdomReviewArgs(['status', '--force'])).toMatchObject({ kind: 'error' });
    expect(parseWisdomReviewArgs(['start', '--now', 'x'])).toMatchObject({ kind: 'error' });
    expect(parseWisdomReviewArgs(['digest', '--now', 'yesterday'])).toMatchObject({ kind: 'error' });
    expect(parseWisdomReviewArgs(['nope'])).toMatchObject({ kind: 'error' });
    expect(parseWisdomReviewArgs([])).toEqual({ kind: 'help', json: false });
  });
});

describe('digest', () => {
  test('a missing report still spools a digest that says so, as an info signal from wisdom-digest', async () => {
    expect(await runWisdomReviewCli(['digest'], io())).toBe(0);
    const files = signalFiles();
    expect(files).toEqual(['wisdom-digest-2026-w49.json']);
    const signal = JSON.parse(readFileSync(join(outbox, files[0]!), 'utf8'));
    expect(signal).toMatchObject({ schemaVersion: 'operator-signal.v1', kind: 'info', source: 'wisdom-digest', key: 'wisdom-digest:2026-W49' });
    expect(signal.title).toContain('no distillation report this week');
    expect(lines.join('\n')).toContain('Spooled wisdom-digest-2026-w49.json');
  });

  test('once per week: a rerun does nothing, --force spools again', async () => {
    await runWisdomReviewCli(['digest'], io());
    const first = readFileSync(join(outbox, 'wisdom-digest-2026-w49.json'), 'utf8');
    await runWisdomReviewCli(['digest'], io({ now: () => new Date('2026-12-06T18:00:00Z') }));
    expect(readFileSync(join(outbox, 'wisdom-digest-2026-w49.json'), 'utf8')).toBe(first);
    expect(lines.at(-1)).toContain('already spooled');
    await runWisdomReviewCli(['digest', '--force'], io({ now: () => new Date('2026-12-06T18:00:00Z') }));
    expect(JSON.parse(readFileSync(join(outbox, 'wisdom-digest-2026-w49.json'), 'utf8')).createdAt).toBe('2026-12-06T18:00:00.000Z');
  });

  test('--dry-run prints the digest and writes nothing', async () => {
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'distill-2026-W49.json'), JSON.stringify({ schema: 7 }));
    expect(await runWisdomReviewCli(['digest', '--dry-run'], io())).toBe(0);
    expect(lines.join('\n')).toContain('it has schema 7, which this Kookr does not read');
    expect(existsSync(outbox)).toBe(false);
    expect(readdirSync(reports)).toEqual(['distill-2026-W49.json']);
  });
});

describe('start and status (server calls)', () => {
  test('start posts dryRun to the supervisor-gated route and prints the outcome', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify({
      status: 'dry_run', month: '2026-12', entries: 10, controls: 3, buckets: { never_reviewed: 7, applied_since_review: 1, oldest_reviewed: 2 }, telegram: "the operator's Telegram chat with the bot",
      _body: init?.body,
    }), { status: 200 }));
    const code = await runWisdomReviewCli(['start', '--dry-run'], io({ fetchImpl, env: { ...io().env, KOOKR_SUPERVISOR_TOKEN: 'sup' } }));
    expect(code).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:59999/api/wisdom-review/start');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ dryRun: true });
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sup');
    expect(lines.join('\n')).toContain('Dry run for 2026-12: would send 10 entries and 3 proverb controls (nothing written or sent).');
    expect(lines.join('\n')).toContain('7 never reviewed, 1 applied since their last review, 2 longest since review');
  });

  test('a store error exits 4', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'store_error', error: 'wisdom exited 1: core refused' }), { status: 200 }));
    expect(await runWisdomReviewCli(['start'], io({ fetchImpl }))).toBe(4);
    expect(lines.join('\n')).toContain('could not be read');
  });

  test('status prints the review, the skip streak and the pause flag', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      reportsDir: reports, review: { month: '2026-12', state: 'open', rated: 4, total: 13, deadline: '2026-12-13T15:46:00Z', telegram: 'sent' },
      reviews: 2, skipStreak: 1, paused: null, problems: [],
    }), { status: 200 }));
    expect(await runWisdomReviewCli(['status'], io({ fetchImpl }))).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('Review 2026-12: open, 4 of 13 rated, closes 2026-12-13 15:46 UTC. Telegram: sent.');
    expect(text).toContain('Skipped in a row: 1 (two pause new entries).');
    expect(text).toContain('New entries: not paused.');
  });

  test('no server: exit 3; a real start that failed is recorded for the digest, a dry run or status is not', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    expect(await runWisdomReviewCli(['status'], io({ fetchImpl }))).toBe(3);
    expect(await runWisdomReviewCli(['start', '--dry-run'], io({ fetchImpl }))).toBe(3);
    expect(existsSync(join(reports, 'review-start.json'))).toBe(false);
    expect(await runWisdomReviewCli(['start'], io({ fetchImpl }))).toBe(3);
    expect(JSON.parse(readFileSync(join(reports, 'review-start.json'), 'utf8'))).toMatchObject({ month: '2026-12', status: 'failed', error: expect.stringContaining('ECONNREFUSED') });
    lines.length = 0;
    await runWisdomReviewCli(['digest', '--dry-run'], io());
    expect(lines.join('\n')).toContain('The review of 2026-12 did not start');
  });
});
