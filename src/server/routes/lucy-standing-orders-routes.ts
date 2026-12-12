/**
 * The operator's standing orders to Lucy (issue #4394): `GET /api/lucy/standing-orders`,
 * `POST /api/lucy/standing-orders` and `DELETE /api/lucy/standing-orders/:id`.
 *
 * Owner only, like every `/api` route a viewer is not given. They are the only way an order is added or
 * removed: Lucy's model has no tool for it, so nothing a task says can write one.
 */
import type { Hono } from 'hono';
import { MAX_STANDING_ORDER_CHARS, MAX_STANDING_ORDERS, type LucyStandingOrdersStore } from '../lucy-operator/standing-orders-store.js';

export interface LucyStandingOrdersRouteDeps {
  store?: LucyStandingOrdersStore;
}

export function registerLucyStandingOrdersRoutes(app: Hono, deps: LucyStandingOrdersRouteDeps): void {
  app.get('/api/lucy/standing-orders', (c) => {
    if (!deps.store) return c.json({ error: 'standing_orders_unavailable' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ orders: deps.store.list(), maxOrders: MAX_STANDING_ORDERS, maxChars: MAX_STANDING_ORDER_CHARS });
  });

  app.post('/api/lucy/standing-orders', async (c) => {
    if (!deps.store) return c.json({ error: 'standing_orders_unavailable' }, 404);
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    if (typeof body?.text !== 'string') return c.json({ error: 'invalid_body', message: 'Send { "text": string }.' }, 400);
    const result = await deps.store.add(body.text);
    if (result.ok) return c.json({ order: result.order, orders: deps.store.list() }, 201);
    const message = result.reason === 'empty'
      ? 'A standing order cannot be empty.'
      : result.reason === 'too_long'
        ? `A standing order is at most ${MAX_STANDING_ORDER_CHARS} characters.`
        : `There are already ${MAX_STANDING_ORDERS} standing orders; remove one first.`;
    return c.json({ error: result.reason, message }, result.reason === 'full' ? 409 : 400);
  });

  app.delete('/api/lucy/standing-orders/:id', async (c) => {
    if (!deps.store) return c.json({ error: 'standing_orders_unavailable' }, 404);
    const removed = await deps.store.remove(c.req.param('id'));
    if (!removed) return c.json({ error: 'not_found' }, 404);
    return c.json({ orders: deps.store.list() });
  });
}
