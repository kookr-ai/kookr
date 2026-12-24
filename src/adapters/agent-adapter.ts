import type { AgentEvent, EventMeta, EventOrigin, InjectHookEventResult } from '../core/types.js';
import type { AgentType } from '../core/agent-types.js';
import type { LaunchPhase } from '../core/launch-phase-timings.js';
import type { AgentInteractionPort } from '../core/ports/agent-interaction-port.js';
import type { InstalledBinaryIdentity, ProbeFailureCause, ProbePath } from './probe-agent-binary.js';
import type { ResolvedLoadout } from '../shared/contracts/plugins.js';

/**
 * Handler signature for adapter hook events. The optional third argument is
 * the Kookr-side {@link EventMeta} envelope carrying parentage classification
 * relative to the Kookr terminal session. Existing 2-arg subscribers still
 * type-check (TS function parameter contravariance). New code that needs to
 * route based on parent/child should accept the third argument.
 */
export type AdapterEventHandler = (
  tmuxName: string,
  event: AgentEvent,
  meta: EventMeta,
) => void;

/**
 * Common interface for all agent adapters (Claude Code, Codex CLI, etc.).
 * Each adapter handles launching, terminal interaction, hook parsing, and
 * event normalization for a specific agent type.
 */
/**
 * Hint passed to {@link AgentAdapter.launch} requesting resume of a prior
 * conversation rather than a fresh launch from `prompt`. Adapters that
 * support resume (currently Claude Code only) consult this; adapters that
 * don't (Codex CLI today) fall back to fresh launch and may log a warning.
 *
 * Constructed by crash-recovery from a dead session's persisted
 * `claudeSessionId` and `transcriptPath`. See `rfc-crash-recovery-resume.md`.
 */
export interface ResumeContext {
  /** Agent-native session id from a prior session (e.g., Claude Code session UUID). */
  sessionId: string;
  /** Absolute path to the transcript file, if known. Adapters MAY use this for
   *  pre-flight (e.g., file exists). Optional — when missing, adapters that
   *  support resume rely on the agent CLI to validate the sessionId. */
  transcriptPath?: string;
  /**
   * First message typed into the resumed conversation. A resumed agent gets no
   * prompt of its own, so without this it sits idle at the composer. It also
   * tells the agent what the interruption destroyed (background shells,
   * timers, locks) and where its work lives. The Claude Code and opencode
   * adapters deliver it, sending {@link DEFAULT_RESUME_CONTINUATION_MESSAGE}
   * when this is absent.
   */
  continuationMessage?: string;
}

/** Continuation sent to a resumed conversation when the caller supplied none. */
export const DEFAULT_RESUME_CONTINUATION_MESSAGE =
  '[Kookr] This conversation was resumed in a new process: the previous one ended (a host restart, a ' +
  'crash, or the task was stopped and then reopened). Background shells, monitors, timers and subprocesses ' +
  'from before are gone, and locks held by dead processes are stale. Re-check the real state (working ' +
  'directory, git status, PRs, running jobs) instead of trusting your last messages, then continue the ' +
  'task where you left off.';

/**
 * Per-launch options that don't fit the resume concept. Currently carries the
 * sandbox profile flag for reflect-task spawns (write-allowlist + memory gate).
 * Adapters that don't recognize a profile MUST ignore it (Codex CLI today).
 *
 * Kept as a flag — not a `Partial<HookSettings>` — so the on-disk settings
 * shape stays private to the Claude Code adapter.
 */
export interface AdapterLaunchOptions {
  /** When set, the adapter applies a stricter sandbox: write-allowlist, memory frontmatter gate, no destructive bash. */
  sandboxProfile?: 'reflect';
  /** Preallocated terminal session id. Ralph loops use this to publish ownership before spawning. */
  tmuxName?: string;
  /**
   * Per-call override of the adapter's constructor-time `bypassAllPermissions`
   * default. When set, this value wins over instance state for THIS launch
   * only.
   */
  bypassPermissions?: boolean;
  /**
   * Generic env-variable extension point. Each adapter MUST merge these into
   * the spawned process's environment. Used by Ralph stall handling to inject
   * `RALPH_VERDICT_FILE`, but kept generic to avoid leaking caller-specific
   * concerns into the adapter interface. See rfc-ralph-loop-stall-handling.md §8.
   */
  extraEnv?: Record<string, string>;
  /**
   * Per-task reasoning-effort override (#681). When set, the adapter translates
   * it to the agent CLI's effort lever (claude-code: `--effort <level>`;
   * codex-cli: `-c model_reasoning_effort="<level>"`). When undefined, the
   * adapter falls back to its constructor-time per-agent-type default; when
   * *that* is also undefined no effort override is passed. Adapters may still
   * select an explicit default model.
   *
   * Carries only the resolved per-task override. The per-agent-type default is
   * resolved *inside* the adapter (see each adapter's `resolveDefaultEffort`)
   * so it applies uniformly across every launch path — fresh launch, queued
   * promotion, crash-recovery resume, and Ralph relaunch — without each call
   * site having to thread it. Resolution order is therefore: this override →
   * adapter's per-agent default → unset.
   */
  effort?: string;
  /**
   * Per-task model pin (#1518). When set, the adapter passes it to the agent
   * CLI (claude-code: `--model <id>`). When undefined, the CLI / env default
   * applies. Only the explicit pin is carried here — there is no Kookr global
   * per-agent model default for claude-code today (codex/grok keep their env
   * defaults). Resolution order: this override → unset (CLI default).
   */
  model?: string;
  /**
   * opencode worker profile id (`plugin/opencode-profiles/<id>.md`). Only the opencode adapter
   * reads it; other adapters ignore it. Falls back to `task.metadata.opencodeProfile`.
   */
  profile?: string;
  /** opencode: issue number for the deliverable gate; falls back to `task.metadata.opencodeIssue`. */
  issue?: number;
  /**
   * Per-phase launch instrumentation callback (issue #1589). The launch service
   * injects this so the adapter can mark the boundaries that live INSIDE
   * `launch()` — `session-create` (context build + `createSession`),
   * `agent-boot` (readiness wait + prompt delivery), and `ack` (prompt-submit
   * confirmed). Adapters call it at those points; the tracker records how long
   * each phase took and which one was in-flight if the launch is abandoned.
   * Optional and side-effect-free: a launch that never calls it still records
   * the launch-service-owned phases, and the callback never throws. Adapters
   * that don't instrument phases simply omit the calls.
   */
  onPhase?: (phase: LaunchPhase) => void;
  /**
   * Session-created notification (issue #2500). The adapter invokes this once,
   * with the terminal session id, immediately AFTER the dtach master / terminal
   * session has been created (`createSession` resolved) and BEFORE the
   * `agent-boot` wait — i.e. the earliest point a live master exists. The launch
   * service uses it to link and reap a master whose launch is then abandoned at
   * the top-level launch timeout: `addSession` (the normal ownership record)
   * only runs at `ack`, so a master that comes up during `session-create` but
   * never reaches `ack` would otherwise be left unowned (reaped only after 24h).
   * Optional and side-effect-free: a launch that never calls it behaves exactly
   * as before. The launch service's callback never throws back into the adapter.
   */
  onSessionCreated?: (sessionId: string) => void;
  /**
   * Cooperative cancellation for this launch (issue #2766). The launch-timeout
   * race aborts the signal when the configured ceiling expires. Adapters MUST
   * check it around `createSession` and prompt delivery, and MUST NOT call
   * `addSession` after it has fired — stop/cleanup the terminal instead.
   */
  signal?: AbortSignal;
  /**
   * Resolved plugin loadout to render into the spawned agent's per-session
   * `--settings` file (RFC Layer 2 / slice 2b). The launcher resolves this from
   * Kookr-owned desired state (fresh on a first spawn, REPLAYED verbatim from
   * the task record on resume) and the claude adapter RENDERS it into
   * `enabledPlugins`; other adapters ignore it. A typed Kookr object, not a
   * `Partial<HookSettings>`, so the on-disk settings shape stays private to the
   * claude adapter. Absent / empty / flag-off → settings byte-identical to today.
   */
  resolvedLoadout?: ResolvedLoadout;
  /**
   * Answerability callback (RFC Layer 2). The claude adapter invokes it once,
   * after writing the session settings, ONLY when a loadout actually rendered
   * into `enabledPlugins`, with a hash of the written file and its path. The
   * launcher records these on the task's loadout record on a first spawn. Never
   * throws back into the adapter.
   */
  onLoadoutApplied?: (applied: { settingsHash: string; settingsPath: string }) => void;
}

/**
 * Outcome of a startup binary preflight. See {@link AgentAdapter.preflight}.
 *
 * `configuredVia` distinguishes operator intent: `'env'` means the operator
 * explicitly set `KOOKR_AGENT_BIN` / `KOOKR_CODEX_BIN`; `'default'` means
 * the adapter fell back to the default command name on PATH.
 */
export type PreflightResult =
  | {
      kind: 'ok';
      resolvedPath: string;
      version: string;
      /**
       * Which probe flag produced the version (`--version` = authentic read,
       * `--help` = liveness fallback). Present for adapters that probe via
       * {@link probeAgentBinary}; absent for adapters that resolve identity
       * another way (Grok Build).
       */
      probePath?: ProbePath;
      /**
       * realpath of the executable actually launched, when the adapter resolves
       * it (Grok Build). Distinct from {@link resolvedPath}, which may be the
       * configured command / launcher symlink. Absent for adapters that only
       * probe `--version` (Claude Code, Codex CLI).
       */
      canonicalPath?: string;
      /** Exact advertised build id (e.g. Grok's `f00f96316d`), when captured. */
      buildId?: string;
      /** Full installed-binary identity (digest, size, ownership), when resolved. */
      identity?: InstalledBinaryIdentity;
    }
  | {
      kind: 'absent';
      reason: string;
      configuredVia: 'env' | 'default';
      envVarName: string;
      /**
       * Why the probe failed, when the adapter knows (spawn errors and
       * timeouts). Absent for policy refusals such as a version mismatch or a
       * missing sibling helper.
       */
      cause?: ProbeFailureCause;
    };

/** Options for {@link AgentAdapter.preflight}. */
export interface PreflightOptions {
  /**
   * A re-probe after a failed startup preflight. Adapters drop any memoized
   * probe result and may use wider timeouts (see `PREFLIGHT_RETRY_TIMEOUT_SCALE`).
   */
  retry?: boolean;
}

export interface AgentAdapter extends AgentInteractionPort {
  /** Unique identifier for this agent type (e.g., 'claude-code', 'codex-cli'). */
  readonly agentType: AgentType;

  /**
   * Names of the plugins this adapter force-loads with `--plugin-dir` (the
   * bundled toolkit). The launcher's installed filter passes loadout entries
   * for these through untouched. Optional: adapters without plugin loadouts
   * omit it.
   */
  dirLoadedPluginNamesForLaunch?(): Promise<readonly string[]>;

  /**
   * Launch an agent in a managed terminal session. Returns the terminal
   * session id (also used as the dtach socket filename and the WebSocket
   * attach route).
   *
   * When `resume` is provided AND the adapter supports resume AND the
   * preconditions are met (transcript file present), the launch will continue
   * the prior conversation on a forked branch (so the original transcript
   * is not mutated). Otherwise — including for adapters that do not yet
   * support resume — the launch is fresh with `prompt`, identical to today.
   */
  launch(
    taskId: string,
    prompt: string,
    cwd: string,
    resume?: ResumeContext,
    opts?: AdapterLaunchOptions,
  ): Promise<string>;

  /**
   * Probe the agent binary before the server accepts connections.
   * Optional — adapters that cannot meaningfully probe (routing wrappers,
   * fakes) omit this method. {@link runAdapterPreflights} skips them.
   */
  preflight?(options?: PreflightOptions): Promise<PreflightResult>;

  /** Stop an agent by killing its terminal session. */
  stop(tmuxName: string): Promise<void>;

  /** Capture the current terminal display. */
  captureDisplay(tmuxName: string): Promise<string>;

  /** Register handler for normalized AgentEvents from hook events.
   *  The third argument carries Kookr-side parentage classification; see
   *  {@link AdapterEventHandler}. */
  onEvent(handler: AdapterEventHandler): void;

  /** Register handler for metadata-only refreshes (e.g., git info updates). */
  onRefreshNeeded(handler: () => void): void;

  /** Inject a raw hook event line for parsing and dispatch. Returns an
   *  {@link InjectHookEventResult} describing what happened so HookIngestion
   *  can build the ledger envelope without re-parsing. Adapters MUST NOT
   *  throw on malformed payloads. The optional `sequence` lets callers thread
   *  a Kookr-side sequence number into the emitted EventMeta; when omitted,
   *  the adapter falls back to its own per-session counter. */
  injectHookEvent(
    tmuxName: string,
    rawJson: string,
    sequence?: number,
    options?: { origin?: EventOrigin },
  ): InjectHookEventResult;

  /**
   * Return the hook settings Kookr passed to --settings for a given session,
   * along with the on-disk path of the settings file. Adapters serve current
   * launches from memory and may fall back to the persisted settings file for
   * sessions restored after a server restart. Returns undefined if no settings
   * are known for this adapter/session.
   */
  getEffectiveHookSettings(tmuxName: string): EffectiveHookSettings | undefined;

  /**
   * Return only launch-scoped settings held in adapter memory. This is
   * optional so lightweight adapters and test doubles do not need to model
   * persistence; the routing adapter uses it to disambiguate concurrent
   * providers before TaskStore registration, when persisted settings paths
   * are shared.
   */
  getActiveHookSettings?(tmuxName: string): EffectiveHookSettings | undefined;
}

export interface EffectiveHookSettings {
  content: unknown;
  agentType: AgentType;
  settingsPath: string;
}

/**
 * Registry that maps agent type strings to adapter instances.
 * Used by the server to resolve which adapter handles a given task.
 */
export class AdapterRegistry {
  private adapters = new Map<AgentType, AgentAdapter>();
  private defaultType: AgentType | null = null;
  private registrationHandlers: Array<(adapter: AgentAdapter) => void> = [];

  /**
   * Calls `handler` for every adapter already registered, then for each one
   * registered later. An agent whose startup check failed is registered while
   * the server runs, so reading `getAll()` once would miss it.
   */
  onRegistered(handler: (adapter: AgentAdapter) => void): void {
    for (const adapter of this.adapters.values()) handler(adapter);
    this.registrationHandlers.push(handler);
  }

  /** Register an adapter. The first registered adapter becomes the default. */
  register(adapter: AgentAdapter): void {
    if (this.adapters.size === 0) {
      this.defaultType = adapter.agentType;
    }
    const isNew = this.adapters.get(adapter.agentType) !== adapter;
    this.adapters.set(adapter.agentType, adapter);
    if (isNew) for (const handler of this.registrationHandlers) handler(adapter);
  }

  /** Get an adapter by agent type. Throws if not found. */
  get(agentType: AgentType): AgentAdapter {
    const adapter = this.adapters.get(agentType);
    if (!adapter) throw new Error(`Unknown agent type: ${agentType}`);
    return adapter;
  }

  /** Get all registered adapters. */
  getAll(): AgentAdapter[] {
    return [...this.adapters.values()];
  }

  /** Get the default adapter (first registered). Throws if none registered. */
  getDefault(): AgentAdapter {
    if (!this.defaultType) throw new Error('No adapters registered');
    return this.get(this.defaultType);
  }

  /** Get the default adapter type (first registered). Throws if none registered. */
  getDefaultType(): AgentType {
    if (!this.defaultType) throw new Error('No adapters registered');
    return this.defaultType;
  }

  /** Get all registered agent type strings. */
  getTypes(): AgentType[] {
    return [...this.adapters.keys()];
  }
}
