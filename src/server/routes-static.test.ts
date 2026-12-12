import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRoutes } from './routes.js';
import type { RouteDeps } from './routes/shared.js';
import { swapDirectory } from '../../scripts/build-frontend.mjs';

function makeDeps(frontendDir: string, serverCwd: string): RouteDeps {
  return { frontendDir, serverCwd, serverPort: 4800 } as unknown as RouteDeps;
}

describe('createRoutes serveStatic gating', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let tempDir: string;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-routes-static-'));
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  });

  // Regression: in `pnpm dev` mode the frontend is served by Vite and
  // dist/frontend doesn't exist. serveStatic must not be mounted, otherwise
  // @hono/node-server logs `serveStatic: root path '...' is not found` once
  // at registration time.
  it('skips serveStatic and emits no warning when frontendDir is absent', () => {
    const absentDir = join(tempDir, 'never-created');
    createRoutes(makeDeps(absentDir, tempDir));
    const warned = consoleErrorSpy.mock.calls.some((args) =>
      args.some((a) => typeof a === 'string' && a.includes('serveStatic') && a.includes('is not found')),
    );
    expect(warned).toBe(false);
  });

  it('mounts serveStatic without warning when frontendDir exists (production layout)', () => {
    const frontendDir = join(tempDir, 'frontend');
    mkdirSync(frontendDir, { recursive: true });
    const app = createRoutes(makeDeps(frontendDir, tempDir));
    const warned = consoleErrorSpy.mock.calls.some((args) =>
      args.some((a) => typeof a === 'string' && a.includes('serveStatic') && a.includes('is not found')),
    );
    expect(warned).toBe(false);
    expect(app).toBeDefined();
  });

  it('returns 404 with Cache-Control: no-store for missing /assets/* instead of immutable SPA HTML', async () => {
    const frontendDir = join(tempDir, 'frontend');
    mkdirSync(join(frontendDir, 'assets'), { recursive: true });
    writeFileSync(join(frontendDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    writeFileSync(join(frontendDir, 'assets', 'LaunchTaskDialog-current.js'), 'export const ok = true;');
    const app = createRoutes(makeDeps(frontendDir, tempDir));

    const missing = await app.request('http://localhost/assets/LaunchTaskDialog-stale.js');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(missing.headers.get('content-type') ?? '').not.toContain('text/html');
    expect(await missing.text()).not.toContain('<!doctype html>');

    const present = await app.request('http://localhost/assets/LaunchTaskDialog-current.js');
    expect(present.status).toBe(200);
    expect(present.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const spa = await app.request('http://localhost/dashboard');
    expect(spa.status).toBe(200);
    expect(spa.headers.get('cache-control')).toBe('no-cache');
    expect(spa.headers.get('content-type')).toContain('text/html');
  });

  it('serves GET /_kookr/clear-cache with Clear-Site-Data: "cache" and no-store even when serveStatic and API auth are enabled', async () => {
    const frontendDir = join(tempDir, 'frontend');
    mkdirSync(frontendDir, { recursive: true });
    writeFileSync(join(frontendDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    const app = createRoutes({
      ...makeDeps(frontendDir, tempDir),
      apiAuth: { required: true, token: 'secret-token-value-at-least-24' },
    });

    const res = await app.request('http://lan.example/_kookr/clear-cache', {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('clear-site-data')).toBe('"cache"');

    const crossSite = await app.request('http://lan.example/_kookr/clear-cache', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get('cache-control')).toBe('no-store');
    expect(crossSite.headers.get('clear-site-data')).toBeNull();
  });

  it('shares request-duration metrics between createRoutes middleware and diagnostics route', async () => {
    const absentDir = join(tempDir, 'never-created');
    const app = createRoutes(makeDeps(absentDir, tempDir));

    const anomalyStats = await app.request('/api/anomaly-stats');
    expect(anomalyStats.status).toBe(200);

    const diagnostics = await app.request('/api/diagnostics/request-latencies');
    expect(diagnostics.status).toBe(200);
    const body = await diagnostics.json();
    expect(body).toEqual(expect.objectContaining({
      schemaVersion: 'request-duration-metrics.v1',
      routeCount: 1,
      routes: [expect.objectContaining({
        method: 'GET',
        route: '/api/anomaly-stats',
        count: 1,
        sampleCount: 1,
      })],
    }));
  });
});

describe('createRoutes JSON request body limit', () => {
  afterEach(() => {
    delete process.env.KOOKR_REQUEST_BODY_LIMIT_BYTES;
  });

  it('rejects oversized API JSON request bodies before route handlers', async () => {
    const app = createRoutes({
      ...makeDeps('/nonexistent-frontend', '/repo'),
      requestBodyLimitBytes: 32,
    });

    const res = await app.request('http://localhost/api/does-not-exist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(64) }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: 'request-body-too-large',
      message: 'JSON request body exceeds the 32 byte limit',
      limitBytes: 32,
    });
  });

  it('keeps API auth ahead of the body-reading guard on non-loopback binds', async () => {
    const app = createRoutes({
      ...makeDeps('/nonexistent-frontend', '/repo'),
      apiAuth: { required: true, token: 'secret' },
      requestBodyLimitBytes: 32,
    });

    const res = await app.request('http://lan.example/api/does-not-exist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(64) }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('lets normal-sized API JSON request bodies continue to routing', async () => {
    const app = createRoutes({
      ...makeDeps('/nonexistent-frontend', '/repo'),
      requestBodyLimitBytes: 128,
    });

    const res = await app.request('http://localhost/api/does-not-exist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not Found' });
  });

  it('uses KOOKR_REQUEST_BODY_LIMIT_BYTES when route deps do not override it', async () => {
    process.env.KOOKR_REQUEST_BODY_LIMIT_BYTES = '40';
    const app = createRoutes(makeDeps('/nonexistent-frontend', '/repo'));

    const res = await app.request('http://localhost/api/does-not-exist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(64) }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: 'request-body-too-large',
      message: 'JSON request body exceeds the 40 byte limit',
      limitBytes: 40,
    });
  });
});

describe('build-frontend swapDirectory', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-build-swap-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('installs a fresh staged directory and swaps over an existing target', () => {
    const target = join(tempDir, 'frontend');
    const stage1 = join(tempDir, 'frontend.next.1');
    mkdirSync(stage1, { recursive: true });
    writeFileSync(join(stage1, 'index.html'), 'v1');
    swapDirectory(stage1, target);
    expect(readFileSync(join(target, 'index.html'), 'utf8')).toBe('v1');
    expect(existsSync(stage1)).toBe(false);

    const stage2 = join(tempDir, 'frontend.next.2');
    mkdirSync(stage2, { recursive: true });
    writeFileSync(join(stage2, 'index.html'), 'v2');
    swapDirectory(stage2, target);
    expect(readFileSync(join(target, 'index.html'), 'utf8')).toBe('v2');
    expect(existsSync(stage2)).toBe(false);
  });

  it('restores the previous target directory if moving the staged directory fails', () => {
    const target = join(tempDir, 'frontend');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'index.html'), 'keep-me');

    expect(() => swapDirectory(join(tempDir, 'missing-stage'), target)).toThrow();
    expect(readFileSync(join(target, 'index.html'), 'utf8')).toBe('keep-me');
  });
});
