/**
 * The operator's standing orders to Lucy (issue #4394): `GET /api/lucy/standing-orders`,
 * `POST /api/lucy/standing-orders` and `DELETE /api/lucy/standing-orders/:id`.
 *
 * Owner only, like every `/api` route a viewer is not given. They are the only way an order is added or
 * removed: Lucy's model has no tool for it, so the words of a task cannot write one.
 *
 * Writing is also refused unless the request looks like it came from the dashboard in a browser (it carries
 * `Sec-Fetch-Site: same-origin`, or an `Origin` that matches the host). The server's general guard lets a
 * request with neither header through, which is what `curl` sends, so without this check an agent that was
 * steered by a task's text could plant an order with one command. This is a guard against that accident, not
 * a wall: a process that forges the headers is the same process that could already change `lucyAutonomy`.
 */
import type { Context, Hono } from 'hono';
import { isBrowserSameOriginRequest } from '../auth.js';
import { MAX_STANDING_ORDER_CHARS, MAX_STANDING_ORDERS, type LucyStandingOrdersStore } from '../lucy-operator/standing-orders-store.js';

export interface LucyStandingOrdersRouteDeps {
  store?: LucyStandingOrdersStore;
}

export const NOT_FROM_DASHBOARD = { error: 'dashboard_only', message: 'Standing orders are set from the dashboard in a browser.' };

export function fromDashboard(c: Context): boolean {
  return isBrowserSameOriginRequest(
    { secFetchSite: c.req.header('sec-fetch-site'), origin: c.req.header('origin'), host: c.req.header('host') },
    { allowMissingHeaders: false, allowSecFetchSiteNone: false },
  );
}

export function registerLucyStandingOrdersRoutes(app: Hono, deps: LucyStandingOrdersRouteDeps): void {
  app.get('/api/lucy/standing-orders', (c) => {
    if (!deps.store) return c.json({ error: 'standing_orders_unavailable' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ orders: deps.store.list(), maxOrders: MAX_STANDING_ORDERS, maxChars: MAX_STANDING_ORDER_CHARS });
  });

  app.post('/api/lucy/standing-orders', async (c) => {
    if (!deps.store) return c.json({ error: 'standing_orders_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD, 403);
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
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD, 403);
    const removed = await deps.store.remove(c.req.param('id'));
    if (!removed) return c.json({ error: 'not_found' }, 404);
    return c.json({ orders: deps.store.list() });
  });
}
