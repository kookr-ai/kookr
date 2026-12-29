import { describe, test, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { DEFAULT_SETTINGS, type KookrSettings } from '../../core/settings-store.js';
import type { AgentType } from '../../shared/contracts/agent-types.js';
import { applyKillSwitchTransition } from '../../core/automation-kill-switch.js';
import { registerLucySaysMuteRoutes } from './lucy-says-mute-routes.js';
import { registerSettingsRoutes, type SettingsRouteDeps } from './settings-routes.js';

function mkApp(deps: SettingsRouteDeps): Hono {
  const app = new Hono();
  registerSettingsRoutes(app, deps);
  return app;
}

function mkSettings(overrides: Partial<KookrSettings> = {}): KookrSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
  };
}

function mkRouteDeps(options: {
  initialSettings?: KookrSettings;
  loadWarnings?: string[];
  updateWarnings?: string[];
  loadedFromDefaults?: boolean;
} = {}): SettingsRouteDeps & {
  settings: NonNullable<SettingsRouteDeps['settings']>;
  broadcastToAll: ReturnType<typeof vi.fn>;
  getUpdateCalls: () => KookrSettings[];
} {
  let committed = options.initialSettings ?? mkSettings();
  const updateCalls: KookrSettings[] = [];
  const broadcastToAll = vi.fn();

  // The narrow SettingsRouteDeps contract (issue #1463) lets these minimal
  // collaborators satisfy the compiler directly — no `as unknown as RouteDeps`.
  return {
    serverCwd: '/repo',
    sttUrl: 'ws://127.0.0.1:4010/stt',
    monitor: { getSnapshot: () => [] },
    taskStore: { listRelations: () => [], getPendingSignal: () => undefined },
    getMaxActiveTasks: () => committed.maxActiveTasks,
    launchServiceDeps: {
      adapterRegistry: {
        getTypes: (): AgentType[] => ['claude-code', 'codex-cli', 'grok-build'],
      },
    },
    broadcastToAll,
    settings: {
      get: () => committed,
      getLoadedFromDefaults: () => options.loadedFromDefaults ?? false,
      getLoadWarnings: () => options.loadWarnings ?? [],
      update: vi.fn(async (settings: KookrSettings) => {
        updateCalls.push(settings);
        // Mirror production bookkeeping (index.ts settings.update): preserve
        // roundRobinIndex and apply kill-switch since transitions.
        committed = applyKillSwitchTransition(
          committed,
          {
            ...settings,
            roundRobinIndex: committed.roundRobinIndex,
          },
          '2026-08-01T12:00:00.000Z',
        );
        return options.updateWarnings ?? [];
      }),
    },
    getUpdateCalls: () => updateCalls,
  };
}

describe('settings routes', () => {
  test('PUT /api/settings audits a capacity-changing mutation (issue #1710)', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'settings-audit-'));
    const auditLogPath = join(dir, 'audit.jsonl');
    try {
      const deps = mkRouteDeps({
        initialSettings: mkSettings({ maxActiveTasks: 10, automationKillSwitch: false }),
      });
      deps.auditLogPath = auditLogPath;

      const res = await mkApp(deps).request('/api/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Kookr-Actor': 'operator-jean',
        },
        body: JSON.stringify({
          ...deps.settings.get(),
          maxActiveTasks: 12,
          automationKillSwitch: true,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { automationKillSwitch: boolean; safeModeSince: string | null };
      expect(body.automationKillSwitch).toBe(true);
      expect(body.safeModeSince).toBe('2026-08-01T12:00:00.000Z');

      const raw = await readFile(auditLogPath, 'utf-8');
      const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(rows[0].type).toBe('settings.mutation');
      expect(rows[0].actor).toEqual({ source: 'api', actorId: 'operator-jean' });
      expect(rows[0].changedKeys).toEqual(
        expect.arrayContaining(['automationKillSwitch', 'maxActiveTasks', 'safeModeSince']),
      );
      expect(rows[0].previous.maxActiveTasks).toBe(10);
      expect(rows[0].next.maxActiveTasks).toBe(12);
      expect(rows[0].next.automationKillSwitch).toBe(true);
      expect(rows[0].next.safeModeSince).toBe('2026-08-01T12:00:00.000Z');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('GET /api/settings returns committed settings, defaults marker, and load warnings', async () => {
    const deps = mkRouteDeps({
      initialSettings: mkSettings({
        githubPollingEnabled: false,
        maxActiveTasks: 12,
        defaultAgentType: 'codex-cli',
        replySnippets: [{ label: 'Continue', text: 'continue' }],
      }),
      loadedFromDefaults: true,
      loadWarnings: ['Shortcut "quick_launch" in mac bindings has invalid binding "N"; ignored'],
    });

    const res = await mkApp(deps).request('/api/settings');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      githubPollingEnabled: false,
      maxActiveTasks: 12,
      defaultAgentType: 'codex-cli',
      replySnippets: [{ label: 'Continue', text: 'continue' }],
      loadedFromDefaults: true,
      warnings: ['Shortcut "quick_launch" in mac bindings has invalid binding "N"; ignored'],
    });
  });

  test('PUT /api/settings rejects non-object bodies without updating or broadcasting', async () => {
    const deps = mkRouteDeps({
      initialSettings: mkSettings({ maxActiveTasks: 6 }),
    });

    const res = await mkApp(deps).request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['not', 'an', 'object']),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Body must be a JSON object' });
    expect(deps.settings.update).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(deps.settings.get().maxActiveTasks).toBe(6);
  });

  test('PUT /api/settings returns 400 (not 500) on malformed JSON (#4679)', async () => {
    const deps = mkRouteDeps({
      initialSettings: mkSettings({ maxActiveTasks: 6 }),
    });

    const res = await mkApp(deps).request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Body must be a JSON object' });
    expect(deps.settings.update).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(deps.settings.get().maxActiveTasks).toBe(6);
  });

  test('PUT /api/settings persists validated settings and returns the committed server-managed fields', async () => {
    const deps = mkRouteDeps({
      initialSettings: mkSettings({
        maxActiveTasks: 4,
        roundRobinIndex: 7,
      }),
      updateWarnings: ['persisted with test warning'],
    });

    const res = await mkApp(deps).request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: false,
        githubPollingIntervalSec: 5,
        maxActiveTasks: 18,
        roundRobinIndex: 999,
        shortcutBindings: {
          mac: {
            next_bottleneck: 'Cmd+Ctrl+Space',
            quick_launch: 'Cmd+Ctrl+Space',
          },
        },
        replySnippets: [
          { label: ' Continue ', text: ' continue ' },
          { label: 'Bad', text: '' },
        ],
        unknownSetting: 'ignored',
      }),
    });

    expect(res.status).toBe(200);
    expect(deps.getUpdateCalls()).toEqual([
      mkSettings({
        githubPollingEnabled: false,
        githubPollingIntervalSec: 15,
        maxActiveTasks: 18,
        roundRobinIndex: 999,
        shortcutBindings: {
          mac: {
            next_bottleneck: 'Cmd+Ctrl+Space',
          },
        },
        replySnippets: [
          { label: 'Continue', text: 'continue' },
        ],
      }),
    ]);

    await expect(res.json()).resolves.toMatchObject({
      githubPollingEnabled: false,
      githubPollingIntervalSec: 15,
      maxActiveTasks: 18,
      roundRobinIndex: 7,
      shortcutBindings: {
        mac: {
          next_bottleneck: 'Cmd+Ctrl+Space',
        },
      },
      replySnippets: [
        { label: 'Continue', text: 'continue' },
      ],
      warnings: [
        'Shortcut "quick_launch" in mac bindings conflicts with "next_bottleneck" on Cmd+Ctrl+Space; ignored',
        'Invalid replySnippets[1] (label and text must be non-empty strings); ignored',
        'persisted with test warning',
      ],
    });
  });

  test('PUT /api/settings supports reply snippet create, update, and delete through settings CRUD', async () => {
    const deps = mkRouteDeps();
    const app = mkApp(deps);

    const createRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        replySnippets: [
          { label: ' Continue ', text: ' continue ' },
          { label: 'Tests', text: 'run pnpm test' },
        ],
      }),
    });
    expect(createRes.status).toBe(200);
    await expect(createRes.json()).resolves.toMatchObject({
      replySnippets: [
        { label: 'Continue', text: 'continue' },
        { label: 'Tests', text: 'run pnpm test' },
      ],
      warnings: [],
    });

    const updateRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...deps.settings.get(),
        replySnippets: [{ label: 'Proceed', text: 'yes proceed' }],
      }),
    });
    expect(updateRes.status).toBe(200);
    await expect(updateRes.json()).resolves.toMatchObject({
      replySnippets: [{ label: 'Proceed', text: 'yes proceed' }],
    });

    const deleteRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...deps.settings.get(),
        replySnippets: [],
      }),
    });
    expect(deleteRes.status).toBe(200);
    await expect(deleteRes.json()).resolves.toMatchObject({ replySnippets: [] });
  });

  test('PUT /api/settings broadcasts one snapshot carrying committed settings dependencies', async () => {
    const deps = mkRouteDeps({
      initialSettings: mkSettings({ maxActiveTasks: 3 }),
    });

    const res = await mkApp(deps).request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        maxActiveTasks: 21,
      }),
    });

    expect(res.status).toBe(200);
    expect(deps.broadcastToAll).toHaveBeenCalledOnce();
    expect(deps.broadcastToAll).toHaveBeenCalledWith(expect.objectContaining({
      type: 'snapshot',
      serverCwd: '/repo',
      sttEnabled: true,
      sttUrl: 'ws://127.0.0.1:4010/stt',
      maxActiveTasks: 21,
      taskRelations: [],
    }));
  });
});

describe('GET /api/settings alertDestination (issue #3924)', () => {
  test('includes where server alerts go when the getter is wired', async () => {
    const destination = {
      channels: [],
      label: 'nowhere outside the dashboard',
      reason: 'no alert channel is configured and the Telegram bot is not set up',
    };
    const app = mkApp({ ...mkRouteDeps(), getAlertDestination: () => destination });
    const body = await (await app.request('/api/settings')).json() as Record<string, unknown>;
    expect(body.alertDestination).toEqual(destination);
  });

  test('PUT echoes the field so a save does not drop it', async () => {
    const destination = { channels: ['telegram_owner_chat'], label: 'Telegram (owner chat)' };
    const app = mkApp({ ...mkRouteDeps(), getAlertDestination: () => destination });
    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ githubPollingEnabled: false }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.alertDestination).toEqual(destination);
  });

  test('PUT keeps the muted kinds of Lucy\'s lines: a stale whole-settings body cannot undo a "Less like this"', async () => {
    const app = mkApp(mkRouteDeps({ initialSettings: mkSettings({ lucySaysMutedKinds: ['task_stalled'] }) }));
    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ githubPollingEnabled: false }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ lucySaysMutedKinds: ['task_stalled'] });
    const sent = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lucySaysMutedKinds: [] }),
    });
    expect(await sent.json()).toMatchObject({ lucySaysMutedKinds: ['task_stalled'] });
  });

  test('a mute that lands while a whole-settings save is being written is not undone by it', async () => {
    const deps = mkRouteDeps({ initialSettings: mkSettings() });
    const realUpdate = deps.settings.update;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    // Only the save's write is held back; the mute's own write, if it were allowed to start, goes straight through.
    deps.settings.update = vi.fn(async (settings: KookrSettings) => { calls += 1; if (calls === 1) await gate; return realUpdate(settings); });
    const app = mkApp(deps);
    registerLucySaysMuteRoutes(app, { settings: deps.settings });
    const save = app.request('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ githubPollingEnabled: false }) });
    await vi.waitFor(() => expect(calls).toBe(1));
    const mute = app.request('/api/lucy/says-mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'task_stalled', muted: true }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([save, mute]);
    expect(deps.settings.get().lucySaysMutedKinds).toEqual(['task_stalled']);
  });

  test('omits the field when the getter is not wired', async () => {
    const body = await (await mkApp(mkRouteDeps()).request('/api/settings')).json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('alertDestination');
  });

  describe('how much Lucy may do on her own (lucyAutonomy)', () => {
    const put = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
      app.request('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    test('a change without browser headers (curl from an agent) is refused with 403 and saves nothing', async () => {
      const deps = mkRouteDeps({ initialSettings: mkSettings({ lucyAutonomy: 'balanced' }) });
      const res = await put(mkApp(deps), { ...deps.settings.get(), lucyAutonomy: 'hands-off' });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('dashboard_only');
      expect(deps.settings.get().lucyAutonomy).toBe('balanced');
    });

    test('the dashboard (Sec-Fetch-Site same-origin) can change it', async () => {
      const deps = mkRouteDeps({ initialSettings: mkSettings({ lucyAutonomy: 'balanced' }) });
      const res = await put(mkApp(deps), { ...deps.settings.get(), lucyAutonomy: 'careful' }, { 'Sec-Fetch-Site': 'same-origin' });
      expect(res.status).toBe(200);
      expect(deps.settings.get().lucyAutonomy).toBe('careful');
    });

    test('a header-less save that leaves it as it is still works; one that would reset it is refused', async () => {
      const deps = mkRouteDeps({ initialSettings: mkSettings({ lucyAutonomy: 'careful' }) });
      const app = mkApp(deps);
      expect((await put(app, { ...deps.settings.get(), maxActiveTasks: 7 })).status).toBe(200);
      expect(deps.settings.get().lucyAutonomy).toBe('careful');
      const { lucyAutonomy: _kept, ...withoutIt } = deps.settings.get();
      expect((await put(app, withoutIt)).status).toBe(403);
      expect(deps.settings.get().lucyAutonomy).toBe('careful');
    });
  });
});
