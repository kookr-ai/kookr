// Regression tests for #4685:
// 1. Cross-invitation presence metadata must not leak to member callers.
// 2. Contact-share envelopeId must bind to submitting nodeId with 409 conflicts and rate limits.
// 3. Forwarded member commands must match activeLease.leaseId (and payload.leaseId if present).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { makeNodeHello } from '../../src/remote/handshake.js';
import { asNodeEpoch } from '../../src/remote/ids.js';
import { createRelayServer, type RelayServerHandle } from '../server.js';
import { DEFAULT_ENVELOPE_TTL_MS, DEFAULT_MAX_ENVELOPES_PER_RECIPIENT } from '../src/contact-share/envelopes.js';
import { RelaySqliteStateStore } from '../src/state/sqlite.js';

async function listen(relay: RelayServerHandle): Promise<void> {
  await new Promise<void>((resolve) => relay.httpServer.listen(0, '127.0.0.1', () => resolve()));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function connectNode(relay: RelayServerHandle, nodeId: string, nodeToken: string): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> {
  const wsUrl = new URL('/relay/node', relay.url());
  wsUrl.protocol = 'ws:';
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${nodeToken}` } });
  const messages: Record<string, unknown>[] = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as Record<string, unknown>;
    messages.push(msg);
    if (msg.type !== 'policy.delta' && msg.type !== 'policy.sync' && msg.type !== 'policy.revoke') return;
    ws.send(JSON.stringify({
      type: 'policy.delta.ack',
      nodeId,
      policyVersion: msg.policyVersion,
      appliedGrantIds: ((msg.upserts ?? msg.grants ?? []) as Array<{ grantId: string }>).map((grant) => grant.grantId),
      revokedGrantIds: (msg.revokes ?? msg.revokedGrantIds ?? []) as string[],
    }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify(makeNodeHello({
    nodeId: nodeId as ReturnType<typeof makeNodeHello>['nodeId'],
    nodeEpoch: asNodeEpoch('1'),
    softwareVersion: 'test',
    supportedFeatures: ['policy-sync', 'terminal-stream', 'terminal-input'],
  })));
  return { ws, messages };
}

async function connectMember(
  relay: RelayServerHandle,
  nodeId: string,
  memberToken: string,
  deviceId: string,
  csrfToken?: string,
): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> {
  const cookie = [
    `kookr_relay_member_token=${memberToken}`,
    csrfToken ? `kookr_relay_csrf_token=${csrfToken}` : '',
    `kookr_relay_device_id=${deviceId}`,
  ].filter(Boolean).join('; ');
  const nonceRes = await fetch(new URL('/relay/member/share-state', relay.url()), {
    headers: { cookie },
  });
  expect(nonceRes.status).toBe(200);
  const nonceBody = await nonceRes.json() as { security: { webSocketNonce: string } };
  const wsUrl = new URL('/relay/client', relay.url());
  wsUrl.protocol = 'ws:';
  wsUrl.searchParams.set('nodeId', nodeId);
  wsUrl.searchParams.set('wsNonce', nonceBody.security.webSocketNonce);
  const ws = new WebSocket(wsUrl, {
    headers: {
      origin: relay.url(),
      cookie,
    },
  });
  const messages: Record<string, unknown>[] = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  await once(ws, 'open');
  return { ws, messages };
}

async function acquireMemberLease(
  relay: RelayServerHandle,
  nodeId: string,
  accepted: { memberToken: string; csrfToken: string; deviceId: string; invitation: { policyVersion: number } },
): Promise<{ leaseId: string }> {
  const cookie = [
    `kookr_relay_member_token=${accepted.memberToken}`,
    `kookr_relay_csrf_token=${accepted.csrfToken}`,
    `kookr_relay_device_id=${accepted.deviceId}`,
  ].join('; ');
  const stateRes = await fetch(new URL('/relay/member/share-state', relay.url()), {
    headers: { cookie },
  });
  expect(stateRes.status).toBe(200);
  const state = await stateRes.json() as { security?: { csrfToken?: string } };
  const csrfToken = state.security?.csrfToken ?? accepted.csrfToken;
  const res = await fetch(new URL('/relay/member/controller-lease', relay.url()), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      'x-kookr-csrf-token': csrfToken,
    },
    body: JSON.stringify({
      nodeId,
      holderLabel: 'Laptop',
      projectionId: 'proj-primary',
      sessionAlias: 'primary',
      projectionVersion: 1,
      policyVersion: accepted.invitation.policyVersion,
    }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { lease: { leaseId: string } };
  return body.lease;
}

describe('relay privacy, integrity, and lease enforcement (#4685)', () => {
  let relay: RelayServerHandle | null = null;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.close();
    await relay?.close();
    relay = null;
  });

  it('scopes presence to the caller invitation in dashboard state and broadcasts', async () => {
    relay = createRelayServer({ allowInsecureClients: false, adminToken: 'admin' });
    await listen(relay);
    const node = relay.registerNode({ displayName: 'desktop' });
    const nodeConn = await connectNode(relay, node.nodeId, node.nodeToken);
    sockets.push(nodeConn.ws);

    const invA = relay.createInvitation({
      nodeId: node.nodeId,
      subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-A' },
      grants: ['view'],
    });
    const invB = relay.createInvitation({
      nodeId: node.nodeId,
      subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-B' },
      grants: ['view'],
    });
    const alice = relay.acceptInvitation(invA.token, 'Alice-on-Task-A');
    const bob = relay.acceptInvitation(invB.token, 'Bob-on-Task-B');
    if (!alice.ok || !bob.ok) throw new Error('expected accepts');

    const aliceWs = await connectMember(relay, node.nodeId, alice.accepted.memberToken, alice.accepted.deviceId);
    sockets.push(aliceWs.ws);
    await waitFor(() => aliceWs.messages.some((msg) => msg.type === 'relay.presence'));

    const bobWs = await connectMember(relay, node.nodeId, bob.accepted.memberToken, bob.accepted.deviceId);
    sockets.push(bobWs.ws);
    await waitFor(() => bobWs.messages.some((msg) => msg.type === 'relay.presence'));
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Broadcasts received by Alice must never contain Bob's invitation or actorId.
    const alicePresenceBroadcasts = aliceWs.messages.filter((msg) => msg.type === 'relay.presence') as Array<{
      members: Array<{ actorId: string; invitationId?: string }>;
    }>;
    expect(alicePresenceBroadcasts.length).toBeGreaterThan(0);
    for (const msg of alicePresenceBroadcasts) {
      expect(msg.members.every((m) => m.invitationId === invA.invitation.invitationId)).toBe(true);
      expect(msg.members.some((m) => m.actorId === 'Bob-on-Task-B')).toBe(false);
    }

    // Dashboard state for Alice sees only invA; owner sees both.
    const aliceStateRes = await fetch(new URL(`/relay/dashboard/state?nodeId=${encodeURIComponent(node.nodeId)}`, relay.url()), {
      headers: {
        cookie: `kookr_relay_member_token=${alice.accepted.memberToken}; kookr_relay_device_id=${alice.accepted.deviceId}`,
      },
    });
    expect(aliceStateRes.status).toBe(200);
    const aliceState = await aliceStateRes.json() as { members: Array<{ actorId: string; invitationId?: string }> };
    expect(aliceState.members.map((m) => m.actorId)).toEqual(['Alice-on-Task-A']);
    expect(aliceState.members.every((m) => m.invitationId === invA.invitation.invitationId)).toBe(true);

    const ownerStateRes = await fetch(new URL(`/relay/dashboard/state?nodeId=${encodeURIComponent(node.nodeId)}`, relay.url()), {
      headers: { authorization: 'Bearer admin' },
    });
    expect(ownerStateRes.status).toBe(200);
    const ownerState = await ownerStateRes.json() as { members: Array<{ actorId: string }> };
    expect(ownerState.members.map((m) => m.actorId).sort()).toEqual(['Alice-on-Task-A', 'Bob-on-Task-B']);
  });

  it('rejects cross-node envelopeId squatting and conflicting retries with 409 and rate limits per node', async () => {
    relay = createRelayServer({ allowInsecureClients: false, adminToken: 'admin' });
    await listen(relay);
    const legit = relay.registerNode({ displayName: 'legit', deviceId: 'dev-legit' });
    const attacker = relay.registerNode({ displayName: 'attacker', deviceId: 'dev-attacker' });
    const victim = relay.registerNode({ displayName: 'victim', deviceId: 'dev-victim' });

    const baseEnvelope = {
      schemaVersion: 'contact-share-envelope.v1',
      envelopeId: 'env-shared-1',
      shareId: 'share-1',
      decisionVersion: 1,
      senderContactId: 'contact-legit',
      recipientContactId: 'contact-victim',
      recipientDeviceId: 'dev-victim',
      kind: 'share.invite',
      createdAt: '2026-06-01T00:00:00.000Z',
      ciphertext: 'legit-ciphertext',
      senderSignature: 'legit-sig',
    };

    const first = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${legit.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(baseEnvelope),
    });
    expect(first.status).toBe(201);

    // Same node, identical payload -> idempotent 201.
    const retry = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${legit.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(baseEnvelope),
    });
    expect(retry.status).toBe(201);

    // Same node, altered payload -> 409.
    const altered = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${legit.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseEnvelope, ciphertext: 'different' }),
    });
    expect(altered.status).toBe(409);

    // Different node, forged or identical payload -> 409.
    const spoofed = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${attacker.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseEnvelope, ciphertext: 'garbage-from-node2', senderSignature: 'forged-sig' }),
    });
    expect(spoofed.status).toBe(409);
    const replayed = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${attacker.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(baseEnvelope),
    });
    expect(replayed.status).toBe(409);

    const inboxRes = await fetch(
      new URL('/relay/node/contact-share/envelopes?recipientDeviceId=dev-victim', relay.url()),
      { headers: { authorization: `Bearer ${victim.nodeToken}` } },
    );
    expect(inboxRes.status).toBe(200);
    await expect(inboxRes.json()).resolves.toEqual({
      envelopes: [expect.objectContaining({ ciphertext: 'legit-ciphertext', senderSignature: 'legit-sig' })],
    });

    // Per-node rate limit kicks in after 60 requests/min on attacker without blocking legit.
    let saw429 = false;
    for (let i = 0; i < 65; i += 1) {
      const res = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
        method: 'POST',
        headers: { authorization: `Bearer ${attacker.nodeToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...baseEnvelope, envelopeId: `env-spam-${i}` }),
      });
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);

    const legitAfterSpam = await fetch(new URL('/relay/node/contact-share/envelopes', relay.url()), {
      method: 'POST',
      headers: { authorization: `Bearer ${legit.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseEnvelope, envelopeId: 'env-legit-after-spam' }),
    });
    expect(legitAfterSpam.status).toBe(201);
  });

  it('rejects forged or stale leaseId on member submitMessage and leaseHeartbeat commands', async () => {
    relay = createRelayServer({ allowInsecureClients: false, adminToken: 'admin' });
    await listen(relay);
    const node = relay.registerNode({ displayName: 'desktop' });
    const nodeConn = await connectNode(relay, node.nodeId, node.nodeToken);
    sockets.push(nodeConn.ws);

    const created = relay.createInvitation({
      nodeId: node.nodeId,
      subject: { kind: 'task', nodeId: node.nodeId, taskId: 'task-lease' },
      grants: ['view', 'terminalInput'],
    });
    const accepted = relay.acceptInvitation(created.token, 'alice');
    if (!accepted.ok) throw new Error('expected accept');
    await waitFor(() => relay!.nodeStatuses()[0]?.policySyncStatus === 'acked');

    nodeConn.ws.send(JSON.stringify({
      nodeId: node.nodeId,
      nodeEpoch: '1',
      serverRevision: 1,
      ts: new Date().toISOString(),
      kind: 'snapshot',
      payload: {
        type: 'remote.shareSessionProjection.v1',
        invitationId: created.invitation.invitationId,
        projection: {
          schemaVersion: 'share-session-projection.v1',
          nodeId: node.nodeId,
          nodeInstanceId: '1',
          projectionId: 'proj-primary',
          projectionVersion: 1,
          policyVersion: accepted.accepted.invitation.policyVersion,
          generatedAt: new Date().toISOString(),
          primarySharedSession: {
            sessionAlias: 'primary',
            sessionId: 'session-1',
            sessionEpoch: '1',
          },
        },
      },
    }));
    const memberCookie = [
      `kookr_relay_member_token=${accepted.accepted.memberToken}`,
      `kookr_relay_csrf_token=${accepted.accepted.csrfToken}`,
      `kookr_relay_device_id=${accepted.accepted.deviceId}`,
    ].join('; ');
    await waitFor(async () => {
      const stateRes = await fetch(new URL('/relay/member/share-state', relay!.url()), {
        headers: { cookie: memberCookie },
      });
      const body = await stateRes.json() as { state?: { sessionProjection?: { projectionId?: string } } };
      return body.state?.sessionProjection?.projectionId === 'proj-primary';
    }).catch(async () => undefined);

    const member = await connectMember(
      relay,
      node.nodeId,
      accepted.accepted.memberToken,
      accepted.accepted.deviceId,
      accepted.accepted.csrfToken,
    );
    sockets.push(member.ws);
    const lease = await acquireMemberLease(relay, node.nodeId, accepted.accepted);

    for (const [commandId, action, leaseId, payload] of [
      ['cmd-forged-submit', 'submitMessage', 'lease-FORGED-OR-STALE', { text: 'hello' }],
      ['cmd-forged-heartbeat', 'leaseHeartbeat', 'lease-FORGED-OR-STALE', { leaseId: 'lease-FORGED-OR-STALE' }],
      ['cmd-payload-mismatch', 'leaseHeartbeat', lease.leaseId, { leaseId: 'lease-FORGED-PAYLOAD' }],
    ] as const) {
      member.ws.send(JSON.stringify({
        type: 'remote.command',
        commandId,
        action,
        projectionId: 'proj-primary',
        sessionAlias: 'primary',
        projectionVersion: 1,
        policyVersion: accepted.accepted.invitation.policyVersion,
        leaseId,
        payload,
      }));
      await waitFor(() => member.messages.some((msg) => msg.commandId === commandId));
      expect(member.messages).toContainEqual(expect.objectContaining({
        commandId,
        outcome: 'rejected-pre-audit',
        reason: 'controller-lease-required',
      }));
      expect(nodeConn.messages.some((msg) => msg.commandId === commandId)).toBe(false);
    }

    // Matching leaseId is forwarded normally.
    member.ws.send(JSON.stringify({
      type: 'remote.command',
      commandId: 'cmd-valid-submit',
      action: 'submitMessage',
      projectionId: 'proj-primary',
      sessionAlias: 'primary',
      projectionVersion: 1,
      policyVersion: accepted.accepted.invitation.policyVersion,
      leaseId: lease.leaseId,
      payload: { text: 'hello' },
    }));
    await waitFor(() => nodeConn.messages.some((msg) => msg.commandId === 'cmd-valid-submit'));
    expect(nodeConn.messages).toContainEqual(expect.objectContaining({
      type: 'remote.command',
      commandId: 'cmd-valid-submit',
      leaseId: lease.leaseId,
    }));
  });

  it('boots cleanly when persisted SQLite envelopes exceed capacity and skips expired rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-relay-4685-'));
    const dbPath = join(dir, 'relay.sqlite');
    try {
      const store = new RelaySqliteStateStore(dbPath);
      const freshCreatedAt = new Date().toISOString();
      const staleCreatedAt = new Date(Date.now() - DEFAULT_ENVELOPE_TTL_MS - 60_000).toISOString();
      // Persist one TTL-expired envelope plus more fresh envelopes than the per-recipient cap.
      store.saveContactShareEnvelope({
        schemaVersion: 'contact-share-envelope.v1',
        envelopeId: 'env-stale',
        shareId: 'share-1',
        decisionVersion: 1,
        senderContactId: 'sender-1',
        recipientContactId: 'recip-1',
        recipientDeviceId: 'dev-cap',
        kind: 'share.invite',
        createdAt: staleCreatedAt,
        ciphertext: 'stale',
        senderSignature: 'sig-stale',
      });
      for (let i = 0; i < DEFAULT_MAX_ENVELOPES_PER_RECIPIENT + 5; i += 1) {
        store.saveContactShareEnvelope({
          schemaVersion: 'contact-share-envelope.v1',
          envelopeId: `env-cap-${i}`,
          shareId: 'share-1',
          decisionVersion: 1,
          senderContactId: 'sender-1',
          recipientContactId: 'recip-1',
          recipientDeviceId: 'dev-cap',
          kind: 'share.invite',
          createdAt: freshCreatedAt,
          ciphertext: `payload-${i}`,
          senderSignature: `sig-${i}`,
        });
      }
      store.close();

      relay = createRelayServer({ allowInsecureClients: false, adminToken: 'admin', stateDbPath: dbPath });
      await listen(relay);
      const node = relay.registerNode({ displayName: 'desktop', deviceId: 'dev-cap' });
      const res = await fetch(new URL('/relay/node/contact-share/envelopes?recipientDeviceId=dev-cap', relay.url()), {
        headers: { authorization: `Bearer ${node.nodeToken}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { envelopes: Array<{ envelopeId: string }> };
      expect(body.envelopes).toHaveLength(DEFAULT_MAX_ENVELOPES_PER_RECIPIENT);
      expect(body.envelopes.some((env) => env.envelopeId === 'env-stale')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
