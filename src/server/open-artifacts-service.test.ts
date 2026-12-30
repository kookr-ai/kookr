import { describe, expect, it, vi } from 'vitest';
import {
  OpenArtifactsBusyError,
  OpenArtifactsCommandError,
  OpenArtifactsService,
  OpenArtifactsValidationError,
  isNodeVersionSupported,
  parseAgentsListOutput,
  parseDaemonStatusOutput,
  parseOpenArtifactsActionRequest,
} from './open-artifacts-service.js';

function fakeAgentsListJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: '0.38.1',
    node: { path: '/usr/bin/node', version: '24.11.1', ok: true },
    apps: [
      {
        id: 'antigravity',
        title: 'Antigravity',
        app: { found: true, by: 'config', cli: null },
        plugin: { state: 'current', version: '0.38.1', path: '/home/u/.gemini/config/plugins/open-artifacts' },
        notes: [],
      },
      {
        id: 'claude-code',
        title: 'Claude Code',
        app: { found: true, by: 'cli', cli: '/home/u/.local/bin/claude' },
        plugin: { state: 'absent', version: null, path: null },
        notes: [],
      },
      {
        id: 'opencode',
        title: 'OpenCode',
        app: { found: true, by: 'cli', cli: '/home/u/.opencode/bin/opencode' },
        plugin: { state: 'absent', version: null, path: null },
        notes: [{ code: 'opencode-needs-v2', args: { version: '1.19.6' } }],
      },
      {
        id: 'copilot',
        title: 'GitHub Copilot',
        app: { found: true, by: 'config', cli: null },
        plugin: { state: 'absent', version: null, path: null },
        notes: [{ code: 'cli-not-found', args: { program: 'copilot' } }],
      },
    ],
    skills: [
      {
        path: '/home/u/.agents/skills/open-artifacts',
        display: '~/.agents/skills/open-artifacts',
        scope: 'global',
        version: '0.38.1',
      },
    ],
    ...overrides,
  });
}

describe('isNodeVersionSupported', () => {
  it('accepts >= 22.18.0 and rejects older versions', () => {
    expect(isNodeVersionSupported('22.18.0')).toBe(true);
    expect(isNodeVersionSupported('v24.11.1')).toBe(true);
    expect(isNodeVersionSupported('22.17.9')).toBe(false);
    expect(isNodeVersionSupported('20.19.0')).toBe(false);
    expect(isNodeVersionSupported('not-a-version')).toBe(false);
  });
});

describe('parseAgentsListOutput', () => {
  it('parses harnesses, OpenCode 1.x note, and global shared skill', () => {
    const parsed = parseAgentsListOutput(fakeAgentsListJson());
    expect(parsed).not.toBeNull();
    expect(parsed!.version).toBe('0.38.1');
    expect(parsed!.sharedSkillInstalled).toBe(true);
    expect(parsed!.sharedSkillVersion).toBe('0.38.1');
    expect(parsed!.harnesses.find((h) => h.id === 'antigravity')?.installable).toBe(true);
    expect(parsed!.harnesses.find((h) => h.id === 'claude-code')?.pluginState).toBe('absent');
    const opencode = parsed!.harnesses.find((h) => h.id === 'opencode');
    expect(opencode?.installable).toBe(false);
    expect(opencode?.note).toContain('OpenCode 1.19.6');
  });

  it('returns null for invalid JSON', () => {
    expect(parseAgentsListOutput('{not json')).toBeNull();
  });

  it('marks non-antigravity harnesses detected only by config as not installable', () => {
    const parsed = parseAgentsListOutput(
      JSON.stringify({
        version: '0.38.1',
        apps: [
          {
            id: 'codex',
            title: 'Codex',
            app: { found: true, by: 'config', cli: null },
            plugin: { state: 'absent', version: null, path: null },
            notes: [],
          },
        ],
        skills: [],
      }),
    );
    expect(parsed?.harnesses[0]?.installable).toBe(false);
  });

  it('emits update commands instead of install commands for an outdated Claude Code plugin', () => {
    const parsed = parseAgentsListOutput(
      JSON.stringify({
        version: '0.38.1',
        apps: [
          {
            id: 'claude-code',
            title: 'Claude Code',
            app: { found: true, by: 'cli', cli: '/home/u/.local/bin/claude' },
            plugin: { state: 'outdated', version: '0.30.0', path: '/p' },
            notes: [],
          },
        ],
        skills: [],
      }),
    );
    expect(parsed?.harnesses[0]?.manualCommands).toEqual([
      'claude plugin marketplace update open-artifacts',
      'claude plugin update open-artifacts@open-artifacts',
    ]);
  });
});

describe('parseDaemonStatusOutput', () => {
  it('flags port conflict on Kookr reserved ports 4800 and 4801', () => {
    expect(
      parseDaemonStatusOutput(JSON.stringify({ running: true, port: 4801, url: 'http://127.0.0.1:4801' }), null)
        .portConflictWithKookr,
    ).toBe(true);
    expect(
      parseDaemonStatusOutput(JSON.stringify({ running: false }), 4800).portConflictWithKookr,
    ).toBe(true);
    expect(
      parseDaemonStatusOutput(JSON.stringify({ running: true, port: 4820, url: 'http://127.0.0.1:4820' }), 4820)
        .portConflictWithKookr,
    ).toBe(false);
    expect(
      parseDaemonStatusOutput(JSON.stringify({ running: true, port: 4820, url: 'javascript:alert(1)' }), 4820)
        .url,
    ).toBeNull();
  });
});

describe('parseOpenArtifactsActionRequest', () => {
  it('accepts valid actions and rejects invalid harness or reserved ports', () => {
    expect(parseOpenArtifactsActionRequest({ action: 'install-cli' })).toEqual({ action: 'install-cli' });
    expect(parseOpenArtifactsActionRequest({ action: 'install-harness', harness: 'antigravity' })).toEqual({
      action: 'install-harness',
      harness: 'antigravity',
    });
    expect(parseOpenArtifactsActionRequest({ action: 'configure-port' })).toEqual({
      action: 'configure-port',
      port: 4820,
    });
    expect(() =>
      parseOpenArtifactsActionRequest({ action: 'install-harness', harness: 'evil; rm -rf /' }),
    ).toThrow(OpenArtifactsValidationError);
    expect(() => parseOpenArtifactsActionRequest({ action: 'configure-port', port: 4800 })).toThrow(
      OpenArtifactsValidationError,
    );
    expect(() => parseOpenArtifactsActionRequest({ action: 'configure-port', port: 80 })).toThrow(
      OpenArtifactsValidationError,
    );
    expect(() => parseOpenArtifactsActionRequest({ action: 'bogus' })).toThrow(
      OpenArtifactsValidationError,
    );
  });
});

describe('OpenArtifactsService', () => {
  it('detects installed CLI, daemon port conflict, and harness summary', async () => {
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
      if (cmd === 'which') return { stdout: '/usr/local/bin/open-artifacts\n', stderr: '' };
      if (cmd === 'open-artifacts' && args[0] === 'agents') return { stdout: fakeAgentsListJson(), stderr: '' };
      if (cmd === 'open-artifacts' && args[0] === 'daemon') {
        return {
          stdout: JSON.stringify({ running: true, url: 'http://127.0.0.1:4801', port: 4801, version: '0.38.1' }),
          stderr: '',
        };
      }
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      exists: () => false,
    });

    const status = await svc.detectStatus();
    expect(status.cliInstalled).toBe(true);
    expect(status.cliVersion).toBe('0.38.1');
    expect(status.cliPath).toBe('/usr/local/bin/open-artifacts');
    expect(status.daemon.portConflictWithKookr).toBe(true);
    expect(status.summary.installedCount).toBe(1);
    expect(status.summary.totalDetectedInstallable).toBe(2);
    expect(status.summary.ready).toBe(false); // port conflict
  });

  it('falls back to probing harness binaries when open-artifacts CLI is absent', async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === 'open-artifacts') throw new Error('ENOENT');
      if (cmd === 'agy') return { stdout: '1.6.4\n', stderr: '' };
      if (cmd === 'claude') return { stdout: '2.1.0\n', stderr: '' };
      throw new Error('not found');
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      exists: () => false,
    });

    const status = await svc.detectStatus();
    expect(status.cliInstalled).toBe(false);
    expect(status.summary.ready).toBe(false);
    expect(status.harnesses.find((h) => h.id === 'antigravity')?.detected).toBe(true);
    expect(status.harnesses.find((h) => h.id === 'claude-code')?.detected).toBe(true);
    expect(status.harnesses.find((h) => h.id === 'codex')?.detected).toBe(false);
  });

  it('runs exact execFile args for install-cli and install-harness (no shell)', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      exists: () => false,
    });

    await svc.runAction({ action: 'install-cli' });
    expect(calls[0]).toEqual({ cmd: 'npm', args: ['install', '-g', '@openartifactsai/cli'] });

    const pluginCalls = () => calls.filter((c) => c.args[0] === 'plugin');
    calls.length = 0;
    await svc.runAction({ action: 'install-harness', harness: 'antigravity' });
    expect(pluginCalls()).toEqual([{
      cmd: 'agy',
      args: ['plugin', 'install', 'https://github.com/openartifactsai/open-artifacts-agy'],
    }]);

    calls.length = 0;
    await svc.runAction({ action: 'install-harness', harness: 'claude-code' });
    expect(pluginCalls()).toEqual([
      { cmd: 'claude', args: ['plugin', 'marketplace', 'add', 'openartifactsai/open-artifacts-claude-code'] },
      { cmd: 'claude', args: ['plugin', 'install', 'open-artifacts@open-artifacts'] },
    ]);
  });

  describe('install-harness on an outdated plugin', () => {
    function outdated(options: { harness?: 'claude-code' | 'codex'; afterState?: string; updateWorks?: boolean; failingStep?: 'marketplace' | 'update' }) {
      const harness = options.harness ?? 'claude-code';
      const calls: string[] = [];
      let state = 'outdated';
      const exec = vi.fn(async (cmd: string, args: string[]) => {
        if (args[0] === 'plugin') {
          calls.push([cmd, ...args].join(' '));
          if (args[1] === options.failingStep) throw new Error('network down');
          if (options.afterState !== undefined) state = options.afterState;
          else if (args[1] === 'update' && options.updateWorks) state = 'current';
        }
        if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
        if (cmd === 'open-artifacts' && args[0] === 'agents') {
          return {
            stdout: fakeAgentsListJson({
              apps: [{
                id: harness,
                title: harness,
                app: { found: true, by: 'cli', cli: `/home/u/.local/bin/${harness}` },
                plugin: { state, version: '0.30.0', path: '/p' },
                notes: [],
              }],
            }),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      });
      const svc = new OpenArtifactsService({ exec, homeDir: '/home/u', nodeVersion: '24.11.1', exists: () => false });
      return { calls, run: () => svc.runAction({ action: 'install-harness', harness }) };
    }

    it('updates the Claude Code plugin instead of installing it again', async () => {
      const { calls, run } = outdated({ updateWorks: true });
      const res = await run();
      expect(calls).toEqual([
        'claude plugin marketplace update open-artifacts',
        'claude plugin update open-artifacts@open-artifacts',
      ]);
      expect(res.status).toBe('ok');
      expect(res.message).toBe('Updated Open Artifacts plugin for Claude Code.');
    });

    it.each(['claude-code', 'codex'] as const)('warns instead of claiming success when the %s plugin is still outdated afterwards', async (harness) => {
      const res = await outdated({ harness }).run();
      expect(res.status).toBe('warn');
      expect(res.message).toContain('still an older version');
    });

    it.each(['unknown', 'absent'] as const)('warns when post-update verification returns %s', async (afterState) => {
      const res = await outdated({ afterState }).run();
      expect(res.status).toBe('warn');
      expect(res.message).toBe('Could not verify whether the Open Artifacts plugin for Claude Code updated. Check manually.');
      expect(res.manualCommands).toEqual([
        'claude plugin marketplace update open-artifacts',
        'claude plugin update open-artifacts@open-artifacts',
      ]);
    });

    it.each(['marketplace', 'update'] as const)('offers the update commands, not the install ones, when the %s step fails', async (failingStep) => {
      const err = await outdated({ failingStep }).run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenArtifactsCommandError);
      expect((err as OpenArtifactsCommandError).manualCommands).toEqual([
        'claude plugin marketplace update open-artifacts',
        'claude plugin update open-artifacts@open-artifacts',
      ]);
    });
  });

  it('returns blocked status with manual commands when Open Artifacts enforces agentAccess: protected', async () => {
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'open-artifacts' && args[0] === 'config') {
        const err = new Error('exit 1') as Error & { stderr: string };
        err.stderr = 'This requires Full access in Settings → Access & limits → Agent permissions.';
        throw err;
      }
      if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      env: { ANTIGRAVITY_AGENT: '1' },
      exists: () => false,
    });

    const res = await svc.runAction({ action: 'configure-port', port: 4820 });
    expect(res.status).toBe('blocked');
    expect(res.manualCommands).toEqual([
      'open-artifacts config set serverPort 4820',
      'open-artifacts daemon restart',
    ]);
    // Confirm the agent identity marker was NOT stripped when invoking open-artifacts.
    const configCall = exec.mock.calls.find(([c, a]) => c === 'open-artifacts' && a[0] === 'config');
    expect(configCall?.[2]?.env?.ANTIGRAVITY_AGENT).toBe('1');
  });

  it('pulls updates when hermes plugin dir already exists and restarts daemon on configure-port', async () => {
    const calls: Array<{ cmd: string; args: string[]; timeoutMs?: number }> = [];
    const exec = vi.fn(async (cmd: string, args: string[], opts?: { timeoutMs?: number }) => {
      calls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
      if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
      if (cmd === 'open-artifacts' && args[0] === 'daemon' && args[1] === 'status') {
        return {
          stdout: JSON.stringify({ running: true, port: 4801, url: 'http://127.0.0.1:4801' }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      exists: (p) => p === '/home/u/.hermes/plugins/open-artifacts',
    });

    await svc.runAction({ action: 'install-harness', harness: 'hermes' });
    expect(calls.find((c) => c.cmd === 'git')).toMatchObject({
      cmd: 'git',
      args: ['-C', '/home/u/.hermes/plugins/open-artifacts', 'pull', '--ff-only'],
    });

    calls.length = 0;
    const portRes = await svc.runAction({ action: 'configure-port', port: 4820 });
    expect(portRes.status).toBe('ok');
    const restartCall = calls.find((c) => c.cmd === 'open-artifacts' && c.args[1] === 'restart');
    expect(restartCall?.timeoutMs).toBe(30_000);
  });

  it('stages shared skill replacement safely and removes temp dir', async () => {
    const removePath = vi.fn(async () => {});
    const copyDir = vi.fn(async () => {});
    const renamePath = vi.fn(async () => {});
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git') return { stdout: '', stderr: '' };
      if (cmd === 'open-artifacts' && args[0] === '--version') return { stdout: '0.38.1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      makeTempDir: async () => '/tmp/oa-test-123',
      exists: (p) => p === '/tmp/oa-test-123/skills/open-artifacts' || p === '/home/u/.agents/skills/open-artifacts',
      copyDir,
      renamePath,
      removePath,
    });

    const res = await svc.runAction({ action: 'install-shared-skill' });
    expect(res.status).toBe('ok');
    expect(copyDir).toHaveBeenCalledTimes(1);
    const stagedDest = copyDir.mock.calls[0]?.[1];
    expect(String(stagedDest)).toMatch(/^\/home\/u\/\.agents\/skills\/open-artifacts\.tmp-/);
    expect(renamePath).toHaveBeenCalledTimes(2);
    expect(removePath).toHaveBeenCalledWith('/tmp/oa-test-123');
  });

  it('rejects concurrent actions with OpenArtifactsBusyError and wraps command errors', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === 'npm') {
        await gate;
        throw new Error('network down');
      }
      return { stdout: '', stderr: '' };
    });

    const svc = new OpenArtifactsService({
      exec,
      homeDir: '/home/u',
      nodeVersion: '24.11.1',
      exists: () => false,
    });

    const first = svc.runAction({ action: 'install-cli' });
    await expect(svc.runAction({ action: 'install-cli' })).rejects.toThrow(OpenArtifactsBusyError);
    release();
    await expect(first).rejects.toThrow(OpenArtifactsCommandError);
  });
});
