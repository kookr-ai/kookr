import { chmodSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { GROK_DEFAULT_AUTH_SCOPE } from '../adapters/grok-auth-preflight.js';
import {
  buildDoctorJsonReport,
  readServerDotenvFromDisk,
  DEFAULT_DASHBOARD_URL,
  DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND,
  DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND,
  formatDoctorBytes,
  formatDoctorReport,
  formatHttpLatencyEndpoint,
  GITHUB_SCANNER_BACKOFF_WARN_MS,
  HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE,
  HOST_STALE_DTACH_MISMATCH_CODE,
  HTTP_HEALTH_BUDGET_MS,
  HTTP_READY_BUDGET_MS,
  isOpenPrFailsafeDominatedLastPass,
  measureHttpLatency,
  parseHookIngestionLagDiagnosticsBody,
  parseHookReplayCheckpointsHealthBody,
  parseHostStaleDtachHealthBody,
  parseHungSuspectReclaimHealthBody,
  parseDeadManSelfHealHealthBody,
  parseSchedulesPausedByFailureHealthBody,
  probeLiveHttpLatency,
  runDoctorCli,
  type DeadManSelfHealProbeSnapshot,
  type HookIngestionLagProbeSnapshot,
  type HookReplayCheckpointsProbeSnapshot,
  type HostStaleDtachProbeSnapshot,
  type HttpLatencyProbeSnapshot,
  type HungSuspectReclaimProbeSnapshot,
  type SchedulesPausedByFailureProbeSnapshot,
  checkPluginFleet,
} from './kookr-doctor.js';
import type { AlertArtifact } from '../server/prod-smoke.js';
import type { GithubStatusSnapshot } from './kookr-github.js';

/** Stable happy-path check ids plus KB failure-mode ids that can replace `launch.kb`. */
const DOCUMENTED_DOCTOR_CHECK_IDS = [
  'runtime.node',
  'runtime.pnpm',
  'runtime.git',
  'runtime.dtach',
  'runtime.node-pty',
  'runtime.persistence',
  'runtime.settings-mode',
  'runtime.data-dir-mode',
  'ops.systemd-unit',
  'github.gh-auth',
  'github.scanner-backoff',
  'launch.kb',
  'launch.kb-doctor',
  'launch.kb-search',
  'agent.claude',
  'agent.codex',
  'agent.codex-plugin-dir',
  'agent.grok-auth',
  'ops.http-latency',
  'ops.resource-watchdog',
  'ops.hung-reclaim',
  'ops.schedules-paused-by-failure',
  'ops.dead-man-self-heal',
  'hooks.ingestion-lag',
  'hooks.missing-write-timestamps',
  'ops.host-stale-dtach',
  'hooks.replay-checkpoints',
  'ops.pipeline-starvation-state',
  'ops.prod-smoke-tick',
  'ops.maintenance-prune',
] as const;

/** Env that silences all advisory ops WARNs (resource-watchdog + maintenance-prune). */
const opsOkEnv = {
  KOOKR_RESOURCE_WATCHDOG: '1',
  KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24',
} as const;

/** Hermetic seams so unit tests never touch the host ~/.kookr or live HTTP. */
const doctorStateRoot = mkdtempSync(join(tmpdir(), 'doctor-state-'));
afterAll(() => rmSync(doctorStateRoot, { recursive: true, force: true }));
const hermeticOps = {
  pipelineStarvationStateDir: join(doctorStateRoot, 'absent'),
  probeResourceWatchdogEnabled: async () => null as boolean | null,
  probeHungSuspectReclaim: async () => null as HungSuspectReclaimProbeSnapshot | null,
  probeSchedulesPausedByFailure: async () => null as SchedulesPausedByFailureProbeSnapshot | null,
  probeDeadManSelfHeal: async () => null as DeadManSelfHealProbeSnapshot | null,
  probeHookIngestionLag: async () => null as HookIngestionLagProbeSnapshot | null,
  probeHostStaleDtach: async () => null as HostStaleDtachProbeSnapshot | null,
  probeHookReplayCheckpoints: async () => null as HookReplayCheckpointsProbeSnapshot | null,
  probeHttpLatency: async () => null as HttpLatencyProbeSnapshot | null,
  probeMaintenancePruneTimer: async () => null as { lastFiredAt: string | null } | null,
  probeGithubScannerStatus: async () => null as GithubStatusSnapshot | null,
  probePluginFleet: async () => null,
  readProdSmokeTickAlert: () => null as AlertArtifact | null,
  // Stub node-pty so hermetic runs never load the real compiled binding (issue #3068).
  loadNodePty: async () => ({ spawn: () => {} }) as unknown,
  // No server `.env` by default so codex resolution stays deterministic and the
  // developer's own repo `.env` never leaks into hermetic runs (issue #3413).
  readServerDotenv: () => null,
  // Owner-only 0600 so settings-mode and data-dir-mode checks are deterministic
  // and hermetic (group/other bits are clear on both a file and a directory).
  statFile: async () => ({ mode: 0o600 }),
  platform: 'linux' as NodeJS.Platform,
  // No playbook copies in other tiers, so the host's ~/.kookr/playbooks and the
  // installed plugin never leak into hermetic runs (issue #4142).
  findPlaybookTierShadows: async () => [],
  // No schedules, so the host's real schedules.json never leaks in (issue #4228).
  readTierCheckSchedules: async () => ({ ok: true as const, schedules: [] }),
};

function hostStaleSnap(
  partial: Partial<HostStaleDtachProbeSnapshot> = {},
): HostStaleDtachProbeSnapshot {
  return {
    dtachCount: 0,
    lastOrphanCount: 0,
    lastTerminalLeakCount: 0,
    ...partial,
  };
}

function hookReplaySnap(
  partial: Partial<HookReplayCheckpointsProbeSnapshot> = {},
): HookReplayCheckpointsProbeSnapshot {
  return {
    sessionCount: 0,
    fileBytes: 0,
    ...partial,
  };
}

function hungReclaimSnap(
  partial: Partial<HungSuspectReclaimProbeSnapshot> = {},
): HungSuspectReclaimProbeSnapshot {
  return {
    hungSuspectCount: 0,
    reclaimedTotal: 0,
    reclaimAttempted: 0,
    skippedOpenPrFailsafe: 0,
    skippedUnderTtl: 0,
    skippedNoLiveness: 0,
    skippedProviderPaused: 0,
    skippedSupervisionWakeScheduled: 0,
    lastCandidatesConsidered: 0,
    lastOutcomes: [],
    ...partial,
  };
}

function httpLatencySnap(
  partial: Partial<HttpLatencyProbeSnapshot> = {},
): HttpLatencyProbeSnapshot {
  return {
    ready: { elapsedMs: 20, status: 200, timedOut: false },
    health: { elapsedMs: 80, status: 200, timedOut: false },
    ...partial,
  };
}

function githubStatusSnap(partial: Partial<GithubStatusSnapshot> = {}): GithubStatusSnapshot {
  return {
    active: true,
    stateFetchBackoffMs: 0,
    repoHealthBackoffMs: 0,
    trackedRefCount: 12,
    ...partial,
  };
}

function commandRunner(fixtures: Record<string, { stdout?: string; stderr?: string; exitCode?: number }>) {
  return vi.fn(async (file: string, args: readonly string[]) => {
    const key = JSON.stringify([file, args]);
    const result = fixtures[key];
    if (!result) return { stdout: '', stderr: `missing fixture for ${key}`, exitCode: 1 };
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.exitCode ?? 0 };
  });
}

function usableGrokAuthJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    [GROK_DEFAULT_AUTH_SCOPE]: {
      key: 'must-not-leak-access',
      auth_mode: 'oidc',
      create_time: '2026-07-01T00:00:00Z',
      user_id: 'test-user',
      expires_at: '2099-01-01T00:00:00Z',
      refresh_token: 'must-not-leak-refresh',
      ...overrides,
    },
  });
}

function grokOnPathFixtures() {
  return {
    ...happyFixtures(),
    [JSON.stringify(['grok', ['--version']])]: { stdout: '1.0.0\n' },
  };
}

function writeGrokAuthFixture(home: string, contents: string): void {
  mkdirSync(join(home, '.grok'), { recursive: true });
  writeFileSync(join(home, '.grok', 'auth.json'), contents);
}

async function doctorWithGrokHome(home: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return buildDoctorJsonReport({
    env: { ...opsOkEnv, HOME: home, ...extraEnv },
    commandRunner: commandRunner(grokOnPathFixtures()),
    access: async () => {},
    now: () => new Date('2026-08-13T12:00:00.000Z'),
    ...hermeticOps,
  });
}

function happyFixtures() {
  return {
    [JSON.stringify(['node', ['--version']])]: { stdout: 'v24.11.1\n' },
    [JSON.stringify(['pnpm', ['--version']])]: { stdout: '10.33.0\n' },
    [JSON.stringify(['git', ['--version']])]: { stdout: 'git version 2.50.1\n' },
    [JSON.stringify(['gh', ['auth', 'status']])]: { stdout: 'Logged in\n' },
    [JSON.stringify(['dtach', ['-V']])]: { stdout: 'dtach - version 0.9\n' },
    [JSON.stringify(['kb', ['doctor', '--format=json']])]: {
      stdout: JSON.stringify({ status: 'ok', checks: [{ name: 'backend', status: 'ok' }] }),
    },
    [JSON.stringify(['kb', ['search', 'kookr launch dependency smoke', '--k=1', '--format=json']])]: {
      stdout: JSON.stringify({ results: [] }),
    },
    [JSON.stringify(['claude', ['--version']])]: { stdout: '1.2.3\n' },
    [JSON.stringify(['codex', ['--version']])]: { stdout: 'codex 0.9.0\n' },
    [JSON.stringify(['codex', ['--help']])]: { stdout: 'Usage: codex --plugin-dir <path>\n' },
  };
}

describe('kookr doctor --json', () => {
  it('reports a malformed recovery ledger in text and JSON without writes or work launches', async () => {
    const dir = join(doctorStateRoot, 'malformed');
    mkdirSync(dir);
    const path = join(dir, 'owner-repo.json');
    writeFileSync(path, '{"handledRunKeys":');
    const before = readFileSync(path);
    const run = commandRunner(happyFixtures());
    const out = { log: vi.fn(), error: vi.fn() };
    const deps = {
      ...hermeticOps, pipelineStarvationStateDir: dir, env: opsOkEnv,
      commandRunner: run, access: async () => {}, out,
    };
    const baselineRun = commandRunner(happyFixtures());
    await buildDoctorJsonReport({
      ...deps, pipelineStarvationStateDir: hermeticOps.pipelineStarvationStateDir,
      commandRunner: baselineRun,
    });
    expect(await runDoctorCli(['--json'], deps)).toBe(0);
    const report = JSON.parse(out.log.mock.calls.at(-1)![0]);
    expect(report.checks).toContainEqual(expect.objectContaining({
      id: 'ops.pipeline-starvation-state', status: 'warn', required: false,
      detail: expect.stringContaining('malformed_json'),
    }));
    expect(await runDoctorCli([], deps)).toBe(0);
    expect(out.log.mock.calls.at(-1)![0]).toContain('malformed_json');
    expect(out.log.mock.calls.at(-1)![0]).toContain('cooldown and handled-run history');
    expect(await runDoctorCli(['--json', '--strict'], deps)).toBe(1);
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(dir)).toEqual(['owner-repo.json']);
    // Corrupt state adds no commands to the existing doctor probes.
    expect(run.mock.calls).toEqual([
      ...baselineRun.mock.calls, ...baselineRun.mock.calls, ...baselineRun.mock.calls,
    ]);
  });

  it('emits a passing JSON report for required launch prerequisites (watchdog and prune on by default)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: {},
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      // Hermetic: no live server probe (env-only path).
      ...hermeticOps,
    });

    expect(report).toMatchObject({
      ok: true,
      // Resource watchdog + maintenance prune are on by default (issue #3937) → ok.
      status: 'ok',
      generatedAt: '2026-06-21T07:30:00.000Z',
    });
    expect(report.checks.map((check) => check.id)).toEqual(expect.arrayContaining([
      'runtime.node',
      'runtime.pnpm',
      'runtime.git',
      'runtime.dtach',
      'runtime.node-pty',
      'github.gh-auth',
      'github.scanner-backoff',
      'launch.kb',
      'agent.claude',
      'agent.codex',
      'agent.codex-plugin-dir',
      'ops.http-latency',
      'ops.resource-watchdog',
      'ops.hung-reclaim',
      'ops.schedules-paused-by-failure',
      'ops.dead-man-self-heal',
      'hooks.ingestion-lag',
      'hooks.missing-write-timestamps',
      'ops.host-stale-dtach',
      'hooks.replay-checkpoints',
      'ops.prod-smoke-tick',
      'ops.maintenance-prune',
    ]));
    expect(report.checks.every((c) => c.status === 'ok')).toBe(true);
    expect(report.checks.find((c) => c.id === 'github.scanner-backoff')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.http-latency')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.hung-reclaim')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.schedules-paused-by-failure')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'hooks.ingestion-lag')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'hooks.missing-write-timestamps')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.host-stale-dtach')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
    expect(report.checks.find((c) => c.id === 'ops.prod-smoke-tick')).toMatchObject({
      status: 'ok',
      required: false,
    });
    expect(report.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('on by default'),
    });
    expect(report.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('scheduled every 24h'),
    });
  });

  it('passes runtime.node-pty when the binding loads and spawn is a function (issue #3068)', async () => {
    const spawnStub = vi.fn();
    const loadNodePty = vi.fn(async () => ({ spawn: spawnStub }) as unknown);

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-09-09T00:00:00.000Z'),
      ...hermeticOps,
      loadNodePty,
    });

    expect(loadNodePty).toHaveBeenCalledTimes(1);
    const check = report.checks.find((c) => c.id === 'runtime.node-pty');
    expect(check).toMatchObject({
      status: 'ok',
      required: true,
      category: 'runtime',
      summary: expect.stringContaining('spawn'),
    });
    // Fixtures are known-happy, so the check must be OK (not merely non-fail).
    expect(report.status).toBe('ok');
  });

  it('FAILs runtime.node-pty with a rebuild action when the binding fails to load (issue #3068)', async () => {
    // Simulate an ABI mismatch after a Node upgrade without reinstall.
    const loadNodePty = vi.fn(async () => {
      throw new Error(
        'The module was compiled against a different Node.js ABI version (NODE_MODULE_VERSION 127).',
      );
    });

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-09-09T00:00:00.000Z'),
      ...hermeticOps,
      loadNodePty,
    });

    const check = report.checks.find((c) => c.id === 'runtime.node-pty');
    expect(check).toMatchObject({
      status: 'fail',
      required: true,
      category: 'runtime',
    });
    expect(check?.detail).toContain('NODE_MODULE_VERSION');
    expect(check?.recommendedAction).toMatch(/rebuild the node-pty native binding/i);
    // A required runtime check failing must drive the overall status to fail.
    expect(report.status).toBe('fail');
    expect(report.ok).toBe(false);
  });

  it('FAILs runtime.node-pty when the module loads but spawn is not a function (issue #3068)', async () => {
    const loadNodePty = vi.fn(async () => ({ spawn: undefined }) as unknown);

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-09-09T00:00:00.000Z'),
      ...hermeticOps,
      loadNodePty,
    });

    const check = report.checks.find((c) => c.id === 'runtime.node-pty');
    expect(check).toMatchObject({ status: 'fail', required: true });
    expect(check?.summary).toMatch(/spawn/i);
    expect(report.status).toBe('fail');
  });

  it('FAILs runtime.node-pty when the loader resolves to undefined (issue #3068)', async () => {
    // A broken CJS/ESM interop can hand back an empty/undefined namespace
    // rather than an object with a missing spawn — exercise the null-guard.
    const loadNodePty = vi.fn(async () => undefined as unknown);

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-09-09T00:00:00.000Z'),
      ...hermeticOps,
      loadNodePty,
    });

    const check = report.checks.find((c) => c.id === 'runtime.node-pty');
    expect(check).toMatchObject({ status: 'fail', required: true });
    expect(check?.summary).toMatch(/spawn/i);
    expect(report.status).toBe('fail');
  });

  it('WARNs on github.scanner-backoff when stateFetchBackoffMs is multi-minute (issue #2098)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeGithubScannerStatus: async () => githubStatusSnap({
        stateFetchBackoffMs: 180_000,
        trackedRefCount: 1093,
        repoHealthBackoffMs: 12_000,
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'github.scanner-backoff');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('trackedRefCount=1093'),
    });
    expect(check?.summary).toMatch(/remaining≈180s/);
    expect(check?.detail).toContain('stateFetchBackoffMs=180000');
    expect(check?.detail).toContain('repoHealthBackoffMs=12000');
    expect(check?.recommendedAction).toContain('gh api rate_limit');
  });

  it('stays OK for github.scanner-backoff when backoff is zero or below threshold (issue #2098)', async () => {
    const run = commandRunner(happyFixtures());

    const zero = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeGithubScannerStatus: async () => githubStatusSnap({ stateFetchBackoffMs: 0, trackedRefCount: 4 }),
    });
    expect(zero.status).toBe('ok');
    expect(zero.checks.find((c) => c.id === 'github.scanner-backoff')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('no state-fetch rate-limit backoff'),
    });

    const brief = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeGithubScannerStatus: async () => githubStatusSnap({
        stateFetchBackoffMs: GITHUB_SCANNER_BACKOFF_WARN_MS - 1,
        trackedRefCount: 8,
      }),
    });
    expect(brief.status).toBe('ok');
    expect(brief.checks.find((c) => c.id === 'github.scanner-backoff')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('below'),
    });
  });

  it('keeps github.scanner-backoff green when the probe is unavailable (hermetic offline)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeGithubScannerStatus: async () => null,
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'github.scanner-backoff')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('reports ops.resource-watchdog ok when KOOKR_RESOURCE_WATCHDOG is truthy', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('enabled'),
    });
  });

  it('prefers live /api/health resourceWatchdog.enabled over the env flag', async () => {
    const run = commandRunner(happyFixtures());

    const disabledLive = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeResourceWatchdogEnabled: async () => false,
    });
    expect(disabledLive.ok).toBe(true);
    expect(disabledLive.status).toBe('warn');
    expect(disabledLive.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'warn',
      required: false,
      detail: expect.stringContaining('resourceWatchdog.enabled=false'),
    });

    const enabledLive = await buildDoctorJsonReport({
      env: { KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeResourceWatchdogEnabled: async () => true,
    });
    expect(enabledLive.ok).toBe(true);
    expect(enabledLive.status).toBe('ok');
    expect(enabledLive.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('resourceWatchdog.enabled=true'),
    });
  });

  it('elevates ops.resource-watchdog when live pressureWhileDisabled is true (issue #2354)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeResourceWatchdogEnabled: async () => ({
        enabled: false,
        pressureWhileDisabled: true,
        pressureWhileDisabledReason:
          'staleProcesses.dtach.count=33 ≥ soft bound 20 while resourceWatchdog is disabled',
        lastDecision: 'spawn',
        autoEnableOnPressure: true,
      }),
    });
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('pressureWhileDisabled=true'),
      detail: expect.stringContaining('lastDecision=spawn'),
      recommendedAction: expect.stringContaining('KOOKR_RESOURCE_WATCHDOG=0 kill switch'),
    });
  });

  it.each([
    { name: 'recent sample', lastSampleAt: '2026-09-12T12:00:00Z', ageMs: 60_000, stale: false, status: 'ok' },
    { name: 'old sample', lastSampleAt: '2026-09-12T12:00:00Z', ageMs: 1_080_001, stale: true, status: 'warn' },
    { name: 'first sample within startup grace', lastSampleAt: null, ageMs: 60_000, stale: false, status: 'ok' },
    { name: 'missing first sample after startup grace', lastSampleAt: null, ageMs: 1_080_001, stale: true, status: 'warn' },
  ])('decodes live health freshness for $name and preserves advisory exit behavior', async ({ lastSampleAt, ageMs, stale, status }) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      resourceWatchdog: {
        enabled: true,
        lastSampleAt,
        sampleFreshness: { ageMs, intervalMs: 60_000, staleAfterMs: 1_080_000, stale },
      },
    }));
    const logs: string[] = [];
    try {
      const code = await runDoctorCli(['--json'], {
        env: { ...opsOkEnv, KOOKR_API_BASE_URL: 'http://watchdog.test' },
        commandRunner: commandRunner(happyFixtures()),
        access: async () => {},
        ...hermeticOps,
        probeResourceWatchdogEnabled: undefined,
        out: { log: (msg) => logs.push(msg), error: () => {} },
      });
      expect(code).toBe(0);
      const report = JSON.parse(logs[0]!);
      expect(report).toMatchObject({ ok: true, status });
      const check = report.checks.find((c: { id: string }) => c.id === 'ops.resource-watchdog');
      expect(check).toMatchObject({ status, required: false });
      if (stale) {
        expect(check.detail).toContain(`${ageMs}ms`);
        expect(check.detail).toContain('60000ms');
        expect(check.detail).toContain(lastSampleAt ?? 'No first sample');
        expect(check.recommendedAction).toContain('server logs');
      }
      expect(fetchMock).toHaveBeenCalledWith('http://watchdog.test/api/health', expect.any(Object));
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each([
    undefined,
    null,
    { stale: true },
    { ageMs: 'old', intervalMs: 60_000, staleAfterMs: 1_080_000, stale: true },
    { ageMs: 1_080_001, intervalMs: 0, staleAfterMs: 1_080_000, stale: true },
  ])('does not infer staleness from absent or malformed freshness metadata: %j', async (sampleFreshness) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      resourceWatchdog: { enabled: true, lastSampleAt: null, sampleFreshness },
    }));
    try {
      const report = await buildDoctorJsonReport({
        env: { ...opsOkEnv, KOOKR_API_BASE_URL: 'http://watchdog.test' },
        commandRunner: commandRunner(happyFixtures()),
        access: async () => {},
        ...hermeticOps,
        probeResourceWatchdogEnabled: undefined,
      });
      expect(report.checks.find((c) => c.id === 'ops.resource-watchdog')).toMatchObject({ status: 'ok' });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps resource-watchdog advisory: warn does not fail exit / ok', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli(['--json'], {
      env: { KOOKR_RESOURCE_WATCHDOG: '0' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(0);
    const body = JSON.parse(logs[0]!);
    expect(body).toMatchObject({ ok: true, status: 'warn' });
    expect(body.checks.find((c: { id: string }) => c.id === 'ops.resource-watchdog')).toMatchObject({
      status: 'warn',
      required: false,
    });
  });

  it('WARNs on hooks.ingestion-lag when notableLagCount > 0 (issue #2320)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-08-11T00:00:00.000Z'),
      ...hermeticOps,
      probeHookIngestionLag: async () => ({
        sessionCount: 24,
        notableLagCount: 192,
        lagWarningThresholdMs: 2000,
        totalArrivals: 1000,
        missingWriteTimestampCount: 0,
      }),
    });
    const check = report.checks.find((c) => c.id === 'hooks.ingestion-lag');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('notableLagCount=192'),
    });
    expect(check?.detail).toContain('lagWarningThresholdMs=2000');
  });

  it('keeps hooks.ingestion-lag green when notableLagCount=0 or probe offline (issue #2320)', async () => {
    const run = commandRunner(happyFixtures());
    const healthy = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookIngestionLag: async () => ({
        sessionCount: 3,
        notableLagCount: 0,
        lagWarningThresholdMs: 2000,
        totalArrivals: 120,
        missingWriteTimestampCount: 0,
      }),
    });
    expect(healthy.checks.find((c) => c.id === 'hooks.ingestion-lag')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('notableLagCount=0'),
    });

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookIngestionLag: async () => null,
    });
    expect(offline.checks.find((c) => c.id === 'hooks.ingestion-lag')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('parseHookIngestionLagDiagnosticsBody extracts gauges from diagnostics route body', () => {
    expect(parseHookIngestionLagDiagnosticsBody({
      schemaVersion: 'hook-ingestion-diagnostics-route.v1',
      ingestion: {
        sessionCount: 2,
        notableLagCount: 5,
        lagWarningThresholdMs: 2000,
        totalArrivals: 400,
        missingWriteTimestampCount: 24,
      },
    })).toEqual({
      sessionCount: 2,
      notableLagCount: 5,
      lagWarningThresholdMs: 2000,
      totalArrivals: 400,
      missingWriteTimestampCount: 24,
    });
    // totalArrivals / missingWriteTimestampCount default to 0 when the body omits them.
    expect(parseHookIngestionLagDiagnosticsBody({
      ingestion: { sessionCount: 1, notableLagCount: 0 },
    })).toEqual({
      sessionCount: 1,
      notableLagCount: 0,
      lagWarningThresholdMs: 2000,
      totalArrivals: 0,
      missingWriteTimestampCount: 0,
    });
    expect(parseHookIngestionLagDiagnosticsBody({})).toBeNull();
    expect(parseHookIngestionLagDiagnosticsBody(null)).toBeNull();
  });

  it('WARNs on hooks.missing-write-timestamps when the ratio exceeds threshold (issue #3079)', async () => {
    const run = commandRunner(happyFixtures());
    // Live-observed ~48%: 480 of 1000 arrivals missing a write timestamp.
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-09-09T00:00:00.000Z'),
      ...hermeticOps,
      probeHookIngestionLag: async () => ({
        sessionCount: 24,
        notableLagCount: 0,
        lagWarningThresholdMs: 2000,
        totalArrivals: 1000,
        missingWriteTimestampCount: 480,
      }),
    });
    const check = report.checks.find((c) => c.id === 'hooks.missing-write-timestamps');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('48.0%'),
    });
    expect(check?.summary).toContain('480/1000');
    expect(check?.detail).toContain('missingWriteTimestampCount=480');
    expect(check?.recommendedAction).toContain('writeTimestampSourceCounts');
    // The lag advisory is independent and stays green when notableLagCount=0.
    expect(report.checks.find((c) => c.id === 'hooks.ingestion-lag')).toMatchObject({
      status: 'ok',
    });
  });

  it('keeps hooks.missing-write-timestamps green on a low ratio, below-min-sample, or offline probe (issue #3079)', async () => {
    const run = commandRunner(happyFixtures());

    // Low ratio: 10 of 1000 (1%) — well under the 25% threshold.
    const lowRatio = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookIngestionLag: async () => ({
        sessionCount: 5,
        notableLagCount: 0,
        lagWarningThresholdMs: 2000,
        totalArrivals: 1000,
        missingWriteTimestampCount: 10,
      }),
    });
    expect(lowRatio.checks.find((c) => c.id === 'hooks.missing-write-timestamps')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('1.0%'),
    });

    // Below-min-sample: 40 arrivals all missing (100%) but under the sample guard.
    const belowSample = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookIngestionLag: async () => ({
        sessionCount: 2,
        notableLagCount: 0,
        lagWarningThresholdMs: 2000,
        totalArrivals: 40,
        missingWriteTimestampCount: 40,
      }),
    });
    expect(belowSample.checks.find((c) => c.id === 'hooks.missing-write-timestamps')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('below min sample'),
    });

    // Offline probe: soft-skip green.
    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookIngestionLag: async () => null,
    });
    expect(offline.checks.find((c) => c.id === 'hooks.missing-write-timestamps')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('respects the exact min-sample and ratio boundaries on hooks.missing-write-timestamps (issue #3079)', async () => {
    const run = commandRunner(happyFixtures());
    const missingWriteTsCheck = async (
      totalArrivals: number,
      missingWriteTimestampCount: number,
    ) => {
      const report = await buildDoctorJsonReport({
        env: { ...opsOkEnv },
        commandRunner: run,
        access: async () => {},
        ...hermeticOps,
        probeHookIngestionLag: async () => ({
          sessionCount: 4,
          notableLagCount: 0,
          lagWarningThresholdMs: 2000,
          totalArrivals,
          missingWriteTimestampCount,
        }),
      });
      return report.checks.find((c) => c.id === 'hooks.missing-write-timestamps');
    };

    // Min-sample guard is strict `< 50`: 49 arrivals skip (even at 100% missing),
    // 50 arrivals are evaluated (here 100% → warn), pinning the exact boundary.
    expect(await missingWriteTsCheck(49, 49)).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('below min sample'),
    });
    expect(await missingWriteTsCheck(50, 50)).toMatchObject({ status: 'warn' });

    // Ratio threshold is strict `> 0.25`: exactly 25% passes, just over warns.
    expect(await missingWriteTsCheck(100, 25)).toMatchObject({ status: 'ok' });
    expect(await missingWriteTsCheck(100, 26)).toMatchObject({ status: 'warn' });
  });

  it('WARNs on ops.host-stale-dtach when dtach far exceeds reaper orphans (issue #2348)', async () => {
    const run = commandRunner(happyFixtures());
    // Live prod pattern from the issue: dtach=23, reaper orphans+leaks=0.
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-08-12T00:00:00.000Z'),
      ...hermeticOps,
      probeHostStaleDtach: async () => hostStaleSnap({
        dtachCount: 23,
        lastOrphanCount: 0,
        lastTerminalLeakCount: 0,
      }),
    });
    const check = report.checks.find((c) => c.id === 'ops.host-stale-dtach');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
    });
    expect(check?.summary).toContain(HOST_STALE_DTACH_MISMATCH_CODE);
    expect(check?.summary).toContain('staleProcesses.dtach.count=23');
    expect(check?.summary).toContain('sessionReaper.lastOrphanCount=0');
    expect(check?.summary).toContain('lastTerminalLeakCount=0');
    expect(check?.detail).toContain(`code=${HOST_STALE_DTACH_MISMATCH_CODE}`);
    expect(check?.detail).toContain('staleProcesses.dtach.count=23');
    expect(check?.detail).toContain('sessionReaper.lastOrphanCount=0');
    expect(check?.recommendedAction).toContain('hostStaleDtachReaper');
    expect(check?.recommendedAction).toContain('KOOKR_RESOURCE_WATCHDOG');
  });

  it('WARNs on ops.host-stale-dtach when hostExcess stays at soft bound with partial reaper visibility (issue #2348)', async () => {
    const run = commandRunner(happyFixtures());
    // dtach=25, reaper sees 5 → hostExcess=20 ≥ soft bound 20.
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHostStaleDtach: async () => hostStaleSnap({
        dtachCount: 25,
        lastOrphanCount: 3,
        lastTerminalLeakCount: 2,
      }),
    });
    const check = report.checks.find((c) => c.id === 'ops.host-stale-dtach');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain('hostExcess=20');
    expect(check?.summary).toContain('staleProcesses.dtach.count=25');
    expect(check?.summary).toContain('sessionReaper.lastOrphanCount=3');
  });

  it('keeps ops.host-stale-dtach green when gauges align or probe offline (issue #2348)', async () => {
    const run = commandRunner(happyFixtures());

    const healthy = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHostStaleDtach: async () => hostStaleSnap({
        dtachCount: 12,
        lastOrphanCount: 4,
        lastTerminalLeakCount: 1,
      }),
    });
    expect(healthy.checks.find((c) => c.id === 'ops.host-stale-dtach')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('staleProcesses.dtach.count=12'),
    });
    expect(healthy.checks.find((c) => c.id === 'ops.host-stale-dtach')?.summary)
      .toContain('sessionReaper.lastOrphanCount=4');

    // High dtach but reaper sees almost all of it → hostExcess below soft bound.
    const reaperCovers = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHostStaleDtach: async () => hostStaleSnap({
        dtachCount: 25,
        lastOrphanCount: 10,
        lastTerminalLeakCount: 5,
      }),
    });
    expect(reaperCovers.checks.find((c) => c.id === 'ops.host-stale-dtach')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('hostExcess=10'),
    });

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHostStaleDtach: async () => null,
    });
    expect(offline.checks.find((c) => c.id === 'ops.host-stale-dtach')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('parseHostStaleDtachHealthBody extracts both gauges from health snapshot (issue #2348)', () => {
    expect(parseHostStaleDtachHealthBody({
      staleProcesses: {
        dtach: { count: 23, rssBytes: 1_000_000 },
        relayServer: { count: 0, rssBytes: 0 },
      },
      sessionReaper: {
        enabled: true,
        lastOrphanCount: 0,
        lastTerminalLeakCount: 0,
        totalSessionsReaped: 2,
      },
    })).toEqual({
      dtachCount: 23,
      lastOrphanCount: 0,
      lastTerminalLeakCount: 0,
    });
    // Missing either block → null (no false WARN on partial payloads).
    expect(parseHostStaleDtachHealthBody({
      staleProcesses: { dtach: { count: 23 } },
    })).toBeNull();
    expect(parseHostStaleDtachHealthBody({
      sessionReaper: { lastOrphanCount: 0, lastTerminalLeakCount: 0 },
    })).toBeNull();
    expect(parseHostStaleDtachHealthBody({})).toBeNull();
    expect(parseHostStaleDtachHealthBody(null)).toBeNull();
  });

  it('parseHostStaleDtachHealthBody folds hostStaleDtachReaper counters (issue #2356)', () => {
    expect(parseHostStaleDtachHealthBody({
      staleProcesses: { dtach: { count: 33 } },
      sessionReaper: { lastOrphanCount: 0, lastTerminalLeakCount: 0 },
      hostStaleDtachReaper: {
        lastHostStaleDtachReaped: 5,
        skippedLiveAttached: 2,
        skippedUnderBound: 0,
      },
    })).toEqual({
      dtachCount: 33,
      lastOrphanCount: 0,
      lastTerminalLeakCount: 0,
      lastHostStaleDtachReaped: 5,
      skippedLiveAttached: 2,
      skippedUnderBound: 0,
    });
  });

  it('WARNs with hostStaleDtachReaper counter detail when probe supplies them (issue #2356)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHostStaleDtach: async () => hostStaleSnap({
        dtachCount: 33,
        lastOrphanCount: 0,
        lastTerminalLeakCount: 0,
        lastHostStaleDtachReaped: 5,
        skippedLiveAttached: 1,
        skippedUnderBound: 0,
      }),
    });
    const check = report.checks.find((c) => c.id === 'ops.host-stale-dtach');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('lastHostStaleDtachReaped=5');
    expect(check?.detail).toContain('skippedLiveAttached=1');
    expect(check?.detail).toContain('skippedUnderBound=0');
  });

  it('WARNs on hooks.replay-checkpoints when sessionCount exceeds soft bound (issue #2387)', async () => {
    const run = commandRunner(happyFixtures());
    // Live ops observation from the issue: sessionCount=5893, fileBytes≈21MB.
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-08-12T00:00:00.000Z'),
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: 5893,
        fileBytes: 21_000_000,
      }),
    });
    const check = report.checks.find((c) => c.id === 'hooks.replay-checkpoints');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
    });
    expect(check?.summary).toContain(HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE);
    expect(check?.summary).toContain('sessionCount=5893');
    expect(check?.summary).toContain('fileBytes=21000000');
    expect(check?.summary).toContain(`bounds sessions=${DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND}`);
    expect(check?.summary).toContain(`fileBytes=${DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND}`);
    expect(check?.detail).toContain(`code=${HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE}`);
    expect(check?.detail).toContain('sessionCount=5893');
    expect(check?.recommendedAction).toContain('hookReplayCheckpoints');
    expect(check?.recommendedAction).toContain('do not drop');
    // Advisory only — report stays ok:true (required fails alone flip ok).
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
  });

  it('WARNs on hooks.replay-checkpoints when only fileBytes exceeds soft bound (issue #2387)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: 50, // well under session soft bound
        fileBytes: DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND,
      }),
    });
    const check = report.checks.find((c) => c.id === 'hooks.replay-checkpoints');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain(HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE);
    expect(check?.summary).toContain(`fileBytes=${DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND}`);
    expect(check?.detail).toContain('fileBytes=');
  });

  it('WARNs on hooks.replay-checkpoints when only sessionCount exceeds soft bound (issue #2387)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND,
        fileBytes: 1024, // well under file soft bound
      }),
    });
    const check = report.checks.find((c) => c.id === 'hooks.replay-checkpoints');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain(`sessionCount=${DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND}`);
    expect(check?.detail).toContain(`sessionCount=${DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND}`);
  });

  it('keeps hooks.replay-checkpoints green when under bounds or probe offline (issue #2387)', async () => {
    const run = commandRunner(happyFixtures());

    const healthy = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: 12,
        fileBytes: 4096,
      }),
    });
    expect(healthy.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('sessionCount=12'),
    });
    expect(healthy.checks.find((c) => c.id === 'hooks.replay-checkpoints')?.summary)
      .toContain('fileBytes=4096');

    // At soft-bound - 1 on both dimensions stays green.
    const justUnder = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND - 1,
        fileBytes: DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND - 1,
      }),
    });
    expect(justUnder.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
    });

    // Custom soft bounds on the snapshot are honored (configurable).
    const customBoundOk = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: 5000,
        fileBytes: 10_000_000,
        sessionSoftBound: 10_000,
        fileBytesSoftBound: 20_000_000,
      }),
    });
    expect(customBoundOk.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
    });

    // softBound <= 0 disables that dimension.
    const disabledBounds = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => hookReplaySnap({
        sessionCount: 99_999,
        fileBytes: 99_999_999,
        sessionSoftBound: 0,
        fileBytesSoftBound: 0,
      }),
    });
    expect(disabledBounds.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
    });

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHookReplayCheckpoints: async () => null,
    });
    expect(offline.checks.find((c) => c.id === 'hooks.replay-checkpoints')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('parseHookReplayCheckpointsHealthBody extracts gauges from health snapshot (issue #2387)', () => {
    expect(parseHookReplayCheckpointsHealthBody({
      hookReplayCheckpoints: { sessionCount: 5893, fileBytes: 21_000_000 },
    })).toEqual({
      sessionCount: 5893,
      fileBytes: 21_000_000,
    });
    // Floors fractional / clamps negative.
    expect(parseHookReplayCheckpointsHealthBody({
      hookReplayCheckpoints: { sessionCount: 12.7, fileBytes: 4096.9 },
    })).toEqual({ sessionCount: 12, fileBytes: 4096 });
    // null block (feature disabled) and missing/invalid → skip.
    expect(parseHookReplayCheckpointsHealthBody({ hookReplayCheckpoints: null })).toBeNull();
    expect(parseHookReplayCheckpointsHealthBody({})).toBeNull();
    expect(parseHookReplayCheckpointsHealthBody(null)).toBeNull();
    expect(parseHookReplayCheckpointsHealthBody({
      hookReplayCheckpoints: { sessionCount: 'x', fileBytes: 1 },
    })).toBeNull();
  });

  it('formatDoctorBytes humanizes sizes used in replay-checkpoint summaries (issue #2387)', () => {
    expect(formatDoctorBytes(0)).toBe('0 B');
    expect(formatDoctorBytes(500)).toBe('500 B');
    expect(formatDoctorBytes(1536)).toBe('1.5 KB');
    expect(formatDoctorBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatDoctorBytes(21_000_000)).toBe('20.0 MB');
  });

  it('WARNs on ops.hung-reclaim when residual + reclaimedTotal=0 + open_pr last-pass dominance (issue #2231)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHungSuspectReclaim: async () => hungReclaimSnap({
        hungSuspectCount: 4,
        reclaimedTotal: 0,
        reclaimAttempted: 0,
        skippedOpenPrFailsafe: 12,
        skippedUnderTtl: 1,
        lastCandidatesConsidered: 4,
        lastOutcomes: [
          { outcome: 'skipped_open_pr_failsafe' },
          { outcome: 'skipped_open_pr_failsafe' },
          { outcome: 'skipped_open_pr_failsafe' },
          { outcome: 'skipped_open_pr_failsafe' },
        ],
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.hung-reclaim');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('hungSuspect=4'),
    });
    expect(check?.summary).toContain('reclaimedTotal=0');
    expect(check?.summary).toContain('openPrSkips=4/4');
    expect(check?.detail).toContain('skippedOpenPrFailsafe=12');
    expect(check?.recommendedAction).toContain('offline-recovery-card');
  });

  it('keeps ops.hung-reclaim green when reclaim is healthy or not failsafe-dominated (issue #2231)', async () => {
    const run = commandRunner(happyFixtures());

    const zeroResidual = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHungSuspectReclaim: async () => hungReclaimSnap({
        hungSuspectCount: 0,
        reclaimedTotal: 3,
        lastOutcomes: [],
      }),
    });
    expect(zeroResidual.status).toBe('ok');
    expect(zeroResidual.checks.find((c) => c.id === 'ops.hung-reclaim')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('no hungSuspect residual'),
    });

    const progressing = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHungSuspectReclaim: async () => hungReclaimSnap({
        hungSuspectCount: 2,
        reclaimedTotal: 5,
        lastOutcomes: [
          { outcome: 'skipped_open_pr_failsafe' },
          { outcome: 'skipped_open_pr_failsafe' },
        ],
      }),
    });
    expect(progressing.status).toBe('ok');
    expect(progressing.checks.find((c) => c.id === 'ops.hung-reclaim')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('reclaim progressing'),
    });

    const underTtlDominated = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHungSuspectReclaim: async () => hungReclaimSnap({
        hungSuspectCount: 3,
        reclaimedTotal: 0,
        lastCandidatesConsidered: 3,
        lastOutcomes: [
          { outcome: 'skipped_under_ttl' },
          { outcome: 'skipped_under_ttl' },
          { outcome: 'skipped_open_pr_failsafe' },
        ],
      }),
    });
    expect(underTtlDominated.status).toBe('ok');
    expect(underTtlDominated.checks.find((c) => c.id === 'ops.hung-reclaim')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('not open_pr-dominated'),
    });

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHungSuspectReclaim: async () => null,
    });
    expect(offline.status).toBe('ok');
    expect(offline.checks.find((c) => c.id === 'ops.hung-reclaim')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('parses hungSuspectTtlReclaim health body and last-pass dominance helper (issue #2231)', () => {
    expect(isOpenPrFailsafeDominatedLastPass([])).toBe(false);
    expect(isOpenPrFailsafeDominatedLastPass([
      { outcome: 'skipped_under_ttl' },
      { outcome: 'skipped_under_ttl' },
      { outcome: 'skipped_open_pr_failsafe' },
    ])).toBe(false);
    expect(isOpenPrFailsafeDominatedLastPass([
      { outcome: 'skipped_open_pr_failsafe' },
      { outcome: 'skipped_open_pr_failsafe' },
      { outcome: 'skipped_under_ttl' },
    ])).toBe(true);
    // Tie for plurality still counts as failsafe-dominated residual.
    expect(isOpenPrFailsafeDominatedLastPass([
      { outcome: 'skipped_open_pr_failsafe' },
      { outcome: 'skipped_under_ttl' },
    ])).toBe(true);

    const parsed = parseHungSuspectReclaimHealthBody({
      capacity: { byClass: { hungSuspect: 4, working: 1 } },
      hungSuspectTtlReclaim: {
        reclaimedTotal: 0,
        reclaimAttempted: 0,
        skippedOpenPrFailsafe: 8,
        skippedUnderTtl: 2,
        skippedNoLiveness: 0,
        skippedProviderPaused: 0,
        skippedSupervisionWakeScheduled: 3,
        lastCandidatesConsidered: 4,
        lastOutcomes: [
          { taskId: 'a', outcome: 'skipped_open_pr_failsafe', silentForMs: 1_000_000 },
          { taskId: 'b', outcome: 'skipped_open_pr_failsafe' },
          { taskId: 'c', outcome: 'skipped_under_ttl' },
          { outcome: 123 },
        ],
      },
    });
    expect(parsed).toMatchObject({
      hungSuspectCount: 4,
      reclaimedTotal: 0,
      skippedOpenPrFailsafe: 8,
      skippedSupervisionWakeScheduled: 3,
      lastCandidatesConsidered: 4,
      lastOutcomes: [
        { outcome: 'skipped_open_pr_failsafe' },
        { outcome: 'skipped_open_pr_failsafe' },
        { outcome: 'skipped_under_ttl' },
      ],
    });
    expect(parseHungSuspectReclaimHealthBody({})).toBeNull();
    expect(parseHungSuspectReclaimHealthBody({ hungSuspectTtlReclaim: { reclaimedTotal: 'x' } })).toBeNull();
  });

  it('WARNs on ops.schedules-paused-by-failure when health lists ≥1 paused schedule (issue #2425)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeSchedulesPausedByFailure: async () => ({
        schedules: [
          {
            id: '68e9cb52-1446-4329-9f57-24a4d6cc8946',
            name: 'Lucy Orchestration Effectiveness',
            consecutiveFailures: 3,
          },
          {
            id: 'fa8a4827-200b-4cbd-990c-09de3afb2733',
            name: 'Lucy Twice-Daily Repository Idea Scout',
            consecutiveFailures: 3,
          },
        ],
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.schedules-paused-by-failure');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('2 schedules consecutive-failure paused'),
    });
    expect(check?.summary).toContain('Lucy Orchestration Effectiveness');
    expect(check?.detail).toContain('consecutiveFailures=3');
    expect(check?.detail).toContain('68e9cb52-1446-4329-9f57-24a4d6cc8946');
    expect(check?.recommendedAction).toContain('kookr schedule enable 68e9cb52-1446-4329-9f57-24a4d6cc8946');
    expect(check?.recommendedAction).toMatch(/do not auto-resume/i);
  });

  it('keeps ops.schedules-paused-by-failure green when the array is empty, absent, or probe offline (issue #2425)', async () => {
    const run = commandRunner(happyFixtures());

    const empty = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeSchedulesPausedByFailure: async () => ({ schedules: [] }),
    });
    expect(empty.status).toBe('ok');
    expect(empty.checks.find((c) => c.id === 'ops.schedules-paused-by-failure')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('no consecutive-failure paused schedules'),
    });

    // Health omits the array when none are paused — same silent OK as empty.
    const absent = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeSchedulesPausedByFailure: async () =>
        parseSchedulesPausedByFailureHealthBody({ schedules: { schedulerHealthy: true } }),
    });
    expect(absent.status).toBe('ok');
    expect(absent.checks.find((c) => c.id === 'ops.schedules-paused-by-failure')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('no consecutive-failure paused schedules'),
    });

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeSchedulesPausedByFailure: async () => null,
    });
    expect(offline.status).toBe('ok');
    expect(offline.checks.find((c) => c.id === 'ops.schedules-paused-by-failure')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('exits non-zero under --strict when a schedule is consecutive-failure paused (issue #2425)', async () => {
    const run = commandRunner(happyFixtures());
    const deps = {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeSchedulesPausedByFailure: async () => ({
        schedules: [
          { id: 'sched-lucy', name: 'Lucy orchestrator', consecutiveFailures: 3 },
        ],
      }),
      out: { log: () => {}, error: () => {} },
    };

    expect(await runDoctorCli(['--json'], deps)).toBe(0);
    expect(await runDoctorCli(['--json', '--strict'], deps)).toBe(1);
  });

  it('parseSchedulesPausedByFailureHealthBody reads schedules.schedulesPausedByFailure (issue #2425)', () => {
    expect(parseSchedulesPausedByFailureHealthBody({
      schedules: {
        schedulerHealthy: true,
        schedulesPausedByFailure: [
          { id: 'sched-a', name: 'Lucy orchestrator', consecutiveFailures: 3 },
          { id: 'sched-b', name: 'Idea scout', consecutiveFailures: 8.9 },
          { id: 'sched-c', name: '', consecutiveFailures: Number.NaN },
          { id: 'sched-d' },
          { name: 'missing-id', consecutiveFailures: 1 },
          { id: '', name: 'empty-id' },
          12,
        ],
      },
    })).toEqual({
      schedules: [
        { id: 'sched-a', name: 'Lucy orchestrator', consecutiveFailures: 3 },
        { id: 'sched-b', name: 'Idea scout', consecutiveFailures: 8 },
        { id: 'sched-c', name: 'sched-c', consecutiveFailures: 0 },
        { id: 'sched-d', name: 'sched-d', consecutiveFailures: 0 },
      ],
    });
    // Health omits the array when none are paused — treat as empty, not skip.
    expect(parseSchedulesPausedByFailureHealthBody({
      schedules: { schedulerHealthy: true },
    })).toEqual({ schedules: [] });
    expect(parseSchedulesPausedByFailureHealthBody({})).toEqual({ schedules: [] });
    expect(parseSchedulesPausedByFailureHealthBody(null)).toBeNull();
    expect(parseSchedulesPausedByFailureHealthBody({
      schedules: { schedulesPausedByFailure: 'not-an-array' },
    })).toBeNull();
    // Malformed schedules block → skip (do not invent a clean fleet).
    expect(parseSchedulesPausedByFailureHealthBody({
      schedules: 'not-an-object',
    })).toBeNull();
  });

  it('WARNs on ops.dead-man-self-heal when escalated with zero successes (issue #3248)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 3, successes: 0, escalated: true, class: 'auth_expired' },
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.dead-man-self-heal');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('escalated with zero successes'),
    });
    expect(check?.summary).toContain('attempts=3');
    expect(check?.summary).toContain('successes=0');
    expect(check?.summary).toContain('class=auth_expired');
    expect(check?.detail).toContain('schedules.deadManSelfHeal');
    expect(check?.recommendedAction).toContain('kookr schedule enable');
    expect(check?.recommendedAction).toContain('grok login --device-code');
    expect(check?.recommendedAction).toMatch(/do not auto-resume/i);

    // Cap=0 escalate publishes attempts=0, successes=0, escalated=true.
    const capZero = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 0, successes: 0, escalated: true },
      }),
    });
    expect(capZero.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'warn',
      required: false,
    });

    // Lifetime successes>0 with a later escalated episode still WARNs — successes
    // is cumulative, escalated is the in-flight episode (schedule-dead-man stats).
    const laterEpisode = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 4, successes: 1, escalated: true },
      }),
    });
    expect(laterEpisode.ok).toBe(true);
    expect(laterEpisode.status).toBe('warn');
    expect(laterEpisode.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('escalated'),
    });
    expect(laterEpisode.checks.find((c) => c.id === 'ops.dead-man-self-heal')?.summary)
      .toContain('successes=1');
  });

  it('keeps ops.dead-man-self-heal green when the field is absent, recovered, or probe offline (issue #3248)', async () => {
    const run = commandRunner(happyFixtures());

    const absent = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () =>
        parseDeadManSelfHealHealthBody({ schedules: { schedulerHealthy: true } }),
    });
    expect(absent.status).toBe('ok');
    expect(absent.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('field absent'),
    });

    const recovered = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 4, successes: 1, escalated: false },
      }),
    });
    expect(recovered.status).toBe('ok');
    expect(recovered.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('successes=1'),
    });

    const notEscalated = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 1, successes: 0, escalated: false },
      }),
    });
    expect(notEscalated.status).toBe('ok');
    expect(notEscalated.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('not escalated'),
    });
    expect(notEscalated.checks.find((c) => c.id === 'ops.dead-man-self-heal')?.summary)
      .toContain('attempts=1');

    const offline = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => null,
    });
    expect(offline.status).toBe('ok');
    expect(offline.checks.find((c) => c.id === 'ops.dead-man-self-heal')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('probe skipped'),
    });
  });

  it('exits non-zero under --strict when dead-man self-heal escalated with zero successes (issue #3248)', async () => {
    const run = commandRunner(happyFixtures());
    const deps = {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeDeadManSelfHeal: async () => ({
        deadManSelfHeal: { attempts: 3, successes: 0, escalated: true },
      }),
      out: { log: () => {}, error: () => {} },
    };

    expect(await runDoctorCli(['--json'], deps)).toBe(0);
    expect(await runDoctorCli(['--json', '--strict'], deps)).toBe(1);
  });

  it('parseDeadManSelfHealHealthBody reads schedules.deadManSelfHeal (issue #3248)', () => {
    expect(parseDeadManSelfHealHealthBody({
      schedules: {
        schedulerHealthy: true,
        deadManSelfHeal: {
          attempts: 3,
          successes: 0,
          escalated: true,
          class: 'auth_expired',
        },
      },
    })).toEqual({
      deadManSelfHeal: {
        attempts: 3,
        successes: 0,
        escalated: true,
        class: 'auth_expired',
      },
    });
    expect(parseDeadManSelfHealHealthBody({
      schedules: {
        deadManSelfHeal: { attempts: 4.9, successes: 1, escalated: false, class: 'other' },
      },
    })).toEqual({
      deadManSelfHeal: { attempts: 4, successes: 1, escalated: false },
    });
    // Health omits the field until self-heal has acted — silent OK, not skip.
    expect(parseDeadManSelfHealHealthBody({
      schedules: { schedulerHealthy: true },
    })).toEqual({ deadManSelfHeal: null });
    expect(parseDeadManSelfHealHealthBody({})).toEqual({ deadManSelfHeal: null });
    expect(parseDeadManSelfHealHealthBody(null)).toBeNull();
    expect(parseDeadManSelfHealHealthBody({
      schedules: { deadManSelfHeal: 'not-an-object' },
    })).toBeNull();
    expect(parseDeadManSelfHealHealthBody({
      schedules: 'not-an-object',
    })).toBeNull();
    expect(parseDeadManSelfHealHealthBody({
      schedules: { deadManSelfHeal: { attempts: 3, successes: 0 } },
    })).toBeNull();
    expect(parseDeadManSelfHealHealthBody({
      schedules: { deadManSelfHeal: { successes: 0, escalated: true } },
    })).toBeNull();
    expect(parseDeadManSelfHealHealthBody({
      schedules: { deadManSelfHeal: { attempts: 3, escalated: true } },
    })).toBeNull();
  });

  it('WARNs on ops.maintenance-prune only when switched off (issue #2080; on by default since #3937)', async () => {
    const run = commandRunner(happyFixtures());

    const unset = await buildDoctorJsonReport({
      env: { KOOKR_RESOURCE_WATCHDOG: '1' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });
    expect(unset.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('scheduled every 24h'),
    });

    const off = await buildDoctorJsonReport({
      env: { KOOKR_RESOURCE_WATCHDOG: '1', KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: 'off' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });
    expect(off.ok).toBe(true);
    expect(off.status).toBe('warn');
    expect(off.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'warn',
      required: false,
      summary: 'scheduled data-dir prune is disabled',
      recommendedAction: expect.stringContaining('Unset KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS'),
    });

    const zero = await buildDoctorJsonReport({
      env: { KOOKR_RESOURCE_WATCHDOG: '1', KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '0' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });
    expect(zero.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'warn',
      summary: 'scheduled data-dir prune is disabled',
    });
  });

  it('reports ops.maintenance-prune ok when interval > 0 (issue #2080)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('scheduled every 24h'),
    });
  });

  it('enriches ops.maintenance-prune ok with timer-health lastFiredAt when probed', async () => {
    const run = commandRunner(happyFixtures());

    const withFire = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeMaintenancePruneTimer: async () => ({ lastFiredAt: '2026-08-04T12:00:00.000Z' }),
    });
    expect(withFire.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('lastFiredAt=2026-08-04T12:00:00.000Z'),
    });

    const notYet = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeMaintenancePruneTimer: async () => ({ lastFiredAt: null }),
    });
    expect(notYet.checks.find((c) => c.id === 'ops.maintenance-prune')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('not fired yet'),
    });
  });

  it('WARNs on ops.prod-smoke-tick when alert artifact has consecutiveFailures (issue #2035)', async () => {
    const run = commandRunner(happyFixtures());
    const alert: AlertArtifact = {
      schemaVersion: 'prod-smoke-alert.v1',
      status: 'alert',
      generatedAt: '2026-08-04T02:10:11.278Z',
      firstFailedAt: '2026-07-28T15:45:37.810Z',
      consecutiveFailures: 113,
      failingChecks: ['version-probe'],
      checks: [
        { name: 'ready', ok: true, detail: 'ok' },
        { name: 'version-probe', ok: false, detail: 'invalid adapter version' },
      ],
    };

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/tmp/kookr-doctor-smoke-fixture' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      readProdSmokeTickAlert: (path) => {
        expect(path).toBe(join('/tmp/kookr-doctor-smoke-fixture', 'prod-smoke-tick-alert.json'));
        return alert;
      },
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'ops.prod-smoke-tick')).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('consecutiveFailures=113'),
    });
    expect(report.checks.find((c) => c.id === 'ops.prod-smoke-tick')?.summary).toContain(
      'failingChecks=[version-probe]',
    );
  });

  it('does not WARN when prod-smoke-tick artifact is missing or status=ok', async () => {
    const run = commandRunner(happyFixtures());

    const missing = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      readProdSmokeTickAlert: () => null,
    });
    expect(missing.status).toBe('ok');
    expect(missing.checks.find((c) => c.id === 'ops.prod-smoke-tick')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('no alert artifact'),
    });

    const healthy: AlertArtifact = {
      schemaVersion: 'prod-smoke-alert.v1',
      status: 'ok',
      generatedAt: '2026-08-04T02:10:11.278Z',
      consecutiveFailures: 0,
      failingChecks: [],
      checks: [{ name: 'ready', ok: true, detail: 'ok' }],
    };
    const okReport = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      readProdSmokeTickAlert: () => healthy,
    });
    expect(okReport.status).toBe('ok');
    expect(okReport.checks.find((c) => c.id === 'ops.prod-smoke-tick')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('status=ok'),
    });
  });

  it('reads a real temp alert fixture from disk (no injected reader)', async () => {
    const run = commandRunner(happyFixtures());
    const dir = mkdtempSync(join(tmpdir(), 'kookr-doctor-smoke-'));
    const alertPath = join(dir, 'prod-smoke-tick-alert.json');
    const artifact: AlertArtifact = {
      schemaVersion: 'prod-smoke-alert.v1',
      status: 'alert',
      generatedAt: '2026-08-01T00:00:00.000Z',
      firstFailedAt: '2026-07-28T00:00:00.000Z',
      consecutiveFailures: 42,
      failingChecks: ['health', 'tasks-latency'],
      checks: [
        { name: 'health', ok: false, detail: 'timeout' },
        { name: 'tasks-latency', ok: false, detail: 'slow' },
      ],
    };
    writeFileSync(alertPath, `${JSON.stringify(artifact, null, 2)}\n`);

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: dir },
      commandRunner: run,
      access: async () => {},
      probeResourceWatchdogEnabled: async () => null,
      probeHungSuspectReclaim: async () => null,
      probeDeadManSelfHeal: async () => null,
      probeMaintenancePruneTimer: async () => null,
      probeGithubScannerStatus: async () => null,
      // Stub node-pty so this disk-path test stays hermetic and never loads the
      // real native binding (issue #3068). hermeticOps is deliberately not
      // spread here — it would override the intentional readProdSmokeTickAlert
      // omission that exercises the default on-disk alert path.
      loadNodePty: async () => ({ spawn: () => {} }) as unknown,
      // intentionally no readProdSmokeTickAlert — exercises default disk path
    });

    expect(report.status).toBe('warn');
    const smoke = report.checks.find((c) => c.id === 'ops.prod-smoke-tick');
    expect(smoke).toMatchObject({
      status: 'warn',
      required: false,
    });
    expect(smoke?.summary).toContain('consecutiveFailures=42');
    expect(smoke?.summary).toContain('failingChecks=[health, tasks-latency]');
  });

  it('exits non-zero on advisory WARN only when --strict is set', async () => {
    const run = commandRunner(happyFixtures());
    const alert: AlertArtifact = {
      schemaVersion: 'prod-smoke-alert.v1',
      status: 'alert',
      generatedAt: '2026-08-04T02:10:11.278Z',
      consecutiveFailures: 5,
      failingChecks: ['ready'],
      checks: [{ name: 'ready', ok: false, detail: 'down' }],
    };
    const deps = {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      readProdSmokeTickAlert: () => alert,
      out: { log: () => {}, error: () => {} },
    };

    expect(await runDoctorCli(['--json'], deps)).toBe(0);
    expect(await runDoctorCli(['--json', '--strict'], deps)).toBe(1);
  });

  it('keeps KB doctor failures advisory and uses the launch dependency taxonomy', async () => {
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['kb', ['doctor', '--format=json']])]: {
        exitCode: 1,
        stdout: JSON.stringify({
          status: 'error',
          checks: [{ name: 'index', status: 'error', detail: 'FAISS index has no chunks' }],
        }),
      },
    });

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });
    const kb = report.checks.find((check) => check.id === 'launch.kb-doctor');

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    expect(kb).toMatchObject({
      status: 'warn',
      required: false,
      summary: 'KB dependency preflight failed: index',
    });
    expect(kb?.recommendedAction).toContain('knowledge-base index');
  });

  it('fails when required runtime checks fail', async () => {
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['node', ['--version']])]: { stdout: 'v20.0.0\n' },
    });

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    expect(report.ok).toBe(false);
    expect(report.status).toBe('fail');
    expect(report.checks.find((check) => check.id === 'runtime.node')).toMatchObject({
      status: 'fail',
      required: true,
    });
  });

  it('rejects Node.js 22.11.0 and accepts 22.12.0 for runtime.node (#4710)', async () => {
    const belowFloor = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner({
        ...happyFixtures(),
        [JSON.stringify(['node', ['--version']])]: { stdout: 'v22.11.0\n' },
      }),
      access: async () => {},
      ...hermeticOps,
    });
    expect(belowFloor.ok).toBe(false);
    expect(belowFloor.checks.find((check) => check.id === 'runtime.node')).toMatchObject({
      status: 'fail',
      required: true,
      summary: 'Node.js v22.11.0 is below the required >= 22.12',
      recommendedAction: 'Install Node.js >= 22.12.',
    });

    const atFloor = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: commandRunner({
        ...happyFixtures(),
        [JSON.stringify(['node', ['--version']])]: { stdout: 'v22.12.0\n' },
      }),
      access: async () => {},
      ...hermeticOps,
    });
    expect(atFloor.checks.find((check) => check.id === 'runtime.node')).toMatchObject({
      status: 'ok',
      required: true,
      summary: 'v22.12.0 satisfies >= 22.12',
    });
  });

  it('reports runtime.persistence ok when the resolved data dir is writable', async () => {
    const run = commandRunner(happyFixtures());
    const calls: Array<{ path: string; mode?: number }> = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/srv/kookr-data' },
      commandRunner: run,
      access: async (path: string, mode?: number) => {
        calls.push({ path, mode });
      },
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({
      status: 'ok',
      required: true,
      category: 'runtime',
    });
    expect(check?.summary).toContain('/srv/kookr-data');
    // Actually probed the resolved data dir with W_OK — not merely defaulted to ok.
    expect(calls).toContainEqual({ path: '/srv/kookr-data', mode: constants.W_OK });
    expect(report.ok).toBe(true);
  });

  it('reports runtime.persistence as advisory warn (not a fresh-install failure) when the dir is missing but its parent is writable', async () => {
    const run = commandRunner(happyFixtures());
    const calls: Array<{ path: string; mode?: number }> = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/srv/data/.kookr' },
      commandRunner: run,
      access: async (path: string, mode?: number) => {
        calls.push({ path, mode });
        if (path === '/srv/data/.kookr') {
          const err = new Error('no such directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        // Parent '/srv/data' (and the dtach path) resolve → creatable.
      },
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({ status: 'warn', required: false, category: 'runtime' });
    expect(check?.detail).toContain('ENOENT');
    expect(check?.detail).toContain('/srv/data');
    // Probed both the data dir and its parent with W_OK.
    expect(calls).toContainEqual({ path: '/srv/data/.kookr', mode: constants.W_OK });
    expect(calls).toContainEqual({ path: '/srv/data', mode: constants.W_OK });
    // Advisory warn must NOT fail the report — the fresh-install false-positive guard.
    expect(report.ok).toBe(true);
  });

  it('walks up to the nearest existing ancestor: nested missing intermediate dirs are still creatable (warn, not fail)', async () => {
    const run = commandRunner(happyFixtures());
    const probed: string[] = [];

    const report = await buildDoctorJsonReport({
      // The server creates the whole chain with mkdirSync(recursive), so a
      // missing intermediate dir under a writable mount must not hard-fail.
      env: { ...opsOkEnv, KOOKR_DIR: '/srv/newmount/sub/.kookr' },
      commandRunner: run,
      access: async (path: string) => {
        probed.push(path);
        // Data dir and its immediate parent are missing; the mount is writable.
        if (path === '/srv/newmount/sub/.kookr' || path === '/srv/newmount/sub') {
          const err = new Error('missing') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        // '/srv/newmount' (and dtach) resolve → writable ancestor.
      },
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.detail).toContain('/srv/newmount');
    // Walked data dir → parent → grandparent until a writable ancestor resolved.
    expect(probed).toEqual(
      expect.arrayContaining(['/srv/newmount/sub/.kookr', '/srv/newmount/sub', '/srv/newmount']),
    );
    expect(report.ok).toBe(true);
  });

  it('reports runtime.persistence as a required fail when the dir is missing and its parent is not writable', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/mnt/ro/.kookr' },
      commandRunner: run,
      access: async (path: string) => {
        if (path === '/mnt/ro/.kookr') {
          const err = new Error('missing') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        if (path === '/mnt/ro') {
          const err = new Error('read-only file system') as NodeJS.ErrnoException;
          err.code = 'EROFS';
          throw err;
        }
      },
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({ status: 'fail', required: true, category: 'runtime' });
    expect(check?.summary).toContain('cannot be created');
    expect(check?.summary).toContain('EROFS');
    expect(check?.detail).toContain('/mnt/ro');
    expect(report.ok).toBe(false);
    expect(report.status).toBe('fail');
  });

  it('reports runtime.persistence as a required fail surfacing the errno when the data dir is unwritable', async () => {
    const run = commandRunner(happyFixtures());
    const calls: Array<{ path: string; mode?: number }> = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/mnt/readonly/.kookr' },
      commandRunner: run,
      // Path-aware: dtach (X_OK) still resolves; only the data-dir W_OK probe rejects.
      access: async (path: string, mode?: number) => {
        calls.push({ path, mode });
        if (path === '/mnt/readonly/.kookr') {
          const err = new Error('read-only file system') as NodeJS.ErrnoException;
          err.code = 'EROFS';
          throw err;
        }
      },
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({
      status: 'fail',
      required: true,
      category: 'runtime',
    });
    expect(check?.summary).toContain('EROFS');
    expect(check?.detail).toContain('/mnt/readonly/.kookr');
    expect(check?.detail).toContain('EROFS');
    // Probed the resolved data dir with W_OK — parity with the server readiness check.
    expect(calls).toContainEqual({ path: '/mnt/readonly/.kookr', mode: constants.W_OK });
    // A required storage failure fails the whole report.
    expect(report.ok).toBe(false);
    expect(report.status).toBe('fail');
  });

  it('falls back to a generic errno label when the access rejection carries no code', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/mnt/readonly/.kookr' },
      commandRunner: run,
      access: async (path: string) => {
        if (path === '/mnt/readonly/.kookr') throw new Error('boom');
      },
      ...hermeticOps,
    });

    expect(report.checks.find((c) => c.id === 'runtime.persistence')).toMatchObject({
      status: 'fail',
      summary: expect.stringContaining('unwritable'),
    });
  });

  it('resolves the default ~/.kookr data dir from HOME when KOOKR_DIR is unset', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'runtime.persistence');
    expect(check).toMatchObject({ status: 'ok', required: true });
    expect(check?.summary).toContain('/srv/tester-home/.kookr');
  });

  // --- runtime.settings-mode (issue #2494) -------------------------------------
  it('reports runtime.settings-mode ok when settings.json is owner-only 0600', async () => {
    const run = commandRunner(happyFixtures());
    const paths: string[] = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) => {
        paths.push(path);
        return { mode: 0o100600 }; // regular file, rw-------
      },
    });

    const check = report.checks.find((c) => c.id === 'runtime.settings-mode');
    expect(check).toMatchObject({ status: 'ok', required: false, category: 'runtime' });
    expect(check?.summary).toContain('owner-only');
    expect(check?.summary).toContain('0600');
    // Defaults to settings.json in the resolved data dir (~/.kookr from HOME).
    expect(paths).toContain('/srv/tester-home/.kookr/settings.json');
  });

  it('WARNs on runtime.settings-mode when settings.json is world-readable 0644', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async () => ({ mode: 0o100644 }), // rw-r--r--
    });

    const check = report.checks.find((c) => c.id === 'runtime.settings-mode');
    expect(check).toMatchObject({ status: 'warn', required: false, category: 'runtime' });
    expect(check?.summary).toContain('0644');
    expect(check?.summary).toContain('group/other-accessible');
    expect(check?.detail).toContain('automationKillSwitch');
    expect(check?.recommendedAction).toContain('chmod 600');
    expect(check?.recommendedAction).toContain('/srv/tester-home/.kookr/settings.json');
    // Advisory only: a widened mode never fails the report.
    expect(report.ok).toBe(true);
  });

  it('WARNs on runtime.settings-mode for group-only access (0640)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'darwin',
      statFile: async () => ({ mode: 0o100640 }), // rw-r-----
    });

    expect(report.checks.find((c) => c.id === 'runtime.settings-mode')).toMatchObject({
      status: 'warn',
      summary: expect.stringContaining('0640'),
    });
  });

  it('skips runtime.settings-mode when settings.json is missing (ENOENT)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async () => {
        const err = new Error('no such file') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });

    expect(report.checks.find((c) => c.id === 'runtime.settings-mode')).toBeUndefined();
  });

  it('skips runtime.settings-mode off POSIX (Windows mode bits are not comparable)', async () => {
    const run = commandRunner(happyFixtures());
    let statCalls = 0;

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'win32',
      statFile: async () => {
        statCalls += 1;
        return { mode: 0o100644 };
      },
    });

    expect(report.checks.find((c) => c.id === 'runtime.settings-mode')).toBeUndefined();
    // Never even stats the file off POSIX.
    expect(statCalls).toBe(0);
  });

  it('honours KOOKR_SETTINGS_PATH over the default data-dir settings.json', async () => {
    const run = commandRunner(happyFixtures());
    const paths: string[] = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_SETTINGS_PATH: '/etc/kookr/custom-settings.json' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) => {
        paths.push(path);
        return { mode: 0o100600 };
      },
    });

    expect(paths.filter((p) => p.endsWith('settings.json'))).toEqual([
      '/etc/kookr/custom-settings.json',
    ]);
    expect(report.checks.find((c) => c.id === 'runtime.settings-mode')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('/etc/kookr/custom-settings.json'),
    });
  });

  it('exits non-zero under --strict when settings.json mode is widened', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli(['--json', '--strict'], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      platform: 'linux',
      statFile: async () => ({ mode: 0o100644 }),
      out: { log: (m: string) => logs.push(m), error: () => {} },
    });

    // Advisory WARN → strict exit non-zero, but not a required failure.
    expect(code).toBe(1);
    const body = JSON.parse(logs.join('\n')) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.checks.find((c) => c.id === 'runtime.settings-mode')?.status).toBe('warn');
  });

  it('flags the KOOKR_PORT=auto default-path ambiguity in runtime.settings-mode (issue #2494)', async () => {
    const run = commandRunner(happyFixtures());

    // auto + no explicit KOOKR_DIR / KOOKR_SETTINGS_PATH → the ~/.kookr default may be wrong.
    const ambiguous = await buildDoctorJsonReport({
      env: { KOOKR_RESOURCE_WATCHDOG: '1', KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24', KOOKR_PORT: 'auto' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async () => ({ mode: 0o100600 }),
    });
    const ambiguousCheck = ambiguous.checks.find((c) => c.id === 'runtime.settings-mode');
    expect(ambiguousCheck).toMatchObject({ status: 'ok' });
    expect(ambiguousCheck?.summary).toContain('KOOKR_PORT=auto');
    expect(ambiguousCheck?.summary).toContain('target it precisely');

    // An explicit KOOKR_SETTINGS_PATH removes the ambiguity — no caveat.
    const explicit = await buildDoctorJsonReport({
      env: {
        KOOKR_RESOURCE_WATCHDOG: '1',
        KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24',
        KOOKR_PORT: 'auto',
        KOOKR_SETTINGS_PATH: '/etc/kookr/settings.json',
      },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async () => ({ mode: 0o100600 }),
    });
    const explicitCheck = explicit.checks.find((c) => c.id === 'runtime.settings-mode');
    expect(explicitCheck?.summary).not.toContain('KOOKR_PORT=auto');
  });

  it('exercises the default fs.stat / os.platform wiring against a real settings.json (issue #2494)', async () => {
    const run = commandRunner(happyFixtures());
    const dir = mkdtempSync(join(tmpdir(), 'kookr-doctor-settings-'));
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(settingsPath, '{}\n');
    chmodSync(settingsPath, 0o600);

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_SETTINGS_PATH: settingsPath },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      // Exercise the real default wiring — no statFile / platform injection.
      statFile: undefined,
      platform: undefined,
    });

    const check = report.checks.find((c) => c.id === 'runtime.settings-mode');
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(check).toMatchObject({ status: 'ok', required: false });
      expect(check?.summary).toContain(settingsPath);
      expect(check?.summary).toContain('0600');
    } else {
      // Off POSIX the default os.platform() gate skips the check entirely.
      expect(check).toBeUndefined();
    }
  });

  // --- runtime.data-dir-mode (issue #3303) -------------------------------------
  it('reports runtime.data-dir-mode ok when the port-derived data dir is owner-only 0700', async () => {
    const run = commandRunner(happyFixtures());
    const paths: string[] = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) => {
        paths.push(path);
        return { mode: path.endsWith('settings.json') ? 0o100600 : 0o40700 };
      },
    });

    const check = report.checks.find((c) => c.id === 'runtime.data-dir-mode');
    expect(check).toMatchObject({ status: 'ok', required: false, category: 'runtime' });
    expect(check?.summary).toContain('owner-only');
    expect(check?.summary).toContain('0700');
    expect(paths).toContain('/srv/tester-home/.kookr');
  });

  it('WARNs on runtime.data-dir-mode when the data dir is world-searchable 0755', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) =>
        path.endsWith('settings.json') ? { mode: 0o100600 } : { mode: 0o40755 },
    });

    const check = report.checks.find((c) => c.id === 'runtime.data-dir-mode');
    expect(check).toMatchObject({ status: 'warn', required: false, category: 'runtime' });
    expect(check?.summary).toContain('0755');
    expect(check?.summary).toContain('group/other-accessible');
    expect(check?.detail).toContain('audit journal');
    expect(check?.recommendedAction).toContain('chmod 700');
    expect(check?.recommendedAction).toContain('/srv/tester-home/.kookr');
    // Advisory only: a widened directory mode never fails the report.
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
  });

  it('exits non-zero under --strict when the data dir mode is widened', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli(['--json', '--strict'], {
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) =>
        path.endsWith('settings.json') ? { mode: 0o100600 } : { mode: 0o40755 },
      out: { log: (m: string) => logs.push(m), error: () => {} },
    });

    expect(code).toBe(1);
    const body = JSON.parse(logs.join('\n')) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.checks.find((c) => c.id === 'runtime.data-dir-mode')?.status).toBe('warn');
    expect(body.checks.find((c) => c.id === 'runtime.settings-mode')?.status).toBe('ok');
  });

  it('WARNs on runtime.data-dir-mode for group-only search (0750)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'darwin',
      statFile: async (path: string) =>
        path.endsWith('settings.json') ? { mode: 0o100600 } : { mode: 0o40750 },
    });

    expect(report.checks.find((c) => c.id === 'runtime.data-dir-mode')).toMatchObject({
      status: 'warn',
      summary: expect.stringContaining('0750'),
    });
  });

  it('skips runtime.data-dir-mode when the data dir is missing (ENOENT)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) => {
        if (path.endsWith('settings.json')) return { mode: 0o100600 };
        const err = new Error('no such file') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });

    expect(report.checks.find((c) => c.id === 'runtime.data-dir-mode')).toBeUndefined();
    expect(report.checks.find((c) => c.id === 'runtime.settings-mode')).toMatchObject({
      status: 'ok',
    });
  });

  it('skips runtime.data-dir-mode off POSIX (Windows mode bits are not comparable)', async () => {
    const run = commandRunner(happyFixtures());
    let dataDirStatCalls = 0;

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: '/srv/tester-home' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'win32',
      statFile: async (path: string) => {
        if (!path.endsWith('settings.json')) dataDirStatCalls += 1;
        return { mode: 0o40755 };
      },
    });

    expect(report.checks.find((c) => c.id === 'runtime.data-dir-mode')).toBeUndefined();
    expect(dataDirStatCalls).toBe(0);
  });

  it('stats the port-derived data dir, not KOOKR_DIR (issue #3303)', async () => {
    const run = commandRunner(happyFixtures());
    const paths: string[] = [];

    const report = await buildDoctorJsonReport({
      env: {
        ...opsOkEnv,
        HOME: '/srv/tester-home',
        KOOKR_DIR: '/tmp/wrong-kookr-tree',
        KOOKR_PORT: '4801',
      },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) => {
        paths.push(path);
        return { mode: path.endsWith('settings.json') ? 0o100600 : 0o40700 };
      },
    });

    expect(paths).toContain('/srv/tester-home/.kookr-4801');
    expect(paths).not.toContain('/tmp/wrong-kookr-tree');
    expect(paths).not.toContain('/srv/tester-home/.kookr');
    expect(report.checks.find((c) => c.id === 'runtime.data-dir-mode')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('/srv/tester-home/.kookr-4801'),
    });
  });

  it('flags the KOOKR_PORT=auto default-path ambiguity in runtime.data-dir-mode (issue #3303)', async () => {
    const run = commandRunner(happyFixtures());

    const ambiguous = await buildDoctorJsonReport({
      env: {
        KOOKR_RESOURCE_WATCHDOG: '1',
        KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24',
        KOOKR_PORT: 'auto',
        HOME: '/srv/tester-home',
      },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) =>
        path.endsWith('settings.json') ? { mode: 0o100600 } : { mode: 0o40700 },
    });
    const ambiguousCheck = ambiguous.checks.find((c) => c.id === 'runtime.data-dir-mode');
    expect(ambiguousCheck).toMatchObject({ status: 'ok' });
    expect(ambiguousCheck?.summary).toContain('KOOKR_PORT=auto');
    expect(ambiguousCheck?.summary).toContain('target it precisely');
    expect(ambiguousCheck?.summary).toContain('/srv/tester-home/.kookr');

    const explicit = await buildDoctorJsonReport({
      env: {
        KOOKR_RESOURCE_WATCHDOG: '1',
        KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS: '24',
        KOOKR_PORT: '4801',
        HOME: '/srv/tester-home',
      },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
      statFile: async (path: string) =>
        path.endsWith('settings.json') ? { mode: 0o100600 } : { mode: 0o40700 },
    });
    const explicitCheck = explicit.checks.find((c) => c.id === 'runtime.data-dir-mode');
    expect(explicitCheck?.summary).toContain('/srv/tester-home/.kookr-4801');
    expect(explicitCheck?.summary).not.toContain('KOOKR_PORT=auto');
  });

  it('exercises the default fs.stat / os.platform wiring against a real data dir (issue #3303)', async () => {
    const run = commandRunner(happyFixtures());
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-datadir-home-'));
    const dataDir = join(home, '.kookr');
    mkdirSync(dataDir);
    chmodSync(dataDir, 0o700);

    try {
      const report = await buildDoctorJsonReport({
        env: { ...opsOkEnv, HOME: home },
        commandRunner: run,
        access: async () => {},
        ...hermeticOps,
        // Exercise the real default wiring — no statFile / platform injection.
        statFile: undefined,
        platform: undefined,
      });

      const check = report.checks.find((c) => c.id === 'runtime.data-dir-mode');
      if (process.platform === 'linux' || process.platform === 'darwin') {
        expect(check).toMatchObject({ status: 'ok', required: false });
        expect(check?.summary).toContain(dataDir);
        expect(check?.summary).toContain('0700');
      } else {
        expect(check).toBeUndefined();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // --- ops.systemd-unit (issue #2493) ------------------------------------------
  function systemctlFixtures(isActive: { stdout?: string; exitCode?: number }) {
    return {
      ...happyFixtures(),
      [JSON.stringify(['systemctl', ['--version']])]: { stdout: 'systemd 255\n' },
      [JSON.stringify(['systemctl', ['--user', 'is-active', 'kookr.service']])]: isActive,
    };
  }

  it('reports ops.systemd-unit ok when the user unit is active on Linux (issue #2493)', async () => {
    const run = commandRunner(systemctlFixtures({ stdout: 'active\n', exitCode: 0 }));

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'ops.systemd-unit')).toMatchObject({
      status: 'ok',
      required: false,
      category: 'ops',
      summary: expect.stringContaining('kookr.service is active'),
    });
  });

  it('WARNs on ops.systemd-unit when the user unit is inactive on Linux (issue #2493)', async () => {
    const run = commandRunner(systemctlFixtures({ stdout: 'inactive\n', exitCode: 3 }));

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
    });

    // Advisory only — a dead unit never flips the report to fail.
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.systemd-unit');
    expect(check).toMatchObject({ status: 'warn', required: false, category: 'ops' });
    expect(check?.summary).toContain('inactive');
    expect(check?.summary).toContain('unsupervised');
    expect(check?.detail).toContain('systemctl --user is-active kookr.service');
    expect(check?.recommendedAction).toContain('systemctl --user enable --now kookr.service');
    expect(check?.recommendedAction).toContain('deploy/server/kookr.service');
  });

  it.each(['failed', 'activating', 'unknown'])(
    'WARNs on ops.systemd-unit for non-active state %s (issue #2493)',
    async (state) => {
      // is-active reports these (exit 3) for crashed / transient / not-loaded units;
      // anything other than exactly "active" is treated as unsupervised.
      const run = commandRunner(systemctlFixtures({ stdout: `${state}\n`, exitCode: 3 }));

      const report = await buildDoctorJsonReport({
        env: { ...opsOkEnv },
        commandRunner: run,
        access: async () => {},
        ...hermeticOps,
        platform: 'linux',
      });

      expect(report.ok).toBe(true);
      const check = report.checks.find((c) => c.id === 'ops.systemd-unit');
      expect(check).toMatchObject({ status: 'warn', required: false });
      expect(check?.summary).toContain(state);
      expect(check?.summary).toContain('unsupervised');
    },
  );

  it('WARNs on ops.systemd-unit via the empty-state fallback when is-active fails to report (issue #2493)', async () => {
    // systemctl exists (--version ok) but the is-active call errors with no stdout —
    // e.g. a rejected spawn routed through commandErrorResult (stdout: ''). The
    // fallback strings must still produce a sensible WARN, not "kookr.service is ;".
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['systemctl', ['--version']])]: { stdout: 'systemd 255\n' },
      // No is-active fixture → the runner resolves { stdout: '', exitCode: 1 }.
    });

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
    });

    const check = report.checks.find((c) => c.id === 'ops.systemd-unit');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain('not active');
    expect(check?.summary).not.toContain('is ;');
    expect(check?.detail).toContain('a non-active state');
  });

  it('skips ops.systemd-unit when systemctl is not on PATH (pid-file hosts) (issue #2493)', async () => {
    // happyFixtures has no systemctl entry → the --version probe returns exitCode 1.
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux',
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'ops.systemd-unit')).toBeUndefined();
  });

  it('skips ops.systemd-unit off Linux without probing systemctl (issue #2493)', async () => {
    const run = commandRunner(systemctlFixtures({ stdout: 'active\n', exitCode: 0 }));

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'darwin',
    });

    expect(report.checks.find((c) => c.id === 'ops.systemd-unit')).toBeUndefined();
    // Never even shells out to systemctl off Linux.
    expect(run).not.toHaveBeenCalledWith('systemctl', expect.anything(), expect.anything());
  });

  it('exits non-zero under --strict when the systemd user unit is inactive (issue #2493)', async () => {
    const run = commandRunner(systemctlFixtures({ stdout: 'inactive\n', exitCode: 3 }));
    const deps = {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      platform: 'linux' as NodeJS.Platform,
      out: { log: () => {}, error: () => {} },
    };

    expect(await runDoctorCli(['--json'], deps)).toBe(0);
    expect(await runDoctorCli(['--json', '--strict'], deps)).toBe(1);
  });

  it('accepts system dtach when the vendored binary is unavailable', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      // Path-aware: only the vendored dtach probe rejects. The persistence
      // W_OK probe (shared `access` dep) still resolves, so it stays green.
      env: { ...opsOkEnv, KOOKR_DIR: '/tmp/kookr-doctor-writable' },
      commandRunner: run,
      access: async (path: string) => {
        if (path.includes('dtach')) throw new Error('missing vendored dtach');
      },
      ...hermeticOps,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.id === 'runtime.dtach')).toMatchObject({
      status: 'ok',
      summary: 'system dtach is available on PATH',
    });
  });

  it('finds vendored dtach from packageRoot when invoked outside the Kookr repo checkout', async () => {
    const run = commandRunner(happyFixtures({
      dtach: { exitCode: 127, stdout: '', stderr: 'not found' },
    }));
    const probedPaths: string[] = [];

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, KOOKR_DIR: '/tmp/kookr-doctor-writable' },
      cwd: '/tmp/unrelated-user-project',
      packageRoot: '/opt/kookr-install',
      commandRunner: run,
      access: async (path: string) => {
        probedPaths.push(path);
        if (path === '/opt/kookr-install/vendor/dtach/dtach') return;
        if (path.includes('dtach')) throw new Error('ENOENT');
      },
      ...hermeticOps,
    });

    expect(report.ok).toBe(true);
    expect(probedPaths).toContain('/opt/kookr-install/vendor/dtach/dtach');
    expect(report.checks.find((check) => check.id === 'runtime.dtach')).toMatchObject({
      status: 'ok',
      summary: 'vendor/dtach/dtach is executable',
    });
  });

  it('prints JSON and returns an exit code based on required failures', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];
    const errors: string[] = [];

    const code = await runDoctorCli(['--json'], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: (msg: string) => errors.push(msg),
      },
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: true, status: 'ok' });
  });

  it('returns exit code 1 and JSON fail status when a required check fails', async () => {
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['node', ['--version']])]: { stdout: 'v20.0.0\n' },
    });
    const logs: string[] = [];

    const code = await runDoctorCli(['--json'], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, status: 'fail' });
  });

  it('WARNs on agent.grok-auth when grok is present but auth.json is missing (issue #2451)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-grok-missing-'));
    const report = await doctorWithGrokHome(home);
    const check = report.checks.find((c) => c.id === 'agent.grok-auth');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: 'Grok authentication is missing',
    });
    expect(check?.recommendedAction).toContain('grok login --device-code');
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
  });

  it('WARNs on agent.grok-auth when grok is present but auth.json is expired (issue #2451)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-grok-expired-'));
    writeGrokAuthFixture(home, usableGrokAuthJson({ expires_at: '2026-08-13T11:00:00Z' }));
    const report = await doctorWithGrokHome(home);
    const check = report.checks.find((c) => c.id === 'agent.grok-auth');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: 'Grok authentication is expired (2026-08-13T11:00:00Z)',
    });
    expect(check?.recommendedAction).toContain('grok login --device-code');
    expect(JSON.stringify(check)).not.toContain('must-not-leak-access');
    expect(JSON.stringify(check)).not.toContain('must-not-leak-refresh');
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
  });

  it('WARNs on agent.grok-auth when grok is present but auth.json is invalid (issue #2451)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-grok-invalid-'));
    writeGrokAuthFixture(home, usableGrokAuthJson({ expires_at: 'not-a-date' }));
    const report = await doctorWithGrokHome(home);
    const check = report.checks.find((c) => c.id === 'agent.grok-auth');
    expect(check).toMatchObject({
      status: 'warn',
      required: false,
      summary: 'Grok authentication is invalid',
    });
    expect(check?.recommendedAction).toContain('grok login --device-code');
    expect(JSON.stringify(check)).not.toContain('must-not-leak-access');
    expect(JSON.stringify(check)).not.toContain('must-not-leak-refresh');
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
  });

  it('reports agent.grok-auth ok when grok is present and auth.json is usable (issue #2451)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-grok-ok-'));
    writeGrokAuthFixture(home, usableGrokAuthJson());
    const report = await doctorWithGrokHome(home);
    const check = report.checks.find((c) => c.id === 'agent.grok-auth');
    expect(check).toMatchObject({
      status: 'ok',
      required: false,
    });
    expect(JSON.stringify(check)).not.toContain('must-not-leak-access');
    expect(JSON.stringify(check)).not.toContain('must-not-leak-refresh');
    expect(report.status).toBe('ok');
  });

  it('omits agent.grok-auth when grok is not on PATH and KOOKR_GROK_BIN is unset (issue #2451)', async () => {
    const run = commandRunner(happyFixtures());

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    expect(report.checks.find((c) => c.id === 'agent.grok-auth')).toBeUndefined();
  });

  it('FAILs agent.grok-auth when KOOKR_GROK_BIN is set and auth.json is missing (issue #2451)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kookr-doctor-grok-fail-'));
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['/opt/grok', ['--version']])]: { stdout: '1.0.0\n' },
    });

    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: home, KOOKR_GROK_BIN: '/opt/grok' },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    const check = report.checks.find((c) => c.id === 'agent.grok-auth');
    expect(check).toMatchObject({
      status: 'fail',
      required: true,
      summary: 'Grok authentication is missing',
    });
    expect(check?.recommendedAction).toContain('grok login --device-code');
    expect(report.ok).toBe(false);
    expect(report.status).toBe('fail');
  });

  it('reports ops.http-latency ok when both endpoints are under budget (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap(),
    });

    expect(report).toMatchObject({ ok: true, status: 'ok' });
    expect(report.checks.find((c) => c.id === 'ops.http-latency')).toMatchObject({
      status: 'ok',
      required: false,
      summary: expect.stringContaining('GET /api/ready 20ms'),
    });
    expect(report.checks.find((c) => c.id === 'ops.http-latency')?.summary)
      .toContain('GET /api/health 80ms');

    // Health between the ready budget and the health budget must stay OK.
    // If classification reused the 500ms ready budget for health, 800ms would WARN.
    const midHealth = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        health: { elapsedMs: 800, status: 200, timedOut: false },
      }),
    });
    expect(midHealth).toMatchObject({ ok: true, status: 'ok' });
    expect(midHealth.checks.find((c) => c.id === 'ops.http-latency')).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('GET /api/health 800ms (budget 2000ms)'),
    });
    expect(midHealth.checks.find((c) => c.id === 'ops.http-latency')?.summary)
      .not.toContain('exceeds');
  });

  it('WARNs on ops.http-latency when ready exceeds 500ms (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        ready: { elapsedMs: 612, status: 200, timedOut: false },
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.http-latency');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain('GET /api/ready 612ms exceeds 500ms budget');
    expect(check?.summary).toContain('GET /api/health 80ms');
    expect(check?.recommendedAction).toContain('hung-HTTP');
  });

  it('WARNs on ops.http-latency and skips health when ready times out (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => ({
        ready: { elapsedMs: HTTP_READY_BUDGET_MS, timedOut: true },
        health: null,
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    const check = report.checks.find((c) => c.id === 'ops.http-latency');
    expect(check).toMatchObject({ status: 'warn', required: false });
    expect(check?.summary).toContain('GET /api/ready timed out after 500ms');
    expect(check?.summary).toContain('GET /api/health skipped because GET /api/ready timed out');
  });

  it('WARNs on ops.http-latency when health exceeds 2s or times out (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());

    const slow = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        health: { elapsedMs: 2_400, status: 200, timedOut: false },
      }),
    });
    expect(slow.ok).toBe(true);
    expect(slow.status).toBe('warn');
    expect(slow.checks.find((c) => c.id === 'ops.http-latency')?.summary)
      .toContain('GET /api/health 2400ms exceeds 2000ms budget');

    const timedOut = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        health: { elapsedMs: HTTP_HEALTH_BUDGET_MS, timedOut: true },
      }),
    });
    expect(timedOut.ok).toBe(true);
    expect(timedOut.status).toBe('warn');
    expect(timedOut.checks.find((c) => c.id === 'ops.http-latency')?.summary)
      .toContain('GET /api/health timed out after 2000ms');
  });

  it('WARNs on ops.http-latency for 5xx without failing required checks (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        ready: { elapsedMs: 40, status: 503, timedOut: false },
      }),
    });

    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'ops.http-latency')).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('GET /api/ready returned 503 in 40ms'),
    });
  });

  it('probeLiveHttpLatency skips with no API base and short-circuits health on ready timeout (issue #2496)', async () => {
    await expect(probeLiveHttpLatency({})).resolves.toBeNull();

    const calls: string[] = [];
    const timedOut = await probeLiveHttpLatency(
      { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      {
        nowMs: () => 0,
        fetchFn: async (url) => {
          calls.push(String(url));
          const err = new Error('aborted');
          err.name = 'TimeoutError';
          throw err;
        },
      },
    );
    expect(timedOut).toEqual({
      ready: { elapsedMs: 0, timedOut: true, error: 'aborted' },
      health: null,
    });
    expect(calls).toEqual(['http://127.0.0.1:4800/api/ready']);

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const okCalls: string[] = [];
    try {
      const bothOk = await probeLiveHttpLatency(
        { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800/', KOOKR_API_TOKEN: '  secret  ' },
        {
          nowMs: () => 0,
          fetchFn: async (url, init) => {
            okCalls.push(String(url));
            expect((init?.headers as Record<string, string> | undefined)?.Authorization)
              .toBe('Bearer secret');
            expect(init?.signal).toBeDefined();
            return new Response('ok', { status: 200 });
          },
        },
      );
      expect(okCalls).toEqual([
        'http://127.0.0.1:4800/api/ready',
        'http://127.0.0.1:4800/api/health',
      ]);
      expect(bothOk).toEqual({
        ready: { elapsedMs: 0, status: 200, timedOut: false },
        health: { elapsedMs: 0, status: 200, timedOut: false },
      });
      expect(timeoutSpy.mock.calls.map((call) => call[0])).toEqual([
        HTTP_READY_BUDGET_MS,
        HTTP_HEALTH_BUDGET_MS,
      ]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('measureHttpLatency records elapsed, 5xx, and TimeoutError (issue #2496)', async () => {
    let t = 0;
    const ok = await measureHttpLatency({
      fetchFn: async () => {
        t += 42;
        return new Response('ok', { status: 200 });
      },
      nowMs: () => t,
      url: 'http://127.0.0.1:4800/api/ready',
      timeoutMs: HTTP_READY_BUDGET_MS,
      headers: {},
    });
    expect(ok).toEqual({ elapsedMs: 42, status: 200, timedOut: false });

    const serverError = await measureHttpLatency({
      fetchFn: async () => new Response('nope', { status: 500 }),
      nowMs: () => 0,
      url: 'http://127.0.0.1:4800/api/health',
      timeoutMs: HTTP_HEALTH_BUDGET_MS,
      headers: {},
    });
    expect(serverError).toEqual({ elapsedMs: 0, status: 500, timedOut: false });

    const timeout = await measureHttpLatency({
      fetchFn: async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      },
      nowMs: () => 0,
      url: 'http://127.0.0.1:4800/api/ready',
      timeoutMs: HTTP_READY_BUDGET_MS,
      headers: {},
    });
    expect(timeout.timedOut).toBe(true);
    expect(timeout.status).toBeUndefined();

    const refused = await measureHttpLatency({
      fetchFn: async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      },
      nowMs: () => 0,
      url: 'http://127.0.0.1:4800/api/ready',
      timeoutMs: HTTP_READY_BUDGET_MS,
      headers: {},
    });
    expect(refused).toMatchObject({ elapsedMs: 0, timedOut: false });
    expect(refused.status).toBeUndefined();
    expect(refused.error).toContain('fetch failed');
  });

  it('formatHttpLatencyEndpoint names timeout, 5xx, slow, and ok cases (issue #2496)', () => {
    expect(formatHttpLatencyEndpoint('GET /api/ready', { elapsedMs: 500, timedOut: true }, 500))
      .toBe('GET /api/ready timed out after 500ms (budget 500ms)');
    expect(formatHttpLatencyEndpoint('GET /api/ready', { elapsedMs: 40, status: 503, timedOut: false }, 500))
      .toBe('GET /api/ready returned 503 in 40ms');
    expect(formatHttpLatencyEndpoint('GET /api/health', { elapsedMs: 2400, status: 200, timedOut: false }, 2000))
      .toBe('GET /api/health 2400ms exceeds 2000ms budget');
    expect(formatHttpLatencyEndpoint('GET /api/ready', { elapsedMs: 20, status: 200, timedOut: false }, 500))
      .toBe('GET /api/ready 20ms (budget 500ms)');
    expect(formatHttpLatencyEndpoint('GET /api/ready', { elapsedMs: 12, timedOut: false, error: 'fetch failed' }, 500))
      .toBe('GET /api/ready unreachable after 12ms');
  });

  it('WARNs on ops.http-latency when the live API is unreachable (issue #2496)', async () => {
    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      probeHttpLatency: async () => httpLatencySnap({
        ready: { elapsedMs: 8, timedOut: false, error: 'fetch failed' },
        health: { elapsedMs: 4, timedOut: false, error: 'fetch failed' },
      }),
    });
    expect(report.ok).toBe(true);
    expect(report.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'ops.http-latency')).toMatchObject({
      status: 'warn',
      required: false,
      summary: expect.stringContaining('GET /api/ready unreachable after 8ms'),
    });
  });

  it('documents every doctor check id in docs/reference/cli.md (anti-drift)', async () => {
    const cliMd = readFileSync(join(process.cwd(), 'docs/reference/cli.md'), 'utf8');
    expect(cliMd).toContain('## `kookr doctor`');

    const run = commandRunner(happyFixtures());
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
    });

    for (const check of report.checks) {
      expect(cliMd, `missing doctor check id ${check.id} in docs/reference/cli.md`).toContain(check.id);
    }
    for (const id of DOCUMENTED_DOCTOR_CHECK_IDS) {
      expect(cliMd, `missing documented doctor check id ${id} in docs/reference/cli.md`).toContain(id);
    }
  });
});

describe('kookr doctor codex resolution from the server .env (issue #3413)', () => {
  const FORK_PATH = '/opt/kookr/codex-fork';

  function codexFixtures(forkHelp: string) {
    return {
      ...happyFixtures(),
      // The server's resolved binary. The stock `codex` first on the CLI's PATH
      // (from happyFixtures) must NOT be the one probed.
      [JSON.stringify([FORK_PATH, ['--version']])]: { stdout: 'codex 0.9.0-kookr.1\n' },
      [JSON.stringify([FORK_PATH, ['--help']])]: { stdout: forkHelp },
      [JSON.stringify(['codex', ['--help']])]: { stdout: 'Usage: codex --model <name>\n' },
    };
  }

  async function reportWith(env: NodeJS.ProcessEnv, dotenv: string | null) {
    return buildDoctorJsonReport({
      env,
      commandRunner: commandRunner(codexFixtures('Usage: codex --plugin-dir <path>\n')),
      access: async () => {},
      now: () => new Date('2026-08-13T12:00:00.000Z'),
      ...hermeticOps,
      readServerDotenv: () => dotenv,
    });
  }

  it('probes the fork named in .env, not the stock codex first on PATH (no false warning)', async () => {
    const report = await reportWith({}, `KOOKR_CODEX_BIN=${FORK_PATH}\n`);
    const codex = report.checks.find((c) => c.id === 'agent.codex');
    expect(codex).toMatchObject({ status: 'ok', required: true });
    expect(codex?.summary).toContain(FORK_PATH);
    expect(report.checks.find((c) => c.id === 'agent.codex-plugin-dir')).toMatchObject({ status: 'ok' });
  });

  it('warns when .env points at a stock codex (the regression guard still fires)', async () => {
    const report = await buildDoctorJsonReport({
      env: {},
      commandRunner: commandRunner(codexFixtures('Usage: codex --model <name>\n')),
      access: async () => {},
      now: () => new Date('2026-08-13T12:00:00.000Z'),
      ...hermeticOps,
      readServerDotenv: () => `KOOKR_CODEX_BIN=${FORK_PATH}\n`,
    });
    expect(report.checks.find((c) => c.id === 'agent.codex-plugin-dir')).toMatchObject({
      status: 'warn',
      summary: expect.stringContaining('does not advertise --plugin-dir'),
    });
  });

  it('an exported KOOKR_CODEX_BIN overrides .env, matching the server', async () => {
    const report = await reportWith({ KOOKR_CODEX_BIN: FORK_PATH }, 'KOOKR_CODEX_BIN=codex\n');
    const codex = report.checks.find((c) => c.id === 'agent.codex');
    expect(codex).toMatchObject({ status: 'ok', required: true });
    expect(codex?.summary).toContain(FORK_PATH);
  });

  it('reads the .env beside the installed package when the working directory has none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-doctor-dotenv-'));
    try {
      const cwd = join(root, 'some-project');
      const packageRoot = join(root, 'kookr-install');
      mkdirSync(cwd);
      mkdirSync(packageRoot);
      writeFileSync(join(packageRoot, '.env'), `KOOKR_CODEX_BIN=${FORK_PATH}\n`);

      const report = await buildDoctorJsonReport({
        env: {},
        cwd,
        packageRoot,
        commandRunner: commandRunner(codexFixtures('Usage: codex --plugin-dir <path>\n')),
        access: async () => {},
        now: () => new Date('2026-08-13T12:00:00.000Z'),
        ...hermeticOps,
        // Use the real on-disk reader, pointed at the temp directories above.
        readServerDotenv: undefined,
      });
      const codex = report.checks.find((c) => c.id === 'agent.codex');
      expect(codex).toMatchObject({ status: 'ok', required: true });
      expect(codex?.summary).toContain(FORK_PATH);

      // A `.env` in the working directory still wins over the package one.
      writeFileSync(join(cwd, '.env'), 'KOOKR_CODEX_BIN=codex\n');
      expect(readServerDotenvFromDisk(cwd, packageRoot)).toBe('KOOKR_CODEX_BIN=codex\n');

      // A `.env` in the working directory that cannot be read (here: it is a
      // directory) is not skipped in favour of the package one: the server
      // would not load the package file either.
      rmSync(join(cwd, '.env'));
      mkdirSync(join(cwd, '.env'));
      expect(readServerDotenvFromDisk(cwd, packageRoot)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('loads the server .env before running the checks only when the binary asks for it', async () => {
    const loadServerEnvFile = vi.fn();
    const base = {
      env: {},
      cwd: '/somewhere/else',
      packageRoot: '/opt/kookr-install',
      out: { log: () => {}, error: () => {} },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-08-13T12:00:00.000Z'),
      ...hermeticOps,
      loadServerEnvFile,
    };

    await runDoctorCli(['--json'], base);
    expect(loadServerEnvFile).not.toHaveBeenCalled();

    await runDoctorCli(['--json'], { ...base, loadServerEnv: true });
    expect(loadServerEnvFile).toHaveBeenCalledExactlyOnceWith({
      cwd: '/somewhere/else',
      packageRoot: '/opt/kookr-install',
    });
  });

  it('falls back to a bare `codex` when neither the env nor .env set it', async () => {
    // No KOOKR_CODEX_BIN anywhere → the plain `codex` on PATH is probed and the
    // check is advisory (required: false), exactly as before #3413.
    const report = await buildDoctorJsonReport({
      env: {},
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-08-13T12:00:00.000Z'),
      ...hermeticOps,
      readServerDotenv: () => null,
    });
    const codex = report.checks.find((c) => c.id === 'agent.codex');
    expect(codex).toMatchObject({ status: 'ok', required: false });
    // The bare `codex` resolved, not the fork from any .env.
    expect(codex?.summary).not.toContain(FORK_PATH);
    expect(report.checks.find((c) => c.id === 'agent.codex-plugin-dir')).toMatchObject({ status: 'ok' });
  });
});

describe('kookr doctor (human)', () => {
  it('formatDoctorReport renders aligned status rows and recommended actions', () => {
    const text = formatDoctorReport({
      ok: false,
      status: 'fail',
      generatedAt: '2026-06-21T07:30:00.000Z',
      checks: [
        {
          id: 'runtime.node',
          label: 'Node.js',
          category: 'runtime',
          status: 'fail',
          required: true,
          summary: 'Node.js v20.0.0 is below the required >= 22.12',
          recommendedAction: 'Install Node.js >= 22.12.',
        },
        {
          id: 'github.gh-auth',
          label: 'GitHub auth',
          category: 'github',
          status: 'warn',
          required: false,
          summary: 'gh authentication is unavailable or not configured',
          detail: 'not logged in',
          recommendedAction: 'Run `gh auth login` if you want GitHub PR/issue monitoring and automation.',
        },
        {
          id: 'runtime.git',
          label: 'git',
          category: 'runtime',
          status: 'ok',
          required: true,
          summary: 'git version 2.50.1',
        },
      ],
    });

    expect(text).toContain('Kookr doctor — launch preflight');
    expect(text).toMatch(/Node\.js\s+FAIL\s+Node\.js v20\.0\.0 is below the required >= 22\.12/);
    expect(text).toMatch(/GitHub auth\s+WARN\s+gh authentication is unavailable or not configured/);
    expect(text).toContain('not logged in');
    expect(text).toMatch(/git\s+OK\s+git version 2\.50\.1/);
    expect(text).toContain('Recommended actions:');
    expect(text).toContain('Install Node.js >= 22.12.');
    expect(text).toContain('Run `gh auth login`');
    expect(text).toContain('Overall: FAIL (required checks failed)');
  });

  it('appends an all-ok next-steps footer with the start command and dashboard URL (issue #3143)', () => {
    const text = formatDoctorReport(
      {
        ok: true,
        status: 'ok',
        generatedAt: '2026-06-21T07:30:00.000Z',
        checks: [
          {
            id: 'runtime.node',
            label: 'Node.js',
            category: 'runtime',
            status: 'ok',
            required: true,
            summary: 'Node.js v22.12.0',
          },
        ],
      },
      { dashboardUrl: 'http://127.0.0.1:4801' },
    );

    expect(text).toContain('Overall: OK');
    // Footer names the documented user start path, never operator pnpm prod:* scripts.
    expect(text).toContain('✓ All checks passed.');
    expect(text).toContain('Start Kookr with `kookr` (or `npx kookr`)');
    expect(text).toContain('http://127.0.0.1:4801');
    expect(text).not.toContain('pnpm prod');
  });

  it('falls back to the documented default dashboard URL when none is supplied (issue #3143)', () => {
    const text = formatDoctorReport({
      ok: true,
      status: 'ok',
      generatedAt: '2026-06-21T07:30:00.000Z',
      checks: [
        {
          id: 'runtime.node',
          label: 'Node.js',
          category: 'runtime',
          status: 'ok',
          required: true,
          summary: 'Node.js v22.12.0',
        },
      ],
    });

    // Pin the literal documented port so a drift in DEFAULT_DASHBOARD_URL (wrong
    // port/scheme/host) fails here rather than moving in lockstep with the impl.
    expect(DEFAULT_DASHBOARD_URL).toBe('http://127.0.0.1:4800');
    expect(text).toContain('then open http://127.0.0.1:4800');
  });

  it('footer avoids a concrete URL when the dashboard port is unknowable (issue #3143)', () => {
    const text = formatDoctorReport(
      {
        ok: true,
        status: 'ok',
        generatedAt: '2026-06-21T07:30:00.000Z',
        checks: [
          {
            id: 'runtime.node',
            label: 'Node.js',
            category: 'runtime',
            status: 'ok',
            required: true,
            summary: 'Node.js v22.12.0',
          },
        ],
      },
      { dashboardUrl: null },
    );

    expect(text).toContain('Start Kookr with `kookr` (or `npx kookr`)');
    expect(text).toContain('the port it prints at startup');
    expect(text).not.toContain('http://127.0.0.1');
  });

  it('omits the next-steps footer when any check is non-ok (issue #3143)', () => {
    // An advisory WARN keeps report.ok true but must still suppress the footer,
    // so recommended actions remain the only guidance for a non-green run.
    const text = formatDoctorReport({
      ok: true,
      status: 'warn',
      generatedAt: '2026-06-21T07:30:00.000Z',
      checks: [
        {
          id: 'runtime.node',
          label: 'Node.js',
          category: 'runtime',
          status: 'ok',
          required: true,
          summary: 'Node.js v22.12.0',
        },
        {
          id: 'github.gh-auth',
          label: 'GitHub auth',
          category: 'github',
          status: 'warn',
          required: false,
          summary: 'gh authentication is unavailable or not configured',
          recommendedAction: 'Run `gh auth login`.',
        },
      ],
    });

    expect(text).toContain('Overall: WARN');
    expect(text).toContain('Recommended actions:');
    expect(text).not.toContain('All checks passed');
    expect(text).not.toContain('Start Kookr with');
  });

  it('prints a human table without --json and returns the aggregated exit code', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];
    const errors: string[] = [];

    const code = await runDoctorCli([], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: (msg: string) => errors.push(msg),
      },
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('Kookr doctor — launch preflight');
    expect(logs[0]).toMatch(/Node\.js\s+OK\s+/);
    expect(logs[0]).toContain('Overall: OK');
    // All-ok run ends with the next-steps footer; no KOOKR_PORT ⇒ default URL (issue #3143).
    expect(logs[0]).toContain('Start Kookr with `kookr` (or `npx kookr`)');
    expect(logs[0]).toContain(`then open ${DEFAULT_DASHBOARD_URL}`);
    // Human path must not emit JSON
    expect(() => JSON.parse(logs[0]!)).toThrow();
  });

  it('next-steps footer uses the configured KOOKR_PORT dashboard URL (issue #3143)', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli([], {
      env: { ...opsOkEnv, KOOKR_PORT: '4801' },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(0);
    expect(logs[0]).toContain('Overall: OK');
    expect(logs[0]).toContain('then open http://127.0.0.1:4801');
  });

  it('next-steps footer prefers KOOKR_API_BASE_URL over KOOKR_PORT (issue #3143)', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli([], {
      // API base wins over the port, mirroring resolveOptionalHealthBase precedence.
      env: { ...opsOkEnv, KOOKR_API_BASE_URL: 'http://127.0.0.1:9999/', KOOKR_PORT: '4801' },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(0);
    expect(logs[0]).toContain('Overall: OK');
    expect(logs[0]).toContain('then open http://127.0.0.1:9999');
    expect(logs[0]).not.toContain('then open http://127.0.0.1:4801');
  });

  it('next-steps footer does not assert a port under KOOKR_PORT=auto (issue #3143)', async () => {
    // auto scans for a free port at startup (4800–4810), so doctor cannot know
    // which one the server picks — the footer must not claim a specific URL.
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];

    const code = await runDoctorCli([], {
      env: { ...opsOkEnv, KOOKR_PORT: 'auto' },
      commandRunner: run,
      access: async () => {},
      now: () => new Date('2026-06-21T07:30:00.000Z'),
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(0);
    expect(logs[0]).toContain('Overall: OK');
    expect(logs[0]).toContain('Start Kookr with `kookr` (or `npx kookr`)');
    expect(logs[0]).toContain('the port it prints at startup');
    expect(logs[0]).not.toContain('then open http://127.0.0.1:4800');
  });

  it('human path returns exit code 1 when a required check fails', async () => {
    const run = commandRunner({
      ...happyFixtures(),
      [JSON.stringify(['node', ['--version']])]: { stdout: 'v20.0.0\n' },
    });
    const logs: string[] = [];

    const code = await runDoctorCli([], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: () => {},
      },
    });

    expect(code).toBe(1);
    expect(logs[0]).toContain('Overall: FAIL');
    expect(logs[0]).toMatch(/Node\.js\s+FAIL\s+/);
    // A failing run must not print the next-steps footer (issue #3143).
    expect(logs[0]).not.toContain('All checks passed');
    expect(logs[0]).not.toContain('Start Kookr with');
  });

  it('does not redirect humans to pnpm doctor anymore', async () => {
    const run = commandRunner(happyFixtures());
    const logs: string[] = [];
    const errors: string[] = [];

    await runDoctorCli([], {
      env: { ...opsOkEnv },
      commandRunner: run,
      access: async () => {},
      ...hermeticOps,
      out: {
        log: (msg: string) => logs.push(msg),
        error: (msg: string) => errors.push(msg),
      },
    });

    expect(errors.join('\n')).not.toContain('requires --json');
    expect(errors.join('\n')).not.toContain('pnpm doctor');
    expect(logs.join('\n')).not.toContain('requires --json');
  });
});

describe('checkPluginFleet', () => {
  const base = {
    plugins: { 'a@m': true, 'gone@m': true, 'off@m': false },
    fileStatus: 'ok',
    activation: { state: 'on', reason: 'KOOKR_PLUGIN_LOADOUTS=1' },
    namedNotInstalled: [] as string[],
    lastCheck: null,
    spawnGateDegradedTaskIds: [] as string[],
  };

  it('skips (ok) when no server is reachable', async () => {
    const c = await checkPluginFleet({}, async () => null);
    expect(c.status).toBe('ok');
    expect(c.summary).toContain('probe skipped');
  });

  it('reports activation, fleet size and the last check', async () => {
    const c = await checkPluginFleet({}, async () => ({
      ...base,
      namedNotInstalled: [],
      lastCheck: { checkedAt: '2026-11-14T00:00:00Z', ok: true, plugins: [{ id: 'a@m', state: 'loaded' }] },
    }));
    expect(c.status).toBe('ok');
    expect(c.summary).toContain('loadouts on');
    expect(c.summary).toContain('fleet set: 2 plugin(s)');
    expect(c.summary).toContain('named but not installed: 0');
    expect(c.summary).toContain('1/1 loaded');
  });

  it('warns with the count and ids of named-but-not-installed plugins', async () => {
    const c = await checkPluginFleet({}, async () => ({ ...base, namedNotInstalled: ['gone@m'] }));
    expect(c.status).toBe('warn');
    expect(c.required).toBe(false);
    expect(c.summary).toContain('named but not installed: 1');
    expect(c.detail).toContain('gone@m');
  });

  it('warns when a fleet plugin did not load in the last check', async () => {
    const c = await checkPluginFleet({}, async () => ({
      ...base,
      lastCheck: { checkedAt: 't', ok: true, plugins: [{ id: 'a@m', state: 'missing' }] },
    }));
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('did not load');
  });
});

// Issue #4142: a playbook file name held by two tiers runs one copy and
// ignores the other without notice.
describe('kookr doctor playbooks.tier-copies (issue #4142)', () => {
  const baseDeps = () => ({
    env: { ...opsOkEnv },
    commandRunner: commandRunner(happyFixtures()),
    access: async () => {},
    now: () => new Date('2026-11-18T00:00:00.000Z'),
    ...hermeticOps,
  });

  function withTierDirs(differ: boolean): { cwd: string; userDir: string; pluginPlaybooks: string; restore: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'kookr-doctor-tiers-'));
    const cwd = join(root, 'project');
    const userDir = join(root, 'user');
    const pluginRoot = join(root, 'plugin');
    const pluginPlaybooks = join(pluginRoot, 'playbooks');
    mkdirSync(cwd);
    mkdirSync(userDir);
    mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
    mkdirSync(pluginPlaybooks);
    writeFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fake', version: '0.0.0' }));
    const copy = '---\nname: Goal Supervisor\n---\nUser body.\n';
    writeFileSync(join(userDir, 'goal-supervisor.md'), copy);
    writeFileSync(join(pluginPlaybooks, 'goal-supervisor.md'), differ ? copy.replace('User', 'Plugin') : copy);
    const saved = { user: process.env.KOOKR_USER_PLAYBOOKS_DIR, plugin: process.env.KOOKR_PLUGIN_DIR };
    process.env.KOOKR_USER_PLAYBOOKS_DIR = userDir;
    process.env.KOOKR_PLUGIN_DIR = pluginRoot;
    return {
      cwd,
      userDir,
      pluginPlaybooks,
      restore: () => {
        if (saved.user === undefined) delete process.env.KOOKR_USER_PLAYBOOKS_DIR;
        else process.env.KOOKR_USER_PLAYBOOKS_DIR = saved.user;
        if (saved.plugin === undefined) delete process.env.KOOKR_PLUGIN_DIR;
        else process.env.KOOKR_PLUGIN_DIR = saved.plugin;
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it('WARNs (advisory, exit 0) when the user and plugin copies differ', async () => {
    const tiers = withTierDirs(true);
    try {
      // No injected comparison: exercise the real discovery wiring on the doctor cwd.
      const deps = { ...baseDeps(), cwd: tiers.cwd, findPlaybookTierShadows: undefined };
      const report = await buildDoctorJsonReport(deps);
      const check = report.checks.find((c) => c.id === 'playbooks.tier-copies');
      expect(check).toMatchObject({
        status: 'warn',
        required: false,
        summary: '1 playbook(s) have a different copy in another tier: goal-supervisor.md (user runs; plugin ignored)',
      });
      expect(check?.detail).toContain(join(tiers.userDir, 'goal-supervisor.md'));
      expect(check?.detail).toContain(join(tiers.pluginPlaybooks, 'goal-supervisor.md'));
      expect(check?.recommendedAction).toContain('kookr playbook list');
      expect(report.ok).toBe(true);
      expect(report.status).toBe('warn');

      const out = { log: vi.fn(), error: vi.fn() };
      expect(await runDoctorCli([], { ...deps, out })).toBe(0);
    } finally {
      tiers.restore();
    }
  });

  it('stays OK when the copies are identical', async () => {
    const tiers = withTierDirs(false);
    try {
      const report = await buildDoctorJsonReport({ ...baseDeps(), cwd: tiers.cwd, findPlaybookTierShadows: undefined });
      expect(report.checks.find((c) => c.id === 'playbooks.tier-copies')).toMatchObject({
        status: 'ok',
        summary: '1 playbook(s) exist in more than one tier with identical content',
      });
      expect(report.status).toBe('ok');
    } finally {
      tiers.restore();
    }
  });

  it('skips the check instead of failing doctor when the playbook directories cannot be read', async () => {
    const report = await buildDoctorJsonReport({
      ...baseDeps(),
      findPlaybookTierShadows: async () => {
        throw new Error('EACCES');
      },
    });
    expect(report.checks.some((c) => c.id === 'playbooks.tier-copies')).toBe(false);
    expect(report.status).toBe('ok');
  });
});

// Issue #4228: a schedule runs the one tier it pins (`playbook.scope`), or the
// project tier of its own cwd when it has no pin — never the default order. The
// check must name the copy each enabled schedule runs and call a copy ignored
// only when no enabled schedule runs it.
describe('kookr doctor playbooks.tier-copies names the copy each schedule runs (issue #4228)', () => {
  const PROJECT_COPY = '---\nname: Queue Feeder\n---\nProject body.\n';
  const USER_COPY = '---\nname: Queue Feeder\n---\nUser body.\n';
  const ID = 'queue-feeder.md';

  interface Fixture {
    root: string;
    cwd: string;
    elsewhere: string;
    userDir: string;
    restore: () => void;
  }

  /** A project copy in `cwd` and a different user copy; no plugin tier. */
  function withProjectAndUserCopies(): Fixture {
    const root = mkdtempSync(join(tmpdir(), 'kookr-doctor-4228-'));
    const cwd = join(root, 'checkout');
    const elsewhere = join(root, 'other-checkout');
    const userDir = join(root, 'user');
    const emptyPlugin = join(root, 'no-plugin');
    mkdirSync(join(cwd, '.kookr', 'playbooks'), { recursive: true });
    mkdirSync(elsewhere);
    mkdirSync(userDir);
    mkdirSync(emptyPlugin);
    writeFileSync(join(cwd, '.kookr', 'playbooks', ID), PROJECT_COPY);
    writeFileSync(join(userDir, ID), USER_COPY);
    const saved = { user: process.env.KOOKR_USER_PLAYBOOKS_DIR, plugin: process.env.KOOKR_PLUGIN_DIR };
    process.env.KOOKR_USER_PLAYBOOKS_DIR = userDir;
    // An empty dir has no plugin manifest, so the plugin tier is neutralized.
    process.env.KOOKR_PLUGIN_DIR = emptyPlugin;
    return {
      root,
      cwd,
      elsewhere,
      userDir,
      restore: () => {
        if (saved.user === undefined) delete process.env.KOOKR_USER_PLAYBOOKS_DIR;
        else process.env.KOOKR_USER_PLAYBOOKS_DIR = saved.user;
        if (saved.plugin === undefined) delete process.env.KOOKR_PLUGIN_DIR;
        else process.env.KOOKR_PLUGIN_DIR = saved.plugin;
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  type ScheduleFixture = {
    id: string;
    name: string;
    enabled?: boolean;
    archived?: boolean;
    cwd: string;
    playbook: { path: string; scope?: string; sourceCwd?: string };
  };

  /** Runs doctor with the schedules read through the real `schedules.json` reader. */
  async function tierCheck(fx: Fixture, schedules: ScheduleFixture[]) {
    const home = join(fx.root, 'home');
    mkdirSync(join(home, '.kookr'), { recursive: true });
    writeFileSync(
      join(home, '.kookr', 'schedules.json'),
      JSON.stringify(schedules.map((schedule) => ({ cron: '0 * * * *', parameters: {}, ...schedule }))),
    );
    const report = await buildDoctorJsonReport({
      env: { ...opsOkEnv, HOME: home },
      commandRunner: commandRunner(happyFixtures()),
      access: async () => {},
      now: () => new Date('2026-11-23T00:00:00.000Z'),
      ...hermeticOps,
      cwd: fx.cwd,
      // Real discovery and the real schedule reader on the fixture dirs.
      findPlaybookTierShadows: undefined,
      readTierCheckSchedules: undefined,
    });
    return report.checks.find((c) => c.id === 'playbooks.tier-copies');
  }

  it('a schedule pinned to user while a project copy exists runs the user copy, which is not called ignored', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const check = await tierCheck(fx, [
        { id: 'feeder-1', name: 'Queue feeder', cwd: fx.elsewhere, playbook: { path: ID, scope: 'user' } },
      ]);
      expect(check).toMatchObject({ status: 'warn', required: false });
      expect(check?.summary).toBe(
        '1 playbook(s) have a different copy in another tier: '
        + `${ID} (project runs only for launches from this directory; user runs for schedule "Queue feeder")`,
      );
      expect(check?.summary).not.toContain('ignored');
      expect(check?.detail).toContain('schedule "Queue feeder" (feeder-1) runs the user copy: pinned to user');
      expect(check?.detail).toContain(join(fx.userDir, ID));
    } finally {
      fx.restore();
    }
  });

  it('a schedule with no pin runs the project copy of its own cwd, and the user copy is ignored', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const check = await tierCheck(fx, [
        { id: 'nightly', name: 'Nightly', cwd: fx.cwd, playbook: { path: ID } },
      ]);
      expect(check?.summary).toBe(
        '1 playbook(s) have a different copy in another tier: '
        + `${ID} (project runs for launches from this directory and schedule "Nightly"; user ignored)`,
      );
      expect(check?.detail).toContain(
        'schedule "Nightly" (nightly) runs the project copy: no pin, so the project tier of its cwd',
      );
    } finally {
      fx.restore();
    }
  });

  it('uses playbook.sourceCwd over cwd for an unpinned schedule', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const check = await tierCheck(fx, [
        { id: 'src', name: 'Sourced', cwd: fx.elsewhere, playbook: { path: ID, sourceCwd: fx.cwd } },
      ]);
      expect(check?.summary).toContain('project runs for launches from this directory and schedule "Sourced"; user ignored');
    } finally {
      fx.restore();
    }
  });

  it('does not credit this checkout\'s project copy to an unpinned schedule whose cwd is another checkout', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const check = await tierCheck(fx, [
        { id: 'other', name: 'Other repo', cwd: fx.elsewhere, playbook: { path: ID } },
      ]);
      expect(check?.summary).toContain(`${ID} (project runs only for launches from this directory; user ignored)`);
      expect(check?.detail).toContain(
        `schedule "Other repo" (other) runs ${join(fx.elsewhere, '.kookr', 'playbooks', ID)} (not one of the copies compared here)`,
      );
    } finally {
      fx.restore();
    }
  });

  it('ignores disabled and archived schedules: the user copy stays ignored', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const check = await tierCheck(fx, [
        { id: 'off', name: 'Off', enabled: false, cwd: fx.elsewhere, playbook: { path: ID, scope: 'user' } },
        { id: 'gone', name: 'Gone', archived: true, cwd: fx.elsewhere, playbook: { path: ID, scope: 'user' } },
      ]);
      expect(check?.summary).toBe(`1 playbook(s) have a different copy in another tier: ${ID} (project runs; user ignored)`);
      expect(check?.detail).not.toContain('schedule "');
    } finally {
      fx.restore();
    }
  });

  it('calls no copy ignored when the schedules cannot be read', async () => {
    const fx = withProjectAndUserCopies();
    try {
      const report = await buildDoctorJsonReport({
        env: { ...opsOkEnv },
        commandRunner: commandRunner(happyFixtures()),
        access: async () => {},
        ...hermeticOps,
        cwd: fx.cwd,
        findPlaybookTierShadows: undefined,
        readTierCheckSchedules: async () => ({ ok: false as const, error: 'schedules.json: Unexpected token' }),
      });
      const check = report.checks.find((c) => c.id === 'playbooks.tier-copies');
      expect(check?.summary).toContain(`${ID} (project runs only for launches from this directory; user not run from this directory)`);
      expect(check?.summary).not.toContain('ignored');
      expect(check?.detail).toContain('Schedules not read (schedules.json: Unexpected token)');
      expect(report.ok).toBe(true);
    } finally {
      fx.restore();
    }
  });
});
