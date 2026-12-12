/**
 * Files of the monthly review (issue #4316, slice M4): the review records
 * under `reviews/` and Contract B's pause flag, all in the reports directory.
 * Every write is atomic (temp file, fsync, rename), so M3 never reads half a
 * pause flag and a crash never leaves half a record.
 */

import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWriteFile } from '../persistence-utils.js';
import { wisdomPauseFile, wisdomReviewsDir } from './paths.js';
import { WISDOM_REVIEW_RECORD_SCHEMA, type WisdomReviewRecord } from './record.js';

const RECORD_FILE = /^(\d{4}-\d{2})\.json$/;

export const WISDOM_PAUSE_SCHEMA = 1;
export const WISDOM_PAUSE_REASON = 'two reviews skipped';

/** Contract B: present while new entries are paused. */
export interface WisdomPauseFlag {
  schema: typeof WISDOM_PAUSE_SCHEMA;
  since: string;
  reason: string;
}

export interface ReviewRecordListing {
  records: WisdomReviewRecord[];
  /** Files under `reviews/` that could not be read as a record, with why. */
  problems: Array<{ file: string; detail: string }>;
}

function isRecord(v: unknown): v is WisdomReviewRecord {
  const r = v as Partial<WisdomReviewRecord> | null;
  return !!r && typeof r === 'object' && r.schema === WISDOM_REVIEW_RECORD_SCHEMA && typeof r.month === 'string'
    && typeof r.state === 'string' && Array.isArray(r.items) && typeof r.finishToken === 'string' && !!r.telegram;
}

/** Every review record, oldest month first. Never throws for a missing directory or a damaged file. */
export async function readReviewRecords(reportsDir: string): Promise<ReviewRecordListing> {
  const dir = wisdomReviewsDir(reportsDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { records: [], problems: [] };
  }
  const records: WisdomReviewRecord[] = [];
  const problems: ReviewRecordListing['problems'] = [];
  for (const name of names.filter((n) => RECORD_FILE.test(n)).sort()) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as unknown;
      if (isRecord(parsed) && `${parsed.month}.json` === name) records.push(parsed);
      else problems.push({ file: name, detail: 'not a review record of this schema' });
    } catch (err) {
      problems.push({ file: name, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return { records, problems };
}

export async function writeReviewRecord(reportsDir: string, record: WisdomReviewRecord): Promise<void> {
  const dir = wisdomReviewsDir(reportsDir);
  await mkdir(dir, { recursive: true });
  await atomicWriteFile(join(dir, `${record.month}.json`), `${JSON.stringify(record, null, 2)}\n`);
}

export const WISDOM_START_ATTEMPT_FILE = 'review-start.json';

/**
 * The last time a monthly review was asked to start, and how it went. Kept so
 * a failed scheduled start (the store refused, no server, a refused request)
 * reaches the operator in the weekly digest instead of only an agent's summary.
 */
export interface WisdomStartAttempt {
  at: string;
  /** The month the start was for. */
  month: string;
  /** `started`, `already_exists`, `review_open`, `nothing_to_review`, `store_error`, or `failed` (the server was not reached or refused). */
  status: string;
  error?: string;
  /** For `review_open`: the older month whose review was still open and blocked this month's start. */
  blockedBy?: string;
}

export async function writeStartAttempt(reportsDir: string, attempt: WisdomStartAttempt): Promise<void> {
  await mkdir(reportsDir, { recursive: true });
  await atomicWriteFile(join(reportsDir, WISDOM_START_ATTEMPT_FILE), `${JSON.stringify(attempt, null, 2)}\n`);
}

export async function readStartAttempt(reportsDir: string): Promise<WisdomStartAttempt | null> {
  try {
    const a = JSON.parse(await readFile(join(reportsDir, WISDOM_START_ATTEMPT_FILE), 'utf8')) as Partial<WisdomStartAttempt>;
    if (typeof a.at !== 'string' || typeof a.month !== 'string' || typeof a.status !== 'string') return null;
    return { at: a.at, month: a.month, status: a.status, ...(typeof a.error === 'string' ? { error: a.error } : {}), ...(typeof a.blockedBy === 'string' ? { blockedBy: a.blockedBy } : {}) };
  } catch {
    return null;
  }
}

/** The pause flag, `null` when absent, `'unreadable'` when present but damaged (still counts as paused). */
export async function readPauseFlag(reportsDir: string): Promise<WisdomPauseFlag | 'unreadable' | null> {
  let text: string;
  try {
    text = await readFile(wisdomPauseFile(reportsDir), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable';
  }
  try {
    const flag = JSON.parse(text) as Partial<WisdomPauseFlag>;
    return flag && typeof flag.since === 'string' ? { schema: WISDOM_PAUSE_SCHEMA, since: flag.since, reason: String(flag.reason ?? '') } : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/** Write the pause flag, unless one is already there (its `since` is kept). Returns true when it wrote one. */
export async function ensurePauseFlag(reportsDir: string, now: Date): Promise<boolean> {
  if ((await readPauseFlag(reportsDir)) !== null) return false;
  await mkdir(reportsDir, { recursive: true });
  const flag: WisdomPauseFlag = { schema: WISDOM_PAUSE_SCHEMA, since: now.toISOString(), reason: WISDOM_PAUSE_REASON };
  await atomicWriteFile(wisdomPauseFile(reportsDir), `${JSON.stringify(flag, null, 2)}\n`);
  return true;
}

/** Remove the pause flag. Returns true when there was one. */
export async function clearPauseFlag(reportsDir: string): Promise<boolean> {
  try {
    await unlink(wisdomPauseFile(reportsDir));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}
