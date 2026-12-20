import { chmodSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

const atomicWriteControl = vi.hoisted(() => ({
  intercept: null as null | ((proceed: () => Promise<void>) => Promise<void>),
  calls: 0,
}));

vi.mock('../core/persistence-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/persistence-utils.js')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      atomicWriteControl.calls += 1;
      const proceed = () => actual.atomicWriteFile(...args);
      if (atomicWriteControl.intercept) return atomicWriteControl.intercept(proceed);
      return proceed();
    },
  };
});

import {
  collaborationDeviceRequestPayload,
  CollaborationPairingError,
  ContactIdentityStore,
} from './contact-identity-store.js';
import type { CollaborationAuditEvent } from '../shared/contracts/collaboration-audit.js';

function keyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function signDeviceRequest(input: {
  privateKey: string;
  contactId: string;
  deviceId: string;
  audience?: string;
  method: string;
  path: string;
  query?: string;
  bodySha256?: string;
  timestamp: string;
  nonce: string;
}): string {
  const signer = createSign('sha256');
  signer.update(collaborationDeviceRequestPayload({
    ...input,
    audience: input.audience ?? 'http://127.0.0.1:4802',
    query: input.query ?? '',
    bodySha256: input.bodySha256 ?? createHash('sha256').update('').digest('hex'),
  }));
  signer.end();
  return signer.sign(input.privateKey, 'base64url');
}

async function tempKookrDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'kookr-contact-identity-'));
}

async function auditRows(kookrDir: string): Promise<CollaborationAuditEvent[]> {
  const raw = await readFile(join(kookrDir, 'collaboration-audit.jsonl'), 'utf-8');
  return raw.trim().split('\n').map((line) => JSON.parse(line) as CollaborationAuditEvent);
}

async function createVerifiedPairing(opts: {
  kookrDir?: string;
  now?: () => Date;
  idGenerator?: () => string;
  store?: ContactIdentityStore;
} = {}) {
  const initiator = keyPair();
  const recipient = keyPair();
  const store = opts.store ?? new ContactIdentityStore({
    kookrDir: opts.kookrDir,
    now: opts.now,
    idGenerator: opts.idGenerator,
  });
  await store.load();
  const offer = await store.createPairingOffer({
    publicKey: initiator.publicKey,
    nonce: 'offer-nonce',
    commitment: 'offer-commitment',
    expiresAt: '2026-05-21T00:10:00.000Z',
    label: 'Jean desktop',
  });
  const acceptDraft = {
    pairingId: offer.pairingId,
    publicKey: recipient.publicKey,
    nonce: 'accept-nonce',
    commitment: 'accept-commitment',
    expiresAt: '2026-05-21T00:10:00.000Z',
    label: 'Alice laptop',
  };
  const verification = store.previewPairingVerification(acceptDraft);
  const accepted = await store.acceptPairingOffer({
    ...acceptDraft,
  });
  const verified = await store.verifyAcceptedPairing({
    pairingId: offer.pairingId,
    verifiedFingerprint: verification.verifiedFingerprint,
    verificationCode: verification.verificationCode,
  });
  return { store, initiator, recipient, offer, accepted, verified };
}

describe('ContactIdentityStore', () => {
  const tempDirs: string[] = [];

  async function trackedTempKookrDir(): Promise<string> {
    const dir = await tempKookrDir();
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    atomicWriteControl.intercept = null;
    atomicWriteControl.calls = 0;
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('persists collaboration-identities.json with owner-only mode 0o600', async () => {
    const kookrDir = await tempKookrDir();
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const { store: created } = await createVerifiedPairing({ kookrDir, now });

    const identitiesPath = join(kookrDir, 'collaboration-identities.json');
    const modeAfterCreate = statSync(identitiesPath).mode & 0o777;
    expect(modeAfterCreate).toBe(0o600);

    // Re-write after a world-readable seed must still land at 0o600 (rename
    // preserves the temp file’s mode rather than the prior destination mode).
    chmodSync(identitiesPath, 0o644);
    expect(statSync(identitiesPath).mode & 0o777).toBe(0o644);

    const contact = created.listContacts()[0];
    expect(contact).toBeDefined();
    const revoked = await created.revokeDevice(contact!.contactId, contact!.devices[0]!.deviceId);
    expect(revoked).not.toBeNull();

    expect(statSync(identitiesPath).mode & 0o777).toBe(0o600);
  });

  it('persists verified contact/device trust only after explicit fingerprint and code verification', async () => {
    const kookrDir = await tempKookrDir();
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const { accepted, verified } = await createVerifiedPairing({
      kookrDir,
      now,
      idGenerator: (() => {
        let next = 0;
        return () => `id-${++next}`;
      })(),
    });

    expect(accepted).toEqual(expect.objectContaining({
      trustState: 'pending-local-verification',
      verifiedFingerprint: verified.verifiedFingerprint,
      verificationCode: verified.verificationCode,
    }));
    expect(verified.contact).toMatchObject({
      displayName: 'Alice laptop',
      trustState: 'verified',
      verifiedFingerprint: verified.verifiedFingerprint,
    });
    expect(verified.device).toMatchObject({
      publicKey: expect.stringContaining('BEGIN PUBLIC KEY'),
      trustState: 'verified',
      verifiedAt: '2026-05-21T00:00:00.000Z',
    });

    const reloaded = new ContactIdentityStore({ kookrDir });
    await reloaded.load();
    expect(reloaded.listContacts()).toEqual([verified.contact]);
    expect(reloaded.listContacts()[0]).not.toHaveProperty('privateKey');
    expect(reloaded.listContacts()[0]?.devices[0]).not.toHaveProperty('privateKey');

    await expect(auditRows(kookrDir)).resolves.toEqual([
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'pairing.created',
        pairingId: verified.pairingId,
        actor: { kind: 'local-owner' },
      }),
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'pairing.accepted',
        pairingId: verified.pairingId,
        decision: 'allowed',
        actor: { kind: 'peer-bootstrap' },
      }),
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'contact.paired',
        pairingId: verified.pairingId,
        actor: expect.objectContaining({
          kind: 'contact-device',
          contactId: verified.contact.contactId,
          deviceId: verified.device.deviceId,
        }),
      }),
    ]);
    const rows = await auditRows(kookrDir);
    for (const row of rows) {
      expect(row.auditEventId).toMatch(/^collab-audit-/);
      expect(row.ts).toBe('2026-05-21T00:00:00.000Z');
      expect(row.ownerNodeId).toBe('local-owner-node');
      expect(row.transportKind).toBe('privateNetwork');
    }
  });

  it('rejects mismatched, replayed, and expired pairing messages with audit evidence', async () => {
    const kookrDir = await tempKookrDir();
    let current = new Date('2026-05-21T00:00:00.000Z');
    let id = 0;
    const store = new ContactIdentityStore({
      kookrDir,
      now: () => current,
      idGenerator: () => `id-${++id}`,
    });

    const initiator = keyPair();
    const recipient = keyPair();
    const offer = await store.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'bad-offer-nonce',
      commitment: 'bad-offer-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    const mismatchAccepted = await store.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'bad-accept-nonce',
      commitment: 'bad-accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    });
    await expect(store.verifyAcceptedPairing({
      pairingId: mismatchAccepted.pairingId,
      verifiedFingerprint: 'wrong-fingerprint',
      verificationCode: '000000',
    })).rejects.toMatchObject({ code: 'pairing-verification-mismatch', status: 409 });

    const successful = await createVerifiedPairing({ store });
    await expect(store.acceptPairingOffer({
      pairingId: successful.offer.pairingId,
      publicKey: successful.recipient.publicKey,
      nonce: 'accept-nonce',
      commitment: 'accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    })).rejects.toMatchObject({ code: 'pairing-replay', status: 409 });

    const expiringOffer = await store.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'expiring-offer-nonce',
      commitment: 'expiring-offer-commitment',
      expiresAt: '2026-05-21T00:05:00.000Z',
      label: 'Jean desktop',
    });
    current = new Date('2026-05-21T00:06:00.000Z');
    await expect(store.acceptPairingOffer({
      pairingId: expiringOffer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'expired-accept-nonce',
      commitment: 'expired-accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    })).rejects.toMatchObject({ code: 'pairing-expired', status: 410 });

    const rows = await auditRows(kookrDir);
    expect(rows.map((row) => row.event)).toEqual([
      'pairing.created',
      'pairing.accepted',
      'pairing.rejected',
      'pairing.created',
      'pairing.accepted',
      'contact.paired',
      'pairing.rejected',
      'pairing.created',
      'pairing.expired',
    ]);
    expect(rows.filter((row) => row.event === 'pairing.rejected').map((row) => row.reason))
      .toEqual(['pairing-verification-mismatch', 'pairing-replay']);
  });

  it('authenticates only verified device signatures and denies revoked devices', async () => {
    const kookrDir = await tempKookrDir();
    let current = new Date('2026-05-21T00:00:00.000Z');
    const { store, recipient, verified } = await createVerifiedPairing({
      kookrDir,
      now: () => current,
    });
    const auth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: 'http://127.0.0.1:4802',
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256: createHash('sha256').update('').digest('hex'),
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'auth-nonce-1',
    };
    const signature = signDeviceRequest({ privateKey: recipient.privateKey, ...auth });

    await expect(store.verifyDeviceRequest({ ...auth, signature })).resolves.toEqual({
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
    });
    await expect(store.verifyDeviceRequest({ ...auth, signature }))
      .rejects.toMatchObject({ code: 'replayed-device-signature' });

    const reloaded = new ContactIdentityStore({ kookrDir, now: () => current });
    await reloaded.load();
    await expect(reloaded.verifyDeviceRequest({ ...auth, signature }))
      .rejects.toMatchObject({ code: 'replayed-device-signature' });

    current = new Date('2026-05-21T00:01:00.000Z');
    await store.revokeDevice(verified.contact.contactId, verified.device.deviceId);
    const revokedAuth = {
      ...auth,
      timestamp: '2026-05-21T00:01:00.000Z',
      nonce: 'auth-nonce-2',
    };
    const revokedSignature = signDeviceRequest({ privateKey: recipient.privateKey, ...revokedAuth });
    await expect(store.verifyDeviceRequest({ ...revokedAuth, signature: revokedSignature }))
      .rejects.toMatchObject({ code: 'unverified-device' });

    const newOffer = await store.createPairingOffer({
      publicKey: keyPair().publicKey,
      nonce: 'repair-offer',
      commitment: 'repair-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    const repaired = await store.acceptPairingOffer({
      pairingId: newOffer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'repair-accept',
      commitment: 'repair-accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    });
    await expect(store.verifyAcceptedPairing({
      pairingId: repaired.pairingId,
      verifiedFingerprint: repaired.verifiedFingerprint,
      verificationCode: repaired.verificationCode,
    })).rejects.toMatchObject({ code: 'device-revoked' });

    const rows = await auditRows(kookrDir);
    expect(rows.find((row) => row.event === 'device.revoked')).toEqual(expect.objectContaining({
      event: 'device.revoked',
      actor: expect.objectContaining({
        contactId: verified.contact.contactId,
        deviceId: verified.device.deviceId,
      }),
    }));
  });

  it('persists future-dated request nonces until the signed timestamp expires', async () => {
    const kookrDir = await tempKookrDir();
    let current = new Date('2026-05-21T00:00:00.000Z');
    const { store, recipient, verified } = await createVerifiedPairing({
      kookrDir,
      now: () => current,
    });
    const auth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: 'http://127.0.0.1:4802',
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256: createHash('sha256').update('').digest('hex'),
      timestamp: '2026-05-21T00:04:00.000Z',
      nonce: 'future-nonce',
    };
    const signature = signDeviceRequest({ privateKey: recipient.privateKey, ...auth });

    await expect(store.verifyDeviceRequest({ ...auth, signature })).resolves.toEqual({
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
    });

    current = new Date('2026-05-21T00:06:00.000Z');
    const reloaded = new ContactIdentityStore({ kookrDir, now: () => current });
    await reloaded.load();
    await expect(reloaded.verifyDeviceRequest({ ...auth, signature }))
      .rejects.toMatchObject({ code: 'replayed-device-signature' });
  });

  it('rejects malformed public keys and expired accepted pairing verification', async () => {
    const initiator = keyPair();
    const recipient = keyPair();
    let current = new Date('2026-05-21T00:00:00.000Z');
    const store = new ContactIdentityStore({ now: () => current });

    await expect(store.createPairingOffer({
      publicKey: 'not-a-public-key',
      nonce: 'nonce',
      commitment: 'commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Bad key',
    })).rejects.toMatchObject({ code: 'invalid-pairing-offer' });

    const offer = await store.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'offer-nonce',
      commitment: 'offer-commitment',
      expiresAt: '2026-05-21T00:20:00.000Z',
      label: 'Jean desktop',
    });
    await expect(store.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: 'not-a-public-key',
      nonce: 'accept-nonce',
      commitment: 'accept-commitment',
      expiresAt: '2026-05-21T00:01:00.000Z',
      label: 'Alice laptop',
    })).rejects.toMatchObject({ code: 'invalid-pairing-accept' });

    const pending = await store.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'accept-nonce',
      commitment: 'accept-commitment',
      expiresAt: '2026-05-21T00:01:00.000Z',
      label: 'Alice laptop',
    });
    current = new Date('2026-05-21T00:02:00.000Z');
    await expect(store.verifyAcceptedPairing({
      pairingId: pending.pairingId,
      verifiedFingerprint: pending.verifiedFingerprint,
      verificationCode: pending.verificationCode,
    })).rejects.toMatchObject({ code: 'pairing-expired' });
  });

  it('serializes concurrent mutations so no offers or auth nonces are lost and replays fail cleanly', async () => {
    const kookrDir = await trackedTempKookrDir();
    const current = new Date('2026-05-21T00:00:00.000Z');
    const store = new ContactIdentityStore({ kookrDir, now: () => current });
    await store.load();

    const initiator = keyPair();
    const recipient = keyPair();
    const [offerA, offerB] = await Promise.all([
      store.createPairingOffer({
        publicKey: initiator.publicKey,
        nonce: 'concurrent-offer-a',
        commitment: 'commitment-a',
        expiresAt: '2026-05-21T00:10:00.000Z',
        label: 'Offer A',
      }),
      store.createPairingOffer({
        publicKey: initiator.publicKey,
        nonce: 'concurrent-offer-b',
        commitment: 'commitment-b',
        expiresAt: '2026-05-21T00:10:00.000Z',
        label: 'Offer B',
      }),
    ]);

    const acceptResults = await Promise.allSettled([
      store.acceptPairingOffer({
        pairingId: offerA.pairingId,
        publicKey: recipient.publicKey,
        nonce: 'concurrent-accept-1',
        commitment: 'accept-commitment-1',
        expiresAt: '2026-05-21T00:10:00.000Z',
        label: 'Alice laptop',
      }),
      store.acceptPairingOffer({
        pairingId: offerA.pairingId,
        publicKey: recipient.publicKey,
        nonce: 'concurrent-accept-2',
        commitment: 'accept-commitment-2',
        expiresAt: '2026-05-21T00:10:00.000Z',
        label: 'Alice laptop',
      }),
    ]);
    const acceptedOk = acceptResults.filter((r) => r.status === 'fulfilled');
    const acceptedErr = acceptResults.filter((r) => r.status === 'rejected');
    expect(acceptedOk).toHaveLength(1);
    expect(acceptedErr).toHaveLength(1);
    expect((acceptedErr[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'pairing-replay',
      status: 409,
    });

    const accepted = (acceptedOk[0] as PromiseFulfilledResult<Awaited<ReturnType<ContactIdentityStore['acceptPairingOffer']>>>).value;
    const verifyResults = await Promise.allSettled([
      store.verifyAcceptedPairing({
        pairingId: offerA.pairingId,
        verifiedFingerprint: accepted.verifiedFingerprint,
        verificationCode: accepted.verificationCode,
      }),
      store.verifyAcceptedPairing({
        pairingId: offerA.pairingId,
        verifiedFingerprint: accepted.verifiedFingerprint,
        verificationCode: accepted.verificationCode,
      }),
    ]);
    const verifiedOk = verifyResults.filter((r) => r.status === 'fulfilled');
    const verifiedErr = verifyResults.filter((r) => r.status === 'rejected');
    expect(verifiedOk).toHaveLength(1);
    expect(verifiedErr).toHaveLength(1);
    expect((verifiedErr[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'pairing-not-ready-for-verification',
      status: 409,
    });

    const verified = (verifiedOk[0] as PromiseFulfilledResult<Awaited<ReturnType<ContactIdentityStore['verifyAcceptedPairing']>>>).value;
    const baseAuth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: 'http://127.0.0.1:4802',
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256: createHash('sha256').update('').digest('hex'),
      timestamp: '2026-05-21T00:00:00.000Z',
    };
    const authA = { ...baseAuth, nonce: 'concurrent-nonce-a' };
    const authB = { ...baseAuth, nonce: 'concurrent-nonce-b' };
    const sigA = signDeviceRequest({ privateKey: recipient.privateKey, ...authA });
    const sigB = signDeviceRequest({ privateKey: recipient.privateKey, ...authB });

    const [dupA, dupB] = await Promise.allSettled([
      store.verifyDeviceRequest({ ...authA, signature: sigA }),
      store.verifyDeviceRequest({ ...authA, signature: sigA }),
    ]);
    const dupResults = [dupA, dupB];
    expect(dupResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((dupResults.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      code: 'replayed-device-signature',
      status: 401,
    });

    await store.verifyDeviceRequest({ ...authB, signature: sigB });

    const raw = JSON.parse(await readFile(join(kookrDir, 'collaboration-identities.json'), 'utf-8')) as {
      pairingOffers: Array<{ pairingId: string }>;
      contacts: Array<{ contactId: string }>;
      acceptedAuthNonces: Array<{ nonce: string }>;
    };
    expect(raw.pairingOffers.map((o) => o.pairingId).sort()).toEqual([offerA.pairingId, offerB.pairingId].sort());
    expect(raw.contacts.map((c) => c.contactId)).toEqual([verified.contact.contactId]);
    expect(raw.acceptedAuthNonces.map((n) => n.nonce).sort()).toEqual(['concurrent-nonce-a', 'concurrent-nonce-b']);

    const reloaded = new ContactIdentityStore({ kookrDir, now: () => current });
    await reloaded.load();
    await expect(reloaded.verifyDeviceRequest({ ...authA, signature: sigA }))
      .rejects.toMatchObject({ code: 'replayed-device-signature' });
    await expect(reloaded.verifyDeviceRequest({ ...authB, signature: sigB }))
      .rejects.toMatchObject({ code: 'replayed-device-signature' });
  });

  it('keeps prior state when persist fails and does not wedge the write lock', async () => {
    const kookrDir = await trackedTempKookrDir();
    const current = new Date('2026-05-21T00:00:00.000Z');
    const store = new ContactIdentityStore({ kookrDir, now: () => current });
    await store.load();

    const initiator = keyPair();
    const recipient = keyPair();
    const offer = await store.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'lock-offer',
      commitment: 'lock-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    const accepted = await store.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'lock-accept',
      commitment: 'lock-accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    });

    atomicWriteControl.calls = 0;
    let enteredWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { enteredWrite = resolve; });
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });

    let firstIntercepted = true;
    atomicWriteControl.intercept = async (proceed) => {
      if (firstIntercepted) {
        firstIntercepted = false;
        enteredWrite();
        await gate;
        throw new Error('simulated disk failure');
      }
      return proceed();
    };

    const failingVerify = store.verifyAcceptedPairing({
      pairingId: offer.pairingId,
      verifiedFingerprint: accepted.verifiedFingerprint,
      verificationCode: accepted.verificationCode,
    });
    await writeStarted;

    // While the write is in flight, a queued mutation has not entered
    // atomicWriteFile and readers must not observe the uncommitted contact.
    const queuedOffer = store.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'queued-offer',
      commitment: 'queued-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Queued offer',
    });
    expect(store.listContacts()).toEqual([]);
    expect(atomicWriteControl.calls).toBe(1);

    releaseWrite();
    await expect(failingVerify).rejects.toThrow('simulated disk failure');
    expect(store.listContacts()).toEqual([]);

    // The write lock remains usable after a failure.
    const createdAfterFailure = await queuedOffer;
    expect(createdAfterFailure.label).toBe('Queued offer');

    const verified = await store.verifyAcceptedPairing({
      pairingId: offer.pairingId,
      verifiedFingerprint: accepted.verifiedFingerprint,
      verificationCode: accepted.verificationCode,
    });
    expect(store.listContacts()).toEqual([verified.contact]);
  });

  it('ensureLoaded reads disk only once while load explicitly reloads', async () => {
    const kookrDir = await trackedTempKookrDir();
    const current = new Date('2026-05-21T00:00:00.000Z');
    const seeder = await createVerifiedPairing({ kookrDir, now: () => current });

    const shared = new ContactIdentityStore({ kookrDir, now: () => current });
    await shared.ensureLoaded();
    expect(shared.listContacts()).toEqual([seeder.verified.contact]);

    await writeFile(join(kookrDir, 'collaboration-identities.json'), JSON.stringify({
      version: 1,
      contacts: [],
      pairingOffers: [],
      acceptedAuthNonces: [],
    }));
    await shared.ensureLoaded();
    expect(shared.listContacts()).toEqual([seeder.verified.contact]);

    await shared.load();
    expect(shared.listContacts()).toEqual([]);
  });
});
