/**
 * Antigravity CLI (`agy`) agent adapter.
 *
 * Coordinator over focused pure helpers (`agy-hook-decoder`,
 * `agy-transcript-scanner`, `agy-launch-args`, `agy-readiness`,
 * `agy-session-composer`) following the same architecture as
 * `GrokBuildAdapter` and `OpenCodeAdapter` — no `ClaudeCodeAdapter`
 * subclassing.
 *
 * Per-session isolation:
 * - Monitoring hooks, bridged stop-nudge, unattended `ask_question` deny,
 *   staged `kookr-toolkit` (skills, hooks, translated agents), and optional
 *   workspace `.claude/{skills,agents}` compat are composed into an ephemeral
 *   directory (`<tmpdir>/~kookr-agy-<session>-*`) attached via `--add-dir`.
 * - Ephemeral `--settings <sessionDir>/settings.json` sets
 *   `altScreenMode: "never"` and translated permission allowlist rules.
 * - Neither the workspace checkout nor `~/.gemini/config/` is mutated.
 */
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SendInputOptions } from '../core/ports/agent-interaction-port.js';
import {
  asTerminalInputWriterPort,
  type TerminalInputWriterPort,
} from '../core/ports/terminal-input-writer-port.js';
import type { TaskStore } from '../core/tasks.js';
import type {
  AgentEvent,
  EventMeta,
  EventOrigin,
  EventParentage,
  InjectHookEventResult,
} from '../core/types.js';
import type {
  AdapterEventHandler,
  AdapterLaunchOptions,
  AgentAdapter,
  EffectiveHookSettings,
  PreflightOptions,
  PreflightResult,
  ResumeContext,
} from './agent-adapter.js';
import { DEFAULT_RESUME_CONTINUATION_MESSAGE } from './agent-adapter.js';
import { PREFLIGHT_RETRY_TIMEOUT_SCALE, probeAgentBinary, type ProbeExecRunner } from './probe-agent-binary.js';
import { HookParseError } from '../core/hook-parser.js';
import {
  childSessionStorageKey,
  classifyHookParentage,
  createSessionRuntimeIdentity,
  recordSessionStart,
  toCanonicalChildKey,
  type SessionRuntimeIdentity,
} from '../core/hook-parentage.js';
import {
  resolveAgyHookBridgePath,
  resolveHookWriterPath,
  resolveStopNudgePath,
} from '../core/hook-writer-paths.js';
import { resolvePluginDir } from '../core/plugin-paths.js';
import { withTimeout } from '../core/with-timeout.js';
import { isValidEffortForAgent, isValidModelForAgent } from '../shared/contracts/agent-types.js';
import { normalizePaneForActivity } from '../shared/pane-semantics.js';
import {
  buildAgentLaunchContext,
  DEFAULT_PROMPT_SUBMIT_DELAY_MS,
  deliverInitialPromptToSession,
  isBracketedPasteModeEnabled,
  resolveBracketedPasteSubmit,
  toPromptDeliveryHealth,
  type InitialPromptDeliveryResult,
} from './agent-launch-context.js';
import { writeComposerInput } from './composer-input.js';
import { getGitInfo, isGitBranchCommand } from './git-info.js';
import { translateKeystroke } from './keystroke.js';
import { LaunchAbortedError, raceAgainstLaunchAbort, throwIfLaunchAborted } from './launch-abort.js';
import type { TerminalBackend } from './terminal-backend.js';
import { extractAgyHookHeader, parseAgyHookEvent, type RawAgyHookHeader } from './agy-hook-decoder.js';
import {
  mapAgyUsageToTokenUsage,
  readAgyTranscriptStepType,
  readAgyTranscriptUsage,
  readLastAgyAssistantMessage,
} from './agy-transcript-scanner.js';
import {
  AGY_AGENT_BIN_ENV,
  buildAgyLaunchArgs,
  resolveAgyLaunchModelAndEffort,
} from './agy-launch-args.js';
import {
  detectAgyBlockingStartupUI,
  dismissAgyWorkspaceTrustDialog,
  formatAgyPaneExcerpt,
  isAgyBusyOrResponding,
  isAgyComposerReady,
  isAgyWorkspaceTrustBlocking,
} from './agy-readiness.js';
import {
  composeAgySession,
  type AgyHooksConfig,
  type AgySessionFs,
} from './agy-session-composer.js';

const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Default budget waiting for Antigravity's interactive composer chrome
 * (`? for shortcuts` / `shift+tab to cycle`) before pasting the initial prompt.
 * `agy` is a ~345 MB self-contained binary that also opens its SQLite trajectory
 * store and completes OAuth before painting the composer; under cold page-cache
 * or heavy host I/O contention, boot can take 40–50 s (versus ~1–15 s warm).
 * Waiting up to 90 s adds zero delay to warm launches (polling exits on the
 * first 100 ms tick that sees the composer) while fitting well inside Kookr's
 * 180 s top-level `launchTimeoutSeconds` ceiling.
 */
export const AGY_READY_TIMEOUT_MS = 90_000;
const DEFAULT_READY_POLL_MS = 100;
const DEFAULT_AGY_PROMPT_SUBMIT_CONFIRM_TIMEOUT_MS = 15_000;
const DEFAULT_AGY_PROMPT_SUBMIT_RETRIES = 1;
const TRUST_DISMISS_SETTLE_MS = 300;
/**
 * `agy` is a ~345 MB self-contained binary: even warm on an idle host,
 * `agy --version` takes ~2.3 s and `agy --help` takes ~3.9 s, so the generic
 * 5 s / 2 s probe defaults time out on cold server startup and silently drop
 * `agy-cli` from the adapter registry. Missing binaries still fail immediately
 * with ENOENT, so wider probe budgets add zero delay when `agy` is absent.
 */
export const AGY_VERSION_PROBE_TIMEOUT_MS = 15_000;
export const AGY_HELP_PROBE_TIMEOUT_MS = 10_000;
export const AGY_STOP_LAST_MESSAGE_MAX_CHARS = 2_000;

/** Thrown when an Antigravity launch cannot proceed (e.g., blocking auth screen). */
export class AgyLaunchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgyLaunchRefusedError';
  }
}

export interface AgyCliAdapterOptions {
  terminalInputWriter?: TerminalInputWriterPort;
  /** Directory for durable per-session JSONL hook files. */
  hooksDir?: string;
  /** Server port for HTTP push hook fan-out. */
  serverPort?: number;
  /** Binary path or command name for Antigravity CLI. Defaults to `agy`. */
  agentBin?: string;
  /** Opt-in: pass `--dangerously-skip-permissions`. Defaults to false. */
  bypassAllPermissions?: boolean;
  /**
   * Absolute path to the `kookr-toolkit` plugin directory. Resolution order:
   * explicit option > `KOOKR_PLUGIN_DIR` env > auto-resolved `<repo>/plugin`.
   * Empty string disables toolkit injection.
   */
  pluginDir?: string;
  /** Root under which ephemeral per-session `--add-dir` trees are created. Defaults to `os.tmpdir()`. */
  sessionRoot?: string;
  /** Env source for `KOOKR_AGY_MODEL` resolution. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Live getter for configured per-agent-type effort default (`agentEffort['agy-cli']`). */
  resolveDefaultEffort?: () => string | undefined;
  /** Test seam for binary preflight probing. */
  probeExec?: ProbeExecRunner;
  /** Test seam for ephemeral session directory composition. */
  sessionFs?: Partial<AgySessionFs>;
  /** Whether to submit the initial prompt via bracketed paste. Defaults to env/true. */
  promptBracketedPaste?: boolean;
  promptReadyTimeoutMs?: number;
  promptReadyPollMs?: number;
  promptSubmitConfirmTimeoutMs?: number;
  promptSubmitRetries?: number;
  /**
   * When true, the caller owns live token metering (e.g. the Kookr server's
   * incremental `TokenTracker` covering both parent and subagent transcripts),
   * so this adapter skips its parent-only `Stop`/`stop()` transcript rescan
   * and never overwrites aggregated totals with parent-only counts.
   * Defaults to false so standalone adapter callers keep stop-time metering.
   */
  externalTokenTracking?: boolean;
}

export class AgyCliAdapter implements AgentAdapter {
  readonly agentType = 'agy-cli' as const;
  private eventHandlers: Array<AdapterEventHandler> = [];
  private refreshHandlers: Array<() => void> = [];
  private tmuxToTaskId = new Map<string, string>();
  private identities = new Map<string, SessionRuntimeIdentity>();
  private sequenceCounters = new Map<string, number>();
  private hookSettings = new Map<string, { config: AgyHooksConfig; path: string }>();
  private sessionDirs = new Map<string, string>();
  private transcriptPaths = new Map<string, string>();
  private lastDisplays = new Map<string, string>();
  private lastPreInvocationPrompts = new Map<
    string,
    Map<string, { hash: string; maxInitialNumSteps?: number }>
  >();
  private initialPromptSubmitResolvers = new Map<string, () => void>();

  private inputWriter: TerminalInputWriterPort;
  private hooksDir: string;
  private serverPort?: number;
  /** The binary the adapter probes and launches (command name or path). */
  readonly agentBin: string;
  private agentBinConfiguredVia: 'env' | 'default';
  private bypassAllPermissions: boolean;
  private pluginDir?: string;
  private sessionRoot: string;
  private env: NodeJS.ProcessEnv;
  private resolveDefaultEffort?: () => string | undefined;
  private probeExec?: ProbeExecRunner;
  private sessionFs?: Partial<AgySessionFs>;
  private promptBracketedPaste: boolean;
  private promptReadyTimeoutMs: number;
  private promptReadyPollMs: number;
  private promptSubmitConfirmTimeoutMs: number;
  private promptSubmitRetries: number;
  private externalTokenTracking: boolean;

  constructor(
    private backend: TerminalBackend,
    private taskStore: TaskStore,
    options?: AgyCliAdapterOptions,
  ) {
    this.inputWriter = options?.terminalInputWriter ?? asTerminalInputWriterPort(backend);
    this.hooksDir = options?.hooksDir ?? '~/.kookr/hooks';
    this.serverPort = options?.serverPort;
    this.agentBin = options?.agentBin ?? 'agy';
    this.agentBinConfiguredVia = options?.agentBin ? 'env' : 'default';
    this.bypassAllPermissions = options?.bypassAllPermissions ?? false;
    this.pluginDir = resolvePluginDir(options?.pluginDir);
    this.sessionRoot = options?.sessionRoot ?? tmpdir();
    this.env = options?.env ?? process.env;
    this.resolveDefaultEffort = options?.resolveDefaultEffort;
    this.probeExec = options?.probeExec;
    this.sessionFs = options?.sessionFs;
    this.promptBracketedPaste = resolveBracketedPasteSubmit(options?.promptBracketedPaste);
    this.promptReadyTimeoutMs = options?.promptReadyTimeoutMs ?? AGY_READY_TIMEOUT_MS;
    this.promptReadyPollMs = options?.promptReadyPollMs ?? DEFAULT_READY_POLL_MS;
    this.promptSubmitConfirmTimeoutMs =
      options?.promptSubmitConfirmTimeoutMs ?? DEFAULT_AGY_PROMPT_SUBMIT_CONFIRM_TIMEOUT_MS;
    this.promptSubmitRetries = options?.promptSubmitRetries ?? DEFAULT_AGY_PROMPT_SUBMIT_RETRIES;
    this.externalTokenTracking = options?.externalTokenTracking ?? false;
  }

  async preflight(options?: PreflightOptions): Promise<PreflightResult> {
    const scale = options?.retry ? PREFLIGHT_RETRY_TIMEOUT_SCALE : 1;
    const probe = await probeAgentBinary(this.agentBin, {
      exec: this.probeExec,
      versionTimeoutMs: AGY_VERSION_PROBE_TIMEOUT_MS * scale,
      timeoutMs: AGY_HELP_PROBE_TIMEOUT_MS * scale,
    });
    if (probe.kind === 'ok') return probe;
    return {
      kind: 'absent',
      reason: probe.reason,
      cause: probe.cause,
      configuredVia: this.agentBinConfiguredVia,
      envVarName: AGY_AGENT_BIN_ENV,
    };
  }

  async launch(
    taskId: string,
    prompt: string,
    cwd: string,
    resume?: ResumeContext,
    opts?: AdapterLaunchOptions,
  ): Promise<string> {
    const tmuxName = opts?.tmuxName ?? `kookr-${randomUUID().slice(0, 8)}`;
    this.tmuxToTaskId.set(tmuxName, taskId);

    opts?.onPhase?.('session-create');
    const launchContext = await buildAgentLaunchContext({
      taskStore: this.taskStore,
      taskId,
      cwd,
      serverPort: this.serverPort,
      sessionName: tmuxName,
      agentType: 'agy-cli',
    });

    const task = this.taskStore.getTask(taskId);
    const unattended = task?.unattended === true;

    // Leading `~` (ASCII 126) sorts AFTER `/tmp/<normal-name>` and paths under
    // `/home/...`, `/Users/...`, `/opt/...` so `agy`'s alphabetical
    // workspacePaths[0] stays on the user's real `cwd`. Note: paths starting
    // with `/u`..`/z` (e.g. `/var/...`, `/workspace/...`) still sort after
    // `/tmp/...` when `sessionRoot` is under `/tmp`.
    const sessionDir = await mkdtemp(join(this.sessionRoot, `~kookr-agy-${tmuxName}-`));
    this.sessionDirs.set(tmuxName, sessionDir);
    if (sessionDir < cwd) {
      console.warn(
        `[agy-cli-adapter] sessionDir "${sessionDir}" sorts lexicographically before cwd "${cwd}"; ` +
          'set sessionRoot or place workspaces under /home, /Users, or /opt to keep workspacePaths[0] on cwd',
      );
    }

    const hookFile = `${this.hooksDir}/${tmuxName}.jsonl`;
    let composed;
    try {
      composed = await composeAgySession({
        sessionDir,
        cwd,
        hooks: {
          tmuxName,
          hookFile,
          serverPort: this.serverPort,
          writerPath: resolveHookWriterPath(),
          stopNudgePath: resolveStopNudgePath(),
          hookBridgePath: resolveAgyHookBridgePath(),
          unattended,
        },
        permissionAllowlist: launchContext.permissionAllowlist,
        toolkitPluginDir: this.pluginDir,
        fs: this.sessionFs,
      });
    } catch (err) {
      await this.cleanupFailedLaunch(tmuxName);
      throw err;
    }

    this.hookSettings.set(tmuxName, {
      config: composed.hooksConfig,
      path: composed.hooksPath,
    });

    // Resolve resume eligibility.
    const useResume =
      Boolean(resume?.sessionId) &&
      (!resume?.transcriptPath || (await fileExists(resume.transcriptPath)));

    const bypassPermissions = opts?.bypassPermissions ?? this.bypassAllPermissions;

    // Resolve reasoning effort: per-task override > configured default > unset.
    let effort: string | undefined;
    const rawEffort = opts?.effort ?? this.resolveDefaultEffort?.();
    if (rawEffort) {
      if (isValidEffortForAgent(this.agentType, rawEffort)) {
        effort = rawEffort;
      } else {
        console.warn(
          `[agy-cli-adapter] ignoring invalid effort "${rawEffort}" for ${this.agentType}; ` +
            'valid: low, medium, high, xhigh, max',
        );
      }
    }

    // Resolve model pin + effort together: validated per-task pin > KOOKR_AGY_MODEL >
    // DEFAULT_AGY_MODEL (gemini-helium-xhigh), aligning any suffixed Helium model
    // with its effort level so `agy` never rejects mismatched --model / --effort flags.
    let requestedModel: string | undefined;
    if (opts?.model) {
      if (isValidModelForAgent(this.agentType, opts.model)) {
        requestedModel = opts.model;
      } else {
        console.warn(
          `[agy-cli-adapter] ignoring invalid model "${opts.model}" for ${this.agentType}`,
        );
      }
    }
    const { model, effort: launchEffort } = resolveAgyLaunchModelAndEffort(
      requestedModel,
      this.env,
      effort,
    );

    const args = buildAgyLaunchArgs({
      sessionDir,
      settingsPath: composed.settingsPath,
      bypassAllPermissions: bypassPermissions,
      model,
      effort: launchEffort,
      resumeSessionId: useResume ? resume!.sessionId : undefined,
    });

    const env: Record<string, string> = {
      ...launchContext.env,
      ...(opts?.extraEnv ?? {}),
    };

    const submitConfirmed = this.armInitialPromptSubmitSignal(tmuxName);

    try {
      throwIfLaunchAborted(opts?.signal);
      await this.backend.createSession({
        id: tmuxName,
        command: this.agentBin,
        args,
        cwd,
        env,
      });
    } catch (err) {
      await this.cleanupFailedLaunch(tmuxName);
      throw err;
    }
    try {
      opts?.onSessionCreated?.(tmuxName);
    } catch {
      /* onSessionCreated must never break launch */
    }
    if (opts?.signal?.aborted) {
      await this.cleanupFailedLaunch(tmuxName);
      throw new LaunchAbortedError(tmuxName);
    }

    opts?.onPhase?.('agent-boot');
    const promptToSend = useResume
      ? (resume?.continuationMessage ?? DEFAULT_RESUME_CONTINUATION_MESSAGE)
      : prompt;

    let deliveryResult: InitialPromptDeliveryResult | undefined;
    try {
      deliveryResult = await raceAgainstLaunchAbort(
        this.runAgentBootSequence(tmuxName, promptToSend, submitConfirmed, opts?.signal),
        opts?.signal,
        tmuxName,
      );
    } catch (err) {
      await this.cleanupFailedLaunch(tmuxName);
      throw err;
    } finally {
      this.initialPromptSubmitResolvers.delete(tmuxName);
    }

    if (opts?.signal?.aborted) {
      await this.cleanupFailedLaunch(tmuxName);
      throw new LaunchAbortedError(tmuxName);
    }

    opts?.onPhase?.('ack');
    // SessionStart may have arrived during agent-boot (before addSession ran)
    // and populated `this.identities`; carry its conversationId + transcriptPath
    // into the persisted SessionInfo so resume and transcript reads always find them.
    const observedIdentity = this.identities.get(tmuxName);
    this.taskStore.addSession(taskId, {
      tmuxSession: tmuxName,
      agentType: 'agy-cli',
      cwd,
      createdAt: new Date(),
      ...(observedIdentity?.parentSessionId ? { claudeSessionId: observedIdentity.parentSessionId } : {}),
      ...(observedIdentity?.parentTranscriptPath
        ? { transcriptPath: observedIdentity.parentTranscriptPath }
        : {}),
      ...(deliveryResult ? { promptDelivery: toPromptDeliveryHealth(deliveryResult) } : {}),
    });

    getGitInfo(cwd)
      .then((info) => {
        if (info) {
          this.taskStore.updateSessionGitInfo(taskId, tmuxName, info);
          for (const handler of this.refreshHandlers) handler();
        }
      })
      .catch(() => { /* graceful degradation */ });

    return tmuxName;
  }

  private async runAgentBootSequence(
    tmuxName: string,
    prompt: string,
    submitConfirmed: Promise<void>,
    signal?: AbortSignal,
  ): Promise<InitialPromptDeliveryResult | undefined> {
    let submitAcked = false;
    void submitConfirmed.then(() => {
      submitAcked = true;
    });

    const composerReady = await this.waitForReadyOrAbort(tmuxName, signal);
    if (!prompt.trim()) return undefined;

    const awaitSubmit = (timeoutMs: number) =>
      withTimeout(submitConfirmed.then(() => true), timeoutMs, false);

    const delivery = await deliverInitialPromptToSession(this.backend, tmuxName, prompt, {
      inputWriter: this.inputWriter,
      bracketedPaste: this.promptBracketedPaste,
      // Adapter already waited for composer chrome + trust dismissal above.
      waitForReady: false,
      awaitSubmit: this.promptBracketedPaste ? awaitSubmit : undefined,
      submitConfirmTimeoutMs: this.promptSubmitConfirmTimeoutMs,
      submitRetries: this.promptSubmitRetries,
      readyTimeoutMs: this.promptReadyTimeoutMs,
      readyPollMs: this.promptReadyPollMs,
    });

    if (delivery.status !== 'unconfirmed') return delivery;

    let rawBytes: Uint8Array = new Uint8Array(0);
    let display = '';
    try {
      rawBytes = await this.backend.captureBytes(tmuxName);
      display = textDecoder.decode(rawBytes);
    } catch {
      /* best-effort diagnosis */
    }
    if (submitAcked) {
      return {
        status: 'confirmed',
        confirmationAttempts: delivery.confirmationAttempts,
        enterWrites: delivery.enterWrites,
      };
    }
    if (display && isAgyBusyOrResponding(display)) {
      console.warn(
        `[agy-cli-adapter] assuming initial prompt submitted for ${tmuxName}: ` +
          `pane is busy/responding without hook ack; excerpt: ${formatAgyPaneExcerpt(display)}`,
      );
      return {
        status: 'assumed-submitted',
        confirmationAttempts: delivery.confirmationAttempts,
        enterWrites: delivery.enterWrites,
      };
    }

    const lateBlocker = display ? detectAgyBlockingStartupUI(display) : null;
    if (lateBlocker) {
      throw new AgyLaunchRefusedError(lateBlocker);
    }

    // If readiness polling timed out fail-open, the first paste went into an
    // unready PTY and may have been discarded before `agy` entered raw mode.
    // When composer chrome has since appeared and the pane is still idle,
    // redeliver the prompt once cleanly rather than killing a freshly-ready
    // session. Never redeliver when the composer was already ready before the
    // first paste (avoids double-submitting a slow-to-ack prompt).
    if (
      !composerReady &&
      !signal?.aborted &&
      rawBytes.length > 0 &&
      isAgyComposerReady(rawBytes)
    ) {
      console.warn(
        `[agy-cli-adapter] composer became ready after fail-open timeout for ${tmuxName}; ` +
          'redelivering initial prompt once',
      );
      const retryDelivery = await deliverInitialPromptToSession(this.backend, tmuxName, prompt, {
        inputWriter: this.inputWriter,
        bracketedPaste: this.promptBracketedPaste,
        waitForReady: false,
        awaitSubmit: this.promptBracketedPaste ? awaitSubmit : undefined,
        submitConfirmTimeoutMs: this.promptSubmitConfirmTimeoutMs,
        submitRetries: 0,
        readyTimeoutMs: this.promptReadyTimeoutMs,
        readyPollMs: this.promptReadyPollMs,
      });
      const combinedAttempts = delivery.confirmationAttempts + retryDelivery.confirmationAttempts;
      const combinedEnters = delivery.enterWrites + retryDelivery.enterWrites;
      if (retryDelivery.status !== 'unconfirmed') {
        return {
          status: retryDelivery.status,
          confirmationAttempts: combinedAttempts,
          enterWrites: combinedEnters,
        };
      }
      try {
        rawBytes = await this.backend.captureBytes(tmuxName);
        display = textDecoder.decode(rawBytes);
      } catch {
        /* best-effort diagnosis */
      }
      if (submitAcked) {
        return {
          status: 'confirmed',
          confirmationAttempts: combinedAttempts,
          enterWrites: combinedEnters,
        };
      }
      if (display && isAgyBusyOrResponding(display)) {
        console.warn(
          `[agy-cli-adapter] assuming initial prompt submitted for ${tmuxName} after late-ready redelivery: ` +
            `pane is busy/responding without hook ack; excerpt: ${formatAgyPaneExcerpt(display)}`,
        );
        return {
          status: 'assumed-submitted',
          confirmationAttempts: combinedAttempts,
          enterWrites: combinedEnters,
        };
      }
    }

    throw new Error(
      `[agy-cli-adapter] Antigravity CLI did not acknowledge the initial prompt within ` +
        `${this.promptSubmitConfirmTimeoutMs}ms for session ${tmuxName}. ` +
        `Pane excerpt: ${formatAgyPaneExcerpt(display)}`,
    );
  }

  /**
   * Poll the PTY until Antigravity's composer chrome is visible (auto-confirming
   * the workspace-trust dialog once if shown), or fail closed on an auth screen.
   * Returns `true` when composer chrome was observed (or readiness polling was
   * disabled via `promptReadyTimeoutMs <= 0` / non-paste mode), and `false`
   * when polling timed out fail-open.
   */
  private async waitForReadyOrAbort(tmuxName: string, signal?: AbortSignal): Promise<boolean> {
    let ready = true;
    let finalBytes: Uint8Array | undefined;
    if (this.promptBracketedPaste && this.promptReadyTimeoutMs > 0) {
      const deadline = Date.now() + this.promptReadyTimeoutMs;
      let dismissedTrust = false;
      ready = false;

      while (!signal?.aborted && Date.now() <= deadline) {
        const bytes = await this.backend.captureBytes(tmuxName);
        throwIfLaunchAborted(signal, tmuxName);
        if (isAgyComposerReady(bytes)) {
          ready = true;
          finalBytes = bytes;
          break;
        }
        if (!dismissedTrust && isAgyWorkspaceTrustBlocking(bytes)) {
          dismissedTrust = true;
          await dismissAgyWorkspaceTrustDialog(tmuxName, { inputWriter: this.inputWriter });
          const settleRemainingMs = deadline - Date.now();
          if (settleRemainingMs <= 0) break;
          await sleep(Math.min(TRUST_DISMISS_SETTLE_MS, settleRemainingMs), signal);
          continue;
        }
        if (isBracketedPasteModeEnabled(bytes)) {
          // Wait briefly for composer chrome after paste mode enables; check blocker first.
          const text = textDecoder.decode(bytes);
          const blocker = detectAgyBlockingStartupUI(text);
          if (blocker) {
            throw new AgyLaunchRefusedError(blocker);
          }
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        await sleep(Math.min(this.promptReadyPollMs, remainingMs), signal);
      }

      throwIfLaunchAborted(signal, tmuxName);

      // Re-check once after the final poll sleep in case composer chrome
      // finished painting right as the timer overshot `deadline`.
      if (!ready) {
        finalBytes = await this.backend.captureBytes(tmuxName);
        throwIfLaunchAborted(signal, tmuxName);
        if (isAgyComposerReady(finalBytes)) {
          ready = true;
        } else {
          console.warn(
            `[agy-cli-adapter] composer-ready poll timed out after ${this.promptReadyTimeoutMs}ms ` +
              `for ${tmuxName}; proceeding fail-open`,
          );
        }
      }
    }

    const bytesForBlockerCheck = finalBytes ?? (await this.backend.captureBytes(tmuxName));
    throwIfLaunchAborted(signal, tmuxName);
    const display = textDecoder.decode(bytesForBlockerCheck);
    const blocker = detectAgyBlockingStartupUI(display);
    if (blocker) {
      throw new AgyLaunchRefusedError(blocker);
    }
    return ready;
  }

  private armInitialPromptSubmitSignal(tmuxName: string): Promise<void> {
    const existing = this.initialPromptSubmitResolvers.get(tmuxName);
    if (existing) existing();
    return new Promise<void>((resolve) => {
      this.initialPromptSubmitResolvers.set(tmuxName, resolve);
    });
  }

  private async cleanupFailedLaunch(tmuxName: string): Promise<void> {
    this.initialPromptSubmitResolvers.delete(tmuxName);
    this.hookSettings.delete(tmuxName);
    this.tmuxToTaskId.delete(tmuxName);
    this.identities.delete(tmuxName);
    this.sequenceCounters.delete(tmuxName);
    this.transcriptPaths.delete(tmuxName);
    this.lastDisplays.delete(tmuxName);
    this.lastPreInvocationPrompts.delete(tmuxName);
    try {
      await this.backend.killSession(tmuxName);
    } catch {
      /* preserve original failure */
    }
    await this.cleanupSessionDir(tmuxName);
  }

  private async cleanupSessionDir(tmuxName: string): Promise<void> {
    const dir = this.sessionDirs.get(tmuxName);
    this.sessionDirs.delete(tmuxName);
    if (!dir) return;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }

  async sendInput(tmuxName: string, text: string, opts?: SendInputOptions): Promise<void> {
    await writeComposerInput(this.inputWriter, tmuxName, text, DEFAULT_PROMPT_SUBMIT_DELAY_MS, opts);
  }

  async sendKeystroke(tmuxName: string, key: string): Promise<void> {
    await this.inputWriter.writeInput(tmuxName, translateKeystroke(key), {
      reason: 'adapter-send-keystroke',
    });
  }

  async stop(tmuxName: string): Promise<void> {
    const resolver = this.initialPromptSubmitResolvers.get(tmuxName);
    if (resolver) resolver();
    this.initialPromptSubmitResolvers.delete(tmuxName);

    await this.recordSessionTokenUsage(tmuxName);
    try {
      await this.backend.killSession(tmuxName);
    } finally {
      this.hookSettings.delete(tmuxName);
      this.tmuxToTaskId.delete(tmuxName);
      this.identities.delete(tmuxName);
      this.sequenceCounters.delete(tmuxName);
      this.transcriptPaths.delete(tmuxName);
      this.lastDisplays.delete(tmuxName);
      this.lastPreInvocationPrompts.delete(tmuxName);
      await this.cleanupSessionDir(tmuxName);
    }
  }

  async captureDisplay(tmuxName: string): Promise<string> {
    const display = textDecoder.decode(await this.backend.captureBytes(tmuxName));
    this.lastDisplays.set(tmuxName, display);
    return display;
  }

  onEvent(handler: AdapterEventHandler): void {
    this.eventHandlers.push(handler);
  }

  onRefreshNeeded(handler: () => void): void {
    this.refreshHandlers.push(handler);
  }

  /**
   * Decode and dispatch an Antigravity hook JSON payload line. Never throws on
   * malformed JSON — returns `{ parseStatus: 'malformed' }` for the activity
   * ledger. Classifies subagent hooks via `conversationId !== rootConversationId`
   * in addition to Kookr's standard frozen-parent identity table.
   */
  injectHookEvent(
    tmuxName: string,
    rawJson: string,
    externalSequence?: number,
    options?: { origin?: EventOrigin },
  ): InjectHookEventResult {
    const observedAt = Date.now();
    const observedAtIso = new Date(observedAt).toISOString();

    let header: RawAgyHookHeader;
    try {
      header = extractAgyHookHeader(rawJson);
    } catch (err) {
      const reason = err instanceof HookParseError ? err.message : String(err);
      return { parseStatus: 'malformed', agentType: this.agentType, error: reason };
    }

    let event: AgentEvent | null;
    try {
      event = parseAgyHookEvent(rawJson);
    } catch (err) {
      const reason = err instanceof HookParseError ? err.message : String(err);
      return {
        parseStatus: 'malformed',
        agentType: this.agentType,
        rawSessionId: header.rawSessionId,
        rawTurnId: header.rawTurnId,
        rawHookEventName: header.rawHookEventName,
        error: reason,
      };
    }

    if (!event) {
      return {
        parseStatus: 'dropped',
        agentType: this.agentType,
        rawSessionId: header.rawSessionId,
        rawTurnId: header.rawTurnId,
        rawHookEventName: header.rawHookEventName,
        parentage: 'unknown',
      };
    }

    const isReplay = options?.origin === 'replay';

    const parentageResult = this.updateParentage(tmuxName, event, header, observedAtIso);
    const { parentage, canonicalChildKey, childFirstSeenAtMs } = parentageResult;

    // Record transcript path only for non-child events so a child hook missing
    // rootConversationId cannot overwrite the parent's transcript path (#4683).
    if (parentage !== 'child' && header.rawTranscriptPath) {
      this.transcriptPaths.set(tmuxName, header.rawTranscriptPath);
    }

    // Unblock initial prompt confirmation on non-child live user_prompt
    // (PreInvocation invocationNum === 0) BEFORE the wakeup filter so launch
    // acknowledgement can never be swallowed by a non-USER_INPUT prior step.
    // Never resolve on SessionStart, which fires during CLI boot before the
    // initial prompt is delivered.
    if (parentage !== 'child' && !isReplay && event.type === 'user_prompt') {
      const resolver = this.initialPromptSubmitResolvers.get(tmuxName);
      if (resolver) {
        this.initialPromptSubmitResolvers.delete(tmuxName);
        resolver();
      }
    }

    // Antigravity re-fires PreInvocation(invocationNum=0) on background-task
    // and subagent SYSTEM_MESSAGE wakeups with the previous `lastUserInput`
    // unchanged. Filter those out before dispatch so the activity panel does
    // not repeat the initial prompt after every agent reply.
    if (
      header.rawHookEventName === 'PreInvocation' &&
      parentage !== 'child' &&
      event.type === 'user_prompt' &&
      this.shouldDropStalePreInvocationPrompt(tmuxName, header, event.prompt, isReplay)
    ) {
      return {
        parseStatus: 'dropped',
        agentType: this.agentType,
        rawSessionId: header.rawSessionId,
        rawTurnId: header.rawTurnId,
        rawHookEventName: header.rawHookEventName,
        parentage,
      };
    }

    // Enrich Stop / StopFailure lastMessage from Antigravity's transcript.
    // Live events read the latest response (or bounded pane tail fallback).
    // Replayed events require the hook write timestamp so they recover only
    // assistant text emitted at or before that stop, never a newer turn or the
    // current pane. Skip enrichment for child hooks so subagent stops never
    // inherit the parent's transcript or pane tail (#4683).
    if (
      parentage !== 'child' &&
      (event.type === 'stop' || event.type === 'stop_failure') &&
      !event.lastMessage
    ) {
      const transcriptPath = event.transcriptPath ?? this.transcriptPaths.get(tmuxName);
      const resolvedMsg = isReplay
        ? (transcriptPath && header.rawWrittenAtMs !== undefined
            ? readLastAgyAssistantMessage(transcriptPath, { maxCreatedAtMs: header.rawWrittenAtMs })
            : null)
        : (transcriptPath ? readLastAgyAssistantMessage(transcriptPath) : null)
            ?? this.paneTailLastMessage(tmuxName);
      if (resolvedMsg) {
        event = { ...event, lastMessage: resolvedMsg };
      }
    }

    const sequence = externalSequence ?? this.nextSequence(tmuxName);
    const meta: EventMeta = {
      parentage,
      observedAt,
      sequence,
      ...(options?.origin ? { origin: options.origin } : {}),
      ...(event.sessionId ? { rawSessionId: event.sessionId } : {}),
      ...(header.rawWrittenAtMs !== undefined ? { writtenAtMs: header.rawWrittenAtMs } : {}),
      ...(parentage === 'child' && canonicalChildKey ? { canonicalChildKey } : {}),
      ...(parentage === 'child' && childFirstSeenAtMs !== undefined ? { childFirstSeenAtMs } : {}),
    };

    // Refresh git info after git branch/checkout commands finish.
    if (
      parentage === 'parent' &&
      !isReplay &&
      event.type === 'tool_result' &&
      event.toolName === 'run_command'
    ) {
      const cmd = extractCommandLine(rawJson);
      if (cmd && isGitBranchCommand({ command: cmd })) {
        this.refreshGitInfo(tmuxName, event.cwd);
      }
    }

    // Update token usage from transcript on parent Stop/StopFailure.
    if (
      parentage === 'parent' &&
      !isReplay &&
      (event.type === 'stop' || event.type === 'stop_failure')
    ) {
      void this.recordSessionTokenUsage(tmuxName);
    }

    for (const handler of this.eventHandlers) {
      handler(tmuxName, event, meta);
    }

    return {
      parseStatus: 'ok',
      agentType: this.agentType,
      rawSessionId: header.rawSessionId,
      rawTurnId: header.rawTurnId,
      rawHookEventName: header.rawHookEventName,
      parentage,
      sequence,
    };
  }

  getEffectiveHookSettings(tmuxName: string): EffectiveHookSettings | undefined {
    return this.getActiveHookSettings(tmuxName);
  }

  getActiveHookSettings(tmuxName: string): EffectiveHookSettings | undefined {
    const entry = this.hookSettings.get(tmuxName);
    if (!entry) return undefined;
    return {
      content: entry.config,
      agentType: this.agentType,
      settingsPath: entry.path,
    };
  }

  private async recordSessionTokenUsage(tmuxName: string): Promise<void> {
    if (this.externalTokenTracking) return;
    const task =
      (this.tmuxToTaskId.get(tmuxName)
        ? this.taskStore.getTask(this.tmuxToTaskId.get(tmuxName)!)
        : undefined) ?? this.taskStore.findTaskBySession(tmuxName);
    if (!task) return;
    const transcriptPath =
      this.transcriptPaths.get(tmuxName) ??
      task.sessions.find((s) => s.tmuxSession === tmuxName)?.transcriptPath;
    if (!transcriptPath) return;
    try {
      const usage = await readAgyTranscriptUsage(transcriptPath);
      if (!usage) return;
      if (!this.taskStore.getTask(task.id)) return;
      this.taskStore.updateTokenUsage(task.id, mapAgyUsageToTokenUsage(usage));
      for (const handler of this.refreshHandlers) handler();
    } catch {
      /* best-effort telemetry */
    }
  }

  /**
   * Decide whether a parent `PreInvocation(invocationNum=0)` event is a
   * synthetic background/subagent wakeup rather than a fresh user prompt.
   *
   * On a real user turn, `transcript[initialNumSteps - 1]` is `USER_INPUT`.
   * When a `SYSTEM_MESSAGE` wakes the agent after a parked `Stop`, that prior
   * step is `PLANNER_RESPONSE` or `GENERIC` and `lastUserInput` repeats the
   * previous prompt.
   *
   * `hook-ingestion` only caches `ok` rows (never `dropped` ones), so a
   * dropped wakeup can be re-delivered after a later prompt (restart file
   * replay or HTTP/file dual delivery). Tracking the highest `initialNumSteps`
   * per conversation ensures any non-`USER_INPUT` event at or below that
   * high-water mark is dropped without comparing hashes or rolling back state.
   * Live events with no prior recorded prompt fail open; replays with no prior
   * recorded prompt drop non-`USER_INPUT` steps so rotated-ledger replays
   * starting mid-session still suppress wakeups.
   */
  private shouldDropStalePreInvocationPrompt(
    tmuxName: string,
    header: RawAgyHookHeader,
    prompt: string,
    isReplay: boolean,
  ): boolean {
    const promptHash = createHash('sha256').update(prompt).digest('hex');
    const convKey = header.rawSessionId ?? '';
    let byConv = this.lastPreInvocationPrompts.get(tmuxName);
    if (!byConv) {
      byConv = new Map<string, { hash: string; maxInitialNumSteps?: number }>();
      this.lastPreInvocationPrompts.set(tmuxName, byConv);
    }
    const prev = byConv.get(convKey);
    const steps = header.rawInitialNumSteps;

    const transcriptPath = header.rawTranscriptPath ?? this.transcriptPaths.get(tmuxName);
    const prevStepIndex = steps !== undefined && steps > 0 ? steps - 1 : null;
    const prevStepType =
      transcriptPath && prevStepIndex !== null
        ? readAgyTranscriptStepType(transcriptPath, prevStepIndex)
        : null;

    const isStaleStep =
      steps !== undefined &&
      prev?.maxInitialNumSteps !== undefined &&
      steps <= prev.maxInitialNumSteps;

    if (prevStepType !== 'USER_INPUT' && isStaleStep) {
      return true;
    }

    const advance = () => {
      if (isStaleStep) return;
      const nextMaxSteps = steps ?? prev?.maxInitialNumSteps;
      byConv!.set(convKey, {
        hash: promptHash,
        ...(nextMaxSteps !== undefined ? { maxInitialNumSteps: nextMaxSteps } : {}),
      });
    };

    if (prevStepType === 'USER_INPUT') {
      advance();
      return false;
    }
    const drop = prev === undefined ? isReplay && prevStepType !== null : promptHash === prev.hash;
    advance();
    return drop;
  }

  private paneTailLastMessage(tmuxName: string): string {
    const display = this.lastDisplays.get(tmuxName);
    if (!display) return '';
    const normalized = normalizePaneForActivity(display);
    return normalized.slice(-AGY_STOP_LAST_MESSAGE_MAX_CHARS).trim();
  }

  private getOrHydrateIdentity(tmuxName: string, taskId: string | undefined): SessionRuntimeIdentity {
    let identity = this.identities.get(tmuxName);
    if (identity) return identity;
    identity = createSessionRuntimeIdentity();
    if (taskId) {
      const task = this.taskStore.getTask(taskId);
      const session = task?.sessions.find((s) => s.tmuxSession === tmuxName);
      if (session?.claudeSessionId) {
        identity.parentSessionId = session.claudeSessionId;
        identity.parentTranscriptPath = session.transcriptPath;
      }
      if (session?.childSessionIds) {
        for (const [id, info] of Object.entries(session.childSessionIds)) {
          identity.childSessionIds.set(id, info);
        }
      }
    }
    this.identities.set(tmuxName, identity);
    return identity;
  }

  private updateParentage(
    tmuxName: string,
    event: AgentEvent,
    header: RawAgyHookHeader,
    observedAtIso: string,
  ): { parentage: EventParentage; canonicalChildKey?: string; childFirstSeenAtMs?: number } {
    const taskId = this.tmuxToTaskId.get(tmuxName) ?? this.taskStore.findTaskBySession(tmuxName)?.id;
    if (taskId && !this.tmuxToTaskId.has(tmuxName)) this.tmuxToTaskId.set(tmuxName, taskId);
    const identity = this.getOrHydrateIdentity(tmuxName, taskId);
    const rawSessionId = 'sessionId' in event ? event.sessionId : header.rawSessionId;

    const childMeta = (
      storageKey: string | undefined,
      firstSeenAtIso?: string,
    ): { canonicalChildKey?: string; childFirstSeenAtMs?: number } => {
      if (!storageKey) return {};
      const parsedFirstSeen = firstSeenAtIso ? Date.parse(firstSeenAtIso) : Number.NaN;
      const childFirstSeenAtMs =
        Number.isSafeInteger(parsedFirstSeen) && parsedFirstSeen > 0
          ? parsedFirstSeen
          : undefined;
      return {
        canonicalChildKey: toCanonicalChildKey(storageKey),
        ...(childFirstSeenAtMs !== undefined ? { childFirstSeenAtMs } : {}),
      };
    };

    if (header.isSubagent) {
      let storageKey: string | undefined;
      let firstSeenAtIso: string | undefined;
      if (rawSessionId) {
        storageKey = childSessionStorageKey(identity, rawSessionId, header.rawTranscriptPath);
        const existing = identity.childSessionIds.get(storageKey);
        if (!existing) {
          const childInfo = {
            firstSeenAt: observedAtIso,
            ...(header.rawTranscriptPath ? { transcriptPath: header.rawTranscriptPath } : {}),
            reason: 'inherited_settings' as const,
          };
          identity.childSessionIds.set(storageKey, childInfo);
          firstSeenAtIso = childInfo.firstSeenAt;
          if (taskId) {
            this.taskStore.recordChildSession(taskId, tmuxName, storageKey, childInfo);
          }
        } else {
          firstSeenAtIso = existing.firstSeenAt;
        }
      }
      return { parentage: 'child', ...childMeta(storageKey, firstSeenAtIso) };
    }

    if (event.type === 'session_start' && rawSessionId) {
      const parentage = recordSessionStart(identity, rawSessionId, event.transcriptPath, observedAtIso);
      const storageKey = parentage === 'child'
        ? childSessionStorageKey(identity, rawSessionId, event.transcriptPath)
        : undefined;
      if (taskId) {
        if (parentage === 'parent') {
          const task = this.taskStore.getTask(taskId);
          const session = task?.sessions.find((s) => s.tmuxSession === tmuxName);
          if (session && !session.claudeSessionId) {
            this.taskStore.updateSession(taskId, tmuxName, {
              claudeSessionId: rawSessionId,
              ...(event.transcriptPath ? { transcriptPath: event.transcriptPath } : {}),
            });
          }
        } else if (parentage === 'child' && storageKey) {
          this.taskStore.recordChildSession(
            taskId,
            tmuxName,
            storageKey,
            {
              firstSeenAt: observedAtIso,
              ...(event.transcriptPath ? { transcriptPath: event.transcriptPath } : {}),
              reason: 'inherited_settings',
            },
          );
        }
      }
      if (parentage === 'child') {
        const firstSeenAtIso = storageKey
          ? identity.childSessionIds.get(storageKey)?.firstSeenAt ?? observedAtIso
          : observedAtIso;
        return { parentage, ...childMeta(storageKey, firstSeenAtIso) };
      }
      return { parentage };
    }

    const parentage = classifyHookParentage(rawSessionId, identity, header.rawTranscriptPath);
    if (parentage === 'child' && rawSessionId) {
      const storageKey = childSessionStorageKey(identity, rawSessionId, header.rawTranscriptPath);
      const firstSeenAtIso = identity.childSessionIds.get(storageKey)?.firstSeenAt;
      return { parentage, ...childMeta(storageKey, firstSeenAtIso) };
    }
    return { parentage };
  }

  private refreshGitInfo(tmuxName: string, eventCwd?: string): void {
    const task = this.taskStore.findTaskBySession(tmuxName);
    const taskId = task?.id ?? this.tmuxToTaskId.get(tmuxName);
    const cwd = eventCwd ?? task?.sessions.find((s) => s.tmuxSession === tmuxName)?.cwd;
    if (!taskId || !cwd) return;
    getGitInfo(cwd)
      .then((info) => {
        if (info) {
          this.taskStore.updateSessionGitInfo(taskId, tmuxName, info);
          for (const handler of this.refreshHandlers) handler();
        }
      })
      .catch(() => { /* graceful degradation */ });
  }

  private nextSequence(tmuxName: string): number {
    const next = (this.sequenceCounters.get(tmuxName) ?? 0) + 1;
    this.sequenceCounters.set(tmuxName, next);
    return next;
  }
}

function extractCommandLine(rawJson: string): string | undefined {
  try {
    const parsed = JSON.parse(rawJson) as { toolCall?: { args?: { CommandLine?: unknown; command?: unknown } } };
    const args = parsed.toolCall?.args;
    if (typeof args?.CommandLine === 'string') return args.CommandLine;
    if (typeof args?.command === 'string') return args.command;
    return undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
