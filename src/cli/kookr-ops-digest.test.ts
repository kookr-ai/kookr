import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  EXIT_NO_SERVER,
  EXIT_NO_SNAPSHOT,
  EXIT_OK,
  EXIT_READY_FAIL,
  EXIT_SERVER_ERROR,
  EXIT_USER_ERROR,
  HEALTH_CACHE_AGE_WARN_MS,
  OPS_TIMERS_TIMEOUT_MS,
  OPS_DIGEST_TIMER_FALLBACK_TIMEOUT_MS,
  collectOpsDigestWarnings,
  healthHasTimerHealthSummary,
  mergeTimerHealthFallback,
  formatOpsDigestHuman,
  formatOpsDigestOffline,
  formatOpsTimersHuman,
  loadOfflineSnapshot,
  parseOpsDigestArgs,
  parseTimerHealthBody,
  resolveOpsKookrDirs,
  runOpsDigestCli,
  type OpsDigestSnapshot,
} from './kookr-ops-digest.js';
import { STARVATION_ALERT_WINDOW_MS } from '../core/pipeline-starvation.js';
import { LastGoodHealthWriter, LAST_GOOD_HEALTH_SIZE_CAP_BYTES, type LastGoodHealthRead } from '../server/last-good-health.js';

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    out: { log: (msg?: unknown) => logs.push(String(msg ?? '')) },
    err: { error: (msg?: unknown) => errors.push(String(msg ?? '')) },
    logs,
    errors,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), { status });
}

const HEALTH_WITH_WARNINGS = {
  status: 'ok',
  serverStartedAt: '2026-08-12T00:00:00.000Z',
  sha: 'abcdef0123456789',
  resourceWatchdog: {
    enabled: false,
    pressureWhileDisabled: true,
    pressureWhileDisabledReason: 'staleProcesses.dtach.count=35 ≥ soft bound 20',
  },
  capacity: {
    active: 15,
    maxActiveTasks: 16,
    free: 1,
    phantomActive: 5,
    byClass: { working: 10, finishedAwaitingAck: 1, hungSuspect: 4, launching: 0 },
  },
  safeMode: { engaged: false },
  pipelineStarvation: {
    schemaVersion: 'pipeline-starvation.v1',
    repos: {
      'kookr-ai/kookr': {
        repo: 'kookr-ai/kookr',
        consecutiveBlockedEmpty: 10,
      },
    },
  },
  dataDirectory: {
    status: 'known',
    diskFreeBytes: 4_200_000_000,
    diskTotalBytes: 100_000_000_000,
    diskFreePercent: 4.2,
    sampledAt: '2026-09-01T04:05:06.000Z',
  },
};

// Matches the failed pre-launch write and subsequent throttle suppression
// exercised by resource-watchdog-service.test.ts (TS-WATCHDOG-006/007).
const WATCHDOG_BLOCKED_RECOVERY = {
  enabled: true,
  pressureWhileDisabled: false,
  lastDecision: 'spawn_persist_failed',
  lastSpawnAt: '2026-07-31T12:00:00.000Z',
  lastSpawnTaskId: null,
  persistence: {
    status: 'error',
    reservationDurable: false,
    lastFailureAt: '2026-07-31T12:00:00.000Z',
    lastError: `private-error-secret\n${'x'.repeat(1_000)}`,
  },
};

const READY_OK = {
  ready: true,
  checks: {
    startup: { critical: true, ready: true, status: 'ready' },
  },
};

const READY_FAIL = {
  ready: false,
  checks: {
    startup: { critical: true, ready: false, status: 'recovering' },
    persistence: { critical: true, ready: true, status: 'ok' },
  },
};

const TIMER_HEALTH_BODY = {
  schemaVersion: 'timer-health.v1',
  generatedAt: '2026-08-18T12:00:00.000Z',
  loops: [
    {
      name: 'maintenancePrune',
      lastFiredAt: null,
      expectedIntervalMs: 3_600_000,
      overdue: true,
    },
    {
      name: 'save',
      lastFiredAt: '2026-08-18T11:59:00.000Z',
      expectedIntervalMs: 30_000,
      overdue: false,
    },
  ],
};

// Exercise every warning category together so compact ordering and expansion
// remain comparable across live responses and retained offline evidence.
const HEALTH_ALL_WARNINGS = {
  ...HEALTH_WITH_WARNINGS,
  safeMode: { engaged: true },
  projectAutomation: { pausedProjectIds: ['paused-project'] },
  resourceWatchdog: { ...HEALTH_WITH_WARNINGS.resourceWatchdog, lastDecision: 'spawn_persist_failed' },
  helperLlm: {
    paused: [{ provider: 'claude', model: 'helper', category: 'auth', pausedUntil: '2026-09-14T12:00:00.000Z' }],
    stormsSuppressed: 2,
  },
  timerHealth: { overdue: 1, oldestOverdueName: 'maintenancePrune' },
  hookIngestion: { p95LagMs: 12_000 },
  schedules: {
    schedulesPausedByFailure: [
      { id: 's1', name: 'nightly audit', consecutiveFailures: 3 },
      { id: 's2', name: 'hourly cleanup', consecutiveFailures: 4 },
    ],
  },
  systemdNotifier: { arming: 'absent' },
  maintenancePrune: {
    emergencyPruneReclaimedZeroWhileCritical: true,
    consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 1,
  },
  boot: { status: 'dirty', reason: 'unclean_exit', dirtyStreak: 2 },
  terminalBackend: {
    status: 'degraded',
    lastError: { kind: 'session-gone', id: 'sess-all-warnings-should-not-leak' },
  },
};
const ALL_WARNING_PATHS = [
  'safeMode.engaged',
  'projectAutomation.pausedProjectIds',
  'resourceWatchdog.pressureWhileDisabled',
  'resourceWatchdog.lastDecision',
  'boot.status',
  'terminalBackend.status',
  'capacity.phantomActive',
  'capacity.byClass.hungSuspect',
  'helperLlm.paused',
  'timerHealth.overdue',
  'hookIngestion.p95LagMs',
  'schedules.schedulesPausedByFailure',
  'pipelineStarvation.repos.kookr-ai/kookr.consecutiveBlockedEmpty',
  'systemdNotifier.watchdogArmed',
  'maintenancePrune.emergencyPruneReclaimedZeroWhileCritical',
  'dataDirectory.diskFreePercent',
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseOpsDigestArgs', () => {
  it('parses digest with optional --json', () => {
    expect(parseOpsDigestArgs(['digest'])).toEqual({
      verb: 'digest',
      json: false,
      offline: false,
      allWarnings: false,
      help: false,
    });
    expect(parseOpsDigestArgs(['digest', '--json'])).toEqual({
      verb: 'digest',
      json: true,
      offline: false,
      allWarnings: false,
      help: false,
    });
    expect(parseOpsDigestArgs(['--json', 'digest'])).toEqual({
      verb: 'digest',
      json: true,
      offline: false,
      allWarnings: false,
      help: false,
    });
  });

  it('parses timers with optional --json', () => {
    expect(parseOpsDigestArgs(['timers'])).toEqual({
      verb: 'timers',
      json: false,
      offline: false,
      allWarnings: false,
      help: false,
    });
    expect(parseOpsDigestArgs(['timers', '--json'])).toEqual({
      verb: 'timers',
      json: true,
      offline: false,
      allWarnings: false,
      help: false,
    });
    expect(parseOpsDigestArgs(['--json', 'timers'])).toEqual({
      verb: 'timers',
      json: true,
      offline: false,
      allWarnings: false,
      help: false,
    });
  });

  it('parses --offline', () => {
    expect(parseOpsDigestArgs(['digest', '--offline']).offline).toBe(true);
    expect(parseOpsDigestArgs(['digest']).offline).toBe(false);
  });

  it('parses --help', () => {
    expect(parseOpsDigestArgs(['--help']).help).toBe(true);
    expect(parseOpsDigestArgs(['-h', 'digest']).help).toBe(true);
  });

  it('rejects unknown options and verbs', () => {
    expect(parseOpsDigestArgs(['digest', '--nope']).error).toMatch(/unknown option/);
    expect(parseOpsDigestArgs(['list']).error).toMatch(/unknown verb/);
    expect(parseOpsDigestArgs(['digest', 'extra']).error).toMatch(/unexpected argument/);
  });
});

describe('collectOpsDigestWarnings', () => {
  it('includes pressureWhileDisabled and phantomActive with field paths', () => {
    const { warnings, signals } = collectOpsDigestWarnings(HEALTH_WITH_WARNINGS);
    expect(signals.pressureWhileDisabled).toBe(true);
    expect(signals.phantomActive).toBe(5);
    const paths = warnings.map((w) => w.path);
    expect(paths).toContain('resourceWatchdog.pressureWhileDisabled');
    expect(paths).toContain('capacity.phantomActive');
    expect(paths).toContain('capacity.byClass.hungSuspect');
    expect(paths).toContain(
      'pipelineStarvation.repos.kookr-ai/kookr.consecutiveBlockedEmpty',
    );
    expect(paths).toContain('dataDirectory.diskFreePercent');
    expect(warnings.length).toBeLessThanOrEqual(5);
  });

  it('stays quiet when signals are healthy/absent', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      status: 'ok',
      resourceWatchdog: { enabled: true, pressureWhileDisabled: false },
      capacity: { phantomActive: 0, byClass: { hungSuspect: 0 } },
      safeMode: { engaged: false },
      terminalBackend: { status: 'ok', lastError: null },
      boot: { status: 'clean', reason: 'clean_shutdown', dirtyStreak: 0 },
    });
    expect(warnings).toEqual([]);
    expect(signals.pressureWhileDisabled).toBe(false);
    expect(signals.phantomActive).toBe(0);
    expect(signals.terminalBackendStatus).toBe('ok');
    expect(signals.bootStatus).toBe('clean');
  });

  it('warns when the terminal backend is degraded and samples lastError.kind only (issue #3309)', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      terminalBackend: {
        status: 'degraded',
        lastError: {
          kind: 'session-gone',
          id: 'sess-abc-should-not-leak',
          paneText: 'dtach attach failed with secret=tok-live',
        },
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('terminalBackend.status');
    expect(warnings[0]?.summary).toBe(
      'terminalBackend.status=degraded lastError.kind=session-gone',
    );
    expect(warnings[0]?.value).toEqual({
      status: 'degraded',
      lastErrorKind: 'session-gone',
    });
    expect(signals.terminalBackendStatus).toBe('degraded');
    expect(JSON.stringify(warnings[0])).not.toMatch(/sess-abc|paneText|tok-live|secret=/);
  });

  it('warns when the terminal backend is in error without a lastError kind (issue #3309)', () => {
    const { warnings } = collectOpsDigestWarnings({
      terminalBackend: { status: 'error', lastError: null },
    });
    expect(warnings).toEqual([{
      path: 'terminalBackend.status',
      summary: 'terminalBackend.status=error',
      value: { status: 'error', lastErrorKind: null },
    }]);
  });

  it('does not leak a string lastError from a last-good snapshot (issue #3309)', () => {
    const { warnings } = collectOpsDigestWarnings({
      terminalBackend: {
        status: 'degraded',
        lastError: 'connect failed: Authorization: Bearer tok-abc123xyz',
      },
    });
    expect(warnings[0]?.summary).toBe('terminalBackend.status=degraded');
    expect(warnings[0]?.value).toEqual({ status: 'degraded', lastErrorKind: null });
    expect(JSON.stringify(warnings[0])).not.toMatch(/Bearer|tok-abc123xyz/i);
  });

  it('stays quiet when the terminal backend is ok even if lastError is sticky (issue #3309)', () => {
    expect(collectOpsDigestWarnings({
      terminalBackend: {
        status: 'ok',
        lastError: { kind: 'session-recovery-repaired', id: 'sess-repaired' },
      },
    }).warnings).toEqual([]);
  });

  it('warns when boot marks a dirty crash restart and includes the streak (issue #3309)', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      boot: {
        status: 'dirty',
        reason: 'unclean_exit',
        previousStartedAt: '2026-09-01T00:00:00.000Z',
        previousShutdownAt: null,
        previousSignal: null,
        dirtyStreak: 3,
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('boot.status');
    expect(warnings[0]?.summary).toBe(
      'boot.status=dirty reason=unclean_exit dirtyStreak=3',
    );
    expect(warnings[0]?.value).toEqual({
      status: 'dirty',
      reason: 'unclean_exit',
      dirtyStreak: 3,
    });
    expect(signals.bootStatus).toBe('dirty');
  });

  it('stays quiet for a clean or unknown boot (issue #3309)', () => {
    expect(collectOpsDigestWarnings({
      boot: { status: 'clean', reason: 'clean_shutdown', dirtyStreak: 0 },
    }).warnings).toEqual([]);
    expect(collectOpsDigestWarnings({
      boot: { status: 'unknown', reason: 'no_prior_marker', dirtyStreak: 0 },
    }).warnings).toEqual([]);
  });

  it('stays quiet when the terminal backend is absent or has an unrecognized status (issue #3309)', () => {
    expect(collectOpsDigestWarnings({}).warnings).toEqual([]);
    expect(collectOpsDigestWarnings({
      terminalBackend: { status: 'starting', lastError: { kind: 'session-gone', id: 'sess-x' } },
    }).warnings).toEqual([]);
  });

  it('ranks a dirty boot and degraded terminal backend above occupancy warnings (issue #3309)', () => {
    const collected = collectOpsDigestWarnings({
      ...HEALTH_WITH_WARNINGS,
      boot: { status: 'dirty', reason: 'unclean_exit', dirtyStreak: 1 },
      terminalBackend: {
        status: 'degraded',
        lastError: { kind: 'session-gone', id: 'sess-x' },
      },
    });
    expect(collected.warnings.map((w) => w.path)).toEqual([
      'resourceWatchdog.pressureWhileDisabled',
      'boot.status',
      'terminalBackend.status',
      'capacity.phantomActive',
      'capacity.byClass.hungSuspect',
    ]);
    expect(JSON.stringify(collected.warnings)).not.toContain('sess-x');
  });

  it('warns once when persistence blocks a watchdog recovery spawn without exposing errors', () => {
    const { warnings } = collectOpsDigestWarnings({ resourceWatchdog: WATCHDOG_BLOCKED_RECOVERY });

    expect(warnings).toEqual([{
      path: 'resourceWatchdog.lastDecision',
      summary: 'resourceWatchdog.lastDecision=spawn_persist_failed — recovery task could not launch because throttle state could not be saved',
      value: 'spawn_persist_failed',
    }]);
    expect(JSON.stringify(warnings)).not.toContain('private-error-secret');
    expect(warnings[0]!.summary.length).toBeLessThan(200);
  });

  it.each([undefined, null])('recognizes the failed spawn decision without persistence details (%s)', (persistence) => {
    const { warnings } = collectOpsDigestWarnings({
      resourceWatchdog: { lastDecision: 'spawn_persist_failed', persistence },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('resourceWatchdog.lastDecision');
  });

  it('keeps the warning while a failed reservation remains unresolved after the next tick', () => {
    const { warnings } = collectOpsDigestWarnings({
      resourceWatchdog: { ...WATCHDOG_BLOCKED_RECOVERY, lastDecision: 'suppress_throttled' },
    });

    expect(warnings).toEqual([{
      path: 'resourceWatchdog.persistence.reservationDurable',
      summary: 'resourceWatchdog.persistence.reservationDurable=false — recovery task could not launch because throttle state could not be saved',
      value: false,
    }]);
  });

  it.each(['spawn', 'suppress_throttled'])('clears the warning after a successful durable save (%s)', (lastDecision) => {
    expect(collectOpsDigestWarnings({
      resourceWatchdog: {
        ...WATCHDOG_BLOCKED_RECOVERY,
        lastDecision,
        persistence: {
          ...WATCHDOG_BLOCKED_RECOVERY.persistence,
          status: 'ok',
          reservationDurable: true,
          lastError: null,
        },
      },
    }).warnings).toEqual([]);
  });

  it.each([
    undefined,
    null,
    {},
    { lastDecision: 'suppress_throttled' },
    { lastDecision: 'idle', persistence: { status: 'error', reservationDurable: false } },
    { lastDecision: 'idle', lastSpawnAt: null, lastSpawnTaskId: null, persistence: { status: 'error', reservationDurable: false } },
    { ...WATCHDOG_BLOCKED_RECOVERY, lastDecision: 'spawn', lastSpawnTaskId: 'launched-task' },
    { ...WATCHDOG_BLOCKED_RECOVERY, lastDecision: 'idle', persistence: { status: 'unknown', reservationDurable: false } },
    { ...WATCHDOG_BLOCKED_RECOVERY, lastDecision: 'idle', persistence: { status: 'error', reservationDurable: true } },
  ])('does not infer a blocked spawn from missing fields or unrelated persistence errors (%j)', (resourceWatchdog) => {
    expect(collectOpsDigestWarnings({ resourceWatchdog }).warnings).toEqual([]);
  });

  it('includes the blocked recovery within the existing five-warning limit', () => {
    const { warnings } = collectOpsDigestWarnings({
      ...HEALTH_WITH_WARNINGS,
      safeMode: { engaged: true },
      resourceWatchdog: {
        ...WATCHDOG_BLOCKED_RECOVERY,
        ...HEALTH_WITH_WARNINGS.resourceWatchdog,
      },
    });

    expect(warnings.map((warning) => warning.path)).toEqual([
      'safeMode.engaged',
      'resourceWatchdog.pressureWhileDisabled',
      'resourceWatchdog.lastDecision',
      'capacity.phantomActive',
      'capacity.byClass.hungSuspect',
    ]);
  });

  it('stays quiet when cached data-directory capacity is explicitly unknown', () => {
    const { warnings } = collectOpsDigestWarnings({
      dataDirectory: {
        status: 'unknown',
        diskFreeBytes: 4_200_000_000,
        diskTotalBytes: null,
        diskFreePercent: 4.2,
        sampledAt: '2026-09-01T04:05:06.000Z',
      },
    });

    expect(warnings).toEqual([]);
  });

  it.each([
    ['top-level alias', { dataDirectoryFreePercent: 4.2 }],
    ['nested host alias', { host: { dataDirectory: { diskFreePercent: 4.2 } } }],
    ['sampler alias', { resourceWatchdog: { lastSample: { diskFreePercent: 4.2 } } }],
  ])('preserves the %s for older health payloads', (_name, health) => {
    const { warnings, signals } = collectOpsDigestWarnings(health);

    expect(warnings).toContainEqual({
      path: 'dataDirectory.diskFreePercent',
      summary: 'dataDirectory.diskFreePercent=4.2% (low)',
      value: 4.2,
    });
    expect(signals.diskFreePercent).toBe(4.2);
  });

  it('warns when emergencyPruneReclaimedZeroWhileCritical is true (issue #3250)', () => {
    const { warnings } = collectOpsDigestWarnings({
      maintenancePrune: { emergencyPruneReclaimedZeroWhileCritical: true },
    });
    expect(warnings).toEqual([{
      path: 'maintenancePrune.emergencyPruneReclaimedZeroWhileCritical',
      summary:
        'maintenancePrune.emergencyPruneReclaimedZeroWhileCritical=true — ' +
        'prune of the data directory did not free space ' +
        '(worktrees or caches may be the real pressure)',
      value: {
        emergencyPruneReclaimedZeroWhileCritical: true,
        consecutiveEmergencyPrunesReclaimedZeroWhileCritical: null,
      },
    }]);
  });

  it('warns from the consecutive-zero counter even when the boolean is omitted (issue #3250)', () => {
    const { warnings } = collectOpsDigestWarnings({
      maintenancePrune: { consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 1 },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('maintenancePrune.emergencyPruneReclaimedZeroWhileCritical');
    expect(warnings[0]?.summary).toMatch(/prune of the data directory did not free space/i);
    expect(warnings[0]?.summary).toMatch(/worktrees or caches/i);
    expect(warnings[0]?.value).toEqual({
      emergencyPruneReclaimedZeroWhileCritical: true,
      consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 1,
    });
  });

  it.each([
    ['false flag', { emergencyPruneReclaimedZeroWhileCritical: false }],
    ['zero counter', { consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 0 }],
    ['false and zero', {
      emergencyPruneReclaimedZeroWhileCritical: false,
      consecutiveEmergencyPrunesReclaimedZeroWhileCritical: 0,
    }],
    ['empty block', {}],
  ])('adds no prune-zero warning when %s (issue #3250)', (_name, maintenancePrune) => {
    const { warnings } = collectOpsDigestWarnings({ maintenancePrune });
    expect(warnings.some((w) => w.path.includes('maintenancePrune'))).toBe(false);
  });

  it('adds no prune-zero warning when the maintenancePrune block is absent (issue #3250)', () => {
    const { warnings } = collectOpsDigestWarnings({ status: 'ok' });
    expect(warnings.some((w) => w.path.includes('maintenancePrune'))).toBe(false);
  });

  // systemd notifier arming (issue #2853).
  it('warns and records "absent" when NOTIFY_SOCKET is not present', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      systemdNotifier: {
        schemaVersion: 'systemd-notifier.v1',
        arming: 'absent',
        notificationEnabled: false,
        watchdogArmed: false,
        watchdogIntervalMs: 0,
        externalUnitStatus: 'unknown',
      },
    });

    expect(signals.systemdNotifierArming).toBe('absent');
    const warning = warnings.find((w) => w.path === 'systemdNotifier.watchdogArmed');
    expect(warning?.summary).toContain('systemdNotifier.arming=absent');
    expect(warning?.summary).toContain('external unit status unknown');
  });

  it('warns and records "notifier-only" when the watchdog is not armed', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      systemdNotifier: {
        schemaVersion: 'systemd-notifier.v1',
        arming: 'notifier-only',
        notificationEnabled: true,
        watchdogArmed: false,
        watchdogIntervalMs: 0,
        externalUnitStatus: 'unknown',
      },
    });

    expect(signals.systemdNotifierArming).toBe('notifier-only');
    const warning = warnings.find((w) => w.path === 'systemdNotifier.watchdogArmed');
    expect(warning?.summary).toContain('systemdNotifier.arming=notifier-only');
    expect(warning?.summary).toContain('watchdog heartbeat not armed');
    // Must never imply the external unit is active/supervised.
    expect(warning?.summary).toContain('external unit status unknown');
  });

  it('stays quiet (no warning) when the watchdog is armed', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      systemdNotifier: {
        schemaVersion: 'systemd-notifier.v1',
        arming: 'watchdog-armed',
        notificationEnabled: true,
        watchdogArmed: true,
        watchdogIntervalMs: 15_000,
        externalUnitStatus: 'unknown',
      },
    });

    expect(signals.systemdNotifierArming).toBe('watchdog-armed');
    expect(warnings.some((w) => w.path === 'systemdNotifier.watchdogArmed')).toBe(false);
  });

  it('leaves systemdNotifierArming null when an older server omits the block', () => {
    const { warnings, signals } = collectOpsDigestWarnings({ status: 'ok' });
    expect(signals.systemdNotifierArming).toBeNull();
    expect(warnings.some((w) => w.path === 'systemdNotifier.watchdogArmed')).toBe(false);
  });

  it('derives arming from booleans when a pre-#2853 server omits the discriminator', () => {
    const { signals, warnings } = collectOpsDigestWarnings({
      systemdNotifier: { notificationEnabled: true, watchdogArmed: false },
    });
    expect(signals.systemdNotifierArming).toBe('notifier-only');
    expect(warnings.some((w) => w.path === 'systemdNotifier.watchdogArmed')).toBe(true);
  });

  it('derives "watchdog-armed" from booleans (no discriminator) and stays quiet', () => {
    const { signals, warnings } = collectOpsDigestWarnings({
      systemdNotifier: { notificationEnabled: true, watchdogArmed: true },
    });
    expect(signals.systemdNotifierArming).toBe('watchdog-armed');
    expect(warnings.some((w) => w.path === 'systemdNotifier.watchdogArmed')).toBe(false);
  });

  it('derives "absent" from booleans (no discriminator) and warns', () => {
    const { signals, warnings } = collectOpsDigestWarnings({
      systemdNotifier: { notificationEnabled: false, watchdogArmed: false },
    });
    expect(signals.systemdNotifierArming).toBe('absent');
    expect(warnings.some((w) => w.path === 'systemdNotifier.watchdogArmed')).toBe(true);
  });

  it('surfaces project automation pause distinct from safeMode', () => {
    const { warnings } = collectOpsDigestWarnings({
      safeMode: { engaged: false },
      projectAutomation: {
        pausedProjectIds: ['github.com/jeanibarz/lucy'],
        digest: 'project automation paused: github.com/jeanibarz/lucy',
      },
    });
    expect(warnings.some((w) => w.path === 'projectAutomation.pausedProjectIds')).toBe(true);
    expect(warnings.some((w) => w.path === 'safeMode.engaged')).toBe(false);
  });

  it('surfaces safeMode when engaged', () => {
    const { warnings } = collectOpsDigestWarnings({
      safeMode: { engaged: true, since: '2026-08-01T00:00:00.000Z' },
    });
    expect(warnings[0]?.path).toBe('safeMode.engaged');
    expect(warnings[0]?.summary).toMatch(/since=/);
  });

  it('surfaces helper-LLM auth pauses without raw error bodies (issue #2641)', () => {
    const { warnings } = collectOpsDigestWarnings({
      helperLlm: {
        paused: [
          {
            provider: 'groq',
            model: 'llama-3.3-70b-versatile',
            category: 'auth',
            pausedUntil: '2026-08-18T02:22:00.000Z',
            lastMessage: 'invalid api key',
            apiKey: 'sk-live-not-a-real-key',
          },
        ],
        stormsSuppressed: 2,
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('helperLlm.paused');
    expect(warnings[0]?.summary).toContain('groq category=auth');
    expect(warnings[0]?.summary).toContain('until=2026-08-18T02:22:00.000Z');
    expect(warnings[0]?.summary).toContain('stormsSuppressed=2');
    expect(JSON.stringify(warnings[0])).not.toMatch(/sk-live|invalid api key/i);
    expect(warnings[0]?.value).not.toHaveProperty('lastMessage');
    expect(warnings[0]?.value).not.toHaveProperty('apiKey');
  });

  it('surfaces stormsSuppressed alone when no provider is paused', () => {
    const { warnings } = collectOpsDigestWarnings({
      helperLlm: { paused: [], stormsSuppressed: 7 },
    });
    expect(warnings[0]?.path).toBe('helperLlm.stormsSuppressed');
    expect(warnings[0]?.summary).toBe('stormsSuppressed=7');
  });

  it('warns when hook-ingestion p95 is 43 seconds and names the field (issue #2637)', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      hookIngestion: { p95LagMs: 43_000, maxLagMs: 50_000, sessionCount: 10 },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('hookIngestion.p95LagMs');
    expect(warnings[0]?.summary).toMatch(/hookIngestion\.p95LagMs=43000ms/);
    expect(signals.hookIngestionP95LagMs).toBe(43_000);
  });

  it('stays quiet when hook-ingestion p95 is at or below 10 seconds', () => {
    expect(collectOpsDigestWarnings({
      hookIngestion: { p95LagMs: 10_000 },
    }).warnings).toEqual([]);
    expect(collectOpsDigestWarnings({
      hookIngestion: { p95LagMs: 2_345 },
    }).warnings).toEqual([]);
  });

  it('warns when one schedule is fail-closed paused (issue #2637)', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      schedules: {
        schedulesPausedByFailure: [
          {
            id: '70944248-31a4-4bf2-b33a-0f17f33486b5',
            name: 'Requirements-Redundancy Research Loop',
            consecutiveFailures: 3,
          },
        ],
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('schedules.schedulesPausedByFailure');
    expect(warnings[0]?.summary).toMatch(/schedulesPausedByFailure=1/);
    expect(warnings[0]?.summary).toContain('Requirements-Redundancy Research Loop');
    expect(signals.schedulesPausedByFailure).toBe(1);
  });

  it('stays quiet when the paused-schedule list is empty', () => {
    expect(collectOpsDigestWarnings({
      schedules: { schedulesPausedByFailure: [] },
    }).warnings).toEqual([]);
  });

  it('stays quiet for a 24h never-fired loop before its own interval', () => {
    expect(collectOpsDigestWarnings({
      serverStartedAt: '2026-08-18T00:00:00.000Z',
      timerHealth: {
        overdue: 0,
        generatedAt: '2026-08-18T01:30:00.000Z',
        loops: [
          {
            name: 'maintenancePrune',
            lastFiredAt: null,
            expectedIntervalMs: 86_400_000,
            overdue: false,
          },
        ],
      },
    }).warnings).toEqual([]);
  });

  it('does not treat a slim neverFired count as an hourly stall', () => {
    // 24h maintenance prune is neverFired at T+90m and must stay quiet.
    expect(collectOpsDigestWarnings({
      serverStartedAt: '2026-08-18T00:00:00.000Z',
      timerHealth: {
        overdue: 0,
        neverFired: 1,
        oldestNeverFiredName: 'maintenancePrune',
        generatedAt: '2026-08-18T01:30:00.000Z',
      },
    }).warnings).toEqual([]);
  });

  it('warns when timerHealth.overdue is at least 1 (issue #2637)', () => {
    const { warnings, signals } = collectOpsDigestWarnings({
      timerHealth: { overdue: 2, oldestOverdueName: 'maintenancePrune' },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('timerHealth.overdue');
    expect(warnings[0]?.summary).toBe('timerHealth.overdue=2 oldest=maintenancePrune');
    expect(signals.timerHealthOverdue).toBe(2);
  });

  it('warns when an hourly timer has never fired after its interval', () => {
    const { warnings } = collectOpsDigestWarnings({
      serverStartedAt: '2026-08-18T00:00:00.000Z',
      timerHealth: {
        overdue: 0,
        generatedAt: '2026-08-18T02:00:00.000Z',
        loops: [
          {
            name: 'prodSmokeTick',
            lastFiredAt: null,
            expectedIntervalMs: 3_600_000,
            overdue: false,
          },
        ],
      },
    });
    expect(warnings[0]?.path).toBe('timerHealth.overdue');
    expect(warnings[0]?.summary).toMatch(/hourly timer never fired/);
    expect(warnings[0]?.summary).toContain('prodSmokeTick');
  });

  it('stays quiet when a never-fired hourly timer is younger than its interval', () => {
    expect(collectOpsDigestWarnings({
      serverStartedAt: '2026-08-18T00:00:00.000Z',
      timerHealth: {
        overdue: 0,
        generatedAt: '2026-08-18T00:30:00.000Z',
        loops: [
          {
            name: 'prodSmokeTick',
            lastFiredAt: null,
            expectedIntervalMs: 3_600_000,
            overdue: false,
          },
        ],
      },
    }).warnings).toEqual([]);
  });

  it('uses opts.nowMs when timerHealth.generatedAt is missing', () => {
    const { warnings } = collectOpsDigestWarnings(
      {
        serverStartedAt: '2026-08-18T00:00:00.000Z',
        timerHealth: {
          overdue: 0,
          loops: [
            {
              name: 'prodSmokeTick',
              lastFiredAt: null,
              expectedIntervalMs: 3_600_000,
              overdue: false,
            },
          ],
        },
      },
      { nowMs: Date.parse('2026-08-18T02:00:00.000Z') },
    );
    expect(warnings[0]?.summary).toMatch(/hourly timer never fired/);
  });

  it('stays quiet when never-fired hourly age cannot be computed', () => {
    expect(collectOpsDigestWarnings({
      timerHealth: {
        overdue: 0,
        loops: [
          {
            name: 'prodSmokeTick',
            lastFiredAt: null,
            expectedIntervalMs: 3_600_000,
            overdue: false,
          },
        ],
      },
    }).warnings).toEqual([]);
  });

  it('keeps existing warnings and stays under the line cap when mixed (issue #2637)', () => {
    const mixed = {
      ...HEALTH_WITH_WARNINGS,
      hookIngestion: { p95LagMs: 43_000 },
      schedules: {
        schedulesPausedByFailure: [
          { id: 's1', name: 'orchestrator', consecutiveFailures: 3 },
        ],
      },
      timerHealth: { overdue: 1, oldestOverdueName: 'save' },
    };
    const collected = collectOpsDigestWarnings(mixed);
    const paths = collected.warnings.map((w) => w.path);
    expect(paths).toEqual([
      'resourceWatchdog.pressureWhileDisabled',
      'capacity.phantomActive',
      'capacity.byClass.hungSuspect',
      'timerHealth.overdue',
      'hookIngestion.p95LagMs',
    ]);
    const text = formatOpsDigestHuman({
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      warnings: collected.warnings,
      signals: collected.signals,
      serverStartedAt: collected.serverStartedAt,
      sha: collected.sha,
    });
    expect(text.split('\n').length).toBeLessThanOrEqual(20);
    for (const path of paths) {
      expect(text).toContain(path);
    }
  });

  describe('pipelineStarvation filtering (R6-F8)', () => {
    const NOW = Date.parse('2026-09-15T12:00:00.000Z');
    const STALE_ISO = new Date(NOW - STARVATION_ALERT_WINDOW_MS - 1).toISOString();
    const BOUNDARY_ISO = new Date(NOW - STARVATION_ALERT_WINDOW_MS).toISOString();
    const FRESH_ISO = new Date(NOW - 30 * 60 * 1000).toISOString();

    it('suppresses stale lastBlockedEmptyAt (>12h) while fresh and boundary entries warn', () => {
      const { warnings, signals } = collectOpsDigestWarnings({
        pipelineStarvation: {
          repos: {
            'owner/stale': {
              repo: 'owner/stale',
              consecutiveBlockedEmpty: 4,
              lastBlockedEmptyAt: STALE_ISO,
            },
            'owner/boundary': {
              repo: 'owner/boundary',
              consecutiveBlockedEmpty: 2,
              lastBlockedEmptyAt: BOUNDARY_ISO,
            },
            'owner/fresh': {
              repo: 'owner/fresh',
              consecutiveBlockedEmpty: 3,
              lastBlockedEmptyAt: FRESH_ISO,
            },
          },
        },
      }, { nowMs: NOW });

      expect(signals.pipelineStarvationElevated).toBe(2);
      const starvationWarning = warnings.find((w) => w.path.startsWith('pipelineStarvation.repos.'));
      expect(starvationWarning?.path).toBe('pipelineStarvation.repos.owner/boundary.consecutiveBlockedEmpty');
      expect(starvationWarning?.summary).toContain('(+1 more repo(s))');
      expect(starvationWarning?.value).toEqual({
        elevated: 2,
        top: { repo: 'owner/boundary', consecutiveBlockedEmpty: 2 },
      });
    });

    it('keeps warning when lastBlockedEmptyAt is missing or unparseable', () => {
      const { warnings, signals } = collectOpsDigestWarnings({
        pipelineStarvation: {
          repos: {
            'owner/missing': { repo: 'owner/missing', consecutiveBlockedEmpty: 2 },
            'owner/invalid': {
              repo: 'owner/invalid',
              consecutiveBlockedEmpty: 1,
              lastBlockedEmptyAt: 'not-an-iso-date',
            },
          },
        },
      }, { nowMs: NOW });

      expect(signals.pipelineStarvationElevated).toBe(2);
      const starvationWarning = warnings.find((w) => w.path.startsWith('pipelineStarvation.repos.'));
      // Sorted alphabetically: owner/invalid is top, owner/missing is counted in +1 more.
      expect(starvationWarning?.path).toBe('pipelineStarvation.repos.owner/invalid.consecutiveBlockedEmpty');
      expect(starvationWarning?.summary).toContain('(+1 more repo(s))');
    });

    it('suppresses paused projects while preserving the pausedProjectIds warning and unpaused repos', () => {
      const { warnings, signals } = collectOpsDigestWarnings({
        projectAutomation: {
          pausedProjectIds: ['github.com/JeanIbarz/Paused-Repo'],
        },
        pipelineStarvation: {
          repos: {
            'jeanibarz/paused-repo': {
              repo: 'jeanibarz/paused-repo',
              consecutiveBlockedEmpty: 5,
              lastBlockedEmptyAt: FRESH_ISO,
            },
            'kookr-ai/active-repo': {
              repo: 'kookr-ai/active-repo',
              consecutiveBlockedEmpty: 2,
              lastBlockedEmptyAt: FRESH_ISO,
            },
          },
        },
      }, { nowMs: NOW });

      expect(warnings.some((w) => w.path === 'projectAutomation.pausedProjectIds')).toBe(true);
      expect(signals.pipelineStarvationElevated).toBe(1);
      const starvationWarning = warnings.find((w) => w.path.startsWith('pipelineStarvation.repos.'));
      expect(starvationWarning?.path).toBe('pipelineStarvation.repos.kookr-ai/active-repo.consecutiveBlockedEmpty');
    });

    it('sets signals.pipelineStarvationElevated to null when all rows are filtered out', () => {
      const { warnings, signals } = collectOpsDigestWarnings({
        projectAutomation: {
          pausedProjectIds: ['github.com/owner/paused'],
        },
        pipelineStarvation: {
          repos: {
            'owner/paused': {
              repo: 'owner/paused',
              consecutiveBlockedEmpty: 3,
              lastBlockedEmptyAt: FRESH_ISO,
            },
            'owner/stale': {
              repo: 'owner/stale',
              consecutiveBlockedEmpty: 7,
              lastBlockedEmptyAt: STALE_ISO,
            },
          },
        },
      }, { nowMs: NOW });

      expect(signals.pipelineStarvationElevated).toBeNull();
      expect(warnings.some((w) => w.path.startsWith('pipelineStarvation.repos.'))).toBe(false);
      expect(warnings.some((w) => w.path === 'projectAutomation.pausedProjectIds')).toBe(true);
    });

    it('uses offline snapshot capturedAt clock for staleness instead of wall clock', async () => {
      const capturedAt = new Date(NOW).toISOString();
      const wayLaterNowMs = NOW + 2 * STARVATION_ALERT_WINDOW_MS;
      const read: LastGoodHealthRead = {
        path: '/tmp/kookr-test/.kookr/last-good-health.json',
        mtimeMs: NOW,
        ageMs: wayLaterNowMs - NOW,
        snapshot: {
          schemaVersion: 'last-good-health.v1',
          capturedAt,
          truncated: false,
          health: {
            pipelineStarvation: {
              repos: {
                'owner/fresh-at-capture': {
                  repo: 'owner/fresh-at-capture',
                  consecutiveBlockedEmpty: 3,
                  lastBlockedEmptyAt: FRESH_ISO,
                },
                'owner/stale-at-capture': {
                  repo: 'owner/stale-at-capture',
                  consecutiveBlockedEmpty: 4,
                  lastBlockedEmptyAt: STALE_ISO,
                },
              },
            },
          },
        },
      };

      const human = formatOpsDigestOffline(read, { nowMs: wayLaterNowMs });
      expect(human).toContain('pipelineStarvation.repos.owner/fresh-at-capture.consecutiveBlockedEmpty');
      expect(human).not.toContain('owner/stale-at-capture');

      const c = captureConsole();
      const code = await runOpsDigestCli(['digest', '--offline', '--json'], {
        ...c,
        env: {},
        nowMs: () => wayLaterNowMs,
        offlineLoader: () => read,
      });
      expect(code).toBe(EXIT_OK);
      const offline = JSON.parse(c.logs[0]!).details.offline;
      expect(offline.signals.pipelineStarvationElevated).toBe(1);
      expect(offline.warnings.map((w: { path: string }) => w.path)).toEqual([
        'pipelineStarvation.repos.owner/fresh-at-capture.consecutiveBlockedEmpty',
      ]);
    });
  });
});

describe('timerHealth health overlay (issue #2637)', () => {
  it('treats missing and null timerHealth as no summary', () => {
    expect(healthHasTimerHealthSummary({})).toBe(false);
    expect(healthHasTimerHealthSummary({ timerHealth: null })).toBe(false);
    expect(healthHasTimerHealthSummary({ timerHealth: { overdue: 0 } })).toBe(false);
    expect(healthHasTimerHealthSummary({ timerHealth: { overdue: 1 } })).toBe(true);
    expect(healthHasTimerHealthSummary({ timerHealth: { overdue: 0, loops: [] } })).toBe(true);
    expect(healthHasTimerHealthSummary({ timerHealth: { overdue: 0, neverFired: 5 } })).toBe(false);
  });

  it('merges a diagnostics snapshot into the health summary shape', () => {
    const snap = parseTimerHealthBody(TIMER_HEALTH_BODY);
    expect(snap).not.toBeNull();
    const merged = mergeTimerHealthFallback({ status: 'ok' }, snap!);
    expect(healthHasTimerHealthSummary(merged)).toBe(true);
    expect(collectOpsDigestWarnings(merged).warnings[0]?.path).toBe('timerHealth.overdue');
  });
});

describe('formatOpsDigestHuman', () => {
  it('stays within 20 lines and names required field paths', () => {
    const collected = collectOpsDigestWarnings(HEALTH_WITH_WARNINGS);
    const snap: OpsDigestSnapshot = {
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      warnings: collected.warnings,
      signals: collected.signals,
      serverStartedAt: collected.serverStartedAt,
      sha: collected.sha,
    };
    const text = formatOpsDigestHuman(snap);
    const lines = text.split('\n');
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(text).toMatch(/ready: yes/);
    expect(text).toContain('resourceWatchdog.pressureWhileDisabled');
    expect(text).toContain('capacity.phantomActive');
  });

  it('prints a quiet armed line when the watchdog is armed (issue #2853)', () => {
    const collected = collectOpsDigestWarnings({
      systemdNotifier: {
        schemaVersion: 'systemd-notifier.v1',
        arming: 'watchdog-armed',
        notificationEnabled: true,
        watchdogArmed: true,
        watchdogIntervalMs: 15_000,
        externalUnitStatus: 'unknown',
      },
    });
    const text = formatOpsDigestHuman({
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      warnings: collected.warnings,
      signals: collected.signals,
      serverStartedAt: collected.serverStartedAt,
      sha: collected.sha,
    });
    expect(text).toContain('systemdNotifier.arming=watchdog-armed');
    expect(text).toContain('external unit status unknown');
  });

  it('warns in human output when the watchdog is not armed (issue #2853)', () => {
    const collected = collectOpsDigestWarnings({
      systemdNotifier: {
        schemaVersion: 'systemd-notifier.v1',
        arming: 'absent',
        notificationEnabled: false,
        watchdogArmed: false,
        watchdogIntervalMs: 0,
        externalUnitStatus: 'unknown',
      },
    });
    const text = formatOpsDigestHuman({
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      warnings: collected.warnings,
      signals: collected.signals,
      serverStartedAt: collected.serverStartedAt,
      sha: collected.sha,
    });
    expect(text).toContain('systemdNotifier.watchdogArmed');
    expect(text).toContain('arming=absent');
  });
});

describe('runOpsDigestCli', () => {
  it.each([
    { ready: READY_OK, status: 200, exit: EXIT_OK },
    { ready: READY_FAIL, status: 503, exit: EXIT_READY_FAIL },
  ])('prints the same bounded recovery warning in human and JSON output without changing exit $exit', async ({ ready, status, exit }) => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(ready, status);
      if (url.endsWith('/api/health')) return jsonResponse({ resourceWatchdog: WATCHDOG_BLOCKED_RECOVERY });
      return jsonResponse({ error: 'not found' }, 404);
    });
    const human = captureConsole();
    const json = captureConsole();
    for (const [args, output] of [
      [['digest'], human],
      [['digest', '--json'], json],
    ] as const) {
      expect(await runOpsDigestCli([...args], {
        env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
        out: output.out,
        err: output.err,
        fetchImpl: fetchImpl as typeof fetch,
      })).toBe(exit);
      expect(output.errors).toEqual([]);
      expect(output.logs.join('\n')).not.toContain('private-error-secret');
    }

    const payload = JSON.parse(json.logs.join('\n')) as { details: OpsDigestSnapshot };
    const snapshot = payload.details;
    expect(snapshot.ready).toBe(ready.ready);
    expect(snapshot.warnings).toHaveLength(1);
    expect(snapshot.warnings[0]?.path).toBe('resourceWatchdog.lastDecision');
    expect(human.logs.join('\n')).toContain(snapshot.warnings[0]!.summary);
    expect(human.logs.join('\n').split('\n').length).toBeLessThanOrEqual(20);
  });

  it('prints help and returns 0', async () => {
    const c = captureConsole();
    const code = await runOpsDigestCli(['--help'], { env: {}, out: c.out, err: c.err });
    expect(code).toBe(EXIT_OK);
    expect(c.logs.join('\n')).toMatch(/kookr ops digest/);
  });

  it('returns 2 when the verb is missing', async () => {
    const c = captureConsole();
    const code = await runOpsDigestCli([], { env: {}, out: c.out, err: c.err });
    expect(code).toBe(EXIT_USER_ERROR);
    expect(c.errors.join('\n')).toMatch(/verb is required/);
  });

  it('returns 2 on invalid KOOKR_PORT', async () => {
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_PORT: 'nope' },
      out: c.out,
      err: c.err,
    });
    expect(code).toBe(EXIT_USER_ERROR);
    expect(c.errors.join('\n')).toMatch(/KOOKR_PORT/);
  });

  it('returns 3 when no server is reachable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: {},
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
      // Hermetic: no on-disk snapshot ⇒ the offline degrade is a no-op here.
      offlineLoader: () => null,
    });
    expect(code).toBe(EXIT_NO_SERVER);
    expect(c.errors.join('\n')).toMatch(/no Kookr server reachable/);
  });

  it('exits 0 on healthy ready and prints required field paths', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) return jsonResponse(HEALTH_WITH_WARNINGS, 200);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    const text = c.logs.join('\n');
    expect(text).toMatch(/ready: yes/);
    expect(text).toContain('resourceWatchdog.pressureWhileDisabled');
    expect(text).toContain('capacity.phantomActive');
    // Both endpoints must be hit.
    const urls = fetchImpl.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.endsWith('/api/ready'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/api/health'))).toBe(true);
  });

  it('exits 1 on ready fail (HTTP 503)', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_FAIL, 503);
      if (url.endsWith('/api/health')) return jsonResponse(HEALTH_WITH_WARNINGS, 200);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_READY_FAIL);
    expect(c.logs.join('\n')).toMatch(/ready: NO/);
    expect(c.logs.join('\n')).toMatch(/failing critical: startup:recovering/);
  });

  it('prints a JSON envelope with --json', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) return jsonResponse(HEALTH_WITH_WARNINGS, 200);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest', '--json'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    const payload = JSON.parse(c.logs[0]!);
    expect(payload.ok).toBe(true);
    expect(payload.code).toBe('OK');
    expect(payload.details.signals.pressureWhileDisabled).toBe(true);
    expect(payload.details.signals.phantomActive).toBe(5);
    expect(
      payload.details.warnings.some(
        (w: { path: string }) => w.path === 'resourceWatchdog.pressureWhileDisabled',
      ),
    ).toBe(true);
  });

  it('falls back to diagnostics timer-health when health.timerHealth is missing (issue #2637)', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
        if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' }, 200);
        if (url.endsWith('/api/diagnostics/timer-health')) {
          return jsonResponse(TIMER_HEALTH_BODY, 200);
        }
        return jsonResponse({ error: 'not found' }, 404);
      });
      const c = captureConsole();
      const code = await runOpsDigestCli(['digest'], {
        env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
        out: c.out,
        err: c.err,
        fetchImpl: fetchImpl as typeof fetch,
      });
      expect(code).toBe(EXIT_OK);
      expect(c.logs.join('\n')).toContain('timerHealth.overdue');
      const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
      expect(urls.some((u) => u.endsWith('/api/diagnostics/timer-health'))).toBe(true);
      expect(timeoutSpy).toHaveBeenCalledWith(OPS_DIGEST_TIMER_FALLBACK_TIMEOUT_MS);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('treats timerHealth: null like a missing block and fetches diagnostics', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) {
        return jsonResponse({ status: 'ok', timerHealth: null }, 200);
      }
      if (url.endsWith('/api/diagnostics/timer-health')) {
        return jsonResponse(TIMER_HEALTH_BODY, 200);
      }
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    expect(c.logs.join('\n')).toContain('timerHealth.overdue');
    expect(
      fetchImpl.mock.calls.some((call) => String(call[0]).endsWith('/api/diagnostics/timer-health')),
    ).toBe(true);
  });

  it('still fetches diagnostics when health only has timerHealth.overdue=0', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) {
        return jsonResponse({ status: 'ok', timerHealth: { overdue: 0 } }, 200);
      }
      if (url.endsWith('/api/diagnostics/timer-health')) {
        return jsonResponse(TIMER_HEALTH_BODY, 200);
      }
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    expect(c.logs.join('\n')).toContain('timerHealth.overdue');
    expect(
      fetchImpl.mock.calls.some((call) => String(call[0]).endsWith('/api/diagnostics/timer-health')),
    ).toBe(true);
  });

  it('prints hook-ingestion p95 and one paused schedule from the live health body', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) {
        return jsonResponse({
          status: 'ok',
          timerHealth: { overdue: 0, loops: [] },
          hookIngestion: { p95LagMs: 43_000 },
          schedules: {
            schedulesPausedByFailure: [
              { id: 's1', name: 'orchestrator', consecutiveFailures: 3 },
            ],
          },
        }, 200);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    const text = c.logs.join('\n');
    expect(text).toContain('hookIngestion.p95LagMs');
    expect(text).toContain('schedules.schedulesPausedByFailure');
    expect(text.split('\n').length).toBeLessThanOrEqual(20);
  });

  it('does not fetch timer-health when health already answers overdue and never-fired', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) {
        return jsonResponse({ status: 'ok', timerHealth: { overdue: 0, loops: [] } }, 200);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    expect(c.logs.join('\n')).toMatch(/warnings: none/);
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls).toHaveLength(2);
    expect(urls.some((u) => u.endsWith('/api/ready'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/api/health'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/api/diagnostics/timer-health'))).toBe(false);
  });

  it('keeps digest ok when the timer-health fallback times out', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
        if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' }, 200);
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        });
      });
      const c = captureConsole();
      const code = await runOpsDigestCli(['digest'], {
        env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
        out: c.out,
        err: c.err,
        fetchImpl: fetchImpl as typeof fetch,
      });
      expect(timeoutSpy).toHaveBeenCalledWith(OPS_DIGEST_TIMER_FALLBACK_TIMEOUT_MS);
      expect(code).toBe(EXIT_OK);
      expect(c.logs.join('\n')).toMatch(/warnings: none/);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('returns READY_FAIL code in JSON when ready is false', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_FAIL, 503);
      if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' }, 200);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest', '--json'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_READY_FAIL);
    const payload = JSON.parse(c.logs[0]!);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('READY_FAIL');
  });

  it('attaches KOOKR_API_TOKEN as Bearer auth', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' }, 200);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    await runOpsDigestCli(['digest'], {
      env: {
        KOOKR_API_BASE_URL: 'http://127.0.0.1:4800',
        KOOKR_API_TOKEN: '  secret  ',
      },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    for (const call of fetchImpl.mock.calls) {
      const init = call[1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer secret');
    }
  });

  it('returns 4 when health is non-2xx', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      if (url.endsWith('/api/health')) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
      // Hermetic: no on-disk snapshot ⇒ the offline degrade is a no-op here.
      offlineLoader: () => null,
    });
    expect(code).toBe(EXIT_SERVER_ERROR);
    expect(c.errors.join('\n')).toMatch(/HTTP 500/);
  });
});

describe('kookr ops digest offline last-good (issue #2495)', () => {
  function fakeRead(overrides: Partial<LastGoodHealthRead> = {}): LastGoodHealthRead {
    return {
      path: '/tmp/kookr-test/.kookr/last-good-health.json',
      mtimeMs: 1_000_000,
      ageMs: 42_000,
      snapshot: {
        schemaVersion: 'last-good-health.v1',
        capturedAt: '2026-08-17T00:00:00.000Z',
        truncated: false,
        health: HEALTH_WITH_WARNINGS,
      },
      ...overrides,
    };
  }

  describe('resolveOpsKookrDirs (explicit config is authoritative)', () => {
    it('returns only KOOKR_DIR when set', () => {
      expect(resolveOpsKookrDirs({ KOOKR_DIR: '/custom', HOME: '/h', KOOKR_PORT: '4800' }))
        .toEqual(['/custom']);
    });
    it('returns only the port-derived dir when KOOKR_PORT is set', () => {
      expect(resolveOpsKookrDirs({ HOME: '/h', KOOKR_PORT: '4800' })).toEqual(['/h/.kookr']);
      expect(resolveOpsKookrDirs({ HOME: '/h', KOOKR_PORT: '4802' })).toEqual(['/h/.kookr-4802']);
    });
    it('probes both default-port dirs in the fully-auto case', () => {
      expect(resolveOpsKookrDirs({ HOME: '/h' })).toEqual(['/h/.kookr', '/h/.kookr-4801']);
    });
    it('yields no candidate for an invalid KOOKR_PORT', () => {
      expect(resolveOpsKookrDirs({ HOME: '/h', KOOKR_PORT: 'nope' })).toEqual([]);
    });
  });

  describe('loadOfflineSnapshot picks the freshest across candidate dirs', () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ops-offline-')); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it('selects the newest last-good-health.json by mtime', () => {
      const older = join(root, '.kookr');
      const newer = join(root, '.kookr-4801');
      new LastGoodHealthWriter({ kookrDir: older, now: () => 1 }).record({ status: 'old', agents: 1 });
      new LastGoodHealthWriter({ kookrDir: newer, now: () => 2 }).record({ status: 'new', agents: 2 });
      // Force the newer dir's file to have a later mtime.
      utimesSync(join(older, 'last-good-health.json'), 1000, 1000);
      utimesSync(join(newer, 'last-good-health.json'), 2000, 2000);
      const read = loadOfflineSnapshot({ HOME: root }, 3_000_000);
      expect(read).not.toBeNull();
      expect(read!.snapshot.health.status).toBe('new');
    });

    it('returns null when no snapshot exists', () => {
      expect(loadOfflineSnapshot({ HOME: root }, 1000)).toBeNull();
    });

    it.each(['gauges', 'minimal'])('reports the saved SAFE MODE pause offline after %s trimming', async (tier) => {
      const env = { KOOKR_DIR: root };
      const writer = new LastGoodHealthWriter({ kookrDir: root, now: () => 1 });
      writer.record({
        ...HEALTH_WITH_WARNINGS,
        blob: 'x'.repeat(50 * 1024),
        ...(tier === 'minimal' ? { attentionQueue: { blob: 'x'.repeat(50 * 1024) } } : {}),
        safeMode: { engaged: true, since: '2026-09-13T00:00:00.000Z' },
      });
      const read = loadOfflineSnapshot(env, 2);
      expect(read?.snapshot.truncated).toBe(true);
      expect(statSync(read!.path).size).toBeLessThanOrEqual(LAST_GOOD_HEALTH_SIZE_CAP_BYTES);
      const fetchImpl = vi.fn<typeof fetch>();
      const human = captureConsole();
      expect(await runOpsDigestCli(['digest', '--offline'], {
        ...human, env, fetchImpl,
      })).toBe(EXIT_OK);
      expect(human.logs.join('\n')).toContain('safeMode.engaged=true since=2026-09-13T00:00:00.000Z');
      const json = captureConsole();
      expect(await runOpsDigestCli(['digest', '--offline', '--json'], {
        ...json, env, fetchImpl,
      })).toBe(EXIT_OK);
      expect(JSON.parse(json.logs[0])).toMatchObject({
        code: 'OFFLINE_SNAPSHOT',
        details: { offline: { truncated: true, signals: { safeModeEngaged: true } } },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  it('formatOpsDigestOffline reports staleness and reuses the live warning set', () => {
    const text = formatOpsDigestOffline(fakeRead());
    expect(text).toContain('offline');
    expect(text).toContain('stale');
    expect(text).toContain('captured=2026-08-17T00:00:00.000Z');
    // Same signal paths the live digest would surface.
    expect(text).toContain('resourceWatchdog.pressureWhileDisabled');
    expect(text).toContain('capacity.phantomActive');
    expect(text).toContain('dataDirectory.diskFreePercent=4.2% (low)');
  });

  it('--offline prints the snapshot and exits 0', async () => {
    const cap = captureConsole();
    const code = await runOpsDigestCli(['digest', '--offline'], {
      ...cap,
      env: {},
      offlineLoader: () => fakeRead(),
      nowMs: () => 5,
    });
    expect(code).toBe(EXIT_OK);
    expect(cap.logs.join('\n')).toContain('offline');
    expect(cap.errors).toEqual([]);
  });

  it('--offline --json emits an OFFLINE_SNAPSHOT envelope', async () => {
    const cap = captureConsole();
    const code = await runOpsDigestCli(['digest', '--offline', '--json'], {
      ...cap,
      env: {},
      offlineLoader: () => fakeRead(),
    });
    expect(code).toBe(EXIT_OK);
    const env = JSON.parse(cap.logs[0]!);
    expect(env).toMatchObject({
      ok: true,
      code: 'OFFLINE_SNAPSHOT',
      details: { offline: { ageMs: 42_000 } },
    });
  });

  it('--offline exits EXIT_NO_SNAPSHOT when none is on disk', async () => {
    const cap = captureConsole();
    const code = await runOpsDigestCli(['digest', '--offline', '--json'], {
      ...cap,
      env: { HOME: '/nope' },
      offlineLoader: () => null,
    });
    expect(code).toBe(EXIT_NO_SNAPSHOT);
    const env = JSON.parse(cap.logs[0]!);
    expect(env).toMatchObject({ ok: false, code: 'NO_SNAPSHOT' });
    expect(env.details.dirs).toEqual(['/nope/.kookr', '/nope/.kookr-4801']);
  });

  it('auto-degrades to the snapshot when no server is reachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const cap = captureConsole();
    const code = await runOpsDigestCli(['digest'], {
      ...cap,
      env: {},
      offlineLoader: () => fakeRead(),
    });
    expect(code).toBe(EXIT_NO_SERVER);
    expect(cap.errors.join('\n')).toContain('no Kookr server reachable');
    expect(cap.logs.join('\n')).toContain('offline');
  });

  it('auto-degrade surfaces the snapshot in the --json NO_SERVER envelope', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const cap = captureConsole();
    const code = await runOpsDigestCli(['digest', '--json'], {
      ...cap,
      env: {},
      offlineLoader: () => fakeRead(),
    });
    expect(code).toBe(EXIT_NO_SERVER);
    const env = JSON.parse(cap.logs[0]!);
    expect(env).toMatchObject({ code: 'NO_SERVER', details: { offline: { ageMs: 42_000 } } });
  });

  it('does not degrade when the server is reachable (offline loader untouched)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const href = typeof url === 'string' ? url : url.href;
      if (href.endsWith('/api/ready')) return jsonResponse(READY_OK, 200);
      return jsonResponse(HEALTH_WITH_WARNINGS, 200);
    }));
    const cap = captureConsole();
    const loader = vi.fn(() => fakeRead());
    const code = await runOpsDigestCli(['digest', '--json'], {
      ...cap,
      env: { KOOKR_PORT: '4800' },
      offlineLoader: loader,
    });
    expect(code).toBe(EXIT_OK);
    expect(loader).not.toHaveBeenCalled();
  });
});


describe('ops digest --all-warnings', () => {
  const read: LastGoodHealthRead = {
    path: '/tmp/ops-all-warnings/last-good-health.json',
    mtimeMs: 1_000_000,
    ageMs: 42_000,
    snapshot: {
      schemaVersion: 'last-good-health.v1',
      capturedAt: '2026-09-14T00:00:00.000Z',
      truncated: false,
      health: HEALTH_ALL_WARNINGS,
    },
  };

  it('parses expansion with JSON and offline flags in either order', () => {
    for (const args of [
      ['digest', '--all-warnings', '--offline', '--json'],
      ['--all-warnings', '--json', '--offline', 'digest'],
    ]) {
      expect(parseOpsDigestArgs(args)).toEqual({
        verb: 'digest', json: true, offline: true, allWarnings: true, help: false,
      });
    }
  });

  it('preserves the default first five and exposes every supported category on request', () => {
    const compact = collectOpsDigestWarnings(HEALTH_ALL_WARNINGS);
    const expanded = collectOpsDigestWarnings(HEALTH_ALL_WARNINGS, { allWarnings: true });
    expect(compact.warnings.map(w => w.path)).toEqual(ALL_WARNING_PATHS.slice(0, 5));
    expect(expanded.warnings.map(w => w.path)).toEqual(ALL_WARNING_PATHS);
    expect(expanded.warnings.slice(0, 5)).toEqual(compact.warnings);
    expect(expanded.signals).toEqual(compact.signals);
  });

  it.each(['live', 'offline', 'unreachable', 'rejected', 'autodetect'] as const)(
    'preserves JSON expansion, labeling, and exit status through %s', async (mode) => {
      for (const allWarnings of [false, true]) {
        const c = captureConsole();
        const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
          if (mode === 'unreachable' || mode === 'autodetect') throw new Error('ECONNREFUSED');
          return String(input).endsWith('/api/ready')
            ? jsonResponse(READY_OK)
            : jsonResponse(HEALTH_ALL_WARNINGS, mode === 'rejected' ? 503 : 200);
        });
        const exit = await runOpsDigestCli([
          'digest', '--json', ...(mode === 'offline' ? ['--offline'] : []),
          ...(allWarnings ? ['--all-warnings'] : []),
        ], {
          ...c, env: mode === 'autodetect' ? {} : { KOOKR_PORT: '4800' }, fetchImpl,
          offlineLoader: () => read,
        });
        expect(exit).toBe(mode === 'rejected' ? EXIT_SERVER_ERROR
          : mode === 'unreachable' || mode === 'autodetect' ? EXIT_NO_SERVER : EXIT_OK);
        const envelope = JSON.parse(c.logs[0]!);
        const details = mode === 'live' ? envelope.details : envelope.details.offline;
        expect(details.warnings.map((w: { path: string }) => w.path))
          .toEqual(allWarnings ? ALL_WARNING_PATHS : ALL_WARNING_PATHS.slice(0, 5));
        if (allWarnings) {
          expect(details.warnings.find((w: { path: string }) => w.path === 'helperLlm.paused').value.paused[0].provider).toBe('claude');
          expect(details.warnings.find((w: { path: string }) => w.path === 'schedules.schedulesPausedByFailure').value.names)
            .toEqual(['nightly audit', 'hourly cleanup']);
        }
        if (mode !== 'live') {
          expect(details).toMatchObject({ ageMs: 42_000, capturedAt: read.snapshot.capturedAt, truncated: false });
          expect(envelope.code).toBe(mode === 'offline' ? 'OFFLINE_SNAPSHOT' : mode === 'rejected' ? 'SERVER_ERROR' : 'NO_SERVER');
        }
        if (mode === 'offline') expect(fetchImpl).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['live', 'offline', 'fallback'] as const)(
    'keeps expanded %s human warnings beyond physical line twenty', async (mode) => {
      // A retained multi-line pressure explanation places the final categories
      // past physical line twenty without inventing extra warning categories.
      const health = {
        ...HEALTH_ALL_WARNINGS,
        resourceWatchdog: {
          ...HEALTH_ALL_WARNINGS.resourceWatchdog,
          pressureWhileDisabledReason: Array.from({ length: 12 }, (_, i) => `pressure detail ${i}`).join('\n'),
        },
      };
      const c = captureConsole();
      await runOpsDigestCli(['digest', '--all-warnings', ...(mode === 'offline' ? ['--offline'] : [])], {
        ...c, env: { KOOKR_PORT: '4800' },
        offlineLoader: () => ({ ...read, snapshot: { ...read.snapshot, health } }),
        fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
          if (mode === 'fallback') throw new Error('ECONNREFUSED');
          return jsonResponse(String(input).endsWith('/api/ready') ? READY_OK : health);
        }),
      });
      const output = c.logs.join('\n');
      expect(output).toContain('warnings (16):');
      expect(output).not.toContain('(truncated)');
      for (const path of ALL_WARNING_PATHS) expect(output).toContain(path);
      expect(output.split('\n').findIndex(line => line.includes('dataDirectory.diskFreePercent'))).toBeGreaterThanOrEqual(20);
      if (mode !== 'live') expect(output).toContain('42s stale');
    },
  );

  it.each([false, true])('keeps compact human output capped and ordered with offline=%s', async (offline) => {
    const c = captureConsole();
    await runOpsDigestCli(['digest', ...(offline ? ['--offline'] : [])], {
      ...c, env: { KOOKR_PORT: '4800' }, offlineLoader: () => read,
      fetchImpl: vi.fn(async (input: RequestInfo | URL) =>
        jsonResponse(String(input).endsWith('/api/ready') ? READY_OK : HEALTH_ALL_WARNINGS)),
    });
    const lines = c.logs.join('\n').split('\n');
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines.filter(line => line.startsWith('  - ')).map(line => line.slice(4).split(':')[0]))
      .toEqual(ALL_WARNING_PATHS.slice(0, 5));
    expect(c.logs[0]).toContain('warnings (5 of 16; cap 5):');
  });

  it('prints non-truncated warning count without /5 suffix', () => {
    const collected = collectOpsDigestWarnings({
      capacity: { phantomActive: 2 },
      dataDirectory: { diskFreePercent: 5 },
    });
    expect(collected.totalWarnings).toBe(2);
    const snap: OpsDigestSnapshot = {
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      ...collected,
    };
    const rendered = formatOpsDigestHuman(snap);
    expect(rendered).toContain('warnings (2):');
    expect(rendered).not.toContain('warnings (2/5):');
  });

  it('warns and displays cacheAge when healthCacheAgeMs exceeds HEALTH_CACHE_AGE_WARN_MS', () => {
    const quiet = collectOpsDigestWarnings({ healthCacheAgeMs: HEALTH_CACHE_AGE_WARN_MS });
    expect(quiet.signals.healthCacheAgeMs).toBe(HEALTH_CACHE_AGE_WARN_MS);
    expect(quiet.warnings.find((w) => w.path === 'healthCacheAgeMs')).toBeUndefined();

    const stale = collectOpsDigestWarnings({ healthCacheAgeMs: HEALTH_CACHE_AGE_WARN_MS + 1_250 });
    expect(stale.signals.healthCacheAgeMs).toBe(HEALTH_CACHE_AGE_WARN_MS + 1_250);
    expect(stale.warnings).toContainEqual(
      expect.objectContaining({
        path: 'healthCacheAgeMs',
        value: HEALTH_CACHE_AGE_WARN_MS + 1_250,
      }),
    );

    const human = formatOpsDigestHuman({
      baseUrl: 'http://127.0.0.1:4800',
      ready: true,
      readyHttpStatus: 200,
      failingCritical: [],
      ...stale,
    });
    expect(human).toContain(`cacheAge=${HEALTH_CACHE_AGE_WARN_MS + 1_250}ms`);
  });

  it('warns on quotaPoller disabled, auth_failed, and sustained backoff', () => {
    const disabled = collectOpsDigestWarnings({
      quotaPoller: { state: 'disabled', consecutiveFailures: 0, lastError: 'credentials missing' },
    });
    expect(disabled.warnings).toContainEqual(
      expect.objectContaining({
        path: 'quotaPoller.state',
        summary: 'quotaPoller.state=disabled lastError=credentials missing',
      }),
    );

    const authFailed = collectOpsDigestWarnings({
      quotaPoller: { state: 'auth_failed', consecutiveFailures: 1, lastError: '401\n\x1bunauthorized' },
    });
    expect(authFailed.warnings).toContainEqual(
      expect.objectContaining({
        path: 'quotaPoller.state',
        summary: 'quotaPoller.state=auth_failed consecutiveFailures=1 lastError=401 unauthorized',
      }),
    );

    const longError = 'x'.repeat(200);
    const backoffWarn = collectOpsDigestWarnings({
      quotaPoller: { state: 'backoff', consecutiveFailures: 3, lastError: longError },
    });
    const qpWarning = backoffWarn.warnings.find((w) => w.path === 'quotaPoller.state');
    expect(qpWarning).toBeDefined();
    expect(qpWarning!.summary).toContain('quotaPoller.state=backoff consecutiveFailures=3 lastError=');
    expect(qpWarning!.summary).toContain('...');
    expect(qpWarning!.summary.length).toBeLessThan(longError.length);

    const backoffQuiet = collectOpsDigestWarnings({
      quotaPoller: { state: 'backoff', consecutiveFailures: 2, lastError: '429 rate limited' },
    });
    expect(backoffQuiet.warnings.find((w) => w.path === 'quotaPoller.state')).toBeUndefined();

    const idleQuiet = collectOpsDigestWarnings({
      quotaPoller: { state: 'idle', consecutiveFailures: 0, lastError: null },
    });
    expect(idleQuiet.warnings.find((w) => w.path === 'quotaPoller.state')).toBeUndefined();
  });

  it('omits consecutiveFailures when missing/null/non-finite on paused schedules', () => {
    const missing = collectOpsDigestWarnings({
      schedules: {
        schedulesPausedByFailure: [{ id: 's1', name: 'nightly audit' }],
      },
    });
    expect(missing.warnings).toContainEqual(
      expect.objectContaining({
        path: 'schedules.schedulesPausedByFailure',
        summary: 'schedules.schedulesPausedByFailure=1 (nightly audit)',
      }),
    );
    expect(missing.warnings[0]!.summary).not.toContain('consecutiveFailures=');

    const nullAndNaN = collectOpsDigestWarnings({
      schedules: {
        schedulesPausedByFailure: [
          { id: 's1', name: 'hourly cleanup', consecutiveFailures: null },
          { id: 's2', name: 'bad', consecutiveFailures: Number.NaN },
        ],
      },
    });
    expect(nullAndNaN.warnings[0]!.summary).toBe(
      'schedules.schedulesPausedByFailure=2 (hourly cleanup) (+1 more)',
    );

    const explicitZero = collectOpsDigestWarnings({
      schedules: {
        schedulesPausedByFailure: [{ id: 's1', name: 'explicit zero', consecutiveFailures: 0 }],
      },
    });
    expect(explicitZero.warnings[0]!.summary).toBe(
      'schedules.schedulesPausedByFailure=1 (explicit zero consecutiveFailures=0)',
    );
  });

  it('labels trimmed offline evidence and does not reconstruct missing warnings', async () => {
    const c = captureConsole();
    const health = { ...HEALTH_ALL_WARNINGS, helperLlm: undefined, schedules: undefined };
    await runOpsDigestCli(['digest', '--offline', '--json', '--all-warnings'], {
      ...c, env: {},
      offlineLoader: () => ({ ...read, snapshot: { ...read.snapshot, truncated: true, health } }),
    });
    const offline = JSON.parse(c.logs[0]!).details.offline;
    expect(offline.truncated).toBe(true);
    expect(offline.ageMs).toBe(42_000);
    expect(offline.warnings.map((w: { path: string }) => w.path)).toEqual(
      ALL_WARNING_PATHS.filter(path => path !== 'helperLlm.paused' && path !== 'schedules.schedulesPausedByFailure'),
    );
    expect(formatOpsDigestOffline({ ...read, snapshot: { ...read.snapshot, truncated: true, health } }, { allWarnings: true }))
      .toContain('snapshot trimmed to gauges');
  });

  it('bypasses the presentation cap for a larger future warning set only when requested', () => {
    const snap: OpsDigestSnapshot = {
      baseUrl: 'http://127.0.0.1:4800', ready: true, readyHttpStatus: 200, failingCritical: [],
      ...collectOpsDigestWarnings(HEALTH_ALL_WARNINGS, { allWarnings: true }),
    };
    snap.warnings = Array.from({ length: 25 }, (_, i) => ({ path: `warning.${i}`, summary: `warning ${i}` }));
    expect(formatOpsDigestHuman(snap).split('\n')).toHaveLength(20);
    expect(formatOpsDigestHuman(snap)).not.toContain('warning.24');
    const expanded = formatOpsDigestHuman(snap, { allWarnings: true });
    expect(expanded.split('\n').length).toBeGreaterThan(20);
    expect(expanded).toContain('warning.24');
    expect(expanded).not.toContain('(truncated)');
  });

  it.each([false, true])('preserves ready-failed status with expansion=%s', async (allWarnings) => {
    const c = captureConsole();
    const exit = await runOpsDigestCli(['digest', '--json', ...(allWarnings ? ['--all-warnings'] : [])], {
      ...c, env: { KOOKR_PORT: '4800' },
      fetchImpl: vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/api/ready')
        ? jsonResponse(READY_FAIL, 503) : jsonResponse(HEALTH_ALL_WARNINGS)),
    });
    expect(exit).toBe(EXIT_READY_FAIL);
    expect(JSON.parse(c.logs[0]!)).toMatchObject({ ok: false, code: 'READY_FAIL' });
  });

  it('rejects timers expansion and unknown flags without making requests', async () => {
    for (const args of [['timers', '--all-warnings'], ['digest', '--all-warnings', '--nope']]) {
      const c = captureConsole();
      const fetchImpl = vi.fn();
      expect(await runOpsDigestCli(args, { ...c, env: {}, fetchImpl })).toBe(EXIT_USER_ERROR);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('advertises expansion and the retained-evidence limit in help', async () => {
    const c = captureConsole();
    expect(await runOpsDigestCli(['--help'], c)).toBe(EXIT_OK);
    expect(c.logs[0]).toContain('--all-warnings');
    expect(c.logs[0]).toContain('evidence retained in the snapshot');
  });
});

describe('kookr ops timers (issue #2639)', () => {
  it('prints every registered loop with last-fired or never and overdue', () => {
    const snap = parseTimerHealthBody(TIMER_HEALTH_BODY);
    expect(snap).not.toBeNull();
    const text = formatOpsTimersHuman(snap!);
    expect(text).toContain('maintenancePrune  last=never  interval=3600000ms  overdue=true');
    expect(text).toContain(
      'save  last=2026-08-18T11:59:00.000Z  interval=30000ms  overdue=false',
    );
    expect(text).not.toMatch(/tokenScan|watchdog|liveness/);
  });

  it('does not invent loop names the server omitted', () => {
    const snap = parseTimerHealthBody({
      schemaVersion: 'timer-health.v1',
      generatedAt: '2026-08-18T12:00:00.000Z',
      loops: [
        { name: 'save', lastFiredAt: null, expectedIntervalMs: 30_000, overdue: false },
      ],
    });
    expect(snap?.loops.map((l) => l.name)).toEqual(['save']);
    expect(formatOpsTimersHuman(snap!)).not.toMatch(
      /tokenScan|watchdog|maintenancePrune/,
    );
  });

  it('drops nameless rows instead of filling them in', () => {
    const snap = parseTimerHealthBody({
      loops: [
        { lastFiredAt: null, expectedIntervalMs: 1, overdue: true },
        { name: 'save', lastFiredAt: null, expectedIntervalMs: 1, overdue: false },
      ],
    });
    expect(snap?.loops.map((l) => l.name)).toEqual(['save']);
    expect(snap?.overdue).toEqual([]);
  });

  it('prints the live table via GET /api/diagnostics/timer-health', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/diagnostics/timer-health')) {
        return jsonResponse(TIMER_HEALTH_BODY, 200);
      }
      return jsonResponse({ error: 'not found' }, 404);
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    const text = c.logs.join('\n');
    expect(text).toContain(
      'timers  loops=2  overdue=1  generated=2026-08-18T12:00:00.000Z',
    );
    expect(text).toContain(
      'maintenancePrune  last=never  interval=3600000ms  overdue=true',
    );
    expect(text).toContain(
      'save  last=2026-08-18T11:59:00.000Z  interval=30000ms  overdue=false',
    );
    const loopNames = text
      .split('\n')
      .slice(1)
      .map((line) => line.split(/\s+/)[0]);
    expect(loopNames).toEqual(['maintenancePrune', 'save']);
    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([
      'http://127.0.0.1:4800/api/diagnostics/timer-health',
    ]);
  });

  it('--json returns the timer-health document plus a computed overdue list', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(TIMER_HEALTH_BODY, 200));
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers', '--json'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    const payload = JSON.parse(c.logs[0]!);
    expect(payload.ok).toBe(true);
    expect(payload.code).toBe('OK');
    expect(payload.details.schemaVersion).toBe('timer-health.v1');
    expect(payload.details.generatedAt).toBe('2026-08-18T12:00:00.000Z');
    expect(payload.details.loops).toEqual(TIMER_HEALTH_BODY.loops);
    expect(payload.details.overdue).toEqual(['maintenancePrune']);
  });

  it('uses a 5-second fetch timeout and exits non-zero on abort', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal?.aborted) {
          throw Object.assign(new Error('The operation was aborted due to timeout'), {
            name: 'TimeoutError',
          });
        }
        return jsonResponse(TIMER_HEALTH_BODY, 200);
      });
      timeoutSpy.mockReturnValue(AbortSignal.abort());
      const c = captureConsole();
      const code = await runOpsDigestCli(['timers'], {
        env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
        out: c.out,
        err: c.err,
        fetchImpl: fetchImpl as typeof fetch,
      });
      expect(timeoutSpy).toHaveBeenCalledWith(OPS_TIMERS_TIMEOUT_MS);
      expect(OPS_TIMERS_TIMEOUT_MS).toBe(5_000);
      expect(code).toBe(EXIT_NO_SERVER);
      expect(c.errors.join('\n')).toMatch(/no Kookr server reachable/);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('returns 3 when no server is reachable and does not print invented loops', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers'], {
      env: {},
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
      offlineLoader: () => ({
        path: '/tmp/last-good-health.json',
        mtimeMs: 1,
        ageMs: 1,
        snapshot: {
          schemaVersion: 'last-good-health.v1',
          capturedAt: '2026-08-17T00:00:00.000Z',
          truncated: false,
          health: HEALTH_WITH_WARNINGS,
        },
      }),
    });
    expect(code).toBe(EXIT_NO_SERVER);
    expect(c.logs).toEqual([]);
    expect(c.errors.join('\n')).toMatch(/no Kookr server reachable/);
    expect(c.errors.join('\n') + c.logs.join('\n')).not.toMatch(
      /offline|last-good|ready:/,
    );
  });

  it('prints (none registered) when the server reports an empty loop list', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        { schemaVersion: 'timer-health.v1', generatedAt: '2026-08-18T12:00:00.000Z', loops: [] },
        200,
      ),
    );
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    expect(c.logs.join('\n')).toContain('(none registered)');
    expect(c.logs.join('\n')).not.toMatch(/tokenScan|watchdog|maintenancePrune/);
  });

  it('returns 4 when timer-health is not a loops document', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'ok' }, 200));
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers', '--json'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_SERVER_ERROR);
    const payload = JSON.parse(c.logs[0]!);
    expect(payload).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
    expect(payload.message).toMatch(/unexpected timer-health payload/);
  });

  it('returns 4 when timer-health is non-2xx', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'boom' }, 500));
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_SERVER_ERROR);
    expect(c.errors.join('\n')).toMatch(/HTTP 500/);
  });

  it('rejects --offline for timers', async () => {
    const c = captureConsole();
    const code = await runOpsDigestCli(['timers', '--offline', '--json'], {
      env: {},
      out: c.out,
      err: c.err,
    });
    expect(code).toBe(EXIT_USER_ERROR);
    const payload = JSON.parse(c.logs[0]!);
    expect(payload).toMatchObject({
      ok: false,
      code: 'USER_ERROR',
      message: '--offline is not supported for timers',
    });
  });

  it('attaches KOOKR_API_TOKEN as Bearer auth', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(TIMER_HEALTH_BODY, 200));
    const c = captureConsole();
    await runOpsDigestCli(['timers'], {
      env: {
        KOOKR_API_BASE_URL: 'http://127.0.0.1:4800',
        KOOKR_API_TOKEN: '  secret  ',
      },
      out: c.out,
      err: c.err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret');
  });
});
