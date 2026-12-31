import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtemp, rm, mkdir, writeFile, chmod, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerPluginRoutes } from './plugin-routes.js';
import { registerPluginAutoUpdateRoutes } from './plugin-auto-update-routes.js';
import * as readModel from '../plugin-manager/read-model.js';
import type { TaskStore } from '../../core/tasks.js';
import type { DeployRouteDeps } from './shared.js';
import { PluginMutationService } from '../plugin-manager/mutation-service.js';
import type { ManagedPlugin, PluginsReadModel } from '../../shared/contracts/plugins.js';

const TOOLKIT = 'kookr-toolkit@kookr';

/**
 * A fake `claude` binary that reads its canned list output and failure flag
 * from the test HOME, mirroring deploy-routes.test.ts's real-subprocess style.
 * The `update` subcommand mutates the plugins dir BEFORE checking the failure
 * flag, so the backup/restore path is exercised.
 */
async function writeFakeClaude(dir: string): Promise<string> {
  const bin = join(dir, 'fake-claude.sh');
  await writeFile(
    bin,
    `#!/usr/bin/env bash
sub="$2"
case "$sub" in
  list) cat "$HOME/.kookr-fake/list.json" 2>/dev/null || echo "[]";;
  details) echo "Always-on:   ~100 tok";;
  marketplace) exit 0;;
  install)
    mkdir -p "$HOME/.claude/plugins"
    echo partial > "$HOME/.claude/plugins/partial-marker"
    if [ -f "$HOME/.kookr-fake/install-fail" ]; then echo "simulated install failure" >&2; exit 1; fi
    # Simulate the CLI "lying": exit 0 but never make the plugin appear installed.
    if [ -f "$HOME/.kookr-fake/install-no-registry" ]; then exit 0; fi
    # Simulate a successful install: write the registry entry the verify reads.
    printf '{"version":2,"plugins":{"kookr-toolkit@kookr":[{"scope":"user","version":"0.16.81"}]}}' > "$HOME/.claude/plugins/installed_plugins.json"
    exit 0;;
  update)
    mkdir -p "$HOME/.claude/plugins"
    echo partial > "$HOME/.claude/plugins/partial-marker"
    if [ -f "$HOME/.kookr-fake/update-fail" ]; then echo "simulated update failure" >&2; exit 1; fi
    echo updated > "$HOME/.claude/plugins/updated-marker"
    # Simulate the registry moving to a new version for the updated plugin.
    if [ -f "$HOME/.kookr-fake/update-version" ]; then
      last_arg=""
      for last_arg in "$@"; do :; done
      printf '{"version":2,"plugins":{"%s":[{"scope":"user","version":"%s"}]}}' "$last_arg" "$(cat "$HOME/.kookr-fake/update-version")" > "$HOME/.claude/plugins/installed_plugins.json"
    fi
    exit 0;;
esac
exit 0
`,
    'utf8',
  );
  await chmod(bin, 0o755);
  return bin;
}

interface Env {
  root: string;
  home: string;
  serverCwd: string;
  bin: string;
  mutation: PluginMutationService;
  cleanup: () => Promise<void>;
}

async function setup(listRecords: unknown[]): Promise<Env> {
  const root = await mkdtemp(join(tmpdir(), 'plugin-routes-'));
  const home = join(root, 'home');
  const serverCwd = join(root, 'server');
  await mkdir(join(home, '.claude', 'plugins'), { recursive: true });
  await mkdir(join(home, '.kookr-fake'), { recursive: true });
  await mkdir(serverCwd, { recursive: true });
  await writeFile(join(home, '.kookr-fake', 'list.json'), JSON.stringify(listRecords));
  // A real installed_plugins.json so the registry fallback also has data.
  await writeFile(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: Object.fromEntries(
        (listRecords as Array<{ id: string; version: string }>).map((r) => [
          r.id,
          [{ scope: 'user', version: r.version }],
        ]),
      ),
    }),
  );
  const bin = await writeFakeClaude(root);
  const mutation = new PluginMutationService();
  return { root, home, serverCwd, bin, mutation, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function makeApp(env: Env): Hono {
  const app = new Hono();
  registerPluginRoutes(app, {
    serverCwd: env.serverCwd,
    serverPort: 4800,
    hookHomeDir: env.home,
    pluginUpdateBin: env.bin,
    pluginMutationService: env.mutation,
  } satisfies DeployRouteDeps);
  return app;
}

describe('GET /api/plugins', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  it('returns every installed plugin with tri-state enablement and staleness provenance', async () => {
    env = await setup([
      { id: TOOLKIT, version: '0.16.81', scope: 'user', enabled: true },
      { id: 'stripe@anthropic-plugin-directory', version: '0.11.40', scope: 'user', enabled: true },
      { id: 'claude-notifications-go@claude-notifications-go', version: '1.14.0', scope: 'user', enabled: false },
    ]);
    // toolkit explicitly enabled, stripe explicitly disabled, notifications absent → default.
    await writeFile(
      join(env.home, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { [TOOLKIT]: true, 'stripe@anthropic-plugin-directory': false } }),
    );
    const res = await makeApp(env).request('/api/plugins');
    expect(res.status).toBe(200);
    const body = (await res.json()) as PluginsReadModel;
    const byId = Object.fromEntries(body.plugins.map((p) => [p.id, p]));
    expect(byId[TOOLKIT].enablement).toBe('enabled');
    expect(byId['stripe@anthropic-plugin-directory'].enablement).toBe('disabled');
    expect(byId['claude-notifications-go@claude-notifications-go'].enablement).toBe('default');
    // Non-toolkit staleness is catalog-sourced and unknown in P1 (provenance shown).
    expect(byId['stripe@anthropic-plugin-directory'].staleness.source).toBe('catalog');
    expect(byId['stripe@anthropic-plugin-directory'].staleness.state).toBe('unknown');
    // Token cost comes through from `details`.
    expect(byId[TOOLKIT].alwaysOnTokens).toBe(100);
    expect(byId[TOOLKIT].uninstallGuard).toBe(true);
  });

  it('caches reads with X-Kookr-Cache headers, supports ?fresh=1 bypass, and invalidates on mutation', async () => {
    env = await setup([
      { id: 'stripe@anthropic-plugin-directory', version: '0.11.40', scope: 'user', enabled: true },
    ]);
    const app = makeApp(env);

    const first = await app.request('/api/plugins');
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Kookr-Cache')).toBe('miss');
    const firstFetchedAt = first.headers.get('X-Kookr-Fetched-At');
    expect(firstFetchedAt).toBeTruthy();

    const second = await app.request('/api/plugins');
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Kookr-Cache')).toBe('hit');
    expect(second.headers.get('X-Kookr-Fetched-At')).toBe(firstFetchedAt);

    const bypassed = await app.request('/api/plugins?fresh=1');
    expect(bypassed.status).toBe(200);
    expect(bypassed.headers.get('X-Kookr-Cache')).toBe('bypass');
    expect(bypassed.headers.get('X-Kookr-Fetched-At')).toBeTruthy();

    // Mutate enablement and verify the next GET misses and reflects the change.
    const mutate = await app.request('/api/plugins/own-session/enablement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'stripe@anthropic-plugin-directory', value: false }),
    });
    expect(mutate.status).toBe(200);

    const afterMutate = await app.request('/api/plugins');
    expect(afterMutate.status).toBe(200);
    expect(afterMutate.headers.get('X-Kookr-Cache')).toBe('miss');
    const body = (await afterMutate.json()) as PluginsReadModel;
    expect(body.plugins.find((p) => p.id === 'stripe@anthropic-plugin-directory')?.enablement).toBe('disabled');
  });

  it('returns 503 with error body on read failure without caching it', async () => {
    env = await setup([
      { id: 'stripe@anthropic-plugin-directory', version: '0.11.40', scope: 'user', enabled: true },
    ]);
    const app = makeApp(env);
    const spy = vi.spyOn(readModel, 'assembleManagedPlugins').mockRejectedValueOnce(new Error('registry unavailable'));
    try {
      const failed = await app.request('/api/plugins');
      expect(failed.status).toBe(503);
      expect(failed.headers.get('X-Kookr-Cache')).toBe('miss');
      expect(failed.headers.get('X-Kookr-Fetched-At')).toBeTruthy();
      expect(await failed.json()).toEqual({ error: 'registry unavailable' });

      const recovered = await app.request('/api/plugins');
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get('X-Kookr-Cache')).toBe('miss');
      const body = (await recovered.json()) as PluginsReadModel;
      expect(body.plugins.map((p) => p.id)).toEqual(['stripe@anthropic-plugin-directory']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('POST /api/plugins/:id/update', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  it('updates a plugin and returns the refreshed row', async () => {
    env = await setup([{ id: 'stripe@anthropic-plugin-directory', version: '0.11.40', scope: 'user', enabled: true }]);
    const res = await makeApp(env).request('/api/plugins/stripe@anthropic-plugin-directory/update', {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; plugin: ManagedPlugin };
    expect(body.status).toBe('updated');
    expect(body.plugin.id).toBe('stripe@anthropic-plugin-directory');
    // The successful update left its marker and the backup was discarded.
    await access(join(env.home, '.claude', 'plugins', 'updated-marker'));
  });

  it('rejects an invalid plugin id with 400', async () => {
    env = await setup([]);
    const res = await makeApp(env).request('/api/plugins/not-an-id/update', { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('rejects leading-dash and malformed plugin ids / marketplace sources with 400 (#4680)', async () => {
    env = await setup([]);
    const app = makeApp(env);

    for (const badId of ['--scope=local@mkt', '--help@mkt', '-x@mkt', 'a b@mkt', 'a\n@mkt', '@mkt', 'name@', 'a@b@c']) {
      const upd = await app.request(`/api/plugins/${encodeURIComponent(badId)}/update`, { method: 'POST' });
      expect(upd.status, `update ${badId}`).toBe(400);

      const en = await app.request('/api/plugins/own-session/enablement', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pluginId: badId, value: true }),
      });
      expect(en.status, `enablement ${badId}`).toBe(400);

      const inst = await app.request('/api/plugins/own-session/install', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pluginId: badId }),
      });
      expect(inst.status, `install ${badId}`).toBe(400);
    }

    for (const badSource of ['', '--scope=project', '-h', 'owner/repo --scope=project', 'owner/repo\nfoo']) {
      const mkt = await app.request('/api/plugins/own-session/marketplace', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: badSource }),
      });
      expect(mkt.status, `marketplace ${badSource}`).toBe(400);

      if (badSource) {
        const inst = await app.request('/api/plugins/own-session/install', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pluginId: 'demo@mkt', marketplaceSource: badSource }),
        });
        expect(inst.status, `install marketplaceSource ${badSource}`).toBe(400);
      }
    }
  });

  it('returns 409 naming the lock holder when a mutation is already in flight', async () => {
    env = await setup([{ id: TOOLKIT, version: '0.16.81' }]);
    const app = makeApp(env);
    // Hold the shared lock as if another mutation were running.
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => (release = r));
    const holding = env.mutation.withLock('plugin-install', () => held);
    const res = await app.request(`/api/plugins/${TOOLKIT}/update`, { method: 'POST' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; lockHolder?: { operation: string } };
    expect(body.lockHolder?.operation).toBe('plugin-install');
    release?.();
    await holding;
  });

  it('restores the plugins dir from backup when the update fails (R8)', async () => {
    env = await setup([{ id: 'stripe@anthropic-plugin-directory', version: '0.11.40' }]);
    await writeFile(join(env.home, '.kookr-fake', 'update-fail'), '1');
    const res = await makeApp(env).request('/api/plugins/stripe@anthropic-plugin-directory/update', {
      method: 'POST',
    });
    expect(res.status).toBe(500);
    // The fake mutated the dir (partial-marker) then failed; restore removed it.
    await expect(access(join(env.home, '.claude', 'plugins', 'partial-marker'))).rejects.toBeTruthy();
    // The original registry file survives the restore.
    await access(join(env.home, '.claude', 'plugins', 'installed_plugins.json'));
  });
});

describe('POST /api/plugins/install (toolkit, slice 1d)', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  /** Fresh HOME with NO toolkit installed (empty registry) so the install gate passes. */
  async function setupNotInstalled(): Promise<Env> {
    const e = await setup([]);
    await rm(join(e.home, '.claude', 'plugins', 'installed_plugins.json'), { force: true });
    return e;
  }

  it('installs the toolkit and returns the install projection', async () => {
    env = await setupNotInstalled();
    const res = await makeApp(env).request('/api/plugins/install', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; plugin: { pluginId: string; installedVersion: string | null } };
    expect(body.status).toBe('installed');
    expect(body.plugin.pluginId).toBe(TOOLKIT);
    expect(body.plugin.installedVersion).toBe('0.16.81');
  });

  it('returns 400 when the toolkit is already installed', async () => {
    env = await setup([{ id: TOOLKIT, version: '0.16.81' }]); // registry already has it
    const res = await makeApp(env).request('/api/plugins/install', { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('returns 409 when a mutation already holds the lock', async () => {
    env = await setupNotInstalled();
    const app = makeApp(env);
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => (release = r));
    const holding = env.mutation.withLock('plugin-update', () => held);
    const res = await app.request('/api/plugins/install', { method: 'POST' });
    expect(res.status).toBe(409);
    release?.();
    await holding;
  });

  it('restores the plugins dir from backup when the install fails (R8)', async () => {
    env = await setupNotInstalled();
    await writeFile(join(env.home, '.kookr-fake', 'install-fail'), '1');
    const res = await makeApp(env).request('/api/plugins/install', { method: 'POST' });
    expect(res.status).toBe(500);
    // Fake wrote partial-marker then failed; restore removed it (dir did not exist before).
    await expect(access(join(env.home, '.claude', 'plugins', 'partial-marker'))).rejects.toBeTruthy();
  });

  it('500s and restores when install exits 0 but the plugin never appears installed', async () => {
    env = await setupNotInstalled();
    // CLI exits 0 but never writes the registry → verify retries then gives up.
    await writeFile(join(env.home, '.kookr-fake', 'install-no-registry'), '1');
    const res = await makeApp(env).request('/api/plugins/install', { method: 'POST' });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/does not appear to be installed/i);
    // The partial install was rolled back.
    await expect(access(join(env.home, '.claude', 'plugins', 'partial-marker'))).rejects.toBeTruthy();
  });
});

describe('loadout authoring + dry-run (RFC Layer 2 / slice 2a)', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  it('PUT authors a level, GET reads it back, POST /resolve previews with precedence', async () => {
    env = await setup([]);
    const app = makeApp(env);

    const put = await app.request('/api/plugins/loadouts/project/proj', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'kookr-toolkit@kookr': true, 'stripe@mkt': true } }),
    });
    expect(put.status).toBe(200);

    await app.request('/api/plugins/loadouts/playbook/pb', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'stripe@mkt': false } }),
    });

    const get = await app.request('/api/plugins/loadouts');
    const store = (await get.json()) as { version: number; levels: Record<string, Record<string, unknown>> };
    expect(store.version).toBe(1);
    expect(store.levels.project.proj).toEqual({ plugins: { 'kookr-toolkit@kookr': true, 'stripe@mkt': true } });

    const resolve = await app.request('/api/plugins/loadouts/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'proj', playbookId: 'pb', mode: 'bypass' }),
    });
    const resolved = (await resolve.json()) as {
      loadout: { enabledOverrides: Record<string, boolean>; enabledSet?: string[] };
      provenance: { winningLevel: string; mode: string };
    };
    // playbook (more specific) overrides project for stripe; project value kept for toolkit.
    expect(resolved.loadout.enabledOverrides).toEqual({ 'kookr-toolkit@kookr': true, 'stripe@mkt': false });
    expect(resolved.loadout.enabledSet).toEqual(['kookr-toolkit@kookr']);
    expect(resolved.provenance).toEqual({ winningLevel: 'playbook', mode: 'bypass' });
  });

  it('rejects an invalid level and a malformed body', async () => {
    env = await setup([]);
    const app = makeApp(env);
    const badLevel = await app.request('/api/plugins/loadouts/nonsense/k', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: {} }),
    });
    expect(badLevel.status).toBe(400);

    const badBody = await app.request('/api/plugins/loadouts/project/p', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'no-marketplace-id': true } }),
    });
    expect(badBody.status).toBe(400);
  });

  // Issue #4358: PUT .../project/__proto__ returned 200 but mutated the level
  // map's prototype and dropped the entry from disk.
  it.each(['__proto__', 'constructor', 'prototype'])('PUT rejects the reserved key %s with 400', async (key) => {
    env = await setup([]);
    const app = makeApp(env);
    await app.request('/api/plugins/loadouts/project/proj', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'a@m': true } }),
    });
    const res = await app.request(`/api/plugins/loadouts/project/${key}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'b@m': true } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/Reserved loadout key/);
    const store = (await (await app.request('/api/plugins/loadouts')).json()) as {
      levels: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(store.levels.project)).toEqual(['proj']);
    expect(({} as Record<string, unknown>).plugins).toBeUndefined();
  });

  it('PUT with a JSON null body is a 400, not a 500', async () => {
    env = await setup([]);
    const app = makeApp(env);
    const res = await app.request('/api/plugins/loadouts/project/proj', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: 'null',
    });
    expect(res.status).toBe(400);
  });

  it('empty plugins map removes an entry', async () => {
    env = await setup([]);
    const app = makeApp(env);
    await app.request('/api/plugins/loadouts/project/proj', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'a@m': false } }),
    });
    await app.request('/api/plugins/loadouts/project/proj', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: {} }),
    });
    const get = await app.request('/api/plugins/loadouts');
    const store = (await get.json()) as { levels: Record<string, Record<string, unknown>> };
    expect(store.levels.project.proj).toBeUndefined();
  });
});

describe('own-session assist routes (RFC G3/R4)', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  async function readUserSettings(): Promise<Record<string, unknown>> {
    const { readFile } = await import('node:fs/promises');
    return JSON.parse(await readFile(join(env.home, '.claude', 'settings.json'), 'utf8'));
  }

  it('enable/disable writes enabledPlugins at the chosen scope and bumps the epoch', async () => {
    env = await setup([]);
    await writeFile(join(env.home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    const app = makeApp(env);
    const res = await app.request('/api/plugins/own-session/enablement', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'stripe@anthropic-plugin-directory', value: false }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; enablement: string; epoch: number };
    expect(body).toMatchObject({ status: 'applied', enablement: 'disabled', epoch: 1 });
    const settings = await readUserSettings();
    expect(settings.enabledPlugins).toEqual({ 'stripe@anthropic-plugin-directory': false });
    expect(settings.model).toBe('opus'); // unrelated key preserved (inverse single-key edit)
  });

  it('rejects an invalid plugin id and an invalid value', async () => {
    env = await setup([]);
    const app = makeApp(env);
    const badId = await app.request('/api/plugins/own-session/enablement', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'no-at-sign', value: true }),
    });
    expect(badId.status).toBe(400);
    const badValue = await app.request('/api/plugins/own-session/enablement', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'x@m', value: 'yes' }),
    });
    expect(badValue.status).toBe(400);
  });

  it('add-marketplace runs the CLI and returns the blast-radius note', async () => {
    env = await setup([]);
    const res = await makeApp(env).request('/api/plugins/own-session/marketplace', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'owner/repo' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; note?: string };
    expect(body.status).toBe('applied');
    expect(body.note).toMatch(/reload-plugins/);
  });

  it('install mutates plugins then enables, bumping the epoch', async () => {
    env = await setup([]);
    const res = await makeApp(env).request('/api/plugins/own-session/install', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: TOOLKIT, marketplaceSource: 'kookr-ai/kookr', enableAfterInstall: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; epoch: number };
    expect(body).toMatchObject({ status: 'applied', epoch: 1 });
    const settings = await readUserSettings();
    expect((settings.enabledPlugins as Record<string, boolean>)[TOOLKIT]).toBe(true);
  });

  it('returns 409 naming the lock holder when a mutation is already in flight', async () => {
    env = await setup([]);
    const app = makeApp(env);
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => (release = r));
    const holding = env.mutation.withLock('plugin-update', () => held);
    const res = await app.request('/api/plugins/own-session/enablement', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'x@m', value: false }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; lockHolder?: { operation: string } };
    expect(body.lockHolder?.operation).toBe('plugin-update');
    release?.();
    await holding;
  });

  it('install verify-fail rolls back (reverse undo) and returns 500 without bumping the epoch', async () => {
    env = await setup([]);
    await writeFile(join(env.home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    // The fake `claude install` exits 0 but never writes the registry entry, so
    // the route's verifyInstalled poll fails → reverse undo → 500.
    await writeFile(join(env.home, '.kookr-fake', 'install-no-registry'), '1');
    const res = await makeApp(env).request('/api/plugins/own-session/install', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'ghost@mkt', enableAfterInstall: true }),
    });
    expect(res.status).toBe(500);
    // The settings enable was reverted; the plugins partial was restored away.
    expect(await readUserSettings()).toEqual({ model: 'opus' });
    await expect(access(join(env.home, '.claude', 'plugins', 'partial-marker'))).rejects.toBeTruthy();
    // Epoch not advanced on a rolled-back op.
    const { readFile } = await import('node:fs/promises');
    await expect(readFile(join(env.serverCwd, 'plugin-config-epoch.json'), 'utf8')).rejects.toBeTruthy();
  });

  it('a successful plugin update bumps the config epoch', async () => {
    env = await setup([{ id: 'stripe@anthropic-plugin-directory', version: '0.11.40' }]);
    const res = await makeApp(env).request('/api/plugins/stripe@anthropic-plugin-directory/update', { method: 'POST' });
    expect(res.status).toBe(200);
    const { readFile } = await import('node:fs/promises');
    const epoch = JSON.parse(await readFile(join(env.serverCwd, 'plugin-config-epoch.json'), 'utf8'));
    expect(epoch.epoch).toBe(1);
  });
});

describe('fleet set routes (GET/PUT /api/plugins/fleet, POST /api/plugins/fleet/check)', () => {
  let env: Env;
  afterEach(async () => env?.cleanup());

  async function makeFleetApp(): Promise<{ app: Hono; checks: string[] }> {
    const { PluginFleetRuntime } = await import('../plugin-manager/fleet-runtime.js');
    const { LoadoutStore } = await import('../plugin-manager/loadout-store.js');
    const { AutoUpdateStore } = await import('../plugin-manager/auto-update-store.js');
    const { registryInstalledPlugins } = await import('../plugin-manager/registry.js');
    const checks: string[] = [];
    const loadoutStore = new LoadoutStore(env.serverCwd);
    const lastResult = {
      checkedAt: 'now', durationMs: 1, trigger: 'manual', ok: true,
      plugins: [], skipped: [], unexpected: [], otherErrors: [],
    };
    const pluginFleet = new PluginFleetRuntime({
      loadoutStore,
      check: {
        runInBackground: (t: string) => checks.push(t),
        run: async (t: string) => { checks.push(t); return lastResult; },
        lastResult: null,
        running: false,
      } as never,
      epochStore: { bump: async () => 1 },
      autoUpdateStore: new AutoUpdateStore(env.serverCwd),
      mutation: env.mutation,
      installedPlugins: registryInstalledPlugins(env.home),
      homeDir: env.home,
      liveTasks: () => [],
      env: { KOOKR_PLUGIN_LOADOUTS: '1' },
    });
    const app = new Hono();
    registerPluginRoutes(app, {
      serverCwd: env.serverCwd,
      serverPort: 4800,
      hookHomeDir: env.home,
      pluginUpdateBin: env.bin,
      pluginMutationService: env.mutation,
      pluginFleet,
    } satisfies DeployRouteDeps);
    return { app, checks, pluginFleet };
  }

  it('a Kookr update through POST /api/plugins/:id/update is not reported as external', async () => {
    env = await setup([{ id: 'a@m', version: '1.0.0', scope: 'user', enabled: true }]);
    const { app, checks, pluginFleet } = await makeFleetApp();
    await pluginFleet.setFleet({ 'a@m': true });
    checks.length = 0;
    expect(await pluginFleet.observeNow()).toBe(0); // baseline 1.0.0
    await writeFile(join(env.home, '.kookr-fake', 'update-version'), '1.1.0');
    await writeFile(join(env.home, '.kookr-fake', 'list.json'), JSON.stringify([{ id: 'a@m', version: '1.1.0', scope: 'user', enabled: true }]));
    const res = await app.request('/api/plugins/a@m/update', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await pluginFleet.observeNow()).toBe(0);
    expect((await pluginFleet.status()).externalChanges).toEqual([]);
    expect(checks).toEqual(['plugin-update']); // a fleet plugin update re-runs the check
  });

  it('answers 503 when the server has no fleet runtime', async () => {
    env = await setup([]);
    const res = await makeApp(env).request('/api/plugins/fleet');
    expect(res.status).toBe(503);
  });

  it('PUT replaces the set, starts a check, and GET reports named-but-not-installed', async () => {
    env = await setup([{ id: 'a@m', version: '1.0.0', scope: 'user', enabled: true }]);
    const { app, checks } = await makeFleetApp();
    const put = await app.request('/api/plugins/fleet', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'a@m': true, 'gone@m': true } }),
    });
    expect(put.status).toBe(200);
    expect(checks).toEqual(['fleet-change']);
    const status = (await (await app.request('/api/plugins/fleet')).json()) as {
      plugins: Record<string, boolean>; namedNotInstalled: string[]; activation: { state: string };
    };
    expect(status.plugins).toEqual({ 'a@m': true, 'gone@m': true });
    expect(status.namedNotInstalled).toEqual(['gone@m']);
    expect(status.activation.state).toBe('on');
  });

  it('PUT rejects a malformed body', async () => {
    env = await setup([]);
    const { app } = await makeFleetApp();
    const res = await app.request('/api/plugins/fleet', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'no-marketplace': true } }),
    });
    expect(res.status).toBe(400);
  });

  it('the fleet level is not writable through the keyed loadout route', async () => {
    env = await setup([]);
    const { app } = await makeFleetApp();
    const res = await app.request('/api/plugins/loadouts/fleet/x', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugins: { 'a@m': true } }),
    });
    expect(res.status).toBe(400);
  });

  it('POST /check runs a check and returns its result', async () => {
    env = await setup([]);
    const { app, checks } = await makeFleetApp();
    const res = await app.request('/api/plugins/fleet/check', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    expect(checks).toEqual(['manual']);
  });
});

describe('cross-route plugin cache invalidation', () => {
  let envA: Env;
  let envB: Env;
  afterEach(async () => {
    await envA?.cleanup();
    await envB?.cleanup();
  });

  function makeCombinedApp(env: Env): Hono {
    const app = new Hono();
    const taskStore = { viewLiveTasks: () => [] } as unknown as TaskStore;
    const deps: DeployRouteDeps = {
      kookrDir: env.serverCwd,
      serverCwd: env.serverCwd,
      serverPort: 4800,
      hookHomeDir: env.home,
      pluginUpdateBin: env.bin,
      pluginMutationService: env.mutation,
    };
    registerPluginRoutes(app, deps);
    registerPluginAutoUpdateRoutes(app, { ...deps, taskStore });
    return app;
  }

  it('invalidates the sibling route cache on the same app without affecting another app', async () => {
    const records = [{ id: 'stripe@anthropic-plugin-directory', version: '0.11.40', scope: 'user', enabled: true }];
    envA = await setup(records);
    envB = await setup(records);
    const appA = makeCombinedApp(envA);
    const appB = makeCombinedApp(envB);

    // Warm both caches on both apps.
    expect((await appA.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appA.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('hit');
    expect((await appA.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appA.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('hit');

    expect((await appB.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appB.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('hit');
    expect((await appB.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appB.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('hit');

    // A mutation in plugin-routes invalidates both caches on appA, leaving appB warm.
    const enableRes = await appA.request('/api/plugins/own-session/enablement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'stripe@anthropic-plugin-directory', value: false }),
    });
    expect(enableRes.status).toBe(200);
    expect((await appA.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appA.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appB.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('hit');
    expect((await appB.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('hit');

    // Confirm both appA caches are warm again.
    expect((await appA.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('hit');
    expect((await appA.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('hit');

    // A mutation in plugin-auto-update-routes invalidates both caches on appA, leaving appB warm.
    const policyRes = await appA.request('/api/plugins/stripe@anthropic-plugin-directory/auto-update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'notify' }),
    });
    expect(policyRes.status).toBe(200);
    expect((await appA.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appA.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('miss');
    expect((await appB.request('/api/plugins/auto-update')).headers.get('X-Kookr-Cache')).toBe('hit');
    expect((await appB.request('/api/plugins')).headers.get('X-Kookr-Cache')).toBe('hit');
  });
});
