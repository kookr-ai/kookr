import { createReadStream } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';

import { normalizeAgentType } from '../../core/agent-types.js';
import type { Task } from '../../core/tasks.js';

/**
 * Reading one month file of the task archive without loading it whole.
 *
 * A month file can hold hundreds of megabytes. Parsing one into memory took the
 * server past 2 GB and blocked it for seconds, so records are read one line at a
 * time, and {@link segmentIndex} remembers where each record sits. Paging, lookup
 * by id and compaction decide from the index and then read only the records they
 * return.
 */

/** One archived terminal task plus the metadata paging needs. */
export interface ArchivedTaskRecord {
  /** ISO timestamp the record was archived at. */
  archivedAt: string;
  /** Epoch-ms of the task's last activity — the stable paging key. */
  lastActivityMs: number;
  /** The archived terminal task. */
  task: Task;
}

/** Parse and validate one JSONL line; returns undefined for malformed input. */
export function parseRecordLine(line: string): ArchivedTaskRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const r = parsed as Partial<ArchivedTaskRecord>;
  if (
    typeof r.archivedAt !== 'string'
    || typeof r.lastActivityMs !== 'number'
    || !Number.isFinite(r.lastActivityMs)
    || !r.task
    || typeof r.task !== 'object'
    || typeof (r.task as Task).id !== 'string'
  ) {
    return undefined;
  }
  try {
    return {
      archivedAt: r.archivedAt,
      lastActivityMs: r.lastActivityMs,
      task: reviveTask(r.task as Task, r.lastActivityMs),
    };
  } catch {
    return undefined; // a task too malformed to revive, such as a null session
  }
}

/** Coerce a persisted date value to a VALID Date, falling back on garbage/missing input. */
function coerceDate(value: unknown, fallbackMs: number): Date {
  const d = new Date(value as string | number | Date);
  return Number.isFinite(d.getTime()) ? d : new Date(fallbackMs);
}

/** Parse an OPTIONAL date; drop it (undefined) when absent or unparseable. */
function coerceOptionalDate(value: unknown): Date | undefined {
  if (value === undefined || value === null) return undefined;
  const d = new Date(value as string | number | Date);
  return Number.isFinite(d.getTime()) ? d : undefined;
}

/**
 * Restore Date objects on a parsed task (mirrors `loadTasks` in
 * task-persistence.ts) so archived records satisfy the {@link Task} contract
 * the same way the snapshot union does.
 *
 * Every Date field is coerced to a VALID Date so a schema-drifted / truncated
 * record can never yield an `Invalid Date`. That matters because downstream
 * consumers call `.toISOString()` on task dates (e.g. `projectTerminalReceipt`
 * on `finishedAt ?? terminatedAt ?? updatedAt`), which throws on an invalid
 * Date — one bad record would otherwise 500 the whole archive read page,
 * defeating the module's corruption-tolerance contract. Required dates fall
 * back to the record's `lastActivityMs`; optional dates (finishedAt/
 * terminatedAt) are dropped when absent or unparseable so the receipt's
 * coalesce lands on a valid Date. `sessions` is normalized to an array so the
 * route's `task.sessions.map(...)` never throws either.
 */
function reviveTask(task: Task, fallbackMs: number): Task {
  const fallback = Number.isFinite(fallbackMs) ? fallbackMs : 0;
  task.agentType = normalizeAgentType(task.agentType);
  task.createdAt = coerceDate(task.createdAt, fallback);
  task.updatedAt = coerceDate(task.updatedAt, fallback);
  task.finishedAt = coerceOptionalDate(task.finishedAt);
  task.terminatedAt = coerceOptionalDate(task.terminatedAt);
  task.sessions = Array.isArray(task.sessions) ? task.sessions : [];
  for (const session of task.sessions) {
    session.agentType = normalizeAgentType(session.agentType);
    session.createdAt = coerceDate(session.createdAt, fallback);
  }
  return task;
}

const NEWLINE = 0x0a;

/** Where one valid record sits in its segment, and what paging needs to order it. */
export interface ArchiveIndexEntry {
  id: string;
  archivedAt: string;
  lastActivityMs: number;
  /** Byte range of the record's line, without the newline. */
  offset: number;
  length: number;
}

export interface ArchiveSegmentIndex {
  path: string;
  /** Valid records in file order, duplicates included. */
  entries: ArchiveIndexEntry[];
  /** Malformed lines, which have no entry. */
  skippedLines: number;
  /** Identity of the file the offsets belong to. */
  ino: number;
  mtimeMs: number;
  /** Bytes covered by the entries. */
  size: number;
}

/**
 * Call `onLine` for every non-blank line from byte `start` to `end` (exclusive).
 * Each chunk is a separate file read, so the event loop runs in between.
 */
async function scanLines(
  path: string,
  start: number,
  end: number,
  onLine: (line: string, offset: number, length: number) => void,
): Promise<void> {
  if (end <= start) return;
  let parts: Buffer[] = [];
  let partsLength = 0;
  let lineStart = start;
  const flush = (): void => {
    const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength)).toString('utf-8');
    if (line.trim() !== '') onLine(line, lineStart, partsLength);
  };
  for await (const chunk of createReadStream(path, { start, end: end - 1 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, from)) {
      parts.push(chunk.subarray(from, at));
      partsLength += at - from;
      flush();
      lineStart += partsLength + 1;
      parts = [];
      partsLength = 0;
      from = at + 1;
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
      partsLength += chunk.length - from;
    }
  }
  if (partsLength > 0) flush();
}

/**
 * Visit every valid record of a segment, holding one at a time. Returns the
 * number of malformed lines. An unreadable segment is skipped with a warning.
 */
export async function forEachArchivedRecord(
  path: string,
  visit: (record: ArchivedTaskRecord) => void,
): Promise<number> {
  let skippedLines = 0;
  try {
    const { size } = await stat(path);
    await scanLines(path, 0, size, (line) => {
      const record = parseRecordLine(line);
      if (record) visit(record);
      else skippedLines += 1;
    });
  } catch (err) {
    console.warn(`[task-archive] skipping unreadable segment ${path}:`, err);
  }
  return skippedLines;
}

const indexes = new Map<string, Promise<ArchiveSegmentIndex>>();

/** Drop what is remembered about a segment, for callers that delete or replace it. */
export function forgetSegmentIndex(path: string): void {
  indexes.delete(path);
}

/**
 * The index of a segment, built on first use. Segments are append-only, so when
 * the file has grown and its last known record is still in place, just the new
 * lines are read; any other change rebuilds the index. Returns null, with a
 * warning, when the segment cannot be read.
 *
 * Good enough for reads, not for replacing the file: an outside edit that
 * reuses the exact bytes of a superseded duplicate goes unnoticed. Likewise,
 * if a line before the last one is rewritten in place at the exact same byte
 * length (for example, repairing a malformed line) and the file then grows,
 * the remembered index is extended and the new record stays hidden until the
 * index is rebuilt (for example, on restart). Use `freshSegmentIndex` before a
 * rewrite.
 */
export async function segmentIndex(path: string): Promise<ArchiveSegmentIndex | null> {
  // Chained on the previous build, so concurrent callers share one scan.
  const previous = indexes.get(path);
  const next = (previous ?? Promise.resolve(null)).catch(() => null).then((known) => refreshIndex(path, known));
  indexes.set(path, next);
  try {
    const index = await next;
    // Finding the old index stale drops the entry this build belongs in.
    if (!indexes.has(path)) indexes.set(path, next);
    return index;
  } catch (err) {
    if (indexes.get(path) === next) indexes.delete(path);
    console.warn(`[task-archive] skipping unreadable segment ${path}:`, err);
    return null;
  }
}

/** The index of a segment read again from its first byte, trusting nothing remembered. */
export function freshSegmentIndex(path: string): Promise<ArchiveSegmentIndex | null> {
  forgetSegmentIndex(path);
  return segmentIndex(path);
}

async function refreshIndex(path: string, known: ArchiveSegmentIndex | null): Promise<ArchiveSegmentIndex> {
  const { ino, size, mtimeMs } = await stat(path);
  const sameFile = known !== null && known.ino === ino;
  if (sameFile && known.size === size && known.mtimeMs === mtimeMs) return known;

  const base = sameFile && size > known.size && await wasOnlyAppendedTo(known) ? known : null;
  const added: ArchiveIndexEntry[] = [];
  let skippedLines = base?.skippedLines ?? 0;
  await scanLines(path, base?.size ?? 0, size, (line, offset, length) => {
    const record = parseRecordLine(line);
    if (!record) {
      skippedLines += 1;
      return;
    }
    added.push({
      id: record.task.id, archivedAt: record.archivedAt, lastActivityMs: record.lastActivityMs, offset, length,
    });
  });
  return { path, entries: base ? [...base.entries, ...added] : added, skippedLines, ino, mtimeMs, size };
}

/** Thrown when a segment no longer holds what its index says. The index is dropped. */
export class StaleSegmentError extends Error {
  constructor(path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = 'StaleSegmentError';
    forgetSegmentIndex(path);
  }
}

/** Open a segment for reads at the offsets of `index`. The caller closes it. */
export async function openIndexedSegment(index: ArchiveSegmentIndex): Promise<FileHandle> {
  const handle = await open(index.path, 'r');
  const { ino, size } = await handle.stat();
  if (ino === index.ino && size >= index.size) return handle;
  await handle.close();
  throw new StaleSegmentError(index.path, 'the file was replaced');
}

/**
 * Read one entry: the parsed record and its raw line, without the newline. The
 * bytes must still hold that record: a file overwritten in place keeps its inode,
 * so its identity alone does not prove the offsets are right.
 */
export async function readIndexedRecord(
  handle: FileHandle,
  path: string,
  entry: ArchiveIndexEntry,
): Promise<{ record: ArchivedTaskRecord; line: Buffer }> {
  const line = Buffer.alloc(entry.length);
  let filled = 0;
  while (filled < entry.length) {
    const { bytesRead } = await handle.read(line, filled, entry.length - filled, entry.offset + filled);
    if (bytesRead === 0) throw new StaleSegmentError(path, `the file ended inside record ${entry.id}`);
    filled += bytesRead;
  }
  const record = parseRecordLine(line.toString('utf-8'));
  if (record?.task.id !== entry.id || record.archivedAt !== entry.archivedAt
    || record.lastActivityMs !== entry.lastActivityMs) {
    throw new StaleSegmentError(path, `record ${entry.id} is no longer at its offset`);
  }
  return { record, line };
}

/**
 * True when the file's last known record is still in place, right before the
 * bytes the file gained. A last line that was malformed cannot be checked this
 * way, so it counts as changed.
 */
async function wasOnlyAppendedTo(index: ArchiveSegmentIndex): Promise<boolean> {
  const last = index.entries.at(-1);
  if (!last || last.offset + last.length + 1 !== index.size) return false;
  let handle: FileHandle | undefined;
  try {
    handle = await openIndexedSegment(index);
    await readIndexedRecord(handle, index.path, last);
    return true;
  } catch (err) {
    if (err instanceof StaleSegmentError) return false;
    throw err;
  } finally {
    await handle?.close();
  }
}
