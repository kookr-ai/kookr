import { create } from 'zustand';
import {
  appendGuardedEventIdempotent,
  type CreateGuardedEventInput,
  type GuardedEvent,
  type GuardedEventSource,
  type GuardedEventState,
} from '../../shared/contracts/guarded-event.js';

const STORAGE_KEY = 'kookr:guarded-events:v1';
const MAX_GUARDED_EVENTS = 200;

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

export interface GuardedEventsStoreState {
  events: GuardedEvent[];
  /** Append idempotently; duplicate keys return the existing event untouched. */
  recordEvent: (input: CreateGuardedEventInput) => { event: GuardedEvent; duplicate: boolean };
  /** Transition an existing event's state by eventId or idempotencyKey. */
  updateEventState: (idOrKey: string, state: GuardedEventState, patch?: Partial<Pick<GuardedEvent, 'summary' | 'commitAt' | 'reversibleUntil'>>) => void;
  /** Filter helper for `System > Audit Log` (`?source=&audit=`). */
  queryEvents: (filter?: { source?: GuardedEventSource | 'all'; auditRef?: string | null }) => GuardedEvent[];
  /** Reset in-memory and persisted events (used by tests and explicit clear). */
  clearEvents: () => void;
}

export const useGuardedEventsStore = create<GuardedEventsStoreState>((set, get) => ({
  events: loadPersistedEvents(),

  recordEvent(input) {
    const current = get().events;
    const { event, events, duplicate } = appendGuardedEventIdempotent(current, input, MAX_GUARDED_EVENTS);
    if (!duplicate) {
      persistEvents(events);
      set({ events });
    }
    return { event, duplicate };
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
    persistEvents([]);
    set({ events: [] });
  },
}));
