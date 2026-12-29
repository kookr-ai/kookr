# Evidence Pack: Reverting False Completion Signals (`incomplete-task-signal`)

> **Evidence to check — NOT settled fact.** Every pipeline statement, line number, and measurement below was collected from `origin/main` at commit `151f486aa` and read-only scans of `~/.kookr/` on `2026-12-29`. Critics are encouraged to re-read any cited source and challenge any claim.

---

## 1. Pipeline Map (Two Completion Layers + Six Automated Close/Reap Sweeps)

Kookr represents "looks complete" across **two separate state layers**, and runs **six background sweeps** that can close or terminate an active (`inProgress`) task.

### Layer A — Explicit agent completion signal (`pendingSignal` + `finishedSignalAt`)
- Raised by agent CLI `kookr signal completion-ready` → `POST /api/tasks/:id/signal` (`src/server/routes/task-routes.ts:1551-1745`).
- Contract: `src/shared/contracts/agent-signal.ts:17-64` (`AgentSignalKind = 'completion_ready'`; `AGENT_SIGNAL_KINDS = ['completion_ready']`).
- Persisted on `Task` as JSON in `tasks.sqlite` (`tasks` table `data` blob; `src/core/task-sqlite-store.ts:452-460`).
- Fields on `Task` (`src/core/task-read-model.ts:284-304`):
  - `pendingSignal?: PendingAgentSignal` — cleared by `TaskStore.clearPendingSignal` (`src/core/tasks.ts:801-808`) on dismiss, terminal transition, or live-turn event (`src/server/event-pipeline.ts:750-760`).
  - `finishedSignalAt?: string` — stamped when `pendingSignal.kind === 'completion_ready'` (`src/core/tasks.ts:689-691`), survives tool-event clears, cleared only by `TaskStore.clearFinishedSignal` / `markNewWorkRequested` (`src/core/tasks.ts:816-839`) on `user_prompt` (`src/server/event-pipeline.ts:778-782`) or operator `reopenTask` (`src/server/use-cases/task-lifecycle-commands.ts:406`).
  - `newWorkRequestedAt?: string` — stamped by `TaskStore.markNewWorkRequested` (`src/core/tasks.ts:831-839`); prevents `delivered-task-completion-sweep` budget path from closing on PRs merged at or before that timestamp (`src/core/completion/delivered-task-completion.ts:420-427`).
- Stop-hook adoption nudge: `bin/kookr-stop-nudge.js` (once per task via `~/.kookr/stop-nudge/<taskId>`; checks `GET /api/tasks` at line 141; skips if `task.pendingSignal` is present at line 204).
- **No agent-facing read/ack endpoint exists** for signal acceptance or dismissal today (`POST /api/tasks/:id/signal` only).

### Layer B — Derived turn-end signal (`completed_turn` + `latestCompletionSignal`)
- Derived purely from the session's event window (`src/core/turn-state.ts:34-66`): any clean `Stop` without active background tasks/crons yields `turnState: 'completed_turn'`.
- `deriveLatestCompletionSignal` (`src/core/completion-signal.ts:15-39`) hashes `(taskId, agentId, turnBoundaryId, stopEventId, normalizedMessage)` for `inProgress` + `completed_turn`.
- `src/server/use-cases/snapshot-projection.ts:352-360` attaches `latestCompletionSignal` onto `AgentState`.
- `src/core/monitor.ts:286, 1534-1565` maintains an **in-memory only**, per-session `suppressedCompletionSignalIds: Map<string, Set<string>>` (currently used only for TTL-evicted subagent hooks).
- UI labels `needs_input` + `completed_turn` as **`"SIGNALED COMPLETE"`** / **`"Signaled Complete"`** / **`"Signaled complete — waiting for review"`** (`src/frontend/components/DetailPanel.tsx:1068-1088`, `src/frontend/presentation.ts:308-309, 417`).
- `src/frontend/components/DetailPanel.tsx:1080-1133`:
  - `hasDerivedCompletionSignal = !!agent.latestCompletionSignal && isCompletedTurn`
  - `onDismiss={pendingSignal && !hasDerivedCompletionSignal ? () => send({ type: 'dismissAgentSignal', taskId: agent.taskId! }) : undefined}`
  - **Consequence:** whenever the agent ended on a clean `Stop` with a final message (i.e., almost always), the **Dismiss** button is not even rendered!

### Six automated close / reap sweeps (`src/server/lifecycle-timers.ts:2108-2338`)
1. **`finished-awaiting-ack-ack-reaper.ts`** (issue #2170): default **5 min** deadline + **60 s** grace (`src/core/finished-awaiting-ack-reaper.ts:43, 66`). Warns via `faaAckReapWarningCoordinator`, then calls `completeTask` unless vetoed (`keepTaskAlive`, capped at 3 × 10 min = 30 min; `src/core/reap-warning-coordinator.ts:40-46`). Exempts confirmed-open PRs (`isHoldingOpenPr === true`) and `unknown` PR refs (strict fail-safe).
2. **`finished-awaiting-ack-ttl-sweep.ts`** (issues #1884 / #2070 / #2355 / #2695): **5 min** soft TTL under capacity pressure (`awaiting_poll`, non-ask-first), **12 min** meta/playbook auto-complete (relaxed PR fail-safe), **15 min** hard TTL (strict PR fail-safe), **30 min** relaxed actionable TTL under pressure (`src/core/finished-awaiting-ack-ttl.ts:66, 73, 102, 118`). Defers only while `faaAckReapWarningCoordinator` holds an *unexpired* warning (`deadlineAt > nowMs`).
3. **`completion-ready-sweep.ts`** (issues #1526 FM5): **30 min** `autoCloseCompletionReadyDelayMin` for opted-in tasks (`autoCloseOnSignal === true`), **120 min** `completionReadyTtlMinutes` escalation for all other `completion_ready` tasks including `ask-first` (`src/core/settings-store.ts:538-539`, `src/core/completion/completion-ready-cleanup.ts:3-13`).
4. **`delivered-task-completion-sweep.ts`** (issues #1560 / #3930 / #3983): **2 min** settle time after `max(finishedSignalAt, mergedAt)`, or **10 min** post-merge cleanup budget (extended up to **2 h** `MAX_POST_MERGE_LIVE_WORK_MS` while active/parked on background work) (`src/core/completion/delivered-task-completion.ts:29, 36, 56, 360-405`). Only checks `newWorkRequestedAt` on the budget path, NOT if a PR merges *after* `newWorkRequestedAt`.
5. **`terminal-verdict-completion-sweep.ts`** (issue #2532): completes any `inProgress` task parked in `needs_input` (not `ask_user_question`) with a terminal-success verdict **when `!task.pendingSignal`** (`src/server/terminal-verdict-completion-sweep.ts:192`). Clearing `pendingSignal` alone therefore **unlocks** this sweep.
6. **`hung-suspect-ttl-sweep.ts`** (25 min default, capped 60 min; `src/core/hung-suspect-ttl.ts:51, 60`) and **`hung-task-reaper.ts`** (180 min default; `src/core/hung-task-reaper.ts:6`): terminate silent `inProgress` tasks without `pendingSignal: completion_ready`. `hung-suspect-ttl.ts` already supports explicit exemptions (`skipped_supervision_wake_scheduled`, `skipped_long_running_job`).

### Existing user actions and why each fails
- **`snooze`** (`src/server/ws-handlers/anomaly-handler.ts:185-259`, `src/core/attention-queue.ts:176-200`, `src/core/snooze-suppression.ts:11-14`):
  - Only moves the finding into `queue.snoozed`.
  - Does **not** clear `pendingSignal` or `finishedSignalAt`.
  - Does **not** stamp `newWorkRequestedAt`.
  - Does **not** clear `faaAckReapWarningCoordinator` warnings.
  - Does **not** alter `turnState` / `latestCompletionSignal` (`SnoozedRow` / detail panel still reads `"Signaled complete — waiting for review"`).
  - `LIVENESS_ANOMALY_TYPES` excludes `needs_input`, so `SnoozeSuppressionTracker` ignores it completely.
  - Does **not** exempt the task from any of the six sweeps above.
- **`dismissAgentSignal`** (`src/server/ws-handlers/lifecycle-handler.ts:410-418`):
  - Only calls `taskStore.clearPendingSignal(msg.taskId)` and broadcasts an update.
  - Hidden in UI when `hasDerivedCompletionSignal` is true (`DetailPanel.tsx:1130`).
  - Does **not** clear `finishedSignalAt`, does **not** stamp `newWorkRequestedAt`, does **not** suppress `completed_turn` / `latestCompletionSignal`, **exposes** the task to `terminal-verdict-completion-sweep`, writes **no** audit row, records **no** learning feedback, and sends **no** signal to the agent.
- **`keepTaskAlive`** (`src/server/ws-handlers/lifecycle-handler.ts:535-611`, `src/frontend/components/ReapWarningBanner.tsx:100-112`):
  - Only available once a reap warning has started (60 s window for FAA ack-reaper).
  - Hard-capped at `MAX_REAP_VETOES = 3` × `REAP_VETO_EXTENSION_MS = 10 min` = 30 min (`src/core/reap-warning-coordinator.ts:40-46`).
  - `POST /api/tasks/:id/keep-alive` (`src/server/routes/keep-alive-routes.ts:75-86`) does not even check `faaAckReapWarningCoordinator` — only `hungSuspectTtlReapWarningCoordinator` and `reapWarningCoordinator`.
- **Typing a message (`respond` / `directReply`)**:
  - Clears `pendingSignal`, clears `finishedSignalAt`, and stamps `newWorkRequestedAt` (`src/server/event-pipeline.ts:750-782`), **only** when `operatorPrompt === true` (`isOperatorDeliverySource` in `src/server/user-input-delivery-service.ts:81-86`).
  - Forces the user to invent prose and immediately triggers a billable LLM turn; when the agent replies "okay, waiting" and stops, `turnState` flips back to `completed_turn` (`"SIGNALED COMPLETE"`).

### Existing feedback / learning stores
- `SupervisorFeedbackCaseStore` (`src/server/supervisor-feedback-case-store.ts:5-143`, file `~/.kookr/supervisor-feedback-cases.jsonl`): append-only JSONL storing `false_positive | false_negative` with optional `userReason` and best-effort `snapshot: { paneExcerpt, recentEvents, anomalyExplanation, auditRecordId }`. Only referenced by `src/server/ws-handlers/anomaly-handler.ts` and `src/server/index.ts:3227`.
- `nb` Agent Notebooks (`~/.kookr/notebooks/`, 160 active shelf files as of 2026-12-29; `docs/rfc/rfc-self-improving-agent-fleet.md`): plain-text bounded voted one-line lessons injected at `SessionStart` (`nb show`) and curated at `Stop` (`plugin/hooks/nb-retro.sh`).
- `audit.jsonl` (`src/server/use-cases/task-lifecycle-commands.ts:1084-1108`): records `task.complete` (manual/API/WS completions only — automated sweeps call `completeTaskImpl` directly and write their own event types), `task.reopen`, and all reap events.
- `UserPromptSubmit` hook injection pattern: `src/core/kb-context-injection-hook.ts:1-60` (Claude Code feeds hook stdout into the agent's turn; fail-open; `KOOKR_KB_CONTEXT_INJECT` is off by default).

---

## 2. Telemetry / Empirical Findings (`~/.kookr/`, 2026-12-29)

### Lifetime `audit.jsonl` + `audit.jsonl.1` (`2026-06-11T23:07:30Z` .. `2026-12-29T18:22:00Z`)
| Event type | Count |
|---|---:|
| `task.complete` (manual / API / WS via `TaskLifecycleCommands.completeTask`) | 9,506 |
| `task.finishedAwaitingAckReapWarned` | 4,283 |
| `task.finishedAwaitingAckCapacityPressureReclaimed` | 3,523 |
| `task.finishedAwaitingAckReapWarningCleared` | 3,356 |
| `task.deliveredAutoComplete` | 1,080 |
| `task.finishedAwaitingAckReaped` | 917 |
| `task.finishedAwaitingAckAutoCompleted` | 598 |
| `task.finishedAwaitingAckTtlReclaimed` | 367 |
| `task.completionReadyTtlEscalation` | 86 |
| `task.reopen` | 86 |
| `task.hungTaskReap` | 130 |
| `task.finishedAwaitingAckReapVetoed` ("Keep it alive" on FAA) | **2** |

- Distinct tasks auto-completed/reaped by the six completion sweeps: **6,553**.
- Distinct tasks reopened *after* an auto-complete/reap: **13** (examples: `a4bf2f2b` reopened 3.3 min after capacity-pressure reclaim; `54190b2d` reopened 0.5 min after `deliveredAutoComplete`; `dc2d3761` reopened 1.1 min after `deliveredAutoComplete`; `8838b4d8` reopened 10.4 min after FAA ack reap).
- Immediately preceding close event across all 86 `task.reopen` rows: `50 (none)` (pre-log/rotated), `14 deliveredAutoComplete`, `8 task.complete`, `6 finishedAwaitingAckCapacityPressureReclaimed`, `5 finishedAwaitingAckReaped`, `3 hungTaskReap`.
- Reopen-after-auto-close gap (n = 28 reopen events following any non-manual close): min **0.3 min**, median **13.9 min**, p90 **281.5 min**, max **1,184.9 min**.

### Last 30 days (`2026-11-29` .. `2026-12-29`)
| Event type | Count |
|---|---:|
| `task.complete` (manual / API / WS) | 1,501 |
| `task.finishedAwaitingAckReapWarned` | 524 |
| `task.finishedAwaitingAckReaped` | 465 |
| `task.deliveredAutoComplete` | 315 |
| `task.completionReadyTtlEscalation` | 1 |
| `task.finishedAwaitingAckReapVetoed` | **0** |
| `task.reopen` | 39 |
| `task.hungSuspectTtlReapWarned` | 125 |
| `task.hungTaskReap` | 5 |

- Automated completion closes (`465 + 315 + 1 = 781`) account for **~34.2%** of all `2,282` completed-task events (`1,501 + 781`) in the last 30 days.
- `"Keep it alive"` on FAA warnings was clicked **0 times in the last 30 days** (only 2 times across 6.5 months), even though **524** FAA warnings fired and **465** resulted in forced close — confirming the current 60 s countdown / 30 min capped veto is not serving operators who want to hold a falsely completed task open.

### Active `tasks.sqlite` snapshot (read-only `mode=ro`, 2026-12-29)
- 33 tasks total (`27 completed`, `4 inProgress`, `1 cancelled`, `1 terminated`).
- `26 / 33` are `agy-cli` with `completionPath: 'normal'` and `finishedSignalAt: true`; `1` is `claude-code` with `completionPath: 'normal'` and `finishedSignalAt: true`; `4` have `newWorkRequestedAt` set.
- Confirms explicit `completion_ready` signaling is active across providers (primarily `agy-cli` in the current window), so any fix must work beyond Claude Code Bash hooks.

### `supervisor-feedback-cases.jsonl` sample
- 15 records present (all `false_positive`); **6 of 15** have an empty `userReason: ''` — empirically confirming the operator's statement *"don't ask the user to provide a reason sometimes I don't want to bother."*

### Caveats / measurement gaps
- The hook-log script that scanned `PreToolUse.tool_input.command` for `kookr signal completion-ready` saw only `1/150` sessions because recent sessions are predominantly `agy-cli` (which records `run_command` / `CommandLine`, not Claude Code's `Bash` / `command` field).
- `audit.jsonl` does not currently log `dismissAgentSignal` or `snooze` on `completed_turn` / `completion_ready` tasks, so the true rate of false completions masked by manual dismiss, snooze, or typing "wait / not done" is **unobserved today** — the 13 reopened-after-auto-close tasks are a strict lower bound.

---

## 3. Source Pointers
- `src/shared/contracts/agent-signal.ts:17-64`
- `src/shared/contracts/completion-signal.ts:1-3`
- `src/shared/contracts/messages.ts:704, 751-753, 897, 908-909`
- `src/shared/contracts/client-message-schema.ts:236-238`
- `src/shared/contracts/user-input-delivery.ts:9-24`
- `src/core/task-read-model.ts:280-304`
- `src/core/tasks.ts:655-697, 801-839`
- `src/core/task-sqlite-store.ts:452-460`
- `src/core/turn-state.ts:34-66`
- `src/core/completion-signal.ts:15-39, 130-220`
- `src/core/monitor.ts:286, 1534-1565`
- `src/core/attention-queue.ts:176-200`
- `src/core/snooze-suppression.ts:11-17, 50-65`
- `src/core/reap-warning-coordinator.ts:40-46, 200-310`
- `src/core/finished-awaiting-ack-reaper.ts:43-87`
- `src/core/finished-awaiting-ack-ttl.ts:66-125, 360-470`
- `src/core/completion/completion-ready-cleanup.ts:3-70`
- `src/core/completion/delivered-task-completion.ts:29-56, 360-427`
- `src/core/hung-suspect-ttl.ts:51-95`
- `src/core/hung-task-reaper.ts:6-120`
- `src/core/settings-store.ts:538-557`
- `src/server/event-pipeline.ts:322-329, 629-641, 750-782`
- `src/server/user-input-delivery-service.ts:81-86`
- `src/server/routes/task-routes.ts:1388-1420, 1551-1745`
- `src/server/routes/keep-alive-routes.ts:43-150`
- `src/server/ws-handlers/lifecycle-handler.ts:404-422, 535-611`
- `src/server/ws-handlers/anomaly-handler.ts:185-259`
- `src/server/use-cases/task-lifecycle-commands.ts:191, 200-445, 1084-1108`
- `src/server/use-cases/snapshot-projection.ts:352-360`
- `src/server/finished-awaiting-ack-ack-reaper.ts:230-370`
- `src/server/finished-awaiting-ack-ttl-sweep.ts:330-540`
- `src/server/completion-ready-sweep.ts:110-195`
- `src/server/terminal-verdict-completion-sweep.ts:197` (`if (task.pendingSignal) return null;`) — verified exact line.
- `bin/kookr-stop-nudge.js:210` (`if (task.pendingSignal) {`) — verified exact line.
- `src/core/completion/delivered-task-completion.ts:373` (call), `:410` (`function mergedBeforeNewWork`) — verified exact lines.
- `src/server/ws-handlers/lifecycle-handler.ts:619-629` (`broadcastTaskUpdate`) — verified exact lines.
- `src/server/event-pipeline.ts:627, 636, 779` (`operatorPrompt`) — verified exact lines.
- `src/server/routes/task-routes.ts:562-573` (`GET /api/tasks/:id`), `:163` (`createTaskRouteLifecycleCommands`), `:1551-1715` (`POST /api/tasks/:id/signal`), `:2028-2107` (`CompactApiTask` / `toCompactApiTask`).
- `src/server/delivered-task-completion-sweep.ts:250-290`
- `src/server/supervisor-feedback-case-store.ts:5-143`
- `src/server/lifecycle-timers.ts:2108-2338`
- `src/frontend/components/DetailPanel.tsx:1068-1137`
- `src/frontend/components/DetailPanel/AgentNotices.tsx:13-48`
- `src/frontend/components/DetailPanel/DetailHeaderActions.tsx:25-43`
- `src/frontend/components/FindingsPanel/FindingCard.tsx:151-155, 370-390`
- `src/frontend/components/FindingsPanel/SnoozedRow.tsx:73-80`
- `src/frontend/components/ReapWarningBanner.tsx:65-115`
- `src/frontend/presentation.ts:302-316, 412-419, 635-642`
### Source Pointer Correction
- **Verified exact lines (2026-12-29 empirical checkpoint):** `bin/kookr-stop-nudge.js:210` (`if (task.pendingSignal)`), `src/server/terminal-verdict-completion-sweep.ts:197` (`if (task.pendingSignal) return null;`), `src/core/completion/delivered-task-completion.ts:373, 410` (`mergedBeforeNewWork`), `src/server/event-pipeline.ts:627, 636, 779` (`operatorPrompt`), `src/server/ws-handlers/lifecycle-handler.ts:619-629` (`broadcastTaskUpdate`). `GET /api/tasks/:id` already exists at `src/server/routes/task-routes.ts:562-573` (comment at `bin/kookr-stop-nudge.js:141` is stale).

---

## 4. Post-Round-1 Empirical Checkpoint (`origin/main` `151f486aa`, 2026-12-29)

1. **Omitted automated close/terminate paths confirmed (9 total paths, not 6):**
   - `src/server/reconciliation.ts:309-317, 494-498` (`endedOnCleanTurn`): checks only `sessions[last].lastTurnState === 'completed_turn'`; calls `taskStore.completeTask` directly on dead-session reconcile/restart with no hold check.
   - `src/server/playbook-chain-service.ts:341-346, 410-417, 419-443, 452-470`: `isIdle()` returns `false` only while `task.pendingSignal` is truthy (`:412`), so clearing `pendingSignal` unlocks `checkIdleBackstop()` (`:437`). `closeSignalledTip()` (`:452-470`) has no hold check either.
   - `src/server/provider-paused-ttl-sweep.ts:752-759`: calls `terminateTask` directly with no hold check.
   - `src/server/hung-suspect-residual-alert.ts` + `src/server/lifecycle-timers.ts:2476-2512`: page-only (never terminates), skips only `pendingSignal?.kind === 'completion_ready'`. `isTaskHungSuspect` (`src/core/hung-task-reaper.ts:211-228`) short-circuits `true` on `queuedAnomalyType === 'stale_agent'` before checking `has_pending_signal`. `deriveStuckReason` (`src/core/stuck-reason.ts:86-103`) falls through to `'hung_suspect'` once `pendingSignal` is cleared.
2. **Updated `audit.jsonl` + `audit.jsonl.1` attribution (94,090 rows, `2026-05-17T19:49:12Z` .. `2026-12-29T18:22:00Z`):**
   - Additional reclaim totals (lifetime / last 30d): `task.hungSuspectTtlReclaimed` **936 / 79** (151 `delivered_then_hung`), `task.providerPausedTtlReclaimed` **603 / 3** (all 3 in last 30d were `delivered_then_hung`), `task.chainEndedWithoutHandoff` **2 / 0** (both on `0cd5aff4` right before CLI reopens).
   - Most recent close/sweep across all 86 `task.reopen` rows: `34 <none>`, `13 deliveredAutoComplete|post_merge_budget_exceeded`, `9 hungSuspectTtlReclaimed|delivered_then_hung`, `8 task.complete`, `6 finishedAwaitingAckReapWarningCleared|gone`, `5 finishedAwaitingAckReaped`, `4 hungSuspectTtlReclaimed|terminated`, `3 hungTaskReap|delivered_then_hung`, `1 finishedAwaitingAckCapacityPressureReclaimed`, `1 deliveredAutoComplete|finished_after_merge`, `1 hungSuspectTtlReapWarningCleared|gone`, `1 providerPausedTtlReclaimed|delivered_then_hung` (`7b190e18`, reclaimed `2026-12-28T12:12:08Z`, reopened `2026-12-28T12:50:19Z` — 38 min later).
   - Last 30d `task.reopen` = 38 (`31 api:cli`, `31 api:kookr:interrupted-tasks` across all 86). `terminalSuccess` has 0 rows.
   - Note: last-30d `audit.jsonl` counts measured from `max_ts = 2026-12-29T18:22:00Z` (`task.complete` 1,489, `finishedAwaitingAckReaped` 435, `finishedAwaitingAckReapWarned` 481, `deliveredAutoComplete` 315 = 245 `finished_after_merge` + 70 `post_merge_budget_exceeded`, `completionReadyTtlEscalation` 1, `finishedAwaitingAckReapVetoed` 0, `hungTaskReap` 4). Earlier §2 snapshot used calendar cutoff `>= '2026-11-29'`.
3. **`bin/kookr-signal.js` HTTP 409 `completion_held` probe (loopback server, temp `HOME` & outbox):**
   - Plain: exit `4`, stderr `"kookr signal: server rejected the signal (HTTP 409): Task held\nYour KOOKR_TASK_ID may be wrong or the task may already be finished.\n"`, outbox entry removed (`pending.jsonl` empty).
   - `--json`: exit `4`, stdout `{"ok":false,"code":"SERVER_ERROR","message":"server rejected the signal (HTTP 409): Task held","details":{"status":409,"signalId":"...","serverCode":"completion_held"}}`.
   - Cause: `bin/kookr-signal.js:224-226, 491-545` handles only `lesson_decision_required` and `lesson_decision_hooks_missing`.
4. **`SupervisorFeedbackCaseStore.readAll()` rollback probe:**
   - Temp JSONL with one valid `false_positive` row and one `kind: "false_completion"` row: exits `0` (does NOT throw), returns the valid row, and emits `{ lineNumber: 2, failureKind: "invalid_record", message: "line did not match supervisor feedback case schema" }` (`src/server/supervisor-feedback-case-store.ts:113-131`).
5. **Provider prompt-time hook / injection realities (all 5 adapters verified):**
   - `claude-code`: `plugin/hooks/hooks.json:167-177` runs `lesson-trial.sh` (`hookSpecificOutput.additionalContext`); `claude-code-adapter.ts:1150-1206` runs `kookr-hook-writer` (`UserPromptSubmit`, `Stop`) + `kookr-stop-nudge.js` (`Stop`). Hook ordering (parallel vs sequential) is unspecified in repo. `plugin/hooks/nb-retro.mjs:205-210` emits `resignalHint` instructing tasks to re-run `kookr signal completion-ready`.
   - `agy-cli` (26/33 active tasks): no `UserPromptSubmit` event (`src/adapters/agy-hook-decoder.ts:17, 165-180`); `agy-session-composer.ts:161-208` wires only `kookr-hook-writer` + `kookr-stop-nudge.js`; `plugin/hooks/agy-hook-bridge.mjs:196-211` returns `''` for `PreInvocation`.
   - `opencode`: `src/adapters/opencode-instrumentation/kookr-plugin-source.ts:313-323` sends `UserPromptSubmit` as telemetry only (no stdout/context injection). `opencode-kookr-hooks.ts:117-137` wires `nb-inject.sh`, `nb-retro.sh`, and `kookr-stop-nudge.js`.
   - `codex-cli` & `grok-build`: wire only `kookr-hook-writer` (no `kookr-stop-nudge.js`, no prompt-time stdout hook).
6. **Boundary & integration seam confirmations:**
   - `src/shared/protocol-boundary.test.ts:37-76` forbids `src/shared/contracts/*` from importing `core/` or `..` (`src/core/layer-boundary.test.ts:10-21` likewise guards `core/`).
   - `SupervisorFeedbackCaseStore` has zero production readers of `readAll()`. Real existing learning seams: `src/server/reflection-task.ts:4-34` (consumes `ReflectionReport`), `src/core/live-friction-calibration.ts:9-13, 81`, `src/core/outcome-ledger.ts:23-64`, `src/server/detector-proposal-report.ts:4-11, 83`.
   - `src/server/routes/task-changes-routes.ts:3, 6, 55, 79` computes `listTaskChanges` on demand with `splitOwnPullRequests`; zero `dirtyWorktree` cache exists in `src/`.
   - `src/server/signal-outbox-service.ts:212-327` (`deliverLocal`) duplicates gates; `src/server/delivered-task-completion-sweep.ts:260-292` (`raiseCompletionReadyViaOutbox`) bypasses `deliverLocal` and calls `taskStore.setPendingSignal` directly.
   - `src/server/lucy-operator/look-source.ts:26-46, 224, 236` exposes a slim `LookTask` projection (`pendingSignal`, no `finishedSignalAt`).
   - `src/frontend/hooks/useTaskCompletionChime.ts:39-41` reads `agent.latestCompletionSignal`.
   - `src/server/config.ts:4`: `MAX_ACTIVE_TASKS = 10`.
   - `src/shared/contracts/messages.ts:73`: `SNOOZE_UNTIL_NEXT_CHANGE_DURATION_MS = 100 * 365 * 24 * 60 * 60 * 1000`.
   - Direct `taskStore.{completeTask,terminateTask,cancelTask}` and `agent-lifecycle` bypasses of `TaskLifecycleCommands` confirmed across `agent-lifecycle.ts`, `reconciliation.ts`, `crash-recovery.ts`, `launch-service.ts`, and all sweeps.
