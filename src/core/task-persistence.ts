import { existsSync, renameSync, rmSync } from 'node:fs';
import { readFile, access, copyFile, readdir, unlink } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isActiveStatus, type Task } from './tasks.js';
import type { Anomaly, LegacyPersistedSnooze, PersistedSnooze } from './types.js';
import type { AttentionQueue, SnoozeEntry } from './attention-queue.js';
import type { TaskStore } from './tasks.js';
import type { PersistedSuppressionEntry } from './snooze-suppression.js';
import { normalizeAgentType } from './agent-types.js';
import { UNKNOWN_PROVENANCE } from './task-provenance.js';
import { atomicWriteFile, quarantineCorruptJsonFile } from './persistence-utils.js';
import { createLogger } from './logger.js';
import { recordHotPath } from './hot-path-sampler.js';
import {
  isTaskRelationLifecycle,
  isTaskRelationSource,
  isTaskRelationType,
  type TaskRelation,
} from '../shared/contracts/task-relations.js';
import {
  compactTaskForPersistence,
  hydrateTaskPromptFields,
  renameTasksJsonBackup,
  resolveTaskSqlitePath,
  resolveTaskStoreMode,
  TaskSqliteStore,
  type TaskSqliteLoadResult,
} from './task-sqlite-store.js';
import { taskSaveMetrics } from './task-save-metrics.js';

export class CorruptTaskFileError extends Error {
  constructor(filePath: string, cause?: unknown) {
    super(`Corrupt task file: ${filePath}`);
    this.name = 'CorruptTaskFileError';
    this.cause = cause;
  }
}

/** Envelope for task persistence — includes metadata alongside the task array. */
interface TaskFileEnvelope {
  version: 2;
  lifetimeSpendUsd: number;
  tasks: Task[];
  snoozes?: PersistedSnooze[];
  snoozedFindings?: LegacyPersistedSnooze[];
  suppressionState?: PersistedSuppressionEntry[];
  backoffState?: PersistedBackoffEntry[];
  /** Typed task-relation graph (issue #599). Absent envelopes pre-#599 deserialize to an empty graph. */
  relations?: TaskRelation[];
}

const logger = createLogger('task-persistence');

export interface TaskSaveMetrics {
  filePath: string;
  bytes: number;
  taskCount: number;
  relationCount: number;
  serializeMs: number;
  writeMs: number;
  totalMs: number;
}

function roundDuration(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function maybeLogTaskSaveMetrics(metrics: TaskSaveMetrics): void {
  if (process.env.KOOKR_LOG_TASK_SAVE_METRICS !== '1') return;
  logger.info('saved tasks.json', {
    filePath: metrics.filePath,
    bytes: metrics.bytes,
    taskCount: metrics.taskCount,
    relationCount: metrics.relationCount,
    serializeMs: metrics.serializeMs,
    writeMs: metrics.writeMs,
    totalMs: metrics.totalMs,
  });
}

/**
 * Save tasks to a JSON file atomically (write to temp, fsync, then rename).
 * The fsync ensures data is durable on disk before the rename, preventing
 * data loss on power failure or kernel crash.
 */
export async function saveTasks(
  tasks: Task[],
  filePath: string,
  lifetimeSpendUsd?: number,
  snoozes?: PersistedSnooze[],
  suppressionState?: PersistedSuppressionEntry[],
  relations?: TaskRelation[],
  backoffState?: PersistedBackoffEntry[],
): Promise<TaskSaveMetrics> {
  const startedAt = performance.now();
  const envelope: TaskFileEnvelope = {
    version: 2,
    lifetimeSpendUsd: lifetimeSpendUsd ?? 0,
    tasks: tasks.map(compactTaskForPersistence),
  };
  if (snoozes && snoozes.length > 0) {
    envelope.snoozes = snoozes;
  }
  if (suppressionState && suppressionState.length > 0) {
    envelope.suppressionState = suppressionState;
  }
  if (backoffState && backoffState.length > 0) {
    envelope.backoffState = backoffState;
  }
  if (relations && relations.length > 0) {
    envelope.relations = relations;
  }
  // Compact JSON: multi-MB tasks.json is rewritten on every mutation; pretty-print
  // inflates serialize time and disk bytes with no parse benefit (issue #2062).
  const serialized = JSON.stringify(envelope);
  const serializedAt = performance.now();
  await atomicWriteFile(filePath, serialized);
  const finishedAt = performance.now();
  const metrics: TaskSaveMetrics = {
    filePath,
    bytes: Buffer.byteLength(serialized, 'utf-8'),
    taskCount: tasks.length,
    relationCount: relations?.length ?? 0,
    serializeMs: roundDuration(serializedAt - startedAt),
    writeMs: roundDuration(finishedAt - serializedAt),
    totalMs: roundDuration(finishedAt - startedAt),
  };
  // Always-on ring buffer for /metrics (issue #1777). Log line stays env-gated.
  taskSaveMetrics.record({
    serializeMs: metrics.serializeMs,
    writeMs: metrics.writeMs,
    totalMs: metrics.totalMs,
    bytes: metrics.bytes,
    taskCount: metrics.taskCount,
    relationCount: metrics.relationCount,
    backend: 'json',
  });
  maybeLogTaskSaveMetrics(metrics);
  // Hot-path ranking (issue #1781): task-save total time is a known heavy
  // contributor (serialize + fsync). Always recorded — cheap and independent of
  // the env-gated metrics log above.
  recordHotPath('task_save', metrics.totalMs);
  return metrics;
}

// ---------------------------------------------------------------------------
// Snapshot rotation — rfc-task-loss-prevention D3
// ---------------------------------------------------------------------------
//
// Two snapshot surfaces coexist:
//   - 'daily':     first successful save of each local day, 7-day retention
//   - 'predelete': before any destructive op (clearCompleted), last 5
//
// Snapshots are taken AFTER a successful saveTasks — so a failed save never
// overwrites a snapshot with stale content. All snapshot failures are logged
// at warn level and swallowed; the primary save path must never fail because
// of a snapshot error. See rfc §D3 for the full rationale.

export type SnapshotPolicy = 'none' | 'daily' | 'predelete';

const DAILY_RETENTION_DAYS = 7;
const PREDELETE_RETENTION_COUNT = 5;

function formatYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function formatYmdHms(d: Date): string {
  return `${formatYmd(d)}T${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
}

function dailyFileName(taskFileBase: string, ymd: string): string {
  return `${taskFileBase}.daily.${ymd}`;
}

function predeleteFileName(taskFileBase: string, stamp: string): string {
  return `${taskFileBase}.predelete.${stamp}`;
}

/** Parse YYYYMMDD; returns null for non-date strings. */
function parseYmd(s: string): Date | null {
  if (!/^\d{8}$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return new Date(y, m - 1, d);
}

/**
 * Apply the daily snapshot policy: if no `<filePath>.daily.<today>` exists,
 * copy the just-saved `filePath` to that location. Prunes `.daily.*` files
 * older than DAILY_RETENTION_DAYS.
 *
 * Best-effort. Errors are logged at warn and swallowed.
 */
async function applyDailySnapshot(filePath: string): Promise<void> {
  try {
    const today = formatYmd(new Date());
    const target = dailyFileName(filePath, today);
    try {
      await access(target);
      // Today's snapshot already exists — no-op.
    } catch {
      await copyFile(filePath, target);
    }
    await pruneDailySnapshots(filePath);
  } catch (err) {
    console.warn(`[tasks-snapshot] daily snapshot failed for ${filePath}:`, err);
  }
}

/** Remove `.daily.*` files older than DAILY_RETENTION_DAYS. */
async function pruneDailySnapshots(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const prefix = `${base}.daily.`;

  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - DAILY_RETENTION_DAYS);

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const ymd = entry.slice(prefix.length);
    const d = parseYmd(ymd);
    if (!d) continue;
    if (d < cutoff) {
      try {
        await unlink(join(dir, entry));
      } catch {
        // If a daily file is gone by the time we unlink, that's fine.
      }
    }
  }
}

/**
 * Apply the predelete snapshot policy: always take one, then prune to the
 * last PREDELETE_RETENTION_COUNT by lexicographic order of the timestamp
 * suffix (YYYYMMDDTHHMMSS sorts correctly as a string).
 */
async function applyPredeleteSnapshot(filePath: string): Promise<void> {
  try {
    const stamp = formatYmdHms(new Date());
    const target = predeleteFileName(filePath, stamp);
    await copyFile(filePath, target);
    await prunePredeleteSnapshots(filePath);
  } catch (err) {
    console.warn(`[tasks-snapshot] predelete snapshot failed for ${filePath}:`, err);
  }
}

/** Keep only the PREDELETE_RETENTION_COUNT newest `.predelete.*` files. */
async function prunePredeleteSnapshots(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const prefix = `${base}.predelete.`;

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  const matches = entries.filter((e) => e.startsWith(prefix));
  // YYYYMMDDTHHMMSS sorts lexicographically == chronologically, so newest last.
  matches.sort();
  const toDelete = matches.slice(0, Math.max(0, matches.length - PREDELETE_RETENTION_COUNT));
  for (const entry of toDelete) {
    try {
      await unlink(join(dir, entry));
    } catch {
      // Missing file is benign.
    }
  }
}

/**
 * Save + optional snapshot. Snapshots are taken AFTER a successful save from
 * the just-written file, so they always reflect durable on-disk state.
 * A snapshot failure never throws.
 */
export async function saveTasksWithSnapshotPolicy(
  tasks: Task[],
  filePath: string,
  policy: SnapshotPolicy,
  lifetimeSpendUsd?: number,
  snoozes?: PersistedSnooze[],
  suppressionState?: PersistedSuppressionEntry[],
  relations?: TaskRelation[],
  backoffState?: PersistedBackoffEntry[],
): Promise<void> {
  await saveTasks(tasks, filePath, lifetimeSpendUsd, snoozes, suppressionState, relations, backoffState);
  switch (policy) {
    case 'daily':
      await applyDailySnapshot(filePath);
      return;
    case 'predelete':
      await applyPredeleteSnapshot(filePath);
      return;
    case 'none':
      return;
  }
}

// ---------------------------------------------------------------------------
// SQLite-backed task state (#1755)
// ---------------------------------------------------------------------------

export type { PersistedBackoffEntry, TaskSqliteLoadResult };
export {
  resolveTaskSqlitePath,
  resolveTaskStoreMode,
  TaskSqliteStore,
  renameTasksJsonBackup,
} from './task-sqlite-store.js';
import type { PersistedBackoffEntry } from './task-sqlite-store.js';

export interface OpenTaskStateStoreResult {
  mode: 'sqlite' | 'json';
  sqliteStore: TaskSqliteStore | null;
  load: LoadTasksResult;
  /** Human-readable source for boot logs. */
  loadedFrom: string;
}

/** Remove a SQLite database file and its WAL/SHM side files, if present. */
function removeSqliteFiles(path: string, opts: { mainFile?: boolean } = {}): void {
  const files = opts.mainFile === false
    ? [`${path}-wal`, `${path}-shm`]
    : [path, `${path}-wal`, `${path}-shm`];
  for (const file of files) rmSync(file, { force: true });
}

/** Scratch path the one-shot JSON → SQLite migration imports into before its atomic rename. */
export function resolveTaskSqliteMigrationTempPath(dbPath: string): string {
  return `${dbPath}.migrating`;
}

/**
 * Build a complete `tasks.sqlite` from the validated tasks.json payload.
 *
 * The import goes to a temporary database that is renamed onto `dbPath` only
 * after the import and the cutover counts succeed. `dbPath` therefore never
 * exists in a partial state: if the import throws or the process dies, the
 * next boot still sees "no DB + tasks.json" and re-imports, instead of
 * booting an empty DB with 0 tasks and $0 lifetime spend (#4354).
 */
function migrateTasksJsonToSqlite(
  dbPath: string,
  tasksFile: string,
  fromJson: LoadTasksResult,
): void {
  const tmpPath = resolveTaskSqliteMigrationTempPath(dbPath);
  // Leftovers from an attempt that crashed before its rename.
  removeSqliteFiles(tmpPath);
  let tmpStore: TaskSqliteStore | null = null;
  try {
    tmpStore = new TaskSqliteStore(tmpPath);
    tmpStore.importSnapshot({
      tasks: fromJson.tasks,
      lifetimeSpendUsd: fromJson.lifetimeSpendUsd,
      snoozes: fromJson.snoozes ?? fromJson.snoozedFindings as PersistedSnooze[] | undefined,
      suppressionState: fromJson.suppressionState,
      backoffState: fromJson.backoffState,
      relations: fromJson.relations,
      migratedFrom: tasksFile,
    });
    // Cutover verification before the DB becomes authoritative.
    if (tmpStore.countTasks() !== fromJson.tasks.length) {
      throw new Error(
        `sqlite migration task count mismatch: db=${tmpStore.countTasks()} json=${fromJson.tasks.length}`,
      );
    }
    const relCount = fromJson.relations?.length ?? 0;
    if (tmpStore.countRelations() !== relCount) {
      throw new Error(
        `sqlite migration relation count mismatch: db=${tmpStore.countRelations()} json=${relCount}`,
      );
    }
    // Fold the WAL into the main file so the rename moves every row.
    tmpStore.checkpoint();
    tmpStore.close();
    tmpStore = null;
    // dbPath does not exist, so any -wal/-shm beside it are orphans that must
    // not be paired with the new main file.
    removeSqliteFiles(dbPath, { mainFile: false });
    renameSync(tmpPath, dbPath);
    removeSqliteFiles(tmpPath);
  } catch (err) {
    try { tmpStore?.close(); } catch { /* already failing */ }
    removeSqliteFiles(tmpPath);
    throw err;
  }
}

/**
 * Boot-time open of the task state backend.
 *
 * - `KOOKR_TASK_STORE=json` → legacy tasks.json path (with corrupt recovery).
 * - Default (`sqlite`): open/create `tasks.sqlite`. When the DB is missing and
 *   `tasks.json` exists, import once, rename the JSON to a `.pre-sqlite-*`
 *   backup (never delete), and treat the DB as authoritative.
 */
export async function openTaskStateStore(tasksFile: string): Promise<OpenTaskStateStoreResult> {
  const mode = resolveTaskStoreMode();
  if (mode === 'json') {
    const load = await loadTasksWithRecovery(tasksFile);
    return {
      mode: 'json',
      sqliteStore: null,
      load,
      loadedFrom: tasksFile,
    };
  }

  const dbPath = resolveTaskSqlitePath(tasksFile);
  const dbExists = existsSync(dbPath);
  const jsonExists = existsSync(tasksFile);

  if (!dbExists && jsonExists) {
    // One-shot migration: load via the existing validated path, import, rename.
    const fromJson = await loadTasksWithRecovery(tasksFile);
    migrateTasksJsonToSqlite(dbPath, tasksFile, fromJson);
    const relCount = fromJson.relations?.length ?? 0;
    const store = new TaskSqliteStore(dbPath);
    try {
      // loadTasksWithRecovery may have quarantined a corrupt file without
      // restoring a live tasks.json (no valid daily snapshot). Only rename
      // when a live file still exists after recovery.
      let backupPath: string | undefined;
      if (existsSync(tasksFile)) {
        backupPath = renameTasksJsonBackup(tasksFile);
      }
      logger.info('migrated tasks.json → tasks.sqlite', {
        dbPath,
        backupPath: backupPath ?? '(no live json after recovery)',
        taskCount: fromJson.tasks.length,
        relationCount: relCount,
      });
      return {
        mode: 'sqlite',
        sqliteStore: store,
        load: {
          tasks: fromJson.tasks,
          lifetimeSpendUsd: fromJson.lifetimeSpendUsd,
          snoozes: fromJson.snoozes,
          snoozedFindings: fromJson.snoozedFindings,
          suppressionState: fromJson.suppressionState,
          backoffState: fromJson.backoffState,
          relations: fromJson.relations,
          recovery: fromJson.recovery,
        },
        loadedFrom: backupPath
          ? `${dbPath} (migrated from ${backupPath})`
          : `${dbPath} (migrated after json recovery)`,
      };
    } catch (err) {
      store.close();
      throw err;
    }
  }

  const store = new TaskSqliteStore(dbPath);
  try {
    if (!dbExists) {
      // Fresh install: empty DB is fine.
      store.importSnapshot({ tasks: [], lifetimeSpendUsd: 0 });
      return {
        mode: 'sqlite',
        sqliteStore: store,
        load: { tasks: [], lifetimeSpendUsd: 0, relations: [] },
        loadedFrom: `${dbPath} (empty)`,
      };
    }
    const loaded = store.loadAll();
    return {
      mode: 'sqlite',
      sqliteStore: store,
      load: {
        tasks: loaded.tasks,
        lifetimeSpendUsd: loaded.lifetimeSpendUsd,
        snoozes: loaded.snoozes,
        suppressionState: loaded.suppressionState,
        backoffState: loaded.backoffState,
        relations: loaded.relations,
      },
      loadedFrom: dbPath,
    };
  } catch (err) {
    store.close();
    throw err;
  }
}

export interface PersistTaskStateOptions {
  taskStore: TaskStore;
  tasksFile: string;
  policy?: SnapshotPolicy;
  snoozes?: PersistedSnooze[];
  suppressionState?: PersistedSuppressionEntry[];
  backoffState?: PersistedBackoffEntry[];
  /** Open SQLite handle when mode is sqlite. Required for the SQLite path. */
  sqliteStore?: TaskSqliteStore | null;
  /**
   * Force a full rewrite of every task row (predelete snapshot path, failed
   * flush recovery). Default: drain the dirty set only.
   */
  forceFull?: boolean;
}

/**
 * Persist task state. SQLite mode flushes only dirty rows (+ relations/meta/
 * snoozes when marked). JSON mode keeps the legacy whole-file rewrite.
 *
 * Snapshot policies (`daily` / `predelete`) still materialize a JSON snapshot
 * file so existing recovery tooling keeps working; the primary durable store
 * remains SQLite when that mode is active.
 */
export async function persistTaskState(opts: PersistTaskStateOptions): Promise<void> {
  const policy = opts.policy ?? 'none';
  const mode = opts.sqliteStore ? 'sqlite' : resolveTaskStoreMode();

  if (mode === 'json' || !opts.sqliteStore) {
    await saveTasksWithSnapshotPolicy(
      // JSON.stringify is synchronous on the event loop; live refs from viewTasks
      // are safe for the duration of the serialize (no concurrent mutation).
      // Avoid getAllTasks() structuredClone thrash on multi-MB stores (clearCompleted
      // predelete path was cloning ~20–30MB twice before any delete ran).
      Array.from(opts.taskStore.viewTasks()),
      opts.tasksFile,
      policy,
      opts.taskStore.getLifetimeSpendUsd(),
      opts.snoozes,
      opts.suppressionState,
      opts.taskStore.listRelations(),
      opts.backoffState,
    );
    opts.taskStore.clearDirtyPersistence();
    return;
  }

  const store = opts.sqliteStore;
  if (opts.forceFull) {
    opts.taskStore.markAllDirtyForPersistence();
  }

  const dirty = opts.taskStore.drainDirtyState();
  // Index live tasks once for the dirty flush. Prefer live refs over getTask()
  // clones — better-sqlite flush JSON.stringifies synchronously before return.
  const liveById = dirty.dirtyTaskIds.length > 0
    ? new Map(opts.taskStore.viewTasks().map((task) => [task.id, task]))
    : null;
  const dirtyTasks: Task[] = [];
  for (const id of dirty.dirtyTaskIds) {
    const task = liveById?.get(id);
    if (task) dirtyTasks.push(task);
  }

  const hasWork = dirtyTasks.length > 0
    || dirty.deletedTaskIds.length > 0
    || dirty.relationsDirty
    || dirty.metaDirty
    || opts.snoozes !== undefined
    || opts.suppressionState !== undefined
    || opts.backoffState !== undefined
    || opts.forceFull;

  if (hasWork) {
    try {
      const replaceRelations = dirty.relationsDirty || Boolean(opts.forceFull);
      const relations = replaceRelations ? opts.taskStore.listRelations() : null;
      const metrics = store.flush({
        tasks: dirtyTasks,
        deletedTaskIds: dirty.deletedTaskIds,
        relations,
        replaceRelations,
        lifetimeSpendUsd: dirty.metaDirty || opts.forceFull
          ? opts.taskStore.getLifetimeSpendUsd()
          : undefined,
        snoozes: opts.snoozes ?? null,
        suppressionState: opts.suppressionState ?? null,
        backoffState: opts.backoffState ?? null,
      });
      // Always-on ring for /metrics (issue #1777). SQLite flush is one timed
      // transaction — treat full duration as write; serializeMs stays 0.
      taskSaveMetrics.record({
        serializeMs: 0,
        writeMs: metrics.durationMs,
        totalMs: metrics.durationMs,
        bytes: metrics.bytes,
        taskCount: metrics.taskUpserts,
        relationCount: metrics.relationReplace ? (relations?.length ?? 0) : 0,
        backend: 'sqlite',
      });
      if (process.env.KOOKR_LOG_TASK_SAVE_METRICS === '1') {
        logger.info('flushed dirty tasks to sqlite', {
          dbPath: store.path,
          taskUpserts: metrics.taskUpserts,
          taskDeletes: metrics.taskDeletes,
          relationReplace: metrics.relationReplace,
          durationMs: metrics.durationMs,
          bytes: metrics.bytes,
        });
      }
    } catch (err) {
      // Re-mark so a retry rewrites authoritative state, including the
      // deletes this failed flush drained (issue #4378).
      opts.taskStore.markAllDirtyForPersistence();
      opts.taskStore.restoreDeletedTaskIdsForPersistence(dirty.deletedTaskIds);
      throw err;
    }
  } else {
    // Periodic force tick with nothing dirty: cheap WAL checkpoint only.
    store.checkpoint();
  }

  // Snapshot policies export a JSON recovery file alongside the SQLite primary.
  // CRITICAL: do NOT full-serialize on every periodic tick. Daily snapshots are
  // once-per-day; only write the JSON export when today's file is absent (or
  // when policy is predelete, which is rare and intentional).
  if (policy === 'predelete') {
    // Recovery export only: do not require a second full-store structuredClone.
    // SQLite remains the primary durable store; this JSON file is tooling recovery.
    await saveTasksWithSnapshotPolicy(
      Array.from(opts.taskStore.viewTasks()),
      opts.tasksFile,
      'predelete',
      opts.taskStore.getLifetimeSpendUsd(),
      opts.snoozes,
      opts.suppressionState,
      opts.taskStore.listRelations(),
      opts.backoffState,
    );
  } else if (policy === 'daily') {
    const today = formatYmd(new Date());
    const dailyPath = dailyFileName(opts.tasksFile, today);
    if (!existsSync(dailyPath)) {
      await saveTasksWithSnapshotPolicy(
        Array.from(opts.taskStore.viewTasks()),
        opts.tasksFile,
        'daily',
        opts.taskStore.getLifetimeSpendUsd(),
        opts.snoozes,
        opts.suppressionState,
        opts.taskStore.listRelations(),
        opts.backoffState,
      );
    }
  }
}

// ---------------------------------------------------------------------------

export interface LoadTasksResult {
  tasks: Task[];
  lifetimeSpendUsd?: number;
  snoozes?: PersistedSnooze[];
  snoozedFindings?: LegacyPersistedSnooze[];
  suppressionState?: PersistedSuppressionEntry[];
  backoffState?: PersistedBackoffEntry[];
  /** Validated relations. Empty array when the file pre-dates #599 or has no relations. */
  relations?: TaskRelation[];
  recovery?: TaskFileRecovery;
}

export interface TaskFileRecovery {
  quarantinedPath: string;
  restoredFrom?: string;
}

/**
 * Load tasks from a JSON file. Returns empty array if file doesn't exist.
 * Throws CorruptTaskFileError if file exists but contains invalid JSON.
 * Supports both v1 (plain array) and v2 (envelope with lifetimeSpendUsd).
 */
export async function loadTasks(filePath: string): Promise<LoadTasksResult> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { tasks: [] };
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    // Detect format: v2 envelope has a "version" field, v1 is a plain array
    let tasks: Task[];
    let lifetimeSpendUsd: number | undefined;
    let snoozes: PersistedSnooze[] | undefined;
    let snoozedFindings: LegacyPersistedSnooze[] | undefined;
    let suppressionState: PersistedSuppressionEntry[] | undefined;
    let backoffState: PersistedBackoffEntry[] | undefined;
    let relations: TaskRelation[] | undefined;
    if (Array.isArray(parsed)) {
      // v1 format: plain array of tasks
      tasks = parsed as Task[];
    } else if (parsed && typeof parsed === 'object' && 'tasks' in parsed) {
      // v2 format: envelope
      tasks = parsed.tasks as Task[];
      lifetimeSpendUsd = parsed.lifetimeSpendUsd;
      snoozes = parsed.snoozes ?? [];
      snoozedFindings = parsed.snoozedFindings ?? [];
      suppressionState = parsed.suppressionState;
      backoffState = Array.isArray(parsed.backoffState) ? parsed.backoffState : undefined;
      relations = normalizePersistedRelations(parsed.relations);
    } else {
      throw new Error('Unexpected task file format');
    }
    // Restore Date objects and deduplicated prompt fields from JSON strings
    for (const task of tasks) {
      hydrateTaskPromptFields(task);
      task.agentType = normalizeAgentType(task.agentType);
      // Legacy tasks persisted before launch provenance (issue #1583) read back
      // with an explicit `unknown` marker rather than a silently absent field.
      if (!task.provenance) task.provenance = { ...UNKNOWN_PROVENANCE };
      task.createdAt = new Date(task.createdAt);
      task.updatedAt = new Date(task.updatedAt);
      if (task.finishedAt) task.finishedAt = new Date(task.finishedAt);
      if (task.terminatedAt) task.terminatedAt = new Date(task.terminatedAt);
      for (const session of task.sessions) {
        session.agentType = normalizeAgentType(session.agentType);
        session.createdAt = new Date(session.createdAt);
      }
    }
    return { tasks, lifetimeSpendUsd, snoozes, snoozedFindings, suppressionState, backoffState, relations };
  } catch (err) {
    throw new CorruptTaskFileError(filePath, err);
  }
}

/**
 * Boot-time task loader. A corrupt live `tasks.json` should not brick Kookr:
 * preserve the bad file before any autosave can overwrite it, then restore
 * from the newest valid daily snapshot or continue with an empty store.
 */
export async function loadTasksWithRecovery(filePath: string): Promise<LoadTasksResult> {
  try {
    return await loadTasks(filePath);
  } catch (err) {
    if (!(err instanceof CorruptTaskFileError)) throw err;
  }

  const quarantinedPath = await quarantineCorruptJsonFile(filePath);
  const restored = await loadNewestDailySnapshot(filePath);
  if (restored) {
    await restoreSnapshotToLiveFile(restored.path, filePath);
  }
  const recovery: TaskFileRecovery = restored
    ? { quarantinedPath, restoredFrom: restored.path }
    : { quarantinedPath };
  return { ...(restored?.result ?? { tasks: [] }), recovery };
}

async function restoreSnapshotToLiveFile(snapshotPath: string, filePath: string): Promise<void> {
  await atomicWriteFile(filePath, await readFile(snapshotPath, 'utf-8'));
}

async function loadNewestDailySnapshot(filePath: string): Promise<{ path: string; result: LoadTasksResult } | null> {
  let entries: string[];
  try {
    entries = await readdir(dirname(filePath));
  } catch {
    return null;
  }

  const base = basename(filePath);
  const prefix = `${base}.daily.`;
  const snapshots = entries
    .filter((entry) => entry.startsWith(prefix) && parseYmd(entry.slice(prefix.length)))
    .sort()
    .reverse();

  for (const snapshot of snapshots) {
    const snapshotPath = join(dirname(filePath), snapshot);
    try {
      return { path: snapshotPath, result: await loadTasks(snapshotPath) };
    } catch (err) {
      if (err instanceof CorruptTaskFileError) {
        console.warn(`[tasks-recovery] skipping corrupt daily snapshot ${snapshotPath}`);
        continue;
      }
      console.warn(`[tasks-recovery] skipping unreadable daily snapshot ${snapshotPath}:`, err);
    }
  }
  return null;
}

/**
 * Validate persisted task relations on read. Anything that doesn't satisfy
 * the contract is dropped silently — we'd rather lose a malformed inferred
 * edge than refuse to start with a corrupt task store. Returns undefined
 * when no relations key was present (legacy file).
 */
function normalizePersistedRelations(raw: unknown): TaskRelation[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  const out: TaskRelation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Partial<TaskRelation>;
    if (
      typeof r.id !== 'string'
      || typeof r.sourceTaskId !== 'string'
      || typeof r.targetTaskId !== 'string'
      || !isTaskRelationType(r.type)
      || typeof r.confidence !== 'number'
      || !Number.isFinite(r.confidence)
      || r.confidence < 0
      || r.confidence > 1
      || !isTaskRelationSource(r.source)
      || typeof r.createdAt !== 'string'
      || typeof r.updatedAt !== 'string'
      || !isTaskRelationLifecycle(r.lifecycle)
    ) {
      continue;
    }
    const evidence = Array.isArray(r.evidence) ? r.evidence : [];
    out.push({
      id: r.id,
      sourceTaskId: r.sourceTaskId,
      targetTaskId: r.targetTaskId,
      type: r.type,
      confidence: r.confidence,
      source: r.source,
      evidence: evidence
        .filter((e): e is { snippet?: string; path?: string; observedAt: string } => (
          !!e && typeof e === 'object' && typeof (e as { observedAt?: unknown }).observedAt === 'string'
        ))
        .map((e) => ({
          ...(typeof e.snippet === 'string' ? { snippet: e.snippet } : {}),
          ...(typeof e.path === 'string' ? { path: e.path } : {}),
          observedAt: e.observedAt,
        })),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lifecycle: r.lifecycle,
    });
  }
  return out;
}

/**
 * Serialize snoozed findings from the attention queue for persistence.
 *
 * The queue's snooze entry already carries its map `key` — taskId in
 * production, agentId for orphans/no-resolver tests. We trust that key
 * when it points to a known task, so the persisted record stays
 * authoritative even if `findTaskBySession` would no longer find the
 * recorded agentId (e.g. the original session was pruned).
 *
 * Falls back to `findTaskBySession(agentId)` only when the cached key is
 * not a known taskId (orphan path / tests). Snoozes that don't resolve
 * to any task are dropped with a warn line so the disappearance is
 * debuggable.
 */
export function serializeSnoozed(queue: AttentionQueue, taskStore: TaskStore): PersistedSnooze[] {
  const snoozed = queue.getSnoozed();
  const result: PersistedSnooze[] = [];

  for (const entry of snoozed) {
    let taskId: string | undefined;
    if (taskStore.getTask(entry.key)) {
      taskId = entry.key;
    } else {
      const task = taskStore.findTaskBySession(entry.agentId);
      taskId = task?.id;
    }
    if (!taskId) {
      console.warn(
        `[snooze] Dropping orphan snooze for agent ${entry.agentId} (no owning task)`,
      );
      continue;
    }

    result.push({
      taskId,
      agentId: entry.agentId,
      kind: entry.kind,
      ...(entry.anomaly ? {
        anomaly: {
          agentId: entry.anomaly.agentId,
          type: entry.anomaly.type,
          severity: entry.anomaly.severity,
          explanation: entry.anomaly.explanation,
          detectedAt: entry.anomaly.detectedAt.toISOString(),
          count: entry.anomaly.count,
        },
      } : {}),
      expiresAt: entry.expiresAt,
      createdAt: entry.createdAt,
      expiredPendingRestore: entry.expiredPendingRestore,
      reason: entry.reason,
    });
  }

  return result;
}

/**
 * Deserialize persisted snoozes back to attention-queue format.
 *
 * Snoozes are keyed by taskId in persistence, so survival across redeploys
 * does NOT depend on a live session existing at restore time. We pass the
 * taskId through as the queue's snooze map `key` directly — that bypasses
 * the queue's resolver on import and keeps the round-trip robust against
 * future TaskStore changes (e.g. session pruning).
 *
 * The `agentId` we plug in is "best-known": the latest live session if
 * one exists (so `getSnoozedUntil(liveAgent)` answers immediately after
 * restore), otherwise the anomaly's original agentId. Either way, the
 * snooze sits under taskId in the queue; subsequent sessions of the task
 * will resolve to the same key and be suppressed.
 *
 * Drops when the task itself no longer exists, when an expired no-anomaly
 * task snooze no longer needs suppression, or when an expired finding belongs
 * to a terminal task. Expired findings for active tasks are retained as
 * pending restoration so the server can rebind them to a live session.
 */
export function deserializeSnoozed(
  persisted: Array<PersistedSnooze | LegacyPersistedSnooze> | undefined,
  taskStore: TaskStore,
): SnoozeEntry[] {
  if (!persisted || persisted.length === 0) return [];

  const now = Date.now();
  const result: SnoozeEntry[] = [];

  for (const entry of persisted) {
    const kind = 'kind' in entry ? entry.kind : 'finding';
    const anomaly = 'anomaly' in entry ? entry.anomaly : undefined;
    const expired = entry.expiresAt <= now;
    if (expired && !anomaly) continue;

    const task = taskStore.getTask(entry.taskId);
    if (!task) {
      console.warn(
        `[snooze] Dropping snooze for deleted task ${entry.taskId} `
        + (anomaly ? `(was ${anomaly.type} on agent ${anomaly.agentId})` : '(no anomaly)'),
      );
      continue;
    }
    if (expired && !isActiveStatus(task.status)) continue;

    let chosenAgentId: string | undefined;
    for (let i = task.sessions.length - 1; i >= 0; i--) {
      const s = task.sessions[i];
      if (s.lastStatus !== 'completed' && s.lastStatus !== 'aborted' && !s.crashRecovered) {
        chosenAgentId = s.tmuxSession;
        break;
      }
    }
    if (!chosenAgentId) chosenAgentId = ('agentId' in entry ? entry.agentId : undefined) ?? anomaly?.agentId ?? entry.taskId;

    result.push({
      agentId: chosenAgentId,
      key: entry.taskId,
      kind,
      ...(anomaly ? {
        anomaly: {
          agentId: anomaly.agentId,
          type: anomaly.type,
          severity: anomaly.severity,
          explanation: anomaly.explanation,
          detectedAt: new Date(anomaly.detectedAt),
          count: anomaly.count,
        },
      } : {}),
      expiresAt: entry.expiresAt,
      createdAt: 'createdAt' in entry ? entry.createdAt : now,
      expiredPendingRestore: ('expiredPendingRestore' in entry ? entry.expiredPendingRestore : undefined) ?? expired,
      reason: entry.reason,
    });
  }

  return result;
}
