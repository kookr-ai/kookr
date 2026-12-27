import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  OpenArtifactsBusyError,
  OpenArtifactsCommandError,
  type OpenArtifactsService,
} from '../open-artifacts-service.js';
import type { OpenArtifactsStatus } from '../../shared/contracts/open-artifacts.js';
import { registerOpenArtifactsRoutes } from './open-artifacts-routes.js';

const sampleStatus: OpenArtifactsStatus = {
  nodeVersion: '24.11.1',
  nodeOk: true,
  cliInstalled: true,
  cliVersion: '0.38.1',
  cliPath: '/usr/local/bin/open-artifacts',
  sharedSkillInstalled: false,
  sharedSkillVersion: null,
  configuredPort: 4820,
  daemon: { running: true, url: 'http://127.0.0.1:4820', port: 4820, version: '0.38.1', portConflictWithKookr: false },
  harnesses: [],
  summary: { installedCount: 1, totalDetectedInstallable: 1, ready: true },
  manualCliCommand: 'npm install -g @openartifactsai/cli',
  recommendedPortCommand: 'open-artifacts config set serverPort 4820 && open-artifacts daemon restart',
  checkedAt: '2026-12-27T18:30:00.000Z',
};

function makeApp(service: Pick<OpenArtifactsService, 'detectStatus' | 'runAction'>) {
  const app = new Hono();
  registerOpenArtifactsRoutes(app, { openArtifactsService: service as OpenArtifactsService });
  return app;
}

describe('open-artifacts routes', () => {
  it('GET /api/open-artifacts/status returns detected status', async () => {
    const app = makeApp({
      detectStatus: vi.fn(async () => sampleStatus),
      runAction: vi.fn(),
    });
    const res = await app.request('/api/open-artifacts/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sampleStatus);
  });

  it('POST /api/open-artifacts/action validates JSON and action payload', async () => {
    const app = makeApp({
      detectStatus: vi.fn(async () => sampleStatus),
      runAction: vi.fn(),
    });
    expect(
      (await app.request('/api/open-artifacts/action', { method: 'POST', body: '{bad' })).status,
    ).toBe(400);
    expect(
      (
        await app.request('/api/open-artifacts/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'install-harness', harness: 'unknown' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request('/api/open-artifacts/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'configure-port', port: 4801 }),
        })
      ).status,
    ).toBe(400);
  });

  it('POST /api/open-artifacts/action maps ok, 409 busy, and 500 command errors', async () => {
    const runAction = vi.fn(async () => ({
      status: 'ok' as const,
      action: 'install-cli' as const,
      message: 'Installed Open Artifacts CLI v0.38.1.',
      openArtifacts: sampleStatus,
    }));
    const app = makeApp({
      detectStatus: vi.fn(async () => sampleStatus),
      runAction,
    });

    const okRes = await app.request('/api/open-artifacts/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install-cli' }),
    });
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { status: string }).status).toBe('ok');

    runAction.mockResolvedValueOnce({
      status: 'blocked' as const,
      action: 'configure-port' as const,
      message: 'Blocked by agentAccess: protected.',
      manualCommands: ['open-artifacts config set serverPort 4820', 'open-artifacts daemon restart'],
      openArtifacts: sampleStatus,
    });
    const blockedRes = await app.request('/api/open-artifacts/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'configure-port', port: 4820 }),
    });
    expect(blockedRes.status).toBe(200);
    const blockedBody = (await blockedRes.json()) as { status: string; manualCommands: string[] };
    expect(blockedBody.status).toBe('blocked');
    expect(blockedBody.manualCommands).toContain('open-artifacts config set serverPort 4820');

    runAction.mockRejectedValueOnce(new OpenArtifactsBusyError());
    const busyRes = await app.request('/api/open-artifacts/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install-cli' }),
    });
    expect(busyRes.status).toBe(409);

    runAction.mockRejectedValueOnce(
      new OpenArtifactsCommandError('boom', ['npm install -g @openartifactsai/cli']),
    );
    const errRes = await app.request('/api/open-artifacts/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install-cli' }),
    });
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { error: string; manualCommands: string[] };
    expect(errBody.error).toBe('boom');
    expect(errBody.manualCommands).toEqual(['npm install -g @openartifactsai/cli']);
  });
});
