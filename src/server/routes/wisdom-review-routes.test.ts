// Routes of the monthly wisdom review (issue #4316, M4): status is read-only,
// start passes dryRun, and no route records a rating.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { SUPERVISOR_TOKEN_ENV } from '../supervisor-auth.js';
import { registerWisdomReviewRoutes } from './wisdom-review-routes.js';

const saved = process.env[SUPERVISOR_TOKEN_ENV];
beforeEach(() => { process.env[SUPERVISOR_TOKEN_ENV] = 'sup-token'; });
afterEach(() => { if (saved === undefined) delete process.env[SUPERVISOR_TOKEN_ENV]; else process.env[SUPERVISOR_TOKEN_ENV] = saved; });

function app(service?: { status: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }) {
  const a = new Hono();
  registerWisdomReviewRoutes(a, service ? { service: service as never } : {});
  return a;
}

describe('wisdom review routes', () => {
  it('GET returns the status', async () => {
    const status = vi.fn(async () => ({ review: null, skipStreak: 0 }));
    const res = await app({ status, start: vi.fn() }).request('/api/wisdom-review');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ review: null, skipStreak: 0 });
  });

  it('start passes dryRun, without a supervisor token (a scheduled task has none)', async () => {
    const start = vi.fn(async () => ({ status: 'dry_run' }));
    const a = app({ status: vi.fn(), start });
    expect((await a.request('/api/wisdom-review/start', { method: 'POST', body: '{}' })).status).toBe(200);
    expect(start).toHaveBeenLastCalledWith({ dryRun: false });
    const res = await a.request('/api/wisdom-review/start', {
      method: 'POST', headers: { authorization: 'Bearer sup-token', 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: true }),
    });
    expect(res.status).toBe(200);
    expect(start).toHaveBeenCalledWith({ dryRun: true });
    const bad = await a.request('/api/wisdom-review/start', { method: 'POST', headers: { authorization: 'Bearer sup-token' }, body: JSON.stringify({ dryRun: 'yes' }) });
    expect(bad.status).toBe(400);
  });

  it('answers 503 when the review is switched off', async () => {
    expect((await app().request('/api/wisdom-review')).status).toBe(503);
  });

  it('has no route that records a rating', async () => {
    const a = app({ status: vi.fn(), start: vi.fn() });
    for (const path of ['/api/wisdom-review/rate', '/api/wisdom-review/submit']) {
      expect((await a.request(path, { method: 'POST', headers: { authorization: 'Bearer sup-token' }, body: '{}' })).status).toBe(404);
    }
  });
});
