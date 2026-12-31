import { describe, it, expect, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerPluginAutoUpdateRoutes } from './plugin-auto-update-routes.js';
import * as autoUpdateWiring from '../plugin-manager/auto-update-wiring.js';
import { AutoUpdateStore } from '../plugin-manager/auto-update-store.js';
import { PluginMutationService } from '../plugin-manager/mutation-service.js';
import type { TaskStore } from '../../core/tasks.js';
import type { AutoUpdateActionResult, AutoUpdateSurface } from '../../shared/contracts/plugins.js';

describe('plugin auto-update routes', () => {
  let dir: string;
  let home: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function makeApp(pluginMutationService?: PluginMutationService): { app: Hono; dir: string } {
    dir = mkdtempSync(join(tmpdir(), 'plugin-au-routes-'));
    home = mkdtempSync(join(tmpdir(), 'plugin-au-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    const taskStore = { viewLiveTasks: () => [] } as unknown as TaskStore;
    const app = new Hono();
    registerPluginAutoUpdateRoutes(app, {
      taskStore,
      kookrDir: dir,
      serverCwd: dir,
      serverPort: 0,
      hookHomeDir: home,
      ...(pluginMutationService ? { pluginMutationService } : {}),
    });
    return { app, dir };
  }

  it('PUT sets a policy and persists it; GET surface reflects it', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/stripe@mkt/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'apply-when-idle' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AutoUpdateActionResult;
    expect(body.plugin.policy).toBe('apply-when-idle');

    expect(await new AutoUpdateStore(dir).getPolicy('stripe@mkt')).toBe('apply-when-idle');

    const surface = (await app.request('/api/plugins/auto-update').then((r) => r.json())) as AutoUpdateSurface;
    expect(surface.applyEnabled).toBe(false); // default-off env gate
    expect(surface.plugins.find((p) => p.pluginId === 'stripe@mkt')?.policy).toBe('apply-when-idle');
  });

  it('caches GET /api/plugins/auto-update, supports ?fresh=1 bypass, and invalidates on PUT', async () => {
    const { app } = makeApp();

    const first = await app.request('/api/plugins/auto-update');
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Kookr-Cache')).toBe('miss');
    const fetchedAt = first.headers.get('X-Kookr-Fetched-At');
    expect(fetchedAt).toBeTruthy();

    const second = await app.request('/api/plugins/auto-update');
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Kookr-Cache')).toBe('hit');
    expect(second.headers.get('X-Kookr-Fetched-At')).toBe(fetchedAt);

    const bypassed = await app.request('/api/plugins/auto-update?fresh=1');
    expect(bypassed.status).toBe(200);
    expect(bypassed.headers.get('X-Kookr-Cache')).toBe('bypass');

    const put = await app.request('/api/plugins/stripe@mkt/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'notify' }),
    });
    expect(put.status).toBe(200);

    const afterPut = await app.request('/api/plugins/auto-update');
    expect(afterPut.status).toBe(200);
    expect(afterPut.headers.get('X-Kookr-Cache')).toBe('miss');
    const surface = (await afterPut.json()) as AutoUpdateSurface;
    expect(surface.plugins.find((p) => p.pluginId === 'stripe@mkt')?.policy).toBe('notify');
  });

  it('returns 503 with error body on GET /api/plugins/auto-update failure without caching it', async () => {
    const { app } = makeApp();
    const spy = vi.spyOn(autoUpdateWiring, 'buildAutoUpdateService').mockRejectedValueOnce(new Error('store offline'));
    try {
      const failed = await app.request('/api/plugins/auto-update');
      expect(failed.status).toBe(503);
      expect(failed.headers.get('X-Kookr-Cache')).toBe('miss');
      expect(failed.headers.get('X-Kookr-Fetched-At')).toBeTruthy();
      expect(await failed.json()).toEqual({ error: 'store offline' });

      const recovered = await app.request('/api/plugins/auto-update');
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get('X-Kookr-Cache')).toBe('miss');
      const surface = (await recovered.json()) as AutoUpdateSurface;
      expect(surface.applyEnabled).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects an invalid plugin id', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/noat/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'off' }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects an invalid policy value', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/a@m/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'sometimes' }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects an invalid JSON body', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/a@m/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it.each([['null', 'null'], ['an array', '[]'], ['a number', '1']])('rejects a %s JSON body with 400 (#4358)', async (_name, raw) => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/a@m/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: raw,
    });
    expect(res.status).toBe(400);
  });

  it('dismiss-banner returns ok for a plugin with no banner', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/a@m/auto-update/dismiss-banner', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AutoUpdateActionResult;
    expect(body.plugin.banner).toBeNull();
  });

  it('dismiss-banner returns 409 and keeps the banner while another mutation holds the lock', async () => {
    const mutation = new PluginMutationService();
    const { app, dir: kookrDir } = makeApp(mutation);
    const store = new AutoUpdateStore(kookrDir);
    await store.update((d) => {
      d.banners['a@m'] = { pluginId: 'a@m', kind: 'verify-failed', message: 'm', raisedAt: 't' };
    });
    let release!: () => void;
    const held = mutation.withLock('test-holder', () => new Promise<void>((r) => (release = r)));
    try {
      const res = await app.request('/api/plugins/a@m/auto-update/dismiss-banner', { method: 'POST' });
      expect(res.status).toBe(409);
      expect((await store.read()).banners['a@m']).toBeDefined();
    } finally {
      release();
      await held;
    }
  });

  it('evaluate returns 200 with the plugin view (degrades gracefully with no claude binary)', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/stripe@mkt/auto-update/evaluate', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AutoUpdateActionResult;
    expect(body.plugin.pluginId).toBe('stripe@mkt');
  });

  it('rollback with no retained snapshot returns 200 with the plugin view', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/stripe@mkt/auto-update/rollback', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AutoUpdateActionResult;
    expect(body.plugin.rollbackAvailable).toBe(false);
  });

  it('evaluate rejects an invalid plugin id', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/plugins/noat/auto-update/evaluate', { method: 'POST' });
    expect(res.status).toBe(400);
  });
});
