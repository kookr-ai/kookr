import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaskStore, type Task } from '../../core/tasks.js';
import {
  archiveTerminalTasks,
  compactTaskArchive,
  countArchivedTasks,
  DEFAULT_TASK_ARCHIVE_RETENTION_DAYS,
  readArchivedTaskById,
  readArchivedTasks,
  readArchivedTasksSince,
} from './task-archive.js';
import * as segments from './task-archive-segment.js';

/** Runs before the code under test opens a file, to change the archive at that exact moment. */
let beforeOpen: ((path: string) => Promise<void>) | undefined;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await beforeOpen?.(String(args[0]));
      return actual.open(...args);
    },
  };
});

const NOW = new Date('2026-09-15T12:00:00Z').getTime();
const DAY = 24 * 60 * 60 * 1000;

const tmpDirs: string[] = [];
async function makeArchiveDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kookr-archive-'));
  tmpDirs.push(dir);
  return join(dir, 'task-archive');
}

afterEach(async () => {
  beforeOpen = undefined;
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Build a terminal task with a specific last-activity time. */
function makeTerminalTask(id: string, lastActivity: Date): Task {
  const store = new TaskStore();
  const created = store.createTask({ prompt: `prompt ${id}`, cwd: '/repo' });
  store.addSession(created.id, {
    tmuxSession: `sess-${id}`,
    agentType: 'claude-code',
    cwd: '/repo',
    createdAt: new Date(lastActivity.getTime() - 60_000),
  });
  store.completeTask(created.id);
  const task = store.getTaskForMutation(created.id)!;
  task.id = id; // stable, assertable id for archive tests (store keeps its UUID key)
  task.updatedAt = lastActivity;
  task.finishedAt = lastActivity;
  return task;
}

describe('archiveTerminalTasks', () => {
  it('appends records to the current month segment and is a no-op for an empty batch', async () => {
    const dir = await makeArchiveDir();
    const empty = await archiveTerminalTasks(dir, [], { now: () => NOW });
    expect(empty).toEqual({ archivedCount: 0 });

    const task = makeTerminalTask('a', new Date(NOW - DAY));
    const result = await archiveTerminalTasks(dir, [task], { now: () => NOW });
    expect(result.archivedCount).toBe(1);
    expect(result.segmentPath?.endsWith('202609.jsonl')).toBe(true);

    const files = await readdir(dir);
    expect(files).toEqual(['202609.jsonl']);
  });

  it('archives every terminal record handed to it', async () => {
    const dir = await makeArchiveDir();
    const tasks = ['a', 'b', 'c'].map((id, i) => makeTerminalTask(id, new Date(NOW - (i + 1) * DAY)));
    await archiveTerminalTasks(dir, tasks, { now: () => NOW });
    expect(await countArchivedTasks(dir)).toBe(3);
  });
});

describe('readArchivedTasks', () => {
  it('returns records newest-first', async () => {
    const dir = await makeArchiveDir();
    const older = makeTerminalTask('older', new Date(NOW - 10 * DAY));
    const newer = makeTerminalTask('newer', new Date(NOW - 2 * DAY));
    await archiveTerminalTasks(dir, [older, newer], { now: () => NOW });

    const { records } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id)).toEqual(['newer', 'older']);
  });

  it('pages by cursor without dropping or repeating records', async () => {
    const dir = await makeArchiveDir();
    const tasks = Array.from({ length: 5 }, (_, i) =>
      makeTerminalTask(`t${i}`, new Date(NOW - (i + 1) * DAY)),
    );
    await archiveTerminalTasks(dir, tasks, { now: () => NOW });

    const page1 = await readArchivedTasks(dir, { limit: 2 });
    expect(page1.records.map((r) => r.task.id)).toEqual(['t0', 't1']);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await readArchivedTasks(dir, { limit: 2, cursor: page1.nextCursor });
    expect(page2.records.map((r) => r.task.id)).toEqual(['t2', 't3']);
    expect(page2.nextCursor).toBeDefined();

    const page3 = await readArchivedTasks(dir, { limit: 2, cursor: page2.nextCursor });
    expect(page3.records.map((r) => r.task.id)).toEqual(['t4']);
    expect(page3.nextCursor).toBeUndefined();
  });

  it('emits no cursor when the record count is an exact multiple of the limit', async () => {
    const dir = await makeArchiveDir();
    const tasks = Array.from({ length: 4 }, (_, i) =>
      makeTerminalTask(`t${i}`, new Date(NOW - (i + 1) * DAY)),
    );
    await archiveTerminalTasks(dir, tasks, { now: () => NOW });

    const page1 = await readArchivedTasks(dir, { limit: 2 });
    expect(page1.records.map((r) => r.task.id)).toEqual(['t0', 't1']);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await readArchivedTasks(dir, { limit: 2, cursor: page1.nextCursor });
    expect(page2.records.map((r) => r.task.id)).toEqual(['t2', 't3']);
    // Exact fill on the last page: no phantom trailing cursor / empty page.
    expect(page2.nextCursor).toBeUndefined();
  });

  it('filters by beforeMs (exclusive)', async () => {
    const dir = await makeArchiveDir();
    const recent = makeTerminalTask('recent', new Date(NOW - DAY));
    const old = makeTerminalTask('old', new Date(NOW - 30 * DAY));
    await archiveTerminalTasks(dir, [recent, old], { now: () => NOW });

    const { records } = await readArchivedTasks(dir, { beforeMs: NOW - 5 * DAY });
    expect(records.map((r) => r.task.id)).toEqual(['old']);
  });

  it('revives task Date fields on read', async () => {
    const dir = await makeArchiveDir();
    const task = makeTerminalTask('dates', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [task], { now: () => NOW });

    const { records } = await readArchivedTasks(dir);
    expect(records[0].task.createdAt).toBeInstanceOf(Date);
    expect(records[0].task.updatedAt).toBeInstanceOf(Date);
    expect(records[0].task.finishedAt).toBeInstanceOf(Date);
    expect(records[0].task.sessions[0].createdAt).toBeInstanceOf(Date);
  });

  it('returns an empty page for a missing archive dir', async () => {
    const dir = await makeArchiveDir();
    const result = await readArchivedTasks(dir);
    expect(result.records).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
  });

  // Acceptance (#2765): records older than the 7-day snapshot window remain
  // retrievable — they are the whole reason the archive exists.
  it('retains records older than the 7-day snapshot window', async () => {
    const dir = await makeArchiveDir();
    const beyondSnapshot = makeTerminalTask('ancient', new Date(NOW - 30 * DAY));
    await archiveTerminalTasks(dir, [beyondSnapshot], { now: () => NOW - 30 * DAY });

    const { records } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id)).toEqual(['ancient']);
  });
});

describe('idempotency', () => {
  it('does not surface duplicates when the same task is re-archived (crash retry)', async () => {
    const dir = await makeArchiveDir();
    const task = makeTerminalTask('dup', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [task], { now: () => NOW });
    await archiveTerminalTasks(dir, [task], { now: () => NOW + 1000 });

    // Physically two lines...
    expect(await countArchivedTasks(dir)).toBe(2);
    // ...but the read path collapses them to one, keeping the newest archivedAt.
    const { records } = await readArchivedTasks(dir);
    expect(records).toHaveLength(1);
    expect(records[0].task.id).toBe('dup');
    expect(records[0].archivedAt).toBe(new Date(NOW + 1000).toISOString());
  });
});

describe('corruption handling', () => {
  it('skips malformed lines and reports the skip count', async () => {
    const dir = await makeArchiveDir();
    const task = makeTerminalTask('ok', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [task], { now: () => NOW });
    // Append junk lines exercising several parseRecordLine reject branches:
    // non-JSON, missing lastActivityMs/task, a non-object task, and a task
    // object with no string id (the most realistic schema-drift corruption).
    await appendFile(
      join(dir, '202609.jsonl'),
      [
        'not json',
        '{"archivedAt":"x"}',
        '{"archivedAt":"x","lastActivityMs":1,"task":"nope"}',
        '{"archivedAt":"x","lastActivityMs":1,"task":{}}',
      ].join('\n') + '\n',
      'utf-8',
    );

    const { records, skippedLines } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id)).toEqual(['ok']);
    expect(skippedLines).toBe(4);
  });

  // Correctness-review guard: a valid-JSON record with a string id but no
  // sessions array must not crash downstream consumers — it is returned with an
  // empty sessions list so the route's normalizeTaskForApi never throws.
  it('normalizes a sessions-less record to an empty sessions array', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    await appendFile(
      join(dir, '202609.jsonl'),
      `${JSON.stringify({
        archivedAt: new Date(NOW).toISOString(),
        lastActivityMs: NOW - DAY,
        task: { id: 'no-sessions', status: 'completed', createdAt: new Date(NOW - DAY).toISOString(), updatedAt: new Date(NOW - DAY).toISOString() },
      })}\n`,
      'utf-8',
    );

    const { records } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id)).toEqual(['no-sessions']);
    expect(Array.isArray(records[0].task.sessions)).toBe(true);
    expect(records[0].task.sessions).toEqual([]);
  });

  // Correctness-review guard: a terminal record missing its date fields must not
  // yield an Invalid Date (which would make a downstream `.toISOString()`, e.g.
  // projectTerminalReceipt, throw and 500 the read). Dates are coerced to valid
  // ones (required → lastActivityMs fallback; optional → dropped).
  it('coerces missing/garbage dates to valid Dates on read', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    await appendFile(
      join(dir, '202609.jsonl'),
      `${JSON.stringify({
        archivedAt: new Date(NOW).toISOString(),
        lastActivityMs: NOW - DAY,
        task: { id: 'dateless', status: 'completed', finishedAt: 'not-a-date' },
      })}\n`,
      'utf-8',
    );

    const { records } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id)).toEqual(['dateless']);
    const t = records[0].task;
    expect(Number.isFinite(t.createdAt.getTime())).toBe(true);
    expect(Number.isFinite(t.updatedAt.getTime())).toBe(true);
    // Required dates fall back to lastActivityMs; the garbage finishedAt is dropped.
    expect(t.updatedAt.getTime()).toBe(NOW - DAY);
    expect(t.finishedAt).toBeUndefined();
    // The value must survive a JSON round-trip and a toISOString() with no throw.
    expect(() => t.updatedAt.toISOString()).not.toThrow();
  });
});

describe('compactTaskArchive', () => {
  it('deletes segments past retention but keeps within-retention and current months', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    // A segment well past retention (must die).
    await appendFile(
      join(dir, '202601.jsonl'), // Jan 2026 — > 90 days before mid-Sep 2026
      `${JSON.stringify({ archivedAt: '2026-01-15T00:00:00Z', lastActivityMs: new Date('2026-01-15').getTime(), task: { id: 'jan' } })}\n`,
      'utf-8',
    );
    // A non-current segment INSIDE the retention horizon (must survive) — guards
    // against a horizon comparison that is too aggressive. Aug 2026 ends Sep 1,
    // which is after the ~Jun horizon, so it is retained.
    await appendFile(
      join(dir, '202608.jsonl'),
      `${JSON.stringify({ archivedAt: '2026-08-16T00:00:00Z', lastActivityMs: new Date('2026-08-16').getTime(), task: { id: 'aug' } })}\n`,
      'utf-8',
    );
    const current = makeTerminalTask('sept', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [current], { now: () => NOW });

    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result.removedSegments).toEqual(['202601.jsonl']);
    expect(result.removedRecords).toBe(1);

    const remaining = (await readdir(dir)).sort();
    expect(remaining).toEqual(['202608.jsonl', '202609.jsonl']);
    const { records } = await readArchivedTasks(dir);
    expect(records.map((r) => r.task.id).sort()).toEqual(['aug', 'sept']);
  });

  it('collapses duplicate task ids in a retained segment', async () => {
    const dir = await makeArchiveDir();
    const task = makeTerminalTask('dup', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [task], { now: () => NOW });
    await archiveTerminalTasks(dir, [task], { now: () => NOW + 1000 });
    expect(await countArchivedTasks(dir)).toBe(2);

    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result.compactedSegments).toEqual(['202609.jsonl']);
    expect(result.removedRecords).toBe(1);
    expect(await countArchivedTasks(dir)).toBe(1);
    // The surviving copy is the newest archivedAt (NOW + 1000), not the older one.
    const { records } = await readArchivedTasks(dir);
    expect(records[0].archivedAt).toBe(new Date(NOW + 1000).toISOString());
  });

  it('is a no-op on an already-compact archive', async () => {
    const dir = await makeArchiveDir();
    const task = makeTerminalTask('solo', new Date(NOW - DAY));
    await archiveTerminalTasks(dir, [task], { now: () => NOW });

    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result.removedSegments).toEqual([]);
    expect(result.compactedSegments).toEqual([]);
    expect(result.removedRecords).toBe(0);
  });

  it('is a no-op on a missing archive dir', async () => {
    const dir = await makeArchiveDir();
    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result.removedRecords).toBe(0);
  });

  it('uses the documented default retention when none is given', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    // A segment far past the default retention horizon is deleted.
    const farOld = new Date(NOW - (DEFAULT_TASK_ARCHIVE_RETENTION_DAYS + 40) * DAY);
    const stamp = `${farOld.getFullYear()}${String(farOld.getMonth() + 1).padStart(2, '0')}`;
    await appendFile(
      join(dir, `${stamp}.jsonl`),
      `${JSON.stringify({ archivedAt: farOld.toISOString(), lastActivityMs: farOld.getTime(), task: { id: 'x' } })}\n`,
      'utf-8',
    );

    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result.removedSegments).toEqual([`${stamp}.jsonl`]);
  });
});

describe('readArchivedTaskById', () => {
  it('returns the newest archived copy, undefined when absent, and skips malformed lines', async () => {
    const dir = await makeArchiveDir();
    const older = makeTerminalTask('a', new Date(NOW - 3 * DAY));
    older.prompt = 'old copy';
    const newer = makeTerminalTask('a', new Date(NOW - DAY));
    newer.prompt = 'new copy';
    await archiveTerminalTasks(dir, [older], { now: () => NOW - 2 * DAY });
    await appendFile(join(dir, '202609.jsonl'), 'not json\n', 'utf-8');
    await archiveTerminalTasks(dir, [newer, makeTerminalTask('b', new Date(NOW - DAY))], { now: () => NOW });
    expect((await readArchivedTaskById(dir, 'a'))?.prompt).toBe('new copy');
    expect((await readArchivedTaskById(dir, 'b'))?.id).toBe('b');
    expect(await readArchivedTaskById(dir, 'zzz')).toBeUndefined();
  });
});

describe('readArchivedTasksSince (issue #4184)', () => {
  it('reads only the window\'s month segments (one month margin) plus the oldest, dedupes ids, and reports oldestArchivedAt', async () => {
    const dir = await makeArchiveDir();
    const at = (iso: string) => () => new Date(iso).getTime();
    await archiveTerminalTasks(dir, [makeTerminalTask('june', new Date('2026-06-10T12:00:00Z'))], { now: at('2026-06-15T12:00:00Z') });
    await archiveTerminalTasks(dir, [makeTerminalTask('august', new Date('2026-08-10T12:00:00Z'))], { now: at('2026-08-15T12:00:00Z') });
    await archiveTerminalTasks(dir, [makeTerminalTask('october', new Date('2026-10-10T12:00:00Z'))], { now: at('2026-10-15T12:00:00Z') });
    const first = makeTerminalTask('dup', new Date('2026-11-10T12:00:00Z'));
    await archiveTerminalTasks(dir, [first], { now: at('2026-11-15T12:00:00Z') });
    const again = makeTerminalTask('dup', new Date('2026-11-11T12:00:00Z'));
    again.name = 'newer copy';
    await archiveTerminalTasks(dir, [again], { now: at('2026-11-16T12:00:00Z') });

    const read = await readArchivedTasksSince(dir, new Date('2026-11-05T12:00:00Z').getTime(), (t) => ({ id: t.id, name: t.name }));
    expect(read.segmentsRead).toBe(3); // 202606 (oldest), 202610 (margin), 202611; 202608 skipped
    expect(read.entries.map((e) => e.id).sort()).toEqual(['dup', 'june', 'october']);
    expect(read.entries.find((e) => e.id === 'dup')?.name).toBe('newer copy');
    expect(read.oldestArchivedAt).toBe('2026-06-15T12:00:00.000Z');
  });

  it('returns an empty result for a missing archive', async () => {
    const read = await readArchivedTasksSince(await makeArchiveDir(), 0, (t) => t.id);
    expect(read).toEqual({ entries: [], oldestArchivedAt: null, segmentsRead: 0, skippedLines: 0 });
  });
});

describe('reading segments through their index', () => {
  const line = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({
    archivedAt: new Date(NOW).toISOString(), lastActivityMs: NOW, task: { id, prompt: `prompt ${id}` }, ...over,
  });
  async function seedSegment(text: string): Promise<{ dir: string; path: string }> {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    const path = join(dir, '202609.jsonl');
    await writeFile(path, text, 'utf-8');
    return { dir, path };
  }
  const ids = async (dir: string) => (await readArchivedTasks(dir)).records.map((r) => r.task.id).sort();

  it('finds records longer than a read chunk, with multi-byte text, CRLF and no final newline', async () => {
    const long = 'é漢😀'.repeat(40_000);
    const { dir } = await seedSegment(
      `${line('a')}\r\n\n${line('b', { task: { id: 'b', prompt: long } })}\nnot json\n${line('c')}`,
    );
    expect((await readArchivedTaskById(dir, 'b'))?.prompt).toBe(long);
    expect(await ids(dir)).toEqual(['a', 'b', 'c']);
    expect((await readArchivedTasks(dir)).skippedLines).toBe(1);
  });

  it('sees records appended after an earlier read, reading only the new ones', async () => {
    const { dir, path } = await seedSegment(`broken\n${line('a')}\n`);
    const first = await segments.segmentIndex(path);
    await appendFile(path, `${line('b')}\nbroken\n`, 'utf-8');
    const second = await segments.segmentIndex(path);
    expect(second?.entries[0]).toBe(first?.entries[0]);
    expect(second?.entries.map((e) => e.id)).toEqual(['a', 'b']);
    expect(second?.skippedLines).toBe(2);
    expect((await readArchivedTaskById(dir, 'b'))?.prompt).toBe('prompt b');
  });

  it('re-reads a segment whose last line was still incomplete', async () => {
    const whole = line('b');
    const { dir, path } = await seedSegment(`${line('a')}\n${whole.slice(0, 40)}`);
    expect(await ids(dir)).toEqual(['a']);
    await appendFile(path, `${whole.slice(40)}\n`, 'utf-8');
    expect(await ids(dir)).toEqual(['a', 'b']);
    expect((await readArchivedTasks(dir)).skippedLines).toBe(0);
  });

  it('notices a replaced segment', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n`);
    expect(await ids(dir)).toEqual(['a']);
    await writeFile(`${path}.new`, `${line('x')}\n${line('y')}\n`, 'utf-8');
    await rename(`${path}.new`, path);
    expect(await ids(dir)).toEqual(['x', 'y']);
  });

  it('refuses to read old offsets from a replaced segment', async () => {
    const { path } = await seedSegment(`${line('a')}\n`);
    const index = await segments.segmentIndex(path);
    await writeFile(`${path}.new`, `${line('x')}\n${line('y')}\n`, 'utf-8');
    await rename(`${path}.new`, path);
    await expect(segments.openIndexedSegment(index!)).rejects.toBeInstanceOf(segments.StaleSegmentError);
  });

  it('compacts by copying the kept lines unchanged and stays readable', async () => {
    const old = line('a', { archivedAt: new Date(NOW - DAY).toISOString() });
    const { dir, path } = await seedSegment(`${old}\n${line('b')}\nbroken\n${line('a', { extra: 1 })}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    const result = await compactTaskArchive(dir, { now: () => NOW });
    expect(result).toEqual({ removedSegments: [], compactedSegments: ['202609.jsonl'], removedRecords: 1 });
    expect(await readFile(path, 'utf-8')).toBe(`${line('a', { extra: 1 })}\n${line('b')}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    expect(await readdir(dir)).toEqual(['202609.jsonl']);
  });

  it('gives concurrent readers the same complete answer', async () => {
    const { dir } = await seedSegment(Array.from({ length: 50 }, (_, i) => line(`t${i}`)).join('\n'));
    const pages = await Promise.all(Array.from({ length: 5 }, () => ids(dir)));
    for (const page of pages) expect(page).toHaveLength(50);
  });

  it('opens older month files only when the page needs them', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    const at = (iso: string) => ({ archivedAt: iso, lastActivityMs: Date.parse(iso) });
    await writeFile(join(dir, '202607.jsonl'), `${line('july', at('2026-07-20T00:00:00Z'))}\nbroken\n`);
    await writeFile(join(dir, '202609.jsonl'), [
      line('s1', at('2026-09-10T00:00:00Z')), line('s2', at('2026-09-11T00:00:00Z')),
      // Archived in September, but last active before July ended: July may hold something newer.
      line('late', { ...at('2026-09-12T00:00:00Z'), lastActivityMs: Date.parse('2026-07-10T00:00:00Z') }),
    ].join('\n'));

    const recent = await readArchivedTasks(dir, { limit: 1 });
    expect(recent.records.map((r) => r.task.id)).toEqual(['s2']);
    expect(recent.skippedLines).toBe(0); // July, with its broken line, was not opened

    const rest = await readArchivedTasks(dir, { limit: 2, cursor: recent.nextCursor });
    expect(rest.records.map((r) => r.task.id)).toEqual(['s1', 'july']);
    const last = await readArchivedTasks(dir, { limit: 2, cursor: rest.nextCursor });
    expect(last.records.map((r) => r.task.id)).toEqual(['late']);
    expect(last.nextCursor).toBeUndefined();
  });

  it.each([
    ['larger', ['x', 'y', 'z', 'w', 'v']],
    ['the same size', ['x', 'y', 'x']],
  ])('re-reads and safely compacts a segment overwritten in place, now %s', async (_name, now) => {
    const { dir, path } = await seedSegment(`${['a', 'b', 'a'].map((id) => line(id)).join('\n')}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    await writeFile(path, `${now.map((id) => line(id)).join('\n')}\n`, 'utf-8'); // keeps the inode
    await utimes(path, new Date(), new Date(Date.now() + 5_000));

    const expected = [...new Set(now)].sort();
    await compactTaskArchive(dir, { now: () => NOW });
    expect(await ids(dir)).toEqual(expected);
    expect((await readFile(path, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l).task.id).sort()).toEqual(expected);
  });

  it('finds every task of a segment overwritten in place by a larger one', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n${line('b')}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    await writeFile(path, `${['x', 'y', 'z'].map((id) => line(id)).join('\n')}\n`, 'utf-8'); // keeps the inode
    // Looked up before anything reads an outdated position and notices.
    expect((await readArchivedTaskById(dir, 'x'))?.id).toBe('x');
    expect(await readArchivedTaskById(dir, 'a')).toBeUndefined();
  });

  it('keeps a record written over a malformed last line', async () => {
    const good = ['a', 'b', 'a'].map((id) => `${line(id)}\n`).join('');
    const { dir, path } = await seedSegment(`${good}{"torn\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    await writeFile(path, `${good}${line('c')}\n${line('d')}\n`, 'utf-8');

    expect(await ids(dir)).toEqual(['a', 'b', 'c', 'd']);
    expect((await compactTaskArchive(dir, { now: () => NOW })).removedRecords).toBe(1);
    expect(await ids(dir)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('never drops a record that took the place of a superseded one', async () => {
    const { dir, path } = await seedSegment(`${['a', 'b', 'a'].map((id) => line(id)).join('\n')}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    // Same length, so every later record is still where the old index says.
    await writeFile(path, `${['x', 'b', 'a', 'd'].map((id) => line(id)).join('\n')}\n`, 'utf-8');
    await compactTaskArchive(dir, { now: () => NOW });
    expect(await ids(dir)).toEqual(['a', 'b', 'd', 'x']);
  });

  it.each(['in place', 'by rename'])('does not overwrite a same-size file that changed %s while compacting', async (how) => {
    const { dir, path } = await seedSegment(`${['a', 'b', 'a'].map((id) => line(id)).join('\n')}\n`);
    const mtime = new Date(NOW); // a whole millisecond, so it can be set again exactly
    await utimes(path, mtime, mtime);
    beforeOpen = async (opened) => {
      if (!opened.includes('.tmp-')) return;
      beforeOpen = undefined;
      const changed = `${['x', 'b', 'a'].map((id) => line(id)).join('\n')}\n`;
      if (how === 'in place') {
        await writeFile(path, changed, 'utf-8');
        await utimes(path, new Date(), new Date(Date.now() + 5_000));
      } else {
        await writeFile(`${path}.new`, changed, 'utf-8');
        await utimes(`${path}.new`, mtime, mtime);
        await rename(`${path}.new`, path);
      }
    };
    expect((await compactTaskArchive(dir, { now: () => NOW })).compactedSegments).toEqual([]);
    expect(await ids(dir)).toEqual(['a', 'b', 'x']);
    expect(await readdir(dir)).toEqual(['202609.jsonl']);
  });

  it('reads the new file when a grown segment is replaced while its index is extended', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n`);
    expect(await ids(dir)).toEqual(['a']);
    await appendFile(path, `${line('b')}\n`, 'utf-8');
    beforeOpen = async () => {
      beforeOpen = undefined;
      await writeFile(`${path}.new`, `${['x', 'y', 'z'].map((id) => line(id)).join('\n')}\n`, 'utf-8');
      await rename(`${path}.new`, path);
    };
    expect(await ids(dir)).toEqual(['x', 'y', 'z']);
  });

  it('copies nothing when a record is not where the index says', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n${line('b')}\n${line('a')}\n`);
    const replaced = `${line('x')}\n${line('y')}\n${line('z')}\n${line('w')}\n`;
    beforeOpen = async (opened) => {
      if (!opened.includes('.tmp-')) return;
      beforeOpen = undefined;
      await writeFile(path, replaced, 'utf-8');
    };
    expect((await compactTaskArchive(dir, { now: () => NOW })).compactedSegments).toEqual([]);
    expect(await readFile(path, 'utf-8')).toBe(replaced);
    expect(await readdir(dir)).toEqual(['202609.jsonl']);
    expect(await ids(dir)).toEqual(['w', 'x', 'y', 'z']);
  });

  it('keeps a record appended while the segment is being compacted', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n${line('a')}\n`);
    const mtime = new Date(NOW);
    await utimes(path, mtime, mtime);
    beforeOpen = async (opened) => {
      if (!opened.includes('.tmp-')) return;
      beforeOpen = undefined;
      await appendFile(path, `${line('late')}\n`, 'utf-8');
      await utimes(path, mtime, mtime); // as on a file system with coarse timestamps
    };
    expect((await compactTaskArchive(dir, { now: () => NOW })).compactedSegments).toEqual([]);
    expect(await ids(dir)).toEqual(['a', 'late']);
    expect(await readdir(dir)).toEqual(['202609.jsonl']);
    expect((await compactTaskArchive(dir, { now: () => NOW })).compactedSegments).toEqual(['202609.jsonl']);
    expect(await ids(dir)).toEqual(['a', 'late']);
  });

  it('answers from the new file when a segment is replaced between its index and its records', async () => {
    const { dir, path } = await seedSegment(`${line('a')}\n`);
    const replaceOnce = (id: string) => async () => {
      beforeOpen = undefined;
      await writeFile(`${path}.new`, `${line(id)}\n${line('b')}\n`, 'utf-8');
      await rename(`${path}.new`, path);
    };
    beforeOpen = replaceOnce('x');
    expect(await ids(dir)).toEqual(['b', 'x']);
    beforeOpen = replaceOnce('y');
    expect((await readArchivedTaskById(dir, 'b'))?.id).toBe('b');
  });

  it('allows for a server whose time zone changed when deciding a month is too old', async () => {
    const dir = await makeArchiveDir();
    await mkdir(dir, { recursive: true });
    const active = (id: string, ms: number) => line(id, { lastActivityMs: ms });
    const julyEnds = new Date(2026, 7, 1).getTime(); // server-local, like segment names
    const HOUR = 3_600_000;
    await writeFile(join(dir, '202607.jsonl'), `${active('july', julyEnds + 6 * HOUR)}\n`);
    await writeFile(join(dir, '202609.jsonl'), `${active('s1', julyEnds + 4 * HOUR)}\n${active('s2', julyEnds + 3 * HOUR)}\n`);
    expect((await readArchivedTasks(dir, { limit: 1 })).records.map((r) => r.task.id)).toEqual(['july']);
  });

  it('skips only the line of a task that cannot be revived', async () => {
    const { dir } = await seedSegment(`${line('a')}\n${line('bad', { task: { id: 'bad', sessions: [null] } })}\n${line('b')}\n`);
    expect(await ids(dir)).toEqual(['a', 'b']);
    expect((await readArchivedTasks(dir)).skippedLines).toBe(1);
  });
});
