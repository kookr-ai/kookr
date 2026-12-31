# API Reference

Kookr exposes local HTTP and WebSocket endpoints from the Hono server. In development the backend defaults to port `4801`; production-style runs default to `4800`.

## Health And Build

When the Phase-2 umbrella-chain backstop is wired, `GET /api/health` includes an
`umbrellaChains` block with its mode, tick/error counters, staleness threshold,
unstick procedure, and per-chain status/review fields.

The `pipelineStarvation.inventByPriorityClass` health block is a process-scoped
24-hour queue-feeder rollup refreshed at boot and every 60 seconds. Health never
opens or splits the decisions ledger: it reads the last in-memory publication,
including `generatedAt`, `ageMs`, and `lastRefreshError`, while a failed refresh
preserves the last successful counts (issue #2912).

The nullable `resourceWatchdog.oomKillBaseline` health object reports
`{ total, sampledAt, ageMs, source }`. `source` is `persisted_state` until the
current process observes a readable counter and `runtime_sample` afterward.
`ageMs` is the elapsed age in milliseconds, or `null` when the saved timestamp
cannot be parsed. This is a cached projection and never reads `/proc` or disk
on the health request path (issue #2911).

`resourceWatchdog.persistence` reports cached state-write health as
`{ status, reservationDurable, consecutiveFailures, lastAttemptAt,
lastSuccessAt, lastFailureAt, lastError }`. `status` is `unknown` before the
process attempts a write, `ok` after the latest successful write, and `error`
after the latest failure. `lastError` is capped at 500 characters. A
`spawn_persist_failed` last decision means the watchdog kept its in-memory
throttle reservation but refused to launch because that reservation was not
durable (issue #2902). The health request performs no state-store I/O.

`resourceWatchdog.lastSyncReclaim` is a cached projection of the last
reclaim-before-spawn attempt (issue #3247): `{ at, ran,
spawnSkippedBecausePressureCleared }` or `null` until a dtach-soft-bound,
orphan-ceiling, or process-ceiling spawn decision reached the spawn path.
`ran` is true only when at least one existing reaper hook was invoked.
When `spawnSkippedBecausePressureCleared` is true, the investigation was
not launched because that bounded reclaim pass dropped the host back under
threshold. The health request performs no reaper I/O.

The path-free `dataDirectory` block reports cached byte capacity as
`{ status, diskFreeBytes, diskTotalBytes, diskFreePercent, sampledAt }`.
`status` is `known` only when all three byte-capacity values are available;
otherwise it is `unknown`, unavailable values are `null`, and `sampledAt` is
the retained resource-sampler timestamp (or `null` before the first sample).
Health reads this in-memory sample once and never calls `statfs`. The first
last-good truncation tier retains the block for offline ops digests, while its
fluctuating values do not force extra mirror writes (issue #2896).

The always-present `resourceStatus` block projects the SAME latest resource
sample the dashboard receives over WebSocket onto the HTTP probe, so a remote
health check gets the gauges without opening a WebSocket (issue #2791). It is
`{ status, sampledAt, ageMs, sampleGapMs, timerDriftMs, host: { cpuUsagePercent,
memoryUsedPercent, memoryFreeBytes, memoryTotalBytes, dataDirectory: {
diskFreeBytes, diskTotalBytes, diskFreePercent, diskFreeInodes, diskTotalInodes }
}, server: { eventLoopDelayP95Ms, processRssBytes, processHeapUsedBytes,
processHeapTotalBytes }, unavailable } }`. `status` is `known` once a sample
exists and `unknown` before the first tick (all gauges `null`). `ageMs` is the
sample-freshness field — how stale the gauges are relative to the health
assembly (clamped at `0`, `null` when the sample carries no parseable
timestamp). This reuses the single already-fetched sample — no re-sample, no
`statfs`/`/proc` walk on the health path — and is kept path-free like
`dataDirectory` above: the data-directory `path` is never exposed on
operator-visible health. `unavailable` is the sampler's fixed enum of
degraded-field reasons, never unbounded history.

When `kookrDir` is wired, the path-free `auditLogSizes` block reports the
on-disk size of the two audit logs that no maintenance-prune sweep reaches —
so remaining growth is visible before it can fill the disk (issue #3158). It
is `{ commandAudit: { activeBytes, archiveCount, archiveBytes },
collaborationAudit: { activeBytes } }`: `commandAudit` covers the
command-journal active `audit.jsonl` plus its rotated `audit.*.jsonl` archives,
and `collaborationAudit` the active `collaboration-audit.jsonl` (size-rotated
at 16 MiB with 2 retained `.N` generations, issue #3252; this gauge is the
bounded active file, not those generations). `activeBytes` is `null` when a
file is absent. The gauge uses `stat` plus one bounded, single-level
directory listing — it never reads file contents and never exposes a file path.
It is a bounded health-component read: omitted when `kookrDir` is unwired or the
read exceeds its component budget, and it does not delete or rotate anything.

When post-recovery queue fill is wired, `GET /api/health` includes the optional
`postRecoveryQueueFill` block. It reports the last process-local evaluation's
lifecycle `state`, `evaluatedAt`/`ageMs` freshness, stable path-free reasons,
and at most `resultLimit` latest-evaluation repository rows. The block is an
in-memory informational projection: it is omitted when unwired and never
changes top-level health or readiness. See the unattended-recovery runbook for
reason-specific troubleshooting (issue #2895).

When the Anthropic quota adapter is wired, `GET /api/health` includes a
`quotaPoller` block `{ state, lastError, currentIntervalMs, consecutiveFailures }`
so `auth_failed`, `backoff`, and `disabled` are distinguishable from `healthy`
(issue #3312). `state` is `idle` | `polling` | `healthy` | `backoff` |
`auth_failed` | `disabled`. Utilization still comes from the last successful
snapshot (`orchestrationPause.defaultAgentQuota`); this block is the poller's
own liveness. `lastError` is secret-free (no access tokens or credential
paths) and capped at 500 characters. Omitted when the adapter is not wired.
Cheap in-memory read; never polls Anthropic on this path.

When the post-resume refill actuator is wired, `GET /api/health` includes the
optional `postResumeRefill` block (issue #2797). It reports the last paused→live
transition's evaluation: lifecycle `state` (`not_started`/`evaluated`),
`outcome` (`refilled` / `intentional_idle` / `refill_blocked` / `skipped`), a
stable path-free `reason`, `transitionId`, `evaluatedAt`/`ageMs` freshness,
`wouldLaunchCount`, and at most `resultLimit` launched-leaf rows
(`{ url, taskId }`). The block is an in-memory informational projection: it is
omitted when unwired and never changes top-level health or readiness. It lets a
capacity report separate pause-expected silence (`intentional_idle`) from a
post-resume refill failure (`refill_blocked`).

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Server status, agent count, build info, launch dependency degradation, capacity ledger, a stale-while-revalidate 24h `lessonYield` snapshot when `kookrDir` is set (issues #1538, #1553), and the first-class `ciBlindDebt` / `ci_blind_debt` metric (blind-merge count + retro-verify queue depth; issue #1703). The assembled JSON body is cached for 1s (`HEALTH_BODY_CACHE_MS`) and shared with any in-flight rebuild so concurrent probes do not restampede `viewTasks()` — gauges can be up to 1s stale (issue #2429). `/api/ready` is not cached. The debt block is a cheap JSONL read of the retro-verify spool — soft-omitted if the spool is unreadable. Also a `sessionReaper` block (issues #1720 / #2081): `enabled`, `lastSweepAt`/`lastStaleAttacherSweepAt`, `lastOrphanCount`/`lastTerminalLeakCount`, cumulative `totalSessionsReaped`/`totalStaleAttachersReaped`, a cumulative `killSessionFailedTotal` with `lastKillFailureAt`/`lastKillFailureSessionId` (issue #3155: a session that resists `killSession` is re-selected and re-fails every sweep — this surfaces that leaked-pty precursor instead of it hiding behind a flat `totalSessionsReaped`), plus `effectiveOrphanAgeMs` (null until first sweep) and `underPressure` reflecting the last sweep's pressure-adaptive orphan age — a cheap in-memory read of the last boot/periodic sweep's own counters, never a fresh scan on this request path (issue #1553 lesson). `terminalBackend` also reports `launchAbandonedRecoveredCount` / `launchAbandonedRecoveryFailureCount` (issue #2762): prior-process launch-abandoned dtach masters reaped — or failed to reap — during this boot's exact manifest/task handoff. Informational; a recovered count does not degrade `terminalBackend.status`. Distinct from `sessionReaper` and `hostStaleDtachReaper`. Also a `hostStaleDtachReaper` block (issues #2356, #2384, #3314) when wired: `enabled`, `dryRun`, `softBound`, `maxReapsPerSweep`, `lastSweepAt`, `lastDtachCount`, `lastUnderPressure`, `lastHostStaleDtachReaped`, `totalHostStaleDtachReaped`, `lastReapedAlways`, `lastReapedUnderPressure`, last-sweep skip counters (`skippedLiveAttached`, `skippedUnderBound`, `skippedRateLimited`, `skippedSocketPresent`, `lastEligibleCount`), and a cumulative `killFailedTotal` with `lastKillFailureAt`/`lastKillFailurePid` (issue #3314: a missing-socket-aged master that resists SIGKILL is re-selected and re-fails every sweep — this surfaces that miss instead of it hiding behind a flat `totalHostStaleDtachReaped`; never a pid list) — same cheap in-memory convention; never a `/proc` scan on the health path. When wired, `finishedAwaitingAckTtlReclaim` / `hungSuspectTtlReclaim` project process-lifetime reclaim + skip-reason counters (issues #1884/#2070/#2084, #1935/#2045) as cheap in-memory reads — never a fresh reclaim scan on this path. `hungSuspectTtlReclaim` also carries a bounded sweep-failure signal (`sweepFailuresTotal`, plus a sanitized `lastFailureCategory` — the error class name, never raw text — and `lastFailureAtMs`, both null after a later successful pass; issue #2897) so a TTL-reaper fault that a local liveness-tick boundary now contains — leaving the later provider-pause, cleanup, and promotion legs to still run — is observable, and a failed pass is never mistaken for a successful zero-reclaim; the same signal is exported as the `kookr_hung_suspect_ttl_sweep_failures_total` counter and `kookr_hung_suspect_ttl_sweep_last_failure_timestamp_seconds` gauge. The `capacity` ledger's `finishedAwaitingAckByCause` sub-tally classifies WHY each finishedAwaitingAck task's ack lags — `awaiting_poll` (normal poll/sweep cadence), `ack_sweep_backlog` (auto-close sweep behind), `manual_review_gate` (ask-first, by design), `auto_close_disabled` (config gap) — so the chronic FAA churn can be attacked at its dominant cause rather than with another downstream mitigation (issue #2142); counts sum to `byClass.finishedAwaitingAck` and are also exported as the `kookr_capacity_finished_awaiting_ack_by_cause` Prometheus gauge. The `capacity` ledger also carries `utilizationPct` (nominal `active / maxActiveTasks`) alongside `effectiveUtilizationPct` (productive `effectiveWorking / maxActiveTasks`), and a sibling `capacityThroughputVerdict` block (`{ verdict: "healthy_throughput" | "idle_capacity", effectiveUtilizationPct, utilizationPct, effectiveWorking, phantomActive, active, maxActiveTasks, idleEffectiveSlots }`) keys the verdict on EFFECTIVE occupancy so a nominally-full fleet held open by phantom (`hungSuspect` + `finishedAwaitingAck`) slots reads `idle_capacity`, not "93.8% healthy" (issue #2169). When the hourly prod smoke tick is enabled (issue #1593 / #2031), a `prodSmokeTick` block projects `status` (`ok`/`alert`/`unknown`), `consecutiveFailures`, `failingChecks`, and optional `generatedAt`/`firstFailedAt` from the durable `prod-smoke-tick-alert.json` artifact only — never re-runs smoke checks on this path; the block is omitted when the tick is disabled. On Linux it also exposes a `staleProcesses` gauge (relay-server + dtach process counts and RSS; issue #1723), served stale-while-revalidate off a background `/proc` scan so the health hot path never blocks, plus a first-class `relayOrphanFinding` block (`{ code: "relay_orphan_accumulation", count, bound, rssBytes }`) when the relay-server orphan count exceeds `KOOKR_RELAY_ORPHAN_ALERT_BOUND` (default 5; issue #1885) so sentinel/reflection can cite a stable code rather than a raw count. The `resourceWatchdog` block (issue #1724) includes `pressureWhileDisabled` + `pressureWhileDisabledReason` (issue #2039): true when the actuator is off and cached `staleProcesses.dtach.count` meets the soft bound (default 20) — visibility only, never auto-enables. Also a `hookReplayCheckpoints` block (`{ sessionCount, fileBytes }` or `null` when disabled; issue #2281): in-memory session count from the hook-watcher checkpoint envelope plus `stat().size` for on-disk bytes — never a full JSON parse of the multi-MB checkpoint store on this path. Also a `startupRecovery` block (issues #2351, #3316): compact deferred crash-recovery counts `{ relaunched, skipped, failed, crashLoopSkips, unverified, repaired, generatedAt }` once recovery has completed (summary present or readiness `readyAt`); omitted before then. Counts only — full relaunched/skipped/failed entry lists and post-restart finding lists stay on `GET /api/startup-summary`. `unverified` / `repaired` are post-restart transport-verification counts (zeros when that phase had nothing to report). Cheap in-memory projection of the retained recovery result; never re-runs recovery on this path. Also a `boot` block (issue #2790): the previous process's exit classification `{ status, reason, previousStartedAt, previousShutdownAt, previousSignal, dirtyStreak }` where `status` is `clean` (the prior process wrote a graceful-shutdown marker), `dirty` (the prior marker was still `running` — a crash/OOM/SIGKILL), or `unknown` (first boot, or a wiped/corrupt marker), and `reason` is `clean_shutdown` / `unclean_exit` / `no_prior_marker` / `marker_unreadable`. `dirtyStreak` (issue #3077) is the count of consecutive dirty boots in an unbroken run: it increments on each dirty boot, resets to `0` on a clean boot, and self-heals to `0` when the marker is missing/corrupt — so a value climbing past `1` marks a whole-process crash loop, not a single restart after a blip. Classified once at boot from the persisted `<kookrDir>/boot-marker.json` marker BEFORE startup recovery runs, so it reflects the state at bind time; the graceful SIGTERM/SIGINT path flips the marker to `clean` so the next boot reads a clean restart. Deterministic, bounded, secret-free (timestamps + signal name only); kept in the last-good mirror so an offline digest can still say whether the previous exit was clean. Omitted when the classification is not wired (tests / partial harnesses). Always includes a `lucyOperator` block (R8-F10) saying whether Lucy's language model is answering: `{ configured, provider, model, lastSuccessAt, lastFailureAt, lastFailure, breakerOpen }`. `configured` is true when her conversation is switched on and has an OpenRouter key; `model` is the OpenRouter model id (null when not configured); `lastFailure` is one sentence built only from the provider's name and the status (never the provider's error text); `breakerOpen` is true while the circuit breaker refuses her model calls for a minute after two failures in a row. In-memory since the server started, ISO-8601 times or null; see [lucy-operator](./lucy-operator.md#when-her-model-does-not-answer). Always includes a slim `helperLlm` block (`{ paused: [{ provider, model, category, pausedUntil }], stormsSuppressed }`) from the in-memory helper-LLM auth-pause map (issue #2641): one row per paused provider, `pausedUntil` as ISO-8601, no API keys or raw error bodies. `stormsSuppressed` is the lifetime count of provider attempts refused by the process-wide attempt budget (issue #2083). When the optional systemd notifier is wired (production always wires it; issues #2491, #2853), a `systemdNotifier` block (`systemd-notifier.v1`) projects the process-local readiness/watchdog arming read from the sd_notify environment at boot: `arming` (`absent` — no `NOTIFY_SOCKET`; `notifier-only` — readiness armed, watchdog not; `watchdog-armed` — both), the `notificationEnabled` / `watchdogArmed` booleans, the `watchdogIntervalMs` heartbeat cadence (`WATCHDOG_USEC / 2`, `0` when not armed), and `externalUnitStatus` — always `"unknown"`. The block also exposes `sendHealth` for readiness and watchdog calls (issue #3227): `status` is `not-attempted`, `pending` until the first completion, then `succeeded` or `failed` from the latest helper completion. Cumulative `attempts` and `failures` saturate at `Number.MAX_SAFE_INTEGER`. `lastAttemptAt`, `lastSuccessAt`, and `lastFailureAt` are Unix-millisecond timestamps, initially null. `lastError` is null or a fixed category (`helper-missing`, `helper-exit`, `helper-signal`, `send-error`); success clears it while retaining failure history. Reads perform no `systemctl` call or filesystem work. Neither arming nor a successful helper completion proves external supervision or guarantees a restart; `kookr ops digest` warns whenever the watchdog is not armed. Always includes a four-field `timerHealth` summary (`{ registered, overdue, neverFired, oldestNeverFiredName }`) plus `oldestOverdueName` from the in-memory lifecycle-timer tracker (issue #2636): counts only — the per-loop list stays on `GET /api/diagnostics/timer-health`. `overdue` reuses the existing two-interval rule, so a loop still inside its first cadence after boot is not overdue. The last-good health mirror keeps both `helperLlm` and `timerHealth` even when the full body is truncated, so a remote operator can still name a paused helper-LLM provider and answer "did prune run?" after HTTP goes dark. `kookr ops digest` prints a warning when a provider is paused. Also an `agentAvailability` list, stamped live on every response (never cached): one entry per optional agent (`codex-cli`, `grok-build`, `agy-cli`, `opencode` when enabled) with `{ agentType, status, binary, reprobeCount }`, plus `version` once available. An agent whose startup binary preflight failed is `unavailable` with `reason`, `cause` (`not-found`, `not-executable`, `timeout`, `failed`, or `refused` for policy checks such as a version pin), `unavailableSince`, `lastCheckedAt` and `nextCheckAt`. Kookr re-probes it in the background and on a launch pinned to it, and registers it without a restart once it responds; the entry then turns `available` with `recoveredAt`. It drives the dashboard System "agent unavailable" pill. Also a `taskNamer` block (issue #3616) when the namer tracker is wired: `{ enabled, silent, thresholdMs, lastSuccessAt, failingSince, lastFailureAt, failedAttempts }`. `silent` is true once every LLM task-naming attempt has failed across at least `thresholdMs` (`KOOKR_TASK_NAMER_ALERT_HOURS`, default 6 h), measured from the first to the latest failure since the last success; it drives the dashboard System "Task namer failing" pill. `enabled` is false when no LLM provider is configured or the threshold is `0`. Times are ISO-8601 or null; the record persists across restarts in `<kookrDir>/task-namer-health.json`. As a side effect, each successful assembly mirrors a redacted, size-capped (≤32 KiB) copy of this body to `<kookrDir>/last-good-health.json` (atomic rotate-by-overwrite, owner-only mode `0o600`, throttled to ~5s / on a gauge edge) for the offline digest `kookr ops digest --offline` when the HTTP surface is dark (issues #2495, #2561). Always includes a `controlPlane` collection-provenance block (`control-plane-collection.v1`; issue #2798): `collectionStatus` (`ok` live+complete / `degraded` last-good or a partial round / `unavailable` nothing to serve), `source` (`live` / `last-good` / `unavailable`), `lastGoodAt` + `lastGoodAgeMs` (when the served snapshot was actually collected and how stale it is), `timedOutComponents` / `erroredComponents` (the disk-backed reads — `ciBlindDebt`, `pipelineStarvation` — that missed their per-component budget or threw this round, so one slow/failing provider degrades only itself and never zeroes the live worker/session counts), and `hookLag` (latest hook-ingestion lag + freshness from the newest processed session, or `null` when unwired). On a cold cache the first request bounds the assembly by `HEALTH_ASSEMBLY_DEADLINE_MS` (2.5s): if it does not finish in time the request serves the on-disk last-good snapshot — worker/session counts intact — marked `source: "last-good"`, or a typed `source: "unavailable"` body that omits counts (never a fabricated zero), while the single-flight assembly keeps running so the next poll recovers to live data. This is read-only observability — it never restarts an agent or the daemon. Always HTTP 200 once the listener is bound — use `/api/ready` for restart/cordon gates. Also a `projectAutomation` block (`{ pausedProjectIds, paused: [{ projectId, since? }], digest?, loadWarning? }`), distinct from `safeMode` — `safeMode.engaged=false` must not be read as “automation is running” while a project is paused. Also an optional `signalDelivery` block (issues #3046, #3225): `configured` / `consecutiveFailures` / `pending` / `scanFailures` / `scanFailedFiles` / `lastScanFailureAt` / `lastScanError` / `lastSendAt` / `lastFailureAt` / `lastError` / `nextAttemptAt` from the in-memory delivery-bridge `status()` — a cheap read (never an outbox scan) that makes a silently-failing (revoked webhook / bad token / 429) Discord/Telegram bridge glanceable, and separates per-file outbox-read failures from channel failures; on a persistent channel failure the bridge spaces that channel's retries (each channel backs off on its own; the block reports the worst one) with capped exponential backoff (honoring a 429 `Retry-After`) instead of re-POSTing every poll. Omitted when the bridge is unconfigured or before the service is wired at startup. Also an `alertDestination` block (issue #3924), present even when no channel is configured: `{ channels, label, reason? }` where `channels` lists `telegram_configured_chat`, `telegram_owner_chat` (fallback to the single `KOOKR_TELEGRAM_ALLOWED_USERS` user's private chat) and/or `discord`, `label` is the human form (`Telegram (owner chat, decisions only)`, `Telegram (configured chat, decisions only)`, `Discord`, or `nowhere outside the dashboard`; Telegram labels drop `, decisions only` when `KOOKR_SIGNAL_TELEGRAM_LEVEL=all`), and `reason` says why when `channels` is empty. Resolved once at start-up; `GET /api/settings` carries the same object. Also a `processFatal` block (issue #3112): since-boot `unhandledRejectionTotal` / `uncaughtExceptionTotal` counts plus the last (capped, message-only — never the error object) `lastFatalError` and ISO-8601 `lastFatalAt`, stamped by the process fatal handlers in `start.ts`. Makes a daemon quietly absorbing fatal rejections visible here instead of only as a rotated-away `[fatal]` line in `server.log`. Cheap in-memory read; omitted when the getter is not wired (partial test harnesses). Also an `operationalAlertSink` block (issue #3315): `configured` / `writable` / optional `lastFailure.{ts,message}` from the operational-alert JSONL sink's in-memory `status()`. Distinguishes a frozen incident log (ENOSPC / EACCES) from a quiet day. Cheap in-memory read — never opens the file, never dumps alert bodies. Omitted when the sink is not wired (partial test harnesses). The `readyQueue` block (issue #3933) carries the ready-queue length, failed entries, the head entry with its wait reason (`waiting`, e.g. `"waiting: host load"`) and `stalled` once the head has waited 15 minutes; see [backpressure §8](./backpressure.md#8-ready-queue-kookr-spawn---queue-issue-3933). |
| `GET /api/ready` | Machine-readable readiness verdict for process supervisors, deploy gates, and load balancers (issues #660, #1721, #1707, #1870, #2427). Unauthenticated. Returns **200** `{ "ready": true, "checks": { … } }` when every *critical* subsystem is ready, else **503** `{ "ready": false, "checks": { … } }`. Critical checks include startup recovery, terminal/dtach backend (not `error`), drain mode, persistence writability, and — when scheduling is wired — `schedulerTick` (stale when `lastTickCompletedAt` is older than two schedule-runner tick intervals, ~2 min at the default 60s cadence). When hook ingestion is wired, a **non-critical** `hookIngestion` check reports lag stalls (`ready:false` when last lag exceeds the warning threshold) without flipping overall ready/503 (issue #1870). When scheduling is wired, a **non-critical** `schedulesPaused` check reports fail-closed consecutive-failure pauses (`ready:false`, `status:paused`, count + sample names) without flipping overall ready/503 (issue #2427). **Engine supervisors must probe this path**, not the detached relay's `/ready` (relay readiness is blind to the schedule-runner; issue #1699 WS0). |
| `GET /api/diagnostics/lesson-yield` | Per-window lesson yield (`?days=1..30`): decided / completed tasks from hook-log scans. Cache-first / stale-while-revalidate — a fresh or stale snapshot returns immediately; a cold cache waits at most ~8s for a single-flight scan, then returns `503 lesson_yield_warming` (with `retryAfterMs`) while the bounded scan finishes in the background, so the request path never hangs. (`503 lesson_yield_scan_timeout` remains only for the rare case a scan aborts at its 30s bound inside that wait.) (issues #1538, #1553, #1585) |
| `GET /api/diagnostics/lucy-interactions/summary` | Aggregates the local avatar interaction log `<kookrDir>/lucy-interactions.jsonl` (issue #3605) over `?days=1..90` (default 7); returns `lucy-interactions-summary.v1`. `said`: clip count, fallback share, cache-hit share, mean/median words, per `source` (`task_summary` / `agent_speak` / `operator_ask`). `ui` (joined from browser `lucy_*` events): `clipsStarted`, `replays` `{count, rate}`, `clipsEnded`, `earlyStops` (`user_stop` before 50% played), `unheard` `{count, rate, byReason}`, `panelActions` by type. `topEarlyStopped`: the ten spoken phrasings stopped early most often (text truncated to 120 chars). `lucyActions` (issue #4184): Lucy's confirmed actions on existing tasks (`kind:"action"` lines with `event:"done"`), `{scope:"lucy-only", total, byAction}` keyed `answer` / `reply` / `close` / `other`; Lucy-only because dashboard replies and closes are not attributed per channel yet. `operatorLaunches` (issue #4184): tasks whose `createdAt` falls in the window, from the live task store plus the task archive, de-duplicated by task id. `counts` per channel, first match wins: `lucy` (`metadata.launchActorId` `lucy-operator`), `agentOrAutomation` (parent-spawned, or `launchSource` `schedule` / `chain` / `supervision` / `idle-refinery` / `post-recovery` / `resource-watchdog` / `remote-relay`), `dashboard` (`websocket` or `ui`), `telegram` (`remote-chat-telegram`), `cli`, `apiOther` (`api`, not Lucy), `unknown` (no `launchSource`). `lucyShare` = lucy / (lucy + dashboard + telegram), the operator's interactive channels, or `null` when there were none; `cli` and `apiOther` are reported but left out because supervisors and agents use them too. `weeks`: one entry per UTC ISO week (`2026-W47`, Monday `start`) with its own `counts` and `lucyShare`; `partial: true` on the first week and the running one. `archiveOldestAt`: earliest `archivedAt` in the archive (terminal tasks pruned before it are gone, so an older window undercounts). Cost: each request reads the archive's month segments covering the window, plus one month of margin and the oldest segment (about `ceil(days/30) + 2` files, each read whole). Streams the log files and skips corrupt lines (`corruptLines`; `launch` and `action` lines are valid, not corrupt); `503 lucy-log-not-configured` when no log path is wired. Contains spoken text, so it sits behind normal API auth. |
| `GET /api/health/stt` | Bundled speech-to-text container health |
| `GET /api/startup-summary` | Full crash-recovery startup summary (entry lists, plus optional post-restart verification) fetched once on UI mount. Compact counts also on `GET /api/health` → `startupRecovery` (issues #2351, #3316). |
| `GET /metrics` | Prometheus text exposition for request durations, control-plane probe latencies, per-tool PreToolUse→PostToolUse latencies, terminal input write round-trip latency, circuit breakers, attention-queue suppressions, audit-sink health, aggregate auth-throttle counters, and outbound finding-webhook delivery outcomes |

### `GET /metrics`

Returns Prometheus text format (`text/plain; version=0.0.4`). On loopback
servers it is unauthenticated; when non-loopback API auth is required it accepts
owner credentials only and rejects viewer credentials.

Per-tool (PreToolUse→PostToolUse) latency is exported from the watchdog's
bounded ring-buffer histogram (issue #1770):

- `kookr_tool_duration_observations_total{tool}`: counter of completed tool
  observations by tool name.
- `kookr_tool_duration_sample_count{tool}`: gauge of retained samples used for
  quantiles (capped per tool).
- `kookr_tool_duration_seconds{tool,quantile}`: gauge of p50 / p95 / p99 tool
  durations in seconds (`quantile="0.5"|"0.95"|"0.99"`).
- `kookr_tool_duration_dropped_tools_total`: counter of samples discarded after
  the tool-name cardinality cap was reached.

Tool-name cardinality and per-tool sample retention are bounded so the structure
cannot grow with every event. Orphaned PostToolUse events (no matching
PreToolUse) are not recorded.

Control-plane probe latency — the `/api/health`, health subroutes, and
`/api/ready` surfaces that the general request-duration histogram deliberately
excludes — is exported from a separate bounded histogram (issue #2774) so an
operator can distinguish a slow or failing control plane from a merely
binary status. Series are omitted entirely until the first probe is recorded:

- `kookr_control_plane_probe_observations_total{method,route}`: counter of
  completed probe observations by route template.
- `kookr_control_plane_probe_sample_count{method,route}`: gauge of retained
  duration samples used for quantiles (capped per route).
- `kookr_control_plane_probe_errors_total{method,route}`: counter of probe
  responses with an HTTP status `>= 400` (e.g. a `503` not-ready).
- `kookr_control_plane_probe_slow_total{method,route}`: counter of probe
  observations at or above the fixed slow threshold (5000ms by default).
- `kookr_control_plane_probe_duration_seconds{method,route,quantile}`: gauge of
  p50 / p95 / p99 probe durations in seconds (`quantile="0.5"|"0.95"|"0.99"`).
- `kookr_control_plane_probe_dropped_routes_total`: counter of route templates
  discarded after the probe route cardinality cap was reached.

Route cardinality and per-route sample retention are bounded. Recording runs
after the probe response resolves and is isolated from it, so metrics collection
cannot delay or fail the health response. The same snapshot is served as JSON at
`/api/diagnostics/control-plane-latencies`.

Circuit breakers are exported as:

- `kookr_circuit_breaker_state{name,state}`: gauge, `1` for the active state
  and `0` for inactive states.
- `kookr_circuit_breaker_failures{name}`: gauge of the current recent failure
  count.
- `kookr_circuit_breaker_rejected_total{name}`: counter of calls rejected while
  the breaker was open.
- `kookr_circuit_breaker_trips_total{name}`: counter of transitions into the
  open state.

Audit sinks are exported with `sink="private_network_collaboration"` or
`sink="resource_watchdog"`:

- `kookr_audit_sink_writable{sink}`: gauge, `1`
  when the last append succeeded or no append has failed, `0` after the most
  recent append failed.
- `kookr_audit_append_failures_total{sink}`: cumulative failed audit append
  attempts during the current process. Recovery does not reset the count.

Scrapes use cached status without filesystem work and exclude raw audit failure
reasons. For collaboration failures, use `GET /api/collaboration/diagnostics`
for the current bounded failure detail.

The auth throttle is exported as aggregate process-local metrics:

- `kookr_auth_failed_attempts_total`: counter of failed owner-authentication
  attempts.
- `kookr_auth_throttled_attempts_total`: counter of owner-authentication
  attempts rejected while a source was throttled.
- `kookr_auth_locked_out_sources`: gauge of sources currently locked out by
  the auth throttle.

Outbound finding-webhook delivery is exported (zeros when no deliveries have
occurred yet):

- `kookr_webhook_deliveries_total{outcome="success"}`: successful POSTs.
- `kookr_webhook_deliveries_total{outcome="failed"}`: per-attempt failures
  (non-2xx, network error, or timeout).
- `kookr_webhook_deliveries_total{outcome="dropped"}`: deliveries that
  exhausted retries or hit a permanent 4xx and were not accepted by the
  receiver.

Prometheus auth-throttle metrics intentionally omit raw source labels such as
IP addresses.

Terminal input write round-trip latency — the keystroke-enqueue → backend
write-ack lag users feel while typing — is exported from a bounded ring-buffer
histogram (issue #1773; zeros until the first write). Units follow the other
latency families (`kookr_http_request_duration_seconds`,
`kookr_tool_duration_seconds`) — Prometheus base-unit seconds:

- `kookr_terminal_input_rtt_seconds{quantile="0.5"|"0.95"|"0.99"}`: gauge of
  p50 / p95 / p99 write round-trip latency in seconds. Timing spans method
  entry (including session-queue wait) through a successful backend write
  acknowledgement, so it captures queue backpressure, not just the raw write.
- `kookr_terminal_input_rtt_observations_total`: counter of write round-trip
  observations since process start.

Only successful, un-paced writes are recorded: a rejected write (e.g. a
`WriteTimeoutError`) has no acknowledgement, and deliberately-paced programmatic
submits (paste + Enter with an inter-payload delay) are dominated by intentional
sleeps — both would corrupt the typing-lag signal. Sampling is allocation-light
(a fixed-size numeric ring buffer, no per-keystroke strings) and never records
keystroke content. The same snapshot is available as JSON at
`GET /api/diagnostics/terminal-input-rtt` (values in milliseconds — `p50Ms` /
`p95Ms` / `p99Ms` — plus `count`, `sampleCount`, and the `maxSamples` ring
capacity).

## Tasks And Agents

| Endpoint | Description |
| --- | --- |
| `GET /api/tasks` | All tasks with sessions. `?view=compact` (alias `?compact=true`) returns a lighter list projection; optional `status`/`since`/`limit`/`offset` filters (see below) |
| `GET /api/tasks/:id` | A single task by id — always full detail including `prompt` (404 with `{"error": "Task not found"}` for unknown ids) |
| `GET /api/tasks/:id/tail` | Bounded terminal output tail for a task — live ring while in progress, durable persisted tail after completion (see below) |
| `GET /api/tasks/:id/changes` | What the task changed in its working directory, for the reading pane's Changes tab (#4024): `{ kind:"ok", baseRef, branch, repoRoot, files:[{ path, oldPath?, status, added, removed }], truncated }`, or `{ kind:"unavailable", reason }` (`no_cwd` / `worktree_gone` / `not_git` / `no_base` / `pull_request_unreachable`). When the directory is gone or not recorded and the task has an own pull request that is not closed, the list is that PR's files from `gh api repos/O/R/pulls/N/files` instead: `source:"pull_request"`, `pullRequest:{ number, url }`, `baseRef` and `branch` are the PR's, `repoRoot` is `null`; the list is reused for 60 s, and `?fresh=1` asks GitHub again. Diffs against the merge base of the nearest of `origin/main`, `origin/staging`, `origin/master` and the task's own PR base branch (fewest commits behind `HEAD`; the PR base wins a tie); includes uncommitted and untracked (not ignored) files. Capped at 500 files. Read-only; runs git only when called. |
| `GET /api/tasks/:id/changes/file?path=<path>` | One file's patch from that list: `{ kind:"patch", path, hunks }`, `binary`, `too_large` (over 1 MB), `no_patch` (a pull request file GitHub gives no patch for) or `unavailable`. 404 `not_in_change_list` for a path not in the task's current change list; 400 `invalid_param` when `path` is missing. |
| `GET /api/tasks/:id/transcript` | Read-only conversation transcript for a terminal task (RFC rfc-durable-transcript-capture). Resolves, in order: a durable captured snapshot (`source:"stored"`), the vendor transcript file (`source:"vendor"`), the durable hook/activity ledger (`source:"ledger"` — carries the final assistant answer per turn), else `{ unavailable: { reason } }` (`vendor_never_persisted` / `aged_out` / `unsupported_provider` / `not_found`). Reaches pruned tasks read-only via the archive; never mutates. Optional `sessionId`; `meta=1` returns the stored snapshot's sidecar metadata. Messages are a provider-neutral union (`text`/`tool_call`/`tool_result`/`truncation_marker`); timestamped provider messages may include an optional ISO `timestamp`, which other sources can omit. |
| `GET /api/tasks/archive` | Page durable terminal-task history archived before pruning (issue #2765), newest-first, without hydrating the live store. Optional `before=<ISO\|epoch-ms>`, `cursor=<token>`, `limit`. Returns `{ schemaVersion: "task-archive.v1", count, records: [{archivedAt, lastActivityMs, task}], nextCursor?, skippedCorruptLines? }`. `archivedAt` is when Kookr wrote the task to durable history; it is separate from task status time and does not represent an operator close or acknowledgement. |
| `GET /api/tasks/recent-prompts` | Recent distinct **manual-launch** prompts for the Launch dialog and Quick Launch recall pickers (RFC: rfc-launch-prompt-recall). Read-only projection over the live store unioned with a bounded archive read. Optional `cwd` (ranks prompts ever launched there first) and `limit` (default 20, max 50). Returns `RecentPromptEntry[]` (`{ prompt, cwd, at, cwdMatch }`) — distinct, capped, ranked; the same prompt bodies obtainable via `GET /api/tasks?view=full` |
| `GET /api/tasks/completion-ready/stale` | List stale `completion_ready` signals and whether each can be auto-closed |
| `GET /api/supervisions` | Attached task supervisions (RFC attachable-task-supervisor, P2a): `{ supervisions: [{ supervisionId, state, health, nextWake?, wakesEnabled, supervisor, targets, briefPath }] }`. `state` is the server-owned `~/.kookr/supervisions/<id>/state.json`; `health` is `healthy`, `degraded:undeliverable`, `degraded:possibly-hung` (a due wake has stayed undeliverable with no new hook events for 30 min), `dead` (supervisor crashed right now) or `ended` (reason in `state.endedReason`: `deadline`, `targets-terminal`, `supervisor-finished`, `operator`, `launch-failed`); `nextWake` is the next heartbeat or the deadline wake; `wakesEnabled` is false while wakes are gated (`KOOKR_SUPERVISION_WAKE_DISABLED`, drain, or as of the last tick SAFE MODE / the supervisor's project paused). Read-only |
| `GET /api/supervisions/:id` | One supervision in the shape above (404 `{error}` for an unknown id) |
| `GET /api/sentinels` | Supervisor sentinels (RFC supervisor-sentinel, issue #4239, P0): `{ sentinels: [...], disabled }`. `disabled` is true while `KOOKR_SENTINEL_DISABLED` is on. Each sentinel is `{ sentinelId, leadTaskId, leadName, status (active, stopped, expired or ended), dryRun: true, liveDuties: [], dryRunDuties, startedAt, expiresAt, endedAt?, endReason?, tick: { lastAt?, ageMs?, lastError? }, duties: [{ duty, decision, reason, at }], contextTokens (number or "unknown"), compaction: { step, failures }, dedup: [{ key, expiresAt }], wouldHaveDone, stateDir }`. In P0 every duty is a dry run: the guard decides and logs to `<kookrDir>/sentinels/<id>/guard-log.jsonl` (`schemaVersion: 1`) and never types, reopens, asks or alerts. Read-only |
| `GET /api/sentinels/:id` | One sentinel in the shape above (404 `{error}` for an unknown id) |
| `POST /api/sentinels` | Start a sentinel: body `{ target: <taskId>, forMs?: 3600000..604800000 (default 24 h), noTelegram?: boolean }`. `201 { ok, sentinel }`. Refusals carry `{ error, code }`: `400` `invalid_duration` or a malformed body, `404` `target_not_found`, `409` `target_not_live` or `already_covered` (with the covering `sentinelId`), `503` `disabled` (`KOOKR_SENTINEL_DISABLED`). A dry run whatever the body says |
| `DELETE /api/sentinels/:id` | End a sentinel (idempotent): `{ ok, sentinel }` with `status: "stopped"` (or its existing terminal status when it had already ended); 404 for an unknown id. Cancels no task |
| `POST /api/supervisions/:id/end` | End a supervision on the operator's say-so: records `endedReason: "operator"`, so the server stops waking its supervisor and never restarts it. Cancels **no** task (not the supervisor, not the targets). Idempotent. Returns `{ ok: true, supervision }`; 404 `{error}` for an unknown id |
| `POST /api/tasks` | Create and launch a new task |
| `GET /api/ready-queue` | Ready queue (issue #3933): `{ entries, health }`. `entries` are queued, launching, and (for 24 h) started or failed entries, oldest first, each with `id`, `state`, `attempts`, `enqueuedAt`, `waitReason?`, `notBefore?`, `lastError?`, `taskId?` and the stored `request`. `health` is the `readyQueue` block of `GET /api/health`. See [backpressure §8](./backpressure.md#8-ready-queue-kookr-spawn---queue-issue-3933) |
| `POST /api/ready-queue` | Store a `POST /api/tasks` body in the ready queue instead of launching it; Kookr starts it when a slot for ordinary launches frees. Only `cwd` and `prompt`/`playbook` are checked here; full validation runs at start. `X-Kookr-Launch-Source` and `X-Kookr-Actor` are kept for the start. Idempotent on `idempotencyKey`: `201 { entry, created: true, position }` for a new entry, `200 { entry, created: false }` for a key already queued. `429 ready_queue_full` at 500 queued entries; `400` for a malformed body |
| `DELETE /api/ready-queue/:id` | Remove one ready-queue entry. `200 { ok, id }`; `404 not_found`; `409 launching` while it is being started |
| `POST /api/tasks/:id/complete` | Mark a finished task `completed` (non-destructive), tear down its idle session, and apply the saved worktree-cleanup policy. Supervisor endpoint — see below |
| `POST /api/tasks/:id/not-complete` | Mark an active task not complete yet (`kookr not-complete`): clears any active `completion_ready` signal, pauses automated close/reap sweeps (clamped to the live `longRunningJobReclaimCapHours` ceiling, 12 h default), and records a hold + revert count. Optional JSON body `{ reason?: string, holdForMs?: number }`. Returns `200 { ok: true, task, hold, revertCount, isDuplicateSameTurn }`; `400` invalid JSON/fields; `403` for remote-owned IDs (no `code` field); `404 not_found`; `409 task_not_active`; `503` if the completion hold service is unavailable. Supervisor endpoint (gated by `KOOKR_SUPERVISOR_TOKEN` when set; accepts `X-Kookr-Actor`) |
| `POST /api/tasks/:id/reopen` | Reopen a terminal task (the dashboard's Reopen button) and report whether its relaunch resumes the prior conversation. Supervisor endpoint — see below |
| `POST /api/tasks/:id/claude-account` | Move a claude-code task to another named Claude account; a running task is relaunched in place and resumes its conversation. Supervisor endpoint — see below |
| `POST /api/tasks/:id/signal` | Raise an agent → user signal (e.g. `completion_ready`); schedules delayed auto-completion when the task opted into `autoCloseOnSignal` |
| `POST /api/tasks/:id/keep-alive` | Extend the deadline of a task the hungSuspect TTL reclaim (or the 3h hung-task reaper) has warned (issue #4241; `kookr keep-alive`). `:id` is a task id or a unique prefix of 8+ characters. Body `{ forMs, reason, callerTaskId? }`; `forMs` is at most 3,600,000 (60 min). Without `callerTaskId` the caller is the operator; with it, only the target's parent (`target.parentTaskId === callerTaskId`) is accepted. `200 { taskId, reaper, keptAliveBy, deadlineAt, keptAliveCount, remainingKeepAlives }`, or `200 { …, unchanged: true }` when the current deadline is already later than asked (no extension counted); `400 invalid_body`; `403 self_keep_alive` / `not_parent`; `404 not_found`; `409 ambiguous` / `task_not_active` / `no_warning` / `cap_reached` (3 extensions per warning, dashboard clicks included) / `ceiling_reached` (12 h of silence, `longRunningJobReclaimCapHours`). Writes a `task.hungSuspectTtlReapKeptAlive` (or `task.hungTaskReapKeptAlive`) audit row with the caller, reason and new deadline |
| `POST /api/tasks/abort` | Idempotent batch abort: cancel the given `taskIds` (with an optional operator `reason`), interrupting each live session. Returns a per-task result (`aborted`/`already_terminal`/`not_found`/`failed`) and a summary; retries are safe. Supervisor endpoint — see below |
| `POST /api/tasks/completion-ready/ack-all` | Complete every stale `completion_ready` task in one call (`{"force": true}` to ignore auto-close policy). Supervisor endpoint — see below |
| `GET /api/tasks/migratable` | Preview cross-agent migration candidates for a `?targetAgent=`. Optional `fromAgent` / `includeCancelled` / `onlyIsolated` / `taskIds` (comma-separated) filters. Returns `{ targetAgent, candidates: [{taskId, eligible, reason?, worktreeShared, …}] }` |
| `POST /api/tasks/migrate` | Continue interrupted tasks under a **different** agent by launching linked continuation tasks. Body `{ targetAgent, scope: {kind:'ids', taskIds} \| {kind:'all', fromAgent?, includeCancelled?}, effort?, setAsDefault?, onlyIsolated? }`. Per-task `migrated` / `queued` / `blocked` results; `200` even on mixed outcomes; `400` malformed. Behind the same `/api` auth + CSRF middleware as `POST /api/tasks` (a task-creation path) — **not** supervisor-gated, unlike `POST /api/tasks/abort` |
| `POST /api/terminal-images` | Save an image dropped or pasted into the dashboard terminal and return its host path. The body is the raw image bytes (PNG, JPEG, GIF or WebP, detected from the leading bytes — the client's Content-Type and file name are ignored; max 10 MB, exempt from the 1 MB JSON limit). Responds `201 { path, mime, size }` with the file saved owner-only (0600) under `<kookrDir>/terminal-images/`; `400` empty body, `413` too large, `415` unsupported type, `500` the file could not be saved. Saved images older than 7 days are pruned on the next upload. Owner-only (viewer/share credentials get `403`); the dashboard then pastes `path` into the agent's prompt over the terminal WebSocket, where Claude Code and Codex CLI attach it as an image |
| `POST /api/tasks/:taskId/sessions/:sessionId/reconnect-transport` | Safely rebuild only Kookr's internal dtach attach child for a session — verifies the dtach master pid + socket identity, preserves the agent + master pids and the ring/subscribers, and never writes terminal input or relaunches the agent. `200` on success/inconclusive, `429` on cooldown/retry-cap, `409` on identity/socket/unknown-session, `501` if the backend has no reconnect support, `502` if the fresh attach cannot be opened |
| `DELETE /api/tasks/:id` | Stop and remove a task. Returns `409 {code: "task_cleanup_in_progress", error}` while an exact dependency-probe cleanup marker owns the record; retry after reconciliation clears it |
| `POST /api/agents/:id/message` | Send a message or hint to a running agent |
| `GET /api/agents/:id/prompt` | The question a worker is showing in its menu: `{ agentId, prompt: { promptId, question, header?, options: [{label, description?}] } }`. `409 {code}` when there is nothing Kookr may answer: `no_live_prompt`, `tool_approval` (a tool-permission prompt), `unsupported_prompt` (several questions, multi-select, unreadable); `404` unknown agent |
| `POST /api/agents/:id/answer` | Answer that question: body `{ option?: number, text?: string, promptId?: string }`, exactly one of `option` (1-based) or `text`. Presses the option key, or the "type something" row then the text. Checks first that `promptId` still names the live question and that a fresh screen capture shows the menu. `200 { ok, agentId, promptId, option?: {number, label}, text? }`; `400` malformed or `invalid_option`; `409 {code}` refused with nothing typed (`stale_prompt`, `screen_not_recognised`, `answer_in_flight`, plus the `GET` codes), except `text_entry_not_recognised`, which is returned after the "type something" row was pressed, so the menu may now be waiting for text; `502 send_failed`. Used by `kookr answer`; accepts `X-Kookr-Actor` |
| `GET /api/agents/:agentId/edit-events/:toolUseId` | Fetch a recorded Edit/Write tool event for diff display |
| `GET /api/sessions/:sessionId/effective-hook-settings` | Resolved per-session hook settings |
| `GET /api/grok-auth-status` | Offline Grok credential-cache verdict for the Launch dialog. Returns `{ status: "ok" \| "missing" \| "expired" \| "invalid", loginCommand, message, launchWouldRefuse, roundRobinIndex }`. Secret-free (no access tokens, refresh tokens, or API keys). `launchWouldRefuse` is true when an explicit `grok-build` launch would be refused before a terminal exists. `loginCommand` is `grok login --device-code`. The SPA fails open: a missing verdict must not disable Launch. |
| `GET /api/lucy-live/status` | Whether Lucy live (the spoken conversation over `/ws/lucy-live`) can be switched on. Returns `{ available: boolean, starting?: boolean, bargeInConfirmation?: "silero" | "off", reason?: string }`; `reason` names the missing piece (speech recogniser `KOOKR_LUCY_EARS` / `KOOKR_LUCY_EARS_URL`, helper-model key (OpenRouter or Baseten), or speech service) and is absent when available. `starting` is `true` while Kookr is still bringing up the speech recogniser it manages (`KOOKR_LUCY_EARS=true`; the first start downloads about 2.4 GB): `available` is `false` until it is healthy, then Lucy live switches on by itself. `bargeInConfirmation` is `"silero"` when the server confirms with a speech-detection model that the operator really spoke before Lucy stops; `"off"` means that model failed to load, so interruptions stop her on loudness alone. |
| `POST /api/lucy/turn` | One turn of a conversation with Lucy, the operator assistant (issue #3660). Body `{ "text": string (1 to 2000 characters), "conversationId": string (1 to 64 letters, digits, `_` or `-`), "input"?: "voice" | "typed", "overlapsReadBack"?: boolean, "context"?: { "taskId"?: string, "selectionExcerpt"?: string } }` (`overlapsReadBack` marks spoken words that began while she was still reading a launch proposal aloud; they are ignored; `context` is what the operator was pointing at when they pressed "Ask Lucy" on a finding, a task header or a terminal selection, issue #4368: `taskId` is turned into the task's board code when the task is on the board and ignored otherwise, and `selectionExcerpt` (at most 20000 characters accepted, cut to 1500, secrets hidden before the cut) is shown to her inside the untrusted-text block next to the board on that one turn; it is never added to the conversation history, never given to the writers of a launch, reply or answer, and never logged; a `context` that is not an object, with a non-string field or an over-long selection, is `400 bad_request`). On by default when a Baseten or OpenRouter key is set; switched off (`KOOKR_LUCY_OPERATOR=0`), or unset with no key: `404 { error: "lucy_operator_disabled" }`. Other refusals before any model call: `400 bad_request`, `409 turn_in_progress` (a turn of the same conversation is still running), `429 too_many_turns` (four turns are already running), `503 lucy_operator_unavailable` (switched on, or a service chosen with `KOOKR_LUCY_OPERATOR_PROVIDER`, but the key of the service in use is missing). Otherwise `200` with `Content-Type: application/x-ndjson`: one JSON event per line, always ending with one `done`. Events: `{ type: "text", delta }` (a piece of her reply, in order); `{ type: "tool_call", id, name, args }` before each look-up runs and `{ type: "tool_result", id, name, ok, summary }` after it (absent when the turn ends first); `{ type: "screen", command: "show_task", taskId }` asking the dashboard to open a task; `{ type: "proposal", proposal }` and `{ type: "launch", outcome, ... }` when launching is on (the default; `KOOKR_LUCY_LAUNCH=0` turns it off; the dashboard renders its card from the `lucy_launch` WebSocket message, these are informational); `{ type: "action_proposal", proposal }` and `{ type: "action", outcome, ... }` for a proposal to answer a task's question, reply to a task or close one (same switch; the card comes from the `lucy_action` WebSocket message); `{ type: "done", end, reason?, source?, firstTextMs, totalMs, steps, inputTokens, outputTokens, costUsd, costBasis?, provider? }`. `end` is `answered`, `ignored` (spoken words that could have been her own voice were left alone), `step_cap`, `time_cap`, `token_cap`, `budget_cap` (a turn limit or the rolling 30-day Lucy USD budget was reached; her last sentence says so), `aborted` or `error` (`reason` explains in plain words and never quotes the provider). `costUsd` combines provider-reported cost with local pricing estimates for steps without one (`null` when neither is available), and `costBasis` marks that value as `"reported"`, `"estimated"`, `"mixed"`, or `"none"`. When her language model fails on the first call of a turn, the turn does not end in `error`: it ends `answered` with `source: "board"` and a `reason` saying why the model was not used, and the reply (the sentence, then the briefing from the board) was written without the model and is not kept in the conversation history; see [lucy-operator](./lucy-operator.md#when-her-model-does-not-answer). She has six look-only tools: `read_board`, `read_task`, `read_task_output` (what a task's terminal shows, as a rendered screen), `read_questions` (every waiting `kookr ask` question, soonest to close first, with whether its task has finished), `show_task` and `list_projects` (with launching on, it also says in which projects she may launch). With launching on she also has `propose_launch`, which only makes a proposal (see the launch routes below), and `propose_answer`, `propose_reply` and `propose_close`, which only make a proposal about an existing task (see the action routes below); their arguments are selectors only (a task code, a question code, a choice number), and any text that will be sent is written by the server from the operator's own words. Before any model is called, the server treats a whole-sentence "go" (or "no") as the answer to the one pending proposal. A typed turn (`input` absent or `"typed"`) may be answered with a short list of at most six lines starting with `- `; a spoken turn never is. She answers in the language the operator used. The server remembers the last ten exchanges for a day of silence and across a restart (issue #4394); Talk (`live-...`) and typed (`typed-...`) conversation ids share one history, and any other id has its own. Each turn is also shown what Lucy said without being asked in the last fifteen minutes (a permission notice, a question she read out, a line about a task, a launch report; at most six), from one record shared by all conversations (issue #4143). Closing the connection stops the model call. Owner only. Contract: `src/shared/contracts/lucy-turn.ts`; details in [Lucy operator](lucy-operator.md). |
| `GET /api/lucy/thread` | The one conversation Talk and the typed tabs share, as the server remembers it (issue #4394): `{ messages: [{ role: "user" \| "assistant", text, note?: true }], lastUsedAt }`, the last ten exchanges oldest first, secret-looking tokens hidden; `note` marks a line Kookr wrote in place of the operator's words (a question read out). `{ messages: [], lastUsedAt: 0 }` when there is none or it is older than a day. The dashboard asks once per page load and, only when that browser has no exchange of its own yet, writes these into its thread, so a second device shows the same conversation. `404 lucy_operator_disabled` / `503 lucy_operator_unavailable` as for the turn route. Sent with `Cache-Control: no-store`. Owner only. Contract: `src/shared/contracts/lucy-turn.ts`. |
| `GET /api/lucy/standing-orders` | The operator's standing orders to Lucy (issue #4394): short lasting preferences ("use Codex for research tasks") that are read into her instructions on every turn, above her trust rules, which they cannot change. Answers `{ orders: [{ id, text, createdAt }], maxOrders: 25, maxChars: 200 }`, `Cache-Control: no-store`; `404 standing_orders_unavailable` in route-only harnesses. Owner only: a viewer gets 403. |
| `POST /api/lucy/standing-orders` | Add one standing order. Body `{ "text": string }`; whitespace is collapsed to one line and secret-looking tokens are hidden. `201 { order, orders }`; `400 invalid_body` (not a string), `400 empty`, `400 too_long` (over 200 characters); `409 full` (25 orders already). Lucy's model has no tool for adding, changing or removing an order, so the words of a task cannot write one. A request that does not look like the dashboard in a browser (no `Sec-Fetch-Site: same-origin`, and no `Origin` matching the host) is refused with `403 dashboard_only`, so a plain `curl` from an agent's shell cannot plant one; headers can be forged, so this is a guard against accident, not a wall. Owner only. |
| `DELETE /api/lucy/standing-orders/:id` | Remove one standing order. `200 { orders }`, or `404 not_found`. Owner only. |
| `POST /api/lucy/standing-orders/confirm` | Save the standing order Lucy is offering on a card (issue #4394). Body `{ "conversationId": string, "proposalId": string }`. The text saved is the operator's own latest message of that conversation, as the card showed it (secret-looking tokens hidden); nothing else in the body is read. Answers `200` with `{ outcome: "saved", proposalId, text }`, `{ outcome: "refused", proposalId, reason }` (the list is full), or `{ outcome: "expired" \| "unknown", proposalId }` (a proposal lives two minutes, in the conversation that made it, and can be used once). `403 dashboard_only` without browser headers (as for the other standing-order writes), `400` for a bad body, `404` when standing orders are not available. Owner only. Contract: `src/shared/contracts/lucy-standing-order.ts`. |
| `POST /api/lucy/standing-orders/decline` | Drop the offered standing order without saving it. Same body and guard; answers `{ outcome: "declined" \| "expired" \| "unknown", proposalId }`. Owner only. |
| `GET /api/lucy/briefing` | What Lucy writes to the operator when they open her panel or come back to the dashboard. When the operator comes back after being away, the dashboard adds the query `?since=<epoch ms>&awayMs=<ms>` (both rounded down to five minutes, so tabs returning together ask for the same thing; a time away over a week is read as a week; a malformed pair is ignored). After 30 minutes or more away, `text` starts with a handoff built from Kookr's records, in its own words and numbers only: "While you were away, about 8 hours: two tasks finished, one task failed, three pull requests merged, one chain ended. The tasks that ended cost $12.40." It counts tasks that ended in that time, pull requests merged in that time (each once), playbook chains that ended in that time, and the cost of the tasks that ended; tasks still running have no record of spend by time, so it says "the tasks that ended cost" and not what the whole fleet spent. Nothing happened, nothing written. The handoff is on top of the word limit below, which stays for what waits on the operator, and `signature` then carries `~` and a fingerprint of which tasks, chains and pull requests it counted after the fingerprint of what waits, so the same return is written once, a second return with other outcomes is written again, and the dashboard treats a briefing with and without the handoff as the same when the same things wait (a reload or a short break after a long return writes nothing new). The rest of this row describes the briefing without it. Returns `{ text, chips, signature, at }`. `text` is at most about 45 words, addressed to the operator: first what is stopped until they act (a question names its task and the time it has left: "Earnings Watch UX review is stopped on a question, 117 minutes left." with the other questions counted, or "Kookr is waiting for your answer about the interrupted tasks" for a question Kookr asks itself; then permission prompts, tasks that need input, tasks that stalled or lost contact, tasks that say they are finished and want a review), then questions left by tasks that have ended ("Two finished tasks would like your opinion."), then how many tasks are working. When nothing needs the operator and no task is in trouble `text` is the empty string and `chips` is empty: the panel writes nothing. A task is named when its title may be said aloud, cut to at most its first four words when it is only too long (a trailing "for", "the" and the like is dropped, unless fewer than two other words or ten characters would be left, and then the first four words are kept), otherwise it is counted; ids, paths, prompts and the text of a question never appear. `chips` holds up to three follow-up requests that are next moves (for example "Walk me through the question", "What should I do first?", "What went wrong with Cache warmup?", "What finished while I was away?"), for the panel to offer as buttons. `signature` changes only when what waits on the operator changes (which tasks, why, and which questions), not when the number of working tasks changes; the panel uses it to avoid repeating a briefing. `at` is the server's clock in milliseconds. No model is called: the text is built from the task list, the findings and the `kookr ask` questions with fixed sentence patterns. It follows the switch of Lucy's conversation, because the follow-up requests are turns of it: `404 { error: "lucy_operator_disabled" }` when the conversation is off, `503 { error: "lucy_operator_unavailable" }` when it is switched on but cannot run. Sent with `Cache-Control: no-store`. Owner only. Contract: `src/shared/contracts/lucy-briefing.ts`. |
| `POST /api/lucy/launch/confirm` | Launch the proposal Lucy is holding (issue #3676). Body `{ "conversationId": string, "proposalId": string, "via"?: "enter" | "click" }`. The body never carries a permission level: the server reads the `lucyAutonomy` setting at the moment it launches (`careful` forces permission prompts on for that task, `balanced` is what a Launch-tab launch gets, `hands-off` bypasses every permission), attributes the launch to `lucy-operator`, and refuses with a reason when no slot is free or the disk is critical. Answers `200` with `{ outcome: "launched", proposalId, taskId, project }`, `{ outcome: "refused", proposalId, reason }`, `{ outcome: "expired" \| "unknown", proposalId }` (a proposal lives two minutes and can be used once). `404` when `KOOKR_LUCY_LAUNCH` is off, `400` for a bad body. Owner only. Contract: `src/shared/contracts/lucy-launch.ts`. |
| `POST /api/lucy/launch/decline` | Drop the proposal Lucy is holding without launching. Same body; answers `{ outcome: "declined" \| "unknown", proposalId }`. Owner only. |
| `POST /api/lucy/launch/report/speak` | Lucy's voice for the end of a task she launched (issue #3676). Body `{ "taskId": string }`. The sentence is the one the server kept when it announced the report (a `report` in the `lucy_launch` WebSocket message); the browser cannot supply text to speak. Answers `200` with the same clip shape as `POST /api/asks/:id/speak` (`text`, `audioBase64`, `mimeType`, `durationMs`, `clipId`, ...); `404` when launching is off or there is no report for that task; `503` when the speech service is not configured; `502` when it fails. Owner only. |
| `POST /api/lucy/says-mute` | "Less like this" on one of the lines Lucy writes on her own (`lucy_says`, issue #4183). Body `{ "kind": "task_failed" \| "task_stalled" \| "task_lost_contact" \| "task_over_budget" \| "task_wants_review", "muted": boolean }`; adds or removes that one kind of the `lucySaysMutedKinds` setting and answers `{ mutedKinds }`, the whole list now. Requests are applied one after the other, so two dashboards pressing at once cannot overwrite each other. A muted kind is not written as a single line or inside a grouped one, including a held "wants review" that comes due after the press; her briefing and the findings panel still cover it. `400 { error: "invalid_body" }` for any other body (`several` is not a kind that can be muted). Lucy's model has no tool for it. `PUT /api/settings` keeps the saved list whatever its body says, so a dialog opened before a press cannot undo it. Owner only. Contract: `src/shared/contracts/lucy-says.ts`. |
| `POST /api/lucy/permission-notice/speak` | Lucy's voice for a permission notice (issue #3932). Body `{ "noticeId": string }`, the id from the `announce` of a `lucyPermissionCards` WebSocket message. The sentence is the server's own ("The task X is waiting for your permission to use Bash. The command is on my card.", or a grouped "Two more tasks are waiting for you."); it never contains the command, and the browser cannot supply text to speak. Answers `200` with the same clip shape as `POST /api/asks/:id/speak`, and writes one `said` line (`source: "permission_notice"`) to `lucy-interactions.jsonl`; `404` for an unknown notice id; `409` once every prompt the notice is about has been answered; `503` when the speech service is not configured; `502` when it fails. Owner only. |
| `POST /api/lucy/launch/cancel` | Stop a hands-off launch during its short cancel window, before the task starts. Same body; answers `{ outcome: "cancelled" \| "unknown", proposalId }`. Owner only. |
| `POST /api/lucy/action/confirm` | Carry out the proposal Lucy is holding about an existing task: answer a question it asked (`kookr ask`), type a reply into it, or close it. Body `{ "conversationId": string, "proposalId": string }`, the same shape as the launch routes; nothing else in the body is read, so what is sent or closed is what the card showed. The server checks again at this moment that the question is still waiting with the same choices, that the task is still in a state that allows it and that the session the reply was prepared for is still the live one; if anything changed it does nothing and says why. Answers `200` with `{ outcome: "done", proposalId, kind: "answer" \| "reply" \| "close", taskId, note? }`, `{ outcome: "refused", proposalId, reason }` (one sentence, for example the question was answered elsewhere, the task ended, or the task is showing a choice prompt), or `{ outcome: "expired" \| "unknown", proposalId }` (a proposal lives two minutes and can be used once). Each action is attributed to `lucy-operator`: an answer in its `ask.dashboardAnswer` audit row, a close in its `task.complete` row, a reply as the `lucy_operator` delivery source, and all three in a `lucy.action` audit row (which never holds the text). These always wait for the operator, at every `lucyAutonomy` level. `404` when `KOOKR_LUCY_LAUNCH` is off, `400` for a bad body. Owner only. Contract: `src/shared/contracts/lucy-action.ts`. |
| `POST /api/lucy/action/decline` | Drop the proposal Lucy is holding about an existing task without doing anything. Same body; answers `{ outcome: "declined" \| "unknown", proposalId }`. Owner only. |

### Task id field naming

Task objects returned by `GET /api/tasks` and `GET /api/tasks/:id` carry both
`id` and `taskId` with the same value. `taskId` is an alias added so scripts
can use one field name across the whole API — `/api/projects`
`recentTasks[]` and `/api/snapshot` agents key tasks by `taskId`. `id`
remains for backwards compatibility.

### `GET /api/tasks/:id/tail?lines=N`

Returns a bounded excerpt of the task's terminal/session output. Works for both
running and completed tasks:

- **In progress** — captures the live dtach ring (`source: "live"`).
- **Completed / terminated / cancelled** — serves a durable snapshot written
  just before session teardown (`source: "persisted"`), retained for
  `KOOKR_TASK_TAIL_RETENTION_DAYS` (default **7**). See
  [rfc-task-tail-retrieval](../rfc/rfc-task-tail-retrieval.md).

| Query | Default | Clamp |
| --- | --- | --- |
| `lines` | `80` | 1–2000 |

`200` body fields: `schemaVersion`, `taskId`, `sessionId`, `taskStatus`,
`source` (`live` \| `persisted`), `capturedAt`, optional `retentionExpiresAt`
(persisted only), `linesRequested`, `totalLines`, `shownLines`, `text`,
`truncated`.

`404` when the task is unknown, or no live session and no non-expired
persisted tail exist. `400` when `lines` is not a valid integer in range.

Lucy’s `peek_kookr_task_output` tool continues to call
`GET /api/capture/:sessionId`, which falls back to the same persisted store by
session id when the live ring is gone.

### `GET /api/tasks?view=compact`

`GET /api/tasks` defaults to the **full** list — every task carries its complete
`prompt`/`userPrompt` bodies, `criteria`, `completionDigest`, and launch
diagnostics. For a busy instance that is multiple megabytes (prod dogfood
measured ~8.7 MB for ~213 tasks), which is wasteful for a dashboard list that
only renders row-level metadata.

`?view=compact` returns a lighter projection of the same list. Each row keeps the
fields a list needs — `id`/`taskId`, `name`, `status`, `cwd`, `agentType`,
`playbookId`, `projectId`, `priority`, `parentTaskId`/`childTaskIds`,
`blocks`/`blocked_by`, `deliveryAuthorization`, `autoCloseOnSignal`,
`unattended`, `operatorNeeded`, `tokenUsage` (plus `aggregateTokenUsage` on parents),
`pendingSignal`, `issueClaim`, `ralphLoop`, the `createdAt`/`updatedAt`/
`finishedAt`/`terminatedAt` timeline, a `disposition` record on a task pruned
before its first session (issue #1588) or reaped by a reaper (issues #1559 /
#1935 / #3578 — a `hung_reap`, `hung_suspect_ttl` or `provider_paused_ttl`
disposition whose `outcome` is `delivered_then_hung` when the reaped task had
already merged its PR), a `terminalReceipt` structured
terminal-transition record on terminal tasks (issue #2847; typed reason +
initiator + prior state + work disposition — legacy rows without one project to
`unknown_legacy`), a `suppressed` flag when applicable, and a
trimmed `sessions[]` stub (`tmuxSession`, `agentType`, `lastStatus`,
`lastTurnState`, `worktreeHealth`, `lastEventAt`, `crashRecovered`,
`promptDelivery`, `relaunchCount`) — and **omits** the heavy bodies: `prompt`, `userPrompt`,
`criteria`, `launchNote`, `completionDigest`, `launchHealthSummary`, and the
per-session transcript/child-session/git-identity fields.

The default (no `view` param, or any value other than `compact`) is unchanged, so
existing clients keep receiving the full list. When a client needs the full
detail for one task — e.g. to relaunch it with its original prompt — fetch
`GET /api/tasks/:id`, which always returns the complete task.

`?compact=true` is accepted as an alias for `?view=compact`.

The websocket `snapshot.agents[]` projection includes optional timestamp fields
for the dashboard timeline. `taskCreatedAt` is when Kookr created the task and
`sessionCreatedAt` is when the selected Kookr session was registered. For a
terminal task, `terminalAt` is the best available time evidence; consumers must
use `terminalAtSource` to label it correctly: `terminal_receipt`, `finished_at`,
and `terminated_at` identify status-transition fields, while
`last_session_activity`, `task_updated_at`, and `archive_last_activity` are
fallback evidence, not a proven process or conversation end. `archivedAt` appears on rows
projected from archived task records and marks archival separately. Missing
timestamps remain absent rather than synthesized.

`createdAt`, `updatedAt`, `finishedAt`, and `terminatedAt` remain part of the
task API model too. In particular, `updatedAt` is the last task-record update;
it does not by itself establish when an agent stopped running.

### `GET /api/tasks` list filters & pagination

`GET /api/tasks` (both the full and compact views) accepts optional, additive
query params (issue #1526 Phase C / C2 payload diet):

| Param | Meaning |
| --- | --- |
| `status` | Keep only tasks with this exact status (`open`, `pending`, `inProgress`, `completed`, `terminated`, `cancelled`) |
| `since` | ISO 8601 date/time — keep only tasks with `updatedAt >= since` |
| `limit` | Positive integer — return at most this many tasks (applied after filtering) |
| `offset` | Non-negative integer — skip this many tasks before applying `limit` |

Filters preserve the store's listing order; `offset`/`limit` slice the filtered
list. When `limit` or `offset` is present, the response carries an
`X-Total-Count` header with the post-filter, pre-slice match count so pagers can
render page controls without a second request.

**Backward compatibility:** with none of these params the response is
byte-identical to the historical full (or compact) listing — Lucy and the CLI
keep consuming it unpaginated. A malformed value (non-integer `limit`/`offset`,
unknown `status`, unparseable `since`) returns `400 {"error": ...}` rather than
silently returning the full multi-megabyte list.

Examples:

```
GET /api/tasks?status=completed&since=2026-07-18T00:00:00Z&view=compact
GET /api/tasks?limit=50&offset=100
```

### `POST /api/tasks` body fields

`prompt` (required, except for a `playbook` launch, see below) and `cwd` (required) plus optional `criteria`, `parentTaskId`,
`agentType`, `modelTier`, `effort`, `model`, `profile`, `claudeAccount`, `chrome`, `issue`, `disableDedup`, `metadata`,
`dependencies`, `autoCloseOnSignal`, `unattended`, `hardCapUsd`, `newWorktree`, `idempotencyKey`, and `playbook`.

`hardCapUsd` (optional, positive finite number) sets a reactive per-run spend
cap in USD. During the 5-second token-scan tick, once the task's observed
`tokenUsage.costUsd` reaches `hardCapUsd`, Kookr records `hardCapTriggeredAt`
and `hardCapObservedUsd`, emits a critical `budget_exceeded` anomaly, and stops
the task with `terminationReason: "supervisor"` (non-recoverable so crash
recovery will not auto-relaunch it). Because usage is observed after turns
complete, one turn may overshoot the cap. Zero, negative, or non-finite values
return `400 {"error", "code": "invalid_hard_cap"}`. Unpriced agents such as
`agy-cli` receive a `launchNote` explaining that enforcement only triggers if a
positive finite `costUsd` is reported.

`newWorktree` (optional, boolean) asks Kookr to create an isolated git worktree
under `<kookrDir>/task-worktrees/<repoBase>-<shortUuid>` on branch
`kookr/task-<shortUuid>` from the repository's base ref (`origin/HEAD`,
`origin/main`, `origin/staging`, `origin/master`, then `main`, `master`, or
`HEAD`) before starting the task. Non-git directories return
`400 {"error", "code": "new_worktree_requires_git_repo"}`, unborn repositories
return `400 {"error", "code": "new_worktree_unborn_repo"}`, non-boolean values
return `400 {"error", "code": "invalid_new_worktree"}`, and git creation
failures return `500 {"error", "code": "new_worktree_failed"}`. If the main
checkout has uncommitted changes, Kookr attaches a `launchNote` warning that
those edits are excluded from the new worktree. The task's prompt guidance
instructs the agent to work directly inside the created worktree rather than
creating a nested one.

`agentType: "opencode"` launches the opt-in opencode agent. It is only
available when the server runs with `KOOKR_OPENCODE_ENABLED=1` and the pinned
opencode binary is present (see [opencode agent](opencode-agent.md)); it is
never chosen by `round-robin` or as an automatic substitute for an unavailable
pinned agent, so it must be requested explicitly.

`profile` (optional, string) selects an opencode worker profile (`scoped-fix`,
`reviewer`, `test-auditor`; see [opencode agent](opencode-agent.md#profiles)).
It is only valid with `agentType: "opencode"`: a non-opencode agent, an empty or
non-string value, or an unknown profile id returns
`400 {"error", "code": "invalid_profile"}` without launching a task. The id is
stored as `metadata.opencodeProfile`, so queued promotion and relaunch launch
with the same profile. A profiled launch skips the generic worktree/delivery
preamble: the caller prepares the checkout and the profile's deliverable gate
defines delivery. The `kookr-spawn --profile <id>` flag maps to this field.

`claudeAccount` (optional, string) runs the task on a named Claude account
(see [Claude accounts](claude-accounts.md)): `host` or a name registered with
`kookr account add`. It is only valid when the task resolves to `claude-code`;
an unregistered name, an empty value or another agent returns
`400 {"error", "code": "invalid_claude_account"}` without launching a task. It
is stored as `metadata.claudeAccount`. Without it, once at least one account
is registered, the task is pinned to the registry default at its first launch. A launch on an account other than `host`
skips the host-only plan-quota admission gate. `kookr spawn --account <name>`
maps to this field.

`chrome` (optional, boolean) turns on Claude in Chrome for the task, the same
as a playbook's `chrome: true`: the task is stored with `metadata.claudeChrome`,
launched with `claude --chrome`, and never rotated off `claude-code` by
plan-quota admission. A non-boolean value returns
`400 {"error", "code": "invalid_chrome"}`; a launch that resolves to another
agent returns `400` with `code: "chrome_requires_claude_code"`. The server
does not pick `claude-code` for you, so send `agentType: "claude-code"` with
it. `kookr spawn --chrome` maps to this field and sets the agent.

`issue` (optional, positive integer) is the issue number an opencode task
closes. A value that is not a positive
safe integer (1 to 9007199254740991) returns `400 {"error", "code": "invalid_issue"}`; a non-opencode agent
returns `400` with `code: "invalid_profile"`. It is stored as `metadata.opencodeIssue` and exported to
the worker's gate as `KOOKR_OPENCODE_ISSUE`, which then requires `Closes #<issue>`
in the commit message. `profile` and `issue` are part of the launch identity:
the same prompt with a different profile or issue is a different task, not a
duplicate.

`playbook` (optional) launches a parsed playbook. Its shape is
`{ "path": "phase.md", "scope": "project", "parameterValues": { "name": "value" } }`.
`path` must be non-empty. `scope` may be `project`, `user`, or `plugin` and
defaults to `project`. These select `<cwd>/.kookr/playbooks`, the user's
configured playbook directory (normally `~/.kookr/playbooks`), or the installed
plugin's `playbooks` directory, respectively. `parameterValues` (optional) is an
object of string values for the playbook's declared parameters; the
`kookr spawn --param key=value` flag maps to it. It may not contain `prompt`.
A playbook launch can take one of two shapes:

- **With `prompt`** (a prompt wrapper). The playbook must declare a required
  parameter named `prompt` and contain `{{prompt}}` in its body; Kookr
  interpolates the request's `prompt` at that placeholder. Otherwise Kookr
  returns `400`, and the error says to omit the prompt and pass the playbook's
  parameters instead, and lists the parameters it declares.
- **Without `prompt`**. Kookr launches the playbook from `parameterValues`
  alone, for example `implement-github-issue.md` with
  `{ "issueSelector": "123" }`.

The selected playbook must exist and parse successfully. A missing or
out-of-scope path, a malformed playbook, a missing required parameter (the error
names it), or a `parameterValues` key that the playbook does not declare
returns `400` without launching a task. When a request has both an undeclared
key and a missing required parameter, the error names the undeclared key, since
it is usually a misspelling of the missing one. Playbook launches require
`idempotencyKey`, which makes retrying an ambiguous request resolve to the
original task. Delivery policy is derived only from the parsed playbook
metadata, so a raw client `deliveryMode` or
`deliveryPolicy` field cannot grant self-advancing delivery.

When a declared dependency is confirmed degraded, `POST /api/tasks` still
creates the task and returns `queued: true`, but the task carries
`launchAdmission.status: "parked"` and no worker is started or counted as
active. The original launch intent is retained so promotion can retry it after
recovery evidence. An `unknown` health result remains fail-open, but cannot
erase a previously confirmed degraded or half-open circuit. A recovery worker
attempt is persisted as `launchAdmission.status: "probing"`; probe failure, or
restart without a live reconciled probe session, re-parks the same task and
idempotency identity only while it remains non-terminal. During startup an
interrupted marker remains `probing` and the circuit reports
`half_open_probe_busy` until its exact expected terminal is reaped. The same
rule applies immediately when direct launch, promotion, or crash recovery
creates a session but its cleanup rejects: the task does not re-park, the
session remains owned and not falsely marked aborted, and the exact marker
survives even if a concurrent terminal transition wins the work outcome.
If timeout wins before the creation callback, the same exact preallocated
marker and busy circuit remain durable with zero session rows; a late callback
links and reaps that session before reconciliation can settle the owner.
When owner-controlled cleanup proves physical absence, it settles the circuit
and clears a terminal task's marker immediately. If cleanup, creation, or
circuit settlement remains unresolved, runtime reconciliation or startup
releases the retained fence only after physical absence is proven. Thus
`probing` alone does not mean a worker is live or uncertain. Explicit deletion
returns `409 task_cleanup_in_progress`, bulk
deletion/pruning skip these cleanup owners, and reopen is refused until
settlement. A live
reconciled probe clears its marker as successful unless confirmed degradation
recorded at or after that probe began still controls the circuit. Capacity-only waits use
`reason: "half_open_waiting_for_capacity"` and are queued, not reported as
dependency-parked launch rejections.

Prompt-dedup and idempotent replay responses preserve `queued`, `parked`, and
`dependencyAdmission` metadata. Root `parked: true` is present only for
dependency-blocked/no-slot admission; a half-open capacity wait keeps
`queued: true` plus `dependencyAdmission` without root `parked`. The compact
task list preserves the backward-compatible safe `launchIntent` pins
(`schemaVersion`, `agentType`, `model`, `effort`) while redacting prompt, cwd,
project, dependency, Ralph, and idempotency fields; fetch `GET /api/tasks/:id`
for the full intent. In `GET /api/health`,
`capacity.pendingQueueDepth` counts launchable pending work while
`capacity.parked` reports dependency-blocked/no-slot work separately; a
`half_open_waiting_for_capacity` task is counted only in the launchable queue.
The same health payload exposes the diagnostic snapshot under
`launchDependencies`: legacy totals/rollups plus
optional `totalConfirmedDegradedTasks`, `totalConfirmedFindings`,
`totalUnknownTasks`, and `totalUnknownFindings` (each omitted when zero), optional
`dependencyStates`, and optional
`parkedTasks`. `capacity.parked` is the compact capacity-oriented parked
backlog; `launchDependencies.parkedTasks` carries dependency reasons and live
circuit context.

`autoCloseOnSignal` (optional, boolean) opts the task into auto-completion after
its agent's `completion_ready` signal has been pending for the configured
Auto-close delay (the `autoCloseCompletionReadyDelayMin` setting, default 30
minutes) (see
[`POST /api/tasks/:id/signal`](#post-apitasksidsignal) and the
[Auto-Close on Completion Signal](./auto-close-on-signal.md) reference). A
non-boolean value returns `400`. When omitted, the task **inherits the policy of
its `parentTaskId`**, so the behavior propagates down self-continuation chains;
set it explicitly to `false` to opt a successor out.

`unattended` (optional, boolean) marks the task as autonomous — launched with
nobody watching to answer an interactive prompt. When `true`, the spawned Claude
Code agent's injected `--settings` gain permission `deny` rules for interactive
tools (`AskUserQuestion` and equivalents), so a blocking call fails fast and the
task is flagged **operator-needed** (`operatorNeeded` on the task, surfaced in the
tasks API and dashboard) instead of hanging forever. A non-boolean value returns
`400`. Omitted/`false` ⇒ attended, unchanged behavior. See issue #1562.

`cwd` must name an existing directory on the server's machine — it is
validated before any task record or session is created, and a missing or
non-directory path returns `400 {"error", "code": "invalid_cwd"}` with the
offending path in the message.

`effort` (optional, string) sets the reasoning-effort level for *this one task*,
overriding the per-agent-type default (see [Reasoning effort](#reasoning-effort)).
It is validated against the **resolved** agent's allowed set — `round-robin`
resolves to a concrete agent first — and an invalid level returns
`400 {"error", "code": "invalid_effort"}`. Allowed levels:

- `claude-code`: `low`, `medium`, `high`, `xhigh`, `max`
- `codex-cli`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`
- `opencode`: none (it has no Kookr-side effort levels; any `effort` is rejected)

The selected model can narrow that set. `gpt-6-astra` accepts `low`, `medium`,
`high`, `xhigh`, `max`, and `ultra`; `none` and `minimal` are rejected.

Omitting `effort` falls back to the per-agent-type setting. For `codex-cli`,
missing or empty `agentEffort` maps pass no effort override (model-native
default). Codex model selection defaults to `gpt-5.6-sol` and can be overridden
with `KOOKR_CODEX_MODEL`. The `kookr-spawn --effort <level>` flag maps to this
field. The dashboard Launch dialog and Quick Launch send the same field
when the operator picks an effort there.

`model` (optional, string) pins the model for *this one task* (#1518). Validated
against the **resolved** agent's known-model allowlist after any `round-robin`
resolution; an invalid id returns `400 {"error", "code": "invalid_model"}` with
no silent fallback. Allowed base ids for `claude-code`:

- `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-6`,
  `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`,
  `claude-opus-4-6`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`,
  `claude-sonnet-4-6`, `claude-haiku-5-5`, `claude-haiku-4-5`
- dated suffixes of those bases (e.g. `claude-haiku-4-5-20251001`) are also
  accepted

For `codex-cli`, the accepted raw pin is `gpt-6-astra`. `grok-build` rejects a
raw per-task `model` pin (use `modelTier` for portable policy or the
agent-specific environment setting). `opencode` takes a free-form
`provider/model` id (for example `deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214`),
validated by shape only: a provider segment, then one or more model segments,
no whitespace, shell metacharacters or `..`, at most 200 characters.
Omitting `model` leaves the agent
CLI / env default unchanged. The `kookr-spawn --model <id>` flag maps to this
field. The dashboard Launch dialog and Quick Launch send the same field
when the operator picks a model there. Resolution order for both `effort`
and `model`: **per-task override → per-schedule value → global agent-type
default → unset**.

`modelTier` (optional) is a provider-neutral model intent. The only current
value is `small`, which resolves after Kookr has selected the final agent:
Claude Code → `claude-haiku-4-5`, Codex CLI → `gpt-5.6-luna` with `high`
reasoning, Grok Build → `grok-4.6`, opencode →
`deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214`. It cannot be combined with raw `model` or
`effort` pins. A schedule can persist the same field while omitting `agentType`,
so every fire follows the live Kookr default and then resolves the matching
small target. Codex tier launches require the Kookr Codex fork's per-task model
capability; a stock or older Codex binary is rejected instead of silently
running its default model.

`idempotencyKey` (optional, string, ≤200 characters — issue #1526 Phase B)
protects a retried request from creating a duplicate task. It is a *different*
mechanism from the existing prompt+cwd+agentType dedup (`disableDedup` /
`metadata.intent`): that dedup is defeated whenever the prompt varies between
attempts — for example a spawn helper that embeds a fresh random branch
suffix in the prompt on every call. An idempotency key instead identifies the
logical *request*, independent of its prompt content.

- The first `POST /api/tasks` carrying a given key runs normal launch handling:
  it either creates the task (`201`) or returns an active prompt duplicate
  (`200` with `{ "task", "duplicate": true }`).
- Any later request with the SAME key — including one racing concurrently with
  the first — returns the same task and the same outcome. Created-task replays
  use the flattened task shape plus `"idempotentReplay": true`. Prompt-duplicate
  replays preserve the `{ "task", "duplicate": true }` shape and also include
  `"idempotentReplay": true`, so an interactive client can repeat its duplicate
  confirmation flow after restarting. No new task is created by the replay.
- If the task the key resolved to is **terminal** (`completed` / `terminated`
  / `cancelled`) but has **zero sessions** — it was queued at the concurrency
  cap and then reaped, cancelled, or TTL-expired before ever launching an
  agent — it is treated as if the key had never been claimed: the stale entry
  is dropped and the request launches fresh. **Exception (issue #1588):** if
  that zero-session terminal task carries a `disposition` (a pre-session
  prune — launch timeout / launch error / stale-open-launch), it **is**
  replayed, so the retry returns the disposed task with its reason visible
  instead of silently creating a sibling. A terminal task that *did* run (at
  least one session) is still replayed too, since re-launching it would
  duplicate work that already happened.
- An empty string or a key over 200 characters returns
  `400 {"error": "idempotencyKey must be ..."}`.
- If a launch fails **before a task record is created** (validation error,
  backpressure rejection), the reservation is released so a retry with the same
  key is treated as fresh. If it fails **after the task was created** (ordinary
  adapter launch error or hard launch timeout), the task is disposed (issue
  #1588) and the key is finalized to it, so a same-key retry returns that
  disposed task as an idempotent replay rather than creating a sibling. A
  half-open dependency probe that times out before `onSessionCreated` is the
  safety exception: it stays `inProgress` with its exact preallocated
  `probing` marker (and may temporarily have no session row), because the
  physical create can still complete late. That callback links and reaps the
  exact session; runtime reconciliation settles the marker after absence is
  proven.
- **Durability is best-effort, not absolute.** Reservations live in a ledger
  (`idempotency-ledger.json` under the Kookr data dir, with a configured TTL
  and a 24h default — a key past its TTL is treated as never seen) that is
  written to disk once launch handling has resolved to a task. Three caveats:
  1. A crash strictly inside the create→persist window (memory-only pending
     reservation, never yet written) loses that one in-flight reservation —
     a retry issued after that specific crash can create a duplicate.
  2. Once a task exists, persisting its ledger entry is best-effort: a disk
     write failure (full disk, permissions) is logged loudly server-side but
     never fails the request — the caller still gets its successful task, and
     same-process replay stays protected via the in-memory entry, but that
     entry is not guaranteed to survive a subsequent restart until the next
     successful write.
  3. A corrupt on-disk ledger file is quarantined and the ledger restarts
     empty, resetting idempotency protection for every previously-finalized
     key (server-log warning only, no other alerting).
- Omitting `idempotencyKey` leaves behavior exactly as before. The
  `kookr-spawn --idempotency-key <key>` flag maps to this field.

For the full client contract — how to reconcile an ambiguous outcome (a timeout
or 5xx where the task may or may not exist), and the recommended 429/503 retry
policy — see the [Spawn Contract](./spawn-contract.md).

### `POST /api/tasks/:id/complete`

A [supervisor endpoint](#supervisor-surface): gated by `KOOKR_SUPERVISOR_TOKEN`
when set, and every outcome is attributed via the optional `X-Kookr-Actor`
header into `audit.jsonl` (see [Actor attribution and the supervisor
token](#actor-attribution-and-the-supervisor-token)).

Non-destructive way to mark a finished task terminal, distinct from
`DELETE` (which removes the task) and from cancel/kill (which carries
abort semantics). Transitions an `inProgress` task to `completed` and
tears down its idle agent session through the same lifecycle handler the
dashboard's complete action uses, so projections, the schedule service,
and the coordinator all observe the terminal state. History is preserved.
The route uses the saved **Clean worktrees on completion** setting; when it is
enabled, eligible task worktrees and branches are cleaned up asynchronously
after the task is completed. The route does not provide a per-request override;
use the dashboard's completion dialog when an individual task needs a
different cleanup choice.

This is the safe path for an operator — or an orchestrating agent cleaning
up its own finished helper tasks — to clear a task that has delivered its
work but whose session is still alive (issue #691). A task completed this
way carries no completion digest, so it never surfaces as an actionable
`done_not_cleared` finding, yet it is terminal and leaves the default
actionable list like any other completed task.

Success returns `200 {"ok": true, "task": {...}}` with the task now
`completed`.

- `inProgress` → `completed`, and a `terminated` task (dead sessions
  awaiting acknowledgement) is also acked to `completed`.
- Idempotent: an already-`completed` or deliberately `cancelled` task
  returns `200 {"ok": true, "alreadyTerminal": true}`; a concurrent
  double-complete resolves to the same no-op rather than an error.
- Unknown id returns `404`.
- A task that never started (`open`/`pending`) returns
  `409 {"code": "not_in_progress"}` — delete or cancel it instead.
- A task with an active Ralph loop returns
  `409 {"code": "ralph_loop_active"}` — cancel it to stop the loop.
- Remote-owned `shared:` ids return `403`.

Worktree-lease release and pending-task promotion run on the periodic
reconcile/liveness pass rather than inline (the lease service and adapter
registry are not wired into the route layer — same as `DELETE`); the
dashboard's WebSocket complete action does both inline.

### `POST /api/tasks/:id/claude-account`

A [supervisor endpoint](#supervisor-surface), gated like
`POST /api/tasks/:id/reopen`. Body: `{"account": "<name>"}`, where the name is
`host` or a registered [Claude account](claude-accounts.md). It is what
[`kookr account switch`](./cli.md#kookr-account) calls. The dashboard runs the
same command over its WebSocket (`switchClaudeAccount`, owner connections
only), so it needs no supervisor token.

The account is pinned on the task (`metadata.claudeAccount`). A task that is
`inProgress` is relaunched in place: it moves to `pending` with a resume
request, its live sessions are stopped (their status becomes `aborted`), and
promotion relaunches it with `claude --resume <id> --fork-session` on the new
account. The switch keeps the task's worktree leases and issue claims and
never cancels it; if the relaunch then fails, promotion cancels the task as for
any failed launch (`relaunch_failed` below). The response waits for that launch
attempt. Any other status only
changes the pin, which the next launch uses.

Success returns `200 {"ok": true, "outcome", "from", "to", "task"}`, where
`outcome` is:

- `relaunched`: the running task was relaunched on the new account.
- `queued`: its agent was stopped but no slot was free; it relaunches when one
  frees (`task.status` is `pending`).
- `pinned`: the task was not running; the new account applies at its next launch.
- `unchanged`: the task was already pinned to that account.

Error responses:

- Unknown id returns `404`; a `shared:` id returns `403`.
- A missing or empty `account`, or an unregistered name, returns
  `400 {"error", "code": "invalid_claude_account"}`.
- `409 {"error", "code"}` when the switch is refused: `not_claude_task`,
  `ralph_loop_active`, `not_resumable` (a running task with no recorded
  conversation, or whose transcript is gone, so a relaunch would start over
  from the prompt), `task_cleanup_in_progress`, `task_changed` (the task
  changed state during the switch, or after its agent was stopped ended
  neither running nor queued), or `relaunch_failed` (the agent was stopped but
  the relaunch failed and cancelled the task; the error carries the launch
  error).

The resume request of a `queued` task is held in server memory, as for
`/reopen`: a task still `pending` when the server restarts launches fresh.

Every call that reaches the command writes a `task.claudeAccountSwitch` row to
`audit.jsonl` with `taskId`, `account`, `outcome`, the actor, and `from`,
`status`, `code` and `error` when they apply.

### `POST /api/tasks/:id/reopen`

A [supervisor endpoint](#supervisor-surface): gated by `KOOKR_SUPERVISOR_TOKEN`
when set, like `POST /api/tasks/:id/complete`. It runs the same `reopenTask`
lifecycle command as the dashboard's Reopen button and the WebSocket
`reopenTask` message (issue #3671), and is what [`kookr reopen`](./cli.md#kookr-reopen)
calls.

A `completed`, `terminated`, or `cancelled` task is re-queued as `pending` and
promoted at once when an active slot is free. The response waits for that
launch attempt. Success returns
`200 {"ok": true, "task": {...}, "resume": {...}}`. `task.status` is `pending`
when the task is still queued, and `resume` says what the relaunch does with
the task's prior conversation:

- `{"mode": "resume", "conversationId": "<id>"}`: the relaunch continues
  that provider conversation (`claude --resume <id> --fork-session` for Claude
  Code). For opencode the report adds a `caveat`: opencode resolves the id
  against the task's own session database at launch and starts fresh if the
  session is gone from it (a finished task's data is pruned after 24 hours by
  default).
- `{"mode": "fresh", "reason": "..."}`: the relaunch starts from the original
  prompt by design. This happens for a task with an active Ralph loop, because
  every iteration is a fresh context.
- `{"mode": "not_resumable", "reason": "..."}`: the relaunch starts from the
  original prompt because the conversation cannot be continued. Reasons: no
  session recorded a provider conversation id (the agent never reported
  `SessionStart`, or the hook event was lost), the recorded Claude Code
  transcript no longer exists, or the agent type (Codex CLI, Grok Build) does
  not support resume.

Optional body `{"note": "<text>"}` (issue #4227): the note is trimmed and
stored as the task's `reopenNote` once the reopen is accepted (a refused
reopen leaves the task's note unchanged). A fresh relaunch puts it in front of
the original prompt; when this reopen resumes the conversation, the note starts
the first message typed into it (once: later resumes do not repeat it). It
stays on the task for later relaunches that replay the prompt, and a later
note replaces it. An empty body, or one without `note`, means no new note and
keeps a stored one. `{"note": null}` (issue #4265) clears the stored note and any
pending request to send it to a resumed conversation, so this relaunch and later
ones carry no note; like a new note, it takes effect only once the reopen is
accepted. A body that is not a JSON object, or a `note` that is neither `null`
nor a non-blank string of at most 8000 characters, returns
`400 {"error": "...", "code": "invalid_reopen_note"}` before the task is
touched. The response's `task.reopenNote` shows the note the relaunch carries.

In all three cases the task is reopened. The resume request is held in
server memory only, so a task still `pending` when the server restarts
launches fresh.

`resume` is decided before the launch, and the first launch attempt uses up
the resume request. If that attempt fails without cancelling the task, the
response is still `200` with `"mode": "resume"`, but the later retry starts
fresh from the original prompt. This happens, for example, when a failed
dependency-recovery probe puts the task back in the pending queue.

Each call that reaches the reopen command (past the token and `shared:`
checks) is recorded as a `task.reopen` row in `audit.jsonl`, whether it
reopens the task or is refused, attributed through `X-Kookr-Actor` (see
[Actor attribution](#actor-attribution-and-the-supervisor-token)). The row
always carries `outcome`. A reopened task's row adds `status` and
`resumeMode`. A refused call's row adds `error`, plus `code` when the refusal
is a 409 (for example `task_not_terminal`). An unexpected server error
(HTTP 500) writes no row.

Error responses:

- Unknown id returns `404`.
- A task that is not terminal (`open`, `pending`, `inProgress`) returns
  `409 {"code": "task_not_terminal"}` and nothing is launched.
- A task whose dependency-probe cleanup is still settling returns
  `409 {"code": "task_cleanup_in_progress"}`.
- A relaunch that fails and cancels the task with a `launch_failure` receipt
  returns `409 {"code": "reopen_launch_failed"}`, with the launch error in
  `error`.
- Remote-owned `shared:` ids return `403`.

### Interrupted tasks: `/api/interrupted-tasks`

After a crash or reboot, startup recovery leaves the tasks it would have
relaunched stopped and parks them in one batch, then asks the operator once
whether to resume them (issue #4215; `KOOKR_INTERRUPTED_TASKS=auto` restores
the old relaunch-at-once behaviour). The question is a Kookr-originated ask
(`AskRecord.system = "interrupted-tasks"`): it reaches Telegram, the dashboard
card and Lucy. The batch lives in `<data dir>/interrupted-tasks.json` and
survives a restart.

- `GET /api/interrupted-tasks` returns `{ "batches": [...] }`: the pending
  batch, if any, and the 20 most recently decided ones. Each task in a batch
  carries `mode`: `resume` (it continues its conversation) or `fresh` (it has
  none and can only restart from its prompt).
- `POST /api/interrupted-tasks/ask` with `{ "taskIds": [...] }` (1–50 ids)
  parks already-stopped tasks and asks about them. Running or unknown tasks are
  returned in `refused`. A batch already pending absorbs the new tasks, and its
  question is sent again. Returns `{ "batch", "refused" }`, or `409` when no
  task could be parked.
- `POST /api/interrupted-tasks/:batchId/decide` with
  `{ "choice": "resume" | "resume_all" | "leave" }` decides a pending batch:
  - `resume` reopens the tasks with a conversation (`POST /api/tasks/:id/reopen`
    semantics, so each continues its conversation) and leaves the others stopped.
  - `resume_all` also restarts the others from their original prompt.
  - `leave` relaunches nothing.

  Returns `{ "batch" }` with one outcome per task, or `404` when no pending
  batch has that id. A task is `skipped` when it changed since it was parked, no
  longer exists, or a running or queued task has the same prompt. While the outcomes are
  being applied the decision carries `applying`; a restart that interrupts it
  finishes the remaining tasks with the same choice (issue #4294).

With no answer by the deadline (`KOOKR_INTERRUPTED_TASKS_TIMEOUT_MIN`, default
10), the batch is decided as `resume`, never `resume_all`. A restart from the
original prompt re-grants whatever that prompt authorized, so it needs an
explicit yes. Both POSTs are supervisor-gated like `/reopen`. The CLI is
`kookr interrupted status|ask|decide`.

### `POST /api/tasks/:id/signal`

Raise a non-blocking agent → user signal for a task. The motivating case is
`completion_ready` — the agent declaring it believes the task is done (raised via
[`kookr signal`](./cli.md)).

Body:

- `kind` (required; currently `completion_ready`)
- `note` (optional string; secrets are best-effort redacted and over-limit notes
  are visibly truncated)
- `signalId` (optional string, ≤200 chars) — client-generated idempotency key
  for the durable signal outbox (issue #1541). When supplied, a re-POST of the
  same id returns `200` with `"idempotentReplay": true` without re-firing
  outcome hooks or churning `raisedAt`.

- Success returns `200 {"ok": true, "signal": {...}, "truncated": <bool>}`
  (plus `"idempotentReplay": true` on a pure `signalId` replay).
- The signal is stored on the task (`pendingSignal`) and surfaced in the
  dashboard (banner + emphasized **Complete** button). Dismiss via the
  `dismissAgentSignal` WebSocket message; it is also cleared on terminal
  transitions.
- Unknown id returns `404`; a terminal task returns `409`
  (`{"code": "task_terminal"}`); a malformed body or bad `kind`/`note`/`signalId`
  returns `400`; remote-owned `shared:` ids return `403`.
- Offline agents should write-behind via the [signal outbox](./signal-outbox.md)
  rather than treating a connection failure as a task failure.

**Lesson-decision gate (issue #1538 / #1868).** For `kind: "completion_ready"`,
when the task has launched sessions and neither a `kb remember` /
`kookr lesson remember` write nor an explicit `No generic KB lesson:` skip
appears in its PreToolUse Bash hook trail, the server returns `409` and does
**not** record the signal. Response `code` is
`lesson_decision_required` when at least one session hook log is on disk, or
`lesson_decision_hooks_missing` when every session log is absent (pruned,
rotated, or never written) — still fail-closed, but a distinct diagnosis for
operators. Body also includes `decision`, `hint`, `counts`, `missingLogs`, and
`sessionsScanned`. Fail-open when the task has 0 sessions, `kookrDir` is unset,
or `KOOKR_LESSON_DECISION_GATE=0|false|off|no`. See
[lesson-decision-gate](./lesson-decision-gate.md). Human Complete
(`POST /api/tasks/:id/complete`) is not gated.

**Merge-required gate (issue #1836).** For `kind: "completion_ready"`, when the
task holds merge authority (TERMINAL-STATE CONTRACT `mergeAfterImplementation=true`,
playbook param, or explicit `mergeRequired` / `terminalState: "merged-pr"` stamp)
and the hook trail shows a PR was opened (`gh pr create`) without merge
verification and without a `PR-BLOCKER:` marker, the server returns `409` with
`{"code": "merge_required", "hint": "…", "prNumbers"?: [...], "evidence"?: {…}}`
and does **not** record the signal. Verification prefers live
`gh pr view <n> --json mergedAt` (non-null) and falls back to a trail merge
command when `gh` is unavailable. Ordinary open-PR review-gate tasks are
unaffected. Kill-switch: `KOOKR_MERGE_REQUIRED_GATE=0|false|off|no`. Fail-open
when `kookrDir`/hooks dir is unset. See
[merge-required-gate](./merge-required-gate.md). Human Complete is not gated.

**Auto-close.** When the task opted into the policy (`autoCloseOnSignal` — set at
launch or inherited from its parent; see
[Auto-Close on Completion Signal](./auto-close-on-signal.md)), a `completion_ready`
signal starts the configured auto-close grace period (the **Auto-close delay**
setting `autoCloseCompletionReadyDelayMin`, default 30 minutes). The response
includes `"autoClosed": false`, `"autoCloseScheduled": true`, and
`"autoCloseAfterMs"` (the live configured delay in milliseconds) for active
non-Ralph tasks whose policy allows delayed close. When the signal becomes
stale, the lifecycle timer completes the task through the same lifecycle as
`POST /api/tasks/:id/complete`, freeing an active slot and promoting the next
pending task. Active Ralph loops are not swept by delayed auto-close; their
signals remain recorded for the Ralph-aware lifecycle path. Completion failures
do not fail the signal call — the signal remains recorded for manual review.

### `GET /api/tasks/completion-ready/stale`

Lists active tasks whose `completion_ready` signal is older than the configured
threshold. The endpoint is used by operators and cleanup tooling to distinguish
signals that can be auto-closed from signals that still require manual action.

Query parameters:

- `thresholdMs` (optional): minimum signal age in milliseconds. Defaults to one
  hour.

Success returns `200` with schema
`{"schema":"stale-completion-ready-tasks.v1","count":<number>,"tasks":[...]}`.
Each entry includes the task, the stored signal, `ageMs`, `canAutoClose`, and,
when `canAutoClose` is false, `manualActionRequiredReason`.

### `POST /api/tasks/completion-ready/ack-all`

A [supervisor endpoint](#supervisor-surface) (issue #1526 Phase B): completes
every task currently listed by
[`GET /api/tasks/completion-ready/stale`](#get-apitaskscompletion-readystale)
in one call — the "drain the backlog" verb for an operator or supervising
agent who needs to unblock several wedged `completion_ready` tasks at once
instead of calling `POST /api/tasks/:id/complete` one id at a time.

Body (all fields optional):

- `force` (boolean, default `false`): when `false`, only entries the GET
  endpoint reports as `canAutoClose: true` are completed. When `true`, every
  stale entry is completed regardless of auto-close policy — an explicit
  "unlock everything" escape hatch.
- `thresholdMs`: same meaning as the GET endpoint's query parameter (minimum
  signal age in milliseconds; defaults to one hour).

An empty or omitted body is valid and defaults to `force: false`.

Success returns `200`:

```json
{
  "force": false,
  "results": [
    { "taskId": "abc123", "outcome": "completed", "status": "completed" },
    { "taskId": "def456", "outcome": "already_terminal", "status": "cancelled" }
  ],
  "summary": {
    "matched": 2, "completed": 1, "already_terminal": 1,
    "partial_ralph_completion": 0, "invalid": 0, "not_found": 0, "failed": 0
  }
}
```

`outcome` per task is one of `completed`, `already_terminal`,
`partial_ralph_completion` (an active Ralph loop ends its current iteration
only — see `POST /api/tasks/:id/complete`), `invalid`, `not_found`, or
`failed` (unexpected error; see `error`). Each completion is audited
individually (`task.complete` rows via the same path
`POST /api/tasks/:id/complete` uses) plus one summary
`task.completionReadyAckAll` audit row for the whole call, all carrying the
resolved actor.

**Pacing.** Unlike the background TTL-escalation sweep (which spaces
completions across ticks to avoid a snapshot-broadcast storm — see
`docs/reports/` issue #1526 Phase A), this endpoint acts immediately on every
matched task within the request: a supervisor call needs a complete per-task
result set back in one response. It still broadcasts the dashboard snapshot
only once for the whole batch, not once per task.

### Avatar speech (`POST /api/tasks/:taskId/speak-summary`, `POST /api/agents/:agentId/speak`)

Both routes return the spoken clip (`text`, `audioBase64`, `mimeType`, `durationMs`, `usedFallback`, `llmMs`, `ttsMs`, `cached`) plus per-response fields that are never cached:

- `clipId`: unique id of this delivery (new on every response, cache hits included); joins `lucy-interactions.jsonl` with the browser `lucy_*` events.
- `rawText` (optional): the wording before the speakable-text rewrite; present only when the rewrite changed it.
- `subject` (optional, issue #3605): display title of the task the message was about, for the avatar panel's message list. It is redacted exactly like the spoken wording (secret-shaped runs become `[redacted]`, prompt delimiters become `[delimiter]`), flattened to one line and at most 80 characters. Absent when the task has no title. The `said` record in `lucy-interactions.jsonl` logs the same text as `taskName`, so the log is never less redacted than `subject`.

When `usedFallback` is true, the template wording was spoken instead of a model summary, and the avatar panel's message list marks that message "template". `fallbackReason` says why: `no-llm-client` (no model configured), `timeout` (the call failed: it timed out, the provider returned an error, or no model was called; see below), `empty` (no text came back, or the provider's response could not be read), `schema-violation` (the reply was not the expected JSON), `validator-reject` (the summary was too long) or `denylist` (it read as an instruction to the operator). It is `null` when the model's summary was used. The task-summary route has carried it since issue #3631. The `said` record in `lucy-interactions.jsonl` stores it as `fallbackReason` for both routes.

`timeout` is broader than its name. Besides a call that timed out, it covers any other provider error (an auth failure, a rate limit, a server error) and three cases where no model was called at all: the circuit breaker in front of the model was open, the process-wide budget of provider attempts was used up, or every provider was paused after an auth failure. The server log tells these apart: look for the `[llm]` warning lines logged at the same time (`Circuit breaker open`, `attempt budget exhausted`, `paused ... after auth failure`).

When several providers are configured, they are tried in order, and the reason comes only from the last provider reached before Kookr gave up; earlier failures do not change it. A skipped provider (paused after an auth failure, or refused by the attempt budget, which also ends the chain) records a failure like any other, so when it is the last one tried the reason is `timeout`. So a timeout on the first provider followed by an empty reply from the second is logged as `empty`, while an empty reply from the first followed by a timeout, an error or a skip on the second is logged as `timeout`. The `[llm]` warning lines name each provider's failure.

The spoken fallback wording never reads a long or cut-off title aloud: a title is spoken only when it is at most 6 words, at most 48 characters, not cut with `...` or `…`, and holds nothing the speakable rewrite would change (identifiers, paths, hashes, issue numbers). Otherwise the sentence says "This task" ("This task needs your input."). `subject` still carries the full (80-character) title.

## Issue Claims

Present by default (`KOOKR_ISSUE_CLAIMS` is on unless set to `0`, `false`, `off` or `no`); with the flag off all three routes return `404` and clients proceed as pre-lock (RFC `rfc-issue-ownership-lock`).

| Endpoint | Description |
| --- | --- |
| `POST /api/issue-claims` | Atomically claim an issue for a task (`{repo, number, taskId, sessionId?, force?}`); `409` with a decorated owner block when held |
| `GET /api/issue-claims?repo=&number=` | List claims (one when `number` given) with `doing`/`lastActivityAt`/`ageMs` |
| `DELETE /api/issue-claims` | Holder-checked release (`{repo, number, taskId}` in the JSON body); `403` if not owner |

## Agent Asks (`kookr ask`)

An agent asks the operator a multiple-choice question over Telegram; the answer is recorded once and typed back into the asking task's session. Design: `docs/rfc/rfc-kookr-ask.md`. Available only when Telegram remote chat is configured; otherwise `POST` returns `503 {"code":"not_configured"}`, `GET /api/asks` returns an empty list, and nothing is written to disk. The operator can answer in two places, and both write the same record: on Telegram (allowlisted user), or in the dashboard, where Lucy (the avatar panel) shows and reads out the same question (WebSocket `operatorAsks` / `answerAsk`, owner connections only). Each answer sent from the dashboard, accepted or refused, is recorded in `<kookrDir>/audit.jsonl` as `ask.dashboardAnswer` (ask id, the choice's index, `text` or `decline`, the outcome; never the answer text). Whichever answers first wins; the other side is updated (the Telegram message is edited to "Already answered in Kookr", Lucy's card shows "Answered on Telegram"). There is deliberately **no** HTTP route that records an answer, so an agent cannot answer its own question.

| Endpoint | Description |
| --- | --- |
| `POST /api/asks` | Create an ask: `{taskId, question, options[2..4], context?, links?, timeoutSec?, idempotencyKey?, allowText?}`. `links` is at most 2 `{url, label?}`: `url` is `https://`, at most 500 characters, with no user name, password or credential-looking text; `label` is the button text, one line of at most 40 characters (default "Open link"). `201` with `{ask, deduped:false, redacted[]}`; `200` with `deduped:true` when a *pending* ask for the same `(taskId, idempotencyKey)` exists. Errors: `400 invalid`, `404 unknown_task`, `409 terminal_task`, `422 redacted_option`, `429 rate_limited` (`scope`: `task_pending`/`task_hourly`/`global_hourly`), `502 delivery_failed`, `503 not_configured` |
| `GET /api/asks?taskId=&state=` | List asks (newest first) plus the enforced `limits`. `state` is `pending`, `answered`, `expired` or `cancelled`. Each ask also carries `taskName` (the task's short, redacted title; absent when it has none) and `taskEnded` (see below) |
| `GET /api/asks/:id` | One ask. `state`, `answer` (`{kind:"option",index,label}` or `{kind:"text",text}`), `resolution` (`answered`, `expired`, `cancelled`, `delivery_failed`, `dismissed` (the operator chose "Don't answer" in the dashboard; `state` is `cancelled`); `task_gone` only on records from before issue #3926) and `taskDelivery` (`delivered`/`failed`/`skipped`) tell a waiting CLI what happened. `skipped`: the answer is recorded but nothing was typed, because the task had ended or was relaunched in a fresh session by then. `?wait=1` marks the read as a `kookr ask --wait` poll: an answer given within 10 s of such a poll is not typed into the session, because the CLI prints it. The marked poll that reads it sets `taskDelivery: delivered`. If no marked poll reads it within 15 s, it is typed after all (issue #3824). Until then `taskDelivery` is absent. Like the list, it carries `taskName` and `taskEnded` |
| `POST /api/asks/:id/cancel` | Cancel a pending ask (edits the Telegram message); `409` when it is no longer pending. Optional body `{ callerTaskId }`: the task that asked, another run in the same playbook chain, or the operator (no `callerTaskId`) may cancel; any other task gets `403` (`not_asker`). Kookr's own questions are never cancelled here (`403`, `system_ask`) |
| `POST /api/asks/:id/speak` | Lucy's voice for a pending ask, in at most 25 words: who is asking, the question (cut at the end of a sentence or between two words when it is long) and that the choices are on her card, for example "The task Billing migration needs your input: Run the table rename on production now? Three choices are on my card." The choices and the longer `context` are not read out. Returns the same shape as the other speak routes (`text`, `audioBase64` WAV, `durationMs`, `clipId`, `subject?`). `404` unknown ask, `409 not_pending`, `503 tts_not_configured`, `502 tts_failed` (after one retry when the speech service timed out). A request for a pending ask also records the sentence as something Lucy said unprompted, before the clip is made (the dashboard writes the words when no clip comes back), so her next turn knows about it. Does not change the ask |

A question Kookr asks itself (`system` set, such as the question about interrupted tasks after a restart) can also carry `defaultOption` (the label of the option Kookr applies if nobody answers, declared when the question is created) and `expiryOutcome` (one short sentence Kookr wrote when it applied the default, for example "No answer, so the 4 tasks were resumed."; the question then ends `expired`). Both are written by Kookr's own code only: `POST /api/asks` ignores them, so a task cannot claim what was done. `GET /api/asks`, `GET /api/asks/:id` and the `operatorAsks` message carry them when set; records from before these fields existed have neither.

`taskEnded` is `true` when the task that asked has ended (completed, terminated or cancelled) or no longer exists: nothing is waiting on that answer, and the question is only a request for the operator's opinion. It is `false` while the task is still going. `GET /api/asks`, `GET /api/asks/:id` and the `operatorAsks` WebSocket message carry it and `taskName`; `POST /api/asks` and `POST /api/asks/:id/cancel` do not. A client that does not get the field (an older server) should read it as "a task may be waiting".

Question and context text is credential-scrubbed (matched secret spans — known key prefixes, PEM private keys, auth/cookie headers, and `key=value` / `key: value` secret assignments — are replaced in place with `[REDACTED]` and any changed field is listed in `redacted`; ordinary prose mentioning words like `tokens` or `secret` passes through unless immediately followed by `:` or `=`). Defaults: 30 min timeout (30 s..7 d), at most 4 options of 48 characters, 6 per hour per task and 20 per hour globally. Open asks per task are counted in two groups (issue #3966): at most 3 with a timeout of 2 h or less, and at most 10 with a longer timeout. `GET /api/asks` returns these limits as `limits.maxPendingPerTask`, `limits.maxLongLivedPendingPerTask` and `limits.longLivedAfterSec`.

Every route that returns an ask (`POST /api/asks`, the list, `GET /api/asks/:id` and `POST /api/asks/:id/cancel`) includes `sessionId` when the ask has one: the id of the task's tmux session at the moment it asked. The answer and the expiry notice are typed only into that session, or into a session that resumed its conversation (crash recovery, operator Reopen). If the task was relaunched into a fresh session and that session is live, nothing is typed: the answer is recorded and the ask ends `answered` with `taskDelivery: skipped`, the same as when the task itself has ended. If no session is live yet when the answer arrives (for example a Reopen still waiting for a worker slot), the answer is recorded but not typed in (`taskDelivery: failed`). A deduped `POST` (same pending `(taskId, idempotencyKey)`) from a fresh session moves `sessionId` to that session. `sessionId` is absent on older records and when the task had no live session at ask time; those asks are typed into whatever session is live.

## Wisdom review

The monthly blind review of the wisdom store (issue #4316, slice M4); see [wisdom-store](wisdom-store.md#review-and-delivery). Both routes answer `503 {"code":"disabled"}` when `KOOKR_WISDOM_REVIEW=0`.

| Endpoint | Description |
| --- | --- |
| `GET /api/wisdom-review` | The latest review (open, else the latest closed): `month`, `state` (`sending`, `open`, `submitted`, `skipped`, `undelivered`), `rated`, `total`, `deadline?`, `telegram` (`pending`, `sent`, `unavailable`, `failed`) and `telegramError?`; plus `reportsDir`, `reviews` (how many records), `skipStreak`, `paused` (`{since, reason}`, `"unreadable"` or `null`), `lastStart` (the last review start: `{at, month, status, error?}`, or `null`) and `problems` (record files that could not be read). It carries no claim and no entry; due reviews are closed in the answer only, nothing is written. |
| `POST /api/wisdom-review/start` | `{dryRun?: boolean}`. Not supervisor-gated, like `POST /api/asks`: the scheduled task that calls it has no supervisor token, and a second start in a month does nothing. Creates this month's review and sends it, or says why not: `{status: "started" \| "dry_run" \| "already_exists" \| "review_open" \| "nothing_to_review" \| "store_error"}`. A dry run picks the items and reports `entries`, `controls`, `buckets` (`never_reviewed`, `applied_since_review`, `oldest_reviewed`) and where it would go, and writes and sends nothing. `kookr wisdom-review start` calls it. |

There is deliberately **no** HTTP route that records a rating or a submission, so an agent cannot rate the operator's blind review. The operator rates on Telegram, or in the dashboard over the owner's WebSocket (`wisdomReviewRate`, `wisdomReviewSubmit`, `wisdomReviewComment`).

## Operator inbox

`GET /api/operator/inbox` (issue #3931) lists everything waiting on the operator, across every project, oldest first. `kookr brief` prints it and `/brief` on Telegram sends it. Owner only: a read-only viewer gets `403`, like every data route. It reads the task store, the monitor, pending `kookr ask` questions and the integration train monitor; it adds no detector of its own. The item kinds and the rule that lists a task once are described under [`kookr brief`](./cli.md#kookr-brief).

Success returns `200` with:

| Field | Meaning |
| --- | --- |
| `schema` | `"kookr.operator-inbox.v1"`. |
| `generatedAt` | ISO time the inbox was built. |
| `summary` | The first line every surface prints: `"5 waiting: 2 permission prompts, 1 question, 1 review, train halted"`, or `"Nothing is waiting on you. 8 tasks are working in 2 projects."` |
| `totals` | Count per kind: `{permission, question, flagged, review, train}`. |
| `working` | `{tasks, projects}`: in-progress tasks and how many projects they span. |
| `items[]` | Oldest first. Each has `kind`, `summary` (what it is, built from fixed phrases and the tool name only), `since` (ISO), `howToAnswer`, and for task items `taskId`, `taskName`, `project`, `cwd` and `link` (dashboard path `/?task=<id>`). Kind-specific fields: `toolName` and `command` (secrets hidden) for `permission`; `askId`, `question` and `options` for `question`; `findingType` for `flagged` (an anomaly type, or `operator_needed`); `trainState` for `train` (the halt reason, such as `base-red`, or `stalled`). |

### Environment blockers (issue #1690, escalation heartbeat #1702)

A durable registry of active external blockers (e.g. a GitHub Actions billing limit) so the first detector registers a blocker once, other agents consult it instead of re-diagnosing, and the owner is escalated. The registry is durable across daemon restart and auto-clears on a successful probe.

Escalation (issue #1702): escalations route to an owner-read control-room feed and carry the **quantified running cost** of the blocker — CI-blind merge count, retro-verify queue depth, and the blocked-capability list. Blockers tagged `requiresHuman` (only a human can clear them) **re-escalate on a staleness TTL** (default 24h) via a periodic heartbeat sweep, instead of firing once. Once a blocker has a **tolerance regime** (machinery built to live with it, recorded via `/regime`), the emission budget refuses new tolerance machinery for that blocker (`kookr emission plan --tolerance-blocker <type:scope>`), so the harness escalates rather than over-tolerates.

| Endpoint | Description |
| --- | --- |
| `POST /api/environment-blockers` | Register-once (`{type, scope, detectedBy?, probe?, reason?, requiresHuman?, blockedCapability?}`); returns `{blocker, newlyRegistered}`. Subsequent calls for the same `${type}:${scope}` are idempotent |
| `GET /api/environment-blockers` | List active blockers |
| `GET /api/environment-blockers?type=&scope=` | Consult one — returns a `{blocked, state:'blocked_external', blocker}` disposition, or `{blocked:false}` |
| `POST /api/environment-blockers/probe` | Record a probe outcome (`{type, scope, success}`); a `success` auto-clears the blocker and releases parked agents |
| `POST /api/environment-blockers/regime` | Record a tolerance-machinery ref (`{type, scope, ref}`) so the emission budget refuses new tolerance machinery for the blocker; returns `{recorded, regime}` |
| `DELETE /api/environment-blockers` | Manual operator clear (`{type, scope}`) |

The re-escalation heartbeat interval is configurable via `KOOKR_ENV_BLOCKER_HEARTBEAT_MS` (default 3600000; `0` disables the sweep — the TTL, not the tick, governs re-escalation cadence).

### Agent self-report (issue #2977)

A launched agent that cannot do its job because of something upstream of the work itself — a task prompt that arrived truncated, a checkout that is not usable — has no way to say so: it can only guess at the task or stall. This endpoint turns that observation into an operational alert on the same channel every detector uses: broadcast to the dashboard, spooled to the operator-signal outbox (Discord/Telegram) when one is configured, folded into the ops-status card, and appended to `operational-alerts.jsonl` for the incident record.

Read reports back from that JSONL. `GET /api/admin/operational-alerts` serves the resource-status service's in-memory history, which self-reports do not feed, so it will not list them.

| Endpoint | Description |
| --- | --- |
| `POST /api/self-report` | Record an agent's report about its own run (`{agentId, kind, detail}`); returns `202 {recorded: true}`. `kind` is one of `prompt_unusable`, `environment_broken`, `other`; `detail` is free text capped at 2000 characters |

Agents call this through the `kookr-self-report` shim on their PATH rather than by hand:

```bash
kookr-self-report "the prompt stops mid-sentence after 'not in'"
kookr-self-report --kind environment_broken "the worktree has no origin remote"
```

The shim reads `KOOKR_AGENT_ID` and `KOOKR_API_BASE_URL` from the session environment, so there is nothing to look up or quote. The launch guardrail preamble tells every Kookr task to use it instead of guessing at a damaged brief.

Reports are **evidence, not a trigger**. Nothing is auto-remediated from an agent's own claim about its prompt: one confused agent should not be able to start unattended work on the codebase. An operator — or a scheduled sweeper reading the alert log — decides what to do.

## Supervisor Surface

Read-only diagnostics plus the mutating verbs a supervising agent (or an
operator's emergency "unlock" path) uses to inspect and drain a stuck Kookr
instance (issue #1526 Phase B / FM12, FM16).

| Endpoint | Description |
| --- | --- |
| `GET /api/snapshot` | Current agent states and anomalies. An agent whose PRs have a delivery state also has `prDelivery`: one `{ number, url, stage, ... }` per PR (see the PR `delivery` field below). An agent that is still booting has `launchStartedAt` (ISO time this launch attempt began), `taskStatus: "open"` and the id `pending-<taskId>`, which has no session to message or attach to |
| `GET /api/queue` | Attention queue contents |
| `GET /api/anomaly-stats` | Anomaly counters and detector stats |
| `GET /api/capture/:sessionId` | Snapshot of the dtach session ring buffer; falls back to a persisted task tail (`source: "persisted"`) when the live ring is gone |
| `GET /api/diagnostics/session-health` | Versioned cross-signal health snapshot for tracked sessions, including signal timestamps, attach state, browser bridge state, machine-readable `unknownDetail` (reason code + next-check hint + signal ages) on `health-unknown` sessions, `waitingOn: "own-background-work"` on a quiet session whose agent is waiting for work it started itself, and coordinated-stall diagnostics |
| `GET /api/diagnostics/time-to-unblock` | Median human-reply wait over the last 24 hours (issues #2583, #2609). Counts only `finding_resolved` events with `method === "input"` and a finite `durationMs` from existing session interaction logs. Returns `{ schemaVersion, medianMs, sampleCount, windowMs, generatedAt }`. The time-to-unblock chip in the dashboard's System detail hides itself below five samples and, when visible, shows `sampleCount` next to the median as `N unblocked (24h) · median …`. This route still returns the raw snapshot. |
| `GET /api/diagnostics/reap-warnings` | Live reap-warning state for both reapers (`schemaVersion: reap-warnings-diagnostics-route.v2`). Top level is the hung-task reaper (RFC rfc-reap-grace-warning.md): `active` lists each warned task with its `remainingMs`, `deadlineAt`, `keptAliveCount`, and `heldByPresence`; `metrics` exposes cumulative counters (raised / vetoed / expired-to-reap / cleared-by-reason). A `faaAckReaper` block (issue #2170) mirrors this for the finishedAwaitingAck ack-path reaper: `active`, `warningMetrics`, and `reaperMetrics` (warned / reaped / attempted / reap-failed / deferred totals + last-selection denominators; `attempted - reaped === reapFailed`, issue #3156). A `hungSuspectTtlReclaim` block (issue #4241) does the same for the hungSuspect TTL reclaim's warned phase: `active` (each row also carries `keptAliveBy` — actor, reason, `until` — once a keep-alive was applied) and `warningMetrics`. Ground-truth read path for "why is task X warned or not right now" |
| `GET /api/diagnostics/timer-health` | Per-loop lifecycle-timer health (issue #1771): each `startLifecycleTimers` loop with `lastFiredAt`, `expectedIntervalMs`, and `overdue` (true when progress is older than two expected intervals). Covers tokenScan, watchdog, liveness, snoozeExpiry, save, and any enabled optional loops (quotaPoll, maintenancePrune, …). Cheap in-memory read; empty `loops` when the tracker is not wired. A four-field count summary of the same tracker also lands on `GET /api/health.timerHealth` (issue #2636) so last-good health can answer overdue/never-fired without this extra call. |
| `GET /api/diagnostics/hot-paths` | Top event-loop contributors over recent windows (issue #1781): labeled timings around known heavy functions (`snapshot_rebuild`, `task_save`, `vt_reconstruct`, `terminal_attach_snapshot` (wall time of the screen-snapshot replay for a terminal attach, measured inside the worker thread, including its wait for the replay slot and the first-use emulator load; not event-loop time), `terminal_attach_live_screen` (wall time to get a terminal attach seed from the session's live screen model, issue #3564 step 2: the flush of waiting output, the queue in the model worker, and the serialize; not event-loop time), `hook_parse`), ranked by `totalMs` burned per window (default last 5 and 15 min) with `count`, `meanMs`, `p95Ms`, and `maxMs`. Pure in-memory aggregation of a bounded ring — no filesystem scan, no env gate. The ring retains the most recent `capacity` timings across all labels; `retainedCount`/`capacity` in the payload expose fill directly, and a first-class `saturated` boolean (`true` once the ring is full and `record()` is overwriting the oldest timing) plus a rounded `utilizationPct` make ring saturation glanceable — distinct from `droppedLabelCount`, which counts the label-cardinality cap, not ring overwrite (issue #3061). So under sustained high load the per-window totals are a floor over retained samples, not an exhaustive sum. `?topK=N` trims the per-window list |
| `POST /api/hook-event/:sessionId` | HTTP push surface for hook events, used by Codex CLI hooks. Rejects the reserved `hermes-obs-` namespace with `400` (the Hermes observed lane is reachable only via the token-gated observed-activity route) |
| `POST /api/observed-activity/hermes-fleet` | Hermes observed-activity bridge (jeanibarz/hermes-fleet#15, slice 1). Ingests one observed pulse `{ sessionId (`hermes-obs-*`), state (`working`/`idle`/`done`), label?, ts }` from the operator's external Hermes fleet into the in-memory/durable observed lane; `provider` is pinned server-side to `hermes-fleet`. **Flag-gated** (`KOOKR_HERMES_FLEET`) and **token-gated** (`x-kookr-observer-token`, required even on loopback); `404` when the flag is off or no observer token is configured. `429` when rate-limited, `413` over-size, `400` malformed. Never writes the activity ledger or binds a `Task` |
| `GET /api/observed-activity/hermes-fleet/status` | Operator-facing observed-lane snapshot: per-session decayed state + ingest counters (`accepted`, `deduped`, `rejected` — a record keyed by reason, `lastAcceptedAt`/`lastRejectAt`). Same flag + observer-token gate (`401` without the token, `404` when disabled) |
| `POST /api/observed-activity/hermes-fleet/ping` | Observer-token self-test / re-sync probe for the Hermes loop (verify auth + routing, e.g. after a deploy). Same flag + token gate |
| `GET /api/tasks/completion-ready/stale` | List stale `completion_ready` signals (see [above](#get-apitaskscompletion-readystale)) |
| `POST /api/tasks/:id/complete` | Mark one task complete (see [above](#post-apitasksidcomplete)) — **token-gated** |
| `POST /api/tasks/:id/not-complete` | Mark an active task not complete and hold auto-close (see [above](#tasks-and-agents)) — **token-gated** |
| `POST /api/tasks/:id/reopen` | Reopen one terminal task and report resume vs fresh (see [above](#post-apitasksidreopen)) — **token-gated** |
| `POST /api/tasks/abort` | Idempotent batch abort (see [above](#tasks-and-agents)) — **token-gated** |
| `POST /api/tasks/completion-ready/ack-all` | Drain the whole completion-ready backlog in one call (see [above](#post-apitaskscompletion-readyack-all)) — **token-gated** |

### Actor attribution and the supervisor token

Every mutating task-lifecycle route — `DELETE /api/tasks/:id`,
`POST /api/tasks/:id/complete`, `POST /api/tasks/:id/reopen`,
`POST /api/tasks/abort`, `POST /api/tasks/completion-ready/ack-all`, and
`POST /api/agents/:id/message` and `POST /api/agents/:id/answer` — accept an optional `X-Kookr-Actor` request
header identifying the caller, e.g. `lucy-supervisor`, `dashboard`,
`agent:<taskId>`, `cli`. The resolved actor is recorded in `audit.jsonl` rows
(`task.deleteTask`, `task.batchAbort`, `task.complete`, `task.reopen`,
`task.completionReadyAckAll`) and, for the message route, in
the interaction log's `user_input` event. The WebSocket transport attributes
the same way using its per-connection id instead of a header.

An expected `DELETE` conflict while dependency-probe cleanup owns the task is
also recorded as a `task.deleteTask` row with
`outcome: "cleanup_in_progress"`, `count: 0`, and no deleted ids.

The header is **optional and never rejects the request** — an absent or blank
value records the actor as `"unattributed"` and logs one deprecation-style
warning per source (`api` / `websocket`) per process boot, not per request.
This is the same forensics gap the 2026-07-24 deadlock postmortem found: four
`task.batchAbort` audit rows recorded `actor: {"source": "api"}` with no
caller id, so it was impossible to tell from the durable trail alone who
issued them.

`KOOKR_SUPERVISOR_TOKEN` (env var, unset by default) additionally gates the
three **token-gated** endpoints above with a bearer token, independent of the
actor header:

- Unset (default): those endpoints stay exactly as open as the rest of the
  local-first API — no behavior change.
- Set: callers must send `Authorization: Bearer <token>` on those routes, or
  the server returns `401 {"error": "supervisor-unauthorized"}` with a
  `WWW-Authenticate: Bearer` header. Comparison is constant-time. There is
  **no loopback bypass** — unlike `KOOKR_ADMIN_TOKEN` (see [Admin / runtime
  control](#admin--runtime-control)), a caller must present the token even
  from localhost, since the point of this gate is to stop a misbehaving local
  process (e.g. the incident's local-model chat loop) from freely driving
  supervisor verbs just by running on the same box. `GET` routes are never
  gated by this token.

This is deliberately not a full auth system — no rotation, no per-caller
tokens, no expiry. See `KOOKR_SUPERVISOR_TOKEN` in
[Environment Variables](environment-variables.md).

### `POST /api/hook-event/:sessionId`

Push raw agent hook records into Kookr's ingestion pipeline for the Kookr
session named by `sessionId`. A request may carry one record or a framed batch
of records. This is the HTTP delivery path used by hook
writers and by `scripts/replay-hooks.ts`; the file watcher and this endpoint
feed the same ingestion service, which deduplicates dual delivery by content
hash.

`sessionId` is the Kookr terminal/session id, not necessarily the provider's
raw hook `session_id`. It must match `/^[A-Za-z0-9_-]{1,128}$/`; invalid values
return `400 {"error": "Invalid session id"}` before ingestion runs. Session ids
starting with `kookr-replay-` are treated as replay sessions and the resulting
events are tagged `origin: "replay"` internally.

Request body:

- Send one or more hook records per request. The body may be a single JSON
  object, newline-delimited hook JSON, or concatenated hook JSON objects.
- `Content-Type: application/json` is recommended, but the route reads the raw
  text body and does not currently content-negotiate.
- Common hook fields are `session_id`, `transcript_path`, `cwd`, and
  `hook_event_name`; event-specific fields such as `tool_name`, `tool_input`,
  `tool_response`, `last_assistant_message`, or `prompt` depend on the hook
  type. The supported hook names are `SessionStart`, `PreToolUse`,
  `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`,
  `PermissionRequest`, `Notification`, `UserPromptSubmit`, `SubagentStart`,
  `SubagentStop`, and `SessionEnd`.
- There is no endpoint-specific body-size limit in the route. Normal Node/Hono
  runtime limits still apply. Multi-record responses include `recordCount` and
  `dispatchedCount` in addition to the boolean `dispatched` compatibility
  field.

Example:

```bash
curl -sS -X POST "http://127.0.0.1:4801/api/hook-event/kookr-demo" \
  -H "content-type: application/json" \
  --data '{"session_id":"provider-session-1","transcript_path":"/tmp/transcript.jsonl","cwd":"/repo","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pnpm test"}}'
```

Responses:

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{"status":"received","dispatched":true}` | The active ingestion service accepted the record and dispatched a parsed event to the adapter/monitor. |
| `200` | `{"status":"received","dispatched":false}` | The body was non-empty but did not dispatch a parsed event. This includes duplicate deliveries, unknown/dropped hook names, and malformed JSON recorded by ingestion. |
| `200` | `{"status":"received","dispatched":true,"recordCount":6,"dispatchedCount":6}` | A multi-record body was framed at the HTTP boundary and at least one record dispatched. |
| `200` | `{"status":"received"}` | Timing-only fallback used only when the route is registered without the active ingestion service. Normal server startup wires active ingestion. |
| `400` | `{"status":"empty"}` | The body was blank or whitespace-only. |
| `400` | `{"error":"Invalid session id"}` | The path parameter failed the session-id guard. |

`dispatched` is a delivery outcome, not a durable-write acknowledgement. For
activity diagnostics and malformed/deduplicated counts, use
`GET /api/tasks/:taskId/activity-diagnostics`.

## Collaboration

| Endpoint | Description |
| --- | --- |
| `GET /api/collaboration/diagnostics` | Private-network collaboration diagnostics, including listener state, trust/share counts, and audit-sink health |

### `GET /api/collaboration/diagnostics`

The `audit` object contains:

- `configured`: whether a collaboration audit sink path is configured.
- `writable`: whether the sink is currently writable, derived from the most
  recent append outcome.
- `appendFailureCount`: cumulative failed append attempts since server start.
- `lastFailure`: optional `{at, reason}` for the latest failed append.

## Projects

| Endpoint | Description |
| --- | --- |
| `GET /api/projects` | Tracked project directories |
| `POST /api/projects/track` | Register a project directory |
| `POST /api/projects/untrack` | Remove a tracked project |
| `GET /api/projects/contributions` | Contributions summary across projects |
| `GET /api/projects/configs` | Per-project configuration |
| `POST /api/projects/configs` | Update a project's configuration (partial patch; see body schema below) |
| `GET /api/projects/discovery-status` | Background project-discovery progress, warnings, cache status, and per-project scan reasons |
| `POST /api/projects/rescan-skills` | Re-scan skill-tracked repos, skipping unchanged recon manifests and returning per-project scan reasons |

### `POST /api/projects/configs`

Partial update of one project's configuration. Only fields present in the body
are applied; omitted fields keep their previous values. Values are sanitized
before save (`sanitizeProjectConfig`).

**Body schema**

| Field | Required | Type | Notes |
| --- | --- | --- | --- |
| `project` | yes | string | Project id |
| `tracked` | no | boolean | Sidebar tracking flag |
| `dailyPrLimit` | no | non-negative integer | Invalid values (`Infinity`, `NaN`, negatives, fractions) are dropped rather than clamped; dropped values fall back to `rate-limits.json` |
| `weeklyPrLimit` | no | non-negative integer | Same reject-and-drop rules as `dailyPrLimit` |
| `budgetWarnUsd` | no | finite number or `null` | Per-task cost warning in USD; `0` disables alerts for this project; negatives clamp to `0`; `null` clears the override |
| `notes` | no | string | Free-form notes; truncated to 2000 characters if longer |
| `webhook` | no | object | `{ enabled?: boolean, minSeverity?: 'info' \| 'warning' \| 'critical' }` |
| `autoSyncOnManualLaunch` | no | boolean | When `true`, a manual (`ui`/`cli`) launch into this project's `localPath` runs `git fetch origin` + `git pull --rebase` against that checkout before the task starts; a sync failure surfaces as a warning in the task's launch note rather than blocking the launch. Requires `localPath` to already be set (stamped automatically from a prior launch's cwd). Never applies to scheduled or other automated launches. |
| `automationEnabled` | no | boolean | Omitted or `true` = allowed. Explicit `false` pauses autonomous launches for this project and any in-memory row that shares its `localPath`. Does not flip `schedule.enabled`. |

Returns the full sanitized config object for that project.

## Audit Log, Detector Quarantine, Runtime Breakers & PR Close

Owner-only dashboard persistence endpoints introduced for Wave 2/3 client state (all mutations require browser same-origin headers `Sec-Fetch-Site: same-origin` or matching `Origin`, returning `403 dashboard_only` otherwise):

| Endpoint | Description |
| --- | --- |
| `GET /api/audit-events?source=&audit=` | List persisted canonical `GuardedEvent` audit rows from `guarded-events.json` (cap 200), optionally filtered by `source` (`policy`, `breaker`, `lucy`, `pr`, or `all`) and `audit` substring (`auditRef`, `eventId`, or `idempotencyKey`). Returns `{ events }`. `Cache-Control: no-store`. Owner only. |
| `POST /api/audit-events` | Append one `GuardedEvent` idempotently by `idempotencyKey` (validated via Zod, secret-looking tokens redacted). Returns `201 { event, duplicate: false }` or `200 { event, duplicate: true }` when the key already exists. `403 dashboard_only` without browser headers; `400 invalid_body` on bad input. Owner only. |
| `PATCH /api/audit-events/:idOrKey` | Update `state`, `summary`, `commitAt`, or `reversibleUntil` on an existing audit event by `eventId` or `idempotencyKey`. Allows transitioning `pending` or `held` events to any state, and same-state metadata updates; rejects leaving terminal states (`committed`, `cancelled`, `failed`) with `409 invalid_transition`. Returns `200 { event }`, `404 not_found`, or `403 dashboard_only`. Owner only. |
| `GET /api/detector-quarantine` | Read persisted noisy anomaly-detector quarantine overrides from `detector-quarantine.json`. Returns `{ entries }`. `Cache-Control: no-store`. Owner only. |
| `PATCH /api/detector-quarantine/:detectorType` | Update a quarantined detector's TTL (`{ "ttlDays": 7 \| 14 }`, plus optional seed snapshot fields `fireRate`, `fires`, `checks`, `shadowedAtIso` when first persisting a client-shadowed detector). Also records a `policy` `GuardedEvent` in `guarded-events.json` after saving `detector-quarantine.json` (separate JSON file writes). Returns `200 { entry, event, duplicate }`, `400 invalid_detector`/`invalid_body`, `404 not_found`, or `403 dashboard_only`. Owner only. |
| `POST /api/detector-quarantine/:detectorType/restore` | Manually restore a quarantined detector until its current expiry passes (optional seed snapshot fields as above). Also records a `policy` `GuardedEvent` in `guarded-events.json` after saving `detector-quarantine.json` (separate JSON file writes). Returns `200 { entry, event, duplicate }`, `400 invalid_detector`/`invalid_body`, `404 not_found`, or `403 dashboard_only`. Owner only. |
| `GET /api/runtime-breakers` | Read persisted runtime spend/loop/CPU circuit-breaker state from `runtime-breakers.json`: `{ dryRun, incidents, pausedScheduleIds, dryRunPreviewedIds, capOverridesUsd }`. `dryRun` defaults to `true`. `Cache-Control: no-store`. Owner only. |
| `PATCH /api/runtime-breakers/mode` | Switch runtime circuit-breaker enforcement posture (`{ "dryRun": boolean, "idempotencyKey"?: string }`) and record a `breaker` `GuardedEvent`. Returns `200 { ...state, event, duplicate }`. `403 dashboard_only` without browser headers. Owner only. |
| `POST /api/runtime-breakers/incidents` | Record a breaker incident (capped at 50, secret-looking tokens scrubbed server-side before saving). When `enforcedPause` is true with a trip reason, parks the target in `pausedScheduleIds`. Records a `breaker` `GuardedEvent`. Returns `201`/`200 { ...state, incident, duplicate, event }`. Owner only. |
| `POST /api/runtime-breakers/incidents/:id/preview` | Record that an incident passed dry-run resume preview (`dryRunPreviewedIds[id] = true`), unlocking resume for its paused target. Optional body `{ capBumpUsd?, label?, idempotencyKey? }`. Records a `breaker` `GuardedEvent`. Returns `200 { ...state, event, duplicate }` or `404 not_found`. Owner only. |
| `POST /api/runtime-breakers/targets/:targetId/resume` | Resume a breaker-paused target. Fails closed with `409 preview_required` while `pausedScheduleIds[targetId]` is set unless a matching unrotated incident is marked dry-run previewed. Optional `{ capBumpUsd?, targetName?, incidentId?, idempotencyKey? }` persists cumulative `capOverridesUsd[targetId]` bumps (advisory/effective breaker cap) and records a `breaker` `GuardedEvent`. Owner only. |
| `POST /api/github/pr/close` | Close a GitHub pull request safely from the dashboard (`{ owner, repo, number, idempotencyKey, reason? }`). Executes `gh pr close <number> --repo=<owner>/<repo>` via argv array (no shell, 30s timeout, optional `--comment=<reason>`). Deduplicates by `idempotencyKey` in `guarded-events.json` (promoting a single client-held `source: "pr", state: "held"` row to `pending` so the 5s undo hold works without double-executing `gh`). Records `committed` or `failed` `pr` `GuardedEvent`. Never exposes raw `gh pr merge`. Returns `200 { ok: true, event, duplicate: false }` on close, `200 { ok: true, event, duplicate: true }` for duplicates of a committed event, `200 { ok: false, event, duplicate: true }` for duplicates of non-committed events (`pending`, `cancelled`, `failed`), `502` on `gh` failure, `400` on invalid slug/body, or `403 dashboard_only`. Owner only. |

## Playbooks And Schedules

| Endpoint | Description |
| --- | --- |
| `GET /api/playbooks?cwd=&targetCwd=` | Discover playbooks from `cwd`; optional `targetCwd` filters frontmatter-pinned entries against a distinct task target. The schedule catalog may include multiple resources with the same `id`; distinguish them by `id`, `scope`, `sourceCwd`, and `sourceDigest`. |
| `GET /api/schedules` | List scheduled tasks. Each `executionLedger` holds the 3 newest runs; add `?ledger=full` for every retained run (several MB on a busy host). A schedule slowed down by consecutive failures carries `failureBackoff: { level, notBefore }` (issue #4186), and its `nextRunAt` is the first cron time at or after `notBefore`. |
| `POST /api/schedules` | Create a scheduled task |
| `POST /api/schedules/preview` | Preview next-run timestamps for a candidate schedule |
| `PATCH /api/schedules/:id` | Update a schedule |
| `DELETE /api/schedules/:id` | Delete a schedule |
| `POST /api/schedules/:id/run` | Trigger a scheduled task immediately. A capacity wait returns `queued: true`; a required-dependency wait additionally returns `parked: true`, `outcome: "parked_dependency"`, and `reasonCode: "dependency_degraded"` so consumers do not misdiagnose it as capacity exhaustion. |
| `POST /api/schedules/recover` | Bulk re-enable schedules parked by the fail-closed `consecutive_failures` auto-pause (issue #2520). Body `{ "stopReason": "consecutive_failures", "heldBefore"?: "<ISO>" }`; `heldBefore` scopes recovery to holds established before a fix-commit / deploy watermark. Returns `{ ok, recovered[], skipped[] }`. Backs `kookr schedule enable --stop-reason consecutive_failures`. |
| `POST /api/schedules/pause-all` | Dashboard-only atomic pause-all for every currently enabled non-archived schedule. Body `{ "dryRun"?: boolean, "idempotencyKey"?: string }`; `dryRun` defaults to `true` (safe preview, returns `wouldPauseIds` without mutating schedules). When `dryRun: false`, pauses all enabled schedules with an operator hold in one persisted write (rolling back in-memory state if persistence fails) and records one `breaker` `GuardedEvent`. Returns `{ ok, dryRun, wouldPauseIds, pausedIds, failedIds, auditRef, event }`. `403 dashboard_only` without browser headers. Owner only. |
| `GET /api/schedules/archived` | List archived (retired-but-retained) schedules (issue #2981). Returns `{ schedules[] }`. Backs `kookr schedule list --archived`. |
| `POST /api/schedules/:id/archive` | Archive a schedule (issue #2981) — retire an abandoned loop without deleting it: the row is kept but excluded from the active fleet, so it stops firing and drops off status, health checks, and ROI attribution. Optional body `{ "reason"?: "<text>" }`. Allowed mid-run — an already-launched task still closes out its ledger row; only future firing is blocked. Returns the archived schedule. Backs `kookr schedule archive <id>`. |
| `POST /api/schedules/:id/unarchive` | Un-archive a schedule (issue #2981) — return it to the active fleet in its prior enabled/hold state. Its ROI rollup is rebuilt from the retained execution ledger, including any run that closed out after the archive. Returns the restored schedule. Backs `kookr schedule unarchive <id>`. |
| `POST /api/pipeline-starvation/handle` | Consume a batch `blocked-empty` outcome: on-demand idea-scout + starvation alert (issue #1715) |
| `POST /api/playbook-chains` | Start a playbook chain: Kookr repeats the playbook as a series of tasks, launching each next iteration itself when the current one ends. Body `{ playbookPath, cwd, scope?, parameterValues?, agentType?, model?, effort?, maxIterations?, durationMinutes? }`; at least one of `maxIterations` (1–200) and `durationMinutes` (1–10080) is required, and the first limit reached ends the chain. Returns 201 with iteration 1's task (its `chain` field carries the bounds); 400 for an invalid body or playbook, 409 when the launch was deduplicated, 503 when launches are held (SAFE MODE, drain, load). Backs `kookr chain start`. See [playbook-chains.md](playbook-chains.md). |
| `POST /api/tasks/:id/chain/stop` | Stop the chain containing task `:id` (any iteration) after its current iteration finishes. Optional body `{ reason?, by?: "operator" \| "agent" }`. Returns `{ ok, chainId, tipTaskId, iteration, alreadyRequested }`; 404 for an unknown task; 409 when the task is not in a chain or the chain already ended. Backs `kookr chain stop` and the dashboard's **Stop chain** button. |

Schedule create/update bodies accept `modelTier: "small"` with the same mapping
as task launches. Omit `agentType` (or PATCH it to `null`) to follow the live
default agent on every fire. PATCH `modelTier` to `null` to clear the tier.
A tier cannot coexist with an effective raw `model` or `effort` pin.

They also accept optional `effort` and `model` pins. Kookr validates them
against the selected agent, or the live default when `agentType` is omitted;
`round-robin` cannot carry a raw model pin. Codex currently accepts only the
exact `gpt-6-astra` model ID.

Schedule create/update bodies also accept `failOnPlaybookDrift: true` (issue
#2945). Default is warn-and-still-launch: a project-tier playbook whose cwd
checkout lags its upstream tracking ref gets a briefing warning, and the
fire's receipt/ledger `playbookSource` records `{ ref, upstreamRef, behindBy,
drifted }`. When `failOnPlaybookDrift` is true, that fire records
`outcome: "skipped_playbook_drift"` / `reasonCode: "playbook_cwd_lag"` and
does not launch. PATCH `failOnPlaybookDrift` to `null` (or `false`) to clear
the flag. Detection is bounded to one timed `git fetch` and is fail-open if
git cannot run. Plugin- and user-tier playbooks skip the check.
Schedule create/update `playbook` objects also accept `sourceCwd`, the catalog
directory used to resolve a project-scoped resource. The schedule's top-level
`cwd` remains the task execution target.

### `POST /api/pipeline-starvation/handle`

Called by `parallel-issue-batch` after it writes a machine-readable
`blocked-empty` outcome (issue #1714). The engine:

1. Records the empty event in the durable per-repo ledger
   (`~/.kookr/playbook-state/pipeline-starvation/<repo-slug>.json`).
2. Spawns at most one on-demand `repository-idea-scout` for the repo when no
   successful ideation ran in the last 4h, no scout is already in flight, and
   no starvation-triggered scout was spawned inside the **adaptive** scout
   cooldown **unless** a belt-empty residual bypass applies (below). Spawns are
   stamped in `audit.jsonl` with `provenance: "starvation-trigger"`.
   A scout that dies before a session attaches (`disposition` in
   `launch_error` / `launch_timeout` / `stale_open_launch`, typically expired
   Grok session login) does **not** write `lastStarvationScoutAt`. The next
   refill tick may retry with a salted idempotency key
   (`starvation-scout:<slug>:<bucket>:rN`), up to 3 create-then-pre-session
   deaths per 25m anti-thrash window
   (`STARVATION_SCOUT_LAUNCH_ERROR_RETRY_CAP`); further attempts audit as
   `pipeline_starvation_scout_spawn_failed` without stamping. A spawn that
   throws still does not stamp.
   **Adaptive scout cooldown (issue #2171):** the starvation-scout cooldown is
   no longer a fixed 4h. It halves once per two consecutive product
   `blocked-empty` events and is floored at 30m — `4h` at
   `consecutiveBlockedEmpty` 0–1, `2h` at 2–3, `1h` at 4–5, `30m` at 6+. This
   stops a fixed 4h window from outlasting a drought (the belt emptied faster
   than a 4h cooldown could refill it). The effective window is surfaced on the
   decision audit as `effectiveScoutCooldownMs`, in the spawn-skip reason
   (`… already spawned within last 30m (adaptive cooldown, consecutiveBlockedEmpty=6)`),
   and under `/api/health` → `pipelineStarvation.repos[*].effectiveScoutCooldownMs`.
   **Empty-queue ideation override (issue #2043):** when a recent ideation
   *did* publish issues but capacity still shows `free ≥ 3` and
   `pendingQueueDepth == 0`, the 4h "successful ideation" suppress is **not**
   honored — re-scout instead of `batch_kick_only` (kicks cannot create
   issues). Decision audit rows set `ideationSuccessEmptyQueue: true` and
   include `free` / `pendingQueueDepth` inputs. When the queue still has work
   or free slots are busy, the 4h ideation suppress still prevents thrash-scouting.
   **Belt-empty residual scout-dedup bypass (issues #2068 / #2071):** when a
   starvation scout already fired inside the (adaptive) cooldown window but
   capacity still shows
   `free ≥ 3` and `pendingQueueDepth == 0`, and at least two consecutive product
   `blocked-empty` events have accumulated, re-scout is allowed once the 25m
   anti-thrash floor since `lastStarvationScoutAt` has elapsed
   (scout-spawned ≠ belt-refilled). Decision audit may set
   `scoutDedupBypassedForBeltEmpty: true` and
   `starvationRefillPostcondition: "pass"|"fail"`. While still inside the thrash
   floor (or otherwise still gated on cooldown while belt-empty), skips
   increment durable `scoutCooldownSkipsWhileBeltEmpty` on the per-repo ledger
   (also projected under `/api/health` → `pipelineStarvation.repos[*]`).
3. On the **second** consecutive `blocked-empty` for the same repo within 12h,
   emits one pipeline-starvation operational alert (the first empty does not
   alert).

Body:

```json
{
  "outcome": {
    "schemaVersion": 1,
    "outcome": "blocked-empty",
    "repo": "owner/repo",
    "runKey": "<run-key>",
    "openIssueCount": 24,
    "disqualified": [{ "issue": 1, "reason": "…" }],
    "generatedAt": "<ISO-8601>"
  },
  "localPath": "/optional/checkout",
  "parentTaskId": "<optional batch task id>",
  "agentType": "<optional agent selection>"
}
```

Success `200` returns `{ ok, applicable, spawnScout, spawnSkipReason, emitStarvationAlert, alertSkipReason, consecutiveBlockedEmpty, effectiveScoutCooldownMs, spawnedScoutTaskId, scoutQueued, alertEmitted, summary, state }`. Replaying the same `runKey` is a no-op (`spawnScout`/`alert` stay false). `400` on invalid JSON/outcome/`agentType`; `500` on handler failure.

## Delegation (Kookr to Hermes workers)

Experimental and **off by default** (RFC `rfc-kookr-hermes-delegation`, slice 1a: API only). A
delegation hands one bounded analysis job, currently a GitHub issue triage, to a sandboxed Hermes
worker that reads a read-only snapshot of the project and returns a structured verdict. Kookr
assembles the prompt itself, fetches the issue itself, and validates the answer against a schema;
the worker never fetches anything and never holds a GitHub credential. The three routes below are
**always registered**, so a caller can tell "disabled" from "broken". Delegation runs only when
`KOOKR_HERMES_DELEGATION` is on **and** a valid worker configuration file loads (see
`KOOKR_HERMES_DELEGATION_CONFIG` in the [environment reference](environment-variables.md)).
Otherwise every request answers `503 { "error": "delegation_disabled", "reason": ... }` and
contacts nothing, with `reason` one of `flag_off`, `no_config`, `invalid_config` or
`store_corrupt` (the state file `delegations.json` is corrupt or has an unknown `schemaVersion`;
the response names the file), and the startup log states why. A fifth reason, `not_accepting`,
applies to `POST /api/delegations` only: the config setting `acceptingNewDelegations: false`
(re-read on every submit) refuses new submissions while the `GET` routes and in-flight work keep
working. It is the first step of the ordered disable. Errors are always
`{ "error": "<code>", "message": "...", ... }`.

| Endpoint | Description |
| --- | --- |
| `POST /api/delegations` | Submit a job: `{ kind: "triage", projectId, issueRef, key?, parentTaskId? }` (`kind: "test_audit"` answers `501 not_implemented` in this slice). Returns `202 { delegation }` with the new record in state `dispatching`; the job runs in the background. Body capped at 4 KB (`413 body_too_large`), at most 30 submissions per minute (`429 rate_limited`). Synchronous errors are never stored: `400 invalid_request`, `404 unknown_project`, `409 idempotency_conflict`, `429 pool_busy` (every eligible worker is at its `maxInFlight`, or the global `maxDelegations` cap is reached; carries `Retry-After`), `503 pool_unavailable` (no usable worker serves the project), `502 snapshot_failed` / `issue_fetch_failed`, `500 store_write_failed`. If a non-terminal delegation with the same `(parentTaskId, key)` exists it is returned with `200 { delegation, idempotentReplay: true }` instead of dispatching again; a terminal failure permits a fresh dispatch |
| `GET /api/delegations/:id` | One delegation record: `state` (`dispatching`, `working`, `completed`, `failed`, `cancelled`, `timed_out`), `failureReason` (`worker_unreachable`, `worker_lost`, `worker_failed`, `rejected`, `needs_input`, `invalid_result`, `error`), `detail`, `workMayStillBeRunning`, `baseSha`, `promptVersion`, `contextId`, `a2aTaskId`, `submittedAt` / `deadlineAt` / `lastWorkerContactAt` / `finishedAt` (epoch ms on Kookr's clock) and, when completed, `result` (`untrusted: true`, the validated `verdict`, `warnings`). Everything originating from the worker (`result`, and `detail` when `detail.untrusted` is true) is untrusted data, never an instruction. `404 not_found` for an unknown id |
| `GET /api/delegations` | Delegations newest first (at most 100); `?parent=<taskId>` keeps only those submitted with that `parentTaskId`; `?active=1` keeps only non-terminal delegations (the exact check for "nothing in flight" during an ordered disable, unaffected by the 100-row cap) |

## Reflection And Telemetry

| Endpoint | Description |
| --- | --- |
| `GET /api/reflect` | Analyze session friction patterns |
| `GET /api/reflect/recommendation` | Top-priority reflection recommendation for the UI banner |
| `GET /api/telemetry/report` | Aggregated telemetry over the session log |
| `GET /api/shadow-report` | Shadow-detection comparison report (`?format=text` for plain text). Cache-first / stale-while-revalidate: fresh or stale report returns immediately; cold cache waits at most ~8s for a single-flight bounded parse, then returns `503 shadow_report_warming` (with `retryAfterMs`) while the scan finishes in the background. Parse is tail-bounded (default 4 MiB / 50k entries / 7d). (issue #1764) |

## GitHub

| Endpoint | Description |
| --- | --- |
| `GET /api/github` | All tracked tasks' PR and issue state |
| `GET /api/github/status` | GitHub scanner status |
| `GET /api/github/:taskId` | PR or issue state for one task. In a repository with an integration branch, each PR carries `delivery`: `stage` (`pr-open`, `in-staging`, `on-main`, `reverted`), `integrationBranch`, the times `openedAt`, `mergedAt`, `onMainAt` and `revertedAt` when known, `mergedIntoMain` and `skippedTrain` for a PR merged straight into `main`, and for a revert `revert` (`revertCommit`, `attempt`, `maxAttempts`, `fixTaskKey`, `needsHuman`, `failingTests`). See the user guide, "Where A Task's Change Is" |

## Claude Accounts

Manage the named Claude accounts of [Claude accounts](claude-accounts.md) from the dashboard (Settings -> Accounts). Wire types: `src/shared/contracts/claude-accounts.ts`. Tokens are write-only: a request may carry one, no response, error message or audit row ever does. Owner-only: viewer-share and other non-owner credentials get `403`. Every mutation appends a `claude-account.mutation` row (actor from `X-Kookr-Actor`, account name, label; never the token) to `audit.jsonl`.

| Endpoint | Description |
| --- | --- |
| `GET /api/claude-accounts` | List accounts: `{ accounts: [{ name, label?, isDefault, tokenHint?, addedAt?, outOfQuotaUntil? }], default }` (`outOfQuotaUntil`, an ISO time, is present while [automatic failover](./claude-accounts.md#automatic-failover-opt-in) holds the account as out of quota), `host` first, then registered accounts by name. `500 { error, code: "malformed_registry" }` when the registry file cannot be parsed |
| `POST /api/claude-accounts` | Add an account or replace its token and label. Body `{ name, token, label?, makeDefault? }`; `token` is the bare token or the whole `claude setup-token` output, `label` 1-120 characters (re-adding without a label keeps the old one). `201` with the same body as `GET`; `400 { error, code }` with `code` one of `invalid_name`, `reserved_name` (`host`), `invalid_token`, `invalid_label`, `invalid_body`; `500` `malformed_registry` (the file is never overwritten) |
| `DELETE /api/claude-accounts/:name` | Forget an account (resets the default to `host` if it was the default). `200` with the same body as `GET`; `400 reserved_name` for `host`; `404 unknown_account` |
| `PUT /api/claude-accounts/default` | Choose the account new tasks run on. Body `{ name }` (`host` allowed). `200` with the same body as `GET`; `400 unknown_account` for an unregistered name, `400 invalid_body` |
| `POST /api/claude-accounts/:name/test` | Send one tiny `claude -p` request on the account (uses a few tokens of it; concurrent tests of one account share a single request). `200 { name, outcome, message, testedAt, quota? }` where `outcome` is `ok`, `usage_limited` (out of plan quota), `auth_failed` (token refused) or `error`, `message` is one secret-free line of at most 300 characters, and `quota` (present when Claude Code reported usage) is `{ fiveHour?, sevenDay? }`, each `{ utilization (percent, 0-100), resetsAt (ISO), status? (allowed, allowed_warning or rejected) }`; `404 unknown_account` |

Error bodies are `{ error, code }`.

## Settings And Infrastructure

| Endpoint | Description |
| --- | --- |
| `GET /api/settings` | Get user and project settings |
| `PUT /api/settings` | Update settings. A body that changes `lucyAutonomy` (how much Lucy may do on her own, an omitted value counting as `balanced`) is refused with `403 dashboard_only` unless the request carries browser headers (`Sec-Fetch-Site: same-origin`, or an `Origin` matching the host), so a plain `curl` from an agent's shell cannot raise it; the dashboard sends them. A guard against accident, not a wall: headers can be forged. |
| `GET /api/circuit-breakers` | Snapshots of wrapped-dependency breakers |
| `GET /api/admin/log-level` | Current runtime log level and TTL override state |
| `POST /api/admin/log-level` | Change the running server's log level, optionally with an auto-revert TTL |
| `GET /api/admin/operational-alert-config` | Current runtime operational alert thresholds and boot defaults |
| `POST /api/admin/operational-alert-config` | Update operational alert thresholds for the running process |
| `GET /api/admin/operational-alerts` | Recent operational alert fire/recovery history for admin introspection |
| `GET /api/admin/drain` | Current drain/resume state and running-task count |
| `POST /api/admin/drain` | Enter drain mode, refusing new task launches while running agents continue |
| `POST /api/admin/resume` | Leave drain mode and accept new task launches |
| `GET /api/maintenance/status` | Data-directory free space, `tasks.sqlite` freelist bloat, scheduled-prune health, and read-only suspected orphaned SwiftShader headless Chrome list (loopback or admin token) |
| `POST /api/maintenance/prune` | Preview (`dryRun: true` by default) or execute conservative data-directory cleanup with optional `vacuum: true` SQLite compaction; returns `409` if another sweep is already running (loopback or admin token) |
| `GET /api/orchestration/status` | Orchestration pause state (SAFE MODE) + pause record + default-agent quota sample |
| `POST /api/orchestration/pause` | Engage SAFE MODE and write the pause record (human or soft-quota) |
| `POST /api/orchestration/resume` | Disengage SAFE MODE and close the current pause record |
| `GET /api/diagnostics/launch-dependencies` | Returns `launch-dependency-diagnostics.v1`. Legacy `totalDegradedTasks`, `totalFindings`, `dependencies`, and `categories` retain their original all-finding semantics (including `unknown`); additive `totalConfirmedDegradedTasks` / `totalConfirmedFindings` distinguish confirmed degradation, while `totalUnknownTasks` / `totalUnknownFindings` distinguish collection uncertainty. Optional `dependencyStates` exposes live `healthy`/`degraded`/`unknown`/`half_open` circuit state, and `parkedTasks` lists dependency-blocked pending task IDs, dependencies, counts, and reasons. |
| `GET /api/diagnostics/terminal-outcomes` | Returns `terminal-outcomes-diagnostics-route.v1` (issue #2847): a histogram of terminal-task outcomes over a bounded trailing window, from each task's structured terminal-transition receipt. `byReason` / `bySource` / `byStatus` / `byWorkDisposition` bucket the counts; legacy rows without a receipt count as `unknown_legacy`. `?windowMs=` or `?hours=` selects the window (default 24h, clamped to [1 minute, 30 days]). Pure in-memory read over the bounded task view — never scans transcripts. |
| `GET /api/diagnostics/schedule-terminal-reasons` | Returns `schedule-terminal-reasons-diagnostics-route.v1` (issue #2877): a rollup of NON-SUCCESS *schedule* terminal fires over a bounded trailing window, from the classified terminal reason carried onto each schedule execution receipt (the schedule-consumer follow-up to `terminal-outcomes`). Clean completions (`completed_normal` / `completed_recovery`) are excluded so a healthy high-cadence schedule does not swamp the failure signal. `total` + `occupiedMs` are the fleet totals; `byReason` buckets `{ count, occupiedMs }` by terminal reason (`timeout`, `provider_failure`, `server_restart`, `unknown`, `unknown_legacy`, …); `byProvider` buckets the same shape by resolved provider/agent type for provider failures. Occupied slot-time is summed only from fires whose ledger row carried both timestamps — never fabricated. `?windowMs=` or `?hours=` selects the window (default 24h, clamped to [1 minute, 30 days]). Reads only the in-memory, already-capped execution ledgers — never serializes task event histories; empty rollup when scheduling is not configured. |
| `GET /api/diagnostic` | Latest self-diagnostic report and last error. The report carries `helperLlm` (counters for the helper model) and, apart from it, `lucyOperator` (`lucy-operator-diagnostics.v1`): turns of Lucy's operator conversation since the server started, per ending, with model calls, tokens, cost and average times. |
| `POST /api/diagnostic/run` | Trigger a self-diagnostic run |
| `GET /api/oss-attempts` | OSS contribution-attempt store snapshot |
| `POST /api/oss-attempts/refresh` | Refresh PR and issue state for tracked OSS attempts |
| `POST /api/oss-attempts/events` | Record an OSS attempt event, used by hooks |
| `GET /api/deploy/status` | Production-update job status, toolkit/plugin freshness, and optional `lastRestart` phase timings from the last successful `prod:restart` |
| `POST /api/deploy/trigger` | Trigger a `pnpm prod:update` job. On success, broadcasts WebSocket `deployLifecycle` with `phase: "starting"` before the child process starts (issue #1980). Returns `400`, and broadcasts nothing, when the production directory or `scripts/prod-update.sh` (looked up in the directory the server was started from) is missing. |
| `POST /api/deploy/toolkit-refresh` | Reinstall user-global Kookr hooks/toolkit symlinks from the production worktree |
| `GET /api/plugins` | Fleet inventory for the Plugin Manager: every installed Claude Code plugin with id, installed/available version, tri-state `enablement` (enabled/disabled/default), `staleness` (state + source + `observedAt`), `loadSource`, best-effort always-on `alwaysOnTokens` (skipped and `null` for built-in marketplaces), and `uninstallGuard`. Returns `503 { error }` (uncached) on read failure rather than an empty list. When `KOOKR_PLUGIN_LOADOUTS` is on, opening it also runs the observe pass that detects plugin versions changed outside Kookr. |
| `POST /api/plugins/:id/update` | Update one plugin via `claude plugin update <id> -y --json` through the shared mutation lock + backup (R8). 409 (naming the lock holder) when a mutation is already in flight; no update-all. |
| `POST /api/plugins/install` | Install the kookr-toolkit marketplace plugin (first-run nudge; marketplace add + install) through the shared mutation lock, backing up `~/.claude/plugins` and restoring on failure. Replaces the removed `POST /api/deploy/plugin-install`. |
| `GET /api/plugins/fleet` | Read the fleet set (RFC `rfc-external-plugin-fleet`, slice 1): the installed plugins every Kookr-spawned Claude agent loads, the least specific loadout level (project, playbook and task-type loadouts override it per plugin). Returns `FleetStatus`: `plugins` (id → boolean), `fileStatus` (`missing` / `ok` / `malformed`), `activation` (`state` = `on` / `killed` / `unset`, `firstSpawnResolves`, `resumeReplays`, `reason`), `namedNotInstalled`, `lastCheck` (the last fleet check result or null), `checkRunning`, `externalChanges` (recent versions of fleet plugins changed outside Kookr, each with the running tasks still on the older version), `spawnGateDegradedTaskIds`, and `coverageNote` (Claude agents only, new spawns only). 503 when the server has no fleet runtime. |
| `PUT /api/plugins/fleet` | Replace the whole fleet set. Body `{ "plugins": { "<name>@<marketplace>": boolean, ... } }` (400 on a malformed body). Writes `<kookrDir>/plugin-fleet.json` only (never the user's own Claude settings), logs the before and after sets, bumps the config epoch so sessions started earlier show as drifted, and starts a fleet check in the background. Reaches new spawns only; a resume keeps its recorded loadout. Returns `FleetStatus`. |
| `POST /api/plugins/fleet/check` | Fleet check: start a one-shot print-mode Claude session with the Claude adapter's binary and plugin flags plus the fleet set's `enabledPlugins` (installed plugins only), read its `system/init` message and stop it before any model reply (about 5–10 s). Returns `FleetCheckResult`: per fleet plugin `loaded` (with version), `missing` or `errored` (with the `plugin_errors` text); `skipped` (named but not installed); `unexpected` marketplace plugins; and `otherErrors` (plugin errors that name no requested id, such as a plugin its marketplace renamed). `ok: false` with `error` when the probe itself failed. One check runs at a time; it also runs automatically after a fleet-set change, a Kookr plugin update of a fleet plugin, and a fleet plugin version change made outside Kookr. A pre-flight: it shows what a new agent would load. |
| `GET /api/plugins/loadouts` | Read the Kookr-owned plugin loadout store (RFC Layer 2 / slice 2a): the versioned desired state per scope level (`task-type` / `playbook` / `project`). The fleet level is not part of this file: see `GET /api/plugins/fleet`. Plugin-level only (R3a — no per-skill fields). |
| `PUT /api/plugins/loadouts/:level/:key` | Author the plugin loadout at one scope level (`task-type`/`playbook`/`project`) and key. Body `{ "plugins": { "<name>@<marketplace>": boolean, ... } }`; an empty `plugins` map removes the entry. 400 on an invalid level or malformed body. The launcher keys the scope levels by `project` = `projectId`, `playbook` = `playbookId`, and **`task-type` = the task's `agentType`** (e.g. `claude-code`), so author `task-type` entries by agent type. Authoring works regardless of the feature flag; spawns only honor loadouts when `KOOKR_PLUGIN_LOADOUTS` is on. `fleet` is not a valid level here (400); the fleet set is written through `PUT /api/plugins/fleet`. |
| `POST /api/plugins/loadouts/resolve` | Dry-run resolve: preview the `ResolvedLoadout` a launch context (`projectId`/`playbookId`/`taskType`, optional `mode` = `bypass` default / `normal`) would receive, WITHOUT spawning. Most-specific level wins per plugin, across task-type → playbook → project → fleet; the response also carries `pluginLevels` (the level that decided each plugin). It does not apply the installed filter a real spawn applies. `taskType` is the agent type (see the PUT row). |
| `POST /api/plugins/own-session/enablement` | Own-session assist (RFC G3/R4): enable/disable/reset a plugin for the operator's OWN interactive Claude Code sessions by an inverse single-key edit of `enabledPlugins` at `scope` (default `user`) via `ClaudeSettingsStore`, under the shared mutation lock + backup (R8). Body `{ pluginId, value: true\|false\|null, scope? }` (`null` resets to native default). Bumps the config epoch. 400 on an invalid id/value/scope; 409 (lock holder) when a mutation is in flight or the settings file changed concurrently. The UI shows the blast-radius + `/reload-plugins` disclosure before calling. |
| `POST /api/plugins/own-session/marketplace` | Own-session assist: add a marketplace for the operator's own sessions (`claude plugin marketplace add <source>`) under the shared lock + plugins-dir backup; bumps the config epoch. Body `{ source }`. |
| `POST /api/plugins/own-session/install` | Own-session assist: install a plugin for the operator's own sessions — a combined plugins-dir + settings op ordered per R8 (mutate plugins → mutate settings; undo in reverse). Body `{ pluginId, marketplaceSource?, enableAfterInstall?, scope? }`. Verifies the install landed (registry) before enabling; bumps the config epoch. |
| `GET /api/plugins/config-drift` | Reload-drift surface (RFC "Surfacing reload drift"): the current config epoch plus the non-terminal Kookr-managed Claude sessions stamped with an older epoch (`staleSessions` + `staleCount`), so the dashboard can show "N sessions started before your last change" with a restart action. `externalCoverageNote` states that the operator's external-terminal sessions are out of Kookr's coverage. Degrades to an empty surface rather than erroring. |
| `GET /api/plugins/auto-update` | Fleet-aware auto-update surface (RFC Layer 4 / R6): per-plugin `policy` (`off`/`notify`/`apply-when-idle`), each plugin's `lastDecision` + persistent `banner` + `rollbackAvailable`, the recent audit trail (`recentDecisions`), and `applyEnabled` (the `KOOKR_PLUGIN_AUTO_UPDATE` gate). Reads installed plugin ids from the on-disk registry unioned with store policies, banners, and snapshots (no `claude plugin list` spawn). Returns `503 { error }` (uncached) on read failure rather than an empty surface. |
| `PUT /api/plugins/:id/auto-update` | Set a plugin's auto-update policy. Body `{ policy: "off" \| "notify" \| "apply-when-idle" }`. `apply-when-idle` writes the native per-marketplace `autoUpdate:false` (dual-writer guard) while any plugin in the marketplace holds it, and reverts on return to `off`. 400 on an invalid id/policy; 409 (lock holder) when a mutation is in flight. |
| `POST /api/plugins/:id/auto-update/evaluate` | Operator-triggered "evaluate now": run one idle-gated auto-update evaluation for the plugin through the shared lock + backup, writing an audit decision. 400 on an invalid id; 409 (lock holder) when a mutation is in flight. |
| `POST /api/plugins/:id/auto-update/rollback` | Roll a plugin back to its retained, scoped pre-update snapshot (RFC Layer 4). Bumps the config epoch and raises a `post-session` banner so sessions already on the new version surface a restart prompt via the drift surface. 400 on an invalid id; 409 (lock holder) when a mutation is in flight. |
| `POST /api/plugins/:id/auto-update/dismiss-banner` | Dismiss a plugin's persistent auto-update banner (verify-failure / rollback-failure / post-session restart). 400 on an invalid id; 409 (lock holder) when a mutation is in flight. |

#### Agent blacklist

`GET`/`PUT /api/settings` persist `claudeAccountFailoverOrder`, the opt-in automatic
Claude account failover list (issue #4240): an array of registered account names
(`host` included), trimmed and de-duplicated, in the order a usage-limited task
is moved through them (and a new launch whose default account is out of quota
starts on the first one that is not). Absent or empty means off, and only listed
accounts are ever used. Read live, no restart. See
[claude-accounts](./claude-accounts.md#automatic-failover-opt-in).

`GET`/`PUT /api/settings` persist `blacklistedAgentTypes` (an array of concrete
agent types such as `claude-code`). A listed agent cannot be spawned from the
dashboard, CLI, schedules, child tasks, round-robin, or migration until it is
removed. The launch API refuses an explicit request with HTTP 403 and
`code: agent_blacklisted`. Launch pickers hide blacklisted agents; Settings
shows them struck through so they can be un-blacklisted. In-flight sessions
are not auto-killed.

An implicit or round-robin launch whose registered pool is emptied only by
unusable Grok session authentication is not a blacklist refusal. That path
returns HTTP 503 with `code: grok_auth_preflight` and `loginCommand`, and
creates no task (issue #3178). An explicit non-blacklisted `grok-build` pin
still reaches adapter preflight.

#### Ask reminders

`askReminders` (issue #3929) sets when an unanswered `kookr ask` question is
brought back to the operator on Telegram, as a reply to the question's message.
It applies at the next sweep (every 30 seconds) after a successful update.

| Field | Default | Bounds | Effect |
| --- | --- | --- | --- |
| `afterMinutes` | `[10, 60]` | up to 6 whole minutes, `1`–`10080` each | Reminders this many minutes after the question was sent. `[]` turns every reminder off, the two below included. |
| `thenEveryMinutes` | `240` | `0`, or `30`–`10080` | After the last of `afterMinutes`, one more every this many minutes. `0`: no repeat. |
| `beforeCloseMinutes` | `10` | `0`–`10080` | One last reminder this many minutes before the question closes. `0`: none. |

A field that is out of bounds falls back to its default, with a warning in the
response. Whatever the setting, a question gets at most 6 reminders of the
schedule plus the one before it closes, two reminders of one question are at
least 10 minutes apart, and all questions together get at most 6 reminders an
hour (the others wait for the next sweep with room). No reminder is sent while
local time is inside a `quietHours` window; the points of the schedule missed
there, or while the server was down, are owed as one reminder, never a burst.
Each sent reminder is stored on the ask as `reminders: [{ at, kind?, messageId? }]`.

#### Idempotency ledger retention

The `GET`/`PUT /api/settings` surface accepts these retention settings. They
apply live after a successful update and are also used when the server starts:

| Setting | Default | Bounds | Effect |
| --- | --- | --- | --- |
| `idempotencyLedgerTtlMinutes` | `1440` (24h) | `1`–`10080` (7 days) | Rolling age after which a finalized key may be processed again. At exactly the TTL boundary the key is still replayable; expiry occurs only after it. |
| `idempotencyLedgerMaxEntries` | `10000` | `1`–`100000` | Maximum finalized entries retained. When exceeded, the oldest entries are evicted by `createdAt`, with the key as a stable tie-breaker. Evicted keys may be processed again. |

The ledger persists each row's original `createdAt` timestamp, not a derived
expiry time, so changing the TTL or restarting the server cannot make
compaction unsafe. Compaction rewrites the complete bounded file through the
same atomic fsync-and-rename path used for normal ledger updates. Current
entries and cumulative expiry/eviction counters are available in
the `idempotencyLedger` field of `GET /api/health` and the `/metrics` Prometheus families
`kookr_idempotency_ledger_*`.

#### `GET /api/deploy/status` — `lastRestart` (optional)

After a successful `pnpm prod:restart` / `scripts/prod-restart.sh`, the response
may include:

```json
{
  "lastRestart": {
    "at": "2026-08-03T12:00:00Z",
    "m1Seconds": 5,
    "m2Seconds": 40,
    "apiBlackoutSeconds": 3.0,
    "dominantPhase": "M2-ready",
    "portFreeSeconds": 2,
    "smokeSeconds": 45,
    "totalSeconds": 45,
    "path": "script"
  }
}
```

Source: `{dataDir}/last-restart-metrics.json` (`~/.kookr` on port 4800, or
`~/.kookr-<port>` otherwise). Missing or corrupt file ⇒ field omitted (never 500).

To measure blackout independently with a 10ms curl loop (not a CI gate), see [API Blackout Probe](api-blackout-probe.md).

### Reasoning effort

`agentEffort` is a per-agent-type map in settings (`~/.kookr/settings.json`,
editable in the dashboard's Settings → Task Management) that sets the default
reasoning-effort level spawned agents launch at:

```json
{ "agentEffort": { "claude-code": "high", "codex-cli": "medium" } }
```

When set, the adapter launches `claude-code` with `--effort <level>` and
`codex-cli` with `-c model_reasoning_effort="<level>"`. Allowed levels are
agent-specific (`claude-code`: `low|medium|high|xhigh|max`; `codex-cli`:
`none|minimal|low|medium|high|xhigh|max|ultra`); model pins can narrow the set.
In particular, `gpt-6-astra` rejects `none` and `minimal`. Invalid configured
`(agent, level)` pairs are dropped on save with a warning. Kookr defaults Codex
tasks to `gpt-5.6-sol` with no effort override (model-native default). Override the model with
`KOOKR_CODEX_MODEL` (for example `gpt-5.6-luna`). If `agentEffort` is missing,
empty, or lacks a `codex-cli` entry, no effort flag is passed. Without a
per-task model pin, an explicit `ultra` request selects the Sol model because
Luna does not advertise `ultra`. An explicit per-task model remains authoritative.
A per-task `effort` on `POST /api/tasks`, the dashboard Launch dialog /
Quick Launch, or `kookr-spawn --effort` overrides the settings default
for one launch. Schedules may also pin
`effort` / `model` on create/update; those values are forwarded into each
spawned task. Resolution order: per-task override → per-schedule value →
per-agent-type setting → unset (CLI/model default). Stock binaries skip
fork-only model and effort overrides.

### Admin / runtime control

`/api/admin/*` routes tune and inspect a running Kookr server without a restart.
Loopback requests are trusted. Non-loopback callers must pass the normal owner
API authentication for the server and also send `x-kookr-admin-token: <token>`
matching `KOOKR_ADMIN_TOKEN`. Requests that reach an admin route without the
admin token return `403 {"error":"admin-forbidden"}`.

#### `GET /api/admin/log-level` and `POST /api/admin/log-level`

`GET /api/admin/log-level` returns:

```json
{
  "level": "info",
  "default": "info",
  "ttlExpiresAt": null
}
```

`level` is the active runtime level. `default` is the level seeded at boot from
`KOOKR_DEBUG`. `ttlExpiresAt` is an ISO timestamp when a TTL override is active,
or `null` when the current level is sticky.

`POST /api/admin/log-level` accepts:

```json
{ "level": "debug", "ttlSeconds": 300 }
```

Valid levels are `error`, `warn`, `info`, and `debug`. `ttlSeconds` is optional:
omit it for a sticky runtime change, or pass a positive number of seconds to
auto-revert to `default`. Sub-second and non-positive TTLs are rejected, and TTLs
longer than 24 hours are capped at 24 hours. Success returns the same shape as
`GET`; invalid JSON returns `400 {"error":"invalid-json"}`, and validation
failures return `400` with `error` (`invalid-level` or `invalid-ttl`) and
`validLevels`.

Example:

```bash
curl -fsS -X POST http://127.0.0.1:4800/api/admin/log-level \
  -H 'content-type: application/json' \
  --data '{"level":"debug","ttlSeconds":300}'
```

#### `GET /api/admin/operational-alert-config` and `POST /api/admin/operational-alert-config`

`GET /api/admin/operational-alert-config` returns the live thresholds and the
boot defaults seeded from `KOOKR_ALERT_*` environment variables:

```json
{
  "config": {
    "cpuPercent": 0,
    "memoryPercent": 0,
    "eventLoopDelayMs": 0,
    "processRssBytes": 3221225472,
    "dataDirectoryFreePercent": 5,
    "dataDirectoryFreeBytes": 2147483648,
    "circuitBreakerOpenMs": 30000,
    "providerFallbackSubstitutions": 5,
    "providerFallbackWindowMs": 600000,
    "providerPausedMs": 300000,
    "sustainSamples": 3
  },
  "default": {
    "cpuPercent": 0,
    "memoryPercent": 0,
    "eventLoopDelayMs": 0,
    "processRssBytes": 3221225472,
    "dataDirectoryFreePercent": 5,
    "dataDirectoryFreeBytes": 2147483648,
    "circuitBreakerOpenMs": 30000,
    "providerFallbackSubstitutions": 5,
    "providerFallbackWindowMs": 600000,
    "providerPausedMs": 300000,
    "sustainSamples": 3
  }
}
```

`POST /api/admin/operational-alert-config` accepts a partial object with one or
more known fields: `cpuPercent`, `memoryPercent`, `eventLoopDelayMs`,
`processRssBytes`, `dataDirectoryFreePercent`, `dataDirectoryFreeBytes`,
`circuitBreakerOpenMs`, `providerFallbackSubstitutions`, `providerFallbackWindowMs`,
`providerPausedMs`, and `sustainSamples`. Threshold fields must be finite numbers greater than or
equal to zero. `sustainSamples` must be an integer greater than or equal to one.
Unknown fields are ignored, but at least one known field must be present.
Success returns the same shape as `GET`; validation failures return `400` with
`error`, `field` when applicable, and `validFields`.

Example:

```bash
curl -fsS -X POST http://127.0.0.1:4800/api/admin/operational-alert-config \
  -H 'content-type: application/json' \
  --data '{"cpuPercent":90,"sustainSamples":2}'
```

#### `GET /api/admin/operational-alerts`

The response is an in-memory ring buffer of recent operational alert fire and
recovery events:

```json
{
  "generatedAt": "2026-05-13T00:02:00.000Z",
  "limit": 100,
  "alerts": [
    {
      "id": 1,
      "key": "resource:cpu",
      "metric": "cpu",
      "firstFiredAt": "2026-05-13T00:00:00.000Z",
      "lastFiredAt": "2026-05-13T00:00:00.000Z",
      "recoveredAt": "2026-05-13T00:01:00.000Z",
      "active": false,
      "fireCount": 1,
      "alert": { "type": "alert", "severity": "warning" },
      "recoveryAlert": { "type": "alert", "severity": "info" }
    }
  ]
}
```

#### `GET /api/admin/drain`, `POST /api/admin/drain`, and `POST /api/admin/resume`

`GET /api/admin/drain` returns whether the server accepts new launches and how
many tasks are currently running:

```json
{
  "accepting": true,
  "draining": false,
  "runningTasks": 0
}
```

`POST /api/admin/drain` enters drain mode. New task launches are refused, but
running agents continue. `POST /api/admin/resume` leaves drain mode and accepts
launches again. Both POST routes return the drain state plus `changed`, which is
`false` for idempotent no-op calls:

```json
{
  "accepting": false,
  "draining": true,
  "since": "2026-05-13T00:00:00.000Z",
  "runningTasks": 2,
  "changed": true
}
```

#### `GET /api/orchestration/status`, `POST /api/orchestration/pause`, and `POST /api/orchestration/resume`

Orchestration pause/resume (issue #2672) is a first-class, named surface over
SAFE MODE (the `automationKillSwitch` setting): it lets a human — or the
orchestrator itself on a soft-quota trigger — pause the autonomous fleet without
hand-editing the whole settings document. Pausing engages SAFE MODE (running
implementers keep working; no new autonomous launches) and writes a durable
pause record at `~/.kookr/playbook-state/orchestrator/quota-pause.json`
(who / why / since / source). Resuming disengages SAFE MODE and clears the
current pause while retaining its lifecycle history. This is distinct from drain (which refuses *all* launches, including the
merge-review children an in-flight implementer may still need) and from the
`quotaHeadroomThreshold` Claude-launch admission gate.

The file is a version-3 lifecycle ledger. Each record is `active`, `ended`,
`cancelled`, or `unresolved`, and keeps its start timestamp plus any terminal
timestamp and source. Older single-record files are read as `unresolved`: they
remain visible in audit history, but their duration is not guessed into the
known overlap.

A **human** pause is sticky against auto-resume — `auto: true` will not lift it.
An explicit resume (CLI or `POST /api/orchestration/resume` without `auto`)
clears it, and so does a human turning the automation kill switch off
(`automationKillSwitch=false` on the settings write) when the on-disk record was
created by that switch. A **soft-quota** pause (the orchestrator's standing-order
response to near-exhausted default-agent quota) auto-resumes once utilization
falls to/below 80% or the window resets. The `resume` route's `auto: true` (the
orchestrator's auto-resume) still declines to lift a human pause.

`GET /api/orchestration/status` returns:

```json
{
  "safeMode": { "engaged": true, "since": "2026-08-18T08:05:04.931Z" },
  "paused": true,
  "pause": {
    "schemaVersion": 3,
    "id": "pause-2026-08-18T08:05:04.931Z",
    "paused": true,
    "lifecycle": "active",
    "source": "human",
    "reason": "operator pause until provider weekly quotas reset",
    "pausedAt": "2026-08-18T08:05:04.931Z",
    "pausedBy": "jean",
    "mechanism": "automationKillSwitch"
  },
  "currentPause": { "active": true, "record": { "lifecycle": "active" } },
  "pauseProvenance": {
    "historicalOverlap": {
      "windowStart": "2026-08-17T08:05:04.931Z",
      "windowEnd": "2026-08-18T08:05:04.931Z",
      "overlapMs": 0,
      "overlapFraction": 0,
      "completeRecordCount": 0,
      "incompleteRecordCount": 0
    },
    "incompleteRecords": []
  },
  "quota": {
    "agentType": "grok-build",
    "supported": false,
    "reason": "no supported non-key Grok weekly-quota signal (session/OIDC only; XAI_API_KEY is disallowed) — Phase B follow-up, issue #2672"
  },
  "recommendation": { "action": "none", "reason": "human pause is sticky; auto-resume will not lift it (explicit human resume or kill-switch-off will)" }
}
```

`POST /api/orchestration/pause` accepts an optional JSON body
`{ "reason"?: string, "by"?: string, "source"?: "human" | "soft-quota", "notes"?: string[] }`
(a bare pause defaults to a human pause). `POST /api/orchestration/resume`
accepts `{ "by"?: string, "auto"?: boolean }`. Both return the same status shape;
`resume` adds `resumed` (and `resumeDeclinedReason` when a soft `auto` resume
declined to lift a human pause). `currentPause` reports only the explicit
current lifecycle; `pauseProvenance.historicalOverlap` reports known overlap in
the trailing 24-hour window, and `pauseProvenance.incompleteRecords` reports
unresolved spans that must not be counted as active.

The same operations are available from the CLI: `kookr orchestration pause`,
`kookr orchestration resume`, and `kookr orchestration status`.

## Open Artifacts

Owner-only routes backing the Open Artifacts detection and setup wizard (denied to read-only viewers by `createApiAuthMiddleware`).

### `GET /api/open-artifacts/status`

Detects the local Open Artifacts installation state (`OpenArtifactsStatus`): Node.js version compatibility (`>= 22.18.0`), CLI binary/version/path, shared skill status, configured `serverPort` from `~/.agents/open-artifacts/settings.json`, daemon status (including `portConflictWithKookr` against reserved ports `4800`/`4801`), per-harness plugin status (`antigravity`, `claude-code`, `codex`, `grok`, `hermes`), summary counts/readiness, manual fallback commands, and `checkedAt`.

### `POST /api/open-artifacts/action`

Runs one setup action (`OpenArtifactsActionRequest`):

- `{ "action": "install-cli" }`
- `{ "action": "install-harness", "harness": "antigravity" | "claude-code" | "codex" | "grok" | "hermes" }`. On an outdated Claude Code plugin it runs `claude plugin marketplace update` and `claude plugin update`. For every harness, `message` says when the plugin is still outdated afterwards.
- `{ "action": "install-shared-skill" }`
- `{ "action": "configure-port", "port"?: number }`
- `{ "action": "start-daemon" }`
- `{ "action": "restart-daemon" }`

Returns `200` with `OpenArtifactsActionResult` (`status: "ok" | "warn" | "blocked"`, `action`, `message`, optional `manualCommands`, and refreshed `openArtifacts` status; `warn` indicates an update action completed but the harness plugin remained outdated or unverified afterwards), `400` on invalid JSON or validation error, `409` when another setup action is already running (`OpenArtifactsBusyError`), or `500` with `OpenArtifactsActionError` (including `manualCommands` and best-effort refreshed `openArtifacts` status on command failure).

## Dictation corpus

The dashboard reviews the archive owned by its configured speech service. These
routes use the existing owner authentication and mutation CSRF checks. They
accept identifiers, never filesystem paths or caller-selected upstream URLs.
Before forwarding any annotation, Kookr checks that the service advertises the
version-one corpus capability. Unsupported services return an explicit
limitation while ordinary dictation remains available.

The bundled speech service authenticates its underlying `/corpus/*` HTTP routes
with a bearer credential stored in the existing private corpus directory.
Kookr reads the credential through the same directory used by the Docker bind
mount and forwards it only to a configured loopback speech address. A public
proxy marker or forged forwarded address cannot authenticate a request. Remote
dictation remains available even when corpus access is unsupported.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/stt/corpus/capabilities` | Report support and whether collection is enabled. |
| `GET /api/stt/corpus/records` | List recordings and annotations; `offset` and `limit` page the list, at most 200 per page. |
| `GET /api/stt/corpus/records/:id` | Read original metadata, annotations, completeness and audio availability. |
| `GET /api/stt/corpus/records/:id/audio` | Play the original audio after validating its stored hash. |
| `POST /api/stt/corpus/records/:id/annotations` | Save a versioned submission, task association or per-recording review. |
| `DELETE /api/stt/corpus/records/:id` | Delete that example and its annotations; repeated deletion is harmless. |
| `GET /api/stt/corpus/export` | Export separate verified pairs and unreviewed candidates in a versioned manifest. |
| `GET /api/stt/corpus/submissions/:submissionId/task` | Recover the actual task receipt when the browser missed the launch acknowledgement. |

Annotation operations carry an `operationId` for idempotent retries. Submission
and task annotations also require the capture token and matching `draftId` and
`field`. A task annotation must match a successful server receipt. Review writes
carry `expectedRevision`; a concurrent correction returns a conflict instead of
overwriting another review. A faithful reference requires complete, readable
audio and explicit listening confirmation. Pending audio publication returns
`409 corpus_pending`, so the browser keeps its submission for retry.

Submission `recordingIds` contains the ordered retained clips whose ownership
the archive validates. Optional `unavailableRecordings` entries retain omitted
clip identifiers, their zero-based `position` in the original field sequence,
and a bounded `reason`. These are omission facts, not validated links to audio.
Retained and unavailable entries together are limited to 32 clips. The browser
freezes both lists before its first annotation write so retries stay idempotent.

See [speech recognition](speech-recognition.md#retaining-edits-and-reviewing-recordings)
for the review workflow, privacy boundary and capture limits.

## WebSocket

| Endpoint | Description |
| --- | --- |
| `ws://host:port/ws` | Real-time updates, snapshots, alerts, and suggestions |
| `ws://host:port/ws/terminal/:sessionId` | Interactive terminal bridge using binary frames over the dtach session |
| `ws://host:port/ws/lucy-live` | Hands-free spoken conversation with Lucy (owner only; JSON control messages plus binary PCM16 16 kHz microphone audio; see [Lucy live](lucy-live.md)) |

### WebSocket message protocol

The `/ws` channel carries UTF-8 JSON objects. Every application message has a
string `type` discriminator. Unknown or malformed client messages are rejected
with an `alert` frame instead of being routed to a handler. The
`/ws/terminal/:sessionId` and `/ws/lucy-live` channels are separate (binary
terminal frames; Lucy live's own message contract in
`src/shared/contracts/lucy-live.ts`); the message tables below apply only to `/ws`.

Inbound messages are limited to 1,000,000 bytes on `/ws` and 8,000,000 bytes on
`/ws/terminal/:sessionId`. The server closes connections that exceed the
applicable limit with WebSocket close code `1009`.

On connect, the server sends a full `snapshot` first. Owner sessions may then
receive startup alerts and the latest optional side-channel state
(`resourceStatus`, `fleetVitals`, `githubUpdate`, `projectSummaries`,
`quotaStatus`, `circuitBreakerStatus`, `diagnosticReport`) when those stores
have data.
Read-only viewer sessions receive only a scope-filtered `snapshot` plus
scope-filtered `projectSummaries`.

There is no client-supplied resume cursor. Reconnect by opening a new `/ws`
connection and treating the first `snapshot` as the baseline. Later
`snapshot` frames replace the dashboard baseline, while `update` frames refresh
one agent state and other frames update their named subsystem. `serverRevision`
is an optional remote-control-plane revision on `snapshot`, not a general
delta sequence number.

### Server-to-client messages

| `type` | Purpose | Key fields |
| --- | --- | --- |
| `snapshot` | Full dashboard baseline on connect, resync, soft-backpressure re-base, and the first post-boot flush. Carries the delta-protocol stream identity `(epoch, seq)` (issue #1754) so a client can detect an epoch change / seq gap and re-base. | `agents`, `serverCwd`, optional build/speech/achievement/task relation/workspace fields including `sweepRunning` and `sweepProgress`, optional `epoch`, `seq` |
| `delta` | Coalesced per-flush change envelope (issue #1754 Stage 2). After the first full-snapshot baseline, steady-state fan-out emits this instead of a full snapshot when `KOOKR_WS_DELTA` is on (default). Soft-skipped sockets get a snapshot re-base before any further delta. An agent whose only change is the clock readings in `sessionHealth` (ages, progress times, terminal byte counter) is not sent again. Kill-switch: `KOOKR_WS_DELTA=0`. | `epoch`, `seq`, optional `agents.{upserts,removed}`, `taskRelations`, `aggregates` |
| `lucy_launch` | Lucy's launch proposals (issue #3676; on by default, absent when `KOOKR_LUCY_LAUNCH=0`), sent to every open owner dashboard connection and never to read-only viewers. Exactly one of `proposal` (a card to show; nothing is launched yet), `outcome` (launched, refused, declined, cancelled or expired) or `report` (a task she launched has finished, needs the operator, went quiet, lost contact with Kookr, or failed after it said it was done; `report.kind` is `finished`, `needs_input`, `stalled`, `lost_contact` or `failed`; the text is ready to be spoken). A card that is still held is sent again to an owner dashboard that connects later (the same message, once, right after the connection opens), and the browser ignores one it already shows. | `conversationId`, one of `proposal`, `outcome`, `report` |
| `lucy_says` | One line Lucy writes in her thread on her own, about a task she did not launch: it failed ("Docs link audit failed."), went quiet (`stale_agent`; a single line adds "it is waiting for an answer to its question" when the task has one open, never from what the task printed), Kookr lost contact with it (`hook_disconnected`), it keeps hitting the same error (`repeated_error`: "Docs link audit keeps hitting the same error."), it hit a merge conflict (`merge_conflict`: "Docs link audit has hit a merge conflict."), its model API fails (`api_error`: "Docs link audit is getting API errors.", or "is stopped by an API billing or sign-in error." when the finding is critical; the sentences are fixed and never quote the error text), went over its spend warning (`budget_exceeded`: "Docs link audit is at $51.25, over its $50.00 alert." at the alert and "is at $101.00, at least twice its $50.00 alert." at twice it, or "has gone over its budget." when either amount is missing; one line per task, even when it crosses twice the alert soon after; after a server restart a task already over budget is reported once more), or it said it is finished (`completion_ready`) and is still waiting for a review ten minutes later ("Docs link audit says it is finished and wants your review."; when the task opened a pull request and Kookr knows its state at the time the line is written, it adds "Its pull request #12 is open, checks passing.", "is already merged", "was closed without merging" or "is still a draft"). That last event is never sent at once: Kookr closes almost every task that signals it is finished within minutes, so it is held for ten minutes and dropped unless the task is then still open and still carries the signal. The first event is sent at once; the ones that follow within two minutes are sent together as one line when that window closes ("Two more tasks want your review: A and B."), leaving out any that is no longer true, so at most one line goes out every two minutes. The same task and the same kind of event are not written twice within ten minutes; a task stopped by hand, cut off by a server restart, or launched by Lucy herself, for the events `lucy_launch` reports (failed, quiet, lost contact, wants review) while the server that launched it still runs, is left out; a conflict, repeated errors, API errors or budget on her task are written like any other, and a task she launched that the server has forgotten (the last 200 are remembered, also across a restart) is written about like any other. Sent to the owner dashboard connections open at that moment and never again: nothing on connect, reconnect or reload, and a line that reached no dashboard is dropped. A kind the operator muted (`POST /api/lucy/says-mute`) is never sent, alone or inside a grouped line. Written into the thread only, never spoken. A task is named when its title may be said aloud (cut to at most its first four words when it is only too long (a trailing "for", "the" and the like is dropped, unless fewer than two other words or ten characters would be left, and then the first four words are kept)); a task whose title cannot be said is named by its project and the first characters of its id. | `id`, `kind` (`task_failed`, `task_repeated_error`, `task_merge_conflict`, `task_api_error`, `task_stalled`, `task_lost_contact`, `task_over_budget`, `task_wants_review`, `several`), `kinds?` (only on a grouped line: the kinds it covers), `chips?` (follow-up requests the server built for the first task the line names, shown as buttons: "What went wrong with <task>?" and "Read the terminal of <task>" for a failure, an error, a conflict, API errors or lost contact; "What is <task> doing?" for a task gone quiet; none for budget or review lines; only the task's sayable name goes into them, never anything from its output), `text`, `taskIds`, `at` |
| `lucy_action` | Lucy's proposals to act on an existing task: answer a question it asked, send it a reply, or close it once it says it is finished (on together with launching, absent when `KOOKR_LUCY_LAUNCH=0`). Sent to every open owner dashboard connection and never to read-only viewers. Exactly one of `proposal` (a card to show, with the task, the question and the chosen choice, or the whole text that will be typed; nothing is sent or closed yet) or `outcome` (`done`, `refused` with a one-sentence `reason`, `declined`, `cancelled` or `expired`). A card that is still held is sent again to an owner dashboard that connects later, right after the connection opens. Contract: `src/shared/contracts/lucy-action.ts`. | `conversationId`, one of `proposal`, `outcome` |
| `update` | Refresh one agent's current state. | `agentId`, `state` |
| `alert` | Surface an anomaly, validation error, or handler error. | `agentId`, `summary`, `details`, `severity`, optional `operationalAlert` `{ key, metric, state }` for operational alert fire/recovery events |
| `githubUpdate` | Push GitHub PR/issue state for one task. | `taskId`, `prs`, `issues`, `changes` |
| `playbooks` | Return playbook discovery results for a cwd. `checkoutMissingPlaybooks` (issue #3764) is present only when project playbooks exist on the remote default branch but are absent from the checkout at `cwd`, for example when the checkout is on an old branch. | `cwd`, `playbooks`, optional `capabilities`, optional `checkoutMissingPlaybooks` `{ defaultBranchRef, checkoutBranch?, missing[] }` (`defaultBranchRef` is the ref compared against, e.g. `origin/main`; `checkoutBranch` is omitted on a detached or unknown HEAD; `missing` lists the absent playbook file names, sorted, never empty) |
| `suggestion` | Suggest operator replies or quick actions for an agent. | `agentId`, `suggestionId`, `suggestions`, `quickActions` |
| `projectSummaries` | Update the project sidebar summary list. | `projects` |
| `coordinator.snapshot` | Update coordinator findings, chips, outputs, and chains. | `coordinator` |
| `observed.snapshot` | Hermes observed-activity lane (hermes-fleet#15). Only broadcast when `KOOKR_HERMES_FLEET` is on; owner/full-scope viewers only. Never task-bound. | `observed` |
| `dashboardSelection` | Acknowledge or broadcast the active dashboard selection for this connection. | `selectedTaskId`, `selectedSessionId`, `selectionVersion` |
| `emptyEnterDecision` | Return the server decision for an empty terminal Enter intent. | `decision` |
| `contributionWarning` | Warn that a project's contribution attempt budget is near or past a limit. | `project`, `message`, `severity` |
| `achievement:unlocked` | Notify the UI that an achievement was unlocked. | `id`, `name`, `emoji`, `description`, `unlockedAt` |
| `achievement:reset:ack` | Acknowledge an achievement reset request. | `success`, optional `error` |
| `quotaStatus` | Push current Claude API quota window utilization. | `quota` |
| `resourceStatus` | Push sampled server-host CPU, memory, and event-loop status. | `status` |
| `fleetVitals` | Push machine and fleet vitals for the dashboard, every 2 seconds with `resourceStatus`: CPU, memory, GPU load and video memory (`machine`), and agents, subagents, tokens per second and tool calls per minute (`fleet`). Display only; nothing is stored. A reading that cannot be measured is `null`, never `0`. The copy sent on connect also carries `history`, the last five minutes kept in memory, so trend lines draw at once. | `sample`, optional `history` |
| `circuitBreakerStatus` | Push wrapped-dependency circuit breaker snapshots. | `breakers` |
| `schedules` | Push scheduled-task list state. Each `executionLedger` holds the 3 newest runs, as in `GET /api/schedules`. | `schedules`, `revision`, `status` |
| `scheduleFired` | Notify that a schedule launched a task. | `scheduleId`, `taskId` |
| `workspaceView` | Return contribution-workspace candidates and cleanup results. | `view`, optional `error`, `cleanupResult`, `cleanupResults`, `diagnosticLaunch` |
| `workspaceCleanupDetail` | Return detail for a cleanup candidate worktree. | `worktreePath`, optional `detail`, `error` |
| `worktreeCleanupVerdicts` | Whether each worktree a task owns can be removed on completion, and why not. Same inspection the completion cleanup runs. | `taskId`, `verdicts`, optional `error` |
| `workspaceSweepProgress` | Broadcast live cross-project cleanup sweep progress. | `runId`, `startedAt`, `index`, `total`, `projectId`, `status`, `counts`, optional `result` |
| `workspaceBulkRemoveProgress` | Broadcast per-row progress of a Probably-safe bulk reclaim (remove path, keep branch). | `runId`, `index`, `total`, `projectId`, `worktreePath`, `status`, optional `result` |
| `workspaceSweepComplete` | Report completion of a cross-project cleanup sweep. | `runId`, `startedAt`, `finishedAt`, `projects`, optional disk-aware `report` |
| `workspaceSweepBusy` | Report that another cleanup sweep already holds the lock. | `holderPid`, `heldSince` |
| `workspaceSweepReport` | Reconstructed Removed/removal-failed sweep manifest from the durable ledger (reconnect-after-completion). | `runId`, optional `report` |
| `diagnosticReport` | Push the latest self-diagnostic report when findings exist. | `report` |
| `ossAttempts` | Push OSS contribution-attempt store state and refresh status. | `store`, optional `refreshStatus` |
| `wsBackpressureNotice` | Compact dashboard fan-out notice (issue #1725): `resyncNeeded` after one socket drains from bufferedAmount backpressure (it may have missed frames while skipped); `loadShedActive`/`loadShedRecovered` when the event-loop-delay load-shed gate engages/disengages (full snapshots are suspended while active). Older clients ignore unknown `type`s, so this is forward-compatible with no required frontend change. | `kind`, optional `scopeKey`, optional `eventLoopDelayP95Ms` |
| `dictationLaunchResult` | Correlated result for a dictation submission. A task ID is sent only after the server records the successful launch receipt; an error leaves the submission unassociated. | `submissionId`, optional `taskId` or `error` |
| `deployLifecycle` | Pre-blackout deploy notice (issue #1980). Broadcast on successful `POST /api/deploy/trigger` **before** `prod-update` is spawned so connected dashboards can set the sticky session deploy flag (ConnectionBanner “Redeploying”) while the WebSocket is still open. Older clients ignore unknown `type`s safely. **Not emitted** by script-path `pnpm prod:restart` / `scripts/prod-restart.sh` without the trigger route — see [low-downtime redeploy runbook](../runbooks/low-downtime-redeploy.md#deploylifecycle-coverage). | `phase` (`starting`) |
| `operatorAsks` | The `kookr ask` questions Lucy shows in the avatar panel: every question still waiting for the operator, plus those closed in the last 10 minutes (answered in Kookr or on Telegram, expired, cancelled). Always the whole list, newest first: every waiting question, and the 8 most recently closed ones. The list is sent again when a task that still has a waiting question completes, fails or is cancelled, so `taskEnded` changes on screen without waiting for another question to change. Sent to **owner** connections only, on connect and whenever a question is sent or closed on either channel. | `asks` (each `id`, `taskId`, `taskName?`, `taskEnded?`, `defaultOption?`, `expiryOutcome?` (only on Kookr's own questions), `question`, `context?`, `options`, `links?` (`{url, label?}`, shown as buttons), `allowText`, `state`, `createdAt`, `expiresAt`, `answer?`, `answeredVia?` (`telegram`/`dashboard`), `resolvedAt?` (always set once closed), `resolution?`, `taskDelivery?` (`delivered`/`failed`: whether the answer could be typed into the task)), `announce?` (id of the question just created; Lucy reads that one aloud once), `serverNow?` (the server's clock in ms when the list was built; the panel times the 10-minute closed-card window with it, so a wrong browser clock does not matter) |
| `operatorAskResult` | Reply to the sender of `answerAsk`: whether the answer was recorded. A refusal is followed by a fresh `operatorAsks`. | `askId`, `ok`, `reason?` (`already_answered`, `expired`, `cancelled`, `task_gone`, `bad_option`, `text_not_allowed`, `not_declinable` (a decline of a question Kookr asks itself), `not_found`, `unavailable`, `failed`) |
| `wisdomReview` | The monthly wisdom review (issue #4316) for the dashboard banner and panel: the open review, or one closed in the last week, else `null`. Blind while open: claims and conditions only, keyed by opaque item tokens; the `result`, which names proverb controls, appears only once the review is closed. Owner connections only, on connect and on every change. See [wisdom-store](wisdom-store.md#review-and-delivery). | `review` (`month`, `state`, `deadline?`, `items[]` of `{item, claim, applies_when, fails_when, rating?}`, `rated`, `total`, `comment?`, `result?`) or `null` |
| `wisdomReviewResult` | Reply to the sender of `wisdomReviewRate`, `wisdomReviewSubmit` or `wisdomReviewComment`. A refusal is followed by a fresh `wisdomReview`. | `ok`, `reason?` (`no_review`, `closed`, `unknown_item`, `already_rated`, `nothing_rated`, `invalid`, `unavailable`, `failed`) |
| `lucyPermissionCards` | Lucy's permission cards (issue #3932): every task whose agent has waited on a permission prompt past `lucyPermissionNoticeAfterSeconds` (default 60). The whole list, owner connections only, on connect and on every change. `announce` is set only on the message that should make her speak: the panel then fetches the clip from `POST /api/lucy/permission-notice/speak` with the notice id. `announce.text` is the sentence itself; the panel writes it in her thread when no clip could be fetched (no speech service, or it failed), and never sends it back to be spoken. | `cards` (`promptId`, `taskId`, `agentId`, `taskName?`, `toolName`, `command`, `since`, `permissionRequest?`, `approveKey?`, `denyKey?`), `announce?` (`noticeId`, `promptIds`, `text?`) |
| `claudeAccountSwitchResult` | Reply to the sender of `switchClaudeAccount`. | `requestId`, `taskId`, `ok`, `outcome?` (`relaunched`, `queued`, `pinned`, `unchanged`), `from?`, `to?`, `error?`, `code?` (the codes `POST /api/tasks/:id/claude-account` answers) |

### Client-to-server messages

| `type` | Purpose | Key fields |
| --- | --- | --- |
| `respond` | Send input to an agent that needs a response. | `agentId`, `input` |
| `requestResync` | Delta-protocol resync escape hatch (issue #1754, Stage 1). Sent when a client cannot apply a frame in order (epoch change, seq gap, or an unapplyable delta); the server re-bases just that socket with a fresh snapshot at the current `(epoch, seq)`. Read-only — permitted for viewers. | `reason` (`seq_gap`\|`epoch_change`\|`apply_error`), `haveSeq` |
| `respondAll` | Send the same input to multiple agents. | `agentIds`, `input` |
| `directReply` | Inject a direct reply into a running agent. | `agentId`, `input` |
| `navigate` | Record navigation to an agent. | `agentId` |
| `getNext` | Request the next task from the attention queue. | none |
| `selectionChanged` | Tell the server which task/session this connection selected. | `selectedTaskId`, `selectedSessionId` |
| `composerDraft` | Tell the server the task's reply box holds unsent text (or no longer does). While it does, automatic closes leave the task open. | `taskId`, `hasDraft` |
| `emptyEnterIntent` | Ask the server whether an empty terminal Enter should advance or send Enter. | `intentId`, `taskId`, `sessionId`, `selectionVersion`, `inputStateEpoch`, `observedReadinessVersion` |
| `skip` | Skip the current finding for one agent. | `agentId` |
| `skipAll` | Skip findings for multiple agents. | `agentIds` |
| `snooze` | Snooze monitoring or attention for an agent. | `agentId`, `durationMs`, optional `taskId`, `reason`, `resumeMonitoring` |
| `cancelSnooze` | Wake a snoozed agent. | `agentId`, optional `taskId` |
| `launch` | Launch a new task. | `prompt`, `cwd`, optional `criteria`, `agentType`, `dependencies`, `dictationSubmissionId` (UUID for a corpus submission receipt), `parentTaskId` (user-relaunch lineage), `disableDedup`, `metadataIntent` (`keep_as_duplicate`, required when `disableDedup` is true), `hardCapUsd` (positive finite per-run USD cap), `newWorktree` (boolean; create an isolated git worktree on launch) |
| `completeTask` | Mark a task complete, optionally with feedback, reflection request, or worktree cleanup override. | `taskId`, optional `feedback`, `requestReflect`, `cleanupWorktree` |
| `setTaskFeedback` | Save feedback for an existing task. | `taskId`, `feedback` |
| `requestTaskReflect` | Start task reflection from thumbs-up/down feedback. | `taskId`, `direction` |
| `requestTaskSnapshotReflect` | Start an anytime task snapshot reflection, with an optional free-text hint to steer the analysis. | `taskId`, optional `hint` |
| `relaunch` | Relaunch an existing task with a new prompt. | `taskId`, `prompt`, optional `agentType`, `dependencies` |
| `cancelTask` | Cancel a task and terminate its session. | `taskId` |
| `batchAbortTasks` | Idempotently abort multiple tasks at once, interrupting each live session; broadcasts a concise result summary. | `taskIds`, optional `reason` |
| `reopenTask` | Reopen a terminal task (same command as [`POST /api/tasks/:id/reopen`](#post-apitasksidreopen)). A task that is not terminal is refused with an alert (`task_not_terminal`). Fails with an alert (`reopen_launch_failed`) when the relaunch it triggers is cancelled with a `launch_failure` receipt, for example `opencode_session_unreadable`. | `taskId` |
| `dismissAgentSignal` | Dismiss a surfaced agent signal (routes active `completion_ready` signals on `inProgress` tasks to `markTaskIncomplete`). | `taskId` |
| `markTaskIncomplete` | Revert a completion signal on an active task and place a bounded completion hold pausing automated close/reap paths. | `taskId`, optional `reason`, optional `holdDurationMs` |
| `clearCompletionHold` | Clear an active completion hold and resume normal completion review. | `taskId` |
| `keepTaskAlive` | Veto a pending hung-task reap, extending its grace deadline. | `taskId` |
| `deleteTask` | Delete a task. | `taskId` |
| `renameTask` | Rename a task. | `taskId`, `name` |
| `setTaskPriority` | Change a task's priority. | `taskId`, `priority` |
| `stop` | Stop an agent session. | `agentId` |
| `reflect` | Launch session-friction reflection. | none |
| `listPlaybooks` | Discover playbooks for a cwd. | `cwd` |
| `launchPlaybook` | Launch a playbook. | `playbookPath`, `parameterValues`, legacy `cwd` or `playbookSourceCwd` plus `taskTargetCwd`, optional `agentType`, `effort`, `model` (per-launch pins, same semantics as `launch`), `scope`, `projectId`, `parentTaskId` (user-relaunch lineage), `chain: { maxIterations?, durationMinutes? }` (launch as a [playbook chain](playbook-chains.md); not combinable with `parentTaskId`) |
| `telemetry` | Send frontend telemetry events. | `events` |
| `setProjectConfig` | Patch a tracked project's configuration. Omitted `config` keys preserve stored values; explicit `null` clears `dailyPrLimit`, `budgetWarnUsd`, `zeroDrainIssueLimit`, or `notes`. `config.automationEnabled` is a boolean (`false` pauses autonomous launches for that project). | `project`, `config` |
| `clearCompleted` | Clear completed tasks, optionally including terminated tasks or scoping to a project. | optional `includeTerminated`, `projectId` |
| `ackTerminatedTask` | Acknowledge a terminated task as complete. | `taskId` |
| `achievement:reset` | Reset achievement state. | none |
| `achievement:setEnabled` | Enable or disable achievement tracking. | `enabled` |
| `permissionChoice` | Send a keystroke decision for a pending permission request. | `agentId`, `keystroke`, `permissionRequest` |
| `rearmCircuitBreaker` | Rearm a named circuit breaker. | `name` |
| `findingFeedback` | Mark a surfaced finding as a false positive. | `agentId`, `anomalyType`, `explanation`, `verdict`, optional `userReason` |
| `missedFinding` | Report a finding the supervisor missed. | `agentId`, `userReason`, optional `suspectedType` |
| `workspace:getView` | Request contribution-workspace state for a project. | `projectId` |
| `workspace:getCleanupDetail` | Request cleanup detail for one worktree. | `projectId`, `worktreePath` |
| `workspace:cleanupCandidate` | Clean up one workspace candidate. | `projectId`, `worktreePath`, optional `branch`, `repoPath`, `deleteBranch`, `riskAccepted`, `discardDirtyState`, `reviewFingerprint` |
| `workspace:bulkSafeCleanup` | Clean up all safe workspace candidates for a project. | `projectId` |
| `workspace:runCleanupDiagnostic` | Launch a cleanup diagnostic for one worktree. | `projectId`, `worktreePath`, `reviewFingerprint` |
| `workspace:sweep` | Run a cross-project workspace cleanup sweep. | none |
| `workspace:requestSweepReport` | Request reconstruction of a completed sweep's Removed manifest from the ledger. | `runId` |
| `workspace:bulkRemoveProbablySafe` | Bulk-remove selected Probably-safe worktree paths, keeping their branches. | `rows` (each `projectId`, `worktreePath`, `branch`, optional `fingerprint`) |
| `worktree:inspectCleanup` | Ask whether this task's worktrees can be removed. Read-only; replies with `worktreeCleanupVerdicts`. | `taskId` |
| `answerAsk` | The operator answers a `kookr ask` question in Lucy's panel. Exactly one of `optionIndex`, `text` or `decline`. Owner connections only; the answer is typed into the asking task and the Telegram message is edited to say it was answered in Kookr. `decline: true` ("Don't answer") closes the question as `cancelled/dismissed` and tells the task to decide by itself; Kookr's own questions refuse it (`not_declinable`). | `askId`, `optionIndex?` (0–3), `text?` (at most 1000 characters), `decline?` (`true`) |
| `wisdomReviewRate` | The operator rates one item of the monthly wisdom review in the dashboard. The first rating of an item wins, on either surface. Owner connections only. | `item` (16 hex characters), `rating` (`helpful`, `neutral`, `wrong`) |
| `wisdomReviewSubmit` | The operator submits the wisdom review from the dashboard; refused while nothing is rated. Owner connections only. | `comment?` (at most 2000 characters) |
| `wisdomReviewComment` | The operator saves a comment on the wisdom review (the latest wins). Owner connections only. | `comment` (1–2000 characters) |
| `switchClaudeAccount` | Move a claude-code task to another named Claude account (the task's account badge and the usage-limit banner). The same command as `POST /api/tasks/:id/claude-account`, without the supervisor token: owner connections only. Replies with `claudeAccountSwitchResult`. | `requestId` (echoed in the reply), `taskId`, `account` |

## Data Directory

Kookr stores local state by port:

- Port `4800`: `~/.kookr/`
- Other ports: `~/.kookr-<port>/`
