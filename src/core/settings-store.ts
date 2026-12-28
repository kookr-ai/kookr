import { readFile } from 'node:fs/promises';
import {
  DEFAULT_AGENT_TYPE,
  ROUND_ROBIN_AGENT_TYPE,
  normalizeAgentSelection,
  isValidEffortForAgent,
  effortLevelsForAgent,
  AVAILABLE_AGENT_TYPES,
  isAgentType,
  type AgentSelection,
  type AgentType,
  type AgentEffortMap,
} from './agent-types.js';
import {
  DEFAULT_REAP_GRACE_SECONDS,
  clampReapGraceSeconds,
} from './reap-warning-coordinator.js';
import {
  DEFAULT_FAA_ACK_REAP_DEADLINE_MS,
  DEFAULT_FAA_ACK_REAP_GRACE_SECONDS,
  clampFaaAckReapDeadlineMinutes,
} from './finished-awaiting-ack-reaper.js';
import { atomicWriteFile } from './persistence-utils.js';
import {
  validateShortcutBindingOverrides,
  type PlatformShortcutBindingOverrides,
} from '../shared/contracts/shortcut-bindings.js';
import { validateQuietHours, type QuietHoursWindow } from '../shared/contracts/quiet-hours.js';
import { DEFAULT_ASK_REMINDERS, validateAskReminders, type AskReminderSchedule } from '../shared/contracts/asks.js';
import {
  validateReplySnippets,
  type ReplySnippet,
} from '../shared/contracts/reply-snippets.js';
import { isLucySaysMutableKind, type LucySaysMutableKind } from '../shared/contracts/lucy-says.js';
import { DEFAULT_LUCY_AUTONOMY, isLucyAutonomy, type LucyAutonomy } from '../shared/contracts/lucy-launch.js';
import {
  DEFAULT_LUCY_PERMISSION_NOTICE_AFTER_SECONDS,
  MAX_LUCY_PERMISSION_NOTICE_AFTER_SECONDS,
} from '../shared/contracts/lucy-permission.js';
import { isSpeakVoiceId, type SpeakVoiceId, type VerbosityScale } from '../shared/contracts/speech.js';
import { QUOTA_NO_HEADROOM_UTILIZATION } from './quota-headroom-admission.js';

export type { QuietHoursWindow } from '../shared/contracts/quiet-hours.js';
export { isWithinQuietHours } from '../shared/contracts/quiet-hours.js';
export type { ReplySnippet } from '../shared/contracts/reply-snippets.js';
export { MAX_REPLY_SNIPPETS } from '../shared/contracts/reply-snippets.js';

const VERBOSITY_VALUES: readonly VerbosityScale[] = ['terse', 'brief', 'medium', 'detailed'];
const DEFAULT_VERBOSITY: VerbosityScale = 'medium';

export interface KookrSettings {
  githubPollingEnabled: boolean;
  githubPollingIntervalSec: number;
  autoWatchOssSources: boolean;
  watchdogStaleThresholdSec: number;
  repeatedErrorThreshold: number;
  maxActiveTasks: number;
  /** Default checkbox value for task-owned worktree cleanup on completion. */
  cleanupWorktreeOnComplete: boolean;
  /**
   * Pre-selected agent for new tasks when no explicit agent is supplied. May
   * be the `round-robin` sentinel — the launch service resolves that to a
   * concrete agent per launch (see {@link roundRobinIndex}).
   */
  defaultAgentType: AgentSelection;
  /**
   * Agents that must never be chosen as *automatic* substitutes (issue #2001).
   * An explicit pin / launch request for a listed agent still launches when
   * that agent is healthy. Default denies silent `codex-cli` landings under
   * schedule fallback or plan-quota rotation — park instead when no allowed
   * substitute remains. Empty array = no denylist filter.
   */
  disallowAgentFallback: AgentType[];
  /**
   * When non-empty, only these agents may be chosen as automatic substitutes
   * (issue #2001). Empty = unrestricted (subject to {@link disallowAgentFallback}).
   * Explicit pins are not filtered by this list.
   */
  agentFallbackAllowlist: AgentType[];
  /**
   * Coding agents that must never spawn (issue #3025) — dashboard, CLI,
   * schedules, child tasks, round-robin, and migration. Stronger than
   * {@link disallowAgentFallback}: an explicit pin is also refused. Empty =
   * nothing blacklisted. Existing in-flight sessions are not auto-killed.
   */
  blacklistedAgentTypes: AgentType[];
  /**
   * Utilization percentage (0–100) at/above which the plan-quota admission
   * gate treats the Anthropic window as exhausted and denies (then rotates)
   * claude-code launches (issue #2185). `0` disables the gate entirely so
   * explicit and default claude-code launches are always admitted regardless
   * of window utilization. Default {@link QUOTA_NO_HEADROOM_UTILIZATION}.
   */
  quotaHeadroomThreshold: number;
  /**
   * Rotation cursor for the `round-robin` default agent. Holds the index of
   * the *next* launch in the rotation; advanced and persisted on every
   * round-robin launch so the alternation survives a server restart.
   */
  roundRobinIndex: number;
  /**
   * Sparse keyboard shortcut overrides by frontend platform bucket. Missing
   * actions use platform defaults; empty/invalid values are ignored.
   */
  shortcutBindings: PlatformShortcutBindingOverrides;
  /**
   * Default verbosity level for speak-agent summaries. Out-of-range values
   * clamp to `'medium'` and emit a warning. Consumed by the speak route's
   * summarizer (see docs/rfc/rfc-speak-agent-summary-v2.md).
   */
  speakVerbosity: VerbosityScale;
  /**
   * Voice the speech service renders spoken clips in. Absent means "use the
   * install default" (`TTS_VOICE`). Unknown values are dropped with a warning.
   * Read live, so a change applies to the next clip. Clear by omitting it.
   */
  speakVoice?: SpeakVoiceId;
  /**
   * How much confirmation Lucy needs before she launches a task (issue #3676):
   * `careful` (tasks she launches always ask permission), `balanced` (a card and a
   * "go"; tasks run as a Launch-tab launch does) or `hands-off` (no card, every
   * permission bypassed). Absent means `balanced`. Read on the server at launch time,
   * and changed only here: Lucy has no way to change it.
   */
  lucyAutonomy?: LucyAutonomy;
  /**
   * How long (seconds) a task's agent waits on a permission prompt before Lucy shows
   * its card and says so (issue #3932). Absent means 60; 0 turns these notices off.
   * Whole seconds, at most one hour; anything else is dropped with a warning. Read live. At 300 or
   * more the card's Approve once / Deny have already passed the 5-minute dashboard binding limit.
   */
  lucyPermissionNoticeAfterSeconds?: number;
  /**
   * The kinds of unprompted line (`lucy_says`) Lucy no longer writes ("Less like this", issue #4183).
   * Absent means none. Unknown kinds are dropped with a warning. Read live. The briefing and the
   * findings panel still cover a muted kind. Changed through `POST /api/lucy/says-mute`.
   */
  lucySaysMutedKinds?: LucySaysMutableKind[];
  /**
   * Opt-in automatic Claude account failover (issues #4240, #4233). The ordered
   * list of registered Claude account names a claude-code task may be moved to
   * when the account it runs on reports a usage limit. Absent or empty means
   * the feature is off, and only the accounts listed here are ever used (Kookr
   * never spends a subscription the operator did not choose). Names are
   * trimmed and de-duplicated; a name that is not registered is skipped at
   * switch time, not here. Read live.
   */
  claudeAccountFailoverOrder?: string[];
  /**
   * Keep a local JSONL log of what the avatar ("Lucy") says and how the operator
   * reacts (`<kookrDir>/lucy-interactions.jsonl`, issue #3605). Default true; the
   * file never leaves this machine. When false nothing is written. Read live.
   */
  lucyInteractionLog: boolean;
  /**
   * Rolling 30-day USD spend ceiling for Lucy before turns fall back to offline
   * board mode (issue #4390). Undefined uses `KOOKR_LUCY_MONTHLY_BUDGET_USD` or
   * $20.00. Read live.
   */
  lucyMonthlyBudgetUsd?: number;
  /**
   * Current-UTC-day burst USD ceiling that puts Lucy into eco mode (issue #4390).
   * Undefined uses `KOOKR_LUCY_DAILY_BURST_BUDGET_USD` or $2.00. Read live.
   */
  lucyDailyBurstBudgetUsd?: number;
  /**
   * Per-agent-type reasoning-effort default (#681). Maps an agent type to the
   * effort level its spawned sessions launch at (claude-code → `--effort`;
   * codex-cli → `-c model_reasoning_effort`). Sparse by design: a missing
   * agent key means "no override" — the agent CLI / model uses its own default
   * effort. A per-task `effort` override (POST /api/tasks / `kookr-spawn
   * --effort`) wins over this map. Invalid (agent, level) pairs are dropped
   * with a warning during validation.
   */
  agentEffort: AgentEffortMap;
  /**
   * Recurring quiet-hours windows. While local time falls inside any window the
   * frontend auto-suppresses chimes and desktop notifications (reusing the DND
   * path) and resumes automatically afterward. Empty = no scheduled silencing.
   */
  quietHours: QuietHoursWindow[];
  /**
   * When an unanswered `kookr ask` question is brought back to the operator on Telegram, as a reply
   * to the question (issue #3929). Held back during `quietHours`. `afterMinutes: []` turns reminders off.
   */
  askReminders: AskReminderSchedule;
  /**
   * User-managed canned replies for the response composer. The frontend only
   * inserts these into the draft; it never sends them automatically.
   */
  replySnippets: ReplySnippet[];
  /**
   * Delay, in minutes, that an opted-in task's `completion_ready` signal stays
   * pending before Kookr auto-closes the task (see
   * docs/reference/auto-close-on-signal.md). Only affects tasks with
   * `autoCloseOnSignal` enabled; the manual-review banner is unaffected. The
   * liveness tick reads this live, so a change takes effect without a restart.
   */
  autoCloseCompletionReadyDelayMin: number;
  /**
   * TTL (minutes), issue #1526 Phase A / FM5: how long a `completion_ready`
   * signal can sit unacknowledged — including ask-first tasks that
   * {@link autoCloseCompletionReadyDelayMin} deliberately never touches —
   * before Kookr escalates and closes the task anyway so it stops holding a
   * concurrency slot forever. Distinct from `autoCloseCompletionReadyDelayMin`
   * on purpose: that setting's documented contract is "only affects
   * autoCloseOnSignal tasks", so a short value there must never silently
   * start closing ask-first review-required work. See
   * docs/adr and core/completion/completion-ready-cleanup.ts `classifyCompletionReadyClosePolicy`.
   *
   * Accepted risk (issue #1526 Phase A review): this deliberately overrides
   * ask-first review for ANY task past the TTL, including one a human
   * happens to be mid-review on. Accepted for this incident — the operator
   * explicitly wants the drained tasks closed, and worktree cleanup already
   * preserves dirty/unmerged worktrees, so no work is lost even if review
   * hadn't finished.
   */
  completionReadyTtlMinutes: number;
  /**
   * Hung-task reaper (issue #1526 Phase A / FM6). When enabled, a task whose
   * agent has had zero hook events, zero pane-content change, and zero token
   * activity for {@link hungTaskReapMinutes} is treated as hung: its session
   * is killed, the task transitions to `terminated`, and its slot is freed.
   * Excludes any task with a pending signal or that the watchdog classifies
   * as waiting on the user/a permission — see hung-task-reaper.ts.
   *
   * Accepted risk (issue #1526 Phase A review): this ships enabled-by-default
   * directly onto the live incident. Accepted — a 3h all-channels-silent bar
   * is conservative, and the operator wants the hung task (20e2ddbd) reaped
   * automatically rather than requiring a manual opt-in first.
   */
  hungTaskReapEnabled: boolean;
  /** Minutes of total silence (all liveness channels) before a task is reaped. */
  hungTaskReapMinutes: number;
  /**
   * Grace-period warning before a hung-task reap (RFC
   * rfc-reap-grace-warning.md). When enabled, a reap-eligible task is first
   * WARNED (a countdown surfaces in the dashboard with a "Keep it alive"
   * button, and a task a live dashboard has open is auto-held) and only reaped
   * once the countdown elapses. This is an INDEPENDENT kill switch: setting it
   * false makes the reaper behave exactly as before (immediate reap), without
   * disabling the reaper itself ({@link hungTaskReapEnabled}) — the rollback
   * lever if the warned phase ever misbehaves.
   */
  hungTaskReapWarningEnabled: boolean;
  /** Seconds of countdown between the warning and the reap (10–600). */
  hungTaskReapGraceSeconds: number;
  /**
   * Hard ceiling (seconds) on a single adapter launch (issue #1526 Phase C /
   * #1528, #2766). Fresh launches, pending promotion, and Ralph
   * `launchFreshTaskSession` relaunches race `adapter.launch()` against this
   * timeout and abort a shared AbortSignal so adapters stop session-create
   * and prompt delivery. On expiry the launch fails with `LaunchTimeoutError`.
   * New-task launches dispose the task and release its reservation; a Ralph
   * relaunch leaves the existing task in place. Read via a live getter, so a
   * settings change applies to the next launch without a restart.
   */
  launchTimeoutSeconds: number;
  /**
   * Dead-man switch window (minutes) for scheduled-task starvation (issue
   * #1526 Phase C). If fires were due within this window but no scheduled
   * execution was dispatched or completed — or any enabled schedule's last 3
   * consecutive outcomes are capacity/dispatch failures — the scheduler tick
   * raises one operational `alert` (severity warning) per starvation episode.
   * Alert-only by design in this phase: no self-heal action is taken.
   */
  deadManScheduleMinutes: number;
  /**
   * Per-schedule liveness stale-alarm floor (minutes) — issue #2694. An enabled
   * schedule is flagged "dark" when it has left NO execution-ledger activity for
   * longer than max(its cron cadence × 2, this floor). Complements the
   * fleet-wide dead-man switch, which misses a single silent schedule when
   * healthy siblings keep firing. Alert-only. Set to 0 to disable the alarm.
   */
  staleScheduleAlarmMinutes: number;
  /**
   * Bounded provider-park-age alarm (minutes) — issue #3034. An enabled schedule
   * that has recorded `skipped_provider_paused` continuously (a trailing run of
   * ≥ 2 parks with no successful fire or other outcome in between) for longer
   * than this age raises ONE operator alert (severity warning), then a matching
   * recovery alert when the park clears. The park stays non-incrementing and the
   * schedule is NOT auto-paused (the #1894 guarantee holds) — only the alarm
   * changes. Fills the observability gap where a stuck provider/quota signal
   * parks a schedule silently and permanently (neither the dead-man switch nor
   * the #2694 liveness alarm reports it). Alert-only. Set to 0 to disable.
   *
   * Note: park age is measured from the oldest park row still retained in the
   * schedule's execution ledger, which is capped (MAX_LEDGER_ENTRIES = 500). A
   * fast-cadence schedule that parks every tick retains only about
   * `500 × cadence` of park history, so the detectable age saturates near that
   * span. The 360m default is safe for a minute-cadence schedule (~8.3h span);
   * raising this well above a schedule's retained span means the alarm can
   * never trip for that schedule (conservative — it never false-fires).
   */
  providerParkAlarmMinutes: number;
  /**
   * Per-schedule consecutive-failure alert threshold (issue #1665). When a
   * schedule's `consecutiveFailures` counter crosses this value (only a
   * genuine launch / timeout / task failure increments it; a `completed` run
   * resets it; healthy skips leave it unchanged), the schedule service emits
   * one operational `alert`
   * (severity warning) through the dashboard alert channel, and a matching
   * `info` recovery alert when the schedule next completes. Read via a live
   * getter so a settings change applies to the next recorded run.
   */
  scheduleFailureAlertThreshold: number;
  /**
   * Pending-queue depth limit (issue #1526 Phase C / C3, FM3). During the
   * 2026-07-24 deadlock POST /api/tasks accepted unbounded creation: every
   * over-cap launch silently pended, so a runaway burst looked successful to
   * the caller while its tasks starved forever. When a launch would pend at
   * capacity AND the pending count is already at this limit, the launch is
   * rejected with HTTP 429 (REST) / a structured error (WS + CLI) carrying
   * the capacity-ledger snapshot, and a schedule fire records
   * `dispatch_failed` with reasonCode `pending_queue_full`. Read via a live
   * getter, so a settings change applies to the next launch.
   */
  maxPendingTasks: number;
  /**
   * Pending-task TTL (minutes), issue #1526 Phase C / C3. A task that has sat
   * in `pending` longer than this without ever launching is expired on the
   * liveness tick: cancelled (existing terminal status) with a structured
   * reason and an audit row (actor `system:pending-ttl`), freeing queue
   * depth. Applies equally to parented/chain tasks (`parentTaskId` set) —
   * a starving child of a live parent still expires.
   */
  pendingTaskTtlMinutes: number;
  /**
   * finishedAwaitingAck TTL (minutes), issue #1884. A task whose
   * `finishedAwaitingAck` capacity class (status `inProgress` with a
   * `completion_ready` pendingSignal) has sat unacknowledged longer than this
   * is force-completed on the liveness tick — reason `finished_awaiting_ack_ttl`
   * on the interaction log, an audit row (actor `system:finished-awaiting-ack-ttl`)
   * — freeing the active concurrency slot it was chronically holding. A task
   * that still holds an open, unmerged PR (`merge_required` delivery) is
   * exempt regardless of age. Default 15m; hard-capped at 30m on read so an
   * operator override can never restore the chronic 30–45m holds this setting
   * exists to bound.
   */
  finishedAwaitingAckTtlMinutes: number;
  /**
   * finishedAwaitingAck ack-path reaper kill switch (issue #2170). When true
   * (default), a finished task whose `completion_ready` signal has sat
   * unacknowledged past {@link finishedAwaitingAckAckReapMinutes} is
   * force-completed after a grace-period + operator-veto phase (parity with the
   * hung-task reaper #2163), bounding the `awaiting_poll` dwell that the slower
   * strict TTL reclaim (#1884) leaves squatting a slot. When false, that fast
   * path is off and only the strict TTL reclaim runs — the independent rollback
   * lever, same shape as {@link hungTaskReapWarningEnabled}.
   */
  finishedAwaitingAckAckReaperEnabled: boolean;
  /**
   * finishedAwaitingAck ack-path reap deadline (minutes), issue #2170. Hard
   * bound after which an unacknowledged finished task is force-closed (post
   * grace). Default 5m; clamped to [1, 15] on read so it can only ever be
   * *tighter* than the strict TTL reclaim it front-runs, never restore the
   * chronic hold. The open-PR / live-turn / interactive-pane fail-safes apply
   * exactly as they do to the strict path.
   */
  finishedAwaitingAckAckReapMinutes: number;
  /**
   * finishedAwaitingAck ack-path grace window (seconds), issue #2170. How long
   * the warned countdown runs before the close, giving a present operator time
   * to veto ("Keep it alive") or take the task over. Default 60s; clamped by
   * {@link clampReapGraceSeconds} to the same [10, 600] range as the hung
   * reaper grace.
   */
  finishedAwaitingAckAckReapGraceSeconds: number;
  /**
   * hungSuspect TTL (minutes), issue #1935. A task whose `hungSuspect` capacity
   * class (status `inProgress`, no `completion_ready`, watchdog reports hung)
   * has been all-channels-silent longer than this is terminated on the
   * liveness tick — disposition reason `hung_suspect_ttl`, audit actor
   * `system:hung-suspect-ttl` — freeing the active concurrency slot it was
   * chronically holding. A task that still holds an open, unmerged PR is
   * exempt regardless of silence age. Default 25m; hard-capped at 60m on read
   * so an operator override can lengthen the grace window for long tools but
   * never restore multi-hour phantom holds. Distinct from
   * {@link hungTaskReapMinutes} (the hard 3h reaper): this is the short
   * capacity reclaim for already-classified hungSuspect slots.
   */
  hungSuspectTtlMinutes: number;
  /**
   * Warned phase before the hungSuspect TTL reclaim (issue #4241), in seconds.
   * A selected task is warned first; its parent task is told, with the
   * deadline and the `kookr keep-alive` command, and the task is closed only
   * once this grace (plus any keep-alive) has passed. Default 300s; `0` turns
   * the warned phase off (immediate reclaim, the pre-#4241 behaviour); any
   * other value is clamped by {@link clampReapGraceSeconds} to [10, 600].
   */
  hungSuspectTtlReclaimGraceSeconds: number;
  /**
   * Hard cap, in hours of all-channel silence, on the long-running-job hold
   * (issue #4237). A silent task whose session owns a live worker job older
   * than 10 minutes, or one holding the GPU, is not reclaimed by the
   * hungSuspect TTL sweep or the hung-task reaper until it has been silent
   * this long; then normal reclaim resumes. Default 12h; clamped to 1-48h.
   */
  longRunningJobReclaimCapHours: number;
  /**
   * Post-spawn first-hook ack deadline (seconds), issue #2036. After a
   * successful adapter launch, a session that never emits SessionStart / any
   * agent hook within this window is terminated (disposition `first_hook_miss`)
   * so it cannot hold a capacity slot until the multi-hour hung-task reaper.
   * Distinct from {@link launchTimeoutSeconds} (pre-session adapter race) and
   * from {@link hungSuspectTtlMinutes} (post-ack silence). Composes with the
   * watchdog's MCP-startup grace: a live `mcp_startup_starting` window defers
   * the miss. Default 180s; same clamp range as the launch timeout.
   */
  firstHookDeadlineSeconds: number;
  /**
   * Per-source spawn budget (issue #1526 Phase C / C3): max task creations
   * allowed per launch source (cli/api/websocket/…, actor-qualified when the
   * `X-Kookr-Actor` header is present) within a sliding
   * {@link spawnBurstWindowMinutes} window. Exceeding it rejects the launch
   * with the same 429-with-ledger shape under code `spawn_burst_limit`.
   * Schedule-fired launches are exempt — they are operator-configured cadence
   * with their own coalescing (one outstanding queued fire per schedule) and
   * dead-man alerting, so a burst there indicates schedule config, not a
   * runaway caller, and rate-limiting them would convert planned periodic
   * work into dispatch failures.
   */
  spawnBurstLimit: number;
  /** Sliding-window size (minutes) for {@link spawnBurstLimit}. */
  spawnBurstWindowMinutes: number;
  /**
   * How long a finalized idempotency key protects against a duplicate launch.
   * The persisted ledger stores the original creation timestamp, so changing
   * this setting never requires rewriting or interpreting expiry metadata.
   */
  idempotencyLedgerTtlMinutes: number;
  /** Maximum number of finalized idempotency entries retained on disk. */
  idempotencyLedgerMaxEntries: number;
  /**
   * Reserved self-maintenance capacity (issue #1564). Number of
   * {@link maxActiveTasks} concurrency slots held back for privileged
   * launch sources listed in {@link reservedSlotSources}. A launch whose
   * source/actor is NOT privileged is admitted only while the active count is
   * below `maxActiveTasks - reservedActiveSlots`; at or above that it pends
   * instead of consuming a reserved slot. Privileged launches use the full
   * `maxActiveTasks`, so `reservedActiveSlots` slots are always available for
   * kookr self-maintenance even when a lucy-style burst has saturated the rest.
   * Read via a live getter, so a settings change applies to the next launch.
   * Clamped to 0..12; 0 disables the reservation.
   */
  reservedActiveSlots: number;
  /**
   * Launch source / actor identifiers privileged to consume the
   * {@link reservedActiveSlots} reserved slots (issue #1564). A launch is
   * privileged when its `launchSource` OR its attributed `launchActorId`
   * (the `X-Kookr-Actor` header) matches an entry here. Default `['kookr']`:
   * kookr self-maintenance batches attribute themselves as actor `kookr`, so
   * they keep the reservation while anonymous/lucy bursts do not. Entries are
   * trimmed; empty/blank entries and non-string values are dropped.
   */
  reservedSlotSources: string[];
  /**
   * Post-merge cleanup budget (minutes), issue #1560. A running task whose PR
   * has merged but whose post-merge cleanup tail (branch-delete push, CI-rerun
   * loops, waiting on input) drags on is auto-completed once this budget —
   * measured from when the merge was first observed — is exceeded, by raising
   * a `completion_ready` signal through the #1541 outbox and running the normal
   * completion lifecycle. Fires well before the hung-task reaper (~10-15m vs
   * hours), which stays the backstop. Read via a live getter, so a settings
   * change applies on the next liveness tick without a restart.
   */
  postMergeCleanupBudgetMinutes: number;
  /**
   * Settle time (minutes) for a task that said "finished" after its own pull
   * request merged, issue #3930. Such a task is completed this long after its
   * "finished" signal instead of waiting the full post-merge cleanup budget —
   * unless a turn is running, a person is at its terminal, a viewer has it
   * attached, or it holds an open PR. Only tasks launched with
   * `autoCloseOnSignal`. Read via a live getter on every liveness tick.
   */
  mergedFinishedSettleMinutes: number;
  /**
   * Global automation kill-switch (issue #1710 / #1699 WS0.4). When true,
   * autonomous actuation (schedule fires + schedule-sourced launches) is
   * halted; manual launches remain accepted. Distinct from drain mode (#659),
   * which refuses all new launches. Read via a live getter so engage/disengage
   * takes effect on the next schedule tick / launch without a restart.
   */
  automationKillSwitch: boolean;
  /**
   * ISO timestamp when the current SAFE MODE period began. Null while the
   * kill-switch is disengaged. Set on engage and preserved across unrelated
   * settings saves; cleared on disengage. Surfaces as
   * `SAFE MODE since <ts>` on `/api/health`, the dashboard banner, and the
   * status digest line.
   */
  safeModeSince: string | null;
  /**
   * Idle-slot idea refinery master switch (issue #2144). When true, an idle
   * harness (free slots + empty pending queue) auto-spawns one bounded
   * umbrella-decomposition task that files sized leaf issues into the normal
   * vetting path — raising vetted supply DEPTH, not scout cadence. Defaults OFF:
   * a new autonomous auto-spawn behavior that warrants an explicit operator
   * opt-in (issue #2144 autonomy note). Read via a live getter.
   */
  idleRefineryEnabled: boolean;
  /**
   * Threshold `N` (issue #2144): the refinery fires only when at least this
   * many concurrency slots are free (with an empty pending queue). Clamped to
   * 1..{@link MAX_ACTIVE_TASKS}. Read via a live getter.
   */
  idleRefineryMinFreeSlots: number;
  /**
   * Minimum gap (minutes) between two refinery spawns (issue #2144). Paces
   * decomposition on a persistently idle node, independently of the per-source
   * spawn budget and the single-flight guard. Read via a live getter.
   */
  idleRefineryCooldownMinutes: number;
}

export const DEFAULT_SETTINGS: KookrSettings = {
  githubPollingEnabled: true,
  githubPollingIntervalSec: 60,
  autoWatchOssSources: true,
  watchdogStaleThresholdSec: 30,
  repeatedErrorThreshold: 3,
  maxActiveTasks: 10,
  cleanupWorktreeOnComplete: true,
  defaultAgentType: DEFAULT_AGENT_TYPE,
  // Issue #2001: do not silently cascade onto codex-cli under load/quota.
  disallowAgentFallback: ['codex-cli'],
  agentFallbackAllowlist: [],
  blacklistedAgentTypes: [],
  quotaHeadroomThreshold: QUOTA_NO_HEADROOM_UTILIZATION,
  roundRobinIndex: 0,
  shortcutBindings: {},
  speakVerbosity: DEFAULT_VERBOSITY,
  lucyInteractionLog: true,
  agentEffort: {},
  quietHours: [],
  askReminders: DEFAULT_ASK_REMINDERS,
  replySnippets: [],
  autoCloseCompletionReadyDelayMin: 30,
  completionReadyTtlMinutes: 120,
  hungTaskReapEnabled: true,
  hungTaskReapMinutes: 180,
  hungTaskReapWarningEnabled: true,
  hungTaskReapGraceSeconds: DEFAULT_REAP_GRACE_SECONDS,
  launchTimeoutSeconds: 180,
  deadManScheduleMinutes: 120,
  staleScheduleAlarmMinutes: 360,
  providerParkAlarmMinutes: 360,
  scheduleFailureAlertThreshold: 3,
  maxPendingTasks: 24,
  pendingTaskTtlMinutes: 240,
  finishedAwaitingAckTtlMinutes: 15,
  finishedAwaitingAckAckReaperEnabled: true,
  finishedAwaitingAckAckReapMinutes: DEFAULT_FAA_ACK_REAP_DEADLINE_MS / 60_000,
  finishedAwaitingAckAckReapGraceSeconds: DEFAULT_FAA_ACK_REAP_GRACE_SECONDS,
  hungSuspectTtlMinutes: 25,
  hungSuspectTtlReclaimGraceSeconds: 300,
  longRunningJobReclaimCapHours: 12,
  firstHookDeadlineSeconds: 180,
  spawnBurstLimit: 30,
  spawnBurstWindowMinutes: 10,
  idempotencyLedgerTtlMinutes: 24 * 60,
  idempotencyLedgerMaxEntries: 10_000,
  reservedActiveSlots: 2,
  reservedSlotSources: ['kookr'],
  postMergeCleanupBudgetMinutes: 10,
  mergedFinishedSettleMinutes: 2,
  automationKillSwitch: false,
  safeModeSince: null,
  idleRefineryEnabled: false,
  idleRefineryMinFreeSlots: 3,
  idleRefineryCooldownMinutes: 120,
};

const MIN_POLLING_INTERVAL = 15;
const MAX_POLLING_INTERVAL = 600;
const MIN_STALE_THRESHOLD = 15;
const MAX_STALE_THRESHOLD = 90;
const MIN_ERROR_THRESHOLD = 2;
const MAX_ERROR_THRESHOLD = 10;
const MIN_ACTIVE_TASKS = 1;
const MAX_ACTIVE_TASKS = 25;
// Auto-close delay bounds (minutes). Floor of 1 keeps at least a brief
// human-review window; ceiling of 1440 (24h) prevents a fat-fingered value
// from effectively disabling the sweep forever.
const MIN_AUTO_CLOSE_DELAY_MIN = 1;
const MAX_AUTO_CLOSE_DELAY_MIN = 1440;
// Completion-ready TTL bounds (minutes). Floor of 5 keeps escalation from
// firing near-instantly; ceiling of 10080 (7 days) is a generous outer bound.
const MIN_COMPLETION_READY_TTL_MIN = 5;
const MAX_COMPLETION_READY_TTL_MIN = 10_080;
// Hung-task reap bounds (minutes). Floor of 15 stays comfortably above the
// watchdog's own stale_agent + max-tool-execution thresholds so the reaper
// never races normal stuck-detection; ceiling of 10080 (7 days) mirrors the TTL.
const MIN_HUNG_TASK_REAP_MIN = 15;
const MAX_HUNG_TASK_REAP_MIN = 10_080;
// Launch timeout bounds (seconds), issue #1526 Phase C / #1528. Floor of 30
// keeps a slow-but-working cold launch (dtach spawn + agent boot + prompt
// delivery, worst observed ~20s) from being killed spuriously; ceiling of 900
// bounds even the most generous operator override — the incident's launches
// starved for HOURS, and 15 minutes is already far past any legitimate spawn.
const MIN_LAUNCH_TIMEOUT_SEC = 30;
// Exported so the launch-reservation TTL can be anchored to this same ceiling
// (issue #2764): a reservation must outlive the longest launch any operator can
// configure, and a single source of truth keeps the two from drifting apart.
export const MAX_LAUNCH_TIMEOUT_SEC = 900;
// Dead-man schedule-starvation window bounds (minutes). Floor of 30 stays
// above the runner's 60s tick plus one schedule cadence so a single slow fire
// can't trip it; ceiling of 1440 (24h) keeps the switch meaningful.
const MIN_DEAD_MAN_SCHEDULE_MIN = 30;
const MAX_DEAD_MAN_SCHEDULE_MIN = 1440;
// Per-schedule liveness stale-alarm floor bounds (minutes) — issue #2694. 0 is
// a distinct disable sentinel handled before clamping; a non-zero floor is held
// at or above 30 (above the 60s tick + one cadence so a single slow fire can't
// trip it) and at or below 10080 (7 days), keeping the alarm meaningful for even
// weekly schedules.
const MIN_STALE_SCHEDULE_ALARM_MIN = 30;
const MAX_STALE_SCHEDULE_ALARM_MIN = 7 * 24 * 60;
// Bounded provider-park-age alarm (issue #3034). Floor of 30 keeps a fast
// schedule from alarming on a brief transient park (above the 60s tick + a
// cadence or two); ceiling of 10080 (7 days) keeps the alarm meaningful for a
// long weekly-quota park while still bounding a genuinely stuck provider signal.
const MIN_PROVIDER_PARK_ALARM_MIN = 30;
const MAX_PROVIDER_PARK_ALARM_MIN = 7 * 24 * 60;
// Per-schedule consecutive-failure alert threshold (issue #1665). Floor of 1
// lets an operator alert on the very first failure; ceiling of 100 stops a
// fat-fingered value from silencing the alert entirely.
const MIN_SCHEDULE_FAILURE_ALERT_THRESHOLD = 1;
const MAX_SCHEDULE_FAILURE_ALERT_THRESHOLD = 100;
// Pending-queue depth bounds (issue #1526 Phase C / C3). Floor of 4 keeps the
// queue useful (a depth-0/1 queue would reject legitimate short bursts the cap
// absorbs within minutes); ceiling of 200 stops a fat-fingered value from
// re-creating the unbounded-queue failure mode this setting exists to fix.
const MIN_PENDING_TASKS = 4;
const MAX_PENDING_TASKS = 200;
// Pending-TTL bounds (minutes). Floor of 15 stays above a normal drain cycle
// (a healthy queue promotes within minutes) so the TTL never races routine
// promotion; ceiling of 2880 (48h) bounds how long a starving task can hold
// queue depth.
const MIN_PENDING_TTL_MIN = 15;
const MAX_PENDING_TTL_MIN = 2880;
// finishedAwaitingAck TTL bounds (minutes), issue #1884. Floor of 5 keeps the
// reclaim from racing a normal ack that just hasn't landed yet; hard ceiling
// of 30 is the issue's own bound — an operator override can lower the TTL but
// never raise it back into the chronic 30-45m hold range this setting exists
// to eliminate.
const MIN_FINISHED_AWAITING_ACK_TTL_MIN = 5;
const MAX_FINISHED_AWAITING_ACK_TTL_MIN = 30;
// hungSuspect TTL bounds (minutes), issue #1935. Floor of 10 stays above the
// watchdog's unconditional stale threshold (~10m) so classification can settle
// before reclaim races it; hard ceiling of 60 bounds multi-hour phantom holds
// while still allowing long-tool grace.
const MIN_HUNG_SUSPECT_TTL_MIN = 10;
const MAX_HUNG_SUSPECT_TTL_MIN = 60;
const MIN_LONG_RUNNING_JOB_CAP_HOURS = 1;
const MAX_LONG_RUNNING_JOB_CAP_HOURS = 48;
// Per-source spawn-budget bounds (issue #1526 Phase C / C3). Limit floor of 5
// keeps interactive use workable; ceiling of 500 keeps the budget meaningful.
// Window floor of 1 minute, ceiling of 120 minutes (2h).
const MIN_SPAWN_BURST_LIMIT = 5;
const MAX_SPAWN_BURST_LIMIT = 500;
const MIN_SPAWN_BURST_WINDOW_MIN = 1;
const MAX_SPAWN_BURST_WINDOW_MIN = 120;
// Idempotency-ledger retention bounds (issue #2763). The one-minute floor
// permits short-lived test/ephemeral deployments; the seven-day ceiling keeps
// replay protection from becoming an unbounded historical store. Entry bounds
// are intentionally independent from TTL so either policy can cap growth.
const MIN_IDEMPOTENCY_LEDGER_TTL_MIN = 1;
const MAX_IDEMPOTENCY_LEDGER_TTL_MIN = 7 * 24 * 60;
const MIN_IDEMPOTENCY_LEDGER_ENTRIES = 1;
const MAX_IDEMPOTENCY_LEDGER_ENTRIES = 100_000;
// Idle-slot idea refinery bounds (issue #2144). Free-slot floor of 1 keeps the
// trigger meaningful (never fires at 0 headroom); ceiling mirrors MAX_ACTIVE_TASKS
// so `N` can never exceed a realistic concurrency cap. Cooldown floor of 15m
// keeps a persistently idle node from decomposing umbrellas faster than they can
// be vetted; ceiling of 1440 (24h) bounds how sparse the pacing can get.
const MIN_IDLE_REFINERY_MIN_FREE_SLOTS = 1;
const MAX_IDLE_REFINERY_MIN_FREE_SLOTS = MAX_ACTIVE_TASKS;
const MIN_IDLE_REFINERY_COOLDOWN_MIN = 15;
const MAX_IDLE_REFINERY_COOLDOWN_MIN = 1440;
// Reserved self-maintenance slot bounds (issue #1564). Floor of 0 disables the
// reservation; ceiling of 12 keeps a fat-fingered value from swallowing an
// entire realistic `maxActiveTasks` (capped at 25) and starving general work.
// The launch admission path additionally clamps the effective reservation to
// `maxActiveTasks` at read time, so a reservation can never exceed the pool.
const MIN_RESERVED_ACTIVE_SLOTS = 0;
const MAX_RESERVED_ACTIVE_SLOTS = 12;
// Cap on the number of privileged reserved-slot source identifiers, mirroring
// the defensive bounds on other operator-supplied lists (e.g. reply snippets).
const MAX_RESERVED_SLOT_SOURCES = 20;
// Post-merge cleanup budget bounds (minutes), issue #1560. Floor of 1 keeps a
// minimum tail window (a merged PR's branch-delete push + snapshot settle);
// ceiling of 120 (2h) stays comfortably below the hung-task reaper's 180m
// default so this delivery-aware completion always fires first, and stops a
// fat-fingered value from effectively disabling it.
const MIN_POST_MERGE_CLEANUP_BUDGET_MIN = 1;
const MAX_POST_MERGE_CLEANUP_BUDGET_MIN = 120;
const MIN_MERGED_FINISHED_SETTLE_MIN = 1;
const MAX_MERGED_FINISHED_SETTLE_MIN = 60;

/** Validate and clamp a raw settings object, filling in defaults for missing/invalid values. */
export function validateSettings(raw: Record<string, unknown>): KookrSettings {
  return validateSettingsWithWarnings(raw).settings;
}

export function validateSettingsWithWarnings(raw: Record<string, unknown>): { settings: KookrSettings; warnings: string[] } {
  const enabled = typeof raw.githubPollingEnabled === 'boolean'
    ? raw.githubPollingEnabled
    : DEFAULT_SETTINGS.githubPollingEnabled;

  let interval = DEFAULT_SETTINGS.githubPollingIntervalSec;
  if (typeof raw.githubPollingIntervalSec === 'number' && Number.isFinite(raw.githubPollingIntervalSec)) {
    interval = Math.max(MIN_POLLING_INTERVAL, Math.min(MAX_POLLING_INTERVAL, Math.round(raw.githubPollingIntervalSec)));
  }

  const autoWatchOssSources = typeof raw.autoWatchOssSources === 'boolean'
    ? raw.autoWatchOssSources
    : DEFAULT_SETTINGS.autoWatchOssSources;

  let staleThreshold = DEFAULT_SETTINGS.watchdogStaleThresholdSec;
  if (typeof raw.watchdogStaleThresholdSec === 'number' && Number.isFinite(raw.watchdogStaleThresholdSec)) {
    staleThreshold = Math.max(MIN_STALE_THRESHOLD, Math.min(MAX_STALE_THRESHOLD, Math.round(raw.watchdogStaleThresholdSec)));
  }

  let errorThreshold = DEFAULT_SETTINGS.repeatedErrorThreshold;
  if (typeof raw.repeatedErrorThreshold === 'number' && Number.isFinite(raw.repeatedErrorThreshold)) {
    errorThreshold = Math.max(MIN_ERROR_THRESHOLD, Math.min(MAX_ERROR_THRESHOLD, Math.round(raw.repeatedErrorThreshold)));
  }

  let quotaHeadroomThreshold = DEFAULT_SETTINGS.quotaHeadroomThreshold;
  if (typeof raw.quotaHeadroomThreshold === 'number' && Number.isFinite(raw.quotaHeadroomThreshold)) {
    quotaHeadroomThreshold = Math.max(0, Math.min(100, Math.round(raw.quotaHeadroomThreshold)));
  }

  let maxTasks = DEFAULT_SETTINGS.maxActiveTasks;
  if (typeof raw.maxActiveTasks === 'number' && Number.isFinite(raw.maxActiveTasks)) {
    maxTasks = Math.max(MIN_ACTIVE_TASKS, Math.min(MAX_ACTIVE_TASKS, Math.round(raw.maxActiveTasks)));
  }

  let autoCloseDelayMin = DEFAULT_SETTINGS.autoCloseCompletionReadyDelayMin;
  if (typeof raw.autoCloseCompletionReadyDelayMin === 'number' && Number.isFinite(raw.autoCloseCompletionReadyDelayMin)) {
    autoCloseDelayMin = Math.max(
      MIN_AUTO_CLOSE_DELAY_MIN,
      Math.min(MAX_AUTO_CLOSE_DELAY_MIN, Math.round(raw.autoCloseCompletionReadyDelayMin)),
    );
  }

  let completionReadyTtlMinutes = DEFAULT_SETTINGS.completionReadyTtlMinutes;
  if (typeof raw.completionReadyTtlMinutes === 'number' && Number.isFinite(raw.completionReadyTtlMinutes)) {
    completionReadyTtlMinutes = Math.max(
      MIN_COMPLETION_READY_TTL_MIN,
      Math.min(MAX_COMPLETION_READY_TTL_MIN, Math.round(raw.completionReadyTtlMinutes)),
    );
  }

  const hungTaskReapEnabled = typeof raw.hungTaskReapEnabled === 'boolean'
    ? raw.hungTaskReapEnabled
    : DEFAULT_SETTINGS.hungTaskReapEnabled;

  let hungTaskReapMinutes = DEFAULT_SETTINGS.hungTaskReapMinutes;
  if (typeof raw.hungTaskReapMinutes === 'number' && Number.isFinite(raw.hungTaskReapMinutes)) {
    hungTaskReapMinutes = Math.max(
      MIN_HUNG_TASK_REAP_MIN,
      Math.min(MAX_HUNG_TASK_REAP_MIN, Math.round(raw.hungTaskReapMinutes)),
    );
  }

  const hungTaskReapWarningEnabled = typeof raw.hungTaskReapWarningEnabled === 'boolean'
    ? raw.hungTaskReapWarningEnabled
    : DEFAULT_SETTINGS.hungTaskReapWarningEnabled;

  let hungTaskReapGraceSeconds = DEFAULT_SETTINGS.hungTaskReapGraceSeconds;
  if (typeof raw.hungTaskReapGraceSeconds === 'number' && Number.isFinite(raw.hungTaskReapGraceSeconds)) {
    hungTaskReapGraceSeconds = clampReapGraceSeconds(raw.hungTaskReapGraceSeconds);
  }

  let launchTimeoutSeconds = DEFAULT_SETTINGS.launchTimeoutSeconds;
  if (typeof raw.launchTimeoutSeconds === 'number' && Number.isFinite(raw.launchTimeoutSeconds)) {
    launchTimeoutSeconds = Math.max(
      MIN_LAUNCH_TIMEOUT_SEC,
      Math.min(MAX_LAUNCH_TIMEOUT_SEC, Math.round(raw.launchTimeoutSeconds)),
    );
  }

  let deadManScheduleMinutes = DEFAULT_SETTINGS.deadManScheduleMinutes;
  if (typeof raw.deadManScheduleMinutes === 'number' && Number.isFinite(raw.deadManScheduleMinutes)) {
    deadManScheduleMinutes = Math.max(
      MIN_DEAD_MAN_SCHEDULE_MIN,
      Math.min(MAX_DEAD_MAN_SCHEDULE_MIN, Math.round(raw.deadManScheduleMinutes)),
    );
  }

  let staleScheduleAlarmMinutes = DEFAULT_SETTINGS.staleScheduleAlarmMinutes;
  if (typeof raw.staleScheduleAlarmMinutes === 'number' && Number.isFinite(raw.staleScheduleAlarmMinutes)) {
    // Test the RAW value for the disable sentinel BEFORE rounding: only a
    // genuinely non-positive value (0, negative) disables. A small positive
    // value (e.g. 0.3) is an aggressive-but-valid intent and must clamp UP to
    // the floor, not round to 0 and silently disable the alarm.
    staleScheduleAlarmMinutes =
      raw.staleScheduleAlarmMinutes <= 0
        ? 0
        : Math.max(
            MIN_STALE_SCHEDULE_ALARM_MIN,
            Math.min(MAX_STALE_SCHEDULE_ALARM_MIN, Math.round(raw.staleScheduleAlarmMinutes)),
          );
  }

  let providerParkAlarmMinutes = DEFAULT_SETTINGS.providerParkAlarmMinutes;
  if (typeof raw.providerParkAlarmMinutes === 'number' && Number.isFinite(raw.providerParkAlarmMinutes)) {
    // Mirror staleScheduleAlarmMinutes: test the RAW value for the disable
    // sentinel BEFORE rounding so only a genuinely non-positive value (0,
    // negative) disables; a small positive value clamps UP to the floor rather
    // than rounding to 0 and silently disabling the alarm.
    providerParkAlarmMinutes =
      raw.providerParkAlarmMinutes <= 0
        ? 0
        : Math.max(
            MIN_PROVIDER_PARK_ALARM_MIN,
            Math.min(MAX_PROVIDER_PARK_ALARM_MIN, Math.round(raw.providerParkAlarmMinutes)),
          );
  }

  let scheduleFailureAlertThreshold = DEFAULT_SETTINGS.scheduleFailureAlertThreshold;
  if (typeof raw.scheduleFailureAlertThreshold === 'number' && Number.isFinite(raw.scheduleFailureAlertThreshold)) {
    scheduleFailureAlertThreshold = Math.max(
      MIN_SCHEDULE_FAILURE_ALERT_THRESHOLD,
      Math.min(MAX_SCHEDULE_FAILURE_ALERT_THRESHOLD, Math.round(raw.scheduleFailureAlertThreshold)),
    );
  }

  let maxPendingTasks = DEFAULT_SETTINGS.maxPendingTasks;
  if (typeof raw.maxPendingTasks === 'number' && Number.isFinite(raw.maxPendingTasks)) {
    maxPendingTasks = Math.max(
      MIN_PENDING_TASKS,
      Math.min(MAX_PENDING_TASKS, Math.round(raw.maxPendingTasks)),
    );
  }

  let pendingTaskTtlMinutes = DEFAULT_SETTINGS.pendingTaskTtlMinutes;
  if (typeof raw.pendingTaskTtlMinutes === 'number' && Number.isFinite(raw.pendingTaskTtlMinutes)) {
    pendingTaskTtlMinutes = Math.max(
      MIN_PENDING_TTL_MIN,
      Math.min(MAX_PENDING_TTL_MIN, Math.round(raw.pendingTaskTtlMinutes)),
    );
  }

  let finishedAwaitingAckTtlMinutes = DEFAULT_SETTINGS.finishedAwaitingAckTtlMinutes;
  if (typeof raw.finishedAwaitingAckTtlMinutes === 'number' && Number.isFinite(raw.finishedAwaitingAckTtlMinutes)) {
    finishedAwaitingAckTtlMinutes = Math.max(
      MIN_FINISHED_AWAITING_ACK_TTL_MIN,
      Math.min(MAX_FINISHED_AWAITING_ACK_TTL_MIN, Math.round(raw.finishedAwaitingAckTtlMinutes)),
    );
  }
  const finishedAwaitingAckAckReaperEnabled =
    typeof raw.finishedAwaitingAckAckReaperEnabled === 'boolean'
      ? raw.finishedAwaitingAckAckReaperEnabled
      : DEFAULT_SETTINGS.finishedAwaitingAckAckReaperEnabled;
  let finishedAwaitingAckAckReapMinutes = DEFAULT_SETTINGS.finishedAwaitingAckAckReapMinutes;
  if (
    typeof raw.finishedAwaitingAckAckReapMinutes === 'number'
    && Number.isFinite(raw.finishedAwaitingAckAckReapMinutes)
  ) {
    finishedAwaitingAckAckReapMinutes = clampFaaAckReapDeadlineMinutes(
      raw.finishedAwaitingAckAckReapMinutes,
    );
  }
  let finishedAwaitingAckAckReapGraceSeconds = DEFAULT_SETTINGS.finishedAwaitingAckAckReapGraceSeconds;
  if (
    typeof raw.finishedAwaitingAckAckReapGraceSeconds === 'number'
    && Number.isFinite(raw.finishedAwaitingAckAckReapGraceSeconds)
  ) {
    finishedAwaitingAckAckReapGraceSeconds = clampReapGraceSeconds(
      raw.finishedAwaitingAckAckReapGraceSeconds,
    );
  }
  let hungSuspectTtlMinutes = DEFAULT_SETTINGS.hungSuspectTtlMinutes;
  if (typeof raw.hungSuspectTtlMinutes === 'number' && Number.isFinite(raw.hungSuspectTtlMinutes)) {
    hungSuspectTtlMinutes = Math.max(
      MIN_HUNG_SUSPECT_TTL_MIN,
      Math.min(MAX_HUNG_SUSPECT_TTL_MIN, Math.round(raw.hungSuspectTtlMinutes)),
    );
  }

  let hungSuspectTtlReclaimGraceSeconds = DEFAULT_SETTINGS.hungSuspectTtlReclaimGraceSeconds;
  if (
    typeof raw.hungSuspectTtlReclaimGraceSeconds === 'number'
    && Number.isFinite(raw.hungSuspectTtlReclaimGraceSeconds)
  ) {
    hungSuspectTtlReclaimGraceSeconds = raw.hungSuspectTtlReclaimGraceSeconds <= 0
      ? 0
      : clampReapGraceSeconds(raw.hungSuspectTtlReclaimGraceSeconds);
  }

  let longRunningJobReclaimCapHours = DEFAULT_SETTINGS.longRunningJobReclaimCapHours;
  if (
    typeof raw.longRunningJobReclaimCapHours === 'number'
    && Number.isFinite(raw.longRunningJobReclaimCapHours)
  ) {
    longRunningJobReclaimCapHours = Math.max(
      MIN_LONG_RUNNING_JOB_CAP_HOURS,
      Math.min(MAX_LONG_RUNNING_JOB_CAP_HOURS, Math.round(raw.longRunningJobReclaimCapHours)),
    );
  }

  // Reuse launch-timeout clamp range (30–900s): first-hook ack is the same
  // order of magnitude as a cold spawn, not a multi-minute hang.
  let firstHookDeadlineSeconds = DEFAULT_SETTINGS.firstHookDeadlineSeconds;
  if (typeof raw.firstHookDeadlineSeconds === 'number' && Number.isFinite(raw.firstHookDeadlineSeconds)) {
    firstHookDeadlineSeconds = Math.max(
      MIN_LAUNCH_TIMEOUT_SEC,
      Math.min(MAX_LAUNCH_TIMEOUT_SEC, Math.round(raw.firstHookDeadlineSeconds)),
    );
  }

  let spawnBurstLimit = DEFAULT_SETTINGS.spawnBurstLimit;
  if (typeof raw.spawnBurstLimit === 'number' && Number.isFinite(raw.spawnBurstLimit)) {
    spawnBurstLimit = Math.max(
      MIN_SPAWN_BURST_LIMIT,
      Math.min(MAX_SPAWN_BURST_LIMIT, Math.round(raw.spawnBurstLimit)),
    );
  }

  let spawnBurstWindowMinutes = DEFAULT_SETTINGS.spawnBurstWindowMinutes;
  if (typeof raw.spawnBurstWindowMinutes === 'number' && Number.isFinite(raw.spawnBurstWindowMinutes)) {
    spawnBurstWindowMinutes = Math.max(
      MIN_SPAWN_BURST_WINDOW_MIN,
      Math.min(MAX_SPAWN_BURST_WINDOW_MIN, Math.round(raw.spawnBurstWindowMinutes)),
    );
  }

  let idempotencyLedgerTtlMinutes = DEFAULT_SETTINGS.idempotencyLedgerTtlMinutes;
  if (typeof raw.idempotencyLedgerTtlMinutes === 'number' && Number.isFinite(raw.idempotencyLedgerTtlMinutes)) {
    idempotencyLedgerTtlMinutes = Math.max(
      MIN_IDEMPOTENCY_LEDGER_TTL_MIN,
      Math.min(MAX_IDEMPOTENCY_LEDGER_TTL_MIN, Math.round(raw.idempotencyLedgerTtlMinutes)),
    );
  }

  let idempotencyLedgerMaxEntries = DEFAULT_SETTINGS.idempotencyLedgerMaxEntries;
  if (typeof raw.idempotencyLedgerMaxEntries === 'number' && Number.isFinite(raw.idempotencyLedgerMaxEntries)) {
    idempotencyLedgerMaxEntries = Math.max(
      MIN_IDEMPOTENCY_LEDGER_ENTRIES,
      Math.min(MAX_IDEMPOTENCY_LEDGER_ENTRIES, Math.round(raw.idempotencyLedgerMaxEntries)),
    );
  }

  let reservedActiveSlots = DEFAULT_SETTINGS.reservedActiveSlots;
  if (typeof raw.reservedActiveSlots === 'number' && Number.isFinite(raw.reservedActiveSlots)) {
    reservedActiveSlots = Math.max(
      MIN_RESERVED_ACTIVE_SLOTS,
      Math.min(MAX_RESERVED_ACTIVE_SLOTS, Math.round(raw.reservedActiveSlots)),
    );
  }

  let reservedSlotSources = DEFAULT_SETTINGS.reservedSlotSources;
  if (Array.isArray(raw.reservedSlotSources)) {
    const cleaned = raw.reservedSlotSources
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    // De-duplicate (order-preserving) and cap the list length.
    reservedSlotSources = [...new Set(cleaned)].slice(0, MAX_RESERVED_SLOT_SOURCES);
  }

  let postMergeCleanupBudgetMinutes = DEFAULT_SETTINGS.postMergeCleanupBudgetMinutes;
  if (typeof raw.postMergeCleanupBudgetMinutes === 'number' && Number.isFinite(raw.postMergeCleanupBudgetMinutes)) {
    postMergeCleanupBudgetMinutes = Math.max(
      MIN_POST_MERGE_CLEANUP_BUDGET_MIN,
      Math.min(MAX_POST_MERGE_CLEANUP_BUDGET_MIN, Math.round(raw.postMergeCleanupBudgetMinutes)),
    );
  }

  let mergedFinishedSettleMinutes = DEFAULT_SETTINGS.mergedFinishedSettleMinutes;
  if (typeof raw.mergedFinishedSettleMinutes === 'number' && Number.isFinite(raw.mergedFinishedSettleMinutes)) {
    mergedFinishedSettleMinutes = Math.max(
      MIN_MERGED_FINISHED_SETTLE_MIN,
      Math.min(MAX_MERGED_FINISHED_SETTLE_MIN, Math.round(raw.mergedFinishedSettleMinutes)),
    );
  }

  // Kill-switch field (issue #2085): missing key keeps the upgrade-safe
  // default (false). Present-but-non-boolean is corrupt — fail closed by
  // engaging SAFE MODE so schedule launches cannot run on unknown state.
  // `loadSettings` surfaces a loadError for the non-boolean case.
  let automationKillSwitch = DEFAULT_SETTINGS.automationKillSwitch;
  if (raw.automationKillSwitch === undefined) {
    automationKillSwitch = DEFAULT_SETTINGS.automationKillSwitch;
  } else if (typeof raw.automationKillSwitch === 'boolean') {
    automationKillSwitch = raw.automationKillSwitch;
  } else {
    automationKillSwitch = true;
  }

  // safeModeSince is only meaningful while engaged. Accept a parseable ISO
  // string; anything else collapses to null (or, when engaged without a
  // timestamp, leave null and let the update-path bookkeeping fill it in).
  let safeModeSince: string | null = null;
  if (automationKillSwitch && typeof raw.safeModeSince === 'string') {
    const parsed = Date.parse(raw.safeModeSince);
    if (Number.isFinite(parsed)) {
      safeModeSince = new Date(parsed).toISOString();
    }
  }

  // Idle-slot idea refinery (issue #2144). Enabled is a strict boolean opt-in;
  // any non-boolean keeps the OFF default. N and cooldown clamp to their ranges.
  const idleRefineryEnabled = typeof raw.idleRefineryEnabled === 'boolean'
    ? raw.idleRefineryEnabled
    : DEFAULT_SETTINGS.idleRefineryEnabled;

  let idleRefineryMinFreeSlots = DEFAULT_SETTINGS.idleRefineryMinFreeSlots;
  if (typeof raw.idleRefineryMinFreeSlots === 'number' && Number.isFinite(raw.idleRefineryMinFreeSlots)) {
    idleRefineryMinFreeSlots = Math.max(
      MIN_IDLE_REFINERY_MIN_FREE_SLOTS,
      Math.min(MAX_IDLE_REFINERY_MIN_FREE_SLOTS, Math.round(raw.idleRefineryMinFreeSlots)),
    );
  }

  let idleRefineryCooldownMinutes = DEFAULT_SETTINGS.idleRefineryCooldownMinutes;
  if (typeof raw.idleRefineryCooldownMinutes === 'number' && Number.isFinite(raw.idleRefineryCooldownMinutes)) {
    idleRefineryCooldownMinutes = Math.max(
      MIN_IDLE_REFINERY_COOLDOWN_MIN,
      Math.min(MAX_IDLE_REFINERY_COOLDOWN_MIN, Math.round(raw.idleRefineryCooldownMinutes)),
    );
  }

  const cleanupWorktreeOnComplete = typeof raw.cleanupWorktreeOnComplete === 'boolean'
    ? raw.cleanupWorktreeOnComplete
    : DEFAULT_SETTINGS.cleanupWorktreeOnComplete;

  let defaultAgentType =
    typeof raw.defaultAgentType === 'string'
      ? normalizeAgentSelection(raw.defaultAgentType)
      : DEFAULT_SETTINGS.defaultAgentType;

  // Issue #2001: fallback denylist / allowlist. Unknown strings are dropped;
  // a missing field keeps the fleet default (deny codex-cli auto-rotation).
  // Explicit `[]` clears the denylist so operators can opt into codex fallbacks.
  const disallowAgentFallback = parseAgentTypeList(
    raw.disallowAgentFallback,
    DEFAULT_SETTINGS.disallowAgentFallback,
  );
  const agentFallbackAllowlist = parseAgentTypeList(
    raw.agentFallbackAllowlist,
    DEFAULT_SETTINGS.agentFallbackAllowlist,
  );
  // Issue #3025: operator blacklist. Missing field = empty (nothing banned).
  // Unknown strings are dropped. If the configured default is itself
  // blacklisted, switch the default to round-robin so new launches still
  // pick a remaining agent instead of sitting on a banned pin.
  const blacklistedAgentTypes = parseAgentTypeList(
    raw.blacklistedAgentTypes,
    DEFAULT_SETTINGS.blacklistedAgentTypes,
  );
  const blacklistWarnings: string[] = [];
  if (isAgentType(defaultAgentType) && blacklistedAgentTypes.includes(defaultAgentType)) {
    blacklistWarnings.push(
      `defaultAgentType "${defaultAgentType}" is blacklisted; switched to round-robin`,
    );
    defaultAgentType = ROUND_ROBIN_AGENT_TYPE;
  }

  let roundRobinIndex = DEFAULT_SETTINGS.roundRobinIndex;
  if (
    typeof raw.roundRobinIndex === 'number' &&
    Number.isInteger(raw.roundRobinIndex) &&
    raw.roundRobinIndex >= 0
  ) {
    roundRobinIndex = raw.roundRobinIndex;
  }

  const shortcutValidation = validateShortcutBindingOverrides(raw.shortcutBindings);

  const quietHoursValidation = validateQuietHours(raw.quietHours);
  const askRemindersValidation = validateAskReminders(raw.askReminders);

  const verbosityWarnings: string[] = [];
  let speakVerbosity: VerbosityScale = DEFAULT_VERBOSITY;
  if (raw.speakVerbosity !== undefined) {
    if (
      typeof raw.speakVerbosity === 'string' &&
      (VERBOSITY_VALUES as readonly string[]).includes(raw.speakVerbosity)
    ) {
      speakVerbosity = raw.speakVerbosity as VerbosityScale;
    } else {
      verbosityWarnings.push(
        `Unknown speakVerbosity value ${JSON.stringify(raw.speakVerbosity)}; clamped to "${DEFAULT_VERBOSITY}"`,
      );
    }
  }

  let speakVoice: SpeakVoiceId | undefined;
  if (raw.speakVoice !== undefined && raw.speakVoice !== null) {
    if (isSpeakVoiceId(raw.speakVoice)) {
      speakVoice = raw.speakVoice;
    } else {
      verbosityWarnings.push(
        `Unknown speakVoice value ${JSON.stringify(raw.speakVoice)}; dropped (using the install default)`,
      );
    }
  }

  let lucyAutonomy: LucyAutonomy | undefined;
  if (raw.lucyAutonomy !== undefined && raw.lucyAutonomy !== null) {
    if (isLucyAutonomy(raw.lucyAutonomy)) {
      lucyAutonomy = raw.lucyAutonomy;
    } else {
      // An unreadable level must never become a looser one: fall back to the default, which asks.
      verbosityWarnings.push(
        `Unknown lucyAutonomy value ${JSON.stringify(raw.lucyAutonomy)}; dropped (using "${DEFAULT_LUCY_AUTONOMY}")`,
      );
    }
  }

  let lucyPermissionNoticeAfterSeconds: number | undefined;
  if (raw.lucyPermissionNoticeAfterSeconds !== undefined && raw.lucyPermissionNoticeAfterSeconds !== null) {
    const value = raw.lucyPermissionNoticeAfterSeconds;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_LUCY_PERMISSION_NOTICE_AFTER_SECONDS) {
      lucyPermissionNoticeAfterSeconds = value;
    } else {
      verbosityWarnings.push(
        `Invalid lucyPermissionNoticeAfterSeconds ${JSON.stringify(value)} (whole seconds, 0-${MAX_LUCY_PERMISSION_NOTICE_AFTER_SECONDS}); dropped (using ${DEFAULT_LUCY_PERMISSION_NOTICE_AFTER_SECONDS})`,
      );
    }
  }

  let lucySaysMutedKinds: LucySaysMutableKind[] | undefined;
  if (raw.lucySaysMutedKinds !== undefined && raw.lucySaysMutedKinds !== null) {
    if (Array.isArray(raw.lucySaysMutedKinds)) {
      const kept = new Set<LucySaysMutableKind>();
      for (const value of raw.lucySaysMutedKinds) {
        if (isLucySaysMutableKind(value)) kept.add(value);
        else verbosityWarnings.push(`Unknown lucySaysMutedKinds entry ${JSON.stringify(value)}; dropped`);
      }
      if (kept.size > 0) lucySaysMutedKinds = [...kept];
    } else {
      verbosityWarnings.push('lucySaysMutedKinds must be a list; dropped (no kind muted)');
    }
  }

  let claudeAccountFailoverOrder: string[] | undefined;
  if (raw.claudeAccountFailoverOrder !== undefined && raw.claudeAccountFailoverOrder !== null) {
    if (Array.isArray(raw.claudeAccountFailoverOrder)) {
      const kept = new Set<string>();
      for (const value of raw.claudeAccountFailoverOrder) {
        const name = typeof value === 'string' ? value.trim() : '';
        if (name.length > 0 && name.length <= 200) kept.add(name);
        else verbosityWarnings.push(`Invalid claudeAccountFailoverOrder entry ${JSON.stringify(value)}; dropped`);
      }
      if (kept.size > 0) claudeAccountFailoverOrder = [...kept];
    } else {
      verbosityWarnings.push('claudeAccountFailoverOrder must be a list; dropped (automatic failover off)');
    }
  }

  const lucyInteractionLog = typeof raw.lucyInteractionLog === 'boolean'
    ? raw.lucyInteractionLog
    : DEFAULT_SETTINGS.lucyInteractionLog;

  let lucyMonthlyBudgetUsd: number | undefined;
  if (raw.lucyMonthlyBudgetUsd !== undefined && raw.lucyMonthlyBudgetUsd !== null) {
    if (typeof raw.lucyMonthlyBudgetUsd === 'number' && Number.isFinite(raw.lucyMonthlyBudgetUsd) && raw.lucyMonthlyBudgetUsd > 0) {
      lucyMonthlyBudgetUsd = raw.lucyMonthlyBudgetUsd;
    } else {
      verbosityWarnings.push(
        `Invalid lucyMonthlyBudgetUsd ${JSON.stringify(raw.lucyMonthlyBudgetUsd)} (positive USD number); dropped`,
      );
    }
  }

  let lucyDailyBurstBudgetUsd: number | undefined;
  if (raw.lucyDailyBurstBudgetUsd !== undefined && raw.lucyDailyBurstBudgetUsd !== null) {
    if (typeof raw.lucyDailyBurstBudgetUsd === 'number' && Number.isFinite(raw.lucyDailyBurstBudgetUsd) && raw.lucyDailyBurstBudgetUsd > 0) {
      lucyDailyBurstBudgetUsd = raw.lucyDailyBurstBudgetUsd;
    } else {
      verbosityWarnings.push(
        `Invalid lucyDailyBurstBudgetUsd ${JSON.stringify(raw.lucyDailyBurstBudgetUsd)} (positive USD number); dropped`,
      );
    }
  }

  // Missing or empty agentEffort means "no configured defaults" — each agent
  // uses its own CLI/model default effort. Explicit keys are validated and
  // kept; unknown agents / invalid levels are dropped with warnings.
  const configuredAgentEffort = isEmptyAgentEffortMap(raw.agentEffort)
    ? DEFAULT_SETTINGS.agentEffort
    : raw.agentEffort;
  const validatedAgentEffort = validateAgentEffort(configuredAgentEffort);
  const agentEffort = validatedAgentEffort.agentEffort;
  const agentEffortWarnings = validatedAgentEffort.warnings;
  const replySnippetValidation = validateReplySnippets(raw.replySnippets);

  return {
    warnings: [
      ...shortcutValidation.warnings,
      ...verbosityWarnings,
      ...agentEffortWarnings,
      ...quietHoursValidation.warnings,
      ...askRemindersValidation.warnings,
      ...replySnippetValidation.warnings,
      ...blacklistWarnings,
    ],
    settings: {
      githubPollingEnabled: enabled,
      githubPollingIntervalSec: interval,
      autoWatchOssSources,
      watchdogStaleThresholdSec: staleThreshold,
      repeatedErrorThreshold: errorThreshold,
      maxActiveTasks: maxTasks,
      cleanupWorktreeOnComplete,
      defaultAgentType,
      disallowAgentFallback,
      agentFallbackAllowlist,
      blacklistedAgentTypes,
      quotaHeadroomThreshold,
      roundRobinIndex,
      shortcutBindings: shortcutValidation.overrides,
      speakVerbosity,
      ...(speakVoice !== undefined ? { speakVoice } : {}),
      ...(lucyAutonomy !== undefined ? { lucyAutonomy } : {}),
      ...(lucyPermissionNoticeAfterSeconds !== undefined ? { lucyPermissionNoticeAfterSeconds } : {}),
      ...(lucySaysMutedKinds !== undefined ? { lucySaysMutedKinds } : {}),
      ...(claudeAccountFailoverOrder !== undefined ? { claudeAccountFailoverOrder } : {}),
      lucyInteractionLog,
      ...(lucyMonthlyBudgetUsd !== undefined ? { lucyMonthlyBudgetUsd } : {}),
      ...(lucyDailyBurstBudgetUsd !== undefined ? { lucyDailyBurstBudgetUsd } : {}),
      agentEffort,
      quietHours: quietHoursValidation.windows,
      askReminders: askRemindersValidation.schedule,
      replySnippets: replySnippetValidation.snippets,
      autoCloseCompletionReadyDelayMin: autoCloseDelayMin,
      completionReadyTtlMinutes,
      hungTaskReapEnabled,
      hungTaskReapMinutes,
      hungTaskReapWarningEnabled,
      hungTaskReapGraceSeconds,
      launchTimeoutSeconds,
      deadManScheduleMinutes,
      staleScheduleAlarmMinutes,
      providerParkAlarmMinutes,
      scheduleFailureAlertThreshold,
      maxPendingTasks,
      pendingTaskTtlMinutes,
      finishedAwaitingAckTtlMinutes,
      finishedAwaitingAckAckReaperEnabled,
      finishedAwaitingAckAckReapMinutes,
      finishedAwaitingAckAckReapGraceSeconds,
      hungSuspectTtlMinutes,
      hungSuspectTtlReclaimGraceSeconds,
      longRunningJobReclaimCapHours,
      firstHookDeadlineSeconds,
      spawnBurstLimit,
      spawnBurstWindowMinutes,
      idempotencyLedgerTtlMinutes,
      idempotencyLedgerMaxEntries,
      reservedActiveSlots,
      reservedSlotSources,
      postMergeCleanupBudgetMinutes,
      mergedFinishedSettleMinutes,
      automationKillSwitch,
      safeModeSince,
      idleRefineryEnabled,
      idleRefineryMinFreeSlots,
      idleRefineryCooldownMinutes,
    },
  };
}

/** Known concrete agent types — the only valid keys in an `agentEffort` map. */
const KNOWN_AGENT_TYPES: readonly AgentType[] = AVAILABLE_AGENT_TYPES.map((entry) => entry.type);

/**
 * Parse a settings array of agent types. Non-arrays fall back to `fallback`;
 * unknown entries are dropped; order is preserved and de-duplicated.
 */
function parseAgentTypeList(raw: unknown, fallback: readonly AgentType[]): AgentType[] {
  if (raw === undefined || raw === null) return [...fallback];
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<AgentType>();
  const out: AgentType[] = [];
  for (const entry of raw) {
    if (!isAgentType(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

/**
 * Validate the raw `agentEffort` map (#681). Drops anything that wouldn't
 * launch cleanly — unknown agent keys, non-string values, and effort levels
 * outside the agent's CLI-accepted set — emitting a warning for each so the
 * operator sees why their input was ignored. Returns a sparse, fully-valid
 * map; a malformed input collapses to `{}` after emitting a warning.
 */
function validateAgentEffort(raw: unknown): { agentEffort: AgentEffortMap; warnings: string[] } {
  const warnings: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    warnings.push(`Invalid agentEffort (expected an object); ignored`);
    return { agentEffort: {}, warnings };
  }

  const agentEffort: AgentEffortMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!KNOWN_AGENT_TYPES.includes(key as AgentType)) {
      warnings.push(`Unknown agentEffort agent ${JSON.stringify(key)}; ignored`);
      continue;
    }
    const agent = key as AgentType;
    if (typeof value !== 'string' || !isValidEffortForAgent(agent, value)) {
      warnings.push(
        `Invalid agentEffort for ${agent}: ${JSON.stringify(value)}; ` +
        `valid: ${effortLevelsForAgent(agent).join(', ')}; ignored`,
      );
      continue;
    }
    agentEffort[agent] = value as AgentEffortMap[AgentType];
  }
  return { agentEffort, warnings };
}

function isEmptyAgentEffortMap(raw: unknown): boolean {
  return raw === undefined
    || (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 0);
}

export interface SettingsLoadResult {
  settings: KookrSettings;
  loadedFromDefaults: boolean;
  warnings: string[];
  /**
   * When set, settings could not be trusted for the automation kill-switch
   * (corrupt JSON, unreadable file, or corrupt kill-switch field). Callers
   * must fail closed on autonomous launches and surface this on health
   * (`safeMode.loadError`) until a successful settings write recovers
   * (issue #2085). Absent for ENOENT (first-run defaults — kill-switch off).
   */
  loadError?: string;
}

/**
 * Defaults used when the on-disk settings file is corrupt or unreadable.
 * Forces the automation kill-switch engaged so schedule launches cannot run
 * on unknown state (issue #2085). ENOENT first-run does NOT use this path.
 */
function failClosedSettingsDefaults(
  loadError: string,
  nowIso: string,
): SettingsLoadResult {
  console.warn(
    `[settings] ${loadError}; SAFE MODE engaged (fail-closed autonomous launches)`,
  );
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      automationKillSwitch: true,
      safeModeSince: nowIso,
    },
    loadedFromDefaults: true,
    warnings: [],
    loadError,
  };
}

function describeKillSwitchValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Load settings from a JSON file.
 * - ENOENT (first run): defaults, kill-switch off, no loadError.
 * - Corrupt / unreadable / corrupt kill-switch field: defaults with
 *   kill-switch engaged + loadError (fail-closed autonomous launches, #2085).
 */
export async function loadSettings(
  filePath: string,
  nowIso: string = new Date().toISOString(),
): Promise<SettingsLoadResult> {
  try {
    const content = await readFile(filePath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return failClosedSettingsDefaults('Settings file is not valid JSON', nowIso);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return failClosedSettingsDefaults('Invalid settings file (not an object)', nowIso);
    }
    const raw = parsed as Record<string, unknown>;
    const validated = validateSettingsWithWarnings(raw);

    // Present-but-non-boolean kill-switch: fail closed (issue #2085). Missing
    // key keeps the upgrade-safe default (false) via validateSettings.
    if (raw.automationKillSwitch !== undefined && typeof raw.automationKillSwitch !== 'boolean') {
      const loadError =
        `Corrupt automationKillSwitch field (expected boolean, got ${describeKillSwitchValue(raw.automationKillSwitch)})`;
      console.warn(
        `[settings] ${loadError}; SAFE MODE engaged (fail-closed autonomous launches)`,
      );
      const since =
        validated.settings.safeModeSince
        ?? nowIso;
      return {
        settings: {
          ...validated.settings,
          automationKillSwitch: true,
          safeModeSince: since,
        },
        loadedFromDefaults: false,
        warnings: validated.warnings,
        loadError,
      };
    }

    return {
      settings: validated.settings,
      loadedFromDefaults: false,
      warnings: validated.warnings,
    };
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'ENOENT') {
      // File doesn't exist yet — normal on first run. Kill-switch stays off;
      // there is no operator-intended state to fail closed over.
      return { settings: { ...DEFAULT_SETTINGS }, loadedFromDefaults: true, warnings: [] };
    }
    const message = err instanceof Error ? err.message : String(err);
    return failClosedSettingsDefaults(`Failed to read settings file: ${message}`, nowIso);
  }
}

/**
 * Persist settings with write-to-temp + fsync + rename, owner-only.
 *
 * settings.json holds the automation kill-switch (SAFE MODE). A default umask
 * would leave it world-readable, so we force owner-only bits via the shared
 * atomic writer (unique temp name, fsync before rename, fchmod).
 */
export async function saveSettings(filePath: string, settings: KookrSettings): Promise<void> {
  // Kill-switch / SAFE MODE is operator control — match sibling secret stores.
  await atomicWriteFile(
    filePath,
    JSON.stringify(settings, null, 2) + '\n',
    { mode: 0o600 },
  );
}
