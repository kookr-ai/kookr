// Regression tests for #4372: DELETE /relay/push/subscriptions/:deviceId must
// need the admin token. The browser clientToken (a URL parameter) is not bound
// to a device, so it must not be able to delete an owner device's subscription.
import { afterEach, describe, expect, it } from 'vitest';

import { createRelayServer, type RelayServerHandle } from '../server.js';

const DEVICE_ID = 'owner-dev-1';

async function listen(relay: RelayServerHandle): Promise<void> {
  await new Promise<void>((resolve) => relay.httpServer.listen(0, '127.0.0.1', () => resolve()));
}

async function subscribe(relay: RelayServerHandle, nodeId: string): Promise<void> {
  const res = await fetch(new URL('/relay/push/subscriptions', relay.url()), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
    body: JSON.stringify({
      deviceId: DEVICE_ID,
      nodeId,
      subscription: { endpoint: 'https://push.example.test/send/owner', keys: { p256dh: 'p', auth: 'a' } },
    }),
  });
  expect(res.status).toBe(201);
}

describe('push subscription deletion auth (#4372)', () => {
  let relay: RelayServerHandle | undefined;
  afterEach(async () => {
    await relay?.close();
    relay = undefined;
  });

  async function setup(options: { allowInsecureClients?: boolean } = {}): Promise<void> {
    relay = createRelayServer({ adminToken: 'admin', clientToken: 'client', ...options });
    await listen(relay);
    await subscribe(relay, relay.registerNode({ displayName: 'Owner desktop' }).nodeId);
  }

  const del = (query = '', headers: Record<string, string> = {}): Promise<Response> =>
    fetch(new URL(`/relay/push/subscriptions/${DEVICE_ID}${query}`, relay!.url()), { method: 'DELETE', headers });

  it('rejects the browser clientToken and keeps the subscription', async () => {
    await setup();
    expect((await del('?clientToken=client')).status).toBe(401);
    expect(relay!.pushSubscriptions().map((s) => s.deviceId)).toEqual([DEVICE_ID]);
  });

  it('rejects an unauthenticated caller', async () => {
    await setup();
    expect((await del()).status).toBe(401);
    expect(relay!.pushSubscriptions()).toHaveLength(1);
  });

  it('rejects a caller when only allowInsecureClients is set', async () => {
    await setup({ allowInsecureClients: true });
    expect((await del()).status).toBe(401);
    expect(relay!.pushSubscriptions()).toHaveLength(1);
  });

  it('rejects registering over an existing device with the browser clientToken', async () => {
    await setup();
    const res = await fetch(new URL('/relay/push/subscriptions?clientToken=client', relay!.url()), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        nodeId: relay!.nodeStatuses()[0]!.nodeId,
        subscription: { endpoint: 'https://push.example.test/send/attacker', keys: { p256dh: 'p', auth: 'a' } },
      }),
    });
    expect(res.status).toBe(401);
    expect(relay!.pushSubscriptions().map((s) => s.subscription.endpoint)).toEqual(['https://push.example.test/send/owner']);
  });

  it('lets the admin token delete the subscription', async () => {
    await setup();
    const res = await del('', { authorization: 'Bearer admin' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ removed: true });
    expect(relay!.pushSubscriptions()).toHaveLength(0);
  });
});
