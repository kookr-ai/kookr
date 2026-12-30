/**
 * Local-first durable store for noisy anomaly-detector quarantine overrides
 * (`detector-quarantine.json` in `kookrDir`).
 *
 * When a `GuardedEventsStore` is wired, every TTL change and manual Restore
 * also records an idempotent `policy` `GuardedEvent` server-side (separate
 * JSON file write) using the same idempotency keys as the dashboard client so
 * retries never duplicate Audit Log rows.
 *
 * Follows Kookr's standard JSON store posture: promise-chain serialized writes,
 * atomic owner-only writes (`0o600`), read-never-touches-disk, quarantine on
 * first save after damaged read, and refuse-to-overwrite after unreadable read.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../core/persistence-utils.js';
import {
  isSafeObjectKey,
  isValidQuarantineTtlDays,
  SAFE_DETECTOR_TYPE_PATTERN,
  type QuarantineEntry,
  type QuarantineTtlDays,
} from '../shared/contracts/detector-quarantine.js';
import type { GuardedEvent } from '../shared/contracts/guarded-event.js';
import type { GuardedEventsStore } from './guarded-events-store.js';

export const DETECTOR_QUARANTINE_FILE = 'detector-quarantine.json';
const DAY_MS = 24 * 60 * 60 * 1000;

export const defaultDetectorQuarantinePath = (kookrDir: string): string =>
  join(kookrDir, DETECTOR_QUARANTINE_FILE);

export interface QuarantineSeedSnapshot {
  fireRate: number;
  fires: number;
  checks: number;
  shadowedAtIso?: string;
}

export type MutateQuarantineResult =
  | { ok: true; entry: QuarantineEntry; event: GuardedEvent | null; duplicate: boolean }
  | { ok: false; reason: 'not_found' | 'invalid_detector' };

export interface DetectorQuarantineStore {
  list(): Record<string, QuarantineEntry>;
  get(detectorType: string): QuarantineEntry | undefined;
  setTtl(
    detectorType: string,
    ttlDays: QuarantineTtlDays,
    seed?: QuarantineSeedSnapshot,
  ): Promise<MutateQuarantineResult>;
  restore(
    detectorType: string,
    seed?: QuarantineSeedSnapshot,
  ): Promise<MutateQuarantineResult>;
}

/** `unreadable`: failed for a reason other than ENOENT. `damaged`: unusable JSON or non-object container. */
type LoadState = 'ok' | 'damaged' | 'unreadable';

function formatDetectorLabel(detectorType: string): string {
  return detectorType.replace(/[_-]+/g, ' ').trim() || detectorType;
}

function sanitizeEntry(key: string, raw: unknown): QuarantineEntry | null {
  if (!isSafeObjectKey(key) || !SAFE_DETECTOR_TYPE_PATTERN.test(key)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Partial<QuarantineEntry>;
  if (
    typeof entry.detectorType !== 'string'
    || entry.detectorType !== key
    || !SAFE_DETECTOR_TYPE_PATTERN.test(entry.detectorType)
    || typeof entry.fireRate !== 'number' || !Number.isFinite(entry.fireRate) || entry.fireRate < 0
    || typeof entry.fires !== 'number' || !Number.isFinite(entry.fires) || entry.fires < 0
    || typeof entry.checks !== 'number' || !Number.isFinite(entry.checks) || entry.checks < 0
    || typeof entry.shadowedAtIso !== 'string' || Number.isNaN(Date.parse(entry.shadowedAtIso))
    || typeof entry.expiresAtIso !== 'string' || Number.isNaN(Date.parse(entry.expiresAtIso))
    || !isValidQuarantineTtlDays(entry.ttlDays)
  ) {
    return null;
  }
  return {
    detectorType: entry.detectorType,
    fireRate: entry.fireRate,
    fires: Math.floor(entry.fires),
    checks: Math.floor(entry.checks),
    shadowedAtIso: entry.shadowedAtIso,
    expiresAtIso: entry.expiresAtIso,
    ttlDays: entry.ttlDays,
    ...(typeof entry.restoredAtIso === 'string' && !Number.isNaN(Date.parse(entry.restoredAtIso))
      ? { restoredAtIso: entry.restoredAtIso }
      : {}),
  };
}

function readEntries(
  filePath: string,
  warn: (message: string) => void,
): { entries: Record<string, QuarantineEntry>; state: LoadState } {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: {}, state: 'ok' };
    warn(`could not read ${filePath}`);
    return { entries: {}, state: 'unreadable' };
  }
  try {
    const data = JSON.parse(raw) as { entries?: unknown };
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
      warn(`${filePath} has no entries map; starting empty`);
      return { entries: {}, state: 'damaged' };
    }
    const entries: Record<string, QuarantineEntry> = {};
    for (const [key, value] of Object.entries(data.entries as Record<string, unknown>)) {
      const clean = sanitizeEntry(key, value);
      if (!clean) continue;
      entries[key] = clean;
    }
    return { entries, state: 'ok' };
  } catch {
    warn(`${filePath} is damaged; starting with no quarantine entries`);
    return { entries: {}, state: 'damaged' };
  }
}

function cloneEntries(entries: Readonly<Record<string, QuarantineEntry>>): Record<string, QuarantineEntry> {
  const out: Record<string, QuarantineEntry> = {};
  for (const [key, entry] of Object.entries(entries)) {
    out[key] = { ...entry };
  }
  return out;
}

function buildSeedEntry(
  detectorType: string,
  seed: QuarantineSeedSnapshot,
  ttlDays: QuarantineTtlDays,
  nowMs: number,
): QuarantineEntry {
  const shadowedMs = seed.shadowedAtIso && !Number.isNaN(Date.parse(seed.shadowedAtIso))
    ? Date.parse(seed.shadowedAtIso)
    : nowMs;
  const candidateExpiryMs = shadowedMs + ttlDays * DAY_MS;
  const expiresMs = candidateExpiryMs > nowMs ? candidateExpiryMs : nowMs + ttlDays * DAY_MS;
  return {
    detectorType,
    fireRate: seed.fireRate,
    fires: Math.max(0, Math.floor(seed.fires)),
    checks: Math.max(0, Math.floor(seed.checks)),
    shadowedAtIso: new Date(shadowedMs).toISOString(),
    expiresAtIso: new Date(expiresMs).toISOString(),
    ttlDays,
  };
}

export function createDetectorQuarantineStore(options: {
  filePath: string;
  guardedEvents?: GuardedEventsStore;
  now?: () => number;
  warn?: (message: string) => void;
}): DetectorQuarantineStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(`[detector-quarantine] ${message}`));
  const loaded = readEntries(options.filePath, warn);
  let entries = loaded.entries;
  let state: LoadState = loaded.state;
  let chain: Promise<unknown> = Promise.resolve();

  const refresh = (): void => {
    if (state === 'ok') return;
    const again = readEntries(options.filePath, warn);
    if (again.state === 'unreadable') {
      throw new Error(`detector quarantine file ${options.filePath} cannot be read; not saving over it`);
    }
    entries = again.entries;
    state = again.state;
  };

  const save = async (next: Record<string, QuarantineEntry>): Promise<void> => {
    if (state === 'damaged') {
      const copy = await quarantineCorruptJsonFile(options.filePath);
      state = 'ok';
      warn(`${options.filePath} was damaged; moved it to ${copy} before saving`);
    }
    mkdirSync(dirname(options.filePath), { recursive: true });
    await atomicWriteFile(options.filePath, JSON.stringify({ version: 1, entries: next }), { mode: 0o600 });
    entries = next;
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    list: () => cloneEntries(entries),

    get(detectorType) {
      if (!isSafeObjectKey(detectorType) || !Object.hasOwn(entries, detectorType)) return undefined;
      const entry = entries[detectorType];
      return entry ? { ...entry } : undefined;
    },

    setTtl: (detectorType, ttlDays, seed) => serial(async () => {
      if (!isSafeObjectKey(detectorType) || !SAFE_DETECTOR_TYPE_PATTERN.test(detectorType)) {
        return { ok: false, reason: 'invalid_detector' } as const;
      }
      refresh();
      const nowMs = now();
      const existing = Object.hasOwn(entries, detectorType) ? entries[detectorType] : undefined;
      let updated: QuarantineEntry;
      if (existing) {
        const shadowedMs = Date.parse(existing.shadowedAtIso);
        const baseMs = Number.isFinite(shadowedMs) ? shadowedMs : nowMs;
        const candidateExpiryMs = baseMs + ttlDays * DAY_MS;
        const expiresMs = candidateExpiryMs > nowMs ? candidateExpiryMs : nowMs + ttlDays * DAY_MS;
        updated = {
          ...existing,
          ttlDays,
          expiresAtIso: new Date(expiresMs).toISOString(),
        };
      } else if (seed) {
        updated = buildSeedEntry(detectorType, seed, ttlDays, nowMs);
      } else {
        return { ok: false, reason: 'not_found' } as const;
      }

      const next = { ...entries, [detectorType]: updated };
      await save(next);

      let event: GuardedEvent | null = null;
      let duplicate = false;
      if (options.guardedEvents) {
        const label = formatDetectorLabel(detectorType);
        const appended = await options.guardedEvents.append({
          idempotencyKey: `detector:ttl:${detectorType}:${updated.shadowedAtIso}:${ttlDays}d`,
          source: 'policy',
          actor: 'operator',
          state: 'committed',
          summary: `Set ${label} quarantine TTL to ${ttlDays}d`,
          nowMs,
          details: { detectorType, ttlDays },
        });
        event = appended.event;
        duplicate = appended.duplicate;
      }

      return { ok: true, entry: { ...updated }, event, duplicate } as const;
    }),

    restore: (detectorType, seed) => serial(async () => {
      if (!isSafeObjectKey(detectorType) || !SAFE_DETECTOR_TYPE_PATTERN.test(detectorType)) {
        return { ok: false, reason: 'invalid_detector' } as const;
      }
      refresh();
      const nowMs = now();
      const ownExisting = Object.hasOwn(entries, detectorType) ? entries[detectorType] : undefined;
      const existing = ownExisting ?? (seed ? buildSeedEntry(detectorType, seed, 7, nowMs) : undefined);
      if (!existing) {
        return { ok: false, reason: 'not_found' } as const;
      }

      const updated: QuarantineEntry = {
        ...existing,
        restoredAtIso: new Date(nowMs).toISOString(),
      };
      const next = { ...entries, [detectorType]: updated };
      await save(next);

      let event: GuardedEvent | null = null;
      let duplicate = false;
      if (options.guardedEvents) {
        const label = formatDetectorLabel(detectorType);
        const pct = (updated.fireRate * 100).toFixed(1);
        const appended = await options.guardedEvents.append({
          idempotencyKey: `detector:restore:${detectorType}:${updated.shadowedAtIso}`,
          source: 'policy',
          actor: 'operator',
          state: 'committed',
          summary: `Restored quarantined detector ${label} (${pct}% fire rate)`,
          nowMs,
          details: {
            detectorType,
            fires: updated.fires,
            checks: updated.checks,
            ttlDays: updated.ttlDays,
          },
        });
        event = appended.event;
        duplicate = appended.duplicate;
      }

      return { ok: true, entry: { ...updated }, event, duplicate } as const;
    }),
  };
}
