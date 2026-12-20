import { afterEach, describe, expect, it } from 'vitest';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { WebSocket } from 'ws';

import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { ContactShareReadModel } from '../core/contact-share.js';
import { saveTasks } from '../core/task-persistence.js';
import { TaskStore } from '../core/tasks.js';
import { asNodeId } from '../remote/ids.js';
import type { ListCollaborationSharedTaskUpdatesResponse } from '../shared/contracts/collaboration-share.js';
import type { CollaborationAuthFailureDiagnostic } from '../shared/contracts/collaboration-profile.js';
import type { CollaborationAuditEvent } from '../shared/contracts/collaboration-audit.js';
import type { ContactShareEnvelope, ListSharedTasksApiResponse } from '../shared/contracts/contact-share.js';
import { startHttpAndWebSockets, type HttpAndWebSockets } from './bootstrap/start-http-and-websockets.js';
import {
  buildCollaborationDiagnostics,
  buildCollaborationHealthResponse,
  startConfiguredPrivateNetworkCollaborationListener,
  startPrivateNetworkCollaborationListener,
  type CollaborationListenerHandle,
} from './collaboration-listener.js';
import { readPrivateNetworkCollaborationConfig } from './collaboration-config.js';
import { startPrivateNetworkSharedTaskUpdatePoller } from './collaboration-update-poller.js';
import { CollaborationAuditLog } from './collaboration-audit-log.js';
import {
  collaborationDeviceRequestPayload,
  ContactIdentityStore,
} from './contact-identity-store.js';
import { CollaborationShareStore } from './collaboration-share-store.js';
import { createKookrServerInternal } from './index.js';
import { registerCollaborationPairingRoutes } from './routes/collaboration-pairing-routes.js';
import { registerContactShareRoutes } from './routes/contact-share-routes.js';
import type { KookrServerInternal } from './server-test-helpers.js';
import { projectTaskForRemoteShare } from './share-projection.js';

let normalServer: HttpAndWebSockets | undefined;
let collaborationListener: CollaborationListenerHandle | undefined;
let kookrServer: KookrServerInternal | undefined;

async function closeNormalServer(): Promise<void> {
  if (!normalServer) return;
  normalServer.terminalWss.close();
  normalServer.wss.close();
  await new Promise<void>((resolve) => normalServer?.httpServer.close(() => resolve()));
  normalServer = undefined;
}

async function closeKookrServer(): Promise<void> {
  if (!kookrServer) return;
  await kookrServer.close();
  kookrServer = undefined;
}

async function closeCollaborationListener(): Promise<void> {
  if (!collaborationListener) return;
  await collaborationListener.close();
  collaborationListener = undefined;
}

function listeningPort(handle: { httpServer?: { address(): unknown } }): number {
  const address = handle.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP listener');
  return address.port;
}

async function reservePort(): Promise<number> {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP listener');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

async function expectWebSocketRejected(url: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url);
    let opened = false;
    ws.on('open', () => {
      opened = true;
      ws.close();
      reject(new Error(`unexpected websocket open: ${url}`));
    });
    ws.on('error', () => {
      if (!opened) resolve();
    });
    ws.on('close', () => {
      if (!opened) resolve();
    });
  });
}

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
  audience: string;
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
    query: input.query ?? '',
    bodySha256: input.bodySha256 ?? createHash('sha256').update('').digest('hex'),
  }));
  signer.end();
  return signer.sign(input.privateKey, 'base64url');
}

function emptyBodySha256(): string {
  return createHash('sha256').update('').digest('hex');
}

function authHeaders(input: {
  privateKey: string;
  contactId: string;
  deviceId: string;
  audience: string;
  method: string;
  path: string;
  query?: string;
  bodySha256?: string;
  timestamp: string;
  nonce: string;
}): Record<string, string> {
  return {
    'x-kookr-contact-id': input.contactId,
    'x-kookr-device-id': input.deviceId,
    'x-kookr-request-timestamp': input.timestamp,
    'x-kookr-request-nonce': input.nonce,
    'x-kookr-request-signature': signDeviceRequest(input),
  };
}

async function postJson(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function auditEvents(path: string): Promise<CollaborationAuditEvent[]> {
  const raw = await readFile(path, 'utf-8');
  return raw.trim().split('\n').map((line) => JSON.parse(line) as CollaborationAuditEvent);
}

async function signedJson(input: {
  baseUrl: string;
  path: string;
  privateKey: string;
  contactId: string;
  deviceId: string;
  timestamp: string;
  nonce: string;
  body: unknown;
}): Promise<Response> {
  const body = JSON.stringify(input.body);
  return fetch(`${input.baseUrl}${input.path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...authHeaders({
        privateKey: input.privateKey,
        contactId: input.contactId,
        deviceId: input.deviceId,
        audience: input.baseUrl,
        method: 'POST',
        path: input.path,
        bodySha256: createHash('sha256').update(body).digest('hex'),
        timestamp: input.timestamp,
        nonce: input.nonce,
      }),
    },
    body,
  });
}

async function signedGet(input: {
  baseUrl: string;
  path: string;
  privateKey: string;
  contactId: string;
  deviceId: string;
  timestamp: string;
  nonce: string;
}): Promise<Response> {
  return fetch(`${input.baseUrl}${input.path}`, {
    headers: authHeaders({
      privateKey: input.privateKey,
      contactId: input.contactId,
      deviceId: input.deviceId,
      audience: input.baseUrl,
      method: 'GET',
      path: input.path,
      bodySha256: emptyBodySha256(),
      timestamp: input.timestamp,
      nonce: input.nonce,
    }),
  });
}

async function startRecipientContactShareServer(contactShare: ContactShareReadModel): Promise<HttpAndWebSockets> {
  const app = new Hono();
  registerContactShareRoutes(app, {
    contactShare,
    remoteShare: { csrfToken: 'csrf-private-network', client: null },
  } as never);
  return startHttpAndWebSockets({
    app,
    port: 0,
    host: '127.0.0.1',
    tasksFile: '/tmp/tasks.json',
    hooksDir: '/tmp/hooks',
    terminalBackend: new FakeTerminalBackend(),
    terminalDeps: {
      monitor: {} as never,
      abortPendingSuggestion: () => {},
      broadcastToAll: () => {},
      serverCwd: '/repo',
    },
    onDashboardConnection: (ws) => ws.close(),
  });
}

function disabledTestInterval(): {
  setIntervalImpl: typeof setInterval;
  clearIntervalImpl: typeof clearInterval;
} {
  return {
    setIntervalImpl: (() => 0 as unknown as ReturnType<typeof setInterval>) as typeof setInterval,
    clearIntervalImpl: (() => undefined) as typeof clearInterval,
  };
}

async function verifiedContact(input: {
  baseUrl: string;
  identityStore: ContactIdentityStore;
  initiatorPublicKey: string;
  recipientPublicKey: string;
  expiresAt: string;
  offerNonce: string;
  acceptNonce: string;
}): Promise<{ contactId: string; deviceId: string }> {
  const offerRes = await postJson(input.baseUrl, '/api/collaboration/pairing/offers', {
    publicKey: input.initiatorPublicKey,
    nonce: input.offerNonce,
    commitment: `${input.offerNonce}-commitment`,
    expiresAt: input.expiresAt,
    label: 'Jean desktop',
  });
  expect(offerRes.status).toBe(201);
  const offer = await offerRes.json() as { pairingId: string };
  const acceptedRes = await postJson(input.baseUrl, '/api/collaboration/pairing/accept', {
    pairingId: offer.pairingId,
    publicKey: input.recipientPublicKey,
    nonce: input.acceptNonce,
    commitment: `${input.acceptNonce}-commitment`,
    expiresAt: input.expiresAt,
    label: 'Alice laptop',
  });
  expect(acceptedRes.status).toBe(201);
  const pending = await acceptedRes.json() as {
    pairingId: string;
    verifiedFingerprint: string;
    verificationCode: string;
  };
  const verified = await input.identityStore.verifyAcceptedPairing({
    pairingId: pending.pairingId,
    verifiedFingerprint: pending.verifiedFingerprint,
    verificationCode: pending.verificationCode,
  });
  return {
    contactId: verified.contact.contactId,
    deviceId: verified.device.deviceId,
  };
}

afterEach(async () => {
  await closeKookrServer();
  await closeCollaborationListener();
  await closeNormalServer();
});

describe('private-network collaboration listener', () => {
  it('does not start when feature flags are disabled', async () => {
    const config = readPrivateNetworkCollaborationConfig({
      env: {},
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
    });

    collaborationListener = await startPrivateNetworkCollaborationListener(config);

    expect(collaborationListener.status).toBe('disabled');
    expect(collaborationListener.httpServer).toBeUndefined();
  });

  it('reports feature flags, profile state, and rollback behavior without secrets', () => {
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_PEER_BASE_URL: 'https://peer.example.test',
        KOOKR_COLLABORATION_EXPECTED_PEER_FINGERPRINT: 'fingerprint-only',
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now: () => new Date('2026-05-21T00:00:00.000Z'),
    });

    const health = buildCollaborationHealthResponse(config);

    expect(health.schemaVersion).toBe('collaboration-health.v1');
    expect(health.profileKind).toBe('privateNetwork');
    expect(health.featureFlags).toEqual({
      profiles: true,
      listener: true,
      privateNetwork: true,
      contactShareViewOnly: false,
    });
    expect(health.listener).toMatchObject({ enabled: true, url: 'http://127.0.0.1:4802' });
    expect(health.profile).toMatchObject({
      schemaVersion: 'private-network-profile.v1',
      peerBaseUrl: 'https://peer.example.test',
      expectedPeerFingerprint: 'fingerprint-only',
    });
    expect(health.health).toEqual({ state: 'ok', checkedAt: '2026-05-21T00:00:00.000Z' });
    expect(health.rollback).toEqual({
      disableFlags: ['privateNetwork', 'listener'],
      behavior: 'reject-new-collaboration-requests-preserve-state',
    });
    expect(JSON.stringify(health)).not.toContain('token');
    expect(JSON.stringify(health)).not.toContain('privateKey');
  });

  it('serves only collaboration bootstrap and health routes on a separate listener', async () => {
    const normalApp = new Hono();
    normalApp.get('/api/health', (c) => c.json({ status: 'normal' }));
    normalApp.post('/api/tasks', (c) => c.json({ created: true }));
    normalApp.get('/assets/app.js', (c) => c.text('dashboard asset'));

    normalServer = await startHttpAndWebSockets({
      app: normalApp,
      port: 0,
      host: '127.0.0.1',
      tasksFile: '/tmp/tasks.json',
      hooksDir: '/tmp/hooks',
      terminalBackend: new FakeTerminalBackend(),
      terminalDeps: {
        monitor: {} as never,
        abortPendingSuggestion: () => {},
        broadcastToAll: () => {},
        serverCwd: '/repo',
      },
      onDashboardConnection: (ws) => ws.close(),
    });

    const dashboardPort = listeningPort(normalServer);
    const collaborationConfigPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationConfigPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config);
    const collaborationPort = listeningPort(collaborationListener);

    expect(collaborationPort).toBe(collaborationConfigPort);
    expect(collaborationPort).not.toBe(dashboardPort);
    await expect(fetch(`http://127.0.0.1:${dashboardPort}/api/health`).then((r) => r.json()))
      .resolves.toEqual({ status: 'normal' });

    const baseUrl = `http://127.0.0.1:${collaborationPort}`;
    const health = await fetch(`${baseUrl}/api/collaboration/health`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({
      schemaVersion: 'collaboration-health.v1',
      listener: { enabled: true },
    });

    for (const request of [
      { path: '/api/tasks', init: { method: 'POST' } },
      { path: '/api/tasks/task-1', init: { method: 'DELETE' } },
      { path: '/api/settings', init: { method: 'PUT' } },
      { path: '/api/diagnostics/self', init: undefined },
      { path: '/api/share/task', init: { method: 'POST' } },
      { path: '/api/relay-connection', init: undefined },
      { path: '/api/projects', init: undefined },
      { path: '/api/schedules', init: undefined },
      { path: '/assets/app.js', init: undefined },
      { path: '/', init: undefined },
    ]) {
      const res = await fetch(`${baseUrl}${request.path}`, request.init);
      expect([404, 405]).toContain(res.status);
    }
    await expectWebSocketRejected(`ws://127.0.0.1:${collaborationPort}/ws`);
    await expectWebSocketRejected(`ws://127.0.0.1:${collaborationPort}/ws/terminal/session-1`);

    await expect(fetch(`${baseUrl}/api/collaboration/pairing/offers`, { method: 'POST' }).then(async (r) => ({
      status: r.status,
      body: await r.json(),
    }))).resolves.toEqual({ status: 400, body: { error: 'invalid-pairing-offer' } });

    await expect(fetch(`${baseUrl}/api/collaboration/pairing/accept`, { method: 'POST' }).then(async (r) => ({
      status: r.status,
      body: await r.json(),
    }))).resolves.toEqual({ status: 400, body: { error: 'invalid-pairing-accept' } });

    for (const request of [
      { path: '/api/collaboration/contact-share/invites', init: { method: 'POST' } },
      { path: '/api/collaboration/contact-share/decisions', init: { method: 'POST' } },
      { path: '/api/collaboration/shared-task-updates', init: undefined },
    ]) {
      const res = await fetch(`${baseUrl}${request.path}`, request.init);
      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: 'unverified-device' });
    }
  });

  it('pairs only after explicit fingerprint verification and gates peer routes by verified device signature', async () => {
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const identityStore = new ContactIdentityStore({ now });
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, { identityStore });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();

    const offerRes = await postJson(baseUrl, '/api/collaboration/pairing/offers', {
      publicKey: initiator.publicKey,
      nonce: 'offer-nonce',
      commitment: 'offer-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    expect(offerRes.status).toBe(201);
    const offer = await offerRes.json() as { pairingId: string; publicKey: string };
    expect(offer).toEqual(expect.objectContaining({
      schemaVersion: 'collaboration-pairing-offer.v1',
      publicKey: initiator.publicKey,
      nonce: 'offer-nonce',
      commitment: 'offer-commitment',
      label: 'Jean desktop',
    }));
    expect(JSON.stringify(offer)).not.toContain('private');

    const acceptDraft = {
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'accept-nonce',
      commitment: 'accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    };
    const acceptedRes = await postJson(baseUrl, '/api/collaboration/pairing/accept', {
      ...acceptDraft,
    });
    expect(acceptedRes.status).toBe(201);
    const pending = await acceptedRes.json() as {
      pairingId: string;
      verifiedFingerprint: string;
      verificationCode: string;
      trustState: string;
    };
    expect(pending).toEqual(expect.objectContaining({ trustState: 'pending-local-verification' }));
    const peerVerify = await postJson(baseUrl, '/api/collaboration/pairing/verify', {
      pairingId: pending.pairingId,
      verifiedFingerprint: pending.verifiedFingerprint,
      verificationCode: pending.verificationCode,
    });
    expect(peerVerify.status).toBe(404);

    const secondOffer = await identityStore.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'offer-nonce-2',
      commitment: 'offer-commitment-2',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    const verifiedDraft = {
      ...acceptDraft,
      pairingId: secondOffer.pairingId,
      nonce: 'accept-nonce-2',
      commitment: 'accept-commitment-2',
    };
    const acceptedRes2 = await postJson(baseUrl, '/api/collaboration/pairing/accept', {
      ...verifiedDraft,
    });
    expect(acceptedRes2.status).toBe(201);
    const pending2 = await acceptedRes2.json() as {
      pairingId: string;
      verifiedFingerprint: string;
      verificationCode: string;
    };
    const verified = await identityStore.verifyAcceptedPairing({
      pairingId: pending2.pairingId,
      verifiedFingerprint: pending2.verifiedFingerprint,
      verificationCode: pending2.verificationCode,
    });

    const auth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: baseUrl,
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256: emptyBodySha256(),
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'peer-route-nonce-1',
    };
    const signed = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({ privateKey: recipient.privateKey, ...auth }),
    });
    expect(signed.status).toBe(404);
    await expect(signed.json()).resolves.toEqual({ error: 'contact-share-view-only-disabled' });

    const replayed = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({ privateKey: recipient.privateKey, ...auth }),
    });
    expect(replayed.status).toBe(401);
    await expect(replayed.json()).resolves.toEqual({ error: 'replayed-device-signature' });

    const stale = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({
        privateKey: recipient.privateKey,
        ...auth,
        timestamp: '2026-05-20T23:00:00.000Z',
        nonce: 'peer-route-stale',
      }),
    });
    expect(stale.status).toBe(401);
    await expect(stale.json()).resolves.toEqual({ error: 'stale-device-signature' });

    const wrongPath = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({
        privateKey: recipient.privateKey,
        ...auth,
        path: '/api/collaboration/contact-share/invites',
        nonce: 'peer-route-wrong-path',
      }),
    });
    expect(wrongPath.status).toBe(401);
    await expect(wrongPath.json()).resolves.toEqual({ error: 'unverified-device' });

    const postBody = JSON.stringify({ envelope: 'ciphertext-only' });
    const postAuth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: baseUrl,
      method: 'POST',
      path: '/api/collaboration/contact-share/invites',
      bodySha256: createHash('sha256').update(postBody).digest('hex'),
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'peer-route-post',
    };
    const signedPost = await fetch(`${baseUrl}${postAuth.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders({ privateKey: recipient.privateKey, ...postAuth }),
      },
      body: postBody,
    });
    expect(signedPost.status).toBe(404);
    await expect(signedPost.json()).resolves.toEqual({ error: 'contact-share-view-only-disabled' });

    const tamperedPost = await fetch(`${baseUrl}${postAuth.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders({ privateKey: recipient.privateKey, ...postAuth, nonce: 'peer-route-post-tampered' }),
      },
      body: JSON.stringify({ envelope: 'different-ciphertext' }),
    });
    expect(tamperedPost.status).toBe(401);
    await expect(tamperedPost.json()).resolves.toEqual({ error: 'unverified-device' });

    await identityStore.revokeDevice(auth.contactId, auth.deviceId);
    const revokedAuth = { ...auth, nonce: 'peer-route-nonce-2' };
    const revoked = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({ privateKey: recipient.privateKey, ...revokedAuth }),
    });
    expect(revoked.status).toBe(401);
    await expect(revoked.json()).resolves.toEqual({ error: 'unverified-device' });
  });

  it('loads persisted trust when the configured listener restarts', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-listener-'));
    const collaborationPort = await reservePort();
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const initiator = keyPair();
    const recipient = keyPair();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    collaborationListener = await startConfiguredPrivateNetworkCollaborationListener({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      kookrDir,
    });
    const baseUrl = `http://127.0.0.1:${collaborationPort}`;

    const offerRes = await postJson(baseUrl, '/api/collaboration/pairing/offers', {
      publicKey: initiator.publicKey,
      nonce: 'persisted-offer-nonce',
      commitment: 'persisted-offer-commitment',
      expiresAt,
      label: 'Jean desktop',
    });
    expect(offerRes.status).toBe(201);
    const offer = await offerRes.json() as { pairingId: string };
    const acceptedRes = await postJson(baseUrl, '/api/collaboration/pairing/accept', {
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'persisted-accept-nonce',
      commitment: 'persisted-accept-commitment',
      expiresAt,
      label: 'Alice laptop',
    });
    expect(acceptedRes.status).toBe(201);
    const pending = await acceptedRes.json() as {
      pairingId: string;
      verifiedFingerprint: string;
      verificationCode: string;
    };

    const localApp = new Hono();
    registerCollaborationPairingRoutes(localApp, {
      kookrDir,
      remoteShare: { csrfToken: 'csrf-local', client: null },
    } as never);
    const missingCsrf = await localApp.request('http://localhost/api/collaboration/pairing/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({
        pairingId: pending.pairingId,
        verifiedFingerprint: pending.verifiedFingerprint,
        verificationCode: pending.verificationCode,
      }),
    });
    expect(missingCsrf.status).toBe(403);
    await expect(missingCsrf.json()).resolves.toEqual({ error: 'invalid-csrf-token' });

    const localVerify = await localApp.request('http://localhost/api/collaboration/pairing/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: 'http://localhost',
        'x-kookr-csrf': 'csrf-local',
      },
      body: JSON.stringify({
        pairingId: pending.pairingId,
        verifiedFingerprint: pending.verifiedFingerprint,
        verificationCode: pending.verificationCode,
      }),
    });
    expect(localVerify.status).toBe(201);
    const verified = await localVerify.json() as {
      contact: { contactId: string };
      device: { deviceId: string };
    };

    const repeatVerify = await localApp.request('http://localhost/api/collaboration/pairing/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: 'http://localhost',
        'x-kookr-csrf': 'csrf-local',
      },
      body: JSON.stringify({
        pairingId: pending.pairingId,
        verifiedFingerprint: pending.verifiedFingerprint,
        verificationCode: pending.verificationCode,
      }),
    });
    expect(repeatVerify.status).toBe(409);
    await closeCollaborationListener();

    collaborationListener = await startConfiguredPrivateNetworkCollaborationListener({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      kookrDir,
    });

    const auth = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      audience: baseUrl,
      method: 'GET',
      path: '/api/collaboration/shared-task-updates',
      bodySha256: emptyBodySha256(),
      timestamp: new Date().toISOString(),
      nonce: 'persisted-route-nonce',
    };
    const signed = await fetch(`${baseUrl}${auth.path}`, {
      headers: authHeaders({ privateKey: recipient.privateKey, ...auth }),
    });
    expect(signed.status).toBe(404);
    await expect(signed.json()).resolves.toEqual({ error: 'contact-share-view-only-disabled' });
  });

  it('reports sanitized diagnostics for pairing, sharing, and auth failures', async () => {
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const identityStore = new ContactIdentityStore({ now });
    const shareStore = new CollaborationShareStore({ now, taskExists: (taskId) => taskId === 'task-1' });
    const auditLog = new CollaborationAuditLog({ now });
    let lastAuthFailure: CollaborationAuthFailureDiagnostic | undefined;
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
        KOOKR_COLLABORATION_PEER_BASE_URL: 'https://peer.example.test',
        KOOKR_COLLABORATION_EXPECTED_PEER_FINGERPRINT: 'expected-fingerprint',
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
      auditLog,
      recordAuthFailure: (failure) => {
        lastAuthFailure = failure;
      },
    });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const diagnostics = () => buildCollaborationDiagnostics({
      config,
      listenerStatus: 'listening',
      trust: identityStore.diagnostics(),
      shares: shareStore.diagnostics(),
      audit: auditLog.status(),
      ...(lastAuthFailure ? { lastAuthFailure } : {}),
      now,
    });

    const unauthenticatedHealth = await fetch(`${baseUrl}/api/collaboration/health`);
    const healthBody = await unauthenticatedHealth.json() as { diagnostics?: unknown; health: { state: string } };
    expect(healthBody.health.state).toBe('ok');
    expect(healthBody.diagnostics).toBeUndefined();

    const initial = diagnostics();
    expect(initial.summary.state).toBe('unpaired');
    expect(initial.listener).toMatchObject({ status: 'listening', url: baseUrl });
    expect(initial.profile).toMatchObject({
      peerBaseUrl: 'https://peer.example.test',
      expectedPeerFingerprintConfigured: true,
    });
    expect(initial.trust.verifiedDevices).toBe(0);
    expect(initial.shares.activeGrants).toBe(0);
    const localApp = new Hono();
    registerCollaborationPairingRoutes(localApp, {
      collaborationDiagnostics: { get: async () => diagnostics() },
      remoteShare: { csrfToken: 'csrf-local', client: null },
    } as never);
    const localDiagnostics = await localApp.request('http://localhost/api/collaboration/diagnostics');
    expect(localDiagnostics.status).toBe(200);
    await expect(localDiagnostics.json()).resolves.toMatchObject({
      summary: { state: 'unpaired' },
      profile: { peerBaseUrl: 'https://peer.example.test' },
    });

    const rejected = await fetch(`${baseUrl}/api/collaboration/shared-task-updates`);
    expect(rejected.status).toBe(401);
    const rejectedDiagnostics = diagnostics();
    expect(rejectedDiagnostics.lastAuthFailure).toEqual(expect.objectContaining({
      reason: 'unverified-device',
      path: '/api/collaboration/shared-task-updates',
      contactIdPresent: false,
      deviceIdPresent: false,
    }));

    const initiator = keyPair();
    const recipient = keyPair();
    const principal = await verifiedContact({
      baseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'diagnostics-offer',
      acceptNonce: 'diagnostics-accept',
    });
    const pairedDiagnostics = diagnostics();
    expect(pairedDiagnostics.summary.state).toBe('configured');
    expect(pairedDiagnostics.trust.verifiedDevices).toBe(1);

    const invite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      capabilities: ['viewTask'],
    });
    const acceptRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'diagnostics-accept-invite',
      body: { inviteId: invite.inviteId, decision: 'accept' },
    });
    expect(acceptRes.status).toBe(200);

    const sharingDiagnostics = diagnostics();
    expect(sharingDiagnostics.summary.state).toBe('sharing');
    expect(sharingDiagnostics.shares.activeGrants).toBe(1);
    expect(sharingDiagnostics.audit.writable).toBe(true);
    expect(JSON.stringify(sharingDiagnostics)).not.toContain(recipient.privateKey);
    expect(JSON.stringify(sharingDiagnostics)).not.toContain('BEGIN PRIVATE KEY');
  });

  it('surfaces auditUnavailable diagnostics when metadata audit writes fail', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-audit-fail-'));
    const invalidParent = join(kookrDir, 'audit-parent-is-file');
    await writeFile(invalidParent, 'not a directory');
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const auditLog = new CollaborationAuditLog({
      filePath: join(invalidParent, 'collaboration-audit.jsonl'),
      now,
    });
    const identityStore = new ContactIdentityStore({ now, auditLog });
    const shareStore = new CollaborationShareStore({ now, auditLog, taskExists: () => true });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
      auditLog,
    });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();

    const offerRes = await postJson(baseUrl, '/api/collaboration/pairing/offers', {
      publicKey: initiator.publicKey,
      nonce: 'audit-fail-offer',
      commitment: 'audit-fail-offer-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    expect(offerRes.status).toBe(201);

    const health = await fetch(`${baseUrl}/api/collaboration/health`);
    const healthBody = await health.json() as { diagnostics?: unknown; health: { state: string } };
    expect(healthBody.health.state).toBe('notConfigured');
    expect(healthBody.diagnostics).toBeUndefined();

    const diagnostics = buildCollaborationDiagnostics({
      config,
      listenerStatus: 'listening',
      trust: identityStore.diagnostics(),
      shares: shareStore.diagnostics(),
      audit: auditLog.status(),
      now,
    });
    expect(diagnostics.profile.health.state).toBe('auditUnavailable');
    expect(diagnostics.summary.state).toBe('unhealthy');
    expect(diagnostics.audit.writable).toBe(false);
    expect(diagnostics.audit.lastFailure?.reason).toMatch(/EEXIST|ENOTDIR/);
    expect(diagnostics.operatorErrors).toContainEqual(expect.objectContaining({ code: 'audit-unavailable' }));
  });

  it('creates a view-only Contact Share grant for a verified device and persists audit metadata', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-share-'));
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const auditLog = new CollaborationAuditLog({ kookrDir, now });
    const identityStore = new ContactIdentityStore({ kookrDir, now, auditLog });
    const shareStore = new CollaborationShareStore({
      kookrDir,
      now,
      auditLog,
      taskExists: (taskId) => taskId === 'task-1',
    });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
      auditLog,
      taskExists: (taskId) => taskId === 'task-1',
    });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const principal = await verifiedContact({
      baseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'share-offer',
      acceptNonce: 'share-accept',
    });

    const rejectedRequest = await fetch(`${baseUrl}/api/collaboration/contact-share/invites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-1', capabilities: ['viewTask'] }),
    });
    expect(rejectedRequest.status).toBe(401);

    const inviteRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/invites',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'invite-nonce',
      body: { taskId: 'remote-task-1', capabilities: ['viewTask'] },
    });
    expect(inviteRes.status).toBe(201);
    const inboundInviteBody = await inviteRes.json() as { invite: { inviteId: string; capabilities: string[]; direction: string; status: string } };
    expect(inboundInviteBody.invite).toEqual(expect.objectContaining({
      direction: 'inbound',
      status: 'pending',
      capabilities: ['viewTask'],
    }));
    const inboundAccept = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'inbound-accept-nonce',
      body: { inviteId: inboundInviteBody.invite.inviteId, decision: 'accept' },
    });
    expect(inboundAccept.status).toBe(409);
    await expect(inboundAccept.json()).resolves.toEqual({ error: 'contact-share-grant-not-local' });

    await expect(shareStore.createOutboundInvite(principal, {
      taskId: 'missing-task',
      capabilities: ['viewTask'],
    })).rejects.toMatchObject({ code: 'task-not-found', status: 404 });

    const outboundInvite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      expiresAt: '2026-05-21T00:05:00.000Z',
      capabilities: ['viewTask'],
    });
    expect(JSON.stringify(outboundInvite)).not.toContain('terminal');

    const acceptRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'accept-invite-nonce',
      body: { inviteId: outboundInvite.inviteId, decision: 'accept' },
    });
    expect(acceptRes.status).toBe(200);
    const accepted = await acceptRes.json() as {
      invite: { status: string; grantId: string };
      grant: { grantId: string; capabilities: string[]; principal: { contactId: string; deviceId: string }; subject: { taskId: string } };
    };
    expect(accepted.invite.status).toBe('accepted');
    expect(accepted.grant).toEqual(expect.objectContaining({
      capabilities: ['viewTask'],
      principal: { kind: 'contact-device', ...principal },
      subject: { kind: 'task', taskId: 'task-1' },
    }));

    const reloaded = new CollaborationShareStore({ kookrDir, now });
    await reloaded.load();
    expect(reloaded.getGrant(accepted.grant.grantId)).toEqual(expect.objectContaining({
      grantId: accepted.grant.grantId,
      capabilities: ['viewTask'],
    }));
    const audit = await auditEvents(join(kookrDir, 'collaboration-audit.jsonl'));
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'policy.denied',
        decision: 'denied',
        actor: { kind: 'unknown-peer', contactIdPresent: false, deviceIdPresent: false },
        reason: 'unverified-device',
      }),
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'share.sent',
        taskId: 'task-1',
        shareId: outboundInvite.inviteId,
        actor: { kind: 'contact-device', ...principal },
      }),
      expect.objectContaining({
        schemaVersion: 'collaboration-audit.v1',
        event: 'share.accepted',
        taskId: 'task-1',
        shareId: outboundInvite.inviteId,
        grantId: accepted.grant.grantId,
        actor: { kind: 'contact-device', ...principal },
      }),
    ]));
    for (const row of audit) {
      expect(row.auditEventId).toMatch(/^collab-audit-/);
      expect(row.ts).toBe('2026-05-21T00:00:00.000Z');
      expect(row.ownerNodeId).toBe('local-owner-node');
      expect(row.transportKind).toBe('privateNetwork');
    }
    expect(JSON.stringify(audit)).not.toContain('privateKey');
  });

  it('exchanges safe task projections between two local servers without loading the relay path', async () => {
    let currentTime = new Date('2026-05-21T00:00:00.000Z');
    const now = () => currentTime;
    const ownerTaskStore = new TaskStore();
    const ownerTask = ownerTaskStore.createTask({ prompt: 'do not leak github_pat_secret', cwd: '/private/project' });
    ownerTaskStore.renameTask(ownerTask.id, 'Fix auth regression');
    ownerTaskStore.startTask(ownerTask.id);
    const identityStore = new ContactIdentityStore({ now });
    const shareStore = new CollaborationShareStore({ now, taskExists: (taskId) => Boolean(ownerTaskStore.getTask(taskId)) });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
      taskExists: (taskId) => Boolean(ownerTaskStore.getTask(taskId)),
      projectTaskForShare: (taskId) => {
        const task = ownerTaskStore.getTask(taskId);
        return task ? projectTaskForRemoteShare(task, { nodeId: asNodeId('kookr-node-owner') }) : null;
      },
    });
    const ownerBaseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const principal = await verifiedContact({
      baseUrl: ownerBaseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'updates-offer',
      acceptNonce: 'updates-accept',
    });
    const invite = await shareStore.createOutboundInvite(principal, {
      taskId: ownerTask.id,
      capabilities: ['viewTask'],
    });
    const accept = await signedJson({
      baseUrl: ownerBaseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'updates-accept-decision',
      body: { inviteId: invite.inviteId, decision: 'accept' },
    });
    expect(accept.status).toBe(200);

    const recipientContactShare = new ContactShareReadModel();
    const envelope: ContactShareEnvelope = {
      schemaVersion: 'contact-share-envelope.v1',
      envelopeId: 'env-private-network-share',
      shareId: invite.inviteId,
      decisionVersion: 1,
      senderContactId: 'owner-contact',
      recipientContactId: principal.contactId,
      recipientDeviceId: principal.deviceId,
      kind: 'share.invite',
      createdAt: '2026-05-21T00:00:00.000Z',
      ciphertext: 'sealed:private-network-invite',
      senderSignature: 'sig:private-network-owner',
      ...(invite.expiresAt ? { expiresAt: invite.expiresAt } : {}),
    };
    recipientContactShare.ingestEncryptedEnvelope(envelope);
    recipientContactShare.recordDecryptedInvite({
      shareId: invite.inviteId,
      ownerContactId: 'owner-contact',
      ownerDisplayName: 'Jean',
      ownerNodeLabel: 'desktop',
      originNodeId: asNodeId('kookr-node-owner'),
      remoteTaskId: ownerTask.id,
      taskLabel: 'Waiting for first update',
      grants: ['view'],
      remoteStatus: 'open',
    });
    expect(recipientContactShare.acceptShare(invite.inviteId, principal.deviceId, now())).toEqual(expect.objectContaining({
      sharedTaskId: `shared:${invite.inviteId}`,
    }));
    normalServer = await startRecipientContactShareServer(recipientContactShare);
    const recipientBaseUrl = `http://127.0.0.1:${listeningPort(normalServer)}`;
    const recipientConfig = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_PEER_BASE_URL: ownerBaseUrl,
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: listeningPort(normalServer),
      now,
    });
    const recipientPoller = startPrivateNetworkSharedTaskUpdatePoller({
      config: recipientConfig,
      env: {
        KOOKR_COLLABORATION_UPDATE_POLLING: 'true',
        KOOKR_COLLABORATION_LOCAL_CONTACT_ID: principal.contactId,
        KOOKR_COLLABORATION_LOCAL_DEVICE_ID: principal.deviceId,
        KOOKR_COLLABORATION_LOCAL_PRIVATE_KEY_PEM: recipient.privateKey,
      },
      contactShare: recipientContactShare,
      now,
      ...disabledTestInterval(),
    });

    const firstUpdateRes = await signedGet({
      baseUrl: ownerBaseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'updates-get-1',
    });
    expect(firstUpdateRes.status).toBe(200);
    const firstUpdate = await firstUpdateRes.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(firstUpdate).toEqual({
      schemaVersion: 'collaboration-shared-task-updates.v1',
      updates: [
        expect.objectContaining({
          inviteId: invite.inviteId,
          projection: expect.objectContaining({
            schemaVersion: 'remote-task-projection.v1',
            taskId: ownerTask.id,
            taskLabel: 'Fix auth regression',
            status: 'inProgress',
          }),
        }),
      ],
      removals: [],
    });
    expect(JSON.stringify(firstUpdate)).not.toContain('/private/project');
    expect(JSON.stringify(firstUpdate)).not.toContain('github_pat_secret');
    expect(JSON.stringify(firstUpdate)).not.toContain('terminal');
    await expect(recipientPoller.pollOnce()).resolves.toBe(1);
    const listedAfterFirst = await fetch(`${recipientBaseUrl}/api/contact-share/shared-tasks`);
    await expect(listedAfterFirst.json() as Promise<ListSharedTasksApiResponse>).resolves.toEqual({
      sharedTasks: [
        expect.objectContaining({
          kind: 'shared-task',
          sharedTaskId: `shared:${invite.inviteId}`,
          remoteTaskId: ownerTask.id,
          localDisplayLabel: 'Fix auth regression',
          remoteStatus: 'inProgress',
        }),
      ],
    });

    ownerTaskStore.completeTask(ownerTask.id);
    currentTime = new Date('2026-05-21T00:01:00.000Z');
    const completedRes = await signedGet({
      baseUrl: ownerBaseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:01:00.000Z',
      nonce: 'updates-get-2',
    });
    const completed = await completedRes.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(completed.updates[0]?.projection.status).toBe('completed');
    await expect(recipientPoller.pollOnce()).resolves.toBe(1);

    const revoke = await signedJson({
      baseUrl: ownerBaseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:01:00.000Z',
      nonce: 'updates-revoke',
      body: { inviteId: invite.inviteId, decision: 'revoke' },
    });
    expect(revoke.status).toBe(200);
    ownerTaskStore.reopenTask(ownerTask.id);
    currentTime = new Date('2026-05-21T00:02:00.000Z');
    const revokedRes = await signedGet({
      baseUrl: ownerBaseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:02:00.000Z',
      nonce: 'updates-get-revoked',
    });
    const revokedUpdates = await revokedRes.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(revokedUpdates.updates).toEqual([]);
    expect(revokedUpdates.removals).toEqual([
      expect.objectContaining({
        inviteId: invite.inviteId,
        reason: 'revoked',
      }),
    ]);
    await expect(recipientPoller.pollOnce()).resolves.toBe(1);
    recipientPoller.stop();
    expect(recipientContactShare.listSharedTasks(now())).toEqual([]);
  });

  it('projects persisted task shares through the configured Kookr server listener', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-server-'));
    const tasksFile = join(kookrDir, 'tasks.json');
    const collaborationPort = await reservePort();
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const ownerTasks = new TaskStore();
    const ownerTask = ownerTasks.createTask({ prompt: 'secret prompt', cwd: '/private/project' });
    ownerTasks.renameTask(ownerTask.id, 'Production-wired task');
    ownerTasks.startTask(ownerTask.id);
    await saveTasks(ownerTasks.listTasks(), tasksFile);

    const identityStore = new ContactIdentityStore({ kookrDir, now });
    const initiator = keyPair();
    const recipient = keyPair();
    const offer = await identityStore.createPairingOffer({
      publicKey: initiator.publicKey,
      nonce: 'server-offer',
      commitment: 'server-offer-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Jean desktop',
    });
    const accepted = await identityStore.acceptPairingOffer({
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'server-accept',
      commitment: 'server-accept-commitment',
      expiresAt: '2026-05-21T00:10:00.000Z',
      label: 'Alice laptop',
    });
    const verified = await identityStore.verifyAcceptedPairing({
      pairingId: accepted.pairingId,
      verifiedFingerprint: accepted.verifiedFingerprint,
      verificationCode: accepted.verificationCode,
    });
    const principal = {
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
    };
    const shareStore = new CollaborationShareStore({ kookrDir, now, taskExists: (taskId) => taskId === ownerTask.id });
    const invite = await shareStore.createOutboundInvite(principal, {
      taskId: ownerTask.id,
      capabilities: ['viewTask'],
    });
    await shareStore.decide(principal, { inviteId: invite.inviteId, decision: 'accept' });

    const previousEnv = {
      KOOKR_COLLABORATION_PROFILES: process.env.KOOKR_COLLABORATION_PROFILES,
      KOOKR_COLLABORATION_LISTENER: process.env.KOOKR_COLLABORATION_LISTENER,
      KOOKR_COLLABORATION_PRIVATE_NETWORK: process.env.KOOKR_COLLABORATION_PRIVATE_NETWORK,
      KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: process.env.KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY,
      KOOKR_COLLABORATION_PORT: process.env.KOOKR_COLLABORATION_PORT,
    };
    try {
      process.env.KOOKR_COLLABORATION_PROFILES = 'true';
      process.env.KOOKR_COLLABORATION_LISTENER = 'true';
      process.env.KOOKR_COLLABORATION_PRIVATE_NETWORK = 'true';
      process.env.KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY = 'true';
      process.env.KOOKR_COLLABORATION_PORT = String(collaborationPort);
      kookrServer = await createKookrServerInternal({
        port: 0,
        host: '127.0.0.1',
        kookrDir,
        tasksFile,
        hooksDir: join(kookrDir, 'hooks'),
        settingsDir: join(kookrDir, 'settings'),
        serverCwd: '/test/cwd',
        frontendDir: join(kookrDir, 'frontend'),
        saveIntervalMs: 600_000,
        livenessIntervalMs: 600_000,
        terminalBackend: new FakeTerminalBackend(),
        claudeDir: join(kookrDir, 'claude'),
      });
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const baseUrl = `http://127.0.0.1:${collaborationPort}`;
    const updatesRes = await signedGet({
      baseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: new Date().toISOString(),
      nonce: 'server-wiring-updates',
    });
    expect(updatesRes.status).toBe(200);
    const updates = await updatesRes.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(updates.updates).toEqual([
      expect.objectContaining({
        inviteId: invite.inviteId,
        projection: expect.objectContaining({
          nodeId: expect.stringMatching(/^kookr-private-node-/),
          taskId: ownerTask.id,
          taskLabel: 'Production-wired task',
          status: 'inProgress',
        }),
      }),
    ]);
    expect(updates.removals).toEqual([]);
    expect(updates.updates[0]?.projection.nodeId).toBeDefined();
    expect(JSON.stringify(updates)).not.toContain('/private/project');
    expect(JSON.stringify(updates)).not.toContain('secret prompt');
  }, 15_000);

  it('shares one ContactIdentityStore between pairing verify, diagnostics, and the live listener', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-shared-store-'));
    const tasksFile = join(kookrDir, 'tasks.json');
    const collaborationPort = await reservePort();
    const previousEnv = {
      KOOKR_COLLABORATION_PROFILES: process.env.KOOKR_COLLABORATION_PROFILES,
      KOOKR_COLLABORATION_LISTENER: process.env.KOOKR_COLLABORATION_LISTENER,
      KOOKR_COLLABORATION_PRIVATE_NETWORK: process.env.KOOKR_COLLABORATION_PRIVATE_NETWORK,
      KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: process.env.KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY,
      KOOKR_COLLABORATION_PORT: process.env.KOOKR_COLLABORATION_PORT,
    };
    try {
      process.env.KOOKR_COLLABORATION_PROFILES = 'true';
      process.env.KOOKR_COLLABORATION_LISTENER = 'true';
      process.env.KOOKR_COLLABORATION_PRIVATE_NETWORK = 'true';
      process.env.KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY = 'true';
      process.env.KOOKR_COLLABORATION_PORT = String(collaborationPort);
      kookrServer = await createKookrServerInternal({
        port: 0,
        host: '127.0.0.1',
        kookrDir,
        tasksFile,
        hooksDir: join(kookrDir, 'hooks'),
        settingsDir: join(kookrDir, 'settings'),
        serverCwd: '/test/cwd',
        frontendDir: join(kookrDir, 'frontend'),
        saveIntervalMs: 600_000,
        livenessIntervalMs: 600_000,
        terminalBackend: new FakeTerminalBackend(),
        claudeDir: join(kookrDir, 'claude'),
      });
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const baseUrl = `http://127.0.0.1:${collaborationPort}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const offerRes = await postJson(baseUrl, '/api/collaboration/pairing/offers', {
      publicKey: initiator.publicKey,
      nonce: 'live-offer-nonce',
      commitment: 'live-offer-commitment',
      expiresAt,
      label: 'Jean desktop',
    });
    expect(offerRes.status).toBe(201);
    const offer = await offerRes.json() as { pairingId: string };

    const acceptedRes = await postJson(baseUrl, '/api/collaboration/pairing/accept', {
      pairingId: offer.pairingId,
      publicKey: recipient.publicKey,
      nonce: 'live-accept-nonce',
      commitment: 'live-accept-commitment',
      expiresAt,
      label: 'Alice laptop',
    });
    expect(acceptedRes.status).toBe(201);
    const pending = await acceptedRes.json() as {
      pairingId: string;
      verifiedFingerprint: string;
      verificationCode: string;
    };

    const dashboardAddress = kookrServer.httpServer.address();
    if (!dashboardAddress || typeof dashboardAddress === 'string') {
      throw new Error('Expected dashboard httpServer to be bound to a TCP port');
    }
    const dashboardUrl = `http://127.0.0.1:${dashboardAddress.port}`;
    const csrfRes = await fetch(`${dashboardUrl}/api/share/csrf-token`);
    expect(csrfRes.status).toBe(200);
    const { csrfToken } = await csrfRes.json() as { csrfToken: string };

    const verifyRes = await fetch(`${dashboardUrl}/api/collaboration/pairing/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: dashboardUrl,
        'x-kookr-csrf': csrfToken,
      },
      body: JSON.stringify({
        pairingId: pending.pairingId,
        verifiedFingerprint: pending.verifiedFingerprint,
        verificationCode: pending.verificationCode,
      }),
    });
    expect(verifyRes.status).toBe(201);
    const verified = await verifyRes.json() as {
      contact: { contactId: string };
      device: { deviceId: string };
    };

    const diagnosticsRes = await fetch(`${dashboardUrl}/api/collaboration/diagnostics`);
    expect(diagnosticsRes.status).toBe(200);
    await expect(diagnosticsRes.json()).resolves.toMatchObject({
      summary: { state: 'configured' },
      trust: { trustedContacts: 1, verifiedDevices: 1 },
    });

    // Without restarting the listener, the newly verified device authenticates immediately.
    const firstSigned = await signedGet({
      baseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      timestamp: new Date().toISOString(),
      nonce: 'live-auth-nonce-1',
    });
    expect(firstSigned.status).toBe(200);

    // A later listener mutation must not overwrite disk with a pre-verification snapshot.
    const secondOfferRes = await postJson(baseUrl, '/api/collaboration/pairing/offers', {
      publicKey: keyPair().publicKey,
      nonce: 'live-second-offer',
      commitment: 'live-second-commitment',
      expiresAt,
      label: 'Second offer',
    });
    expect(secondOfferRes.status).toBe(201);

    const persisted = JSON.parse(await readFile(join(kookrDir, 'collaboration-identities.json'), 'utf-8')) as {
      contacts: Array<{ contactId: string }>;
      acceptedAuthNonces: Array<{ nonce: string }>;
    };
    expect(persisted.contacts.map((c) => c.contactId)).toEqual([verified.contact.contactId]);
    expect(persisted.acceptedAuthNonces.map((n) => n.nonce)).toContain('live-auth-nonce-1');

    const secondSigned = await signedGet({
      baseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      contactId: verified.contact.contactId,
      deviceId: verified.device.deviceId,
      timestamp: new Date().toISOString(),
      nonce: 'live-auth-nonce-2',
    });
    expect(secondSigned.status).toBe(200);
  }, 15_000);

  it('rejects unpaired devices and prevents declined or expired invites from creating grants', async () => {
    let currentTime = new Date('2026-05-21T00:00:00.000Z');
    const now = () => currentTime;
    const identityStore = new ContactIdentityStore({ now });
    const shareStore = new CollaborationShareStore({ now, taskExists: () => true });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, { identityStore, shareStore });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const stranger = keyPair();
    const principal = await verifiedContact({
      baseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'reject-offer',
      acceptNonce: 'reject-accept',
    });

    const unpaired = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/invites',
      privateKey: stranger.privateKey,
      contactId: 'contact-missing',
      deviceId: 'device-missing',
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'unpaired-nonce',
      body: { taskId: 'task-1', capabilities: ['viewTask'] },
    });
    expect(unpaired.status).toBe(401);
    await expect(unpaired.json()).resolves.toEqual({ error: 'unverified-device' });

    const declinedInvite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      capabilities: ['viewTask'],
    });
    const decline = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'decline-decision',
      body: { inviteId: declinedInvite.inviteId, decision: 'decline' },
    });
    expect(decline.status).toBe(200);
    await expect(decline.json()).resolves.toEqual({
      invite: expect.objectContaining({ status: 'declined' }),
    });
    const acceptDeclined = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'accept-declined',
      body: { inviteId: declinedInvite.inviteId, decision: 'accept' },
    });
    expect(acceptDeclined.status).toBe(409);
    await expect(acceptDeclined.json()).resolves.toEqual({ error: 'contact-share-declined' });

    const expiringInvite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      expiresAt: '2026-05-21T00:01:00.000Z',
      capabilities: ['viewTask'],
    });
    currentTime = new Date('2026-05-21T00:02:00.000Z');
    const expiredAccept = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:02:00.000Z',
      nonce: 'expired-accept',
      body: { inviteId: expiringInvite.inviteId, decision: 'accept' },
    });
    expect(expiredAccept.status).toBe(410);
    await expect(expiredAccept.json()).resolves.toEqual({ error: 'contact-share-invite-expired' });

    currentTime = new Date('2026-05-21T00:00:00.000Z');
    const acceptedInvite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      expiresAt: '2026-05-21T00:01:00.000Z',
      capabilities: ['viewTask'],
    });
    const acceptedGrant = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'short-lived-accept',
      body: { inviteId: acceptedInvite.inviteId, decision: 'accept' },
    });
    const acceptedGrantBody = await acceptedGrant.json() as { grant: { grantId: string } };
    currentTime = new Date('2026-05-21T00:02:00.000Z');
    expect(shareStore.getGrant(acceptedGrantBody.grant.grantId)).toBeUndefined();
    const expiredUpdates = await signedGet({
      baseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:02:00.000Z',
      nonce: 'short-lived-updates',
    });
    expect(expiredUpdates.status).toBe(200);
    const expiredUpdatesBody = await expiredUpdates.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(expiredUpdatesBody.updates).toEqual([]);
    expect(expiredUpdatesBody.removals).toEqual([
      expect.objectContaining({
        inviteId: acceptedInvite.inviteId,
        reason: 'expired',
      }),
    ]);
  });

  it('persists revocation tombstones so stale invites and cached grants cannot resurrect access', async () => {
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-collaboration-revoke-'));
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const identityStore = new ContactIdentityStore({ kookrDir, now });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    const shareStore = new CollaborationShareStore({ kookrDir, now, taskExists: () => true });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
    });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const principal = await verifiedContact({
      baseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'revoke-offer',
      acceptNonce: 'revoke-accept',
    });

    const invite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      capabilities: ['viewTask'],
    });
    const acceptRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'revoke-accept-invite',
      body: { inviteId: invite.inviteId, decision: 'accept' },
    });
    const accepted = await acceptRes.json() as { grant: { grantId: string } };
    const revokeRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'revoke-decision',
      body: { inviteId: invite.inviteId, decision: 'revoke' },
    });
    expect(revokeRes.status).toBe(200);
    const revoked = await revokeRes.json() as { invite: { status: string }; tombstone: { grantId: string; policyVersion: number } };
    expect(revoked.invite.status).toBe('revoked');
    expect(revoked.tombstone).toEqual(expect.objectContaining({
      grantId: accepted.grant.grantId,
      policyVersion: 2,
    }));

    await closeCollaborationListener();
    const reloaded = new CollaborationShareStore({ kookrDir });
    await reloaded.load();
    expect(reloaded.getGrant(accepted.grant.grantId)).toBeUndefined();
    expect(reloaded.listTombstones()).toEqual([
      expect.objectContaining({ grantId: accepted.grant.grantId, inviteId: invite.inviteId }),
    ]);

    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore: new CollaborationShareStore({ kookrDir, now, taskExists: () => true }),
    });
    const staleAccept = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'stale-reaccept',
      body: { inviteId: invite.inviteId, decision: 'accept' },
    });
    expect(staleAccept.status).toBe(410);
    await expect(staleAccept.json()).resolves.toEqual({ error: 'contact-share-revoked' });

    const audit = await readFile(join(kookrDir, 'collaboration-audit.jsonl'), 'utf-8');
    expect(audit).toContain('"event":"share.revoked"');
  });

  it('streams removals for revoked pending private-network shares', async () => {
    const now = () => new Date('2026-05-21T00:00:00.000Z');
    const identityStore = new ContactIdentityStore({ now });
    const shareStore = new CollaborationShareStore({ now, taskExists: () => true });
    const collaborationPort = await reservePort();
    const config = readPrivateNetworkCollaborationConfig({
      env: {
        KOOKR_COLLABORATION_PROFILES: 'true',
        KOOKR_COLLABORATION_LISTENER: 'true',
        KOOKR_COLLABORATION_PRIVATE_NETWORK: 'true',
        KOOKR_COLLABORATION_CONTACT_SHARE_VIEW_ONLY: 'true',
        KOOKR_COLLABORATION_PORT: String(collaborationPort),
      },
      dashboardHost: '127.0.0.1',
      dashboardPort: 4801,
      now,
    });
    collaborationListener = await startPrivateNetworkCollaborationListener(config, {
      identityStore,
      shareStore,
    });
    const baseUrl = `http://127.0.0.1:${listeningPort(collaborationListener)}`;
    const initiator = keyPair();
    const recipient = keyPair();
    const principal = await verifiedContact({
      baseUrl,
      identityStore,
      initiatorPublicKey: initiator.publicKey,
      recipientPublicKey: recipient.publicKey,
      expiresAt: '2026-05-21T00:10:00.000Z',
      offerNonce: 'pending-revoke-offer',
      acceptNonce: 'pending-revoke-accept',
    });

    const invite = await shareStore.createOutboundInvite(principal, {
      taskId: 'task-1',
      capabilities: ['viewTask'],
    });
    const revokeRes = await signedJson({
      baseUrl,
      path: '/api/collaboration/contact-share/decisions',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'pending-revoke-decision',
      body: { inviteId: invite.inviteId, decision: 'revoke' },
    });
    expect(revokeRes.status).toBe(200);

    const updatesRes = await signedGet({
      baseUrl,
      path: '/api/collaboration/shared-task-updates',
      privateKey: recipient.privateKey,
      ...principal,
      timestamp: '2026-05-21T00:00:00.000Z',
      nonce: 'pending-revoke-updates',
    });
    expect(updatesRes.status).toBe(200);
    const updates = await updatesRes.json() as ListCollaborationSharedTaskUpdatesResponse;
    expect(updates.updates).toEqual([]);
    expect(updates.removals).toEqual([
      expect.objectContaining({
        inviteId: invite.inviteId,
        reason: 'revoked',
      }),
    ]);
  });

});
