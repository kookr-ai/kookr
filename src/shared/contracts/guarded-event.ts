/**
 * Canonical GuardedEvent contract shared across Wave 2 (I-07, I-09, I-10) and
 * Wave 3 (I-06 Canonical Audit Log).
 *
 * Every policy mutation, verification sign-off, hallucination flag, batch
 * blast-radius confirmation, and guarded 5s cancel/PR action writes a
 * GuardedEvent keyed by a unique `idempotencyKey`. Duplicate keys return the
 * stored event without re-executing the side effect.
 */

export type GuardedEventSource = 'policy' | 'breaker' | 'lucy' | 'pr';

export type GuardedEventState = 'pending' | 'held' | 'committed' | 'cancelled' | 'failed';

export interface GuardedEvent {
  /** Time-ordered UUIDv7 identifier. */
  eventId: string;
  /** Caller-supplied uniqueness key preventing duplicate side effects. */
  idempotencyKey: string;
  /** Originating surface / subsystem for `?source=` audit filtering. */
  source: GuardedEventSource;
  /** Human-readable actor (e.g. "operator", "lucy", "breaker"). */
  actor: string;
  /** Lifecycle state of the guarded action. */
  state: GuardedEventState;
  /** Short deterministic audit reference (e.g. "audit-a91c"). */
  auditRef: string;
  /** Concise single-line human summary for Audit Log display. */
  summary: string;
  /** Optional ISO timestamp when the event was created. */
  createdAt: string;
  /** Optional ISO timestamp when a held action will commit. */
  commitAt?: string;
  /** Optional ISO timestamp until which an Undo / Cancel control stays valid. */
  reversibleUntil?: string;
  /** Optional structured metadata (no secrets/tokens). */
  details?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface CreateGuardedEventInput {
  idempotencyKey: string;
  source: GuardedEventSource;
  actor?: string;
  state?: GuardedEventState;
  summary: string;
  commitAt?: string;
  reversibleUntil?: string;
  details?: Readonly<Record<string, string | number | boolean | null>>;
  nowMs?: number;
}

/**
 * Generate a monotonic-friendly RFC 9562 UUIDv7 string using Web Crypto when
 * available, falling back to Math.random only in stripped non-crypto hosts.
 */
export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // Variant RFC 4122 (10xx)
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Derive a short stable audit reference suffix from an eventId or key. */
export function formatAuditRef(eventId: string): string {
  const clean = eventId.replace(/-/g, '');
  return `audit-${clean.slice(-6)}`;
}

/** Construct a normalized GuardedEvent record. */
export function createGuardedEvent(input: CreateGuardedEventInput): GuardedEvent {
  const nowMs = input.nowMs ?? Date.now();
  const eventId = generateUuidV7(nowMs);
  return {
    eventId,
    idempotencyKey: input.idempotencyKey,
    source: input.source,
    actor: input.actor ?? 'operator',
    state: input.state ?? 'committed',
    auditRef: formatAuditRef(eventId),
    summary: input.summary,
    createdAt: new Date(nowMs).toISOString(),
    ...(input.commitAt !== undefined ? { commitAt: input.commitAt } : {}),
    ...(input.reversibleUntil !== undefined ? { reversibleUntil: input.reversibleUntil } : {}),
    ...(input.details !== undefined ? { details: input.details } : {}),
  };
}

/**
 * Pure idempotent append: if an event with `input.idempotencyKey` already exists
 * in `existing`, returns that exact event and leaves the list unchanged.
 */
export function appendGuardedEventIdempotent(
  existing: readonly GuardedEvent[],
  input: CreateGuardedEventInput,
  maxEntries = 200,
): { event: GuardedEvent; events: GuardedEvent[]; duplicate: boolean } {
  const match = existing.find((entry) => entry.idempotencyKey === input.idempotencyKey);
  if (match) {
    return { event: match, events: [...existing], duplicate: true };
  }
  const event = createGuardedEvent(input);
  const next = [event, ...existing].slice(0, Math.max(1, maxEntries));
  return { event, events: next, duplicate: false };
}
