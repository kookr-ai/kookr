import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { AgyCliAdapter } from '../adapters/agy-cli-adapter.js';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { AgentAvailabilityService } from './agent-availability.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

/**
 * Server-level regression for "agy-cli unavailable until Kookr restarts": the
 * boot-time `agy --version` probe times out on a loaded host. The server must
 * report why the agent is unavailable, refuse a pinned launch with that
 * reason, and list the agent to dashboards once a later re-probe passes —
 * all without a restart.
 */
describe('server: agent that failed its startup preflight', () => {
  let tempDir: string;
  let server: KookrServerInternal | undefined;
  let ws: WebSocket | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-agent-availability-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    ws?.close();
    await server?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('is reported on /api/health, refused with its reason, then launched and listed once the binary responds', { timeout: 60_000 }, async () => {
    let hostBusy = true;
    const agyProbeExec = vi.fn(async () => {
      if (hostBusy) {
        throw Object.assign(new Error('Command failed: agy --version'), { code: null, killed: true, signal: 'SIGTERM' });
      }
      return { stdout: '1.5.23\n', stderr: '' };
    });
    const agentAvailability = new AgentAvailabilityService({
      logger: { log: () => {}, warn: () => {} },
      retryDelaysMs: [3_600_000], // background re-probes only when the test asks
      onDemandMinIntervalMs: 0,
      resolveOnPath: async (bin) => `/usr/local/bin/${bin}`,
    });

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
      claudeDir: join(tempDir, 'claude'),
      agentPreflight: {
        claudeProbeExec: async () => ({ stdout: '1.0.0\n', stderr: '' }),
        codexProbeExec: async () => ({ stdout: '1.0.0\n', stderr: '' }),
        grokInstalledState: { kind: 'absent', reason: 'grok stubbed' },
        agyProbeExec,
        agentAvailability,
      },
    });
    const addr = server.httpServer.address();
    if (!addr || typeof addr !== 'object') throw new Error('server not listening');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. /api/health says agy-cli is unavailable and why.
    const health = await (await fetch(`${baseUrl}/api/health`)).json() as {
      agentAvailability?: Array<{ agentType: string; status: string; reason?: string; cause?: string; nextCheckAt?: string }>;
    };
    expect(health.agentAvailability?.find((e) => e.agentType === 'agy-cli')).toMatchObject({
      status: 'unavailable',
      cause: 'timeout',
      reason: expect.stringContaining('timed out'),
      nextCheckAt: expect.any(String),
    });

    // 2. A pinned launch while the binary is still slow: 503 with the reason, no task.
    const refused = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello agy', cwd: tempDir, agentType: 'agy-cli' }),
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      code: 'agent_unavailable',
      agentType: 'agy-cli',
      error: expect.stringContaining('timed out'),
    });

    // 3. Open dashboard: the first snapshot does not list agy-cli.
    ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    const snapshots: Array<{ availableAgentTypes?: Array<{ type: string }> }> = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string; availableAgentTypes?: Array<{ type: string }> };
      if (msg.type === 'snapshot') snapshots.push(msg);
    });
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(snapshots[0]!.availableAgentTypes?.map((a) => a.type)).not.toContain('agy-cli');

    // 4. The host calms down. A pinned launch through the real HTTP path
    //    re-checks agy-cli on the spot, registers it and launches on it — no
    //    restart. (The agy launch itself is stubbed: the fake terminal backend
    //    never paints agy's prompt screen.)
    hostBusy = false;
    const launch = vi.spyOn(AgyCliAdapter.prototype, 'launch').mockResolvedValue('kookr-agy-recovered');
    const launched = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello again agy', cwd: tempDir, agentType: 'agy-cli' }),
    });
    expect(launched.status).toBe(201);
    expect(await launched.json()).toMatchObject({ agentType: 'agy-cli' });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(agentAvailability.snapshot().find((e) => e.agentType === 'agy-cli')).toMatchObject({
      status: 'available',
      version: '1.5.23',
    });

    // 5. Open dashboards get a snapshot that lists agy-cli.
    await vi.waitFor(
      () => expect(snapshots.at(-1)!.availableAgentTypes?.map((a) => a.type)).toContain('agy-cli'),
      { timeout: 10_000 },
    );
    const healthAfter = await (await fetch(`${baseUrl}/api/health`)).json() as {
      agentAvailability?: Array<{ agentType: string; status: string; recoveredAt?: string }>;
    };
    expect(healthAfter.agentAvailability?.find((e) => e.agentType === 'agy-cli')).toMatchObject({
      status: 'available',
      recoveredAt: expect.any(String),
    });
  });
});
