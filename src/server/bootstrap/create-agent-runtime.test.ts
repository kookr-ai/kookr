import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeTerminalBackend } from '../../adapters/fake-terminal-backend.js';
import type { GrokInstalledState } from '../../adapters/grok-build-preflight.js';
import { TaskStore } from '../../core/tasks.js';
import { emptyClaudeAccountRegistry, saveClaudeAccounts, withAccount, withDefaultAccount } from '../../core/claude-accounts.js';
import { AGY_VERSION_PROBE_TIMEOUT_MS } from '../../adapters/agy-cli-adapter.js';
import { PREFLIGHT_RETRY_TIMEOUT_SCALE } from '../../adapters/probe-agent-binary.js';
import { AgentAvailabilityService } from '../agent-availability.js';
import { createAgentRuntime, resolveAdvisorModel, DEFAULT_ADVISOR_MODEL, type AgentRuntimeDeps } from './create-agent-runtime.js';

/**
 * Registration policy for the GA Grok Build adapter: registered exactly when
 * its binary preflight passes. Registration is what feeds the frontend picker
 * and the round-robin rotation, so an absent binary must keep grok-build out
 * of both (a registered-but-absent grok would wedge the rotation on a
 * guaranteed-failing slot) — without crashing startup. An explicitly
 * configured KOOKR_GROK_BIN that is unreachable stays fail-loud, matching
 * runAdapterPreflights' env-misconfig policy.
 */

function grokTestedState(): GrokInstalledState {
  return {
    kind: 'ok',
    version: '0.2.101',
    buildId: '5bc4b5dfad',
    identity: {
      configured: 'grok',
      launcherPath: '/fake/.grok/bin/grok',
      canonicalPath: '/fake/.grok/bin/grok-0.2.101',
      sha256: '2556299cded37f81e54c02420cfa7f1a2df9feab72a445869a0f5596e143b333',
      sizeBytes: 161789992,
      mode: 0o755,
      uid: 1000,
      gid: 1000,
    },
    qualification: {
      status: 'tested',
      reason: 'matches tested build',
      evidenceBuildId: '0.2.101 (5bc4b5dfad)',
    },
  };
}

describe('createAgentRuntime — grok-build registration policy', () => {
  let settingsDir: string;
  let logger: { log: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    settingsDir = mkdtempSync(join(tmpdir(), 'agent-runtime-test-'));
    logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });

  function baseDeps(overrides: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps {
    return {
      terminalBackend: new FakeTerminalBackend(),
      taskStore: new TaskStore(),
      hooksDir: settingsDir,
      settingsDir,
      serverPort: 0,
      // Fast, always-present stand-ins so the claude/codex preflight probes
      // never spawn a real agent binary (or time out) inside a unit test.
      agentBin: '/bin/echo',
      codexBin: '/bin/echo',
      // Hermetic codex probe (issue #2001): without this, a real PATH probe can
      // pass on /bin/echo while the sibling host check fails closed fatally.
      codexProbeExec: async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }),
      // Hermetic opencode probe: never spawn a real (or host-installed) opencode.
      opencodeEnv: {},
      opencodeProbeExec: async () => {
        throw Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' });
      },
      // Hermetic agy probe: never spawn host-installed agy inside grok-build tests.
      agyEnv: {},
      agyProbeExec: async () => {
        throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
      },
      preflightLogger: logger,
      preflightOnFatal: ((): never => {
        throw new Error('fatal preflight');
      }) as AgentRuntimeDeps['preflightOnFatal'],
      ...overrides,
    };
  }

  test('wires the Claude account registry into the claude-code adapter', async () => {
    const accountsFile = join(settingsDir, 'claude-accounts.json');
    saveClaudeAccounts(
      withDefaultAccount(withAccount(emptyClaudeAccountRegistry(), 'work', 'sk-ant-oat01-' + 'w'.repeat(40)), 'work'),
      accountsFile,
    );
    const deps = baseDeps({ claudeAccountsFile: accountsFile });
    const runtime = await createAgentRuntime(deps);
    const task = deps.taskStore.createTask('x', '/repo');
    // A real launch here would also pre-trust the cwd in the operator's
    // ~/.claude.json, so call the resolver the adapter launches with.
    const adapter = runtime.adapterRegistry.get('claude-code') as unknown as {
      resolveClaudeAccount?: (taskId: string) => { account: string; env: Record<string, string> };
    };
    const resolved = adapter.resolveClaudeAccount?.(task.id);
    expect(resolved?.account).toBe('work');
    expect(resolved?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-' + 'w'.repeat(40));
    expect(deps.taskStore.getTask(task.id)?.metadata?.claudeAccount).toBe('work');
  });

  test('registers grok-build when the binary preflight passes', async () => {
    const runtime = await createAgentRuntime(
      baseDeps({ grokEnv: {} as NodeJS.ProcessEnv, grokInstalledState: grokTestedState() }),
    );
    expect(runtime.adapterRegistry.getTypes()).toContain('grok-build');
    expect(runtime.agentPreflight['grok-build']?.status).toBe('ok');
  });

  test('registers all fake agents without requiring installed agent executables', async () => {
    const claudeProbeExec = vi.fn(async () => ({ stdout: 'claude 1.0.0\n', stderr: '' }));
    const codexProbeExec = vi.fn(async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }));
    const agyProbeExec = vi.fn(async () => ({ stdout: '1.5.23\n', stderr: '' }));
    const runtime = await createAgentRuntime(baseDeps({
      agentBin: '/missing/e2e-claude',
      codexBin: '/missing/e2e-codex',
      grokBin: '/missing/e2e-grok',
      agyBin: '/missing/e2e-agy',
      claudeProbeExec,
      codexProbeExec,
      agyProbeExec,
      grokEnv: {},
      grokInstalledState: grokTestedState(),
    }));

    expect(runtime.adapterRegistry.getTypes()).toEqual(['claude-code', 'codex-cli', 'grok-build', 'agy-cli']);
    expect(Object.values(runtime.agentPreflight).map((preflight) => preflight.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(claudeProbeExec).toHaveBeenCalledWith('/missing/e2e-claude', ['--version'], expect.any(Object));
    expect(codexProbeExec).toHaveBeenCalledWith('/missing/e2e-codex', ['--version'], expect.any(Object));
    expect(agyProbeExec).toHaveBeenCalledWith('/missing/e2e-agy', ['--version'], expect.any(Object));
  });

  test('opencode is opt-in: without KOOKR_OPENCODE_ENABLED=1 nothing is probed, registered or logged', async () => {
    const probe = vi.fn(async () => ({ stdout: '1.19.5\n', stderr: '' }));
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const runtime = await createAgentRuntime(baseDeps({
      grokEnv: {} as NodeJS.ProcessEnv,
      grokInstalledState: grokTestedState(),
      opencodeBin: '/fake/opencode',
      opencodeEnv: {},
      opencodeProbeExec: probe,
    }));
    expect(probe).not.toHaveBeenCalled();
    expect(runtime.openCodeAdapter).toBeUndefined();
    expect(runtime.adapterRegistry.getTypes()).not.toContain('opencode');
    expect(runtime.agentPreflight['opencode']).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('opencode'));
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });

  test('registers opencode when enabled and the pinned version is installed', async () => {
    const runtime = await createAgentRuntime(baseDeps({
      opencodeEnv: { KOOKR_OPENCODE_ENABLED: '1' },
      grokEnv: {} as NodeJS.ProcessEnv,
      grokInstalledState: grokTestedState(),
      opencodeBin: '/fake/opencode',
      opencodeProbeExec: async () => ({ stdout: '1.19.5\n', stderr: '' }),
    }));
    expect(runtime.adapterRegistry.getTypes()).toContain('opencode');
    expect(runtime.agentPreflight['opencode']?.status).toBe('ok');
  });

  test('skips opencode with a warning (never fatal) on a version mismatch, even when explicitly configured', async () => {
    const runtime = await createAgentRuntime(baseDeps({
      opencodeEnv: { KOOKR_OPENCODE_ENABLED: '1' },
      grokEnv: {} as NodeJS.ProcessEnv,
      grokInstalledState: grokTestedState(),
      opencodeBin: '/fake/opencode',
      opencodeProbeExec: async () => ({ stdout: '2.2.0\n', stderr: '' }),
    }));
    expect(runtime.adapterRegistry.getTypes()).not.toContain('opencode');
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('opencode is not registered'));
  });

  test('skips registration with a warning when the default grok binary is absent', async () => {
    const enoent = async () => {
      const e = new Error('spawn grok ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    };
    const runtime = await createAgentRuntime(
      baseDeps({ grokEnv: {} as NodeJS.ProcessEnv, grokProbeExec: enoent }),
    );
    expect(runtime.adapterRegistry.getTypes()).not.toContain('grok-build');
    expect(runtime.agentPreflight['grok-build']).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('grok-build is not registered'));
    // The adapter object still exists for diagnostics even when unregistered.
    expect(runtime.grokBuildAdapter).toBeDefined();
  });

  test('is fatal when KOOKR_GROK_BIN is explicitly configured but unreachable', async () => {
    const enoent = async () => {
      const e = new Error('spawn /missing/grok ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    };
    await expect(
      createAgentRuntime(
        baseDeps({
          grokEnv: { KOOKR_GROK_BIN: '/missing/grok' } as NodeJS.ProcessEnv,
          grokProbeExec: enoent,
        }),
      ),
    ).rejects.toThrow('fatal preflight');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('grok-build binary unreachable'));
  });
});

/**
 * Registration policy for codex-cli mirrors grok-build (issue #1893, #1699
 * WS1.1): registered exactly when its binary preflight passes. An absent codex
 * must stay out of the picker and round-robin (a registered-but-absent codex
 * would wedge the rotation on a guaranteed-failing slot) without crashing
 * startup; an explicitly configured KOOKR_CODEX_BIN that is unreachable stays
 * fail-loud.
 */
describe('createAgentRuntime — codex-cli registration policy', () => {
  let settingsDir: string;
  let logger: { log: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    settingsDir = mkdtempSync(join(tmpdir(), 'agent-runtime-test-'));
    logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });

  function baseDeps(overrides: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps {
    return {
      terminalBackend: new FakeTerminalBackend(),
      taskStore: new TaskStore(),
      hooksDir: settingsDir,
      settingsDir,
      serverPort: 0,
      // Present claude stand-in; grok stays deterministically absent (default
      // PATH, ENOENT probe) so these tests exercise only the codex policy.
      agentBin: '/bin/echo',
      grokEnv: {} as NodeJS.ProcessEnv,
      grokProbeExec: async () => {
        const e = new Error('spawn grok ENOENT') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      },
      agyEnv: {} as NodeJS.ProcessEnv,
      agyProbeExec: async () => {
        const e = new Error('spawn agy ENOENT') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      },
      preflightLogger: logger,
      preflightOnFatal: ((): never => {
        throw new Error('fatal preflight');
      }) as AgentRuntimeDeps['preflightOnFatal'],
      ...overrides,
    };
  }

  test('registers codex-cli when the binary preflight passes', async () => {
    // Hermetic ok-path: stub the probe so preflight passes without spawning a
    // real binary (mirrors the grok ok-test's grokInstalledState bypass).
    const runtime = await createAgentRuntime(
      baseDeps({
        codexBin: '/fake/codex',
        codexProbeExec: async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }),
      }),
    );
    expect(runtime.adapterRegistry.getTypes()).toContain('codex-cli');
    expect(runtime.agentPreflight['codex-cli']?.status).toBe('ok');
  });

  test('skips registration with a warning when the default codex binary is absent', async () => {
    const enoent = async () => {
      const e = new Error('spawn codex ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    };
    const runtime = await createAgentRuntime(
      // codexBin undefined → configuredVia 'default' → warn-and-skip.
      baseDeps({ codexBin: undefined, codexProbeExec: enoent }),
    );
    expect(runtime.adapterRegistry.getTypes()).not.toContain('codex-cli');
    expect(runtime.agentPreflight['codex-cli']).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('codex-cli is not registered'));
    // The adapter object still exists for diagnostics even when unregistered.
    expect(runtime.codexCliAdapter).toBeDefined();
  });

  test('is fatal when KOOKR_CODEX_BIN is explicitly configured but unreachable', async () => {
    const enoent = async () => {
      const e = new Error('spawn /missing/codex ENOENT') as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    };
    await expect(
      createAgentRuntime(baseDeps({ codexBin: '/missing/codex', codexProbeExec: enoent })),
    ).rejects.toThrow('fatal preflight');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('codex-cli binary unreachable'));
  });
});

describe('createAgentRuntime — hermes-fleet opt-in (jeanibarz/hermes-fleet#15)', () => {
  let settingsDir: string;
  let logger: { log: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    settingsDir = mkdtempSync(join(tmpdir(), 'agent-runtime-hermes-'));
    logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });

  function hermesDeps(overrides: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps {
    return {
      terminalBackend: new FakeTerminalBackend(),
      taskStore: new TaskStore(),
      hooksDir: settingsDir,
      settingsDir,
      serverPort: 0,
      agentBin: '/bin/echo',
      codexBin: '/bin/echo',
      codexProbeExec: async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }),
      agyEnv: {} as NodeJS.ProcessEnv,
      agyProbeExec: async () => {
        const e = new Error('spawn agy ENOENT') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      },
      preflightLogger: logger,
      preflightOnFatal: ((): never => {
        throw new Error('fatal preflight');
      }) as AgentRuntimeDeps['preflightOnFatal'],
      ...overrides,
    };
  }

  test('defaults off: runtime reports disabled and logs no opt-in line', async () => {
    const runtime = await createAgentRuntime(hermesDeps());
    expect(runtime.hermesFleetOptIn).toBe(false);
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('hermes-fleet: opt-in ENABLED'));
  });

  test('opted in: logs the opt-in but registers NO launch adapter (identity-only)', async () => {
    const runtime = await createAgentRuntime(hermesDeps({ hermesFleetOptIn: true }));
    expect(runtime.hermesFleetOptIn).toBe(true);
    // Identity-only: hermes-fleet must never enter the registry (and thus never
    // the agent picker or round-robin), even with the opt-in on.
    expect(runtime.adapterRegistry.getTypes()).not.toContain('hermes-fleet');
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('hermes-fleet: opt-in ENABLED'));
  });
});

describe('createAgentRuntime — agy-cli registration policy', () => {
  let settingsDir: string;
  let logger: { log: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    settingsDir = mkdtempSync(join(tmpdir(), 'agent-runtime-agy-'));
    logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });

  function agyDeps(overrides: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps {
    return {
      terminalBackend: new FakeTerminalBackend(),
      taskStore: new TaskStore(),
      hooksDir: settingsDir,
      settingsDir,
      serverPort: 0,
      agentBin: '/bin/echo',
      codexBin: '/bin/echo',
      codexProbeExec: async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }),
      grokEnv: {} as NodeJS.ProcessEnv,
      grokProbeExec: async () => {
        throw Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' });
      },
      opencodeEnv: {},
      opencodeProbeExec: async () => {
        throw Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' });
      },
      preflightLogger: logger,
      preflightOnFatal: ((): never => {
        throw new Error('fatal preflight');
      }) as AgentRuntimeDeps['preflightOnFatal'],
      ...overrides,
    };
  }

  test('registers agy-cli when preflight passes without probing twice', async () => {
    const agyProbeExec = vi.fn(async () => ({ stdout: '1.5.23\n', stderr: '' }));
    const runtime = await createAgentRuntime(
      agyDeps({
        agyBin: '/fake/agy',
        agyProbeExec,
      }),
    );
    expect(runtime.adapterRegistry.getTypes()).toContain('agy-cli');
    expect(runtime.agentPreflight['agy-cli']?.status).toBe('ok');
    expect(agyProbeExec).toHaveBeenCalledTimes(1);
  });

  test('skips registration with a warning when default agy binary is absent', async () => {
    const runtime = await createAgentRuntime(
      agyDeps({
        agyBin: undefined,
        agyEnv: {},
        agyProbeExec: async () => {
          throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    expect(runtime.adapterRegistry.getTypes()).not.toContain('agy-cli');
    expect(runtime.agentPreflight['agy-cli']).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('agy-cli is not registered'));
  });

  test('is fatal when KOOKR_AGY_BIN is explicitly set but unreachable', async () => {
    await expect(
      createAgentRuntime(
        agyDeps({
          agyBin: '/missing/agy',
          agyProbeExec: async () => {
            throw Object.assign(new Error('spawn /missing/agy ENOENT'), { code: 'ENOENT' });
          },
        }),
      ),
    ).rejects.toThrow('fatal preflight');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('agy-cli binary unreachable'));
  });

  // Regression: on a loaded host `agy --version` can exceed its 15 s budget at
  // boot. The startup probe failing used to keep agy-cli unregistered until a
  // server restart; it must now be registered as soon as a re-probe passes.
  describe('recovery after a failed startup probe', () => {
    const timeoutError = (): Error =>
      Object.assign(new Error('Command failed: agy --version'), { code: null, killed: true, signal: 'SIGTERM' });

    function fastAvailability(resolveOnPath: (bin: string) => Promise<string | null>): AgentAvailabilityService {
      return new AgentAvailabilityService({
        logger,
        retryDelaysMs: [5],
        missingBinaryPollMs: 5,
        resolveOnPath,
      });
    }

    test('first probe times out, a later re-probe succeeds: agy-cli gets registered without a restart', async () => {
      // The binary stays too slow until the test declares the host healthy.
      let hostBusy = true;
      const seen: Array<{ args: string; timeout: number }> = [];
      const agyProbeExec = vi.fn(async (_file: string, args: readonly string[], options: { timeout: number }) => {
        seen.push({ args: args.join(' '), timeout: options.timeout });
        if (hostBusy) throw timeoutError();
        return { stdout: '1.5.23\n', stderr: '' };
      });
      const agentAvailability = fastAvailability(async () => '/usr/local/bin/agy');
      const onAvailable = vi.fn();
      agentAvailability.onAvailable(onAvailable);

      const runtime = await createAgentRuntime(agyDeps({ agyBin: undefined, agyEnv: {}, agyProbeExec, agentAvailability }));
      expect(runtime.adapterRegistry.getTypes()).not.toContain('agy-cli');
      expect(runtime.agentAvailability.snapshot().find((e) => e.agentType === 'agy-cli')).toMatchObject({
        status: 'unavailable',
        cause: 'timeout',
        reason: expect.stringContaining('timed out'),
      });
      await vi.waitFor(() => expect(seen.length).toBeGreaterThan(2)); // background re-probes run

      hostBusy = false;
      await vi.waitFor(() => expect(runtime.adapterRegistry.getTypes()).toContain('agy-cli'));
      expect(onAvailable).toHaveBeenCalledWith(expect.objectContaining({ agentType: 'agy-cli', status: 'available' }));
      expect(runtime.agentAvailability.snapshot().find((e) => e.agentType === 'agy-cli')).toMatchObject({
        status: 'available',
        version: '1.5.23',
        reprobeCount: expect.any(Number),
        recoveredAt: expect.any(String),
      });
      // The startup probe keeps its budget; re-probes get a wider one.
      expect(seen[0]).toEqual({ args: '--version', timeout: AGY_VERSION_PROBE_TIMEOUT_MS });
      expect(seen[2]).toEqual({ args: '--version', timeout: AGY_VERSION_PROBE_TIMEOUT_MS * PREFLIGHT_RETRY_TIMEOUT_SCALE });
      // The routing adapter dispatches to the late-registered agent.
      expect(runtime.adapterRegistry.get('agy-cli')).toBe(runtime.agyCliAdapter);
      runtime.agentAvailability.stop();
    });

    test('a binary missing from PATH is watched without spawning it again', async () => {
      const agyProbeExec = vi.fn(async () => {
        throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
      });
      const resolveOnPath = vi.fn(async () => null);
      const agentAvailability = fastAvailability(resolveOnPath);
      const runtime = await createAgentRuntime(agyDeps({ agyBin: undefined, agyEnv: {}, agyProbeExec, agentAvailability }));

      await vi.waitFor(() => expect(resolveOnPath.mock.calls.filter(([bin]) => bin === 'agy').length).toBeGreaterThanOrEqual(3));
      expect(agyProbeExec).toHaveBeenCalledTimes(1);
      expect(runtime.adapterRegistry.getTypes()).not.toContain('agy-cli');
      expect(runtime.agentAvailability.snapshot().find((e) => e.agentType === 'agy-cli')).toMatchObject({
        status: 'unavailable',
        cause: 'not-found',
        reprobeCount: 0,
      });
      runtime.agentAvailability.stop();
    });

    test('an explicitly configured KOOKR_AGY_BIN that times out is not fatal: it is re-probed instead', async () => {
      let hostBusy = true;
      const agyProbeExec = vi.fn(async () => {
        if (hostBusy) throw timeoutError();
        return { stdout: '1.5.23\n', stderr: '' };
      });
      const agentAvailability = fastAvailability(async (bin) => bin);
      const runtime = await createAgentRuntime(agyDeps({ agyBin: '/opt/agy/agy', agyProbeExec, agentAvailability }));
      expect(logger.error).not.toHaveBeenCalled();
      expect(runtime.adapterRegistry.getTypes()).not.toContain('agy-cli');
      hostBusy = false;
      await vi.waitFor(() => expect(runtime.adapterRegistry.getTypes()).toContain('agy-cli'));
      runtime.agentAvailability.stop();
    });

    test('stop() cancels pending re-probes', async () => {
      const agyProbeExec = vi.fn(async () => {
        throw timeoutError();
      });
      const agentAvailability = new AgentAvailabilityService({
        logger,
        retryDelaysMs: [20],
        resolveOnPath: async () => '/usr/local/bin/agy',
      });
      const runtime = await createAgentRuntime(agyDeps({ agyBin: undefined, agyEnv: {}, agyProbeExec, agentAvailability }));
      const callsAtBoot = agyProbeExec.mock.calls.length;
      runtime.agentAvailability.stop();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(agyProbeExec).toHaveBeenCalledTimes(callsAtBoot);
      expect(runtime.agentAvailability.snapshot().find((e) => e.agentType === 'agy-cli')?.nextCheckAt).toBeUndefined();
    });
  });
});

describe('resolveAdvisorModel', () => {
  test('defaults to claude-fable-5-2 when unset', () => {
    expect(resolveAdvisorModel({})).toBe(DEFAULT_ADVISOR_MODEL);
    expect(DEFAULT_ADVISOR_MODEL).toBe('claude-fable-5-2');
  });
  test('env override wins; empty/blank disables', () => {
    expect(resolveAdvisorModel({ KOOKR_ADVISOR_MODEL: 'claude-opus-5' })).toBe('claude-opus-5');
    expect(resolveAdvisorModel({ KOOKR_ADVISOR_MODEL: '' })).toBeUndefined();
    expect(resolveAdvisorModel({ KOOKR_ADVISOR_MODEL: '  ' })).toBeUndefined();
  });
});
