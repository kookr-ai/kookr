import type { Hono } from 'hono';
import {
  SentinelStartError,
  type SentinelService,
  type SentinelStartErrorCode,
} from '../sentinel/sentinel-service.js';

const START_ERROR_STATUS: Record<SentinelStartErrorCode, 400 | 404 | 409 | 503> = {
  invalid_duration: 400,
  target_not_found: 404,
  target_not_live: 409,
  already_covered: 409,
  disabled: 503,
};

/**
 * Supervisor-sentinel resource (RFC supervisor-sentinel, issue #4239, P0). In P0 every sentinel is a dry
 * run: it decides and logs, and never types, reopens, asks or alerts, whatever the request says.
 * `DELETE` ends the sentinel and cancels nothing.
 */
export function registerSentinelRoutes(
  app: Hono,
  deps: { sentinelService?: Pick<SentinelService, 'list' | 'get' | 'start' | 'stop' | 'disabled'> },
): void {
  const service = deps.sentinelService;

  app.get('/api/sentinels', (c) => {
    if (!service) return c.json({ sentinels: [], disabled: false });
    return c.json({ sentinels: service.list(), disabled: service.disabled() });
  });

  app.get('/api/sentinels/:id', (c) => {
    const id = c.req.param('id');
    const status = service?.get(id);
    if (!status) return c.json({ error: `Sentinel not found: ${id}` }, 404);
    return c.json(status);
  });

  app.post('/api/sentinels', async (c) => {
    if (!service) return c.json({ error: 'Sentinels are not available on this server.' }, 503);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }
    const o = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (typeof o.target !== 'string' || o.target.trim() === '') return c.json({ error: '`target` (a task id) is required.' }, 400);
    if (o.forMs !== undefined && typeof o.forMs !== 'number') return c.json({ error: '`forMs` must be a number of milliseconds.' }, 400);
    if (o.noTelegram !== undefined && typeof o.noTelegram !== 'boolean') return c.json({ error: '`noTelegram` must be a boolean.' }, 400);
    try {
      const sentinel = service.start({
        targetTaskId: o.target.trim(),
        ...(o.forMs !== undefined ? { forMs: o.forMs } : {}),
        ...(o.noTelegram !== undefined ? { noTelegram: o.noTelegram } : {}),
      });
      return c.json({ ok: true, sentinel }, 201);
    } catch (err) {
      if (err instanceof SentinelStartError) {
        return c.json({ error: err.message, code: err.code, ...(err.sentinelId ? { sentinelId: err.sentinelId } : {}) }, START_ERROR_STATUS[err.code]);
      }
      throw err;
    }
  });

  app.delete('/api/sentinels/:id', (c) => {
    const id = c.req.param('id');
    const status = service?.stop(id);
    if (!status) return c.json({ error: `Sentinel not found: ${id}` }, 404);
    return c.json({ ok: true, sentinel: status });
  });
}
