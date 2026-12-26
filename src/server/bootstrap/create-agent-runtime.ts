import { writeFile } from 'node:fs/promises';

import { AdapterRegistry, type AgentAdapter, type PreflightResult } from '../../adapters/agent-adapter.js';
import { ClaudeCodeAdapter } from '../../adapters/claude-code-adapter.js';
import { CodexCliAdapter } from '../../adapters/codex-cli-adapter.js';
import { GrokBuildAdapter } from '../../adapters/grok-build-adapter.js';
import type { GrokInstalledState } from '../../adapters/grok-build-preflight.js';
import { AgyCliAdapter } from '../../adapters/agy-cli-adapter.js';
import { OpenCodeAdapter } from '../../adapters/opencode-adapter.js';
import { createOpenCodeContainerRuntime, type OpenCodeContainerRuntime } from '../../adapters/opencode-container-runtime.js';
import { OpenCodeRoutingAdapter } from '../../adapters/opencode-routing-adapter.js';
import { isOpenCodeEnabled, OPENCODE_ENABLED_ENV } from '../../adapters/opencode-preflight.js';
import { isTransientProbeCause, type ProbeExecRunner } from '../../adapters/probe-agent-binary.js';
import { RoutingAgentAdapter } from '../../adapters/routing-agent-adapter.js';
import type { TerminalBackend } from '../../adapters/terminal-backend.js';
import {
  asTerminalInputWriterPort,
  type TerminalInputWriterPort,
} from '../../core/ports/terminal-input-writer-port.js';
import type { TaskStore } from '../../core/tasks.js';
import type { AgentEffortMap, AgentType } from '../../core/agent-types.js';
import {
  runAdapterPreflights,
  type AgentPreflightSnapshot,
  type PreflightLogger,
} from '../agent-preflight.js';
import { AgentAvailabilityService } from '../agent-availability.js';
import { operatorDraftRegistry } from '../operator-draft-registry.js';
import { runAgentLauncherPreflight } from '../agent-launcher-preflight.js';
import { resolveClaudeAccountsFile } from '../../core/claude-accounts.js';
import { claudeAccountLoader, resolveClaudeAccountLaunch } from '../claude-account-launch.js';

export interface AgentRuntimeDeps {
  terminalBackend: TerminalBackend;
  terminalInputWriter?: TerminalInputWriterPort;
  taskStore: TaskStore;
  hooksDir: string;
  /** Claude account registry path; defaults to `~/.kookr/claude-accounts.json` outside Vitest. */
  claudeAccountsFile?: string;
  settingsDir: string;
  serverPort: number;
  agentBin?: string;
  /** Test seam: probe runner for the Claude Code binary preflight. */
  claudeProbeExec?: ProbeExecRunner;
  codexBin?: string;
  /** Test seam: probe runner for the codex-cli binary preflight. */
  codexProbeExec?: ProbeExecRunner;
  /** Grok Build binary path/command (`KOOKR_GROK_BIN`). */
  grokBin?: string;
  bypassAllPermissions?: boolean;
  /**
   * Env source for the Grok Build kill switch and model resolution. Defaults
   * to `process.env`; injectable for tests.
   */
  grokEnv?: NodeJS.ProcessEnv;
  /** Test seam: probe runner for the Grok binary-identity preflight. */
  grokProbeExec?: ProbeExecRunner;
  /** Test seam: bypass the Grok binary probe with a fixed installed state. */
  grokInstalledState?: GrokInstalledState;
  /** Antigravity CLI binary path/command (`KOOKR_AGY_BIN`). */
  agyBin?: string;
  /** Env source for Antigravity model resolution (`KOOKR_AGY_MODEL`). Defaults to `process.env`. */
  agyEnv?: NodeJS.ProcessEnv;
  /** Test seam: probe runner for the Antigravity CLI binary preflight. */
  agyProbeExec?: ProbeExecRunner;
  /** opencode binary path/command (`KOOKR_OPENCODE_BIN`). */
  opencodeBin?: string;
  /** Env source for opencode binary/version-pin resolution. Defaults to `process.env`. */
  opencodeEnv?: NodeJS.ProcessEnv;
  /** Test seam: probe runner for the opencode pinned-version preflight. */
  opencodeProbeExec?: ProbeExecRunner;
  preflightOnFatal?: (snapshot: AgentPreflightSnapshot & { status: 'absent' }) => never;
  preflightLogger?: PreflightLogger;
  /**
   * Live getter for the configured per-agent-type effort defaults (#681). Each
   * adapter receives a narrowed `resolveDefaultEffort` closure reading its own
   * entry, so an operator's settings change applies to the next launch — across
   * every launch path — without a restart. Omitted in tests that don't exercise
   * effort: adapters then pass no effort override; model selection remains
   * adapter-specific.
   */
  getAgentEffort?: () => AgentEffortMap;
  /**
   * Opt-in for the Hermes fleet integration (jeanibarz/hermes-fleet#15, `KOOKR_HERMES_FLEET`).
   * Tranche 1 is identity-only: when true, the opt-in is logged at startup and
   * surfaced on the returned runtime; NO launch adapter is registered, because
   * Hermes is a batch loop rather than an interactive agent. Defaults false.
   */
  hermesFleetOptIn?: boolean;
  /** Test seam: availability tracker (re-probe timing, PATH lookup). */
  agentAvailability?: AgentAvailabilityService;
}

export interface AgentRuntime {
  claudeCodeAdapter: ClaudeCodeAdapter;
  /** Always constructed; registered (and thus launchable) only when its binary preflight passed. */
  codexCliAdapter: CodexCliAdapter;
  /** Always constructed; registered (and thus launchable) only when its binary preflight passed. */
  grokBuildAdapter: GrokBuildAdapter;
  /** Always constructed; registered (and thus launchable) only when its binary preflight passed. */
  agyCliAdapter: AgyCliAdapter;
  /** Constructed only when `KOOKR_OPENCODE_ENABLED=1`; registered (and thus launchable) only when its pinned-version preflight passed. */
  openCodeAdapter?: OpenCodeAdapter;
  /** Set only when `KOOKR_OPENCODE_CONTAINERS` is on and configured (RFC #3541 S2d). */
  openCodeContainers?: OpenCodeContainerRuntime;
  adapterRegistry: AdapterRegistry;
  adapter: AgentAdapter;
  agentPreflight: Record<string, AgentPreflightSnapshot>;
  /**
   * Availability of the optional agents (codex-cli, grok-build, agy-cli,
   * opencode): which passed the startup preflight, and which are re-probed in
   * the background after a failed one. Feeds `/api/health.agentAvailability`.
   */
  agentAvailability: AgentAvailabilityService;
  /** Resolved Hermes fleet opt-in (jeanibarz/hermes-fleet#15). Identity-only in Tranche 1. */
  hermesFleetOptIn: boolean;
}

/** Default advisor model for spawned Claude Code workers. */
export const DEFAULT_ADVISOR_MODEL = 'claude-fable-5-2';

/** `KOOKR_ADVISOR_MODEL` overrides the default; set it empty to leave the advisor to Claude Code. */
export function resolveAdvisorModel(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.KOOKR_ADVISOR_MODEL;
  if (raw === undefined) return DEFAULT_ADVISOR_MODEL;
  return raw.trim() || undefined;
}

export async function createAgentRuntime(deps: AgentRuntimeDeps): Promise<AgentRuntime> {
  const terminalInputWriter = deps.terminalInputWriter ?? asTerminalInputWriterPort(deps.terminalBackend);
  // Named Claude accounts (account switching). Off under Vitest unless a test
  // passes a registry path, so the suite never reads the operator's real tokens.
  const claudeAccountsFile = deps.claudeAccountsFile
    ?? (process.env.VITEST ? undefined : resolveClaudeAccountsFile());
  const claudeCodeAdapter = new ClaudeCodeAdapter(deps.terminalBackend, deps.taskStore, {
    terminalInputWriter,
    hooksDir: deps.hooksDir,
    settingsDir: deps.settingsDir,
    writeFile: (path, content) => writeFile(path, content, 'utf-8'),
    serverPort: deps.serverPort,
    agentBin: deps.agentBin,
    probeExec: deps.claudeProbeExec,
    bypassAllPermissions: deps.bypassAllPermissions,
    advisorModel: resolveAdvisorModel(process.env),
    resolveDefaultEffort: () => deps.getAgentEffort?.()['claude-code'],
    // Issue #3295: mark the launch cwd trusted in ~/.claude.json so Claude
    // Code does not paint a "No, exit" workspace-trust dialog that Kookr
    // would confirm after the paste-ready timeout.
    trustWorkspace: true,
    ...(claudeAccountsFile
      ? { resolveClaudeAccount: (taskId: string) => resolveClaudeAccountLaunch(deps.taskStore, taskId, claudeAccountLoader(claudeAccountsFile)) }
      : {}),
  });
  const codexCliAdapter = new CodexCliAdapter(deps.terminalBackend, deps.taskStore, {
    terminalInputWriter,
    hooksDir: deps.hooksDir,
    settingsDir: deps.settingsDir,
    writeFile: (path, content) => writeFile(path, content, 'utf-8'),
    serverPort: deps.serverPort,
    agentBin: deps.codexBin,
    bypassAllPermissions: deps.bypassAllPermissions,
    resolveDefaultEffort: () => deps.getAgentEffort?.()['codex-cli'],
    probeExec: deps.codexProbeExec,
  });

  const adapterRegistry = new AdapterRegistry();
  const preflightLogger = deps.preflightLogger ?? console;
  const preflightCache = new Map<AgentType, PreflightResult>();
  adapterRegistry.register(claudeCodeAdapter);
  const agentAvailability = deps.agentAvailability ?? new AgentAvailabilityService({ logger: preflightLogger });

  /**
   * Register an optional agent when its startup preflight passes. When it
   * fails, an explicitly configured binary (`configuredVia: 'env'`) that is
   * missing or not executable stays fail-loud; every other failure — a slow
   * or failing probe, or a default PATH binary that is not installed — is
   * handed to {@link AgentAvailabilityService}, which re-probes the agent and
   * registers it as soon as it responds, without a restart.
   */
  async function admitOptionalAdapter(
    adapter: AgentAdapter & { readonly agentBin: string },
    opts: {
      /** The startup warning logged when the default binary is unusable. */
      unavailableWarning: (reason: string) => string;
      register?: (result: Extract<PreflightResult, { kind: 'ok' }>) => void | Promise<void>;
      /** opencode never fails the boot, even for a bad `KOOKR_OPENCODE_BIN`. */
      envMisconfigIsFatal?: boolean;
    },
  ): Promise<void> {
    const agentType = adapter.agentType;
    const register = async (result: Extract<PreflightResult, { kind: 'ok' }>): Promise<void> => {
      preflightCache.set(agentType, result);
      if (opts.register) await opts.register(result);
      else adapterRegistry.register(adapter);
    };
    const result = await adapter.preflight!();
    if (result.kind === 'ok') {
      await register(result);
      agentAvailability.markAvailable(agentType, adapter.agentBin, result);
      return;
    }
    if (
      opts.envMisconfigIsFatal !== false
      && result.configuredVia === 'env'
      && !isTransientProbeCause(result.cause)
    ) {
      preflightLogger.error(
        `[fatal] ${agentType} binary unreachable: ${result.reason}\n` +
          `  Set ${result.envVarName}=<path> or unset it to fall back to PATH.`,
      );
      (deps.preflightOnFatal ?? ((): never => process.exit(1)))({
        agentType,
        status: 'absent',
        reason: result.reason,
        configuredVia: result.configuredVia,
        envVarName: result.envVarName,
      });
      return;
    }
    preflightLogger.warn(opts.unavailableWarning(result.reason));
    agentAvailability.defer(
      {
        agentType,
        binary: adapter.agentBin,
        probe: () => adapter.preflight!({ retry: true }),
        register,
      },
      result,
    );
  }

  // Codex CLI adapter — registered only when its binary preflight passes, the
  // same policy grok-build uses below (issue #1893, #1699 WS1.1). Registration
  // is what feeds the frontend picker and the round-robin rotation
  // (AVAILABLE_AGENT_TYPES ∩ registry); a registered-but-absent codex would put
  // a guaranteed-failing slot into the rotation (the cursor only advances on
  // successful launches, so it would wedge there). A missing default (PATH)
  // binary therefore degrades to a warn-and-skip; an explicitly configured
  // KOOKR_CODEX_BIN that is unreachable stays fail-loud, matching
  // runAdapterPreflights' env-misconfig policy.
  await admitOptionalAdapter(codexCliAdapter, {
    unavailableWarning: (reason) =>
      `[startup] warning: codex binary not found on PATH (${reason}); ` +
      `codex-cli is not registered — it stays out of the agent picker and round-robin.`,
  });

  // Grok Build adapter (issue #1343, GA). Registered by default like the other
  // agents — but ONLY when its binary is actually present: registration is what
  // feeds the frontend picker and the round-robin rotation
  // (AVAILABLE_AGENT_TYPES ∩ registry), and a registered-but-absent grok would
  // put a guaranteed-failing slot into the rotation (the cursor only advances
  // on successful launches, so it would wedge there). A missing default binary
  // therefore degrades to a warn-and-skip; an explicitly configured
  // KOOKR_GROK_BIN that is unreachable stays fail-loud, matching
  // runAdapterPreflights' env-misconfig policy. New launches can be halted
  // operationally via the KOOKR_GROK_BUILD_DISABLE_NEW_LAUNCHES kill switch,
  // and build qualification against the reviewed compatibility manifest is
  // advisory supervision status inside the adapter.
  const grokEnv = deps.grokEnv ?? process.env;
  const grokBuildAdapter = new GrokBuildAdapter(deps.terminalBackend, deps.taskStore, {
    terminalInputWriter,
    hooksDir: deps.hooksDir,
    serverPort: deps.serverPort,
    agentBin: deps.grokBin,
    bypassAllPermissions: deps.bypassAllPermissions,
    env: grokEnv,
    probeExec: deps.grokProbeExec,
    installedStateOverride: deps.grokInstalledState,
  });
  await admitOptionalAdapter(grokBuildAdapter, {
    unavailableWarning: (reason) =>
      `[startup] warning: grok binary not found on PATH (${reason}); ` +
      `grok-build is not registered — it stays out of the agent picker and round-robin.`,
  });

  // Antigravity CLI (`agy`) adapter. Registered by default when its binary
  // preflight passes — identical policy to codex-cli and grok-build: missing
  // default PATH binary degrades to warn-and-skip, while an explicitly
  // configured KOOKR_AGY_BIN that is unreachable fails loud.
  // Under Vitest, unless a test explicitly supplies `agyProbeExec` or `agyBin`,
  // keep registration hermetic so unrelated server tests never spawn dozens of
  // parallel copies of the ~345 MB host `agy` binary.
  const effectiveAgyProbeExec: ProbeExecRunner | undefined = deps.agyProbeExec
    ?? (process.env.VITEST && !deps.agyBin
      ? async () => {
          throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
        }
      : undefined);
  const agyCliAdapter = new AgyCliAdapter(deps.terminalBackend, deps.taskStore, {
    terminalInputWriter,
    hooksDir: deps.hooksDir,
    serverPort: deps.serverPort,
    agentBin: deps.agyBin,
    bypassAllPermissions: deps.bypassAllPermissions,
    env: deps.agyEnv ?? process.env,
    resolveDefaultEffort: () => deps.getAgentEffort?.()['agy-cli'],
    probeExec: effectiveAgyProbeExec,
    // The Kookr server tracks agy-cli parent + subagent transcripts live inside
    // TokenTracker; disable the adapter's parent-only Stop/stop() rescan so it
    // never overwrites aggregated parent+child totals.
    externalTokenTracking: true,
  });
  await admitOptionalAdapter(agyCliAdapter, {
    unavailableWarning: (reason) =>
      `[startup] warning: agy binary unavailable (${reason}); ` +
      `agy-cli is not registered — it stays out of the agent picker and round-robin.`,
  });

  // opencode adapter (RFC rfc-opencode-agent-integration). Opt-in: nothing is
  // constructed or probed unless KOOKR_OPENCODE_ENABLED=1, so default Kookr
  // behaviour is unchanged. When enabled it is registered only if the pinned
  // opencode build is present. Unlike codex/grok, an unreachable
  // KOOKR_OPENCODE_BIN or a version mismatch is warn-and-skip, never fatal: the
  // agent must not stop the server from booting.
  const openCodeEnv = deps.opencodeEnv ?? process.env;
  let openCodeAdapter: OpenCodeAdapter | undefined;
  let openCodeContainers: OpenCodeContainerRuntime | undefined;
  if (isOpenCodeEnabled(openCodeEnv)) {
    openCodeAdapter = new OpenCodeAdapter(deps.terminalBackend, deps.taskStore, {
      terminalInputWriter,
      hooksDir: deps.hooksDir,
      serverPort: deps.serverPort,
      agentBin: deps.opencodeBin,
      env: openCodeEnv,
      probeExec: deps.opencodeProbeExec,
      // One-time config seed (boot 10-17 s -> ~2 s); KOOKR_OPENCODE_SEED=0 opts out.
      seed: openCodeEnv.KOOKR_OPENCODE_SEED?.trim() !== '0',
    });
    const ocAdapter = openCodeAdapter;
    await admitOptionalAdapter(ocAdapter, {
      envMisconfigIsFatal: false,
      register: async () => {
        // Container mode (RFC #3541): one routing adapter under `opencode` picks TUI or container per task.
        openCodeContainers = await createOpenCodeContainerRuntime({
          taskStore: deps.taskStore, backend: deps.terminalBackend, env: openCodeEnv, hooksDir: deps.hooksDir,
          warn: (m) => preflightLogger.warn(m),
        });
        adapterRegistry.register(
          openCodeContainers ? new OpenCodeRoutingAdapter(ocAdapter, openCodeContainers.adapter, deps.taskStore) : ocAdapter,
        );
      },
      unavailableWarning: (reason) =>
        `[startup] warning: opencode unavailable (${reason}); ` +
        `opencode is not registered — it stays out of the agent picker and round-robin.`,
    });
  } else {
    console.debug(`[startup] opencode agent disabled (set ${OPENCODE_ENABLED_ENV}=1 to enable)`);
  }

  const adapter = new RoutingAgentAdapter(deps.taskStore, adapterRegistry, (tmuxName) =>
    operatorDraftRegistry.clear(tmuxName));

  const agentPreflight = await runAdapterPreflights(adapterRegistry, {
    onFatal: deps.preflightOnFatal ?? ((): never => process.exit(1)),
    logger: deps.preflightLogger,
    preflightCache,
  });

  // Verify a bare `kookr` resolves on the agent PATH (issue #786). Warn-and-
  // continue, not fatal: completion signalling is advisory (the agent never
  // fails its task over it), and a Claude-only deployment with a stripped bin/
  // should still boot. But surface it loudly here so the break is diagnosed at
  // startup rather than at an agent's final `kookr signal completion-ready`.
  const logger = deps.preflightLogger ?? console;
  const launcherPreflight = await runAgentLauncherPreflight();
  if (launcherPreflight.status === 'ok') {
    logger.log(`[startup] agent-launcher: \`kookr\` resolves on agent PATH via ${launcherPreflight.launcherDir}`);
  } else {
    logger.warn(
      `[startup] agent-launcher: ${launcherPreflight.reason}. ` +
        'Agents may hit exit 127 on `kookr signal completion-ready` until this is fixed.',
    );
  }

  // Hermes fleet integration opt-in (jeanibarz/hermes-fleet#15). Identity-only in Tranche 1: the
  // `hermes-fleet` AgentType exists for ledger/verdict interop, but Kookr
  // registers no launch adapter for it (Hermes is a batch loop). Log the opt-in
  // so the operator can confirm the lever is live; the ledger-observation bridge
  // this gates lands in a follow-up slice.
  const hermesFleetOptIn = deps.hermesFleetOptIn ?? false;
  if (hermesFleetOptIn) {
    logger.log(
      '[startup] hermes-fleet: opt-in ENABLED (KOOKR_HERMES_FLEET). AgentType identity ' +
        'active for activity-ledger / review-verdict interop; no launch adapter registered (jeanibarz/hermes-fleet#15).',
    );
  }

  return {
    claudeCodeAdapter,
    codexCliAdapter,
    grokBuildAdapter,
    agyCliAdapter,
    openCodeAdapter,
    // Getter so late-registered opencode container runtimes created by a
    // subsequent preflight re-probe are visible to callers (issue #4568).
    get openCodeContainers() {
      return openCodeContainers;
    },
    adapterRegistry,
    adapter,
    agentPreflight,
    agentAvailability,
    hermesFleetOptIn,
  };
}
