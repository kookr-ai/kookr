# RFC: UX Dogfooding Findings — December 2026, run 8

- **Status**: Complete (chain iteration 4 of 4 — non-UI findings implemented in `#4613`, `#4614`, `#4616`; open UI/contract/ops items consolidated on `#4589`)
- **Author**: Gemini Helium (dogfooding session, chain iteration 4 of 4 — final iteration)
- **Date**: 2026-12-26 (clock times are UTC unless noted)
- **Base**: production started on `origin/main` @ `1425861b6` (Run 6 / iteration 2 PRs `#4601`–`#4607`). This worktree and all fix branches are based on `origin/staging` @ `6c1055c3f`, which carries Run 7 / iteration 3 PRs `#4608`–`#4612` (promoted to `origin/main` by the integration train during this session).
- **Focus**: none given (final mature same-month rerun: reconcile Runs 1–7, verify `#4602`–`#4607` live on `1425861b6`, audit Run 7 follow-ups & live ops-digest/health anomalies, mine remaining non-UI code-rooted latent bugs, and publish the chain-end rollup on `#4589`).
- **Method**: Read-only API inspection against `http://localhost:4800` (`/api/projects`, `/api/projects/sidebar`, `/api/tasks`, `/api/snapshot`, `/api/schedules`, `/api/asks`, `/api/health`, `/api/outcome-ledger`, `kookr ops digest`, `kookr reflect outcomes --window 24h`), deliberate bad-cwd probes against `POST /api/tasks` (HTTP 400 before spawning), reconciliation against `origin/staging` @ `6c1055c3f`, and targeted code audits in `src/core/`, `src/server/`, `src/adapters/`, and `src/cli/`. No dogfood tasks were launched into `kookr-prod` or any project (mature-rerun scope choice to avoid seeding junk `local/*` rows). UI proposals from Runs 6–7 (`R6-F1`, `R6-F5 / D3-F4`, `R6-F7`, `R7-F8`) remain held on `#4589` awaiting operator option selection.

## Summary

All Run 6 fixes (`#4601`–`#4607`) were verified live on `origin/main` @ `1425861b6`, and Run 7 fixes (`#4608`–`#4612`) promoted to `origin/main` @ `6c1055c3f` during this session while the integration train stayed healthy (`running: true`, `halted: null`, `alerting: false`). This final iteration (4 of 4) investigated a live `kookr ops digest` contradiction (minutes-old `terminalBackend.status=degraded` from unbounded `/api/health` stale-while-revalidate, or SWR) and stale `.daily`-snapshot rows inflating `/api/outcome-ledger`'s `activeTaskCount` (`38` vs `5` live), verified Run 7's non-blocking follow-ups, and audited remaining latent `NaN`/`Infinity` and `?? 0` hazards — producing **14 findings**: **11 wholly fixed** (`R8-F1`–`F5`, `R8-F7`–`F12`), **1 split** (`R8-F6`: grammar fixed in `#4614`, `activeTaskCount` semantics deferred to `#4589`), and **2 wholly deferred** (`R8-F13`, `R8-F14`), shipped across **3 PRs (`#4613`, `#4614`, `#4616`)** with open UI/contract items consolidated on `#4589`.

## Chain-wide Status (Iterations 2–4: Runs 6–8)

| Iteration / Run | Landed PRs | Base / Target | Summary |
|---|---|---|---|
| Iter 2 / Run 6 | `#4601`–`#4607` | `origin/main` @ `1425861b6` | Run 6 RFC, strip relay/observer tokens, WS `/tmp` filter, non-dir cwd recovery copy, stale/paused `pipelineStarvation` suppression, same-chain ask cancel + Q&A context, playbook drift warning. All verified live. |
| Iter 3 / Run 7 | `#4608`–`#4612` | `origin/main` @ `6c1055c3f` | Run 7 RFC, `delivered_sweep` (post-merge completion sweep) unhealthy classification, GitHub tracked-repos filter-before-cap, Lucy unpriced spend labels, finite-cost guards (`outcome-ledger`, `tasks`, `diagnostics`, `kookr reflect`). Promoted to `origin/main` during Run 8. |
| Iter 4 / Run 8 | `#4613`, `#4614`, `#4616` + this RFC | `staging` (`6c1055c3f`) | Bounded `/api/health` SWR + `kookr ops digest` `healthCacheAgeMs`/`quotaPoller`/nullable `consecutiveFailures`/`warnings` header + strict ISO-8601 `lastBlockedEmptyAt`; finite guards across 5 modules + `quota-adapter` mtime pinning; `chainNeedsCwd` (worktree-retention guard) stale `terminalReceipt` omission + `delivered_sweep` docs + `loadTasks` `lastAccountedCostUsd` fallback + singular/plural prose + non-finite `spend.test.ts`. |

## Findings

### R8-F1. `GET /api/health` has unbounded stale-while-revalidate (SWR), causing `kookr ops digest` to report minutes-old `terminalBackend.status=degraded` — severity: medium (**fixed in `#4616`**)

**What happens.** At `~20:42:35Z`, `kookr ops digest` reported `terminalBackend.status=degraded lastError.kind=session-recovery-unverified`, even though `terminalBackend` had already recovered at `20:40:05.929Z` (`errorCount: 1`, `lastError: null`, `status: "ok"`). Twelve seconds later (`~20:42:47Z`), `/api/health` and `kookr ops digest --json` both reported `status: "ok"`.

**Root cause.**
- `src/server/routes/diagnostics-routes.ts:196` sets `HEALTH_BODY_CACHE_MS = 1_000`.
- `src/server/routes/diagnostics-routes.ts:1225-1250` (`getCachedHealthBody`) had **no `maxStaleMs` ceiling** and no background refresh timer. When `healthBodyCache.expiresAtMs <= now`, the caller that triggered expiry still received the stale body verbatim while `startHealthAssembly()` ran in `setImmediate`.
- When `KOOKR_API_BASE_URL` or `KOOKR_PORT` is set, `resolveOpsDigestBaseUrl` (`src/cli/kookr-ops-digest.ts:389-408`) skips its port-probe GET to `/api/health`, so the digest GET hits the cold-expired cache directly and prints the stale snapshot.
- `src/cli/kookr-ops-digest.ts` never read, displayed, or warned on `healthCacheAgeMs`.
- Separate minor phrasing nit: `warnings (${collected.warnings.length}/${MAX_WARNINGS}):` / `warnings (${snap.warnings.length}/${MAX_WARNINGS}):` (`src/cli/kookr-ops-digest.ts:374, 1091`) printed `warnings (4/5):`, which read like "4 of 5 total" rather than "4 warnings (cap 5)" and silently sliced beyond `MAX_WARNINGS = 5` (`:50`, `.slice(0, MAX_WARNINGS)` at `:1028`) when `opts?.allWarnings` was unset.

**Fix (`#4616`).** Added `HEALTH_BODY_MAX_STALE_MS = 15_000` in `diagnostics-routes.ts` (preserving SWR between 1s and 15s, awaiting bounded single-flight assembly past 15s with stale fallback only on error/timeout); exported `HEALTH_CACHE_AGE_WARN_MS = 5_000` and surfaced `cacheAge=<ms>ms` + warning in `kookr ops digest`; clarified `warnings (N):` / `warnings (N of total; cap 5):` headers.

### R8-F2. Reopening a task leaves stale `terminalReceipt`, so `chainNeedsCwd` can release a worktree prematurely after `delivered_sweep` — severity: medium (**fixed in `#4614`**)

**What happens.** When a task previously closed by `delivered_sweep` is reopened to a non-terminal status, `src/core/tasks.ts:1047-1053` deletes `finishedAt` and `worktreeKeptOnComplete`, **but keeps `task.terminalReceipt`**. When `chainNeedsCwd` (`src/adapters/git-worktree.ts:488-496`) predicts completion (`{ ...view, status: 'completed', finishedAt: now }`), it retains the stale `terminalReceipt: { source: 'delivered_sweep' }`. `classifyIteration` (`src/core/playbook-chain.ts:185`) classifies that predicted completion as `healthy: false`; if `unhealthyStreak === CHAIN_RUNAWAY_STREAK - 1` (`2`), `decideChainStep` returns `{ kind: 'end', reason: 'runaway' }`, so `chainNeedsCwd` returns `false` and allows premature worktree release.

**Related stale docs/comment.** `src/core/playbook-chain.ts:154-160` (`IterationOutcome` comment), `docs/reference/playbook-chains.md:55, 111`, and `docs/rfc/rfc-playbook-chains.md:179-189` omitted `delivered_sweep`.

**Fix (`#4614`).** Kept `task.terminalReceipt` intact on reopen because startup recovery and receipt projection (`recordRecoveryDisposition`, `correlateRecoveryReceipts`, `recordInterruptedDecisionDispositions`, `projectTerminalReceipt`) rely on durable prior-terminal history, and omitted the stale `terminalReceipt` from `chainNeedsCwd`'s `predicted` view instead. Updated `delivered_sweep` descriptions in the comment and both docs. (Non-blocking follow-up noted in review: `task.chain.idleClosedAfterActiveMs` is similarly retained on reopen; `docs/reference/playbook-chains.md:41` uses hyphenated `completion-ready`.)

### R8-F3. `TaskStore.loadTasks` bootstrap fallback ignores `metadata.lastAccountedCostUsd` — severity: low (**fixed in `#4614`**)

**What happens.** When `savedLifetimeSpendUsd` is undefined, non-finite, or `<= 0`, `src/core/tasks.ts:2185-2196` summed only `task.tokenUsage?.costUsd ?? 0`, ignoring `task.metadata?.lastAccountedCostUsd` persisted by `updateTokenUsage` (`:1809-1833`) after an invalid/non-finite cost update. Subsequent valid updates only add `next - lastAccountedCostUsd`, leaving lifetime spend permanently short by `lastAccountedCostUsd`.

**Fix (`#4614`).** Mirrored `updateTokenUsage`'s fallback in `loadTasks`: finite non-negative `tokenUsage?.costUsd`, else finite non-negative `metadata?.lastAccountedCostUsd`.

### R8-F4. `pipeline-starvation-state.ts` assumes `rawBlocked` is sorted and valid for `lastBlockedEmptyAt` — severity: low (**fixed in `#4616`**)

**What happens.** `src/core/pipeline-starvation-state.ts:220` computed `lastBlockedEmptyAt: rawBlocked.length > 0 ? rawBlocked[rawBlocked.length - 1]! : null`. If a persisted file had out-of-order or unparseable timestamps, it returned an older or invalid string, feeding directly into `kookr ops digest`'s staleness cutoff (`src/cli/kookr-ops-digest.ts:624-627`).

**Fix (`#4616`).** Round-1 independent review caught that bare `Date.parse()` accepts V8 non-ISO junk (`"bad-2"` → 2001, `"bad-2099"` → 2098). Follow-up commit `9698e5721` added strict `ISO_TIMESTAMP_RE` + `parseStrictIsoTimestamp()` in a single pass for both `blocked` (`consecutiveBlockedEmpty`) and max-date `lastBlockedEmptyAt`, rejecting `"bad-2"`, `"bad-2099"`, and `"error 12"`. Also replaced the misleading `agent-notebook` lesson `332c80` in `js-ts-review-traps` (which had advised dodging `"bad-2"` in tests instead of validating ISO-8601 format).

### R8-F5. `lucy-operator/spend.ts` & `tools.ts` singular/plural mismatch and missing non-finite `costUsd` tests — severity: low (**fixed in `#4614`**)

**What happens.**
- `src/core/lucy-operator/spend.ts:125` printed `"1 older task was also worked on in that time: their spend is not split by day..."` (singular noun + plural pronoun).
- `src/core/lucy-operator/tools.ts:365-370` unconditionally said `"Those older tasks have ..."` even when `carriedOver.tasks === 1`.
- `src/core/lucy-operator/spend.ts:44-47, 61` guarded `costUsd` with `Number.isFinite`, but `src/core/lucy-operator/spend.test.ts` had zero tests for `NaN`/`Infinity`/`-Infinity`.

**Fix (`#4614`).** Fixed singular/plural agreement in `spend.ts` and `tools.ts`, updated pinned assertions, and added `test.each` coverage for `NaN`, `Infinity`, and `-Infinity` `costUsd` across window, prior-span, and carried-over paths.

### R8-F6. `/api/outcome-ledger` and `kookr reflect` count stale historical `.daily` snapshot tasks as `active`, plus grammar bugs in notes — severity: medium (live; **grammar fixed in `#4614`, semantics deferred to `#4589`**)

**Evidence (live, 2026-12-26 20:44 UTC).**
- `/api/tasks` has **30** tasks total and **5** `inProgress`.
- `/api/outcome-ledger` (7d window) reports **`activeTaskCount: 38`** (`35 inProgress + 3 pending`): **30+** of those are `"Historical task ..."` rows from `2026-12-22`–`2026-12-26` (no longer in the live store) carrying `flags: ["active_task", "missing_intervention_data"]`.
- `kookr reflect outcomes --window 24h` reports **`active: 8`** when only **5** tasks are actually running.
- Live `notes` printed **`"1 task report exactly $0 despite having sessions; inspect these as likely high-signal edge cases."`** (singular noun + plural verb).

**Root cause.**
- `src/server/use-cases/load-historical-tasks.ts` unions `.daily` and `.predelete` snapshots with live tasks; tasks that were `inProgress` or `pending` when a `.daily` snapshot fired and later left the live store remain permanently `inProgress`/`pending` until the 7-day daily snapshot ages out.
- `src/core/outcome-ledger.ts:604` (`"${...} task${...} have unknown cost"`) and `:607` (`"${...} task${...} report exactly $0"`) failed to conjugate `has`/`have` and `reports`/`report` for singular `1`.

**Status.** Grammar fixed in `#4614` (`has`/`have`, `reports`/`report`). Changing `activeTaskCount` semantics (excluding non-live historical rows vs adding `staleHistoricalActiveCount`) touches `OutcomeLedgerSummary` and `OutcomeLedgerPanel.tsx`, so it is deferred to `#4589`.

### R8-F7. `cost-comparison-aggregator.ts` lets non-finite `usage.costUsd` poison `totalCostUsd` and inflate `pricedTaskCount` — severity: high (**fixed in `#4613`**)

**What happens.** One Claude task with `tokenUsage.costUsd = NaN` (or `Infinity`) got `dataQuality: 'complete'`, `estimatedCostUsd: NaN` (`src/core/cost-comparison-aggregator.ts:341`), incremented `pricedTaskCount`, and `m.totalCostUsd += computed.row.estimatedCostUsd ?? 0` (`:466`, `:499`) yielded `NaN` (`NaN ?? 0 === NaN`), which JSON-serializes as `null` for the whole agent and playbook row.

**Fix (`#4613`).** Gated Claude `estimatedCostUsd` and `contributesToAggregate` on `typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)` without modifying `CostDataQuality`, and guarded finite addition in `accumulateAggregate`/`accumulatePerPlaybook`.

### R8-F8. `schedule-rollup.ts` lets non-finite `tokenUsage.costUsd` and persisted counters poison schedule ROI rollups — severity: high (**fixed in `#4613`**)

**What happens.** A single `executionLedger` entry with `tokenUsage.costUsd = NaN`/`Infinity` incremented `measuredFires` and ran `costUsd += entry.tokenUsage.costUsd` (`src/core/schedule-rollup.ts:113`), poisoning `rollup.costUsd`. Separately, `normalizeRollup` (`:453-459`) checked only `typeof candidate.costUsd === 'number'` (unlike `outcomes` at `:445`), allowing non-finite values to survive reload.

**Fix (`#4613`).** Gated `measuredFires`, `costUsd`, and token accumulation on finite values, and required `Number.isFinite` on all numeric fields in `normalizeRollup`.

### R8-F9. `token-tracker.ts` lets non-finite legacy `cost_usd` / `total_cost_usd` poison session `TokenUsage.costUsd` — severity: medium (**fixed in `#4613`**)

**What happens.** A legacy transcript entry with `cost_usd: NaN`/`Infinity` or `result.total_cost_usd: NaN`/`Infinity` passed `!= null` (`src/core/token-tracker.ts:716-717, 723-724`), poisoning `state.explicitCostUsd`/`state.totalCostUsd`. `getUsage()` (`:459-462`) added it directly to `costUsd`.

**Fix (`#4613`).** Required `typeof x === 'number' && Number.isFinite(x)` at both sites.

### R8-F10. `progress-budget-burn-diagnostics.ts` lets non-finite `usage.costUsd` poison `this.previous` and suppress burn detection — severity: low (**fixed in `#4613`**)

**What happens.** One sample with `usage.costUsd = NaN` stored `NaN` into `this.previous` (`src/core/progress-budget-burn-diagnostics.ts:102, 215`). Both that sample and the next valid sample computed `costDeltaUsd = NaN` (`:169`), so `costDeltaUsd >= config.minCostDeltaUsd` evaluated to `false`, silently dropping budget-burn candidates.

**Fix (`#4613`).** Guarded `usage.costUsd` in `sampleState`, falling back to the prior finite `costUsd` (or `0`).

### R8-F11. `kookr ops digest` silently drops `quotaPoller` failures/disabled states and coerces missing `consecutiveFailures` to `0` — severity: medium (live; **fixed in `#4616`**)

**Evidence (live, 2026-12-26 20:42 UTC).** `/api/health` showed `quotaPoller: { state: "disabled", lastError: "No OAuth access token found in credentials file", consecutiveFailures: 0 }` (shifted from `backoff` 429 in Run 7), yet `kookr ops digest` had **zero** references to `quotaPoller`. Separately, `src/cli/kookr-ops-digest.ts:913` coerced missing/non-finite `rec.consecutiveFailures` via `?? 0`, printing `(name consecutiveFailures=0)` at `:925` for a schedule paused *by failure*.

**Fix (`#4616`).** Added `quotaPoller` warnings for `disabled`/`auth_failed` (regardless of `consecutiveFailures`) and `backoff` (`>= 3`), sanitized C0/DEL control chars and collapsed whitespace in `lastError`, and kept paused schedule `consecutiveFailures` as `number | null` (omitting `consecutiveFailures=...` when `null`, preserving explicit `0`).

### R8-F12. `quota-adapter.ts` accepts non-finite `utilization` and pins `credentialsMtimeMs` before `JSON.parse` — severity: low-medium (**fixed in `#4613`**)

**What happens.** `src/adapters/quota-adapter.ts:357` checked `typeof utilization !== 'number'` without `Number.isFinite(utilization)`. In `readAccessToken`, line `:388` assigned `this.credentialsMtimeMs = mtimeMs` *before* `JSON.parse(content)` at `:389`, so a mid-write parse failure pinned `state: 'disabled'` until `mtimeMs` changed again.

**Fix (`#4613`).** Rejected non-finite `utilization` in `parseWindow` and moved `this.credentialsMtimeMs = mtimeMs` after `JSON.parse(content)` succeeds.

### R8-F13. `cost-comparison-aggregator.ts` reports `0` ms durations when all tasks lack `durationMs` — severity: low (contract/UI decision, deferred to `#4589`)

**What happens.** `src/core/cost-comparison-aggregator.ts:511` emits `medianDurationMs: 0, p95DurationMs: 0, maxDurationMs: 0` when `_durations` is empty even if `taskCount > 0`, right next to `thumbsUpRate: null` (`:512`). Contract `src/shared/contracts/cost-comparison.ts:47-49` types them as `number` and `CostComparisonPanel.tsx:395-401` formats them with `formatDur(...)`. Deferred to `#4589`.

### R8-F14. `value-density-governor.ts` collapses `null` bucket share to `0` when `total === 0` — severity: low (contract decision, deferred to `#4589`)

**What happens.** `src/core/value-density-governor.ts:636` runs `sharePct(count, total) ?? 0`, turning `null` into `0` when `items` is empty — contradicting `refactorSharePct` (`:651`) and `valueAdvancingSharePct` (`:654`), which preserve `null`. Deferred to `#4589`.

## Things that worked well

- **All Run 6 fixes (`#4601`–`#4607`) verified live on `origin/main` @ `1425861b6`:**
  - `#4602` (`R6-F3`): `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` are **absent** from spawned agent env.
  - `#4603` (`R6-F2` part 1): `0` `/tmp` projects appear in `/api/projects`.
  - `#4604` (`R6-F6 / D2-F4`): `POST /api/tasks` returns `400 {"error":"Working directory does not exist: ...","code":"invalid_cwd"}` for missing dir and `400 {"error":"Working directory is not a directory: /etc/hosts","code":"invalid_cwd"}` for a file.
  - `#4605` (`R6-F8` part 1): zero `pipelineStarvation` warnings in `kookr ops digest`.
  - `#4607` (`D-F4`): this very task's prompt warned that `/home/jean/git/kookr` (`feat-issue-2765-task-archive`) diverged 1032 commits behind `origin/main`.
- **Integration train healthy & promoted Run 7:** `running: true`, `pid: 3941188`, `halted: null`, `alerting: false`; `#4608`–`#4612` (`6c1055c3f`) promoted to `origin/main` during this run.
- **Clean live parity across `/api/tasks`, `/api/snapshot`, `/api/health`, and `/api/projects`**: `30 / 30 / 30` tasks, `0` missing from snapshot, `0` status mismatches (`completed` vs `working`), `0` `projectId` `activeAgents`-vs-`inProgress` mismatches, `GET /api/tasks/:id` returns `200`.
- **Healthy core subsystems**: `taskNamer.silent: false`, `signalDelivery.consecutiveFailures: 0`, `timerHealth.overdue: 0`, `ciBlindDebt.blindMergeCount: 0`, `resourceWatchdog.pressureWhileDisabled: false`, `terminalBackend.status: "ok"` (after recovery at `20:40:05.929Z`).
- **Run 7's `#4609` verified on `6c1055c3f`**: `broadcastProjectSummaries` filters `isSafeGithubProjectId` before `.slice(0, MAX_TRACKED_REPOS)`.
- **Prometheus `kookr_task_save_last_*` (`src/server/prometheus-exposition.ts:1193-1201`)**: harmless Prometheus convention (no `null` scalar); `slice`-before-filter scan found no remaining bugs on `6c1055c3f`.

## Suggested priority order

1. **Implemented and opened in this run (targeting `staging`, awaiting coordinated merge):**
   - **Cluster 1 — `#4616` `fix/health-swr-ops-digest` (`f450a2b90`, `9698e5721`, `2877268b5`, R8-F1, R8-F11, R8-F4)**: 423/423 round-1 targeted + 152/152 round-2 subset + round-3 timeout test (`607ms`) + fast gate green; round-1 review **BLOCK** caught bare `Date.parse("bad-2099")`, round-2 & round-3 **PASS** (`review-lane-fallback`).
   - **Cluster 2 — `#4613` `fix/finite-cost-guards-r8` (`97399b73c`, R8-F7..F10, R8-F12)**: 201/201 targeted + fast gate green; independent review **PASS** (`review-lane-fallback`).
   - **Cluster 3 — `#4614` `fix/reopen-receipt-and-prose-r8` (`530790c46`, R8-F2, R8-F3, R8-F5, R8-F6 grammar)**: 474/474 targeted + fast gate green; independent review **PASS** (`review-lane-fallback`).
2. **Deferred to `#4589` chain-end rollup (no unapproved UI/contract changes):**
   - New from Run 8: `R8-F6` (`activeTaskCount` semantics for stale `.daily`-snapshot historical rows), `R8-F13` (`cost-comparison` null durations), `R8-F14` (`value-density` null `sharePct`).
   - Carried from Runs 6–7: `R6-F1` + `R7-F8` (honest metered vs subscription/unpriced spend + `costPartial` when all agents are unpriced), `R6-F5 / D3-F4` (squeezed drawer help text), `R6-F7` (all-time spend comma, `· done ·` under `WORKING`, unlabeled Claude quota), `D2-F3` (launching task visibility), `R6-F2` part 2 (`playbook-state` dirs & `localPath` dupes), `R6-F8` part 2 (`pausedProjectIds` alias dedupe), `R7-F9` ops-digest thresholds (`schedulesPausedByFailure` age-out, `hookIngestion` lag), `D4-F1` secret rotation (explicitly deferred by operator), and **Claude CLI OAuth expiry** (`loggedIn: false`).

## Session log

- 20:42 UTC — Phase 1 setup: confirmed prod live at `1425861b6` (`#4601`–`#4607` promoted), `origin/staging` at `6c1055c3f` (`#4608`–`#4612` merged by Run 7). Integration train `running: true`, `pid: 3941188`, `halted: null`, `alerting: false`, `lastCycle.outcome: 'idle'` at `20:39:19Z`.
- 20:42 UTC — Confirmed Claude CLI OAuth still logged out (`"loggedIn": false`); using fresh-context independent reviewer subagent fallback (`review-lane-fallback`).
- 20:43 UTC — Noted stale playbook copy injected from parked `/home/jean/git/kookr` (`feat-issue-2765-task-archive`); using `origin/main:.kookr/playbooks/ux-dogfood-loop.md`. Created RFC worktree `../kookr-dogfood-202612-run8` on `rfc/ux-dogfooding-202612-run8` from `origin/staging` @ `6c1055c3f`.
- 20:43–20:46 UTC — Verified `#4602`–`#4607` live on `1425861b6`, checked API parity (`30/30/30`), probed unhappy-path bad cwds, inspected `/api/outcome-ledger` (`activeTaskCount: 38` vs 5 live), and completed both read-only research subagent audits (`R8-F1`–`R8-F14`).
- 20:46–20:54 UTC — Created 3 sequential worktrees (`kookr-r8-*`), installed deps sequentially (zero `.git/config.lock` collisions, all `dtach` binaries built), implemented and committed Clusters 1–3 (`1,098/1,098` targeted tests + `pnpm typecheck` green), ran fresh-context independent reviews (round-1 BLOCK caught bare `Date.parse("bad-2099")` in R8-F4, fixed in `9698e5721`; replaced misleading `agent-notebook` lesson `332c80`).
- 20:51–21:07 UTC — Pushed all 3 branches with `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` unset. Cluster 1's fast gate caught a load-sensitive `healthAssemblyDeadlineMs: 30` flake on the new timeout test (fixed in `2877268b5`, round-3 review **PASS**). Opened **#4613** (Cluster 2), **#4614** (Cluster 3), and **#4616** (Cluster 1) targeting `staging`, each with its `<!-- kookr-independent-review -->` PASS verdict comment. Confirmed integration train promoted Run 7 (`6c1055c3f`) to `origin/main`.
- 21:07 UTC — Phase 5 closing: opening RFC PR, posting final chain-end rollup on `#4589`, logging explicit KB decision, then merging all 4 PRs together via `kookr merge`.
