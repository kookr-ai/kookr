import { execFile } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {
  classifyKbDoctorCommandResult,
  classifyKbSearchSmokeResult,
  type DependencyCommandResult,
  type LaunchPreflightFinding,
} from '../core/launch-dependency-preflight.js';
import {
  probeAgentBinary,
  probeBinaryFlagSupport,
  type ProbeExecRunner,
} from '../adapters/probe-agent-binary.js';
import {
  formatGrokAuthPreflightFailure,
  inspectGrokAuthFile,
  type GrokAuthPreflightResult,
} from '../adapters/grok-auth-preflight.js';
import { sharedGrokAuthPath } from '../adapters/grok-home-composer.js';
import { GROK_AGENT_BIN_ENV } from '../adapters/grok-launch-args.js';
import {
  readAlertArtifact,
  type AlertArtifact,
} from '../server/prod-smoke.js';
import { prodSmokeTickAlertPath } from '../server/prod-smoke-tick.js';
import { resolveMaintenancePruneIntervalHours } from '../server/maintenance-prune-schedule.js';
import { isDefaultOnFlagEnabled } from '../core/default-on-flag.js';
import { loadOptionalEnvFile, PACKAGE_ROOT, resolveVendoredDtachCandidates } from '../server/package-paths.js';
import { autoPortAmbiguous, resolveKookrDataDir } from './kookr-maintenance.js';
import {
  parseGithubStatusBody,
  type GithubStatusSnapshot,
} from './kookr-github.js';
import { DEFAULT_DTACH_PRESSURE_SOFT_BOUND } from '../core/resource-watchdog-eval.js';
import type { ResourceWatchdogHealthSnapshot } from '../core/resource-watchdog-types.js';
import { checkPipelineStarvationState } from './doctor-pipeline-starvation-state.js';
import { findPlaybookTierShadows, type PlaybookTierShadow } from '../core/playbook-discovery.js';
import {
  describeScheduleRun,
  describeTierCopies,
  readEnabledSchedules,
  scheduleRunsForShadow,
  type TierCheckSchedules,
} from './kookr-playbook.js';

type DoctorCheckStatus = 'ok' | 'warn' | 'fail';
type DoctorStatus = 'ok' | 'warn' | 'fail';
type DoctorCategory = 'runtime' | 'launch-dependency' | 'agent' | 'github' | 'ops';

/** Stable doctor/diagnostic code for the host-stale dtach mismatch (issue #2348). */
export const HOST_STALE_DTACH_MISMATCH_CODE = 'host_stale_dtach_mismatch';

/** Stable doctor/diagnostic code for oversized hook-replay checkpoints (issue #2387). */
export const HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE = 'hook_replay_checkpoints_oversize';

/**
 * Default soft bound for hook-replay checkpoint map session entries (issue #2387).
 * Live ops has observed multi-thousand session maps (~21 MB); 2000 is a soft
 * preflight threshold — never a hard fail.
 */
export const DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND = 2000;

/**
 * Default soft bound for hook-replay checkpoint map file size in bytes (issue #2387).
 * 5 MiB — far below the multi-MB live observation while still catching growth early.
 */
export const DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND = 5 * 1024 * 1024;

/**
 * Ratio of arrivals lacking a write timestamp above which the doctor WARNs that
 * ingestion-lag numbers are unreliable (issue #3079). Live ops observed ~48%;
 * 0.25 catches that band while leaving healthy fleets (payload/mtime timestamps
 * present) green. Ratio-based on purpose — the writer-timestamp fix will lower
 * the raw count, so an absolute threshold would drift.
 */
export const DEFAULT_MISSING_WRITE_TS_RATIO_WARN = 0.25;

/**
 * Minimum total arrivals before the missing-write-timestamp ratio is trusted
 * (issue #3079). Below this, a couple of missing-timestamp events on a quiet
 * session would spike the ratio; the guard keeps low-traffic sessions green.
 */
export const DEFAULT_MISSING_WRITE_TS_MIN_SAMPLE = 50;

export interface DoctorCheck {
  id: string;
  label: string;
  category: DoctorCategory;
  status: DoctorCheckStatus;
  required: boolean;
  summary: string;
  detail?: string;
  recommendedAction?: string;
}

export interface DoctorJsonReport {
  ok: boolean;
  status: DoctorStatus;
  generatedAt: string;
  checks: DoctorCheck[];
}

interface CommandRunner {
  (file: string, args: readonly string[], options?: { timeoutMs?: number }): Promise<DependencyCommandResult>;
}

/**
 * Live probe of resourceWatchdog from /api/health (issues #1988 / #2354).
 * null = unreachable / unknown. Boolean form kept for older test injectors.
 */
export interface ResourceWatchdogProbeSnapshot {
  enabled: boolean;
  lastSampleAt?: string | null;
  sampleFreshness?: ResourceWatchdogHealthSnapshot['sampleFreshness'];
  pressureWhileDisabled?: boolean;
  pressureWhileDisabledReason?: string | null;
  lastDecision?: string | null;
  autoEnableOnPressure?: boolean;
}

type ResourceWatchdogEnabledProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<boolean | ResourceWatchdogProbeSnapshot | null>;

/**
 * Live probe of hungSuspect residual + hungSuspectTtlReclaim from /api/health
 * (issue #2231). null = unreachable / unknown / block absent — doctor stays green.
 */
export interface HungSuspectReclaimProbeSnapshot {
  hungSuspectCount: number;
  reclaimedTotal: number;
  reclaimAttempted: number;
  skippedOpenPrFailsafe: number;
  skippedUnderTtl: number;
  skippedNoLiveness: number;
  skippedProviderPaused: number;
  /** Supervisors held because their next supervision wake is scheduled (issue #4162). */
  skippedSupervisionWakeScheduled: number;
  lastCandidatesConsidered: number;
  /** Last reclaim pass outcomes (`outcome` strings from hung-suspect-ttl). */
  lastOutcomes: Array<{ outcome: string }>;
}

type HungSuspectReclaimProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<HungSuspectReclaimProbeSnapshot | null>;

/**
 * Live probe of schedules.schedulesPausedByFailure from GET /api/health
 * (issue #2425). null = unreachable / unknown — doctor stays green.
 * Empty `schedules` = none paused (health omits the array when empty).
 */
export interface SchedulesPausedByFailureEntry {
  id: string;
  name: string;
  consecutiveFailures: number;
}

export interface SchedulesPausedByFailureProbeSnapshot {
  schedules: SchedulesPausedByFailureEntry[];
}

type SchedulesPausedByFailureProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<SchedulesPausedByFailureProbeSnapshot | null>;

/**
 * Live probe of schedules.deadManSelfHeal from GET /api/health (issue #3248).
 * null = unreachable / unknown — doctor stays green.
 * `deadManSelfHeal: null` = field omitted (self-heal never acted).
 */
export interface DeadManSelfHealCounters {
  attempts: number;
  successes: number;
  escalated: boolean;
  class?: 'auth_expired';
}

export interface DeadManSelfHealProbeSnapshot {
  deadManSelfHeal: DeadManSelfHealCounters | null;
}

type DeadManSelfHealProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<DeadManSelfHealProbeSnapshot | null>;

/**
 * Live probe of maintenancePrune.lastFiredAt from /api/diagnostics/timer-health
 * (issue #2080). Outer null = unreachable / unknown; inner lastFiredAt null =
 * loop registered but never fired yet.
 */
type MaintenancePruneTimerProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<{ lastFiredAt: string | null } | null>;

/**
 * Live probe of GET /api/github/status (issue #2098). null = unreachable /
 * unknown / no API base configured — doctor stays green (hermetic offline).
 */
type GithubScannerStatusProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<GithubStatusSnapshot | null>;

/**
 * Live probe of hook-ingestion lag gauges (issue #2320). null = unreachable /
 * unknown / no API base — doctor stays green (hermetic offline).
 *
 * `totalArrivals` / `missingWriteTimestampCount` back the missing-write-timestamp
 * advisory (issue #3079); both default to 0 when the diagnostics body omits them.
 */
export interface HookIngestionLagProbeSnapshot {
  sessionCount: number;
  notableLagCount: number;
  lagWarningThresholdMs: number;
  totalArrivals: number;
  missingWriteTimestampCount: number;
}

type HookIngestionLagProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<HookIngestionLagProbeSnapshot | null>;

/**
 * Live probe of host-stale dtach vs session-reaper gauges from GET /api/health
 * (issue #2348). null = unreachable / unknown / gauges absent — doctor stays green.
 */
export interface HostStaleDtachProbeSnapshot {
  /** Host-wide `staleProcesses.dtach.count` from the health /proc cache. */
  dtachCount: number;
  /** Last session-reaper sweep orphan count (`sessionReaper.lastOrphanCount`). */
  lastOrphanCount: number;
  /** Last session-reaper sweep terminal-leak count. */
  lastTerminalLeakCount: number;
  /**
   * Soft bound for host excess (defaults to {@link DEFAULT_DTACH_PRESSURE_SOFT_BOUND}).
   * `<= 0` disables the check.
   */
  softBound?: number;
  /** Last host-stale reaper sweep counters (issue #2356), when health publishes them. */
  lastHostStaleDtachReaped?: number;
  skippedLiveAttached?: number;
  skippedUnderBound?: number;
}

type HostStaleDtachProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<HostStaleDtachProbeSnapshot | null>;

/**
 * Live probe of hookReplayCheckpoints gauges from GET /api/health (issue #2387).
 * null = unreachable / unknown / block absent or disabled — doctor stays green.
 */
export interface HookReplayCheckpointsProbeSnapshot {
  sessionCount: number;
  fileBytes: number;
  /**
   * Soft bound for session map entries (defaults to
   * {@link DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND}). `<= 0` disables the
   * session dimension.
   */
  sessionSoftBound?: number;
  /**
   * Soft bound for on-disk file size in bytes (defaults to
   * {@link DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND}). `<= 0` disables the
   * file-size dimension.
   */
  fileBytesSoftBound?: number;
}

type HookReplayCheckpointsProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<HookReplayCheckpointsProbeSnapshot | null>;

/**
 * One timed GET of `/api/ready` or `/api/health` (issue #2496).
 * `timedOut` is true when the abort budget fired; `status` is absent on
 * network errors. Never a required fail — this is the unattended latency signal.
 */
export interface HttpLatencyEndpointResult {
  elapsedMs: number;
  status?: number;
  timedOut: boolean;
  error?: string;
}

/**
 * Live HTTP-latency snapshot. `health` is null when ready already timed out
 * so doctor does not hang a second time on a wedged server.
 */
export interface HttpLatencyProbeSnapshot {
  ready: HttpLatencyEndpointResult;
  health: HttpLatencyEndpointResult | null;
}

type HttpLatencyProbe = (
  env: NodeJS.ProcessEnv,
) => Promise<HttpLatencyProbeSnapshot | null>;

/**
 * Read the durable prod-smoke-tick alert artifact (issue #2035).
 * Return null when the file is missing, unreadable, or not an alert.
 * Injected in unit tests so hermetic runs never touch the host data dir.
 */
type ProdSmokeTickAlertReader = (alertPath: string) => AlertArtifact | null;

interface RunDoctorDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Optional package root override for vendored asset checks (defaults to PACKAGE_ROOT). */
  packageRoot?: string;
  out?: Pick<typeof console, 'log' | 'error'>;
  commandRunner?: CommandRunner;
  access?: (path: string, mode?: number) => Promise<void>;
  now?: () => Date;
  /**
   * Optional override for reading POSIX mode of settings.json and the
   * port-derived data directory (issues #2494, #3303). Defaults to `fs.stat`.
   * Tests inject a fixture so the host `~/.kookr` never leaks into hermetic
   * unit runs.
   */
  statFile?: (path: string) => Promise<{ mode: number }>;
  /**
   * Optional platform override for the settings-mode and data-dir-mode checks
   * (issues #2494, #3303). Defaults to `os.platform()`. POSIX mode bits are
   * only meaningful on linux/darwin, so both checks skip elsewhere.
   */
  platform?: NodeJS.Platform;
  /**
   * Optional override for the live /api/health resourceWatchdog probe.
   * Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or KOOKR_PORT is set.
   */
  probeResourceWatchdogEnabled?: ResourceWatchdogEnabledProbe;
  /**
   * Optional override for the live /api/health hungSuspectTtlReclaim probe
   * (issue #2231). Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or
   * KOOKR_PORT is set.
   */
  probeHungSuspectReclaim?: HungSuspectReclaimProbe;
  /**
   * Optional override for the live /api/health schedulesPausedByFailure probe
   * (issue #2425). Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or
   * KOOKR_PORT is set. null = unreachable / skip.
   */
  probeSchedulesPausedByFailure?: SchedulesPausedByFailureProbe;
  /**
   * Optional override for the live /api/health deadManSelfHeal probe
   * (issue #3248). Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or
   * KOOKR_PORT is set. null = unreachable / skip.
   */
  probeDeadManSelfHeal?: DeadManSelfHealProbe;
  /**
   * Optional override for the live timer-health maintenancePrune probe.
   * Defaults to a short-timeout fetch of GET /api/diagnostics/timer-health when
   * KOOKR_API_BASE_URL or KOOKR_PORT points at a server.
   */
  probeMaintenancePruneTimer?: MaintenancePruneTimerProbe;
  /**
   * Optional override for the live GET /api/github/status probe (issue #2098).
   * Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or KOOKR_PORT is set.
   */
  probeGithubScannerStatus?: GithubScannerStatusProbe;
  /**
   * Optional override for the live GET /api/plugins/fleet probe (fleet set,
   * loadout activation, last fleet check). Defaults to a short-timeout fetch
   * when KOOKR_API_BASE_URL or KOOKR_PORT points at a server.
   */
  probePluginFleet?: PluginFleetProbe;
  /**
   * Optional override for reading `{dataDir}/prod-smoke-tick-alert.json`.
   * Defaults to {@link readAlertArtifact}. Tests inject a fixture reader so
   * the host `~/.kookr` never leaks into hermetic unit runs.
   */
  readProdSmokeTickAlert?: ProdSmokeTickAlertReader;
  /**
   * Optional override for the live hook-ingestion lag probe (issue #2320).
   * Defaults to a short-timeout fetch of GET /api/diagnostics/hook-ingestion
   * when KOOKR_API_BASE_URL or KOOKR_PORT is set. null = unreachable / skip.
   */
  probeHookIngestionLag?: HookIngestionLagProbe;
  /**
   * Optional override for the live /api/health host-stale dtach mismatch probe
   * (issue #2348). Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or
   * KOOKR_PORT is set. null = unreachable / skip.
   */
  probeHostStaleDtach?: HostStaleDtachProbe;
  /**
   * Optional override for the live /api/health hookReplayCheckpoints probe
   * (issue #2387). Defaults to a short-timeout fetch when KOOKR_API_BASE_URL or
   * KOOKR_PORT is set. null = unreachable / skip.
   */
  probeHookReplayCheckpoints?: HookReplayCheckpointsProbe;
  /** Fixture directory for the offline recovery-ledger check; defaults to the runtime's user-scoped path. */
  pipelineStarvationStateDir?: string;
  /**
   * Optional override for the live HTTP latency probe (issue #2496).
   * Defaults to timed GETs of /api/ready (500ms) then /api/health (2s) when
   * KOOKR_API_BASE_URL or KOOKR_PORT is set. null = no API base / skip.
   */
  probeHttpLatency?: HttpLatencyProbe;
  /**
   * Optional override for loading node-pty (issue #3068). Defaults to a lazy
   * dynamic `import('node-pty')` so the native `.node` binding is only touched
   * when the check runs. Tests inject a stub so hermetic runs never load the
   * real compiled binding.
   */
  loadNodePty?: () => Promise<unknown>;
  /**
   * Optional override for reading the server's `.env` so doctor resolves
   * KOOKR_CODEX_BIN the way the server does (issue #3413). Defaults to reading
   * `${cwd}/.env`, then `${packageRoot}/.env`. Returns the file contents, or
   * null when absent/unreadable. Tests inject a fixture so the repo's real
   * `.env` never leaks into hermetic runs.
   */
  readServerDotenv?: (cwd: string, packageRoot: string) => string | null;
  /**
   * When true, `runDoctorCli` first loads the server's `.env` into the process
   * environment, as the server does at boot, so every check sees the server's
   * settings. The `kookr` binary sets it for a real run; tests leave it unset.
   */
  loadServerEnv?: boolean;
  /** Override for the loader `loadServerEnv` uses (default: the server's own `loadOptionalEnvFile`). */
  loadServerEnvFile?: (options: { cwd: string; packageRoot: string }) => unknown;
  /**
   * Optional override for the cross-tier playbook comparison (issue #4142).
   * Defaults to {@link findPlaybookTierShadows} on the doctor cwd. Tests
   * inject a fixture so the host's user and plugin playbooks never leak into
   * hermetic runs.
   */
  findPlaybookTierShadows?: (cwd: string) => Promise<PlaybookTierShadow[]>;
  /**
   * Optional override for reading the enabled schedules the tier-copy check
   * matches against (issue #4228). Defaults to `schedules.json` in the
   * server's port-derived data dir ({@link resolveKookrDataDir}, not the
   * doctor-only `KOOKR_DIR`, which the server ignores).
   * Tests inject a fixture so the host's real schedules never leak in.
   */
  readTierCheckSchedules?: (env: NodeJS.ProcessEnv) => Promise<TierCheckSchedules>;
}

const HELP_TEXT = `kookr doctor — run launch preflight checks.

Usage:
  kookr doctor
  kookr doctor --json
  kookr doctor --strict

Options:
  --json       Print one JSON report to stdout (machine-readable).
  --strict     Exit non-zero when any advisory WARN is present (default: only
               required FAIL checks fail the process).
  -h, --help   Show this help.

Without --json, prints a human-readable table of each check (status, summary,
recommended action) covering runtime tools, gh auth, kb, agent binaries,
github.scanner-backoff (advisory warn when state-fetch rate-limit backoff is active),
plugins.fleet (loadouts on/off and why, fleet set size, named-but-not-installed count, last fleet check; advisory warn on a skipped or not-loaded fleet plugin),
runtime.settings-mode (advisory warn when settings.json is not owner-only 0600),
runtime.data-dir-mode (advisory warn when the port-derived data dir is not owner-only 0700),
ops.http-latency (advisory warn when GET /api/ready exceeds 500ms or GET /api/health exceeds 2s, or either times out / 5xx),
ops.systemd-unit (Linux only; advisory warn when the kookr.service user unit is not active),
ops.resource-watchdog (advisory warn when continuous host-pressure monitoring is off or samples are stale),
ops.hung-reclaim (advisory warn when residual hungSuspect is open_pr_failsafe-dominated),
ops.schedules-paused-by-failure (advisory warn when any schedule is consecutive-failure paused),
ops.dead-man-self-heal (advisory warn when dead-man self-heal escalated),
hooks.ingestion-lag (advisory warn when live hook-ingestion notableLagCount > 0),
hooks.missing-write-timestamps (advisory warn when the missing-write-timestamp ratio exceeds threshold with enough sample),
ops.host-stale-dtach (advisory warn when host staleProcesses.dtach far exceeds sessionReaper orphans),
hooks.replay-checkpoints (advisory warn when hookReplayCheckpoints sessionCount/fileBytes exceed soft bounds),
ops.pipeline-starvation-state (bounded read-only advisory for malformed, unreadable, unsupported or foreign recovery ledgers),
ops.prod-smoke-tick (advisory warn when the hourly smoke artifact is in alert),
ops.maintenance-prune (advisory warn when scheduled data-dir prune is off),
playbooks.tier-copies (advisory warn when a playbook file name exists in two tiers with different content),
and agent.grok-auth (advisory WARN when grok is on PATH; required FAIL when
KOOKR_GROK_BIN is set and launch-scoped auth is missing, invalid, or expired).
`;

const KB_PREFLIGHT_TIMEOUT_MS = 5_000;
const AGENT_PROBE_TIMEOUT_MS = 2_000;
/** Ready-probe abort and WARN budget (issue #2496). Same value — doctor must not hang past the budget. */
export const HTTP_READY_BUDGET_MS = 500;
/** Health-probe abort and WARN budget (issue #2496). Health is allowed to be slower than ready. */
export const HTTP_HEALTH_BUDGET_MS = 2_000;
const KB_SMOKE_QUERY = 'kookr launch dependency smoke';
/**
 * Ignore brief state-fetch backoff windows so doctor does not flap WARN during
 * short rate-limit recoveries (issue #2098). Multi-minute pauses surface as WARN.
 */
export const GITHUB_SCANNER_BACKOFF_WARN_MS = 30_000;
const STATUS_LABEL: Record<DoctorCheckStatus, string> = {
  ok: 'OK',
  warn: 'WARN',
  fail: 'FAIL',
};

/**
 * Documented user dashboard URL when no server target is configured — the
 * first-install default port (see docs/getting-started.md). Used only for the
 * all-ok next-steps footer; a configured KOOKR_API_BASE_URL / KOOKR_PORT wins.
 */
export const DEFAULT_DASHBOARD_URL = 'http://127.0.0.1:4800';

/**
 * Render a doctor report as an aligned text table (mirrors scripts/doctor.sh
 * print_row: fixed-width label + status + summary, then recommended actions).
 * When every check is `ok`, appends a next-steps footer (issue #3143) with the
 * documented user start command and the dashboard URL so a green first run does
 * not dead-end without a next step. `dashboardUrl` defaults to the documented
 * first-install port when omitted; pass `null` when the port is unknowable
 * (`KOOKR_PORT=auto`) so the footer points at the URL the server prints instead
 * of asserting a wrong port.
 */
export function formatDoctorReport(
  report: DoctorJsonReport,
  options: { dashboardUrl?: string | null } = {},
): string {
  const lines: string[] = [
    'Kookr doctor — launch preflight',
    '',
  ];

  for (const check of report.checks) {
    const status = STATUS_LABEL[check.status];
    // label 22 | status 4 | two spaces | summary — same spirit as print_row
    lines.push(`${check.label.padEnd(22)} ${status.padEnd(4)}  ${check.summary}`);
    if (check.detail) {
      lines.push(`${''.padEnd(22)} ${''.padEnd(4)}  ${check.detail}`);
    }
  }

  const actions = report.checks
    .filter((check) => check.status !== 'ok' && check.recommendedAction)
    .map((check) => check.recommendedAction!);

  if (actions.length > 0) {
    lines.push('');
    lines.push('Recommended actions:');
    for (const action of actions) {
      lines.push(`  - ${action}`);
    }
  }

  lines.push('');
  lines.push(`Overall: ${STATUS_LABEL[report.status]}${report.ok ? '' : ' (required checks failed)'}`);

  // Every check is ok (no warn/fail) — so a green first run does not dead-end
  // without a next step. Uses the documented user start path, never the operator
  // `pnpm prod:*` scripts (issue #3143).
  if (report.status === 'ok') {
    // undefined ⇒ documented default (direct callers/tests); null ⇒ auto, where
    // the port is unknowable so we point at what the server prints on startup.
    const dashboardUrl =
      options.dashboardUrl === undefined ? DEFAULT_DASHBOARD_URL : options.dashboardUrl;
    lines.push('');
    lines.push(
      dashboardUrl
        ? `✓ All checks passed. Start Kookr with \`kookr\` (or \`npx kookr\`), then open ${dashboardUrl}`
        : '✓ All checks passed. Start Kookr with `kookr` (or `npx kookr`), then open the dashboard on the port it prints at startup (KOOKR_PORT=auto selects a free one).',
    );
  }
  return lines.join('\n');
}

export async function runDoctorCli(argv = process.argv.slice(2), deps: RunDoctorDeps = {}): Promise<number> {
  const args = parseArgs(argv);
  const out = deps.out ?? console;

  if (args.help) {
    out.log(HELP_TEXT);
    return 0;
  }

  if (args.error) {
    out.error(args.error);
    out.error(HELP_TEXT);
    return 2;
  }

  if (deps.loadServerEnv) {
    (deps.loadServerEnvFile ?? loadOptionalEnvFile)({
      cwd: deps.cwd ?? process.cwd(),
      packageRoot: deps.packageRoot ?? PACKAGE_ROOT,
    });
  }

  const report = await buildDoctorJsonReport(deps);
  if (args.json) {
    out.log(JSON.stringify(report, null, 2));
  } else {
    const dashboardUrl = resolveDashboardUrl(deps.env ?? process.env);
    out.log(formatDoctorReport(report, { dashboardUrl }));
  }
  // Default: only required FAIL checks fail the process (advisory WARNs allowed).
  // --strict: any advisory WARN also exits non-zero so unattended gates can act.
  if (!report.ok) return 1;
  if (args.strict && report.status === 'warn') return 1;
  return 0;
}

export async function buildDoctorJsonReport(deps: RunDoctorDeps = {}): Promise<DoctorJsonReport> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const packageRoot = deps.packageRoot ?? PACKAGE_ROOT;
  const run = deps.commandRunner ?? execFileCommand;
  const accessFn = deps.access ?? access;
  const checks: DoctorCheck[] = [];

  checks.push(await checkNode(run));
  checks.push(await checkPnpm(run));
  checks.push(await checkGit(run));
  checks.push(await checkDtach(cwd, accessFn, run, packageRoot));
  checks.push(await checkNodePty(deps.loadNodePty ?? (() => import('node-pty'))));
  checks.push(await checkPersistence(env, accessFn));
  const hostPlatform = deps.platform ?? platform();
  const statFn = deps.statFile ?? ((path: string) => stat(path));
  const settingsModeCheck = await checkSettingsFileMode(env, statFn, hostPlatform);
  if (settingsModeCheck) checks.push(settingsModeCheck);
  const dataDirModeCheck = await checkDataDirMode(env, statFn, hostPlatform);
  if (dataDirModeCheck) checks.push(dataDirModeCheck);
  const systemdUnitCheck = await checkSystemdUnit(run, hostPlatform);
  if (systemdUnitCheck) checks.push(systemdUnitCheck);
  checks.push(await checkGhAuth(run));
  checks.push(await checkGithubScannerBackoff(env, deps.probeGithubScannerStatus));
  checks.push(await checkPluginFleet(env, deps.probePluginFleet));
  checks.push(...await checkKbLaunchDependency(run));
  const serverDotenv = parseServerDotenv((deps.readServerDotenv ?? readServerDotenvFromDisk)(cwd, packageRoot));
  checks.push(...await checkAgentBinaries(env, run, deps.now ?? (() => new Date()), serverDotenv));
  checks.push(await checkHttpLatency(env, deps.probeHttpLatency));
  checks.push(await checkResourceWatchdog(env, deps.probeResourceWatchdogEnabled));
  checks.push(await checkHungSuspectReclaim(env, deps.probeHungSuspectReclaim));
  checks.push(await checkSchedulesPausedByFailure(env, deps.probeSchedulesPausedByFailure));
  checks.push(await checkDeadManSelfHeal(env, deps.probeDeadManSelfHeal));
  // Share one hook-ingestion snapshot across both advisories (issue #3079): the
  // lag and missing-write-timestamp checks read the same
  // GET /api/diagnostics/hook-ingestion body, so fetch it once and hand both the
  // identical snapshot instead of issuing two racing probes that could observe
  // different states (one skipping while the other warns).
  const hookIngestionProbe = shareHookIngestionProbe(
    deps.probeHookIngestionLag ?? defaultProbeHookIngestionLag,
  );
  checks.push(await checkHookIngestionLag(env, hookIngestionProbe));
  checks.push(await checkHookMissingWriteTimestamps(env, hookIngestionProbe));
  checks.push(await checkHostStaleDtach(env, deps.probeHostStaleDtach));
  checks.push(await checkHookReplayCheckpoints(env, deps.probeHookReplayCheckpoints));
  checks.push(await checkPipelineStarvationState(deps.pipelineStarvationStateDir));
  checks.push(checkProdSmokeTick(env, deps.readProdSmokeTickAlert));
  checks.push(await checkMaintenancePruneSchedule(env, deps.probeMaintenancePruneTimer));
  const playbookTierCheck = await checkPlaybookTierCopies(
    cwd,
    deps.findPlaybookTierShadows ?? findPlaybookTierShadows,
    () => (deps.readTierCheckSchedules
      ?? ((readEnv: NodeJS.ProcessEnv) => readEnabledSchedules(resolveKookrDataDir(readEnv))))(env),
  );
  if (playbookTierCheck) checks.push(playbookTierCheck);

  const status = aggregateStatus(checks);
  return {
    ok: status !== 'fail',
    status,
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    checks,
  };
}

function parseArgs(argv: string[]): { json: boolean; strict: boolean; help: boolean; error?: string } {
  const parsed = { json: false, strict: false, help: false, error: undefined as string | undefined };
  for (const arg of argv) {
    if (arg === '--json') parsed.json = true;
    else if (arg === '--strict') parsed.strict = true;
    else if (arg === '-h' || arg === '--help') parsed.help = true;
    else if (!parsed.error) parsed.error = `Unexpected argument: ${arg}`;
  }
  return parsed;
}

async function checkNode(run: CommandRunner): Promise<DoctorCheck> {
  const result = await run('node', ['--version'], { timeoutMs: 2_000 }).catch(commandErrorResult);
  if (result.exitCode !== 0) {
    return failCheck('runtime.node', 'Node.js', 'runtime', 'Node.js is not available', result.stderr, 'Install Node.js >= 22.12.');
  }
  const version = result.stdout.trim().replace(/^v/, '');
  if (versionAtLeast(version, '22.12.0')) {
    return okCheck('runtime.node', 'Node.js', 'runtime', `v${version} satisfies >= 22.12`, true);
  }
  return failCheck('runtime.node', 'Node.js', 'runtime', `Node.js v${version} is below the required >= 22.12`, undefined, 'Install Node.js >= 22.12.');
}

async function checkPnpm(run: CommandRunner): Promise<DoctorCheck> {
  const result = await run('pnpm', ['--version'], { timeoutMs: 2_000 }).catch(commandErrorResult);
  if (result.exitCode !== 0) {
    return failCheck('runtime.pnpm', 'pnpm', 'runtime', 'pnpm is not available', result.stderr, 'Run `corepack enable` or install pnpm >= 10.');
  }
  const version = result.stdout.trim();
  if (versionAtLeast(version, '10.0.0')) {
    return okCheck('runtime.pnpm', 'pnpm', 'runtime', `${version} satisfies >= 10`, true);
  }
  return failCheck('runtime.pnpm', 'pnpm', 'runtime', `pnpm ${version} is below the required >= 10`, undefined, 'Run `corepack enable` or install pnpm >= 10.');
}

async function checkGit(run: CommandRunner): Promise<DoctorCheck> {
  const result = await run('git', ['--version'], { timeoutMs: 2_000 }).catch(commandErrorResult);
  if (result.exitCode !== 0) {
    return failCheck('runtime.git', 'git', 'runtime', 'git is not available', result.stderr, 'Install git before launching agents from repository worktrees.');
  }
  return okCheck('runtime.git', 'git', 'runtime', result.stdout.trim(), true);
}

async function checkDtach(
  cwd: string,
  accessFn: (path: string, mode?: number) => Promise<void>,
  run: CommandRunner,
  packageRoot: string = PACKAGE_ROOT,
): Promise<DoctorCheck> {
  const candidates = resolveVendoredDtachCandidates(cwd, packageRoot);
  for (const dtachPath of candidates) {
    try {
      await accessFn(dtachPath, constants.X_OK);
      return okCheck('runtime.dtach', 'dtach binary', 'runtime', 'vendor/dtach/dtach is executable', true);
    } catch {
      // Try the next vendored candidate before falling back to PATH.
    }
  }
  // Mirror server startup: prefer the vendored binary, but accept a system
  // dtach resolved by PATH when the vendored copy is unavailable.
  const systemDtach = await run('dtach', ['-V'], { timeoutMs: 2_000 }).catch(commandErrorResult);
  if (systemDtach.exitCode === 0) {
    return okCheck('runtime.dtach', 'dtach binary', 'runtime', 'system dtach is available on PATH', true);
  }
  return failCheck(
    'runtime.dtach',
    'dtach binary',
    'runtime',
    'dtach is unavailable from both vendor/dtach/dtach and PATH',
    firstNonEmpty(systemDtach.stderr, systemDtach.stdout, candidates[0]),
    'Run `pnpm build:dtach` to compile the vendored copy, or install dtach via your package manager.',
  );
}

/**
 * Verify node-pty's compiled native binding actually loads (issue #3068).
 *
 * node-pty is the sole PTY primitive for every local agent spawn
 * (`src/adapters/local-dtach-stream.ts`). Its `.node` binding silently breaks
 * after a Node ABI change — upgrading Node without reinstalling, or a
 * failed node-gyp build — and every terminal launch then dies at runtime with
 * an opaque native error. The other runtime checks only cover node-pty's build
 * *prerequisites* (python3/cc/make) and, on macOS, the spawn-helper bit; none
 * proves the binding loads. This catches it at preflight instead. The loader is
 * injectable and lazily imported so hermetic unit tests never touch the real
 * binding.
 */
async function checkNodePty(loadNodePty: () => Promise<unknown>): Promise<DoctorCheck> {
  const rebuildAction =
    'Rebuild the node-pty native binding by reinstalling dependencies (`pnpm install`). ' +
    'A Node ABI change after upgrading Node without reinstalling is the usual cause.';
  let mod: unknown;
  try {
    mod = await loadNodePty();
  } catch (error) {
    return failCheck(
      'runtime.node-pty',
      'node-pty binding',
      'runtime',
      'node-pty native binding failed to load',
      error instanceof Error ? error.message : String(error),
      rebuildAction,
    );
  }
  const spawn = (mod as { spawn?: unknown } | null)?.spawn;
  if (typeof spawn !== 'function') {
    return failCheck(
      'runtime.node-pty',
      'node-pty binding',
      'runtime',
      'node-pty loaded but its spawn export is not a function',
      `typeof spawn = ${typeof spawn}`,
      rebuildAction,
    );
  }
  return okCheck(
    'runtime.node-pty',
    'node-pty binding',
    'runtime',
    'native PTY binding loads and spawn() is available',
    true,
  );
}

/**
 * Operator-facing parity with the server readiness probe (issue #2155): the
 * data dir must be writable or Kookr cannot persist state. Mirrors
 * `checkPersistenceWritable` in diagnostics-routes.ts (`accessSync(dir, W_OK)`
 * wired into `/api/ready`, a *critical* readiness check). A full disk, a
 * read-only mount, or a permissions change surfaces the errno (`EACCES`,
 * `EROFS`, …) at preflight instead of later as opaque write errors.
 *
 * One deliberate divergence from the server check: `kookr doctor` is a
 * *pre-launch* preflight, but the data dir is created lazily by the server at
 * startup (single-writer-lock `mkdirSync`). The server's check only ever runs
 * once the dir already exists; doctor can run before first launch, when the
 * default `~/.kookr` legitimately does not exist yet. So a missing-but-creatable
 * dir (`ENOENT` with a writable parent) is an advisory WARN, not a required
 * FAIL — otherwise every fresh host would fail doctor on an otherwise healthy
 * machine. A dir that exists but is unwritable, or one that cannot be created
 * because its parent is also unwritable, remains a required FAIL.
 */
async function checkPersistence(
  env: NodeJS.ProcessEnv,
  accessFn: (path: string, mode?: number) => Promise<void>,
): Promise<DoctorCheck> {
  const dataDir = resolveDoctorKookrDataDir(env);
  try {
    await accessFn(dataDir, constants.W_OK);
    return okCheck('runtime.persistence', 'Data dir writable', 'runtime', `${dataDir} is writable`, true);
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') {
      // Missing dir: distinguish "not created yet, but creatable" (benign on a
      // fresh host) from "cannot be created" (a real failure). The server
      // creates the dir with `mkdirSync(..., { recursive: true })`, so the whole
      // chain is creatable as long as the *nearest existing ancestor* is
      // writable. Walk up (bounded) until an ancestor resolves (writable →
      // creatable) or rejects with a non-ENOENT errno (e.g. EACCES/EROFS → not
      // creatable). Checking only the immediate parent would false-FAIL a nested
      // KOOKR_DIR whose intermediate dirs the server would have created.
      let ancestor = dirname(dataDir);
      for (let depth = 0; depth < 64; depth += 1) {
        let ancestorErrno: string | undefined;
        try {
          await accessFn(ancestor, constants.W_OK);
        } catch (ancestorErr) {
          ancestorErrno = errnoOf(ancestorErr);
        }
        if (ancestorErrno === undefined) {
          return {
            id: 'runtime.persistence',
            label: 'Data dir writable',
            category: 'runtime',
            status: 'warn',
            required: false,
            summary: 'Kookr data dir does not exist yet; the server creates it at startup',
            detail: `${dataDir}: ENOENT (creatable — nearest existing ancestor ${ancestor} is writable)`,
            recommendedAction:
              'No action needed for a fresh install — the server creates the data dir on first launch. ' +
              'If it existed before, investigate why it disappeared (unexpected deletion, or a wrong KOOKR_DIR/KOOKR_PORT pointing doctor at the wrong path).',
          };
        }
        const parent = dirname(ancestor);
        if (ancestorErrno === 'ENOENT' && parent !== ancestor) {
          ancestor = parent;
          continue;
        }
        return failCheck(
          'runtime.persistence',
          'Data dir writable',
          'runtime',
          `Kookr data dir cannot be created (${ancestorErrno})`,
          `${dataDir}: nearest resolvable ancestor ${ancestor} ${ancestorErrno}`,
          'Ensure the Kookr data dir (KOOKR_DIR or ~/.kookr) can be created — check that an ancestor dir is writable, plus disk space, mount flags (read-only?), and permissions.',
        );
      }
    }
    const errno = errnoOf(err);
    return failCheck(
      'runtime.persistence',
      'Data dir writable',
      'runtime',
      `Kookr data dir is not writable (${errno})`,
      `${dataDir}: ${errno}`,
      'Ensure the Kookr data dir (KOOKR_DIR or ~/.kookr) is writable — check disk space, mount flags (read-only?), and permissions.',
    );
  }
}

/** errno code from a rejected `access`, falling back to a generic label. */
function errnoOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code ? code : 'unwritable';
}

async function checkGhAuth(run: CommandRunner): Promise<DoctorCheck> {
  const result = await run('gh', ['auth', 'status'], { timeoutMs: 5_000 }).catch(commandErrorResult);
  if (result.exitCode === 0) {
    return okCheck('github.gh-auth', 'GitHub auth', 'github', 'gh auth status passed', false);
  }
  return {
    id: 'github.gh-auth',
    label: 'GitHub auth',
    category: 'github',
    status: 'warn',
    required: false,
    summary: 'gh authentication is unavailable or not configured',
    detail: firstNonEmpty(result.stderr, result.stdout),
    recommendedAction: 'Run `gh auth login` if you want GitHub PR/issue monitoring and automation.',
  };
}

/**
 * Advisory github check (issue #2098): surface that the GitHub scanner is in a
 * multi-minute state-fetch rate-limit backoff so operators do not mis-attribute
 * stale PR/issue cards to a "broken scanner" after SSH preflight.
 *
 * - stateFetchBackoffMs >= {@link GITHUB_SCANNER_BACKOFF_WARN_MS} → WARN
 * - probe null / unreachable / no API base → OK with "probe skipped" (hermetic)
 * - Never a required fail; gh-auth remains the only hard-ish github signal
 */
async function checkGithubScannerBackoff(
  env: NodeJS.ProcessEnv,
  probe: GithubScannerStatusProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeGithubScannerStatus;
  let snap: GithubStatusSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'github.scanner-backoff',
      'GitHub scanner backoff',
      'github',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or status unreachable)',
      false,
    );
  }

  if (snap.stateFetchBackoffMs >= GITHUB_SCANNER_BACKOFF_WARN_MS) {
    const remainingSec = Math.ceil(snap.stateFetchBackoffMs / 1000);
    return {
      id: 'github.scanner-backoff',
      label: 'GitHub scanner backoff',
      category: 'github',
      status: 'warn',
      required: false,
      summary:
        `state-fetch rate-limit backoff active: remaining≈${remainingSec}s, ` +
        `trackedRefCount=${snap.trackedRefCount}`,
      detail:
        `GET /api/github/status stateFetchBackoffMs=${snap.stateFetchBackoffMs}` +
        (snap.repoHealthBackoffMs > 0 ? ` repoHealthBackoffMs=${snap.repoHealthBackoffMs}` : '') +
        ` active=${snap.active}`,
      recommendedAction:
        'Wait for the GitHub rate-limit reset, reduce tracked terminal refs, or check `gh api rate_limit`. ' +
        'PR/issue cards may stay stale until state-fetch resumes.',
    };
  }

  return okCheck(
    'github.scanner-backoff',
    'GitHub scanner backoff',
    'github',
    snap.stateFetchBackoffMs > 0
      ? `state-fetch backoff ${snap.stateFetchBackoffMs}ms is below ${GITHUB_SCANNER_BACKOFF_WARN_MS}ms threshold (trackedRefCount=${snap.trackedRefCount})`
      : `no state-fetch rate-limit backoff (trackedRefCount=${snap.trackedRefCount})`,
    false,
  );
}

function normalizeResourceWatchdogProbe(
  value: boolean | ResourceWatchdogProbeSnapshot | null,
): ResourceWatchdogProbeSnapshot | null {
  if (value === null) return null;
  if (typeof value === 'boolean') return { enabled: value };
  if (typeof value.enabled === 'boolean') return value;
  return null;
}

/**
 * Advisory ops check (issue #2496): treat a slow or hung HTTP surface as a
 * first-class unattended signal.
 *
 * Sibling doctor probes abort `/api/health` at 500ms and skip (ok) on timeout,
 * so a wedged server can make the report look fine. This check GETs
 * `/api/ready` with a 500ms budget and `/api/health` with a 2s budget, WARNs
 * on timeout / over-budget / 5xx, and never fails required checks. Health is
 * skipped when ready already timed out so doctor does not hang twice.
 *
 * Soft-skip when no API base is configured so hermetic offline doctor stays green.
 */
async function checkHttpLatency(
  env: NodeJS.ProcessEnv,
  probe: HttpLatencyProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHttpLatency;
  let snap: HttpLatencyProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'ops.http-latency',
      'HTTP latency',
      'ops',
      'probe skipped (hermetic offline / no KOOKR_API_BASE_URL / KOOKR_PORT)',
      false,
    );
  }

  const readyNote = formatHttpLatencyEndpoint('GET /api/ready', snap.ready, HTTP_READY_BUDGET_MS);
  const healthNote = snap.health
    ? formatHttpLatencyEndpoint('GET /api/health', snap.health, HTTP_HEALTH_BUDGET_MS)
    : snap.ready.timedOut
      ? `GET /api/health skipped because GET /api/ready timed out after ${snap.ready.elapsedMs}ms`
      : 'GET /api/health skipped';

  const readyBad = isHttpLatencyBad(snap.ready, HTTP_READY_BUDGET_MS);
  const healthBad = snap.health ? isHttpLatencyBad(snap.health, HTTP_HEALTH_BUDGET_MS) : snap.ready.timedOut;
  if (!readyBad && !healthBad) {
    return okCheck(
      'ops.http-latency',
      'HTTP latency',
      'ops',
      `${readyNote}; ${healthNote}`,
      false,
    );
  }

  return {
    id: 'ops.http-latency',
    label: 'HTTP latency',
    category: 'ops',
    status: 'warn',
    required: false,
    summary: `${readyNote}; ${healthNote}`,
    detail:
      'Timed GET /api/ready (500ms budget) then GET /api/health (2s budget). ' +
      'Timeout or 5xx is the hung-HTTP surface, not a skipped sibling probe.',
    recommendedAction:
      'Inspect GET /api/ready and GET /api/health. A timeout or multi-second response is the hung-HTTP symptom. ' +
      'Treat this WARN as the first unattended signal — sibling doctor probes that skip on timeout are not a clean bill of health.',
  };
}

function isHttpLatencyBad(result: HttpLatencyEndpointResult, budgetMs: number): boolean {
  if (result.timedOut) return true;
  if (result.status != null && result.status >= 500) return true;
  if (result.status == null) return true;
  return result.elapsedMs > budgetMs;
}

export function formatHttpLatencyEndpoint(
  label: string,
  result: HttpLatencyEndpointResult,
  budgetMs: number,
): string {
  if (result.timedOut) {
    return `${label} timed out after ${result.elapsedMs}ms (budget ${budgetMs}ms)`;
  }
  if (result.status != null && result.status >= 500) {
    return `${label} returned ${result.status} in ${result.elapsedMs}ms`;
  }
  if (result.status == null) {
    return `${label} unreachable after ${result.elapsedMs}ms`;
  }
  if (result.elapsedMs > budgetMs) {
    return `${label} ${result.elapsedMs}ms exceeds ${budgetMs}ms budget`;
  }
  return `${label} ${result.elapsedMs}ms (budget ${budgetMs}ms)`;
}

/**
 * Time a single GET. The abort timeout equals the WARN budget so doctor cannot
 * hang on a wedged server past that budget.
 */
export async function measureHttpLatency(args: {
  fetchFn: typeof fetch;
  nowMs: () => number;
  url: string;
  timeoutMs: number;
  headers: Record<string, string>;
}): Promise<HttpLatencyEndpointResult> {
  const started = args.nowMs();
  try {
    const res = await args.fetchFn(args.url, {
      method: 'GET',
      headers: args.headers,
      signal: AbortSignal.timeout(args.timeoutMs),
    });
    void res.body?.cancel();
    return {
      elapsedMs: Math.max(0, args.nowMs() - started),
      status: res.status,
      timedOut: false,
    };
  } catch (err) {
    return {
      elapsedMs: Math.max(0, args.nowMs() - started),
      timedOut: isTimeoutError(err),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * Live latency probe. Only hits the network when the operator has pointed at
 * a server (`KOOKR_API_BASE_URL` or numeric `KOOKR_PORT`) — no auto 4800/4801
 * scan, so hermetic unit tests with empty env stay offline.
 *
 * Unlike sibling health probes, a timeout here is a snapshot (WARN), not null
 * (skip / looks-fine).
 */
export async function probeLiveHttpLatency(
  env: NodeJS.ProcessEnv,
  deps: { fetchFn?: typeof fetch; nowMs?: () => number } = {},
): Promise<HttpLatencyProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const fetchFn = deps.fetchFn ?? fetch;
  const nowMs = deps.nowMs ?? Date.now;
  const ready = await measureHttpLatency({
    fetchFn,
    nowMs,
    url: `${base}/api/ready`,
    timeoutMs: HTTP_READY_BUDGET_MS,
    headers,
  });
  if (ready.timedOut) return { ready, health: null };

  const health = await measureHttpLatency({
    fetchFn,
    nowMs,
    url: `${base}/api/health`,
    timeoutMs: HTTP_HEALTH_BUDGET_MS,
    headers,
  });
  return { ready, health };
}

async function defaultProbeHttpLatency(env: NodeJS.ProcessEnv): Promise<HttpLatencyProbeSnapshot | null> {
  return probeLiveHttpLatency(env);
}

/**
 * Advisory ops check (issue #1988 / #2354): surface that continuous host-pressure
 * monitoring was switched off (it is on by default since issue #3937), and elevate when live health shows
 * pressureWhileDisabled / lastDecision under auto-enable. Prefer live
 * /api/health when reachable; otherwise env flag. Never fails required checks —
 * warn only.
 */
async function checkResourceWatchdog(
  env: NodeJS.ProcessEnv,
  probe: ResourceWatchdogEnabledProbe | undefined,
): Promise<DoctorCheck> {
  // On by default (issue #3937): only an explicit 0/false/off/no switches it off.
  const envEnabled = isDefaultOnFlagEnabled(env.KOOKR_RESOURCE_WATCHDOG);
  const probeFn = probe ?? defaultProbeResourceWatchdogEnabled;
  let live: ResourceWatchdogProbeSnapshot | null = null;
  try {
    live = normalizeResourceWatchdogProbe(await probeFn(env));
  } catch {
    live = null;
  }

  const enabled = live?.enabled ?? envEnabled;
  if (enabled) {
    const freshness = live?.sampleFreshness;
    if (live && freshness?.stale) {
      return {
        id: 'ops.resource-watchdog',
        label: 'Resource watchdog',
        category: 'ops',
        status: 'warn',
        required: false,
        summary: 'enabled but resource watchdog samples are stale',
        detail:
          (live.lastSampleAt
            ? `Last sample at ${live.lastSampleAt}; observed age ${freshness.ageMs}ms.`
            : `No first sample after ${freshness.ageMs}ms since sampling started.`) +
          ` Sampling cadence ${freshness.intervalMs}ms; warning threshold ${freshness.staleAfterMs}ms ` +
          '(three intervals plus launch allowance).',
        recommendedAction:
          'Inspect server logs for resource-watchdog sample or launch failures. ' +
          'If sampling remains stalled, restart the server and confirm lastSampleAt advances ' +
          'in GET /api/health. This advisory does not restart the sampler.',
      };
    }
    return okCheck(
      'ops.resource-watchdog',
      'Resource watchdog',
      'ops',
      live?.enabled === true
        ? 'enabled (GET /api/health resourceWatchdog.enabled=true)'
        : 'enabled (on by default; KOOKR_RESOURCE_WATCHDOG is not set to 0)',
      false,
    );
  }

  const underPressure = live?.pressureWhileDisabled === true;
  const lastDecision = live?.lastDecision ?? null;
  const autoEnable = live?.autoEnableOnPressure;
  const reason = live?.pressureWhileDisabledReason?.trim() || null;

  if (underPressure) {
    const decisionNote = lastDecision ? ` lastDecision=${lastDecision}.` : '';
    const autoNote =
      autoEnable === false
        ? ' Auto-enable is off (page-only).'
        : autoEnable === true
          ? ' Auto-enable-on-pressure is armed (rate-limited investigation may spawn).'
          : '';
    return {
      id: 'ops.resource-watchdog',
      label: 'Resource watchdog',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        'resourceWatchdog disabled under host pressure (pressureWhileDisabled=true)',
      detail:
        (reason
          ? `GET /api/health resourceWatchdog.pressureWhileDisabled: ${reason}.`
          : 'GET /api/health reports resourceWatchdog.enabled=false with pressureWhileDisabled=true.') +
        decisionNote +
        autoNote,
      recommendedAction:
        'Remove the KOOKR_RESOURCE_WATCHDOG=0 kill switch for continuous monitoring, or keep auto-enable ' +
        '(default) for rate-limited investigation spawns under soft-bound pressure. ' +
        'Set KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE=0 only for deliberate page-only mode.',
    };
  }

  return {
    id: 'ops.resource-watchdog',
    label: 'Resource watchdog',
    category: 'ops',
    status: 'warn',
    required: false,
    summary: 'host-pressure continuous monitoring is disabled',
    detail: live?.enabled === false
      ? 'GET /api/health reports resourceWatchdog.enabled=false'
      : 'KOOKR_RESOURCE_WATCHDOG is set to 0/false/off/no (switched off; ' +
        'auto-enable-on-pressure still arms rate-limited investigation under soft-bound pressure)',
    recommendedAction:
      'Unset KOOKR_RESOURCE_WATCHDOG (it is on by default) and restart the server for continuous ' +
      'host-pressure monitoring. Soft-bound pressure still auto-enables a rate-limited ' +
      'investigation by default (KOOKR_RESOURCE_WATCHDOG_AUTO_ENABLE).',
  };
}

/**
 * Advisory ops check (issue #2320): WARN when a reachable server reports elevated
 * hook-ingestion lag (`notableLagCount > 0`). Soft-skip when the server is
 * unreachable so hermetic offline doctor stays green. Never required:fail.
 *
 * Threshold defaults to any notable lag (>0), aligned with
 * `lagWarningThresholdMs` already applied inside HookIngestion diagnostics.
 */
async function checkHookIngestionLag(
  env: NodeJS.ProcessEnv,
  probe: HookIngestionLagProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHookIngestionLag;
  let snap: HookIngestionLagProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'hooks.ingestion-lag',
      'Hook ingestion lag',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or diagnostics unreachable)',
      false,
    );
  }

  if (snap.notableLagCount > 0) {
    return {
      id: 'hooks.ingestion-lag',
      label: 'Hook ingestion lag',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        `elevated hook-ingestion lag: notableLagCount=${snap.notableLagCount} ` +
        `across ${snap.sessionCount} session(s)`,
      detail:
        `GET /api/diagnostics/hook-ingestion reports notableLagCount=${snap.notableLagCount} ` +
        `(threshold lagWarningThresholdMs=${snap.lagWarningThresholdMs}). ` +
        'Dashboard may look fine while agents go silent under data-plane stall.',
      recommendedAction:
        'Inspect GET /api/diagnostics/hook-ingestion and event-loop / capacity pressure; ' +
        'consider prod:update if the server is on a stale build, and reduce co-tenant RAM pressure.',
    };
  }

  return okCheck(
    'hooks.ingestion-lag',
    'Hook ingestion lag',
    'ops',
    snap.sessionCount === 0
      ? 'no tracked sessions (idle)'
      : `notableLagCount=0 across ${snap.sessionCount} session(s)`,
    false,
  );
}

/**
 * Memoize a hook-ingestion probe so the lag and missing-write-timestamp
 * advisories (issue #3079) both resolve from a single fetch and observe the
 * identical snapshot, rather than each issuing its own
 * `GET /api/diagnostics/hook-ingestion`. The underlying probe runs at most once;
 * both callers await the same promise. A fresh wrapper is created per doctor run,
 * so snapshots never leak across invocations.
 */
function shareHookIngestionProbe(
  probe: HookIngestionLagProbe,
): HookIngestionLagProbe {
  let cached: Promise<HookIngestionLagProbeSnapshot | null> | undefined;
  return (env) => (cached ??= probe(env));
}

/**
 * Advisory ops check (issue #3079): WARN when a high fraction of hook arrivals
 * lack a write timestamp (`missingWriteTimestampCount / totalArrivals` exceeds
 * {@link DEFAULT_MISSING_WRITE_TS_RATIO_WARN}). A high ratio means ingestion-lag
 * numbers — including the `hooks.ingestion-lag` advisory above — are unreliable
 * for that fraction of events, since lag is only measurable when a write
 * timestamp is present.
 *
 * Ratio-based with a minimum-sample guard ({@link DEFAULT_MISSING_WRITE_TS_MIN_SAMPLE}):
 * a couple of missing-timestamp events on a quiet session must not spike the
 * ratio. Reuses the same live probe as `hooks.ingestion-lag`. Soft-skip when the
 * server is unreachable so hermetic offline doctor stays green. Never required:fail.
 */
async function checkHookMissingWriteTimestamps(
  env: NodeJS.ProcessEnv,
  probe: HookIngestionLagProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHookIngestionLag;
  let snap: HookIngestionLagProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'hooks.missing-write-timestamps',
      'Hook write timestamps',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or diagnostics unreachable)',
      false,
    );
  }

  const { totalArrivals, missingWriteTimestampCount } = snap;

  if (totalArrivals < DEFAULT_MISSING_WRITE_TS_MIN_SAMPLE) {
    return okCheck(
      'hooks.missing-write-timestamps',
      'Hook write timestamps',
      'ops',
      `below min sample (totalArrivals=${totalArrivals} < ${DEFAULT_MISSING_WRITE_TS_MIN_SAMPLE})`,
      false,
    );
  }

  const ratio = missingWriteTimestampCount / totalArrivals;
  const pct = (ratio * 100).toFixed(1);

  if (ratio > DEFAULT_MISSING_WRITE_TS_RATIO_WARN) {
    return {
      id: 'hooks.missing-write-timestamps',
      label: 'Hook write timestamps',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        `${pct}% of hook arrivals lack a write timestamp ` +
        `(${missingWriteTimestampCount}/${totalArrivals})`,
      detail:
        `GET /api/diagnostics/hook-ingestion reports missingWriteTimestampCount=` +
        `${missingWriteTimestampCount} of totalArrivals=${totalArrivals} ` +
        `(ratio ${pct}% > ${(DEFAULT_MISSING_WRITE_TS_RATIO_WARN * 100).toFixed(0)}% threshold). ` +
        'Ingestion-lag numbers (including hooks.ingestion-lag) are unreliable for ' +
        'that fraction of events, since lag is only measurable when a write timestamp is present.',
      recommendedAction:
        'Inspect GET /api/diagnostics/hook-ingestion writeTimestampSourceCounts; ensure hook ' +
        'payloads carry a write timestamp (or that file mtimes are usable), and consider ' +
        'prod:update if the server is on a stale build predating the writer-timestamp fix.',
    };
  }

  return okCheck(
    'hooks.missing-write-timestamps',
    'Hook write timestamps',
    'ops',
    `${pct}% missing-write-timestamp ratio across ${totalArrivals} arrival(s)`,
    false,
  );
}

/**
 * Advisory ops check (issue #2348): WARN when host-wide `staleProcesses.dtach`
 * far exceeds what the session reaper reports as orphans/leaks.
 *
 * `staleProcesses.dtach.count` is masters only (`dtach -n` / `-N`; attach
 * clients excluded — issue #2383). Live prod pattern when real host-stale
 * accumulates: elevated count while `sessionReaper.lastOrphanCount=0` and
 * `lastTerminalLeakCount=0` — masters outside TaskStore that session reaper
 * (#1720) cannot see. The host-stale janitor (#2356 / #2384) reclaims
 * `missing_socket_aged` masters even under the soft bound; doctor surfaces its
 * last-sweep counters when present.
 *
 * WARN when `hostExcess = dtachCount - (lastOrphanCount + lastTerminalLeakCount)`
 * is ≥ soft bound (default {@link DEFAULT_DTACH_PRESSURE_SOFT_BOUND}). Soft-skip
 * when the server is unreachable so hermetic offline doctor stays green.
 * Never required:fail.
 */
async function checkHostStaleDtach(
  env: NodeJS.ProcessEnv,
  probe: HostStaleDtachProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHostStaleDtach;
  let snap: HostStaleDtachProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'ops.host-stale-dtach',
      'Host-stale dtach',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or health unreachable)',
      false,
    );
  }

  const softBound = snap.softBound ?? DEFAULT_DTACH_PRESSURE_SOFT_BOUND;
  const reaperVisible = snap.lastOrphanCount + snap.lastTerminalLeakCount;
  const hostExcess = Math.max(0, snap.dtachCount - reaperVisible);
  const mismatch = softBound > 0 && hostExcess >= softBound;

  if (mismatch) {
    const reaperCounters =
      snap.lastHostStaleDtachReaped !== undefined
        ? ` hostStaleDtachReaper.lastHostStaleDtachReaped=${snap.lastHostStaleDtachReaped}` +
          ` skippedLiveAttached=${snap.skippedLiveAttached ?? 0}` +
          ` skippedUnderBound=${snap.skippedUnderBound ?? 0}.`
        : '';
    return {
      id: 'ops.host-stale-dtach',
      label: 'Host-stale dtach',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        `${HOST_STALE_DTACH_MISMATCH_CODE}: staleProcesses.dtach.count=${snap.dtachCount} ` +
        `sessionReaper.lastOrphanCount=${snap.lastOrphanCount} ` +
        `lastTerminalLeakCount=${snap.lastTerminalLeakCount} ` +
        `(hostExcess=${hostExcess} ≥ softBound=${softBound})`,
      detail:
        `code=${HOST_STALE_DTACH_MISMATCH_CODE} GET /api/health ` +
        `staleProcesses.dtach.count=${snap.dtachCount} while ` +
        `sessionReaper.lastOrphanCount=${snap.lastOrphanCount} + ` +
        `lastTerminalLeakCount=${snap.lastTerminalLeakCount} ` +
        `(reaper-visible=${reaperVisible}, hostExcess=${hostExcess}, softBound=${softBound}). ` +
        'Host-stale dtach masters accumulate outside TaskStore; session reaper cannot see them.' +
        reaperCounters,
      recommendedAction:
        'Inspect GET /api/health hostStaleDtachReaper (lastHostStaleDtachReaped / ' +
        'lastReapedAlways / lastReapedUnderPressure / skippedLiveAttached / ' +
        'skippedUnderBound / killFailedTotal / lastKillFailurePid) and staleProcesses.dtach; the bounded host-stale reaper ' +
        '(#2356 / #2384) always reclaims missing-socket aged masters (rate-limited; ' +
        'set KOOKR_HOST_STALE_DTACH_REAP_DRY_RUN=1 to observe). ' +
        'Remove the KOOKR_RESOURCE_WATCHDOG=0 kill switch for briefed auto-investigation. ' +
        'Restart only as last resort — do not invent kill logic from doctor.',
    };
  }

  return okCheck(
    'ops.host-stale-dtach',
    'Host-stale dtach',
    'ops',
    `staleProcesses.dtach.count=${snap.dtachCount} ` +
      `sessionReaper.lastOrphanCount=${snap.lastOrphanCount} ` +
      `lastTerminalLeakCount=${snap.lastTerminalLeakCount} ` +
      `(hostExcess=${hostExcess} < softBound=${softBound})`,
    false,
  );
}

/**
 * Advisory ops check (issue #2387): WARN when live hook-replay checkpoint map
 * exceeds soft bounds on sessionCount and/or fileBytes.
 *
 * Live ops has observed sessionCount≈5893 / fileBytes≈21 MB without preflight
 * surfacing it; doctor already live-probes adjacent gauges (hook-ingestion lag,
 * host-stale dtach). Soft-skip when the server is unreachable or the health
 * block is absent/disabled so hermetic offline doctor stays green.
 * Never required:fail — advisory only.
 */
async function checkHookReplayCheckpoints(
  env: NodeJS.ProcessEnv,
  probe: HookReplayCheckpointsProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHookReplayCheckpoints;
  let snap: HookReplayCheckpointsProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'hooks.replay-checkpoints',
      'Hook replay checkpoints',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, health unreachable, or block disabled)',
      false,
    );
  }

  const sessionSoftBound = snap.sessionSoftBound ?? DEFAULT_HOOK_REPLAY_SESSION_SOFT_BOUND;
  const fileBytesSoftBound = snap.fileBytesSoftBound ?? DEFAULT_HOOK_REPLAY_FILE_BYTES_SOFT_BOUND;
  const overSessions = sessionSoftBound > 0 && snap.sessionCount >= sessionSoftBound;
  const overBytes = fileBytesSoftBound > 0 && snap.fileBytes >= fileBytesSoftBound;

  if (overSessions || overBytes) {
    const breached: string[] = [];
    if (overSessions) {
      breached.push(`sessionCount=${snap.sessionCount} ≥ softBound=${sessionSoftBound}`);
    }
    if (overBytes) {
      breached.push(
        `fileBytes=${snap.fileBytes} (≥ softBound=${fileBytesSoftBound}, ${formatDoctorBytes(snap.fileBytes)})`,
      );
    }
    return {
      id: 'hooks.replay-checkpoints',
      label: 'Hook replay checkpoints',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        `${HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE}: sessionCount=${snap.sessionCount} ` +
        `fileBytes=${snap.fileBytes} (${formatDoctorBytes(snap.fileBytes)}; ` +
        `bounds sessions=${sessionSoftBound} fileBytes=${fileBytesSoftBound})`,
      detail:
        `code=${HOOK_REPLAY_CHECKPOINTS_OVERSIZE_CODE} GET /api/health ` +
        `hookReplayCheckpoints sessionCount=${snap.sessionCount} fileBytes=${snap.fileBytes} ` +
        `(${formatDoctorBytes(snap.fileBytes)}). Breached: ${breached.join('; ')}. ` +
        'Oversized checkpoint maps raise RSS/disk pressure; doctor does not drop entries.',
      recommendedAction:
        'Inspect GET /api/health hookReplayCheckpoints and the on-disk checkpoint map under ' +
        'the Kookr data dir. Prefer maintenance/prune of checkpoints for sessions no longer ' +
        'watched; do not drop entries for live sessions. Serialize any prune with checkpoint writes.',
    };
  }

  return okCheck(
    'hooks.replay-checkpoints',
    'Hook replay checkpoints',
    'ops',
    `sessionCount=${snap.sessionCount} fileBytes=${snap.fileBytes} ` +
      `(${formatDoctorBytes(snap.fileBytes)}; under bounds sessions=${sessionSoftBound} ` +
      `fileBytes=${fileBytesSoftBound})`,
    false,
  );
}

/**
 * Advisory ops check (issue #2231): surface residual hungSuspect capacity held
 * behind open-PR fail-safe when the TTL reclaim has never reclaimed a slot.
 * Operator offline recovery runs doctor first; without this, failsafe-dominated
 * residual only shows up via manual `/api/health` spelunking.
 *
 * WARN only when all hold:
 * - capacity.byClass.hungSuspect > 0
 * - hungSuspectTtlReclaim.reclaimedTotal === 0
 * - last reclaim pass is open_pr_failsafe-dominated (plurality of lastOutcomes)
 *
 * Probe null / unreachable → OK (hermetic offline). Never a required fail.
 */
async function checkHungSuspectReclaim(
  env: NodeJS.ProcessEnv,
  probe: HungSuspectReclaimProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeHungSuspectReclaim;
  let snap: HungSuspectReclaimProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'ops.hung-reclaim',
      'Hung-suspect reclaim',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or health unreachable)',
      false,
    );
  }

  const openPrLastPass = countLastPassOpenPrFailsafes(snap.lastOutcomes);
  const lastPassTotal = snap.lastOutcomes.length;
  const failsafeDominated = isOpenPrFailsafeDominatedLastPass(snap.lastOutcomes);

  if (
    snap.hungSuspectCount > 0
    && snap.reclaimedTotal === 0
    && failsafeDominated
  ) {
    return {
      id: 'ops.hung-reclaim',
      label: 'Hung-suspect reclaim',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        `hungSuspect residual blocked by open_pr failsafe: ` +
        `hungSuspect=${snap.hungSuspectCount} reclaimedTotal=0 ` +
        `openPrSkips=${openPrLastPass}/${lastPassTotal} last pass`,
      detail:
        `GET /api/health capacity.byClass.hungSuspect=${snap.hungSuspectCount} ` +
        `hungSuspectTtlReclaim.reclaimedTotal=0 reclaimAttempted=${snap.reclaimAttempted} ` +
        `skippedOpenPrFailsafe=${snap.skippedOpenPrFailsafe} (lifetime) ` +
        `lastCandidatesConsidered=${snap.lastCandidatesConsidered}. ` +
        `Open-PR fail-safe intentionally holds reclaim; verify tasks still hold open/unknown PRs.`,
      recommendedAction:
        'Inspect GET /api/health hungSuspectTtlReclaim.lastOutcomes and capacity.byClass.hungSuspect. ' +
        'Confirm residual tasks still hold open PRs (fail-safe treats unknown like a hold). ' +
        'Complete, merge, or cancel stranded work so slots free — do not weaken open-PR fail-safes. ' +
        'See docs/reference/offline-recovery-card.md §3.',
    };
  }

  if (snap.hungSuspectCount === 0) {
    return okCheck(
      'ops.hung-reclaim',
      'Hung-suspect reclaim',
      'ops',
      `no hungSuspect residual (reclaimedTotal=${snap.reclaimedTotal})`,
      false,
    );
  }

  if (snap.reclaimedTotal > 0) {
    return okCheck(
      'ops.hung-reclaim',
      'Hung-suspect reclaim',
      'ops',
      `reclaim progressing: hungSuspect=${snap.hungSuspectCount} reclaimedTotal=${snap.reclaimedTotal}`,
      false,
    );
  }

  // Residual exists and reclaimedTotal=0, but last pass is not open_pr-dominated
  // (e.g. under-TTL after restart, provider pause, or empty last pass).
  const dominantHint = lastPassTotal === 0
    ? 'no last-pass outcomes yet'
    : `last pass not open_pr-dominated (openPrSkips=${openPrLastPass}/${lastPassTotal})`;
  return okCheck(
    'ops.hung-reclaim',
    'Hung-suspect reclaim',
    'ops',
    `hungSuspect=${snap.hungSuspectCount} reclaimedTotal=0 (${dominantHint})`,
    false,
  );
}

const PAUSED_SCHEDULE_SAMPLE_LIMIT = 3;

/**
 * Advisory ops check (issue #2425): surface schedules that auto-paused after
 * consecutive dispatch failures. Operator offline recovery runs doctor first;
 * without this, Lucy/orchestrator schedules stay dead while doctor looks clean.
 *
 * WARN when the live snapshot has ≥1 failure-paused schedule. Silent (OK) when
 * the array is empty or absent. Probe null / unreachable → OK (hermetic
 * offline). Never a required fail; `--strict` exits non-zero on the WARN.
 * Doctor never auto-resumes these pauses.
 */
async function checkSchedulesPausedByFailure(
  env: NodeJS.ProcessEnv,
  probe: SchedulesPausedByFailureProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeSchedulesPausedByFailure;
  let snap: SchedulesPausedByFailureProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'ops.schedules-paused-by-failure',
      'Paused schedules',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or health unreachable)',
      false,
    );
  }

  if (snap.schedules.length === 0) {
    return okCheck(
      'ops.schedules-paused-by-failure',
      'Paused schedules',
      'ops',
      'no consecutive-failure paused schedules',
      false,
    );
  }

  const count = snap.schedules.length;
  const sample = formatPausedScheduleSample(snap.schedules);
  const first = snap.schedules[0]!;
  const listed = snap.schedules
    .slice(0, PAUSED_SCHEDULE_SAMPLE_LIMIT)
    .map((entry) => `${entry.name} (id=${entry.id}, consecutiveFailures=${entry.consecutiveFailures})`);
  const extra = count - listed.length;
  return {
    id: 'ops.schedules-paused-by-failure',
    label: 'Paused schedules',
    category: 'ops',
    status: 'warn',
    required: false,
    summary:
      `${count} schedule${count === 1 ? '' : 's'} consecutive-failure paused: ${sample}`,
    detail:
      `GET /api/health schedules.schedulesPausedByFailure count=${count}. ` +
      listed.join('; ') +
      (extra > 0 ? `; +${extra} more` : '') +
      '. These stay paused until an operator re-enables them.',
    recommendedAction:
      `Diagnose the failure, then re-enable with \`kookr schedule enable <id>\` ` +
      `(e.g. \`kookr schedule enable ${first.id}\`). ` +
      'Do not auto-resume consecutive-failure pauses.',
  };
}

function formatPausedScheduleSample(
  schedules: ReadonlyArray<SchedulesPausedByFailureEntry>,
): string {
  const names = schedules.map((entry) => entry.name || entry.id);
  const shown = names.slice(0, PAUSED_SCHEDULE_SAMPLE_LIMIT);
  const extra = names.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ');
}

/**
 * Advisory ops check (issue #3248): surface schedule dead-man self-heal that
 * escalated after bounded retries with zero successes. Operator offline
 * recovery runs doctor first; without this, health already knows the residual
 * while doctor looks clean.
 *
 * WARN when the current episode has escalated (bounded retries gave up).
 * `successes` on health is a lifetime counter, so a later give-up after an
 * earlier recovered episode still WARNs. Silent (OK) when the field is
 * absent or the episode has not escalated. Probe null / unreachable → OK
 * (hermetic offline). Never a required fail; `--strict` exits non-zero on the
 * WARN. Doctor never auto-resumes fail-closed pauses.
 */
async function checkDeadManSelfHeal(
  env: NodeJS.ProcessEnv,
  probe: DeadManSelfHealProbe | undefined,
): Promise<DoctorCheck> {
  const probeFn = probe ?? defaultProbeDeadManSelfHeal;
  let snap: DeadManSelfHealProbeSnapshot | null = null;
  try {
    snap = await probeFn(env);
  } catch {
    snap = null;
  }

  if (!snap) {
    return okCheck(
      'ops.dead-man-self-heal',
      'Dead-man self-heal',
      'ops',
      'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or health unreachable)',
      false,
    );
  }

  const stats = snap.deadManSelfHeal;
  if (!stats) {
    return okCheck(
      'ops.dead-man-self-heal',
      'Dead-man self-heal',
      'ops',
      'dead-man self-heal field absent',
      false,
    );
  }

  if (stats.escalated) {
    const classHint = stats.class ? ` class=${stats.class}` : '';
    const zeroSuccess = stats.successes === 0;
    return {
      id: 'ops.dead-man-self-heal',
      label: 'Dead-man self-heal',
      category: 'ops',
      status: 'warn',
      required: false,
      summary:
        (zeroSuccess
          ? 'dead-man self-heal escalated with zero successes: '
          : 'dead-man self-heal escalated: ') +
        `attempts=${stats.attempts} successes=${stats.successes}${classHint}`,
      detail:
        `GET /api/health schedules.deadManSelfHeal attempts=${stats.attempts} ` +
        `successes=${stats.successes} escalated=true${classHint}. Bounded self-heal ` +
        `gave up; schedules have stopped recovering.`,
      recommendedAction:
        'Inspect GET /api/health schedules.deadManSelfHeal. ' +
        'Recover Grok session auth with `grok login --device-code` when class is auth_expired, ' +
        'then re-enable paused schedules with `kookr schedule enable --held-by cascade` ' +
        '(or `kookr schedule enable <id>`). Do not auto-resume fail-closed pauses.',
    };
  }

  if (stats.successes > 0) {
    return okCheck(
      'ops.dead-man-self-heal',
      'Dead-man self-heal',
      'ops',
      `dead-man self-heal recovered (attempts=${stats.attempts} successes=${stats.successes} escalated=${stats.escalated})`,
      false,
    );
  }

  return okCheck(
    'ops.dead-man-self-heal',
    'Dead-man self-heal',
    'ops',
    `dead-man self-heal not escalated (attempts=${stats.attempts} successes=0)`,
    false,
  );
}

/**
 * Last-pass open_pr fail-safe dominates when it is the plurality among
 * `lastOutcomes` (ties for first still count — residual is still held by the
 * fail-safe). Empty last pass → not dominated (cannot attribute residual yet).
 *
 * Issue #2228: confirmed + unknown outcomes both count as open_pr fail-safe
 * (legacy `skipped_open_pr_failsafe` kept for older health snapshots).
 */
export function isOpenPrFailsafeDominatedLastPass(
  lastOutcomes: ReadonlyArray<{ outcome: string }>,
): boolean {
  if (lastOutcomes.length === 0) return false;
  const openPr = countLastPassOpenPrFailsafes(lastOutcomes);
  if (openPr === 0) return false;
  const otherCounts = new Map<string, number>();
  for (const entry of lastOutcomes) {
    if (isOpenPrFailsafeOutcome(entry.outcome)) continue;
    otherCounts.set(entry.outcome, (otherCounts.get(entry.outcome) ?? 0) + 1);
  }
  const maxOther = otherCounts.size === 0
    ? 0
    : Math.max(...otherCounts.values());
  return openPr >= maxOther;
}

function isOpenPrFailsafeOutcome(outcome: string): boolean {
  return (
    outcome === 'skipped_open_pr_failsafe'
    || outcome === 'skipped_open_pr_confirmed'
    || outcome === 'skipped_open_pr_unknown'
  );
}

function countLastPassOpenPrFailsafes(
  lastOutcomes: ReadonlyArray<{ outcome: string }>,
): number {
  let n = 0;
  for (const entry of lastOutcomes) {
    if (isOpenPrFailsafeOutcome(entry.outcome)) n += 1;
  }
  return n;
}

/**
 * Advisory ops check (issue #2080): surface that the scheduled maintenance prune
 * was switched off (`KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS` set to 0 or an invalid
 * value; unset means every 24h since issue #3937). Disk/log
 * growth under unattended multi-day runs is a host-class failure operators
 * cannot discover without reading lifecycle code — doctor makes it visible.
 *
 * - intervalHours <= 0 → WARN with remediation to unset it (24h default)
 * - intervalHours > 0 → OK; optional timer-health lastFiredAt enriches summary
 * - Never a required fail; use `kookr doctor --strict` to exit non-zero on WARN
 */
async function checkMaintenancePruneSchedule(
  env: NodeJS.ProcessEnv,
  probe: MaintenancePruneTimerProbe | undefined,
): Promise<DoctorCheck> {
  const intervalHours = resolveMaintenancePruneIntervalHours(env);
  const probeFn = probe ?? defaultProbeMaintenancePruneTimer;
  let live: { lastFiredAt: string | null } | null = null;
  try {
    live = await probeFn(env);
  } catch {
    live = null;
  }

  if (intervalHours > 0) {
    let summary = `scheduled every ${intervalHours}h (KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS=${intervalHours})`;
    if (live) {
      summary = live.lastFiredAt
        ? `scheduled every ${intervalHours}h (timer-health lastFiredAt=${live.lastFiredAt})`
        : `scheduled every ${intervalHours}h (timer registered; not fired yet)`;
    }
    return okCheck(
      'ops.maintenance-prune',
      'Maintenance prune',
      'ops',
      summary,
      false,
    );
  }

  return {
    id: 'ops.maintenance-prune',
    label: 'Maintenance prune',
    category: 'ops',
    status: 'warn',
    required: false,
    summary: 'scheduled data-dir prune is disabled',
    detail:
      'KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS is set to 0, off, or a non-positive or invalid value ' +
      '(unset means every 24h). Aged hooks/logs/playbook-state will not be reclaimed automatically.',
    recommendedAction:
      'Unset KOOKR_MAINTENANCE_PRUNE_INTERVAL_HOURS (every 24h by default) or set it to a positive number of hours, ' +
      'and restart the server so unattended multi-day runs reclaim aged data-dir artifacts.',
  };
}

/**
 * Advisory ops check (issue #2035): surface a sustained prod-smoke-tick failure
 * streak from the durable on-disk alert artifact so doctor/preflight show the
 * same signal autonomous recovery already has on disk / on /api/health.
 *
 * - status=alert → WARN with consecutiveFailures + failingChecks
 * - status=ok or artifact missing/unreadable → OK (no warn)
 * - Never a required fail; use `kookr doctor --strict` to exit non-zero on WARN
 */
function checkProdSmokeTick(
  env: NodeJS.ProcessEnv,
  reader: ProdSmokeTickAlertReader | undefined,
): DoctorCheck {
  const dataDir = resolveDoctorKookrDataDir(env);
  const alertPath = prodSmokeTickAlertPath(dataDir);
  const read = reader ?? readAlertArtifact;
  let artifact: AlertArtifact | null = null;
  try {
    artifact = read(alertPath);
  } catch {
    artifact = null;
  }

  if (!artifact || artifact.status !== 'alert') {
    return okCheck(
      'ops.prod-smoke-tick',
      'Prod smoke tick',
      'ops',
      !artifact
        ? `no alert artifact at ${alertPath}`
        : 'hourly prod smoke tick is healthy (status=ok)',
      false,
    );
  }

  const consecutive = artifact.consecutiveFailures ?? 0;
  const failing = artifact.failingChecks.length > 0
    ? artifact.failingChecks.join(', ')
    : 'unknown';
  const since = artifact.firstFailedAt ?? artifact.generatedAt;

  return {
    id: 'ops.prod-smoke-tick',
    label: 'Prod smoke tick',
    category: 'ops',
    status: 'warn',
    required: false,
    summary:
      `hourly smoke failing: consecutiveFailures=${consecutive}, failingChecks=[${failing}]`,
    detail:
      `Artifact ${alertPath} status=alert` +
      (since ? ` since ${since}` : '') +
      `. Inspect failingChecks; do not delete the artifact alone — see unattended-recovery-runbook §4.`,
    recommendedAction:
      'Inspect prod-smoke-tick-alert.json failingChecks (and GET /api/health prodSmokeTick). ' +
      'Fix the root cause (adapter version-probe, health latency, etc.); see docs/reference/unattended-recovery-runbook.md §4.',
  };
}

/**
 * Advisory runtime check (issue #2494): WARN when the on-disk settings.json is
 * group/other-accessible instead of owner-only 0600.
 *
 * `saveSettings` persists settings.json with mode 0o600, but a later
 * umask-affected copy, restore, or hand edit can widen the bits. settings.json
 * holds `automationKillSwitch` (the SAFE MODE lever), so a world-readable copy
 * leaks operator-safety state. `saveSettings` forces 0600 on write; doctor is
 * the only place that catches drift on the file already on disk.
 *
 * - `mode & 0o077 !== 0` → WARN (recommend `chmod 600`)
 * - owner-only (0600 / 0400 / …) → OK
 * - Missing file → skip (return null): a fresh host has no settings.json yet;
 *   the server writes it 0o600 on first save.
 * - Non-POSIX platforms (not linux/darwin) or an unreadable stat → skip:
 *   Windows mode bits are not POSIX, so the check would be meaningless there.
 *
 * When the path is resolved from the port-based default (no `KOOKR_SETTINGS_PATH`)
 * under `KOOKR_PORT=auto`, the resolved `~/.kookr` may not be the auto-launched
 * instance's real data dir (see {@link autoPortAmbiguous}). Rather than silently
 * report a possibly-wrong file, the check appends a caveat so a false OK is never
 * mistaken for a confirmed one; set `KOOKR_SETTINGS_PATH` to the active
 * instance's settings.json to target it precisely.
 *
 * Never a required fail; use `kookr doctor --strict` to exit non-zero on WARN.
 */
async function checkSettingsFileMode(
  env: NodeJS.ProcessEnv,
  statFn: (path: string) => Promise<{ mode: number }>,
  hostPlatform: NodeJS.Platform,
): Promise<DoctorCheck | null> {
  if (hostPlatform !== 'linux' && hostPlatform !== 'darwin') return null;

  const settingsPath = resolveDoctorSettingsPath(env);
  const ambiguousCaveat = settingsPathAutoPortAmbiguous(env)
    ? ` (KOOKR_PORT=auto: this default ~/.kookr path may not be the auto-launched instance's data dir — ` +
      `set KOOKR_SETTINGS_PATH to the active instance's settings.json to target it precisely)`
    : '';

  let mode: number;
  try {
    ({ mode } = await statFn(settingsPath));
  } catch {
    // Missing file (ENOENT) or an unreadable stat → advisory skip.
    return null;
  }

  const permBits = mode & 0o777;
  if ((permBits & 0o077) !== 0) {
    return {
      id: 'runtime.settings-mode',
      label: 'Settings file mode',
      category: 'runtime',
      status: 'warn',
      required: false,
      summary: `${settingsPath} is ${formatMode(permBits)} (group/other-accessible), not owner-only 0600`,
      detail:
        'settings.json holds automationKillSwitch (SAFE MODE). saveSettings writes 0o600, but a ' +
        `later umask-affected copy, restore, or hand edit widened the mode to ${formatMode(permBits)}.` +
        ambiguousCaveat,
      recommendedAction: `Run \`chmod 600 ${settingsPath}\` to restore owner-only permissions.`,
    };
  }

  return okCheck(
    'runtime.settings-mode',
    'Settings file mode',
    'runtime',
    `${settingsPath} is owner-only (${formatMode(permBits)})${ambiguousCaveat}`,
    false,
  );
}

/**
 * Advisory runtime check (issue #3303): WARN when the port-derived data
 * directory is group/other-accessible instead of owner-only 0700.
 *
 * The live data dir holds the remote-command audit journal and other at-rest
 * task state. `kookr doctor` already warns when settings.json is not 0600, but
 * a 0755 parent still lets any local account walk into those files. This check
 * stats the same directory the server uses (`start.ts`: `~/.kookr` on 4800,
 * `~/.kookr-<port>` otherwise) via {@link resolveKookrDataDir} — not the
 * doctor-only `KOOKR_DIR`-first {@link resolveDoctorKookrDataDir}, which the
 * server ignores and would report a false OK on the wrong tree.
 *
 * - `mode & 0o077 !== 0` → WARN (recommend `chmod 700`)
 * - owner-only (0700 / 0500 / …) → OK
 * - Missing directory → skip (return null): the server creates the dir lazily
 *   at startup, so a fresh host has no data dir yet.
 * - Non-POSIX platforms (not linux/darwin) or an unreadable stat → skip:
 *   Windows mode bits are not POSIX, so the check would be meaningless there.
 *
 * When `KOOKR_PORT=auto`, the resolved `~/.kookr` may not be the auto-launched
 * instance's real data dir (see {@link autoPortAmbiguous}). Rather than
 * silently report a possibly-wrong tree, the check appends a caveat so a false
 * OK is never mistaken for a confirmed one; set `KOOKR_PORT` to the live
 * instance's numeric port to target it precisely.
 *
 * Never a required fail; use `kookr doctor --strict` to exit non-zero on WARN.
 */
async function checkDataDirMode(
  env: NodeJS.ProcessEnv,
  statFn: (path: string) => Promise<{ mode: number }>,
  hostPlatform: NodeJS.Platform,
): Promise<DoctorCheck | null> {
  if (hostPlatform !== 'linux' && hostPlatform !== 'darwin') return null;

  const dataDir = resolveKookrDataDir(env);
  const ambiguousCaveat = autoPortAmbiguous(env)
    ? ` (KOOKR_PORT=auto: this default ~/.kookr path may not be the auto-launched instance's data dir — ` +
      `set KOOKR_PORT to the live instance's numeric port to target it precisely)`
    : '';

  let mode: number;
  try {
    ({ mode } = await statFn(dataDir));
  } catch {
    // Missing directory (ENOENT) or an unreadable stat → advisory skip.
    return null;
  }

  const permBits = mode & 0o777;
  if ((permBits & 0o077) !== 0) {
    return {
      id: 'runtime.data-dir-mode',
      label: 'Data dir mode',
      category: 'runtime',
      status: 'warn',
      required: false,
      summary: `${dataDir} is ${formatMode(permBits)} (group/other-accessible), not owner-only 0700`,
      detail:
        'The data directory holds the remote-command audit journal and other at-rest task state. ' +
        `Group/other search bits let any local account walk into it. Mode is ${formatMode(permBits)}.` +
        ambiguousCaveat,
      recommendedAction: `Run \`chmod 700 ${dataDir}\` to restore owner-only permissions.`,
    };
  }

  return okCheck(
    'runtime.data-dir-mode',
    'Data dir mode',
    'runtime',
    `${dataDir} is owner-only (${formatMode(permBits)})${ambiguousCaveat}`,
    false,
  );
}

/**
 * Advisory ops check (issue #2493): WARN when this Linux host runs the server
 * without the shipped systemd user unit active, so an unattended crash stays
 * down until someone notices. The `kookr.service` template ships in
 * `deploy/server/`, but doctor never checked whether *this* host is actually
 * supervised by it — only resource-watchdog, hung-reclaim, and prune were
 * covered, never "you are unsupervised".
 *
 * - Linux + `systemctl --user is-active kookr.service` == "active" → OK
 * - Linux + inactive / not-loaded unit → WARN with the install snippet
 * - Non-Linux (systemd is Linux-only) → skip (return null)
 * - `systemctl` not on PATH → skip: some hosts deliberately run the pid-file
 *   path, so a missing user manager is not an error to surface here.
 *
 * Never a required fail (doctor must not FAIL a host that intentionally uses the
 * pid-file path, and never auto-enables the unit); use `kookr doctor --strict`
 * to exit non-zero on the WARN.
 */
async function checkSystemdUnit(
  run: CommandRunner,
  hostPlatform: NodeJS.Platform,
): Promise<DoctorCheck | null> {
  // systemd user units are Linux-only; macOS/Windows use different supervisors.
  if (hostPlatform !== 'linux') return null;

  // Probe systemctl first so a host without a user manager (or without systemd
  // at all) is skipped cleanly instead of misread as an inactive unit. The
  // is-active exit code alone cannot tell "systemctl missing" from "inactive".
  const probe = await run('systemctl', ['--version'], { timeoutMs: 2_000 }).catch(commandErrorResult);
  if (probe.exitCode !== 0) return null;

  const result = await run('systemctl', ['--user', 'is-active', 'kookr.service'], { timeoutMs: 2_000 })
    .catch(commandErrorResult);
  const state = result.stdout.trim();
  if (result.exitCode === 0 && state === 'active') {
    return okCheck(
      'ops.systemd-unit',
      'Systemd unit',
      'ops',
      'kookr.service is active under systemd --user',
      false,
    );
  }

  return {
    id: 'ops.systemd-unit',
    label: 'Systemd unit',
    category: 'ops',
    status: 'warn',
    required: false,
    summary: `kookr.service is ${state || 'not active'}; this host is running unsupervised`,
    detail:
      `systemctl --user is-active kookr.service reported ${state || 'a non-active state'}. ` +
      'Without the unit a crash stays down until someone notices. Some hosts deliberately ' +
      'use the pid-file path — if so, this advisory WARN is expected.',
    recommendedAction:
      'Install and enable the shipped unit so a crash restarts automatically:\n' +
      '  mkdir -p ~/.config/systemd/user\n' +
      '  cp deploy/server/kookr.service ~/.config/systemd/user/kookr.service\n' +
      '  systemctl --user daemon-reload\n' +
      '  systemctl --user enable --now kookr.service\n' +
      'See docs/reference/production-server-service.md.',
  };
}

/**
 * True when the settings path fell back to the port-based default AND
 * `KOOKR_PORT=auto` makes that default (`~/.kookr`) possibly-wrong — an
 * auto-launched server can scan onto a non-default port and land on
 * `~/.kookr-<port>`. An explicit `KOOKR_SETTINGS_PATH` removes the ambiguity
 * (the operator named the file directly).
 */
function settingsPathAutoPortAmbiguous(env: NodeJS.ProcessEnv): boolean {
  if (env.KOOKR_SETTINGS_PATH?.trim()) return false;
  return autoPortAmbiguous(env);
}

/**
 * settings.json path the mode check stats. By default it resolves `settings.json`
 * in the **port-derived** data dir (`~/.kookr` on 4800, `~/.kookr-<port>`
 * otherwise), which is exactly how the server derives its own data dir at
 * `start.ts` (`PORT === 4800 ? ~/.kookr : ~/.kookr-<port>`) and then composes
 * `join(kookrDir, 'settings.json')` in `create-core-stores.ts`. Deliberately
 * `resolveKookrDataDir` (port-based), NOT the doctor-only `KOOKR_DIR`-first
 * `resolveDoctorKookrDataDir`: the server ignores `KOOKR_DIR` for its data dir,
 * so honoring it here could stat a different file than the server reads and
 * report OK while the live settings.json stayed widened.
 *
 * `KOOKR_SETTINGS_PATH` is a doctor-only override that points this check at a
 * non-default file (e.g. a hand-managed copy on an unusual install). The server
 * does not consult it either, so only set it when that file genuinely is the one
 * in use.
 */
function resolveDoctorSettingsPath(env: NodeJS.ProcessEnv): string {
  const explicit = env.KOOKR_SETTINGS_PATH?.trim();
  if (explicit) return explicit;
  return join(resolveKookrDataDir(env), 'settings.json');
}

/** Render POSIX permission bits as a 4-digit octal string (e.g. `0644`). */
function formatMode(permBits: number): string {
  return `0${(permBits & 0o777).toString(8).padStart(3, '0')}`;
}

/**
 * Data dir for the smoke-tick artifact: explicit `KOOKR_DIR` wins, else the
 * same port-based default as `kookr maintenance` (`~/.kookr` / `~/.kookr-<port>`).
 */
function resolveDoctorKookrDataDir(env: NodeJS.ProcessEnv): string {
  const explicit = env.KOOKR_DIR?.trim();
  if (explicit) return explicit;
  return resolveKookrDataDir(env);
}

/**
 * Best-effort live probe. Only hits the network when the operator has pointed
 * at a server (`KOOKR_API_BASE_URL` or numeric `KOOKR_PORT`) — no auto 4800/4801
 * scan, so hermetic unit tests with empty env stay offline.
 */
async function defaultProbeResourceWatchdogEnabled(
  env: NodeJS.ProcessEnv,
): Promise<ResourceWatchdogProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      resourceWatchdog?: {
        enabled?: unknown;
        lastSampleAt?: unknown;
        sampleFreshness?: {
          ageMs?: unknown;
          intervalMs?: unknown;
          staleAfterMs?: unknown;
          stale?: unknown;
        } | null;
        pressureWhileDisabled?: unknown;
        pressureWhileDisabledReason?: unknown;
        lastDecision?: unknown;
        autoEnableOnPressure?: unknown;
      };
    };
    const rw = body?.resourceWatchdog;
    if (typeof rw?.enabled !== 'boolean') return null;
    const freshness = rw.sampleFreshness;
    return {
      enabled: rw.enabled,
      ...(typeof rw.lastSampleAt === 'string' || rw.lastSampleAt === null
        ? { lastSampleAt: rw.lastSampleAt }
        : {}),
      ...(freshness
        && typeof freshness.ageMs === 'number' && Number.isFinite(freshness.ageMs) && freshness.ageMs >= 0
        && typeof freshness.intervalMs === 'number' && Number.isFinite(freshness.intervalMs) && freshness.intervalMs > 0
        && typeof freshness.staleAfterMs === 'number' && Number.isFinite(freshness.staleAfterMs) && freshness.staleAfterMs > 0
        && typeof freshness.stale === 'boolean'
        ? { sampleFreshness: {
            ageMs: freshness.ageMs,
            intervalMs: freshness.intervalMs,
            staleAfterMs: freshness.staleAfterMs,
            stale: freshness.stale,
          } }
        : {}),
      ...(typeof rw.pressureWhileDisabled === 'boolean'
        ? { pressureWhileDisabled: rw.pressureWhileDisabled }
        : {}),
      ...(typeof rw.pressureWhileDisabledReason === 'string' || rw.pressureWhileDisabledReason === null
        ? { pressureWhileDisabledReason: rw.pressureWhileDisabledReason as string | null }
        : {}),
      ...(typeof rw.lastDecision === 'string' || rw.lastDecision === null
        ? { lastDecision: rw.lastDecision as string | null }
        : {}),
      ...(typeof rw.autoEnableOnPressure === 'boolean'
        ? { autoEnableOnPressure: rw.autoEnableOnPressure }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort live probe of hungSuspect residual + TTL reclaim counters from
 * GET /api/health (issue #2231). Same base-URL gate as resourceWatchdog —
 * hermetic offline doctor stays green without scanning default ports.
 */
async function defaultProbeHungSuspectReclaim(
  env: NodeJS.ProcessEnv,
): Promise<HungSuspectReclaimProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseHungSuspectReclaimHealthBody(body);
  } catch {
    return null;
  }
}

/** Parse capacity.byClass.hungSuspect + hungSuspectTtlReclaim from /api/health JSON. */
export function parseHungSuspectReclaimHealthBody(
  body: unknown,
): HungSuspectReclaimProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as {
    capacity?: { byClass?: { hungSuspect?: unknown } };
    hungSuspectTtlReclaim?: {
      reclaimedTotal?: unknown;
      reclaimAttempted?: unknown;
      skippedOpenPrFailsafe?: unknown;
      skippedUnderTtl?: unknown;
      skippedNoLiveness?: unknown;
      skippedProviderPaused?: unknown;
      skippedSupervisionWakeScheduled?: unknown;
      lastCandidatesConsidered?: unknown;
      lastOutcomes?: unknown;
    };
  };

  const reclaim = root.hungSuspectTtlReclaim;
  if (!reclaim || typeof reclaim !== 'object') return null;

  const hungSuspectRaw = root.capacity?.byClass?.hungSuspect;
  const hungSuspectCount = typeof hungSuspectRaw === 'number' && Number.isFinite(hungSuspectRaw)
    ? Math.max(0, Math.floor(hungSuspectRaw))
    : 0;

  const reclaimedTotal = nonNegInt(reclaim.reclaimedTotal);
  const reclaimAttempted = nonNegInt(reclaim.reclaimAttempted);
  const skippedOpenPrFailsafe = nonNegInt(reclaim.skippedOpenPrFailsafe);
  const skippedUnderTtl = nonNegInt(reclaim.skippedUnderTtl);
  const skippedNoLiveness = nonNegInt(reclaim.skippedNoLiveness);
  const skippedProviderPaused = nonNegInt(reclaim.skippedProviderPaused);
  const skippedSupervisionWakeScheduled = nonNegInt(reclaim.skippedSupervisionWakeScheduled);
  const lastCandidatesConsidered = nonNegInt(reclaim.lastCandidatesConsidered);

  if (
    reclaimedTotal === null
    || reclaimAttempted === null
    || skippedOpenPrFailsafe === null
  ) {
    return null;
  }

  const lastOutcomes: Array<{ outcome: string }> = [];
  if (Array.isArray(reclaim.lastOutcomes)) {
    for (const entry of reclaim.lastOutcomes) {
      if (!entry || typeof entry !== 'object') continue;
      const outcome = (entry as { outcome?: unknown }).outcome;
      if (typeof outcome === 'string' && outcome.length > 0) {
        lastOutcomes.push({ outcome });
      }
    }
  }

  return {
    hungSuspectCount,
    reclaimedTotal,
    reclaimAttempted,
    skippedOpenPrFailsafe,
    skippedUnderTtl: skippedUnderTtl ?? 0,
    skippedNoLiveness: skippedNoLiveness ?? 0,
    skippedProviderPaused: skippedProviderPaused ?? 0,
    skippedSupervisionWakeScheduled: skippedSupervisionWakeScheduled ?? 0,
    lastCandidatesConsidered: lastCandidatesConsidered ?? 0,
    lastOutcomes,
  };
}

/**
 * Best-effort live probe of consecutive-failure paused schedules from
 * GET /api/health (issue #2425). Same base-URL gate as other health probes —
 * hermetic offline doctor stays green without scanning default ports.
 */
async function defaultProbeSchedulesPausedByFailure(
  env: NodeJS.ProcessEnv,
): Promise<SchedulesPausedByFailureProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseSchedulesPausedByFailureHealthBody(body);
  } catch {
    return null;
  }
}

/**
 * Parse `schedules.schedulesPausedByFailure` from /api/health JSON.
 *
 * Health omits the array when none are paused, and omits the `schedules`
 * block when scheduling is not wired. Both are empty (silent OK), not a skip.
 * Malformed payloads return null so doctor does not invent a clean fleet.
 */
export function parseSchedulesPausedByFailureHealthBody(
  body: unknown,
): SchedulesPausedByFailureProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as { schedules?: unknown };
  const schedulesBlock = root.schedules;
  if (schedulesBlock == null) return { schedules: [] };
  if (typeof schedulesBlock !== 'object') return null;

  const raw = (schedulesBlock as { schedulesPausedByFailure?: unknown }).schedulesPausedByFailure;
  if (raw == null) return { schedules: [] };
  if (!Array.isArray(raw)) return null;

  const schedules: SchedulesPausedByFailureEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as {
      id?: unknown;
      name?: unknown;
      consecutiveFailures?: unknown;
    };
    if (typeof rec.id !== 'string' || rec.id.length === 0) continue;
    const name = typeof rec.name === 'string' && rec.name.length > 0 ? rec.name : rec.id;
    schedules.push({
      id: rec.id,
      name,
      consecutiveFailures: nonNegInt(rec.consecutiveFailures) ?? 0,
    });
  }
  return { schedules };
}

/**
 * Best-effort live probe of schedules.deadManSelfHeal from GET /api/health
 * (issue #3248). Same base-URL gate as other health probes — hermetic offline
 * doctor stays green without scanning default ports.
 */
async function defaultProbeDeadManSelfHeal(
  env: NodeJS.ProcessEnv,
): Promise<DeadManSelfHealProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseDeadManSelfHealHealthBody(body);
  } catch {
    return null;
  }
}

/**
 * Parse `schedules.deadManSelfHeal` from /api/health JSON.
 *
 * Health omits the field until self-heal has acted, and omits the `schedules`
 * block when scheduling is not wired. Both are absent (silent OK), not a skip.
 * Malformed payloads return null so doctor does not invent a clean fleet.
 */
export function parseDeadManSelfHealHealthBody(
  body: unknown,
): DeadManSelfHealProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as { schedules?: unknown };
  const schedulesBlock = root.schedules;
  if (schedulesBlock == null) return { deadManSelfHeal: null };
  if (typeof schedulesBlock !== 'object') return null;

  const raw = (schedulesBlock as { deadManSelfHeal?: unknown }).deadManSelfHeal;
  if (raw == null) return { deadManSelfHeal: null };
  if (typeof raw !== 'object') return null;

  const rec = raw as {
    attempts?: unknown;
    successes?: unknown;
    escalated?: unknown;
    class?: unknown;
  };
  const attempts = nonNegInt(rec.attempts);
  const successes = nonNegInt(rec.successes);
  if (attempts === null || successes === null || typeof rec.escalated !== 'boolean') {
    return null;
  }

  return {
    deadManSelfHeal: {
      attempts,
      successes,
      escalated: rec.escalated,
      ...(rec.class === 'auth_expired' ? { class: 'auth_expired' as const } : {}),
    },
  };
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

/**
 * Best-effort live probe of maintenancePrune on timer-health. Only hits the
 * network when the operator has pointed at a server (`KOOKR_API_BASE_URL` or
 * numeric `KOOKR_PORT`) — no auto 4800/4801 scan.
 */
async function defaultProbeMaintenancePruneTimer(
  env: NodeJS.ProcessEnv,
): Promise<{ lastFiredAt: string | null } | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/diagnostics/timer-health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      loops?: Array<{ name?: unknown; lastFiredAt?: unknown }>;
    };
    const loop = body?.loops?.find((entry) => entry?.name === 'maintenancePrune');
    if (!loop) return null;
    if (loop.lastFiredAt === null) return { lastFiredAt: null };
    if (typeof loop.lastFiredAt === 'string') return { lastFiredAt: loop.lastFiredAt };
    return null;
  } catch {
    return null;
  }
}

/**
 * Best-effort live probe of GET /api/github/status (issue #2098). Only hits the
 * network when `KOOKR_API_BASE_URL` or numeric `KOOKR_PORT` is set — hermetic
 * offline doctor stays green without scanning default ports.
 */
/** The fields of GET /api/plugins/fleet the doctor reads. */
export interface PluginFleetProbeSnapshot {
  plugins: Record<string, boolean>;
  fileStatus?: string;
  activation: { state: string; reason: string };
  namedNotInstalled: string[];
  lastCheck: {
    checkedAt: string;
    ok: boolean;
    error?: string;
    plugins: Array<{ id: string; state: string }>;
    otherErrors?: unknown[];
  } | null;
  spawnGateDegradedTaskIds?: string[];
}

type PluginFleetProbe = (env: NodeJS.ProcessEnv) => Promise<PluginFleetProbeSnapshot | null>;

async function defaultProbePluginFleet(env: NodeJS.ProcessEnv): Promise<PluginFleetProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;
  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(`${base}/api/plugins/fleet`, { headers, signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<PluginFleetProbeSnapshot> | null;
    if (!body || typeof body.plugins !== 'object' || !body.activation || !Array.isArray(body.namedNotInstalled)) return null;
    return body as PluginFleetProbeSnapshot;
  } catch {
    return null;
  }
}

/**
 * Fleet set lines (RFC "Plugins for the Kookr fleet"): whether loadouts are on
 * and why, how many plugins the fleet set enables, how many of those are not
 * installed (each one is skipped at spawn), and the last fleet check. WARN
 * (advisory) when a fleet plugin is skipped or did not load, the fleet file is
 * malformed, or a spawn recorded its loadout without the plugin lock.
 */
export async function checkPluginFleet(
  env: NodeJS.ProcessEnv,
  probe: PluginFleetProbe | undefined,
): Promise<DoctorCheck> {
  let snap: PluginFleetProbeSnapshot | null = null;
  try {
    snap = await (probe ?? defaultProbePluginFleet)(env);
  } catch {
    snap = null;
  }
  const id = 'plugins.fleet';
  const label = 'Plugin fleet set';
  if (!snap) {
    return okCheck(id, label, 'ops', 'probe skipped (no KOOKR_API_BASE_URL / KOOKR_PORT, or fleet status unreachable)', false);
  }
  const enabled = Object.values(snap.plugins).filter((v) => v === true).length;
  const notInstalled = snap.namedNotInstalled.length;
  const degraded = snap.spawnGateDegradedTaskIds?.length ?? 0;
  const check = snap.lastCheck;
  const notLoaded = check ? check.plugins.filter((p) => p.state !== 'loaded').length : 0;
  const checkText = !check
    ? 'last fleet check: never'
    : check.ok
      ? `last fleet check ${check.checkedAt}: ${check.plugins.length - notLoaded}/${check.plugins.length} loaded`
      : `last fleet check ${check.checkedAt} failed: ${check.error ?? 'unknown error'}`;
  const summary =
    `loadouts ${snap.activation.state} (${snap.activation.reason}); fleet set: ${enabled} plugin(s); ` +
    `named but not installed: ${notInstalled}; ${checkText}`;
  const problems: string[] = [];
  if (notInstalled > 0) problems.push(`not installed: ${snap.namedNotInstalled.join(', ')}`);
  if (notLoaded > 0) problems.push(`${notLoaded} fleet plugin(s) did not load in the last check`);
  if (check && !check.ok) problems.push('the last fleet check failed');
  if (snap.fileStatus === 'malformed') problems.push('plugin-fleet.json is malformed (read as empty)');
  if (degraded > 0) problems.push(`${degraded} live task(s) recorded their loadout without the plugin lock`);
  if (problems.length === 0) return okCheck(id, label, 'ops', summary, false);
  return {
    id,
    label,
    category: 'ops',
    status: 'warn',
    required: false,
    summary,
    detail: problems.join('; '),
    recommendedAction:
      'Install the missing plugin or remove it from the fleet set (PUT /api/plugins/fleet), then run ' +
      'POST /api/plugins/fleet/check to see what agents load.',
  };
}

async function defaultProbeGithubScannerStatus(
  env: NodeJS.ProcessEnv,
): Promise<GithubStatusSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/github/status`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseGithubStatusBody(body);
  } catch {
    return null;
  }
}

/**
 * Best-effort live probe of GET /api/diagnostics/hook-ingestion (issue #2320).
 * Only hits the network when the operator pointed at a server. Hermetic
 * offline doctor skips with OK.
 */
async function defaultProbeHookIngestionLag(
  env: NodeJS.ProcessEnv,
): Promise<HookIngestionLagProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/diagnostics/hook-ingestion`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseHookIngestionLagDiagnosticsBody(body);
  } catch {
    return null;
  }
}

/** Parse notableLagCount/sessionCount from diagnostics hook-ingestion JSON. */
export function parseHookIngestionLagDiagnosticsBody(
  body: unknown,
): HookIngestionLagProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as {
    ingestion?: {
      sessionCount?: unknown;
      notableLagCount?: unknown;
      lagWarningThresholdMs?: unknown;
      totalArrivals?: unknown;
      missingWriteTimestampCount?: unknown;
    };
  };
  const ingestion = root.ingestion;
  if (!ingestion || typeof ingestion !== 'object') return null;

  const sessionCount = nonNegInt(ingestion.sessionCount);
  const notableLagCount = nonNegInt(ingestion.notableLagCount);
  const lagWarningThresholdMs = nonNegInt(ingestion.lagWarningThresholdMs);
  if (sessionCount === null || notableLagCount === null) return null;

  return {
    sessionCount,
    notableLagCount,
    lagWarningThresholdMs: lagWarningThresholdMs ?? 2000,
    totalArrivals: nonNegInt(ingestion.totalArrivals) ?? 0,
    missingWriteTimestampCount: nonNegInt(ingestion.missingWriteTimestampCount) ?? 0,
  };
}

/**
 * Best-effort live probe of host-stale dtach vs sessionReaper gauges from
 * GET /api/health (issue #2348). Same base-URL gate as other health probes —
 * hermetic offline doctor stays green without scanning default ports.
 */
async function defaultProbeHostStaleDtach(
  env: NodeJS.ProcessEnv,
): Promise<HostStaleDtachProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseHostStaleDtachHealthBody(body);
  } catch {
    return null;
  }
}

/**
 * Parse `staleProcesses.dtach` + `sessionReaper` orphan gauges from /api/health.
 * Optionally folds `hostStaleDtachReaper` last-sweep counters (issue #2356).
 * Requires both dtach + sessionReaper blocks so a partial payload does not false-WARN.
 */
export function parseHostStaleDtachHealthBody(
  body: unknown,
): HostStaleDtachProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as {
    staleProcesses?: { dtach?: { count?: unknown } };
    sessionReaper?: {
      lastOrphanCount?: unknown;
      lastTerminalLeakCount?: unknown;
    };
    hostStaleDtachReaper?: {
      lastHostStaleDtachReaped?: unknown;
      skippedLiveAttached?: unknown;
      skippedUnderBound?: unknown;
    };
  };

  const dtach = root.staleProcesses?.dtach;
  const reaper = root.sessionReaper;
  if (!dtach || typeof dtach !== 'object') return null;
  if (!reaper || typeof reaper !== 'object') return null;

  const dtachCount = nonNegInt(dtach.count);
  const lastOrphanCount = nonNegInt(reaper.lastOrphanCount);
  const lastTerminalLeakCount = nonNegInt(reaper.lastTerminalLeakCount);
  if (
    dtachCount === null
    || lastOrphanCount === null
    || lastTerminalLeakCount === null
  ) {
    return null;
  }

  const hostReaper = root.hostStaleDtachReaper;
  const lastHostStaleDtachReaped =
    hostReaper && typeof hostReaper === 'object'
      ? nonNegInt(hostReaper.lastHostStaleDtachReaped)
      : null;
  const skippedLiveAttached =
    hostReaper && typeof hostReaper === 'object'
      ? nonNegInt(hostReaper.skippedLiveAttached)
      : null;
  const skippedUnderBound =
    hostReaper && typeof hostReaper === 'object'
      ? nonNegInt(hostReaper.skippedUnderBound)
      : null;

  return {
    dtachCount,
    lastOrphanCount,
    lastTerminalLeakCount,
    ...(lastHostStaleDtachReaped !== null ? { lastHostStaleDtachReaped } : {}),
    ...(skippedLiveAttached !== null ? { skippedLiveAttached } : {}),
    ...(skippedUnderBound !== null ? { skippedUnderBound } : {}),
  };
}

/**
 * Best-effort live probe of hookReplayCheckpoints gauges from GET /api/health
 * (issue #2387). Same base-URL gate as other health probes — hermetic offline
 * doctor stays green without scanning default ports.
 */
async function defaultProbeHookReplayCheckpoints(
  env: NodeJS.ProcessEnv,
): Promise<HookReplayCheckpointsProbeSnapshot | null> {
  const base = resolveOptionalHealthBase(env);
  if (!base) return null;

  const headers: Record<string, string> = {};
  const token = env.KOOKR_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${base}/api/health`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return parseHookReplayCheckpointsHealthBody(body);
  } catch {
    return null;
  }
}

/**
 * Parse `hookReplayCheckpoints` from /api/health JSON.
 * Returns null when the block is absent, null (disabled), or not a valid object.
 */
export function parseHookReplayCheckpointsHealthBody(
  body: unknown,
): HookReplayCheckpointsProbeSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as { hookReplayCheckpoints?: unknown };
  const block = root.hookReplayCheckpoints;
  // Health publishes `null` when the feature is disabled — treat as skip.
  if (block == null || typeof block !== 'object') return null;

  const rec = block as { sessionCount?: unknown; fileBytes?: unknown };
  const sessionCount = nonNegInt(rec.sessionCount);
  const fileBytes = nonNegInt(rec.fileBytes);
  if (sessionCount === null || fileBytes === null) return null;

  return { sessionCount, fileBytes };
}

/** Compact human byte size for doctor summaries (binary units, one decimal). */
export function formatDoctorBytes(bytes: number): string {
  const n = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (n < 1024) return `${Math.floor(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function resolveOptionalHealthBase(env: NodeJS.ProcessEnv): string | null {
  const apiBase = env.KOOKR_API_BASE_URL?.trim();
  if (apiBase) return apiBase.replace(/\/$/, '');
  const portRaw = env.KOOKR_PORT?.trim();
  if (!portRaw || portRaw.toLowerCase() === 'auto') return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}`;
}

/**
 * Dashboard URL for the all-ok doctor footer (issue #3143). Reuses the same
 * server-target resolution as the health probes (`KOOKR_API_BASE_URL`, then a
 * numeric `KOOKR_PORT`); falls back to the documented first-install port when
 * no target is configured. Returns `null` for `KOOKR_PORT=auto`, where the
 * server scans for a free port at startup (4800–4810, see resolve-listen-port)
 * and doctor cannot know which one it will pick — the footer then points the
 * user at the URL the server prints rather than asserting a wrong port.
 */
function resolveDashboardUrl(env: NodeJS.ProcessEnv): string | null {
  const base = resolveOptionalHealthBase(env);
  if (base) return base;
  // resolveOptionalHealthBase returns null for an unset port, `auto`, and an
  // invalid port alike. `auto` is genuinely unknowable here; the rest resolve to
  // the documented default (an unset KOOKR_PORT makes the server use 4800).
  if (env.KOOKR_PORT?.trim().toLowerCase() === 'auto') return null;
  return DEFAULT_DASHBOARD_URL;
}

async function checkKbLaunchDependency(run: CommandRunner): Promise<DoctorCheck[]> {
  const doctor = await run('kb', ['doctor', '--format=json'], { timeoutMs: KB_PREFLIGHT_TIMEOUT_MS })
    .catch(commandErrorResult);
  const doctorFinding = classifyKbDoctorCommandResult(doctor);
  if (doctorFinding) return [launchDependencyCheckFromFinding('launch.kb-doctor', 'KB doctor', doctorFinding)];

  const search = await run('kb', ['search', KB_SMOKE_QUERY, '--k=1', '--format=json'], {
    timeoutMs: KB_PREFLIGHT_TIMEOUT_MS,
  }).catch(commandErrorResult);
  const searchFinding = classifyKbSearchSmokeResult(search);
  if (searchFinding) return [launchDependencyCheckFromFinding('launch.kb-search', 'KB search smoke', searchFinding)];

  return [{
    id: 'launch.kb',
    label: 'KB launch dependency',
    category: 'launch-dependency',
    status: 'ok',
    required: false,
    summary: '`kb doctor --format=json` and smoke search passed',
  }];
}

/**
 * Default `.env` reader. Mirrors the server's `loadOptionalEnvFile`: the `.env`
 * in the working directory wins, and when there is none the one beside the
 * installed Kookr package is used. Without the second step, `kookr doctor` run
 * from any other directory ignored Kookr's `.env` and checked the stock agent
 * binaries instead of the configured ones.
 */
export function readServerDotenvFromDisk(cwd: string, packageRoot: string): string | null {
  for (const dir of new Set([resolve(cwd), resolve(packageRoot)])) {
    try {
      return readFileSync(join(dir, '.env'), 'utf8');
    } catch (err) {
      // Only a missing file moves on to the next location. The server stops at
      // a `.env` it cannot read rather than loading a different one, so doctor
      // must not report on a file the server would not use.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return null;
}

/**
 * Parse `.env` contents with the same parser the server uses
 * (`process.loadEnvFile` ⇔ `util.parseEnv`), so doctor cannot drift from how the
 * server reads the file. Returns null when there is nothing to parse.
 */
function parseServerDotenv(contents: string | null): Record<string, string> | null {
  if (contents == null) return null;
  try {
    return parseEnv(contents) as Record<string, string>;
  } catch {
    return null;
  }
}

/**
 * Resolve the codex binary the server would launch (issue #3413). Mirrors
 * src/server/start.ts: `process.loadEnvFile()` applies `.env` but never
 * overrides a variable already present in the process environment, then the
 * server uses `KOOKR_CODEX_BIN || 'codex'`. So the process env wins when the key
 * is present (even if empty, which falls back to `codex`); otherwise `.env`
 * supplies it. A value from either source counts as explicitly configured — the
 * same fail-loud treatment the server gives an unreachable configured binary.
 */
export function resolveServerCodexBin(
  env: NodeJS.ProcessEnv,
  dotenv: Record<string, string> | null,
): { bin: string; configured: boolean } {
  const raw = 'KOOKR_CODEX_BIN' in env ? env.KOOKR_CODEX_BIN : dotenv?.KOOKR_CODEX_BIN;
  return { bin: raw || 'codex', configured: Boolean(raw) };
}

async function checkAgentBinaries(
  env: NodeJS.ProcessEnv,
  run: CommandRunner,
  now: () => Date,
  serverDotenv: Record<string, string> | null,
): Promise<DoctorCheck[]> {
  const probeExec = probeExecFromRunner(run);
  const checks: DoctorCheck[] = [];
  checks.push(await checkAgentBinary({
    id: 'agent.claude',
    label: 'Claude Code binary',
    bin: env.KOOKR_AGENT_BIN || 'claude',
    envVarName: 'KOOKR_AGENT_BIN',
    explicitlyConfigured: Boolean(env.KOOKR_AGENT_BIN),
    probeExec,
  }));

  // Probe the codex the server would launch, not whatever `codex` comes first on
  // the CLI's PATH (issue #3413): the server resolves KOOKR_CODEX_BIN from its
  // environment, then from `.env`, so doctor applies `.env` the same way.
  const { bin: codexBin, configured: codexConfigured } = resolveServerCodexBin(env, serverDotenv);
  const codex = await checkAgentBinary({
    id: 'agent.codex',
    label: 'Codex CLI binary',
    bin: codexBin,
    envVarName: 'KOOKR_CODEX_BIN',
    explicitlyConfigured: codexConfigured,
    probeExec,
  });
  checks.push(codex);
  if (codex.status === 'ok') {
    const hasPluginDir = await probeBinaryFlagSupport(codexBin, '--plugin-dir', {
      exec: probeExec,
      timeoutMs: AGENT_PROBE_TIMEOUT_MS,
    });
    checks.push({
      id: 'agent.codex-plugin-dir',
      label: 'Codex --plugin-dir',
      category: 'agent',
      status: hasPluginDir ? 'ok' : 'warn',
      required: false,
      summary: hasPluginDir
        ? 'Codex advertises --plugin-dir for toolkit injection'
        : 'Codex does not advertise --plugin-dir; toolkit injection will be skipped',
      recommendedAction: hasPluginDir ? undefined : 'Run `pnpm codex:rebuild` if Codex-launched agents should see kookr-toolkit.',
    });
  }

  const grokAuth = await checkGrokAuth(env, probeExec, now);
  if (grokAuth) checks.push(grokAuth);
  return checks;
}

/**
 * Launch-scoped Grok auth preflight (issue #2451). Reuses the same offline
 * inspectGrokAuthFile path that grok-build launch already runs, so doctor
 * cannot stay green while every grok-build spawn will fail preflight.
 *
 * Omitted when grok is not on PATH and KOOKR_GROK_BIN is unset (optional
 * agent, same skip rule as not probing Codex extras). Missing / invalid /
 * expired credentials WARN unless KOOKR_GROK_BIN is set, then FAIL.
 */
async function checkGrokAuth(
  env: NodeJS.ProcessEnv,
  probeExec: ProbeExecRunner,
  now: () => Date,
): Promise<DoctorCheck | undefined> {
  const grokBin = env[GROK_AGENT_BIN_ENV] || 'grok';
  const explicitlyConfigured = Boolean(env[GROK_AGENT_BIN_ENV]);
  const probe = await probeAgentBinary(grokBin, {
    exec: probeExec,
    timeoutMs: AGENT_PROBE_TIMEOUT_MS,
    versionTimeoutMs: AGENT_PROBE_TIMEOUT_MS,
  });
  if (probe.kind !== 'ok' && !explicitlyConfigured) return undefined;

  const home = env.HOME || env.USERPROFILE || homedir();
  const authPath = sharedGrokAuthPath(join(home, '.grok'));
  const result = await inspectGrokAuthFile(authPath, { now: now() });
  if (result.kind === 'ok') {
    return {
      id: 'agent.grok-auth',
      label: 'Grok authentication',
      category: 'agent',
      status: 'ok',
      required: explicitlyConfigured,
      summary: `Grok credentials at ${authPath} are usable (${result.authMode})`,
    };
  }

  return {
    id: 'agent.grok-auth',
    label: 'Grok authentication',
    category: 'agent',
    status: explicitlyConfigured ? 'fail' : 'warn',
    required: explicitlyConfigured,
    summary: grokAuthFailureSummary(result),
    detail: formatGrokAuthPreflightFailure(authPath, result),
    recommendedAction: 'Run `grok login --device-code`.',
  };
}

function grokAuthFailureSummary(result: Exclude<GrokAuthPreflightResult, { kind: 'ok' }>): string {
  switch (result.kind) {
    case 'missing':
      return 'Grok authentication is missing';
    case 'invalid':
      return 'Grok authentication is invalid';
    case 'expired':
      return `Grok authentication is expired (${result.expiresAt})`;
  }
}

async function checkAgentBinary(args: {
  id: string;
  label: string;
  bin: string;
  envVarName: string;
  explicitlyConfigured: boolean;
  probeExec: ProbeExecRunner;
}): Promise<DoctorCheck> {
  // Doctor is an interactive diagnostic: keep both probe attempts bounded by the
  // same short budget rather than inheriting the boot preflight's longer
  // --version cold-start window. Passing versionTimeoutMs explicitly preserves
  // the pre-#1557 total budget instead of silently widening to the 5 s default.
  const probe = await probeAgentBinary(args.bin, {
    exec: args.probeExec,
    timeoutMs: AGENT_PROBE_TIMEOUT_MS,
    versionTimeoutMs: AGENT_PROBE_TIMEOUT_MS,
  });
  if (probe.kind === 'ok') {
    return {
      id: args.id,
      label: args.label,
      category: 'agent',
      status: 'ok',
      required: args.explicitlyConfigured,
      summary: `${probe.resolvedPath} responded with version ${probe.version}`,
    };
  }

  return {
    id: args.id,
    label: args.label,
    category: 'agent',
    status: args.explicitlyConfigured ? 'fail' : 'warn',
    required: args.explicitlyConfigured,
    summary: `${args.bin} is not available`,
    detail: probe.reason,
    recommendedAction: args.explicitlyConfigured
      ? `Set ${args.envVarName} to an executable agent binary or unset it to use the default from PATH.`
      : `Install ${args.label.replace(' binary', '')} or set ${args.envVarName} if you plan to launch this agent type.`,
  };
}

function launchDependencyCheckFromFinding(id: string, label: string, finding: LaunchPreflightFinding): DoctorCheck {
  return {
    id,
    label,
    category: 'launch-dependency',
    status: 'warn',
    required: false,
    summary: finding.summary,
    detail: finding.detail,
    recommendedAction: finding.recommendedAction,
  };
}

/**
 * Advisory check (issue #4142): WARN when a playbook file name exists in more
 * than one tier (project `<cwd>/.kookr/playbooks`, user `~/.kookr/playbooks`,
 * plugin) and the copies differ. A launch from the doctor's cwd runs the
 * highest tier's copy. An enabled schedule runs the one tier it pins
 * (`playbook.scope`), or the project tier of its own cwd when unpinned, so the
 * check lists each such schedule and the copy it runs, and calls a copy
 * "ignored" only when no enabled schedule runs it (issue #4228). An edit to an
 * ignored copy changes nothing. Identical copies are reported in the OK
 * summary only. A discovery error skips the check (returns null), and an
 * unreadable schedule file only drops the "ignored" verdicts: this check must
 * never fail doctor.
 */
async function checkPlaybookTierCopies(
  cwd: string,
  findShadows: (cwd: string) => Promise<PlaybookTierShadow[]>,
  readSchedules: () => Promise<TierCheckSchedules>,
): Promise<DoctorCheck | null> {
  let shadows: PlaybookTierShadow[];
  try {
    shadows = await findShadows(cwd);
  } catch {
    return null;
  }
  const id = 'playbooks.tier-copies';
  const label = 'Playbook tier copies';
  const differing = shadows.filter((shadow) => shadow.contentDiffers);
  if (differing.length === 0) {
    const identical = shadows.length;
    return okCheck(
      id,
      label,
      'runtime',
      identical === 0
        ? 'No playbook file name exists in more than one tier'
        : `${identical} playbook(s) exist in more than one tier with identical content`,
      false,
    );
  }
  let schedules: TierCheckSchedules;
  try {
    schedules = await readSchedules();
  } catch (err) {
    schedules = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const names: string[] = [];
  const files: string[] = [];
  for (const shadow of differing) {
    const runs = schedules.ok ? scheduleRunsForShadow(shadow, schedules.schedules) : undefined;
    names.push(`${shadow.id} (${describeTierCopies(shadow, runs)})`);
    const copies = shadow.copies.map((copy) => `${copy.scope}: ${copy.filePath}`).join(' vs ');
    const scheduled = (runs ?? []).map(describeScheduleRun);
    files.push(scheduled.length > 0 ? `${copies} (${scheduled.join('; ')})` : copies);
  }
  const schedulesNote = schedules.ok
    ? ''
    : ` Schedules not read (${schedules.error}), so no copy is called ignored: a schedule may run it.`;
  return {
    id,
    label,
    category: 'runtime',
    status: 'warn',
    required: false,
    summary: `${differing.length} playbook(s) have a different copy in another tier: ${names.join(', ')}`,
    detail: `${files.join('; ')}. Project tier read from ${join(cwd, '.kookr', 'playbooks')}.${schedulesNote}`,
    recommendedAction:
      'Keep one copy of each playbook: delete the copy you no longer maintain, or make the copies identical. '
      + 'A launch from this directory runs the first tier (project > user > plugin); a schedule runs the tier '
      + 'it pins (`kookr schedule list --json` shows playbook.scope), or the project tier of its own cwd when '
      + 'unpinned. Edit the copy that runs; `kookr playbook list` shows every tier.',
  };
}

function okCheck(
  id: string,
  label: string,
  category: DoctorCategory,
  summary: string,
  required: boolean,
): DoctorCheck {
  return { id, label, category, status: 'ok', required, summary };
}

function failCheck(
  id: string,
  label: string,
  category: DoctorCategory,
  summary: string,
  detail: string | undefined,
  recommendedAction: string,
): DoctorCheck {
  return { id, label, category, status: 'fail', required: true, summary, detail, recommendedAction };
}

function aggregateStatus(checks: DoctorCheck[]): DoctorStatus {
  if (checks.some((check) => check.status === 'fail' && check.required)) return 'fail';
  if (checks.some((check) => check.status === 'warn' || check.status === 'fail')) return 'warn';
  return 'ok';
}

function versionAtLeast(actual: string, required: string): boolean {
  const a = parseVersion(actual);
  const b = parseVersion(required);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}

function parseVersion(version: string): number[] {
  return version.split(/[.-]/).map((part) => Number.parseInt(part, 10)).filter(Number.isFinite);
}

function firstNonEmpty(...values: string[]): string | undefined {
  return values.map((value) => value.trim()).find(Boolean);
}

function commandErrorResult(err: unknown): DependencyCommandResult {
  return {
    stdout: '',
    stderr: err instanceof Error ? err.message : String(err),
    exitCode: 1,
  };
}

function probeExecFromRunner(run: CommandRunner): ProbeExecRunner {
  return async (file, args, options) => {
    const result = await run(file, args, { timeoutMs: options.timeout });
    if (result.exitCode !== 0) {
      const err = new Error(result.stderr || result.stdout || `${file} exited ${result.exitCode}`) as NodeJS.ErrnoException;
      err.code = result.exitCode as unknown as string;
      throw err;
    }
    return { stdout: result.stdout, stderr: result.stderr };
  };
}

function execFileCommand(
  file: string,
  args: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<DependencyCommandResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], {
      timeout: options.timeoutMs ?? 5_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf-8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const nodeError = error as NodeJS.ErrnoException | null;
      const exitCode = typeof nodeError?.code === 'number' ? nodeError.code : error ? 1 : 0;
      resolve({
        stdout: String(stdout),
        stderr: String(stderr || error?.message || ''),
        exitCode,
      });
    });
  });
}
