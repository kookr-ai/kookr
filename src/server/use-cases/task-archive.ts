import { appendFile, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { taskSnapshotRecencyMs, type Task } from '../../core/tasks.js';
import {
  forEachArchivedRecord,
  forgetSegmentIndex,
  freshSegmentIndex,
  openIndexedSegment,
  readIndexedRecord,
  segmentIndex,
  StaleSegmentError,
  type ArchivedTaskRecord,
  type ArchiveIndexEntry,
  type ArchiveSegmentIndex,
} from './task-archive-segment.js';

export type { ArchivedTaskRecord } from './task-archive-segment.js';

/**
 * Durable, append-only terminal-task archive (issue #2765).
 *
 * ## Why this exists
 *
 * `pruneAgedTaskRecords` sheds terminal (completed/cancelled/terminated) task
 * records from the hot store, and the only history carriers before this change
 * were the bounded `tasks.json.daily.*` (7-day) and `tasks.json.predelete.*`
 * (last-5) snapshots. Once both windows roll past a pruned task, its cost/token
 * and completion history is gone. This module adds a *local-first, append-only*
 * archive with an explicit retention/compaction policy and a read path that
 * pages older terminal records WITHOUT hydrating the live task store — so the
 * cost-comparison / history consumers keep working past the snapshot window.
 *
 * ## Layout
 *
 * The archive lives at `<dataDir>/task-archive/` as calendar-month JSONL
 * segments, one record per line:
 *
 *   <dataDir>/task-archive/YYYYMM.jsonl
 *
 * Each line is an {@link ArchivedTaskRecord}: `{ archivedAt, lastActivityMs,
 * task }`. `lastActivityMs` is captured at archive time from
 * {@link taskSnapshotRecencyMs} so paging never has to re-derive it from the
 * task's Date fields.
 *
 * Segmenting by month bounds compaction to whole-file deletes: a segment whose
 * newest record predates the retention horizon is removed in one `unlink`, no
 * rewrite. The current (partial) month is never age-deleted.
 *
 * ## Idempotency & durability
 *
 * Records are appended before the caller deletes them from the store, so a
 * terminal record is archived before it is pruned. A crash between the append
 * and the store delete can re-archive the same task on the next sweep; that is
 * tolerated because the read path and compaction both collapse duplicate task
 * ids keeping the newest `archivedAt`. Append writes each sweep's records in a
 * single `appendFile` call so a batch is not torn across lines.
 *
 * ## Corruption handling
 *
 * A malformed line is skipped (not thrown); an unreadable segment is skipped
 * with a warning. Degraded, partial history is always preferable to a read
 * that throws — the consumers are read-only telemetry.
 */

/** Directory name under the Kookr data dir that holds the archive segments. */
export const TASK_ARCHIVE_DIRNAME = 'task-archive';

/**
 * Records whose owning month segment is entirely older than this many days are
 * compacted away. Chosen well beyond the 7-day snapshot window so archived
 * history genuinely outlives the snapshots (issue #2765 acceptance).
 */
export const DEFAULT_TASK_ARCHIVE_RETENTION_DAYS = 90;

/** Default page size for {@link readArchivedTasks}. */
export const DEFAULT_ARCHIVE_PAGE_LIMIT = 50;

/** Hard ceiling on a single {@link readArchivedTasks} page. */
export const MAX_ARCHIVE_PAGE_LIMIT = 500;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SEGMENT_RE = /^(\d{6})\.jsonl$/;

export interface ArchiveTerminalTasksOptions {
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
}

export interface ArchiveTerminalTasksResult {
  /** Number of records appended. */
  archivedCount: number;
  /** Absolute path of the segment written, or undefined when nothing was archived. */
  segmentPath?: string;
}

export interface ReadArchivedTasksQuery {
  /** Only return records with `lastActivityMs < beforeMs` (exclusive). */
  beforeMs?: number;
  /** Continuation cursor from a prior page's {@link ReadArchivedTasksResult.nextCursor}. */
  cursor?: string;
  /** Max records to return. Clamped to [1, {@link MAX_ARCHIVE_PAGE_LIMIT}]. */
  limit?: number;
}

export interface ReadArchivedTasksResult {
  /** Page of records, newest-first (by `lastActivityMs`, then task id). */
  records: ArchivedTaskRecord[];
  /** Opaque cursor for the next (older) page; absent when the page is the last. */
  nextCursor?: string;
  /** Malformed lines in the segments this page needed (corruption telemetry). */
  skippedLines: number;
}

export interface CompactTaskArchiveOptions {
  /** Retention horizon in days. Defaults to {@link DEFAULT_TASK_ARCHIVE_RETENTION_DAYS}. */
  retentionDays?: number;
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
}

export interface CompactTaskArchiveResult {
  /** Segment file names deleted whole (entirely past the retention horizon). */
  removedSegments: string[];
  /** Segment file names rewritten in place to drop duplicate task ids. */
  compactedSegments: string[];
  /** Records dropped (aged-out segment records + collapsed duplicates). */
  removedRecords: number;
}

function segmentName(now: number): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}${m}.jsonl`;
}

/**
 * Append terminal task records to the current month's segment.
 *
 * Best-effort `mkdir -p` of the archive dir. All records for the call go out in
 * a single `appendFile` so a sweep's batch is never torn across a partial line.
 * Throws on write failure so the caller can abort a destructive prune before it
 * deletes an un-archived record.
 */
export async function archiveTerminalTasks(
  archiveDir: string,
  tasks: readonly Task[],
  opts: ArchiveTerminalTasksOptions = {},
): Promise<ArchiveTerminalTasksResult> {
  if (tasks.length === 0) return { archivedCount: 0 };
  const now = (opts.now ?? Date.now)();
  const archivedAt = new Date(now).toISOString();

  const lines = tasks.map((task) => {
    const record: ArchivedTaskRecord = {
      archivedAt,
      lastActivityMs: taskSnapshotRecencyMs(task),
      task,
    };
    return JSON.stringify(record);
  });

  await mkdir(archiveDir, { recursive: true });
  const segmentPath = join(archiveDir, segmentName(now));
  await appendFile(segmentPath, `${lines.join('\n')}\n`, 'utf-8');
  return { archivedCount: tasks.length, segmentPath };
}

/** List segment file names (YYYYMM.jsonl) present in the archive dir. */
async function listSegments(archiveDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(archiveDir);
  } catch {
    return [];
  }
  return entries.filter((e) => SEGMENT_RE.test(e));
}

/** Segment names carry the server's local month; a day covers a server that changed time zone. */
const TIME_ZONE_MARGIN_MS = MS_PER_DAY;

async function listSegmentsNewestFirst(archiveDir: string): Promise<string[]> {
  return (await listSegments(archiveDir)).sort().reverse();
}

/**
 * Newest-first total order: `lastActivityMs` desc, then task id desc as a
 * stable tiebreak so equal timestamps page deterministically.
 */
function compareNewestFirst(a: ArchiveIndexEntry, b: ArchiveIndexEntry): number {
  if (a.lastActivityMs !== b.lastActivityMs) return b.lastActivityMs - a.lastActivityMs;
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
}

function encodeCursor(record: ArchiveIndexEntry): string {
  return Buffer.from(`${record.lastActivityMs}:${record.id}`, 'utf-8').toString('base64url');
}

function decodeCursor(cursor: string): { lastActivityMs: number; taskId: string } | undefined {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf-8');
    const sep = decoded.indexOf(':');
    if (sep < 0) return undefined;
    const lastActivityMs = Number(decoded.slice(0, sep));
    const taskId = decoded.slice(sep + 1);
    if (!Number.isFinite(lastActivityMs) || taskId === '') return undefined;
    return { lastActivityMs, taskId };
  } catch {
    return undefined;
  }
}

/** True when `record` sorts strictly after the cursor position (i.e. is older). */
function isAfterCursor(record: ArchiveIndexEntry, cursor: { lastActivityMs: number; taskId: string }): boolean {
  if (record.lastActivityMs !== cursor.lastActivityMs) return record.lastActivityMs < cursor.lastActivityMs;
  return record.id < cursor.taskId;
}

/** An index entry together with the segment it was found in. */
interface LocatedEntry extends ArchiveIndexEntry {
  segment: ArchiveSegmentIndex;
}

function locate(segment: ArchiveSegmentIndex): LocatedEntry[] {
  return segment.entries.map((entry) => ({ ...entry, segment }));
}

/** Newest `archivedAt` copy of each task id; ties fall to the last-read copy (later segment). */
function newestById(entries: Iterable<LocatedEntry>): Map<string, LocatedEntry> {
  const latest = new Map<string, LocatedEntry>();
  for (const entry of entries) {
    const existing = latest.get(entry.id);
    if (!existing || entry.archivedAt >= existing.archivedAt) latest.set(entry.id, entry);
  }
  return latest;
}

/** True when a segment was compacted or deleted after its index was read. */
function wasReplaced(err: unknown): boolean {
  return err instanceof StaleSegmentError || (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Read the records of `entries`, in order, opening each segment once. */
async function readRecords(entries: readonly LocatedEntry[]): Promise<ArchivedTaskRecord[]> {
  const records = new Array<ArchivedTaskRecord | undefined>(entries.length);
  for (const segment of new Set(entries.map((entry) => entry.segment))) {
    try {
      const handle = await openIndexedSegment(segment);
      try {
        for (const [at, entry] of entries.entries()) {
          if (entry.segment !== segment) continue;
          records[at] = (await readIndexedRecord(handle, segment.path, entry)).record;
        }
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (wasReplaced(err)) throw err;
      console.warn(`[task-archive] skipping unreadable segment ${segment.path}:`, err);
    }
  }
  return records.filter((record) => record !== undefined);
}

const MAX_STALE_RETRIES = 3;

/** Run `read` again when a segment was compacted or deleted between its index and its records. */
async function retryWhenStale<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (err) {
      if (!wasReplaced(err) || attempt >= MAX_STALE_RETRIES) throw err;
    }
  }
}

/**
 * Page archived terminal records newest-first, by time and/or opaque cursor.
 *
 * Collapses duplicate task ids keeping the newest `archivedAt`, then applies the
 * `beforeMs` filter and `cursor` continuation over the total order. All of that
 * uses the segment indexes; only the records of the page are read. It never
 * touches the live task store, satisfying the "retrieve without hydrating the
 * active store" requirement.
 *
 * Segments are visited newest first. A task is archived after its last activity,
 * so nothing in a month file is more recent than the end of that month, and the
 * remaining files are not opened once the page is full of more recent tasks.
 */
export async function readArchivedTasks(
  archiveDir: string,
  query: ReadArchivedTasksQuery = {},
): Promise<ReadArchivedTasksResult> {
  const limit = clampLimit(query.limit);
  const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;

  return retryWhenStale(async () => {
    let latest = new Map<string, LocatedEntry>();
    let matching: LocatedEntry[] = [];
    let skippedLines = 0;
    for (const name of await listSegmentsNewestFirst(archiveDir)) {
      const newestPossibleMs = monthEndMs(name) + TIME_ZONE_MARGIN_MS;
      if (matching.length > limit && matching[limit].lastActivityMs > newestPossibleMs) break;

      const segment = await segmentIndex(join(archiveDir, name));
      if (!segment) continue;
      skippedLines += segment.skippedLines;
      // Older segment first, so a tie on `archivedAt` falls to the later one.
      latest = newestById([...locate(segment), ...latest.values()]);
      matching = [...latest.values()]
        .filter((r) => query.beforeMs === undefined || r.lastActivityMs < query.beforeMs)
        .filter((r) => !cursor || isAfterCursor(r, cursor))
        .sort(compareNewestFirst);
    }

    const page = matching.slice(0, limit);
    const hasMore = matching.length > limit;
    return {
      records: await readRecords(page),
      ...(hasMore && page.length > 0 ? { nextCursor: encodeCursor(page[page.length - 1]) } : {}),
      skippedLines,
    };
  });
}

/**
 * Newest archived copy of one task id; undefined when absent. Segments are named
 * after the month of archiving, so the newest one holding the id has the answer.
 */
export async function readArchivedTaskById(archiveDir: string, taskId: string): Promise<Task | undefined> {
  return retryWhenStale(async () => {
    for (const name of await listSegmentsNewestFirst(archiveDir)) {
      const segment = await segmentIndex(join(archiveDir, name));
      if (!segment) continue;
      const newest = newestById(locate(segment)).get(taskId);
      if (newest) return (await readRecords([newest]))[0]?.task;
    }
    return undefined;
  });
}

export interface ReadArchivedTasksSinceResult<T> {
  /** One projected entry per distinct task id (newest `archivedAt` copy), from the segments read. */
  entries: T[];
  /** Earliest `archivedAt` in the whole archive (from its oldest segment); null when the archive is empty. */
  oldestArchivedAt: string | null;
  /** Segment files read; at most the window's months plus the oldest one. */
  segmentsRead: number;
  /** Malformed lines skipped while reading. */
  skippedLines: number;
}

/**
 * Window-aware single pass over the archive (issue #4184), for consumers that
 * need every task created since `sinceMs`, not a page.
 *
 * A task is archived at or after its creation, so a task created after
 * `sinceMs` can only sit in a segment whose month is not earlier than
 * `sinceMs`'s month. Segment names use the server's local month; one extra
 * month of margin covers any time-zone shift. Older segments are skipped, except
 * the oldest one, which is read to report `oldestArchivedAt` (where retained
 * history starts); its records are returned too, the caller filters by
 * creation time. Each record is projected as it is read, so callers keep only
 * the fields they need instead of whole tasks.
 *
 * Cost: one streamed pass per segment read, holding one task at a time — about `ceil(days/30) + 2`
 * month files for a `days` window, never more than the retained archive.
 */
export async function readArchivedTasksSince<T>(
  archiveDir: string,
  sinceMs: number,
  project: (task: Task) => T,
): Promise<ReadArchivedTasksSinceResult<T>> {
  const segments = (await listSegments(archiveDir)).sort();
  if (segments.length === 0) return { entries: [], oldestArchivedAt: null, segmentsRead: 0, skippedLines: 0 };
  const margin = new Date(sinceMs);
  margin.setDate(1);
  margin.setMonth(margin.getMonth() - 1);
  const firstSegment = segmentName(margin.getTime());
  const toRead = segments.filter((s, i) => i === 0 || s >= firstSegment);

  const latestById = new Map<string, { archivedAt: string; entry: T }>();
  let oldestArchivedAt: string | null = null;
  let skippedLines = 0;
  for (const segment of toRead) {
    skippedLines += await forEachArchivedRecord(join(archiveDir, segment), (record) => {
      if (segment === segments[0] && (oldestArchivedAt === null || record.archivedAt < oldestArchivedAt)) {
        oldestArchivedAt = record.archivedAt;
      }
      const existing = latestById.get(record.task.id);
      if (!existing || record.archivedAt >= existing.archivedAt) {
        latestById.set(record.task.id, { archivedAt: record.archivedAt, entry: project(record.task) });
      }
    });
  }
  return {
    entries: Array.from(latestById.values(), (v) => v.entry),
    oldestArchivedAt,
    segmentsRead: toRead.length,
    skippedLines,
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_ARCHIVE_PAGE_LIMIT;
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > MAX_ARCHIVE_PAGE_LIMIT) return MAX_ARCHIVE_PAGE_LIMIT;
  return floored;
}

/**
 * Apply the retention/compaction policy:
 *  - delete whole segments whose month ends before the retention horizon;
 *  - rewrite any surviving segment that carries duplicate task ids so physical
 *    duplicates (from crash re-archive) do not accumulate unbounded.
 *
 * Idempotent: on an already-compact archive it removes nothing and rewrites
 * nothing. Best-effort per segment — one failing segment never aborts the rest.
 */
export async function compactTaskArchive(
  archiveDir: string,
  opts: CompactTaskArchiveOptions = {},
): Promise<CompactTaskArchiveResult> {
  const now = (opts.now ?? Date.now)();
  const retentionDays = opts.retentionDays ?? DEFAULT_TASK_ARCHIVE_RETENTION_DAYS;
  const horizonMs = now - retentionDays * MS_PER_DAY;
  const currentSegment = segmentName(now);

  const result: CompactTaskArchiveResult = {
    removedSegments: [],
    compactedSegments: [],
    removedRecords: 0,
  };

  for (const segment of await listSegments(archiveDir)) {
    const path = join(archiveDir, segment);

    // Whole-segment age delete: a month whose FIRST day starts on or after the
    // horizon is retained. The current month is never age-deleted. We age by
    // the end of the segment's month so a segment is only dropped once every
    // record it could hold is guaranteed past the horizon.
    if (segment !== currentSegment && monthEndMs(segment) < horizonMs) {
      const index = await segmentIndex(path);
      try {
        await unlink(path);
        forgetSegmentIndex(path);
        result.removedSegments.push(segment);
        result.removedRecords += index?.entries.length ?? 0;
      } catch (err) {
        console.warn(`[task-archive] failed to remove aged segment ${path}:`, err);
      }
      continue;
    }

    // Duplicate compaction: rewrite in place only when a segment actually
    // carries more than one line per task id.
    const known = await segmentIndex(path);
    if (!known || newestById(locate(known)).size === known.entries.length) continue;
    // What is left out of the rewrite is gone for good, so read the file again first.
    const index = await freshSegmentIndex(path);
    if (!index) continue;
    const newest = newestById(locate(index));
    if (newest.size === index.entries.length) continue;

    try {
      if (!(await rewriteSegment(index, [...newest.values()]))) continue;
      result.compactedSegments.push(segment);
      result.removedRecords += index.entries.length - newest.size;
    } catch (err) {
      console.warn(`[task-archive] failed to compact segment ${path}:`, err);
    }
  }

  return result;
}

/** Epoch-ms of the first instant AFTER the segment's calendar month. */
function monthEndMs(segment: string): number {
  const match = SEGMENT_RE.exec(segment);
  if (!match) return Number.POSITIVE_INFINITY; // unknown shape — never age-delete
  const stamp = match[1];
  const year = Number(stamp.slice(0, 4));
  const month = Number(stamp.slice(4, 6)); // 1-12
  // Date rolls month 12 → next January automatically via month index (0-based).
  return new Date(year, month, 1).getTime();
}

/**
 * Atomically replace a segment with the given entries (temp file + rename),
 * copying their lines as they are. Returns false, leaving the segment alone,
 * when it changed since it was indexed; the next sweep compacts it. That check does
 * not lock out writers: records are archived by the same sweep, before this runs.
 */
async function rewriteSegment(index: ArchiveSegmentIndex, entries: readonly ArchiveIndexEntry[]): Promise<boolean> {
  const tmp = `${index.path}.tmp-${process.pid}-${Date.now()}`;
  const source = await openIndexedSegment(index);
  try {
    const target = await open(tmp, 'w');
    try {
      for (const entry of entries) {
        const { line } = await readIndexedRecord(source, index.path, entry);
        await target.appendFile(Buffer.concat([line, Buffer.from('\n')]));
      }
    } finally {
      await target.close();
    }
    const { ino, size, mtimeMs } = await stat(index.path);
    if (ino !== index.ino || size !== index.size || mtimeMs !== index.mtimeMs) {
      await unlink(tmp);
      return false;
    }
    await rename(tmp, index.path);
    forgetSegmentIndex(index.path);
    return true;
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  } finally {
    await source.close();
  }
}

/** Best-effort archived-record count across all segments (diagnostics/tests). */
export async function countArchivedTasks(archiveDir: string): Promise<number> {
  let total = 0;
  for (const segment of await listSegments(archiveDir)) {
    total += (await segmentIndex(join(archiveDir, segment)))?.entries.length ?? 0;
  }
  return total;
}
