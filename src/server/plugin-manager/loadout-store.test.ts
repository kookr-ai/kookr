import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function corruptCopies(dir: string, filename: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith(`${filename}.corrupt-`));
}
import {
  LoadoutStore,
  LOADOUT_STORE_FILENAME,
  ReservedLoadoutKeyError,
  PLUGIN_FLEET_FILENAME,
  partitionByInstalled,
  prepareSpawnLoadout,
  replayRecordedLoadout,
  type SpawnLoadoutDeps,
} from './loadout-store.js';
import { resolveLoadout } from '../../core/claude-settings/loadout.js';
import { PluginMutationService } from './mutation-service.js';
import type { InstalledPluginRecord } from './registry.js';
import type { Task } from '../../core/task-read-model.js';
import type { TaskLoadoutRecord } from '../../shared/contracts/plugins.js';

describe('LoadoutStore', () => {
  let dir: string;
  let store: LoadoutStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-loadout-store-'));
    store = new LoadoutStore(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  test('missing file reads as an empty, versioned store', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const data = await store.read();
    expect(data.version).toBe(1);
    expect(data.levels).toEqual({ 'task-type': {}, playbook: {}, project: {} });
    expect(warn).not.toHaveBeenCalled();
  });

  test('malformed file warns and reads as empty without touching disk', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, LOADOUT_STORE_FILENAME);
    writeFileSync(filePath, '{ not json');
    const data = await store.read();
    expect(data.levels.project).toEqual({});
    expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
    expect(corruptCopies(dir, LOADOUT_STORE_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(filePath);
  });

  test('read() warns and returns empty on non-ENOENT error (EISDIR)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, LOADOUT_STORE_FILENAME);
    mkdirSync(filePath);
    const data = await store.read();
    expect(data.levels.project).toEqual({});
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, LOADOUT_STORE_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('setLevelState rethrows non-ENOENT read error without writing or quarantining', async () => {
    const filePath = join(dir, LOADOUT_STORE_FILENAME);
    mkdirSync(filePath);
    await expect(
      store.setLevelState('project', 'p', { plugins: { 'a@m': true } }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, LOADOUT_STORE_FILENAME)).toEqual([]);
  });

  test.each([
    ['invalid JSON', '{ not json'],
    ['JSON null', 'null'],
    ['JSON array', '[]'],
  ])('setLevelState quarantines %s and warns before writing', async (_label, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, LOADOUT_STORE_FILENAME);
    writeFileSync(filePath, body);

    await store.setLevelState('project', 'p', { plugins: { 'a@m': true } });

    const copies = corruptCopies(dir, LOADOUT_STORE_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe(body);
    expect((await store.read()).levels.project.p).toEqual({ plugins: { 'a@m': true } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(copies[0]);
  });

  test('setLevelState rejects reserved keys without quarantining a corrupt file', async () => {
    const filePath = join(dir, LOADOUT_STORE_FILENAME);
    writeFileSync(filePath, '{ not json');
    await expect(
      store.setLevelState('project', '__proto__', { plugins: { 'a@m': true } }),
    ).rejects.toBeInstanceOf(ReservedLoadoutKeyError);
    expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
    expect(corruptCopies(dir, LOADOUT_STORE_FILENAME)).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)(
    'setLevelState fails without overwriting corrupt file if quarantine fails',
    async () => {
      const filePath = join(dir, LOADOUT_STORE_FILENAME);
      writeFileSync(filePath, '{ not json');
      chmodSync(dir, 0o555);
      try {
        await expect(
          store.setLevelState('project', 'p', { plugins: { 'a@m': true } }),
        ).rejects.toThrow();
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(readFileSync(filePath, 'utf8')).toBe('{ not json');
      expect(corruptCopies(dir, LOADOUT_STORE_FILENAME)).toEqual([]);
    },
  );

  test('setLevelState persists and round-trips; empty plugins removes the entry', async () => {
    await store.setLevelState('project', 'github.com/o/r', { plugins: { 'stripe@mkt': false } });
    expect(existsSync(join(dir, LOADOUT_STORE_FILENAME))).toBe(true);
    let data = await store.read();
    expect(data.levels.project['github.com/o/r']).toEqual({ plugins: { 'stripe@mkt': false } });

    data = await store.setLevelState('project', 'github.com/o/r', { plugins: {} });
    expect(data.levels.project['github.com/o/r']).toBeUndefined();
  });

  test('setLevelState drops non-boolean values', async () => {
    const data = await store.setLevelState('playbook', 'pb', {
      plugins: { 'a@m': true, 'b@m': 'nope' as unknown as boolean },
    });
    expect(data.levels.playbook['pb']).toEqual({ plugins: { 'a@m': true } });
  });

  test('resolveForLaunch combines matching level entries with precedence', async () => {
    await store.setLevelState('project', 'proj', { plugins: { 'kookr-toolkit@kookr': true, 'stripe@mkt': true } });
    await store.setLevelState('playbook', 'pb', { plugins: { 'stripe@mkt': false } });
    const { loadout, provenance } = await store.resolveForLaunch(
      { projectId: 'proj', playbookId: 'pb', taskType: 'claude-code' },
      { mode: 'bypass' },
    );
    expect(loadout.enabledOverrides).toEqual({ 'kookr-toolkit@kookr': true, 'stripe@mkt': false });
    expect(loadout.enabledSet).toEqual(['kookr-toolkit@kookr']); // only enabled, sorted
    expect(provenance.winningLevel).toBe('playbook');
  });

  test('resolveForLaunch with no matching context resolves to empty', async () => {
    await store.setLevelState('project', 'other', { plugins: { 'a@m': false } });
    const { loadout, provenance } = await store.resolveForLaunch(
      { projectId: 'nomatch' },
      { mode: 'bypass' },
    );
    expect(loadout.enabledOverrides).toEqual({});
    expect(provenance.winningLevel).toBe('none');
  });

  test('written file is valid JSON with the version field', async () => {
    await store.setLevelState('task-type', 'claude-code', { plugins: { 'a@m': true } });
    const parsed = JSON.parse(readFileSync(join(dir, LOADOUT_STORE_FILENAME), 'utf8'));
    expect(parsed.version).toBe(1);
    expect(parsed.levels['task-type']['claude-code']).toEqual({ plugins: { 'a@m': true } });
  });

  // Issue #4358: '__proto__' replaced the level map's prototype instead of
  // storing an entry, so the write "succeeded" and was dropped from disk.
  test.each(['__proto__', 'constructor', 'prototype'])(
    'setLevelState rejects the reserved key %s and leaves the file and Object.prototype untouched',
    async (key) => {
      await store.setLevelState('project', 'proj', { plugins: { 'a@m': true } });
      const before = readFileSync(join(dir, LOADOUT_STORE_FILENAME), 'utf8');
      await expect(store.setLevelState('project', key, { plugins: { 'b@m': true } })).rejects.toBeInstanceOf(
        ReservedLoadoutKeyError,
      );
      expect(readFileSync(join(dir, LOADOUT_STORE_FILENAME), 'utf8')).toBe(before);
      expect(({} as Record<string, unknown>).plugins).toBeUndefined();
    },
  );

  test('read skips reserved keys in a hand-edited file and keeps the rest', async () => {
    writeFileSync(
      join(dir, LOADOUT_STORE_FILENAME),
      '{"version":1,"levels":{"project":{"__proto__":{"plugins":{"x@m":true}},"constructor":{"plugins":{"y@m":true}},"ok":{"plugins":{"z@m":true}}}}}',
    );
    const data = await store.read();
    expect(Object.keys(data.levels.project)).toEqual(['ok']);
    expect(Object.getPrototypeOf(data.levels.project)).toBe(Object.prototype);
  });

  test.each(['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'])(
    'resolveForLaunch never matches an inherited Object.prototype member (%s)',
    async (key) => {
      const { loadout, provenance } = await store.resolveForLaunch(
        { projectId: key, playbookId: key, taskType: key },
        { mode: 'bypass' },
      );
      expect(loadout.enabledOverrides).toEqual({});
      expect(provenance.winningLevel).toBe('none');
    },
  );

  test('concurrent setLevelState calls across instances preserve every update and quarantine corrupt JSON once (#4539)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(join(dir, LOADOUT_STORE_FILENAME), '{ corrupt json');
    const storeA = new LoadoutStore(dir);
    const storeB = new LoadoutStore(dir);
    await Promise.all([
      storeA.setLevelState('project', 'alpha', { plugins: { 'a@m': true } }),
      storeB.setLevelState('project', 'beta', { plugins: { 'b@m': true } }),
    ]);
    const saved = await store.read();
    expect(saved.levels.project.alpha).toEqual({ plugins: { 'a@m': true } });
    expect(saved.levels.project.beta).toEqual({ plugins: { 'b@m': true } });
    const quarantined = readdirSync(dir).filter((f) => f.startsWith(`${LOADOUT_STORE_FILENAME}.corrupt-`));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]), 'utf8')).toBe('{ corrupt json');
  });
});

describe('LoadoutStore — fleet file (plugin-fleet.json)', () => {
  let dir: string;
  let store: LoadoutStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-fleet-file-'));
    store = new LoadoutStore(dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  test('absent file reads as an empty set with status missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await store.readFleet()).toEqual({ plugins: {}, status: 'missing' });
    expect(warn).not.toHaveBeenCalled();
  });

  test('concurrent writeFleet calls across instances against corrupt file quarantine once (#4539)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(join(dir, 'plugin-fleet.json'), '{ bad fleet');
    const storeA = new LoadoutStore(dir);
    const storeB = new LoadoutStore(dir);
    await Promise.all([
      storeA.writeFleet({ 'a@m': true }),
      storeB.writeFleet({ 'b@m': true }),
    ]);
    const quarantined = readdirSync(dir).filter((f) => f.startsWith('plugin-fleet.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]), 'utf8')).toBe('{ bad fleet');
    const final = await store.readFleet();
    expect(final.status).toBe('ok');
  });

  test('empty set file reads as empty with status ok', async () => {
    writeFileSync(join(dir, PLUGIN_FLEET_FILENAME), JSON.stringify({ version: 1, plugins: {} }));
    expect(await store.readFleet()).toEqual({ plugins: {}, status: 'ok' });
  });

  test.each([
    ['not JSON', '{ nope'],
    ['no plugins key', JSON.stringify({ version: 1 })],
    ['plugins is an array', JSON.stringify({ version: 1, plugins: ['a@m'] })],
  ])('malformed file (%s) warns and reads as empty with status malformed without touching disk', async (_label, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, PLUGIN_FLEET_FILENAME);
    writeFileSync(filePath, body);
    expect(await store.readFleet()).toEqual({ plugins: {}, status: 'malformed' });
    expect(readFileSync(filePath, 'utf8')).toBe(body);
    expect(corruptCopies(dir, PLUGIN_FLEET_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(filePath);
  });

  test('readFleet warns and returns malformed on non-ENOENT error (EISDIR)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, PLUGIN_FLEET_FILENAME);
    mkdirSync(filePath);
    expect(await store.readFleet()).toEqual({ plugins: {}, status: 'malformed' });
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, PLUGIN_FLEET_FILENAME)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('writeFleet rethrows non-ENOENT read error without writing or quarantining', async () => {
    const filePath = join(dir, PLUGIN_FLEET_FILENAME);
    mkdirSync(filePath);
    await expect(store.writeFleet({ 'a@m': true })).rejects.toMatchObject({ code: 'EISDIR' });
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(corruptCopies(dir, PLUGIN_FLEET_FILENAME)).toEqual([]);
  });

  test.each([
    ['not JSON', '{ nope'],
    ['plugins is an array', JSON.stringify({ version: 1, plugins: ['a@m'] })],
  ])('writeFleet quarantines malformed fleet file (%s) and warns before replacing', async (_label, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filePath = join(dir, PLUGIN_FLEET_FILENAME);
    writeFileSync(filePath, body);

    const res = await store.writeFleet({ 'a@m': true });
    expect(res).toEqual({ before: {}, after: { 'a@m': true } });

    const copies = corruptCopies(dir, PLUGIN_FLEET_FILENAME);
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]), 'utf8')).toBe(body);
    expect(await store.readFleet()).toEqual({ plugins: { 'a@m': true }, status: 'ok' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(copies[0]);
  });

  test.skipIf(process.getuid?.() === 0)(
    'writeFleet fails without overwriting corrupt fleet file if quarantine fails',
    async () => {
      const filePath = join(dir, PLUGIN_FLEET_FILENAME);
      writeFileSync(filePath, '{ nope');
      chmodSync(dir, 0o555);
      try {
        await expect(store.writeFleet({ 'a@m': true })).rejects.toThrow();
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(readFileSync(filePath, 'utf8')).toBe('{ nope');
      expect(corruptCopies(dir, PLUGIN_FLEET_FILENAME)).toEqual([]);
    },
  );

  test('writeFleet round-trips, drops non-booleans, and returns before/after', async () => {
    await store.writeFleet({ 'a@m': true });
    const res = await store.writeFleet({ 'b@m': true, 'c@m': 'x' as unknown as boolean });
    expect(res).toEqual({ before: { 'a@m': true }, after: { 'b@m': true } });
    const parsed = JSON.parse(readFileSync(join(dir, PLUGIN_FLEET_FILENAME), 'utf8'));
    expect(parsed).toEqual({ version: 1, plugins: { 'b@m': true } });
  });

  test('the fleet set is a separate file: writing it never touches plugin-loadouts.json', async () => {
    await store.setLevelState('project', 'p', { plugins: { 'x@m': true } });
    const before = readFileSync(join(dir, LOADOUT_STORE_FILENAME), 'utf8');
    await store.writeFleet({ 'a@m': true });
    expect(readFileSync(join(dir, LOADOUT_STORE_FILENAME), 'utf8')).toBe(before);
  });

  test('resolveForLaunch: fleet is the least specific level; project overrides it per plugin', async () => {
    await store.writeFleet({ 'a@m': true, 'b@m': true });
    await store.setLevelState('project', 'proj', { plugins: { 'b@m': false } });
    const r = await store.resolveForLaunch({ projectId: 'proj' }, { mode: 'bypass' });
    expect(r.loadout.enabledOverrides).toEqual({ 'a@m': true, 'b@m': false });
    expect(r.pluginLevels).toEqual({ 'a@m': 'fleet', 'b@m': 'project' });
    expect(r.provenance.winningLevel).toBe('project');
    const other = await store.resolveForLaunch({ projectId: 'other' }, { mode: 'bypass' });
    expect(other.provenance.winningLevel).toBe('fleet');
    expect(other.loadout.enabledSet).toEqual(['a@m', 'b@m']);
  });
});

const rec = (over: Partial<InstalledPluginRecord> = {}): InstalledPluginRecord => ({
  scope: 'user', installPath: '/cache/x/1.0.0', version: '1.0.0', gitCommitSha: null, ...over,
});

describe('partitionByInstalled', () => {
  const resolveFleet = (plugins: Record<string, boolean>, project?: Record<string, boolean>) =>
    resolveLoadout({ fleet: { plugins }, ...(project ? { project: { plugins: project } } : {}) }, { mode: 'bypass' });

  test('all installed → all kept, listed with version and install path', () => {
    const installed = new Map([['a@m', [rec({ installPath: '/c/a/1.2.0', version: '1.2.0' })]]]);
    const p = partitionByInstalled(resolveFleet({ 'a@m': true }), installed);
    expect(p.loadout.enabledOverrides).toEqual({ 'a@m': true });
    expect(p.loadout.enabledSet).toEqual(['a@m']);
    expect(p.plugins).toEqual([{ id: 'a@m', version: '1.2.0', installPath: '/c/a/1.2.0' }]);
    expect(p.skipped).toEqual([]);
    expect(p.provenance.winningLevel).toBe('fleet');
  });

  test('some skipped → missing ones are skipped as not_installed and left out of the allowlist', () => {
    const installed = new Map([['a@m', [rec()]]]);
    const p = partitionByInstalled(resolveFleet({ 'a@m': true, 'gone@m': true }), installed);
    expect(p.loadout.enabledOverrides).toEqual({ 'a@m': true });
    expect(p.loadout.enabledSet).toEqual(['a@m']);
    expect(p.skipped).toEqual([{ id: 'gone@m', reason: 'not_installed' }]);
  });

  test('all skipped → empty loadout, winning level recomputed to none', () => {
    const p = partitionByInstalled(resolveFleet({ 'gone@m': true }), new Map());
    expect(p.loadout.enabledOverrides).toEqual({});
    expect(p.provenance.winningLevel).toBe('none');
    expect(p.skipped).toEqual([{ id: 'gone@m', reason: 'not_installed' }]);
  });

  test('provenance never names a level whose only entries were skipped', () => {
    const installed = new Map([['a@m', [rec()]]]);
    const p = partitionByInstalled(resolveFleet({ 'a@m': true }, { 'gone@m': true }), installed);
    expect(p.provenance.winningLevel).toBe('fleet');
  });

  test('a dir-loaded plugin (bundled toolkit) passes through untouched, not listed as given', () => {
    const p = partitionByInstalled(resolveFleet({}, { 'kookr-toolkit@kookr': false }), new Map(), ['kookr-toolkit']);
    expect(p.loadout.enabledOverrides).toEqual({ 'kookr-toolkit@kookr': false });
    expect(p.plugins).toEqual([]);
    expect(p.skipped).toEqual([]);
    expect(p.provenance.winningLevel).toBe('project');
  });

  test('a false entry passes through even when not installed (disabling needs no install)', () => {
    const p = partitionByInstalled(resolveFleet({ 'x@m': false }), new Map());
    expect(p.loadout.enabledOverrides).toEqual({ 'x@m': false });
    expect(p.skipped).toEqual([]);
  });

  test('install record selection: user scope wins, else the highest version', () => {
    const multi = new Map([
      ['a@m', [rec({ scope: 'project', version: '9.0.0', installPath: '/p' }), rec({ scope: 'user', version: '1.0.0', installPath: '/u' })]],
      ['b@m', [rec({ scope: 'project', version: '1.0.0', installPath: '/p1' }), rec({ scope: 'local', version: '2.0.0', installPath: '/p2' })]],
    ]);
    const p = partitionByInstalled(resolveFleet({ 'a@m': true, 'b@m': true }), multi);
    expect(p.plugins).toEqual([
      { id: 'a@m', version: '1.0.0', installPath: '/u' },
      { id: 'b@m', version: '2.0.0', installPath: '/p2' },
    ]);
  });
});

describe('prepareSpawnLoadout and replayRecordedLoadout', () => {
  let dir: string;
  let store: LoadoutStore;
  let mutation: PluginMutationService;
  let lockSpy: ReturnType<typeof vi.spyOn>;
  let setCalls: Array<{ id: string; loadout: TaskLoadoutRecord }>;
  let installed: Map<string, InstalledPluginRecord[]>;
  let registryReads: number;
  let warn: ReturnType<typeof vi.spyOn>;

  const fakeTaskStore = {
    setLoadout: (id: string, loadout: unknown) => {
      setCalls.push({ id, loadout: loadout as TaskLoadoutRecord });
      return {} as never;
    },
  };
  const claudeTask = (over: Partial<Task> = {}): Task =>
    ({ id: 't1', agentType: 'claude-code', projectId: 'proj', playbookId: 'pb', sessions: [], ...over }) as unknown as Task;
  const deps = (env: NodeJS.ProcessEnv, over: Partial<SpawnLoadoutDeps> = {}): SpawnLoadoutDeps => ({
    loadoutStore: store,
    taskStore: fakeTaskStore,
    mutation,
    installedPlugins: { read: async () => { registryReads++; return installed; } },
    dirLoadedPluginNames: async () => ['kookr-toolkit'],
    env,
    ...over,
  });
  const ON = { KOOKR_PLUGIN_LOADOUTS: '1' };
  const recorded = (over: Partial<TaskLoadoutRecord> = {}): TaskLoadoutRecord => ({
    resolved: { enabledOverrides: { 'a@m': true }, enabledSet: ['a@m'], deniedSkills: [] },
    winningLevel: 'fleet', mode: 'bypass', settingsHash: 'h', settingsPath: '/p', recordedAt: 'then',
    plugins: [{ id: 'a@m', version: '1.0.0', installPath: '/c' }], skipped: [],
    ...over,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kookr-spawn-loadout-'));
    store = new LoadoutStore(dir);
    mutation = new PluginMutationService();
    lockSpy = vi.spyOn(mutation, 'withLock');
    setCalls = [];
    installed = new Map([['a@m', [rec()]]]);
    registryReads = 0;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test('nothing configured, flag on → no field, nothing recorded, no lock, no registry read (R2)', async () => {
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask());
    expect(fields).toEqual({});
    expect(setCalls).toHaveLength(0);
    expect(lockSpy).not.toHaveBeenCalled();
    expect(registryReads).toBe(0);
  });

  test('nothing configured, flag unset (on by default, issue #3937) → no field, nothing recorded, no lock', async () => {
    const fields = await prepareSpawnLoadout(deps({}), claudeTask());
    expect(fields).toEqual({});
    expect(setCalls).toHaveLength(0);
    expect(lockSpy).not.toHaveBeenCalled();
    expect(registryReads).toBe(0);
  });

  test('fleet set configured, flag on → takes the lock, records plugins with version, stamps hash', async () => {
    await store.writeFleet({ 'a@m': true });
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask());
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(fields.resolvedLoadout?.enabledSet).toEqual(['a@m']);
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0].loadout).toMatchObject({
      winningLevel: 'fleet',
      plugins: [{ id: 'a@m', version: '1.0.0', installPath: '/cache/x/1.0.0' }],
      skipped: [],
      settingsHash: null,
    });
    fields.onLoadoutApplied!({ settingsHash: 'deadbeef', settingsPath: '/s.json' });
    expect(setCalls[1].loadout).toMatchObject({ settingsHash: 'deadbeef', settingsPath: '/s.json', plugins: [{ id: 'a@m' }] });
  });

  test('every named plugin skipped → still records (skipped + winningLevel none) and warns', async () => {
    await store.writeFleet({ 'gone@m': true });
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask());
    expect(fields.resolvedLoadout?.enabledOverrides).toEqual({});
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0].loadout).toMatchObject({
      winningLevel: 'none', plugins: [], skipped: [{ id: 'gone@m', reason: 'not_installed' }],
    });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('gone@m'))).toBe(true);
  });

  test('registry unreadable → fails closed: every named plugin skipped as not_installed', async () => {
    await store.writeFleet({ 'a@m': true });
    const fields = await prepareSpawnLoadout(
      deps(ON, { installedPlugins: { read: async () => { throw new Error('EACCES'); } } }),
      claudeTask(),
    );
    expect(fields.resolvedLoadout?.enabledOverrides).toEqual({});
    expect(setCalls[0].loadout.skipped).toEqual([{ id: 'a@m', reason: 'not_installed' }]);
  });

  test('a lock busy past the deadline → proceeds and marks spawnGateDegraded on the record', async () => {
    await store.writeFleet({ 'a@m': true });
    let release!: () => void;
    const held = mutation.withLock('test-holder', () => new Promise<void>((r) => { release = r; }));
    try {
      await prepareSpawnLoadout(deps(ON, { spawnGateTimeoutMs: 0 }), claudeTask());
    } finally {
      release();
      await held;
    }
    expect(setCalls[0].loadout.spawnGateDegraded).toBe(true);
  });

  test('project override to false beats the fleet set; record says which level won', async () => {
    await store.writeFleet({ 'a@m': true });
    await store.setLevelState('project', 'proj', { plugins: { 'a@m': false } });
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask());
    expect(fields.resolvedLoadout?.enabledOverrides).toEqual({ 'a@m': false });
    expect(setCalls[0].loadout.winningLevel).toBe('project');
    expect(setCalls[0].loadout.plugins).toEqual([]);
  });

  test('non-Claude agent → nothing resolved or recorded', async () => {
    await store.writeFleet({ 'a@m': true });
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask({ agentType: 'codex-cli' as Task['agentType'] }));
    expect(fields).toEqual({});
    expect(setCalls).toHaveLength(0);
  });

  test('a task that has run before but has no record is not resolved fresh (R4, reopen/promotion)', async () => {
    await store.writeFleet({ 'a@m': true });
    const fields = await prepareSpawnLoadout(
      deps(ON),
      claudeTask({ sessions: [{ tmuxSession: 'old' }] as unknown as Task['sessions'] }),
    );
    expect(fields).toEqual({});
    expect(setCalls).toHaveLength(0);
  });

  test('resolution throws → proceeds with no loadout, warns, records nothing', async () => {
    vi.spyOn(store, 'resolveForLaunch').mockRejectedValueOnce(new Error('boom'));
    expect(await prepareSpawnLoadout(deps(ON), claudeTask())).toEqual({});
    expect(setCalls).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  });

  test('no store wired → {}', async () => {
    expect(await prepareSpawnLoadout(deps(ON, { loadoutStore: undefined }), claudeTask())).toEqual({});
  });

  test('auto-update apply arm unchanged: with nothing configured it still takes the lock', async () => {
    const fields = await prepareSpawnLoadout(deps({ KOOKR_PLUGIN_AUTO_UPDATE: '1' }), claudeTask());
    expect(fields).toEqual({});
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(setCalls).toHaveLength(0);
  });

  // The activation table (RFC section 1); loadouts are on by default (issue
  // #3937). Each row: flag value → does a first spawn resolve, does a resume replay.
  describe.each([
    ['0', false, false],
    ['false', false, false],
    ['off', false, false],
    ['NO', false, false],
    ['1', true, true],
    ['true', true, true],
    [undefined, true, true],
    ['', true, true],
    ['yes', true, true], // not a kill-switch spelling: reads as unset, which is on
  ])('KOOKR_PLUGIN_LOADOUTS=%s', (flag, resolves, replays) => {
    const env = (): NodeJS.ProcessEnv => (flag === undefined ? {} : { KOOKR_PLUGIN_LOADOUTS: flag });

    test(`first spawn ${resolves ? 'resolves' : 'does not resolve'}`, async () => {
      await store.writeFleet({ 'a@m': true });
      const fields = await prepareSpawnLoadout(deps(env()), claudeTask());
      expect(Boolean(fields.resolvedLoadout)).toBe(resolves);
      expect(setCalls.length > 0).toBe(resolves);
      if (!resolves) expect(lockSpy).not.toHaveBeenCalled();
    });

    test(`resume ${replays ? 'replays' : 'does not replay'} the record (also via the first-spawn path)`, async () => {
      const task = claudeTask({ loadout: recorded() });
      const viaReplay = await replayRecordedLoadout(deps(env()), task);
      const viaFirstSpawn = await prepareSpawnLoadout(deps(env()), task);
      for (const fields of [viaReplay, viaFirstSpawn]) {
        expect(fields).toEqual(replays ? { resolvedLoadout: recorded().resolved } : {});
      }
    });
  });

  test('replay hands over the recorded ids even after the fleet set is emptied (R4)', async () => {
    await store.writeFleet({});
    const fields = await replayRecordedLoadout(deps(ON), claudeTask({ loadout: recorded() }));
    expect(fields).toEqual({ resolvedLoadout: recorded().resolved });
  });

  test('replay with an uninstalled plugin: ids still replayed, replaySkipped recorded, no re-resolution', async () => {
    installed = new Map();
    const resolveSpy = vi.spyOn(store, 'resolveForLaunch');
    const fields = await prepareSpawnLoadout(deps(ON), claudeTask({ loadout: recorded() }));
    expect(fields).toEqual({ resolvedLoadout: recorded().resolved });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0].loadout.replaySkipped).toEqual([{ id: 'a@m', reason: 'not_installed' }]);
    expect(setCalls[0].loadout.plugins).toEqual(recorded().plugins); // original record kept
  });

  test('replay with every plugin still installed records an empty replaySkipped', async () => {
    await replayRecordedLoadout(deps(ON), claudeTask({ loadout: recorded() }));
    expect(setCalls[0].loadout.replaySkipped).toEqual([]);
  });

  test('replay of a task with no record returns no field (byte-identical path)', async () => {
    expect(await replayRecordedLoadout(deps(ON), claudeTask())).toEqual({});
    expect(setCalls).toHaveLength(0);
  });
});

describe('prepareSpawnLoadout — replay under the auto-update arm', () => {
  test('with auto-update apply on, a replay waits for the plugin lock like a first spawn', async () => {
    const mutation = new PluginMutationService();
    const lockSpy = vi.spyOn(mutation, 'withLock');
    const record: TaskLoadoutRecord = {
      resolved: { enabledOverrides: { 'a@m': true }, deniedSkills: [] },
      winningLevel: 'fleet', mode: 'bypass', settingsHash: null, settingsPath: null, recordedAt: 'then',
    };
    const task = { id: 't', agentType: 'claude-code', sessions: [], loadout: record } as unknown as Task;
    const fields = await prepareSpawnLoadout(
      {
        taskStore: { setLoadout: () => ({}) as never },
        mutation,
        installedPlugins: { read: async () => new Map() },
        env: { KOOKR_PLUGIN_LOADOUTS: '1', KOOKR_PLUGIN_AUTO_UPDATE: '1' },
      },
      task,
    );
    expect(fields).toEqual({ resolvedLoadout: record.resolved });
    expect(lockSpy).toHaveBeenCalledTimes(1);
  });

  test('replay re-reads the record before writing, keeping a field written meanwhile', async () => {
    const record: TaskLoadoutRecord = {
      resolved: { enabledOverrides: { 'a@m': true }, deniedSkills: [] },
      winningLevel: 'fleet', mode: 'bypass', settingsHash: null, settingsPath: null, recordedAt: 'then',
    };
    const newer = { ...record, skillCheck: { checkedAt: 'x', results: { 'a@m': 'skills_seen' as const } } };
    const writes: TaskLoadoutRecord[] = [];
    await replayRecordedLoadout(
      {
        taskStore: {
          getTask: () => ({ loadout: newer }) as unknown as Task,
          setLoadout: (_id: string, l: TaskLoadoutRecord | undefined) => { writes.push(l!); return {} as never; },
        },
        installedPlugins: { read: async () => new Map() },
        env: { KOOKR_PLUGIN_LOADOUTS: '1' },
      },
      { id: 't', loadout: record } as unknown as Task,
    );
    expect(writes[0].skillCheck).toEqual(newer.skillCheck);
    expect(writes[0].replaySkipped).toEqual([{ id: 'a@m', reason: 'not_installed' }]);
  });
});
