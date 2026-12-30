/**
 * Owner-only dashboard routes for the canonical `GuardedEvent` audit log
 * (`GET /api/audit-events`, `POST /api/audit-events`, `PATCH /api/audit-events/:idOrKey`).
 *
 * Writes require browser same-origin headers (`fromDashboard`) so an agent
 * shell invoking plain `curl` cannot forge or rewrite audit entries.
 */

import type { Hono } from 'hono';
import { z } from 'zod';
import type { GuardedEventSource } from '../../shared/contracts/guarded-event.js';
import {
  MAX_GUARDED_ACTOR_CHARS,
  MAX_GUARDED_KEY_CHARS,
  MAX_GUARDED_SUMMARY_CHARS,
  type GuardedEventsStore,
} from '../guarded-events-store.js';
import { fromDashboard } from './lucy-standing-orders-routes.js';

export interface GuardedEventsRouteDeps {
  store?: GuardedEventsStore;
}

const NOT_FROM_DASHBOARD_AUDIT = {
  error: 'dashboard_only',
  message: 'Audit events are written from the dashboard in a browser.',
};

const SOURCE_SCHEMA = z.enum(['policy', 'breaker', 'lucy', 'pr']);
const STATE_SCHEMA = z.enum(['pending', 'held', 'committed', 'cancelled', 'failed']);
const ISO_STRING_SCHEMA = z.string().min(1).max(64).refine((val) => !Number.isNaN(Date.parse(val)), {
  message: 'Must be a valid ISO timestamp',
});
const DETAIL_VALUE_SCHEMA = z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]);

const CREATE_EVENT_SCHEMA = z.object({
  idempotencyKey: z.string().trim().min(1).max(MAX_GUARDED_KEY_CHARS),
  source: SOURCE_SCHEMA,
  actor: z.string().trim().min(1).max(MAX_GUARDED_ACTOR_CHARS).optional(),
  state: STATE_SCHEMA.optional(),
  summary: z.string().trim().min(1).max(MAX_GUARDED_SUMMARY_CHARS * 2),
  commitAt: ISO_STRING_SCHEMA.optional(),
  reversibleUntil: ISO_STRING_SCHEMA.optional(),
  details: z.record(z.string().max(64), DETAIL_VALUE_SCHEMA).optional(),
  nowMs: z.number().finite().nonnegative().optional(),
  eventId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  auditRef: z.string().regex(/^[A-Za-z0-9-]{4,32}$/).optional(),
  createdAt: ISO_STRING_SCHEMA.optional(),
});

const PATCH_EVENT_SCHEMA = z.object({
  state: STATE_SCHEMA.optional(),
  summary: z.string().trim().min(1).max(MAX_GUARDED_SUMMARY_CHARS * 2).optional(),
  commitAt: ISO_STRING_SCHEMA.optional(),
  reversibleUntil: ISO_STRING_SCHEMA.optional(),
}).refine(
  (value) => (
    value.state !== undefined
    || value.summary !== undefined
    || value.commitAt !== undefined
    || value.reversibleUntil !== undefined
  ),
  { message: 'At least one patch field is required' },
);

function parseSourceFilter(raw: string | undefined): GuardedEventSource | 'all' | null {
  if (!raw || raw === 'all') return 'all';
  const parsed = SOURCE_SCHEMA.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function registerGuardedEventsRoutes(app: Hono, deps: GuardedEventsRouteDeps): void {
  app.get('/api/audit-events', (c) => {
    if (!deps.store) return c.json({ error: 'audit_events_unavailable' }, 404);
    const source = parseSourceFilter(c.req.query('source'));
    if (source === null) {
      return c.json({ error: 'invalid_source', message: 'source must be one of policy, breaker, lucy, pr, or all.' }, 400);
    }
    const audit = c.req.query('audit') ?? c.req.query('auditRef') ?? null;
    c.header('Cache-Control', 'no-store');
    return c.json({ events: deps.store.list({ source, audit }) });
  });

  app.post('/api/audit-events', async (c) => {
    if (!deps.store) return c.json({ error: 'audit_events_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_AUDIT, 403);
    const raw = await c.req.json().catch(() => null);
    const parsed = CREATE_EVENT_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid GuardedEvent payload.', issues: parsed.error.issues }, 400);
    }
    const result = await deps.store.append(parsed.data);
    return c.json({ event: result.event, duplicate: result.duplicate }, result.duplicate ? 200 : 201);
  });

  app.patch('/api/audit-events/:idOrKey', async (c) => {
    if (!deps.store) return c.json({ error: 'audit_events_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_AUDIT, 403);
    const idOrKey = c.req.param('idOrKey').trim();
    if (!idOrKey || idOrKey.length > MAX_GUARDED_KEY_CHARS) {
      return c.json({ error: 'invalid_id', message: 'Invalid event id or idempotency key.' }, 400);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = PATCH_EVENT_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid GuardedEvent patch.', issues: parsed.error.issues }, 400);
    }
    const result = await deps.store.update(idOrKey, parsed.data);
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'not_found' }, 404);
      return c.json({
        error: 'invalid_transition',
        message: `Cannot transition event out of terminal state "${result.currentState}".`,
        currentState: result.currentState,
      }, 409);
    }
    return c.json({ event: result.event });
  });
}
