/**
 * Local-first durable store for the canonical `GuardedEvent` audit log
 * (`guarded-events.json` in `kookrDir`, capped at {@link MAX_GUARDED_EVENTS}).
 *
 * Follows the same crash-safe persistence posture as Lucy's standing orders:
 * writes are serialized through a promise chain, written atomically with
 * owner-only permissions (`0o600`), and never touch the disk on read. The
 * first save after a damaged read quarantines the bad file aside
 * (`<file>.corrupt-<time>`) instead of overwriting it; any unreadable file
 * (`EISDIR`, `EACCES`, etc.) refuses writes until it becomes readable again.
 *
 * Secret-looking tokens are redacted from `summary` and string `details`
 * values before persistence.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../core/persistence-utils.js';
import {
  appendGuardedEventIdempotent,
  type CreateGuardedEventInput,
  type GuardedEvent,
  type GuardedEventSource,
  type GuardedEventState,
} from '../shared/contracts/guarded-event.js';
import { scrubIncidentText } from '../shared/contracts/runtime-breakers.js';

export const GUARDED_EVENTS_FILE = 'guarded-events.json';
export const MAX_GUARDED_EVENTS = 200;
export const MAX_GUARDED_SUMMARY_CHARS = 500;
export const MAX_GUARDED_ACTOR_CHARS = 64;
export const MAX_GUARDED_KEY_CHARS = 200;

export const defaultGuardedEventsPath = (kookrDir: string): string => join(kookrDir, GUARDED_EVENTS_FILE);

const VALID_SOURCES: ReadonlySet<GuardedEventSource> = new Set(['policy', 'breaker', 'lucy', 'pr']);
const VALID_STATES: ReadonlySet<GuardedEventState> = new Set(['pending', 'held', 'committed', 'cancelled', 'failed']);

const ALLOWED_TRANSITIONS: Readonly<Record<GuardedEventState, ReadonlySet<GuardedEventState>>> = {
  pending: new Set(['pending', 'held', 'committed', 'cancelled', 'failed']),
  held: new Set(['held', 'pending', 'committed', 'cancelled', 'failed']),
  committed: new Set(['committed']),
  cancelled: new Set(['cancelled']),
  failed: new Set(['failed']),
};

export interface AppendGuardedEventInput extends CreateGuardedEventInput {
  /** Optional caller-generated event ID preserved on first write so optimistic UI links stay aligned. */
  eventId?: string;
  /** Optional caller-generated audit reference preserved alongside `eventId`. */
  auditRef?: string;
  /** Optional ISO creation timestamp preserved alongside `eventId`. */
  createdAt?: string;
}

export interface PatchGuardedEventInput {
  state?: GuardedEventState;
  summary?: string;
  commitAt?: string;
  reversibleUntil?: string;
}

export type UpdateGuardedEventResult =
  | { ok: true; event: GuardedEvent }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'invalid_transition'; currentState: GuardedEventState };

export interface GuardedEventsFilter {
  source?: GuardedEventSource | 'all';
  audit?: string | null;
}

export interface GuardedEventsStore {
  list(filter?: GuardedEventsFilter): GuardedEvent[];
  findByIdOrKey(idOrKey: string): GuardedEvent | undefined;
  append(input: AppendGuardedEventInput): Promise<{ event: GuardedEvent; duplicate: boolean }>;
  update(idOrKey: string, patch: PatchGuardedEventInput): Promise<UpdateGuardedEventResult>;
}

/** `unreadable`: the read failed for a reason other than ENOENT. `damaged`: unusable JSON or invalid container shape. */
type LoadState = 'ok' | 'damaged' | 'unreadable';

function sanitizeDetails(
  details: CreateGuardedEventInput['details'],
): Readonly<Record<string, string | number | boolean | null>> | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (count >= 32) break;
    if (typeof value === 'string') {
      out[key] = scrubIncidentText(value).slice(0, 500);
      count += 1;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      count += 1;
    } else if (typeof value === 'boolean' || value === null) {
      out[key] = value;
      count += 1;
    }
  }
  return out;
}

function sanitizeEvent(raw: unknown): GuardedEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Partial<GuardedEvent>;
  if (
    typeof entry.eventId !== 'string' || !entry.eventId
    || typeof entry.idempotencyKey !== 'string' || !entry.idempotencyKey
    || typeof entry.source !== 'string' || !VALID_SOURCES.has(entry.source as GuardedEventSource)
    || typeof entry.state !== 'string' || !VALID_STATES.has(entry.state as GuardedEventState)
    || typeof entry.summary !== 'string'
    || typeof entry.auditRef !== 'string' || !entry.auditRef
    || typeof entry.createdAt !== 'string' || !entry.createdAt
  ) {
    return null;
  }
  const actor = typeof entry.actor === 'string' && entry.actor.trim()
    ? scrubIncidentText(entry.actor).replace(/\s+/g, ' ').trim().slice(0, MAX_GUARDED_ACTOR_CHARS)
    : 'operator';
  const summary = scrubIncidentText(entry.summary).replace(/\s+/g, ' ').trim().slice(0, MAX_GUARDED_SUMMARY_CHARS);
  if (!summary) return null;
  const details = sanitizeDetails(entry.details);
  return {
    eventId: entry.eventId,
    idempotencyKey: entry.idempotencyKey,
    source: entry.source as GuardedEventSource,
    actor,
    state: entry.state as GuardedEventState,
    auditRef: entry.auditRef,
    summary,
    createdAt: entry.createdAt,
    ...(typeof entry.commitAt === 'string' ? { commitAt: entry.commitAt } : {}),
    ...(typeof entry.reversibleUntil === 'string' ? { reversibleUntil: entry.reversibleUntil } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function readEvents(filePath: string, warn: (message: string) => void): { events: GuardedEvent[]; state: LoadState } {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], state: 'ok' };
    warn(`could not read ${filePath}`);
    return { events: [], state: 'unreadable' };
  }
  try {
    const data = JSON.parse(raw) as { events?: unknown };
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.events)) {
      warn(`${filePath} has no list of guarded events; starting empty`);
      return { events: [], state: 'damaged' };
    }
    // Invalid individual rows are dropped without quarantining an otherwise parseable container.
    const seenKeys = new Set<string>();
    const events: GuardedEvent[] = [];
    for (const item of data.events) {
      const clean = sanitizeEvent(item);
      if (!clean || seenKeys.has(clean.idempotencyKey)) continue;
      seenKeys.add(clean.idempotencyKey);
      events.push(clean);
      if (events.length >= MAX_GUARDED_EVENTS) break;
    }
    return { events, state: 'ok' };
  } catch {
    warn(`${filePath} is damaged; starting with no guarded events`);
    return { events: [], state: 'damaged' };
  }
}

function cloneEvent(event: GuardedEvent): GuardedEvent {
  return {
    ...event,
    ...(event.details !== undefined ? { details: { ...event.details } } : {}),
  };
}

export function createGuardedEventsStore(options: {
  filePath: string;
  now?: () => number;
  warn?: (message: string) => void;
}): GuardedEventsStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(`[guarded-events] ${message}`));
  const loaded = readEvents(options.filePath, warn);
  let events = loaded.events;
  let state: LoadState = loaded.state;
  let chain: Promise<unknown> = Promise.resolve();

  const refresh = (): void => {
    if (state === 'ok') return;
    const again = readEvents(options.filePath, warn);
    if (again.state === 'unreadable') {
      throw new Error(`guarded events file ${options.filePath} cannot be read; not saving over it`);
    }
    events = again.events;
    state = again.state;
  };

  const save = async (next: GuardedEvent[]): Promise<void> => {
    if (state === 'damaged') {
      const copy = await quarantineCorruptJsonFile(options.filePath);
      state = 'ok';
      warn(`${options.filePath} was damaged; moved it to ${copy} before saving`);
    }
    mkdirSync(dirname(options.filePath), { recursive: true });
    await atomicWriteFile(options.filePath, JSON.stringify({ version: 1, events: next }), { mode: 0o600 });
    events = next;
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    list(filter) {
      const source = filter?.source;
      const audit = filter?.audit?.trim().toLowerCase() ?? '';
      return events
        .filter((entry) => {
          if (source && source !== 'all' && entry.source !== source) return false;
          if (
            audit
            && !entry.auditRef.toLowerCase().includes(audit)
            && !entry.eventId.toLowerCase().includes(audit)
            && !entry.idempotencyKey.toLowerCase().includes(audit)
          ) {
            return false;
          }
          return true;
        })
        .map(cloneEvent);
    },

    findByIdOrKey(idOrKey) {
      const found = events.find((entry) => entry.eventId === idOrKey || entry.idempotencyKey === idOrKey);
      return found ? cloneEvent(found) : undefined;
    },

    append: (input) => serial(async () => {
      refresh();
      const normalizedDetails = sanitizeDetails(input.details);
      const cleanSummary = scrubIncidentText(input.summary).replace(/\s+/g, ' ').trim().slice(0, MAX_GUARDED_SUMMARY_CHARS);
      const cleanActor = input.actor !== undefined
        ? scrubIncidentText(input.actor).replace(/\s+/g, ' ').trim().slice(0, MAX_GUARDED_ACTOR_CHARS) || 'operator'
        : 'operator';
      const nowMs = input.nowMs ?? now();
      const appended = appendGuardedEventIdempotent(
        events,
        {
          idempotencyKey: input.idempotencyKey,
          source: input.source,
          actor: cleanActor,
          state: input.state,
          summary: cleanSummary,
          commitAt: input.commitAt,
          reversibleUntil: input.reversibleUntil,
          details: normalizedDetails,
          nowMs,
        },
        MAX_GUARDED_EVENTS,
      );
      if (appended.duplicate) {
        return { event: cloneEvent(appended.event), duplicate: true };
      }

      const persistedEvent: GuardedEvent = {
        ...appended.event,
        ...(input.eventId ? { eventId: input.eventId } : {}),
        ...(input.auditRef ? { auditRef: input.auditRef } : {}),
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      };
      const next = [persistedEvent, ...events].slice(0, MAX_GUARDED_EVENTS);
      await save(next);
      return { event: cloneEvent(persistedEvent), duplicate: false };
    }),

    update: (idOrKey, patch) => serial(async () => {
      refresh();
      const index = events.findIndex((entry) => entry.eventId === idOrKey || entry.idempotencyKey === idOrKey);
      if (index === -1) return { ok: false, reason: 'not_found' } as const;
      const current = events[index]!;
      const nextState = patch.state ?? current.state;
      if (!ALLOWED_TRANSITIONS[current.state].has(nextState)) {
        return { ok: false, reason: 'invalid_transition', currentState: current.state } as const;
      }
      const nextSummary = patch.summary !== undefined
        ? scrubIncidentText(patch.summary).replace(/\s+/g, ' ').trim().slice(0, MAX_GUARDED_SUMMARY_CHARS)
        : current.summary;
      const updated: GuardedEvent = {
        ...current,
        state: nextState,
        summary: nextSummary || current.summary,
        ...(patch.commitAt !== undefined ? { commitAt: patch.commitAt } : {}),
        ...(patch.reversibleUntil !== undefined ? { reversibleUntil: patch.reversibleUntil } : {}),
      };
      const next = events.slice();
      next[index] = updated;
      await save(next);
      return { ok: true, event: cloneEvent(updated) } as const;
    }),
  };
}
