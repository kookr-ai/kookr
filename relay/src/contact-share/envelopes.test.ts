import { describe, expect, it } from 'vitest';

import type { ContactShareEnvelope } from '../../../src/shared/contracts/contact-share.js';
import {
  ContactShareEnvelopeCapacityError,
  ContactShareEnvelopeConflictError,
  ContactShareEnvelopeExpiredError,
  InMemoryContactShareEnvelopeStore,
} from './envelopes.js';

function makeEnvelope(overrides: Partial<ContactShareEnvelope> = {}): ContactShareEnvelope {
  return {
    schemaVersion: 'contact-share-envelope.v1',
    envelopeId: 'env-1',
    shareId: 'share-1',
    decisionVersion: 0,
    senderContactId: 'sender-1',
    recipientContactId: 'recipient-1',
    recipientDeviceId: 'device-1',
    kind: 'share.invite',
    createdAt: '2026-01-01T00:00:00.000Z',
    ciphertext: 'cipher',
    senderSignature: 'sig',
    ...overrides,
  };
}

describe('InMemoryContactShareEnvelopeStore', () => {
  describe('validation', () => {
    it('rejects a non-envelope value', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      // Callers may hand the store untrusted input reconstructed from persistence.
      expect(() => store.put({} as unknown as ContactShareEnvelope)).toThrow(
        'invalid contact share envelope',
      );
    });

    it('rejects an envelope with the wrong schema version', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const bad = makeEnvelope({ schemaVersion: 'contact-share-envelope.v0' as ContactShareEnvelope['schemaVersion'] });
      expect(() => store.put(bad)).toThrow('invalid contact share envelope');
    });

    it('rejects an envelope with an empty ciphertext', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      expect(() => store.put(makeEnvelope({ ciphertext: '' }))).toThrow(
        'invalid contact share envelope',
      );
    });

    it('does not store an envelope that failed validation', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      expect(() => store.put(makeEnvelope({ senderSignature: '' }))).toThrow();
      expect(store.list()).toEqual([]);
    });

    it('accepts a valid envelope and returns it', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const envelope = makeEnvelope();
      expect(store.put(envelope)).toEqual(envelope);
      expect(store.list()).toEqual([envelope]);
    });
  });

  describe('ownership binding and conflict rejection (#4685)', () => {
    it('rejects a duplicate envelope id with a different payload', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const first = makeEnvelope({ envelopeId: 'dup', ciphertext: 'first' });
      const second = makeEnvelope({ envelopeId: 'dup', ciphertext: 'second' });

      store.put(first, { senderNodeId: 'node-1' });
      expect(() => store.put(second, { senderNodeId: 'node-1' })).toThrow(ContactShareEnvelopeConflictError);
      expect(store.list()).toEqual([first]);
    });

    it('rejects a duplicate envelope id submitted by a different node even with identical payload', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const envelope = makeEnvelope({ envelopeId: 'dup', ciphertext: 'same' });

      store.put(envelope, { senderNodeId: 'node-1' });
      expect(() => store.put(envelope, { senderNodeId: 'node-2' })).toThrow(ContactShareEnvelopeConflictError);
      expect(() => store.put(envelope)).toThrow(ContactShareEnvelopeConflictError);
      expect(store.list()).toEqual([envelope]);
    });

    it('returns the existing envelope on an idempotent retry from the same node', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const envelope = makeEnvelope({ envelopeId: 'dup', ciphertext: 'same' });

      store.put(envelope, { senderNodeId: 'node-1' });
      const retried = store.put(makeEnvelope({ envelopeId: 'dup', ciphertext: 'same' }), { senderNodeId: 'node-1' });

      expect(retried).toEqual(envelope);
      retried.ciphertext = 'mutated';
      expect(store.list()[0]?.ciphertext).toBe('same');
    });

    it('rejects a conflicting payload against a legacy entry without senderNodeId without claiming ownership', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const envelope = makeEnvelope({ envelopeId: 'legacy', ciphertext: 'orig' });
      store.put(envelope);

      expect(() => store.put(makeEnvelope({ envelopeId: 'legacy', ciphertext: 'evil' }), { senderNodeId: 'node-2' }))
        .toThrow(ContactShareEnvelopeConflictError);
      expect(store.put(envelope, { senderNodeId: 'node-2' })).toEqual(envelope);
      // node-2 must not have claimed ownership on the identical replay.
      expect(store.put(envelope, { senderNodeId: 'node-1' })).toEqual(envelope);
    });
  });

  describe('mailbox caps and TTL (#4685)', () => {
    it('enforces per-recipient and total mailbox caps while allowing idempotent retries', () => {
      const store = new InMemoryContactShareEnvelopeStore({
        maxEnvelopesPerRecipient: 2,
        maxTotalEnvelopes: 3,
      });
      const env1 = makeEnvelope({ envelopeId: 'e1', recipientDeviceId: 'dev-a' });
      const env2 = makeEnvelope({ envelopeId: 'e2', recipientDeviceId: 'dev-a' });
      const env3 = makeEnvelope({ envelopeId: 'e3', recipientDeviceId: 'dev-a' });
      const env4 = makeEnvelope({ envelopeId: 'e4', recipientDeviceId: 'dev-b' });
      const env5 = makeEnvelope({ envelopeId: 'e5', recipientDeviceId: 'dev-c' });

      store.put(env1, { senderNodeId: 'n1' });
      store.put(env2, { senderNodeId: 'n1' });
      expect(() => store.put(env3, { senderNodeId: 'n1' })).toThrow(ContactShareEnvelopeCapacityError);
      expect(store.put(env1, { senderNodeId: 'n1' })).toEqual(env1);

      store.put(env4, { senderNodeId: 'n1' });
      expect(() => store.put(env5, { senderNodeId: 'n1' })).toThrow(ContactShareEnvelopeCapacityError);
    });

    it('evicts envelopes once their TTL elapses and frees mailbox capacity', () => {
      let nowMs = Date.parse('2026-06-01T00:00:00.000Z');
      const store = new InMemoryContactShareEnvelopeStore({
        maxEnvelopesPerRecipient: 1,
        ttlMs: 1_000,
        now: () => nowMs,
      });
      store.put(makeEnvelope({ envelopeId: 'old', recipientDeviceId: 'dev-a' }), { senderNodeId: 'n1' });
      expect(store.listForDevice('dev-a')).toHaveLength(1);

      nowMs += 1_000;
      expect(store.listForDevice('dev-a')).toEqual([]);
      store.put(makeEnvelope({ envelopeId: 'new', recipientDeviceId: 'dev-a' }), { senderNodeId: 'n2' });
      expect(store.listForDevice('dev-a').map((e) => e.envelopeId)).toEqual(['new']);
    });

    it('rejects already-expired envelopes and respects explicit expiresAt before ttlMs', () => {
      let nowMs = Date.parse('2026-06-01T00:00:00.000Z');
      const store = new InMemoryContactShareEnvelopeStore({ ttlMs: 60_000, now: () => nowMs });

      expect(() => store.put(makeEnvelope({
        envelopeId: 'past',
        expiresAt: '2026-05-31T23:59:59.000Z',
      }))).toThrow(ContactShareEnvelopeExpiredError);

      store.put(makeEnvelope({
        envelopeId: 'soon',
        expiresAt: '2026-06-01T00:00:05.000Z',
      }));
      nowMs += 5_000;
      expect(store.list()).toEqual([]);
    });
  });

  describe('defensive cloning', () => {
    it('does not retain a reference to the input object', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const envelope = makeEnvelope();
      store.put(envelope);

      envelope.ciphertext = 'mutated';

      expect(store.list()[0]?.ciphertext).toBe('cipher');
    });

    it('returns a fresh object from put that does not leak back into the store', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      const returned = store.put(makeEnvelope());

      returned.ciphertext = 'mutated';

      expect(store.list()[0]?.ciphertext).toBe('cipher');
    });

    it('returns a defensive clone of an existing envelope on a duplicate put', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ envelopeId: 'dup' }));
      const returned = store.put(makeEnvelope({ envelopeId: 'dup' }));

      returned.ciphertext = 'mutated';

      expect(store.list()[0]?.ciphertext).toBe('cipher');
    });

    it('returns fresh objects from list on every call', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope());

      store.list()[0]!.ciphertext = 'mutated';

      expect(store.list()[0]?.ciphertext).toBe('cipher');
    });

    it('returns a fresh array from list that callers can mutate safely', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope());

      const list = store.list();
      list.pop();

      expect(store.list()).toHaveLength(1);
    });
  });

  describe('recipient filtering', () => {
    it('returns only envelopes for the exact recipient device id', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ envelopeId: 'a', recipientDeviceId: 'device-a' }));
      store.put(makeEnvelope({ envelopeId: 'b', recipientDeviceId: 'device-b' }));

      const forA = store.listForDevice('device-a');

      expect(forA.map((e) => e.envelopeId)).toEqual(['a']);
    });

    it('does not match on a prefix of the recipient device id', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ envelopeId: 'a', recipientDeviceId: 'device-1' }));

      expect(store.listForDevice('device')).toEqual([]);
      expect(store.listForDevice('device-10')).toEqual([]);
    });

    it('returns an empty list for an unknown recipient device id', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ recipientDeviceId: 'device-a' }));

      expect(store.listForDevice('nobody')).toEqual([]);
    });

    it('returns recipient-filtered results as defensive clones', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ recipientDeviceId: 'device-a' }));

      store.listForDevice('device-a')[0]!.ciphertext = 'mutated';

      expect(store.listForDevice('device-a')[0]?.ciphertext).toBe('cipher');
    });
  });

  describe('ordering', () => {
    it('lists envelopes ordered by createdAt regardless of insertion order', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ envelopeId: 'later', createdAt: '2026-03-01T00:00:00.000Z' }));
      store.put(makeEnvelope({ envelopeId: 'earlier', createdAt: '2026-01-01T00:00:00.000Z' }));
      store.put(makeEnvelope({ envelopeId: 'middle', createdAt: '2026-02-01T00:00:00.000Z' }));

      expect(store.list().map((e) => e.envelopeId)).toEqual(['earlier', 'middle', 'later']);
    });

    it('orders recipient-filtered results by createdAt', () => {
      const store = new InMemoryContactShareEnvelopeStore();
      store.put(makeEnvelope({ envelopeId: 'b', recipientDeviceId: 'device-a', createdAt: '2026-02-01T00:00:00.000Z' }));
      store.put(makeEnvelope({ envelopeId: 'a', recipientDeviceId: 'device-a', createdAt: '2026-01-01T00:00:00.000Z' }));

      expect(store.listForDevice('device-a').map((e) => e.envelopeId)).toEqual(['a', 'b']);
    });
  });
});
