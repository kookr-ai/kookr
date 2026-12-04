/**
 * Regression tests for #4354: the JSON → SQLite migration must never leave a
 * partial tasks.sqlite behind, and TaskSqliteStore must not re-quarantine the
 * same corrupt rows, leak its handle, or abort a flush on an Invalid Date.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { TaskStore } from './tasks.js';
import {
  openTaskStateStore,
  resolveTaskSqliteMigrationTempPath,
  saveTasks,
} from './task-persistence.js';
import {
  resolveTaskSqlitePath,
  TASK_SQLITE_BUSY_TIMEOUT_MS,
  TaskSqliteStore,
} from './task-sqlite-store.js';

describe('#4354 task SQLite persistence safety', () => {
  let tempDir: string;
  let tasksFile: string;
  let prevMode: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-sqlite-safety-'));
    tasksFile = join(tempDir, 'tasks.json');
    prevMode = process.env.KOOKR_TASK_STORE;
    delete process.env.KOOKR_TASK_STORE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevMode === undefined) delete process.env.KOOKR_TASK_STORE;
    else process.env.KOOKR_TASK_STORE = prevMode;
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** A tasks.json with one task and $7.25 spend; `badSnooze` breaks the import. */
  async function writeTasksJson(opts: { badSnooze: boolean }): Promise<string> {
    const mem = new TaskStore();
    const task = mem.createTask('Survives a failed migration', '/repo');
    await saveTasks(mem.getAllTasks(), tasksFile, 7.25);
    const envelope = JSON.parse(readFileSync(tasksFile, 'utf8')) as Record<string, unknown>;
    // A snooze without taskId violates task_snoozes.task_id NOT NULL — the
    // failure observed in the field (#4354).
    envelope.snoozes = opts.badSnooze
      ? [{ kind: 'finding', expiresAt: Date.now() + 60_000 }]
      : [];
    writeFileSync(tasksFile, JSON.stringify(envelope));
    return task.id;
  }

  const sqliteFiles = () => readdirSync(tempDir).filter((name) => name.includes('.sqlite'));

  describe('JSON → SQLite migration', () => {
    test('a failed import leaves no tasks.sqlite, so the next boot re-imports tasks.json', async () => {
      await writeTasksJson({ badSnooze: true });
      const jsonBefore = readFileSync(tasksFile, 'utf8');

      await expect(openTaskStateStore(tasksFile)).rejects.toThrow(/NOT NULL/);

      // No main DB, no temp DB, no WAL/SHM: nothing a later boot could mistake
      // for an authoritative (empty) store.
      expect(sqliteFiles()).toEqual([]);
      expect(readFileSync(tasksFile, 'utf8')).toBe(jsonBefore);

      // The operator (or a fix) repairs the bad row; the retry migrates
      // everything instead of booting with 0 tasks and $0 spend.
      const taskId = await writeTasksJson({ badSnooze: false });
      const reopened = await openTaskStateStore(tasksFile);
      try {
        expect(reopened.load.tasks.map((t) => t.id)).toEqual([taskId]);
        expect(reopened.load.lifetimeSpendUsd).toBe(7.25);
        expect(reopened.loadedFrom).toContain('migrated from');
      } finally {
        reopened.sqliteStore?.close();
      }
    });

    test('a retry after a failed import is not served the empty DB', async () => {
      await writeTasksJson({ badSnooze: true });
      await expect(openTaskStateStore(tasksFile)).rejects.toThrow();
      // Second boot with the same broken json: still fails loudly (re-import),
      // never "loads" an empty tasks.sqlite.
      await expect(openTaskStateStore(tasksFile)).rejects.toThrow(/NOT NULL/);
      expect(existsSync(resolveTaskSqlitePath(tasksFile))).toBe(false);
    });

    test('a stale temp DB left by a crashed migration is discarded, not reused', async () => {
      const dbPath = resolveTaskSqlitePath(tasksFile);
      const tmpPath = resolveTaskSqliteMigrationTempPath(dbPath);
      // Simulate a crash mid-import: a temp DB holding a half-written row.
      const crashed = new TaskSqliteStore(tmpPath);
      const ghost = new TaskStore().createTask('half-imported ghost', '/repo');
      crashed.importSnapshot({ tasks: [ghost], lifetimeSpendUsd: 0 });
      crashed.close();
      writeFileSync(`${dbPath}-wal`, 'orphan wal of a db that does not exist');

      const taskId = await writeTasksJson({ badSnooze: false });
      const opened = await openTaskStateStore(tasksFile);
      try {
        expect(opened.load.tasks.map((t) => t.id)).toEqual([taskId]);
        expect(opened.load.lifetimeSpendUsd).toBe(7.25);
        expect(existsSync(tmpPath)).toBe(false);
      } finally {
        opened.sqliteStore?.close();
      }
      // The renamed DB holds every row on its own (WAL folded in before rename).
      const reread = new TaskSqliteStore(dbPath);
      try {
        expect(reread.loadAll().tasks.map((t) => t.id)).toEqual([taskId]);
      } finally {
        reread.close();
      }
    });
  });

  describe('TaskSqliteStore', () => {
    test('corrupt task_relations and task_snoozes rows are quarantined once, not on every load', () => {
      const dbPath = join(tempDir, 'quarantine.sqlite');
      new TaskSqliteStore(dbPath).close();
      const raw = new Database(dbPath);
      raw.prepare(`
        INSERT INTO task_relations (source_task_id, target_task_id, type, confidence, source, lifecycle, created_at, updated_at, data)
        VALUES ('a', 'b', 'depends_on', 1, 'manual', 'active', 'x', 'x', 'NOT-JSON')
      `).run();
      raw.prepare(`
        INSERT INTO task_snoozes (task_id, kind, agent_id, expires_at, data) VALUES ('a', 'finding', NULL, NULL, 'NOT-JSON')
      `).run();
      raw.close();

      for (let boot = 0; boot < 3; boot += 1) {
        const store = new TaskSqliteStore(dbPath);
        try {
          expect(store.loadAll().quarantinedRows).toBe(boot === 0 ? 2 : 0);
        } finally {
          store.close();
        }
      }

      const check = new Database(dbPath, { readonly: true });
      try {
        const quarantined = check.prepare(
          'SELECT table_name, payload FROM task_quarantine ORDER BY table_name',
        ).all();
        expect(quarantined).toEqual([
          { table_name: 'task_relations', payload: 'NOT-JSON' },
          { table_name: 'task_snoozes', payload: 'NOT-JSON' },
        ]);
        expect(check.prepare('SELECT COUNT(*) AS n FROM task_relations').get()).toEqual({ n: 0 });
        expect(check.prepare('SELECT COUNT(*) AS n FROM task_snoozes').get()).toEqual({ n: 0 });
      } finally {
        check.close();
      }
    });

    test('sets an explicit busy_timeout on the connection', () => {
      const store = new TaskSqliteStore(join(tempDir, 'busy.sqlite'));
      try {
        const db = (store as unknown as { db: Database.Database }).db;
        expect(db.pragma('busy_timeout', { simple: true })).toBe(TASK_SQLITE_BUSY_TIMEOUT_MS);
      } finally {
        store.close();
      }
    });

    test('closes the database handle when initialization fails', () => {
      const dbPath = join(tempDir, 'garbage.sqlite');
      writeFileSync(dbPath, 'this is not a sqlite database, just bytes '.repeat(200));
      const closeSpy = vi.spyOn(Database.prototype, 'close');

      expect(() => new TaskSqliteStore(dbPath)).toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    test('an Invalid Date on a task does not abort the flush', () => {
      const store = new TaskSqliteStore(join(tempDir, 'dates.sqlite'));
      try {
        const mem = new TaskStore();
        const ok = mem.createTask('valid dates', '/repo');
        const bad = { ...mem.createTask('broken dates', '/repo') };
        bad.updatedAt = new Date('not a date');
        bad.finishedAt = new Date(Number.NaN);

        expect(() => store.flush({ tasks: [ok, bad], deletedTaskIds: [] })).not.toThrow();
        expect(store.loadAll().tasks.map((t) => t.id).sort()).toEqual([ok.id, bad.id].sort());
      } finally {
        store.close();
      }
    });
  });
});
