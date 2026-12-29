import type { ContactShareEnvelope } from '../../../src/shared/contracts/contact-share.js';
import { isContactShareEnvelope } from '../../../src/shared/contracts/contact-share.js';

export const DEFAULT_MAX_ENVELOPES_PER_RECIPIENT = 500;
export const DEFAULT_MAX_TOTAL_ENVELOPES = 10_000;
export const DEFAULT_ENVELOPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class ContactShareEnvelopeConflictError extends Error {
  readonly code = 'envelope-conflict';

  constructor(message = 'contact share envelope conflict') {
    super(message);
    this.name = 'ContactShareEnvelopeConflictError';
  }
}

export class ContactShareEnvelopeCapacityError extends Error {
  readonly code = 'mailbox-full';

  constructor(message = 'contact share mailbox full') {
    super(message);
    this.name = 'ContactShareEnvelopeCapacityError';
  }
}

export class ContactShareEnvelopeExpiredError extends Error {
  readonly code = 'envelope-expired';

  constructor(message = 'contact share envelope expired') {
    super(message);
    this.name = 'ContactShareEnvelopeExpiredError';
  }
}

export interface ContactShareEnvelopeStoreOptions {
  /** Maximum retained envelopes per recipientDeviceId (default: 500). */
  maxEnvelopesPerRecipient?: number;
  /** Maximum total retained envelopes across all recipients (default: 10,000). */
  maxTotalEnvelopes?: number;
  /** Retention window in milliseconds from insertion time (default: 7 days). */
  ttlMs?: number;
  now?: () => number;
}

interface StoredEnvelope {
  envelope: ContactShareEnvelope;
  senderNodeId?: string;
  expiresAtMs: number;
}

function cloneEnvelope(envelope: ContactShareEnvelope): ContactShareEnvelope {
  return { ...envelope };
}

function envelopesEqual(a: ContactShareEnvelope, b: ContactShareEnvelope): boolean {
  return a.schemaVersion === b.schemaVersion
    && a.envelopeId === b.envelopeId
    && a.shareId === b.shareId
    && a.decisionVersion === b.decisionVersion
    && a.previousEnvelopeId === b.previousEnvelopeId
    && a.senderContactId === b.senderContactId
    && a.recipientContactId === b.recipientContactId
    && a.recipientDeviceId === b.recipientDeviceId
    && a.kind === b.kind
    && a.createdAt === b.createdAt
    && a.expiresAt === b.expiresAt
    && a.ciphertext === b.ciphertext
    && a.senderSignature === b.senderSignature;
}

export class InMemoryContactShareEnvelopeStore {
  private readonly envelopes = new Map<string, StoredEnvelope>();
  private readonly recipientCounts = new Map<string, number>();
  private readonly maxEnvelopesPerRecipient: number;
  private readonly maxTotalEnvelopes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: ContactShareEnvelopeStoreOptions = {}) {
    this.maxEnvelopesPerRecipient = opts.maxEnvelopesPerRecipient ?? DEFAULT_MAX_ENVELOPES_PER_RECIPIENT;
    this.maxTotalEnvelopes = opts.maxTotalEnvelopes ?? DEFAULT_MAX_TOTAL_ENVELOPES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_ENVELOPE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private pruneExpired(nowMs: number): void {
    for (const [envelopeId, entry] of this.envelopes) {
      if (entry.expiresAtMs > nowMs) continue;
      this.envelopes.delete(envelopeId);
      const remaining = (this.recipientCounts.get(entry.envelope.recipientDeviceId) ?? 1) - 1;
      if (remaining <= 0) this.recipientCounts.delete(entry.envelope.recipientDeviceId);
      else this.recipientCounts.set(entry.envelope.recipientDeviceId, remaining);
    }
  }

  put(envelope: ContactShareEnvelope, options: { senderNodeId?: string } = {}): ContactShareEnvelope {
    if (!isContactShareEnvelope(envelope)) {
      throw new Error('invalid contact share envelope');
    }
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const existing = this.envelopes.get(envelope.envelopeId);
    if (existing) {
      // Bind envelopeId to the original submitting node and payload so a second
      // node (or a conflicting retry) cannot squat or overwrite a mailbox entry.
      if (
        (existing.senderNodeId !== undefined && options.senderNodeId !== existing.senderNodeId)
        || !envelopesEqual(existing.envelope, envelope)
      ) {
        throw new ContactShareEnvelopeConflictError();
      }
      return cloneEnvelope(existing.envelope);
    }

    const expiresAtMs = envelope.expiresAt !== undefined
      ? Math.min(Date.parse(envelope.expiresAt), nowMs + this.ttlMs)
      : nowMs + this.ttlMs;
    if (expiresAtMs <= nowMs) {
      throw new ContactShareEnvelopeExpiredError();
    }

    const recipientCount = this.recipientCounts.get(envelope.recipientDeviceId) ?? 0;
    if (this.envelopes.size >= this.maxTotalEnvelopes || recipientCount >= this.maxEnvelopesPerRecipient) {
      throw new ContactShareEnvelopeCapacityError();
    }

    const stored = cloneEnvelope(envelope);
    this.envelopes.set(stored.envelopeId, {
      envelope: stored,
      ...(options.senderNodeId !== undefined ? { senderNodeId: options.senderNodeId } : {}),
      expiresAtMs,
    });
    this.recipientCounts.set(stored.recipientDeviceId, recipientCount + 1);
    return cloneEnvelope(stored);
  }

  listForDevice(recipientDeviceId: string): ContactShareEnvelope[] {
    return this.list().filter((envelope) => envelope.recipientDeviceId === recipientDeviceId);
  }

  list(): ContactShareEnvelope[] {
    this.pruneExpired(this.now());
    return [...this.envelopes.values()]
      .sort((a, b) => a.envelope.createdAt.localeCompare(b.envelope.createdAt))
      .map((entry) => cloneEnvelope(entry.envelope));
  }
}
