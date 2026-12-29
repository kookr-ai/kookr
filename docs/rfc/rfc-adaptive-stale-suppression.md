# RFC: Adaptive, Evidence-Driven Stale Detection & Subagent-Aware Liveness

**Status:** Draft (v5 — post-Round-3 + consensus-attack final)
**Date:** 2026-12-29
**Author:** Jean Ibarz (with Gemini Helium)
**Related:** `docs/rfc/rfc-supervisor-stale-agent-false-positives.md`, `docs/rfc/rfc-adaptive-stale-suppression-evidence.md`, issue #4237 (`long-running-jobs`), issue #4241 (`keep-alive`), commit `70ffe70ea` (#4585)

---

## Problem

Active Kookr tasks are flagged as `stale_agent` (and counted as `hung_suspect` in capacity accounting) while legitimately waiting on background subagents, scheduled wakeups, or long-running shell jobs such as GPU lock waits. Right after the `2026-12-29T12:39:58Z` restart on `http://localhost:4800/`, four of six active `agy-cli` tasks were falsely flagged `stale_agent` while waiting on `flock`, training jobs, or `schedule(...)` timers.

This happens because: (1) `agy-cli` (199/200, or 99.5%, of the 200 most recent hook files) loses its background-park timestamp on restart, (2) a replay-cache overwrite bug in `hook-ingestion.ts` re-dispatches only the oldest `PreToolUse` slice and drops `Stop`, (3) `event-pipeline.ts` drops child-conversation hooks before `Monitor`/`Watchdog` can see them, (4) subagent expiration ages from `SubagentStart` rather than last activity, (5) existing OS-job detection is ignored before surfacing `stale_agent`, and (6) the detector never backs off after a quiet task proves itself alive autonomously.

The operator asked to stop false `STALE` flags during subagent/background waits, double (2×) the delay after a false alarm rather than repeating it, and handle checks silently *before* bothering the user. This RFC delivers those goals with zero wake-up prompts, no new store files, and consistent alert, capacity, reaper, and observability semantics.

---

## Empirical Checkpoint (`origin/main` `96f964cea`, live `localhost:4800`, 2026-12-29)

Full measurements and verified line citations live in `docs/rfc/rfc-adaptive-stale-suppression-evidence.md`.

1. **Restart amnesia wipes `agy-cli` background parks (4/4 live false positives).**
   - `bin/kookr-hook-writer.js:189-199` stamps `kookr_hook_written_at_ms` on every hook payload across all six adapters (`95,822 / 95,822` `agy` lines in 200 recent files; `2,413` total files on disk, `0` Grok).
   - Commit `70ffe70ea` (#4585) extracted `writtenAtMs` only in Claude Code's `src/core/hook-parser.ts:230-239`. `src/adapters/agy-hook-decoder.ts` omits it, so on restart replay (`updateLastEventAt: false`), `src/core/watchdog.ts:400-402` sets `backgroundParkedAt = 0` for every parked `agy-cli` task.
   - Across `2,488` `agy` `Stop(fullyIdle: false)` events, **97.95% woke autonomously** (`57.1%` `PostToolUse(run_command)`, `16.6%` `PreInvocation` wakeup, `10.0%` `PostToolUse(schedule)`, `14.4%` `PreInvocation(inv>=1)`); only `2.05%` were new user input.
2. **Confirmed replay-cache bug created phantom `unmatchedToolUses` (`kookr-135a7ced`, `kookr-d168cc04`).**
   - `hydrateFromLedger(..., { replayLiveState: true })` pins hydrated rows at `src/server/hook-ingestion.ts:851-852` (`ts: Number.POSITIVE_INFINITY, hydrated: true`), then overwrites them at `:913` with `{ ts: this.now(), result, firstSource }` (dropping both `Infinity` and `hydrated`).
   - Seconds later, `hookWatcher.watch(..., replayExisting: true)` evicts rows older than `dedupTtlMs = 5000` (`:263, 347`) and re-dispatches only the oldest `PreToolUse`/`PostToolUse` slice (`38` rows leaving 4 unmatched `PreToolUse` on `kookr-135a7ced`; `111` rows leaving 5 unmatched on `kookr-d168cc04`), while dropping every newer `Stop` as a `diagnostic_only` duplicate.
3. **Subagent blindness on `agy-cli` + real child `Stop` semantics.**
   - `src/server/event-pipeline.ts:587` drops all `meta.parentage === 'child'` events before `Monitor`/`Watchdog`. Across 200 recent files (`252` child conversations, `31,346` internal silence gaps): `p50 = 0.20s`, `p99 = 24.9s`, `max = 10.10 min`, **`0 > 15 min`**, and `70` parent silence gaps ≥60s (up to `6.0 min`) occurred while children actively emitted hooks.
   - `228 / 251 (90.8%)` of `agy` children ended on `Stop(fullyIdle: true, continuationActive: true)`, and `235 / 252 (93.3%)` emitted hooks *after* `Stop(fullyIdle: true, continuationActive: false)` (typical sequence: `[(True, False), PreInvocation, (True, True)]`). By contrast, **`0 / 248`** parent `Stop(fullyIdle: true)` events had a child emit hooks afterward (`3 / 286` `schedule` calls emitted `fullyIdle: true`).
4. **Live OS-job probing is cheap and catches `flock` directly — but WSL2 `nvidia-smi` PID mapping is broken (consensus-attack catch).**
   - Unloaded host timing: `/proc` scan (`166` procs) = `9–14 ms`; `nvidia-smi` = `70–103 ms` (`readGpuComputePids` at `src/adapters/process-tree.ts:195-227` already accepts `timeoutMs`, defaulting to `5_000 ms`).
   - Live `kookr-135a7ced` (`flock`, age `2,510s`) and `kookr-a8905a97` (`flock` → `c14_train_and_eval.sh` → `train_via_mirror.py` PID `854128` `--device cuda` + 16 `torch._inductor` workers, age `4,759s`) are both selected by `selectSessionJobs`.
   - **Live probe caught by consensus attack:** While the RTX 3090 was at `78 %` utilization and `23,265 / 24,576 MiB` VRAM running PID `854128`, `nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader` exited `0` emitting **`1, /infinity_v3, [N/A]`** (and `nvidia-smi pmon -c 1` printed `-`). Accepting PID `1` as `'ok'` silently sets `holdsGpu = false` on **every** GPU training process on WSL2!
5. **Existing telemetry (`GET /api/anomaly-stats`):** `2,541` `stale_agent` fires, `3` explicit operator `falsePositives`, `180,388` `subagent_running` suppressions, `8,658` `snooze_false_positive` suppressions, `3,304` `subagentOrphans`, `2,600` `subagentTtlEvictions` (the latter two come solely from Claude Code / Grok Build today).
6. **Verified dead end (cut):** `bin/kookr-hook-writer.js:225-237` discards HTTP response bodies, and `plugin/hooks/agy-hook-bridge.mjs:178-181, 209-211` strips stdout on `PreToolUse`/`PostToolUse` (only `SessionStart` injects `additionalContext`).

---

## Goals

1. Preserve `Stop` park timestamps across restarts and eliminate the `hook-ingestion.ts:913` replay-cache eviction without double-dispatching or amplifying `diagnostic_only` ledger rows.
2. Track `agy-cli` child-conversation liveness via `event-pipeline.ts` using truly path-free, activity-refreshed leases whose 90m hard cap cannot be reset on expiry or restart, and attribute **all three** `TokenTracker` scan paths (`scanGrowth`, `scanAll`, `scanTask`) cleanly.
3. Suppress false `stale_agent` alerts silently via one batched OS-job snapshot per sweep (distinguishing absent `nvidia-smi` from transient contention, keeping GPU 12h vs non-GPU 2h alert cap independent, keeping `hook_disconnected` unmasked, preserving the 3h reaper on `snooze_false_positive`, and exposing full operability signals).
4. Add bounded, persisted 2× backoff (`1× → 2× → 4×`) owned by `Monitor` (persisted via `TaskStateSaveScheduler` + `tasks.sqlite` + `tasks.json`, separate from `SnoozeSuppressionTracker.reset()`, with a `Watchdog` map independent of `registerAgent`), triggered only by strict autonomous tool recovery or `stale_agent` operator FP feedback.
5. Ship every reversible slice default-on (no off-by-default flags, no pre-build value gates).

## Non-Goals

- **No PTY wake-up prompts** and **no passive `PreToolUse`/`PostToolUse` `additionalContext` notice**.
- **No voluntary self-declared `wait-lease` API/CLI in v1** (deferred with a concrete 14-day quantitative revisit trigger).
- **No changes to `keep-alive-policy.ts`** and **no changes to `permission_blocked`**.
- **No global inflation of default `staleThresholdMs` (30s) / `unconditionalStaleThresholdMs` (60s)**.
- **No `PreToolUse(schedule)` deadline derivation, no `grok-build` background decoding, no `ToolLatencyMetrics` overrides, and no `!paneChanged` `lastTokenActivityAt` override inside `toolInProgress`**.

---

## Requirements

- **R1 — Shared `parseHookWrittenAtMs` helper & non-amplifying replay dedup (`hook-ingestion.ts:913`).**
  - Export `parseHookWrittenAtMs(value: unknown): number | undefined` in `src/core/hook-events.ts` accepting only `typeof value === 'number' && Number.isSafeInteger(value) && value > 0`. Keep pure decoders clock-free; consumers (`Watchdog`, `OutstandingSubagentTracker`) enforce `value <= now` (no forward-skew clamping that could revive an old park after an NTP step-back), incrementing `writtenAtMsRejected` (`invalid` | `future_skew`).
  - Do **not** widen `AgentAdapter.injectHookEvent`. Reuse `parseHookWrittenAtMs` in `src/core/hook-parser.ts:230-239`, `src/adapters/agy-hook-decoder.ts` (`case 'Stop'`), and `src/adapters/agy-cli-adapter.ts:849` (deleting `extractHookWrittenAtMs` at `:1121`). Keep `extractPayloadTimestampMs` (`src/server/hook-ingestion.ts:1231-1254`) explicitly scoped to multi-format lag diagnostics only.
  - Populate `EventMeta.writtenAtMs` (`src/core/hook-events.ts:57-68`) in `agy-cli-adapter.ts` in v1 (non-`agy` adapters omit it safely and skip `child_stream` replay seeding; Claude/Grok `subagent_hook` paths are unchanged in v1).
  - **Fix `src/server/hook-ingestion.ts:913` cleanly:**
    - Pin **only `result.parseStatus === 'ok'` rows** with `{ ts: Number.POSITIVE_INFINITY, result, firstSource: row.envelope.source, replayedFromLedger: true }` (distinct flag from `hydrated: true`, which triggers re-dispatch!). Do **not** pin non-`ok` rows (matches `recordDispatchedOutcome` at `:679-681`).
    - When `ingest()` hits `existing.replayedFromLedger === true`, return the cached duplicate outcome **immediately after `if (existing)` at `:351`** (keeping `httpTrackerCall()` at `:352`, skipping both the hydrated re-dispatch branch `:353-414` and the duplicate branch `:415-434`) — zero re-dispatch, zero `diagnostic_only` ledger writes, zero `duplicateRecordCount` inflation — incrementing `replayDedupPinnedSkips` in `detection-stats`.
    - Also preserve `ts: Number.POSITIVE_INFINITY, replayedFromLedger: true` on the `:398` hydrated-replay path once dispatched (and on `replayDeferred` at `:557-571` when `origin === 'replay'`).
    - Keep `primaryParsedRows` in canonical `(sequence)` lock-write order (`bin/kookr-hook-writer.js:243` stamps before `withLock` at `:205`). Track `resolveReplayOffset` (`src/server/hook-watcher.ts:1139-1166`, call `:356`) as a separate follow-up.

- **R2 — Adapter-computed path-free child key & non-bypassable 90m `child_stream` lease.**
  - Compute `canonicalChildKey` **once inside `AgyCliAdapter`** (where `SessionRuntimeIdentity` lives, `:1017-1039`) and attach `canonicalChildKey?: string` on `EventMeta` (`src/core/hook-events.ts:57-68`) whenever `parentage === 'child'`. Hash any `transcript:<path>` form to `transcript-sha256:<16-hex>` so `OutstandingSubagentTracker` stays **100% path-free**! (Match the same helper on persisted `childSessionIds` keys in `boot-transcript-registration.ts` and `token-accounting-processor.ts`.)
  - Handle `meta.parentage === 'child'` inside `src/server/event-pipeline.ts` **before** `:587`'s early return via `monitor.recordChildEvent(tmuxName, event, meta)` (parallel to `tokenAccountingProcessor`), guarded by `if (this.stoppedAgents.has(agentId)) return;` (`src/core/monitor.ts:297`). Never emit synthetic `subagent_start` through `Monitor.processEvents` or `Watchdog.recordEvents`, and add no callback to `AgentAdapter`.
  - **Scope `child_stream` to avoid Claude/Grok double-tracking:** Only track `source: 'child_stream'` when the adapter sets `meta.canonicalChildKey` (i.e. `agy-cli` today; Claude/Grok continue using `source: 'subagent_hook'` keyed by `event.agentId` until unified explicitly).
  - **Non-bypassable `SUBAGENT_MAX_TTL_MS = 90 * 60 * 1000` (fixes expiry & restart resets):**
    - Store `{ startedAt, lastActivityAt, source: 'subagent_hook' | 'child_stream' }` per `(parentAgentId, canonicalChildKey)`, plus a per-agent bounded `maxExpiredChildren = new Set<string>()` (cleared on `session_end`, parent idle stop, and `unregisterAgent`).
    - When `SUBAGENT_MAX_TTL_MS` evicts a child, record its key in `maxExpiredChildren` so subsequent hooks from that looping child **cannot recreate a fresh 90m entry**!
    - On `agy` launch/reopen, seed `startedAt` from `childSessionIds[key].firstSeenAt` (already persisted by `agy-cli-adapter.ts:1055`), and on replay seed `lastActivityAt` from `meta.writtenAtMs` (skipping entries when `meta.writtenAtMs` is missing or already past `SUBAGENT_IDLE_TTL_MS = 30 * 60 * 1000` — incrementing `replayChildSeedSkipped` with `missing_ts` | `expired`). `recordSubagentActivity` is **update-only** (never inserts) and checks `stoppedAgents`.
  - **Clearing rules & snapshot isolation:**
    - Never close `child_stream` entries on `agy` child `Stop` (90.8% end `continuationActive: true`; 93.3% emit hooks after `(True, False)`).
    - Add one explicit provider-neutral field `noSubordinateWork?: boolean` on `stop` (`src/core/agent-events.ts`) — set `true` in `agy-hook-decoder.ts` when `fullyIdle === true && continuationActive !== true` (note: leaves Claude's strict `activeBackgroundTaskCount === 0 && activeSessionCronCount === 0` untouched and clears `child_stream` entries + `maxExpiredChildren` only, without touching Claude cron waits).
    - Do **not** let `child_stream` TTL evictions latch `suppressedCompletionSignalIds` (`src/core/monitor.ts:1179-1185`), so a dead/orphaned `agy` child never permanently masks `completed_turn`.
    - Split telemetry counters (keeping aggregate `subagentOrphans` and `subagentTtlEvictions` populated for backward compat in `hydrateDetectionStats` `scalars` at `detection-stats.ts:222`): add `subagentHookOrphans`, `childStreamOrphans`, `subagentHookTtlEvictions`, `childStreamIdleTtlEvictions`, `childStreamMaxTtlEvictions`, and split `totalFresh()` if desired in fleet vitals.

- **R3 — Full parent-vs-child transcript attribution across ALL THREE `TokenTracker` scan paths.**
  - Thread `parentage`, `tmuxName`, and `canonicalChildKey` into `TokenAccountingProcessor.process` (`src/server/event-processors/token-accounting-processor.ts:37-40`, using `Object.entries` on `childSessionIds`, guarding `agy` child `stop`/`stop_failure` at `:139-144` against `parentTranscriptPath`, and storing role metadata in `pendingTranscriptRegistrations`). Add `{ role: 'parent' | 'child' | 'unknown', tmuxSession, canonicalChildKey? }` to `BootTranscriptRegistration` (`src/server/boot-transcript-registration.ts:6-11`).
  - **Skip `'foreign'` entirely** (never register foreign sessions for liveness). Treat **`'unknown'` as `'parent'`** until explicitly upgraded (preserves pre-`SessionStart` working parents, matching `event-pipeline.ts:582-586`!). Allow `TokenTracker.register()` (`src/core/token-tracker.ts:285`) to upgrade `'unknown'` → `'parent'` or `'child'` (never downgrade `'child'` → `'parent'`). Store **only** real child paths (`rawTranscriptPath` on `agy`, `guessedSubagentPaths` / `agentTranscriptPath` on Claude — never `SubagentStart.transcriptPath`).
  - **Suppress bogus initial post-restart deltas:** Add `hasCompletedInitialScan: boolean` per registered transcript (also reset to `false` on truncation at `:558-571`). The first `scanOneNow` meters historical tokens without emitting liveness activity!
  - Return `{ taskId, role, tmuxSession, canonicalChildKey?, bytesGained }` from **all three** scan surfaces:
    1. `TokenTracker.scanGrowth()` (`src/core/token-tracker.ts:362-372`)
    2. `TokenTracker.scanAll()` per-transcript deltas (`src/server/lifecycle-timers.ts:1456-1480` — **remove** the task-wide `watchdog.recordTokenActivity` loop at `:1474-1479`!)
    3. `TokenTracker.scanTask()` per-transcript deltas (`src/server/event-processors/stop-token-scan-processor.ts:43-54`, called from `src/server/event-pipeline.ts:802`)
  - Route `role === 'parent' | 'unknown'` deltas solely to `watchdog.recordTokenActivity(entry.tmuxSession)` (matching session only — **never** to `backoffStep` recovery, because JSONL bytes include `USER_INPUT` and Kookr nudges!). Route `role === 'child'` deltas solely to `monitor.recordSubagentActivity(entry.tmuxSession, entry.canonicalChildKey)`.

- **R4 — Three-phase batched OS-job sweep, explicit GPU status, consistent `hungSuspect` / reaper gates, and operability.**
  - **No `PreStaleProbeCoordinator` and no `src/core/liveness-policy.ts`.** `Monitor` stays sole owner of debounce, suppression, `AttentionQueue`, and `FindingEvidenceAuditor`.
  - **Explicit `readGpuComputePids` status (`src/adapters/process-tree.ts:195-227`):** return `{ status: 'ok'; pids: Set<number> } | { status: 'absent' } | { status: 'unmappable' } | { status: 'unavailable' }`:
    - `ENOENT` (CPU-only Linux without `nvidia-smi`) → `'absent'` (normal `2h` non-GPU alert cap, never 12h!).
    - `rc === 0` emitting unmappable WSL2/container sentinel PIDs (PID `1` or `[N/A]` — verified live on RTX 3090 at 78% util / 23 GiB VRAM!) → **`'unmappable'`** (never admit PID `1` as a valid guest PID!). Treat `'unmappable'` like `'unavailable'` (`unknown_gpu`: hold `12h` when `hasNonServiceJob` is true, and increment `gpuPidUnmappableTotal` so operators see the WSL2 NVML limitation immediately instead of silent `holdsGpu: false`!).
    - Timeout / transient error → `'unavailable'` (`unknown_gpu`: hold `12h` only when `hasNonServiceJob` is true so contended `nvidia-smi` never downgrades a live GPU job — never hold MCP/LSP/`git`/`curl`-service children!).
    - *(Follow-up note: on WSL2 hosts where NVML cannot map Linux PIDs, future work can refine `'unmappable'` using `--query-gpu=utilization.gpu,memory.used` + `hasNonServiceJob` so idle-GPU deadlocks still expire at 2h.)*
  - **Explicit `SessionJobSnapshot` contract (`src/server/session-job-snapshot.ts:41-87`, `src/core/long-running-jobs.ts:218`):**
    - `selectSessionJobs` returns `{ jobs, hasGpuJob, hasNonServiceJob }` (`hasGpuJob` and `hasNonServiceJob` computed across **all** descendants *before* `MAX_REPORTED_JOBS = 8` truncation!).
    - Return `{ jobs, hasGpuJob, hasNonServiceJob, gpuQueryStatus }` per evaluated task **even when `jobs.length === 0`** (so `unavailable` is never silently dropped). Update all callers atomically in PR 3 (`hung-suspect-ttl-sweep.ts`, `hung-task-reaper.ts`, `lifecycle-timers.ts`, bootstrap wiring) with `#4237` reclaimers opting explicitly into their existing fail-open/`10m`/`12h` policy.
    - Define **`silentForMs`** explicitly as `now - Math.max(lastEventAt, lastPaneChangeAt, lastTokenActivityAt)` (matching `evaluateHungTaskReap` at `src/core/hung-task-reaper.ts:75-80`).
    - Put `evaluateOsJobAlertHold(snapshot, { silentForMs, nonGpuCapMs, gpuCapMs })` inside `src/core/long-running-jobs.ts`: `hasGpuJob` → `gpuCapMs` (`longRunningJobReclaimCapHours`, 12h default); `(gpuQueryStatus === 'unavailable' || gpuQueryStatus === 'unmappable') && hasNonServiceJob` → `gpuCapMs` (tagged `unknown_gpu`); else non-GPU job `ageMs >= 120_000` → `OS_JOB_ALERT_CAP_MS = 2h`. Note the deliberate separation: non-GPU alerts surface at **2h**, while `#4237` reap holds protect live non-GPU jobs `>= 10m` up to **12h** (note documented trade-off for multi-stage <10m CPU pipelines).
  - **Three-phase `watchdogInterval` sweep (`src/server/lifecycle-timers.ts:1545-1733`):**
    1. **Phase 1 (capture/drain/tick):** Bounded to `WATCHDOG_SWEEP_BUDGET_MS = 3_000` (leaving headroom inside the `5_000 ms` interval!). Preserves `watchdogSweepCursor`. Captures `{ lastEventAt, lastTokenActivityAt, eventSeq }` per checked agent before any Phase-2 await. Collects `staleCandidates` (`verdict.status === 'stale_agent'`).
    2. **Phase 2 (single batched OS-job snapshot):** Only when `staleCandidates.length > 0`, runs `Promise.allSettled` for root PIDs (one hung root never drops siblings!) + single batched snapshot with `readGpuComputePids(1_500)` (`3_000 + 1_500 < 5_000 ms` interval!). Widens `raceWatchdogProbe` (`:1260-1297`) and `WatchdogProbeKind` (`src/server/watchdog-sweep-metrics.ts:24-119`) to `'capture' | 'drain' | 'os_job'`. On snapshot error/timeout, fail open to `stale_agent` and increment `osJobTimeoutsTotal` / `osJobErrorsTotal`.
    3. **Phase 3 (TOCTOU guard + verdict apply + reap):** If any of `{ lastEventAt, lastTokenActivityAt, eventSeq }` changed mid-await, skip applying the Phase-1 verdict AND skip `maybeReapHungTask` / `maybeReapFirstHookMiss` (incrementing `lastToctouSkipsTotal`). Otherwise call `monitor.applyWatchdogVerdict(..., { osJobHold })`, reuse Phase 2's snapshot inside `maybeReapHungTask` (zero duplicate `nvidia-smi` calls!), and gate `maybeReapHungTask` (`:1728`) on **`!monitor.isEvidencedWaitSuppressed(agentId)`** (never blocking the 3h reaper on `snooze_false_positive` or `systemic_hook_stall`!). Also clear `reapWarningCoordinator` inside `runReapWarningMaintenance` (`:1773`) when `monitor.isEvidencedWaitSuppressed(agentId)` is `true`.
  - **Gate order & cleanup inside `Monitor.applyWatchdogVerdict` (`src/core/monitor.ts:412-542`):**
    - `recordDetectionCheck` → `systemicHookStall.recordVerdict` → `suppressIfSubagentsRunning` → `osJobHold` check (`stale_agent` only; updates/clears `osJobHeldAgents`; purges queued watchdog-owned `stale_agent` when no `eventAnomaly`; resets `watchdogVerdictStreak`; never suppresses `hook_disconnected` or `permission_blocked`) → `eventAnomaly` → `suppressionTracker` → `bumpWatchdogStreak` → `systemicHookStall.shouldSuppress`.
    - Clear `osJobHeldAgents` on non-`stale_agent` verdict, `stale_agent` with `!osJobHold`, `recordProviderProgress`, `markInputReceived`, live non-overlay `processEvents`, and `unregisterAgent`.
    - Return `changed = true` (WS broadcast) **only on transition** into/out of suppression (not every 5s tick!).
  - **Audit latch keyed by `(agentId, anomalyType)`:**
    - Store `activeSuppressionReason = new Map<string, SuppressionReason>()` keyed by `${agentId}\0${anomalyType}`. Clear on non-suppressed / non-actionable verdict, `eventAnomaly`, `snooze_false_positive`, debounce `< 2`, and `unregisterAgent`; update it inside `purgeSystemicHookStallSiblings` (`src/core/monitor.ts:1136-1147`).
    - Run the existing two-step `observe(rawAnomaly)` + `observe(null, { suppressionReason })` only on state change, passing `source: 'watchdog_tick'` accurately and noting `'os_job_running'` / `'unknown_gpu'` distinctly from `'possible_false_positive'` in `FindingEvidenceAuditor` (`notes` / verdict).
  - **`isTaskHungSuspect` & operability visibility:**
    - Wire read-only `monitor.isEvidencedWaitSuppressed(agentId)` (pure `outstandingSubagents.hasFresh(agentId)` + `osJobHeldAgents`) into `resolveTaskAttentionSignals` (`src/server/task-attention-signals.ts:75-113`; update all callers).
    - Read effective threshold from **`watchdog.effectiveStaleThresholdMs(agentId)`** (single owner — **do not** scale `unconditionalStaleThresholdMs` independently in `task-attention-signals.ts`!).
    - Surface `suppressionReason` (`subagent_running` | `os_job_running` | `unknown_gpu` | `snooze_false_positive` | `systemic_hook_stall`), held job `{ pid, ageMs, holdsGpu, capMs, capExpiresAt }`, `backoffStep`, and effective threshold on `Monitor.buildAgentState` / `/api/tasks` / `stale_agent.explanation`, and add an `evidencedWaitSuppressed` breakdown gauge on the TTL sweep so `/api/health` never makes held tasks look silently healthy.
    - Register `osJobHeldAgents`, `activeSuppressionReason`, `backoffSteps`, `backoffBumpedForEpisode`, and `maxExpiredChildren` in `Monitor.getRetentionMetrics()` (`:655-672`) and clear them in `unregisterAgent()`.
    - Use `createLogger('watchdog')` / `createLogger('hook-ingestion')` (`src/core/logger.ts:35-89`) for transition-only JSON-compatible logs (`park restore/reject`, `os_job_running` / `unknown_gpu` enter/exit/cap-expiry, `stale_agent` fire with threshold + backoff step, backoff transitions).

- **R5 — Bounded, persisted `backoffStep` owned by `Monitor` (SQLite + JSON via `TaskStateSaveScheduler`).**
  - **Single owner:** `Monitor` owns `backoffSteps = new Map<string, 0 | 1 | 2>()` and `backoffBumpedForEpisode = new Set<string>()` (never inside `SnoozeSuppressionTracker.state`, whose `reset()` deletes entries at `src/core/snooze-suppression.ts:112-114`).
  - **Watchdog multiplier map independent of `registerAgent`:** `Watchdog` stores `staleBackoffMultipliers = new Map<string, 1 | 2 | 4>()` separately from `AgentWatchdogState` (cleared only on `unregisterAgent()`), so `startup-recovery.ts:461` running before `watchdog.registerAgent()` (`:469`) **never** silently no-ops!
  - **Exact `hook_disconnected`-safe threshold order (`src/core/watchdog.ts:596-700`):** Keep the existing branch order unchanged: early healthy gate (`:596`, unscaled) → background park (`:619`) → `toolInProgress` (`:638-653`, scaling `maxToolExecutionTimeMs` at `:639` as `min(40m, maxToolExecutionTimeMs × mult)`, default `10/20/40m`) → `input_prompt` (`:656`) → `paneChanged` (`:671-687`, keeping `unconditionalStaleThresholdMs` at `:673` unscaled for `hook_disconnected`!) → `lastTokenActivityAt` → final frozen-pane `stale_agent` (`:698`, returning `healthy` when `timeSinceLastEvent < staleThresholdMs × mult`, default `30/60/120s`, respecting user `watchdogStaleThresholdSec` 15–90s). `backgroundParkGracePeriodMs` stays `45m` (`< MAX_HUNG_SUSPECT_TTL_MS = 60m`).
  - **Strict autonomous-only bump triggers (once per surfaced `stale_agent` episode, `meta.origin !== 'replay'`):**
    1. Structured **`tool_use` or `tool_result`** only (live, non-replay). JSONL transcript growth (`scanGrowth`/`scanAll`/`scanTask`) does **not** bump `backoffStep` because it contains `USER_INPUT` and Kookr nudges!
    2. Explicit operator `false_positive` feedback for **`stale_agent` only** via `monitor.recordStaleFalsePositive(agentId)` called from `src/server/ws-handlers/anomaly-handler.ts` (not `hook_disconnected`!).
    - **Disarm episode** (`backoffBumpedForEpisode.delete(agentId)` + clear active episode marker) immediately on `user_prompt` or `input_received` (including raw tmux typing), so a tool call 3s after an operator rescue can never look like `autonomous_recovery`!
  - **Decay / reset (replay-excluded):** Step down by 1 after **3 consecutive `Stop(noSubordinateWork === true)` / non-parked `stop` events** (`meta.origin !== 'replay'`, so `schedule(300)` `Stop(fullyIdle: false)` loops cannot erode backoff mid-wait!) with no surfaced `stale_agent` episode; reset to `0` on `session_end` / `unregisterAgent`.
  - **Persistence (`TASK_SQLITE_SCHEMA_VERSION = '1'` unchanged for revert safety):** Add sibling `backoff_state` table (SQLite default, `src/core/task-sqlite-store.ts:70-74`) and `backoffState` field (`src/core/task-persistence.ts`: `hasWork`, snapshots, flush), wired through a narrow **`exportBackoffState?: () => PersistedBackoffEntry[]`** port on **`src/server/task-state-save-scheduler.ts`** (`:32-62, 173-189`) AND `src/server/persistence-save-tick.ts` (`:36-37`), triggering `requestSave` on step transitions. Use full-replace-from-`Monitor` semantics on flush (matching `suppression_state` at `task-sqlite-store.ts:563-595`) and filter out terminal/deleted sessions on boot import in `startup-recovery.ts`.
  - **Telemetry:** Add `'os_job_running'` to `SUPPRESSION_REASONS` (`detection-stats.ts`) and `FindingSuppressionReason` (`finding-evidence-audit.ts:24`); add `staleBackoffBumpsByReason` (`autonomous_recovery` | `operator_fp`), `staleBackoffDecays`, `staleBackoffResets`, `writtenAtMsRejected`, `replayChildSeedSkipped`, `replayDedupPinnedSkips` (persisted in `hydrateDetectionStats` `scalars`, `detection-stats.ts:222`).

---

## Design

### Signal precedence table

| Active evidence | `stale_agent` | `hook_disconnected` | `needs_input` | `permission_blocked` | `isTaskHungSuspect` | `maybeReapHungTask` (3h) |
|---|---|---|---|---|---|---|
| `background_parked` (`< 45m`) | Suppressed | Suppressed | Suppressed (unless `?`) | Shown | `false` | Exempt |
| `subagent_running` (30m idle, non-bypassable 90m max) | Suppressed (`subagent_running`) | Suppressed (`subagent_running`) | Suppressed (`subagent_running`) | Shown | `false` | Exempt |
| `os_job_running` (≥2m non-GPU: 2h cap; GPU or `unavailable`/`unmappable`+non-service: 12h cap; `absent`=`2h`) | Suppressed (`os_job_running` / `unknown_gpu`) | **Shown** | Shown | Shown | `false` (within cap) | Exempt (reaper has 12h hold) |
| `backoffStep > 0` (`1×/2×/4×`) | Widened (`staleThresholdMs × mult`, `maxToolExecutionTimeMs × mult`) | **Shown** (unscaled, checked before `stale_agent`!) | Shown | Shown | Uses `watchdog.effectiveStaleThresholdMs` | Unchanged (3h silence) |
| `snooze_false_positive` / `systemic_hook_stall` | Suppressed | Suppressed (`systemic_hook_stall`) | Shown | Shown | Unchanged | **Still eligible at 3h** |

---

## Files to change

| File | Slice | Change |
|---|---|---|
| `src/core/hook-events.ts` | 1, 2 | Export `parseHookWrittenAtMs(value)`; add optional `writtenAtMs?: number` and `canonicalChildKey?: string` to `EventMeta` (`:57-68`). |
| `src/core/hook-parser.ts` | 1 | Reuse `parseHookWrittenAtMs` at `:230-239`. |
| `src/adapters/agy-hook-decoder.ts` & `src/adapters/agy-cli-adapter.ts` | 1, 2 | Populate `Stop.writtenAtMs` and `EventMeta.writtenAtMs` via `parseHookWrittenAtMs` (delete `:1121`); emit hashed `EventMeta.canonicalChildKey` for child events; set `noSubordinateWork: true` on `Stop(fullyIdle: true, continuationActive !== true)`. |
| `src/server/hook-ingestion.ts` | 1 | At `:913` (only `parseStatus === 'ok'`), write `{ ts: Infinity, result, firstSource, replayedFromLedger: true }` (also on `:398` / `:557-571` replay paths); fast-return immediately after `if (existing)` (`:351`, keeping `httpTrackerCall()` at `:352`) when `replayedFromLedger === true` (zero re-dispatch, zero `diagnostic_only` writes); document `extractPayloadTimestampMs` (`:1231-1254`) as lag-diagnostics only. |
| `src/core/agent-events.ts` | 2 | Add optional `noSubordinateWork?: boolean` on `stop`. |
| `src/core/outstanding-subagents.ts` | 2 | Path-free `{ startedAt, lastActivityAt, source }` + `maxExpiredChildren` set; `recordActivity` (update-only), `hasFresh` (pure read), `clearChildStreamsOnIdleStop`; `SUBAGENT_IDLE_TTL_MS = 30m`, `SUBAGENT_MAX_TTL_MS = 90m`; replay requires explicit `writtenAtMs` & `firstSeenAt`. |
| `src/core/token-tracker.ts`, `src/server/event-processors/token-accounting-processor.ts`, `src/server/event-processors/stop-token-scan-processor.ts`, `src/server/boot-transcript-registration.ts` | 2 | Thread `parentage`, `tmuxName`, `canonicalChildKey` (skip `'foreign'`, default `'unknown'` → `'parent'`, upgrade safely, guard `agy` child `stop` vs parent path); add `hasCompletedInitialScan` (reset on truncation); return attributed deltas from `scanGrowth()`, `scanAll()`, **and `scanTask()`**. |
| `src/server/event-pipeline.ts` | 2, 4 | Handle `meta.parentage === 'child'` via `monitor.recordChildEvent` before `:587`; pass `stopTokenScanProcessor` attributed deltas; disarm backoff episode on `user_prompt` / `input_received`; pass `meta.origin !== 'replay'`. |
| `src/adapters/process-tree.ts`, `src/core/long-running-jobs.ts`, `src/server/session-job-snapshot.ts`, `src/server/hung-suspect-ttl-sweep.ts`, `src/server/hung-task-reaper.ts` | 3 | `readGpuComputePids` returns `{ status: 'ok', pids } \| { status: 'absent' } \| { status: 'unmappable' } \| { status: 'unavailable' }` (rejecting WSL2 sentinel PID `1` / `[N/A]`); `selectSessionJobs` returns `{ jobs, hasGpuJob, hasNonServiceJob }` pre-truncation; `SessionJobSnapshotter` preserves empty-`jobs` entries; add `evaluateOsJobAlertHold`; update all `#4237` callers atomically. |
| `src/core/monitor.ts` | 2, 3, 4 | `recordChildEvent` (with `stoppedAgents` guard), `recordSubagentActivity` (update-only), `osJobHold` + `osJobHeldAgents` lifecycle, pure `isEvidencedWaitSuppressed`, `(agentId, anomalyType)`-keyed `activeSuppressionReason` latch (incl. `purgeSystemicHookStallSiblings` `:1136-1147`), transition-only WS broadcast, `backoffSteps` + `backoffBumpedForEpisode` + `recordStaleFalsePositive` + `exportBackoffState`/`importBackoffState`, `getRetentionMetrics()`, `buildAgentState` hold/backoff fields. *(PR 2/3 expose minimal no-op / `false` seams consumed by PR 4.)* |
| `src/core/watchdog.ts` | 4 | Independent `staleBackoffMultipliers` `Map` (survives `registerAgent`, cleared on `unregisterAgent`); keep existing branch order (healthy `:596` unscaled, `toolInProgress` `:639` scaled, `hook_disconnected` `:673` unscaled, final frozen-pane `stale_agent` `:698` scaled); expose `effectiveStaleThresholdMs(agentId)`; include backoff/cap context in `stale_agent.explanation`. |
| `src/core/hung-task-reaper.ts` & `src/server/task-attention-signals.ts` (+ callers) | 3, 4 | Add `evidencedWait?: boolean` to `isTaskHungSuspect`; wire `monitor.isEvidencedWaitSuppressed` and `watchdog.effectiveStaleThresholdMs` (defaulting cleanly before PR 4). |
| `src/server/lifecycle-timers.ts` & `src/server/watchdog-sweep-metrics.ts` | 2, 3, 4 | Attribute `scanGrowth()` + `scanAll()` (drop `:1474-1479` loop); 3-phase `watchdogInterval` (`:1545-1733`, Phase 1 `3_000 ms`, Phase 2 `Promise.allSettled` + `readGpuComputePids(1_500)`, widened `WatchdogProbeKind` `'os_job'` + metrics); Phase-3 `{ lastEventAt, lastTokenActivityAt, eventSeq }` TOCTOU guard; reuse Phase-2 snapshot in `maybeReapHungTask` (`:1728`) gated on `!isEvidencedWaitSuppressed`; clear `reapWarningCoordinator` in `runReapWarningMaintenance` (`:1773`). |
| `src/core/detection-stats.ts`, `src/core/finding-evidence-audit.ts`, `src/core/logger.ts` | 2, 3, 4 | Add `'os_job_running'` (and `'unknown_gpu'` audit note with `source: 'watchdog_tick'`), split orphan/eviction counters (keeping aggregates), add backoff/replay/rejection counters to `scalars` (`:222`), and emit structured `createLogger` transition logs. |
| `src/core/task-sqlite-store.ts`, `src/core/task-persistence.ts`, `src/server/task-state-save-scheduler.ts`, `src/server/persistence-save-tick.ts`, `src/server/startup-recovery.ts`, `src/server/ws-handlers/anomaly-handler.ts` | 4 | Persist `backoffState` (keeping `TASK_SQLITE_SCHEMA_VERSION = '1'`, full-replace semantics on flush, narrow `exportBackoffState` port on `TaskStateSaveSchedulerDeps` + `PersistenceSaveTickDeps`, `requestSave` on step transitions, boot filter for live/non-terminal sessions); wire `stale_agent`-only FP in `anomaly-handler.ts`. |
| `src/core/keep-alive-policy.ts` | — | **Unchanged.** |

---

## Edge cases

1. **Offset-0 / >5s restart replay (`hook-ingestion.ts:913`).** `replayedFromLedger: true` with `ts: Infinity` on `parseStatus === 'ok'` rows skips re-dispatch, `diagnostic_only` ledger writes, and duplicate-count inflation — even when `resolveReplayOffset` returns `0`. Non-`ok` rows remain unpinned.
2. **Clock skew & NTP step-back.** `parseHookWrittenAtMs` enforces safe int `> 0`; consumers enforce `<= now` (no clamping forward to boot time).
3. **Looping `agy` child past 90m (live AND across restarts).** `maxExpiredChildren` blocks re-creation after 90m; `firstSeenAt` anchors `startedAt` across restarts.
4. **Claude Code / Grok double-tracking & silent 16–30m subagents.** `child_stream` only activates when `meta.canonicalChildKey` is emitted (`agy-cli`); uniform 30m idle TTL protects silent Claude subagents; `SubagentStart.transcriptPath` (parent) is never stored as a child path.
5. **Initial post-restart `scanAll()` & truncation reset.** `hasCompletedInitialScan === false` suppresses liveness/backoff side effects on the full-history pass.
6. **Child usage on `stop` (`scanTask`).** `stop-token-scan-processor.ts` uses attributed deltas too, closing all three `TokenTracker` paths.
7. **CPU-only Linux host (`ENOENT`) & WSL2 unmappable NVML PIDs (`1` / `[N/A]`).** `ENOENT` maps to `gpuQueryStatus: 'absent'` → normal 2h non-GPU cap (never 12h!). WSL2 sentinel PID `1` or `[N/A]` maps to `'unmappable'` → 12h only when `hasNonServiceJob` is true, incrementing `gpuPidUnmappableTotal`. Transient timeout/error maps to `'unavailable'` → 12h only when `hasNonServiceJob` is true.
8. **Mixed GPU + non-GPU tree >8 jobs (`kookr-a8905a97`).** `hasGpuJob` is computed pre-truncation, so younger GPU training keeps its 12h cap.
9. **Multi-stage non-GPU pipeline past 2h.** Alerts human at 2h (`OS_JOB_ALERT_CAP_MS`); `#4237` reap holds use existing `10m` min age and `12h` cap (documented trade-off: a stage younger than 10m right when `silentForMs` crosses 2h is eligible for `hung_suspect_ttl` warning with 300s grace and parent `keep-alive` prompt).
10. **Hook pipeline broken while `backoffStep = 2`.** `paneChanged && unconditionalStaleThresholdMs` (`60s`) runs *before* scaled `stale_agent`, so `hook_disconnected` is never masked up to `120s`/`360s`.
11. **Direct tmux typing, Kookr nudges, transcript `USER_INPUT` bytes, replay `stop`s, and `hook_disconnected` FPs.** None bump or decay `backoffStep`; `user_prompt` / `input_received` disarm the active episode immediately.
12. **Operator FP on an abandoned task.** `snooze_false_positive` mutes UI alerts, but `maybeReapHungTask` checks `!isEvidencedWaitSuppressed`, so the 3h reaper still reclaims the slot.
13. **Boot import ordering.** `Watchdog.staleBackoffMultipliers` is a separate `Map` independent of `registerAgent`, so `startup-recovery.ts:461` restoring before `:469` never no-ops.
14. **Rollback after SQLite `backoff_state` writes.** Keeping `TASK_SQLITE_SCHEMA_VERSION = '1'` ensures older binaries ignore the table cleanly.

---

## Alternatives considered

1. **PTY "are you stale?" wake-up prompts.** *Rejected* — wastes tokens, pollutes context, interrupts clean parks, collides with open prompts/commands, fails during synchronous tools.
2. **Passive `PreToolUse`/`PostToolUse` `additionalContext` notice.** *Rejected (empirically dead)* — fires only after wake-up; `kookr-hook-writer.js:225-237` discards HTTP bodies; `agy-hook-bridge.mjs:178-181, 209-211` strips stdout.
3. **Voluntary self-declared `wait-lease` HTTP/CLI endpoint (alert-only, bounded ≤ `MAX_HUNG_SUSPECT_TTL_MS`).** *Deferred (not conflated with `keep-alive-policy.ts`).* Revisit 14 days post-Slice-4 if ≥5 `stale_agent` fires or operator FPs occur on intentional external waits with no local OS job and no subagent.
4. **`PreStaleProbeCoordinator` / `src/core/liveness-policy.ts`.** *Rejected* — unnecessary layers over existing async sweep, debounce, and `Monitor` ownership.
5. **Global timeout inflation or static `SUBAGENT_TTL_MS = 2h`.** *Rejected* — hides real hangs and delays orphan cleanup.
6. **`PreToolUse(schedule)` `expectedWakeAtMs` deadline derivation.** *Deferred* — unverified payload schema, `schedule(300)` + long `run_command` false alerts, `55m > 45m` regression.
7. **`ToolLatencyMetrics` per-tool `maxToolExecutionTimeMs`.** *Deferred (weak v2 candidate)* — unpersisted and multimodal (`ls` and `45m flock` share `run_command`).
8. **Off-by-default feature flags or pre-build A/B gates.** *Rejected* — every slice is revert-safe, non-destructive, zero extra spend, and zero new host service.

---

## Test Plan

### Unit & integration (Vitest, deterministic fake timers)
- `src/server/hook-ingestion.test.ts`: `replayedFromLedger: true` + `ts: Infinity` on `ok` rows only; offset-0 replay >5s later gives **0** re-dispatches, **0** new `diagnostic_only` rows, **0** duplicate-count bumps; non-`ok` rows remain unpinned; `:398` and `replayDeferred` pinned; `parseHookWrittenAtMs` rejects `0`, negatives, floats.
- `src/core/outstanding-subagents.test.ts`: 30m idle / 90m max; `maxExpiredChildren` blocks post-expiry hook recreation; `firstSeenAt` anchors restart `startedAt`; `recordActivity` is update-only & `stoppedAgents`-safe; `noSubordinateWork` clears `child_stream` only; `child_stream` TTL eviction does not latch `suppressedCompletionSignalIds`; `hasFresh` is pure.
- `src/core/token-tracker.test.ts`, `src/server/event-processors/stop-token-scan-processor.test.ts`, `src/server/lifecycle-timers.test.ts`: `hasCompletedInitialScan` suppresses boot & truncation deltas; `'foreign'` skipped, `'unknown'` → `'parent'`, safe role upgrade; all **3** scan paths (`scanGrowth`, `scanAll`, `scanTask`) isolate child usage past 90m; 3-phase sweep runs `Promise.allSettled` + single batched snapshotter within budget, passes snapshot into `maybeReapHungTask` (`src/server/lifecycle-timers.ts:871`), reaps `snooze_false_positive` at 3h while exempting `evidencedWait`, and aborts verdict/reap on `{ lastEventAt, lastTokenActivityAt, eventSeq }` change.
- `src/adapters/process-tree.test.ts` & `src/core/long-running-jobs.test.ts`: `ENOENT` → `'absent'` (2h cap), WSL2 sentinel PID `1` / `[N/A]` → `'unmappable'` (12h only when `hasNonServiceJob`, increments `gpuPidUnmappableTotal`), timeout → `'unavailable'` (12h only when `hasNonServiceJob`); `hasGpuJob` pre-truncation (>8 jobs); empty-`jobs` task preserves `'unavailable'`/`'unmappable'`; `silentForMs` matches `evaluateHungTaskReap`.
- `src/core/monitor.test.ts`, `src/core/watchdog.test.ts`, `src/core/hung-task-reaper.test.ts`: `(agentId, anomalyType)` auditor latch (incl. `purgeSystemicHookStallSiblings`), transition-only WS broadcast; existing `watchdog.ts` branch order kept (`toolInProgress` `:639` scaled, `hook_disconnected` `:673` unscaled, final frozen-pane `stale_agent` `:698` scaled); `effectiveStaleThresholdMs` single source; `isTaskHungSuspect` respects `evidencedWait`; `scanGrowth` / `input_received` / `user_prompt` / nudges / replay `stop`s / `hook_disconnected` FP never bump or decay `backoffStep`; 3 `noSubordinateWork` stops decay.
- `src/core/task-sqlite-store.test.ts`, `src/core/task-persistence.test.ts`, `src/server/task-state-save-scheduler.test.ts`, `src/server/startup-recovery.test.ts`: `backoffState` round-trips through `TaskStateSaveScheduler` + SQLite (`schemaVersion === '1'`) + JSON, survives `SnoozeSuppressionTracker.reset()`, hydrates `Watchdog.staleBackoffMultipliers` before `registerAgent`, filters terminal/deleted sessions on boot.

### Post-ship verification (not a pre-build gate)
- Restart prod after PR 1 and confirm `GET /api/queue` no longer emits `stale_agent` or phantom `Tool running` for `agy-cli` tasks parked on `Stop(fullyIdle: false)`, and `replayDedupPinnedSkips` > 0 with 0 new `diagnostic_only` rows on offset-0 replay.
- Track `/api/anomaly-stats`, `watchdogSweepMetrics` (`osJobTimeoutsTotal`, `unknownGpuFallbackTotal`, `gpuPidUnmappableTotal`, `lastToctouSkipsTotal`), and TTL sweep `evidencedWaitSuppressed` over 14 days against the `wait-lease` revisit trigger.

---

## Risks

1. **`os_job_running` masking a deadlocked non-GPU job.** Bounded at `2h` (`OS_JOB_ALERT_CAP_MS`), filtered through `isNonJobService` (#4243), never suppresses `hook_disconnected` or `permission_blocked`, and `ENOENT` maps to `'absent'` (not 12h).
2. **Stale `backoffStep` delaying a genuine hang.** Capped at `4×`, never scales `hook_disconnected` / `permission_blocked` / park grace, excludes `scanGrowth` / direct input / nudges / replay, disarms on operator rescue, decays after 3 non-parked stops.
3. **Sync `readProcessTable()` under heavy PID counts.** Measured `9–14 ms` (166 procs unloaded); invoked only when `staleCandidates.length > 0`, never on healthy ticks.
4. **Parent `Stop(fullyIdle: true, continuationActive !== true)` clearing a still-running child (<1.2% upper bound from `0/248`).** Next child hook recreates entry from `firstSeenAt` (unless already in `maxExpiredChildren`).
5. **Multi-stage non-GPU pipeline past 2h (stage <10m).** Documented explicitly; 300s `hungSuspectTtlReclaimGraceSeconds` warning + parent `keep-alive` prompt remains intact.

---

## Rollout

Four independently mergeable, default-on, revert-safe PRs in dependency order:

1. **PR 1 (Slice 1):** `parseHookWrittenAtMs` (`hook-events.ts`, `hook-parser.ts`, `agy-hook-decoder.ts`, `agy-cli-adapter.ts`) + `hook-ingestion.ts:913` (`replayedFromLedger: true`, `ts: Infinity` on `ok` rows only, fast-return after `if (existing)` at `:351` skipping `:353-434`).
2. **PR 2 (Slice 2):** Adapter-emitted hashed `EventMeta.canonicalChildKey` + `event-pipeline.ts` `recordChildEvent` + path-free `OutstandingSubagentTracker` (`maxExpiredChildren`, `firstSeenAt`, `noSubordinateWork`) + full attribution across `scanGrowth`, `scanAll`, **and `scanTask`** (`hasCompletedInitialScan`, skip `'foreign'`, `'unknown'` → `'parent'`) + split orphan/eviction counters.
3. **PR 3 (Slice 3):** Atomic `#4237` snapshotter update (`ok | absent | unmappable | unavailable`, `hasGpuJob`/`hasNonServiceJob` pre-truncation, empty-`jobs` preserved) + 3-phase sweep (`3_000 ms` + `Promise.allSettled` + `readGpuComputePids(1_500)`, reused in `maybeReapHungTask`, `lastEventAt/lastTokenActivityAt/eventSeq` TOCTOU) + `(agentId, anomalyType)` auditor latch + `isTaskHungSuspect` / `maybeReapHungTask` / `runReapWarningMaintenance` consistency + operability metrics & `createLogger` logs.
4. **PR 4 (Slice 4):** `Monitor`-owned `backoffSteps` (`0 | 1 | 2`, `TaskStateSaveScheduler` + `tasks.sqlite` `schemaVersion='1'` + `tasks.json` + `anomaly-handler.ts`) + `Watchdog.staleBackoffMultipliers` (independent of `registerAgent`, existing branch order kept with `:673` unscaled and `:639`/`:698` scaled) + strict tool-only autonomous bump & 3-`noSubordinateWork`-stop decay + `buildAgentState` hold/backoff surfacing.

---

## Critic feedback incorporated

### Round 1 (panel `N = 5`, plus empirical checkpoint)
- **Panel:** `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `socratic-challenger`.
- **Adversarial pair (`design-minimalist` vs `ambition-amplifier`):** Cut `PreStaleProbeCoordinator`/`pre_stale`, synthetic `subagent_start`/`subagent_stop`, `additionalContext` notice, `grok` decoding, and v1 `wait-lease`; adopted `writtenAtMs` across adapters, `TokenTracker` attribution, `isTaskHungSuspect` alignment, and persisted `backoffStep` (sided with `ambition-amplifier` on persistence given frequent prod restarts).
- **Empirical checkpoint (`design-experimenter`):** Found exact bug at `hook-ingestion.ts:913`, falsified `agy` child `Stop` close rule (`90.8%` end `continuationActive: true`), confirmed `kookr-hook-writer.js` discards HTTP body and `agy-hook-bridge.mjs` strips `PreToolUse`/`PostToolUse` stdout, benchmarked `/proc` (`9–14 ms`) and `nvidia-smi` (`70–103 ms`), verified `97.95%` autonomous `agy` park wakeups and `0/31,346` child gaps >15m.

### Round 2 (panel `N = 5`)
- **Panel:** `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `socratic-challenger`.
- **Key fixes incorporated into v3:** Fixed `:913` not to use `hydrated: true`, dropped `writtenAtMs` sort (`withLock` race), placed `parseHookWrittenAtMs` in `hook-events.ts`, attributed `scanAll()`, defined 3-phase sweep, split GPU-12h vs non-GPU-2h caps, gated `maybeReapHungTask` on `!isEvidencedWaitSuppressed`, targeted default `tasks.sqlite` separate from `SnoozeSuppressionTracker.reset()`, excluded direct tmux input / nudges, dropped `liveness-policy.ts`, `15s` cache, `schedule` deadlines, and `!paneChanged` token override.

### Round 3 (panel `N = 4`)
- **Panel:** `boundary-critic`, `failure-mode-analyst`, `operability-reviewer`, `delivery-pragmatist`.
- **Key fixes incorporated into v4:**
  - *PR 1 (`boundary-critic`, `failure-mode-analyst`, `delivery-pragmatist`):* Replaced bare `hydrated: false` with explicit `replayedFromLedger: true` fast-return before `:411-434` (actual zero `diagnostic_only` writes), pinned `ok` rows only, also pinned `:398` and `replayDeferred`.
  - *PR 2 (`boundary-critic`, `failure-mode-analyst`, `delivery-pragmatist`, `operability-reviewer`):* Moved hashed `canonicalChildKey` computation into `AgyCliAdapter` (keeping tracker path-free and avoiding private `SessionRuntimeIdentity` access); added `maxExpiredChildren` + `firstSeenAt` anchoring so 90m ceiling is non-bypassable; scoped `child_stream` to avoid Claude double-tracking; resolved `noSubordinateWork?: boolean` on `stop`; closed **3rd** `TokenTracker` path (`stop-token-scan-processor.ts` / `scanTask`); handled `'foreign'` (skip) & `'unknown'` (`'parent'`); added `hasCompletedInitialScan` against boot/truncation bogus deltas; excluded `child_stream` from `suppressedCompletionSignalIds`; split orphan + eviction counters (keeping aggregates).
  - *PR 3 (`all 4`):* Split `readGpuComputePids` `ENOENT` (`'absent'` → 2h) from timeout/error (`'unavailable'` → 12h only if `hasNonServiceJob`); updated `SessionJobSnapshotter` to preserve empty-`jobs` entries and updated all `#4237` callers atomically; budgeted Phase 1 (`3_000 ms`) + `Promise.allSettled` + `readGpuComputePids(1_500)` inside 5s interval; reused Phase-2 snapshot in `maybeReapHungTask`; defined `silentForMs` explicitly; widened Phase-3 TOCTOU guard to `{ lastEventAt, lastTokenActivityAt, eventSeq }`; cleared `reapWarningCoordinator` on `isEvidencedWaitSuppressed`; keyed `activeSuppressionReason` by `(agentId, anomalyType)` (incl. `purgeSystemicHookStallSiblings`); transition-only WS broadcast; added `WatchdogProbeKind` `'os_job'` + metrics, `evidencedWaitSuppressed` sweep gauge, `buildAgentState` hold/backoff fields, `getRetentionMetrics()`, `createLogger` transition logs, and accurate `FindingEvidenceAuditor` `source`/`notes`.
  - *PR 4 (`all 4`):* Added `src/server/task-state-save-scheduler.ts` (narrow `exportBackoffState` port), `task-persistence.ts` `hasWork`, `anomaly-handler.ts`, and `TASK_SQLITE_SCHEMA_VERSION = '1'` full-replace persistence; made `Watchdog.staleBackoffMultipliers` independent of `registerAgent` (fixes boot-order silent no-op); checked `hook_disconnected` *before* scaled `stale_agent`; exposed `watchdog.effectiveStaleThresholdMs(agentId)`; excluded `scanGrowth`/`scanAll`/`scanTask` and `meta.origin === 'replay'` from backoff bumps/decay; disarmed episode on `user_prompt`/`input_received`; decayed on 3 `noSubordinateWork` stops.
- **Intent preservation check:** All core operator goals remain built default-on (restart-safe park & replay dedup, path-free activity-refreshed subagent leases, zero-token OS-job suppression before bothering the user, persisted bounded 2× backoff). Voluntary alert-only `wait-lease` remains deferred with an explicit 14-day quantitative revisit trigger (`≥5` residual external-wait FPs).
- **Invocation log:**
  - `ambition-amplifier 2026-12-29 (R1): novel finding`
  - `ambition-amplifier 2026-12-29 (R2): novel finding`
  - *(R3: skipped per skill — `design-minimalist` did not run in R3 and no new deferred items were added.)*
  - `consensus-attacker 2026-12-29: consensus-attack — WSL2 nvidia-smi PID-1 false negative` (verified live on RTX 3090: `78 %` util, `23,265 MiB` VRAM running PID `854128` while `nvidia-smi --query-compute-apps` exited `0` emitting `1, /infinity_v3, [N/A]` and `pmon` printed `-`; added `'unmappable'` status + `gpuPidUnmappableTotal` counter so WSL2 never silently disables the 12h GPU hold or `#4237` overrides).
- **Meta-analysis readiness:** Append-only critic trace recorded at `docs/rfc/meta/rfc-adaptive-stale-suppression.critic-trace.jsonl` conforming to `docs/schemas/critic-trace.v1.json` (14 panel invocations across 3 rounds + 1 convergence consensus attack + substantive findings with SHA-256 excerpt hashes).
