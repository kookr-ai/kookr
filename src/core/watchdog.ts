import type { AgentEvent, Anomaly, EventMeta } from './types.js';
import { analyzeVisiblePaneLines, normalizeVisiblePaneLines, visibleLinesFromTerminalText } from '../shared/pane-semantics.js';
import { isBackgroundParked as isBackgroundParkedStop, isSilentBackgroundPark, messageTail } from './background-parked.js';
import { recordWrittenAtMsRejected } from './detection-stats.js';
import { ToolLatencyMetrics } from './tool-latency-metrics.js';

/** Open PreToolUse entry awaiting a matching PostToolUse / PostToolUseFailure. */
interface OpenToolUse {
  toolName: string;
  startedAt: number;
}

/**
 * Configuration for the heartbeat watchdog.
 */
export interface WatchdogConfig {
  /** How often the watchdog ticks (ms). Default: 5000 (5s). */
  tickIntervalMs: number;
  /** Stale threshold when no tool in progress and pane is frozen (ms). Default: 30000 (30s). */
  staleThresholdMs: number;
  /** Unconditional stale threshold regardless of pane (ms). Default: 60000 (60s). */
  unconditionalStaleThresholdMs: number;
  /** Max tool execution time before overriding PreToolUse guard (ms). Default: 600000 (10min). */
  maxToolExecutionTimeMs: number;
  /** Grace period after agent registration before watchdog fires (ms). Default: 10000 (10s). */
  gracePeriodMs: number;
  /** How recent token activity must be to suppress stale alerts (ms). Default: 60000 (60s). */
  tokenActivityThresholdMs: number;
  /**
   * How long to suppress stuck-detection after a `mcp_startup_starting` notification (ms).
   * Default: 120000 (120s). Codex emits this hook before spinning up MCP servers, and server
   * startup commonly takes 30–60s of silence before the first real tool event arrives.
   */
  mcpStartupGracePeriodMs: number;
  /**
   * How long a background park excuses hook silence (ms). Default: 2700000 (45min).
   *
   * A "background park" is a turn the agent ended specifically to wait on its
   * own still-running background work — a `run_in_background` shell or a
   * session cron that will wake it when it produces output. The Stop hook
   * reports that work, so the silence that follows is expected, not a hang.
   * Measured over 14 days of production hook logs, ~40% of such parks sat
   * hook-silent past the stale threshold and would have minted a false
   * `stale_agent`/`needs_input`; 86% of those woke up on their own via a
   * task notification.
   *
   * Bounded for the same reason `maxToolExecutionTimeMs` bounds
   * `tool_running`: a wake that never comes (dead background process, lost
   * notification) must eventually surface to the operator. 45 minutes covers
   * ~98–99% of observed parks (p99 ≈ 55min), and is deliberately BELOW the
   * hungSuspect-TTL ceiling (60 min): a dead park surfaces as `stale_agent`
   * at the bound, giving the operator a notice window of (TTL − bound)
   * before the TTL reclaim can act. Trade-off for a DEAD park: while parked
   * the task is excluded from hungSuspect, so its slot is reclaimed at
   * max(hungSuspect TTL, this bound) after the park — with the default
   * 25-min TTL that is ~45 min instead of ~25 min, and never earlier than
   * before. Raising this bound past the TTL removes the pre-reclaim notice;
   * keep it under the deployed TTL.
   */
  backgroundParkGracePeriodMs: number;
}

const DEFAULT_CONFIG: WatchdogConfig = {
  tickIntervalMs: 5_000,
  staleThresholdMs: 30_000,
  unconditionalStaleThresholdMs: 60_000,
  maxToolExecutionTimeMs: 600_000,
  gracePeriodMs: 10_000,
  tokenActivityThresholdMs: 60_000,
  mcpStartupGracePeriodMs: 120_000,
  backgroundParkGracePeriodMs: 2_700_000,
};

/**
 * Per-agent state tracked by the watchdog.
 */
export interface AgentWatchdogState {
  lastEventAt: number; // ms since epoch
  lastPaneHash: string; // fingerprint of pane content after stripping volatile UI chrome
  /**
   * Timestamp of the most recent pane-content CHANGE (ms since epoch, issue
   * #1526 Phase A). Distinct from `lastPaneHash`, which only records the
   * current fingerprint: this records *when* it last differed from the
   * previous tick. Initialized to `registeredAt` so a freshly-registered
   * agent isn't mistaken for "pane silent since epoch". Used by the
   * hung-task reaper's independent, much-larger silence threshold — kept
   * separate from `staleThresholdMs` so reap eligibility never depends on
   * tuning the watchdog's own short-timescale thresholds.
   */
  lastPaneChangeAt: number;
  registeredAt: number; // ms since epoch — for grace period
  /**
   * Timestamp of the first agent-originated hook event after registration
   * (ms since epoch). `0` means no real hook has arrived yet — used by the
   * first-hook miss reaper (issue #2036) to free capacity when a post-spawn
   * session never emits SessionStart / any first hook. Distinct from
   * `lastEventAt`, which is seeded to `registeredAt` so short-timescale
   * stale detection has a stable baseline even before hooks arrive.
   * Restored sessions that pass a prior `lastEventAt` seed this field so a
   * restart does not false-reclaim agents that already acked before boot.
   */
  firstHookAt: number;
  /** PreToolUse ids without matching PostToolUse, with start time for latency. */
  unmatchedToolUses: Map<string, OpenToolUse>;
  /** Fallback counter: number of tool_use events without matching tool_result (for events without toolUseId). */
  unmatchedToolCountFallback: number;
  /** Last time token consumption was detected (ms since epoch). 0 = no activity recorded. */
  lastTokenActivityAt: number;
  /**
   * Timestamp of the most recent `mcp_startup_starting` Notification (ms since epoch).
   * 0 = not currently in MCP startup. Cleared on the first subsequent tool/stop/session_end
   * event, which proxies "MCP startup is done and the agent is doing real work".
   */
  mcpStartupAt: number;
  /**
   * Timestamp of the most recent Stop event that reported still-running
   * background work (ms since epoch). 0 = not parked. Set by a `stop` event
   * whose `activeBackgroundTaskCount`/`activeSessionCronCount` is non-zero
   * (see `core/background-parked.ts`), cleared by any turn-advancing event —
   * everything except the `notification`/`subagent_stop` bookkeeping overlays
   * (kept in lockstep with `turn-state.ts#isTrailingStateOverlay`). While the
   * park is younger than `backgroundParkGracePeriodMs`, `tick()` reports
   * `background_parked` instead of `needs_input`/`stale_agent`/
   * `hook_disconnected`: the agent chose to wait and will be woken by a task
   * notification, so its hook silence and static pane prompt are expected.
   */
  backgroundParkedAt: number;
  /**
   * The parking Stop's `lastMessage` when it ended in a question to the
   * operator (`!isSilentBackgroundPark`), else `null`. Set and cleared in
   * lockstep with {@link backgroundParkedAt}. A question-park stays parked
   * (so `isBackgroundParked()` still keeps it out of hungSuspect/reaping —
   * its background work is running) but `tick()` reports `needs_input`
   * instead of the silent `background_parked`: the agent is waiting on a
   * human (issue #3569).
   */
  backgroundParkQuestion: string | null;
  /** SessionEnd is final even if a delayed progress handler arrives afterward. */
  sessionEnded?: boolean;
  /**
   * Latest structured permission request still waiting for a response.
   * This is authoritative when present; pane classification is only a fallback.
   */
  pendingPermissionRequest?: {
    toolName: string;
    detectedAt: number;
  };
}

/**
 * Result of a single watchdog tick for one agent.
 */
export type WatchdogVerdict =
  | { status: 'healthy' }
  | { status: 'grace_period' }
  | { status: 'needs_input'; anomaly: Anomaly }
  | { status: 'permission_blocked'; anomaly: Anomaly }
  | { status: 'tool_running' }
  | { status: 'quiet_working' }
  | { status: 'mcp_starting' }
  | { status: 'background_parked' }
  | { status: 'stale_agent'; anomaly: Anomaly }
  | { status: 'hook_disconnected'; anomaly: Anomaly };

/**
 * Interface for pane snapshot provider (abstracted for testing).
 */
export interface PaneSnapshotProvider {
  capturePane(agentId: string): Promise<string>;
}

/**
 * Interface for hook file prober (abstracted for testing).
 * Returns new events found in the hook file since last known offset.
 */
export interface HookFileProber {
  /** Check if hook file has grown and return any new events. */
  probeHookFile(agentId: string): Promise<AgentEvent[]>;
}

/**
 * Heartbeat watchdog for stuck agent detection.
 *
 * Tracks three independent signals per agent:
 * 1. Hook events arriving (lastEventAt)
 * 2. Tool in progress (unmatched PreToolUse/PostToolUse)
 * 3. Meaningful pane output changing (lastPaneHash)
 *
 * The watchdog runs on a fixed interval and produces verdicts for each agent.
 * It does NOT own timers — the caller (server) is responsible for calling tick().
 */
export interface WatchdogOptions {
  /**
   * Shared process-lifetime histogram of PreToolUse→PostToolUse durations.
   * When omitted, the watchdog owns a default instance exposed via
   * {@link Watchdog.getToolLatencyMetrics}.
   */
  toolLatencyMetrics?: ToolLatencyMetrics;
}

export class Watchdog {
  private agents = new Map<string, AgentWatchdogState>();
  /**
   * Per-agent stale backoff multiplier (`1 | 2 | 4`), stored outside
   * `AgentWatchdogState` so boot-time hydration before `registerAgent()` never
   * silently no-ops. Cleared only by `unregisterAgent()`.
   */
  private staleBackoffMultipliers = new Map<string, 1 | 2 | 4>();
  private config: WatchdogConfig;
  private readonly toolLatencyMetrics: ToolLatencyMetrics;

  constructor(config?: Partial<WatchdogConfig>, options?: WatchdogOptions) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.toolLatencyMetrics = options?.toolLatencyMetrics ?? new ToolLatencyMetrics();
  }

  /**
   * Process-lifetime per-tool latency histogram (PreToolUse → PostToolUse).
   * Survives individual agent unregister; only open-tool maps are agent-scoped.
   */
  getToolLatencyMetrics(): ToolLatencyMetrics {
    return this.toolLatencyMetrics;
  }

  /**
   * Reconfigure the watchdog with new thresholds. Uses atomic reference swap
   * so any in-progress tick sees a consistent config snapshot.
   */
  reconfigure(partial: Partial<WatchdogConfig>): void {
    this.config = { ...this.config, ...partial };
  }

  /**
   * Read the live threshold configuration (issue #1526 Phase B). Callers that
   * need to approximate a watchdog verdict without a fresh `tick()` (e.g. the
   * capacity ledger's O(1) hot-path classification, which must not pane-capture)
   * use this to reuse the SAME, possibly-user-reconfigured thresholds instead of
   * hardcoding a duplicate default.
   */
  getConfig(): Readonly<WatchdogConfig> {
    return this.config;
  }

  /**
   * Register an agent to be tracked. Sets initial timestamps.
   * @param lastEventAt - Override lastEventAt (e.g. from persisted session metadata on restart).
   *                      If provided, watchdog can immediately detect agents that were stale before restart
   *                      (tick() uses lastEventAt alone for staleness).
   *                      If not provided (default), lastEventAt is set to registeredAt.
   * @param registeredAt - Override registeredAt (for testing). Defaults to Date.now().
   *
   * lastPaneChangeAt always starts at registration time, even when lastEventAt is
   * restored. hungSuspect TTL reclaim silence is max(hook, pane, token); seeding
   * pane from a hook-only lastEventAt would false-reclaim long-tool agents whose
   * pane was still advancing while hooks were silent (issue #2045 independent
   * review). After redeploy, under-TTL skips until a full TTL of multi-channel
   * silence is observed in the new process — intentional safety, not a bug.
   * Operators read `skippedUnderTtl` on /api/health to see that.
   */
  registerAgent(agentId: string, lastEventAt?: number, registeredAt?: number): void {
    const regAt = registeredAt ?? Date.now();
    // Fresh launch: firstHookAt stays 0 until a real agent hook arrives.
    // Restart restore with a known lastEventAt: treat the first hook as
    // already seen so the post-spawn miss reaper does not re-kill sessions
    // that had already acked before the process restart (issue #2036).
    const firstHookAt =
      lastEventAt !== undefined && lastEventAt > 0 ? lastEventAt : 0;
    this.agents.set(agentId, {
      lastEventAt: lastEventAt ?? regAt,
      lastPaneHash: '',
      lastPaneChangeAt: regAt,
      registeredAt: regAt,
      firstHookAt,
      unmatchedToolUses: new Map(),
      unmatchedToolCountFallback: 0,
      lastTokenActivityAt: 0,
      mcpStartupAt: 0,
      backgroundParkedAt: 0,
      backgroundParkQuestion: null,
    });
  }

  /**
   * Unregister an agent (session completed/stopped).
   */
  unregisterAgent(agentId: string): void {
    this.agents.delete(agentId);
    this.staleBackoffMultipliers.delete(agentId);
  }

  /** Set the bounded stale backoff multiplier (`1 | 2 | 4`) independent of `registerAgent`. */
  setStaleBackoffMultiplier(agentId: string, multiplier: 1 | 2 | 4): void {
    if (multiplier === 1) this.staleBackoffMultipliers.delete(agentId);
    else this.staleBackoffMultipliers.set(agentId, multiplier);
  }

  getStaleBackoffMultiplier(agentId: string): 1 | 2 | 4 {
    return this.staleBackoffMultipliers.get(agentId) ?? 1;
  }

  /** Single owner of the effective frozen-pane `stale_agent` threshold (ms). */
  effectiveStaleThresholdMs(agentId: string): number {
    return this.config.staleThresholdMs * this.getStaleBackoffMultiplier(agentId);
  }

  /** Remove all agent state. Used by test reset. */
  clear(): void {
    this.agents.clear();
    this.staleBackoffMultipliers.clear();
  }

  /**
   * Notify the watchdog that new events arrived for an agent.
   * Updates lastEventAt and tracks tool_use/tool_result pairing.
   */
  recordEvents(
    agentId: string,
    events: AgentEvent[],
    now = Date.now(),
    options: { updateLastEventAt?: boolean } = {},
  ): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    // Progress uses its own observation clock and attribution gate. Direct
    // hook-file probes do not have parentage metadata and must not renew it.
    events = events.filter((event) => !(event.type === 'notification' && event.notificationType === 'provider_progress'));
    if (events.length === 0) return;
    if (options.updateLastEventAt !== false) state.lastEventAt = now;

    // First agent-originated hook after registration (issue #2036). Operator
    // keystrokes (`input_received`) do not count — only the hook pipeline
    // proving the agent process is alive and emitting (SessionStart, tools,
    // notifications including mcp_startup_starting, etc.).
    if (state.firstHookAt === 0) {
      for (const event of events) {
        if (event.type !== 'input_received') {
          state.firstHookAt = now;
          break;
        }
      }
    }

    // MCP startup (issue #224): Codex fork emits `Notification(mcp_startup_starting)` right
    // before the MCP connection manager spawns servers. Startup commonly takes 30–60s of
    // silence before any tool event arrives, which would otherwise trip the stale_agent
    // threshold. `mcpStartupAt` is set on that notification and cleared by the first real
    // tool/stop/session_end event — all of which prove the agent has moved past startup.
    for (const event of events) {
      if (event.type === 'session_start') {
        state.sessionEnded = false;
      } else if (event.type === 'session_end') {
        state.sessionEnded = true;
      }
      if (event.type === 'tool_use') {
        if (event.toolUseId) {
          state.unmatchedToolUses.set(event.toolUseId, {
            toolName: event.toolName,
            startedAt: now,
          });
        } else {
          state.unmatchedToolCountFallback++;
        }
        state.mcpStartupAt = 0;
      } else if (event.type === 'tool_result' || event.type === 'tool_error') {
        if (event.toolUseId) {
          const open = state.unmatchedToolUses.get(event.toolUseId);
          if (open) {
            state.unmatchedToolUses.delete(event.toolUseId);
            // Prefer the PreToolUse name — tool_result may carry "unknown"
            // when recovered from transcript JSONL without the tool name.
            this.toolLatencyMetrics.record({
              toolName: open.toolName || event.toolName,
              durationMs: Math.max(0, now - open.startedAt),
            });
          }
        } else if (state.unmatchedToolCountFallback > 0) {
          state.unmatchedToolCountFallback--;
        }
        state.mcpStartupAt = 0;
      } else if (event.type === 'stop' || event.type === 'session_end') {
        state.mcpStartupAt = 0;
      } else if (
        options.updateLastEventAt !== false
        && event.type === 'notification'
        && event.notificationType === 'mcp_startup_starting'
      ) {
        state.mcpStartupAt = now;
      }

      // A turn boundary proves no tool call of the previous turn is still
      // running: an unmatched PreToolUse left behind is a lost PostToolUse.
      // Keeping it would report `tool_running` for every later turn until
      // the 10-minute tool override (issue #4355). Child-session events are
      // filtered out before they reach the watchdog, so a parent's open Task
      // call is not cleared by a subagent's Stop.
      if (isTurnBoundary(event)) {
        state.unmatchedToolUses.clear();
        state.unmatchedToolCountFallback = 0;
      }

      if (event.type === 'permission_request') {
        state.pendingPermissionRequest = {
          toolName: event.toolName,
          detectedAt: now,
        };
      } else if (closesPendingPermission(event)) {
        state.pendingPermissionRequest = undefined;
      }

      // Background park: a Stop that reports still-running background work
      // parks the agent; a Stop without it is a plain end-of-turn. Any other
      // turn-advancing event means the agent woke up (task notification,
      // operator input, next tool call). Bookkeeping overlays — Notification
      // and SubagentStop — do not change turn state, so they leave the park
      // alone (same overlay set as `turn-state.ts#isTrailingStateOverlay`).
      //
      // The replay pipeline (`updateLastEventAt: false`) stamps events with
      // ingest time, so a replayed park starts at the time its Stop was
      // written instead: a restart restores the wait with what is left of its
      // grace period, and an abandoned one never gets a fresh window. Without a
      // usable write time the park is not restored.
      if (event.type === 'stop') {
        const parked = isBackgroundParkedStop(event);
        const isReplay = options.updateLastEventAt === false;
        const writtenAtMs = event.writtenAtMs;
        if (isReplay && parked) {
          if (writtenAtMs === undefined || !Number.isSafeInteger(writtenAtMs) || writtenAtMs <= 0) {
            recordWrittenAtMsRejected('invalid');
          } else if (writtenAtMs > now) {
            recordWrittenAtMsRejected('future_skew');
          }
        }
        const stoppedAt = isReplay ? writtenAtMs ?? 0 : now;
        const validStoppedAt =
          stoppedAt > 0 && Number.isSafeInteger(stoppedAt) && stoppedAt <= now;
        state.backgroundParkedAt = parked && validStoppedAt ? stoppedAt : 0;
        state.backgroundParkQuestion =
          state.backgroundParkedAt > 0 && !isSilentBackgroundPark(event) ? event.lastMessage : null;
      } else if (event.type !== 'notification' && event.type !== 'subagent_stop') {
        state.backgroundParkedAt = 0;
        state.backgroundParkQuestion = null;
      }
    }
  }

  /** Accept only live, recent observations attributed to the parent session. */
  recordProviderProgress(
    agentId: string,
    event: Extract<AgentEvent, { type: 'notification' }>,
    meta: EventMeta,
    now = Date.now(),
  ): boolean {
    const state = this.agents.get(agentId);
    const observedAt = event.observedAtMs;
    if (
      !state || state.sessionEnded || meta.origin === 'replay' || meta.parentage !== 'parent'
      || event.notificationType !== 'provider_progress'
      || typeof event.sessionId !== 'string' || event.sessionId.length === 0 || event.sessionId.length > 256
      || event.sessionId !== meta.rawSessionId
      || typeof event.turnId !== 'string' || event.turnId.length === 0 || event.turnId.length > 256
      || observedAt === undefined || !Number.isSafeInteger(observedAt) || observedAt <= 0
      || observedAt > now || now - observedAt >= this.config.staleThresholdMs
      || observedAt <= state.lastEventAt
    ) return false;
    // A Stop hook can request more sampling in the same turn; automatic
    // mailbox turns can skip UserPromptSubmit altogether. Neither boundary
    // defines liveness. The producer records real deltas before delivery and
    // cancels its worker before Stop, so monotonic observation time rejects
    // old deliveries without blocking genuine continuation.
    state.lastEventAt = observedAt;
    return true;
  }

  /**
   * Check if an agent has tools in progress (unmatched PreToolUse).
   */
  hasToolInProgress(agentId: string): boolean {
    const state = this.agents.get(agentId);
    if (!state) return false;
    return state.unmatchedToolUses.size > 0 || state.unmatchedToolCountFallback > 0;
  }

  /**
   * True while the agent is parked on its own background work and the park is
   * still within `backgroundParkGracePeriodMs` (see
   * {@link AgentWatchdogState.backgroundParkedAt}). Shared by `tick()` and the
   * hungSuspect classification (`isTaskHungSuspect` via
   * `resolveTaskAttentionSignals`) so verdict suppression and reap eligibility
   * can never disagree about the same park.
   */
  isBackgroundParked(agentId: string, now = Date.now()): boolean {
    const state = this.agents.get(agentId);
    if (!state || state.backgroundParkedAt <= 0) return false;
    return now - state.backgroundParkedAt < this.config.backgroundParkGracePeriodMs;
  }

  /**
   * Record that an agent is actively consuming tokens (transcript growing).
   * Suppresses stale alerts for agents that are "quiet but working".
   */
  recordTokenActivity(agentId: string, now = Date.now()): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    state.lastTokenActivityAt = now;
  }

  /**
   * Record explicit user input sent to the agent outside the hook pipeline.
   * This clears structured wait states immediately instead of waiting for the
   * provider's next hook event.
   */
  recordInputReceived(agentId: string, now = Date.now()): void {
    this.recordEvents(agentId, [{ type: 'input_received', sessionId: agentId }], now);
  }

  /**
   * Get the watchdog state for an agent (for testing/debugging).
   */
  getState(agentId: string): AgentWatchdogState | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Get all tracked agent IDs.
   */
  getTrackedAgents(): string[] {
    return Array.from(this.agents.keys());
  }

  /**
   * Run one watchdog tick for a single agent.
   *
   * The caller provides:
   * - currentPaneContent: result of tmux capture-pane, or null when the capture
   *   failed or timed out. A failed capture is "no evidence", not an empty
   *   pane: it leaves the pane baseline alone and never counts as pane
   *   activity (issue #4355).
   * - hookFileEvents: new events found by directly reading the hook file (bypassing watcher)
   * - now: current timestamp (for testing)
   *
   * Returns a verdict indicating the agent's status.
   */
  tick(
    agentId: string,
    currentPaneContent: string | null,
    hookFileEvents: AgentEvent[],
    now = Date.now(),
  ): WatchdogVerdict {
    const state = this.agents.get(agentId);
    if (!state) return { status: 'healthy' };

    // Process any events recovered from direct hook file read
    if (hookFileEvents.length > 0) {
      this.recordEvents(agentId, hookFileEvents, now);
      // Events recovered — agent state updated, re-check below
    }

    const timeSinceLastEvent = now - state.lastEventAt;
    const timeSinceRegistration = now - state.registeredAt;

    // Always update pane hash (even during grace period) so baseline is established.
    // Strip volatile UI rows first so elapsed-time redraws do not look like progress.
    // Reuse one reconstruction for activity and prompt detection. A retained
    // terminal ring can contain a megabyte of redraws even when its screen is small.
    // A failed capture (null) keeps the previous baseline, so neither this
    // tick nor the next successful one sees a spurious pane change.
    const paneCaptured = currentPaneContent !== null;
    const visibleLines = paneCaptured ? visibleLinesFromTerminalText(currentPaneContent) : [];
    let paneChanged = false;
    if (paneCaptured) {
      const currentHash = simpleHash(normalizeVisiblePaneLines(visibleLines));
      paneChanged = state.lastPaneHash !== '' && currentHash !== state.lastPaneHash;
      state.lastPaneHash = currentHash;
      if (paneChanged) state.lastPaneChangeAt = now;
    }

    // Grace period: don't flag agents that were just registered
    if (timeSinceRegistration < this.config.gracePeriodMs) {
      return { status: 'grace_period' };
    }

    // MCP startup grace window: Codex emits `mcp_startup_starting` Notification before
    // spawning MCP servers, which commonly takes 30–60s of silence. Suppress stuck
    // detection within mcpStartupGracePeriodMs of that signal. The flag is cleared on
    // the first subsequent tool_use / tool_result / stop / session_end event.
    if (state.mcpStartupAt > 0 && (now - state.mcpStartupAt) < this.config.mcpStartupGracePeriodMs) {
      return { status: 'mcp_starting' };
    }

    const paneSemantics = analyzeVisiblePaneLines(visibleLines);

    // Structured PermissionRequest hooks are authoritative. Pane parsing is a
    // lossy fallback and may be low-confidence while the permission is still
    // genuinely pending.
    if (state.pendingPermissionRequest) {
      return {
        status: 'permission_blocked',
        anomaly: {
          agentId,
          type: 'permission_blocked',
          severity: 'warning',
          explanation: `Permission request pending for tool: ${state.pendingPermissionRequest.toolName}`,
          detectedAt: new Date(state.pendingPermissionRequest.detectedAt),
        },
      };
    }

    // Permission dialog: always actionable — check before staleness.
    if (paneSemantics.confidence === 'high' && paneSemantics.state === 'permission_dialog') {
      return {
        status: 'permission_blocked',
        anomaly: {
          agentId,
          type: 'permission_blocked',
          severity: 'warning',
          explanation: `Pane shows permission dialog: "${paneSemantics.matchedText ?? 'approval prompt'}"`,
          detectedAt: new Date(now),
        },
      };
    }

    const toolInProgress = this.hasToolInProgress(agentId);

    // Recent events — agent is healthy.
    // NOTE: input_prompt pane check is deferred to AFTER this gate. Claude Code
    // briefly shows the ❯ prompt between tool calls while the LLM thinks about
    // the next step. Firing needs_input here creates transient false positives
    // that flash in the UI for seconds before the next hook event clears them.
    // Permission dialog is exempt because it always requires user action.
    if (timeSinceLastEvent < this.config.staleThresholdMs) {
      return { status: 'healthy' };
    }

    // Background park: the agent's last turn ended with still-running
    // background work (a `run_in_background` shell or a session cron), so it
    // is waiting to be woken by a task notification — hook silence and a
    // static ❯ prompt are the EXPECTED shape of that wait, not evidence of a
    // hang. Checked before the tool-in-progress branch because the Stop that
    // parked the agent proves the turn ended: any unmatched PreToolUse left
    // behind at that point is a lost PostToolUse, and letting it ride the
    // 10-minute tool override would re-mint the very stale_agent ping the
    // park exists to suppress. Checked before the input-prompt pane branch
    // because the pane always shows the prompt while parked. Bounded: past
    // the grace period this falls through to the normal verdicts so a wake
    // that never came (dead background process, lost notification) still
    // surfaces — the same reason a hung tool call doesn't hide behind
    // indefinite `tool_running` suppression.
    //
    // Question-park exception (issue #3569): a park whose Stop ended in a
    // question to the operator is waiting on a human, not on its background
    // work — report `needs_input` from the same branch, so the tool-override
    // and pane fallbacks below still cannot re-mint `stale_agent` for it.
    if (this.isBackgroundParked(agentId, now)) {
      const question = state.backgroundParkQuestion;
      if (question !== null) {
        return {
          status: 'needs_input',
          anomaly: {
            agentId,
            type: 'needs_input',
            severity: 'info',
            explanation: `Agent asked a question while parked on background work: "${messageTail(question)}"`,
            detectedAt: new Date(now),
            subType: 'stop',
          },
        };
      }
      return { status: 'background_parked' };
    }

    // Tool in progress: suppress stale_agent unless tool has been running too long
    const backoffMultiplier = this.getStaleBackoffMultiplier(agentId);
    if (toolInProgress) {
      const effectiveMaxToolMs = Math.min(
        Math.max(40 * 60_000, this.config.maxToolExecutionTimeMs),
        this.config.maxToolExecutionTimeMs * backoffMultiplier,
      );
      if (timeSinceLastEvent >= effectiveMaxToolMs) {
        // Tool has been running far too long — override the guard
        const backoffSuffix = backoffMultiplier > 1
          ? ` (backoff ${backoffMultiplier}×, threshold ${formatActivityGap(effectiveMaxToolMs)})`
          : '';
        return {
          status: 'stale_agent',
          anomaly: {
            agentId,
            type: 'stale_agent',
            severity: 'warning',
            explanation: `Tool running for ${formatActivityGap(timeSinceLastEvent)} with no response — may be hung${backoffSuffix}`,
            detectedAt: new Date(now),
          },
        };
      }
      return { status: 'tool_running' };
    }

    // Pane shows input prompt AND agent is stale — genuinely waiting for input.
    if (paneSemantics.confidence === 'high' && paneSemantics.state === 'input_prompt') {
      return {
        status: 'needs_input',
        anomaly: {
          agentId,
          type: 'needs_input',
          severity: 'info',
          explanation: `Pane shows input prompt: "${paneSemantics.matchedText ?? 'input prompt'}"`,
          detectedAt: new Date(now),
          subType: 'stop',
        },
      };
    }

    // No tool in progress, events stale past threshold
    if (paneChanged) {
      // Pane is changing but no events — hook pipeline is broken, not the agent.
      // Kept strictly UNSCALED so backoff never hides a broken hook pipeline.
      if (timeSinceLastEvent >= this.config.unconditionalStaleThresholdMs) {
        return {
          status: 'hook_disconnected',
          anomaly: {
            agentId,
            type: 'hook_disconnected',
            severity: 'warning',
            explanation: `No hook events for ${formatActivityGap(timeSinceLastEvent)} but agent is visibly active — hook pipeline may be broken`,
            detectedAt: new Date(now),
          },
        };
      }
      // Under unconditional threshold, pane changing — likely healthy but hook lagging
      return { status: 'healthy' };
    }

    // Token activity check: agent is quiet but actively consuming tokens (thinking, reading)
    const timeSinceTokenActivity = state.lastTokenActivityAt > 0
      ? now - state.lastTokenActivityAt
      : Infinity;
    if (timeSinceTokenActivity < this.config.tokenActivityThresholdMs) {
      return { status: 'quiet_working' };
    }

    // Frozen pane + no events + no tool + no token activity: apply bounded backoff
    // AFTER `hook_disconnected` so hook breakage is never masked.
    const effectiveStaleThresholdMs = this.effectiveStaleThresholdMs(agentId);
    if (timeSinceLastEvent < effectiveStaleThresholdMs) {
      return { status: 'healthy' };
    }
    const backoffSuffix = backoffMultiplier > 1
      ? ` (backoff ${backoffMultiplier}×, threshold ${formatActivityGap(effectiveStaleThresholdMs)})`
      : '';
    return {
      status: 'stale_agent',
      anomaly: {
        agentId,
        type: 'stale_agent',
        severity: 'warning',
        explanation: `No activity for ${formatActivityGap(timeSinceLastEvent)} — agent may be stuck or disconnected${backoffSuffix}`,
        detectedAt: new Date(now),
      },
    };
  }
}

/**
 * Humanize an activity gap for anomaly explanations: raw seconds are
 * unreadable past a couple of minutes ("2365s"), so switch to minutes/hours
 * once the gap is large enough ("39 min", "2h 5m").
 */
function formatActivityGap(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 90) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function isTurnBoundary(event: AgentEvent): boolean {
  return event.type === 'stop'
    || event.type === 'stop_failure'
    || event.type === 'user_prompt'
    || event.type === 'session_start'
    || event.type === 'session_end';
}

/**
 * Simple non-cryptographic hash for pane content comparison.
 * Not for security — just fast string fingerprinting.
 */
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const chr = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + chr;
    hash |= 0; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

/**
 * True when `event` answers (or abandons) the pending `PermissionRequest`.
 * Other events, such as a notification or a subagent starting, leave the
 * request pending. Also used by the permission-prompt page (#3911) to find
 * the request a watchdog finding refers to.
 */
export function closesPendingPermission(event: AgentEvent): boolean {
  return event.type === 'tool_use'
    || event.type === 'tool_result'
    || event.type === 'tool_error'
    || event.type === 'input_received'
    || event.type === 'user_prompt'
    || event.type === 'stop'
    || event.type === 'stop_failure'
    || event.type === 'session_start'
    || event.type === 'session_end';
}
