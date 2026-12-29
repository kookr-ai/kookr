# RFC: Mark Not Complete — Reverting False Completion Signals with Silent Agent Feedback and Learning

**Status:** Draft (v5 — post-Round-3 + consensus-attack final)
**Date:** 2026-12-29
**Author:** Jean Ibarz (with Gemini Helium)
**Related:** `docs/rfc/rfc-agent-signal-surface.md`, `docs/rfc/rfc-reap-grace-warning.md`, `docs/rfc/rfc-self-improving-agent-fleet.md`, `docs/rfc/rfc-incomplete-task-signal-evidence.md`

---

## Problem

When a coding agent in Kookr looks done too early, the operator has no clean way to say *"this task is not complete yet — hold on, I am waiting on something."* Today the operator faces three bad options:

1. **Do nothing and lose the task.** Automated sweeps force-complete `completion_ready` tasks in as little as **5 minutes** (in the 30 days preceding `2026-12-29T18:22:00Z` in `~/.kookr/audit.jsonl`: 435 ack-path reaps, 315 delivered auto-completes, and 1 TTL escalation — ~33% of all 2,240 completion events alongside 1,489 `task.complete` calls). Once closed, the task drops off the active board and has to be reopened manually.
2. **Snooze the finding and watch it stay "complete" anyway.** Snoozing only hides the finding card from the attention queue. It leaves the task labeled `"Signaled complete — waiting for review"`, leaves `pendingSignal` (the explicit agent completion signal) and `finishedSignalAt` (the timestamp surviving tool events) armed, and does not pause any of the nine automated close or terminate paths. A snoozed task still gets force-completed on schedule.
3. **Type a message to cancel the signal.** Sending a message clears the completion signal, but it forces the user to compose prose when they do not know what they are waiting for yet, and it immediately wakes the agent for a billable turn. After replying *"okay, standing by"* and ending its turn, the agent flips right back to `"Signaled Complete"`.

Even the existing **Dismiss** button on the completion banner does not fix this: it is hidden whenever the agent ended on a normal `Stop` with a final message (the common case), leaves `finishedSignalAt` armed, fails to mark new work so a merged PR still auto-closes the task, actually *unlocks* both `terminal-verdict-completion-sweep.ts:197` and `playbook-chain-service.ts:412` (both skip tasks only while `task.pendingSignal` is truthy), leaves the `"SIGNALED COMPLETE"` badge in place, and tells the agent nothing.

Across `2026-05-17` to `2026-12-29` (`94,090` rows in `~/.kookr/audit.jsonl` + `.1`), `"Keep it alive"` on `finished_awaiting_ack` warnings was clicked **2 times total** (0 in the last 30 days) against **4,283** warnings. Those 435 ack reaps and 315 delivered auto-completes measure the *auto-close population exposed to premature closure*, not confirmed false completions: out of **6,553** distinct auto-completed tasks, only **13** (~0.20%) were later reopened (and across all **86** `task.reopen` rows, **31** are `api:kookr:interrupted-tasks` restart reopens, while the most recent prior close was a non-manual sweep in **37** cases with a tracked event — including 14 `deliveredAutoComplete`, 13 `hungSuspectTtlReclaimed`, 5 `finishedAwaitingAckReaped`, 3 `hungTaskReap`, 1 `finishedAwaitingAckCapacityPressureReclaimed`, 1 `providerPausedTtlReclaimed`). Actual false-completion frequency is under-measured today because dismissals and snoozes go unlogged and operators often type a message or let tasks drop. In `supervisor-feedback-cases.jsonl`, **6 of 15** operator false-positive flags carry an empty reason, confirming that operators frequently cannot or do not want to explain why.

---

## Requirements

1. **One-click revert, zero reason prompt.** An operator (or CLI / API caller) can mark an active (`inProgress`) task **Not complete yet** in one action. A reason is optional at the API/CLI level and **never** prompted for by the UI.
2. **Revert both completion layers without lying about raw `turnState`.** The action clears the explicit `completion_ready` signal *and* suppresses the derived `"SIGNALED COMPLETE"` badge, notice, and completion chime for the reverted turn across server restarts, purely at projection/presentation time — leaving raw `turnState` (`'completed_turn'`) untouched.
3. **Consistent hold across every automated close/terminate path (all 9).** While a completion hold is active, none of Kookr's nine automated close/terminate paths — `finished-awaiting-ack-ack-reaper`, `finished-awaiting-ack-ttl-sweep`, `completion-ready-sweep`, `delivered-task-completion-sweep`, `terminal-verdict-completion-sweep`, `playbook-chain-service`, `reconciliation.ts` (`endedOnCleanTurn`), `hung-suspect-ttl-sweep` / `hung-task-reaper`, and `provider-paused-ttl-sweep` — may close or terminate the task, including across internal `await` TOCTOU windows in `agent-lifecycle.ts`, up to a bounded safety ceiling (default 12 h, reusing `longRunningJobReclaimCapHours`).
4. **Snooze respects completion intent without poisoning learning or resurrection.** Snoozing a task whose active finding looks complete (`isCompletionPresentation(...)`) defaults to placing a completion hold clamped to `min(durationMs, maxHoldMs)`, tags the feedback record `fromSnooze: true` (and does not increment `completionRevertCount`), and downgrades the snooze entry to `kind: 'task'` so unhiding or expiry never resurrects `"Signaled Complete"`.
5. **Signal the agent without wasting a turn — across all 5 providers.** Server enforcement rejects repeat `completion_ready` raises with `409 completion_held` (HTTP, outbox drain as `permanent_fail`, and `TaskStore.setPendingSignalChecked`), `bin/kookr-signal.js` prints clear waiting guidance instead of a bogus `KOOKR_TASK_ID` error, `bin/kookr-stop-nudge.js` stays silent while held without consuming its marker, and a one-shot advisory note is prepended at the provider-agnostic `UserInputDeliveryService.submitMessage` boundary on the next operator message (zero extra LLM turns, zero hook race, zero `interactionLog` pollution).
6. **Reuse the signal for learning via existing seams.** Explicit reverts append slim `false_completion` records to `SupervisorFeedbackCaseStore` (`supervisor-feedback-cases.jsonl`), increment `Task.completionRevertCount` (aggregated by `AgentType` in `outcome-ledger.ts`), enrich manual `reflect` prompts (`reflection-task.ts`), and enrich existing `task.reopen` audit rows with explicit auto-close provenance (excluding restart recovery). Reasonless holds never auto-write vague lines into `nb` notebooks.
7. **Ship switched on.** Every change is additive and revert-safe (no destructive migration, no extra model spend, no third-party calls, no new external dependency). Per repo policy, every slice ships enabled by default with no off-by-default feature flag.

### Non-Goals

- **No new `TaskStatus`.** `completionHold` is persisted overlay state on `inProgress` tasks, matching `pendingSignal` and `operatorNeeded`.
- **No mandatory reason dialog, no immediate PTY wake by default, and no LLM call at revert time.** Zero friction and zero wasted turns are hard user constraints.
- **No automatic rewriting of `nb` notebooks from reasonless holds.** Only reasoned reverts are highlighted for manual reflection; vague *"waiting for something"* holds stay out of the 200-line notebook cap.
- **No new persistence file or daemon.** Reuses `tasks.sqlite` (existing JSON task blob), `audit.jsonl`, and `supervisor-feedback-cases.jsonl`.
- **Deferred to Phase 2 (recorded explicitly in §7):** `advisoryWarning` / `detector-proposal-report.ts` cluster surface in `GET /api/finding-evidence-operations-diagnostics` backed by a rolling in-memory index, async `inspectTaskWorktrees` `dirtyWorktree` capture in the detached feedback append, event-linked hold release (`--until-pr-merged`, `--until-children-done`), headless CLI `--notify-now`, HTTP `DELETE /api/tasks/:id/not-complete`, a non-slot parked/waiting state (if `byClass.completionHeld` shows real slot starvation on `MAX_ACTIVE_TASKS = 10`), and the separate `POST /api/tasks/:id/keep-alive` `faaAckReapWarningCoordinator` bug fix.

---

## Design

### 1. Contracts & Separated Lifetimes (`shared` ↛ `core` ↛ `server`, `frontend` ↛ `core`)

Per `src/shared/protocol-boundary.test.ts:37-76` and `src/core/layer-boundary.test.ts:10-21`, shared DTOs and cross-surface predicates live in `src/shared/contracts/`, pure domain rules live in `src/core/`, and store/I/O logic lives in `src/server/`.

**New contract file — `src/shared/contracts/completion-hold.ts`:**
```ts
import type { TurnState } from './task-status.js';

/** Persisted on `Task.completionHold` in `tasks.sqlite` (never stores derived expiry). */
export interface TaskCompletionHold {
  /** ISO timestamp when the hold was placed or refreshed by an explicit revert. */
  markedAt: string;
  /**
   * Optional ISO expiry, ALWAYS clamped at write time to
   * `min(now + requestedDurationMs, markedAt + maxHoldMs)` (default ceiling 12h,
   * reusing `longRunningJobReclaimCapHours`). Absent = expires at `markedAt + maxHoldMs`.
   */
  holdUntil?: string;
  /** Optional free-text reason (never required, never prompted in UI). */
  reason?: string;
  /** Server-internal one-shot flag: true until prepended on next operator delivery. */
  pendingAgentNotice?: boolean;
  /** Server-internal marker: true when placed automatically via Snooze (stripped from wire view). */
  fromSnooze?: boolean;
}

/** Wire projection on `AgentState.completionHold` and API responses (internal flags stripped). */
export interface TaskCompletionHoldView {
  markedAt: string;
  holdUntil?: string;
  reason?: string;
  /** Server-computed expiry against the live `longRunningJobReclaimCapHours` ceiling. */
  effectiveExpiresAt: string;
}

/** Shared by server (`anomaly-handler`) and frontend (`DetailPanel`, `FindingCard`, `SnoozeDialog`, `DetailHeaderActions`). */
export function isCompletionPresentation(input: {
  pendingSignalKind?: string;
  anomalyType?: string;
  anomalySubType?: string;
  turnState?: TurnState;
}): boolean {
  return (
    input.pendingSignalKind === 'completion_ready'
    || (
      input.anomalyType === 'needs_input'
      && input.anomalySubType !== 'ask_user_question'
      && input.turnState === 'completed_turn'
    )
  );
}
```

**Three minimal, separate fields on `Task` (`src/core/task-read-model.ts`):**
- `completionHold?: TaskCompletionHold` — the **active** hold only. Cleared on explicit undo (`clearCompletionHold`), on `operatorPrompt === true` (when `deliveryCreatedAt >= markedAt`), on terminal transitions, and on **terminal → `open`** reopens (never on `inProgress -> open` rotation!).
- `revertedCompletionSignalId?: string` — **durable per-turn Layer-B suppression**, stored *outside* `completionHold`. When `holdUntil` or the 12 h ceiling expires, `completionHold` ends while `revertedCompletionSignalId` keeps suppressing that *same* old turn so `"SIGNALED COMPLETE"` never flashes back. Cleared on explicit undo (`Resume review`), `operatorPrompt === true`, terminal transitions, and terminal → `open` reopens.
- `completionRevertCount?: number` — single monotonic counter incremented **only** on explicit reverts (`fromSnooze !== true`), surviving hold clears and reopens.

`actor`, `fromSnooze`, and reverted `pendingSignal` metadata live **exclusively** in `audit.jsonl` (via `appendAuditRow` from `src/core/audit-log.ts`) and `supervisor-feedback-cases.jsonl` — never duplicated onto `Task`.

**Pure helpers — `src/core/completion-hold.ts`:**
- `DEFAULT_MAX_COMPLETION_HOLD_MS = 12 * 60 * 60 * 1000` (fallback only where callers inject live `longRunningJobReclaimCapHours * 3_600_000`; `maxHoldMs` is a **required** parameter on `isCompletionHoldActive`, `hasUnexpiredCompletionHold`, and `effectiveCompletionHoldExpiresAtMs` so no caller silently forgets the live setting!).
- `effectiveCompletionHoldExpiresAtMs(hold, maxHoldMs)` → `min(parsed(holdUntil) ?? Infinity, parsed(markedAt) + maxHoldMs)` (`NaN` if `markedAt` is invalid).
- `hasUnexpiredCompletionHold(task, nowMs, maxHoldMs)` → `true` iff `!isTerminalStatus(task.status)`, `task.completionHold` is set, and `Number.isFinite(exp) && nowMs < exp` (covers `open` / `pending` preserved holds during `switchClaudeAccount`, probe re-parks, legacy `stop`, and `reconciliation.ts` before `startTask`).
- `isCompletionHoldActive(task, nowMs, maxHoldMs)` → Accept `Pick<Task, 'status'> & { completionHold?: Pick<TaskCompletionHold, 'markedAt' | 'holdUntil' | 'reason'> }` (so `TaskCompletionHoldView` works cleanly too); `true` iff `task.status === 'inProgress'` and unexpired.
- `isCompletionSignalReverted(task, signalId)` → `Boolean(signalId && task.revertedCompletionSignalId === signalId)`.
- `toCompletionHoldView(hold, maxHoldMs)` → strips `pendingAgentNotice` and `fromSnooze`, attaches `effectiveExpiresAt` (returns `undefined` if invalid/expired).

**`maxHoldMs` propagation contract:** Reuse the **already-existing** `getLongRunningJobReclaimCapMs` thunk (`() => currentSettings.longRunningJobReclaimCapHours * 3_600_000` in `src/server/routes/shared.ts:1131`, `src/server/lifecycle-timers.ts:384`, `src/server/index.ts:3524, 4721`) — do not introduce a duplicate synonym getter. Pass it to every runtime boundary: `CompletionHoldService`, `TaskStore` (`setPendingSignalChecked` / `evaluateCompletionSignal`), `agent-lifecycle.ts` (`completeTask` / `terminateTask`), `reconcile` (`index.ts:1652`, `lifecycle-timers.ts:2006`), `buildSnapshotProjection` / `getSnapshotAgentsForClient` (`get-snapshot.ts:270, 308, 445, 490, 575, 606`, `event-pipeline.ts:346`, `lifecycle-handler.ts:333, 621`, `bootstrap/create-realtime-services.ts:366`, `index.ts:1210`, `ws.ts:470, 569`, `task-lifecycle-commands.ts:768, 955`), `resolveTaskAttentionSignals` (all **7** callers: `index.ts:2241, 2935, 2970`, `lifecycle-timers.ts:2397`, `diagnostics-routes.ts:490`, `metrics-routes.ts:194`, `task-routes.ts:1969`), `deriveStuckReason` (`get-snapshot.ts:308`, `task-routes.ts:1970`), `evaluateHungTaskReap` (`lifecycle-timers.ts:918, 1215`), `isTaskHungSuspect`, `PlaybookChainService`, `provider-paused-ttl-sweep.ts`, `delivered-task-completion-sweep.ts`, `terminal-verdict-completion-sweep.ts`, and `task-routes.ts`.

**Hold merge rules:**
- **Snooze (`fromSnooze: true`) on an already-held task:** never shortens an existing longer hold (`newHoldUntil = max(existingEffective, clampedSnoozeUntil)`), and never turns an explicit hold (`fromSnooze !== true`) into a `fromSnooze` hold.
- **Explicit `"Not complete yet"` on a snoozed-and-held task (`existing.fromSnooze === true`):** promotes it to an explicit hold (`fromSnooze: false`), clears the shorter snooze `holdUntil`, increments `completionRevertCount`, appends the explicit `false_completion` record, and re-arms `pendingAgentNotice: true`.
- **Same already-held explicit turn clicked twice:** idempotent — updates `reason` only if newly supplied, does not increment `completionRevertCount` or append duplicate `false_completion` records. A revert on a *new* turn (`latestCompletionSignal.id` or `pendingSignal.raisedAt` differs) increments `completionRevertCount` and re-arms `pendingAgentNotice: true`.

---

### 2. Single Process-Wide Owner: `CompletionHoldService`

`TaskLifecycleCommands` is instantiated **twice** (`src/server/routes/task-routes.ts:166` / `routes.ts:200` and `src/server/ws-handlers/lifecycle-handler.ts:155`), is absent from `AnomalyHandler`, and holds none of `attentionQueue`, the three `ReapWarningCoordinator`s, or `supervisorFeedbackCaseStore`. Create **one** process-wide `CompletionHoldService` (`src/server/completion-hold-service.ts`), instantiated **once** in `src/server/index.ts` (after line 3227, where `supervisorFeedbackCaseStore`, the three coordinators, and `currentSettings` already exist) and injected via `src/server/routes/shared.ts` and `src/server/ws-connection-handler.ts:169-175` into `task-routes.ts`, `LifecycleHandler`, and `AnomalyHandler`.

**Exact atomic steps inside `CompletionHoldService.markTaskIncomplete(taskId, opts)`:**
1. Validate task exists and `task.status === 'inProgress'` (reject `SharedTask` with 403 / warning, non-`inProgress` with `409 task_not_active`).
2. Snapshot active completion evidence (`pendingSignal`, `latestCompletionSignal?.id`, `source: 'explicit_signal' | 'derived_completed_turn' | 'both'`), `isDuplicateSameTurn`, and strictly synchronous in-memory `objectiveState` (from `githubStateStore.getTaskState` filtered through `splitOwnPullRequests` per `src/server/routes/task-changes-routes.ts:55`, `monitor.outstandingSubagents`, `monitor.osJobHeldAgents`, and `pendingSignal?.source` — zero `git`/`gh` subprocesses).
3. Compute clamped `holdUntil` (or `undefined` for explicit full-ceiling hold) using the merge rules in §1.
4. Atomically on `taskStore`: clear `pendingSignal` (if `kind === 'completion_ready'`), clear `finishedSignalAt`, call `markNewWorkRequested(taskId)`, set `completionHold` (with `pendingAgentNotice: true` on a new revert), set `revertedCompletionSignalId` (when `latestCompletionSignal?.id` is present), and increment `completionRevertCount` (only when `!opts.fromSnooze && !isDuplicateSameTurn`).
5. Clear any live warning across all three coordinators (`faaAckReapWarningCoordinator`, `hungSuspectTtlReapWarningCoordinator`, `reapWarningCoordinator`) using a new `'incomplete'` reason in `ReapWarningClearedReason` (`src/core/reap-warning-coordinator.ts:109`) plus a `clearedIncompleteTotal` counter in `ReapWarningMetrics` (`src/core/reap-warning-coordinator.ts:152-168, 343-348`), and widen the closed `reason` unions in `appendFaaReapWarningClearedAudit` (`finished-awaiting-ack-ack-reaper.ts:499`) and `appendReapWarningClearedAudit` (`lifecycle-timers.ts:1255`) to include `'incomplete'`.
6. Unless `opts.skipQueueRemove === true`, remove active `needs_input` (`subType !== 'ask_user_question'`) entry from `attentionQueue` for the task's live session; leave real `ask_user_question` and non-completion anomalies untouched.
7. If not a duplicate same-turn revert, append `task.completionReverted` via `appendAuditRow` (`src/core/audit-log.ts`) and fire-and-forget `supervisorFeedbackCaseStore.append(record).catch(warn)` (explicit `.catch()` because `appendChain` still rejects the returned promise on disk error; `snapshot: {}` to keep JSONL slim).
8. Broadcast immediate task `update` via an injected `broadcastTaskUpdate(taskId)` callback extracted from `LifecycleHandler` (`src/server/ws-handlers/lifecycle-handler.ts:619-629`).

**Terminal & terminal-reopen clearing chokepoint (preserving holds across `inProgress -> open`!):**
- Clear `completionHold` and `revertedCompletionSignalId` (preserving `completionRevertCount`) inside `TaskStore.completeTask`, `TaskStore.terminateTask`, and `TaskStore.cancelTask`.
- Inside `TaskStore.reopenTask` (`src/core/tasks.ts:1321`), clear `completionHold` and `revertedCompletionSignalId` **only when `isTerminalStatus(priorStatus)` is true** (e.g., operator reopen and `crash-recovery.ts:365`) — **never** on `inProgress -> open` rotations (`switchClaudeAccount` / automatic quota failover at `switch-claude-account.ts:171`, `crash-recovery.ts:670, 857`, `launch-service.ts:3505`, `agent-lifecycle.ts:1255`, `reconciliation.ts:276`, `startup-recovery.ts:319`, `lifecycle-handler.ts:318`), matching the existing invariant documented at `src/server/use-cases/task-lifecycle-commands.ts:402-406`.

**Entry points (all delegate to `CompletionHoldService`):**
- **WebSocket:** `{ type: 'markTaskIncomplete'; taskId: string; reason?: string; holdDurationMs?: number }` and `{ type: 'clearCompletionHold'; taskId: string }` (in `messages.ts`, `client-message-schema.ts`, `ws.ts`, `lifecycle-handler.ts`; denied to read-only viewers). `clearCompletionHold` is allowed on any non-terminal task (`open` / `pending` / `inProgress`; no-op on terminal) and removes both `completionHold` and `revertedCompletionSignalId` (clean accidental-click undo; does not restore `pendingSignal`).
- **HTTP:** `POST /api/tasks/:id/not-complete` (`{ reason?, holdForMs? }`). Auth matches `/complete` and `/reopen` (`isAuthorizedSupervisorRequest` — optional local-first token gate when `KOOKR_SUPERVISOR_TOKEN` is unset; attributed via `X-Kookr-Actor`).
- **CLI:** `kookr not-complete <taskId> [--for <duration>] [--reason "<text>"] [--json]` (`src/cli/kookr-not-complete.ts`, `bin/kookr.js`, `src/cli/kookr-completion.ts`), sending `cliAuthHeaders`.
- **`dismissAgentSignal` compatibility:** Route to `markTaskIncomplete` **only** when `task?.status === 'inProgress' && task.pendingSignal?.kind === 'completion_ready'` (and not a `SharedTask`). Non-`inProgress` orphan signals fall back to `clearPendingSignal`.
- **Snooze ordering (`src/server/ws-handlers/anomaly-handler.ts:185-259`):**
  1. Inspect `queue.peek(msg.agentId)` (NOT `getAnomaly`, which falls back to `lastRemoved`!). Check `isCompletionPresentation({ pendingSignalKind, anomalyType: peeked?.type, anomalySubType: peeked?.subType, turnState })`.
  2. When `true` and `msg.markIncomplete !== false`, **validate and run `markTaskIncomplete` first** (with `skipQueueRemove: true, fromSnooze: true, holdDurationMs: msg.durationMs`) — if it rejects (`SharedTask` or race to terminal), abort without leaving a ghost snooze!
  3. Call `queue.snooze(...)` and immediately call a new `AttentionQueue.downgradeSnoozeToTask(key)` method (strips the reverted `needs_input` `anomaly`, setting `kind: 'task'` and an internal `suppressCompletionAnomaly: true` flag). Update `AttentionQueue.enqueue` / `shouldWakeSnooze` (`src/core/attention-queue.ts:135-145, 471-472`) so while `suppressCompletionAnomaly` is set, a non-`ask_user_question` `needs_input` anomaly **neither** triggers `wakeOnChange` deletion **nor** re-attaches to `snoozed.anomaly` on timed snoozes. `src/server/snooze-restore.ts:24-27` and `deserializeSnoozed` (`src/core/task-persistence.ts:940-991`) already handle `kind: 'task'` entries with `anomaly === undefined` cleanly, so neither `cancelSnooze` nor expiry ever resurrects `"Signaled Complete"`.
  4. Clicking **`Show task`** (`cancelSnooze`) on a held snoozed row un-hides the row **without** clearing `completionHold` or `revertedCompletionSignalId` (zero surprise auto-close).

---

### 3. Layer-B Suppression & API Projections

- **Do NOT touch `src/core/monitor.ts` / `suppressedCompletionSignalIds`.** Raw `turnState` stays `'completed_turn'`.
- **Sole Layer-B owner: `src/server/use-cases/snapshot-projection.ts:115, 312-360`:**
  - Thread `nowMs` and `maxHoldMs` into `buildSnapshotProjection` (and its callers: `event-pipeline.ts:346`, `get-snapshot.ts:270, 308, 445, 490, 575, 606`, `lifecycle-handler.ts:621`).
  - Read `task.completionHold` and `task.revertedCompletionSignalId` directly off `meta.task` (so `broadcastTaskUpdate` can never drop them).
  - Attach `state.completionHold = toCompletionHoldView(task.completionHold, maxHoldMs)` when active (stripping `pendingAgentNotice` and `fromSnooze`).
  - Omit `state.latestCompletionSignal` whenever `isCompletionHoldActive(...)` or `isCompletionSignalReverted(task, latestCompletionSignal?.id)` is true — automatically silencing `useTaskCompletionChime.ts:39-41` — **and** expose `state.completionSignalReverted = true` on `AgentState` whenever `task.revertedCompletionSignalId` is set (so UI badges keying on `turnState === 'completed_turn'` in `DetailPanel.tsx:1068-1069, 1086-1088, 1622`, `presentation.ts:308, 404, 417, 637`, and `avatar/desk.ts:42` do not revert to `"SIGNALED COMPLETE"` after `completionHold` expires).
  - *Replay-stability caveat:* `deriveLatestCompletionSignal().id` (`src/core/completion-signal.ts:28-35, 260-270`) hashes Monitor's in-memory `eventSeq` (`src/core/monitor.ts:415-429`), which `src/server/supervision-service.ts:193-196` notes can be renumbered on fallback raw-file replay or `ActivityLedger` rotation. Normal restarts preserve `id`, while renumbered replays fall back to `completionSignalReverted` remaining true until the next operator prompt / undo / terminal transition (or Phase 2 adding an `eventSeq`-independent `normalizedMessage` hash).
- **REST projections:**
  - `ApiTask` / `GET /api/tasks/:id` (`src/server/routes/task-routes.ts:562-573, 1921`): change `ApiTask` to `Omit<Task, 'completionHold'> & { completionHold?: TaskCompletionHoldView; ... }` so internal `pendingAgentNotice` and `fromSnooze` can never leak. Because `toCompletionHoldView` returns `undefined` when invalid or expired, `Boolean(task.completionHold)` encodes active state directly with zero extra boolean field.
  - `CompactApiTask` & `toCompactApiTask` (`src/server/routes/task-routes.ts:2028-2107`): include `completionHold` (`TaskCompletionHoldView`) only — omit `completionRevertCount`.
  - `TaskAttentionSubject` (`src/server/task-attention-signals.ts:15-19, 75-120`): widen to include `completionHold?` and pass `maxHoldMs` across all **7** callers (`index.ts:2241, 2935, 2970`, `lifecycle-timers.ts:2397`, `diagnostics-routes.ts:490`, `metrics-routes.ts:194`, `task-routes.ts:1969`).
  - *No `LookTask` edit needed:* `operatorAttention` (`src/core/lucy-operator/attention.ts:81-98`) checks only `AttentionQueue` findings and `task.pendingSignal?.kind === 'completion_ready'`, both cleared by `markTaskIncomplete` (and `action-wiring.ts:92` `saysFinished` checks `pendingSignal` and `finishedSignalAt`, both cleared too).

---

### 4. Complete Immunity Matrix (All 9 Automated Close / Terminate Paths)

**Consolidated `agent-lifecycle.ts` internal TOCTOU guards (strict `CompletionHeldError` contract):**
- Export a typed `CompletionHeldError` from `src/server/agent-lifecycle.ts`. **Never** bare-`return` from `completeTask` or `terminateTask` — callers would otherwise run post-close bookkeeping (digests, alerts, disposition stamps, audit rows).
- Inside `completeTask` (`src/server/agent-lifecycle.ts:753-756`), **immediately after `const task = deps.taskStore.getTask(taskId)`** (right after `await flushTaskTokenUsageBestEffort`, **before** `planTerminalClassification` / `reclassifyProviderTransientFailure` at `:769/:914`, `stampTaskCompletionProvenance`, `completeLiveSessionsInBackground`, and `deps.queue?.purgeTask`): when `opts.respectCompletionHold === true` and `isCompletionHoldActive(task, nowMs, maxHoldMs)` is true, throw `CompletionHeldError`.
- Inside `terminateTask(taskId, deps, cause?, opts?: { respectCompletionHold?: boolean; maxHoldMs?: number })` (`src/server/agent-lifecycle.ts:1022-1032`): when `opts?.respectCompletionHold === true`, throw `CompletionHeldError` **both before `await stopAllLiveSessions`** (avoiding destructive kill!) **and immediately after it** (before `deps.queue?.purgeTask` and `deps.taskStore.terminateTask`).
- **All 9 automated callers** (`finished-awaiting-ack-ack-reaper.ts:352`, `finished-awaiting-ack-ttl-sweep.ts:449, 551`, `completion-ready-sweep.ts:178`, `delivered-task-completion-sweep.ts:491`, `terminal-verdict-completion-sweep.ts:274`, `hung-suspect-ttl-sweep.ts:589`, `provider-paused-ttl-sweep.ts:752`, `hung-task-reaper.ts:341`, and `index.ts:2491` `completeIteration` returning `false`) catch `CompletionHeldError` **before** their generic error handler and skip quietly — no audit row, no alert, no `reapFailedTotal`, no `failedReapAt`, no `armRewarnSuppression`, no `completionDigest` overwrite, and no `disposition` stamp.

| Path | File | Guard & behavior while held |
|---|---|---|
| 1. FAA ack-path reaper (5 m + 60 s grace) | `src/server/finished-awaiting-ack-ack-reaper.ts` | Signal cleared + `respectCompletionHold: true` (catches `CompletionHeldError`) |
| 2. FAA TTL sweep (5 m / 12 m / 15 m / 30 m) | `src/server/finished-awaiting-ack-ttl-sweep.ts` | Signal cleared + `respectCompletionHold: true` (catches `CompletionHeldError`) |
| 3. Completion-ready sweep (30 m / 120 m) | `src/server/completion-ready-sweep.ts` | Signal cleared + sync check before `surfaceDirtyWorktreeOnHeadlessCompletion` (`:172`) + `respectCompletionHold: true` (catches `CompletionHeldError`) |
| 4. Delivered-task completion sweep (2 m / 10 m) | `src/core/completion/delivered-task-completion.ts`, `src/server/delivered-task-completion-sweep.ts:426` | Check `isCompletionHoldActive` and call `tracker.forget(task.id)` **before** `tracker.observe(task.id, nowMs)` at `:426`; `'completion_held'` in `classifyDeliveredCompletion`; check before `appendSignalOutbox` (`:284`), re-check after it, and call `removeSignalOutboxEntry` on abort; check before `surfaceDirtyWorktreeOnHeadlessCompletion` (`:483`); `respectCompletionHold: true` (catches `CompletionHeldError`) |
| 5. Terminal-verdict completion sweep | `src/server/terminal-verdict-completion-sweep.ts:197` | `if (isCompletionHoldActive(...)) return null` + `respectCompletionHold: true` (catches `CompletionHeldError`) |
| 6. Playbook-chain idle backstop | `src/server/playbook-chain-service.ts:410-417` | Guard `isIdle()` with `isCompletionHoldActive` (`closeSignalledTip` already requires `pendingSignal?.kind === 'completion_ready'`, and `completeIteration` catches `CompletionHeldError` returning `false`) |
| 7. Reconciliation `endedOnCleanTurn` (and boot stale-open sweep) | `src/server/reconciliation.ts:303-331, 430-432` | Check `hasUnexpiredCompletionHold(latestTask, nowMs, maxHoldMs)` **before `taskStore.startTask(latestTask.id)`** (`:305`) and skip the **entire** `open -> inProgress -> endedOnCleanTurn / else terminateTask` block while held (covers preserved `open` holds from legacy `stop` too!). Also guard the boot "stale open launch" sweep (`:430-432`) with `hasUnexpiredCompletionHold` so a restart during a `switchClaudeAccount` re-park does not terminate a held task. Once the hold expires, the next periodic reconcile tick reconciles normally. |
| 8. Hung-suspect TTL (25 m) & Hung-task reaper (3 h) | `src/core/hung-task-reaper.ts:118-136, 211-228`, `src/core/hung-suspect-ttl.ts`, `src/server/hung-suspect-ttl-sweep.ts`, `src/server/hung-task-reaper.ts` | Guard `evaluateHungTaskReap` (`'completion_held'`, incl. `lifecycle-timers.ts:918, 1215`) and `isTaskHungSuspect` (returns `false` *before* `stale_agent` short-circuit!) + `respectCompletionHold: true` in `terminateTask` (catches `CompletionHeldError`) |
| 9. Provider-paused TTL sweep | `src/server/provider-paused-ttl-sweep.ts:713, 752` | Filter held tasks **before** candidate selection / `recordProviderPause(task, 'provider_paused_ttl')` (`:713`) + `respectCompletionHold: true` in `terminateTask` (`:752`, catches `CompletionHeldError`) |

*(Note: `src/server/first-hook-deadline-sweep.ts` only fires when `firstHookAt === 0`, unreachable after a completion signal; `src/server/live-work-veto.ts` needs no widening because paths 1–3 already require `pendingSignal` and path 4 checks directly.)*

**Capacity honesty (`TaskCapacityClass`, NOT `working`!) & side benefits from guarding `isTaskHungSuspect`:**
- **Do NOT classify held tasks as `working` (`effectiveWorking`).** `MAX_ACTIVE_TASKS = 10` (`src/server/config.ts:4`) caps all `inProgress` tasks, and `src/core/capacity-ledger.ts:12-16, 74-96, 430-453, 489-508` explicitly separates `effectiveWorking` from `phantomActive` to prevent the 2026-07-24 capacity deadlock (11 FAA + 1 hung + 0 working). Add **`'completionHeld'`** to `TaskCapacityClass` (`src/core/capacity-ledger.ts:19-50`), returned when `task.status === 'inProgress'` and `deps.isCompletionHeld === true` (checked **before** `isHungSuspect` and passed from all 6 production `buildCapacityLedger` callers: `launch-service.ts:1108`, `metrics-routes.ts:190`, `diagnostics-routes.ts:486`, `index.ts:2238, 2931, 2966`). Count `byClass.completionHeld` in **`phantomActive`** (NOT `effectiveWorking`), keeping `active` unchanged (`effectiveWorking + phantomActive`) so:
  - `free` still reflects real PTY/worktree occupancy (never overselling slots),
  - `effectiveUtilizationPct` and `evaluateCapacityThroughputVerdict` never report `healthy_throughput` while held tasks squat 8–10 slots,
  - `capacityHasResidualPhantomPressure` stays accurate for remaining unheld FAA/paused squatters (`idleEffectiveSlots` is not falsely driven to `0`), and
  - `prometheus-exposition.ts:647` exposes `completionHeld` automatically because it iterates `TASK_CAPACITY_CLASSES`.
  - *Slot-pinning tradeoff:* Held `inProgress` tasks still occupy a concurrency slot until released, replied to, or expired at the 12 h ceiling. Making `byClass.completionHeld` first-class in `CapacityLedger` keeps that cost visible from day one; if real telemetry shows slot starvation, Phase 2 can introduce a non-slot parked/waiting state (or revisit the Snooze default-checked checkbox).
- `hungSuspectResidualAlerter` (`src/server/lifecycle-timers.ts:2491-2499`) and `snapshotPastTtlCandidateJobs` (`src/server/hung-suspect-ttl-sweep.ts:726-740`) also skip `isCompletionHoldActive` directly (preventing false Discord pages).
- `deriveStuckReason` (`src/core/stuck-reason.ts:86-109`) accepts `completionHeld?: boolean` (passed from `get-snapshot.ts:308` and `task-routes.ts:1970`) and suppresses **only** the `'hung_suspect'` branch (`:98`), keeping `'provider_paused'`, `'permission_blocked'`, and `'waiting_on_input'` (for preserved `AskUserQuestion`) visible!

**Post-expiry PR-merge rule:** Because `tracker.forget(task.id)` runs while held (before `tracker.observe`), a PR merged before or during the hold gets a fresh 10-minute `firstObservedMergedAtMs` budget once the hold expires. (Caveat: if the PR merged more than 2 hours before expiry, `sinceActualMergeMs` in `delivered-task-completion.ts:392-397` already exceeds `MAX_POST_MERGE_LIVE_WORK_MS`, disabling `isStillWorking` extension after that 10-minute window — acceptable bounded ceiling behavior, documented here.)

**Explicit `terminalSource` stamping (for accurate `task.reopen` provenance):**
Add `'faa_ack_reaper'`, `'faa_ttl_sweep'`, `'completion_ready_sweep'`, and `'terminal_verdict_sweep'` to `TerminalTransitionSource` (`src/shared/contracts/task.ts:489-500`) and pass them on those 4 completion sweeps so `task.terminalReceipt` stops collapsing them into `task_self / completed_normal` (`src/core/terminal-receipt.ts:81-108`). **Do NOT reuse `'delivered_sweep'` for `finished_after_merge`** (`delivered-task-completion-sweep.ts:494`): `src/core/playbook-chain.ts:186` treats `'delivered_sweep'` as unhealthy (`CHAIN_RUNAWAY_STREAK`), and issue #2847 intentionally kept `finished_after_merge` separate because the agent did say it was finished. Keep `finished_after_merge` distinguishable via its own literal (e.g. `'delivered_settle_sweep'`) or `detail` without touching `'delivered_sweep'`.

**Clear on `operatorPrompt === true` (`src/server/event-pipeline.ts:627, 636, 779`):** Gate clearing `completionHold` and `revertedCompletionSignalId` on `deliveryCreatedAt >= Date.parse(completionHold.markedAt)` (so a hold clicked right after pressing Send is not wiped milliseconds later by the racing `UserPromptSubmit`), keeping `newWorkRequestedAt` stamped. Note: `agy-cli` *does* emit `{ type: 'user_prompt' }` on `PreInvocation(invocationNum === 0)` (`src/adapters/agy-hook-decoder.ts:165-180`), so composer replies clear holds on all 5 providers; raw-terminal typing outside Kookr's composer has no delivery snapshot, so operators click `Resume review` if needed before the 12 h cap.

---

### 5. Signaling the Agent (Silent by Default, Provider-Agnostic)

1. **Unified `completion_ready` admission gate (`409 completion_held`):**
   - Add `TaskStore.setPendingSignalChecked(taskId, signal, { nowMs, maxHoldMs })` returning `'stored' | 'not_found' | 'completion_held'` (checking `hasUnexpiredCompletionHold` so preserved `open`/`pending` holds during `switchClaudeAccount` or probe re-parks cannot be bypassed, and **returning `'completion_held'` before `recordProcessedSignal`** at `src/core/tasks.ts:693`!). Migrate all 3 `completion_ready` writers to it:
     - `POST /api/tasks/:id/signal` (`src/server/routes/task-routes.ts:1551-1715`): check `hasUnexpiredCompletionHold` **before** async gates, **on `getProcessedSignal(signalId)` replay** (return `409 completion_held`, not `200 ok: true`), **after** async gates (`:1687`), and map `'completion_held'` → `409` / `'not_found'` → `404` on `setPendingSignalChecked` (`:1705`). Response includes `{ code: 'completion_held', error: '...', hold: { markedAt, effectiveExpiresAt, reason?, revertCount } }`.
     - `SignalOutboxService.deliverLocal` (`src/server/signal-outbox-service.ts:212-327`): check `hasUnexpiredCompletionHold` **before** `getProcessedSignal` replay (`:217`) and map `'completion_held'` from `setPendingSignalChecked` (`:307`) to **`permanent_fail`** (skipping `onTaskOutcome` — **never** defer/hold in the spool!).
     - `delivered-task-completion-sweep.ts:283-299` (`raiseCompletionReadyViaOutbox`): check `isCompletionHoldActive` before `appendSignalOutbox` (`:284`), re-check after it, use `setPendingSignalChecked`, and on `'completion_held'` (or `'not_found'`) **call `await removeSignalOutboxEntry(opts.spoolDir, entry.signalId)`** before aborting (so no orphan remains in `pending.jsonl`!), skipping `onTaskOutcome` and `completeTask`.
   - `TaskStore.evaluateCompletionSignal` (`src/core/tasks.ts:766-794`, `src/core/completion-signal.ts:133-160`): returns `{ action: 'skip', reason: 'completion_held' }` while held.
   - **`bin/kookr-signal.js:503-545`**: recognize `serverCode === 'completion_held'`, emit JSON code `'COMPLETION_HELD'`, print the server guidance, and omit the bogus `"Your KOOKR_TASK_ID may be wrong or the task may already be finished."` line.
2. **Provider-agnostic one-shot delivery prepend (`UserInputDeliveryService.submitMessage`):**
   - Pass a narrow port into `new UserInputDeliveryService(...)` (`src/server/index.ts:942`):
     `completionHoldNotice?: { peek(sessionId: string): { text: string; taskId: string; markedAt: string } | undefined; markDelivered(taskId: string, expectedMarkedAt: string): void }`.
   - Only when `isOperatorDeliverySource(source)` is true, `isCompletionHoldActive(...)` holds (`pendingAgentNotice === true`), and **`!text.trimStart().startsWith('/')`** (never corrupt slash commands like `/compact` or `/clear`!), prepend:
     > `[Kookr note: you previously signaled complete on this task and the operator marked it NOT complete (<revertCount>x, last at <markedAt><"; reason: ..." if present>). Confirm the missing work is genuinely resolved before raising completion-ready again.]`
   - **Keep three internal paths clean:**
     - `wireText` (server-internal field on delivery record, stripped from `getSnapshot` / client projection): sent to `adapter.sendInput` and matched verbatim in `observeProviderUserPrompt` (so `operatorPrompt === true` works!).
     - `operatorText` (raw `delivery.text`): written to `interactionLog` (`content: operatorText`, never polluting friction/reflection logs!) and exposed by `getSnapshot`.
     - `paneShowsUnsubmittedDelivery` (`src/server/user-input-delivery-service.ts:54-74`): when a delivery carried `wireText`, match a distinctive operator-text line/substring (not the constant 48-char `[Kookr note: ...]` prefix) so Enter-retries still fire accurately.
     - `observeProviderUserPrompt` (`src/server/user-input-delivery-service.ts:149-174`): widen return value to `{ source: UserInputDeliverySource; createdAtMs: number } | undefined` so `event-pipeline.ts:636, 779` can enforce `deliveryCreatedAtMs >= Date.parse(completionHold.markedAt)`.
     - `markDelivered(taskId, expectedMarkedAt)` runs **only after `sendInput` succeeds** (never before `guardChoiceDialog`, so a refusal does not swallow the note!) and only clears `pendingAgentNotice` when `completionHold.markedAt === expectedMarkedAt` (never wiping a fresh hold placed mid-`sendInput`), serialized per session.
3. **Stop-hook & retro-hook alignment:**
   - `bin/kookr-stop-nudge.js:141, 210`: switch `fetchTask` to `GET /api/tasks/:id` (removing the stale comment). Check `Boolean(task.completionHold)` **before** `if (task.pendingSignal)` and return `done(false)` **without** writing `~/.kookr/stop-nudge/<taskId>`. (Applies to `claude-code`, `agy-cli`, and `opencode`; `codex-cli` and `grok-build` do not run `kookr-stop-nudge.js`.)
   - `plugin/hooks/nb-retro.mjs:205-210`: append `"unless Kookr rejected it as completion_held (wait for new direction)"` to `resignalHint`. *(Caveat: static hint prevents double-retries after seeing a 409, though a standalone hook without an HTTP call cannot prevent the first 409 if the operator reverted mid-retro.)*

---

### 6. Learning Loop (Existing Consumers, Zero Layer Violations)

1. **Extend `SupervisorFeedbackCaseRecordV1` (`src/server/supervisor-feedback-case-store.ts:24-44`)** with `kind: 'false_completion'` (plus `isAnomalyFeedbackCase` / `isFalseCompletionCase` guards):
   - Fields: `taskId`, `agentId`, `agentType?`, `playbookId?`, `projectId?`, `timestamp`, `source` (`'explicit_signal' | 'derived_completed_turn' | 'both'`), `fromSnooze?: boolean`, `revertCount`, `pendingSignalSource?: 'http' | 'outbox'`, `deliveryAuthorization?`, `objectiveState?: { openPrCount?: number; mergedPrCount?: number; runningSubagentCount?: number; osJobHeld?: boolean }`, `userReason?`, `snapshot: {}`.
   - Zero `git`/`gh` subprocesses; `objectiveState` reads in-memory state only (`githubStateStore` + `splitOwnPullRequests`, `monitor.outstandingSubagents`, `monitor.osJobHeldAgents`).
   - **Rollback caveat (empirically confirmed):** Older servers running `readAll()` do **not** throw on `kind: 'false_completion'` rows — they keep valid `false_positive`/`false_negative` records and report non-fatal `invalid_record` diagnostics until rolled forward.
2. **`outcome-ledger.ts` (respects `core` ↛ `server`):**
   - Aggregate `task.completionRevertCount` (incremented **only** on explicit reverts, never `fromSnooze: true`) directly off `Task[]` inside `summarizeByAgent` (`src/core/outcome-ledger.ts:429`), adding `falseCompletionReverts: number` to `OutcomeLedgerByAgentRow` (`src/shared/contracts/outcome-ledger.ts:165-176`). Zero JSONL reads, zero layer-boundary violation.
3. **`reflection-task.ts` (manual `reflect` enrichment):**
   - Forward `this.deps.supervisorFeedbackCaseStore` into `ReflectionHandlerDeps` (`src/server/ws.ts:186`, `src/server/ws-handlers/reflection-handler.ts:18-26, 65`), load recent explicit (`fromSnooze !== true`) `false_completion` records at the server boundary, and pass a bounded 14-day summary (counts by `playbookId`/`agentType`/`objectiveState` + any non-empty `userReason`) into `buildReflectionTaskPrompt` (`src/server/reflection-task.ts:34-40`). Explicitly scoped to manual `reflect` runs (never auto-writing reasonless holds into `nb`).
4. **Enrich existing `task.reopen` row in `audit.jsonl` (zero new store plumbing in `TaskLifecycleCommands`):**
   - Inside `TaskLifecycleCommands.reopenTask` (`src/server/use-cases/task-lifecycle-commands.ts:360, 406, 1084-1102`), capture `priorTerminalReceipt = task.terminalReceipt` **before** `tryPromotePending` (so a `reopen_launch_failed` overwrite cannot lose it!), and when `recordNewWork !== false` (excluding `kookr:interrupted-tasks` restart reopens — 31/86 historical rows!) and prior close was an automated sweep, append `priorTerminalSource`, `priorTerminalReason`, and `gapMs` to the `task.reopen` audit row.

---

### 7. UI / UX Changes (Minimal, Zero-Reason-Prompt) & Phase 2 Seams

1. **`AgentSignalNotice`** (`src/frontend/components/DetailPanel/AgentNotices.tsx`): render **`Not complete yet`** (1 click, no modal) whenever `isCompletionPresentation(...)` is true (fixing `DetailPanel.tsx:1130` hiding Dismiss on clean `Stop` turns). When `agent.completionHold` is active, show `"Held — marked not complete (auto-close paused)"` + `"until HH:MM"` (`effectiveExpiresAt`) + **`Resume review`** (`clearCompletionHold`).
2. **`DetailPanel.tsx` & `presentation.ts`**: while `agent.completionHold` is active, display **`"NOT COMPLETE (HELD)"`** / **`"Held — waiting (not complete)"`** instead of `"SIGNALED COMPLETE"` / `"Signaled complete — waiting for review"`. Once the hold expires (`agent.completionHold` is `undefined`), `agent.completionSignalReverted` suppresses `"SIGNALED COMPLETE"` so `DetailPanel.tsx:1068-1069, 1086-1088, 1622`, `presentation.ts:308, 404, 417, 637`, and `avatar/desk.ts:42` display neutral waiting state (not `"HELD"`, never falsely claiming auto-close is paused!) instead of falling back to `turnState === 'completed_turn'`. `DetailHeaderActions.tsx`: add **`Mark not complete`** inside `More actions` **only** when `isCompletionPresentation(...)` is true or a hold is active.
3. **`FindingCard.tsx`**: one-click **`Not complete`** button beside `Snooze` on completion-looking findings.
4. **`SnoozeDialog.tsx`**: when `showMarkIncompleteOption` is true (`isCompletionPresentation(...)`), show one **default-checked** checkbox: `"Also mark not complete (pause auto-close)"`. When the selected preset exceeds the 12 h ceiling (`24h`, `Until next change`), label it honestly (`"up to 12h"`). Still 1-click, zero reason prompt.
5. **`ReapWarningBanner.tsx`**: on `warning.kind === 'finished_awaiting_ack'`, replace **`Keep it alive`** (0 clicks in 30 days / 524 warnings) with **`Not complete yet`** (keeping **`Keep it alive`** for `hung_task` and `hung_suspect_ttl`). *(Tradeoff: clicking it during the 60 s countdown records an explicit revert and queues the next-turn note even if the operator just wanted extra review time; accepted over keeping two buttons when `Keep it alive` drew 0/524 clicks.)*
6. **`SnoozedRow.tsx`**: when `agent.completionHold` is active, show `"Snoozed · held until HH:MM"` (or `"Snoozed · hold expired"` once past `effectiveExpiresAt` on a `>12h` snooze!), and label the `cancelSnooze` button **`Show task`** (tooltip: *"Unhides task; completion hold stays active until Resume review"*).

**Phase 2 follow-ups (explicitly outside v1, enabled by v1's seams):**
- Rolling in-memory 14-day index over `false_completion` records powering `buildDetectorProposalReportsV1` inside existing `GET /api/finding-evidence-operations-diagnostics` and optional `advisoryWarning` on `POST /api/tasks/:id/signal`.
- Async `inspectTaskWorktrees` `dirtyWorktree` capture inside the detached `SupervisorFeedbackCaseStore.append()` chain.
- Optional CLI/API event-linked hold release (`--until-pr-merged`, `--until-children-done`, still bounded by the 12 h ceiling) and headless CLI `--notify-now`.
- Fixing `POST /api/tasks/:id/keep-alive` omitting `faaAckReapWarningCoordinator` (`src/server/routes/keep-alive-routes.ts:75-86`) as a separate small bug fix.
- HTTP `DELETE /api/tasks/:id/not-complete` and a non-slot parked/waiting state (if `CapacityLedger.byClass.completionHeld` telemetry shows real `MAX_ACTIVE_TASKS = 10` slot starvation).

---

## Files to change

### Slice 1 — Contracts, `CompletionHoldService`, all 9 paths, internal TOCTOU guards, admission gates, CLI, snooze
- `src/shared/contracts/completion-hold.ts` *(new)* — `TaskCompletionHold`, `TaskCompletionHoldView`, `isCompletionPresentation`.
- `src/core/completion-hold.ts` *(new)* — `DEFAULT_MAX_COMPLETION_HOLD_MS`, `effectiveCompletionHoldExpiresAtMs`, `isCompletionHoldActive`, `isCompletionSignalReverted`, `toCompletionHoldView`.
- `src/core/task-read-model.ts` — `completionHold?`, `revertedCompletionSignalId?`, `completionRevertCount?`.
- `src/core/tasks.ts` — `setCompletionHold`, `clearCompletionHold`, `consumeCompletionHoldNotice`, `setPendingSignalChecked` (`'stored' | 'not_found' | 'completion_held'`), guard `evaluateCompletionSignal`; clear `completionHold` + `revertedCompletionSignalId` on `completeTask`, `terminateTask`, `cancelTask`, and `reopenTask` (**only when `isTerminalStatus(priorStatus)`**).
- `src/core/completion-signal.ts`, `src/core/capacity-ledger.ts` (`'completionHeld'` in `TaskCapacityClass`, counted in `phantomActive` — NOT `effectiveWorking`), `src/core/reap-warning-coordinator.ts` (`'incomplete'` + `clearedIncompleteTotal`), `src/core/hung-task-reaper.ts` (`evaluateHungTaskReap`, `isTaskHungSuspect`), `src/core/hung-suspect-ttl.ts` (`'skipped_completion_held'`), `src/core/stuck-reason.ts` (suppress `'hung_suspect'` only), `src/core/completion/delivered-task-completion.ts` (`'completion_held'`), `src/core/attention-queue.ts` (`downgradeSnoozeToTask`).
- `src/server/launch-service.ts:1108` (pass `isCompletionHeld` + `getLongRunningJobReclaimCapMs` into `buildCapacityLedger`, alongside `metrics-routes.ts:190`, `diagnostics-routes.ts:486`, `index.ts:2238, 2931, 2966`).
- `src/shared/contracts/agent-state.ts` (`completionHold?`, `completionSignalReverted?`), `messages.ts`, `client-message-schema.ts`.
- `src/server/completion-hold-service.ts` *(new)* — single process-wide owner instantiated in `src/server/index.ts`.
- `src/server/agent-lifecycle.ts` — internal `respectCompletionHold` guard inside `completeTask` (after `flushTaskTokenUsageBestEffort`) and `terminateTask` (before + after `stopAllLiveSessions`).
- `src/server/finished-awaiting-ack-ack-reaper.ts`, `finished-awaiting-ack-ttl-sweep.ts`, `completion-ready-sweep.ts` (check before `surfaceDirtyWorktreeOnHeadlessCompletion`), `delivered-task-completion-sweep.ts` (check + `tracker.forget` before `tracker.observe`, re-check after `appendSignalOutbox`), `terminal-verdict-completion-sweep.ts`, `playbook-chain-service.ts` (`isIdle` only), `reconciliation.ts` (skip whole `endedOnCleanTurn`/`else` block at `:303-331` and boot stale-open-launch sweep at `:430-432`), `hung-suspect-ttl-sweep.ts` (`snapshotPastTtlCandidateJobs`), `hung-task-reaper.ts`, `provider-paused-ttl-sweep.ts` (before `recordProviderPause`), `lifecycle-timers.ts` (`hungSuspectResidualAlerter`, `reconcile`).
- Explicit `terminalSource` stamps on the 4 non-delivered completion sweeps (`src/shared/contracts/task.ts:489-500` — NOT `src/core/terminal-receipt.ts`, and never overloading `'delivered_sweep'` onto `finished_after_merge`).
- `src/server/signal-outbox-service.ts` (`hasUnexpiredCompletionHold` check before `getProcessedSignal` replay + `permanent_fail` on `'completion_held'`).
- `src/server/routes/shared.ts`, `src/server/routes/task-routes.ts` (`POST /api/tasks/:id/not-complete`, `409 completion_held` pre/post async + replay + `setPendingSignalChecked`, `ApiTask` `Omit<Task, 'completionHold'>` with `TaskCompletionHoldView`, `completionHold` on `CompactApiTask`, `attachStuckReason` at `:1969-1970`), `src/server/routes/diagnostics-routes.ts:490`, `src/server/routes/metrics-routes.ts:194`, `src/server/task-attention-signals.ts` (`TaskAttentionSubject`).
- `src/server/ws-connection-handler.ts`, `src/server/ws.ts` (incl. `:186` forwarding `supervisorFeedbackCaseStore` to `ReflectionHandler`), `src/server/ws-handlers/lifecycle-handler.ts`, `src/server/ws-handlers/anomaly-handler.ts`.
- `src/server/event-pipeline.ts` (gate clear on `deliveryCreatedAtMs >= markedAt`; pass `maxHoldMs` to `getProjectedAgentState`).
- `src/server/use-cases/snapshot-projection.ts` & `src/server/use-cases/get-snapshot.ts` (read `meta.task` directly, pass `nowMs` + `maxHoldMs`, pass `completionHeld` to `deriveStuckReason` at `:308`).
- `src/server/index.ts` (wire `CompletionHoldService`, reuse `getLongRunningJobReclaimCapMs`, extracted `broadcastTaskUpdate`, `reconcile`, `completeIteration` catching `CompletionHeldError`, and `task-attention-signals` callers).
- `bin/kookr-signal.js` (`COMPLETION_HELD`), `bin/kookr-stop-nudge.js` (`GET /api/tasks/:id`, check `Boolean(task.completionHold)` before `pendingSignal` without writing marker), `plugin/hooks/nb-retro.mjs` (soften `resignalHint`).
- `src/cli/kookr-not-complete.ts` *(new)*, `bin/kookr.js`, `src/cli/kookr-completion.ts`.

### Slice 2 — One-shot delivery note + learning seams
- `src/server/user-input-delivery-service.ts` & `src/server/index.ts:942` (`completionHoldNotice` port; `wireText` vs `operatorText`; Enter-retry on `operatorText`; clear `pendingAgentNotice` only after `sendInput` succeeds).
- `src/server/supervisor-feedback-case-store.ts` (`kind: 'false_completion'` + type guards).
- `src/shared/contracts/outcome-ledger.ts`, `src/core/outcome-ledger.ts` (`falseCompletionReverts` aggregated from `Task.completionRevertCount` per `AgentType`).
- `src/server/ws-handlers/reflection-handler.ts` & `src/server/reflection-task.ts` (server-loaded bounded 14-day summary passed into `buildReflectionTaskPrompt`).
- `src/server/use-cases/task-lifecycle-commands.ts` (enrich `task.reopen` audit row when `recordNewWork !== false`).

### Slice 3 — Dashboard UI
- `src/frontend/presentation.ts`, `components/DetailPanel/AgentNotices.tsx`, `components/DetailPanel.tsx`, `components/DetailPanel/DetailHeaderActions.tsx`, `components/FindingsPanel/FindingCard.tsx`, `components/SnoozeDialog.tsx`, `components/ReapWarningBanner.tsx`, `components/FindingsPanel/SnoozedRow.tsx`, `avatar/desk.ts`.

---

## Edge cases

1. **Internal `agent-lifecycle.ts` TOCTOU:** `completeTask` re-checks `isCompletionHoldActive` after `await flushTaskTokenUsageBestEffort`; `terminateTask` checks before and after `await stopAllLiveSessions`.
2. **`switchClaudeAccount` / auto failover / crash recovery (`inProgress -> open`):** `TaskStore.reopenTask` clears holds **only** when `isTerminalStatus(priorStatus)` is true, so account rotations and restarts keep active holds intact.
3. **Dead session or boot sweep while held (`reconciliation.ts`):** Entire `if (endedOnCleanTurn) ... else ...` block (`:303-331`) and boot stale-open-launch sweep (`:430-432`) are skipped while `hasUnexpiredCompletionHold` is true (never falling through to `terminateTask`); once the hold expires, the next periodic reconcile tick reconciles normally.
4. **PR merged before or during a hold:** `tracker.forget(task.id)` runs before `tracker.observe` while held, granting a fresh 10-min budget after expiry (with `MAX_POST_MERGE_LIVE_WORK_MS` caveat noted in §4).
5. **Racing `submitMessage` + `markTaskIncomplete`:** `event-pipeline.ts` clears the hold only when `deliveryCreatedAt >= completionHold.markedAt`, preventing an earlier in-flight message from wiping a newly placed hold.
6. **Refused `sendInput` (`guardChoiceDialog`):** `pendingAgentNotice` is cleared only after `sendInput` succeeds; raw `operatorText` keeps `interactionLog` clean and `paneShowsUnsubmittedDelivery` working; `wireText` keeps `observeProviderUserPrompt` exact matching intact.
7. **Snooze > 12 h (`24h`, 100 y sentinel) & failed hold pre-check:** `markTaskIncomplete` runs before `queue.snooze` so a `SharedTask` or race-to-terminal leaves no ghost snooze; `holdUntil` is clamped to 12 h; `SnoozedRow` displays `"Snoozed · hold expired"` if snooze outlives the hold and labels `cancelSnooze` **`Show task`**.
8. **Outbox replay & `setPendingSignalChecked`:** Both HTTP and `SignalOutboxService` check `hasUnexpiredCompletionHold` ahead of `getProcessedSignal` replay and return `409` / `permanent_fail` (`code: 'completion_held'`), never `404` or fake `'delivered'`.
9. **Double-click / snooze-on-explicit-hold / `AskUserQuestion` / stale `dismissAgentSignal`:** Duplicate same-turn clicks are idempotent; `fromSnooze` never shortens a longer hold; explicit revert expands a shorter snooze hold; `AskUserQuestion` stays visible; non-`inProgress` `dismissAgentSignal` falls back to `clearPendingSignal`.
10. **Non-default `longRunningJobReclaimCapHours`:** `effectiveExpiresAt` is never persisted in SQLite, and `maxHoldMs` is required across `isCompletionHoldActive` / projection / sweeps / `task-attention-signals`.
11. **`provider-paused-ttl-sweep`:** Filters held tasks before `recordProviderPause`, preventing phantom #1896 holds.
12. **`bin/kookr-stop-nudge.js`:** Checks `Boolean(task.completionHold)` before `if (task.pendingSignal)` and exits without writing `~/.kookr/stop-nudge/<taskId>`.
13. **Server restart reopens (`kookr:interrupted-tasks`, `recordNewWork: false`):** Excluded from `task.reopen` prior-close attribution so 31/86 restart reopens do not skew false-completion stats.
14. **Slot-pinning / capacity deadlock visibility (`MAX_ACTIVE_TASKS = 10`):** Holding 8–10 tasks keeps `free` at `0` (tasks still own live PTY/worktree slots), so `CapacityLedger` classifies held tasks as `'completionHeld'` inside `phantomActive` (NOT `effectiveWorking`), keeping `healthy_throughput` honest and `capacityHasResidualPhantomPressure` active for unheld squatters.
15. **`eventSeq` replay stability & post-expiry badge:** `deriveLatestCompletionSignal().id` hashes Monitor's `eventSeq` (which can renumber on fallback raw-file replay or `ActivityLedger` rotation); exposing `AgentState.completionSignalReverted` prevents `DetailPanel` / `presentation.ts` / `avatar/desk.ts` from flashing `"SIGNALED COMPLETE"` from `turnState === 'completed_turn'` after hold expiry.

---

## Alternatives considered

1. **Always inject `"This task is not complete yet"` into the PTY on click.** Rejected: burns a billable turn, risks `"Standing by"` → `completed_turn` loops, unsolicited edits, or asking *"Why?"*.
2. **Claude-Code-only `UserPromptSubmit` hook.** Rejected: `agy-cli` (26/33 active tasks) and `opencode` lack `UserPromptSubmit` stdout injection, `codex-cli`/`grok-build` wire no prompt hook, and a parallel hook races `kookr-hook-writer`.
3. **Reuse `keepTaskAlive` with a larger cap.** Rejected: 60 s countdown only, capped at 30 min, leaves `completion_ready` and `"Signaled Complete"` armed.
4. **Seed `Monitor.suppressedCompletionSignalIds` for holds.** Rejected: flips `turnState` to `'running'` and duplicates `snapshot-projection.ts`.
5. **Clear holds unconditionally in `TaskStore.reopenTask`.** Rejected: breaks `switchClaudeAccount`, auto failover, and crash recovery (`inProgress -> open`).
6. **Add `'not_complete'` to `AgentSignalKind`, require a reason modal, or auto-write reasonless holds to `nb`.** Rejected: wrong channel direction, violates zero-friction constraint, pollutes bounded 200-line notebooks.
7. **Scan `SupervisorFeedbackCaseStore.readAll()` inside `POST /api/tasks/:id/signal` or `src/core/outcome-ledger.ts`.** Rejected: violates `core` ↛ `server` and performs unbounded JSONL disk parsing on hot HTTP paths.
8. **Ship `LookTask` edits, `'completion_held'` in `live-work-veto.ts`, `closeSignalledTip` guard, `DELETE /api/tasks/:id/not-complete`, or `--notify-now` in v1.** Rejected as redundant or zero-caller surface in v1 (see Phase 2 follow-ups). *(Note: `CapacityLedger` `'completionHeld'` moved **into** v1 after the convergence consensus attack proved counting held tasks as `working` breaks `effectiveWorking` / `phantomActive`.)*

---

## Test Plan

- **Unit (`vitest`):** `completion-hold.test.ts` (bounds, clamping, merge rules, `isCompletionPresentation`, `isCompletionSignalReverted`, `toCompletionHoldView`); `capacity-ledger.test.ts` (`'completionHeld'` counted in `phantomActive`, excluded from `effectiveWorking`, keeps `capacityHasResidualPhantomPressure` truthful); `protocol-boundary.test.ts` & `layer-boundary.test.ts`; `completion-hold-service.test.ts` (idempotency, `fromSnooze` does not bump `completionRevertCount`, `SharedTask` rejected before `queue.snooze`, `downgradeSnoozeToTask`, `AskUserQuestion` preserved, `.catch()` on failing `append()`); `agent-lifecycle.test.ts` (pause `flushTaskTokenUsageBestEffort` & `stopAllLiveSessions` while placing hold); `tasks.test.ts` (`setPendingSignalChecked` 3-way result, terminal & terminal-only `reopenTask` clear vs `inProgress -> open` preserves hold); all 9 path tests including `reconciliation.ts` (skips both branches), `delivered-task-completion-sweep.ts` (`tracker.forget` before `tracker.observe`), `provider-paused-ttl-sweep.ts` (skips `recordProviderPause`), `playbook-chain-service.ts` (`isIdle`), `hungSuspectResidualAlerter`, `snapshotPastTtlCandidateJobs`, `deriveStuckReason` (`null`), and non-default `longRunningJobReclaimCapHours`; `signal-outbox-service.test.ts` (hold before replay + `permanent_fail`); `kookr-signal.test.ts` (`COMPLETION_HELD`, exit 4, no `KOOKR_TASK_ID` hint); `kookr-stop-nudge.test.ts` (`GET /api/tasks/:id`, no marker written); `user-input-delivery-service.test.ts` & `event-pipeline.test.ts` (`wireText` vs `operatorText`, Enter-retry on `operatorText`, refusal preserves `pendingAgentNotice`, `deliveryCreatedAt >= markedAt` race guard); `supervisor-feedback-case-store.test.ts` (round-trip + rollback `invalid_record`); `outcome-ledger.test.ts` (`completionRevertCount` per `AgentType`); `reflection-task.test.ts` (server-loaded 14d summary); `task-lifecycle-commands.test.ts` (`task.reopen` provenance excludes `recordNewWork: false`).
- **Frontend (`vitest`):** `AgentNotices`, `DetailPanel`, `DetailHeaderActions`, `FindingCard`, `SnoozeDialog` (default-checked toggle, `>12h` `"up to 12h"` label), `ReapWarningBanner` (`Not complete yet` replaces `Keep it alive` on FAA warnings), `SnoozedRow` (`Show task` label, `"Snoozed · hold expired"`), `presentation` / `avatar/desk` (`completionSignalReverted` post-expiry), plus `broadcastTaskUpdate` retention check.
- **E2E / smoke:** Raise `completion_ready`, click **Not complete yet**, verify badge reads `"Held — waiting (not complete)"`, verify `kookr signal completion-ready` exits 4 with `COMPLETION_HELD`, verify `Show task` (`cancelSnooze`) does not resurrect `"Signaled Complete"`, verify sending a reply delivers the one-shot note without polluting `interactionLog` and clears the hold.

---

## Rollout Plan

Three small, independently mergeable PRs, all **default-on** and revert-safe:
1. **PR 1 — Contracts, `CompletionHoldService`, internal `agent-lifecycle` guards, all 9 paths, `setPendingSignalChecked`, CLI/hooks, snooze coupling.**
2. **PR 2 — `UserInputDeliveryService` one-shot note, `SupervisorFeedbackCaseStore` `false_completion`, `outcome-ledger` + manual `reflection-task` wiring, `task.reopen` audit enrichment.**
3. **PR 3 — Dashboard UI across `AgentNotices`, `DetailPanel`, `DetailHeaderActions`, `FindingCard`, `SnoozeDialog`, `ReapWarningBanner`, and `SnoozedRow`.**

*Rollback caveat:* `tasks.sqlite` optional fields are ignored by older readers. If rolled back after appending `false_completion` rows to `supervisor-feedback-cases.jsonl`, older `readAll()` emits non-fatal `invalid_record` diagnostics (valid rows still load, no throw).

---

## Critic Feedback Incorporated

### Round 1 (`N = 5` — `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `socratic-challenger`)
- **Invocation log:** `ambition-amplifier 2026-12-29: novel finding` (write-only `SupervisorFeedbackCaseStore`, no `dirtyWorktree` cache, `agy-cli`/`opencode` prompt hooks, `nb-retro.mjs` `resignalHint`, `reopen_after_auto_close`).
- Key changes: moved `TaskCompletionHold` to `src/shared/contracts/`, created single `CompletionHoldService`, removed `Monitor.suppressedCompletionSignalIds` seeding, separated `completionHold` / `revertedCompletionSignalId` / `completionRevertCount`, added 3 omitted paths (9 total), switched next-turn note to `UserInputDeliveryService.submitMessage`, updated `bin/kookr-signal.js` / `nb-retro.mjs` / `kookr-stop-nudge.js`, tagged `fromSnooze: true`, clamped `holdUntil` to 12 h, replaced `Keep it alive` on FAA warnings.
- **Post-Round-1 empirical checkpoint (`design-experimenter` 2026-12-29):** verified all 3 omitted paths, `bin/kookr-signal.js` 409 output, `SupervisorFeedbackCaseStore.readAll()` rollback behavior, all 5 adapter hook stacks, `protocol-boundary.test.ts`, exact `audit.jsonl` counts (94,090 rows), and line-number corrections.

### Round 2 (`N = 5` — `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `socratic-challenger`)
- **Invocation log:** `ambition-amplifier 2026-12-29: novel finding` (`TaskStore.reopenTask` non-terminal callers, `task.terminalReceipt` collapsing 5 sweeps into `task_self`, `interrupted-tasks` 31/86 reopens, `tracker.observe` ordering, `detector-proposal-report.ts` reuse seam).
- **Incorporated:**
  - Moved `isCompletionPresentation` into `src/shared/contracts/completion-hold.ts` (`frontend` ↛ `core`).
  - Split `TaskCompletionHold` (persisted) vs `TaskCompletionHoldView` (wire, with `effectiveExpiresAt`; stripped `pendingAgentNotice`).
  - Required explicit `maxHoldMs` propagation across all chokepoints + listed `task-attention-signals.ts`, `diagnostics-routes.ts`, `metrics-routes.ts`, `ws-connection-handler.ts`, `routes/shared.ts`, and `clearedIncompleteTotal`.
  - Moved internal automated-caller hold guard inside `agent-lifecycle.ts:completeTask` (after `flushTaskTokenUsageBestEffort`) and `terminateTask` (before + after `stopAllLiveSessions`).
  - Restricted `TaskStore.reopenTask` clear strictly to `isTerminalStatus(priorStatus)` (preserving holds on `switchClaudeAccount`, auto failover, crash recovery).
  - Replaced `setPendingSignal` boolean overload with `setPendingSignalChecked` (`'stored' | 'not_found' | 'completion_held'`), added hold check ahead of `SignalOutboxService` replay, and fixed `delivered-task-completion-sweep.ts` to call `tracker.forget` **before** `tracker.observe` (and `provider-paused-ttl-sweep.ts` to filter before `recordProviderPause`).
  - Fixed `reconciliation.ts:309-331` to skip the entire `if (endedOnCleanTurn) / else` block while held and dropped the unimplementable hash-match claim.
  - Added explicit `wireText` vs `operatorText` separation, Enter-retry matching, post-`sendInput` flag clear, and `deliveryCreatedAt >= markedAt` race guard for `UserInputDeliveryService` + `event-pipeline.ts`; noted `agy-cli` `PreInvocation(invocationNum === 0)` emits `user_prompt`.
  - Fixed `snooze` order (validate/run `markTaskIncomplete` before `queue.snooze`, use `queue.peek`, add `AttentionQueue.downgradeSnoozeToTask`), relabeled `SnoozedRow` button to `Show task`, and added `"Snoozed · hold expired"` state.
  - Fixed Slice 2 layer boundary (`outcome-ledger.ts` aggregates `task.completionRevertCount` per `AgentType`; server-loaded 14d summary passed to `buildReflectionTaskPrompt` on manual `reflect`; enriched existing `task.reopen` audit row excluding `recordNewWork: false` + stamped explicit `terminalSource` on 5 sweeps — refined in Round 3 to 4 sweeps without overloading `'delivered_sweep'` onto `finished_after_merge`).
  - Added `.catch()` on `supervisorFeedbackCaseStore.append()`; fixed `kookr-stop-nudge.js` check ordering (no marker write).
- **Adversarial-pair resolution (`ambition-amplifier` vs `design-minimalist`):**
  - *`advisoryWarning` / `detector-proposal-report.ts` / async `dirtyWorktree` / event-linked holds / headless `--notify-now`:* Sided with `design-minimalist` to keep v1 lean and zero-I/O on hot paths (no unindexed `readAll()` inside `POST /api/tasks/:id/signal`, no async `git` in v1 feedback append, no extra routes), while adopting `ambition-amplifier`'s core correctness catches (`TaskStore.reopenTask`, `terminalSource` provenance, `recordNewWork !== false` filter, `tracker.observe` ordering, `reconciliation.ts` `else` branch, `pendingAgentNotice` post-`sendInput` clear) and documenting every deferred seam explicitly under Phase 2.
- **Intent preservation check:** All 4 operator asks remain built and default-on (one-click no-reason revert of both layers, snooze fixing without staying complete, silent cross-provider agent notification, and reusable learning signal). No operator-requested feature was gated on measurement.

### Round 3 (`N = 5` — `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `state-machine-verifier`, `socratic-challenger`)
- **Convergence status:** `design-minimalist` converged (`ready to implement`); `boundary-critic` approved with 4 surgical contract edits (`converged — no Round 4 needed`); `failure-mode-analyst`, `state-machine-verifier`, and `socratic-challenger` converged on the same exact contract fixes (0 Critical, 0 terminal-state violations). All applied in v4:
  - Committed strictly to throwing typed `CompletionHeldError` in `agent-lifecycle.ts:completeTask` (immediately after `getTask` at `:756`, before `planTerminalClassification` / `reclassifyProviderTransientFailure` / teardown) and `terminateTask` (4th `opts` param; before + after `stopAllLiveSessions`), caught cleanly across all 9 automated callers without bookkeeping/failure-metric pollution.
  - Added `hasUnexpiredCompletionHold` for non-terminal (`open`/`pending`) hold preservation in signal admission and `reconciliation.ts:303-331` (before `startTask`), plus `clearCompletionHold` allowed on any non-terminal task.
  - Added `removeSignalOutboxEntry` on `'completion_held'` abort in `delivered-task-completion-sweep.ts`, hold check before `appendSignalOutbox` and `surfaceDirtyWorktreeOnHeadlessCompletion` (`:483`), and skipped `recordProcessedSignal` on rejection in `setPendingSignalChecked`.
  - Updated `AttentionQueue.enqueue` / `shouldWakeSnooze` (`suppressCompletionAnomaly: true`) so downgraded `kind: 'task'` snoozes are neither deleted on `wakeOnChange` nor re-attached with `needs_input`.
  - Tightened `UserInputDeliveryService`: widened `observeProviderUserPrompt` return to `{ source, createdAtMs }`, kept `delivery.text = operatorText` with server-internal `wireText`, updated `paneShowsUnsubmittedDelivery`, skipped prepend on `/` slash commands, and guarded `markDelivered(taskId, expectedMarkedAt)`.
  - Added server-internal `fromSnooze?: boolean` on `TaskCompletionHold` (stripped in `TaskCompletionHoldView`) so explicit-after-snooze promotion is decidable.
  - Narrowed `deriveStuckReason` (`completionHeld?: boolean`) to suppress **only** `'hung_suspect'` (preserving `'provider_paused'`, `'permission_blocked'`, `'waiting_on_input'`); added `anomalySubType !== 'ask_user_question'` to `isCompletionPresentation`.
  - Reused existing `getLongRunningJobReclaimCapMs` getter, dropped redundant `completionHoldActive` on `GET /api/tasks/:id`, `Omit<Task, 'completionHold'>` on `ApiTask`, included all 7 `resolveTaskAttentionSignals` callers + `get-snapshot.ts:308` + `lifecycle-timers.ts:918, 1215` + `ws.ts:186` + closed audit `reason` unions (`finished-awaiting-ack-ack-reaper.ts:499`, `lifecycle-timers.ts:1255`) + `src/shared/contracts/task.ts:489-500` (preserving `'delivered_sweep'` semantics in `playbook-chain.ts:186` and issue #2847!).
  - Captured `priorTerminalReceipt` before `tryPromotePending` (`task-lifecycle-commands.ts:360`); clarified post-expiry UI copy (never shows `"HELD"` once expired) and `ReapWarningBanner` `"Not complete yet"` tradeoff; fixed 3 line refs (`hung-suspect-ttl-sweep.ts:726-740`, `outcome-ledger.ts:429`, `signal-outbox-service.ts:307`, `crash-recovery.ts:365`).

### Convergence Consensus Attack
- `general-purpose 2026-12-29: consensus-attack —` Broke a real shared blind spot across all 3 rounds (15 invocations): classifying held tasks as `working` (`effectiveWorking`) hides slot squatters on `MAX_ACTIVE_TASKS = 10` (recreating the 2026-07-24 deadlock while reporting `healthy_throughput` and disabling `capacityHasResidualPhantomPressure`), the Problem framing conflated auto-close exposure with confirmed false completions (13/6,553 reopened ≈ 0.20%), and `deriveLatestCompletionSignal().id` hashes replay-renumberable `eventSeq` while post-expiry UI reads `turnState === 'completed_turn'`.
- **Single revision applied (v5):** Added `'completionHeld'` to `TaskCapacityClass` counted in `phantomActive` (NOT `effectiveWorking`) across all 6 production `buildCapacityLedger` callers (removing `completionHeldCount` from Phase 2 and documenting the slot-pinning tradeoff); corrected the Problem denominator; exposed `AgentState.completionSignalReverted` so `DetailPanel.tsx`, `presentation.ts`, and `avatar/desk.ts` stay neutral post-expiry; documented the `eventSeq` fallback-replay caveat.

*Meta-analysis readiness:* Trace recorded at `docs/rfc/meta/rfc-incomplete-task-signal.critic-trace.jsonl` (schema `critic-trace.v1`).
