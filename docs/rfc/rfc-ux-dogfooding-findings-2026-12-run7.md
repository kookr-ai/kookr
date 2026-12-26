# RFC: UX Dogfooding Findings — December 2026, run 7

- **Status**: Draft (living document, updated after every finding)
- **Author**: Gemini Helium (dogfooding session, chain iteration 3 of 4)
- **Date**: 2026-12-26 (clock times are UTC unless noted)
- **Base**: production runs `origin/main` @ `fdc181ccd`. Code references and this worktree are based on `origin/staging` @ `1425861b6`, which carries Run 6 / iteration 2 fixes `#4601`–`#4607` (not yet promoted to `main` by the integration train at session start).
- **Focus**: none given (mature same-month rerun: reconciliation + code-rooted latent `?? 0` / fallback hazards + non-UI API/ops friction).
- **Method**: Read-only API inspection against `http://localhost:4800` (`/api/projects`, `/api/projects/sidebar`, `/api/tasks`, `/api/snapshot`, `/api/schedules`, `/api/asks`, `/api/health`, `kookr ops digest`), reconciliation of all December runs 1–6 against `origin/staging` @ `1425861b6`, and code-rooted mining of `?? 0` / `|| 0` / `!Number.isFinite` coercions and latent backend bugs. No dogfood tasks were launched into `kookr-prod` or any project (mature-rerun scope choice to avoid seeding more junk `local/*` rows). UI items from Run 6 (`R6-F1`, `R6-F5 / D3-F4`, `R6-F7`) remain held on `#4589` awaiting operator selection of an option.

## Summary

All 7 PRs from iteration 2 (`#4601`–`#4607`) were on `origin/staging` @ `1425861b6` at session start (and promoted to `main` at `20:36:30 UTC`), and the integration train is running and idle (`halted: null`, `alerting: false`). This mature rerun reconciled all December findings and audited latent `?? 0` / non-finite coercions in `src/core/`, `src/server/`, and `src/cli/`, surfacing **8 concrete code-rooted bugs** (7 non-UI fixes implemented in `#4608`–`#4611`, plus 1 contract/UI item `R7-F8` tied to `#4589`) and **7 operational observations and minor notes** grouped under `R7-F9` (3 live health/digest warnings plus 4 code/retention follow-ups).

## Prior-run Reconciliation (`origin/staging` @ `1425861b6`)

| ID | Short title | Status | Proof |
|---|---|---|---|
| D-F1 | Slow Claude starts (>15s) killed | **FIXED (prod)** | `#4573` (`bf0e14097`) |
| D-F2 | Failed launch listed as "Recently completed", reason `unknown` | **FIXED (prod)** | `#4579` (`ada88144a`) |
| D-F3 | AI task naming broken silently | **FIXED (cause removed)** | OpenRouter active; `taskNamer.silent: false` |
| D-F4 / R6-F4 | Playbook launched from parked checkout runs stale copy | **FIXED (staging)** | `#4607` (`1425861b6`, awaiting promotion to `main`) |
| D-F5 / D3-F3 | Late-registered agents (Antigravity) stopped after 3m | **FIXED (prod)** | `#4576` (`18e577f78`) |
| D2-F1 | Delivered tasks closed 10m after merge while still active | **FIXED (prod)** | `#4577` (`86e5713d5`) |
| D2-F2 (part 1) / D3-F2 | Terminal receipt credited `task_self` instead of `user` / `delivered_sweep` | **FIXED (prod)** | `#4583` (`9234c00f4`) |
| D2-F2 (part 2) | `classifyIteration` ignores `terminalReceipt.source === 'delivered_sweep'` | **STILL OPEN → R7-F2** | `src/core/playbook-chain.ts:171-196` |
| D2-F3 | Launched task invisible while agent starts | **HELD FOR UI APPROVAL** | `src/server/use-cases/snapshot-projection.ts:216-225` |
| D2-F4 / R6-F6 | File-as-cwd error says "not found on this machine" | **FIXED (staging)** | `#4604` (`87d1bd88c`) |
| D3-F1 | Failed launches vanish from their project | **FIXED (prod)** | `#4583` (`9234c00f4`) |
| D3-F4 / R6-F5 | Zero-drain issue limit help text squeezed (`68px × 162px`) | **HELD FOR UI APPROVAL** | `#4589` comment `8102122073` |
| D4-F1 (code) | Discord/Telegram alert creds leaked into agent env | **FIXED (prod)** | `#4587` (`124ef6edc`) |
| D4-F1 (ops) | Rotate leaked Discord webhook & Telegram token | **OPEN (operator override)** | `#4589` comment (explicitly deferred) |
| D4-F2 | `.env` changes ignored on self-redeploy | **FIXED (prod)** | `#4588` (`d16acacb9`) |
| D4-F3 | Background-parked task called stuck after redeploy | **FIXED (prod)** | `#4585` (`70ffe70ea`) |
| D5-F1 | "Still waiting for your answer" after asking task ended | **FIXED (prod)** | `#4591` (`e7141e739`) |
| D5-F2 | Same-chain run cannot cancel prior asks or see prior Q&A | **FIXED (staging)** | `#4606` (`e829cbdf1`) |
| D5-F3 | Degraded terminal backend stuck until next restart | **FIXED (prod)** | `#4592` (`5e116e4d6`) |
| R6-F1 | Fleet/project spend omits zero-cost token-consuming `agy-cli` tasks | **HELD FOR UI APPROVAL** | `#4589` comment `8102122073` (expanded by R7-F7 below) |
| R6-F2 (part 1) | WS emitters leaked inactive `/tmp` projects hidden from REST | **FIXED (staging)** | `#4603` (`b384619e8`) |
| R6-F2 (part 2) | `playbook-state` dirs registered as projects; `localPath` dupes; `dashboard-design` subdir | **NEEDS PRODUCT DECISION** | `agent-lifecycle.ts:209-219`, `project-identity.ts:181-197`, `project-config-store.ts:268-307` |
| R6-F3 | `KOOKR_RELAY_ADMIN_TOKEN` / `KOOKR_HERMES_OBSERVER_TOKEN` in agent env | **FIXED (staging)** | `#4602` (`9ca691fe5`) |
| R6-F7 | UI wording/formatting (`$64017.50`, `· done ·` under WORKING, unlabeled quota) | **HELD FOR UI APPROVAL** | `#4589` comment `8102122073` |
| R6-F8 (part 1) | Stale/paused `pipelineStarvation` warnings in `kookr ops digest` | **FIXED (staging)** | `#4605` (`ded1ba33e`) |
| R6-F8 (part 2) | `pausedProjectIds` lists duplicate `local/*` + `github.com/*` sibling IDs | **NEEDS PRODUCT DECISION** | `diagnostics-routes.ts:530` -> `getProjectAutomationStatus()` |

## Findings

### R7-F1. `broadcastProjectSummaries` caps tracked GitHub repos before filtering out `local/*` rows — severity: medium

**What happens.** When the dashboard tracks more than `MAX_TRACKED_REPOS` (100) total projects, non-GitHub `local/*` rows (including duplicates and `playbook-state` directories) consume slots in the 100-item slice before `GitHubScannerService.setTrackedGithubRepos` discards them, silently dropping real `github.com/*` repositories from repo-health polling.

**Root cause.** `src/server/bootstrap/create-realtime-services.ts:400-402` calls:
```ts
projectSummaryGitHubDeps.setTrackedGithubRepos(
  projects.map((s) => s.project).slice(0, MAX_TRACKED_REPOS),
);
```
By contrast, `deriveTrackedGithubRepos` (`src/core/project-summary.ts:206-209`) filters with `isSafeGithubProjectId` *first*, then slices to `MAX_TRACKED_REPOS`.

**Suggested fix.** Filter with `isSafeGithubProjectId` before `.slice(0, MAX_TRACKED_REPOS)` in `create-realtime-services.ts` and add a regression test.

### R7-F2 (D2-F2 remainder). `classifyIteration` ignores `terminalReceipt.source === 'delivered_sweep'` — severity: medium

**What happens.** When Kookr forcibly closes a chain iteration via the post-merge budget sweep (`delivered_sweep` — the agent never raised `completion_ready`), `classifyIteration` returns `{ kind: 'finished', healthy: true }`, resetting `unhealthyStreak: 0`. Run 2's D2-F2 explicitly asked to give these closes their own source (`#4583`) *and* let `classifyIteration` read it.

**Root cause.** `src/server/delivered-task-completion-sweep.ts:494` stamps `terminalSource: 'delivered_sweep'`, and `src/shared/contracts/task.ts:490` documents it as `"Kookr closed it after its merge; the agent never said it was finished"`. `src/core/playbook-chain.ts:171-196` checks `terminalReceipt?.source === 'user'` only when `status !== 'completed'` and never checks `delivered_sweep`.

**Suggested fix.** In `classifyIteration`, treat `tip.terminalReceipt?.source === 'delivered_sweep'` as `{ kind: 'finished', healthy: false, why: 'Kookr closed the iteration after its merge before the agent signalled completion' }` (consistent with other incomplete/forced closes so repeated mid-delivery cutoffs trigger the runaway breaker). Add unit tests in `src/core/playbook-chain.test.ts`.

### R7-F3. `outcome-ledger.ts` passes non-finite `costUsd` (`NaN`/`Infinity`) unguarded — severity: high

**What happens.** A single task carrying a persisted non-finite `costUsd` (`NaN` or `Infinity` — the exact hazard already guarded in `src/core/project-summary.ts:379-382`) bypasses `missing_cost`, inflates `costKnownTasks` and `costCoverage`, and turns `summary.totalKnownCostUsd` into `NaN` (which serializes as `null` in JSON and propagates to `kookr reflect` and `summarizeLucySpend`).

**Root cause.** `src/core/outcome-ledger.ts:211` checks only `usage.costUsd == null`; `resolveUsage` (`lines 247-276`) returns `costUsd` without `Number.isFinite`; `line 335` adds `row.knownCostUsd` directly into `totalKnownCostUsd`.

**Suggested fix.** Normalize `costUsd` with a `finiteOrNull` helper (`typeof v === 'number' && Number.isFinite(v) ? v : null`) inside `resolveUsage` (and check `Number.isFinite` when summing). Add regression tests for `NaN` and `Infinity` in `src/core/outcome-ledger.test.ts`.

### R7-F4. `TaskManager.updateTokenUsage` drops valid spend deltas after non-finite prior cost; `getAggregateTokenUsage` keeps `pricingQuality: 'exact'` — severity: medium

**What happens.** If a task's previous `tokenUsage.costUsd` is `NaN`/`Infinity`, `NaN ?? 0` stays `NaN`, so every subsequent valid spend delta is silently dropped from `lifetimeSpendUsd`. In `getAggregateTokenUsage`, non-finite child costs are skipped as `0` without degrading `pricingQuality`.

**Root cause.**
- `src/core/tasks.ts:1805-1810`: `const previousCost = task.tokenUsage?.costUsd ?? 0;`
- `src/core/tasks.ts:1871`: `if (Number.isFinite(usage.costUsd)) costUsd += usage.costUsd;`

**Suggested fix.** Guard `previousCost` with `Number.isFinite(task.tokenUsage?.costUsd) ? task.tokenUsage!.costUsd : 0`, and mark `pricingQualityComplete = false` (or equivalent) when a child task's `costUsd` is non-finite in `getAggregateTokenUsage`. Add regression tests in `src/core/tasks.test.ts`.

### R7-F5. `lucy-operator/diagnostics.ts` lacks a `Number.isFinite` guard on `done.costUsd` (and coerces empty denominators to `0`) — severity: low

**What happens.** A single non-finite `done.costUsd` from a provider poisons Lucy's in-memory `counters.costUsd` until restart. Separately, `costUsd` and `averageTurnMs` report `0` before any turn completes, right next to `averageFirstTextMs: null`.

**Root cause.** `src/core/lucy-operator/diagnostics.ts:43-46,66-69`.

**Suggested fix.** Non-UI bug fix: guard line 43 with `Number.isFinite(done.costUsd)`. Record nullable `averageTurnMs` / `costUsd` as a minor contract decision (not changed silently).

### R7-F6. `kookr reflect` coerces missing/null/non-finite `totalKnownCostUsd` to `$0.00` instead of `n/a` — severity: medium

**What happens.** If `/api/outcome-ledger` omits `summary.totalKnownCostUsd` or returns `null` (for example from R7-F3's `NaN` serialization), `kookr reflect` prints `cost $0.00` instead of `n/a` — contradicting `completionRate` on the line right above it, which preserves `null` and prints `n/a`.

**Root cause.** `src/cli/kookr-reflect.ts:204-206,212-223,229` runs `num(s.totalKnownCostUsd)` which collapses non-numbers/null/NaN to `0`.

**Suggested fix.** Keep `totalKnownCostUsd` as `number | null` (finite check returning `null`), and format `null` as `n/a`. Add regression tests in `src/cli/kookr-reflect.test.ts`.

### R7-F7. Lucy's `read_spend` prints `$0.00` for unpriced `byProject` rows and unpriced `carriedOver` tasks — severity: medium

**What happens.** Immediately after saying `"none has reported a cost yet, so the spend cannot be told."`, `read_spend` appends `"Those older tasks have cost $0.00 in all, since they started."` and `"- org/repo: $0.00 from 3 tasks"`. When one project is priced and another is entirely unpriced, the unpriced project still reads `$0.00 from N tasks` with no qualifier.

**Root cause.** `src/core/lucy-operator/spend.ts:42-45,58-63,79` drops missing cost to `0` without tracking `costKnownTasks` per project or for `carriedOver`. `src/core/lucy-operator/tools.ts:348,354` unconditionally prints `$${p.usd.toFixed(2)}` and `$${report.carriedOver.lifetimeUsd.toFixed(2)}`.

**Suggested fix.** Add `costKnownTasks` to `byProject` entries and `carriedOver` (keeping existing `usd` / `lifetimeUsd` numbers intact for callers), and in `tools.ts` say `"no cost reported yet"` when `costKnownTasks === 0` or `"(partial: K of N tasks reported cost)"` when `0 < costKnownTasks < tasks`.

### R7-F8. `project-summary.ts` omits `costPartial` when ALL agents with usage are unpriced — severity: medium (UI/contract decision, bundled with `#4589` R6-F1)

**What happens.** `src/core/project-summary.ts:431-432` emits `costPartial: true` only when `costUsd > 0 && unpricedAgentCount > 0`. When every agent in a project is unpriced (`costUsd === 0 && unpricedAgentCount > 0`) and `budgetWarnUsd > 0`, `ProjectSidebar.tsx:201-205` renders `Spend: $0.00/$10.00` with no `~` or `(partial)`.

**Suggested fix.** Held for operator decision alongside `R6-F1` on `#4589`: emit `costPartial: true` whenever `unpricedAgentCount > 0` and handle `costUsd === undefined && costPartial` in `ProjectSidebar.tsx` (and check `src/core/lucy-operator/tools.ts:331`).

### R7-F9. Live ops observations (non-code / policy decisions) — severity: low

Observed live on `http://127.0.0.1:4800` at 20:15–20:16 UTC:
- **`quotaPoller` in backoff without ops-digest warning**: `/api/health` shows `state: "backoff"`, `consecutiveFailures: 8`, `"Rate limited (429). Next retry in 120s"`. `kookr ops digest` does not surface it. (Decision: warn after N consecutive failures?)
- **`schedulesPausedByFailure` warns on 8 schedules disabled 2–4 months ago**: last runs range from `2026-09-02` to `2026-11-05` (`Binaural Headtracker — one block` also lacks `lastTerminalReason`). (Decision: suppress/age-out old disabled schedules or require manual ack?)
- **`hookIngestion` lag elevated**: `notableLagCount: 12` of `16` sessions, `maxLagMs: 3914`, `p95LagMs: 2395` (threshold `2000ms`). Likely host load related; monitor.
- **`lessonYield.yieldRate` naming**: live response reported `wroteLesson: 4, explicitSkip: 16, noKbActivity: 2`, `decided: 20`, `yieldRate: 0.909`. The metric measures *decision rate* (explicit skips count as numerator), not lessons written. Intentional per `src/core/lesson-decision.ts:1120`, noted for cold-reader clarity.
- **Residual note from `#4605` review**: `src/core/pipeline-starvation-state.ts:212-220` computes `effectiveScoutCooldownMs` using the alert-window-filtered `blocked.length`, and `lastBlockedEmptyAt` assumes `rawBlocked` is sorted. Low-priority follow-up.
- **Open asks hygiene**: `/api/asks` shows 17 asks; 16 reference tasks no longer in live `/api/tasks`, and 1 (`bc8de1bd97bb`) is already `answered` with `taskEnded: true`. (Expected 7-day retention per Run 5.)
- **Minor low-priority `?? 0` sites observed (not implemented)**: `src/core/cost-comparison-aggregator.ts:511` (`medianDurationMs/p95DurationMs/maxDurationMs: 0`), `src/core/value-density-governor.ts:636` (`sharePct ?? 0`), `src/server/prometheus-exposition.ts:1196-1201` (`kookr_task_save_last_*`), `src/cli/kookr-ops-digest.ts:913` (`consecutiveFailures ?? 0`), `src/server/routes/diagnostics-routes.ts:2493` (`EMPTY_TIMER_HEALTH_SUMMARY` when unwired).

## Things that worked well

- **All `#4601`–`#4607` fixes landed cleanly on `origin/staging`**, verified via reconciliation.
- **Integration train healthy**: `running: true`, `halted: null`, `alerting: false`, clean idle cycles.
- **Live `/api/tasks` vs `/api/snapshot` vs `/api/health` agent parity**: `26 / 26 / 26` match cleanly with zero contradictions.
- **Capacity accounting**: `maxActiveTasks: 10, active: 4, free: 6, reservedActiveSlots: 2, freeForReservedSources: 6, freeForGeneralSources: 4`.
- **`taskNamer`, `signalDelivery`, `timerHealth`, `ciBlindDebt` healthy**: `taskNamer.silent: false`, `signalDelivery.consecutiveFailures: 0`, `timerHealth.overdue: 0`, `ciBlindDebt.blindMergeCount: 0`.
- **Previously verified health/ops checks stay clean**: `healthCacheAgeMs`, `hookIngestion` nulls, `idleCapacityFinding`, and `lucyOperator` nulls are all guarded cleanly.

## Suggested priority order

1. **Implemented and opened in this run (targeting `staging`, awaiting coordinated merge):**
   - **Cluster 1 — `#4609` `fix/github-tracked-repos-filter` (`6773e2543`, R7-F1)**: filter `isSafeGithubProjectId` before `.slice(0, MAX_TRACKED_REPOS)` in `create-realtime-services.ts` (16/16 targeted + fast gate; Claude review **PASS**). Non-blocking follow-up: extract shared filter-and-cap helper.
   - **Cluster 2 — `#4608` `fix/chain-delivered-sweep-classify` (`973e293a0`, R7-F2 / D2-F2)**: classify `terminalReceipt.source === 'delivered_sweep'` as unhealthy in `classifyIteration` (34/34 targeted + fast gate; Claude review **PASS** — 145/145 chain+sweep tests). Non-blocking follow-ups: update `docs/reference/playbook-chains.md`, `docs/rfc/rfc-playbook-chains.md`, and `IterationOutcome` comment; note `chainNeedsCwd` behavior on reopened tasks after `delivered_sweep`.
   - **Cluster 3 — `#4611` `fix/finite-cost-guards` (`a9263756c`, `91ef7d6cc`, R7-F3..F6)**: `Number.isFinite` guards in `outcome-ledger.ts`, `tasks.ts` (with persisted `TaskMetadata.lastAccountedCostUsd` so invalid updates neither drop deltas nor double-count across save/reload), `lucy-operator/diagnostics.ts`, and `null` -> `n/a` in `kookr-reflect.ts` (267/267 targeted + fast gate; Claude round 1 **BLOCK** on double-count caught and fixed in `91ef7d6cc`; fresh-context round 2 **PASS** after Claude CLI OAuth expired mid-session). Non-blocking follow-up: `TaskStore.loadTasks` bootstrap fallback could also check `lastAccountedCostUsd`.
   - **Cluster 4 — `#4610` `fix/lucy-spend-unpriced-labels` (`048039aef`, R7-F7)**: track `costKnownTasks` on `byProject` and `carriedOver` in `lucy-operator/spend.ts` and drop false `$0.00` labels in `tools.ts` (173/173 targeted + fast gate; Claude review **PASS** — 976 `lucy-operator` tests). Non-blocking follow-ups: singular/plural wording on carried-over sentence, non-finite unit test case in `spend.test.ts`, and `agy-cli`/`grok-build` honest-zero distinction (tied to `#4589` R6-F1).
2. **Held for operator decision (no code pushed):** `R7-F8` (bundle with `#4589` `R6-F1`), `R6-F5 / D3-F4`, `R6-F7`, `D2-F3`, `R6-F2` part 2 (`playbook-state` dirs & `localPath` dupes), `R6-F8` part 2 (`pausedProjectIds` alias dedupe), `R7-F9` ops-digest thresholds.
3. **Operational notice for next iteration:** Claude CLI OAuth login expired at 20:29 UTC during round-2 review (`Failed to authenticate: this login reached its time limit and cannot be renewed`). Re-authenticate with `claude auth login` or `claude setup-token` before the next run.

## Session log

- 20:14 UTC — Phase 1 setup: verified prod live at `fdc181ccd` (clean boot, `25` agents rising to `26`), `origin/staging` 7 commits ahead at `1425861b6` (`#4601`–`#4607` merged by iteration 2). Integration train `running: true`, `pid: 3132292`, `halted: null`, `alerting: false`, `lastCycle.outcome: 'idle'` at `20:11:07Z`.
- 20:15 UTC — Checked `#4589`: no operator reply yet to iteration 2's UI proposal comment (`8102122073`). Keeping `R6-F1`, `R6-F5 / D3-F4`, and `R6-F7` unpushed.
- 20:16 UTC — Noted stale playbook copy injected from parked `/home/jean/git/kookr` (`feat-issue-2765-task-archive`); switched to `origin/main:.kookr/playbooks/ux-dogfood-loop.md`.
- 20:17 UTC — Created RFC worktree `../kookr-dogfood-202612-run7` (`rfc/ux-dogfooding-202612-run7`) from `origin/staging` @ `1425861b6`. Scope choice: mature same-month rerun (read-only API/ops + prior-run reconciliation + latent `?? 0` / fallback mining; no new task launches).
- 20:18 UTC — Both research subagents returned: reconciled all December runs 1–6 (confirmed `#4601`–`#4607` on `staging`), surfaced **R7-F1** through **R7-F8**, plus live ops observations (**R7-F9**). Moving to Phase 4 implementation fan-out for Clusters 1–4 (pure non-UI bug fixes, based on `origin/staging` @ `1425861b6`).
- 20:20–20:36 UTC — Phase 4 complete: all 4 clusters implemented in parallel worktrees (`../kookr-r7-*`), independently reviewed (round-1 Claude caught real double-counting bug in R7-F4, fixed in `91ef7d6cc`), passed full pre-push fast gates + smoke tests + FAA (FAA-mitigation safety check) gates, pushed, and opened as **#4608**, **#4609**, **#4610**, and **#4611** targeting `staging`. Note: parallel `pnpm install` collided on `.git/config.lock` during `prepare` in 2 worktrees; running `pnpm build:dtach` resolved the missing binary cleanly.
- 20:36–20:39 UTC — Phase 5 closing: `#4601`–`#4607` promoted to `main` (`1425861b6`) by the integration train at `20:36:30 UTC`. Opened RFC PR **#4612**; round-1 review caught 3 doc citation/count nits (fixed in follow-up commit). Proceeding to round-2 check and merging all 5 PRs (`#4608`–`#4612`) together via `kookr merge`.
