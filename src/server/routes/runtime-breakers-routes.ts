/**
 * Owner-only dashboard routes for runtime spend/loop/CPU circuit breakers
 * (`GET /api/runtime-breakers`, `PATCH /api/runtime-breakers/mode`,
 * `POST /api/runtime-breakers/incidents`,
 * `POST /api/runtime-breakers/incidents/:id/preview`,
 * `POST /api/runtime-breakers/targets/:targetId/resume`).
 *
 * Writes require browser same-origin headers (`fromDashboard`), scrub secrets
 * server-side before saving, record `breaker` `GuardedEvent` rows, and fail
 * closed on resume until a matching unrotated incident is dry-run previewed.
 */

import type { Hono } from 'hono';
import { z } from 'zod';
import { isSafeObjectKey } from '../../shared/contracts/detector-quarantine.js';
import { MAX_CAP_OVERRIDE_USD } from '../../shared/contracts/runtime-breakers.js';
import type { RuntimeBreakersStore } from '../runtime-breakers-store.js';
import { fromDashboard } from './lucy-standing-orders-routes.js';

export interface RuntimeBreakersRouteDeps {
  store?: RuntimeBreakersStore;
}

const NOT_FROM_DASHBOARD_BREAKERS = {
  error: 'dashboard_only',
  message: 'Runtime circuit breakers are modified from the dashboard in a browser.',
};

const MODE_SCHEMA = z.object({
  dryRun: z.boolean(),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});

const TIMELINE_STEP_SCHEMA = z.object({
  id: z.string().min(1).max(128),
  timestampIso: z.string().min(1).max(64).refine((v) => !Number.isNaN(Date.parse(v))),
  label: z.string().max(400),
  detail: z.string().max(1000),
  severity: z.enum(['ok', 'info', 'warning', 'critical']),
});

const INCIDENT_SCHEMA = z.object({
  id: z.string().trim().min(1).max(128).refine(isSafeObjectKey, 'Invalid incident id'),
  targetId: z.string().trim().min(1).max(128).refine(isSafeObjectKey, 'Invalid targetId'),
  targetName: z.string().min(1).max(400),
  reason: z.enum(['hard_cap_usd', 'error_loop', 'cpu_cooldown']).nullable(),
  softWarning: z.boolean(),
  dryRun: z.boolean(),
  enforcedPause: z.boolean(),
  spendUsd: z.number().finite().nonnegative(),
  p90Usd: z.number().finite().positive().nullable(),
  hardCapUsd: z.number().finite().positive().nullable(),
  identicalErrorCount: z.number().finite().nonnegative(),
  cpuPercent: z.number().finite().nullable(),
  auditRef: z.string().max(64),
  trippedAtIso: z.string().min(1).max(64).refine((v) => !Number.isNaN(Date.parse(v))),
  timeline: z.array(TIMELINE_STEP_SCHEMA).max(32),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});

const PREVIEW_SCHEMA = z.object({
  capBumpUsd: z.number().finite().nonnegative().max(MAX_CAP_OVERRIDE_USD).optional(),
  label: z.string().max(400).optional(),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
}).optional();

const RESUME_SCHEMA = z.object({
  capBumpUsd: z.number().finite().nonnegative().max(MAX_CAP_OVERRIDE_USD).optional(),
  targetName: z.string().max(400).optional(),
  incidentId: z.string().trim().min(1).max(128).refine(isSafeObjectKey, 'Invalid incidentId').optional(),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
}).optional();

export function registerRuntimeBreakersRoutes(app: Hono, deps: RuntimeBreakersRouteDeps): void {
  app.get('/api/runtime-breakers', (c) => {
    if (!deps.store) return c.json({ error: 'runtime_breakers_unavailable' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json(deps.store.getState());
  });

  app.patch('/api/runtime-breakers/mode', async (c) => {
    if (!deps.store) return c.json({ error: 'runtime_breakers_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_BREAKERS, 403);
    const raw = await c.req.json().catch(() => null);
    const parsed = MODE_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Send { "dryRun": boolean }.' }, 400);
    }
    const result = await deps.store.setDryRun(parsed.data.dryRun, {
      idempotencyKey: parsed.data.idempotencyKey,
    });
    return c.json({ ...result.state, event: result.event, duplicate: result.duplicate });
  });

  app.post('/api/runtime-breakers/incidents', async (c) => {
    if (!deps.store) return c.json({ error: 'runtime_breakers_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_BREAKERS, 403);
    const raw = await c.req.json().catch(() => null);
    const parsed = INCIDENT_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid breaker incident payload.', issues: parsed.error.issues }, 400);
    }
    const { idempotencyKey, ...incident } = parsed.data;
    const result = await deps.store.recordIncident({ incident, idempotencyKey });
    return c.json(
      { ...result.state, incident: result.incident, duplicate: result.duplicate, event: result.event },
      result.duplicate ? 200 : 201,
    );
  });

  app.post('/api/runtime-breakers/incidents/:id/preview', async (c) => {
    if (!deps.store) return c.json({ error: 'runtime_breakers_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_BREAKERS, 403);
    const incidentId = c.req.param('id').trim();
    if (!incidentId || !isSafeObjectKey(incidentId)) {
      return c.json({ error: 'invalid_id', message: 'Invalid incident id.' }, 400);
    }
    const raw = await c.req.json().catch(() => undefined);
    const parsed = PREVIEW_SCHEMA.safeParse(raw === null ? undefined : raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid preview payload.' }, 400);
    }
    const result = await deps.store.previewIncident(incidentId, parsed.data);
    if (!result.ok) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ...result.state, event: result.event, duplicate: result.duplicate });
  });

  app.post('/api/runtime-breakers/targets/:targetId/resume', async (c) => {
    if (!deps.store) return c.json({ error: 'runtime_breakers_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_BREAKERS, 403);
    const targetId = c.req.param('targetId').trim();
    if (!targetId || !isSafeObjectKey(targetId)) {
      return c.json({ error: 'invalid_target', message: 'Invalid target id.' }, 400);
    }
    const raw = await c.req.json().catch(() => undefined);
    const parsed = RESUME_SCHEMA.safeParse(raw === null ? undefined : raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid resume payload.' }, 400);
    }
    const result = await deps.store.resumeTarget(targetId, parsed.data);
    if (!result.ok) {
      return c.json({
        error: 'preview_required',
        message: 'Run Dry-Run Preview on a live breaker incident before resuming this paused target.',
      }, 409);
    }
    return c.json({ ...result.state, event: result.event, duplicate: result.duplicate });
  });
}
