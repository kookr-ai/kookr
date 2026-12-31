import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, chmod, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildAutoUpdateService } from './auto-update-wiring.js';
import { AUTO_UPDATE_STORE_FILENAME, AUTO_UPDATE_STORE_VERSION } from './auto-update-store.js';
import type { TaskStore } from '../../core/tasks.js';

describe('buildAutoUpdateService fleetPluginIds', () => {
  let root: string;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('reads installed plugins from disk, unions policies/banners/snapshots, sorts uniquely, and never spawns claude', async () => {
    root = await mkdtemp(join(tmpdir(), 'kookr-au-wiring-'));
    const homeDir = join(root, 'home');
    const kookrDir = join(root, 'kookr');
    const markerFile = join(root, 'claude-called');
    const fakeBin = join(root, 'fake-claude.sh');

    await mkdir(join(homeDir, '.claude', 'plugins'), { recursive: true });
    await mkdir(kookrDir, { recursive: true });
    await writeFile(
      fakeBin,
      `#!/usr/bin/env bash\necho "$@" >> "${markerFile}"\nexit 1\n`,
      'utf8',
    );
    await chmod(fakeBin, 0o755);

    await writeFile(
      join(homeDir, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'installed-only@mkt': [{ scope: 'user', version: '1.0.0' }],
          'shared@mkt': [{ scope: 'user', version: '2.0.0' }],
        },
      }),
      'utf8',
    );

    await writeFile(
      join(kookrDir, AUTO_UPDATE_STORE_FILENAME),
      JSON.stringify({
        version: AUTO_UPDATE_STORE_VERSION,
        policies: {
          'policy-only@mkt': 'notify',
          'shared@mkt': 'apply-when-idle',
        },
        observed: {},
        banners: {
          'banner-only@mkt': {
            pluginId: 'banner-only@mkt',
            kind: 'verify-failed',
            message: 'verify failed',
            raisedAt: '2026-12-01T00:00:00.000Z',
          },
          'shared@mkt': {
            pluginId: 'shared@mkt',
            kind: 'post-session',
            message: 'restart',
            raisedAt: '2026-12-01T00:00:00.000Z',
          },
        },
        snapshots: {
          'snapshot-only@mkt': {
            pluginId: 'snapshot-only@mkt',
            installPath: '/tmp/plugin',
            snapshotPath: '/tmp/snapshot',
            fromVersion: '1.0.0',
            takenAt: '2026-12-01T00:00:00.000Z',
            retainUntil: '2027-01-01T00:00:00.000Z',
          },
        },
        autoUpdateOwnership: {},
      }),
      'utf8',
    );

    const taskStore = { viewLiveTasks: () => [] } as unknown as TaskStore;
    const { fleetPluginIds } = await buildAutoUpdateService({
      serverCwd: kookrDir,
      kookrDir,
      serverPort: 0,
      hookHomeDir: homeDir,
      pluginUpdateBin: fakeBin,
      taskStore,
    });

    const ids = await fleetPluginIds();
    expect(ids).toEqual([
      'banner-only@mkt',
      'installed-only@mkt',
      'policy-only@mkt',
      'shared@mkt',
      'snapshot-only@mkt',
    ]);
    await expect(access(markerFile)).rejects.toThrow();
  });
});
