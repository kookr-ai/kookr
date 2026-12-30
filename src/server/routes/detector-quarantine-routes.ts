/**
 * Owner-only dashboard routes for noisy anomaly-detector quarantine overrides
 * (`GET /api/detector-quarantine`, `PATCH /api/detector-quarantine/:detectorType`,
 * `POST /api/detector-quarantine/:detectorType/restore`).
 *
 * Writes require browser same-origin headers (`fromDashboard`) and atomically
 * emit a `policy` `GuardedEvent` server-side via the store.
 */

import type { Hono } from 'hono';
import { z } from 'zod';
import { isSafeObjectKey, SAFE_DETECTOR_TYPE_PATTERN } from '../../shared/contracts/detector-quarantine.js';
import type { DetectorQuarantineStore, QuarantineSeedSnapshot } from '../detector-quarantine-store.js';
import { fromDashboard } from './lucy-standing-orders-routes.js';

export interface DetectorQuarantineRouteDeps {
  store?: DetectorQuarantineStore;
}

const NOT_FROM_DASHBOARD_QUARANTINE = {
  error: 'dashboard_only',
  message: 'Detector quarantine overrides are set from the dashboard in a browser.',
};

const SEED_FIELDS = {
  fireRate: z.number().finite().min(0).max(1).optional(),
  fires: z.number().finite().nonnegative().optional(),
  checks: z.number().finite().nonnegative().optional(),
  shadowedAtIso: z.string().min(1).max(64).refine((v) => !Number.isNaN(Date.parse(v))).optional(),
};

const PATCH_TTL_SCHEMA = z.object({
  ttlDays: z.union([z.literal(7), z.literal(14)]),
  ...SEED_FIELDS,
});

const RESTORE_SCHEMA = z.object(SEED_FIELDS).optional();

function extractSeed(input: {
  fireRate?: number;
  fires?: number;
  checks?: number;
  shadowedAtIso?: string;
} | undefined): QuarantineSeedSnapshot | undefined {
  if (!input) return undefined;
  if (input.fireRate === undefined || input.fires === undefined || input.checks === undefined) {
    return undefined;
  }
  return {
    fireRate: input.fireRate,
    fires: input.fires,
    checks: input.checks,
    ...(input.shadowedAtIso ? { shadowedAtIso: input.shadowedAtIso } : {}),
  };
}

function isValidDetectorParam(detectorType: string): boolean {
  return isSafeObjectKey(detectorType) && SAFE_DETECTOR_TYPE_PATTERN.test(detectorType);
}

export function registerDetectorQuarantineRoutes(app: Hono, deps: DetectorQuarantineRouteDeps): void {
  app.get('/api/detector-quarantine', (c) => {
    if (!deps.store) return c.json({ error: 'detector_quarantine_unavailable' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ entries: deps.store.list() });
  });

  app.patch('/api/detector-quarantine/:detectorType', async (c) => {
    if (!deps.store) return c.json({ error: 'detector_quarantine_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_QUARANTINE, 403);
    const detectorType = c.req.param('detectorType');
    if (!isValidDetectorParam(detectorType)) {
      return c.json({ error: 'invalid_detector', message: 'Invalid detector type identifier.' }, 400);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = PATCH_TTL_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Send { "ttlDays": 7 | 14 }.' }, 400);
    }
    const result = await deps.store.setTtl(detectorType, parsed.data.ttlDays, extractSeed(parsed.data));
    if (!result.ok) {
      return c.json({ error: result.reason }, result.reason === 'not_found' ? 404 : 400);
    }
    return c.json({ entry: result.entry, event: result.event, duplicate: result.duplicate });
  });

  app.post('/api/detector-quarantine/:detectorType/restore', async (c) => {
    if (!deps.store) return c.json({ error: 'detector_quarantine_unavailable' }, 404);
    if (!fromDashboard(c)) return c.json(NOT_FROM_DASHBOARD_QUARANTINE, 403);
    const detectorType = c.req.param('detectorType');
    if (!isValidDetectorParam(detectorType)) {
      return c.json({ error: 'invalid_detector', message: 'Invalid detector type identifier.' }, 400);
    }
    const raw = await c.req.json().catch(() => undefined);
    const parsed = RESTORE_SCHEMA.safeParse(raw === null ? undefined : raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid restore payload.' }, 400);
    }
    const result = await deps.store.restore(detectorType, extractSeed(parsed.data));
    if (!result.ok) {
      return c.json({ error: result.reason }, result.reason === 'not_found' ? 404 : 400);
    }
    return c.json({ entry: result.entry, event: result.event, duplicate: result.duplicate });
  });
}
