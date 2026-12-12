// Regression tests for #4353: malformed request targets must not crash the
// relay, guest push subscriptions must stay apart from owner node alerts, and
// the client-supplied kookr_relay_device_id cookie must never pick a member's
// device id.
import { once } from 'node:events';
import { connect } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { makeNodeHello } from '../../src/remote/handshake.js';
import { asNodeEpoch, asServerRevision } from '../../src/remote/ids.js';
import type { RemoteControlEvent } from '../../src/remote/control-events.js';
import type { RedactedPushPayload } from '../../src/remote/push.js';
import { createRelayServer, type RelayServerHandle } from '../server.js';

const OWNER_DEVICE_ID = 'owner-dev-1';
const OWNER_ENDPOINT = 'https://push.example.test/send/owner';
const GUEST_ENDPOINT = 'https://push.example.test/send/guest';
const SUBSCRIPTION_KEYS = { p256dh: 'p256dh', auth: 'auth' };

async function listen(relay: RelayServerHandle): Promise<void> {
  await new Promise<void>((resolve) => relay.httpServer.listen(0, '127.0.0.1', () => resolve()));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function cookieHeader(res: Response): string {
  return (res.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ');
}

function responseCookieValue(res: Response, name: string): string {
  for (const cookie of res.headers.getSetCookie?.() ?? []) {
    const [pair] = cookie.split(';');
    const [key, ...rawValue] = pair.split('=');
    if (key === name) return decodeURIComponent(rawValue.join('='));
  }
  throw new Error(`missing response cookie ${name}`);
}

/** Sends raw bytes so the request target reaches the relay unnormalised. */
async function rawRequest(relay: RelayServerHandle, request: string): Promise<string> {
  const { port } = new URL(relay.url());
  const socket = connect(Number(port), '127.0.0.1');
  await once(socket, 'connect');
  let received = '';
  socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
  socket.write(request);
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.once('error', () => resolve());
    // The HTTP path keeps the connection alive after the 400; stop once we have it.
    const timer = setInterval(() => {
      if (received.includes('\r\n\r\n')) {
        clearInterval(timer);
        socket.destroy();
        resolve();
      }
    }, 10);
    socket.once('close', () => clearInterval(timer));
  });
  return received;
}

async function connectNode(relay: RelayServerHandle, nodeId: string, nodeToken: string): Promise<WebSocket> {
  const wsUrl = new URL('/relay/node', relay.url());
  wsUrl.protocol = 'ws:';
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${nodeToken}` } });
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as { type?: string; policyVersion?: number; upserts?: Array<{ grantId: string }>; grants?: Array<{ grantId: string }>; revokes?: string[]; revokedGrantIds?: string[] };
    if (msg.type !== 'policy.delta' && msg.type !== 'policy.sync' && msg.type !== 'policy.revoke') return;
    ws.send(JSON.stringify({
      type: 'policy.delta.ack',
      nodeId,
      policyVersion: msg.policyVersion,
      appliedGrantIds: (msg.upserts ?? msg.grants ?? []).map((grant) => grant.grantId),
      revokedGrantIds: msg.revokes ?? msg.revokedGrantIds ?? [],
    }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify(makeNodeHello({
    nodeId: nodeId as ReturnType<typeof makeNodeHello>['nodeId'],
    nodeEpoch: asNodeEpoch('1'),
    softwareVersion: 'test',
    supportedFeatures: ['policy-sync', 'terminal-stream'],
  })));
  return ws;
}

async function acceptTicketAndSubscribe(
  relay: RelayServerHandle,
  nodeId: string,
  shareTicket: { shareId: string; password: string },
  endpoint: string,
): Promise<void> {
  const accept = await fetch(new URL('/relay/share-tickets/accept', relay.url()), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...shareTicket, displayName: 'guest' }),
  });
  expect(accept.status).toBe(200);
  const cookies = cookieHeader(accept);
  const state = await fetch(new URL('/relay/member/share-state', relay.url()), { headers: { cookie: cookies } });
  const { security } = await state.json() as { security: { csrfToken: string } };
  const sub = await fetch(new URL('/relay/member/approval-notifications', relay.url()), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies, 'x-kookr-csrf-token': security.csrfToken },
    body: JSON.stringify({ nodeId, subscription: { endpoint, keys: SUBSCRIPTION_KEYS } }),
  });
  expect(sub.status).toBe(201);
}

let revision = 0;
function sendPushAlert(ws: WebSocket, nodeId: string, alertId: string): void {
  revision += 1;
  const event: RemoteControlEvent = {
    nodeId: nodeId as RemoteControlEvent['nodeId'],
    nodeEpoch: asNodeEpoch('1'),
    serverRevision: asServerRevision(revision),
    ts: new Date().toISOString(),
    kind: 'state.delta',
    payload: {
      type: 'push.alert',
      payload: {
        redactor: 'redactor.v1',
        nodeDisplayName: 'Kookr',
        taskShortLabel: 'Task private-secret-task-999',
        alertKind: 'permission-requested',
        alertId,
      },
    },
  };
  ws.send(JSON.stringify(event));
}

describe('relay security hardening (#4353)', () => {
  let relay: RelayServerHandle | null = null;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.close();
    await relay?.close();
    relay = null;
  });

  describe('malformed request targets', () => {
    it('answers 400 to an HTTP request whose target new URL() rejects, and keeps serving', async () => {
      relay = createRelayServer({ adminToken: 'admin' });
      await listen(relay);

      const response = await rawRequest(relay, 'GET //:bad HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      expect(response).toMatch(/^HTTP\/1\.1 400 /);

      const health = await fetch(new URL('/health', relay.url()));
      expect(health.status).toBe(200);
    });

    it('answers 400 and closes a WebSocket upgrade whose target new URL() rejects, and keeps serving', async () => {
      relay = createRelayServer({ adminToken: 'admin' });
      await listen(relay);

      const response = await rawRequest(
        relay,
        'GET //:bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
          + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
      expect(response).toMatch(/^HTTP\/1\.1 400 Bad Request/);

      const health = await fetch(new URL('/health', relay.url()));
      expect(health.status).toBe(200);
    });
  });

  describe('guest devices and push subscriptions', () => {
    it('ignores a client-supplied device cookie when accepting an invitation token', async () => {
      relay = createRelayServer({ adminToken: 'admin' });
      await listen(relay);
      const node = relay.registerNode({ displayName: 'Owner desktop' });
      const created = relay.createInvitation({
        nodeId: node.nodeId,
        subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-shared' },
        grants: ['view'],
      });

      const accept = await fetch(new URL('/relay/invitations/accept', relay.url()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `kookr_relay_device_id=${OWNER_DEVICE_ID}` },
        body: JSON.stringify({ token: created.token, displayName: 'guest' }),
      });
      expect(accept.status).toBe(200);
      const body = await accept.json() as { security: { deviceId: string } };
      expect(body.security.deviceId).toMatch(/^device-/);
      expect(responseCookieValue(accept, 'kookr_relay_device_id')).toBe(body.security.deviceId);
      const stored = relay.invitations().find((inv) => inv.invitationId === created.invitation.invitationId);
      expect(stored?.memberDeviceId).toBe(body.security.deviceId);
    });

    it('keeps guest subscriptions out of owner node alerts, protects owner devices, and evicts guests on revoke', async () => {
      const sent: Array<{ endpoint: string; payload: RedactedPushPayload }> = [];
      relay = createRelayServer({
        adminToken: 'admin',
        pushSender: async (subscription, payload) => {
          sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as RedactedPushPayload });
        },
      });
      await listen(relay);
      const node = relay.registerNode({ displayName: 'Owner desktop' });
      const nodeWs = await connectNode(relay, node.nodeId, node.nodeToken);
      sockets.push(nodeWs);

      const ownerSub = await fetch(new URL('/relay/push/subscriptions', relay.url()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
        body: JSON.stringify({
          deviceId: OWNER_DEVICE_ID,
          nodeId: node.nodeId,
          subscription: { endpoint: OWNER_ENDPOINT, keys: SUBSCRIPTION_KEYS },
        }),
      });
      expect(ownerSub.status).toBe(201);

      const created = relay.createInvitation({
        nodeId: node.nodeId,
        subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-shared' },
        grants: ['view'],
        shareTicket: true,
      });
      // The guest presents the owner's device id as its own cookie.
      const accept = await fetch(new URL('/relay/share-tickets/accept', relay.url()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `kookr_relay_device_id=${OWNER_DEVICE_ID}` },
        body: JSON.stringify({
          shareId: created.shareTicket!.shareId,
          password: created.shareTicket!.password,
          displayName: 'guest',
        }),
      });
      expect(accept.status).toBe(200);
      const guestDeviceId = responseCookieValue(accept, 'kookr_relay_device_id');
      expect(guestDeviceId).not.toBe(OWNER_DEVICE_ID);
      await waitFor(() => relay!.nodeStatuses()[0]?.policySyncStatus === 'acked');

      // Keep forging the cookie on every later request too.
      const forgedCookies = `${cookieHeader(accept).replace(/kookr_relay_device_id=[^;]*/, `kookr_relay_device_id=${OWNER_DEVICE_ID}`)}`;
      const state = await fetch(new URL('/relay/member/share-state', relay.url()), { headers: { cookie: forgedCookies } });
      expect(state.status).toBe(200);
      const stateBody = await state.json() as { security: { csrfToken: string; deviceId: string } };
      expect(stateBody.security.deviceId).toBe(guestDeviceId);
      const csrfToken = stateBody.security.csrfToken;

      const guestSub = await fetch(new URL('/relay/member/approval-notifications', relay.url()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: forgedCookies, 'x-kookr-csrf-token': csrfToken },
        body: JSON.stringify({ nodeId: node.nodeId, subscription: { endpoint: GUEST_ENDPOINT, keys: SUBSCRIPTION_KEYS } }),
      });
      expect(guestSub.status).toBe(201);
      await expect(guestSub.json()).resolves.toEqual(expect.objectContaining({ mode: 'push', deviceId: guestDeviceId }));

      // The owner's subscription is untouched and the guest's lives elsewhere.
      expect(relay.pushSubscriptions()).toEqual([
        expect.objectContaining({ deviceId: OWNER_DEVICE_ID, subscription: expect.objectContaining({ endpoint: OWNER_ENDPOINT }) }),
      ]);
      expect(relay.memberPushSubscriptions()).toEqual([
        expect.objectContaining({ subscription: expect.objectContaining({ endpoint: GUEST_ENDPOINT }) }),
      ]);

      // A node alert for a private, unshared task reaches the owner only.
      sendPushAlert(nodeWs, node.nodeId, 'alert-before-revoke');
      await waitFor(() => sent.some((entry) => entry.payload.alertId === 'alert-before-revoke'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sent.filter((entry) => entry.payload.alertId === 'alert-before-revoke').map((entry) => entry.endpoint))
        .toEqual([OWNER_ENDPOINT]);

      // Positive control: the guest still receives its own approval updates.
      const request = await fetch(new URL('/relay/member/grant-requests', relay.url()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: forgedCookies, 'x-kookr-csrf-token': csrfToken },
        body: JSON.stringify({ nodeId: node.nodeId, grants: ['terminalView'] }),
      });
      expect(request.status).toBe(201);
      const requestBody = await request.json() as { request: { requestId: string } };
      const approve = await fetch(
        new URL(
          `/relay/node/invitations/${encodeURIComponent(created.invitation.invitationId)}/grant-requests/${encodeURIComponent(requestBody.request.requestId)}/approve`,
          relay.url(),
        ),
        { method: 'POST', headers: { authorization: `Bearer ${node.nodeToken}` } },
      );
      expect(approve.status).toBe(200);
      await waitFor(() => sent.some((entry) => entry.payload.alertKind === 'approval-updated'));
      expect(sent.filter((entry) => entry.payload.alertKind === 'approval-updated').map((entry) => entry.endpoint))
        .toEqual([GUEST_ENDPOINT]);

      // Revoking the invitation evicts the guest's push registration.
      const revoked = relay.revokeInvitation(created.invitation.invitationId);
      expect(revoked.ok).toBe(true);
      expect(relay.memberPushSubscriptions()).toEqual([]);

      sendPushAlert(nodeWs, node.nodeId, 'alert-after-revoke');
      await waitFor(() => sent.some((entry) => entry.payload.alertId === 'alert-after-revoke'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sent.filter((entry) => entry.endpoint === GUEST_ENDPOINT).map((entry) => entry.payload.alertKind))
        .toEqual(['approval-updated']);
    });

    it('evicts the push registration of a guest whose invitation has expired', async () => {
      relay = createRelayServer({ adminToken: 'admin', pushSender: async () => undefined });
      await listen(relay);
      const node = relay.registerNode({ displayName: 'Owner desktop' });
      const shortLived = relay.createInvitation({
        nodeId: node.nodeId,
        subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-a' },
        grants: ['view'],
        shareTicket: true,
        ttlMs: 4_000,
      });
      const longLived = relay.createInvitation({
        nodeId: node.nodeId,
        subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-b' },
        grants: ['view'],
        shareTicket: true,
      });

      await acceptTicketAndSubscribe(relay, node.nodeId, shortLived.shareTicket!, 'https://push.example.test/send/short');
      expect(relay.memberPushSubscriptions()).toHaveLength(1);

      await waitFor(() => Date.parse(shortLived.invitation.expiresAt) < Date.now(), 8_000);
      await acceptTicketAndSubscribe(relay, node.nodeId, longLived.shareTicket!, 'https://push.example.test/send/long');
      expect(relay.memberPushSubscriptions().map((sub) => sub.subscription.endpoint))
        .toEqual(['https://push.example.test/send/long']);
    });
  });
});
