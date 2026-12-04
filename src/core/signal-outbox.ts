/**
 * Durable client-side signal outbox for agent → daemon signals (issue #1541).
 *
 * Agents run `kookr signal <verb>`. Delivery is fire-and-forget against the
 * local daemon; when the daemon is restarting / unreachable the signal used to
 * time out and leave the agent wedged in `finishedAwaitingAck` with a burned
 * final turn. The outbox write-behinds every signal **before** the HTTP POST
 * so a transient failure still exits 0 (durably queued). A background drain
 * (server-side service + opportunistic CLI retry) flushes the spool when the
 * daemon is reachable again. Server-side dedup is by `signalId`.
 *
 * Spool path is user-scoped (`~/.kookr/playbook-state/signal-outbox/`), same
 * trust boundary as the lesson-write spool (#1519).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { withSpoolLock } from './lesson-write-spool.js';
import { atomicWriteFile } from './persistence-utils.js';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { AgentSignalKind } from '../shared/contracts/agent-signal.js';
import { isAgentSignalKind } from '../shared/contracts/agent-signal.js';

export const SIGNAL_OUTBOX_SCHEMA = 'signal-outbox.v1' as const;
export const SIGNAL_OUTBOX_DIR_REL = join('playbook-state', 'signal-outbox');
export const SIGNAL_OUTBOX_PENDING_FILE = 'pending.jsonl';

/** Hard cap on pending entries so a long daemon outage cannot grow unbounded. */
export const DEFAULT_SIGNAL_OUTBOX_MAX_ENTRIES = 200;

/** Drop entries older than this (default 48h). */
export const DEFAULT_SIGNAL_OUTBOX_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export interface SignalOutboxEntry {
  schemaVersion: typeof SIGNAL_OUTBOX_SCHEMA;
  /** Client-generated idempotency key; server dedups on this. */
  signalId: string;
  taskId: string;
  kind: AgentSignalKind;
  note?: string;
  /** ISO timestamp the entry was first enqueued. */
  createdAt: string;
  /**
   * Session/generation identity of the task as it existed when this entry was
   * enqueued (issue #3066): the session id (`tmuxSession`) that raised it. Both
   * producers stamp it — the delivered-completion sweep from the task's live
   * session, and the `kookr signal` CLI from `KOOKR_AGENT_ID` — so a stale entry
   * that survives a crash/restart can be fenced: on drain, a `completion_ready`
   * entry whose `boundSessionId` no longer matches the task's current live
   * session belongs to a *prior* generation of that task and must NOT terminalize
   * the new live session (the 2026-09-08 `outbox_drained` incident). Absent only
   * when no session id was available at enqueue (e.g. a `--task-id` signal from a
   * plain shell); such entries are unfenced, preserving existing behavior.
   */
  boundSessionId?: string;
  /** Preferred base URL captured at enqueue time (may be stale). */
  baseUrl?: string;
  lastError?: string;
  attemptCount?: number;
}

export interface AppendSignalResult {
  appended: boolean;
  reason: 'appended' | 'duplicate';
  signalId: string;
  path: string;
  /** Entries dropped by the size/age bound during this append. */
  pruned: number;
}

export type DeliverSignalResult =
  | { outcome: 'delivered' }
  | { outcome: 'permanent_fail'; error?: string }
  | { outcome: 'transient_fail'; error?: string };

export type DeliverSignalFn = (entry: SignalOutboxEntry) => Promise<DeliverSignalResult>;

export interface DrainSignalResult {
  attempted: number;
  delivered: number;
  permanentFailed: number;
  transientFailed: number;
  remaining: number;
  deliveredIds: string[];
  failedIds: string[];
}

export function defaultSignalOutboxDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.KOOKR_SIGNAL_OUTBOX_DIR?.trim();
  if (override) return override;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  return join(home, '.kookr', SIGNAL_OUTBOX_DIR_REL);
}

export function signalOutboxPendingPath(spoolDir: string): string {
  return join(spoolDir, SIGNAL_OUTBOX_PENDING_FILE);
}

export function newSignalId(): string {
  return randomUUID();
}

export function buildSignalOutboxEntry(input: {
  signalId?: string;
  taskId: string;
  kind: AgentSignalKind;
  note?: string;
  createdAt?: string;
  boundSessionId?: string;
  baseUrl?: string;
  lastError?: string;
  attemptCount?: number;
}): SignalOutboxEntry {
  const taskId = input.taskId.trim();
  if (!taskId) throw new Error('taskId is required');
  if (!isAgentSignalKind(input.kind)) throw new Error(`unknown signal kind: ${String(input.kind)}`);
  const note = input.note?.trim();
  const boundSessionId = input.boundSessionId?.trim();
  return {
    schemaVersion: SIGNAL_OUTBOX_SCHEMA,
    signalId: input.signalId?.trim() || newSignalId(),
    taskId,
    kind: input.kind,
    ...(note ? { note } : {}),
    createdAt: input.createdAt ?? new Date().toISOString(),
    ...(boundSessionId ? { boundSessionId } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.lastError ? { lastError: input.lastError.slice(0, 500) } : {}),
    ...(typeof input.attemptCount === 'number' ? { attemptCount: input.attemptCount } : {}),
  };
}

function isValidEntry(parsed: Partial<SignalOutboxEntry>): parsed is SignalOutboxEntry {
  return (
    parsed.schemaVersion === SIGNAL_OUTBOX_SCHEMA
    && typeof parsed.signalId === 'string'
    && parsed.signalId.length > 0
    && typeof parsed.taskId === 'string'
    && parsed.taskId.length > 0
    && isAgentSignalKind(parsed.kind)
    && typeof parsed.createdAt === 'string'
  );
}

/** Read and parse the pending outbox; malformed lines are skipped. */
export async function readPendingSignals(spoolDir: string): Promise<SignalOutboxEntry[]> {
  const path = signalOutboxPendingPath(spoolDir);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw err;
  }
  const byId = new Map<string, SignalOutboxEntry>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<SignalOutboxEntry>;
      if (isValidEntry(parsed)) {
        byId.set(parsed.signalId, {
          schemaVersion: SIGNAL_OUTBOX_SCHEMA,
          signalId: parsed.signalId,
          taskId: parsed.taskId,
          kind: parsed.kind,
          createdAt: parsed.createdAt,
          ...(typeof parsed.note === 'string' && parsed.note ? { note: parsed.note } : {}),
          ...(typeof parsed.boundSessionId === 'string' && parsed.boundSessionId
            ? { boundSessionId: parsed.boundSessionId }
            : {}),
          ...(typeof parsed.baseUrl === 'string' && parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
          ...(typeof parsed.lastError === 'string' ? { lastError: parsed.lastError } : {}),
          ...(typeof parsed.attemptCount === 'number' ? { attemptCount: parsed.attemptCount } : {}),
        });
      }
    } catch {
      // tolerate corrupt lines
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Apply size + age bounds. Oldest entries are dropped first when over the
 * max-entry cap. Returns the kept list and how many were pruned.
 */
export function boundSignalOutbox(
  entries: readonly SignalOutboxEntry[],
  opts: {
    now?: Date;
    maxEntries?: number;
    maxAgeMs?: number;
  } = {},
): { kept: SignalOutboxEntry[]; pruned: number } {
  const nowMs = (opts.now ?? new Date()).getTime();
  const maxEntries = opts.maxEntries ?? DEFAULT_SIGNAL_OUTBOX_MAX_ENTRIES;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_SIGNAL_OUTBOX_MAX_AGE_MS;

  const fresh = entries.filter((e) => {
    const created = Date.parse(e.createdAt);
    if (!Number.isFinite(created)) return false;
    return nowMs - created <= maxAgeMs;
  });
  const ageDropped = entries.length - fresh.length;

  let kept = fresh;
  let sizeDropped = 0;
  if (kept.length > maxEntries) {
    // Drop oldest first (fresh is already sorted oldest→newest by callers, but
    // re-sort defensively).
    const sorted = [...kept].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    sizeDropped = sorted.length - maxEntries;
    kept = sorted.slice(sizeDropped);
  }

  return { kept, pruned: ageDropped + sizeDropped };
}

async function rewritePending(spoolDir: string, entries: SignalOutboxEntry[]): Promise<void> {
  await mkdir(spoolDir, { recursive: true });
  const body = entries.length === 0
    ? ''
    : `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  // atomicWriteFile: unique temp → fsync → rename.
  await atomicWriteFile(signalOutboxPendingPath(spoolDir), body);
}

const MUTATION_LOCK_DIR = 'mutation.lock';
const MUTATION_LOCK_WAIT_MS = 5_000;

/**
 * Run one read-modify-write of `pending.jsonl` under the spool's mutation
 * lock. The CLI (`kookr signal`) and the server both write this file, so every
 * writer must hold the lock from its read to its rename; otherwise a write
 * based on an older read silently drops entries appended in between.
 * Never hold it across a network call.
 */
async function withPendingLock<T>(spoolDir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(spoolDir, { recursive: true });
  return withSpoolLock(
    join(spoolDir, MUTATION_LOCK_DIR),
    MUTATION_LOCK_WAIT_MS,
    'signal outbox mutation lock remained busy',
    fn,
  );
}

/**
 * Write back the result of processing `seenIds` (the drain's raw read) without
 * losing concurrent changes: re-read the current file, keep entries the drain
 * never saw, replace seen ones with their `retained` version, and drop the
 * rest. Iterating the current file means an entry removed meanwhile is not
 * resurrected. Returns the number of entries left pending.
 */
async function mergePendingAfterDrain(
  spoolDir: string,
  seenIds: ReadonlySet<string>,
  retained: ReadonlyMap<string, SignalOutboxEntry>,
): Promise<number> {
  return withPendingLock(spoolDir, async () => {
    const current = await readPendingSignals(spoolDir);
    const merged = current.flatMap((entry) => {
      if (!seenIds.has(entry.signalId)) return [entry];
      const kept = retained.get(entry.signalId);
      return kept ? [kept] : [];
    });
    if (merged.length !== current.length || retained.size > 0) {
      await rewritePending(spoolDir, merged);
    }
    return merged.length;
  });
}

/**
 * Append a signal to the durable outbox. Duplicate signalIds are skipped so a
 * concurrent/retry write never double-queues the same signal. Bounds are
 * enforced on every append.
 */
export async function appendSignalOutbox(
  spoolDir: string,
  entry: SignalOutboxEntry,
  opts: {
    now?: Date;
    maxEntries?: number;
    maxAgeMs?: number;
  } = {},
): Promise<AppendSignalResult> {
  const path = signalOutboxPendingPath(spoolDir);
  return withPendingLock(spoolDir, async () => {
    const existing = await readPendingSignals(spoolDir);
    if (existing.some((e) => e.signalId === entry.signalId)) {
      return { appended: false, reason: 'duplicate', signalId: entry.signalId, path, pruned: 0 };
    }
    const { kept, pruned } = boundSignalOutbox([...existing, entry], opts);
    // If the brand-new entry was itself pruned (spool at cap with equal age
    // edge-cases), force-keep it by dropping one more oldest non-self entry.
    if (!kept.some((e) => e.signalId === entry.signalId)) {
      const withoutSelf = boundSignalOutbox(existing, {
        ...opts,
        maxEntries: Math.max(0, (opts.maxEntries ?? DEFAULT_SIGNAL_OUTBOX_MAX_ENTRIES) - 1),
      }).kept;
      await rewritePending(spoolDir, [...withoutSelf, entry]);
      return {
        appended: true,
        reason: 'appended',
        signalId: entry.signalId,
        path,
        pruned: pruned + 1,
      };
    }
    await rewritePending(spoolDir, kept);
    return { appended: true, reason: 'appended', signalId: entry.signalId, path, pruned };
  });
}

/**
 * Remove a delivered (or permanently-failed) entry by signalId. No-op when
 * absent. Returns true when an entry was removed.
 */
export async function removeSignalOutboxEntry(
  spoolDir: string,
  signalId: string,
): Promise<boolean> {
  return withPendingLock(spoolDir, async () => {
    const pending = await readPendingSignals(spoolDir);
    const next = pending.filter((e) => e.signalId !== signalId);
    if (next.length === pending.length) return false;
    await rewritePending(spoolDir, next);
    return true;
  });
}

/**
 * Drain the outbox by delivering each pending entry via `deliver`.
 * Successfully delivered and permanent failures are removed; transient
 * failures stay for a later drain.
 */
export async function drainSignalOutbox(opts: {
  spoolDir: string;
  deliver: DeliverSignalFn;
  now?: Date;
  maxEntries?: number;
  maxAgeMs?: number;
}): Promise<DrainSignalResult> {
  const raw = await readPendingSignals(opts.spoolDir);
  const { kept: pending } = boundSignalOutbox(raw, {
    now: opts.now,
    maxEntries: opts.maxEntries,
    maxAgeMs: opts.maxAgeMs,
  });
  const seenIds = new Set(raw.map((e) => e.signalId));
  // Persist bound result when age/size dropped anything even before deliver,
  // merged with whatever was appended since the read.
  if (pending.length !== raw.length) {
    await mergePendingAfterDrain(opts.spoolDir, seenIds, new Map(pending.map((e) => [e.signalId, e])));
  }

  if (pending.length === 0) {
    return {
      attempted: 0,
      delivered: 0,
      permanentFailed: 0,
      transientFailed: 0,
      remaining: 0,
      deliveredIds: [],
      failedIds: [],
    };
  }

  const remaining: SignalOutboxEntry[] = [];
  const deliveredIds: string[] = [];
  const failedIds: string[] = [];
  let delivered = 0;
  let permanentFailed = 0;
  let transientFailed = 0;

  for (const entry of pending) {
    let result: DeliverSignalResult;
    try {
      result = await opts.deliver(entry);
    } catch (err) {
      result = {
        outcome: 'transient_fail',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.outcome === 'delivered') {
      delivered += 1;
      deliveredIds.push(entry.signalId);
      continue;
    }
    if (result.outcome === 'permanent_fail') {
      permanentFailed += 1;
      failedIds.push(entry.signalId);
      continue;
    }
    transientFailed += 1;
    failedIds.push(entry.signalId);
    remaining.push({
      ...entry,
      attemptCount: (entry.attemptCount ?? 0) + 1,
      lastError: result.error?.slice(0, 500) ?? entry.lastError,
    });
  }

  // Deliveries are awaited above without the lock, so entries may have been
  // appended (or removed) meanwhile: merge into the current file rather than
  // overwriting it with this drain's stale view.
  const remainingCount = await mergePendingAfterDrain(
    opts.spoolDir,
    seenIds,
    new Map(remaining.map((e) => [e.signalId, e])),
  );

  return {
    attempted: pending.length,
    delivered,
    permanentFailed,
    transientFailed,
    remaining: remainingCount,
    deliveredIds,
    failedIds,
  };
}
