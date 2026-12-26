import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { access, chmod, mkdtemp, rm, mkdir, readlink, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { registerDeployRoutes, resolveProdDir } from './deploy-routes.js';
import type { DeployRouteDeps } from './shared.js';
import type { WorktreeEntry } from '../../adapters/git-worktree-registry.js';
import type { ServerMessage } from '../../shared/contracts/messages.js';

/** Strip GIT_DIR so git subprocesses work in test dirs, not the repo. */
const cleanEnv = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };

function makeApp(
  serverCwd: string,
  serverPort: number = 4800,
  hookHomeDir?: string,
  pluginUpdateBin?: string,
  kookrDir?: string,
): Hono {
  const app = new Hono();
  registerDeployRoutes(app, {
    serverCwd,
    serverPort,
    hookHomeDir,
    pluginUpdateBin,
    kookrDir,
  } satisfies DeployRouteDeps);
  return app;
}

/** A harmless stand-in for scripts/prod-update.sh, so a trigger has something to run. */
async function writeProdUpdateFixture(repoDir: string, body = 'exit 0'): Promise<void> {
  await mkdir(join(repoDir, 'scripts'), { recursive: true });
  await writeFile(join(repoDir, 'scripts', 'prod-update.sh'), `#!/usr/bin/env bash\n${body}\n`);
}

async function writeInstallHooksFixture(repoDir: string): Promise<void> {
  await mkdir(join(repoDir, 'scripts'), { recursive: true });
  await mkdir(join(repoDir, 'hooks'), { recursive: true });
  await mkdir(join(repoDir, 'plugin', 'skills', 'pre-pr-review'), { recursive: true });
  await writeFile(join(repoDir, 'hooks', 'pr-workflow-gate.sh'), '#!/usr/bin/env bash\n');
  const script = join(repoDir, 'scripts', 'install-hooks.sh');
  await writeFile(script, `#!/usr/bin/env bash
set -euo pipefail
REPO_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"
if [ "\${1:-}" = "--print-global-assets" ]; then
  printf '%s\\t%s\\t%s\\n' 'pr-workflow-gate.sh' 'hooks/pr-workflow-gate.sh' '.claude/hooks/pr-workflow-gate.sh'
  printf '%s\\t%s\\t%s\\n' 'pre-pr-review' 'plugin/skills/pre-pr-review' '.claude/skills/pre-pr-review'
  exit 0
fi
install_link() {
  local src="$1"
  local dest="$2"
  mkdir -p "$(dirname "$dest")"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    echo "Refusing to overwrite non-symlink at $dest. Move it aside and re-run." >&2
    return 1
  fi
  ln -sfn "$src" "$dest"
}
install_link "$REPO_DIR/hooks/pr-workflow-gate.sh" "$HOME/.claude/hooks/pr-workflow-gate.sh"
install_link "$REPO_DIR/plugin/skills/pre-pr-review" "$HOME/.claude/skills/pre-pr-review"
`);
  await chmod(script, 0o755);
}

describe('deploy-routes', () => {
  let root: string;
  let mainDir: string;  // simulates ~/git/kookr
  let prodDir: string;  // simulates ~/git/kookr-prod

  beforeEach(async () => {
    // Resolve to the physical path so symlink targets (which prod-update.sh
    // stores via realpath) match the paths we build here. On macOS, mkdtemp
    // under tmpdir returns /var/folders/... while realpath returns /private/var/...
    root = realpathSync(await mkdtemp(join(tmpdir(), 'deploy-test-')));
    mainDir = join(root, 'kookr');
    prodDir = join(root, 'kookr-prod');
    await mkdir(mainDir, { recursive: true });
    // prodDir created per test
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe('GET /api/deploy/status', () => {
    it('returns configured:false when prod dir does not exist', async () => {
      // No kookr-prod sibling exists
      const app = makeApp(mainDir);
      const res = await app.request('/api/deploy/status');
      const body = await res.json();
      expect(body.configured).toBe(false);
      expect(body.runningPort).toBe(4800);
      expect(body.prodPort).toBe(4800);
    });

    it('reports the dev runningPort separately from prodPort so the dashboard can detect non-prod servers', async () => {
      // Dev server (4801) with no prod dir configured — the response must
      // still surface both ports so the TopBar can hide the deploy button.
      const app = makeApp(mainDir, 4801);
      const res = await app.request('/api/deploy/status');
      const body = await res.json();
      expect(body.runningPort).toBe(4801);
      expect(body.prodPort).toBe(4800);
    });

    it('returns available:false when prod is up to date', async () => {
      const originDir = join(root, 'origin.git');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });

      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodDir, env: cleanEnv });

      await writeFile(join(prodDir, 'README.md'), 'hello');
      execFileSync('git', ['add', '.'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push'], { cwd: prodDir, env: cleanEnv });
      await writeInstallHooksFixture(prodDir);

      const app = makeApp(mainDir);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.configured).toBe(true);
      expect(body.available).toBe(false);
      expect(body.behindCount).toBe(0);
      expect(body.commits).toEqual([]);
    });

    it('returns available:true with commit list when behind origin/main', async () => {
      const originDir = join(root, 'origin.git');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });

      // Clone into prod
      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodDir, env: cleanEnv });

      await writeFile(join(prodDir, 'README.md'), 'hello');
      execFileSync('git', ['add', '.'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push'], { cwd: prodDir, env: cleanEnv });

      // Push 2 new commits from a "dev" clone
      const devDir = join(root, 'dev');
      execFileSync('git', ['clone', originDir, devDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: devDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: devDir, env: cleanEnv });

      await writeFile(join(devDir, 'a.txt'), 'aaa');
      execFileSync('git', ['add', '.'], { cwd: devDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'feat: add feature A'], { cwd: devDir, env: cleanEnv });

      await writeFile(join(devDir, 'b.txt'), 'bbb');
      execFileSync('git', ['add', '.'], { cwd: devDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'fix: fix bug B'], { cwd: devDir, env: cleanEnv });
      execFileSync('git', ['push'], { cwd: devDir, env: cleanEnv });

      const app = makeApp(mainDir);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.configured).toBe(true);
      expect(body.available).toBe(true);
      expect(body.behindCount).toBe(2);
      expect(body.commits).toHaveLength(2);
      expect(body.commits[0].subject).toBe('fix: fix bug B');
      expect(body.commits[1].subject).toBe('feat: add feature A');
    });

    it('reuses the git reading between dashboard loads until a refresh is asked for', async () => {
      const originDir = join(root, 'origin.git');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });
      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      const commit = (dir: string, subject: string) => execFileSync('git', [
        '-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', subject,
      ], { cwd: dir, env: cleanEnv });
      commit(prodDir, 'init');
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: prodDir, env: cleanEnv });
      const devDir = join(root, 'dev');
      execFileSync('git', ['clone', originDir, devDir], { env: cleanEnv });

      const app = makeApp(mainDir);
      const behind = async (path: string) => (await (await app.request(path)).json()).behindCount;
      expect(await behind('/api/deploy/status')).toBe(0);

      commit(devDir, 'feat: shipped meanwhile');
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: devDir, env: cleanEnv });

      expect(await behind('/api/deploy/status')).toBe(0);
      expect(await behind('/api/deploy/status?refresh=1')).toBe(1);
      expect(await behind('/api/deploy/status')).toBe(1);
    });

    it('reports the plugin version of the commit a refresh has just fetched', async () => {
      const originDir = join(root, 'origin.git');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });
      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      const release = async (dir: string, version: string) => {
        await mkdir(join(dir, 'plugin', '.claude-plugin'), { recursive: true });
        await writeFile(
          join(dir, 'plugin', '.claude-plugin', 'plugin.json'),
          JSON.stringify({ name: 'kookr-toolkit', version }),
        );
        execFileSync('git', ['add', '.'], { cwd: dir, env: cleanEnv });
        execFileSync('git', [
          '-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', `release ${version}`,
        ], { cwd: dir, env: cleanEnv });
        execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: dir, env: cleanEnv });
      };
      await release(prodDir, '1.0.0');
      const devDir = join(root, 'dev');
      execFileSync('git', ['clone', originDir, devDir], { env: cleanEnv });

      const app = makeApp(mainDir, 4800, join(root, 'home'));
      const available = async (path: string) =>
        (await (await app.request(path)).json()).plugin?.availableVersion;
      expect(await available('/api/deploy/status')).toBe('1.0.0');

      await release(devDir, '1.1.0');
      expect(await available('/api/deploy/status?refresh=1')).toBe('1.1.0');
    });

    it('does not remember a failed git reading', async () => {
      await mkdir(prodDir, { recursive: true }); // exists, but is not a git checkout yet
      const app = makeApp(mainDir, 4800, join(root, 'home'));
      const failed = await (await app.request('/api/deploy/status')).json();
      expect(failed.error).toBeTruthy();
      expect(failed.plugin?.availableVersion ?? null).toBeNull();

      const originDir = join(root, 'origin.git');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });
      execFileSync('git', ['init', '-b', 'main'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: prodDir, env: cleanEnv });
      await mkdir(join(prodDir, 'plugin', '.claude-plugin'), { recursive: true });
      await writeFile(
        join(prodDir, 'plugin', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'kookr-toolkit', version: '2.0.0' }),
      );
      execFileSync('git', ['add', '.'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', [
        '-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', 'init',
      ], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: prodDir, env: cleanEnv });

      const body = await (await app.request('/api/deploy/status')).json();
      expect(body.error).toBeUndefined();
      expect(body.behindCount).toBe(0);
      expect(body.plugin?.availableVersion).toBe('2.0.0');
    });

    it('surfaces stale toolkit symlinks against the production worktree', async () => {
      const originDir = join(root, 'origin.git');
      const oldDir = join(root, 'kookr-old');
      const hookHome = join(root, 'home');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });
      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodDir, env: cleanEnv });
      await writeFile(join(prodDir, 'README.md'), 'hello');
      execFileSync('git', ['add', '.'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push'], { cwd: prodDir, env: cleanEnv });

      await mkdir(join(oldDir, 'hooks'), { recursive: true });
      await mkdir(join(oldDir, 'plugin', 'skills', 'pre-pr-review'), { recursive: true });
      await writeInstallHooksFixture(prodDir);
      await mkdir(join(hookHome, '.claude', 'hooks'), { recursive: true });
      await mkdir(join(hookHome, '.claude', 'skills'), { recursive: true });
      await symlink(join(oldDir, 'hooks', 'pr-workflow-gate.sh'), join(hookHome, '.claude', 'hooks', 'pr-workflow-gate.sh'));
      await symlink(join(oldDir, 'plugin', 'skills', 'pre-pr-review'), join(hookHome, '.claude', 'skills', 'pre-pr-review'));

      const app = makeApp(mainDir, 4800, hookHome);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.toolkit.stale).toBe(true);
      expect(body.toolkit.staleCount).toBe(2);
    });

    it('returns local toolkit status even when git freshness fails', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeInstallHooksFixture(prodDir);
      const hookHome = join(root, 'home');

      const app = makeApp(mainDir, 4800, hookHome);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.configured).toBe(true);
      expect(body.error).toMatch(/git/);
      expect(body.toolkit.stale).toBe(true);
      expect(body.toolkit.staleCount).toBe(2);
    });

    it('flags the marketplace plugin as stale when the installed version is behind origin/main', async () => {
      const originDir = join(root, 'origin.git');
      const hookHome = join(root, 'home');
      await mkdir(originDir);
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: originDir, env: cleanEnv });
      execFileSync('git', ['clone', originDir, prodDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodDir, env: cleanEnv });

      // Publish the plugin + marketplace manifests to origin/main (the source
      // readPluginVersionStatus reads "available" from).
      await mkdir(join(prodDir, 'plugin', '.claude-plugin'), { recursive: true });
      await mkdir(join(prodDir, '.claude-plugin'), { recursive: true });
      await writeFile(
        join(prodDir, 'plugin', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'kookr-toolkit', version: '0.7.4' }),
      );
      await writeFile(
        join(prodDir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({ name: 'kookr', plugins: [{ name: 'kookr-toolkit', source: './plugin' }] }),
      );
      execFileSync('git', ['add', '.'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push'], { cwd: prodDir, env: cleanEnv });
      await writeInstallHooksFixture(prodDir);

      // Installed marketplace copy is behind (0.4.1 < 0.7.4).
      await mkdir(join(hookHome, '.claude', 'plugins'), { recursive: true });
      await writeFile(
        join(hookHome, '.claude', 'plugins', 'installed_plugins.json'),
        JSON.stringify({ version: 2, plugins: { 'kookr-toolkit@kookr': [{ scope: 'user', version: '0.4.1' }] } }),
      );

      const app = makeApp(mainDir, 4800, hookHome);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.plugin).toBeDefined();
      expect(body.plugin.pluginId).toBe('kookr-toolkit@kookr');
      expect(body.plugin.installedVersion).toBe('0.4.1');
      expect(body.plugin.availableVersion).toBe('0.7.4');
      expect(body.plugin.stale).toBe(true);
    });

    it('reports the plugin as not-installed (sourced from the server checkout) for a first-time user with no prod tree', async () => {
      // First-time user: no kookr-prod sibling, no marketplace install. The
      // available version must still be resolved from the running server's own
      // checkout (mainDir/serverCwd) so the dashboard can nudge an install.
      await mkdir(join(mainDir, 'plugin', '.claude-plugin'), { recursive: true });
      await writeFile(
        join(mainDir, 'plugin', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'kookr-toolkit', version: '0.7.4' }),
      );
      await mkdir(join(mainDir, '.claude-plugin'), { recursive: true });
      await writeFile(join(mainDir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'kookr' }));
      const hookHome = join(root, 'home'); // no installed_plugins.json

      const app = makeApp(mainDir, 4800, hookHome);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.configured).toBe(false); // no prod tree
      expect(body.plugin).toBeDefined();
      expect(body.plugin.pluginId).toBe('kookr-toolkit@kookr');
      expect(body.plugin.installedVersion).toBeNull();
      expect(body.plugin.availableVersion).toBe('0.7.4');
      expect(body.plugin.stale).toBe(false); // not installed ⇒ not "stale", surfaced as not-installed in the UI
    });

    it('includes lastRestart.apiBlackoutSeconds when metrics file is present (issue #1973)', async () => {
      const kookrDir = join(root, '.kookr');
      await mkdir(kookrDir, { recursive: true });
      await writeFile(
        join(kookrDir, 'last-restart-metrics.json'),
        JSON.stringify({
          schemaVersion: 'last-restart-metrics.v1',
          at: '2026-08-03T12:00:00Z',
          port: 4800,
          path: 'script',
          m1Seconds: 5,
          m2Seconds: 40,
          portFreeSeconds: 2,
          smokeSeconds: 45,
          totalSeconds: 45,
          apiBlackoutSeconds: 3.0,
          dominantPhase: 'M2-ready',
        }),
      );

      const app = makeApp(mainDir, 4800, undefined, undefined, kookrDir);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.lastRestart).toBeDefined();
      expect(body.lastRestart.apiBlackoutSeconds).toBe(3);
      expect(body.lastRestart.m1Seconds).toBe(5);
      expect(body.lastRestart.m2Seconds).toBe(40);
      expect(body.lastRestart.dominantPhase).toBe('M2-ready');
      expect(body.lastRestart.at).toBe('2026-08-03T12:00:00Z');
    });

    it('omits lastRestart without 500 when metrics file is missing (issue #1973)', async () => {
      const kookrDir = join(root, '.kookr-empty');
      await mkdir(kookrDir, { recursive: true });
      // no last-restart-metrics.json
      const app = makeApp(mainDir, 4800, undefined, undefined, kookrDir);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.lastRestart).toBeUndefined();
    });

    it('omits lastRestart without 500 when metrics file is corrupt (issue #1973)', async () => {
      const kookrDir = join(root, '.kookr-bad');
      await mkdir(kookrDir, { recursive: true });
      await writeFile(join(kookrDir, 'last-restart-metrics.json'), 'not-json{');
      const app = makeApp(mainDir, 4800, undefined, undefined, kookrDir);
      const res = await app.request('/api/deploy/status');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.lastRestart).toBeUndefined();
    });
  });

  describe('POST /api/deploy/trigger', () => {
    it('prod-update script detaches kookr-prod to origin/main before build', () => {
      const script = readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8');
      expect(script).toContain('git switch --detach origin/main');
    });

    it('prod-update script links the selected env root .env into kookr-prod', () => {
      const script = readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8');
      expect(script).toContain('ln -sfn "${ENV_ROOT_DIR}/.env" "${PROD_DIR}/.env"');
    });

    it('prod-update discards tracked local changes in the production worktree before switching', async () => {
      const origin = join(root, 'origin.git');
      const dev = join(root, 'dev');
      const bin = join(root, 'bin');
      await mkdir(origin);
      await mkdir(join(mainDir, 'scripts'), { recursive: true });
      await mkdir(bin, { recursive: true });
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: origin, env: cleanEnv });
      execFileSync('git', ['clone', origin, prodDir], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodDir, env: cleanEnv });
      await writeFile(join(prodDir, 'README.md'), 'clean\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: prodDir, env: cleanEnv });
      execFileSync('git', ['clone', origin, dev], { env: cleanEnv });
      execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dev, env: cleanEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dev, env: cleanEnv });
      await writeFile(join(dev, 'README.md'), 'updated\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: dev, env: cleanEnv });
      execFileSync('git', ['commit', '-m', 'update readme'], { cwd: dev, env: cleanEnv });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: dev, env: cleanEnv });
      await writeFile(join(prodDir, 'README.md'), 'dirty\n', 'utf8');
      await writeFile(
        join(mainDir, 'scripts', 'prod-update.sh'),
        readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf8'),
        'utf8',
      );
      await writeFile(join(mainDir, 'scripts', 'prod-restart.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(mainDir, 'scripts', 'prod-update.sh'), 0o755);
      await chmod(join(mainDir, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(bin, 'pnpm'), 0o755);

      const output = execFileSync('bash', [join(mainDir, 'scripts', 'prod-update.sh')], {
        cwd: mainDir,
        env: {
          ...cleanEnv,
          KOOKR_PROD_DIR: prodDir,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      expect(output).toContain('HEAD is now at');
      expect(readFileSync(join(prodDir, 'README.md'), 'utf8')).toBe('updated\n');
      expect(execFileSync('git', ['status', '--short', '--untracked-files=no'], {
        cwd: prodDir,
        env: cleanEnv,
        encoding: 'utf-8',
      })).toBe('');
    });

    it('prod-update keeps the prod .env symlink pointed at the sibling main checkout when run from kookr-prod', async () => {
      const main = join(root, 'kookr');
      const prod = join(root, 'kookr-prod');
      const bin = join(root, 'bin');
      await mkdir(join(main), { recursive: true });
      await mkdir(join(prod, 'scripts'), { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(join(main, '.env'), 'KOOKR_RELAY_ADMIN_TOKEN=main-token\n', 'utf8');
      await writeFile(
        join(prod, 'scripts', 'prod-update.sh'),
        readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8'),
        'utf8',
      );
      await writeFile(join(prod, 'scripts', 'prod-restart.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'git'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(prod, 'scripts', 'prod-update.sh'), 0o755);
      await chmod(join(prod, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(bin, 'git'), 0o755);
      await chmod(join(bin, 'pnpm'), 0o755);

      execFileSync('bash', [join(prod, 'scripts', 'prod-update.sh')], {
        cwd: prod,
        env: {
          ...cleanEnv,
          KOOKR_ENV_ROOT_DIR: undefined,
          KOOKR_PROD_DIR: prod,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      });

      await expect(readlink(join(prod, '.env'))).resolves.toBe(join(main, '.env'));
    });

    it('prod-update honors an explicit env root override for the production .env symlink', async () => {
      const prod = join(root, 'kookr-prod');
      const overrideRoot = join(root, 'config-root');
      const bin = join(root, 'bin');
      await mkdir(join(prod, 'scripts'), { recursive: true });
      await mkdir(overrideRoot, { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(join(overrideRoot, '.env'), 'KOOKR_RELAY_ADMIN_TOKEN=override-token\n', 'utf8');
      await writeFile(
        join(prod, 'scripts', 'prod-update.sh'),
        readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8'),
        'utf8',
      );
      await writeFile(join(prod, 'scripts', 'prod-restart.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'git'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(prod, 'scripts', 'prod-update.sh'), 0o755);
      await chmod(join(prod, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(bin, 'git'), 0o755);
      await chmod(join(bin, 'pnpm'), 0o755);

      execFileSync('bash', [join(prod, 'scripts', 'prod-update.sh')], {
        cwd: prod,
        env: {
          ...cleanEnv,
          KOOKR_ENV_ROOT_DIR: overrideRoot,
          KOOKR_PROD_DIR: prod,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      });

      await expect(readlink(join(prod, '.env'))).resolves.toBe(join(overrideRoot, '.env'));
    });

    it('prod:setup mirrors the production .env symlink step', () => {
      const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as {
        scripts: Record<string, string>;
      };
      expect(pkg.scripts['prod:setup']).toContain('ln -sfn "$(pwd)/.env" ../kookr-prod/.env');
    });

    it('prod:restart prefers the deployed prod checkout restart script with fallback to caller (#4556)', () => {
      const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as {
        scripts: Record<string, string>;
      };
      expect(pkg.scripts['prod:restart']).toContain('if [ -f scripts/prod-restart.sh ]; then bash scripts/prod-restart.sh; else bash "$ROOT_DIR/scripts/prod-restart.sh"; fi');
    });

    it('prod-update executes prod-restart.sh from the deployed prod checkout when present (#4556)', async () => {
      const prod = join(root, 'kookr-prod-prefer');
      const caller = join(root, 'kookr-caller-prefer');
      const bin = join(root, 'bin-prefer');
      const marker = join(root, 'restart-source.txt');
      await mkdir(join(prod, 'scripts'), { recursive: true });
      await mkdir(join(caller, 'scripts'), { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(
        join(caller, 'scripts', 'prod-update.sh'),
        readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8'),
        'utf8',
      );
      await writeFile(join(caller, 'scripts', 'prod-restart.sh'), `#!/usr/bin/env bash\necho caller > "${marker}"\n`, 'utf8');
      await writeFile(join(prod, 'scripts', 'prod-restart.sh'), `#!/usr/bin/env bash\necho prod > "${marker}"\n`, 'utf8');
      await writeFile(join(bin, 'git'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(caller, 'scripts', 'prod-update.sh'), 0o755);
      await chmod(join(caller, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(prod, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(bin, 'git'), 0o755);
      await chmod(join(bin, 'pnpm'), 0o755);

      execFileSync('bash', [join(caller, 'scripts', 'prod-update.sh')], {
        cwd: caller,
        env: {
          ...cleanEnv,
          KOOKR_PROD_DIR: prod,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(readFileSync(marker, 'utf8').trim()).toBe('prod');
    });

    it('prod-update falls back to caller prod-restart.sh when absent in prod checkout (#4556)', async () => {
      const prod = join(root, 'kookr-prod-fallback');
      const caller = join(root, 'kookr-caller-fallback');
      const bin = join(root, 'bin-fallback');
      const marker = join(root, 'restart-fallback.txt');
      await mkdir(prod, { recursive: true });
      await mkdir(join(caller, 'scripts'), { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(
        join(caller, 'scripts', 'prod-update.sh'),
        readFileSync(join(process.cwd(), 'scripts', 'prod-update.sh'), 'utf-8'),
        'utf8',
      );
      await writeFile(join(caller, 'scripts', 'prod-restart.sh'), `#!/usr/bin/env bash\necho caller > "${marker}"\n`, 'utf8');
      await writeFile(join(bin, 'git'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(caller, 'scripts', 'prod-update.sh'), 0o755);
      await chmod(join(caller, 'scripts', 'prod-restart.sh'), 0o755);
      await chmod(join(bin, 'git'), 0o755);
      await chmod(join(bin, 'pnpm'), 0o755);

      execFileSync('bash', [join(caller, 'scripts', 'prod-update.sh')], {
        cwd: caller,
        env: {
          ...cleanEnv,
          KOOKR_PROD_DIR: prod,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(readFileSync(marker, 'utf8').trim()).toBe('caller');
    });

    it('install-hooks publishes pre-pr-review from the toolkit plugin tree', () => {
      const output = execFileSync('bash', ['scripts/install-hooks.sh', '--print-global-assets'], {
        cwd: process.cwd(),
        env: cleanEnv,
        encoding: 'utf-8',
      });
      expect(output).toContain('plugin/skills/pre-pr-review\t.claude/skills/pre-pr-review');
      expect(output).not.toContain('.claude/skills/pre-pr-review\t.claude/skills/pre-pr-review');
    });

    it('returns 400 when prod dir does not exist', async () => {
      const app = makeApp(mainDir);
      const res = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(res.status).toBe(400);
    });

    it('refuses to start, and announces nothing, when the update script is missing', async () => {
      // The server was started from a directory that is not the Kookr checkout
      // (a linked `kookr` run from $HOME): the prod tree exists, the script does not.
      await mkdir(prodDir, { recursive: true });
      const messages: ServerMessage[] = [];
      const app = new Hono();
      registerDeployRoutes(app, {
        serverCwd: mainDir,
        serverPort: 4800,
        broadcastToAll: (msg) => { messages.push(msg); },
      } satisfies DeployRouteDeps);

      const res = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toContain(join(mainDir, 'scripts', 'prod-update.sh'));
      expect(messages).toEqual([]);

      // Not stuck "deploying": once the script is there, the next trigger starts.
      await writeProdUpdateFixture(mainDir);
      const retry = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(retry.status).toBe(200);
    });

    it('returns 409 when already deploying', async () => {
      await mkdir(prodDir, { recursive: true });
      // Outlives both requests, so the first deploy is still in flight for the second.
      await writeProdUpdateFixture(mainDir, 'sleep 2');
      const app = makeApp(mainDir);

      const res1 = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.status).toBe('deploying');

      const res2 = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(res2.status).toBe(409);
    });

    it('two triggers sent at the same moment start one deploy', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeProdUpdateFixture(mainDir, 'sleep 2');
      const messages: ServerMessage[] = [];
      const app = new Hono();
      registerDeployRoutes(app, {
        serverCwd: mainDir,
        serverPort: 4800,
        broadcastToAll: (msg) => { messages.push(msg); },
      } satisfies DeployRouteDeps);

      const responses = await Promise.all([
        app.request('/api/deploy/trigger', { method: 'POST' }),
        app.request('/api/deploy/trigger', { method: 'POST' }),
      ]);

      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(messages).toHaveLength(1);
    });

    it('broadcasts deployLifecycle starting on successful trigger (issue #1980)', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeProdUpdateFixture(mainDir);
      const events: string[] = [];
      const messages: ServerMessage[] = [];
      const app = new Hono();
      registerDeployRoutes(app, {
        serverCwd: mainDir,
        serverPort: 4800,
        broadcastToAll: (msg) => {
          events.push('broadcast');
          messages.push(msg);
        },
      } satisfies DeployRouteDeps);

      const res = await app.request('/api/deploy/trigger', { method: 'POST' });
      events.push('http-response');
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string };
      expect(body.status).toBe('deploying');
      // Broadcast lands before the HTTP response returns (still-connected window).
      // Handler code places it before spawn as well (see deploy-routes.ts).
      expect(events).toEqual(['broadcast', 'http-response']);
      expect(messages).toEqual([{ type: 'deployLifecycle', phase: 'starting' }]);
    });

    it('survives an async spawn error and releases the in-flight flag (issue #4357)', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeProdUpdateFixture(mainDir);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      // An empty PATH makes spawn('bash') fail asynchronously with ENOENT.
      vi.stubEnv('PATH', '');
      try {
        const app = makeApp(mainDir);
        const res1 = await app.request('/api/deploy/trigger', { method: 'POST' });
        expect(res1.status).toBe(200);
        await vi.waitFor(() => {
          expect(errSpy.mock.calls.some((c) => String(c[0]).includes('spawn failed'))).toBe(true);
        });
        // Without the 'error' listener the process would crash; with it, the
        // deploying flag is released so a retry is not stuck on 409.
        const res2 = await app.request('/api/deploy/trigger', { method: 'POST' });
        expect(res2.status).toBe(200);
        await vi.waitFor(() => {
          expect(errSpy.mock.calls.filter((c) => String(c[0]).includes('spawn failed'))).toHaveLength(2);
        });
      } finally {
        vi.unstubAllEnvs();
        errSpy.mockRestore();
      }
    });

    it('does not broadcast deployLifecycle when the prod dir is missing', async () => {
      const messages: ServerMessage[] = [];
      const app = new Hono();
      registerDeployRoutes(app, {
        serverCwd: mainDir,
        serverPort: 4800,
        broadcastToAll: (msg) => {
          messages.push(msg);
        },
      } satisfies DeployRouteDeps);

      const res = await app.request('/api/deploy/trigger', { method: 'POST' });
      expect(res.status).toBe(400);
      expect(messages).toEqual([]);
    });
  });

  describe('POST /api/deploy/toolkit-refresh', () => {
    it('refreshes stale toolkit links through the install-hooks script', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeInstallHooksFixture(prodDir);
      const hookHome = join(root, 'home');
      const oldRoot = join(root, 'old');
      await mkdir(join(oldRoot, 'hooks'), { recursive: true });
      await mkdir(join(hookHome, '.claude', 'hooks'), { recursive: true });
      await symlink(join(oldRoot, 'hooks', 'pr-workflow-gate.sh'), join(hookHome, '.claude', 'hooks', 'pr-workflow-gate.sh'));
      const app = makeApp(mainDir, 4800, hookHome);

      const res = await app.request('/api/deploy/toolkit-refresh', { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('refreshed');
      expect(body.toolkit.stale).toBe(false);
    });

    it('refuses to clobber non-symlink hook files and returns current status', async () => {
      await mkdir(prodDir, { recursive: true });
      await writeInstallHooksFixture(prodDir);
      const hookHome = join(root, 'home');
      await mkdir(join(hookHome, '.claude', 'hooks'), { recursive: true });
      await writeFile(join(hookHome, '.claude', 'hooks', 'pr-workflow-gate.sh'), 'custom');
      const app = makeApp(mainDir, 4800, hookHome);

      const res = await app.request('/api/deploy/toolkit-refresh', { method: 'POST' });
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toContain('Refusing to overwrite non-symlink');
      expect(body.toolkit.stale).toBe(true);
    });
  });
  describe('resolveProdDir', () => {
    function makeEntry(path: string): WorktreeEntry {
      return { path, branch: null, head: 'abc', isDetached: false, isPrunable: false, isBare: false, isMain: false };
    }

    it('falls back to legacy sibling path when no registry is provided', () => {
      const dir = resolveProdDir({ serverCwd: '/home/me/git/kookr' });
      expect(dir).toBe('/home/me/git/kookr-prod');
    });

    it('returns the server cwd when its basename matches the legacy convention', () => {
      const dir = resolveProdDir({ serverCwd: '/home/me/git/kookr-prod' });
      expect(dir).toBe('/home/me/git/kookr-prod');
    });

    it('returns the path of the unique worktree carrying the marker', async () => {
      const prodWt = join(root, 'kookr-runtime');
      await mkdir(prodWt, { recursive: true });
      await writeFile(join(prodWt, '.kookr-protected'), 'production runtime\n');
      const otherWt = join(root, 'kookr-feature');
      await mkdir(otherWt, { recursive: true });

      const dir = resolveProdDir({
        serverCwd: mainDir,
        worktreeRegistry: { all: () => [makeEntry(mainDir), makeEntry(prodWt), makeEntry(otherWt)] },
      });
      expect(dir).toBe(prodWt);
    });

    it('throws when multiple worktrees carry the marker', async () => {
      const wt1 = join(root, 'kookr-prod');
      const wt2 = join(root, 'kookr-runtime');
      await mkdir(wt1, { recursive: true });
      await mkdir(wt2, { recursive: true });
      await writeFile(join(wt1, '.kookr-protected'), 'production runtime\n');
      await writeFile(join(wt2, '.kookr-protected'), 'production runtime\n');

      expect(() =>
        resolveProdDir({
          serverCwd: mainDir,
          worktreeRegistry: { all: () => [makeEntry(wt1), makeEntry(wt2)] },
        }),
      ).toThrow(/multiple .kookr-protected worktrees/);
    });

    it('falls back to legacy resolver when registry has no markers', () => {
      const dir = resolveProdDir({
        serverCwd: mainDir,
        worktreeRegistry: { all: () => [makeEntry(mainDir)] },
      });
      expect(dir).toBe(join(root, 'kookr-prod'));
    });
  });
});
