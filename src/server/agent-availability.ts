import type { PreflightResult } from '../adapters/agent-adapter.js';
import {
  resolveExecutableOnPath,
  type ProbeFailureCause,
} from '../adapters/probe-agent-binary.js';
import type { AgentType } from '../core/agent-types.js';

/**
 * Keeps an agent that failed its startup preflight recoverable without a
 * server restart.
 *
 * At boot, `createAgentRuntime` probes each optional agent binary once and
 * registers the adapter only when the probe passes. Before this service a
 * failed probe was final for the whole server lifetime: on a loaded host
 * `agy --version` can take longer than its 15 s budget, and Antigravity then
 * stayed out of the picker, the CLI and the round-robin until a restart.
 *
 * Now a failed agent is handed here. The service re-probes it in the
 * background (and on demand when a launch pins it) and runs the agent's
 * registration callback as soon as a probe passes. A binary that is not on
 * PATH at all is watched with filesystem checks only, so a missing ~345 MB
 * binary is never spawned in a loop.
 */

/** Operator-facing availability of one optional agent, served on `/api/health`. */
export interface AgentAvailabilityEntry {
  agentType: AgentType;
  status: 'available' | 'unavailable';
  /** Binary that is probed (command name or path). */
  binary: string;
  /** Why the agent is unavailable (last failed probe). Unset when available. */
  reason?: string;
  /**
   * Failure class of the last probe. `refused` covers adapter policy checks
   * (version pin, missing helper) that carry no spawn-level cause.
   */
  cause?: ProbeFailureCause | 'refused';
  /** ISO time the agent became unavailable (the failed startup probe). */
  unavailableSince?: string;
  /** ISO time of the last check (filesystem check or probe). */
  lastCheckedAt?: string;
  /** ISO time of the next scheduled background check. */
  nextCheckAt?: string;
  /** How many times the binary was spawned to re-probe it after startup. */
  reprobeCount: number;
  /** Version reported by the passing probe. */
  version?: string;
  /** ISO time a re-probe succeeded and the agent was registered after startup. */
  recoveredAt?: string;
}

/** One agent whose startup preflight failed and that waits for a passing re-probe. */
export interface DeferredAgent {
  agentType: AgentType;
  /** Binary to look up on PATH before spawning a probe. */
  binary: string;
  /** Re-run the adapter preflight (`adapter.preflight({ retry: true })`). */
  probe: () => Promise<PreflightResult>;
  /** Register the adapter. Called once, with the passing probe result. */
  register: (result: Extract<PreflightResult, { kind: 'ok' }>) => void | Promise<void>;
}

export interface AgentAvailabilityLogger {
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

export interface AgentAvailabilityServiceOptions {
  logger?: AgentAvailabilityLogger;
  /**
   * Delays between background re-probes of a binary that is on PATH but
   * failed its probe. The last value repeats.
   */
  retryDelaysMs?: readonly number[];
  /** Interval of the spawn-free PATH check for a binary that is not installed. */
  missingBinaryPollMs?: number;
  /**
   * An on-demand check (a launch pinned to the agent) reuses the last result
   * when it is younger than this, so a burst of launches spawns at most one probe.
   */
  onDemandMinIntervalMs?: number;
  /**
   * Longest time an on-demand check makes its caller wait. A re-probe of a
   * slow binary can take tens of seconds; the launch request returns before
   * the CLI's own 10 s POST timeout and the check finishes in the background
   * (registering the agent if it passes).
   */
  onDemandMaxWaitMs?: number;
  /** PATH lookup seam; defaults to a filesystem-only lookup on the server process PATH. */
  resolveOnPath?: (binary: string) => Promise<string | null>;
  now?: () => number;
}

/** Background re-probe backoff: 15 s, 30 s, 1 min, 2 min, 5 min, then every 10 min. */
export const DEFAULT_AGENT_REPROBE_DELAYS_MS: readonly number[] = [
  15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
];
export const DEFAULT_MISSING_BINARY_POLL_MS = 60_000;
export const DEFAULT_ON_DEMAND_MIN_INTERVAL_MS = 5_000;
/** Below `kookr spawn`'s 10 s POST timeout, so the CLI always gets the 503 with its reason. */
export const DEFAULT_ON_DEMAND_MAX_WAIT_MS = 6_000;

interface DeferredState {
  agent: DeferredAgent;
  entry: AgentAvailabilityEntry;
  consecutiveFailures: number;
  lastCheckedAtMs?: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
}

export class AgentAvailabilityService {
  private readonly entries = new Map<AgentType, AgentAvailabilityEntry>();
  private readonly deferred = new Map<AgentType, DeferredState>();
  private readonly listeners: Array<(entry: AgentAvailabilityEntry) => void> = [];
  private readonly logger: AgentAvailabilityLogger;
  private readonly retryDelaysMs: readonly number[];
  private readonly missingBinaryPollMs: number;
  private readonly onDemandMinIntervalMs: number;
  private readonly onDemandMaxWaitMs: number;
  private readonly resolveOnPath: (binary: string) => Promise<string | null>;
  private readonly now: () => number;
  private stopped = false;

  constructor(options: AgentAvailabilityServiceOptions = {}) {
    this.logger = options.logger ?? console;
    this.retryDelaysMs = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_AGENT_REPROBE_DELAYS_MS;
    this.missingBinaryPollMs = options.missingBinaryPollMs ?? DEFAULT_MISSING_BINARY_POLL_MS;
    this.onDemandMinIntervalMs = options.onDemandMinIntervalMs ?? DEFAULT_ON_DEMAND_MIN_INTERVAL_MS;
    this.onDemandMaxWaitMs = options.onDemandMaxWaitMs ?? DEFAULT_ON_DEMAND_MAX_WAIT_MS;
    this.resolveOnPath = options.resolveOnPath ?? ((binary) => resolveExecutableOnPath(binary, process.env));
    this.now = options.now ?? Date.now;
  }

  /** Record an agent whose startup preflight passed. */
  markAvailable(agentType: AgentType, binary: string, result: Extract<PreflightResult, { kind: 'ok' }>): void {
    this.entries.set(agentType, {
      agentType,
      status: 'available',
      binary,
      version: result.version,
      reprobeCount: 0,
    });
  }

  /**
   * Record an agent whose startup preflight failed, and start watching it.
   * The first background check runs after the first retry delay (or the
   * missing-binary poll interval when the binary is not on PATH).
   */
  defer(agent: DeferredAgent, failure: Extract<PreflightResult, { kind: 'absent' }>): void {
    if (this.stopped) return;
    const nowMs = this.now();
    const entry: AgentAvailabilityEntry = {
      agentType: agent.agentType,
      status: 'unavailable',
      binary: agent.binary,
      reason: failure.reason,
      cause: failure.cause ?? 'refused',
      unavailableSince: new Date(nowMs).toISOString(),
      lastCheckedAt: new Date(nowMs).toISOString(),
      reprobeCount: 0,
    };
    this.entries.set(agent.agentType, entry);
    const state: DeferredState = { agent, entry, consecutiveFailures: 1, lastCheckedAtMs: nowMs };
    this.deferred.set(agent.agentType, state);
    const delayMs = isMissingCause(failure.cause) ? this.missingBinaryPollMs : this.retryDelayFor(state);
    this.schedule(state, delayMs);
    this.logger.warn(
      `[agent-availability] ${agent.agentType} unavailable (${failure.reason}); ` +
        `re-checking in ${Math.round(delayMs / 1000)}s and registering it as soon as it responds.`,
    );
  }

  /**
   * Called before launching an agent that is not registered. Checks the agent
   * now (joining a check already in flight) unless the last check is very
   * recent, and returns its availability. Waits at most `onDemandMaxWaitMs`:
   * a slower check keeps running in the background and registers the agent
   * if it passes, while the caller gets the current (unavailable) entry.
   * Returns `undefined` for an agent this service does not track.
   */
  async ensureAvailable(agentType: AgentType): Promise<AgentAvailabilityEntry | undefined> {
    const state = this.deferred.get(agentType);
    if (!state) return this.entries.get(agentType);
    let check = state.inFlight;
    if (
      !check
      && (state.lastCheckedAtMs === undefined || this.now() - state.lastCheckedAtMs >= this.onDemandMinIntervalMs)
    ) {
      check = this.check(state);
    }
    if (check) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waitLimit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.onDemandMaxWaitMs);
        timer.unref?.();
      });
      try {
        await Promise.race([check, waitLimit]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const entry = this.entries.get(agentType);
    return entry ? { ...entry } : undefined;
  }

  /** Availability of every optional agent probed at startup. */
  snapshot(): AgentAvailabilityEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  /** Subscribe to an agent becoming available after startup. */
  onAvailable(listener: (entry: AgentAvailabilityEntry) => void): void {
    this.listeners.push(listener);
  }

  /** Cancel every scheduled re-probe (server shutdown). */
  stop(): void {
    this.stopped = true;
    for (const state of this.deferred.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
      state.entry.nextCheckAt = undefined;
    }
  }

  private retryDelayFor(state: DeferredState): number {
    const index = Math.min(Math.max(state.consecutiveFailures - 1, 0), this.retryDelaysMs.length - 1);
    return this.retryDelaysMs[index]!;
  }

  private schedule(state: DeferredState, delayMs: number): void {
    if (this.stopped) return;
    if (state.timer) clearTimeout(state.timer);
    state.entry.nextCheckAt = new Date(this.now() + delayMs).toISOString();
    const timer = setTimeout(() => {
      state.timer = undefined;
      if (!state.inFlight) void this.check(state);
    }, delayMs);
    timer.unref?.();
    state.timer = timer;
  }

  private check(state: DeferredState): Promise<void> {
    if (state.inFlight) return state.inFlight;
    const run = this.runCheck(state).finally(() => {
      state.inFlight = undefined;
    });
    state.inFlight = run;
    return run;
  }

  private async runCheck(state: DeferredState): Promise<void> {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    const { agent, entry } = state;
    entry.nextCheckAt = undefined; // set again when the next check is scheduled
    let onPath: string | null;
    try {
      onPath = await this.resolveOnPath(agent.binary);
    } catch {
      onPath = null;
    }
    if (onPath === null) {
      // Not installed (or not executable): watch the filesystem, never spawn.
      this.recordFailure(state, {
        reason: `binary "${agent.binary}" not found on PATH or not executable`,
        cause: 'not-found',
      });
      this.schedule(state, this.missingBinaryPollMs);
      return;
    }

    entry.reprobeCount += 1;
    let result: PreflightResult;
    try {
      result = await agent.probe();
    } catch (err) {
      result = {
        kind: 'absent',
        reason: `preflight() threw: ${err instanceof Error ? err.message : String(err)}`,
        configuredVia: 'default',
        envVarName: '',
        cause: 'failed',
      };
    }
    if (this.stopped) return;

    if (result.kind === 'ok') {
      try {
        await agent.register(result);
      } catch (err) {
        this.recordFailure(state, {
          reason: `registration failed: ${err instanceof Error ? err.message : String(err)}`,
          cause: 'failed',
        });
        this.schedule(state, this.retryDelayFor(state));
        return;
      }
      this.deferred.delete(agent.agentType);
      if (this.stopped) return;
      const nowIso = new Date(this.now()).toISOString();
      const recovered: AgentAvailabilityEntry = {
        agentType: agent.agentType,
        status: 'available',
        binary: agent.binary,
        version: result.version,
        reprobeCount: entry.reprobeCount,
        ...(entry.unavailableSince ? { unavailableSince: entry.unavailableSince } : {}),
        lastCheckedAt: nowIso,
        recoveredAt: nowIso,
      };
      this.entries.set(agent.agentType, recovered);
      this.logger.log(
        `[agent-availability] ${agent.agentType} is now available (binary=${result.resolvedPath} ` +
          `version=${result.version}) after ${entry.reprobeCount} re-probe(s); registered without a restart.`,
      );
      for (const listener of this.listeners) {
        try {
          listener({ ...recovered });
        } catch (err) {
          this.logger.warn(`[agent-availability] onAvailable listener failed: ${String(err)}`);
        }
      }
      return;
    }

    this.recordFailure(state, { reason: result.reason, cause: result.cause ?? 'refused' });
    this.schedule(
      state,
      isMissingCause(result.cause) ? this.missingBinaryPollMs : this.retryDelayFor(state),
    );
  }

  private recordFailure(
    state: DeferredState,
    failure: { reason: string; cause: AgentAvailabilityEntry['cause'] },
  ): void {
    const nowMs = this.now();
    state.consecutiveFailures += 1;
    state.lastCheckedAtMs = nowMs;
    state.entry.reason = failure.reason;
    state.entry.cause = failure.cause;
    state.entry.lastCheckedAt = new Date(nowMs).toISOString();
  }
}

function isMissingCause(cause: ProbeFailureCause | undefined): boolean {
  return cause === 'not-found' || cause === 'not-executable';
}
