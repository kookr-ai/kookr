import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  TaskTailStore,
  boundTailText,
  truncateTextToMaxBytes,
  parseTailLinesQuery,
  readTaskTailConfigFromEnv,
  DEFAULT_TASK_TAIL_RETENTION_DAYS,
  DEFAULT_TASK_TAIL_MAX_BYTES,
} from './task-tail-store.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}));

describe('task-tail-store helpers', () => {
  test('boundTailText keeps the last N lines', () => {
    const text = ['a', 'b', 'c', 'd', 'e'].join('\n');
    const bound = boundTailText(text, 2);
    expect(bound.text).toBe('d\ne');
    expect(bound.totalLines).toBe(5);
    expect(bound.shownLines).toBe(2);
  });

  test('boundTailText drops trailing blank padding', () => {
    const bound = boundTailText('hello\n\n', 10);
    expect(bound.text).toBe('hello');
    expect(bound.totalLines).toBe(1);
  });

  test('truncateTextToMaxBytes keeps a UTF-8 suffix', () => {
    const text = 'abc' + 'x'.repeat(100);
    const { text: out, truncated } = truncateTextToMaxBytes(text, 10);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(10);
    expect(out.endsWith('x')).toBe(true);
  });

  test('parseTailLinesQuery clamps and validates', () => {
    expect(parseTailLinesQuery(undefined)).toBe(80);
    expect(parseTailLinesQuery('40')).toBe(40);
    expect(parseTailLinesQuery('0')).toBeInstanceOf(Error);
    expect(parseTailLinesQuery('nope')).toBeInstanceOf(Error);
    expect(parseTailLinesQuery('2001')).toBeInstanceOf(Error);
  });

  test('readTaskTailConfigFromEnv applies defaults and overrides', () => {
    const cfg = readTaskTailConfigFromEnv({}, '/data/kookr');
    expect(cfg.dir).toBe(join('/data/kookr', 'task-tails'));
    expect(cfg.retentionDays).toBe(DEFAULT_TASK_TAIL_RETENTION_DAYS);
    expect(cfg.maxBytes).toBe(DEFAULT_TASK_TAIL_MAX_BYTES);

    const custom = readTaskTailConfigFromEnv({
      KOOKR_TASK_TAIL_DIR: '/tmp/tails',
      KOOKR_TASK_TAIL_RETENTION_DAYS: '14',
      KOOKR_TASK_TAIL_MAX_BYTES: '1024',
      KOOKR_TASK_TAIL_PURGE_INTERVAL_MS: '0',
    }, '/data/kookr');
    expect(custom.dir).toBe('/tmp/tails');
    expect(custom.retentionDays).toBe(14);
    expect(custom.maxBytes).toBe(1024);
    expect(custom.purgeIntervalMs).toBe(0);
  });
});

describe('TaskTailStore', () => {
  let dir: string;
  let nowMs: number;
  let store: TaskTailStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-task-tail-'));
    nowMs = Date.parse('2026-07-23T12:00:00.000Z');
    store = new TaskTailStore({
      dir,
      retentionDays: 7,
      maxBytes: 1024,
      now: () => nowMs,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test('save and getByTaskId / getBySessionId round-trip', async () => {
    const saved = await store.save({
      taskId: 'task-1',
      sessionId: 'kookr-sess-1',
      text: 'line one\nline two\n',
    });
    expect(saved.byteLength).toBeGreaterThan(0);
    expect(saved.schemaVersion).toBe('task-tail.v1');

    const byTask = await store.getByTaskId('task-1');
    expect(byTask?.text).toContain('line two');
    expect(byTask?.sessionId).toBe('kookr-sess-1');

    const bySession = await store.getBySessionId('kookr-sess-1');
    expect(bySession?.taskId).toBe('task-1');
    expect(existsSync(join(dir, 'task-1.json'))).toBe(true);
    expect(existsSync(join(dir, 'by-session', 'kookr-sess-1.json'))).toBe(true);
  });

  test('overwrites previous tail for the same task', async () => {
    await store.save({ taskId: 'task-1', sessionId: 'kookr-a', text: 'first' });
    await store.save({ taskId: 'task-1', sessionId: 'kookr-b', text: 'second' });
    const byTask = await store.getByTaskId('task-1');
    expect(byTask?.text).toBe('second');
    expect(byTask?.sessionId).toBe('kookr-b');
  });

  test('truncates oversized text to maxBytes', async () => {
    const text = 'Z'.repeat(5000);
    const saved = await store.save({ taskId: 'task-1', sessionId: 'kookr-a', text });
    expect(saved.truncated).toBe(true);
    expect(saved.byteLength).toBeLessThanOrEqual(1024);
  });

  test('reading an expired old session preserves the newer task and session tails', async () => {
    await store.save({ taskId: 'task-1', sessionId: 'old-session', text: 'old output' });
    nowMs += 8 * 24 * 60 * 60 * 1000;
    const newer = await store.save({ taskId: 'task-1', sessionId: 'new-session', text: 'new output' });

    expect(await store.getBySessionId('old-session')).toBeNull();
    expect(existsSync(join(dir, 'by-session', 'old-session.json'))).toBe(false);
    expect(await store.getByTaskId('task-1')).toEqual(newer);
    expect(await store.getBySessionId('new-session')).toEqual(newer);
  });

  test('expiry preserves a same-session save made after reading the expired record', async () => {
    await store.save({ taskId: 'task-1', sessionId: 'session-1', text: 'old output' });
    nowMs += 8 * 24 * 60 * 60 * 1000;
    const sessionPath = join(dir, 'by-session', 'session-1.json');
    const readFile = fs.readFile;
    const read = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args) => {
      const raw = await readFile(...args);
      read.resolve();
      await resume.promise;
      return raw;
    });

    const expiry = store.getBySessionId('session-1');
    await read.promise;
    let newer;
    try {
      newer = await store.save({ taskId: 'task-1', sessionId: 'session-1', text: 'new output' });
    } finally {
      resume.resolve();
      await expiry;
    }
    expect(JSON.parse(readFileSync(sessionPath, 'utf8'))).toEqual(newer);
    expect(await store.getByTaskId('task-1')).toEqual(newer);
    expect(await store.getBySessionId('session-1')).toEqual(newer);
  });

  test.each(['task lookup', 'session lookup', 'purge'] as const)(
    '%s holds off a same-task save until checked files have been deleted',
    async (operation) => {
      await store.save({ taskId: 'task-1', sessionId: 'session-1', text: 'old output' });
      nowMs += 8 * 24 * 60 * 60 * 1000;
      const sessionPath = join(dir, 'by-session', 'session-1.json');
      const unlink = fs.unlink;
      const checked = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.spyOn(fs, 'unlink').mockImplementation(async (path) => {
        if (path === sessionPath) {
          // Pause after cleanup has decided to unlink, before the filesystem does it.
          checked.resolve();
          await resume.promise;
        }
        await unlink(path);
      });
      const expiry = operation === 'purge'
        ? store.purgeExpired()
        : operation === 'task lookup'
          ? store.getByTaskId('task-1')
          : store.getBySessionId('session-1');
      await checked.promise;
      // These directories already exist. Resolve mkdir immediately so any
      // unqueued save reaches writeFile without waiting on filesystem scheduling.
      vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
      const writeFile = fs.writeFile;
      let sameTaskWriteStarted = false;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        if (typeof args[1] === 'string' && args[1].includes('"taskId":"task-1"')) {
          sameTaskWriteStarted = true;
        }
        await writeFile(...args);
      });
      let saveFinished = false;
      const save = store.save({ taskId: 'task-1', sessionId: 'session-1', text: 'new output' })
        .then((record) => { saveFinished = true; return record; });
      try {
        // An independent task must finish even while this task's cleanup is paused.
        await store.save({ taskId: 'task-2', sessionId: 'session-2', text: 'independent output' });
        expect(sameTaskWriteStarted).toBe(false);
        expect(saveFinished).toBe(false);
        expect(JSON.parse(readFileSync(sessionPath, 'utf8')).text).toBe('old output');
      } finally {
        resume.resolve();
        await Promise.all([expiry, save]);
      }

      const newer = await save;
      expect(await store.getByTaskId('task-1')).toEqual(newer);
      expect(await store.getBySessionId('session-1')).toEqual(newer);
      expect((await store.getByTaskId('task-2'))?.text).toBe('independent output');
      expect(await expiry).toBe(operation === 'purge' ? 1 : null);
    },
  );

  test('expired records are deleted on read and by purgeExpired', async () => {
    await store.save({
      taskId: 'task-old',
      sessionId: 'kookr-old',
      text: 'ancient output',
      capturedAt: new Date(nowMs - 8 * 24 * 60 * 60 * 1000),
    });
    await store.save({
      taskId: 'task-new',
      sessionId: 'kookr-new',
      text: 'fresh output',
      capturedAt: new Date(nowMs - 1 * 24 * 60 * 60 * 1000),
    });

    expect(await store.getByTaskId('task-old')).toBeNull();
    expect(await store.getByTaskId('task-new')).not.toBeNull();

    // Re-seed an expired file and purge via sweep.
    await store.save({
      taskId: 'task-old2',
      sessionId: 'kookr-old2',
      text: 'gone',
      capturedAt: new Date(nowMs - 10 * 24 * 60 * 60 * 1000),
    });
    const removed = await store.purgeExpired();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await store.getByTaskId('task-old2')).toBeNull();
  });

  test('removeByTaskId deletes both primary and session index', async () => {
    await store.save({ taskId: 'task-1', sessionId: 'kookr-s', text: 'x' });
    await store.removeByTaskId('task-1');
    expect(await store.getByTaskId('task-1')).toBeNull();
    expect(await store.getBySessionId('kookr-s')).toBeNull();
  });

  describe('superseded by-session files (#4354)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const sessionFile = (id: string) => join(dir, 'by-session', `${id}.json`);

    test('a superseded session tail stays readable until it expires', async () => {
      await store.save({ taskId: 'task-1', sessionId: 'sess-old', text: 'old' });
      await store.save({ taskId: 'task-1', sessionId: 'sess-new', text: 'new' });
      expect((await store.getBySessionId('sess-old'))?.text).toBe('old');
    });

    test('removeByTaskId also removes every earlier session of the task, and only that task', async () => {
      await store.save({ taskId: 'task-1', sessionId: 'sess-old', text: 'old' });
      await store.save({ taskId: 'task-1', sessionId: 'sess-mid', text: 'mid' });
      await store.save({ taskId: 'task-1', sessionId: 'sess-new', text: 'new' });
      await store.save({ taskId: 'task-2', sessionId: 'sess-other', text: 'other' });

      await store.removeByTaskId('task-1');

      expect(existsSync(sessionFile('sess-old'))).toBe(false);
      expect(existsSync(sessionFile('sess-mid'))).toBe(false);
      expect(existsSync(sessionFile('sess-new'))).toBe(false);
      expect(existsSync(join(dir, 'task-1.json'))).toBe(false);
      expect((await store.getBySessionId('sess-other'))?.text).toBe('other');
      expect((await store.getByTaskId('task-2'))?.text).toBe('other');
    });

    test('removeByTaskId cleans earlier sessions even when the primary file is already gone', async () => {
      await store.save({ taskId: 'task-1', sessionId: 'sess-old', text: 'old' });
      await store.save({ taskId: 'task-1', sessionId: 'sess-new', text: 'new' });
      rmSync(join(dir, 'task-1.json'));

      await store.removeByTaskId('task-1');

      expect(existsSync(sessionFile('sess-old'))).toBe(false);
      expect(existsSync(sessionFile('sess-new'))).toBe(false);
    });

    test('purgeExpired removes an expired superseded session file but keeps live tails', async () => {
      await store.save({
        taskId: 'task-1', sessionId: 'sess-old', text: 'old', capturedAt: new Date(nowMs - 10 * DAY),
      });
      await store.save({
        taskId: 'task-1', sessionId: 'sess-new', text: 'new', capturedAt: new Date(nowMs - 1 * DAY),
      });
      await store.save({
        taskId: 'task-2', sessionId: 'sess-a', text: 'a', capturedAt: new Date(nowMs - 3 * DAY),
      });
      await store.save({
        taskId: 'task-2', sessionId: 'sess-b', text: 'b', capturedAt: new Date(nowMs - 2 * DAY),
      });

      // No primary expired, so the count of removed primaries stays 0.
      expect(await store.purgeExpired()).toBe(0);

      expect(existsSync(sessionFile('sess-old'))).toBe(false);
      // Superseded but still within retention: kept.
      expect(existsSync(sessionFile('sess-a'))).toBe(true);
      expect((await store.getByTaskId('task-1'))?.text).toBe('new');
      expect((await store.getBySessionId('sess-new'))?.text).toBe('new');
    });
  });

  test('default retention is 7 days for expiresAt math', () => {
    const expires = store.retentionExpiresAt('2026-07-23T12:00:00.000Z');
    expect(expires).toBe('2026-07-30T12:00:00.000Z');
  });

  test('persisted JSON is valid task-tail.v1', async () => {
    await store.save({ taskId: 't', sessionId: 's', text: 'hi' });
    const raw = JSON.parse(readFileSync(join(dir, 't.json'), 'utf8'));
    expect(raw.schemaVersion).toBe('task-tail.v1');
    expect(raw.text).toBe('hi');
  });

  test('save writes compact JSON without pretty-print indentation (issue #2176)', async () => {
    await store.save({ taskId: 't', sessionId: 's', text: 'hi' });
    const raw = readFileSync(join(dir, 't.json'), 'utf8');
    // Compact form has no 2-space indent after newlines (pretty-print marker).
    expect(raw).not.toMatch(/\n {2}"/);
    // Schema fields still present and parseable.
    expect(raw).toContain('"schemaVersion":"task-tail.v1"');
    const parsed = JSON.parse(raw);
    expect(parsed.text).toBe('hi');
    expect(parsed.taskId).toBe('t');
  });

  test('purgeExpired removes expired legacy .json.gz files while keeping fresh ones', async () => {
    const { utimes } = await import('node:fs/promises');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const bySession = join(dir, 'by-session');
    mkdirSync(bySession, { recursive: true });
    const oldGz = join(dir, 'old-task.json.gz');
    const freshGz = join(dir, 'fresh-task.json.gz');
    const oldSessGz = join(bySession, 'old-sess.json.gz');
    const freshSessGz = join(bySession, 'fresh-sess.json.gz');
    const oldTime = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
    const freshTime = new Date(nowMs - 1 * 24 * 60 * 60 * 1000);
    for (const [p, t] of [[oldGz, oldTime], [freshGz, freshTime], [oldSessGz, oldTime], [freshSessGz, freshTime]] as const) {
      writeFileSync(p, 'gz');
      await utimes(p, t, t);
    }

    const removed = await store.purgeExpired();
    expect(removed).toBe(1);
    expect(existsSync(oldGz)).toBe(false);
    expect(existsSync(freshGz)).toBe(true);
    expect(existsSync(oldSessGz)).toBe(false);
    expect(existsSync(freshSessGz)).toBe(true);
  });
});
