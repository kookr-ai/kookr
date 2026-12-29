import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeSettingsStore, defaultScopeFiles } from '../../core/claude-settings/settings-store.js';
import { createAutoUpdateOps } from './auto-update-ops.js';
import { ClaudePluginCli } from './cli.js';
import { ConfigEpochStore } from './config-epoch.js';

describe('createAutoUpdateOps resolveInstallPath (#4665)', () => {
  let root: string;
  let home: string;
  let dataDir: string;
  let projDir: string;
  let userDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kookr-au-ops-'));
    home = join(root, 'home');
    dataDir = join(root, 'data');
    projDir = join(home, 'proj-plugin-v100');
    userDir = join(home, 'user-plugin-v120');
    mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(projDir, 'marker.txt'), 'project-v1.0.0');
    writeFileSync(join(userDir, 'marker.txt'), 'user-v1.2.0');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeOps(records: Array<{ scope?: string; installPath?: string; version: string }>) {
    writeFileSync(
      join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'demo@mkt': records } }),
    );
    const cli = new ClaudePluginCli({
      async run(args) {
        if (args[1] === 'list') {
          return { stdout: '[]', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    return createAutoUpdateOps({
      cli,
      settings: new ClaudeSettingsStore(defaultScopeFiles(dataDir, home)),
      configEpochStore: new ConfigEpochStore(dataDir),
      homeDir: home,
      dataDir,
      toolkitAvailable: null,
      now: () => new Date('2026-12-29T00:00:00.000Z'),
    });
  }

  it('selects the user scope installPath over an earlier older project entry', async () => {
    const ops = makeOps([
      { scope: 'project', version: '1.0.0', installPath: projDir },
      { scope: 'user', version: '1.2.0', installPath: userDir },
    ]);

    const inspection = await ops.inspect('demo@mkt');
    expect(inspection.installedVersion).toBe('1.2.0');
    expect(inspection.installPath).toBe(userDir);

    const snap = await ops.snapshot('demo@mkt', inspection.installPath!, inspection.installedVersion);
    expect(snap).not.toBeNull();
    expect(readFileSync(join(snap!.snapshotPath, 'marker.txt'), 'utf8')).toBe('user-v1.2.0');

    // Simulate a broken update to the user dir and verify rollback restores userDir, not projDir.
    writeFileSync(join(userDir, 'marker.txt'), 'BROKEN-user-v1.3.0');
    const restored = await ops.restore(snap!);
    expect(restored.ok).toBe(true);
    expect(readFileSync(join(userDir, 'marker.txt'), 'utf8')).toBe('user-v1.2.0');
    expect(readFileSync(join(projDir, 'marker.txt'), 'utf8')).toBe('project-v1.0.0');
  });

  it('selects the highest-version non-user scope when no user scope exists', async () => {
    const localDir = join(home, 'local-plugin-v150');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'marker.txt'), 'local-v1.5.0');
    const ops = makeOps([
      { scope: 'project', version: '1.0.0', installPath: projDir },
      { scope: 'local', version: '1.5.0', installPath: localDir },
    ]);

    const inspection = await ops.inspect('demo@mkt');
    expect(inspection.installedVersion).toBe('1.5.0');
    expect(inspection.installPath).toBe(localDir);
  });

  it('returns null instead of falling back to another scope when the selected record lacks installPath', async () => {
    const ops = makeOps([
      { scope: 'project', version: '1.0.0', installPath: projDir },
      { scope: 'user', version: '1.2.0' },
    ]);

    const inspection = await ops.inspect('demo@mkt');
    expect(inspection.installPath).toBeNull();
  });
});
