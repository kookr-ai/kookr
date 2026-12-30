import type { AgentActivityMeta, AgentEvent, Anomaly, AnomalyType, EventMeta, EventOrigin, TokenUsage, TurnState, WorktreeHealth } from './types.js';
import type { CompletionDigest } from './completion-digest.js';
import type { TaskDependencyEdge, TaskLaunchPermissionPosture } from '../shared/contracts/task.js';
import type { Task, TaskLaunchHealthSummary, TaskStore } from './tasks.js';
import { isAgedTerminalTask } from './tasks.js';
import { isDefaultOnFlagEnabled } from './default-on-flag.js';
import type { UserInputDeliverySnapshot } from '../shared/contracts/user-input-delivery.js';
import type { SessionHealthSnapshot } from '../shared/contracts/session-health.js';
import type { AttentionQueue } from './attention-queue.js';
import type { SnoozeSuppressionTracker } from './snooze-suppression.js';
import type { WatchdogVerdict } from './watchdog.js';
import { anomalyFingerprint } from './anomaly-fingerprint.js';
import { detectAnomalies, evaluateAnomalies } from './anomaly-detector.js';
import { deriveTurnState, deriveTurnStateDetails } from './turn-state.js';
import { deriveLatestCompletionSignal } from './completion-signal.js';
import type { LatestCompletionSignal } from '../shared/contracts/completion-signal.js';
import {
  recordDetectionCheck,
  recordDetectionFire,
  recordReplayChildSeedSkipped,
  recordStaleBackoffBump,
  recordStaleBackoffDecay,
  recordStaleBackoffReset,
  recordSubagentOrphans,
  recordSubagentTtlEviction,
  recordSuppression,
  recordWrittenAtMsRejected,
  type AnomalyDetectorConfig,
  type SuppressionReason,
} from './detection-stats.js';
import { isBackgroundParked as isBackgroundParkedStop } from './background-parked.js';
import type { OsJobAlertHold } from './long-running-jobs.js';
import type { PersistedBackoffEntry } from './task-sqlite-store.js';
import { createLogger } from './logger.js';
import {
  FindingEvidenceAuditor,
  type FindingEvidenceAuditRecord,
} from './finding-evidence-audit.js';
import { OutstandingSubagentTracker } from './outstanding-subagents.js';
import {
  SYSTEMIC_HOOK_STALL_REASON,
  SystemicHookStallTracker,
} from './systemic-hook-stall.js';
import { lastAssistantMessage } from './transcript-parser.js';

const watchdogLogger = createLogger('watchdog');

/** Held OS-job state published on MonitorAgentState and used for eviction/audit. */
export interface OsJobHoldState {
  reason: 'os_job_running' | 'unknown_gpu';
  pid: number | null;
  ageMs: number;
  holdsGpu: boolean;
  capMs: number;
  capExpiresAt: number;
}

/**
 * Live agent state produced by {@link Monitor}.
 *
 * Wire/client SSOT is {@link import('../shared/contracts/agent-state.js').AgentState}
 * (`shared/contracts/agent-state.ts`). This type is the narrow live/internal
 * shape: it intentionally omits projection-only dashboard fields
 * (`childRollup`, `effectiveAttentionSeverity`, `launchFailure`, `pendingSignal`, `reapOutcome`,
 * `stuckReason`, `terminalInputSnapshot`) which snapshot builders attach via
 * {@link import('./monitor-agent-state.js').toClientAgentState}. See issue #1460.
 */
export interface MonitorAgentState {
  agentId: string;
  events: AgentEvent[];
  anomaly: Anomaly | null;
  /**
   * Current turn state of the live agent, derived from its event window.
   * Distinct from `taskStatus` (persisted lifecycle): an interactive task can
   * remain `inProgress` while its turn state is `completed_turn`. Absent for
   * synthetic pending/terminal entries that have no live event window.
   */
  turnState?: TurnState;
  latestCompletionSignal?: LatestCompletionSignal;
  snoozedUntil?: number; // ms since epoch — set when agent is snoozed in the attention queue
  suppressed?: boolean; // true when auto-suppressed due to repeated liveness snoozes
  /** Active evidenced-wait OS-job hold details, when suppressed by a live job. */
  osJobHold?: OsJobHoldState;
  /** Bounded stale backoff step (`0 | 1 | 2` → `1× | 2× | 4×`), when > 0. */
  backoffStep?: 0 | 1 | 2;
  /** Active suppression reason for the agent's liveness alert, if suppressed. */
  suppressionReason?: SuppressionReason | 'unknown_gpu';
  taskId?: string;
  taskName?: string;
  taskStatus?: import('./types.js').TaskStatus;
  priority?: import('../shared/contracts/task.js').TaskPriority;
  parentTaskId?: string;
  childTaskIds?: string[];
  blocks?: TaskDependencyEdge[];
  blocked_by?: TaskDependencyEdge[];
  description?: string; // full task prompt, shown on hover
  cwd?: string;
  agentType?: import('../core/agent-types.js').AgentType;
  startedAt?: string; // ISO 8601
  /** ISO timestamp for the first terminal transition on synthetic terminal rows. */
  finishedAt?: string;
  playbookId?: string;
  playbookSource?: import('../shared/contracts/playbook.js').PlaybookSourceIdentity;
  playbookParameterValues?: Record<string, string>;
  launchHealthSummary?: TaskLaunchHealthSummary;
  launchPermissionPosture?: TaskLaunchPermissionPosture;
  /** Named Claude account this claude-code task is pinned to; absent means the host's own login. */
  claudeAccount?: string;
  tokenUsage?: TokenUsage;
  gitBranch?: string;
  gitCommit?: string;
  gitIsWorktree?: boolean;
  worktreeHealth?: WorktreeHealth;
  worktreeHealthObservedAt?: string;
  worktreeRegistryStale?: boolean;
  projectId?: string;
  projectDisplayLabel?: string;
  completionDigest?: CompletionDigest;
  completionFeedback?: import('./tasks.js').TaskCompletionFeedback;
  ralphLoop?: import('./tasks.js').RalphLoopState;
  /** Playbook-chain position and bounds (RFC rfc-playbook-chains). */
  chain?: import('../shared/contracts/playbook-chain.js').TaskChainState;
  /** True when the task was launched unattended/autonomous (issue #1562). */
  unattended?: boolean;
  /**
   * Operator-needed marker (issue #1562): set when an unattended agent's
   * interactive-tool call was denied. Projected from the task record so the
   * dashboard can surface the block instead of an open-ended hang.
   */
  operatorNeeded?: import('../shared/contracts/operator-needed.js').OperatorNeeded;
  /** Activity-panel disclosure counters; populated at snapshot time from
   *  {@link HookIngestion}. See rfc-activity-log-reliability §9. */
  activityMeta?: AgentActivityMeta;
  userInputDeliveries?: UserInputDeliverySnapshot[];
  /** Multi-sample evidence captured for the active supervisor finding. */
  findingEvidenceAudit?: FindingEvidenceAuditRecord;
  /**
   * Sequence number of the last event in {@link events}, or `0` when the
   * window is empty (including synthetic pending/terminal entries). Populated
   * by {@link Monitor.getSnapshot} so speak-summary consumers can detect when
   * fresh activity arrived between cache hit and TTS playback.
   */
  lastEventSeq?: number;
  /** Cross-signal terminal/session health supplied by the server read model. */
  sessionHealth?: SessionHealthSnapshot;
}

/**
 * @deprecated Prefer {@link MonitorAgentState} for live monitor state, or
 * `AgentState` from `shared/contracts/agent-state` for the wire/client DTO.
 * Kept as an alias so existing `import { AgentState } from './monitor'` sites
 * keep compiling during the #1460 transition.
 */
export type AgentState = MonitorAgentState;

const DEFAULT_WINDOW_SIZE = 50;

/**
 * Grace period before an unowned, dead-session monitor agent is swept
 * (issue #1763). An agent must be observed with no owning task for at least
 * this long before {@link Monitor.sweepUnownedDeadAgents} unregisters it, so a
 * brand-new session whose task record has not landed yet is never darkened.
 * Comfortably longer than the ~5s reaper tick and the task/session
 * registration window, short enough to reclaim residual leaks promptly.
 */
export const UNOWNED_MONITOR_AGENT_SWEEP_GRACE_MS = 60_000;

/**
 * Cap on the per-agent set of suppressed completion-signal ids (issue #1612).
 * A long-lived agent that repeatedly ends a turn behind a background subagent
 * adds one id per completion signal with no natural eviction, so the set grew
 * unbounded within a single session. Only the newest signal is ever re-queried
 * (older turns are superseded), so keeping the most recent N ids preserves the
 * suppression contract while bounding retention.
 */
const MAX_SUPPRESSED_COMPLETION_SIGNAL_IDS = 128;

/**
 * Upper bound on the {@link Monitor.stoppedAgents} tombstone set. An id is added
 * on `unregisterAgent` and only removed if the *same* id later re-registers.
 * Because live agents are keyed by unique (non-reused) session ids, the removal
 * path effectively never fires, so without a cap the set grows for the lifetime
 * of the process — steady, unbounded RSS growth on a busy multi-agent host.
 *
 * The set is bounded as a FIFO with oldest-first eviction, mirroring the
 * `auth-throttle` `sources` map. The cap is generous so eviction only ever
 * touches long-gone agents: a tombstone's whole job is to suppress a straggler
 * event that arrives shortly after unregister, and 4096 recently-stopped agents
 * covers any realistic late-event window.
 */
export const MONITOR_STOPPED_AGENTS_MAX = 4096;

/**
 * Anomaly types (and watchdog verdict statuses) whose lifecycle is owned by
 * the watchdog tick path. Centralized so the actionable filter, the
 * non-actionable purge guard, and the suppressed-verdict purge guard all
 * agree on which queue entries the watchdog may legitimately remove.
 * Typed as `string` rather than `AnomalyType` so the same set can be queried
 * with `WatchdogVerdict['status']` (a wider union) without unsafe casts.
 */
const WATCHDOG_OWNED_TYPES: ReadonlySet<string> = new Set([
  'needs_input',
  'permission_blocked',
  'stale_agent',
  'hook_disconnected',
]);

function isWatchdogOwnedType(type: string | undefined): boolean {
  return type !== undefined && WATCHDOG_OWNED_TYPES.has(type);
}

/** On by default (issue #3937); `KOOKR_FINDING_TRANSCRIPT_CONTEXT=0` turns it off. */
export function findingTranscriptContextEnabled(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  return isDefaultOnFlagEnabled(env.KOOKR_FINDING_TRANSCRIPT_CONTEXT);
}

/**
 * Watchdog-owned types that must persist for {@link WATCHDOG_DEBOUNCE_MIN_STREAK}
 * *consecutive* actionable verdicts before they are queued. `stale_agent` and
 * `hook_disconnected` are threshold findings derived from elapsed silence — a
 * single tick's verdict routinely flips back to healthy on the next tick when
 * a lagging hook event lands, producing sub-second finding flicker in the
 * dashboard. `needs_input` and `permission_blocked` are evidence-backed (pane
 * dialog / structured hook) and surface immediately.
 */
const WATCHDOG_DEBOUNCE_TYPES: ReadonlySet<string> = new Set(['stale_agent', 'hook_disconnected']);
const WATCHDOG_DEBOUNCE_MIN_STREAK = 2;

export class Monitor {
  private agentEvents = new Map<string, AgentEvent[]>();
  private stoppedAgents = new Set<string>();
  /**
   * First time (epoch ms) each agent was observed *continuously* unowned AND
   * dead (session not live) by {@link sweepUnownedDeadAgents} (issue #1763).
   * Drives the grace period that avoids racing task creation / session
   * registration. Reset the moment the agent regains an owner OR its session
   * is seen live again, so a single transient `listSessions()` omission of a
   * still-live orphan cannot accumulate grace and darken it. Cleared on sweep.
   */
  private agentFirstUnownedDeadAt = new Map<string, number>();
  private windowSize: number;
  /** Monotonic per-agent event counts for self-diagnostic rate checks. */
  private _eventCounts = new Map<string, number>();
  private lastRecordedAnomalyFingerprint = new Map<string, string>();
  private lastEventAnomaly = new Map<string, Anomaly>();
  /**
   * Consecutive actionable watchdog verdicts of the same type, per agent.
   * Reset by any non-actionable verdict. Drives the
   * {@link WATCHDOG_DEBOUNCE_TYPES} flicker debounce.
   */
  private watchdogVerdictStreak = new Map<string, { type: string; count: number }>();
  private findingEvidenceAuditor = new FindingEvidenceAuditor();
  private agentTranscriptPaths = new Map<string, string>();
  /**
   * Per-agent cache for synchronous transcript tail reads (`lastAssistantMessage`).
   * Keyed by `(transcriptPath, eventCount)` so hot snapshot/read paths
   * (`getEventAnomaly`, `getSnapshot`) do not re-read up to 256 KiB from disk on
   * every coalesced WebSocket flush for idle `needs_input` agents. Negative
   * (`null`) results expire after a short TTL so a transcript still flushing to
   * disk when `Stop` arrives is picked up shortly afterward.
   */
  private transcriptContextCache = new Map<
    string,
    {
      transcriptPath: string;
      eventCount: number;
      message: ReturnType<typeof lastAssistantMessage>;
      checkedAtMs: number;
    }
  >();
  /**
   * Outstanding-subagent policy (TTL + suppression). Extracted from Monitor so
   * the pure tracking/suppression policy is independently unit-testable
   * (issue #1464 first slice).
   */
  private outstandingSubagents = new OutstandingSubagentTracker();
  /**
   * Systemic hook-pipeline stall suppressor. Pure verdict-window signal +
   * suppress decision; queue purge / telemetry remain on Monitor
   * (issue #1464 first-slice continuation).
   */
  private systemicHookStall = new SystemicHookStallTracker();
  /** Completion signal ids suppressed because the parent Stop was stale behind TTL-evicted subagents. */
  private suppressedCompletionSignalIds = new Map<string, Set<string>>();
  private sessionHealthProvider?: (agentId: string, turnState: TurnState) => SessionHealthSnapshot | undefined;
  /** Event count at which an outstanding subagent set was TTL-evicted before snapshot turn-state projection. */
  private ttlEvictedSubagentEventCounts = new Map<string, number>();
  /** Agents currently held out of `stale_agent` by a live OS job or unknown_gpu probe. */
  private osJobHeldAgents = new Map<string, OsJobHoldState>();
  /**
   * Last suppression reason recorded per `${agentId}\0${anomalyType}` so
   * repeated 5s ticks in the same suppressed state neither re-emit auditor
   * records nor force unnecessary WS snapshot broadcasts.
   */
  private activeSuppressionReason = new Map<string, SuppressionReason | 'unknown_gpu'>();
  /** Bounded per-agent stale backoff step (`0 | 1 | 2` → `1× | 2× | 4×`), separate from SnoozeSuppressionTracker. */
  private backoffSteps = new Map<string, 0 | 1 | 2>();
  /** Agents whose current surfaced `stale_agent` episode already bumped `backoffSteps`. */
  private backoffBumpedForEpisode = new Set<string>();
  /** Agents with an active surfaced `stale_agent` episode (disarmed on user_prompt/input_received). */
  private activeStaleEpisode = new Set<string>();
  /** Consecutive live non-parked / `noSubordinateWork` stops without a surfaced `stale_agent` episode. */
  private quietStopStreaks = new Map<string, number>();
  private backoffHooks: {
    onMultiplierChange?: (agentId: string, multiplier: 1 | 2 | 4) => void;
    onStateChange?: () => void;
  } = {};

  constructor(
    private taskStore: TaskStore,
    private attentionQueue: AttentionQueue,
    private anomalyConfig?: Partial<AnomalyDetectorConfig>,
    windowSize = DEFAULT_WINDOW_SIZE,
    private suppressionTracker?: SnoozeSuppressionTracker,
  ) {
    this.windowSize = windowSize;
  }

  /**
   * Update the anomaly detector config at runtime. Uses atomic reference swap
   * (merge with existing) so that fields not included in the update are preserved.
   */
  setAnomalyConfig(config: Partial<AnomalyDetectorConfig>): void {
    this.anomalyConfig = { ...this.anomalyConfig, ...config };
  }

  /** Attach the live cross-signal health read model without coupling core to server services. */
  setSessionHealthProvider(
    provider: (agentId: string, turnState: TurnState) => SessionHealthSnapshot | undefined,
  ): void {
    this.sessionHealthProvider = provider;
  }

  /**
   * Process new events for an agent.
   * Appends to the existing event window (capped at windowSize) and runs anomaly detection.
   * Silently drops events for explicitly stopped agents to prevent resurrection.
   */
  /** Connect Watchdog multiplier sync and persistence save scheduling for Monitor-owned backoff state. */
  setBackoffHooks(hooks: {
    onMultiplierChange?: (agentId: string, multiplier: 1 | 2 | 4) => void;
    onStateChange?: () => void;
  }): void {
    this.backoffHooks = hooks;
  }

  private stepToMultiplier(step: 0 | 1 | 2): 1 | 2 | 4 {
    return step === 2 ? 4 : step === 1 ? 2 : 1;
  }

  getBackoffStep(agentId: string): 0 | 1 | 2 {
    return this.backoffSteps.get(agentId) ?? 0;
  }

  exportBackoffState(): PersistedBackoffEntry[] {
    const entries: PersistedBackoffEntry[] = [];
    for (const [agentId, step] of this.backoffSteps) {
      if (step > 0) {
        entries.push({
          agentId,
          step,
          quietStopStreak: this.quietStopStreaks.get(agentId) ?? 0,
        });
      }
    }
    return entries;
  }

  /**
   * Restore persisted backoff entries at boot. Filters out terminal/deleted
   * sessions when `liveAgentIds` is supplied, and pushes multipliers to
   * `Watchdog` immediately (independent of `registerAgent()` order).
   */
  importBackoffState(entries: readonly PersistedBackoffEntry[], liveAgentIds?: ReadonlySet<string>): void {
    for (const entry of entries) {
      if (!entry || typeof entry.agentId !== 'string') continue;
      if (liveAgentIds && !liveAgentIds.has(entry.agentId)) continue;
      if (entry.step !== 1 && entry.step !== 2) continue;
      this.backoffSteps.set(entry.agentId, entry.step);
      if (typeof entry.quietStopStreak === 'number' && Number.isInteger(entry.quietStopStreak) && entry.quietStopStreak > 0) {
        this.quietStopStreaks.set(entry.agentId, entry.quietStopStreak);
      }
      this.backoffHooks.onMultiplierChange?.(entry.agentId, this.stepToMultiplier(entry.step));
    }
  }

  /**
   * Operator explicitly flagged a `stale_agent` finding as false positive.
   * Bumps backoff step at most once per episode (up to step 2 = 4×).
   * Never call for `hook_disconnected`.
   */
  recordStaleFalsePositive(agentId: string): boolean {
    if (this.stoppedAgents.has(agentId) || this.backoffBumpedForEpisode.has(agentId)) return false;
    const prev = this.backoffSteps.get(agentId) ?? 0;
    const next: 0 | 1 | 2 = prev >= 2 ? 2 : ((prev + 1) as 0 | 1 | 2);
    this.backoffBumpedForEpisode.add(agentId);
    this.activeStaleEpisode.delete(agentId);
    this.quietStopStreaks.delete(agentId);
    if (next === prev) return false;
    this.backoffSteps.set(agentId, next);
    recordStaleBackoffBump('operator_fp');
    this.backoffHooks.onMultiplierChange?.(agentId, this.stepToMultiplier(next));
    this.backoffHooks.onStateChange?.();
    watchdogLogger.info('stale backoff bumped', { agentId, reason: 'operator_fp', prevStep: prev, nextStep: next });
    return true;
  }

  processEvents(agentId: string, events: AgentEvent[], opts?: { eventId?: string; origin?: EventOrigin }): void {
    // Guard: reject events for explicitly stopped agents (prevents hook watcher race)
    if (this.stoppedAgents.has(agentId)) return;

    const previousCount = this._eventCounts.get(agentId) ?? 0;
    const sequencedEvents = events.map((event, index) => ({
      ...event,
      eventSeq: previousCount + index + 1,
    } as AgentEvent));

    // Increment monotonic event counter for self-diagnostic and client-side
    // activity history merging. The sequence distinguishes repeated identical
    // hook events when the UI receives overlapping windowed snapshots.
    this._eventCounts.set(agentId, previousCount + events.length);

    // Append to existing events, capped at windowSize
    const existing = this.agentEvents.get(agentId) ?? [];
    const combined = [...existing, ...sequencedEvents];
    const capped = combined.length > this.windowSize
      ? combined.slice(combined.length - this.windowSize)
      : combined;
    this.agentEvents.set(agentId, capped);
    this.rememberTranscriptPath(agentId, sequencedEvents);

    // Update subagent tracking and bounded stale-backoff episode state (live only).
    const isLive = opts?.origin !== 'replay';
    for (const event of sequencedEvents) {
      this.updateSubagentTracking(agentId, event);
      if (!isLive) continue;
      if (event.type === 'user_prompt' || event.type === 'input_received') {
        // Operator rescue / fresh prompt disarms the episode immediately so a
        // tool call seconds later can never masquerade as autonomous recovery.
        this.activeStaleEpisode.delete(agentId);
        this.backoffBumpedForEpisode.delete(agentId);
        this.quietStopStreaks.delete(agentId);
      } else if (event.type === 'tool_use' || event.type === 'tool_result') {
        // Strict autonomous recovery: structured tool_use / tool_result only
        // (never JSONL transcript growth, which includes USER_INPUT / nudges).
        if (this.activeStaleEpisode.has(agentId) && !this.backoffBumpedForEpisode.has(agentId)) {
          const prev = this.backoffSteps.get(agentId) ?? 0;
          const next: 0 | 1 | 2 = prev >= 2 ? 2 : ((prev + 1) as 0 | 1 | 2);
          this.backoffSteps.set(agentId, next);
          this.backoffBumpedForEpisode.add(agentId);
          this.activeStaleEpisode.delete(agentId);
          this.quietStopStreaks.delete(agentId);
          recordStaleBackoffBump('autonomous_recovery');
          this.backoffHooks.onMultiplierChange?.(agentId, this.stepToMultiplier(next));
          if (next !== prev) this.backoffHooks.onStateChange?.();
          watchdogLogger.info('stale backoff bumped', { agentId, reason: 'autonomous_recovery', prevStep: prev, nextStep: next });
        }
      } else if (
        event.type === 'stop'
        && !this.activeStaleEpisode.has(agentId)
        && (event.noSubordinateWork === true || (event.noSubordinateWork !== false && !isBackgroundParkedStop(event)))
      ) {
        const curStep = this.backoffSteps.get(agentId) ?? 0;
        if (curStep > 0) {
          const streak = (this.quietStopStreaks.get(agentId) ?? 0) + 1;
          if (streak >= 3) {
            const next = (curStep - 1) as 0 | 1 | 2;
            if (next === 0) this.backoffSteps.delete(agentId);
            else this.backoffSteps.set(agentId, next);
            this.quietStopStreaks.delete(agentId);
            recordStaleBackoffDecay();
            this.backoffHooks.onMultiplierChange?.(agentId, this.stepToMultiplier(next));
            this.backoffHooks.onStateChange?.();
            watchdogLogger.info('stale backoff decayed', { agentId, prevStep: curStep, nextStep: next });
          } else {
            this.quietStopStreaks.set(agentId, streak);
          }
        }
      }
    }

    // Any live non-overlay hook event proves the session resumed, clearing any
    // OS-job hold so stale/recovery transitions stay accurate.
    const hasLiveNonOverlay = sequencedEvents.some(
      (e) => e.type !== 'notification' && e.type !== 'subagent_stop',
    );
    if (isLive && hasLiveNonOverlay) {
      this.osJobHeldAgents.delete(agentId);
    }

    // Run anomaly detection, then apply subagent-aware suppression.
    // recordSuppression fires only here (the write path), not inside the helper —
    // getEventAnomaly is read by snapshot/timer paths and would otherwise inflate
    // the counter once per snapshot tick instead of once per suppressed Stop.
    const evaluation = evaluateAnomalies(capped, agentId, this.anomalyConfig);
    const rawAnomaly = evaluation.anomaly;
    const anomaly = this.stabilizeEventAnomaly(
      agentId,
      this.withTranscriptContext(
        this.suppressIfSubagentsRunning(rawAnomaly, agentId, { markSnapshotTtlEviction: false }),
        agentId,
      ),
      opts?.eventId,
    );
    this.recordDetectionTelemetry(agentId, evaluation.checkedTypes, anomaly);
    if (rawAnomaly?.type === 'needs_input' && anomaly === null) {
      recordSuppression('needs_input', 'subagent_running');
    }

    if (anomaly) {
      this.attentionQueue.enqueue(agentId, anomaly);
      this.findingEvidenceAuditor.observe(agentId, anomaly, capped, { source: 'event' });
    } else {
      // No anomaly — remove from queue if present
      this.attentionQueue.remove(agentId);
      this.findingEvidenceAuditor.observe(agentId, null, capped, { source: 'event' });
    }
  }

  /** Fresh provider output clears a stale finding without changing turn history. */
  recordProviderProgress(agentId: string): void {
    if (this.stoppedAgents.has(agentId) || this.getEventAnomaly(agentId)) return;
    this.watchdogVerdictStreak.delete(agentId);
    this.osJobHeldAgents.delete(agentId);
    const queued = this.attentionQueue.peek(agentId);
    if (queued?.type !== 'stale_agent' && queued?.type !== 'hook_disconnected') return;
    this.attentionQueue.purge(agentId);
    this.clearSuppressionLatch(agentId, queued.type);
    this.findingEvidenceAuditor.observe(agentId, null, this.agentEvents.get(agentId) ?? []);
  }

  /**
   * Record liveness from a child-conversation hook (`child_stream`). Only
   * tracks adapters that supply a path-free `meta.canonicalChildKey` (so
   * Claude/Grok `subagent_hook` entries are never double-tracked). Never
   * closes `child_stream` entries on child `Stop`, and never creates synthetic
   * parent events.
   */
  recordChildEvent(
    agentId: string,
    _event: AgentEvent,
    meta: Pick<EventMeta, 'parentage' | 'origin' | 'writtenAtMs' | 'canonicalChildKey' | 'childFirstSeenAtMs'>,
    now: number = Date.now(),
  ): void {
    if (this.stoppedAgents.has(agentId)) return;
    if (meta.parentage !== 'child' || !meta.canonicalChildKey) return;
    const isReplay = meta.origin === 'replay';
    if (isReplay) {
      const w = meta.writtenAtMs;
      if (w === undefined || !Number.isSafeInteger(w) || w <= 0) {
        recordWrittenAtMsRejected('invalid');
        recordReplayChildSeedSkipped('missing_ts');
        return;
      }
      if (w > now) {
        recordWrittenAtMsRejected('future_skew');
        recordReplayChildSeedSkipped('missing_ts');
        return;
      }
    }
    const res = this.outstandingSubagents.recordChildEvent(agentId, meta.canonicalChildKey, {
      now,
      isReplay,
      writtenAtMs: meta.writtenAtMs,
      firstSeenAtMs: meta.childFirstSeenAtMs,
    });
    if (!res.recorded && isReplay && (res.skipReason === 'missing_ts' || res.skipReason === 'expired' || res.skipReason === 'max_expired')) {
      recordReplayChildSeedSkipped(res.skipReason);
    }
  }

  /**
   * Refresh `lastActivityAt` on an already-tracked child entry (e.g. from
   * attributed child transcript byte growth). Strictly update-only — never
   * inserts a new entry or resurrects a max-expired child.
   */
  recordSubagentActivity(agentId: string, canonicalChildKey?: string, now: number = Date.now()): void {
    if (this.stoppedAgents.has(agentId) || !canonicalChildKey) return;
    this.outstandingSubagents.recordActivity(agentId, canonicalChildKey, now);
  }

  /**
   * Register an agent with no events yet (e.g. just launched).
   * Clears any prior stopped state so relaunched agents work correctly.
   */
  registerAgent(agentId: string): void {
    this.stoppedAgents.delete(agentId);
    this.lastRecordedAnomalyFingerprint.delete(agentId);
    if (!this.agentEvents.has(agentId)) {
      this.agentEvents.set(agentId, []);
    }
  }

  /**
   * Get the anomaly derived strictly from the agent's event window.
   * Does not consult queue-only watchdog fallbacks.
   */
  getEventAnomaly(agentId: string): Anomaly | null {
    const events = this.agentEvents.get(agentId) ?? [];
    const raw = detectAnomalies(events, agentId, this.anomalyConfig);
    const anomaly = this.withTranscriptContext(this.suppressIfSubagentsRunning(raw, agentId), agentId);
    return anomaly ? this.withStableEventDetectedAt(agentId, anomaly) : null;
  }

  /**
   * Get the current anomaly for UI/state purposes.
   * Falls back to active queue anomalies so watchdog findings are visible even
   * when they are not derived from hook events.
   */
  getCurrentAnomaly(agentId: string): Anomaly | null {
    let anomaly = this.getEventAnomaly(agentId);
    const queued = this.attentionQueue.peek(agentId);
    if (anomaly) {
      if (queued && anomalyFingerprint(queued) === anomalyFingerprint(anomaly)) {
        anomaly = { ...anomaly, detectedAt: queued.detectedAt };
      }
      return anomaly;
    }
    return queued;
  }

  /**
   * Apply a watchdog verdict. Monitor is the single owner of the Anomaly union,
   * so this method — not lifecycle-timers — decides whether to enqueue, preserve,
   * or clear the finding. Returns true if something actionable happened (either
   * a finding was enqueued/suppressed, or a stale queue-only verdict was cleared),
   * which the caller uses to decide whether to broadcast a snapshot.
   *
   * Reconciliation rule (formerly `shouldClearQueueOnlyWatchdogAnomaly` in
   * lifecycle-timers): when the verdict is non-actionable (healthy/quiet/etc)
   * AND pane capture succeeded AND there is no event-derived anomaly, clear any
   * leftover queue-only finding. This matches the original predicate exactly
   * and now lives next to the state machine it reads from.
   */
  /**
   * Pure read-only predicate: true when `agentId` is actively suppressed by an
   * evidenced wait (`subagent_running` within TTL or an active OS-job hold).
   * Intentionally excludes `snooze_false_positive` and `systemic_hook_stall` so
   * those never block `hungSuspect` or the 3h hung-task reaper.
   */
  isEvidencedWaitSuppressed(agentId: string, now: number = Date.now()): boolean {
    return this.outstandingSubagents.hasFresh(agentId, now) || this.getOsJobHold(agentId, now) !== undefined;
  }

  /** Current unexpired OS-job hold details for diagnostics/UI, if held. */
  getOsJobHold(agentId: string, now: number = Date.now()): OsJobHoldState | undefined {
    const hold = this.osJobHeldAgents.get(agentId);
    if (!hold || hold.capExpiresAt <= now) return undefined;
    return { ...hold };
  }

  /**
   * Monotonic event count for Phase-3 TOCTOU validation against mid-await
   * hook ingestion during OS-job probing.
   */
  getAgentEventCount(agentId: string): number {
    return this._eventCounts.get(agentId) ?? 0;
  }

  private suppressionLatchKey(agentId: string, anomalyType: string): string {
    return `${agentId}\0${anomalyType}`;
  }

  private clearSuppressionLatch(agentId: string, anomalyType: string): void {
    this.activeSuppressionReason.delete(this.suppressionLatchKey(agentId, anomalyType));
  }

  private clearAllSuppressionLatches(agentId: string): void {
    const prefix = `${agentId}\0`;
    for (const key of this.activeSuppressionReason.keys()) {
      if (key.startsWith(prefix)) this.activeSuppressionReason.delete(key);
    }
  }

  applyWatchdogVerdict(
    agentId: string,
    verdict: WatchdogVerdict,
    options: { paneCaptureSucceeded: boolean; paneText?: string; osJobHold?: OsJobAlertHold },
  ): boolean {
    // Reject verdicts for agents unregistered mid-sweep (e.g. during Phase-2 OS-job await).
    if (this.stoppedAgents.has(agentId)) return false;
    // Explicit-literal form (rather than `isWatchdogOwnedType(verdict.status)`)
    // so TypeScript narrows the discriminated union and verdict.anomaly is
    // typed below. The literals here match WATCHDOG_OWNED_TYPES.
    const actionable = verdict.status === 'needs_input'
      || verdict.status === 'permission_blocked'
      || verdict.status === 'stale_agent'
      || verdict.status === 'hook_disconnected';

    if (actionable) {
      const rawAnomaly = this.withTranscriptContext(verdict.anomaly, agentId, { forceRefresh: true }) ?? verdict.anomaly;
      recordDetectionCheck(rawAnomaly.type);
      if (rawAnomaly.type === 'hook_disconnected') {
        this.systemicHookStall.recordVerdict(agentId);
      }
      if (rawAnomaly.type !== 'stale_agent') {
        this.osJobHeldAgents.delete(agentId);
        this.clearSuppressionLatch(agentId, 'stale_agent');
      }
      if (rawAnomaly.type !== 'hook_disconnected') {
        this.clearSuppressionLatch(agentId, 'hook_disconnected');
      }

      const latchKey = this.suppressionLatchKey(agentId, rawAnomaly.type);
      const anomaly = this.suppressIfSubagentsRunning(rawAnomaly, agentId);
      if (anomaly === null) {
        this.osJobHeldAgents.delete(agentId);
        recordSuppression(rawAnomaly.type, 'subagent_running');
        const queued = this.attentionQueue.peek(agentId);
        let purged = false;
        if (queued && isWatchdogOwnedType(queued.type) && !this.getEventAnomaly(agentId)) {
          this.attentionQueue.purge(agentId);
          purged = true;
        }
        const transitioned = this.activeSuppressionReason.get(latchKey) !== 'subagent_running';
        if (transitioned) {
          this.activeSuppressionReason.set(latchKey, 'subagent_running');
          const events = this.agentEvents.get(agentId) ?? [];
          this.findingEvidenceAuditor.observe(agentId, rawAnomaly, events, {
            source: 'watchdog_tick',
            paneText: options.paneText,
          });
          this.findingEvidenceAuditor.observe(agentId, null, events, {
            source: 'watchdog_tick',
            paneText: options.paneText,
            suppressionReason: 'subagent_running',
          });
        }
        return transitioned || purged;
      }

      // Live OS-job suppression: applies strictly to `stale_agent`, never
      // `hook_disconnected` or `permission_blocked`.
      if (rawAnomaly.type === 'stale_agent') {
        const osJobHold = options.osJobHold;
        if (osJobHold?.hold) {
          const prevHold = this.osJobHeldAgents.get(agentId);
          this.osJobHeldAgents.set(agentId, {
            reason: osJobHold.reason,
            pid: osJobHold.job?.pid ?? null,
            ageMs: osJobHold.job?.ageMs ?? 0,
            holdsGpu: osJobHold.job?.holdsGpu ?? false,
            capMs: osJobHold.capMs,
            capExpiresAt: osJobHold.capExpiresAt,
          });
          if (osJobHold.reason === 'os_job_running') {
            recordSuppression('stale_agent', 'os_job_running');
          }
          this.watchdogVerdictStreak.delete(agentId);
          const queued = this.attentionQueue.peek(agentId);
          let purged = false;
          if (queued && queued.type === 'stale_agent' && !this.getEventAnomaly(agentId)) {
            this.attentionQueue.purge(agentId);
            purged = true;
          }
          const transitioned = this.activeSuppressionReason.get(latchKey) !== osJobHold.reason;
          if (transitioned) {
            this.activeSuppressionReason.set(latchKey, osJobHold.reason);
            const events = this.agentEvents.get(agentId) ?? [];
            this.findingEvidenceAuditor.observe(agentId, rawAnomaly, events, {
              source: 'watchdog_tick',
              paneText: options.paneText,
            });
            this.findingEvidenceAuditor.observe(agentId, null, events, {
              source: 'watchdog_tick',
              paneText: options.paneText,
              suppressionReason: osJobHold.reason,
            });
            watchdogLogger.info('os_job hold entered', {
              agentId,
              reason: osJobHold.reason,
              pid: osJobHold.job?.pid ?? null,
              ageMs: osJobHold.job?.ageMs ?? 0,
              holdsGpu: osJobHold.job?.holdsGpu ?? false,
              capMs: osJobHold.capMs,
            });
          }
          return transitioned || purged || prevHold?.pid !== (osJobHold.job?.pid ?? null);
        }
        const clearedHold = this.osJobHeldAgents.get(agentId);
        if (clearedHold) {
          this.osJobHeldAgents.delete(agentId);
          watchdogLogger.info('os_job hold exited', {
            agentId,
            previousReason: clearedHold.reason,
            exitReason: osJobHold?.reason ?? 'cleared',
          });
        }
      }

      const eventAnomaly = this.getEventAnomaly(agentId);
      if (eventAnomaly) {
        this.activeSuppressionReason.delete(latchKey);
        const queued = this.attentionQueue.peek(agentId);
        this.attentionQueue.enqueue(agentId, eventAnomaly);
        return !queued
          || anomalyFingerprint(queued) !== anomalyFingerprint(eventAnomaly)
          || queued.detectedAt.getTime() !== eventAnomaly.detectedAt.getTime();
      }
      if (this.suppressionTracker?.shouldSuppress(agentId, anomaly.type)) {
        recordSuppression(anomaly.type, 'snooze_false_positive');
        const transitioned = this.activeSuppressionReason.get(latchKey) !== 'snooze_false_positive';
        this.activeSuppressionReason.set(latchKey, 'snooze_false_positive');
        return transitioned;
      }
      const streak = this.bumpWatchdogStreak(agentId, anomaly.type);
      if (WATCHDOG_DEBOUNCE_TYPES.has(anomaly.type) && streak < WATCHDOG_DEBOUNCE_MIN_STREAK) {
        this.activeSuppressionReason.delete(latchKey);
        return false;
      }
      if (this.systemicHookStall.shouldSuppress(anomaly.type)) {
        recordSuppression('hook_disconnected', SYSTEMIC_HOOK_STALL_REASON);
        const transitioned = this.activeSuppressionReason.get(latchKey) !== SYSTEMIC_HOOK_STALL_REASON;
        if (transitioned) {
          this.activeSuppressionReason.set(latchKey, SYSTEMIC_HOOK_STALL_REASON);
          const events = this.agentEvents.get(agentId) ?? [];
          this.findingEvidenceAuditor.observe(agentId, anomaly, events, {
            source: 'watchdog_tick',
            paneText: options.paneText,
          });
          this.findingEvidenceAuditor.observe(agentId, null, events, {
            source: 'watchdog_tick',
            paneText: options.paneText,
            suppressionReason: SYSTEMIC_HOOK_STALL_REASON,
          });
        }
        this.purgeSystemicHookStallSiblings(agentId, options.paneText);
        return transitioned;
      }
      this.activeSuppressionReason.delete(latchKey);
      const queuedBefore = this.attentionQueue.peek(agentId);
      this.attentionQueue.enqueue(agentId, anomaly);
      if (!queuedBefore || anomalyFingerprint(queuedBefore) !== anomalyFingerprint(anomaly)) {
        recordDetectionFire(anomaly.type);
        if (anomaly.type === 'stale_agent') {
          this.activeStaleEpisode.add(agentId);
          this.quietStopStreaks.delete(agentId);
          watchdogLogger.info('stale_agent fired', {
            agentId,
            explanation: anomaly.explanation,
          });
        }
      } else if (anomaly.type === 'stale_agent') {
        this.activeStaleEpisode.add(agentId);
      }
      this.findingEvidenceAuditor.observe(agentId, anomaly, this.agentEvents.get(agentId) ?? [], {
        source: 'watchdog_tick',
        paneText: options.paneText,
      });
      return true;
    }

    // Non-actionable verdict: break streak, end any stale episode, and clear
    // OS-job hold and suppression latches so a future independent episode can
    // escalate cleanly.
    this.watchdogVerdictStreak.delete(agentId);
    this.activeStaleEpisode.delete(agentId);
    this.backoffBumpedForEpisode.delete(agentId);
    const hadOsJobHold = this.osJobHeldAgents.delete(agentId);
    if (hadOsJobHold) {
      watchdogLogger.info('os_job hold exited', { agentId, exitReason: verdict.status });
    }
    this.clearAllSuppressionLatches(agentId);

    if (!options.paneCaptureSucceeded) return hadOsJobHold;
    const queued = this.attentionQueue.peek(agentId);
    if (!queued) return hadOsJobHold;
    const eventAnomaly = this.getEventAnomaly(agentId);
    if (eventAnomaly) return hadOsJobHold;

    if (!isWatchdogOwnedType(queued.type)) return hadOsJobHold;

    this.attentionQueue.purge(agentId);
    this.findingEvidenceAuditor.observe(agentId, null, this.agentEvents.get(agentId) ?? [], {
      source: 'watchdog_tick',
      paneText: options.paneText,
    });
    return true;
  }

  /**
   * Capture a periodic evidence observation for the current finding. The
   * watchdog owns pane capture, so lifecycle-timers calls this after each tick.
   */
  sampleFindingEvidence(agentId: string, paneText?: string, now: Date = new Date()): boolean {
    const anomaly = this.getCurrentAnomaly(agentId);
    return this.findingEvidenceAuditor.observe(agentId, anomaly, this.agentEvents.get(agentId) ?? [], {
      source: 'watchdog_tick',
      paneText,
      now,
    });
  }

  getFindingEvidenceAuditRecords(): FindingEvidenceAuditRecord[] {
    return this.findingEvidenceAuditor.getRecords();
  }

  getFindingEvidenceReviewCandidates(limit?: number): FindingEvidenceAuditRecord[] {
    return this.findingEvidenceAuditor.getReviewCandidates(limit);
  }

  /**
   * Inject a synthetic input_received event so the anomaly detector
   * sees that the user has responded and clears needs_input immediately,
   * instead of waiting for the next real hook event from Claude Code.
   * Returns true if state actually changed (finding cleared).
   *
   * Pass `source: 'keystroke'` for a raw dashboard-terminal key: the overlay
   * still clears the finding, but `isAwaitingChoice` ignores it because the
   * prompt may still be showing (issue #3516).
   */
  markInputReceived(agentId: string, opts?: { source?: 'keystroke' }): boolean {
    if (this.stoppedAgents.has(agentId)) return false;
    this.osJobHeldAgents.delete(agentId);
    // Disarm any active stale episode immediately even when `isWaiting` is
    // false (e.g. stale_agent after a tool_use), so a tool call seconds after
    // operator rescue cannot falsely bump backoff as autonomous recovery.
    this.activeStaleEpisode.delete(agentId);
    this.backoffBumpedForEpisode.delete(agentId);
    this.quietStopStreaks.delete(agentId);
    const events = this.agentEvents.get(agentId);
    if (!events) return false;

    // Only inject if the agent is actually waiting for input. Prefer the
    // derived anomaly state over the raw last event so trailing bookkeeping
    // events (for example SubagentStop after Stop) do not make a visible
    // needs_input finding impossible to clear.
    const last = events[events.length - 1];
    if (!last) return false;
    const currentAnomaly = this.getCurrentAnomaly(agentId);
    const isWaiting = last.type === 'stop'
      || last.type === 'stop_failure'
      || last.type === 'notification'
      || last.type === 'permission_request'
      || (last.type === 'tool_use' && last.toolName === 'AskUserQuestion')
      || currentAnomaly?.type === 'needs_input'
      || currentAnomaly?.type === 'permission_blocked';
    if (!isWaiting) return false;

    const syntheticEvent: AgentEvent = {
      type: 'input_received',
      sessionId: last.sessionId,
      ...(opts?.source ? { source: opts.source } : {}),
    };
    this.processEvents(agentId, [syntheticEvent]);
    return true;
  }

  /**
   * Check if an agent is currently blocked on a permission request.
   *
   * Uses the derived anomaly (same trim + AskUserQuestion exclusion as
   * `detectPermissionBlocked`) rather than the raw last event, so a trailing
   * `notification(idle_prompt)` after a permission_request does not make
   * remote approval throw "session is not permission-blocked" (#1367).
   */
  isPermissionBlocked(agentId: string): boolean {
    return this.getCurrentAnomaly(agentId)?.type === 'permission_blocked';
  }

  /**
   * Get all agent IDs that currently have a permission_blocked finding.
   */
  getPermissionBlockedAgents(): string[] {
    const blocked: string[] = [];
    for (const agentId of this.agentEvents.keys()) {
      if (this.stoppedAgents.has(agentId)) continue;
      if (this.isPermissionBlocked(agentId)) {
        blocked.push(agentId);
      }
    }
    return blocked;
  }

  /**
   * Get the current event window for an agent (read-only snapshot).
   * Useful for capturing events before unregistering (e.g., for digest generation).
   */
  getAgentEvents(agentId: string): AgentEvent[] {
    return this.agentEvents.get(agentId) ?? [];
  }

  /** Get monotonic per-agent event counts (for self-diagnostic). */
  getEventCounts(): Record<string, number> {
    return Object.fromEntries(this._eventCounts);
  }

  /**
   * Read-only retention counts for the memory ledger (issue #1612). Cheap map
   * sizes and a summed retained-event count — no payload copies — so a soak can
   * attribute RSS growth to the monitor's per-agent windows and Maps.
   */
  getRetentionMetrics(): Record<string, number> {
    let retainedEvents = 0;
    for (const events of this.agentEvents.values()) retainedEvents += events.length;
    let suppressedCompletionSignalIds = 0;
    for (const ids of this.suppressedCompletionSignalIds.values()) suppressedCompletionSignalIds += ids.size;
    const subagentRetention = this.outstandingSubagents.getRetentionMetrics();
    return {
      agents: this.agentEvents.size,
      retainedEvents,
      stoppedAgents: this.stoppedAgents.size,
      transcriptPaths: this.agentTranscriptPaths.size,
      suppressedCompletionSignalAgents: this.suppressedCompletionSignalIds.size,
      suppressedCompletionSignalIds,
      outstandingSubagentParents: this.outstandingSubagents.parentCount(),
      outstandingSubagents: this.outstandingSubagents.totalOutstanding(),
      maxExpiredChildAgents: subagentRetention.maxExpiredAgents,
      maxExpiredChildren: subagentRetention.maxExpiredEntries,
      osJobHeldAgents: this.osJobHeldAgents.size,
      activeSuppressionReasons: this.activeSuppressionReason.size,
      backoffSteps: this.backoffSteps.size,
      backoffBumpedForEpisode: this.backoffBumpedForEpisode.size,
      ttlEvictedSubagentCounts: this.ttlEvictedSubagentEventCounts.size,
      unownedDeadGraceTracked: this.agentFirstUnownedDeadAt.size,
    };
  }

  /**
   * Expose raw task records for server-side snapshot projection.
   * Monitor deliberately does not turn these into dashboard AgentState entries.
   * Pass `excludeTerminalBeforeMs` to skip aged terminal tasks BEFORE the
   * per-task clone (issue #1749 follow-up): the client snapshot path discards
   * them anyway, and cloning 800 terminal tasks per snapshot build (~78 MB of
   * transient garbage) was a heap-limit OOM driver. Raw/debug callers omit it
   * and keep full-fidelity history.
   *
   * The clone set is now bounded strictly by age + count (issue #2408): tasks
   * owning a live monitor session are NOT force-kept here. Deep-cloning the
   * whole terminal fleet every flush just to build the projection's
   * session-suppression index was pure `structuredClone` waste — the
   * projection re-applies the same cutoff/cap and drops those tasks from the
   * payload anyway. Ghost-agent suppression (a live monitor state whose owning
   * terminal task was dropped) now runs off `droppedTerminalSessions`: pass a
   * `Set` and {@link TaskStore.listTasksForSnapshot} fills it, during its
   * existing single walk, with the `tmuxSession`s of terminal tasks the bound
   * removed — no extra store scan and no clones. The projection wiring feeds it
   * to `buildSnapshotProjection`'s `suppressSessionIds`.
   */
  getTaskSnapshot(opts?: {
    excludeTerminalBeforeMs?: number;
    maxTerminalTasks?: number;
    droppedTerminalSessions?: Set<string>;
  }): Task[] {
    return this.taskStore.listTasksForSnapshot(opts);
  }

  /**
   * Non-cloning full task view for whole-fleet AGGREGATE snapshot projections
   * (e.g. project-summary counts/cost) that only READ task fields (issue #2411).
   * Returns the live store records by reference — same read-only contract as
   * {@link TaskStore.viewTasks}: callers MUST NOT mutate or retain them. Use
   * {@link getTaskSnapshot} (cloning) when detached copies are required.
   */
  getTaskSnapshotReadonly(): readonly Task[] {
    return this.taskStore.viewTasks();
  }

  /** Launches whose agent is still booting, for the snapshot's "Starting" entries. */
  getStartingLaunches(): ReturnType<TaskStore['viewStartingLaunches']> | undefined {
    return this.taskStore.viewStartingLaunches?.();
  }

  /**
   * Re-evaluate the Ralph zero-diff signal after the Ralph cycler has updated
   * loop state. Returns true when the queue was mutated (signal inserted or
   * cleared) so callers can decide whether to broadcast a new snapshot.
   *
   * No-op stub: the full anomaly signal requires additional wiring not included
   * in this recovery slice. Always returns false.
   */
  refreshRalphZeroDiffStreak(_agentId: string): boolean {
    return false;
  }

  /**
   * Remove an agent from monitoring (e.g. session completed or explicitly stopped).
   * Marks the agent as stopped so late-arriving events are silently dropped.
   */
  /**
   * Unregister every agent whose owning task is terminal AND aged past
   * `cutoffMs` (issue #1761). `agentEvents` has no other sweep: startup hook
   * replay re-populates an entry for every historical session (measured 819 on
   * a 814-task store), and reconciliation terminal paths never call
   * {@link unregisterAgent}. Left unswept, those entries (a) leak per-agent
   * retention for the life of the process, (b) make every snapshot build walk
   * hundreds of dead states, and (c) neutralize the #1760 pre-clone filter —
   * its ghost-agent guard must keep any task owning a live agentEvents key, so
   * a fully-populated map protects (and re-clones) nearly the whole store.
   *
   * Uses the same age cutoff as the snapshot payload diet: recent terminal
   * tasks keep their monitor state (and any attention findings —
   * {@link unregisterAgent} purges the attention queue, which is only safe
   * once a finding is stale). Callers pass
   * `now - SNAPSHOT_TERMINAL_TASK_MAX_AGE_MS`.
   *
   * Sweeping is TERMINAL for the entry: {@link unregisterAgent} adds the id to
   * `stoppedAgents`, and {@link processEvents} refuses to resurrect stopped
   * agents — a late hook replay after the sweep is dropped, not re-created.
   * That is deliberate (no re-sweep churn), and it is also why
   * `skipSessionIds` exists: an agent whose session is STILL ALIVE (task
   * terminal in store but the session lives on — the reaper's "leak class 2",
   * or a session deliberately spared by `KOOKR_REAP_ORPHAN_SESSIONS=false`)
   * must never be swept, or its monitoring goes permanently dark until the
   * next {@link registerAgent}. The session reaper passes its live-session
   * list here.
   *
   * Returns the number of agents unregistered.
   */
  sweepAgedTerminalAgents(cutoffMs: number, opts?: { skipSessionIds?: ReadonlySet<string> }): number {
    // Invert ownership once (O(tasks + agents)) instead of a per-agent
    // findTaskBySession scan. viewTasks is the non-cloning read view — this
    // method reads-and-drops synchronously.
    const ownerBySession = new Map<string, Task>();
    for (const task of this.taskStore.viewTasks()) {
      for (const session of task.sessions) ownerBySession.set(session.tmuxSession, task);
    }
    let swept = 0;
    for (const agentId of [...this.agentEvents.keys()]) {
      if (opts?.skipSessionIds?.has(agentId)) continue;
      const owner = ownerBySession.get(agentId);
      if (owner && isAgedTerminalTask(owner, cutoffMs)) {
        this.unregisterAgent(agentId);
        swept++;
      }
    }
    return swept;
  }

  /**
   * Unregister every agent whose session is owned by NO task in the store AND
   * is not currently live, once it has been unowned longer than `graceMs`
   * (issue #1763). This is the residual leak that {@link sweepAgedTerminalAgents}
   * cannot reach: that sweep only touches agents whose owning task is terminal
   * and aged, but startup hook replay re-registers an entry for every historical
   * session — including sessions whose task was already deleted
   * ({@link TaskStore.deleteTask}/`pruneAgedTaskRecords` unregister only a
   * deleted task's OWN sessions from the monitor, not these orphans). Left
   * unswept, each unowned entry (a) leaks per-agent retention for the life of
   * the process, and (b) is pushed un-enriched by `buildSnapshotProjection`
   * (no `sessionIndex` meta ⇒ a `taskId`-less "ghost" agent card, the exact
   * shape #1760 eliminated for the aged-terminal cause).
   *
   * Two guards keep this from racing a session's own creation:
   *  - `liveSessionIds`: a session still live in the backend is NEVER swept.
   *    A brand-new session is registered in the monitor before its task record
   *    lands but is live in tmux, so it is skipped until ownership catches up.
   *    A live orphan deliberately spared by `KOOKR_REAP_ORPHAN_SESSIONS=false`
   *    is likewise never darkened.
   *  - `graceMs`: an agent must have been *continuously* unowned AND dead for
   *    at least this long before it is swept. {@link registerAgent} creates an
   *    empty-window entry, so "no events yet" is not a reliable staleness
   *    signal — the grace clock ({@link agentFirstUnownedDeadAt}) is tracked
   *    explicitly and reset the moment the agent regains an owner OR its
   *    session is seen live again. Resetting on liveness (not just ownership)
   *    is what makes the sweep robust to a transient `listSessions()` omission:
   *    a single tick where a still-live orphan drops out of the backend
   *    enumeration cannot elapse the grace period, so it takes `graceMs` of
   *    sustained absence — not one flake — to sweep.
   *
   * Sweeping is TERMINAL (via {@link unregisterAgent} → `stoppedAgents`), which
   * is safe here precisely because the session is both unowned and dead: no
   * legitimate future events exist, and a reused session id is resurrected by
   * {@link registerAgent}. Returns the number of agents unregistered.
   */
  sweepUnownedDeadAgents(opts: {
    liveSessionIds: ReadonlySet<string>;
    graceMs: number;
    now?: number;
  }): number {
    const now = opts.now ?? Date.now();
    // Every session id referenced by ANY task, regardless of task status — an
    // agent id absent from this set has no owning task. Non-cloning read view.
    const ownedSessionIds = new Set<string>();
    for (const task of this.taskStore.viewTasks()) {
      for (const session of task.sessions) ownedSessionIds.add(session.tmuxSession);
    }
    let swept = 0;
    for (const agentId of [...this.agentEvents.keys()]) {
      // Only accumulate grace while the agent is BOTH unowned AND dead. Any
      // tick where it is owned or its session is live resets the clock, so the
      // grace period measures *continuous* sweepable time — a brand-new
      // session still registering, or a live orphan that flickers out of one
      // `listSessions()` snapshot, never banks toward the sweep.
      const sweepable = !ownedSessionIds.has(agentId) && !opts.liveSessionIds.has(agentId);
      if (!sweepable) {
        this.agentFirstUnownedDeadAt.delete(agentId);
        continue;
      }
      const firstUnownedDeadAt = this.agentFirstUnownedDeadAt.get(agentId) ?? now;
      if (!this.agentFirstUnownedDeadAt.has(agentId)) {
        this.agentFirstUnownedDeadAt.set(agentId, now);
      }
      if (now - firstUnownedDeadAt >= opts.graceMs) {
        this.unregisterAgent(agentId);
        swept++;
      }
    }
    return swept;
  }

  /**
   * Combined stale-Monitor-state sweep for the session reaper (issues #1761 +
   * #1763): unregisters agents of aged terminal tasks AND agents whose session
   * is owned by no task and not live, returning the summed count. The two
   * populations are disjoint (an owned agent is never touched by the unowned
   * sweep), so the sum is an exact unregister count. `agedTerminalCutoffMs` is
   * precomputed by the caller (`now - SNAPSHOT_TERMINAL_TASK_MAX_AGE_MS`) so
   * core stays free of the server-layer snapshot constant. Live sessions are
   * excluded from both classes.
   */
  sweepStaleAgents(opts: {
    liveSessionIds: ReadonlySet<string>;
    agedTerminalCutoffMs: number;
    unownedGraceMs: number;
    now?: number;
  }): number {
    return (
      this.sweepAgedTerminalAgents(opts.agedTerminalCutoffMs, { skipSessionIds: opts.liveSessionIds })
      + this.sweepUnownedDeadAgents({
        liveSessionIds: opts.liveSessionIds,
        graceMs: opts.unownedGraceMs,
        now: opts.now,
      })
    );
  }

  unregisterAgent(agentId: string): void {
    this.agentEvents.delete(agentId);
    this.agentFirstUnownedDeadAt.delete(agentId);
    this._eventCounts.delete(agentId);
    this.lastRecordedAnomalyFingerprint.delete(agentId);
    this.lastEventAnomaly.delete(agentId);
    this.systemicHookStall.clear(agentId);
    this.watchdogVerdictStreak.delete(agentId);
    this.findingEvidenceAuditor.deleteAgent(agentId);
    this.agentTranscriptPaths.delete(agentId);
    this.transcriptContextCache.delete(agentId);
    this.attentionQueue.purge(agentId);
    this.flushAndDeleteSubagents(agentId);
    // Per-agent retention that no other path cleans up (issue #1612): both are
    // only ever read for the same agentId, so dropping them at teardown cannot
    // affect any surviving agent's projection.
    this.suppressedCompletionSignalIds.delete(agentId);
    this.ttlEvictedSubagentEventCounts.delete(agentId);
    this.osJobHeldAgents.delete(agentId);
    this.clearAllSuppressionLatches(agentId);
    const hadBackoff = (this.backoffSteps.get(agentId) ?? 0) > 0;
    this.backoffSteps.delete(agentId);
    this.backoffBumpedForEpisode.delete(agentId);
    this.activeStaleEpisode.delete(agentId);
    this.quietStopStreaks.delete(agentId);
    this.backoffHooks.onMultiplierChange?.(agentId, 1);
    if (hadBackoff) {
      recordStaleBackoffReset();
      this.backoffHooks.onStateChange?.();
    }
    this.addStoppedAgent(agentId);
  }

  /**
   * Tombstone an agent id, keeping {@link stoppedAgents} bounded as a FIFO with
   * oldest-first eviction (see {@link MONITOR_STOPPED_AGENTS_MAX}). Re-adding an
   * id that is already present is a no-op for ordering (Set semantics), which is
   * fine: agent ids are unique per launch, so this only matters for a repeated
   * unregister of the same id and does not disturb the eviction window.
   */
  private addStoppedAgent(agentId: string): void {
    this.stoppedAgents.add(agentId);
    while (this.stoppedAgents.size > MONITOR_STOPPED_AGENTS_MAX) {
      const oldest = this.stoppedAgents.keys().next().value;
      if (oldest === undefined) break;
      this.stoppedAgents.delete(oldest);
    }
  }

  private stabilizeEventAnomaly(
    agentId: string,
    anomaly: Anomaly | null,
    eventId?: string,
  ): Anomaly | null {
    if (!anomaly) {
      this.lastEventAnomaly.delete(agentId);
      return null;
    }
    // Stamp the triggering event's correlation id (#705) before stabilizing.
    // withStableEventDetectedAt keeps the FIRST occurrence's id for a persisting
    // finding (same fingerprint), so the lineage id points at the event that
    // originally raised the finding and is stable across replay/reconnect.
    const stamped = eventId !== undefined ? { ...anomaly, eventId } : anomaly;
    const stable = this.withStableEventDetectedAt(agentId, stamped);
    this.lastEventAnomaly.set(agentId, stable);
    return stable;
  }

  private rememberTranscriptPath(agentId: string, events: AgentEvent[]): void {
    for (const event of events) {
      if (
        (event.type === 'session_start' || event.type === 'stop' || event.type === 'stop_failure')
        && event.transcriptPath
      ) {
        if (this.agentTranscriptPaths.get(agentId) !== event.transcriptPath) {
          this.transcriptContextCache.delete(agentId);
        }
        this.agentTranscriptPaths.set(agentId, event.transcriptPath);
      }
    }
  }

  private withTranscriptContext(
    anomaly: Anomaly | null,
    agentId: string,
    options?: { forceRefresh?: boolean },
  ): Anomaly | null {
    if (!anomaly) return null;
    if (!findingTranscriptContextEnabled()) return anomaly;
    if (anomaly.type !== 'needs_input' && anomaly.type !== 'stale_agent') return anomaly;
    if (anomaly.transcriptContext?.lastAssistantMessage) return anomaly;

    const transcriptPath = this.agentTranscriptPaths.get(agentId);
    if (!transcriptPath) return anomaly;

    const eventCount = this._eventCounts.get(agentId) ?? 0;
    const now = Date.now();
    const cached = !options?.forceRefresh ? this.transcriptContextCache.get(agentId) : undefined;
    // Reuse cached transcript reads across high-frequency snapshot ticks (16–250ms),
    // but expire both non-null (5s) and null (2s) entries so a multi-turn transcript
    // that finishes flushing shortly after Stop self-corrects without waiting for
    // another hook event.
    const cacheTtlMs = cached?.message !== null ? 5_000 : 2_000;
    let message: ReturnType<typeof lastAssistantMessage>;
    if (
      cached
      && cached.transcriptPath === transcriptPath
      && cached.eventCount === eventCount
      && now - cached.checkedAtMs < cacheTtlMs
    ) {
      message = cached.message;
    } else {
      message = lastAssistantMessage(transcriptPath);
      this.transcriptContextCache.set(agentId, {
        transcriptPath,
        eventCount,
        message,
        checkedAtMs: now,
      });
    }
    if (!message) return anomaly;

    return {
      ...anomaly,
      transcriptContext: {
        lastAssistantMessage: message,
      },
    };
  }

  private withStableEventDetectedAt(agentId: string, anomaly: Anomaly): Anomaly {
    const previous = this.lastEventAnomaly.get(agentId);
    if (!previous || anomalyFingerprint(previous) !== anomalyFingerprint(anomaly)) return anomaly;
    // Preserve both the first-seen detectedAt and the first-seen correlation id
    // (#705) so a finding that persists across snapshot/read ticks keeps a
    // stable lineage id even though those read paths don't carry a fresh one.
    return {
      ...anomaly,
      detectedAt: previous.detectedAt,
      ...(previous.eventId !== undefined ? { eventId: previous.eventId } : {}),
    };
  }

  // Event-path detection telemetry. The watchdog path records its own
  // check/fire counts inline in applyWatchdogVerdict (it dedups fires on a
  // queue-transition fingerprint rather than this method's
  // lastRecordedAnomalyFingerprint), so the two idioms are intentional, not drift.
  private recordDetectionTelemetry(
    agentId: string,
    checkedTypes: AnomalyType[],
    anomaly: Anomaly | null,
  ): void {
    for (const type of checkedTypes) {
      recordDetectionCheck(type);
    }

    if (!anomaly) {
      this.lastRecordedAnomalyFingerprint.delete(agentId);
      return;
    }

    const fingerprint = anomalyFingerprint(anomaly);
    if (this.lastRecordedAnomalyFingerprint.get(agentId) === fingerprint) return;

    recordDetectionFire(anomaly.type);
    this.lastRecordedAnomalyFingerprint.set(agentId, fingerprint);
  }

  /**
   * Subagents that agents have started and not yet finished, across the whole
   * fleet, for the fleet vitals readout. Approximate by nature: an entry whose
   * SubagentStop was lost stays counted until its 30-minute TTL passes.
   */
  getFleetSubagentCount(now: number = Date.now()): number {
    return this.outstandingSubagents.totalFresh(now);
  }

  /**
   * Forward one event into the outstanding-subagent tracker. session_end flushes
   * via {@link flushAndDeleteSubagents} so orphan telemetry stays on the Monitor
   * write path; start/stop/zero-background Stop live in the tracker.
   */
  private updateSubagentTracking(agentId: string, event: AgentEvent): void {
    if (event.type === 'session_end') {
      this.flushAndDeleteSubagents(agentId);
      return;
    }
    this.outstandingSubagents.updateFromEvent(agentId, event);
  }

  /**
   * Drop the outstanding-subagent map for an agent. If non-empty, increment the
   * orphan counter (these are subagents whose SubagentStop never arrived). Single
   * idempotent helper so the dual cleanup paths (session_end and unregisterAgent)
   * cannot double-count.
   */
  private flushAndDeleteSubagents(agentId: string): void {
    const flushed = this.outstandingSubagents.flushDetailed(agentId);
    if (flushed.total > 0) {
      recordSubagentOrphans(flushed.total, 1, {
        subagentHook: flushed.subagentHook,
        childStream: flushed.childStream,
      });
    }
  }

  /**
   * Drop subagent entries older than the tracker TTL. Caps suppression duration
   * when SubagentStop is lost (SIGKILL, watcher drop). Returns surviving size.
   *
   * `child_stream` TTL evictions never latch `suppressedCompletionSignalIds` so
   * an orphaned `agy` child never permanently masks `completed_turn`.
   */
  private evictStaleSubagents(
    agentId: string,
    now: number,
    options: { markSnapshotTtlEviction?: boolean } = {},
  ): number {
    const res = this.outstandingSubagents.evictStaleDetailed(agentId, now);
    if (res.evicted > 0) {
      recordSubagentTtlEviction(res.evicted, {
        subagentHook: res.subagentHookEvicted,
        childStreamIdle: res.childStreamIdleEvicted,
        childStreamMax: res.childStreamMaxEvicted,
      });
      if ((options.markSnapshotTtlEviction ?? true) && res.subagentHookEvicted > 0) {
        this.ttlEvictedSubagentEventCounts.set(agentId, this._eventCounts.get(agentId) ?? 0);
      }
    }
    return res.remaining;
  }

  /**
   * Suppress watchdog-routed anomaly types when one or more background subagents
   * are still running for the agent. Policy lives in
   * {@link OutstandingSubagentTracker.suppressIfRunningDetailed}; this wrapper
   * records split TTL telemetry and remains free of recordSuppression so it can
   * be called from both write and read paths.
   */
  private suppressIfSubagentsRunning(
    anomaly: Anomaly | null,
    agentId: string,
    options: { markSnapshotTtlEviction?: boolean } = {},
  ): Anomaly | null {
    const result = this.outstandingSubagents.suppressIfRunningDetailed(anomaly, agentId, Date.now());
    if (result.evicted > 0) {
      recordSubagentTtlEviction(result.evicted, {
        subagentHook: result.subagentHookEvicted,
        childStreamIdle: result.childStreamIdleEvicted,
        childStreamMax: result.childStreamMaxEvicted,
      });
      if ((options.markSnapshotTtlEviction ?? true) && result.subagentHookEvicted > 0) {
        this.ttlEvictedSubagentEventCounts.set(agentId, this._eventCounts.get(agentId) ?? 0);
      }
    }
    return result.anomaly;
  }

  /**
   * Advance the agent's consecutive same-type actionable verdict streak and
   * return the new count. A verdict of a different type restarts the streak
   * at 1; non-actionable verdicts delete the entry (see applyWatchdogVerdict).
   */
  private bumpWatchdogStreak(agentId: string, type: string): number {
    const prev = this.watchdogVerdictStreak.get(agentId);
    const count = prev && prev.type === type ? prev.count + 1 : 1;
    this.watchdogVerdictStreak.set(agentId, { type, count });
    return count;
  }

  /**
   * Purge every *sibling* queued `hook_disconnected` finding (systemic-stall
   * cleanup) and resolve each with a matching {@link SYSTEMIC_HOOK_STALL_REASON}
   * audit record so no agent's finding vanishes silently from the review
   * pipeline. The candidate (caller's agent) is purged too — its own resolution
   * record is emitted by the caller — so a re-firing candidate is not
   * double-counted. Side-effectful queue/audit work stays on Monitor; the pure
   * suppress decision lives in {@link SystemicHookStallTracker}.
   */
  private purgeSystemicHookStallSiblings(candidateAgentId: string, paneText?: string): void {
    for (const { agentId, anomaly } of this.attentionQueue.inspectActive()) {
      if (anomaly.type !== 'hook_disconnected') continue;
      this.attentionQueue.purge(agentId);
      if (agentId === candidateAgentId) continue;
      this.activeSuppressionReason.set(
        this.suppressionLatchKey(agentId, 'hook_disconnected'),
        SYSTEMIC_HOOK_STALL_REASON,
      );
      this.findingEvidenceAuditor.observe(agentId, null, this.agentEvents.get(agentId) ?? [], {
        source: 'watchdog_tick',
        paneText,
        suppressionReason: SYSTEMIC_HOOK_STALL_REASON,
      });
    }
  }

  /**
   * Derive the agent's current turn state for the snapshot.
   *
   * A parent agent that emitted `Stop` while a background subagent is still
   * running has not really finished its turn — work is ongoing — so report
   * `running` instead of `completed_turn`. This mirrors the needs_input
   * suppression in {@link suppressIfSubagentsRunning} so the turn-state badge
   * and the anomaly state stay consistent.
   */
  private deriveTurnStateForSnapshot(agentId: string, events: AgentEvent[]): TurnState {
    const turnState = deriveTurnState(events);
    // Only `subagent_hook` entries latch `suppressedCompletionSignalIds` on TTL
    // expiry; dead/orphaned `child_stream` entries must never permanently mask
    // `completed_turn`.
    const subagentHookBeforeEviction = this.outstandingSubagents.sizeBySource(agentId, 'subagent_hook');
    const remainingAfterEviction = this.evictStaleSubagents(agentId, Date.now());
    if (turnState === 'completed_turn' && remainingAfterEviction > 0) {
      return 'running';
    }
    const latestCompletionSignal = turnState === 'completed_turn'
      ? this.deriveLatestCompletionSignalForAgent(agentId, events)
      : undefined;
    const ttlEvictedAtEventCount = this.ttlEvictedSubagentEventCounts.get(agentId);
    this.ttlEvictedSubagentEventCounts.delete(agentId);
    const ttlEvictedBeforeProjection = ttlEvictedAtEventCount === (this._eventCounts.get(agentId) ?? 0);
    if (
      turnState === 'completed_turn'
      && (subagentHookBeforeEviction > 0 || ttlEvictedBeforeProjection)
      && remainingAfterEviction === 0
    ) {
      if (latestCompletionSignal) this.rememberSuppressedCompletionSignal(agentId, latestCompletionSignal.id);
      return 'running';
    }
    if (
      turnState === 'completed_turn'
      && latestCompletionSignal
      && this.isSuppressedCompletionSignal(agentId, latestCompletionSignal.id)
    ) {
      return 'running';
    }
    return turnState;
  }

  private deriveLatestCompletionSignalForAgent(agentId: string, events: AgentEvent[]): LatestCompletionSignal | undefined {
    return deriveLatestCompletionSignal({
      taskId: this.taskStore.findTaskIdBySession(agentId) ?? agentId,
      agentId,
      taskStatus: 'inProgress',
      events,
    });
  }

  private shouldSuppressSnapshotNeedsInput(agentId: string, events: AgentEvent[], anomaly: Anomaly | null): boolean {
    if (anomaly?.type !== 'needs_input') return false;
    const latestCompletionSignal = this.deriveLatestCompletionSignalForAgent(agentId, events);
    return latestCompletionSignal !== undefined
      && this.isSuppressedCompletionSignal(agentId, latestCompletionSignal.id);
  }

  private rememberSuppressedCompletionSignal(agentId: string, signalId: string): void {
    let ids = this.suppressedCompletionSignalIds.get(agentId);
    if (!ids) {
      ids = new Set();
      this.suppressedCompletionSignalIds.set(agentId, ids);
    }
    ids.add(signalId);
    // Bound the set: evict oldest ids (Set preserves insertion order) so a
    // long-lived agent cannot accumulate them without limit (issue #1612).
    while (ids.size > MAX_SUPPRESSED_COMPLETION_SIGNAL_IDS) {
      const oldest = ids.values().next().value;
      if (oldest === undefined) break;
      ids.delete(oldest);
    }
  }

  private isSuppressedCompletionSignal(agentId: string, signalId: string): boolean {
    return this.suppressedCompletionSignalIds.get(agentId)?.has(signalId) ?? false;
  }

  private buildAgentState(agentId: string, events: AgentEvent[], now: number = Date.now()): MonitorAgentState {
    const turnState = this.deriveTurnStateForSnapshot(agentId, events);
    const currentAnomaly = this.getCurrentAnomaly(agentId);
    const anomaly = this.shouldSuppressSnapshotNeedsInput(agentId, events, currentAnomaly)
      ? null
      : currentAnomaly;
    const state: MonitorAgentState = {
      agentId,
      events,
      anomaly,
      turnState,
      lastEventSeq: events.at(-1)?.eventSeq ?? 0,
    };
    const sessionHealth = this.sessionHealthProvider?.(agentId, turnState);
    if (sessionHealth) state.sessionHealth = sessionHealth;
    const findingEvidenceAudit = this.findingEvidenceAuditor.getActiveRecord(agentId);
    if (findingEvidenceAudit) state.findingEvidenceAudit = findingEvidenceAudit;

    // Mark snoozed agents so the frontend can filter them from findings
    const snoozedUntil = this.attentionQueue.getSnoozedUntil(agentId);
    if (snoozedUntil !== null) {
      state.snoozedUntil = snoozedUntil;
    }

    // Mark suppressed agents — hidden when an active non-liveness finding exists
    if (this.suppressionTracker?.isSuppressed(agentId)) {
      const hasActiveNonLiveness = anomaly !== null
        && anomaly.type !== 'stale_agent'
        && anomaly.type !== 'hook_disconnected';
      if (!hasActiveNonLiveness) {
        state.suppressed = true;
      }
    }

    const osJobHold = this.getOsJobHold(agentId, now);
    if (osJobHold) state.osJobHold = osJobHold;
    const backoffStep = this.backoffSteps.get(agentId) ?? 0;
    if (backoffStep > 0) state.backoffStep = backoffStep;
    const staleReason = anomaly === null
      ? (this.activeSuppressionReason.get(this.suppressionLatchKey(agentId, 'stale_agent'))
        ?? this.activeSuppressionReason.get(this.suppressionLatchKey(agentId, 'hook_disconnected')))
      : undefined;
    if (staleReason) state.suppressionReason = staleReason;

    return state;
  }

  /**
   * Get raw live monitor state for one known agent.
   *
   * Preserves `getSnapshot().find(...)` semantics for missing agents by
   * returning undefined when the agent has no live event window.
   */
  getAgentState(agentId: string, now: number = Date.now()): MonitorAgentState | undefined {
    const events = this.agentEvents.get(agentId);
    if (events === undefined) return undefined;
    return this.buildAgentState(agentId, events, now);
  }

  /**
   * Return the live turn state without building a MonitorAgentState. Server-side
   * diagnostics use this to keep REST projections aligned with WebSocket
   * snapshots without recursively asking the health provider for a snapshot.
   */
  /**
   * True when the agent is sitting on a choice dialog: a pending
   * `PermissionRequest` (tool approval, or Claude Code's AskUserQuestion menu)
   * or an unanswered `AskUserQuestion` tool call. Typing text + Enter there
   * selects the highlighted option, so input paths refuse instead (issue
   * #3513). Event-derived rather than screen-scraped: the pane capture is ring
   * history, where a dismissed menu lingers.
   *
   * The dialog closes on any later hook event other than the trimmed
   * overlays (for example `tool_result`, `tool_error`, `user_prompt`, `stop`,
   * or a new tool use), or on an `input_received` overlay recorded for a
   * deliberate answer (approve/deny button, remote or Telegram approval).
   * Overlays tagged `source: 'keystroke'` are ignored: a raw dashboard-terminal
   * key such as an arrow may leave the menu on screen, and treating it as an
   * answer would let the next reply's Enter pick the highlighted option
   * (issue #3516). They still clear the dashboard's permission_blocked finding.
   */
  isAwaitingChoice(agentId: string): boolean {
    return this.getLiveChoiceEvent(agentId) !== undefined;
  }

  /**
   * The hook event behind a live choice dialog (see {@link isAwaitingChoice}), or
   * undefined when none is open: a `permission_request`, or the unanswered
   * `AskUserQuestion` `tool_use`. Callers that answer the dialog read its
   * question and options from this event.
   */
  getLiveChoiceEvent(agentId: string): AgentEvent | undefined {
    const events = this.agentEvents.get(agentId);
    if (!events || this.stoppedAgents.has(agentId)) return undefined;
    const answerEvents = events.filter(
      (event) => !(event.type === 'input_received' && event.source === 'keystroke'),
    );
    const { effectiveEvent } = deriveTurnStateDetails(answerEvents);
    if (!effectiveEvent) return undefined;
    if (effectiveEvent.type === 'permission_request') return effectiveEvent;
    return effectiveEvent.type === 'tool_use' && effectiveEvent.toolName === 'AskUserQuestion' ? effectiveEvent : undefined;
  }

  /**
   * Subagents this session started that have not reported back, WITHOUT the
   * stale-subagent TTL eviction the snapshot applies. For callers that must not
   * act on an agent while any of its workers might still be running (the
   * playbook-chain idle backstop).
   */
  getOutstandingSubagentCount(agentId: string): number {
    return this.outstandingSubagents.size(agentId);
  }

  getLiveTurnState(agentId: string): TurnState | undefined {
    const events = this.agentEvents.get(agentId);
    if (events === undefined) return undefined;
    return this.deriveTurnStateForSnapshot(agentId, events);
  }

  /**
   * Get raw live monitor state for all known agents.
   *
   * This is intentionally limited to event/anomaly/queue-derived state. The
   * server snapshot use case owns task metadata enrichment and synthetic
   * pending/terminal entries.
   */
  getSnapshot(now: number = Date.now()): MonitorAgentState[] {
    const states: MonitorAgentState[] = [];
    for (const [agentId, events] of this.agentEvents) {
      states.push(this.buildAgentState(agentId, events, now));
    }
    return states;
  }
}
