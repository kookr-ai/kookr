# Evidence Pack: Adaptive Stale Detection & Subagent-Aware Liveness

**Base commit (`origin/main`):** `96f964ceafc781e6e458e0f7c48e761f2ae63858`
**Initial capture:** `2026-12-29T12:45Z–12:49Z` (live `http://localhost:4800/`, restarted `2026-12-29T12:39:58.531Z`)
**Updated after Round-1 Empirical Checkpoint (`design-experimenter`):** `2026-12-29T12:58Z`

> Every item below is **evidence to check — NOT settled fact**. Critics should re-read cited sources when a claim is load-bearing.

---

## 1. Pipeline Map (verified line numbers at `96f964cea`)

| Stage | Module (repo-relative) | Responsibility & key behavior |
|---|---|---|
| Hook writer (all adapters) | `bin/kookr-hook-writer.js:189-199, 225-237` | `stampPayload` stamps `kookr_hook_written_at_ms` on every JSON payload across `claude-code`, `codex-cli`, `opencode`, `opencode-container`, `grok-build`, and `agy-cli`. `postHttp` awaits `fetch(...)` and **discards the response body** (prints nothing to stdout). |
| Hook ingestion & replay | `src/server/hook-ingestion.ts:263, 346-434, 816-921, 1231-1254` | `dedupTtlMs = 5000`. **`hydrateFromLedger(..., { replayLiveState: true })` pins hydrated rows at `:851` with `ts: Number.POSITIVE_INFINITY, hydrated: true`, then overwrites them at `:913` with `{ ts: this.now(), result, firstSource }` (dropping `hydrated: true`!).** When `hookWatcher.watch(..., replayExisting: true)` runs seconds later, oldest rows (>5s) evict and re-dispatch while newer rows (including `Stop`) hit `!existing.hydrated` and drop as `diagnostic_only` duplicates. |
| Claude Code hook decode | `src/core/hook-parser.ts:227-241, 304-322` | Parses `SubagentStart`/`SubagentStop` and `Stop` (`background_tasks`, `session_crons`, `writtenAtMs` via `Number.isSafeInteger` — missing `> 0` check). |
| Antigravity CLI (`agy`) hook decode | `src/adapters/agy-hook-decoder.ts:131-244` | Maps `Stop(fullyIdle === false)` → `activeBackgroundTaskCount: 1`. **Does NOT extract `writtenAtMs` or `continuationActive`.** |
| Antigravity hook bridge | `plugin/hooks/agy-hook-bridge.mjs:164-212` | Translates `hookSpecific.additionalContext` **only on `SessionStart`**. Explicitly returns empty stdout on `PreToolUse` (`:178-181`, `{}` risks deny) and `PostToolUse` (`:209-211`). |
| Grok Build hook decode | `src/adapters/grok-hook-decoder.ts:254-269, 359-378` | Decodes `subagent_start`/`subagent_stop`. `case 'stop'` omits `writtenAtMs` and background fields. (0 of 2,413 local hook files are Grok.) |
| Antigravity CLI adapter | `src/adapters/agy-cli-adapter.ts:794, 849, 1039, 1121-1129` | `updateParentage` (`:1039`, called `:794`) tags `conversationId !== rootConversationId` as `parentage: 'child'` and persists `childSessionIds`. `extractHookWrittenAtMs` (`:1121`, called `:849`) uses `Number.isFinite` and only enriches replay `lastMessage`. |
| Event pipeline | `src/server/event-pipeline.ts:574-682` | Feeds `tokenAccountingProcessor.process` first (including child events), then returns early at `:587` when `meta.parentage === 'child' || meta.parentage === 'foreign'`. Tracks operator prompts via `isOperatorDeliverySource` (`:620-630`). Replays call `watchdog.recordEvents(..., { updateLastEventAt: false })` (`:679`). |
| Token / transcript growth | `src/core/token-tracker.ts:362-370, 527-630`, `src/server/lifecycle-timers.ts:1446-1481`, `src/server/event-processors/token-accounting-processor.ts:153-199`, `src/server/boot-transcript-registration.ts:55-61` | Registers parent + child transcripts (`agy` persisted `childSessionIds`; Claude guessed via `deriveSubagentTranscriptPath` since `SubagentStart.transcriptPath` is the parent's path). `scanGrowth()` returns `{ taskId, bytesGained }` with no `path` or parent/child role; every byte delta calls `watchdog.recordTokenActivity` on **all** non-terminal sessions of the task. `scanOneNow` advances `byteOffset` before JSON parsing and holds `parseByteOffset` on partial lines (`:599-610`). |
| Subagent tracker | `src/core/outstanding-subagents.ts:10-171` | `SUBAGENT_TTL_MS = 30 * 60 * 1000` measured from **`SubagentStart` (using `Date.now()`, never `writtenAtMs`)**. `updateFromEvent` clears on `stop` only when **`activeBackgroundTaskCount === 0 && activeSessionCronCount === 0`** (`:77-80`). `SUBAGENT_SUPPRESSIBLE_TYPES = { needs_input, stale_agent, hook_disconnected }`. |
| Background-park predicate | `src/core/background-parked.ts:28-79` | `isBackgroundParked(stop)` checks `(activeBackgroundTaskCount ?? 0) > 0 || (activeSessionCronCount ?? 0) > 0`. `isSilentBackgroundPark` excludes turns ending in `?`. |
| Turn-state overlays | `src/core/turn-state.ts:12-14, 92-96` | `isTrailingStateOverlay` contains only `notification` and `subagent_stop` — **NOT `subagent_start`**. |
| Heartbeat watchdog | `src/core/watchdog.ts:46-70, 206-214, 317-462, 540-710` | Defaults: `tickIntervalMs: 5_000`, `staleThresholdMs: 30_000`, `unconditionalStaleThresholdMs: 60_000`, `maxToolExecutionTimeMs: 600_000` (10m), `gracePeriodMs: 10_000`, `tokenActivityThresholdMs: 60_000`, `mcpStartupGracePeriodMs: 120_000`, `backgroundParkGracePeriodMs: 2_700_000` (45m, docstring warns to keep under deployed TTL / `MAX_HUNG_SUSPECT_TTL_MS = 60m`). `tick()` checks `isBackgroundParked()` (`:619`), `toolInProgress` (`:639`), `input_prompt` (`:655`), `paneChanged` (`:668`), `lastTokenActivityAt` (`:689`), `stale_agent` (`:698`). `recordEvents` clears `backgroundParkedAt` on any event except `notification`/`subagent_stop` (`:405`). Already maintains `toolLatencyMetrics` (`:206-214`). |
| Monitor & auditor | `src/core/monitor.ts:193-201, 220, 412-531`, `src/core/finding-evidence-audit.ts:24, 35-41, 101-182, 300-308` | `WATCHDOG_DEBOUNCE_MIN_STREAK = 2` (~10s). Gate order: `suppressIfSubagentsRunning` → `eventAnomaly` → `suppressionTracker` → `bumpWatchdogStreak` → `systemicHookStall`. `FindingEvidenceAuditor` keeps `maxRecords: 200`, `maxObservationsPerRecord: 8`. Alternating `observe(rawAnomaly)` + `observe(null, { suppressionReason })` mints a **new record every tick**, evicting the 200-record ring in ~17 min for one suppressed agent. |
| False-positive / snooze suppression | `src/core/snooze-suppression.ts:11-94` | `recordFalsePositive` suppresses `stale_agent`/`hook_disconnected` immediately until `reset()`, persisted by default in SQLite (`suppression_state`, `src/core/task-sqlite-store.ts:296-298`) and also in `tasks.json`. |
| Capacity / `hungSuspect` / reapers | `src/core/hung-task-reaper.ts:199-219`, `src/server/task-attention-signals.ts:75-112`, `src/core/hung-suspect-ttl.ts:51-61`, `src/server/lifecycle-timers.ts:871, 1572, 1729` | `isTaskHungSuspect` ignores `AttentionQueue` whenever `!backgroundParked && !toolInProgress` and flags after `unconditionalStaleThresholdMs` (60s). `DEFAULT_HUNG_SUSPECT_TTL_MS = 25m`, `MAX_HUNG_SUSPECT_TTL_MS = 60m`. `maybeReapHungTask` (`:871`, called `:1729`) gates directly on raw `verdict.status === 'stale_agent'`, bypassing `Monitor`. |
| OS jobs & keep-alive | `src/core/long-running-jobs.ts:55-86, 221-285`, `src/adapters/process-tree.ts:195-208`, `src/server/session-job-snapshot.ts:41-85`, `src/core/keep-alive-policy.ts:1-110` | `createSessionJobSnapshotter` batches `/proc` + single `nvidia-smi` call over `tasks: readonly Task[]`. `readGpuComputePids` defaults to `NVIDIA_SMI_TIMEOUT_MS = 5_000` (`:195`) with `--format=csv,noheader` (`:208`). `flock` is NOT in `NON_JOB_COMMS`/`SERVICE_COMMS`; `sleep` IS in `NON_JOB_COMMS`. `keep-alive-policy.ts` refuses self-keep-alive (403). |
| Settings | `src/core/settings-store.ts:55, 520, 555-556` | `watchdogStaleThresholdSec: 30` (15–90s); `hungSuspectTtlMinutes: 25` (max 60); `hungSuspectTtlReclaimGraceSeconds: 300`; `longRunningJobReclaimCapHours: 12` (1–48). |

---

## 2. Live Production Snapshot (`http://localhost:4800/`, `2026-12-29T12:45Z–12:58Z`)

- Server build: `96f964ceafc781e6e458e0f7c48e761f2ae63858`, started `2026-12-29T12:39:58.531Z`, ready `12:40:20.253Z`.
- Active tasks at initial capture: 6 `inProgress`, all `agy-cli`. Immediately post-restart: `hungSuspect: 2`, `activeFindingDepth: 2`, then 3 queued `stale_agent` plus 1 transient resolved finding:

| Task / Session | Pre-restart `Stop` (UTC, `fullyIdle: false`) | Actual activity (verified in `/proc` / hooks) | Flagged at (UTC) | Explanation | Replay result (`hook-ingestion.ts:913` bug) |
|---|---|---|---|---|---|
| `0fc8475a` / `kookr-135a7ced` | `12:13:12.874` | Live `flock /home/jean/.cache/swe-compose-gpu.lock` (`age=2510s`, `rel_root=2050s`) | `12:40:18.690` (20s post-restart) | `Tool running for 27–41 min` | Re-dispatched 38 oldest rows (4 unmatched `PreToolUse`); dropped rows 51..619 incl. `Stop` as `diagnostic_only`. |
| `f6e33e64` / `kookr-a8905a97` | `12:22:04.492` | Live `flock` → `c14_train_and_eval.sh train_s50_s51` → `train_via_mirror.py` + 16 `torch._inductor` workers (`age=4759s`, `rel_root=1353s`) + `schedule(2700)` | `12:41:08.329` (70s post-restart) | `No activity for 19–32 min` | All 150 replayed rows hit unexpired cache (`post_pa=0`, `unmatched=0`); `writtenAtMs` missing wiped park. |
| `9eb741f7` / `kookr-d168cc04` | `12:35:48.802` | Background `run_command`; completed by `12:58Z` | `12:45:58.365` (`10m10s` post-`Stop`) | `Tool running for 10–12 min` | Re-dispatched 111 oldest rows (5 unmatched `PreToolUse`); dropped all 11 `Stop`s as `diagnostic_only`. |
| `36f416f5` / `kookr-b6040abb` | `12:38:14.708` | `schedule(300)` monitoring child `9eb741f7`; woke `12:43:11.243`; completed by `12:58Z` | `12:40:23.386` (25s post-restart) | `No activity for 2 min` | 2 replayed rows both `diagnostic_only`; `writtenAtMs` missing wiped park. |

*(Raw hook files for all 4 sessions had `0` unmatched parent `PreToolUse`s when cleared on `Stop`, and non-monotonic timestamps never involved `Stop`. All 4 carried `kookr_hook_written_at_ms` on 100% of lines.)*

---

## 3. Cumulative Server Telemetry (`GET /api/anomaly-stats`)

| Metric | `stale_agent` | `hook_disconnected` | `needs_input` |
|---|---:|---:|---:|
| `checks` | 8,141,683 | 102,014 | 5,696,263 |
| `fires` | **2,541** | 606 | 39,346 |
| `falsePositives` (explicit operator flags) | 3 | 3 | 2 |
| `suppressed.subagent_running` | **180,388** | 11,370 | 15,879 |
| `suppressed.snooze_false_positive` | **8,658** | 193 | 0 |
| `suppressed.systemic_hook_stall` | 0 | 17,797 | 0 |

Subagent counters (from `claude-code` / `grok-build` only — `agy-cli` emits zero `subagent_start`/`subagent_stop` today):
- `subagentOrphans`: **3,304** (across `1,160` sessions)
- `subagentTtlEvictions`: **2,600**

---

## 4. Empirical Hook-Log & Host Probes (`~/.kookr/hooks/`, 2026-12-29)

- **All 2,413 hook files on disk:** `1,236` Claude (`snake:SessionStart:w=True`), `1,114` `agy` (`camel:SessionStart:w=True`), **`0` Grok** (`lowercase hookEventName`).
- **200 most recent files** (`199 agy`, `1 claude`, `0 grok`):
  - `kookr_hook_written_at_ms` present on `agy`: **`95,822 / 95,822 (100.0%)`**.
  - **`agy` `Stop(fullyIdle: false)` wakeup breakdown** (`n = 2,488`):
    - `1,420 (57.07%)` `PostToolUse(run_command)`
    - `412 (16.56%)` `PreInvocation(inv=0, ui_changed=False, has_steps=True)` (subagent/background wakeup)
    - `248 (9.97%)` `PostToolUse(schedule)`
    - `~357 (14.35%)` `PreInvocation(inv>=1, ui_changed=False, has_steps=True)`
    - `51 (2.05%)` `PreInvocation(inv=0, ui_changed=True, has_steps=True)` (real new user input)
    - `→ 97.95%` autonomous background/subagent wakeups.
    - Wake duration (`n = 2,469` from initial 200-file scan): p50 = `28.7s`, p90 = `270.4s`, p95 = `451.4s`, p99 = `1,079.6s` (`18.0m`), max = `3,660.0s` (`61.0m`); `>30m`: 10, `>45m`: 2.
  - **`schedule(...)` → next parent `Stop(fullyIdle, continuationActive)`:** `(False, False): 266`, `(False, True): 17`, `(True, False): 3` (`99.0%` `fullyIdle: false`).
  - **`agy` child conversations (`n = 252`, `31,346` internal silence gaps):**
    - Internal silence gaps: p50 = `0.20s`, p90 = `4.83s`, p95 = `9.23s`, p99 = `24.90s`, **max = `10.10m` (`605.96s`)**; `>5m`: 5, `>10m`: 1, **`>15m`: 0**, `>30m`: 0.
    - Child spans (initial scan, `n = 246`): p50 = `3.5m`, p95 = `7.3m`, p99 = `22.1m`, max = `24.1m`; `>30m`: 0.
    - Parent silence ≥60s with child hooks firing inside gap: `n = 70`, p50 = `103.7s`, max = `6.0m` (`359.8s`).
  - **`agy` child `Stop` sequences (`n = 252`, `251` with `Stop`):**
    - Final `Stop`: **`228 (90.8%)` `(fullyIdle: True, continuationActive: True)`**, only `23 (9.2%)` `(True, False)`, `1` no `Stop`.
    - **`235 / 252 (93.3%)`** emitted hooks *after* a `Stop(fullyIdle: True, continuationActive: False)` (typical 50-file sequence: `47 / 103` literally `[(True, False), PreInvocation, (True, True)]`).
    - **Parent `Stop(fullyIdle: True)` while a child later emitted hooks:** **`0 / 248`**.
- **OS-job probe latency & WSL2 `nvidia-smi` PID-mapping defect (verified by consensus-attack probe):**
  - `readProcessTable` (166 procs, Python equiv): `8.84–14.07 ms`.
  - `nvidia-smi --query-compute-apps=pid --format=csv,noheader`: `83.89–103.43 ms` (`rc=0`). With `,nounits`: `69.89–78.33 ms`.
  - **Live RTX 3090 probe while `train_via_mirror.py` (PID `854128`, `--device cuda`, `c14_mag0_s51`) was actively running:**
    - `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader` → `NVIDIA GeForce RTX 3090, 78 %, 23265 MiB, 24576 MiB`
    - `nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader` → `1, /infinity_v3, [N/A]` (`rc=0`!)
    - `nvidia-smi pmon -c 1` → `0  -  -  -  -  -  -  -  -  -`
  - **Consequence (correcting earlier "harmless" note):** PID `1` does not cause a false positive in `selectSessionJobs` (it is an ancestor of `rootPid`), **but it guarantees a permanent false negative (`holdsGpu === false` on every real GPU job) while exiting `0`!** Any `rc=0` handler that admits PID `1` silently reports `gpuQueryStatus === 'ok'`, disables the `unknown_gpu` fallback, and drops active CUDA training jobs (and `#4237` GPU overrides) to non-GPU handling.

---

## 5. Remaining Open / Untested Items

- Why `kookr-a8905a97` alerted at `70s` post-restart (vs `20s` for `kookr-135a7ced` / `25s` for `kookr-b6040abb`); `server.log` has no watchdog detail lines for `12:40–12:41Z`.
- Why `resolveReplayOffset` (`src/server/hook-watcher.ts:356`) returned `0` for `kookr-135a7ced` and `kookr-d168cc04`.
- Live `grok-build` `stop` payload fields (`0` Grok files on disk).
- Exact root cause of the historical `3,304` `subagentOrphans` / `2,600` `subagentTtlEvictions` on Claude Code / Grok Build.
- `macOS` `/proc`-less behavior (cannot test on Linux; degrades to empty job list).
