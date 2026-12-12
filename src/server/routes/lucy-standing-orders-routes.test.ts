import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createApiAuthMiddleware, type ApiAuthConfig } from '../auth.js';
import { createStandingOrdersStore } from '../lucy-operator/standing-orders-store.js';
import { registerLucyStandingOrdersRoutes } from './lucy-standing-orders-routes.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lucy-orders-routes-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function app(withStore = true): Hono {
  const a = new Hono();
  registerLucyStandingOrdersRoutes(a, { store: withStore ? createStandingOrdersStore({ filePath: join(dir, 'o.json'), warn: () => {} }) : undefined });
  return a;
}
const DASH = { 'sec-fetch-site': 'same-origin' };
const call = (a: Hono, method: string, path: string, body?: unknown, headers: Record<string, string> = DASH) =>
  a.request(`http://localhost${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe('standing orders routes', () => {
  test('add, list and delete', async () => {
    const a = app();
    const created = await call(a, 'POST', '/api/lucy/standing-orders', { text: 'Keep answers short.' });
    expect(created.status).toBe(201);
    const id = (await created.json() as { order: { id: string } }).order.id;
    const listed = await (await call(a, 'GET', '/api/lucy/standing-orders')).json() as { orders: Array<{ text: string }>; maxOrders: number };
    expect(listed.orders.map((o) => o.text)).toEqual(['Keep answers short.']);
    expect(listed.maxOrders).toBe(25);
    expect((await call(a, 'DELETE', `/api/lucy/standing-orders/${id}`)).status).toBe(200);
    expect((await call(a, 'DELETE', `/api/lucy/standing-orders/${id}`)).status).toBe(404);
  });

  test('bad bodies and limits: 400 and 409', async () => {
    const a = app();
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 5 })).status).toBe(400);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: '  ' })).status).toBe(400);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'word '.repeat(41) })).status).toBe(400);
    for (let i = 0; i < 25; i += 1) await call(a, 'POST', '/api/lucy/standing-orders', { text: `o${i}` });
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'more' })).status).toBe(409);
  });

  test('a write without browser headers (curl from an agent) is refused and changes nothing; a matching Origin is accepted', async () => {
    const a = app();
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'planted' }, {})).status).toBe(403);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'planted' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'planted' }, { origin: 'http://evil.example', host: 'localhost' })).status).toBe(403);
    expect((await call(a, 'DELETE', '/api/lucy/standing-orders/x', undefined, {})).status).toBe(403);
    expect(((await (await call(a, 'GET', '/api/lucy/standing-orders', undefined, {})).json()) as { orders: unknown[] }).orders).toEqual([]);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'ok' }, { origin: 'http://localhost', host: 'localhost' })).status).toBe(201);
  });

  test('404 without a store', async () => {
    expect((await call(app(false), 'GET', '/api/lucy/standing-orders')).status).toBe(404);
  });

  test('a viewer can neither read nor write them (403)', async () => {
    const config: ApiAuthConfig = { required: true, token: 'owner', resolveViewer: (t) => (t === 'v' ? { kind: 'valid', grantId: 'g', scope: { kind: 'all' } } : { kind: 'not-found' }) };
    const a = new Hono();
    a.use('*', createApiAuthMiddleware(config));
    registerLucyStandingOrdersRoutes(a, { store: createStandingOrdersStore({ filePath: join(dir, 'o.json'), warn: () => {} }) });
    const h = { authorization: 'Bearer v', ...DASH };
    expect((await call(a, 'GET', '/api/lucy/standing-orders', undefined, h)).status).toBe(403);
    expect((await call(a, 'POST', '/api/lucy/standing-orders', { text: 'x' }, h)).status).toBe(403);
    expect((await call(a, 'DELETE', '/api/lucy/standing-orders/x', undefined, h)).status).toBe(403);
  });
});
