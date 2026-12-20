import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { collaborationDeviceRequestPayload, ContactIdentityStore } from '../contact-identity-store.js';
import { registerCollaborationPairingRoutes } from './collaboration-pairing-routes.js';
import { SHARE_CSRF_HEADER } from './share-routes.js';
import { createJsonRequestBodyLimitMiddleware, type RouteDeps } from './shared.js';

const CSRF = 'csrf-pairing-test';
const ORIGIN = 'http://127.0.0.1';

function keyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function publicKey(): string {
  return keyPair().publicKey;
}

function mkApp(
  kookrDir: string,
  opts: { requestBodyLimitBytes?: number; collaborationIdentityStore?: ContactIdentityStore } = {},
): Hono {
  const app = new Hono();
  if (opts.requestBodyLimitBytes !== undefined) {
    app.use('/api/*', createJsonRequestBodyLimitMiddleware(opts.requestBodyLimitBytes));
  }
  registerCollaborationPairingRoutes(app, {
    kookrDir,
    ...(opts.collaborationIdentityStore ? { collaborationIdentityStore: opts.collaborationIdentityStore } : {}),
    remoteShare: { csrfToken: CSRF, client: null },
  } as unknown as RouteDeps);
  return app;
}

async function post(app: Hono, body: unknown): Promise<Response> {
  return app.request(`${ORIGIN}/api/collaboration/pairing/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Origin: ORIGIN,
      [SHARE_CSRF_HEADER]: CSRF,
    },
    body: JSON.stringify(body),
  });
}

async function acceptedPairingBody(kookrDir: string) {
  const store = new ContactIdentityStore({ kookrDir });
  await store.load();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const offer = await store.createPairingOffer({
    publicKey: publicKey(),
    nonce: 'offer-nonce',
    commitment: 'offer-commitment',
    expiresAt,
    label: 'Jean desktop',
  });
  const accepted = await store.acceptPairingOffer({
    pairingId: offer.pairingId,
    publicKey: publicKey(),
    nonce: 'accept-nonce',
    commitment: 'accept-commitment',
    expiresAt,
    label: 'Alice laptop',
  });
  return {
    pairingId: accepted.pairingId,
    verifiedFingerprint: accepted.verifiedFingerprint,
    verificationCode: accepted.verificationCode,
  };
}

describe('collaboration pairing routes', () => {
  let kookrDir: string;

  beforeEach(async () => {
    kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-pairing-routes-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(kookrDir, { recursive: true, force: true });
  });

  it('verifies a valid accepted pairing request', async () => {
    const body = await acceptedPairingBody(kookrDir);
    const res = await post(mkApp(kookrDir), body);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(expect.objectContaining({
      pairingId: body.pairingId,
      verifiedFingerprint: body.verifiedFingerprint,
      verificationCode: body.verificationCode,
      contact: expect.objectContaining({ displayName: 'Alice laptop', trustState: 'verified' }),
      device: expect.objectContaining({ label: 'Alice laptop', trustState: 'verified' }),
    }));
  });

  it('rejects malformed JSON before pairing verification', async () => {
    const res = await mkApp(kookrDir).request(`${ORIGIN}/api/collaboration/pairing/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: ORIGIN,
        [SHARE_CSRF_HEADER]: CSRF,
      },
      body: 'not json',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid-json-body' });
  });

  it.each([
    ['null body', null],
    ['array body', []],
    ['extra key', {
      pairingId: 'pairing-1',
      verifiedFingerprint: 'fingerprint',
      verificationCode: '123456',
      unexpected: true,
    }],
    ['empty required string', {
      pairingId: 'pairing-1',
      verifiedFingerprint: ' ',
      verificationCode: '123456',
    }],
  ])('rejects invalid body shape before pairing verification: %s', async (_name, body) => {
    const verifyAcceptedPairing = vi.spyOn(ContactIdentityStore.prototype, 'verifyAcceptedPairing');
    const res = await post(mkApp(kookrDir), body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid-pairing-verification' });
    expect(verifyAcceptedPairing).not.toHaveBeenCalled();
  });

  it('rejects oversized JSON bodies with a clear client error', async () => {
    const res = await post(mkApp(kookrDir, { requestBodyLimitBytes: 96 }), {
      pairingId: 'pairing-1',
      verifiedFingerprint: 'x'.repeat(128),
      verificationCode: '123456',
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: 'request-body-too-large',
      message: 'JSON request body exceeds the 96 byte limit',
      limitBytes: 96,
    });
  });

  it('verifies pairings on the injected ContactIdentityStore without reloading it', async () => {
    const sharedStore = new ContactIdentityStore({ kookrDir });
    await sharedStore.load();
    const initiator = keyPair();
    const recipient = keyPair();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const offer = await sharedStore.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'shared-offer-nonce',
      commitment: 'shared-offer-commitment',
      expiresAt,
      label: 'Jean desktop',
    });
    const accepted = await sharedStore.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'shared-accept-nonce',
      commitment: 'shared-accept-commitment',
      expiresAt,
      label: 'Alice laptop',
    });
    const loadSpy = vi.spyOn(sharedStore, 'load');
    const ensureLoadedSpy = vi.spyOn(sharedStore, 'ensureLoaded');

    const res = await post(mkApp(kookrDir, { collaborationIdentityStore: sharedStore }), {
      pairingId: accepted.pairingId,
      verifiedFingerprint: accepted.verifiedFingerprint,
      verificationCode: accepted.verificationCode,
    });

    expect(res.status).toBe(201);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(ensureLoadedSpy).toHaveBeenCalledTimes(1);
    const verified = await res.json() as {
      contact: { contactId: string };
      device: { deviceId: string };
    };
    expect(sharedStore.listContacts()).toEqual([
      expect.objectContaining({
        contactId: verified.contact.contactId,
        trustState: 'verified',
      }),
    ]);

    const timestamp = new Date().toISOString();
    const bodySha256 = createHash('sha256').update('').digest('hex');
    const signer = createSign('sha256');
    signer.update(collaborationDeviceRequestPayload({
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: 'http://127.0.0.1:4802',
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      query: '',
      bodySha256,
      timestamp,
      nonce: 'shared-auth-nonce',
    }));
    signer.end();
    const signature = signer.sign(recipient.privateKey, 'base64url');
    await expect(sharedStore.verifyDeviceRequest({
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: 'http://127.0.0.1:4802',
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256,
      timestamp,
      nonce: 'shared-auth-nonce',
      signature,
    })).resolves.toEqual({
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
    });
  });

  it('lazily loads an unloaded injected ContactIdentityStore via ensureLoaded', async () => {
    const body = await acceptedPairingBody(kookrDir);
    const sharedStore = new ContactIdentityStore({ kookrDir });
    const app = mkApp(kookrDir, { collaborationIdentityStore: sharedStore });

    const res = await post(app, body);
    expect(res.status).toBe(201);
    const verified = await res.json() as { contact: { contactId: string } };
    expect(sharedStore.listContacts()).toEqual([
      expect.objectContaining({ contactId: verified.contact.contactId }),
    ]);

    const replay = await post(app, body);
    expect(replay.status).toBe(409);
  });
});
