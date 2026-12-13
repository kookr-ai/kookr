/**
 * Server boot isolation for QuotaAdapter when `claudeDir` is overridden.
 *
 * Test servers (including `e2e/test-server.ts`) pass an empty temporary
 * `claudeDir` so they do not inspect the developer's real `~/.claude`.
 * `createKookrServerInternal` must thread `<claudeDir>/.credentials.json` to
 * `QuotaAdapter`, so a host with a logged-in Claude account never polls
 * Anthropic's usage endpoint or broadcasts a live `quotaStatus` into tests.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

describe('server boot: QuotaAdapter claudeDir isolation', () => {
  let tempDir: string;
  let server: KookrServerInternal | null = null;
  let savedHome: string | undefined;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-quota-isolation-'));
    savedHome = process.env.HOME;
    // Plant a decoy credentials file under a fake HOME so this test fails
    // deterministically (even on clean CI hosts with no real ~/.claude login)
    // if `createKookrServerInternal` stops honoring `claudeDir`.
    const fakeHome = join(tempDir, 'home');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'decoy-host-token' } }),
      'utf-8',
    );
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = null;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('passing an empty claudeDir ignores HOME/.claude/.credentials.json and never calls Anthropic', { timeout: 30_000 }, async () => {
    const anthropicUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (url.includes('api.anthropic.com')) {
        anthropicUrls.push(url);
        return Promise.reject(new Error(`unexpected Anthropic fetch: ${url}`));
      }
      return originalFetch(input, init);
    });

    const claudeDir = join(tempDir, 'claude');
    mkdirSync(claudeDir, { recursive: true });

    server = await createKookrServerInternal({
      port: 0,
      host: '127.0.0.1',
      kookrDir: tempDir,
      tasksFile: join(tempDir, 'tasks.json'),
      hooksDir: join(tempDir, 'hooks'),
      settingsDir: join(tempDir, 'settings'),
      serverCwd: '/test/cwd',
      frontendDir: join(tempDir, 'frontend'),
      saveIntervalMs: 600_000,
      livenessIntervalMs: 600_000,
      terminalBackend: new FakeTerminalBackend(),
      claudeDir,
    });

    const base = `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
    type HealthResponse = {
      quota?: unknown;
      quotaPoller?: { state: string; lastError: string | null };
    };

    let health: HealthResponse | null = null;
    await expect.poll(async () => {
      const res = await originalFetch(`${base}/api/health`);
      health = (await res.json()) as HealthResponse;
      return health.quotaPoller?.state;
    }, { timeout: 10_000 }).toBe('disabled');

    expect(health).not.toBeNull();
    expect(health!.quota ?? null).toBeNull();
    expect(health!.quotaPoller?.lastError).toContain('<credentials>');
    expect(health!.quotaPoller?.lastError).not.toContain(claudeDir);
    expect(anthropicUrls).toEqual([]);
  });
});
