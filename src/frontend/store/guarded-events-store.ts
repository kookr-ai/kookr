import { create } from 'zustand';
import {
  appendGuardedEventIdempotent,
  type CreateGuardedEventInput,
  type GuardedEvent,
  type GuardedEventSource,
  type GuardedEventState,
} from '../../shared/contracts/guarded-event.js';
import { ApiError } from '../api/client.js';
import { createAuditEvent, listAuditEvents, patchAuditEvent } from '../api/persistence.js';

const STORAGE_KEY = 'kookr:guarded-events:v1';
const MAX_GUARDED_EVENTS = 200;

const TERMINAL_STATES: ReadonlySet<GuardedEventState> = new Set(['committed', 'cancelled', 'failed']);
const pendingCreates = new Map<string, Promise<void>>();
let hydrateRequestSeq = 0;

export type GuardedEventsHydrationStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

function isUnavailableErrorBody(body: unknown): boolean {
  return (
    typeof body === 'object'
    && body !== null
    && (body as { error?: unknown }).error === 'audit_events_unavailable'
  );
}

function classifyHydrationError(err: unknown): {
  status: 'error' | 'unavailable';
  message: string;
} {
  if (err instanceof ApiError) {
    if (
      err.status === 501
      || err.status === 503
      || (err.status === 404 && isUnavailableErrorBody(err.body))
    ) {
      return {
        status: 'unavailable',
        message: `Audit store unavailable (${err.message})`,
      };
    }
    return { status: 'error', message: err.message };
  }
  return {
    status: 'error',
    message: err instanceof Error ? err.message : 'Failed to load audit events.',
  };
}

function loadPersistedEvents(): GuardedEvent[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is GuardedEvent => (
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as GuardedEvent).eventId === 'string' &&
        typeof (entry as GuardedEvent).idempotencyKey === 'string' &&
        typeof (entry as GuardedEvent).source === 'string' &&
        typeof (entry as GuardedEvent).state === 'string' &&
        typeof (entry as GuardedEvent).summary === 'string'
      ))
      .slice(0, MAX_GUARDED_EVENTS);
  } catch {
    return [];
  }
}

function persistEvents(events: readonly GuardedEvent[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(events.slice(0, MAX_GUARDED_EVENTS)));
  } catch {
    // Ignore storage quota / privacy-mode failures cleanly.
  }
}

function sortEventsNewestFirst(events: GuardedEvent[]): GuardedEvent[] {
  return [...events].sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    const safeA = Number.isFinite(ta) ? ta : 0;
    const safeB = Number.isFinite(tb) ? tb : 0;
    return tb === ta ? b.eventId.localeCompare(a.eventId) : safeB - safeA;
  });
}

function mergeEvents(local: readonly GuardedEvent[], remote: readonly GuardedEvent[]): GuardedEvent[] {
  const byKey = new Map<string, GuardedEvent>();
  for (const entry of remote) {
    byKey.set(entry.idempotencyKey, entry);
  }
  for (const entry of local) {
    const serverEntry = byKey.get(entry.idempotencyKey);
    if (!serverEntry) {
      byKey.set(entry.idempotencyKey, entry);
      continue;
    }
    // Never regress a local terminal state back to held/pending during a stale hydrate.
    if (TERMINAL_STATES.has(entry.state) && !TERMINAL_STATES.has(serverEntry.state)) {
      byKey.set(entry.idempotencyKey, entry);
    }
  }
  return sortEventsNewestFirst(Array.from(byKey.values())).slice(0, MAX_GUARDED_EVENTS);
}

function canWriteRemote(): boolean {
  return typeof window !== 'undefined' && typeof fetch === 'function';
}

export interface GuardedEventsStoreState {
  events: GuardedEvent[];
  /** Status of the most recent `GET /api/audit-events` hydration request. */
  hydrationStatus: GuardedEventsHydrationStatus;
  /** Human-readable error message when `hydrationStatus` is `'error'` or `'unavailable'`. */
  hydrationError: string | null;
  /** Append idempotently; duplicate keys return the existing event untouched. */
  recordEvent: (
    input: CreateGuardedEventInput,
    options?: { skipRemote?: boolean },
  ) => { event: GuardedEvent; duplicate: boolean };
  /** Merge a server-returned GuardedEvent locally without echoing another POST back. */
  upsertServerEvent: (event: GuardedEvent) => void;
  /** Hydrate from `GET /api/audit-events`, preserving offline local entries without duplicating keys. */
  hydrateFromServer: () => Promise<void>;
  /** Transition an existing event's state by eventId or idempotencyKey. */
  updateEventState: (
    idOrKey: string,
    state: GuardedEventState,
    patch?: Partial<Pick<GuardedEvent, 'summary' | 'commitAt' | 'reversibleUntil'>>,
  ) => void;
  /** Filter helper for `System > Audit Log` (`?source=&audit=`). */
  queryEvents: (filter?: { source?: GuardedEventSource | 'all'; auditRef?: string | null }) => GuardedEvent[];
  /** Reset in-memory and persisted events (used by tests and explicit clear). */
  clearEvents: () => void;
}

export const useGuardedEventsStore = create<GuardedEventsStoreState>((set, get) => ({
  events: loadPersistedEvents(),
  hydrationStatus: 'idle',
  hydrationError: null,

  recordEvent(input, options) {
    const current = get().events;
    const { event, events, duplicate } = appendGuardedEventIdempotent(current, input, MAX_GUARDED_EVENTS);
    if (!duplicate) {
      persistEvents(events);
      set({ events });

      if (!options?.skipRemote && canWriteRemote()) {
        try {
          const write = createAuditEvent({
            idempotencyKey: event.idempotencyKey,
            source: event.source,
            actor: event.actor,
            state: event.state,
            summary: event.summary,
            commitAt: event.commitAt,
            reversibleUntil: event.reversibleUntil,
            details: event.details,
            eventId: event.eventId,
            auditRef: event.auditRef,
            createdAt: event.createdAt,
          })
            .then((res) => {
              if (res.ok && res.body?.event) {
                get().upsertServerEvent(res.body.event);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              pendingCreates.delete(event.eventId);
              pendingCreates.delete(event.idempotencyKey);
            });
          pendingCreates.set(event.eventId, write);
          pendingCreates.set(event.idempotencyKey, write);
        } catch {
          // Offline / stripped test host: keep local optimistic entry cleanly.
        }
      }
    }
    return { event, duplicate };
  },

  upsertServerEvent(event) {
    const current = get().events;
    const merged = mergeEvents(current, [event]);
    persistEvents(merged);
    set({ events: merged });
  },

  async hydrateFromServer() {
    if (!canWriteRemote()) return;
    const requestSeq = ++hydrateRequestSeq;
    set({ hydrationStatus: 'loading', hydrationError: null });
    try {
      const result = await listAuditEvents();
      if (requestSeq !== hydrateRequestSeq) return;
      if (!result || typeof result !== 'object' || !Array.isArray(result.events)) {
        const explicitlyUnavailable = Boolean(
          result
          && typeof result === 'object'
          && (result as { available?: unknown }).available === false,
        );
        set({
          hydrationStatus: explicitlyUnavailable ? 'unavailable' : 'error',
          hydrationError: explicitlyUnavailable
            ? 'Audit store is unavailable.'
            : 'Unexpected response format from /api/audit-events.',
        });
        return;
      }
      const merged = mergeEvents(get().events, result.events);
      persistEvents(merged);
      set({ events: merged, hydrationStatus: 'ready', hydrationError: null });
    } catch (err) {
      if (requestSeq !== hydrateRequestSeq) return;
      // Offline / unconfigured server: preserve localStorage cache cleanly while surfacing failure state.
      const { status, message } = classifyHydrationError(err);
      set({ hydrationStatus: status, hydrationError: message });
    }
  },

  updateEventState(idOrKey, state, patch) {
    const current = get().events;
    let changed = false;
    const next = current.map((entry) => {
      if (entry.eventId !== idOrKey && entry.idempotencyKey !== idOrKey) return entry;
      changed = true;
      return {
        ...entry,
        state,
        ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch?.commitAt !== undefined ? { commitAt: patch.commitAt } : {}),
        ...(patch?.reversibleUntil !== undefined ? { reversibleUntil: patch.reversibleUntil } : {}),
      };
    });
    if (changed) {
      persistEvents(next);
      set({ events: next });

      if (canWriteRemote()) {
        try {
          const waitForCreate = pendingCreates.get(idOrKey);
          const sendPatch = () => patchAuditEvent(idOrKey, {
            state,
            ...(patch?.summary !== undefined ? { summary: patch.summary } : {}),
            ...(patch?.commitAt !== undefined ? { commitAt: patch.commitAt } : {}),
            ...(patch?.reversibleUntil !== undefined ? { reversibleUntil: patch.reversibleUntil } : {}),
          })
            .then((res) => {
              if (res.ok && res.body?.event) {
                get().upsertServerEvent(res.body.event);
              }
            })
            .catch(() => undefined);
          void (waitForCreate ? waitForCreate.then(sendPatch, sendPatch) : sendPatch());
        } catch {
          // Offline / stripped test host: keep local transition cleanly.
        }
      }
    }
  },

  queryEvents(filter) {
    const source = filter?.source;
    const auditRef = filter?.auditRef?.trim().toLowerCase() || '';
    return get().events.filter((entry) => {
      if (source && source !== 'all' && entry.source !== source) return false;
      if (auditRef && !entry.auditRef.toLowerCase().includes(auditRef) && !entry.eventId.toLowerCase().includes(auditRef)) {
        return false;
      }
      return true;
    });
  },

  clearEvents() {
    hydrateRequestSeq += 1;
    pendingCreates.clear();
    persistEvents([]);
    set({ events: [], hydrationStatus: 'idle', hydrationError: null });
  },
}));
