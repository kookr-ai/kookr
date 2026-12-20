import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRelayServer, type RelayServerHandle } from '../../relay/server.js';
import { createRelayConnectionManager, type RelayRuntimeHandle } from './relay-connection-manager.js';
import { relayConnectionCredentialsPath } from './relay-connection-store.js';
import { RELAY_HTTP_TIMEOUT_MS } from './relay-lifecycle.js';
import { relayLifecyclePaths } from './relay-lifecycle-paths.js';
import type { RemoteNodeStatus } from '../remote/node-client.js';

let relay: RelayServerHandle | null = null;

/** Hang until the request AbortSignal fires (proves control-plane fetches pass a timeout). */
function hungFetch(_url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error('expected AbortSignal on relay control-plane fetch'));
      return;
    }
    const abort = (): void => {
      reject(new DOMException('The operation was aborted.', 'TimeoutError'));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Collapse the production 5s budget so timeout-path tests stay fast. */
function speedUpRelayHttpTimeout(): void {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => (
    realTimeout(ms === RELAY_HTTP_TIMEOUT_MS ? 30 : ms)
  ));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await relay?.close();
  relay = null;
});

async function startRelay(): Promise<{ relayUrl: string; nodeId: string; nodeToken: string }> {
  relay = createRelayServer({ adminToken: 'admin-secret' });
  await new Promise<void>((resolve) => relay!.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { nodeId, nodeToken } = relay.registerNode();
  return { relayUrl: relay.url(), nodeId, nodeToken };
}

function fakeRuntime(onStop: () => void): RelayRuntimeHandle {
  const nodeStatus: RemoteNodeStatus = {
    relayConnected: true,
    protocolVersion: 1,
    nodeId: 'node-1' as RemoteNodeStatus['nodeId'],
    nodeEpoch: '1' as RemoteNodeStatus['nodeEpoch'],
    nodeMode: 'active',
    connectionState: 'connected',
    features: { enabled: [], disabled: [] },
  };
  return {
    nodeStatus,
    start: () => undefined,
    stop: async () => {
      nodeStatus.relayConnected = false;
      nodeStatus.connectionState = 'stopped';
      onStop();
    },
  };
}

describe('RelayConnectionManager', () => {
  it('starts stored credentials on restart and stops the previous runtime before reconnecting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-'));
    const { relayUrl, nodeId, nodeToken } = await startRelay();
    let starts = 0;
    let stops = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => { stops += 1; });
      },
    });

    await manager.connect({ relayUrl, nodeId, relayToken: nodeToken });
    expect(starts).toBe(1);
    expect(manager.status()).toMatchObject({ source: 'stored', connectionState: 'connected', relayConnected: true });

    await manager.disconnect();
    expect(stops).toBe(1);
    expect(manager.status()).toMatchObject({ source: 'stored', connectionState: 'stopped', relayConnected: false });

    await manager.startConfigured();
    expect(starts).toBe(2);
    expect(stops).toBe(1);
    expect(manager.status()).toMatchObject({ source: 'stored', connectionState: 'connected', relayConnected: true });
  });

  it('reports authFailed for an invalid node token without starting a runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-auth-'));
    const { relayUrl } = await startRelay();
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    const status = await manager.connect({ relayUrl, nodeId: 'node-1', relayToken: 'wrong-token' });

    expect(starts).toBe(0);
    expect(status).toMatchObject({
      configured: true,
      source: 'stored',
      connectionState: 'authFailed',
      relayConnected: false,
      lastError: { code: 'authFailed' },
      setupDiagnosis: {
        recommendedAction: {
          kind: 'repairRelayPairing',
          command: 'Open Settings > Sharing and pair this node again.',
        },
      },
    });
    expect(JSON.stringify(status)).not.toContain('wrong-token');
  });

  it('distinguishes fix-env, restart-Kookr, and restart-relay setup actions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-setup-cwd-'));
    const kookrDir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-setup-state-'));
    const manager = createRelayConnectionManager({
      kookrDir,
      cwd,
      env: {},
      startRuntime: async () => fakeRuntime(() => undefined),
    });

    expect(manager.status().setupDiagnosis.recommendedAction).toMatchObject({
      kind: 'fixEnv',
      reason: 'No .env file or process relay admin token was found.',
    });

    await writeFile(join(cwd, '.env'), 'KOOKR_RELAY_ADMIN_TOKEN=admin-from-file\n', 'utf8');
    expect(manager.status().setupDiagnosis.recommendedAction).toMatchObject({
      kind: 'restartKookr',
      command: 'pnpm prod:restart',
    });

    const paths = relayLifecyclePaths(kookrDir);
    await mkdir(kookrDir, { recursive: true });
    await writeFile(paths.statePath, JSON.stringify({
      schemaVersion: 'relay-lifecycle-state.v1',
      mode: 'detached',
      pid: 99999999,
      command: ['node', 'relay/server.ts'],
      cwd,
      bindHost: '127.0.0.1',
      port: 8080,
      relayUrl: 'http://127.0.0.1:8080',
      stateDbPath: paths.dbPath,
      logPath: paths.logPath,
      startedAt: '2026-05-17T00:00:00.000Z',
      envFilePath: join(cwd, '.env'),
      envFileHash: 'old-hash',
    }), 'utf8');
    expect(manager.status().setupDiagnosis.recommendedAction).toMatchObject({
      kind: 'restartRelay',
      command: 'pnpm relay:restart',
    });
  });

  it('forgets stored credentials and returns to local-only mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-forget-'));
    const { relayUrl, nodeId, nodeToken } = await startRelay();
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    await manager.connect({ relayUrl, nodeId, relayToken: nodeToken });
    const status = await manager.forget();
    const restartStatus = await manager.startConfigured();

    expect(status).toMatchObject({
      configured: false,
      source: 'none',
      connectionState: 'localOnly',
      relayConnected: false,
    });
    expect(restartStatus).toMatchObject({
      configured: false,
      source: 'none',
      connectionState: 'localOnly',
      relayConnected: false,
    });
    expect(starts).toBe(1);
  });

  it('pairs with a custom relay using an admin token and persists only the node credential', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-pair-'));
    relay = createRelayServer({ adminToken: 'admin-secret' });
    await new Promise<void>((resolve) => relay!.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const startedWith: string[] = [];
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async (credentials) => {
        startedWith.push(credentials.relayToken);
        return fakeRuntime(() => undefined);
      },
    });

    const status = await manager.pair({
      relayUrl: relay.url(),
      relayAdminToken: 'admin-secret',
      displayName: 'Pairing desk',
    });

    expect(startedWith).toHaveLength(1);
    expect(status).toMatchObject({
      configured: true,
      source: 'stored',
      relayUrl: relay.url(),
      displayName: 'Pairing desk',
      connectionState: 'connected',
      relayConnected: true,
    });
    const storedText = await readFile(relayConnectionCredentialsPath(dir), 'utf8');
    expect(storedText).toContain(startedWith[0]!);
    expect(storedText).not.toContain('admin-secret');
  });

  it('pairs with a hosted relay account token when operational gates are met', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-hosted-'));
    relay = createRelayServer({
      accountToken: 'account-secret',
      accountId: 'acct-1',
      hostedRelay: {
        enabled: true,
        operationalGatesMet: true,
        mode: 'available',
      },
    });
    await new Promise<void>((resolve) => relay!.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const startedWith: string[] = [];
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      getHostedRelayStatus: () => ({
        configured: true,
        defaultEnabled: true,
        operationalGatesMet: true,
        relayUrl: relay!.url(),
        mode: 'available',
        message: 'Hosted relay is ready.',
        checkedAt: '2026-05-16T00:00:00.000Z',
        gates: {
          deploymentOwner: true,
          environment: true,
          tlsDomain: true,
          tenantIsolation: true,
          accountDeviceAuth: true,
          nodePairingAuth: true,
          dataRetention: true,
          rateLimitAbuse: true,
          emergencyMaintenance: true,
          metricsAlerts: true,
          privacyNotice: true,
          syntheticProbes: true,
          perTenantKillSwitch: true,
          logEvidenceRedaction: true,
          incidentEscalation: true,
        },
        terminalViewing: { enabled: true, disabledTenants: 0 },
      }),
      startRuntime: async (credentials) => {
        startedWith.push(credentials.relayToken);
        return fakeRuntime(() => undefined);
      },
    });

    const status = await manager.pairHosted({ accountToken: 'account-secret', displayName: 'Hosted desk' });

    expect(status).toMatchObject({
      configured: true,
      source: 'hosted',
      relayUrl: relay.url(),
      displayName: 'Hosted desk',
      connectionState: 'connected',
      relayConnected: true,
    });
    const storedText = await readFile(relayConnectionCredentialsPath(dir), 'utf8');
    expect(storedText).toContain(startedWith[0]!);
    expect(storedText).not.toContain('account-secret');
  });

  it('ignores caller-supplied hosted relay URLs so account tokens cannot be redirected', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-hosted-url-'));
    relay = createRelayServer({
      accountToken: 'account-secret',
      hostedRelay: {
        enabled: true,
        operationalGatesMet: true,
        mode: 'available',
      },
    });
    await new Promise<void>((resolve) => relay!.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      getHostedRelayStatus: () => ({
        configured: true,
        defaultEnabled: true,
        operationalGatesMet: true,
        relayUrl: relay!.url(),
        mode: 'available',
        message: 'Hosted relay is ready.',
        checkedAt: '2026-05-16T00:00:00.000Z',
        gates: {
          deploymentOwner: true,
          environment: true,
          tlsDomain: true,
          tenantIsolation: true,
          accountDeviceAuth: true,
          nodePairingAuth: true,
          dataRetention: true,
          rateLimitAbuse: true,
          emergencyMaintenance: true,
          metricsAlerts: true,
          privacyNotice: true,
          syntheticProbes: true,
          perTenantKillSwitch: true,
          logEvidenceRedaction: true,
          incidentEscalation: true,
        },
        terminalViewing: { enabled: true, disabledTenants: 0 },
      }),
      startRuntime: async () => fakeRuntime(() => undefined),
    });

    const status = await manager.pairHosted({
      accountToken: 'account-secret',
      relayUrl: 'http://127.0.0.1:1',
    } as unknown as Parameters<typeof manager.pairHosted>[0]);

    expect(status).toMatchObject({ source: 'hosted', relayUrl: relay.url(), connectionState: 'connected' });
  });

  it('does not call the hosted relay when the local operational gate is closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-hosted-closed-'));
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      getHostedRelayStatus: () => ({
        configured: false,
        defaultEnabled: true,
        operationalGatesMet: false,
        relayUrl: 'http://127.0.0.1:1',
        mode: 'notConfigured',
        message: 'Hosted relay is waiting for operational gates.',
        checkedAt: '2026-05-16T00:00:00.000Z',
        gates: {
          deploymentOwner: false,
          environment: false,
          tlsDomain: false,
          tenantIsolation: false,
          accountDeviceAuth: false,
          nodePairingAuth: false,
          dataRetention: false,
          rateLimitAbuse: false,
          emergencyMaintenance: false,
          metricsAlerts: false,
          privacyNotice: false,
          syntheticProbes: false,
          perTenantKillSwitch: false,
          logEvidenceRedaction: false,
          incidentEscalation: false,
        },
        terminalViewing: {
          enabled: false,
          blockReason: 'hosted-relay-production-gate',
          disabledTenants: 0,
        },
      }),
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    await expect(manager.pairHosted({ accountToken: 'account-secret' })).rejects.toMatchObject({
      code: 'hosted-relay-unavailable',
    });
    expect(starts).toBe(0);
  });

  it('rejects anonymous pairing and reports redacted auth failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-pair-auth-'));
    const { relayUrl } = await startRelay();
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    await expect(manager.pair({ relayUrl, relayAdminToken: '' })).rejects.toMatchObject({
      code: 'relay-admin-token-required',
    });
    await expect(manager.pair({ relayUrl, relayAdminToken: 'wrong-admin-token' })).rejects.toMatchObject({
      code: 'relay-pairing-auth-failed',
      status: 401,
    });
    expect(starts).toBe(0);
  });

  it('rotates the stored node token and invalidates the old token at the relay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-rotate-'));
    relay = createRelayServer({ adminToken: 'admin-secret' });
    await new Promise<void>((resolve) => relay!.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const startTokens: string[] = [];
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async (credentials) => {
        startTokens.push(credentials.relayToken);
        return fakeRuntime(() => undefined);
      },
    });

    await manager.pair({ relayUrl: relay.url(), relayAdminToken: 'admin-secret' });
    const oldToken = startTokens[0]!;
    const rotated = await manager.rotate({ relayAdminToken: 'admin-secret' });
    const newToken = startTokens[1]!;

    expect(rotated).toMatchObject({ source: 'stored', connectionState: 'connected' });
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);
    await expect(fetch(new URL('/relay/node/status', relay.url()), {
      headers: { authorization: `Bearer ${oldToken}` },
    })).resolves.toMatchObject({ status: 401 });
    await expect(fetch(new URL('/relay/node/status', relay.url()), {
      headers: { authorization: `Bearer ${newToken}` },
    })).resolves.toMatchObject({ status: 200 });
    await expect(readFile(relayConnectionCredentialsPath(dir), 'utf8')).resolves.toContain(newToken);
    await expect(readFile(relayConnectionCredentialsPath(dir), 'utf8')).resolves.not.toContain(oldToken);
  });

  it('rejects a valid token paired with the wrong nodeId before starting runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-node-mismatch-'));
    const { relayUrl, nodeToken } = await startRelay();
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    const status = await manager.connect({ relayUrl, nodeId: 'wrong-node', relayToken: nodeToken });

    expect(starts).toBe(0);
    expect(status).toMatchObject({
      configured: true,
      connectionState: 'authFailed',
      lastError: { code: 'authFailed' },
    });
  });

  it('does not throw during startup when stored credentials are malformed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-bad-store-'));
    await writeFile(join(dir, 'relay-connection.json'), '{bad json', 'utf8');
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => fakeRuntime(() => undefined),
    });

    await expect(manager.startConfigured()).resolves.toMatchObject({
      configured: false,
      connectionState: 'error',
      lastError: { code: 'credential-load-failed' },
    });
  });

  it('aborts hung pairing as relay-unreachable after the request timeout', async () => {
    speedUpRelayHttpTimeout();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(hungFetch as typeof fetch);
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-pair-timeout-'));
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    await expect(manager.pair({
      relayUrl: 'http://relay.timeout.test',
      relayAdminToken: 'admin-secret',
    })).rejects.toMatchObject({
      code: 'relay-unreachable',
      status: 502,
    });
    expect(starts).toBe(0);
    expect(fetchSpy).toHaveBeenCalled();
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.redirect).toBe('error');
    expect(AbortSignal.timeout).toHaveBeenCalledWith(RELAY_HTTP_TIMEOUT_MS);
  });

  it('aborts hung credential validation without starting a runtime', async () => {
    speedUpRelayHttpTimeout();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(hungFetch as typeof fetch);
    const dir = await mkdtemp(join(tmpdir(), 'kookr-relay-manager-validate-timeout-'));
    let starts = 0;
    const manager = createRelayConnectionManager({
      kookrDir: dir,
      env: {},
      startRuntime: async () => {
        starts += 1;
        return fakeRuntime(() => undefined);
      },
    });

    const status = await manager.connect({
      relayUrl: 'http://relay.timeout.test',
      nodeId: 'node-1',
      relayToken: 'tok',
    });

    expect(starts).toBe(0);
    expect(status).toMatchObject({
      configured: true,
      connectionState: 'error',
      lastError: { code: 'error' },
    });
    expect(fetchSpy).toHaveBeenCalled();
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.redirect).toBe('error');
  });
});
